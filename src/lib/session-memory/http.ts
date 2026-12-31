/**
 * session-memory/http.ts —— 会话记忆的 Web 管理接口（REQ-20261228-001 · R1/R3/R7/R8/R10）
 *
 * 端点（`p` 已去掉 `/api` 前缀）：
 *   GET    /session-memory                  概览（consent + 计数）
 *   GET    /session-memory/consent          当前库的会话记忆授权（库级，不绑定 token）
 *   PUT    /session-memory/consent          开启 / 调整授权（retain / model / organize / project）
 *   DELETE /session-memory/consent          撤销授权（清空会话线程；已有自动记忆保留）
 *   GET    /session-memory/threads          会话列表与时间线（可按事件过滤，分页；all=1 全量）
 *   POST   /session-memory/control          暂停 / 恢复 / 删除 / 解绑 / 更正场景（可带 revision）
 *   GET    /session-memory/memories         自动记忆列表（可按事件 / 状态过滤，分页；all=1 全量）
 *   POST   /session-memory/memories/:id     采纳 / 编辑 / 延期 / 停用 / 通过 / 删除（可带 version）
 *   GET    /session-memory/settings         全局运行参数（自动整理超时 + limits）
 *   PUT    /session-memory/settings         保存自动整理超时（CAS revision；需 ops.write）
 *   GET    /session-memory/prompts          三组提示词模板（含版本历史）
 *   PUT    /session-memory/prompts/:step    保存 / 恢复默认 / 回退版本（CAS；需 ops.write）
 *   POST   /session-memory/prompts/:step/preview  组装预览（不发送模型请求）
 *   POST   /session-memory/links            把事件关联到已登记会话（追加 task / side / reference）
 *
 * 身份与权限：Web 接口按**物理库（scope）**工作，不要求前端管理 token（token 仅用于 ki-client 上报）；
 * 调用方来自可信 Web principal + 路由能力闸门（knowledge.read / knowledge.write / ops.write），
 * 视图名与只读库拒绝写；不信任 body 里的身份/管理员标记。
 */

import { retryFailure } from './worker.js';
import { DEBUG_HOURS, inputDebug } from './input-debug.js';
import { isScopeAuthorized, listTokensByOwner, LOCAL_ADMIN_OWNER_ID } from '../mcp-token.js';
import { trial } from './trial.js';
import { saveSessionSettings, settingsView } from './settings.js';
import type http from 'node:http';
import path from 'node:path';
import { type KiConfig, isScopeReadonly, resolveScope } from '../config.js';
import { validateScope } from '../scope.js';
import { isViewName } from '../scope-view.js';
import { readPromptConfig, resolveSharedTargetDirs } from '../chat/prompt-config.js';
import { hasCapability } from '../auth/capabilities.js';
import { readJsonBody } from '../http-body.js';
import { isAdminPrincipal, type WebPrincipal } from '../web-auth.js';
import { sessionMemoryErrorCode, sessionMemoryHttpStatus } from './error-status.js';
import { SCOPE_OWNER, clearScopeConsent, consentScope, DAY, hash, snapshot } from './store.js';

/** 即将到期窗口：与前端 `mem2ExpiringSoon` 的 `daysLeft <= 2` 对齐 */
export const EXPIRING_SOON_MS = 2 * DAY;
import {
  controlScope,
  historyScope,
  linkThreadsScope,
  listAutomaticScope,
  manageScope,
} from './domain.js';
import {
  assemble,
  promptView,
  savePrompt,
  templates,
  type Step,
} from './prompts.js';

export interface SessionMemoryApiCtx {
  authScopes: string[] | null;
}

class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

function sendJson(res: http.ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
}

function sendError(res: http.ServerResponse, status: number, code: string, message: string): void {
  sendJson(res, status, { ok: false, code, error: message });
}

const ID_RE = /^[\w.:-]{1,160}$/;

function str(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim() ? v.trim() : undefined;
}

function intArg(v: unknown, name: string, min = 0, max = Number.MAX_SAFE_INTEGER): number {
  if (typeof v !== 'number' || !Number.isInteger(v) || v < min || v > max) {
    throw new ApiError(400, 'INVALID_ARGUMENT', `${name} 必须是 ${min}~${max} 的整数`);
  }
  return v;
}

function requireBool(v: unknown, name: string): boolean {
  if (typeof v !== 'boolean') throw new ApiError(400, 'INVALID_ARGUMENT', `${name} 必须是布尔值（显式传入）`);
  return v;
}

function handleError(res: http.ServerResponse, err: unknown): void {
  if (err instanceof ApiError) return sendError(res, err.status, err.code, err.message);
  const message = (err as { message?: unknown })?.message;
  const code = sessionMemoryErrorCode(err);
  const status = sessionMemoryHttpStatus(code);
  sendError(res, status, status === 500 ? 'SESSION_API_ERROR' : code, typeof message === 'string' ? message : String(err));
}

function resolveScopeArg(config: KiConfig, raw: unknown, authScopes: string[] | null): string {
  const requested = str(raw) ?? 'default';
  try {
    validateScope(requested);
  } catch (err) {
    throw new ApiError(400, 'INVALID_SCOPE', (err as Error).message);
  }
  if (isViewName(config, requested)) {
    throw new ApiError(403, 'VIEW_NOT_WRITABLE', '会话记忆仅支持物理知识库，请切换到具体库');
  }
  if (!isScopeAuthorized(authScopes, requested)) {
    throw new ApiError(403, 'FORBIDDEN_SCOPE', `无权访问 scope「${requested}」`);
  }
  try {
    return resolveScope(config, requested);
  } catch (err) {
    throw new ApiError(400, 'INVALID_SCOPE', (err as Error).message);
  }
}

/** 工作目录：取该库已配置的唯一代码目录映射（AI 资源 → 代码目录），与 Hook 的 cwd 同源 */
function cwdForScope(config: KiConfig, scope: string): string {
  let byScope: Record<string, string> = {};
  try {
    byScope = resolveSharedTargetDirs(readPromptConfig(config).config)?.byScope ?? {};
  } catch {
    byScope = {};
  }
  const raw = byScope[scope];
  const dir = typeof raw === 'string' ? raw.trim() : '';
  if (!dir || !path.isAbsolute(dir)) {
    throw new ApiError(
      409,
      'SESSION_CWD_UNMAPPED',
      '该知识库还没有配置代码目录映射（AI 资源 → 代码目录），会话记忆无法绑定工作目录',
    );
  }
  const norm = path.resolve(dir);
  const sameDir = Object.entries(byScope)
    .filter(([, d]) => typeof d === 'string' && d.trim() && path.isAbsolute(d.trim()) && path.resolve(d.trim()) === norm)
    .map(([name]) => name);
  if (sameDir.length !== 1 || sameDir[0] !== scope) {
    throw new ApiError(
      409,
      'SESSION_CWD_UNMAPPED',
      '代码目录映射不唯一：有多个知识库指向同一目录（或当前库不是唯一映射者），请先在 AI 资源中调整',
    );
  }
  return norm;
}

/**
 * 读取当前库状态 + 当前映射目录 + 生效中的库级 consent（目录不匹配时视为未开启）。
 * 未配置/不唯一目录映射时抛出 409 `SESSION_CWD_UNMAPPED` 作为引导态（前端专门渲染「未配置目录」提示）。
 */
function readScopeAndCwd(config: KiConfig, scope: string) {
  const snap = snapshot(scope);
  const cwd = cwdForScope(config, scope);
  const scoped = snap.scopeConsent;
  const consent = scoped && scoped.directory === hash(path.resolve(cwd)) ? scoped : null;
  return { snap, cwd, consent };
}

function resolveScopeFor(config: KiConfig, scopeRaw: unknown, ctx: SessionMemoryApiCtx): { scope: string } {
  return { scope: resolveScopeArg(config, scopeRaw, ctx.authScopes) };
}

function consentView(grant: { retain: boolean; model: boolean; organize: boolean; project?: string } | null | undefined): {
  retain: boolean;
  model: boolean;
  organize: boolean;
  project: string | null;
} | null {
  if (!grant) return null;
  return {
    retain: grant.retain,
    model: grant.model,
    organize: grant.organize,
    project: grant.project ?? null,
  };
}

function canWritePrompts(principal: WebPrincipal): boolean {
  if (principal.kind === 'local-admin') return true;
  if (principal.kind === 'session') return hasCapability(principal.role, 'ops.write');
  // Token 的能力集固定包含 ops.write（仅剔除 users.manage/tasks.delete/tokens.self/views.write），
  // 与路由权限 `PUT /session-memory/prompts/:step → ops.write` 同口径：非只读 Token 即可写。
  return !principal.readOnly;
}

/** 写接口的第二道门禁（中央 /api 闸门之外；handler 被直接调用时也不放行只读身份） */
function assertWritable(principal: WebPrincipal): void {
  if (principal.kind === 'token' && principal.readOnly) {
    throw new ApiError(403, 'TOKEN_READONLY', '只读 Token 不能执行写操作');
  }
  if (principal.kind === 'session' && principal.readOnly) {
    throw new ApiError(403, 'USER_READONLY', '当前账号为只读，不能执行写操作');
  }
}

function pagination(q: URLSearchParams): { limit: number; offset: number } {
  if (q.get('all') === '1' || q.get('all') === 'true') {
    return { limit: Number.MAX_SAFE_INTEGER, offset: 0 };
  }
  const limitRaw = Number(q.get('limit') ?? 50);
  const offsetRaw = Number(q.get('offset') ?? 0);
  const limit = Number.isFinite(limitRaw) ? Math.min(200, Math.max(1, Math.floor(limitRaw))) : 50;
  const offset = Number.isFinite(offsetRaw) ? Math.max(0, Math.floor(offsetRaw)) : 0;
  return { limit, offset };
}

function assertStep(step: string): Step {
  if (!Object.hasOwn(templates, step)) {
    throw new ApiError(400, 'INVALID_STEP', `未知提示词步骤「${step}」（可用：${Object.keys(templates).join(' / ')}）`);
  }
  return step as Step;
}

async function readBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  let raw: unknown;
  try {
    raw = await readJsonBody(req);
  } catch (err) {
    throw new ApiError(400, 'INVALID_JSON', `请求体不是合法 JSON：${(err as Error).message}`);
  }
  if (raw === undefined) return {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new ApiError(400, 'INVALID_ARGUMENT', '请求体必须是 JSON 对象');
  }
  return raw as Record<string, unknown>;
}

export async function handleSessionMemoryApi(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  url: URL,
  p: string,
  principal: WebPrincipal,
  config: KiConfig,
  ctx: SessionMemoryApiCtx,
): Promise<void> {
  const method = (req.method ?? 'GET').toUpperCase();
  const q = url.searchParams;
  const sub = p.slice('/session-memory'.length).replace(/^\/+/, '');
  let segs: string[];
  try {
    segs = sub ? sub.split('/').filter(Boolean).map((s) => decodeURIComponent(s)) : [];
  } catch {
    return sendError(res, 400, 'INVALID_ARGUMENT', '路径含非法 URL 编码');
  }

  try {
    // ── 概览 ──────────────────────────────────────────────
    if (segs.length === 0 && method === 'GET') {
      const { scope } = resolveScopeFor(config, q.get('scope'), ctx);
      const { cwd, consent } = readScopeAndCwd(config, scope);
      const auto = listAutomaticScope(scope);
      const nowMs = Date.now();
      return sendJson(res, 200, {
        ok: true,
        scope,
        cwd,
        consent: consentView(consent),
        counts: {
          threads: historyScope(scope).length,
          memories: auto.length,
          review: auto.filter((m) => m.state === 'review').length,
          expiringSoon: auto.filter(
            (m) => m.state === 'active' && m.expiresAt !== null && m.expiresAt > nowMs && m.expiresAt - nowMs <= EXPIRING_SOON_MS,
          ).length,
          unresolved: auto.reduce((n, m) => n + (m.unresolved ?? 0), 0),
        },
      });
    }

    // ── 授权（consent）——库级（按 scope），不绑定 token ─────
    if (segs[0] === 'consent' && segs.length === 1) {
      if (method === 'GET') {
        const { scope } = resolveScopeFor(config, q.get('scope'), ctx);
        const { cwd, consent } = readScopeAndCwd(config, scope);
        return sendJson(res, 200, { ok: true, scope, cwd, consent: consentView(consent) });
      }
      if (method === 'PUT') {
        assertWritable(principal);
        const b = await readBody(req);
        const { scope } = resolveScopeFor(config, b.scope ?? q.get('scope'), ctx);
        snapshot(scope); // 先判库存在（不存在 404），再判目录映射（409）
        const cwd = cwdForScope(config, scope);
        if (b.project !== undefined && typeof b.project !== 'string') {
          throw new ApiError(400, 'INVALID_ARGUMENT', 'project 必须是字符串');
        }
        const policy = {
          retain: requireBool(b.retain, 'retain'),
          model: requireBool(b.model, 'model'),
          organize: requireBool(b.organize, 'organize'),
          ...(b.project !== undefined ? { project: b.project } : {}),
        };
        await consentScope(scope, cwd, policy);
        const { consent } = readScopeAndCwd(config, scope);
        return sendJson(res, 200, { ok: true, scope, cwd, consent: consentView(consent) });
      }
      if (method === 'DELETE') {
        assertWritable(principal);
        const b = await readBody(req);
        const { scope } = resolveScopeFor(config, b.scope ?? q.get('scope'), ctx);
        snapshot(scope);
        let cwd = '';
        try { cwd = cwdForScope(config, scope); } catch { /* 映射缺失也允许撤销 */ }
        await clearScopeConsent(scope);
        return sendJson(res, 200, { ok: true, scope, cwd, consent: null });
      }
    }

    // ── 会话列表 / 时间线 ─────────────────────────────────
    if (segs[0] === 'threads' && segs.length === 1 && method === 'GET') {
      const { scope } = resolveScopeFor(config, q.get('scope'), ctx);
      const event = str(q.get('event'));
      const all = historyScope(scope, event);
      const { limit, offset } = pagination(q);
      return sendJson(res, 200, {
        ok: true,
        scope,
        total: all.length,
        threads: all.slice(offset, offset + limit),
      });
    }

    if (method === 'POST' && segs.length === 1 && ['input-debug', 'retry'].includes(segs[0]!)) {
      res.setHeader('Cache-Control', 'private, no-store');
      assertWritable(principal);
      const b = await readBody(req);
      const { scope } = resolveScopeFor(config, b.scope, ctx);
      const id = str(b.threadId);
      if (!id || !ID_RE.test(id)) throw new ApiError(400, 'INVALID_ARGUMENT', '请选择有效会话');
      const { snap, consent, cwd } = readScopeAndCwd(config, scope);
      const t = snap.threads.find(
        (x) => x.threadId === id && x.grant === consent?.revision && x.owner === SCOPE_OWNER,
      );
      if (!consent?.retain || !consent.model || !t || t.paused || isScopeReadonly(config, scope))
        throw new ApiError(409, 'SESSION_UNAVAILABLE', '会话已暂停、授权失效或未开启场景判断');
      if (segs[0] === 'input-debug') {
        let owner: string | undefined;
        if (principal.kind === 'session') owner = principal.userId;
        if (principal.kind === 'local-admin') owner = LOCAL_ADMIN_OWNER_ID;
        if (
          !owner ||
          !t.debugKey ||
          !t.sourceHash ||
          !listTokensByOwner(owner).some(
            (r) => hash(scope, r.id) === t.sourceHash && !r.readOnly && isScopeAuthorized(r.scopes, scope),
          )
        )
          throw new ApiError(
            403,
            'DEBUG_OWNER_REQUIRED',
            '无法核验本人身份。请使用上报凭据所属账号登录，并在升级后发起一轮新输入。',
          );
        const hours = b.hours === undefined ? undefined : intArg(b.hours, 'hours', 0, 24);
        if (hours !== undefined && !DEBUG_HOURS.includes(hours))
          throw new ApiError(400, 'INVALID_ARGUMENT', '请选择 1、6 或 24 小时');
        const seq = b.seq === undefined ? undefined : intArg(b.seq, 'seq', 1);
        return sendJson(res, 200, { ok: true, ...inputDebug(t.debugKey, owner, t.sourceHash, hours, seq) });
      }
      const time = intArg(b.time, 'time'),
        seq = intArg(b.seq, 'seq');
      const check = () => {
        try { return cwdForScope(config, scope) === cwd && !isScopeReadonly(config, scope); }
        catch (err) {
          if (err instanceof ApiError && err.status === 409) return false;
          throw err;
        }
      };
      const status = await retryFailure(scope, consent.revision, id, time, seq, str(b.reason) ?? '', {
        check,
      });
      return sendJson(res, 200, { ok: true, status });
    }

    // ── 会话控制 ──────────────────────────────────────────
    if (segs[0] === 'control' && segs.length === 1 && method === 'POST') {
      assertWritable(principal);
      const b = await readBody(req);
      const { scope } = resolveScopeFor(config, b.scope ?? q.get('scope'), ctx);
      const threadId = str(b.threadId);
      if (!threadId || !ID_RE.test(threadId)) {
        throw new ApiError(400, 'INVALID_ARGUMENT', 'threadId 缺失或格式不合法');
      }
      const kind = str(b.action) ?? str(b.kind);
      let action: Parameters<typeof controlScope>[2];
      switch (kind) {
        case 'pause':
        case 'resume':
          action = { kind };
          break;
        case 'delete':
          action = { kind: 'delete', ...(b.disableDerived === true ? { disableDerived: true } : {}) };
          break;
        case 'unlink': {
          const event = str(b.event);
          if (!event || !ID_RE.test(event)) throw new ApiError(400, 'INVALID_ARGUMENT', 'unlink 需要 event（内部事件 id）');
          action = { kind: 'unlink', event };
          break;
        }
        case 'correct': {
          const goal = str(b.goal);
          if (!goal) throw new ApiError(400, 'INVALID_ARGUMENT', 'correct 需要非空 goal');
          if (!Array.isArray(b.anchors) || b.anchors.some((x) => typeof x !== 'string')) {
            throw new ApiError(400, 'INVALID_ARGUMENT', 'correct 需要 anchors 字符串数组');
          }
          action = { kind: 'correct', goal, anchors: b.anchors as string[] };
          break;
        }
        default:
          throw new ApiError(400, 'INVALID_ARGUMENT', 'action 只能是 pause / resume / delete / unlink / correct');
      }
      const expected = b.revision === undefined ? undefined : intArg(b.revision, 'revision');
      const revision = await controlScope(scope, threadId, action, expected);
      return sendJson(res, 200, { ok: true, scope, threadId, revision });
    }

    // ── 自动记忆列表 ──────────────────────────────────────
    if (segs[0] === 'memories' && segs.length === 1 && method === 'GET') {
      const { scope } = resolveScopeFor(config, q.get('scope'), ctx);
      const event = str(q.get('event'));
      const state = str(q.get('state'));
      if (state && !['active', 'review', 'disabled', 'superseded', 'adopted'].includes(state)) {
        throw new ApiError(400, 'INVALID_ARGUMENT', 'state 不合法');
      }
      const all = listAutomaticScope(scope, event)
        .filter((m) => !state || m.state === state)
        .sort((a, b) => b.created - a.created);
      const { limit, offset } = pagination(q);
      return sendJson(res, 200, {
        ok: true,
        scope,
        total: all.length,
        items: all.slice(offset, offset + limit),
      });
    }

    // ── 自动记忆管理 ──────────────────────────────────────
    if (segs[0] === 'memories' && segs.length === 2 && method === 'POST') {
      assertWritable(principal);
      const id = segs[1]!;
      if (!ID_RE.test(id)) throw new ApiError(400, 'INVALID_ARGUMENT', '记忆 id 格式不合法');
      const b = await readBody(req);
      const { scope } = resolveScopeFor(config, b.scope ?? q.get('scope'), ctx);
      const kind = str(b.action) ?? str(b.kind);
      let action: Parameters<typeof manageScope>[2];
      switch (kind) {
        case 'approve':
        case 'adopt':
        case 'disable':
        case 'delete':
          action = { kind };
          break;
        case 'extend':
          action = { kind: 'extend', days: intArg(b.days, 'days', 1, 365) };
          break;
        case 'edit': {
          const edit: Extract<Parameters<typeof manageScope>[2], { kind: 'edit' }> = { kind: 'edit' };
          const optStr = (v: unknown, field: string): string | undefined => {
            if (v === undefined) return undefined;
            const s = str(v);
            if (s === undefined) throw new ApiError(400, 'INVALID_ARGUMENT', `${field} 不能为空`);
            return s;
          };
          const title = optStr(b.title, 'title');
          const anchor = optStr(b.anchor, 'anchor');
          const bodyText = optStr(b.body, 'body');
          const condition = optStr(b.condition, 'condition');
          if (title !== undefined) edit.title = title;
          if (anchor !== undefined) edit.anchor = anchor;
          if (bodyText !== undefined) edit.body = bodyText;
          if (condition !== undefined) edit.condition = condition;
          if (b.keywords !== undefined) {
            if (!Array.isArray(b.keywords) || b.keywords.some((x) => typeof x !== 'string')) {
              throw new ApiError(400, 'INVALID_ARGUMENT', 'keywords 必须是字符串数组');
            }
            edit.keywords = b.keywords as string[];
          }
          if (b.associations !== undefined) {
            if (!Array.isArray(b.associations)) {
              throw new ApiError(400, 'INVALID_ARGUMENT', 'associations 必须是数组');
            }
            edit.associations = b.associations as NonNullable<typeof edit.associations>;
          }
          if (
            title === undefined && anchor === undefined && bodyText === undefined && condition === undefined
            && edit.keywords === undefined && edit.associations === undefined
          ) {
            throw new ApiError(400, 'INVALID_ARGUMENT', 'edit 至少需要 title / anchor / body / condition / keywords / associations 之一');
          }
          action = edit;
          break;
        }
        default:
          throw new ApiError(400, 'INVALID_ARGUMENT', 'action 只能是 approve / adopt / disable / delete / extend / edit');
      }
      const expected = b.version === undefined ? undefined : intArg(b.version, 'version');
      const permanentId = await manageScope(scope, id, action, expected);
      const item = listAutomaticScope(scope).find((m) => m.id === id);
      return sendJson(res, 200, {
        ok: true,
        scope,
        id,
        ...(permanentId ? { permanentId } : {}),
        ...(item ? { item } : {}),
      });
    }

    // ── 全局运行参数（不依赖 scope / cwd 映射，与库级 consent 隔离） ──
    if (segs[0] === 'settings' && segs.length === 1) {
      if (method === 'GET') {
        return sendJson(res, 200, { ok: true, settings: { ...settingsView(), canWrite: isAdminPrincipal(principal) } });
      }
      if (method === 'PUT') {
        assertWritable(principal);
        if (!isAdminPrincipal(principal)) throw new ApiError(403, 'ADMIN_ONLY', '仅管理员可修改全局运行参数');
        const b = await readBody(req);
        const revision = intArg(b.revision, 'revision');
        const settings = await saveSessionSettings(revision, b.organizeTimeoutMs, isAdminPrincipal(principal), b.repair === true);
        return sendJson(res, 200, { ok: true, settings: { ...settings, canWrite: true } });
      }
    }

    // ── 提示词模板 ────────────────────────────────────────
    if (segs[0] === 'prompts') {
      if (segs.length === 1 && method === 'GET') {
        const steps: Record<string, ReturnType<typeof promptView>> = {};
        for (const step of Object.keys(templates) as Step[]) steps[step] = promptView(step);
        return sendJson(res, 200, { ok: true, steps });
      }
      if (segs.length === 2 && method === 'PUT') {
        assertWritable(principal);
        const step = assertStep(segs[1]!);
        const b = await readBody(req);
        const revision = intArg(b.revision, 'revision');
        const change = b.change;
        if (
          change !== null
          && typeof change !== 'string'
          && !(change && typeof change === 'object' && Number.isInteger((change as { restore?: unknown }).restore))
        ) {
          throw new ApiError(400, 'INVALID_ARGUMENT', 'change 只能是完整模板字符串、null（恢复默认）或 { restore: 版本号 }');
        }
        const prompt = await savePrompt(step, revision, change as string | null | { restore: number }, canWritePrompts(principal));
        return sendJson(res, 200, { ok: true, step, prompt });
      }
      if (segs.length === 3 && segs[2] === 'trial' && method === 'POST') {
        assertWritable(principal);
        if (!canWritePrompts(principal)) throw new ApiError(403, 'OPS_WRITE_REQUIRED', '需要运维写权限');
        const step = assertStep(segs[1]!);
        const b = await readBody(req);
        if (!Array.isArray(b.values) || typeof b.draft !== 'string' || JSON.stringify(b.values).length > 24000)
          throw new ApiError(400, 'INVALID_ARGUMENT', '请提供模板和不超过 24000 字的模拟输入');
        const result = await trial(step, b.values, b.draft);
        return sendJson(res, 200, { ok: true, result });
      }
      if (segs.length === 3 && segs[2] === 'preview' && method === 'POST') {
        const step = assertStep(segs[1]!);
        const b = await readBody(req);
        if (!Array.isArray(b.values)) throw new ApiError(400, 'INVALID_ARGUMENT', 'values 必须是数组（按模板变量顺序）');
        if (b.draft !== undefined && typeof b.draft !== 'string') {
          throw new ApiError(400, 'INVALID_ARGUMENT', 'draft 必须是字符串');
        }
        const draft = b.draft as string | undefined;
        const out = assemble(step, b.values, draft);
        return sendJson(res, 200, { ok: true, step, ...out });
      }
    }

    // ── 事件 ↔ 会话关联 ───────────────────────────────────
    if (segs[0] === 'links' && segs.length === 1 && method === 'POST') {
      assertWritable(principal);
      const b = await readBody(req);
      const { scope } = resolveScopeFor(config, b.scope ?? q.get('scope'), ctx);
      const eventId = str(b.eventId);
      if (!eventId || !ID_RE.test(eventId)) throw new ApiError(400, 'INVALID_ARGUMENT', 'eventId 缺失或格式不合法');
      if (!Array.isArray(b.threadIds) || b.threadIds.length === 0 || b.threadIds.some((x) => typeof x !== 'string' || !ID_RE.test(x))) {
        throw new ApiError(400, 'INVALID_ARGUMENT', 'threadIds 必须是非空字符串数组（≤50）');
      }
      const threadIds = (b.threadIds as string[]).slice(0, 50);
      const roleRaw = str(b.role) ?? 'side';
      if (!['task', 'side', 'reference'].includes(roleRaw)) {
        throw new ApiError(400, 'INVALID_ARGUMENT', 'role 只能是 task / side / reference');
      }
      const linked = await linkThreadsScope(scope, eventId, threadIds, roleRaw as 'task' | 'side' | 'reference');
      if (!linked) {
        throw new ApiError(409, 'SESSION_LINK_FAILED', '事件不存在或已收口、线程未登记，或会话已暂停');
      }
      return sendJson(res, 200, { ok: true, scope, eventId, threadIds, role: roleRaw, linked: true });
    }

    throw new ApiError(404, 'NOT_FOUND', `未找到会话记忆接口：${method} /api${p}`);
  } catch (err) {
    handleError(res, err);
  }
}
