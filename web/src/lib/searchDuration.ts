/**
 * 检索耗时文案（REQ-20261202-002 R2 / R3）。
 *
 * 为什么单独抽一个纯函数：这段逻辑有三个容易做错的口径，塞进组件里就测不到了 ——
 *   1) **未落地不显示**：`results` 未清空时重搜，头部的「8 条结果」仍是上一次的；
 *      耗时如果跟着显示，用户会拿旧数字评价这一次（最典型的误读）。
 *      判据是「本轮是否已落地」，**不能**用 `loading` —— React 18 批处理下它是旧值。
 *   2) **失败也要显示**：这是本需求的核心诉求之一，且失败恰恰分两种口径 ——
 *      服务端跑完了（`ok:false` + `durationMs`）与 服务端根本没回执（超时/断网，前端兜底）。
 *      两者不能渲染成同一个数字还装作口径一致。
 *   3) **数据不可信时宁可不显示**：旧版服务端不给字段、或给了负数 / NaN，
 *      显示 `NaNms` 比不显示更糟。
 *
 * 计时来源优先级：服务端 `durationMs`（纯后端口径，用户拍板要的就是它）> 前端兜底（含网络）。
 * 前端兜底的数字必须**同时**标明含网络往返，否则它会冒充纯后端耗时。
 */
import { formatDurationMs } from './duration';

export interface SearchDurationInput {
  /** 服务端下发的纯后端耗时；缺失 / 非法表示拿不到 */
  serverDurationMs?: unknown;
  /** 前端点击搜索到响应/异常落地的实测耗时（含网络与排队） */
  fallbackDurationMs?: number | null;
  /**
   * 本轮是否已落地（响应或异常已处理完）。
   *
   * ★ 刻意不用 `loading` 当判据：`setDurationXxx()` 与 `finally` 里的 `setLoading(false)`
   *   在 React 18 自动批处理下合并成一次 render，读到的 `loading` 仍是上一轮的 `true`，
   *   会让耗时**永远不显示**。调用方改用「轮次是否一致」传入。
   */
  settled: boolean;
}

export interface SearchDurationLabel {
  /** 可直接渲染的文案，如 `耗时 337ms`；`null` 表示本次不该显示 */
  text: string | null;
}

/** 服务端耗时是否可用（有限正数；0 与负数一律视为缺失） */
function usableServerMs(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null;
}

export function searchDurationLabel(input: SearchDurationInput): SearchDurationLabel {
  if (!input.settled) return { text: null };

  const serverMs = usableServerMs(input.serverDurationMs);
  if (serverMs !== null) return { text: `耗时 ${formatDurationMs(serverMs)}` };

  // 兜底同样要求有限正数：前端计时理论上不会出问题，但别让异常值漏到界面上
  const fallback = input.fallbackDurationMs;
  if (typeof fallback === 'number' && Number.isFinite(fallback) && fallback > 0) {
    // 文案用「含网络」而不是「服务端未回执」：服务端可能确实回了（只是老版本 / 经 daemon
    // 转发时不带 durationMs），说"未回执"是错的。只说清这个数字的口径差异即可。
    return { text: `耗时 ${formatDurationMs(fallback)}（含网络）` };
  }

  return { text: null };
}