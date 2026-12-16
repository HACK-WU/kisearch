/**
 * workspace-store.ts —— 事件 AI 工作区记录存储（REQ-20261215-003 · S-05）
 *
 * 落点：`{eventsDir}/{eventId}.workspace.json`；工作树固定为 `{eventsDir}/worktrees/{eventId}`。
 * 记录损坏按 null 处理；路径只在写入 / 清理时使用确定性推导，不接受记录里的任意路径。
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { getEventsDir } from './store.js';
import { readJson } from '../store.js';
import { walWrite } from '../wal.js';
import { withScopeWriteLock } from '../scope-write-lock.js';
import type { EventWorkspaceRecord, WorkspaceRootSource } from './types.js';

const ROOT_SOURCES: readonly WorkspaceRootSource[] = ['scope', 'view-member', 'linked', 'resource'];
const SAFE_EVENT_ID_RE = /^[A-Za-z0-9_-]+$/;

export function isSafeWorkspaceEventId(eventId: string): boolean {
  return typeof eventId === 'string' && SAFE_EVENT_ID_RE.test(eventId);
}

function assertSafeEventId(eventId: string): void {
  if (!isSafeWorkspaceEventId(eventId)) throw new Error(`非法的事件 ID：${String(eventId)}`);
}

export function getEventWorkspacePath(scope: string, eventId: string): string {
  assertSafeEventId(eventId);
  return path.join(getEventsDir(scope), `${eventId}.workspace.json`);
}

export function getEventWorktreesDir(scope: string): string {
  return path.join(getEventsDir(scope), 'worktrees');
}

export function getEventWorktreePath(scope: string, eventId: string): string {
  assertSafeEventId(eventId);
  return path.join(getEventWorktreesDir(scope), eventId);
}

function isSafeRelativeRoot(value: string): boolean {
  if (value === '') return true;
  if (value.includes('\0') || value.includes('\\') || value.startsWith('/')) return false;
  if (/^[A-Za-z]:/.test(value)) return false;
  const norm = path.posix.normalize(value);
  if (norm !== value || norm === '.' || norm === '..' || norm.startsWith('../')) return false;
  return value.split('/').every((seg) => seg !== '' && seg !== '.' && seg !== '..');
}

function workspaceLockKey(scope: string, eventId: string): string {
  const hash = crypto.createHash('sha256').update(`${scope}\0${eventId}`).digest('hex').slice(0, 24);
  return `\u0000workspace:${hash}`;
}

/** 合成 key 锁（同 withAnalysisLock 模式，不占真实 scope 写锁） */
export async function withWorkspaceLock<T>(
  scope: string,
  eventId: string,
  operation: string,
  fn: () => Promise<T>,
): Promise<T> {
  return withScopeWriteLock(workspaceLockKey(scope, eventId), operation, fn);
}


/** 记录内 worktree + relativeRoot 的映射目录；越界直接拒绝（纵深防御） */
export function resolveWorkspaceMappedRoot(record: EventWorkspaceRecord): string {
  assertSafeEventId(record.eventId);
  if (!isSafeRelativeRoot(record.relativeRoot)) throw new Error('非法的 relativeRoot');
  const base = path.resolve(record.worktreePath);
  const target = path.resolve(base, record.relativeRoot);
  if (target !== base && !target.startsWith(base + path.sep)) throw new Error('relativeRoot 越出工作树');
  return target;
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function isValidRecord(raw: unknown, scope: string, eventId: string): raw is EventWorkspaceRecord {
  if (!raw || typeof raw !== 'object') return false;
  const r = raw as Partial<EventWorkspaceRecord>;
  if (r.version !== 1 || r.eventId !== eventId) return false;
  if (!isNonEmptyString(r.origin) || !isNonEmptyString(r.branch)) return false;
  if (!isNonEmptyString(r.sourceRoot) || !isNonEmptyString(r.rootLabel)) return false;
  if (!r.rootSource || !ROOT_SOURCES.includes(r.rootSource)) return false;
  if (!isNonEmptyString(r.repoRoot) || typeof r.relativeRoot !== 'string') return false;
  if (!isSafeRelativeRoot(r.relativeRoot)) return false;
  const sourceRoot = r.sourceRoot;
  const repoRoot = r.repoRoot;
  const worktreePath = r.worktreePath;
  if (typeof worktreePath !== 'string' || worktreePath !== getEventWorktreePath(scope, eventId)) return false;
  if (!path.isAbsolute(repoRoot) || !path.isAbsolute(sourceRoot) || !path.isAbsolute(worktreePath)) return false;
  if (!isNonEmptyString(r.commitHash) || typeof r.commitTitle !== 'string') return false;
  const repoRel = path.relative(path.resolve(repoRoot), path.resolve(sourceRoot)).split(path.sep).join('/');
  if (repoRel !== r.relativeRoot) return false;
  if (typeof r.createdAt !== 'number' || typeof r.updatedAt !== 'number') return false;
  return true;
}

/** 读取工作区记录；不存在 / 损坏 / 形状不符 / 路径非确定性一律返回 null */
export function readEventWorkspace(scope: string, eventId: string): EventWorkspaceRecord | null {
  if (!isSafeWorkspaceEventId(eventId)) return null;
  const file = getEventWorkspacePath(scope, eventId);
  if (!fs.existsSync(file)) return null;
  try {
    const raw = readJson<unknown>(file);
    if (!isValidRecord(raw, scope, eventId)) {
      console.warn(`[workspace] 工作区记录损坏或形状不符，按无处理（${eventId}）`);
      return null;
    }
    return raw;
  } catch (err) {
    console.warn(`[workspace] 读取工作区记录失败（${eventId}）：${(err as Error).message}`);
    return null;
  }
}

export function writeEventWorkspace(scope: string, record: EventWorkspaceRecord): void {
  assertSafeEventId(record.eventId);
  fs.mkdirSync(getEventsDir(scope), { recursive: true });
  walWrite(getEventWorkspacePath(scope, record.eventId), record as unknown as Record<string, unknown>);
}

export function removeEventWorkspaceFile(scope: string, eventId: string): void {
  if (!isSafeWorkspaceEventId(eventId)) return;
  try {
    fs.rmSync(getEventWorkspacePath(scope, eventId), { force: true });
  } catch (err) {
    console.warn(`[workspace] 删除工作区记录失败（${eventId}）：${(err as Error).message}`);
  }
}

/** 详情展示用：路径存在且为真实目录（非 symlink）才返回；不跑 git */
export function readEventWorkspaceForDetail(scope: string, eventId: string): EventWorkspaceRecord | null {
  if (!isSafeWorkspaceEventId(eventId)) return null;
  const record = readEventWorkspace(scope, eventId);
  if (!record) return null;
  const expected = getEventWorktreePath(scope, eventId);
  try {
    const stat = fs.lstatSync(expected);
    if (!stat.isDirectory() || stat.isSymbolicLink()) return null;
  } catch {
    return null;
  }
  return record;
}

/** 读取某 scope 下全部工作区记录文件对应的 eventId（清理用） */
export function listWorkspaceEventIds(scope: string): string[] {
  let names: string[];
  try {
    names = fs.readdirSync(getEventsDir(scope));
  } catch {
    return [];
  }
  const ids: string[] = [];
  for (const name of names) {
    const suffix = '.workspace.json';
    if (!name.endsWith(suffix)) continue;
    const id = name.slice(0, -suffix.length);
    if (isSafeWorkspaceEventId(id)) ids.push(id);
  }
  return ids;
}
