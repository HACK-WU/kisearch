/**
 * sink-run-registry.ts —— AI 沉淀「活动运行」的登记 + 关闭后写入旁路（REQ-20261208-001 · S-04 地基）
 *
 * ═══ 为什么单独一个模块 ═══
 * `event-service` / `members` / `refs-service` 的 `EVENT_CLOSED` 守卫需要知道
 * 「这次写入是否来自一个**正在运行**的沉淀」。如果它们直接 import `sink-service`，
 * 会形成 `sink-service → event-service → members → sink-service` 的环。
 * 这里只放两样东西（活动运行表 + 旁路上下文），谁都能依赖它，不产生环。
 *
 * ═══ 旁路为什么用 AsyncLocalStorage 而不是加参数 ═══
 * 加参数要改 `removeRef` / `unbindMember` 的公开签名（3 个调用方 + 对外语义），
 * 而旁路的生效范围应当**恰好包住沉淀内部的那一次调用** —— 用上下文最贴合：
 *   · 普通调用没有上下文 → 与改造前逐字节相同；
 *   · 沉淀在 `runWithSinkBypass` 里调用 → 守卫看到上下文，且再校验 `runId` 仍活跃。
 * 双条件（actor + 当前 runId）是设计 R5 的硬要求：只认 actor 会让「上一轮遗留的
 * 后台任务」在新一轮里继续改已关闭事件。
 */

import { AsyncLocalStorage } from 'node:async_hooks';

interface SinkBypassScope {
  scope: string;
  eventId: string;
  runId: string;
}

const bypassStore = new AsyncLocalStorage<SinkBypassScope>();

/** 活跃运行：key = `scope\0eventId` → runId（同一事件同时只允许一个） */
const activeRuns = new Map<string, string>();

function keyOf(scope: string, eventId: string): string {
  return `${scope}\u0000${eventId}`;
}

export function registerActiveSinkRun(scope: string, eventId: string, runId: string): void {
  activeRuns.set(keyOf(scope, eventId), runId);
}

export function unregisterActiveSinkRun(scope: string, eventId: string, runId: string): void {
  const key = keyOf(scope, eventId);
  if (activeRuns.get(key) === runId) activeRuns.delete(key);
}

export function isActiveSinkRun(scope: string, eventId: string, runId: string): boolean {
  return activeRuns.get(keyOf(scope, eventId)) === runId;
}

/** 在旁路上下文中执行（仅沉淀内部使用） */
export function runWithSinkBypass<T>(args: SinkBypassScope, fn: () => T): T {
  return bypassStore.run(args, fn);
}

/**
 * 当前调用是否允许突破「已收口不可写」。
 *
 * 两个条件同时成立才放行：① 正处于该事件某次沉淀的旁路上下文；② 该 runId 仍活跃。
 */
export function isSinkBypassActive(scope: string, eventId: string): boolean {
  const current = bypassStore.getStore();
  if (!current) return false;
  if (current.scope !== scope || current.eventId !== eventId) return false;
  return isActiveSinkRun(scope, eventId, current.runId);
}
