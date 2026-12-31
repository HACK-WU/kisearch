/**
 * anchorAdminApi.ts —— 记忆锚点管理接口（事件 #28 · T06）
 *
 * 后端真源：`src/lib/memory/anchors-http.ts`
 *   GET    /api/governance/anchors                  锚点列表（普通 + 事件）
 *   POST   /api/governance/anchors                  注册普通锚点
 *   PATCH  /api/governance/anchors/:id              编辑普通锚点
 *   GET    /api/governance/anchors/defaults         库默认策略
 *   PUT    /api/governance/anchors/defaults         保存库默认策略
 *   GET    /api/governance/anchors/memories         管理列举（按锚点 / 状态 / 待归类）
 *   GET    /api/governance/anchors/changes          变更记录
 *   POST   /api/governance/anchors/changes/preview  变更预演
 *   POST   /api/governance/anchors/changes/apply    提交预演
 *   POST   /api/governance/anchors/changes/:id/undo 撤销变更
 *   POST   /api/governance/anchors/review           确认 / 驳回待确认记忆
 */

import { notifyUnauthorized } from '@/lib/authEvents';

const BASE = '/api/governance/anchors';

export class AnchorAdminError extends Error {
  readonly code?: string;
  readonly status: number;
  constructor(message: string, status: number, code?: string) {
    super(message);
    this.name = 'AnchorAdminError';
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
      throw new AnchorAdminError('连接不上服务（可能正在重启或网络中断），请稍后重试', 0);
    }
    throw new AnchorAdminError((err as Error)?.message || '请求失败', 0);
  }
  let payload: Record<string, unknown> = {};
  try {
    payload = ((await res.json()) ?? {}) as Record<string, unknown>;
  } catch {
    if (res.ok) throw new AnchorAdminError(`服务返回了非 JSON 响应（HTTP ${res.status}）`, res.status, 'BAD_RESPONSE');
  }
  if (res.status === 401) notifyUnauthorized('api');
  if (!res.ok || payload.ok === false) {
    throw new AnchorAdminError(
      String(payload.error ?? `HTTP ${res.status}`),
      res.status,
      typeof payload.code === 'string' ? payload.code : undefined,
    );
  }
  return payload as T;
}

export type AnchorKindApi = 'normal' | 'event';
export type AnchorStatusApi = 'active' | 'disabled' | 'merged';
export type AnchorAiModeApi = 'direct' | 'approve' | 'forbid';
export type AnchorPolicyKindApi = 'inherit' | 'days' | 'permanent' | 'follow_event';

export interface AnchorPolicyView {
  kind: AnchorPolicyKindApi;
  days: number | null;
  resolvedDays: number | null;
  source: 'anchor' | 'scope_default' | 'event';
}

export interface AnchorViewApi {
  id: string;
  kind: AnchorKindApi;
  name: string;
  aliases: string[];
  description: string;
  status: AnchorStatusApi;
  eventId: string | null;
  eventShortId: number | null;
  eventState: 'open' | 'archived' | null;
  policy: AnchorPolicyView;
  aiMode: AnchorAiModeApi;
  permanentGrant: { grantedBy: string; grantedAt: number; policyRevision: number } | null;
  counts: { active: number; review: number; expired: number; disabled: number };
  lastUsedAt: number | null;
  revision: number;
  allowedActions: string[];
}

export interface AnchorListResult {
  ok: true;
  scope: string;
  items: AnchorViewApi[];
  counts: { normal: number; event: number; unclassified: number };
  nextCursor: string | null;
}

export interface AnchorDefaultsApi {
  normal: { kind: 'days'; days: number } | { kind: 'permanent' };
  event: { kind: 'follow_event' } | { kind: 'days'; days: number } | { kind: 'permanent' };
  revision: number;
}

export interface AnchorMemoryItemApi {
  id: string;
  source: 'manual' | 'auto';
  title: string;
  anchorId: string | null;
  anchorName: string;
  eventId: string | null;
  state: string;
  expiresAt: number | null;
  expiresSource: string | null;
  version: number;
  createdAt: number;
  updatedAt: number;
  missingVerification?: string;
  allowedActions: string[];
}

export interface AnchorMemoryListResult {
  ok: true;
  scope: string;
  total: number;
  nextCursor: string | null;
  items: AnchorMemoryItemApi[];
}

export interface AnchorChangeRecordApi {
  changeId: string;
  at: number;
  actor: string;
  operation: string;
  targetIds: string[];
  before: Record<string, unknown>;
  after: Record<string, unknown>;
  affectedCount: number;
  undoable: boolean;
  undoReason: string | null;
  requestId: string;
  undoOf?: string;
  undoneBy?: string;
}

export interface AnchorChangeListResult {
  ok: true;
  items: AnchorChangeRecordApi[];
  nextCursor: string | null;
}

export interface AnchorPreviewItemApi {
  memoryId: string;
  anchorId: string;
  state: string;
  currentExpiresAt: number | null;
  nextExpiresAt: number | null;
  effect: string;
  reason: string | null;
  version: number;
}

export interface AnchorPreviewResult {
  ok: true;
  operation: string;
  previewId: string;
  expiresAt: string;
  total: number;
  expireNow: number;
  remainActive: number;
  skipped: Record<string, number>;
  items: AnchorPreviewItemApi[];
  conflicts?: Array<{ name: string; anchorId: string; anchorName: string }>;
}

export interface AnchorApplyResult {
  ok: true;
  changeId: string;
  counts: { expireNow: number; remainActive: number; skipped: Record<string, number> };
  revisions: Record<string, number>;
  duplicate?: true;
}

export interface AnchorUndoResult {
  ok: true;
  changeId: string;
  reversed: true;
  counts: { reverted: number; skipped: Record<string, number> };
  duplicate?: true;
}

export function listAnchors(
  scope: string,
  opts: { kind?: AnchorKindApi; q?: string; status?: string; effectivePolicy?: string; limit?: number; cursor?: string } = {},
): Promise<AnchorListResult> {
  const params = new URLSearchParams({ scope, limit: String(opts.limit ?? 200) });
  if (opts.kind) params.set('kind', opts.kind);
  if (opts.q) params.set('q', opts.q);
  if (opts.status) params.set('status', opts.status);
  if (opts.effectivePolicy) params.set('effectivePolicy', opts.effectivePolicy);
  if (opts.cursor) params.set('cursor', opts.cursor);
  return req<AnchorListResult>(`${BASE}?${params.toString()}`);
}

export function registerAnchor(
  scope: string,
  input: { name: string; aliases?: string[]; description?: string; policy?: { kind: string; days?: number }; aiMode?: string },
): Promise<{ ok: true; scope: string; anchor: AnchorViewApi }> {
  return req(`${BASE}`, { method: 'POST', body: JSON.stringify({ scope, ...input }) });
}

export function editAnchor(
  scope: string,
  id: string,
  input: {
    expectedRevision: number;
    name?: string;
    aliases?: string[];
    description?: string;
    status?: 'active' | 'disabled';
    policy?: { kind: string; days?: number };
    aiMode?: string;
    permanentGrant?: boolean | null;
  },
): Promise<{ ok: true; scope: string; anchor: AnchorViewApi }> {
  return req(`${BASE}/${encodeURIComponent(id)}`, { method: 'PATCH', body: JSON.stringify({ scope, ...input }) });
}

export function getAnchorDefaults(scope: string): Promise<{ ok: true; scope: string; defaults: AnchorDefaultsApi }> {
  return req(`${BASE}/defaults?scope=${encodeURIComponent(scope)}`);
}

export function saveAnchorDefaults(
  scope: string,
  input: { expectedRevision: number; normal: AnchorDefaultsApi['normal']; event?: AnchorDefaultsApi['event'] },
): Promise<{ ok: true; scope: string; defaults: AnchorDefaultsApi }> {
  return req(`${BASE}/defaults`, { method: 'PUT', body: JSON.stringify({ scope, ...input }) });
}

export function listAnchorMemories(
  scope: string,
  opts: { anchorId?: string; state?: string; bucket?: string; limit?: number; cursor?: string } = {},
): Promise<AnchorMemoryListResult> {
  const params = new URLSearchParams({ scope, limit: String(opts.limit ?? 200) });
  if (opts.anchorId) params.set('anchorId', opts.anchorId);
  if (opts.state) params.set('state', opts.state);
  if (opts.bucket) params.set('bucket', opts.bucket);
  if (opts.cursor) params.set('cursor', opts.cursor);
  return req<AnchorMemoryListResult>(`${BASE}/memories?${params.toString()}`);
}

export function listAnchorChanges(scope: string, opts: { targetId?: string; limit?: number } = {}): Promise<AnchorChangeListResult> {
  const params = new URLSearchParams({ scope, limit: String(opts.limit ?? 50) });
  if (opts.targetId) params.set('targetId', opts.targetId);
  return req<AnchorChangeListResult>(`${BASE}/changes?${params.toString()}`);
}

export function previewAnchorChange(
  scope: string,
  input: {
    operation: 'policy' | 'disable' | 'merge' | 'classify';
    targetIds: string[];
    expectedVersions?: Record<string, number>;
    payload?: Record<string, unknown>;
  },
): Promise<AnchorPreviewResult> {
  return req(`${BASE}/changes/preview`, { method: 'POST', body: JSON.stringify({ scope, ...input }) });
}

export function applyAnchorChange(
  scope: string,
  input: { previewId: string; requestId: string; confirmExisting?: boolean; confirmExpireNow?: number },
): Promise<AnchorApplyResult> {
  return req(`${BASE}/changes/apply`, { method: 'POST', body: JSON.stringify({ scope, ...input }) });
}

export function undoAnchorChange(scope: string, changeId: string, requestId: string): Promise<AnchorUndoResult> {
  return req(`${BASE}/changes/${encodeURIComponent(changeId)}/undo`, { method: 'POST', body: JSON.stringify({ scope, requestId }) });
}

export function reviewAnchorMemory(
  scope: string,
  input: { targetType: 'memory' | 'proposal'; targetId: string; decision: 'confirm' | 'approve' | 'reject'; expectedVersion?: number; reason?: string },
): Promise<{ ok: true; targetId: string; state: string; expiresAt: number | null }> {
  return req(`${BASE}/review`, { method: 'POST', body: JSON.stringify({ scope, ...input }) });
}
