/**
 * 记忆锚点管理 HTTP 路由（事件 #28 · T02）
 *
 * 端点（`/api` 前缀之外）：
 *   GET    /governance/anchors                    锚点列表（普通 + 事件）
 *   POST   /governance/anchors                    注册普通锚点
 *   PATCH  /governance/anchors/:id                编辑普通锚点（改名 / 别名 / 策略 / 状态 / AI 模式 / 永久授权）
 *   GET    /governance/anchors/defaults           库默认策略
 *   PUT    /governance/anchors/defaults           保存库默认策略（仅影响新生效项）
 *   GET    /governance/anchors/changes            变更记录（审计）
 *   POST   /governance/anchors/changes/preview    变更预演（不写业务数据）
 *   POST   /governance/anchors/changes/apply      提交预演（乐观锁 + requestId 幂等）
 *   POST   /governance/anchors/changes/:id/undo   撤销变更
 *   POST   /governance/anchors/review             确认 / 驳回待确认记忆
 *
 * 鉴权：调用方由 `/api` 闸门与 `route-permissions.ts` 登记的能力校验；本文件只做 scope 越权与视图拒绝。
 */

import type { IncomingMessage, ServerResponse } from 'node:http';
import { loadConfig } from '../config.js';
import { isViewName } from '../scope-view.js';
import { isScopeAuthorized } from '../mcp-token.js';
import { GovernanceError } from '../governance-errors.js';
import { readJsonBody } from '../http-body.js';
import { validateScope } from '../scope.js';
import {
  applyChange,
  editAnchor,
  getDefaults,
  listAnchors,
  listChanges,
  listMemories,
  previewChange,
  registerAnchor,
  reviewMemory,
  setDefaults,
  undoChange,
} from './anchors.js';

export interface AnchorRouteContext {
  authScopes: string[] | null;
  operator?: { label?: string };
}

function sendJson(res: ServerResponse, status: number, payload: unknown): true {
  const body = JSON.stringify(payload);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(body) });
  res.end(body);
  return true;
}

function str(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim() ? v.trim() : undefined;
}

async function readBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  let raw: unknown;
  try {
    raw = await readJsonBody(req, 256 * 1024);
  } catch (err) {
    const msg = (err as Error).message;
    if (msg === 'request body too large') {
      throw new GovernanceError('PAYLOAD_TOO_LARGE', '请求体过大（上限 256 KB）');
    }
    if (msg === 'request aborted') {
      throw new GovernanceError('ANCHOR_INVALID', '请求已中止');
    }
    throw new GovernanceError('ANCHOR_INVALID', `请求体不是合法 JSON：${msg}`);
  }
  if (raw === undefined || raw === null) return {};
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new GovernanceError('ANCHOR_INVALID', '请求体必须是 JSON 对象');
  }
  return raw as Record<string, unknown>;
}

function intArg(v: unknown, name: string, min = 0): number | undefined {
  if (v === undefined) return undefined;
  if (typeof v !== 'number' || !Number.isInteger(v) || v < min) {
    throw new GovernanceError('ANCHOR_INVALID', `${name} 必须是 ≥${min} 的整数`);
  }
  return v;
}

export async function handleAnchorRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  ctx: AnchorRouteContext,
): Promise<boolean> {
  const path = url.pathname.replace(/^\/api/, '').replace(/\/+$/, '') || '/';
  if (path !== '/governance/anchors' && !path.startsWith('/governance/anchors/')) return false;

  let segs: string[];
  try {
    segs = path.slice('/governance/anchors'.length).replace(/^\/+/, '').split('/').filter(Boolean)
      .map((seg) => decodeURIComponent(seg));
  } catch {
    throw new GovernanceError('ANCHOR_INVALID', '路径参数编码不合法');
  }
  const method = (req.method ?? 'GET').toUpperCase();
  const q = url.searchParams;
  const actor = ctx.operator?.label || 'local';
  const RESERVED_SEGS = new Set(['defaults', 'changes', 'memories', 'review']);

  const resolveScope = (bodyScope: unknown, queryScope: string | null): string => {
    const scope = str(bodyScope) ?? str(queryScope) ?? 'default';
    if (!isScopeAuthorized(ctx.authScopes, scope)) {
      throw new GovernanceError('FORBIDDEN_SCOPE', `无权访问 scope「${scope}」`, { scope });
    }
    try {
      validateScope(scope);
    } catch (err) {
      throw new GovernanceError('ANCHOR_INVALID', (err as Error).message);
    }
    if (isViewName(loadConfig(), scope)) {
      throw new GovernanceError('ANCHOR_INVALID', '视图下不支持锚点管理，请切换到具体知识库');
    }
    return scope;
  };

  const limitParam = (): number | undefined => {
    const raw = q.get('limit');
    if (raw === null) return undefined;
    if (!/^\d+$/.test(raw)) throw new GovernanceError('ANCHOR_INVALID', 'limit 必须是 1~200 的整数');
    const n = Number(raw);
    if (!Number.isInteger(n) || n < 1 || n > 200) {
      throw new GovernanceError('ANCHOR_INVALID', 'limit 必须是 1~200 的整数');
    }
    return n;
  };

  // ── 列表 / 注册 ────────────────────────────────────────
  if (segs.length === 0) {
    if (method === 'GET') {
      const scope = resolveScope(undefined, q.get('scope'));
      const limit = limitParam();
      const result = listAnchors(scope, {
        kind: str(q.get('kind')),
        q: str(q.get('q')),
        status: str(q.get('status')),
        effectivePolicy: str(q.get('effectivePolicy')),
        cursor: str(q.get('cursor')),
        limit,
      });
      return sendJson(res, 200, result);
    }
    if (method === 'POST') {
      const b = await readBody(req);
      const scope = resolveScope(b.scope, q.get('scope'));
      const anchor = await registerAnchor(scope, {
        name: b.name,
        aliases: b.aliases,
        description: b.description,
        policy: b.policy,
        aiMode: b.aiMode,
      }, actor);
      return sendJson(res, 200, { ok: true, scope, anchor });
    }
  }

  // ── 管理列举（T04）：按锚点 / 状态 / 待归类，无需搜索词 ──
  if (segs.length === 1 && segs[0] === 'memories' && method === 'GET') {
    const scope = resolveScope(undefined, q.get('scope'));
    const limit = q.get('limit') !== null ? Number(q.get('limit')) : undefined;
    return sendJson(res, 200, listMemories(scope, {
      anchorId: str(q.get('anchorId')),
      state: str(q.get('state')),
      bucket: str(q.get('bucket')),
      cursor: str(q.get('cursor')),
      limit,
    }));
  }

  // ── 库默认策略 ────────────────────────────────────────
  if (segs.length === 1 && segs[0] === 'defaults') {
    if (method === 'GET') {
      const scope = resolveScope(undefined, q.get('scope'));
      return sendJson(res, 200, getDefaults(scope));
    }
    if (method === 'PUT') {
      const b = await readBody(req);
      const scope = resolveScope(b.scope, q.get('scope'));
      const result = await setDefaults(scope, {
        expectedRevision: intArg(b.expectedRevision, 'expectedRevision'),
        normal: b.normal,
        event: b.event,
      }, actor);
      return sendJson(res, 200, result);
    }
  }

  // ── 变更记录 / 预演 / 提交 / 撤销 ──────────────────────
  if (segs.length >= 1 && segs[0] === 'changes') {
    if (segs.length === 1 && method === 'GET') {
      const scope = resolveScope(undefined, q.get('scope'));
      const limit = q.get('limit') !== null ? Number(q.get('limit')) : undefined;
      return sendJson(res, 200, listChanges(scope, {
        targetId: str(q.get('targetId')),
        cursor: str(q.get('cursor')),
        limit,
      }));
    }
    if (segs.length === 2 && segs[1] === 'preview' && method === 'POST') {
      const b = await readBody(req);
      const scope = resolveScope(b.scope, q.get('scope'));
      const result = await previewChange(scope, {
        operation: b.operation,
        targetIds: b.targetIds,
        expectedVersions: b.expectedVersions,
        payload: b.payload,
      }, actor);
      return sendJson(res, 200, result);
    }
    if (segs.length === 2 && segs[1] === 'apply' && method === 'POST') {
      const b = await readBody(req);
      const scope = resolveScope(b.scope, q.get('scope'));
      const result = await applyChange(scope, {
        previewId: b.previewId,
        requestId: b.requestId,
        confirmExisting: b.confirmExisting,
        confirmExpireNow: b.confirmExpireNow,
        confirmIds: b.confirmIds,
      }, actor);
      return sendJson(res, 200, result);
    }
    if (segs.length === 3 && segs[2] === 'undo' && method === 'POST') {
      const b = await readBody(req);
      const scope = resolveScope(b.scope, q.get('scope'));
      const result = await undoChange(scope, segs[1]!, {
        expectedRevision: intArg(b.expectedRevision, 'expectedRevision'),
        requestId: b.requestId,
      }, actor);
      return sendJson(res, 200, result);
    }
  }

  // ── 待确认复核 ────────────────────────────────────────
  if (segs.length === 1 && segs[0] === 'review' && method === 'POST') {
    const b = await readBody(req);
    const scope = resolveScope(b.scope, q.get('scope'));
    const result = await reviewMemory(scope, {
      targetType: b.targetType,
      targetId: b.targetId,
      decision: b.decision,
      expectedVersion: intArg(b.expectedVersion, 'expectedVersion'),
      reason: b.reason,
    }, actor);
    return sendJson(res, 200, result);
  }

  // ── 编辑（:id，PATCH）─────────────────────────────────
  if (segs.length === 1 && method === 'PATCH' && RESERVED_SEGS.has(segs[0]!)) {
    throw new GovernanceError('ANCHOR_METHOD_NOT_ALLOWED', `${method} 不支持保留路径：${segs[0]}`);
  }
  if (segs.length === 1 && method === 'PATCH') {
    const b = await readBody(req);
    const scope = resolveScope(b.scope, q.get('scope'));
    const anchor = await editAnchor(scope, segs[0]!, {
      expectedRevision: intArg(b.expectedRevision, 'expectedRevision'),
      name: b.name,
      aliases: b.aliases,
      description: b.description,
      status: b.status,
      policy: b.policy,
      aiMode: b.aiMode,
      permanentGrant: b.permanentGrant,
    }, actor);
    return sendJson(res, 200, { ok: true, scope, anchor });
  }

  const knownPath =
    segs.length <= 1 ||
    (segs.length === 2 && segs[0] === 'changes' && (segs[1] === 'preview' || segs[1] === 'apply')) ||
    (segs.length === 3 && segs[0] === 'changes' && segs[2] === 'undo');
  if (knownPath) {
    throw new GovernanceError('ANCHOR_METHOD_NOT_ALLOWED', `该锚点接口不支持方法 ${method}`);
  }
  throw new GovernanceError('ANCHOR_NOT_FOUND', `未找到锚点接口：${method} ${path}`);
}
