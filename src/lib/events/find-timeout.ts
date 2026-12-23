/**
 * find-timeout.ts —— 「AI 查找」硬超时的统一计算（REQ-20261222-003 · S-01）
 *
 * 事件「AI 查找」（手动 / 自动）与 `ki_recall` 共用同一份配置域 `find.timeoutMs`
 * （页面「AI 设置 → AI 查找 → 单次运行超时」，默认 60s、可填 10~300s），
 * 并与部署级上限 `config.recall.hardTimeoutMs`（默认 300s）取 `min`。
 *
 * 2026-12-22（REQ-20261222-003）：此前事件查找读的是硬编码常量 45s、从不读
 * `find.timeoutMs`，页面设置形同虚设（用户判定为 Bug）。这里收敛唯一计算入口，
 * 避免事件查找与 `ki_recall` 各写一份 `min` 漂移。
 */

import type { FindConfig } from '../chat/prompt-config.js';
import { FIND_DEFAULT_TIMEOUT_MS } from '../chat/prompt-config.js';
import type { RecallRuntimeConfig } from '../recall/limits.js';
import { DEFAULT_RECALL_CONFIG } from '../recall/limits.js';

/**
 * `ki_event_create` 工具超时在查找超时之上的固定宽限（毫秒）。
 *
 * 覆盖查找自身的并发排队上限（`FIND_QUEUE_WAIT_MS = 20s`）与创建耗时；
 * 只加在 `ki_event_create` 的工具超时上，不改 AI 查找自身超时。
 */
export const FIND_WAIT_GRACE_MS = 20_000;

/**
 * 生效查找超时 = `min(find.timeoutMs, 部署级 cap)`。
 *
 * 非法 / 缺省值兜底：`timeoutMs` 非有限正数 → `FIND_DEFAULT_TIMEOUT_MS`（60s）；
 * `cap` 非有限正数 → `DEFAULT_RECALL_CONFIG.hardTimeoutMs`（300s）。
 * 保存路径已对越界值 fail-loud，这里只做运行期兜底，不抛错。
 */
export function resolveFindHardTimeoutMs(
  findCfg: Pick<FindConfig, 'timeoutMs'> | undefined,
  cap: Pick<RecallRuntimeConfig, 'hardTimeoutMs'>,
): number {
  const userMs = typeof findCfg?.timeoutMs === 'number' && Number.isFinite(findCfg.timeoutMs) && findCfg.timeoutMs > 0
    ? findCfg.timeoutMs
    : FIND_DEFAULT_TIMEOUT_MS;
  const capMs = typeof cap.hardTimeoutMs === 'number' && Number.isFinite(cap.hardTimeoutMs) && cap.hardTimeoutMs > 0
    ? cap.hardTimeoutMs
    : DEFAULT_RECALL_CONFIG.hardTimeoutMs;
  return Math.min(userMs, capMs);
}

/** `ki_event_create` 工具超时 = 生效查找超时 + `FIND_WAIT_GRACE_MS`（默认 60s + 20s = 80s）。 */
export function resolveEventCreateTimeoutMs(
  findCfg: Pick<FindConfig, 'timeoutMs'> | undefined,
  cap: Pick<RecallRuntimeConfig, 'hardTimeoutMs'>,
): number {
  return resolveFindHardTimeoutMs(findCfg, cap) + FIND_WAIT_GRACE_MS;
}
