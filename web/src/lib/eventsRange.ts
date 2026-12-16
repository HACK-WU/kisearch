/**
 * eventsRange.ts —— 事件页「展示范围」派生（纯函数）
 *
 * 三层 scope 语义分离：
 *   · 顶栏 scope          —— 全局选择（跟随模式下用它；可能是命名视图）
 *   · 页内展示范围 range  —— follow / all / custom（持久化到本机，刷新 / 重进保留）
 *   · 派生请求目标 target —— 单库（string）或显式多库（string[]）
 *
 * 规则（2026-12-15 确认）：
 *   · follow：原样跟随顶栏（命名视图沿用现有平铺聚合，不分组）；
 *   · all / custom：只选具体库；顶栏为具体库且在所选集合内 → 强制排首位；
 *     顶栏是视图时不插视图组（全部/多选按具体库集合分组）；
 *   · custom 与可访问库取交集，全失效时退回跟随。
 */

/** 页内展示范围的本机持久化键（刷新 / 重进保留上次选择） */
export const EVENTS_RANGE_STORAGE_KEY = 'ki-web:events:scope-range';

export interface RangeKeyValueStore {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

function defaultStore(): RangeKeyValueStore | null {
  try {
    if (typeof localStorage === 'undefined') return null;
    return localStorage;
  } catch {
    return null;
  }
}

function normalizeEventsRange(raw: unknown): EventsScopeRange | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  if (obj.mode === 'follow') return { mode: 'follow' };
  if (obj.mode === 'all') return { mode: 'all' };
  if (obj.mode === 'custom' && Array.isArray(obj.scopes)) {
    const scopes = [...new Set(
      obj.scopes
        .filter((s): s is string => typeof s === 'string')
        .map((s) => s.trim())
        .filter(Boolean),
    )];
    if (scopes.length === 0) return null;
    return { mode: 'custom', scopes };
  }
  return null;
}

/** 读取上次选择的范围；无记录 / 脏数据 / 存储不可用一律返回 null（由调用方回落 follow） */
export function readEventsRange(store: RangeKeyValueStore | null = defaultStore()): EventsScopeRange | null {
  if (!store) return null;
  try {
    const raw = store.getItem(EVENTS_RANGE_STORAGE_KEY);
    if (!raw) return null;
    return normalizeEventsRange(JSON.parse(raw));
  } catch {
    return null;
  }
}

/** 持久化范围选择；写失败（隐私模式 / 配额）不影响本次浏览 */
export function writeEventsRange(
  range: EventsScopeRange,
  store: RangeKeyValueStore | null = defaultStore(),
): void {
  if (!store) return;
  try {
    store.setItem(EVENTS_RANGE_STORAGE_KEY, JSON.stringify(range));
  } catch {
    /* 记不住不影响本次浏览 */
  }
}

export type EventsScopeRange =
  | { mode: 'follow' }
  | { mode: 'all' }
  | { mode: 'custom'; scopes: string[] };

export type EventsRangeTarget =
  | { kind: 'single'; scope: string; grouped: false }
  | { kind: 'multi'; scopes: string[]; grouped: true };

export interface DeriveEventsRangeInput {
  range: EventsScopeRange;
  topScope: string;
  topIsView: boolean;
  /** 可访问的具体库名（来自 ki_scope_list；不含视图） */
  concreteScopes: readonly string[];
}

export function deriveEventsRangeTarget(input: DeriveEventsRangeInput): EventsRangeTarget {
  const { range, topScope, topIsView, concreteScopes } = input;
  if (range.mode === 'follow') return { kind: 'single', scope: topScope, grouped: false };

  let picked: string[];
  if (range.mode === 'all') {
    picked = [...concreteScopes];
    if (picked.length === 0) return { kind: 'single', scope: topScope, grouped: false };
  } else {
    if (concreteScopes.length === 0) {
      picked = [...range.scopes];
    } else {
      const available = new Set(concreteScopes);
      picked = range.scopes.filter((s) => available.has(s));
    }
    if (picked.length === 0) return { kind: 'single', scope: topScope, grouped: false };
  }

  if (!topIsView && picked.includes(topScope)) {
    picked = [topScope, ...picked.filter((s) => s !== topScope)];
  }
  if (picked.length === 1) return { kind: 'single', scope: picked[0], grouped: false };
  return { kind: 'multi', scopes: picked, grouped: true };
}

/** 某请求目标在本机存储里的稳定 key（用于 effect 依赖 / 内存态重置） */
export function eventsRangeKey(target: EventsRangeTarget): string {
  return target.kind === 'single' ? target.scope : `multi:${target.scopes.join(',')}`;
}

/** 页头范围徽标文案 */
export function eventsRangeBadge(
  range: EventsScopeRange,
  target: EventsRangeTarget,
  topScope: string,
  concreteCount: number,
): { text: string; title: string } {
  if (range.mode === 'follow') {
    return { text: topScope, title: `展示范围：跟随顶栏（${topScope}）` };
  }
  if (range.mode === 'all') {
    const n = target.kind === 'multi' ? target.scopes.length : Math.max(concreteCount, 1);
    return {
      text: `全部 ${n} 个库`,
      title: target.kind === 'multi' ? `展示范围：${target.scopes.join('、')}` : `展示范围：${target.scope}`,
    };
  }
  if (target.kind === 'multi') {
    return { text: `${target.scopes.length} 个库`, title: `展示范围：${target.scopes.join('、')}` };
  }
  return { text: target.scope, title: `展示范围：${target.scope}` };
}
