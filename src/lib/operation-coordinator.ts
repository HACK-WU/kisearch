import os from 'node:os';
import { SCOPE_LESS_ENUM_TOOL_NAMES, isSearchTool } from './mcp-tools/tool-access.js';
import { recordScopeUsage, type UsageKind } from './scope-usage.js';

export interface OperationRequest {
  operation: string;
  params: unknown;
}

/**
 * 任务类型（REQ-20261009-003 S-01 队列分层）：
 * - `write`（默认）：普通任务（含短写与其它引擎操作），与同 scope 的其它任务互斥。
 * - `engine-only`：**长引擎任务**（如导入），其元数据写入全部包在 `runMetadataCommit`
 *   窗口内。它仍与其它 write/engine-only 互斥，但 **不阻塞 `read` 任务**——
 *   这正是"导入期间仍可浏览"的关键。
 *   ⚠️ 只有真正满足"元数据写全在提交窗口内"的任务才能用它；否则读会与元数据写并发。
 * - `read`：**只读任务**（2026-10-13 修订）。判定与边界：
 *   ① 不得写元数据 —— 若确有评分回写之类的小写，必须自包 `runMetadataCommit` 窗口
 *      （如 `executeGetModuleInfo` 的 recordUse）；
 *   ② 不得写引擎（向量层）；**允许只读地访问 zvec**（检索 / 扫描）；
 *   ③ 与「元数据提交窗口」互斥，与 `engine-only` 长任务及短写任务并行。
 *   ★ ② 的放宽依据（2026-10-13 隔离实测，`temp/exp-read-lane-engine-concurrency.ts`）：
 *   10.6s 导入（346 chunk 向量写）期间引擎直读 **68–220ms**，与空闲基线 276ms 同量级
 *   —— zvec worker 对读写请求串行服务、读会插空执行，不会被写长任务压满；
 *   open/close/probe 另有 `serializeEngineOp` 串行化、LRU 有 lease/activeUses 保护。
 *   原文"read 必须不打开 zvec"是保守假设，它把浏览页正文（MCP）、CLI 读详情、
 *   chat 读文档等一并挡在导入之后（实测这些读排到队尾、等满整个向量化）。
 *   ★ 检索同为只读（`ki_search` / `search`，2026-10-13 用户拍板放开）：实测导入期间
 *   直连检索 735–820ms 返回，而经 `write` 入队时要等满整个导入（实测 4921–4991ms）；
 *   放开后的代价是**结果可能是中间态**（向量已分批写、元数据未提交 ⇒ 原文召回降级），
 *   由既有降级机制兜底，用户已确认接受。
 *   ⚠️ 仍**不**登记 `tag-list`（全库扫描重读）与 `doc-list`（向量层列举）：结果在导入
 *   期间不可信且非交互刚需，保持 `write` 串行更稳。
 */
export type TaskKind = 'write' | 'read' | 'engine-only';

/**
 * 读任务登记表（**单一真相**）：按 operation 名登记"只读任务"。
 * 登记依据：不写元数据（或写全部入提交窗口）且不写引擎。
 * ★ 新增读类 operation 必须在此登记，否则缺省落到 `write`（又会挡住读）——
 *   这正是 2026-10-13 现场缺陷的成因（MCP 通道整体缺省 write）。
 * 回归锚点：`test/coordinator-read-lane.test.ts`。
 */
const READ_OPERATIONS = new Set<string>([
  // CLI / daemon（daemon-rpc 按 operation 名推导 kind）
  'get-module-info',
  'get-module-info-batch',
  'group-list',
  'query-group', // 过渡别名（一个版本）
  // CLI `ki search`（语义 + 全文检索）：纯读（不写元数据/引擎），2026-10-13 用户拍板放开 ——
  // 实测导入期间直连检索 735–820ms 返回（经 write 入队则要等满整个导入）。
  'search',
  // HTTP（mcp-http-api 已显式传 'read'，此处登记作双保险）
  'doc-list-api',
  'doc-get-api',
  'doc-edit-read',
  // 回写 Wiki 的预检（2026-12-07）：只算路径 + 比一次文件内容，不写任何东西 ⇒ read 通道
  'doc-wiki-writeback-read',
  'asset-read-api',
  // 图集只读端点（REQ-20261120-003）：只 stat/读 .atlas/ 下的文件，不打开引擎，
  // 导入期间也应能打开页面看图集。
  'atlas-status-api',
  'atlas-view-api',
  // 任务中心「重试未完成」入口的只读判据（2026-10-13）：只读清单文件 + 源目录存在性，
  // 不打开引擎、不写元数据 ⇒ 登记为 read（否则导入期间任务详情查询会被排到队尾）。
  'import-incomplete-api',
  // 知识治理 · 记忆（REQ-20261224-004）只读端点：只读本地元数据/缓存，不写任何东西；
  // 不登记会缺省落 `write`（与导入长任务串行阻塞几十秒，见 A-03 验证结论）。
  'memory-list-api',
  'memory-activities-api',
  'memory-wiki-candidates-api',
  // 记忆详情打开计数（REQ-20261225-003 · S-04）：只写使用计数元数据，走 read 车道
  'memory-use-api',
  // ⚠️ 刻意**不登记** `doc-list`（CLI `ki doc list`）：它是向量层管理面扫描
  //（executeDocList 打开引擎列举向量文档），不是"纯元数据读"，且其结果在导入期间
  // 本就是中间态 —— 保持 write 串行更稳（浏览页用的是 `doc-list-api`，不受影响）。
]);

/**
 * MCP 读工具白名单（MCP HTTP 通道与 chat 工具通道**共用**）：
 * 一律不写引擎；`ki_get_module_info` 的评分回写已入提交窗口。
 * - `ki_get_module_info` / `ki_group_list`：引擎访问是**条件性**的
 *   （精确命中即不打开 zvec，仅模糊兜底才检索）。
 * - `ki_search`：每次必开引擎，但**只读**（检索 + 反查 + 原文召回），
 *   2026-10-13 用户拍板放开 —— 导入期间可搜（约 1s 返回），代价是结果可能为中间态。
 * ⚠️ `ki_tag_list` 不在列（全库扫描重读，结果在导入期间不可信）。
 * ⚠️ 一次 MCP 请求含多个 tools/call 时，混入任一**非**白名单工具即整批回退 `write`
 *   （见 `kindForMcpToolNames`）—— 例如 AI 同时调 `ki_search` + `ki_sync_relation`
 *   会整批排队，这是刻意的保守语义。
 */
const READ_MCP_TOOLS = new Set<string>([
  'ki_get_module_info',
  /**
   * 取图（REQ-20261123-008）：纯本地文件读，无 embedding、零元数据写。
   * 落 write 串行会让「导入期间看图」排在几十秒之后（与 `ki_get_module_info` 同理）。
   *
   * ★ 2026-11-25 起该工具**只在内部对话面存在**（对外 `/mcp` 已移除，
   *   见 `mcp-tools/tool-access.ts::INTERNAL_ONLY_TOOL_NAMES`）；本行仍必要 ——
   *   去掉后 chat 的看图调用会被判成 write 车道，排到导入之后。
   */
  'ki_get_image',
  /**
   * 源码只读（REQ-20261127-001）：纯本地文件读，无 embedding、无元数据写。
   * 落 write 串行会让「对话里读代码」排到导入之后。
   */
  'fs_read',
  'fs_grep',
  'fs_find',
  'fs_ls',
  /**
   * 知识治理的三个枚举（REQ-20261113-004 · S-06）：只读纯查、无 embedding，
   * 与 `ki_group_list` 同性质 —— 落 write 串行会让它们排在导入后面几十秒。
   * `ki_event_edit stage` **不在此列**：它要摘/建索引，必须走写串行。
   */
  'ki_lifecycle_list',
  'ki_event_list',
  'ki_event_type_list',
  /** 单事件详情（纯读本地文件：事件 / 分片 / 日志 / 草稿），无 embedding，落 write 串行会被导入阻塞 */
  'ki_event_get',
  /** 对话事件作用域只读工具（REQ-20261217-003）：纯本地读，与 get_module_info 同性质 */
  'event_doc_read',
  'ki_group_list',
  'ki_search',
  /** AI 规则只读列表（S-04）：只读规则文件，不碰 KB 引擎，可与其他读并行 */
  'ki_rule_list',
  /**
   * `ki_ask`（REQ-20261113-001 · S-02 §3.2 决策「调度车道」）：
   * 对库只做**只读检索**（与 ki_search 同性质），LLM 调用不经过 coordinator。
   * 若落到 write 串行车道，一次 6~45s 的问答会把同 scope 的导入/写入/同步全部阻塞。
   */
  'ki_ask',
]);

/**
 * 按 operation 名推导任务类型（S-01 的**默认规则**，kind 的唯一真相）。
 * - `import` → `engine-only`：导入的元数据写全部包在 `runMetadataCommit` 窗口内，
 *   其向量化长尾不应阻塞同 scope 的纯元数据读（`/doc/list`、`/doc/edit` GET）。
 * - 其余 → `write`（保守：未见"元数据写全部入窗"的操作一律不得旁路读，
 *   如 rebuild-vector / restore-snapshot / sync-relation）。
 *
 * ★ 为什么 `submit` 的缺省值走本函数、而不是硬编码 `'write'`：真实入口有两个 ——
 *   `daemon-rpc` 与 `mcp-http-api` 的 `runImportJob`。靠"每个入口记得传 kind"已经
 *   出过一次事故：daemon 入口标了 engine-only，HTTP 入口漏标，而现场报障链路
 *   （`/api/doc/list` 25s 超时）正是 HTTP。改为按 operation 推导后，任何入口
 *   （含未来新增）漏传参数都不会退回"读被导入阻塞"的旧语义。
 * 回归锚点：`test/coordinator-read-lane.test.ts` 用例 ⑨。
 */
export function kindForOperation(operation: string | undefined): TaskKind {
  // S-01/S-04（REQ-20261009-003 评审 #1）：**必须在此登记**新 operation，
  // 否则它会缺省落到 `write`（与 read 互斥）——索引整理会把刚放开的读又挡回去。
  // 登记依据：该类任务的元数据写全部包在提交窗口内（import），或本就不碰元数据
  //（vector-optimize 只调引擎 optimize）。
  // datasource-add-remote（S-05）：clone 是分钟级网络任务，期间零元数据写；
  // 结束时只原子写 datasource.json / initScope —— 读侧最多看到「尚未登记」，
  // 不会读到半截，故按长任务放行读通道（否则同 scope 浏览会被 clone 阻塞）。
  if (
    operation === 'import'
    || operation === 'vector-optimize'
    || operation === 'datasource-sync'
    || operation === 'datasource-add-remote'
    // dir-sync：只动 git 工作树（不碰知识库元数据）⇒ 拉取期间读通道必须保持可用
    || operation === 'dir-sync'
    // wiki-export（REQ-20261223-001）：只读 local KB 写外部 wiki 目录，不写元数据/引擎 ⇒ 引擎类长任务
    || operation === 'wiki-export'
  ) return 'engine-only';
  if (operation && READ_OPERATIONS.has(operation)) return 'read';
  // chat 通道的 operation 形如 `chat-mcp-<tool>`（chat/mcp-tool-registry.ts）：
  // 读工具与 MCP HTTP 通道共用同一白名单，避免两处各写一份判断再漂移。
  if (operation?.startsWith(CHAT_MCP_PREFIX)) {
    const tool = operation.slice(CHAT_MCP_PREFIX.length);
    if (READ_MCP_TOOLS.has(tool)) return 'read';
  }
  return 'write';
}

/** chat 工具通道的 operation 前缀（与 chat/mcp-tool-registry.ts 保持一致） */
const CHAT_MCP_PREFIX = 'chat-mcp-';

/**
 * MCP HTTP 通道（一次请求可含多个 tools/call）：**全部**工具都属读白名单
 *（或无 scope 的枚举工具 `ki_scope_list` / `ki_view_list`，它们走不占 scope 的只读通道）
 * 时才判 `read`；出现任何写工具即回退 `write`（保守）。
 *
 * 为什么必须整批判定：批量请求里混入一个写工具，若整体判 read，写就会绕过与
 * 长任务/短写的互斥（数据风险），故宁可让整批退回 write。
 *
 * ⚠️ 枚举工具清单取自 `mcp-tools/tool-access.ts::SCOPE_LESS_ENUM_TOOL_NAMES`
 *   （口径是「无 scope 参数的本地枚举」，与只读 Token 白名单是两个不同维度，故不合并）。
 */
export function kindForMcpToolNames(toolNames: readonly (string | undefined)[]): TaskKind {
  let sawTool = false;
  for (const name of toolNames) {
    if (name === undefined) continue;
    sawTool = true;
    if (SCOPE_LESS_ENUM_TOOL_NAMES.includes(name)) continue;
    if (!READ_MCP_TOOLS.has(name)) return 'write';
  }
  // 无 tools/call（resources/read 等）不在此判定范围内：保守回退 write。
  return sawTool ? 'read' : 'write';
}

export interface OperationResult<T = unknown> {
  result: T;
  queue: { scope: string; queuedMs: number; runMs: number; activeWorkers: number; maxWorkers: number };
}

/** 一次用量记账的目标：某个 scope 上的一次读或写 */
export interface UsageTarget {
  scope: string;
  kind: UsageKind;
}

/**
 * 计入「查询」的检索类 operation。
 *
 * ★ 与 `READ_OPERATIONS` 刻意不同：那个集合回答「能否与长任务并行」，包含
 *   `doc-list-api` / `doc-get-api` / `asset-read-api` 等**管理类读**。
 *   把它们算成「查询」，管理员在浏览页翻几次就能把一个库刷成「热」，
 *   而它可能一次 AI 检索都没有（REQ-20261112-001 challenger 意见 2）。
 */
const SEARCH_OPERATIONS: ReadonlySet<string> = new Set([
  'search',
  'group-list',
  'query-group',
  'get-module-info',
  'get-module-info-batch',
]);

/**
 * 计入「写入」的 engine-only 操作（真正产生 / 恢复数据的）。
 * `vector-optimize`（索引优化）、`datasource-add-remote`（登记远程源）属运维动作，不计。
 */
const ENGINE_WRITE_OPERATIONS: ReadonlySet<string> = new Set([
  'import',
  'datasource-sync',
  'restore',
  'rebuild-vector',
]);

/**
 * 把「operation + 调度 kind」折算成用量口径：`read` / `write` / **`null`（不计）**。
 *
 * 三态而非两态的原因见 `SEARCH_OPERATIONS` 的注释：管理类读既不是检索也不是写入。
 */
export function classifyUsage(operation: string, kind: TaskKind): UsageKind | null {
  if (kind === 'engine-only') {
    return ENGINE_WRITE_OPERATIONS.has(operation) ? 'write' : null;
  }
  if (kind === 'read') {
    // chat 通道的 operation 形如 `chat-mcp-<tool>`，按工具名判是否检索类
    if (operation.startsWith(CHAT_MCP_PREFIX)) {
      return isSearchTool(operation.slice(CHAT_MCP_PREFIX.length)) ? 'read' : null;
    }
    return SEARCH_OPERATIONS.has(operation) ? 'read' : null;
  }
  return 'write';
}

/** 未显式提供 usageTargets 时，由 scopes × classifyUsage 推导 */
function deriveUsageTargets(scopes: string[], kind: TaskKind, operation: string): UsageTarget[] {
  const usageKind = classifyUsage(operation, kind);
  if (usageKind === null) return [];
  const out: UsageTarget[] = [];
  for (const scope of scopes) {
    // 全局哨兵不是真实 scope，记进去只会污染统计
    if (scope === GLOBAL_SCOPE) continue;
    out.push({ scope, kind: usageKind });
  }
  return out;
}

type Handler = (params: any) => Promise<unknown> | unknown;
interface Pending {
  request: OperationRequest;
  handler: Handler;
  /**
   * 本任务占用的 scope 集合。
   * - 普通任务：其触及的 scope 列表（多 scope 检索 = 涉及的全部分片）
   * - GLOBAL_SCOPE：需要独占全部 scope 的操作（如全量一致性快照）
   * - 空数组：只读通道，不与任何 scope 互斥（如 scope 枚举，自带 fastFail 降级）
   */
  scopes: string[];
  /** 任务类型：`read` = 纯元数据读，只与「元数据提交窗口」互斥（S-01） */
  kind: TaskKind;
  /**
   * 用量记账目标。省略时由 `scopes × kind` 推导（`deriveUsageTargets`）。
   * 只有 MCP HTTP 通道需要显式传 —— 它一个请求可含多个 tools/call，整批 `kind`
   * 是混算的，必须按工具逐条给出精确的 (scope, read/write)。
   */
  usage?: readonly UsageTarget[];
  enqueuedAt: number;
  resolve: (value: OperationResult) => void;
  reject: (reason: unknown) => void;
}

/**
 * 需要独占全部 scope 的哨兵。
 * 注意：它同时是 validateScope 的保留字（见 lib/scope.ts），用户 scope 不得同名，
 * 否则该 scope 的请求会被误判为全局独占操作，与所有其他 scope 互相阻塞。
 */
export const GLOBAL_SCOPE = '__global__';

/**
 * 业务级调度器：同 scope 串行、不同 scope 有界并行。
 *
 * 互斥判据是「scope 集合是否相交」，而不是「是否存在等待中的全局任务」：
 * 一个待执行的全局任务只阻止新的全局任务与新的分片任务启动条件成立，
 * 不会冻结与它无关的 scope。此前实现用 `if (activeWorkers > 0) return` 冻结
 * 整个 pump，导致一次 scope 枚举就能把无关 scope 的 30ms 短写拖到 4.5s
 *（实测 149 倍），违反「不同 scope 在资源允许时可重叠执行」。
 */
export class OperationCoordinator {
  readonly maxWorkers: number;
  /**
   * 全局独占任务的防饥饿宽限期（ms）。
   *
   * 全局任务要求 activeWorkers === 0 才能启动。若在它排队期间仍无限制地启动
   * 新普通任务，持续写流量会让它永远等不到窗口（饥饿）—— 而客户端对全局等
   * 长任务已取消超时，饥饿会表现为命令永久挂起，比队头阻塞更糟。
   * 宽限期内不冻结普通 scope（保住“无关 scope 不被拖慢”），超期后停止启动
   * 新的普通任务，让在跑任务自然收敛，全局任务随后独占执行。
   * 可经构造函数调小以便测试。
   */
  readonly globalGraceMs: number;
  /** 单一 FIFO 队列；按 enqueuedAt 顺序取第一个「与在跑任务不冲突」的项。 */
  private readonly queue: Pending[] = [];
  /** scope → 在跑任务数。同一 scope 计数 >0 时该 scope 的新任务不得启动。 */
  private readonly running = new Map<string, number>();
  /**
   * scope → 其中 `engine-only`（长引擎任务）的在跑数（REQ-20261009-003 S-01）。
   * `read` 任务可旁路这部分占用，但仍须等待非 engine-only 的写任务与提交窗口。
   */
  private readonly runningEngineOnly = new Map<string, number>();
  /**
   * 正在提交元数据的 scope → 嵌套深度（REQ-20261009-003 S-01）。
   * 只有 `read` 类型任务在该窗口内等待；窗口由 `runMetadataCommit`（异步）与
   * `withMetadataCommitSync`（同步，用于回滚等路径）包裹，通常秒级。
   * 用计数而非 Set：窗口可嵌套（Phase 4 的异步窗口内含同步窗口），内层退出不得提前放开。
   */
  private readonly committing = new Map<string, number>();
  private globalRunning = false;
  private activeWorkers = 0;

  constructor(
    maxWorkers = Math.max(1, Math.min(4, os.cpus().length)),
    globalGraceMs = 5_000,
  ) {
    this.maxWorkers = maxWorkers;
    this.globalGraceMs = globalGraceMs;
  }

  submit(
    request: OperationRequest,
    handler: Handler,
    scopes: string | string[] = scopesOf(request.params, request.operation),
    // 缺省 kind 按 operation 名推导（见 `kindForOperation`）——不依赖调用点记得传参；
    // 需要 read 语义的调用点（`/doc/list` 等）仍须显式传 `'read'`。
    kind: TaskKind = kindForOperation(request.operation),
    /** 精确的 (scope, 读/写) 记账目标；省略时按 scopes × kind 推导 */
    usage?: readonly UsageTarget[],
  ): Promise<OperationResult> {
    const normalized = normalizeScopes(scopes);
    return new Promise((resolve, reject) => {
      this.queue.push({ request, handler, scopes: normalized, kind, usage, enqueuedAt: Date.now(), resolve, reject });
      this.pump();
    });
  }

  /**
   * **元数据提交窗口**（REQ-20261009-003 S-01）：窗口内同 scope 的 `read` 任务等待到窗口结束，
   * 避免读到"多文件半新半旧"的跨文件中间态；引擎类长任务（向量化/索引整理）既不占用
   * 该窗口、也不受它影响 —— 这是"导入期间仍可浏览"的关键。
   * 可重入：嵌套调用按深度计数，内层退出不提前放开。
   */
  async runMetadataCommit<T>(scope: string, run: () => Promise<T> | T): Promise<T> {
    this.enterCommit(scope);
    try {
      return await run();
    } finally {
      this.exitCommit(scope);
    }
  }

  /**
   * 同步版提交窗口：包裹**同步**的元数据写（如失败回滚路径里的 `restoreLocalKb` /
   * `persistTouchedGroups`）。这些写虽短，但若不入窗口，读就会与"删 KB / 重落分片"并发 —
   * 正是"列表里在、点开 404"的来源（challenger 质疑 C1）。
   */
  /** 该 scope 是否处于元数据提交窗口（scope list 用它标记 topGroups 可能过期） */
  isScopeCommitting(scope: string): boolean {
    return (this.committing.get(scope) ?? 0) > 0;
  }

  withMetadataCommitSync<T>(scope: string, run: () => T): T {
    this.enterCommit(scope);
    try {
      return run();
    } finally {
      this.exitCommit(scope);
    }
  }

  private enterCommit(scope: string): void {
    this.committing.set(scope, (this.committing.get(scope) ?? 0) + 1);
  }

  private exitCommit(scope: string): void {
    const left = (this.committing.get(scope) ?? 1) - 1;
    if (left > 0) this.committing.set(scope, left);
    else this.committing.delete(scope);
    this.pump();
  }

  snapshot(): { activeWorkers: number; maxWorkers: number; queues: Record<string, number> } {
    const queues: Record<string, number> = {};
    for (const item of this.queue) {
      const key = item.scopes.length > 0 ? item.scopes.join(',') : '(readonly)';
      queues[key] = (queues[key] ?? 0) + 1;
    }
    return { activeWorkers: this.activeWorkers, maxWorkers: this.maxWorkers, queues };
  }

  /** 待执行任务是否与在跑任务冲突（互斥即需继续排队）。 */
  private conflicts(item: Pending): boolean {
    // 全局独占任务在跑时，任何新任务都不得启动。
    if (this.globalRunning) return true;
    // 全局独占任务要求所有分片空闲；只读任务（空集合）无需等待，可与之并行前的窗口执行。
    if (item.scopes.includes(GLOBAL_SCOPE)) return this.activeWorkers > 0;
    // 只读通道不与任何 scope 互斥，仅受 maxWorkers 上限约束。
    if (item.scopes.length === 0) return false;
    // S-01（REQ-20261009-003）→ S-04 I4（REQ-20261009-003 / Q6 拍板）：纯元数据读
    //   ① 与「元数据提交窗口」互斥（避免跨文件"半新半旧"）；
    //   ② **与其它一切在跑任务并行**（写任务、engine-only 长任务、任何挂住的请求）——
    //      现场二"一个挂住的请求把整库读挡死 >10 分钟"即由此消除；
    //   ③ 并发安全的前提是**写侧不变量 I1**（分片可见 ⇒ KB 可取）：
    //      新增/更新 = KB 先写、分片后写；**删除 = 分片先删、KB 后删**（`delete-relation.ts`
    //      与 `manage-index.ts` 已按此顺序修复），且两次写紧邻、整段在提交窗口内（I2）。
    //      回归：`test/read-write-concurrency.test.ts`（含旧顺序对照臂，必须检出 DIR E）。
    if (item.kind === 'read') {
      return item.scopes.some((scope) => (this.committing.get(scope) ?? 0) > 0);
    }
    return item.scopes.some((scope) => (this.running.get(scope) ?? 0) > 0);
  }

  private acquire(item: Pending): void {
    this.activeWorkers++;
    if (item.scopes.includes(GLOBAL_SCOPE)) {
      this.globalRunning = true;
      return;
    }
    for (const scope of item.scopes) {
      this.running.set(scope, (this.running.get(scope) ?? 0) + 1);
      if (item.kind === 'engine-only') {
        this.runningEngineOnly.set(scope, (this.runningEngineOnly.get(scope) ?? 0) + 1);
      }
    }
  }

  private release(item: Pending): void {
    this.activeWorkers--;
    if (item.scopes.includes(GLOBAL_SCOPE)) {
      this.globalRunning = false;
      return;
    }
    for (const scope of item.scopes) {
      const left = (this.running.get(scope) ?? 0) - 1;
      if (left > 0) this.running.set(scope, left);
      else this.running.delete(scope);
      if (item.kind === 'engine-only') {
        const leftEngine = (this.runningEngineOnly.get(scope) ?? 0) - 1;
        if (leftEngine > 0) this.runningEngineOnly.set(scope, leftEngine);
        else this.runningEngineOnly.delete(scope);
      }
    }
  }

  private pump(): void {
    while (this.activeWorkers < this.maxWorkers) {
      // 防饥饿：找到排队中的全局独占任务，判定它是否已等超宽限期。
      const pendingGlobal = this.queue.find((item) => item.scopes.includes(GLOBAL_SCOPE));
      const frozen = pendingGlobal !== undefined
        && Date.now() - pendingGlobal.enqueuedAt >= this.globalGraceMs;
      // 取「最早的、不与在跑任务冲突」的任务：同 scope 的后继任务因冲突被跳过，
      // 天然保持该 scope 内的 FIFO；不同 scope 之间无顺序约束，可并行。
      // 冻结期内只放行全局任务本身（否则 activeWorkers 归零后仍无法启动 → 死锁）。
      const index = this.queue.findIndex((item) => {
        if (this.conflicts(item)) return false;
        if (frozen && !item.scopes.includes(GLOBAL_SCOPE)) return false;
        return true;
      });
      if (index < 0) return;
      const [next] = this.queue.splice(index, 1);
      this.acquire(next);
      void this.run(next);
    }
  }

  private async run(item: Pending): Promise<void> {
    const queuedMs = Date.now() - item.enqueuedAt;
    const startedAt = Date.now();
    let result: unknown;
    let failure: unknown;
    let failed = false;
    try {
      result = await item.handler(item.request.params);
    } catch (err) {
      failed = true;
      failure = err;
    } finally {
      /*
       * 用量记账（REQ-20261112-001 S-01）。
       *
       * 放在 finally 而非 try 内：失败/中止的调用也要计入（需求 D7「失败也计入」）。
       * 入队前被拒的请求（鉴权失败 / 只读 Token / scope 越权）根本走不到这里 ——
       * 它们没进调度器，不算一次「对 scope 的调用」。
       *
       * 这里只做内存自增，绝不做磁盘写：同 scope 的 coordinator 任务与引擎任务串行，
       * 请求路径上多一次同步写会放大队列积压（历史事故 `/api/doc/list` 25s 挂死）。
       */
      try {
        const targets = item.usage ?? deriveUsageTargets(item.scopes, item.kind, item.request.operation);
        for (const target of targets) recordScopeUsage(target.scope, target.kind);
      } catch { /* 统计永不影响主链路 */ }
    }
    // 先释放占用再计算指标：回传的 activeWorkers 不包含自己，
    // 否则客户端看到的并发数恒虚高 1，且语义无处声明。
    this.release(item);
    const queue = {
      scope: item.scopes.length > 0 ? item.scopes.join(',') : '(readonly)',
      queuedMs,
      runMs: Date.now() - startedAt,
      activeWorkers: this.activeWorkers,
      maxWorkers: this.maxWorkers,
    };
    if (failed) item.reject(failure);
    else item.resolve({ result, queue });
    this.pump();
  }
}

let shared: OperationCoordinator | null = null;
export function getSharedOperationCoordinator(): OperationCoordinator {
  return shared ??= new OperationCoordinator();
}

function normalizeScopes(scopes: string | string[]): string[] {
  const list = Array.isArray(scopes) ? scopes : [scopes];
  const cleaned = list
    .filter((scope): scope is string => typeof scope === 'string')
    .map((scope) => scope.trim())
    .filter(Boolean);
  // 去重保序：重复 scope 会让占用计数虚增，释放时无法归零。
  return [...new Set(cleaned)];
}

/**
 * 从请求参数推导任务占用的 scope 集合。
 *
 * 与旧的单值 scopeOf 的区别：多 scope 请求返回其**涉及的全部分片**而非全局哨兵，
 * 因此只与这些分片互斥，不再冻结无关 scope。只有真正需要跨全部 scope 独占的
 * 操作才归入 GLOBAL_SCOPE。
 */
export function scopesOf(params: any, operation = ''): string[] {
  if (typeof params?.scope === 'string' && params.scope.trim()) {
    return normalizeScopes(params.scope.split(','));
  }
  if (Array.isArray(params?.scopes)) {
    const list = normalizeScopes(params.scopes);
    if (list.length > 0) return list;
  }
  // scope 枚举只读，且自带 fastFail 撞锁降级（不应因向量锁挂起十余秒）；
  // 归入只读通道，不与任何 scope 的写操作互相阻塞。
  if (operation === 'scope-list') return [];
  return ['default'];
}

/** 兼容旧调用方（日志、单值场景）：多 scope 以逗号连接，只读通道返回 GLOBAL_SCOPE。 */
export function scopeOf(params: any, operation = ''): string {
  const scopes = scopesOf(params, operation);
  return scopes.length > 0 ? scopes.join(',') : GLOBAL_SCOPE;
}
