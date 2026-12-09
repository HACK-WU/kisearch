/**
 * sink-store.ts —— AI 沉淀产物 `.sink.json` 的唯一读写口（REQ-20261208-001 · S-01）
 *
 * ═══ 为什么单独一个文件，不塞进 `.analysis.json` ═══
 * `analysis-store` 已有 4 个写入口（start / update / confirm / edits…），再挂一股
 * 「沉淀状态 + 待删除计划」会让那套 CAS 更难推理；且沉淀可以在**没有分析结论**的事件上
 * 单独运行。独立文件 + 独立锁，互不干扰。
 *
 * ═══ 三条不变量（改动前先看）═══
 *   1. 一个事件只有一个 `.sink.json`：重跑**覆盖同文件**（历史版本本期不保留）；
 *   2. 所有写盘都在 `withSinkLock` 内（锁键 `\0sink:{hash}`，与 analysis 的 `\0analysis:` 同模式，
 *      不占 scope 写锁，避免阻塞导入）；
 *   3. `status=running` 的僵尸由 bootId / 超时判定（见 `isZombie`），读侧不能把僵尸当"正在跑"。
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { GovernanceError } from '../governance-errors.js';
import { withScopeWriteLock } from '../scope-write-lock.js';
import { readJson, writeJson } from '../store.js';
import type { DocDispositionItem } from '../doc-disposition.js';
import type { AnalysisStepRecord } from './types.js';
import { getEventsDir } from './store.js';
import { CURRENT_BOOT_ID } from './analysis-store.js';

export { CURRENT_BOOT_ID };

/** 僵尸判定阈值：超过该时长仍 running 视为上一次进程被杀（与 analysis 同口径） */
export const SINK_ZOMBIE_TIMEOUT_MS = 120_000;

export type SinkStatus = 'queued' | 'running' | 'ready' | 'skipped' | 'failed' | 'cancelled';
export type SinkDecision = 'sink' | 'skip';
export type SinkChangeAction = 'create' | 'update' | 'unlink' | 'delete';

/** 一次写入/绑定/删除动作（卡片展示 + 待删除计划共用） */
export interface SinkChange {
  scope: string;
  group: string;
  name: string;
  action: SinkChangeAction;
  reason: string;
}

export interface SinkPendingDelete {
  token: string;
  computedAt: number;
  /**
   * 待确认删除项。用 `DocDispositionItem` 而不是 `SinkChange`：
   * token 需要 `contentHash` / `readByRun` / `isHandWrittenWiki` 才能在执行时重校验，
   * 精简形状会让「确认后按旧理由删掉被改过的文档」变成可能。
   */
  items: DocDispositionItem[];
  warnings: string[];
  confirmRequired: boolean;
  executedAt?: number;
  executed?: boolean;
}

export interface SinkWikiRef {
  group: string;
  name: string;
  path: string;
  lifecycle: 'wiki';
}

export interface SinkMetrics {
  ms: number;
  toolCalls: number;
  tokens?: number;
}

export interface SinkDoc {
  version: 1;
  eventId: string;
  scope: string;
  runId: string;
  bootId: string;
  mode: 'manual' | 'auto';
  status: SinkStatus;
  closedAt: number | null;
  startedAt: number;
  finishedAt?: number;
  decision: SinkDecision | null;
  /** 模型自评置信度（0~1），仅展示 */
  confidence?: number;
  reason: string | null;
  summary: string | null;
  targetScope: string;
  wikiRoot: string;
  wiki: SinkWikiRef | null;
  view: string | null;
  scopeLink: { from: string; to: string; description: string } | null;
  changes: SinkChange[];
  /**
   * 执行过程（与分析同一套步骤形状）：上下文 / 每轮工具调用 / 格式重试。
   * 前端复用 `AnalysisStepsList` 渲染，运行中轮询即可看到「第 N 轮探索 · 调了哪些工具」。
   */
  steps?: AnalysisStepRecord[];
  metrics?: SinkMetrics;
  pendingDelete: SinkPendingDelete | null;
  analysisRunId?: string;
  actor: 'user' | 'auto' | 'ai-sink';
  errorCode?: string;
  errorMessage?: string;
}

export function getSinkPath(scope: string, eventId: string): string {
  return path.join(getEventsDir(scope), `${eventId}.sink.json`);
}

function sinkLockKey(scope: string, eventId: string): string {
  const hash = crypto.createHash('sha256').update(`${scope}\0${eventId}`).digest('hex').slice(0, 24);
  return `\u0000sink:${hash}`;
}

/** 沉淀产物锁：与 analysis 锁**互不阻塞**（两者写入不同文件） */
export async function withSinkLock<T>(
  scope: string,
  eventId: string,
  operation: string,
  fn: () => Promise<T>,
): Promise<T> {
  return withScopeWriteLock(sinkLockKey(scope, eventId), operation, fn);
}

/**
 * 读产物。不存在 / 损坏一律 `null`（不抛）：
 * 卡片渲染不能因为一个半截 JSON 就整页报错；**写侧**要在拿到 null 时决定是否重建。
 */
export function readSinkDoc(scope: string, eventId: string): SinkDoc | null {
  try {
    const raw = readJson<SinkDoc>(getSinkPath(scope, eventId));
    if (!raw || typeof raw !== 'object' || raw.version !== 1) return null;
    return raw;
  } catch {
    return null;
  }
}

/** 覆盖写（调用方必须已持锁，或明确知道自己是唯一写者 —— 如新建） */
export function writeSinkDocUnlocked(scope: string, eventId: string, doc: SinkDoc): void {
  writeJson(getSinkPath(scope, eventId), doc);
}

/**
 * 在锁内读-改-写。`mutator` 返回 `null` 表示放弃本次写入（例如文档已被删除）。
 * 文件不存在时抛 `SINK_RUN_NOT_ACTIVE`：调用方应把"没有产物"当异常而不是静默创建新档。
 */
export async function patchSinkDoc(
  scope: string,
  eventId: string,
  operation: string,
  mutator: (doc: SinkDoc) => SinkDoc | null,
): Promise<SinkDoc | null> {
  return withSinkLock(scope, eventId, operation, async () => {
    const current = readSinkDoc(scope, eventId);
    if (!current) {
      throw new GovernanceError('SINK_RUN_NOT_ACTIVE', '沉淀产物不存在（可能已被清理）', { eventId });
    }
    const next = mutator(current);
    if (next === null) return null;
    writeSinkDocUnlocked(scope, eventId, next);
    return next;
  });
}

/** 列出该 scope 下全部沉淀产物（启动恢复 / 列表角标用） */
export function listSinkDocs(scope: string): SinkDoc[] {
  const dir = getEventsDir(scope);
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return [];
  }
  const out: SinkDoc[] = [];
  for (const name of names) {
    if (!name.endsWith('.sink.json')) continue;
    const eventId = name.slice(0, -'.sink.json'.length);
    const doc = readSinkDoc(scope, eventId);
    if (doc) out.push(doc);
  }
  return out;
}

/** 删除产物（事件删除 / 清理孤儿时用）；不存在视为成功 */
export async function removeSinkDoc(scope: string, eventId: string): Promise<void> {
  await withSinkLock(scope, eventId, 'sink-remove', async () => {
    try {
      fs.rmSync(getSinkPath(scope, eventId), { force: true });
    } catch (err) {
      throw new GovernanceError(
        'SINK_DELETE_FAILED',
        `删除沉淀产物失败：${(err as Error).message}`,
        { eventId },
      );
    }
  });
}

/**
 * 是否僵尸运行（跨进程重启 / 卡死）。
 *
 * 只看 `bootId` 不够：同一进程里写盘卡住 3 分钟也该判死（用户看到的按钮是「运行中」，
 * 点重试又被 202 复用）。两个条件取「或」。
 */
export function isZombie(doc: SinkDoc, now: number = Date.now()): boolean {
  if (doc.status !== 'running') return false;
  return doc.bootId !== CURRENT_BOOT_ID || now - doc.startedAt > SINK_ZOMBIE_TIMEOUT_MS;
}
