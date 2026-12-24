/**
 * FindRefPanel.tsx —— 参考文档「AI 查找」卡内嵌面板（2026-11-17 改版 · 批 3）
 *
 * 由 `FindRefModal`（289 行遮罩弹窗）改造，产品语义不变：
 * **手动面板仍是「推荐 + 确认」**，不是搜索框；面板里的候选不点就不加（R28/R29）。
 * 2026-12-10 起，**新建事件**由服务端 `find-auto` 自动加入前 10 篇（不经本面板），
 * 这里看到的是剩余候选与可回看的自动加入汇总；两套入口共用同一份 `.find.json` 结果。
 *
 * 与弹窗的差异：
 *   · 去掉遮罩与 `.gov-modal*` 外壳，改为 `.gov-ai-embed--auto`：过程区**只封 160px 上限**、
 *     内容少时按自然高度（I-16），不留空框；
 *   · 由父级条件渲染 + `open` 受控（卡头「AI 查找」开关），无 `onClose` 语义；
 *   · 底栏左侧补一句"只写引用记录"的说明（I-20），右侧 [取消] + [加入所选 N 篇]。
 *
 * 保留的三条契约：
 *   · 默认只勾 `score ≥ 0.6`；deep 通道按模型顺序**全勾**（score 可能全为 0）；
 *   · 0 候选按后端 `reason` 走 `emptyReasonText` 四句不同文案，并给「改用手动添加」退路；
 *   · 加入带 `addedBy:'ai'` + `score`，跨库候选必须带 `sourceScope`。
 *
 * 2026-12-10（对齐 AI 分析）：查找改为**服务端后台 run**，本组件只负责
 * 「start → 轮询 status → 终态展示 → cancel」。组件卸载/切页**不再 abort** ——
 * 此前 `ctrl.abort()` 会让 25~35s 的深度查找随路由切换直接作废，回来什么都没有。
 * 打开方式由 `resume` 区分：`start` = 新一轮，`resume` = 恢复上次运行/结果。
 */

import { LLM_GATE_HINT } from '@/lib/aiSettingsUrl';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  addRefs,
  cancelFind,
  getFindStatus,
  saveFindSummary,
  startFind,
  type FindRunView,
  type RefSearchCall,
  GovernanceApiError,
  type RefCandidate,
  type Visibility,
} from '@/api/governanceApi';
import type { RefSearchResultDto } from '@/api/governanceContract';
import { AiProcessPanel, emptyReasonText, type AiProcessContext } from './AiProcessPanel';

const DEFAULT_CHECK_SCORE = 0.6;

const VIS_TEXT: Record<Visibility, string> = {
  full: '语义+全文',
  'fts-only': '仅全文',
  hidden: '不可检索',
};

const VIS_CLASS: Record<Visibility, string> = { full: 'full', 'fts-only': 'fts', hidden: 'hidden' };

export interface FindRefPanelProps {
  scope: string;
  eventId: string;
  canWrite: boolean;
  /** LLM 是否已配置（缺省 true）：false 时不自动发起查找，显示未配置原因并禁用重查按钮（不卡 loading，不锁停止） */
  llmReady?: boolean;
  context: AiProcessContext;
  /** 面板显隐（受控）：false 时不请求也不渲染 */
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /**
   * 打开方式（2026-12-10 后台化）：
   * · `false`（缺省）= 用户点了「AI 查找」→ 启动新一轮；
   * · `true` = 回到事件页 / 点「查看上次候选」→ 先读运行态，有结果就恢复，
   *   正在跑就接着轮询（不重复烧模型）。
   */
  resume?: boolean;
  /** 加入成功：父级做局部刷新，**不整页重载** */
  /**
   * 加入成功后回调。
   *
   * `summary` 一并带出（2026-11-19）：模型写的整体结论原本只活在面板内部，
   * 面板一关（`onOpenChange(false)` 卸载）就丢了 —— 用户看到的是"确认后总结消失"。
   * 交给父级保存，才能在收起态继续展示。
   */
  onAdded: (added: number, skipped: number, summary?: string, uncertainties?: string[]) => void;
  /**
   * 查找出结果时回调（**不论有没有候选**，2026-11-19）。
   *
   * 0 候选时用户点不了「加入」，若只在 `onAdded` 里保存，总结就永远落不了盘 ——
   * 而这正是「没找到」最需要被记住的场景（下次别再查一遍）。
   * `uncertainties`（判断不了的点）一并带出：收起态要能回看，不能只有总结一句话。
   */
  onSummary?: (summary: string, uncertainties?: string[]) => void;
  /** 失败 / 0 候选时的退路：收起面板并打开「＋ 添加」 */
  onSwitchToManual: () => void;
  /** 就近入口，跳 AI 设置「查找」分组（该分组当前无生效点，本面板是确定性检索） */
  onOpenSettings?: () => void;
  /** 状态回抛：供卡头 chip 显示「检索中 ◐ / N 篇候选」（I-15） */
  onStatus?: (info: { state: 'loading' | 'done' | 'error'; count: number }) => void;
}

/** 勾选键 = 源库 + group + name（跨库同名文档不能共用勾选态） */
const keyOf = (c: { scope?: string; group: string; name: string }): string =>
  `${c.scope ?? ''}\u0000${c.group}\u0000${c.name}`;

function defaultPicked(cands: RefCandidate[], autoAdded?: string[]): Set<string> {
  // 自动触发已加入的候选不再默认勾选（#140 症状 2）：它们已经在参考文档里，
  // 勾选只会让「加入」整批报「已存在」；行上另有「已加入」标记说明原因。
  const done = new Set(autoAdded ?? []);
  const rest = cands.filter((c) => !done.has(keyOf(c)));
  const allDeep = rest.length > 0 && rest.every((c) => c.origin === 'deep');
  if (allDeep) return new Set(rest.map(keyOf));
  return new Set(rest.filter((c) => c.score >= DEFAULT_CHECK_SCORE).map(keyOf));
}

function errorText(err: unknown): string {
  const code = err instanceof GovernanceApiError && err.code ? `[${err.code}] ` : '';
  return `${code}${(err as Error).message}`;
}

export function FindRefPanel(args: FindRefPanelProps): JSX.Element | null {
  const { scope, eventId, canWrite, llmReady = true, context, open, onOpenChange, resume = false } = args;
  const [state, setState] = useState<'loading' | 'done' | 'error'>('loading');
  const [result, setResult] = useState<RefSearchResultDto | null>(null);
  const [error, setError] = useState('');
  const [submitError, setSubmitError] = useState('');
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [submitting, setSubmitting] = useState(false);
  /** 只有模型通道（REQ-20261118-004）：不再有快速/深度切换 */
  const mode = 'deep' as const;
  const [stopped, setStopped] = useState(false);
  /** 已点「停止」、等服务端收尾：期间不让「重新查找」抢跑 */
  const [stopping, setStopping] = useState(false);
  /** 恢复时没有历史候选（旧版本只存了总结）：给「重新查找」退路，不偷偷重跑 */
  const [noStored, setNoStored] = useState(false);
  /**
   * 运行中的工具调用（2026-12-10）：改由服务端 `.find.json` 的步骤快照驱动。
   * 终态时回退到 `result.steps`（服务端聚合好的那份）。
   */
  const [liveCalls, setLiveCalls] = useState<RefSearchCall[]>([]);
  /**
   * 总结的落盘状态（2026-11-19）：失败被静默吞掉时用户无法判断"到底存没存"。
   * 2026-12-10 起服务端在终态自动落盘，这里显示的是**服务端**的结果。
   */
  const [summarySave, setSummarySave] = useState<
    { state: 'idle' } | { state: 'saving' } | { state: 'saved'; at: string } | { state: 'error'; message: string }
  >({ state: 'idle' });

  /** 卸载后不再 setState（轮询是异步的，切页时正好有响应在路上） */
  const aliveRef = useRef(true);
  const pollRef = useRef<number | null>(null);
  /**
   * 代次（2026-12-10）：切事件 / 重开面板 / StrictMode 双跑时，旧请求的迟到响应
   * 不得覆盖新一轮 —— 每轮 start/restore 递增，cleanup 也递增。
   */
  const seqRef = useRef(0);
  /** 同一轮终态只通知父级一次（resume 与轮询可能各触发一次） */
  const notifiedRunRef = useRef<string | null>(null);
  /** 父级回调放进 ref：避免其身份变化让 start/restore 重建、把轮询打断 */
  const onSummaryRef = useRef(args.onSummary);
  onSummaryRef.current = args.onSummary;

  const stopPolling = useCallback((): void => {
    if (pollRef.current !== null) {
      window.clearInterval(pollRef.current);
      pollRef.current = null;
    }
  }, []);

  /**
   * 应用一次服务端运行态；返回是否已到终态。
   *
   * · `running` → 继续轮询；
   * · `ready` → 展示候选（`result.steps` 由服务端合并，见 find-store 的说明）；
   * · `cancelled` → 走「已停止」分支；
   * · `failed` → 错误分支（含 `FIND_INTERRUPTED` 这类重启中断）。
   */
  const applyView = useCallback((view: FindRunView): boolean => {
    if (!aliveRef.current) return true;
    setLiveCalls(view.steps.flatMap((s) => s.calls ?? []));
    if (view.status === 'running') {
      setState('loading');
      return false;
    }
    if (view.status === 'ready') {
      /*
       * ready 但 result 缺失：旧版本只存了总结 / 结果文件损坏。
       * 不能当成"没有命中"（空态文案会说"没找到"），走「无可恢复候选」分支。
       */
      if (!view.result) {
        setNoStored(true);
        setResult(null);
        setPicked(new Set());
        setStopping(false);
        setState('done');
        return true;
      }
      const r = view.result;
      setResult(r);
      setPicked(defaultPicked(r.candidates, r.autoAdded));
      setState('done');
      setStopped(false);
      setStopping(false);
      setNoStored(false);
      setSummarySave(
        view.summarySaveError
          ? { state: 'error', message: view.summarySaveError }
          : view.summarySavedAt
            ? { state: 'saved', at: new Date(view.summarySavedAt).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' }) }
            : { state: 'idle' },
      );
      // 服务端已落盘；这里只把结论同步给父级（收起态要能回看）
      if (r.summary && notifiedRunRef.current !== view.runId) {
        notifiedRunRef.current = view.runId;
        onSummaryRef.current?.(r.summary, r.uncertainties);
      }
      return true;
    }
    if (view.status === 'cancelled') {
      setStopped(true);
      setStopping(false);
      setResult(null);
      setPicked(new Set());
      setState('done');
      return true;
    }
    setStopping(false);
    setError(view.error?.message ?? '查找失败');
    setState('error');
    return true;
  }, []);

  /** 轮询运行态：单次失败不打断（下一拍继续），终态即停 */
  const beginPolling = useCallback((s: string, id: string): void => {
    stopPolling();
    const seq = seqRef.current;
    /** 防重叠：请求比 1.5s 慢时不叠加；连续失败 10 次（≈15s）才报错，不无限转圈 */
    let inFlight = false;
    let failures = 0;
    const tick = async (): Promise<void> => {
      if (inFlight) return;
      inFlight = true;
      try {
        const r = await getFindStatus(s, id);
        if (!aliveRef.current || seq !== seqRef.current) return;
        failures = 0;
        if (!r.find) {
          // 运行态文件被删（事件被删 / 目录被清）：停止轮询并如实报错，不无限转圈
          stopPolling();
          setError('查找运行态已丢失（事件可能已被删除），请重新查找');
          setState('error');
          return;
        }
        if (applyView(r.find)) stopPolling();
      } catch {
        failures += 1;
        if (failures >= 10 && aliveRef.current && seq === seqRef.current) {
          stopPolling();
          setError('无法连接服务，查找状态未知；请稍后重试');
          setState('error');
        }
      } finally {
        inFlight = false;
      }
    };
    void tick();
    pollRef.current = window.setInterval(() => { void tick(); }, 1_500);
  }, [applyView, stopPolling]);

  /** 启动新一轮（服务端有在跑会复用，不重复烧模型） */
  const start = useCallback(async (): Promise<void> => {
    stopPolling();
    if (!llmReady) { setState('error'); setError(LLM_GATE_HINT); return; }
    const seq = ++seqRef.current;
    setState('loading');
    setError('');
    setSubmitError('');
    setStopped(false);
    setStopping(false);
    setNoStored(false);
    setResult(null);
    setPicked(new Set());
    setLiveCalls([]);
    setSummarySave({ state: 'idle' });
    try {
      const r = await startFind(scope, eventId);
      if (!aliveRef.current || seq !== seqRef.current) return;
      if (r.find) applyView(r.find);
      beginPolling(scope, eventId);
    } catch (err) {
      if (!aliveRef.current || seq !== seqRef.current) return;
      setError(errorText(err));
      setState('error');
    }
  }, [scope, eventId, llmReady, applyView, beginPolling, stopPolling]);

  /** 恢复：先读运行态；没有记录时给出可操作的退路，而不是直接重跑 */
  const restore = useCallback(async (): Promise<void> => {
    stopPolling();
    const seq = ++seqRef.current;
    setState('loading');
    setError('');
    setSubmitError('');
    setStopped(false);
    setStopping(false);
    setNoStored(false);
    try {
      const r = await getFindStatus(scope, eventId);
      if (!aliveRef.current || seq !== seqRef.current) return;
      if (!r.find) {
        setNoStored(true);
        setState('done');
        return;
      }
      if (!applyView(r.find)) beginPolling(scope, eventId);
    } catch (err) {
      if (!aliveRef.current || seq !== seqRef.current) return;
      setError(errorText(err));
      setState('error');
    }
  }, [scope, eventId, applyView, beginPolling, stopPolling]);

  useEffect(() => {
    aliveRef.current = true;
    if (!open) return () => { stopPolling(); };
    // 未配置 LLM：不自动发起也不停在 loading 转圈（不放入依赖数组以免中途打断在途轮询）；llmReady 恢复后「重试/重新查找」即可用
    if (!llmReady) {
      setState('error');
      setError(LLM_GATE_HINT);
      return () => { stopPolling(); };
    }
    if (resume) void restore();
    else void start();
    /*
     * 只清轮询，**不 cancel 服务端 run**：关闭面板 / 切页 / 切事件都不该打断查找。
     * 这是 2026-12-10 后台化的核心 —— 此前 cleanup 里的 `ctrl.abort()` 会把
     * 25~35s 的深度查找直接掐死，回到页面什么都没有。
     */
    return () => {
      aliveRef.current = false;
      seqRef.current += 1;
      stopPolling();
    };
  }, [open, resume, start, restore, stopPolling]);

  /** 停止 = 服务端 cancel（幂等）；终态由后台任务落盘，轮询看到 cancelled 即收尾 */
  const stop = (): void => {
    const seq = seqRef.current;
    setStopping(true);
    void cancelFind(scope, eventId)
      .then((r) => {
        if (!aliveRef.current || seq !== seqRef.current) return;
        if (r.find) {
          if (applyView(r.find)) stopPolling();
          else beginPolling(scope, eventId);
        }
      })
      .catch(() => {
        // 取消失败不谎称已停：交给轮询反映真实状态
        if (aliveRef.current) setStopping(false);
      });
  };

  const toggle = (c: RefCandidate): void => {
    const key = keyOf(c);
    setPicked((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const candidates = useMemo(() => result?.candidates ?? [], [result]);
  /** 自动触发已加入的候选键（#140）：行上标「已加入」、勾选禁用 */
  const autoAddedSet = useMemo(() => new Set(result?.autoAdded ?? []), [result]);
  useEffect(() => {
    args.onStatus?.({ state, count: candidates.length });
  }, [state, candidates.length]);
  const multiScope = (result?.targets?.length ?? 1) > 1;
  /**
   * 实际检索范围（2026-11-25，与 `ki_recall` 的 `scopesUsed` 同口径）。
   *
   * `targets` 只是默认范围；模型可能按问题换库，这里如实展示它真正查过哪些库，
   * 并在"超出默认"时点明，避免用户以为只查了事件所在库。
   */
  const scopesUsed = result?.scopesUsed ?? [];
  const scopesCrossed = scopesUsed.some((s) => !(result?.targets ?? []).includes(s));
  const pickedDocs = candidates.filter((c) => picked.has(keyOf(c)));
  const isDeepResult = candidates.length > 0 && candidates.every((c) => c.origin === 'deep');

  /**
   * 固定本次结论（手动按钮 + 出结果自动各调一次，幂等）。
   *
   * 为什么要有手动入口：0 候选时底栏只有一个「取消」，用户找不到"确认"——
   * 而"这次查了什么、为什么没有"恰恰是最该留下的信息。
   */
  const fixSummary = (summary: string, uncertainties?: string[]): Promise<boolean> => {
    args.onSummary?.(summary, uncertainties);
    setSummarySave({ state: 'saving' });
    return saveFindSummary(scope, eventId, summary, uncertainties)
      .then(() => {
        setSummarySave({ state: 'saved', at: new Date().toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' }) });
        return true;
      })
      .catch((err: unknown) => {
        setSummarySave({ state: 'error', message: err instanceof Error ? err.message : String(err) });
        return false;
      });
  };

  /**
   * 底栏主按钮：
   * · 有勾选 → 加入这些候选（写引用记录，总结随 `onAdded` 交给父级保存）
   * · 无勾选（含 0 候选）→ **只确认并固定本次结论**，不写引用记录（2026-11-19）
   *
   * 为什么允许"0 选择也确认"：AI 查找的价值不只在"加了哪几篇"，
   * 「查了什么、为什么没找到」同样要能落盘；原先 0 选中时按钮叫「未选择」且禁用，
   * 用户只剩「取消」一条路，等于否认这次查找发生过。
   */
  const submit = async (): Promise<void> => {
    setSubmitError('');
    if (pickedDocs.length === 0) {
      // 自动固定已成功 / 正在进行的直接收起；还没开始或失败过就当场再试一次 ——
      // 失败时**不关面板**，把「总结未能固定」留在原地（fail-loud，不假装存好了）
      const summary = result?.summary;
      if (summary && (summarySave.state === 'idle' || summarySave.state === 'error')) {
        const ok = await fixSummary(summary, result?.uncertainties);
        if (!ok) return;
      }
      onOpenChange(false);
      return;
    }
    setSubmitting(true);
    try {
      const r = await addRefs(
        scope,
        eventId,
        pickedDocs.map((c) => ({
          ...(c.scope && c.scope !== scope ? { sourceScope: c.scope } : {}),
          group: c.group,
          name: c.name,
          score: c.score,
        })),
        'ai',
      );
      args.onAdded(r.added, r.skipped.length, result?.summary, result?.uncertainties);
      onOpenChange(false);
    } catch (err) {
      setSubmitError(errorText(err));
    } finally {
      setSubmitting(false);
    }
  };

  if (!open) return null;

  const primaryLabel = state === 'loading'
    ? '检索中…'
    : state === 'error'
      ? '不可用'
      : pickedDocs.length === 0
        ? '确认'
        : `加入所选 ${pickedDocs.length} 篇`;
  /** 0 选中也可点（只固定结论）；只读账号仍拦 —— 固定总结本身是写操作 */
  const primaryDisabled = state !== 'done' || submitting || !canWrite || noStored;

  return (
    <div className="gov-ai-embed gov-ai-embed--auto">
      <div className="gov-ai-embed__bar">
        <span className="gov-hint gov-ai-embed__barhint">
          {mode === 'deep'
            ? '深度查找会让模型多轮检索与读正文，耗时更长、产生更多模型调用；随时可停。'
            : '确定性检索：同一事件总能得到同一批候选，可复现。'}
        </span>
      </div>

      {state === 'loading' && mode === 'deep' ? (
        <div className="gov-hint" style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '6px 12px' }}>
          <span>
            {stopping
              ? '正在停止本次查找…'
              : '正在深度查找（模型多轮检索，最长按「AI 设置 → AI 查找 → 单次运行超时」设置；同一事件会排队，离开本页不会中断）…'}
          </span>
          <button
            type="button"
            className="gov-btn gov-btn--ghost gov-btn--sm"
            disabled={stopping}
            onClick={stop}
          >
            {stopping ? '停止中…' : '停止'}
          </button>
        </div>
      ) : null}

      {stopped ? (
        <p className="gov-hint" style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '6px 12px' }}>
          <span>已停止本次查找。</span>
          <button
            type="button"
            className="gov-btn gov-btn--ghost gov-btn--sm"
            disabled={stopping || !llmReady}
            title={!llmReady ? LLM_GATE_HINT : undefined}
            onClick={() => void start()}
          >
            重新查找
          </button>
        </p>
      ) : null}

      {noStored ? (
        <p className="gov-hint" style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '6px 12px' }}>
          <span>没有可恢复的候选（可能来自旧版本或结果文件损坏），请重新查找。</span>
          <button type="button" className="gov-btn gov-btn--ghost gov-btn--sm" disabled={!llmReady} title={!llmReady ? LLM_GATE_HINT : undefined} onClick={() => void start()}>
            重新查找
          </button>
        </p>
      ) : null}

      {state === 'error' ? (
        <div className="gov-ai-error">
          <span>{error}</span>
          <div className="gov-ai-error__actions">
            <button type="button" className="gov-btn gov-btn--ghost gov-btn--sm" disabled={!llmReady} title={!llmReady ? LLM_GATE_HINT : undefined} onClick={() => void start()}>
              重试
            </button>
            <button type="button" className="gov-btn gov-btn--ghost gov-btn--sm" onClick={args.onSwitchToManual}>
              改用手动添加
            </button>
          </div>
        </div>
      ) : (
        <AiProcessPanel
          state={state}
          steps={state === 'loading' && liveCalls.length > 0
            ? [{
              name: 'tools',
              ms: 0,
              metrics: { calls: liveCalls.length, ok: liveCalls.filter((c) => !c.note).length },
              calls: liveCalls,
            }]
            : (result?.steps ?? [])}
          durationMs={result?.durationMs ?? 0}
          candidateCount={candidates.length}
          {...(result?.reason ? { reason: result.reason } : {})}
          {...(result?.mode ? { mode: result.mode } : {})}
          {...(result?.degradedReason ? { degradedReason: result.degradedReason } : {})}
          {...(result?.skippedTargets ? { skippedTargets: result.skippedTargets } : {})}
          {...(result?.targetErrors ? { targetErrors: result.targetErrors } : {})}
          {...(result?.partial ? { partial: result.partial } : {})}
          {...(result?.unconfirmedCount !== undefined ? { unconfirmedCount: result.unconfirmedCount } : {})}
          {...(result?.parsed !== undefined ? { parsed: result.parsed } : {})}
          {...(result?.unconfirmed ? { unconfirmed: result.unconfirmed } : {})}
          context={context}
        />
      )}

      {/*
        查找总结（2026-11-19）：与 `ki_recall` 的 `summary` 同源 —— 模型在给出候选前，
        本来就要写「最该先读什么 + 为什么」；MCP 侧一直在展示，面板侧此前丢掉了。
        配色刻意与「AI 分析」的紫色结论卡区分（这里用品牌绿）。
      */}
      {state === 'done' && result?.summary ? (
        <div className="gov-ai-final gov-ai-final--find">
          <div className="gov-ai-final__head">查找总结</div>
          <p className="gov-ai-final__text">{result.summary}</p>
          {result.uncertainties && result.uncertainties.length > 0 ? (
            <div className="gov-ai-final__uncertain">
              <div className="gov-ai-final__uncertain-head">判断不了的点 · {result.uncertainties.length}</div>
              <ul className="gov-ai-final__uncertain-list">
                {result.uncertainties.map((u, i) => (
                  <li key={i}>{u}</li>
                ))}
              </ul>
            </div>
          ) : null}
          {/*
            总结与候选不一致时要说清原因（2026-11-19 实测）：模型可能在 summary 里写
            「可采纳 N 篇」，但那几篇没读全正文、被「必须读正文」规则剔除 —— 用户看到
            「说有一篇、列表却是空的」会以为是 bug。这里如实交代差在哪。
          */}
          <p className="gov-ai-final__save" data-state={summarySave.state}>
            {summarySave.state === 'saving' ? '正在固定这份总结…' : null}
            {summarySave.state === 'saved' ? `总结已固定 · ${summarySave.at}（刷新后仍在）` : null}
            {summarySave.state === 'error' ? `总结未能固定：${summarySave.message}（若为 404，请先重启 daemon）` : null}
            {summarySave.state === 'idle' ? '总结由服务端在出结果时自动固定' : null}
          </p>
          {candidates.length === 0 && result.droppedCount ? (
            <p className="gov-ai-final__warn">
              模型提到 {result.droppedCount} 篇，但未读全正文（或与已读清单重复），按「必须读正文」规则未列入候选。
            </p>
          ) : null}
        </div>
      ) : null}

      {state === 'done' && scopesUsed.length > 0 ? (
        <p className="gov-hint" style={{ padding: '6px 12px' }}>
          实际检索范围：<b>{scopesUsed.join('、')}</b>
          {scopesCrossed
            ? `（默认是 ${(result?.targets ?? []).join('、')}，AI 按问题自行扩大）`
            : ''}
        </p>
      ) : null}

      {state === 'done' && candidates.length > 0 ? (
        <>
          <div className="gov-cand-list gov-cand-list--embed">
            {candidates.map((c) => {
              const key = keyOf(c);
              const checked = picked.has(key);
              const autoAdded = autoAddedSet.has(key);
              return (
                <label key={key} className="gov-cand gov-cand--ai">
                  <input type="checkbox" checked={checked || autoAdded} disabled={autoAdded} onChange={() => toggle(c)} />
                  <span>
                    <span className="gov-cand__name">{c.name}</span>
                    <span className="gov-cand__meta">
                      {autoAdded ? <b style={{ color: 'var(--gov-ok, #2e7d32)' }}>已加入 · </b> : ''}
                      {multiScope ? `${c.scope} · ` : ''}
                      {c.group}
                      {' · '}
                      <span className={`gov-vis gov-vis--${VIS_CLASS[c.visibility]}`}>
                        <span className="gov-vis__dot" />
                        {VIS_TEXT[c.visibility]}
                      </span>
                      {c.chunkHits > 1 ? ` · ${c.chunkHits} 处命中` : ''}
                      {multiScope && c.rankInScope !== undefined ? ` · 库内 #${c.rankInScope}` : ''}
                      {candidates.length === 1 ? ' · 唯一命中' : ''}
                    </span>
                    <p className="gov-cand__why">{c.why}</p>
                    {/*
                      「不可检索」只压检索 / 知识树列表，按 Group + 名称仍可读（2026-12-14）：
                      因此不再禁用勾选 —— 只能提示"搜不到但可读"，不能说"加入后 AI 也读不到"。
                    */}
                    {c.visibilityReason ? (
                      <p className="gov-cand__why">
                        当前不可检索（事件 #{c.visibilityReason.shortId}
                        {c.visibilityReason.kind === 'event-closed' ? ' 已收口' : ' 进行中'}）：
                        检索搜不到，按名仍可读
                      </p>
                    ) : null}
                  </span>
                  <span className={`gov-cand__score${c.weak ? ' gov-cand__score--weak' : ''}`}>
                    {c.score.toFixed(2)}
                  </span>
                </label>
              );
            })}
          </div>
          <p className="gov-hint" style={{ padding: '0 12px' }}>
            {autoAddedSet.size > 0
              ? `前 ${autoAddedSet.size} 篇已自动加入参考文档（置灰不可再选）；其余为本次候选，分数是它在该库内最后一次检索的命中分，0 不代表无关。`
              : isDeepResult
                ? '深度查找已按模型给出的顺序列出，默认全部勾选；分数是它在该库内最后一次检索的命中分，0 不代表无关。'
                : '默认只勾选高相关项；分数是本批次内的相对分位（最高 1.00、最低 0.00），不是绝对相似度。'}
          </p>
        </>
      ) : null}

      {/* 「已停止」不是「没有命中」：停止后不要弹四态空文案，只留上面的「重新查找」 */}
      {state === 'done' && candidates.length === 0 && !stopped && !noStored ? (
        <p className="gov-hint" style={{ padding: '6px 12px' }}>
          {emptyReasonText(result?.reason, context)}
          {' '}
          <button type="button" className="gov-btn gov-btn--ghost gov-btn--sm" onClick={args.onSwitchToManual}>
            改用手动添加
          </button>
        </p>
      ) : null}

      {submitError ? <span className="gov-error">{submitError}</span> : null}
      {state === 'done' && !canWrite ? (
        <span className="gov-hint" style={{ padding: '0 12px' }}>当前账号为只读，只能查看候选；加入与固定总结都需要写权限。</span>
      ) : null}

      <div className="gov-ai-embed__foot">
        <span className="gov-ai-embed__stat">加入后只写引用记录，不改这些文档的分类与可见性</span>
        <span style={{ flex: 1 }} />
        {args.onOpenSettings ? (
          <button type="button" className="gov-btn gov-btn--ghost gov-btn--sm" onClick={args.onOpenSettings}>
            ⚙ 提示词设置
          </button>
        ) : null}
        {state === 'done' && result?.summary && summarySave.state !== 'saved' ? (
          <button
            type="button"
            className="gov-btn gov-btn--ghost gov-btn--sm"
            disabled={summarySave.state === 'saving'}
            onClick={() => { if (result.summary) void fixSummary(result.summary, result.uncertainties); }}
          >
            {summarySave.state === 'saving' ? '固定中…' : '固定总结'}
          </button>
        ) : null}
        <button
          type="button"
          className="gov-btn gov-btn--sm"
          onClick={() => {
            /*
             * 「取消」= 放弃这次查找（与后台化前的语义一致）：先服务端 cancel 再关面板。
             * 切页 / 切事件走的是卸载路径，**不**经过这里，所以不会被取消。
             */
            if (state === 'loading') stop();
            onOpenChange(false);
          }}
        >
          取消
        </button>
        <button
          type="button"
          className="gov-btn gov-btn--sm gov-btn--primary"
          disabled={primaryDisabled}
          title={!canWrite ? '需要写权限' : undefined}
          onClick={() => void submit()}
        >
          {submitting ? '加入中…' : primaryLabel}
        </button>
      </div>
    </div>
  );
}
