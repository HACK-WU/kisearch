/**
 * scopeSwitchLock —— 「AI 对话生成中禁止切换 scope」的集中守卫（REQ-20261130-001）
 *
 * 为什么独立于 scopeContext：守卫要同时被写入口（scopeContext.setScope）、
 * 锁的注册方（AppShell，订阅 chatStore.streaming.active）与提示宿主使用；
 * 独立成纯模块可避免 React 循环依赖，也能脱离浏览器做运行时验证。
 *
 * 语义：只拦「写 scope」；读 scope 的页面完全不受影响。锁释放幂等。
 */

/** 锁定原因：选择器的 title/aria 与拦截 toast 共用一份，避免两处文案漂移 */
export const SCOPE_SWITCH_LOCKED_REASON = 'AI 回答生成中，完成后可切换';

let lockedReason: string | null = null;
let lastNotifiedAt = 0;
const blockedListeners = new Set<(reason: string) => void>();
/** 拦截提示的最小间隔：浏览页深链会随 5s 轮询重复尝试，不节流会反复弹 toast */
const NOTIFY_INTERVAL_MS = 3000;

/** 设置 / 释放锁（传 null 释放）。重复设置同一原因是幂等的。 */
export function setScopeSwitchLock(reason: string | null): void {
  // 锁状态变化时重置节流窗口：新一轮生成的首个拦截必须能提示
  if (reason !== lockedReason) lastNotifiedAt = 0;
  lockedReason = reason;
}

/** 当前锁原因（null = 未锁），供测试与调试读取。 */
export function getScopeSwitchLock(): string | null {
  return lockedReason;
}

/**
 * 写 scope 之前调用：未锁返回 true；锁定则通知监听者（toast 宿主）并返回 false。
 * 同一锁状态下的重复尝试 3s 内只提示一次（防深链轮询刷屏）。
 * ★ 通知放在这里而不是 setScope 里，让「被拦截」只有一个出口 ——
 *   将来新增写入口也不会漏掉提示。
 */
export function canSwitchScope(): boolean {
  if (lockedReason === null) return true;
  const now = Date.now();
  if (now - lastNotifiedAt >= NOTIFY_INTERVAL_MS) {
    lastNotifiedAt = now;
    for (const listener of blockedListeners) listener(lockedReason);
  }
  return false;
}

/** 订阅「切换被拦截」事件；返回取消订阅函数。 */
export function subscribeScopeSwitchBlocked(listener: (reason: string) => void): () => void {
  blockedListeners.add(listener);
  return () => {
    blockedListeners.delete(listener);
  };
}
