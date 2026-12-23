/**
 * `POST /open/v1/events/commit?scope=` —— 外部程序上报事件提交记录（REQ-20261215-005）。
 *
 * 与 `GET /open/v1/events` 同一套 scope / 事件不存在（`available`）语义，但这是**写端点**：
 *   - 归 `uploadApi` 开关与 daemon 漂移守卫管（在 open-api/index.ts 中登记，不在这里）；
 *   - 只接受 Bearer 写 Token；只读 Token / 越权 / 视图名 / 只读库都在进入写服务前拒绝；
 *   - 校验 / 事件级唯一 origin·branch / 同 hash 幂等 / 100 条上限全部复用
 *     `appendCommitRecord`，本文件不重写业务规则；
 *   - 事件不存在返回 404 OPEN_API_EVENT_NOT_FOUND + available（与 GET /open/v1/events 同口径）。
 */

import type http from 'node:http';

import { appendCommitRecord } from '../../events/commits-store.js';
import { readAllEvents } from '../../events/store.js';
import { isGovernanceError } from '../../governance-errors.js';
import { readBody } from '../../http-body.js';
import { assertHttpChannelWritable, isScopeReadonlyError, readonlyUnlockHint } from '../../scope-policy.js';
import { requireScopeAuthorized } from '../scope-guard.js';
import { sendJson, sendOpenApiError, sendScopeOperationBusyError, sendScopeReadonlyError } from '../respond.js';
import { availableEvents } from './events.js';
import type { OpenApiContext } from '../index.js';
import type { OpenApiPrincipal } from '../auth.js';

type RouteInput = {
  req: http.IncomingMessage;
  res: http.ServerResponse;
  url: URL;
  ctx: OpenApiContext;
  principal: OpenApiPrincipal;
};

/** 单条提交记录体量很小；64 KiB 足够容纳 1000 字描述与字段包装，避免任意 JSON 灌入 */
const MAX_BODY_BYTES = 64 * 1024;

function sendGovernanceError(
  res: http.ServerResponse,
  scope: string,
  err: unknown,
): boolean {
  if ((err as { code?: string })?.code === 'SCOPE_OPERATION_BUSY') {
    sendScopeOperationBusyError(res, err);
    return true;
  }
  if (isScopeReadonlyError(err)) {
    const reason = err.reason ?? 'manual';
    sendScopeReadonlyError(
      res,
      reason === 'datasource'
        ? `${scope} 配置了数据源，数据源存在期间为只读，不能上报提交记录；请先移除数据源`
        : `${scope} 是只读库，不能上报提交记录；请先取消其只读标记`,
      readonlyUnlockHint(scope, reason),
    );
    return true;
  }
  if (!isGovernanceError(err)) return false;

  switch (err.code) {
    case 'EVENT_NOT_FOUND': {
      const details = err.details ?? {};
      const payload = Array.isArray(details.available)
        ? details
        : { ...details, available: availableEvents(readAllEvents(scope)) };
      sendOpenApiError(res, 404, 'OPEN_API_EVENT_NOT_FOUND', err.message, payload);
      return true;
    }
    case 'EVENT_RECORD_INVALID':
      sendOpenApiError(res, 400, 'OPEN_API_EVENT_RECORD_INVALID', err.message, {
        governanceCode: err.code,
        hint: '按错误正文修正字段后重试',
      });
      return true;
    case 'EVENT_COMMIT_ORIGIN_MISMATCH':
      sendOpenApiError(res, 409, 'OPEN_API_EVENT_COMMIT_ORIGIN_MISMATCH', err.message, {
        ...(err.details ?? {}),
        hint: '核对事件号与仓库 origin；把 origin 统一为 http(s) 或 SSH 同一种写法后重试',
      });
      return true;
    case 'EVENT_COMMIT_BRANCH_MISMATCH':
      sendOpenApiError(res, 409, 'OPEN_API_EVENT_COMMIT_BRANCH_MISMATCH', err.message, {
        ...(err.details ?? {}),
        hint: '核对事件号与当前分支；切回事件已登记的分支后重试',
      });
      return true;
    case 'EVENT_COMMIT_LIMIT_EXCEEDED':
      sendOpenApiError(res, 400, 'OPEN_API_EVENT_COMMIT_LIMIT_EXCEEDED', err.message, {
        governanceCode: err.code,
        hint: '单事件最多 100 条提交记录；确认是否上报到了正确事件',
      });
      return true;
    default:
      sendOpenApiError(res, 400, 'OPEN_API_BAD_REQUEST', err.message, {
        governanceCode: err.code,
        ...(err.details ?? {}),
      });
      return true;
  }
}

export async function handleOpenApiEventCommit(input: RouteInput): Promise<void> {
  const { req, res, url, ctx, principal } = input;
  const scope = (url.searchParams.get('scope') ?? '').trim() || 'default';

  if (!requireScopeAuthorized({
    res,
    config: ctx.config,
    principal,
    scope,
    via: '事件提交记录',
    action: 'write',
    view: {
      message: '视图不支持提交记录上报：请改用成员库名，如 scope=<库名>',
      hint: '用 ki_scope_list 或 ping 的 scopes 取成员库名',
    },
  })) return;

  // 只读库在收 body 前就拒：与 import 通道同口径（fail-fast，不做无谓读取）
  try {
    assertHttpChannelWritable(scope, 'event-record', ctx.config);
  } catch (err) {
    if (sendGovernanceError(res, scope, err)) return;
    throw err;
  }

  const declared = Number(req.headers['content-length'] ?? '');
  if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) {
    sendOpenApiError(res, 413, 'OPEN_API_PAYLOAD_TOO_LARGE', `请求体 ${declared} 字节超过上限 ${MAX_BODY_BYTES}`);
    return;
  }

  let raw: Buffer;
  try {
    raw = await readBody(req, MAX_BODY_BYTES);
  } catch (err) {
    const e = err as Error & { code?: string; limit?: number };
    if (e?.code === 'BODY_TOO_LARGE') {
      sendOpenApiError(res, 413, 'OPEN_API_PAYLOAD_TOO_LARGE', `请求体超过上限 ${e.limit ?? MAX_BODY_BYTES} 字节`);
      return;
    }
    process.stderr.write(`[open-api] event-commit 读取请求体失败：${e?.message ?? String(err)}\n`);
    sendOpenApiError(res, 400, 'OPEN_API_BAD_REQUEST', '请求体读取失败（连接中断或传输不完整），请重试');
    return;
  }

  if (raw.length === 0) {
    sendOpenApiError(res, 400, 'OPEN_API_BAD_REQUEST', '请求体不能为空：需要 JSON 对象 { event, branch, origin, hash, description?, committedAt? }');
    return;
  }

  let body: Record<string, unknown>;
  try {
    const parsed = JSON.parse(raw.toString('utf-8')) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      sendOpenApiError(res, 400, 'OPEN_API_BAD_REQUEST', '请求体必须是 JSON 对象：{ event, branch, origin, hash, ... }');
      return;
    }
    body = parsed as Record<string, unknown>;
  } catch {
    sendOpenApiError(res, 400, 'OPEN_API_BAD_REQUEST', '请求体不是合法 JSON');
    return;
  }

  const eventRaw = body.event;
  const eventRef = typeof eventRaw === 'string'
    ? eventRaw.trim()
    : (typeof eventRaw === 'number' && Number.isInteger(eventRaw) && eventRaw > 0 ? String(eventRaw) : '');
  if (!eventRef) {
    sendOpenApiError(res, 400, 'OPEN_API_BAD_REQUEST', '请求体缺少非空 event（#N、正整数或 evt_…）');
    return;
  }

  try {
    const result = await appendCommitRecord(scope, eventRef, {
      branch: body.branch as string,
      origin: body.origin as string,
      hash: body.hash as string,
      ...(body.description !== undefined ? { description: body.description as string } : {}),
      ...(body.committedAt !== undefined ? { committedAt: body.committedAt as string | number } : {}),
    });
    sendJson(res, 200, {
      ok: true,
      scope,
      event: `#${result.event.shortId}`,
      commit: result.record,
      duplicate: result.duplicate,
    });
  } catch (err) {
    if (sendGovernanceError(res, scope, err)) return;
    throw err;
  }
}
