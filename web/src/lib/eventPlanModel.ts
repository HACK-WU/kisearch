/**
 * eventPlanModel.ts —— 事件任务计划的前端纯模型（事件 #26 / REQ-20261229-001）
 *
 * 数据形状直接取契约 `governanceContract.ts` 的 `EventPlanViewDto`（后端已算好 `displayStatus`
 * 与 `counts`，前端不再自行重算有效完成口径）。本文件只放**不碰请求、不依赖 React** 的纯函数：
 * 筛选 / 分组 / 表单互转 / 本地校验与 ops 构造 / 依赖候选 / 交接摘要文本。
 *
 * 口径（与服务端 `plan-core.ts` 一致）：
 *   · 统计与状态筛选按 `displayStatus`（已完成但待复核 / 前置未完成的项归 `blocked` 桶）；
 *   · 行内徽标显示记录状态 `status`，当 `displayStatus !== status` 时给出等待 / 待复核提示；
 *   · 重开已完成、解除阻塞必须填写变更备注（客户端先拦一次，服务端同样校验）。
 */

import type {
  EventPlanChangeDto,
  EventPlanGroupDto,
  EventPlanTaskDto,
  EventPlanViewDto,
} from '@/api/governanceContract';

export type PlanTaskStatus = 'todo' | 'doing' | 'blocked' | 'done';

export const PLAN_STATUSES: readonly PlanTaskStatus[] = ['done', 'doing', 'blocked', 'todo'];

export const PLAN_STATUS_LABEL: Record<PlanTaskStatus, string> = {
  done: '已完成',
  doing: '进行中',
  blocked: '阻塞',
  todo: '待开始',
};

export const PLAN_NOTE_LABEL: Record<PlanTaskStatus, string> = {
  done: '完成说明',
  doing: '当前进展与下一步',
  blocked: '阻塞原因与下一步',
  todo: '待办说明',
};

export const UNASSIGNED_LABEL = '未分派';

export interface PlanFilter {
  /** 按 displayStatus 筛选（与统计桶同源） */
  status: PlanTaskStatus | 'all';
  /** '' = 全部；'未分派' = assignee 为空 */
  assignee: string;
  query: string;
}

export interface TaskFormState {
  id: string | null;
  title: string;
  groupName: string;
  assignee: string;
  status: PlanTaskStatus;
  /** '' = 无前置 */
  dependsOn: string;
  blocker: string;
  nextStep: string;
  /** 多行文本（每行一条依据） */
  evidence: string;
  reason: string;
}

export function taskCode(number: number): string {
  return `T${String(number).padStart(2, '0')}`;
}

export function getTask(view: EventPlanViewDto | null, id: string | null | undefined): EventPlanTaskDto | null {
  if (!view || !id) return null;
  return view.tasks.find((task) => task.id === id) ?? null;
}

export function groupNameOf(view: EventPlanViewDto | null, groupId: string): string {
  return view?.groups.find((group) => group.id === groupId)?.name ?? '未分组';
}

export function assigneeLabel(task: EventPlanTaskDto): string {
  return task.assignee ?? UNASSIGNED_LABEL;
}

export function depHint(
  view: EventPlanViewDto | null,
  task: EventPlanTaskDto,
): { kind: 'wait' | 'review'; text: string } | null {
  if (!view || task.displayStatus !== 'blocked' || task.status === 'blocked') return null;
  const dep = getTask(view, task.dependsOn);
  if (task.status === 'done') {
    const depPending = dep && dep.displayStatus !== 'done';
    return {
      kind: 'review',
      text: depPending ? `需复核 · 等待 ${taskCode(dep.number)} 完成` : '需复核 · 待确认原成果',
    };
  }
  return { kind: 'wait', text: dep ? `等待 ${taskCode(dep.number)} 完成` : '等待前置完成' };
}

export function filterTasks(view: EventPlanViewDto, filter: PlanFilter): EventPlanTaskDto[] {
  const query = filter.query.trim().toLowerCase();
  return view.tasks.filter((task) => {
    if (filter.status !== 'all' && task.displayStatus !== filter.status) return false;
    if (filter.assignee && assigneeLabel(task) !== filter.assignee) return false;
    if (query && !`${task.title} ${taskCode(task.number)}`.toLowerCase().includes(query)) return false;
    return true;
  });
}

/**
 * 分组视图：服务端已按 groups.order 与组内 order 排好序，这里只做过滤与归组。
 * `includeEmpty=true`（无筛选时）保留空分组 —— 否则空组在界面上不可见，无法改名 / 移动 / 删除。
 */
export function groupedTasks(
  view: EventPlanViewDto,
  tasks: readonly EventPlanTaskDto[],
  opts: { includeEmpty?: boolean } = {},
): Array<{ group: EventPlanGroupDto; tasks: EventPlanTaskDto[] }> {
  const byGroup = new Map<string, EventPlanTaskDto[]>();
  for (const task of tasks) {
    const list = byGroup.get(task.groupId);
    if (list) list.push(task);
    else byGroup.set(task.groupId, [task]);
  }
  return view.groups
    .filter((group) => opts.includeEmpty || (byGroup.get(group.id)?.length ?? 0) > 0)
    .map((group) => ({ group, tasks: byGroup.get(group.id) ?? [] }));
}

export function assigneeOptions(tasks: readonly EventPlanTaskDto[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const task of tasks) {
    const label = assigneeLabel(task);
    if (!seen.has(label)) {
      seen.add(label);
      out.push(label);
    }
  }
  return out;
}

function wouldCycle(view: EventPlanViewDto, taskId: string, depId: string): boolean {
  let cursor: string | null = depId;
  const seen = new Set<string>();
  while (cursor) {
    if (cursor === taskId) return true;
    if (seen.has(cursor)) return true;
    seen.add(cursor);
    cursor = getTask(view, cursor)?.dependsOn ?? null;
  }
  return false;
}

/** 候选前置任务：排除自己与会造成循环依赖的任务 */
export function dependencyCandidates(view: EventPlanViewDto | null, taskId: string | null): EventPlanTaskDto[] {
  if (!view) return [];
  return view.tasks.filter((candidate) => {
    if (candidate.id === taskId) return false;
    if (!taskId) return true;
    return !wouldCycle(view, taskId, candidate.id);
  });
}

export function formFromTask(task: EventPlanTaskDto | null, view: EventPlanViewDto | null): TaskFormState {
  if (!task) {
    return {
      id: null,
      title: '',
      groupName: view?.groups[0]?.name ?? '',
      assignee: '',
      status: 'todo',
      dependsOn: '',
      blocker: '',
      nextStep: '',
      evidence: '',
      reason: '',
    };
  }
  return {
    id: task.id,
    title: task.title,
    groupName: groupNameOf(view, task.groupId),
    assignee: task.assignee ?? '',
    status: task.status as PlanTaskStatus,
    dependsOn: task.dependsOn ?? '',
    blocker: task.blocker,
    nextStep: task.nextStep,
    evidence: task.evidence.join('\n'),
    reason: '',
  };
}

/**
 * 把表单态转成一批 ops（createGroup / addTask / updateTask）。
 *
 * 返回 `{ ops, reason }`；本地校验不过返回 `{ error }`（与后端 `plan-core` 同文案，
 * 避免往返一次才看到错）。新分组名用同批 `createGroup` + 临时引用 `g_new` 解析。
 */
export function buildSaveOps(
  view: EventPlanViewDto | null,
  form: TaskFormState,
): { ops: unknown[]; reason?: string } | { error: string } {
  const title = form.title.trim();
  const groupNameInput = form.groupName.trim();
  if (!title || !groupNameInput) return { error: '请填写名称和分组' };
  const evidence = form.evidence.split('\n').map((line) => line.trim()).filter((line) => line.length > 0);
  if (form.status === 'blocked' && !form.blocker.trim()) return { error: '阻塞状态必须填写阻塞原因' };
  if (form.status === 'done' && evidence.length === 0) return { error: '已完成任务必须填写完成依据' };

  const ops: unknown[] = [];
  const groups = view?.groups ?? [];
  const existingGroup = groups.find((group) => group.name === groupNameInput);
  let groupId = existingGroup?.id ?? '';
  if (!groupId) {
    ops.push({ op: 'createGroup', ref: 'g_new', name: groupNameInput });
    groupId = 'g_new';
  }
  const reason = form.reason.trim() || undefined;

  if (!form.id) {
    ops.push({
      op: 'addTask',
      groupId,
      title,
      assignee: form.assignee.trim() || null,
      dependsOn: form.dependsOn || null,
      status: form.status,
      blocker: form.blocker.trim(),
      nextStep: form.nextStep.trim(),
      evidence,
    });
    return { ops, reason };
  }

  const orig = getTask(view, form.id);
  if (!orig) return { error: '任务不存在或已被移出' };
  const patch: Record<string, unknown> = {};
  if (title !== orig.title) patch.title = title;
  if (groupId !== orig.groupId) patch.groupId = groupId;
  const assignee = form.assignee.trim() || null;
  if (assignee !== orig.assignee) patch.assignee = assignee;
  const dependsOn = form.dependsOn || null;
  if (dependsOn !== orig.dependsOn) patch.dependsOn = dependsOn;
  if (form.status !== orig.status) patch.status = form.status;
  if (form.blocker.trim() !== orig.blocker) patch.blocker = form.blocker.trim();
  if (form.nextStep.trim() !== orig.nextStep) patch.nextStep = form.nextStep.trim();
  if (evidence.join('\n') !== orig.evidence.join('\n')) patch.evidence = evidence;

  const reopened = orig.status === 'done' && form.status !== 'done';
  const unblocked = orig.status === 'blocked' && form.status !== 'blocked';
  if (reopened && !reason) return { error: '重开已完成任务必须填写变更备注' };
  if (unblocked && !reason) return { error: '解除阻塞必须填写变更备注' };
  if (Object.keys(patch).length === 0) return { error: '尚未修改任务' };

  ops.push({ op: 'updateTask', taskId: form.id, patch, ...(reason ? { reason } : {}) });
  return { ops, reason };
}

/** 交接摘要文本：覆盖全部任务（不受界面筛选影响），含移出项数量与原因 */
export function buildHandoffText(view: EventPlanViewDto, header: { title: string; stage: string }): string {
  const lines: string[] = [
    `${header.title} · ${header.stage}`,
    `已完成 ${view.counts.done} / ${view.activeTaskCount}`,
    '建议先处理阻塞，再接续进行中和无前置阻碍的待办。',
  ];
  const order: PlanTaskStatus[] = ['blocked', 'doing', 'todo', 'done'];
  for (const status of order) {
    lines.push('', `【${PLAN_STATUS_LABEL[status]}】`);
    const bucket = view.tasks.filter((task) => task.displayStatus === status);
    if (!bucket.length) {
      lines.push('无');
      continue;
    }
    for (const task of bucket) {
      const dep = getTask(view, task.dependsOn);
      const head = `${taskCode(task.number)} ${task.title} · ${assigneeLabel(task)}`;
      const flags: string[] = [];
      if (task.displayStatus !== task.status) {
        if (task.status === 'done') flags.push(dep && dep.displayStatus !== 'done' ? `需复核 · 等待 ${taskCode(dep.number)}` : '需复核');
        else if (dep) flags.push(`等待 ${taskCode(dep.number)} 完成`);
      }
      const depLine = dep ? `前置 ${taskCode(dep.number)} · ${PLAN_STATUS_LABEL[dep.status as PlanTaskStatus]}` : '';
      const note = task.status === 'blocked' ? [task.blocker, task.nextStep].filter(Boolean).join(' / ') : task.nextStep;
      const evidence = task.evidence.length ? `依据 / ${task.evidence.join(' / ')}` : '';
      lines.push([head, ...flags, depLine, note, evidence].filter(Boolean).join('\n'));
    }
  }
  if (view.removedTasks.length) {
    lines.push('', `已移出 ${view.removedTasks.length} 项（不计入分母）：`);
    for (const task of view.removedTasks) {
      lines.push(`${taskCode(task.number)} ${task.title} · 原因：${task.removedReason ?? '未说明'}`);
    }
  }
  return lines.join('\n');
}

export function formatPlanTime(ms: number): string {
  const date = new Date(ms);
  if (Number.isNaN(date.getTime())) return String(ms);
  return date.toLocaleString('zh-CN', { hour12: false });
}

/** 按任务过滤变更记录（时间序由服务端保证：新的在前） */
export function changeLog(changes: readonly EventPlanChangeDto[], taskId?: string): EventPlanChangeDto[] {
  return taskId ? changes.filter((change) => change.taskId === taskId) : [...changes];
}

/** 把 GovernanceApiError 的 code 映射成可读操作提示（未覆盖的返回原 message） */
export function planErrorText(err: { code?: string; message: string }): string {
  switch (err.code) {
    case 'EVENT_PLAN_REVISION_CONFLICT':
      return '任务计划已被其他操作更新，已刷新到最新版本，请核对后重新提交';
    case 'EVENT_CLOSED':
      return '事件已收口或已终止，不能再修改任务计划';
    case 'SCOPE_READONLY':
      return '当前知识库只读，无法修改任务计划';
    case 'VIEW_NOT_WRITABLE':
      return '视图是只读聚合，请切到事件所在的物理知识库后再修改';
    case 'SCOPE_OPERATION_BUSY':
      return '该知识库正有其它写入在进行，请稍后重试';
    case 'EVENT_PLAN_INVALID':
      return err.message;
    default:
      return err.message;
  }
}
