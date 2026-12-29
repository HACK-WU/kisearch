/**
 * mcp-http.ts —— ki mcp 的 Streamable HTTP 传输 + 幂等单例守护
 *
 * 背景（多 IDE 锁冲突根治）：
 *   嵌入式向量库同一时刻只能由一个 owner 进程持锁打开。当前 HTTP daemon
 *   是指定 vectorDir 的唯一 zvec owner；CLI 与 stdio MCP 均通过 daemon
 *   调度/桥接，不再各自打开 Collection 或互相争抢锁。
 *
 * 关键设计：
 *   - 传输：@modelcontextprotocol/sdk 的 StreamableHTTPServerTransport（node:http 内建，不引入 express）
 *   - 会话：每个 initialize 建一个 transport + 一个 McpServer（经工厂），共享模块级单例 engine
 *   - 鉴权：按绑定地址条件生效——回环免鉴权，非回环强制 Bearer Token
 *   - 单例：启动先探活 /healthz，已有健康 kisearch 实例则复用退出；写 lock 文件供排查
 */

import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { readKiVersion } from './version-guard.js';
import { findTokenAuth, tokenCount, ALL_SCOPES, type TokenAuth } from './mcp-token.js';
import { resolveWebPrincipal, toTokenAuth } from './web-auth.js';
import { checkRequestSecurity } from './auth/request-security.js';
import {
  isReadOnlyTool,
  readonlyRejectMessage,
  SCOPE_LESS_ENUM_TOOL_NAMES,
  isSearchTool,
  TOKEN_READONLY,
  TOKEN_MODEL_FORBIDDEN,
  isModelConsumingTool,
  modelConsumingRejectMessage,
} from './mcp-tools/tool-access.js';
import { startAskGc } from './chat/ask/ask-gc.js';
import { listLiveStdioLocks, pidAlive as localPidVisible } from './mcp-stdio-lock.js';
import { embedQueryOnce, findMissingScopeCollections, getVectorResourceMetrics, getVectorizationMetrics, isQueryEmbedDegradable, runWithVectorSource } from './vector-client.js';
import { SERVICE_NAME } from './constants.js';
import { getSharedOperationCoordinator, kindForMcpToolNames, GLOBAL_SCOPE } from './operation-coordinator.js';
import { getDataSourceSchedulerState } from './datasource-scheduler.js';
import { getEventArchiveSchedulerState } from './events/event-archive-scheduler.js';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { loadConfig, getConfigLoadIssue, resolveScope, runWithConfigSnapshot, getKiDir, type KiConfig } from './config.js';
import { makeViewNameResolver } from './scope-view.js';
import { isScopeAccessAllowed, loadViewsSnapshot } from './scope-access.js';
import { mapWithConcurrency, queryVectorCacheKey, runWithPrecomputedQueryVectors, type PrecomputedQueryVector } from './query-vector-precompute.js';
import { DEFAULT_QUERY_EMBED_TIMEOUT_MS, timeoutSecondsToMs } from './query-timeout.js';
import { configFingerprint, daemonIdentityFingerprint, VECTOR_LAYOUT_VERSION, assertDaemonIdentityCurrent, isDaemonIdentityDrifted } from './scope-collection.js';
import { markInterruptedTasks } from './task-registry.js';
import { DEFAULT_UPLOAD_MAX_BYTES } from './open-api/constants.js';
import { handleOpenApiRequest, isOpenApiPath } from './open-api/index.js';
import { sendOpenApiError } from './open-api/respond.js';
import { describeUploadApiReuseMismatch, resolveUploadApi } from './upload-api-flag.js';
import { purgeExpired } from './trash-service.js';
import { resumePendingOnStartup, pendingCount } from './visibility-queue.js';
// 运行时快照（REQ-20261123-003）：工具层据此判断「能不能给出文档链接」。
// 独立模块零依赖，工具层引入它不会反向依赖传输层（避免 import 环）。
import { normalizePublicUrl, setWebRuntime } from './mcp-runtime.js';
// 启动 host 的三义分流与 Host 校验（REQ-20261214-001）：纯函数，零 IO。
import {
  checkHostHeader,
  describeInvalidHost,
  resolveHostIdentity,
  sdkAllowedHosts,
  type HostIdentity,
} from './host-identity.js';

// S0-4：事件循环延迟采样（导入后高负载归因证据：busy 与 idle 一目了然）。
// 进程生命周期均值——长期运行后近期尖峰会被稀释，归因时建议配合两次采样看增量。
const eventLoopHistogram = monitorEventLoopDelay({ resolution: 20 });
eventLoopHistogram.enable();
function eventLoopUtilDelayMs(): number {
  // ★ 无样本时 `mean` 是 **NaN**，不是 0（2026-11-23 实测：count=0 → mean=NaN）。
  // 启动后首个 resolution 窗口（20ms）过去前就会有人来查 /healthz，此时若把 NaN 直接交给
  // JSON.stringify，字段会退化成 null —— 健康检查里「事件循环延迟」这一项永久不可算（事件 #68）。
  // 口径取「无样本 = 0ms」：调用方按 number 消费，不需要再处理 null。
  if (eventLoopHistogram.count === 0) return 0;
  return eventLoopHistogram.mean / 1e6; // ns → ms
}

// 延迟加载的 /api/* 处理器（避免 mcp-http 模块初始化时触发重依赖链）
let apiHandlerPromise: Promise<typeof import('./mcp-http-api.js')> | null = null;
function getApiHandler(): Promise<typeof import('./mcp-http-api.js')> {
  apiHandlerPromise ??= import('./mcp-http-api.js');
  return apiHandlerPromise;
}

/**
 * 默认监听端口 / 地址（定义已移到 `constants.ts`，此处 re-export 兼容既有调用方）。
 *
 * 为什么搬家：`mcp-http.ts` 有 30 个 import，jiti 转译实测 2.7~3.1s。任何「只要一个
 * 端口数字」的文件静态引入本模块，都要付整条 HTTP 栈的编译成本（`ki atlas -h` 曾因此
 * 要 3.2s）。纯常量请从 `./constants.js` 取。
 */
export { DEFAULT_MCP_HTTP_PORT, DEFAULT_MCP_HTTP_HOST } from './constants.js';

/** 单进程最大并发会话数（防止会话无界增长耗尽内存） */
export const DEFAULT_MAX_SESSIONS = 256;

/** 会话空闲超时（毫秒）：超过则回收，默认 30 分钟 */
export const DEFAULT_SESSION_IDLE_MS = 30 * 60 * 1000;

/** 空闲会话清扫间隔（毫秒） */
const SESSION_SWEEP_INTERVAL_MS = 60 * 1000;

/** 优雅退出兜底超时（毫秒）：超过则强制 exit，避免残留进程仍持锁 */
const SHUTDOWN_TIMEOUT_MS = 5000;

/**
 * HTTP lock 路径 / 探活 / probeHost 等纯客户端辅助函数已移到 `mcp-http-client.ts`
 * （本文件 30 个 import，jiti 转译 2.7~3.1s；`ki mcp status` 之类只为发一个 /healthz 请求
 * 不该付整条服务端依赖图的成本）。此处 re-export 保持既有调用方兼容。
 */
export {
  getHttpLockPath,
  listHttpLockPaths,
  probeHost,
  probeHealthz,
  fetchHealthz,
  printHttpStatus,
} from './mcp-http-client.js';

export interface HttpServerOptions {
  /**
   * 启动时声明的 host（`--host` / `mcp.http.host`）。语义见 `host-identity.ts`：
   * IP 照原值绑定；**域名**绑 `0.0.0.0` 并把域名当对外身份（Host 白名单 + 文档链接）。
   */
  host: string;
  port: number;
  /** 非回环绑定时必须提供；回环绑定时忽略 */
  token?: string;
  /** DNS rebinding 保护允许的 Host 头（可选） */
  allowedHosts?: string[];
  /**
   * Host 不匹配时的拒绝形态（`mcp.http.hostReject`，缺省 `forbid`）：
   * - `forbid`：403 + `{ok:false,error:"Forbidden"}`，不解释原因；
   * - `drop`：直接销毁连接，对外表现为「无响应」，连服务存在都不暴露。
   */
  hostReject?: 'forbid' | 'drop';
  /** 本机回环免登录自动管理员（缺省 true；false = 本机也必须登录） */
  localAdmin?: boolean;
  /**
   * 每个 MCP 会话新建一个 McpServer 的工厂。
   * 接收该会话的完整授权（scope 集合 + 访问模式）：null = 免鉴权（不限且可读写）。
   * - scope 集合供枚举类工具（ki_scope_list）按授权过滤，避免泄露未授权 scope
   * - readOnly 让只读会话只注册读工具（tools/list 不出现写工具）
   */
  buildServer: (auth: TokenAuth | null) => McpServer;
  /** 进程退出前的额外清理（如停止 version guard） */
  onShutdown?: () => void;
  /** --web：同时提供前端静态页面（默认 webDir，浏览器访问 http://<host>:<port>/） */
  web?: boolean;
  /**
   * 第三方上传 API（`/open/v1/import/*`）开关，缺省 true。
   *
   * 关闭只拦该前缀：`/api/*`、`/mcp`、`/healthz`、`/open/v1/ping` 全部不受影响
   * —— 这是本需求的硬边界（见 design/S03 §3.3）。生效值会写进 lock 供
   * `ki mcp status` 与 `ki mcp restart` 读取。
   */
  uploadApi?: boolean;
  /**
   * 只读取件开关（`mcp.http.downloadApi`，缺省 true，REQ-20261124-002）。
   * false 时 `/open/v1/asset` 与 `/open/v1/doc` 一律 404；`ping` / `events` 不受影响。
   */
  downloadApi?: boolean;
  /** 第三方上传单次请求体上限（字节，缺省 512MB）：只用于启动日志回显与后续路由限流 */
  uploadMaxBytes?: number;
  /**
   * 对外可访问的站点根（`mcp.http.publicUrl`，REQ-20261123-003）。
   *
   * 只用于「写工具返回文档链接」的取址：配了就以它为准（含子路径），不配按请求 Host 推导。
   * 启动时写入运行时快照，之后只读——改动需重启才生效（与 `--web` 同）。
   */
  publicUrl?: string | null;
}

import { isLoopbackHost } from './net-addr.js';
// re-export isLoopbackHost 保持向后兼容（外部/测试从 mcp-http 引用）
export { isLoopbackHost };

// 本文件内部仍要调用探活辅助函数（re-export 不产生本地绑定），单独 import 一份。
import { fetchHealthz, probeHealthz, getHttpLockPath } from './mcp-http-client.js';

/** 判断请求体是否为 initialize（新会话触发） */
function isInitializeBody(body: unknown): boolean {
  const isInit = (m: unknown): boolean =>
    !!m && typeof m === 'object' && (m as { method?: unknown }).method === 'initialize';
  return Array.isArray(body) ? body.some(isInit) : isInit(body);
}

/**
 * 无 scope 参数的工具白名单（schema **不含 `scope` 参数**；可含 limit / offset 等分页参数，
 * 输出由工具层按 authScopes 过滤）。
 *
 * 这类「枚举/元数据」工具的授权语义是「按 Token 权限集合过滤输出」，而非「校验单点
 * scope」，不适用「缺省 default」的单点越权规则——否则受限 Token（授权不含 default）
 * 按契约无参调用会天然被 403（其安全边界由工具层 authScopes 过滤兜住，不受影响）。
 *
 * ⚠️ 清单本体在 `mcp-tools/tool-access.ts::SCOPE_LESS_ENUM_TOOL_NAMES`（与只读调度口径同源），
 *    新增 schema 不含 scope 参数的工具时改那一处即可。
 */
const SCOPE_LESS_TOOLS = new Set(SCOPE_LESS_ENUM_TOOL_NAMES);

/**
 * 校验请求体中所有 tools/call 的 scope 是否均在授权集合内。
 * 逐个 tools/call 校验（含 batch 数组），任一越权即拒绝，防止「batch 首项合法、后续越权」绕过。
 * 白名单工具（SCOPE_LESS_TOOLS）跳过此校验，由工具层 authScopes 过滤兜底。
 *
 * ★ **视图的两段判定**（REQ-20261104-004 D3 / R-09）：
 *   只校验「视图名本身是否被授权」是不够的 —— 那样 token `['team','a']`（team=[a,b]）
 *   仍能用 `--scope team` 读到未授权的 b。所以名字通过后，还要 `viewMembers(name)`
 *   拿到成员并逐个校验（**全有或全无**，缺任一即整段拒绝）。
 *
 * @param viewMembers 视图名 → 成员；返回 null 表示「不是视图」。
 *   不传则退化为旧行为（只校验名字），供不涉及视图的调用方与单测使用。
 * @returns 违规的 scope（需拒绝）；null 表示无需拒绝（非 tools/call 或全部 scope 被授权）
 * @internal 导出仅供单测（白盒验证多 scope 逐段校验）；非稳定公共 API。
 */
export function findScopeViolation(
  body: unknown,
  scopes: string[],
  viewMembers?: (name: string) => string[] | null,
): string | null {
  const items = Array.isArray(body) ? body : [body];
  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    const m = item as {
      method?: unknown;
      params?: { name?: unknown; arguments?: { scope?: unknown } };
    };
    if (m.method !== 'tools/call') continue;
    // 无 scope 参数的枚举工具：放行给工具层按授权集合过滤（见 SCOPE_LESS_TOOLS 注释）
    if (typeof m.params?.name === 'string' && SCOPE_LESS_TOOLS.has(m.params.name)) continue;
    // 缺失/非法 arguments 等价于工具层 zod 缺省 scope='default'，必须参与校验，
    // 否则恶意客户端省略 arguments 即可绕过闸门读未授权的 default scope。
    // 多 scope（逗号分隔）：逐段校验，任一段越权即拒绝，防止 "authorized,secret" 绕过。
    const rawArgs = m.params?.arguments;
    const args = rawArgs && typeof rawArgs === 'object' ? rawArgs : {};
    const scope = (args as { scope?: unknown }).scope;
    const trimmed = typeof scope === 'string' ? scope.trim() : '';
    const segments = trimmed.length > 0
      ? trimmed.split(',').map((s) => s.trim()).filter(Boolean)
      : [];
    const effectiveList = segments.length > 0 ? segments : ['default'];
    for (const effective of effectiveList) {
      if (viewMembers) {
        /*
         * 判定收敛到 `scope-access`：与 Web REST 通道（/api/doc/list、/api/doc/get…）
         * 共用同一份实现，避免"同一份授权，一条通道放行、另一条拒绝"。
         * 规则 = 名字被授权 ∧ 是视图时全部成员也被授权（全有或全无）。
         */
        if (!isScopeAccessAllowed(scopes, effective, { viewMembers })) return effective;
        continue;
      }
      // 不传 resolver：退化为 003 时代的「只校验名字」（仅供既有单测与不涉及视图的调用方）
      if (scopes.includes(ALL_SCOPES)) continue;
      if (!scopes.includes(effective)) return effective;
    }
  }
  return null;
}

/** 统一返回 MCP scope 越权响应；返回 true 表示请求已被拒绝。 */
function rejectScopeViolationRequest(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  body: unknown,
  authScopes: string[] | null,
): boolean {
  if (authScopes === null) return false;

  /*
   * 视图成员表**惰性加载**：只有「名字已通过授权」的段才会触发读盘。
   * 越权请求在第一段就被拒，不会碰磁盘；一次请求最多读一次 views.json。
   *
   * R-03（2026-12-11）：读取走 `scope-access::loadViewsSnapshot`，与 `/api` 共用同一份
   * mtime+size 缓存（此前这里每请求 `readViews`，同一判定两条通道各读一次盘）。
   * 损坏仍抛 `ViewError` → 下面的 catch 兜成 503，错误映射没有被缓存层吞掉。
   */
  let lookup: ((name: string) => string[] | null) | null = null;
  const viewMembers = (name: string): string[] | null => {
    if (!lookup) {
      const views = loadViewsSnapshot(loadConfig());
      lookup = (n) => views[n]?.members ?? null;
    }
    return lookup(name);
  };

  let violation: string | null;
  try {
    violation = findScopeViolation(body, authScopes, viewMembers);
  } catch (err) {
    /*
     * ★ fail-closed：views.json 损坏时**绝不能**当成「没有视图」放行 ——
     *   那会让 `--scope <视图名>` 直接读到未授权成员（D3 被静默绕过）。
     *   宁可返回 503 也不越权；运维修好文件即自动恢复。
     */
    process.stderr.write(
      `[kisearch] 视图成员校验失败，按拒绝处理（不降级为放行）：${(err as Error).message}\n`,
    );
    sendJson(res, 503, {
      jsonrpc: '2.0',
      error: { code: -32603, message: 'Service Unavailable: 视图定义不可读，请检查 views.json' },
      id: extractJsonRpcId(body),
    });
    return true;
  }
  if (violation === null) return false;
  // 响应体不下发具体 scope，避免被用于枚举探测；服务端日志保留诊断信息。
  process.stderr.write(
    `[kisearch] scope 越权拦截：来自 ${req.socket.remoteAddress ?? '未知'}，` +
      `请求 scope "${violation}" 不在该 Token 授权范围内（授权：${authScopes.join(', ')}）。\n`,
  );
  sendJson(res, 403, {
    jsonrpc: '2.0',
    error: { code: -32002, message: 'Forbidden: 无权访问该 scope' },
    id: extractJsonRpcId(body),
  });
  return true;
}

/**
 * 校验请求体中所有 tools/call 是否越出只读 Token 的工具白名单。
 * 逐个 tools/call 校验（含 batch 数组），任一为写工具即拒绝。
 *
 * ★ 为什么必须做这道闸门（只"不注册"是不够的）：
 *   ① MCP 客户端可能缓存建连时的 tools/list，权限变更后仍按旧列表发 tools/call；
 *   ② 客户端可以直接构造任意 JSON-RPC，不经过 tools/list。
 *   白名单方向（不在 `READ_ONLY_TOOL_NAMES` 即拒）保证新增工具漏登记时默认被拒（fail-safe）。
 * @returns 违规的工具名；null 表示无需拒绝（非 tools/call 或全部在白名单内）
 * @internal 导出仅供单测（白盒验证 batch 逐项校验）；非稳定公共 API。
 */
export function findReadOnlyViolation(body: unknown): string | null {
  const items = Array.isArray(body) ? body : [body];
  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    const m = item as { method?: unknown; params?: { name?: unknown } };
    if (m.method !== 'tools/call') continue;
    const name = m.params?.name;
    if (typeof name !== 'string') continue;
    if (!isReadOnlyTool(name)) return name;
  }
  return null;
}

/** 只读 Token 调用写工具的统一 403 响应；返回 true 表示请求已被拒绝。 */
function rejectReadOnlyRequest(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  body: unknown,
  auth: TokenAuth | null,
): boolean {
  if (auth === null || !auth.readOnly) return false;
  const violation = findReadOnlyViolation(body);
  if (violation === null) return false;
  /**
   * 分流（REQ-20261113-001 · S-02 §3.2）：`ki_ask` 这类**模型消耗型**工具不是写入工具，
   * 复用 `TOKEN_READONLY` 会把"只读 Token 不许烧模型额度"说成"不许写入"，
   * 把调用方引去查写权限 —— 归因错误比不给原因更浪费时间。
   */
  const modelConsuming = isModelConsumingTool(violation);
  process.stderr.write(
    `[kisearch] 只读 Token 拦截${modelConsuming ? '模型消耗型' : '写入'}工具：`
    + `来自 ${req.socket.remoteAddress ?? '未知'}，工具 "${violation}" 不在只读白名单内。\n`,
  );
  sendJson(res, 403, {
    jsonrpc: '2.0',
    error: {
      code: -32003,
      message: modelConsuming
        ? modelConsumingRejectMessage(violation, auth.id)
        : readonlyRejectMessage(violation, auth.id),
      data: { code: modelConsuming ? TOKEN_MODEL_FORBIDDEN : TOKEN_READONLY },
    },
    id: extractJsonRpcId(body),
  });
  return true;
}

/** 提取 JSON-RPC 请求 id（供错误响应回填，兼容 batch 取首项） */
function extractJsonRpcId(body: unknown): unknown {
  const item = Array.isArray(body) ? body[0] : body;
  if (item && typeof item === 'object') return (item as { id?: unknown }).id ?? null;
  return null;
}

/**
 * 从 MCP 请求体提取撞锁日志来源标识：tools/call 取工具名（batch 取首个），
 * 其他取 JSON-RPC method；无法识别时返回 'mcp'。
 * 来源截断到 80 字符：name/method 来自客户端请求体，防超长串污染日志。
 */
function describeMcpSource(body: unknown): string {
  const first = Array.isArray(body) ? body[0] : body;
  if (first && typeof first === 'object') {
    const msg = first as Record<string, unknown>;
    const params = msg.params as Record<string, unknown> | undefined;
    if (msg.method === 'tools/call' && params && typeof params.name === 'string') {
      return `mcp:${params.name.slice(0, 80)}`;
    }
    if (typeof msg.method === 'string') return `mcp:${msg.method.slice(0, 80)}`;
  }
  return 'mcp';
}

/** 读取并解析 JSON 请求体（POST）；空体返回 undefined */
function readJsonBody(req: http.IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    const MAX = 16 * 1024 * 1024; // 16MB 上限，防止滥用
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size > MAX) {
        reject(new Error('request body too large'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf-8').trim();
      if (!text) return resolve(undefined);
      try {
        resolve(JSON.parse(text));
      } catch (err) {
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
    req.on('error', reject);
  });
}

/** /healthz 返回体结构（完整版：服务端写、客户端读，两处必须同形） */
export interface HealthzInfo {
  ok: boolean;
  name: string;
  pid: number;
  version?: string;
  host?: string;
  port?: number;
  protocol?: number;
  configFingerprint?: string;
  layoutVersion?: number;
  queue?: { activeWorkers: number; maxWorkers: number; queues: Record<string, number> };
  vectorResources?: import('./vector-client.js').VectorResourceMetrics;
  vectorization?: import('./vector-client.js').VectorizationMetrics;
  /** 启动以来的鉴权失败次数（仅非回环鉴权模式下出现） */
  authFailures?: number;
}

/**
 * `fetchHealthz` / `probeHealthz` / `probeHost` / lock 路径函数定义在 `mcp-http-client.ts`。
 * `HealthzInfo` 接口保留在本文件（服务端写它、客户端读它，定义只此一份）。
 */

function sendJson(res: http.ServerResponse, status: number, payload: unknown): void {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(payload));
}

/** 静态文件 MIME 映射 */
const STATIC_MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.webp': 'image/webp',
  '.json': 'application/json; charset=utf-8',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.ttf': 'font/ttf',
  '.map': 'application/json; charset=utf-8',
};

/** 固定名文件（index.html 等）：每次回源校验，避免旧 HTML 继续引用已删除的 hash chunk */
const HTML_CACHE_CONTROL = 'no-cache';
/** `assets/` 下的 Vite 产物带 content hash：内容变则文件名变，可长缓存 */
const ASSET_CACHE_CONTROL = 'public, max-age=31536000, immutable';

/**
 * 提供 --web 静态页面：GET 请求。
 *
 * SPA fallback **只对无扩展名的前端路由**生效；`assets/*` 与已知静态扩展名的缺失文件一律 404
 * （回 index.html 会让动态 import 拿到 HTML，错误信息退化为 MIME 失败，掩盖真因）。
 */
export function serveStatic(res: http.ServerResponse, webDir: string, pathname: string): void {
  try {
    // 防路径穿越：decodeURIComponent 后 normalize，确保解析路径仍在 webDir 内
    let decoded: string;
    try {
      decoded = decodeURIComponent(pathname);
    } catch {
      sendJson(res, 400, { ok: false, error: 'Bad Request: invalid URL encoding' });
      return;
    }
    const relative = decoded === '/' ? 'index.html' : decoded.replace(/^\/+/, '');
    const webRoot = path.resolve(webDir);
    const resolved = path.resolve(webRoot, relative);
    // 必须检查 path segment 边界；仅 startsWith(webRoot) 会把
    // /web-evil/secret 当成 /web 下的路径，允许 SPA 静态服务越界读文件。
    if (resolved !== webRoot && !resolved.startsWith(webRoot + path.sep)) {
      sendJson(res, 403, { ok: false, error: 'Forbidden' });
      return;
    }

    // 物理路径复检：webDir 内的符号链接也可能把读取目标指向宿主机外部，
    // 仅做 lexical path.resolve 无法阻止这类越界。
    try {
      const realRoot = fs.realpathSync(webRoot);
      const realResolved = fs.realpathSync(resolved);
      if (realResolved !== realRoot && !realResolved.startsWith(realRoot + path.sep)) {
        sendJson(res, 403, { ok: false, error: 'Forbidden' });
        return;
      }
    } catch (err) {
      // 不存在的目标交给下方 SPA fallback；其它 realpath 错误按静态服务异常处理。
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        sendJson(res, 500, { ok: false, error: 'Internal error serving static file' });
        return;
      }
    }

    const ext = path.extname(resolved).toLowerCase();
    /**
     * 是否为构建产物（`assets/` 下的 chunk，或已知静态扩展名）。
     *
     * 这类文件**缺失必须回 404，不能走 SPA fallback**：回 index.html 会让浏览器拿到一份
     * `200 + text/html` 的 `.js`，动态 `import()` 只会报「Failed to fetch dynamically imported
     * module / MIME type mismatch」，把「文件已删」伪装成前端加载故障。
     * 2026-10-18 实测：重新构建后旧标签页仍在请求已删除的 `mermaid.core-<旧 hash>.js`，
     * 页面表现为图表红标「渲染不可用」，排查方向一度被误导到 mermaid 语法。
     */
    const isBuildAsset = relative.startsWith('assets/') || STATIC_MIME[ext] !== undefined;

    // 读文件；不存在时：构建产物 404，只有**无扩展名的前端路由**才 SPA fallback
    let content: Buffer;
    try {
      content = fs.readFileSync(resolved);
    } catch {
      if (isBuildAsset) {
        sendJson(res, 404, { ok: false, error: 'Not Found' });
        return;
      }
      // SPA fallback：非 /api /mcp 的 GET 404 都回 index.html（前端路由接管）
      const index = path.join(webDir, 'index.html');
      if (fs.existsSync(index)) {
        content = fs.readFileSync(index);
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': HTML_CACHE_CONTROL,
        });
        res.end(content);
        return;
      }
      sendJson(res, 404, { ok: false, error: 'Not Found' });
      return;
    }

    res.writeHead(200, {
      'Content-Type': STATIC_MIME[ext] ?? 'application/octet-stream',
      // assets/ 下的文件名带 content hash（内容变则文件名变），可长缓存；
      // 其余（index.html、favicon 等固定名）必须每次回源校验，否则重新构建后
      // 旧 HTML 会继续引用已删除的 hash chunk（同上 2026-10-18 故障的触发条件）。
      'Cache-Control': relative.startsWith('assets/') ? ASSET_CACHE_CONTROL : HTML_CACHE_CONTROL,
    });
    res.end(content);
  } catch {
    sendJson(res, 500, { ok: false, error: 'Internal error serving static file' });
  }
}

/**
 * MCP HTTP 服务构建参数（不含生命周期字段）。
 */
export interface HttpAppOptions {
  /** 是否启用 Bearer Token 鉴权（由调用方按绑定地址判定） */
  authEnabled: boolean;
  /** authEnabled 为 true 时用于校验的 Token */
  token?: string;
  /** DNS rebinding 保护允许的 Host 头（可选） */
  allowedHosts?: string[];
  /**
   * 启动 host 的语义快照（REQ-20261214-001）。缺省时不启用任何 Host 校验，
   * 保持嵌入式调用与既有单测的行为不变。
   */
  hostIdentity?: HostIdentity;
  /** Host 拒绝形态（缺省 forbid）：forbid = 403 空拒绝；drop = 直接断连 */
  hostReject?: 'forbid' | 'drop';
  /** 本机回环免登录自动管理员（缺省 true；false = 本机也必须登录） */
  localAdmin?: boolean;
  /** 每个 MCP 会话新建一个 McpServer 的工厂（接收该会话的完整授权，见 HttpServerOptions） */
  buildServer: (auth: TokenAuth | null) => McpServer;
  /** 对外暴露的绑定地址（写入 /healthz，便于客户端确认连接目标一致，NEG-01） */
  advertiseAddr?: { host: string; port: number };
  /** 最大并发会话数（缺省 DEFAULT_MAX_SESSIONS） */
  maxSessions?: number;
  /** 第三方上传 API（`/open/v1/import/*`）开关，缺省 true（关闭只影响该前缀） */
  uploadApi?: boolean;
  /** 只读取件开关（缺省 true）：false 时 `/open/v1/asset` 与 `/open/v1/doc` 404 */
  downloadApi?: boolean;
  /** 第三方上传单次请求体上限（字节，缺省 512MB） */
  uploadMaxBytes?: number;
  /** 会话空闲超时毫秒（缺省 DEFAULT_SESSION_IDLE_MS） */
  sessionIdleMs?: number;
  /** --web：静态文件根目录（缺省不提供静态页面）；为 null/undefined 时禁用 */
  webDir?: string | null;
  /**
   * 解析请求客户端地址（用于鉴权时判定本地回环来源豁免）。
   * 默认 `(req) => req.socket.remoteAddress`；测试可注入返回非本地地址以验证远程来源需鉴权。
   */
  resolveClientAddr?: (req: http.IncomingMessage) => string | undefined;
  /**
   * 按 Token 明文查询完整授权（scope 集合 + 只读标记）。
   * 默认走多 Token 存储 `findTokenAuth`（读 ~/.ki/mcp-tokens.json）；测试可注入返回固定授权，
   * 以验证 scope 越权与只读拦截（无需触碰真实 HOME 存储）。
   */
  resolveTokenAuth?: (token: string) => TokenAuth | undefined;
}

export interface McpHttpApp {
  /** 已构建但尚未 listen 的 http 服务（便于测试用临时端口驱动） */
  httpServer: http.Server;
  /** 关闭全部在途会话 transport */
  closeAllSessions: () => Promise<void>;
}

/**
 * 构建 MCP HTTP 服务（仅建 server，不 listen、不注册信号、不 process.exit）。
 * 便于单元测试用临时端口驱动并干净关闭；生产生命周期由 startHttpMcpServer 包装。
 */
/**
 * 构造请求 URL。
 *
 * 为什么不让 `new URL` 直接抛：`Host` 头由客户端控制，畸形值（`[`、`a b`、超长串）会让
 * 构造抛错，进而被外层 catch 成 **500 Internal error**。而在域名实例里，这种请求本应命中
 * 后面的 Host 守卫返回 **403 Forbidden**（静默拒绝，不解释）。故这里对畸形 Host 退回
 * localhost —— 路由判定只用 pathname，不会因此走到别的分支。
 */
function requestUrl(req: http.IncomingMessage): URL {
  try {
    return new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);
  } catch {
    return new URL(req.url ?? '/', 'http://localhost');
  }
}

export function createMcpHttpServer(opts: HttpAppOptions): McpHttpApp {
  const { authEnabled, token, allowedHosts, buildServer, advertiseAddr } = opts;
  const hostIdentity = opts.hostIdentity;
  /**
   * 传给 MCP SDK 的 Host 白名单。
   *
   * ⚠️ SDK 用的是 `allowedHosts.includes(hostHeader)` 这种**含端口的精确匹配**，
   * 与我们对 hostname 的比较口径不同（`domain:7433` 会被判 403）。所以域名身份下这里
   * 返回 undefined，改由 `checkHostHeader` 独占判定；其余情况原样透传（语义不变）。
   */
  const transportAllowedHosts = hostIdentity ? sdkAllowedHosts(hostIdentity, allowedHosts) : allowedHosts;
  const localAdmin = opts.localAdmin !== false;
  // 第三方通道的三个生效值：两个开关决定 `/open/v1/import/*`、`/open/v1/asset|doc` 是否 404，
  // 上限供 ping 回显与后续路由限流（REQ-20261124-002 起读出口也有独立开关）
  const uploadApi = opts.uploadApi !== false;
  const downloadApi = opts.downloadApi !== false;
  const uploadMaxBytes = opts.uploadMaxBytes ?? DEFAULT_UPLOAD_MAX_BYTES;
  const maxSessions = opts.maxSessions ?? DEFAULT_MAX_SESSIONS;
  const sessionIdleMs = opts.sessionIdleMs ?? DEFAULT_SESSION_IDLE_MS;
  const webDir = opts.webDir ?? null;
  /** Host 拒绝形态：forbid（默认，403 空拒绝）/ drop（直接断连，不暴露服务存在） */
  const hostRejectMode: 'forbid' | 'drop' = opts.hostReject === 'drop' ? 'drop' : 'forbid';
  // 解析请求客户端地址：默认取 socket.remoteAddress，测试可注入覆盖（验证远程来源需鉴权）
  const resolveClientAddr = opts.resolveClientAddr ?? ((req: http.IncomingMessage) => req.socket.remoteAddress);
  /*
   * 按 Token 查完整授权（scope + 只读）：默认走多 Token 存储，测试可注入覆盖。
   *
   * 第 4 参注入「视图 ID → 当前名字」（D7）：`viewGrants` 存稳定 ID，改名后靠它翻成新名字，
   * 于是改名不需要重新签发 token。解析器**惰性构建**——只有真的出现 ID 需要翻译时才读
   * views.json，纯 scope 的 Token 不会多付一次磁盘 IO。
   */
  const resolveTokenAuth = opts.resolveTokenAuth ?? ((t: string) => {
    let resolveViewName: ((idOrName: string) => string | null) | undefined;
    return findTokenAuth(t, undefined, undefined, (idOrName) => {
      resolveViewName ??= makeViewNameResolver(loadConfig());
      return resolveViewName(idOrName);
    });
  });

  // 每会话一个 transport + 最近活跃时间（用于空闲回收）
  const transports = new Map<string, StreamableHTTPServerTransport>();
  const lastActive = new Map<string, number>();

  // 鉴权失败可观测：客户端（IDE）往往吞掉 401 只显示“工具(0)”，
  // 服务端必须留下痕迹（stderr 日志 + /healthz 计数）才有排查入口。
  let authFailures = 0;
  let lastAuthLogAt = 0;
  const AUTH_LOG_INTERVAL_MS = 5000; // 限流：客户端重试风暴不刷屏
  const logAuthFailure = (req: http.IncomingMessage, reason: string): void => {
    authFailures++;
    const now = Date.now();
    if (now - lastAuthLogAt < AUTH_LOG_INTERVAL_MS) return;
    lastAuthLogAt = now;
    process.stderr.write(
      `[kisearch] 鉴权失败（第 ${authFailures} 次）：来自 ${req.socket.remoteAddress ?? '未知'}，${reason}。` +
        `请核对客户端 Authorization: Bearer 与 ki mcp token list 的输出完全一致（整段复制，勿手抄）。\n`,
    );
  };
  const touch = (id?: string): void => {
    if (id) lastActive.set(id, Date.now());
  };
  /*
   * Host 拒绝可观测（REQ-20261214-001 修订）。
   *
   * 拒绝响应**刻意不解释**（不回显期望域名 / 处置办法），所以 stderr 是唯一的排障入口：
   * 这里必须留下「谁、用什么 Host、期望什么」的完整证据，否则运维只能看到一堆 403。
   * 同样限流：扫描器打满时不能把日志刷爆（计数仍累加，首行带总次数）。
   */
  let hostRejects = 0;
  let lastHostRejectLogAt = 0;
  const HOST_REJECT_LOG_INTERVAL_MS = 5000;
  const logHostReject = (req: http.IncomingMessage, detail: string): void => {
    hostRejects++;
    const now = Date.now();
    if (now - lastHostRejectLogAt < HOST_REJECT_LOG_INTERVAL_MS) return;
    lastHostRejectLogAt = now;
    process.stderr.write(`[kisearch] Host 拒绝（第 ${hostRejects} 次）：${detail}\n`);
  };
  const dropSession = (id: string): void => {
    transports.delete(id);
    lastActive.delete(id);
  };

  // 空闲会话定期回收：客户端异常断开（未发 DELETE）残留的会话不会无限堆积。
  // unref 确保该定时器不阻止进程退出。
  const sweepTimer = setInterval(() => {
    const now = Date.now();
    for (const [id, t] of transports) {
      if (now - (lastActive.get(id) ?? now) > sessionIdleMs) {
        void Promise.resolve(t.close()).catch(() => {});
        dropSession(id);
      }
    }
  }, SESSION_SWEEP_INTERVAL_MS);
  sweepTimer.unref();

  // 短会话（`ki_ask` 的 `ka-*`）TTL 回收（REQ-20261113-001 二期 · S-03 §4.4）：
  // 立即扫一次（兜住停机期间过期的）+ 60s 定时。只碰 `ka-*`，与上面的会话清扫互不干扰。
  // 幂等：重复启动只会保留一个定时器（测试里会多次 startMcpHttpServer）。
  startAskGc();

  const httpServer = http.createServer((req, res) => {
    void handleRequest(req, res).catch((err) => {
      if (!res.headersSent) {
        sendJson(res, 500, {
          jsonrpc: '2.0',
          error: { code: -32603, message: `Internal error: ${(err as Error).message}` },
          id: null,
        });
      } else {
        try {
          res.end();
        } catch {
          /* 忽略 */
        }
      }
    });
  });

  async function handleRequest(
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): Promise<void> {
    const url = requestUrl(req);
    let requestConfig: KiConfig | undefined;

    /*
     * 对外身份守卫（REQ-20261214-001）：`/healthz`、`/open/v1/*`、`/api/*`、`/mcp`、静态页
     * 全部经本函数分流，因此**只需这一处**即可覆盖所有入口面。
     *
     * 位置是故意的（必须在最前）：
     *   - 静态页若先进 SPA fallback，非法 Host 会拿到 index.html 白屏，真因被掩盖；
     *   - `/healthz` 虽免鉴权，但同样不该向「不是本域名」的请求确认实例存在。
     * 本机回环来源始终放行（探活 / status / restart / 排障都靠它），判据见 `checkHostHeader`。
     *
     * 拒绝形态（`mcp.http.hostReject`，默认 forbid）：
     *   - forbid：403 + `{ok:false,error:"Forbidden"}`（/mcp 为通用 JSON-RPC 错误），
     *     不回显期望域名 / 原始 Host / 处置办法 —— 那等于把正确答案送给扫描者；
     *   - drop：直接销毁连接（对外「无响应」），适合连服务存在都不想暴露的部署。
     * 无论哪种，真实原因都只进本机 stderr（限流 5s 一行）——排障靠日志，不靠响应体。
     */
    if (hostIdentity) {
      const hostReject = checkHostHeader(
        req.headers.host,
        hostIdentity,
        resolveClientAddr(req),
        allowedHosts ?? [],
      );
      if (hostReject) {
        logHostReject(req, hostReject.detail);
        if (hostRejectMode === 'drop') {
          // 不写任何字节：客户端看到的是连接被重置（与 nginx 444 同观感）
          req.socket.destroy();
          return;
        }
        // /mcp 的错误体必须是 JSON-RPC 信封，否则 MCP 客户端只显示通用连接错误；
        // 信封里也不放 data —— 细节一律不出网
        sendJson(res, hostReject.status, url.pathname === '/mcp'
          ? {
              jsonrpc: '2.0',
              error: { code: -32003, message: hostReject.rpcMessage },
              id: null,
            }
          : hostReject.body);
        return;
      }
    }

    // /healthz：免鉴权，供单例探活与运维排查
    if (req.method === 'GET' && url.pathname === '/healthz') {
      // healthz 是配置异常/身份漂移时唯一的诊断入口，绝不允许因 loadConfig 抛错而 500：
      // 否则配置写坏时 ki mcp status 会报 running:false，而 daemon 其实活着，
      // 与「漂移/异常时运维必须拿得到诊断端点」的设计意图相反。
      // 同时只调一次 loadConfig：连调两次可能拿到不同快照（配置正在变更）。
      let fingerprint: string | undefined;
      let identityDrift: boolean | undefined;
      let configError: string | undefined;
      try {
        const cfg = loadConfig();
        fingerprint = configFingerprint(cfg);
        identityDrift = isDaemonIdentityDrifted(cfg);
      } catch (err) {
        configError = (err as Error).message;
      }
      // loadConfig 现在对“配置源不可用/内容损坏”会沿用 last-known-good 而不抛错
      //（daemon 是共享故障域，不应因读取问题而全面不可用），因此该故障必须从
      // 这里暴露；否则“当前用的不是磁盘上的配置”这件事完全静默，运维无从诊断。
      const loadIssue = getConfigLoadIssue();
      if (loadIssue && configError === undefined) configError = loadIssue;
      sendJson(res, 200, {
        ok: true,
        name: SERVICE_NAME,
        pid: process.pid,
        version: readKiVersion(),
        ...(advertiseAddr ? { host: advertiseAddr.host, port: advertiseAddr.port } : {}),
        protocol: 1,
        ...(fingerprint !== undefined ? { configFingerprint: fingerprint } : {}),
        layoutVersion: VECTOR_LAYOUT_VERSION,
        ...(identityDrift !== undefined ? { identityDrift } : {}),
        ...(configError !== undefined ? { configError } : {}),
        queue: getSharedOperationCoordinator().snapshot(),
        datasourceScheduler: getDataSourceSchedulerState(),
        // 自动归档调度器状态（REQ-20261228-002）：与数据源调度器同位置暴露，运维可区分「禁用」与「失效」
        eventArchiveScheduler: getEventArchiveSchedulerState(),
        vectorResources: getVectorResourceMetrics(),
        vectorization: getVectorizationMetrics(),
        // S0-4（REQ-20260930-002）：进程资源证据——导入成功输出后 CPU/内存仍高时，
        // 先看这里归因（不预设结论）：rss/heap 区分 native 泄漏 vs JS 堆，
        // cpuUserMs/systemMs 可对比两次采样得增量速率，activeHandles 判断是否有挂起句柄。
        process: (() => {
          const mem = process.memoryUsage(); // 单次快照，四字段同源一致
          const cpu = process.cpuUsage();
          return {
            rssBytes: mem.rss,
            heapUsedBytes: mem.heapUsed,
            heapTotalBytes: mem.heapTotal,
            externalBytes: mem.external,
            cpuUserMs: cpu.user,
            cpuSystemMs: cpu.system,
            activeHandles: process.getActiveResourcesCount?.() ?? null,
            eventLoopDelayMs: Math.round(eventLoopUtilDelayMs() * 100) / 100,
            uptimeMs: Math.round(process.uptime() * 1000),
          };
        })(),
        ...(authEnabled ? { authFailures } : {}),
      });
      return;
    }

    // 身份漂移守卫：仅覆盖业务入口，且用与路由同源的精确匹配（真实 MCP 端点是
    // `=== '/mcp'`；用前缀会把 /mcp-anything 也纳入，一旦前端出现 /mcp-* 静态资源，
    // 漂移时它会返回 409 JSON 而不是文件，破坏「静态资源豁免」的设计意图）。
    // healthz（上方）与静态资源必须豁免 —— 否则漂移时前端页面本身就加载不出来，
    // 用户只能看到一个裸 409、无任何上下文；豁免后前端能正常加载，再调 /api/* 时
    // 拿到 409 并展示错误与出路。
    if (url.pathname.startsWith('/api/') || url.pathname === '/mcp') {
      // 「取配置」与「判漂移」必须分开：loadConfig 会因 YAML 语法错、字段非法、
      // --config 路径不存在而抛错；若无条件归为 DAEMON_IDENTITY_DRIFT，客户端会拿到
      // 「请重启 daemon」的错误出路（重启后仍失败）—— 正是本轮要消灭的文案误导。
      let guardConfig: KiConfig;
      try {
        guardConfig = loadConfig();
        requestConfig = guardConfig;
      } catch (err) {
        sendJson(res, 503, {
          ok: false,
          error: `配置加载失败：${(err as Error).message}`,
          code: 'CONFIG_LOAD_FAILED',
          hint: '请执行 ki doctor 排查配置文件，或 ki config init 重新生成；修复后无需重启即生效。',
        });
        return;
      }
      try {
        // 漂移意味着 daemon 内存中的 engine/句柄指向旧 vectorDir、而路径解析已按新配置走，
        // 继续服务会把数据写到错误位置，故 fail-loud 而不静默跟着配置跑。
        assertDaemonIdentityCurrent(guardConfig);
      } catch (err) {
        const e = err as Error & { code?: string };
        const code = e.code ?? 'DAEMON_IDENTITY_DRIFT';
        // /mcp 的其余错误路径（401/403/503/500）均返回 JSON-RPC 2.0 信封；这里若用
        // REST 包体，MCP SDK 客户端无法解析 → 用户只看到通用连接错误，出路文案丢失。
        sendJson(res, 409, url.pathname === '/mcp'
          ? { jsonrpc: '2.0', error: { code: -32003, message: e.message, data: { code } }, id: null }
          : { ok: false, error: e.message, code });
        return;
      }
    }

    // S-06：浏览器写请求安全基线（Origin / Sec-Fetch-Site / JSON Content-Type）。
    // 非浏览器客户端通常不带 Origin，因此 Bearer / 本机脚本不受影响。
    if (url.pathname.startsWith('/api/') || url.pathname === '/mcp') {
      const securityError = checkRequestSecurity(req);
      if (securityError) {
        sendJson(res, securityError.status, url.pathname === '/mcp'
          ? {
              jsonrpc: '2.0',
              error: {
                code: -32003,
                message: securityError.message,
                data: { code: securityError.code },
              },
              id: null,
            }
          : { ok: false, code: securityError.code, error: securityError.message });
        return;
      }
    }

    // /open/v1/*：第三方程序 API（Bearer-only，独立于前端 /api 与 MCP 通道）
    //
    // 位置要求：必须在静态页 fallback 之前，否则 GET /open/v1/ping 会被 SPA fallback 成 index.html。
    // 这里只做「前缀分发 + 请求级上下文」，路由语义（哪些算上传、开关拦谁）归 open-api 自己，
    // 否则 mcp-http 会逐渐理解 open-api 的内部路由（design S-03 §3.3 的分层要求）。
    if (isOpenApiPath(url.pathname)) {
      let openCfg: KiConfig;
      try {
        openCfg = requestConfig ?? loadConfig();
      } catch (err) {
        sendOpenApiError(res, 503, 'OPEN_API_INTERNAL', `配置加载失败：${(err as Error).message}`);
        return;
      }
      await runWithConfigSnapshot(openCfg, () => runWithVectorSource(`open-api:${url.pathname}`, () =>
        handleOpenApiRequest(req, res, url, {
          resolveTokenAuth,
          uploadApi,
          downloadApi,
          uploadMaxBytes,
          config: openCfg,
        }),
      ));
      return;
    }

    // /api/*：方案 A 扩展接口（导入/健康/文档列表），与 MCP 会话隔离
    // 注意：/api/* 未匹配的请求返回 JSON 404（不 fallback 到静态页面，防止前端 JSON.parse 崩溃）
    if (url.pathname.startsWith('/api/')) {
      const api = await getApiHandler();
      // 撞锁日志来源标注：以 API 端点路径标识（执行链内 probeWithRetry 日志附带）
      await runWithConfigSnapshot(requestConfig ?? loadConfig(), () => runWithVectorSource(`api:${url.pathname}`, () =>
        api.handleApiRequest(req, res, url, {
          authEnabled,
          token,
          clientAddr: resolveClientAddr(req),
          localAdmin,
          // /api/* 目前只有 scope 维度（只读 Token 的写工具限制仅作用于 MCP 通道，见 docs/mcp-http.md「只读 Token」）
          resolveTokenScopes: (t: string) => resolveTokenAuth(t)?.scopes,
          resolveTokenAuth,
        }),
      ));
      return;
    }

    if (url.pathname !== '/mcp') {
      // --web：提供前端静态页面（GET 请求走静态服务，含 SPA fallback）
      if (webDir && req.method === 'GET') {
        serveStatic(res, webDir, url.pathname);
        return;
      }
      sendJson(res, 404, { ok: false, error: 'Not Found' });
      return;
    }

    // 鉴权：local-admin（回环 + Host 回环 + 无 XFF）→ Bearer → 会话 Cookie。
    // Bearer 存在但无效时 401，不回退 Cookie；Bearer 优先于 Cookie。
    const clientAddr = resolveClientAddr(req);
    const principalResult = resolveWebPrincipal(req, {
      authEnabled,
      ...(token ? { token } : {}),
      clientAddr,
      localAdmin,
      resolveTokenAuth,
    });
    if (principalResult.rejected || !principalResult.principal) {
      const reason = principalResult.rejected === 'invalid-token'
        ? 'Token 无效（未在托管 Token 存储中匹配到）'
        : '请求未携带有效身份（Bearer Token 或 Web 登录）';
      logAuthFailure(req, reason);
      res.writeHead(401, { 'Content-Type': 'application/json', 'WWW-Authenticate': 'Bearer' });
      res.end(
        JSON.stringify({
          jsonrpc: '2.0',
          error: { code: -32001, message: 'Unauthorized: invalid or missing credentials' },
          id: null,
        }),
      );
      return;
    }
    const sessionAuth = toTokenAuth(principalResult.principal);

    if (req.method === 'POST') {
      await handleMcpPost(req, res, sessionAuth, requestConfig ?? loadConfig());
      return;
    }
    if (req.method === 'GET' || req.method === 'DELETE') {
      await handleSessionRequest(req, res);
      return;
    }
    res.writeHead(405, { 'Content-Type': 'application/json', Allow: 'GET, POST, DELETE' });
    res.end(JSON.stringify({ ok: false, error: 'Method Not Allowed' }));
  }

  async function handleMcpPost(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    sessionAuth: TokenAuth | null,
    requestConfig: KiConfig,
  ): Promise<void> {
    const body = await readJsonBody(req);
    // 撞锁日志来源标注：提取首个 tools/call 工具名（或 JSON-RPC method），
    // 后续执行链（含各工具 handler）内 probeWithRetry 的日志会附带该来源
    const messages = Array.isArray(body) ? body : [body];
    const readMethod = (message: unknown): unknown => (message && typeof message === 'object'
      ? (message as { method?: unknown }).method
      : undefined);
    // 会话级方法（initialize / notifications/* / tools/list / ping）不触碰 zvec 与 KB 状态。
    // 把它们排进 scope 队列会让长任务（如 import）期间新开的 IDE 无法建连：
    // initialize 排在队尾 → 客户端初始化超时 → 连接失败（可用性回退）。
    const touchesState = messages.some((message) => {
      const method = readMethod(message);
      return method === 'tools/call' || method === 'resources/read' || method === 'resources/list';
    });
    if (!touchesState) {
      return handleMcpPostInner(req, res, sessionAuth, body);
    }
    const queueScopes = new Set<string>();
    let needsGlobal = false;
    let onlyReadOnly = true;
    // 本次请求调用的 MCP 工具名（仅 tools/call），供读/写任务类型判定。
    // 2026-10-13 修复：此前 MCP 通道整批缺省 `write` ⇒ 导入/向量化期间浏览页正文
    // （ki_get_module_info）被排到队尾（隔离实测 8745ms）。
    const calledTools: string[] = [];
    /**
     * 用量记账目标（REQ-20261112-001 S-01）。
     *
     * ★ 必须按**工具逐条**给出，不能用整批 `kind` × scope 推导：
     *   `kindForMcpToolNames` 是整批判定（混入一个写工具就整批回退 `write`），
     *   一个 batch 里 `ki_search(a)` + `ki_store(b)` 会把 a 的查询记成写入。
     * ★ 三态：检索类 → read；其它读工具（管理类）→ 不计；写工具 → write。
     * ★ 同批同 scope 去重，write 优先（写是更重的事件，记成读会掩盖一次真实写入）。
     */
    const usageMap = new Map<string, 'read' | 'write'>();
    for (const message of messages) {
      const method = readMethod(message);
      if (method !== 'tools/call' && method !== 'resources/read' && method !== 'resources/list') continue;
      const toolName = method === 'tools/call' && message && typeof message === 'object'
        ? ((message as { params?: { name?: unknown } }).params?.name)
        : undefined;
      if (method === 'tools/call' && typeof toolName === 'string') calledTools.push(toolName);
      // scope / 视图枚举都是只读且自带 fastFail 撞锁降级（“下拉不应因向量锁挂起十余秒”），
      // 归入只读通道：不占用任何 scope，也不被其他 scope 的写操作阻塞。
      if (typeof toolName === 'string' && SCOPE_LESS_TOOLS.has(toolName)) continue;
      onlyReadOnly = false;
      const args = message && typeof message === 'object'
        ? ((message as { params?: { arguments?: unknown } }).params?.arguments as { scope?: unknown } | undefined)
        : undefined;
      const rawScope = typeof args?.scope === 'string' ? args.scope.trim() : '';
      const scopes = rawScope.split(',').map((scope) => scope.trim()).filter(Boolean);
      // 缺省 scope 与 CLI 的默认 scope 共用同一条队列；否则 MCP/CLI 都未传 scope
      // 时会落到不同的队列，绕过同 scope 串行约束。
      const targetScopes = scopes.length > 0 ? scopes : ['default'];
      for (const scope of targetScopes) queueScopes.add(scope);

      // 用量口径：只有落在统计口径内的工具才记账（三态见 usageMap 注释）
      if (typeof toolName === 'string') {
        const usageKind = isSearchTool(toolName)
          ? 'read'
          : kindForMcpToolNames([toolName]) === 'read'
            ? null                                   // 管理类读（doc 列表等）：不计
            : 'write';
        if (usageKind !== null) {
          for (const scope of targetScopes) {
            if (usageMap.get(scope) !== 'write') usageMap.set(scope, usageKind);
          }
        }
      }
    }
    // 多 scope batch 只需占用它**实际涉及**的分片，不再归入全局屏障：
    // 旧写法把多 scope 请求当成全局独占，会在它排队期间冻结所有无关 scope 的调度。
    const occupied = needsGlobal ? [GLOBAL_SCOPE] : (onlyReadOnly ? [] : [...queueScopes]);
    // 预计算会触发外部 embedding，必须先完成与正式执行路径相同的 scope 鉴权，
    // 防止无权请求利用 timeout=60 消耗 provider 资源。
    if (rejectScopeViolationRequest(req, res, body, sessionAuth?.scopes ?? null)) return;
    // 只读 Token：写工具一律拒绝。工具未注册只解决"看不到"——
    // 客户端缓存列表或直接构造 JSON-RPC 时仍会发过来，必须在任何副作用之前兜住。
    if (rejectReadOnlyRequest(req, res, body, sessionAuth)) return;
    // O3：embedding 预计算在 submit 之前完成（无锁阶段），使网络等待不再占用 scope 窗口——
    // 同 scope 串行时慢 embed 不再阻塞队列中的后续请求。结果经 AsyncLocalStorage 传递。
    const precomputedVectors = await precomputeSearchQueryVectors(messages, requestConfig);
    await getSharedOperationCoordinator().submit(
      { operation: 'mcp-request', params: body },
      () => runWithPrecomputedQueryVectors(precomputedVectors, () => runWithConfigSnapshot(requestConfig, () => runWithVectorSource(
        describeMcpSource(body),
        () => handleMcpPostInner(req, res, sessionAuth, body),
      ))),
      occupied,
      // 读工具（ki_get_module_info / ki_group_list）判 `read`：它们不写元数据/引擎、
      // 允许只读访问 zvec（实测导入期间引擎直读 68–220ms）⇒ 不再被导入长任务排到队尾。
      // 混入任一写工具即整批回退 `write`（见 kindForMcpToolNames）。
      kindForMcpToolNames(calledTools),
      // 用量记账目标：按工具逐条精确给出（整批 kind 会混算，见 usageMap 注释）
      [...usageMap].map(([scope, kind]) => ({ scope, kind })),
    );
  }

  async function handleMcpPostInner(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    sessionAuth: TokenAuth | null,
    body: unknown,
  ): Promise<void> {

    // scope 越权校验已在预计算前执行；这里再守一层，覆盖无状态请求与未来调用方。
    if (rejectScopeViolationRequest(req, res, body, sessionAuth?.scopes ?? null)) return;
    if (rejectReadOnlyRequest(req, res, body, sessionAuth)) return;

    const sid = req.headers['mcp-session-id'];
    const sessionId = Array.isArray(sid) ? sid[0] : sid;

    let transport: StreamableHTTPServerTransport | undefined;
    if (sessionId && transports.has(sessionId)) {
      transport = transports.get(sessionId);
      touch(sessionId);
    } else if (!sessionId && isInitializeBody(body)) {
      // 新会话：先做会话数上限保护，避免本机进程反复 initialize 致 Map 无界增长
      if (transports.size >= maxSessions) {
        sendJson(res, 503, {
          jsonrpc: '2.0',
          error: {
            code: -32000,
            message: `Too many active sessions (>= ${maxSessions})；请稍后重试或关闭闲置连接。`,
          },
          id: null,
        });
        return;
      }
      const newTransport = new StreamableHTTPServerTransport({
        sessionIdGenerator: () => crypto.randomUUID(),
        ...(transportAllowedHosts && transportAllowedHosts.length > 0
          ? { enableDnsRebindingProtection: true, allowedHosts: transportAllowedHosts }
          : {}),
        onsessioninitialized: (id: string) => {
          transports.set(id, newTransport);
          touch(id);
        },
        onsessionclosed: (id: string) => {
          dropSession(id);
        },
      });
      newTransport.onclose = () => {
        if (newTransport.sessionId) dropSession(newTransport.sessionId);
      };
      // 会话建立时按该 Token 的访问模式装配工具集：
      // 只读会话只注册读工具（tools/list 即不含写工具）；权限变更后需重连才刷新列表，
      // 但 tools/call 侧每次都按当次请求解析的 sessionAuth 实时拦截（见 rejectReadOnlyRequest）。
      const server = buildServer(sessionAuth);
      await server.connect(newTransport);
      transport = newTransport;
    } else {
      sendJson(res, 400, {
        jsonrpc: '2.0',
        error: { code: -32000, message: 'Bad Request: no valid session ID' },
        id: null,
      });
      return;
    }

    await transport!.handleRequest(req, res, body);
  }

  async function handleSessionRequest(
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): Promise<void> {
    const sid = req.headers['mcp-session-id'];
    const sessionId = Array.isArray(sid) ? sid[0] : sid;
    if (!sessionId || !transports.has(sessionId)) {
      sendJson(res, 400, { ok: false, error: 'Invalid or missing session ID' });
      return;
    }
    touch(sessionId);
    await transports.get(sessionId)!.handleRequest(req, res);
  }

  async function closeAllSessions(): Promise<void> {
    clearInterval(sweepTimer);
    for (const t of transports.values()) {
      try {
        await t.close();
      } catch {
        /* 忽略 */
      }
    }
    transports.clear();
    lastActive.clear();
  }

  return { httpServer, closeAllSessions };
}

/** 查询向量预计算并发上限：并发度等于对外部 embedding 的瞬时压力，无上限会把"并行化"变成对 provider 的突发压测 */
const QUERY_PRECOMPUTE_CONCURRENCY = 4;

/**
 * 从 MCP 请求体提取 ki_search 的查询参数（纯函数，供预计算与测试共用）。
 *
 * ⚠️ 与 `src/lib/mcp-tools/search.ts` 的工具 schema 耦合（工具名 `ki_search`、参数名
 * `query` / `scope` / `timeout`）：参数改名会让预计算静默失效（不报错，只是失去优化），
 * 故由 `test/query-vector-precompute.test.ts` 的守卫用例断言该契约。
 */
export function extractSearchQueryArgs(messages: unknown[]): { query: string; rawScope: string; timeout?: unknown }[] {
  const out: { query: string; rawScope: string; timeout?: unknown }[] = [];
  for (const message of messages) {
    if (!message || typeof message !== 'object') continue;
    const m = message as {
      method?: unknown;
      params?: { name?: unknown; arguments?: { query?: unknown; scope?: unknown; timeout?: unknown; mode?: unknown } };
    };
    if (m.method !== 'tools/call' || m.params?.name !== 'ki_search') continue;
    const args = m.params.arguments;
    const query = typeof args?.query === 'string' ? args.query : '';
    if (query.length === 0) continue;
    // fulltext 分支明确要求不向量化查询；预计算层必须与工具层保持同一语义，
    // 否则即使 executeSearch 走 FTS-only，HTTP 入口仍会提前调用 embedding。
    if (args?.mode === 'fulltext') continue;
    out.push({
      query,
      rawScope: typeof args?.scope === 'string' ? args.scope.trim() : '',
      ...(args?.timeout !== undefined ? { timeout: args.timeout } : {}),
    });
  }
  return out;
}

/**
 * O3：在 coordinator.submit **之前**为 ki_search 预计算查询向量（无锁阶段）。
 *
 * 目的（2026-09-14 实测）：embedding 网络调用原本位于 scope 占用窗口内，同 scope 串行时
 * 各请求的网络等待互相叠加——一个慢 embed（外部并发抖动实测 2–6.5s）会拖住整批请求。
 * 移到占用窗口之外后，慢 embed 只影响自己；检索仍按 scope 串行（保持既有并发语义）。
 *
 * 失败安全：
 *   - 预计算失败只记录 `{ kind: 'failed' }`（工具侧据此直接降级 FTS，不再重复等待同一 timeout）；
 *   - 无 Collection 的 scope 跳过（vectorSearch 会提前返回空，预计算纯属浪费外部调用）；
 *   - 整体失败不影响请求本身——工具侧命中不到预计算即回退自身 embed。
 */
export async function precomputeSearchQueryVectors(
  messages: unknown[],
  cfg: KiConfig,
): Promise<Map<string, PrecomputedQueryVector>> {
  // 预计算是纯优化：任何异常（scope 解析 / 文件系统 / 配置读取）都不得影响请求本身
  const result = new Map<string, PrecomputedQueryVector>();
  try {
    const queries = new Map<string, { query: string; timeoutMs: number }>();
    for (const { query, rawScope, timeout } of extractSearchQueryArgs(messages)) {
      let timeoutMs: number;
      try {
        timeoutMs = timeout === undefined
          ? (cfg.embedding.queryTimeoutMs ?? DEFAULT_QUERY_EMBED_TIMEOUT_MS)
          : timeoutSecondsToMs(timeout);
      } catch {
        // 工具 schema 会向调用方报告非法 timeout；预计算不能改变该错误语义。
        continue;
      }
      // scope 存在性检查与 vectorSearch 的过滤同源：全部缺失时跳过（避免为无效 scope 付费）
      let scopes: string[];
      try {
        scopes = (rawScope.length > 0 ? rawScope.split(',') : ['']).map((s) => resolveScope(cfg, s.trim()));
      } catch {
        continue; // scope 非法由工具侧 fail-loud，预计算跳过
      }
      if (findMissingScopeCollections(scopes).length === scopes.length) continue;
      queries.set(queryVectorCacheKey(query, timeoutMs), { query, timeoutMs });
    }
    if (queries.size === 0) return result;
    const list = [...queries.values()];
    const outcomes = await mapWithConcurrency<{ query: string; timeoutMs: number }, PrecomputedQueryVector | undefined>(
      list,
      QUERY_PRECOMPUTE_CONCURRENCY,
      async ({ query, timeoutMs }) => {
        try {
          const vector = await embedQueryOnce(query, undefined, {
            timeoutMs,
            retries: 0,
          });
          return { kind: 'vector', vector };
        } catch (err) {
          // 不可降级错误（4xx / 配置类）不写入标记：留给工具侧自行 embed 并 fail-loud，
          // 与 CLI 路径（无预计算）保持同一语义——配置问题不得被静默降级掩盖。
          if (!isQueryEmbedDegradable(err)) return undefined;
          return {
            kind: 'failed',
            reason: `向量检索降级为关键词检索（查询 embedding 失败：${(err as Error).message}）`,
          };
        }
      },
    );
    list.forEach(({ query, timeoutMs }, i) => {
      const outcome = outcomes[i];
      if (outcome !== undefined) result.set(queryVectorCacheKey(query, timeoutMs), outcome);
    });
  } catch {
    /* 预计算失败静默：工具侧回退自身 embed */
  }
  return result;
}

/** 将 listen 错误翻译为面向用户的可诊断信息（NEG-04） */
export function describeListenError(
  err: NodeJS.ErrnoException,
  host: string,
  port: number,
): string {
  switch (err.code) {
    case 'EADDRINUSE':
      return (
        `端口 ${host}:${port} 已被占用，但探活未发现健康的 kisearch 实例。` +
        `可能是非 ki 进程占用或存在残留实例。请更换端口（--port）或排查该端口的占用进程后重试。`
      );
    case 'EACCES':
      return `无权限绑定 ${host}:${port}：端口 <1024 通常需要提升权限，请改用 1024 以上的高位端口（--port）。`;
    case 'EADDRNOTAVAIL':
      return `无法绑定地址 ${host}：本机不存在该地址。本机访问用 127.0.0.1，对外监听用 0.0.0.0。`;
    case 'ENOTFOUND':
      return `无法解析主机 ${host}：请检查 --host 是否为合法 IP 或可解析的主机名。`;
    default:
      return `启动 HTTP 服务失败（${err.code ?? 'UNKNOWN'}）：${err.message}`;
  }
}

/** 输出 ki mcp 运行状态的实现已移到 `mcp-http-client.ts`（status 不需要服务端 HTTP 栈）。 */


/**
 * 启动 HTTP 版 ki mcp（幂等单例）。
 * 若目标 host:port 已有健康的 kisearch 实例，则复用并 process.exit(0)。
 */
export async function startHttpMcpServer(opts: HttpServerOptions): Promise<void> {
  const { host, port, buildServer, allowedHosts, onShutdown, localAdmin = true } = opts;
  const authEnabled = !isLoopbackHost(host);
  const token = opts.token;
  const uploadApi = opts.uploadApi !== false;
  const downloadApi = opts.downloadApi !== false;
  const uploadMaxBytes = opts.uploadMaxBytes ?? DEFAULT_UPLOAD_MAX_BYTES;
  /**
   * 启动 host 的三义分流（REQ-20261214-001）：绑定 / 对外身份 / 自连。
   *
   * `invalid` 在这里**不 fail-loud**：CLI 路径已由 `parseMcpArgs` 拦住，走到这里还非法的
   * 只可能是库调用方，降级成「按原文绑定 + 不校验 + 不给链接」比直接抛错更不容易把
   * 一个已经能跑的服务变没。但必须告警，否则「域名写成了 http://...」会静默失效。
   */
  const identity = resolveHostIdentity(host, port);
  if (identity.kind === 'invalid') {
    process.stderr.write(`警告：${describeInvalidHost(host)}（本次按原值绑定，不做 Host 校验，也不生成文档链接）\n`);
  }
  // 固定本实例的 lock 路径；即使运行期间配置文件发生身份漂移，退出时也必须
  // 清理启动时的 lock，而不能按新配置计算出另一条路径。
  const lockPath = getHttpLockPath(loadConfig());

  // ─── 幂等单例：先探活，命中健康实例则复用退出 ───
  // 探活目标用 connectHost 而不是 host：域名在本机可能解析不到，用域名探会误判「没在跑」
  // ⇒ 放行到 listen 后撞 EADDRINUSE，把「已经有实例」报成「端口被占」。
  if (await probeHealthz(identity.connectHost, port)) {
    process.stderr.write(
      `已有健康的 kisearch 实例在 ${identity.connectHost}:${port}，复用该实例，本次不再启动。\n`,
    );
    // 开关类参数在复用路径下不会生效：本进程直接退出，运行中的实例仍按它启动时的值工作。
    // （CLI 正常路径已由 `mcp-server` 的启动守卫先拦下并提示；此处是库调用方的兜底。）
    const reuseHint = describeUploadApiReuseMismatch(readLockUploadApi(lockPath), uploadApi);
    if (reuseHint) process.stderr.write(reuseHint);
    const identityHint = describeIdentityReuseMismatch(readLockIdentity(lockPath), identity);
    if (identityHint) process.stderr.write(identityHint);
    onShutdown?.();
    process.exit(0);
  }

  // --web：静态目录默认 web/dist（相对于包根目录）；目录不存在时提示但不阻塞 MCP 启动
  let webDir: string | null = null;
  /**
   * 前端产物是否真的可用。
   *
   * ⚠️ 不能拿 `!!webDir` 当判据：下面在产物缺失时**仍会给 webDir 赋值**（只为打印告警），
   * 据它判断会让工具层以为「有前端页面」，进而生成必然 404 的文档链接（REQ-20261123-003 S-01 D-03）。
   */
  let webIndexReady = false;
  if (opts.web) {
    webDir = path.join(getPackageRoot(), 'web', 'dist');
    webIndexReady = fs.existsSync(path.join(webDir, 'index.html'));
    if (!webIndexReady) {
      process.stderr.write(
        `警告：--web 已指定，但未找到前端构建产物（${path.join(webDir, 'index.html')}）。` +
          `请先在 web/ 目录执行 npm install && npm run build。静态页面将不可访问，MCP 服务正常启动。\n`,
      );
    }
  }

  const { httpServer, closeAllSessions } = createMcpHttpServer({
    authEnabled,
    token,
    allowedHosts,
    localAdmin,
    uploadApi,
    downloadApi,
    uploadMaxBytes,
    buildServer,
    // /healthz 与 `ki mcp status` 回显的「对外身份」：域名场景显示域名（不是 0.0.0.0），
    // 否则运维看到的绑定地址无法用来拼访问地址。
    advertiseAddr: { host: identity.publicHost ?? identity.bindHost, port },
    hostIdentity: identity,
    hostReject: opts.hostReject === 'drop' ? 'drop' : 'forbid',
    webDir,
  });

  // ─── 监听 + 单例 lock 文件 ───
  await new Promise<void>((resolve, reject) => {
    httpServer.once('error', (err: NodeJS.ErrnoException) => {
      reject(new Error(describeListenError(err, identity.bindHost, port)));
    });
    // 域名不是本机地址，必须绑全接口；IP / 回环照原值（identity.bindHost 已分流）
    httpServer.listen(port, identity.bindHost, () => resolve());
  });

  /*
   * AI 沉淀的「事件关闭自动触发」（REQ-20261208-001 · S-04）。
   *
   * 显式安装而不是模块副作用：卸载/单测替换都需要一个明确入口；且这段代码要能失败降级
   * （沉淀是附加能力，装不上不该让 HTTP 服务起不来）。
   */
  try {
    const [{ installSinkAutoTrigger }, { invalidateConfigFreshness, loadConfig }, { readPromptConfig }, { readLlmReadyFromConfig }] = await Promise.all([
      import('./events/sink-auto.js'),
      import('./config.js'),
      import('./chat/prompt-config.js'),
      import('./chat/llm-client.js'),
    ]);
    // 全局自动开关来自 `prompt-config.sink.autoRun`（缺省开）；失败按默认开处理
    installSinkAutoTrigger({
      enabled: () => {
        try {
          invalidateConfigFreshness();
          return readPromptConfig(loadConfig()).config.sink?.autoRun !== false;
        } catch {
          return true;
        }
      },
      // LLM 未配置时自动沉淀不触发（REQ-20261224-002）：统一读盘辅助函数，与运行时门禁同源
      llmReady: readLlmReadyFromConfig,
    });
  } catch (err) {
    process.stderr.write(`警告：AI 沉淀自动触发未安装（检索与页面不受影响）：${(err as Error).message}\n`);
  }

  /*
   * AI 查找的「新建事件后自动触发」（2026-12-10）。
   * 与沉淀同样显式安装、失败降级；开关读 `prompt-config.find.autoRun`（缺省开）。
   */
  try {
    const [{ installFindAutoTrigger, readFindAutoEnabledFromConfig }, { readLlmReadyFromConfig }] = await Promise.all([
      import('./events/find-auto.js'),
      import('./chat/llm-client.js'),
    ]);
    installFindAutoTrigger({
      enabled: readFindAutoEnabledFromConfig,
      // LLM 未配置时不自动查找并返回 skipped('llm-not-ready')（REQ-20261224-002）
      llmReady: readLlmReadyFromConfig,
    });
  } catch (err) {
    process.stderr.write(`警告：AI 查找自动触发未安装（事件创建与页面不受影响）：${(err as Error).message}\n`);
  }

  /**
   * 运行时快照置位（REQ-20261123-003）：**必须在 listen 成功之后**——绑定失败时本进程并不
   * 对外服务，提前置位会留下误导性的残留快照（同进程重试绑定、单测复用端口都会踩到）。
   *
   * publicUrl 非法时只告警一次并按「未配置」处理：配置写错不该拖垮检索服务
   * （与 `--web` 缺产物同风格）。
   */
  const normalizedPublicUrl = normalizePublicUrl(opts.publicUrl);
  if (opts.publicUrl && !normalizedPublicUrl) {
    process.stderr.write(
      `警告：mcp.http.publicUrl「${String(opts.publicUrl)}」不是合法的 http/https 地址，已忽略；` +
        `MCP 写工具返回的文档链接将${identity.publicBase ? '改按启动 host 推导' : '不再生成'}。\n`,
    );
  }
  // publicBase：启动身份推导出的链接基址（域名 / 具体 IP / 127.0.0.1 才有；通配与 localhost 为 null）
  setWebRuntime({
    webEnabled: webIndexReady,
    publicUrl: normalizedPublicUrl,
    publicBase: identity.publicBase,
  });

  /**
   * 服务重启收尾（2026-11-02）：把上一个进程遗留的 non-terminal 任务改判为 failed 并注明中断原因。
   * 放在 listen 之后——此时单例守卫已过，本进程尚未创建任何任务，台账里的 `queued`/`running`
   * 全部属于已退出进程。不抛错，台账异常不阻断启动。
   */
  resumeGovernanceTasks(loadConfig());

  const interrupted = markInterruptedTasks(loadConfig());
  if (interrupted.length > 0) {
    process.stderr.write(
      `已收尾 ${interrupted.length} 个被上次服务重启打断的任务（标记为失败，可在「后台任务」页查看原因）：` +
        `${interrupted.slice(0, 3).join('、')}${interrupted.length > 3 ? ' 等' : ''}\n`,
    );
  }

  // 锁里存**绑定地址**（供本机探活/桥接直接用）+**对外身份**（供 restart 保住域名）。
  // 为什么不把域名写进 host：`probeHost` 只归一通配/localhost，域名会让整条本机运维链路走 DNS。
  writeLockFile(lockPath, identity.bindHost, port, opts.web === true, uploadApi, identity.publicHost);

  const accessBase = identity.publicHost ?? identity.bindHost;
  process.stderr.write(
    `kisearch MCP HTTP 服务已启动：http://${accessBase}:${port}/mcp` +
      `（鉴权：${authEnabled ? '开启，Bearer Token 或 Web 登录' : '关闭，回环绑定'}）` +
      (webDir ? `；前端页面：http://${accessBase}:${port}/` : '') +
      '\n',
  );
  /*
   * 启动时把三个值一次打全（REQ-20261214-001）：现场 90% 的「域名访问 403 / 链接没出来」
   * 都能靠这三行自证——绑定地址与对外身份不一致时，先怀疑 DNS / 反代有没有保留 Host。
   */
  process.stderr.write(
    `对外身份：${identity.publicHost ?? '未声明（该 host 定不出唯一地址，不生成文档链接）'}` +
      `；绑定地址：${identity.bindHost}:${port}` +
      `；本机自连：${identity.connectHost}:${port}\n`,
  );
  if (identity.enforceHostname) {
    const extra = (allowedHosts ?? []).filter(Boolean);
    const rejectMode = opts.hostReject === 'drop' ? 'drop' : 'forbid';
    process.stderr.write(
      `Host 校验已开启：仅接受 ${identity.enforceHostname}（回环来源始终放行）` +
        (extra.length > 0 ? `，额外允许：${extra.join(', ')}` : '') +
        (rejectMode === 'drop'
          ? '；其他 Host 直接断连（对外无响应）\n'
          : '；其他 Host 返回 403 Forbidden（不解释原因，细节见本日志）\n'),
    );
  }
  // 上限必须打在启动日志里：反向代理（client_max_body_size 默认 1MB）会在应用层看不到请求，
  // 现场排查第一句永远是「服务端到底放多大」。
  process.stderr.write(
    uploadApi
      ? `第三方上传 API：开启（/open/v1，单次请求体上限 ${formatBytes(uploadMaxBytes)}）\n`
      : '第三方上传 API：已关闭（--no-upload-api，/open/v1/import/* 返回 404；/api/* 与 MCP 工具不受影响）\n',
  );
  if (!localAdmin) {
    process.stderr.write(
      '本机免登录已关闭（--no-local-admin / mcp.http.localAdmin=false）：本机访问也需要登录。\n',
    );
  }
  // 域名身份下不向 SDK 传 allowedHosts（判据不同，见 transportAllowedHosts），
  // 其「额外允许」已在上面那行 Host 校验日志里回显，这里不重复打印。
  if (allowedHosts && allowedHosts.length > 0 && !identity.enforceHostname) {
    process.stderr.write(
      `DNS rebinding 保护已开启，仅允许 Host 头：${allowedHosts.join(', ')}` +
        `（若客户端连接报 403，请核对该白名单）\n`,
    );
  }

  // ─── 优雅退出 ───
  let shuttingDown = false;
  const shutdown = async (code = 0): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    // 兜底：即使有清理/连接挂起，也在超时后强制退出，避免残留进程仍持锁
    const forceExit = setTimeout(() => process.exit(code), SHUTDOWN_TIMEOUT_MS);
    forceExit.unref();
    try {
      onShutdown?.();
    } catch {
      /* 忽略 */
    }
    // 关闭所有会话（含空闲清扫定时器）
    await closeAllSessions();
    // 强制断开残留的 keep-alive / SSE 长连接，确保 http server 能及时关闭（Node >= 18.2）
    httpServer.closeAllConnections?.();
    // 释放向量库锁
    try {
      const { closeEngine } = await import('./vector-client.js');
      await closeEngine();
    } catch {
      /* 忽略 */
    }
    // 关闭 http 服务
    await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    removeLockFile(lockPath);
    clearTimeout(forceExit);
    process.exit(code);
  };
  process.on('SIGINT', () => void shutdown(0));
  process.on('SIGTERM', () => void shutdown(0));
}

/** 读 lock 里的 host/port/对外身份（写入口见 `writeLockFile`） */
function writeLockFile(
  lockPath: string,
  host: string,
  port: number,
  web: boolean,
  uploadApi: boolean,
  publicHost?: string | null,
): void {
  try {
    fs.mkdirSync(path.dirname(lockPath), { recursive: true });
    fs.writeFileSync(
      lockPath,
      JSON.stringify(
        {
          pid: process.pid,
          host,
          port,
          startedAt: new Date().toISOString(),
          web,
          // 开关状态必须落 lock：否则 `ki mcp restart` 无从知道上次是否关闭，
          // 只能回到默认开启 —— 那正是「关掉后重启又开了」的安全回退。
          uploadApi,
          // 对外身份（REQ-20261214-001）：`host` 存的是**绑定地址**（域名场景是 0.0.0.0），
          // 重启要沿用域名就必须单独记它。可选字段：旧版本 lock 没有它，读取侧回落按 host 推导。
          ...(publicHost ? { publicHost } : {}),
          identityFingerprint: path.basename(lockPath).slice('mcp-http-'.length, -'.lock'.length),
        },
        null,
        2,
      ),
    );
  } catch {
    /* lock 文件仅供排查，写失败不阻塞启动 */
  }
}

/** 读取 lock 里记录的上传 API 开关（无 lock / 旧版 lock 无该字段 / 解析失败 → undefined） */
function readLockUploadApi(lockPath: string): boolean | undefined {
  try {
    const raw = JSON.parse(fs.readFileSync(lockPath, 'utf-8')) as { uploadApi?: unknown };
    return typeof raw.uploadApi === 'boolean' ? raw.uploadApi : undefined;
  } catch {
    return undefined;
  }
}

/** 读取 lock 里记录的对外身份线索（无 lock / 旧版 lock / 解析失败 → null） */
function readLockIdentity(lockPath: string): { host?: string; publicHost?: string } | null {
  try {
    const raw = JSON.parse(fs.readFileSync(lockPath, 'utf-8')) as { host?: unknown; publicHost?: unknown };
    const host = typeof raw.host === 'string' && raw.host ? raw.host : undefined;
    const publicHost = typeof raw.publicHost === 'string' && raw.publicHost ? raw.publicHost : undefined;
    return host || publicHost ? { host, publicHost } : null;
  } catch {
    return null;
  }
}

/**
 * 复用路径下的「对外身份不一致」提示。
 *
 * 为什么要提示：`ki mcp --http --host www.example.com` 命中已运行实例时本进程直接退出，
 * 运行中那个实例仍按**它启动时**的身份工作。不提示的话用户会以为域名已生效，实际访问
 * 还是 403 / 链接还是旧地址 —— 属「看起来成功、其实没变」的假成功（与 uploadApi 同一体例）。
 */
function describeIdentityReuseMismatch(
  lock: { host?: string; publicHost?: string } | null,
  identity: HostIdentity,
): string | null {
  if (!lock) return null;
  const running = lock.publicHost ?? lock.host;
  const wanted = identity.publicHost ?? identity.bindHost;
  if (!running || running === wanted) return null;
  return (
    `提示：复用的实例对外身份是 ${running}，本次指定的 ${wanted} 不生效；` +
    `如需切换请执行 ki mcp restart（或先 ki mcp stop）。\n`
  );
}

/** 字节数转人类可读（只用于日志/回显，不参与任何判定） */
function formatBytes(bytes: number): string {
  const mib = bytes / (1024 * 1024);
  return Number.isInteger(mib) ? `${mib}MB（${bytes} 字节）` : `${bytes} 字节`;
}

function removeLockFile(lockPath: string): void {
  try {
    fs.rmSync(lockPath, { force: true });
  } catch {
    /* 忽略 */
  }
}

/**
 * 包根目录：从 __dirname 向上探测含 web/ 的目录（jiti 运行时 __dirname 指向 src/lib，
 * 编译后指向 dist/lib，探测法兼容两种场景）。支持 KI_WEB_DIR 环境变量显式覆盖。
 */
function getPackageRoot(): string {
  const explicit = process.env.KI_WEB_DIR;
  if (explicit) return path.resolve(explicit);
  let dir = __dirname;
  for (let i = 0; i < 6; i++) {
    if (fs.existsSync(path.join(dir, 'web'))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  // 兜底：cwd（通常是项目根，如 jiti src/mcp-server.ts）
  return process.cwd();
}

/**
 * 启动时恢复治理任务（REQ-20261113-004 · S-03 §3.6 ④ / S-04 §3.5）。
 *
 * 修的是"半态无人收尾"：索引 pending 只在内存里消费的话，daemon 重启就把任务丢了，
 * 文档会永久停在「档位已变、索引没跟上」，而任何断言都看不出来。
 *
 * fire-and-forget：不阻塞启动。pending 为空时直接跳过，避免每次启动都拉一次 embed。
 */
function resumeGovernanceTasks(config: ReturnType<typeof loadConfig>): void {
  for (const scope of Object.keys(config.scopes ?? {})) {
    try {
      const purged = purgeExpired({ scope });
      if (purged.purged.length > 0 || purged.notified.length > 0) {
        console.log(`[governance] ${scope} 回收站清理：删除 ${purged.purged.length} 篇 / 待提醒 ${purged.notified.length} 篇`);
      }
    } catch (err) {
      console.warn(`[governance] 回收站清理失败（${scope}）：${(err as Error).message}`);
    }

    if (pendingCount(scope) === 0) continue;
    void resumePendingOnStartup(scope)
      .then((result) => {
        if (result.failed.length > 0) {
          console.warn(`[governance] ${scope} 有 ${result.failed.length} 条索引补齐失败，将在下次写入时重试`);
        }
        if (result.blocked.length > 0) {
          console.warn(`[governance] ${scope} 有 ${result.blocked.length} 条索引多次失败已标记 blocked，需人工重试`);
        }
      })
      .catch((err) => console.warn(`[governance] 索引补齐异常（${scope}）：${(err as Error).message}`));
  }
}
