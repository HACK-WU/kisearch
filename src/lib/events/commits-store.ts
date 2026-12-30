/**
 * 事件提交记录存储（REQ-20261215-003 · S-01）
 *
 * 落点：`{scope}/.events/{eventId}.commits.json`（事件级 sidecar）。
 * 硬约束：
 *   1. **不改 `EventRecord`** —— 避开「EventRecord 字段必进事件列表响应」的契约守卫
 *      （test/governance-contract-live.test.ts:155），也不 bump revision / updatedAt；
 *   2. 写路径一律 `withScopeWriteLock(scope, 'event-update')` + `walWrite`
 *      （复用已登记的只读库拦截 op，与成员 / 描述写串行）；
 *   3. **origin / branch 是事件级字段**：所有提交共用同一 origin 与唯一分支，
 *      后续不一致 → EVENT_COMMIT_ORIGIN_MISMATCH / EVENT_COMMIT_BRANCH_MISMATCH；
 *      `hash` 为必填 commit hash（6–64 位十六进制）；
 *   4. **同事件同 hash 幂等**：已有同 hash 时直接返回已有记录并标记 duplicate，
 *      不再新增第二条；重复判断位于 origin/branch 校验之后、可选字段与上限校验之前。
 */

import fs from 'node:fs';
import path from 'node:path';
import { getEventsDir, mustFindEvent, newCommitId } from './store.js';
import { readJson } from '../store.js';
import { walWrite } from '../wal.js';
import { withScopeWriteLock } from '../scope-write-lock.js';
import { GovernanceError } from '../governance-errors.js';
import { EVENT_RECORD_LIMITS, type EventCommitsDoc, type EventCommitRecord } from './types.js';
import { recordEventChange } from './change-store.js';

export interface CommitReportInput {
  branch: string;
  origin: string;
  /** commit hash（必填；6–64 位十六进制） */
  hash: string;
  description?: string;
  /** commit 的日期时间（ISO 8601 字符串或毫秒时间戳，可选） */
  committedAt?: string | number;
}

export interface CommitAppendResult {
  record: EventCommitRecord;
  /** true = 同事件已存在该 hash，未新增记录，record 为已有记录 */
  duplicate: boolean;
  /** 已解析的事件摘要（避免调用方再次 mustFindEvent 全量扫描） */
  event: { id: string; shortId: number };
}

export function getCommitsPath(scope: string, eventId: string): string {
  return path.join(getEventsDir(scope), `${eventId}.commits.json`);
}

/** 读取提交记录 sidecar：文件不存在 / 损坏返回 null（不阻塞事件详情） */
export function readCommitsDoc(scope: string, eventId: string): EventCommitsDoc | null {
  const file = getCommitsPath(scope, eventId);
  if (!fs.existsSync(file)) return null;
  try {
    const doc = readJson<EventCommitsDoc>(file);
    if (!doc || !Array.isArray(doc.commits)) return null;
    return doc;
  } catch (err) {
    console.warn(`[commits] 提交记录文件损坏，按空处理（${eventId}）：${(err as Error).message}`);
    return null;
  }
}

function invalid(message: string): never {
  throw new GovernanceError('EVENT_RECORD_INVALID', message);
}

function requireText(raw: unknown, label: string, max: number): string {
  if (typeof raw !== 'string' || !raw.trim()) invalid(`${label} 必填且不能为空`);
  const t = raw.trim();
  if (t.length > max) invalid(`${label} 不得超过 ${max} 字，实际 ${t.length} 字`);
  return t;
}

/** 可选文本：缺省 / 空串归一为 undefined（不写键） */
function optionalText(raw: unknown, label: string, max: number): string | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== 'string') invalid(`${label} 必须是字符串`);
  const t = raw.trim();
  if (!t) return undefined;
  if (t.length > max) invalid(`${label} 不得超过 ${max} 字，实际 ${t.length} 字`);
  return t;
}

/** commit hash：trim + 小写，必须为 6–64 位十六进制 */
function normalizeHash(raw: unknown): string {
  if (typeof raw !== 'string' || !raw.trim()) invalid('hash 必填且不能为空');
  const h = raw.trim().toLowerCase();
  if (!/^[0-9a-f]{6,64}$/.test(h)) invalid('hash 必须是 6–64 位十六进制 commit hash');
  return h;
}

/** commit 时间：接受 ISO 8601 字符串或毫秒时间戳；缺省 / 空串返回 undefined（不写键） */
function normalizeCommittedAt(raw: unknown): number | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw === 'string') {
    const t = raw.trim();
    if (!t) return undefined;
    const ms = Date.parse(t);
    if (!Number.isFinite(ms) || ms <= 0) {
      invalid('committedAt 不是合法的日期时间（需 ISO 8601，如 2026-12-15T10:30:00+08:00）');
    }
    return ms;
  }
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) return raw;
  invalid('committedAt 需为 ISO 8601 字符串或毫秒时间戳');
}

function writeCommitsDoc(scope: string, doc: EventCommitsDoc): void {
  fs.mkdirSync(getEventsDir(scope), { recursive: true });
  walWrite(getCommitsPath(scope, doc.eventId), doc as unknown as Record<string, unknown>);
}

export interface CommitDeleteResult {
  deletedId: string;
  /** 删除后剩余提交条数（0 = 事件已无提交记录；调用方据此决定是否清理工作区） */
  remaining: number;
  event: { id: string; shortId: number };
}

export interface CommitClearResult {
  /** 本次清掉的条数（空列表清空为 0，幂等成功） */
  cleared: number;
  remaining: number;
  event: { id: string; shortId: number };
}

/**
 * 锁内就绪校验（v6）：在写锁内、真正写入前调用。
 *
 * 判定（例如「AI 后台链路是否占用工作区」）必须与删除同一临界区，
 * 否则检查与写入之间的并发窗口（两路同时删到最后一条 / 运行态刚启动）会绕过校验。
 * 回调抛错即中止删除、不写盘。
 */
export type CommitDeleteGuard = (info: { eventId: string; willEmpty: boolean; currentCount: number }) => void;

/**
 * 删除单条提交记录（REQ-20261215-003 · v6 提交记录可删除）。
 *
 * 与 `deleteIssue` 同构：写锁内读 → 按 id 过滤 → 写回；不存在抛 `EVENT_COMMIT_NOT_FOUND`。
 * 不删除 sidecar 文件（保留 `origin` / `branch` 事件级外壳，后续再上报仍受一致性约束）。
 */
export async function deleteCommitRecord(
  scope: string,
  eventRef: string,
  commitId: string,
  opts?: { guard?: CommitDeleteGuard },
): Promise<CommitDeleteResult> {
  return withScopeWriteLock(scope, 'event-update', async () => {
    const event = mustFindEvent(scope, eventRef);
    const doc = readCommitsDoc(scope, event.id);
    const commits = doc?.commits ?? [];
    if (!doc || !commits.some((c) => c.id === commitId)) {
      throw new GovernanceError('EVENT_COMMIT_NOT_FOUND', `提交记录「${commitId}」不存在或已删除`);
    }
    // 命中即剩 0 条 → 事件回退 legacy（调用方据此决定是否清理工作区）
    opts?.guard?.({ eventId: event.id, willEmpty: commits.length === 1, currentCount: commits.length });
    const next = commits.filter((c) => c.id !== commitId);
    writeCommitsDoc(scope, { ...doc, commits: next, updatedAt: Date.now() });
    recordEventChange(scope, event.id, {
      kind: 'record',
      entries: [{ path: `commit:${commitId}`, action: 'remove' }],
    });
    return { deletedId: commitId, remaining: next.length, event: { id: event.id, shortId: event.shortId } };
  });
}

/**
 * 清空事件的全部提交记录（REQ-20261215-003 · v6 提交记录可删除）。
 *
 * 幂等：没有记录 / 已为空都返回 `cleared: 0`（不报错）；
 * 保留 `EventCommitsDoc` 外壳（`origin` / `branch` 不变，`commits: []`）。
 * sidecar 文件损坏时按空记录清掉（不把坏文件留在盘上继续误导后续读取）。
 */
export async function clearCommitRecords(
  scope: string,
  eventRef: string,
  opts?: { guard?: CommitDeleteGuard },
): Promise<CommitClearResult> {
  return withScopeWriteLock(scope, 'event-update', async () => {
    const event = mustFindEvent(scope, eventRef);
    const doc = readCommitsDoc(scope, event.id);
    const commits = doc?.commits ?? [];
    if (!doc || commits.length === 0) {
      if (!doc && fs.existsSync(getCommitsPath(scope, event.id))) {
        // 文件存在但读取失败（损坏）→ 清掉，避免坏文件留在盘上
        removeCommitsFile(scope, event.id);
      }
      return { cleared: 0, remaining: 0, event: { id: event.id, shortId: event.shortId } };
    }
    opts?.guard?.({ eventId: event.id, willEmpty: true, currentCount: commits.length });
    writeCommitsDoc(scope, { ...doc, commits: [], updatedAt: Date.now() });
    recordEventChange(scope, event.id, {
      kind: 'record',
      entries: [{ path: 'commits', action: 'remove', detail: `清空 ${commits.length} 条提交记录` }],
    });
    return { cleared: commits.length, remaining: 0, event: { id: event.id, shortId: event.shortId } };
  });
}

export async function appendCommitRecord(
  scope: string,
  eventRef: string,
  input: CommitReportInput,
): Promise<CommitAppendResult> {
  return withScopeWriteLock(scope, 'event-update', async () => {
    const event = mustFindEvent(scope, eventRef);
    const branch = requireText(input.branch, 'branch', EVENT_RECORD_LIMITS.COMMIT_BRANCH_MAX);
    const origin = requireText(input.origin, 'origin', EVENT_RECORD_LIMITS.COMMIT_ORIGIN_MAX);
    const hash = normalizeHash(input.hash);
    const doc = readCommitsDoc(scope, event.id);
    if (doc && doc.origin && doc.origin !== origin) {
      throw new GovernanceError(
        'EVENT_COMMIT_ORIGIN_MISMATCH',
        `origin 与事件已有 origin 不一致（已有：${doc.origin}）`,
        { existingOrigin: doc.origin, providedOrigin: origin },
      );
    }
    const existingBranch = String(doc?.branch ?? doc?.commits?.[0]?.branch ?? '').trim();
    if (existingBranch && existingBranch !== branch) {
      throw new GovernanceError(
        'EVENT_COMMIT_BRANCH_MISMATCH',
        `branch 与事件已有分支不一致（已有：${existingBranch}）`,
        { existingBranch, providedBranch: branch },
      );
    }
    const commits = doc?.commits ?? [];
    // 同 hash 幂等必须在可选字段校验与上限之前：重跑同一批提交时
    // 即使已满 100 条 / 提交说明超长，也应返回已有记录而不是报错。
    const existing = commits.find(
      (c) => typeof c.hash === 'string' && c.hash.trim().toLowerCase() === hash,
    );
    if (existing) {
      return {
        record: existing,
        duplicate: true,
        event: { id: event.id, shortId: event.shortId },
      };
    }
    const description = optionalText(input.description, 'description', EVENT_RECORD_LIMITS.COMMIT_DESCRIPTION_MAX) ?? '';
    const committedAt = normalizeCommittedAt(input.committedAt);
    if (commits.length >= EVENT_RECORD_LIMITS.COMMIT_MAX_COUNT) {
      throw new GovernanceError(
        'EVENT_COMMIT_LIMIT_EXCEEDED',
        `单事件提交记录不得超过 ${EVENT_RECORD_LIMITS.COMMIT_MAX_COUNT} 条`,
      );
    }
    const now = Date.now();
    const rec: EventCommitRecord = {
      id: newCommitId(now),
      branch,
      hash,
      description,
      ...(committedAt !== undefined ? { committedAt } : {}),
      reportedAt: now,
    };
    writeCommitsDoc(scope, {
      version: 1,
      eventId: event.id,
      origin: doc?.origin || origin,
      branch: existingBranch || branch,
      commits: [...commits, rec],
      updatedAt: now,
    });
    recordEventChange(scope, event.id, {
      kind: 'record',
      entries: [{
        /* 与 deleteCommitRecord 同一标识（rec.id）：添加/删除才能对上 */
        path: `commit:${rec.id}`,
        action: 'add',
        ...(description ? { detail: description } : { detail: branch }),
      }],
    });
    return {
      record: rec,
      duplicate: false,
      event: { id: event.id, shortId: event.shortId },
    };
  });
}

export function removeCommitsFile(scope: string, eventId: string): void {
  try {
    fs.rmSync(getCommitsPath(scope, eventId), { force: true });
  } catch (err) {
    console.warn(`[commits] 删除提交记录文件失败 ${eventId}: ${(err as Error).message}`);
  }
}
