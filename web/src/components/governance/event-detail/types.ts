import type { ReactNode } from 'react';
import type { AnalysisDraft, ConfirmedCodeLocation, EventCommitItem, EventIssueItem, EventView, EventWorkspaceView, SinkStatus } from '@/api/governanceApi';
import type { DocVisibilityChoiceDto } from '@/api/governanceContract';

/**
 * 事件详情页卡片族的展示层契约（2026-11-17 改版 · 批 1）。
 *
 * 约定：
 * - 展示组件**不取数、不调接口**，只收 props（数据与动作在 `EventsPage.tsx`）。
 * - `canWrite`（knowledge.write）与 `canAsk`（knowledge.ask）必须分开传，
 *   否则只读角色（viewer 有 ask 无 write）会连追问都被挡。
 * - 阶段线与可见性提示条由页面渲染后以 `stageSlot` 传入，避免把事件类型计算搬进展示组件。
 */
export type VisTone = 'full' | 'fts' | 'hidden';

/**
 * 行内可见性徽标（REQ-20261207-001）。
 *
 * `choice` / `onChange` 放在**同一个对象**里而不是拆成独立 prop：
 * 徽标是唯一入口，把「显示什么」与「能不能点」放在一起，就不会出现
 * 「有回调但没渲染徽标」或反过来（设计评审 LOW#L2 指出过两套回调并存的风险，这里只留一套）。
 *
 * 不传 `onChange` = 纯展示（参考文档卡恒为这一种：引用不改变被引文档，Q3）。
 */
export interface DocRowVis {
  tone: VisTone;
  /**
   * 纯档位文案（`语义+全文` / `仅全文` / `不可检索`）。
   *
   * ⚠️ **不带来源前缀** —— select 的「跟随阶段」选项要自己拼「跟随阶段 · 」，
   * 若这里已带前缀会拼成「跟随阶段 · 跟随阶段 · 不可检索」。
   */
  text: string;
  /** 纯展示徽标用的完整文案（含「已指定 / 跟随阶段」前缀）；缺省退回 `text` */
  titleText?: string;
  /**
   * **阶段**档位的纯文案（`语义+全文` / `仅全文` / `不可检索`）。
   *
   * `text` 是有效档位（override 优先），而 select 里「跟随阶段」这一项预览的是
   * **切过去之后**的结果 —— 必须用阶段值，否则 override 与阶段不同时会标反。
   */
  stageText?: string;
  /** 当前三选一值（只有可改时才有意义） */
  choice?: DocVisibilityChoiceDto;
  /** 有则徽标可点并展开三选一；缺省保持纯展示 */
  onChange?: (next: DocVisibilityChoiceDto) => void;
}

export interface DocRow {
  /** 行唯一键（`${group}\u0000${name}`） */
  key: string;
  name: string;
  /**
   * 文档所在的**真实** Group 路径 —— 点开正文、移除都拿它当业务键。
   *
   * 禁止往这里塞展示文案（2026-11-20 教训）：参考文档卡曾把「来源库 · 组名 · 失效标记」
   * 拼进本字段，视图下点开就变成 `Group "kisearch-memory · 错误库" 未匹配到有效路径`
   * —— 视图的顶栏 scope 是视图名，与 `sourceScope` 必然不等，于是每次都拼串。
   * 展示该拼什么请用 `meta`。
   */
  group: string;
  /** 行内副标题（缺省 = `group`）。跨库来源、失效标记等只影响展示，不参与取数 */
  meta?: string;
  /** 文档实际所在库（视图模式下的跨库引用）；缺省 = 事件所属库 */
  sourceScope?: string;
  /**
   * 行内「最近更新」时间戳（ms），由页面按 `updatedAt ?? createdAt` 算好传入。
   *
   * undefined = 未知（老数据 / 引用已失效）→ **整列不渲染**，不放占位符、不兜底成 now。
   */
  time?: number;
  vis?: DocRowVis;
  /** 不可操作原因（如文档已进回收站） */
  lockedReason?: string;
}

export interface EventSummaryCardProps {
  event: EventView;
  typeName: string;
  stageName: string;
  memberCount: number;
  refCount: number;
  closed: boolean;
  /** 已终止（REQ-20261217-004）：closed 为真但非正常收口 */
  terminated?: boolean;
  /** 当前事件的沉淀状态（由 EventSinkCard 回传；running/queued 时概要卡显示「AI 沉淀中」） */
  sinkStatus?: { status: SinkStatus; mode: 'manual' | 'auto' } | null;
  /** 已置顶（pinnedAt 有值）：决定按钮文案与 aria-pressed（2026-11-19） */
  pinned: boolean;
  /** 已标记（markedAt 有值）：决定「标记 / 取消标记」文案与 aria-pressed（2026-12-28） */
  marked: boolean;
  /** 已归档（archivedAt 非空）：决定「归档 / 取消归档」按钮文案（REQ-20261228-002） */
  archived?: boolean;
  canWrite: boolean;
  busy: boolean;
  delConfirm: boolean;
  /** LLM 是否已配置（REQ-20261224-002，缺省 true 兼容既有调用/测试）：false 时 AI 沉淀与 AI 分析按钮置灰禁用 */
  llmReady?: boolean;
  descEdit: { open: boolean; draft: string; saving: boolean };
  /**
   * 「预期效果」内联编辑态（2026-11-24）：形状与 `descEdit` 完全同构，
   * 但**各自独立** —— 一个区域在编辑不影响另一个，保存也只提交自己那一栏。
   */
  expectEdit: { open: boolean; draft: string; saving: boolean };
  /** 阶段线 + 可见性提示条（页面渲染） */
  stageSlot?: ReactNode;
  /** 详情五 Tab 定位条（事件 #30）：渲染在标题正下方，与标题一起吸顶 */
  tabs?: ReactNode;
  /** AI 工作区（工作树模式）：null / undefined 时不渲染工作区小节 */
  workspace?: EventWorkspaceView | null;
  /** C-15：未分析态入口引导（`draft === null && confirmed.length === 0`） */
  showAnalyzeGuide: boolean;
  onAnalyze: () => void;
  /** 「AI 沉淀」入口（REQ-20261208-001）：与 AI 分析同级、排在其左侧 */
  onSink?: () => void;
  /** 「在对话中讨论」入口（REQ-20261217-003）：AI 组尾部；跳 /chat 预置该事件引用 */
  onDiscuss?: () => void;
  /** 置顶 / 取消置顶（2026-11-19）：置顶项不受列表筛选与排序影响 */
  onTogglePin: () => void;
  /** 标记 / 取消标记（2026-12-28）：仅列表视觉标识，不参与排序与筛选免疫 */
  onToggleMark: () => void;
  /** 归档 / 取消归档（REQ-20261228-002）：仅已关闭/已终止事件可归档 */
  onToggleArchive?: () => void;
  onReopen: () => void;
  /** 继续事件（REQ-20261217-004）：已终止事件恢复为未收口，留在原阶段 */
  onContinue?: () => void;
  onDelete: () => void;
  onTransition: () => void;
  onDescEdit: () => void;
  onDescChange: (value: string) => void;
  onDescSave: () => void;
  onDescCancel: () => void;
  onExpectEdit: () => void;
  onExpectChange: (value: string) => void;
  onExpectSave: () => void;
  onExpectCancel: () => void;
}

export interface EventDocsCardProps {
  mode: 'member' | 'ref';
  docs: DocRow[];
  canWrite: boolean;
  busy: boolean;
  /** 关联文档：可见性随阶段变化；参考文档：随文档自身 */
  hint: string;
  /** 参考文档卡的右侧动作（AI 查找 / 添加） */
  actions?: ReactNode;
  /** 卡内提示条（如「索引未摘除」告警），渲染在列表上方 */
  notice?: ReactNode;
  /** 卡内执行面板（参考文档卡的 AI 查找），渲染在提示条之后、列表之前 */
  panel?: ReactNode;
  emptyText: string;
  /** 行内二次确认的 key（全局唯一，同一时刻只有一行进入确认态） */
  confirmKey: string | null;
  onConfirmChange: (key: string | null) => void;
  /** `sourceScope` 仅跨库引用（参考文档）会带，缺省 = 事件所属库 */
  onOpen: (group: string, name: string, sourceScope?: string) => void;
  onRemove: (row: DocRow) => void;
}

export interface DocLineProps {
  kind: 'doc' | 'code';
  name: string;
  meta?: string;
  /** 最近更新时间戳（ms）；缺省不渲染该列 */
  time?: number;
  vis?: DocRowVis;
  canRemove: boolean;
  removeTitle?: string;
  confirmRemove: boolean;
  onConfirm?: () => void;
  onCancelConfirm?: () => void;
  onOpen?: () => void;
  onRemove?: () => void;
}

/** 代码位置行（快照展开在批 4 接入，本批只保留契约） */
export interface CodeLocRowProps {
  loc: ConfirmedCodeLocation;
  open: boolean;
  onToggle: () => void;
  canRemove: boolean;
  onRemove: () => void;
}

/** 分析卡的 props 需要 `conclusion` 与 ask 记录类型，随批 2 / 批 6 定稿（见 DESIGN §3.5） */
export type AnalysisCardPlaceholder = {
  draft: AnalysisDraft | null;
  confirmed: ConfirmedCodeLocation[];
};

/** [6] 提交记录 / [7] Issue 列表（REQ-20261215-003）：展示类型从 API 类型派生（单一真源，见 S-04 §3.4） */
export type EventCommitRow = Pick<EventCommitItem, 'id' | 'branch' | 'hash' | 'description' | 'committedAt' | 'reportedAt'>;

export interface EventCommitCardProps {
  /** 所有提交共用的 origin 地址；只在卡体顶部展示一次 */
  origin: string;
  /** 事件级唯一分支名；展示在地址后（旧 daemon 未返回时由页面回退首条记录的 branch） */
  branch: string;
  commits: EventCommitRow[];
  /** 可写账号才显示「清空全部」与行内「删除」（只读账号无入口） */
  canWrite: boolean;
  /** 页面 run() 期间禁用删除 / 清空，避免重复提交 */
  busy?: boolean;
  /** 删除单条提交记录（页面行内二次确认后调用） */
  onDelete: (commitId: string) => void;
  /** 清空该事件全部提交记录（卡头弹框确认后调用） */
  onClear: () => void;
}

export type EventIssueStatus = EventIssueItem['status'];
export type EventIssueSeverity = NonNullable<EventIssueItem['severity']>;

export type EventIssueRow = Omit<EventIssueItem, 'updatedAt'>;

export interface EventIssueCardProps {
  issues: EventIssueRow[];
  /** 可写账号才显示行内「删除」（只读账号无入口） */
  canWrite: boolean;
  /** 页面 run() 期间禁用删除，避免重复提交 */
  busy?: boolean;
  onDelete: (issueId: string) => void;
}
