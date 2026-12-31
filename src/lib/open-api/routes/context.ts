/**
 * `GET/POST /open/v1/context*` —— 启动注入上下文的读取与映射/建库（REQ-20261222-002）
 *
 * 三个端点（共享一个文件，语义都围绕「scope ↔ 目录 ↔ 上下文」）：
 *   · `GET  /open/v1/context`         读上下文（S-02）：query `scope` 或 `cwd` 二选一；
 *                                      `cwd` 按 `shared.targetDirs.byScope` 精确匹配反查 scope，
 *                                      未命中返回 200 + `unmatched: true`（不静默回落 default）
 *   · `POST /open/v1/context/mapping` 写映射（S-03）：body `{ scope, cwd }`
 *   · `POST /open/v1/context/scope`   显式建库（S-03）：body `{ scope }`（已存在 → created:false）
 *
 * ═══ 与 `/open/v1` 既有口径的一致处 ═══
 * · 视图名拒绝走 `requireScopeAuthorized`（读 → 400 `OPEN_API_VIEW_UNSUPPORTED`；写 → 400
 *   `OPEN_API_VIEW_NOT_WRITABLE`）；授权 403 同源。
 * · 读端点归 `downloadApi`（`OPEN_API_READ_PATHS`）；写端点归 `uploadApi`（分发器的
 *   `isContextWritePath` 判据）。
 * · 成功体 `{ ok: true, ... }`；失败体 `{ ok: false, code: 'OPEN_API_*', error, hint? }`（`respond.ts`）。
 *
 * ═══ 失败方向 ═══
 * 上下文装配由 `buildContextBundle` 完成（各块已各自降级为空块，不抛）；本文件只管参数校验、
 * 鉴权、scope 存在性与响应封装。
 */

import { loadConfig, isScopeReadonly } from '../../config.js';
import { isViewName } from '../../scope-view.js';
import { assertDaemonIdentityCurrent } from '../../scope-collection.js';
import { resolveOpenApiPrincipal } from '../auth.js';
import { SESSION_HOSTS, deliveryRequest, request, snapshot, permission, type Actor } from '../../session-memory/store.js';
import { receive, receiveDelivery } from '../../session-memory/service.js';
import { sessionMemoryErrorCode, sessionMemoryHttpStatus } from '../../session-memory/error-status.js';
import path from 'node:path';
import type http from 'node:http';

import { recordScopeUsage } from '../../scope-usage.js';
import { validateScope } from '../../scope.js';
import { buildContextBundle } from '../../context-bundle.js';
import { scopeDirExists, ensureScopeDir } from '../../store.js';
import { withConfigLock, configLockKey } from '../../config-lock.js';
import {
  readPromptConfig,
  savePromptConfig,
  resolveSharedTargetDirs,
  validateTargetDirString,
  PromptConfigError,
} from '../../chat/prompt-config.js';
import { logDownload } from '../audit.js';
import { requireScopeAuthorized } from '../scope-guard.js';
import { sendJson, sendOpenApiError } from '../respond.js';
import { readBody } from '../../http-body.js';
import type { OpenApiContext } from '../index.js';
import type { OpenApiPrincipal } from '../auth.js';

const MAX_BODY_BYTES = 64 * 1024;
/** `cwd` 未命中时回显的候选条数上限 */
const AVAILABLE_MAX = 10;

interface RouteInput {
  req: http.IncomingMessage;
  res: http.ServerResponse;
  url: URL;
  ctx: OpenApiContext;
  principal: OpenApiPrincipal;
}

/** 读取 JSON body；失败时已回错误响应，返回 null */
async function readJsonBodyOrFail(
  req: http.IncomingMessage,
  res: http.ServerResponse,
): Promise<Record<string, unknown> | null> {
  let raw: Buffer;
  try {
    raw = await readBody(req, MAX_BODY_BYTES);
  } catch (err) {
    const e = err as Error & { code?: string; limit?: number };
    if (e?.code === 'BODY_TOO_LARGE') {
      sendOpenApiError(res, 413, 'OPEN_API_PAYLOAD_TOO_LARGE', `请求体超过上限 ${e.limit ?? MAX_BODY_BYTES} 字节`);
      return null;
    }
    sendOpenApiError(res, 400, 'OPEN_API_BAD_REQUEST', '请求体读取失败（连接中断或传输不完整），请重试');
    return null;
  }
  if (raw.length === 0) {
    sendOpenApiError(res, 400, 'OPEN_API_BAD_REQUEST', '请求体不能为空：需要 JSON 对象');
    return null;
  }
  try {
    const parsed = JSON.parse(raw.toString('utf-8')) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      sendOpenApiError(res, 400, 'OPEN_API_BAD_REQUEST', '请求体必须是 JSON 对象');
      return null;
    }
    return parsed as Record<string, unknown>;
  } catch {
    sendOpenApiError(res, 400, 'OPEN_API_BAD_REQUEST', '请求体不是合法 JSON');
    return null;
  }
}

/**
 * 已存在且已授权的库清单（用于 404 判定与 `available` 回显）。
 *
 * 存在性口径与 `ki_ask` 的 `ASK_SCOPE_NOT_FOUND` 一致：**KB 层或向量层任一存在即可**
 * （`executeScopeListLocal` 的 `scopes[]` 带 `kb` / `vector` 标记）。授权过滤用
 * `isScopeAuthorized`（含 `'all'` 通配），防越权泄露库名。
 */
async function existingScopeNames(principal: OpenApiPrincipal): Promise<string[]> {
  try {
    const { executeScopeListLocal } = await import('../../../scope.js');
    const { isScopeAuthorized } = await import('../../mcp-token.js');
    const list = await executeScopeListLocal();
    return list.scopes
      .filter((s) => (s.kb || s.vector) && isScopeAuthorized(principal.scopes, s.scope))
      .map((s) => s.scope)
      .sort();
  } catch {
    return [];
  }
}

/** `cwd` → scope 精确匹配（`path.resolve` 归一后等值） */
export interface CwdMatchResult {
  scope: string | null;
  available: Array<{ scope: string; dir: string }>;
  conflict?: string[];
}

export function matchCwdToScope(args: {
  cwd: string;
  byScope: Record<string, string>;
  authScopes: string[] | null;
}): CwdMatchResult {
  const { cwd, byScope, authScopes } = args;
  const normCwd = path.resolve(cwd);
  const pairs = Object.entries(byScope)
    .map(([scope, dir]) => ({ scope, dir: String(dir ?? '').trim() }))
    .filter((p) => p.dir.length > 0);
  // 仅已授权可见的库参与候选与匹配（避免用 400 探出未授权库名）
  const visible = authScopes === null
    ? pairs
    : pairs.filter((p) => byScopeAuth(p.scope, authScopes));
  const hits = visible.filter((p) => path.resolve(p.dir) === normCwd);
  if (hits.length === 1) return { scope: hits[0]!.scope, available: visible };
  if (hits.length > 1) {
    return { scope: null, available: visible, conflict: hits.map((h) => h.scope) };
  }
  return { scope: null, available: visible };
}

function byScopeAuth(scope: string, authScopes: string[]): boolean {
  return authScopes.includes('all') || authScopes.includes(scope);
}

async function handleContextRead(input: RouteInput): Promise<void> {
  const { res, url, ctx, principal } = input;
  const rawScope = url.searchParams.get('scope')?.trim() ?? '';
  const rawCwd = url.searchParams.get('cwd')?.trim() ?? '';

  if (!rawScope && !rawCwd) {
    sendOpenApiError(
      res, 400, 'OPEN_API_BAD_REQUEST',
      '缺少参数：需要 scope（库名）或 cwd（绝对路径）二选一',
    );
    return;
  }

  // 显式 scope 优先（已拍板）：给了 scope 就不反查 cwd
  let scope = rawScope;
  let source: 'scope' | 'cwd' = 'scope';

  if (!scope) {
    source = 'cwd';
    if (!path.isAbsolute(rawCwd)) {
      sendOpenApiError(res, 400, 'OPEN_API_BAD_REQUEST', 'cwd 必须是绝对路径（例如 /root/project）');
      return;
    }
    let promptCfg: ReturnType<typeof readPromptConfig>['config'];
    try {
      promptCfg = readPromptConfig(ctx.config).config;
    } catch {
      promptCfg = undefined as unknown as typeof promptCfg;
    }
    const byScope = resolveSharedTargetDirs(promptCfg)?.byScope ?? {};
    const authScopes = principal.scopes ?? null;
    const matched = matchCwdToScope({ cwd: rawCwd, byScope, authScopes });
    if (!matched.scope) {
      sendJson(res, 200, {
        ok: true,
        unmatched: true,
        source: 'cwd',
        cwd: rawCwd,
        ...(matched.conflict && matched.conflict.length > 0 ? { conflict: matched.conflict } : {}),
        available: matched.available.slice(0, AVAILABLE_MAX),
        hint: '该目录不在 targetDirs.byScope 中；可执行 ki-client context --cwd <路径> --set-scope <库> 上传映射，或用 --create-scope <新库> 新建',
      });
      return;
    }
    scope = matched.scope;
  }

  // scope 格式 / 视图名 / 授权
  try {
    validateScope(scope);
  } catch {
    sendOpenApiError(res, 400, 'OPEN_API_BAD_REQUEST', 'scope 不合法：仅允许字母、数字、连字符(-)、下划线(_)');
    return;
  }
  if (!requireScopeAuthorized({
    res,
    config: ctx.config,
    principal,
    scope,
    via: 'context',
    view: {
      message: '视图不支持上下文获取：请改用成员库名，如 scope=<库名>',
      hint: '用 ki_scope_list 或 ping 的 scopes 取成员库名',
    },
  })) return;

  // scope 存在性（KB 或向量层任一存在即可；与 ki_ask 的 ASK_SCOPE_NOT_FOUND 同口径）
  const available = await existingScopeNames(principal);
  const exists = available.includes(scope) || scopeDirExists(scope);
  if (!exists) {
    sendOpenApiError(
      res, 404, 'OPEN_API_SCOPE_NOT_FOUND',
      `知识库「${scope}」不存在（KB 与向量层都没有）`,
      { available: available.slice(0, AVAILABLE_MAX) },
    );
    return;
  }

  try {
    const pkg = await buildContextBundle({ scope, authScopes: principal.scopes ?? null, config: ctx.config });
    sendJson(res, 200, {
      ok: true,
      scope,
      source,
      ...(source === 'cwd' && sessionActor(input, scope, rawCwd) ? { sessionProtocol: 1, sessionDelivery: 2, sessionHosts: [...SESSION_HOSTS] } : {}),
      block: pkg.block,
      views: pkg.views,
      sections: pkg.sections,
    });
    recordScopeUsage(scope, 'read');
    logDownload({
      ...(principal.tokenId ? { tokenId: principal.tokenId } : {}),
      endpoint: 'context',
      scope,
      path: scope,
      status: 200,
    });
  } catch (err) {
    process.stderr.write(`[open-api] context 读取失败：${(err as Error).message}\n`);
    sendOpenApiError(res, 500, 'OPEN_API_INTERNAL', '服务内部错误，请查看服务端日志');
  }
}

export async function handleOpenApiContext(input: RouteInput): Promise<void> {
  return handleContextRead(input);
}

/** `POST /open/v1/context/mapping` —— 写 `shared.targetDirs.byScope[scope] = cwd`（幂等） */
export async function handleOpenApiContextMapping(input: RouteInput): Promise<void> {
  const { req, res, ctx, principal } = input;
  const body = await readJsonBodyOrFail(req, res);
  if (!body) return;

  const scope = typeof body.scope === 'string' ? body.scope.trim() : '';
  const cwdRaw = typeof body.cwd === 'string' ? body.cwd.trim() : '';
  if (!scope) {
    sendOpenApiError(res, 400, 'OPEN_API_BAD_REQUEST', '请求体缺少非空 scope');
    return;
  }
  if (!cwdRaw) {
    sendOpenApiError(res, 400, 'OPEN_API_BAD_REQUEST', '请求体缺少非空 cwd');
    return;
  }
  try {
    validateScope(scope);
  } catch {
    sendOpenApiError(res, 400, 'OPEN_API_BAD_REQUEST', 'scope 不合法：仅允许字母、数字、连字符(-)、下划线(_)');
    return;
  }
  // 视图名（写语义）/ 授权：统一走 scope-guard
  if (!requireScopeAuthorized({
    res,
    config: ctx.config,
    principal,
    scope,
    via: 'context-mapping',
    action: 'write',
    view: {
      message: '视图不支持映射写入：请改用成员库名，如 scope=<库名>',
      hint: '用 ki_scope_list 或 ping 的 scopes 取成员库名',
    },
  })) return;

  const checked = validateTargetDirString(cwdRaw);
  if (!checked.ok) {
    sendOpenApiError(res, 400, 'OPEN_API_BAD_REQUEST', checked.message);
    return;
  }
  if (!checked.value) {
    sendOpenApiError(res, 400, 'OPEN_API_BAD_REQUEST', 'cwd 不能为空');
    return;
  }
  const cwd = checked.value;

  try {
    const saved: { previous?: string; conflictOwner?: string } = {};
    await withConfigLock(configLockKey(ctx.config._configPath), async () => {
      // 锁内重读最新配置（不用请求开始时的旧快照 —— 否则会覆盖别人刚保存的配置）
      const { loadConfig } = await import('../../config.js');
      const cfg = loadConfig();
      const prompt = readPromptConfig(cfg).config;
      const current = resolveSharedTargetDirs(prompt)?.byScope ?? {};
      const next: Record<string, string> = { ...current };
      // 路径冲突：同一 cwd 已被别的 scope 占用 → 400（不静默覆盖别人的映射）
      for (const [other, dir] of Object.entries(current)) {
        if (other === scope) continue;
        if (dir && path.resolve(dir) === cwd) {
          saved.conflictOwner = other;
          return;
        }
      }
      if (Object.prototype.hasOwnProperty.call(next, scope)) saved.previous = next[scope];
      next[scope] = cwd;
      const prevSources = prompt.shared?.targetDirSources ?? {};
      const nextSources: Record<string, 'web' | 'cli'> = {};
      for (const key of Object.keys(next)) {
        nextSources[key] = key === scope ? 'cli' : (prevSources[key] ?? 'web');
      }
      savePromptConfig(cfg, {
        ...prompt,
        shared: {
          ...(prompt.shared ?? { targetDirs: { byScope: {} } }),
          targetDirs: { byScope: next },
          targetDirSources: nextSources,
        },
      });
    });

    if (saved.conflictOwner !== undefined) {
      // owner 只在调用方 Token 已授权该名字时回显（否则用「其他库」，不泄露库名存在性）
      const { isScopeAuthorized } = await import('../../mcp-token.js');
      const ownerVisible = isScopeAuthorized(principal.scopes, saved.conflictOwner);
      sendOpenApiError(
        res, 400, 'OPEN_API_BAD_REQUEST',
        ownerVisible ? `该目录已被其它库占用：${saved.conflictOwner}` : '该目录已被其它库占用',
        {
          ...(ownerVisible ? { owner: saved.conflictOwner } : {}),
          hint: '同一路径只能配给一个库；如需更换归属，先改原库的映射',
        },
      );
      return;
    }

    sendJson(res, 200, {
      ok: true,
      scope,
      cwd,
      ...(saved.previous !== undefined ? { previous: saved.previous } : {}),
    });
  } catch (err) {
    if (err instanceof PromptConfigError) {
      sendOpenApiError(res, 400, 'OPEN_API_BAD_REQUEST', `关联映射校验失败：${err.message}`);
      return;
    }
    process.stderr.write(`[open-api] context mapping 失败：${(err as Error).message}\n`);
    sendOpenApiError(res, 500, 'OPEN_API_INTERNAL', '服务内部错误，请查看服务端日志');
  }
}

/** `POST /open/v1/context/scope` —— 显式建库（已存在 → created:false；strict 模式由 ensureScopeDir 拒绝） */
export async function handleOpenApiContextScope(input: RouteInput): Promise<void> {
  const { req, res, ctx, principal } = input;
  const body = await readJsonBodyOrFail(req, res);
  if (!body) return;

  const scope = typeof body.scope === 'string' ? body.scope.trim() : '';
  if (!scope) {
    sendOpenApiError(res, 400, 'OPEN_API_BAD_REQUEST', '请求体缺少非空 scope');
    return;
  }
  try {
    validateScope(scope);
  } catch {
    sendOpenApiError(res, 400, 'OPEN_API_BAD_REQUEST', 'scope 不合法：仅允许字母、数字、连字符(-)、下划线(_)');
    return;
  }
  if (!requireScopeAuthorized({
    res,
    config: ctx.config,
    principal,
    scope,
    via: 'context-scope',
    action: 'write',
    view: {
      message: '视图不支持建库：请改用成员库名，如 scope=<库名>',
      hint: '用 ki_scope_list 或 ping 的 scopes 取成员库名',
    },
  })) return;

  if (scopeDirExists(scope)) {
    sendJson(res, 200, { ok: true, scope, created: false });
    return;
  }

  try {
    ensureScopeDir(scope);
  } catch (err) {
    const message = (err as Error).message;
    // strict 模式未注册 / 模板缺失都属于可解释的 400（提示在 message 里）
    if (/未在 ki 配置中注册/.test(message)) {
      sendOpenApiError(res, 400, 'OPEN_API_BAD_REQUEST', `scope "${scope}" 未在 ki 配置中注册（scopeMode=strict）`, {
        hint: `在 config.yaml 的 scopes 中添加 "${scope}" 后重试`,
      });
      return;
    }
    if (/模板文件缺失/.test(message)) {
      sendOpenApiError(res, 500, 'OPEN_API_INTERNAL', 'scope 初始化失败：模板文件缺失，请查看服务端日志');
      return;
    }
    process.stderr.write(`[open-api] context scope 创建失败：${message}\n`);
    sendOpenApiError(res, 500, 'OPEN_API_INTERNAL', '服务内部错误，请查看服务端日志');
    return;
  }

  sendJson(res, 200, { ok: true, scope, created: true });
}

// Do not negotiate on ambiguous mappings, even if the second scope is invisible.
function sessionActor(input: RouteInput, scope: string, cwd: string): Actor | undefined {
  const { principal: p, ctx } = input;
  try {
    validateScope(scope);
    if (!ctx.uploadApi || !ctx.downloadApi || !p.tokenId || p.readOnly ||
        !byScopeAuth(scope, p.scopes) || !path.isAbsolute(cwd) ||
        isScopeReadonly(loadConfig(), scope) || isViewName(ctx.config, scope)) return;
    assertDaemonIdentityCurrent(ctx.config);
    const byScope = resolveSharedTargetDirs(readPromptConfig(ctx.config).config)?.byScope ?? {};
    if (matchCwdToScope({ cwd, byScope, authScopes: null }).scope !== scope) return;
    const a = { scope, cwd, tokenId: p.tokenId };
    if (permission(snapshot(scope), a)) return a;
  } catch { /* Keep the original startup bundle on unavailable session storage. */ }
}

function respondSessionError(res: http.ServerResponse, err: unknown): void {
  const code = sessionMemoryErrorCode(err);
  if (code === 'SESSION_DENIED' || code === 'SESSION_NOT_AUTHORIZED') {
    return sendOpenApiError(res, 403, 'OPEN_API_SCOPE_FORBIDDEN', '会话授权已变化');
  }
  process.stderr.write(`[open-api] session 处理失败：${code}\n`);
  const status = sessionMemoryHttpStatus(code);
  if (status === 400) return sendOpenApiError(res, 400, 'OPEN_API_BAD_REQUEST', '会话事件无效或授权状态不合法');
  if (status === 404) return sendOpenApiError(res, 404, 'OPEN_API_SCOPE_NOT_FOUND', '会话所属知识库不存在');
  if (status === 409) {
    return sendOpenApiError(res, 409, 'OPEN_API_STORAGE_FAILED', '会话处理冲突，请稍后重试', {
      hint: '等当前任务结束后重试',
    });
  }
  if (status === 403) return sendOpenApiError(res, 403, 'OPEN_API_SCOPE_FORBIDDEN', '会话授权已变化');
  sendOpenApiError(res, 500, 'OPEN_API_INTERNAL', '会话处理未完成，请检查授权或稍后重试');
}

export async function handleSession(input: RouteInput): Promise<void> {
  const { req, res, url, ctx } = input;
  const raw = await readJsonBodyOrFail(req, res);
  if (!raw) return;
  const parsed = request.safeParse(raw);
  if (!parsed.success || (parsed.data.event === 'UserPromptSubmit') !== url.pathname.endsWith('/turn')) {
    return sendOpenApiError(res, 400, 'OPEN_API_BAD_REQUEST', '会话事件格式或端点不符');
  }
  const { scope, cwd } = parsed.data;
  const a = sessionActor(input, scope, cwd);
  if (!a) return sendOpenApiError(res, 403, 'OPEN_API_SCOPE_FORBIDDEN', '请核对会话授权和工作目录映射');
  const check = () => {
    const auth = resolveOpenApiPrincipal(req, ctx);
    return auth.ok && auth.principal.tokenId === a.tokenId &&
      !!sessionActor({ ...input, principal: auth.principal }, scope, cwd);
  };
  try {
    const { response, background } = await receive({ ...a, host: parsed.data.host }, parsed.data, { check });
    if (!check()) return sendOpenApiError(res, 403, 'OPEN_API_SCOPE_FORBIDDEN', '会话授权已变化');
    sendJson(res, 200, response);
    if (background) setImmediate(() => { void background().catch(() => {}); });
  } catch (err) {
    respondSessionError(res, err);
  }
}

/** v2 投递：封存 / 释放领取凭据（领取本身由 `session/observe|turn` 的响应返回） */
export async function handleSessionDelivery(input: RouteInput): Promise<void> {
  const { req, res, ctx } = input;
  const raw = await readJsonBodyOrFail(req, res);
  if (!raw) return;
  const parsed = deliveryRequest.safeParse(raw);
  if (!parsed.success) {
    return sendOpenApiError(res, 400, 'OPEN_API_BAD_REQUEST', '会话投递凭据格式不符');
  }
  const { scope, cwd } = parsed.data;
  const a = sessionActor(input, scope, cwd);
  if (!a) return sendOpenApiError(res, 403, 'OPEN_API_SCOPE_FORBIDDEN', '请核对会话授权和工作目录映射');
  const check = () => {
    const auth = resolveOpenApiPrincipal(req, ctx);
    return auth.ok && auth.principal.tokenId === a.tokenId &&
      !!sessionActor({ ...input, principal: auth.principal }, scope, cwd);
  };
  try {
    const response = await receiveDelivery({ ...a, host: parsed.data.host }, parsed.data, { check });
    if (!check()) return sendOpenApiError(res, 403, 'OPEN_API_SCOPE_FORBIDDEN', '会话授权已变化');
    sendJson(res, 200, response);
  } catch (err) {
    respondSessionError(res, err);
  }
}
