/**
 * authEvents.ts —— 统一 401 通知（REQ-20261103-001 · S-04）
 *
 * API / MCP / chat SSE 任一通道发现会话失效时派发同一事件；
 * AuthProvider 只监听一次，避免"多通道同时 401 → 多次跳登录"。
 */

export const AUTH_UNAUTHORIZED_EVENT = 'ki:unauthorized';

/**
 * 主动登出事件（2026-12-09）。
 *
 * 与 401 的区别：401 是「会话意外失效」，登出是「用户主动退出」—— 两者都只换 state、
 * **不刷新页面**，故全局提示队列需各自监听并清空（否则上一个账号的常驻错误提示
 * 会继续显示给下一个登录者，见 `components/Toast.tsx` 的监听 effect）。
 */
export const AUTH_SIGNED_OUT_EVENT = 'ki:signed-out';

export type UnauthorizedSource = 'api' | 'mcp' | 'chat' | 'auth-api';

export function notifyUnauthorized(source: UnauthorizedSource): void {
  if (typeof window === 'undefined') return;
  window.dispatchEvent(new CustomEvent(AUTH_UNAUTHORIZED_EVENT, { detail: { source } }));
}

/** 登出完成后派发；订阅方据此清空跨账号残留的会话级状态（如提示队列） */
export function notifySignedOut(): void {
  if (typeof window === 'undefined') return;
  window.dispatchEvent(new CustomEvent(AUTH_SIGNED_OUT_EVENT));
}
