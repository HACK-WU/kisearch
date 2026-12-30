/**
 * useDialogA11y.ts —— 浮层（弹窗 / 抽屉 / sheet）的无障碍行为：焦点陷阱 + Esc 只关最上层 + 焦点归还。
 *
 * 抽出来的原因（2026-12-29 审查）：本批新增的四个外壳（consent 二次确认、提示词 Sheet、
 * 记忆页 modalShell / 详情 sheet）都只写了 `role="dialog" aria-modal="true"`，没有焦点陷阱、
 * 没有初始焦点、没有焦点归还，Esc 也各监听各的（一次按键能关两层）。
 * `DetailDrawer` 早有焦点陷阱，但外壳几何各不相同、换壳会改已评审视觉 ⇒ **只共享行为，不共享外壳**。
 *
 * 口径：
 *  · 焦点陷阱：Tab / Shift+Tab 在容器内循环（容器外或首尾越界时接住）；折叠的 `<details>` 只放行 summary；
 *  · Esc 与 Tab：都只由**最上层**浮层处理（模块级栈）——嵌套浮层时下层不得抢焦点 / 抢 Esc；
 *    处理时 `preventDefault + stopPropagation`，外层浮层与页面级监听不会再被同一个按键触发；
 *  · 初始焦点：优先 `initialFocusRef`，否则容器内第一个可聚焦元素；
 *  · 焦点归还：卸载时把焦点还给打开前的元素（元素已从文档摘除则跳过）。
 *
 * SSR 安全：所有 DOM 访问都在 effect 里，`renderToStaticMarkup` 不会执行。
 */
import { useEffect, useRef, type RefObject } from 'react';

const FOCUSABLE_SELECTOR = [
  'a[href]',
  'button:not([disabled])',
  'input:not([disabled])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  'summary',
  '[tabindex]:not([tabindex="-1"])',
].join(', ');

/** 当前打开的浮层栈（后开在最上）；Esc 只交给栈顶 */
const openDialogs: symbol[] = [];

export interface DialogA11yOptions {
  /** Esc / 遮罩等关闭动作；由调用方决定要不要真关（保存中可忽略） */
  onClose: () => void;
  /** 初始聚焦元素；缺省 = 容器内第一个可聚焦元素 */
  initialFocusRef?: RefObject<HTMLElement | null>;
  /** 卸载时是否把焦点还给打开前的元素（默认 true） */
  restoreFocus?: boolean;
  /**
   * 浮层是否已挂载（默认 true）。
   * 浮层**由父组件条件渲染**时必须传（`enabled={open}`）：本 hook 只在 effect 里读 `ref.current`，
   * 不传的话元素后挂载就永远接不上焦点陷阱与 Esc。
   */
  enabled?: boolean;
}

function focusablesOf(root: HTMLElement): HTMLElement[] {
  return Array.from(root.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter((element) => {
    // 折叠的 <details> 内容仍有尺寸但 focus() 无效，摘要本身始终可见
    if (element.tagName !== 'SUMMARY' && element.closest('details:not([open])')) return false;
    return element.offsetWidth > 0 || element.offsetHeight > 0 || element === document.activeElement;
  });
}

/**
 * 给浮层容器挂上焦点陷阱 / Esc / 初始焦点 / 焦点归还。
 *
 * @param ref 浮层根元素（`role="dialog"` 的那个节点）
 */
export function useDialogA11y<T extends HTMLElement>(
  ref: RefObject<T | null>,
  { onClose, initialFocusRef, restoreFocus = true, enabled = true }: DialogA11yOptions,
): void {
  /** onClose 用 ref 存：调用方常传内联箭头，依赖数组不能跟着每次渲染重挂监听 */
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    const root = ref.current;
    if (!enabled || !root || typeof document === 'undefined') return undefined;
    const id = Symbol('dialog');
    openDialogs.push(id);

    const previouslyFocused = document.activeElement as HTMLElement | null;
    const target = initialFocusRef?.current ?? focusablesOf(root)[0] ?? null;
    target?.focus();

    const onKeyDown = (event: KeyboardEvent): void => {
      /* 只有最上层浮层能处理键盘：嵌套浮层（如流程预览里的对比弹窗，经 portal 挂在 body）
         不满足「激活元素在本层 root 内」——下层若也处理 Tab 会与上层互相把焦点抢回各自首元素 */
      if (openDialogs[openDialogs.length - 1] !== id) return;
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        onCloseRef.current();
        return;
      }
      if (event.key !== 'Tab') return;
      const focusables = focusablesOf(root);
      if (focusables.length === 0) {
        event.preventDefault();
        return;
      }
      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      const active = document.activeElement;
      if (event.shiftKey) {
        if (active === first || !root.contains(active)) {
          event.preventDefault();
          last.focus();
        }
      } else if (active === last || !root.contains(active)) {
        event.preventDefault();
        first.focus();
      }
    };
    /** 捕获阶段：抢在页面级冒泡监听之前处理，并靠 stopPropagation 断掉「一次 Esc 关两层」 */
    document.addEventListener('keydown', onKeyDown, true);
    return () => {
      document.removeEventListener('keydown', onKeyDown, true);
      const at = openDialogs.indexOf(id);
      if (at >= 0) openDialogs.splice(at, 1);
      if (restoreFocus && previouslyFocused && previouslyFocused.isConnected) {
        previouslyFocused.focus();
      }
    };
    // ref / initialFocusRef 是稳定引用；onClose 走 ref；enabled 变化时重新挂（浮层条件渲染）
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [enabled]);
}
