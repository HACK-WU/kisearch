/**
 * toastQueue.ts —— 统一提示（Toast）的队列与档位纯逻辑
 *
 * 与组件分离的理由（对齐 `前端开发测试规约/公共组件抽取与复用判据`）：
 *   纯逻辑不持有 React 状态、不读 hook、不 import api，可被 `node --test` 直接 import 验真值表；
 *   组件只负责把这里算出的结果渲染出来。两处各写一份挤掉规则必然漂移。
 *
 * ── 规格来源（2026-12-09 用户拍板 + demo/unified-toast/index.html 实测）──
 *   · 4 档：success / info / warn / danger（对齐 `NoticeTone`，视觉复用 Notice 的 `--notice-*` 令牌）
 *   · 最多同屏 MAX_VISIBLE 条，纵向堆叠
 *   · 挤掉规则：低优先级先出；同级旧的先出 ⇒ **错误永远不被成功顶掉**
 *   · 是否自动消失由调用方决定（`autoDismiss`）；常驻档必须提供手动关闭
 */

/** 提示档位 —— 与 `components/Notice.tsx` 的 `NoticeTone` 同名同义 */
export type ToastTone = 'info' | 'success' | 'warn' | 'danger';

/** 档位权重：数值高者留存时间长。danger 最高 ⇒ 不会被低档顶掉 */
export const TONE_PRIORITY: Record<ToastTone, number> = {
  danger: 3,
  warn: 2,
  success: 1,
  info: 0,
};

/**
 * 各档自动消失时长（毫秒）。
 *
 * ★ 只在 `autoDismiss: true` 时生效。错误档给 8s —— 比其它档久得多，
 *   因为「失败原因一闪而过等于用户没看到」；需要用户真正处理的错误应传
 *   `autoDismiss: false`（后台任务详情 / 数据源详情的失败原因属此类）。
 */
export const TONE_DURATION_MS: Record<ToastTone, number> = {
  success: 2000,
  info: 3000,
  warn: 5000,
  danger: 8000,
};

/** 同屏条数上限。超出时按 `pickEvictionVictim` 挤掉一条 */
export const MAX_VISIBLE = 3;

/** 退场动画时长（毫秒）—— 期间条目仍占 DOM 位置，必须参与挤掉判定 */
export const EXIT_MS = 140;

/** 一条提示的入参 */
export interface ToastInput {
  tone: ToastTone;
  /** 结论行（可选）；无标题时正文升为正文色（同 Notice） */
  title?: string;
  /** 正文 */
  text: string;
  /**
   * 是否自动消失。
   *  · true  —— 临时性反馈（已保存 / 已提交 / 已启动…），按 `TONE_DURATION_MS` 自动收
   *  · false —— 需用户处理的失败原因（任务详情 / 数据源详情），常驻到手动关闭
   *
   * ★ 不给默认值：现有 6 套实现默认值不一致（3 套默认消失 / 3 套默认常驻），
   *   隐式默认会让「该常驻的失败原因」被静默吞掉。调用方必须显式表态。
   */
  autoDismiss: boolean;
  /**
   * 覆盖档位默认时长的停留毫秒数（可选，仅 `autoDismiss: true` 时生效）。
   *
   * ★ 为什么不直接改档位时长：档位时长是**全站口径**（错误 8s 是因为失败原因通常较长）；
   *   个别页面要求统一短时长时（如事件详情要求所有提示一律 2s），不该为此改全站档位。
   *   传了就在该条上覆盖，不传走 `TONE_DURATION_MS`。
   */
  durationMs?: number;
}

/** 队列里的一条（组件渲染所需） */
export interface ToastItem extends ToastInput {
  /** 唯一 id（自增） */
  id: number;
  /** 入队时间戳（毫秒）；同级挤掉时旧的先出 */
  bornAt: number;
  /** 是否处于退场动画中（仍占 DOM 位置、不可交互） */
  leaving: boolean;
}

/**
 * 该档是否需要 `role="alert"`（屏幕阅读器即时播报）。
 * 与 `Notice.tsx` 同口径：warn / danger 是 alert，info / success 是 status。
 */
export function toastRole(tone: ToastTone): 'alert' | 'status' {
  return tone === 'warn' || tone === 'danger' ? 'alert' : 'status';
}

/**
 * ★ 「同屏条目数」的说明（2026-12-09 起不再单独导出函数）：
 *
 * 判据是 `toasts.length` —— **退场中的条目也算**，因为它们仍占 DOM 位置。
 * 漏掉退场中的条目会让「最多 3 条」被架空：实测同步连发 5 条成功 + 1 条错误，
 * 因退场动画 140ms 期间条目若被移出存活队列，上限判定看不到它们 ⇒ 6 条同时在屏。
 *
 * 曾有 `onScreenCount()` 包装该语义，但它是恒等函数、不构成独立判据，已移除；
 * 调用方直接用 `toasts.length`（`pickEvictionVictim` 即如此）。
 */

/**
 * 选出该被挤掉的那一条；队列未超限返回 null。
 *
 * 排序口径（两条都满足才算"更该走"）：
 *   ① 优先级低的先走 —— 错误永远不被成功顶掉
 *   ② 同级之间旧的先走 —— 保留最新信息
 *
 * 纯函数、不改入参数组：组件层据此调用 `remove(victim.id)`。
 */
export function pickEvictionVictim(toasts: readonly ToastItem[]): ToastItem | null {
  if (toasts.length <= MAX_VISIBLE) return null;
  let victim = toasts[0];
  for (const item of toasts) {
    const pItem = TONE_PRIORITY[item.tone];
    const pVictim = TONE_PRIORITY[victim.tone];
    if (pItem < pVictim || (pItem === pVictim && item.bornAt < victim.bornAt)) {
      victim = item;
    }
  }
  return victim;
}

/**
 * 该档的自动消失时长；`autoDismiss: false` 返回 null（组件据此不挂 timer、不画倒计时条）。
 *
 * `durationMs` 传了就在该条上覆盖档位默认值（仅自动消失时生效）。
 */
export function dismissDelayMs(item: Pick<ToastInput, 'tone' | 'autoDismiss' | 'durationMs'>): number | null {
  if (!item.autoDismiss) return null;
  return typeof item.durationMs === 'number' && item.durationMs > 0
    ? item.durationMs
    : TONE_DURATION_MS[item.tone];
}
