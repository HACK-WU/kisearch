/**
 * scope-list-page.ts —— `ki_scope_list` 的热度排序与分页（纯函数，无 IO）。
 *
 * 为什么单独成模块：MCP 工具（`mcp-tools/scope-list.ts`）与应用内对话工具
 * （`chat/mcp-tool-registry.ts`）是**同一个工具名**的两条执行路径。分页口径若各写一份，
 * 同一个 `ki_scope_list` 会给模型两套「前 10」，早晚漂移成两套事实。
 *
 * 三条口径与既有实现对齐（不要另立标准）：
 *
 * 1. **默认值对齐前端**：窗口 7 天、热度降序（`web/src/lib/scopeUsageTable.ts` 的
 *    `DEFAULTS` / `HEAT_RANK`）。前后端构建链不同无法共享代码，故此处保序复制
 *    `HEAT_ORDER`，改动时两处一起改。
 * 2. **分页形状沿用 `ki_event_list`**：`limit` + `offset` + `total` / `hasMore`
 *    （`mcp-tools/event-list.ts`），但默认页大小取 **10** 而非它的 20 —— scope 目录
 *    是"先看最活跃的几个"，10 条已够定位，翻页成本由 `nextOffset` 兜住。
 *    唯一哨兵值是 `limit=0` 表示**全量** —— Web 页面需要全量（切 7/30/90 天窗口靠本地，
 *    不重新请求），没有这个哨兵值它拿不到。
 * 3. **默认瘦身、按需展开**：`verbose` 缺省 false ⇒ 不下发 `usage` 三档（顶层
 *    `heat` / `read` / `write` / `coveredDays` 已覆盖当前窗口）；`views` 缺省
 *    `summary` ⇒ 去掉 `memberMeta` 与审计字段。两者都是 ~10KB / ~7KB 的大头，而真正
 *    需要完整形态的只有 Web 页面（本地切 7/30/90 天窗口、视图成员只读态）—— 它显式传
 *    `verbose: true` + `views: "full"`。**默认值不能反过来**：MCP 的每次调用都在烧
 *    模型上下文，Web 只在浏览器里付带宽。
 */
import type { ScopeEntry, ViewInfo } from '../scope.js';
import type { ScopeHeat, ScopeUsage } from './scope-heat.js';

/** 与 `SCOPE_USAGE_WINDOWS` 一致的三档窗口（改档位需同步 `scope-heat.ts` 的加载期断言） */
export type ScopeWindowDays = 7 | 30 | 90;

/** 排序主键：heat=热度（默认）/ name=名字（翻页稳定）/ docs=文档数 */
export type ScopeSortKey = 'heat' | 'name' | 'docs';

export const SCOPE_PAGE_DEFAULT_LIMIT = 10;
export const SCOPE_PAGE_MAX_LIMIT = 100;

/**
 * 冷热档位权重（降序时热在前）。
 *
 * ★ 与 `web/src/lib/scopeUsageTable.ts::HEAT_RANK` 同源：前端是 3/2/1/0，这里用数组下标
 *   保序即可（数值本身无意义，只要求同序）。`usage === null`（未统计）**不在此表内**，
 *   单独排最后 —— 把它当 `unused` 会把「没在统计」说成「没人用」。
 */
const HEAT_ORDER: readonly ScopeHeat[] = ['hot', 'warm', 'cold', 'unused'];

/** 行视图：在原 `ScopeEntry` 上补该窗口的冷热与用量（顶层，免调用方扒 `usage.dN.heat`） */
export interface ScopePageEntry extends Omit<ScopeEntry, 'usage'> {
  /**
   * 三档原始统计（`d7/d30/d90`）。
   *
   * ★ **默认不下发**（`verbose: false`）：顶层 `heat` / `read` / `write` / `coveredDays`
   *   已经覆盖"当前窗口要看的东西"，三档只为「本地切窗口不重新请求」服务 —— 那是
   *   **Web 页面**的需求，它显式传 `verbose: true`。MCP 侧默认省掉这 ~10KB/页。
   */
  usage?: ScopeUsage | null;
  /** 所选窗口的热档；`null` = 统计不可用（**不等于** `'unused'`） */
  heat: ScopeHeat | null;
  /** 所选窗口内检索次数；`null` = 统计不可用 */
  read: number | null;
  /** 所选窗口内写入次数；`null` = 统计不可用 */
  write: number | null;
  /** 所选窗口内最近一次调用（毫秒，0 = 窗口内无调用）；`null` = 统计不可用 */
  lastUsedAt: number | null;
  /** 窗口实际覆盖天数（统计未满窗口时小于窗口天数）；`null` = 统计不可用 */
  coveredDays: number | null;
  /**
   * 该 scope 未收口事件数（总览表「未收口」列）。
   *
   * 只在调用方显式请求 `events:true` 时由工具层补上：
   *   `number` = 已确认的数量；`null` = 读不到（渲染 `—`，不得当 0）；缺省 = 本次未请求。
   */
  openEvents?: number | null;
}

/** 内部行：排序与 `statsUnavailable` 判定都需要 `usage`，与对外类型分开 */
type ScopeRow = ScopePageEntry & { usage: ScopeUsage | null };

export interface ScopePageOptions {
  /** 每页条数：缺省 10，上限 100，**0 = 全量**（供 Web 页面取全量） */
  limit?: number;
  /** 偏移量，缺省 0 */
  offset?: number;
  /** 热度统计窗口，缺省 7 天 */
  window?: ScopeWindowDays;
  /** 排序主键，缺省 heat */
  sort?: ScopeSortKey;
  /** 是否随行下发 `usage` 三档，缺省 false（Web 本地切窗口时传 true） */
  verbose?: boolean;
}

/** 视图块的详细程度：summary=只回视图名与成员（缺省）/ full=完整 `ViewInfo` / none=不带 */
export type ViewsMode = 'summary' | 'full' | 'none';

/** summary 形态的视图条目（去掉 `memberMeta` 与审计字段） */
export interface ViewSummary {
  view: string;
  members: string[];
  availableCount: number;
  missing: string[];
}

export interface ScopePageResult {
  scopes: ScopePageEntry[];
  /** 排序前的可见总数（RBAC 过滤之后、分页之前） */
  total: number;
  /** 本页条数 */
  returned: number;
  hasMore: boolean;
  /** 下一页偏移量；无下一页为 `null` */
  nextOffset: number | null;
  window: ScopeWindowDays;
  sort: ScopeSortKey;
  /**
   * 统计整体不可用（所有行 `usage === null`）。
   *
   * ★ 此时排序退化为「文档数降序 → 名字升序」，**不是**按热度 —— 调用方应当告诉模型
   *   "这批不是按热度排的"，否则"前 10"会被当成热榜。
   */
  statsUnavailable: boolean;
  /**
   * 统计起始日期（`YYYY-MM-DD`）与最近一次落盘时间（ISO）。
   *
   * ★ 必须在默认态也下发：`usage` 三档默认被剥掉后，调用方只剩 `coveredDays`，
   *   无法判断「d90 只有 30 天覆盖」是统计才跑了 30 天，还是数据陈旧。
   *   缺省 = 统计不可用（与 `statsUnavailable` 同步）。
   */
  statsSince?: string;
  statsUpdatedAt?: string;
  /** `offset >= total`：返回空页，由调用方给出提示而不是静默空数组 */
  offsetOutOfRange: boolean;
}

function windowKey(days: ScopeWindowDays): 'd7' | 'd30' | 'd90' {
  return `d${days}` as 'd7' | 'd30' | 'd90';
}

/** 规范化 limit：缺省 10 / 负数视为缺省 / 0 = 全量 / 超上限截到 100 */
export function normalizeLimit(limit: number | undefined): number {
  if (limit === undefined || !Number.isFinite(limit) || limit < 0) return SCOPE_PAGE_DEFAULT_LIMIT;
  const int = Math.floor(limit);
  if (int === 0) return 0;
  return Math.min(SCOPE_PAGE_MAX_LIMIT, Math.max(1, int));
}

function windowOf(usage: ScopeUsage | null, days: ScopeWindowDays) {
  return usage ? usage[windowKey(days)] : null;
}

/** 把一条 scope 摊平成「该窗口」的视图（热档提到顶层） */
function toPageEntry(entry: ScopeEntry, days: ScopeWindowDays): ScopeRow {
  const win = windowOf(entry.usage, days);
  return {
    ...entry,
    heat: win ? win.heat : null,
    read: win ? win.read : null,
    write: win ? win.write : null,
    lastUsedAt: win ? win.lastUsedAt : null,
    coveredDays: win ? win.coveredDays : null,
  };
}

/** 默认形态：剥掉三档原始统计（顶层窗口字段已够用），保留其余全部字段 */
function withoutUsage(row: ScopeRow): ScopePageEntry {
  const { usage, ...rest } = row;
  return rest;
}

/**
 * 视图块瘦身：summary 去掉每个成员的 `memberMeta`（那是 6.9KB 里的大头）与审计字段。
 *
 * @returns `undefined` = 不带该字段（与「读不到视图定义」同形，调用方按无视图降级）
 */
export function projectViews(
  views: ViewInfo[] | undefined,
  mode: ViewsMode,
): ViewInfo[] | ViewSummary[] | undefined {
  if (views === undefined || mode === 'none') return undefined;
  if (mode === 'full') return views;
  return views.map((v) => ({
    view: v.view,
    members: v.members,
    availableCount: v.availableCount,
    missing: v.missing,
  }));
}

/** 热度排序的主键：未统计（-1）永远排在 `unused`（0）之后、`cold`（1）之前 */
function heatRankOf(entry: ScopePageEntry): number {
  if (!entry.heat) return -1;
  const idx = HEAT_ORDER.indexOf(entry.heat);
  return idx < 0 ? -1 : HEAT_ORDER.length - idx;
}

/** 窗口内调用总量（热度相同时的第二主键） */
function popularityOf(entry: ScopePageEntry): number {
  if (entry.read === null && entry.write === null) return -1;
  return (entry.read ?? 0) + (entry.write ?? 0);
}

/** 名字比较用码点序（与 `[...all].sort()` 的既有口径一致，不引入 locale 差异） */
function byName(a: ScopePageEntry, b: ScopePageEntry): number {
  return a.scope < b.scope ? -1 : a.scope > b.scope ? 1 : 0;
}

function comparator(sort: ScopeSortKey): (a: ScopePageEntry, b: ScopePageEntry) => number {
  if (sort === 'name') return byName;
  if (sort === 'docs') {
    return (a, b) => (b.wikiCount - a.wikiCount) || byName(a, b);
  }
  // heat：档降序 → 窗口调用量降序 → 文档数降序 → 名字升序
  return (a, b) =>
    (heatRankOf(b) - heatRankOf(a))
    || (popularityOf(b) - popularityOf(a))
    || (b.wikiCount - a.wikiCount)
    || byName(a, b);
}

/**
 * 排序 + 分页 + 顶层冷热装饰。
 *
 * @param scopes 已按调用方授权过滤后的 scope 全集（**必须先鉴权再分页**，
 *   否则受限 Token 会拿到"空页但 total 很大"，反过来又是越权空洞）
 */
export function pageScopes(
  scopes: readonly ScopeEntry[],
  opts: ScopePageOptions = {},
): ScopePageResult {
  const days = opts.window ?? 7;
  const sort = opts.sort ?? 'heat';
  const limit = normalizeLimit(opts.limit);
  const offset = Math.max(0, Math.floor(opts.offset ?? 0));

  const rows = scopes.map((entry) => toPageEntry(entry, days));
  rows.sort(comparator(sort));

  const total = rows.length;
  const statsUnavailable = total > 0 && rows.every((row) => row.usage === null);
  // 统计元信息是全局一份（同一统计文件），取第一条有统计的行即可
  const statsMeta = rows.find((row) => row.usage !== null)?.usage ?? null;
  const statsFields = statsMeta
    ? { statsSince: statsMeta.since, statsUpdatedAt: statsMeta.updatedAt }
    : {};
  // 空列表不叫"越界"（那是「一个 scope 都没有」，不是"翻过了"）：不给 hint 噪音
  const offsetOutOfRange = total > 0 && offset >= total;

  if (offsetOutOfRange) {
    return {
      scopes: [],
      total,
      returned: 0,
      hasMore: false,
      nextOffset: null,
      window: days,
      sort,
      statsUnavailable,
      ...statsFields,
      offsetOutOfRange: true,
    };
  }

  // limit = 0 是全量哨兵（Web 页面用）：不切片
  const end = limit === 0 ? total : Math.min(total, offset + limit);
  const verbose = opts.verbose === true;
  const page = rows
    .slice(offset, end)
    .map((row) => (verbose ? row : withoutUsage(row)));

  return {
    scopes: page,
    total,
    returned: page.length,
    hasMore: end < total,
    nextOffset: end < total ? end : null,
    window: days,
    sort,
    statsUnavailable,
    ...statsFields,
    offsetOutOfRange: false,
  };
}
