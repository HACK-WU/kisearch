import { EventPackActions } from '@/components/governance/EventPackActions';
/**
 * 事件页（REQ-20261113-004 · S-07）
 *
 * 界面以 demo 的事件页为基线：**左侧事件列表 + 右侧详情**，详情含
 * 事件头（编号 / 类型 / 当前阶段 / 关联与参考篇数 / 操作）、阶段线（可点）、
 * 可见性提示条、关联文档、参考文档（AI 查找 / 添加）。2026-11-17 改版：MCP 同源操作代码块已移除。
 *
 * 与 demo 的三处差异：
 *   · 「AI 分析」是独立的仓库代码定位入口（`AiAnalyzePanel`，卡内嵌），与知识库检索无关；
 *   · 参考文档的「AI 查找」走**确定性检索**（不调 LLM），候选带分数与原因，由人勾选确认；
 *   · 点文档名开的是全站阅读器 `ModuleDrawer`（70vw 抽屉，带大纲/文档内查找/全屏），
 *     不是 demo 里 560px + 遮罩的只读弹窗 —— 这是 S-07 §3.3「直接复用 ModuleDrawer」的结果。
 */

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import '@/styles/governance.css';

/**
 * 事件详情页所有提示的停留时长（2026-12-09 用户拍板：一律 2s 自动关闭，不常驻）。
 *
 * ★ 用 `durationMs` 覆盖档位默认时长，不改全站 `TONE_DURATION_MS`
 *   （错误档默认 8s 是全站口径，本页按用户要求统一为 2s）。
 */
const EVENTS_TOAST_MS = 2000;
import { useScopeValue } from '@/lib/scopeContext';
import { useIsViewName, useScopeList } from '@/lib/hooks';
import { ScopeRangePicker } from '@/components/ScopeRangePicker';
import {
  accessibleViewMembers, countViewContentUnread, deriveEventsRangeTarget, eventsRangeBadge, eventsRangeKey,
  noticeScopeKeyFor, readEventsRange, viewReconcilePlan, writeEventsRange,
  type EventsRangeTarget, type EventsScopeRange, type ViewReconcilePlan,
} from '@/lib/eventsRange';
import { docLatestTime } from '@/lib/browseFilters';
import {
  govFailedMembers, govFailedNotice, govFailedTitle, govLoadedNotice, govMergeFailed, VIEW_WRITE_HINT,
  type GovFailedMember,
} from '@/lib/governanceView';
import { useAuth } from '@/lib/authContext';
import { useLlmAvailability } from '@/lib/llmAvailability';
import { LlmGateNotice } from '@/components/LlmGateNotice';
import { useChatStore } from '@/chat/chatStoreContext';
import { hasAnyStreaming } from '@/chat/chatStore';
import { SCOPE_SWITCH_LOCKED_REASON } from '@/lib/scopeSwitchLock';
import { aiSettingsHref, LLM_GATE_HINT } from '@/lib/aiSettingsUrl';
import { FindRefPanel } from '@/components/governance/FindRefPanel';
import { getFindStatus, getFindSummary, saveFindSummary } from '@/api/governanceApi';
import { DocPickerModal, type DocPickerRef } from '@/components/governance/DocPickerModal';
import { EventRefUploadModal } from '@/components/governance/EventRefUploadModal';
import { ModuleDrawer } from '@/components/ModuleDrawer';
import { toast } from '@/components/Toast';
import { EventSummaryCard } from '@/components/governance/event-detail/EventSummaryCard';
import { EventPlanSection } from '@/components/governance/event-detail/EventPlanSection';
import { EventAnalysisCard } from '@/components/governance/event-detail/EventAnalysisCard';
import { EventSinkCard } from '@/components/governance/event-detail/SinkCard';
import { SinkPromptModal } from '@/components/governance/event-detail/SinkPromptModal';
import { EventDocsCard } from '@/components/governance/event-detail/EventDocsCard';
import { EventCommitCard } from '@/components/governance/event-detail/EventCommitCard';
import { EventIssueCard } from '@/components/governance/event-detail/EventIssueCard';
import type { VisTone } from '@/components/governance/event-detail/types';
import { getDocContent } from '@/api/httpApi';
import { pickInitialEventId, readLastEventId, rememberLastEventId } from '@/lib/eventsSelection';
import {
  ensureEventsFloor, finishedAskSeenKey, hasEventUnread, isContentUnread, isNoticeSinkStatus, isStorageAvailable,
  notifyEventsReadChanged, persistSeenAnalysis, persistSeenAsk, persistSeenSink, persistSeenUpdated,
  readEventsFloor, readEventsSeenAt, readSeenAnalysis, readSeenAsk, readSeenSink, readSeenUpdated,
  writeEventsSeenAt, writeEventsUnreadCount,
} from '@/lib/eventsNotice';
import {
  addMembers, addRefs, clearEventCommits, continueEvent, createEvent, deleteEvent, deleteEventCommit, deleteEventIssue, getDeletionPlan, getEventDetail, getGovernanceCounts,
  getEventAnalysis, listEventTypes, listEvents, listRefs, listRunningAnalyses, previewEventBatchDelete, removeConfirmedCodeLocation, removeMember, removeRef,
  reopenEvent, resetEventAnalysis, runEventBatch, setEventArchived, setEventMarked, setEventPinned, setEventStage, setMemberVisibility, terminateEvent, updateEvent, updateEventType,
  REF_LIMIT,
  GovernanceApiError,
  type DocVisibilityChoice, type EventAnalysis, type EventBatchAction, type EventBatchDeletePreview, type EventDetail, type EventTypeView, type EventView, type RefItem, type ScopeSelector, type SinkStatus, type StagePatch,
  type Visibility,
} from '@/api/governanceApi';
import type { DeletionPlanDto, DocVisibilityChoiceDto } from '@/api/governanceContract';
import { choiceFromOverride, visBadgeText } from '@/components/governance/DocVisibilityChoice';
import { DeleteEventPlanDialog } from '@/components/governance/DeleteEventPlanDialog';
import { BatchDeletePlanDialog } from '@/components/governance/BatchDeletePlanDialog';

type Status = 'open' | 'closed' | 'all' | 'marked' | 'archived';
/** 批量动作 → 成功提示里的动作名（Record 查表，避免嵌套三目） */
const BATCH_ACTION_LABEL: Record<EventBatchAction, string> = {
  archive: '归档',
  unarchive: '取消归档',
  close: '关闭',
  delete: '删除',
};
type Tab = 'list' | 'types';
/**
 * 排序键（2026-11-17）：后端在**普通区**固定按 `updatedAt` 降序返回、置顶区按 `pinnedAt` 倒序
 * （2026-11-19），前端只在这两个区内各自重排。
 * 保持「最近更新」为默认值 = 升级前后默认视图完全一致，不让人莫名多一次认知重排。
 */
type SortKey = 'updated-desc' | 'created-desc' | 'created-asc';

const SORT_LABEL: Record<SortKey, string> = {
  'updated-desc': '最近更新',
  'created-desc': '最新创建',
  'created-asc': '最早创建',
};

/**
 * 详情分区定位 Tab（事件 #30 · 2026-12-30）：顺序与文案按确认范围固定，
 * 每个 key 对应详情页里一个 `[data-detail-section]` 锚点。
 */
type DetailTabKey = 'summary' | 'plan' | 'code' | 'ai' | 'docs';
const DETAIL_TABS: ReadonlyArray<{ key: DetailTabKey; label: string }> = [
  { key: 'summary', label: '概要' },
  { key: 'plan', label: '任务计划' },
  { key: 'code', label: '代码与问题' },
  { key: 'ai', label: 'AI 分析与沉淀' },
  { key: 'docs', label: '文档' },
];

/*
 * 三类「已读」键都上移到 `lib/eventsNotice.ts`（2026-11-30）：
 * 侧栏红点与列表徽标必须共用同一份记录，各写一份必然出现
 * 「列表徽标已消、侧栏还亮」。分析与追问的键不同（runId vs turnId），分开存。
 */

/** 已置顶 = `pinnedAt` 有正数（后端缺省为 undefined，详情 DTO 为 null） */
function isPinnedEvent(e: Pick<EventView, 'pinnedAt'>): boolean {
  return typeof e.pinnedAt === 'number' && e.pinnedAt > 0;
}

/** 已标记 = `markedAt` 有正数（与置顶同口径；缺省 undefined / null 都表示未标记） */
function isMarkedEvent(e: Pick<EventView, 'markedAt'>): boolean {
  return typeof e.markedAt === 'number' && e.markedAt > 0;
}

/** 普通区排序（只重排当前已取回列表；置顶区另排） */
function sortNormalByKey(list: EventView[], sort: SortKey): EventView[] {
  // `createdAt` 在 `EventRecord` 里是必填，但 `readAllEvents` 只校验 id/stageKey，
  // 2026-11 之前手工写入的老文件可能没有 → 回退到 updatedAt，避免整批沉到末尾。
  const created = (e: EventView): number => e.createdAt ?? e.updatedAt ?? 0;
  if (sort === 'created-desc') return [...list].sort((a, b) => created(b) - created(a));
  if (sort === 'created-asc') return [...list].sort((a, b) => created(a) - created(b));
  return [...list].sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
}

const VIS_TEXT: Record<string, string> = {
  full: '语义+全文',
  'fts-only': '仅全文',
  hidden: '不可检索',
};

/** 可见性档位 → demo 的圆点形状（实心 / 半环 / 空心） */
const VIS_CLASS: Record<Visibility, string> = { full: 'full', 'fts-only': 'fts', hidden: 'hidden' };


/** 类型徽标配色（demo：bug 墨绿 / 性能 蓝 / 需求 紫） */
function typeBadgeClass(name: string): string {
  if (name.includes('bug')) return 'gov-badge gov-badge--bug';
  if (name.includes('性能')) return 'gov-badge gov-badge--perf';
  if (name.includes('需求')) return 'gov-badge gov-badge--req';
  return 'gov-badge gov-badge--kb';
}

/** 列表第二行时间（demo 是「2 小时前 / 1 天前」） */
function relTime(ms?: number | null): string {
  if (!ms) return '—';
  const min = Math.floor((Date.now() - ms) / 60_000);
  if (min < 1) return '刚刚';
  if (min < 60) return `${min} 分钟前`;
  const hour = Math.floor(min / 60);
  if (hour < 24) return `${hour} 小时前`;
  const day = Math.floor(hour / 24);
  if (day < 30) return `${day} 天前`;
  const d = new Date(ms);
  return `${d.getMonth() + 1}-${String(d.getDate()).padStart(2, '0')}`;
}

/*
 * 文档行的「最近更新」时间直接复用浏览页的 `docLatestTime`（`max(createdAt, updatedAt)`）：
 * 同一个概念在两页必须一套口径，否则数据异常（createdAt > updatedAt）时两页显示不同时间。
 * 缺失 → `undefined` → 行内不渲染，**不兜底成 now**（会把历史文档标成"刚刚更新"）。
 */

export function EventsPage(): JSX.Element {
  // LLM 是否已配置（REQ-20261224-002）：统一门禁事件详情的手动 AI 入口（对话入口不在此列）
  const { llmReady } = useLlmAvailability();
  // 顶栏 scope：全局选择；默认的「展示范围」跟随它，但页内可临时圈定别的库集合
  const topScope = useScopeValue();
  const scopeListQuery = useScopeList();
  const concreteScopes = useMemo(
    () => (scopeListQuery.data?.scopes ?? []).map((s) => s.scope),
    [scopeListQuery.data],
  );
  const topIsView = useIsViewName(topScope);
  /** 顶栏命名视图的可访问成员（仅顶栏是视图时非空；缺失/未授权成员不参与对账） */
  const topViewMembers = useMemo<string[]>(
    () => (topIsView
      ? accessibleViewMembers(
          scopeListQuery.data?.views?.find((v) => v.view === topScope)?.members ?? [],
          concreteScopes,
        )
      : []),
    [topIsView, topScope, scopeListQuery.data, concreteScopes],
  );
  /** 页内展示范围（持久化到本机，刷新 / 重进保留上次选择） */
  const [range, setRange] = useState<EventsScopeRange>(() => readEventsRange() ?? { mode: 'follow' });
  const rangeTarget = useMemo<EventsRangeTarget>(
    () => deriveEventsRangeTarget({ range, topScope, topIsView, concreteScopes }),
    [range, topScope, topIsView, concreteScopes],
  );
  const isGrouped = rangeTarget.grouped;
  /** 5 个事件域读接口的请求目标：单库 string 或只读多库 string[] */
  const requestScope: ScopeSelector = useMemo(
    () => (rangeTarget.kind === 'multi' ? rangeTarget.scopes : rangeTarget.scope),
    [rangeTarget],
  );
  const requestKey = useMemo(() => eventsRangeKey(rangeTarget), [rangeTarget]);
  /**
   * scope 级本机缓存（基线 / last-event）的 key：
   * 单库或视图目标 = 实际 scope；显式多库（≥2）= null（聚合目标没有单一 scope，
   * last-event 只在单库记录；红点的 scope 级对账见 `noticeScopeKey`）。
   */
  const cacheScope: string | null = rangeTarget.kind === 'multi' ? null : rangeTarget.scope;
  /**
   * 多库 + 顶栏命名视图是否需要对账视图键（B-1 修复，2026-12-18）。
   *
   * 顶栏是视图时 `topScope`（视图名）不在 `rangeTarget.scopes`（只含具体库）里，
   * 9d2be5e 的判据恒为 null（`.debug/events-view-multiscope-red-dot-20261218/`）。
   * 判定口径：侧栏红点对顶栏视图读的是视图**聚合** eventsMaxUpdatedAt 与视图键；
   * 多库只加载所选库的事件，若未选中的视图成员还有事件，既算不出其内容未读、
   * 也不能把视图水位推进到聚合 max（会误灭红点）。因此由 `viewReconcilePlan`
   * 要求：所选集合含视图可访问成员，且**所有含事件的视图成员都被选中**
   * （未选成员 counts buckets 确认无事件、无 error、无截断），才按视图自身口径对账；
   * 否则完全不写视图键，红点按真实水位如实亮（宁可不灭，不误灭）。
   */
  const noticeViewCandidate = rangeTarget.kind === 'multi'
    && topIsView
    && topViewMembers.some((m) => rangeTarget.scopes.includes(m));
  /** 顶栏视图成员名单的稳定 key（避免 scopeList refetch 产生新数组导致 loadList 无谓重跑） */
  const topViewMembersKey = useMemo(() => topViewMembers.join('\u0000'), [topViewMembers]);
  /** loadList 经 ref 读取视图成员（避免把数组身份放进依赖导致重跑） */
  const topViewMembersRef = useRef<string[]>([]);
  topViewMembersRef.current = topViewMembers;
  /**
   * 视图对账结果（`loadList` 拉到视图 counts 后写入；带 view+requestKey 防旧范围串用）：
   * null = 本次不对账视图键（或尚未加载完）。
   */
  const [viewReconcile, setViewReconcile] = useState<{
    view: string;
    requestKey: string;
    plan: ViewReconcilePlan;
  } | null>(null);
  const activeViewReconcile = viewReconcile
    && viewReconcile.view === topScope
    && viewReconcile.requestKey === requestKey
    ? viewReconcile
    : null;
  const noticeViewPlan = noticeViewCandidate ? (activeViewReconcile?.plan ?? null) : null;
  /**
   * 顶栏红点的对账键（B-1 修复，2026-12-17；2026-12-18 补顶栏命名视图）：
   * scope 级基线 / 水位 / 未读数写哪个键。
   *
   * 原门控 `if (cacheScope)` 在多库（cacheScope=null）把顶栏键整个跳过 →
   * 用户在多库列表里看完全部动态，侧栏红点仍拿**冻结的上次单库值**假亮，
   * 切回「当前 scope」才被重写熄灭（复现见 `.debug/events-multiscope-red-dot-20261217/`）。
   * 修法不是放开写聚合值——把其他库的动态算进顶栏红点才是原注释担心的污染——
   * 而是**只对账顶栏 scope 自己**：
   *   · 单库 / 视图目标 = 目标 scope 本身（原逻辑不变）；
   *   · 多库 + 顶栏是**具体库**：顶栏库在所选集合内时对账它自己；
   *   · 多库 + 顶栏是**命名视图**：仅当 `viewReconcilePlan` 成立（未选视图成员无事件）
   *     时对账视图名，水位/未读数按视图成员聚合；否则 null（不动视图键）。
   * 对账键为 null 时不动顶栏键，红点按真实水位如实亮。
   */
  const noticeScopeKey: string | null = noticeScopeKeyFor({
    multi: rangeTarget.kind === 'multi',
    targetScope: rangeTarget.kind === 'multi' ? null : rangeTarget.scope,
    pickedScopes: rangeTarget.kind === 'multi' ? rangeTarget.scopes : [],
    topScope,
    topIsView,
    viewReconciled: noticeViewPlan !== null,
  });
  /** 多库 + 顶栏视图对账时，参与未读统计的视图成员集合（否则 null） */
  const noticeMemberSet = useMemo<Set<string> | null>(() => (
    noticeViewPlan && noticeScopeKey === topScope ? new Set(noticeViewPlan.members) : null
  ), [noticeViewPlan, noticeScopeKey, topScope]);
  /** 单库写操作（新建事件 / 类型增删改）的目标库；聚合或多库时为 null */
  const singleWriteScope: string | null =
    rangeTarget.kind === 'multi' || (range.mode === 'follow' && topIsView) ? null : rangeTarget.scope;
  /** 多库分组展开态：初始只展开首个分组；展开某组时只自动折叠下方组、上方保持原状 */
  const [expandedGroups, setExpandedGroups] = useState<Set<string>>(() => new Set());
  const groupsInitKeyRef = useRef<string | null>(null);
  const listPaneRef = useRef<HTMLDivElement | null>(null);
  const rangeBadge = useMemo(
    () => eventsRangeBadge(range, rangeTarget, topScope, concreteScopes.length),
    [range, rangeTarget, topScope, concreteScopes.length],
  );
  const [searchParams, setSearchParams] = useSearchParams();
  const [tab, setTab] = useState<Tab>('list');
  /** 详情五 Tab 的当前高亮（事件 #30）：点击定位与滚动反推共用 */
  const [detailTab, setDetailTab] = useState<DetailTabKey>('summary');
  /** 右栏详情滚动容器（`.gov-pane--flat`）：切事件回顶与滚动高亮定位用 */
  const detailPaneRef = useRef<HTMLDivElement | null>(null);
  /** 点击 Tab 后短暂锁住滚动高亮，避免平滑滚动途经中间分区时来回闪 */
  const detailJumpLockRef = useRef(0);
  /** 空分组（无提交/问题、无 AI 分析/沉淀）→ 对应定位 Tab 直接置灰（不再显示空态提示） */
  const [emptyDetailSections, setEmptyDetailSections] = useState<{ code: boolean; ai: boolean }>({ code: false, ai: false });
  const detailCodeSecRef = useRef<HTMLDivElement | null>(null);
  const detailAiSecRef = useRef<HTMLDivElement | null>(null);
  /**
   * 状态筛选默认「全部」（2026-11-19 用户拍板）：默认只看未收口时，
   * 页头计数写着「已收口 N」却一条都看不到，容易让人以为事件丢了。
   *
   * 例外：总览「未收口」列的深链带 `?status=open`，进页即只看未收口。
   * 只在初始化时读一次 —— 页内切换筛选仍走本地 state，不回写 URL。
   */
  const [status, setStatus] = useState<Status>(() => (searchParams.get('status') === 'open' ? 'open' : 'all'));
  /** 列表排序（默认「最近更新」降序 = 后端返回顺序；仅重排已取回的当前页，不改请求） */
  const [sort, setSort] = useState<SortKey>('updated-desc');
  const [keyword, setKeyword] = useState('');
  const [events, setEvents] = useState<EventView[]>([]);
  /** 当前列表的 ref 镜像：loadDetail 用它取事件所属库作详情请求的 scope 提示（避免请求结果缓存重建导致的 effect 循环） */
  const eventsRef = useRef<EventView[]>([]);
  eventsRef.current = events;
  /** 已成功加载到的是哪一版 requestKey（分组初始化必须等它对齐，避免用上一个范围的事件误初始化展开态） */
  const loadedRequestKeyRef = useRef<string | null>(null);
  /**
   * 当前 scope 的列表是否至少成功加载过一次（2026-11-30）。
   *
   * 未加载前 `events` 为空，此时算出的「内容未读 0」不能写回缓存 ——
   * 否则刚进页面就把上一次访问留下的未读数清零，列表一旦加载慢 / 失败，侧栏会误灭。
   */
  const [listLoaded, setListLoaded] = useState(false);
  const [types, setTypes] = useState<EventTypeView[]>([]);
  /** 列表请求在途（2026-11-19）：驱动刷新按钮的转圈与防连点 */
  const [listLoading, setListLoading] = useState(false);
  const [activeId, setActiveId] = useState<string | null>(null);
  /**
   * 事件深链 + 选中态回写：`/governance/events?event=<evt_id 或 #shortId>`。
   * 文档分类页 / 生命周期页的「事件」列用它在新标签里直跳；
   * 左栏点选也会**写回同一个参数**（2026-11-19），刷新 / 分享链接后仍停在同一事件。
   *
   * `searchParams` 已在页面顶部声明（状态筛选要读 `?status=open`，必须先于 status 初始化）。
   */
  /**
   * 进入页面时的 `?event=` 只认一次：之后点选写回的参数不参与下面「找不到就提示可能已删除」的兜底，
   * 否则每点一次事件、每切一次筛选都会重跑一遍深链判定。
   */
  const entryDeepLink = useRef(searchParams.get('event')).current;
  /**
   * 深链兜底是否**已经判过**（不管结果）：找到、找不到、换库主动压掉，三种都置位。
   * 只置「找不到」的话，用户第一次切筛选就会在按筛选后的列表上重判一次 → 误报「已删除」（2026-11-19）。
   */
  const deepLinkWarned = useRef(false);
  /** 列表里按 id 或 `#shortId` 找事件：深链与选中态回写共用同一口径 */
  const findEventKey = useCallback((
    list: readonly EventView[],
    key: string | null,
    allowShortId = true,
  ): string | null => {
    if (!key) return null;
    const raw = key.replace(/^#/, '');
    /*
     * 视图下**只按 `evt_` id 匹配**：shortId 是各库独立计数（两个库都有 #1），
     * 按编号兜底会把用户带进另一个库的同号事件 —— 静默串数据比找不到更糟。
     */
    return list.find((e) => e.id === key || (allowShortId && String(e.shortId) === raw))?.id ?? null;
  }, []);
  const matchDeepLink = useCallback(
    (list: readonly EventView[], isView = false): string | null => findEventKey(list, entryDeepLink, !isView),
    [entryDeepLink, findEventKey],
  );
  /**
   * 选中事件的唯一入口：切详情的同时把 id 写回 URL。
   * `replace: true` —— 点十次事件不该在浏览器历史里留十个台阶，但刷新仍停在同一事件；
   * 新 id 也顺手清掉上一个事件的深链标记，避免旧 id 留在地址栏里骗人。
   */
  /**
   * 选中 id 的 ref 镜像（2026-11-19 修「删除事件后弹 404」）：
   * `run()` 收尾要「操作完刷新当前详情」，但它读的是**闭包里的 `activeId`** ——
   * 删除事件后 `selectEvent(null)` 只改 state，闭包仍是刚删掉的 id，
   * 于是紧接着 `loadDetail(旧 id)` 打出 `getEventDetail` + `listRefs` 双 404，
   * 其错误消息还会覆盖掉成功提示。ref 在这里同步写，闭包读它才是「此刻」的选中。
   */
  const activeIdRef = useRef<string | null>(null);
  /**
   * 详情新鲜度基线（走查 #1）：外部上传（MCP）不经过站内 running 标记，
   * 4s 轮询只拉标记、不拉详情，页面会一直停在旧结论上。
   *
   * 基线是「runId + 已确认位置数」的**签名**而不是只用 runId：人工确认位置不会换
   * runId，只比 runId 时多标签页里的确认动作永远等不到刷新。
   * `undefined` = 还没建立基线（首轮只记录、不刷新）。
   */
  const detailSigRef = useRef<string | undefined>(undefined);
  /**
   * AI 分析编辑态是否有未保存修改（2026-11-23 · 人工校正 Q2）。
   *
   * 编辑器的改动只在卡片本地 state 里，切事件会随 `key={active.id}` 重挂一起丢掉。
   * 这里拦一次并给出可执行提示（不弹框：用户点「保存 / 取消」就能继续），
   * 刷新场景由卡片自己的 `beforeunload` 兜。
   */
  const analysisEditDirty = useRef(false);
  const selectEvent = useCallback((id: string | null): void => {
    if (analysisEditDirty.current && id !== activeIdRef.current) {
      setMessage({ tone: 'err', text: 'AI 分析有未保存的人工修改：请先「保存」或「取消」，再切换事件' });
      return;
    }
    // 必须先于 setState 同步写：run 的收尾在同一次事件循环里就要读到新值
    activeIdRef.current = id;
    setActiveId(id);
    setSearchParams((prev) => {
      const next = new URLSearchParams(prev);
      if (id) next.set('event', id);
      else next.delete('event');
      return next;
    }, { replace: true });
  }, [setSearchParams]);
  const [detail, setDetail] = useState<EventDetail | null>(null);
  /**
   * 列表多选（REQ-20261228-002）：key = `${scope}:${id}`（视图/多库下 id 可能跨库重复，必须带库）。
   * 勾选只作用于当前显示列表；列表刷新后只保留仍存在的选中项。
   */
  const [selectedKeys, setSelectedKeys] = useState<Set<string>>(() => new Set());
  /**
   * 批量操作模式（2026-12-28 用户要求）：默认关闭、列表行不显示复选框；
   * 点列表工具条「批量操作」才进入（显示复选框 + 批量操作条），退出时清空勾选。
   */
  const [batchMode, setBatchMode] = useState(false);
  /** 行唯一键：事件所属库可能不同（视图/多库），id 只保证库内唯一 */
  const rowKeyOf = useCallback((e: Pick<EventView, 'id' | 'scope'>): string => `${e.scope ?? ''}:${e.id}`, []);
  /** 当前显示列表的选中项（只保留仍在 events 里的，列表刷新后自动收缩） */
  const selectedEvents = useMemo(
    () => events.filter((e) => selectedKeys.has(rowKeyOf(e))),
    [events, selectedKeys, rowKeyOf],
  );
  /** 勾选 / 取消勾选一条事件（行内复选框与批量条全选共用） */
  const toggleSelect = useCallback((e: Pick<EventView, 'id' | 'scope'>): void => {
    const key = rowKeyOf(e);
    setSelectedKeys((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }, [rowKeyOf]);
  /** 换范围/换库时清掉多选与批量删除预览（选中项跨库无意义） */
  const lastSelectionScopeRef = useRef<string | null>(null);
  useEffect(() => {
    if (lastSelectionScopeRef.current === requestKey) return;
    lastSelectionScopeRef.current = requestKey;
    setSelectedKeys(new Set());
    setBatchMode(false);
    setBatchDelPreview(null);
  }, [requestKey]);
  /** 切 tab 不保留多选（类型页没有事件行） */
  useEffect(() => {
    if (tab !== 'list') {
      setSelectedKeys(new Set());
      setBatchMode(false);
      setBatchDelPreview(null);
    }
  }, [tab]);
  /** 退出批量模式：清勾选 + 关掉选择框；动作完成后也走它 */
  const exitBatchMode = useCallback((): void => {
    setBatchMode(false);
    setSelectedKeys(new Set());
  }, []);
  /**
   * **事件相关请求**要用「事件所属库」：多库/视图下顶栏 scope 不是真实库。
   * 优先取当前列表行自带的所属库（切换事件当下就准确），其次取与选中事件匹配的详情，
   * 最后才退回请求目标 / 顶栏 scope —— 避免切到别的库事件时拿上一个事件的详情 scope 发请求。
   */
  const activeRowScope = activeId
    ? eventsRef.current.find((e) => e.id === activeId)?.scope
    : undefined;
  const matchedDetail = detail && (!activeId || detail.event.id === activeId) ? detail : null;
  const eventScope = activeRowScope
    ?? matchedDetail?.event?.scope
    ?? matchedDetail?.scope
    ?? (typeof requestScope === 'string' ? requestScope : topScope);
  const [refs, setRefs] = useState<RefItem[]>([]);
  /**
   * 操作提示（2026-12-09 迁至统一提示出口 `components/Toast`）。
   *
   * ★ 保留 `setMessage` 这个调用面（13 处调用点不必逐个改），只把它换成薄适配：
   *   - `tone: 'ok'`  → success
   *   - `tone: 'err'` → danger
   *
   * ★ 用户 2026-12-09 拍板：**事件详情页所有提示一律 2s 自动关闭**（不常驻）——
   *   错误原因同样 2s 收掉。原先「错误常驻」是按全站 fail-loud 约定做的，
   *   本页按用户要求统一为短时长（用 `durationMs` 覆盖档位默认，不改全站档位）。
   */
  const setMessage = useCallback((msg: { tone: 'ok' | 'err'; text: string } | null): void => {
    if (!msg) return;
    toast.push({
      tone: msg.tone === 'err' ? 'danger' : 'success',
      text: msg.text,
      autoDismiss: true,
      durationMs: EVENTS_TOAST_MS,
    });
  }, []);
  const [busy, setBusy] = useState(false);
  const [selectedTypeId, setSelectedTypeId] = useState<string | null>(null);
  /** 页头计数（与侧栏同源 `/governance/counts`）：列表被 status 过滤后自带数量会失真 */
  const [counts, setCounts] = useState<{ open: number; closed: number; archived?: number } | null>(null);
  /** 当前 scope 是视图（事件列表本期不支持聚合，空列表要说明原因，而不是显示「暂无事件」） */
  const [isViewScope, setIsViewScope] = useState(false);
  /**
   * 列表响应的「部分成功」元信息（null = 还没取到）。
   *
   * **两种模式都记**：`hasMore` / `total` 单库与视图都会下发，只有
   * `failed`（buckets[].error）/ `skipped` / `truncated` / `members` 是视图专有，
   * 单库拿到的自然是空值 / false。
   *
   * 四件事都直接影响「用户以为自己看到的是全部」：
   *   · failed   —— 某个成员库读失败（后端 buckets[].error，事件 #57）
   *   · hasMore  —— 后端按全量 total 算出的「还有更多」（#56 视图 / #58 单库）
   *   · skipped / truncated —— 成员超上限被截掉
   */
  const [viewMeta, setViewMeta] = useState<{
    failed: GovFailedMember[];
    skipped: Array<{ scope: string; reason: string }>;
    truncated: boolean;
    hasMore: boolean;
    total: number;
    /** 实际参与合并的成员库（`truncated` 时提示「只合并了前 N 个」） */
    members: string[];
  } | null>(null);
  const failedScopeSet = useMemo(
    () => new Set((viewMeta?.failed ?? []).map((f) => f.scope)),
    [viewMeta],
  );
  const [addStageOpen, setAddStageOpen] = useState(false);
  const [newEventOpen, setNewEventOpen] = useState(false);
  const [newTypeOpen, setNewTypeOpen] = useState(false);
  /**
   * 类型描述的编辑草稿：`null` = 非编辑态。
   * 用 null 而不是空串区分「没在编辑」与「正在编辑且已清空」——
   * 后者要能提交空串来清除描述。
   */
  const [descDraft, setDescDraft] = useState<string | null>(null);
  /** 类型级「关闭后 N 天自动归档」输入草稿（REQ-20261228-002）：null = 非编辑态 */
  const [archiveDaysDraft, setArchiveDaysDraft] = useState<string | null>(null);
  /** 递增触发一次 AI 分析（面板用 useRef 比对上次值，挂载时不会误触发） */
  const [startSignal, setStartSignal] = useState(0);
  /**
   * 顶栏「AI 沉淀」的一次启动请求：**带发起时的事件 id**。
   *
   * 不能只存一个递增的 `signal` 加一个 `extraPrompt`：切事件时 `EventSinkCard` 因 key
   * 变化先挂载，它的 effect 先于父级「归零」effect 执行，会拿旧事件的 signal / 补充提示词
   * 把新事件误启动。带上 `eventId` 后，卡片只在自己 id 匹配时才消费（结构上杜绝跨事件复用）。
   */
  const [sinkLaunch, setSinkLaunch] = useState<{ eventId: string; extraPrompt: string; signal: number } | null>(null);
  /** 顶栏「AI 沉淀」的确认弹窗（填补充提示词、可留空，确认后才启动） */
  const [sinkPromptOpen, setSinkPromptOpen] = useState(false);
  /**
   * 正在跑分析的事件 id（2026-11-19 用户要求：列表行要能看出哪条在分析）。
   *
   * 数据源是 `/governance/events/running`（后端只读进程内 activeRuns，无磁盘 I/O）。
   * 4s 轮询、页面不可见时跳过、切回来立即补一次；响应只有一个 id 数组，成本可忽略。
   * 不做「列表全量刷新」：那会带来滚动位置与请求竞态，而这里只需要一个标记。
   */
  const [runningIds, setRunningIds] = useState<Set<string>>(() => new Set());
  /**
   * 最近结束的分析（2026-11-20）：列表行据此显示「分析完成 / 分析失败」。
   * 与 `runningIds` 同一个 4s 轮询；后端是进程内缓存，daemon 重启后为空
   * —— 只是少一个提示，不会显示错状态（真实状态以详情页读盘为准）。
   */
  const [finishedRuns, setFinishedRuns] = useState<Record<string, { status: string; runId: string }>>({});
  /**
   * 正在追问的事件 id（2026-11-23 用户要求：列表行要能看出哪条在追问）。
   * 与 `runningIds` 同一个 4s 轮询、同源（后端进程内 Map，无磁盘 I/O）。
   */
  const [askingIds, setAskingIds] = useState<Set<string>>(() => new Set());
  /**
   * 刚结束的追问：`eventId → { turnId, status, at }`。
   * 与 `finishedRuns` 同款（进程内，重启即空）—— 只是少一个提示，不会显示错状态。
   */
  const [finishedAsks, setFinishedAsks] = useState<
    Record<string, { turnId: string | null; status: string; at: number }>
  >({});
  /**
   * 正在跑 AI 沉淀的事件 id（2026-12-09）：与「分析中」共用 /events/running 的 4s 轮询。
   * 自动沉淀关闭时后端无 sink 产物，这里天然为空 —— 不另做开关判断。
   */
  const [sinkIds, setSinkIds] = useState<Set<string>>(() => new Set());
  /**
   * 正在跑 AI 查找的事件 id（2026-12-10 · #140 G1）：与「沉淀中」共用
   * /events/running 的 4s 轮询，列表行显示「查找中」。
   * 命名避开 `findStatus`（那是详情卡头的检索 chip 状态）。
   */
  const [findBadgeIds, setFindBadgeIds] = useState<Set<string>>(() => new Set());
  /** 最近结束的沉淀（ready / skipped / failed；列表只展示 ready / failed） */
  const [finishedSinks, setFinishedSinks] = useState<
    Record<string, { status: string; runId: string; mode: string; finishedAt: number }>
  >({});
  /** 当前详情事件的沉淀状态（由 EventSinkCard 回传，供概要卡「AI 沉淀中」pill） */
  const [sinkState, setSinkState] = useState<{ status: SinkStatus; mode: 'manual' | 'auto' } | null>(null);
  /**
   * 用户已经「看过」的沉淀结果：`eventId → sink runId`，存 localStorage。
   * 与分析/追问分开存：同一 eventId 只能存一个值，合在一起会互相覆盖。
   */
  const [seenSink, setSeenSink] = useState<Record<string, string>>(() => readSeenSink());
  /**
   * 用户已经「看过」的分析结果：`eventId → runId`，存 localStorage。
   * 只有 `runId` 相同才算看过 —— 重新分析会产生新 runId，提示自动回来。
   */
  const [seenAnalysis, setSeenAnalysis] = useState<Record<string, string>>(() => readSeenAnalysis());
  /** 用户已经「看过」的追问结果：`eventId → turnId` / `failed:<at>`（键在 lib） */
  const [seenAsk, setSeenAsk] = useState<Record<string, string>>(() => readSeenAsk());
  /**
   * 用户已经「看过」的事件内容版本：`eventId → updatedAt`（2026-11-30）。
   *
   * 与「上次进页面时间」分开：进页面只代表拉到了最新状态，**内容是否已读按条记**。
   * 这样离开再回来不会把没点开的事件伪造成已读（逐条熄灭的前提）。
   */
  const [seenUpdated, setSeenUpdated] = useState<Record<string, number>>(() => readSeenUpdated());
  /**
   * 首次访问基线：`updatedAt` 早于它的历史事件一律算已读，避免升级后一屏全红。
   * 只在「全部标记已读」时前进。
   */
  const [floor, setFloor] = useState<number>(() => (cacheScope ? readEventsFloor(cacheScope) : 0));
  /** 存储不可用（隐私模式）时行标记与红点整体关闭，否则会变成永远清不掉的点 */
  const storageOk = useMemo(() => isStorageAvailable(), []);
  /** 切范围 / 换库时从存储重读三类已读 + 基线，避免拿上一个库的状态判未读 */
  useEffect(() => {
    setFloor(cacheScope ? readEventsFloor(cacheScope) : 0);
    setSeenUpdated(readSeenUpdated());
    setSeenAnalysis(readSeenAnalysis());
    setSeenAsk(readSeenAsk());
    setSeenSink(readSeenSink());
    setListLoaded(false);
  }, [requestKey, cacheScope]);
  useEffect(() => {
    let alive = true;
    const tick = async (): Promise<void> => {
      if (typeof document !== 'undefined' && document.hidden) return;
      try {
        const res = await listRunningAnalyses(requestScope);
        if (!alive) return;
        setRunningIds(new Set(res.ids));
        const next: Record<string, { status: string; runId: string }> = {};
        for (const f of res.finished ?? []) next[f.eventId] = { status: f.status, runId: f.runId };
        setFinishedRuns(next);
        // 追问的两个标记（2026-11-23）：同一次轮询里取回，避免再加一条请求
        setAskingIds(new Set(res.asking ?? []));
        const nextAsk: Record<string, { turnId: string | null; status: string; at: number }> = {};
        for (const f of res.finishedAsks ?? []) nextAsk[f.eventId] = { turnId: f.turnId, status: f.status, at: f.at };
        setFinishedAsks(nextAsk);
        // AI 沉淀（2026-12-09）：活动态 / 终态同一次轮询取回，列表行不再另发请求
        setSinkIds(new Set(res.sinkIds ?? []));
        setFindBadgeIds(new Set(res.findIds ?? []));
        const nextSink: Record<string, { status: string; runId: string; mode: string; finishedAt: number }> = {};
        for (const f of res.finishedSinks ?? []) {
          // 列表只认「已沉淀 / 沉淀失败」；skipped 不占浮标槽位（详情卡里仍看得到）
          if (!isNoticeSinkStatus(f.status)) continue;
          nextSink[f.eventId] = { status: f.status, runId: f.runId, mode: f.mode, finishedAt: f.finishedAt };
        }
        setFinishedSinks(nextSink);
      } catch {
        // 轮询失败不打扰用户：下一轮会重试（刚重启 daemon 时这里会短暂为空）
      }
    };
    void tick();
    const timer = window.setInterval(() => { void tick(); }, 4000);
    const onVisible = (): void => { if (!document.hidden) void tick(); };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      alive = false;
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [requestScope]);
  const [transOpen, setTransOpen] = useState(false);
  /** 终止事件二次确认弹窗（REQ-20261217-004）：从流转弹窗右上「终止事件」进入 */
  const [terminateConfirmOpen, setTerminateConfirmOpen] = useState(false);
  /** 「删除事件」两步确认（会清空阶段日志，不可恢复） */
  const [delConfirm, setDelConfirm] = useState(false);
  /**
   * 删除计划（REQ-20261207-001 · Q5）。
   *
   * `null` = 未进入删除流程；有值 = 弹窗展示中（数据来自服务端 dryRun，前端不自己算）。
   * 与 `delConfirm` 并存：后者控制按钮文案，前者控制弹窗。
   */
  const [delPlan, setDelPlan] = useState<DeletionPlanDto | null>(null);
  /** 批量删除确认弹窗（服务端 dryRun 汇总）：null = 未打开 */
  const [batchDelPreview, setBatchDelPreview] = useState<EventBatchDeletePreview | null>(null);
  const [addRefOpen, setAddRefOpen] = useState(false);
  /** 「上传文件」弹窗（REQ-20261118-001）：上传成功即成为本事件参考文档 */
  const [uploadRefOpen, setUploadRefOpen] = useState(false);
  /** 「＋ 添加」关联文档（与参考文档同款搜索弹窗，mode='member'） */
  const [addMemberOpen, setAddMemberOpen] = useState(false);
  /** 关联文档行内二次确认（点一次变「确认」，再点才真解绑） */
  const [pendingRemove, setPendingRemove] = useState<string | null>(null);
  /** 参考文档的二次确认 key（与关联文档分开，避免两处同时进入确认态） */
  const [refConfirmKey, setRefConfirmKey] = useState<string | null>(null);
  /** 绑定成功但索引没摘掉：必须持续显示，不能只闪一条消息 */
  const [memberVisWarn, setMemberVisWarn] = useState<string | null>(null);
  /** 「AI 查找」弹窗：手动入口仍是「打开即请求候选、确认才加入」；新建事件的自动加入由服务端 find-auto 完成 */
  /** 上次「AI 查找」的结论：面板关闭后仍固定展示（确认后不消失）；含「判断不了的点」 */
  const [findSummary, setFindSummary] = useState<{ summary: string; uncertainties?: string[]; origin?: 'auto' | 'manual' } | null>(null);
  const [findRefOpen, setFindRefOpen] = useState(false);
  /**
   * 面板打开时对应的**事件 id**（2026-12-10 后台化）。
   *
   * 为什么不能只看 `findRefOpen`：切事件时子组件的 effect 先于父组件的 reset effect 执行，
   * 面板会拿着**新事件**先跑一次 `start`（后台化后不再 abort，等于白发一次模型调用）。
   * 用 id 做渲染期闸门：事件一变，`findPanelOpen` 当场为 false，面板在新 props 生效前就卸载。
   */
  const [findRefEventId, setFindRefEventId] = useState<string | null>(null);
  /**
   * 「AI 查找」面板打开方式（2026-12-10 后台化）：
   * · `start` = 用户点了「AI 查找」→ 启动新一轮；
   * · `resume` = 回到事件页 / 点「查看候选」→ 读运行态恢复，不重复烧模型。
   */
  const [findMode, setFindMode] = useState<'start' | 'resume'>('start');
  /** 供异步回调判断面板是否已开（避免把正在 start 的面板改成 resume 而重跑 effect） */
  const findRefOpenRef = useRef(false);
  /** 查找面板回抛的状态：卡头 chip 用（检索中 / N 篇候选） */
  const [findStatus, setFindStatus] = useState<{ state: string; count: number } | null>(null);
  const [typeFilter, setTypeFilter] = useState('');
  /** 切范围时清掉失效的类型筛选（多库按类型名、单库/视图按 typeKey/裸 id，互不通用） */
  const handleRangeChange = useCallback((next: EventsScopeRange): void => {
    setRange(next);
    writeEventsRange(next);
    setTypeFilter('');
    // 换范围 = 换一批事件：立即清掉旧选中，避免详情 effect 拿着旧 activeId 用新范围发请求（404 / 串库）
    selectEvent(null);
  }, [selectEvent]);
  /** 「事件描述」内联编辑态（REQ-20261113-003 · S-05） */
  /** 描述内联编辑：单一 state（C-12）；切事件由 activeId 的 effect 复位 */
  const [descEdit, setDescEdit] = useState<{ open: boolean; draft: string; saving: boolean }>({
    open: false,
    draft: '',
    saving: false,
  });
  /**
   * 「预期效果」内联编辑态（2026-11-24）：与描述各自独立（可同时开着、各自保存），
   * 不复用同一个 state —— 合并会让「保存描述」顺手提交预期效果的草稿。
   */
  const [expectEdit, setExpectEdit] = useState<{ open: boolean; draft: string; saving: boolean }>({
    open: false,
    draft: '',
    saving: false,
  });
  /**
   * 点开正文的文档（关联文档 / 参考文档）。null = 未打开。
   * 复用浏览页的 `ModuleDrawer`（抽屉态，S-07 §3.3「文档抽屉直接复用 ModuleDrawer」），
   * 不新造一个只读弹窗 —— 用户在这里看到的阅读器与浏览页一致（大纲 / 文档内查找 / 全屏）。
   *
   * `scope` 必须跟着行一起带（2026-11-20）：参考文档可能是跨库引用，
   * 只有 `group + name` 时只能退回事件所属库去读 —— 视图下还会叠上「组名被拼成展示文案」
   * 的老问题（`Group "kisearch-memory · 错误库" 未匹配到有效路径`）。口径与分类页一致。
   * 关联文档读事件库、参考文档读来源库：抽屉的 `scope` 一律给条目所属库，
   * 顶栏值另走 `navigationScope`（定位入口用它决定停在视图还是切单库）。
   */
  const [docTarget, setDocTarget] = useState<{ scope: string; group: string; name: string } | null>(null);

  /**
   * 切 scope / 换事件时收起正文抽屉：`ModuleDrawer` 一旦载入正文就不再重取
   * （`if (content !== null) return`），留着会把上一个库 / 上一个事件的正文继续挂着，
   * 而抽屉头部已换成新 scope —— 静默串库比直接收起更糟。
   */
  /*
   * 切 scope / 切事件时必须把「跨事件会串台」的临时态一起收回：
   * 抽屉正文、AI 查找面板与它的 chip、两处行内二次确认。
   * 分析卡另有 key={active.id} 强制重挂（面板内部 state 不跟随 props）。
   */
  useEffect(() => {
    setDocTarget(null);
    setFindRefOpen(false);
    setFindRefEventId(null);
    setFindMode('start');
    setFindStatus(null);
    setPendingRemove(null);
    setRefConfirmKey(null);
    // 触发信号必须归零：否则切回事件时残留的 signal 会被面板当成"用户刚点了分析"
    setStartSignal(0);
  }, [requestKey, activeId]);

  /**
   * 上传弹窗（REQ-20261118-001）单独收回：它带着上一个事件的 `eventId`、名额与已选文件，
   * 切 scope / 切事件后继续开着，就会把 A 的文件传进 B 事件。
   * 不复用上面那个 effect：那条路径有「首句必须是 setDocTarget(null)」的既有契约测试钉着。
   *
   * 删除计划（REQ-20261207-001）同源：计划里是上一个事件的逐篇清单，
   * 留在屏上会让「确认删除」作用到错误的 id 上，所以一并清掉。
   */
  useEffect(() => { setUploadRefOpen(false); setDelPlan(null); }, [requestKey, activeId]);

  /**
   * 沉淀启动信号同样必须归零（2026-12-09）：`EventSinkCard` 的 key 随事件重挂，
   * 残留信号会让新事件一进来就被启动一次沉淀。
   * 单独一个 effect：上面那个收抽屉的 effect 有「首句必须是 setDocTarget(null)」的既有契约测试钉着。
   */
  useEffect(() => { setSinkLaunch(null); }, [requestKey, activeId]);
  /** 弹窗同样随事件切换关闭：否则会把上一个事件的弹窗留在屏上 */
  useEffect(() => { setSinkPromptOpen(false); }, [requestKey, activeId]);

  /**
   * 换库 = 换一批事件（2026-11-19）。事件 id 只在本库内有效，留着上一个库的选中态会有两处后果：
   * 右栏立刻 404 弹红条（本来就会），以及地址栏 `?event=` 指向别库的事件（选中态回写带出来的新问题）——
   * 刷新后还会被判成「可能已被删除」。
   * 这里清空选中 + 参数，让 `loadList` 按新库重新挑一条；`deepLinkWarned` 同时置位，
   * 否则紧跟着跑的深链兜底 effect 会把这次主动换库也报成「找不到事件」。
   * `lastScope` 挡住首帧：初次挂载就是同一个 scope，不该清掉深链进来的选中。
   */
  const lastRequestKey = useRef(requestKey);
  useEffect(() => {
    if (lastRequestKey.current === requestKey) return;
    lastRequestKey.current = requestKey;
    deepLinkWarned.current = true;
    selectEvent(null);
  }, [requestKey, selectEvent]);

  // 页面只判 capability，不判 role（authContext 的约定）
  const { can, status: authStatus } = useAuth();
  const canWrite = can('knowledge.write');
  /** 追问提问权限（knowledge.ask）：viewer 也有，与写权限分开判 */
  const canAsk = can('knowledge.ask');

  /**
   * 就近深链（2026-11-15）：从「AI 分析 / AI 查找」弹窗直达 AI 设置的对应分组。
   * 任务现场调提示词不必再绕到顶栏 —— 这是本需求的 R7。
   */
  const navigate = useNavigate();
  /**
   * 「在对话中讨论」（REQ-20261217-003）：预置该事件引用（一次性，不持久化）→ 打开对话 →
   * 跳到 /chat（已在 /chat 时只更新 store）。只读账号也可用（只读对话）。
   */
  const chatStore = useChatStore();
  const openAiSettings = useCallback((cap: 'analysis' | 'find'): void => {
    // 路径与 `from` 口径统一在 lib/aiSettingsUrl（与顶栏 toggle 共用同一份白名单）
    navigate(aiSettingsHref({ cap, from: `${window.location.pathname}${window.location.search}` }));
  }, [navigate]);
  /**
   * R34 / S-07 §3.4：只读账号可进页面、可看全部信息，写入口统一禁用并在 title 说明原因。
   * 前端禁用只是体验层，后端 `knowledge.write` 仍会 403 兜底。
   * 「AI 查找」不在此列 —— 检索是读，只有弹窗里的「加入」需要写（由弹窗自己门禁）。
   */
  const readOnlyHint = canWrite ? undefined : '需要写权限';
  /**
   * 事件写入口**不因视图禁用**：事件只能建在可写库，视图里能看到的事件必然来自可写库，
   * 把请求发到「事件所属库」（eventScope）即可；真遇到只读库由后端 409 `SCOPE_READONLY` 兜底。
   */
  const writeBlocked = !canWrite;
  /**
   * **需要库级上下文**的操作在聚合下仍禁用：新建事件 / 类型增删改。
   * 它们的目标库无法从"当前选中的事件"推出，必须让用户先切到具体库。
   */
  const libWriteBlocked = !canWrite || isViewScope || isGrouped;
  const aggregateWriteHint = isGrouped
    ? '多库展示下只读：请切到具体知识库再操作'
    : VIEW_WRITE_HINT;
  // 鉴权加载中（permissions 暂空）只禁用、不弹"只读"横幅，避免进页闪一下
  // 只读横幅只针对「账号只读」；视图/多库态另有自己的提示条，两者不能混
  const showReadOnlyHint = !canWrite && !isViewScope && !isGrouped && authStatus !== 'loading';
  /**
   * 视图下要说的**状态**（2026-11-20 用户拍板：删掉「聚合视图 / 编号 #N / 流转说明」那段
   * 解释性文案，只保留会影响「你以为看到的是全部」的三种状态；三种都没有时整条不渲染）。
   *
   * 顺序按严重度：读取失败（数据缺失）> 还有更多（数据未加载）> 成员超上限。
   */
  const viewNotices = viewMeta
    ? (isGrouped
      ? (viewMeta.failed.length > 0 ? govFailedNotice(viewMeta.failed) : '')
      : [
        viewMeta.failed.length > 0 ? govFailedNotice(viewMeta.failed) : '',
        viewMeta.hasMore ? govLoadedNotice(events.length, viewMeta.total, viewMeta.hasMore) : '',
        viewMeta.truncated ? `仅合并前 ${viewMeta.members.length} 个成员库。` : '',
        viewMeta.skipped.length > 0 ? `未参与：${viewMeta.skipped.map((s) => s.scope).join('、')}。` : '',
      ].filter((s) => s !== '').join(' '))
    : '';

  /**
   * 列表视图要真正「到底」：给主内容区挂 `--noscroll`（浏览页 / 资源页同款范式），
   * 让左列表与右详情各自内滚。
   *
   * 为什么不再用 `max-height: calc(100vh - N)`：N 是猜的页头高度，猜小了吸附后底部跑出视口
   * （永远看不到），猜大了滚到底还留半屏空白 —— 2026-11-19 用户三轮反馈都栽在这里。
   *
   * 两种情形必须摘掉 `--noscroll`：
   *  · 「事件类型」视图 —— 普通长表格，必须能整页滚；
   *  · 单列断点（≤1080）—— 两栏上下堆叠，禁滚会让下半页永远看不到。
   */
  const [narrowLayout, setNarrowLayout] = useState(() => (
    typeof window !== 'undefined' && window.matchMedia('(max-width: 1080px)').matches
  ));
  useEffect(() => {
    const mq = window.matchMedia('(max-width: 1080px)');
    const onChange = (): void => setNarrowLayout(mq.matches);
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, []);
  useEffect(() => {
    const el = document.querySelector('.ki-content');
    if (!el) return undefined;
    if (tab !== 'list' || narrowLayout) return undefined;
    el.classList.add('ki-content--noscroll');
    // 卸载 / 切视图都要摘掉：这是挂在全局布局容器上的类，留着会污染其它页面
    return () => el.classList.remove('ki-content--noscroll');
  }, [tab, narrowLayout]);

  /**
   * 列表请求序号（2026-11-19）：搜索框每次输入都会重新取列表，刷新按钮还会再叠一次。
   * 没有这层保护时，先发的慢响应会盖掉后发的快响应（敲完 "abc" 却看到 "ab" 的结果）。
   * 只丢弃过期响应，不改请求本身、不改接口签名。
   */
  const listSeq = useRef(0);
  /**
   * 刷新按钮的最短转圈时长（2026-11-20 用户反馈「点了没动画」）。
   *
   * 本地请求常 30~80ms 就返回，`is-loading` 只存在一两帧，肉眼等于没反应。
   * 手动点击后至少转 600ms 再复位 —— 不是假装在加载，而是让「我点了」有可感知的反馈；
   * 列表已经在 `listLoading` 里，这里只负责把视觉时长兜住。
   */
  const [refreshing, setRefreshing] = useState(false);
  const refreshTimer = useRef<number | null>(null);
  /**
   * 详情子树的重载信号（2026-11-24 用户要求：刷新按钮要连详情一起刷）。
   *
   * `loadDetail` 只换得动本页 state 里的详情；右栏有些数据是**子组件自己拉的**
   * —— 追问记录（`AskBlock` 挂载时读一次）。父级重新取详情碰不到它，于是会出现
   * 「详情已是新一轮结论、追问区还停在旧问答」。递增这个计数器通知它重读。
   *
   * 另外两块不需要信号：AI 分析面板跟 `analysis` 的引用变化走，AI 查找结论由下面
   * 那个 effect 把本信号列进依赖。
   */
  const [detailReload, setDetailReload] = useState(0);

  const loadList = useCallback(async () => {
    const seq = ++listSeq.current;
    setListLoading(true);
    try {
      const [list, typeList, govCounts, viewCounts] = await Promise.all([
        /*
         * `includePinned: true`（2026-11-19）：置顶事件不受「类型 / 状态」筛选影响。
         * 只开给事件页 —— MCP 与脚本走同一函数，它们要的是严格筛出来的集合。
         */
        listEvents(requestScope, {
          status,
          ...(typeFilter
            ? (isGrouped ? { typeName: typeFilter } : { type: typeFilter })
            : {}),
          ...(keyword ? { q: keyword } : {}),
          limit: 100,
          includePinned: true,
        }),
        listEventTypes(requestScope),
        getGovernanceCounts(requestScope).catch(() => null),
        /*
         * 多库 + 顶栏命名视图：额外取一次视图自身 counts（与侧栏红点同源口径），
         * 用于校验「未选中的视图成员没有任何事件」并拿视图聚合 eventsMaxUpdatedAt。
         * 其余情形不请求（null 占位保持 Promise.all 下标稳定）。
         */
        noticeViewCandidate ? getGovernanceCounts(topScope).catch(() => null) : Promise.resolve(null),
      ]);
      // 晚到的响应直接丢弃：更新的请求已经在路上（或已经回来）
      if (seq !== listSeq.current) return;
      loadedRequestKeyRef.current = requestKey;
      setEvents(list.events);
      setListLoaded(true);
      setTypes(typeList.types);
      // 多库 + 顶栏命名视图：按视图自身口径判定能否对账（未选成员有事件 → 不对账）
      const planNow: ViewReconcilePlan | null = noticeViewCandidate
        ? viewReconcilePlan(topViewMembersRef.current, rangeTarget.scopes, viewCounts)
        : null;
      setViewReconcile(planNow ? { view: topScope, requestKey, plan: planNow } : null);
      if (govCounts) {
        setCounts({
          open: govCounts.eventsOpen,
          closed: govCounts.eventsClosed,
          ...(typeof govCounts.eventsArchived === 'number' ? { archived: govCounts.eventsArchived } : {}),
        });
        /*
         * 进事件页 = 拉到了最新状态（2026-11-30 改）。
         *
         * 这里只推进「上次进页面时间」，**不再把内容当成已读**：
         * 内容已读按条记在 `seenUpdated`，否则进页面就把所有未读伪清掉，
         * 离开后红点再也亮不起来（或反之，取决于当初写哪一路）。
         *
         * 基线的 `fallback` 取**推进前**的上次访问时间：升级后第一次进来，
         * 能看到“上次访问以来”的变更；全新浏览器没有该值则退化为当前最新改动。
         */
        /*
         * 水位只推进**对账键自己那个库/视图**的 max（B-1 修复 2026-12-17；2026-12-18 补顶栏视图）：
         *   · 单库/视图（cacheScope 非空）：响应即该库的数据，原逻辑不变；
         *   · 多库 + 顶栏具体库：取 buckets 里顶栏库那一行，**绝不用聚合 max** ——
         *     把其他库的动态算进顶栏 scope 的侧栏红点才是原注释担心的污染；
         *   · 多库 + 顶栏命名视图：仅当 `planNow` 成立（未选视图成员无事件）时，
         *     用视图自身 counts 的聚合 eventsMaxUpdatedAt（与侧栏判据同源）；
         *     否则不对账视图键，红点按真实水位如实亮（宁可不灭，不误灭）。
         */
        const noticeKeyNow = noticeScopeKeyFor({
          multi: rangeTarget.kind === 'multi',
          targetScope: rangeTarget.kind === 'multi' ? null : rangeTarget.scope,
          pickedScopes: rangeTarget.kind === 'multi' ? rangeTarget.scopes : [],
          topScope,
          topIsView,
          viewReconciled: planNow !== null,
        });
        const seenMax = cacheScope
          ? (govCounts.eventsMaxUpdatedAt ?? 0)
          : (planNow
            ? planNow.seenMax
            : (govCounts.buckets?.find((b) => b.scope === topScope)?.eventsMaxUpdatedAt ?? 0));
        if (noticeKeyNow && seenMax > 0) {
          const priorVisit = readEventsSeenAt(noticeKeyNow);
          const nextFloor = ensureEventsFloor(noticeKeyNow, priorVisit > 0 ? priorVisit : seenMax);
          // floor state 只服务单库口径（多库的行级判定走 scopeFloors / readEventsFloor 现读）
          if (nextFloor > 0 && cacheScope) setFloor(nextFloor);
          writeEventsSeenAt(noticeKeyNow, seenMax);
        }
      }
      // 视图判定优先看列表响应（本页自己的请求），counts 仅作兜底
      const viewNow = Boolean(list.view ?? govCounts?.view);
      setIsViewScope(viewNow);
      /*
       * **两种模式都记**（#58）：`hasMore` / `total` 单库分支同样下发（后端单库 return
       * 里显式带 `hasMore: result.hasMore`），此前只在视图下保存，单库截断就没人管。
       * buckets / skipped / members 是视图专有字段，单库拿到的自然是空值。
       */
      setViewMeta({
        /*
         * 失败库取**两路并集**：列表端点与 counts 端点各自逐成员 try/catch，
         * 只显示列表那路会出现「页头数字少了、提示却说没失败」（#57 复审补漏）。
         */
        failed: govMergeFailed(govFailedMembers(list), govFailedMembers(govCounts)),
        skipped: list.skipped ?? [],
        truncated: list.truncated === true,
        hasMore: list.hasMore === true,
        total: list.total,
        members: list.members ?? [],
      });
      /*
       * 视图下深链只认 evt_ id（shortId 跨库撞号）。
       *
       * 2026-11-23：URL 里没有 `?event=`（典型是从别的页面点侧栏回来 —— 侧栏链接不带 query）
       * 时不再直接落到「列表第一条」，先回「上次看的那条」（按 scope 记在 localStorage）。
       * 否则右栏换成了另一条事件，用户会以为追问记录 / 分析卡丢了（真机复现见
       * `.debug/ask-gone-on-tab-switch-20261123/`）。记忆里那条已删 / 不在当前列表 → 仍回落第一条。
       */
      const aggregateNow = viewNow || isGrouped;
      const deepLinked = matchDeepLink(list.events, aggregateNow);
      const rememberedRaw = cacheScope ? readLastEventId(cacheScope) : null;
      const remembered = rememberedRaw ? findEventKey(list.events, rememberedRaw, !aggregateNow) : null;
      setActiveId((prev) => pickInitialEventId({
        current: prev,
        deepLinked,
        remembered,
        firstId: list.events[0]?.id ?? null,
      }));
    } catch (err) {
      if (seq !== listSeq.current) return;
      setMessage({ tone: 'err', text: (err as Error).message });
    } finally {
      // 只有「最后一次请求」能收掉转圈，否则中途的过期响应会提前把 loading 关掉
      if (seq === listSeq.current) setListLoading(false);
    }
  }, [
    requestScope, requestKey, cacheScope, isGrouped, status, keyword, typeFilter, matchDeepLink, findEventKey,
    // B-2（2026-12-18）：多库集合不变时切换顶栏 scope（视图 ↔ 成员库）也要重跑水位对账
    noticeViewCandidate, topScope, topIsView, topViewMembersKey,
  ]);

  useEffect(() => { void loadList(); }, [loadList]);

  /**
   * 记住「当前看的是哪条」：侧栏链接不带 query，切页回来全靠这份记忆恢复选中
   * （否则右栏会换成列表第一条，看着像追问记录丢了）。
   *
   * 只记非空值 —— 换库时 `selectEvent(null)` 是主动清空，不该覆盖上一个库的记忆
   * （key 已按 scope 分开，这里不写即可保留）。
   */
  useEffect(() => {
    if (cacheScope && activeId) rememberLastEventId(cacheScope, activeId);
  }, [cacheScope, activeId]);

  /** 兜底同步：首屏与深链的选中由 `loadList` 直接 `setActiveId`，不经过 `selectEvent` */
  useEffect(() => {
    activeIdRef.current = activeId;
  }, [activeId]);

  /**
   * 深链：选中后滚到可见（列表可能很长，右栏已切过去但左栏还停在别处）。
   *
   * 只滚一次：`activeId` 也会因用户点列表而变，若无条件滚，带 `?event=` 的页面上
   * 每次点选都会轻微跳一下。`deepLinkScrolled` 保证「深链定位」这件事只做一次。
   */
  const deepLinkScrolled = useRef(false);
  useEffect(() => {
    if (!entryDeepLink || !activeId || deepLinkScrolled.current) return;
    const el = document.querySelector(`[data-event-id="${activeId}"]`);
    if (!(el instanceof HTMLElement)) return; // 列表还没渲染出来，等下一轮
    deepLinkScrolled.current = true;
    el.scrollIntoView({ block: 'nearest' });
  }, [entryDeepLink, activeId]);

  /**
   * 深链指向的事件不在**进入页面时**的列表里。
   *
   * **只判一次**（2026-11-19 误报修复）：判完就置位 `deepLinkWarned`，之后用户怎么切筛选都不再走这里。
   * 旧实现只把「值」读一次、判定却随 `events` / `status` 反复重跑，于是：
   *   · 切到「会把这条事件排除掉」的那一档 → 列表里自然找不到它 → 误报「可能已被删除」（事件明明在）；
   *   · 切「未收口」更糟 → 旧兜底会 `setStatus('all')` 把用户刚选的筛选弹回去，而这一帧 `events`
   *     还是上一份（未收口）列表 → 紧接着就弹误报。两条路径均已在真机复现。
   * 默认筛选是「全部」，进入页面这份列表就是权威判据：找到即终结，找不到才提示。
   * ⚠️ 若将来把状态筛选写进 URL（进页面就可能不是「全部」），这份列表不再是权威判据，
   * 要改成「按未筛选的列表判定」，否则又会把「被筛掉」误报成「已删除」。
   */
  useEffect(() => {
    if (!entryDeepLink || deepLinkWarned.current || events.length === 0) return;
    deepLinkWarned.current = true;
    if (matchDeepLink(events, isViewScope || isGrouped)) return;
    /*
     * 不能只写「可能已被删除」：地址栏里的 `?event=` 是**库内** id（2026-11-19 起点选也会写回），
     * 换库 / 转发给用别的库的人都会走到这里，而事件其实一直在，只是不在当前库。
     * 把两种原因都写出来，别让人以为数据丢了。
     */
    setMessage({
      tone: 'err',
      text: isViewScope || isGrouped
        ? `未找到事件 ${entryDeepLink}：${isViewScope ? '视图下' : '多库展示下'}只支持按事件 id 定位（#N 在各库会重复），请改用事件 id 或切到具体知识库`
        : `未找到事件 ${entryDeepLink}：它可能已被删除，或不在当前知识库「${cacheScope ?? topScope}」中`,
    });
  }, [entryDeepLink, events, matchDeepLink, cacheScope, topScope, isViewScope, isGrouped]);

  /**
   * 操作提示自动收（2026-11-18）：成功 2.6s 自隐 —— 它已是 fixed 浮层、不占布局，
   * 但长期悬在右上角会挡视线。**失败不自动消失**：错误原因被自动收掉等于用户没看到。
   *
   * ★ 2026-12-09：已迁至统一提示出口，自动消失由 `toastQueue.ts` 的档位时长统一负责，
   *   本 effect 随之退役（原先的成功 2.6s / 错误不消失口径已由新出口接管）。
   */

  /** 当前右栏展示的是哪个事件（用于判断「这次 load 是不是换事件」；不放 state，避免多一次渲染） */
  const shownDetailId = useRef<string | null>(null);
  const detailSeq = useRef(0);

  const loadDetail = useCallback(async (id: string) => {
    const seq = ++detailSeq.current;
    let d: EventDetail;
    try {
      /*
       * 必须**先**取详情拿「事件所属库」，再用它读 refs —— 视图下两者不是同一个 scope，
       * 并行发出去会让 refs 请求带着视图名打在空目录上（旧实现是 Promise.all）。
       */
      /*
       * 详情优先用事件行上的所属库：单库/视图/多库下它都准确，且多库时不必扫全部成员；
       * 列表里找不到（如筛选后仍保留选中、跨库深链兜底）才退回当前请求目标（多库由后端展开查找）。
       */
      const scopeHint = eventsRef.current.find((e) => e.id === id)?.scope;
      d = await getEventDetail(scopeHint ?? requestScope, id);
    } catch (err) {
      if (seq !== detailSeq.current) return;
      setMessage({ tone: 'err', text: (err as Error).message });
      return;
    }
    if (seq !== detailSeq.current) return;
    /*
     * refs 失败不连累详情：旧实现两条都成功才写 state，一次 refs 报错就让详情整块停在旧值
     * —— 手动刷新时最需要它的场景（结论 / 阶段都变了）反而什么都不更新。
     * 但两条仍要**在同一次提交里一起写**：只先写详情会留出一帧「B 的详情 + A 的参考文档」
     * （切事件时 A 的列表还没被覆盖），跨事件串数据比晚几十毫秒更糟。
     */
    let refs: RefItem[] | null = null;
    let refsError: unknown = null;
    try {
      refs = (await listRefs(d.scope, id)).refs;
    } catch (err) {
      refsError = err;
    }
    if (seq !== detailSeq.current) return;
    /*
     * 换事件时若 refs 读不到，**宁可清空也不能挂着上一个事件的文档**：
     * 详情已换成 B、列表还是 A 的，「参考文档」里点开就是别人的文档。
     * 用 ref 记当前展示的事件 id（放进依赖会让 loadDetail 每次详情变更都重建 → effect 死循环）。
     */
    const switchingEvent = shownDetailId.current !== null && shownDetailId.current !== d.event.id;
    shownDetailId.current = d.event.id;
    setDetail(d);
    if (refs) setRefs(refs);
    else if (switchingEvent) setRefs([]);
    if (refsError) setMessage({ tone: 'err', text: (refsError as Error).message });
  }, [requestScope]);

  /**
   * 工作区创建 / 更新后刷新详情（S-07）：AI 分析启动成功、追问终态、沉淀状态跃迁时调用。
   * 只重拉当前 active 的事件详情，不改变既有 analysis 更新通道。
   */
  const reloadDetail = useCallback((): void => {
    if (activeIdRef.current) void loadDetail(activeIdRef.current);
  }, [loadDetail]);

  /**
   * 刷新左侧列表（2026-11-20：刷新按钮归属列表，放回列表区，不再占页头）。
   *
   * 四件事一起做：重取列表 → 已选中时顺带刷新详情 → **详情子树的内部数据一起重拉**
   * → 至少转 600ms 再复位。最后一件事是为了让点击有可见反馈：本地请求常 30~80ms 返回，
   * `listLoading` 只活一两帧，用户会以为按钮没反应。
   */
  const refreshList = useCallback((): void => {
    if (refreshTimer.current) window.clearTimeout(refreshTimer.current);
    setRefreshing(true);
    // 与详情请求并行走：追问记录等子组件不等 loadDetail 返回就能发起自己的重拉
    setDetailReload((n) => n + 1);
    const startedAt = Date.now();
    void (async () => {
      try {
        await loadList();
        /*
         * 详情不跟着刷会让人以为「刷了还是旧的」：列表里的标题变了、右栏还停在旧阶段。
         * 只在已有选中时刷，避免首次进页面并发两条同样的详情请求。
         */
        if (activeId) await loadDetail(activeId);
      } finally {
        const rest = Math.max(0, 600 - (Date.now() - startedAt));
        refreshTimer.current = window.setTimeout(() => setRefreshing(false), rest);
      }
    })();
  }, [loadList, loadDetail, activeId]);

  /** 卸载时清掉「最短转圈」计时器：600ms 内切走页面不该留一个悬空 setTimeout */
  useEffect(() => () => {
    if (refreshTimer.current) window.clearTimeout(refreshTimer.current);
  }, []);

  useEffect(() => {
    setDelConfirm(false);
    setDescEdit({ open: false, draft: '', saving: false });
    // 切事件必须一起清：否则 A 的预期效果草稿会挂到 B 的编辑框里（两区各自独立，漏一个就串数据）
    setExpectEdit({ open: false, draft: '', saving: false });
    if (activeId) void loadDetail(activeId);
    else { setDetail(null); setRefs([]); }
  }, [activeId, loadDetail]);

  /**
   * 详情新鲜度轮询（走查 #1）。
   *
   * 为什么不能复用上面那个 4s 轮询：它只拉 `events/running`（进程内标记），
   * 而**外部上传结论（MCP `ki_event_edit`）根本不经过站内分析器**，标记永远不变，
   * 于是"AI 已经传了结论、人盯着页面却什么也没发生"—— 再传一次还会覆盖（`overwritten=true`）。
   *
   * 做法：每 8s 拉一次**只读、极轻**的 `getEventAnalysis`（读一个 JSON 文件），
   * 只在 `draft.runId` 变化时整条刷新详情（runId 变了 = 换了一版结论）。
   * 首轮只建立基线不刷新，避免进页面就多打一条详情请求；隐藏标签页跳过。
   */
  useEffect(() => {
    /*
     * 切事件也必须重建基线：否则会拿上一条事件的签名与新事件比对，
     * 首次 check 就判成"变了"，白白多刷一次详情（还可能是别人的结论）。
     */
    detailSigRef.current = undefined;
    if (!activeId) return undefined;
    let alive = true;
    /** 签名 = 结论版本 + 已确认位置数：两者任一变化都意味着页面该刷新 */
    const sigOf = (a: { draft?: { runId?: string } | null; confirmed?: unknown[] } | null): string =>
      `${a?.draft?.runId ?? ''}:${a?.confirmed?.length ?? 0}`;
    const check = async (): Promise<void> => {
      if (typeof document !== 'undefined' && document.hidden) return;
      try {
        const latest = await getEventAnalysis(eventScope, activeId);
        if (!alive) return;
        const nextSig = sigOf(latest);
        if (detailSigRef.current === undefined) {
          detailSigRef.current = nextSig;
          return;
        }
        if (nextSig !== detailSigRef.current) {
          detailSigRef.current = nextSig;
          await loadDetail(activeId);
        }
      } catch {
        // 轮询失败不打扰用户：下一轮会重试
      }
    };
    void check();
    const timer = window.setInterval(() => { void check(); }, 8000);
    const onVisible = (): void => { if (!document.hidden) void check(); };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      alive = false;
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [eventScope, activeId, loadDetail]);

  /*
   * 切事件后右栏回到顶部（2026-11-19）：`--noscroll` 下右栏是独立滚动容器，
   * 不回顶就会停在上一条的滚动位置，看着像「点了没反应」。
   * 2026-12-30（事件 #30）：高亮也同步回到「概要」，不留上一条事件的 Tab。
   */
  useEffect(() => {
    const el = detailPaneRef.current;
    if (el) el.scrollTop = 0;
    setDetailTab('summary');
    /* 空分区判定也随事件复位：否则会残留上一事件的置灰状态（等详情回来 MutationObserver 再判） */
    setEmptyDetailSections({ code: false, ai: false });
  }, [activeId]);

  // 分析进度轮询已下沉到 AiAnalyzePanel（1.5s，单一真源）；页面不再持有轮询

  const active = useMemo(() => events.find((e) => e.id === activeId) ?? detail?.event ?? null, [events, activeId, detail]);

  /**
   * 详情五 Tab 的滚动容器（事件 #30）：桌面 `--noscroll` 下 `.gov-pane--flat` 自己滚；
   * ≤1080 单列时它不再滚，换成整页的 `.ki-content` 滚 —— 两处都按实际可滚动者算。
   */
  const pickDetailScroller = useCallback((): HTMLElement | null => {
    const pane = detailPaneRef.current;
    if (!pane) return null;
    if (pane.scrollHeight > pane.clientHeight + 1) return pane;
    const outer = document.querySelector('.ki-content');
    if (outer instanceof HTMLElement && outer.scrollHeight > outer.clientHeight + 1) return outer;
    return pane;
  }, []);

  /** 点击定位 Tab：滚到对应分区锚点（顶部吸顶 hero 的高度要扣掉，分区标题才不被盖住） */
  const jumpDetailTab = useCallback((key: DetailTabKey): void => {
    setDetailTab(key);
    const pane = detailPaneRef.current;
    const anchor = pane?.querySelector<HTMLElement>(`[data-detail-section="${key}"]`);
    const scroller = pickDetailScroller();
    if (!anchor || anchor.getClientRects().length === 0 || !scroller) return;
    const hero = pane?.querySelector('.gov-detail-hero');
    const heroH = hero instanceof HTMLElement ? hero.getBoundingClientRect().height : 0;
    /* 吸顶 hero 贴在滚动容器的 padding 之后（.ki-content 窄屏有 16px 内距），一起扣掉 */
    const padTop = parseFloat(window.getComputedStyle(scroller).paddingTop) || 0;
    const delta = anchor.getBoundingClientRect().top - scroller.getBoundingClientRect().top - heroH - padTop;
    const reduce = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false;
    detailJumpLockRef.current = Date.now() + 700;
    scroller.scrollTo({ top: Math.max(0, scroller.scrollTop + delta), behavior: reduce ? 'auto' : 'smooth' });
  }, [pickDetailScroller]);

  /*
   * 当前分区自动高亮（事件 #30）：监听实际滚动容器，取「顶边已越过分区锚点的最后一个」；
   * 滚到底强制高亮末分区（同 demo 的 sync —— 最后一段短时也能选到「文档」）。
   */
  useEffect(() => {
    const pane = detailPaneRef.current;
    if (tab !== 'list' || !activeId || !pane) return undefined;
    const allAnchors = Array.from(pane.querySelectorAll<HTMLElement>('[data-detail-section]'));
    if (allAnchors.length === 0) return undefined;
    /* 空分组的 Tab 已置灰：它们不参与高亮（滚过空白区时不该高亮一个点不动的 Tab）；
       display:none 的（空分区 / 详情未挂载完）也不参与，否则 getBoundingClientRect 全 0 会让高亮落到末分区 */
    const disabledKeys = new Set<string>();
    if (emptyDetailSections.code) disabledKeys.add('code');
    if (emptyDetailSections.ai) disabledKeys.add('ai');
    const anchors = allAnchors.filter((el) => (
      !disabledKeys.has(el.dataset.detailSection ?? '') && el.getClientRects().length > 0
    ));
    if (anchors.length === 0) return undefined;
    let frame = 0;
    const sync = (): void => {
      const scroller = pickDetailScroller();
      if (!scroller) return;
      const hero = pane.querySelector('.gov-detail-hero');
      const heroH = hero instanceof HTMLElement ? hero.getBoundingClientRect().height : 0;
      /* 与 jumpDetailTab 同一口径：吸顶 hero 贴在滚动容器 padding 之后 */
      const padTop = parseFloat(window.getComputedStyle(scroller).paddingTop) || 0;
      const top = scroller.getBoundingClientRect().top + heroH + padTop;
      let key = (anchors[0]?.dataset.detailSection ?? 'summary') as DetailTabKey;
      anchors.forEach((el) => {
        if (el.getBoundingClientRect().top <= top + 2) key = el.dataset.detailSection as DetailTabKey;
      });
      if (scroller.scrollTop > 0 && scroller.scrollTop + scroller.clientHeight >= scroller.scrollHeight - 2) {
        key = (anchors[anchors.length - 1]?.dataset.detailSection ?? key) as DetailTabKey;
      }
      setDetailTab((cur) => (cur === key ? cur : key));
    };
    const onScroll = (): void => {
      if (Date.now() < detailJumpLockRef.current) return;
      if (frame !== 0) return;
      frame = window.requestAnimationFrame(() => { frame = 0; sync(); });
    };
    const targets: HTMLElement[] = [pane];
    const outer = document.querySelector('.ki-content');
    if (outer instanceof HTMLElement && outer !== pane) targets.push(outer);
    targets.forEach((el) => el.addEventListener('scroll', onScroll, { passive: true }));
    window.addEventListener('resize', onScroll);
    sync();
    return () => {
      if (frame !== 0) window.cancelAnimationFrame(frame);
      targets.forEach((el) => el.removeEventListener('scroll', onScroll));
      window.removeEventListener('resize', onScroll);
    };
  /*
   * 依赖必须含 tab 与 active?.id：切「事件类型」再切回时详情 DOM 会整块重建（activeId 没变）、
   * 新建事件时 activeId 先变而 active 稍后才出现在列表里 —— 少了这两个信号，effect 不重跑，
   * 监听/锚点/容器会停在已卸载的旧节点上（2026-12-30 T2 独立审查发现的阻塞项）。
   */
  }, [tab, activeId, active?.id, pickDetailScroller, emptyDetailSections]);

  /*
   * 「代码与问题」「AI 分析与沉淀」两组的卡都是「无数据整卡不渲染」：
   * 容器里子节点为空 = 该分组无内容 → 对应 Tab 直接置灰（2026-12-30 用户反馈，不再显示空态提示）。
   * 用 MutationObserver 盯住两个锚点容器：子卡（异步）挂载 / 卸载时同步；若当前高亮恰在这个 Tab 上则回到「概要」。
   * 只在「当前事件的详情已到」后判空（detail.event.id === active.id，同 activeCommits 守卫）——
   * 否则切事件那一帧 / 详情请求失败时会把 Tab 误置灰。
   */
  useEffect(() => {
    const codeEl = detailCodeSecRef.current;
    const aiEl = detailAiSecRef.current;
    if (tab !== 'list' || !activeId || !active || !codeEl || !aiEl) return undefined;
    if (detail?.event.id !== active.id) return undefined;
    const sync = (): void => {
      const code = codeEl.childElementCount === 0;
      const ai = aiEl.childElementCount === 0;
      setEmptyDetailSections((prev) => (prev.code === code && prev.ai === ai ? prev : { code, ai }));
      setDetailTab((cur) => ((cur === 'code' && code) || (cur === 'ai' && ai) ? 'summary' : cur));
    };
    sync();
    const mo = new MutationObserver(sync);
    mo.observe(codeEl, { childList: true });
    mo.observe(aiEl, { childList: true });
    return () => mo.disconnect();
  }, [tab, activeId, active?.id, detail]);
  /**
   * 渲染期闸门：只有「打开时记录的事件」仍是当前事件，面板才渲染。
   * 切事件时这一帧就为 false —— 子组件不会再拿新事件跑一次 start（后台化后不会被 abort 兜住）。
   */
  const findPanelOpen = findRefOpen && findRefEventId !== null && findRefEventId === active?.id;
  findRefOpenRef.current = findPanelOpen;

  /*
   * 从磁盘读回上次「AI 查找」的结论（2026-11-19）。
   *
   * ⚠️ 两个"不许清空"的坑（真机踩过）：
   *   · `loadDetail` 过程中 `active` 会短暂为空 → 旧实现立刻置 null，刚固定的总结当场消失；
   *   · 接口失败（daemon 未重启时 404）→ 旧实现也置 null，等于"存过但看不见"。
   * 现在只在**明确读到空**时才清，其余保留已有值。
   */
  useEffect(() => {
    const id = active?.id;
    if (!id) return; // 切换中：保留上一份，等新 id 到了再覆盖
    let alive = true;
    void getFindSummary(eventScope, id)
      .then((r) => {
        if (!alive) return;
        const last = r.lastFind;
        setFindSummary(last
          ? {
            summary: last.summary,
            ...(last.uncertainties ? { uncertainties: last.uncertainties } : {}),
            ...(last.origin ? { origin: last.origin } : {}),
          }
          : null);
      })
      .catch(() => { /* 读失败保留现有值，不清空 */ });
    return () => { alive = false; };
    /*
     * `detailReload`：点刷新时连这份结论一起重读 —— 它落在磁盘上，
     * 别的标签页刚固定过总结时，只有重新读才看得见。
     */
  }, [active?.id, eventScope, detailReload]);

  /*
   * 后台查找恢复（2026-12-10）：从别的页面回来 / 刷新 / 另一标签页刚发起时，
   * 运行态还在跑 → 自动展开面板接着看进度（不重跑，服务端会返回同一 runId）。
   * 已完成的不自动弹面板（避免每次进事件都被候选挡住），走总结卡上的「查看候选」。
   *
   * 刻意不跟 `detailReload`：用户主动收起面板后，点一次刷新/加一篇引用不该又把面板顶开。
   */
  useEffect(() => {
    const id = active?.id;
    if (!id) return;
    let alive = true;
    void getFindStatus(eventScope, id, { meta: true })
      .then((r) => {
        if (!alive) return;
        if (r.find?.status === 'running' && !findRefOpenRef.current) {
          setFindRefEventId(id);
          setFindMode('resume');
          setFindRefOpen(true);
        }
      })
      .catch(() => { /* 读失败不影响页面；用户点「AI 查找」会重新走 start */ });
    return () => { alive = false; };
  }, [active?.id, eventScope]);
  const activeAnalysis = detail?.event.id === active?.id ? (detail?.analysis ?? null) : null;
  /**
   * 提交记录 / Issue 列表（REQ-20261215-003）：只从 detail 取 —— active 可能来自列表项
   * （events.find 优先），列表 DTO 不含这两个字段；用 detail.event.id === active.id 守卫防串事件。
   */
  const activeWorkspace = detail?.event.id === active?.id ? (detail?.workspace ?? null) : null;
  const activeCommits = detail?.event.id === active?.id ? detail?.commits : undefined;
  const activeIssues = detail?.event.id === active?.id ? detail?.issues : undefined;
  /**
   * 点开事件 = 看过这次结果（2026-11-20）：把当前 draft 的 runId 记进 localStorage，
   * 列表行上的「分析完成」随即消失。只认 runId —— 重新分析后徽标会再次出现。
   *
   * 2026-11-30：写完广播一次，侧栏红点即时重算（事件页内也显示红点）。
   */
  const activeAnalysisRunId = activeAnalysis?.draft?.runId ?? null;
  useEffect(() => {
    const eventId = active?.id;
    if (!eventId || !activeAnalysisRunId) return;
    if (seenAnalysis[eventId] === activeAnalysisRunId) return;
    const next = { ...seenAnalysis, [eventId]: activeAnalysisRunId };
    persistSeenAnalysis(next);
    setSeenAnalysis(next);
    if (noticeScopeKey) notifyEventsReadChanged(noticeScopeKey);
  }, [active?.id, activeAnalysisRunId, seenAnalysis, noticeScopeKey]);

  /**
   * 追问结果已读（2026-11-23）：点开事件即记为看过，行上「追问完成」随即消失。
   * 只认 `turnId`（再追问一次是新的 turn，徽标会重新出现）；失败没有 turn，
   * 用 `failed:<at>` 当键 —— 否则失败徽标永远消不掉。
   */
  const activeAskDone = active?.id ? finishedAsks[active.id] : undefined;
  const activeAskSeenKey = activeAskDone ? finishedAskSeenKey(activeAskDone) : null;
  useEffect(() => {
    const eventId = active?.id;
    if (!eventId || !activeAskSeenKey) return;
    if (seenAsk[eventId] === activeAskSeenKey) return;
    const next = { ...seenAsk, [eventId]: activeAskSeenKey };
    persistSeenAsk(next);
    setSeenAsk(next);
    if (noticeScopeKey) notifyEventsReadChanged(noticeScopeKey);
  }, [active?.id, activeAskSeenKey, seenAsk, noticeScopeKey]);

  /**
   * 沉淀结果已读（2026-12-09）：点开事件即记为看过，行上「已沉淀 / 沉淀失败」随即消失。
   * 只认 sink `runId`（重新沉淀会换 runId）；与分析/追问分开存。
   * 运行中打开详情时，等这一轮收尾进入 finishedSinks 后同样记已读（用户已经看到结果区）。
   */
  const activeSinkDone = active?.id ? finishedSinks[active.id] : undefined;
  useEffect(() => {
    const eventId = active?.id;
    const runId = activeSinkDone?.runId;
    if (!eventId || !runId || !isNoticeSinkStatus(activeSinkDone?.status)) return;
    if (seenSink[eventId] === runId) return;
    const next = { ...seenSink, [eventId]: runId };
    persistSeenSink(next);
    setSeenSink(next);
    if (noticeScopeKey) notifyEventsReadChanged(noticeScopeKey);
  }, [active?.id, activeSinkDone?.runId, activeSinkDone?.status, seenSink, noticeScopeKey]);

  // 切事件先清空概要卡的沉淀 pill；新卡片加载后会重新回传
  useEffect(() => {
    setSinkState(null);
  }, [active?.id]);
  const handleSinkStateChange = useCallback((next: { status: SinkStatus; mode: 'manual' | 'auto' } | null): void => {
    setSinkState((prev) => {
      if (!next) return prev === null ? prev : null;
      // 轮询每次都会回传新对象：状态与模式没变时返回原引用，避免整页无谓重渲染
      if (prev?.status === next.status && prev?.mode === next.mode) return prev;
      return { status: next.status, mode: next.mode };
    });
  }, []);

  /**
   * 内容变更已读（2026-11-30）：**详情真正呈现的那一条**才算看到（含自动选中 / 深链）。
   *
   * 与「上次进页面时间」严格分开：进页面本身不写这里，只有这条被打开才前进 ——
   * 这是「进页面红点假消失、切走又亮」的修复点。
   */
  const activeUpdatedAt = active?.updatedAt ?? 0;
  useEffect(() => {
    const eventId = active?.id;
    if (!eventId || activeUpdatedAt <= 0) return;
    if ((seenUpdated[eventId] ?? 0) >= activeUpdatedAt) return;
    const next = { ...seenUpdated, [eventId]: activeUpdatedAt };
    persistSeenUpdated(next);
    setSeenUpdated(next);
    if (noticeScopeKey) notifyEventsReadChanged(noticeScopeKey);
  }, [active?.id, activeUpdatedAt, seenUpdated, noticeScopeKey]);

  /**
   * 显式多库（≥2 库）：每库内容未读用**事件所属库自己的 floor**（不拿顶栏 scope 的）。
   * 单库 / 命名视图沿用现有单一 floor 口径。
   */
  const scopeFloors = useMemo(() => {
    if (cacheScope) return null;
    const map = new Map<string, number>();
    for (const e of events) {
      const sc = e.scope ?? '';
      if (sc && !map.has(sc)) map.set(sc, readEventsFloor(sc));
    }
    return map;
  }, [cacheScope, events]);

  /**
   * 行级未读与内容未读计数（2026-11-30）。
   *
   * 四路任一成立即该行未读：内容版本（`updatedAt`）、分析结论、追问结果、沉淀结果。
   * 侧栏只拿得到 counts / running，拿不到事件列表，所以「内容未读」单独计数缓存给它；
   * 分析/追问/沉淀侧栏自己按 `finished` / `finishedAsks` / `finishedSinks` 判，不在这里重复算。
   */
  const unread = useMemo(() => {
    const ids = new Set<string>();
    let content = 0;
    if (!storageOk) return { ids, content };
    for (const e of events) {
      const done = finishedRuns[e.id] ?? null;
      const ask = finishedAsks[e.id] ?? null;
      const sink = finishedSinks[e.id] ?? null;
      const evFloor = scopeFloors ? (scopeFloors.get(e.scope ?? '') ?? 0) : floor;
      if (isContentUnread(e.updatedAt, evFloor, seenUpdated[e.id])) content += 1;
      if (hasEventUnread({
        updatedAt: e.updatedAt,
        floor: evFloor,
        seenUpdatedAt: seenUpdated[e.id],
        analysis: done,
        seenAnalysisRunId: seenAnalysis[e.id],
        ask,
        seenAskKey: seenAsk[e.id],
        sink,
        seenSinkRunId: seenSink[e.id],
      })) ids.add(e.id);
    }
    return { ids, content };
  }, [events, floor, scopeFloors, seenUpdated, finishedRuns, seenAnalysis, finishedAsks, seenAsk, finishedSinks, seenSink, storageOk]);
  /**
   * 多库下顶栏 scope 自己的内容未读数（B-1 修复；2026-12-18 补顶栏命名视图）：
   *   · 顶栏是具体库：只数 `scope===topScope` 的行，floor 用顶栏库自己的基线；
   *   · 顶栏是命名视图（`noticeMemberSet` 非空 = `viewReconcilePlan` 成立）：只数属于
   *     参与对账的视图成员的行，每行基线取 `max(视图 floor, 成员库自己的 floor)`
   *     （`viewRowFloor` / `countViewContentUnread`）：
   *       - 只在视图下用过的用户，成员库 floor=0，必须兜到视图 floor（否则
   *         `isContentUnread(updatedAt, 0)` 恒 false → 未读数被误写成 0、红点误灭）；
   *       - 中途切单库看过该库时，成员 floor 更大，取较大值保留已读确认。
   * 聚合值绝不写进顶栏键。单库/视图返回 null，走原 `unread.content` 口径。
   */
  const topScopeContentUnread = useMemo(() => {
    if (cacheScope || !noticeScopeKey || !storageOk) return null;
    const fl = readEventsFloor(noticeScopeKey);
    if (noticeMemberSet) {
      return countViewContentUnread(events, noticeMemberSet, fl, scopeFloors, seenUpdated, isContentUnread);
    }
    let c = 0;
    for (const e of events) {
      const sc = e.scope ?? '';
      if (sc !== noticeScopeKey) continue;
      if (isContentUnread(e.updatedAt, scopeFloors?.get(sc) ?? fl, seenUpdated[e.id])) c += 1;
    }
    return c;
  }, [cacheScope, noticeScopeKey, noticeMemberSet, storageOk, events, scopeFloors, seenUpdated]);
  useEffect(() => {
    if (!noticeScopeKey || !storageOk || !listLoaded) return;
    const content = cacheScope ? unread.content : topScopeContentUnread;
    if (content === null) return;
    writeEventsUnreadCount(noticeScopeKey, content);
    notifyEventsReadChanged(noticeScopeKey);
  }, [cacheScope, noticeScopeKey, storageOk, listLoaded, unread.content, topScopeContentUnread]);

  /**
   * 全部标记已读：只作用于**当前已加载列表**（>100 截断与筛选之外的不动），
   * 分析/追问标记当前已知的全部结果。
   *
   * **不前进首访基线**（2026-11-30 质疑修正）：基线是“历史一律已读”的兜底，
   * 若把它推到当前列表的最新时间，会把被筛选/截断挡住的、更早的未读静默吞掉。
   * 只写按条已读，隐藏的未读下次取消筛选仍会如实出现。
   */
  const markAllRead = (): void => {
    if (!storageOk) return;
    const nextUpdated = { ...seenUpdated };
    for (const e of events) {
      const at = e.updatedAt ?? 0;
      if (at <= 0) continue;
      nextUpdated[e.id] = Math.max(nextUpdated[e.id] ?? 0, at);
    }
    const nextAnalysis = { ...seenAnalysis };
    for (const [id, run] of Object.entries(finishedRuns)) nextAnalysis[id] = run.runId;
    const nextAsk = { ...seenAsk };
    for (const [id, ask] of Object.entries(finishedAsks)) nextAsk[id] = finishedAskSeenKey(ask);
    const nextSink = { ...seenSink };
    for (const [id, sink] of Object.entries(finishedSinks)) {
      if (isNoticeSinkStatus(sink.status)) nextSink[id] = sink.runId;
    }
    persistSeenUpdated(nextUpdated);
    persistSeenAnalysis(nextAnalysis);
    persistSeenAsk(nextAsk);
    persistSeenSink(nextSink);
    setSeenUpdated(nextUpdated);
    setSeenAnalysis(nextAnalysis);
    setSeenAsk(nextAsk);
    setSeenSink(nextSink);
    /*
     * 先写 0 再广播：state 更新后的计数 effect 还会再写一次，但侧栏可能在这一帧
     * 就被广播唤醒，读到旧计数会短暂保持亮着。
     *
     * 门控用 noticeScopeKey（B-1 修复）：多库下本按钮同样把顶栏库的行标了已读，
     * 顶栏键也要清零并广播，否则「全部标记已读」后红点仍亮。
     */
    if (noticeScopeKey) {
      writeEventsUnreadCount(noticeScopeKey, 0);
      notifyEventsReadChanged(noticeScopeKey);
    }
    setMessage({ tone: 'ok', text: '已把当前列表标记为已读' });
  };
  const type = useMemo(() => {
    if (!active) return null;
    const scoped = active.scope
      ? types.find((t) => t.scope === active.scope && t.id === active.typeId)
      : undefined;
    return scoped ?? types.find((t) => t.id === active.typeId) ?? null;
  }, [types, active]);

  /**
   * 视图模式下同一类型在每个成员库各有一份（内置 `id` 相同，`typeKey=scope:id` 不同）：
   * tab 必须按**名称**去重，否则 4 个类型会渲染成 7 个 tab，且同名项同时高亮
   * （`aria-pressed` 用裸 id 判断时，两个 `et_1` 都为 true）。2026-11-23 真机走查发现。
   */
  const typeTabs = useMemo(() => {
    const seen = new Set<string>();
    return types.filter((t) => {
      if (seen.has(t.name)) return false;
      seen.add(t.name);
      return true;
    });
  }, [types]);

  /** 多库分组下的类型筛选选项：按类型名去重（跨库同名类型合并） */
  const multiTypeNames = useMemo(() => {
    if (!isGrouped) return [];
    const seen = new Set<string>();
    const out: string[] = [];
    for (const t of types) {
      if (seen.has(t.name)) continue;
      seen.add(t.name);
      out.push(t.name);
    }
    return out;
  }, [isGrouped, types]);

  /** 选中键统一取 `typeKey ?? id`：后端只为视图模式补 typeKey，单库回退裸 id */
  const selectedType = useMemo(
    () => types.find((t) => (t.typeKey ?? t.id) === selectedTypeId) ?? typeTabs[0] ?? null,
    [types, typeTabs, selectedTypeId],
  );

  /**
   * 行内保存：demo 里点一下即生效，没有「保存」按钮。
   * 每次都用**最新 revision**发 PATCH（同一类型连点两次也要成立，否则第二次 409）。
   */
  const patchType = async (mutate: (stages: StagePatch[], type: EventTypeView) => {
    stages?: StagePatch[];
    terminalAction?: 'keep' | 'trash';
    /**
     * 描述：`undefined` = 不改；空串 = 清除。
     * 必须用 `!== undefined` 判断 —— 把空串当「没传」会让用户永远清不掉描述。
     */
    description?: string;
    /** 自动归档天数（REQ-20261228-002）：`undefined` = 不改；null = 关闭；1~365 整数 */
    archiveAfterDays?: number | null;
  }): Promise<void> => {
    if (!selectedType || !singleWriteScope) return;
    /*
     * 取最新 revision 用裸 id 反查：这里只在**可写**场景走到，而视图/多库聚合的写是全禁的
     * （按钮已禁用 + 后端 409），因此不存在「命中另一个库的同名类型」的问题。
     */
    const latest = types.find((t) => t.id === selectedType.id) ?? selectedType;
    const base: StagePatch[] = latest.stages.map((st) => ({
      key: st.key,
      name: st.name,
      visibility: st.visibility,
      ...(st.disabled ? { disabled: true } : {}),
    }));
    const patch = mutate(base, latest);
    await run(async () => {
      const res = await updateEventType(singleWriteScope, latest.id, {
        revision: latest.revision,
        ...(patch.stages ? { stages: patch.stages } : {}),
        ...(patch.terminalAction ? { terminalAction: patch.terminalAction } : {}),
        ...(patch.description !== undefined ? { description: patch.description } : {}),
        ...(patch.archiveAfterDays !== undefined ? { archiveAfterDays: patch.archiveAfterDays } : {}),
      });
      return `「${res.type.name}」已更新`;
    });
  };

  /** 保存类型级自动归档天数（Enter 与「保存」按钮共用；留空 = 关闭） */
  const saveArchiveDays = (): void => {
    if (archiveDaysDraft === null) return;
    const raw = archiveDaysDraft.trim();
    const value = raw === '' ? null : Number(raw);
    if (value !== null && (!Number.isInteger(value) || value < 1 || value > 365)) {
      setMessage({ tone: 'err', text: '自动归档天数必须是 1~365 的整数，留空表示关闭' });
      return;
    }
    setArchiveDaysDraft(null);
    void patchType(() => ({ archiveAfterDays: value }));
  };

  /** 删除类型：内置不可删；仍有事件在用时服务端返回 TYPE_IN_USE */
  const removeType = async (): Promise<void> => {
    if (!selectedType || !singleWriteScope) return;
    const target = selectedType;
    const targetScope = singleWriteScope;
    await run(async () => {
      const res = await fetch(
        `/api/governance/event-types/${encodeURIComponent(target.id)}?scope=${encodeURIComponent(targetScope)}`,
        { method: 'DELETE' },
      );
      const payload = await res.json().catch(() => ({})) as { ok?: boolean; error?: string };
      if (!res.ok || payload.ok === false) throw new Error(payload.error ?? `HTTP ${res.status}`);
      setSelectedTypeId(null);
      return `已删除类型「${target.name}」`;
    });
  };

  const run = async (fn: () => Promise<string>): Promise<void> => {
    setBusy(true);
    /*
     * ★ 2026-12-09 语义变化：提示迁到统一出口后，每次操作**新增一条**（不再覆盖旧的）。
     *   队列最多 3 条、错误不被成功顶掉 —— 所以这里不再需要「不先 setMessage(null)」的顾虑。
     *
     * ★ 刷新阶段失败**不再弹错误**（challenger 质疑 #4）：
     *   `fn()` 已成功时提示已经给出（如「已删除类型 X」），紧随的 `loadList` / `loadDetail`
     *   若失败再弹一条 danger，同屏会出现「成功 + 失败」两条矛盾提示，用户会以为操作失败。
     *   刷新失败只影响列表/详情是否最新，列表下次轮询或手动刷新会自愈。
     */
    try {
      setMessage({ tone: 'ok', text: await fn() });
      try {
        await loadList();
        // 读 ref 而不是闭包里的 activeId：删除事件后它已被清空，不能再拿旧 id 去查
        if (activeIdRef.current) await loadDetail(activeIdRef.current);
      } catch {
        /* 刷新失败不覆盖已给出的成功提示（见上方注释） */
      }
    } catch (err) {
      const code = err instanceof GovernanceApiError && err.code ? `[${err.code}] ` : '';
      setMessage({ tone: 'err', text: `${code}${(err as Error).message}` });
    } finally {
      setBusy(false);
    }
  };

  /**
   * 批量操作执行器（REQ-20261228-002）：调 `POST /governance/events/batch`，
   * 汇总成功/失败逐条回报；单条失败不影响其余。
   */
  const execBatch = async (action: EventBatchAction, targets: EventView[], planHashes?: Map<string, string>): Promise<string> => {
    const allItems = targets.map((e) => ({
      scope: e.scope ?? eventScope,
      id: e.id,
      ...(planHashes?.get(rowKeyOf(e)) ? { planHash: planHashes.get(rowKeyOf(e))! } : {}),
    }));
    /*
     * 服务端单次上限 100 条（EVENT_BATCH_MAX_ITEMS）：全选超过 100 时分片串行请求，
     * 每片独立回报并合并，避免整批被拒且选区锁死。
     */
    const chunks: typeof allItems[] = [];
    for (let i = 0; i < allItems.length; i += 100) chunks.push(allItems.slice(i, i + 100));
    const merged = { action, results: [] as Awaited<ReturnType<typeof runEventBatch>>['results'], succeeded: 0, failed: 0, sinkQueued: 0 };
    for (const chunk of chunks) {
      const r = await runEventBatch(action, chunk);
      merged.results.push(...r.results);
      merged.succeeded += r.succeeded;
      merged.failed += r.failed;
      merged.sinkQueued += r.sinkQueued ?? 0;
    }
    const res = merged;
    const label = BATCH_ACTION_LABEL[action];
    const skipCount = res.results.filter((r) => r.ok && r.skipped).length;
    const failed = res.results.filter((r) => !r.ok);
    const parts = [`批量${label}完成：成功 ${res.succeeded - skipCount} 条`];
    if (skipCount > 0) parts.push(`跳过/无需操作 ${skipCount} 条`);
    if (failed.length > 0) {
      const first = failed[0];
      parts.push(`失败 ${failed.length} 条（${first.shortId ? `#${first.shortId} ` : ''}${first.code ? `[${first.code}] ` : ''}${first.error ?? ''}${failed.length > 1 ? ' 等' : ''}）`);
    }
    if (action === 'close' && (res.sinkQueued ?? 0) > 0) parts.push(`${res.sinkQueued} 条 AI 沉淀排队中`);
    if (action === 'delete') {
      const sum = res.results.reduce((acc, r) => {
        if (r.ok && r.affected) {
          acc.retained += r.affected.retained;
          acc.trashed += r.affected.trashed;
          acc.blocked += r.affected.blocked;
          acc.unlinked += r.affected.unlinked;
        }
        return acc;
      }, { retained: 0, trashed: 0, blocked: 0, unlinked: 0 });
      if (sum.retained + sum.trashed + sum.blocked + sum.unlinked > 0) {
        const docs = [`保留 ${sum.retained} 篇`, `进回收站 ${sum.trashed} 篇`];
        if (sum.blocked > 0) docs.push(`转屏蔽 ${sum.blocked} 篇`);
        if (sum.unlinked > 0) docs.push(`解除引用 ${sum.unlinked} 篇`);
        parts.push(`文档：${docs.join('、')}`);
      }
    }
    if (action === 'delete') {
      // 删掉的事件从选中里移除；刷新列表与详情
      setSelectedKeys((prev) => {
        const next = new Set(prev);
        for (const r of res.results) if (r.ok) next.delete(`${r.scope}:${r.id}`);
        return next;
      });
    }
    return parts.join('；');
  };

  /** 批量关闭（未关闭项统一关闭、已关闭/已终止/已归档跳过） */
  const batchClose = (targets: EventView[]): void => {
    void run(async () => {
      const text = await execBatch('close', targets);
      exitBatchMode();
      return text;
    });
  };
  const batchArchive = (targets: EventView[]): void => {
    void run(async () => {
      const text = await execBatch('archive', targets);
      exitBatchMode();
      return text;
    });
  };
  const batchUnarchive = (targets: EventView[]): void => {
    void run(async () => {
      const text = await execBatch('unarchive', targets);
      exitBatchMode();
      return text;
    });
  };
  /** 批量删除第一步：只读预览（dryRun 汇总），弹确认框 */
  const openBatchDeletePreview = async (targets: EventView[]): Promise<void> => {
    if (targets.length === 0) return;
    setBusy(true);
    try {
      const preview = await previewEventBatchDelete(targets.map((e) => ({ scope: e.scope ?? eventScope, id: e.id })));
      setBatchDelPreview(preview);
    } catch (err) {
      const code = err instanceof GovernanceApiError && err.code ? `[${err.code}] ` : '';
      setMessage({ tone: 'err', text: `${code}${(err as Error).message}` });
    } finally {
      setBusy(false);
    }
  };
  /** 批量删除第二步：确认后逐条带 planHash 执行 */
  const confirmBatchDelete = (): void => {
    const preview = batchDelPreview;
    if (!preview) return;
    setBatchDelPreview(null);
    const targets = preview.items.filter((it) => it.deletable && it.plan);
    const planHashes = new Map<string, string>();
    for (const it of targets) if (it.plan?.planHash) planHashes.set(`${it.scope}:${it.id}`, it.plan.planHash);
    const eventsByKey = new Map(selectedEvents.map((e) => [rowKeyOf(e), e]));
    const picked = targets.map((it) => eventsByKey.get(`${it.scope}:${it.id}`) ?? ({
      id: it.id, scope: it.scope, shortId: it.shortId ?? 0, title: it.title ?? '', typeId: '', stageKey: '', stageIndex: 0, closedAt: null, revision: 0, createdAt: 0, updatedAt: 0,
    } as EventView));
    // 当前打开的事件若在被删目标里，先清掉详情选中态：否则 run 收尾刷新详情会拿已删 id 打 404，
    // 且右栏残留已删事件的旧详情
    if (activeIdRef.current && targets.some((it) => it.id === activeIdRef.current)) {
      selectEvent(null);
    }
    void run(async () => {
      const text = await execBatch('delete', picked, planHashes);
      exitBatchMode();
      return text;
    });
  };

  /**
   * 多库分组视图的数据（仅 isGrouped 生效）：
   *   · 按 rangeTarget.scopes 顺序（顶栏具体库已在派生时排首位）；
   *   · 只保留有事件的库；当前顶栏具体库恒保留（0 条也出组，组内给空提示 / 读取失败）；
   *   · 失败库不出组（顶栏库除外）；
   *   · 组内置顶在前（按 pinnedAt 降序），普通区按当前 sort。
   */
  const groupedEvents = useMemo(() => {
    if (rangeTarget.kind !== 'multi') return [];
    const forcedTop = !topIsView && rangeTarget.scopes.includes(topScope) ? topScope : null;
    const out: Array<{
      scope: string;
      pinned: EventView[];
      normal: EventView[];
      failed?: string;
    }> = [];
    for (const scope of rangeTarget.scopes) {
      const inScope = events.filter((e) => e.scope === scope);
      const pinned = inScope.filter((e) => isPinnedEvent(e)).sort((a, b) => (b.pinnedAt ?? 0) - (a.pinnedAt ?? 0));
      const normal = sortNormalByKey(inScope.filter((e) => !isPinnedEvent(e)), sort);
      const fail = viewMeta?.failed.find((f) => f.scope === scope);
      if (scope !== forcedTop) {
        if (fail || (pinned.length === 0 && normal.length === 0)) continue;
      }
      out.push({
        scope,
        pinned,
        normal,
        ...(fail ? { failed: fail.error } : {}),
      });
    }
    return out;
  }, [rangeTarget, topScope, topIsView, events, sort, viewMeta?.failed]);

  /**
   * 新范围首次拿到分组后：只展开第 1 个 scope，其余默认折叠。
   * 用 requestKey 记忆初始化过哪一版范围 —— 同范围内切筛选 / 刷新列表 / 新增分组都不重置用户操作，
   * 新出现（或之前被筛掉）的分组默认折叠。
   */
  useLayoutEffect(() => {
    if (!isGrouped) {
      groupsInitKeyRef.current = null;
      return;
    }
    /* 必须等「本范围的数据」真的加载完：切范围当帧 listLoaded 仍是旧 true，靠 requestKey 对齐挡住旧事件 */
    if (!listLoaded || loadedRequestKeyRef.current !== requestKey || groupedEvents.length === 0) return;
    if (groupsInitKeyRef.current === requestKey) return;
    groupsInitKeyRef.current = requestKey;
    setExpandedGroups(new Set([groupedEvents[0].scope]));
  }, [isGrouped, listLoaded, requestKey, groupedEvents]);

  /**
   * 展开组事件区限高（内部滚动）：让「1 个展开组 + 下方最多 3 个折叠组头」留在列表视口内，
   * 其余 scope 继续向下滚动可见（2026-12-15 用户确认方案 A）。
   */
  useLayoutEffect(() => {
    const el = listPaneRef.current;
    if (!isGrouped || tab !== 'list' || !el) {
      el?.style.removeProperty('--gov-scope-body-max');
      return undefined;
    }
    const measure = (): void => {
      const listH = el.clientHeight;
      if (listH <= 0) return;
      const headH = el.querySelector<HTMLElement>('.gov-scopehead')?.offsetHeight ?? 32;
      const reserve = Math.min(3, Math.max(0, groupedEvents.length - 1));
      const GAP = 8; // .gov-scopegroup + .gov-scopegroup margin-top
      /* 留 4px 余量：保证第 5 个分组header 完整落在视口外（不露一条 2px 边框） */
      const SLACK = 4;
      const max = Math.max(120, Math.floor(listH - headH * (1 + reserve) - GAP * reserve - SLACK));
      el.style.setProperty('--gov-scope-body-max', `${max}px`);
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => {
      ro.disconnect();
      el.style.removeProperty('--gov-scope-body-max');
    };
  }, [isGrouped, tab, groupedEvents.length]);

  /**
   * 排序只在**已取回的当前页**内进行：后端 `listEvents` 固定 `updatedAt` 降序且不接排序参数，
   * 前端一次取 `limit:100`（当前事件量远小于此，无差异）。将来事件破百要真排序，
   * 应给 `/governance/events` 加 `sort` 参数在服务端排 —— 否则第 101 条起永远排不进来。
   */
  const sortedEvents = useMemo(() => {
    // 先分区、后排序（2026-11-19）：置顶项由 `pinnedEvents` 单独渲染，
    // 三种排序键都只在普通区内生效 —— 否则「最早创建」会把置顶项顶到下面去。
    return sortNormalByKey(events.filter((e) => !isPinnedEvent(e)), sort);
  }, [events, sort]);

  /**
   * 置顶区（2026-11-19）：区内按「最近置顶在上」。
   *
   * 服务端已经这样排过，这里重排一次是**幂等的**：列表接口将来若换排序实现，
   * 置顶区顺序也不会跟着漂。置顶区永远在普通区之上，不参与 `sort`。
   */
  const pinnedEvents = useMemo(
    () => events.filter((e) => isPinnedEvent(e)).sort((a, b) => (b.pinnedAt ?? 0) - (a.pinnedAt ?? 0)),
    [events],
  );

  /**
   * 第一条未读事件（按**当前显示顺序**：分组模式按库顺序 → 组内置顶 → 组内排序）。
   *
   * 提示带的「N 条有更新」点击后跳到这里；点开一条即记为已读、计数减一，
   * 再点就自动跳到下一条 —— 等于“逐条处理”，不用自己翻。
   */
  const nextUnreadId = useMemo(() => {
    if (unread.ids.size === 0) return null;
    if (isGrouped) {
      for (const g of groupedEvents) {
        for (const e of g.pinned) if (unread.ids.has(e.id)) return e.id;
        for (const e of g.normal) if (unread.ids.has(e.id)) return e.id;
      }
      return null;
    }
    for (const e of pinnedEvents) if (unread.ids.has(e.id)) return e.id;
    for (const e of sortedEvents) if (unread.ids.has(e.id)) return e.id;
    return null;
  }, [unread, isGrouped, groupedEvents, pinnedEvents, sortedEvents]);

  /** 跳到第一条未读并滚到可视区；重复点击逐条前进 */
  const goToNextUnread = (): void => {
    const id = nextUnreadId;
    if (!id) return;
    selectEvent(id);
    /*
     * 等选中态提交后再滚：selectEvent 会写 URL + setState，同一帧查 DOM 可能还是旧列表。
     * `nearest` 只滚动列表容器，不把页面拽动。
     *
     * 先确认它真的被选中：AI 分析有未保存的人工修改时 `selectEvent` 会拒绝切换
     * （只弹一条提示），此时若照滚，用户看到的是「页面动了一下、什么都没变」。
     */
    window.requestAnimationFrame(() => {
      if (activeIdRef.current !== id) return;
      const row = document.querySelector<HTMLElement>(`[data-event-id="${CSS.escape(id)}"]`);
      row?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    });
  };

  /**
   * 第二行时间标签跟着排序键走：按创建时间排却显示「更新于」会让人以为排序坏了。
   * 按更新时间排时保留原样（只一个相对时间），不额外加前缀词。
   */
  const listTimeText = (e: EventView): string =>
    sort === 'updated-desc' ? relTime(e.updatedAt) : `创建 ${relTime(e.createdAt ?? e.updatedAt)}`;

  /** 状态筛选的显示名：下拉与置顶分区标题共用，避免两处措辞飘 */
  const statusLabel = status === 'open' ? '未收口' : status === 'closed' ? '已收口' : status === 'marked' ? '已标记' : status === 'archived' ? '已归档' : '全部';
  /** 类型下拉的当前值文案（事件 #30 对齐 demo：未选时显示「全部类型」而不是裸「类型」） */
  const typeFilterLabel = typeFilter === ''
    ? '全部类型'
    : isGrouped
      ? typeFilter
      : (() => {
        const t = types.find((x) => (x.typeKey ?? x.id) === typeFilter);
        /* 与下拉选项同口径：只有视图下才带库名（单库再显示 scope 是重复）；
           类型未加载/已删时回退到原始值，不要谎报「全部类型」（筛选其实是生效的） */
        return t ? (isViewScope && t.scope ? `${t.scope} · ${t.name}` : t.name) : typeFilter;
      })();

  /**
   * 单行事件卡。抽成函数而不是两段 JSX：置顶区与普通区必须**完全同构**，
   * 复制一份的结果是改了一处、另一处悄悄不一致（例如新增的置顶标识只出现在一半行里）。
   */
  const renderEventRow = (event: EventView, pinned: boolean): JSX.Element => {
    const scopedType = event.scope
      ? types.find((x) => x.scope === event.scope && x.id === event.typeId)
      : undefined;
    const t = scopedType ?? types.find((x) => x.id === event.typeId);
    // 已收口 = `closedAt` 非空（收口的唯一权威）。只降视觉权重、不禁用：
    // 收口事件仍要能点开复盘，灰底 ≠ 不可操作。
    const isClosed = event.closedAt !== null && event.closedAt !== undefined;
    const isTerminated = event.terminatedAt !== null && event.terminatedAt !== undefined;
    /*
     * 当前阶段（2026-11-19）：列表里看不出「这条走到哪一步了」，只能点开详情看阶段线。
     * 列表接口本来就下发 `stage`，直接用；类型还没加载到 / 老数据缺字段时按 stageKey
     * 从类型定义里反查一次。`(未知阶段)` 是后端找不到阶段时的占位，显示出来只是噪音。
     */
    const stageOfType = t?.stages.find((s) => s.key === event.stageKey);
    const rawStageName = event.stage?.name ?? stageOfType?.name ?? null;
    const stageName = rawStageName && rawStageName !== '(未知阶段)' ? rawStageName : null;
    const stageIdx2 = event.stage?.index ?? (stageOfType ? (t?.stages.indexOf(stageOfType) ?? -1) : -1);
    const stageTotal = t?.stages.length ?? 0;
    return (
      <div
        key={`${event.scope ?? ''}:${event.id}`}
        data-event-id={event.id}
        className={`gov-ev${isClosed ? ' gov-ev--closed' : ''}${event.id === activeId ? ' gov-ev--active' : ''}${pinned ? ' gov-ev--pinned' : ''}${runningIds.has(event.id) || askingIds.has(event.id) || sinkIds.has(event.id) || findBadgeIds.has(event.id) || finishedRuns[event.id] || finishedAsks[event.id] || finishedSinks[event.id] ? ' gov-ev--running' : ''}`}
        onClick={() => selectEvent(event.id)}
      >
        <div className="gov-ev__title">
          {/* 批量勾选（REQ-20261228-002）：仅批量模式下渲染；点击不触发行选中 */}
          {batchMode ? (
            <input
              type="checkbox"
              className="gov-ev__check"
              aria-label={`选择事件 #${event.shortId} ${event.title}`}
              checked={selectedKeys.has(rowKeyOf(event))}
              onClick={(e) => e.stopPropagation()}
              onChange={() => toggleSelect(event)}
            />
          ) : null}
          <div className="gov-ev__main">
            {/*
              * 标题缩略 1 行（2026-11-19 用户要求）：3-5 行折行会让行高在 60~120px 间跳，
              * 整列读起来没有节奏。完整标题由 title 属性与右栏详情承担。
              */}
            <div className="gov-ev__name" title={event.title}>{event.title}</div>
            {/* 列表只留编号 / 时间 / 类型 / 当前阶段：文档数与可见性点开详情可见，行内不再重复 */}
            <div className="gov-ev__meta">
              {/*
                * 未读圆点放最前（2026-11-30）：内容变更 / 分析完成 / 追问完成任一未读即显示。
                * 点开该条即消失；具体是哪一类看行右侧徽标（分析完成 / 追问完成）。
                */}
              {unread.ids.has(event.id) ? (
                <span
                  className="gov-ev__unread"
                  role="img"
                  title="未读：上次查看后有更新"
                  aria-label="有未读动态"
                />
              ) : null}
              {/*
                * 置顶标识紧随未读点（2026-11-19）：分区标题说明「这一组是什么」，
                * 行内标识说明「为什么它在筛选结果里」。只靠分组还不够 ——
                * 一行滚到视口外时，标题已经看不见了。
                */}
              {pinned ? (
                <span
                  className="gov-ev__pin"
                  role="img"
                  title="已置顶：不受筛选与排序影响"
                  aria-label="已置顶"
                >
                  <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                    <path d="M16 12V4h1V2H7v2h1v8l-2 2v2h5.2v6h1.6v-6H18v-2l-2-2z" />
                  </svg>
                </span>
              ) : null}
              {/*
               * 标记星标（2026-12-28）：紧跟置顶图钉、编号之前；未标记不渲染，
               * 与置顶图钉同一「说明性图标」形态（不描边、不成按钮）。
               */}
              {isMarkedEvent(event) ? (
                <span
                  className="gov-ev__mark"
                  role="img"
                  title="已标记"
                  aria-label="已标记"
                >
                  <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                    <path d="M12 2.4l2.95 5.98 6.6.96-4.77 4.65 1.13 6.57L12 17.46l-5.91 3.1 1.13-6.57L2.45 9.34l6.6-.96L12 2.4z" />
                  </svg>
                </span>
              ) : null}
              {/*
               * 编号 / 类型 / 阶段 / 更新时间（事件 #30 对齐 demo · 2026-12-30）：
               * 一行读成「#编号 → 类型 → 阶段 → 更新时间」，时间推到行尾（对应 demo 的 grow 占位）。
               */}
              <span
                className="gov-ev__id"
                title={event.scope ? `事件 #${event.shortId} · ${event.scope}` : `事件 #${event.shortId}`}
                aria-label={`事件 #${event.shortId}`}
              >
                #{event.shortId}
              </span>
              {/*
               * 视图下 shortId 是**各库独立计数**（两个库都有 #1）：必须紧跟库名，
               * 否则用户看到的编号在库之间不可比较，也无法判断该切哪个库。
               */}
              {event.scope && isViewScope ? (
                <span className="gov-ev__scope gov-cell-muted" title={`事件所属库：${event.scope}`}>{event.scope}</span>
              ) : null}
              {t ? (
                <span className={typeBadgeClass(t.name)}>{t.name}</span>
              ) : null}
              {/*
                * 当前阶段紧跟类型徽标：同一行读成「类型 → 走到哪」。
                * **不做成带框徽标**（像按钮、会诱人点），只留圆点 + 文字；
                * 序号这类精确位置放进 title，不占版面。
                */}
              {stageName ? (
                <span
                  className={`gov-badge gov-ev__stage${isClosed ? ' gov-ev__stage--closed' : ''}`}
                  title={stageIdx2 >= 0 && stageTotal > 0
                    ? `当前阶段 第 ${stageIdx2 + 1}/${stageTotal} 步「${stageName}」`
                    : `当前阶段「${stageName}」`}
                >
                  {stageName}
                </span>
              ) : null}
              {isTerminated ? (
                <span className="gov-badge gov-ev__stage gov-ev__stage--closed" title="事件已终止：不触发 AI 沉淀，可继续事件或删除">
                  已终止
                </span>
              ) : null}
              {event.archivedAt !== null && event.archivedAt !== undefined ? (
                <span className="gov-badge gov-ev__stage gov-ev__stage--archived" title="已归档：默认列表不显示，可在「已归档」筛选查看或取消归档">
                  已归档
                </span>
              ) : null}
              <span className="gov-ev__time">{listTimeText(event)}</span>
            </div>
          </div>
        </div>
        {/*
          * 行状态浮标：**追问中 > 分析中 > 追问完成/失败 > 分析完成/失败**（三者互斥：
          * 追问要求分析不在跑，所以同一行最多命中一个「进行中」）。
          * 数据来自 /events/running（进程内 Map，无磁盘 I/O），4s 轮询。
          * **绝对定位到标题行右侧**：塞进 meta 会把「阶段」挤到第二行、行高跟着跳
          * （真机验过两版：带文字/只留点，都会挤）；浮标不占流，只让标题提前 ellipsis。
          */}
        {askingIds.has(event.id) ? (
          <span className="gov-ev__running" title="追问进行中：回答会边生成边保存，离开页面不会丢">
            <span className="gov-ev__running-dot" aria-hidden="true" />
            追问中
          </span>
        ) : runningIds.has(event.id) ? (
          <span className="gov-ev__running" title="AI 分析进行中：已完成步骤会实时写盘，可随时停止">
            <span className="gov-ev__running-dot" aria-hidden="true" />
            分析中
          </span>
        ) : sinkIds.has(event.id) ? (
          <span className="gov-ev__running" title="AI 沉淀进行中：事件关闭后自动触发，完成后这里会显示结果">
            <span className="gov-ev__running-dot" aria-hidden="true" />
            沉淀中
          </span>
        ) : findBadgeIds.has(event.id) ? (
          /*
           * 「查找中」（2026-12-10 · #140 G1）：新建事件自动触发的 AI 查找在后台跑，
           * 用户停在列表页时详情面板的进度看不到，行上补一个浮标。
           * 优先级放在最后：同一事件同时只跑一个（分析/追问互斥），查找与它们并发时
           * 以用户主动发起的为准。
           */
          <span className="gov-ev__running" title="AI 查找进行中：新建事件后自动触发，完成后会自动加入参考文档">
            <span className="gov-ev__running-dot" aria-hidden="true" />
            查找中
          </span>
        ) : (() => {
          /*
           * 「追问完成 / 追问失败」（2026-11-23）：与「分析完成」同一个位置、同一套已读口径，
           * 只是已读键换成追问的 `turnId`（再追问一次是新 turn，徽标会重新出现）。
           * 失败没有 turnId 可认，用结束时间当已读键 —— 点开看过就不再提醒。
           */
          const askDone = finishedAsks[event.id];
          if (askDone) {
            const askSeenKey = askDone.turnId ?? `failed:${askDone.at}`;
            if (seenAsk[event.id] !== askSeenKey) {
              return (
                <span
                  className={`gov-ev__running gov-ev__running--${askDone.status === 'failed' ? 'failed' : 'done'}`}
                  title={askDone.status === 'failed'
                    ? '追问失败：点开详情可在追问区重试'
                    : '追问已完成，回答未查看'}
                >
                  <span className="gov-ev__running-dot" aria-hidden="true" />
                  {askDone.status === 'failed' ? '追问失败' : '追问完成'}
                </span>
              );
            }
          }
          /*
           * 「分析完成 / 分析失败」（2026-11-20）：跑完但用户还没点开的那条，行上要看得出来，
           * 否则跑完与本就没分析过长一个样。点开详情即记为已读（runId 相同就不再提示）。
           */
          const done = finishedRuns[event.id];
          if (done) {
            const seen = seenAnalysis[event.id] === done.runId;
            if (done.status === 'ready' || done.status === 'partial') {
              if (seen) return null;
              /*
               * 外部上传的结论（2026-11-23 · 走查 #2）：后端补的是同一条 finished 标记，
               * 来源用 `ext_` runId 前缀区分（与 `run_` / `manual_` 并列）。
               * 文案必须与「分析完成」区分，否则会让人以为站内又跑了一次分析。
               */
              const external = done.runId.startsWith('ext_');
              return (
                <span
                  className="gov-ev__running gov-ev__running--done"
                  title={external
                    ? '外部上传的结论（MCP），尚未查看'
                    : done.status === 'partial'
                      ? '分析已完成（有未定位到的部分），结果未查看'
                      : '分析已完成，结果未查看'}
                >
                  <span className="gov-ev__running-dot" aria-hidden="true" />
                  {/* 行内用 4 字以内，完整语义放 title：浮标压在标题右侧，文案越长标题让位越多 */}
                  {external ? '外部结论' : done.status === 'partial' ? '部分完成' : '分析完成'}
                </span>
              );
            }
            if (done.status === 'failed') {
              return (
                <span className="gov-ev__running gov-ev__running--failed" title="分析失败：点开详情可看失败原因">
                  <span className="gov-ev__running-dot" aria-hidden="true" />
                  分析失败
                </span>
              );
            }
          }

          /*
           * 「已沉淀 / 沉淀失败」（2026-12-09）：与分析完成同一个槽位；
           * 点开详情即记 `seenSink`，只认 sink runId。skipped 不进列表（只在详情卡说明）。
           */
          const sinkDone = finishedSinks[event.id];
          if (sinkDone && isNoticeSinkStatus(sinkDone.status)) {
            if (seenSink[event.id] === sinkDone.runId) return null;
            return (
              <span
                className={`gov-ev__running gov-ev__running--${sinkDone.status === 'failed' ? 'failed' : 'done'}`}
                title={sinkDone.status === 'failed'
                  ? 'AI 沉淀失败：点开详情可看原因并重试'
                  : 'AI 沉淀已完成，结果未查看'}
              >
                <span className="gov-ev__running-dot" aria-hidden="true" />
                {sinkDone.status === 'failed' ? '沉淀失败' : '已沉淀'}
              </span>
            );
          }
          return null;
        })()}
      </div>
    );
  };

  const closed = active?.closedAt !== null && active?.closedAt !== undefined;
  const terminated = active?.terminatedAt !== null && active?.terminatedAt !== undefined;
  const archived = active?.archivedAt !== null && active?.archivedAt !== undefined;
  const stageIdx = type && active ? type.stages.findIndex((s) => s.key === active.stageKey) : -1;
  const stageVis = stageIdx >= 0 ? type!.stages[stageIdx].visibility : 'full';
  const memberCount = detail?.members.length ?? active?.memberTotal ?? 0;

  return (
    // `--fill` 只在列表视图挂：它让高度链一路撑到视口底（见上方 `--noscroll` 的注释）
    <div className={`gov-page gov-page--events${tab === 'list' ? ' gov-page--fill' : ''}`}>
      {/*
       * 页头只剩两组页级入口（事件 #30 · 2026-12-30）：
       * 左侧「事件列表 / 事件类型」视图切换，右侧「导入 / 导出」「＋ 新建事件」；
       * 列表的范围 / 计数 / 搜索 / 筛选 / 批量 / 刷新全部收进左栏工具区（`.gov-pane__filters`）。
       * 仅事件页挂 `--events`：TrashPage / LifecyclePage 复用 `.gov-head` 但不用这个修饰类。
       */}
      <header className="gov-head gov-head--events">
        {/* 页面级视图切换放左侧：切的是整页内容（列表 / 类型），不参与列表过滤 */}
        <div className="gov-seg" role="group" aria-label="视图">
          <button aria-pressed={tab === 'list'} onClick={() => setTab('list')}>事件列表</button>
          <button aria-pressed={tab === 'types'} onClick={() => setTab('types')}>事件类型</button>
        </div>
        <div className="gov-head__actions">
          {/* 导入 / 导出是页级入口（弹窗按事件库操作），事件类型视图下同样保留 */}
          <EventPackActions key={singleWriteScope} scope={isViewScope || isGrouped ? null : singleWriteScope} current={tab === 'list' ? active : null} canWrite={canWrite} refresh={refreshList} />
          <button
            className="gov-btn gov-btn--sm"
            disabled={libWriteBlocked}
            /* 视图/多库聚合下事件本身可写；但「新建事件」必须落在某一个具体库，故仍需切到具体库 */
            title={isViewScope || isGrouped ? '新建事件需要先切到具体知识库（事件必须落在具体库）' : readOnlyHint}
            onClick={() => setNewEventOpen(true)}
          >
            ＋ 新建事件
          </button>
        </div>
      </header>

      {/*
       * ★ 操作提示已迁至统一提示出口（2026-12-09）：本块与 `.gov-page-toast` 一起退役。
       *   原注释留档 —— 提示改成脱离布局的浮层是为了修「点删除页面抖一下」：
       *   块级元素在 `run()` 里先 `setMessage(null)` 再 `setMessage(ok)` 会让下面整块内容
       *   上下各被推一回。新出口同样 fixed、不参与布局，且不再有「清空→再填」的卸载重挂。
       */}
      {showReadOnlyHint ? (
        <p className="gov-hint">
          当前账号为只读：可以查看事件、阶段与可见性；新建 / 流转 / 删除 / 编辑类型需要写权限。
          「AI 查找」可照常用，只有「加入参考文档」需要写权限。
        </p>
      ) : null}
      {/*
       * 视图提示条：只留「状态」，没有状态时整条不渲染（文案拼装在 viewNotices 里）。
       *
       * 2026-11-20 用户拍板删掉「聚合视图 / 编号 #N 独立计数 / 流转落库」那段解释性文案。
       * 代价要说清：编号跨库重复、写入口落到事件所属库这两条语义，页面上不再有书面说明
       * （每行仍显示所属库、视图写入口仍按 `eventScope` 发请求）。删的是说明，不是能力。
       */}
      {(isViewScope || isGrouped) && viewNotices !== '' ? (
        <p className="gov-hint" title={govFailedTitle(viewMeta?.failed ?? [])}>{viewNotices}</p>
      ) : null}
      {/*
       * 单库截断提示（#58）：上面那条挂在聚合态下，单库同样写死 limit 100 却没有出口。
       * 位置 / 样式 / 文案与视图那条完全同源（同为 `.gov-hint` + `govLoadedNotice`），
       * 只是不掺「未参与 / 成员超上限」这些视图专有说法。不截断时不渲染（0 像素差）。
       */}
      {!isViewScope && !isGrouped && viewMeta?.hasMore ? (
        <p className="gov-hint">
          {govLoadedNotice(events.length, viewMeta.total, viewMeta.hasMore)}
        </p>
      ) : null}

      {tab === 'types' ? (
        <>
          <div className="gov-card">
          <div className="gov-typebar">
            <div className="gov-seg" role="group" aria-label="事件类型">
              {typeTabs.map((t) => (
                <button
                  key={t.typeKey ?? t.id}
                  /* 用 selectedType 反查而非 selectedTypeId：初始未选中时 selectedType 已退化为首个，两处口径要一致 */
                  aria-pressed={selectedType ? (t.typeKey ?? t.id) === (selectedType.typeKey ?? selectedType.id) : false}
                  title={t.scope ? `「${t.name}」来自 ${t.scope}（视图下同名类型只显示一次）` : undefined}
                  onClick={() => {
                    // 切类型时丢弃未保存的描述草稿，避免把 A 的描述写进 B
                    setDescDraft(null);
                    setArchiveDaysDraft(null);
                    setSelectedTypeId(t.typeKey ?? t.id);
                  }}
                >
                  {t.name}
                </button>
              ))}
            </div>
            <span className="gov-toolbar__spacer" />
            <span className="gov-cell-muted">
              {selectedType?.builtin ? '内置类型，不可删除' : '自定义类型'}
            </span>
            <button
              className="gov-btn gov-btn--sm"
              disabled={busy || libWriteBlocked}
              title={isViewScope || isGrouped ? aggregateWriteHint : readOnlyHint}
              onClick={() => setNewTypeOpen(true)}
            >
              ＋ 新建类型
            </button>
            <button
              className="gov-btn gov-btn--sm gov-btn--danger-ghost"
              disabled={busy || !selectedType || selectedType.builtin || libWriteBlocked}
              title={writeBlocked ? (isViewScope || isGrouped ? aggregateWriteHint : readOnlyHint) : selectedType?.builtin ? '内置类型不可删除' : '删除该类型（仍有事件在用时会被拒绝）'}
              onClick={() => void removeType()}
            >
              删除类型
            </button>
          </div>

          {selectedType ? (
            <>
                <table className="gov-tbl">
                  <colgroup>
                    <col style={{ width: 160 }} />
                    <col style={{ width: 290 }} />
                    <col />
                    <col style={{ width: 90 }} />
                  </colgroup>
                  <thead>
                    <tr>
                      <th>阶段（有序）</th>
                      <th>检索可见性</th>
                      <th>进入时动作（不生效）</th>
                      <th>操作</th>
                    </tr>
                  </thead>
                  <tbody>
                    {selectedType.stages.map((stage, i) => {
                      // 序号徽标跟随左侧选中事件的当前阶段；没选事件就不标（此前硬编码 i===2 是假数据）
                      const isCurrent = active?.stageKey === stage.key && active?.typeId === selectedType.id;
                      return (
                        <tr key={stage.key} data-current={isCurrent ? '' : undefined}>
                          <td title={i === selectedType.stages.length - 1 ? '末位固定为「已关闭」：收口入口，不可停用 / 改名 / 删除。收口不再搬文档，去留在删除事件时按逐篇可见性判定' : undefined}>
                            <span className="gov-stage-row__idx">{i + 1}</span>
                            {stage.name}
                            {i === selectedType.stages.length - 1 ? (
                              <span className="gov-cell-muted" style={{ marginLeft: 6, fontSize: 11 }}>末位·收口</span>
                            ) : null}
                          </td>
                          <td>
                            <div className="gov-seg gov-seg--vis" role="group" aria-label={`${stage.name} 检索可见性`}>
                              {(['full', 'fts-only', 'hidden'] as Visibility[]).map((value) => (
                                <button
                                  key={value}
                                  type="button"
                                  aria-pressed={stage.visibility === value}
                                  disabled={busy || libWriteBlocked}
                                  title={isViewScope || isGrouped ? aggregateWriteHint : readOnlyHint}
                                  onClick={() => void patchType((stages) => {
                                    const next = [...stages];
                                    next[i] = { ...next[i], visibility: value };
                                    return { stages: next };
                                  })}
                                >
                                  {VIS_TEXT[value]}
                                </button>
                              ))}
                            </div>
                          </td>
                          <td>
                            <span className="gov-cell-muted">
                              {i === selectedType.stages.length - 1 && selectedType.terminalAction === 'trash'
                                ? '移入回收站'
                                : '保留'}
                            </span>
                          </td>
                          <td>
                            <button
                              className="gov-btn gov-btn--ghost gov-btn--sm"
                              disabled={busy || i === selectedType.stages.length - 1 || libWriteBlocked}
                              title={writeBlocked ? (isViewScope || isGrouped ? aggregateWriteHint : readOnlyHint) : i === selectedType.stages.length - 1 ? '末位是终态，不能停用' : '停用后不能再流转到该阶段'}
                              onClick={() => void patchType((stages) => {
                                const next = [...stages];
                                next[i] = { ...next[i], disabled: !next[i].disabled };
                                return { stages: next };
                              })}
                            >
                              {stage.disabled ? '启用' : '停用'}
                            </button>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
                <div className="gov-card__foot">
                  <button
                    className="gov-btn gov-btn--sm"
                    disabled={busy || libWriteBlocked}
                    title={isViewScope || isGrouped ? aggregateWriteHint : readOnlyHint}
                    onClick={() => setAddStageOpen(true)}
                  >
                    ＋ 追加阶段
                  </button>
                  <p className="gov-hint">
                    <b>阶段只能追加、不能删除</b>：已有事件停在某阶段后，删除定义会留下悬空状态；
                    要废弃某个阶段请用「停用」—— 新事件不再进入、老事件可停留，并提供「迁移到 X」的引导。
                    <br />
                    末位固定为「已关闭」（收口入口）：追加的新阶段会自动插到它之前，它不可停用 / 改名 / 删除。
                  </p>
                </div>
              </>
            ) : (
              <div className="gov-cell-muted" style={{ padding: 24 }}>暂无事件类型</div>
            )}
          </div>

          {/*
           * 类型描述行（REQ-20261123-007 · S-01）：**在类型卡片下方单独一张卡**（2026-11-23 用户纠正：不是 tab 条与阶段表之间）。
           * 无描述时只留轻量添加入口，不画空卡片。
           */}
          {selectedType ? (selectedType.description || descDraft !== null ? (
            <div className="gov-typedesc">
              {descDraft === null ? (
                <>
                  <span className="gov-typedesc__label">描述</span>
                  <span className="gov-typedesc__text" title={selectedType.description}>
                    {selectedType.description}
                  </span>
                  <button
                    type="button"
                    className="gov-btn gov-btn--ghost gov-btn--sm gov-typedesc__edit"
                    disabled={busy || libWriteBlocked}
                    title={writeBlocked ? (isViewScope || isGrouped ? aggregateWriteHint : readOnlyHint) : '编辑类型描述'}
                    onClick={() => setDescDraft(selectedType.description ?? '')}
                  >
                    ✎ 编辑描述
                  </button>
                </>
              ) : (
                <>
                  <input
                    className="gov-input gov-typedesc__input"
                    value={descDraft}
                    maxLength={200}
                    autoFocus
                    placeholder="一句话说明这类事件装什么（可留空）"
                    onChange={(e) => setDescDraft(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        e.preventDefault();
                        const next = descDraft;
                        setDescDraft(null);
                        // 空串走「清除」分支：PATCH 省略字段等于不改，清不掉
                        void patchType(() => ({ description: next }));
                      } else if (e.key === 'Escape') {
                        e.preventDefault();
                        setDescDraft(null);
                      }
                    }}
                  />
                  <span className="gov-hint gov-typedesc__count">{descDraft.length}/200</span>
                  <button
                    type="button"
                    className="gov-btn gov-btn--sm gov-btn--primary"
                    disabled={busy}
                    onClick={() => {
                      const next = descDraft;
                      setDescDraft(null);
                      void patchType(() => ({ description: next }));
                    }}
                  >
                    保存
                  </button>
                  <button type="button" className="gov-btn gov-btn--sm" onClick={() => setDescDraft(null)}>
                    取消
                  </button>
                </>
              )}
            </div>
          ) : (
            /*
             * 无描述时不能整行不渲染：新建时没写描述，就永远补不回来了
             * （2026-11-23 真机走查发现——清空后页面上再无任何入口）。
             * 所以这里给一个紧凑的添加入口，而不是空行。
             */
            <div className="gov-typedesc gov-typedesc--empty">
              <button
                type="button"
                className="gov-btn gov-btn--ghost gov-btn--sm"
                disabled={busy || libWriteBlocked}
                title={writeBlocked ? (isViewScope || isGrouped ? aggregateWriteHint : readOnlyHint) : '为这个类型添加描述'}
                onClick={() => setDescDraft('')}
              >
                ＋ 添加描述
              </button>
            </div>
          )) : null}

          {/*
            自动归档（REQ-20261228-002）：类型级「关闭后 N 天自动归档」。
            存量库缺该字段视为关闭（不回溯）；新建类型默认 1 天。留空保存 = 关闭。
          */}
          {selectedType ? (
            <div className="gov-typedesc gov-typedesc__archive">
              <span className="gov-typedesc__label">关闭后自动归档</span>
              {archiveDaysDraft === null ? (
                <>
                  <span className="gov-typedesc__text">
                    {typeof selectedType.archiveAfterDays === 'number'
                      ? `关闭 ${selectedType.archiveAfterDays} 天后自动归档（已终止事件不自动归档）`
                      : '未开启（关闭）'}
                  </span>
                  <button
                    type="button"
                    className="gov-btn gov-btn--ghost gov-btn--sm gov-typedesc__edit"
                    disabled={busy || libWriteBlocked}
                    title={writeBlocked ? (isViewScope || isGrouped ? aggregateWriteHint : readOnlyHint) : '设置关闭后自动归档天数（留空保存 = 关闭）'}
                    onClick={() => setArchiveDaysDraft(typeof selectedType.archiveAfterDays === 'number' ? String(selectedType.archiveAfterDays) : '')}
                  >
                    ✎ 编辑
                  </button>
                </>
              ) : (
                <>
                  <input
                    type="number"
                    min={1}
                    max={365}
                    step={1}
                    className="gov-input gov-typedesc__archive-input"
                    value={archiveDaysDraft}
                    autoFocus
                    placeholder="1~365"
                    onChange={(e) => setArchiveDaysDraft(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Escape') { e.preventDefault(); setArchiveDaysDraft(null); }
                      if (e.key === 'Enter') { e.preventDefault(); saveArchiveDays(); }
                    }}
                  />
                  <span className="gov-hint">天</span>
                  <button
                    type="button"
                    className="gov-btn gov-btn--sm gov-btn--primary"
                    disabled={busy}
                    onClick={saveArchiveDays}
                  >
                    保存
                  </button>
                  <button type="button" className="gov-btn gov-btn--sm" onClick={() => setArchiveDaysDraft(null)}>取消</button>
                </>
              )}
            </div>
          ) : null}

          {selectedType ? (
            <p className="gov-notice">
              <strong>为什么是三档而不是开关：</strong>
              <code>ki_search</code> 默认 hybrid（语义+全文），只关语义（dense）全文仍会命中并召回给 AI ——
              「不召回」不等于「搜不到」。三档对应：
              <strong>语义+全文</strong>（完整）/
              <strong>仅全文</strong>（关键词能搜到、不主动语义推送）/
              <strong>不可检索</strong>（两者都断，但按浏览可见，人工可读）。
              第三档还要清 <code>ki-relation</code> / <code>ki-path</code> 两类辅助向量 —— 否则语义会绕回。
            </p>
          ) : null}
        </>
      ) : (
        <div className="gov-split">
          {/* 左：事件列表（`--list` 让它吸附视口，列表本身内滚，见 `.gov-pane--list`） */}
          <div className="gov-pane gov-pane--list">
            {/*
             * 左栏工具区（事件 #30 · 2026-12-30）：范围、计数、搜索、类型、状态、排序、批量、刷新
             * 集中到左侧列表顶部（对齐 demo 的 aside.filters）；筛选逻辑沿用既有控件与状态，只换位置。
             */}
            <div className="gov-pane__filters">
              <div className="gov-pane__filters-row">
                <ScopeRangePicker
                  scopes={scopeListQuery.data?.scopes ?? []}
                  range={range}
                  topScope={topScope}
                  topIsView={topIsView}
                  summary={rangeBadge.text}
                  failedScopes={failedScopeSet}
                  onChange={handleRangeChange}
                  compact
                />
                {/*
                  批量操作入口（2026-12-28 用户要求）：默认不显示行内复选框，避免干扰日常浏览；
                  点这里才进入批量模式（出现复选框与批量操作条），再点或点「退出批量」退出。
                */}
                <button
                  type="button"
                  className={`gov-btn gov-btn--ghost gov-btn--sm gov-pane__batch-toggle${batchMode ? ' is-active' : ''}`}
                  aria-pressed={batchMode}
                  disabled={events.length === 0 && !batchMode}
                  title={batchMode ? '退出批量操作（清空已选）' : '进入批量操作：显示复选框并批量归档 / 关闭 / 删除'}
                  onClick={() => {
                    if (batchMode) exitBatchMode();
                    else setBatchMode(true);
                  }}
                >
                  {batchMode ? '退出批量' : '批量操作'}
                </button>
                <button
                  type="button"
                  className={`gov-btn gov-btn--ghost gov-pane__refresh${(listLoading || refreshing) ? ' is-loading' : ''}`}
                  onClick={refreshList}
                  disabled={listLoading || refreshing}
                  aria-label="刷新事件列表"
                  title="刷新事件列表（保留筛选、搜索与选中）"
                >
                  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                    <path d="M21 12a9 9 0 1 1-2.64-6.36" />
                    <path d="M21 3v6h-6" />
                  </svg>
                </button>
              </div>
              {/* 计数读取失败时整段不渲染：留空会让行高跳动，也会让人以为「0 个」 */}
              {counts ? (
                <div className="gov-pane__stats">
                  未收口 {counts.open} · 已收口 {counts.closed}
                  {typeof counts.archived === 'number' ? ` · 已归档 ${counts.archived}` : ''}
                </div>
              ) : null}
              <label className="gov-pane__search">
                <svg className="gov-pane__search-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <circle cx="11" cy="11" r="7" />
                  <path d="m20 20-3.6-3.6" />
                </svg>
                <input
                  className="gov-pane__search-input"
                  type="search"
                  placeholder="搜索事件名或编号"
                  aria-label="搜索事件名或编号"
                  value={keyword}
                  onChange={(e) => setKeyword(e.target.value)}
                />
              </label>
              <div className="gov-pane__filters-row gov-pane__filters-dd">
                <DropdownFilter
                  label={typeFilterLabel}
                  value={typeFilter}
                  options={isGrouped
                    ? [
                      { value: '', label: '全部类型' },
                      ...multiTypeNames.map((name) => ({ value: name, label: name })),
                    ]
                    : [
                      { value: '', label: '全部类型' },
                      ...types.map((t) => ({
                        /*
                         * 视图下裸 id（`et_1`）在每个库都存在 → 必须用 `库:et_N` 精确定位；
                         * 只有**视图**下拉才带库名 label（两库同名类型才能区分）。
                         * 单库下类型记录也自带 `scope` 字段（builtin-types 填的），但列表已在一个库里，
                         * 再显示「default · 需求实现」是重复的 scope 名（2026-12-30 用户反馈去掉）。
                         */
                        value: t.typeKey ?? t.id,
                        label: isViewScope && t.scope ? `${t.scope} · ${t.name}` : t.name,
                      })),
                    ]}
                  onChange={setTypeFilter}
                />
                <DropdownFilter
                  label={status === 'all' ? '全部状态' : statusLabel}
                  value={status}
                  options={[
                    { value: 'open', label: '未收口' },
                    { value: 'closed', label: '已收口' },
                    { value: 'marked', label: '已标记' },
                    { value: 'archived', label: '已归档' },
                    { value: 'all', label: '全部状态' },
                  ]}
                  onChange={(v) => setStatus(v as Status)}
                />
                <DropdownFilter
                  label={SORT_LABEL[sort]}
                  value={sort}
                  options={[
                    { value: 'updated-desc', label: '最近更新' },
                    { value: 'created-desc', label: '最新创建' },
                    { value: 'created-asc', label: '最早创建' },
                  ]}
                  onChange={(v) => setSort(v as SortKey)}
                />
              </div>
            </div>
            {/*
              * 未读提示带（2026-11-30）：左栏固定 300px，工具条一行放不下
              * 「标题 + 计数 + 操作」，故单独一行；无未读时整条不渲染（零视觉变化）。
              */}
            {unread.ids.size > 0 ? (
              <div className="gov-pane__unread">
                <span className="gov-pane__unread-dot" aria-hidden="true" />
                {/* 点击跳到第一条未读（按当前显示顺序），重复点击逐条前进 */}
                <button
                  type="button"
                  className="gov-pane__unread-jump"
                  disabled={!nextUnreadId}
                  title={`跳到第一条有更新的事件（还有 ${unread.ids.size} 条）`}
                  aria-label={`跳到第一条有更新的事件（共 ${unread.ids.size} 条未读）`}
                  onClick={goToNextUnread}
                >
                  {unread.ids.size} 条有更新
                  <span className="gov-pane__unread-jump-arrow" aria-hidden="true">→</span>
                </button>
                <button
                  type="button"
                  className="gov-pane__unread-action"
                  disabled={busy}
                  title="把当前列表里的未读一次标为已读（不影响之后的新动态）"
                  onClick={markAllRead}
                >
                  全部标记已读
                </button>
              </div>
            ) : null}
            {/* 批量操作条（REQ-20261228-002）：批量模式下出现；未勾选时动作禁用，勾选后逐条回报 */}
            {batchMode ? (
              <div className="gov-pane__batch" role="group" aria-label="批量操作">
                <label className="gov-pane__batch-all">
                  <input
                    type="checkbox"
                    aria-label="全选当前列表"
                    checked={events.length > 0 && selectedEvents.length === events.length}
                    onChange={(e) => setSelectedKeys(e.target.checked ? new Set(events.map(rowKeyOf)) : new Set())}
                  />
                  已选 {selectedEvents.length} 条
                </label>
                {status === 'archived' ? (
                  <button
                    type="button"
                    className="gov-btn gov-btn--sm"
                    disabled={busy || !canWrite || selectedEvents.length === 0}
                    title={readOnlyHint ?? (selectedEvents.length === 0 ? '请先在列表中勾选要取消归档的事件' : '取消归档所选事件')}
                    onClick={() => batchUnarchive(selectedEvents)}
                  >取消归档</button>
                ) : (
                  <button
                    type="button"
                    className="gov-btn gov-btn--sm"
                    disabled={busy || !canWrite || selectedEvents.length === 0}
                    title={readOnlyHint ?? (selectedEvents.length === 0 ? '请先在列表中勾选事件' : '把所选已关闭事件从默认列表收起（未关闭项会逐条报错，不影响其余）')}
                    onClick={() => batchArchive(selectedEvents)}
                  >批量归档</button>
                )}
                <button
                  type="button"
                  className="gov-btn gov-btn--sm"
                  disabled={busy || !canWrite || selectedEvents.length === 0}
                  title={readOnlyHint ?? (selectedEvents.length === 0 ? '请先在列表中勾选事件' : '关闭所选中未关闭的事件（已关闭 / 已终止 / 已归档项跳过）；关闭会触发 AI 自动沉淀（串行排队）')}
                  onClick={() => batchClose(selectedEvents)}
                >批量关闭</button>
                <button
                  type="button"
                  className="gov-btn gov-btn--sm gov-btn--danger-ghost"
                  disabled={busy || !canWrite || selectedEvents.length === 0}
                  title={readOnlyHint ?? (selectedEvents.length === 0 ? '请先在列表中勾选事件' : '删除所选中已关闭事件（未收口项会被拒绝）；先预览文档去留再确认')}
                  onClick={() => void openBatchDeletePreview(selectedEvents)}
                >批量删除</button>
                <button
                  type="button"
                  className="gov-btn gov-btn--ghost gov-btn--sm"
                  onClick={exitBatchMode}
                  title="退出批量操作并清空已选"
                >取消</button>
              </div>
            ) : null}
            <div className="gov-pane__list" ref={listPaneRef}>
              {isGrouped ? (
                <>
                  {groupedEvents.map((g) => {
                    const expanded = expandedGroups.has(g.scope);
                    const count = g.pinned.length + g.normal.length;
                    const filterActive = status !== 'all' || typeFilter !== '' || keyword.trim() !== '';
                    return (
                      <section key={g.scope} className="gov-scopegroup" data-scope-group={g.scope}>
                        <button
                          type="button"
                          className="gov-scopehead"
                          aria-expanded={expanded}
                          onClick={() => {
                            setExpandedGroups((prev) => {
                              const next = new Set(prev);
                              if (next.has(g.scope)) {
                                next.delete(g.scope);
                                return next;
                              }
                              /*
                               * 展开只自动折叠**下方** scope（含被筛掉/暂未显示的同序组）；
                               * 上方 scope 保持原状，不调整滚动位置（被点的组头停在原位）。
                               */
                              const order = rangeTarget.kind === 'multi'
                                ? rangeTarget.scopes
                                : groupedEvents.map((x) => x.scope);
                              const idx = order.indexOf(g.scope);
                              if (idx >= 0) {
                                for (const s of order.slice(idx + 1)) next.delete(s);
                              }
                              next.add(g.scope);
                              return next;
                            });
                          }}
                        >
                          <svg className="gov-scopehead__chev" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                            <path d="M2.5 4.5 6 8l3.5-3.5" />
                          </svg>
                          <span className="gov-scopehead__name" title={g.scope}>{g.scope}</span>
                          <span className="gov-scopehead__count" title={`当前筛选下 ${count} 条事件`}>{count}</span>
                        </button>
                        {expanded ? (
                          <div className="gov-scopegroup__body">
                            {g.failed ? (
                              <div className="gov-scope-empty" title={g.failed}>读取失败</div>
                            ) : count === 0 ? (
                              <div className="gov-scope-empty">{filterActive ? '当前筛选下暂无事件' : '暂无事件'}</div>
                            ) : (
                              <>
                                {g.pinned.length > 0 ? (
                                  <>
                                    <div className="gov-subgroup">
                                      <span className="gov-subgroup__label">
                                        <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                                          <path d="M16 12V4h1V2H7v2h1v8l-2 2v2h5.2v6h1.6v-6H18v-2l-2-2z" />
                                        </svg>
                                        置顶
                                      </span>
                                      <span className="gov-subgroup__count">{g.pinned.length}</span>
                                    </div>
                                    {g.pinned.map((event) => renderEventRow(event, true))}
                                  </>
                                ) : null}
                                {g.normal.map((event) => renderEventRow(event, false))}
                              </>
                            )}
                          </div>
                        ) : null}
                      </section>
                    );
                  })}
                  {groupedEvents.length === 0 ? (
                    <div className="gov-cell-muted" style={{ padding: 16 }}>
                      {rangeTarget.kind === 'multi' && rangeTarget.scopes.every((s) => failedScopeSet.has(s))
                        ? '当前所选知识库读取失败'
                        : '当前范围下没有符合条件的事件'}
                    </div>
                  ) : null}
                </>
              ) : (
                <>
                  {/*
                    * 置顶分区（2026-11-19）：只有真的存在置顶项时才画分隔与标题 ——
                    * 没人置顶时列表与升级前**像素级一致**（不给所有用户平白多两行标题）。
                    */}
                  {pinnedEvents.length > 0 ? (
                    <>
                      {/*
                        * 分区标题（2026-11-19 改版）：带计数 + `sticky` 吸附列表顶部。
                        * 解释句不再常驻（每屏都要读一遍的噪音），收进 ⓘ 的 title。
                        */}
                      <div className="gov-evgroup">
                        <span className="gov-evgroup__label">
                          {/* demo：置顶分组标题前带图钉图标 */}
                          <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                            <path d="M16 12V4h1V2H7v2h1v8l-2 2v2h5.2v6h1.6v-6H18v-2l-2-2z" />
                          </svg>
                          置顶
                        </span>
                        <span className="gov-evgroup__count">{pinnedEvents.length}</span>
                        <span
                          className="gov-evgroup__info"
                          role="img"
                          title="置顶事件不受「类型 / 状态」筛选与排序影响"
                          aria-label="置顶事件不受类型与状态筛选影响"
                        >i</span>
                      </div>
                      {pinnedEvents.map((event) => renderEventRow(event, true))}
                      {/* 普通区被筛空时不画空标题：只剩一行「已收口」下面是空白，像页面没加载出来 */}
                      {sortedEvents.length > 0 ? (
                        <div className="gov-evgroup">
                          <span className="gov-evgroup__label">{status === 'all' ? '其他事件' : statusLabel}</span>
                          <span className="gov-evgroup__count">{sortedEvents.length}</span>
                          <span
                            className="gov-evgroup__info"
                            role="img"
                            title={`${SORT_LABEL[sort]}在前`}
                            aria-label={`排序：${SORT_LABEL[sort]}`}
                          >i</span>
                        </div>
                      ) : null}
                    </>
                  ) : null}
                  {sortedEvents.map((event) => renderEventRow(event, false))}
                  {events.length === 0 ? (
                    <div className="gov-cell-muted" style={{ padding: 16 }}>
                      {isViewScope ? '当前视图下没有符合条件的事件' : '暂无事件'}
                    </div>
                  ) : null}
                </>
              )}
            </div>
          </div>

          {/* 右：详情（卡片自己承担边界，外层不再画一层白卡，见 .gov-pane--flat） */}
          <div className="gov-pane gov-pane--flat" ref={detailPaneRef}>
            {!active ? (
              <div className="gov-cell-muted" style={{ padding: 24 }}>左侧选择一个事件查看详情</div>
            ) : (
              <div className="gov-dcard-flow">
                <LlmGateNotice llmReady={llmReady} compact />
                <EventSummaryCard
                  llmReady={llmReady}
                  event={active}
                  typeName={type?.name ?? active.typeId}
                  stageName={type?.stages[stageIdx]?.name ?? '未知'}
                  memberCount={memberCount}
                  refCount={refs.length}
                  closed={closed}
                  terminated={terminated}
                  archived={archived}
                  pinned={isPinnedEvent(active)}
                  marked={isMarkedEvent(active)}
                  sinkStatus={sinkState}
                  canWrite={canWrite}
                  busy={busy}
                  delConfirm={delConfirm}
                  descEdit={descEdit}
                  expectEdit={expectEdit}
                  workspace={activeWorkspace}
                  showAnalyzeGuide={!activeAnalysis?.draft && (activeAnalysis?.confirmed.length ?? 0) === 0}
                  stageSlot={(
                    <>
                <div className="gov-stage">
                  {(type?.stages ?? []).map((s, i) => (
                    <div
                      key={s.key}
                      className={`gov-stage__node${i < stageIdx ? ' gov-stage__node--done' : ''}${i === stageIdx ? ' gov-stage__node--current' : ''}`}
                    >
                      <span className="gov-stage__dot" />
                      <span className="gov-stage__name">{s.name}</span>
                      <span className="gov-stage__cap">{VIS_TEXT[s.visibility]}</span>
                    </div>
                  ))}
                </div>
                <div className="gov-infobar">
                  当前阶段「{type?.stages[stageIdx]?.name ?? '未知'}」：跟随阶段的文档为
                  <strong>{VIS_TEXT[stageVis]}</strong>
                  {stageVis === 'hidden'
                    ? '（语义与全文都搜不到，这是阶段设计的预期行为；已单独指定可见性的文档不受影响）'
                    : '（已单独指定可见性的文档不受阶段影响）'}
                </div>
                    </>
                  )}
                  onDiscuss={active ? () => {
                    const evScope = active.scope ?? eventScope;
                    const ref = { scope: evScope, eventId: active.id, shortId: `#${active.shortId}`, title: active.title };
                    const cs = chatStore.getState();
                    const effScope = cs.convScope ?? topScope;
                    const needsSwitch = evScope !== effScope;
                    // 生成中且需切 scope → 拦截并提示（切 scope 会中止在途流）
                    if (needsSwitch && hasAnyStreaming(cs)) {
                      toast.push({ tone: 'warn', text: SCOPE_SWITCH_LOCKED_REASON, autoDismiss: true, durationMs: EVENTS_TOAST_MS });
                      return;
                    }
                    // 侧边栏已打开且同库 → 复用当前对话，事件引用进待发区（保留文档引用）
                    if (cs.open && !needsSwitch) {
                      chatStore.dispatch({ type: 'setEventRefs', eventRefs: [ref] });
                      return;
                    }
                    // 侧边栏关闭，或对话 scope 与事件所属库不一致 → 打开侧边栏并新建会话
                    chatStore.dispatch({ type: 'setOpen', open: true });
                    if (needsSwitch) {
                      toast.push({
                        tone: 'info',
                        text: `对话 scope 与事件所属库不一致，已切到「${evScope}」并新建对话`,
                        autoDismiss: true,
                        durationMs: EVENTS_TOAST_MS,
                      });
                    }
                    chatStore.dispatch({ type: 'setDiscussRequest', request: { ref, targetScope: evScope } });
                  } : undefined}
                  onSink={() => {
                    /*
                     * 2026-12-17：顶栏打开确认弹窗（空白补充提示词、可留空），确认后才启动。
                     * 不再是「点一下即开始」；取消 / Esc / 遮罩只关闭弹窗。
                     */
                    setSinkPromptOpen(true);
                  }}
                  onAnalyze={() => {
                    // G-08：已分析过再点只提示；重跑走卡片内的「重新分析」
                    if (activeAnalysis?.draft || (activeAnalysis?.confirmed.length ?? 0) > 0) {
                      void run(async () => '这次分析已经完成，不用重复点；如需重跑请用「AI 分析」卡里的「重新分析」');
                      return;
                    }
                    // 立刻给一次反馈：卡片要等下一帧才挂载，期间用户会以为"点了没反应"
                    // ★ 2s 自动关闭（用户 2026-12-09 拍板本页提示不常驻）
                    toast.push({ tone: 'info', text: '正在启动分析…', autoDismiss: true, durationMs: EVENTS_TOAST_MS });
                    setStartSignal((n) => n + 1);
                  }}
                  onToggleArchive={() => void run(async () => {
                    const r = await setEventArchived(eventScope, active.id, !archived);
                    return r.hint;
                  })}
                  onTogglePin={() => void run(async () => {
                    /*
                     * 取反当前态而不是"永远置顶"：同一个按钮承担开关，
                     * 文案由 `pinned` 决定（见 EventSummaryCard），两边必须同一口径。
                     */
                    const r = await setEventPinned(eventScope, active.id, !isPinnedEvent(active));
                    return r.hint;
                  })}
                  onToggleMark={() => void run(async () => {
                    // 与置顶同口径：取反当前态，文案由 `marked` 决定
                    const r = await setEventMarked(eventScope, active.id, !isMarkedEvent(active));
                    return r.hint;
                  })}
                  onReopen={() => void run(async () => {
                    const r = await reopenEvent(eventScope, active.id);
                    return r.hint;
                  })}
                  onContinue={() => void run(async () => {
                    const r = await continueEvent(eventScope, active.id);
                    return r.hint;
                  })}
                  onDelete={() => {
                    if (!delConfirm) { setDelConfirm(true); return; }
                    setDelConfirm(false);
                    /*
                     * 两段式（REQ-20261207-001 · Q5）：先拿计划给人看，确认后再真删。
                     * 原实现直接 `deleteEvent(..., "wiki")` —— 等于把所有文档强制改成
                     * 长期保留，逐篇可见性判定完全没生效。
                     */
                    void run(async () => {
                      try {
                        const p = await getDeletionPlan(eventScope, active.id);
                        setDelPlan(p.plan);
                        /*
                         * 只报「计划已生成」，不报「即将删除」—— 此刻一个字节都还没删；
                         * 真正的删留在弹窗的「确认删除」里执行。
                         */
                        return `已生成删除计划：保留 ${p.plan.summary.retain} 篇 / 进回收站 ${p.plan.summary.trash} 篇`
                          + ((p.plan.summary.block ?? 0) > 0 ? ` / 转屏蔽 ${p.plan.summary.block} 篇` : '')
                          + (p.plan.summary.unlink > 0 ? ` / 仅解除引用 ${p.plan.summary.unlink} 篇` : '')
                          + '（确认后才会真正删除）';
                      } catch (e) {
                        /*
                         * 旧 daemon 不认识 dryRun（会当成普通删除？不会 —— 它没有该字段时
                         * 会要求 docAction，报 DOC_ACTION_REQUIRED）。此时退回老的二段式：
                         * 直接按 wiki 删并如实告知，绝不假装看到了计划。
                         */
                        const code = e instanceof GovernanceApiError ? e.code : undefined;
                        if (code === 'DOC_ACTION_REQUIRED') {
                          const r = await deleteEvent(eventScope, active.id, 'wiki');
                          selectEvent(null);
                          return `已删除事件（服务端版本较旧、不支持逐篇判定）；${r.affected.docs} 篇文档改为长期保留`;
                        }
                        throw e;
                      }
                    });
                  }}
                  onTransition={() => setTransOpen(true)}
                  onDescEdit={() => setDescEdit({ open: true, draft: active.description ?? '', saving: false })}
                  onDescChange={(v) => setDescEdit((s2) => ({ ...s2, draft: v }))}
                  onDescSave={() => {
                    setDescEdit((s2) => ({ ...s2, saving: true }));
                    void run(async () => {
                      await updateEvent(eventScope, active.id, { description: descEdit.draft, revision: active.revision });
                      setDescEdit({ open: false, draft: '', saving: false });
                      return '已更新事件描述';
                    }).finally(() => setDescEdit((s2) => (s2.open ? { ...s2, saving: false } : s2)));
                  }}
                  onDescCancel={() => setDescEdit({ open: false, draft: '', saving: false })}
                  /*
                   * 预期效果：与描述同构，但**各自提交**（不带 description 字段 ——
                   * 带上会把用户此刻没在编辑的那一栏一起覆盖掉）。
                   */
                  onExpectEdit={() => setExpectEdit({ open: true, draft: active.expectedEffect ?? '', saving: false })}
                  onExpectChange={(v) => setExpectEdit((s2) => ({ ...s2, draft: v }))}
                  onExpectSave={() => {
                    setExpectEdit((s2) => ({ ...s2, saving: true }));
                    void run(async () => {
                      await updateEvent(eventScope, active.id, { expectedEffect: expectEdit.draft, revision: active.revision });
                      setExpectEdit({ open: false, draft: '', saving: false });
                      return '已更新预期效果';
                    }).finally(() => setExpectEdit((s2) => (s2.open ? { ...s2, saving: false } : s2)));
                  }}
                  onExpectCancel={() => setExpectEdit({ open: false, draft: '', saving: false })}
                  /* 详情五 Tab 定位条（事件 #30）：标题正下方，点击定位 / 滚动自动高亮 */
                  tabs={(
                    <nav className="gov-detail-tabs" aria-label="详情分区">
                      {DETAIL_TABS.map((t) => {
                        const empty = (t.key === 'code' && emptyDetailSections.code) || (t.key === 'ai' && emptyDetailSections.ai);
                        return (
                          <button
                            key={t.key}
                            type="button"
                            disabled={empty}
                            aria-current={detailTab === t.key ? 'true' : undefined}
                            title={empty ? (t.key === 'code' ? '暂无提交记录或关联问题' : '暂无 AI 分析结果或沉淀记录') : undefined}
                            onClick={() => jumpDetailTab(t.key)}
                          >
                            {t.label}
                          </button>
                        );
                      })}
                    </nav>
                  )}
                />

                {/*
                  * 任务计划与进度（事件 #26）：接口为事件级 sidecar（GET/PATCH /governance/events/:id/plan）。
                  * 位置按总体方案 §3.3：概要卡之后、文档 / 提交 / Issue 之前；无计划时卡片内呈轻量「新建首个任务」入口。
                  * 写请求一律落在事件所属物理库（eventScope），视图下由后端写锁拒绝。
                  * 外层 `.gov-detail-sec` 是「任务计划」Tab 的定位锚点（事件 #30）。
                  */}
                <div className="gov-detail-sec" data-detail-section="plan">
                <EventPlanSection
                  key={`plan:${active.id}`}
                  scope={eventScope}
                  eventId={active.id}
                  eventShortId={`#${active.shortId}`}
                  eventTitle={active.title}
                  stageName={type?.stages[stageIdx]?.name ?? '未知'}
                  canWrite={canWrite}
                  closed={closed}
                  reloadSignal={detailReload}
                />
                </div>

                {/*
                  * [6] 提交记录 / [7] Issue 列表（REQ-20261215-003）：
                  * 数据取自 detail（不取 active——它可能来自列表项，不含新字段）；
                  * 两卡默认折叠、无数据整卡不渲染；AI 分析 / 追问 / 沉淀不读取这两块。
                  * 外层 `.gov-detail-sec` 是「代码与问题」Tab 的锚点；两卡都空时不渲染任何子节点，
                  * MutationObserver 发现容器为空即把该 Tab 置灰（2026-12-30 用户反馈：不要空态提示）。
                  */}
                <div className="gov-detail-sec" data-detail-section="code" ref={detailCodeSecRef}>
                <EventCommitCard
                  key={`commit:${active.id}`}
                  origin={activeCommits?.origin ?? ''}
                  branch={activeCommits?.branch ?? activeCommits?.items?.[0]?.branch ?? ''}
                  commits={activeCommits?.items ?? []}
                  canWrite={canWrite}
                  busy={busy}
                  onDelete={(commitId) => void run(async () => {
                    await deleteEventCommit(eventScope, active.id, commitId);
                    return '已删除该提交记录';
                  })}
                  onClear={() => void run(async () => {
                    const out = await clearEventCommits(eventScope, active.id);
                    return out.cleared > 0 ? `已清空 ${out.cleared} 条提交记录` : '提交记录已为空';
                  })}
                />
                <EventIssueCard
                  key={`issue:${active.id}`}
                  issues={activeIssues ?? []}
                  canWrite={canWrite}
                  busy={busy}
                  onDelete={(issueId) => void run(async () => {
                    await deleteEventIssue(eventScope, active.id, issueId);
                    return '已删除该 Issue';
                  })}
                />
                </div>

                {/*
                  * 「AI 分析与沉淀」Tab 锚点（事件 #30）：分析卡与沉淀卡都可整卡不渲染；
                  * 两卡都空时该 Tab 直接置灰（MutationObserver 盯容器子节点，同上）。
                  */}
                <div className="gov-detail-sec" data-detail-section="ai" ref={detailAiSecRef}>
                {/* AI 分析（默认不渲染：无草稿且无已确认位置时整卡不出现） */}
                <EventAnalysisCard
                  key={active.id}
                  /* 分析读写都要落在事件所属库：视图名下读不到草稿 */
                  scope={eventScope}
                  event={active}
                  llmReady={llmReady}
                  analysis={activeAnalysis}
                  canWrite={canWrite}
                  /* 追问会落询问记录（写）：视图下与写入口同样禁用，避免往视图名目录写 */
                  canAsk={canAsk}
                  busy={busy}
                  readOnlyHint={readOnlyHint}
                  startSignal={startSignal}
                  /* 刷新按钮（2026-11-24）：让卡内自持副本的子块（追问记录、分析面板）跟着重拉 */
                  reloadSignal={detailReload}
                  onReloadDetail={reloadDetail}
                  onUpdated={(next: EventAnalysis) => {
                    setDetail((prev) => (prev ? { ...prev, analysis: next } : prev));
                  }}
                  onOpenSettings={() => openAiSettings('analysis')}
                  onDirtyChange={(d: boolean) => { analysisEditDirty.current = d; }}
                  onRemoveLocation={(loc) => void run(async () => {
                    await removeConfirmedCodeLocation(eventScope, active.id, loc.id);
                    return `已移除代码位置「${loc.file}:${loc.line}」`;
                  })}
                  onReset={() => void run(async () => {
                    await resetEventAnalysis(eventScope, active.id);
                    /*
                     * 信号必须归零：卡片要「无草稿 + 无已确认位置 + startSignal===0」三个条件
                     * 同时成立才整卡消失（EventAnalysisCard 的 D-02/D-03）。不归零会留一张只剩
                     * 过程面板的卡，那面板还会显示「分析完成 · 未定位到候选位置」—— 刚清空却说
                     * 分析完成，自相矛盾。归零只更新面板基线，不会触发启动（见 AiAnalyzePanel 的 lastSignal）。
                     *
                     * 数据回写不用手动做：`run()` 收尾会 `loadDetail`，详情里本就是空的分析。
                     */
                    setStartSignal(0);
                    return '已重置 AI 分析：结论与已确认代码位置都已清空';
                  })}
                />

                {/*
                  * AI 沉淀（REQ-20261208-001）：结果卡 + 待确认删除。
                  * 自带取数与轮询（运行中 1.5s），收口后自动触发的结果也在这里展示。
                  * 2026-12-09：未沉淀过的事件整卡不渲染；顶栏「AI 沉淀」直接启动（startSignal）。
                  */}
                <EventSinkCard
                  key={`sink:${active.id}`}
                  scope={eventScope}
                  eventId={active.id}
                  closed={closed}
                  terminated={terminated}
                  canWrite={canWrite}
                  llmReady={llmReady}
                  startSignal={sinkLaunch?.eventId === active.id ? sinkLaunch.signal : 0}
                  extraPrompt={sinkLaunch?.eventId === active.id ? sinkLaunch.extraPrompt : ''}
                  onSinkStateChange={handleSinkStateChange}
                  onReloadDetail={reloadDetail}
                  onNotify={(text, tone) => setMessage({ tone: tone === 'warn' ? 'err' : 'ok', text })}
                  /* 文档名带 scope 打开：沉淀产物常落在 `{原库}-wiki`，只按事件库打开会串库 */
                  onOpenDoc={(item) => setDocTarget({ scope: item.scope ?? eventScope, group: item.group, name: item.relation })}
                  onDeleted={() => { void loadDetail(active.id); }}
                />
                </div>

                {/*
                  * 「文档」Tab 锚点（事件 #30）：包含关联文档 + 参考文档两张卡（顺序不变）。
                  */}
                <div className="gov-detail-sec" data-detail-section="docs">
                {/* 关联文档：未指定时随阶段，指定后不再随阶段变化（行内可改） */}
                <EventDocsCard
                  mode="member"
                  docs={(detail?.members ?? []).map((m) => {
                    /*
                     * 逐篇档位（REQ-20261207-001）：用户可对单篇指定「可检索 / 不可检索」，
                     * 它与其他成员不同 —— 服务端已按 resolveVisibilityOfRelation 算好真值，
                     * 前端**不能**再拿 stageVis 统一覆盖（那会让所有行显示同一个档位）。
                     * 旧 daemon 不返回 visibility → 退回阶段值（此时 source 也是 undefined，
                     * 徽标不会加「已指定」前缀）。
                     */
                    const mode = (m.visibility ?? stageVis) as Visibility;
                    const source = m.visibilitySource;
                    const tone = (VIS_CLASS[mode] ?? 'hidden') as VisTone;
                    /*
                     * `m.visibility === undefined` = 旧 daemon 不认逐篇档位 → 不给下拉。
                     * 否则点一次必然 PATCH 404（降级口径见 HANDOFF B7）。
                     */
                    const canEditVis = canWrite && !closed && !busy && m.visibility !== undefined;
                    return {
                      key: m.group + "/" + m.name,
                      name: m.name,
                      group: m.group,
                      /* 行内「最近更新」：让用户一眼看出这篇文档是不是在结论之后又改过 */
                      time: docLatestTime(m),
                      /*
                       * 收口后后端拒绝解绑（EVENT_CLOSED）。行内 × 必须同步禁用 ——
                       * 否则点一下只会弹「已收口，不能再移除关联文档」的报错（真机走查发现）。
                       */
                      ...(closed ? { lockedReason: '事件已收口，不能再移除关联文档；如需修改请先「重新打开」' } : {}),
                      vis: {
                        tone,
                        /*
                         * ⚠️ 两个消费方要的文案不同：
                         *   · 纯展示徽标（参考卡 / 收口只读）→ `visBadgeText` 带来源前缀
                         *   · select 的「跟随阶段」选项 → 用 `stageText`（**阶段**档位，不是有效档位），
                         *     否则 override 与阶段不同时会把「跟随阶段」标成相反的结果。
                         */
                        text: VIS_TEXT[mode] ?? mode,
                        stageText: VIS_TEXT[stageVis] ?? stageVis,
                        titleText: visBadgeText(mode, source),
                        ...(canEditVis ? {
                          choice: choiceFromOverride(
                            source === 'override' ? (mode === 'full' ? 'full' : 'hidden') : undefined,
                          ),
                          onChange: (next: DocVisibilityChoice) => void run(async () => {
                            const r = await setMemberVisibility(eventScope, active.id, m.group, m.name, next);
                            return r.hint;
                          }),
                        } : {}),
                      },
                    };
                  })}
                  canWrite={canWrite}
                  busy={busy}
                  hint="未指定时随阶段变化；指定后固定，不随阶段流转"
                  notice={memberVisWarn ? (
                    <div className="gov-cell-muted" style={{ color: "var(--ki-warn, #b26a00)" }}>{memberVisWarn}</div>
                  ) : undefined}
                  emptyText="暂无关联文档，点右上「＋ 添加」把要跟踪的文档挂上来"
                  confirmKey={pendingRemove}
                  onConfirmChange={setPendingRemove}
                  onOpen={(group, name) => setDocTarget({ scope: eventScope, group, name })}
                  onRemove={(row) => void run(async () => {
                    const r = await removeMember(eventScope, active.id, row.group, row.name);
                    setMemberVisWarn(null);
                    return `已移除「${row.name}」${r.pending.length > 0 ? '；索引补齐中，数秒后可被语义检索' : ''}`;
                  })}
                  actions={(
                    <button
                      className="gov-btn gov-btn--ghost gov-btn--sm"
                      disabled={busy || writeBlocked || closed}
                      title={isViewScope ? VIEW_WRITE_HINT : (readOnlyHint ?? (closed ? "事件已收口，不能再挂文档；如需继续请先「重新打开」" : "选择要挂到本事件的文档"))}
                      onClick={() => setAddMemberOpen(true)}
                    >
                      ＋ 添加
                    </button>
                  )}
                />

                {/* 参考文档 */}
                {/* 参考文档（不随事件阶段变化） */}
                <EventDocsCard
                  mode="ref"
                  docs={refs.map((ref) => ({
                    key: (ref.sourceScope ?? "") + "/" + ref.group + "/" + ref.name,
                    name: ref.name,
                    /* 业务键：原样传，点开正文靠它定位（曾经这里塞的是下面那段展示文案） */
                    group: ref.group,
                    /* 展示串：「来源库 · 组名[ · 失效原因]」；视图下顶栏 scope 是视图名，故一律标注来源库 */
                    meta: [
                      ref.sourceScope && ref.sourceScope !== cacheScope ? ref.sourceScope + " · " : "",
                      ref.group,
                      ref.stale ? (ref.staleReason === "scope-missing" ? " · 源库已不存在" : " · 文档已不存在") : "",
                    ].join(""),
                    ...(ref.sourceScope ? { sourceScope: ref.sourceScope } : {}),
                    /*
                     * 行内「最近更新」：是**文档自身**的变更时间，不是 `addedAt`（加入事件时间）——
                     * 后者语义完全不同，混用会让人把"刚挂进来"当成"文档刚改过"。
                     * 引用失效（stale）时后端不返回时间 → 整列不渲染。
                     */
                    time: docLatestTime(ref),
                    /*
                     * 收口后后端拒绝移除引用（与关联文档同一道 EVENT_CLOSED 闸）：
                     * 行内 × 同步禁用，避免点出报错。
                     */
                    ...(closed ? { lockedReason: '事件已收口，不能再移除参考文档；如需修改请先「重新打开」' } : {}),
                    /*
                     * 参考文档的档位是**被引文档自身**的（不是本事件阶段），语义正确；
                     * 这里只补来源标注（REQ-20261207-001）：`visibilitySource` 能让用户
                     * 看出"这篇是被某个事件锁住的"还是"本来就是普通文档"。
                     * **不给 onChange** —— 引用不改变被引文档可见性（A13 红线，Q3）。
                     */
                    vis: {
                      tone: (VIS_CLASS[ref.visibility] ?? "hidden") as VisTone,
                      text: VIS_TEXT[ref.visibility],
                      titleText: visBadgeText(ref.visibility as Visibility, ref.visibilitySource),
                    },
                  }))}
                  canWrite={canWrite}
                  busy={busy}
                  hint="外部引用，不随事件阶段变化"
                  panel={findPanelOpen ? (
                    <FindRefPanel
                      /* 候选在该事件所属库里搜：视图名不是库 */
                      scope={eventScope}
                      eventId={active.id}
                      canWrite={canWrite}
                      llmReady={llmReady}
                      context={{
                        title: active.title,
                        shortId: active.shortId,
                        ...(type?.name ? { typeName: type.name } : {}),
                        stageName: type?.stages.find((s) => s.key === active.stageKey)?.name ?? '—',
                        assocCount: memberCount,
                        scope: eventScope,
                      }}
                      open={findPanelOpen}
                      /* 回到事件页 / 查看上次候选 = 恢复；点「AI 查找」= 启动新一轮 */
                      resume={findMode === 'resume'}
                      onOpenChange={(open) => { if (!open) setFindRefOpen(false); }}
                      onStatus={setFindStatus}
                      onSummary={(summary, uncertainties) => setFindSummary(uncertainties ? { summary, uncertainties } : { summary })}
                      onAdded={(added, skipped, summary, uncertainties) => {
                        // 确认后把结论固定下来：面板随即卸载，不带走这段文字
                        if (summary) {
                          setFindSummary(uncertainties ? { summary, uncertainties } : { summary });
                          // 落盘：刷新 / 换机后仍能看到这次的结论（含判断不了的点）
                          void saveFindSummary(eventScope, active.id, summary, uncertainties).catch(() => {
                            /* 落盘失败不影响加入结果，静默即可 */
                          });
                        }
                        // 局部刷新参考文档区：查找本身没写数据，不该触发整页重载
                        setMessage({
                          tone: 'ok',
                          text: `已加入 ${added} 篇参考文档${skipped > 0 ? `，跳过 ${skipped} 篇（已存在）` : ''}`,
                        });
                        void loadDetail(active.id);
                      }}
                      onSwitchToManual={() => { setFindRefOpen(false); setAddRefOpen(true); }}
                      onOpenSettings={() => { setFindRefOpen(false); openAiSettings('find'); }}
                    />
                  ) : findSummary ? (
                    <div className="gov-find-last">
                      <div className="gov-find-last__head">
                        {findSummary.origin === 'auto' || findSummary.summary.startsWith('自动查找')
                          ? '自动查找总结'
                          : '查找总结'}
                      </div>
                      <p className="gov-find-last__text">{findSummary.summary}</p>
                      {findSummary.uncertainties && findSummary.uncertainties.length > 0 ? (
                        <div className="gov-ai-final__uncertain">
                          <div className="gov-ai-final__uncertain-head">判断不了的点 · {findSummary.uncertainties.length}</div>
                          <ul className="gov-ai-final__uncertain-list">
                            {findSummary.uncertainties.map((u, i) => <li key={i}>{u}</li>)}
                          </ul>
                        </div>
                      ) : null}
                      {/* 后台化后候选会随 `.find.json` 一起保留，收起态也能回看（2026-12-10） */}
                      <div className="gov-find-last__actions">
                        <button
                          type="button"
                          className="gov-btn gov-btn--ghost gov-btn--sm"
                          onClick={() => { setFindRefEventId(active.id); setFindMode('resume'); setFindRefOpen(true); }}
                        >
                          查看候选
                        </button>
                      </div>
                    </div>
                  ) : null}
                  emptyText="暂无参考文档：可用「AI 查找」、「＋ 添加」或「上传文件」"
                  confirmKey={refConfirmKey}
                  onConfirmChange={setRefConfirmKey}
                  onOpen={(group, name, sourceScope) => setDocTarget({ scope: sourceScope ?? eventScope, group, name })}
                  onRemove={(row) => {
                    const ref = refs.find((r) => (r.sourceScope ?? "") + "/" + r.group + "/" + r.name === row.key);
                    if (!ref) return;
                    void run(async () => {
                      await removeRef(eventScope, active.id, ref.group, ref.name, ref.sourceScope);
                      return `已移除参考文档「${ref.name}」`;
                    });
                  }}
                  actions={(
                    <>
                      {findPanelOpen ? (
                        <span className="gov-dchip gov-dchip--run">
                          {findStatus?.state === 'loading'
                            ? '检索中 ◐'
                            : findStatus?.state === 'error'
                              ? '查找失败'
                              : (findStatus?.count ?? 0) > 0
                                ? `${findStatus?.count} 篇候选`
                                : '无候选'}
                        </span>
                      ) : null}
                      <button
                        className="gov-btn gov-btn--sm"
                        disabled={busy || !llmReady}
                        title={!llmReady ? LLM_GATE_HINT : undefined}
                        onClick={() => {
                          setFindRefEventId(active.id);
                          // 面板已开时再点不重跑（与后台化前的手感一致）；只在收起态启动新一轮
                          if (!findPanelOpen) setFindMode('start');
                          setFindRefOpen(true);
                        }}
                      >
                        AI 查找
                      </button>
                      <button
                        className="gov-btn gov-btn--ghost gov-btn--sm"
                        disabled={busy || writeBlocked}
                        title={readOnlyHint}
                        onClick={() => setAddRefOpen(true)}
                      >
                        ＋ 添加
                      </button>
                      {/* 上传文件（REQ-20261118-001）：与「＋ 添加」同层级，写权限才可用 */}
                      <button
                        className="gov-btn gov-btn--ghost gov-btn--sm"
                        disabled={busy || writeBlocked}
                        title={readOnlyHint}
                        onClick={() => setUploadRefOpen(true)}
                      >
                        上传文件
                      </button>
                    </>
                  )}
                />
                </div>

              </div>
            )}
          </div>
        </div>
      )}

      {sinkPromptOpen && active ? (
        <SinkPromptModal
          onCancel={() => setSinkPromptOpen(false)}
          onConfirm={(extraPrompt) => {
            setSinkPromptOpen(false);
            setSinkLaunch((prev) => ({ eventId: active.id, extraPrompt, signal: (prev?.signal ?? 0) + 1 }));
          }}
        />
      ) : null}
      {addStageOpen && selectedType ? (
        <AddStageModal
          type={selectedType}
          busy={busy}
          onClose={() => setAddStageOpen(false)}
          onSubmit={(name, visibility) => {
            setAddStageOpen(false);
            /*
             * 新阶段插到末位之前（2026-11-26）：末位固定为「已关闭」——
             * 直接追加会顶掉收口入口，该类型从此再也收不了口。
             * 后端同样会归一，这里让界面与落盘结果一致。
             */
            void patchType((stages) => {
              const terminal = stages[stages.length - 1];
              return {
                stages: [...stages.slice(0, -1), { name, visibility }, ...(terminal ? [terminal] : [])],
              };
            });
          }}
        />
      ) : null}
      {newTypeOpen ? (
        <NewTypeModal
          types={typeTabs}
          onClose={() => setNewTypeOpen(false)}
          onCreate={(payload) => {
            setNewTypeOpen(false);
            if (!singleWriteScope) return;
            void run(async () => {
              const res = await fetch('/api/governance/event-types', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ scope: singleWriteScope, ...payload }),
              });
              const body = await res.json() as { ok?: boolean; type?: EventTypeView; error?: string };
              if (!res.ok || body.ok === false) throw new Error(body.error ?? `HTTP ${res.status}`);
              if (body.type) setSelectedTypeId(body.type.id);
              return `已创建类型「${body.type?.name}」（${body.type?.stages.length} 个阶段）`;
            });
          }}
        />
      ) : null}


      {/*
        关联文档 / 参考文档 → 右侧阅读抽屉（S-07 §3.3：复用 `ModuleDrawer`，不改组件本身）。
        key 含 group+name：切到另一篇会整块重挂载，正文、大纲、滚动位置不会串台。
        正文走 `/api/doc/get`（read 通道），导入/向量化期间不会被 MCP 写队列排队。
      */}
      {docTarget ? (
        <ModuleDrawer
          /* key 含所属库：同名同组的两篇文档存在于不同库时，换篇也必须重挂载 */
          key={`${docTarget.scope}/${docTarget.group}/${docTarget.name}`}
          /* 必须用条目所属库：视图名下会读不到正文 */
          scope={docTarget.scope}
          navigationScope={cacheScope ?? undefined}
          module={docTarget.name}
          group={docTarget.group}
          fetcher={getDocContent}
          onClose={() => setDocTarget(null)}
        />
      ) : null}

      {transOpen && active ? (
        <TransitionModal
          event={active}
          stages={type?.stages ?? []}
          currentKey={active.stageKey}
          busy={busy}
          onClose={() => setTransOpen(false)}
          onTerminate={() => { setTransOpen(false); setTerminateConfirmOpen(true); }}
          onConfirm={(stage) => void run(async () => {
            const r = await setEventStage(eventScope, active.id, stage);
            const pending = r.pending.length > 0 ? `；索引重建中（${r.pending.join('/')}）` : '';
            if (r.closed) {
              return `事件已关闭（已收口）${r.sinkAutoEnabled
                ? '；AI 沉淀已自动触发，进度见事件详情 / 列表「沉淀中」'
                : ''}${pending}`;
            }
            return `已流转到「${r.to.name}」${pending}`;
          })}
        />
      ) : null}


      {terminateConfirmOpen && active ? (
        <TerminateConfirmModal
          event={active}
          stageName={type?.stages[stageIdx]?.name ?? '未知'}
          busy={busy}
          onClose={() => setTerminateConfirmOpen(false)}
          onConfirm={() => {
            setTerminateConfirmOpen(false);
            void run(async () => {
              const r = await terminateEvent(eventScope, active.id);
              return r.hint;
            });
          }}
        />
      ) : null}

      {addRefOpen && active ? (
        <DocPickerModal
          /* 加入落事件所属库；搜索按当前可用单 scope（视图 / 自定义单选）——参考文档支持跨库 */
          scope={eventScope}
          searchScope={cacheScope ?? topScope}
          mode="ref"
          eventId={active.id}
          existing={refs}
          alsoPicked={detail?.members ?? []}
          busy={busy}
          onClose={() => setAddRefOpen(false)}
          onAdd={(docs) => void run(async () => {
            const r = await addRefs(eventScope, active.id, docs.map((d) => ({
              ...(d.scope && d.scope !== eventScope ? { sourceScope: d.scope } : {}),
              group: d.group,
              name: d.name,
            })));
            const skipped = r.skipped.length > 0 ? `，跳过 ${r.skipped.length} 篇（已存在或不可用）` : '';
            return `已加入 ${r.added} 篇参考文档${skipped}`;
          })}
        />
      ) : null}

      {uploadRefOpen && active ? (
        <EventRefUploadModal
          scope={eventScope}
          eventId={active.id}
          refCount={refs.length}
          refLimit={REF_LIMIT}
          defaultGroupHint={`事件参考/${active.shortId}-${active.title.slice(0, 40)}`}
          stageVisibility={stageVis}
          stageName={type?.stages[stageIdx]?.name}
          onClose={() => {
            setUploadRefOpen(false);
            /**
             * 关窗也刷一次：用户可能在导入中途选「后台继续」，此时 `onFinished` 还没触发，
             * 不刷新会让列表看起来"什么都没发生"（真实结果要稍后才可见，属预期）。
             */
            void loadDetail(active.id);
          }}
          onFinished={(text, tone) => {
            // 导入落定即刷新：参考文档区与「N 篇」计数都要跟着变（R4）
            setMessage({ tone, text });
            void loadDetail(active.id);
            void loadList();
          }}
        />
      ) : null}

      {addMemberOpen && active ? (
        <DocPickerModal
          /* 成员也在事件所属库里挑，避免跨库挂文档 */
          scope={eventScope}
          searchScope={eventScope}
          mode="member"
          eventId={active.id}
          existing={detail?.members ?? []}
          alsoPicked={refs}
          stageVisibility={stageVis}
          stageName={type?.stages[stageIdx]?.name}
          busy={busy}
          onClose={() => setAddMemberOpen(false)}
          onAdd={(docs, visibility) => void run(async () => {
            /* 一次选择应用于本批全部（交互取舍，见 S05 §3.8 决策 1） */
            const r = await addMembers(
              eventScope,
              active.id,
              docs.map((d) => ({ ...d, visibility })),
            );
            setMemberVisWarn(
              r.visibilityFailed && r.visibilityFailed.length > 0
                ? `⚠ ${r.visibilityFailed.length} 篇索引未能摘除，仍可能被检索到（已记录诊断，可在诊断页重试）`
                : null,
            );
            const failed = r.failed.length > 0 ? `，${r.failed.length} 篇被拒：${r.failed[0].error}` : '';
            /*
             * 旧 daemon 降级（HANDOFF B7）：它不认 `docs[].visibility`，`bound` 里也不会回显，
             * 但仍按阶段把文档挂上了 —— 必须如实说明，不能让用户以为「不可检索」已生效。
             */
            const visUnsupported = visibility !== 'stage'
              && r.bound.length > 0
              && r.bound.every((b) => b.visibility === undefined);
            const visNote = visUnsupported ? '；服务端版本不支持逐篇可见性，本批已按跟随阶段处理' : '';
            return `已挂上 ${r.bound.length} 篇关联文档${r.skipped.length > 0 ? `，跳过 ${r.skipped.length} 篇` : ''}${failed}${visNote}`;
          })}
        />
      ) : null}

      {/*
        删除计划确认（REQ-20261207-001 · Q5）。计划来自服务端 dryRun，与真删同源；
        点「确认删除」才真正执行，且**不传 docAction**（auto = 按逐篇可见性判定）。
      */}
      {batchDelPreview ? (
        <BatchDeletePlanDialog
          preview={batchDelPreview}
          busy={busy}
          onCancel={() => setBatchDelPreview(null)}
          onConfirm={confirmBatchDelete}
        />
      ) : null}

      {delPlan ? (
        <DeleteEventPlanDialog
          plan={delPlan}
          busy={busy}
          onCancel={() => setDelPlan(null)}
          onConfirm={() => {
            const targetId = delPlan.event.id;
            /* 预览时拿到的计划指纹（#137）：真删回传，服务端重算比对 */
            const planHash = delPlan.planHash;
            setDelPlan(null);
            void run(async () => {
              try {
                const r = await deleteEvent(eventScope, targetId, undefined, planHash);
                // 连带清掉地址栏里的 `?event=`：留着会让刷新后的深链兜底报「可能已被删除」
                selectEvent(null);
                const parts = [
                  `已删除事件；保留 ${r.affected.retained} 篇`,
                  `进回收站 ${r.affected.trashed} 篇`,
                ];
                if ((r.affected.blocked ?? 0) > 0) parts.push(`转屏蔽 ${r.affected.blocked} 篇`);
                if (r.affected.unlinked > 0) parts.push(`解除引用 ${r.affected.unlinked} 篇`);
                if (r.affected.failed > 0) parts.push(`${r.affected.failed} 篇处理失败`);
                return parts.join('、');
              } catch (e) {
                /*
                 * 计划在预览后被改动（如事件被重新打开、成员/档位变化）：
                 * 重新拉一份计划并重新打开弹窗，让用户按新计划再确认一次。
                 */
                if (e instanceof GovernanceApiError && e.code === 'EVENT_DELETE_PLAN_STALE') {
                  const p = await getDeletionPlan(eventScope, targetId);
                  setDelPlan(p.plan);
                  return '期间文档有变动，删除计划已刷新，请重新确认';
                }
                throw e;
              }
            });
          }}
        />
      ) : null}

      {newEventOpen && singleWriteScope ? (
        <NewEventModal
          scope={singleWriteScope}
          types={types}
          busy={busy}
          onClose={() => setNewEventOpen(false)}
          onCreate={(title, description, typeId, stageKey, docs, refDocs) => {
            setNewEventOpen(false);
            const targetScope = singleWriteScope;
            void run(async () => {
              // 起始阶段必须一并提交：后端缺省落首阶段，UI 的选择会被静默丢弃
              const res = await createEvent(targetScope, {
                title,
                ...(description ? { description } : {}),
                typeId,
                ...(stageKey ? { stageKey } : {}),
                ...(docs.length > 0 ? { docs } : {}),
                ...(refDocs.length > 0 ? { refs: refDocs } : {}),
              });
              if (res.event) selectEvent(res.event.id);
              const failed = res.binding.docs.failed.length + res.binding.refs.failed.length;
              return `已创建 #${res.event?.shortId} ${res.event?.title}`
                + `（关联 ${res.binding.docs.bound.length} 篇、参考 ${res.binding.refs.added} 篇${failed > 0 ? `，${failed} 项被拒` : ''}）`
                + (res.visibility.mode === 'hidden' ? '；当前阶段不可检索（预期行为）' : '');
            });
          }}
        />
      ) : null}
    </div>
  );
}

/**
 * 追加阶段（demo 弹窗）
 *
 * 2026-11-26 起：新阶段**不再**落到末尾 —— 末位固定为「已关闭」（收口入口），
 * 服务端会把它插到「已关闭」之前，这里如实说明，不再让用户以为自己在改终态。
 * 「进入时动作」是**类型级**字段（DESIGN 缺口②），仍只在末位那行可配。
 */
function AddStageModal(args: {
  type: EventTypeView;
  busy: boolean;
  onClose: () => void;
  onSubmit: (name: string, visibility: Visibility) => void;
}): JSX.Element {
  const [name, setName] = useState('');
  const [visibility, setVisibility] = useState<Visibility>('fts-only');

  return (
    <div className="gov-modal-mask" onClick={(e) => { if (e.target === e.currentTarget) args.onClose(); }}>
      <div className="gov-modal">
        <div className="gov-modal__head gov-modal__head--stack">
          <div>追加阶段</div>
          <div className="gov-hint" style={{ fontWeight: 400, marginTop: 2 }}>
            类型「{args.type.name}」现有 {args.type.stages.length} 个阶段，新阶段将插在末位「已关闭」之前
          </div>
        </div>
        <div className="gov-modal__body">
          <label className="gov-field">
            <span>阶段名称</span>
            <input
              className="gov-input"
              value={name}
              placeholder="如「已验证」"
              onChange={(e) => setName(e.target.value)}
            />
          </label>

          <div className="gov-field">
            <span>检索可见性</span>
            <div className="gov-seg" role="group" aria-label="检索可见性">
              {([
                ['full', '语义+全文'],
                ['fts-only', '仅全文'],
                ['hidden', '不可检索'],
              ] as Array<[Visibility, string]>).map(([value, label]) => (
                <button key={value} aria-pressed={visibility === value} onClick={() => setVisibility(value)}>{label}</button>
              ))}
            </div>
            <span className="gov-hint">决定这个阶段下的关联文档能否被 ki_search 召回。</span>
          </div>

          <div className="gov-rowbox">
            <span className="gov-hint">
              末位「已关闭」是固定收口阶段：不可停用、不可改名、不可删除。
              收口只标记结束，不再搬文档；去留在删除事件时按逐篇可见性判定。
            </span>
          </div>
        </div>
        <div className="gov-modal__foot">
          <button className="gov-btn gov-btn--sm" onClick={args.onClose}>取消</button>
          <button
            className="gov-btn gov-btn--sm gov-btn--primary"
            disabled={args.busy || !name.trim()}
            onClick={() => args.onSubmit(name.trim(), visibility)}
          >
            追加阶段
          </button>
        </div>
      </div>
    </div>
  );
}

/**
 * 流转（demo 的二次确认弹窗）：默认选中下一阶段，也可手选（含回退）。
 * 当前阶段不可选；停用阶段不可作为目标；选回已走过的阶段 = 回退，可见性一并回退。
 */
function TransitionModal(args: {
  event: EventView;
  stages: EventTypeView['stages'];
  currentKey: string;
  busy: boolean;
  onClose: () => void;
  onConfirm: (key: string) => void;
  /** 终止事件（REQ-20261217-004）：右上角按钮 → 二次确认弹窗 */
  onTerminate?: () => void;
}): JSX.Element {
  const curIdx = Math.max(0, args.stages.findIndex((s) => s.key === args.currentKey));
  const defaultTarget = (): string => {
    for (let i = curIdx + 1; i < args.stages.length; i += 1) {
      if (!args.stages[i].disabled) return args.stages[i].key;
    }
    return args.currentKey;
  };
  const [target, setTarget] = useState(defaultTarget);
  const same = target === args.currentKey;

  return (
    <div className="gov-modal-mask" onClick={(e) => { if (e.target === e.currentTarget) args.onClose(); }}>
      <div className="gov-modal">
        <div className="gov-modal__head gov-modal__head--row">
          <div>
            <div>流转事件</div>
            <div className="gov-hint">#{args.event.shortId} {args.event.title} · 当前「{args.stages[curIdx]?.name ?? '未知'}」</div>
          </div>
          {args.onTerminate ? (
            <button
              type="button"
              className="gov-btn gov-btn--sm gov-btn--danger-ghost"
              disabled={args.busy}
              title="终止事件：不触发 AI 沉淀，不改阶段与文档可见性"
              onClick={args.onTerminate}
            >
              终止事件
            </button>
          ) : null}
        </div>
        <div className="gov-modal__body">
          <div className="gov-field">
            <span>流转到</span>
            <div className="gov-stage-picker" role="group" aria-label="选择目标阶段">
              {args.stages.map((s, i) => (
                <button
                  key={s.key}
                  type="button"
                  className="gov-stage-option"
                  aria-pressed={target === s.key}
                  disabled={s.key === args.currentKey || s.disabled}
                  onClick={() => setTarget(s.key)}
                >
                  <span className="gov-stage-option__dot" />
                  <span>{s.name}</span>
                  <span className="gov-stage-option__tag">
                    {s.key === args.currentKey ? '当前' : s.disabled ? '停用' : i === curIdx + 1 ? '下一步' : i < curIdx ? '回退' : ''}
                  </span>
                </button>
              ))}
            </div>
          </div>
          <span className="gov-hint">
            默认选中下一个阶段。选已走过的阶段等于<b>回退</b>，关联文档的检索可见性会一并回退。
          </span>
        </div>
        <div className="gov-modal__foot">
          <button className="gov-btn gov-btn--sm" onClick={args.onClose}>取消</button>
          <button
            className="gov-btn gov-btn--sm gov-btn--primary"
            disabled={args.busy || same}
            onClick={() => { args.onClose(); args.onConfirm(target); }}
          >
            {same ? '已在当前阶段' : '确认流转'}
          </button>
        </div>
      </div>
    </div>
  );
}


/**
 * 终止事件二次确认弹窗（REQ-20261217-004）。
 * 复用同页 gov-modal 壳与 SinkPromptModal 同款「取消 / 确认」出口；Esc = 取消。
 */
function TerminateConfirmModal(args: {
  event: EventView;
  stageName: string;
  busy: boolean;
  onClose: () => void;
  onConfirm: () => void;
}): JSX.Element {
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') args.onClose();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [args]);

  return (
    <div className="gov-modal-mask" onClick={(e) => { if (e.target === e.currentTarget) args.onClose(); }}>
      <div className="gov-modal" role="dialog" aria-label={`终止事件 #${args.event.shortId}`}>
        <div className="gov-modal__head gov-modal__head--stack">
          <div>终止事件 #{args.event.shortId}「{args.event.title}」</div>
          <div className="gov-hint">当前「{args.stageName}」</div>
        </div>
        <div className="gov-modal__body">
          <span className="gov-hint">终止后：</span>
          <ul className="gov-modal__list">
            <li>标记为「已终止」，停止流转</li>
            <li>不触发 AI 沉淀（不会生成 wiki）</li>
            <li>关联文档的检索可见性保持当前阶段不变</li>
            <li>可随时在概要卡点「继续事件」（留在原阶段）或删除该事件</li>
          </ul>
        </div>
        <div className="gov-modal__foot">
          <button type="button" className="gov-btn gov-btn--sm" onClick={args.onClose}>取消</button>
          <button
            type="button"
            className="gov-btn gov-btn--sm gov-btn--danger"
            disabled={args.busy}
            onClick={args.onConfirm}
          >
            确认终止
          </button>
        </div>
      </div>
    </div>
  );
}

/** 筛选下拉（demo 的「类型 ▾」「未收口 ▾」）：按钮 + 浮层，不用原生 select */
function DropdownFilter(args: {
  label: string;
  value: string;
  options: Array<{ value: string; label: string }>;
  onChange: (value: string) => void;
}): JSX.Element {
  const [open, setOpen] = useState(false);
  // 点空白处收起（否则只能靠选中项关掉）
  useEffect(() => {
    if (!open) return;
    const close = (): void => setOpen(false);
    document.addEventListener('click', close);
    return () => document.removeEventListener('click', close);
  }, [open]);
  return (
    <span className="gov-dd">
      <button
        className="gov-btn gov-btn--sm"
        aria-haspopup="listbox"
        aria-expanded={open}
        title={args.label}
        onClick={(e) => { e.stopPropagation(); setOpen((v) => !v); }}
      >
        <span className="gov-dd__label">{args.label}</span> ▾
      </button>
      {open ? (
        <span className="gov-dd__menu" onClick={(e) => e.stopPropagation()}>
          {args.options.map((o) => (
            <button
              key={o.value || 'all'}
              className={`gov-dd__item${o.value === args.value ? ' gov-dd__item--on' : ''}`}
              aria-selected={o.value === args.value}
              onClick={() => { args.onChange(o.value); setOpen(false); }}
            >
              {o.label}
            </button>
          ))}
        </span>
      ) : null}
    </span>
  );
}

/** 新建事件时预选的关联文档：档位在「选择文档」那一刻确定，随文档一起暂存 */
type PickedMemberDoc = DocPickerRef & { visibility?: DocVisibilityChoiceDto };

/** 新建事件（标题 + 可选描述 + 类型 chips + 起始阶段） */
function NewEventModal(args: {
  scope: string;
  types: EventTypeView[];
  busy: boolean;
  onClose: () => void;
  onCreate: (
    title: string,
    description: string | undefined,
    typeId: string,
    stageKey: string | undefined,
    docs: PickedMemberDoc[],
    refs: DocPickerRef[],
  ) => void;
}): JSX.Element {
  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [typeId, setTypeId] = useState(args.types[0]?.id ?? '');
  const current = args.types.find((t) => t.id === typeId) ?? args.types[0] ?? null;
  const [stageKey, setStageKey] = useState(current?.stages[0]?.key ?? '');
  const stage = current?.stages.find((st) => st.key === stageKey) ?? current?.stages[0] ?? null;
  /** 创建前预选的文档（事件还不存在，只能前端暂存，提交时一并带给后端） */
  const [pickedDocs, setPickedDocs] = useState<PickedMemberDoc[]>([]);
  const [pickedRefs, setPickedRefs] = useState<DocPickerRef[]>([]);
  const [picker, setPicker] = useState<'member' | 'ref' | null>(null);
  const VIS_TEXT: Record<Visibility, string> = { full: '语义+全文', 'fts-only': '仅全文', hidden: '不可检索' };
  /** 三选一的展示文案（预选清单里回显用户选的档位） */
  const CHOICE_TEXT: Record<DocVisibilityChoiceDto, string> = {
    stage: '跟随阶段',
    searchable: '可检索',
    hidden: '不可检索',
  };

  return (
    <div className="gov-modal-mask" onClick={(e) => { if (e.target === e.currentTarget) args.onClose(); }}>
      <div className="gov-modal">
        <div className="gov-modal__head gov-modal__head--stack">
          <div>新建事件</div>
          <div className="gov-hint" style={{ fontWeight: 400, marginTop: 2 }}>
            事件把一批文档绑在一条处理链上，阶段决定它们能不能被检索到
          </div>
        </div>
        <div className="gov-modal__body">
          <label className="gov-field">
            <span>事件标题</span>
            <input className="gov-input" value={title} placeholder="如「登录页白屏」" onChange={(e) => setTitle(e.target.value)} />
          </label>

          <label className="gov-field">
            <span>事件描述（可选）</span>
            <textarea
              className="gov-textarea"
              rows={3}
              maxLength={4000}
              value={description}
              placeholder="现象、报错信息、复现路径等（会注入 AI 分析上下文）"
              onChange={(e) => setDescription(e.target.value)}
            />
          </label>

          <div className="gov-field">
            <span>事件类型</span>
            <div className="gov-seg" role="group" aria-label="事件类型">
              {args.types.map((t) => (
                <button
                  key={t.id}
                  aria-pressed={t.id === typeId}
                  onClick={() => {
                    setTypeId(t.id);
                    setStageKey(t.stages[0]?.key ?? '');
                  }}
                >
                  {t.name}
                </button>
              ))}
            </div>
            <span className="gov-hint">类型决定阶段列表与每阶段的检索可见性。</span>
          </div>

          <div className="gov-field">
            <span>起始阶段</span>
            <div className="gov-rowbox">
              <select
                className="gov-select gov-inline-select"
                value={stageKey}
                onChange={(e) => setStageKey(e.target.value)}
              >
                {(current?.stages ?? []).map((st) => (
                  <option key={st.key} value={st.key} disabled={st.disabled}>
                    {st.name}{st.disabled ? '（停用）' : ''}
                  </option>
                ))}
              </select>
              <span className={`gov-vis gov-vis--${stage ? VIS_CLASS[stage.visibility] : 'hidden'}`}>
                <span className="gov-vis__dot" />
                {stage ? VIS_TEXT[stage.visibility] : '—'}
              </span>
              <span className="gov-rowbox__hint">
                {stage?.visibility === 'full' ? '新挂的文档可被语义检索' : '新挂的文档默认不参与语义检索'}
              </span>
            </div>
          </div>

          <div className="gov-field">
            <span>
              关联文档（可选）
              <span className="gov-hint" style={{ marginLeft: 8, fontWeight: 400 }}>选择时可指定可见性；未指定则随起始阶段</span>
            </span>
            {pickedDocs.map((d) => (
              <div className="gov-rowbox" key={`${d.group}/${d.name}`}>
                <span className="gov-cand__name">{d.name}</span>
                <span className="gov-cell-muted">{d.group}</span>
                <span className="gov-cell-muted">{CHOICE_TEXT[d.visibility ?? 'stage']}</span>
                <button
                  className="gov-btn gov-btn--ghost gov-btn--sm"
                  onClick={() => setPickedDocs((prev) => prev.filter((x) => !(x.group === d.group && x.name === d.name)))}
                >
                  ×
                </button>
              </div>
            ))}
            <div className="gov-rowbox">
              <button className="gov-btn gov-btn--ghost gov-btn--sm" onClick={() => setPicker('member')}>
                ＋ 选择关联文档
              </button>
              <span className="gov-rowbox__hint">已选 {pickedDocs.length} 篇（单事件上限 50）</span>
            </div>
          </div>

          <div className="gov-field">
            <span>
              参考文档（可选）
              <span className="gov-hint" style={{ marginLeft: 8, fontWeight: 400 }}>只建立引用，不随阶段变化，也不改变文档分类</span>
            </span>
            {pickedRefs.map((d) => (
              <div className="gov-rowbox" key={`${d.group}/${d.name}`}>
                <span className="gov-cand__name">{d.name}</span>
                <span className="gov-cell-muted">{d.group}</span>
                <button
                  className="gov-btn gov-btn--ghost gov-btn--sm"
                  onClick={() => setPickedRefs((prev) => prev.filter((x) => !(x.group === d.group && x.name === d.name)))}
                >
                  ×
                </button>
              </div>
            ))}
            <div className="gov-rowbox">
              <button className="gov-btn gov-btn--ghost gov-btn--sm" onClick={() => setPicker('ref')}>
                ＋ 选择参考文档
              </button>
              <span className="gov-rowbox__hint">已选 {pickedRefs.length} 条（单事件上限 50）</span>
            </div>
          </div>

          <span className="gov-hint">
            创建后仍可在详情里继续增删；收口只是标记结束，不再搬文档（去留在删除事件时按逐篇可见性判定）。
          </span>

          {picker ? (
            <DocPickerModal
              scope={args.scope}
              searchScope={args.scope}
              mode={picker}
              existing={picker === 'member' ? pickedDocs : pickedRefs}
              alsoPicked={picker === 'member' ? pickedRefs : pickedDocs}
              /*
               * 预览必须用**用户当前所选阶段**（不是事件页的阶段）：
               * 新建时事件还不存在，传错了会让「跟随阶段」显示成另一阶段的档位。
               */
              {...(picker === 'member' && stage ? { stageVisibility: stage.visibility, stageName: stage.name } : {})}
              busy={args.busy}
              onClose={() => setPicker(null)}
              onAdd={(docs, visibility) => {
                if (picker === 'member') {
                  /* 批量语义：一次选择应用于本批全部（S05 §3.8 决策 1） */
                  setPickedDocs((prev) => [...prev, ...docs.map((d) => ({ ...d, visibility }))]);
                } else {
                  setPickedRefs((prev) => [...prev, ...docs]);
                }
              }}
            />
          ) : null}
        </div>
        <div className="gov-modal__foot">
          <button className="gov-btn gov-btn--sm" onClick={args.onClose}>取消</button>
          <button
            className="gov-btn gov-btn--sm gov-btn--primary"
            disabled={args.busy || !title.trim() || !typeId}
            onClick={() => args.onCreate(
              title.trim(),
              description.trim() || undefined,
              typeId,
              stageKey || undefined,
              pickedDocs,
              pickedRefs,
            )}
          >
            创建事件
          </button>
        </div>
      </div>
    </div>
  );
}


/**
 * 新建事件类型（demo 弹窗：名称 + 回车加阶段 + 复用已有 + 终态动作）
 *
 * 2026-11-26 起末位固定为「已关闭」：弹窗**预置且锁定**（不可删 / 不可移 / 不可拖），
 * 用户只录中间阶段。与后端 `createType` 的自动补齐同一口径 —— 前端预置是为了让用户
 * 提交前就看到真实形状，而不是提交后被系统偷偷加一行。
 */
const LOCKED_STAGE_NAME = '已关闭';

function NewTypeModal(args: {
  types: EventTypeView[];
  onClose: () => void;
  onCreate: (payload: {
    name: string;
    description?: string;
    stages: Array<{ name: string; visibility: Visibility }>;
    terminalAction: 'keep' | 'trash';
  }) => void;
}): JSX.Element {
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [stages, setStages] = useState<Array<{ name: string; visibility: Visibility }>>([
    { name: '进行中', visibility: 'hidden' },
    { name: LOCKED_STAGE_NAME, visibility: 'full' },
  ]);
  const [draft, setDraft] = useState('');
  const [reuseFrom, setReuseFrom] = useState('');
  const [dragIndex, setDragIndex] = useState<number | null>(null);
  // 拖拽源用 ref：dragstart 与 drop 同 tick 触发，state 尚未刷新会读到 null
  const dragFrom = useRef<number | null>(null);
  const [action, setAction] = useState<'keep' | 'trash'>('keep');

  const VIS_TEXT: Record<Visibility, string> = { full: '语义+全文', 'fts-only': '仅全文', hidden: '不可检索' };
  const CYCLE: Visibility[] = ['hidden', 'fts-only', 'full'];

  const addStage = (): void => {
    const v = draft.trim();
    if (!v) return;
    // 末位已有同名：静默忽略（用户可能只是在复述规则，不该因此卡住提交）
    if (v === LOCKED_STAGE_NAME) {
      setDraft('');
      return;
    }
    // 插到末位之前：末位是收口入口，不能被新阶段顶掉
    setStages((prev) => [...prev.slice(0, -1), { name: v, visibility: 'hidden' }, ...prev.slice(-1)]);
    setDraft('');
  };

  const applyReuse = (id: string): void => {
    setReuseFrom(id);
    if (!id) return;
    const src = args.types.find((t) => t.id === id);
    if (!src) return;
    const copied = src.stages.map((st) => ({ name: st.name, visibility: st.visibility }));
    const closing = copied.find((s) => s.name === LOCKED_STAGE_NAME);
    const rest = copied.filter((s) => s !== closing);
    // 源类型可能是未迁移的老形状（末位叫「已完成 / 已上线」），复制后同样要补末位
    setStages([...rest, closing ?? { name: LOCKED_STAGE_NAME, visibility: 'full' as Visibility }]);
    setAction(src.terminalAction);
  };

  const moveStage = (from: number, to: number): void => {
    const last = stages.length - 1;
    // 末位锁定：它自己不动，其它阶段也不能被挪到它之后
    if (from === last) return;
    if (to < 0 || to > last - 1) return;
    setStages((prev) => {
      const next = [...prev];
      const [moved] = next.splice(from, 1);
      next.splice(to, 0, moved);
      return next;
    });
  };

  const canSubmit = name.trim().length > 0 && stages.length >= 2;

  return (
    <div className="gov-modal-mask" onClick={(e) => { if (e.target === e.currentTarget) args.onClose(); }}>
      <div className="gov-modal">
        <div className="gov-modal__head gov-modal__head--stack">
          <div>新建事件类型</div>
          <div className="gov-hint" style={{ fontWeight: 400, marginTop: 2 }}>
            已预置「进行中 → 已关闭」两条骨架；中间阶段按需添加，创建后仍可继续追加
          </div>
        </div>
        <div className="gov-modal__body">
          <label className="gov-field">
            <span>类型名称</span>
            <input
              className="gov-input"
              value={name}
              placeholder="如「线上事故」「技术调研」"
              onChange={(e) => setName(e.target.value)}
            />
          </label>

          <label className="gov-field">
            <span>类型描述（可选）</span>
            <textarea
              className="gov-input"
              rows={2}
              value={description}
              maxLength={200}
              placeholder="一句话说明这类事件装什么，如「线上可用性故障；从发现到复盘的处置过程」"
              onChange={(e) => setDescription(e.target.value)}
            />
            <span className="gov-hint">{description.length}/200</span>
            <span className="gov-hint">
              会显示在类型 tab 下方，也会提供给 <code>ki_event_type_list</code> —— AI 选类型时优先看它。
            </span>
          </label>

          <div className="gov-field">
            <span>阶段（按回车逐个添加，可拖动排序）</span>
            <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginBottom: 6 }}>
              {stages.map((st, i) => {
                const locked = i === stages.length - 1;
                return (
                  <span
                    key={`${st.name}-${i}`}
                    className="gov-badge gov-badge--kb"
                    draggable={!locked}
                    onDragStart={() => {
                      if (locked) return;
                      dragFrom.current = i;
                      setDragIndex(i);
                    }}
                    onDragOver={(e) => e.preventDefault()}
                    onDrop={() => {
                      const from = dragFrom.current;
                      // 丢到末位 = 想挪到它之后，一律无效（末位永远是最后一条）
                      if (locked || from === null || from === i) return;
                      moveStage(from, i);
                      dragFrom.current = null;
                      setDragIndex(null);
                    }}
                    onDragEnd={() => { dragFrom.current = null; setDragIndex(null); }}
                    style={{ gap: 6, cursor: locked ? 'default' : 'grab', opacity: dragIndex === i ? 0.45 : 1 }}
                    title={locked ? '末位「已关闭」固定：不可删除 / 不可改名 / 不可移动' : '按住拖动可调整阶段顺序'}
                  >
                    {i + 1} {st.name}
                    {locked ? <span style={{ fontSize: 10 }}>末位·收口</span> : null}
                    <button
                      className="gov-btn gov-btn--ghost gov-btn--sm"
                      style={{ padding: '0 4px' }}
                      title={`点击循环切换可见性（当前：${VIS_TEXT[st.visibility]}）`}
                      onClick={() => setStages((prev) => prev.map((item, idx) => idx === i
                        ? { ...item, visibility: CYCLE[(CYCLE.indexOf(item.visibility) + 1) % CYCLE.length] }
                        : item))}
                    >
                      ●
                    </button>
                    <button
                      className="gov-btn gov-btn--ghost gov-btn--sm"
                      style={{ padding: '0 4px' }}
                      disabled={locked || i === 0}
                      title="前移"
                      onClick={() => moveStage(i, i - 1)}
                    >
                      ←
                    </button>
                    <button
                      className="gov-btn gov-btn--ghost gov-btn--sm"
                      style={{ padding: '0 4px' }}
                      // 倒数第二条也不能后移：那会把自己排到末位之后
                      disabled={locked || i === stages.length - 2}
                      title="后移"
                      onClick={() => moveStage(i, i + 1)}
                    >
                      →
                    </button>
                    <button
                      className="gov-btn gov-btn--ghost gov-btn--sm"
                      style={{ padding: '0 4px' }}
                      disabled={locked || stages.length <= 1}
                      title={locked ? '末位「已关闭」不可删除' : '删除该阶段'}
                      onClick={() => setStages((prev) => prev.filter((_, idx) => idx !== i))}
                    >
                      ×
                    </button>
                  </span>
                );
              })}
            </div>
            <input
              className="gov-input"
              value={draft}
              placeholder="输入阶段名后按回车，如「排查中」"
              onChange={(e) => setDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  addStage();
                }
              }}
            />
            <span className="gov-hint">
              先输入的排最前；末位「已关闭」由系统预置并锁定（收口阶段，不可删 / 不可移）。
              点圆点按下面三档循环切换：&nbsp;● 语义+全文　○ 仅全文　○ 不可检索
            </span>
            <span className="gov-hint">决定这个阶段下的文档能否被 ki_search 召回。</span>
          </div>

          <label className="gov-field">
            <span>复用已有类型的阶段</span>
            <select className="gov-select" value={reuseFrom} onChange={(e) => applyReuse(e.target.value)}>
              <option value="">不复用，自己录入</option>
              {args.types.map((t) => <option key={t.id} value={t.id}>复制「{t.name}」的 {t.stages.length} 个阶段</option>)}
            </select>
            <span className="gov-hint">复用是复制一份副本，此后两边各改各的；源类型后续调整阶段，不会影响这个新类型。</span>
          </label>

          <div className="gov-field">
            <span>终态动作（最后一阶段 · 当前不生效）</span>
            <div className="gov-seg" role="group" aria-label="终态动作">
              {([['keep', '保留在库'], ['trash', '移入回收站']] as Array<['keep' | 'trash', string]>).map(([v, label]) => (
                <button key={v} aria-pressed={action === v} onClick={() => setAction(v)}>{label}</button>
              ))}
            </div>
            <span className="gov-hint">
              字段保留供将来做类型级默认策略。收口不再搬文档：文档去留在删除事件时按逐篇可见性判定
              （可检索 → 保留，不可检索 → 进回收站）。
            </span>
          </div>

          <span className="gov-hint">
            新建类型后，它会出现在事件列表的「类型」筛选里；事件可随时切换类型，已有相关文档不受影响。
          </span>
        </div>
        <div className="gov-modal__foot">
          <button className="gov-btn gov-btn--sm" onClick={args.onClose}>取消</button>
          <button
            className="gov-btn gov-btn--sm gov-btn--primary"
            disabled={!canSubmit}
            onClick={() => args.onCreate({
              name: name.trim(),
              // 空描述不上传字段：后端「省略 = 不改」，「空串 = 清除」在新建场景没有意义
              ...(description.trim() ? { description: description.trim() } : {}),
              stages,
              terminalAction: action,
            })}
          >
            创建类型
          </button>
        </div>
      </div>
    </div>
  );
}
