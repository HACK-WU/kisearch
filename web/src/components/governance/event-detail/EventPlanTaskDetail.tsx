/**
 * 任务详情（宽屏右侧栏 / 窄屏抽屉共用同一份正文）。
 *
 * 展示组件：不取数、不调请求，只收 props（数据与动作为 `EventPlanCard`）。
 * 状态展示口径：主徽标 = 记录状态 `status`；若 `displayStatus !== status`（待复核 / 等待前置）
 * 另给提示行；统计与筛选走 `displayStatus`（服务端已算好）。
 */
import { useState } from 'react';
import type { EventPlanChangeDto, EventPlanTaskDto, EventPlanViewDto } from '@/api/governanceContract';
import {
  PLAN_NOTE_LABEL,
  PLAN_STATUS_LABEL,
  assigneeLabel,
  changeLog,
  depHint,
  formatPlanTime,
  getTask,
  groupNameOf,
  taskCode,
  type PlanTaskStatus,
} from '@/lib/eventPlanModel';
import { PlanIcon } from './eventPlanIcons';

export interface EventPlanTaskDetailProps {
  plan: EventPlanViewDto;
  task: EventPlanTaskDto;
  readOnly: boolean;
  changes: EventPlanChangeDto[];
  onEdit: () => void;
  /** 快捷动作：打开编辑弹窗并预置目标状态（仍需保存，可补依据 / 原因） */
  onQuickStatus: (target: PlanTaskStatus) => void;
  onAssign: () => void;
  /** 待复核任务：确认原成果仍适用（清 needsReview） */
  onConfirmReview: () => void;
  /** 移出计划（软移除，保留历史）；reason 必填 */
  onRemove: (reason: string) => void;
  onJump: (taskId: string) => void;
}

/** 快捷主动作：按当前记录状态给一个最可能的下一步 */
const QUICK_ACTION: Record<PlanTaskStatus, { label: string; target: PlanTaskStatus }> = {
  done: { label: '重新打开', target: 'doing' },
  doing: { label: '标记完成', target: 'done' },
  blocked: { label: '解除阻塞', target: 'doing' },
  todo: { label: '开始任务', target: 'doing' },
};

export function EventPlanTaskDetail({
  plan, task, readOnly, changes, onEdit, onQuickStatus, onAssign, onConfirmReview, onRemove, onJump,
}: EventPlanTaskDetailProps): JSX.Element {
  const [removeOpen, setRemoveOpen] = useState(false);
  const [removeReason, setRemoveReason] = useState('');
  const [removeError, setRemoveError] = useState('');

  const dep = getTask(plan, task.dependsOn);
  const next = plan.tasks.filter((item) => item.dependsOn === task.id);
  const hint = depHint(plan, task);
  const quick = QUICK_ACTION[task.status as PlanTaskStatus];
  const note = task.status === 'blocked' ? [task.blocker, task.nextStep].filter(Boolean).join(' / ') : task.nextStep;
  const log = changeLog(changes, task.id);

  const renderLink = (target: EventPlanTaskDto): JSX.Element => (
    <button type="button" className="ep-link" key={target.id} onClick={() => onJump(target.id)}>
      <PlanIcon name="link" className="ki-icon ki-icon--sm" />
      {taskCode(target.number)} · {target.title}
      <PlanIcon name="chevron-right" className="ki-icon ki-icon--sm" />
    </button>
  );

  return (
    <div className="ep-detail">
      <div className="ep-detail__top">
        <small className="ep-muted">{taskCode(task.number)}　/　{groupNameOf(plan, task.groupId)}</small>
        {readOnly ? null : (
          <button type="button" className="gov-btn gov-btn--sm gov-btn--ghost ep-push" onClick={onEdit}>
            <PlanIcon name="edit" className="ki-icon ki-icon--sm" />
            编辑
          </button>
        )}
      </div>
      <h3 className="ep-detail__title">{task.title}</h3>

      <div className="ep-info">
        <span className="ep-info__label">当前状态</span>
        <span className={`ep-badge ep-badge--${task.status}`}>
          <i className="ep-dot" aria-hidden="true" />
          {PLAN_STATUS_LABEL[task.status as PlanTaskStatus]}
        </span>
        {task.needsReview ? <span className="ep-tag ep-tag--warn">待复核</span> : null}
      </div>
      <div className="ep-info">
        <span className="ep-info__label">执行人</span>
        <span className="ep-owner">
          <i className="ep-avatar" aria-hidden="true">{assigneeLabel(task).slice(0, 1)}</i>
          {assigneeLabel(task)}
        </span>
      </div>

      <div className={`ep-block${task.displayStatus === 'blocked' ? ' ep-block--warn' : ''}`}>
        <b>{PLAN_NOTE_LABEL[task.status as PlanTaskStatus]}</b>
        <p>{note || '暂无说明'}</p>
        {hint ? (
          <p className="ep-block__alert">
            <b>
              {hint.kind === 'review'
                ? '前置任务尚未有效完成，待复核原成果。'
                : '前置任务尚未完成，暂不生效。'}
            </b>
          </p>
        ) : null}
      </div>

      {dep ? (
        <>
          <h4 className="ep-detail__h">前置任务</h4>
          <div className="ep-row-wrap">
            {renderLink(dep)}
            <span className={`ep-badge ep-badge--${dep.status}`}>
              <i className="ep-dot" aria-hidden="true" />
              {PLAN_STATUS_LABEL[dep.status as PlanTaskStatus]}
            </span>
          </div>
        </>
      ) : null}

      {next.length ? (
        <>
          <h4 className="ep-detail__h">后续任务</h4>
          <div className="ep-row-wrap">{next.map(renderLink)}</div>
        </>
      ) : null}

      <h4 className="ep-detail__h">完成依据与相关资料</h4>
      <div className="ep-proof">
        <PlanIcon name="file" className="ki-icon ki-icon--sm" />
        {task.evidence.length ? task.evidence.join('　/　') : '暂无记录'}
      </div>

      {readOnly ? null : (
        <div className="ep-row-wrap ep-detail__actions">
          {task.needsReview ? (
            <button type="button" className="gov-btn gov-btn--sm gov-btn--primary" onClick={onConfirmReview}>
              确认复核
            </button>
          ) : null}
          <button
            type="button"
            className={`gov-btn gov-btn--sm${task.needsReview ? '' : ' gov-btn--primary'}`}
            onClick={() => onQuickStatus(quick.target)}
          >
            {quick.label}
          </button>
          <button type="button" className="gov-btn gov-btn--sm" onClick={onAssign}>变更执行人</button>
          {removeOpen ? null : (
            <button
              type="button"
              className="gov-btn gov-btn--sm gov-btn--danger-ghost"
              onClick={() => { setRemoveOpen(true); setRemoveError(''); }}
            >
              移出计划
            </button>
          )}
        </div>
      )}

      {removeOpen && !readOnly ? (
        <div className="ep-remove">
          <label className="gov-field">
            <span>移出原因 *</span>
            <textarea
              className="gov-textarea"
              value={removeReason}
              maxLength={500}
              placeholder="为什么移出计划（会记入变更记录，任务保留在历史里）"
              onChange={(e) => setRemoveReason(e.target.value)}
            />
          </label>
          {removeError ? <p className="ep-error" role="alert">{removeError}</p> : null}
          <div className="ep-row-wrap">
            <button
              type="button"
              className="gov-btn gov-btn--sm gov-btn--danger"
              onClick={() => {
                if (!removeReason.trim()) {
                  setRemoveError('请填写移出原因');
                  return;
                }
                onRemove(removeReason.trim());
                setRemoveOpen(false);
                setRemoveReason('');
              }}
            >
              确认移出
            </button>
            <button type="button" className="gov-btn gov-btn--sm" onClick={() => { setRemoveOpen(false); setRemoveReason(''); setRemoveError(''); }}>
              取消
            </button>
          </div>
        </div>
      ) : null}

      <h4 className="ep-detail__h">变更记录　<small className="ep-muted">{log.length} 条</small></h4>
      <div className="ep-timeline">
        {log.length === 0 ? <p className="ep-muted">暂无变更记录</p> : log.map((change) => (
          <div className="ep-line" key={`${change.revision}:${change.taskId ?? ''}:${change.at}:${change.kind}`}>
            <time className="ep-muted">{formatPlanTime(change.at)} · {change.actor.label}</time>
            <p>{[change.summary, change.reason].filter(Boolean).join(' · ')}</p>
          </div>
        ))}
      </div>
    </div>
  );
}
