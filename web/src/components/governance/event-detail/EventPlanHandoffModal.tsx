/**
 * 交接摘要弹窗：覆盖整个计划、不受界面筛选影响。
 *
 * 复制走项目既有 `lib/clipboard.ts`（带非安全上下文回退）；两者都失败时**选中正文**
 * 并给出可见提示 —— 静默失败等于点了没反应。
 */
import { useEffect, useRef, useState } from 'react';
import { copyText } from '@/lib/clipboard';
import type { EventPlanViewDto } from '@/api/governanceContract';
import { buildHandoffText } from '@/lib/eventPlanModel';
import { PlanIcon } from './eventPlanIcons';

export interface EventPlanHandoffModalProps {
  plan: EventPlanViewDto;
  header: { title: string; stage: string };
  onClose: () => void;
}

export function EventPlanHandoffModal({ plan, header, onClose }: EventPlanHandoffModalProps): JSX.Element {
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState('');
  const memoRef = useRef<HTMLPreElement | null>(null);
  const text = buildHandoffText(plan, header);

  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') onClose();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [onClose]);

  const copy = async (): Promise<void> => {
    try {
      await copyText(text);
      setCopied(true);
      setError('');
    } catch {
      // 复制失败：选中正文让用户手动复制，不静默
      const node = memoRef.current;
      if (node) {
        const range = document.createRange();
        range.selectNodeContents(node);
        const selection = window.getSelection();
        selection?.removeAllRanges();
        selection?.addRange(range);
      }
      setError('浏览器未能复制，已选中正文，请手动复制');
    }
  };

  return (
    <div
      className="gov-modal-mask"
      onClick={(e) => { if (e.target === e.currentTarget) onClose(); }}
    >
      <div className="gov-modal gov-modal--wide" role="dialog" aria-label="交接摘要">
        <div className="gov-modal__head gov-modal__head--stack">
          交接摘要
          <p className="gov-hint">包含整个计划，不受当前筛选影响。复制后可交给下一位执行人。</p>
        </div>
        <div className="gov-modal__body">
          <pre className="ep-memo" ref={memoRef}>{text}</pre>
        </div>
        <div className="gov-modal__foot">
          <span className="ep-error" role="alert">{error}</span>
          <button type="button" className="gov-btn gov-btn--sm" onClick={onClose}>关闭</button>
          <button type="button" className="gov-btn gov-btn--sm gov-btn--primary" onClick={() => void copy()}>
            <PlanIcon name="copy" className="ki-icon ki-icon--sm" />
            {copied ? '已复制' : '复制摘要'}
          </button>
        </div>
      </div>
    </div>
  );
}
