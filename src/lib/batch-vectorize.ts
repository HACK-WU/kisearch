/**
 * batch-vectorize.ts —— S-03：批量向量化 entries（Vector Adapter 版）
 *
 * 设计要点：
 *   - bulkVectorize（推荐）：一次 vectorBulkStore 写入全部条目，共享一次 engine + 批量 embed
 *   - batchVectorize（兼容）：串行逐条 vectorizeOne，用于增量等小批量场景
 *   - vectorizeOne：单条向量化，增量 modify 使用
 *   - deleteMemory：按 docId 删除（增量 modify/delete 使用），需传 scope
 *   - 底层走 vector-client（zvec 基座），替换原 mem CLI spawn；写入均为 async
 *   - doc id 由 vector-client 用 sha256(text+scope) 确定性生成，返回真实 docId
 *   - 失败条目记入 errors，不中断整体
 *
 * 批次 3（REQ-04/05）：ScanResultEntry 瘦身为 {path, groupPath, text, memoryId, chunkRelation}，
 * keywords 机制已删除，content 纯化为原文（entry.text）。
 */

import type { ScanResultEntry } from './ai-results.js';
import { vectorStore, vectorBulkStore, vectorDelete } from './vector-client.js';
import { classifyVectorizationStop, type VectorizationStopReason } from '../zvec-engine/errors.js';
import { logProgress } from './progress.js';

export interface BatchVectorizeResult {
  /** path → docId（成功条目） */
  ok: Map<string, string>;
  errors: { path: string; error: string }[];
  /** 实际尝试后失败的条目数；不含取消或未处理条目。 */
  failed?: number;
  /** 系统性故障会停止后续批次；单条内容错误不设置此字段。 */
  stopReason?: VectorizationStopReason;
  notProcessed?: number;
}

export interface BatchVectorizeOptions {
  /** 保留字段（vector 版不再使用超时参数，仅为签名兼容） */
  timeoutMs?: number;
  /** 保留字段（vector 版不再使用 category，仅为签名兼容） */
  category?: string;
  /** 在当前批次边界请求取消；provider 当前逻辑调用仍会收束后才返回。 */
  abortSignal?: AbortSignal;
  /** 调度器批次进度（done/total 为当前 vectorBulkStore 调用内的条目数）。 */
  onVectorProgress?: (progress: { done: number; total: number; persisted?: number; metadataPending?: number; failed?: number; cancelled?: number }) => void;
  /** 每完成一条时回调，用于增量保存进度 */
  onProgress?: (completed: { path: string; memoryId: string }[], failedCount: number) => void;
}

/**
 * 构造向量化的 content 文本。
 *
 * content 纯化契约：直接返回 entry.text（直导为 chunk 原文 / 文件全文），
 * 不再拼接 `[摘要]/[关键词]/[路径]` 前缀（REQ-05 keywords 机制已删除）。
 */
export function buildVectorizeContent(entry: ScanResultEntry): string {
  return entry.text;
}

/**
 * 单条向量化
 * 内部使用，便于 S-06 modify/add 单条调用
 */
export async function vectorizeOne(
  entry: ScanResultEntry,
  scope: string,
  _options: BatchVectorizeOptions = {}
): Promise<{ ok: true; memoryId: string } | { ok: false; error: string }> {
  const content = buildVectorizeContent(entry);

  try {
    const { docId } = await vectorStore({
      scope,
      text: content,
    });
    return { ok: true, memoryId: docId };
  } catch (err) {
    return { ok: false, error: `向量存储失败: ${(err as Error).message}` };
  }
}

/**
 * 批量向量化（串行逐条）
 * @param entries  需要向量化的条目
 * @param scope    目标 scope
 * @returns        ok Map（成功）+ errors（失败明细）
 */
export async function batchVectorize(
  entries: ScanResultEntry[],
  scope: string,
  options: BatchVectorizeOptions = {}
): Promise<BatchVectorizeResult> {
  const ok = new Map<string, string>();
  const errors: { path: string; error: string }[] = [];

  for (const entry of entries) {
    const r = await vectorizeOne(entry, scope, options);
    if (r.ok) {
      ok.set(entry.path, r.memoryId);
    } else {
      errors.push({ path: entry.path, error: r.error });
    }
  }

  return { ok, errors };
}

/**
 * 删除单条向量（S-06 modify/delete 路径使用）
 *
 * @param memoryId  doc id（= 存储时 vector-client 返回的 docId）
 * @param scope     目标 scope（vectorDelete 需按 scope 定位）
 */
export async function deleteMemory(
  memoryId: string,
  scope: string,
  _options: BatchVectorizeOptions = {}
): Promise<{ ok: boolean; error?: string }> {
  try {
    const result = await vectorDelete({ scope, ids: [memoryId] });
    if (result.errors.length > 0) {
      return { ok: false, error: `向量删除 ${memoryId} 失败: ${result.errors[0].reason}` };
    }
    return { ok: true };
  } catch (err) {
    return { ok: false, error: `向量删除 ${memoryId} 失败: ${(err as Error).message}` };
  }
}

/**
 * 批量向量化（使用 vectorBulkStore）
 *
 * 一次调用完成全部条目的 embed + 写入，共享一次 engine。
 *
 * @param entries  需要向量化的条目
 * @param scope    目标 scope
 * @param options  选项
 * @returns        ok Map（path → 真实 docId）+ errors（失败明细）
 */
/** 向量化分批大小（REQ-05 O-03：批量 embed 分批提交，避免一次性提交全部条目无中间态） */
const VECTORIZE_BATCH_SIZE = 200;

/** 依赖注入（测试用；与 rebuild-vector 的 deps 同构，缺省走真实实现）。 */
export interface BulkVectorizeDeps {
  bulkStore?: typeof vectorBulkStore;
}

export async function bulkVectorize(
  entries: ScanResultEntry[],
  scope: string,
  options: BatchVectorizeOptions = {},
  deps: BulkVectorizeDeps = {}
): Promise<BatchVectorizeResult> {
  const bulkStore = deps.bulkStore ?? vectorBulkStore;
  const ok = new Map<string, string>();
  const errors: { path: string; error: string }[] = [];
  /**
   * errors 里逐条保留的「尝试后失败」明细上限（超出只留一条汇总）。
   * 必要性（challenger 质疑 2026-10-12）：B 策略熔断让**未达阈值的间歇失败批**继续跑，
   * 每批失败都把整批条目逐条写进 errors —— provider 半挂（每次失败几个批）时总量仍会爆炸。
   */
  const MAX_DETAILED_FAILURES = 50;
  let detailedFailures = 0;
  let suppressedFailures = 0;

  if (entries.length === 0) return { ok, errors, failed: 0, notProcessed: 0 };

  // REQ-05 O-03：分批提交（200 条/批）+ 批间进度反馈（引擎内部批量 embed 无中间态，分批后用户可感知进度）
  const totalBatches = Math.ceil(entries.length / VECTORIZE_BATCH_SIZE);
  let cumulativePersisted = 0;
  let cumulativeMetadataPending = 0;
  let cumulativeFailed = 0;
  let cumulativeCancelled = 0;
  let notProcessed = 0;
  let stopReason: VectorizationStopReason | undefined;
  for (let b = 0; b < totalBatches && !options.abortSignal?.aborted; b++) {
    const slice = entries.slice(b * VECTORIZE_BATCH_SIZE, (b + 1) * VECTORIZE_BATCH_SIZE);
    let currentProgress = { persisted: 0, metadataPending: 0, failed: 0, cancelled: 0 };
    try {
      const result = await bulkStore({
        scope,
        entries: slice.map((e) => ({
          text: buildVectorizeContent(e),
          // FIX-4：自定义标签随内容向量写入（数组字段，一份内容一条向量）
          ...(e.tags && e.tags.length > 0 ? { tags: e.tags } : {}),
        })),
      }, {
        abortSignal: options.abortSignal,
        onProgress: (progress) => options.onVectorProgress?.({
          done: Math.min(entries.length, b * VECTORIZE_BATCH_SIZE + progress.done),
          total: entries.length,
          persisted: cumulativePersisted + (currentProgress.persisted = progress.persisted ?? 0),
          metadataPending: cumulativeMetadataPending + (currentProgress.metadataPending = progress.metadataPending ?? 0),
          failed: cumulativeFailed + (currentProgress.failed = progress.failed ?? 0),
          cancelled: cumulativeCancelled + (currentProgress.cancelled = progress.cancelled ?? 0),
        }),
      });
      currentProgress = {
        persisted: result.succeeded,
        metadataPending: result.metadataPending ?? 0,
        failed: result.failed,
        cancelled: result.cancelled ?? 0,
      };
      cumulativePersisted += currentProgress.persisted;
      cumulativeMetadataPending += currentProgress.metadataPending;
      cumulativeFailed += currentProgress.failed;
      cumulativeCancelled += currentProgress.cancelled;
      // 系统性停止时，批内「未尝试」条目标了 notProcessed（见 vector-client 的映射）。
      // 单独计数、不逐条进 errors，与剩余条目合并成一条汇总；真实失败仍逐条保留。
      let countedNotProcessed = 0;
      for (const item of result.results) {
        const entry = slice[item.index];
        if (!entry) continue;
        if (item.success && item.memoryId) {
          ok.set(entry.path, item.memoryId);
        } else if (item.notProcessed === true) {
          countedNotProcessed++;
        } else if (detailedFailures < MAX_DETAILED_FAILURES) {
          detailedFailures++;
          errors.push({ path: entry.path, error: item.error || 'unknown error' });
        } else {
          suppressedFailures++;
        }
      }
      if (result.stopReason) {
        stopReason = result.stopReason;
        const remaining = entries.slice((b + 1) * VECTORIZE_BATCH_SIZE);
        const batchNotProcessed = result.notProcessed ?? countedNotProcessed;
        notProcessed += batchNotProcessed + remaining.length;
        // P0 输出治理：停止后的未处理条目**不再逐条展开**——整库导入（1.5 万+ chunk）会把
        // CLI stdout / HTTP job 结果刷成上万条同因条目（表现为"一直在超时"，还遮蔽真正的失败）。
        // 数量由 notProcessed 承载，文件级明细由 result.incomplete / stats.files 承载。
        errors.push({
          path: '<not-processed>',
          error: `系统性向量故障后未处理 ${batchNotProcessed + remaining.length} 条`
            + `（本批 ${batchNotProcessed} + 其后 ${remaining.length}）：${stopReason.reason}`,
        });
      }
      options.onVectorProgress?.({
        done: Math.max(0, Math.min(entries.length, (b + 1) * VECTORIZE_BATCH_SIZE) - (result.notProcessed ?? 0)),
        total: entries.length,
        persisted: cumulativePersisted,
        metadataPending: cumulativeMetadataPending,
        failed: cumulativeFailed,
        cancelled: cumulativeCancelled,
      });
    } catch (err) {
      const errMsg = `bulk-store 失败: ${(err as Error).message}`;
      for (const entry of slice) {
        if (detailedFailures >= MAX_DETAILED_FAILURES) {
          suppressedFailures++;
          continue;
        }
        detailedFailures++;
        errors.push({ path: entry.path, error: errMsg });
      }
      cumulativeFailed += slice.length;
      const failure = err instanceof Error ? err : new Error(String(err));
      const embeddingSetupFailure = /embedding\.(?:apiKey|model|baseURL|dimension)|EmbeddingConfig|provider 配置/i.test(failure.message);
      stopReason = classifyVectorizationStop(failure, embeddingSetupFailure ? 'embedding' : 'persist');
      const remaining = entries.slice((b + 1) * VECTORIZE_BATCH_SIZE);
      notProcessed += remaining.length;
      if (remaining.length > 0) {
        errors.push({
          path: '<not-processed>',
          error: `系统性向量故障后未处理 ${remaining.length} 条：${stopReason.reason}`,
        });
      }
      options.onVectorProgress?.({
        done: Math.min(entries.length, (b + 1) * VECTORIZE_BATCH_SIZE),
        total: entries.length,
        persisted: cumulativePersisted,
        metadataPending: cumulativeMetadataPending,
        failed: cumulativeFailed,
        cancelled: cumulativeCancelled,
      });
    }
    // 批间进度（仅多批时输出，避免单批场景刷屏）
    if (totalBatches > 1) {
      logProgress(Math.max(0, Math.min((b + 1) * VECTORIZE_BATCH_SIZE, entries.length) - (stopReason ? notProcessed : 0)), entries.length, `向量化批次 ${b + 1}/${totalBatches}`);
    }
    if (stopReason) break;
  }

  if (suppressedFailures > 0) {
    errors.push({
      path: '<truncated>',
      error: `另有 ${suppressedFailures} 条失败明细未逐条列出（逐条上限 ${MAX_DETAILED_FAILURES} 条）`,
    });
  }

  if (options.abortSignal?.aborted && errors.length === 0) {
    errors.push({ path: entries[0]?.path ?? '<batch>', error: '向量化已取消' });
  }

  // 完成后一次性回调（供调用方增量保存进度）
  if (options.onProgress) {
    const completed = [...ok.entries()].map(([path, memoryId]) => ({ path, memoryId }));
    options.onProgress(completed, errors.length);
  }

  return { ok, errors, failed: cumulativeFailed, stopReason, notProcessed };
}
