/**
 * vector-client.ts —— Vector Adapter（S-03）
 *
 * 封装 ZvecEngine 基座（worker proxy），
 * 为 CLI / MCP 提供 async 语义检索 / 存储接口。
 *
 * 设计要点（与 zvec-probe-node / S-03 对齐）：
 *   - 一个 scope 一个 collection（config.vectorDir/collections/<scope>），scope 以物理目录隔离
 *   - tag：单值 STRING 字段，写入时统一转小写（实现 D2「== 忽略大小写」）
 *   - scope：单值 STRING 字段，一 doc 一个 scope，查询按 scope 过滤
 *   - doc id = sha256(text + scope + tag) 截 32（S-03 generateDocId，幂等 upsert）
 *   - 检索走 hybridSearch（queryText 语义 + fts 关键词 + RRF，kisearch 召回主路径）
 *   - content 字段兼作 FTS 字段（jieba 分词）
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'crypto';
import { findLockHolder, formatLockHolder, formatLockHolderBrief } from './lock-holder.js';
// 注意：从 dist（编译产物）而非源码导入——zvec-engine 的 worker_threads 需要加载
// 编译后的 worker.js，源码目录无法直接运行；故 dist 是运行时必需品，
// 源码变更后需 npx tsc -p tsconfig.src.json（npm run build）重建。
import {
  ZvecEngine,
  SiliconFlowProvider,
  CollectionLockedException,
  type Hit,
  type Filter,
  type ProbeResult,
  type ZvecEngineConfig,
  type ZvecEngineOpenConfig,
} from '../../dist/zvec-engine/index.js';
import type { EmbeddingProvider } from '../zvec-engine/embedding/provider.js';
import { EmbeddingSchedulerRuntime, type EmbeddingSchedulerConfig, type EmbeddingSchedulerMetrics } from '../zvec-engine/embedding/batch-scheduler.js';
import { SINGLE_SCOPE_RANKING } from '../zvec-engine/scoring.js';
import type { ZvecWriteOptions } from '../zvec-engine/types.js';
import type { VectorizationStopReason } from '../zvec-engine/errors.js';
import { loadConfig, getEmbeddingConfig, resolveScope } from './config.js';
import { validateScope } from './scope.js';
import { interruptGuidance } from './interrupt.js';
import { ensureVectorLayout, getCollectionsRoot, getScopeCollectionPath, getVectorMigrationMarkerPath, listVectorMigrationBackups, removeScopeCollection } from './scope-collection.js';
import { getPrecomputedQueryVector } from './query-vector-precompute.js';
import { DEFAULT_QUERY_EMBED_TIMEOUT_MS } from './query-timeout.js';
import { ftsSearch as ftsOnlySearch } from './fts-client.js';
// S-01：索引整理的"超时 = 中断"语义（复用 R8 落地的超时原语）
import { withTimeoutFallback } from './timeout.js';

// ─── 公开类型（对齐 mem-client 返回结构，便于上层平滑替换） ───

export interface VectorSearchResult {
  /** 兼容字段：dense 结果是 memory/doc ID；FTS-only 结果暂复用 ftsId，调用方应看 indexType/ftsId。 */
  memoryId: string;
  /** 结果的索引来源；FTS-only 命中不应被误解为 dense 向量。 */
  indexType?: 'dense' | 'fts';
  /** FTS-only Collection 的稳定 ID；仅 indexType=fts 时存在。 */
  ftsId?: string;
  content: string;
  score: number;       // 越大越相关（基座已归一化）
  /**
   * 文档标签数组。无标签时**不输出该字段**（而非输出空数组），前端 `r.tags ?? []` 天然兼容。
   * REQ-20261130-001 FIX-4：tag 由单值 STRING 改为 ARRAY_STRING，一份内容一条向量。
   */
  tags?: string[];
  /** 结构化 Group 字段（ki-relation 向量写入时的归属 Group 路径，可能缺失） */
  group?: string;
  /** 命中所属 scope（多 scope 检索时供上层区分来源/反查定位；旧库缺字段时可能缺失） */
  scope?: string;
  /**
   * 向量路**绝对相似度**（0.33~1，1/(1+cosine distance)）。
   * hybrid 走逐路查询时携带（单库与多库都有）；某路没召回该文档时为 0。
   */
  vectorScore?: number;
  /** 字面路 **BM25 原值**（可与跨库合并直接比较的量级）。hybrid 逐路查询时携带。 */
  ftsScore?: number;
  /** 名次分（两路 `Σ 1/(k+rank)`，最大 2/61≈0.0328）。hybrid 逐路查询时携带。 */
  rrfScore?: number;
  /** 定标加权分（不含语义补充）。仅多库的 dynamic-ratio / calibrated-* 携带。 */
  baseScore?: number;
}

export interface VectorStoreResult {
  docId: string;       // = doc id（Hit.id 同构）
}

export interface BulkStoreItemResult {
  index: number;
  memoryId?: string;
  success: boolean;
  error?: string;
  /**
   * 系统性故障停止前**从未尝试**的条目（区别于"尝试后失败"）。
   * 上层据此把「未处理清单」汇总成一条，而不是与真实失败混在一起逐条展开。
   * 不能用 error 文本是否等于 stopReason.reason 来判定：provider 错误消息与
   * stopReason.reason 往往就是同一句，会把真实失败误吞进汇总。
   */
  notProcessed?: boolean;
}

export interface VectorBulkStoreResult {
  total: number;
  /** 兼容旧字段；与 totalItems 相同。 */
  totalItems?: number;
  /** 已进入 scheduler 的条目数，取消未启动项不计入。 */
  attempted?: number;
  succeeded: number;
  failed: number;
  results: BulkStoreItemResult[];
  metadataPending?: number;
  metadataPendingItems?: string[];
  cancelled?: number;
  cancelledItems?: number;
  notProcessed?: number;
  notProcessedItems?: string[];
  failedItems?: string[];
  status?: 'succeeded' | 'partial' | 'failed' | 'cancelled';
  stopReason?: VectorizationStopReason;
}

export interface VectorBulkStoreOptions {
  /** 可选任务级覆盖；daemon 全局 limiter 仍按相同配置 key 共享。 */
  scheduler?: Partial<EmbeddingSchedulerConfig>;
  abortSignal?: AbortSignal;
  onProgress?: ZvecWriteOptions['onProgress'];
  onBatchPersisted?: ZvecWriteOptions['onBatchPersisted'];
}

const schedulerRuntimes = new Map<string, EmbeddingSchedulerRuntime>();

function getEmbeddingSchedulerRuntime(override?: Partial<EmbeddingSchedulerConfig>): EmbeddingSchedulerRuntime {
  const base = getEmbeddingConfig(loadConfig()).scheduler as EmbeddingSchedulerConfig;
  const scheduler = { ...base, ...(override ?? {}) };
  const key = JSON.stringify(scheduler);
  const existing = schedulerRuntimes.get(key);
  if (existing) return existing;
  const runtime = new EmbeddingSchedulerRuntime(scheduler);
  schedulerRuntimes.clear();
  schedulerRuntimes.set(key, runtime);
  return runtime;
}

export interface VectorAvailableResult {
  available: boolean;
  reason?: string;
  /** 不可用原因码（NEG-10：便于上层区分占用/损坏/异常） */
  code?: 'LOCKED' | 'CORRUPTED' | 'PROBE_ERROR';
}

/**
 * 向量库被占用时的可操作处置提示（NEG-10）。
 *
 * 优先反查**真实持锁进程**（Linux `/proc/locks`，见 `lock-holder.ts`）：现场定位
 * "谁占着"过去只能靠用户自己 ps/lsof（实际撞见过一个挂住的临时脚本持锁 40 分钟），
 * 提示里直接给出 PID/进程名可省掉这一跳。查不到时自动降级为原文案，不影响报错语义。
 *
 * 导出：供测试与其它撞锁路径复用同一文案（撞锁是异常慢路径，可承受一次 `/proc` 读取）。
 */
export function lockedHint(dbPath: string): string {
  const holder = findLockHolder(path.join(dbPath, 'LOCK'));
  return (
    `向量库被其他进程占用或存在崩溃残留（${dbPath}）。\n` +
    (holder ? `${formatLockHolder(holder)}\n` : '') +
    `  处置方式：\n` +
    `  0) 若持有者是 **ki mcp --http --daemon**（正常常驻服务），不要停它——\n` +
    `     该类操作应改由 daemon 执行（如 ki index-optimize 默认走 daemon）；\n` +
    `  1) 若有 ki mcp/server 常驻进程在运行，请先停止它；\n` +
    `  2) 确认无其他 ki 命令正在写入（并发写会互斥）；\n` +
    `  3) 若进程已异常退出，锁会在片刻后自动释放，可稍后重试；\n` +
    `  4) 若上次导入被中断（Ctrl+C/kill），可能存在 crash residue（如 "already exists"/"crash residue" 报错）——` +
    `     可执行 ki restore <scope> --rebuild-vector 或 ki restore <scope> --from-snapshot --rebuild-vector 全量重建恢复；\n` +
    `  5) 若确认无任何进程占用仍持续报此错（如向量库目录为空/状态异常），\n` +
    `     可执行 ki restore <scope> --from-snapshot 重建向量库`
  );
}

/**
 * 当前异步链的向量操作来源（HTTP 端点 / MCP 工具名）。
 * HTTP 层在请求入口用 runWithVectorSource 标注，probeWithRetry 的撞锁日志
 * 附带该来源，便于从服务端日志直接定位是哪个端点/工具触发的撞锁。
 */
const vectorSourceStorage = new AsyncLocalStorage<string>();

/** 标注向量操作来源：fn 执行期间 probeWithRetry 的撞锁日志会附带该来源 */
export function runWithVectorSource<T>(source: string, fn: () => T): T {
  return vectorSourceStorage.run(source, fn);
}

/** 读取当前异步链的向量操作来源（未标注时 undefined）；诊断/测试用 */
export function getVectorOpSource(): string | undefined {
  return vectorSourceStorage.getStore();
}

/**
 * 诊断路径的"不重试"标注：标注后 probeWithRetry 只探一次。
 *
 * 场景：`ki doctor` / MCP 启动预检要逐个 scope 做维度诊断，若 Collection 被常驻实例
 * （或残留 LOCK）持有，旧行为每个 scope 白等 3 次重试（3s 探测 + 2s 间隔 ≈ 15s）；
 * 15 个 scope 就是数分钟静默输出——`ki doctor` / `ki mcp restart` 看起来像卡死。
 * 诊断只需要"现在能不能读"，一次探测足够。
 */
const vectorFastFailStorage = new AsyncLocalStorage<boolean>();

/** 标注：fn 执行期间向量 probe 不重试（仅用于诊断类只读路径） */
export function runWithVectorFastFail<T>(fn: () => T): T {
  return vectorFastFailStorage.run(true, fn);
}

/** 当前异步链是否处于"不重试"标注下；诊断/测试用 */
export function isVectorFastFail(): boolean {
  return vectorFastFailStorage.getStore() === true;
}

/**
 * probe 带撞锁重试：检测到 locked 时等待外部维护进程释放后重试。
 * 正常 CLI/stdio/HTTP 请求均由 daemon 内部调度，不会互相抢锁；重试仅作为
 * daemon 启动期间或显式维护模式的兜底，最多 LOCK_RETRY_MAX 次。
 */
async function probeWithRetry(dbPath: string): Promise<ProbeResult> {
  // 诊断路径（runWithVectorFastFail）只探一次：占用判定不需要重试，重试只表现为"卡住"
  const maxRetries = isVectorFastFail() ? 0 : LOCK_RETRY_MAX;
  for (let attempt = 0; ; attempt++) {
    const probe = await ZvecEngine.probe(dbPath);
    if (!probe.locked || attempt >= maxRetries) {
      return probe;
    }
    // 撞锁日志附带来源（HTTP 端点/MCP 工具名；CLI 路径未标注则无来源段）
    const source = vectorSourceStorage.getStore();
    // 首次重试就把持锁者带出来：用户第一眼看到的往往正是这条刷屏日志（见 lib/lock-holder.ts）。
    // 只查一次（attempt===0），避免每条重试都读 /proc；查不到时日志保持原样。
    const holder = attempt === 0 ? findLockHolder(path.join(dbPath, 'LOCK')) : null;
    // 带命令行与运行时长：刷屏日志里直接能看出「在干什么 / 挂多久了」，
    // 不必再去 ps 反查（事件 #109：只给 PID 时无法判断该不该 kill）。
    const holderNote = holder ? `（持锁进程 ${formatLockHolderBrief(holder)}）` : '';
    process.stderr.write(
      `[kisearch]${source ? `[${source}]` : ''} 向量库被其他进程占用${holderNote}，等待 ${LOCK_RETRY_INTERVAL_MS / 1000}s 后重试（${attempt + 1}/${LOCK_RETRY_MAX}）...\n`,
    );
    await sleep(LOCK_RETRY_INTERVAL_MS);
  }
}

export interface VectorDocInfo {
  docId: string;
  scope?: string;
  /** 文档标签数组；无标签时不输出该字段（FIX-4） */
  tags?: string[];
  content: string;
}

export interface VectorTagInfo {
  tag: string;
  count: number;
}

/**
 * 预计算一次查询向量。
 *
 * zvec 的 hybridSearch 支持 `vector + fts`，因此多 Collection fan-out 时
 * 可以把 embedding 从每个 engine 内部提升到 fan-out 外层，避免 scope 数量
 * 放大 embedding HTTP 请求次数。
 */
export async function embedQueryOnce(
  query: string,
  provider: Pick<EmbeddingProvider, 'embed' | 'dimension'> = buildEmbedding(),
  opts?: { timeoutMs?: number; retries?: number },
): Promise<number[]> {
  const vectors = await provider.embed([query], {
    batchSize: 1,
    ...(opts?.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
    ...(opts?.retries !== undefined ? { retries: opts.retries } : {}),
  });
  const vector = vectors[0];
  if (!vector) throw new Error('查询 embedding 未返回向量');
  if (vector.length !== provider.dimension) {
    throw new Error(`查询 embedding 维度不匹配：期望 ${provider.dimension}，实际 ${vector.length}`);
  }
  return vector;
}

/** 应用层合并各 scope 的候选命中，并截断为全局 top-k（纯函数，供测试/对照复用）。 */
export function mergeVectorSearchHits(
  perScope: VectorSearchResult[][],
  limit: number,
): VectorSearchResult[] {
  return perScope
    .flat()
    // Node 的稳定排序保留同分命中在 scope/engine 返回中的顺序，避免单 scope
    // 检索因 fan-out 适配层引入额外 tie-break 而发生无意义的排序漂移。
    .sort((a, b) => b.score - a.score)
    .slice(0, limit);
}

// ─── 常量 ───

const COLLECTION_NAME = 'kisearch';
const DENSE_FIELD = 'dense';
const FTS_FIELD = 'content';
const TAG_FIELD = 'tag';
const SCOPE_FIELD = 'scope';
const GROUP_FIELD = 'group';
const MAX_TEXT_LENGTH = 50_000;

/**
 * 引擎单次检索的 topk 硬上限（与 src/zvec-engine/search/router.ts 的 MAX_TOPK 一致）。
 * 超过会被引擎直接拒绝（topk exceeds max 1000）；调用方组合 topk 时必须先收敛，
 * 否则「limit × tag 数」这类放大在 tag 多的 scope 下会整次检索失败。
 * 一致性由 test/vector-cli-functions.test.ts 的契约用例守住。
 */
export const SEARCH_TOPK_MAX = 1000;

/** 查询 embedding 固定 0 重试；超时由配置或请求级 timeout 决定。 */
const QUERY_EMBED_RETRIES = 0;
/** @deprecated 仅为旧调用方保留；查询运行时不再读取该常量。 */
export const QUERY_EMBED_TIMEOUT_MS = DEFAULT_QUERY_EMBED_TIMEOUT_MS;

/**
 * 查询 embedding 失败是否可降级（FTS-only）。
 *
 * 可降级 = 瞬时外部问题（超时 / 网络 / 429 / 5xx，即 nonRetryable !== true）；
 * 不可降级 = 配置与请求类（EmbeddingConfigError、4xx、响应结构异常）——降级会
 * 静默掩盖"apiKey 失效"这类必须暴露的问题，故保持原样抛出。
 *
 * 导出供 MCP HTTP 层预计算复用：两处判定必须同源，否则会出现
 * "预计算标 failed → 工具侧静默降级" 与 "CLI 路径 fail-loud" 的语义分叉。
 */
export function isQueryEmbedDegradable(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as { name?: string; data?: { nonRetryable?: unknown } };
  return e.name === 'EmbeddingError' && e.data?.nonRetryable !== true;
}

// ─── 撞锁重试 + 空闲释放锁（daemon owner 兜底） ───
//
// 背景：向量库为单进程独占锁。正常 CLI/MCP 请求都由 daemon owner 调度，
// 这里的重试和空闲释放只服务于 daemon 启动/维护模式等兜底路径：
//   - 撞锁重试：probe/open 检测到 locked 时，等外部进程释放后重试；
//   - 空闲释放锁：常驻 daemon 空闲超时后释放所有 Collection；CLI 短命令不启用。

/** 撞锁后重试等待间隔（ms） */
/**
 * 单个成员的检索上限（仅多库 / 视图请求启用）。
 *
 * 单库请求**不设**此上限：大库冷启动可能超过 5s，给它加超时等于让单库检索更容易失败。
 * 多库时则相反 —— 一个库卡住会拖住整次响应，跳过它并上报（与「缺 Collection 跳过」同口径）
 * 比让用户等更划算。
 */
const PER_SCOPE_SEARCH_TIMEOUT_MS = 5_000;

const LOCK_RETRY_INTERVAL_MS = 2_000;
/** 撞锁重试上限次数（最多额外等待 LOCK_RETRY_INTERVAL_MS × LOCK_RETRY_MAX 后仍锁则报错） */
const LOCK_RETRY_MAX = 3;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// 空闲释放锁状态：仅常驻 MCP 层经 enableIdleClose 启用；CLI 不启用（_idleCloseMs 恒 0）。
let _idleCloseMs = 0;
let _lastUseAt = 0;
let _idleTimer: NodeJS.Timeout | null = null;
/** 在途 engine 操作计数（idle close 判定依据：>0 时禁止空闲释放，见 enableIdleClose） */
let _inFlightOps = 0;

/** 记录一次引擎使用（空闲计时起点）；未启用空闲释放时无副作用 */
function touchEngineUse(): void {
  if (_idleCloseMs > 0) _lastUseAt = Date.now();
}

/**
 * 启用向量库空闲释放锁（仅供常驻 MCP 层调用，CLI 勿用）。
 * 空闲超过 idleMs 后自动 closeEngine 释放 LOCK，让其他 MCP 实例 / CLI 能错开抢锁；
 * 下次向量调用时 getEngine 惰性 reopen（实测约 0.7s）。
 * 安全：close 底层会 drain 在途操作，故不会中断正在执行的写入/检索。
 */
export function enableIdleClose(idleMs: number): void {
  _idleCloseMs = idleMs;
  _lastUseAt = Date.now();
  if (_idleTimer) clearInterval(_idleTimer);
  _idleTimer = setInterval(() => {
    if (_idleCloseMs <= 0) return;
    // 在途保护（竞态修复）：有进行中的 engine 操作（含 embedding 网络阶段）时禁止空闲释放。
    // 此前竞态：hybridSearch 主线程 embedding（网络 0.5s~数秒）超过 idle 窗口时，
    // proxy.close() 的 drain 只等已 postMessage 的请求，embedding 阶段不可见 → drain
    // 立即完成 → worker closed → embedding 返回后 proxy.send 报
    // "worker not open (state=closed)"。
    if (_enginePromises.size > 0 && _inFlightOps === 0 && Date.now() - _lastUseAt >= _idleCloseMs) {
      void closeEngine(); // 空闲超时，释放锁（不阻塞定时器）
    }
  }, Math.max(500, Math.floor(idleMs / 2)));
  // 不阻止进程退出（正常退出由各自 closeEngine / shutdown 负责）
  _idleTimer.unref?.();
}

// ─── Engine 单例（进程内缓存） ───

const _enginePromises = new Map<string, Promise<ZvecEngine>>();

/**
 * scope → 已打开句柄的 dbPath。
 *
 * _enginePromises 只以 scope 名为键，命中即返回、不校验路径。而 loadConfig 已支持
 * 热失效，长操作（import/restore 可达数分钟）中途 vectorDir 变化时，缓存会返回
 * **指向旧路径的已打开句柄**，而同一次操作里的 getScopeCollectionPath /
 * scopeCollectionExists 已按新路径解析 → 读旧句柄、写新路径，数据静默落错位置。
 * 入口的身份守卫只在请求开始时检查一次，拦不住这类中途漂移，故在此记录并在
 * 命中缓存前比对（见 getEngine）。
 */
const _engineDbPaths = new Map<string, string>();

interface EngineMeta {
  lastUsedAt: number;
  activeUses: number;
  ready: boolean;
}

const _engineMeta = new Map<string, EngineMeta>();
const DEFAULT_MAX_OPEN_COLLECTIONS = 8;
const resourceMetrics = {
  openCount: 0,
  peakOpenCount: 0,
  opened: 0,
  closed: 0,
  openMsTotal: 0,
  closeMsTotal: 0,
  lastOpenMs: 0,
  lastCloseMs: 0,
};

export interface VectorResourceMetrics {
  openCount: number;
  peakOpenCount: number;
  opened: number;
  closed: number;
  openMsTotal: number;
  closeMsTotal: number;
  lastOpenMs: number;
  lastCloseMs: number;
}

export function getVectorResourceMetrics(): VectorResourceMetrics {
  return { ...resourceMetrics };
}

export interface VectorizationMetrics extends EmbeddingSchedulerMetrics {
  rssBytes: number;
  mmapCount: number;
  fdCount: number;
  machineAvailableMemoryBytes: number;
}

function countProcEntries(name: string): number {
  try { return fs.readdirSync(`/proc/self/${name}`).length; } catch { return 0; }
}

/**
 * Embedding 调度指标与 OS 资源指标分开读取，避免把 Node heap 当成 daemon
 * 的真实内存占用；/proc 不可用的平台返回 0，但不伪造一个“健康”数值。
 */
export function getVectorizationMetrics(): VectorizationMetrics {
  const metrics: EmbeddingSchedulerMetrics = {
    activeTasks: 0,
    inFlightRequests: 0,
    bufferedVectorBytes: 0,
    submittedBatches: 0,
    completedBatches: 0,
    failedBatches: 0,
    cancelledItems: 0,
    providerRequests: 0,
    retries: 0,
    rateLimited: 0,
    timeouts: 0,
    batchLimitDowngrades: 0,
  };
  for (const runtime of schedulerRuntimes.values()) {
    const current = runtime.getMetrics();
    for (const key of Object.keys(metrics) as (keyof EmbeddingSchedulerMetrics)[]) {
      metrics[key] += current[key];
    }
  }
  return {
    ...metrics,
    rssBytes: process.memoryUsage().rss,
    mmapCount: countProcEntries('maps'),
    fdCount: countProcEntries('fd'),
    machineAvailableMemoryBytes: os.freemem(),
  };
}

function maxOpenCollections(): number {
  const configured = loadConfig().vector?.maxOpenCollections;
  return configured && Number.isInteger(configured) && configured > 0
    ? configured
    : DEFAULT_MAX_OPEN_COLLECTIONS;
}

async function closeEntry(scope: string, promise: Promise<ZvecEngine>): Promise<void> {
  if (_enginePromises.get(scope) === promise) _enginePromises.delete(scope);
  _engineDbPaths.delete(scope);
  _engineMeta.delete(scope);
  const startedAt = Date.now();
  try {
    await (await promise).close();
  } catch {
    /* 释放失败仍从缓存移除，后续调用可重新探测并暴露真实状态。 */
  } finally {
    const elapsed = Date.now() - startedAt;
    resourceMetrics.closed++;
    resourceMetrics.closeMsTotal += elapsed;
    resourceMetrics.lastCloseMs = elapsed;
    resourceMetrics.openCount = Math.max(0, resourceMetrics.openCount - 1);
  }
}

/** 在 serializeEngineOp 内执行；只淘汰已 ready 且没有活跃使用者的最老 entry。 */
async function enforceEngineLimit(excludeScope: string): Promise<void> {
  const limit = maxOpenCollections();
  for (;;) {
    // 只把已经 ready 的句柄计入上限。尚未开始的 open 请求本身已经排在
    // serializeEngineOp 队列中，若在这里等待它们会形成自等待：当前 open
    // 队列项必须先返回，后续 open 才有机会执行并释放 LRU。
    const readyEntries = [..._engineMeta.entries()]
      .filter(([scope, meta]) => scope !== excludeScope && meta.ready);
    if (readyEntries.length < limit) return;
    const candidate = [..._engineMeta.entries()]
      .filter(([scope, meta]) => scope !== excludeScope && meta.ready && meta.activeUses === 0)
      .sort(([, a], [, b]) => a.lastUsedAt - b.lastUsedAt)[0];
    if (candidate) {
      const [scope] = candidate;
      const promise = _enginePromises.get(scope);
      if (promise) await closeEntry(scope, promise);
      continue;
    }
    // 达到上限且所有 ready 句柄都在使用中：等待使用者释放租约后再淘汰，
    // 不能强行关闭活跃 worker。用短轮询避免额外引入一套通知状态机；该等待
    // 发生在原生操作队列内，但活跃使用者不占用该队列，故不会自锁。
    if (readyEntries.some(([, meta]) => meta.activeUses > 0)) {
      await new Promise((resolve) => setTimeout(resolve, 10));
      continue;
    }
    return;
  }
}

// 进程内 probe/open 串行化队尾：zvec 同进程并发 ZVecOpen 同一 dbPath 会以
// 高概率（实测约 62%）触发原生竞态永久阻塞，故所有涉及原生 open 的操作
//（probe / create / open）必须串行排队，禁止并发。
let _engineOpTail: Promise<unknown> = Promise.resolve();

export function serializeEngineOp<T>(op: () => Promise<T>): Promise<T> {
  const run = _engineOpTail.then(op, op);
  // 队尾吞掉异常，避免一次失败阻断后续排队
  _engineOpTail = run.catch(() => {});
  return run;
}

// open/create 上限：小于工具护栏 READ 30s，保证 _enginePromise 必定 settle，
// 避免原生挂死时 promise 永久 pending 导致向量层失去自愈能力
const ENGINE_OPEN_TIMEOUT_MS = 20_000;

function withOpenTimeout(p: Promise<ZvecEngine>, label: string): Promise<ZvecEngine> {
  let timer: NodeJS.Timeout;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      // 超时后若底层迟到成功，仍须经统一原生操作队列关闭孤儿 engine，释放 LOCK。
      // 不能直接调用 close：它会与同进程的 open/probe/close 发生原生竞态。
      p.then((e) => {
        void serializeEngineOp(async () => { await e.close(); }).catch(() => {});
      }).catch(() => {});
      reject(new Error(
        `向量库${label}超过 ${ENGINE_OPEN_TIMEOUT_MS}ms 未完成，已中断本次调用；`
        + '后续调用会自动重试，若持续失败请检查向量库目录与磁盘状态',
      ));
    }, ENGINE_OPEN_TIMEOUT_MS);
  });
  return Promise.race([p, timeout]).finally(() => clearTimeout(timer!));
}

/**
 * 规范化 tag：转小写（D2「== 忽略大小写」靠写入/查询双侧小写化实现）
 */
function normalizeTag(tag: string): string {
  return tag.trim().toLowerCase();
}

/**
 * 把 string | string[] | undefined 归一到标签数组（去空、去重、小写）。
 *
 * FIX-4：写入侧**必须**恒写数组字段（无标签写 `[]`），不能省略也不能写 `null`——
 * zvec 实测：`nullable:true` 下 `tags: null` 写入被拒（Expected scalar field[tags]
 * to be an array），而 `upsert` **省略该字段会静默清空已有标签**（`['api']` → `[]`）。
 */
function normalizeTags(tags?: string | string[]): string[] {
  const list = Array.isArray(tags) ? tags : tags ? tags.split(',') : [];
  const out = new Set<string>();
  for (const raw of list) {
    const t = normalizeTag(raw);
    if (t.length > 0) out.add(t);
  }
  return [...out];
}

/**
 * 从引擎读回的 fields 提取标签数组（空数组表示无标签）。
 *
 * 引擎里 `ARRAY_STRING` 字段读回是 `string[]`；兼容旧数据（STRING）时退化为单元素数组。
 * **绝不使用 `String(v)`**——数组经 String() 会得到 `"api,decision"` 这种合成值，
 * 后续按 tag 计数/过滤全部错位（需求 §4.5 G5）。
 */
export function readTagsField(raw: unknown): string[] {
  if (Array.isArray(raw)) {
    return raw.filter((x): x is string => typeof x === 'string' && x.length > 0);
  }
  if (typeof raw === 'string' && raw.length > 0) return [raw];
  return [];
}

/**
 * 读侧渲染用：有标签返回数组，无标签返回 `undefined`（**不输出该字段**，见 §4.5 G5）。
 * 前端 `r.tags ?? []` 天然兼容。
 */
function tagsOf(raw: unknown): string[] | undefined {
  const tags = readTagsField(raw);
  return tags.length > 0 ? tags : undefined;
}

/**
 * 生成内容向量的稳定 docId。
 *
 * FIX-4（REQ-20261130-001）：**tag 不再参与**——一份内容只有一条向量，多标签存在
 * `tags` 数组字段里。原规则 `sha256(text + scope + tag)` 会让多标签各写一条向量，
 * 删除/更新时依赖 memoryIds 精确回查，是历史 bug 高发区。
 *
 * ⚠️ 存量 docId 全部作废 → 必须全量重建（`ki restore <scope> --rebuild-vector`）。
 * `tag` 参数保留但**忽略**，仅为兼容尚未清理的调用方签名（FIX-5 收尾时删除）。
 */
export function generateDocId(text: string, scope: string, _tag?: string): string {
  return createHash('sha256').update(text + scope).digest('hex').slice(0, 32);
}

/**
 * 构建 embedding provider（从 config.embedding）
 */
function buildEmbedding(): SiliconFlowProvider {
  const config = loadConfig();
  const emb = getEmbeddingConfig(config);
  // apiKey 必须来自配置（明文或 ${ENV_VAR} 已在 loadConfig 解析）。
  // 不做任何隐式 env 回退：提供商可经 baseURL 自由配置，若回退到某个固定厂商
  // 的密钥变量（如 SILICONFLOW_API_KEY），在非该厂商 baseURL 下会注入错误密钥。
  // 缺失即 fail-loud（与 provider 无密钥时的构造报错行为一致，getEngine 同步抛出）。
  if (!emb.apiKey) {
    throw new Error(
      'embedding.apiKey 未配置：请在配置文件的 embedding.apiKey 填写明文密钥，'
      + '或用 ${VAR_NAME} 引用环境变量',
    );
  }
  return new SiliconFlowProvider({
    baseURL: emb.baseURL,
    model: emb.model,
    dimension: emb.dimension,
    apiKey: emb.apiKey,
    // 错误文案跟随配置的 provider 名（类是实现名，不等于厂商名）：
    // 配置 dashscope 时不应再报 "SiliconFlow /embeddings timeout"（误导排障方向）。
    providerLabel: emb.provider,
  });
}

/**
 * 集合标量字段定义。
 *
 * 导出供契约测试断言：`group` 必须存在且 `indexed: true` —— 按组查询/清扫依赖它。
 * FIX-4：辅助向量（ki-relation / ki-path）已取消，`vectorListAuxDocsByGroups` 一并移除，
 * 但 `group` 字段仍被按组查询使用，不可删除。
 */
export const COLLECTION_SCALAR_FIELDS = [
  // ARRAY_STRING：一份内容一条向量，多标签存数组（REQ-20261130-001 FIX-4）。
  // 存量库为 STRING，无法原地改 schema（zvec 对字符串类字段的 alter/drop 均不可用），
  // 必须 `ki restore <scope> --rebuild-vector` 重建；`buildOpenConfig` 的 schemaAssert 会 fail-loud。
  { name: TAG_FIELD, dataType: 'ARRAY_STRING', indexed: true },
  { name: SCOPE_FIELD, dataType: 'STRING', indexed: true },
  { name: GROUP_FIELD, dataType: 'STRING', indexed: true },
  { name: FTS_FIELD, dataType: 'STRING' },
] as const;

/**
 * 构建 create/open 配置
 */
function buildCreateConfig(scope: string): ZvecEngineConfig {
  const config = loadConfig();
  const emb = getEmbeddingConfig(config);
  ensureVectorLayout(config);
  return {
    dbPath: getScopeCollectionPath(config, scope),
    collection: {
      name: COLLECTION_NAME,
      denseField: DENSE_FIELD,
      dimension: emb.dimension,
      metric: 'COSINE',
      scalarFields: COLLECTION_SCALAR_FIELDS.map((f) => ({ ...f })),
      fts: {
        field: FTS_FIELD,
        tokenizer: 'jieba',
      },
    },
    embedding: buildEmbedding(),
  };
}

/**
 * 构建 open 配置。
 *
 * @param strict 是否带 `schemaAssert` 校验（默认 true）。
 *   - `strict: true` —— 正常读写路径。旧库（`tag` 为 STRING）在此 fail-loud，
 *     避免"能打开但一写就报 `Expected scalar field[tag] to be an array`"的静默半坏。
 *   - `strict: false` —— **仅供只读诊断**（读维度 / 文档数 / 健康检查）。
 *
 * 为什么必须有这个旁路（P0）：`schemaAssert` 会让旧库在 `open` 阶段就抛错，
 * 而 `restore --rebuild-vector` / `scope clear` / `scope delete` 三条自救路径
 * **都要先打开集合**（读维度、判断是否存在、执行删除）——
 * 于是"给用户的迁移命令自己会被同一个断言拦死"，唯一出路变成手工 `rm -rf`。
 * 只读通道让诊断能拿到 `dimension`，重建流程才能继续；写路径仍严格。
 *
 * ⚠️ 禁止把 `strict: false` 用到任何写入/检索路径——那会重新引入静默半坏。
 */
function buildOpenConfig(scope: string, strict = true): ZvecEngineOpenConfig {
  const config = loadConfig();
  return {
    dbPath: getScopeCollectionPath(config, scope),
    collectionName: COLLECTION_NAME,
    embedding: buildEmbedding(),
    ...(strict
      ? {
          /**
           * FIX-4：断言 `tags` 是 `ARRAY_STRING`。
           *
           * 旧库（tag 为 STRING）无法原地改 schema（zvec 对字符串类字段的
           * alterColumnSync / dropColumnSync / addColumnSync 全部不可用），
           * 必须 `ki restore <scope> --rebuild-vector` 重建。
           */
          schemaAssert: {
            scalarFields: COLLECTION_SCALAR_FIELDS.map((f) => ({ ...f })),
          },
        }
      : {}),
  };
}

/** 旧 dense 集合就地迁移的文档数上限（listIds 无游标，超过即拒绝，不做半迁移）。 */
const DENSE_MIGRATION_DOC_CAP = 10_000;

/**
 * 旧 dense 集合（`tag` 为 STRING）的就地迁移（事件 #132 · 2026-12-07）。
 *
 * **为什么需要**：FIX-4 把 `tag` 改成 `ARRAY_STRING` 后，`buildOpenConfig` 的
 * `schemaAssert` 让旧库在 `open` 阶段就 fail-loud；而 zvec **没有**改列 API
 * （`alterColumnSync` / `addColumnSync` / `dropColumnSync` 全部不存在，schema 只在
 * `create` 时固定）。于是"升级后无法自救"：读写全废，只能手工
 * `ki restore <scope> --rebuild-vector`。
 *
 * FTS 侧（`fts-client.ts::migrateLegacyFtsCollection`）早已有自动迁移，dense 侧一直缺
 * ——这就是事件 #131/#132 的根因：某个 scope 的 dense 集合漏迁移后，该 scope 全部
 * dense 模式 Relation 的局部编辑整段不可用。
 *
 * **做法（与 FTS 侧同构）**：读全量 → 建 staging（新 schema）→ 原子 rename 换位 → 删备份。
 * 任一步失败都保证「要么旧、要么新」，不留半个库；中断时旧库完好，下次调用会再试。
 *
 * **★ 复用原向量，不重新 embedding**：旧库里的 dense 向量本身是合法的（维度不变，
 * 变的只有 `tag` 列类型）。`fetch(ids, true)` 能原样取回向量，`upsert` 接受显式
 * `vector` 字段，因此迁移**零 embedding 调用**——既不花 API 成本，也不受 embedding
 * 服务可用性影响（这点很关键：需要迁移的时刻往往正是环境不健康的时候）。
 * 只有取不到向量的文档（理论上不该发生）才回退到按 `text` 重新嵌入。
 *
 * **⚠️ 必须在 `serializeEngineOp` 内调用**（`getEngine` 的 open 分支已在其中）：
 * 同一进程内重复 open 同一 collection 会争锁挂死，这里对 staging / legacy 的
 * open-close 与其它原生操作必须互斥。
 *
 * @returns 迁移掉的文档数；不做迁移时抛错（调用方决定后续行为）
 */
async function migrateLegacyDenseCollection(scope: string): Promise<number> {
  const config = loadConfig();
  const target = getScopeCollectionPath(config, scope);
  const staging = `${target}.migrating-${process.pid}`;
  const backup = `${target}.legacy-${process.pid}`;

  // 清掉同 PID 的历史残留（上一次异常中断留下的）
  for (const stale of [staging, backup]) {
    if (fs.existsSync(stale)) fs.rmSync(stale, { recursive: true, force: true });
  }

  // 1) 用「不校验 schema」的配置打开旧库，把文档连同向量读出来
  const legacy = await ZvecEngine.open({
    dbPath: target,
    collectionName: COLLECTION_NAME,
    embedding: buildEmbedding(),
  });
  let docs: { id: string; text?: string; fields?: Record<string, unknown>; vector?: number[] }[] = [];
  try {
    const info = await legacy.info();
    if (info.docCount > DENSE_MIGRATION_DOC_CAP) {
      throw new Error(
        `旧向量集合文档数 ${info.docCount} 超过 ${DENSE_MIGRATION_DOC_CAP} 条上限，无法安全就地迁移`
        + `（listIds 无游标分页）。请先执行 ki restore ${scope} --rebuild-vector --yes 重建。`,
      );
    }
    if (info.docCount > 0) {
      const ids = await legacy.listIds(undefined, DENSE_MIGRATION_DOC_CAP);
      if (ids.length >= DENSE_MIGRATION_DOC_CAP) {
        throw new Error(
          `旧向量集合的文档 ID 列表达到 ${DENSE_MIGRATION_DOC_CAP} 条上限，无法确认是否取全，已放弃迁移。`
          + `请先执行 ki restore ${scope} --rebuild-vector --yes 重建。`,
        );
      }
      docs = await legacy.fetch(ids, true);
    }
  } finally {
    await legacy.close().catch(() => { /* 关闭失败不影响后续重建 */ });
  }

  /**
   * 文档完整性闸门（auto-review 2026-12-07 抓出的 P0）：必须在**建 staging 之前**判定，
   * 否则要先白建一个库再失败。
   *
   * `fetch` 读回的文档在**没有正文**时 `text` 是 `undefined`（实测：只写 vector +
   * fields 的条目就是这种形态）。早期实现用 `typeof d.text === 'string'` 过滤，
   * 会把这些文档**静默丢掉**——迁移看起来成功，实际少了向量，且没有任何信号。
   *
   * 向量层没有 text 就无法写入（`upsert` 要求 text 或 vector；无 text 时无法重建
   * FTS 字段），因此这里**不做静默丢弃**：一旦发现这类文档就整体放弃迁移，
   * 让旧库原样保留、走 `ki restore --rebuild-vector` 从 KB 重建——那才是完整路径。
   */
  const missingText = docs.filter((d) => typeof d.text !== 'string' || d.text.length === 0);
  if (missingText.length > 0) {
    throw new Error(
      `旧向量集合有 ${missingText.length} 条文档没有正文（text 为空），就地迁移会丢失这些向量。`
      + `已放弃迁移（旧库保持原样），请改用 ki restore ${scope} --rebuild-vector --yes 从 KB 完整重建。`,
    );
  }

  // 2) 按新 schema 建 staging，把原向量原样写回（tag 归一化为数组）
  const newCfg = buildCreateConfig(scope);
  fs.mkdirSync(path.dirname(staging), { recursive: true, mode: 0o700 });
  /**
   * ⚠️ `create` 与后续写入必须在同一个 try 里：`create` 抛错时 staging 目录已被
   * `mkdirSync` 建出，若不在 catch 里清理就会留下残目录（下次同 PID 启动虽会清，
   * 但换 PID 后就永久堆在 collections/ 下干扰排查）。
   */
  let fresh: ZvecEngine;
  try {
    fresh = await ZvecEngine.create({ ...newCfg, dbPath: staging });
  } catch (err) {
    fs.rmSync(staging, { recursive: true, force: true });
    throw err;
  }
  try {
    const withoutVector = docs.filter((d) => !d.vector || d.vector.length === 0);
    if (withoutVector.length > 0) {
      // 取不到向量时回退到按 text 重新嵌入：只补这部分，其余仍复用原向量
      console.warn(`[vectors] 旧集合有 ${withoutVector.length} 条文档未取回向量，将重新嵌入这些条目`);
      await fresh.upsert(withoutVector.map((d) => ({
        id: d.id,
        text: d.text!,
        fields: {
          ...(d.fields ?? {}),
          [TAG_FIELD]: readTagsField((d.fields ?? {})[TAG_FIELD]),
        },
      })));
    }
    const withVector = docs.filter((d) => d.vector && d.vector.length > 0);
    if (withVector.length > 0) {
      await fresh.upsert(withVector.map((d) => ({
        id: d.id,
        text: d.text!,
        vector: d.vector,
        fields: {
          ...(d.fields ?? {}),
          // 旧库 tag 读回是 string，新 schema 必须是数组
          [TAG_FIELD]: readTagsField((d.fields ?? {})[TAG_FIELD]),
        },
      })));
    }
  } catch (err) {
    await fresh.close().catch(() => { /* best effort */ });
    fs.rmSync(staging, { recursive: true, force: true });
    throw err;
  }
  await fresh.close().catch(() => { /* best effort */ });

  // 3) 原子换位：旧库先挪开 → staging 就位 → 删备份
  try {
    if (fs.existsSync(target)) fs.renameSync(target, backup);
    fs.renameSync(staging, target);
    fs.rmSync(backup, { recursive: true, force: true });
  } catch (err) {
    // 回滚：target 若已被挪走且 staging 未就位，把旧库还原
    if (!fs.existsSync(target) && fs.existsSync(backup)) {
      try { fs.renameSync(backup, target); } catch { /* 还原也失败：保留 backup 供人工恢复 */ }
    }
    fs.rmSync(staging, { recursive: true, force: true });
    throw err;
  }

  console.log(`[vectors] 旧向量集合已就地迁移（tag: STRING → ARRAY_STRING，${docs.length} 条文档，复用原向量）`);
  return docs.length;
}

/**
 * 判定 open 失败是否属于「集合 schema 与当前版本不兼容**且可就地迁移**」。
 *
 * 用错误形态而非类型名单：`SchemaMismatchError` 从 worker 跨线程反序列化回来后
 * `name` 会保留、`instanceof` 不一定可靠；断言文案由 `validator.ts` 固定。
 *
 * ⚠️ **只认列类型不匹配**（`scalarFields[...]` / `metric`）。刻意**不**匹配
 * `schemaAssert.dimension`：维度不同意味着 embedding 模型变了，就地迁移无法修复
 * （旧向量维度与新集合维度不一致），必须走 `ki restore --rebuild-vector` 重新嵌入。
 * 若把它也纳入迁移分支，会白建一次 staging 再失败，报错还会被改写成
 * 「自动就地迁移失败」，把真正的处置方式（重建）埋掉。
 */
function isCollectionSchemaMismatch(err: unknown): boolean {
  const e = err as { name?: string; message?: string } | null;
  if (!e) return false;
  const name = String(e.name ?? '');
  const message = String(e.message ?? '');
  if (/schemaAssert\.dimension/i.test(message)) return false;
  return name === 'SchemaMismatchError'
    || /schemaAssert\.(scalarFields|metric)/i.test(message);
}

/**
 * 获取（或创建/打开）指定 scope 的进程内 ZvecEngine 实例。
 * 首次：dbPath 不存在 → create；已存在 → open（旧 schema 自动就地迁移后重开）。
 * 若已被其他进程持锁（如 ki mcp/server 常驻），直接抛 CollectionLockedException，
 * 避免 open 撞锁时挂起/抛出不可读的底层错误（MCP 路径未走 ensureVectorAvailable 时的兵底）。
 *
 * 并发安全：probe→create/open 全链路经 serializeEngineOp 串行化，且 open 带超时，
 * 保证 _enginePromise 必定 settle（失败即重置缓存，后续调用可重试自愈）。
 */
export function getEngine(scope = 'default'): Promise<ZvecEngine> {
  validateScope(scope);
  assertNoPendingVectorMigration(scope);
  const normalizedScope = scope;
  // 每次引擎访问刷新空闲计时（空闲释放锁依据）；CLI 未启用时无副作用
  touchEngineUse();
  const existing = _enginePromises.get(normalizedScope);
  if (existing) {
    const meta = _engineMeta.get(normalizedScope);
    if (meta) meta.lastUsedAt = Date.now();
    // 命中缓存前校验 dbPath。仅 daemon owner 需要：CLI 是短命进程，单命令内配置
    // 不会中途变化，且这里要调 ensureVectorLayout/getScopeCollectionPath（内含路径
    // 规范化 IO），会破坏
    // 原本“零 IO”的缓存命中快路径。
    if (process.env.KI_DAEMON_OWNER === '1') {
      const openedAt = _engineDbPaths.get(normalizedScope);
      const currentConfig = loadConfig();
      ensureVectorLayout(currentConfig);
      const current = getScopeCollectionPath(currentConfig, normalizedScope);
      if (openedAt !== undefined && openedAt !== current) {
        throw Object.assign(
          new Error(
            `scope "${normalizedScope}" 的向量目录在操作进行中发生变化：已打开句柄指向 ${openedAt}，`
            + `而当前配置解析为 ${current}。继续使用会把数据写到错误位置。`
            + '请执行 ki mcp stop && ki mcp --http --daemon 以新配置重启 daemon。'
          ),
          { code: 'DAEMON_IDENTITY_DRIFT' },
        );
      }
    }
    return existing;
  }
  const createCfg = buildCreateConfig(normalizedScope);
  // withEngine 会在 await getEngine 前预占 activeUses，避免句柄刚 ready 但调用方
  // 尚未恢复执行时被另一个 scope 误判为空闲并提前 LRU 淘汰。直接调用 getEngine
  // 的维护路径不预占，因此仍以 0 个活跃使用者登记。
  const reservedMeta = _engineMeta.get(normalizedScope);
  const enginePromise = serializeEngineOp(async () => {
      await enforceEngineLimit(normalizedScope);
      const openStartedAt = Date.now();
      const exists = await probeWithRetry(createCfg.dbPath);
      if (exists.locked) {
        throw new CollectionLockedException(lockedHint(createCfg.dbPath));
      }
      if (!exists.exists) {
        // zvec create 要求 dbPath 不存在；probe 对空目录返回 NOT_FOUND 时目录仍存在，
        // 先移除空目录（rmdirSync 仅删空目录，非空即抛错回退给 create 报错兜底）
        try {
          fs.rmdirSync(createCfg.dbPath);
        } catch {
          /* 忽略：非空目录/不可删，交由 create 报错 */
        }
        const engine = await withOpenTimeout(ZvecEngine.create(createCfg), '创建');
        const elapsed = Date.now() - openStartedAt;
        resourceMetrics.opened++;
        resourceMetrics.openMsTotal += elapsed;
        resourceMetrics.lastOpenMs = elapsed;
        resourceMetrics.openCount++;
        resourceMetrics.peakOpenCount = Math.max(resourceMetrics.peakOpenCount, resourceMetrics.openCount);
        return engine;
      }
      const openCfg = buildOpenConfig(normalizedScope);
      let engine: ZvecEngine;
      try {
        engine = await withOpenTimeout(ZvecEngine.open(openCfg), '打开');
      } catch (err) {
        /**
         * 旧 schema（tag=STRING）自动就地迁移后再打开（事件 #132）。
         *
         * 与 FTS 侧（`fts-client.ts::getEngine`）对齐：捕获 schema 不匹配 → 迁移 → 重开。
         * 迁移失败则原样抛出，绝不在半迁移状态上继续读写。
         *
         * ⚠️ 这里在 `serializeEngineOp` 内，迁移函数内部对 staging/legacy 的
         * open-close 与之互斥；不要再包一层 serialize（会自等待挂死）。
         */
        if (!isCollectionSchemaMismatch(err)) throw err;
        try {
          await migrateLegacyDenseCollection(normalizedScope);
        } catch (migrationErr) {
          /**
           * 迁移失败的两种性质必须分开说（auto-review 2026-12-07）：
           *   - 维度不符：`open` 其实能过（`schemaAssert` 只比列类型，维度在 upsert
           *     时校验），是**迁移内部写入**才暴露。此时「就地迁移」根本不是正确出路，
           *     必须重建。早期文案统一写「自动就地迁移失败」，会把真正的处置方式埋掉；
           *   - 其他（磁盘、权限、取不到向量等）：同样是确定性失败，一并给重建出路。
           */
          const inner = String((migrationErr as Error).message ?? '');
          const dimensionIssue = /vector dimension \d+ !== collection dimension \d+/i.test(inner);
          const head = dimensionIssue
            ? `scope "${normalizedScope}" 的向量维度与当前 embedding 配置不一致，无法就地迁移：`
            : `scope "${normalizedScope}" 的向量集合 schema 不兼容，自动就地迁移失败：`;
          /**
           * 内层（`migrateLegacyDenseCollection`）的失败原因已经带同一条重建指引时不再拼，
           * 否则文案会重复成「…重建。。请执行 ki restore … 重建。」（实测：ai-docs-v3 拦截保存）。
           */
          const remedy = inner.includes(`ki restore ${normalizedScope} --rebuild-vector --yes`)
            ? ''
            : `。请执行 ki restore ${normalizedScope} --rebuild-vector --yes 重建。`;
          throw Object.assign(
            new Error(`${head}${inner}${remedy}`, { cause: err }),
            { code: dimensionIssue ? 'VECTOR_DIMENSION_MISMATCH' : 'VECTOR_SCHEMA_MIGRATION_FAILED' },
          );
        }
        engine = await withOpenTimeout(ZvecEngine.open(openCfg), '打开');
      }
      const elapsed = Date.now() - openStartedAt;
      resourceMetrics.opened++;
      resourceMetrics.openMsTotal += elapsed;
      resourceMetrics.lastOpenMs = elapsed;
      resourceMetrics.openCount++;
      resourceMetrics.peakOpenCount = Math.max(resourceMetrics.peakOpenCount, resourceMetrics.openCount);
      return engine;
    });
  _enginePromises.set(normalizedScope, enginePromise);
  // 必须与 _enginePromises 同时登记：缺少这一步时 getEngine 的 dbPath 校验会因
  // openedAt 恒为 undefined 而永不触发，中途漂移保护形同虚设。
  _engineDbPaths.set(normalizedScope, createCfg.dbPath);
  // 若 withEngine 已预占租约，必须复用同一个对象；替换对象会让 finally
  // 递减旧引用，map 中的 activeUses 永远不归零，后续 LRU 会永久等待。
  const engineMeta = reservedMeta ?? { lastUsedAt: Date.now(), activeUses: 0, ready: false };
  engineMeta.lastUsedAt = Date.now();
  engineMeta.ready = false;
  _engineMeta.set(normalizedScope, engineMeta);
  enginePromise.then(() => {
    const meta = _engineMeta.get(normalizedScope);
    if (meta) meta.ready = true;
  }).catch(() => {});
  // 失败时重置缓存，允许下次重试
  enginePromise.catch(() => {
    if (_enginePromises.get(normalizedScope) === enginePromise) {
      _enginePromises.delete(normalizedScope);
      _engineDbPaths.delete(normalizedScope);
      _engineMeta.delete(normalizedScope);
    }
  });
  return enginePromise;
}

/**
 * 关闭 engine（terminate worker + 释放 LOCK）并重置缓存。
 * CLI per-call 命令结束时仍应调用：worker 空闲虽已 unref（#109，不调用也能退出），
 * 但只有这里走 worker `closeSync` 做优雅 flush 并立即释放 LOCK；不调用则锁要等进程
 * 结束由 OS 回收，且跳过 flush。
 */
export async function closeEngine(scope?: string): Promise<void> {
  // 传 scope 时只释放该 Collection；scope delete 等 daemon 内操作不能因为
  // 删除一个分片而关闭其他 scope 正在使用的 engine。无参仍保留全量关闭语义，
  // 供 CLI 进程收尾与 daemon shutdown 使用。
  const entries = scope
    ? [..._enginePromises.entries()].filter(([key]) => key === scope)
    : [..._enginePromises.entries()];
  for (const [key, promise] of entries) {
    // 同步清理两个 map 与 LRU 元数据：否则下次 open 时残留值可能误报漂移，
    // 或资源上限错误地把已关闭句柄算作占用。
    if (_enginePromises.get(key) === promise) _enginePromises.delete(key);
    _engineDbPaths.delete(key);
    _engineMeta.delete(key);
  }
  const promises = entries.map(([, promise]) => promise);
  if (promises.length > 0) {
    // close 也经 serializeEngineOp 串行化：worker 的 closeSync（释放 LOCK）+ terminate
    // 同样是原生操作，若与 reopen 的 probe/open 并发会触发 zvec 同进程原生竞态
    // （62% 概率永久阻塞，见 _engineOpTail 注释）。串行化后 close 与后续 open 互斥。
    await serializeEngineOp(async () => {
      try {
        for (const [key, promise] of entries) {
          const startedAt = Date.now();
          try { await (await promise).close(); } catch { /* ignore */ }
          const elapsed = Date.now() - startedAt;
          resourceMetrics.closed++;
          resourceMetrics.closeMsTotal += elapsed;
          resourceMetrics.lastCloseMs = elapsed;
          resourceMetrics.openCount = Math.max(0, resourceMetrics.openCount - 1);
        }
      } catch { /* ignore */ }
    });
  }
}

/** 测试用别名（等价 closeEngine） */
export const resetEngine = closeEngine;

/**
 * worker 不可用判定（duck-typing，与 dist 构建版本解耦）：
 * err.name === 'WorkerUnavailableError'（ZvecEngineError 基类以 new.target.name 设置）
 * 或消息含 "worker not open"（proxy.ts 状态检查的固定文案）。
 * 不用 instanceof/命名导入——旧构建产物缺新导出时 instanceof undefined 会崩。
 */
function isWorkerUnavailable(err: unknown): boolean {
  return err instanceof Error && (
    err.name === 'WorkerUnavailableError' || /worker not open/i.test(err.message)
  );
}

/**
 * 维度不匹配存在两种文案变体，必须都识别（否则前端两页口径分叉）：
 *   - 写入路径（engine.upsert 前置校验）：`embedding.dimension (1024) !== persisted dimension (4096)`
 *   - 检索路径（search/router 原生校验）：`vector dimension mismatch: expected 4096, got 1024`
 * 导出供前端/上层按语义判断，避免各自维护字符串匹配。
 */
export function isVectorDimensionMismatchMessage(message: string): boolean {
  return /embedding\.dimension \(\d+\) !== persisted dimension \(\d+\)/.test(message)
    || /vector dimension mismatch: expected \d+, got \d+/.test(message);
}

/**
 * 把维度不匹配归一化为带 code + 迁移指引的错误；非维度问题返回 undefined。
 *
 * 旧实现只归一化写入路径变体，检索路径的原生文案会裸抛到 HTTP 层：响应里 code 退化成
 * API_ERROR，前端只能靠字符串猜——于是"导入页提示先重建向量、搜索页只显示一行英文报错"。
 */
function classifyVectorDimensionMismatch(err: unknown, scope: string): Error | undefined {
  const message = err instanceof Error ? err.message : String(err);
  if (!isVectorDimensionMismatchMessage(message)) return undefined;
  if ((err as { code?: string } | null)?.code === 'VECTOR_DIMENSION_MISMATCH') return undefined;
  return Object.assign(
    new Error(`${message}；scope "${scope}" 的旧向量集合需要迁移。请执行 ki restore ${scope} --rebuild-vector --yes；迁移前仍可使用全文搜索`),
    { code: 'VECTOR_DIMENSION_MISMATCH' },
  );
}

/** 为一次 withEngine 调用预占租约，覆盖首次打开和 worker 自愈重试。 */
function reserveEngineLease(scope: string): EngineMeta {
  const meta = _engineMeta.get(scope) ?? { lastUsedAt: Date.now(), activeUses: 0, ready: false };
  meta.activeUses++;
  meta.lastUsedAt = Date.now();
  _engineMeta.set(scope, meta);
  return meta;
}

/**
 * engine 操作包装：在途保护 + 空闲续期 + worker 不可用自愈重试。
 *
 * 1. 在途保护：进入即 _inFlightOps++（idle timer 见此计数不打断）；
 *    完成后 finally 减计数并续期空闲起点（上一次调用的耗时不计入空闲）。
 * 2. 自愈重试：worker 已 closed 等（残余竞态兜底）时重置 engine 重开一次重试。
 *
 * 所有 engine 使用一律经此包装（getEngine 的直接 await 不受在途保护，
 * 会重演 idle close 竞态——见 enableIdleClose 注释）。
 */
/**
 * **只读诊断通道**：打开集合、执行一次只读操作、立即关闭，不进入引擎缓存池。
 *
 * 与 `withEngine` 的区别只有一点：**不传 `schemaAssert`**（见 `buildOpenConfig` 的 `strict`）。
 * 用途是让旧库（schema 与当前版本不符）仍能被诊断——读维度、读文档数，
 * 从而让 `restore --rebuild-vector` 等自救路径可执行。
 *
 * 为什么要"用完就关"而不是复用缓存：
 *   - 这条通道打开的引擎 **不满足当前 schema 契约**，一旦被缓存，后续写入/检索
 *     会拿到这个"合法但不兼容"的句柄，重新引入静默半坏；
 *   - 诊断是低频操作（重建前一次、健康检查偶尔），多开一次无害。
 *
 * ⚠️ 禁止用于任何写入或检索路径。
 */
async function withReadOnlyEngine<T>(scope: string, op: (engine: ZvecEngine) => Promise<T>): Promise<T> {
  /**
   * 若该 scope 已有打开的句柄，直接复用它。
   *
   * ★ 必要性（实测踩坑）：zvec **不允许同进程重复打开同一 collection**。
   * 跨维度重建的流程是「在暂存目录 `getEngine` 建好库 → 校验暂存维度
   * （`vectorCollectionDimension`）→ 切换目录」。第 2 步若无条件再 `open` 一次，
   * 会与已持有的句柄争锁并挂到 20s 超时，表现为
   * 「向量库只读打开超过 20000ms 未完成」——即使向量已全部写入成功（`succeeded: 4`）。
   * 复用句柄既避免争锁，也省一次 open。
   *
   * 缓存句柄一定是"当前配置下"打开的（`_engineDbPaths` 有身份校验），
   * 因此复用它读 `info()` 得到的 schema/维度就是对的。
   */
  if (_enginePromises.has(scope)) {
    return withEngine(scope, op);
  }
  const engine = await withOpenTimeout(ZvecEngine.open(buildOpenConfig(scope, false)), '只读打开');
  try {
    return await op(engine);
  } finally {
    try { await engine.close(); } catch { /* 关闭失败不影响诊断结果 */ }
  }
}

async function withEngine<T>(scope: string, op: (engine: ZvecEngine) => Promise<T>): Promise<T> {
  touchEngineUse();
  _inFlightOps++;
  // 预占租约必须在 getEngine 前完成：首次打开的 promise 解析后到调用方恢复
  // 之间存在 microtask 窗口，其他 scope 不得在此期间把该句柄当作空闲 LRU。
  let leasedMeta = reserveEngineLease(scope);
  try {
    try {
      const engine = await getEngine(scope);
      const current = _engineMeta.get(scope);
      if (current && current !== leasedMeta) {
        current.activeUses++;
        current.lastUsedAt = Date.now();
        leasedMeta = current;
      }
      return await op(engine);
    } catch (err) {
      if (!isWorkerUnavailable(err)) {
        throw classifyVectorDimensionMismatch(err, scope) ?? err;
      }
      // worker 已不可用（如 state=closed）：重置后重开重试一次
      // 只重置当前 scope；不同 scope 的 worker 允许并行，不能因一个分片
      // 的自愈重连而关闭其他 scope 正在执行的请求。
      await closeEngine(scope);
      // closeEngine 已移除旧 metadata；重开前重新预占，避免新句柄 ready
      // 后到 retry 调用方恢复之间再次被其他 scope 误判为空闲。
      leasedMeta = reserveEngineLease(scope);
      const engine = await getEngine(scope);
      const current = _engineMeta.get(scope);
      if (current && current !== leasedMeta) {
        current.activeUses++;
        current.lastUsedAt = Date.now();
        leasedMeta = current;
      }
      return await op(engine);
    }
  } finally {
    _inFlightOps--;
    if (leasedMeta) {
      leasedMeta.activeUses = Math.max(0, leasedMeta.activeUses - 1);
      leasedMeta.lastUsedAt = Date.now();
    }
    touchEngineUse();
  }
}

// ─── 可用性检测（替代 ensureMemAvailable） ───

/**
 * 检测向量服务是否可用。
 * - 本进程 engine 已打开/正在打开 → 直接复用单例状态（不重新 probe：
 *   重 probe 会被自家 LOCK 挡住而误报「被其他进程占用」，常驻服务内
 *   向量层会变成每进程只能用一次）
 * - dbPath 不存在 → 可用（首次 store 会 create）
 * - 被其他进程持锁 → 不可用（提示）
 * - 损坏 → 不可用（提示重建）
 */
export async function ensureVectorAvailable(
  scope?: string,
  opts?: { fastFail?: boolean },
): Promise<VectorAvailableResult> {
  // REQ-02：中断标记前置检测（传入 scope 时）——中断后给出可执行恢复引导（不阻断，继续执行）
  if (scope) {
    const guidance = interruptGuidance(scope);
    if (guidance) {
      process.stderr.write(`  ⚠ ${guidance}\n`);
    }
  }
  // engine 单例已存在（open 中或已 open）：等它 settle 即可，跳过 probe
  let normalizedScope: string | undefined;
  try { normalizedScope = scope ? resolveScope(loadConfig(), scope) : undefined; } catch (err) {
    return { available: false, reason: (err as Error).message, code: 'PROBE_ERROR' };
  }
  if (normalizedScope && _enginePromises.has(normalizedScope)) {
    try {
      await _enginePromises.get(normalizedScope);
      return { available: true };
    } catch (err) {
      // getEngine 已自行重置缓存；这里将失败原因直接作为不可用理由返回，
      // 不再另发一次 probe（避免重复开销与竞态窗口）
      if (err instanceof CollectionLockedException) {
        return { available: false, reason: err.message, code: 'LOCKED' };
      }
      return { available: false, reason: `向量服务初始化失败: ${(err as Error).message}`, code: 'PROBE_ERROR' };
    }
  }
  const config = loadConfig();
  const embedding = getEmbeddingConfig(config);
  if (!embedding.apiKey) {
    return { available: false, reason: 'embedding.apiKey 未配置', code: 'PROBE_ERROR' };
  }
  ensureVectorLayout(config);
  if (!scope) return { available: true };
  normalizedScope = resolveScope(config, scope);
  const dbPath = getScopeCollectionPath(config, normalizedScope);
  try {
    // fastFail（scope 枚举等轻量路径）：单次 probe 不重试，撞锁立即返回不可用。
    // 轻量接口不应为等锁白耗十余秒（重试留给必须过向量层的写入/检索路径）。
    const probe = await serializeEngineOp(() =>
      opts?.fastFail ? ZvecEngine.probe(dbPath) : probeWithRetry(dbPath),
    );
    if (probe.locked) {
      return {
        available: false,
        reason: lockedHint(dbPath),
        code: 'LOCKED',
      };
    }
    if (probe.exists && !probe.healthy) {
      return {
        available: false,
        reason: `向量库损坏（${dbPath}），建议执行 ki restore <scope> --from-snapshot 重建`,
        code: 'CORRUPTED',
      };
    }
    return { available: true };
  } catch (err) {
    if (err instanceof CollectionLockedException) {
      return { available: false, reason: lockedHint(dbPath), code: 'LOCKED' };
    }
    return { available: false, reason: `向量服务检测异常: ${(err as Error).message}`, code: 'PROBE_ERROR' };
  }
}

// ─── 检索（替代 memSearch） ───

/**
 * 语义检索（hybrid：语义 + FTS 关键词 + RRF），按 scope + tag 过滤。
 *
 * scope：单个或数组；多 scope 在各 Collection fan-out 后由应用层合并。
 * tags：可选。不传/空 → 不按 tag 过滤（搜索 scope 下全部 tag）；
 * 传单个 tag 或逗号分隔多个 tag → 多 tag 以 OR 组合（复用 buildScopeTagFilter）。
 */
export async function vectorSearch(params: {
  scope?: string;
  /** 多 scope：优先于 scope；数组成员逐个 resolve（strict 模式逐个校验） */
  scopes?: string[];
  query: string;
  limit?: number;
  tags?: string | string[]; // 数组：tag 值本身可能含逗号，join/split 往返会错拆；字符串：逗号分隔多 tag
  /**
   * 可选：要求同时包含全部这些标签（contain_all 交集）。仅记忆检索服务使用；
   * 不传时与既有行为完全一致（REQ-20261224-004）。
   */
  tagsAll?: string | string[];
  /**
   * 可选：排除同时包含任一这些标签的文档（not_contain_any）。
   * 用于 ki_search source=wiki 在检索层排除记忆（REQ-20261225-003 · S-01）；不传时行为不变。
   */
  excludeTags?: string | string[];
  threshold?: number;
  /** 查询 embedding 超时（ms）；未传时使用 embedding.queryTimeoutMs。 */
  timeoutMs?: number;
  /**
   * 库内评分算法（**仅多库 / 视图生效**）。
   *
   * `dynamic-ratio` 时由引擎在**库内**算好最终分并按最终分截断，上层不再重排 ——
   * 这样「字面分最高但名次一般」的文档不会在库内就被名次挤掉。
   *
   * ★ 单库不读这个值：单库固定用「字面加权 RRF」（`fts-weighted-rrf`，见 scoring.ts），
   *   与本参数列出的跨库算法不可比，混用会让单库结果随多库算法切换而漂移。
   *
   * `semantic-similarity`：绝对语义相似度 + 字面强度加成，两项都不含库内名次。
   */
  ranking?: 'weighted' | 'dynamic-ratio' | 'semantic-first' | 'calibrated-semantic' | 'calibrated-adaptive' | 'semantic-similarity' | 'semantic-fts-dominant' | 'semantic-fts-boost';
  /** 语义补充系数（calibrated-semantic 专用） */
  semanticBonus?: number;
  /**
   * 可选：直接传入查询向量（调用方已算好时复用，避免同一 query 二次 embedding）。
   * 与预计算缓存（getPrecomputedQueryVector）互不冲突：传了优先用传入值。
   */
  queryVector?: number[];
  /** 测试/嵌入适配器注入；生产调用不传，默认使用配置中的 provider。 */
  embeddingProvider?: Pick<EmbeddingProvider, 'embed' | 'dimension'>;
  /**
   * 降级回调（O1）：embedding 因瞬时外部问题失败、改用 FTS-only 检索时同步调用一次。
   * 调用方据此在响应上标注 degraded，避免"静默降级"被误认为语义检索正常。
   */
  onDegrade?: (reason: string) => void;
  /**
   * 单成员失败回调（视图 / 多 scope）。
   *
   * 提供后：某个 scope 的检索失败（维度不匹配 / 库被占用…）只**跳过该成员**，
   * 其余成员照常返回，失败信息交给调用方上报；
   * 不提供：保持原行为（整次检索失败），供只查一个库的调用方用。
   *
   * ★ 为什么需要：视图把「跨时期导入的一批库」聚成一个名字，其中某个库残留旧维度
   *   是常态。此时若整单失败，其余 N-1 个完好库一条也搜不到；而"Collection 不存在"
   *   这条兄弟错误路径一直是「跳过 + 上报」的（`findMissingScopeCollections`），
   *   两者口径必须一致。
   */
  onScopeError?: (scope: string, error: Error) => void;
}): Promise<VectorSearchResult[]> {
  const config = loadConfig();
  const scopes = (params.scopes ?? [params.scope ?? '']).map((s) => resolveScope(config, s));
  if (scopes.length === 0) throw new Error('scope 不能为空：至少传入一个 scope');
  const tagList = Array.isArray(params.tags)
    ? params.tags
    : params.tags
      ? params.tags.split(',').map((t) => t.trim()).filter(Boolean)
      : undefined;
  const tagsAllNorm = normalizeTags(params.tagsAll);
  // 记忆检索依赖 contain_all 隔离：传了 tagsAll 但归一化后为空会退化成「不过滤」，返回普通文档
  if (params.tagsAll !== undefined && tagsAllNorm.length === 0) {
    throw new Error('tagsAll 不能为空：记忆检索依赖 contain_all 隔离，空标签集合会导致越权命中普通文档');
  }
  const tagAllList = tagsAllNorm.length > 0 ? tagsAllNorm : undefined;
  const excludeList = normalizeExcludeTags(params.excludeTags);
  // fan-out 前只做一次 embedding；engine 侧改用预计算 vector + fts，
  // 保证多 scope 搜索不会按 scope 数量重复调用 embedding 服务。
  const existingScopes = scopes.filter((scope) => scopeCollectionExists(scope));
  if (existingScopes.length === 0) return [];
  const queryTimeoutMs = params.timeoutMs ?? config.embedding.queryTimeoutMs ?? DEFAULT_QUERY_EMBED_TIMEOUT_MS;
  // 查询向量（O3 + O1）：
  //   1) 复用 HTTP 层预计算结果——embedding 已移出 scope 占用窗口，慢 provider 不再
  //      拖同 scope 队列；预计算已失败时直接降级，不再重复等待第二个超时；
  //   2) 无预计算（CLI/stdio 等）现场 embed：短超时 + 0 重试（在线检索不接受 30s×3 长尾）；
  //   3) 瞬时外部问题（超时/网络/429/5xx）失败 → FTS-only 降级，而非整次查询失败。
  let queryVector: number[] | undefined = Array.isArray(params.queryVector) ? params.queryVector : undefined;
  let degradeReason: string | undefined;
  const precomputed = queryVector ? undefined : getPrecomputedQueryVector(params.query, queryTimeoutMs);
  if (precomputed?.kind === 'vector') {
    queryVector = precomputed.vector;
  } else if (precomputed?.kind === 'failed') {
    degradeReason = precomputed.reason;
  } else {
    try {
      queryVector = await embedQueryOnce(params.query, params.embeddingProvider ?? buildEmbedding(), {
        timeoutMs: queryTimeoutMs,
        retries: QUERY_EMBED_RETRIES,
      });
    } catch (err) {
      if (!isQueryEmbedDegradable(err)) throw err;
      degradeReason = `向量检索降级为关键词检索（查询 embedding 失败：${(err as Error).message}）`;
    }
  }
  if (degradeReason !== undefined) params.onDegrade?.(degradeReason);
  // 引擎层硬上限（MAX_TOPK=1000）：adapter 先收敛，避免任何调用方组合出 >1000 的 topk
  // 直接被引擎拒绝（CLI/MCP 的 limit 无上界，放大路径见 search.ts 的 tag 数乘法）。
  const topk = Math.min(params.limit ?? 10, SEARCH_TOPK_MAX);
  /** 单成员上限只在「调用方会处理成员级失败」时启用（多库 / 视图）；单库不设，避免大库冷启动被误杀 */
  const perScopeTimeoutMs = params.onScopeError ? PER_SCOPE_SEARCH_TIMEOUT_MS : undefined;
  /** 请求形态是否多库（视图 / `--scope a,b`）：决定走跨库算法还是单库算法 */
  const multiScopeRequest = existingScopes.length > 1;
  /**
   * 逐路查询，换取**分路原始分**（向量绝对相似度 / 字面 BM25）。
   *
   * 两条路都要它：
   * - 单库：单库公式是「向量名次分 + 字面权重 × 字面名次分」，没有 BM25 就算不出来；
   * - 多库：跨库合并要用两路绝对分，否则只能再跑一轮跨库全文检索
   *   （实测 12 库会把 3s 拖到分钟级）。
   *
   * 代价：一次 hybrid 变成两路查询。引擎内部两路**并行**，单库耗时接近原来的一次查询
   * （候选放大见下方 routeTopk），但仍比原生 `multiQuerySync` 多一次索引访问。
   */
  const wantRouteScores = true;
  /**
   * 单库固定用「字面加权 RRF」，多库用调用方选的跨库算法。
   *
   * `params.ranking` 是多库算法（weighted / dynamic-ratio…），对单库无意义 ——
   * 单库若跟着走，用户切换算法会让单库结果一起漂移，而两套公式的分数不可比。
   */
  const engineRanking = multiScopeRequest ? params.ranking : SINGLE_SCOPE_RANKING;
  const perScope = await Promise.all(existingScopes.map(async (scope): Promise<Hit[]> => {
    const filter = buildScopeTagFilter([scope], tagList, tagAllList, excludeList);
    try {
      const run = withEngine(scope, (engine) => engine.hybridSearch({
        ...(queryVector !== undefined ? { vector: queryVector } : {}),
        fts: params.query,
        topk,
        filter,
        ...(wantRouteScores
          ? {
              withRouteScores: true,
              ...(engineRanking !== undefined ? { ranking: engineRanking } : {}),
              ...(params.semanticBonus !== undefined ? { semanticBonus: params.semanticBonus } : {}),
            }
          : {}),
      }));
      if (perScopeTimeoutMs === undefined) return await run;
      const outcome = await withTimeoutFallback(run, (): Hit[] => [], perScopeTimeoutMs);
      if (outcome.timedOut) {
        // 超时与「抛错」同一处置：跳过该成员并上报，其余成员照常返回
        params.onScopeError?.(
          scope,
          new Error(`scope "${scope}" 检索超过 ${perScopeTimeoutMs / 1000}s 未返回（已跳过该成员，其余库结果不受影响）`),
        );
        return [];
      }
      return outcome.value;
    } catch (err) {
      // 保留底层 code（如 VECTOR_DIMENSION_MISMATCH）：HTTP 层按 code 回给前端，
      // 这里若丢掉，检索页就只能靠错误串猜，与导入页的口径会分叉。
      const cause = err as Error & { code?: string };
      const wrapped = Object.assign(
        new Error(`scope "${scope}" 检索失败：${cause.message}`),
        { code: cause.code },
      );
      // 调用方接了回调 = 允许「跳过坏成员、保留好成员」（视图 / 多 scope）
      if (params.onScopeError) {
        params.onScopeError(scope, wrapped);
        return [];
      }
      throw wrapped;
    }
  }));
  const hits: Hit[] = perScope.flat();
  const normalized = hits
    .map((h) => ({
      memoryId: h.id,
      content: h.text ?? String(h.fields?.[FTS_FIELD] ?? ''),
      score: h.score,
      tags: tagsOf(h.fields?.[TAG_FIELD]),
      group: h.fields?.[GROUP_FIELD] !== undefined ? String(h.fields[GROUP_FIELD]) : undefined,
      scope: h.fields?.[SCOPE_FIELD] !== undefined ? String(h.fields[SCOPE_FIELD]) : undefined,
      // 分路原始分：[向量路绝对相似度, 字面路 BM25]（仅多库请求携带）
      ...(h.routeScores
        ? { vectorScore: h.routeScores[0] ?? 0, ftsScore: h.routeScores[1] ?? 0 }
        : {}),
      ...(h.rrf !== undefined ? { rrfScore: h.rrf } : {}),
      ...(h.baseScore !== undefined ? { baseScore: h.baseScore } : {}),
    }))
    // 降级（FTS-only）时跳过 threshold：FTS 分数尺度（BM25 量级）与混合 RRF 分数
    // （~0.01–0.03 量级）不可比，套用用户按混合分数设定的阈值会造成不可预期的空结果；
    // 宁可多返回，由上层 degraded 标记告知调用方。
    //
    // ★ 多库 dynamic-ratio 同样跳过：它的分数是「(名次分 + 字面加成)/2」的**最终分**（0~0.1 量级），
    //   而 Threshold 滑块按加权融合（0~2.5 量级）设计 —— 用户沿用旧阈值（如 0.15）会把结果一次清空。
    //   单库不走这条算法（`ranking` 仅多库生效），仍然按原来的 RRF 分数与阈值比较。
    .filter((r) => degradeReason !== undefined
      || (multiScopeRequest && params.ranking === 'dynamic-ratio')
      || params.threshold === undefined
      || r.score >= params.threshold);
  return mergeVectorSearchHits([normalized], topk);
}

/**
 * 纯全文检索：不调用 embedding，只 fan-out 查询 hybrid Collection 的 FTS 索引
 * 与独立的 FTS-only Collection。两类结果统一为 VectorSearchResult，供上层沿用
 * Group/Relation/原文反查与去重逻辑。
 */
export async function fullTextSearch(params: {
  scope?: string;
  scopes?: string[];
  query: string;
  limit?: number;
  tags?: string | string[];
  /** 同 {@link vectorSearch} 的 tagsAll：要求同时包含全部标签（记忆检索专用，缺省不启用） */
  tagsAll?: string | string[];
  /** 同 {@link vectorSearch} 的 excludeTags：排除包含任一这些标签的文档（缺省不启用） */
  excludeTags?: string | string[];
  /** 同 {@link vectorSearch} 的 onScopeError：提供后单成员失败只跳过该成员 */
  onScopeError?: (scope: string, error: Error) => void;
}): Promise<VectorSearchResult[]> {
  const config = loadConfig();
  const scopes = (params.scopes ?? [params.scope ?? '']).map((s) => resolveScope(config, s));
  if (scopes.length === 0) throw new Error('scope 不能为空：至少传入一个 scope');
  const limit = Math.min(params.limit ?? 10, SEARCH_TOPK_MAX);
  const tagList = Array.isArray(params.tags)
    ? params.tags
    : params.tags
      ? params.tags.split(',').map((t) => t.trim()).filter(Boolean)
      : undefined;
  const tagsAllNorm = normalizeTags(params.tagsAll);
  // 记忆检索依赖 contain_all 隔离：传了 tagsAll 但归一化后为空会退化成「不过滤」，返回普通文档
  if (params.tagsAll !== undefined && tagsAllNorm.length === 0) {
    throw new Error('tagsAll 不能为空：记忆检索依赖 contain_all 隔离，空标签集合会导致越权命中普通文档');
  }
  const tagAllList = tagsAllNorm.length > 0 ? tagsAllNorm : undefined;
  const excludeList = normalizeExcludeTags(params.excludeTags);

  /** 统一的单成员失败处理：有回回调就跳过该成员，否则按原行为抛出 */
  const handleScopeFailure = (scope: string, err: unknown): VectorSearchResult[] => {
    const cause = err as Error & { code?: string };
    const wrapped = Object.assign(
      new Error(`scope "${scope}" 全文检索失败：${cause.message}`),
      { code: cause.code },
    );
    if (params.onScopeError) {
      params.onScopeError(scope, wrapped);
      return [];
    }
    throw wrapped;
  };

  const hybridScopes = scopes.filter((scope) => scopeCollectionExists(scope));
  const hybridHits = await Promise.all(hybridScopes.map(async (scope) => {
    const filter = buildScopeTagFilter([scope], tagList, tagAllList, excludeList);
    try {
      const hits = await withEngine(scope, (engine) => engine.ftsSearch({
        match: params.query,
        topk: limit,
        filter,
      }));
      return hits.map((hit) => ({
        memoryId: hit.id,
        indexType: 'dense' as const,
        content: hit.text ?? String(hit.fields?.[FTS_FIELD] ?? ''),
        score: hit.score,
        tags: tagsOf(hit.fields?.[TAG_FIELD]),
        group: hit.fields?.[GROUP_FIELD] !== undefined ? String(hit.fields[GROUP_FIELD]) : undefined,
        scope: hit.fields?.[SCOPE_FIELD] !== undefined ? String(hit.fields[SCOPE_FIELD]) : scope,
      } satisfies VectorSearchResult));
    } catch (err) {
      return handleScopeFailure(scope, err);
    }
  }));

  // FIX-4：一份内容一条 FTS 文档（tag 不参与 ftsId），故每个 scope 只查一次；
  // 标签过滤走 contain_any，不再按 tag 拆成 N 次请求。
  const ftsOnlyHits = await Promise.all(scopes.map(async (scope) => {
    try {
      const hits = await ftsOnlySearch({ scope, query: params.query, limit, tags: tagList, ...(tagAllList ? { tagsAll: tagAllList } : {}), ...(excludeList ? { excludeTags: excludeList } : {}) });
      return hits.map((hit) => ({
        memoryId: hit.ftsId,
        indexType: 'fts' as const,
        ftsId: hit.ftsId,
        content: hit.content,
        score: hit.score,
        tags: hit.tags,
        group: hit.group,
        scope: hit.scope ?? scope,
      } satisfies VectorSearchResult));
    } catch (err) {
      return handleScopeFailure(scope, err);
    }
  }));

  return mergeVectorSearchHits([...hybridHits, ...ftsOnlyHits], limit);
}

// ─── 存储（替代 memStore / memBulkStore） ───

/**
 * 存储单条文本（幂等 upsert）。
 */
export async function vectorStore(params: {
  scope: string;
  text: string;
  /** 文档标签：数组或逗号分隔字符串。不传 = 无标签（写空数组） */
  tags?: string | string[];
  group?: string;
}): Promise<VectorStoreResult> {
  if (params.text.length > MAX_TEXT_LENGTH) {
    throw new Error(`text 超过 ${MAX_TEXT_LENGTH} 字符限制（当前 ${params.text.length}）`);
  }

  const scope = resolveScope(loadConfig(), params.scope);
  const tags = normalizeTags(params.tags);

  const docId = generateDocId(params.text, scope);
  const result = await withEngine(scope, (engine) => engine.upsert([{
    id: docId,
    text: params.text,
    fields: {
      // 恒写数组（§4.3 E1）：省略字段会让 upsert 静默清空已有标签
      [TAG_FIELD]: tags,
      [SCOPE_FIELD]: scope,
      ...(params.group ? { [GROUP_FIELD]: params.group } : {}),
    },
  }]));

  if (result.failed > 0) {
    const reason = result.errors?.[0]?.reason ?? 'unknown';
    throw new Error(`向量存储失败: ${reason}`);
  }
  return { docId };
}

/**
 * 触发索引整理（optimize）——S-01（REQ-20261009-003）。
 *
 * 语义（勿改，均有设计依据）：
 *   - 经 `withEngine` 在目标 scope 的 collection 上调用**原生异步** `optimize({concurrency})`；
 *   - **超时 = 中断**：超过 `timeoutMs` 即返回 `degraded:'timeout'`——原生无 abort API，
 *     进程退出会终止 worker，故**不声称"底层继续跑完"**；可观测靠 readiness/indexState，
 *     恢复靠重试入口（`ki index-optimize` / `POST /api/vector/optimize`）；
 *   - 引擎不可用（锁被占/损坏）按 `degraded:'unavailable'` 区分，便于上层给不同文案；
 *   - 本函数**不抛错**：整理属"可失败的辅助动作"，失败不得判导入任务失败（N4/N8/N9）。
 */
export interface OptimizeIndexOptions {
  /** 整理线程数；未传 = 引擎自动（实验 1：1 ≈ 1.0 核，自动峰值可达 4.3 核） */
  concurrency?: number;
  /** 等待上限（默认 600s）；超时按"中断"处理 */
  timeoutMs?: number;
}

export type OptimizeIndexOutcome =
  | { ok: true; wallMs: number; skipped?: 'collection-missing' }
  | { ok: false; degraded: 'timeout' | 'unavailable' | 'error'; reason: string; waitedMs: number };

export async function optimizeVectorIndex(
  scope: string,
  options: OptimizeIndexOptions = {},
): Promise<OptimizeIndexOutcome> {
  const { concurrency, timeoutMs = 600_000 } = options;
  const startedAt = Date.now();
  // ★ 必须包在 async IIFE 内：`withEngine` 可能在返回 Promise **之前**同步抛错
  //   （如 scope 校验失败），裸 `.catch()` 接不住 ⇒ 违反本函数"不抛错"的契约。
  type WorkResult = { ok: true; skipped?: 'collection-missing'; error: undefined } | { ok: false; error: string };
  const work = (async (): Promise<WorkResult> => {
    try {
      /**
       * 库不存在 ⇒ 没有可整理的索引，直接按"无操作成功"返回。
       *
       * 不能直接 `withEngine`：`getEngine` 的 create 自愈会为它**建出一个空库并登记常驻句柄**
       * （与 `vectorDelete` 同源，见 REQ-20261117-001 的实证：不存在的 scope 被建出 5 项目录），
       * 且空库一旦建出，`scopeCollectionExists` 从此返回 true，「该 scope 从未初始化」被永久掩盖。
       * 守卫放在 try 内：`scopeCollectionExists` 自己会抛（scope 非法 / 迁移未完成），
       * 与改动前 `getEngine` 抛出同一条错误、同样被归一为 degraded，不构成回归。
       */
      if (isCollectionAbsent(scope)) return { ok: true, skipped: 'collection-missing', error: undefined };
      await withEngine(scope, (engine) => engine.optimize(concurrency !== undefined ? { concurrency } : undefined));
      return { ok: true, error: undefined };
    } catch (err) {
      return { ok: false, error: (err as Error).message };
    }
  })();
  const outcome = await withTimeoutFallback(
    work,
    () => ({ ok: false as const, error: `索引整理未在 ${timeoutMs}ms 内完成（已中断等待）` }),
    timeoutMs,
  );
  const waitedMs = Date.now() - startedAt;
  if (outcome.timedOut) {
    return { ok: false, degraded: 'timeout', reason: outcome.value.error ?? 'timeout', waitedMs };
  }
  if (!outcome.value.ok) {
    const reason = outcome.value.error ?? 'unknown';
    // 锁被占 / 集合损坏 ⇒ 归为 unavailable（上层文案与"真实错误"区分开）
    const unavailable = /LOCKED|锁|被其他进程占用|CORRUPT|NOT_FOUND/i.test(reason);
    return { ok: false, degraded: unavailable ? 'unavailable' : 'error', reason, waitedMs };
  }
  return { ok: true, wallMs: waitedMs, ...(outcome.value.skipped ? { skipped: outcome.value.skipped } : {}) };
}

/**
 * 批量存储（幂等 upsert）。
 */
export async function vectorBulkStore(params: {
  scope: string;
  entries: { text: string; tags?: string | string[]; group?: string }[];
}, options: VectorBulkStoreOptions = {}): Promise<VectorBulkStoreResult> {
  if (params.entries.length === 0) {
    return { total: 0, totalItems: 0, attempted: 0, succeeded: 0, failed: 0, cancelledItems: 0, results: [] };
  }

  const scope = resolveScope(loadConfig(), params.scope);

  const docs = params.entries.map((e) => {
    const tags = normalizeTags(e.tags);
    return {
      id: generateDocId(e.text, scope),
      text: e.text,
      fields: {
        // 恒写数组（§4.3 E1）
        [TAG_FIELD]: tags,
        [SCOPE_FIELD]: scope,
        ...(e.group ? { [GROUP_FIELD]: e.group } : {}),
      },
    };
  });

  // 相同 text+scope（tag 已不参与 docId）会生成同一个幂等 docId。调度器要求批内
  // docId 唯一，因此按最终 docId 合并请求；结果仍按原始 entries 回映射。
  // 合并时**取并集**而非覆盖：同一 text 的两条 entry 标签不同，覆盖会丢掉前一条的标签。
  const uniqueDocs: typeof docs = [];
  const uniqueById = new Map<string, number>();
  for (const doc of docs) {
    const existingIndex = uniqueById.get(doc.id);
    if (existingIndex === undefined) {
      uniqueById.set(doc.id, uniqueDocs.length);
      uniqueDocs.push(doc);
    } else {
      // 标签取并集：同 text 的两条 entry 若标签不同，直接覆盖会丢掉前一条的标签
      // （tag 已不参与 docId，两条会落到同一个 id 上）。
      const prev = uniqueDocs[existingIndex];
      const merged = new Set<string>([
        ...(prev.fields[TAG_FIELD] as string[]),
        ...(doc.fields[TAG_FIELD] as string[]),
      ]);
      uniqueDocs[existingIndex] = {
        ...doc,
        fields: { ...doc.fields, [TAG_FIELD]: [...merged] },
      };
    }
  }

  const writeOptions: ZvecWriteOptions = {
    scheduler: getEmbeddingSchedulerRuntime(options.scheduler),
    abortSignal: options.abortSignal,
    onProgress: options.onProgress,
    onBatchPersisted: options.onBatchPersisted,
  };
  const result = await withEngine(scope, (engine) => engine.upsert(uniqueDocs, writeOptions));

  // 组装逐项结果（WriteResult.errors 按 doc id 定位）
  const errorById = new Map<string, string>();
  for (const e of result.errors ?? []) {
    errorById.set(e.id, e.reason);
  }
  const cancelledIds = new Set(result.cancelledItems ?? []);
  const notProcessedIds = new Set(result.notProcessedItems ?? []);
  const failedIds = new Set(result.failedItems ?? []);
  const metadataPendingIds = new Set(result.metadataPendingItems ?? []);
  const results: BulkStoreItemResult[] = docs.map((d, i) => {
    const err = errorById.get(d.id);
    if (cancelledIds.has(d.id)) {
      return { index: i, success: false, error: '向量化已取消，条目尚未提交' };
    }
    if (notProcessedIds.has(d.id)) {
      return {
        index: i,
        success: false,
        notProcessed: true,
        error: result.stopReason?.reason ?? '系统性向量故障，条目尚未尝试',
      };
    }
    if (metadataPendingIds.has(d.id)) {
      return { index: i, success: false, error: 'zvec 已写入但元数据尚未完成，请重试元数据回写' };
    }
    if (failedIds.has(d.id)) {
      return { index: i, success: false, error: err ?? result.stopReason?.reason ?? '批次持久化失败，后续批次已停止' };
    }
    return err
      ? { index: i, success: false, error: err }
      : { index: i, memoryId: d.id, success: true };
  });

  const succeeded = results.filter((item) => item.success).length;
  const cancelled = results.filter((item) => cancelledIds.has(docs[item.index].id)).length;
  const notProcessed = results.filter((item) => notProcessedIds.has(docs[item.index].id)).length;
  const metadataPending = results.filter((item) => metadataPendingIds.has(docs[item.index].id)).length;
  const failed = results.length - succeeded - cancelled - metadataPending - notProcessed;
  const attempted = results.length - cancelled - notProcessed;
  const status: VectorBulkStoreResult['status'] = result.stopReason
    ? 'failed'
    : cancelled > 0
    ? (succeeded > 0 ? 'partial' : 'cancelled')
    : failed > 0 || metadataPending > 0
      ? (succeeded > 0 ? 'partial' : 'failed')
      : 'succeeded';

  return {
    total: params.entries.length,
    totalItems: params.entries.length,
    attempted,
    succeeded,
    failed,
    results,
    metadataPending,
    metadataPendingItems: result.metadataPendingItems,
    cancelled,
    cancelledItems: result.cancelled,
    notProcessed,
    notProcessedItems: result.notProcessedItems,
    failedItems: result.failedItems,
    status,
    stopReason: result.stopReason,
  };
}

// ─── 删除（供 sync-relation / delete-relation 后续使用） ───

/** vectorDelete 结果：errors/failed 只计真实失败，NOT_FOUND 视为幂等成功。 */
export interface VectorDeleteResult {
  deleted: number;
  /** 真实失败条数（不含 NOT_FOUND） */
  failed: number;
  /** 真实失败的 doc id；底层未逐条归因时为本次全部待删 id（保守） */
  failedIds: string[];
  /** 本就不存在的 doc id（幂等成功，但管理面需要如实回显） */
  notFoundIds: string[];
  errors: { id: string; code: string; reason: string }[];
}

/**
 * 把引擎逐条删除结果归一化为 VectorDeleteResult（纯函数，供实现与测试共用）。
 *
 * NOT_FOUND（doc 本就不存在）视为幂等成功：删除的目标状态就是"它不存在"，
 * 误报失败会让调用方保留本应清掉的 memoryId（缓存谎称文档已向量化）。
 * 归一化集中在此处，调用方直接用 failed/failedIds，不再各自过滤。
 */
export function normalizeVectorDeleteResult(
  ids: string[],
  reported: { ok: number; failed?: number; errors?: { id: string; code: string; reason: string }[] },
): VectorDeleteResult {
  const reportedErrors = reported.errors ?? [];
  const realErrors = reportedErrors.filter((e) => e.code !== 'NOT_FOUND');
  // 底层只给失败总数、或未把失败归因到具体 id 时，保守认为全部待删 id 都可能残留，
  // 让调用方继续追踪，而不是静默丢弃引用。
  const unattributed = (reported.failed ?? 0) > reportedErrors.length || realErrors.some((e) => !e.id);
  const failedIds = unattributed ? [...new Set(ids)] : [...new Set(realErrors.map((e) => e.id).filter(Boolean))];
  return {
    deleted: Math.max(0, reported.ok),
    failed: unattributed ? (reported.failed ?? failedIds.length) : failedIds.length,
    failedIds,
    notFoundIds: reportedErrors.filter((e) => e.code === 'NOT_FOUND').map((e) => e.id),
    errors: realErrors,
  };
}

/** 按 doc id 删除 dense 向量（空 ids 短路，不触碰引擎）。 */
export async function vectorDelete(params: {
  scope: string;
  ids: string[];
}): Promise<VectorDeleteResult> {
  // strict 档下校验 scope（删除按 doc id 全局定位，scope 仅用于护栏一致性）
  const scope = resolveScope(loadConfig(), params.scope);
  const ids = [...new Set(params.ids.filter(Boolean))];
  if (ids.length === 0) return normalizeVectorDeleteResult(ids, { ok: 0, failed: 0 });
  /**
   * 库不存在 ⇒ 没有可删的向量，直接按 NOT_FOUND 返回。
   *
   * 不能直接 `withEngine`：`getEngine` 的 create 自愈会为它**建一个空库并登记常驻句柄**
   * （实测：删除前 `collections/<scope>` 不存在 → 删除后目录出现 5 项）。写/检索需要自愈，
   * 删除不需要 —— 且空库一旦建出，`scopeCollectionExists` 从此返回 true，
   * 「该 scope 从未初始化」这一事实就被掩盖了。判据与 `vectorDeleteScope` 同口径。
   */
  if (isCollectionAbsent(scope)) {
    return normalizeVectorDeleteResult(ids, {
      ok: 0,
      failed: 0,
      errors: ids.map((id) => ({ id, code: 'NOT_FOUND', reason: 'collection not found' })),
    });
  }
  const reported = await withEngine(scope, (engine) => engine.delete(ids));
  return normalizeVectorDeleteResult(ids, reported);
}

// ─── 管理面（scope / doc 命令；绕过 strict 白名单，仅做字符校验） ───
//
// 注意：管理命令需能操作"未注册但向量层有数据"的 scope，故这些函数一律用
// validateScope（仅字符安全）而非 resolveScope（会按 strict 白名单拒绝）。

const LIST_ALL_LIMIT = 10_000;

/**
 * S0-1（REQ-20260930-002）：倍增扫描的硬上限。
 * listIds 无 offset 分页（zvec querySync 仅 topk+filter），取全只能倍增 limit 重查；
 * 超过本上限时：计数路径 fail-loud（拒绝低报值作为破坏性操作预告），
 * 标签扫描返回 truncated:true（明确标记不完整）。1.28M 覆盖目标规模（100 万 chunk）。
 * 导出供 tag.ts CLI 对 --scan-limit 显式值做同源 clamp。
 */
export const SCAN_HARD_CAP = 1_280_000;

/** 标签扫描分批 fetch 的批大小（避免一次取回全部文档的峰值内存）。 */
const TAG_FETCH_BATCH = 5_000;

/**
 * 构建 scope + tag 过滤：scope 单值必等 / 多值 OR；tags 非空时用 `contain_any`（OR 语义）。
 * tags 为空/未传 → 不按 tag 过滤（覆盖该（些）scope 下全部文档）。
 *
 * FIX-4：`tags` 是 `ARRAY_STRING`，必须用包含式操作符；`==` 对数组字段会报
 * `Contain_* rel expr only works with array data type`。超过 32 个值由
 * `compiler.ts` 自动分批（对调用方透明）。
 */
function buildScopeTagFilter(scopes: string[], tags?: string[], tagsAll?: string[], excludeTags?: string[]): Filter {
  if (scopes.length === 0) throw new Error('scope 不能为空：至少传入一个 scope');
  const scopeConds: Filter[] = scopes.map((s) => ({ field: SCOPE_FIELD, op: '==', value: s }));
  const scopeCond: Filter = scopeConds.length === 1 ? scopeConds[0] : { or: scopeConds };
  const cleaned = (tags ?? []).map((t) => normalizeTag(t)).filter((t) => t.length > 0);
  const cleanedAll = (tagsAll ?? []).map((t) => normalizeTag(t)).filter((t) => t.length > 0);
  if (tagsAll !== undefined && tagsAll.length > 0 && cleanedAll.length === 0) {
    throw new Error('tagsAll 不能为空：contain_all 标签集归一化后为空，拒绝退化为不过滤查询');
  }
  const cleanedExclude = (excludeTags ?? []).map((t) => normalizeTag(t)).filter((t) => t.length > 0);
  const conds: Filter[] = [scopeCond];
  if (cleaned.length > 0) conds.push({ field: TAG_FIELD, op: 'contain_any', values: cleaned });
  // 记忆检索专用（REQ-20261224-004）：必须同时含全部标签（内置记忆标签 + 锚点编码标签）
  if (cleanedAll.length > 0) conds.push({ field: TAG_FIELD, op: 'contain_all', values: cleanedAll });
  // 来源隔离（REQ-20261225-003 · S-01）：排除含任一标签的文档（引擎 NOT CONTAIN_ANY）
  if (cleanedExclude.length > 0) conds.push({ field: TAG_FIELD, op: 'not_contain_any', values: cleanedExclude });
  return conds.length === 1 ? scopeCond : { and: conds };
}

/** 归一化 excludeTags（trim + 小写 + 去空）；全空返回 undefined（视为不传，避免空 NOT CONTAIN_ANY 误放行） */
function normalizeExcludeTags(input?: string | string[]): string[] | undefined {
  const list = Array.isArray(input) ? input : input ? input.split(',') : [];
  const cleaned = list.map((t) => normalizeTag(t)).filter((t) => t.length > 0);
  return cleaned.length > 0 ? [...new Set(cleaned)] : undefined;
}

/** 只读路径使用：不存在/空 Collection 视为空 scope，避免查询意外创建新库。 */
/**
 * 该 scope 的 dense collection 是否已存在（且看起来是一个**真的集合**）。
 *
 * 导出给「按 id 删除」的调用方做前置判断：`vectorDelete` 走 `withEngine`，
 * 对不存在的 collection 会**打开/创建**一个空库（进程内留下常驻句柄，脚本与单测因此不退出），
 * 而「库里没有这个 scope」本身就等价于「没有可删的向量」。
 *
 * ★ 判据是「目录内有 zvec 布局文件（`manifest*` / `idmap*`）」，不是「目录非空」：
 * 目录里落一个无关文件（拷贝残留、手工 touch）时，非空判据会把它当成集合 ⇒ 删除/整理进引擎
 * ⇒ probe 对非集合目录 3s 超时被误判 locked ⇒ 报「被其他进程占用或存在崩溃残留」并白重试 6s。
 *
 * ⚠️ 该判据依赖 zvec 的磁盘布局。升级 zvec 后若这两个前缀都改名，判据会退化成 false
 * （删除/整理变静默 no-op）——`test/vector-optimize-no-create.test.ts` 用真实建库断言
 * 「真集合判为 true」，用来守住这条依赖。
 *
 * 读路径（listDocs / fetchDocs / listTags / dbStats 等）也用本函数做前置判断：集合正在创建、
 * 布局文件尚未落盘的那一瞬间会被判为「无库」→ 读返回空（此前是进引擎 open，可能报错或阻塞）。
 * 属"保守返回空"而非"返回错误"，但确实是行为差异，改判据时须留意。
 */
export function scopeCollectionExists(scope: string): boolean {
  assertNoPendingVectorMigration(scope);
  const config = loadConfig();
  const dbPath = getScopeCollectionPath(config, scope);
  let entries: string[];
  try {
    if (!fs.statSync(dbPath).isDirectory()) return false;
    entries = fs.readdirSync(dbPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw err;
  }
  return entries.some((name) => name === 'manifest' || name.startsWith('manifest.')
    || name === 'idmap' || name.startsWith('idmap.'));
}

/**
 * 「没有可操作的 Collection」判据：删除 / 整理这类**无需自愈建库**的操作据此短路。
 *
 * 两个条件必须同时成立：
 *  1. 磁盘上该 scope 的 Collection 不存在；
 *  2. 本进程**没有已打开的句柄**。
 *
 * 第 2 条不能省：有句柄说明这个库曾经存在（典型是 daemon 配置的向量路径中途漂移，
 * `getEngine` 命中缓存时靠 `DAEMON_IDENTITY_DRIFT` 把这种情况显式报出来）。
 * 只看磁盘会让这类「库其实还在、只是路径对不上」的故障被静默当成「从来没有过」，
 * 把原本 fail-loud 的保护吞掉。
 */
export function isCollectionAbsent(scope: string): boolean {
  return !_enginePromises.has(scope) && !scopeCollectionExists(scope);
}

/**
 * 迁移目录切换跨多次 rename，并非原子完成；未完成事务必须显式恢复后才允许读写。
 *
 * 两种中断形态都要拦住：
 *  1. 事务标记仍在（正常崩溃窗口：标记先于 rename 写入，最后一步才删除）；
 *  2. 标记已丢失但 live Collection 不见了、migration-backups 里仍有该 scope 的旧集合
 *     （标记被外部清理 / 手工挪动目录）——此时放任 getEngine 会在原址创建空库，
 *     用户以为迁移完成，实际旧数据全在备份目录里静默沉睡。
 */
export function assertNoPendingVectorMigration(scope: string): void {
  const config = loadConfig();
  const markerPath = getVectorMigrationMarkerPath(config, scope);
  if (fs.existsSync(markerPath)) {
    let recoveryHint = '';
    try {
      const marker = JSON.parse(fs.readFileSync(markerPath, 'utf-8')) as { backupPath?: unknown; cacheBackupPath?: unknown };
      const backup = typeof marker.backupPath === 'string' ? `；旧集合备份：${marker.backupPath}` : '';
      const cache = typeof marker.cacheBackupPath === 'string' ? `；relations-cache 备份：${marker.cacheBackupPath}` : '';
      recoveryHint = `${backup}${cache}`;
    } catch {
      recoveryHint = '；事务标记也无法读取，请检查该文件内容及 migration-backups 目录';
    }
    throw Object.assign(new Error(
      `scope "${scope}" 的向量迁移未完成（${markerPath}）；所有检索与写入暂时停止${recoveryHint}。`
      + `请执行 ki restore ${scope} --rebuild-vector --yes 自动回退并重试；若事务标记损坏，请先根据备份人工恢复`
    ), { code: 'VECTOR_MIGRATION_INTERRUPTED' });
  }

  // 标记缺失但备份仍在：仅当 live Collection 确实不见时才判定为迁移可能中断。
  let liveExists = true;
  try {
    liveExists = fs.statSync(getScopeCollectionPath(config, scope)).isDirectory();
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') liveExists = false;
    else throw err;
  }
  if (liveExists) return;
  const backups = listVectorMigrationBackups(config, scope);
  if (backups.length === 0) return;
  throw Object.assign(new Error(
    `scope "${scope}" 的向量集合目录缺失，但 migration-backups 中存在旧集合备份：${backups.join(', ')}；`
    + '迁移可能中断，禁止自动创建空库以免掩盖旧数据。'
    + `请执行 ki restore ${scope} --rebuild-vector --yes 自动回退并重试`
  ), { code: 'VECTOR_MIGRATION_INTERRUPTED' });
}

/**
 * 找出「已解析为合法 scope、但 Collection 目录不存在或为空」的 scope。
 *
 * vectorSearch 的 fan-out 会静默过滤掉这些 scope（避免查询意外创建新库），
 * 但过滤本身就是一次静默漏召回：调用方必须能拿到名单并显式告知用户，
 * 否则“迁移未完成 / 目录被外部删除”会表现为“搜不到”，无任何可诊断信息。
 */
export function findMissingScopeCollections(scopes: string[]): string[] {
  return scopes.filter((scope) => !scopeCollectionExists(scope));
}

function toDocInfo(d: { id: string; text?: string; fields?: Record<string, unknown> }): VectorDocInfo {
  return {
    docId: d.id,
    scope: d.fields?.[SCOPE_FIELD] !== undefined && d.fields?.[SCOPE_FIELD] !== null ? String(d.fields[SCOPE_FIELD]) : undefined,
    tags: tagsOf(d.fields?.[TAG_FIELD]),
    content: d.text ?? String(d.fields?.[FTS_FIELD] ?? ''),
  };
}

/**
 * 列出指定 scope 下文档（listIds + fetch）。
 * 顺序为引擎内部顺序（无排序保证），取前 limit 条。
 */
export async function vectorListDocs(params: {
  scope: string;
  tags?: string[];
  limit?: number;
}): Promise<VectorDocInfo[]> {
  validateScope(params.scope);
  if (!scopeCollectionExists(params.scope)) return [];
  const filter = buildScopeTagFilter([params.scope], params.tags);
  return withEngine(params.scope, async (engine) => {
    const ids = await engine.listIds(filter, params.limit ?? 10);
    if (ids.length === 0) return [];
    const docs = await engine.fetch(ids, false);
    return docs.map(toDocInfo);
  });
}

export interface VectorFetchDocsOptions {
  /**
   * 只在该 scope 内查找。
   *
   * ★ 发布路径（`runFinish`）的 docId 由 `generateDocId(text, draft.scope)` 生成，
   *   必然属于当前 scope。不限定 scope 会打开其它 Collection：旧 schema 库在 open
   *   阶段触发自动迁移，既可能把无关库写盘，也会让「另一个库打不开」变成当前 scope
   *   的保存失败（实测：wiki-test 保存被 ai-docs-v3 阻断，报错还指向后者）。
   */
  scope?: string;
  /**
   * 跨 scope 扫描时某个库无法打开：记录后跳过，不再让单个坏库中断整体查找。
   * 需要知道跳过了哪些库的调用方传此回调（doc delete 预览用它如实提示）。
   */
  onScopeError?: (scope: string, error: Error) => void;
}

/**
 * 按 doc id 批量取回文档（供发布查重与 doc delete 删前预览）。
 */
export async function vectorFetchDocs(ids: string[], opts: VectorFetchDocsOptions = {}): Promise<VectorDocInfo[]> {
  if (ids.length === 0) return [];
  // 已知归属：只打开目标 scope，避免无关集合被 open（open 旧库会触发就地迁移）。
  // 用 !== undefined 而非 truthy 判断：误传空串时应被 validateScope 拒绝，
  // 而不是静默退化成「跨 scope 全量扫描」——那正是本函数要修的缺陷。
  if (opts.scope !== undefined) {
    validateScope(opts.scope);
    if (!scopeCollectionExists(opts.scope)) return [];
    const docs = await withEngine(opts.scope, (engine) => engine.fetch(ids, false));
    return docs.map(toDocInfo);
  }
  const config = loadConfig();
  ensureVectorLayout(config);
  const root = getCollectionsRoot(config);
  if (!fs.existsSync(root)) return [];
  const scopes = fs.readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .filter((scope) => /^[a-zA-Z0-9_-]+$/.test(scope));
  const found: VectorDocInfo[] = [];
  for (const scope of scopes) {
    try {
      // scopeCollectionExists 也会 assertNoPendingVectorMigration，同样必须逐库隔离
      if (!scopeCollectionExists(scope)) continue;
      const docs = await withEngine(scope, (engine) => engine.fetch(ids, false));
      found.push(...docs.map(toDocInfo));
    } catch (error) {
      opts.onScopeError?.(scope, error as Error);
    }
    if (found.length >= ids.length) break;
  }
  return found;
}

/**
 * 枚举向量层出现过的所有 scope（distinct）。
 * 引擎无 distinct/count API：listIds 全量 + fetch 取 scope 字段去重，
 * 受 scanLimit 约束（默认 10000）——大库下为"已扫描范围内"的 scope。
 */
export async function vectorListScopes(scanLimit: number = LIST_ALL_LIMIT): Promise<string[]> {
  void scanLimit;
  const config = loadConfig();
  ensureVectorLayout(config);
  if (!fs.existsSync(getCollectionsRoot(config))) return [];
  return fs.readdirSync(getCollectionsRoot(config), { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && /^[a-zA-Z0-9_-]+$/.test(entry.name))
    .map((entry) => entry.name);
}

/**
 * 枚举指定 scope 下出现过的所有 tag（distinct + 计数）。
 * 引擎无 distinct/group-by：listIds(scope) + fetch，内存按 tag 字段分组计数。
 *
 * S0-1（2026-10-08）：默认不再固定 10,000 上限近似——listIds 无 offset 分页，
 * 采用倍增 limit 重查直到取全（10k → 20k → … ≤ SCAN_HARD_CAP）；达到硬上限时
 * truncated:true 表示"已扫描范围内"的近似结果（标签可能漏）。
 * 显式传入 scanLimit 视为硬上限不倍增（CLI 成本控制的既有逃生口）。
 * FIX-4：内容向量**不再带内置 tag**（`ki-search` 已取消），故本扫描天然 O(全库)，
 * 无法用 tag 过滤缩小范围。
 */
export async function vectorListTags(params: {
  scope: string;
  scanLimit?: number;
}): Promise<{ tags: VectorTagInfo[]; scanned: number; truncated: boolean }> {
  validateScope(params.scope);
  if (!scopeCollectionExists(params.scope)) return { tags: [], scanned: 0, truncated: false };
  const scopeCond: Filter = { field: SCOPE_FIELD, op: '==', value: params.scope };
  return withEngine(params.scope, async (engine) => {
    let limit = params.scanLimit ?? LIST_ALL_LIMIT;
    let ids = await engine.listIds(scopeCond, limit);
    let truncated = ids.length >= limit;
    while (!params.scanLimit && truncated && limit < SCAN_HARD_CAP) {
      limit = Math.min(limit * 2, SCAN_HARD_CAP);
      ids = await engine.listIds(scopeCond, limit);
      truncated = ids.length >= limit;
    }
    if (ids.length === 0) return { tags: [], scanned: 0, truncated };
    const counts = new Map<string, number>();
    for (let i = 0; i < ids.length; i += TAG_FETCH_BATCH) {
      const docs = await engine.fetch(ids.slice(i, i + TAG_FETCH_BATCH), false);
      for (const d of docs) {
        // 逐个展开计数：数组经 String() 会拼成 "api,decision" 当单标签统计（§4.5 G5 / B7）
        for (const tag of readTagsField(d.fields?.[TAG_FIELD])) {
          counts.set(tag, (counts.get(tag) ?? 0) + 1);
        }
      }
    }
    const tags: VectorTagInfo[] = [...counts.entries()]
      .map(([tag, count]) => ({ tag, count }))
      .sort((a, b) => (b.count - a.count) || a.tag.localeCompare(b.tag));
    return { tags, scanned: ids.length, truncated };
  });
}

/**
 * 统计指定 scope（可选 tag）下文档数。
 *
 * S0-1（2026-10-08）：不再受 LIST_ALL_LIMIT 封顶低报——
 * - 无 tags：布局 v2 起 Collection 按 scope 独立（scope-collection.ts），且所有写入
 *   链路（vectorStore/vectorBulkStore）恒写 SCOPE_FIELD，故 info().docCount 即该
 *   scope 全部向量数，与 vectorDeleteScope({scope}) 循环删除的实际目标一致，O(1)。
 *   （异常态防御性口径：若 Collection 被外部工具污染混入异 scope/缺 SCOPE_FIELD 的
 *   doc，docCount 会按整个 Collection 计——预告偏高是安全方向，实删数以
 *   vectorDeleteScope 返回值为准。）
 * - 带 tags：listIds 无 offset 分页，倍增 limit 取全；达到 SCAN_HARD_CAP 仍取不全时
 *   fail-loud 抛错——破坏性操作预告（scope clear --tags）不得以低报值放行。
 */
export async function vectorCountScope(params: { scope: string; tags?: string[] }): Promise<number> {
  validateScope(params.scope);
  if (!scopeCollectionExists(params.scope)) return 0;
  if (!params.tags || params.tags.length === 0) {
    return withEngine(params.scope, async (engine) => (await engine.info()).docCount);
  }
  const filter = buildScopeTagFilter([params.scope], params.tags);
  return withEngine(params.scope, async (engine) => {
    let limit = LIST_ALL_LIMIT;
    let ids = await engine.listIds(filter, limit);
    while (ids.length >= limit && limit < SCAN_HARD_CAP) {
      limit = Math.min(limit * 2, SCAN_HARD_CAP);
      ids = await engine.listIds(filter, limit);
    }
    if (ids.length >= limit) {
      throw new Error(
        `scope "${params.scope}" 按 tag 过滤的向量数超过 ${SCAN_HARD_CAP}，无法精确计数；` +
        `请缩小 tag 范围后分批操作，或对确认类命令（如 ki scope clear --tags）显式加 --yes ` +
        `跳过预告计数直接执行（实际删除数以执行结果为准）`,
      );
    }
    return ids.length;
  });
}

/** 返回 scope 持久化 Collection 的 dense 维度；FTS-only 或不存在时返回 undefined。 */
export async function vectorCollectionDimension(scope: string): Promise<number | undefined> {
  return (await vectorCollectionDiagnostics(scope)).dimension;
}

/**
 * 一次打开集合，返回诊断所需的只读信息（REQ-20261009-003 S-02）。
 * `indexCompleteness`：各向量字段的索引完成度（0 = 全部停留在 flat 缓冲、检索退化为暴力扫描；1 = 已建好）。
 * 现网实测：不调 `optimize()` 时恒为 0（见 requirements/2026-10-09-导入完成口径与索引整理阶段/review/exp-1-indexing-cpu.md）。
 *
 * ⚠️ 本函数走 **只读通道**（`strict: false`，不校验 schema）：
 * 它是 `restore --rebuild-vector` 判断"是否跨维度迁移"的前置步骤，
 * 若此处因 `schemaAssert` 抛错，旧库将无法进入重建流程（P0：迁移命令被自己的断言拦死）。
 * 只读通道只 `info()` 不写数据，因此不会造成静默半坏。
 */
export async function vectorCollectionDiagnostics(
  scope: string,
): Promise<{ dimension?: number; indexCompleteness?: Record<string, number> }> {
  validateScope(scope);
  if (!scopeCollectionExists(scope)) return {};
  const info = await withReadOnlyEngine(scope, (engine) => engine.info());
  return {
    dimension: info.dimension,
    ...(info.indexCompleteness ? { indexCompleteness: info.indexCompleteness } : {}),
  };
}

export interface VectorDimensionStatus {
  scope: string;
  configured: number;
  persisted?: number;
  compatible: boolean;
  /** 索引完成度（0~1）；S-02 暴露，用于"索引到底建没建"的诊断与展示 */
  indexCompleteness?: Record<string, number>;
}

/** 对同一 scope 的所有 dense 写入入口提供一致的迁移诊断。 */
export async function getVectorDimensionStatus(scope: string): Promise<VectorDimensionStatus> {
  const config = loadConfig();
  const normalizedScope = resolveScope(config, scope);
  const diagnostics = await vectorCollectionDiagnostics(normalizedScope);
  const persisted = diagnostics.dimension;
  return {
    scope: normalizedScope,
    configured: config.embedding.dimension,
    persisted,
    compatible: persisted === undefined || persisted === config.embedding.dimension,
    ...(diagnostics.indexCompleteness ? { indexCompleteness: diagnostics.indexCompleteness } : {}),
  };
}

export async function assertVectorDimensionCompatible(scope: string): Promise<void> {
  const status = await getVectorDimensionStatus(scope);
  if (status.compatible) return;
  throw Object.assign(new Error(
    `embedding.dimension (${status.configured}) !== persisted dimension (${status.persisted})；scope "${status.scope}" 的旧向量集合需要迁移。请执行 ki restore ${status.scope} --rebuild-vector --yes；迁移前仍可使用全文搜索`
  ), { code: 'VECTOR_DIMENSION_MISMATCH' });
}

/**
 * 删除指定 scope（可选 tag）下的全部文档。循环处理以覆盖 > LIST_ALL_LIMIT 的情况。
 * onProgress 可选：每批删除后回调（deleted 累计值），用于导入覆盖场景的动态进度展示。
 */
export async function vectorDeleteScope(
  params: { scope: string; tags?: string[] },
  onProgress?: (deleted: number) => void
): Promise<{ deleted: number; remaining?: number }> {
  validateScope(params.scope);
  if (isCollectionAbsent(params.scope)) return { deleted: 0 };

  /**
   * 不带 tags = 清空整个 scope 的向量集合。此时**直接删集合目录**，不开引擎。
   *
   * 两个理由：
   *   1. **解开旧库死锁**（P0）：旧库（`tag` 为 STRING）在严格 `open` 时抛
   *      `SchemaMismatchError`，若这里也走 `withEngine`，`ki scope clear` 会被
   *      同一断言拦住，用户连"清掉重来"都做不到；
   *   2. 语义上更彻底：逐条 delete 会留下空集合骨架（schema 仍是旧的），
   *      下次 create 时 `probe` 看到目录存在又会走 open，问题重现。
   *
   * 带 tags 的局部删除仍走引擎（需要按标签过滤，无法用目录操作表达）。
   */
  if (!params.tags || params.tags.length === 0) {
    const config = loadConfig();
    let deleted = 0;
    try {
      // 关掉可能已打开的句柄，避免删除目录时被 worker 占用
      await closeEngine(params.scope);
      deleted = (await vectorCountScope({ scope: params.scope })) ?? 0;
    } catch {
      // 统计失败不阻断删除：清空是目的，条数只是提示
    }
    removeScopeCollection(config, params.scope);
    onProgress?.(deleted);
    return { deleted, remaining: 0 };
  }

  const filter = buildScopeTagFilter([params.scope], params.tags);
  return withEngine(params.scope, async (engine) => {
    let total = 0;
    for (;;) {
      const ids = await engine.listIds(filter, LIST_ALL_LIMIT);
      if (ids.length === 0) break;
      const res = await engine.delete(ids);
      total += res.ok;
      onProgress?.(total);
      // 无进展保护：本批一条都没删掉（全部报错/被锁），再循环仍是同一批 ids，
      // 直接退出避免死循环空转（P1 健壮性）
      if (res.ok === 0) break;
      if (ids.length < LIST_ALL_LIMIT) break;
    }
    const remaining = (await engine.listIds(filter, LIST_ALL_LIMIT)).length;
    return { deleted: total, remaining };
  });
}
