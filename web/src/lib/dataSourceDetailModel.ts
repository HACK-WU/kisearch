/**
 * dataSourceDetailModel.ts —— 数据源详情渲染模型（设计 S-05 §3.4）
 *
 * 与任务详情同构（三段 + 待删段），但**不伪造 TaskRecord**：
 * `lastSync` 是数据源自己的快照，字段与任务台账不同。
 */
import type { DataSourceActiveState, DataSourceLastSyncView, DataSourcePendingItem, DataSourceRecordView, DataSourceSyncState } from '@/api/httpApi';
import type { DetailItem, DetailRow, TaskLogSection, TaskLogState } from '@/lib/taskDetailModel';
import { cliCommandFor } from '@/lib/taskActions';
import { describeSchedule } from '@/lib/datasourceSchedule';
import { ROOT_GROUP_FIELD_LABEL, isRootGroup } from '@/lib/rootGroup';

export type DataSourceStatusState = DataSourceSyncState | 'never' | DataSourceActiveState;
export type DataSourceStatusTone = 'queued' | 'running' | 'succeeded' | 'partial' | 'failed' | 'cancelled';

export interface DataSourceStatusView {
  state: DataSourceStatusState;
  label: string;
  tone: DataSourceStatusTone;
  active: boolean;
}

/** 运行态描述（由 `/api/datasource/detail` 下发；`running` 用于旧 daemon 缺字段时兜底） */
export interface DataSourceRuntimeState {
  activeState?: DataSourceActiveState | null;
  activeStartedAt?: number | null;
  running?: boolean;
}

/**
 * 统一运行态口径：
 * - 新接口给 `activeState`（queued/running/null）——精确；
 * - 旧 daemon 只给 `running:boolean`——按 running 兜底，避免 `undefined !== null` 把空闲判成进行中。
 */
export function resolveDataSourceActiveState(
  activeState: DataSourceActiveState | null | undefined,
  running?: boolean,
): DataSourceActiveState | null {
  if (activeState === 'running' || activeState === 'queued') return activeState;
  return running === true ? 'running' : null;
}

export interface DataSourcePendingGroup {
  group: string;
  count: number;
  items: DataSourcePendingItem[];
  /** 该组本次没有任何文件落入（勾选即清空整组） */
  untouched: boolean;
}

/** 结果概览：hero 大数字 + 分段进度条 + 图例（2026-10-22 视觉改造） */
export interface DataSourceSummary {
  /**
   * hero 分母 = **本轮处理量**（`files.scanned`，恒等式 `completed + incomplete + skipped = scanned`）。
   * ★ 不要用 `fullScanned`：Git 增量同步时它是仓库全量（如 2226），会把「完成 48」显示成 2.2%。
   */
  scanned: number;
  completed: number;
  unchanged: number;
  skipped: number;
  failed: number;
  vectorized: number;
  fullText: number;
}

/** 指标网格单元（3×2），zero 值降权、失败>0 走危险色 */
export interface DataSourceMetric {
  label: string;
  value: number;
  tone?: 'normal' | 'danger';
}

/**
 * group 路径与 sourcePath 合并成文档的逻辑路径。
 *
 * ★ 口径与后端 `src/lib/doc-path.ts::logicalDocPath` 完全一致（前端不能跨端 import 后端 src）：
 *   - sourcePath 已含 group 后缀前缀（`aiops/rca/x.md` @ group `aiops/rca`）→ 原样
 *   - sourcePath 缺 group 前缀（`API文档/x.md` @ group `wiki/API文档`）→ 补 group
 *   - 无 sourcePath（MCP / CLI 写入）→ 退回 `group/name`
 *   - group 为根保留键（`__root__`）→ **不贡献路径段**（保留键只用于存储，不进任何路径）
 * 按「最长重叠段」判定，不要改成简单字符串拼接 —— 拼接会把 group 重复一层。
 */
export function mergeGroupSourcePath(group: string, sourcePath: string | undefined, name: string): string {
  const split = (value: string): string[] => value.replace(/[\\/]+/g, '/').split('/').map((s) => s.trim()).filter(Boolean);
  // 根散文件（`ROOT_GROUP_KEY`）不贡献路径段 —— 数据源未指定 group、仓库根下就有文件时，
  // 同步写进来的 group 正是这个保留键（后端 `resolveGroupForSource`），
  // 不摘掉它，待删树就会长出一个名叫「__root__」的目录（2026-11-04 补齐，与后端 doc-path 同口径）
  const groupSegments = isRootGroup(group) ? [] : split(group);
  const fileSegments = sourcePath ? split(sourcePath) : split(name);
  let overlap = 0;
  const max = Math.min(groupSegments.length, fileSegments.length);
  for (let size = max; size > 0; size -= 1) {
    if (groupSegments.slice(-size).join('/') === fileSegments.slice(0, size).join('/')) {
      overlap = size;
      break;
    }
  }
  return [...groupSegments, ...fileSegments.slice(overlap)].join('/');
}

/** 待删候选树节点：dir = 目录（group 段或 sourcePath 目录段），file = 候选文档 */
export interface DataSourcePendingTreeNode {
  kind: 'dir' | 'file';
  name: string;
  /** 逻辑路径（已合并 group），目录折叠态与勾选联动都以它为键 */
  path: string;
  children: DataSourcePendingTreeNode[];
  /** 本级直属文档数（file 子节点数） */
  direct: number;
  /** 子树文档总数 */
  total: number;
  /** 仅 file 节点：候选本身（勾选 / 打开正文都用它） */
  item?: DataSourcePendingItem;
}

/**
 * 把待删候选合并成一棵目录树（对齐知识目录形态）。
 *
 * 路径来源：`mergeGroupSourcePath(item.group, item.sourcePath, item.relation)` ——
 * **不能只用 sourcePath 建树**，否则 group 层会重复（护栏 #3）。
 */
export function buildDataSourcePendingTree(items: DataSourcePendingItem[]): DataSourcePendingTreeNode[] {
  const roots: DataSourcePendingTreeNode[] = [];
  const dirs = new Map<string, DataSourcePendingTreeNode>();
  const split = (value: string): string[] => value.replace(/[\\/]+/g, '/').split('/').map((s) => s.trim()).filter(Boolean);

  const ensureDir = (segments: string[]): DataSourcePendingTreeNode | null => {
    let level = roots;
    let path = '';
    let node: DataSourcePendingTreeNode | null = null;
    for (const segment of segments) {
      path = path ? `${path}/${segment}` : segment;
      node = dirs.get(path) ?? null;
      if (!node) {
        node = { kind: 'dir', name: segment, path, children: [], direct: 0, total: 0 };
        dirs.set(path, node);
        level.push(node);
      }
      level = node.children;
    }
    return node;
  };

  for (const item of items) {
    const logical = mergeGroupSourcePath(item.group, item.sourcePath, item.relation);
    const segments = split(logical);
    if (segments.length === 0) continue;
    const file: DataSourcePendingTreeNode = {
      kind: 'file',
      name: segments[segments.length - 1],
      path: logical,
      children: [],
      direct: 0,
      total: 0,
      item,
    };
    /**
     * 根散文档（group 是保留键 `__root__`，或 sourcePath 只有文件名）没有父目录：
     * `ensureDir([])` 返回 null，早前直接 `continue` 会把这条**文件**丢掉 ——
     * 表现是任务/数据源详情「新增的文档 N 篇」下面渲染空白（2026-11-09 现场：
     * 根目录的 archive.md 上传成功后，卡片里一篇都看不到）。
     * 正确做法是把它挂到顶层，而不是丢弃。
     */
    const parent = segments.length > 1 ? ensureDir(segments.slice(0, -1)) : null;
    if (parent) parent.children.push(file);
    else roots.push(file);
  }

  const countFiles = (nodes: DataSourcePendingTreeNode[]): number => nodes
    .reduce((sum, node) => sum + (node.kind === 'file' ? 1 : countFiles(node.children)), 0);
  const walk = (nodes: DataSourcePendingTreeNode[]): void => {
    for (const node of nodes) {
      if (node.kind !== 'dir') continue;
      node.direct = node.children.filter((child) => child.kind === 'file').length;
      node.total = countFiles(node.children);
      walk(node.children);
    }
  };
  walk(roots);
  return roots;
}

export interface DataSourceDetailModel {
  header: { title: string; state: DataSourceStatusState; stateLabel: string; tone: DataSourceStatusTone; active: boolean };
  params: DetailRow[];
  /** 定时计划只读展示（旧 daemon 无 schedule 时 available=false） */
  schedule: {
    available: boolean;
    rows: DetailRow[];
    warning?: string;
  };
  /** 无同步记录时为 null（渲染空态引导） */
  summary: DataSourceSummary | null;
  metrics: DataSourceMetric[];
  results: DetailRow[];
  details: {
    failures: DetailItem[];
    conflicts: DetailItem[];
    /** 上次同步未完成文件总数（failures 服务端最多存 20 条） */
    failureTotal: number;
    /** 冲突/覆盖明细条数（服务端最多存 50 条） */
    conflictTotal: number;
  };
  times: DetailRow[];
  /** 上次同步新建的文档（与任务详情同口径；旧快照没有 → available=false） */
  created: {
    items: DataSourcePendingItem[];
    total: number;
    truncated: boolean;
    available: boolean;
  };
  /** 上次同步变更（被覆盖重写）的文档；只记标识，无内容/差异 */
  modified: {
    items: DataSourcePendingItem[];
    total: number;
    truncated: boolean;
    available: boolean;
  };
  pending: {
    total: number;
    items: DataSourcePendingItem[];
    groups: DataSourcePendingGroup[];
    token?: string;
    computedAt: number;
    overLimit: boolean;
    truncated: boolean;
    blocked: string | null;
    skipDetail?: string;
    /** 待删段展示的拦截文案（与顶部 notice 同源，避免两处各拼一份） */
    blockedText?: string;
    stale: boolean;
    staleReason?: string | null;
    eligibleCount: number;
    untouchedGroups: string[];
  };
  notices: { tone: 'warn' | 'info'; title?: string; text: string }[];
}

export const DATASOURCE_STATE_LABEL: Record<DataSourceSyncState | 'never', string> = {
  never: '从未同步',
  ok: '成功',
  partial: '部分失败',
  failed: '失败',
  cancelled: '已取消',
};

export function datasourceStateTone(state: DataSourceStatusState): DataSourceStatusTone {
  switch (state) {
    case 'running': return 'running';
    case 'ok': return 'succeeded';
    case 'partial': return 'partial';
    case 'failed': return 'failed';
    case 'cancelled': return 'cancelled';
    default: return 'queued';
  }
}

/**
 * 数据源「当前状态」的唯一口径（列表行 / 抽屉头部 / aria-label 共用）：
 * 运行态（排队 / 同步中）优先于上次同步结果；只有空闲且从未同步才是「从未同步」。
 * ★ 不要把 `lastSync.state` 直接当状态渲染——同步进行中它仍是上一版或 null。
 */
export function dataSourceStatusView(input: {
  activeState?: DataSourceActiveState | null;
  running?: boolean;
  lastSync: { state: DataSourceSyncState } | null;
}): DataSourceStatusView {
  const activeState = resolveDataSourceActiveState(input.activeState, input.running);
  if (activeState) {
    return {
      state: activeState,
      label: activeState === 'running' ? '同步中' : '排队中',
      tone: datasourceStateTone(activeState),
      active: true,
    };
  }
  if (input.lastSync) {
    const state = input.lastSync.state;
    return { state, label: DATASOURCE_STATE_LABEL[state], tone: datasourceStateTone(state), active: false };
  }
  return { state: 'never', label: DATASOURCE_STATE_LABEL.never, tone: 'queued', active: false };
}

export interface DataSourceSummaryRow {
  lastSync: { state: DataSourceSyncState } | null;
  activeState?: DataSourceActiveState | null;
  running?: boolean;
  stale: boolean;
}

/**
 * 页头统计口径（与状态列同源）：
 * - 「从未同步」只数**空闲**且无 lastSync 的；同步中的行不算（否则又是「同步中 + 从未同步」同屏）；
 * - 「超过 24h 未同步」只数有上次结果且已过期的；
 * - 同步中 / 排队中分别计数。
 */
export function buildDataSourceListSummary(total: number, sources: DataSourceSummaryRow[]): string {
  let never = 0;
  let staleOver24h = 0;
  let running = 0;
  let queued = 0;
  for (const source of sources) {
    const status = dataSourceStatusView(source);
    if (status.state === 'never') never += 1;
    else if (status.state === 'running') running += 1;
    else if (status.state === 'queued') queued += 1;
    else if (source.stale) staleOver24h += 1;
  }
  return [
    `共 ${total} 个数据源`,
    never > 0 ? `${never} 个从未同步` : '',
    staleOver24h > 0 ? `${staleOver24h} 个超过 24h 未同步` : '',
    running > 0 ? `${running} 个同步中` : '',
    queued > 0 ? `${queued} 个排队中` : '',
  ].filter(Boolean).join(' · ');
}

const CONFLICT_LABEL: Record<string, string> = {
  incremental: '增量（同名覆盖）',
  overwrite: '覆盖已有文档',
  skip: '跳过同名文档',
  suffix: '自动添加后缀',
};

function formatTime(ts: number): string {
  return new Intl.DateTimeFormat('zh-CN', { dateStyle: 'short', timeStyle: 'medium' }).format(ts);
}

/** 用时格式化（抽屉头部元信息与「时间」段共用） */
export function formatSyncDuration(ms: number): string {
  if (ms < 1000) return `${Math.max(1, Math.round(ms))}ms`;
  const seconds = ms / 1000;
  if (seconds < 60) return `${seconds.toFixed(1)}s`;
  return `${Math.floor(seconds / 60)}分${Math.round(seconds % 60)}秒`;
}

function failureItems(sync: DataSourceLastSyncView | null): DetailItem[] {
  if (!sync) return [];
  return sync.result.failures.map((item) => ({ title: item.path, meta: item.reason }));
}

function conflictItems(sync: DataSourceLastSyncView | null): DetailItem[] {
  if (!sync) return [];
  return sync.result.conflicts.map((item) => ({
    title: item.path,
    meta: item.unchanged ? '内容未变，已跳过重算' : (item.action === 'overwrite' ? '覆盖' : item.action === 'skip' ? '跳过' : '加后缀'),
  }));
}

export function buildDataSourceDetail(
  record: DataSourceRecordView,
  runtime: DataSourceRuntimeState = {},
): DataSourceDetailModel {
  const sync = record.lastSync;
  const activeState = resolveDataSourceActiveState(runtime.activeState, runtime.running);
  const status = dataSourceStatusView({ activeState, lastSync: sync });
  const pendingDelete = sync?.pendingDelete;
  const items = pendingDelete?.items ?? [];
  const groupMap = new Map<string, DataSourcePendingItem[]>();
  for (const item of items) {
    const list = groupMap.get(item.group) ?? [];
    list.push(item);
    groupMap.set(item.group, list);
  }
  const untouched = new Set(pendingDelete?.untouchedGroups ?? []);
  const groups: DataSourcePendingGroup[] = [...groupMap.entries()].map(([group, groupItems]) => ({
    group,
    count: groupItems.length,
    items: groupItems,
    untouched: untouched.has(group),
  }));

  const notices: DataSourceDetailModel['notices'] = [];
  // 运行态提示放在最前：它解释「为什么头部不是上次结果」「为什么删除候选不可选」
  if (activeState) {
    const lastDataNote = sync ? '；下方执行结果与明细为上次同步数据' : '';
    notices.push({
      tone: 'info',
      text: activeState === 'running'
        ? `${runtime.activeStartedAt ? `同步进行中（本次开始于 ${formatTime(runtime.activeStartedAt)}）` : '同步进行中'}${lastDataNote}`
        : `同步已排队，等待同知识库的其他任务完成${lastDataNote}`,
    });
  }
  if (pendingDelete?.stale) {
    const reason = pendingDelete.staleReason;
    notices.push({
      tone: 'warn',
      text: reason === 'source-missing'
        ? '候选来自上次同步：源目录当前不存在。删除前请确认目录已恢复。'
        : reason === 'source-unreadable'
          ? '候选来自上次同步：源目录当前不可读。删除前请确认目录权限。'
          : '候选来自上次同步：最近一次同步未重算候选。删除前请先重新同步。',
    });
  }
  const blockedText = pendingDelete?.blocked
    ? pendingDelete.skipDetail ?? `未生成候选（${pendingDelete.blocked}）`
    : undefined;
  if (blockedText) {
    notices.push({ tone: 'warn', text: blockedText });
  }
  if (pendingDelete?.overLimit) {
    notices.push({
      tone: 'info',
      text: `候选 ${pendingDelete.total} 篇，超过单次上限：本页显示前 ${items.length} 篇，删除后刷新可继续。`,
    });
  }
  const git = sync?.git;
  if (sync?.warnings && sync.warnings.length > 0) {
    // 服务端给完整 message，前端直出（不在两端各维护一份 code→文案）
    for (const item of sync.warnings) {
      notices.push({ tone: item.code === 'GIT_UNTRACKED_SKIPPED' ? 'info' : 'warn', text: item.message });
    }
  } else if (git) {
    // 旧快照没有 warnings 时的降级展示
    if (git.fetch === 'failed') {
      notices.push({ tone: 'warn', text: `远端更新检查失败：${git.fetchDetail ?? '未知原因'}；本次同步基于本地内容` });
    }
    if (git.update === 'failed') {
      notices.push({ tone: 'warn', text: `自动更新失败：${git.updateDetail ?? '未知原因'}；本地工作区未改动，本次同步本地内容` });
    }
    if (git.untrackedMarkdown > 0) {
      notices.push({ tone: 'info', text: `检测到 ${git.untrackedMarkdown} 个未跟踪文件不参与增量；需要同步请执行全量同步` });
    }
  }
  if (sync?.state === 'partial' && git && git.commit !== git.runCommit) {
    notices.push({ tone: 'warn', text: '本次有未完成文件，commit 水位未推进；下次同步会重试' });
  }
  if (sync && sync.state === 'ok' && sync.result.files.changed === 0 && (sync.result.files.fullScanned ?? 0) > 0) {
    notices.push({ tone: 'info', title: '本次同步无变更', text: `全量扫描 ${sync.result.files.fullScanned} 篇，源目录与知识库内容一致。` });
  }

  const result = sync?.result;
  /**
   * 失败态不能拿空快照冒充「这次处理了 0 篇」。
   *
   * `preservePrevSync` 在 failed 时写的是全 0 的空快照（它保留的是**上一版基线**，
   * 不是本次统计）。原实现无条件由 result 生成 summary，于是页面出现
   * 「完成 0 · 失败 0 · 跳过 0」——顶部徽标却写着「失败」，用户看到「失败 0」
   * 会以为这次没有文件失败，与徽标自相矛盾。
   *
   * 判据：failed 且各计数全为 0 ⇒ 本次没有走到文件级处理（或统计未产出），
   * 不生成 summary，让「执行结果」退回空态说明；partial 有真实计数，照常展示。
   */
  const countsAllZero = !result ? true : (
    result.files.scanned === 0
    && result.files.completed === 0
    && result.files.skipped === 0
    && result.files.incomplete === 0
  );
  const resultIsNoise = sync?.state === 'failed' && countsAllZero;
  // 「同步参数」取**上次同步实际使用的参数**（lastSync.params），不是当前登记配置：
  // add 改过策略/切分/落点后二者会不同，用 record 会让人误以为结果来自新配置。
  const p = sync?.params;
  const effGroup = p ? p.group : record.group;
  /**
   * 落点映射（REQ-20261104-002）：优先「上次同步实际使用的映射」，其次当前登记，最后旧字段合成。
   * 三条降级都必须保留 —— 旧快照没有 `params.mappings`、旧 daemon 没有 `record.mappings`。
   */
  const legacyMapping = [{ subdir: record.git?.relativeRoot ?? '', group: record.group }];
  const effMappings = (p?.mappings && p.mappings.length > 0)
    ? p.mappings
    : (record.mappings && record.mappings.length > 0 ? record.mappings : legacyMapping);
  const currentMappings = record.mappings && record.mappings.length > 0 ? record.mappings : legacyMapping;
  const effConflict = p ? p.conflictMode : record.conflictMode;
  const effVector = p ? p.vector : record.vector;
  const effChunkSize = p ? p.chunkSize : record.chunkSize;
  const effChunkOverlap = p ? p.chunkOverlap : record.chunkOverlap;
  if (p) {
    // 映射按「子目录 + Group」逐项比；旧快照无 mappings ⇒ 退回单值 group 比较（不能一律判"已变更"）
    const sameMappings = p.mappings && p.mappings.length > 0
      ? p.mappings.length === currentMappings.length
        && p.mappings.every((item, index) => item.subdir === currentMappings[index].subdir
          && (item.group ?? null) === (currentMappings[index].group ?? null))
      : p.group === record.group;
    const changed = !sameMappings
      || p.conflictMode !== record.conflictMode
      || p.vector !== record.vector
      || p.chunkSize !== record.chunkSize
      || p.chunkOverlap !== record.chunkOverlap;
    if (changed) {
      notices.push({ tone: 'info', text: '登记配置已变更：上方为上次同步所用参数，新配置在下次同步生效。' });
    }
  }
  const typeLabel = record.type === 'git' ? 'Git 仓库' : '普通目录';
  const modeLabel = p?.mode === 'incremental' ? '增量' : p?.mode === 'full' ? '全量' : '—';
  const gitRows: DetailRow[] = record.type === 'git' && record.git
    ? [
      {
        // 只显示远端地址（用户要求：不要"托管 clone（服务端维护…）"这类描述）
        label: '仓库来源',
        value: record.git.remoteUrl ?? '本地仓库',
      },
      { label: 'Git 仓库', value: record.git.repoRoot },
      { label: '分支', value: record.git.branch ?? 'detached' },
      {
        label: '最近提交',
        value: git?.shortCommit ? `${git.shortCommit}${git.subject ? ` · ${git.subject}` : ''}` : '—',
        hint: git?.authorTime ? formatTime(git.authorTime) : undefined,
      },
    ]
    : [];
  // 顺序与两列栅格对齐（2026-10-22 视觉改造）：短字段两列、长字段独占整行。
  // ★ 源目录不再出现在这里 —— 抽屉头部已展示（mono + 复制按钮），重复展示是冗余。
  // 「切分参数」的值是「段长 / 重叠」两个数字，单看数字不知道含义与顺序（用户 2026-10-29 反馈），
  // 因此在值下方补一行 hint（由 DetailParams 渲染成小字，与值同列对齐）。
  // 文案带**实际生效**的数值（跟随 lastSync.params 变化），不写死 1000 / 150。
  const chunkSizeShown = effChunkSize ?? 1000;
  const chunkOverlapShown = effChunkOverlap ?? 150;
  const params: DetailRow[] = [
    { label: '类型', value: typeLabel },
    { label: '同步模式', value: modeLabel },
    { label: '知识库', value: record.scope },
    { label: '同名策略', value: CONFLICT_LABEL[effConflict] ?? effConflict },
    { label: '向量化', value: effVector ? '开启' : '关闭（仅全文）' },
    {
      label: '切分参数',
      value: `${chunkSizeShown} / ${chunkOverlapShown}`,
      hint: `每段目标 ${chunkSizeShown} 字符；相邻两段重叠 ${chunkOverlapShown} 字符，避免跨段语义被切断`,
    },
    ...gitRows,
    // 落点放最后：它是"这条数据源写到哪里"的结论。
    // 多映射（REQ-20261104-002）：一条「N 条」概览 + 逐条「子目录 → Group」；
    // 单映射保持原「落点 Group」单行（根保留键仍映射成「根目录」），旧观感不变。
    ...(effMappings.length > 1
      ? [
        { label: '目录 → 落点 Group', value: `${effMappings.length} 条`, full: true as const },
        ...effMappings.map((item) => ({
          label: item.subdir || '（仓库根）',
          value: item.group
            ? (isRootGroup(item.group) ? ROOT_GROUP_FIELD_LABEL : item.group)
            : '自动：按顶层子目录',
          full: true as const,
        })),
      ]
      : [{ label: '落点 Group', value: effGroup ? (isRootGroup(effGroup) ? ROOT_GROUP_FIELD_LABEL : effGroup) : '自动：按顶层子目录', full: true as const }]),
  ];

  const scheduleView = record.schedule;
  const scheduleRows: DetailRow[] = scheduleView
    ? [
      {
        label: '状态',
        value: scheduleView.enabled
          ? `开启 · ${describeSchedule(scheduleView)}`
          : scheduleView.mode === 'at' && scheduleView.repeat === 'once' && scheduleView.lastAutoFor !== null
            ? '关闭 · 已完成（仅一次）'
            : '关闭（默认）',
      },
      { label: '下次运行', value: scheduleView.nextRunAt ? formatTime(scheduleView.nextRunAt) : '—' },
      {
        label: '上次自动',
        value: scheduleView.lastAutoAt
          ? `${formatTime(scheduleView.lastAutoAt)}${scheduleView.lastAutoState ? ` · ${DATASOURCE_STATE_LABEL[scheduleView.lastAutoState]}` : ''}`
          : '—',
      },
      { label: '连续失败', value: `${scheduleView.consecutiveFailures} 次` },
    ]
    : [];
  const scheduleWarning = scheduleView && scheduleView.consecutiveFailures >= 3
    ? `连续失败 ${scheduleView.consecutiveFailures} 次 · 下个周期仍会尝试`
    : undefined;

  const fullScanned = result ? (result.files.fullScanned ?? result.files.scanned) : 0;
  const changed = result ? (sync?.git?.changedCount ?? result.files.changed ?? result.files.scanned) : 0;
  // 目录源没有 diff 语义：不展示「本次变更」（否则会显示 fullScanned，看起来像 250 篇都变了）
  const results: DetailRow[] = result
    ? [
      { label: '全量扫描', value: String(fullScanned) },
      ...(record.type !== 'directory'
        ? [{
          label: '本次变更',
          value: String(changed),
          hint: result.files.changed === undefined ? '旧快照无增量字段，按导入基准显示' : undefined,
        }]
        : []),
      { label: '处理', value: String(result.files.scanned) },
      { label: '完成', value: String(result.files.completed), hint: result.files.unchanged > 0 ? `其中内容未变 ${result.files.unchanged} 篇` : undefined },
      { label: '跳过', value: String(result.files.skipped) },
      { label: '失败', value: String(result.files.incomplete), tone: result.files.incomplete > 0 ? 'danger' : 'normal' },
      { label: '向量条目', value: String(result.vectorized) },
      { label: '全文条目', value: String(result.fullTextIndexed) },
    ]
    : [];

  // 概览与指标把「完成 / 未变 / 跳过 / 失败」拆成可比较的数字：
  // hero 表达"这次同步到底成了多少"，指标网格补齐其余维度（完成不在网格里，避免与 hero 重复）
  // ★ 分母取 files.scanned（本轮处理量），与任务详情同源；fullScanned 只作「全量扫描」明细。
  // ★ resultIsNoise：失败且计数全 0 时不生成概览 —— 否则「失败 0」与顶部「失败」徽标自相矛盾。
  const summary: DataSourceSummary | null = result && !resultIsNoise
    ? {
      scanned: result.files.scanned,
      completed: result.files.completed,
      unchanged: result.files.unchanged,
      skipped: result.files.skipped,
      failed: result.files.incomplete,
      vectorized: result.vectorized,
      fullText: result.fullTextIndexed,
    }
    : null;
  const metrics: DataSourceMetric[] = result && !resultIsNoise
    ? [
      { label: '全量扫描', value: fullScanned },
      { label: '处理', value: result.files.scanned },
      { label: '跳过', value: result.files.skipped },
      { label: '失败', value: result.files.incomplete, tone: result.files.incomplete > 0 ? 'danger' : 'normal' },
      { label: '向量条目', value: result.vectorized },
      { label: '全文条目', value: result.fullTextIndexed },
    ]
    : [];

  const times: DetailRow[] = sync
    ? [
      { label: '上次同步', value: formatTime(sync.at) },
      { label: '用时', value: formatSyncDuration(sync.durationMs) },
    ]
    : [{ label: '上次同步', value: '—' }];

  const createdRaw = sync?.result.created;
  const created = {
    items: (createdRaw ?? []).map((item) => ({ group: item.group, relation: item.relation })),
    total: sync?.result.createdTotal ?? createdRaw?.length ?? 0,
    truncated: sync?.result.createdTruncated === true,
    available: createdRaw !== undefined || sync?.result.createdTotal !== undefined,
  };
  // 变更文档同口径：`available=false` 表示旧快照没记录，不能显示成「0 篇」
  const modifiedRaw = sync?.result.modified;
  const modified = {
    items: (modifiedRaw ?? []).map((item) => ({ group: item.group, relation: item.relation })),
    total: sync?.result.modifiedTotal ?? modifiedRaw?.length ?? 0,
    truncated: sync?.result.modifiedTruncated === true,
    available: modifiedRaw !== undefined || sync?.result.modifiedTotal !== undefined,
  };

  return {
    header: {
      title: '数据源同步',
      state: status.state,
      stateLabel: status.label,
      tone: status.tone,
      active: status.active,
    },
    params,
    schedule: {
      available: scheduleView !== undefined,
      rows: scheduleRows,
      ...(scheduleWarning ? { warning: scheduleWarning } : {}),
    },
    summary,
    metrics,
    results,
    details: {
      failures: failureItems(sync),
      conflicts: conflictItems(sync),
      failureTotal: sync?.result.files.incomplete ?? 0,
      conflictTotal: sync?.result.conflicts.length ?? 0,
    },
    times,
    created,
    modified,
    pending: {
      total: pendingDelete?.total ?? 0,
      items,
      groups,
      token: pendingDelete?.token,
      computedAt: pendingDelete?.computedAt ?? 0,
      overLimit: pendingDelete?.overLimit ?? false,
      truncated: pendingDelete?.truncated ?? false,
      blocked: pendingDelete?.blocked ?? null,
      skipDetail: pendingDelete?.skipDetail,
      blockedText,
      stale: pendingDelete?.stale ?? false,
      staleReason: pendingDelete?.staleReason ?? null,
      eligibleCount: pendingDelete?.eligibleCount ?? 0,
      untouchedGroups: pendingDelete?.untouchedGroups ?? [],
    },
    notices,
  };
}

// ─── 原因与日志（REQ-20261202-001 / REQ-03）─────────────────────────

/**
 * 数据源「上次同步」→ 日志卡片模型。
 *
 * ═══ 为什么需要这层适配 ═══
 * 任务详情用 `buildLogSection(task, state)`，入参是 `TaskRecord`；数据源的 `lastSync`
 * 是**另一种快照**（`dataSourceDetailModel.ts` 文件头已定：不伪造 TaskRecord）。
 * 两者字段差异集中在这里消化，产出的是同一个 `TaskLogSection` 模型 ——
 * 于是视图层只需要一个 `TaskLogSection` 组件，不需要按数据来源分支。
 *
 * 字段映射与差异：
 *  - `taskId` → 命令 `ki log <id>`（`cliCommandFor` 对 datasource 两类操作的既有口径）；
 *  - `result.errorCode` → 元信息「错误码」行（旧快照没有该字段 → 扫 warnings 兜底）；
 *  - 无 `phase` 概念 → 该行不渲染（不编造阶段）；
 *  - 只有 `at` + `durationMs` → 耗时直接用它；`startedAt` 由二者反推（仅用于定错误码时无意义，
 *    这里不需要绝对起点，故不做反推）。
 *
 * ★ 显示条件：`failed` / `partial` 显示，`ok` / `cancelled` / 无快照不显示。
 *   cancelled 不显示是因为它没有「失败原因」可查（用户主动取消，日志没有价值）。
 * ★ 无 `taskId`（旧快照 / 旧 daemon）：显示「没有关联任务记录」，**不发请求、不报错**。
 */
export function buildDataSourceLogSection(
  lastSync: DataSourceLastSyncView | null,
  state: TaskLogState,
  scope: string,
): TaskLogSection {
  const visible = lastSync !== null && (lastSync.state === 'failed' || lastSync.state === 'partial');
  const metaRows: Array<{ label: string; value: string }> = [];
  if (lastSync) {
    /**
     * 只认 `result.errorCode`（后端失败态直接落的码）。
     *
     * ★ 刻意**不从 `warnings` 里猜**：warnings 同时装着失败码（`VECTOR_UNAVAILABLE`）
     *   和过程性提示（`GIT_UNTRACKED_SKIPPED` / `CHUNK_PARAM_CLAMPED`），
     *   两者形状完全一样（全大写+下划线），任何"按形状挑"的启发式都会把提示
     *   当失败码展示 —— 那比不显示更误导。旧快照（无 errorCode）就不显示该行，
     *   失败原文本来就在日志正文里，用户照样看得到。
     */
    const code = lastSync.result.errorCode;
    if (code) metaRows.push({ label: '错误码', value: code });
    // 数据源快照没有 phase 概念：不渲染该行，避免编造一个"阶段"
    if (lastSync.durationMs > 0) metaRows.push({ label: '耗时', value: formatSyncDuration(lastSync.durationMs) });
  }

  let body: TaskLogSection['body'];
  let copyText: string | null = null;
  /**
   * 无 taskId：不请求日志接口（`/api/tasks//log` 会 400），直接给确定结论。
   * 这是旧快照的正常路径，不是错误 —— 文案不能写成"读取失败"。
   */
  if (lastSync && !lastSync.taskId) {
    body = {
      kind: 'empty',
      notice: '该次同步没有关联的任务记录（旧版本数据），无法读取运行日志。重新同步一次即可获得完整诊断信息。',
    };
  } else {
    switch (state.phase) {
      case 'ready': {
        const { log } = state;
        if (log.expired) metaRows.unshift({ label: '记录', value: '台账已过期，元信息来自日志头行' });
        if (log.lines.length > 0) {
          body = { kind: 'lines', lines: log.lines, rotated: log.rotated, total: log.totalLines };
          copyText = log.lines.join('\n');
        } else {
          body = {
            kind: 'empty',
            notice: log.logFile
              ? '日志文件存在但还没有正文（任务刚开始或已被滚动清理）。'
              : '该任务没有运行日志（早于日志能力上线，或已被 7 天保留期清理）。',
          };
        }
        break;
      }
      case 'missing':
        body = { kind: 'empty', notice: '该任务没有运行日志（早于日志能力上线，或已被 7 天保留期清理）。' };
        break;
      case 'error':
        body = { kind: 'error', notice: `日志读取失败：${state.message}` };
        break;
      case 'loading':
        body = { kind: 'loading' };
        break;
      default:
        body = { kind: 'loading' };
        break;
    }
  }

  return {
    title: '原因与日志',
    visible,
    metaRows,
    body,
    // 无 taskId 时给不出 `ki log <id>`；命令缺省后卡片只剩「重新读取日志」，
    // 这与「没有关联任务记录」的结论一致（没有任何可复制的定位手段）
    command: lastSync?.taskId
      ? cliCommandFor('datasource-sync', scope, lastSync.taskId)
      : undefined,
    copyText,
  };
}

/**
 * 旧快照没有 `result.errorCode` 时，从 warnings 里挑错误码兜底。
 *
 * @deprecated 已不再使用 —— 见 `buildDataSourceLogSection` 里的说明：
 *   warnings 的失败码与过程性提示形状一致，靠启发式挑必然误报，
 *   宁可让旧快照不显示「错误码」行。保留此注释是为了避免有人重新引入同一做法。
 */
