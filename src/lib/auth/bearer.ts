/**
 * bearer.ts —— `Authorization: Bearer <token>` 取值的**唯一实现**。
 *
 * 为什么收敛：三通道此前各写一套，且语义不同 ——
 *   `web-auth.ts` 用 `startsWith('Bearer ')`（区分大小写、只认一个空格）；
 *   `open-api/auth.ts` 用 `/^Bearer[ \t]+(.+)$/i`（忽略大小写、允许多空格）。
 * 于是同一个 header 在 `/open/v1` 通过、在 `/api` 与 `/mcp` 被当作「未携带」→ 401。
 *
 * 口径（2026-12-11 拍板「放宽」）：
 *   - scheme 大小写不敏感（`bearer` / `BEARER` 均可）；
 *   - scheme 与 token 之间允许一个或多个空格 / 制表符；
 *   - **必须有值**：`bearer` 后为空 → `undefined`，调用方按「未携带」处理，仍是 401；
 *   - 只放宽**取值**，不放宽身份解析链：local-admin 优先级、Cookie 回退仍由各通道各自决定。
 *
 * ⚠️ 不要把它扩成「整条 Authorization 策略」：本函数只回答「有没有 Bearer 值、值是什么」。
 */

const BEARER_RE = /^Bearer[ \t]+(.+)$/i;

/**
 * 从 `Authorization` 头取出 Bearer 值。
 * @returns 值（已 trim）；无头 / scheme 不匹配 / 值为空 → `undefined`
 */
export function parseBearerToken(raw: string | undefined | null): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const match = BEARER_RE.exec(raw.trim());
  const value = match?.[1]?.trim();
  return value ? value : undefined;
}
