/**
 * governanceApi.ts —— `/api/governance/*` 客户端（REQ-20261113-004 · S-07）
 *
 * 约定（与后端 `governance-http.ts` 一一对应）：
 * · 响应外壳 `{ok:true,...}` / `{ok:false,code,error,details?}`；
 * · 失败统一抛 `GovernanceApiError`，**保留 `code`** —— 页面要按码分支
 *   （`REVISION_CONFLICT` 提示刷新、`RESTORE_NAME_CONFLICT` 行内报错），
 *   只给一句 message 的化页面只能显示"操作失败"；
 * · `lifecycle` 三档与后端一致：`wiki | temp | event`；期限用**相对天数** `ttlDays`。
 */

import type {
  AnalysisAskRunningDto,
  AnalysisAskTurnDto,
  AnalysisDraftDto,
  ConclusionNodeDto,
  ConfirmedCodeLocationDto,
  DeletionPlanDto,
  DocSearchHit,
  DocVisibilityChoiceDto,
  EventAnalysisDto,
  EventPlanChangeDto,
  EventPlanViewDto,
  FindRunViewDto,
  RefCandidateDto,
  RefSearchCallDto,
  RefSearchResultDto,
  RefSearchStepDto,
  VisibilitySourceDto,
} from './governanceContract';

export type LifecycleKind = 'wiki' | 'temp' | 'event';
export type Visibility = 'full' | 'fts-only' | 'hidden';

/**
 * 单事件参考文档上限（与服务端 `src/lib/events/refs-service.ts` 的 `REF_LIMIT` 同口径）。
 *
 * 前端只用它做**展示与预检**（「还能加几篇」、禁用提交），真正的拒绝在服务端
 * （`REF_LIMIT_EXCEEDED`）—— 前端永远不是防线。
 */
export const REF_LIMIT = 50;
export type TrashReason = 'temp-expired' | 'event-closed' | 'event-expired' | 'manual';

/**
 * 治理读接口的 scope 选择：string = 单库/命名视图（`scope=`）；
 * 数组 = 显式多库只读（`scopes=a,b,c`，仅事件域读端点支持）。
 */
export type ScopeSelector = string | readonly string[];

function scopeQuery(scope: ScopeSelector): URLSearchParams {
  return typeof scope === 'string'
    ? new URLSearchParams({ scope })
    : new URLSearchParams({ scopes: Array.from(scope).join(',') });
}

export class GovernanceApiError extends Error {
  readonly code?: string;
  readonly details?: unknown;
  readonly status: number;

  constructor(message: string, status: number, code?: string, details?: unknown) {
    super(message);
    this.name = 'GovernanceApiError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

async function req<T>(path: string, init?: RequestInit & { timeoutMs?: number }): Promise<T> {
  /**
   * 可取消 + 可超时（REQ-20261116-005）：深度查找要等 10s~查找超时（find.timeoutMs，默认 60s），
   * 没有 signal 的话"关弹窗 / 点停止"根本中断不了请求，用户只能干等。
   *
   * 超时与主动 abort **必须可区分**：超时要提示（可能改用快速查找），
   * 主动取消要静默（用户已经决定不要了）。
   */
  const { timeoutMs, ...rest } = init ?? {};
  const ctrl = new AbortController();
  const timer = timeoutMs ? setTimeout(() => ctrl.abort(new DOMException('timeout', 'TimeoutError')), timeoutMs) : null;
  const incoming = rest.signal;
  const signal = incoming ? AbortSignal.any([incoming, ctrl.signal]) : ctrl.signal;
  try {
    const res = await fetch(path, {
      ...rest,
      signal,
      headers: { 'Content-Type': 'application/json', ...(rest.headers ?? {}) },
    });
    let payload: Record<string, unknown> = {};
    try {
      payload = (await res.json()) as Record<string, unknown>;
    } catch {
      // 非 JSON 响应（网关/代理错误页）按状态码报错
    }
    if (!res.ok || payload.ok === false) {
      throw new GovernanceApiError(
        String(payload.error ?? `HTTP ${res.status}`),
        res.status,
        typeof payload.code === 'string' ? payload.code : undefined,
        payload.details,
      );
    }
    return payload as T;
  } catch (err) {
    /*
     * 网络层失败别把浏览器黑话直接甩给用户（2026-11-23 真机：daemon 重启期间页面显示
     * `Failed to fetch`，用户完全不知道该怎么办）。`req` 原本没有 catch，`TypeError`
     * 会一路抛到 `setMessage` 原样展示。
     */
    if (err instanceof GovernanceApiError) throw err;
    const name = (err as { name?: string })?.name;
    if (name === 'AbortError') throw err; // 主动取消：调用方自行静默处理
    if (name === 'TimeoutError') {
      throw new GovernanceApiError('请求超时（服务可能在忙或正在重启），请稍后重试', 0);
    }
    throw new GovernanceApiError('连接不上服务（可能正在重启或网络中断），请稍后重试', 0);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

// ─── 分类 ─────────────────────────────────────────────

export interface LifecycleListResponse {
  ok: true;
  scope: string;
  group: string | null;
  kinds: Array<{ kind: LifecycleKind; label: string; ttlOptions: number[]; min?: number; max?: number }>;
  presets: Array<{ id: string; name: string; kind: LifecycleKind; ttlDays?: number }>;
  groupDefaults: Record<string, { kind: LifecycleKind; ttlDays?: number }>;
  effectiveDefault?: { kind: LifecycleKind; ttlDays?: number; source?: string };
}

export function listLifecycle(scope: string, group?: string): Promise<LifecycleListResponse> {
  const params = new URLSearchParams({ scope });
  if (group) params.set('group', group);
  return req<LifecycleListResponse>(`/api/governance/lifecycle/list?${params.toString()}`);
}

export interface ApplyLifecycleResult {
  ok: true;
  scope: string;
  lifecycle: LifecycleKind;
  source: string;
  expiresAt?: number;
  ttlDays?: number;
  eventId?: string;
  /** 改分类后实际生效的检索档位（event 文档按阶段算） */
  visibility?: Visibility;
  /** 需异步补写的索引类别；非空时提示"索引补齐中" */
  pending?: string[];
}

export function applyLifecycle(
  scope: string,
  args: { group: string; name: string; lifecycle?: LifecycleKind; ttlDays?: number; eventId?: string },
): Promise<ApplyLifecycleResult> {
  return req<ApplyLifecycleResult>('/api/governance/lifecycle/apply', {
    method: 'POST',
    body: JSON.stringify({ scope, ...args }),
  });
}

// ─── 事件类型 ─────────────────────────────────────────

export interface EventStageView {
  key: string;
  name: string;
  index: number;
  visibility: Visibility;
  disabled: boolean;
  originalName?: string;
}

export interface EventTypeView {
  id: string;
  name: string;
  /** 类型用途说明（≤200 字）；未描述时后端省略该字段 */
  description?: string;
  builtin: boolean;
  terminalAction: 'keep' | 'trash';
  fallbackDays: number | null;
  /** 关闭后自动归档天数（REQ-20261228-002）：1~365 或 null=关闭；默认开启，存量缺字段读取时回填默认天数 */
  archiveAfterDays: number | null;
  revision: number;
  stages: EventStageView[];
  /** 视图模式下：类型所属库（`et_1` 每库都有，裸 id 必撞车） */
  scope?: string;
  /** 视图模式下：`${scope}:${id}`，前端下拉/筛选都用它 */
  typeKey?: string;
}

export function listEventTypes(scope: ScopeSelector): Promise<{
  ok: true;
  scope: string;
  types: EventTypeView[];
  view?: string;
  multi?: boolean;
  members?: string[];
  buckets?: Array<{ scope: string; total?: number; error?: string }>;
}> {
  return req(`/api/governance/event-types?${scopeQuery(scope).toString()}`);
}

export interface StagePatch {
  /** 已有阶段必须带 key；新增阶段**不带** key（服务端生成 st_N） */
  key?: string;
  name: string;
  visibility: Visibility;
  disabled?: boolean;
}

export function updateEventType(
  scope: string,
  id: string,
  patch: {
    revision: number;
    name?: string;
    /** 省略 = 不改；空串 = 清除（后端归一后删字段） */
    description?: string;
    stages?: StagePatch[];
    terminalAction?: 'keep' | 'trash';
    fallbackDays?: number | null;
    archiveAfterDays?: number | null;
  },
): Promise<{ ok: true; type: EventTypeView }> {
  return req(`/api/governance/event-types/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    body: JSON.stringify({ scope, ...patch }),
  });
}

// ─── 事件 ─────────────────────────────────────────────

export interface EventView {
  id: string;
  shortId: number;
  title: string;
  description?: string;
  /** 预期效果（2026-11-24）：修好之后应当看到什么 */
  expectedEffect?: string;
  typeId: string;
  typeName?: string | null;
  /** 视图模式下：事件所属库（详情 / refs / analysis 都靠它定位） */
  scope?: string;
  stageKey: string;
  stageIndex: number;
  closedAt: number | null;
  /** 终止时间（REQ-20261217-004）：非空 = 已「终止事件」（与 closedAt 同时写入） */
  terminatedAt?: number | null;
  /** 归档时间（REQ-20261228-002）：非空 = 已归档；与 closedAt 正交，默认列表不含已归档。接口恒下发（未归档为 null） */
  archivedAt: number | null;
  /** 置顶时间；有值 = 已置顶（2026-11-19）。缺省与 null 都表示未置顶 */
  pinnedAt?: number | null;
  /** 标记时间；有值 = 已标记（2026-12-28）。缺省与 null 都表示未标记 */
  markedAt?: number | null;
  revision: number;
  /** 创建时间（列表按创建时间排序时使用；后端 `...item.event` 一直有下发，此前前端未声明） */
  createdAt?: number;
  /** 最后更新时间（列表第二行显示「N 小时前」） */
  updatedAt?: number;
  stage?: { key: string; name: string; index: number; visibility: Visibility };
  memberTotal?: number;
  docsPreview?: Array<{ group: string; name: string }>;
}

export interface EventListResponse extends GovernanceViewMeta {
  ok: true;
  scope: string;
  total: number;
  hasMore: boolean;
  events: EventView[];
}

export function listEvents(
  scope: ScopeSelector,
  opts: {
    status?: 'open' | 'closed' | 'all' | 'marked' | 'archived';
    type?: string;
    /** 显式多库专用：按类型名跨库匹配（与 `type` 二选一） */
    typeName?: string;
    q?: string;
    limit?: number;
    offset?: number;
    includePinned?: boolean;
  } = {},
): Promise<EventListResponse> {
  const params = scopeQuery(scope);
  params.set('status', opts.status ?? 'open');
  if (opts.type) params.set('type', opts.type);
  if (opts.typeName) params.set('typeName', opts.typeName);
  if (opts.q) params.set('q', opts.q);
  if (opts.limit) params.set('limit', String(opts.limit));
  if (opts.offset) params.set('offset', String(opts.offset));
  // 置顶免疫状态/类型筛选（2026-11-19）：仅事件页开启，其他调用方不受影响
  if (opts.includePinned) params.set('includePinned', '1');
  return req<EventListResponse>(`/api/governance/events?${params.toString()}`);
}

export interface CreateEventBindingView {
  docs: {
    bound: Array<{ group: string; name: string }>;
    skipped: Array<{ group: string; name: string; reason: 'already-bound' | 'duplicate-in-request' }>;
    failed: Array<{ group: string; name: string; code: string; error: string }>;
    visibilityFailed: Array<{ group: string; name: string; kind: 'dense' | 'fts' | 'relation' | 'path'; error: string }>;
  };
  refs: {
    added: number;
    addedList: Array<{ group: string; name: string }>;
    skipped: Array<{ group: string; name: string; reason: 'duplicate' | 'already-associated' }>;
    failed: Array<{ group: string; name: string; code: string; error: string }>;
  };
}

/** 创建事件（可一次带上关联文档与参考文档） */
export function createEvent(
  scope: string,
  args: {
    title: string;
    description?: string;
    expectedEffect?: string;
    typeId: string;
    stageKey?: string;
    /**
     * 初始关联文档。`visibility` 由用户在「选择文档」时决定（REQ-20261207-001）：
     * 缺省 / `stage` = 跟随事件起始阶段，其它值落 `visibilityOverride`。
     */
    docs?: Array<{ group: string; name: string; visibility?: DocVisibilityChoice }>;
    /** 初始参考文档：只建引用，不接受 `visibility`（引用不改变被引文档，Q3） */
    refs?: Array<{ group: string; name: string }>;
  },
): Promise<{
  ok: true;
  scope: string;
  event: EventView;
  binding: CreateEventBindingView;
  visibility: { mode: Visibility; dense: boolean; fts: boolean };
  pending: string[];
  hint?: string;
}> {
  return req('/api/governance/events', {
    method: 'POST',
    body: JSON.stringify({ scope, ...args }),
  });
}

// ─── 关联文档（成员）──────────────────────────────────

export interface MemberChangeResult {
  ok: true;
  scope: string;
  eventId: string;
  shortId: number;
  visibility: { mode: Visibility; dense: boolean; fts: boolean };
  /**
   * 已绑定的文档（**入参回显**）。
   *
   * ⚠️ 这里的 `visibility` 是调用方传的选择（`stage`/`searchable`/`hidden`），
   * **不是**解析后的有效档位 —— 要拿逐篇真值看详情接口的 `members[].visibility`。
   */
  bound: Array<{ group: string; name: string; visibility?: DocVisibilityChoice }>;
  skipped: Array<{ group: string; name: string; reason: 'already-bound' | 'duplicate-in-request' }>;
  failed: Array<{ group: string; name: string; code: string; error: string }>;
  visibilityFailed?: Array<{ group: string; name: string; kind: 'dense' | 'fts' | 'relation' | 'path'; error: string }>;
  pending: string[];
  hint: string;
}

/**
 * 可见性入参三选一 / 档位来源。
 *
 * ⚠️ **不在这里重新定义**：真源是 `governanceContract.ts` 的 `DocVisibilityChoiceDto` /
 * `VisibilitySourceDto`（与后端 `governance-contract.ts` 同名同义）。
 * 这里只做别名，让调用方可以少写 `Dto` —— 两处各定义一份是本仓反复踩过的漂移源
 * （#129：后端补了字段、前端副本没跟）。
 */
export type DocVisibilityChoice = DocVisibilityChoiceDto;
export type VisibilitySource = VisibilitySourceDto;

export function addMembers(
  scope: string,
  eventId: string,
  docs: Array<{ group: string; name: string; visibility?: DocVisibilityChoice }>,
): Promise<MemberChangeResult> {
  return req(`/api/governance/events/${encodeURIComponent(eventId)}/members`, {
    method: 'POST',
    body: JSON.stringify({ scope, docs }),
  });
}

/**
 * 行内改档（REQ-20261207-001）：给**已有成员**改可见性指定。
 *
 * 已关闭事件会被服务端拒（`EVENT_CLOSED`），需先「重新打开」。
 * 为什么不复用「解绑再绑定」：那会经历两次档位切换且中间态可检索，还会丢 `eventId` 连续性。
 */
export function setMemberVisibility(
  scope: string,
  eventId: string,
  group: string,
  name: string,
  visibility: DocVisibilityChoice,
): Promise<{
  ok: true;
  scope: string;
  eventId: string;
  doc: { group: string; name: string };
  visibility: { mode: Visibility; source: VisibilitySource };
  pending: string[];
  visibilityFailed?: Array<{ group: string; name: string; kind: string; error: string }>;
  hint: string;
}> {
  return req(`/api/governance/events/${encodeURIComponent(eventId)}/members`, {
    method: 'PATCH',
    body: JSON.stringify({ scope, group, name, visibility }),
  });
}

export function removeMember(
  scope: string,
  eventId: string,
  group: string,
  name: string,
): Promise<{
  ok: true;
  scope: string;
  eventId: string;
  removed: { group: string; name: string };
  lifecycle: 'wiki';
  visibility: { mode: Visibility; dense: boolean; fts: boolean };
  pending: string[];
  hint: string;
}> {
  const params = new URLSearchParams({ scope, group, name });
  return req(`/api/governance/events/${encodeURIComponent(eventId)}/members?${params.toString()}`, {
    method: 'DELETE',
  });
}

export function updateEvent(
  scope: string,
  eventId: string,
  /** `expectedEffect`：`undefined` = 不改 / 空串 = 清除（与 description 同一套三态） */
  patch: { title?: string; description?: string; expectedEffect?: string; revision: number },
): Promise<{ ok: true; event: EventView }> {
  return req(`/api/governance/events/${encodeURIComponent(eventId)}`, {
    method: 'PATCH',
    body: JSON.stringify({ scope, ...patch }),
  });
}

/**
 * 置顶 / 取消置顶（2026-11-19）。幂等：连点两次都返回 200。
 *
 * 为什么不复用 `updateEvent`：那条路径要 `revision` 且会 bump `updatedAt`，
 * 而置顶是列表偏好 —— 不该被乐观锁挡，也不该改动「最近更新」排序。
 */
export function setEventPinned(
  scope: string,
  eventId: string,
  pinned: boolean,
): Promise<{ ok: true; scope: string; event: EventView; pinned: boolean; hint: string }> {
  return req(`/api/governance/events/${encodeURIComponent(eventId)}/pin`, {
    method: 'POST',
    body: JSON.stringify({ scope, pinned }),
  });
}

/**
 * 标记 / 取消标记（2026-12-28）。幂等：连点两次都返回 200。
 *
 * 与置顶同套取舍（不走 updateEvent：不要 revision、不 bump updatedAt），
 * 但语义不同 —— 只是列表视觉标识，不参与排序与筛选免疫。
 */
export function setEventMarked(
  scope: string,
  eventId: string,
  marked: boolean,
): Promise<{ ok: true; scope: string; event: EventView; marked: boolean; hint: string }> {
  return req(`/api/governance/events/${encodeURIComponent(eventId)}/mark`, {
    method: 'POST',
    body: JSON.stringify({ scope, marked }),
  });
}

export interface TransitionResult {
  ok: true;
  scope: string;
  event: EventView;
  from: { key: string; name: string; index: number };
  to: { key: string; name: string; index: number };
  closed: boolean;
  affected: { docs: number; failed: number };
  visibility: { mode: Visibility; dense: boolean; fts: boolean };
  pending: string[];
  terminalAction?: 'keep' | 'trash';
  /** 仅收口时下发：自动沉淀开关是否开启（前端据此提示「AI 沉淀已自动触发」） */
  sinkAutoEnabled?: boolean;
}

export function setEventStage(scope: string, event: string, stage: string, note?: string): Promise<TransitionResult> {
  return req(`/api/governance/events/${encodeURIComponent(event)}/stage`, {
    method: 'POST',
    body: JSON.stringify({ scope, stage, ...(note ? { note } : {}) }),
  });
}

/**
 * 拉取删除计划（REQ-20261207-001 · Q5）：**只算不删**，不写任何数据。
 *
 * 与真实删除走服务端同一个 `planEventDeletion` —— 预览说「保留 2 篇」、执行删了 3 篇
 * 是数据事故，所以前端**绝不自己按 members/refs 算**。
 *
 * 事件未收口时服务端返回 `EVENT_NOT_CLOSED`（与真删同口径：当前阶段的档位不代表
 * 关闭后的去留，允许预览会给出与真删相反的结论）。
 *
 * ⚠️ 响应体是服务端 `DeleteEventOutcome` 的**预览分支**（完整 EventRecord + affected + plan），
 * 不是精简过的 `{plan}`。这里如实按它的形状声明，别收窄成"只要 plan"——
 * 收窄会让调用方以为别的字段不存在。
 */
export function getDeletionPlan(scope: string, event: string): Promise<{
  ok: true;
  scope: string;
  dryRun: true;
  event: EventView;
  docAction: 'auto' | 'wiki' | 'trash';
  /** 预览时 `docs` 恒 0（没删任何东西）；retained / trashed / blocked / unlinked 为**计划**数量 */
  affected: { docs: number; failed: number; retained: number; trashed: number; unlinked: number; blocked: number };
  plan: DeletionPlanDto;
  shortIdReleased: false;
}> {
  return req(`/api/governance/events/${encodeURIComponent(event)}`, {
    method: 'DELETE',
    body: JSON.stringify({ scope, dryRun: true }),
  });
}

export function deleteEvent(
  scope: string,
  event: string,
  /** 缺省 = auto（按逐篇可见性判定）；`wiki` / `trash` 为强制覆盖 */
  docAction?: 'auto' | 'wiki' | 'trash',
  /** 预览返回的计划指纹（#137）：服务端重算比对，不一致 409 */
  planHash?: string,
): Promise<{
  ok: true;
  docAction: 'auto' | 'wiki' | 'trash';
  affected: { docs: number; failed: number; retained: number; trashed: number; unlinked: number; blocked: number };
  plan?: DeletionPlanDto;
}> {
  return req(`/api/governance/events/${encodeURIComponent(event)}`, {
    method: 'DELETE',
    body: JSON.stringify({
      scope,
      ...(docAction ? { docAction } : {}),
      ...(planHash ? { planHash } : {}),
    }),
  });
}

export function reopenEvent(scope: string, event: string): Promise<{ ok: true; hint: string }> {
  return req(`/api/governance/events/${encodeURIComponent(event)}/reopen`, {
    method: 'POST',
    body: JSON.stringify({ scope }),
  });
}

/** 终止事件（REQ-20261217-004）：不触发 AI 沉淀、不改阶段与文档可见性 */
export function terminateEvent(scope: string, event: string): Promise<{ ok: true; hint: string }> {
  return req(`/api/governance/events/${encodeURIComponent(event)}/terminate`, {
    method: 'POST',
    body: JSON.stringify({ scope }),
  });
}

/** 继续事件（REQ-20261217-004）：已终止事件恢复为未收口，留在原阶段 */
export function continueEvent(scope: string, event: string): Promise<{ ok: true; hint: string }> {
  return req(`/api/governance/events/${encodeURIComponent(event)}/continue`, {
    method: 'POST',
    body: JSON.stringify({ scope }),
  });
}

/**
 * 归档 / 取消归档单条事件（REQ-20261228-002）：仅已关闭（含已终止）事件可归档。
 * 只改列表收纳状态 `archivedAt`，不动阶段、文档与 `updatedAt`。
 */
export function setEventArchived(scope: string, event: string, archived: boolean): Promise<{
  ok: true;
  scope: string;
  event: EventView;
  archived: boolean;
  hint: string;
}> {
  return req(`/api/governance/events/${encodeURIComponent(event)}/archive`, {
    method: 'POST',
    body: JSON.stringify({ scope, archived }),
  });
}

export type EventBatchAction = 'archive' | 'unarchive' | 'close' | 'delete';

export interface EventBatchItemInput {
  scope: string;
  id: string;
  /** 仅 action=delete：预览返回的 planHash */
  planHash?: string;
}

export interface EventBatchItemResult {
  scope: string;
  id: string;
  shortId?: number;
  title?: string;
  ok: boolean;
  skipped?: string;
  code?: string;
  error?: string;
  /** 仅 action=delete 成功时回传的文档处置计数（与服务端 deleteEvent 同形状） */
  affected?: { docs: number; failed: number; retained: number; trashed: number; unlinked: number; blocked: number };
}

export interface EventBatchResult {
  ok: true;
  action: EventBatchAction;
  results: EventBatchItemResult[];
  succeeded: number;
  failed: number;
  sinkQueued?: number;
}

/** 批量归档/取消归档/关闭/删除（REQ-20261228-002）：逐条执行、逐条回报，单条失败不中断 */
export function runEventBatch(action: EventBatchAction, items: EventBatchItemInput[]): Promise<EventBatchResult> {
  return req('/api/governance/events/batch', {
    method: 'POST',
    body: JSON.stringify({ action, items }),
  });
}

export interface EventBatchDeletePreviewItem {
  scope: string;
  id: string;
  shortId?: number;
  title?: string;
  deletable: boolean;
  reason?: string;
  code?: string;
  plan?: DeletionPlanDto;
}

export interface EventBatchDeletePreview {
  ok: true;
  dryRun: true;
  items: EventBatchDeletePreviewItem[];
  summary: { retain: number; trash: number; unlink: number; block: number; failed: number };
  deletable: number;
  skipped: number;
}

/** 批量删除预览（只读）：未收口项标 deletable=false，已关闭项带删除计划；确认后逐条带 planHash 执行 */
export function previewEventBatchDelete(items: EventBatchItemInput[]): Promise<EventBatchDeletePreview> {
  return req('/api/governance/events/batch', {
    method: 'POST',
    body: JSON.stringify({ action: 'delete', items, dryRun: true }),
  });
}

// ─── 回收站 ───────────────────────────────────────────

export interface TrashItemView {
  /** 条目类型（后端恒下发；存量条目补成 doc） */
  kind: 'doc' | 'group';
  scope: string;
  group: string;
  name: string;
  reason: TrashReason;
  deletedAt: number;
  expiresAt: number;
  ttlDays: number;
  ttlAssumed?: boolean;
  restoreCount: number;
  dirName: string;
  hasAssets: boolean;
  sizeBytes: number;
  /**
   * 快照里是否有正文；仅 `kind='doc'` 下发。
   * **只把 `false` 当正文缺失** —— 旧 daemon 不返回该字段，按 `undefined` 判坏会把全部条目锁死。
   */
  hasContent?: boolean;
  /** 仅 kind='group'：组内剩余篇数 */
  docCount?: number;
  /** 仅 kind='group'：被删组连同子组的节点数 */
  groupCount?: number;
}

export interface TrashSettingsView {
  keepDays: 3 | 7 | 14 | 30;
  expireAction: 'purge' | 'notify';
}

/**
 * 回收站条目正文（删除时的快照，2026-11-23）。
 *
 * 与 `/api/doc/get` 的区别必须记住：文档进站时已从知识库摘除，正文只剩
 * `.trash/…/content.md`，所以回收站页不能复用 `getDocContent`（必然 404）。
 */
export interface TrashContentView {
  ok: true;
  scope: string;
  group: string;
  dirName: string;
  name: string;
  /** 删除时的正文快照；缺失的历史条目为空串（配 `empty`） */
  content: string;
  /** 快照里没有正文（历史坏条目）：页面给说明，不当错误 */
  empty: boolean;
  sizeBytes: number;
  hasAssets: boolean;
  reason: TrashReason;
  deletedAt: number;
  expiresAt: number;
  ttlDays: number;
}

/**
 * 读回收站条目的正文快照。
 *
 * `dirName` 是条目唯一坐标（同 `group + name` 可能有多份，撞名时目录带时间戳后缀），
 * 只传 group + name 会读错或读不到。
 */
export function getTrashContent(
  scope: string,
  group: string,
  dirName: string,
): Promise<TrashContentView> {
  const params = new URLSearchParams({ scope, group, dirName });
  return req(`/api/governance/trash/content?${params.toString()}`);
}

/**
 * 视图（多库聚合）响应的公共元信息（REQ-20261120-001）。
 *
 * `view` 存在即代表「当前 scope 是视图」——页面据此切只读形态；
 * 单库响应**不出现**该字段，所以旧 daemon / 单库走的还是原来那条分支。
 */
export interface GovernanceViewMeta {
  view?: string;
  /** 显式多库只读（`scopes=`）：与命名视图共用聚合字段，但不带 view 名 */
  multi?: boolean;
  /** 本次实际参与合并的成员库（已去重、≤12） */
  members?: string[];
  /** 每库读取结果摘要：某个库失败只污染自己的桶，其余照常 */
  buckets?: Array<{ scope: string; total?: number; error?: string }>;
  /** 未参与本次读取的成员（strict 未注册 / 超出单次合并上限） */
  skipped?: Array<{ scope: string; reason: string }>;
  /** 成员数超上限被截断 */
  truncated?: boolean;
}

export interface GovernanceTrashResponse extends GovernanceViewMeta {
  ok: true;
  scope: string;
  total: number;
  items: TrashItemView[];
  /** 单库才有；视图下各库设置可能不同，故不下发单一值 */
  settings?: TrashSettingsView;
  settingsByScope?: Array<{ scope: string; settings: TrashSettingsView }>;
}

export function listTrash(
  scope: string,
  opts: { reason?: TrashReason; limit?: number; offset?: number } = {},
): Promise<GovernanceTrashResponse> {
  const params = new URLSearchParams({ scope });
  if (opts.reason) params.set('reason', opts.reason);
  if (opts.limit) params.set('limit', String(opts.limit));
  if (opts.offset) params.set('offset', String(opts.offset));
  return req(`/api/governance/trash?${params.toString()}`);
}

/** 文档恢复结果（形状与既有实现一致，`kind` 缺省即文档） */
export interface TrashRestoreDocResult {
  ok: true;
  kind?: undefined;
  restored: { group: string; name: string };
  lifecycle: LifecycleKind;
  expiresAt?: number;
  ttlDays?: number;
  expiresAtChanged: boolean;
  rebuild: 'pending' | 'done' | 'failed';
  restoreCount: number;
  hint?: string;
}

/** 组恢复结果（REQ-20261123-005 · S04）：部分失败时条目仍留在回收站可重试 */
export interface TrashRestoreGroupResult {
  ok: true;
  kind: 'group';
  scope: string;
  restored: { group: string; groups: string[]; docs: number };
  failed: Array<{
    group: string;
    name: string;
    code: 'RESTORE_NAME_CONFLICT' | 'TRASH_CORRUPTED';
    error: string;
  }>;
  rebuild: 'pending' | 'done' | 'failed';
  restoreCount: number;
  hint?: string;
}

export type TrashRestoreResult = TrashRestoreDocResult | TrashRestoreGroupResult;

export function restoreTrash(
  scope: string,
  args: { group: string; dirName: string; targetLifecycle?: 'wiki' | 'temp' },
): Promise<TrashRestoreResult> {
  return req('/api/governance/trash/restore', {
    method: 'POST',
    body: JSON.stringify({ scope, ...args }),
  });
}

export function purgeTrash(scope: string, args: { group: string; dirName: string }): Promise<{ ok: true }> {
  return req('/api/governance/trash/purge', {
    method: 'POST',
    body: JSON.stringify({ scope, ...args }),
  });
}

export function getTrashSettings(scope: string): Promise<{ ok: true; settings: TrashSettingsView; options: number[] }> {
  return req(`/api/governance/trash/settings?${new URLSearchParams({ scope }).toString()}`);
}

export function putTrashSettings(scope: string, settings: TrashSettingsView): Promise<{ ok: true; settings: TrashSettingsView }> {
  return req('/api/governance/trash/settings', {
    method: 'PUT',
    body: JSON.stringify({ scope, ...settings }),
  });
}

// ─── 计数 / 诊断 ──────────────────────────────────────

export interface GovernanceCounts extends GovernanceViewMeta {
  ok: true;
  scope: string;
  docs: number;
  eventsOpen: number;
  eventsClosed: number;
  /** 已归档事件数（REQ-20261228-002）；旧 daemon 不返回 */
  eventsArchived?: number;
  trash: number;
  pendingIndex: number;
  /**
   * 每库读取结果（视图/显式多库才有）。
   *
   * 覆盖 `GovernanceViewMeta.buckets` 的通用形状，补上 counts 独有的逐库时间戳：
   * 事件页多库浏览时要拿**顶栏库自己**的 `eventsMaxUpdatedAt` 对账侧栏红点水位，
   * 不能用聚合 max（会把别的库动态算进顶栏 scope，见 B-1 修复）。
   */
  buckets?: Array<{
    scope: string;
    total?: number;
    error?: string;
    eventsOpen?: number;
    eventsClosed?: number;
    eventsMaxUpdatedAt?: number;
    docsMaxCreatedAt?: number;
    docsMaxUpdatedAt?: number;
  }>;
  /**
   * 最近一次事件改动的时间戳（2026-11-25）：侧栏「事件」红点的判据之一。
   *
   * 可选 —— 旧 daemon 不返回该字段，此时前端按「没有新动态」处理（宁可少提示，
   * 也不要在升级不同步的窗口期误亮）。视图下是各成员的最大值。
   */
  eventsMaxUpdatedAt?: number;
  /**
   * 全库最近一篇「新增」/「变更」的时间戳（2026-12-07）：侧栏「分类」红点的判据。
   *
   * 与 `changeCounts` 不同，**不受时间窗约束**（不随 1h/6h/24h/7d 变化）——
   * "有没有新东西"是是非判断，不该随用户选的档位变化。
   * 可选：旧 daemon 不返回，前端按「无动态」处理。
   */
  docsMaxCreatedAt?: number;
  docsMaxUpdatedAt?: number;
}

/**
 * 正在跑分析的事件 id 清单（2026-11-19）。
 *
 * 后端只读进程内 `activeRuns`，无磁盘 I/O —— 列表页可以低频轮询用来打「分析中」标记。
 * 注意是**本进程视角**：daemon 重启后本就没有正在跑的任务，清单为空是如实的。
 */
export interface FinishedAnalysisView {
  eventId: string;
  status: 'running' | 'ready' | 'partial' | 'failed' | 'cancelled';
  runId: string;
  at: number;
}

/**
 * 正在跑 + **最近结束**的分析（2026-11-20）。
 *
 * `finished` 用于列表行的「分析完成 / 分析失败」徽标：与 `ids` 同源（进程内缓存，
 * 无磁盘 I/O）。daemon 重启后 `finished` 为空 —— 只是少一个提示，不会显示错状态。
 */
/** 刚结束的一轮追问（列表行「追问完成 / 追问失败」徽标；与 `activeRuns` 同款进程内状态） */
export interface FinishedAskView {
  eventId: string;
  /** 成功才有的那一轮 id：前端据此判断这条结果是否已看过 */
  turnId: string | null;
  status: 'ok' | 'failed';
  at: number;
}

export interface FinishedSinkView {
  eventId: string;
  status: 'ready' | 'skipped' | 'failed';
  runId: string;
  mode: 'manual' | 'auto';
  closedAt: number | null;
  finishedAt: number;
}

export function listRunningAnalyses(
  scope: ScopeSelector,
): Promise<{
  ok: true;
  scope: string;
  multi?: boolean;
  ids: string[];
  finished?: FinishedAnalysisView[];
  /** 正在追问的事件 id（2026-11-23） */
  asking?: string[];
  /** 最近结束的追问（2026-11-23） */
  finishedAsks?: FinishedAskView[];
  /** 正在跑的 AI 沉淀（2026-12-09） */
  sinkIds?: string[];
  /** 最近结束的 AI 沉淀（ready / skipped / failed；列表只用 ready / failed） */
  finishedSinks?: FinishedSinkView[];
  /** 正在跑 AI 查找的事件 id（2026-12-10 · #140 G1，列表行「查找中」浮标） */
  findIds?: string[];
}> {
  return req(`/api/governance/events/running?${scopeQuery(scope).toString()}`);
}

export function getGovernanceCounts(scope: ScopeSelector): Promise<GovernanceCounts> {
  return req(`/api/governance/counts?${scopeQuery(scope).toString()}`);
}

export interface GovernanceDiagnostics {
  ok: true;
  scope: string;
  pending: { count: number; items: Array<{ group: string; relation: string; target: string; attempts: number }> };
  failures: { items: Array<{ group: string; relation: string; kind: string; code: string; message: string; attempts: number }> };
  trash: {
    total: number;
    /**
     * 正文缺失（hasContent===false）的条目：恢复只会写回空串，UI 应禁止恢复。
     * 口径与列表一致，不要再用 sizeBytes 判断（事件 #81）
     */
    emptyContent: Array<{ group: string; name: string; dirName: string; reason: string }>;
    /** emptyContent 只扫最近 200 条，这里给出实际扫描条数 */
    scanned: number;
  };
}

export function getGovernanceDiagnostics(scope: string): Promise<GovernanceDiagnostics> {
  return req(`/api/governance/diagnostics?${new URLSearchParams({ scope }).toString()}`);
}

// ─── 文档列表（带分类，供分类页）──────────────────────

export interface GovernanceDocItem {
  /**
   * 条目所属物理库（REQ-20261120-001）。
   *
   * 单库模式同样返回，前端键统一为 `scope\0group\0name` —— 一套渲染代码同时服务
   * 单库与视图，不必到处判断「是不是视图」。
   */
  scope: string;
  group: string;
  name: string;
  lifecycle: LifecycleKind;
  expiresAt?: number;
  ttlDays?: number;
  eventId?: string;
  lifecycleWarning?: string;
  visibility: Visibility;
  /** 显式屏蔽时间（ms，REQ-20261210-002）：仅「已屏蔽」视图返回 */
  blockedAt?: number;
  /** 屏蔽原因（可选）：仅「已屏蔽」视图返回 */
  blockedReason?: string;
  imported: boolean;
  /** 仅 temp：剩余天数（服务端算）；其他档位为 null */
  remainDays: number | null;
  /** 最后活跃（毫秒）；null = 从未被读取 */
  lastUsedTime: number | null;
  /** 事件文档才有：绑定的事件与当前阶段（列表要显示「#3 标题 · 阶段」） */
  event: { id: string; shortId: number | null; title: string; stageName: string | null; closed?: boolean } | null;
  /**
   * 首次进入本库（毫秒）。老数据可能缺失（缺省不写键）= **未知**，
   * 调用方不得兜底成 0 / now，也不得让它参与「新增」判定。
   */
  createdAt?: number;
  /**
   * 正文最近一次变更（毫秒）。**元数据变更不刷新**（改分类 / 绑事件 / 置顶）。
   * 老数据可能缺失，口径同 `createdAt`。
   */
  updatedAt?: number;
}

/**
 * 「新增 / 变更」两个 tab 的计数（REQ-20261204-002）。
 *
 * 口径与 `total` **不同**：它受时间窗约束、但**不受 `change` 参数约束**
 * ——两个 tab 的数字要同时在，所以切换 tab 时它不该变，切换时间档位时才该变。
 */
export interface GovernanceChangeCounts {
  new: number;
  updated: number;
}

/**
 * 各档全量计数（已应用 group / 关键字过滤）。
 *
 * ★ **不受时间窗影响**：伪分类视角下 `total` 是窗口内篇数，而这里的 wiki/temp/event
 *   仍是整库口径 —— 点过去会落到该分类的全量视图，数字才对得上。
 */
export interface GovernanceLifecycleCounts {
  all: number;
  wiki: number;
  temp: number;
  event: number;
  /**
   * 显式屏蔽（黑名单）篇数（REQ-20261210-002）：与 wiki/temp/event 正交。
   * 旧 daemon 不返回 → 前端按 0 处理（tab 不显示数字）。
   */
  blocked?: number;
}

export interface GovernanceDocsResponse extends GovernanceViewMeta {
  ok: true;
  scope: string;
  total: number;
  items: GovernanceDocItem[];
  /** 旧 daemon 缺失 → 前端回退按已加载列表统计 */
  lifecycleCounts?: GovernanceLifecycleCounts;
  /** 「新增 / 变更」两 tab 计数；无 `since` 或旧 daemon 时缺失 */
  changeCounts?: GovernanceChangeCounts;
  /** 本该命中、但因缺时间字段被时间窗排除的篇数（仅带 `since` 时返回） */
  undatedExcluded?: number;
  /**
   * 全库最近一篇「新增」/「变更」的时间戳（2026-12-07）：分类页 tab 未读点与侧栏红点的判据。
   *
   * **不受时间窗约束** —— 与 `changeCounts` 不同，它不随 1h/6h/24h/7d 变化。
   * 可选：旧 daemon 不返回，前端按「无动态」处理。
   */
  docsMaxCreatedAt?: number;
  docsMaxUpdatedAt?: number;
}

export function listGovernanceDocs(
  scope: string,
  opts: {
    group?: string;
    q?: string;
    limit?: number;
    offset?: number;
    /** 时间窗档位（分类页伪分类用）；与 `/api/doc/list` 同一组枚举 */
    since?: '1h' | '6h' | '24h' | '7d';
    /** 只看新增 / 只看变更；可与 since 组合，也可单独使用 */
    change?: 'new' | 'updated';
    /**
     * 只看某个生命周期分类（2026-12-07）。
     *
     * 由服务端在切片前筛：分类页固定 `limit: 200`，前端在已加载的部分里筛会把
     * 「没加载到的」错判成「没有」—— 实测事件篇数少且时间戳较旧时全部落在 200 条之外。
     */
    lifecycle?: 'wiki' | 'temp' | 'event';
    /**
     * 只看「已屏蔽」（REQ-20261210-002）：只返回显式屏蔽的文档。
     * 该视图由分类页「已屏蔽」tab 使用，也是页面侧唯一的屏蔽管理入口。
     */
    visibility?: 'blocked';
  } = {},
): Promise<GovernanceDocsResponse> {
  const params = new URLSearchParams({ scope });
  if (opts.group) params.set('group', opts.group);
  if (opts.q) params.set('q', opts.q);
  if (opts.limit) params.set('limit', String(opts.limit));
  if (opts.offset) params.set('offset', String(opts.offset));
  if (opts.since) params.set('since', opts.since);
  if (opts.change) params.set('change', opts.change);
  if (opts.lifecycle) params.set('lifecycle', opts.lifecycle);
  if (opts.visibility) params.set('visibility', opts.visibility);
  return req(`/api/governance/docs?${params.toString()}`);
}

/**
 * 查看已屏蔽文档正文（REQ-20261210-002）：仅「分类页 → 已屏蔽」的管理员核对入口。
 * 权限 knowledge.write —— 能解除的人才能看到被屏蔽内容；MCP 与普通阅读仍拒绝。
 */
export async function getBlockedDocContent(
  scope: string,
  group: string,
  name: string,
): Promise<{ ok: true; scope: string; group: string; name: string; content: string }> {
  const params = new URLSearchParams({ scope, group, name });
  try {
    return await req(`/api/governance/docs/content?${params.toString()}`);
  } catch (err) {
    /*
     * 旧 daemon 没有这条路由（2026-12-10 新增）：原生 404 文案是 "Not Found: /api/...",
     * 直接展示给用户等于让人去查接口文档。换成一句可执行的提示。
     */
    if (/not\s*found/i.test((err as Error).message)) {
      throw new Error('当前后端版本较旧，暂不支持查看已屏蔽正文；请重启 / 升级 ki mcp 后重试');
    }
    throw err;
  }
}

/**
 * 解除文档屏蔽（REQ-20261210-002）：页面侧唯一入口，MCP 不提供。
 * 解除后 dense/FTS 索引由服务端入队补写，可能短暂「索引重建中」。
 */
export function unblockDoc(
  scope: string,
  group: string,
  name: string,
): Promise<{ ok: true; scope: string; group: string; name: string; hint?: string }> {
  return req('/api/governance/docs/unblock', {
    method: 'POST',
    body: JSON.stringify({ scope, group, name }),
  });
}

export function applyLifecycleBatch(
  scope: string,
  items: Array<{ group: string; name: string; lifecycle: LifecycleKind; ttlDays?: number; eventId?: string }>,
): Promise<{ ok: true; scope: string; succeeded: number; failed: Array<{ group: string; name: string; code?: string; error: string }> }> {
  return req('/api/governance/lifecycle/batch-apply', {
    method: 'POST',
    body: JSON.stringify({ scope, items }),
  });
}

// ─── 事件详情（右栏）───────────────────────────────────

/** 提交记录（REQ-20261215-003）：与后端 HTTP 详情 `commits.items` 对齐 */
export interface EventCommitItem {
  id: string;
  branch: string;
  /** commit hash（小写十六进制；老数据可能缺省，缺省时页面隐藏 hash / 复制 / 跳转） */
  hash?: string;
  description: string;
  /** commit 的日期时间（ms；MCP 上报可选，缺省回退 reportedAt） */
  committedAt?: number;
  reportedAt: number;
}

export type EventIssueSeverity = 'P0' | 'P1' | 'P2' | 'P3';

/** Issue（REQ-20261215-003）：与后端 HTTP 详情 `issues` 对齐（可选字段已归一为固定形状） */
export interface EventIssueItem {
  id: string;
  /** 代码路径（如 src/lib/events/commits-store.ts:12），显示在代码块头部；复制时去掉行号后缀 */
  file?: string;
  codeBlock: string;
  codeLanguage?: string;
  description: string;
  /** 严重等级 P0 / P1 / P2 / P3；老数据可能缺省（页面显示「未分级」并排在末尾） */
  severity?: EventIssueSeverity;
  /** 是否阻塞（true=阻塞 / false=非阻塞）；老数据可能缺省（页面不渲染该标签） */
  blocking?: boolean;
  consequence: string;
  fixSuggestion: string;
  status: 'open' | 'resolved' | 'rejected';
  rejectReason?: string;
  createdAt: number;
  updatedAt: number;
}

export interface EventWorkspaceView {
  /** 工作树根绝对路径 */
  path: string;
  /** 工作区当前检出的完整 commit hash */
  commitHash: string;
  /** 锚点提交标题（描述首行，可为空串） */
  commitTitle: string;
}

export interface EventDetail {
  ok: true;
  /** 事件**所属库**（视图下也不是视图名）：后续 refs / analysis / ask 直接复用它 */
  scope: string;
  /** 视图模式下：请求时的视图名（仅用于展示） */
  view?: string;
  /** 显式多库请求（`scopes=`） */
  multi?: boolean;
  viewMembers?: string[];
  event: EventView & { typeName?: string };
  /**
   * 关联文档行数据。`updatedAt` = 正文最近一次变更（ms），`createdAt` = 首次入库。
   *
   * 老数据两者都可能缺失：行内「最近更新」按 `updatedAt ?? createdAt` 取，
   * **都没有就不显示**（不得兜底成 now —— 会把历史文档标成"刚刚更新"）。
   */
  /**
   * 关联文档。`visibility` / `visibilitySource` 是 REQ-20261207-001 新增的**逐篇真值**
   * （可选：旧 daemon 不返回，消费方须容忍 undefined 并退回阶段值）。
   */
  members: Array<{
    group: string;
    name: string;
    visibility?: Visibility;
    visibilitySource?: VisibilitySource;
    updatedAt?: number;
    createdAt?: number;
  }>;
  logs: Array<{ fromKey: string | null; toKey: string; at: number; by: string; note?: string }>;
  analysis?: EventAnalysisDto;
  /** 提交记录 / Issue 列表（REQ-20261215-003）：可选 —— 旧 daemon 不返回，消费方须容忍 undefined */
  commits?: { origin: string; branch?: string; items: EventCommitItem[] };
  issues?: EventIssueItem[];
  /** AI 工作区（工作树模式）：旧 daemon 不返回；无工作区为 null */
  workspace?: EventWorkspaceView | null;
}

export type AnalysisDraft = AnalysisDraftDto;
export type ConfirmedCodeLocation = ConfirmedCodeLocationDto;
/** 结论因果链节点（2026-11-19）：`draft.chain` 的元素类型 */
export type ConclusionNode = ConclusionNodeDto;
export type EventAnalysis = EventAnalysisDto;
export type AnalysisAskTurn = AnalysisAskTurnDto;

export function getEventDetail(scope: ScopeSelector, eventId: string): Promise<EventDetail> {
  return req(`/api/governance/events/${encodeURIComponent(eventId)}?${scopeQuery(scope).toString()}`);
}

/** 删除单条 Issue（REQ-20261215-003 · S-03）：页面行内二次确认后调用 */
export function deleteEventIssue(
  scope: string,
  eventId: string,
  issueId: string,
): Promise<{ ok: true; scope: string; deletedId: string }> {
  return req(
    `/api/governance/events/${encodeURIComponent(eventId)}/issues/${encodeURIComponent(issueId)}?${new URLSearchParams({ scope }).toString()}`,
    { method: 'DELETE' },
  );
}

/** 删除单条提交记录（REQ-20261215-003 · v6）：页面行内二次确认后调用 */
export function deleteEventCommit(
  scope: string,
  eventId: string,
  commitId: string,
): Promise<{ ok: true; scope: string; deletedId: string; remaining: number }> {
  return req(
    `/api/governance/events/${encodeURIComponent(eventId)}/commits/${encodeURIComponent(commitId)}?${new URLSearchParams({ scope }).toString()}`,
    { method: 'DELETE' },
  );
}

/** 清空事件全部提交记录（REQ-20261215-003 · v6）：卡头弹框确认后调用 */
export function clearEventCommits(
  scope: string,
  eventId: string,
): Promise<{ ok: true; scope: string; cleared: number; remaining: number }> {
  return req(
    `/api/governance/events/${encodeURIComponent(eventId)}/commits?${new URLSearchParams({ scope }).toString()}`,
    { method: 'DELETE' },
  );
}

// ─── 事件源码分析（REQ-20261113-003 · S-03/S-04/S-05）─────

export function startEventAnalysis(
  scope: string,
  eventId: string,
  opts: { forceOverwrite?: boolean; resume?: boolean } = {},
): Promise<{ ok: true; scope: string; eventId: string; reused: boolean; analysis: EventAnalysis }> {
  return req(`/api/governance/events/${encodeURIComponent(eventId)}/analyze`, {
    method: 'POST',
    body: JSON.stringify({
      scope,
      ...(opts.forceOverwrite ? { forceOverwrite: true } : {}),
      // 续跑：后端会用断点里的模型上下文接着跑；断点不存在时报 ANALYSIS_RESUME_UNAVAILABLE
      ...(opts.resume ? { resume: true } : {}),
    }),
  });
}

/**
 * 手动停止分析（幂等）。返回的 `draft` 可能仍是 `running` —— 后台收到 abort 才落终态，
 * 调用方继续轮询即可看到 `cancelled` / `partial`。
 */
export function cancelEventAnalysis(
  scope: string,
  eventId: string,
): Promise<{ ok: true; scope: string; eventId: string; canceled: boolean; analysis: EventAnalysis }> {
  return req(`/api/governance/events/${encodeURIComponent(eventId)}/analysis/cancel`, {
    method: 'POST',
    body: JSON.stringify({ scope }),
  });
}

export function getEventAnalysis(
  scope: string,
  eventId: string,
): Promise<{ ok: true; scope: string; eventId: string; draft: AnalysisDraft | null; confirmed: ConfirmedCodeLocation[] }> {
  return req(`/api/governance/events/${encodeURIComponent(eventId)}/analysis?${new URLSearchParams({ scope }).toString()}`);
}

export function confirmEventAnalysis(
  scope: string,
  eventId: string,
  args: { candidateIds: string[]; expectedRunId?: string; discardDraft?: boolean },
): Promise<{ ok: true; scope: string; eventId: string; added: number; draft: AnalysisDraft | null; confirmed: ConfirmedCodeLocation[] }> {
  return req(`/api/governance/events/${encodeURIComponent(eventId)}/analysis/confirm`, {
    method: 'POST',
    body: JSON.stringify({ scope, ...args }),
  });
}

/**
 * 人工校正三块产物（2026-11-23 · REQ-20261123-001）：整块提交。
 *
 * 三个约定（详见后端 `saveDraftEdits`）：
 * · 未提供的块保持原值，但**前端始终三块都传**（避免"只改一处"时把其余块写丢）；
 * · `conclusion: null` / `chain: []` 是合法的"人工清空"，不是"没传"；
 * · `expectedRunId` 传 `draft?.runId ?? null`：无草稿时传 `null` 表示"我期望此刻没有草稿"。
 */
export function saveEventAnalysisEdits(
  scope: string,
  eventId: string,
  patch: {
    expectedRunId?: string | null;
    conclusion?: string | null;
    chain?: ConclusionNode[];
    /**
     * 数据链路（2026-11-24）：只由「采纳追问补丁」传；编辑态 UI 不提供输入。
     * 省略 = 不动链路，`null` = 清空。
     */
    dataFlow?: string | null;
    unconfirmed?: string[];
    confirmed?: {
      add?: Array<{ file: string; line: number; endLine?: number; why: string }>;
      update?: Array<{ id: string; why: string }>;
    };
    /**
     * 采纳了哪一轮追问的补丁（S03 R-23）。
     *
     * 只在"用补丁覆盖结论"时传：服务端写完盘才回写 `.ask.json` 的
     * `proposalAccepted`，失败不标记（用户其实没采纳）。
     */
    acceptedProposalTurnId?: string;
  },
): Promise<{
  ok: true;
  scope: string;
  eventId: string;
  editedAt?: number;
  draft: AnalysisDraft | null;
  confirmed: ConfirmedCodeLocation[];
}> {
  return req(`/api/governance/events/${encodeURIComponent(eventId)}/analysis`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ scope, ...patch }),
  });
}

export function discardEventAnalysisDraft(
  scope: string,
  eventId: string,
): Promise<{ ok: true; scope: string; eventId: string; draft: AnalysisDraft | null; confirmed: ConfirmedCodeLocation[] }> {
  return req(`/api/governance/events/${encodeURIComponent(eventId)}/analysis/draft?${new URLSearchParams({ scope }).toString()}`, {
    method: 'DELETE',
  });
}

/**
 * 整份重置这次分析（2026-11-23）：清草稿 + 已确认的代码位置，后端同时清掉
 * 断点（`.analysis.resume.json`）与追问记录（`.ask.json`）。
 *
 * 与上面的 `discardEventAnalysisDraft` 的区别：那个只丢草稿、保留已确认位置。
 * 运行中会被后端拒（409 `ANALYSIS_ALREADY_RUNNING`），调用方应只在非运行态暴露入口。
 */
export function resetEventAnalysis(
  scope: string,
  eventId: string,
): Promise<{
  ok: true;
  scope: string;
  eventId: string;
  draft: AnalysisDraft | null;
  confirmed: ConfirmedCodeLocation[];
  resumeAvailable?: boolean;
}> {
  return req(`/api/governance/events/${encodeURIComponent(eventId)}/analysis?${new URLSearchParams({ scope }).toString()}`, {
    method: 'DELETE',
  });
}

/**
 * 手动停止正在跑的那一轮追问（2026-11-24）。
 *
 * 与 `cancelEventAnalysis` 同款语义：只发 abort，**终态由服务端收口**——
 * 已生成的部分会落库成正式记录，一字未生成则以 `ANALYSIS_ASK_CANCELED` 结束。
 * 幂等：没在跑返回 `canceled:false`（按钮可能被点两次，不该报错）。
 */
export function cancelEventAsk(
  scope: string,
  eventId: string,
): Promise<{ ok: true; scope: string; eventId: string; canceled: boolean }> {
  return req(`/api/governance/events/${encodeURIComponent(eventId)}/analysis/ask/cancel`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ scope }),
  });
}

/** 追问这次分析（B2）：提问一轮 */
export function askEventAnalysis(
  scope: string,
  eventId: string,
  args: { question: string; runId?: string },
): Promise<{ ok: true; scope: string; eventId: string; turn: AnalysisAskTurn }> {
  return req(`/api/governance/events/${encodeURIComponent(eventId)}/analysis/ask`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      scope,
      question: args.question,
      ...(args.runId ? { runId: args.runId } : {}),
    }),
    timeoutMs: 60_000,
  });
}

/**
 * 追问（流式）：边生成边回调文本增量。
 * 走 `POST /analysis/ask/stream`（SSE over fetch，不能用 EventSource —— 需要 POST body）。
 * 响应非 200 时按普通 JSON 错误解析；流内 `type:'error'` 转为抛错。
 */
export interface AskStep {
  id: string;
  kind: 'thinking' | 'tool' | 'answer';
  label: string;
  /** 累积全文（同 id 覆盖即可） */
  text: string;
  at: number;
}

/** 补丁差异块（S03）：块级展示，不做全文对照 */
export interface AskProposalDiffBlock {
  /** `dataFlow`（2026-11-24）：链路只给「N 行 · 首行」摘要，不铺全文 */
  block: 'conclusion' | 'chain' | 'dataFlow';
  kind: '改' | '增' | '删';
  before?: string;
  after?: string;
}

/**
 * 追问末端的结论补丁建议（S03）。
 *
 * `valid:false` 也会下发：前端要能说明"AI 想改但不合规、原因是什么"，
 * 而不是假装没有建议（N14）；此时**不给确认按钮**。
 */
export interface AskProposalEvent {
  type: 'proposal';
  turnId: string;
  valid: boolean;
  reason?: string;
  reasons?: string[];
  diff?: { changed: boolean; blocks: AskProposalDiffBlock[] };
  /**
   * `dataFlow`（2026-11-24）：缺省 = **本条补丁不改链路**。
   * ⚠️ 采纳时必须把它一起带进 `PATCH /analysis` 的 body —— 只解析不传 = 白解析。
   */
  patch?: { conclusion: string; chain: ConclusionNode[]; dataFlow?: string; reason: string };
}

export type AskProgressEvent =
  | { type: 'step'; step: AskStep }
  | { type: 'tool'; name: string; label: string }
  | { type: 'thinking'; text: string }
  | AskProposalEvent;

export async function askEventAnalysisStream(
  scope: string,
  eventId: string,
  args: { question: string; runId?: string },
  onDelta: (text: string) => void,
  onEvent?: (event: AskProgressEvent) => void,
): Promise<{ turn: AnalysisAskTurn }> {
  const res = await fetch(`/api/governance/events/${encodeURIComponent(eventId)}/analysis/ask/stream`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      scope,
      question: args.question,
      ...(args.runId ? { runId: args.runId } : {}),
    }),
  });
  if (!res.ok) {
    let message = `追问失败（HTTP ${res.status}）`;
    let code: string | undefined;
    try {
      const j = (await res.json()) as { error?: string; code?: string };
      if (j.error) message = j.error;
      code = j.code;
    } catch { /* 非 JSON 错误体，用默认文案 */ }
    throw new GovernanceApiError(message, res.status, code);
  }
  if (!res.body) throw new GovernanceApiError('当前环境不支持流式响应', 0);

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  let doneTurn: AnalysisAskTurn | null = null;
  let errMessage = '';
  let errCode: string | undefined;

  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    let idx = buf.indexOf('\n\n');
    while (idx >= 0) {
      const chunk = buf.slice(0, idx);
      buf = buf.slice(idx + 2);
      const line = chunk.split('\n').find((l) => l.startsWith('data: '));
      if (line) {
        try {
          const payload = JSON.parse(line.slice(6)) as {
            type: string; text?: string; name?: string; label?: string; step?: AskStep;
            turn?: AnalysisAskTurn; message?: string; code?: string;
            turnId?: string; valid?: boolean; reason?: string; reasons?: string[];
            diff?: { changed: boolean; blocks: AskProposalDiffBlock[] };
            patch?: { conclusion: string; chain: ConclusionNode[]; dataFlow?: string; reason: string };
          };
          if (payload.type === 'delta') onDelta(payload.text ?? '');
          else if (payload.type === 'step' && payload.step && onEvent) onEvent({ type: 'step', step: payload.step });
          else if (payload.type === 'tool' && onEvent) onEvent({ type: 'tool', name: payload.name ?? '', label: payload.label ?? '' });
          else if (payload.type === 'thinking' && onEvent) onEvent({ type: 'thinking', text: payload.text ?? '' });
          else if (payload.type === 'proposal' && onEvent) {
            // 旧后端不会发这个事件；这里对缺省字段一律按"无建议"兜底
            onEvent({
              type: 'proposal',
              turnId: payload.turnId ?? '',
              valid: payload.valid === true,
              ...(payload.reason ? { reason: payload.reason } : {}),
              ...(payload.reasons ? { reasons: payload.reasons } : {}),
              ...(payload.diff ? { diff: payload.diff } : {}),
              ...(payload.patch ? { patch: payload.patch } : {}),
            });
          }
          else if (payload.type === 'done' && payload.turn) doneTurn = payload.turn;
          else if (payload.type === 'error') {
            errMessage = payload.message ?? '追问失败';
            errCode = payload.code;
          }
        } catch { /* 单条事件坏掉不影响后续 */ }
      }
      idx = buf.indexOf('\n\n');
    }
  }

  if (!doneTurn) throw new GovernanceApiError(errMessage || '连接中断，回答未完成', 0, errCode);
  return { turn: doneTurn };
}

/**
 * 读追问记录（可按 runId 过滤）。
 *
 * `running` 是「正在进行中的那一轮」（#82）：追问是 SSE 流，切页 / 刷新会断，
 * 回来先按它渲染再轮询到落库；`null` = 没有在跑的追问。
 */
export function listEventAnalysisAsk(
  scope: string,
  eventId: string,
  runId?: string,
): Promise<{
  ok: true;
  scope: string;
  eventId: string;
  turns: AnalysisAskTurn[];
  total: number;
  truncated: boolean;
  activeRunId: string | null;
  running: AnalysisAskRunningDto | null;
}> {
  const qs = new URLSearchParams({ scope, ...(runId ? { runId } : {}) });
  return req(`/api/governance/events/${encodeURIComponent(eventId)}/analysis/ask?${qs}`);
}

/** 清空追问记录（写权限） */
export function clearEventAnalysisAsk(
  scope: string,
  eventId: string,
): Promise<{ ok: true; scope: string; eventId: string; cleared: number }> {
  return req(`/api/governance/events/${encodeURIComponent(eventId)}/analysis/ask?${new URLSearchParams({ scope })}`, {
    method: 'DELETE',
  });
}

export function removeConfirmedCodeLocation(
  scope: string,
  eventId: string,
  locId: string,
): Promise<{ ok: true; scope: string; eventId: string; draft: AnalysisDraft | null; confirmed: ConfirmedCodeLocation[] }> {
  return req(
    `/api/governance/events/${encodeURIComponent(eventId)}/analysis/confirmed/${encodeURIComponent(locId)}?${new URLSearchParams({ scope }).toString()}`,
    { method: 'DELETE' },
  );
}

// ─── 参考文档 ─────────────────────────────────────────

export interface RefItem {
  group: string;
  name: string;
  /** 文档实际所在库；缺省 = 事件所在库（老数据） */
  sourceScope?: string;
  addedBy: 'ai' | 'manual';
  addedAt: number;
  score?: number;
  stale: boolean;
  /** stale 的原因：doc-deleted = 文档被删；scope-missing = 源库已不存在或无权限 */
  staleReason?: 'doc-deleted' | 'scope-missing';
  visibility: Visibility;
  /** 档位来源（REQ-20261207-001）；stale 或旧 daemon 时缺失 */
  visibilitySource?: VisibilitySource;
  /** 由本事件上传产生：删除事件时这类文档会随事件进回收站（REQ-20261207-001） */
  createdByEvent?: boolean;
  /** 文档正文最近一次变更（ms）；stale / 老数据缺失（此时行内不显示时间） */
  updatedAt?: number;
  /** 文档首次进入本库（ms）；stale / 老数据缺失 */
  createdAt?: number;
}

export function listRefs(scope: string, eventId: string): Promise<{ ok: true; refs: RefItem[] }> {
  return req(`/api/governance/events/${encodeURIComponent(eventId)}/refs?${new URLSearchParams({ scope }).toString()}`);
}

/**
 * 候选与步骤类型**直接取契约 DTO**（`governanceContract.ts`），不再本地重写一份。
 *
 * 此前这里有一份手抄的同名 interface，与契约文件靠人工保持一致 ——
 * 而 parity 测试只比对「后端 contract ↔ 前端 contract」，**管不到这份手抄**，
 * 加字段时漏改就会静默漂移。改成别名后，contract 一改这里跟着变，tsc 立刻报错。
 */
export type RefCandidate = RefCandidateDto;
export type RefSearchCall = RefSearchCallDto;
export type RefSearchStep = RefSearchStepDto;
export type RefSearchReason = NonNullable<RefSearchResultDto['reason']>;

/** 响应外壳由 `req()` 校验后补上 `ok/scope`，其余字段全部来自契约 */
export type RefSearchResult = RefSearchResultDto & { ok: true; scope: string };

/**
 * AI 候选（S-05 §3.2 五步）。**只此一种语义** —— 按名搜索请用 `useDocSearchResult`（`/api/doc/list?q=`）。
 *
 * 0 候选时看 `reason`：`no-keywords` / `empty-scope` / `no-hits` / `all-excluded`
 * 对应四句完全不同的空态文案（尤其 empty-scope = 事件与文档不在同一 scope）。
 */
export function findRefCandidates(
  scope: string,
  eventId: string,
  opts: {
    /** `fast`（缺省）= 确定性五步；`deep` = LLM 深度查找（服务端未上线时 400） */
    mode?: 'fast' | 'deep';
    topK?: number;
    limit?: number;
    threshold?: number;
    /** 可取消：关弹窗 / 点停止 / 切模式 */
    signal?: AbortSignal;
    /** 客户端超时。fast 缺省 15s；deep 应覆盖「排队 20s + 服务端查找超时（find.timeoutMs，默认 60s）」再留余量 */
    timeoutMs?: number;
  } = {},
): Promise<RefSearchResult> {
  const { signal, timeoutMs, ...body } = opts;
  return req(`/api/governance/events/${encodeURIComponent(eventId)}/refs/search`, {
    method: 'POST',
    body: JSON.stringify({ scope, ...body }),
    ...(signal ? { signal } : {}),
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
  });
}

/** 流式过程中的一次工具调用（与后端 `onProgress` 形状一致） */
export interface RefSearchStepEvent {
  name: string;
  args: Record<string, unknown>;
  ms: number;
  ok: boolean;
  round: number;
  label?: string;
}

/* ─────────────────────────────────────────────────────────────────────────
 * 「AI 查找」后台运行（2026-12-10 · 对齐 AI 分析）
 *
 * 启动即返回 runId，前端轮询；切页 / 刷新 / 多标签都不再中断。
 * `findRefCandidatesStream` 保留给旧调用方，面板已切到下面这组接口。
 * ───────────────────────────────────────────────────────────────────────── */

export type FindRunView = FindRunViewDto;

export interface FindRunResponse {
  ok: true;
  scope: string;
  eventId: string;
  find: FindRunView | null;
}

export interface StartFindResponse extends FindRunResponse {
  /** 已有在跑 → true（复用同一轮，不重复烧模型） */
  reused: boolean;
}

/** 启动（或复用）一次后台查找；配置类门禁失败会直接抛 `GovernanceApiError` */
export function startFind(scope: string, eventId: string): Promise<StartFindResponse> {
  return req(`/api/governance/events/${encodeURIComponent(eventId)}/find`, {
    method: 'POST',
    body: JSON.stringify({ scope }),
  });
}

/** 轮询运行态：`status !== 'running'` 即终态 */
export function getFindStatus(
  scope: string,
  eventId: string,
  opts: { meta?: boolean } = {},
): Promise<FindRunResponse> {
  const params = new URLSearchParams({ scope });
  // 事件页进页面只需要「有没有在跑」：不拉候选与步骤（步骤里的工具响应可能上百 KB）
  if (opts.meta) params.set('meta', '1');
  return req(`/api/governance/events/${encodeURIComponent(eventId)}/find?${params}`);
}

/** 手动停止（幂等：没在跑返回 `canceled:false`） */
export function cancelFind(
  scope: string,
  eventId: string,
): Promise<FindRunResponse & { canceled: boolean }> {
  return req(`/api/governance/events/${encodeURIComponent(eventId)}/find/cancel`, {
    method: 'POST',
    body: JSON.stringify({ scope }),
  });
}

/**
 * `event: error` 帧的正文（2026-11-20）。
 *
 * 流式接口在查找开始前就回了 `200 + text/event-stream`，门禁失败 / 硬超时 / 上游异常
 * 都拿不到 HTTP 状态码，只能以该帧下发；不带它时面板只会说"连接可能被中断"。
 */
interface RefSearchStreamError {
  code?: string;
  error?: string;
  details?: unknown;
}

/**
 * **流式版** AI 候选：与服务端 `?stream=1` 配套（2026-11-19）。
 *
 * 为什么需要它：深度查找要 25~35 秒，非流式接口在这整段时间里不返回任何东西，
 * 面板只能干转圈（实测反馈"知道有结果了才显示"）。流式版把每次工具调用作为
 * `event: step` 推下来，面板即可边跑边显示「检索了什么 / 读了几篇」。
 *
 * 返回值与 `findRefCandidates` **完全一致**（最终 `event: result` 的 payload），
 * 所以调用方只需把结果照旧丢给渲染层。
 */
export async function findRefCandidatesStream(
  scope: string,
  eventId: string,
  opts: {
    signal?: AbortSignal;
    /**
     * 客户端超时（毫秒）。**流式也必须保留**：服务端查找超时（find.timeoutMs，默认 60s）+ 排队 20s，
     * 客户端不设上限时，一旦网关半开或服务端卡死，面板会永远转圈。
     */
    timeoutMs?: number;
    /** 每收到一次工具调用回调一次（用于实时更新过程区） */
    onStep?: (step: RefSearchStepEvent) => void;
  } = {},
): Promise<RefSearchResult> {
  // 调用方取消 + 客户端超时，两者任一触发都中止（AbortSignal.any 已在目标浏览器基线内）
  const signals: AbortSignal[] = [];
  if (opts.signal) signals.push(opts.signal);
  if (opts.timeoutMs !== undefined) signals.push(AbortSignal.timeout(opts.timeoutMs));
  const signal = signals.length === 0 ? undefined : signals.length === 1 ? signals[0] : AbortSignal.any(signals);

  const res = await fetch(
    `/api/governance/events/${encodeURIComponent(eventId)}/refs/search?stream=1`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ scope }),
      ...(signal ? { signal } : {}),
    },
  );
  if (!res.ok || !res.body) {
    throw new Error(`查找失败（HTTP ${res.status}）`);
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  let result: RefSearchResult | null = null;
  /** `event: error` 的正文（门禁失败 / 超时 / 上游异常都以它下发，见服务端注释） */
  let failure: RefSearchStreamError | null = null;

  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    let idx = buf.indexOf('\n\n');
    while (idx >= 0) {
      const chunk = buf.slice(0, idx);
      buf = buf.slice(idx + 2);
      idx = buf.indexOf('\n\n');
      const evName = /^event: (\w+)$/m.exec(chunk)?.[1];
      const dataLine = /^data: (.*)$/m.exec(chunk)?.[1];
      if (!dataLine) continue;
      let payload: unknown;
      try {
        payload = JSON.parse(dataLine);
      } catch {
        continue;
      }
      if (evName === 'step') {
        opts.onStep?.(payload as RefSearchStepEvent);
      } else if (evName === 'result') {
        result = payload as RefSearchResult;
      } else if (evName === 'error') {
        failure = payload as RefSearchStreamError;
      }
    }
  }

  /*
   * 失败必须以 `event: error` 优先判定：HTTP 已经是 200（头在查找开始前就发出去了），
   * 不带这层就会把「模型不可用 / 查找超时 / 并发排队超时」统一报成"连接被中断"，
   * 用户只能点重试而不知道真因（2026-11-20 实测）。
   */
  if (failure) {
    throw new GovernanceApiError(failure.error ?? 'AI 查找失败', 200, failure.code, failure.details);
  }
  if (!result) throw new Error('流式响应未返回结果（连接可能被中断）');
  return result;
}

/** 最近一次「AI 查找」的结论（落盘在事件 refs 文件里，刷新后仍在） */
export interface FindSummaryRecord {
  summary: string;
  uncertainties?: string[];
  /** 自动触发 / 手动查找；旧数据无此字段按手动处理 */
  origin?: 'auto' | 'manual';
  at: number;
}

export function getFindSummary(
  scope: string,
  eventId: string,
): Promise<{ ok: true; scope: string; lastFind: FindSummaryRecord | null }> {
  const params = new URLSearchParams({ scope });
  return req(`/api/governance/events/${encodeURIComponent(eventId)}/refs/find-summary?${params}`);
}

/** 确认加入参考文档时调用：把这次的结论固定下来（不随刷新消失） */
export function saveFindSummary(
  scope: string,
  eventId: string,
  summary: string,
  uncertainties?: string[],
): Promise<{ ok: true }> {
  return req(`/api/governance/events/${encodeURIComponent(eventId)}/refs/find-summary`, {
    method: 'POST',
    body: JSON.stringify({
      scope,
      summary,
      ...(uncertainties && uncertainties.length > 0 ? { uncertainties } : {}),
    }),
  });
}

/**
 * @deprecated Web 端已统一走 `useDocSearchResult`（`/api/doc/list?q=`）；本函数保留给
 * 外部脚本 / 旧调用方，勿在新代码中使用（会绕过浏览页的 Group 路径匹配与视图归一）。
 */
export function searchRefDocs(
  scope: string,
  q: string,
  eventId?: string,
  limit = 20,
): Promise<{ ok: true; hits: DocSearchHit[] }> {
  const params = new URLSearchParams({ scope, q, limit: String(limit) });
  if (eventId) params.set('eventId', eventId);
  return req(`/api/governance/docs/search?${params.toString()}`);
}

export function addRefs(
  scope: string,
  eventId: string,
  docs: Array<{ sourceScope?: string; group: string; name: string; score?: number }>,
  addedBy: 'ai' | 'manual' = 'manual',
): Promise<{ ok: true; added: number; skipped: string[] }> {
  return req(`/api/governance/events/${encodeURIComponent(eventId)}/refs`, {
    method: 'POST',
    body: JSON.stringify({ scope, docs, addedBy }),
  });
}

/** 上传文件并挂为参考文档（REQ-20261118-001）的 202 回执 */
export interface EventRefUploadResponse {
  ok: true;
  scope: string;
  eventId: string;
  shortId: number;
  /** 本次落点 Group（缺省由服务端算：`事件参考/{短号}-{标题}`） */
  group: string;
  jobId: string;
  uploadId: string;
  refs: { limit: number; current: number };
  /** 已通过校验、正在导入的文件（relation = 文件名去扩展名，与导入同源） */
  accepted: Array<{ name: string; group: string; relation: string }>;
  /** 未通过校验的文件（格式 / 大小 / 带路径 / 重名 / 图片附件） */
  rejected: Array<{ name: string; error: string }>;
  /**
   * 服务端回显的可见性（REQ-20261207-001）。
   *
   * `requested` = 调用方传的意图；`applied` = 实际落库的覆盖值（`stage` = 未指定）。
   * ⚠️ 旧 daemon 不返回该字段 —— 前端据此判断「服务端是否认得这个参数」并降级提示。
   */
  visibility?: {
    requested: DocVisibilityChoice;
    applied: 'stage' | 'full' | 'hidden';
  };
  hint?: string;
}

/**
 * 上传文件并挂为该事件的参考文档。
 *
 * 服务端顺序是「先校验 → 再导入 → 再建引用」（REQ-20261118-001 D1），
 * 名额/数量/格式被拒时不产生任何文档 —— 前端不要自己先传再补救。
 *
 * `timeoutMs`：10 × 1MB 的 base64 请求体可能十几 MB，给一个宽松上限；
 * 导入本身是异步 job，由调用方轮询 `/api/import/status`。
 */
export function uploadEventRefDocs(
  scope: string,
  eventId: string,
  files: Array<{ name: string; content: string }>,
  opts: {
    group?: string;
    /**
     * 上传后的可见性（REQ-20261207-001）。只有这个入口能给三选一
     * —— 这些文档是本事件产出的；「＋添加」引用的是库里已有文档（Q3）。
     * 缺省 = `stage`（跟随阶段），由服务端补。
     */
    visibility?: DocVisibilityChoice;
  } = {},
): Promise<EventRefUploadResponse> {
  return req<EventRefUploadResponse>(`/api/governance/events/${encodeURIComponent(eventId)}/refs/upload`, {
    method: 'POST',
    body: JSON.stringify({
      scope,
      files,
      ...(opts.group ? { group: opts.group } : {}),
      ...(opts.visibility && opts.visibility !== 'stage' ? { visibility: opts.visibility } : {}),
    }),
    timeoutMs: 120_000,
  });
}

/**
 * 删除一条引用。
 *
 * `sourceScope` 缺省 = 事件库（老后端 / 老数据兼容）；跨库引用必须带上，
 * 否则同 group 同名的另一库文档会被误删。
 */
export function removeRef(
  scope: string,
  eventId: string,
  group: string,
  name: string,
  sourceScope?: string,
): Promise<{ ok: true }> {
  const params = new URLSearchParams({ scope, group, name });
  if (sourceScope) params.set('sourceScope', sourceScope);
  return req(`/api/governance/events/${encodeURIComponent(eventId)}/refs?${params.toString()}`, { method: 'DELETE' });
}

// ─── AI 沉淀（REQ-20261208-001 · S-01/S-03） ───

export type SinkStatus = 'queued' | 'running' | 'ready' | 'skipped' | 'failed' | 'cancelled';
export type SinkChangeAction = 'create' | 'update' | 'unlink' | 'delete';

export interface SinkChangeDto {
  scope: string;
  group: string;
  name: string;
  action: SinkChangeAction;
  reason: string;
}

/** 待删除项（比 SinkChangeDto 多护栏字段；卡片只用展示需要的部分） */
export interface SinkDispositionDto extends SinkChangeDto {
  contentHash?: string;
  readByRun?: boolean;
  isHandWrittenWiki?: boolean;
  /** 数据源托管文档：卡片里不可勾选（后端也会拒） */
  isImported?: boolean;
  /** 被其他事件引用：只解绑不删（正常不会出现在候选里，兜底展示） */
  referencedByOtherEvent?: boolean;
}

export interface SinkPendingDeleteDto {
  token: string;
  computedAt: number;
  items: SinkDispositionDto[];
  warnings: string[];
  confirmRequired: boolean;
  executed?: boolean;
  executedAt?: number;
}

/** 沉淀执行步骤（与后端 `AnalysisStepRecord` 同形，复用分析过程渲染） */
export interface SinkStepDto {
  name: string;
  title: string;
  ms: number;
  metrics?: Record<string, unknown>;
  thinking?: string;
  thinkingChars?: number;
  calls?: Array<{
    kind: 'tool' | 'skill';
    name: string;
    label: string;
    ms: number;
    note?: string;
    args?: string;
    response?: string;
    responseChars?: number;
  }>;
  detail?: { scopes?: unknown; docs?: unknown; summary?: unknown };
}

export interface SinkDto {
  version: 1;
  eventId: string;
  scope: string;
  runId: string;
  mode: 'manual' | 'auto';
  status: SinkStatus;
  closedAt: number | null;
  startedAt: number;
  finishedAt?: number;
  decision: 'sink' | 'skip' | null;
  confidence?: number;
  reason: string | null;
  summary: string | null;
  targetScope: string;
  wikiRoot: string;
  wiki: { group: string; name: string; path: string; lifecycle: 'wiki' } | null;
  view: string | null;
  changes: SinkChangeDto[];
  /** 执行过程（上下文 / 每轮工具调用 / 格式重试）；运行中轮询可看到进度 */
  steps?: SinkStepDto[];
  metrics?: { ms: number; toolCalls: number; tokens?: number };
  pendingDelete: SinkPendingDeleteDto | null;
  errorCode?: string;
  errorMessage?: string;
  actor: 'user' | 'auto' | 'ai-sink';
}

export async function getEventSink(scope: string, eventId: string): Promise<SinkDto | null> {
  const res = await req<{ ok: true; sink: SinkDto | null }>(
    `/api/governance/events/${encodeURIComponent(eventId)}/sink?scope=${encodeURIComponent(scope)}`,
    { method: 'GET' },
  );
  return res.sink ?? null;
}

export async function startEventSink(
  scope: string,
  eventId: string,
  opts?: { forceOverwrite?: boolean; extraPrompt?: string },
): Promise<{ reused: boolean; sink: SinkDto }> {
  const extraPrompt = typeof opts?.extraPrompt === 'string' ? opts.extraPrompt.trim() : '';
  return req<{ ok: true; reused: boolean; sink: SinkDto }>(
    `/api/governance/events/${encodeURIComponent(eventId)}/sink`,
    {
      method: 'POST',
      body: JSON.stringify({
        scope,
        ...(opts?.forceOverwrite ? { forceOverwrite: true } : {}),
        ...(extraPrompt ? { extraPrompt } : {}),
      }),
    },
  );
}

export async function cancelEventSink(scope: string, eventId: string): Promise<boolean> {
  const res = await req<{ ok: true; canceled: boolean }>(
    `/api/governance/events/${encodeURIComponent(eventId)}/sink/cancel`,
    { method: 'POST', body: JSON.stringify({ scope }) },
  );
  return res.canceled === true;
}

export async function confirmSinkDeletions(
  scope: string,
  eventId: string,
  input: { token: string; selected: Array<{ scope: string; group: string; name: string }> },
): Promise<{ deleted: number; failed: Array<{ key: string; code: string; message: string }>; gone: string[]; remaining: number }> {
  return req<{ ok: true; deleted: number; failed: Array<{ key: string; code: string; message: string }>; gone: string[]; remaining: number }>(
    `/api/governance/events/${encodeURIComponent(eventId)}/sink/deletions/confirm`,
    { method: 'POST', body: JSON.stringify({ scope, token: input.token, selected: input.selected }) },
  );
}

/** 事件包压缩包上限：与服务端 `MAX_ARCHIVE_BYTES`（src/lib/memory/pack-archive.ts）保持一致 */
export const EVENT_PACK_MAX_BYTES = 16 * 1024 * 1024;

export interface EventPackResult {
  created: number;
  updated: number;
  unchanged: number;
  conflicts: Array<{ id: string; title: string; token: string; localTitle: string; differences: string[]; local: number; incoming: number }>;
  errors: Array<{ path: string; error: string }>;
}

export function importEventPack(scope: string, fileName: string, contentBase64: string, choices: Record<string, string>) {
  return req<EventPackResult>('/api/governance/event-pack/import', {
    method: 'POST', body: JSON.stringify({ scope, fileName, contentBase64, choices }),
  });
}

/**
 * 导出事件包：GET `/api/governance/event-pack/export?scope=&id=` → zip 字节。
 * 走 API 层统一网络/错误归一化（与 `importEventPack` 对称）。
 */
export async function exportEventPack(scope: string, id?: string): Promise<{ bytes: Uint8Array }> {
  const params = new URLSearchParams({ scope });
  if (id) params.set('id', id);
  let res: Response;
  try {
    res = await fetch('/api/governance/event-pack/export?' + params.toString(), { credentials: 'same-origin' });
  } catch {
    throw new GovernanceApiError('连接不上服务（可能正在重启或网络中断），请稍后重试', 0);
  }
  if (!res.ok) {
    let payload: Record<string, unknown> = {};
    try { payload = (await res.json()) as Record<string, unknown>; } catch { /* 非 JSON 响应按状态码报错 */ }
    throw new GovernanceApiError(
      String(payload.error ?? `导出失败（HTTP ${res.status}）`),
      res.status,
      typeof payload.code === 'string' ? payload.code : undefined,
    );
  }
  return { bytes: new Uint8Array(await res.arrayBuffer()) };
}


/* ══════════ 事件任务计划（事件 #26）══════════ */

export interface EventPlanReadResult {
  ok: true;
  scope: string;
  event: { id: string; shortId: number };
  /** null = 尚未创建计划（界面呈「新建首个任务」入口） */
  plan: EventPlanViewDto | null;
}

/** 读取事件任务计划（不存在返回 plan:null；文件损坏抛 EVENT_PLAN_INVALID） */
export function getEventPlan(scope: string, eventId: string): Promise<EventPlanReadResult> {
  const params = new URLSearchParams({ scope });
  return req(`/api/governance/events/${encodeURIComponent(eventId)}/plan?${params.toString()}`);
}

export interface EventPlanSaveInput {
  /** 乐观锁基线：提交基于的 planRevision（首次创建传 0） */
  baseRevision: number;
  /** 批量操作（整批原子）：createGroup / addTask / updateTask / moveTask / removeTask / confirmReview … */
  ops: unknown[];
  reason?: string;
  /** 幂等键（同一次提交重试必须同值） */
  requestId?: string;
}

export interface EventPlanSaveResult {
  ok: true;
  scope: string;
  event: { id: string; shortId: number };
  plan: EventPlanViewDto;
  created: {
    groups: Array<{ ref: string | null; id: string }>;
    tasks: Array<{ ref: string | null; id: string; number: number; groupId: string }>;
  };
  changedTaskIds: string[];
  duplicate: boolean;
}

/** 提交任务计划批量操作：冲突 409（code=EVENT_PLAN_REVISION_CONFLICT，details.currentPlanRevision） */
export function saveEventPlan(scope: string, eventId: string, input: EventPlanSaveInput): Promise<EventPlanSaveResult> {
  return req(`/api/governance/events/${encodeURIComponent(eventId)}/plan`, {
    method: 'PATCH',
    body: JSON.stringify({ scope, ...input }),
  });
}

export interface EventPlanHistoryResult {
  ok: true;
  scope: string;
  event: { id: string; shortId: number };
  items: EventPlanChangeDto[];
  total: number;
  hasMore: boolean;
}

/** 计划变更历史（新的在前；offset 分页，PageResult 口径） */
export function getEventPlanHistory(
  scope: string,
  eventId: string,
  opts: { offset?: number; limit?: number } = {},
): Promise<EventPlanHistoryResult> {
  const params = new URLSearchParams({ scope });
  if (opts.offset !== undefined) params.set('offset', String(opts.offset));
  if (opts.limit !== undefined) params.set('limit', String(opts.limit));
  return req(`/api/governance/events/${encodeURIComponent(eventId)}/plan/history?${params.toString()}`);
}
