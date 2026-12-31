/**
 * sessionMemoryAdminApi.ts —— 记忆管理 V2（会话/自动记忆部分）的真实后端接口
 *
 * 后端真源：`src/lib/session-memory/http.ts`（库级 scope 语义，前端不传 tokenId）
 *   GET  /api/session-memory/memories?scope=&all=1       自动记忆列表（含 keywords/associations/unresolved/updatedAt）
 *   POST /api/session-memory/memories/:id                approve / extend / disable / adopt / edit / delete
 *   GET  /api/session-memory/threads?scope=&all=1        会话列表 + 时间线（含 name/ended/updatedAt/workspace/turns/history）
 *   POST /api/session-memory/input-debug             本人限时调试状态、开启、查看及清除
 *   POST /api/session-memory/retry                   失败重试，仅返回状态
 *   POST /api/session-memory/control                     pause / resume / delete / unlink / correct（可带 revision）
 *   POST /api/session-memory/links                       事件 ↔ 会话关联（role: task / side / reference）
 *
 * 提示词接口在 `sessionMemoryApi.ts`；手动记忆接口在 `memoryApi.ts`。
 */

import { notifyUnauthorized } from '@/lib/authEvents';
const BASE = '/api/session-memory';

export class SessionMemoryAdminError extends Error {
  readonly code?: string;
  readonly status: number;
  constructor(message: string, status: number, code?: string) {
    super(message);
    this.name = 'SessionMemoryAdminError';
    this.status = status;
    this.code = code;
  }
}

async function req<T>(path: string, init?: RequestInit): Promise<T> {
  let res: Response;
  try {
    res = await fetch(path, {
      credentials: 'same-origin',
      ...init,
      headers: { 'Content-Type': 'application/json', ...(init?.headers ?? {}) },
    });
  } catch (err) {
    if (err instanceof TypeError || (err as { name?: string })?.name === 'AbortError') {
      throw new SessionMemoryAdminError('连接不上服务（可能正在重启或网络中断），请稍后重试', 0);
    }
    throw new SessionMemoryAdminError((err as Error)?.message || '请求失败', 0);
  }
  let payload: Record<string, unknown> = {};
  try {
    payload = ((await res.json()) ?? {}) as Record<string, unknown>;
  } catch {
    if (res.ok) throw new SessionMemoryAdminError(`服务返回了非 JSON 响应（HTTP ${res.status}）`, res.status, 'BAD_RESPONSE');
  }
  if (res.status === 401) {
    // 会话失效统一通知 AuthProvider（与 httpApi / chatApi 同口径），否则页面只显示「读取失败」不跳登录
    notifyUnauthorized('api');
  }
  if (!res.ok || payload.ok === false) {
    throw new SessionMemoryAdminError(
      String(payload.error ?? `HTTP ${res.status}`),
      res.status,
      typeof payload.code === 'string' ? payload.code : undefined,
    );
  }
  return payload as T;
}

export interface AutoMemoryAssociationApi {
  type: 'wiki';
  target: { scope?: string; group: string; relation: string };
  resolved?: boolean;
}

export interface AutoMemoryApiItem {
  id: string;
  thread?: string;
  turns?: number[];
  event?: string;
  title: string;
  anchor: string;
  body: string;
  condition: string;
  keywords?: string[];
  associations?: AutoMemoryAssociationApi[];
  unresolved?: number;
  version: number;
  created: number;
  updatedAt?: number;
  expiresAt: number | null;
  state: 'active' | 'review' | 'unclassified' | 'disabled' | 'superseded' | 'adopted' | 'archived';
  archivedFrom?: 'active' | 'review';
  replaces?: string;
  permanentId?: string;
  expired: boolean;
}

export interface AutoMemoryListResult {
  ok: true;
  scope: string;
  total: number;
  items: AutoMemoryApiItem[];
}

/** 自动记忆列表（库级全部；`all=1` 不受分页限制） */
export function fetchAutoMemories(scope: string): Promise<AutoMemoryListResult> {
  const params = new URLSearchParams({ scope, all: '1' });
  return req<AutoMemoryListResult>(`${BASE}/memories?${params.toString()}`);
}

export type AutoMemoryManagePayload =
  | { action: 'approve' | 'adopt' | 'disable' | 'delete'; version?: number }
  | { action: 'extend'; days: number; version?: number }
  | {
      action: 'edit';
      title?: string;
      anchor?: string;
      body?: string;
      condition?: string;
      keywords?: string[];
      associations?: Array<{ type: 'wiki'; target: { scope?: string; group: string; relation: string } }>;
      version?: number;
    };

export interface AutoMemoryManageResult {
  ok: true;
  scope: string;
  id: string;
  permanentId?: string;
  item?: AutoMemoryApiItem;
}

/** 自动记忆操作（edit / delete / approve / extend / disable / adopt） */
export function manageAutoMemory(
  scope: string,
  id: string,
  payload: AutoMemoryManagePayload,
): Promise<AutoMemoryManageResult> {
  return req<AutoMemoryManageResult>(`${BASE}/memories/${encodeURIComponent(id)}`, {
    method: 'POST',
    body: JSON.stringify({ scope, ...payload }),
  });
}

export interface ThreadTraceApi {
  time: number;
  kind: string;
  seq: number;
  event?: string;
  scene?: {
    goal: string;
    stage: string;
    anchors: string[];
    constraints?: string[];
    evidence: string;
    eventIds: number[];
    review: boolean;
    change: string;
  };
  keys?: string[];
  refs?: Array<{ key: string; id?: string; title?: string }>;
  reason?: string;
  detail?: string;
  batch?: { turns: number[]; trigger: 'manual'|'end'|'compact' };
  summary?: string;
  bytes?: number;
  remaining?: number;
  retry?: { status?: 'pending' | 'due' | 'manual' | 'processed' | 'historical'; failures: number; nextAt: number; turns: number[] };
  items?: Array<{ key: string; text: string; expiresAt?: number }>;
  request?: string;
  epoch?: string;
}

export interface ThreadApiItem {
  threadId: string;
  /** 来源 Hook 宿主（事件 #27）；旧记录缺省为 codex */
  host?: string;
  name: string;
  paused: boolean;
  ended: boolean;
  revision: number;
  updatedAt: number;
  workspace: string | null;
  links: Array<{ event: string; role: 'task' | 'side' | 'reference'; via: 'manual' | 'model' | 'mcp'; seq: number }>;
  scene: ThreadTraceApi['scene'] | null;
  turns: Array<{ seq: number; time: number; event?: string; interrupted?: boolean; done?: boolean }>;
  history: ThreadTraceApi[];
}

export interface ThreadListResult {
  ok: true;
  scope: string;
  total: number;
  threads: ThreadApiItem[];
}

/** 会话列表 + 时间线（库级全部） */
export function fetchThreads(scope: string): Promise<ThreadListResult> {
  const params = new URLSearchParams({ scope, all: '1' });
  return req<ThreadListResult>(`${BASE}/threads?${params.toString()}`);
}

export type ThreadControlPayload =
  | { action: 'pause' | 'resume'; revision?: number }
  | { action: 'delete'; disableDerived?: boolean; revision?: number }
  | { action: 'unlink'; event: string; revision?: number }
  | { action: 'correct'; goal: string; anchors: string[]; revision?: number };

export interface ThreadControlResult {
  ok: true;
  scope: string;
  threadId: string;
  revision: number;
}

/** 会话控制：暂停 / 恢复 / 删除历史 / 解绑事件 / 更正场景 */
export function controlThread(
  scope: string,
  threadId: string,
  payload: ThreadControlPayload,
): Promise<ThreadControlResult> {
  return req<ThreadControlResult>(`${BASE}/control`, {
    method: 'POST',
    body: JSON.stringify({ scope, threadId, ...payload }),
  });
}

export interface LinkThreadsResult {
  ok: true;
  scope: string;
  eventId: string;
  threadIds: string[];
  role: 'task' | 'side' | 'reference';
  linked: boolean;
}

/** 事件 ↔ 会话关联（task 会切主任务；side 只追加旁支） */
export function linkThreadsToEvent(
  scope: string,
  eventId: string,
  threadIds: string[],
  role: 'task' | 'side' | 'reference' = 'side',
): Promise<LinkThreadsResult> {
  return req<LinkThreadsResult>(`${BASE}/links`, {
    method: 'POST',
    body: JSON.stringify({ scope, eventId, threadIds, role }),
  });
}

export type DebugInputResult = { expires: number; seqs: number[]; text?: string };
export function debugInput(scope: string, threadId: string, action: { hours?: number; seq?: number }) {
  return req<DebugInputResult>(BASE + '/input-debug', {
    method: 'POST',
    cache: 'no-store',
    body: JSON.stringify({ scope, threadId, ...action }),
  });
}
export function retrySessionFailure(
  scope: string,
  threadId: string,
  time: number,
  seq: number,
  reason: string,
) {
  return req<{ status: string }>(BASE + '/retry', {
    cache: 'no-store',
    method: 'POST',
    body: JSON.stringify({ scope, threadId, time, seq, reason }),
  });
}
