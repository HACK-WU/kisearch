/**
 * MemoryPageV2 —— 记忆管理页（路由 `governance/memories`；旧版记忆页与 `memories-legacy` 路由已删除）
 *
 * 视觉真源 = 已评审 demo（/mnt/data/ki-memory-management.html），**只借信息架构与视觉，不照搬其代码**：
 *  · 外壳（侧栏 / 顶栏 / scope 切换器）由项目 `AppShell` 提供，本页只做内容区；
 *  · 数据来自真实接口：手动记忆 `memoryApi`、会话与自动记忆 `sessionMemoryAdminApi`、事件 `governanceApi`；
 *    `./memoryV2Model` 只提供**视图模型与文案口径**（类型 / 行构建 / 标签 / 时间格式），不含任何假数据；
 *    SSR 断言的数据由测试经 `initialData` 注入，生产路由一律走真实接口；
 *  · 「上下文预览」「本地工作空间」两个页签**复用既有组件**（MemoryContextPreview / MemoryMappingPanel），
 *    视觉以现有组件为准，不重做；
 *  · 写门禁只由「scope 性质 + 账号权限」推导（不存可翻转的 state）；写动作统一过 `guardWrite` 防连点。
 *
 * 全部可选 props 只为 SSR 断言与截图服务（`npm test` / 视觉自查），线上路由不传。
 */
import { InputDebugPanel } from '@/components/session-memory/InputDebugPanel';
import { Fragment, useCallback, useEffect, useMemo, useRef, useState, type JSX, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import '@/styles/governance.css';
import '@/styles/memory.css';
import '@/styles/ai-resources.css';
import '@/styles/memory-v2.css';
import { useScope, useScopeValue } from '@/lib/scopeContext';
import { useOptionalAuth } from '@/lib/authContext';
import { Notice } from '@/components/Notice';
import { Icon } from '@/components/icons';
import { toast } from '@/components/Toast';
import { copyText } from '@/lib/clipboard';
import { pageNumbers } from '@/lib/pager';
import { useDialogA11y } from '@/lib/useDialogA11y';
import { HEAT_LEGEND, heatTitle } from '@/lib/heatDisplay';
import { MEMORY_LIMITS, buildMemoryJson, buildMemoryMarkdown, validateMemoryDraft, type MemoryDraft, type MemoryListView } from '@/lib/memoryModel';
import { MemoryContextPreview } from '@/components/memory/MemoryContextPreview';
import { MemoryMappingPanel } from '@/components/memory/MemoryMappingPanel';
import { AnchorManagementPanel } from '@/components/memory/AnchorManagementPanel';
import { DocSearchList } from '@/components/DocSearchList';
import { ModuleDrawer } from '@/components/ModuleDrawer';
import { getDocContent } from '@/api/httpApi';
import { docDisplayPath } from '@/lib/browseSearchGroups';
import { highlightMatch } from '@/lib/searchText';
import type { DocItem } from '@/api/httpApi';
import {
  createMemory as createMemoryApi,
  deleteMemory as deleteMemoryApi,
  listWikiCandidates,
  loadMemories,
  markMemoryViewed,
  updateMemory as updateMemoryApi,
} from '@/api/memoryApi';
import { listEvents } from '@/api/governanceApi';
import {
  controlThread,
  fetchAutoMemories,
  fetchThreads, retrySessionFailure,
  linkThreadsToEvent,
  manageAutoMemory,
  type AutoMemoryApiItem,
  type AutoMemoryManagePayload,
  type ThreadApiItem,
} from '@/api/sessionMemoryAdminApi';
import { fetchSessionConsent } from '@/api/sessionMemoryApi';
import { MemoryExportModal, MemoryImportModal } from '@/components/memory/MemoryPackModals';
import {
  associationsOfRow,
  draftOfRow,
  eventsFromApi,
  fragmentsForEvent,
  rowsFromApi,
  sessionsFromApi,
  sideFragmentsFromSessions,
} from './memoryV2Adapter';
import {
  buildMem2Timeline, timelineGroups, localDate, timelineInRange, type TimelineRange,
  MEM2_ORIGINS,
  MEM2_QUICK_FILTERS,
  MEM2_STATE_FILTERS,
  MEM2_TIMELINE_FILTERS,
  mem2Clock,
  mem2DayLabel,
  mem2EventLabel,
  mem2ExpiryLabel,
  mem2ExpiringSoon,
  groupMem2Sessions,
  mem2SessionStatus,
  mem2QuickCount,
  mem2QuickMatch,
  mem2RelTime,
  mem2StateLabel,
  type Mem2Event,
  type Mem2NodeKind,
  type Mem2Quick,
  type Mem2Row,
  type Mem2Session,
  type Mem2SideFragment,
  type Mem2WikiLink,
} from './memoryV2Model';
import type { HeatLevel } from '@/api/httpApi';

export type Mem2Tab = 'list' | 'sessions' | 'anchors' | 'context' | 'workspace';
export type Mem2SubTab = 'records' | 'auto' | 'events';
export type Mem2Status = 'ready' | 'loading' | 'error';
export type Mem2Origin = 0 | 1 | 2;
export type Mem2TimelineFilter = 'all' | Mem2NodeKind;

/** 弹窗状态（全部走真实接口；`initialDialog` 仅供 SSR 结构断言） */
export type Mem2Dialog =
  | { kind: 'pause'; sessionId: string }
  | { kind: 'manage'; sessionId: string }
  | { kind: 'deleteHistory'; sessionId: string }
  | { kind: 'correct'; sessionId: string }
  | { kind: 'edit'; memoryId: string | null }
  | { kind: 'delete'; memoryId: string }
  | { kind: 'activity' }
  | { kind: 'fragment'; eventId: string; index: number }
  | { kind: 'unlink'; eventId: string; sessionId: string; other: boolean }
  | { kind: 'wiki'; scope?: string; group: string; relation: string }
  | { kind: 'wikiPick'; memoryId: string };

export interface MemoryPageV2Props {
  /** SSR / 截图用：初始页签 */
  initialTab?: Mem2Tab;
  initialSubTab?: Mem2SubTab;
  /** SSR / 截图用：初始加载态（骨架 / 失败） */
  initialStatus?: Mem2Status;
  /** SSR / 截图用：强制只读态（生产路由不传；真实写门禁由 scope 性质 + 账号权限推导） */
  initialReadOnly?: boolean;
  initialDetailId?: string | null;
  initialWikiOpen?: boolean;
  initialSessionId?: string | null;
  initialEventId?: string | null;
  initialDialog?: Mem2Dialog | null;
  initialQuick?: Mem2Quick;
  initialOrigin?: Mem2Origin;
  initialTerm?: string;
  initialAnchor?: string;
  initialHeat?: string;
  initialLife?: string;
  initialTimeline?: Mem2TimelineFilter;
  initialPage?: number;
  /** SSR / 截图用：更正场景弹窗的校验错误文案 */
  initialSceneError?: string;
  /** SSR / 截图用：编辑弹窗是否已提交过（决定是否显示校验错误） */
  initialDraftTried?: boolean;
  /**
   * SSR / 截图用：注入初始数据（页面本身不含任何假数据；生产路由不传，浏览器挂载后一律由真实接口替换）。
   * 测试自己用 `buildMem2Rows` 等构好行/会话/事件再传进来。
   */
  initialData?: {
    now?: number;
    rows?: Mem2Row[];
    sessions?: Mem2Session[];
    events?: Mem2Event[];
    sideFragments?: Mem2SideFragment[];
    /** 本库会话记忆开关（SSR 断言用；浏览器里由 `/api/session-memory/consent` 实测） */
    sessionConsent?: 'on' | 'off' | 'unknown';
  };
}

const PAGE_SIZES = [5, 8, 10, 20];
const ACTIVITY_WINDOWS = ['近 24 小时', '近 7 天', '近 30 天', '全部时间'] as const;
const ACTIVITY_WINDOW_HOURS = [24, 168, 720, Number.POSITIVE_INFINITY];

/* ════════════════ 小部件 ════════════════ */

function Mem2Tag({ tone, children }: { tone?: 'warn' | 'muted' | 'info' | 'danger'; children: ReactNode }): JSX.Element {
  return <span className={`mem2-tag${tone ? ` mem2-tag--${tone}` : ''}`}>{children}</span>;
}

function Mem2SessionStatusTag({ s }: { s: Pick<Mem2Session, 'paused' | 'ended'> }): JSX.Element {
  const status = mem2SessionStatus(s);
  if (status === 'paused') return <Mem2Tag tone="warn">已暂停</Mem2Tag>;
  if (status === 'ended') return <Mem2Tag tone="muted">已结束</Mem2Tag>;
  return <Mem2Tag><i className="mem2-live-dot" aria-hidden="true" />进行中</Mem2Tag>;
}

/** 冷热徽标：复用既有 `ki-doc-heat-badge` + `ki-heat-*`，颜色只走 --ki-heat-* */
function Mem2HeatBadge({ heat }: { heat: HeatLevel }): JSX.Element | null {
  if (heat === 'unused') return null;
  const title = heatTitle(heat);
  return (
    <span className={`ki-doc-heat-badge ki-heat-${heat}`} title={title} aria-label={title.split('：')[0]}>
      {heat === 'emerging' ? <span className="ki-doc-heat-dot" aria-hidden="true" /> : null}
      {title.split('：')[0]}
    </span>
  );
}

function Mem2HeatDot({ heat }: { heat: HeatLevel }): JSX.Element {
  return (
    <i
      className="mem2-heat-dot"
      {...(heat === 'unused' ? {} : { 'data-level': heat })}
      title={heatTitle(heat) || '无调用'}
      aria-hidden="true"
    />
  );
}

function Mem2StateTag({ row }: { row: Mem2Row }): JSX.Element {
  if (row.state === 'active' && row.daysLeft !== null) {
    return (
      <Mem2Tag tone={mem2ExpiringSoon(row) ? 'warn' : undefined}>
        <Icon name="clock" />
        {mem2ExpiryLabel(row)}
      </Mem2Tag>
    );
  }
  const tone = row.state === 'review' ? 'warn' : row.state === 'permanent' ? 'info' : 'muted';
  return <Mem2Tag tone={tone}>{mem2StateLabel(row.state)}</Mem2Tag>;
}

function Mem2Empty({ icon, title, desc, children }: { icon: string; title: string; desc?: string; children?: ReactNode }): JSX.Element {
  return (
    <div className="mem2-statebox">
      <div className="mem2-statebox__icon"><Icon name={icon} /></div>
      <h3 className="mem2-statebox__title">{title}</h3>
      {desc ? <p className="mem2-statebox__desc">{desc}</p> : null}
      {children ? <div className="mem2-statebox__actions">{children}</div> : null}
    </div>
  );
}

function Mem2Skeleton(): JSX.Element {
  return (
    <div role="status" aria-live="polite">
      <p className="gov-hint" style={{ padding: '14px 20px 0', margin: 0 }}>正在加载记忆与锚点索引…</p>
      {Array.from({ length: 5 }, (_, i) => (
        <div key={i} className="mem2-skeleton-row"><span /><span /><span /><span /><span /></div>
      ))}
    </div>
  );
}

/** 详情 hero 装饰插画：只用 currentColor + opacity，颜色由 CSS 的 --ki-color-primary 混出 */
function Mem2Motif(): JSX.Element {
  return (
    <svg className="mem2-hero__motif" viewBox="0 0 163 155" fill="none" aria-hidden="true">
      <circle cx="85" cy="77" r="61" stroke="currentColor" strokeDasharray="3 6" />
      <circle cx="85" cy="77" r="49" fill="currentColor" opacity="0.12" />
      <circle cx="40" cy="37" r="3" fill="currentColor" opacity="0.5" />
      <circle cx="130" cy="118" r="3" fill="currentColor" opacity="0.5" />
      <g strokeLinejoin="round" strokeWidth="5">
        <path d="M85 74l31 16-31 16-31-16z" fill="currentColor" opacity="0.28" stroke="currentColor" />
        <path d="M85 61l31 16-31 16-31-16z" fill="currentColor" opacity="0.45" stroke="currentColor" />
        <path d="M85 48l31 16-31 16-31-16z" fill="currentColor" opacity="0.7" stroke="currentColor" />
      </g>
    </svg>
  );
}

/** 场景卡装饰插画 */
function Mem2SceneArt(): JSX.Element {
  return (
    <svg className="mem2-scene__art" viewBox="0 0 200 130" fill="none" aria-hidden="true">
      <g stroke="currentColor" opacity="0.65">
        <path d="M4 90H46L78 58H124L151 85H195M20 30H66L95 59L131 23H178M45 110L96 59L141 104H176" />
        <circle cx="96" cy="59" r="26" strokeDasharray="3 4" />
        <circle cx="96" cy="59" r="17" fill="currentColor" opacity="0.18" />
        <circle cx="46" cy="90" r="5" fill="currentColor" opacity="0.35" />
        <circle cx="66" cy="30" r="4" fill="currentColor" opacity="0.35" />
        <circle cx="151" cy="85" r="6" fill="currentColor" opacity="0.35" />
        <circle cx="131" cy="23" r="5" fill="currentColor" opacity="0.35" />
        <circle cx="96" cy="59" r="8" fill="currentColor" />
      </g>
    </svg>
  );
}

/** SSR 安全 Portal：服务端渲染时内联（截图 / 断言需要），浏览器里挂到 body */
function Mem2Portal({ children }: { children: ReactNode }): JSX.Element {
  if (typeof document === 'undefined') return <>{children}</>;
  return createPortal(children, document.body);
}

/**
 * 「添加关联 Wiki」弹窗。
 *
 * 外壳与事件页 `DocPickerModal` 同源（`DocSearchList` 分区壳 + `gov-modal` 外壳 + `gov-cand` 候选行 +
 * `highlightMatch` / `docDisplayPath` + 换批 scrollTop 归零），**数据源刻意不同**：
 * 走 `listWikiCandidates`（`GET /api/governance/memories/wiki-candidates`，排除记忆组、只回
 * group / relation），而不是 `useDocSearchResult` 的 `/api/doc/list`（不排除记忆组、视图下 group 带库名前缀）。
 * 两者语义不等价，所以只共享外壳、不复用 `DocPickerModal` 本体。
 *
 * 不带「加入后的可见性」三选一：事件关联文档会改 `lifecycle=event` 与可见性，记忆的 Wiki 关联只是坐标引用。
 * 候选初值是空数组（不是演示文档）：真实接口回来前显示「搜索中」，失败显示错误 + 重试，不伪装成空态。
 */
function Mem2WikiPicker(props: {
  scope: string;
  existing: readonly Mem2WikiLink[];
  onClose: () => void;
  onAdd: (docs: Mem2WikiLink[]) => void;
}): JSX.Element {
  const [q, setQ] = useState('');
  const [picked, setPicked] = useState<string[]>([]);
  const listRef = useRef<HTMLDivElement | null>(null);
  const dialogRef = useRef<HTMLDivElement>(null);
  /** 焦点陷阱 + Esc 只关最上层 + 焦点归还（与 consent 确认弹窗、提示词 Sheet 同一套行为） */
  useDialogA11y(dialogRef, { onClose: props.onClose });
  type WikiDoc = { scope: string; group: string; relation: string };
  const [docs, setDocs] = useState<WikiDoc[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [retryTick, setRetryTick] = useState(0);
  useEffect(() => {
    if (typeof window === 'undefined') return;
    let alive = true;
    setLoading(true);
    setError(null);
    const timer = window.setTimeout(() => {
      void listWikiCandidates(props.scope, q)
        .then((items) => {
          if (!alive) return;
          setDocs(items.map((it) => ({
            scope: (it as { scope?: string }).scope ?? props.scope,
            group: it.group,
            relation: it.relation,
          })));
          setLoading(false);
        })
        .catch((err: unknown) => {
          if (!alive) return;
          /* 失败不能伪装成空态（曾把「读取失败」显示成「当前库里没有可加入的 Wiki」） */
          setDocs([]);
          setLoading(false);
          setError((err as Error)?.message || '读取候选文档失败');
        });
    }, 150);
    return () => { alive = false; window.clearTimeout(timer); };
  }, [props.scope, q, retryTick]);

  /** 已关联的不进候选（与事件弹窗同口径：只靠禁用态会让列表被已占用行占满） */
  const taken = useMemo(
    () => new Set(props.existing.map((w) => `${w.group}/${w.relation}`)),
    [props.existing],
  );
  const candidates = useMemo(
    () => docs.filter((d) => !taken.has(`${d.group}/${d.relation}`)),
    [docs, taken],
  );
  const toDoc = (d: WikiDoc): DocItem => ({ name: d.relation, group: d.group });
  const sections = useMemo(() => {
    const term = q.trim().toLowerCase();
    if (!term) return { nameHits: candidates.map(toDoc), pathHits: [] as DocItem[] };
    const nameHits = candidates.filter((d) => d.relation.toLowerCase().includes(term)).map(toDoc);
    const pathHits = candidates
      .filter((d) => !d.relation.toLowerCase().includes(term) && d.group.toLowerCase().includes(term))
      .map(toDoc);
    return { nameHits, pathHits };
  }, [candidates, q]);

  /** 换一批结果把滚动位置归零（事件弹窗踩过的坑：否则首行被裁半截） */
  useEffect(() => { listRef.current?.scrollTo({ top: 0 }); }, [sections]);

  const keyOf = (doc: DocItem): string => `${doc.group}/${doc.name}`;
  const toggle = (key: string): void => setPicked((prev) => (
    prev.includes(key) ? prev.filter((k) => k !== key) : [...prev, key]
  ));
  const pickedDocs: Mem2WikiLink[] = candidates
    .filter((d) => picked.includes(`${d.group}/${d.relation}`))
    .map((d) => ({ scope: d.scope, group: d.group, relation: d.relation, resolved: true }));

  const renderRow = (doc: DocItem): JSX.Element => {
    const key = keyOf(doc);
    return (
      <label key={key} className="gov-cand">
        <input type="checkbox" checked={picked.includes(key)} onChange={() => toggle(key)} />
        <span>
          <span className="gov-cand__name">{highlightMatch(doc.name, q)}</span>
          <span className="gov-cand__meta">{docDisplayPath({ group: doc.group })}</span>
        </span>
      </label>
    );
  };

  return (
    <Mem2Portal>
      <div className="gov-modal-mask" onClick={(e) => { if (e.target === e.currentTarget) props.onClose(); }}>
        <div ref={dialogRef} className="gov-modal" role="dialog" aria-modal="true" aria-label="添加关联 Wiki">
          <div className="gov-modal__head gov-modal__head--stack">
            <div>添加关联 Wiki</div>
            <div className="gov-hint">按文档名或 Group 路径搜索当前库；关联 Wiki 不能跨库</div>
          </div>
          <div className="gov-modal__body">
            <input
              className="gov-input"
              type="search"
              autoFocus
              placeholder="搜索文档名 / Group 路径…"
              value={q}
              onChange={(e) => setQ(e.target.value)}
            />
            <div className="gov-cand-list gov-cand-list--doc-picker" ref={listRef}>
              <DocSearchList
                query={q}
                sections={sections}
                isFetching={loading}
                pending={loading}
                error={error}
                renderRow={renderRow}
                limit={50}
                labels={{ name: '名称命中', path: 'Group 路径命中' }}
                emptyHint={q.trim()
                  ? '当前库里没有匹配的 Wiki（已排除已关联的文档）；换个关键词或只输 Group 路径片段试试。'
                  : '当前库里没有可加入的 Wiki：可能都已关联；可输入关键词继续查找。'}
              />
            </div>
            {error ? (
              <button type="button" className="gov-btn gov-btn--sm" onClick={() => setRetryTick((v) => v + 1)}>
                重试读取候选
              </button>
            ) : null}
            <span className="gov-hint">加入后只建立记忆到 Wiki 的引用，不修改文档本身的分类与可见性；移除即解绑，文档不受影响。</span>
          </div>
          <div className="gov-modal__foot">
            <button type="button" className="gov-btn gov-btn--sm" onClick={props.onClose}>取消</button>
            <button
              type="button"
              className="gov-btn gov-btn--sm gov-btn--primary"
              disabled={pickedDocs.length === 0}
              onClick={() => { props.onClose(); props.onAdd(pickedDocs); }}
            >
              {pickedDocs.length === 0 ? '未选择' : `加入所选 ${pickedDocs.length} 篇`}
            </button>
          </div>
        </div>
      </div>
    </Mem2Portal>
  );
}

/**
 * 冷热筛选下拉 —— 复用治理页既有下拉样式（`.gov-dd` / `.gov-dd__menu` / `.gov-dd__item`），
 * 只补一件事：每个档位带自己的颜色点（`--ki-heat-*` token，与总览页冷热条同源）。
 * 原生 `<select>` 的 `<option>` 无法可靠上色，所以换成按钮 + 列表。
 */
function Mem2HeatSelect(props: { value: string; onChange: (next: string) => void }): JSX.Element {
  const [open, setOpen] = useState(false);
  const wrapRef = useRef<HTMLSpanElement | null>(null);
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent): void => {
      if (!wrapRef.current?.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent): void => { if (e.key === 'Escape') setOpen(false); };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => { document.removeEventListener('mousedown', onDown); document.removeEventListener('keydown', onKey); };
  }, [open]);

  const options: Array<{ key: string; label: string }> = [{ key: '', label: '全部冷热' }, ...HEAT_LEGEND];
  const current = HEAT_LEGEND.find((h) => h.key === props.value);

  return (
    <span className="gov-dd mem2-heat" ref={wrapRef}>
      <button
        type="button"
        className="gov-select mem2-heat__btn"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-label="按冷热过滤"
        onClick={() => setOpen((v) => !v)}
      >
        {current ? <i className="mem2-heat-dot" data-level={current.key} aria-hidden="true" /> : null}
        <span>{current ? current.label : '全部冷热'}</span>
        <Icon name="chevron-down" />
      </button>
      {open ? (
        <span className="gov-dd__menu" role="listbox" aria-label="按冷热过滤">
          {options.map((o) => (
            <button
              key={o.key || 'all'}
              type="button"
              role="option"
              aria-selected={props.value === o.key}
              className={`gov-dd__item mem2-heat__opt${props.value === o.key ? ' gov-dd__item--on' : ''}`}
              onClick={() => { props.onChange(o.key); setOpen(false); }}
            >
              <i
                className={`mem2-heat-dot${o.key ? '' : ' mem2-heat-dot--none'}`}
                {...(o.key ? { 'data-level': o.key } : {})}
                aria-hidden="true"
              />
              {o.label}
            </button>
          ))}
        </span>
      ) : null}
    </span>
  );
}

/* ════════════════ 页面 ════════════════ */

export function MemoryPageV2(props: MemoryPageV2Props = {}): JSX.Element {
  const scope = useScopeValue();
  const { setScope } = useScope();
  const auth = useOptionalAuth();
  const isBrowser = typeof window !== 'undefined';
  const canWriteCap = auth ? auth.can('knowledge.write') : true;
  const authLoading = auth?.status === 'loading';

  /* ─── 深链落位（新标签页打开时直达目标）：?tab=sessions&sub=records&session=<threadId> / ?tab=sessions&sub=events&event=<id> ───
     这里只取页签；`session` / `event` / `id` 由 `reload()` 拿到**真实数据后**再消费（不能用演示数据校验，否则真实 id 永远落不上）。 */
  const deepLink = useMemo(() => {
    if (typeof window === 'undefined') return null;
    const q = new URLSearchParams(window.location.search);
    const tab = q.get('tab');
    const sub = q.get('sub');
    return {
      tab: tab === 'list' || tab === 'sessions' || tab === 'anchors' || tab === 'context' || tab === 'workspace' ? (tab as Mem2Tab) : null,
      sub: sub === 'records' || sub === 'auto' || sub === 'events' ? (sub as Mem2SubTab) : null,
    };
  }, []);
  /** 实时页面 URL 参数（?scope=&id= 深链与 tab/session/event 落位，等数据加载后消费一次） */
  const rawQuery = useMemo(() => {
    if (typeof window === 'undefined') return null;
    const q = new URLSearchParams(window.location.search);
    return {
      scope: q.get('scope'),
      id: q.get('id'),
      tab: q.get('tab'),
      sub: q.get('sub'),
      session: q.get('session'),
      event: q.get('event'),
    };
  }, []);
  const requestedScope = rawQuery?.scope?.trim() || '';
  const deepAppliedRef = useRef(false);
  const urlScopeAppliedRef = useRef(false);
  useEffect(() => {
    if (typeof window === 'undefined') return;
    if (urlScopeAppliedRef.current) return;
    if (!requestedScope) { urlScopeAppliedRef.current = true; return; }
    if (scope === requestedScope) { urlScopeAppliedRef.current = true; return; }
    setScope(requestedScope);
  }, [requestedScope, scope, setScope]);
  /** 依据类外跳统一**新开浏览器标签页**：不顶掉当前详情抽屉，也保留当前筛选与滚动位置 */
  const mem2Href = (params: Record<string, string>): string =>
    `/governance/memories?${new URLSearchParams(params).toString()}`;

  /* ─── 数据：浏览器挂载后由真实接口替换；SSR / 截图可经 `initialData` 注入（生产路由不传） ─── */
  const [now, setNow] = useState<number>(props.initialData?.now ?? Date.now());
  const [rows, setRows] = useState<Mem2Row[]>(() => props.initialData?.rows ?? []);
  const [sessions, setSessions] = useState<Mem2Session[]>(() => props.initialData?.sessions ?? []);
  const [events, setEvents] = useState<Mem2Event[]>(() => props.initialData?.events ?? []);
  const [sideFragments, setSideFragments] = useState<Mem2SideFragment[]>(() => props.initialData?.sideFragments ?? []);
  /** 本库会话记忆开关：on=已开启 / off=未开启 / unknown=视图或未配置目录（提示文案按实测切换，不写死「需开启」） */
  const [sessionConsent, setSessionConsent] = useState<'on' | 'off' | 'unknown'>(
    () => props.initialData?.sessionConsent ?? 'unknown',
  );
  const [manualItems, setManualItems] = useState<MemoryListView[]>([]);
  const [isView, setIsView] = useState(false);
  const [viewFlagInfo, setViewFlagInfo] = useState<{ scope: string; isView: boolean } | null>(null);
  const [exportOpen, setExportOpen] = useState(false);
  const [importOpen, setImportOpen] = useState(false);
  const [status, setStatus] = useState<Mem2Status>(props.initialStatus ?? (isBrowser ? 'loading' : 'ready'));
  /**
   * 写门禁**只推导、不存 state**（2026-12-29 修）：原先的 `readOnly` 是可翻转的 state，
   * 还兼任 `isView` 传给真实面板，页头一个演示开关就能直接改它 —— 真实视图下点「切回物理库」
   * 会把全部写按钮放开。现在只由「scope 性质 + 账号权限 + 鉴权未就绪」推导；
   * `initialReadOnly` 仅供 SSR / 截图断言（生产路由不传）。
   */
  const readOnly = props.initialReadOnly ?? (isView || (auth ? !canWriteCap : false) || authLoading);

  /* ─── 导航 ─── */
  const [tab, setTab] = useState<Mem2Tab>(props.initialTab ?? deepLink?.tab ?? 'list');
  const [subTab, setSubTab] = useState<Mem2SubTab>(props.initialSubTab ?? deepLink?.sub ?? 'records');
  const [mappingCount, setMappingCount] = useState<number | null>(null);

  /* ─── 列表筛选 ─── */
  const [quick, setQuick] = useState<Mem2Quick>(props.initialQuick ?? 0);
  const [origin, setOrigin] = useState<Mem2Origin>(props.initialOrigin ?? 0);
  const [term, setTerm] = useState<string>(props.initialTerm ?? '');
  const [anchor, setAnchor] = useState<string>(props.initialAnchor ?? '');
  const [heat, setHeat] = useState<string>(props.initialHeat ?? '');
  const [life, setLife] = useState<string>(props.initialLife ?? '');
  const [sortDesc, setSortDesc] = useState<boolean>(true);
  const [page, setPage] = useState<number>(props.initialPage ?? 1);
  const [pageSize, setPageSize] = useState<number>(8);

  /* ─── 会话 / 事件 ─── */
  const [sessionId, setSessionId] = useState<string>(props.initialSessionId ?? props.initialData?.sessions?.[0]?.threadId ?? '');
  const [eventId, setEventId] = useState<string>(props.initialEventId ?? props.initialData?.events?.[0]?.id ?? '');
  const [sessionQuery, setSessionQuery] = useState<string>('');
  const [eventQuery, setEventQuery] = useState<string>('');
  const [timelineFilter, setTimelineFilter] = useState<Mem2TimelineFilter>(props.initialTimeline ?? 'all');

  /* ─── 浮层 ─── */
  const [detailId, setDetailId] = useState<string | null>(props.initialDetailId ?? null);
  const [wikiOpen, setWikiOpen] = useState<boolean>(props.initialWikiOpen ?? false);
  const [dialog, setDialog] = useState<Mem2Dialog | null>(props.initialDialog ?? null);
  const [activityWindow, setActivityWindow] = useState<number>(1);
  /** 变更记录的类型过滤（纯前端）：全部 / 新增 / 变更 */
  const [activityKind, setActivityKind] = useState<'all' | 'new' | 'changed'>('all');

  /* ─── 弹窗表单 ─── */
  const [sceneDraft, setSceneDraft] = useState<string>('');
  const [sceneEvent, setSceneEvent] = useState<string>('');
  const [sceneError, setSceneError] = useState<string>(props.initialSceneError ?? '');
  const [disableDerived, setDisableDerived] = useState<boolean>(true);
  const [draft, setDraft] = useState<MemoryDraft>({ title: '', anchor: '', content: '', keywords: [], associations: [] });
  const [kwDraft, setKwDraft] = useState<string>('');
  const [draftTried, setDraftTried] = useState<boolean>(props.initialDraftTried ?? false);

  const canWrite = !readOnly;
  const readOnlyHint = isView
    ? '当前为知识视图（只读聚合），请切到具体知识库后再修改'
    : authLoading
      ? '正在确认账号权限，请稍候'
      : readOnly
        ? '当前账号没有写权限（knowledge.write），无法修改'
        : undefined;

  /* ─── 派生：列表 ─── */
  const sessionById = useMemo(() => new Map(sessions.map((s) => [s.threadId, s])), [sessions]);
  const anchors = useMemo(() => [...new Set(rows.map((r) => r.anchor))], [rows]);
  const visible = useMemo(() => {
    const q = term.trim().toLowerCase();
    return rows
      .filter((r) => {
        if (!mem2QuickMatch(r, quick)) return false;
        if (origin === 1 && r.source !== 'manual') return false;
        if (origin === 2 && r.source !== 'auto') return false;
        if (anchor && r.anchor !== anchor) return false;
        if (life && r.state !== life) return false;
        if (heat && r.heat !== heat) return false;
        if (q) {
          const sName = r.threadId ? sessionById.get(r.threadId)?.name ?? '' : '';
          const hay = [r.title, r.body, r.keywords.join(' '), r.anchor, sName].join(' ').toLowerCase();
          if (!hay.includes(q)) return false;
        }
        return true;
      })
      .sort((a, b) => (sortDesc ? b.updatedAt - a.updatedAt : a.updatedAt - b.updatedAt));
  }, [rows, quick, origin, anchor, life, heat, term, sortDesc, sessionById]);

  const totalPages = Math.max(1, Math.ceil(visible.length / pageSize));
  const safePage = Math.min(page, totalPages);
  const pageRows = useMemo(
    () => visible.slice((safePage - 1) * pageSize, safePage * pageSize),
    [visible, safePage, pageSize],
  );
  const hasFilter = quick !== 0 || origin !== 0 || Boolean(term) || Boolean(anchor) || Boolean(heat) || Boolean(life);

  const originCount = (i: Mem2Origin): number =>
    rows.filter((r) => (i === 0 ? true : i === 1 ? r.source === 'manual' : r.source === 'auto')).length;

  const detailRow = detailId ? rows.find((r) => r.id === detailId) ?? null : null;
  const detailSession = detailRow?.threadId ? sessionById.get(detailRow.threadId) ?? null : null;

  /* ─── 派生：会话 ─── */
  const eventOf = (id: string | null | undefined): Mem2Event | null =>
    (id ? events.find((e) => e.id === id) ?? null : null);
  const eventLabelOf = (id: string | null | undefined): string => {
    const e = eventOf(id);
    return e ? mem2EventLabel(e) : (id ?? '');
  };
  const eventShortOf = (id: string | null | undefined): string => {
    const e = eventOf(id);
    return e ? `#${e.shortId}` : (id ? '#' : '');
  };
  const liveSessions = useMemo(() => sessions.filter((s) => !s.removed), [sessions]);

  const sessionGroups = useMemo(
    () => groupMem2Sessions(liveSessions, sessionQuery, now, eventLabelOf),
    [liveSessions, sessionQuery, now, events],
  );

  const currentSession = sessionById.get(sessionId) ?? liveSessions[0] ?? null;
  const timeline = useMemo(
    () => (currentSession ? buildMem2Timeline(currentSession, rows) : []),
    [currentSession, rows],
  );
  const [range, setRange] = useState<TimelineRange>('today');
  const [from, setFrom] = useState(() => localDate(now));
  const [to, setTo] = useState(() => localDate(now));
  const [failedOnly, setFailedOnly] = useState(false);
  useEffect(() => {
    const day = new Date(now);
    const midnight = new Date(day.getFullYear(), day.getMonth(), day.getDate()+1).getTime();
    const timer = window.setTimeout(() => setNow(Date.now()), Math.max(1, midnight-Date.now()));
    return () => window.clearTimeout(timer);
  }, [now]);
  const dated = useMemo(() => timelineInRange(timeline, range, now, from, to), [timeline, range, now, from, to]);
  const [byTurn, setByTurn] = useState(true);
  const { typed, failures, shownTimeline, grouped } = useMemo(() => {
    const typed = dated.filter(n => timelineFilter === 'all' ||
      (timelineFilter === 'returned' ? n.returned > 0 : n.kind === timelineFilter));
    const failures = typed.filter(n => n.failed);
    const shownTimeline = failedOnly ? failures : typed;
    return { typed, failures, shownTimeline, grouped: timelineGroups(shownTimeline, byTurn) };
  }, [dated, timelineFilter, failedOnly, byTurn]);
  const [jumpRequest, setJumpRequest] = useState<string | null>(null);
  useEffect(() => {
    if (!jumpRequest) return;
    const target = document.getElementById('mem2-offer-' + jumpRequest);
    if (!target) toast.push({ tone: 'warn', text: '未找到对应的返回记录', autoDismiss: true });
    target?.querySelector('details.mem2-disclosure')?.setAttribute('open', '');
    target?.scrollIntoView({ block: 'center' });
    target?.focus({ preventScroll: true });
    setJumpRequest(null);
  }, [jumpRequest]);
  function locatePrevious(request: string) {
    setRange('all');
    setTimelineFilter('all');
    setFailedOnly(false);
    setByTurn(false);
    setJumpRequest(request);
  }

  const autoRows = useMemo(() => rows.filter((r) => r.source === 'auto'), [rows]);
  const filteredEvents = useMemo(() => {
    const q = eventQuery.trim().toLowerCase();
    return events.filter((e) => !q || mem2EventLabel(e).toLowerCase().includes(q));
  }, [events, eventQuery]);
  const currentEvent: Mem2Event = events.find((e) => e.id === eventId) ?? events[0] ?? { id: '', shortId: 0, title: '暂无关联事件' };
  const fragments = useMemo(
    () => fragmentsForEvent(currentEvent.id, sessions, sideFragments),
    [currentEvent.id, sessions, sideFragments],
  );
  /** 事件列表每行都要片段数：按事件预计算一次，避免 O(事件数 × 会话数) 重复遍历 */
  const fragmentsByEvent = useMemo(() => {
    const map = new Map<string, ReturnType<typeof fragmentsForEvent>>();
    for (const e of events) map.set(e.id, fragmentsForEvent(e.id, sessions, sideFragments));
    return map;
  }, [events, sessions, sideFragments]);

  /* ─── Esc / 焦点：交给 `useDialogA11y`（弹窗、详情 sheet、Wiki 选择器各挂一个，Esc 只关最上层） ─── */
  const modalRef = useRef<HTMLDivElement>(null);
  const sheetRef = useRef<HTMLDivElement>(null);
  useDialogA11y(modalRef, { onClose: () => setDialog(null), enabled: dialog !== null });
  useDialogA11y(sheetRef, { onClose: () => setDetailId(null), enabled: detailRow !== null });

  /* ─── 动作 ─── */
  const resetFilters = (): void => {
    setQuick(0); setOrigin(0); setTerm(''); setAnchor(''); setHeat(''); setLife(''); setPage(1);
  };

  const notifyError = (err: unknown): void => {
    toast.push({ tone: 'danger', text: (err as Error)?.message || '操作失败', autoDismiss: false });
  };

  /** 局部失败（事件 / 会话 / 自动记忆任一接口失败）：必须可见，不能伪装成「暂无」 */
  const [partialErrors, setPartialErrors] = useState<string[]>([]);
  /** 竞态护栏：切 scope / 连点重试时，迟到的旧响应不得覆盖新状态（否则 isView 回写会翻转写门禁） */
  const reloadSeq = useRef(0);

  const reload = useCallback(async (opts: { silent?: boolean } = {}): Promise<void> => {
    if (typeof window === 'undefined') return;
    const mine = ++reloadSeq.current;
    if (!opts.silent) setStatus('loading');
    try {
      const mem = await loadMemories(scope);
      if (mine !== reloadSeq.current) return;
      const failed: string[] = [];
      let evs: Mem2Event[] = [];
      try {
        const evRes = await listEvents(scope, { status: 'all', limit: 200 });
        evs = eventsFromApi(evRes.events ?? []);
      } catch (err) {
        failed.push(`事件列表读取失败：${(err as Error)?.message || '未知错误'}`);
      }
      let autos: AutoMemoryApiItem[] = [];
      let threads: ThreadApiItem[] = [];
      let nextConsent: 'on' | 'off' | 'unknown' = 'unknown';
      if (!mem.isView) {
        const [autoRes, threadRes, consentRes] = await Promise.allSettled([
          fetchAutoMemories(scope),
          fetchThreads(scope),
          fetchSessionConsent(scope),
        ]);
        if (autoRes.status === 'fulfilled') autos = autoRes.value.items ?? [];
        else failed.push(`自动记忆读取失败：${(autoRes.reason as Error)?.message || '未知错误'}`);
        if (threadRes.status === 'fulfilled') threads = threadRes.value.threads ?? [];
        else failed.push(`会话记录读取失败：${(threadRes.reason as Error)?.message || '未知错误'}`);
        /* 开关只影响提示文案：读不到（如 409 未配置代码目录）就按 unknown，不假装「未开启」也不加错误条 */
        if (consentRes.status === 'fulfilled') nextConsent = consentRes.value.consent ? 'on' : 'off';
      }
      if (mine !== reloadSeq.current) return;
      const ts = Date.now();
      const nextRows = rowsFromApi(mem.items, autos, scope, ts);
      const nextSessions = sessionsFromApi(threads, ts);
      setNow(ts);
      setIsView(mem.isView);
      setViewFlagInfo({ scope, isView: mem.isView });
      setManualItems(mem.items);
      setEvents(evs);
      setRows(nextRows);
      setSessions(nextSessions);
      setSideFragments(sideFragmentsFromSessions(nextSessions));
      setEventId((prev) => (evs.some((e) => e.id === prev) ? prev : (evs[0]?.id ?? '')));
      setSessionId((prev) => (nextSessions.some((s) => s.threadId === prev) ? prev : (nextSessions[0]?.threadId ?? '')));
      setSessionConsent(nextConsent);
      setPartialErrors(failed);
      setStatus('ready');
      if (!deepAppliedRef.current) {
        deepAppliedRef.current = true;
        const rq = rawQuery;
        if (rq) {
          if (rq.tab === 'list' || rq.tab === 'sessions' || rq.tab === 'anchors' || rq.tab === 'context' || rq.tab === 'workspace') setTab(rq.tab);
          if (rq.sub === 'records' || rq.sub === 'auto' || rq.sub === 'events') setSubTab(rq.sub);
          if (rq.session && nextSessions.some((s) => s.threadId === rq.session)) {
            setSessionId(rq.session);
            setSubTab('records');
          }
          if (rq.event && evs.some((e) => e.id === rq.event)) {
            setEventId(rq.event);
            setSubTab('events');
          }
          if (rq.id) {
            if (nextRows.some((r) => r.id === rq.id)) {
              setDetailId(rq.id);
              setTab('list');
            } else {
              toast.push({ tone: 'info', text: '该记忆不存在或已删除', autoDismiss: true });
            }
          }
        }
      }
    } catch (err) {
      if (mine !== reloadSeq.current) return;
      setStatus('error');
      notifyError(err);
    }
  }, [scope, rawQuery]);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    if (!urlScopeAppliedRef.current && requestedScope && scope !== requestedScope) return;
    void reload();
  }, [reload, scope, requestedScope]);

  /** 打开详情：手动记忆要上报使用计数（旧页同口径；同一 id 本页只报一次，接口内部已吞失败） */
  const viewedRef = useRef<Set<string>>(new Set());
  const openDetail = (id: string, openWiki = false): void => {
    setDetailId(id);
    setWikiOpen(openWiki);
    const row = rows.find((r) => r.id === id);
    if (row?.manualId && !viewedRef.current.has(id)) {
      viewedRef.current.add(id);
      void markMemoryViewed(scope, row.manualId);
    }
  };

  const jumpToSession = (threadId: string): void => {
    setDetailId(null);
    setTab('sessions');
    setSubTab('records');
    setSessionId(threadId);
    setTimelineFilter('all');
    setFailedOnly(false);
    setRange('today');
  };

  const jumpToEvent = (id: string): void => {
    setDetailId(null);
    setTab('sessions');
    setSubTab('events');
    setEventId(id);
  };

  const openCorrect = (s: Mem2Session): void => {
    setSceneDraft(s.scene?.goal ?? '');
    setSceneEvent(s.eventId ?? '');
    setSceneError('');
    setDialog({ kind: 'correct', sessionId: s.threadId });
  };

  const openEdit = (row: Mem2Row | null): void => {
    setDraft(row ? draftOfRow(row, scope) : { title: '', anchor: '', content: '', keywords: [], associations: [] });
    setKwDraft(row ? row.keywords.join('，') : '');
    setDraftTried(false);
    setDialog({ kind: 'edit', memoryId: row?.id ?? null });
  };

  /** 写动作进行中门禁：防连点重复写（旧页与两个会话记忆面板都有同类门禁；2026-12-29 审查补） */
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  function guardWrite<A extends unknown[]>(fn: (...args: A) => Promise<void>): (...args: A) => Promise<void> {
    return async (...args: A): Promise<void> => {
      if (busyRef.current) return;
      busyRef.current = true;
      setBusy(true);
      try {
        await fn(...args);
      } finally {
        busyRef.current = false;
        setBusy(false);
      }
    };
  }

  const saveWikiLinks = guardWrite(async (row: Mem2Row, wiki: Mem2WikiLink[]): Promise<void> => {
    const associations = associationsOfRow({ ...row, wiki }, scope);
    if (row.source === 'auto') {
      await manageAutoMemory(scope, row.id, {
        action: 'edit',
        associations,
        ...(row.version !== null ? { version: row.version } : {}),
      });
    } else if (row.manualId) {
      await updateMemoryApi(scope, row.manualId, { ...draftOfRow(row, scope), associations });
    }
  });

  const autoAction = guardWrite(async (row: Mem2Row, payload: AutoMemoryManagePayload, okText: string): Promise<void> => {
    try {
      await manageAutoMemory(scope, row.id, {
        ...payload,
        ...(row.version !== null ? { version: row.version } : {}),
      } as AutoMemoryManagePayload);
      toast.push({ tone: 'success', text: okText, autoDismiss: true });
      await reload({ silent: true });
    } catch (err) {
      notifyError(err);
    }
  });

  const saveScene = guardWrite(async (sessionId2: string): Promise<void> => {
    const text = sceneDraft.trim();
    if (!text) { setSceneError('请填写工作场景'); return; }
    const s = sessionById.get(sessionId2);
    if (!s) return;
    try {
      let revision = s.revision;
      const nextEvent = sceneEvent || null;
      const currentEventId = s.eventId ?? null;
      if (nextEvent !== currentEventId) {
        if (currentEventId) {
          const res = await controlThread(scope, s.threadId, {
            action: 'unlink', event: currentEventId,
            ...(revision !== undefined ? { revision } : {}),
          });
          revision = res.revision;
        }
        if (nextEvent) await linkThreadsToEvent(scope, nextEvent, [s.threadId], 'task');
      }
      if (text !== (s.scene?.goal ?? '')) {
        await controlThread(scope, s.threadId, {
          action: 'correct', goal: text, anchors: s.scene?.anchors ?? [],
          ...(revision !== undefined ? { revision } : {}),
        });
      }
      setDialog(null);
      toast.push({ tone: 'success', text: '场景与关联已更新', autoDismiss: true });
      await reload({ silent: true });
    } catch (err) {
      /* unlink → link → correct 是三步串行、非原子（后端没有单次事务接口）：
         中间失败会停在「已解绑、尚未绑定」，必须说清楚并重拉对齐，不能只报一句「操作失败」 */
      toast.push({
        tone: 'danger',
        text: `更正未完成：${(err as Error)?.message || '未知错误'}（关联是分步执行的，可能停在「已解绑、尚未绑定」；已重新拉取当前状态，请重试）`,
        autoDismiss: false,
      });
      await reload({ silent: true });
    }
  });

  const togglePause = guardWrite(async (sessionId2: string, paused: boolean): Promise<void> => {
    const s = sessionById.get(sessionId2);
    if (!s) return;
    try {
      await controlThread(scope, s.threadId, {
        action: paused ? 'pause' : 'resume',
        ...(s.revision !== undefined ? { revision: s.revision } : {}),
      });
      setDialog(null);
      toast.push({ tone: 'success', text: paused ? '记录已暂停' : '已恢复记录', autoDismiss: true });
      await reload({ silent: true });
    } catch (err) {
      notifyError(err);
    }
  });

  const eraseHistory = guardWrite(async (sessionId2: string): Promise<void> => {
    const s = sessionById.get(sessionId2);
    if (!s) return;
    try {
      await controlThread(scope, s.threadId, {
        action: 'delete', disableDerived,
        ...(s.revision !== undefined ? { revision: s.revision } : {}),
      });
      setDialog(null);
      toast.push({ tone: 'success', text: '历史已删除', autoDismiss: true });
      await reload({ silent: true });
    } catch (err) {
      notifyError(err);
    }
  });

  const unlinkFragment = guardWrite(async (sessionId2: string, other: boolean): Promise<void> => {
    const s = sessionById.get(sessionId2);
    if (!s) { setDialog(null); return; }
    try {
      await controlThread(scope, s.threadId, {
        action: 'unlink', event: currentEvent.id,
        ...(s.revision !== undefined ? { revision: s.revision } : {}),
      });
      setDialog(null);
      toast.push({ tone: 'success', text: other ? '旁支片段已解除关联' : '已解除关联', autoDismiss: true });
      await reload({ silent: true });
    } catch (err) {
      notifyError(err);
    }
  });

  const saveDraft = guardWrite(async (memoryId: string | null): Promise<void> => {
    setDraftTried(true);
    const keywords = kwDraft.split(/[,，]/).map((k) => k.trim()).filter(Boolean);
    const next: MemoryDraft = { ...draft, keywords };
    const errors = validateMemoryDraft(next, { submitTried: true });
    if (Object.keys(errors).length > 0) return;
    const row = memoryId ? rows.find((r) => r.id === memoryId) : null;
    try {
      if (row?.source === 'auto') {
        await manageAutoMemory(scope, row.id, {
          action: 'edit',
          title: next.title.trim(),
          anchor: next.anchor.trim(),
          body: next.content,
          keywords,
          associations: next.associations,
          ...(row.version !== null ? { version: row.version } : {}),
        });
      } else if (row?.manualId) {
        await updateMemoryApi(scope, row.manualId, {
          ...next, title: next.title.trim(), anchor: next.anchor.trim(), content: next.content,
        });
      } else {
        await createMemoryApi(scope, {
          ...next, title: next.title.trim(), anchor: next.anchor.trim(), content: next.content,
        });
        resetFilters();
      }
      setDialog(null);
      toast.push({ tone: 'success', text: '记忆已保存', autoDismiss: true });
      await reload({ silent: true });
    } catch (err) {
      notifyError(err);
    }
  });

  const deleteRow = guardWrite(async (id: string): Promise<void> => {
    const row = rows.find((r) => r.id === id);
    if (!row) return;
    try {
      if (row.source === 'auto') {
        await manageAutoMemory(scope, row.id, {
          action: 'delete',
          ...(row.version !== null ? { version: row.version } : {}),
        });
      } else if (row.manualId) {
        await deleteMemoryApi(scope, row.manualId);
      }
      setDialog(null);
      if (detailId === id) setDetailId(null);
      toast.push({ tone: 'success', text: row.source === 'auto' ? '已删除' : '已移入回收站', autoDismiss: true });
      await reload({ silent: true });
    } catch (err) {
      notifyError(err);
    }
  });

  const copyBody = (text: string): void => {
    void copyText(text)
      .then(() => toast.push({ tone: 'success', text: '已复制', autoDismiss: true }))
      .catch(() => toast.push({ tone: 'danger', text: '复制失败，请手动选择文本复制', autoDismiss: false }));
  };

  /* ════════════════ 渲染：记忆列表 ════════════════ */

  const renderRowCells = (row: Mem2Row, asCard: boolean): JSX.Element => {
    const session = row.threadId ? sessionById.get(row.threadId) ?? null : null;
    const wikiCell = row.unresolved > 0
      ? <button type="button" className="mem2-cellbtn mem2-cellbtn--warn" onClick={() => openDetail(row.id, true)}><Icon name="warn" />待处理</button>
      : row.wiki.length > 0
        ? <button type="button" className="mem2-cellbtn" onClick={() => openDetail(row.id, true)}><Icon name="link" />{row.wiki.length} 篇</button>
        : canWrite
          ? <button type="button" className="mem2-cellbtn" onClick={() => openDetail(row.id, true)}>+ 关联</button>
          : <span className="mem2-time">—</span>;

    const sourceCell = row.source === 'auto' && session
      ? (
        <button type="button" className="mem2-source mem2-source--auto" onClick={() => jumpToSession(session.threadId)}>
          <Icon name="spark" />自动整理
        </button>
      )
      : <span className="mem2-source mem2-source--manual"><Icon name="edit" />手动创建</span>;

    if (asCard) {
      return (
        <article className="mem2-mcard" key={row.id}>
          <div className="mem2-mcard__top">
            <Mem2HeatDot heat={row.heat} />
            <button type="button" className="mem2-title-btn" onClick={() => openDetail(row.id)}>{row.title}</button>
            <button type="button" className="mem2-iconbtn" aria-label="管理记忆" onClick={() => openDetail(row.id)}><Icon name="ellipsis" /></button>
          </div>
          <p className="mem2-mcard__summary">{row.body}</p>
          <div className="mem2-mcard__meta">
            <button type="button" className="mem2-anchor-btn" onClick={() => { setAnchor(row.anchor); setPage(1); }}>{row.anchor}</button>
            {sourceCell}
            <Mem2StateTag row={row} />
            {wikiCell}
            <span className="mem2-time">{mem2RelTime(row.updatedAt, now)}</span>
          </div>
        </article>
      );
    }

    return (
      <tr key={row.id}>
        <td>
          <div className="mem2-title-row">
            <Mem2HeatDot heat={row.heat} />
            <button type="button" className="mem2-title-btn" onClick={() => openDetail(row.id)}>{row.title}</button>
          </div>
          <div className="mem2-summary" title={row.body}>{row.body}</div>
        </td>
        <td>
          <button
            type="button"
            className="mem2-anchor-btn"
            title={`按锚点「${row.anchor}」过滤`}
            onClick={() => { setAnchor(anchor === row.anchor ? '' : row.anchor); setPage(1); }}
          >{row.anchor}</button>
        </td>
        <td>{sourceCell}</td>
        <td><Mem2StateTag row={row} /></td>
        <td>{wikiCell}</td>
        <td><span className="mem2-time">{mem2RelTime(row.updatedAt, now)}</span></td>
        <td>
          <button type="button" className="mem2-iconbtn" aria-label="管理记忆" onClick={() => openDetail(row.id)}>
            <Icon name="ellipsis" />
          </button>
        </td>
      </tr>
    );
  };

  const renderListRegion = (): JSX.Element => {
    if (status === 'loading') return <Mem2Skeleton />;
    /* 加载失败由页头 `notices` 统一呈现（只留一处，避免同屏两块一样的「重试加载」） */
    if (status === 'error') return <></>;
    if (visible.length === 0) {
      return (
        <Mem2Empty
          icon="search"
          title="没有符合条件的记忆"
          desc={hasFilter ? '当前来源、锚点、冷热、状态或检索词下没有命中结果。' : '当前库还没有记忆。'}
        >
          <button type="button" className="gov-btn" onClick={resetFilters}>清空筛选</button>
          <button type="button" className="gov-btn gov-btn--primary" disabled={!canWrite || busy || busy} title={readOnlyHint} onClick={() => openEdit(null)}>+ 新建记忆</button>
        </Mem2Empty>
      );
    }
    return (
      <>
        <div className="mem2-table-wrap">
          <table className="mem2-tbl" aria-label="记忆列表">
            <thead>
              <tr>
                <th>记忆标题 / 摘要</th>
                <th>记忆锚点</th>
                <th>来源</th>
                <th>状态与有效期</th>
                <th>关联 Wiki</th>
                <th>
                  <button type="button" className="mem2-sortbtn" onClick={() => { setSortDesc((v) => !v); setPage(1); }}>
                    最近变动
                    <Icon name={sortDesc ? 'sort-desc' : 'sort-asc'} />
                  </button>
                </th>
                <th>操作</th>
              </tr>
            </thead>
            <tbody>{pageRows.map((r) => renderRowCells(r, false))}</tbody>
          </table>
        </div>
        <div className="mem2-mcards">{pageRows.map((r) => renderRowCells(r, true))}</div>
        <div className="mem2-pager">
          <span>共 {visible.length} 条</span>
          <select
            className="gov-select"
            aria-label="每页条数"
            value={pageSize}
            onChange={(e) => { setPageSize(Number(e.target.value)); setPage(1); }}
          >
            {PAGE_SIZES.map((n) => <option key={n} value={n}>{n} 条 / 页</option>)}
          </select>
          <span className="mem2-pager__sp" />
          <div className="ki-ds-pager" role="navigation" aria-label="记忆分页">
            <button type="button" className="gov-btn gov-btn--sm" disabled={safePage <= 1} aria-label="上一页" onClick={() => setPage(safePage - 1)}>‹</button>
            {pageNumbers(safePage, totalPages).map((p, i) => (p === '…'
              ? <span key={`gap-${i}`} className="ki-ds-pager__gap">…</span>
              : (
                <button
                  key={p}
                  type="button"
                  className="ki-ds-pager__page"
                  aria-current={p === safePage ? 'page' : undefined}
                  onClick={() => setPage(p)}
                >{p}</button>
              )))}
            <button type="button" className="gov-btn gov-btn--sm" disabled={safePage >= totalPages} aria-label="下一页" onClick={() => setPage(safePage + 1)}>›</button>
          </div>
        </div>
      </>
    );
  };

  const listPane = (
    <div className="mem2-pane" role="tabpanel" aria-label="记忆列表" hidden={tab !== 'list'}>
      <section className="mem2-stats" aria-label="记忆统计">
        {MEM2_QUICK_FILTERS.map((label, i) => {
          const q = i as Mem2Quick;
          const icons = ['layers', 'circle-help', 'clock', 'link'];
          const tones = ['primary', 'purple', 'warn', 'info'];
          return (
            <button
              key={label}
              type="button"
              className="mem2-stat"
              aria-pressed={quick === q}
              onClick={() => { setQuick(quick === q ? 0 : q); setPage(1); }}
            >
              <span className={`mem2-stat__tile mem2-stat__tile--${tones[i]}`}><Icon name={icons[i]!} /></span>
              <span className="mem2-stat__body">
                <span className="mem2-stat__label">{label}</span>
                <span className="mem2-stat__num">{mem2QuickCount(rows, q)}</span>
              </span>
              <span className="mem2-stat__chev" aria-hidden="true"><Icon name="chevron-right" /></span>
            </button>
          );
        })}
      </section>

      <section className="mem2-panel">
        <div className="mem2-control">
          <div className="mem2-seg" role="group" aria-label="记忆来源">
            {MEM2_ORIGINS.map((label, i) => (
              <button
                key={label}
                type="button"
                aria-pressed={origin === i}
                onClick={() => { setOrigin(i as Mem2Origin); setPage(1); }}
              >
                {label}
                <span className="mem2-seg__count">{originCount(i as Mem2Origin)}</span>
              </button>
            ))}
          </div>
          <span className="mem2-control__sp" />
          <button type="button" className="mem2-linkbtn" onClick={() => setDialog({ kind: 'activity' })}>
            <Icon name="history" />新增与变更记录
          </button>
          <button type="button" className="mem2-linkbtn" onClick={() => { void reload(); }}>
            <Icon name="refresh" />刷新
          </button>
        </div>

        <div className="mem2-control" role="search" aria-label="记忆筛选与检索">
          <div className="mem2-search">
            <Icon name="search" />
            <input
              className="gov-input"
              type="search"
              placeholder="搜索标题、正文、关键词或会话"
              aria-label="搜索记忆"
              value={term}
              onChange={(e) => { setTerm(e.target.value); setPage(1); }}
            />
          </div>
          <select className="gov-select" aria-label="按锚点过滤" value={anchor} onChange={(e) => { setAnchor(e.target.value); setPage(1); }}>
            <option value="">全部锚点</option>
            {anchors.map((a) => <option key={a} value={a}>{a}</option>)}
          </select>
          <Mem2HeatSelect value={heat} onChange={(next) => { setHeat(next); setPage(1); }} />
          <select className="gov-select" aria-label="按状态过滤" value={life} onChange={(e) => { setLife(e.target.value); setPage(1); }}>
            <option value="">全部状态</option>
            {MEM2_STATE_FILTERS.map((s) => <option key={s.key} value={s.key}>{s.label}</option>)}
          </select>
          <button type="button" className="mem2-linkbtn" onClick={resetFilters}>重置</button>
          <span className="mem2-count">共 {visible.length} 条</span>
        </div>

        {quick !== 0 ? (
          <div className="mem2-activefilter">
            <Mem2Tag>
              {MEM2_QUICK_FILTERS[quick]}{quick === 2 ? ' · 48 小时内' : ''}
              <button type="button" className="mem2-iconbtn" aria-label="清除该筛选" onClick={() => { setQuick(0); setPage(1); }}>
                <Icon name="x" />
              </button>
            </Mem2Tag>
          </div>
        ) : null}

        {renderListRegion()}
      </section>
    </div>
  );

  /* ════════════════ 渲染：会话记录 ════════════════ */

  const retryNode = guardWrite(async (n: ReturnType<typeof buildMem2Timeline>[number]) => {
    if (!currentSession || !n.reason) return;
    const warning =
      n.reason === 'lookup'
        ? '只复查命中数，不会重新投递。'
        : '将调用模型并消耗额度，结果可能更新场景或写入记忆。';
    if (!window.confirm('确认重试？' + warning)) return;
    try {
      const { status } = await retrySessionFailure(scope, currentSession.threadId, n.time, n.seq, n.reason);
      const messages: Record<string, string> = {
        done: '重试已完成',
        busy: '会话正在处理，请稍后重试',
        stale: '记录已过期、已处理或会话已变化',
        failed: '重试失败，请查看最新记录',
      };
      toast.push({
        tone: status === 'done' ? 'success' : 'warn',
        text: messages[status] ?? '重试未完成',
        autoDismiss: true,
      });
      await reload({ silent: true });
    } catch (err) {
      notifyError(err);
    }
  });
  const renderTimelineNode = (n: ReturnType<typeof buildMem2Timeline>[number], key: number): JSX.Element => {
    const icons = { search: 'search', scene: 'spark', organize: 'brain', returned: 'check',
      compact: 'layers', skipped: 'chat', failure: 'warn', select: 'spark' } as const;
    const icon = icons[n.kind];
    const tones: Record<string, string> = { search: ' mem2-node--info', scene: ' mem2-node--purple', skipped: ' mem2-node--muted' };
    const tone = n.failed ? ' mem2-node--error' : tones[n.kind] ?? '';
    const retryLabels: Record<string, string> = { lookup: '重新检索', organize: '重试此批次', select: '重新筛选' };
    return (
      <section
        className="mem2-track"
        tabIndex={-1}
        id={n.offerRequest ? 'mem2-offer-' + n.offerRequest : undefined}
        key={`${n.kind}-${n.time}-${key}`}
      >
        <div className={`mem2-node${tone}`}>
          <Icon name={n.failed ? 'warn' : icon} />
        </div>
        <h3 className="mem2-track__head">
          {n.title}
          {n.tag ? <Mem2Tag tone={n.failed ? 'danger' : 'muted'}>{n.tag}</Mem2Tag> : null}
          <time className="mem2-track__time">
            {mem2Clock(n.time, true)}
          </time>
        </h3>
        {n.text ? <p className="mem2-track__text">{n.text}</p> : null}

        {n.failed &&
          canWrite &&
          !currentSession?.paused &&
          n.reason &&
          (n.kind === 'organize'
            ? n.retry && n.retry.status !== 'processed' && n.retry.status !== 'historical'
            : n.reason === 'lookup' ||
              (n.kind !== 'failure' &&
                !currentSession?.ended &&
                n.seq === Math.max(0, ...(currentSession?.history ?? []).map((h) => h.seq)))) && (
            <button type="button" disabled={busy} className="mem2-linkbtn" onClick={() => void retryNode(n)}>
              {retryLabels[n.reason] ?? '重新判断'}
            </button>
          )}
        {!n.failed && n.reason !== 'manual-lookup' && (n.kind === 'search' || n.kind === 'returned') ? (
          <details className="mem2-disclosure">
            <summary>
              <span className="mem2-counts">
                {n.kind === 'search' && (
                  <>
                    命中 {n.hits} · 跳过 {n.skipped} ·{' '}
                  </>
                )}
                <b>提供 {n.returned} 条</b>
                {n.returned > 0 && <> · 已确认 {n.items.filter((it) => it.confirmed).length} · 查看快照</>}
              </span>
              <Icon name="chevron-down" />
            </summary>
            <div>
              {n.items.map((it) => (
                <div className="mem2-piece" key={it.key}>
                  <div className="mem2-piece__row">
                    <Mem2Tag tone={it.confirmed ? undefined : 'muted'}>
                      {it.confirmed ? '已确认返回' : '未收到回执'}
                    </Mem2Tag>
                    <span className="mem2-piece__title">{it.title}</span>
                  </div>
                  <p className="mem2-quote">{it.text}</p>
                </div>
              ))}
              {n.skips.map((s, i) => (
                <div className="mem2-piece" key={`${s.title}-${i}`}>
                  <div className="mem2-piece__row">
                    <Mem2Tag tone="muted">
                      {s.why === 'duplicate' ? '重复' : s.why === 'budget' ? '超预算' : '不参与召回'}
                    </Mem2Tag>
                    <span className="mem2-piece__title">{s.title}</span>
                    <span className="mem2-piece__note">{s.detail}</span>
                    {s.previousRequest && (
                      <button
                        type="button"
                        className="mem2-linkbtn"
                        onClick={() => locatePrevious(s.previousRequest!)}
                      >
                        定位上次返回
                      </button>
                    )}
                  </div>
                </div>
              ))}
              {n.items.length === 0 && n.skips.length === 0 ? (
                <div className="mem2-piece">
                  <span className="mem2-piece__note">本轮没有命中任何片段。</span>
                </div>
              ) : null}
            </div>
          </details>
        ) : null}

        {n.kind === 'scene' && n.evidence ? (
          <details className="mem2-disclosure">
            <summary>
              查看判断依据
              <Icon name="chevron-down" />
            </summary>
            <div className="mem2-disclosure__body">
              <div className="mem2-evidence">{n.evidence}</div>
            </div>
          </details>
        ) : null}

        {!n.failed && n.kind === 'organize' ? (
          <div className="mem2-box">
            {n.organized.length === 0 ? (
              <div className="mem2-organize-row">
                <span className="mem2-piece__note">没有可查看的记忆。</span>
              </div>
            ) : (
              n.organized.map((row) => (
                <div className="mem2-organize-row" key={row.id}>
                  <Mem2StateTag row={row} />
                  <span className="mem2-piece__title">{row.title}</span>
                  <span className="mem2-piece__note">{mem2ExpiryLabel(row)}</span>
                  <button type="button" className="mem2-linkbtn" onClick={() => openDetail(row.id)}>
                    查看记忆
                    <Icon name="arrow" />
                  </button>
                </div>
              ))
            )}
          </div>
        ) : null}
      </section>
    );
  };

  const renderSessionDetail = (s: Mem2Session): JSX.Element => {
    if (s.removed) {
      return <Mem2Empty icon="chat" title="暂无会话记录" desc="该会话的历史已删除。" />;
    }
    const ev = eventOf(s.eventId);

    return (
      <>
        <div className="mem2-sessions__title">
          <h1>{s.name}</h1>
          <Mem2SessionStatusTag s={s} />
          <span className="mem2-title-actions">
            {s.ended ? null : (
              s.paused ? (
                <button type="button" className="gov-btn gov-btn--sm" disabled={!canWrite || busy || busy} title={readOnlyHint} onClick={() => togglePause(s.threadId, false)}>
                  <Icon name="play" />恢复记录
                </button>
              ) : (
                <button type="button" className="gov-btn gov-btn--sm" disabled={!canWrite || busy || busy} title={readOnlyHint} onClick={() => setDialog({ kind: 'pause', sessionId: s.threadId })}>
                  <Icon name="pause" />暂停记录
                </button>
              )
            )}
            <button type="button" className="gov-btn gov-btn--sm" aria-label="会话管理" disabled={!canWrite || busy || busy} title={readOnlyHint} onClick={() => setDialog({ kind: 'manage', sessionId: s.threadId })}>
              <Icon name="ellipsis" />
            </button>
          </span>
        </div>

        <div className="mem2-meta">
          <button type="button" className="mem2-meta__btn" onClick={() => setDialog({ kind: 'manage', sessionId: s.threadId })}>
            <Icon name="fingerprint" />{s.threadId.slice(0, 8)}…
          </button>
          <span aria-hidden="true">·</span>
          <span className="mem2-meta__item">{mem2DayLabel(s.updatedAt, now)} {mem2Clock(s.updatedAt)} 更新</span>
        </div>

        {s.paused ? <p className="mem2-alert">已暂停记录，临时输入已清除。</p> : null}

        <section className="mem2-scene">
          <Mem2SceneArt />
          <h3 className="mem2-scene__head">
            <Icon name="spark" />当前场景
            <Mem2Tag>{s.scene?.stage ?? '待确认'}</Mem2Tag>
            <button type="button" className="mem2-linkbtn" disabled={!canWrite || busy || busy} title={readOnlyHint} onClick={() => openCorrect(s)}>
              <Icon name="edit" />更正
            </button>
          </h3>
          <p className="mem2-scene__text">{s.scene?.goal ?? '尚未判定当前场景。'}</p>
          <div className="mem2-scene__tags">
            {(s.scene?.anchors ?? []).map((a) => (
              <Mem2Tag key={a}><Icon name="hash" />{a}</Mem2Tag>
            ))}
            {ev ? (
              <button type="button" className="mem2-cellbtn" onClick={() => jumpToEvent(ev.id)}>
                <Icon name="link" />{mem2EventLabel(ev)}
              </button>
            ) : (
              <button type="button" className="mem2-cellbtn" disabled={!canWrite || busy || busy} title={readOnlyHint} onClick={() => openCorrect(s)}>
                + 关联事件
              </button>
            )}
            {ev ? <span className="mem2-scene__note">{s.autoLinked ? '自动关联' : '手动关联'}</span> : null}
          </div>
        </section>

        {canWrite && !s.paused && <InputDebugPanel key={scope+'-'+s.threadId} scope={scope} threadId={s.threadId}/>}
        <div className="mem2-line mem2-timeline-tools">
          <h2>会话时间线</h2>
          <span className="mem2-piece__note">共 {typed.length} 条 · 失败 {failures.length} 条</span>
          <select className="gov-select" aria-label="查看方式" value={byTurn?'turn':'time'} onChange={e=>setByTurn(e.target.value==='turn')}>
            <option value="turn">按对话轮次</option><option value="time">按操作时间</option>
          </select>
          <select className="gov-select" aria-label="时间范围" value={range}
            onChange={e => setRange(e.target.value as TimelineRange)}>
            <option value="today">今天</option><option value="yesterday">昨天</option>
            <option value="3">近 3 天</option><option value="7">近 7 天</option>
            <option value="all">全部留存记录</option><option value="custom">自定义日期</option>
          </select>
          <select className="gov-select" aria-label="时间线筛选" value={timelineFilter}
            onChange={e => setTimelineFilter(e.target.value as Mem2TimelineFilter)}>
            {MEM2_TIMELINE_FILTERS.map(f => <option key={f.key} value={f.key}>{f.label}</option>)}
          </select>
          <button type="button" className="mem2-fail-filter" aria-pressed={failedOnly}
            onClick={() => setFailedOnly(v => !v)}>仅看失败</button>
          {range === 'custom' && <div className="mem2-dates">
            <input type="date" aria-label="开始日期" value={from} onChange={e=>setFrom(e.target.value)}/>
            至 <input type="date" aria-label="结束日期" value={to} onChange={e=>setTo(e.target.value)}/>
          </div>}
        </div>
        {range === 'custom' && from && to && from > to ? (
          <div className="mem2-empty">开始日期不能晚于结束日期。</div>
        ) : shownTimeline.length === 0 ? (
          <div className="mem2-empty">
            {range === 'today' && !dated.length ? '今天暂无记录。' : failedOnly ? '当前范围内没有失败记录。' : '当前筛选下没有记录。'}
            {!!timeline.length && <button type="button" className="mem2-linkbtn" onClick={()=>{
              setRange('all'); setFailedOnly(false); setTimelineFilter('all');
            }}>查看全部留存记录</button>}
          </div>
        ) : grouped.map(({key,first:n,entries},i)=>{
          const input=s.history.find(h=>h.seq===n.seq&&h.kind==='UserPromptSubmit');
          const sc=s.history.find(h=>h.seq===n.seq&&h.kind==='scene')?.scene;
          return <Fragment key={s.threadId+key+n.time}>
            {(i===0 || localDate(grouped[i-1]!.first.time)!==localDate(n.time)) &&
              <div className="mem2-time-day">{mem2DayLabel(n.time,now)} · {localDate(n.time)}</div>}
            <div className={byTurn?'mem2-turn':''}>
              {byTurn && key.startsWith('turn-') && <header className="mem2-turn-head">
                <strong>第 {n.seq} 轮</strong>
                <span>{input?.summary ?? (input?.reason==='filtered'?'简短确认':'未记录输入摘要')}</span>
                {input && <time>{localDate(input.time)} {mem2Clock(input.time)}</time>}
                {sc?.goal && <p>场景目标 · {sc.goal}</p>}
              </header>}
              {entries.map(({node,repeats},index)=><Fragment key={index}>
                {renderTimelineNode(node,index)}
                {repeats.length>0&&<details className="mem2-disclosure"><summary>连续失败 {repeats.length+1} 次 · 查看此前记录</summary>
                  {repeats.map((r,k)=>renderTimelineNode(r,k))}
                </details>}
              </Fragment>)}
            </div>
          </Fragment>
        })}
        <div className="mem2-piece__note">按本地日期显示，仅包含仍在保留期内的记录。回执仅确认客户端返回，不代表模型采用。</div>
      </>
    );
  };

  const renderAutoPane = (): JSX.Element => (
    <div className="mem2-list">
      {autoRows.length === 0 ? (
        <Mem2Empty icon="spark" title="暂无自动记忆" desc="会话结束或压缩成功后，自动整理的记忆会出现在这里。" />
      ) : autoRows.map((row) => (
        <article className="mem2-item" key={row.id}>
          <div className="mem2-item__head">
            <h3>{row.title}</h3>
            <Mem2StateTag row={row} />
            <span className="mem2-item__seg">{mem2ExpiryLabel(row)}</span>
          </div>
          <p className="mem2-item__text">{row.body}</p>
          {row.condition ? <span className="mem2-piece__note">生效条件 · {row.condition}</span> : null}
          <div className="mem2-item__foot">
            <button type="button" className="mem2-cellbtn" onClick={() => openDetail(row.id)}>
              查看记忆<Icon name="arrow" />
            </button>
            <button
              type="button"
              className="mem2-linkbtn"
              disabled={!canWrite || busy || row.state !== 'active'}
              title={readOnlyHint ?? (row.state !== 'active' ? '仅生效中的记忆可延长' : undefined)}
              onClick={() => { void autoAction(row, { action: 'extend', days: 7 }, '已延长 7 天'); }}
            >延长 7 天</button>
            <button
              type="button"
              className="mem2-linkbtn mem2-linkbtn--danger"
              disabled={!canWrite || busy || row.state === 'disabled'}
              title={readOnlyHint}
              onClick={() => { void autoAction(row, { action: 'disable' }, '已停用'); }}
            >停用</button>
          </div>
        </article>
      ))}
    </div>
  );

  const renderEventDetail = (): JSX.Element => (
    <>
      <div className="mem2-sessions__title"><h1>{mem2EventLabel(currentEvent)}</h1></div>
      <p className="mem2-track__text">仅展示当前事件关联的片段。其他轮次和会话中的操作授权不会被带入。</p>
      <h2 className="mem2-line" style={{ marginTop: 18 }}>关联片段 · {fragments.length}</h2>
      {fragments.length === 0 ? (
        <Mem2Empty icon="link" title="暂无关联片段" desc="当前事件还没有关联任何会话片段。" />
      ) : (
        <div className="mem2-list">
          {fragments.map((f, i) => (
            <article className="mem2-item" key={`${f.sessionId}-${f.seg}-${i}`}>
              <div className="mem2-item__head">
                <h3>{f.sessionName}</h3>
                <Mem2Tag tone={f.auto ? undefined : 'muted'}>{f.auto && !f.other ? '自动关联' : '手动关联'}</Mem2Tag>
                <span className="mem2-item__seg">{f.seg}</span>
              </div>
              <p className="mem2-item__text">{f.text}</p>
              <div className="mem2-item__foot">
                <button type="button" className="mem2-cellbtn" onClick={() => setDialog({ kind: 'fragment', eventId: currentEvent.id, index: i })}>
                  查看片段<Icon name="arrow" />
                </button>
                <button
                  type="button"
                  className="mem2-linkbtn mem2-linkbtn--danger"
                  disabled={!canWrite || busy || busy}
                  title={readOnlyHint}
                  onClick={() => setDialog({ kind: 'unlink', eventId: currentEvent.id, sessionId: f.sessionId, other: f.other })}
                >解绑</button>
              </div>
            </article>
          ))}
        </div>
      )}
    </>
  );

  const sessionsPane = (
    <div className="mem2-pane" role="tabpanel" aria-label="会话记录" hidden={tab !== 'sessions'}>
      <div className="mem2-sessions">
        <aside className="mem2-sessions__aside" aria-label={subTab === 'events' ? '事件列表' : '会话列表'}>
          <div className="mem2-subtabs" role="group" aria-label="会话记录子页签">
            <button type="button" aria-pressed={subTab === 'records'} onClick={() => setSubTab('records')}>会话记录</button>
            <button type="button" aria-pressed={subTab === 'auto'} onClick={() => setSubTab('auto')}>自动记忆</button>
            <button type="button" aria-pressed={subTab === 'events'} onClick={() => setSubTab('events')}>关联事件</button>
          </div>

          {subTab === 'events' ? (
            <>
              <div className="mem2-aside-head"><h2>关联事件</h2></div>
              <div className="mem2-search">
                <Icon name="search" />
                <input
                  className="gov-input"
                  type="search"
                  placeholder="搜索事件名称或编号"
                  aria-label="搜索事件"
                  value={eventQuery}
                  onChange={(e) => setEventQuery(e.target.value)}
                />
              </div>
              <div>
                {filteredEvents.length === 0 ? (
                  <div className="mem2-empty">没有符合条件的事件</div>
                ) : filteredEvents.map((e) => (
                  <button
                    key={e.id}
                    type="button"
                    className="mem2-entry"
                    aria-current={e.id === currentEvent.id}
                    onClick={() => setEventId(e.id)}
                  >
                    <span className="mem2-entry__host"><Icon name="hash" /></span>
                    <span className="mem2-entry__body">
                      <span className="mem2-entry__name">{mem2EventLabel(e)}</span>
                      <span className="mem2-entry__meta">{fragmentsByEvent.get(e.id)?.length ?? 0} 个关联片段</span>
                    </span>
                  </button>
                ))}
              </div>
            </>
          ) : (
            <>
              <div className="mem2-aside-head">
                <h2>全部会话</h2>
              </div>
              <div className="mem2-search">
                <Icon name="search" />
                <input
                  className="gov-input"
                  type="search"
                  placeholder="搜索会话、ID 或事件"
                  aria-label="搜索会话"
                  value={sessionQuery}
                  onChange={(e) => setSessionQuery(e.target.value)}
                />
              </div>
              <div>
                {sessionGroups.length === 0 ? (
                  <div className="mem2-empty">没有符合条件的记录</div>
                ) : sessionGroups.map((g) => (
                  <div key={g.label}>
                    <div className="mem2-group">{g.label}</div>
                    {g.items.map((s) => (
                      <button
                        key={s.threadId}
                        type="button"
                        className="mem2-entry"
                        aria-current={s.threadId === currentSession?.threadId}
                        onClick={() => { setSessionId(s.threadId); setSubTab('records'); }}
                      >
                        <span className="mem2-entry__host"><Icon name="chat" /></span>
                        <span className="mem2-entry__body">
                          <span className="mem2-entry__name">{s.name}</span>
                          <span className="mem2-entry__meta">
                            <Mem2SessionStatusTag s={s} />
                            {s.eventId ? eventShortOf(s.eventId) : '未关联'}
                            <time className="mem2-entry__time">{mem2Clock(s.updatedAt)}</time>
                          </span>
                        </span>
                      </button>
                    ))}
                  </div>
                ))}
              </div>
            </>
          )}
        </aside>

        <div className="mem2-sessions__main">
          {subTab === 'auto'
            ? renderAutoPane()
            : subTab === 'events'
              ? renderEventDetail()
              : currentSession
                ? renderSessionDetail(currentSession)
                : <Mem2Empty icon="chat" title="暂无会话记录" desc="当前知识库还没有会话记录。" />}
        </div>
      </div>
    </div>
  );

  /* ════════════════ 渲染：记忆详情 ════════════════ */

  const renderWikiSection = (row: Mem2Row): JSX.Element => {
    const invalid = row.unresolved > 0;
    const head = row.wiki.length > 0
      ? `${row.wiki.length} 篇${invalid ? ' · 1 篇失效' : ''}`
      : '暂无关联';
    const removeLink = (w: Mem2WikiLink): void => {
      const wiki = row.wiki.filter((x) => !(x.group === w.group && x.relation === w.relation));
      void (async () => {
        try {
          await saveWikiLinks(row, wiki);
          toast.push({ tone: 'success', text: `已解除关联「${w.relation}」；文档本身不受影响`, autoDismiss: true });
          await reload({ silent: true });
        } catch (err) {
          notifyError(err);
        }
      })();
    };
    return (
      <details className="mem2-wiki" open={wikiOpen} onToggle={(e) => setWikiOpen((e.currentTarget as HTMLDetailsElement).open)}>
        <summary>
          <Icon name="book" />
          关联 Wiki
          <span className={`mem2-wiki__head${invalid ? ' mem2-wiki__head--warn' : ''}`}>{head}</span>
          <Icon name="chevron-down" />
        </summary>
        <div className="mem2-wiki__body">
          <div className="mem2-wiki__toolbar">
            <span className="mem2-piece__note" role="status">{row.wiki.length > 0 ? '' : '尚未关联 Wiki'}</span>
            {canWrite ? (
              <button type="button" className="mem2-linkbtn" onClick={() => setDialog({ kind: 'wikiPick', memoryId: row.id })}>
                <Icon name={row.wiki.length > 0 ? 'edit' : 'plus'} />{row.wiki.length > 0 ? '管理关联' : '添加关联'}
              </button>
            ) : null}
          </div>
          {row.wiki.length === 0 ? <div className="mem2-empty">暂无关联</div> : null}
          {row.wiki.map((w) => (w.resolved ? (
            <div className="mem2-wiki__row" key={`${w.group}/${w.relation}`}>
              <button
                type="button"
                className="mem2-wiki__entry"
                aria-haspopup="dialog"
                onClick={() => setDialog({ kind: 'wiki', scope: w.scope ?? scope, group: w.group, relation: w.relation })}
              >
                <Icon name="file" />{w.relation}
                <Icon name="chevron-right" />
              </button>
              {canWrite ? (
                <button
                  type="button"
                  className="mem2-linkbtn mem2-wiki__remove"
                  title="解除关联（文档本身不受影响）"
                  onClick={() => removeLink(w)}
                >移除</button>
              ) : null}
            </div>
          ) : (
            <div className="mem2-wiki__broken" key={`${w.group}/${w.relation}`} title="目标已失效">
              <Icon name="warn" />
              <span>{w.relation} · 目标已失效</span>
            </div>
          )))}
        </div>
      </details>
    );
  };

  const detailSheet = detailRow ? (
    <Mem2Portal>
      <div className="mem2-sheet-mask" onClick={(e) => { if (e.target === e.currentTarget) setDetailId(null); }}>
        <div ref={sheetRef} className="mem2-sheet" role="dialog" aria-modal="true" aria-label="记忆详情">
          <div className="mem2-sheet__head">
            <span>记忆详情</span>
            <button type="button" className="gov-btn gov-btn--ghost gov-btn--sm" aria-label="关闭" onClick={() => setDetailId(null)}>
              <Icon name="x" />
            </button>
          </div>
          <div className="mem2-sheet__body">
            <div className="mem2-hero">
              <Mem2Motif />
              <div className="mem2-hero__badges">
                <Mem2Tag tone={detailRow.state === 'review' ? 'warn' : detailRow.state === 'permanent' ? 'info' : detailRow.state === 'active' ? undefined : 'muted'}>
                  {mem2StateLabel(detailRow.state)}
                </Mem2Tag>
                <Mem2HeatBadge heat={detailRow.heat} />
              </div>
              <h2>{detailRow.title}</h2>
              <div className="mem2-hero__meta">
                <span><Icon name={detailRow.source === 'auto' ? 'spark' : 'edit'} />{detailRow.source === 'auto' ? '自动整理' : '手动创建'}</span>
                <span className={mem2ExpiringSoon(detailRow) ? 'mem2-wiki__head--warn' : undefined}>
                  <Icon name="clock" />{mem2ExpiryLabel(detailRow)}
                </span>
              </div>
            </div>

            {detailRow.state === 'review' ? <p className="mem2-alert">这项提议尚未确认，当前不会召回。</p> : null}

            <section className="mem2-section">
              <h3>
                <Icon name="file" />记忆正文
                <button type="button" className="mem2-linkbtn" onClick={() => copyBody(detailRow.body)}>
                  <Icon name="copy" />复制
                </button>
              </h3>
              <p className="mem2-prose">{detailRow.body}</p>
            </section>

            <section className="mem2-section">
              <dl className="mem2-attr">
                <dt><Icon name="hash" />记忆锚点</dt>
                <dd><Mem2Tag>{detailRow.anchor}</Mem2Tag></dd>
                <dt><Icon name="search" />关键词</dt>
                <dd>
                  {detailRow.keywords.length > 0
                    ? detailRow.keywords.map((k) => <Mem2Tag tone="muted" key={k}>{k}</Mem2Tag>)
                    : <span className="mem2-piece__note">无</span>}
                </dd>
                <dt><Icon name="database" />知识库</dt>
                <dd>{scope}</dd>
                {renderWikiSection(detailRow)}
                <dt><Icon name="history" />最近变动</dt>
                <dd>{mem2RelTime(detailRow.updatedAt, now)} · {detailRow.changed ? '编辑' : '新建'}</dd>
                {detailRow.condition ? (
                  <>
                    <dt><Icon name="sliders" />生效条件</dt>
                    <dd>{detailRow.condition}</dd>
                  </>
                ) : null}
              </dl>
            </section>

            {detailRow.source === 'auto' && detailSession ? (
              <section className="mem2-evidence-panel">
                <h3><Icon name="spark" />自动整理依据</h3>
                <p>{detailSession.prompt}</p>
                <a
                  className="mem2-evidence-link"
                  href={mem2Href({ tab: 'sessions', sub: 'records', session: detailSession.threadId })}
                  target="_blank"
                  rel="noopener noreferrer"
                  title="在新标签页打开该会话"
                >
                  <span className="mem2-evidence-kind">会话</span>
                  <Icon name="chat" />{detailSession.name}
                  <Icon name="chevron-right" />
                </a>
                {detailRow.eventId ? (
                  <a
                    className="mem2-evidence-link"
                    href={mem2Href({ tab: 'sessions', sub: 'events', event: detailRow.eventId })}
                    target="_blank"
                    rel="noopener noreferrer"
                    title="在新标签页打开该事件"
                  >
                    <span className="mem2-evidence-kind">事件</span>
                    <Icon name="link" />{eventLabelOf(detailRow.eventId)}
                    <Icon name="chevron-right" />
                  </a>
                ) : null}
              </section>
            ) : null}

            <details className="mem2-disclosure">
              <summary>查看 Markdown / JSON<Icon name="chevron-down" /></summary>
              <div className="mem2-disclosure__body">
                <p className="mem2-disclosure__label">落盘 Markdown（与记忆包一致）</p>
                <pre className="mem2-code">{buildMemoryMarkdown({
                  title: detailRow.title,
                  anchor: detailRow.anchor,
                  content: detailRow.body,
                  keywords: detailRow.keywords,
                })}</pre>
                {detailRow.manualId ? (
                  <>
                    <p className="mem2-disclosure__label">同名 .json</p>
                    <pre className="mem2-code">{buildMemoryJson({
                      id: detailRow.manualId,
                      title: detailRow.title,
                      anchor: detailRow.anchor,
                      keywords: detailRow.keywords,
                      associations: detailRow.wiki.map((w) => ({
                        type: 'wiki' as const,
                        target: { ...(w.scope ? { scope: w.scope } : {}), group: w.group, relation: w.relation },
                      })),
                    })}</pre>
                  </>
                ) : (
                  <p className="mem2-disclosure__label">自动记忆由会话记忆存储，不落记忆包 .json。</p>
                )}
              </div>
            </details>
          </div>

          <div className="mem2-sheet__foot">
            <button
              type="button"
              className="gov-btn gov-btn--danger-ghost mem2-foot-danger"
              disabled={!canWrite || busy || busy}
              title={readOnlyHint}
              onClick={() => setDialog({ kind: 'delete', memoryId: detailRow.id })}
            ><Icon name="trash" />删除</button>
            {detailRow.state === 'active' || detailRow.state === 'review' ? (
              <button
                type="button"
                className="gov-btn"
                disabled={!canWrite || busy || busy}
                title={readOnlyHint}
                onClick={() => { void autoAction(detailRow, { action: 'disable' }, '已停用'); }}
              >停用</button>
            ) : null}
            <button
              type="button"
              className={`gov-btn${detailRow.state === 'permanent' ? ' gov-btn--primary' : ''}`}
              disabled={!canWrite || busy || busy}
              title={readOnlyHint}
              onClick={() => openEdit(detailRow)}
            ><Icon name="edit" />编辑</button>
            {detailRow.state === 'active' && detailRow.daysLeft !== null ? (
              <>
                <button
                  type="button"
                  className="gov-btn"
                  disabled={!canWrite || busy || busy}
                  title={readOnlyHint}
                  onClick={() => { void autoAction(detailRow, { action: 'extend', days: 7 }, '已延长 7 天'); }}
                >延长 7 天</button>
                <button
                  type="button"
                  className="gov-btn gov-btn--primary"
                  disabled={!canWrite || busy || busy}
                  title={readOnlyHint}
                  onClick={() => { void autoAction(detailRow, { action: 'adopt' }, '已转为永久'); }}
                >转为永久</button>
              </>
            ) : null}
            {detailRow.state === 'review' || detailRow.state === 'disabled' || detailRow.state === 'expired' ? (
              <button
                type="button"
                className="gov-btn gov-btn--primary"
                disabled={!canWrite || busy || busy}
                title={readOnlyHint}
                onClick={() => { void autoAction(detailRow, { action: 'approve' }, '已生效 7 天'); }}
              >{detailRow.state === 'review' ? '确认并生效 7 天' : '重新生效 7 天'}</button>
            ) : null}
          </div>
        </div>
      </div>
    </Mem2Portal>
  ) : null;

  /* ════════════════ 渲染：弹窗 ════════════════ */

  const draftErrors = validateMemoryDraft({ ...draft, keywords: kwDraft.split(/[,，]/).map((k) => k.trim()).filter(Boolean) }, { submitTried: draftTried });

  const modalShell = (title: string, body: ReactNode, foot: ReactNode, wide = false): JSX.Element => (
    <Mem2Portal>
      <div className="gov-modal-mask" onClick={(e) => { if (e.target === e.currentTarget) setDialog(null); }}>
        <div ref={modalRef} className={`gov-modal${wide ? ' mem2-modal-wide' : ''}`} role="dialog" aria-modal="true" aria-label={title}>
          <div className="gov-modal__head">
            <span>{title}</span>
            <button type="button" className="gov-btn gov-btn--ghost gov-btn--sm" aria-label="关闭" onClick={() => setDialog(null)}>
              <Icon name="x" />
            </button>
          </div>
          <div className="gov-modal__body">{body}</div>
          <div className="gov-modal__foot">{foot}</div>
        </div>
      </div>
    </Mem2Portal>
  );

  const renderDialog = (): JSX.Element | null => {
    if (!dialog) return null;
    if (dialog.kind === 'pause') {
      const s = sessionById.get(dialog.sessionId);
      if (!s) return null;
      return modalShell(
        '暂停记录',
        <p className="mem2-modal-note">暂停本会话的新内容上传和整理。此前已发送的内容无法撤回。</p>,
        <>
          <button type="button" className="gov-btn" onClick={() => setDialog(null)}>取消</button>
          <button type="button" className="gov-btn gov-btn--primary" onClick={() => togglePause(s.threadId, true)}>暂停记录</button>
        </>,
      );
    }
    if (dialog.kind === 'manage') {
      const s = sessionById.get(dialog.sessionId);
      if (!s) return null;
      return modalShell(
        '会话信息',
        <>
          <h3 style={{ margin: 0 }}>{s.name}</h3>
          <div className="mem2-modal-box">
            <strong>Session ID</strong>
            <p>{s.threadId}</p>
            <strong>工作空间</strong>
            <p>{s.workspace}</p>
          </div>
          <p className="mem2-modal-note">已返回表示 Hook 已向宿主返回内容，无法确认模型是否采用。</p>
        </>,
        <>
          {s.removed ? null : (
            <button type="button" className="gov-btn gov-btn--danger-ghost" onClick={() => setDialog({ kind: 'deleteHistory', sessionId: s.threadId })}>删除历史</button>
          )}
          <button type="button" className="gov-btn gov-btn--primary" onClick={() => setDialog(null)}>关闭</button>
        </>,
      );
    }
    if (dialog.kind === 'deleteHistory') {
      const s = sessionById.get(dialog.sessionId);
      if (!s) return null;
      return modalShell(
        '删除会话历史',
        <>
          <p className="mem2-modal-note">将清除时间线和关联片段，已返回的上下文无法撤回。</p>
          <label className="mem2-check">
            <input type="checkbox" checked={disableDerived} onChange={(e) => setDisableDerived(e.target.checked)} />
            同时停用本次会话整理的记忆
          </label>
        </>,
        <>
          <button type="button" className="gov-btn" onClick={() => setDialog(null)}>取消</button>
          <button type="button" className="gov-btn gov-btn--primary" onClick={() => eraseHistory(s.threadId)}>确认删除</button>
        </>,
      );
    }
    if (dialog.kind === 'correct') {
      const s = sessionById.get(dialog.sessionId);
      if (!s) return null;
      return modalShell(
        '更正场景与关联',
        <>
          <div className={`mem2-field${sceneError ? ' mem2-field--error' : ''}`}>
            <label className="mem2-field__label" htmlFor="mem2Scene">
              工作场景
              <span className={`mem2-field__count${sceneDraft.length > 180 ? ' mem2-field__count--over' : ''}`}>{sceneDraft.length} / 180</span>
            </label>
            <textarea
              id="mem2Scene"
              maxLength={180}
              value={sceneDraft}
              aria-invalid={sceneError ? 'true' : undefined}
              onChange={(e) => { setSceneDraft(e.target.value); setSceneError(''); }}
            />
          </div>
          <div className="mem2-field">
            <label className="mem2-field__label" htmlFor="mem2SceneEvent">当前片段关联事件</label>
            <select id="mem2SceneEvent" className="gov-select" value={sceneEvent} onChange={(e) => setSceneEvent(e.target.value)}>
              <option value="">未关联</option>
              {events.map((e) => <option key={e.id} value={e.id}>{mem2EventLabel(e)}</option>)}
            </select>
          </div>
          <p className="mem2-modal-note">更正用于后续检索，保留历史记录。解绑后不会根据相同线索自动关联。</p>
          {sceneError ? <p className="mem2-form__error" role="alert">{sceneError}</p> : null}
        </>,
        <>
          <button type="button" className="gov-btn" onClick={() => setDialog(null)}>取消</button>
          <button type="button" className="gov-btn gov-btn--primary" onClick={() => saveScene(s.threadId)}>保存更正</button>
        </>,
      );
    }
    if (dialog.kind === 'edit') {
      const isNew = dialog.memoryId === null;
      const kwCount = kwDraft.split(/[,，]/).map((k) => k.trim()).filter(Boolean);
      return modalShell(
        isNew ? '新建记忆' : '编辑记忆',
        <div className="mem2-form">
          <div className={`mem2-field${draftErrors.title ? ' mem2-field--error' : ''}`}>
            <label className="mem2-field__label" htmlFor="mem2Title">
              标题
              <span className={`mem2-field__count${draft.title.length > MEMORY_LIMITS.title ? ' mem2-field__count--over' : ''}`}>{draft.title.length} / {MEMORY_LIMITS.title}</span>
            </label>
            <input
              id="mem2Title"
              className="gov-input"
              value={draft.title}
              aria-invalid={draftErrors.title ? 'true' : undefined}
              onChange={(e) => setDraft((d) => ({ ...d, title: e.target.value }))}
            />
          </div>
          <div className={`mem2-field${draftErrors.anchor ? ' mem2-field--error' : ''}`}>
            <label className="mem2-field__label" htmlFor="mem2Anchor">
              记忆锚点
              <span className={`mem2-field__count${draft.anchor.length > MEMORY_LIMITS.anchor ? ' mem2-field__count--over' : ''}`}>{draft.anchor.length} / {MEMORY_LIMITS.anchor}</span>
            </label>
            <input
              id="mem2Anchor"
              className="gov-input"
              list="mem2Anchors"
              placeholder="输入或选择已有锚点"
              value={draft.anchor}
              aria-invalid={draftErrors.anchor ? 'true' : undefined}
              onChange={(e) => setDraft((d) => ({ ...d, anchor: e.target.value }))}
            />
            <datalist id="mem2Anchors">
              {anchors.map((a) => <option key={a} value={a} />)}
            </datalist>
          </div>
          <div className={`mem2-field${draftErrors.content ? ' mem2-field--error' : ''}`}>
            <label className="mem2-field__label" htmlFor="mem2Content">
              正文
              <span className={`mem2-field__count${draft.content.length > MEMORY_LIMITS.content ? ' mem2-field__count--over' : ''}`}>{draft.content.length} / {MEMORY_LIMITS.content}</span>
            </label>
            <textarea
              id="mem2Content"
              value={draft.content}
              aria-invalid={draftErrors.content ? 'true' : undefined}
              onChange={(e) => setDraft((d) => ({ ...d, content: e.target.value }))}
            />
          </div>
          <div className={`mem2-field${draftErrors.keywords ? ' mem2-field--error' : ''}`}>
            <label className="mem2-field__label" htmlFor="mem2Keywords">
              关键词
              <span className={`mem2-field__count${kwCount.length > MEMORY_LIMITS.kwCount ? ' mem2-field__count--over' : ''}`}>{kwCount.length} / {MEMORY_LIMITS.kwCount}</span>
            </label>
            <input
              id="mem2Keywords"
              className="gov-input"
              placeholder="最多 10 个，用逗号分隔"
              value={kwDraft}
              aria-invalid={draftErrors.keywords ? 'true' : undefined}
              onChange={(e) => setKwDraft(e.target.value)}
            />
          </div>
          {Object.keys(draftErrors).length > 0 ? (
            <p className="mem2-form__error" role="alert">
              {draftErrors.title ?? draftErrors.anchor ?? draftErrors.content ?? draftErrors.keywords ?? draftErrors.associations}
            </p>
          ) : null}
        </div>,
        <>
          <button type="button" className="gov-btn" onClick={() => setDialog(null)}>取消</button>
          <button type="button" className="gov-btn gov-btn--primary" onClick={() => saveDraft(dialog.memoryId)}>保存</button>
        </>,
      );
    }
    if (dialog.kind === 'delete') {
      const row = rows.find((r) => r.id === dialog.memoryId);
      if (!row) return null;
      return modalShell(
        '删除记忆',
        <p className="mem2-modal-note">删除后可从回收站恢复记忆及其关联。</p>,
        <>
          <button type="button" className="gov-btn" onClick={() => setDialog(null)}>取消</button>
          <button type="button" className="gov-btn gov-btn--primary" onClick={() => deleteRow(row.id)}>确认删除</button>
        </>,
      );
    }
    if (dialog.kind === 'activity') {
      const hours = ACTIVITY_WINDOW_HOURS[activityWindow] ?? Number.POSITIVE_INFINITY;
      const windowed = rows
        .filter((r) => (now - r.updatedAt) / 3_600_000 < hours)
        .sort((a, b) => b.updatedAt - a.updatedAt);
      const addedCount = windowed.filter((r) => !r.changed).length;
      const changedCount = windowed.length - addedCount;
      /** 纯前端过滤：先按时间窗取数，再按「新增 / 变更」筛 */
      const list = activityKind === 'all'
        ? windowed
        : windowed.filter((r) => (activityKind === 'changed' ? r.changed : !r.changed));
      return modalShell(
        '新增与变更记录',
        <>
          <div className="mem2-control" style={{ padding: 0 }}>
            <select className="gov-select" aria-label="时间范围" value={activityWindow} onChange={(e) => setActivityWindow(Number(e.target.value))}>
              {ACTIVITY_WINDOWS.map((w, i) => <option key={w} value={i}>{w}</option>)}
            </select>
            <div className="mem2-seg" role="group" aria-label="按类型过滤">
              {([
                ['all', '全部', windowed.length],
                ['new', '新增', addedCount],
                ['changed', '变更', changedCount],
              ] as const).map(([key, label, n]) => (
                <button key={key} type="button" aria-pressed={activityKind === key} onClick={() => setActivityKind(key)}>
                  {label}
                  <span className="mem2-seg__count">{n}</span>
                </button>
              ))}
            </div>
          </div>
          <div className="mem2-drawer-list">
            {list.length === 0 ? <div className="mem2-empty">该筛选下没有记录</div> : list.map((r) => (
              <button type="button" className="mem2-drawer-item" key={r.id} onClick={() => { setDialog(null); openDetail(r.id); }}>
                <Mem2Tag tone={r.changed ? 'info' : undefined}>{r.changed ? '变更' : '新增'}</Mem2Tag>
                {r.title}
                <span className="mem2-time">{mem2RelTime(r.updatedAt, now)}</span>
              </button>
            ))}
          </div>
        </>,
        <button type="button" className="gov-btn gov-btn--primary" onClick={() => setDialog(null)}>关闭</button>,
        true,
      );
    }
    if (dialog.kind === 'fragment') {
      const f = fragments[dialog.index];
      if (!f) return null;
      const rows2 = rows.filter((r) => r.threadId === f.sessionId && r.eventId === currentEvent.id && (r.state === 'active' || r.state === 'permanent'));
      return modalShell(
        mem2EventLabel(currentEvent),
        <>
          <h3 style={{ margin: 0 }}>{f.sessionName}</h3>
          <p className="mem2-modal-note">{f.seg}</p>
          <div className="mem2-modal-box"><strong>需求摘要</strong><p>{f.text}</p></div>
          <div className="mem2-modal-box"><strong>场景摘要</strong><p>{f.sceneGoal}</p></div>
          {f.other ? null : rows2.map((r) => (
            <div className="mem2-modal-box" key={r.id}><strong>有效记忆</strong><p>{r.body}</p></div>
          ))}
        </>,
        <button type="button" className="gov-btn gov-btn--primary" onClick={() => setDialog(null)}>关闭</button>,
      );
    }
    if (dialog.kind === 'unlink') {
      return modalShell(
        '解除关联',
        <p className="mem2-modal-note">只移除本片段与当前事件的关联，保留原会话和记忆。相同线索不会立即回绑。</p>,
        <>
          <button type="button" className="gov-btn" onClick={() => setDialog(null)}>取消</button>
          <button type="button" className="gov-btn gov-btn--primary" onClick={() => unlinkFragment(dialog.sessionId, dialog.other)}>确认解绑</button>
        </>,
      );
    }
    if (dialog.kind === 'wiki') {
      const doc = { scope: dialog.scope ?? scope, group: dialog.group, relation: dialog.relation };
      // 关联 Wiki 点开 = 全站阅读器 `ModuleDrawer`（与事件页「关联文档」同一实现，不另写一套）：
      // 70vw 抽屉 + 大纲 / 文档内查找 / 全屏，正文走 `/api/doc/get`。
      // key 含库 + 组 + 名：换篇整块重挂载，正文、大纲与滚动位置不会串台。
      // 宽度收窄到 46vw：详情抽屉本身已是 70vw，同宽会把下层整个盖掉（ModuleDrawer 新增 `width` prop）。
      return (
        <ModuleDrawer
          key={`${doc.scope}/${doc.group}/${doc.relation}`}
          scope={doc.scope}
          module={doc.relation}
          group={doc.group}
          fetcher={getDocContent}
          width="clamp(420px, 46vw, 100vw)"
          onClose={() => setDialog(null)}
        />
      );
    }
    if (dialog.kind === 'wikiPick') {
      const target = rows.find((r) => r.id === dialog.memoryId);
      if (!target) return null;
      return (
        <Mem2WikiPicker
          scope={scope}
          existing={target.wiki}
          onClose={() => setDialog(null)}
          onAdd={(docs) => {
            const wiki = [...target.wiki, ...docs.filter((d) => !target.wiki.some((x) => x.group === d.group && x.relation === d.relation))];
            void (async () => {
              try {
                await saveWikiLinks(target, wiki);
                toast.push({ tone: 'success', text: `已加入 ${docs.length} 篇关联 Wiki`, autoDismiss: true });
                await reload({ silent: true });
              } catch (err) {
                notifyError(err);
              }
            })();
          }}
        />
      );
    }
    return null;
  };

  /* ════════════════ 渲染：整页 ════════════════ */

  const header = (
    <header className="mem2-head">
      <h1 className="mem2-head__title">记忆管理</h1>
      {!authLoading && readOnly ? <span className="mem2-head__badge"><Icon name="warn" />{isView ? '知识视图（只读）' : '只读账号'}</span> : null}
      <span className="mem2-head__sp" />
      <div className="mem2-head__actions">
        <button type="button" className="gov-btn" disabled={!canWrite || busy || busy} title={readOnlyHint ?? '上传记忆压缩包导入当前库'} onClick={() => setImportOpen(true)}>
          <Icon name="upload" />导入记忆
        </button>
        <button type="button" className="gov-btn" disabled={!canWrite || busy || rows.length === 0} title={readOnlyHint ?? '预览并导出当前库记忆包'} onClick={() => setExportOpen(true)}>
          <Icon name="download" />导出记忆
        </button>
        <button type="button" className="gov-btn gov-btn--primary" disabled={!canWrite || busy || busy} title={readOnlyHint ?? '新建一条记忆'} onClick={() => openEdit(null)}>
          <Icon name="plus" />新建记忆
        </button>
      </div>
    </header>
  );

  const tabs = (
    <div className="mem2-tabs" role="tablist" aria-label="记忆管理页签">
      {([
        { key: 'list', icon: 'layers', label: '记忆列表', count: rows.length },
        { key: 'sessions', icon: 'chat', label: '会话记录', count: liveSessions.length },
        { key: 'anchors', icon: 'tag', label: '锚点管理', count: null },
        { key: 'context', icon: 'file', label: '上下文预览', count: null },
        { key: 'workspace', icon: 'folder', label: '本地工作空间', count: mappingCount },
      ] as Array<{ key: Mem2Tab; icon: string; label: string; count: number | null }>).map((t) => (
        <button
          key={t.key}
          type="button"
          role="tab"
          className="mem2-tab"
          aria-selected={tab === t.key}
          tabIndex={tab === t.key ? 0 : -1}
          onClick={() => setTab(t.key)}
        >
          <Icon name={t.icon} />{t.label}
          {t.count !== null ? <span className="mem2-tab__count">{t.count}</span> : null}
        </button>
      ))}
    </div>
  );

  const notices = (
    <div style={{ display: 'grid', gap: 10 }}>
      {/* 顶部不再常驻说明条：本库已开启 / 未知（视图或未配置目录）都不显示；只在**未开启**时提示一次并给去开启的入口 */}
      {sessionConsent === 'off' ? (
        <Notice tone="info" slim title="尚未开启会话记忆">
          当前知识库还没有开启会话记忆：会话记录与自动记忆不会产生。{' '}
          <a href="/settings/ai?cap=sessionMemory">去 AI 设置开启</a>
        </Notice>
      ) : null}
      {!authLoading && readOnly ? (
        <Notice tone="warn" slim title={isView ? '当前为知识视图（只读聚合）' : '当前账号为只读'}>
          {isView
            ? '视图只做只读聚合，所有写操作（导入 / 导出 / 新建 / 编辑 / 删除 / 停用 / 延长 / 更正 / 解绑）已禁用；用顶栏切到具体知识库后可管理。'
            : '当前账号没有写权限（knowledge.write），所有写操作已禁用。'}
        </Notice>
      ) : null}
      {status === 'error' ? (
        <Notice tone="danger" title="记忆列表加载失败">
          读取记忆与会话记忆失败，请检查服务是否可用后重试。
          {' '}
          <button type="button" className="gov-btn gov-btn--sm gov-btn--primary" onClick={() => { void reload(); }}>重试加载</button>
        </Notice>
      ) : null}
      {partialErrors.length > 0 ? (
        <Notice tone="warn" title="部分数据读取失败（其余照常显示）">
          {partialErrors.join('；')}
          {' '}
          <button type="button" className="gov-btn gov-btn--sm" onClick={() => { void reload({ silent: true }); }}>重试</button>
        </Notice>
      ) : null}
    </div>
  );

  return (
    <div className="gov-page mem2-page">
      {header}
      {notices}
      {tabs}

      {listPane}
      {sessionsPane}

      {tab === 'anchors' ? (
        <div className="mem2-pane" role="tabpanel" aria-label="锚点管理">
          <AnchorManagementPanel
            scope={scope}
            readOnly={readOnly}
            authReady={!authLoading}
            viewFlag={viewFlagInfo && viewFlagInfo.scope === scope ? viewFlagInfo.isView : 'pending'}
            canManageAnchors={!isView && (auth ? auth.isAdmin && auth.can('ops.write') : true)}
            canReviewMemories={!isView && (auth ? auth.can('knowledge.write') : true)}
          />
        </div>
      ) : null}

      {tab === 'context' ? (
        <div className="mem2-pane" role="tabpanel" aria-label="上下文预览">
          <MemoryContextPreview
            scope={scope}
            isView={isView}
            readOnly={readOnly}
          />
        </div>
      ) : null}

      {tab === 'workspace' ? (
        <div className="mem2-pane" role="tabpanel" aria-label="本地工作空间">
          <MemoryMappingPanel scope={scope} isView={isView} onCountChange={setMappingCount} />
        </div>
      ) : null}

      {detailSheet}
      {renderDialog()}
      {exportOpen ? (
        <MemoryExportModal
          scope={scope}
          memories={manualItems}
          onClose={() => setExportOpen(false)}
          onExported={() => { void reload({ silent: true }); }}
        />
      ) : null}
      {importOpen ? (
        <MemoryImportModal
          scope={scope}
          existing={manualItems}
          onClose={() => setImportOpen(false)}
          onImported={() => { void reload({ silent: true }); }}
        />
      ) : null}
    </div>
  );
}

export default MemoryPageV2;
