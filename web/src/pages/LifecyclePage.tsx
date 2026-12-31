/**
 * 文档分类页（REQ-20261113-004 · S-07）
 *
 * 界面以 `demo/index.html` 的分类页为基线：页头面包屑、分段筛选（带各档计数）、
 * 搜索、按剩余天数排序、含「期限 / 事件」与「最后活跃」列的表格、底部虚线说明块。
 *
 * 数据来自 `GET /governance/docs`（分片现算，一次带回分类 / 剩余天数 / 事件与阶段），
 * 不用 `/api/doc/list` —— 那个接口不含分类，逐篇再查会变成 N+1。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import '@/styles/governance.css';
import { pageNumbers } from '@/lib/pager';
import { useScopeValue } from '@/lib/scopeContext';
import { useAuth } from '@/lib/authContext';
import { ModuleDrawer } from '@/components/ModuleDrawer';
import { getDocContent } from '@/api/httpApi';
import { getBlockedDocContent } from '@/api/governanceApi';
import {
  applyLifecycle, applyLifecycleBatch, listEventTypes, listGovernanceDocs, unblockDoc,
  GovernanceApiError,
  type EventTypeView, type GovernanceDocItem, type GovernanceLifecycleCounts, type LifecycleKind,
} from '@/api/governanceApi';
import {
  govDocKey, govFailedMembers, govFailedNotice, govFailedTitle, govGroupLabel, isGovernanceView, VIEW_WRITE_HINT,
  type GovFailedMember,
} from '@/lib/governanceView';
/*
 * 时间窗档位与「新增/变更」判定**复用浏览页那一份**（REQ-20261204-002）。
 * 站点规则：涉及前端开发不要重复造轮子，抽象成公共组件/公共模块复用。
 */
import {
  SINCE_OPTIONS, sinceLabel, docChangeKind, type SinceKey,
} from '@/lib/browseFilters';
/*
 * 绝对日期时间格式复用数据源页那一份（`YYYY-MM-DD HH:mm`）。
 * 不在本页另写一份：站内规则是"涉及前端开发不要重复造轮子"，
 * 而且这一列已经去掉了相对时间（"3 天前"答不了"具体哪一刻变的"）。
 */
import { formatDateTime } from '@/lib/datasourceSchedule';
/*
 * 分类红点的已读水位（2026-12-07）：与侧栏共用同一份判据与存储键。
 * 本页负责「写水位 + 广播」，侧栏负责「读水位 + 亮红点」。
 */
import {
  docsRowWatermark, ensureDocsFloor, isDocRowUnread, isDocsKindUnread, markDocsKindSeen,
  notifyDocsReadChanged, pickInitialDocsTab, readDocsFloor, readDocsSeenNew, readDocsSeenUpdated,
} from '@/lib/docsNotice';

/**
 * 筛选视角（REQ-20261204-002）。
 *
 * 前两个是**伪分类**：它们不是 `LifecycleKind`，从不写进文档，只切换「看哪一批」——
 * 语义是「最近新增 / 最近变更」的时间视图，与 wiki/临时/事件这类**真实分类**互斥单选。
 *
 * ★ `'all'` 只作内部「不过滤」状态保留（批量操作刷新后等场景用得到），
 *   界面上已移除「全部」tab（2026-12-04 用户反馈：它与 wiki 数字重复、点了没变化）。
 * ★ 为什么做成互斥而不是叠加：叠加会产生组合爆炸，tab 条放不下（窄屏更糟），
 *   而用户要的是"最近动过什么"这一个视图，不是分类矩阵。
 * ★ 为什么不叫「最近」：`lastUsedTime`（最近被读取）与 `constants.ts recentHours=48`
 *   的冷热分档已占用这个词，再叫「最近」会和「按最近活跃排序」混淆。
 */
type TimeFilter = 'new' | 'updated';
/**
 * `blocked` = 「已屏蔽」视图（REQ-20261210-002）：与生命周期正交的独立筛选，
 * 只由服务端按 `visibility=blocked` 返回显式屏蔽文档，也是唯一的解除入口。
 */
type Filter = 'all' | LifecycleKind | TimeFilter | 'blocked';

/** 伪分类集合（判断某个 filter 是否走时间维度） */
const TIME_FILTERS: readonly Filter[] = ['new', 'updated'];
function isTimeFilter(f: Filter): f is TimeFilter {
  return TIME_FILTERS.includes(f);
}

/**
 * 时间窗档位——**直接复用浏览页同一组枚举与文案**（`@/lib/browseFilters`）。
 * 不在本页另写一份：两处口径必须一致，复制即漂移。
 */
const SINCE_DEFAULT: SinceKey = '24h';

/**
 * 客户端分页（2026-11-16 用户确认）：默认 20，可选 20 / 50 / 100。
 * 与数据源页 / 任务页（默认 10）不同：这里是紧凑表格行（约 34px），10 行/页要翻
 * 15 页才看完一个 144 篇的库；那两页是卡片列表，行高更大，10 行并不显得太空。
 */
const PAGE_SIZE_DEFAULT = 20;
const PAGE_SIZE_OPTIONS = [20, 50, 100] as const;

const KIND_TEXT: Record<LifecycleKind, string> = { wiki: 'wiki', temp: '临时', event: '事件' };
const BADGE_CLASS: Record<LifecycleKind, string> = {
  wiki: 'gov-badge gov-badge--wiki',
  temp: 'gov-badge gov-badge--temp',
  event: 'gov-badge gov-badge--event',
};

function remainClass(days: number | null): string {
  if (days === null) return 'gov-days gov-days--none';
  if (days <= 2) return 'gov-days gov-days--hot';
  if (days <= 5) return 'gov-days gov-days--warm';
  return 'gov-days gov-days--calm';
}

function formatMonthDay(ms?: number | null): string {
  if (!ms) return '—';
  const d = new Date(ms);
  return `${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function seenText(ms?: number | null): string {
  if (!ms) return '—';
  const days = Math.floor((Date.now() - ms) / 86_400_000);
  if (days <= 0) return '今天';
  if (days === 1) return '昨天';
  if (days < 30) return `${days} 天前`;
  return `${Math.floor(days / 30)} 个月前`;
}

interface EditTarget {
  group: string;
  name: string;
  lifecycle: LifecycleKind;
  ttlDays?: number;
  eventId?: string;
  imported: boolean;
}

export function LifecyclePage(): JSX.Element {
  // scope 目前只读（页头展示）：真正的切换器在顶栏，治理页跟随顶栏 scope
  // 跟顶部 scope 选择器走（写死 'default' 会让页头徽标与实际查询的库不一致）
  const scope = useScopeValue();
  const [group] = useState('');
  const [keyword, setKeyword] = useState('');
  /**
   * 默认停在「新增」—— tab 条的**第一个**（2026-12-07 用户要求）。
   *
   * 进页面第一眼要回答的是"最近新增了什么"，而不是一张把全库摊平的 wiki 列表。
   * 选中伪分类会连带三件事：列表按 `since` + `change=new` 在服务端过滤、表头「最后活跃」
   * 变「变更时间」、工具条的「按剩余天数排序」换成时间档位 —— 这些是「新增」这个视角
   * 本来的形态，不是副作用。
   *
   * ★ 不可退回 `'all'`：界面已无「全部」tab，`'all'` 会让六个 tab 全都不选中（空态）。
   */
  const [filter, setFilter] = useState<Filter>('new');
  /**
   * 首屏 tab 是否已定（2026-12-07「落第一个有红点的分类」）。
   *
   * 红点状态要等服务端回 `docsMaxCreatedAt/UpdatedAt` 才知道，在此之前选谁都可能是错的。
   * 用户拍板「等决定完再渲染」—— 决定前不画表格，避免"先画新增、再跳到变更"的闪变。
   *
   * ★ 三态而不是布尔：`'pending'`（等数据）→ `'done'`（已决定，之后永不重判）。
   *   一旦 `done`，切 tab / 刷新 / 切 scope 都不许再改 —— 否则用户手动切到 wiki 后
   *   会被下一次数据回来拽走。
   */
  const [initialTabState, setInitialTabState] = useState<'pending' | 'done'>('pending');
  /**
   * 时间窗档位（仅伪分类生效）。**默认 24 小时**（用户拍板）。
   * 切回 wiki/临时/事件 时不清空：用户调过的档位是有意选择，来回切 tab 不该重置。
   */
  const [since, setSince] = useState<SinceKey>(SINCE_DEFAULT);
  const [sortByRemain, setSortByRemain] = useState(false);
  /**
   * 列表数据与它所属的视角绑定在同一 state：切 tab 时 `filter` 先变，但表格仍按上一视角 `docsFilter`
   * 渲染旧数据，直到新数据到位时一次渲染同时替换 docs + docsFilter —— 避免「新表头/新高亮套旧行」的中间帧闪烁。
   */
  const [dataView, setDataView] = useState<{ items: GovernanceDocItem[]; filter: Filter }>({ items: [], filter });
  const { items: docs, filter: docsFilter } = dataView;
  /** 服务端返回的**过滤后全量篇数**：`docs` 一次只取前 200 篇，两者不等即被截断 */
  const [total, setTotal] = useState(0);
  const [types, setTypes] = useState<EventTypeView[]>([]);
  /**
   * 视图元信息（null = 单库）：成员库 / 被跳过的成员 / 是否被截断。
   * 它是页面「只读形态」的总开关 —— 提示条、库归属、写禁用全部依赖它。
   */
  const [viewInfo, setViewInfo] = useState<{
    members: string[];
    skipped: Array<{ scope: string; reason: string }>;
    truncated: boolean;
    /** 读取失败的成员库（后端 buckets[].error）：不显示就等于「数据凭空少了」 */
    failed: GovFailedMember[];
  } | null>(null);
  /** 服务端全量分档计数（旧 daemon 缺失时回退按已加载列表统计） */
  const [lifecycleCounts, setLifecycleCounts] = useState<GovernanceLifecycleCounts | null>(null);
  /**
   * 「新增 / 变更」两 tab 的计数（服务端算，时间窗内、不受当前 change 影响）。
   * null = 当前不是伪分类视角 / 旧 daemon 无该字段 → 回退按已加载列表统计。
   */
  const [changeCounts, setChangeCounts] = useState<{ new: number; updated: number } | null>(null);
  /** 被时间窗排除的「无时间记录」篇数（老数据）：不提示会被判成功能失效 */
  const [undatedExcluded, setUndatedExcluded] = useState(0);
  /**
   * 后端是否支持按时间筛选（凭响应里有没有 `changeCounts` 判定）。
   * 用于**禁用**时间档位按钮：不支持时让用户反复点档位、每次都弹同一句报错，是更糟的体验。
   */
  const [timeUnsupported, setTimeUnsupported] = useState(false);
  /**
   * 后端是否支持服务端的分类过滤（`lifecycle` 参数，2026-12-07）。
   *
   * 旧 daemon 不认识该参数会静默忽略、返回整库列表 —— 此时前端必须退回二次筛，
   * 否则点「事件」会列出全库所有文档（类别都不对，比空表更误导）。
   * 判据与 `timeUnsupported` 同源（响应缺 `changeCounts` 即旧后端），但不合并成
   * 同一个 state：一个是「时间档位能不能用」，一个是「列表要不要前端兜底筛」，
   * 将来任一能力单独变化时不该牵连另一个。
   */
  const [lifecycleUnsupported, setLifecycleUnsupported] = useState(false);
  /**
   * 全库「最近新增 / 最近变更」时间戳（2026-12-07）：服务端下发的**不受时间窗约束**的值，
   * 用来算两个 tab 上要不要挂"有新东西"的点。
   *
   * ★ 不能用 `changeCounts` 判：那是窗口内的计数，用户把档位调到 1h 看到 0
   *   就会以为"没有新的"，而实际上只是窗口太窄。
   */
  const [docsTime, setDocsTime] = useState<{ maxCreatedAt: number; maxUpdatedAt: number }>({ maxCreatedAt: 0, maxUpdatedAt: 0 });
  /** 两个 tab 各自的未读态（侧栏红点与它们共用 `hasDocsNotice` 同一套判据） */
  const [tabUnread, setTabUnread] = useState<{ new: boolean; updated: boolean }>({ new: false, updated: false });
  /**
   * 行级高亮用的**水位快照**（2026-12-08 方案 A）：进 tab 那一刻的有效水位，之后不再变。
   *
   * ★ 为什么必须是快照、不能渲染时现读 `readDocsSeen*`：
   *   同一个 effect 里算完未读态就会「看到即灭」把水位推到最新。若渲染时现读，
   *   此时水位已等于全库最大值 —— 每行都 `docAt > watermark` 为假，高亮一帧都不出现
   *   （真机实测踩过：13 行、0 个高亮）。
   * ★ 快照在推水位**之前**取，语义才成立：「这一行是不是我上次看到的之后新增/变更的」。
   */
  const [rowWatermark, setRowWatermark] = useState<{ new: number; updated: number }>({ new: 0, updated: 0 });
  /**
   * 已为哪个视角（`scope\0filter`）拍过水位快照。
   *
   * ★ 用 ref 去重是**必须**的，不是优化：本 effect 会在 `setInitialTabState('done')`
   *   与 `docsTime` 变化后**再跑一遍**；若无条件重拍，第二遍取到的已是刚推满的水位
   *   → 高亮被自己抹掉（这正是第一版真机不显示的原因）。
   */
  const rowSnapshotKeyRef = useRef('');
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState<number>(PAGE_SIZE_DEFAULT);
  const [message, setMessage] = useState<{ tone: 'ok' | 'err'; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [editing, setEditing] = useState<EditTarget | null>(null);
  const [presetOpen, setPresetOpen] = useState(false);
  /**
   * 点开正文的文档（文档名列）。null = 未打开。
   * 复用全站阅读器 `ModuleDrawer`（与浏览页 / 任务页 / 数据源页 / 事件页同一形态）：
   * 分类页最常问的是「这篇为什么是临时/事件」，跳转过去看原文比反复跨页便宜。
   */
  const [docTarget, setDocTarget] = useState<{ scope: string; group: string; name: string; blocked?: boolean; reason?: string } | null>(null);

  /**
   * 切 scope 时收起正文抽屉：`ModuleDrawer` 载入正文后不再重取（`if (content !== null) return`），
   * 留着会在新 scope 下继续显示上一个库的正文 —— 静默串库比直接收起更糟。
   * 页码同样归 1：新库的篇数与本页无关，沿用旧页码可能直接落在空白页。
   */
  useEffect(() => { setDocTarget(null); setPage(1); }, [scope]);

  /**
   * 只读账号（R34 / S-07 §3.4）：**页面可进、数据可看，写入口一律禁用**。
   * 前端禁用只是体验层——后端 `knowledge.write` 权限点仍会 403 兜底，
   * 所以这里不做"藏起来"，而是禁用 + 说明原因，避免用户点了才发现没权限。
   */
  const { can, status: authStatus } = useAuth();
  const canWrite = can('knowledge.write');
  const readOnlyHint = canWrite ? undefined : '需要写权限';
  // 鉴权还在加载时 permissions 为空 → 按钮先禁用（保守），但**不弹"只读"横幅**，避免每次进页闪一下
  const showReadOnlyHint = !canWrite && authStatus !== 'loading';

  /** 视图形态总开关：提示条、库归属、写入口禁用全部由它决定 */
  const isView = viewInfo !== null;

  const keyOf = (doc: { scope?: string; group: string; name: string }): string => govDocKey(doc);

  const load = useCallback(async () => {
    try {
      /*
       * 先清掉上一条提示。`load` 是"换视角/换条件"的统一入口，而 message 属于**上一次**
       * 操作的结果：不清就会留下一条与当前列表无关的横幅 —— 最典型的是"旧后端不支持时间筛选"
       * 的红色错误在切回 wiki tab 后还挂着，用户会以为 wiki 视图也坏了。
       */
      setMessage(null);
      /*
       * `since` **总是**下发，`change` 只在伪分类视角下发（用户反馈 #3 #4 的修复点）。
       *
       * 为什么 since 要常带：伪分类的「新增 8 / 变更 232」是**四个 tab 共用的时间范围**
       * 下的一组计数，切到 wiki/临时/事件 时那两个数字不该消失（用户明确要求"切换分类时
       * 统计不要消失"）。后端约定 `since` 存在 → 只负责统计、不筛列表，`change` 存在才筛列表，
       * 所以常带 since 不会让 wiki 列表被时间窗收窄。
       *
       * ★ 列表过滤必须在**服务端**做：本页固定 `limit: 200`，前端过滤会把「没加载到的那部分」
       *   错判成「没有」——一个 300 篇的库里最近 24h 的 5 篇可能压根没被取回。
       */
      const timeScoped = isTimeFilter(filter);
      /*
       * 真分类（wiki / 临时 / 事件）在**服务端**筛（2026-12-07）。
       *
       * 原先前端在已加载的 200 条里 `docs.filter(d => d.lifecycle === filter)`，
       * 而带 `since` 时服务端按时间倒序再切片 —— 时间戳较旧的事件文档被挤出前 200 条，
       * 于是 tab 上「事件 7」、列表却「没有匹配的文档」（真机报障）。
       * 计数是整库口径，列表若只看前 200 条，两者永远没有一致性保证。
       *
       * ★ `'all'` 是内部「不过滤」状态（界面已无「全部」tab），不能当下发值传给服务端。
       * ★ 与伪分类互斥：两组 tab 各下发其一的过滤参数，不同时给。
       */
      const list = await listGovernanceDocs(scope, {
        ...(group ? { group } : {}), ...(keyword ? { q: keyword } : {}), limit: 200,
        /*
         * 「已屏蔽」视图的**列表**不受时间窗 / 伪分类影响：它展示的是全部显式屏蔽文档。
         * 但 `since` 仍要传 —— 服务端的 `since` **只用于统计** changeCounts（「新增/变更」
         * 两个 tab 的数字），列表收窄只由 `change` 参数决定。不传会让那两个数字变空。
         */
        ...(filter === 'blocked'
          ? { visibility: 'blocked' as const, since }
          : {
              since,
              ...(timeScoped
                ? { change: filter }
                : filter === 'all' ? {} : { lifecycle: filter }),
            }),
      });
      const view = isGovernanceView(list);
      /*
       * 旧 daemon 兼容闸门（challenger 抓到的静默错误）：
       * 旧后端**不认识** `since` / `change`，会当没传、直接忽略。
       *
       * ★ 现在 `since` 总是下发，所以「响应缺 `changeCounts`」= 后端不认识时间参数，
       *   一律认定不支持（用于禁用时间档位按钮）。
       * ★ 但只有**伪分类视角**下这个不支持会造成错误结果：那时列表本该只含窗口内文档，
       *   旧后端会给全库列表 —— 必须回落 wiki（见下方分支）。wiki/临时/事件 视角本来就是
       *   全库，不受影响，不打扰用户。
       */
      /*
       * ★ 判据必须区分「请求带没带 since」（REQ-20261210-002 修）：
       *   服务端只在**带 since 时**返回 `changeCounts`。切到「已屏蔽」tab 时我们刻意
       *   不下发 since（否则已屏蔽列表会被时间窗收窄），响应自然没有 `changeCounts` ——
       *   旧判据 `!list.changeCounts` 会把它误判成"旧后端不支持时间筛选"，
       *   进而把「新增 / 变更」两个 tab 置灰、并把真分类降级成前端筛（漏数据）。
       *   正确口径：非「已屏蔽」视角才以 changeCounts 判后端能力。
       */
      const backendNoTime = filter !== 'blocked' && !list.changeCounts;
      setTimeUnsupported(backendNoTime);
      /*
       * 旧 daemon **也不认识 `lifecycle`**（2026-12-07 引入该参数时的新闸门）：
       * 它会当没传、返回整库列表。此时若前端也不再二次筛，点「事件」会看到全库所有文档
       * —— 比原来「筛出 0 条」更糟（至少那个是诚实的空表）。
       *
       * 判据沿用同一套能力探测思路：新版响应必带 `changeCounts`（`since` 总是下发），
       * 缺它即旧后端。旧后端下退回**前端筛**（只能筛前 200 条，会不准，但不至于错到类别之外）。
       */
      const backendNoLifecycle = backendNoTime;
      setLifecycleUnsupported(backendNoLifecycle);
      if (backendNoTime && timeScoped) {
        /*
         * 旧 daemon：伪分类视角自动**回落 wiki**（2026-12-07 用户拍板），不再一进页面就红字报错。
         *
         * 为什么必须回落而不是留在伪分类：默认 tab 现在就是「新增」，闸门若不回落，
         * 每次进分类页（以及刷新、切 scope）都是一张空表 + 一条红色错误 —— 兼容问题
         * 变成默认体验，比功能少一点严重得多。
         *
         * ★ 提示**不走 `message`**：`setFilter('wiki')` 会立刻触发下一次 load，而 load 开头
         *   就 `setMessage(null)` —— 提示会自己把自已擦掉。改用派生状态（`timeUnsupported`）
         *   在结果区常驻渲染一句说明，刷新、切 scope 后依旧在，且不会随操作消失。
         *
         * 不会成环：`setFilter('wiki')` 触发下一次 load，那时 `timeScoped` 为 false，
         * 闸门不再命中（依赖是 [scope, group, keyword, filter, since]，没有别的东西再改 filter）。
         */
        setChangeCounts(null);
        setUndatedExcluded(0);
        /*
         * 顺手把这次响应直接当 wiki 列表用：旧后端忽略了 `since`/`change`，返回的
         * **就是**全库列表（与 wiki 视角同一份数据）。先填上再重取，避免回落瞬间
         * 闪一帧空表；随后的重取只会把同一份数据再确认一次。
         */
        setDataView({ items: list.items, filter: 'wiki' });
        setTotal(list.total);
        setFilter('wiki');
      } else {
        setDataView({ items: list.items, filter });
        setTotal(list.total);
        /*
         * 计数**不再限定伪分类视角**：`since` 现在总是下发，服务端总返回 `changeCounts`，
         * 于是切到 wiki/临时/事件 时「新增 / 变更」的数字仍然在（用户要求）。
         * 后端不回该字段（旧 daemon）则为 null，标签退化为不显示数字。
         */
        setChangeCounts(list.changeCounts ?? null);
        setUndatedExcluded(list.undatedExcluded ?? 0);
      }
      setLifecycleCounts(list.lifecycleCounts ?? null);
      /*
       * 两个全库时间戳（侧栏红点 / tab 提示的判据）。**无条件下发**，
       * 所以这里不判 whether 视角；旧 daemon 没有该字段时归 0（按"无动态"处理）。
       */
      setDocsTime({
        maxCreatedAt: typeof list.docsMaxCreatedAt === 'number' ? list.docsMaxCreatedAt : 0,
        maxUpdatedAt: typeof list.docsMaxUpdatedAt === 'number' ? list.docsMaxUpdatedAt : 0,
      });
      /*
       * 视图下不拉事件类型：它只服务「改分类时绑定事件」的弹窗，而视图下编辑入口已禁用；
       * 且 `listTypes` 对不存在的库返回**内置类型**，容易被误认为真实配置。
       */
      const typeList = view
        ? { ok: true as const, scope, types: [] as EventTypeView[] }
        : await listEventTypes(scope).catch(() => ({ ok: true as const, scope, types: [] as EventTypeView[] }));
      setViewInfo(view
        ? {
          members: list.members ?? [],
          skipped: list.skipped ?? [],
          truncated: list.truncated === true,
          failed: govFailedMembers(list),
        }
        : null);
      setTypes(typeList.types);
      setSelected(new Set());
    } catch (err) {
      setMessage({ tone: 'err', text: (err as Error).message });
    }
    // filter / since 是查询条件：变了必须重取，否则切 tab 后列表还是上一视角的数据
  }, [scope, group, keyword, filter, since]);

  useEffect(() => { void load(); }, [load]);

  /**
   * 「新增 / 变更」两个 tab 的未读提示（2026-12-07）。
   *
   * 三件事按顺序做，顺序不能换：
   *   ① `ensureDocsFloor` 确立首访基线（否则全新浏览器把整库历史算成未读）；
   *   ② 算两个 tab 的未读态（判据与侧栏红点共用 `hasDocsNotice` 的底层函数）；
   *   ③ 用户**当前正看着哪一类**就把它标为已读 —— 看到即灭（用户 2026-12-07 拍板）。
   *
   * ★ 只清当前 tab 那一路：默认落在「新增」时不该顺手把「变更」的未读一起清掉，
   *   否则用户永远不知道自己错过了几篇变更。
   * ★ 依赖 `filter` 是必须的：切到「变更」时要立刻把它清掉。
   * ★ `docsTime` 全 0（旧 daemon）时 `ensureDocsFloor` 不建基线、两个 tab 都不亮。
   */
  useEffect(() => {
    if (docsTime.maxCreatedAt <= 0 && docsTime.maxUpdatedAt <= 0) {
      setTabUnread({ new: false, updated: false });
      /*
       * 行高亮水位必须一起清空（2026-12-08 auto-review 抓到的跨库误高亮）：
       * 本分支直接 return，不会走到下面的快照拍摄。若只清 tabUnread，
       * `rowWatermark` 会保留**上一个 scope** 的值 —— 切到一个旧 daemon 库后，
       * 新库的行会拿旧库的水位去比，把早已看过的文档全部标成"有更新"。
       * 同时把 key 置空：否则之后回到正常库时 key 相等会跳过快照，继续沿用脏值。
       */
      setRowWatermark({ new: 0, updated: 0 });
      rowSnapshotKeyRef.current = '';
      return;
    }
    ensureDocsFloor(scope, { new: docsTime.maxCreatedAt, updated: docsTime.maxUpdatedAt });
    const floor = readDocsFloor(scope);
    /*
     * 行级高亮的水位快照（2026-12-08 方案 A）：**必须在下面「看到即灭」推水位之前**取。
     *
     * 推完水位后 `seen` 就等于全库最大值了，那时再拿去和每行时间比，
     * `docAt > watermark` 恒为假 —— 高亮一次都不会出现（真机实测踩过）。
     * 快照保留的是「我上次看过时的水位」，这才是行高亮要回答的问题。
     *
     * ★ 必须按视角去重（key = scope + filter）：本 effect 在 `setInitialTabState('done')`
     *   与 `docsTime` 变化后会**再跑一遍**；无条件重拍的话第二遍取到的已是刚推满的水位
     *   → 高亮被自己抹掉。这也是第一版真机 13 行 0 高亮的直接原因。
     * ★ 换 tab / 换 scope 时 key 变 → 重新拍，语义正好是「这个视角上次看到哪」。
     */
    const rowKey = `${scope}\u0000${docsFilter}`;
    // 按已展示数据的视角去重：数据还没换过来时保持旧高亮水位，等新数据与 docsFilter 同帧到位再重拍
    if (rowSnapshotKeyRef.current !== rowKey) {
      rowSnapshotKeyRef.current = rowKey;
      setRowWatermark({
        new: docsRowWatermark(readDocsSeenNew(scope), floor.new),
        updated: docsRowWatermark(readDocsSeenUpdated(scope), floor.updated),
      });
    }
    /*
     * 首屏落点决定（2026-12-07）：在**同一处**算完未读态后顺带定 tab ——
     * 两件事共用同一份 floor 与水位，分两个 effect 写会出现两次读取之间水位被改、
     * 导致"决定时看到的红点"与"tab 上渲染的红点"不是一回事。
     *
     * ★ 只在 `pending` 时决定一次；`done` 之后切 tab / 刷新 / 切 scope 都不再介入。
     * ★ 旧 daemon（docsTime 全 0）在上面已 return，`pickInitialDocsTab` 的 null 分支
     *   实际到不了这里 —— 保留它是因为"判不了就别选"这条语义要能被独立表达，
     *   将来若有别的数据来源缺口，调用方不该被强制选一个。
     */
    if (initialTabState === 'pending') {
      const pick = pickInitialDocsTab({
        maxCreatedAt: docsTime.maxCreatedAt,
        maxUpdatedAt: docsTime.maxUpdatedAt,
        floor,
        seenNew: readDocsSeenNew(scope),
        seenUpdated: readDocsSeenUpdated(scope),
      });
      if (pick) {
        setFilter(pick);
        setPage(1);
        setSelected(new Set());
        setInitialTabState('done');
        /*
         * 落点与当前 filter 不同时直接返回：`setFilter` 会触发下一次 load，
         * 而下面「看到即灭」那段必须拿**落点那类**的未读态去推水位 ——
         * 在这里推会把用户还没看的另一类顺手标已读。
         */
        if (pick !== filter) return;
      } else {
        // 判不了（无信号）：保持原 filter，标记已定免得反复尝试
        setInitialTabState('done');
      }
    }
    const unread = {
      new: isDocsKindUnread(docsTime.maxCreatedAt, floor.new, readDocsSeenNew(scope)),
      updated: isDocsKindUnread(docsTime.maxUpdatedAt, floor.updated, readDocsSeenUpdated(scope)),
    };
    setTabUnread(unread);
    /*
     * 看到即灭：仅当**当前停留的视角**就是那一类才推水位。
     * 推完广播，侧栏立即重算（不靠 30s 轮询），红点在该灭的时候实时熄灭。
     */
    if (filter === 'new' && unread.new) {
      markDocsKindSeen(scope, 'new', { maxCreatedAt: docsTime.maxCreatedAt });
      notifyDocsReadChanged(scope);
      setTabUnread((prev) => ({ ...prev, new: false }));
    } else if (filter === 'updated' && unread.updated) {
      markDocsKindSeen(scope, 'updated', { maxUpdatedAt: docsTime.maxUpdatedAt });
      notifyDocsReadChanged(scope);
      setTabUnread((prev) => ({ ...prev, updated: false }));
    }
  }, [scope, filter, docsFilter, docsTime.maxCreatedAt, docsTime.maxUpdatedAt, initialTabState]);

  /**
   * 分档计数：**优先用服务端全量统计**。
   *
   * `docs` 一次只取前 200 篇，用 `docs.length` 会让「共 350 篇」的库 tab 只显示 200；
   * 视图下误差会按库数放大。旧 daemon（无 `lifecycleCounts`）回退到列表统计。
   */
  const counts = useMemo(() => {
    if (lifecycleCounts) return lifecycleCounts;
    const base = { all: docs.length, wiki: 0, temp: 0, event: 0, blocked: 0 };
    for (const doc of docs) base[doc.lifecycle] += 1;
    return base;
  }, [docs, lifecycleCounts]);

  const visible = useMemo(() => {
    /*
     * `docs` **已经是**服务端按当前视角过滤后的结果，不再前端筛一遍（2026-12-07）。
     *
     * 旧实现在这里对真分类再做 `docs.filter(d => d.lifecycle === filter)`：那时服务端
     * 返回的是整库前 200 条，前端筛。问题是带 `since` 时服务端会按时间倒序再切片，
     * 事件这类少量且时间戳较旧的文档会被挤出前 200 条 —— tab 写「事件 7」、列表 0 条。
     * 现在真分类也由服务端筛（`lifecycle` 参数，在切片之前），列表与计数同源，
     * 这里再筛一遍只会引入第二套边界口径（筛选条件两处各写一份必然漂移）。
     *
     * ★ 唯一例外：**旧 daemon 不认识 `lifecycle`**（`lifecycleUnsupported`）时它返回整库
     *   列表，这里必须退回前端筛兜底 —— 虽然只能筛前 200 条（结果可能偏少），
     *   但总好过把整库文档都列在「事件」tab 下（类别都不对）。
     */
    const list = lifecycleUnsupported && docsFilter !== 'all' && docsFilter !== 'blocked' && !isTimeFilter(docsFilter)
      ? docs.filter((d) => d.lifecycle === docsFilter)
      : docs;
    if (!sortByRemain) return list;
    return [...list].sort((a, b) => {
      const av = a.remainDays ?? Number.POSITIVE_INFINITY;
      const bv = b.remainDays ?? Number.POSITIVE_INFINITY;
      return av - bv;
    });
  }, [docs, docsFilter, sortByRemain, lifecycleUnsupported]);

  /**
   * 行级高亮判据（2026-12-08 方案 A：整行浅底 + 左侧 3px 色条）。
   *
   * 用户原话：「默认选中有更新的分类，但展示文档列表时根本不知道哪个是新增的、
   * 或者变更的，没有任何提示」。tab 上的点只说"这一类有未读"，说不了"是哪几行"。
   *
   * 归属哪一路（new / updated）：
   *   · 伪分类视角 → 当前 tab 就是那一路（表头已写「新增时间 / 变更时间」）；
   *   · 真分类视角（wiki/临时/事件）→ 按每行 `docChangeKind` 互斥归属，
   *     与后端 `changeKindOf` 同一口径（60 秒分界），不另定义。
   *
   * ★ 与 `rowWatermark` **快照**比较（不是现读水位），否则会被「看到即灭」当场清掉。
   * ★ 无时间戳的老文档不标记（`isDocRowUnread` 对 0 返回 false）。
   * ★ 两个 tab **同色**（用户 2026-12-08 拍板「不需要红色」）：高亮表达的是
   *   "这些是我没看过的"，不是告警；具体是新增还是变更由当前 tab 承担。
   */
  const isRowUnread = useCallback((doc: GovernanceDocItem): boolean => {
    const kind = isTimeFilter(docsFilter) ? docsFilter : docChangeKind(doc);
    const at = kind === 'new' ? doc.createdAt : doc.updatedAt;
    return isDocRowUnread(at, rowWatermark[kind]);
  }, [docsFilter, rowWatermark]);

  /**
   * 伪分类计数：优先用服务端全量值（不受 200 条截断影响）。
   *
   * ★ **不再限定伪分类视角**（2026-12-04 用户反馈：切到 wiki 后「新增」的数字消失了）。
   *   两个数字描述的是"当前时间范围内新增/变更了多少"，与当前看哪个分类无关，
   *   切分类时它应当常驻。后端 `since` 现在总是下发，所以任意视角都能拿到 `changeCounts`。
   *
   * 旧 daemon 无 `changeCounts` 时回退按已加载列表统计——口径会随截断偏小，
   * 但比显示 0 或整块报错好；`changeCounts === null` 即走这条回退。
   */
  const timeCounts = useMemo(() => {
    if (changeCounts) return changeCounts;
    /*
     * 无服务端计数（旧 daemon）时的回退**只在伪分类视角成立**：
     * 那时 `docs` 已经是服务端按时间窗过滤后的结果，统计它才有意义。
     * wiki/临时/事件 视角下 `docs` 是全库，拿它当"窗口内计数"会算出一个假数字 ——
     * 宁可不显示数字（标签退化为纯文字），也不显示错的。
     */
    if (!isTimeFilter(docsFilter)) return null;
    const base = { new: 0, updated: 0 };
    for (const doc of docs) {
      /*
       * 回退路径（旧 daemon 无 `changeCounts`）。两点必须与后端一致：
       * ① 60 秒分界复用 `docChangeKind`，不另写魔法数；
       * ② **无时间记录的文档不计入任何一侧** —— `docChangeKind` 对"两个字段都缺"
       *    会返回 `'updated'`（那是给徽标用的展示口径：不冒充"新增"），
       *    若照抄进计数就会把老文档算成"变更"，与服务端的 `changeKindOf → undefined` 不一致。
       *    实际上服务端不会把这类文档放进伪分类列表，但回退路径要能独立站得住。
       */
      if (typeof doc.createdAt !== 'number' && typeof doc.updatedAt !== 'number') continue;
      base[docChangeKind(doc)] += 1;
    }
    return base;
  }, [docs, docsFilter, changeCounts]);

  /**
   * 客户端分页：**筛选 → 排序 → 切页**，三步顺序不可换。
   *
   * 为什么不走服务端分页（后端其实已支持 `offset`）：分类筛选、各档计数、按剩余天数
   * 排序全在前端算，改了服务端分页它们就只覆盖当前页 —— 页头的「事件 3」会和翻页后
   * 的行对不上。因此 `limit` 仍取 200，用服务端 `total` 兜住「被截断」的提示。
   */
  const pageCount = Math.max(1, Math.ceil(visible.length / pageSize));
  /** 收敛帧：页码越界时先按 `pageCount` 渲染，effect 回写要到下一帧才生效，否则会闪一帧空表 */
  const currentPage = Math.min(page, pageCount);
  const pageDocs = visible.slice((currentPage - 1) * pageSize, currentPage * pageSize);
  /** 当前页已选篇数：「全选」作用域是当前页，跨页已选仍留在 `selected` 里 */
  const pageSelectedCount = pageDocs.filter((d) => selected.has(keyOf(d))).length;
  const pageAllSelected = pageDocs.length > 0 && pageSelectedCount === pageDocs.length;
  const pageSomeSelected = pageSelectedCount > 0 && !pageAllSelected;
  const selectAllRef = useRef<HTMLInputElement | null>(null);
  useEffect(() => {
    // 半选态只能走 DOM 属性（HTML 没有对应 attribute）
    if (selectAllRef.current) selectAllRef.current.indeterminate = pageSomeSelected;
  }, [pageSomeSelected]);
  // 数据变少（编辑分类 / 换筛选 / 删文档）后把页码收回，避免停在空白页
  useEffect(() => {
    if (page > pageCount) setPage(pageCount);
  }, [page, pageCount]);
  /** 列表被 200 条上限截断：`total` 是服务端过滤后的全量篇数 */
  const truncated = total > docs.length;
  /** 分页栏：0 条整条收起（空态行已说明「没有匹配的文档」）；单页时保留「每页」选择器，否则改不回默认值 */
  const showPager = visible.length > 0 && (pageCount > 1 || pageSize !== PAGE_SIZE_DEFAULT);

  const toggle = (doc: GovernanceDocItem): void => {
    const key = keyOf(doc);
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const selectedDocs = docs.filter((d) => selected.has(keyOf(d)));

  const run = async (fn: () => Promise<string>): Promise<void> => {
    setBusy(true);
    setMessage(null);
    try {
      setMessage({ tone: 'ok', text: await fn() });
      await load();
    } catch (err) {
      const code = err instanceof GovernanceApiError && err.code ? `[${err.code}] ` : '';
      setMessage({ tone: 'err', text: `${code}${(err as Error).message}` });
    } finally {
      setBusy(false);
    }
  };

  /** 解除屏蔽（REQ-20261210-002）：只在页面侧提供，MCP 无此能力 */
  const unblockOne = (doc: { scope: string; group: string; name: string }): void => {
    void run(async () => {
      const r = await unblockDoc(doc.scope, doc.group, doc.name);
      return r.hint ?? `已解除屏蔽：${doc.name}`;
    });
  };

  const submitEdit = (): void => {    if (!editing) return;
    void run(async () => {
      const applied = await applyLifecycle(scope, {
        group: editing.group,
        name: editing.name,
        lifecycle: editing.lifecycle,
        ...(editing.lifecycle === 'temp' ? { ttlDays: editing.ttlDays ?? 7 } : {}),
        ...(editing.lifecycle === 'event' && editing.eventId ? { eventId: editing.eventId } : {}),
      });
      setEditing(null);
      return `「${editing.name}」已改为 ${KIND_TEXT[applied.lifecycle]}`;
    });
  };

  const submitBatch = (kind: LifecycleKind, ttlDays?: number): void => {
    if (selectedDocs.length === 0) return;
    void run(async () => {
      const result = await applyLifecycleBatch(scope, selectedDocs.map((d) => ({
        group: d.group,
        name: d.name,
        lifecycle: kind,
        ...(kind === 'temp' && ttlDays ? { ttlDays } : {}),
      })));
      const fail = result.failed.length > 0
        ? `，${result.failed.length} 篇失败（${result.failed[0].code ?? ''} ${result.failed[0].error}）`
        : '';
      return `已改为 ${KIND_TEXT[kind]}：成功 ${result.succeeded} 篇${fail}`;
    });
  };

  return (
    <div className="gov-page">
      <header className="gov-head">
        <p className="gov-head__path">
          <span className="gov-badge gov-badge--kb">{isView ? `视图 ${scope}` : scope}</span>
          <span className="gov-cell-muted">
            {group || '全部 Group'}{isView ? ` · ${viewInfo.members.length} 个库` : ''}
          </span>
        </p>
        <div className="gov-head__actions">
          <button
            className="gov-btn gov-btn--sm"
            disabled={!canWrite || isView}
            title={isView ? VIEW_WRITE_HINT : readOnlyHint}
            onClick={() => setPresetOpen(true)}
          >
            ＋ 新建分类
          </button>
        </div>
      </header>

      {/* 筛选 / 搜索 / 排序都会改变结果集大小 ⇒ 一律回第 1 页，否则可能停在超界页 */}
      <div className="gov-toolbar">
        <div className="gov-seg" role="group" aria-label="按分类筛选">
          {/* 切筛选同时清空已选：筛选是换视角（wiki / 临时 / 事件互斥），留着上一视角的勾选
              就会变成「已选 N 篇，当前页 0 篇」的闷改入口。搜索同样是改变结果集，已由 load 清空；
              只改顺序的「排序」不清空。跨页分批挑选（翻页）不受影响 —— 那是同一视角内的操作。 */}
          {/*
            第一组：伪分类（时间维度）。**不能并入下面那组** ——
            它们语义完全不同（伪分类按时间取批、真分类按生命周期归属），
            合并成一组会让人以为「新增」也是一种分类，进而去找怎么把文档标成「新增」。
            两组各自是一个独立的 `gov-seg` 轨道，中间用竖线分隔，视觉上明确"这是两类东西"。
          */}
          <div className="gov-seg__group" role="group" aria-label="按时间筛选">
            {/*
              ★ 数字只在**伪分类视角**下渲染，不显示「—」。
              非伪分类视角服务端不返回 `changeCounts`（不为此让每次列表请求都多扫一遍全库），
              此时若占位成破折号，用户切到 wiki/临时/事件 后看到的就是「新增 — 变更 —」，
              第一反应会是"这功能坏了"。没有数字就不显示数字，比显示占位符诚实。
            */}
            {([
              ['new', '新增'],
              ['updated', '变更'],
            ] as Array<[TimeFilter, string]>).map(([key, label]) => (
              <button
                key={key}
                type="button"
                aria-pressed={filter === key}
                /* 固定最小宽度：数字从无到有、从 9 变 10 时按钮不跟着伸缩（切换分类不再抖） */
                style={{ minWidth: 78, justifyContent: 'center' }}
                /* 后端不支持时间参数时禁用：这两个 tab 现在**是默认视角**，可点却点不动
                   （点了会被兼容闸门弹回 wiki）比直接禁用更让人困惑。 */
                disabled={timeUnsupported}
                title={timeUnsupported
                  ? '当前后端版本不支持按时间筛选文档，升级 ki 后可用'
                  : tabUnread[key]
                    ? `有未看过的${label}文档，点开查看`
                    : key === 'new' ? '最近创建的文档' : '最近修改过正文的文档（不含刚创建未再改的）'}
                onClick={() => {
                  if (filter !== key) { setFilter(key); setSelected(new Set()); }
                  setPage(1);
                }}
              >
                {/*
                  未读标识（2026-12-07）：与侧栏「分类」红点同源，同一套水位。
                  ★ 用**独立的点**而不是给文字染色：数字本身已经承担"有多少篇"，
                    染色会让用户以为数字在报警；点的语义只有"你没看过这一类"。
                  ★ `aria-label` 必须带上"未读"：圆点是纯视觉，读屏用户只能靠这里知道。
                */}
                {tabUnread[key] ? (
                  <span
                    className="gov-tab-dot"
                    role="img"
                    aria-label={`有未看过的${label}文档`}
                  />
                ) : null}
                {label}
                {timeCounts ? (
                  <span style={{ marginLeft: 4, fontVariantNumeric: 'tabular-nums' }}>
                    {timeCounts[key]}
                  </span>
                ) : null}
              </button>
            ))}
          </div>
          {/* 两组之间竖线分隔：视觉上明确"这是两种不同的东西" */}
          <span className="gov-seg__divider" aria-hidden="true" />
          <div className="gov-seg__group" role="group" aria-label="按生命周期分类筛选">
            {/*
              已移除「全部」tab（2026-12-04 用户反馈 #1）：它与 wiki/临时/事件 之和重复，
              且绝大多数库里「全部」的数字就等于「wiki」（临时/事件为 0），点了看不出任何变化。
              默认视角现为**「新增」**（2026-12-07 用户要求，见 useState 初值）——它是 tab 条的
              第一个，进页面第一眼看到"最近新增了什么"。`'all'` 仅作为内部"不过滤"状态保留，
              不再出现在界面上。
            */}
            {([
              ['event', '事件', counts.event],
              ['temp', '临时', counts.temp],
              ['wiki', 'wiki', counts.wiki],
              ['blocked', '已屏蔽', counts.blocked ?? 0],
            ] as Array<[Filter, string, number]>).map(([key, label, count]) => (
              <button
                key={key}
                type="button"
                style={{ minWidth: 86, justifyContent: 'center' }}
                aria-pressed={filter === key}
                onClick={() => {
                  // 只在**真的换了视角**时清空：重复点当前 tab 不该把辛苦勾好的选择清掉
                  if (filter !== key) {
                    setFilter(key);
                    setSelected(new Set());
                  }
                  setPage(1);
                }}
              >
                {label}
                <span style={{ marginLeft: 4, fontVariantNumeric: 'tabular-nums' }}>
                  {count}
                </span>
              </button>
            ))}
          </div>
        </div>
        <input
          className="gov-input"
          type="search"
          placeholder="搜索文档名 / Group 路径…"
          /* 220 → 320（2026-11-16）→ 420（2026-12-10）：分类页文档名/路径经常较长，
             320 仍只能看到半截路径，用户再次反馈「搜索框太短」。
             ≤900px 由 governance.css 的 media 规则（`.gov-toolbar .gov-input{width:100%!important}`）
             改成整行宽；这里 maxWidth 只是 900px 以上的兜底，防止容器比 420 还窄时撑破。 */
          style={{ width: 420, maxWidth: '100%' }}
          value={keyword}
          onChange={(e) => { setKeyword(e.target.value); setPage(1); }}
        />
        <span className="gov-toolbar__spacer" />
        {/*
          时间选择器放在「按剩余天数排序」的位置（2026-12-04 用户要求）：
          两者都是"当前列表怎么排/看哪一段"的控制项，同一位置最不占地方。
          伪分类视角下**隐藏排序按钮**：时间维度自带"按变更时间倒序"的语义，
          再挂一个"按剩余天数排序"会让两种排序打架（谁生效说不清）。
        */}
        {isTimeFilter(filter) ? (
          <div className="gov-timebar" role="group" aria-label="时间范围">
            <span className="gov-cell-muted">时间范围</span>
            <div className="gov-seg gov-seg--vis">
              {SINCE_OPTIONS.map((opt) => (
                <button
                  key={opt.key}
                  type="button"
                  aria-pressed={since === opt.key}
                  /* 后端不支持时间筛选时禁用，避免用户反复切换档位却只看到同一句报错 */
                  disabled={timeUnsupported}
                  onClick={() => { if (since !== opt.key) { setSince(opt.key); setPage(1); } }}
                >
                  {opt.label.replace(/^最近\s*/, '')}
                </button>
              ))}
            </div>
          </div>
        ) : (
          <button className="gov-btn gov-btn--sm" onClick={() => { setSortByRemain((v) => !v); setPage(1); }}>
            {sortByRemain ? '按最近活跃排序' : '按剩余天数排序'}
          </button>
        )}
        <button className="gov-btn gov-btn--sm" onClick={() => void load()}>刷新</button>
      </div>

      {/*
       * 视图提示条（S-04 ①）：必须说明「数据来自哪些库」与「为什么改不了」。
       * 只写「只读」而不给成员库时，用户会以为数据是凭空聚合的、也不知道该切哪个库。
       */}
      {isView ? (
        <p className="gov-hint" title={govFailedTitle(viewInfo.failed)}>
          只读聚合视图：数据来自 {viewInfo.members.join('、') || '（无可用成员）'}；改分类请切到具体知识库。
          {/* 读取失败比「未参与 / 被截断」严重（数据缺失 vs 数据未加载），排在最前（#57） */}
          {viewInfo.failed.length > 0 ? ` ${govFailedNotice(viewInfo.failed)}` : ''}
          {viewInfo.truncated ? ` 仅合并前 ${viewInfo.members.length} 个成员库。` : ''}
          {viewInfo.skipped.length > 0 ? ` 未参与：${viewInfo.skipped.map((s) => s.scope).join('、')}。` : ''}
        </p>
      ) : null}
      {message ? <p className={message.tone === 'err' ? 'gov-error' : 'gov-hint'}>{message.text}</p> : null}
      {/*
       * 截断提示**不能只放分页栏**：分页栏在 0 条时会收起，而「筛出 0 条」恰恰是最需要
       * 这句话的场景 —— 未加载的那部分可能全是临时 / 事件文档，用户会据此判定「没有」。
       * 所以独立成条，常驻在结果区上方。
       */}
      {truncated ? (
        <p className="gov-hint">
          {isView ? '视图合并后仅加载前 ' : '列表仅加载前 '}
          <strong>{docs.length}</strong> 篇（共 {total} 篇）——
          {/*
            分类筛选已在**服务端**完成（`lifecycle` 参数，2026-12-07），所以 tab 上的数字
            与这里的列表是同一批数据，不再存在"未加载的部分被漏筛"的问题。
            仍会受截断影响的只剩搜索：本页 `q` 也由服务端处理，`total` 已是搜索后的全量，
            故提示改为只陈述"只渲染了前 N 篇"，不再让用户以为分类判定不可信。
          */}
          分页与下方表格只渲染前 {docs.length} 篇，翻页可看其余；分类计数按整库统计，不受此限制。
        </p>
      ) : null}
      {showReadOnlyHint ? (
        <p className="gov-hint">当前账号为只读：可以查看分类与期限，编辑分类 / 新建分类入口已禁用。</p>
      ) : null}
      {/*
        时间维度提示条：讲清三件用户看不出来的事 ——
        ① 列表只含当前时间窗内的文档（total 是窗口内篇数，不是全库）；
        ② 右侧真分类 tab 的数字是**整库**口径，与列表行数不同源（这是有意的，
           点过去才会落到那个分类的全量视图）；不解释的话用户会认为计数错了；
        ③ 老文档没有时间戳被排除（实测存量库 87% 如此），否则会被判成功能失效。
      */}
      {/*
        时间维度提示条。**后端不支持时不渲染**这条 —— 它与那条「后端不支持」说明会互相矛盾：
        一边说「当前显示…共 N 篇」，一边说「该筛选不可用」。
      */}
      {isTimeFilter(docsFilter) && !timeUnsupported ? (
        <p className="gov-hint">
          当前显示{sinceLabel(since)}内{docsFilter === 'new' ? '新增' : '变更'}的 <strong>{total}</strong> 篇；
          右侧 wiki / 临时 / 事件 的数字是<strong>整库</strong>口径，切换过去会看到该分类全部文档。
          {undatedExcluded > 0
            ? `另有 ${undatedExcluded} 篇历史文档没有时间记录，已排除（本次升级前写入的文档不参与时间筛选）。`
            : ''}
        </p>
      ) : null}
      {/*
        旧 daemon 回落说明（2026-12-07）。默认 tab 已是「新增」，回落会让 tab 自己跳回 wiki ——
        不解释的话用户会以为点击没生效或页面坏了。
        必须**常驻在结果区**而不是走 `message` 横幅：load 每次开头都清 message，
        切 tab / 刷新 / 切 scope 后那句解释就没了，而"为什么没有新增视图"是长期状态。
      */}
      {timeUnsupported ? (
        <p className="gov-hint">
          当前后端版本不支持按时间筛选文档，「新增 / 变更」两个视图暂不可用，
          已显示 <strong>wiki 全量列表</strong>；升级 ki 后即可使用。
        </p>
      ) : null}

      {selectedDocs.length > 0 ? (
        <div className="gov-selbar">
          <strong>已选 {selectedDocs.length} 篇</strong>
          {/* 跨页（或被筛选挡在页外）的已选行此刻看不到 —— 必须显式说明，否则等于「闷改」 */}
          {selectedDocs.length > pageSelectedCount ? (
            <span className="gov-cell-muted">其中当前页 {pageSelectedCount} 篇</span>
          ) : null}
          <button className="gov-btn gov-btn--sm" disabled={busy || !canWrite || isView} title={isView ? VIEW_WRITE_HINT : readOnlyHint} onClick={() => submitBatch('wiki')}>改为 wiki</button>
          <button className="gov-btn gov-btn--sm" disabled={busy || !canWrite || isView} title={isView ? VIEW_WRITE_HINT : readOnlyHint} onClick={() => submitBatch('temp', 7)}>改为临时 7 天</button>
          <button className="gov-btn gov-btn--sm" disabled={busy || !canWrite || isView} title={isView ? VIEW_WRITE_HINT : readOnlyHint} onClick={() => submitBatch('temp', 30)}>改为临时 30 天</button>
          <span className="gov-selbar__spacer" />
          {/* 取消选择不改数据，只读账号照常可用 */}
          <button className="gov-btn gov-btn--sm gov-btn--ghost" disabled={busy} onClick={() => setSelected(new Set())}>
            取消选择
          </button>
        </div>
      ) : null}

      <div className="gov-card">
        {/*
          首屏 tab 未定前不画表格（2026-12-07「落第一个有红点的分类」，用户选「等决定完再渲染」）。

          为什么是整块占位而不是只换 tbody：红点要等服务端回 `docsMaxCreatedAt/UpdatedAt`
          才知道落哪一类，先按「新增」画一屏再跳到「变更」是明显的闪变；
          而表格高度骤变会连带下方说明块一起跳。占位撑住同样高度即可。

          ★ 只在 `pending` 时出现，且 `pending` 只在首屏（`docsTime` 拿到就转 `done`），
            不会在切 tab / 刷新后反复闪。
        */}
        {initialTabState === 'pending' ? (
          <div className="gov-tbl-placeholder" role="status" aria-live="polite">
            正在确定要显示的视角…
          </div>
        ) : (
          <>
        <table className="gov-tbl gov-tbl--docs">
          <colgroup>
            <col className="gov-col-check" />
            <col className="gov-col-name" />
            <col className="gov-col-group" />
            <col className="gov-col-cat" />
            <col className="gov-col-term" />
            <col className="gov-col-seen" />
            <col className="gov-col-act" />
          </colgroup>
          <thead>
            <tr>
              <th>
                {/* 全选只作用于**当前页**（表格惯例）：跨页已选不受影响，总数由上方批量条统一显示 */}
                <input
                  ref={selectAllRef}
                  type="checkbox"
                  aria-label={`全选当前页（${pageDocs.length} 篇）`}
                  checked={pageAllSelected}
                  onChange={(e) => setSelected((prev) => {
                    const next = new Set(prev);
                    for (const doc of pageDocs) {
                      if (e.target.checked) next.add(keyOf(doc));
                      else next.delete(keyOf(doc));
                    }
                    return next;
                  })}
                />
              </th>
              <th>文档名</th>
              <th>Group</th>
              <th>分类</th>
              <th>期限 / 事件</th>
              {/* 伪分类视角看的是"最近动过"，此时显示"最后一次被读取"毫无意义（用户看不出这行为什么在列表里），
                  故改显示变更时间；真分类视角保持原语义不动 */}
              {/*
                表头跟当前伪分类走（2026-12-07 用户要求）：
                新增 tab 显示「新增时间」（那列填的是 createdAt）、变更 tab 显示「变更时间」
                （填 updatedAt）。原先两处都写死「变更时间」，在「新增」视角下会让人
                以为看到的是修改时间 —— 那是错的，新增视角列的是创建时间。
              */}
              <th>{isTimeFilter(docsFilter) ? (docsFilter === 'new' ? '新增时间' : '变更时间') : '最后活跃'}</th>
              <th>操作</th>
            </tr>
          </thead>
          <tbody>
            {pageDocs.map((doc) => (
              /*
               * 行级「本次有更新」高亮（2026-12-08 方案 A）：整行浅底 + 左侧 3px 色条。
               * 两个 tab **同色**（用户拍板「不需要红色」）—— 高亮表达"这些我没看过"，
               * 不是告警；具体是新增还是变更由当前 tab 与表头承担。
               */
              <tr key={keyOf(doc)} className={isRowUnread(doc) ? 'gov-row-hl' : undefined}>
                <td><input type="checkbox" aria-label={`选择 ${doc.name}`} checked={selected.has(keyOf(doc))} onChange={() => toggle(doc)} /></td>
                <td>
                  {docsFilter === 'blocked' ? (
                    /*
                     * 已屏蔽文档：文档名可点开正文核对（走管理员接口 `docs/content`，
                     * 普通 `/api/doc/get` 对 Agent 与普通读仍拒绝）；行内同时展示原因。
                     */
                    <>
                      <button
                        type="button"
                        className="gov-cell-name gov-cell-name--link"
                        title={`查看「${doc.name}」正文（已屏蔽，仅管理员可读）`}
                        onClick={() => setDocTarget({ scope: doc.scope, group: doc.group, name: doc.name, blocked: true, reason: doc.blockedReason })}
                      >
                        {doc.name}
                      </button>
                      <span className="gov-cell-muted" title="屏蔽原因">
                        {doc.blockedReason ? ` · ${doc.blockedReason}` : ' · 未填写原因'}
                      </span>
                    </>
                  ) : (
                    /* 文档名是按钮：点开右侧阅读抽屉看正文（此前的纯文本行点了没有任何反应） */
                    <button
                      type="button"
                      className="gov-cell-name gov-cell-name--link"
                      title={`查看「${doc.name}」正文`}
                      onClick={() => setDocTarget({ scope: doc.scope, group: doc.group, name: doc.name })}
                    >
                      {doc.name}
                    </button>
                  )}
                  {/*
                    无障碍（2026-12-08 auto-review）：高亮是**纯视觉信号**，读屏用户
                    只听到文档名，会完全错过"这行有更新"。补一段仅读屏可见的文字，
                    让"有没有更新"这条信息不依赖颜色。
                    ★ 不用 aria-label 挂在 tr 上：`tr` 的 aria-label 在表格语义里
                      支持不稳定（部分读屏会忽略），而在名称单元格内追加文本是可靠的。
                  */}
                  {isRowUnread(doc) ? <span className="gov-sr-only">（本次有更新）</span> : null}
                </td>
                {/* 视图下必须显示来源库：两个库都有「运维」组时，只写组名等于让人改错库 */}
                <td>
                  <span
                    className="gov-cell-muted"
                    /* 列宽有限，长组路径会被截断 —— hover 给出完整「库 / 组」 */
                    title={isView ? govGroupLabel(doc.scope, doc.group) : doc.group}
                  >
                    {isView ? govGroupLabel(doc.scope, doc.group) : doc.group}
                  </span>
                </td>
                <td><span className={BADGE_CLASS[doc.lifecycle]}>{KIND_TEXT[doc.lifecycle]}</span></td>
                <td>
                  {doc.lifecycle === 'temp' ? (
                    <span className="gov-term">
                      <span className={remainClass(doc.remainDays)}>剩 {doc.remainDays ?? 0} 天</span>
                      <span className="gov-days gov-days--calm">· {formatMonthDay(doc.expiresAt)} 到期</span>
                      {doc.imported ? (
                        /**
                         * REQ-20261116-006（Q6）：数据源文档的 `temp` 只是保留用户设置，
                         * 扫描侧豁免它（不会被自动清理）。不写这一句，用户会等一个永不到来的清理。
                         */
                        <span
                          className="gov-days gov-days--calm"
                          title="数据源文档的临时期限不生效：正文由源侧文件托管，不会被自动清理"
                        >
                          · 期限不生效
                        </span>
                      ) : null}
                    </span>
                  ) : doc.lifecycle === 'event' ? (
                    <span className="gov-term">
                      {/*
                       * 事件名直链：新标签打开事件页并定位到该事件（deep link 走 `?event=`）。
                       * 事件已删除（无 eventId 或无 shortId）时退化为纯文本，不给死链。
                       */}
                      {doc.eventId && doc.event?.shortId ? (
                        <a
                          className="gov-badge gov-badge--event gov-eventlink"
                          href={`/governance/events?event=${encodeURIComponent(doc.eventId)}`}
                          target="_blank"
                          rel="noopener noreferrer"
                          title={`在新标签打开事件 #${doc.event.shortId} ${doc.event.title}`}
                        >
                          #{doc.event.shortId} {doc.event.title}
                        </a>
                      ) : (
                        <span className="gov-badge gov-badge--event">
                          {doc.event?.shortId ? `#${doc.event.shortId} ${doc.event.title}` : '事件（已删除）'}
                        </span>
                      )}
                      <span className="gov-days gov-days--calm">· {doc.event?.stageName ?? '未知阶段'}</span>
                    </span>
                  ) : (
                    <span className="gov-days gov-days--none">永久保留</span>
                  )}
                </td>
                <td>
                  {/*
                    伪分类视角显示**绝对时间**，取哪个字段**跟着 tab 变**（2026-12-07 用户要求）：
                    · 「新增」tab → `createdAt`（这一列的入列判据就是 createdAt）
                    · 「变更」tab → `updatedAt`（同理）
                    不能恒定取 `max(createdAt, updatedAt)`：那会显示一个与本 tab 筛选窗口
                    无关的时间 —— 一篇"10 天前建、1 小时前改"的文档在「新增」里根本不会出现，
                    在「变更」里应当显示 1 小时前那个时刻，而不是更晚的创建时间。

                    不再带「新增/更新」徽标：表头已经说明这是哪一类时间，徽标只是把列名
                    重复一遍（用户 2026-12-07 要求去掉）。缺时间显示「—」而不是「今天」——
                    老数据没有时间戳被排除在外，不该假装有。
                  */}
                  {isTimeFilter(docsFilter) ? (
                    <span className="gov-days gov-days--calm">
                      {formatDateTime(docsFilter === 'new' ? doc.createdAt : doc.updatedAt)}
                    </span>
                  ) : (
                    <span className="gov-days gov-days--calm">{seenText(doc.lastUsedTime)}</span>
                  )}
                </td>
                <td>
                  <button
                    className="gov-btn gov-btn--ghost gov-btn--sm"
                    disabled={doc.imported || !canWrite || isView}
                    title={isView
                      ? VIEW_WRITE_HINT
                      : !canWrite
                        ? readOnlyHint
                        : doc.imported
                          /* 保留分类后「固定 wiki」不再成立：数据源文档也可能是 temp / event */
                          ? '数据源文档的分类由同步保留，不能在这里修改'
                          : '编辑分类'}
                    onClick={() => setEditing({
                      group: doc.group,
                      name: doc.name,
                      lifecycle: doc.lifecycle,
                      ...(doc.ttlDays ? { ttlDays: doc.ttlDays } : {}),
                      ...(doc.eventId ? { eventId: doc.eventId } : {}),
                      imported: doc.imported,
                    })}
                  >
                    {doc.imported ? '锁定' : '编辑'}
                  </button>
                  {docsFilter === 'blocked' ? (
                    <button
                      type="button"
                      className="gov-btn gov-btn--sm"
                      disabled={busy || !canWrite || isView}
                      title={isView ? VIEW_WRITE_HINT : '解除屏蔽后恢复可检索（索引重建可能稍晚生效）'}
                      onClick={() => unblockOne(doc)}
                    >
                      解除
                    </button>
                  ) : null}
                </td>
              </tr>
            ))}
            {visible.length === 0 ? (
              <tr>
                <td colSpan={7} className="gov-cell-muted" style={{ textAlign: 'center', padding: 24 }}>
                  {/*
                    空态必须分三种说法。全用「没有匹配的文档」的话：
                    · 时间窗内确实没有 → 用户不知道是"窗口太窄"还是"功能坏了"
                    · 全库无时间戳 → 最需要一句"这是存量数据限制，不是 bug"
                    · 后端不支持 → 不能说"没有"，那是把"读不到"说成"不存在"

                    ★ 回落 wiki 之后（2026-12-07）`timeUnsupported` 为真时 filter 已不是伪分类，
                      正常情况下走不到第一支；保留它是为了覆盖「回落那次重取还在路上」的一帧。
                      文案不能说成「读不到所以列不出」——那时页面马上就会显示全库列表。
                  */}
                  {timeUnsupported
                    ? '当前后端不支持按时间筛选，已切换为 wiki 全量列表。'
                    : isTimeFilter(docsFilter) ? (
                      <>
                        {sinceLabel(since)}内没有{docsFilter === 'new' ? '新增' : '变更'}的文档。
                        {undatedExcluded > 0
                          ? `另有 ${undatedExcluded} 篇历史文档无时间记录，已排除。`
                          : ''}
                        {' '}可放宽时间范围（如最近 7 天）后重试。
                      </>
                    ) : '没有匹配的文档'}
                </td>
              </tr>
            ) : null}
          </tbody>
        </table>
        {showPager ? (
          <div className="ki-ds-pager" role="navigation" aria-label="文档分页">
            <span className="ki-ds-pager__info" aria-live="polite">
              第 {currentPage} / {pageCount} 页 · 共 {visible.length} 篇
            </span>
            <label className="ki-ds-pager__size">
              每页
              <select
                value={pageSize}
                aria-label="每页条数"
                onChange={(e) => { setPageSize(Number(e.target.value)); setPage(1); }}
              >
                {PAGE_SIZE_OPTIONS.map((size) => <option key={size} value={size}>{size}</option>)}
              </select>
              条
            </label>
            <button
              type="button"
              className="gov-btn gov-btn--sm"
              disabled={currentPage <= 1}
              onClick={() => setPage((p) => Math.max(1, p - 1))}
            >
              上一页
            </button>
            {pageNumbers(currentPage, pageCount).map((item, index) => (item === '…'
              ? <span key={`gap-${index}`} className="ki-ds-pager__gap">…</span>
              : (
                <button
                  type="button"
                  key={item}
                  className="ki-ds-pager__page"
                  aria-current={item === currentPage ? 'page' : undefined}
                  onClick={() => setPage(item)}
                >
                  {item}
                </button>
              )))}
            <button
              type="button"
              className="gov-btn gov-btn--sm"
              disabled={currentPage >= pageCount}
              onClick={() => setPage((p) => Math.min(pageCount, p + 1))}
            >
              下一页
            </button>
          </div>
        ) : null}
          </>
        )}
      </div>

      <div className="gov-notice">
        分类决定「什么时候消失」：<strong>wiki</strong> 永不删、<strong>临时</strong> 到期 → 回收站（剩 ≤3 天转红）、
        <strong>事件</strong> 由事件阶段决定去留。缺省是 wiki —— 判错两个方向代价不对称：
        临时标成 wiki 只是脏一点，wiki 标成临时会把有用知识删掉。
        {/* 计数口径随截断切换：否则页面写「共 200 篇」而侧栏 badge 写 350，用户只会觉得数字在飘。
            指引文案不在这里重复 —— 上方截断提示条已经说过怎么缩小范围。
            ★ 截断分支必须用 `docs.length` 而不是 `counts.all`：`total` 自 2026-12-07 起是
              **当前分类**口径（`lifecycle` 由服务端筛），而 `counts.all` 是整库口径 ——
              混用会写出「已加载 247 篇（共 300 篇）」这种前后矛盾（247 > 300 也会出现）。 */}
        {truncated ? (
          <>{isView ? `当前视图（${viewInfo.members.length} 个库）` : '当前 scope'}本视角已加载 <strong>{docs.length}</strong> 篇（共 {total} 篇）</>
        ) : (
          <>{isView ? `当前视图（${viewInfo.members.length} 个库）` : `当前 scope`}共 <strong>{counts.all}</strong> 篇</>
        )}
        （临时 {counts.temp} / 事件 {counts.event} / wiki {counts.wiki}）。
      </div>

      {editing ? (
        <div className="gov-modal-mask" onClick={(e) => { if (e.target === e.currentTarget) setEditing(null); }}>
          <div className="gov-modal">
            <div className="gov-modal__head">
              <span>编辑分类 · {editing.name}</span>
              <button className="gov-btn gov-btn--ghost gov-btn--sm" onClick={() => setEditing(null)}>✕</button>
            </div>
            <div className="gov-modal__body">
              <label className="gov-field">
                <span>分类</span>
                <select
                  className="gov-select"
                  value={editing.lifecycle}
                  onChange={(e) => setEditing({ ...editing, lifecycle: e.target.value as LifecycleKind })}
                >
                  <option value="wiki">wiki（永久保留）</option>
                  <option value="temp">临时（到期进回收站）</option>
                  <option value="event">事件（跟随阶段）</option>
                </select>
              </label>
              {editing.lifecycle === 'temp' ? (
                <label className="gov-field">
                  <span>期限</span>
                  <select
                    className="gov-select"
                    value={editing.ttlDays ?? 7}
                    onChange={(e) => setEditing({ ...editing, ttlDays: Number(e.target.value) })}
                  >
                    {[7, 30, 90].map((d) => <option key={d} value={d}>{d} 天</option>)}
                  </select>
                </label>
              ) : null}
              {editing.lifecycle === 'event' ? (
                <label className="gov-field">
                  <span>绑定事件（#shortId 或 id）</span>
                  <input
                    className="gov-input"
                    value={editing.eventId ?? ''}
                    placeholder={types[0] ? `如 #3` : '#3'}
                    onChange={(e) => setEditing({ ...editing, eventId: e.target.value })}
                  />
                  <span className="gov-hint">绑定后文档可见性由该事件当前阶段决定（隐藏阶段会立刻搜不到）</span>
                </label>
              ) : null}
              {editing.imported ? (
                <span className="gov-error">数据源文档的分类由同步保留，不能在此修改</span>
              ) : null}
            </div>
            <div className="gov-modal__foot">
              <button className="gov-btn gov-btn--sm" onClick={() => setEditing(null)}>取消</button>
              <button
                className="gov-btn gov-btn--sm gov-btn--primary"
                disabled={busy || editing.imported || !canWrite}
                title={readOnlyHint}
                onClick={submitEdit}
              >
                应用
              </button>
            </div>
          </div>
        </div>
      ) : null}

      {presetOpen ? (
        <PresetModal scope={scope} onClose={() => setPresetOpen(false)} onSaved={(text) => {
          setPresetOpen(false);
          setMessage({ tone: 'ok', text });
        }} />
      ) : null}

      {/* 文档名 → 右侧阅读抽屉；key 含 group+name，切到另一篇整块重挂载，正文/大纲不串台 */}
      {docTarget ? (
        <ModuleDrawer
          key={`${docTarget.scope}/${docTarget.group}/${docTarget.name}`}
          /* 必须用条目所属库：传顶栏 scope（视图名）会读不到正文，跨库重名还会直接报错 */
          scope={docTarget.scope}
          navigationScope={scope}
          module={docTarget.name}
          group={docTarget.group}
          /* 已屏蔽文档走管理员核对接口：普通 /api/doc/get 会拒绝（对 Agent 不可见） */
          fetcher={docTarget.blocked
            ? (s, g, r) => getBlockedDocContent(s, g, r)
            : getDocContent}
          /* 已屏蔽态：顶部状态条 + 就地解除；菜单不出现「屏蔽」（onBlocked 不传） */
          {...(docTarget.blocked
            ? {
                blocked: { reason: docTarget.reason },
                onUnblock: () => unblockOne({ scope: docTarget.scope, group: docTarget.group, name: docTarget.name }),
              }
            : {})}
          onClose={() => setDocTarget(null)}
        />
      ) : null}
    </div>
  );
}

/**
 * 新建分类（demo 的「＋ 新建分类」）
 *
 * 与 demo 的两点差异：
 *   · 「删除时机」只给**两档**（永久保留 / 到期删除）——`跟随事件` 必须落到具体事件，
 *     预设表达不了，服务端也会以 `PRESET_KIND_INVALID` 拒绝，因此改用文案引导；
 *   · 「有效期」只在「到期删除」时出现。
 *
 * 页面底部另有灰底说明：预设只影响档位与期限，不影响已有文档的分类。
 */
function PresetModal(args: { scope: string; onClose: () => void; onSaved: (text: string) => void }): JSX.Element {
  const [name, setName] = useState('');
  const [kind, setKind] = useState<'wiki' | 'temp'>('temp');
  const [days, setDays] = useState(30);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // 弹窗虽只从禁用入口进不来，仍按「写按钮一律禁用」的口径兜住（将来换入口不会漏）
  const { can } = useAuth();
  const canWrite = can('knowledge.write');

  const save = async (): Promise<void> => {
    if (!name.trim()) {
      setError('分类名不能为空');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const res = await fetch('/api/governance/lifecycle/presets', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          scope: args.scope,
          name: name.trim(),
          kind,
          ...(kind === 'temp' ? { ttlDays: days } : {}),
        }),
      });
      const payload = await res.json() as { ok?: boolean; error?: string };
      if (!res.ok || payload.ok === false) throw new Error(payload.error ?? `HTTP ${res.status}`);
      args.onSaved(`已新建分类「${name.trim()}」`);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="gov-modal-mask" onClick={(e) => { if (e.target === e.currentTarget) args.onClose(); }}>
      <div className="gov-modal">
        <div className="gov-modal__head gov-modal__head--stack">
          <div>新建分类</div>
          <div className="gov-hint" style={{ fontWeight: 400, marginTop: 2 }}>
            把常用的「组别+档位」存成预设，写入文档时直接选
          </div>
        </div>
        <div className="gov-modal__body">
          <label className="gov-field">
            <span>分类名称</span>
            <input
              className="gov-input"
              value={name}
              placeholder="如：「周报临时」「性能报告」"
              onChange={(e) => setName(e.target.value)}
            />
          </label>

          <div className="gov-field">
            <span>删除时机</span>
            <div className="gov-seg" role="group" aria-label="删除时机" style={{ width: 'fit-content' }}>
              {([
                ['wiki', '永久保留'],
                ['temp', '到期删除'],
              ] as Array<['wiki' | 'temp', string]>).map(([value, label]) => (
                <button key={value} aria-pressed={kind === value} onClick={() => setKind(value)}>{label}</button>
              ))}
            </div>
            {/* 「跟随事件」不能做预设：它必须绑到具体事件上，预设表达不了 → 服务端也会拒绝 kind=event */}
            <span className="gov-hint">
              需要跟随事件时，请在文档行内「改」里直接选具体事件 —— 预设只保存长期保留 / 到期删除两档。
            </span>
          </div>

          {kind === 'temp' ? (
            <label className="gov-field">
              <span>有效期</span>
              <select className="gov-select" value={days} onChange={(e) => setDays(Number(e.target.value))}>
                {[7, 30, 90].map((d) => <option key={d} value={d}>{d} 天</option>)}
              </select>
            </label>
          ) : null}

          <div className="gov-rowbox">
            <span className="gov-hint">
              预设只影响 wiki / 临时 / 事件 三档，这里是把它们连同期限一起存成预设；
              预设本身不会影响已有文档的分类。
            </span>
          </div>

          {error ? <span className="gov-error">{error}</span> : null}
        </div>
        <div className="gov-modal__foot">
          <button className="gov-btn gov-btn--sm" onClick={args.onClose}>取消</button>
          <button
            className="gov-btn gov-btn--sm gov-btn--primary"
            disabled={busy || !canWrite}
            title={canWrite ? undefined : '需要写权限'}
            onClick={() => void save()}
          >
            新建分类
          </button>
        </div>
      </div>
    </div>
  );
}
