/**
 * 侧栏「分类」红点的判据与本机已读记录（2026-12-07）。
 *
 * 需求：库里有**新文档**或**文档正文变更**时，侧栏「分类」入口亮一个红点；
 * 进分类页看到「新增 / 变更」两个 tab 后熄灭（用户 2026-12-07 拍板：看到即灭，
 * 不像「事件」那样要求逐条点开 —— 文档没有"点开一篇"这种动作，逐条已读做不出来）。
 *
 * 为什么放 localStorage：与「事件」红点同一套理由 —— 放后端要按账号存游标、
 * 改契约与 DTO，代价远大于收益；跨设备不同步可接受。键名也刻意与事件那套分开
 * （`docs-*` 前缀），两套水位各推各的，不会互相覆盖。
 *
 * ★ 两个 tab **分别记水位**：
 *   进页面默认落在「新增」，此时只清「新增」的水位；若库里还有你没看过的**变更**，
 *   「变更」tab 上仍亮着提示，红点也继续亮 —— 否则"点进默认 tab 就把变更一起清掉"，
 *   用户永远不知道自己错过了 4 篇变更。
 *
 * ★ 判据是「时间戳 > 已读水位」，不是计数：
 *   计数会随时间窗（1h/6h/24h/7d）变化，用它判"有没有新的"会让用户切档位时红点忽亮忽灭。
 */

/** 「新增」已读水位（`scope → timestamp`）：晚于它的新增才算未读 */
export const DOCS_SEEN_NEW_KEY = 'ki-web:docs:seen-new';

/** 「变更」已读水位（`scope → timestamp`） */
export const DOCS_SEEN_UPDATED_KEY = 'ki-web:docs:seen-updated';

/** 首次访问基线（`scope → { new, updated }`）：没有已读记录时的默认水位 */
export const DOCS_FLOOR_KEY = 'ki-web:docs:floor';

/** 分类页已读状态变化时广播，侧栏据此即时重算（否则要等 30s 轮询） */
export const DOCS_UNREAD_CHANGED_EVENT = 'ki-docs-unread-changed';

export type DocsChangeKind = 'new' | 'updated';

/** 未读分类的两个时间戳（服务端 `/governance/counts` 与 `/governance/docs` 同源下发） */
export interface DocsTimeInfo {
  /** 全库最近一篇「新增」的时间戳；0 = 没有 */
  maxCreatedAt?: number | null;
  /** 全库最近一篇「变更」的时间戳；0 = 没有 */
  maxUpdatedAt?: number | null;
}

function readJson<T>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return fallback;
    const parsed = JSON.parse(raw) as T;
    // 存储被手工改成 `null` / 脏值时退回默认值，避免后续 `map[scope]` 直接抛
    return parsed === null ? fallback : parsed;
  } catch {
    // 存储不可用（隐私模式 / 配额）只是记不住已读，不影响其它行为
    return fallback;
  }
}

function writeJson(key: string, value: unknown): void {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    /* 同上：记不住已读不阻断任何操作 */
  }
}

function readWatermark(key: string, scope: string): number {
  const map = readJson<Record<string, number>>(key, {});
  const value = map?.[scope];
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

/**
 * 推进某个水位（**只增不减**）。
 *
 * 并发场景（分类页写水位与侧栏轮询同时发生）下，后到的旧值不能把时间拉回去，
 * 否则已经清掉的未读会被重新算成未读，红点自己亮回来。
 */
function writeWatermark(key: string, scope: string, at: number): void {
  if (!Number.isFinite(at) || at <= 0) return;
  const map = readJson<Record<string, number>>(key, {});
  if (typeof map[scope] === 'number' && map[scope] >= at) return;
  map[scope] = at;
  writeJson(key, map);
}

export function readDocsSeenNew(scope: string): number {
  return readWatermark(DOCS_SEEN_NEW_KEY, scope);
}

export function readDocsSeenUpdated(scope: string): number {
  return readWatermark(DOCS_SEEN_UPDATED_KEY, scope);
}

/**
 * 首次访问基线：**两路各记各的**。
 *
 * ★ 不能像最初那样取 `max(新增, 变更)` 合成一个值：库里只要有一篇「创建后又改过」的文档，
 *   它的 `updatedAt` 必然晚于所有 `createdAt`，于是合成基线一落地就把「新增」这条
 *   永久判成已读 —— 红线永远不亮、`seen-new` 一次都不会写（真机实测抓出来的）。
 *   两条路衡量的是不同事件，基线也必须分开。
 *
 * `fallback` 取当前各路的全库最大值：全新浏览器（或换了浏览器）没有水位时，
 * 若拿 0 兜底，**全部历史文档**都会被算成未读 —— 红点一进来就亮且点不掉。
 * 用当前最大值作基线则「历史一律算已读、此后新发生的才亮」，与「事件」红点首访口径一致。
 */
export function ensureDocsFloor(scope: string, fallback: { new: number; updated: number }): void {
  const current = readJson<Record<string, { new?: number; updated?: number }>>(DOCS_FLOOR_KEY, {});
  const existing = current?.[scope];
  if (existing && typeof existing.new === 'number' && typeof existing.updated === 'number') return;
  const next = {
    new: typeof fallback.new === 'number' && fallback.new > 0 ? fallback.new : 0,
    updated: typeof fallback.updated === 'number' && fallback.updated > 0 ? fallback.updated : 0,
  };
  if (next.new <= 0 && next.updated <= 0) return;
  current[scope] = next;
  writeJson(DOCS_FLOOR_KEY, current);
}

/** 读某一路的基线；没有记录返回 0（调用方按「未知」处理，不判未读） */
export function readDocsFloor(scope: string): { new: number; updated: number } {
  const map = readJson<Record<string, { new?: number; updated?: number }>>(DOCS_FLOOR_KEY, {});
  const entry = map?.[scope];
  return {
    new: typeof entry?.new === 'number' && Number.isFinite(entry.new) ? entry.new : 0,
    updated: typeof entry?.updated === 'number' && Number.isFinite(entry.updated) ? entry.updated : 0,
  };
}

/**
 * 某个视角下「上次看过」的有效水位 = `max(seen, floor)`（钳制口径的**唯一**出处）。
 *
 * 整类判据（`isDocsKindUnread`）与行级判据（`isDocRowUnread`）用的是同一个
 * 「已读水位」概念 —— 两处各写一遍 `max(seen, floor)`，改一处漏一处就会出现
 * 「tab 灭了但行还亮着」这种自相矛盾。故实现只留这一份，两边都调它。
 */
export function docsRowWatermark(
  seen: number | null | undefined,
  floor: number | null | undefined,
): number {
  const base = typeof floor === 'number' && floor > 0 ? floor : 0;
  const at = typeof seen === 'number' && seen > 0 ? seen : 0;
  return Math.max(at, base);
}

/**
 * 行级标记判据（2026-12-08）：这一行是不是「我上次看过之后才出现的」。
 *
 * 与 `isDocsKindUnread` 的分工：
 *   · 那个判**整类**（tab 上要不要亮点 / 侧栏要不要亮红点），输入是全库最大值；
 *   · 这个判**单篇**（列表里这一行要不要高亮），输入是该行自己的时间戳。
 * 两者共用同一个已读水位概念，但**不能互相替代** —— 用整类判据渲染行
 * 只会得到「要么全亮、要么全不亮」，而用户要的是「就是这几行」。
 *
 * ★ 调用方必须传**推进水位之前**的快照：分类页进入 tab 时会立刻
 *   `markDocsKindSeen` 把水位推到最新，之后再读水位来比较，标记会当场消失。
 *
 * 任一侧缺失（该行无时间戳 / 尚无水位）一律不标记：宁可少提示，
 * 也不要把整库历史标成"新的"（存量库 87% 老文档没有时间字段）。
 */
export function isDocRowUnread(
  docAt: number | null | undefined,
  watermark: number | null | undefined,
): boolean {
  const at = typeof docAt === 'number' ? docAt : 0;
  const base = typeof watermark === 'number' ? watermark : 0;
  if (at <= 0 || base <= 0) return false;
  return at > base;
}

/**
 * 某一路（新增 / 变更）是否未读。
 *
 * 纯函数，便于用真值表覆盖组合。三个输入缺一都不判未读：
 *   · `maxAt` 为 0 → 库里没有这类文档，没什么可提示的
 *   · `floor` 为 0 → 还没有基线（首访），宁可少提示也不要把整库标红
 *
 * ★ 已读水位取 `max(seen, floor)`，**不是**「有 seen 就用 seen」：
 *   水位可能比基线还旧（用户清过浏览器数据、或基线是在另一台设备上确立的），
 *   直接用旧水位会把**已经算作已读的历史**重新翻成未读 —— 红点无端亮起且点不掉
 *   （点一次推水位到最新就好了，但用户不知道要点）。基线是"历史不算新"这条承诺的下限。
 */
export function isDocsKindUnread(
  maxAt: number | null | undefined,
  floor: number | null | undefined,
  seen: number | null | undefined,
): boolean {
  const at = typeof maxAt === 'number' ? maxAt : 0;
  if (at <= 0) return false;
  const base = typeof floor === 'number' && floor > 0 ? floor : 0;
  if (base <= 0) return false;
  // 钳制口径只此一份（`docsRowWatermark`）：两处各写一遍必然漂移
  return at > docsRowWatermark(seen, floor);
}

export interface DocsNoticeInput extends DocsTimeInfo {
  /** 首访基线（**两路分开**，见 `ensureDocsFloor`）；缺一路该路不判未读 */
  floor?: { new?: number | null; updated?: number | null } | null;
  seenNew?: number | null;
  seenUpdated?: number | null;
}

/**
 * 侧栏「分类」是否该亮红点：**新增或变更任一路未读即亮**。
 *
 * 与分类页两个 tab 上的提示共用本判据 —— 若各写一份，迟早出现
 * 「侧栏亮着但两个 tab 都不亮」（用户进去找不到哪条没看）。
 */
export function hasDocsNotice(input: DocsNoticeInput): boolean {
  return isDocsKindUnread(input.maxCreatedAt, input.floor?.new, input.seenNew)
    || isDocsKindUnread(input.maxUpdatedAt, input.floor?.updated, input.seenUpdated);
}

/**
 * 进分类页时该落在哪个 tab（2026-12-07 用户要求）。
 *
 * 规则：**从左起第一个带未读点的 tab**；都没有则落第一个（`新增`）。
 *
 * ★ 只可能返回 `'new' | 'updated'`：红点只挂在这两个伪分类上 —— `事件 / 临时 / wiki`
 *   是真实分类，没有"未读"这个概念（文档归到哪一类不是"新消息"），永远不会有红点。
 *   所以这条规则实际是在「新增 vs 变更」之间分流，不要被"从左起"误导成要遍历六个 tab。
 *
 * ★ 与侧栏红点同源（`isDocsKindUnread`）：两处各写一份判据，迟早出现
 *   「侧栏亮着但进去没停在那一类」。
 *
 * ★ 旧 daemon（`docsTime` 全 0）返回 `null`，表示"判不了、交给调用方"：
 *   此时两个伪分类是 disabled 的，硬选会停在一个点不动的 tab 上 ——
 *   应当让位给既有的「回落 wiki」闸门。
 */
export function pickInitialDocsTab(
  input: DocsNoticeInput,
): DocsChangeKind | null {
  const noSignal = (typeof input.maxCreatedAt !== 'number' || input.maxCreatedAt <= 0)
    && (typeof input.maxUpdatedAt !== 'number' || input.maxUpdatedAt <= 0);
  if (noSignal) return null;
  // 左起顺序固定：新增在前、变更在后（与 tab 条的渲染顺序一致）
  if (isDocsKindUnread(input.maxCreatedAt, input.floor?.new, input.seenNew)) return 'new';
  if (isDocsKindUnread(input.maxUpdatedAt, input.floor?.updated, input.seenUpdated)) return 'updated';
  // 都没有未读 → 落第一个（新增）
  return 'new';
}

/**
 * 分类页把某个 tab「看到」时调用：把该路水位推到当前最大值。
 *
 * **只推当前 tab 那一路**：落「新增」不该顺手清掉「变更」的未读。
 */
export function markDocsKindSeen(
  scope: string,
  kind: DocsChangeKind,
  info: DocsTimeInfo,
): void {
  const at = kind === 'new'
    ? (typeof info.maxCreatedAt === 'number' ? info.maxCreatedAt : 0)
    : (typeof info.maxUpdatedAt === 'number' ? info.maxUpdatedAt : 0);
  if (at <= 0) return;
  writeWatermark(kind === 'new' ? DOCS_SEEN_NEW_KEY : DOCS_SEEN_UPDATED_KEY, scope, at);
}

/** 通知侧栏「本 scope 的分类已读状态变了」（分类页写完水位后调用） */
export function notifyDocsReadChanged(scope: string): void {
  if (typeof window === 'undefined') return;
  window.dispatchEvent(new CustomEvent(DOCS_UNREAD_CHANGED_EVENT, { detail: { scope } }));
}
