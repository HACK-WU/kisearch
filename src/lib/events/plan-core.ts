/**
 * 事件任务计划 · 纯规则内核（事件 #26 / REQ-20261229-001）
 *
 * 只放**不碰磁盘、不碰锁**的纯逻辑：计划文档形状、批量操作（ops）的校验与原子应用、
 * 「有效完成 / 显示状态」计算、视图组装、变更摘要。存储与并发在 `plan-store.ts`。
 *
 * ── 口径（2026-12-29 用户拍板「按方案 §4.2 有效完成口径」）──────────────────
 * · 任务存**记录状态** `status` 与持久标记 `needsReview`；阅读时派生出 **显示状态** `displayStatus`：
 *   - 已完成但 `needsReview=true`，或沿前置链未有效完成 → 显示归「阻塞」（待复核）；
 *   - 未完成且前置未有效完成 → 显示归「阻塞」（等待前置）；
 *   - 其余按记录状态。
 * · 统计桶与「完成数」一律按 `displayStatus`（每项只进一桶）；记录状态仍原样返回给界面展示。
 * · **传播不吃自动恢复**：重开已完成任务或改它的前置时，把其「传递后辈」中已完成的任务持久标
 *   `needsReview = true`；前置重新完成后下游**仍保持待复核**，须显式 `confirmReview`
 *   （原成果仍适用）或重新完成（`status` 再设为 done）才恢复有效完成。
 * · 规则校验只在**写入**时做：阻塞必填阻塞原因、完成必填依据、重开 / 解除阻塞必填变更原因、
 *   禁自依赖与环、前置 / 分组必须存在、组名非空且同计划唯一、单前置。
 */

import crypto from 'node:crypto';
import { GovernanceError } from '../governance-errors.js';
import type {
  EventPlanActorDto,
  EventPlanChangeDto,
  EventPlanCountsDto,
  EventPlanGroupDto,
  EventPlanTaskDto,
  EventPlanViewDto,
} from '../governance-contract.js';

export type PlanTaskStatus = 'todo' | 'doing' | 'blocked' | 'done';

/** 展示与统计顺序：已完成 → 进行中 → 阻塞 → 待开始 */
export const PLAN_TASK_STATUSES: readonly PlanTaskStatus[] = ['done', 'doing', 'blocked', 'todo'];

export const PLAN_STATUS_LABEL: Record<PlanTaskStatus, string> = {
  done: '已完成',
  doing: '进行中',
  blocked: '阻塞',
  todo: '待开始',
};

const STATUS_SET = new Set<string>(PLAN_TASK_STATUSES);

export const PLAN_LIMITS = {
  groups: 50,
  tasks: 500,
  changes: 5000,
  receipts: 100,
  opsPerCall: 50,
  title: 120,
  groupName: 40,
  assignee: 40,
  note: 2000,
  reason: 500,
  evidenceItems: 20,
  evidenceItem: 500,
  refLength: 60,
} as const;

export type PlanDocGroup = EventPlanGroupDto;

export interface PlanDocTask {
  id: string;
  /** 事件内编号（T01），单调递增、不复用 */
  number: number;
  groupId: string;
  /** 组内排序 */
  order: number;
  title: string;
  /** 记录状态 */
  status: PlanTaskStatus;
  /** 持久复核标记（前置重开 / 替换传播而来，显式确认或重新完成后清除） */
  needsReview: boolean;
  assignee: string | null;
  /** 单前置依赖 */
  dependsOn: string | null;
  blocker: string;
  nextStep: string;
  evidence: string[];
  removed: boolean;
  removedReason: string | null;
  updatedAt: number;
}

export interface PlanReceipt {
  requestId: string;
  /** 请求体指纹（baseRevision + ops + reason 的 sha256），用于识别同 requestId 的重复提交 */
  fingerprint: string;
  at: number;
}

export interface EventPlanDoc {
  version: 1;
  eventId: string;
  planRevision: number;
  nextNumber: number;
  nextGroupSeq: number;
  updatedAt: number;
  groups: PlanDocGroup[];
  tasks: PlanDocTask[];
  /** 变更记录（新的在前） */
  changes: EventPlanChangeDto[];
  /** 幂等回执（最近 100 条） */
  receipts: PlanReceipt[];
}

const PLAN_TASK_PATCH_FIELDS = ['title', 'groupId', 'assignee', 'dependsOn', 'status', 'blocker', 'nextStep', 'evidence'] as const;

export interface PlanTaskPatch {
  title?: string;
  groupId?: string;
  assignee?: string | null;
  dependsOn?: string | null;
  status?: PlanTaskStatus;
  blocker?: string;
  nextStep?: string;
  evidence?: string[];
}

export interface PlanOp {
  op: string;
  [key: string]: unknown;
}

export interface ApplyPlanResult {
  doc: EventPlanDoc;
  created: {
    groups: Array<{ ref: string | null; id: string }>;
    tasks: Array<{ ref: string | null; id: string; number: number; groupId: string }>;
  };
  changedTaskIds: string[];
}

export interface PlanDisplay {
  effectiveDone: Map<string, boolean>;
  displayStatus(task: PlanDocTask): PlanTaskStatus;
}

export function invalidPlan(message: string, details?: Record<string, unknown>): never {
  throw new GovernanceError('EVENT_PLAN_INVALID', message, details);
}

export function taskCode(number: number): string {
  return `T${String(number).padStart(2, '0')}`;
}

export function emptyPlanDoc(eventId: string): EventPlanDoc {
  return {
    version: 1,
    eventId,
    planRevision: 0,
    nextNumber: 1,
    nextGroupSeq: 1,
    updatedAt: 0,
    groups: [],
    tasks: [],
    changes: [],
    receipts: [],
  };
}

function cloneDoc(doc: EventPlanDoc): EventPlanDoc {
  return JSON.parse(JSON.stringify(doc)) as EventPlanDoc;
}

function optionalText(raw: unknown, label: string, max: number): string | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== 'string') invalidPlan(`${label} 必须是文本`);
  const text = raw.trim();
  if (text.length > max) invalidPlan(`${label} 不得超过 ${max} 字，实际 ${text.length} 字`);
  return text;
}

function requireText(raw: unknown, label: string, max: number): string {
  const text = optionalText(raw, label, max);
  if (!text) invalidPlan(`${label} 必填且不能为空`);
  return text;
}

function normalizeAssignee(raw: unknown): string | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== 'string') invalidPlan('执行人 必须是文本');
  const text = raw.trim();
  if (!text) return null;
  if (text.length > PLAN_LIMITS.assignee) invalidPlan(`执行人 不得超过 ${PLAN_LIMITS.assignee} 字`);
  return text;
}

function normalizeEvidence(raw: unknown): string[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) invalidPlan('evidence 必须是字符串数组');
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string') invalidPlan('evidence 每条必须是文本');
    const text = item.trim();
    if (!text) continue;
    if (text.length > PLAN_LIMITS.evidenceItem) invalidPlan(`依据每条不得超过 ${PLAN_LIMITS.evidenceItem} 字`);
    out.push(text);
  }
  if (out.length > PLAN_LIMITS.evidenceItems) invalidPlan(`依据最多 ${PLAN_LIMITS.evidenceItems} 条，实际 ${out.length} 条`);
  return out;
}

function parseStatus(raw: unknown, fallback: PlanTaskStatus): PlanTaskStatus {
  if (raw === undefined || raw === null || raw === '') return fallback;
  if (typeof raw !== 'string' || !STATUS_SET.has(raw)) invalidPlan('status 只能是 todo / doing / blocked / done');
  return raw as PlanTaskStatus;
}

function optionalRef(raw: unknown): string | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined;
  if (typeof raw !== 'string') invalidPlan('ref 必须是文本');
  const ref = raw.trim();
  if (!ref) return undefined;
  if (ref.length > PLAN_LIMITS.refLength) invalidPlan(`ref 不得超过 ${PLAN_LIMITS.refLength} 字`);
  return ref;
}

/** 规范化请求指纹（同一 requestId 的重复提交必须内容完全一致） */
export function planRequestFingerprint(input: { baseRevision: number; ops: unknown[]; reason?: string }): string {
  const canonical = JSON.stringify({ baseRevision: input.baseRevision, ops: input.ops, reason: input.reason ?? '' });
  return crypto.createHash('sha256').update(canonical).digest('hex');
}

function wouldCycle(tasks: readonly PlanDocTask[], taskId: string, depId: string): boolean {
  let cursor: string | null = depId;
  const seen = new Set<string>();
  while (cursor) {
    if (cursor === taskId) return true;
    if (seen.has(cursor)) return true;
    seen.add(cursor);
    cursor = tasks.find((t) => t.id === cursor)?.dependsOn ?? null;
  }
  return false;
}

/** 收集「传递依赖 startId 的已完成任务」并把它们标 needsReview，返回被标记的任务 */
function propagateReview(tasks: PlanDocTask[], startId: string, now: number): PlanDocTask[] {
  const marked: PlanDocTask[] = [];
  const visited = new Set<string>([startId]);
  const queue: string[] = [startId];
  while (queue.length) {
    const current = queue.shift() as string;
    for (const candidate of tasks) {
      if (candidate.removed || candidate.dependsOn !== current || visited.has(candidate.id)) continue;
      visited.add(candidate.id);
      queue.push(candidate.id);
      if (candidate.status === 'done' && !candidate.needsReview) {
        candidate.needsReview = true;
        candidate.updatedAt = now;
        marked.push(candidate);
      }
    }
  }
  return marked;
}

/**
 * 计算有效完成与显示状态（方案 §4.2）。
 *
 * · 有效完成 = 记录状态为 done 且 `needsReview=false` 且前置（若存在且未移出）也有效完成。
 * · 显示状态：未有效完成的已完成项、以及前置未有效完成的未完成项，一律归入 `blocked` 桶。
 */
export function computeDisplay(tasks: readonly PlanDocTask[]): PlanDisplay {
  const byId = new Map(tasks.map((t) => [t.id, t]));
  const memo = new Map<string, boolean>();
  const visiting = new Set<string>();
  const calc = (task: PlanDocTask): boolean => {
    if (task.removed) return true;
    const cached = memo.get(task.id);
    if (cached !== undefined) return cached;
    if (visiting.has(task.id)) return false;
    visiting.add(task.id);
    let ok = task.status === 'done' && !task.needsReview;
    if (ok && task.dependsOn) {
      const dep = byId.get(task.dependsOn);
      if (dep && !dep.removed) ok = calc(dep);
    }
    visiting.delete(task.id);
    memo.set(task.id, ok);
    return ok;
  };
  for (const task of tasks) calc(task);

  const displayStatus = (task: PlanDocTask): PlanTaskStatus => {
    if (task.removed) return task.status;
    if (task.status === 'done') return memo.get(task.id) ? 'done' : 'blocked';
    if (task.status === 'blocked') return 'blocked';
    if (task.dependsOn) {
      const dep = byId.get(task.dependsOn);
      if (dep && !dep.removed && !memo.get(dep.id)) return 'blocked';
    }
    return task.status;
  };
  return { effectiveDone: memo, displayStatus };
}

function toTaskDto(task: PlanDocTask, displayStatus: PlanTaskStatus): EventPlanTaskDto {
  return {
    id: task.id,
    number: task.number,
    groupId: task.groupId,
    order: task.order,
    title: task.title,
    status: task.status,
    displayStatus,
    needsReview: task.needsReview,
    assignee: task.assignee,
    dependsOn: task.dependsOn,
    blocker: task.blocker,
    nextStep: task.nextStep,
    evidence: [...task.evidence],
    removed: task.removed,
    removedReason: task.removedReason,
    updatedAt: task.updatedAt,
  };
}

/** 组装对外的计划视图（排序：分组按 order；任务按 分组顺序 → 组内 order → 编号） */
export function toPlanView(doc: EventPlanDoc): EventPlanViewDto {
  const { displayStatus } = computeDisplay(doc.tasks);
  const groups = [...doc.groups].sort((a, b) => a.order - b.order);
  const groupRank = new Map(groups.map((g, index) => [g.id, index]));
  const views = doc.tasks.map((task) => toTaskDto(task, displayStatus(task)));
  const byGroupThenOrder = (a: EventPlanTaskDto, b: EventPlanTaskDto): number =>
    (groupRank.get(a.groupId) ?? groups.length) - (groupRank.get(b.groupId) ?? groups.length)
    || a.order - b.order
    || a.number - b.number;
  const active = views.filter((task) => !task.removed).sort(byGroupThenOrder);
  const removed = views.filter((task) => task.removed).sort((a, b) => a.number - b.number);
  const counts: EventPlanCountsDto = { done: 0, doing: 0, blocked: 0, todo: 0 };
  for (const task of active) {
    const bucket = task.displayStatus as PlanTaskStatus;
    counts[bucket] += 1;
  }
  return {
    eventId: doc.eventId,
    planRevision: doc.planRevision,
    updatedAt: doc.updatedAt,
    groups,
    tasks: active,
    removedTasks: removed,
    counts,
    activeTaskCount: active.length,
    removedCount: removed.length,
  };
}

/** 变更摘要：逐字段对比（分组 / 前置按名称与编号展示） */
function diffTaskSummary(
  before: PlanDocTask,
  after: PlanDocTask,
  groups: readonly PlanDocGroup[],
  tasks: readonly PlanDocTask[],
): string[] {
  const out: string[] = [];
  const groupName = (id: string): string => groups.find((g) => g.id === id)?.name ?? '未分组';
  const depCode = (id: string | null): string => {
    if (!id) return '无';
    const dep = tasks.find((t) => t.id === id);
    return dep ? taskCode(dep.number) : '无';
  };
  if (before.status !== after.status) out.push(`状态 ${PLAN_STATUS_LABEL[before.status]} → ${PLAN_STATUS_LABEL[after.status]}`);
  if (before.assignee !== after.assignee) out.push(`执行人 ${before.assignee ?? '未分派'} → ${after.assignee ?? '未分派'}`);
  if (before.groupId !== after.groupId) out.push(`分组 ${groupName(before.groupId)} → ${groupName(after.groupId)}`);
  if (before.dependsOn !== after.dependsOn) out.push(`前置 ${depCode(before.dependsOn)} → ${depCode(after.dependsOn)}`);
  if (before.title !== after.title) out.push(`名称 ${before.title} → ${after.title}`);
  if (before.evidence.join('\n') !== after.evidence.join('\n')) out.push('依据已更新');
  if (before.blocker !== after.blocker) out.push('阻塞原因已更新');
  if (before.nextStep !== after.nextStep) out.push('说明已更新');
  return out;
}

function renumberGroups(groups: PlanDocGroup[]): void {
  groups.sort((a, b) => a.order - b.order);
  groups.forEach((group, index) => { group.order = index + 1; });
}

function nextTaskOrder(tasks: readonly PlanDocTask[], groupId: string): number {
  return tasks
    .filter((t) => !t.removed && t.groupId === groupId)
    .reduce((max, t) => Math.max(max, t.order), 0) + 1;
}

function ensureGroupNameFree(groups: readonly PlanDocGroup[], name: string, selfId: string | null): void {
  if (groups.some((g) => g.name === name && g.id !== selfId)) invalidPlan(`分组名「${name}」已存在`);
}

/**
 * 原子应用一批 ops（全过才生效；任一失败抛 `EVENT_PLAN_INVALID`，调用方不会写盘）。
 *
 * 支持临时引用：`createGroup` / `addTask` 可带 `ref`，同批后续 op 的 `groupId` / `taskId` /
 * `dependsOn` 可直接写这个 ref，解析结果在 `created` 里返回映射（方案 §4.1）。
 */
export function applyPlanOps(
  doc: EventPlanDoc,
  opsRaw: unknown,
  actor: EventPlanActorDto,
  opts: { now: number; reason?: string },
): ApplyPlanResult {
  if (!Array.isArray(opsRaw) || opsRaw.length === 0) invalidPlan('ops 必填且至少 1 条');
  if (opsRaw.length > PLAN_LIMITS.opsPerCall) invalidPlan(`单次最多提交 ${PLAN_LIMITS.opsPerCall} 条操作，实际 ${opsRaw.length} 条`);

  const next = cloneDoc(doc);
  const revision = next.planRevision + 1;
  const batchChanges: EventPlanChangeDto[] = [];
  const changed = new Set<string>();
  const created: ApplyPlanResult['created'] = { groups: [], tasks: [] };
  const refGroups = new Map<string, string>();
  const refTasks = new Map<string, string>();
  const batchReason = optionalText(opts.reason, '变更说明', PLAN_LIMITS.reason) ?? '';

  const pushChange = (input: {
    kind: string;
    summary: string;
    taskId?: string | null;
    groupId?: string | null;
    reason?: string;
  }): void => {
    batchChanges.push({
      revision,
      taskId: input.taskId ?? null,
      groupId: input.groupId ?? null,
      at: opts.now,
      actor: { ...actor },
      kind: input.kind,
      summary: input.summary,
      reason: input.reason ?? '',
    });
  };

  const resolveGroup = (raw: unknown): PlanDocGroup => {
    const key = typeof raw === 'string' ? raw.trim() : '';
    if (!key) invalidPlan('groupId 必填');
    const byRef = byRefOrId(refGroups, key, next.groups.map((g) => g.id));
    const group = next.groups.find((g) => g.id === byRef);
    if (!group) invalidPlan(`分组不存在：${key}`);
    return group;
  };

  const resolveTask = (raw: unknown): PlanDocTask => {
    const key = typeof raw === 'string' ? raw.trim() : '';
    if (!key) invalidPlan('taskId 必填');
    const byRef = byRefOrId(refTasks, key, next.tasks.map((t) => t.id));
    const task = next.tasks.find((t) => t.id === byRef);
    if (!task) invalidPlan(`任务不存在：${key}`);
    return task;
  };

  for (const rawOp of opsRaw) {
    if (!rawOp || typeof rawOp !== 'object' || Array.isArray(rawOp)) invalidPlan('ops 每项必须是对象');
    const op = rawOp as Record<string, unknown>;
    const name = typeof op.op === 'string' ? op.op : '';

    switch (name) {
      case 'createGroup': {
        if (next.groups.length >= PLAN_LIMITS.groups) invalidPlan(`分组数已达上限 ${PLAN_LIMITS.groups}`);
        const groupName = requireText(op.name, '分组名', PLAN_LIMITS.groupName);
        ensureGroupNameFree(next.groups, groupName, null);
        const ref = optionalRef(op.ref);
        if (ref && refGroups.has(ref)) invalidPlan(`临时引用重复：${ref}`);
        const id = `g_${next.nextGroupSeq}`;
        next.nextGroupSeq += 1;
        const order = next.groups.reduce((max, g) => Math.max(max, g.order), 0) + 1;
        next.groups.push({ id, name: groupName, order });
        if (ref) refGroups.set(ref, id);
        created.groups.push({ ref: ref ?? null, id });
        pushChange({ kind: 'group-create', summary: `新建分组「${groupName}」`, groupId: id, reason: batchReason });
        break;
      }
      case 'renameGroup': {
        const group = resolveGroup(op.groupId);
        const groupName = requireText(op.name, '分组名', PLAN_LIMITS.groupName);
        if (groupName === group.name) invalidPlan('分组名未变化');
        ensureGroupNameFree(next.groups, groupName, group.id);
        pushChange({ kind: 'group-rename', summary: `分组改名「${group.name}」→「${groupName}」`, groupId: group.id, reason: batchReason });
        group.name = groupName;
        break;
      }
      case 'moveGroup': {
        const group = resolveGroup(op.groupId);
        const direction = op.direction === 'up' || op.direction === 'down' ? op.direction : null;
        if (!direction) invalidPlan('direction 只能是 up / down');
        renumberGroups(next.groups);
        const index = next.groups.findIndex((g) => g.id === group.id);
        const target = direction === 'up' ? index - 1 : index + 1;
        if (target < 0 || target >= next.groups.length) invalidPlan('分组已在边界，无法继续移动');
        const other = next.groups[target];
        [next.groups[index], next.groups[target]] = [next.groups[target], next.groups[index]];
        renumberGroups(next.groups);
        pushChange({
          kind: 'group-move',
          summary: `分组「${group.name}」${direction === 'up' ? '上移' : '下移'}`,
          groupId: group.id,
          reason: batchReason,
        });
        break;
      }
      case 'deleteGroup': {
        const group = resolveGroup(op.groupId);
        const activeInside = next.tasks.filter((t) => !t.removed && t.groupId === group.id);
        if (activeInside.length > 0) {
          invalidPlan(`分组「${group.name}」内还有 ${activeInside.length} 个任务，请先把它们移到其他分组`, {
            tasks: activeInside.slice(0, 10).map((t) => ({ id: t.id, number: t.number, title: t.title })),
          });
        }
        for (const task of next.tasks) {
          if (task.removed && task.groupId === group.id) task.groupId = '';
        }
        next.groups = next.groups.filter((g) => g.id !== group.id);
        renumberGroups(next.groups);
        pushChange({ kind: 'group-delete', summary: `删除分组「${group.name}」`, groupId: group.id, reason: batchReason });
        break;
      }
      case 'addTask': {
        const activeCount = next.tasks.filter((t) => !t.removed).length;
        if (activeCount >= PLAN_LIMITS.tasks) invalidPlan(`任务数已达上限 ${PLAN_LIMITS.tasks}`);
        const group = resolveGroup(op.groupId);
        const title = requireText(op.title, '任务名称', PLAN_LIMITS.title);
        const status = parseStatus(op.status, 'todo');
        const blocker = optionalText(op.blocker, '阻塞原因', PLAN_LIMITS.note) ?? '';
        const nextStep = optionalText(op.nextStep, '说明', PLAN_LIMITS.note) ?? '';
        const evidence = normalizeEvidence(op.evidence);
        if (status === 'blocked' && !blocker) invalidPlan('阻塞状态必须填写阻塞原因');
        if (status === 'done' && evidence.length === 0) invalidPlan('已完成任务必须填写完成依据');
        let dependsOn: string | null = null;
        if (op.dependsOn !== undefined && op.dependsOn !== null && op.dependsOn !== '') {
          const dep = resolveTask(op.dependsOn);
          if (dep.removed) invalidPlan('前置任务已移出计划，请改选其他任务或留空');
          dependsOn = dep.id;
        }
        const ref = optionalRef(op.ref);
        if (ref && refTasks.has(ref)) invalidPlan(`临时引用重复：${ref}`);
        const number = next.nextNumber;
        next.nextNumber += 1;
        const id = `t_${number}`;
        const assignee = normalizeAssignee(op.assignee);
        next.tasks.push({
          id,
          number,
          groupId: group.id,
          order: nextTaskOrder(next.tasks, group.id),
          title,
          status,
          needsReview: false,
          assignee,
          dependsOn,
          blocker,
          nextStep,
          evidence,
          removed: false,
          removedReason: null,
          updatedAt: opts.now,
        });
        if (ref) refTasks.set(ref, id);
        created.tasks.push({ ref: ref ?? null, id, number, groupId: group.id });
        changed.add(id);
        pushChange({
          kind: 'task-create',
          taskId: id,
          groupId: group.id,
          summary: `新增任务 ${taskCode(number)} · ${PLAN_STATUS_LABEL[status]} · ${assignee ?? '未分派'}`,
          reason: batchReason,
        });
        break;
      }
      case 'updateTask': {
        const task = resolveTask(op.taskId);
        if (task.removed) invalidPlan('任务已移出计划，不能再修改');
        const patchRaw = op.patch;
        if (!patchRaw || typeof patchRaw !== 'object' || Array.isArray(patchRaw)) invalidPlan('patch 必填且为对象');
        const patch = patchRaw as Record<string, unknown>;
        for (const key of Object.keys(patch)) {
          if (!(PLAN_TASK_PATCH_FIELDS as readonly string[]).includes(key)) invalidPlan(`patch 含未知字段：${key}`);
        }
        // 单个 op 的原因优先；未给时沿用整批 reason（顶层理由同样可用于重开 / 解除阻塞校验）
        const reason = optionalText(op.reason, '变更原因', PLAN_LIMITS.reason) ?? batchReason;
        const before: PlanDocTask = { ...task, evidence: [...task.evidence] };
        const after: PlanDocTask = { ...task, evidence: [...task.evidence] };

        if ('title' in patch) after.title = requireText(patch.title, '任务名称', PLAN_LIMITS.title);
        if ('groupId' in patch) {
          const group = resolveGroup(patch.groupId);
          if (group.id !== task.groupId) {
            after.groupId = group.id;
            after.order = nextTaskOrder(next.tasks, group.id);
          }
        }
        if ('assignee' in patch) after.assignee = normalizeAssignee(patch.assignee);
        if ('dependsOn' in patch) {
          const depRaw = patch.dependsOn;
          if (depRaw === null || depRaw === undefined || depRaw === '') {
            after.dependsOn = null;
          } else {
            const dep = resolveTask(depRaw);
            if (dep.id === task.id) invalidPlan('不能把自己设为前置任务');
            if (dep.removed) invalidPlan('前置任务已移出计划，请改选其他任务或留空');
            if (wouldCycle(next.tasks, task.id, dep.id)) invalidPlan('前置依赖不能形成循环');
            after.dependsOn = dep.id;
          }
        }
        if ('status' in patch) after.status = parseStatus(patch.status, task.status);
        if ('blocker' in patch) after.blocker = optionalText(patch.blocker, '阻塞原因', PLAN_LIMITS.note) ?? '';
        if ('nextStep' in patch) after.nextStep = optionalText(patch.nextStep, '说明', PLAN_LIMITS.note) ?? '';
        if ('evidence' in patch) after.evidence = normalizeEvidence(patch.evidence);

        if (after.status === 'blocked' && !after.blocker.trim()) invalidPlan('阻塞状态必须填写阻塞原因');
        if (after.status === 'done' && after.evidence.length === 0) invalidPlan('已完成任务必须填写完成依据');

        const reopened = before.status === 'done' && after.status !== 'done';
        const unblocked = before.status === 'blocked' && after.status !== 'blocked';
        const depChanged = before.dependsOn !== after.dependsOn;
        if (reopened && !reason) invalidPlan('重开已完成任务必须填写变更原因');
        if (unblocked && !reason) invalidPlan('解除阻塞必须填写说明');

        const summary = diffTaskSummary(before, after, next.groups, next.tasks);
        if (summary.length === 0 && !reason) invalidPlan('尚未修改任务');

        /*
         * needsReview 生命周期（方案 §4.2「防止自动恢复为完成」）：
         *   · 离开已完成 → 清标记（复核只对已完成项有意义，否则进行中仍挂「待复核」且 confirmReview 拒收）；
         *   · 首次完成 / 对待复核项显式重设 done（重新执行通过）→ 清标记；
         *   · 仍已完成但改了前置 → 标待复核。
         */
        if (after.status !== 'done') {
          after.needsReview = false;
        } else if (before.status !== 'done' || (before.needsReview && 'status' in patch)) {
          after.needsReview = false;
        } else if (depChanged) {
          after.needsReview = true;
        }
        after.updatedAt = opts.now;
        next.tasks = next.tasks.map((t) => (t.id === after.id ? after : t));
        changed.add(after.id);
        pushChange({
          kind: 'task-update',
          taskId: after.id,
          groupId: after.groupId,
          summary: summary.length > 0 ? summary.join(' · ') : '更新任务',
          reason,
        });

        if (reopened || depChanged) {
          const marked = propagateReview(next.tasks, after.id, opts.now);
          for (const item of marked) {
            changed.add(item.id);
            pushChange({
              kind: 'task-review-required',
              taskId: item.id,
              groupId: item.groupId,
              summary: `前置 ${taskCode(after.number)} 变更，需复核原成果`,
              reason: '',
            });
          }
        }
        break;
      }
      case 'moveTask': {
        const task = resolveTask(op.taskId);
        if (task.removed) invalidPlan('任务已移出计划，不能移动');
        const direction = op.direction === 'up' || op.direction === 'down' ? op.direction : null;
        if (!direction) invalidPlan('direction 只能是 up / down');
        const siblings = next.tasks
          .filter((t) => !t.removed && t.groupId === task.groupId)
          .sort((a, b) => a.order - b.order || a.number - b.number);
        siblings.forEach((item, index) => { item.order = index + 1; });
        const index = siblings.findIndex((t) => t.id === task.id);
        const target = direction === 'up' ? index - 1 : index + 1;
        if (target < 0 || target >= siblings.length) invalidPlan('任务已在组内边界，无法继续移动');
        [siblings[index].order, siblings[target].order] = [siblings[target].order, siblings[index].order];
        pushChange({
          kind: 'task-move',
          summary: `任务 ${taskCode(task.number)} ${direction === 'up' ? '上移' : '下移'}`,
          taskId: task.id,
          groupId: task.groupId,
          reason: batchReason,
        });
        changed.add(task.id);
        break;
      }
      case 'removeTask': {
        const task = resolveTask(op.taskId);
        if (task.removed) invalidPlan('任务已移出计划');
        const reason = requireText(op.reason, '移出原因', PLAN_LIMITS.reason);
        const dependents = next.tasks.filter((t) => !t.removed && t.dependsOn === task.id);
        if (dependents.length > 0) {
          invalidPlan(`还有 ${dependents.length} 个任务以 ${taskCode(task.number)} 为前置，请先替换或解除这些依赖`, {
            tasks: dependents.slice(0, 10).map((t) => ({ id: t.id, number: t.number, title: t.title })),
          });
        }
        task.removed = true;
        task.removedReason = reason;
        task.updatedAt = opts.now;
        task.needsReview = false;
        changed.add(task.id);
        pushChange({
          kind: 'task-remove',
          taskId: task.id,
          groupId: task.groupId,
          summary: `移出任务 ${taskCode(task.number)} · ${reason}`,
          reason,
        });
        break;
      }
      case 'confirmReview': {
        const task = resolveTask(op.taskId);
        if (task.removed) invalidPlan('任务已移出计划');
        if (task.status !== 'done' || !task.needsReview) invalidPlan('该任务不在待复核状态');
        task.needsReview = false;
        task.updatedAt = opts.now;
        changed.add(task.id);
        pushChange({
          kind: 'task-review-confirm',
          taskId: task.id,
          groupId: task.groupId,
          summary: '确认复核：原成果仍适用',
          reason: batchReason,
        });
        break;
      }
      default:
        invalidPlan(`未知操作：${name || '(空)'}`);
    }
  }

  next.planRevision = revision;
  next.updatedAt = opts.now;
  next.changes = [...batchChanges.reverse(), ...next.changes].slice(0, PLAN_LIMITS.changes);
  return { doc: next, created, changedTaskIds: [...changed] };
}

function byRefOrId(refs: Map<string, string>, key: string, ids: readonly string[]): string {
  if (ids.includes(key)) return key;
  return refs.get(key) ?? key;
}
