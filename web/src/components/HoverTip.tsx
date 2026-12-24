/**
 * HoverTip.tsx —— 快速悬停说明浮层（60ms 延迟，替代原生 `title` 的 ~500ms 延迟）。
 *
 * 为什么不复用 IconTip：IconTip 用 `<span>` 包裹触发器，会破坏目录树
 * `.ki-tree-root > .ki-tree-dir` / `.ki-tree-group > .ki-tree-dir` 的直接子代样式选择器。
 * 这里用 cloneElement 直接给触发元素挂 onMouseEnter/onMouseLeave/aria-describedby，
 * 不新增包裹节点，布局零影响。
 *
 * 视觉与 IconTip 共用 `.ki-tip` 样式（portal 到 body + fixed + 自动翻上下 + Esc/滚动/尺寸变化即关）。
 * 触屏（`hover:none`）不显示，说明仍由元素自身 `aria-label` 提供。
 */
import {
  cloneElement,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
  type ReactElement,
} from 'react';
import { createPortal } from 'react-dom';

export interface HoverTipProps {
  /** 第一行标题 */
  title: string;
  /** 第二行说明（可选） */
  detail?: string;
  /** 悬停延迟（毫秒），默认 60ms */
  delayMs?: number;
  children: ReactElement<{
    onMouseEnter?: (event: ReactMouseEvent<HTMLElement>) => void;
    onMouseLeave?: (event: ReactMouseEvent<HTMLElement>) => void;
    onFocus?: (event: ReactMouseEvent<HTMLElement>) => void;
    onBlur?: (event: ReactMouseEvent<HTMLElement>) => void;
    'aria-describedby'?: string;
  }>;
}

const GAP_PX = 8;
const VIEWPORT_MARGIN = 8;

type Placement = 'top' | 'bottom';

export function HoverTip({
  title,
  detail,
  delayMs = 60,
  children,
}: HoverTipProps): JSX.Element {
  const id = useId();
  const tipRef = useRef<HTMLDivElement>(null);
  const timerRef = useRef<number | null>(null);
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState<{ top: number; left: number; placement: Placement } | null>(null);
  const anchorRectRef = useRef<DOMRect | null>(null);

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

  const scheduleOpen = useCallback((event: ReactMouseEvent<HTMLElement>): void => {
    if (typeof window !== 'undefined' && (window.matchMedia?.('(hover: none)').matches ?? false)) return;
    anchorRectRef.current = event.currentTarget.getBoundingClientRect();
    clearTimer();
    timerRef.current = window.setTimeout(() => setOpen(true), delayMs);
  }, [clearTimer, delayMs]);

  useEffect(() => () => clearTimer(), [clearTimer]);

  // 打开后按锚点与浮层实际尺寸定位（先隐藏渲染，量完再显示，避免闪一下）
  useLayoutEffect(() => {
    if (!open) {
      setPos(null);
      return;
    }
    const anchor = anchorRectRef.current;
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
  }, [open, title, detail]);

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

  const trigger = cloneElement(children, {
    // 仅在浮层实际渲染时才挂 aria-describedby，避免指向不存在的节点
    ...(open ? { 'aria-describedby': id } : {}),
    onMouseEnter: (event: ReactMouseEvent<HTMLElement>) => {
      children.props.onMouseEnter?.(event);
      scheduleOpen(event);
    },
    onMouseLeave: (event: ReactMouseEvent<HTMLElement>) => {
      children.props.onMouseLeave?.(event);
      close();
    },
    onFocus: (event: ReactMouseEvent<HTMLElement>) => {
      // 键盘聚焦时立即展示（复用鼠标路径的锚点记录）
      children.props.onFocus?.(event);
      const rect = event.currentTarget.getBoundingClientRect();
      anchorRectRef.current = rect;
      clearTimer();
      setOpen(true);
    },
    onBlur: (event: ReactMouseEvent<HTMLElement>) => {
      children.props.onBlur?.(event);
      close();
    },
  });

  const node = open && typeof document !== 'undefined'
    ? createPortal(
      <div
        className="ki-tip ki-tip--fast"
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
        <span className="ki-tip__title">{title}</span>
        {detail ? <span className="ki-tip__detail">{detail}</span> : null}
      </div>,
      document.body,
    )
    : null;

  return (
    <>
      {trigger}
      {node}
    </>
  );
}
