/**
 * 任务计划与进度卡（事件 #26 / REQ-20261229-001）
 *
 * 展示 + 交互层：不直接取数（数据与提交由 `EventPlanSection` 传入）。
 * 卡壳复用同页 `gov-dcard` 体系，按钮 / 输入 / 分段控件 / 弹窗全部复用 `gov-*`；
 * 计划特有的列表、进度条与详情排版在 `styles/event-plan.css`。
 *
 * 口径（与后端 `plan-core.ts` 同源）：
 *   · 统计与状态筛选按 `displayStatus`（待复核 / 等待前置归阻塞桶）；
 *   · 行内徽标显示记录状态 `status`，当 `displayStatus !== status` 时给出提示；
 *   · 待复核（`needsReview`）任务可在详情里「确认复核」或「重新打开」。
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import { DetailDrawer } from '@/components/DetailDrawer';
import type { EventPlanChangeDto, EventPlanTaskDto, EventPlanViewDto } from '@/api/governanceContract';
import {
  PLAN_STATUSES,
  PLAN_STATUS_LABEL,
  assigneeLabel,
  assigneeOptions,
  buildSaveOps,
  changeLog,
  depHint,
  filterTasks,
  formatPlanTime,
  getTask,
  groupedTasks,
  taskCode,
  type PlanTaskStatus,
  type TaskFormState,
} from '@/lib/eventPlanModel';
import { EventPlanEditModal } from './EventPlanEditModal';
import { EventPlanHandoffModal } from './EventPlanHandoffModal';
import { EventPlanTaskDetail } from './EventPlanTaskDetail';
import { PlanIcon } from './eventPlanIcons';
import type { PlanSaveOutcome } from './EventPlanSection';

export interface EventPlanCardProps {
  loading: boolean;
  loadError: string;
  /** null = 未创建计划 */
  plan: EventPlanViewDto | null;
  changes: EventPlanChangeDto[];
  historyTotal: number;
  historyHasMore: boolean;
  readOnly: boolean;
  eventLabel: { title: string; stage: string };
  onReload: () => void;
  onSave: (ops: unknown[], reason?: string, requestId?: string) => Promise<PlanSaveOutcome>;
  onLoadMoreHistory: () => Promise<void>;
}

const NARROW_QUERY = '(max-width: 1050px)';

export function EventPlanCard({
  loading, loadError, plan, changes, historyTotal, historyHasMore, readOnly, eventLabel, onReload, onSave, onLoadMoreHistory,
}: EventPlanCardProps): JSX.Element {
  const [tab, setTab] = useState<'list' | 'history'>('list');
  const [statusFilter, setStatusFilter] = useState<PlanTaskStatus | 'all'>('all');
  const [assignee, setAssignee] = useState('');
  const [query, setQuery] = useState('');
  const [folded, setFolded] = useState<Set<string>>(new Set());
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [narrow, setNarrow] = useState(() => (typeof window === 'undefined' ? false : window.matchMedia(NARROW_QUERY).matches));
  const [drawerTaskId, setDrawerTaskId] = useState<string | null>(null);
  const [edit, setEdit] = useState<{ task: EventPlanTaskDto | null; presetStatus?: PlanTaskStatus; assignOnly?: boolean } | null>(null);
  const [handoffOpen, setHandoffOpen] = useState(false);
  /** 分组行内编辑：待改名的分组 id 与草稿 */
  const [renaming, setRenaming] = useState<{ groupId: string; name: string } | null>(null);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    const mq = window.matchMedia(NARROW_QUERY);
    const onChange = (): void => setNarrow(mq.matches);
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, []);

  // 窄屏抽屉的 Esc（DetailDrawer 只做焦点陷阱，Esc 由使用方处理）
  // 上层弹窗（编辑 / 交接）打开时让路：否则一次 Esc 连抽屉一起关、弹窗草稿丢失
  useEffect(() => {
    if (!drawerTaskId) return undefined;
    const onKey = (e: KeyboardEvent): void => {
      if (e.key !== 'Escape') return;
      if (edit || handoffOpen) return;
      setDrawerTaskId(null);
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [drawerTaskId, edit, handoffOpen]);

  const counts = plan?.counts ?? { done: 0, doing: 0, blocked: 0, todo: 0 };
  const filterActive = statusFilter !== 'all' || assignee !== '' || query.trim() !== '';
  const shown = useMemo(
    () => (plan ? filterTasks(plan, { status: statusFilter, assignee, query }) : []),
    [plan, statusFilter, assignee, query],
  );
  // 无筛选时保留空分组（否则空组不可见 → 不能改名 / 移动 / 删除）
  const groups = useMemo(
    () => (plan ? groupedTasks(plan, shown, { includeEmpty: !filterActive }) : []),
    [plan, shown, filterActive],
  );
  const selected = getTask(plan, selectedId) ?? shown[0] ?? null;
  const drawerTask = getTask(plan, drawerTaskId);
  const people = assigneeOptions(plan?.tasks ?? []);
  const history = plan ? changeLog(changes) : changes;

  const resetFilters = (): void => {
    setStatusFilter('all');
    setAssignee('');
    setQuery('');
    setFolded(new Set());
  };

  const choose = (taskId: string, jump = false): void => {
    setSelectedId(taskId);
    if (jump) {
      setTab('list');
      resetFilters();
    }
    if (narrow) setDrawerTaskId(taskId);
  };

  /** 同一次提交（同 ops + reason）的重试复用同一个 requestId，命中服务端幂等回执；内容变了就换新的 */
  const attemptRef = useRef<{ key: string; requestId: string } | null>(null);

  const submitOps = async (ops: unknown[], reason?: string): Promise<{ ok: boolean; error?: string }> => {
    // 防并发：连点 / 重试一律沿用旧 baseRevision，第二次必撞冲突
    if (saving) return { ok: false, error: '正在保存，请稍候' };
    setSaving(true);
    try {
      const key = JSON.stringify({ ops, reason: reason ?? '' });
      if (!attemptRef.current || attemptRef.current.key !== key) {
        const requestId = typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
          ? crypto.randomUUID()
          : `req-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
        attemptRef.current = { key, requestId };
      }
      const out = await onSave(ops, reason, attemptRef.current.requestId);
      if (out.ok) attemptRef.current = null;
      return out.ok ? { ok: true } : { ok: false, error: out.message };
    } finally {
      setSaving(false);
    }
  };

  const submitForm = async (form: TaskFormState): Promise<{ ok: boolean; error?: string }> => {
    const built = buildSaveOps(plan, form);
    if ('error' in built) return { ok: false, error: built.error };
    const out = await submitOps(built.ops, built.reason);
    if (out.ok) {
      setEdit(null);
      setDrawerTaskId(null);
      setTab('list');
      resetFilters();
    }
    return out;
  };

  const runQuickOp = async (ops: unknown[], reason?: string): Promise<void> => {
    await submitOps(ops, reason);
  };

  const toggleAll = (): void => {
    setFolded((prev) => (prev.size ? new Set() : new Set(groups.map((item) => item.group.id))));
  };

  const renderDetail = (task: EventPlanTaskDto): JSX.Element | null => (!plan ? null : (
    <EventPlanTaskDetail
      key={task.id}
      plan={plan}
      task={task}
      readOnly={readOnly}
      changes={changes}
      onEdit={() => setEdit({ task })}
      onQuickStatus={(target) => setEdit({ task, presetStatus: target })}
      onAssign={() => setEdit({ task, assignOnly: true })}
      onConfirmReview={() => void runQuickOp([{ op: 'confirmReview', taskId: task.id }])}
      onRemove={(reason) => void runQuickOp([{ op: 'removeTask', taskId: task.id, reason }])}
      onJump={(taskId) => choose(taskId, true)}
    />
  ));

  return (
    <section className="gov-dcard ep-card">
      <div className="gov-dcard__head">
        <span className="gov-dcard__icon" aria-hidden="true"><PlanIcon name="list" className="ki-icon ki-icon--sm" /></span>
        <span className="gov-dcard__title">任务计划与进度</span>
        <span className="gov-dcard__hint">任务状态独立于事件阶段</span>
        <span className="gov-dcard__actions">
          <div className="gov-seg" role="group" aria-label="计划视图">
            <button type="button" aria-pressed={tab === 'list'} onClick={() => setTab('list')}>任务清单</button>
            <button type="button" aria-pressed={tab === 'history'} onClick={() => setTab('history')}>变更记录</button>
          </div>
          <button
            type="button"
            className="gov-btn gov-btn--sm"
            disabled={!plan || plan.activeTaskCount === 0}
            onClick={() => setHandoffOpen(true)}
          >
            <PlanIcon name="copy" className="ki-icon ki-icon--sm" />
            交接摘要
          </button>
          {readOnly ? (
            <span className="ep-tag">只读</span>
          ) : (
            <button type="button" className="gov-btn gov-btn--sm gov-btn--primary" onClick={() => setEdit({ task: null })}>
              <PlanIcon name="plus" className="ki-icon ki-icon--sm" />
              新建任务
            </button>
          )}
        </span>
      </div>

      <div className="gov-dcard__body">
        {loading ? (
          <div className="ep-empty"><b>正在加载任务计划…</b></div>
        ) : loadError ? (
          <div className="ep-empty">
            <b>任务计划读取失败</b>
            <span className="ep-error-inline">{loadError}</span>
            <button type="button" className="gov-btn gov-btn--sm" onClick={onReload}>重试</button>
          </div>
        ) : !plan ? (
          <div className="ep-empty">
            <b>尚未创建任务计划</b>
            <span>简单事件可直接流转。需要分工时，再添加任务。</span>
            {readOnly ? null : (
              <button type="button" className="gov-btn gov-btn--sm gov-btn--primary" onClick={() => setEdit({ task: null })}>
                新建首个任务
              </button>
            )}
          </div>
        ) : (
          <>
            <div className="ep-summary">
              <div className="ep-summary__count">
                <b className="ep-number">{counts.done}</b>
                <span className="ep-number__total">/ {plan.activeTaskCount}</span>
                <small className="ep-muted">任务完成</small>
              </div>
              <div className="ep-track" aria-hidden="true">
                {PLAN_STATUSES.map((status) => (counts[status] ? (
                  <div
                    key={status}
                    className={`ep-track__seg ep-track__seg--${status}`}
                    style={{ flex: counts[status] }}
                    title={`${PLAN_STATUS_LABEL[status]} ${counts[status]}`}
                  />
                ) : null))}
              </div>
              <div className="ep-filters" role="group" aria-label="按状态筛选">
                <button
                  type="button"
                  className={`ep-filter${statusFilter === 'all' && tab === 'list' ? ' is-on' : ''}`}
                  onClick={() => { setTab('list'); resetFilters(); }}
                >
                  全部
                </button>
                {PLAN_STATUSES.map((status) => (
                  <button
                    key={status}
                    type="button"
                    className={`ep-filter ep-filter--${status}${statusFilter === status && tab === 'list' ? ' is-on' : ''}`}
                    onClick={() => { setTab('list'); setStatusFilter(status); setFolded(new Set()); }}
                  >
                    <i className="ep-dot" aria-hidden="true" />
                    {PLAN_STATUS_LABEL[status]} <b>{counts[status]}</b>
                  </button>
                ))}
              </div>
            </div>

            {tab === 'history' ? (
              <>
                <div className="ep-timeline ep-timeline--global">
                  {history.length === 0 ? (
                    <p className="ep-muted">暂无变更记录</p>
                  ) : history.map((change) => {
                    const task = getTask(plan, change.taskId);
                    return (
                      <div className="ep-line" key={`${change.revision}:${change.taskId ?? change.groupId ?? ''}:${change.at}:${change.kind}`}>
                        <time className="ep-muted">{formatPlanTime(change.at)}</time>
                        {task ? (
                          <button type="button" className="ep-link" onClick={() => choose(task.id, true)}>
                            {taskCode(task.number)}　{task.title}
                          </button>
                        ) : null}
                        <p>{[change.summary, change.reason].filter(Boolean).join(' · ')}</p>
                      </div>
                    );
                  })}
                </div>
                <p className="ep-foot ep-foot--row">
                  共 {historyTotal} 条变更{historyHasMore ? `，当前显示最近 ${history.length} 条` : ''}
                  {historyHasMore ? (
                    <button type="button" className="gov-btn gov-btn--sm" onClick={() => void onLoadMoreHistory()}>
                      加载更早记录
                    </button>
                  ) : null}
                </p>
              </>
            ) : (
              <div className="ep-grid">
                <div className="ep-list">
                  <div className="ep-tools">
                    <div className="ep-search">
                      <PlanIcon name="search" className="ki-icon ki-icon--sm ep-search__icon" />
                      <input
                        type="search"
                        className="gov-input"
                        aria-label="搜索任务"
                        placeholder="搜索任务名称或编号"
                        value={query}
                        onChange={(e) => { setQuery(e.target.value); setFolded(new Set()); }}
                      />
                    </div>
                    <select
                      className="gov-select"
                      aria-label="执行人筛选"
                      value={assignee}
                      onChange={(e) => { setAssignee(e.target.value); setFolded(new Set()); }}
                    >
                      <option value="">全部执行人</option>
                      {people.map((name) => <option key={name} value={name}>{name}</option>)}
                    </select>
                    <button type="button" className="gov-btn gov-btn--sm gov-btn--ghost ep-push" onClick={toggleAll}>
                      {folded.size ? '全部展开' : '全部收起'}
                    </button>
                  </div>

                  {groups.length ? groups.map(({ group, tasks }) => {
                    const isFolded = folded.has(group.id);
                    const doneCount = tasks.filter((task) => task.displayStatus === 'done').length;
                    const isRenaming = renaming?.groupId === group.id;
                    // 删除按钮看全量任务（不是筛选后命中数）：组内还有任务时服务端也会拒
                    const groupHasTasks = plan.tasks.some((task) => task.groupId === group.id);
                    return (
                      <div key={group.id}>
                        <div className="ep-group">
                          <button
                            type="button"
                            className="ep-group__toggle"
                            aria-expanded={!isFolded}
                            onClick={() => setFolded((prev) => {
                              const next = new Set(prev);
                              if (next.has(group.id)) next.delete(group.id);
                              else next.add(group.id);
                              return next;
                            })}
                          >
                            <PlanIcon name={isFolded ? 'chevron-right' : 'chevron-down'} className="ki-icon ki-icon--sm" />
                            {isRenaming ? null : group.name}
                            <small className="ep-muted">{doneCount} / {tasks.length}</small>
                          </button>
                          {isRenaming ? (
                            <span className="ep-group__rename">
                              <input
                                className="gov-input"
                                aria-label="分组名"
                                maxLength={40}
                                value={renaming.name}
                                autoFocus
                                onChange={(e) => setRenaming({ groupId: group.id, name: e.target.value })}
                                onKeyDown={(e) => { if (e.key === 'Enter') { void runQuickOp([{ op: 'renameGroup', groupId: group.id, name: renaming.name }]); setRenaming(null); } }}
                              />
                              <button
                                type="button"
                                className="gov-btn gov-btn--sm gov-btn--primary"
                                onClick={() => { void runQuickOp([{ op: 'renameGroup', groupId: group.id, name: renaming.name }]); setRenaming(null); }}
                              >
                                保存
                              </button>
                              <button type="button" className="gov-btn gov-btn--sm" onClick={() => setRenaming(null)}>取消</button>
                            </span>
                          ) : readOnly ? null : (
                            <span className="ep-group__actions">
                              <button type="button" className="gov-btn gov-btn--sm gov-btn--ghost" title="分组上移" aria-label={`分组 ${group.name} 上移`} onClick={() => void runQuickOp([{ op: 'moveGroup', groupId: group.id, direction: 'up' }])}>↑</button>
                              <button type="button" className="gov-btn gov-btn--sm gov-btn--ghost" title="分组下移" aria-label={`分组 ${group.name} 下移`} onClick={() => void runQuickOp([{ op: 'moveGroup', groupId: group.id, direction: 'down' }])}>↓</button>
                              <button type="button" className="gov-btn gov-btn--sm gov-btn--ghost" title="分组改名" onClick={() => setRenaming({ groupId: group.id, name: group.name })}>改名</button>
                              {groupHasTasks ? null : (
                                <button type="button" className="gov-btn gov-btn--sm gov-btn--danger-ghost" title="删除空分组" onClick={() => void runQuickOp([{ op: 'deleteGroup', groupId: group.id }])}>删除</button>
                              )}
                            </span>
                          )}
                        </div>
                        {isFolded ? null : tasks.map((task) => {
                          const hint = depHint(plan, task);
                          const active = selected?.id === task.id;
                          return (
                            <button
                              key={task.id}
                              type="button"
                              className={`ep-task ep-task--${task.status}${active ? ' is-active' : ''}`}
                              onClick={() => choose(task.id)}
                            >
                              <PlanIcon name={`status-${task.status}`} className="ki-icon ki-icon--sm ep-task__status" />
                              <small className="ep-task__code">{taskCode(task.number)}</small>
                              <span className="ep-task__main">
                                <strong>{task.title}</strong>
                                {hint ? <small className={`ep-task__hint ep-task__hint--${hint.kind}`}>{hint.text}</small> : null}
                              </span>
                              <span className="ep-owner">
                                <i className="ep-avatar" aria-hidden="true">{assigneeLabel(task).slice(0, 1)}</i>
                                <span className="ep-clip">{assigneeLabel(task)}</span>
                              </span>
                              <span className={`ep-badge ep-badge--${task.displayStatus}`}>
                                <i className="ep-dot" aria-hidden="true" />
                                {PLAN_STATUS_LABEL[task.displayStatus as PlanTaskStatus]}
                              </span>
                              <PlanIcon name="chevron-right" className="ki-icon ki-icon--sm ep-task__arr" />
                            </button>
                          );
                        })}
                      </div>
                    );
                  }) : filterActive ? (
                    <div className="ep-empty">
                      <b>没有符合条件的任务</b>
                      <button type="button" className="gov-btn gov-btn--sm" onClick={resetFilters}>清除筛选</button>
                    </div>
                  ) : (
                    <div className="ep-empty">
                      <b>还没有任务</b>
                      {readOnly ? null : (
                        <button type="button" className="gov-btn gov-btn--sm gov-btn--primary" onClick={() => setEdit({ task: null })}>
                          新建任务
                        </button>
                      )}
                    </div>
                  )}
                </div>

                <aside className="ep-aside">
                  {selected ? renderDetail(selected) : <p className="ep-empty">请选择任务</p>}
                </aside>
              </div>
            )}

            {plan.removedCount > 0 ? (
              <p className="ep-foot">已移出 {plan.removedCount} 项（不计入分母）：{plan.removedTasks.map((task) => `${taskCode(task.number)} ${task.title}`).join('、')}</p>
            ) : null}
            <p className="ep-foot">任务状态不改变事件阶段与文档可见性；每条变更都记录操作者（Web 用户 / Token / 本机）。</p>
          </>
        )}
      </div>

      {narrow && drawerTask ? (
        <DetailDrawer
          ariaLabel="任务详情"
          title={`${taskCode(drawerTask.number)} ${drawerTask.title}`}
          onClose={() => setDrawerTaskId(null)}
        >
          {renderDetail(drawerTask)}
        </DetailDrawer>
      ) : null}

      {edit ? (
        <EventPlanEditModal
          plan={plan}
          task={edit.task}
          presetStatus={edit.presetStatus}
          assignOnly={edit.assignOnly}
          onSubmit={submitForm}
          onCancel={() => setEdit(null)}
        />
      ) : null}

      {handoffOpen && plan ? (
        <EventPlanHandoffModal plan={plan} header={eventLabel} onClose={() => setHandoffOpen(false)} />
      ) : null}
    </section>
  );
}
