/**
 * 侧栏「事件」红点的判据与本机已读记录（2026-11-25 首版，2026-11-30 改为按条已读）。
 *
 * 需求：事件有**任何动态**时侧栏「事件」入口亮一个红点；**逐条点开才熄灭**，
 * 全部未读清零后才真正灭。动态 = 事件本体变更（新建/编辑/流转/收口/参考文档）
 * + AI 分析完成/失败 + 追问完成/失败 + AI 沉淀完成/失败；分析中 / 追问中 / 沉淀中 /
 * 主动取消不算。
 *
 * 为什么放 localStorage：与事件列表行内徽标同一套口径，跨设备不同步可接受；
 * 放后端就要按账号存游标、改契约与 DTO，代价远大于收益。
 *
 * 四类已读**必须分开存**，否则互相覆盖：
 *   · `seenAnalysis` —— 按条：`eventId → runId`（重新分析换 runId）
 *   · `seenAsk`      —— 按条：`eventId → turnId`（失败用 `failed:<at>` 当键）
 *   · `seenSink`     —— 按条：`eventId → runId`（重新沉淀换 runId）
 *   · `seenUpdated`  —— 按条：`eventId → updatedAt`（内容变更）
 *
 * 两个 scope 级时间戳职责不同，**不能合并**：
 *   · `lastVisitAt`（原名「水位」，`ki-web:events-seen-at`）—— 上次进事件页的时间，
 *     只用来发现「离开期间的新变化」（`eventsMaxUpdatedAt > lastVisitAt`）
 *   · `floor`       —— 首次访问基线，`seenUpdated` 没记录时以它为默认值，
 *     保证历史事件不会一上来全被当成未读；**确立后不再前进**（前进会把被筛选 /
 *     截断挡住的、更早的未读静默吞掉）
 *
 * 侧栏只拿到 counts / running，拿不到事件列表，所以内容未读数由事件页算好写进
 * `ki-web:events:unread`（按 scope），侧栏读缓存；分析/追问未读侧栏自己按
 * `finished` / `finishedAsks` + 已读映射判断。
 */

/**
 * 「这条事件的分析结果我看过了」的本地记录（`eventId → runId`）。
 *
 * 原定义在 `pages/EventsPage.tsx`，侧栏红点也要判「有没有未看的分析」故上移到本模块；
 * 两个消费方共用一个键，语义一旦分叉就会出现「列表徽标已消、侧栏还亮」。
 */
export const SEEN_ANALYSIS_KEY = 'ki-web:analysis-seen';

/** 「这条事件的追问结果我看过了」的本地记录（`eventId → turnId`） */
export const SEEN_ASK_KEY = 'ki-web:events:seen-ask';

/** 「这条事件的 AI 沉淀结果我看过了」的本地记录（`eventId → sink runId`） */
export const SEEN_SINK_KEY = 'ki-web:events:seen-sink';

/** 「这条事件的内容我看到了哪个版本」（`eventId → updatedAt`） */
export const SEEN_UPDATED_KEY = 'ki-web:events:seen-updated';

/**
 * 事件「上次进页面时间」（`scope → timestamp`）。
 *
 * **不承担「内容已读」语义**：进页面只代表「拉到了最新状态」，离开期间再变才算新动态。
 * 内容是否已读由 `seenUpdated` 按条记 —— 这正是「进页面红点假消失、切走又亮」的修复点。
 */
export const EVENTS_SEEN_AT_KEY = 'ki-web:events-seen-at';

/** 首次访问基线（`scope → timestamp`）：`seenUpdated` 缺记录时的默认已读时间 */
export const EVENTS_FLOOR_KEY = 'ki-web:events:floor';

/** 事件页算好的「内容未读数」（`scope → number`），供侧栏判红点 */
export const EVENTS_UNREAD_KEY = 'ki-web:events:unread';

/** 事件页已读状态变化时广播，侧栏据此即时重算（否则要等 30s 轮询） */
export const EVENTS_UNREAD_CHANGED_EVENT = 'ki-events-unread-changed';

/** 侧栏红点的轮询间隔：30s 足够「明显提示」，又不会把 counts 的磁盘扫描变成负担 */
export const EVENT_NOTICE_POLL_MS = 30_000;

/** 算作「有未看结论」的分析终态。`cancelled` 用户主动取消，不给提示 */
const NOTICE_ANALYSIS_STATUS = new Set(['ready', 'partial', 'failed']);

/**
 * 算作「有未看沉淀」的终态。
 * `skipped` 是「本次没有值得沉淀的内容」，不算让人去查看的结果；`cancelled` 同理。
 */
const NOTICE_SINK_STATUS = new Set(['ready', 'failed']);

/** 该分析终态是否算「未读动态」；事件页行圆点与侧栏红点共用，避免口径分叉 */
export function isNoticeAnalysisStatus(status: string | undefined | null): boolean {
  return NOTICE_ANALYSIS_STATUS.has(String(status));
}

/** 该沉淀终态是否算「未读动态」（列表浮标用 ready / failed；skipped 只进详情卡） */
export function isNoticeSinkStatus(status: string | undefined | null): boolean {
  return NOTICE_SINK_STATUS.has(String(status));
}

/**
 * 本机存储是否可用（隐私模式 / 企业策略会把 `localStorage` 直接抛异常）。
 *
 * **不可用时整只红点必须关掉**：已读记不住 ⇒「有未看的分析」那一路永远成立，
 * 用户点开、点烂都清不掉，变成一只永不熄灭的点。宁可没有提示，也不要这种点。
 * 只探测一次并缓存结果（探测本身有副作用：写一个键再删）。
 */
let storageAvailable: boolean | null = null;
export function isStorageAvailable(): boolean {
  if (storageAvailable !== null) return storageAvailable;
  try {
    const probe = '__ki_events_notice_probe__';
    localStorage.setItem(probe, '1');
    localStorage.removeItem(probe);
    storageAvailable = true;
  } catch {
    storageAvailable = false;
  }
  return storageAvailable;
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

export function readSeenAnalysis(): Record<string, string> {
  return readJson<Record<string, string>>(SEEN_ANALYSIS_KEY, {});
}

export function persistSeenAnalysis(map: Record<string, string>): void {
  writeJson(SEEN_ANALYSIS_KEY, map);
}

export function readSeenAsk(): Record<string, string> {
  return readJson<Record<string, string>>(SEEN_ASK_KEY, {});
}

export function persistSeenAsk(map: Record<string, string>): void {
  writeJson(SEEN_ASK_KEY, map);
}

export function readSeenSink(): Record<string, string> {
  return readJson<Record<string, string>>(SEEN_SINK_KEY, {});
}

export function persistSeenSink(map: Record<string, string>): void {
  writeJson(SEEN_SINK_KEY, map);
}

export function readSeenUpdated(): Record<string, number> {
  return readJson<Record<string, number>>(SEEN_UPDATED_KEY, {});
}

export function persistSeenUpdated(map: Record<string, number>): void {
  writeJson(SEEN_UPDATED_KEY, map);
}

/**
 * 追问结果的已读键：成功用 `turnId`，失败没有 turn 用 `failed:<at>`。
 *
 * 抽成函数是因为事件页（行徽标）与侧栏（红点）必须算出**同一个键**，
 * 各写一份迟早分叉成「徽标已消、红点还亮」。
 */
export function finishedAskSeenKey(ask: { turnId?: string | null; at?: number }): string {
  return ask.turnId ?? `failed:${ask.at ?? 0}`;
}

/**
 * 内容是否有未读变更：`updatedAt` 晚于「已看版本」，缺省回退首访基线。
 *
 * `floor` 未建立（0）时一律不判未读 —— 拿不到基线时宁可少提示，
 * 也不要把全部历史标红（与首次访问的既有口径一致）。
 */
export function isContentUnread(
  updatedAt: number | null | undefined,
  floor: number | null | undefined,
  seenUpdatedAt?: number | null,
): boolean {
  const base = typeof floor === 'number' && floor > 0 ? floor : 0;
  if (base <= 0) return false;
  const at = typeof updatedAt === 'number' ? updatedAt : 0;
  if (at <= 0) return false;
  const seen = typeof seenUpdatedAt === 'number' && seenUpdatedAt > 0 ? seenUpdatedAt : base;
  return at > seen;
}

export interface EventUnreadInput {
  /** 事件当前版本时间 */
  updatedAt?: number | null;
  /** 首访基线（0 = 尚未建立，内容不判未读） */
  floor?: number | null;
  /** 该事件已看过的内容版本 */
  seenUpdatedAt?: number | null;
  /** 当前终态分析（null = 没有） */
  analysis?: { runId?: string | null; status?: string | null } | null;
  /** 已看过的分析 runId */
  seenAnalysisRunId?: string | null;
  /** 当前终态追问（null = 没有） */
  ask?: { turnId?: string | null; at?: number } | null;
  /** 已看过的追问键 */
  seenAskKey?: string | null;
  /** 当前终态沉淀（null = 没有；只接受 ready / failed） */
  sink?: { runId?: string | null; status?: string | null } | null;
  /** 已看过的沉淀 runId */
  seenSinkRunId?: string | null;
}

/**
 * 某条事件是否有未读动态（内容 / 分析 / 追问 / 沉淀任一成立）。
 *
 * 事件页行圆点与未读计数共用本函数 —— 四路口径只在这里定义一次，
 * 否则「计数说 2 条、行上只有 1 个点」这类偏差迟早出现。
 */
export function hasEventUnread(input: EventUnreadInput): boolean {
  if (isContentUnread(input.updatedAt, input.floor, input.seenUpdatedAt)) return true;
  const run = input.analysis;
  if (run && isNoticeAnalysisStatus(run.status)) {
    const seen = run.runId
      ? input.seenAnalysisRunId === run.runId
      : Boolean(input.seenAnalysisRunId);
    if (!seen) return true;
  }
  if (input.ask && input.seenAskKey !== finishedAskSeenKey(input.ask)) return true;
  if (input.sink && isNoticeSinkStatus(input.sink.status)) {
    const seen = input.sink.runId
      ? input.seenSinkRunId === input.sink.runId
      : Boolean(input.seenSinkRunId);
    if (!seen) return true;
  }
  return false;
}

/**
 * 读某个 scope 的「上次进页面时间」；**无记录返回 0**，由调用方决定兜底（见 `AppShell`）。
 */
export function readEventsSeenAt(scope: string): number {
  const map = readJson<Record<string, number>>(EVENTS_SEEN_AT_KEY, {});
  const value = map?.[scope];
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

/**
 * 推进某 scope 的「上次进页面时间」。
 *
 * **只增不减**：并发（事件页 loadList 与侧栏轮询）时后到的旧值不能把时间拉回去，
 * 否则会把已经发现过的变化重新算成新动态。
 */
export function writeEventsSeenAt(scope: string, at: number): void {
  if (!Number.isFinite(at) || at <= 0) return;
  const map = readJson<Record<string, number>>(EVENTS_SEEN_AT_KEY, {});
  if (typeof map[scope] === 'number' && map[scope] >= at) return;
  map[scope] = at;
  writeJson(EVENTS_SEEN_AT_KEY, map);
}

/** 读首次访问基线；没有记录返回 0（调用方按「未知」处理，不要把内容判成未读） */
export function readEventsFloor(scope: string): number {
  const map = readJson<Record<string, number>>(EVENTS_FLOOR_KEY, {});
  const value = map?.[scope];
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

/**
 * 首次进事件页时确立基线，之后不再自动前进。
 *
 * `fallback` 取「上一轮进页面时间」：升级后的第一次访问能看到“上次访问以来”的变更；
 * 全新浏览器没有该值时退化为当前最新改动（历史一律算已读，避免一进来全红）。
 */
export function ensureEventsFloor(scope: string, fallback: number): number {
  const current = readEventsFloor(scope);
  if (current > 0) return current;
  if (!Number.isFinite(fallback) || fallback <= 0) return 0;
  const map = readJson<Record<string, number>>(EVENTS_FLOOR_KEY, {});
  map[scope] = fallback;
  writeJson(EVENTS_FLOOR_KEY, map);
  return fallback;
}

/** 读事件页算好的内容未读数；0 = 没有（或还没算过） */
export function readEventsUnreadCount(scope: string): number {
  const map = readJson<Record<string, number>>(EVENTS_UNREAD_KEY, {});
  const value = map?.[scope];
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

export function writeEventsUnreadCount(scope: string, count: number): void {
  const map = readJson<Record<string, number>>(EVENTS_UNREAD_KEY, {});
  map[scope] = Number.isFinite(count) && count > 0 ? Math.floor(count) : 0;
  writeJson(EVENTS_UNREAD_KEY, map);
}

/** 通知侧栏「本 scope 的已读状态变了」（事件页写完已读后调用） */
export function notifyEventsReadChanged(scope: string): void {
  if (typeof window === 'undefined') return;
  window.dispatchEvent(new CustomEvent(EVENTS_UNREAD_CHANGED_EVENT, { detail: { scope } }));
}

export interface EventNoticeInput {
  /** counts 的 `eventsMaxUpdatedAt`；`undefined` = 旧 daemon 无该字段（按「无动态」处理） */
  maxUpdatedAt?: number | null;
  /** 上次进事件页的时间；0 = 从没记录过（此时不依据它点亮） */
  seenAt?: number | null;
  /** `/governance/events/running` 的 `finished` 列表（进程内缓存，重启后由磁盘补齐） */
  finished?: ReadonlyArray<{ eventId: string; runId?: string; status?: string }> | null;
  /** 已看过的分析（`eventId → runId`） */
  seenAnalysis?: Record<string, string> | null;
  /** `/governance/events/running` 的 `finishedAsks`（追问完成/失败） */
  finishedAsks?: ReadonlyArray<{ eventId: string; turnId?: string | null; at?: number }> | null;
  /** 已看过的追问（`eventId → turnId` 或 `failed:<at>`） */
  seenAsk?: Record<string, string> | null;
  /** `/governance/events/running` 的 `finishedSinks`（沉淀完成/失败） */
  finishedSinks?: ReadonlyArray<{ eventId: string; runId?: string; status?: string }> | null;
  /** 已看过的沉淀（`eventId → runId`） */
  seenSink?: Record<string, string> | null;
  /** 事件页算好的内容未读数（见 `EVENTS_UNREAD_KEY`） */
  unreadCount?: number | null;
}

/**
 * 侧栏「事件」是否该亮红点。纯函数，便于用真值表覆盖各类组合。
 *
 * 任一路未读即亮：
 *   ① 有终态分析（ready / partial / failed）且该 `runId` 没被点开过
 *   ② 有终态追问且该 `turnId` 没被点开过
 *   ③ 有终态沉淀（ready / failed）且该 sink `runId` 没被点开过
 *   ④ 事件页算出的内容未读数 > 0
 *   ⑤ 最近一次事件改动晚于「上次进事件页」（离开期间又变了）
 *
 * ① 对 `failed` 也按「看过即消」判：列表徽标对失败是常亮的，但侧栏红点若常亮就再也不会灭。
 */
export function hasEventNotice(input: EventNoticeInput): boolean {
  const seenAnalysis = input.seenAnalysis ?? {};
  for (const run of input.finished ?? []) {
    if (!run?.eventId || !isNoticeAnalysisStatus(run.status)) continue;
    const seen = run.runId
      ? seenAnalysis[run.eventId] === run.runId
      // 没有 runId 的旧记录退化为「这条看过就算」——否则会永久点亮
      : Boolean(seenAnalysis[run.eventId]);
    if (!seen) return true;
  }
  const seenAsk = input.seenAsk ?? {};
  for (const ask of input.finishedAsks ?? []) {
    if (!ask?.eventId) continue;
    if (seenAsk[ask.eventId] !== finishedAskSeenKey(ask)) return true;
  }
  const seenSink = input.seenSink ?? {};
  for (const sink of input.finishedSinks ?? []) {
    if (!sink?.eventId || !isNoticeSinkStatus(sink.status)) continue;
    const seen = sink.runId
      ? seenSink[sink.eventId] === sink.runId
      : Boolean(seenSink[sink.eventId]);
    if (!seen) return true;
  }
  if (typeof input.unreadCount === 'number' && input.unreadCount > 0) return true;
  const max = typeof input.maxUpdatedAt === 'number' ? input.maxUpdatedAt : 0;
  const seenAt = typeof input.seenAt === 'number' ? input.seenAt : 0;
  return seenAt > 0 && max > seenAt;
}
