/**
 * SearchPage.tsx —— 语义搜索（ki-search-form + ki-qr-item 结果）
 *
 * 调 ki_search（include_original: true；不传 tags 即不过滤）→ 原文内容 + Group 路径。
 */

import { useState, useEffect, useRef, useCallback, useMemo } from 'react';
import '@/styles/memory-search.css';
import { Link, useSearchParams } from 'react-router-dom';
import { useScope } from '@/lib/scopeContext';
import { kiGetModuleInfo, kiSearch, type MemorySearchHit, type SearchSource } from '@/api/mcpClient';
import { fetchTags, getSearchConfig } from '@/api/httpApi';
import { useDocList, useVectorAvailability, vectorAvailabilityHint } from '@/lib/hooks';
import { ModuleDrawer } from '@/components/ModuleDrawer';
import { GroupTreePanel, type DirectoryScrollPosition } from '@/components/GroupTreePanel';
import { ChatToggleButton } from '@/chat/ChatToggleButton';
import { resolveDocumentLink, type DocumentView } from '@/lib/documentLinks';
import { groupPathSegment } from '@/lib/groupTree';
import { scopeError } from '@/lib/validators';
import { highlightMatch, makeSearchSnippet } from '@/lib/searchText';
import { dedupeSearchHistory, removeSearchHistoryEntry, upsertSearchHistory } from '@/lib/searchHistory';
import { cleanSearchUrl } from '@/lib/searchUrlCleanup';
import { readDocHighlight, writeDocHighlight } from '@/lib/searchPrefs';
import { searchDurationLabel } from '@/lib/searchDuration';
import { decideDocHighlight } from '@/lib/searchHighlight';
import {
  isSearchLimitOutOfRange,
  normalizeSearchLimit,
  parseSearchLimit,
  stepSearchLimit,
  SEARCH_LIMIT_DEFAULT,
  SEARCH_LIMIT_MAX,
  SEARCH_LIMIT_MIN,
  SEARCH_LIMIT_STEP,
} from '@/lib/searchLimit';

/**
 * Threshold 滑块上限。
 *
 * 多库 / 视图的分数是「语义相似度 + 字面分 ÷ 100」，常见 `0.5 ~ 1.5`（复制原文能到 4+）；
 * 单库是名次基的融合分，常规上限 `2/61 ≈ 0.033`。上限取 1 覆盖两者：
 * 多库能把弱相关（<0.6）筛掉，单库也够用。
 * 早期上限是 0.2（当时分数只有 0.0x），改算法后会让滑块永远不起作用。
 */
const THRESHOLD_MAX = 1;
/**
 * Threshold 步进（滑块与 −/+ 按钮共用）。
 *
 * 取 0.01 而不是 0.05：单库常规区间只有 `0.016 ~ 0.033`，0.05 的刻度下**任何非零值都会清空结果**；
 * 0.01 让单库能设 0.01 / 0.02 / 0.03，同时多库拖到 0.6 也只是多按几次 +。
 */
const THRESHOLD_STEP = 0.01;
const QUERY_TIMEOUT_MIN_SECONDS = 0.001;
const QUERY_TIMEOUT_MAX_SECONDS = 60;

/** 步进调整 threshold：clamp 到 [0, MAX]，toFixed 防浮点漂移 */
const stepThreshold = (cur: number, dir: 1 | -1): number => {
  const next = Math.round((cur + dir * THRESHOLD_STEP) * 1000) / 1000;
  return Math.min(THRESHOLD_MAX, Math.max(0, next));
};

interface Result {
  /**
   * 该命中实际所属的知识库（REQ-20261104-003）。
   * 多 scope / 视图检索时后端逐条回填；单库模式缺省。
   */
  scope?: string;
  group?: string;
  relation?: string;
  score?: number;
  original?: string;
  /** true 时 original 为完整 local KB 原文；false 时 original 仅是命中 chunk 回退。 */
  originalRetrieved?: boolean;
  /** 向量文档内容 */
  content?: string;
  /** 命中向量对应的标签（多 tag 文档去重后仅其一） */
  tag?: string;
  /** 文档级自定义标签全量（后端反查 relations-cache relation.tags） */
  tags?: string[];
  /** 向量数据标识（doc id） */
  memoryId?: string;
  /**
   * 导入源相对路径（后端 `SearchHit.sourcePath`，与 DocItem.path 同源）。
   * 超过 doc/list 500 条上限的文档在 `docData.docs` 里查不到，用它兜底。
   */
  sourcePath?: string;
}

/** 记忆分区条目（来自 SearchResult.memories，REQ-20261225-003 · S-01）：只展示 title / 锚点 / 正文 */
type MemHit = MemorySearchHit;

interface SearchHistoryEntry {
  query: string;
  mode: 'hybrid' | 'fulltext';
  /** 空数组 = 不传 tags = 不过滤（全部文档）。 */
  selectedTags: string[];
  threshold: number;
  limit: number;
  timeout?: number;
  savedAt: number;
}

const SEARCH_HISTORY_LIMIT = 10;

function searchHistoryKey(scope: string): string {
  return `ki-search-history:${encodeURIComponent(scope)}`;
}

function readSearchHistory(scope: string): SearchHistoryEntry[] {
  try {
    const raw = localStorage.getItem(searchHistoryKey(scope));
    const parsed: unknown = raw ? JSON.parse(raw) : [];
    if (!Array.isArray(parsed)) return [];
    const valid = parsed.filter((item): item is SearchHistoryEntry => {
      if (!item || typeof item !== 'object') return false;
      const entry = item as Partial<SearchHistoryEntry>;
      return typeof entry.query === 'string'
        && entry.query.trim().length > 0
        && (entry.mode === 'hybrid' || entry.mode === 'fulltext')
        && Array.isArray(entry.selectedTags)
        && entry.selectedTags.every((tag) => typeof tag === 'string')
        && typeof entry.threshold === 'number'
        && Number.isFinite(entry.threshold)
        && entry.threshold >= 0
        && entry.threshold <= THRESHOLD_MAX
        && typeof entry.limit === 'number'
        && Number.isInteger(entry.limit)
        && entry.limit > 0
        && typeof entry.savedAt === 'number'
        && Number.isFinite(entry.savedAt)
        && (entry.timeout === undefined || (typeof entry.timeout === 'number' && Number.isFinite(entry.timeout) && entry.timeout >= QUERY_TIMEOUT_MIN_SECONDS && entry.timeout <= QUERY_TIMEOUT_MAX_SECONDS));
    });
    // 归一化：修复前的老数据可能同 query 存了两条（混合 / 全文各一），读取即收敛成一条。
    return dedupeSearchHistory(valid).slice(0, SEARCH_HISTORY_LIMIT);
  } catch {
    return [];
  }
}

function writeSearchHistory(scope: string, entries: SearchHistoryEntry[]): boolean {
  try {
    localStorage.setItem(searchHistoryKey(scope), JSON.stringify(entries.slice(0, SEARCH_HISTORY_LIMIT)));
    return true;
  } catch {
    return false;
  }
}

export function SearchPage(): JSX.Element {
  const { scope, setScope } = useScope();
  const activeScopeRef = useRef(scope);
  activeScopeRef.current = scope;
  const [searchParams, setSearchParams] = useSearchParams();
  const requestedScope = searchParams.get('scope');
  const requestedScopeApplied = useRef(false);
  useEffect(() => {
    if (requestedScopeApplied.current) return;
    requestedScopeApplied.current = true;
    if (requestedScope && !scopeError(requestedScope) && requestedScope !== scope) {
      setScope(requestedScope);
    }
  }, [requestedScope, scope, setScope]);
  const [query, setQuery] = useState('');
  const [threshold, setThreshold] = useState(0);
  /** undefined 表示默认配置尚未读取；此时不传 timeout，避免硬编码值覆盖服务端配置。 */
  const [queryTimeout, setQueryTimeout] = useState<string | undefined>();
  const [queryTimeoutStatus, setQueryTimeoutStatus] = useState<'loading' | 'ready' | 'error'>('loading');
  const queryTimeoutTouched = useRef(false);
  /** 返回条数输入框的原始字符串：允许录入中间态（空 / 超范围），只在失焦与检索时归一化。 */
  const [limit, setLimit] = useState(String(SEARCH_LIMIT_DEFAULT));
  /** 越界时标红：失焦会把 5000 改写成 1000，不给可见信号就成了静默改写（空串不算越界）。 */
  const limitOutOfRange = isSearchLimitOutOfRange(limit);
  const [fullTextOnly, setFullTextOnly] = useState(false);
  /**
   * 向量能力可用性（windows 4e9d624 的能力，合并 66c3c19 时随 hooks.ts 丢失，2026-10-29 接回）：
   * 不可用时**强制全文**，阈值 / 超时等只在混合检索下生效的控件一并置灰 —— 否则是"能调但不生效"。
   */
  const vectorAvailability = useVectorAvailability();
  const vectorAvailable = vectorAvailability.status === 'available';
  /**
   * 生效模式 = 用户手选全文 **或** 向量不可用。
   * ★ 派生而非覆盖 state：探测恢复后自动回到用户原来的选择（`fullTextOnly` 未被改写）。
   * ★ 不得用它替换 `decideDocHighlight` 的入参：那里的判据是**结果属性**（resultMode /
   *   degradeReason），与"当前选择"不同语义（见下方原注释）。
   */
  const effectiveFullTextOnly = fullTextOnly || !vectorAvailable;
  const [loading, setLoading] = useState(false);
  const [results, setResults] = useState<Result[] | null>(null);
  /** 记忆分区（REQ-20261225-003）：与 results 同一次检索返回；source=wiki 时为空数组 */
  const [memories, setMemories] = useState<MemHit[]>([]);
  /** 记忆命中候选池总数（被 memory_limit 截断时 > memories.length） */
  const [memoryTotal, setMemoryTotal] = useState<number | undefined>(undefined);
  /** 检索来源：all（默认，wiki + 记忆）/ wiki / memory */
  const [source, setSource] = useState<SearchSource>('all');
  /** 与当前结果绑定的查询词/模式；输入框清空或修改后，结果仍保持原查询的高亮口径。 */
  const [resultQuery, setResultQuery] = useState('');
  const [resultMode, setResultMode] = useState<'hybrid' | 'fulltext' | null>(null);
  /**
   * 混合检索「文档内高亮」开关（REQ-20261014-003 R2）：纯展示偏好 —— 只影响点开文档后的
   * 正文高亮，不进入检索请求；默认开，用户意图持久化（不进 URL：分享链接不该替接收者决定）。
   */
  const [docHighlight, setDocHighlight] = useState<boolean>(() => readDocHighlight());
  const [total, setTotal] = useState(0);
  /**
   * 本次检索耗时（REQ-20261202-002）：服务端纯后端耗时优先，取不到时用前端计时兜底。
   * ★ 两个 state 分开存而不是合成一个数字：兜底值含网络往返，口径不同，
   *   展示时要标出来（见 `lib/searchDuration.ts`），否则会拿含网络的时间冒充后端耗时。
   */
  const [durationServerMs, setDurationServerMs] = useState<number | null>(null);
  const [durationFallbackMs, setDurationFallbackMs] = useState<number | null>(null);
  /**
   * ★ 必须单独记「数字属于哪一次检索」，不能直接用 `loading` 当判据：
   *   `setDurationServerMs()` 与 `finally` 里的 `setLoading(false)` 在 React 18 自动批处理下
   *   **合并成一次 render**，此时读到的 `loading` 仍是**上一轮**的 `true` ——
   *   结果是「耗时永远不显示」，而单测（纯函数）发现不了这个时序问题。
   *   用「已落地轮次」与「当前轮次」比较，才不依赖渲染时序。
   */
  const [durationTick, setDurationTick] = useState(0);
  const [settledTick, setSettledTick] = useState(-1);
  /**
   * 轮次号的**同步**计数器。
   *
   * ★ 不能写 `const thisTick = durationTick + 1`：`durationTick` 是渲染时捕获的快照，
   *   同一渲染周期内 `run()` 被调用两次（用户快速双击，此时按钮还没 disabled）会算出
   *   **同一个**轮次号，两次请求落地都标记成同一轮 → 先到的耗时配上后到的结果。
   *   ref 同步递增不会，两次必然拿到不同号。
   */
  const durationTickRef = useRef(0);
  const durationLabel = useMemo(
    () => searchDurationLabel({
      serverDurationMs: durationServerMs,
      fallbackDurationMs: durationFallbackMs,
      settled: settledTick === durationTick,
    }),
    [durationServerMs, durationFallbackMs, durationTick, settledTick],
  );
  const [error, setError] = useState<string | null>(null);
  /** 错误码（如 VECTOR_DIMENSION_MISMATCH）：与导入页共用同一判定口径，不再靠错误串猜 */
  const [errorCode, setErrorCode] = useState<string | null>(null);
  const [viewing, setViewing] = useState<DocumentView | null>(null);
  const directoryScrollRef = useRef<DirectoryScrollPosition | null>(null);
  const [history, setHistory] = useState<DocumentView[]>([]);
  const [forwardHistory, setForwardHistory] = useState<DocumentView[]>([]);
  const [readerFullscreen, setReaderFullscreen] = useState(false);
  const [readerOutlineCollapsed, setReaderOutlineCollapsed] = useState(true);
  /** O1：本次查询降级为关键词检索时的原因；null 表示语义检索正常（分数为混合 RRF 口径） */
  const [degradeReason, setDegradeReason] = useState<string | null>(null);
  /** 本次被跳过的 scope（strict 未注册 / 无向量 Collection / 单成员检索失败）：不展示即静默漏召回 */
  const [skippedScopes, setSkippedScopes] = useState<{ scope: string; reason: string }[]>([]);
  /** 本次实际检索的库（多 scope / 视图时后端给 scopes；单库为空） */
  const [searchedScopes, setSearchedScopes] = useState<string[]>([]);
  /**
   * 返回结果按来源库计数（后端 `matchedByScope`）。
   *
   * ★ 为什么必须展示：跨库合并是"每库取 limit 条候选 → 平铺 → 按分数全局截断"，
   *   单个高分库完全可能吃满全部名额。没有这行汇总时，用户只看到 10 条结果，
   *   无法知道"12 个库里只有 1 个库有命中"，会误判成"其他库没内容"。
   */
  const [matchedByScope, setMatchedByScope] = useState<{ scope: string; count: number }[]>([]);
  /**
   * 本次检索了但零命中的库（仅多库 / 视图有值）。
   *
   * ★ 要排掉已被 `skippedScopes` 上报的库：那类库是"压根没查成"（未注册 / 缺向量集合 /
   *   单成员检索失败），已经在上面那条提示里说明；再算进"无命中"会让同一个库
   *   以两种原因各出现一次，读者反而分不清是没内容还是没查。
   */
  const emptySearchedScopes = useMemo(() => {
    if (searchedScopes.length <= 1) return [];
    const skippedSet = new Set(skippedScopes.map((s) => s.scope));
    return searchedScopes.filter(
      (s) => !skippedSet.has(s) && !matchedByScope.some((m) => m.scope === s),
    );
  }, [searchedScopes, matchedByScope, skippedScopes]);

  /**
   * 「文档内高亮」决策（REQ-20261014-003 §0.1）——判据集中在 `lib/searchHighlight.ts`（可单测），
   * 这里只把**结果属性**喂进去：`resultMode` / `degradeReason` 都在检索完成时写入
   * （run 内 setResultMode / setDegradeReason），是"当前结果"的属性。
   * **不得改用 `fullTextOnly`**（模式按钮的选择态，点了就变，会让"搜完混合 → 点全文不重搜"
   * 时开关与列表错位）。
   */
  const {
    listHighlight,
    docHighlightQuery,
    switchDisabled: docHighlightSwitchDisabled,
    autoScroll: docHighlightAutoScroll,
  } = decideDocHighlight({
    resultMode,
    degraded: degradeReason !== null,
    switchOn: docHighlight,
    query: resultQuery,
  });

  /** 切换「文档内高亮」：纯展示偏好 —— 只写 state + localStorage，**不重跑检索**（R2 / N3） */
  const toggleDocHighlight = useCallback((): void => {
    if (docHighlightSwitchDisabled) return;
    const next = !docHighlight;
    setDocHighlight(next);
    writeDocHighlight(next);
  }, [docHighlight, docHighlightSwitchDisabled]);
  /** 供「清空」后把焦点交还输入框，用户可直接打下一次查询 */
  const inputRef = useRef<HTMLInputElement>(null);

  // Tag 过滤
  const [availableTags, setAvailableTags] = useState<string[]>([]);
  const [selectedTags, setSelectedTags] = useState<string[]>([]);
  const [recentSearches, setRecentSearches] = useState<SearchHistoryEntry[]>([]);
  const [historyScope, setHistoryScope] = useState<string | null>(null);
  const [historyStorageWarning, setHistoryStorageWarning] = useState('');
  const { data: docData } = useDocList(scope);

  useEffect(() => {
    // 地址栏清理：旧版检索参数（q/mode/tags/… 已不再消费）+ 切 scope 后失效的 scope 参数。
    // 判据与例外见 lib/searchUrlCleanup —— 跨页深链（scope 与当前一致）必须保留。
    const cleaned = cleanSearchUrl(searchParams.toString(), scope);
    if (cleaned !== null) setSearchParams(new URLSearchParams(cleaned), { replace: true });
    setHistoryScope(scope);
    setRecentSearches(readSearchHistory(scope));
    setHistoryStorageWarning('');
    setResults(null);
    setMemories([]);
    setMemoryTotal(undefined);
    setTotal(0);
    setResultQuery('');
    setResultMode(null);
    setError(null);
    setErrorCode(null);
    setDegradeReason(null);
    setSkippedScopes([]);
    // 耗时也必须清：否则切库后旧库的「耗时 X」会跟着新库的空态一起显示
    setDurationServerMs(null);
    setDurationFallbackMs(null);
    setSettledTick(-1);
    // 同时推进轮次：切库前那个在途请求回来时，settledTick 会与新的 durationTick 不符而被丢弃，
    // 否则它的耗时会挂到新库的空态上（结果本身已由 activeScopeRef 拦掉，耗时不能漏网）
    durationTickRef.current += 1;
    setDurationTick(durationTickRef.current);
    setViewing(null);
    setHistory([]);
    setForwardHistory([]);
    setReaderFullscreen(false);
    setReaderOutlineCollapsed(true);
  }, [scope]);

  /** 手动打开搜索结果是新的导航起点。 */
  const openDocument = useCallback((doc: DocumentView, preserveDirectoryPosition = false): void => {
    if (!preserveDirectoryPosition) directoryScrollRef.current = null;
    setHistory([]);
    setForwardHistory([]);
    setViewing(doc);
  }, []);

  const closeDocument = useCallback((): void => {
    setHistory([]);
    setForwardHistory([]);
    setReaderFullscreen(false);
    setReaderOutlineCollapsed(true);
    setViewing(null);
  }, []);

  /** 返回搜索结果抽屉中的上一级本地文档。 */
  const goBack = useCallback((): void => {
    const previous = history[history.length - 1];
    if (!previous) return;
    setHistory((prev) => prev.slice(0, -1));
    if (viewing) setForwardHistory((prev) => [...prev, viewing]);
    setViewing(previous);
  }, [history, viewing]);

  /** 前进到搜索结果抽屉中最近一次返回前的文档。 */
  const goForward = useCallback((): void => {
    const next = forwardHistory[forwardHistory.length - 1];
    if (!next) return;
    setForwardHistory((prev) => prev.slice(0, -1));
    if (viewing) setHistory((prev) => [...prev, viewing]);
    setViewing(next);
  }, [forwardHistory, viewing]);

  /** 搜索结果抽屉也支持复用 Browse 页的本地文档链接解析。 */
  const handleLocalLink = useCallback((href: string): boolean => {
    const target = resolveDocumentLink(href, viewing?.path, viewing?.group, docData?.docs ?? []);
    if (!target) return false;
    if (viewing) setHistory((prev) => [...prev, viewing]);
    setForwardHistory([]);
    setViewing({
      module: target.name,
      group: target.group,
      path: target.path,
      highlightQuery: viewing?.highlightQuery,
    });
    return true;
  }, [docData?.docs, viewing]);

  useEffect(() => {
    let cancelled = false;
    const refreshTags = (): void => {
      fetchTags(scope).then((res) => {
        if (!cancelled && res.ok) setAvailableTags(res.tags.map((t) => t.tag));
      }).catch(() => {});
    };
    const onImportCompleted = (event: Event): void => {
      if ((event as CustomEvent<{ scope: string }>).detail?.scope === scope) refreshTags();
    };
    refreshTags();
    window.addEventListener('ki-import-completed', onImportCompleted);
    return () => { cancelled = true; window.removeEventListener('ki-import-completed', onImportCompleted); };
  }, [scope]);

  useEffect(() => {
    let cancelled = false;
    getSearchConfig().then((res) => {
      if (cancelled || queryTimeoutTouched.current) return;
      if (res.ok && Number.isFinite(res.timeout) && res.timeout > 0) {
        setQueryTimeout(String(res.timeout));
        setQueryTimeoutStatus('ready');
      } else {
        setQueryTimeoutStatus('error');
      }
    }).catch(() => {
      if (!cancelled && !queryTimeoutTouched.current) setQueryTimeoutStatus('error');
    });
    return () => { cancelled = true; };
  }, []);

  const run = async (modeOverride?: 'fulltext', replay?: SearchHistoryEntry): Promise<void> => {
    const searchQuery = replay?.query ?? query.trim();
    if (!searchQuery) return;
    /**
     * ★ 把 `effectiveFullTextOnly` 放在**最外层**：历史重放（`replay.mode`）是用户过去的意图，
     *   向量不可用时继续按 hybrid 发请求只会必然失败/降级 —— 强制走全文比"照旧撞墙"好。
     *   可用时行为与改动前完全一致（replay.mode > modeOverride > 手选开关）。
     */
    const searchMode = effectiveFullTextOnly ? 'fulltext' : (replay?.mode ?? modeOverride ?? 'hybrid');
    const searchScope = scope;
    const historyTags = replay?.selectedTags ?? selectedTags;
    const searchThreshold = replay?.threshold ?? threshold;
    const searchLimit = replay?.limit ?? parseSearchLimit(limit);
    // 未手动调整时不发送覆盖值，让服务端每次使用最新配置；手动调整后才发送请求级 timeout。
    const timeout = replay
      ? replay.timeout
      : queryTimeoutTouched.current && queryTimeout !== undefined
        ? Number(queryTimeout)
        : undefined;
    if (timeout !== undefined && (!Number.isFinite(timeout) || timeout < QUERY_TIMEOUT_MIN_SECONDS || timeout > QUERY_TIMEOUT_MAX_SECONDS)) {
      setError(`Timeout 必须是 ${QUERY_TIMEOUT_MIN_SECONDS}-${QUERY_TIMEOUT_MAX_SECONDS} 秒之间的数字`);
      return;
    }
    // 检索态**不写 URL**（2026-10-14 用户裁决）：输入框清空时地址栏不留 q，刷新即重置为干净的当页页面。
    // 想复用上次查询用下面的「最近检索」（localStorage，按 scope 分桶）。
    setLoading(true);
    setError(null);
    setErrorCode(null);
    setResults(null);
    setDegradeReason(null);
    setSkippedScopes([]);
    setSearchedScopes([]);
    setMatchedByScope([]);
    setDurationServerMs(null);
    setDurationFallbackMs(null);
    // 开始新一轮：把上一轮的落地标记作废，避免旧耗时跟着新结果一起显示
    const thisTick = durationTickRef.current + 1;
    durationTickRef.current = thisTick;
    setDurationTick(thisTick);
    // 前端兜底计时：只在服务端没回执时用到（超时 / 断网），口径含网络往返
    const startedAt = performance.now();
    const recordFallback = (): void => {
      setDurationFallbackMs(Math.max(1, Math.round(performance.now() - startedAt)));
    };
    try {
      /**
       * Tag 过滤语义：选中具体 tag 时精确过滤，"全部"时**不传 tags**（= 不过滤）。
       *
       * ★ 不要再回填 `['ki-search']`（FIX-4 / REQ-20261130-001 已取消内置 tag）：
       *   内容向量不再写 `ki-search`，按它过滤必然 0 条——表现为"查什么都搜不到"，
       *   而服务端仍返回 ok:true，页面看不出异常（曾经的真实故障）。
       */
      const searchTags = historyTags.length > 0
        ? historyTags
        : [];
      const res = await kiSearch(searchQuery, {
        scope: searchScope,
        tags: searchTags,
        threshold: searchMode === 'fulltext' ? undefined : searchThreshold || undefined,
        limit: searchLimit,
        mode: searchMode,
        ...(source !== 'all' ? { source } : {}),
        ...(timeout !== undefined ? { timeout } : {}),
      });
      if (activeScopeRef.current !== searchScope) return;
      // 后端业务层错误（如向量库锁定 / 维度不匹配）
      if ((res as Record<string, unknown>).ok === false) {
        const errMsg = (res as Record<string, unknown>).error as string | undefined;
        setError(errMsg ?? '搜索服务暂不可用');
        setErrorCode((res.code as string | undefined) ?? null);
        // 失败也带耗时（REQ-20261202-002 R3）：服务端跑完了才有数字，没给就走兜底
        setDurationServerMs(typeof res.durationMs === 'number' ? res.durationMs : null);
        if (typeof res.durationMs !== 'number') recordFallback();
        return;
      }
      setDurationServerMs(typeof res.durationMs === 'number' ? res.durationMs : null);
      // 老版本服务端不下发 durationMs：改用前端计时，并在文案里标明「含网络」的口径差异
      if (typeof res.durationMs !== 'number') recordFallback();
      const hits = (res.results ?? []) as Result[];
      setResults(hits);
      setTotal(hits.length);
      const memHits = Array.isArray(res.memories) ? (res.memories as MemHit[]) : [];
      setMemories(memHits);
      setMemoryTotal(typeof res.memoryTotal === 'number' ? res.memoryTotal : undefined);
      setResultQuery(searchQuery);
      setResultMode(searchMode);
      const historyEntry: SearchHistoryEntry = {
        query: searchQuery,
        mode: searchMode,
        selectedTags: [...historyTags],
        threshold: searchThreshold,
        limit: searchLimit,
        ...(timeout !== undefined ? { timeout } : {}),
        savedAt: Date.now(),
      };
      const previous = readSearchHistory(searchScope);
      // 同 query + 同标签即同一条记录（模式不参与身份），保留最近一次执行 —— 详见 lib/searchHistory.ts。
      const nextHistory = upsertSearchHistory(historyEntry, previous, SEARCH_HISTORY_LIMIT);
      const historySaved = writeSearchHistory(searchScope, nextHistory);
      if (activeScopeRef.current === searchScope) {
        setRecentSearches(nextHistory);
        setHistoryScope(searchScope);
        setHistoryStorageWarning(historySaved ? '' : '搜索已完成，但浏览器无法保存本地检索历史。');
      }
      // O1：降级时后端返回 BM25 原始分（量级可达几十），与混合 RRF 分（~0.01–0.03）
      // 不可比，必须显式提示，否则用户只会看到分数"无故暴涨"。
      setDegradeReason(
        res.degraded === true ? (res.degradedReason ?? '查询向量计算失败') : null,
      );
      setSkippedScopes(Array.isArray(res.skipped) ? res.skipped : []);
      setSearchedScopes(Array.isArray(res.scopes) ? res.scopes : []);
      setMatchedByScope(Array.isArray(res.matchedByScope) ? res.matchedByScope : []);
    } catch (e) {
      if (activeScopeRef.current === searchScope) {
        setError((e as Error).message);
        // 请求本身失败（工具超时 / 网络断开）：服务端可能从未回执，只能用前端计时
        recordFallback();
      }
    } finally {
      setLoading(false);
      // 标记「本轮耗时已落地」，与渲染时序无关（见 durationTick 的注释）
      if (activeScopeRef.current === searchScope) setSettledTick(thisTick);
    }
  };

  const replaySearch = (entry: SearchHistoryEntry): void => {
    setQuery(entry.query);
    setSelectedTags([...entry.selectedTags]);
    setThreshold(entry.threshold);
    // 历史条目来自 localStorage，可能被手改过（校验只要求正整数）：
    // 重放前先归一，避免输入框显示 5000 而实际只返回 1000 的错位
    const replayLimit = normalizeSearchLimit(entry.limit);
    setLimit(String(replayLimit));
    setFullTextOnly(entry.mode === 'fulltext');
    setQueryTimeout(entry.timeout === undefined ? undefined : String(entry.timeout));
    queryTimeoutTouched.current = entry.timeout !== undefined;
    setQueryTimeoutStatus('ready');
    void run(undefined, replayLimit === entry.limit ? entry : { ...entry, limit: replayLimit });
  };

  // ★ 「带 `q` 进来自动重跑一次」的 URL 恢复逻辑已于 2026-10-14 删除（用户裁决：检索态不进 URL、
  //   刷新重置当页）。旧链接的 `q` 等参数由上面的 cleanSearchUrl 清掉，不再触发检索。

  const removeRecentSearch = (entry: SearchHistoryEntry): void => {
    const next = removeSearchHistoryEntry(entry, recentSearches);
    const historySaved = writeSearchHistory(scope, next);
    setRecentSearches(next);
    setHistoryStorageWarning(historySaved ? '' : '无法更新本地检索历史，请检查浏览器存储设置。');
  };

  const clearRecentSearches = (): void => {
    const historySaved = writeSearchHistory(scope, []);
    setRecentSearches([]);
    setHistoryStorageWarning(historySaved ? '' : '无法清除浏览器中的检索历史，请检查浏览器存储设置。');
  };

  /** 只清空搜索输入，保留当前结果列表，方便用户继续查看或复制结果。 */
  const clearAll = (): void => {
    setQuery('');
    inputRef.current?.focus();
  };

  const toggleTag = (tag: string): void => {
    setSelectedTags((prev) => prev.includes(tag) ? prev.filter((t) => t !== tag) : [...prev, tag]);
  };

  return (
    <>
      <div className="ki-page-head">
        <div>
          {/* 向量不可用时实际只走全文，页头说明必须跟着变，否则与降级后的行为自相矛盾 */}
          <p>{vectorAvailable ? '向量 + BM25 混合检索 · 原文内容 + Group 路径' : '全文检索（BM25）· 原文内容 + Group 路径'}</p>
        </div>
      </div>

      {/* 搜索表单 */}
      <form
        className="ki-search-form"
        onSubmit={(e) => {
          e.preventDefault();
          void run();
        }}
      >
        <div className="ki-search-bar">
          <input
            ref={inputRef}
            className="ki-search-input"
            placeholder="输入自然语言查询，如：告警收敛策略是什么？"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            autoComplete="off"
            data-ki-search-input
            aria-label="语义搜索"
          />
          {/* type="button" 必须显式：位于 form 内，缺省为 submit 会误触发搜索。
              loading 时禁用：在途 run() 完成后仍会 setResults，否则清空会被异步结果覆盖回填。 */}
          <button
            type="button"
            className="ki-btn ki-btn--secondary"
            style={{ padding: '0 18px' }}
            disabled={loading || (!query && results === null)}
            onClick={clearAll}
          >
            清空
          </button>
          <div className="ki-segmented ki-search-mode" role="group" aria-label="检索来源">
            {([['all', '全部'], ['wiki', 'wiki'], ['memory', '记忆']] as Array<[SearchSource, string]>).map(([key, label]) => (
              <button
                key={key}
                type="button"
                aria-pressed={source === key}
                title={key === 'all' ? '同时检索 wiki 与记忆（默认）' : key === 'wiki' ? '只搜 wiki 文档' : '只搜记忆'}
                onClick={() => setSource(key)}
              >
                {label}
              </button>
            ))}
          </div>
          <div className="ki-segmented ki-search-mode" role="group" aria-label="检索模式">
            <button
              type="button"
              aria-pressed={!effectiveFullTextOnly}
              disabled={!vectorAvailable}
              title={vectorAvailable ? undefined : vectorAvailabilityHint(vectorAvailability)}
              onClick={() => setFullTextOnly(false)}
            >
              混合
            </button>
            <button type="button" aria-pressed={effectiveFullTextOnly} onClick={() => setFullTextOnly(true)}>全文</button>
          </div>
          <button className="ki-btn ki-btn--primary" style={{ padding: '0 24px' }} disabled={loading || !query.trim()}>
            {loading ? '搜索中…' : '搜索'}
          </button>
        </div>
        <div className="ki-query-options">
          {/* 向量不可用时的就地说明（整行，避免挤压模式按钮与搜索按钮的排布） */}
          {!vectorAvailable && (
            <div className="ki-query-option" style={{ flex: '1 0 100%' }}>
              <span className="ki-form-hint ki-vector-status-hint" role="status" aria-live="polite">
                {vectorAvailabilityHint(vectorAvailability)}
              </span>
            </div>
          )}
          <div
            className="ki-query-option"
            style={{ flex: '1 0 100%', ...(source === 'memory' ? { opacity: 0.45 } : {}) }}
            title={source === 'memory' ? 'Tags 只作用于 wiki 分区；当前只搜记忆，标签不生效' : undefined}
          >
            <span className="ki-form-label" style={{ marginRight: 8 }}>Tags</span>
            <div className="ki-tag-select" style={source === 'memory' ? { pointerEvents: 'none' } : undefined}>
              <span
                className={`ki-tag-chip${selectedTags.length === 0 ? ' ki-tag-chip--active' : ''}`}
                onClick={() => setSelectedTags([])}
              >
                全部
              </span>
              {availableTags.map((t) => (
                <span
                  key={t}
                  className={`ki-tag-chip${selectedTags.includes(t) ? ' ki-tag-chip--active' : ''}`}
                  onClick={() => toggleTag(t)}
                >
                  {t}
                </span>
              ))}
            </div>
          </div>
          <div className="ki-query-option">
            <span className="ki-form-label">Threshold</span>
            <input
              type="range"
              className="ki-range"
              min={0}
              max={THRESHOLD_MAX}
              step={THRESHOLD_STEP}
              value={threshold}
              disabled={effectiveFullTextOnly}
              onChange={(e) => setThreshold(Number(e.target.value))}
            />
            <button
              type="button"
              className="ki-step-btn"
              aria-label="降低阈值"
              disabled={effectiveFullTextOnly || threshold <= 0}
              onClick={() => setThreshold((v) => stepThreshold(v, -1))}
            >−</button>
            <span className="ki-threshold-val">{threshold.toFixed(2)}</span>
            <button
              type="button"
              className="ki-step-btn"
              aria-label="提高阈值"
              disabled={effectiveFullTextOnly || threshold >= THRESHOLD_MAX}
              onClick={() => setThreshold((v) => stepThreshold(v, 1))}
            >+</button>
          </div>
          <div className="ki-query-option">
            <span className="ki-form-label">Timeout</span>
            <input
              className="ki-form-input"
              type="number"
              min={QUERY_TIMEOUT_MIN_SECONDS}
              max={QUERY_TIMEOUT_MAX_SECONDS}
              step="any"
              value={queryTimeout ?? ''}
              disabled={effectiveFullTextOnly}
              placeholder={queryTimeoutStatus === 'loading' ? '读取中' : queryTimeoutStatus === 'error' ? '服务端默认' : '3'}
              onChange={(e) => {
                queryTimeoutTouched.current = true;
                setQueryTimeoutStatus('ready');
                setQueryTimeout(e.target.value);
              }}
              aria-label="查询 embedding 超时时间（秒）"
              title={queryTimeoutStatus === 'error' ? '默认配置读取失败；留空时将由服务端配置决定' : undefined}
              style={{ width: 76 }}
            />
            <span className="ki-form-suffix">s</span>
          </div>
          {/* Limit：数字输入 + −/+ 步进（原为 5/10/20 固定下拉，用户填不了其它条数）。
              ★ 编辑期不做 clamp：先删光再输 12 时，逐字符 clamp 会把人卡在 1 上；
              归一化只在 onBlur 与发起检索（parseSearchLimit）两处发生。
              ★ 越界值失焦即回写成边界值，用户能看见被收窄，不会以为「填了 5000 只回 1000」。 */}
          <div className="ki-query-option">
            <span className="ki-form-label">Limit</span>
            <button
              type="button"
              className="ki-step-btn"
              aria-label="减少返回条数"
              disabled={parseSearchLimit(limit) <= SEARCH_LIMIT_MIN}
              onClick={() => setLimit(String(stepSearchLimit(limit, -1)))}
            >−</button>
            <input
              className={`ki-form-input${limitOutOfRange ? ' ki-form-input--error' : ''}`}
              type="number"
              inputMode="numeric"
              min={SEARCH_LIMIT_MIN}
              max={SEARCH_LIMIT_MAX}
              step={SEARCH_LIMIT_STEP}
              value={limit}
              onChange={(e) => setLimit(e.target.value)}
              onBlur={() => setLimit(String(parseSearchLimit(limit)))}
              onKeyDown={(e) => {
                // 回车本来就在表单内触发检索；这里只把越界/空值先归位，免得提交值与应用值不一致
                if (e.key === 'Enter') setLimit(String(parseSearchLimit(limit)));
              }}
              aria-label={`返回条数（${SEARCH_LIMIT_MIN}–${SEARCH_LIMIT_MAX}）`}
              aria-invalid={limitOutOfRange || undefined}
              title={limitOutOfRange
                ? `超出范围：仅 ${SEARCH_LIMIT_MIN}–${SEARCH_LIMIT_MAX}，离开输入框后按边界值处理`
                : `返回条数：${SEARCH_LIMIT_MIN}–${SEARCH_LIMIT_MAX}，留空按 ${SEARCH_LIMIT_DEFAULT} 条。上限来自引擎单次检索上限 ${SEARCH_LIMIT_MAX}；全文与多库模式会先放大候选再截断，实际条数可能少于所填值（结果区会提示）`}
              style={{ width: 76 }}
            />
            <button
              type="button"
              className="ki-step-btn"
              aria-label="增加返回条数"
              disabled={parseSearchLimit(limit) >= SEARCH_LIMIT_MAX}
              onClick={() => setLimit(String(stepSearchLimit(limit, 1)))}
            >+</button>
          </div>
          {/* 混合检索「文档内高亮」开关（R2/R7）：只影响点开文档后的正文高亮，不进检索请求。
              全文结果下无意义（恒高亮）→ 禁用灰掉，避免"点了没反应"（R4/Q5）。 */}
          <div className="ki-query-option">
            <span className="ki-form-label">文档内高亮</span>
            <div
              className={`ki-switch${docHighlight ? ' ki-switch--on' : ''}${docHighlightSwitchDisabled ? ' ki-switch--disabled' : ''}`}
              role="switch"
              aria-checked={docHighlight}
              aria-disabled={docHighlightSwitchDisabled}
              title={docHighlightSwitchDisabled
                ? '全文检索（含降级）的正文高亮始终开启，不受此开关影响'
                : '混合检索时，点开文档是否在正文中高亮查询词（不自动跳转，工具条可逐个跳转）'}
              onClick={toggleDocHighlight}
            >
              <div className="ki-switch__knob" />
            </div>
            {/* 禁用只在「当前结果是全文」时发生 ⇒ 给出**可见**说明，不依赖 hover（用户反馈：灰掉却不说为什么） */}
            {docHighlightSwitchDisabled && (
              <span className="ki-cell-sub">全文检索始终高亮</span>
            )}
          </div>
        </div>
        {historyScope === scope && recentSearches.length > 0 && (
          <section className="ki-search-history" aria-label="最近检索记录">
            <span className="ki-search-history__label">最近检索</span>
            <div className="ki-search-history__list">
              {recentSearches.map((entry) => (
                <div className="ki-search-history__item" key={`${entry.query}:${entry.mode}:${entry.savedAt}`}>
                  <button
                    type="button"
                    className="ki-search-history__query"
                    onClick={() => replaySearch(entry)}
                    disabled={loading}
                    title={`${entry.query} · ${entry.mode === 'fulltext' ? '仅全文' : '语义 + 全文'}${entry.selectedTags.length > 0 ? ` · ${entry.selectedTags.join(', ')}` : ' · 不限标签'}`}
                    aria-label={`重跑检索：${entry.query}`}
                  >{entry.query}</button>
                  <button
                    type="button"
                    className="ki-search-history__remove"
                    onClick={() => removeRecentSearch(entry)}
                    disabled={loading}
                    aria-label={`删除检索记录：${entry.query}`}
                    title="删除这条记录"
                  >×</button>
                </div>
              ))}
            </div>
            <button type="button" className="ki-btn ki-btn--ghost ki-btn--small" onClick={clearRecentSearches} disabled={loading}>清空历史</button>
          </section>
        )}
        {historyStorageWarning && <div className="ki-form-hint" role="status">{historyStorageWarning}</div>}
      </form>

      {/* 空状态引导。`!error` 必须有：失败时上面已经有「搜索失败」块，
          两者并存会让读者以为"刚打开还没搜"（REQ-20261202-002 B2）。 */}
      {!loading && results === null && !error && (
        <div className="ki-empty" style={{ padding: 56 }}>
          <div>
            <div style={{ fontSize: 32, marginBottom: 8 }}>⌕</div>
            <h3>输入查询开始搜索</h3>
            <p>{vectorAvailable ? '混合检索' : '全文检索'}当前 scope 的知识库内容，命中结果可定位原文。</p>
          </div>
        </div>
      )}

      {error && (() => {
        // 维度不匹配判定：优先用后端 code（单一真源）；文案兜底必须包含 zvec 原生文案
        // "vector dimension mismatch: expected X, got Y" —— 旧正则只认写入路径的
        // "embedding.dimension ... persisted dimension"，于是检索页只显示一行英文报错，
        // 而导入页（走维度状态接口）却能给出"请先重建向量"的指引，两页口径分叉。
        const dimensionMismatch = errorCode === 'VECTOR_DIMENSION_MISMATCH'
          || /embedding\.dimension|persisted dimension|VECTOR_DIMENSION_MISMATCH|vector dimension mismatch/.test(error);
        return (
          <div className="ki-empty" style={{ padding: 40 }}>
            <div>
              <h3>搜索失败</h3>
              <p>{error}</p>
              {/* 失败也显示耗时（R3）：慢查询失败时，这个数字是唯一的诊断依据 */}
              {durationLabel.text && (
                <p className="ki-cell-sub" style={{ marginTop: 4 }}>
                  {durationLabel.text}
                </p>
              )}
              {dimensionMismatch && (
                <p style={{ color: '#d4380d' }}>
                  scope「{scope}」的旧向量集合维度与当前 embedding 配置不一致，语义检索不可用。
                  请先执行 <code>ki restore {scope} --rebuild-vector --yes</code>，完成后刷新页面再检索。全文检索仍可使用。
                </p>
              )}
              {!effectiveFullTextOnly && dimensionMismatch && (
                <div className="ki-empty__actions">
                  <button type="button" className="ki-btn ki-btn--primary ki-btn--small" onClick={() => { setFullTextOnly(true); void run('fulltext'); }}>
                    使用全文搜索重试
                  </button>
                </div>
              )}
            </div>
          </div>
        );
      })()}

      {/* 结果 */}
      {results !== null && (
        <section>
          {/* 结果完整性提示：降级（分数口径变化）+ 跳过 scope（漏召回）。
              两者后端都已返回，不展示即静默降级 / 静默漏召回。 */}
          {(degradeReason !== null || skippedScopes.length > 0 || emptySearchedScopes.length > 0) && (
            <div className="ki-banner" role="status" style={{ marginBottom: 12 }}>
              <div
                className="ki-banner__msg"
                style={{ flexDirection: 'column', alignItems: 'flex-start', gap: 4 }}
              >
                {degradeReason !== null && (
                  <>
                    <span>{degradeReason}</span>
                    <span className="ki-cell-sub">
                      本次分数为 BM25 关键词分（量级可达几十），与混合检索的 RRF 融合分（约 0.01–0.03）不可比，Threshold 对本次结果不生效。
                    </span>
                  </>
                )}
                {skippedScopes.length > 0 && (
                  <>
                    <span>已跳过或受限 {skippedScopes.length} 项，结果可能不完整</span>
                    <span className="ki-cell-sub">
                      {skippedScopes.map((s) => `${s.scope}：${s.reason}`).join('；')}
                    </span>
                  </>
                )}
                {emptySearchedScopes.length > 0 && (
                  <>
                    <span>{emptySearchedScopes.length} 个库本次无命中</span>
                    <span className="ki-cell-sub">
                      {emptySearchedScopes.join('、')}
                      {' —— 跨库结果按分数全局截断，名额可能被单个库占满。'}
                    </span>
                  </>
                )}
              </div>
            </div>
          )}
          <div className="ki-results">
            <div className="ki-results__head">
              <span className="ki-panel-heading">
                <span className="ki-panel-kicker">RESULTS</span>
                <span className="ki-results__title">检索结果</span>
              </span>
              <span className="ki-results__meta">
                {(() => {
                  if (total === 0 && memories.length === 0) return '0 条结果';
                  const parts: string[] = [];
                  if (source !== 'memory') parts.push(`${total} 条 wiki`);
                  if (source !== 'wiki' && memories.length > 0) {
                    parts.push(`${memories.length} 条记忆` + (memoryTotal !== undefined && memoryTotal > memories.length ? `（共 ${memoryTotal} 条候选）` : ''));
                  }
                  return parts.join(' · ');
                })()}{loading ? ' · 搜索中…' : ''}
                {!loading && searchedScopes.length > 1
                  ? ` · 覆盖 ${matchedByScope.length}/${searchedScopes.length} 个库`
                  : ''}
                {durationLabel.text ? ` · ${durationLabel.text}` : ''}
              </span>
            </div>
            {results.length === 0 && memories.length === 0 && !loading ? (
              <div className="ki-empty" style={{ border: 'none', padding: 40 }}>
                <div>
                  <h3>未找到相关内容</h3>
                  <p>
                    {degradeReason !== null
                      // 降级时后端已跳过 threshold（BM25 尺度与混合 RRF 不可比），
                      // 再建议"降低 threshold"既与上方提示条矛盾、调了也没用
                      ? '建议：调整关键词 / 切换 tag 过滤 / 稍后重试（本次为关键词降级检索，Threshold 不生效）。'
                      : skippedScopes.length > 0
                        // 跳过 scope 时漏召回才是主因，threshold 不是当前症结
                        ? '建议：调整关键词 / 切换 tag 过滤 / 检查上方被跳过的 scope。'
                        : '建议：调整关键词 / 降低 threshold / 切换 tag 过滤。'}
                  </p>
                </div>
              </div>
            ) : (
              <>
              {results.length > 0 && (
                <section className="ki-doc-search__group" aria-label="wiki 结果">
                  <div className="ki-doc-search__group-head">
                    <span>wiki</span>
                    <span>{results.length} 条</span>
                  </div>
              {results.map((r, i) => (
                <div
                  key={i}
                  className="ki-qr-item"
                  onClick={() => {
                    // ★ 必须是 `docs?.find`：视图模式下 `/api/doc/list` 返回的是 buckets，
                    //   `docs` 为 undefined；写成 `docData?.docs.find` 会在点击时抛
                    //   "Cannot read properties of undefined (reading 'find')"，
                    //   表现为**点结果毫无反应**（异常吞在事件回调里，界面不变）。
                    const doc = docData?.docs?.find((item) => item.group === r.group && item.name === r.relation);
                    openDocument({
                      // 视图模式下必须带命中自带的来源库，否则抽屉读到空目录
                      scope: r.scope ?? scope,
                      module: r.relation ?? r.group ?? 'doc',
                      // 原文未取到时 original 是命中 chunk 回退；不把片段当整篇文档，
                      // 让 ModuleDrawer 通过 ki_get_module_info 获取完整标题结构。
                      content: r.originalRetrieved === true ? r.original : undefined,
                      fallbackContent: r.originalRetrieved === true && r.original ? undefined : r.original ?? r.content,
                      // 视图模式下 `r.scope` 是命中的来源库，`r.group` 是**成员内的真实组**，
                      // 两者配对即为后端要的 (scope, group)，无需再反解
                      group: r.group,
                      apiGroup: r.group,
                      // doc 来自 useDocList（前 500 条），超过上限的文档查不到；检索命中自带 sourcePath，
                      // 与 DocItem.path 同源（relation.sourcePath），用它兜底避免丢掉本地链接解析上下文
                      path: doc?.path ?? r.sourcePath,
                      highlightQuery: docHighlightQuery,
                    });
                  }}
                >
                  <div className={`ki-qr-rank${i < 3 ? ' ki-qr-rank--top' : ''}`}>{i + 1}</div>
                  <div className="ki-qr-body">
                    {/* 文档名称 + Group 路径 */}
                    <div className="ki-qr-title">
                      <span className="ki-qr-name">{r.relation ?? '(未知文档)'}</span>
                      {/*
                        来源库标记：仅当命中来自「非当前顶栏值」的库时出现
                        （视图/多库检索）。单库模式下 r.scope 缺省或等于顶栏值 → 不显示，
                        否则顶栏已经写了库名，标记只是重复噪音。
                      */}
                      {r.scope && r.scope !== scope && (
                        <span className="ki-badge ki-badge--scope" title={`该文档属于知识库 ${r.scope}`}>
                          {r.scope}
                        </span>
                      )}
                      {/* 路径徽标是**展示**：根散文件的 group 是保留键 `__root__`，整段省略（退化成文档名）；
                          下面的 `to` 里仍用原始 group 作深链参数（跳转要打得开） */}
                      <span className="ki-badge ki-badge--kb" title={[groupPathSegment(r.group), r.relation].filter(Boolean).join('/')}>
                        {[groupPathSegment(r.group), r.relation].filter(Boolean).join('/') || '(无文档路径)'}
                      </span>
                      {r.group && (
                        <Link
                          className="ki-qr-group-browse"
                          to={{ pathname: '/browse', search: `?scope=${encodeURIComponent(r.scope ?? scope)}&group=${encodeURIComponent(r.group)}${r.relation ? `&relation=${encodeURIComponent(r.relation)}` : ''}` }}
                          onClick={(event) => event.stopPropagation()}
                          aria-label={r.relation
                            ? `在目录中定位文档 ${[groupPathSegment(r.group), r.relation].filter(Boolean).join('/')}`
                            : `浏览 ${groupPathSegment(r.group) || '根目录'} 中的文档`}
                        >{r.relation ? '定位文档 ↗' : '浏览此 Group ↗'}</Link>
                      )}
                    </div>
                    {/* 原文 / 向量内容；全文**与降级**（结果实为 BM25 字面命中）高亮，
                        纯混合（语义近似）不高亮 —— 避免把语义召回误标成精确命中（REQ-20261014-003 R5） */}
                    <div className="ki-qr-content">
                      {listHighlight ? (() => {
                        // 全文命中的 content 通常是命中 chunk；original 是文件级原文，优先展示前者。
                        const matchedContent = r.content ?? r.original ?? r.relation ?? '(无内容)';
                        return highlightMatch(makeSearchSnippet(matchedContent, resultQuery), resultQuery);
                      })() : r.original ?? r.content ?? r.relation ?? '(无内容)'}
                    </div>
                    {/* meta：标签 + 向量数据 */}
                    <div className="ki-qr-meta">
                      <span className="ki-badge ki-badge--vec">RAG</span>
                      {(() => {
                        // 优先展示全量自定义 tags；旧后端无 tags 字段时回退单条 hit.tag
                        const tags = r.tags?.length ? r.tags : (r.tag ? [r.tag] : []);
                        return tags.map((t) => (
                          <span key={t} className="ki-badge ki-badge--tag">#{t}</span>
                        ));
                      })()}
                      <span className="ki-cell-sub ki-memoryid" title={r.memoryId ?? ''}>
                        {r.memoryId ? `vector: ${r.memoryId.slice(0, 12)}…` : 'vector: -'}
                      </span>
                      <span className="ki-cell-sub">点击查看原文</span>
                    </div>
                  </div>
                  <div className="ki-qr-score">
                    {(r.score ?? 0).toFixed(5)}
                    {/* 降级时 score 是 BM25 原值（可达几十），不 clamp 会算出 7000%+ 宽度撑出卡片 */}
                    <div className="ki-score-bar-bg">
                      <div
                        className="ki-score-bar"
                        style={{ width: `${Math.min(100, Math.max(0, Math.round((r.score ?? 0) * 100)))}%` }}
                      />
                    </div>
                  </div>
                </div>
              ))}
                </section>
              )}
              {memories.length > 0 && (
                <section className="ki-doc-search__group" aria-label="记忆结果">
                  <div className="ki-doc-search__group-head">
                    <span>
                      记忆 · 最多 5 条{memoryTotal !== undefined && memoryTotal > memories.length ? `（共 ${memoryTotal} 条）` : ''}
                    </span>
                    <span>{memories.length} 条</span>
                  </div>
                  {memories.map((m, i) => (
                    <div key={`${m.title}-${i}`} className="ki-qr-item ki-qr-item--mem">
                      <div className={`ki-qr-rank${i < 3 ? ' ki-qr-rank--top' : ''}`}>{i + 1}</div>
                      <div className="ki-qr-body">
                        <div className="ki-qr-title">
                          <span className="ki-qr-name">{m.title}</span>
                          {m.anchor ? <span className="ki-mem-anchor">【{m.anchor}】</span> : null}
                        </div>
                        <div
                          className="ki-qr-content"
                          title={m.truncated ? '正文已截断（写入最多 2000 字，查询最多展示 500 字）' : undefined}
                        >
                          {m.content}
                        </div>
                      </div>
                      <div className="ki-qr-score">
                        {(m.score ?? 0).toFixed(5)}
                        <div className="ki-score-bar-bg">
                          <div
                            className="ki-score-bar"
                            style={{ width: `${Math.min(100, Math.max(0, Math.round((m.score ?? 0) * 100)))}%` }}
                          />
                        </div>
                      </div>
                    </div>
                  ))}
                </section>
              )}
              </>
            )}
          </div>
        </section>
      )}

      {viewing && (
        <ModuleDrawer
          key={`${viewing.scope ?? scope}:${viewing.group ?? ''}:${viewing.module}`}
          /* ★ 用文档实际所属的库，而不是顶栏值：视图模式下顶栏是视图名，
             传下去会让 doc/get 读到空目录、useScopeReadonly 也查不到只读态 */
          scope={viewing.scope ?? scope}
          /* 顶栏可能是聚合视图：定位入口据此决定「停在视图内」还是切到单库 */
          navigationScope={scope}
          module={viewing.module}
          /* apiGroup = 后端真实 group（视图下 viewing.group 带库名前缀，直接查会「未匹配到有效路径」） */
          group={viewing.apiGroup ?? viewing.group}
          initialContent={viewing.content}
          fallbackContent={viewing.fallbackContent}
          highlightQuery={viewing.highlightQuery}
          /* 混合检索（含降级）打开文档时不自动跳转：命中全部标记 + 工具条给 `1/N`，
             视口停在顶部；全文检索保持"定位到命中"的既有语义（REQ-20261014-003 Q8）。 */
          highlightAutoScroll={docHighlightAutoScroll}
          onClose={closeDocument}
          fetcher={kiGetModuleInfo}
          onLocalLink={handleLocalLink}
          canGoBack={history.length > 0}
          onBack={goBack}
          canGoForward={forwardHistory.length > 0}
          onForward={goForward}
          fullscreenNavigation={
            <GroupTreePanel
              scope={scope}
              activeGroup={viewing.group}
              activeDocName={viewing.module}
              scrollPositionRef={directoryScrollRef}
              /* 视图模式（多库）：树里的 `group` 带「库名/」前缀只供展示，
                 读正文要回到成员库 + 真实 group（与 BrowsePage 同款口径，否则正文读不出来） */
              onOpenDoc={({ group, name, path, scope: docScope, rawGroup }) =>
                openDocument({ module: name, group, path, scope: docScope, apiGroup: rawGroup }, true)}
            />
          }
          fullscreen={readerFullscreen}
          fullscreenActions={<ChatToggleButton />}
          onFullscreenChange={(fullscreen) => {
            setReaderFullscreen(fullscreen);
            // 大纲进出全屏一律折叠（用户要求默认折叠，需要时手动展开）
            setReaderOutlineCollapsed(true);
          }}
          outlineCollapsed={readerOutlineCollapsed}
          onOutlineCollapsedChange={setReaderOutlineCollapsed}
        />
      )}
    </>
  );
}
