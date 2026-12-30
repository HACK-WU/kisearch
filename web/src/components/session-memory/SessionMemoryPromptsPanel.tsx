/**
 * SessionMemoryPromptsPanel.tsx —— 「AI 设置 → 会话记忆」容器：拉取 / 保存（CAS）/ 预览
 *
 * 只做三件事，呈现全部交给 `SessionMemoryPromptsView`：
 *   1. `GET /api/session-memory/prompts` 拉三步模板（全局一份，与顶部 scope 无关）；
 *   2. `PUT …/:step` 保存 / 恢复默认 / 回退版本 —— **先本地校验再发**（无效模板不得覆盖生效版本），
 *      冲突（409 PROMPT_CONFLICT）时重新拉取并提示，**不重试、不静默覆盖**；
 *   3. `POST …/:step/preview` 组装预览 —— 服务端拼 system + user，**不发送模型请求**。
 *
 * 另挂一张独立卡片 `SessionMemoryConsentPanel`（库级开关，按 scope 生效），插在三张步骤卡之上；
 * 它自己取数与鉴权，提示词读取中 / 失败时也照常渲染。
 *
 * 只读：`readOnly` 为真时呈现层不渲染任何写控件（真 disabled / readOnly）；后端 PUT 仍按
 * `ops.write` 403 兜底（与其它全局 AI 配置一致）。
 */

import { useEffect, useRef, useState, type JSX } from 'react';

import {
  SessionMemoryApiError,
  fetchSessionPrompts,
  previewSessionPrompt,
  trialSessionPrompt,
  saveSessionPrompt,
} from '@/api/sessionMemoryApi';
import { Notice } from '@/components/Notice';
import { toast } from '@/components/Toast';
import {
  STEP_META,
  STEP_ORDER,
  changeForSave,
  createPromptsState,
  draftForPreview,
  isStepDirty,
  promptsReducer,
  toPreviewValues,
  validateTemplate,
  type PreviewState,
  type PromptViews,
  type PromptsAction,
  type PromptsState,
  type StepKey,
} from '@/lib/sessionPrompts';

import type { ConsentMode } from '@/lib/sessionConsent';
import { SessionMemoryConsentPanel } from './SessionMemoryConsentPanel';
import { SessionMemorySettingsPanel } from './SessionMemorySettingsPanel';
import { SessionMemoryPromptsView } from './SessionMemoryPromptsView';
import '@/styles/session-memory-prompts.css';

export interface SessionMemoryPromptsPanelProps {
  /** 只读（无 `ops.write` 或鉴权未就绪）：只能看，不能写 */
  readOnly: boolean;
}

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export function SessionMemoryPromptsPanel({ readOnly }: SessionMemoryPromptsPanelProps): JSX.Element {
  const [views, setViews] = useState<PromptViews | null>(null);
  const [ui, setUi] = useState<PromptsState | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [conflict, setConflict] = useState<string | null>(null);
  const [preview, setPreview] = useState<PreviewState | null>(null);
  /** 当前库已保存档位（未知为 null）：由「当前库会话记忆」卡上报，供「查看流程」的初始预览与「当前」标签 */
  const [consentMode, setConsentMode] = useState<ConsentMode | null>(null);

  const viewsRef = useRef<PromptViews | null>(null);
  viewsRef.current = views;
  const previewTimer = useRef<number | null>(null);
  const previewSeq = useRef(0);

  const dispatch = (action: PromptsAction): void => {
    setUi((prev) => (prev ? promptsReducer(prev, action) : prev));
  };

  /**
   * @param keepDrafts true = 只把「本来没有未保存改动」的步骤对齐到新版本，脏草稿原样保留
   *                   （CAS 冲突后必须这样，否则用户刚写的模板会被静默冲掉）
   */
  const reload = async (keepDrafts: boolean): Promise<void> => {
    setLoading(true);
    try {
      const fresh = await fetchSessionPrompts();
      const prevViews = viewsRef.current;
      viewsRef.current = fresh;
      setViews(fresh);
      setUi((prev) => {
        if (!prev) return createPromptsState(fresh);
        let next = prev;
        for (const step of STEP_ORDER) {
          const keep = keepDrafts && !!prevViews && isStepDirty(prev, prevViews, step);
          if (!keep) next = promptsReducer(next, { type: 'loadDraft', step, text: fresh[step].text });
        }
        return next;
      });
      setLoadError(null);
    } catch (err) {
      setLoadError(message(err));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void reload(false);
    return () => {
      if (previewTimer.current !== null) window.clearTimeout(previewTimer.current);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const applySaved = (step: StepKey, next: PromptViews[StepKey]): void => {
    viewsRef.current = viewsRef.current ? { ...viewsRef.current, [step]: next } : null;
    setViews((prev) => (prev ? { ...prev, [step]: next } : prev));
    dispatch({ type: 'loadDraft', step, text: next.text });
  };

  const handleSave = async (step: StepKey): Promise<void> => {
    const current = viewsRef.current;
    if (!current || !ui || readOnly) return;
    const view = current[step];
    const draft = ui.drafts[step];
    // R10：无效模板不得覆盖生效版本 —— 前端先拦下并说明原因，不发 PUT
    const invalid = validateTemplate(draft, view.vars);
    if (invalid) {
      toast.push({ tone: 'danger', text: `未保存：${invalid}`, autoDismiss: false });
      return;
    }
    if (draft === view.text) return;
    setBusy(true);
    try {
      const { prompt } = await saveSessionPrompt(step, view.revision, changeForSave(view, draft));
      applySaved(step, prompt);
      setConflict(null);
      toast.push({
        tone: 'success',
        text: `「${STEP_META[step].title}」已保存，下一次对应调用生效`,
        autoDismiss: true,
      });
    } catch (err) {
      if (err instanceof SessionMemoryApiError && err.code === 'PROMPT_CONFLICT') {
        setConflict(
          `「${STEP_META[step].title}」已被其他会话修改（本次基于 r${view.revision}）。已重新拉取最新版本，` +
            '你的草稿仍然保留；请先在「版本记录」核对，再决定是否保存。',
        );
        await reload(true);
      } else {
        toast.push({ tone: 'danger', text: `保存失败：${message(err)}`, autoDismiss: false });
      }
    } finally {
      setBusy(false);
    }
  };

  const handleRestoreVersion = async (step: StepKey, revision: number): Promise<void> => {
    const current = viewsRef.current;
    if (!current || readOnly) return;
    const view = current[step];
    setBusy(true);
    try {
      const { prompt } = await saveSessionPrompt(step, view.revision, { restore: revision });
      applySaved(step, prompt);
      setConflict(null);
      toast.push({
        tone: 'success',
        text: `「${STEP_META[step].title}」已回退到 r${revision}，下一次对应调用生效`,
        autoDismiss: true,
      });
    } catch (err) {
      if (err instanceof SessionMemoryApiError && err.code === 'PROMPT_CONFLICT') {
        setConflict(
          `「${STEP_META[step].title}」已被其他会话修改（本次基于 r${view.revision}）。已重新拉取最新版本，回退未执行。`,
        );
        await reload(true);
      } else {
        toast.push({ tone: 'danger', text: `回退失败：${message(err)}`, autoDismiss: false });
      }
    } finally {
      setBusy(false);
    }
  };

  const runPreview = async (step: StepKey, inputs: string[], draft: string): Promise<void> => {
    const current = viewsRef.current;
    if (!current) return;
    const seq = ++previewSeq.current;
    try {
      const res = await previewSessionPrompt(
        step,
        toPreviewValues(current[step].vars, inputs),
        draftForPreview(current[step], draft),
      );
      if (seq !== previewSeq.current) return;
      setPreview((prev) =>
        prev && prev.step === step
          ? { ...prev, loading: false, error: null, system: res.system, user: res.user, revision: res.revision }
          : prev,
      );
    } catch (err) {
      if (seq !== previewSeq.current) return;
      setPreview((prev) => (prev && prev.step === step ? { ...prev, loading: false, error: message(err) } : prev));
    }
  };

  const handlePreview = (step: StepKey, inputs: string[]): void => {
    const current = viewsRef.current;
    if (!current || !ui) return;
    const view = current[step];
    const draft = readOnly ? view.text : ui.drafts[step];
    const invalid = validateTemplate(draft, view.vars);
    if (invalid) {
      setPreview((prev) => (prev ? { ...prev, loading: false, error: invalid } : prev));
      toast.push({ tone: 'warn', text: invalid, autoDismiss: true });
      return;
    }
    const first = preview === null;
    setPreview((prev) => ({
      step,
      inputs,
      loading: true,
      error: null,
      system: prev && prev.step === step ? prev.system : '',
      user: prev && prev.step === step ? prev.user : '',
      revision: prev && prev.step === step ? prev.revision : null,
    }));
    if (previewTimer.current !== null) window.clearTimeout(previewTimer.current);
    if (first) {
      void runPreview(step, inputs, draft);
      return;
    }
    // 改输入时防抖：每次按键都打一次预览会把服务端打满，且旧响应会盖掉新结果
    previewTimer.current = window.setTimeout(() => {
      previewTimer.current = null;
      void runPreview(step, inputs, draft);
    }, 250);
  };

  const handlePreviewClose = (): void => {
    if (previewTimer.current !== null) {
      window.clearTimeout(previewTimer.current);
      previewTimer.current = null;
    }
    previewSeq.current += 1;
    setPreview(null);
  };

  /** 提示词未就绪时的状态块；开关卡始终由 View 的 `beforeSteps` 单点挂载（不再早退另挂一份） */
  const ready = views !== null && ui !== null;
  const statusSlot = ready ? null : loading ? (
    <p className="smp-status">读取会话记忆提示词…</p>
  ) : (
    <Notice tone="danger" title="读取会话记忆提示词失败" className="smp-notice">
      {loadError ?? '未知错误'}
      <div className="smp-notice__actions">
        <button type="button" className="ki-btn ki-btn--secondary ki-btn--small" onClick={() => void reload(false)}>
          重试
        </button>
      </div>
    </Notice>
  );

  return (
    <>
      {conflict ? (
        <Notice tone="warn" title="保存冲突" className="smp-notice" onClose={() => setConflict(null)} closeLabel="关闭冲突提示">
          {conflict}
        </Notice>
      ) : null}
      {ready && loadError ? (
        <Notice tone="warn" title="刷新失败（显示的是上次读取到的版本）" className="smp-notice">
          {loadError}
        </Notice>
      ) : null}
      <SessionMemoryPromptsView
        views={views}
        state={ui}
        statusSlot={statusSlot}
        readOnly={readOnly}
        busy={busy}
        consentMode={consentMode}
        beforeSteps={
          <>
            <SessionMemorySettingsPanel readOnly={readOnly} />
            <SessionMemoryConsentPanel onSavedModeChange={setConsentMode} />
          </>
        }
        onSelect={(step) => dispatch({ type: 'select', step })}
        onDraft={(step, text) => dispatch({ type: 'draft', step, text })}
        onLoadDraft={(step, text) => dispatch({ type: 'loadDraft', step, text })}
        onChoose={(step, index) => dispatch({ type: 'choose', step, index })}
        onSave={(step) => void handleSave(step)}
        onRestoreVersion={(step, revision) => void handleRestoreVersion(step, revision)}
        preview={preview}
        onTrial={trialSessionPrompt}
        onPreview={handlePreview}
        onPreviewClose={handlePreviewClose}
      />
    </>
  );
}
