/**
 * 事件变更记录（REQ-20261230-004 · 事件变更感知）
 *
 * 落点：`{eventsDir}/{eventId}.changes.json`（事件侧车，与 `.plan.json` / `.commits.json`
 * 同目录同命名规则）。`ki_event_get` 的 `view=changes` 模式只读这一条记录。
 *
 * 硬约束：
 *   1. **只保留最近一次变更**：每次事件内容写操作成功后覆盖写单条记录，不保留历史；
 *   2. **不改 `EventRecord`**：不碰 `revision` / `updatedAt`（与 plan-store 同口径）；
 *   3. **写入必须在调用方已持 scope 写锁的上下文内**（`recordEventChange` 不自行取锁；
 *      分析等不持 scope 锁的链路用 `recordEventChangeWithLock`）。scope 写锁经
 *      AsyncLocalStorage 可重入，因此持锁上下文里再调 WithLock 也安全；
 *   4. **记录写失败不阻塞主操作**，但必须 fail-loud（返回 warning + console.warn）；
 *   5. **不记录操作者 / 来源**（2026-12-30 用户拍板）；
 *   6. 损坏的变更记录读取时 fail-loud（`EVENT_CHANGE_INVALID`），不静默按空覆盖。
 *
 * 正文级 diff（`diffText`）：行级 LCS，仅在写入瞬间对比新旧正文，**不保存旧正文**。
 */

import fs from 'node:fs';
import path from 'node:path';
import { getEventsDir } from './store.js';
import { walWrite } from '../wal.js';
import { withScopeWriteLockRetry } from '../scope-write-lock.js';
import { GovernanceError } from '../governance-errors.js';

export type EventChangeKind =
  | 'members'
  | 'refs'
  | 'stage'
  | 'description'
  | 'analysis'
  | 'plan'
  | 'record'
  | 'doc-content';

export type EventChangeAction = 'add' | 'remove' | 'update';

export interface EventChangeEntry {
  /** 稳定标识：`member:<group>/<name>` / `ref:<group>/<name>` / `doc:<group>/<name>` / `stage` / `description` / `plan` / `issue:<id>` / `commit:<id>` … */
  path: string;
  action: EventChangeAction;
  detail?: string;
  diff?: string;
  truncated?: boolean;
}

export interface EventChangeDoc {
  version: 1;
  eventId: string;
  /** 每次覆盖写 +1；读取方只用于识别「是不是新的一条」 */
  changeSeq: number;
  at: number;
  kind: EventChangeKind;
  entries: EventChangeEntry[];
}

export const CHANGE_LIMITS = {
  entries: 50,
  pathChars: 300,
  detailChars: 200,
  diffChars: 4000,
} as const;

const KINDS: readonly EventChangeKind[] = [
  'members', 'refs', 'stage', 'description', 'analysis', 'plan', 'record', 'doc-content',
];
const ACTIONS: readonly EventChangeAction[] = ['add', 'remove', 'update'];
const DIFF_TRUNCATED_MARKER = '\n…（diff 已截断）';

export function getChangesPath(scope: string, eventId: string): string {
  return path.join(getEventsDir(scope), `${eventId}.changes.json`);
}

/**
 * 读最近一条变更记录：无文件返回 null；**文件损坏 / 结构异常直接抛
 * `EVENT_CHANGE_INVALID`**（保留原件，不静默按空覆盖）。
 *
 * 单次 readFileSync（不用 existsSync + readJson）：避免「检查存在 → 并发删除 → 读不到」
 * 被误判成「结构无效」。
 */
export function readChangesDoc(scope: string, eventId: string): EventChangeDoc | null {
  const file = getChangesPath(scope, eventId);
  let raw: string;
  try {
    raw = fs.readFileSync(file, 'utf-8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw new GovernanceError(
      'EVENT_CHANGE_INVALID',
      `事件变更记录读取失败（${eventId}）：${(err as Error).message}`,
    );
  }
  let doc: EventChangeDoc | null;
  try {
    doc = JSON.parse(raw) as EventChangeDoc;
  } catch (err) {
    throw new GovernanceError(
      'EVENT_CHANGE_INVALID',
      `事件变更记录文件损坏，已保留原文件未做修改（${eventId}）：${(err as Error).message}`,
    );
  }
  const valid = Boolean(doc)
    && doc!.version === 1
    && doc!.eventId === eventId
    && Number.isInteger(doc!.changeSeq) && doc!.changeSeq >= 1
    && Number.isFinite(doc!.at)
    && KINDS.includes(doc!.kind)
    && Array.isArray(doc!.entries)
    && doc!.entries.every((e) => e && typeof e.path === 'string' && ACTIONS.includes(e.action));
  if (!valid) {
    throw new GovernanceError(
      'EVENT_CHANGE_INVALID',
      `事件变更记录文件结构无效（${eventId}），已保留原文件未做修改`,
    );
  }
  return doc;
}

function normalizeEntries(entries: EventChangeEntry[]): EventChangeEntry[] {
  return entries.slice(0, CHANGE_LIMITS.entries).map((entry) => {
    const detail = entry.detail;
    const detailTruncated = detail !== undefined && detail.length > CHANGE_LIMITS.detailChars;
    return {
      path: String(entry.path).slice(0, CHANGE_LIMITS.pathChars),
      action: entry.action,
      ...(detail ? { detail: detail.slice(0, CHANGE_LIMITS.detailChars) } : {}),
      ...(entry.diff ? { diff: entry.diff.slice(0, CHANGE_LIMITS.diffChars) } : {}),
      ...(entry.truncated || detailTruncated ? { truncated: true } : {}),
    };
  });
}

/**
 * 覆盖写「最近一次变更」。调用方必须已持 scope 写锁、且主状态已落盘。
 * 空 entries 不覆盖上一条；写失败只 warn 并返回 warning（不抛、不影响主操作）。
 * `at` 可由调用方传入（如分析 runner 的 finishedAt）：已有记录时间更晚时跳过，防乱序覆盖。
 */
export function recordEventChange(
  scope: string,
  eventId: string,
  input: { kind: EventChangeKind; entries: EventChangeEntry[]; at?: number },
): { ok: boolean; warning?: string } {
  try {
    if (!Array.isArray(input.entries) || input.entries.length === 0) return { ok: true };
    let prev: EventChangeDoc | null = null;
    try {
      prev = readChangesDoc(scope, eventId);
    } catch {
      // 旧记录损坏不阻塞新记录写入（新记录会覆盖它）
      prev = null;
    }
    const at = input.at ?? Date.now();
    if (prev && prev.at > at) return { ok: true };
    const doc: EventChangeDoc = {
      version: 1,
      eventId,
      changeSeq: (prev?.changeSeq ?? 0) + 1,
      at,
      kind: input.kind,
      entries: normalizeEntries(input.entries),
    };
    fs.mkdirSync(getEventsDir(scope), { recursive: true });
    walWrite(getChangesPath(scope, eventId), doc as unknown as Record<string, unknown>);
    return { ok: true };
  } catch (err) {
    const warning = `事件变更记录写入失败（事件状态已生效）：${(err as Error).message}`;
    console.warn(`[events] ${warning}`);
    return { ok: false, warning };
  }
}

/** 不持 scope 写锁的链路（分析结论等）用：取一次短锁后记账 */
export async function recordEventChangeWithLock(
  scope: string,
  eventId: string,
  input: { kind: EventChangeKind; entries: EventChangeEntry[]; at?: number },
): Promise<{ ok: boolean; warning?: string }> {
  try {
    return await withScopeWriteLockRetry(scope, 'event-update', async () =>
      recordEventChange(scope, eventId, input));
  } catch (err) {
    const warning = `事件变更记录写入失败（事件状态已生效）：${(err as Error).message}`;
    console.warn(`[events] ${warning}`);
    return { ok: false, warning };
  }
}

/** 分析结论变更的统一记账入口（分析锁外调用，自取 scope 写锁） */
export async function recordAnalysisChange(
  scope: string,
  eventId: string,
  action: EventChangeAction,
  detail: string,
  at?: number,
): Promise<{ ok: boolean; warning?: string }> {
  return recordEventChangeWithLock(scope, eventId, {
    kind: 'analysis',
    entries: [{ path: 'analysis', action, detail }],
    ...(at !== undefined ? { at } : {}),
  });
}

/** 删除事件时清理变更记录（由 `deleteEvent` 在 scope 写锁内调用） */
export function removeChangesFile(scope: string, eventId: string): void {
  try {
    fs.rmSync(getChangesPath(scope, eventId), { force: true });
  } catch (err) {
    console.warn(`[events] 删除事件变更记录失败（${eventId}）：${(err as Error).message}`);
  }
}

export interface ChangeDiff {
  diff: string;
  truncated: boolean;
}

/**
 * 行级文本 diff（LCS）——用于「不保存旧正文」的正文级差异：只在写入瞬间对比
 * 旧正文与新正文。返回 null 表示文本未变。超过 maxChars 截断并标 truncated。
 */
export function diffText(
  oldText: string,
  newText: string,
  maxChars: number = CHANGE_LIMITS.diffChars,
): ChangeDiff | null {
  if (oldText === newText) return null;
  const a = oldText === '' ? [] : oldText.split('\n');
  const b = newText === '' ? [] : newText.split('\n');

  // 去掉公共前后缀，缩小 LCS 的规模
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length - 1;
  let endB = b.length - 1;
  while (endA >= start && endB >= start && a[endA] === b[endB]) {
    endA--;
    endB--;
  }
  const midA = a.slice(start, endA + 1);
  const midB = b.slice(start, endB + 1);

  const ops: string[] = [];
  if (midA.length * midB.length > 250_000) {
    // 超大改动不做 LCS（防 O(n·m) 拖慢写锁）：整段列出删/增，按预算提前截止（不先构造超大字符串）
    const budget = maxChars * 4;
    let used = 0;
    for (const line of midA) {
      if (used > budget) break;
      ops.push(`-${line}`);
      used += line.length + 1;
    }
    for (const line of midB) {
      if (used > budget) break;
      ops.push(`+${line}`);
      used += line.length + 1;
    }
  } else {
    const width = midB.length + 1;
    const lcs = new Uint32Array((midA.length + 1) * width);
    for (let i = midA.length - 1; i >= 0; i--) {
      for (let j = midB.length - 1; j >= 0; j--) {
        lcs[i * width + j] = midA[i] === midB[j]
          ? lcs[(i + 1) * width + (j + 1)] + 1
          : Math.max(lcs[(i + 1) * width + j], lcs[i * width + (j + 1)]);
      }
    }
    let i = 0;
    let j = 0;
    while (i < midA.length && j < midB.length) {
      if (midA[i] === midB[j]) {
        ops.push(` ${midA[i]}`);
        i++;
        j++;
      } else if (lcs[(i + 1) * width + j] >= lcs[i * width + (j + 1)]) {
        ops.push(`-${midA[i]}`);
        i++;
      } else {
        ops.push(`+${midB[j]}`);
        j++;
      }
    }
    while (i < midA.length) ops.push(`-${midA[i++]}`);
    while (j < midB.length) ops.push(`+${midB[j++]}`);
  }

  // 只保留变更行 ±2 行上下文；被省略的段用 `…` 分隔，每段带自己的行号头（不把分离的段拼成连续文本）
  const keep = new Array<boolean>(ops.length).fill(false);
  for (let k = 0; k < ops.length; k++) {
    if (ops[k]![0] === ' ') continue;
    for (let t = Math.max(0, k - 2); t <= Math.min(ops.length - 1, k + 2); t++) keep[t] = true;
  }
  const out: string[] = [];
  let oldLine = start + 1; // 1-based 旧文本行号
  let inHunk = false;
  let omitted = false;
  for (let k = 0; k < ops.length; k++) {
    const op = ops[k]!;
    if (keep[k]) {
      if (!inHunk) {
        if (omitted && out.length > 0) out.push('…');
        out.push(`@@ -${oldLine} @@`);
        inHunk = true;
        omitted = false;
      }
      out.push(op);
    } else {
      inHunk = false;
      omitted = true;
    }
    if (op[0] === '-' || op[0] === ' ') oldLine++;
  }

  let diff = out.join('\n');
  let truncated = false;
  if (diff.length > maxChars) {
    // 预留截断标记长度，保证最终长度不超 maxChars（否则会被 normalizeEntries 二次切片吃掉标记）
    diff = `${diff.slice(0, Math.max(0, maxChars - DIFF_TRUNCATED_MARKER.length))}${DIFF_TRUNCATED_MARKER}`;
    truncated = true;
  }
  return { diff, truncated };
}

/** 把「旧文 → 新文」的差异包成一条 `update` entry；文本未变返回 null */
export function diffEntry(path: string, oldText: string, newText: string): EventChangeEntry | null {
  const d = diffText(oldText, newText);
  if (!d) return null;
  return { path, action: 'update', diff: d.diff, ...(d.truncated ? { truncated: true } : {}) };
}

/**
 * 成员文档正文变更的统一 entry 构造（4 处正文写入路径共用）：
 * `prior === null` 表示旧正文读不到 → 返回 null（不把「读不到」伪造成「新文档」）；
 * `prior === ''` 才是真正的新文档（action=add）。
 */
export function docContentEntry(
  group: string,
  relation: string,
  prior: string | null,
  next: string,
): EventChangeEntry | null {
  if (prior === null || prior === next) return null;
  const entry = diffEntry(`doc:${group}/${relation}`, prior, next);
  if (!entry) return null;
  return { ...entry, action: prior === '' ? 'add' : 'update' };
}

/** 成员文档正文变更的即写入口（非批量场景）：先构 entry，再覆盖写最近一条 */
export function recordDocContentChange(
  scope: string,
  eventId: string,
  group: string,
  relation: string,
  prior: string | null,
  next: string,
): { ok: boolean; warning?: string } {
  const entry = docContentEntry(group, relation, prior, next);
  if (!entry) return { ok: true };
  return recordEventChange(scope, eventId, { kind: 'doc-content', entries: [entry] });
}
