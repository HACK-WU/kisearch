/**
 * `/open/v1/*` 的响应工具。
 *
 * 只做「写 JSON + 统一错误形状」这一件事，不放业务。抽出来的理由：
 * 分发器与各 handler 都要发错误，若各写一份 `res.writeHead(..., {'Content-Type': ...})`，
 * 迟早出现某条路径漏 Content-Type 或漏 `ok:false`，而 agent 侧是按 `ok/code` 分支的。
 */

import type http from 'node:http';

import type { OpenApiErrorCode } from './constants.js';

/** 发送 JSON 响应（已结束的响应不再重复写，避免 ERR_STREAM_WRITE_AFTER_END 噪音） */
export function sendJson(res: http.ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  if (res.writableEnded) return;
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    // 程序接口一律不缓存：状态查询（进度/任务终态）必须每次回源
    'Cache-Control': 'no-store',
    ...headers,
  });
  res.end(payload);
}

/**
 * 发送二进制响应（图集 md 的 tar.gz 等）。
 *
 * `Content-Length` 必须显式写：不写会走 chunked，客户端拿不到总大小，也就无法在
 * 下载中途判断「包被截断」。`Cache-Control: no-store` 与 JSON 同口径。
 */
export function sendBinary(
  res: http.ServerResponse,
  status: number,
  body: Buffer,
  contentType: string,
  headers: Record<string, string> = {},
): void {
  if (res.writableEnded) return;
  res.writeHead(status, {
    'Content-Type': contentType,
    'Content-Length': String(body.length),
    'Cache-Control': 'no-store',
    ...headers,
  });
  res.end(body);
}

/**
 * 统一错误响应 `{ ok: false, code, error }` + 可选附加字段。
 *
 * 附加字段（如 `{limit, actual}` / `skippedSample`）直接铺在同层：agent 读文档即可拼出
 * 判断分支，不必解析 error 文案。
 */
export function sendOpenApiError(
  res: http.ServerResponse,
  status: number,
  code: OpenApiErrorCode,
  error: string,
  extra: Record<string, unknown> = {},
  headers: Record<string, string> = {},
): void {
  sendJson(res, status, { ok: false, code, error, ...extra }, headers);
}

/** 写锁忙（与各写入口同口径）：统一 409 + STORAGE_FAILED + 重试 hint，避免各路由复制漂移 */
export function sendScopeOperationBusyError(res: http.ServerResponse, err: unknown): void {
  sendOpenApiError(res, 409, 'OPEN_API_STORAGE_FAILED', (err as Error).message, {
    hint: '等当前任务结束后重试',
  });
}

/** 只读库写拒绝（各路由可自定义文案与 hint，状态码与 code 保持同源） */
export function sendScopeReadonlyError(
  res: http.ServerResponse,
  message: string,
  hint: string,
): void {
  sendOpenApiError(res, 403, 'OPEN_API_SCOPE_READONLY', message, { hint });
}
