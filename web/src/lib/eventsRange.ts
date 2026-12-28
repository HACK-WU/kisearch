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

/** 顶栏命名视图的可访问成员：只取具体库清单里的成员（不可访问 / 缺失不参与对账；重复名去重） */
export function accessibleViewMembers(
  viewMembers: readonly string[] | null | undefined,
  accessibleScopes: readonly string[],
): string[] {
  if (!Array.isArray(viewMembers) || viewMembers.length === 0) return [];
  const accessible = new Set(accessibleScopes);
  return [...new Set(viewMembers.filter((m) => accessible.has(m)))];
}

/**
 * 视图成员行的内容未读基线（B-1 独立审查补，2026-12-18）。
 *
 * 取 `max(视图 floor, 成员库自己的 floor)`：
 *   · 只在视图下用过的用户，成员库 floor 通常为 0；若只看成员 floor，
 *     `isContentUnread(updatedAt, 0)` 恒 false → 视图键未读数被误写成 0、红点误灭；
 *   · 中途切单库看过该库时，成员 floor 更大，取较大值保留这份已读确认。
 */
export function viewRowFloor(viewFloor: number | null | undefined, memberFloor: number | null | undefined): number {
  const a = typeof viewFloor === 'number' && Number.isFinite(viewFloor) && viewFloor > 0 ? viewFloor : 0;
  const b = typeof memberFloor === 'number' && Number.isFinite(memberFloor) && memberFloor > 0 ? memberFloor : 0;
  return Math.max(a, b);
}

/**
 * 多库视图对账的内容未读数（B-1 独立审查补，2026-12-18）：
 * 只数属于 `memberSet` 的行，每行基线 `viewRowFloor(viewFloor, memberFloor)`。
 * 抽成纯函数以便行为级测试锁定（避免成员 floor=0 时未读数被误写成 0）。
 */
export function countViewContentUnread(
  events: ReadonlyArray<{ id: string; scope?: string; updatedAt?: number | null }>,
  memberSet: ReadonlySet<string>,
  viewFloor: number,
  memberFloors: ReadonlyMap<string, number> | null | undefined,
  seenUpdated: Record<string, number>,
  isUnread: (updatedAt: number | null | undefined, floor: number, seen: number | undefined) => boolean,
): number {
  let c = 0;
  for (const e of events) {
    const sc = e.scope ?? '';
    if (!memberSet.has(sc)) continue;
    const base = viewRowFloor(viewFloor, memberFloors?.get(sc));
    if (isUnread(e.updatedAt, base, seenUpdated[e.id])) c += 1;
  }
  return c;
}

export interface ViewReconcilePlan {
  /** 视图聚合 eventsMaxUpdatedAt（与侧栏 `/counts?scope=<视图>` 同源） */
  seenMax: number;
  /** 参与对账的视图成员（被选中的可访问成员） */
  members: string[];
}

export interface ViewCountsLike {
  eventsMaxUpdatedAt?: number;
  truncated?: boolean;
  skipped?: ReadonlyArray<unknown>;
  buckets?: ReadonlyArray<{
    scope?: string;
    error?: string;
    eventsMaxUpdatedAt?: number;
    eventsOpen?: number;
    eventsClosed?: number;
    eventsArchived?: number;
  }> | null;
}

/**
 * 多库 + 顶栏命名视图：判断能否把视图 scope 级缓存按视图自身口径对账（B-1 修复，2026-12-18）。
 *
 * 背景：侧栏红点对顶栏视图读的是视图聚合 `eventsMaxUpdatedAt` 与视图两套键；
 * 多库只加载所选库的事件，若未选中的视图成员还有事件，既算不出其内容未读、
 * 也不能把视图水位推进到聚合 max（会误灭红点）。因此只在以下条件同时成立时对账：
 *   1) 所选集合含至少一个视图可访问成员；
 *   2) 视图 counts 可用（聚合 max 有限且 >0；buckets 覆盖全部可访问成员且无 error；
 *      未被截断——`truncated` / `skipped` 非空时聚合口径本身不完整）；
 *   3) 所有**含事件的**视图成员都被选中（未选成员 buckets 确认 eventsMaxUpdatedAt<=0
 *      且 eventsOpen/eventsClosed/eventsArchived 均为 0）。
 * 不满足返回 null —— 不改视图键，红点按真实水位如实亮。
 */
export function viewReconcilePlan(
  viewMembers: readonly string[] | null | undefined,
  pickedScopes: readonly string[],
  viewCounts: ViewCountsLike | null | undefined,
  viewTruncated = false,
): ViewReconcilePlan | null {
  if (!Array.isArray(viewMembers) || viewMembers.length === 0) return null;
  const picked = new Set(pickedScopes);
  const selected = viewMembers.filter((m) => picked.has(m));
  if (selected.length === 0) return null;
  const buckets = viewCounts?.buckets;
  if (!Array.isArray(buckets) || buckets.length === 0) return null;
  if (viewTruncated || viewCounts?.truncated === true) return null;
  if (Array.isArray(viewCounts?.skipped) && viewCounts.skipped.length > 0) return null;
  const viewMax = viewCounts?.eventsMaxUpdatedAt;
  if (typeof viewMax !== 'number' || !Number.isFinite(viewMax) || viewMax <= 0) return null;
  const rowOf = (scope: string) => buckets.find((b) => b?.scope === scope);
  for (const m of viewMembers) {
    const row = rowOf(m);
    if (!row || (typeof row.error === 'string' && row.error !== '')) return null;
    if (picked.has(m)) continue;
    const at = typeof row.eventsMaxUpdatedAt === 'number' && Number.isFinite(row.eventsMaxUpdatedAt)
      ? row.eventsMaxUpdatedAt
      : 0;
    const open = typeof row.eventsOpen === 'number' && Number.isFinite(row.eventsOpen) ? row.eventsOpen : 0;
    const closed = typeof row.eventsClosed === 'number' && Number.isFinite(row.eventsClosed) ? row.eventsClosed : 0;
    // eventsArchived 对「归档不改 updatedAt」的库是冗余项；保留是防御旧 daemon 不下发 eventsMaxUpdatedAt 的情形
    const archived = typeof row.eventsArchived === 'number' && Number.isFinite(row.eventsArchived) ? row.eventsArchived : 0;
    if (at > 0 || open > 0 || closed > 0 || archived > 0) return null;
  }
  return { seenMax: viewMax, members: selected };
}

/**
 * 侧栏「事件」红点 scope 级对账键（B-1 修复，2026-12-17；2026-12-18 补顶栏视图）。
 *
 * 规则：
 *   · 单库 / 视图目标 → 目标 scope 本身（与修复前一致）；
 *   · 多库 + 顶栏是具体库 → 该库在所选集合内时对账它自己，否则 null；
 *   · 多库 + 顶栏是命名视图 → 仅当 `viewReconciled`（`viewReconcilePlan` 成立，即
 *     未选中的视图成员没有任何事件）时返回视图名，否则 null；
 * 返回 null = 本次不对账任何 scope 键（红点按真实水位如实亮）。
 */
export function noticeScopeKeyFor(args: {
  multi: boolean;
  targetScope: string | null;
  pickedScopes: readonly string[];
  topScope: string;
  topIsView: boolean;
  /** 多库+顶栏命名视图时，视图自身 counts 对账是否成立（由 viewReconcilePlan 得出） */
  viewReconciled?: boolean;
}): string | null {
  if (!args.multi) return args.targetScope;
  if (args.topIsView) return args.viewReconciled === true ? args.topScope : null;
  return args.pickedScopes.includes(args.topScope) ? args.topScope : null;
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
