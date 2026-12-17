/**
 * 顶栏「AI 沉淀」的确认弹窗：填写补充提示词（可留空）后确认才开始沉淀。
 *
 * 三条口径（2026-12-17 用户拍板）：
 *   1. **不预填**：文本框初始为空，也不显示「留空 = 使用默认提示词」之类文案——
 *      留空就是不加任何补充要求；
 *   2. **补充，不互斥**：填入的内容只叠加在系统提示词之上，不替换系统提示词；
 *   3. **确认才执行**：取消 / Esc / 点遮罩都只关闭弹窗，不启动沉淀。
 *
 * 交互壳沿用同页已有的 gov-modal 系列样式（范例 AnalysisProposalModal），不另造一套。
 */
import { useEffect, useState } from 'react';

/** 与后端 SINK_EXTRA_PROMPT_MAX_CHARS / PROMPT_MAX_CHARS 同口径 */
export const SINK_EXTRA_PROMPT_MAX_CHARS = 4000;

export interface SinkPromptModalProps {
  /** 确认并开始：传入去首尾空白后的补充提示词（可为空串） */
  onConfirm: (extraPrompt: string) => void;
  onCancel: () => void;
}

export function SinkPromptModal({ onConfirm, onCancel }: SinkPromptModalProps): JSX.Element {
  const [text, setText] = useState('');

  // 危险/确认类动作的默认出口必须安全：Esc = 取消（沿用 AnalysisProposalModal 同款）
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') onCancel();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [onCancel]);

  const extraPrompt = text.trim();

  return (
    <div
      className="gov-modal-mask"
      onClick={(e) => { if (e.target === e.currentTarget) onCancel(); }}
    >
      <div className="gov-modal" role="dialog" aria-label="AI 沉淀 · 补充提示词">
        <div className="gov-modal__head">AI 沉淀 · 补充提示词</div>
        <div className="gov-modal__body">
          <label className="gov-field">
            <span>补充提示词（可留空）</span>
            <textarea
              className="gov-textarea"
              value={text}
              maxLength={SINK_EXTRA_PROMPT_MAX_CHARS}
              placeholder="给本次沉淀补充一段要求，例如「请重点核对登录链路」"
              onChange={(e) => setText(e.target.value)}
              autoFocus
            />
            <span className="gov-hint">
              补充要求会叠加在系统提示词之上，不替换系统提示词。
            </span>
          </label>
          <p className="gov-hint" aria-live="polite">
            {text.length} / {SINK_EXTRA_PROMPT_MAX_CHARS}
          </p>
        </div>
        <div className="gov-modal__foot">
          <button type="button" className="gov-btn gov-btn--sm" onClick={onCancel}>
            取消
          </button>
          <button
            type="button"
            className="gov-btn gov-btn--sm gov-btn--primary"
            onClick={() => onConfirm(extraPrompt)}
          >
            确认并开始
          </button>
        </div>
      </div>
    </div>
  );
}
