/**
 * SinkCard —— 事件详情里的「AI 沉淀」卡片（REQ-20261208-001 · S-05；2026-12-09 改版）
 *
 * 拆成两层：
 *   · {@link SinkCardView}：纯展示（输入 DTO + 回调），可用 SSR 渲染测试；
 *   · {@link EventSinkCard}：取数/轮询/调用的壳（只在运行中轮询，收尾即停）。
 *
 * ═══ 文案与状态口径 ═══
 * · `queued/running` = 运行中（可取消）；`ready/skipped` = 已完成；`failed` = 失败；`cancelled` = 已停止；
 * · **无产物且没点过「AI 沉淀」→ 整卡不渲染**（2026-12-09，对齐 AI 分析卡口径）：
 *   启动入口只有顶栏那一个，卡片只负责过程与结果；
 * · 卡内不再有「立即沉淀」：运行中给「停止」，有产物时给「重新沉淀」；
 *   已有 `ready` 产物时重新沉淀要二次确认（覆盖上一版 wiki，不可恢复）；
 * · 待删除列表只在 `ready` 且有 `pendingDelete` 时出现（其它状态没有可确认的东西）。
 */
import { LLM_GATE_HINT } from '@/lib/aiSettingsUrl';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { PendingDeleteCard } from '@/components/governance/PendingDeleteCard';
import { ReadOnlyPathTree } from '@/components/ReadOnlyPathTree';
import { AiProcessHead } from './AiProcessHead';
import { AnalysisStepsList } from './AnalysisStepsList';
import { buildPendingDeleteTree, type PendingDeleteItemView } from '@/lib/pendingDeleteModel';
import {
  cancelEventSink,
  confirmSinkDeletions,
  getEventSink,
  startEventSink,
  GovernanceApiError,
  type SinkChangeDto,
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

/**
 * 改动清单的动作徽标文案。
 *
 * `delete` 刻意写成「删除提议」：默认（confirmDelete=true）下 `ki_sink_delete` 只把候选
 * 放进「待确认删除」区，由用户勾选确认后才真删；只有显式关掉「删除需人工确认」且三道护栏
 * 全过时才会直接进回收站（此时该行 reason 会写明「已移入回收站」）。`changes` 由后端按真实
 * 工具执行轨迹归集，模型光在 JSON 里自报动作不会进入清单。
 */
export const SINK_CHANGE_ACTION_TEXT: Record<SinkChangeDto['action'], string> = {
  create: '新增',
  update: '更新',
  unlink: '解绑',
  delete: '删除提议',
};

/**
 * 卡片是否该渲染（纯函数，便于单测）。
 *
 * 2026-12-09：未沉淀过的事件不该挂一张「收口后会自动沉淀」的提示卡 ——
 * 启动入口只有顶栏「AI 沉淀」一个，卡片只在「有产物 / 刚点过 / 读取失败」时出现。
 */
export function shouldRenderSinkCard(args: {
  sink: SinkDto | null;
  errorText: string | null;
  startSignal: number;
}): boolean {
  return Boolean(args.sink) || Boolean(args.errorText) || args.startSignal > 0;
}

/**
 * 过程区是否默认展开：运行中（queued / running）展开看进度，终态折叠看结果。
 *
 * 抽成纯函数是为了能被单测钉住 —— 「点了才开始」意味着卡片挂载时往往还没有产物
 * （`sink === null`），初值算不出「运行中」，只能靠状态跃迁时补一次展开；
 * 只写初值会让过程区从头到尾都折着（2026-12-09 真机反馈）。
 */
export function shouldOpenSinkProcess(status: SinkDto['status'] | null): boolean {
  return status === 'queued' || status === 'running';
}

function formatMs(ms: number): string {
  if (ms < 1000) return `${ms}ms`;
  return `${Math.round(ms / 1000)}s`;
}

export interface SinkCardViewProps {
  sink: SinkDto | null;
  loading?: boolean;
  errorText?: string | null;
  closed: boolean;
  /** 已终止（REQ-20261217-004）：不触发自动沉淀，提示文案如实说明 */
  terminated?: boolean;
  canWrite: boolean;
  busy?: boolean;
  /** 启动请求在途（顶栏刚点下、产物还没回来）：无产物时显示「正在启动沉淀…」 */
  starting?: boolean;
  /**
   * 覆盖上一版 wiki 的就地二次确认（受控）。
   * 两个入口都会打开它：卡内「重新沉淀」（ready 态）与顶栏启动撞到后端 409。
   */
  confirmOverwrite: boolean;
  onRequestOverwrite: () => void;
  onCancelOverwrite: () => void;
  onConfirmOverwrite: () => void;
  onStart: (forceOverwrite?: boolean) => void;
  /** LLM 是否已配置（缺省 true）：false 时重新沉淀与覆盖确认禁用（不影响停止） */
  llmReady?: boolean;
  onCancel: () => void;
  onConfirmDeletion: (selected: PendingDeleteItemView[]) => void;
  onCancelPlan?: () => void;
  onOpenDoc?: (item: { group: string; relation: string; scope?: string }) => void;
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
    handEdited: item.isHandWrittenWiki === true,
  }));
}

/**
 * 本次改动清单：新增 / 更新 / 解绑（+ 模型声称要删的，标「删除提议」）。
 *
 * 复用只读路径树（scope → group → 文档）+ 逐篇理由，不另造一套列表：
 * 待删除区用的是同一棵树，两处形态一致才看得出「这两份是同一批文档的两种处置」。
 *
 * 展示口径（数量守恒，2026-12-09 质疑后收紧）：
 * · 同 scope+group+name 的多条合并成一行（工具侧 unlink 审计 + 模型 JSON 可能各写一条），
 *   计数按**实际展示的行数**，否则「N 项」与行数对不上；
 * · 缺 group / name 的条目定位不到文档，不渲染行，但在段尾如实说明条数（不静默丢）。
 */
function SinkChangesList({
  changes,
  deletionsPending,
  onOpenDoc,
}: {
  changes: readonly SinkChangeDto[];
  /** 「待确认删除」区还在（未执行）：delete 行才提示「以该区为准」 */
  deletionsPending: boolean;
  onOpenDoc?: (item: { group: string; relation: string; scope?: string }) => void;
}): JSX.Element {
  const { rows, byKey, hidden } = useMemo(() => {
    const map = new Map<string, SinkChangeDto>();
    let invalid = 0;
    for (const change of changes) {
      if (!change.group || !change.name) { invalid += 1; continue; }
      const key = `${change.scope}\u0000${change.group}\u0000${change.name}`;
      if (!map.has(key)) map.set(key, change);
    }
    return { rows: [...map.values()], byKey: map, hidden: invalid };
  }, [changes]);
  const tree = useMemo(
    () => buildPendingDeleteTree(rows.map((c) => ({ scope: c.scope, group: c.group, name: c.name, reason: c.reason }))),
    [rows],
  );
  const keyOf = (doc: { scope?: string; group: string; relation: string }): string =>
    `${doc.scope ?? ''}\u0000${doc.group}\u0000${doc.relation}`;
  const countOf = (action: SinkChangeDto['action']): number => rows.filter((c) => c.action === action).length;
  const legend = (['create', 'update', 'unlink', 'delete'] as const)
    .map((action) => (countOf(action) > 0 ? `${SINK_CHANGE_ACTION_TEXT[action]} ${countOf(action)}` : ''))
    .filter((text) => text !== '')
    .join(' · ');

  return (
    <section className="ki-sink-changes" aria-label="本次改动">
      <div className="ki-sink-changes__head">
        <span className="ki-sink-pending__title">本次改动 {rows.length} 项</span>
        {legend ? <span className="ki-sink-changes__legend">{legend}</span> : null}
      </div>
      <div className="ki-ds-subcard">
        <ReadOnlyPathTree
          nodes={tree}
          label="本次改动的文档"
          docBadge={(doc) => {
            const item = byKey.get(keyOf(doc));
            return item
              ? <span className={`ki-tree-doc__act ki-tree-doc__act--${item.action}`}>{SINK_CHANGE_ACTION_TEXT[item.action]}</span>
              : undefined;
          }}
          docHint={(doc) => {
            const item = byKey.get(keyOf(doc));
            if (!item) return undefined;
            return item.action === 'delete' && deletionsPending
              ? `以「待确认删除」区为准 · ${item.reason}`
              : item.reason;
          }}
          {...(onOpenDoc ? { onOpenDoc } : {})}
        />
      </div>
      {hidden > 0 ? (
        <p className="ki-ds-pending__note">另有 {hidden} 条缺少库 / 组 / 文档名，无法定位，未展示。</p>
      ) : null}
      {onOpenDoc ? (
        <p className="ki-ds-pending__note">点文档名可打开正文；跨库文档按行尾标注的来源库打开。</p>
      ) : null}
    </section>
  );
}

export function SinkCardView({
  sink,
  loading = false,
  errorText = null,
  closed,
  terminated = false,
  canWrite,
  busy = false,
  starting = false,
  confirmOverwrite,
  onRequestOverwrite,
  onCancelOverwrite,
  onConfirmOverwrite,
  onStart,
  llmReady = true,
  onCancel,
  onConfirmDeletion,
  onCancelPlan,
  onOpenDoc,
}: SinkCardViewProps): JSX.Element {
  const [procOpen, setProcOpen] = useState(() => shouldOpenSinkProcess(sink?.status ?? null));
  const runningNow = sink?.status === 'queued' || sink?.status === 'running';
  /** 用户手动点过折叠头：之后的状态跃迁不再覆盖他的选择（终态折叠除外） */
  const userToggledRef = useRef(false);
  const prevStatusRef = useRef<SinkDto['status'] | null>(sink?.status ?? null);
  /**
   * 状态跃迁时对齐展开态（2026-12-09）：
   * · 无产物 / 终态 → 运行中：新一轮运行，展开看进度（并清掉上一轮的手动选择）；
   * · 运行中内部跃迁（queued → running）：尊重用户手动收起，不硬弹开；
   * · → 终态：一律折叠（看结果优先，用户明确要求）。
   * 依赖只挂 `status` —— 运行中轮询会换 sink 对象但状态不变，不会重复对齐。
   */
  useEffect(() => {
    if (!sink) return;
    const prev = prevStatusRef.current;
    const next = sink.status;
    prevStatusRef.current = next;
    if (prev === next) return;
    const wasRunning = prev === 'queued' || prev === 'running';
    const isRunning = next === 'queued' || next === 'running';
    if (!isRunning) { setProcOpen(false); return; }
    if (!wasRunning) { userToggledRef.current = false; setProcOpen(true); return; }
    if (!userToggledRef.current) setProcOpen(true);
  }, [sink?.status]);
  const stepList = useMemo(() => sink?.steps ?? [], [sink?.steps]);
  const roundCount = useMemo(() => stepList.filter((st) => st.name.startsWith('round-')).length, [stepList]);
  if (loading && !starting) {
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
  const pending = sink?.pendingDelete && sink.pendingDelete.executed !== true ? sink.pendingDelete : null;

  /* 状态 → 与分析卡同款的 chip 配色（run / ok / warn / idle） */
  const chipClass = sink
    ? sink.status === 'running' || sink.status === 'queued'
      ? 'gov-dchip--run'
      : sink.status === 'ready'
        ? 'gov-dchip--ok'
        : sink.status === 'failed'
          ? 'gov-dchip--warn'
          : 'gov-dchip--idle'
    : 'gov-dchip--idle';

  /** 结论块下的决策元信息（字段全部来自现有 DTO，不新增后端字段） */
  const decisionMeta = sink
    ? [
        `决策：${sink.decision === 'sink' ? '沉淀' : sink.decision === 'skip' ? '跳过' : '未决'}`,
        sink.confidence !== undefined ? `置信度 ${sink.confidence}` : '',
        sink.reason ? `理由：${sink.reason}` : '',
      ].filter((text) => text !== '').join(' · ')
    : '';

  return (
    <section
      className={`gov-dcard gov-dcard--sink${running ? ' gov-dcard--live' : ''}`}
      id="event-sink-card"
      aria-label="AI 沉淀"
    >
      <div className="gov-dcard__head">
        <span className="gov-dcard__icon" aria-hidden="true">✦</span>
        <span className="gov-dcard__title">AI 沉淀</span>
        <span className="gov-dcard__hint">事件收口后把结论写成永久 wiki；删除进待确认</span>
        <span className="gov-dcard__actions">
          {sink ? (
            <span className={`gov-dchip ${chipClass}`}>
              {STATUS_TEXT[sink.status]}{sink.mode === 'auto' ? ' · 自动' : ''}
            </span>
          ) : null}
          {/*
            启动入口只有顶栏一个（2026-12-09）：卡内不再有「立即沉淀」。
            有产物时给「重新沉淀」——只有 ready 态需要覆盖确认（后端也只对 ready 拦 409）。
          */}
          {canWrite && !running && sink ? (
            <button
              type="button"
              className="gov-btn gov-btn--sm"
              disabled={busy || !llmReady}
              onClick={() => (sink.status === 'ready' ? onRequestOverwrite() : onStart(false))}
              title={!llmReady ? LLM_GATE_HINT : (sink.status === 'ready' ? '重新沉淀会覆盖该事件上一版 wiki' : undefined)}
            >
              重新沉淀
            </button>
          ) : null}
          {canWrite && running ? (
            <button type="button" className="gov-btn gov-btn--sm" disabled={busy} onClick={onCancel}>
              停止
            </button>
          ) : null}
        </span>
      </div>

      <div className="gov-dcard__body">

      {/*
       * 自动触发的一行归属（2026-12-09 用户拍板「卡内一行」）：
       * 只在 mode='auto' 时出现；运行中用它替代下面那行通用提示，避免两行状态重复。
       */}
      {sink?.mode === 'auto' ? (
        <p className="ki-sink-card__auto">
          事件关闭后自动触发
          {sink.status === 'queued'
            ? ' · 已排队'
            : sink.status === 'running'
              ? ' · 正在整理…'
              : sink.status === 'ready'
                ? ' · 已沉淀'
                : sink.status === 'failed'
                  ? ' · 沉淀失败'
                  : sink.status === 'skipped'
                    ? ' · 无需沉淀'
                    : ''}
        </p>
      ) : null}

      {!sink ? (
        <p className="ki-sink-card__hint">
          {starting
            ? '正在启动沉淀…'
            : terminated
              ? '事件已终止，不触发 AI 沉淀。'
              : closed
                ? '事件已收口，自动沉淀会在后台生成一篇永久 wiki。'
                : '事件收口后会自动沉淀结论。'}
        </p>
      ) : null}

      {running && sink?.mode !== 'auto' ? (
        <p className="ki-sink-card__hint">
          {sink!.status === 'queued' ? '已排队，等待开始…' : '正在整理结论与文档，完成后这里会显示结果。'}
        </p>
      ) : null}

      {sink?.status === 'ready' ? (
        <div className="ki-sink-card__body">
          {/* 结论模板：与 AI 分析同一套紫色结论壳（.gov-conclusion），字段全取自现有 DTO */}
          {sink.summary ? (
            <div className="gov-conclusion">
              <div className="gov-conclusion__head">沉淀结论</div>
              <p className="gov-conclusion__text">{sink.summary}</p>
              {decisionMeta ? <p className="ki-sink-card__sub">{decisionMeta}</p> : null}
            </div>
          ) : null}
          {sink.decision === 'sink' && sink.wiki ? (
            <p className="ki-sink-card__wiki">
              已写入永久 wiki：<strong>{sink.wiki.group} / {sink.wiki.name}</strong>
              {sink.targetScope ? <span className="ki-sink-card__sub">（{sink.targetScope}）</span> : null}
            </p>
          ) : null}
          {sink.changes.length > 0 ? (
            <SinkChangesList
              changes={sink.changes}
              deletionsPending={Boolean(pending)}
              {...(onOpenDoc ? { onOpenDoc } : {})}
            />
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

      {/* 中断/失败前已真实写入或处置的文档不回滚，必须如实展示，不能让用户以为「失败/停止 = 没动文档」 */}
      {(sink?.status === 'failed' || sink?.status === 'cancelled') && sink.changes.length > 0 ? (
        <div className="ki-sink-card__body">
          <p className="ki-sink-card__hint">本次在{sink.status === 'cancelled' ? '停止' : '失败'}前已实际执行以下改动（不会自动回滚，可点文档名核对正文）：</p>
          <SinkChangesList
            changes={sink.changes}
            deletionsPending={Boolean(pending)}
            {...(onOpenDoc ? { onOpenDoc } : {})}
          />
        </div>
      ) : null}

      {sink?.metrics ? (
        <p className="ki-sink-card__metrics">
          耗时 {formatMs(sink.metrics.ms)} · 工具 {sink.metrics.toolCalls} 次
          {sink.metrics.tokens !== undefined ? ` · ${sink.metrics.tokens} tokens` : ''}
        </p>
      ) : null}

      {/* 执行过程：折叠头用公共组件，步骤列表复用 AI 分析的（上下文 / 每轮工具调用 / 格式重试） */}
      {stepList.length > 0 ? (
        <div className="gov-ai-proc">
          <AiProcessHead
            open={procOpen}
            onToggle={() => { userToggledRef.current = true; setProcOpen((v) => !v); }}
            done={!runningNow}
            title={runningNow ? `执行过程 · 第 ${roundCount} 轮探索` : `执行过程 · ${stepList.length} 步`}
            time={runningNow ? '进行中…' : `${sink?.metrics ? formatMs(sink.metrics.ms) : ''}`}
            toggleText={procOpen ? '收起' : '查看过程'}
            titleAttr={procOpen ? '收起过程' : '展开过程'}
          />
          {procOpen ? (
            <div className="gov-ai-embed__scroll">
              <AnalysisStepsList steps={stepList} emptyHint="正在读取事件上下文…" />
            </div>
          ) : null}
        </div>
      ) : null}

      {confirmOverwrite ? (
        <div className="ki-ds-confirm" role="alertdialog" aria-label="确认重新沉淀">
          <span>{SINK_OVERWRITE_CONFIRM_TEXT}</span>
          <div className="ki-ds-confirm__acts">
            <button type="button" className="ki-btn ki-btn--small" disabled={busy} onClick={onCancelOverwrite}>
              取消
            </button>
            <button
              type="button"
              className="ki-btn ki-btn--danger ki-btn--small"
              disabled={busy || !llmReady}
              onClick={onConfirmOverwrite}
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
      </div>
    </section>
  );
}

export interface EventSinkCardProps {
  scope: string;
  eventId: string;
  closed: boolean;
  /** 已终止（REQ-20261217-004）：跳过收口后的自动沉淀探测 */
  terminated?: boolean;
  canWrite: boolean;
  /** LLM 是否已配置（缺省 true）：false 时 start 拒绝发起新的沉淀（不影响取消） */
  llmReady?: boolean;
  /** 递增触发一次沉淀（顶栏「AI 沉淀」驱动；与 AI 分析的 startSignal 同款） */
  startSignal?: number;
  /** 本次启动附带的补充提示词（顶栏弹窗确认后传入；与 startSignal 成对出现） */
  extraPrompt?: string;
  onNotify?: (text: string, tone?: 'info' | 'warn') => void;
  onOpenDoc?: (item: { group: string; relation: string; scope?: string }) => void;
  /** 删除确认成功后回调：父级要重拉事件详情（成员/参考文档列表） */
  onDeleted?: () => void;
  /** 沉淀状态变化（供概要卡显示「AI 沉淀中」；运行中 / 失败 / 完成都回调） */
  onSinkStateChange?: (sink: SinkDto | null) => void;
  /** 沉淀运行态 / 终态变化后重拉事件详情（工作区可能在准备阶段创建 / 更新） */
  onReloadDetail?: () => void;
}

/** 收口后探测自动沉淀的节奏：每 2s 一次，最多 15 次（≈30s） */
const PROBE_INTERVAL_MS = 2000;
const PROBE_MAX_TRIES = 15;

/** 取数 + 轮询：运行中每 1.5s 拉一次，回到终态立即停（避免后台空转） */
export function EventSinkCard({
  scope,
  eventId,
  closed,
  terminated = false,
  canWrite,
  llmReady = true,
  startSignal = 0,
  extraPrompt = '',
  onNotify,
  onOpenDoc,
  onDeleted,
  onSinkStateChange,
  onReloadDetail,
}: EventSinkCardProps): JSX.Element | null {
  const [sink, setSink] = useState<SinkDto | null>(null);
  const [loading, setLoading] = useState(true);
  const [errorText, setErrorText] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [confirmOverwrite, setConfirmOverwrite] = useState(false);
  /**
   * 最近一次顶栏弹窗传入的补充提示词。
   *
   * 必须留着到「409 覆盖确认」完成：首次启动被后端 409 拦下后，`onConfirmOverwrite`
   * 会再调一次 `start(true)`——若那时已清掉，就丢了用户刚填的补充要求。
   * 卡内「重新沉淀」与此无关（`extraPromptRef.current` 只在顶栏信号到达时赋值）。
   */
  const extraPromptRef = useRef('');
  const aliveRef = useRef(true);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  /** 信号基线从 0 起：挂载 / 切事件不会误触发一次沉淀（与 AiAnalyzePanel 同款） */
  const lastSignal = useRef(0);
  /**
   * 世代号：每次启动沉淀 +1，在它之前发起的读取结果一律丢弃。
   *
   * 没有它，「打开事件后立刻点 AI 沉淀」会踩竞态：挂载时的 `load()` 还在途，
   * 晚到的旧结果会把刚启动的 `running` 覆盖成 `ready` —— 轮询随即停掉，
   * 用户再也看不到进度，再点一次还会被后端 409 拦（2026-12-09 审查发现）。
   */
  const genRef = useRef(0);

  const load = useCallback(async (): Promise<SinkDto | null> => {
    const gen = genRef.current;
    try {
      const next = await getEventSink(scope, eventId);
      if (!aliveRef.current || gen !== genRef.current) return next;
      setSink(next);
      setErrorText(null);
      return next;
    } catch (err) {
      if (!aliveRef.current || gen !== genRef.current) return null;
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

  // 把当前沉淀状态交给概要卡（「AI 沉淀中」pill）；回调必须由父级 useCallback 稳定
  useEffect(() => {
    onSinkStateChange?.(sink);
  }, [sink, onSinkStateChange]);

  // 沉淀状态跃迁（如 queued → running → ready/failed）时刷新详情，展示工作区创建 / 更新
  const prevStatusForReloadRef = useRef<SinkDto['status'] | null | undefined>(undefined);
  useEffect(() => {
    if (loading) return;
    const st = sink?.status ?? null;
    if (prevStatusForReloadRef.current === undefined) {
      prevStatusForReloadRef.current = st;
      return;
    }
    if (!st || st === prevStatusForReloadRef.current) return;
    prevStatusForReloadRef.current = st;
    onReloadDetail?.();
  }, [loading, sink, onReloadDetail]);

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
    if (!llmReady) return;
    genRef.current += 1; // 作废在途的旧读取（挂载时的 load 可能还没回来）
    setBusy(true);
    const extra = extraPromptRef.current;
    try {
      const opts = {
        ...(forceOverwrite ? { forceOverwrite: true } : {}),
        ...(extra ? { extraPrompt: extra } : {}),
      };
      const res = await startEventSink(scope, eventId, opts);
      extraPromptRef.current = '';
      setSink(res.sink);
      onNotify?.(res.reused ? '已有沉淀在进行中' : (forceOverwrite ? '已开始重新沉淀' : '已开始沉淀'), 'info');
    } catch (err) {
      /*
       * 已有 ready 产物时后端 409 拒绝直冲：就地二次确认，而不是弹一句红字让人猜。
       * 顶栏「AI 沉淀」与卡内「重新沉淀」因此走同一条确认路径。
       * 此时不清 `extraPromptRef`：确认覆盖后重试仍要用同一次补充提示词。
       */
      if (err instanceof GovernanceApiError && err.code === 'SINK_FORCE_CONFIRM_REQUIRED') {
        setConfirmOverwrite(true);
        return;
      }
      extraPromptRef.current = '';
      onNotify?.((err as Error).message, 'warn');
    } finally {
      setBusy(false);
      // 成功 / 失败都重读一次：409 后要把已有产物读回来（确认条旁要看得见"会覆盖哪一版"）
      void load();
    }
  }, [scope, eventId, llmReady, onNotify, load]);

  // 顶栏「AI 沉淀」：信号递增即启动一次；卡片随产物 / 信号出现（见 shouldRenderSinkCard）
  useEffect(() => {
    if (startSignal === 0 || startSignal === lastSignal.current) return;
    lastSignal.current = startSignal;
    extraPromptRef.current = extraPrompt.trim();
    void start(false);
  }, [startSignal, extraPrompt, start]);

  /**
   * 收口后探测自动沉淀（2026-12-09）：自动沉淀是后端 fire-and-forget 入队，
   * 产物文件可能晚几秒才出现；而卡片只在挂载时读一次、之后只在运行中轮询 ——
   * 不探测的话，用户停在详情页把事件收口后**看不到**沉淀开始，过程区也不会展开。
   *
   * 只在「本次会话内 closed 由 false 变 true」时启动（打开一个早已收口的事件不探测）；
   * 拿到 queued/running 就交给运行中轮询，30s 仍无在跑的产物就停（可能关了自动开关）。
   */
  const prevClosedRef = useRef(closed);
  useEffect(() => {
    const becameClosed = prevClosedRef.current === false && closed === true;
    prevClosedRef.current = closed;
    if (!becameClosed) return undefined;
    // 已终止事件不会触发自动沉淀（REQ-20261217-004）：跳过探测，避免空探 30s
    if (terminated) return undefined;
    let tries = 0;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const tick = (): void => {
      tries += 1;
      void load().then((next) => {
        const running = next?.status === 'queued' || next?.status === 'running';
        if (running || tries >= PROBE_MAX_TRIES) return;
        timer = setTimeout(tick, PROBE_INTERVAL_MS);
      });
    };
    timer = setTimeout(tick, PROBE_INTERVAL_MS);
    return () => { if (timer) clearTimeout(timer); };
  }, [closed, load, terminated]);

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

  /* 未沉淀过 → 整卡不渲染（读盘中也不渲染，避免一进详情就闪一张卡） */
  if (!shouldRenderSinkCard({ sink, errorText, startSignal })) return null;

  /** 信号刚递增、启动 effect 还没跑：这一帧就算「启动中」，避免先闪一句被动提示 */
  const startPending = startSignal > 0 && startSignal !== lastSignal.current;

  return (
    <SinkCardView
      sink={sink}
      loading={loading}
      errorText={errorText}
      closed={closed}
      terminated={terminated}
      canWrite={canWrite}
      busy={busy}
      llmReady={llmReady}
      starting={busy || startPending}
      confirmOverwrite={confirmOverwrite}
      onRequestOverwrite={() => setConfirmOverwrite(true)}
      onCancelOverwrite={() => { extraPromptRef.current = ''; setConfirmOverwrite(false); }}
      onConfirmOverwrite={() => { setConfirmOverwrite(false); void start(true); }}
      onStart={(force) => { void start(force); }}
      onCancel={() => { void cancel(); }}
      onConfirmDeletion={(selected) => { void confirmDeletion(selected); }}
      {...(onOpenDoc ? { onOpenDoc } : {})}
    />
  );
}
