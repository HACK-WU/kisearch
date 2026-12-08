/**
 * SinkCard —— 事件详情里的「AI 沉淀」卡片（REQ-20261208-001 · S-05）
 *
 * 拆成两层：
 *   · {@link SinkCardView}：纯展示（输入 DTO + 回调），可用 SSR 渲染测试；
 *   · {@link EventSinkCard}：取数/轮询/调用的壳（只在运行中轮询，收尾即停）。
 *
 * ═══ 文案与状态口径 ═══
 * · `queued/running` = 运行中（可取消）；`ready/skipped` = 已完成（可重新沉淀，需覆盖确认）；
 * · `failed` = 失败（错误码 + 原因，可重试）；`cancelled` = 用户已停止；
 * · 无产物时给两个入口：等自动触发（事件收口）或手动沉淀。
 * · 待删除列表只在 `ready` 且有 `pendingDelete` 时出现（其它状态没有可确认的东西）。
 */
import { useCallback, useEffect, useRef, useState } from 'react';

import { PendingDeleteCard } from '@/components/governance/PendingDeleteCard';
import type { PendingDeleteItemView } from '@/lib/pendingDeleteModel';
import {
  cancelEventSink,
  confirmSinkDeletions,
  getEventSink,
  startEventSink,
  type SinkDispositionDto,
  type SinkDto,
} from '@/api/governanceApi';

/** 重新沉淀的二次确认文案（覆盖上一版 wiki，不可恢复） */
export const SINK_OVERWRITE_CONFIRM_TEXT = '重新沉淀会覆盖该事件上一版 wiki（内容不可恢复），确认继续？';

const STATUS_TEXT: Record<SinkDto['status'], string> = {
  queued: '排队中',
  running: '沉淀中',
  ready: '已完成',
  skipped: '已跳过',
  failed: '失败',
  cancelled: '已停止',
};

function formatMs(ms: number): string {
  if (ms < 1000) return `${ms}ms`;
  return `${Math.round(ms / 1000)}s`;
}

export interface SinkCardViewProps {
  sink: SinkDto | null;
  loading?: boolean;
  errorText?: string | null;
  closed: boolean;
  canWrite: boolean;
  busy?: boolean;
  onStart: (forceOverwrite?: boolean) => void;
  onCancel: () => void;
  onConfirmDeletion: (selected: PendingDeleteItemView[]) => void;
  onCancelPlan?: () => void;
  onOpenDoc?: (item: { group: string; relation: string }) => void;
}

/** 把后端待删除项转成卡片视图项（护栏字段用于禁用勾选/标注） */
export function toPendingDeleteViews(items: readonly SinkDispositionDto[]): PendingDeleteItemView[] {
  return items.map((item) => ({
    scope: item.scope,
    group: item.group,
    name: item.name,
    reason: item.reason,
    readOnly: item.isImported === true,
    referencedOnly: item.referencedByOtherEvent === true,
  }));
}

export function SinkCardView({
  sink,
  loading = false,
  errorText = null,
  closed,
  canWrite,
  busy = false,
  onStart,
  onCancel,
  onConfirmDeletion,
  onCancelPlan,
  onOpenDoc,
}: SinkCardViewProps): JSX.Element {
  const [confirmOverwrite, setConfirmOverwrite] = useState(false);
  if (loading) {
    return <section className="ki-sink-card" aria-label="AI 沉淀"><p className="ki-sink-card__hint">加载沉淀状态…</p></section>;
  }
  if (errorText) {
    return (
      <section className="ki-sink-card" aria-label="AI 沉淀">
        <p className="ki-sink-card__hint" role="alert">{errorText}</p>
      </section>
    );
  }

  const running = sink?.status === 'queued' || sink?.status === 'running';
  const done = sink?.status === 'ready' || sink?.status === 'skipped';
  const pending = sink?.pendingDelete && sink.pendingDelete.executed !== true ? sink.pendingDelete : null;

  return (
    <section className="ki-sink-card" aria-label="AI 沉淀">
      <div className="ki-sink-card__head">
        <span className="ki-sink-card__title">AI 沉淀</span>
        {sink ? (
          <span className="ki-badge">{STATUS_TEXT[sink.status]}{sink.mode === 'auto' ? ' · 自动' : ''}</span>
        ) : null}
        <span className="ki-sink-card__actions">
          {canWrite && !running ? (
            <button
              type="button"
              className="ki-btn ki-btn--small"
              disabled={busy}
              /* 已有产物时先就地二次确认：覆盖 wiki 不可恢复，不能一键直冲 */
              onClick={() => (done ? setConfirmOverwrite(true) : onStart(false))}
              title={done ? '重新沉淀会覆盖该事件上一版 wiki' : undefined}
            >
              {done ? '重新沉淀' : '立即沉淀'}
            </button>
          ) : null}
          {canWrite && running ? (
            <button type="button" className="ki-btn ki-btn--small" disabled={busy} onClick={onCancel}>
              停止
            </button>
          ) : null}
        </span>
      </div>

      {!sink ? (
        <p className="ki-sink-card__hint">
          {closed
            ? '事件已收口，自动沉淀会在后台生成一篇永久 wiki；也可以现在手动触发。'
            : '事件收口后会自动沉淀结论；也可以现在手动触发。'}
        </p>
      ) : null}

      {running ? (
        <p className="ki-sink-card__hint">
          {sink!.status === 'queued' ? '已排队，等待开始…' : '正在整理结论与文档，完成后这里会显示结果。'}
        </p>
      ) : null}

      {sink?.status === 'ready' ? (
        <div className="ki-sink-card__body">
          {sink.decision === 'sink' && sink.wiki ? (
            <p className="ki-sink-card__wiki">
              已写入永久 wiki：<strong>{sink.wiki.group} / {sink.wiki.name}</strong>
              {sink.targetScope ? <span className="ki-sink-card__sub">（{sink.targetScope}）</span> : null}
            </p>
          ) : null}
          {sink.summary ? <p className="ki-sink-card__summary">{sink.summary}</p> : null}
          {sink.changes.length > 0 ? (
            <p className="ki-sink-card__sub">本次改动 {sink.changes.length} 项</p>
          ) : null}
        </div>
      ) : null}

      {sink?.status === 'skipped' ? (
        <p className="ki-sink-card__hint">已跳过：{sink.reason ?? '事件没有可复用的结论'}</p>
      ) : null}

      {sink?.status === 'failed' ? (
        <p className="ki-sink-card__hint" role="alert">
          沉淀失败：{sink.errorMessage ?? '未知错误'}{sink.errorCode ? `（${sink.errorCode}）` : ''}
        </p>
      ) : null}

      {sink?.status === 'cancelled' ? <p className="ki-sink-card__hint">已停止；可重新沉淀。</p> : null}

      {sink?.metrics ? (
        <p className="ki-sink-card__metrics">
          耗时 {formatMs(sink.metrics.ms)} · 工具 {sink.metrics.toolCalls} 次
          {sink.metrics.tokens !== undefined ? ` · ${sink.metrics.tokens} tokens` : ''}
        </p>
      ) : null}

      {confirmOverwrite ? (
        <div className="ki-ds-confirm" role="alertdialog" aria-label="确认重新沉淀">
          <span>{SINK_OVERWRITE_CONFIRM_TEXT}</span>
          <div className="ki-ds-confirm__acts">
            <button type="button" className="ki-btn ki-btn--small" disabled={busy} onClick={() => setConfirmOverwrite(false)}>
              取消
            </button>
            <button
              type="button"
              className="ki-btn ki-btn--danger ki-btn--small"
              disabled={busy}
              onClick={() => { setConfirmOverwrite(false); onStart(true); }}
            >
              确认重新沉淀
            </button>
          </div>
        </div>
      ) : null}

      {pending ? (
        <PendingDeleteCard
          items={toPendingDeleteViews(pending.items)}
          warnings={pending.warnings}
          confirmRequired={pending.confirmRequired}
          canConfirm={canWrite}
          busy={busy}
          onConfirm={onConfirmDeletion}
          {...(onCancelPlan ? { onCancelPlan } : {})}
          {...(onOpenDoc ? { onOpenDoc } : {})}
        />
      ) : null}
    </section>
  );
}

export interface EventSinkCardProps {
  scope: string;
  eventId: string;
  closed: boolean;
  canWrite: boolean;
  onNotify?: (text: string, tone?: 'info' | 'warn') => void;
  onOpenDoc?: (item: { group: string; relation: string }) => void;
  /** 删除确认成功后回调：父级要重拉事件详情（成员/参考文档列表） */
  onDeleted?: () => void;
}

/** 取数 + 轮询：运行中每 1.5s 拉一次，回到终态立即停（避免后台空转） */
export function EventSinkCard({ scope, eventId, closed, canWrite, onNotify, onOpenDoc, onDeleted }: EventSinkCardProps): JSX.Element {
  const [sink, setSink] = useState<SinkDto | null>(null);
  const [loading, setLoading] = useState(true);
  const [errorText, setErrorText] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const aliveRef = useRef(true);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const load = useCallback(async (): Promise<SinkDto | null> => {
    try {
      const next = await getEventSink(scope, eventId);
      if (!aliveRef.current) return next;
      setSink(next);
      setErrorText(null);
      return next;
    } catch (err) {
      if (!aliveRef.current) return null;
      setErrorText(`读取沉淀状态失败：${(err as Error).message}`);
      return null;
    } finally {
      if (aliveRef.current) setLoading(false);
    }
  }, [scope, eventId]);

  useEffect(() => {
    aliveRef.current = true;
    setLoading(true);
    setSink(null);
    void load();
    return () => {
      aliveRef.current = false;
      if (timerRef.current) clearTimeout(timerRef.current);
    };
  }, [load]);

  // 运行中轮询（同一条链只挂一个定时器）
  useEffect(() => {
    if (timerRef.current) clearTimeout(timerRef.current);
    const running = sink?.status === 'queued' || sink?.status === 'running';
    if (!running) return;
    timerRef.current = setTimeout(() => { void load(); }, 1500);
    return () => {
      if (timerRef.current) clearTimeout(timerRef.current);
    };
  }, [sink, load]);

  const start = useCallback(async (forceOverwrite?: boolean): Promise<void> => {
    setBusy(true);
    try {
      const res = await startEventSink(scope, eventId, forceOverwrite ? { forceOverwrite: true } : {});
      setSink(res.sink);
      onNotify?.(res.reused ? '已有沉淀在进行中' : (forceOverwrite ? '已开始重新沉淀' : '已开始沉淀'), 'info');
    } catch (err) {
      onNotify?.((err as Error).message, 'warn');
    } finally {
      setBusy(false);
    }
  }, [scope, eventId, onNotify]);

  const cancel = useCallback(async (): Promise<void> => {
    setBusy(true);
    try {
      const canceled = await cancelEventSink(scope, eventId);
      onNotify?.(canceled ? '已请求停止' : '当前没有在跑的沉淀', 'info');
      await load();
    } catch (err) {
      onNotify?.((err as Error).message, 'warn');
    } finally {
      setBusy(false);
    }
  }, [scope, eventId, onNotify, load]);

  const confirmDeletion = useCallback(async (selected: PendingDeleteItemView[]): Promise<void> => {
    if (!sink?.pendingDelete) return;
    setBusy(true);
    try {
      const res = await confirmSinkDeletions(scope, eventId, {
        token: sink.pendingDelete.token,
        selected: selected.map((item) => ({ scope: item.scope, group: item.group, name: item.name })),
      });
      onNotify?.(`已删除 ${res.deleted} 篇${res.failed.length > 0 ? `，失败 ${res.failed.length} 篇` : ''}`, res.failed.length > 0 ? 'warn' : 'info');
      await load();
      // 删除会改事件成员/参考列表：父级必须重拉详情，否则卡片还挂着已删的文档
      if (res.deleted > 0) onDeleted?.();
    } catch (err) {
      onNotify?.((err as Error).message, 'warn');
    } finally {
      setBusy(false);
    }
  }, [scope, eventId, sink, onNotify, load, onDeleted]);

  return (
    <SinkCardView
      sink={sink}
      loading={loading}
      errorText={errorText}
      closed={closed}
      canWrite={canWrite}
      busy={busy}
      onStart={(force) => { void start(force); }}
      onCancel={() => { void cancel(); }}
      onConfirmDeletion={(selected) => { void confirmDeletion(selected); }}
      {...(onOpenDoc ? { onOpenDoc } : {})}
    />
  );
}
