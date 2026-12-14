/**
 * scope-guard.ts —— `/open/v1` 通道「scope 授权 + 视图名拒绝」的**唯一判定点**。
 *
 * 为什么收敛（R-02，2026-12-11）：此前 7 个路由各自手写 9 段同形代码
 * （`if (!isScopeAuthorized(...)) { stderr; 403; return }`），并已发生漂移 ——
 * `events.ts` 漏了其它路由都有的视图名拒绝，视图名落到不存在的物理目录，
 * 调用方拿到「200 + 空列表」而不是「这不是库」。
 *
 * 分层（刻意）：
 *   - **本函数只做两件事**：这个 scope 名字是不是视图（是 → 400）、调用方有没有授权（否 → 403）。
 *   - 只读 / 模型消耗 / 能力判定**不在这里**：它们属于 `auth.js::resolveOpenApiPrincipal`
 *     （`readOnly` → `OPEN_API_TOKEN_READONLY`）与 `route-permissions` 的能力表。混进来会让
 *     「只读 Token 不许写」的语义被 scope 检查吞掉（`test/open-api-readonly.test.ts` 覆盖）。
 *
 * 为什么不合并 `resolveWebPrincipal` 那一侧：见 `auth.ts` 文件头（回环短路成管理员、读 Cookie）。
 *
 * ⚠️ 下面这些参数**只为逐字保留既有对外文案**而存在，不是行为开关：
 *   各路由的 403 文案有 4 种措辞（访问 / 读取 / 写入 × 详版 / 简版）、部分带 hint，
 *   合并语义时不能顺手改掉外部看到的字符串。
 */
import type http from 'node:http';

import type { KiConfig } from '../config.js';
import { isScopeAuthorized } from '../mcp-token.js';
import { isViewName } from '../scope-view.js';
import type { OpenApiPrincipal } from './auth.js';
import { sendOpenApiError } from './respond.js';

export type ScopeAction = 'read' | 'write';

export interface AssertScopeAuthorizedInput {
  res: http.ServerResponse;
  /** 视图名判定需要配置（`isViewName` 走 views.json） */
  config: KiConfig;
  principal: OpenApiPrincipal;
  scope: string;
  /** 日志标识（`[open-api] ${via} 越权`），与各路由原有前缀保持一致便于排查 */
  via: string;
  /** 读写维度：`write` → 视图错误码 `OPEN_API_VIEW_NOT_WRITABLE`、文案动词「写入」 */
  action?: ScopeAction;
  /** 读操作的文案动词，缺省「访问」；`atlas/md` 用「读取」 */
  verb?: '访问' | '读取';
  /** `true` → 403 文案用简版提示（`prune` 用） */
  brief?: boolean;
  /** 403 附带的管理员出路；不给则不带 hint（沿用各路由原样） */
  authHint?: string;
  /** 视图名拒绝的原文；不给用通用文案（`atlas` 在 `resolveTargetScope` 里已先拒，走不到这里） */
  view?: { message: string; hint?: string };
}

const DEFAULT_VIEW_MESSAGE = '视图不支持该操作：请改用成员库名，如 scope=<库名>';
const DEFAULT_VIEW_HINT = '用 ki_scope_list 或 ping 的 scopes 取成员库名';

/**
 * 判定并拒绝；返回 `true` 表示**通过**（调用方继续）。
 *
 * 顺序固定：先视图名（400），再授权（403）。
 * 反过来会让「名字未授权 + 恰好是视图」的请求拿到 403，把「这不是库」的出路藏起来。
 */
export function requireScopeAuthorized(input: AssertScopeAuthorizedInput): boolean {
  const { res, config, principal, scope } = input;
  const action = input.action ?? 'read';

  // ① 视图名不是可寻址落点：视图没有自己的物理目录，放过去只会读到空
  if (isViewName(config, scope)) {
    const message = input.view?.message ?? DEFAULT_VIEW_MESSAGE;
    const hint = input.view ? input.view.hint : DEFAULT_VIEW_HINT;
    sendOpenApiError(
      res,
      400,
      action === 'write' ? 'OPEN_API_VIEW_NOT_WRITABLE' : 'OPEN_API_VIEW_UNSUPPORTED',
      message,
      hint ? { hint } : {},
    );
    return false;
  }

  // ② 授权（`'all'` 通配与视图授权已在 findTokenAuth 合并进 scopes）
  if (!isScopeAuthorized(principal.scopes, scope)) {
    const verb = action === 'write' ? '写入' : (input.verb ?? '访问');
    /*
     * 缺省档位按 action 走：写入口（import / atlas 安装包）历史上都是简版提示，
     * 读入口是详版；`prune` 是读入口里的唯一简版，由调用方显式 `brief: true`。
     */
    const brief = input.brief ?? action === 'write';
    const tail = brief
      ? '用 ki mcp token list 核对授权范围'
      : '可在 ki 所在机器执行 ki mcp token list 查看授权范围';
    process.stderr.write(
      `[open-api] ${input.via} 越权：token ${principal.tokenId ?? '(临时)'} 请求 scope "${scope}"\n`,
    );
    sendOpenApiError(
      res,
      403,
      'OPEN_API_SCOPE_FORBIDDEN',
      `该 Token 未被授权${verb}所请求的 scope（${tail}）`,
      input.authHint ? { hint: input.authHint } : {},
    );
    return false;
  }

  return true;
}
