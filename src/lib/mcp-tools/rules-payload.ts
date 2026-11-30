/**
 * mcp-tools/rules-payload.ts —— 三个 MCP 工具共用的「规则随响应返回」载荷。
 *
 * 与内部注入的区别：调用方看到的文本用 `audience: 'external'` 渲染
 * （「供你调整检索行为」），system prompt 注入仍用 internal framing。
 */

import type { KiConfig } from '../config.js';
import { buildRulesBlock, loadRulesForScopes } from '../rules/index.js';

/** `ki_search` / `ki_recall` / `ki_ask` 响应里的 `rules` 字段 */
export interface RulesPayload {
  /** 已渲染的规则文本（audience='external'） */
  text: string;
  /** 实际返回条数 */
  count: number;
  /** 因 2000 字上限被截掉的条数 */
  truncated: number;
}

/**
 * 构造响应里的 `rules`；无规则 / scope 为空 / 加载失败时返回 undefined。
 * 纯读、不触发 GC —— GC 由各工具的调用方按只读语义决定。
 */
export function buildRulesPayload(
  config: KiConfig,
  scopes: readonly string[],
): RulesPayload | undefined {
  if (scopes.length === 0) return undefined;
  try {
    const loaded = loadRulesForScopes(config, [...scopes]);
    const text = buildRulesBlock(loaded, { audience: 'external' });
    if (!text) return undefined;
    return { text, count: loaded.total - loaded.truncated, truncated: loaded.truncated };
  } catch {
    return undefined;
  }
}

/**
 * 从 `executeSearch` 的响应里取本次检索的**物理** scope 列表。
 *
 * ⚠️ 单 scope 响应只有 `scope`（没有 `scopes`）—— 只读 `scopes` 会让单库查询
 * 永远拿不到规则（S-02 的既有缺陷，2026-11-30 一并修）。
 */
export function scopesFromSearchResult(result: { scopes?: unknown; scope?: unknown }): string[] {
  if (Array.isArray(result.scopes)) {
    return result.scopes.filter((s): s is string => typeof s === 'string' && s.length > 0);
  }
  return typeof result.scope === 'string' && result.scope.trim().length > 0 ? [result.scope] : [];
}
