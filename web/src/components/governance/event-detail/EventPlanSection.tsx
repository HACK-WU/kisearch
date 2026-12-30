/**
 * 事件任务计划区（真实接口容器，事件 #26 / REQ-20261229-001）
 *
 * 只负责数据与副作用：加载计划 + 变更历史、提交批量 ops、冲突刷新、错误与空态。
 * 展示与交互在 `EventPlanCard`。
 *
 * 数据接入点：
 *   · 读：GET  /api/governance/events/:id/plan?scope=            → plan | null（无计划）
 *   · 读：GET  /api/governance/events/:id/plan/history?scope=    → 变更记录（新的在前）
 *   · 写：PATCH /api/governance/events/:id/plan  { scope, baseRevision, ops, reason?, requestId? }
 * 换事件时丢弃迟到响应（请求序号比对）；冲突（409 EVENT_PLAN_REVISION_CONFLICT）自动刷新到最新版本。
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import '@/styles/event-plan.css';
import { toast } from '@/components/Toast';
import {
  GovernanceApiError,
  getEventPlan,
  getEventPlanHistory,
  saveEventPlan,
} from '@/api/governanceApi';
import type { EventPlanChangeDto, EventPlanViewDto } from '@/api/governanceContract';
import { planErrorText } from '@/lib/eventPlanModel';
import { EventPlanCard } from './EventPlanCard';

export interface EventPlanSectionProps {
  /** 事件真实归属库（list/detail 返回的 event.scope）——视图下也必须是物理库 */
  scope: string;
  eventId: string;
  eventShortId: string;
  eventTitle: string;
  stageName: string;
  /** knowledge.write：只读账号不显示编辑入口 */
  canWrite: boolean;
  /** 事件已收口（含已终止）→ 只读 */
  closed: boolean;
  /** 刷新信号（列表「刷新」按钮递增）：本区自持 plan/changes 副本，必须按信号重拉（2026-12-30 用户反馈） */
  reloadSignal?: number;
}

export type PlanSaveOutcome = { ok: true } | { ok: false; message: string };

const HISTORY_PAGE = 100;

export function EventPlanSection({
  scope, eventId, eventShortId, eventTitle, stageName, canWrite, closed, reloadSignal = 0,
}: EventPlanSectionProps): JSX.Element {
  /** undefined = 加载中；null = 尚未创建计划；对象 = 已创建 */
  const [plan, setPlan] = useState<EventPlanViewDto | null | undefined>(undefined);
  const [changes, setChanges] = useState<EventPlanChangeDto[]>([]);
  const [historyTotal, setHistoryTotal] = useState(0);
  const [historyHasMore, setHistoryHasMore] = useState(false);
  const [loadError, setLoadError] = useState('');
  const seqRef = useRef(0);

  const load = useCallback(async (): Promise<void> => {
    const seq = (seqRef.current += 1);
    try {
      const [planRes, histRes] = await Promise.all([
        getEventPlan(scope, eventId),
        getEventPlanHistory(scope, eventId, { limit: HISTORY_PAGE }),
      ]);
      if (seq !== seqRef.current) return;
      setPlan(planRes.plan);
      setChanges(histRes.items);
      setHistoryTotal(histRes.total);
      setHistoryHasMore(histRes.hasMore);
      setLoadError('');
    } catch (err) {
      if (seq !== seqRef.current) return;
      setLoadError(err instanceof GovernanceApiError ? planErrorText(err) : (err as Error).message);
    }
  }, [scope, eventId]);

  useEffect(() => {
    setPlan(undefined);
    setChanges([]);
    setLoadError('');
    void load();
  }, [load]);

  /*
   * 列表「刷新」连任务计划一起重读（2026-12-30 用户反馈）：计划可能被别的入口改过
   * （别的标签页 / Agent 上报），本区自持 plan/changes 副本，不跟 detailReload 就会停在旧内容。
   * 用 ref 比对：首次挂载那次重拉由上面的 load effect 负责，避免重复请求（同 AskBlock 口径）。
   */
  const reloadSigRef = useRef(reloadSignal);
  useEffect(() => {
    if (reloadSignal === reloadSigRef.current) return;
    reloadSigRef.current = reloadSignal;
    void load();
  }, [reloadSignal, load]);

  const loadMoreHistory = useCallback(async (): Promise<void> => {
    try {
      const hist = await getEventPlanHistory(scope, eventId, { offset: changes.length, limit: HISTORY_PAGE });
      setChanges((prev) => [...prev, ...hist.items]);
      setHistoryTotal(hist.total);
      setHistoryHasMore(hist.hasMore);
    } catch (err) {
      toast.push({
        tone: 'danger',
        text: err instanceof GovernanceApiError ? planErrorText(err) : (err as Error).message,
        autoDismiss: true,
        durationMs: 4000,
      });
    }
  }, [scope, eventId, changes.length]);

  const reloadHistory = useCallback((): void => {
    void getEventPlanHistory(scope, eventId, { limit: HISTORY_PAGE })
      .then((hist) => {
        setChanges(hist.items);
        setHistoryTotal(hist.total);
        setHistoryHasMore(hist.hasMore);
      })
      .catch(() => {});
  }, [scope, eventId]);

  const save = useCallback(async (ops: unknown[], reason?: string, requestId?: string): Promise<PlanSaveOutcome> => {
    if (plan === undefined) return { ok: false, message: '计划尚未加载完成，请稍后重试' };
    // 尚未创建计划时 plan === null：首次创建必须 baseRevision = 0
    const baseRevision = plan?.planRevision ?? 0;
    try {
      const res = await saveEventPlan(scope, eventId, { baseRevision, ops, reason, requestId });
      setPlan(res.plan);
      toast.push({ tone: 'success', text: '任务已保存', autoDismiss: true, durationMs: 2000 });
      reloadHistory();
      return { ok: true };
    } catch (err) {
      const e = err as { code?: string; message: string };
      const message = planErrorText(e);
      toast.push({ tone: 'danger', text: message, autoDismiss: true, durationMs: 4000 });
      // 版本冲突：刷新到最新版本，保留弹窗草稿让用户核对后再提交
      if (e.code === 'EVENT_PLAN_REVISION_CONFLICT') void load();
      return { ok: false, message };
    }
  }, [scope, eventId, plan, load, reloadHistory]);

  return (
    <EventPlanCard
      loading={plan === undefined && !loadError}
      loadError={loadError}
      plan={plan === undefined ? null : plan}
      changes={changes}
      historyTotal={historyTotal}
      historyHasMore={historyHasMore}
      readOnly={!canWrite || closed}
      eventLabel={{ title: `${eventShortId} ${eventTitle}`.trim(), stage: stageName }}
      onReload={() => { setPlan(undefined); setLoadError(''); void load(); }}
      onSave={save}
      onLoadMoreHistory={loadMoreHistory}
    />
  );
}
