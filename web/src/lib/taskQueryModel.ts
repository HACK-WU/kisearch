/**
 * 任务列表的查询模型（2026-10-30）
 *
 * 背景：「统计卡」从纯展示升级为筛选入口后，筛选 / 搜索 / 排序的判据不能散在 JSX 里——
 * 卡片计数、列表过滤、空态文案必须用**同一个判据**，否则会出现「卡上写 3、点进去 2 条」。
 * 与 `taskListModel.ts`（行文案）分工：本模块只管「哪些行、什么顺序」，不碰文案格式。
 *
 * ★ 口径约定：
 *   - 状态筛选态 4 个（全部 / 失败·未知 / 部分完成 / 进行中·排队）+ 「有更新」1 个（2026-12-03）；
 *     原「最近结束」与「全部」差异仅在运行中的少数行，已按用户 2026-10-30 决定删除。
 *   - 知识库是**独立维度**（`scope`），与状态筛选叠加生效，不进卡片互斥：卡片选一个状态，
 *     列头再选一个知识库，两者同时收窄（用户 2026-12-03 要求「知识库列可下拉过滤」）。
 *   - 搜索支持状态关键词（输入「失败」「进行中」也能命中），别名表见 `STATE_SEARCH_ALIAS`。
 *   - 排序固定「默认降序」：切换列时回到 desc；无持续时间的行（运行中 / 排队中）永远排末尾。
 */
import type { TaskRecord, TaskState } from '@/api/tasksApi';
import { taskHasUpdates } from '@/lib/taskDetailModel';

/* ══════════ 筛选 ══════════ */

export type TaskFilter = 'all' | 'failed' | 'partial' | 'running' | 'updated';

export interface TaskFilterDef {
  key: TaskFilter;
  /** 卡片标题（列表工具条与空态文案复用） */
  label: string;
  /** 未选中时的副行提示 */
  hint: string;
  match(task: TaskRecord): boolean;
}

/**
 * 卡片即筛选入口：顺序固定「全部任务」在最左（用户 2026-10-30 要求），
 * 其余按「需处理 → 可重试 → 进行中 → 有更新」排列。
 */
export const TASK_FILTERS: readonly TaskFilterDef[] = [
  {
    key: 'all',
    label: '全部任务',
    hint: '默认',
    match: () => true,
  },
  {
    key: 'failed',
    label: '失败 / 状态未知',
    hint: '需处理',
    match: (task) => task.state === 'failed' || task.state === 'unknown',
  },
  {
    key: 'partial',
    label: '部分完成',
    hint: '可重试',
    match: (task) => task.state === 'partial',
  },
  {
    key: 'running',
    label: '运行中 / 排队中',
    hint: '进行中',
    match: (task) => task.state === 'queued' || task.state === 'running',
  },
  {
    key: 'updated',
    label: '有更新',
    hint: '新增 / 变更',
    /**
     * 判据只在 `taskHasUpdates` 一处：卡片计数与列表过滤同源。
     * ★ 与状态筛选互斥（单选卡），但知识库筛选可与之叠加。
     */
    match: (task) => taskHasUpdates(task),
  },
];

export function matchesTaskFilter(task: TaskRecord, filter: TaskFilter): boolean {
  const def = TASK_FILTERS.find((item) => item.key === filter);
  return def ? def.match(task) : true;
}

/**
 * 卡片上的数字：与列表过滤**同一判据**，避免两套口径。
 *
 * ★ 知识库维度参与计数（2026-12-03）：卡片是「选了状态后还剩几条」的入口，
 *   若只按状态统计，选了知识库后会出现「卡上写 21、点进去 2 条」——
 *   正是本模块文件头写明要避免的错位。知识库下拉的数字走 `buildTaskScopeOptions`
 *   （反向口径：固定状态、按库统计），两者互不冲突。
 */
export function countTasks(
  tasks: readonly TaskRecord[],
  filter: TaskFilter,
  scopeFilter: TaskScopeFilterValue = '',
): number {
  return tasks.filter((task) => matchesTaskFilter(task, filter) && matchesTaskScope(task, scopeFilter)).length;
}

export function taskFilterLabel(filter: TaskFilter): string {
  return TASK_FILTERS.find((item) => item.key === filter)?.label ?? '全部任务';
}

/* ══════════ 知识库（scope）筛选 ══════════ */

/**
 * 知识库筛选值：`''` = 全部知识库（与 `TaskFilter` 的 `all` 分工不同——
 * 它是**独立维度**，与状态卡叠加，不参与卡片互斥）。
 */
export type TaskScopeFilterValue = string;

export interface TaskScopeOption {
  scope: string;
  /** 该库在**本次加载的任务窗口**内的任务数 */
  count: number;
}

/**
 * 知识库下拉选项：按任务数降序、同数按名字升序（用户扫列表时先看"哪个库最活跃"）。
 *
 * ★ 口径边界：统计源是**已加载的任务数组**（任务页一次拉 200 条），不是全量台账。
 *   与卡片计数同理——下拉里的数字必须能对上下拉后列表的行数，否则用户会以为选漏了。
 * ★ 未知 scope（`unknown` / 空串）不进选项：任务页跨 scope，这类行只在「全部知识库」里出现。
 */
export function buildTaskScopeOptions(tasks: readonly TaskRecord[]): TaskScopeOption[] {
  const counts = new Map<string, number>();
  for (const task of tasks) {
    const scope = task.scope?.trim();
    if (!scope || scope === 'unknown') continue;
    counts.set(scope, (counts.get(scope) ?? 0) + 1);
  }
  return [...counts.entries()]
    .map(([scope, count]) => ({ scope, count }))
    .sort((a, b) => (b.count - a.count) || a.scope.localeCompare(b.scope));
}

/** 知识库筛选判据（空值放行 = 全部知识库） */
export function matchesTaskScope(task: TaskRecord, scope: TaskScopeFilterValue): boolean {
  if (!scope) return true;
  return task.scope === scope;
}

/** 下拉面板的一行（`key === ''` 是「全部知识库」回退行） */
export interface TaskScopeRow {
  key: string;
  label: string;
  count: number;
}

export interface TaskScopeRowFilterResult {
  /** 实际渲染的行（回退行恒在首位） */
  rows: TaskScopeRow[];
  /** 是否显示「没有匹配的知识库」 */
  empty: boolean;
}

/**
 * 面板内搜索的过滤与空态判据（2026-12-03）。
 *
 * ★ 为什么单独抽出来：这段判据在实现里连错两次——
 *   ① 拿「回退行恒在」当成「有匹配」，导致搜任意词都不报空态；
 *   ② 又改成「排除回退行再数」，导致搜「全部」时明明命中了却报「没有匹配」。
 *   两条都是可静态判定、却只能在运行时撞见的口径错误。抽成纯函数后由单测锁定。
 *
 * 规则：
 *   - 回退行（`key === ''`）**永不从列表里消失** —— 它是「清空筛选」的唯一入口，
 *     被搜没了用户就没有退路；
 *   - 空态判据 = 有搜索词 **且** 包括回退行在内的所有行都没有字面命中
 *     （回退行也算一次命中：搜「全部」时它就是用户想要的那行）。
 */
export function filterTaskScopeRows(
  rows: readonly TaskScopeRow[],
  query: string,
): TaskScopeRowFilterResult {
  const needle = query.trim().toLowerCase();
  if (!needle) return { rows: [...rows], empty: false };
  const hit = (row: TaskScopeRow): boolean => row.label.toLowerCase().includes(needle);
  return {
    rows: rows.filter((row) => row.key === '' || hit(row)),
    empty: !rows.some(hit),
  };
}

/* ══════════ 搜索 ══════════ */

/**
 * 状态关键词别名：搜索框输入「失败」「进行中」「排队」都能命中。
 * 只覆盖**状态语义**，不替代卡片筛选（卡片的「失败 / 状态未知」是一组，搜索按行匹配）。
 */
const STATE_SEARCH_ALIAS: Record<TaskState, readonly string[]> = {
  queued: ['排队中', '排队', 'queued'],
  running: ['运行中', '进行中', 'running'],
  succeeded: ['已完成', '成功', 'succeeded'],
  partial: ['部分完成', 'partial'],
  failed: ['失败', 'failed'],
  cancelled: ['已取消', '取消', 'cancelled'],
  unknown: ['状态未知', '未知', 'unknown'],
};

/** 搜索用的行文案（由展示层 `buildTaskListRow` 提供，本模块不重复做文案映射） */
export interface TaskSearchText {
  /** 结果摘要单行（含「成功 N」「新增 N 篇」「变更 N 篇」，可被搜到） */
  summary: string;
  /** 来源中文名（网页 / CLI / 后台服务 / 定时同步） */
  sourceText: string;
  /** 操作中文名（上传导入 / 数据源同步 / 向量重建…） */
  operationText: string;
  /** 操作者展示名（旧任务 `—`） */
  operatorText?: string;
}

/**
 * 搜索命中判据：知识库 / 错误 / 摘要 / 来源 / 操作 / 状态关键词。
 * 支持状态词是用户 2026-10-30 明确要求（输入「失败」「进行中」即可过滤）。
 */
export function matchesTaskSearch(
  task: TaskRecord,
  rawQuery: string,
  text: TaskSearchText,
): boolean {
  const query = rawQuery.trim().toLowerCase();
  if (!query) return true;
  const haystack = [
    task.scope,
    task.error,
    text.summary,
    text.sourceText,
    text.operationText,
    text.operatorText,
    task.operator?.label,
    task.operation,
    ...(STATE_SEARCH_ALIAS[task.state] ?? []),
  ]
    .filter(Boolean)
    .join(' ')
    .toLowerCase();
  return haystack.includes(query);
}

/* ══════════ 排序 ══════════ */

export type TaskSortKey = 'start' | 'duration';

export interface TaskSortState {
  key: TaskSortKey;
  dir: 'asc' | 'desc';
}

/** 默认按开始时间降序：最新任务在最前（用户 2026-10-30 要求） */
export const DEFAULT_TASK_SORT: TaskSortState = { key: 'start', dir: 'desc' };

/** 开始时间：优先 startedAt，排队中退回 createdAt（与列表时间列同口径） */
export function taskStartTime(task: TaskRecord): number {
  return task.startedAt ?? task.createdAt ?? 0;
}

/**
 * 持续时间秒数：终态才有值（运行中 / 排队中 / 缺失时间戳 → null）。
 * null 的行排序时**固定排在末尾**，不随升降序翻转（`—` 混在 45s 与 0.4s 之间没有意义）。
 */
export function taskDurationSeconds(task: TaskRecord): number | null {
  if (task.startedAt === undefined || task.finishedAt === undefined) return null;
  const delta = task.finishedAt - task.startedAt;
  if (!Number.isFinite(delta) || delta < 0) return null;
  // 与列表「<1s」显示口径对齐：不足 1s 记 0.4，避免与 1s 并列时顺序抖动
  return delta < 1000 ? 0.4 : delta / 1000;
}

/** 点表头：同列翻转方向，换列则切过去并回到默认降序 */
export function nextTaskSort(current: TaskSortState, key: TaskSortKey): TaskSortState {
  if (current.key === key) return { key, dir: current.dir === 'desc' ? 'asc' : 'desc' };
  return { key, dir: 'desc' };
}

export function sortTasks(tasks: readonly TaskRecord[], sort: TaskSortState): TaskRecord[] {
  const dir = sort.dir === 'asc' ? 1 : -1;
  return [...tasks].sort((a, b) => {
    if (sort.key === 'duration') {
      const left = taskDurationSeconds(a);
      const right = taskDurationSeconds(b);
      if (left === null && right === null) return taskStartTime(b) - taskStartTime(a);
      if (left === null) return 1;
      if (right === null) return -1;
      return (left - right) * dir;
    }
    return (taskStartTime(a) - taskStartTime(b)) * dir;
  });
}

/* ══════════ 组合 ══════════ */

export interface TaskQueryInput {
  tasks: readonly TaskRecord[];
  filter: TaskFilter;
  query: string;
  sort: TaskSortState;
  /** 知识库筛选（独立维度，与状态筛选叠加；空 = 全部知识库） */
  scopeFilter?: TaskScopeFilterValue;
  /** 行文案（搜索用），由 `buildTaskListRow` 提供，避免本模块依赖展示层 */
  describe(task: TaskRecord): TaskSearchText;
}

/**
 * 筛选 → 知识库 → 搜索 → 排序，返回新数组（不修改入参）。
 * ★ 知识库在搜索之前收窄：搜索是在"已选范围"里找，与卡片筛选同一位次。
 */
export function queryTasks(input: TaskQueryInput): TaskRecord[] {
  const filtered = input.tasks.filter((task) => matchesTaskFilter(task, input.filter));
  const scoped = input.scopeFilter
    ? filtered.filter((task) => matchesTaskScope(task, input.scopeFilter ?? ''))
    : filtered;
  const searched = input.query.trim()
    ? scoped.filter((task) => matchesTaskSearch(task, input.query, input.describe(task)))
    : scoped;
  return sortTasks(searched, input.sort);
}

/* ══════════ 工具条计数 ══════════ */

export interface TaskToolbarCountInput {
  filter: TaskFilter;
  scopeFilter: TaskScopeFilterValue;
  search: string;
  /** 当前筛选下的行数（只用已加载窗口算出来的） */
  visibleCount: number;
  /** 列表窗口大小（已取回条数） */
  loadedCount: number;
  /** 服务端全量有效条数 */
  total: number;
}

export interface TaskToolbarCount {
  /** 工具条展示的数字 */
  count: number;
  /** 服务端全量条数大于已加载窗口：列表被截断 */
  truncated: boolean;
  loadedCount: number;
  total: number;
}

/**
 * 工具条「{筛选} · N 个」的计数口径（2026-12-28）。
 *
 * ★ 与「全部任务」卡片同源：无任何收窄（状态=all、无知识库、无搜索）时直接取服务端 `total`，
 *   否则列表只加载最近 N 条，卡片写 2000、工具条写 200 的错位会再次出现。
 *   一旦有筛选/搜索/选库，全量 total 不再适用，回落到当前窗口的 `visibleCount`。
 */
export function taskToolbarCount(input: TaskToolbarCountInput): TaskToolbarCount {
  const narrowed = input.filter !== 'all' || input.scopeFilter !== '' || input.search.trim().length > 0;
  const truncated = input.total > input.loadedCount;
  return {
    count: narrowed ? input.visibleCount : input.total,
    truncated,
    loadedCount: input.loadedCount,
    total: input.total,
  };
}

/* ══════════ 分页栏可见性 ══════════ */

export interface TaskPagerVisibilityInput {
  /** 列表请求进行中（首屏 pending） */
  loading: boolean;
  /** 列表请求失败 */
  hasError: boolean;
  /** **当前筛选下**的条数（`visibleTasks.length`，不是后端 total） */
  visibleCount: number;
}

/**
 * 分页栏是否渲染（用户 2026-10-30 口径，两次反转后定稿）：
 *   - **0 条时整条收起** —— 空态卡片已经说明「暂无任务」，再画一条
 *     「第 1/1 页 · 共 0 个任务 / 上一页(禁用) / ① / 下一页(禁用)」是自相矛盾的噪音；
 *   - **有数据时即使只有 1 页也显示** —— 保留「每页」选择器，否则用户把每页改成
 *     50/100、或筛选后只剩几条时，选择器随之消失，本会话内再也改不回 10；
 *   - 加载中 / 失败不渲染（各自有专门提示，此时的页数没有意义）。
 *
 * ★ 判据必须用 `visibleCount`（当前筛选），不能用后端 `total`：筛到 0 条时表体是空态卡片，
 *   分页栏却会显示「共 0 个任务」，两者由不同数据源驱动必然对不上。
 */
export function shouldShowTaskPager(input: TaskPagerVisibilityInput): boolean {
  if (input.loading || input.hasError) return false;
  return input.visibleCount > 0;
}
