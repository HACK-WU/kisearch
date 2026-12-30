/**
 * 事件 Issue 列表存储（REQ-20261215-003 · S-01）
 *
 * 落点：`{scope}/.events/{eventId}.issues.json`（事件级 sidecar）。
 * 规则（与 S-01 设计一致）：
 *   - 描述必填；其余字段可选（缺省**不写键**）；
 *   - 初始状态 open；`rejected` 必须有非空 `rejectReason`，非 rejected 清空该字段；
 *   - 写路径一律 `withScopeWriteLock(scope, 'event-update')` + `walWrite`；不改 `EventRecord`。
 */

import fs from 'node:fs';
import path from 'node:path';
import { getEventsDir, mustFindEvent, newIssueId } from './store.js';
import { readJson } from '../store.js';
import { walWrite } from '../wal.js';
import { withScopeWriteLock } from '../scope-write-lock.js';
import { GovernanceError } from '../governance-errors.js';
import { recordEventChange } from './change-store.js';
import {
  EVENT_ISSUE_SEVERITIES, EVENT_RECORD_LIMITS,
  type EventIssueSeverity, type EventIssuesDoc, type EventIssueRecord, type EventIssueStatus,
} from './types.js';

export interface IssueReportInput {
  description: string;
  severity: EventIssueSeverity;
  blocking: boolean;
  file?: string;
  codeBlock?: string;
  codeLanguage?: string;
  consequence?: string;
  fixSuggestion?: string;
}

export interface IssuePatchInput {
  severity?: EventIssueSeverity;
  blocking?: boolean;
  file?: string;
  codeBlock?: string;
  codeLanguage?: string;
  description?: string;
  consequence?: string;
  fixSuggestion?: string;
  status?: EventIssueStatus;
  rejectReason?: string;
}

const STATUSES: readonly EventIssueStatus[] = ['open', 'resolved', 'rejected'];
const PATCH_KEYS: ReadonlyArray<keyof IssuePatchInput> = [
  'severity', 'blocking', 'file', 'codeBlock', 'codeLanguage', 'description', 'consequence', 'fixSuggestion', 'status', 'rejectReason',
];

export function getIssuesPath(scope: string, eventId: string): string {
  return path.join(getEventsDir(scope), `${eventId}.issues.json`);
}

/** 读取 Issue sidecar：文件不存在 / 损坏返回 null（不阻塞事件详情） */
export function readIssuesDoc(scope: string, eventId: string): EventIssuesDoc | null {
  const file = getIssuesPath(scope, eventId);
  if (!fs.existsSync(file)) return null;
  try {
    const doc = readJson<EventIssuesDoc>(file);
    if (!doc || !Array.isArray(doc.issues)) return null;
    return doc;
  } catch (err) {
    console.warn(`[issues] Issue 文件损坏，按空处理（${eventId}）：${(err as Error).message}`);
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

/** 可选文本：缺省 / 空串归一为 undefined（不写键；更新时等于清除该键） */
function optionalText(raw: unknown, label: string, max: number): string | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== 'string') invalid(`${label} 必须是字符串`);
  const t = raw.trim();
  if (!t) return undefined;
  if (t.length > max) invalid(`${label} 不得超过 ${max} 字，实际 ${t.length} 字`);
  return t;
}

function requireSeverity(raw: unknown): EventIssueSeverity {
  if (typeof raw !== 'string' || !raw.trim()) {
    invalid(`severity 必填且不能为空（${EVENT_ISSUE_SEVERITIES.join(' / ')}）`);
  }
  const s = raw.trim().toUpperCase();
  if (!(EVENT_ISSUE_SEVERITIES as readonly string[]).includes(s)) {
    invalid(`severity 只能是 ${EVENT_ISSUE_SEVERITIES.join(' / ')}，实际「${raw.trim()}」`);
  }
  return s as EventIssueSeverity;
}

function requireBlocking(raw: unknown): boolean {
  if (typeof raw !== 'boolean') invalid('blocking 必填且必须是布尔值（true=阻塞 / false=非阻塞）');
  return raw;
}

function normalizeLanguage(raw: unknown): string | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== 'string') invalid('codeLanguage 必须是字符串');
  const t = raw.trim().toLowerCase();
  if (!t) return undefined;
  if (t.length > EVENT_RECORD_LIMITS.ISSUE_CODE_LANGUAGE_MAX) {
    invalid(`codeLanguage 不得超过 ${EVENT_RECORD_LIMITS.ISSUE_CODE_LANGUAGE_MAX} 字`);
  }
  return t;
}

function writeIssuesDoc(scope: string, doc: EventIssuesDoc): void {
  fs.mkdirSync(getEventsDir(scope), { recursive: true });
  walWrite(getIssuesPath(scope, doc.eventId), doc as unknown as Record<string, unknown>);
}

export async function reportIssue(
  scope: string,
  eventRef: string,
  input: IssueReportInput,
): Promise<EventIssueRecord> {
  return withScopeWriteLock(scope, 'event-update', async () => {
    const event = mustFindEvent(scope, eventRef);
    const description = requireText(input.description, 'description', EVENT_RECORD_LIMITS.ISSUE_DESCRIPTION_MAX);
    const severity = requireSeverity(input.severity);
    const blocking = requireBlocking(input.blocking);
    const file = optionalText(input.file, 'file', EVENT_RECORD_LIMITS.ISSUE_FILE_MAX);
    const codeBlock = optionalText(input.codeBlock, 'codeBlock', EVENT_RECORD_LIMITS.ISSUE_CODE_BLOCK_MAX);
    const codeLanguage = normalizeLanguage(input.codeLanguage);
    const consequence = optionalText(input.consequence, 'consequence', EVENT_RECORD_LIMITS.ISSUE_CONSEQUENCE_MAX);
    const fixSuggestion = optionalText(input.fixSuggestion, 'fixSuggestion', EVENT_RECORD_LIMITS.ISSUE_FIX_SUGGESTION_MAX);
    const doc = readIssuesDoc(scope, event.id);
    const issues = doc?.issues ?? [];
    if (issues.length >= EVENT_RECORD_LIMITS.ISSUE_MAX_COUNT) {
      throw new GovernanceError(
        'EVENT_ISSUE_LIMIT_EXCEEDED',
        `单事件 Issue 不得超过 ${EVENT_RECORD_LIMITS.ISSUE_MAX_COUNT} 条`,
      );
    }
    const now = Date.now();
    const rec: EventIssueRecord = {
      id: newIssueId(now),
      ...(file !== undefined ? { file } : {}),
      ...(codeBlock !== undefined ? { codeBlock } : {}),
      ...(codeLanguage !== undefined ? { codeLanguage } : {}),
      description,
      severity,
      blocking,
      ...(consequence !== undefined ? { consequence } : {}),
      ...(fixSuggestion !== undefined ? { fixSuggestion } : {}),
      status: 'open',
      createdAt: now,
      updatedAt: now,
    };
    writeIssuesDoc(scope, { version: 1, eventId: event.id, issues: [...issues, rec], updatedAt: now });
    recordEventChange(scope, event.id, {
      kind: 'record',
      entries: [{ path: `issue:${rec.id}`, action: 'add', detail: description }],
    });
    return rec;
  });
}

export async function updateIssue(
  scope: string,
  eventRef: string,
  issueId: string,
  patch: IssuePatchInput,
): Promise<EventIssueRecord> {
  return withScopeWriteLock(scope, 'event-update', async () => {
    const event = mustFindEvent(scope, eventRef);
    const doc = readIssuesDoc(scope, event.id);
    const idx = doc ? doc.issues.findIndex((x) => x.id === issueId) : -1;
    if (!doc || idx < 0) {
      throw new GovernanceError('EVENT_ISSUE_NOT_FOUND', `Issue「${issueId}」不存在或已删除`);
    }
    if (!PATCH_KEYS.some((k) => patch[k] !== undefined)) {
      invalid('issue_update 至少需要一个可修改字段');
    }
    const cur = doc.issues[idx]!;
    const next: EventIssueRecord = { ...cur };

    if (patch.description !== undefined) {
      next.description = requireText(patch.description, 'description', EVENT_RECORD_LIMITS.ISSUE_DESCRIPTION_MAX);
    }
    if (patch.severity !== undefined) {
      next.severity = requireSeverity(patch.severity);
    }
    if (patch.blocking !== undefined) {
      next.blocking = requireBlocking(patch.blocking);
    }
    if (patch.file !== undefined) {
      const v = optionalText(patch.file, 'file', EVENT_RECORD_LIMITS.ISSUE_FILE_MAX);
      if (v === undefined) delete next.file; else next.file = v;
    }
    if (patch.codeBlock !== undefined) {
      const v = optionalText(patch.codeBlock, 'codeBlock', EVENT_RECORD_LIMITS.ISSUE_CODE_BLOCK_MAX);
      if (v === undefined) delete next.codeBlock; else next.codeBlock = v;
    }
    if (patch.codeLanguage !== undefined) {
      const v = normalizeLanguage(patch.codeLanguage);
      if (v === undefined) delete next.codeLanguage; else next.codeLanguage = v;
    }
    if (patch.consequence !== undefined) {
      const v = optionalText(patch.consequence, 'consequence', EVENT_RECORD_LIMITS.ISSUE_CONSEQUENCE_MAX);
      if (v === undefined) delete next.consequence; else next.consequence = v;
    }
    if (patch.fixSuggestion !== undefined) {
      const v = optionalText(patch.fixSuggestion, 'fixSuggestion', EVENT_RECORD_LIMITS.ISSUE_FIX_SUGGESTION_MAX);
      if (v === undefined) delete next.fixSuggestion; else next.fixSuggestion = v;
    }

    if (patch.status !== undefined && !STATUSES.includes(patch.status)) {
      invalid('status 只能是 open / resolved / rejected');
    }
    const nextStatus = patch.status ?? cur.status;
    if (nextStatus === 'rejected') {
      if (patch.rejectReason !== undefined && typeof patch.rejectReason !== 'string') {
        invalid('rejectReason 必须是字符串');
      }
      const reason = typeof (patch.rejectReason ?? cur.rejectReason) === 'string'
        ? String(patch.rejectReason ?? cur.rejectReason).trim()
        : '';
      if (!reason) {
        throw new GovernanceError('EVENT_ISSUE_REJECT_REASON_REQUIRED', '置为已拒绝时必须提供非空 rejectReason');
      }
      if (reason.length > EVENT_RECORD_LIMITS.ISSUE_REJECT_REASON_MAX) {
        invalid(`rejectReason 不得超过 ${EVENT_RECORD_LIMITS.ISSUE_REJECT_REASON_MAX} 字，实际 ${reason.length} 字`);
      }
      next.status = 'rejected';
      next.rejectReason = reason;
    } else {
      if (patch.rejectReason !== undefined) invalid('rejectReason 仅在 status=rejected 时有效');
      next.status = nextStatus;
      delete next.rejectReason;
    }

    const now = Date.now();
    next.updatedAt = now;
    const issues = doc.issues.slice();
    issues[idx] = next;
    writeIssuesDoc(scope, { ...doc, issues, updatedAt: now });
    /* 同值 patch（什么都没变）不记账：否则空操作会冲掉上一条真实变更 */
    const changed = JSON.stringify({ ...cur, updatedAt: 0 }) !== JSON.stringify({ ...next, updatedAt: 0 });
    if (changed) {
      recordEventChange(scope, event.id, {
        kind: 'record',
        entries: [{
          path: `issue:${issueId}`,
          action: 'update',
          detail: nextStatus !== cur.status ? `状态 ${cur.status} → ${nextStatus}` : 'Issue 已更新',
        }],
      });
    }
    return next;
  });
}

export async function deleteIssue(
  scope: string,
  eventRef: string,
  issueId: string,
): Promise<{ deletedId: string }> {
  return withScopeWriteLock(scope, 'event-update', async () => {
    const event = mustFindEvent(scope, eventRef);
    const doc = readIssuesDoc(scope, event.id);
    const idx = doc ? doc.issues.findIndex((x) => x.id === issueId) : -1;
    if (!doc || idx < 0) {
      throw new GovernanceError('EVENT_ISSUE_NOT_FOUND', `Issue「${issueId}」不存在或已删除`);
    }
    const issues = doc.issues.filter((x) => x.id !== issueId);
    writeIssuesDoc(scope, { ...doc, issues, updatedAt: Date.now() });
    recordEventChange(scope, event.id, {
      kind: 'record',
      entries: [{ path: `issue:${issueId}`, action: 'remove' }],
    });
    return { deletedId: issueId };
  });
}

export function removeIssuesFile(scope: string, eventId: string): void {
  try {
    fs.rmSync(getIssuesPath(scope, eventId), { force: true });
  } catch (err) {
    console.warn(`[issues] 删除 Issue 文件失败 ${eventId}: ${(err as Error).message}`);
  }
}
