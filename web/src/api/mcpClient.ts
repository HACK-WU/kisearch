/**
 * mcpClient.ts —— MCP 通信封装（C-03 已确认浏览器端可行）
 *
 * 前端与 ki mcp --http 同源（--web 提供静态页面），经 MCP SDK
 * StreamableHTTPClientTransport 直接调用 ki 的 MCP 工具，无 CORS。
 */

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import webPackage from '../../package.json';
import { notifyUnauthorized } from '@/lib/authEvents';

// ─── 类型（对齐 ki 后端返回结构） ─────────────────────

/** ki_scope_list 返回的 scope 条目（scope.ts ScopeEntry） */
export interface ScopeInfo {
  scope: string;
  kb: boolean;
  vector: boolean;
  registered: boolean;
  /**
   * 只读（REQ-20261029-001）：该 scope 禁止逐条写入（Web / MCP / CLI），
   * 但导入与数据源同步仍可更新。旧版 daemon 不返回该字段 ⇒ 视为可写。
   */
  readonly?: boolean;
  /**
   * 只读原因（REQ-20261222-001）：`datasource` = 配置了数据源自动锁定；`manual` = 手工只读名单。
   * 旧版 daemon 不返回该字段 ⇒ 按 `manual` 文案兜底。
   */
  readonlyReason?: 'datasource' | 'manual';
  wikiCount: number;
  /** 未向量化且 FTS-only 索引完整的文档数（按文档，不按 chunk/ID）。 */
  ftsOnlyDocCount: number;
  /** 有 FTS 索引的文档数（含 dense+FTS 混合）；旧版 daemon 不返回该字段。 */
  ftsDocCount?: number;
  /** Wiki 回写可用性（2026-10-27 新增；旧版 daemon 不返回该字段） */
  wikiSync?: ScopeWikiStatusInfo;
  /**
   * 未收口事件数（总览表「未收口」列；2026-12-11）。
   *
   * `null` = 读不到（服务端返回 null，表格渲染 `—`）；**缺省** = 旧版 daemon
   * 或本次未请求该字段（同样按 `—`，不能当 0 —— 0 会被读成「确认没有未收口事件」）。
   */
  openEvents?: number | null;
  /**
   * AI 沉淀专用库标记（REQ-20261208-001 · D16；旧版 daemon 不返回该字段）。
   * 仅 registry 里登记过的 `{原库}-wiki` 带值 —— 前端据此显示「AI 沉淀」徽标。
   */
  aiSink?: { eventScope: string };
  /**
   * 调用量与冷热（REQ-20261112-001）。
   *
   * - `undefined` / `null` = **统计不可用**（旧版 daemon 未实现 / 统计文件缺失或损坏）
   *   ⇒ 三列一律渲染 `—`，**不得渲染 0**（0 会被读成「确实没人用」）。
   * - 非 null 时 `d7 / d30 / d90` 固定存在，切换窗口是纯本地行为、不产生请求。
   */
  usage?: ScopeUsageInfo | null;
}

/** 冷热档位。`'unused'` 的准确含义是「**本窗口内** 0 次调用」，不是「从未使用」 */
export type ScopeHeat = 'hot' | 'warm' | 'cold' | 'unused';

/** 单个窗口档位的聚合结果 */
export interface ScopeUsageWindowInfo {
  /** 窗口内检索类调用次数（含失败；管理类浏览不计） */
  read: number;
  write: number;
  /** 窗口内只读取件（下载）次数；可选以兼容旧 daemon。不计入热度，仅用于区分「仅下载」文案 */
  download?: number;
  /** 窗口内最近一次调用（毫秒）；0 = 窗口内无调用 */
  lastUsedAt: number;
  heat: ScopeHeat;
  /** 该 scope 在本窗口内被统计覆盖的天数；小于窗口天数时数字加 `*` 角标 */
  coveredDays: number;
}

/** 调用量与冷热（`ScopeInfo.usage`） */
export interface ScopeUsageInfo {
  d7: ScopeUsageWindowInfo;
  d30: ScopeUsageWindowInfo;
  d90: ScopeUsageWindowInfo;
  /** 统计起始日期（全局最早），YYYY-MM-DD */
  since: string;
  /** 最近一次落盘时间（ISO） */
  updatedAt: string;
}

/**
 * Wiki 回写状态。
 *
 * ⚠️ `enabled` 只是配置开关：`enabled:true` + `writableDir:null` 表示**配了但用不了**
 * （典型：单文件导入把 source 块写成文件路径，且没配 wikiSync.sourceDir）。
 */
export interface ScopeWikiStatusInfo {
  enabled: boolean;
  /** 实际可用的回写根目录；null = 不可用 */
  writableDir: string | null;
  /** 回写目录来源 */
  writableFrom: 'source' | 'wiki-sync' | null;
  /** source 块被判为不可用的原因 */
  rejectReason?: string;
}

export interface SearchHit {
  group?: string;
  relation?: string;
  sourcePath?: string;
  score?: number;
  indexType?: 'dense' | 'fts';
  ftsId?: string;
  ftsIds?: string[];
  original?: string;
  originalRetrieved?: boolean;
  deduplicated?: boolean;
  content?: string;
  originalExcerpt?: string;
  matches?: Array<{ lineStart: number; lineEnd: number; excerpt: string }>;
  /** 全文模式下已复核的命中区域数；不完整时为已知下界。 */
  matchCount?: number;
  /** 全文模式下 matchCount 是否为完整计数。 */
  matchCountComplete?: boolean;
  /** 全文模式下是否达到区域上限，或计数不完整而保守标记可能截断。 */
  matchesTruncated?: boolean;
  totalLines?: number;
  memoryId?: string;
  /** 本条命中向量的 tag（多 tag 文档去重后只保留一条命中，此字段仅含其一） */
  tag?: string;
  /** 文档级自定义标签全量（来自 relations-cache relation.tags 反查） */
  tags?: string[];
  [k: string]: unknown;
}

/** 检索来源（REQ-20261225-003 · S-01）：all=wiki+记忆（默认），wiki 只搜文档，memory 只搜记忆 */
export type SearchSource = 'all' | 'wiki' | 'memory';

/**
 * 记忆分区条目（`SearchResult.memories`）：只展示 title / 锚点 / 正文。
 * 不含 keywords / memoryId / scope / relation（查询结果不需要详情 URL）。
 */
export interface MemorySearchHit {
  title: string;
  anchor: string;
  content: string;
  score?: number;
  /** 正文被查询侧截断（写入限 2000 字，查询最多展示 500 字）时为 true */
  truncated?: boolean;
}

export interface SearchResult {
  results?: SearchHit[];
  /** 记忆分区（REQ-20261225-003）：source=wiki 或不含记忆时缺省 */
  memories?: MemorySearchHit[];
  /** 记忆命中候选池总数（被 memory_limit 截断时 > memories.length） */
  memoryTotal?: number;
  total?: number;
  /** O1：语义侧降级为关键词检索（查询 embedding 超时/网络失败）时为 true，此时 score 为 BM25 原始分 */
  degraded?: boolean;
  /** 降级原因，用于向用户解释分数口径变化 */
  degradedReason?: string;
  mode?: 'hybrid' | 'fulltext';
  /** 被跳过或受召回上限影响的 scope（strict 未注册 / 无向量 Collection / 单成员检索失败 / 引擎候选上限）——不展示即为静默漏召回 */
  skipped?: { scope: string; reason: string }[];
  /** 返回结果按来源库计数（仅多库 / 视图检索）：用于判断覆盖面，避免"单库吃满名额"被误读为其他库没内容 */
  matchedByScope?: { scope: string; count: number }[];
  /** 多 scope / 视图检索时实际检索的库列表（单库不返回） */
  scopes?: string[];
  /** 本次请求涉及的视图名（缺省 = 纯 scope 请求） */
  matchedViews?: string[];
  /** 结构化错误码（ok=false 时），如 VECTOR_DIMENSION_MISMATCH */
  code?: string;
  /**
   * 纯后端检索耗时（ms，REQ-20261202-002 R1）：scope/视图展开 → 向量+全文 fan-out
   * → 重排 → 原文回填，**不含**网络与排队。旧版服务端不下发，缺失时前端自行兜底计时。
   */
  durationMs?: number;
  [k: string]: unknown;
}

export interface ModuleInfoResult {
  ok?: boolean;
  content?: string;
  error?: string;
  hint?: string;
  [k: string]: unknown;
}

export interface StoreResult {
  ok?: boolean;
  /** ok=false 时的失败原因（MCP 工具把可预期失败以 `{ok:false,error}` 正常返回） */
  error?: string;
  /** ok=true 但需要用户知道的降级（如正文超长、向量写入不全） */
  warning?: string;
  /** dense 向量是否写入；false 时内容仍在 KB，只是检索降级 */
  vectorStored?: boolean;
  vectorReason?: string;
  [k: string]: unknown;
}

// ─── MCP client 单例 ──────────────────────────────────

let client: Client | null = null;
let connecting: Promise<Client> | null = null;

async function getClient(): Promise<Client> {
  if (client) return client;
  if (connecting) return connecting;
  connecting = (async () => {
    const transport = new StreamableHTTPClientTransport(
      new URL('/mcp', window.location.origin),
    );
    const c = new Client({ name: 'ki-web', version: webPackage.version });
    await c.connect(transport);
    client = c;
    return c;
  })();
  try {
    return await connecting;
  } finally {
    connecting = null;
  }
}

/** 会话失效后重建（服务重启/空闲回收） */
export async function reconnect(): Promise<void> {
  client = null;
  connecting = null;
  await getClient();
}

/**
 * 调用 MCP 工具，返回解析后的 JSON。
 * callTool 的 content[0].text 是 JSON 字符串（ki 工具返回结构化数据）。
 */
function isUnauthorized(err: unknown): boolean {
  const code = (err as { code?: unknown } | null)?.code;
  return code === 401 || code === '401';
}

/**
 * 工具层失败（MCP `isError: true`）。
 *
 * ★ 必须与「连接断了」分开：`callTool` 原来把所有异常都当成传输故障，
 *   重连后**重放同一次写入**。业务失败重放不但没用，还可能把一次已被服务端
 *   拒绝的写操作再打一遍。这里用独立类型把它挡在重试之前。
 */
export class McpToolError extends Error {
  readonly code = 'MCP_TOOL_ERROR';
  constructor(message: string) {
    super(message);
    this.name = 'McpToolError';
  }
}

async function callOnce<T>(name: string, args: Record<string, unknown>): Promise<T> {
  const c = await getClient();
  const res = await c.callTool({ name, arguments: args });
  const content = res.content as { type?: string; text?: unknown }[] | undefined;
  const text = content?.[0]?.text;
  /**
   * `isError` 是 MCP 的「工具执行失败」标准位，此前被整条链路忽略：
   * 它的 text 不是结构化结果，却被当成正常返回值继续往下走 —— Web 写入页因此
   * 把失败渲染成「写入成功」（本次 bug 的直接原因）。工具错误一律抛出。
   */
  if (res.isError) {
    throw new McpToolError(typeof text === 'string' && text.trim() ? text : `工具 ${name} 执行失败`);
  }
  if (typeof text !== 'string') return text as T;
  try {
    return JSON.parse(text) as T;
  } catch {
    return text as unknown as T;
  }
}

export async function callTool<T = unknown>(name: string, args: Record<string, unknown>): Promise<T> {
  try {
    return await callOnce<T>(name, args);
  } catch (err) {
    // 401 = 会话失效，交给 AuthProvider 统一跳登录；不要重连后重复请求
    if (isUnauthorized(err)) {
      notifyUnauthorized('mcp');
      throw err;
    }
    // 业务失败：重试必然同一结果，直接交给调用方
    if (err instanceof McpToolError) throw err;
    // 其它错误（如服务重启）→ 重建后重试一次
    await reconnect();
    try {
      return await callOnce<T>(name, args);
    } catch (retryErr) {
      if (isUnauthorized(retryErr)) notifyUnauthorized('mcp');
      throw retryErr;
    }
  }
}

// ─── 业务工具封装 ─────────────────────────────────────

/** 视图成员的元信息（视图模式下判断只读/向量可用性的唯一来源） */
export interface ViewMemberMeta {
  scope: string;
  kb: boolean;
  vector: boolean;
  readonly: boolean;
  /** 只读原因（REQ-20261222-001）：datasource / manual；旧 daemon 不下发 */
  readonlyReason?: 'datasource' | 'manual';
  /** 向量集合维度状态；旧 daemon 不下发（与 viewsApi.ts 同口径） */
  dimensionState?: 'ok' | 'mismatch' | 'unknown';
}

/** 知识视图：多个 scope 的只读聚合，可当 scope 用 */
export interface ViewInfo {
  view: string;
  members: string[];
  /** 与 members 同序 */
  memberMeta: ViewMemberMeta[];
  availableCount: number;
  /** 两层（KB/向量）都不存在的成员 */
  missing: string[];
}

export interface ScopeListResponse {
  ok?: boolean;
  scopeMode?: string;
  count?: number;
  scopes: ScopeInfo[];
  /**
   * 视图定义。缺省 = 旧版 daemon 不支持视图（前端按「无视图」降级，
   * 顶栏退化成改造前的平面列表）。
   */
  views?: ViewInfo[];
  /**
   * 视图定义读取失败（已按「无视图」降级）。
   *
   * ★ 与 `views` 缺省是两件事：有该字段 = **没读成**，此时 `views` 缺省
   *   不代表"一个视图都没建"。页面当前不展示它（视图数据走 `/api/views`），
   *   但契约必须收录，否则将来要用时无从察觉。
   */
  viewsWarning?: string;
  /**
   * 图集库映射（2026-11-27）：主库 → 图集库。
   *
   * ★ 缺省 = 旧版 daemon 不返回（前端按 `-atlas` 后缀兜底），或映射配置无效被降级。
   *   前端**不自己推导**：有该字段时必须用它，否则配置里的显式映射会失效。
   */
  atlas?: {
    suffix: string;
    mappings: Record<string, string>;
  };
  /** 向量层是否可用；false 表示已降级为仅 KB 层枚举（如向量库被导入进程持锁） */
  vectorAvailable?: boolean;
  /** 向量层不可用原因（降级时用于悬停提示） */
  vectorReason?: string;
  /**
   * 分页元信息（`ki_scope_list` 默认只回热度前 10）。
   *
   * ★ 本页请求的是 `limit: 0`（全量），故 `returned === total`、`hasMore === false`；
   *   收这几个字段只为让契约可见 —— 将来若总览页改成分页，不必再改接口。
   *   缺省 = 旧版 daemon 不支持分页参数（此时 `scopes` 本就是全量）。
   */
  total?: number;
  returned?: number;
  hasMore?: boolean;
  nextOffset?: number | null;
  /** 热度统计窗口（天）：本次请求固定 7 天（页面切窗口走本地 usage 三档） */
  window?: number;
  /** 排序主键：本次固定 heat（页面自己再按列排，见 scopeUsageTable） */
  sort?: string;
  /** 统计不可用（所有行 usage 为 null）→ 服务端按文档数降序兜底，此时「前 N」不是热榜 */
  statsUnavailable?: boolean;
  /** 统计起始日期（YYYY-MM-DD）；缺省 = 统计不可用 */
  statsSince?: string;
  /** 统计最近一次落盘时间（ISO）；缺省 = 统计不可用 */
  statsUpdatedAt?: string;
}

export async function kiScopeList(): Promise<ScopeListResponse> {
  /*
   * ★ 三个参数缺一不可，否则页面会静默缺数据：
   *   · `limit: 0`     —— 工具默认只回热度前 10，本页要「一次拿全量、切 7/30/90 天纯本地」
   *                       （见 DashboardPage 的 windowDays 注释）；顶栏 scope 选择器与只读态
   *                       判断共用这份列表，被截断会连带范围缩水。
   *   · `verbose: true` —— 默认不下发 `usage` 三档，而冷热表切窗口完全依赖它（不发即全变 `—`）。
   *   · `views: 'full'` —— 默认视图块只有摘要（无 `memberMeta`），而视图成员的只读态 / 文档数
   *                       只有这里拿得到（`useMemberReadonly`、`ScopeSelect` 的只读徽标）。
   *   · `events: true`  —— 默认不算未收口事件数（要逐 scope 读事件目录），而总览表新增的
   *                       「未收口」列依赖它；只对本次返回的行计算，不扩大 AI 侧开销。
   */
  return callTool<ScopeListResponse>('ki_scope_list', { limit: 0, verbose: true, views: 'full', events: true });
}

export async function kiSearch(
  query: string,
  opts: {
    scope?: string;
    tags?: string[];
    threshold?: number;
    limit?: number;
    timeout?: number;
    mode?: 'hybrid' | 'fulltext';
    /** 多库（视图）排序算法；semantic-similarity 为默认（绝对相似度 + 字面强度） */
    ranking?: 'semantic-similarity' | 'semantic-fts-dominant' | 'semantic-fts-boost' | 'weighted' | 'dynamic-ratio' | 'semantic-first' | 'calibrated-semantic' | 'calibrated-adaptive';
    /** 语义补充系数（仅 calibrated-semantic 生效） */
    semanticBonus?: number;
    /** 检索来源（缺省 all = wiki + 记忆；旧 daemon 不识别该参数时忽略） */
    source?: SearchSource;
    /** 记忆分区条数上限（1~20，缺省 5；仅 source=all/memory 生效） */
    memoryLimit?: number;
  } = {},
): Promise<SearchResult> {
  return callTool<SearchResult>('ki_search', {
    query,
    ...(opts.scope ? { scope: opts.scope } : {}),
    ...(opts.source && opts.source !== 'all' ? { source: opts.source } : {}),
    ...(opts.memoryLimit !== undefined ? { memory_limit: opts.memoryLimit } : {}),
    ...(opts.tags && opts.tags.length > 0 ? { tags: opts.tags.join(',') } : {}),
    ...(opts.threshold !== undefined ? { threshold: opts.threshold } : {}),
    ...(opts.limit !== undefined ? { limit: opts.limit } : {}),
    ...(opts.timeout !== undefined ? { timeout: opts.timeout } : {}),
    ...(opts.mode ? { mode: opts.mode } : {}),
    ...(opts.ranking ? { ranking: opts.ranking } : {}),
    ...(opts.semanticBonus !== undefined ? { semantic_bonus: opts.semanticBonus } : {}),
    include_original: true,
  });
}

export async function kiGetModuleInfo(
  scope: string,
  group: string,
  relation: string,
): Promise<ModuleInfoResult> {
  return callTool<ModuleInfoResult>('ki_get_module_info', { scope, group, relation });
}

export async function kiStore(args: {
  scope: string;
  content: string;
  tags?: string[];
}): Promise<StoreResult> {
  return callTool<StoreResult>('ki_store', {
    scope: args.scope,
    text: args.content,
    ...(args.tags && args.tags.length > 0 ? { tags: args.tags.join(',') } : {}),
  });
}

export async function kiSyncRelation(args: {
  scope: string;
  group: string;
  relation: string;
  content: string;
  vector?: boolean;
  tags?: string[];
}): Promise<StoreResult> {
  const result = await callTool<StoreResult>('ki_sync_relation', {
    scope: args.scope,
    group: args.group,
    relation: args.relation,
    module_info: args.content,
    ...(args.vector !== undefined ? { vector: args.vector } : {}),
    ...(args.tags && args.tags.length > 0 ? { tags: args.tags.join(',') } : {}),
  });
  /**
   * `ki_sync_relation` 把**可预期失败**（参数校验、scope 写锁、向量前置检查…）
   * 以 `{ok:false,error}` 正常返回，不改用 isError —— 只看 isError 仍会把失败当成功。
   * 这里统一转成异常，让所有 UI 调用方走既有的 `catch → 写入失败` 分支。
   */
  if (result && result.ok === false) {
    throw new McpToolError(String(result.error ?? '写入失败（服务端未给出原因）'));
  }
  return result;
}
