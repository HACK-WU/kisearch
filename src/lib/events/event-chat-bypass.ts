/**
 * event-chat-bypass.ts —— 对话事件轮次的「已收口可写」窄旁路（REQ-20261217-003 · S-03）
 *
 * ═══ 为什么单独一个模块 ═══
 * `members.ts` / `refs-service.ts` / `sync-relation.ts` 的 `EVENT_CLOSED` 守卫需要知道
 * 「这次写入是否来自**本轮对话引用事件**的事件工具调用」。如果它们直接 import
 * `event-tools.ts`（chat 侧），会形成 `chat → events → chat` 的环；这里只放两样东西
 * （旁路上下文 + runId 活跃表），谁都能依赖它。
 *
 * ═══ 与 `sink-run-registry.ts` 的关系 ═══
 * 同构、零耦合：沉淀旁路（`isSinkBypassActive`）是另一套语义，本模块不登记 sink 活跃 run，
 * 也不被沉淀删除流程看到。两者在守卫处并列判断。
 *
 * ═══ 三条件（缺一不可）═══
 *   ① 当前在 `runWithChatEventBypass` 的 ALS 上下文内；
 *   ② 当前上下文的 scope / eventId 与调用方一致；
 *   ③ 该 runId 仍活跃（由 `tool-loop` 在工具会话开始登记、`finally` 注销）。
 * 普通调用栈没有上下文 → 与改造前逐字节一致（仍抛 `EVENT_CLOSED`）。
 */

import { AsyncLocalStorage } from 'node:async_hooks';

interface ChatEventBypassScope {
  scope: string;
  eventId: string;
  runId: string;
}

const bypassStore = new AsyncLocalStorage<ChatEventBypassScope>();

/**
 * 活跃的工具会话：复合键 `${runId}\0${scope}\0${eventId}` → 占位。
 *
 * ⚠️ 必须是复合键（Q2 修复）：同一轮可引用多个事件，`prepareEventTurn` 为每个事件
 * 用同一个 runId 登记；若以 runId 单键存储，后注册的事件会覆盖前一个 → 前一个收口
 * 事件的旁路失效（仍抛 EVENT_CLOSED）。
 */
const activeRuns = new Set<string>();

function runKeyOf(runId: string, scope: string, eventId: string): string {
  return `${runId}\u0000${scope}\u0000${eventId}`;
}

/** 登记一次对话工具会话的旁路令牌（同一事件轮次内可多次调用工具） */
export function registerChatEventBypassRun(runId: string, scope: string, eventId: string): void {
  activeRuns.add(runKeyOf(runId, scope, eventId));
}

/** 注销（工具循环结束 / 中止 / 异常时都必须调用）—— 清理该 runId 登记的全部事件 */
export function unregisterChatEventBypassRun(runId: string): void {
  const prefix = `${runId}\u0000`;
  for (const key of activeRuns) {
    if (key.startsWith(prefix)) activeRuns.delete(key);
  }
}

/** 该 runId 是否活跃且指向指定事件 */
export function isActiveChatEventBypassRun(runId: string, scope: string, eventId: string): boolean {
  return activeRuns.has(runKeyOf(runId, scope, eventId));
}

/** 在旁路上下文中执行（仅事件工具调用层使用） */
export function runWithChatEventBypass<T>(
  args: { scope: string; eventId: string; runId: string },
  fn: () => T,
): T {
  return bypassStore.run(args, fn);
}

/**
 * 当前调用是否允许突破「已收口不可写」（对话事件轮次专用）。
 *
 * 三条件同时成立才放行：ALS 上下文存在 → scope/eventId 匹配 → runId 仍活跃。
 */
export function isChatEventBypassActive(scope: string, eventId: string): boolean {
  const current = bypassStore.getStore();
  if (!current) return false;
  if (current.scope !== scope || current.eventId !== eventId) return false;
  return isActiveChatEventBypassRun(current.runId, scope, eventId);
}
