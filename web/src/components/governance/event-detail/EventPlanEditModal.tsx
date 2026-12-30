/**
 * 新建 / 编辑任务弹窗。
 *
 * 弹窗壳沿用同页已有的 `gov-modal` 系列（范例 `SinkPromptModal`），不另造一套。
 * 表单 → ops 的转换走 `eventPlanModel.buildSaveOps`（纯函数，可单测）：本地先校验一遍，
 * 服务端仍会再校验（同一套规则）。保存期间禁用提交防重复；失败把服务端文案显示在底栏。
 */
import { useEffect, useRef, useState } from 'react';
import type { EventPlanTaskDto, EventPlanViewDto } from '@/api/governanceContract';
import {
  PLAN_NOTE_LABEL,
  PLAN_STATUSES,
  PLAN_STATUS_LABEL,
  assigneeOptions,
  dependencyCandidates,
  formFromTask,
  taskCode,
  type PlanTaskStatus,
  type TaskFormState,
} from '@/lib/eventPlanModel';

export interface EventPlanEditModalProps {
  plan: EventPlanViewDto | null;
  /** null = 新建 */
  task: EventPlanTaskDto | null;
  /** 预置目标状态（详情里的快捷动作） */
  presetStatus?: PlanTaskStatus;
  /** 只聚焦执行人（详情里的「变更执行人」） */
  assignOnly?: boolean;
  onSubmit: (form: TaskFormState) => Promise<{ ok: boolean; error?: string }>;
  onCancel: () => void;
}

const TITLE_MAX = 120;
const GROUP_MAX = 40;
const OWNER_MAX = 40;
const NOTE_MAX = 2000;
const REASON_MAX = 500;

export function EventPlanEditModal({
  plan, task, presetStatus, assignOnly, onSubmit, onCancel,
}: EventPlanEditModalProps): JSX.Element {
  const [form, setForm] = useState<TaskFormState>(() => {
    const base = formFromTask(task, plan);
    return presetStatus ? { ...base, status: presetStatus } : base;
  });
  const [error, setError] = useState('');
  const [pending, setPending] = useState(false);
  const ownerRef = useRef<HTMLInputElement | null>(null);

  // 危险 / 确认类动作的默认出口必须安全：Esc = 取消（沿用 SinkPromptModal 同款）
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      // 保存中不响应 Esc：请求已发出，关掉弹窗只会丢失草稿与错误提示
      if (e.key === 'Escape' && !pending) onCancel();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [onCancel, pending]);

  useEffect(() => {
    if (assignOnly) ownerRef.current?.select();
  }, [assignOnly]);

  const groups = plan?.groups.map((group) => group.name) ?? [];
  const people = assigneeOptions(plan?.tasks ?? []);
  const candidates = dependencyCandidates(plan, task?.id ?? null);
  const isEdit = task !== null;

  const submit = async (): Promise<void> => {
    if (pending) return;
    setPending(true);
    try {
      const out = await onSubmit(form);
      if (!out.ok) setError(out.error ?? '保存失败');
    } finally {
      setPending(false);
    }
  };

  return (
    <div
      className="gov-modal-mask"
      onClick={(e) => { if (e.target === e.currentTarget && !pending) onCancel(); }}
    >
      <div className="gov-modal gov-modal--wide" role="dialog" aria-label={isEdit ? `编辑任务 · ${taskCode(task.number)}` : '新建任务'}>
        <div className="gov-modal__head">{isEdit ? `编辑任务 · ${taskCode(task.number)}` : '新建任务'}</div>
        <div className="gov-modal__body">
          <label className="gov-field">
            <span>任务名称</span>
            <input
              className="gov-input"
              value={form.title}
              maxLength={TITLE_MAX}
              placeholder="描述要交付的结果"
              autoFocus={!assignOnly}
              onChange={(e) => setForm({ ...form, title: e.target.value })}
            />
          </label>
          <div className="ep-form-row">
            <label className="gov-field">
              <span>所属分组</span>
              <input
                className="gov-input"
                list="ep-groups"
                value={form.groupName}
                maxLength={GROUP_MAX}
                placeholder="输入新组名即新建分组"
                onChange={(e) => setForm({ ...form, groupName: e.target.value })}
              />
            </label>
            <label className="gov-field">
              <span>执行人</span>
              <input
                ref={ownerRef}
                className="gov-input"
                list="ep-people"
                value={form.assignee}
                maxLength={OWNER_MAX}
                placeholder="未分派"
                onChange={(e) => setForm({ ...form, assignee: e.target.value })}
              />
            </label>
          </div>
          <datalist id="ep-groups">
            {groups.map((name) => <option key={name} value={name} />)}
          </datalist>
          <datalist id="ep-people">
            {people.map((name) => <option key={name} value={name} />)}
          </datalist>

          <label className="gov-field">
            <span>任务状态</span>
            <select
              className="gov-select"
              value={form.status}
              onChange={(e) => setForm({ ...form, status: e.target.value as PlanTaskStatus })}
            >
              {PLAN_STATUSES.map((status) => (
                <option key={status} value={status}>{PLAN_STATUS_LABEL[status]}</option>
              ))}
            </select>
          </label>

          <label className="gov-field">
            <span>前置任务</span>
            <select
              className="gov-select"
              value={form.dependsOn}
              onChange={(e) => setForm({ ...form, dependsOn: e.target.value })}
            >
              <option value="">无前置任务</option>
              {candidates.map((candidate) => (
                <option key={candidate.id} value={candidate.id}>
                  {taskCode(candidate.number)} · {candidate.title}（{PLAN_STATUS_LABEL[candidate.status as PlanTaskStatus]}）
                </option>
              ))}
            </select>
          </label>

          {form.status === 'blocked' ? (
            <label className="gov-field">
              <span>阻塞原因 *</span>
              <textarea
                className="gov-textarea"
                value={form.blocker}
                maxLength={NOTE_MAX}
                placeholder="卡在哪里、解除条件是什么"
                onChange={(e) => setForm({ ...form, blocker: e.target.value })}
              />
            </label>
          ) : null}

          <label className="gov-field">
            <span>{form.status === 'blocked' ? '下一步' : PLAN_NOTE_LABEL[form.status]}</span>
            <textarea
              className="gov-textarea"
              value={form.nextStep}
              maxLength={NOTE_MAX}
              placeholder="记录当前情况及接手者需要做的事"
              onChange={(e) => setForm({ ...form, nextStep: e.target.value })}
            />
          </label>

          <label className="gov-field">
            <span>完成依据与相关资料{form.status === 'done' ? ' *' : ''}</span>
            <textarea
              className="gov-textarea"
              value={form.evidence}
              maxLength={NOTE_MAX}
              placeholder="填写文档名称、提交号或验收结论（多条用换行分隔）"
              onChange={(e) => setForm({ ...form, evidence: e.target.value })}
            />
          </label>

          {isEdit ? (
            <label className="gov-field">
              <span>变更备注 <small className="ep-muted">· 重开已完成 / 解除阻塞时必填</small></span>
              <input
                className="gov-input"
                value={form.reason}
                maxLength={REASON_MAX}
                placeholder="本次调整的原因、交接事项"
                onChange={(e) => setForm({ ...form, reason: e.target.value })}
              />
            </label>
          ) : null}
        </div>
        <div className="gov-modal__foot">
          <span className="ep-error" role="alert">{error}</span>
          <button type="button" className="gov-btn gov-btn--sm" disabled={pending} onClick={onCancel}>取消</button>
          <button type="button" className="gov-btn gov-btn--sm gov-btn--primary" disabled={pending} onClick={() => void submit()}>
            {pending ? '保存中…' : '保存任务'}
          </button>
        </div>
      </div>
    </div>
  );
}
