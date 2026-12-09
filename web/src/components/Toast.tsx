/**
 * Toast —— 统一提示组件（悬浮 / 顶部居中 / 4 档 / autoDismiss 开关）
 *
 * 规格来源：2026-12-09 用户拍板 + `demo/unified-toast/index.html`（已实测）。
 * 视觉基线：`ui-tools/design-reference` v1.2.0 的 notice 组件 —— **复用 `--notice-*` 令牌，不新造配色**。
 *
 * ── 用法 ──
 *   1. `AppShell` 里挂一次 `<ToastHost />`（全局唯一，跨路由不卸载）
 *   2. 任意位置直接 `import { toast } from '@/components/Toast'`，然后：
 *        toast.push({ tone: 'success', text: '已保存', autoDismiss: true })
 *        toast.push({ tone: 'danger', text: '源目录不可读…', autoDismiss: false })
 *
 * ── 为什么用模块级 store 而不是 React Context ──
 *   AppShell 自身要弹提示（scope 切换被拦），而它同时是 `<ToastHost />` 的挂载者 ——
 *   Context 方案下「渲染 Provider 的组件不能用它的 hook」，会逼出无意义的组件拆分。
 *   模块级 store 天然跨路由不卸载，也不受组件树位置限制。
 *
 * ── 为什么必须显式传 autoDismiss ──
 *   现有 6 套提示实现默认值不一致（3 套默认消失 / 3 套默认常驻）。隐式默认会让
 *   「该常驻的失败原因」被定时器静默吞掉 —— 2026-10-30 用户反馈过的真实问题
 *   （`DataSourcePage.tsx` 注释：fail-loud，错误不能被定时器吞掉）。
 *
 * ── 浮层四要素（项目记忆：错误库/Web前端界面 · 缺一就换一种问题）──
 *   ① 宿主 `pointer-events: none` —— 否则挡住下方的按钮
 *   ② `z-index: 900` —— 低于弹窗 998 / 抽屉 999（60 会被吸顶头部盖住）
 *   ③ 不推挤布局 —— `position: fixed`，不参与文档流
 *   ④ 退场走动画 —— 不先卸载再挂载，避免整块闪一下
 */
import { useCallback, useEffect, useRef, useSyncExternalStore, type JSX } from 'react';
import { Icon } from '@/components/icons';
import { AUTH_SIGNED_OUT_EVENT, AUTH_UNAUTHORIZED_EVENT } from '@/lib/authEvents';
import {
  EXIT_MS, dismissDelayMs, pickEvictionVictim, toastRole,
  type ToastInput, type ToastItem, type ToastTone,
} from '@/lib/toastQueue';

/** 各档图标 —— 与 `Notice.tsx` 的 `TONE_ICON` 同表，语义由图标 + 文字共同承担（不只靠颜色） */
const TONE_ICON: Record<ToastTone, string> = {
  info: 'info',
  success: 'check-circle',
  warn: 'warn',
  danger: 'x-circle',
};

/* ═══ 模块级 store（跨路由不卸载、不受组件树位置限制）═══ */

let items: ToastItem[] = [];
let seq = 0;
const timers = new Map<number, number>();
const listeners = new Set<() => void>();

/** 退场中的条目仍占 DOM 位置，必须参与挤掉判定（否则「最多 3 条」被架空） */
function emit(): void {
  for (const listener of listeners) listener();
}

function clearTimer(id: number): void {
  const timer = timers.get(id);
  if (timer !== undefined) {
    window.clearTimeout(timer);
    timers.delete(id);
  }
}

/** 标记退场；真正移除 DOM 由 `<ToastHost />` 在 EXIT_MS 后统一做 */
function dismiss(id: number): void {
  clearTimer(id);
  if (!items.some((t) => t.id === id && !t.leaving)) return;
  items = items.map((t) => (t.id === id ? { ...t, leaving: true } : t));
  emit();
}

function dropLeaving(): void {
  if (!items.some((t) => t.leaving)) return;
  items = items.filter((t) => !t.leaving);
  emit();
}

/** 超限挤掉：退场中的条目也占位置，故一并在候选池里 */
function evict(): void {
  for (;;) {
    const victim = pickEvictionVictim(items);
    if (!victim) return;
    if (victim.leaving) {
      // 已在退场的直接移除，否则死循环（它不会再被 dismiss 一次）
      items = items.filter((t) => t.id !== victim.id);
      emit();
    } else {
      dismiss(victim.id);
    }
  }
}

function push(input: ToastInput): number {
  /*
   * 宿主未挂载时 fail-loud（不抛错，避免打断渲染）：
   * 若只静默写 store，提示会一直累积到宿主挂载那一刻一次性全部弹出 —— 那时多半
   * 早已过期（用户早就离开触发它的页面），比"没提示"更糟。
   *
   * ★ 只打 `tone`、不打 `text`（code-review S1）：调用方大量传 `(err as Error).message` /
   *   `body.error`，这些串可能含服务端绝对路径与内部接口细节；生产构建若保留 console，
   *   会随错误上报 / 录屏外泄。
   */
  if (listeners.size === 0) {
    console.warn(`[toast] <ToastHost /> 未挂载，提示不会显示（tone=${input.tone}）`);
    return -1;
  }
  const id = ++seq;
  const item: ToastItem = { ...input, id, bornAt: Date.now(), leaving: false };
  items = [...items, item];
  emit();
  const delay = dismissDelayMs(item);
  if (delay !== null) {
    timers.set(id, window.setTimeout(() => dismiss(id), delay));
  }
  evict();
  return id;
}

/**
 * 立即清空队列（**不走退场动画**）。
 *
 * ★ 为什么不用「标 leaving 再等 EXIT_MS」：本函数用于会话失效 / 登出 / 宿主卸载 ——
 * 那种场景下「优雅退场」没有价值，且 ToastHost 可能同时在卸载、退场 effect 的 cleanup
 * 会 `clearTimeout` 导致 `dropLeaving` 永不执行 ⇒ `items` 永久停在「全 leaving」状态，
 * 下次挂载时旧账号的错误原文会闪一下（challenger 质疑 #1/#2）。
 * 退场动画只给「队列超限挤掉」用（`evict` → `dismiss`）。
 */
function clear(): void {
  for (const id of [...timers.keys()]) clearTimer(id);
  items = [];
  emit();
}

/**
 * 提示出口 —— 任意位置可直接 import 使用（不必在组件内）。
 *
 * `push` 返回 id，可用于 `toast.dismiss(id)` 手动关闭。
 */
export const toast = { push, dismiss, clear } as const;

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

function getSnapshot(): ToastItem[] {
  return items;
}

/** 仅供 `<ToastHost />` 内部使用（订阅 store 触发重渲染） */
function useToastItems(): ToastItem[] {
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

/**
 * 全局提示宿主 —— 挂在 `AppShell`，跨路由不卸载（提示不会因切页而丢失）。
 *
 * 队列与挤掉规则在 `lib/toastQueue.ts`（纯函数，可单测）；本组件只负责渲染与计时。
 */
export function ToastHost(): JSX.Element {
  const toasts = useToastItems();
  /** 悬停暂停的条目 id；离开时恢复计时 */
  const pausedRef = useRef(new Set<number>());

  /** 退场动画结束后真正移除 DOM */
  useEffect(() => {
    if (!toasts.some((t) => t.leaving)) return undefined;
    const timer = window.setTimeout(dropLeaving, EXIT_MS);
    return () => window.clearTimeout(timer);
  }, [toasts]);

  /**
   * 卸载时清掉所有 timer **与 items**（challenger 质疑 #1）。
   *
   * ★ 只清 timer 不够：模块级 `items` 会原样留下，下次挂载时 `getSnapshot()` 仍返回旧条目 ——
   *   ① 上一账号的常驻 danger（后端错误原文 / scope 名 / 路径）在新账号登录后重新出现；
   *   ② 残留条目的 timer 已被清空，而 timer 只在 `push` 时挂 ⇒ 自动消失档**永远不会再消失**。
   * ToastHost 卸载 = AppShell 卸载（登出 / 401 跳登录 / 整页重挂），此时清空是正确语义。
   */
  useEffect(() => () => {
    for (const timer of timers.values()) window.clearTimeout(timer);
    timers.clear();
    items = [];
  }, []);

  /**
   * 会话失效 / 登出时清空队列（2026-12-09，code-review S2）。
   *
   * ★ 为什么必须清：`signOut()` 与 `AUTH_UNAUTHORIZED_EVENT` 都只换 state、**不刷新页面**，
   *   所以上一个账号触发的常驻 danger 提示（含后端错误原文、scope 名、绝对路径）
   *   会在同一 SPA 会话里继续显示给下一个登录者，timer 也照旧在跑。
   *   在宿主层监听而不是改 `authContext`：避免提示组件反向依赖认证模块，
   *   且 401 走的事件通道已经在 `lib/authEvents.ts` 里。
   */
  useEffect(() => {
    window.addEventListener(AUTH_UNAUTHORIZED_EVENT, clear);
    window.addEventListener(AUTH_SIGNED_OUT_EVENT, clear);
    return () => {
      window.removeEventListener(AUTH_UNAUTHORIZED_EVENT, clear);
      window.removeEventListener(AUTH_SIGNED_OUT_EVENT, clear);
    };
  }, []);

  const pause = useCallback((id: number): void => {
    if (pausedRef.current.has(id)) return;
    pausedRef.current.add(id);
    clearTimer(id);
  }, []);

  const resume = useCallback((id: number): void => {
    if (!pausedRef.current.delete(id)) return;
    const item = items.find((t) => t.id === id);
    const delay = item ? dismissDelayMs(item) : null;
    // 恢复后给一段短缓冲（1.2s）而非完整时长：用户已经读了一会儿
    if (item && !item.leaving && delay !== null) {
      timers.set(id, window.setTimeout(() => dismiss(id), Math.min(delay, 1200)));
    }
  }, []);

  return (
    <div className="ki-toast-host" role="region" aria-label="提示">
      {toasts.map((item) => (
        <ToastCard key={item.id} toast={item} onPause={pause} onResume={resume} />
      ))}
    </div>
  );
}

interface ToastCardProps {
  toast: ToastItem;
  onPause: (id: number) => void;
  onResume: (id: number) => void;
}

function ToastCard({ toast: item, onPause, onResume }: ToastCardProps): JSX.Element {
  const classes = [
    'ki-toast',
    'ki-notice',
    `ki-notice--${item.tone}`,
    item.leaving ? 'ki-toast--leaving' : '',
  ].filter(Boolean).join(' ');

  return (
    <div
      className={classes}
      role={toastRole(item.tone)}
      data-toast-id={item.id}
      onMouseEnter={() => onPause(item.id)}
      onMouseLeave={() => onResume(item.id)}
      onFocus={() => onPause(item.id)}
      onBlur={() => onResume(item.id)}
    >
      <Icon name={TONE_ICON[item.tone]} className="ki-notice__icon" />
      <div className="ki-notice__body">
        {item.title ? <p className="ki-notice__title">{item.title}</p> : null}
        <p className="ki-notice__text">{item.text}</p>
        {/*
          ★ 2026-12-09 用户要求：不显示任何「常驻」标记与倒计时条（动态条）——
          提示是否会自动消失不必在视觉上预告：自动消失的按档位时长收掉，
          常驻的留到用户点 ✕。两者都只靠「有没有 ✕ 可点」区分，动态条是多余动效。
        */}
      </div>
      <button
        type="button"
        className="ki-notice__close"
        aria-label="关闭提示"
        onClick={() => dismiss(item.id)}
      >
        <Icon name="x" className="ki-toast__close-icon" />
      </button>
    </div>
  );
}

export type { ToastInput, ToastItem, ToastTone };
