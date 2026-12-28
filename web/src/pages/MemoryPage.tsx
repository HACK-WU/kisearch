/**
 * 记忆管理页（REQ-20261224-004 · 知识治理第 4 页）
 *
 * ⚠️ 数据来自前端假接口层 `@/api/memoryApi`（后端记忆接口尚未实现）；
 *    页面、校验、统计口径、序列化全部是真实实现，接入后端时只替换 API 层。
 *
 * 视觉与交互基线 = 用户已确认的 UI demo（`demo/ui/memory-governance/index.html`，只读）：
 * 统计卡与时间窗 → 36px 工具条（全部/新增/变更、锚点下拉、搜索、模式胶囊、新建）→ 6 列表格
 * （≤1080px 切独立卡片列表）→ 分页；详情 / 编辑 / 变动记录三个抽屉与删除确认弹窗。
 *
 * 隔离口径：记忆的列表、统计、新增/变更、变动记录全部只在本页；**不调用也不写入分类页数据**。
 */
import { useCallback, useEffect, useMemo, useRef, useState, type JSX } from 'react';
import { createPortal } from 'react-dom';
import '@/styles/governance.css';
import '@/styles/memory.css';
import '@/styles/ai-resources.css';
import '@/styles/memory-search.css';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { useScope, useScopeValue } from '@/lib/scopeContext';
import { scopeError } from '@/lib/validators';
import { HeatLegend } from '@/components/HeatLegend';
import { heatTitle } from '@/lib/heatDisplay';
import { heatLabel, type HeatFilter } from '@/lib/browseFilters';
import { useAuth } from '@/lib/authContext';
import { useScopeList } from '@/lib/hooks';
import { Notice } from '@/components/Notice';
import { Icon } from '@/components/icons';
import { toast } from '@/components/Toast';
import { pageNumbers } from '@/lib/pager';
import {
  computeAnchorCounts,
  computeMemoryStats,
  filterMemoryList,
  formatMemoryShortTime,
  matchesMemoryWindow,
  memoryChangeKind,
  memoryRelTime,
  MEMORY_WINDOWS,
  MEMORY_WINDOW_DEFAULT,
  memoryWindowMeta,
  type MemoryActivity,
  type MemoryDraft,
  type MemoryKind,
  type MemoryListView,
  type MemoryWindowKey,
} from '@/lib/memoryModel';
import {
  createMemory,
  deleteMemory,
  listMemoryActivities,
  loadMemories,
  listWikiCandidates,
  markMemoryViewed,
  updateMemory,
  type WikiCandidate,
} from '@/api/memoryApi';
import { MemoryDetailDrawer } from '@/components/memory/MemoryDetailDrawer';
import { MemoryContextPreview } from '@/components/memory/MemoryContextPreview';
import { MemoryMappingPanel } from '@/components/memory/MemoryMappingPanel';
import { MemoryExportModal, MemoryImportModal } from '@/components/memory/MemoryPackModals';
import { MemoryEditDrawer } from '@/components/memory/MemoryEditDrawer';
import { MemoryActivityDrawer } from '@/components/memory/MemoryActivityDrawer';

type Tab = 'all' | MemoryKind;

const PAGE_SIZE = 10;

/** 打开记忆详情时上报一次查看（S-04 计数）；成功后静默刷新列表以更新冷热徽标 */
function MemoryViewedBeacon({ scopePath, memoryId, onViewed }: { scopePath: string; memoryId: string; onViewed?: () => void }): null {
  const reportedRef = useRef<Set<string>>(new Set());
  useEffect(() => {
    const key = `${scopePath}::${memoryId}`;
    if (reportedRef.current.has(key)) return;
    reportedRef.current.add(key);
    void markMemoryViewed(scopePath, memoryId).then(() => {
      onViewed?.();
    });
  }, [scopePath, memoryId, onViewed]);
  return null;
}

export function MemoryPage(): JSX.Element {
  const scope = useScopeValue();
  const { setScope } = useScope();
  const { data: scopeListData } = useScopeList();
  const navigate = useNavigate();
  const { can, status: authStatus } = useAuth();
  const canWriteCap = can('knowledge.write');

  /* ─── 数据 ─── */
  const [items, setItems] = useState<MemoryListView[]>([]);
  const [activities, setActivities] = useState<MemoryActivity[]>([]);
  const [isView, setIsView] = useState(false);
  const [searchMode, setSearchMode] = useState<'hybrid' | 'fulltext' | null>(null);
  const [degradedReason, setDegradedReason] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  /* ─── 筛选 ─── */
  const [windowKey, setWindowKey] = useState<MemoryWindowKey>(MEMORY_WINDOW_DEFAULT);
  const [tab, setTab] = useState<Tab>('all');
  const [anchor, setAnchor] = useState('');
  const [query, setQuery] = useState('');
  const [searchDraft, setSearchDraft] = useState('');
  const [unresolvedOnly, setUnresolvedOnly] = useState(false);
  /** 冷热档位过滤（REQ-20261225-003 · S-04）：本地过滤，undefined = 全部 */
  const [heatFilter, setHeatFilter] = useState<HeatFilter | undefined>(undefined);
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(PAGE_SIZE);

  /* ─── 抽屉 / 弹窗 ─── */
  const [detailId, setDetailId] = useState<string | null>(null);
  const [editTarget, setEditTarget] = useState<{ memory: MemoryListView | null } | null>(null);
  const [activityOpen, setActivityOpen] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<MemoryListView | null>(null);
  /** 页内分段：记忆列表 / 上下文预览 / 本地工作空间（2026-12-25 新增） */
  const [pane, setPane] = useState<'list' | 'context' | 'mapping'>('list');
  const [mappingCount, setMappingCount] = useState<number | null>(null);
  const [exportOpen, setExportOpen] = useState(false);
  const [importOpen, setImportOpen] = useState(false);

  /* 顶栏 scope 切换时收起抽屉并回到第 1 页 */
  useEffect(() => {
    setDetailId(null);
    setEditTarget(null);
    setActivityOpen(false);
    setDeleteTarget(null);
    setExportOpen(false);
    setImportOpen(false);
    setHeatFilter(undefined);
    setPage(1);
  }, [scope]);

  /* ─── 深链：？scope=<物理库>&id=<memoryId>（MCP ki_memory 写入返回的 URL 落点，S-04） ─── */
  const [searchParams] = useSearchParams();
  const requestedScope = searchParams.get('scope');
  const requestedId = searchParams.get('id');
  const deepScopeAppliedRef = useRef(false);
  useEffect(() => {
    if (deepScopeAppliedRef.current) return;
    deepScopeAppliedRef.current = true;
    if (requestedScope && !scopeError(requestedScope) && requestedScope !== scope) {
      setScope(requestedScope);
    }
  }, [requestedScope, scope, setScope]);
  /** 待打开的深链记忆 id：等 items 加载完再由下方 effect 消费一次（避免刚切 scope 时误报「不存在」） */
  const pendingDeepIdRef = useRef<string | null>(requestedId);
  useEffect(() => {
    if (!requestedId || loading || pendingDeepIdRef.current !== requestedId) return;
    pendingDeepIdRef.current = null;
    if (items.some((m) => m.id === requestedId)) {
      setDetailId(requestedId);
    } else if (!loadError) {
      toast.push({ tone: 'info', text: '该记忆不存在或已删除', autoDismiss: true });
    }
  }, [requestedId, loading, items, loadError]);

  const canWrite = canWriteCap && !isView && authStatus !== 'loading';
  let readOnlyHint: string | undefined;
  if (isView) readOnlyHint = '当前为知识视图（只读聚合），请切换到具体知识库后再修改';
  else if (authStatus === 'loading') readOnlyHint = '正在校验权限…';
  else if (!canWriteCap) readOnlyHint = '需要写权限';

  const [activeQuery, setActiveQuery] = useState('');
  const [activeAnchor, setActiveAnchor] = useState('');
  const reload = useCallback(async (
    opts: { silent?: boolean; q?: string; anchor?: string } = {},
  ): Promise<void> => {
    const q = (opts.q ?? '').trim();
    const a = (opts.anchor ?? '').trim();
    if (!opts.silent) { setLoading(true); setLoadError(null); }
    try {
      const [mem, act] = await Promise.all([
        loadMemories(scope, { ...(q ? { q } : {}), ...(a && q ? { anchor: a } : {}) }),
        listMemoryActivities(scope),
      ]);
      setItems(mem.items);
      setIsView(mem.isView);
      setSearchMode(mem.searchMode ?? null);
      setDegradedReason(mem.degradedReason ?? null);
      setActiveQuery(q);
      setActiveAnchor(a && q ? a : '');
      setActivities(act.items);
    } catch (err) {
      setLoadError((err as Error).message || '记忆列表加载失败');
    } finally {
      setLoading(false);
    }
  }, [scope]);

  useEffect(() => { void reload(); }, [reload]);

  /* ─── 派生数据（全部走 memoryModel 的纯函数） ─── */
  const serverSearch = activeQuery.length > 0;
  const stats = useMemo(() => computeMemoryStats(items, windowKey), [items, windowKey]);
  const anchors = useMemo(() => computeAnchorCounts(items), [items]);
  const visible = useMemo(
    () => filterMemoryList(items, {
      tab,
      anchor: serverSearch ? activeAnchor : anchor,
      query: serverSearch ? '' : query,
      unresolvedOnly,
      windowKey,
      heatFilter,
    }),
    [items, tab, anchor, query, serverSearch, activeAnchor, unresolvedOnly, windowKey, heatFilter],
  );
  const totalPages = Math.max(1, Math.ceil(visible.length / pageSize));
  const safePage = Math.min(page, totalPages);
  const pageItems = useMemo(
    () => visible.slice((safePage - 1) * pageSize, safePage * pageSize),
    [visible, safePage, pageSize],
  );
  const detailMemory = detailId ? items.find((m) => m.id === detailId) ?? null : null;

  const tabCount = useMemo(() => {
    const now = Date.now();
    return {
      all: items.length,
      new: items.filter((m) => matchesMemoryWindow(m, 'new', windowKey, now)).length,
      updated: items.filter((m) => matchesMemoryWindow(m, 'updated', windowKey, now)).length,
    };
  }, [items, windowKey]);

  const applyFilter = (
    next: Partial<{ tab: Tab; anchor: string; query: string; unresolvedOnly: boolean }>,
    opts: { skipReload?: boolean } = {},
  ): void => {
    if (next.tab !== undefined) setTab(next.tab);
    if (next.anchor !== undefined) setAnchor(next.anchor);
    if (next.query !== undefined) { setQuery(next.query); setSearchDraft(next.query); }
    if (next.unresolvedOnly !== undefined) setUnresolvedOnly(next.unresolvedOnly);
    setPage(1);
    if (opts.skipReload) return;
    // 已提交检索词时，锚点变化走同一后端检索（contain_all 交集）；清空检索词时回到全量列表（本地过滤）
    if (next.anchor !== undefined && next.query === undefined && query && serverSearch) {
      void reload({ q: query, anchor: next.anchor });
    } else if (next.query === '' && activeQuery) {
      void reload();
    }
  };

  const resetFilters = (): void => {
    setHeatFilter(undefined);
    applyFilter({ tab: 'all', anchor: '', query: '', unresolvedOnly: false });
  };

  const submitSearch = (): void => {
    const q = searchDraft.trim();
    const nextAnchor = q ? anchor : '';
    // 请求由 submitSearch 统一发起（applyFilter 不再重复 reload，避免两次并发全量请求）
    applyFilter({ query: q, unresolvedOnly: false, ...(q && anchor ? { anchor } : {}) }, { skipReload: true });
    void reload({ q, anchor: nextAnchor });
  };

  /* ─── 写操作 ─── */
  const handleCreateOrUpdate = useCallback(async (draft: MemoryDraft): Promise<void> => {
    const target = editTarget;
    try {
      setBusy(true);
      if (target?.memory) {
        const res = await updateMemory(scope, target.memory.id, draft);
        setEditTarget(null);
        setDetailId(res.memory.id);
        toast.push({ tone: 'success', text: `已保存修改「${res.memory.title}」；「分类」页统计与计数保持不变`, autoDismiss: true });
      } else {
        const res = await createMemory(scope, draft);
        setEditTarget(null);
        setDetailId(res.memory.id);
        toast.push({ tone: 'success', text: `已保存新记忆「${res.memory.title}」；「分类」页统计与计数保持不变`, autoDismiss: true });
      }
      await reload({ silent: true, q: activeQuery, anchor: activeAnchor });
    } catch (err) {
      toast.push({ tone: 'danger', text: (err as Error).message || '保存失败', autoDismiss: false });
    } finally {
      setBusy(false);
    }
  }, [editTarget, scope, reload, activeQuery, activeAnchor]);

  const confirmDelete = useCallback(async (): Promise<void> => {
    const target = deleteTarget;
    if (!target) return;
    try {
      setBusy(true);
      await deleteMemory(scope, target.id);
      setDeleteTarget(null);
      if (detailId === target.id) setDetailId(null);
      toast.push({ tone: 'success', text: `已移入回收站「${target.title}」；「分类」页统计与计数保持不变`, autoDismiss: true });
      await reload({ silent: true, q: activeQuery, anchor: activeAnchor });
    } catch (err) {
      toast.push({ tone: 'danger', text: (err as Error).message || '删除失败', autoDismiss: false });
    } finally {
      setBusy(false);
    }
  }, [deleteTarget, detailId, scope, reload, activeQuery, activeAnchor]);

  /* ─── Esc 关闭最上层浮层 ─── */
  const overlayRef = useRef({ detail: detailId, edit: editTarget, activity: activityOpen, del: deleteTarget });
  // 在 effect 中同步 ref（渲染期改 ref 在并发渲染下可能留下未提交的值）
  useEffect(() => {
    overlayRef.current = { detail: detailId, edit: editTarget, activity: activityOpen, del: deleteTarget };
  }, [detailId, editTarget, activityOpen, deleteTarget]);
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.key !== 'Escape') return;
      const cur = overlayRef.current;
      if (cur.del) { setDeleteTarget(null); return; }
      if (cur.edit) { setEditTarget(null); return; }
      if (cur.detail) { setDetailId(null); return; }
      if (cur.activity) setActivityOpen(false);
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, []);

  /* ─── 渲染 ─── */
  const header = (
    <header className="gov-head">
      <p className="gov-head__path">
        <span className="gov-badge gov-badge--kb">{isView ? `视图 ${scope}` : scope}</span>
        <span className="gov-cell-muted">
          {isView
            ? '跨成员库只读聚合展示记忆（不跨库混写）；切到物理库可新增 / 编辑 / 删除'
            : '内置分组 __memory__（显示「记忆」）· 属于 wiki 的一种形态，可被普通检索搜到，但不进入「分类」页'}
        </span>
      </p>
      <div className="gov-head__actions">
        <button
          className="gov-btn gov-btn--sm"
          onClick={() => setImportOpen(true)}
          disabled={loading || isView || authStatus === 'loading' || !canWriteCap}
          title={isView ? '知识视图只读聚合，请切换到物理库再导入' : !canWriteCap ? '需要写权限' : '上传记忆压缩包导入当前库'}
        >导入记忆</button>
        <button
          className="gov-btn gov-btn--sm"
          onClick={() => setExportOpen(true)}
          disabled={loading || isView || items.length === 0}
          title={isView ? '知识视图只读聚合，请切换到物理库再导出' : items.length === 0 ? '当前库没有可导出的记忆' : '预览并导出当前库记忆包'}
        >导出记忆</button>
        <button className="gov-btn gov-btn--sm" onClick={() => void reload()} disabled={loading}>刷新</button>
      </div>
    </header>
  );

  // 无提示时整块不渲染：空容器会占掉 `.gov-page` 的一档 16px 间距，把分段条推远
  const hasNotices = isView || Boolean(loadError) || Boolean(degradedReason)
    || (authStatus !== 'loading' && !canWriteCap && !isView);

  const notices = (
    <div style={{ display: 'grid', gap: 10 }}>
      {isView ? (
        <Notice tone="warn" slim title="当前为知识视图（只读聚合）">
          跨成员库展示记忆（标题下方标注所属成员库）；新增、编辑、删除仅针对物理库开放。
        </Notice>
      ) : null}
      {loadError ? (
        <Notice tone="danger" title="记忆列表加载失败">
          {loadError}
          {' '}
          <button type="button" className="gov-btn gov-btn--sm gov-btn--primary" onClick={() => void reload()}>重试加载</button>
        </Notice>
      ) : null}
      {degradedReason ? (
        <Notice tone="warn" slim title="向量检索不可用，已降级为全文检索">
          {degradedReason}；记忆内置标签过滤与锚点过滤仍然生效。
        </Notice>
      ) : null}
      {authStatus !== 'loading' && !canWriteCap && !isView ? (
        <Notice tone="warn" slim title="当前账号为只读">
          可以查看、搜索与按锚点筛选记忆；新建、编辑、删除入口已禁用。
        </Notice>
      ) : null}
    </div>
  );

  const statsHead = (
    <>
      <div className="mem-stats-head">
        <div className="mem-stats-head__title">
          <strong>记忆统计与动态</strong>
          <span className="gov-hint">新增 / 变更只在这里统计与留痕，不进入「分类」页、不点亮分类红点</span>
        </div>
        <div className="mem-stats-head__actions">
          <div className="mem-page gov-timebar" role="group" aria-label="统计时间窗口">
            <span className="gov-cell-muted">统计窗口</span>
            <div className="gov-seg gov-seg--vis">
              {MEMORY_WINDOWS.map((w) => (
                <button
                  key={w.key}
                  type="button"
                  aria-pressed={windowKey === w.key}
                  onClick={() => { setWindowKey(w.key); setPage(1); }}
                >{w.label}</button>
              ))}
            </div>
          </div>
          <button className="gov-btn gov-btn--sm" type="button" onClick={() => setActivityOpen(true)}>
            新增与变更记录
          </button>
        </div>
      </div>
      <div className="mem-stats">
        {([
          { key: 'total', cls: '', label: serverSearch ? '命中记忆' : '记忆总数', num: stats.total, hint: serverSearch ? `按检索词「${activeQuery}」` : '全部记忆', sub: serverSearch ? '服务端检索命中数（非全量总数）' : '长期保留 · 不计入分类页', pressed: false },
          { key: 'new', cls: 'mem-stat--new', label: '新增', num: stats.newCount, hint: memoryWindowMeta(windowKey).label, sub: '窗口内首次创建且 60 秒内未再改', pressed: tab === 'new' && !anchor && !query && !unresolvedOnly },
          { key: 'upd', cls: 'mem-stat--upd', label: '变更', num: stats.updCount, hint: memoryWindowMeta(windowKey).label, sub: '窗口内有修改（与新增互斥）', pressed: tab === 'updated' && !anchor && !query && !unresolvedOnly },
          { key: 'unresolved', cls: 'mem-stat--warn', label: '关联待处理', num: stats.unresolvedTargets, hint: '未解析目标', sub: `${stats.unresolvedMems} 条记忆存在失效 / 未导入目标`, pressed: unresolvedOnly },
        ] as Array<{ key: string; cls: string; label: string; num: number; hint: string; sub: string; pressed: boolean }>).map((c) => (
          <button
            key={c.key}
            type="button"
            className={`mem-stat ${c.cls}${c.pressed ? ' mem-stat--active' : ''}`}
            aria-pressed={c.pressed}
            onClick={() => {
              if (c.key === 'total') resetFilters();
              else if (c.key === 'new') applyFilter({ tab: tab === 'new' ? 'all' : 'new', unresolvedOnly: false });
              else if (c.key === 'upd') applyFilter({ tab: tab === 'updated' ? 'all' : 'updated', unresolvedOnly: false });
              else applyFilter({ tab: 'all', unresolvedOnly: !unresolvedOnly });
              setPage(1);
            }}
          >
            <div className="mem-stat__top"><span>{c.label}</span><span className="mem-stat__hintlink">{c.hint}</span></div>
            <div className="mem-stat__num">{c.num}</div>
            <div className="mem-stat__sub">{c.sub}</div>
          </button>
        ))}
      </div>
    </>
  );

  const filterChips: Array<{ key: string; label: string }> = [];
  if (anchor) filterChips.push({ key: 'anchor', label: `锚点 = ${anchor}` });
  if (query) filterChips.push({ key: 'query', label: `检索词 = ${query}` });
  if (unresolvedOnly) filterChips.push({ key: 'unresolved', label: '仅看关联未解析' });
  if (heatFilter) filterChips.push({ key: 'heat', label: `冷热 = ${heatLabel(heatFilter)}` });

  const toolbar = (
    <div className="gov-toolbar mem-page" id="memToolbar" role="search" aria-label="记忆筛选与检索">
      <div className="gov-seg" role="group" aria-label="按变动类型筛选">
        {([
          ['all', `全部 ${tabCount.all}`],
          ['new', `新增 ${tabCount.new}`],
          ['updated', `变更 ${tabCount.updated}`],
        ] as Array<[Tab, string]>).map(([key, label]) => (
          <button
            key={key}
            type="button"
            aria-pressed={tab === key}
            onClick={() => applyFilter({ tab: key, unresolvedOnly: false })}
          >{label}</button>
        ))}
      </div>
      <label className="gov-cell-muted mem-toolbar-label" htmlFor="mem-anchor-select">记忆锚点</label>
      <select
        id="mem-anchor-select"
        className="gov-select"
        aria-label="按记忆锚点过滤"
        value={anchor}
        onChange={(e) => applyFilter({ anchor: e.target.value })}
      >
        <option value="">全部锚点</option>
        {anchors.map((a) => <option key={a.name} value={a.name}>{a.name} ({a.count})</option>)}
      </select>
      <div className="mem-search-group">
        <input
          className="gov-input"
          type="search"
          placeholder="搜索标题、正文或关键词…"
          aria-label="搜索标题、正文或关键词"
          value={searchDraft}
          onChange={(e) => setSearchDraft(e.target.value)}
          onKeyDown={(e) => { if (e.key === 'Enter') submitSearch(); }}
        />
        <button className="gov-btn" type="button" onClick={submitSearch}>查询</button>
      </div>
      <div className="mem-heat-row" id="memHeatRow" role="group" aria-label="按冷热档位过滤记忆">
        <span className="mem-heat-row__label">冷热</span>
        <HeatLegend
          showScopeSelect={false}
          subjectLabel="记忆"
          className="mem-heat-legend"
          activeHeat={heatFilter as HeatFilter | undefined}
          onChangeHeat={(next) => { setHeatFilter(next as HeatFilter | undefined); setPage(1); }}
          scope="doc"
          onScopeChange={() => { /* 记忆页不使用范围切换（showScopeSelect=false） */ }}
        />
      </div>
      <div className="mem-toolbar-right">
        {/* 混合正常态不再常驻提示（内置标签限定是固定实现细节）；仅在向量降级为全文时就地告警 */}
        {searchMode === 'fulltext' || degradedReason ? (
          <span className="mem-mode-pill mem-mode-pill--down">全文检索（已降级）· 标签限定</span>
        ) : null}
        <button
          className="gov-btn gov-btn--primary"
          type="button"
          disabled={!canWrite}
          title={canWrite ? '新建一条记忆' : readOnlyHint}
          onClick={() => setEditTarget({ memory: null })}
        >+ 新建记忆</button>
      </div>
    </div>
  );

  const renderTable = (): JSX.Element => {
    if (loading) {
      return (
        <div className="gov-tbl-placeholder" role="status">
          <p className="gov-hint" style={{ marginBottom: 10 }}>正在加载记忆与锚点索引…</p>
          {Array.from({ length: 5 }, (_, i) => (
            <div key={i} className="mem-skeleton-row"><span /><span /><span /><span /><span /></div>
          ))}
        </div>
      );
    }
    if (loadError) {
      return (
        <div style={{ padding: 16 }}>
          <Notice tone="danger" title="记忆列表加载失败">
            {loadError}
            {' '}
            <button type="button" className="gov-btn gov-btn--sm gov-btn--primary" onClick={() => void reload()}>重试加载</button>
          </Notice>
        </div>
      );
    }
    if (visible.length === 0) {
      const hasFilter = tab !== 'all' || Boolean(anchor) || Boolean(query) || unresolvedOnly || heatFilter !== undefined;
      return (
        <div className="mem-statebox">
          <div className="mem-statebox__icon"><Icon name="spark" /></div>
          <h3 className="mem-statebox__title">{hasFilter ? '没有符合筛选条件的记忆' : '暂无记忆'}</h3>
          <p className="mem-statebox__desc">
            {hasFilter
              ? (heatFilter
                ? `当前冷热「${heatLabel(heatFilter)}」与 tab / 锚点 / 检索词下没有命中结果。可清除筛选，或新建一条记忆。`
                : '当前锚点、关键词或时间窗口下没有命中结果。可清除筛选，或新建一条记忆。')
              : '把值得长期记住的结论、经验与约束沉淀为记忆。保存后只在记忆页记录统计，不会进入分类页。'}
          </p>
          <div className="mem-statebox__actions">
            {hasFilter ? <button type="button" className="gov-btn" onClick={resetFilters}>清空筛选</button> : null}
            <button
              type="button"
              className="gov-btn gov-btn--primary"
              disabled={!canWrite}
              title={canWrite ? undefined : readOnlyHint}
              onClick={() => setEditTarget({ memory: null })}
            >+ 新建记忆</button>
          </div>
        </div>
      );
    }

    const heatBadge = (m: MemoryListView): JSX.Element | null => {
      const h = m.heat ?? 'unused';
      if (h === 'unused') return null;
      const title = heatTitle(h);
      return (
        <span
          className={`ki-doc-heat-badge ki-heat-${h}`}
          title={title}
          aria-label={title.split('：')[0]}
        >
          {h === 'emerging' ? <span className="ki-doc-heat-dot" aria-hidden="true" /> : null}
          {title.split('：')[0]}
        </span>
      );
    };
    const rowFor = (m: MemoryListView, asCard: boolean): JSX.Element => {
      const ck = memoryChangeKind(m);
      const un = m.unresolved;
      const kwPreview = m.keywords.slice(0, asCard ? 3 : 2);
      const restKw = m.keywords.length - kwPreview.length;
      const kws = (
        <>
          {kwPreview.map((k) => <span key={k} className="mem-kw">{k}</span>)}
          {restKw > 0 ? <span className="mem-kw mem-kw--more" title={m.keywords.join('、')}>+{restKw}</span> : null}
        </>
      );
      const timeKind = (
        <span className={`mem-time-kind ${ck === 'new' ? 'mem-time-kind--new' : 'mem-time-kind--upd'}`}>
          {ck === 'new' ? '新建' : '变更'} · {formatMemoryShortTime(m.updatedAt)}
        </span>
      );
      if (asCard) {
        return (
          <article key={m.id} className="mem-mcard">
            <div className="mem-mcard__top">
              <div className="mem-title-row">
                {heatBadge(m)}
                <button type="button" className="mem-title-btn" title="查看记忆详情" onClick={() => setDetailId(m.id)}>
                  <span className="mem-title-btn__text">{m.title}</span>
                </button>
              </div>
              {m.anchor
                ? <button type="button" className="mem-anchor-btn" title={`按锚点「${m.anchor}」过滤`} onClick={() => applyFilter({ anchor: anchor === m.anchor ? '' : m.anchor })}><span>【{m.anchor}】</span></button>
                : null}
            </div>
            {m.keywords.length > 0 ? <div className="mem-kw-list">{kws}</div> : null}
            <p className="mem-mcard__summary">{m.content}</p>
            <div className="mem-mcard__meta">
              <span>关联 {m.associationTotal} 篇{un > 0 ? `（${un} 未解析）` : ''}</span>
              <span>·</span>
              {timeKind}
              {isView ? <span className="mem-scope-mini" style={{ marginTop: 0 }}>库：{m.scope}</span> : null}
            </div>
            <div className="mem-mcard__foot">
              <button type="button" className="gov-btn gov-btn--sm" onClick={() => setDetailId(m.id)}>详情</button>
              <button type="button" className="gov-btn gov-btn--sm" disabled={!canWrite} title={canWrite ? '编辑记忆' : readOnlyHint} onClick={() => setEditTarget({ memory: m })}>编辑</button>
              <button type="button" className="gov-btn gov-btn--danger-ghost gov-btn--sm" disabled={!canWrite} title={canWrite ? '删除记忆' : readOnlyHint} onClick={() => setDeleteTarget(m)}>删除</button>
            </div>
          </article>
        );
      }
      return (
        <tr key={m.id}>
          <td>
            <div className="mem-title-row">
              {heatBadge(m)}
              <button type="button" className="mem-title-btn" title="查看记忆详情" onClick={() => setDetailId(m.id)}>
                <span className="mem-title-btn__text">{m.title}</span>
              </button>
            </div>
            {isView ? <span className="mem-scope-mini">库：{m.scope}</span> : null}
            <div className="mem-kw-list">{m.keywords.length > 0 ? kws : <span className="gov-hint">无关键词</span>}</div>
          </td>
          <td>
            {m.anchor
              ? <button type="button" className="mem-anchor-btn" title={`按锚点「${m.anchor}」过滤`} onClick={() => applyFilter({ anchor: anchor === m.anchor ? '' : m.anchor })}><span>【{m.anchor}】</span></button>
              : <span className="mem-anchor-none">未设置锚点</span>}
          </td>
          <td><div className="mem-summary" title={m.content}>{m.content}</div></td>
          <td>
            <button type="button" className="mem-link-btn" onClick={() => setDetailId(m.id)}>
              {m.associationTotal > 0 ? `${m.associationTotal} 篇 wiki` : '查看 / 添加'}
            </button>
            <span style={{ display: 'block', marginTop: 4, fontSize: 11, color: un > 0 ? 'var(--ki-color-warning)' : 'var(--ki-color-text-subtle)' }}>
              {un > 0 ? `${un} 个目标未解析` : (m.associationTotal > 0 ? '全部已关联' : '暂无关联')}
            </span>
          </td>
          <td>
            <span className="mem-time-main">{memoryRelTime(m.updatedAt)}</span>
            {timeKind}
          </td>
          <td>
            <div className="mem-actions">
              <button type="button" className="gov-btn gov-btn--ghost gov-btn--sm" onClick={() => setDetailId(m.id)}>详情</button>
              <button type="button" className="gov-btn gov-btn--ghost gov-btn--sm" disabled={!canWrite} title={canWrite ? '编辑记忆' : readOnlyHint} onClick={() => setEditTarget({ memory: m })}>编辑</button>
              <button type="button" className="gov-btn gov-btn--danger-ghost gov-btn--sm" disabled={!canWrite} title={canWrite ? '删除记忆' : readOnlyHint} onClick={() => setDeleteTarget(m)}>删除</button>
            </div>
          </td>
        </tr>
      );
    };

    return (
      <>
        <div className="mem-table-wrap">
          <table className="gov-tbl gov-tbl--mem" aria-label="记忆列表">
            <colgroup>
              <col style={{ width: '25%' }} />
              <col style={{ width: '14%' }} />
              <col style={{ width: '24%' }} />
              <col style={{ width: '12%' }} />
              <col style={{ width: '12%' }} />
              <col style={{ width: '13%' }} />
            </colgroup>
            <thead>
              <tr>
                <th>记忆标题 / 关键词</th>
                <th>记忆锚点</th>
                <th>正文摘要</th>
                <th>关联 wiki</th>
                <th>最近变动</th>
                <th>操作</th>
              </tr>
            </thead>
            <tbody>{pageItems.map((m) => rowFor(m, false))}</tbody>
          </table>
        </div>
        <div className="mem-mcards">{pageItems.map((m) => rowFor(m, true))}</div>
        <div className="gov-card__foot">
          <div className="ki-ds-pager" role="navigation" aria-label="记忆分页">
            <span className="ki-ds-pager__info">{serverSearch ? `命中 ${visible.length} 条` : `共 ${visible.length} 条`}</span>
            <label className="ki-ds-pager__size">
              每页
              <select
                className="gov-select"
                style={{ minWidth: 78, height: 26, fontSize: 12 }}
                value={pageSize}
                onChange={(e) => { setPageSize(Number(e.target.value)); setPage(1); }}
              >
                {[10, 20, 50].map((n) => <option key={n} value={n}>{n} 条</option>)}
              </select>
            </label>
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

  const packModals = (
    <>
      {exportOpen ? (
        <MemoryExportModal
          scope={scope}
          memories={items}
          onClose={() => setExportOpen(false)}
          onExported={() => { void reload({ silent: true }); }}
        />
      ) : null}
      {importOpen ? (
        <MemoryImportModal
          scope={scope}
          existing={items}
          onClose={() => setImportOpen(false)}
          onImported={() => { void reload({ silent: true }); }}
        />
      ) : null}
    </>
  );

  const deleteModal = deleteTarget ? createPortal(
    <div
      className="gov-modal-mask"
      onClick={(e) => { if (e.target === e.currentTarget && !busy) setDeleteTarget(null); }}
    >
      <div className="gov-modal" role="dialog" aria-modal="true" aria-label="删除记忆确认">
        <div className="gov-modal__head">
          <span>删除记忆</span>
          <button type="button" className="gov-btn gov-btn--ghost gov-btn--sm" aria-label="关闭" disabled={busy} onClick={() => setDeleteTarget(null)}>✕</button>
        </div>
        <div className="gov-modal__body">
          <p style={{ margin: 0, fontSize: 14, color: 'var(--ki-color-text)' }}>
            确认删除记忆 <strong>「{deleteTarget.title}」</strong>？
          </p>
          <div className="gov-rowbox" style={{ display: 'flex', flexWrap: 'wrap', gap: 8, fontSize: 12, color: 'var(--ki-color-text-muted)' }}>
            <span>ID：<code>{deleteTarget.id}</code></span>
            <span>锚点：{deleteTarget.anchor}</span>
            <span>关联 wiki：{deleteTarget.associationTotal} 篇</span>
          </div>
          <div className="gov-infobar" style={{ fontSize: 12, color: 'var(--ki-color-text-muted)', background: 'var(--ki-color-bg-muted)', padding: '8px 10px', borderRadius: 'var(--ki-radius-sm)' }}>
            删除后移入回收站（可恢复）；记忆总数与变动记录在本页更新，<strong>「分类」页计数、新增/变更统计与红点均不受影响</strong>。
          </div>
        </div>
        <div className="gov-modal__foot">
          <button type="button" className="gov-btn" disabled={busy} onClick={() => setDeleteTarget(null)}>取消</button>
          <button type="button" className="gov-btn mem-btn-danger-solid" disabled={busy} onClick={() => void confirmDelete()}>
            {busy ? '删除中…' : '确认移入回收站'}
          </button>
        </div>
      </div>
    </div>,
    document.body,
  ) : null;

  const searchWiki = useCallback(async (q: string): Promise<WikiCandidate[]> => listWikiCandidates(scope, q), [scope]);

  const anchorNames = useMemo(() => anchors.map((a) => a.name), [anchors]);

  return (
    <div className="gov-page mem-page">
      {header}
      {hasNotices ? notices : null}

      {/* 页内分段：记忆列表 | 上下文预览 | 本地工作空间（2026-12-25 新增） */}
      <div className="ki-segmented ki-page-tabs mem-tabs" role="tablist" aria-label="记忆页视图">
        <button
          type="button"
          role="tab"
          aria-selected={pane === 'list'}
          tabIndex={pane === 'list' ? 0 : -1}
          onClick={() => setPane('list')}
        >记忆列表<span className="mem-tabs__count" aria-hidden="true">{items.length}</span></button>
        <button
          type="button"
          role="tab"
          aria-selected={pane === 'context'}
          tabIndex={pane === 'context' ? 0 : -1}
          onClick={() => setPane('context')}
        >上下文预览</button>
        <button
          type="button"
          role="tab"
          aria-selected={pane === 'mapping'}
          tabIndex={pane === 'mapping' ? 0 : -1}
          onClick={() => setPane('mapping')}
        >本地工作空间{mappingCount !== null ? <span className="mem-tabs__count" aria-hidden="true">{mappingCount}</span> : null}</button>
      </div>

      <div className="mem-pane" role="tabpanel" aria-label="记忆列表" hidden={pane !== 'list'}>
      {statsHead}
      {toolbar}
      {filterChips.length > 0 ? (
        <div className="mem-filter-chips">
          {filterChips.map((c) => (
            <button
              key={c.key}
              type="button"
              className="mem-filter-chip"
              title="点击移除此筛选"
              onClick={() => {
                if (c.key === 'anchor') applyFilter({ anchor: '' });
                else if (c.key === 'query') applyFilter({ query: '' });
                else if (c.key === 'unresolved') applyFilter({ unresolvedOnly: false });
                else if (c.key === 'heat') { setHeatFilter(undefined); setPage(1); }
              }}
            >{c.label} <span aria-hidden="true">×</span></button>
          ))}
          {filterChips.length > 1 ? <button type="button" className="gov-btn gov-btn--ghost gov-btn--sm" onClick={resetFilters}>清空筛选</button> : null}
        </div>
      ) : null}

      <div className="gov-card" id="memTableRegion" aria-live="polite">
        {renderTable()}
      </div>

      <p className="gov-hint" style={{ margin: 0 }}>
        记忆独立管理：列表、总数、新增/变更统计与变动留痕只在「记忆」页记录，不进入「分类」页；记忆在普通语义搜索中仍可被召回。
      </p>
      </div>

      {pane === 'context' ? (
        <MemoryContextPreview
          scope={scope}
          isView={isView}
          readOnly={!canWriteCap || authStatus === 'loading'}
          onSwitchPhysical={() => { const physical = (scopeListData?.scopes ?? []).find((s) => s.scope); if (physical) setScope(physical.scope); }}
        />
      ) : null}

      {pane === 'mapping' ? (
        <MemoryMappingPanel scope={scope} isView={isView} onCountChange={setMappingCount} />
      ) : null}

      {/* 详情打开即计数（POST /api/governance/memories/:id/use，S-04）；失败静默不影响查看 */}
      {detailMemory ? <MemoryViewedBeacon scopePath={detailMemory.scope || scope} memoryId={detailMemory.id} onViewed={() => void reload({ silent: true, q: activeQuery, anchor: activeAnchor })} /> : null}
      {detailMemory ? (
        <MemoryDetailDrawer
          memory={detailMemory}
          canWrite={canWrite}
          isView={isView}
          onClose={() => setDetailId(null)}
          onEdit={(m) => setEditTarget({ memory: m })}
          onDelete={(m) => setDeleteTarget(m)}
          onOpenWiki={(group, relation, member) => {
            const params = new URLSearchParams({ scope: member ?? scope, group, relation });
            setDetailId(null);
            navigate(`/browse?${params.toString()}`);
          }}
          onHintUnresolved={(group, relation) => {
            toast.push({ tone: 'info', text: `目标「${group} / ${relation}」尚未导入当前库；关联已保留，导入后可恢复解析`, autoDismiss: true });
          }}
        />
      ) : null}

      {editTarget ? (
        <MemoryEditDrawer
          memory={editTarget.memory}
          scope={scope}
          isView={isView}
          anchorSuggestions={anchorNames}
          onSearchWiki={searchWiki}
          onClose={() => setEditTarget(null)}
          onSubmit={handleCreateOrUpdate}
        />
      ) : null}

      {activityOpen ? (
        <MemoryActivityDrawer
          activities={activities}
          isView={isView}
          onClose={() => setActivityOpen(false)}
          onOpenMemory={(id) => {
            setActivityOpen(false);
            if (items.some((m) => m.id === id)) setDetailId(id);
            else toast.push({ tone: 'info', text: '该记忆已删除，暂无详情可看', autoDismiss: true });
          }}
        />
      ) : null}

      {packModals}
      {deleteModal}
    </div>
  );
}

export default MemoryPage;
