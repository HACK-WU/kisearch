/**
 * find-store.ts —— 「AI 查找」后台运行存储（2026-12-10 · 对齐 AI 分析）
 *
 * 落点：`{scope}/.events/{eventId}.find.json`
 *
 * ═══ 为什么需要它 ═══
 * 此前查找的执行体是「面板组件里的一条 SSE」：路由一换，`EventsPage` 卸载 →
 * `AbortController.abort()` → 服务端 `req close` 也 abort 模型循环，结果与总结全丢。
 * 现在改成服务端后台 run：启动即返回 runId，进度与终态落盘，前端轮询；
 * 切页 / 刷新 / 多标签都不再打断，回到事件页可原样恢复。
 *
 * ═══ 关键不变量（改这里前先读）═══
 * 1. **分文件独立存储**：不写 `{eventId}.json`，避免与流转 / 改描述并发覆盖。
 * 2. **独立锁键**：`\0find:<hash>`，不占 KB scope 写锁（与 analysis 同口径）。
 * 3. **局部更新 + runId 守卫**：后台写盘前在短锁内重读磁盘并校验 `draft.runId`，
 *    防止上一轮迟到的进度覆盖新一轮。
 * 4. **重启僵尸恢复**：`running` 若不属当前进程活跃集合且（跨进程或超 120s），
 *    读取时归一为 `failed (FIND_INTERRUPTED)`，允许重新发起。
 * 5. **步骤不重复落盘**：终态 `result.steps` 留空，步骤只存在 `draft.steps`；
 *    对外响应由 `getFindView` 合并，消费方拿到的是完整 `RefSearchResultDto`。
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { getEventPath, getEventsDir } from './store.js';
import { readJson } from '../store.js';
import { walWrite } from '../wal.js';
import { withScopeWriteLock } from '../scope-write-lock.js';
import type { FindRunErrorDto, FindRunStatusDto, FindRunViewDto, RefSearchResultDto, RefSearchStepDto } from '../governance-contract.js';

export const CURRENT_FIND_BOOT_ID = crypto.randomUUID();
const ZOMBIE_TIMEOUT_MS = 120_000;

/**
 * 落盘的运行草稿。
 *
 * `result` 是**去掉 steps** 的终态结果：步骤在 `draft.steps` 里只有一份，
 * 否则一次 20 轮 × 10 次工具调用的结果会把同一个文件写两遍（单文件可达数百 KB）。
 */
export interface FindDraft {
  runId: string;
  /** 写入它的进程 boot id：用于识别「daemon 重启后遗留的 running」 */
  bootId: string;
  status: FindRunStatusDto;
  startedAt: number;
  updatedAt: number;
  steps: RefSearchStepDto[];
  result?: Omit<RefSearchResultDto, 'steps'>;
  error?: FindRunErrorDto;
  /** 总结落盘成功的时间（服务端在终态自动写，不依赖前端还开着） */
  summarySavedAt?: number;
  /** 总结落盘失败原因（失败不掩盖查找结果，前端如实显示） */
  summarySaveError?: string;
}

export interface EventFindDoc {
  version: 1;
  eventId: string;
  draft: FindDraft | null;
  updatedAt: number;
}

export function getFindPath(scope: string, eventId: string): string {
  return path.join(getEventsDir(scope), `${eventId}.find.json`);
}

function findLockKey(scope: string, eventId: string): string {
  const hash = crypto.createHash('sha256').update(`${scope}\0${eventId}`).digest('hex').slice(0, 24);
  return `\u0000find:${hash}`;
}

export async function withFindLock<T>(
  scope: string,
  eventId: string,
  operation: string,
  fn: () => Promise<T>,
): Promise<T> {
  return withScopeWriteLock(findLockKey(scope, eventId), operation, fn);
}

function emptyDoc(eventId: string): EventFindDoc {
  return { version: 1, eventId, draft: null, updatedAt: 0 };
}

function isFiniteNumber(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v);
}

export function readFindDocRaw(scope: string, eventId: string): EventFindDoc {
  try {
    const raw = readJson<EventFindDoc>(getFindPath(scope, eventId));
    if (!raw || typeof raw !== 'object') return emptyDoc(eventId);
    const draft = raw.draft && typeof raw.draft === 'object' ? raw.draft : null;
    if (!draft) return { version: 1, eventId, draft: null, updatedAt: isFiniteNumber(raw.updatedAt) ? raw.updatedAt : 0 };
    /*
     * 历史 / 脏数据兜底：这里不做完整 schema 校验（落盘方只有本模块），
     * 但必须保证返回给前端的字段类型稳定 —— React 渲染对象/undefined 会直接炸。
     */
    const status: FindRunStatusDto = draft.status === 'ready' || draft.status === 'failed' || draft.status === 'cancelled'
      ? draft.status
      : 'running';
    const normalized: FindDraft = {
      runId: typeof draft.runId === 'string' ? draft.runId : '',
      bootId: typeof draft.bootId === 'string' ? draft.bootId : '',
      status,
      startedAt: isFiniteNumber(draft.startedAt) ? draft.startedAt : 0,
      updatedAt: isFiniteNumber(draft.updatedAt) ? draft.updatedAt : 0,
      steps: Array.isArray(draft.steps) ? draft.steps : [],
      /*
       * 结果必须带 `candidates` 数组：前端会直接 `candidates.length` / `map`，
       * 半截文件（写到一半 / 手工改坏）若原样下发会直接白屏。宁可当成"没有结果"。
       */
      ...(draft.result && typeof draft.result === 'object' && Array.isArray(draft.result.candidates)
        ? { result: draft.result }
        : {}),
      ...(draft.error && typeof draft.error === 'object' && typeof draft.error.message === 'string'
        ? { error: { ...(typeof draft.error.code === 'string' ? { code: draft.error.code } : {}), message: draft.error.message } }
        : {}),
      ...(isFiniteNumber(draft.summarySavedAt) ? { summarySavedAt: draft.summarySavedAt } : {}),
      ...(typeof draft.summarySaveError === 'string' ? { summarySaveError: draft.summarySaveError } : {}),
    };
    return {
      version: 1,
      eventId,
      draft: normalized,
      updatedAt: isFiniteNumber(raw.updatedAt) ? raw.updatedAt : normalized.updatedAt,
    };
  } catch (err) {
    console.warn(`[find] 查找文件损坏，按空处理（${eventId}）：${(err as Error).message}`);
    return emptyDoc(eventId);
  }
}

/**
 * 读取归一（不写盘）：僵尸 `running` 在读取时转成 `failed`。
 *
 * 为什么不落盘：归一可能发生在任意读请求里，写盘会与后台收尾抢锁；
 * 状态由下一次 `writeFindStart` 覆盖，读侧每次按同一规则归一即可。
 */
export function normalizeFindDocForRead(
  doc: EventFindDoc,
  isActive: boolean,
  now = Date.now(),
): EventFindDoc {
  const d = doc.draft;
  if (!d || d.status !== 'running' || isActive) return doc;
  const staleProcess = d.bootId !== CURRENT_FIND_BOOT_ID;
  const timedOut = now - (d.updatedAt || d.startedAt) > ZOMBIE_TIMEOUT_MS;
  if (!staleProcess && !timedOut) return doc;
  return {
    ...doc,
    draft: {
      ...d,
      status: 'failed',
      error: {
        code: 'FIND_INTERRUPTED',
        message: '服务已重启或查找任务意外中断，请重新查找',
      },
    },
  };
}

function writeFindDoc(scope: string, doc: EventFindDoc): void {
  const dir = getEventsDir(scope);
  fs.mkdirSync(dir, { recursive: true });
  walWrite(getFindPath(scope, doc.eventId), doc as unknown as Record<string, unknown>);
}

/** 启动前在短锁内写入 `running` 草稿（覆盖上一轮终态） */
export async function writeFindStart(
  scope: string,
  eventId: string,
  draft: FindDraft,
): Promise<EventFindDoc> {
  return withFindLock(scope, eventId, 'find-start', async () => {
    const next: EventFindDoc = {
      version: 1,
      eventId,
      draft: { ...draft, bootId: CURRENT_FIND_BOOT_ID },
      updatedAt: draft.startedAt,
    };
    writeFindDoc(scope, next);
    return next;
  });
}

/** 后台更新进度 / 终态：仅当磁盘 `draft.runId` 匹配时更新，绝不覆盖新一轮 */
export async function updateFindIfMatch(
  scope: string,
  eventId: string,
  runId: string,
  updater: (current: FindDraft) => FindDraft,
): Promise<EventFindDoc | null> {
  return withFindLock(scope, eventId, 'find-update', async () => {
    /*
     * 事件已被删除：后台任务的迟到写入不得把 `.find.json` 复活成孤儿文件
     * （删除事件时会同步 removeFindFile，但 abort 是异步的，收尾可能晚一步）。
     */
    if (!fs.existsSync(getEventPath(scope, eventId))) return null;
    const cur = readFindDocRaw(scope, eventId);
    if (!cur.draft || cur.draft.runId !== runId) return null;
    const updated = updater(cur.draft);
    const next: EventFindDoc = {
      version: 1,
      eventId,
      draft: updated,
      updatedAt: updated.updatedAt,
    };
    writeFindDoc(scope, next);
    return next;
  });
}

/**
 * 对外视图：把 `draft.steps` 合并回 `result`，消费方拿到完整的查找结果。
 * 无草稿时返回 null（该事件从未查找过）。
 */
export function toFindView(doc: EventFindDoc): FindRunViewDto | null {
  const d = doc.draft;
  if (!d) return null;
  return {
    runId: d.runId,
    status: d.status,
    startedAt: d.startedAt,
    updatedAt: d.updatedAt,
    steps: d.steps,
    ...(d.result ? { result: { ...d.result, steps: d.steps } } : {}),
    ...(d.error ? { error: d.error } : {}),
    ...(d.summarySavedAt !== undefined ? { summarySavedAt: d.summarySavedAt } : {}),
    ...(d.summarySaveError !== undefined ? { summarySaveError: d.summarySaveError } : {}),
  };
}

/** 事件删除时清理（同步强删，与 `removeAnalysisFile` 同规格） */
export function removeFindFile(scope: string, eventId: string): void {
  try {
    fs.rmSync(getFindPath(scope, eventId), { force: true });
  } catch {
    /* 尽力而为：删事件的主流程不因附属文件失败而中断 */
  }
}
