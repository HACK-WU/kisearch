/**
 * `/open/v1/*` 分发器：第三方程序 API 的唯一入口。
 *
 * 三层职责，顺序即语义：
 *   ① **开关**：`uploadApi=false` 时 `/open/v1/import/*` 一律 404（不泄露接口存在性，
 *      design S-03 D-01）。`/open/v1/ping` 不受影响 —— 它是关闭后唯一还能确认
 *      「服务活着、token 有效」的诊断入口。
 *   ② **鉴权**：Bearer-only（见 auth.ts）。放在路由匹配**之前**，未知路径也要先验 token，
 *      避免未授权探测拿到「这个路径存在/不存在」的差异。
 *   ③ **路由**：精确匹配，未命中 404、方法不符 405。
 *
 * 与 `/api/*` 的关系：各自独立，互不调用。`/api/*` 是浏览器语义（Cookie / local-admin /
 * CSRF 基线 / 路由能力表），本通道一条都不适用。
 */

import type http from 'node:http';

import type { KiConfig } from '../config.js';
import type { TokenAuth } from '../mcp-token.js';
import { assertDaemonIdentityCurrent } from '../scope-collection.js';
import { resolveOpenApiPrincipal, type OpenApiPrincipal } from './auth.js';
import { OPEN_API_ATLAS_MD_PATH, OPEN_API_ATLAS_PATH, OPEN_API_CONTEXT_MAPPING_PATH, OPEN_API_CONTEXT_PATH, OPEN_API_CONTEXT_SCOPE_PATH, OPEN_API_EVENT_COMMIT_PATH, OPEN_API_PREFIX, OPEN_API_READ_PATHS, OPEN_API_UPLOAD_PATH } from './constants.js';
import { sendOpenApiError } from './respond.js';
import { handleOpenApiPing } from './routes/ping.js';
import { handleOpenApiImportStatus, handleOpenApiImportUpload } from './routes/import.js';
/**
 * 同步清理的**只读**候选查询（2026-11-26 · 事件 #105 批 2）。
 *
 * 与 `import/status` 同侧（上传流程的一部分），因此路径放在 `OPEN_API_UPLOAD_PATH` 前缀下，
 * 自动受 `uploadApi` 开关与 daemon 漂移守卫覆盖。**没有删除端点**——token 通道不提供删除权。
 */
import { handleOpenApiImportPrune } from './routes/prune.js';
import { handleOpenApiEvents } from './routes/events.js';
import { handleOpenApiEventCommit } from './routes/event-commit.js';
import { handleOpenApiAtlasMd, handleOpenApiAtlasPackage, handleOpenApiAtlasStatus } from './routes/atlas.js';
import { handleSession, handleSessionDelivery, handleOpenApiContext, handleOpenApiContextMapping, handleOpenApiContextScope } from './routes/context.js';
/**
 * 只读取件两端点（REQ-20261124-002 · S-02 / S-03）。
 *
 * 路由在**前置层**一次定死，两个 handler 先落骨架桩（返回 501）——
 * 目的是让 S-02 / S-03 只填各自文件、互不碰本文件（并行批次的前提）。
 * 开关 `downloadApi` 的拦截与 `isDownloadPath` 由 S-01 批补在本文件的开关段。
 */
import { handleOpenApiAsset } from './routes/asset.js';
import { handleOpenApiDoc } from './routes/doc.js';

/** 分发器依赖：全部由 `mcp-http.ts` 注入，本模块不自己去读配置/Token 存储 */
export interface OpenApiContext {
  resolveTokenAuth: (token: string) => TokenAuth | undefined;
  /** 上传接口开关（false = `/open/v1/import/*` 404） */
  uploadApi: boolean;
  /**
   * 只读取件开关（false = `/open/v1/asset` 与 `/open/v1/doc` 404）。
   *
   * ★ 作用域仅限本通道：Web 侧 `/api/asset` 的浏览能力不受影响——
   *   关闭它等于「停掉程序化取件」，不是「停掉所有读」（推演 P9）。
   */
  downloadApi: boolean;
  /** 单次请求体上限（字节） */
  uploadMaxBytes: number;
  config: KiConfig;
}

interface OpenApiRouteInput {
  req: http.IncomingMessage;
  res: http.ServerResponse;
  url: URL;
  ctx: OpenApiContext;
  principal: OpenApiPrincipal;
}

interface OpenApiRoute {
  method: 'GET' | 'POST';
  path: string;
  handler: (input: OpenApiRouteInput) => Promise<void> | void;
}

/**
 * 本期路由表。
 *
 * `POST /open/v1/import/upload` 与 `GET /open/v1/import/status` 由 S-02（W7/W8）注册；
 * 在那之前它们落到「未匹配路由 → 404」，与「路径写错」同语义（正是设计要的不泄露）。
 */
const SESSION_TURN = `${OPEN_API_PREFIX}/session/turn`;
const SESSION_OBSERVE = `${OPEN_API_PREFIX}/session/observe`;
const SESSION_DELIVERY = `${OPEN_API_PREFIX}/session/delivery`;
const isSessionPath = (name: string) => name === SESSION_TURN || name === SESSION_OBSERVE || name === SESSION_DELIVERY;
const ROUTES: OpenApiRoute[] = [
  { method: 'POST', path: SESSION_TURN, handler: handleSession },
  { method: 'POST', path: SESSION_OBSERVE, handler: handleSession },
  { method: 'POST', path: SESSION_DELIVERY, handler: handleSessionDelivery },
  { method: 'GET', path: `${OPEN_API_PREFIX}/ping`, handler: handleOpenApiPing },
  { method: 'POST', path: `${OPEN_API_UPLOAD_PATH}/upload`, handler: handleOpenApiImportUpload },
  { method: 'GET', path: `${OPEN_API_UPLOAD_PATH}/status`, handler: handleOpenApiImportStatus },
  /**
   * 清理候选查询（2026-11-26）：纯读，POST 只因清单要走 JSON body（GET 塞不下几千条路径）。
   * ⚠️ 认证层按**方法**判只读 Token → 本端点对只读 Token 返 403，这是既定边界
   * （`--prune` 依附上传，上传本就需可写 Token），不是遗漏。
   */
  { method: 'POST', path: `${OPEN_API_UPLOAD_PATH}/prune`, handler: handleOpenApiImportPrune },
  /**
   * 事件状态查询（2026-11-19）：`lifecycle=event` 上传前先查一次，避免「包传完才发现
   * 事件不存在/已收口」。**不在 `isUploadPath` 里** —— 关掉上传接口后它照常可用，
   * 与 ping 同侧（诊断入口不随写开关关闭）。
   */
  { method: 'GET', path: `${OPEN_API_PREFIX}/events`, handler: handleOpenApiEvents },
  /**
   * 事件提交记录写入（REQ-20261215-005）：`ki-client commit add` 的落点。
   * 写端点，归 `uploadApi` 开关与 daemon 漂移守卫管；路径与读取的 `/events` 分开。
   */
  { method: 'POST', path: OPEN_API_EVENT_COMMIT_PATH, handler: handleOpenApiEventCommit },
  /**
   * 只读取件（2026-11-24 · REQ-20261124-002）：附件原始字节 + 文档正文与附图清单。
   *
   * 两者**不属于上传通道**（`isUploadPath` 不覆盖它们），开关由独立的
   * `downloadApi` 管（S-01 批落在下方开关段）。
   * handler 现为骨架桩（501），S-02 / S-03 各自填充，不改本文件。
   */
  { method: 'GET', path: `${OPEN_API_PREFIX}/asset`, handler: handleOpenApiAsset },
  { method: 'GET', path: `${OPEN_API_PREFIX}/doc`, handler: handleOpenApiDoc },
  /**
   * 图集远程部署（2026-11-25）：`ki atlas upload` 只能同机直写盘，远端客户端走这两条。
   * 详情与设计约束见 `routes/atlas.ts` 文件头。
   */
  { method: 'POST', path: `${OPEN_API_ATLAS_PATH}/package`, handler: handleOpenApiAtlasPackage },
  { method: 'GET', path: `${OPEN_API_ATLAS_PATH}/status`, handler: handleOpenApiAtlasStatus },
  /**
   * 知识地图 md 取回（2026-11-30）：`format=json` 回清单与指纹，默认回 tar.gz。
   * 属于取件侧，开关由 `downloadApi` 管（见 `OPEN_API_READ_PATHS`），不受 `uploadApi` 影响。
   */
  { method: 'GET', path: OPEN_API_ATLAS_MD_PATH, handler: handleOpenApiAtlasMd },
  /**
   * 上下文注入（REQ-20261222-002）：
   *   · `GET  /context`         读端点，受 downloadApi 管（OPEN_API_READ_PATHS）
   *   · `POST /context/mapping` 写映射、`POST /context/scope` 显式建库 —— 写端点，归 uploadApi
   */
  { method: 'GET', path: OPEN_API_CONTEXT_PATH, handler: handleOpenApiContext },
  { method: 'POST', path: OPEN_API_CONTEXT_MAPPING_PATH, handler: handleOpenApiContextMapping },
  { method: 'POST', path: OPEN_API_CONTEXT_SCOPE_PATH, handler: handleOpenApiContextScope },
];

/**
 * 图集里受**上传开关**管的路径（写 + 上传流程内的状态查询）。
 *
 * 为什么 status 也归上传侧：它与 `GET /import/status` 同角色 —— 是上传流程的一部分
 * （传前比指纹、传后核结果）。而 `GET /atlas/md` 是取件，归 `downloadApi`。
 * 两侧各自语义单一，运维关掉「外部写入」时不会连带关掉取件。
 */
export function isAtlasUploadPath(pathname: string): boolean {
  return pathname === `${OPEN_API_ATLAS_PATH}/package` || pathname === `${OPEN_API_ATLAS_PATH}/status`;
}

/** 图集的**写**路径（只有它需要 daemon 身份漂移守卫） */
function isAtlasWritePath(pathname: string): boolean {
  return pathname === `${OPEN_API_ATLAS_PATH}/package`;
}

/** 是否属于「提交记录写入」路径（同时受 uploadApi 开关与漂移守卫管辖） */
export function isEventCommitPath(pathname: string): boolean {
  return pathname === OPEN_API_EVENT_COMMIT_PATH;
}

/**
 * 是否属于「上下文写入」路径（映射上传 / 显式建库，同时受 uploadApi 开关与漂移守卫管辖）。
 *
 * 显式枚举（与 `isAtlasWritePath` / `isEventCommitPath` 同款）—— 新增写端点不会被自动覆盖，
 * 所以 `handleOpenApiRequest` 的两处判据必须同时加上本函数。
 */
export function isContextWritePath(pathname: string): boolean {
  return isSessionPath(pathname) || pathname === OPEN_API_CONTEXT_MAPPING_PATH || pathname === OPEN_API_CONTEXT_SCOPE_PATH;
}

/** 是否属于「上传通道」路径（上传开关只拦这里） */
export function isUploadPath(pathname: string): boolean {
  return pathname === OPEN_API_UPLOAD_PATH || pathname.startsWith(`${OPEN_API_UPLOAD_PATH}/`);
}

/**
 * 是否属于「只读取件」路径（读开关只拦这里，2026-11-24 · REQ-20261124-002）。
 *
 * 精确匹配而非前缀：`/open/v1/asset-x` 这类未来路径不应被静默纳入。
 */
export function isDownloadPath(pathname: string): boolean {
  return isSessionPath(pathname) || OPEN_API_READ_PATHS.includes(pathname);
}

/** 请求是否属于 `/open/v1` 命名空间（供 mcp-http.ts 做前缀分发） */
export function isOpenApiPath(pathname: string): boolean {
  return pathname === OPEN_API_PREFIX || pathname.startsWith(`${OPEN_API_PREFIX}/`);
}

export async function handleOpenApiRequest(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  url: URL,
  ctx: OpenApiContext,
): Promise<void> {
  // ① 开关：关闭时连鉴权都不做，直接按「路由不存在」回 404 —— 403 会泄露「接口存在但被关」
  //
  // 图集上传/状态同受此开关（2026-11-25）：运维关掉「外部往我这儿写」时，图集不能被漏在外面。
  // 这是**显式**加的判据 —— `isUploadPath` 只匹配 `/open/v1/import` 前缀，加端点时不会自动覆盖。
  if (!ctx.uploadApi && (isUploadPath(url.pathname) || isAtlasUploadPath(url.pathname) || isEventCommitPath(url.pathname) || isContextWritePath(url.pathname))) {
    sendOpenApiError(res, 404, 'OPEN_API_NOT_FOUND', 'Not Found');
    return;
  }
  /**
   * 读出口同理，但**独立开关**：`downloadApi=false` 只关 `/open/v1/asset|doc`。
   * 与上传开关并列而不是合并——写污染库、读是数据外流，运维需要能单独关其中一侧。
   */
  if (!ctx.downloadApi && isDownloadPath(url.pathname)) {
    sendOpenApiError(res, 404, 'OPEN_API_NOT_FOUND', 'Not Found');
    return;
  }

  // ② 鉴权
  const auth = resolveOpenApiPrincipal(req, { resolveTokenAuth: ctx.resolveTokenAuth });
  if (!auth.ok) {
    sendOpenApiError(res, auth.status, auth.code, auth.message);
    return;
  }
  const principal = auth.principal;

  // ③ 身份漂移守卫：只罩**上传**路径
  //
  // 漂移意味着 daemon 内存中的 engine/句柄指向旧 vectorDir，继续接受上传会把数据写到错误位置，
  // 与 `/api/*` 同口径 fail-loud。但 `/ping` 必须豁免 —— 它是漂移/配置异常时唯一还能确认
  // 「服务活着、token 有效、上限多少」的通道，拦掉它等于把诊断入口一起关死
  // （`scope-collection.ts` 的注释点名了 `/healthz` 与 ping 这两个端点必须可用）。
  // 图集写入同样罩：图集落在 `<kb>/<scope>/.atlas/`，kbDir 随配置变化，漂移时继续写等于写错库
  if (isUploadPath(url.pathname) || isAtlasWritePath(url.pathname) || isEventCommitPath(url.pathname) || isContextWritePath(url.pathname)) {
    try {
      assertDaemonIdentityCurrent(ctx.config);
    } catch (err) {
      const e = err as Error & { code?: string };
      sendOpenApiError(res, 409, 'OPEN_API_DAEMON_DRIFT', e.message);
      return;
    }
  }

  // ④ 路由
  const method = (req.method ?? 'GET').toUpperCase();
  const route = ROUTES.find((r) => r.path === url.pathname);
  if (!route) {
    sendOpenApiError(res, 404, 'OPEN_API_NOT_FOUND', 'Not Found');
    return;
  }
  if (route.method !== method) {
    // 405 必须带 Allow：curl 用户与 agent 都靠它判断「是不是写错方法」而不是「路径没了」
    const allow = [...new Set(ROUTES.filter((r) => r.path === url.pathname).map((r) => r.method))].join(', ');
    sendOpenApiError(res, 405, 'OPEN_API_METHOD_NOT_ALLOWED', `该路径只接受 ${allow}`, {}, { Allow: allow });
    return;
  }

  try {
    await route.handler({ req, res, url, ctx, principal });
  } catch (err) {
    // 未预期异常只回通用文案：内部路径/参数可能含 token 或本地路径
    process.stderr.write(`[open-api] ${method} ${url.pathname} 处理失败：${(err as Error).message}\n`);
    sendOpenApiError(res, 500, 'OPEN_API_INTERNAL', '服务内部错误，请查看服务端日志');
  }
}
