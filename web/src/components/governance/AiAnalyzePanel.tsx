/**
 * AiAnalyzePanel.tsx —— 事件「AI 分析」卡内嵌面板（2026-11-17 改版 · 批 2）
 *
 * 由 `AiAnalyzeModal` 改造而来，改动点（见 design/S02）：
 *   · 去掉遮罩 / 弹窗外壳 / `onClose`（面板无关闭语义，折叠即隐藏过程）；
 *   · 挂载**不再自动开始**：由 `startSignal` 递增触发，且用 `useRef` 比对上次值，
 *     否则 `key={active.id}` 重挂时会把「切事件回来」当成一次新的分析（重复烧 LLM）；
 *   · 只保留面板内 1.5s 轮询（页面级 2s 轮询已删除），响应按 `runId` 比对，旧响应丢弃；
 *   · 底栏主操作三段式：停止 / 确认·丢弃 / 重新分析 —— 避免"草稿已丢但有已确认位置"时按钮全无；
 *   · 过程区 160px 固定高、贴底才跟随（E-15）；候选默认收起代码、按钮 preventDefault（L-04）。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ThinkingBlock, ToolCallRow } from './ToolCallRow';
import { StepMetrics } from './StepMetrics';
import { ConclusionChain } from './event-detail/ConclusionChain';
import { DataFlowBlock } from './event-detail/DataFlowBlock';
import { formatDurationMs } from '@/lib/duration';
import {
  cancelEventAnalysis,
  confirmEventAnalysis,
  discardEventAnalysisDraft,
  getEventAnalysis,
  GovernanceApiError,
  startEventAnalysis,
  type AnalysisDraft,
  type EventAnalysis,
  type EventView,
} from '@/api/governanceApi';
import { inferAnalysisView } from '@/lib/analysisView';

export const DEFAULT_ANALYSIS_CHECK_SCORE = 0.6;

const SETTINGS_GUIDE_CODES = new Set([
  'ANALYSIS_TARGET_NOT_CONFIGURED',
  'ANALYSIS_TARGET_UNREADABLE',
  'ANALYSIS_TOOLS_ALL_DISABLED',
  'ANALYSIS_DISCLOSURE_REQUIRED',
]);

export function shouldDefaultCheckCandidate(confidence: number): boolean {
  return confidence >= DEFAULT_ANALYSIS_CHECK_SCORE;
}

export function shouldOpenAiSettingsForError(code?: string): boolean {
  return Boolean(code && SETTINGS_GUIDE_CODES.has(code));
}

/**
 * 步骤耗时（2026-11-19 用户要求）：>1s 用秒。
 * 实现统一在 `@/lib/duration`，与 AI 查找过程区 / 工具调用行共用同一口径。
 */
export function formatAnalysisMs(ms: number): string {
  return formatDurationMs(ms);
}

function formatError(err: unknown): { code?: string; message: string } {
  if (err instanceof GovernanceApiError) {
    return {
      ...(err.code ? { code: err.code } : {}),
      message: err.code ? `[${err.code}] ${err.message}` : err.message,
    };
  }
  return { message: (err as Error).message || '请求失败' };
}

/**
 * 候选的默认勾选集（置信度达标的那些）。
 *
 * 挂载、跨轮同步、换候选三处共用一份口径：`picked` 是用户可手改的勾选集合，
 * 只有**候选集本身变了**才该回到默认值，否则会把用户刚点掉的候选又勾回来。
 */
function defaultPickedOf(draft: AnalysisDraft | null): Set<string> {
  return new Set(
    (draft?.candidates ?? []).filter((c) => shouldDefaultCheckCandidate(c.confidence)).map((c) => c.id),
  );
}

export interface AiAnalyzePanelProps {
  scope: string;
  event: EventView;
  analysis: EventAnalysis | null;
  canWrite: boolean;
  /** 递增触发一次 start；0 = 不启动（挂载时不会误触发） */
  startSignal: number;
  onUpdated: (next: EventAnalysis) => void;
  onOpenSettings: () => void;
}

export function AiAnalyzePanel(args: AiAnalyzePanelProps): JSX.Element {
  const { scope, event, analysis, canWrite, startSignal, onOpenSettings } = args;

  const [draft, setDraft] = useState<AnalysisDraft | null>(analysis?.draft ?? null);
  const [confirmed, setConfirmed] = useState(analysis?.confirmed ?? []);
  const [starting, setStarting] = useState(false);
  const [startError, setStartError] = useState<{ code?: string; message: string } | null>(null);
  const [actionError, setActionError] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [stopping, setStopping] = useState(false);
  /*
   * 过程区默认展开；**已确认过的结果默认折叠**（G-04/G-11）：
   * 否则用户每次打开事件都要先滚过一整屏步骤才能看到底栏。
   */
  const initialCommitted = (() => {
    const cands = analysis?.draft?.candidates ?? [];
    const conf = analysis?.confirmed ?? [];
    return cands.length > 0 && cands.every((c) => conf.some((x) => x.file === c.file && x.line === c.line));
  })();
  const [procOpen, setProcOpen] = useState(!initialCommitted);
  const [openStep, setOpenStep] = useState<number | null>(null);
  const [openCands, setOpenCands] = useState<string[]>([]);
  const [picked, setPicked] = useState<Set<string>>(() => defaultPickedOf(analysis?.draft ?? null));
  /** G-12：后端报已有草稿冲突时，先就地确认再带 forceOverwrite 重发 */
  const [overwritePrompt, setOverwritePrompt] = useState(false);

  /** 父级回调放进 ref：避免整个 props 对象成为依赖，导致轮询被反复重建（评审 #19） */
  const onUpdatedRef = useRef(args.onUpdated);
  onUpdatedRef.current = args.onUpdated;

  const syncFromAnalysis = useCallback((next: EventAnalysis, resetPicked: boolean) => {
    setDraft(next.draft);
    setConfirmed(next.confirmed);
    onUpdatedRef.current(next);
    if (resetPicked && next.draft) setPicked(defaultPickedOf(next.draft));
  }, []);

  /**
   * 父级换了 `analysis` 就以它为准（2026-11-24 用户要求：列表刷新按钮要连详情一起刷）。
   *
   * 本地 `draft` / `confirmed` 是挂载时从 props 拷的副本，之后只由自己的 1.5s 轮询与操作推进；
   * 不跟 props 就会出现「卡头 chip 已是「失败」，过程区还写着「外部上传 · 无分析过程」」。
   * 用**引用比对**而不是信号递增：刷新按钮与 8s 详情轮询都会换掉这个对象，两者都该生效；
   * 而信号递增是一次性的，父级异步取回新详情时信号早已消费掉，正好漏掉最该刷的那次。
   *
   * 刻意不走 `syncFromAnalysis`：它会回调 `onUpdated` 把值写回父级，而这里传进来的
   * 正是父级刚给的值，回写只是多一次无意义的 state 更新。
   */
  const lastPropAnalysisRef = useRef(analysis);
  useEffect(() => {
    if (lastPropAnalysisRef.current === analysis) return;
    lastPropAnalysisRef.current = analysis;
    const incoming = analysis?.draft ?? null;
    /*
     * 同一轮还在跑：本地比 props 新（1.5s 轮询在推进），拿父级的旧快照倒回去
     * 会让进度往回退。换了一轮（runId 不同）或已结束时照常采纳 —— 那才是「看到新结果」。
     */
    if (incoming?.status === 'running' && incoming.runId === draft?.runId) return;
    /*
     * 只认「候选集（id + 顺序）变了」才重置勾选：`picked` 是用户手点出来的，
     * 而换掉 `analysis` 对象的路径不止刷新 —— 采纳追问补丁、另一标签页确认位置
     * 都会走这里。无条件重置会把用户刚点掉的高置信度候选又勾回去，
     * 接着点「确认」提交的就是他没选的那批位置（静默写错数据）。
     */
    const idsOf = (d: AnalysisDraft | null): string => (d?.candidates ?? []).map((c) => c.id).join('\u0000');
    const candidatesChanged = idsOf(draft) !== idsOf(incoming);
    setDraft(incoming);
    setConfirmed(analysis?.confirmed ?? []);
    if (candidatesChanged) setPicked(defaultPickedOf(incoming));
  }, [analysis, draft]);

  /** 在途守卫：连点「AI 分析」或 effect 与按钮同时触发时，只发一次 start */
  const startingRef = useRef(false);
  const triggerStart = useCallback(async (forceOverwrite = false, resume = false): Promise<void> => {
    if (!canWrite || startingRef.current) return;
    startingRef.current = true;
    setStarting(true);
    setStartError(null);
    setActionError('');
    setOverwritePrompt(false);
    setProcOpen(true);
    try {
      const res = await startEventAnalysis(scope, event.id, { forceOverwrite, resume });
      syncFromAnalysis(res.analysis, true);
    } catch (err) {
      const e = err instanceof GovernanceApiError ? { code: err.code, message: err.message } : null;
      // 已有未处理草稿：先问再覆盖（两段式，见 S02 §3.7）
      if (!forceOverwrite && e?.code === 'REVISION_CONFLICT') {
        setOverwritePrompt(true);
      } else {
        setStartError(formatError(err));
      }
    } finally {
      startingRef.current = false;
      setStarting(false);
    }
  }, [canWrite, scope, event.id, syncFromAnalysis]);

  // 只有 startSignal **变化**才启动；挂载时 signal 未变 → 不启动
  /*
   * `lastSignal` 必须从 **0** 起，不能用 `startSignal` 初始化：
   * 卡片可能正是"因为用户点了 AI 分析"才挂载（此时 startSignal 已经是 1），
   * 若以当前值初始化，挂载永远判定"没变化" —— 点一下什么都不发生（真机 2026-11-17）。
   * 父级把 signal 复位成 0 时只更新基线，不触发启动。
   */
  const lastSignal = useRef(0);
  useEffect(() => {
    if (startSignal === lastSignal.current) return;
    lastSignal.current = startSignal;
    if (startSignal === 0) return;
    void triggerStart(false);
  }, [startSignal, triggerStart]);

  const isRunning = draft?.status === 'running';

  // 面板内唯一轮询；响应 runId 与当前不符即丢弃
  useEffect(() => {
    if (!isRunning) return;
    let alive = true;
    const poll = async (): Promise<void> => {
      try {
        const res = await getEventAnalysis(scope, event.id);
        if (!alive) return;
        const finishedNow = Boolean(res.draft && res.draft.status !== 'running');
        syncFromAnalysis({ draft: res.draft, confirmed: res.confirmed }, finishedNow);
        if (finishedNow) setProcOpen(false);
      } catch {
        // 单次轮询失败不中断
      }
    };
    const timer = window.setInterval(() => { void poll(); }, 1500);
    return () => {
      alive = false;
      window.clearInterval(timer);
    };
  }, [isRunning, scope, event.id, syncFromAnalysis]);

  useEffect(() => {
    if (!isRunning) setStopping(false);
  }, [isRunning]);

  const candidates = useMemo(() => draft?.candidates ?? [], [draft]);

  /** 已确认态由前端派生（后端无该字段）：本轮候选都能在 confirmed 里按 file+line 命中 */
  const isConfirmedLoc = useCallback(
    (c: { file: string; line: number }) => confirmed.some((x) => x.file === c.file && x.line === c.line),
    [confirmed],
  );
  const committed = candidates.length > 0 && candidates.every(isConfirmedLoc);

  /**
   * 已确认的候选**不再进候选区**：卡上方已有「已确认的相关位置」唯一清单，
   * 同一处位置连 why 一起展示两遍是纯重复（真机反馈 2026-11-18）。
   */
  const pendingCandidates = useMemo(
    () => candidates.filter((c) => !isConfirmedLoc(c)),
    [candidates, isConfirmedLoc],
  );

  const pickedIds = useMemo(
    () => pendingCandidates.filter((c) => picked.has(c.id)).map((c) => c.id),
    [pendingCandidates, picked],
  );

  const toggleCandidate = (id: string): void => {
    setPicked((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const handleConfirm = async (): Promise<void> => {
    if (pickedIds.length === 0 || !draft) return;
    setSubmitting(true);
    setActionError('');
    try {
      const res = await confirmEventAnalysis(scope, event.id, {
        candidateIds: pickedIds,
        expectedRunId: draft.runId,
        discardDraft: false,
      });
      syncFromAnalysis({ draft: res.draft, confirmed: res.confirmed }, false);
      // 确认后把过程折叠起来：结果已定稿，界面应让位给「已确认位置 + 重新分析」
      setProcOpen(false);
    } catch (err) {
      setActionError(formatError(err).message);
    } finally {
      setSubmitting(false);
    }
  };

  const handleStop = async (): Promise<void> => {
    setStopping(true);
    setActionError('');
    try {
      const res = await cancelEventAnalysis(scope, event.id);
      syncFromAnalysis(res.analysis, false);
      if (!res.canceled) setStopping(false);
    } catch (err) {
      setActionError(formatError(err).message);
      setStopping(false);
    }
  };

  const handleDiscard = async (): Promise<void> => {
    setSubmitting(true);
    setActionError('');
    try {
      const res = await discardEventAnalysisDraft(scope, event.id);
      syncFromAnalysis({ draft: res.draft, confirmed: res.confirmed }, true);
      setProcOpen(true);
    } catch (err) {
      setActionError(formatError(err).message);
    } finally {
      setSubmitting(false);
    }
  };

  const steps = draft?.steps ?? [];
  /**
   * 「第 N 轮探索」只数 `round-*` 步骤。
   *
   * 用 `steps.length + 1` 会把 context / recall 这类非轮次步骤也算进去 —— 预取阶段只有
   * 一条 context 时就会显示「第 2 轮探索」，用户以为跳轮了（2026-11-19 真机反馈）。
   */
  const roundCount = steps.filter((st) => st.name.startsWith('round-')).length;
  const callCount = steps.reduce((n, s) => n + (s.calls?.length ?? 0), 0);
  const elapsedSec = ((draft?.stats?.ms ?? 0) / 1000).toFixed(1);
  const settingsFirst = shouldOpenAiSettingsForError(startError?.code ?? draft?.errorCode);
  const canceled = draft?.errorCode === 'ANALYSIS_CANCELED';
  /** 外部上传（2026-11-23 · REQ-20261123-009）：没有分析过程，文案不能再落在「分析完成 / 未定位到」 */
  const isExternal = draft?.source === 'external';
  const procTitle = starting || isRunning
    ? '正在分析关联文档与仓库源码…'
    : isExternal
      ? '外部上传 · 无分析过程'
      : canceled
        ? (candidates.length > 0 ? `分析已停止 · 保留 ${candidates.length} 处候选` : '分析已停止')
        : draft?.status === 'failed'
          ? '分析未完成'
          : candidates.length > 0
            ? `分析完成 · 找到 ${candidates.length} 处候选`
            : '分析完成 · 未定位到候选位置';

  /**
   * 能否「继续分析」（2026-11-20）：后端 stat 断点文件得出，不能靠 status 猜 ——
   * 断点可能过期或被清理，那时按「继续」只会报错。
   */
  const resumeAvailable = analysis?.resumeAvailable === true && draft?.status === 'failed';

  /** 底栏主操作（S3）：五态，避免"无候选但有已确认位置"时按钮全无 */
  const primaryAction: 'stop' | 'confirm' | 'resume' | 'reanalyze' | 'none' = isRunning
    ? 'stop'
    : committed
      ? 'reanalyze'
      : candidates.length > 0
        ? 'confirm'
        : canWrite
          ? (resumeAvailable ? 'resume' : 'reanalyze')
          : 'none';
  const readOnlyTitle = canWrite ? undefined : '只读账号无法发起或确认分析';

  // E-15：贴底才跟随新步骤
  const scrollRef = useRef<HTMLDivElement>(null);
  const [stick, setStick] = useState(true);
  useEffect(() => {
    if (!stick) return;
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [stick, steps.length]);

  return (
    <div className="gov-ai-embed">
      {startError ? (
        <div className="gov-ai-error">
          <span>{startError.message}</span>
          <div className="gov-ai-error__actions">
            {settingsFirst ? (
              <button type="button" className="gov-btn gov-btn--sm gov-btn--primary" onClick={onOpenSettings}>
                ⚙ 前往 AI 分析设置
              </button>
            ) : null}
            <button
              type="button"
              className="gov-btn gov-btn--ghost gov-btn--sm"
              disabled={starting || !canWrite}
              onClick={() => void triggerStart(false)}
            >
              重试
            </button>
          </div>
        </div>
      ) : null}

      {overwritePrompt ? (
        <div className="gov-ai-error">
          <span>
            {isExternal
              ? '当前结论由外部上传（MCP）：重新分析会整份覆盖且不可恢复（已确认的代码位置不受影响），是否继续？'
              : '已有一次未处理的分析结果，重新分析会覆盖它（已确认的代码位置不受影响），是否继续？'}
          </span>
          <div className="gov-ai-error__actions">
            <button type="button" className="gov-btn gov-btn--ghost gov-btn--sm" onClick={() => setOverwritePrompt(false)}>
              取消
            </button>
            <button
              type="button"
              className="gov-btn gov-btn--sm gov-btn--primary"
              disabled={starting || !canWrite}
              onClick={() => {
                setOverwritePrompt(false);
                void triggerStart(true);
              }}
            >
              {isExternal ? '覆盖外部结论并重新分析' : '覆盖并重新分析'}
            </button>
          </div>
        </div>
      ) : null}

      {draft ? (
        <>
          <button
            type="button"
            className="gov-ai-proc__head"
            aria-expanded={procOpen}
            title={procOpen ? '收起过程' : '展开过程'}
            onClick={() => setProcOpen((v) => !v)}
          >
            <span className="gov-ai-proc__spin" data-done={!isRunning ? '' : undefined} />
            <span className="gov-ai-proc__title">{procTitle}</span>
            <span className="gov-ai-proc__time">
              {isRunning
                ? `已跑 ${steps.length} 步`
                : isExternal
                  ? '无分析过程'
                  : `${steps.length} 步 · ${callCount} 次调用 · ${elapsedSec}s`}
            </span>
            {!stick && isRunning ? <span className="gov-ai-proc__badge">有新步骤</span> : null}
            <span className="gov-ai-proc__toggle">
              {committed ? (procOpen ? '收起详情' : '查看详情') : (procOpen ? '收起' : '查看过程')}
            </span>
            <span className="gov-ai-proc__chev" aria-hidden="true">▾</span>
          </button>

          {draft.errorMessage ? (
            <p className="gov-ai-proc__degraded">
              {draft.errorCode && draft.errorCode !== 'ANALYSIS_CANCELED' ? `[${draft.errorCode}] ` : ''}
              {draft.errorMessage}
            </p>
          ) : null}

          {procOpen ? (
            <div
              className="gov-ai-embed__scroll"
              ref={scrollRef}
              onScroll={(e) => {
                const el = e.currentTarget;
                setStick(el.scrollHeight - el.scrollTop - el.clientHeight < 8);
              }}
            >
              {steps.length > 0 ? (
                <ol className="gov-ai-proc__steps">
                  {steps.map((step, i) => {
                    const expandable = step.detail !== undefined || Object.keys(step.metrics ?? {}).length > 0;
                    const expanded = openStep === i;
                    return (
                      <li key={`${step.name}-${i}`} className="gov-ai-step is-done">
                        <span className="gov-ai-step__mark">✓</span>
                        <div className="gov-ai-step__body">
                          <button
                            type="button"
                            className="gov-ai-step__head"
                            aria-expanded={expanded}
                            disabled={!expandable}
                            onClick={() => setOpenStep(expanded ? null : i)}
                          >
                            <span className="gov-ai-step__text">
                              <b>{step.title}</b>
                              <span className="gov-ai-step__ms">{formatAnalysisMs(step.ms)}</span>
                            </span>
                            {expandable ? <span className="gov-ai-step__chev" aria-hidden="true">▾</span> : null}
                          </button>

                          {step.calls && step.calls.length > 0 ? (
                            <div className="gov-ai-calls">
                              {step.calls.map((call, ci) => (
                                <ToolCallRow key={`${step.name}-${call.name}-${ci}`} call={call} />
                              ))}
                            </div>
                          ) : null}

                          {/* 已完成的轮：思考随 step 一起定稿，这里不再标「思考中」 */}
                          {step.thinking ? (
                            <ThinkingBlock text={step.thinking} truncated={step.thinkingChars} />
                          ) : null}

                          {expandable && expanded ? (
                            <div className="gov-ai-step__detail">
                              {/*
                               * 2026-11-25：本面板只把 `metrics` 交给 StepMetrics（不像查找面板会合并
                               * `detail`），所以「实际检索范围」存在 `detail.scopes` 时必须显式合并，
                               * 否则后端有数据、前端也不显示（真机就踩了这一下）。
                               */}
                              <StepMetrics
                                data={{
                                  ...(step.metrics ?? {}),
                                  ...(Array.isArray(step.detail?.scopes) ? { scopes: step.detail.scopes } : {}),
                                }}
                              />
                              {/*
                               * 预取步骤的「建议先读」清单存在 detail 里（docs / summary）：
                               * 只渲染 metrics 的话用户只能看到一个数字，不知道建议读的是哪篇
                               * （2026-11-19 真机反馈「recall 的内容怎么看不到」）。
                               */}
                              {Array.isArray(step.detail?.docs) && step.detail.docs.length > 0 ? (
                                <div className="gov-step-docs">
                                  <span className="gov-step-docs__label">建议先读</span>
                                  <ul className="gov-step-docs__list">
                                    {(step.detail.docs as unknown[]).map((doc, di) => (
                                      <li key={di}>{String(doc)}</li>
                                    ))}
                                  </ul>
                                </div>
                              ) : null}
                              {typeof step.detail?.summary === 'string' && step.detail.summary ? (
                                <p className="gov-step-docs__sum">{step.detail.summary}</p>
                              ) : null}
                            </div>
                          ) : null}
                        </div>
                      </li>
                    );
                  })}
                </ol>
              ) : (
                <p className="gov-hint" style={{ padding: '10px 12px' }}>正在读取事件上下文…</p>
              )}

              {/*
               * 运行中当前这一轮的思考（2026-11-18）：后端按 ~1s 节流把 reasoning 增量写进
               * `draft.liveThinking`，轮结束时并入步骤并清空 —— 所以这里与上面的 step 思考不会重复。
               *
               * ⚠️ 首包未到也必须占位转圈：只看 step 的话，运行中"最后一步已完成、下一轮还没吐字"
               * 这段时间过程区底部完全静止，用户会觉得"动画丢了"（2026-11-18 反馈）。
               */}
              {draft?.status === 'running' ? (
                <div className="gov-ai-live">
                  {draft.liveThinking ? (
                    <>
                      <div className="gov-ai-live__head">
                        第 {draft.liveThinking.round} 轮探索 · 生成中
                      </div>
                      <ThinkingBlock
                        text={draft.liveThinking.text}
                        live
                        truncated={draft.liveThinking.chars}
                      />
                    </>
                  ) : (
                    <div className="gov-ai-live__head">
                      <span className="gov-ai-live__spin" aria-hidden="true" />
                      {`第 ${roundCount + 1} 轮探索 · 正在思考…`}
                    </div>
                  )}
                </div>
              ) : null}

              {/*
               * 结论就近展示：此前只出现在卡片顶部，用户滚到过程区就看不到了（真机反馈）。
               * 放在滚动容器末尾 → 跟随步骤一起滚，读完过程正好读到结论。
               */}
              {!isRunning && (draft?.conclusion || (draft?.chain?.length ?? 0) > 0) ? (
                <div className="gov-ai-final">
                  {draft && (draft.chain?.length ?? 0) > 0 ? (
                    /*
                     * 与卡片顶部同一份数据、同一个组件：过程区滚到底看到的结论
                     * 不该是另一种排版（分层结果在下面、卡片上却是纯文本会很割裂）。
                     * boxed=false：这里已有 `.gov-ai-final` 容器，不再套一层紫色壳。
                     */
                    <ConclusionChain
                      summary={draft.conclusion}
                      chain={draft.chain ?? []}
                      confirmed={confirmed}
                      title="最终结论"
                      boxed={false}
                      view={inferAnalysisView(event.typeId)}
                    />
                  ) : (
                    <>
                      <div className="gov-ai-final__head">最终结论</div>
                      <p className="gov-ai-final__text">{draft?.conclusion}</p>
                    </>
                  )}
                  <div className="gov-ai-final__meta">
                    定位到 {candidates.length} 处候选
                    {pendingCandidates.length > 0 ? ` · 待确认 ${pendingCandidates.length} 处` : ' · 已全部确认'}
                    {(draft?.unconfirmed?.length ?? 0) > 0 ? ` · 未确认点 ${draft?.unconfirmed?.length ?? 0} 项` : ''}
                  </div>
                </div>
              ) : null}

              {/*
               * 数据链路（2026-11-24 · REQ-20261124-001）：紧跟在过程区「最终结论」之后。
               * 与上面那条结论同源（同一份 draft），滚到底读完结论正好接着读路径；
               * 运行中没有链路可读，不占位（过程中冒出一个空块只会让人以为已经出结果了）。
               */}
              {!isRunning ? <DataFlowBlock dataFlow={draft?.dataFlow} source={draft?.source} nested /> : null}
            </div>
          ) : null}
        </>
      ) : null}

      {/*
       * F-15：运行中不渲染候选（Q1：不做阶段性候选）。
       * 已确认（committed）后整块收起，只有点「查看详情」才展开候选 —— 否则确认过的卡片
       * 仍然把一屏候选摊在页面上，"收起"等于没生效（2026-11-17 真机走查）。
       */}
      {!isRunning && pendingCandidates.length > 0 && (!committed || procOpen) ? (
        <div className="gov-cand-list gov-cand-list--embed">
          {/* 与上方过程区分层：灰底卡片 + 明确标题（此前两块都白底，几乎分不出） */}
          <div className="gov-candlist__head">待确认的代码位置 · <b>{pendingCandidates.length}</b> 处</div>
          {pendingCandidates.map((c, ci) => {
            const checked = picked.has(c.id);
            const peek = openCands.includes(c.id);
            return (
              <label
                key={c.id}
                className="gov-cand gov-cand--ai"
                style={{ ['--i' as string]: ci }}
              >
                <input
                  type="checkbox"
                  checked={checked}
                  disabled={!canWrite}
                  onChange={() => toggleCandidate(c.id)}
                />
                <span>
                  <span className="gov-cand__name gov-codeloc__path">
                    {/*
                      * 多根时显示来源仓库标签（2026-12-02 · REQ-20261201-002）：
                      * 两个仓库可能有同名同路径的文件，不标 label 用户无法判断该确认哪一条。
                      * `root` 缺省 = 主根（单根场景后端不写该键），此时不显示任何前缀，
                      * 与改造前的展示逐字一致。
                      */}
                    {c.root ? (
                      <span className="gov-cand__root" title={`来自代码根：${c.root}`}>[{c.root}]</span>
                    ) : null}
                    {c.file}:{c.line}{c.endLine ? `-${c.endLine}` : ''}
                  </span>
                  <span className="gov-cand__why">{c.why}</span>
                  {c.snippet ? (
                    <button
                      type="button"
                      className="gov-cand__peek"
                      onClick={(ev) => {
                        // 按钮在 <label> 内：不拦住会顺带切换勾选（L-04 / F-11）
                        ev.preventDefault();
                        ev.stopPropagation();
                        setOpenCands((prev) => (prev.includes(c.id) ? prev.filter((x) => x !== c.id) : [...prev, c.id]));
                      }}
                    >
                      {peek ? '收起代码' : '查看代码片段'}
                    </button>
                  ) : null}
                  {peek && c.snippet ? <pre className="gov-codeloc__snip">{c.snippet}</pre> : null}
                </span>
                <span className={`gov-cand__score${c.confidence < DEFAULT_ANALYSIS_CHECK_SCORE ? ' gov-cand__score--weak' : ''}`}>
                  {c.confidence.toFixed(2)}
                </span>
              </label>
            );
          })}
        </div>
      ) : null}

      {/*
       * 未确认点已上移到卡片级独立区块（EventAnalysisCard 的 .gov-unconfirmed）：
       * 这里原来那段 `(!committed || procOpen)` 的小字会在"确认后收起过程"时整块消失（2026-11-18 反馈）。
       */}

      {actionError ? <span className="gov-error">{actionError}</span> : null}

      <div className="gov-ai-embed__foot">
        <span className="gov-ai-embed__stat">
          {isRunning
            ? '只读分析 · 可随时停止（已完成的步骤会保留）'
            : draft
              ? isExternal
                /*
                 * 外部上传的候选位置**已直接写进 confirmed**（不再有待确认），
                 * 所以这里只能报确认数；原来的「N 处候选待确认」是永远不成立的死分支。
                 */
                ? `外部上传${confirmed.length ? ` · 已确认 ${confirmed.length} 处` : ' · 无分析过程'}`
                : `${draft.stats?.turns ?? 0} 轮工具调用 · 读取 ${draft.stats?.filesRead ?? 0} 个文件${confirmed.length ? ` · 已确认 ${confirmed.length} 处` : ''}`
              : '尚未开始'}
        </span>
        <span style={{ flex: 1 }} />
        {primaryAction === 'stop' ? (
          <button
            type="button"
            className="gov-btn gov-btn--sm gov-btn--danger-ghost"
            disabled={stopping || !canWrite}
            title={readOnlyTitle}
            onClick={() => void handleStop()}
          >
            {stopping ? '停止中…' : '停止'}
          </button>
        ) : null}
        {primaryAction === 'confirm' ? (
          <>
            <button
              type="button"
              className="gov-btn gov-btn--sm gov-btn--danger-ghost"
              disabled={submitting || !canWrite}
              title={readOnlyTitle}
              onClick={() => void handleDiscard()}
            >
              丢弃草稿
            </button>
            <button
              type="button"
              className="gov-btn gov-btn--sm gov-btn--primary"
              disabled={submitting || pickedIds.length === 0 || !canWrite}
              title={readOnlyTitle}
              onClick={() => void handleConfirm()}
            >
              {submitting ? '写入中…' : '确认分析结果'}
            </button>
          </>
        ) : null}
        {primaryAction === 'resume' ? (
          <>
            <button
              type="button"
              className="gov-btn gov-btn--sm"
              disabled={starting || !canWrite}
              title={readOnlyTitle ?? '丢弃上次进度，从头重新分析'}
              onClick={() => void triggerStart(true)}
            >
              重新分析
            </button>
            <button
              type="button"
              className="gov-btn gov-btn--sm gov-btn--primary"
              disabled={starting || !canWrite}
              title={readOnlyTitle ?? '带着上次已完成的排查进度继续（不再重复读过的文件）'}
              onClick={() => void triggerStart(false, true)}
            >
              {starting ? '继续中…' : '继续分析'}
            </button>
          </>
        ) : null}
        {primaryAction === 'reanalyze' ? (
          <button
            type="button"
            className="gov-btn gov-btn--sm gov-btn--primary"
            disabled={starting || !canWrite}
            title={readOnlyTitle ?? '重新分析会覆盖未处理的草稿（已确认位置不受影响）'}
            onClick={() => void triggerStart(false)}
          >
            重新分析
          </button>
        ) : null}
      </div>
    </div>
  );
}
