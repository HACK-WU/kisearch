/**
 * `/api/doc/list` 的过滤参数：解析 + 匹配（纯函数，供 handler 与单测共用）。
 *
 * 横切约定（改这里之前先对齐）：
 *  - 时间一律**毫秒**时间戳；`since` 的 `now` 取**服务端**时钟（客户端时钟只用于展示相对时间）。
 *  - 非法 `since` / `sort` → 抛 `BadFilterError`（handler 转 400），**不静默按"不过滤"处理**。
 *  - `tags` 以**重复参数** `?tags=a&tags=b` 为主（tag 名可能含逗号，逗号拆分会产生歧义），
 *    同时兼容旧的逗号串写法；多个 tag 之间是 **OR**。
 *  - 分页口径：`total` / `truncated` 一律是**过滤后**的计数。
 *
 * 视图安全性：本模块**只读 URL**，不读"当前 scope 上下文"——视图请求对每个成员库用同一个
 * URL 各跑一次，这样过滤才能自动逐成员生效。
 */
import { matchDocQuery, normalizeSearchQuery, type SearchableDoc } from './doc-path.js';

/** 时间窗口档位（与前端 `BrowseFilters.since` 一一对应） */
export const SINCE_WINDOWS = {
  '1h': 60 * 60 * 1000,
  '6h': 6 * 60 * 60 * 1000,
  '24h': 24 * 60 * 60 * 1000,
  '7d': 7 * 24 * 60 * 60 * 1000,
} as const;

export type SinceKey = keyof typeof SINCE_WINDOWS;

export type DocSort = 'default' | 'recent';

/** 冷热过滤档位（与 `relation-heat.ts` 的 HeatLevel 对齐） */
export type HeatFilterKey = 'emerging' | 'hot' | 'warm' | 'cold' | 'unused';

export const HEAT_FILTER_KEYS: readonly HeatFilterKey[] = ['emerging', 'hot', 'warm', 'cold', 'unused'] as const;

export interface DocFilters {
  /** 归一化后的检索词（名称 / 逻辑路径） */
  q: string;
  /** 指定 Group（分页分支用）；null = 跨组 */
  group: string | null;
  /** 自定义标签（已小写归一）；空数组 = 不过滤 */
  tags: string[];
  /** 时间窗口；undefined = 不过滤 */
  since?: { key: SinceKey; fromMs: number };
  /** `evt_xxx` = 该事件成员；`none` = 未关联任何事件 */
  event?: string;
  /** 冷热档位；undefined = 不过滤。`hot` 同时匹配 `hot` 与 `emerging`（与「热区 = 新兴 + 历史热」一致） */
  heat?: HeatFilterKey;
  sort: DocSort;
}

/** 过滤参数非法（handler 据此返回 400，而不是静默降级） */
export class BadFilterError extends Error {
  constructor(
    public readonly code: 'INVALID_SINCE' | 'INVALID_SORT' | 'INVALID_HEAT',
    message: string,
  ) {
    super(message);
    this.name = 'BadFilterError';
  }
}

/** 带时间与事件元数据的最小文档形状（`buildDocList` 的条目满足它） */
export interface FilterableDoc extends SearchableDoc {
  tags?: string[];
  createdAt?: number;
  updatedAt?: number;
  eventId?: string;
  /** 冷热档位（`/api/doc/list` 在过滤前附加；不是 Relation 原始字段） */
  heat?: 'emerging' | 'hot' | 'warm' | 'cold' | 'unused';
}

/**
 * 从 URL 解析过滤参数。
 * - `tags` 优先取重复参数（`getAll`），无则回退逗号串；再并上兼容参数 `tag`；
 * - `since` / `sort` 非法直接抛 `BadFilterError`。
 */
export function parseDocFilters(url: URL, now = Date.now()): DocFilters {
  // ★ 必须复用 doc-path 的归一函数：它多做了「分隔符归一（含全角/反斜杠）→ 去前导/尾部 `/`」，
  //   自写一份会让 `q=/api` 这类输入搜不到（归一不一致 ⇒ 与候选路径永远比不中）。
  const q = normalizeSearchQuery(url.searchParams.get('q') ?? '');
  const groupRaw = url.searchParams.get('group');
  const group = groupRaw && groupRaw.trim() ? groupRaw : null;

  const repeated = url.searchParams.getAll('tags').flatMap((raw) => raw.split(','));
  const legacyTag = url.searchParams.get('tag');
  if (legacyTag !== null && legacyTag !== '') repeated.push(legacyTag);
  const tags = dedupeLower(repeated);

  const sinceRaw = (url.searchParams.get('since') ?? '').trim();
  let since: DocFilters['since'];
  if (sinceRaw) {
    const key = sinceRaw as SinceKey;
    if (!(key in SINCE_WINDOWS)) {
      throw new BadFilterError(
        'INVALID_SINCE',
        `since 仅支持 ${Object.keys(SINCE_WINDOWS).join(' | ')}，收到 "${sinceRaw}"`,
      );
    }
    since = { key, fromMs: now - SINCE_WINDOWS[key] };
  }

  const sortRaw = (url.searchParams.get('sort') ?? '').trim() || 'default';
  if (sortRaw !== 'default' && sortRaw !== 'recent') {
    throw new BadFilterError('INVALID_SORT', `sort 仅支持 default | recent，收到 "${sortRaw}"`);
  }

  const eventRaw = (url.searchParams.get('event') ?? '').trim();

  const heatRaw = (url.searchParams.get('heat') ?? '').trim();
  let heat: HeatFilterKey | undefined;
  if (heatRaw) {
    if (!(HEAT_FILTER_KEYS as readonly string[]).includes(heatRaw)) {
      throw new BadFilterError(
        'INVALID_HEAT',
        `heat 仅支持 ${HEAT_FILTER_KEYS.join(' | ')}，收到 "${heatRaw}"`,
      );
    }
    heat = heatRaw as HeatFilterKey;
  }

  return {
    q,
    group,
    tags,
    ...(since ? { since } : {}),
    ...(eventRaw ? { event: eventRaw } : {}),
    ...(heat ? { heat } : {}),
    sort: sortRaw as DocSort,
  };
}

function dedupeLower(values: string[]): string[] {
  const set = new Set<string>();
  for (const raw of values) {
    const v = raw.trim().toLowerCase();
    if (v) set.add(v);
  }
  return [...set];
}

/** 文档最近一次"新增或修改"的时间（缺任一字段则取另一个） */
export function latestDocTime(doc: FilterableDoc): number | undefined {
  const c = doc.createdAt;
  const u = doc.updatedAt;
  if (typeof c === 'number' && typeof u === 'number') return Math.max(c, u);
  if (typeof c === 'number') return c;
  if (typeof u === 'number') return u;
  return undefined;
}

/** 是否为"有时间记录"的文档（老数据两个字段都缺 → false） */
export function hasDocTime(doc: FilterableDoc): boolean {
  return latestDocTime(doc) !== undefined;
}

/**
 * 时间窗口匹配。
 * ★ 缺时间字段一律**不命中**（老数据不臆造、不兜底成 now），由 `undatedExcluded` 单独计数供 UI 提示。
 */
export function matchSince(doc: FilterableDoc, since?: DocFilters['since']): boolean {
  if (!since) return true;
  const t = latestDocTime(doc);
  return t !== undefined && t >= since.fromMs;
}

/** 标签匹配：任一命中即可（OR）；空数组 = 不过滤 */
export function matchTags(doc: FilterableDoc, tags: string[]): boolean {
  if (tags.length === 0) return true;
  const own = (doc.tags ?? []).map((t) => t.toLowerCase());
  return tags.some((t) => own.includes(t));
}

/** 事件匹配：`none` = 未关联任何事件；其余按 `eventId` 精确相等 */
export function matchEvent(doc: FilterableDoc, event?: string): boolean {
  if (!event) return true;
  if (event === 'none') return !doc.eventId;
  return doc.eventId === event;
}

/**
 * 冷热匹配。
 * - `hot` 匹配 `hot` 与 `emerging`（与 `ki query-group` 的「热区 = 新兴 + 历史热」一致）；
 * - `emerging` 只匹配实际占新兴席位的文档；
 * - 文档无 `heat` 字段（旧数据 / 未计算）时按 `unused` 处理，不得冒充命中热。
 */
export function matchHeat(doc: FilterableDoc, heat?: HeatFilterKey): boolean {
  if (!heat) return true;
  const own = doc.heat ?? 'unused';
  if (heat === 'hot') return own === 'hot' || own === 'emerging';
  return own === heat;
}

/** 检索词匹配（名称 / 逻辑路径） */
export function matchQuery(doc: FilterableDoc, q: string): boolean {
  return !q || matchDocQuery(doc, q) !== null;
}

/**
 * 「新增」与「变更」的分界：创建后 60 秒内算新建，超过算变更。
 *
 * 与前端 `web/src/lib/browseFilters.ts::docChangeKind` **同口径**（那边判徽标、这边判过滤）。
 * 前端那两行判定无法跨端 import（web 与 src 是两套 tsconfig），所以本函数是服务端唯一出处：
 * 改 60 秒这个数必须两边一起改，否则同一篇文档在浏览页与分类页会被归成不同类别。
 *
 * 返回 `undefined` = 无法判定（无 `updatedAt`），调用方一律不命中。
 * 缺 `createdAt` 但有 `updatedAt` 时归 `updated`：没有创建时间就没有"刚建"的证据，
 * 把老文档猜成"新增"会让新增 tab 凭空出现一批历史文档。
 */
export type ChangeKind = 'new' | 'updated';

/** 创建后多久之内算「新建」而非「变更」（与前端 docChangeKind 的 60_000 必须一致） */
export const NEW_DOC_WINDOW_MS = 60_000;

export function changeKindOf(doc: FilterableDoc): ChangeKind | undefined {
  const c = doc.createdAt;
  const u = doc.updatedAt;
  if (typeof u !== 'number') return undefined;
  if (typeof c !== 'number') return 'updated';
  return u - c < NEW_DOC_WINDOW_MS ? 'new' : 'updated';
}

/**
 * 「新增 / 变更」伪分类匹配（分类页用）。
 *
 * ★ 两个 kind **互斥**：归属由 `changeKindOf` 单点判定，而不是各看各的字段。
 *   若改成"新增只看 createdAt 在窗口、变更只看 updatedAt 在窗口"，那么一篇「10 分钟前创建、
 *   5 分钟前又改过」的文档会同时出现在两个 tab 里，两个计数就不能相加，
 *   用户看到的「新增 12 + 变更 34」也就不等于「最近动过的文档数」。
 *
 * ★ 时间窗校验用**该归属对应的时间**：新增看 `createdAt`、变更看 `updatedAt`。
 *   这样「3 天前创建、1 小时前修改」只会出现在「变更」里，不会因为创建时间老而消失。
 *
 * ★ 缺时间字段一律不命中（老数据不臆造），由调用方单独计数提示。
 */
export function matchChange(
  doc: FilterableDoc,
  kind?: ChangeKind,
  since?: DocFilters['since'],
): boolean {
  if (!kind) return true;
  if (changeKindOf(doc) !== kind) return false;
  if (!since) return true;
  const t = kind === 'new' ? doc.createdAt : doc.updatedAt;
  return typeof t === 'number' && t >= since.fromMs;
}

/** 按"最近新增/修改"倒序；时间相同按 group + name 稳定排序（无时间的排最后） */
export function sortByRecent<T extends FilterableDoc>(docs: T[]): T[] {
  return [...docs].sort((a, b) => {
    const ta = latestDocTime(a) ?? Number.NEGATIVE_INFINITY;
    const tb = latestDocTime(b) ?? Number.NEGATIVE_INFINITY;
    if (tb !== ta) return tb - ta;
    const ga = `${a.group}\u0000${a.name}`;
    const gb = `${b.group}\u0000${b.name}`;
    return ga.localeCompare(gb);
  });
}
