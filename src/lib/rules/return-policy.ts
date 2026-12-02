/**
 * rules/return-policy.ts —— MCP 工具「规则随响应返回」的静默兜底（2026-11-30 拍板）。
 *
 * 口径：
 *   · `ki_search` / `ki_recall` / `ki_ask` 的 `include_rules` **默认 false**；
 *   · 同一物理 scope 距上次任一工具**成功调用**超过 10 分钟（或从无记录）→
 *     忽略开关、自动返回一次规则；
 *   · 多 scope 时任一 scope 过期 → 本次返回全部规则；
 *   · 全局规则（`__global__`）**不单独计时**：它随任一 scope 的返回一起带出，
 *     10 分钟窗口与库规则同口径——不为它开特例，否则同一份配置出现两套时效；
 *   · 状态只放进程内存（不落盘）：服务重启后视为「无记录」，首次调用自动返回一次。
 *
 * 约束：
 *   · 本模块**不判权限、不展开视图** —— 调用方传已鉴权的物理 scope；
 *   · 计时在成功调用时刷新（不论本次是否返回了规则），失败不刷新 ——
 *     否则一次失败会把补发窗口一直压住。
 */

/** 静默兜底窗口：距上次成功调用超过该值即自动返回规则 */
export const RULES_RETURN_STALE_MS = 10 * 60 * 1000;

/** scope → 上次任一工具成功调用的时间戳（epoch ms） */
const lastCallAt = new Map<string, number>();

/**
 * 本次是否应随响应返回规则。
 *
 * @param scopes   已鉴权的**物理** scope（空数组 → 永不返回）
 * @param explicit 调用方显式传了 `include_rules=true`
 * @param now      当前时间（毫秒，测试可注入）
 */
export function shouldReturnRules(
  scopes: readonly string[],
  explicit: boolean,
  now: number = Date.now(),
): boolean {
  if (scopes.length === 0) return false;
  if (explicit) return true;
  for (const scope of scopes) {
    const at = lastCallAt.get(scope);
    if (at === undefined || now - at > RULES_RETURN_STALE_MS) return true;
  }
  return false;
}

/** 记录一次**成功调用**：无论本次是否返回规则，10 分钟窗口都从这里重新计时 */
export function markToolsCalled(scopes: readonly string[], now: number = Date.now()): void {
  for (const scope of scopes) lastCallAt.set(scope, now);
}

/** 清空计时（仅测试用） */
export function resetRulesReturnPolicy(): void {
  lastCallAt.clear();
}
