/**
 * IconTip.tsx —— 图标按钮的说明浮层（REQ-20261214-001 · 工作项 1）
 *
 * 为什么不复用对话侧的 `.ki-chat-src__pop` / `.ki-chat-ref-pop`：
 * 那两个是**内容型预览卡**（整块文本、贴 chip 定位、祖先是 overflow 容器）。
 * 这里要的是「按钮说明」：逃出表格 `overflow:hidden` 裁切、能翻上下、禁用给原因。
 * 视觉令牌仍沿用同一套（surface / border-strong / radius-sm / shadow-2 / 160ms）。
 *
 * 硬约束（改之前先看）：
 * · 必须 portal 到 body + `fixed`：行内 absolute 会被 `.ar-table{overflow:hidden}` 裁掉；
 * · z-index 1040：高于窄屏 AI 面板（1030）、低于全局 Toast（1100）；
 * · 触屏（`hover:none`）不显示，说明仍由按钮 `aria-label` 提供；
 * · 浮层不参与点击（`pointer-events:none`），移开 / Esc / 滚动即关。
 */
import {
  cloneElement,
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  type ReactElement,
} from 'react';
import { createPortal } from 'react-dom';

export interface IconTipProps {
  /** 动作名（第一行） */
  label: string;
  /** 一句说明（第二行） */
  detail?: string;
  /** 元信息（等宽小字，如「当前 main · 落后 3 个提交」） */
  hint?: string;
  /** 禁用原因：有值且 `disabled` 时替代 detail 并以告警色显示 */
  disabledReason?: string;
  disabled?: boolean;
  /** 触发元素（通常是 <button className="ar-iconbtn">） */
  children: ReactElement;
}

const HOVER_DELAY_MS = 160;
const GAP_PX = 8;
const VIEWPORT_MARGIN = 8;

type Placement = 'top' | 'bottom';

export function IconTip({
  label,
  detail,
  hint,
  disabledReason,
  disabled = false,
  children,
}: IconTipProps): JSX.Element {
  const id = useId();
  const wrapRef = useRef<HTMLSpanElement>(null);
  const tipRef = useRef<HTMLDivElement>(null);
  const timerRef = useRef<number | null>(null);
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState<{ top: number; left: number; placement: Placement } | null>(null);

  const clearTimer = useCallback((): void => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, []);
  const close = useCallback((): void => {
    clearTimer();
    setOpen(false);
  }, [clearTimer]);
  const scheduleOpen = useCallback((): void => {
    clearTimer();
    timerRef.current = window.setTimeout(() => setOpen(true), HOVER_DELAY_MS);
  }, [clearTimer]);
  const openNow = useCallback((): void => {
    clearTimer();
    setOpen(true);
  }, [clearTimer]);

  useEffect(() => () => clearTimer(), [clearTimer]);

  // 打开后按锚点与浮层实际尺寸定位（先隐藏渲染，量完再显示，避免闪一下）
  useEffect(() => {
    if (!open) return;
    const anchor = wrapRef.current?.getBoundingClientRect();
    const tip = tipRef.current?.getBoundingClientRect();
    if (!anchor || !tip) return;
    const spaceAbove = anchor.top;
    const spaceBelow = window.innerHeight - anchor.bottom;
    const placeTop = spaceAbove >= tip.height + GAP_PX + VIEWPORT_MARGIN || spaceAbove > spaceBelow;
    const top = placeTop ? anchor.top - tip.height - GAP_PX : anchor.bottom + GAP_PX;
    const maxLeft = window.innerWidth - tip.width - VIEWPORT_MARGIN;
    const left = Math.min(Math.max(anchor.left, VIEWPORT_MARGIN), Math.max(VIEWPORT_MARGIN, maxLeft));
    const placement: Placement = placeTop ? 'top' : 'bottom';
    setPos((prev) => (prev && prev.top === top && prev.left === left && prev.placement === placement
      ? prev
      : { top, left, placement }));
  }, [open, label, detail, hint, disabled, disabledReason]);

  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') close();
    };
    window.addEventListener('keydown', onKey, true);
    window.addEventListener('scroll', close, true);
    window.addEventListener('resize', close);
    return () => {
      window.removeEventListener('keydown', onKey, true);
      window.removeEventListener('scroll', close, true);
      window.removeEventListener('resize', close);
    };
  }, [open, close]);

  useEffect(() => {
    if (!open) setPos(null);
  }, [open]);

  const hoverCapable = (): boolean => (
    typeof window !== 'undefined' && !(window.matchMedia?.('(hover: none)').matches ?? false)
  );

  const showWarn = disabled && Boolean(disabledReason);
  const body = disabled ? (disabledReason ?? '当前不可用') : detail;

  const trigger = cloneElement(children as ReactElement<{ 'aria-describedby'?: string }>, {
    'aria-describedby': id,
  });

  return (
    <span
      className="ki-tip-trigger"
      ref={wrapRef}
      onMouseEnter={() => { if (hoverCapable()) scheduleOpen(); }}
      onMouseLeave={close}
      onFocusCapture={(event) => {
        const el = event.target as HTMLElement;
        if (typeof el.matches === 'function' && el.matches(':focus-visible')) openNow();
      }}
      onBlurCapture={close}
    >
      {trigger}
      {open && typeof document !== 'undefined'
        ? createPortal(
          <div
            className="ki-tip"
            id={id}
            role="tooltip"
            ref={tipRef}
            data-placement={pos?.placement ?? 'top'}
            style={{
              top: pos?.top ?? 0,
              left: pos?.left ?? 0,
              visibility: pos ? 'visible' : 'hidden',
            }}
          >
            <span className="ki-tip__title">{label}</span>
            {body ? <span className={showWarn ? 'ki-tip__warn' : 'ki-tip__detail'}>{body}</span> : null}
            {hint && !disabled ? <span className="ki-tip__hint">{hint}</span> : null}
          </div>,
          document.body,
        )
        : null}
    </span>
  );
}
