/**
 * 事件与事件类型 · 实体类型（S-02 契约层）
 *
 * 本文件在 B0 期只含**类型**，无任何实现；B3 起由 `events/store.ts` 等落地。
 *
 * 关键约束（改任何字段前先读 design/S02）：
 *   - 事件位置存 `stageKey`（稳定），`stageIndex` 只是展示冗余；
 *   - `closedAt` 是收口唯一权威，**不能**用「是否停在末位」推导；
 *   - `terminalAction` 是**类型级**字段，不挂阶段。
 */

/** 检索可见性三档；不是布尔 —— 只关 dense 时 FTS 仍会命中 */
export type Visibility = 'full' | 'fts-only' | 'hidden';

/**
 * 末位阶段统一名（2026-11-26 用户拍板）。
 *
 * 为什么固定成一个名字：收口动作挂在「到达末位」，但此前各类型的末位分别叫
 * 已完成 / 已上线 / 已收敛 —— 看板、筛选与 AI 都无法用一句话判断「这件事关没关」，
 * 自建类型甚至可能没有收口语义的阶段。统一后**末位 = 已关闭 = 已收口**。
 *
 * 硬约束（`type-service.ts` 落地）：末位改名 / 停用 / 删除 / 后移一律拒绝；
 * 创建类型时自动补，追加阶段时自动插到它之前。
 */
export const TERMINAL_STAGE_NAME = '已关闭';

export interface EventStage {
  /** 稳定标识（`st_1`…）：拖动排序 / 改名都不改它 */
  key: string;
  /** 可改 */
  name: string;
  /** 首次名称，改名后保留用于历史展示兜底（Q6） */
  originalName?: string;
  visibility: Visibility;
  /** 停用：不可进入；**末位不可停用**（否则事件永远收不了口） */
  disabled?: boolean;
}

export interface EventTypeRecord {
  id: string;
  scope: string;
  name: string;
  /**
   * 类型用途说明（≤200 字，可选）。
   * 为什么是类型级而不是阶段级：阶段名已自解释，描述只回答「这类事件装什么」；
   * 它同时是 AI 选型的唯一语义依据（`ki_event_type_list` 透传），缺了只能按名字猜。
   */
  description?: string;
  builtin: boolean;
  /** 有序；末位 = 终态 */
  stages: EventStage[];
  /** 类型级终态动作：收口时关联文档去留 */
  terminalAction: 'keep' | 'trash';
  /**
   * 预留字段：未收口兜底天数（默认 90，null 关闭）。
   *
   * **当前没有任何清理任务消费它**（事件 #76）：全仓只在声明、内置类型赋值、
   * create/update 入参、DTO 与 MCP 透传里出现，配了不会让事件自动收口。
   * 留字段是为了将来真做清理时不用改存储格式与接口；在那之前别把它当保障 ——
   * 末位阶段被停用的事件确实只能人工在页面捞。
   */
  fallbackDays: number | null;
  /**
   * 关闭后自动归档天数（REQ-20261228-002）：正整数 1~365；null = 关闭。
   *
   * **默认开启**：新建类型默认 1 天；内置类型默认 bug 1 / 性能 2 / 需求 3 / 技术债 7 天；
   * 早先落盘、缺该字段的存量类型在读取时回填（内置按内置默认，自定义补 1 天，
   * 不写盘直到首次保存）；用户显式存为 `null` 才表示关闭。
   * 由 daemon 定时扫描消费（`event-archive-scheduler.ts`）：满足 `now - closedAt >=
   * archiveAfterDays * DAY_MS` 且未归档、非终止的事件写入 `archivedAt`。
   * 与 `fallbackDays`（未收口兜底预留字段，不消费）是两套独立语义，不复用。
   */
  archiveAfterDays?: number | null;
  /** 乐观锁（N12：两个标签页同时编辑） */
  revision: number;
  createdAt: number;
  updatedAt: number;
}

export const EVENT_DESCRIPTION_MAX_CHARS = 4000;

/** 一天的毫秒数（自动归档等时间计算共用，避免多处魔数漂移） */
export const DAY_MS = 86_400_000;

/**
 * 事件「预期效果」的上限（2026-11-24）。
 *
 * 与描述同为 4000：两者是同一段叙事的两个面（现象/证据 vs 修好后应当是什么样），
 * 用户在一处写长、另一处写短没有真实理由，分成两个数字只会让「为什么这个能写 4000、
 * 那个只能写 2000」变成每次都要解释的问题。
 */
export const EVENT_EXPECTED_EFFECT_MAX_CHARS = 4000;

/**
 * 事件类型描述的上限（2026-11-23 REQ-20261123-007）。
 * 与事件的 4000 字刻意不同：类型描述是「一句话说清装什么」，长到需要分段说明
 * 就说明该写进事件的 description。200 字约等于类型 tab 下方两行。
 */
export const EVENT_TYPE_DESCRIPTION_MAX_CHARS = 200;

export interface EventRecord {
  id: string;
  /** 展示编号 `#3`；per-scope 单调递增，**删除后不复用** */
  shortId: number;
  scope: string;
  title: string;
  /** 可选事件描述（REQ-20261113-003 · S-03）：纯文本/Markdown，≤ 4000 字 */
  description?: string;
  /**
   * 可选「预期效果」（2026-11-24）：修好之后应当看到什么 / 怎么算收口，≤ 4000 字。
   *
   * 与 `description` 的分工是**叙事位置**而不是形式：描述装「现象与证据」（报错原文、
   * 复现条件、已排除方向），本字段装「可核验的预期结果」。分开存是为了让 AI 分析
   * 能拿到「期望达成什么」而不是只看到「哪里坏了」，也让收口时有对照物。
   *
   * 与 `description` 一样会进 AI 分析上下文（主分析 + recall 预取 + 追问），
   * 因此同样受 prompt 注入防护约束。
   */
  expectedEffect?: string;
  typeId: string;
  stageKey: string;
  /** 展示冗余：读时按 stageKey 反查重算，不在写入侧当作依据 */
  stageIndex: number;
  /** 收口唯一权威；非空即已收口 */
  closedAt: number | null;
  /**
   * 终止时间（REQ-20261217-004）：非空 = 事件已「终止事件」。
   *
   * 终止与正常收口共用 `closedAt`（因此删除权限 / 列表筛选 / 收口锁自动生效），
   * 但**不改阶段、不动文档可见性、不触发 AI 沉淀**；`terminatedAt` 只用于区分
   * 「中途终止」与「走到末位已关闭」，以及支持「继续事件」（清两时间戳、留在原阶段）。
   * 缺省 / null = 未终止（老数据无需迁移）。
   */
  terminatedAt?: number | null;
  /**
   * 置顶时间（2026-11-19）：非空 = 已置顶，缺省 = 未置顶（老数据无需迁移）。
   *
   * 记时间而不是布尔：置顶区要按「最近置顶在上」排，布尔给不出顺序。
   * **不参与 `updatedAt`** —— 置顶是列表偏好，不是内容变更，混进去会让
   * 「最近更新」排序莫名变化（用户会以为数据被动过）。
   */
  pinnedAt?: number;
  /**
   * 标记时间（2026-12-28）：非空 = 已标记，缺省 = 未标记（老数据无需迁移）。
   *
   * 与 `pinnedAt` 同口径：只记时间不参与 `updatedAt` / `revision`（标记是列表偏好，
   * 不是内容变更）；取消标记是删字段。与置顶的区别是**不改变排序与筛选免疫** ——
   * 列表只多一颗星，`status=marked` 时才按它过滤。
   */
  markedAt?: number;
  /**
   * 归档时间（REQ-20261228-002）：非空 = 已归档，缺省 = 未归档（老数据无需迁移）。
   *
   * 归档与关闭（`closedAt`）正交：关闭是状态机终态，归档只是列表收纳状态。
   * 只有已关闭（含已终止）事件可归档；归档只写本字段，**不改 `closedAt` / 阶段 /
   * 文档可见性 / `updatedAt` / `revision`**（仿 `pinnedAt`）。默认列表排除已归档，
   * `status=archived` 才返回；重新打开 / 继续事件会清除本字段。
   */
  archivedAt?: number | null;
  revision: number;
  createdAt: number;
  updatedAt: number;
}

export interface EventStageLog {
  eventId: string;
  /** null = 创建事件 */
  fromKey: string | null;
  toKey: string;
  at: number;
  by: 'user' | 'ai';
  note?: string;
  /** 状态写失败时记 aborted（仅诊断用） */
  status?: 'committed' | 'aborted';
}

// ─── 事件附属记录：提交记录 / Issue 列表（REQ-20261215-003）────────

/**
 * 提交记录（`.events/{eventId}.commits.json`）。
 *
 * origin 是事件级字段（`EventCommitsDoc.origin`），每条提交只存 branch / description；
 * 详情卡顶部只展示一次 origin（所有提交共用同一 origin）。
 */
export interface EventCommitRecord {
  /** `cmt_<t36>_<rand6>`（见 store.ts::newCommitId） */
  id: string;
  /** 分支名，≤200（与事件级 branch 保持一致；老数据保留） */
  branch: string;
  /** commit hash（小写十六进制，6–64 位）；老数据可能缺省（页面隐藏 hash / 复制 / 跳转） */
  hash?: string;
  /** 提交描述，缺省空串，≤1000 */
  description: string;
  /** commit 的日期时间（ms）；MCP 上报时可选传入，缺省不写键，展示回退 `reportedAt` */
  committedAt?: number;
  reportedAt: number;
}

export interface EventCommitsDoc {
  version: 1;
  eventId: string;
  /** 事件级 origin（首次上报写入；后续不一致报 EVENT_COMMIT_ORIGIN_MISMATCH） */
  origin: string;
  /** 事件级分支（首次上报写入；后续不一致报 EVENT_COMMIT_BRANCH_MISMATCH）；老数据缺省回退首条 commit.branch */
  branch?: string;
  commits: EventCommitRecord[];
  updatedAt: number;
}

export const EVENT_ISSUE_SEVERITIES = ['P0', 'P1', 'P2', 'P3'] as const;

export type EventIssueSeverity = (typeof EVENT_ISSUE_SEVERITIES)[number];

export type EventIssueStatus = 'open' | 'resolved' | 'rejected';

/**
 * Issue 记录（`.events/{eventId}.issues.json`）。
 * 可选字段缺省**不写键**；`rejectReason` 仅在 `status === 'rejected'` 时存在。
 */
export interface EventIssueRecord {
  /** `iss_<t36>_<rand6>`（见 store.ts::newIssueId） */
  id: string;
  /** 代码路径（如 `src/lib/events/commits-store.ts:12`），≤300；显示在代码块头部，复制时去掉行号后缀 */
  file?: string;
  /** 代码块，≤8000 */
  codeBlock?: string;
  /** 可选语法名（typescript / json…），≤32 */
  codeLanguage?: string;
  /** 描述，必填，≤2000 */
  description: string;
  /** 严重等级（P0 / P1 / P2 / P3）；新上报必填；老数据可能缺省（页面显示「未分级」并排在末尾） */
  severity?: EventIssueSeverity;
  /** 是否阻塞（true=阻塞 / false=非阻塞）；新上报必填；老数据可能缺省（页面不渲染该标签） */
  blocking?: boolean;
  /** 后果，≤2000 */
  consequence?: string;
  /** 修复建议，≤2000 */
  fixSuggestion?: string;
  status: EventIssueStatus;
  /** 仅 `status === 'rejected'` 时存在，≤1000 */
  rejectReason?: string;
  createdAt: number;
  updatedAt: number;
}

export interface EventIssuesDoc {
  version: 1;
  eventId: string;
  issues: EventIssueRecord[];
  updatedAt: number;
}

export type WorkspaceRootSource = 'scope' | 'view-member' | 'linked' | 'resource';

/**
 * 事件级 AI 工作区记录（`.events/{eventId}.workspace.json`，REQ-20261215-003 · 工作区扩展）。
 *
 * 工作树固定为 `{eventsDir}/worktrees/{eventId}`（detached checkout 到 commitHash）；
 * 同一事件唯一、持久保留，AI 分析 / 追问 / 沉淀前复用它。
 */
export interface EventWorkspaceRecord {
  version: 1;
  eventId: string;
  origin: string;
  branch: string;
  /** 命中配置根（realpath）与来源元数据 */
  sourceRoot: string;
  rootLabel: string;
  rootSource: WorkspaceRootSource;
  /** 原仓库根与配置根相对仓库根的 POSIX 路径（'' 表示仓库根） */
  repoRoot: string;
  relativeRoot: string;
  /** 确定性工作树根：`{eventsDir}/worktrees/{eventId}` */
  worktreePath: string;
  /** 工作区当前检出的完整 commit id */
  commitHash: string;
  /** 锚点提交标题（description 首行，trim；可为空串） */
  commitTitle: string;
  createdAt: number;
  updatedAt: number;
}

/** 事件附属记录的校验上限（S-01 §3.3 / §3.4） */
export const EVENT_RECORD_LIMITS = {
  COMMIT_BRANCH_MAX: 200,
  COMMIT_ORIGIN_MAX: 500,
  COMMIT_HASH_MAX: 64,
  COMMIT_DESCRIPTION_MAX: 1000,
  COMMIT_MAX_COUNT: 100,
  ISSUE_CODE_BLOCK_MAX: 8000,
  ISSUE_CODE_LANGUAGE_MAX: 32,
  ISSUE_FILE_MAX: 300,
  ISSUE_DESCRIPTION_MAX: 2000,
  ISSUE_CONSEQUENCE_MAX: 2000,
  ISSUE_FIX_SUGGESTION_MAX: 2000,
  ISSUE_REJECT_REASON_MAX: 1000,
  ISSUE_MAX_COUNT: 100,
} as const;

/** `_types.json` */
export interface EventTypesDoc {
  version: 1;
  revision: number;
  types: EventTypeRecord[];
}

/** `_meta.json` */
export interface EventsMeta {
  version: 1;
  nextShortId: number;
}

/**
 * 参考文档（S-05）。
 *
 * 与「关联文档」的区别：关联文档靠 `Relation.eventId` 指向事件，可见性随阶段变；
 * 参考文档只是**一条引用记录**，可见性取被引文档自身，加入/移除**不修改被引文档任何字段**
 * （A13 红线：操作前后该 Relation 的分片条目必须字节级不变）。
 */
export interface EventRefDoc {
  scope: string;
  /**
   * 文档**实际所在库**（REQ-20261116-005 跨库引用）。
   *
   * 缺省 = `scope`（事件所在库），因此 2026-11-16 之前写下的 `refs.json`
   * 无需迁移；读写两侧统一用 `sourceScope ?? scope` 归一。
   * 去重与删除的 key 必须含本字段，否则跨库同名文档会被静默跳过或删错。
   */
  sourceScope?: string;
  group: string;
  name: string;
  addedBy: 'ai' | 'manual';
  addedAt: number;
  /** ai 加入时记录当时分数，便于复现"为什么它被选中" */
  score?: number;
  /**
   * 由**本次事件上传**产生（REQ-20261207-001）。
   *
   * 为什么需要：删除事件时只有"本事件新建/上传的参考文件"可以随事件清理；
   * 从库里挑来的已有文档必须保留正文（用户拍板 D3）。既有 `addedBy` 只分
   * ai/manual（谁加的），与"这文档哪来的"正交，无法替代。
   *
   * 缺省 = 否（老数据一律按已有文档处理 —— 最保守，最多是"该删的没删"，
   * 不会误删用户的库）。
   */
  createdByEvent?: true;
}

/** `{eventId}.refs.json` */
export interface RefsDoc {
  version: 1;
  eventId: string;
  refs: EventRefDoc[];
  updatedAt: number;
  /**
   * 最近一次「AI 查找」的结论（2026-11-19）。
   *
   * 为什么落在这里而不是事件主体：它是**查找产物的注脚**，与 refs 同生命周期
   * （加入参考文档后仍要能回看「当初为什么加」），且不影响事件流转的低频写。
   * 2026-12-10 起由服务端在每次查找终态写入（不再依赖前端确认加入）；
   * `origin` 区分自动触发与手动查找，旧数据缺省按 `manual` 处理。
   */
  lastFind?: {
    summary: string;
    uncertainties?: string[];
    /** 来源：新建事件后自动触发 / 用户手动查找（旧数据无此字段 = manual） */
    origin?: 'auto' | 'manual';
    at: number;
  };
}

// ─── 事件源码分析（REQ-20261113-003 · S-03）─────────────────

/**
 * `cancelled` = 用户主动点了「停止」且一条候选都没来得及产出。
 * 与 `failed` 区分开：失败是系统/上游的错，取消是人的决定，前端文案与引导都不同
 * （失败可能指向「去配置」，取消只该给「重新分析」）。
 */
export type AnalysisRunStatus = 'running' | 'ready' | 'partial' | 'failed' | 'cancelled';

export interface AnalysisCandidate {
  id: string;
  /**
   * 候选所属的可读根标签（2026-12-02 · REQ-20261201-002）。
   *
   * **缺省 = 主根**（事件所属库）—— 单根场景不写该键，保持旧形状。
   * 多根时由 `verifyCandidateLocationInRoots` 回填；确认候选时用它反查真正的 `targetDir`，
   * 否则关联库的候选会被记成主根路径，用户点开源码会看到**同名但不同**的文件。
   */
  root?: string;
  file: string;
  line: number;
  endLine?: number;
  snippet: string;
  why: string;
  confidence: number;
}

export interface AnalysisStepCall {
  kind: 'tool' | 'skill';
  name: string;
  label: string;
  ms: number;
  note?: string;
  /** 调用入参（已截断 300 字；skill 调用可能为空） */
  args?: string;
  /** 工具返回（已截断 2000 字；note 记的是错误/降级摘要，不是返回体） */
  response?: string;
  /**
   * 返回长度，用于 UI 标「已截断」。注意序列化层已先按 10k 截过一次，
   * 所以超过 10k 的返回这里记的是 10k 级别（UI 用「约」表述）。
   */
  responseChars?: number;
}

export interface AnalysisStepRecord {
  name: string;
  title: string;
  ms: number;
  metrics: Record<string, number | string>;
  detail?: Record<string, unknown>;
  /**
   * 这一步里模型的思考片段（reasoning 流）。上限见 `THINKING_MAX_CHARS`（20 000 字，
   * 2026-11-18 由 2000 放宽 —— 思考是纯文本给人读的，只作异常兜底）。
   * 旧数据无该字段；只在模型真的产出 reasoning 时写入。
   */
  thinking?: string;
  /**
   * `thinking` 截断前的原始字符数（2026-11-18）。
   * 与 `AnalysisStepCall.responseChars` 同口径：前端据此提示「已截断（原文 N 字）」，
   * 避免用户把"截断后的 2000 字"当成模型只想了这么多。
   */
  thinkingChars?: number;
  calls?: AnalysisStepCall[];
}

export interface AnalysisStats {
  turns: number;
  filesRead: number;
  tokens: number;
  ms: number;
}

/**
 * 「分析结论」因果链的节点类型（2026-11-19）。数组顺序即阅读顺序：
 * 现象 → 直接原因 → 根本原因 → 影响面 → 建议；缺哪层就跳过，不硬造。
 */
export type ConclusionNodeKind = 'symptom' | 'cause' | 'root' | 'impact' | 'fix';

/**
 * 结论链上一个节点。
 *
 * 引入原因：`conclusion` 曾是一段 300 字散文（根因 + 影响 + 修复方向揉在一起），
 * 读者要自己切分，且没有任何位置可以挂代码引用。分层后每层一句话，
 * 前端的因果链渲染（竖轨 + 类型标签）才有数据可用。
 */
export interface ConclusionNode {
  kind: ConclusionNodeKind;
  /** 一句话（≤200 字，不含换行）；可用反引号包裹符号名，禁止代码块 */
  text: string;
  /** 位置引用 `file:line`（相对 targetDir）；必须指向本轮真实候选，见 pruneChainRefs */
  ref?: string;
  /** 只允许挂在 root：触发条件 / 反例（≤3 条，每条 ≤120 字） */
  branches?: string[];
}

/**
 * 结论来源（2026-11-23 · REQ-20261123-009）。
 *
 * 缺省（`undefined`）= `'ai'`：历史文件没有该字段，读盘不做迁移、不写回，
 * 前端 `draft.source ?? 'ai'` 判定。`'external'` 表示由 MCP 上传，无分析过程
 * （`steps: []` / `stats` 全 0 / 不设 `editedAt`）。
 */
export type AnalysisSource = 'ai' | 'external';

export interface AnalysisDraft {
  runId: string;
  bootId?: string;
  status: AnalysisRunStatus;
  targetDir: string;
  commit: string | null;
  /**
   * 本轮可读根快照（2026-12-02 · REQ-20261201-002）。
   *
   * **缺省 = 单根**（旧 draft 兼容，按 `targetDir` 处理）。
   * 确认候选时用它把 `cand.root` → `realRoot`，否则关联库的候选会被记成主根路径
   * （用户点开源码会读到同名但不同的文件，属静默错位）。
   *
   * ⚠️ 存的是**绝对路径**，但只落本地 `.analysis.json`（不上传、不外发），
   *    与既有 `targetDir` 同档。
   */
  codeRootsSnapshot?: Array<{ label: string; realRoot: string; primary: boolean }>;
  errorCode?: string;
  errorMessage?: string;
  /**
   * 分析结论的**一句话总结**（根因是什么 + 影响多大 + 往哪修；模板只要求"一句话"，硬上限 4000 字）。
   * 旧文件或模型未给出时为 null；解析层按 `CONCLUSION_MAX_CHARS`（4000）兜底。
   * 细节看 `chain`；`chain` 为空时前端仍按纯文本渲染本字段（老事件兼容）。
   */
  conclusion: string | null;
  /**
   * 结论的因果链（2026-11-19）：2~5 个节点。
   * 旧文件没有该字段 → 读盘归一为 `[]`，前端回退渲染 `conclusion` 纯文本。
   */
  chain: ConclusionNode[];
  /**
   * 数据链路（2026-11-24 · REQ-20261124-001）：多行文本树，**换行有语义**。
   *
   * 键可缺（不写 null）：旧文件本就没有该键，缺省即「本次结论没有链路」。
   * 前端用等宽 `<pre>` 原样渲染，不做 Markdown、不把 `file:line` 变成可点胶囊。
   * 归一在 `data-flow.ts`（CRLF 统一、行尾空白清理、连续空行压缩、40 行 / 3000 字截断）。
   */
  dataFlow?: string;
  /**
   * **运行中当前这一轮**的思考实时片段（2026-11-18）。
   *
   * 在此之前 thinking 只在该轮工具跑完后随 step 一次性落盘 —— 用户看到的是"一轮跳一次"，
   * 长思考时过程区长时间没有动静。这里按 ~1s 节流增量写，供前端边跑边渲染。
   * 该轮结束（step 入队）与收尾写盘时**必须清空**，否则会与 step.thinking 重复展示。
   */
  liveThinking?: { round: number; text: string; chars: number };
  candidates: AnalysisCandidate[];
  unconfirmed: string[];
  steps: AnalysisStepRecord[];
  stats: AnalysisStats;
  startedAt: number;
  updatedAt: number;
  /**
   * 人工修订时间戳（2026-11-23 · REQ-20261123-001）。
   *
   * 存在即表示三块产物（结论 / 未确认点 / 已确认位置）被人工改过；重跑会重建 draft，
   * 因此该字段自然消失（= 修订标识在重新分析后清掉）。**只记时间不记人**（无 per-user 身份）。
   */
  editedAt?: number;
  /** 结论来源（2026-11-23）；缺省 = 'ai'。外部上传**不设** `editedAt`，用它区分 */
  source?: AnalysisSource;
  /** 外部上传时间戳（ms）；仅 `source === 'external'` 出现 */
  importedAt?: number;
  /** 外部来源标识（如 MCP 客户端名）；仅 `source === 'external'` 出现，用于回读与排障 */
  sourceClient?: string;
}

export interface ConfirmedCodeLocation {
  id: string;
  file: string;
  line: number;
  endLine?: number;
  snippet: string;
  why: string;
  confidence: number;
  targetDir: string;
  commit: string | null;
  confirmedAt: number;
}

/** `{eventId}.analysis.json` */
export interface EventAnalysisDoc {
  version: 1;
  eventId: string;
  draft: AnalysisDraft | null;
  confirmed: ConfirmedCodeLocation[];
  updatedAt: number;
}

/** 一轮「追问这次分析」的问答（B2） */
export interface AnalysisAskTurn {
  id: string;
  question: string;
  answer: string;
  /** 该轮所依据的分析 runId（= 提问时的 draft.runId） */
  runId: string | null;
  at: number;
  /** 硬超时保留部分答案时为 true（有内容就不算失败） */
  truncated?: boolean;
  usage?: { promptTokens: number; completionTokens: number };
  /** 本次追问调用过的工具（去重计数，仅审计/回看；不落工具响应正文） */
  toolCalls?: Array<{ name: string; at: number }>;
  context?: {
    conclusionChars: number;
    candidatesUsed: number;
    confirmedUsed: number;
    historyUsed: number;
    /** 已挂文档清单条数（决策 C 的审计字段） */
    attachedDocsUsed?: { members: number; refs: number };
  };
  /**
   * 本轮末端给出的结论补丁（2026-11-23 · S03）。
   *
   * 缺省 = 模型没给 / 解析失败 / 与当前结论无差异（三种都按"没有补丁"处理）。
   * `conclusion` **必非空**：补丁不允许清空结论 —— 清空不是"给新结论"。
   */
  proposal?: AskProposal & { /** 生成时刻（审计用） */ at: number };
  /** 用户是否采纳了本轮补丁（覆盖成功时由 PATCH 回写，审计用） */
  proposalAccepted?: boolean;
}

/** 追问末端的结论补丁（S03）：只覆盖结论两块，不含未确认点 / 位置 */
export interface AskProposal {
  conclusion: string;
  chain: ConclusionNode[];
  /**
   * 数据链路（2026-11-24 · REQ-20261124-001）：**缺省 = 本条补丁不改链路**。
   *
   * 与外部上传正相反（那边缺省 = 清空）：追问是「沿当前结论继续」，模型多数轮次并不想
   * 动链路，清空会让用户每次追问都丢链路（S03 §7 决策）。解析层已 `normalizeDataFlow`
   * 归一，归一后为空的不写进 patch —— 所以这里出现就一定是非空文本。
   */
  dataFlow?: string;
  /** 模型给的一句话说明，仅展示 */
  reason: string;
}

/** 追问记录落点：`{scope}/.events/{eventId}.ask.json`（独立于 .analysis.json） */
export interface EventAnalysisAskDoc {
  version: 1;
  eventId: string;
  turns: AnalysisAskTurn[];
  updatedAt: number;
}

/**
 * 进行中追问的一步过程（2026-11-23 · #82）。
 *
 * 与 SSE 的 `step` 事件同形，但落盘后要在「用户切页回来」时重建过程区，
 * 因此只保留渲染必需的四个字段（不带工具响应正文）。
 */
export interface AskRunningStep {
  id: string;
  kind: 'thinking' | 'tool' | 'answer';
  label: string;
  text: string;
  at: number;
}

/**
 * 进行中的追问运行态：`{scope}/.events/{eventId}.ask.running.json`。
 *
 * 为什么需要它：追问是「一次 HTTP 请求上的 SSE 流」，进行中那一轮原先只活在前端
 * 组件内存（`AskBlock` 的 `pending`/`steps`）、服务端只在**整轮结束**才 `appendAskTurn`，
 * 于是切页 / 刷新后那一轮从界面上消失（数据最终会落盘，但回来时看不到、也不会自动补）。
 *
 * 约定：
 * 1. **不是历史记录**：不参与 `EventAnalysisAskDoc.turns`、不受条数/字节上限约束；
 * 2. **结束即删**：成功、失败、异常三条出口都删（由 runner 的 finally 保证）；
 * 3. `answer`/`steps` 是**节流快照**（默认 800ms），只为让回来的人先看到半截，最终正文仍以落库的 turn 为准；
 * 4. 超过 `ASK_RUNNING_STALE_MS` 没更新的视为僵尸（进程被杀留下的），读时按无运行态处理并顺手删。
 */
export interface AnalysisAskRunning {
  version: 1;
  /** 运行态唯一标识：结束删除时用它确认「文件里这条还是不是我自己」（防并发误删） */
  id: string;
  eventId: string;
  question: string;
  /** 该轮所依据的分析 runId；前端据此与当前草稿比对（分析被重跑则不续接） */
  runId: string | null;
  startedAt: number;
  updatedAt: number;
  answer: string;
  steps: AskRunningStep[];
}
