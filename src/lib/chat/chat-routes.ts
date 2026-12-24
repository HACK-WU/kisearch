/**
 * chat 模块 HTTP 路由（API-01 ~ API-14，图片 API-09/10 后置 V2）
 *
 * ═══ 设计意图：单一入口，挂载点极薄 ═══
 * `mcp-http-api.ts` 的 if 链只需加**一行**：
 * ```ts
 * if (await handleChatRoutes(req, res, url, ctx)) return;
 * ```
 * 理由：该文件已 1065 行，逐条加分支会持续放大（且它归 SR-01 独占，见 ownership）。
 *
 * ═══ 通用语义契约（所有接口适用）═══
 * · 响应外壳：`{ok:true,...}` / `{ok:false,error,code,details?}`（**不引入** `{code,data,message}`）
 * · 字段命名：`camelCase`
 * · 鉴权：Bearer Token → scope 集合；**按 id 操作时越权返回 403 而非 404**（防状态码探测）
 * · 越权白名单：仅**带 `scope` 参数的 GET**（API-02、API-04、API-14）需登记
 *   （`src/lib/mcp-http-api.ts` 的只读接口列表）
 * · 排队：**CRUD 与生成请求均不入队**；只有生成期间的**检索工具调用**入队
 *   （口径见 `api/INDEX.md` §1 修订表 / S07 §3.6）
 * · 幂等：见各接口（读类幂等；API-03/08/11/12 非幂等；API-05/06/13/14 幂等）
 * · 空值：会话不存在 → 404 `CONVERSATION_NOT_FOUND`（授权范围内查不到）
 * · 错误：落盘失败 → 500 `CHAT_WRITE_FAILED`（**不返回部分成功**）
 * · 超时：生成类接口受 `CHAT_BUDGET` 约束（整体 300s / 首块 30s）
 *
 * ═══ ★ 越权校验的就地实现（偏离 design 文本的说明）═══
 * `api/INDEX.md` §1 / `cross-cutting.md` §2.2 要求把 API-02/04/14 登记到
 * `mcp-http-api.ts:312` 的白名单。**本实现未登记**，理由：
 *   · `mcp-http-api.ts` 同时被 `ownership.md` 列为 `interface`、被 `premerge-check.sh`
 *     门② 冻结为"零 diff" → 改它会被预检拒收（两条要求互斥，属包内冲突）
 *   · `handleChatRoutes` 已收到 `ctx.authScopes`，**在模块内即可完成等价甚至更严的校验**
 *   · 覆盖面更广：不仅 API-02/04/14，**所有** /api/chat/* 路由都过 `requireScope`，
 *     而白名单只覆盖带 scope 参数的 GET
 * 语义等价性：拒绝时同样 `403 {ok:false,error:'Forbidden: 无权访问该 scope'}` + 服务端记日志
 * （复用 `mcp-http-api.ts::rejectScopeViolation` 的文案与脱敏口径）。
 *
 * @see api/INDEX.md · api/retrieval.md · api/config.md
 */

import fs from 'node:fs';
import path from 'node:path';
import type { IncomingMessage, ServerResponse } from 'node:http';
import YAML from 'yaml';
import {
  CHAT_BUDGET,
  CHAT_ERROR_CODES,
  CHAT_PROGRESS_QUERY_MAX,
  CHAT_REF_MAX_COUNT,
  CHAT_REF_TEXT_MAX,
  CHAT_REF_TOTAL_MAX,
  CHAT_SKILLS_MAX,
  type ChatEvent,
  type ChatImageRef,
  type ChatMessage,
  type ChatEventRef,
  type ChatProgressStep,
  type ChatRef,
  type ContextCharsParts,
  type ConversationFile,
  type SourceRef,
} from './chat-contract.js';
import {
  ChatDisabledError,
  resolveLlmStatus,
  toChatConfigOk,
  type LlmStatus,
} from './llm-client.js';
import { loadConfig, atomicWriteConfig, resetConfigCache, type KiConfig } from '../config.js';
import { configLockKey, withConfigLock } from '../config-lock.js';
import type { Capability } from '../auth/capabilities.js';
import type { Role } from '../user-store.js';
import { validateScope, ScopeError, listAllScopes } from '../scope.js';
import {
  ConversationNotFoundError,
  ChatWriteFailedError,
  MessageInvalidError,
  TITLE_MAX_LEN,
  SYSTEM_PROMPT_MAX_LEN,
  appendMessage,
  applyInjectionState,
  archiveConversation,
  chatRootDir,
  compactConversation,
  createConversation,
  deleteAllConversations,
  deleteConversation,
  listConversations,
  patchConversation,
  readConversation,
  replaceLastAssistant,
  truncateAfterAndEdit,
  undoCompaction,
  // 会话图片（REQ-20261123-006）：字节落 assets，会话 JSON 只存元数据
  ConversationImageInvalidError,
  saveConversationImage,
  readConversationImage,
  statConversationImage,
  deleteConversationImage,
} from './chat-store.js';
import { projectNextContextChars, runToolLoop } from './retrieval/tool-loop.js';
import { EventRefInvalidError, parseEventRefs, resolveEventRefs } from './event-refs.js';
import { summarizeForCompaction } from './compaction.js';
import { resolveAiResources } from '../ai-resources.js';
import { canUseTool } from '../auth/tool-permissions.js';
import { chatLog, CHAT_LOG_EVENTS } from './chat-log.js';
import {
  ANALYSIS_TOOL_GROUPS,
  CAPABILITY_PROMPT_MAX_CHARS,
  CONTEXT_CHARS_MAX,
  SHARED_MODELS_MAX,
  FIND_DEFAULT_TOOL_CALLS,
  FIND_MAX_TOOL_CALLS,
  FIND_DEFAULT_TIMEOUT_MS,
  FIND_MAX_TIMEOUT_MS,
  FIND_MIN_TIMEOUT_MS,
  FIND_MIN_TOOL_CALLS,
  FIND_SKILL_REQUIRED_TOOLS,
  FIND_TOOL_GROUPS,
  MAX_SKILLS,
  MCP_TOOL_GROUPS,
  PROMPT_MAX_CHARS,
  SCOPE_LINKS_DESC_MAX_CHARS,
  SCOPE_LINKS_LIMIT,
  PromptConfigError,
  SKILL_DESC_MAX_CHARS,
  SKILL_DESC_SUGGESTED_CHARS,
  SKILL_MAX_CHARS,
  SKILL_NAME_MAX_CHARS,
  buildInjectionSnapshot,
  defaultPromptConfig,
  findEnabledSkill,
  readPromptConfig,
  savePromptConfig,
  resolveEffectiveLlm,
  resolveSharedResources,
  resolveSharedTargetDirs,
  type PromptConfig,
} from './prompt-config.js';
import { listRegisteredDataSourceRecords } from '../datasource.js';
import { readViews, expandViewScopes } from '../scope-view.js';
import {
  AI_SOFT_CAP,
  GLOBAL_RULE_SCOPE,
  MAX_PACKAGE_BYTES,
  MAX_SCOPE_HUMAN_CHARS,
  RulesError,
  applyImport,
  buildExportPackage,
  buildRulesBlock,
  createHumanRule,
  deleteRule,
  loadRulesForScopes,
  planImport,
  promoteAiRule,
  readRules,
  resetBuiltinRule,
  setBuiltinRuleEnabled,
  updateHumanRule,
  type ImportMode,
  type RuleRecord,
  type RulesFile,
} from '../rules/index.js';
import { resolveCodeRoots } from '../code-roots.js';
// agent 问答只读视图（REQ-20261116-003）：列表 / 详情，独立于主会话列表
import { AgentAskError, getAgentAsk, listAgentAskGroups } from './agent-asks.js';

/** 路由上下文（由 `mcp-http-api.ts` 注入，避免本模块反向依赖它） */
export interface ChatRouteContext {
  /** 已鉴权的 scope 集合；null = 鉴权未启用 */
  authScopes: string[] | null;
  /** 当前 principal 的能力集合；缺省 = 不按能力过滤（兼容旧调用方/测试） */
  capabilities?: ReadonlySet<Capability>;
  /** 当前 session 用户 id；local-admin/token 缺省 */
  userId?: string;
  /** 当前角色；缺省 = 不按 owner 过滤（兼容旧调用方/测试） */
  role?: Role;
  /** 当前请求配置快照（沿用 `runWithConfigSnapshot` 语义） */
  configSnapshot: unknown;
  /** 配置文件路径（供 fail-loud 文案引用）；未传时由实现自行解析 */
  configPath?: string;
}

/** 鉴权通配 scope（与 `mcp-token.ts::ALL_SCOPES` 同值；此处不 import 以免耦合） */
const ALL_SCOPES = 'all';

/** 单条消息最大长度（api/INDEX.md §3.3） */
const MESSAGE_MAX_LEN = 20000;

/** 会话消息数告警阈值（S02 §5：超过则 done 带 warning） */
const CONVERSATION_TOO_LONG = 500;

/**
 * 对话配置（提示词 / Skill / 工具开关）校验失败码。
 * ★ **本地常量**：`chat-contract.ts` 骨架期冻结（护栏 #1），本批一字不改它 ——
 *   登记为「待并入契约」，批次 2 走 design-craft 时统一并入 `CHAT_ERROR_CODES`。
 */
const PROMPT_CONFIG_INVALID = 'PROMPT_CONFIG_INVALID';

// ─────────────────────────────────────────────────────────────
// 错误载体
// ─────────────────────────────────────────────────────────────

/** 路由内统一错误（映射为 HTTP 状态 + `{ok:false,error,code,details?}`） */
class ChatApiError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
    public readonly details?: Array<{ field: string; message: string }>,
  ) {
    super(message);
    this.name = 'ChatApiError';
  }
}

// ─────────────────────────────────────────────────────────────
// 响应工具（与 mcp-http-api.ts::sendJson 同形状）
// ─────────────────────────────────────────────────────────────

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(payload));
}

function sendOk(res: ServerResponse, status: number, payload: Record<string, unknown>): void {
  sendJson(res, status, { ok: true, ...payload });
}

function sendErr(
  res: ServerResponse,
  status: number,
  code: string,
  error: string,
  details?: Array<{ field: string; message: string }>,
): void {
  sendJson(res, status, { ok: false, error, code, ...(details ? { details } : {}) });
}

/**
 * 读 JSON 请求体。
 *
 * `maxBytes` 是**可选的硬上限**（REQ-20261123-006）：图片上传走 base64 内联，
 * 一张 4MB 图 ≈ 5.3MB 请求体，而此前本函数**无任何字节上限** —— 一个超大请求
 * 可以把进程内存吃满。缺省不设限，保持既有调用方行为不变。
 */
function readJsonBody(req: IncomingMessage, maxBytes?: number): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let aborted = false;
    req.on('data', (c: Buffer) => {
      if (aborted) return;
      total += c.length;
      if (maxBytes !== undefined && total > maxBytes) {
        aborted = true;
        // 拒绝后继续排空在途数据（不排空会让连接挂住、客户端看到超时而非 413）
        req.resume();
        reject(new ChatApiError(413, 'API_ERROR', `请求体超过上限（${Math.round(maxBytes / 1024)}KB）`));
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      if (aborted) return;
      const raw = Buffer.concat(chunks).toString('utf-8').trim();
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new ChatApiError(400, 'API_ERROR', '请求体不是合法 JSON'));
      }
    });
    req.on('error', reject);
  });
}

// ─────────────────────────────────────────────────────────────
// 鉴权与 scope 校验（★ P1/P2/P3/P7 的实现处）
// ─────────────────────────────────────────────────────────────

import { isScopeAccessAllowed } from '../scope-access.js';
import { resolveFindTargets, type SkippedTargetReason } from '../events/find-targets.js';

/**
 * scope 是否可访问（'all' 通配；authScopes=null = 鉴权未启用，全放行）。
 *
 * ★ 必须走 `scope-access.ts::isScopeAccessAllowed`，不能只比对名字：
 *   后者会让「只授权视图名、未授权某些成员」的 Token 通过校验，进而读到/写到
 *   未授权的成员库 —— 视图就成了绕过成员授权的通道。
 *   本仓 MCP `tools/call`（`mcp-http.ts:245`）、Web REST（`mcp-http-api.ts:567`）、
 *   治理页（`governance-scope.ts:102`）、AI 查找（`find-targets.ts:153`）都已是
 *   这一份实现，本函数此前是**唯一的例外**（2026-12-01 review Q5 修复）。
 */
function scopeAllowed(authScopes: string[] | null, scope: string): boolean {
  if (authScopes === null) return true;
  return isScopeAccessAllowed(authScopes, scope);
}

/**
 * scope 越权拒绝（与 `mcp-http-api.ts::rejectScopeViolation` 同语义：
 * 服务端记日志（含具体 scope 便于排查）、响应体脱敏（不下发 scope 名，防枚举探测））。
 */
function rejectScopeViolation(res: ServerResponse, scope: string, via: string): void {
  // 服务端记日志含具体 scope（便于排查）；响应体脱敏（不下发 scope 名，防枚举探测）
  chatLog(CHAT_LOG_EVENTS.SCOPE_FORBIDDEN, {
    code: 'SCOPE_FORBIDDEN',
    detail: `请求 scope "${scope}" 不在该 Token 授权范围内（/api/chat${via}）`,
  });
  sendErr(res, 403, 'SCOPE_FORBIDDEN', 'Forbidden: 无权访问该 scope');
}

/** 校验 scope 合法性 + 授权（P1/P3：带 scope 参数的接口） */
function requireScope(ctx: ChatRouteContext, scope: string, via: string, res: ServerResponse): boolean {
  try {
    validateScope(scope);
  } catch (err) {
    if (err instanceof ScopeError) {
      sendErr(res, 400, 'SCOPE_INVALID', err.message);
      return false;
    }
    throw err;
  }
  if (!scopeAllowed(ctx.authScopes, scope)) {
    rejectScopeViolation(res, scope, via);
    return false;
  }
  return true;
}

/**
 * 全局配置（包括内容外发确认）只能由本地或全局授权身份写入。
 *
 * ★ 2026-11-15（AI 设置入口）：在 scope 判定**之外**补一层能力判定。
 *   此前只看「是否持有全 scope」—— 只读角色（viewer）若拿到 all-scope 的 token，
 *   仍能改全局 AI 提示词。`capabilities` 缺省 = 不过滤（本地管理员 / 旧调用方 / 测试），
 *   与 ctx 里其余能力判定的口径一致。
 */
function requireGlobalConfigWrite(res: ServerResponse, ctx: ChatRouteContext): boolean {
  if (ctx.capabilities && !ctx.capabilities.has('knowledge.write')) {
    sendErr(res, 403, 'FORBIDDEN', 'Forbidden: 当前角色无写权限（knowledge.write），不能修改全局 AI 配置');
    return false;
  }
  if (ctx.authScopes === null || ctx.authScopes.includes(ALL_SCOPES)) return true;
  sendErr(res, 403, 'SCOPE_FORBIDDEN', 'Forbidden: 无权修改全局对话配置');
  return false;
}

/**
 * ★ P2：按 `:id` 定位会话 —— **只在授权 scope 内遍历**，越权一律 403（不 404）。
 *
 * 返回 `null` 表示已响应错误（调用方直接 return）。
 */
async function resolveConversationInScopes(
  ctx: ChatRouteContext,
  id: string,
  via: string,
  res: ServerResponse,
): Promise<{ scope: string; conv: ConversationFile } | null> {
  // 格式非法 → 统一按"不存在"处理（不泄露内部命名规则，也防路径穿越）
  if (!/^c-[A-Za-z0-9-]+$/.test(id)) {
    sendErr(res, 404, CHAT_ERROR_CODES.CONVERSATION_NOT_FOUND, '会话不存在');
    return null;
  }

  // 路径基准**单一来源**：优先用请求级配置快照的 chatDir（与 runWithConfigSnapshot 语义一致），
  // 快照缺失时回退到 chatRootDir()（同样来自 loadConfig，不硬编码 ~/.ki）。
  const cfg = ctx.configSnapshot as KiConfig | undefined;
  const root = cfg?.chatDir ?? chatRootDir();

  // ★ 遍历范围必须是**磁盘上的全部 scope**，而不是 `authScopes`。
  //
  // 为什么：P2 要求"他 scope 存在的会话 → 403 而非 404"。
  // 若只在授权 scope 内遍历，越权者得到的是 404（"查不到"），与"真的不存在"无法区分 ——
  // 攻击者据此可枚举其他 scope 下是否存在某会话 id（cross-cutting §2.2 明确警示）。
  //
  // 正确语义：
  //   · 任何 scope 下都不存在        → 404（真的不存在）
  //   · 存在于非授权 scope           → 403（存在，但你无权；不泄露具体 scope 名）
  //   · 存在于授权 scope             → 命中返回
  let scopes: string[] = [];
  try {
    scopes = fs.readdirSync(root, { withFileTypes: true })
      .filter((e) => e.isDirectory() && /^[A-Za-z0-9_-]+$/.test(e.name))
      .map((e) => e.name);
  } catch {
    scopes = [];
  }

  const found: Array<{ scope: string; conv: ConversationFile }> = [];
  for (const scope of scopes) {
    try {
      const conv = await readConversation(scope, id);
      if (conv) found.push({ scope, conv });
    } catch {
      // 单目录读取异常（含损坏 JSON）：跳过，不影响其他 scope 的查找
    }
  }

  if (found.length === 0) {
    sendErr(res, 404, CHAT_ERROR_CODES.CONVERSATION_NOT_FOUND, '会话不存在');
    return null;
  }

  // 先做授权判定（在任何"存在性"信息对外暴露之前）
  const authorized = found.filter((f) => scopeAllowed(ctx.authScopes, f.scope));
  if (authorized.length === 0) {
    // 存在于非授权 scope → 越权（403），且**不告知它属于哪个 scope**（脱敏防探测）
    rejectScopeViolation(res, found[0]!.scope, via);
    return null;
  }

  if (authorized.length > 1) {
    // 数据异常：同 id 出现在多个**已授权** scope → fail-loud（不静默取其一，api/conversations.md）
    chatLog(CHAT_LOG_EVENTS.CONV_ID_CONFLICT, {
      convId: id,
      code: 'API_ERROR',
      detail: `会话 id 冲突：存在于多个授权 scope（${authorized.map((f) => f.scope).join(', ')}）`,
    });
    sendErr(res, 500, 'API_ERROR', `会话 id 冲突：${id} 存在于多个 scope`);
    return null;
  }

  const hit = authorized[0]!;
  if (ctx.role !== undefined && ctx.role !== 'admin') {
    const owner = typeof hit.conv.ownerUserId === 'string' ? hit.conv.ownerUserId : null;
    if (!ctx.userId || owner !== ctx.userId) {
      sendErr(res, 403, 'SCOPE_FORBIDDEN', 'Forbidden: 无权访问该会话');
      return null;
    }
  }
  return hit;
}

// ─────────────────────────────────────────────────────────────
// 生效中的生成（P5：同会话互斥）
// ─────────────────────────────────────────────────────────────

/** 正在生成中的会话 id 集合（进程内；daemon 单写者场景足够） */
const generating = new Set<string>();

// ─────────────────────────────────────────────────────────────
// 路由总入口
// ─────────────────────────────────────────────────────────────

/**
 * chat 路由总入口。
 *
 * · 返回 `true` = 已处理（调用方应 `return`，不再走后续 if 链）
 * · 返回 `false` = 路径不在 `/api/chat/*` 范围
 * · **不抛错**：所有异常须在内部映射为 `{ok:false,code}` + 合适 HTTP 码
 */
export async function handleChatRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  ctx: ChatRouteContext,
): Promise<boolean> {
  const p = url.pathname.replace(/^\/api/, '').replace(/\/+$/, '') || '/';
  if (p !== '/chat' && !p.startsWith('/chat/')) return false;

  // 路径分派（相对 /api/chat）
  const sub = p.slice('/chat'.length).replace(/^\/+/, '');   // '' | 'config' | 'conversations' | 'conversations/:id/...'
  const method = req.method ?? 'GET';
  const segs = sub.length > 0 ? sub.split('/') : [];

  try {
    // ── API-01 GET /api/chat/config ──
    if (segs.length === 1 && segs[0] === 'config' && method === 'GET') {
      await handleConfigGet(res, ctx);
      return true;
    }
    // ── API-13 POST /api/chat/config/ack ──
    if (segs.length === 2 && segs[0] === 'config' && segs[1] === 'ack' && method === 'POST') {
      if (!requireGlobalConfigWrite(res, ctx)) return true;
      await handleConfigAck(req, res);
      return true;
    }

    // ── 批次 1 新增（编号待并入 api/INDEX.md）GET/PUT /api/chat/prompt-config ──
    if (segs.length === 1 && segs[0] === 'prompt-config') {
      if (method === 'GET') { await handlePromptConfigGet(res, url, ctx); return true; }
      if (method === 'PUT') { await handlePromptConfigPut(req, res, ctx); return true; }
    }

    // ── AI 规则（S-03）：列表 / meta / 孤儿 / CRUD / 转永久 ──
    if (segs[0] === 'rules') {
      if (segs.length === 1 && method === 'GET') { await handleRulesList(res, url, ctx); return true; }
      if (segs.length === 2 && segs[1] === 'export' && method === 'GET') {
        await handleRulesExport(res, url, ctx);
        return true;
      }
      if (segs.length === 2 && segs[1] === 'import' && method === 'POST') {
        await handleRulesImport(req, res, ctx);
        return true;
      }
      if (segs.length === 2 && segs[1] === 'meta' && method === 'GET') { handleRulesMeta(res, ctx); return true; }
      if (segs.length === 2 && segs[1] === 'orphans' && method === 'GET') { handleRulesOrphans(res, ctx); return true; }
      if (segs.length === 1 && method === 'POST') { await handleRulesCreate(req, res, ctx); return true; }
      if (segs.length === 2 && method === 'PUT') { await handleRulesUpdate(req, res, ctx, segs[1]!); return true; }
      if (segs.length === 3 && segs[2] === 'permanent' && method === 'PUT') {
        await handleRulesPermanent(res, ctx, segs[1]!);
        return true;
      }
      // 内置规则：启停开关 / 恢复默认（不可删除，见 deleteRule 的 RULE_BUILTIN_LOCKED）
      if (segs.length === 3 && segs[2] === 'enabled' && method === 'PUT') {
        await handleRulesEnabled(req, res, ctx, segs[1]!);
        return true;
      }
      if (segs.length === 3 && segs[2] === 'reset' && method === 'PUT') {
        await handleRulesReset(res, ctx, segs[1]!);
        return true;
      }
      if (segs.length === 2 && method === 'DELETE') { await handleRulesDelete(res, ctx, segs[1]!); return true; }
    }

    // ── REQ-20261116-003 /api/chat/agent-asks（`ki_ask` 问答只读视图）──
    if (segs.length === 1 && segs[0] === 'agent-asks' && method === 'GET') {
      await handleAgentAskList(res, url, ctx);
      return true;
    }
    if (segs.length === 2 && segs[0] === 'agent-asks' && method === 'GET') {
      await handleAgentAskDetail(res, url, segs[1]!, ctx);
      return true;
    }

    // ── API-02/14 /api/chat/conversations ──
    if (segs.length === 1 && segs[0] === 'conversations') {
      if (method === 'GET') { await handleConversationList(res, url, ctx); return true; }
      if (method === 'POST') { await handleConversationCreate(req, res, ctx); return true; }
      if (method === 'DELETE') { await handleConversationsClear(res, url, ctx); return true; }
    }

    // ── API-04~07 /api/chat/conversations/:id ──
    if (segs.length === 2 && segs[0] === 'conversations') {
      const id = segs[1]!;
      if (method === 'GET') { await handleConversationGet(res, id, ctx); return true; }
      if (method === 'PATCH') { await handleConversationPatch(req, res, id, ctx); return true; }
      if (method === 'DELETE') { await handleConversationDelete(res, id, ctx); return true; }
    }

    // ── API-06 /api/chat/conversations/:id/archive ──
    if (segs.length === 3 && segs[0] === 'conversations' && segs[2] === 'archive' && method === 'POST') {
      await handleConversationArchive(req, res, segs[1]!, ctx);
      return true;
    }

    // ── API-08 /api/chat/conversations/:id/messages ──
    if (segs.length === 3 && segs[0] === 'conversations' && segs[2] === 'messages' && method === 'POST') {
      await handleConversationMessages(req, res, segs[1]!, ctx);
      return true;
    }

    // ── API-11 /api/chat/conversations/:id/regenerate ──
    if (segs.length === 3 && segs[0] === 'conversations' && segs[2] === 'regenerate' && method === 'POST') {
      await handleConversationRegenerate(req, res, segs[1]!, ctx);
      return true;
    }

    // ── API-12 /api/chat/conversations/:id/messages/:msgId ──
    if (segs.length === 4 && segs[0] === 'conversations' && segs[2] === 'messages' && method === 'PATCH') {
      await handleMessageEdit(req, res, segs[1]!, segs[3]!, ctx);
      return true;
    }

    // ── REQ-20261013-001 R8 /api/chat/conversations/:id/compact（压缩 / 撤销）──
    if (segs.length === 3 && segs[0] === 'conversations' && segs[2] === 'compact') {
      if (method === 'POST') { await handleConversationCompact(req, res, segs[1]!, ctx); return true; }
      if (method === 'DELETE') { await handleConversationCompactUndo(res, segs[1]!, ctx); return true; }
    }

    // ── API-09/10 会话图片（REQ-20261123-006；此前是 V1 的硬 404 占位）──
    if (segs.length === 3 && segs[0] === 'conversations' && segs[2] === 'images' && method === 'POST') {
      await handleConversationImageUpload(req, res, segs[1]!, ctx);
      return true;
    }
    if (segs.length === 4 && segs[0] === 'conversations' && segs[2] === 'images') {
      if (method === 'GET') { await handleConversationImageRead(res, segs[1]!, segs[3]!, ctx); return true; }
      if (method === 'DELETE') { await handleConversationImageDelete(res, segs[1]!, segs[3]!, ctx); return true; }
    }
    if (segs.length >= 3 && segs[0] === 'conversations' && segs[2] === 'images') {
      sendErr(res, 405, 'METHOD_NOT_ALLOWED', `图片接口不支持 ${method}`);
      return true;
    }

    // 落在 /api/chat/* 但未匹配 → 404 NOT_FOUND
    sendErr(res, 404, 'NOT_FOUND', `Not Found: /api/chat/${sub}`);
    return true;
  } catch (err) {
    // 统一错误映射（**不抛给外层**，否则会被 mcp-http-api 的 400 兜底吞掉 code）
    mapAndSendError(res, err);
    return true;
  }
}

/** 统一错误映射 */
function mapAndSendError(res: ServerResponse, err: unknown): void {
  if (res.headersSent) {
    // 流已建立：只能以 error 事件下发（调用方已负责）
    return;
  }
  if (err instanceof ChatApiError) {
    sendErr(res, err.status, err.code, err.message, err.details);
    return;
  }
  if (err instanceof ConversationNotFoundError) {
    sendErr(res, 404, CHAT_ERROR_CODES.CONVERSATION_NOT_FOUND, err.message);
    return;
  }
  if (err instanceof MessageInvalidError) {
    sendErr(res, 400, CHAT_ERROR_CODES.MESSAGE_INVALID, err.message);
    return;
  }
  if (err instanceof ChatWriteFailedError) {
    sendErr(res, 500, CHAT_ERROR_CODES.CHAT_WRITE_FAILED, err.message);
    return;
  }
  if (err instanceof ChatDisabledError) {
    sendErr(res, 503, CHAT_ERROR_CODES.CHAT_DISABLED, err.message);
    return;
  }
  if (err instanceof ScopeError) {
    sendErr(res, 400, 'SCOPE_INVALID', err.message);
    return;
  }
  const e = err as Error & { code?: string };
  if (e?.code === 'CORRUPT_JSON') {
    sendErr(res, 500, 'API_ERROR', e.message);
    return;
  }
  sendErr(res, 400, e?.code ?? 'API_ERROR', e?.message ?? String(err));
}

// ─────────────────────────────────────────────────────────────
// 配置（API-01 / API-13 / API-15）
// ─────────────────────────────────────────────────────────────

/** 取当前配置快照（外部注入优先，缺省回退 loadConfig） */
function snapshotConfig(ctx: ChatRouteContext): KiConfig {
  return (ctx.configSnapshot as KiConfig) ?? loadConfig();
}

/**
 * API-01 `GET /api/chat/config`
 *
 * `contextChars` 返回的是**生效值**（2026-12-17 起为四级优先链）：
 *   ① 对话配置层的**顶层覆盖值**（`prompt-config.json` 的 `contextChars`）
 *   ② 界面「已启用」模型条目的覆盖值（`prompt-config.json` 的 `shared.models` + `activeModelId`）
 *   ③ `config.yaml` 的 `llm.contextChars`（**部署默认**）
 *   ④ 内置 `CHAT_BUDGET.defaultContextChars`（1000K）
 *
 * 同时透出 `contextCharsDefault`（**只含 ③/④ = 部署默认**，不含 ② 界面模型条目）与
 * `contextCharsOverridden`，让「恢复默认」有明确目标值 —— 运维把默认设成 500K 时，恢复默认
 * 就该回到 500K，而不是写死 1000K。
 *
 * ★ `contextCharsDefault` 不能用 `status.contextChars`：那是**生效值**，已折入启用中的界面模型条目，
 *   拿它当"默认"会让「恢复默认」的目标值随条目漂移（字段名也就名不副实）。
 */
export async function handleConfigGet(res: ServerResponse, ctx: ChatRouteContext): Promise<void> {
  const cfg = snapshotConfig(ctx);
  const configPath = ctx.configPath ?? cfg._configPath ?? '~/.ki/config.yaml';
  // 读失败 / 字段非法时 readPromptConfig 回退默认 → 视为"未覆盖"，属可接受降级
  const { config: promptCfg } = readPromptConfig(cfg);
  // 同一份快照喂 status 与下面的生效值计算（分两次读盘会在保存瞬间错位）
  const status: LlmStatus = resolveLlmStatus(cfg, configPath, promptCfg);
  const ok = toChatConfigOk(status, configPath) as unknown as Record<string, unknown>;
  const fallback = status.contextChars;
  // 部署默认 = ③ config.yaml ?? ④ 内置（与 status.contextChars 的区别正在于不含 ② 界面条目）
  const deploymentDefault = cfg.llm?.contextChars ?? CHAT_BUDGET.defaultContextChars;
  // ★ **未就绪时仍返回 200 + ok:true**（配置缺失是可预期的产品状态）
  sendOk(res, 200, {
    ...ok,
    contextChars: promptCfg.contextChars ?? fallback,
    contextCharsDefault: deploymentDefault,
    contextCharsOverridden: promptCfg.contextChars !== undefined,
  });
}

/**
 * 就地修改配置文件 `llm` 段的**单个字段**（保留其余内容与文件权限）。
 *
 * 从 `handleConfigAck` 的行内实现抽出。2026-10-14 一度与 `PUT /api/chat/config` 共用；
 * 后者因用户裁决「界面改的值不写 config.yaml、单独存储」被撤销，**现仅 ack 使用** ——
 * 仍保留抽取，因为这里是**全项目唯一**会写该文件的地方，读写顺序集中一处比散在 handler 里可控。
 * ★ 复用 config.ts 的原子写（临时文件 + rename + 沿用原 mode）：
 *   ① 直接 writeFileSync 会让并发 daemon 有机会读到**半截文件**（解析失败 → 被当成"配置坏了"）；
 *   ② 配置含 apiKey 明文，rename 不带原 mode 会把 0600 降级为默认权限（密钥泄露）。
 *
 * @param what 用于错误文案（`无法持久化{what}`）
 * @throws ChatWriteFailedError 未找到配置文件路径，或读写失败（**不返回部分成功**）
 */
function patchLlmConfigField(field: string, value: unknown, what: string): void {
  const configPath = loadConfig()._configPath;
  if (!configPath) {
    throw new ChatWriteFailedError(`未找到配置文件路径，无法持久化${what}`);
  }

  try {
    const text = fs.readFileSync(configPath, 'utf-8');
    const parsed = (path.extname(configPath).toLowerCase() === '.json'
      ? JSON.parse(text)
      : YAML.parse(text)) as Record<string, unknown> | null;
    const doc = (parsed && typeof parsed === 'object') ? parsed : {};
    const llmRaw = (doc.llm && typeof doc.llm === 'object' && !Array.isArray(doc.llm))
      ? doc.llm as Record<string, unknown>
      : {};
    llmRaw[field] = value;
    doc.llm = llmRaw;

    const out = path.extname(configPath).toLowerCase() === '.json'
      ? JSON.stringify(doc, null, 2) + '\n'
      : YAML.stringify(doc);
    atomicWriteConfig(configPath, out);
    // 改动应立即生效：清掉配置缓存，避免后续 `loadConfig()` 仍拿到旧快照
    resetConfigCache();
  } catch (err) {
    if (err instanceof ChatWriteFailedError) throw err;
    throw new ChatWriteFailedError(err);
  }
}

/**
 * API-13 `POST /api/chat/config/ack` —— 隐私确认（T12）
 *
 * · 幂等：重复确认结果一致
 * · `ack !== true` → 400 `API_ERROR`（不接受"取消确认"，撤销入口在配置文件）
 * · 配置不可写 → 500 `CHAT_WRITE_FAILED`；**前端不得据此放行**（未持久化 = 下次仍会问）
 */
export async function handleConfigAck(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const body = (await readJsonBody(req)) as { ack?: unknown };
  if (body?.ack !== true) {
    throw new ChatApiError(400, 'API_ERROR', '不支持取消确认：撤销入口在配置文件（llm.kbDisclosureAck）');
  }

  patchLlmConfigField('kbDisclosureAck', true, '确认状态');

  // 幂等：重复确认结果一致
  sendOk(res, 200, { kbDisclosureAck: true });
}

// ─────────────────────────────────────────────────────────────
// 对话配置层（批次 1）：提示词 / Skill / 工具开关 / 上下文上限
// ─────────────────────────────────────────────────────────────

/**
 * `GET /api/chat/prompt-config` —— 读对话配置。
 *
 * 一次返回四块，让前端不必硬编码任何默认值或上限：
 *   · `config`   当前生效配置（文件损坏时 = 默认值）
 *   · `defaults` 内置默认（供前端「恢复默认」直接回填文案）
 *   · `limits`   服务端强制的上限（前端字数提示读这里，**上限的 SSOT 在服务端**）
 *   · `issue`    非 null = 配置源有问题且**已回退默认**（fail-loud：界面须如实提示，不得静默）
 *
 * 为什么读失败仍返回 200：本接口在生成链路之外（界面读取），回退默认 + 明示 issue
 * 比直接 500 更有用 —— 用户还能进界面看到问题并改回来。
 */
/**
 * 脱敏的 llm 配置视图（2026-12-17 · REQ-20261217-001）：**不含 apiKey 明文**，
 * 只以 `apiKeySet` 表示是否已设置（REQ-04）。
 */
interface LlmConfigViewDto {
  baseURL?: string;
  model?: string;
  requestTimeoutMs?: number;
  maxTokens?: number;
  temperature?: number;
  supportsTools?: boolean;
  supportsImages?: boolean;
  maxImagesPerMessage?: number;
  maxImageBytes?: number;
  apiKeySet: boolean;
}

function toLlmConfigView(src: {
  baseURL?: string; model?: string; apiKey?: string;
  requestTimeoutMs?: number; maxTokens?: number; temperature?: number;
  supportsTools?: boolean; supportsImages?: boolean;
  maxImagesPerMessage?: number; maxImageBytes?: number;
} | undefined): LlmConfigViewDto | undefined {
  if (!src) return undefined;
  const { apiKey, ...rest } = src;
  return { ...rest, apiKeySet: typeof apiKey === 'string' && apiKey.trim().length > 0 };
}

/** 返回给前端的 config 副本：剥掉 `shared.models[*].apiKey` 明文（按条目脱敏，不删条目） */
function redactPromptConfigModels(config: PromptConfig): PromptConfig {
  const models = config.shared?.models;
  if (!models || models.length === 0) return config;
  const shared = { ...config.shared! };
  shared.models = models.map((m) => {
    if (m.apiKey === undefined) return m;
    const { apiKey: _apiKey, ...rest } = m;
    return rest;
  });
  return { ...config, shared };
}

export async function handlePromptConfigGet(res: ServerResponse, url: URL, ctx: ChatRouteContext): Promise<void> {
  const cfg = snapshotConfig(ctx);
  const { config, issue } = readPromptConfig(cfg);
  let codeRoots: ReturnType<typeof buildCodeRootsDto>;
  try {
    codeRoots = buildCodeRootsDto(cfg, config, url.searchParams.get('scope'), ctx.authScopes);
  } catch (err) {
    sendErr(res, 400, 'INVALID_SCOPE', `scope 非法：${(err as Error).message}`);
    return;
  }
  // 上下文上限的**部署默认**（config.yaml 的 llm.contextChars，缺省回落内置 1000K）：
  // 前端只写覆盖值、不改 config.yaml，故「恢复默认」需要一个明确的目标值 ——
  // 运维把默认设成 500K 时，恢复默认就该回到 500K（REQ-20261014-001）
  // 复用上面已读的 prompt-config 快照：分两次读会在保存瞬间让 status 与 config 取自不同版本
  const status = resolveLlmStatus(cfg, ctx.configPath ?? cfg._configPath ?? '~/.ki/config.yaml', config);
  sendOk(res, 200, {
    config: redactPromptConfigModels(config) as unknown as Record<string, unknown>,
    defaults: defaultPromptConfig() as unknown as Record<string, unknown>,
    limits: {
      promptMaxChars: PROMPT_MAX_CHARS,
      skillMaxChars: SKILL_MAX_CHARS,
      skillNameMaxChars: SKILL_NAME_MAX_CHARS,
      // 描述上限（SKILL.md 规范：1-2 句、建议 ≤120、>200 不合格）—— 前端字数提示读这里
      skillDescMaxChars: SKILL_DESC_MAX_CHARS,
      skillDescSuggestedChars: SKILL_DESC_SUGGESTED_CHARS,
      maxSkills: MAX_SKILLS,
      // 上下文上限的硬上界（字符数）—— 与 `normalizePromptConfig` 的校验同源
      contextCharsMax: CONTEXT_CHARS_MAX,
      modelsMax: SHARED_MODELS_MAX,
      // ── 工具预算（REQ-20261015-001）：前端不硬编码任何数字，一律读这里 ──
      toolResponseCharsMin: CHAT_BUDGET.toolResponseCharsMin,
      toolResponseCharsMax: CHAT_BUDGET.toolResponseCharsMax,
      toolResponseCharsDefault: CHAT_BUDGET.maxToolResponseChars,
      searchHitsMin: 1,
      searchHitsMax: CHAT_BUDGET.maxHitsPerCallHardMax,
      searchHitsDefault: CHAT_BUDGET.maxHitsPerCall,
      // ── 能力级提示词（AI 分析 / AI 查找，2026-11-15）──
      // 前端不硬编码上限；旧 daemon 不返回这两个字段 → 前端据此判定「后端可能未重启」并 fail-loud
      analysisPromptMaxChars: CAPABILITY_PROMPT_MAX_CHARS,
      findPromptMaxChars: CAPABILITY_PROMPT_MAX_CHARS,
      // ── 知识库关联（2026-12-02 · REQ-20261201-002）：前端不硬编码上限 ──
      // 缺字段 = 旧版 daemon → 前端据此「关联区不渲染」（与 analysisPromptMaxChars 同判据）
      scopeLinkDescMaxChars: SCOPE_LINKS_DESC_MAX_CHARS,
      scopeLinksMax: SCOPE_LINKS_LIMIT,
      // ── AI 查找（REQ-20261116-005）：范围上限，前端一律读这里 ──
      // 2026-11-18：分析 / 检索的轮次·文件·候选·超时预算整体取消，不再下发任何预算上下界
      // ── AI 查找：工具调用次数上限的取值边界与默认值（2026-11-19）──
      // 缺字段 = 旧版 daemon（不认这个配置项，提交会被静默丢弃）→ 前端据此 fail-loud 提示重启
      // 默认值是「恢复默认」的目标值：查找没有"不限制"档，这个数必须由服务端给
      findMinToolCalls: FIND_MIN_TOOL_CALLS,
      findMaxToolCalls: FIND_MAX_TOOL_CALLS,
      findToolCallsDefault: FIND_DEFAULT_TOOL_CALLS,
      // ── AI 查找：单次运行硬超时的边界与默认值（2026-11-25，单位毫秒；前端按秒展示）──
      // 同一份值同时作用于「AI 查找」与 MCP 的 ki_recall；部署级 cap 在 config.yaml 的 recall 段
      findMinTimeoutMs: FIND_MIN_TIMEOUT_MS,
      findMaxTimeoutMs: FIND_MAX_TIMEOUT_MS,
      findTimeoutDefaultMs: FIND_DEFAULT_TIMEOUT_MS,
      // 2026-11-25（A 方案）：原「AI 预取」独立域的轮次 / 字符上下界随域一并删除 ——
      // 页面「AI 查找」与 MCP ki_recall 共用 find 域，工具次数仍读上面三项。
    },
    /** 上下文上限的部署默认（「恢复默认」的目标值；不写死 1000K，也**不含**界面模型条目的覆盖值） */
    contextCharsDefault: cfg.llm?.contextChars ?? CHAT_BUDGET.defaultContextChars,
    // ── 思考级别（REQ-20261016-001）：清单 / 部署默认档 / 生效值 / 是否覆盖 ──
    // ⚠️ 清单**未配置 = 字段缺失**（`undefined`），与"显式空清单 `[]`"语义不同（设计 §5 决策 4）
    reasoningEffortOptions: cfg.llm?.reasoningEfforts,
    reasoningEffortDefault: cfg.llm?.reasoningEffort,
    /** 生效档位：覆盖值 ?? 部署默认档；两者都无 ⇒ 字段缺失（= 不下发该参数） */
    reasoningEffort: config.reasoningEffort ?? cfg.llm?.reasoningEffort,
    /** 是否使用了用户覆盖值（决定面板"自定义 / 默认"徽标与「恢复默认」可用性） */
    reasoningEffortOverridden: config.reasoningEffort !== undefined,
    // 工具分组同样由服务端下发（工作项 4 落地时补）：工具名的 SSOT 在 `src/lib/mcp-tools/`，
    // 前端自己写一份分组清单必然会随工具增减而漂移
    toolGroups: MCP_TOOL_GROUPS,
    /** 当前 scope 的可读代码目录（REQ-20261127-001 · S-03；视图会话只读展示成员库映射） */
    codeRoots,
    // ── AI 分析专属工具分组、思考级别与数据源快捷路径（REQ-20261113-003 · S-01）──
    analysisToolGroups: ANALYSIS_TOOL_GROUPS,
    analysisReasoningEffort: config.analysis?.reasoningEffort ?? cfg.llm?.reasoningEffort,
    analysisReasoningEffortOverridden: config.analysis?.reasoningEffort !== undefined,
    // ── AI 查找专属：工具分组 / skill↔tool 依赖 / 思考级别（REQ-20261116-005）──
    // 依赖表必须由服务端下发：前端自己抄一份会随内置 skill 增减而漂移
    findToolGroups: FIND_TOOL_GROUPS,
    findSkillRequiredTools: FIND_SKILL_REQUIRED_TOOLS,
    findReasoningEffort: config.find?.reasoningEffort ?? cfg.llm?.reasoningEffort,
    findReasoningEffortOverridden: config.find?.reasoningEffort !== undefined,
    datasourceDirs: collectAuthorizedDatasourceDirs(cfg, ctx.authScopes),
    // ── 模型配置（2026-12-17 · REQ-20261217-001）──
    /** 部署默认（config.yaml `llm` 段，脱敏）—— 列表「部署默认」行与占位提示用 */
    llmDefault: toLlmConfigView(cfg.llm),
    /** 已设置 API 密钥的模型条目 id 列表（明文永不回传） */
    llmApiKeySetIds: (config.shared?.models ?? [])
      .filter((m) => typeof m.apiKey === 'string' && m.apiKey.trim().length > 0)
      .map((m) => m.id),
    /**
     * AI 是否可用（2026-12-24）：与运行时门禁同源（`resolveLlmStatus().enabled`）。
     * 前端「AI 查找 → 运行行为」据此把自动触发 / 创建后等待两个开关置灰；
     * 缺字段 = 旧版 daemon → 前端按「可用」处理（不误置灰）。
     */
    llmReady: status.enabled,
    issue,
  });
}

/**
 * 当前 scope 的可读代码目录（REQ-20261127-001 · S-03）。
 *
 * 只用于设置页展示；执行侧的根解析在 `tool-loop` / `code-tools`，两处共用
 * `lib/code-roots.ts::resolveCodeRoots`（唯一解析点），保证「展示的目录」与
 * 「AI 实际能读的目录」同源 —— 2026-12-02 起含视图成员与关联知识库两类根。
 */
function buildCodeRootsDto(
  cfg: KiConfig,
  config: PromptConfig,
  rawScope: string | null,
  authScopes: string[] | null,
): {
  scope: string | null;
  isView: boolean;
  roots: Array<{ label: string; dir: string; aliases: string[]; source: 'scope' | 'view-member' | 'linked' | 'resource' }>;
  skipped: Array<{ label: string; reason: string }>;
} {
  const scope = rawScope?.trim() ?? '';
  if (!scope) return { scope: null, isView: false, roots: [], skipped: [] };
  validateScope(scope);

  let views: Record<string, { members: readonly string[] }> = {};
  try {
    views = readViews(cfg);
  } catch {
    views = {};
  }
  const view = Object.prototype.hasOwnProperty.call(views, scope) ? views[scope] : undefined;
  const isView = view !== undefined;

  const allowAll = authScopes === null || authScopes.includes(ALL_SCOPES);
  if (!allowAll) {
    // 单库：scope 必须在授权列表；视图：显式授权视图名，或成员全部在授权范围内。
    // 视图名通常不在按库授权的白名单里，放宽到视图会被误拒；但也不能无条件放行 ——
    // 否则受限 Token 能拿到无权访问的成员库目录路径（只路径、不含正文，仍是泄露）。
    const granted = view !== undefined
      ? authScopes!.includes(scope) || view.members.every((m) => authScopes!.includes(m))
      : authScopes!.includes(scope);
    if (!granted) {
      return { scope, isView, roots: [], skipped: [{ label: scope, reason: 'forbidden' }] };
    }
  }

  // 2026-12-02（事件 #121）：关联库也进可读根，故把授权集一并传下去
  // （关联解析内部会剔除无权库，且剔除结果不外泄 —— 见 `code-roots.ts` 类型注释）。
  const targetDirs = resolveSharedTargetDirs(config);
  const resolved = resolveCodeRoots({
    config: cfg,
    scope,
    ...(targetDirs !== undefined ? { targetDirs } : {}),
    resourcesByScope: resolveSharedResources(config),
    authScopes,
  });
  return {
    scope,
    isView,
    roots: resolved.roots.map((root) => ({
      label: root.label,
      dir: root.realRoot,
      aliases: [...root.aliases],
      // 前端据此把关联库根单独成组（与视图成员根区分）
      source: root.source,
    })),
    skipped: resolved.skipped.map((item) => ({ label: item.label, reason: item.reason })),
  };
}

function collectAuthorizedDatasourceDirs(
  cfg: KiConfig,
  authScopes: string[] | null,
): Record<string, { type: 'directory' | 'git'; dir: string }> {
  const out: Record<string, { type: 'directory' | 'git'; dir: string }> = {};
  try {
    const allowAll = authScopes === null || authScopes.includes(ALL_SCOPES);
    for (const { scope, record } of listRegisteredDataSourceRecords(cfg)) {
      if (!allowAll && !authScopes!.includes(scope)) continue;
      const dir = record.type === 'git' && record.git?.repoRoot ? record.git.repoRoot : record.dir;
      if (dir) out[scope] = { type: record.type, dir };
    }
  } catch {
    // 快捷提示只作辅助，数据源读取异常不阻塞设置页读取
  }
  return out;
}

/**
 * `PUT /api/chat/prompt-config` —— 校验后整体保存。
 *
 * · 入参即 `PromptConfig` 形状（`{ prompt, skills, tools }`）：**整体替换**而非逐字段合并 ——
 *   合并语义会带来"删掉的 skill 又回来了"这类歧义；整体替换语义单一、可控
 * · 校验失败 → 400 `PROMPT_CONFIG_INVALID` + `details`（**一次性列全**），且**不落盘**
 * · 落盘失败 → 500 `CHAT_WRITE_FAILED`（与会话写入同一口径：**不返回部分成功**）
 * · 幂等：同一份输入重复提交结果一致（时间戳除外，由服务端打）
 */
export async function handlePromptConfigPut(
  req: IncomingMessage,
  res: ServerResponse,
  ctx: ChatRouteContext,
): Promise<void> {
  if (!requireGlobalConfigWrite(res, ctx)) return;
  const cfg = snapshotConfig(ctx);
  const body = await readJsonBody(req);
  let saved: ReturnType<typeof savePromptConfig>;
  try {
    /*
     * 与 AI 沉淀的 `scopeLinks` 自动写入共用一把配置锁（REQ-20261208-001）。
     * 没有它时两边都是「整份读写」：谁后写谁用旧快照覆盖对方 —— 表现为
     * 「刚保存的提示词被回滚」或「关联库凭空消失」，且只在特定时序复现。
     */
    saved = await withConfigLock(configLockKey(cfg._configPath), () => savePromptConfig(cfg, body));
  } catch (err) {
    if (err instanceof PromptConfigError) {
      throw new ChatApiError(
        400,
        PROMPT_CONFIG_INVALID,
        err.message,
        err.issues.map((i) => ({ field: i.path, message: i.message })),
      );
    }
    throw new ChatApiError(500, CHAT_ERROR_CODES.CHAT_WRITE_FAILED, `对话配置写入失败：${(err as Error).message}`);
  }
  // 回给前端的 config 必须脱敏：`shared.models[*].apiKey` 永不回显（REQ-20261217-001 · REQ-04）
  // 同时回传 llmReady：保存可能刚改完模型配置，前端不重新拉取也能把开关置灰态刷新到最新
  const status = resolveLlmStatus(cfg, ctx.configPath ?? cfg._configPath ?? '~/.ki/config.yaml', saved);
  sendOk(res, 200, {
    config: redactPromptConfigModels(saved) as unknown as Record<string, unknown>,
    llmReady: status.enabled,
  });
}

// ─────────────────────────────────────────────────────────────
// AI 规则（S-03）：/api/chat/rules*
// ─────────────────────────────────────────────────────────────

interface RuleView {
  id: string;
  scope: string;
  text: string;
  source: 'human' | 'ai';
  expiresAt: string | null;
  createdAt: string;
  updatedAt: string;
  createdBy: string;
  expired: boolean;
  /** 内置规则的展示名（仅内置条目有） */
  name?: string;
  /** 内置规则（随代码发布）：不可删除，可禁用/编辑/恢复默认，不占用户配额 */
  builtin?: boolean;
  /** 内置规则的启停开关（默认 true） */
  enabled?: boolean;
  /** 内置规则是否被改过（恢复默认后为 false） */
  edited?: boolean;
}

interface RuleScopeUsage {
  humanChars: number;
  humanLimit: number;
  aiCount: number;
  aiLimit: number;
}

function ruleActor(ctx: ChatRouteContext): string {
  return ctx.userId ? `user:${ctx.userId}` : 'local';
}

function isRuleExpired(rule: RuleRecord): boolean {
  if (rule.source !== 'human' || rule.expiresAt === null) return false;
  const at = Date.parse(rule.expiresAt);
  return Number.isFinite(at) && at <= Date.now();
}

function toRuleView(rule: RuleRecord): RuleView {
  return { ...rule, expired: isRuleExpired(rule) };
}

function ruleScopeUsage(file: RulesFile, scope: string): RuleScopeUsage {
  let humanChars = 0;
  let aiCount = 0;
  for (const rule of file.rules) {
    if (rule.scope !== scope || rule.builtin === true) continue; // 内置条目不占用户人工配额
    if (rule.source === 'human') humanChars += rule.text.length;
    else aiCount += 1;
  }
  return { humanChars, humanLimit: MAX_SCOPE_HUMAN_CHARS, aiCount, aiLimit: AI_SOFT_CAP };
}

function safeRuleViews(config: KiConfig): ReturnType<typeof readViews> {
  try {
    return readViews(config);
  } catch {
    return {};
  }
}

function knownRuleScopes(): string[] {
  try {
    return listAllScopes();
  } catch {
    return [];
  }
}

/** 写规则只接受物理 scope 或全局哨兵：视图语义模糊，未知库会产出孤儿 */
function assertWritableRuleScope(config: KiConfig, scope: string): void {
  if (!scope) throw new ChatApiError(400, 'RULE_SCOPE_REQUIRED', 'scope 必填');
  if (scope === GLOBAL_RULE_SCOPE) return;
  if (Object.prototype.hasOwnProperty.call(safeRuleViews(config), scope)) {
    throw new ChatApiError(400, 'RULE_SCOPE_VIEW', '视图不能直接写规则，请改传成员库名');
  }
  if (!knownRuleScopes().includes(scope)) {
    throw new ChatApiError(400, 'RULE_SCOPE_UNKNOWN', `知识库「${scope}」不存在`);
  }
}

async function readRuleBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  try {
    const body = await readJsonBody(req, 64 * 1024);
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('body 必须是 JSON 对象');
    return body as Record<string, unknown>;
  } catch (err) {
    throw new ChatApiError(400, 'RULE_BODY_INVALID', `请求体不合法：${(err as Error).message}`);
  }
}

function mapRuleError(err: unknown): never {
  if (err instanceof RulesError) {
    const status = err.code === 'RULE_NOT_FOUND' ? 404
      : err.code === 'RULES_BUSY' ? 409
        : err.code === 'RULES_IMPORT_TOO_LARGE' || err.code === 'RULES_EXPORT_TOO_LARGE' ? 413
          : err.code === 'RULES_CORRUPT' || err.code === 'RULES_WRITE_FAILED' ? 500
            : 400;
    throw new ChatApiError(status, err.code, err.message);
  }
  throw err;
}

async function handleRulesList(res: ServerResponse, url: URL, ctx: ChatRouteContext): Promise<void> {
  const scope = (url.searchParams.get('scope') ?? '').trim();
  if (!scope) throw new ChatApiError(400, 'RULE_SCOPE_REQUIRED', 'scope 必填');

  const config = snapshotConfig(ctx);
  const views = safeRuleViews(config);
  const isView = Object.prototype.hasOwnProperty.call(views, scope);
  let members: string[] = [];

  if (isView) {
    members = views[scope]!.members;
    for (const m of members) if (!requireScope(ctx, m, '/rules', res)) return;
  } else if (scope === GLOBAL_RULE_SCOPE) {
    /*
     * 全局规则对所有知识库生效，没有对应的物理库可鉴权；按 Q2 拍板（受限 token 也注入），
     * 因此读不设 scope 门禁——能进规则页就能看到全局规则；写入仍由 requireGlobalConfigWrite 兜底。
     */
  } else {
    const known = knownRuleScopes().includes(scope);
    if (!known) {
      // 孤儿库没有可鉴权的 scope：只允许全库权限查看
      if (ctx.authScopes !== null && !ctx.authScopes.includes(ALL_SCOPES)) {
        throw new ChatApiError(403, 'SCOPE_FORBIDDEN', 'Forbidden: 无权访问该 scope');
      }
    } else if (!requireScope(ctx, scope, '/rules', res)) {
      return;
    }
  }

  const file = readRules(config);
  const names = isView ? members : [scope];
  sendOk(res, 200, {
    scope,
    isView,
    ...(isView ? { members } : {}),
    rules: file.rules.filter((r) => names.includes(r.scope)).map(toRuleView),
    usage: isView ? null : ruleScopeUsage(file, scope),
  });
}

function ruleOrphanEntries(config: KiConfig): Array<{ scope: string; count: number }> {
  const file = readRules(config);
  // 全局规则不是孤儿：它不对应任何知识库，但永远有效
  const known = new Set([...knownRuleScopes(), ...Object.keys(safeRuleViews(config)), GLOBAL_RULE_SCOPE]);
  const counts = new Map<string, number>();
  for (const rule of file.rules) {
    if (known.has(rule.scope)) continue;
    counts.set(rule.scope, (counts.get(rule.scope) ?? 0) + 1);
  }
  return [...counts.entries()].map(([scope, count]) => ({ scope, count }));
}

function handleRulesMeta(res: ServerResponse, ctx: ChatRouteContext): void {
  const config = snapshotConfig(ctx);
  const views = safeRuleViews(config);
  const scopes = knownRuleScopes().filter((s) => scopeAllowed(ctx.authScopes, s));
  const visibleViews: Record<string, string[]> = {};
  for (const [name, view] of Object.entries(views)) {
    if (view.members.every((m) => scopeAllowed(ctx.authScopes, m))) visibleViews[name] = view.members.slice();
  }
  const canSeeOrphans = ctx.authScopes === null || ctx.authScopes.includes(ALL_SCOPES);
  sendOk(res, 200, {
    scopes,
    views: visibleViews,
    orphans: canSeeOrphans ? ruleOrphanEntries(config) : [],
    /*
     * 全局规则对所有知识库生效（Q2 拍板：受限 token 也注入），因此这里不看 scope 授权——
     * 任何人打开规则页都该看到它，否则会出现「受限账号看不到自己正在被哪条约定约束」。
     */
    globalScope: GLOBAL_RULE_SCOPE,
  });
}

function handleRulesOrphans(res: ServerResponse, ctx: ChatRouteContext): void {
  if (ctx.authScopes !== null && !ctx.authScopes.includes(ALL_SCOPES)) {
    throw new ChatApiError(403, 'FORBIDDEN', 'Forbidden: 只有全库权限可以查看已删除库的规则');
  }
  sendOk(res, 200, { orphans: ruleOrphanEntries(snapshotConfig(ctx)) });
}

async function handleRulesCreate(req: IncomingMessage, res: ServerResponse, ctx: ChatRouteContext): Promise<void> {
  if (!requireGlobalConfigWrite(res, ctx)) return;
  const body = await readRuleBody(req);
  const config = snapshotConfig(ctx);
  const scope = typeof body.scope === 'string' ? body.scope.trim() : '';
  const text = typeof body.text === 'string' ? body.text : '';
  const expiresAt = body.expiresAt === undefined || body.expiresAt === null ? null : String(body.expiresAt);
  assertWritableRuleScope(config, scope);
  try {
    const rule = createHumanRule(config, { scope, text, expiresAt, createdBy: ruleActor(ctx) });
    sendOk(res, 201, { rule: toRuleView(rule) });
  } catch (err) {
    mapRuleError(err);
  }
}

async function handleRulesUpdate(
  req: IncomingMessage,
  res: ServerResponse,
  ctx: ChatRouteContext,
  id: string,
): Promise<void> {
  if (!requireGlobalConfigWrite(res, ctx)) return;
  const body = await readRuleBody(req);
  const patch: { text?: string; expiresAt?: string | null } = {};
  if (Object.prototype.hasOwnProperty.call(body, 'text')) {
    patch.text = typeof body.text === 'string' ? body.text : '';
  }
  if (Object.prototype.hasOwnProperty.call(body, 'expiresAt')) {
    patch.expiresAt = body.expiresAt === null ? null : String(body.expiresAt);
  }
  try {
    const rule = updateHumanRule(snapshotConfig(ctx), id, patch, ruleActor(ctx));
    sendOk(res, 200, { rule: toRuleView(rule) });
  } catch (err) {
    mapRuleError(err);
  }
}

async function handleRulesPermanent(res: ServerResponse, ctx: ChatRouteContext, id: string): Promise<void> {
  if (!requireGlobalConfigWrite(res, ctx)) return;
  try {
    const rule = promoteAiRule(snapshotConfig(ctx), id, ruleActor(ctx));
    sendOk(res, 200, { rule: toRuleView(rule) });
  } catch (err) {
    mapRuleError(err);
  }
}

async function handleRulesDelete(res: ServerResponse, ctx: ChatRouteContext, id: string): Promise<void> {
  if (!requireGlobalConfigWrite(res, ctx)) return;
  try {
    const rule = deleteRule(snapshotConfig(ctx), id, ruleActor(ctx));
    sendOk(res, 200, { id: rule.id });
  } catch (err) {
    mapRuleError(err);
  }
}

/** `PUT /api/chat/rules/:id/enabled` —— 仅内置规则；body `{ enabled: boolean }` */
async function handleRulesEnabled(
  req: IncomingMessage,
  res: ServerResponse,
  ctx: ChatRouteContext,
  id: string,
): Promise<void> {
  if (!requireGlobalConfigWrite(res, ctx)) return;
  const body = await readRuleBody(req);
  if (typeof body.enabled !== 'boolean') {
    throw new ChatApiError(400, 'RULE_BODY_INVALID', 'enabled 必须是布尔值');
  }
  try {
    const rule = setBuiltinRuleEnabled(snapshotConfig(ctx), id, body.enabled, ruleActor(ctx));
    sendOk(res, 200, { rule: toRuleView(rule) });
  } catch (err) {
    mapRuleError(err);
  }
}

/** `PUT /api/chat/rules/:id/reset` —— 仅内置规则：恢复默认文案（不改启停） */
async function handleRulesReset(res: ServerResponse, ctx: ChatRouteContext, id: string): Promise<void> {
  if (!requireGlobalConfigWrite(res, ctx)) return;
  try {
    const rule = resetBuiltinRule(snapshotConfig(ctx), id, ruleActor(ctx));
    sendOk(res, 200, { rule: toRuleView(rule) });
  } catch (err) {
    mapRuleError(err);
  }
}

async function handleRulesExport(res: ServerResponse, url: URL, ctx: ChatRouteContext): Promise<void> {
  const rawScope = (url.searchParams.get('scope') ?? '').trim();
  const includeAi = url.searchParams.get('includeAi') === '1';
  const config = snapshotConfig(ctx);
  const views = safeRuleViews(config);

  let scopes: string[] | null = null;
  let label = 'all';
  if (rawScope && rawScope !== 'all') {
    if (rawScope === GLOBAL_RULE_SCOPE) {
      // 全局规则没有物理库可鉴权（与列表口径一致）；导出本身只读，不额外设门禁
      scopes = [GLOBAL_RULE_SCOPE];
      label = rawScope;
    } else if (Object.prototype.hasOwnProperty.call(views, rawScope)) {
      scopes = views[rawScope]!.members;
      for (const m of scopes) if (!requireScope(ctx, m, '/rules/export', res)) return;
      label = rawScope;
    } else {
      if (!requireScope(ctx, rawScope, '/rules/export', res)) return;
      scopes = [rawScope];
      label = rawScope;
    }
  } else if (ctx.authScopes !== null && !ctx.authScopes.includes(ALL_SCOPES)) {
    throw new ChatApiError(403, 'FORBIDDEN', 'Forbidden: 只有全库权限可以导出全部规则');
  }

  let pkg: ReturnType<typeof buildExportPackage>;
  try {
    pkg = buildExportPackage(config, { scopes, includeAi });
  } catch (err) {
    mapRuleError(err);
    return;
  }
  const safe = label.replace(/[^a-zA-Z0-9_-]/g, '_') || 'all';
  const day = new Date().toISOString().slice(0, 10).replace(/-/g, '');
  res.writeHead(200, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Disposition': `attachment; filename="ai-rules-${safe}-${day}.json"`,
  });
  res.end(`${JSON.stringify(pkg, null, 2)}\n`);
}

async function handleRulesImport(
  req: IncomingMessage,
  res: ServerResponse,
  ctx: ChatRouteContext,
): Promise<void> {
  if (!requireGlobalConfigWrite(res, ctx)) return;

  let body: Record<string, unknown>;
  try {
    const raw = await readJsonBody(req, MAX_PACKAGE_BYTES + 64 * 1024);
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('body 必须是 JSON 对象');
    body = raw as Record<string, unknown>;
  } catch (err) {
    const message = (err as Error).message;
    const tooLarge = /超过|上限|maxBytes|too large/i.test(message);
    throw new ChatApiError(
      tooLarge ? 413 : 400,
      tooLarge ? 'RULES_IMPORT_TOO_LARGE' : 'RULES_IMPORT_INVALID',
      `导入包不合法：${message}`,
    );
  }

  const modeRaw = body.mode === undefined ? 'merge' : body.mode;
  if (modeRaw !== 'merge' && modeRaw !== 'replace') {
    throw new ChatApiError(400, 'RULES_IMPORT_INVALID', 'mode 只能是 merge 或 replace');
  }
  if (body.package === undefined) {
    throw new ChatApiError(400, 'RULE_BODY_INVALID', '缺少 package');
  }

  const mode = modeRaw as ImportMode;
  const dryRun = body.dryRun === true;
  const config = snapshotConfig(ctx);
  try {
    const result = dryRun
      ? planImport(config, body.package, mode).result
      : applyImport(config, body.package, mode);
    sendOk(res, 200, { ...result });
  } catch (err) {
    mapRuleError(err);
  }
}

// ─────────────────────────────────────────────────────────────
// 会话 CRUD（API-02 ~ API-07、API-14）
// ─────────────────────────────────────────────────────────────

/** 取会话列表视图的 scope（默认 `default`，与既有接口口径一致） */
function resolveListScope(url: URL): string {
  const raw = url.searchParams.get('scope');
  return raw && raw.trim() ? raw.trim() : 'default';
}

/** API-02 `GET /api/chat/conversations?scope=&archived=0&limit=&cursor=` —— 越权白名单：**登记** */
export async function handleConversationList(res: ServerResponse, url: URL, ctx: ChatRouteContext): Promise<void> {
  const scope = resolveListScope(url);
  if (!requireScope(ctx, scope, '/conversations', res)) return;

  const archivedRaw = url.searchParams.get('archived');
  const archived = archivedRaw === '1' || archivedRaw === 'true';

  const limitRaw = url.searchParams.get('limit');
  let limit = 50;
  if (limitRaw !== null) {
    const n = Number(limitRaw);
    limit = Number.isFinite(n) ? Math.min(Math.max(Math.floor(n), 1), 200) : 50;
  }
  const cursor = url.searchParams.get('cursor');

  const ownerFilter = ctx.role !== undefined && ctx.role !== 'admin'
    ? { ownerUserId: ctx.userId ?? '__no_user__' }
    : {};
  const { items, nextCursor } = await listConversations(scope, {
    archived,
    limit,
    cursor,
    ...ownerFilter,
  });

  // total：当前视图下总条数（不含性能敏感的全文统计）—— 用全量扫描计数
  const all = await listConversations(scope, {
    archived,
    limit: Number.MAX_SAFE_INTEGER,
    ...ownerFilter,
  });
  const total = all.items.length;

  sendOk(res, 200, { scope, items, total, nextCursor });
}

// ─────────────────────────────────────────────────────────────
// agent 问答只读视图（REQ-20261116-003 · S-02 / S-03）
// ─────────────────────────────────────────────────────────────

/**
 * API-15 `GET /api/chat/agent-asks?scope=&limit=&cursor=&group=` —— 越权白名单：**登记**。
 *
 * 为什么独立接口而不给 `/conversations` 加 `source` 参数：主列表是逐文件全量解析 +
 * `total` 二次全扫（`chat-store.ts:195-223`），混入 `ka-*` 会让主列表成本随 agent
 * 调用次数线性增长。详见 design/S02 §3.4。
 */
export async function handleAgentAskList(res: ServerResponse, url: URL, ctx: ChatRouteContext): Promise<void> {
  const scope = resolveListScope(url);
  if (!requireScope(ctx, scope, '/agent-asks', res)) return;

  const limitRaw = url.searchParams.get('limit');
  const limit = limitRaw === null ? undefined : Number(limitRaw);
  const group = url.searchParams.get('group');

  const payload = await listAgentAskGroups({
    scope,
    viewer: { role: ctx.role, userId: ctx.userId },
    ...(limit !== undefined && Number.isFinite(limit) ? { limit } : {}),
    cursor: url.searchParams.get('cursor'),
    ...(group ? { group } : {}),
  });
  sendOk(res, 200, { ...payload });
}

/**
 * API-16 `GET /api/chat/agent-asks/:id?scope=` —— 只读详情（含提问背景与来源）。
 *
 * 错误语义见 design/S03 §4：404（不存在 / 越权，两者同码防探测）/ 410（超保留期）/
 * 422（文件损坏，**不删**）。
 */
export async function handleAgentAskDetail(
  res: ServerResponse,
  url: URL,
  id: string,
  ctx: ChatRouteContext,
): Promise<void> {
  const scope = resolveListScope(url);
  if (!requireScope(ctx, scope, '/agent-asks', res)) return;
  try {
    const detail = await getAgentAsk({ scope, viewer: { role: ctx.role, userId: ctx.userId }, id });
    sendOk(res, 200, { ...detail });
  } catch (error) {
    if (error instanceof AgentAskError) {
      sendErr(res, error.status, error.code, error.message);
      return;
    }
    throw error;
  }
}

/** API-03 `POST /api/chat/conversations` —— 非幂等（每次产生新会话） */
export async function handleConversationCreate(req: IncomingMessage, res: ServerResponse, ctx: ChatRouteContext): Promise<void> {
  const body = (await readJsonBody(req)) as { scope?: unknown; title?: unknown; systemPrompt?: unknown };

  const scope = typeof body?.scope === 'string' ? body.scope.trim() : '';
  if (!scope) throw new ChatApiError(400, 'CONVERSATION_INVALID', 'scope 不能为空');
  validateScope(scope);
  if (!scopeAllowed(ctx.authScopes, scope)) {
    rejectScopeViolation(res, scope, '/conversations');
    return;
  }

  const title = typeof body?.title === 'string' ? body.title : undefined;
  const systemPrompt = typeof body?.systemPrompt === 'string' ? body.systemPrompt : undefined;

  const details = validateConversationFields({ title, systemPrompt });
  if (details.length > 0) throw new ChatApiError(400, 'CONVERSATION_INVALID', '参数不合法', details);

  // systemPrompt 缺省取 config.llm.defaultSystemPrompt（api/conversations.md API-03）
  const cfg = snapshotConfig(ctx);
  const effectiveSystemPrompt = systemPrompt ?? cfg.llm?.defaultSystemPrompt ?? '';

  const conv = await createConversation(scope, {
    ...(title !== undefined ? { title } : {}),
    systemPrompt: effectiveSystemPrompt,
    ownerUserId: ctx.userId ?? null,
  });

  sendOk(res, 201, {
    conv: {
      id: conv.id,
      scope: conv.scope,
      title: conv.title,
      systemPrompt: conv.systemPrompt,
      createdAt: conv.createdAt,
      updatedAt: conv.updatedAt,
    },
  });
}

/** title / systemPrompt 字段校验（API-03/05 共用） */
function validateConversationFields(input: { title?: string; systemPrompt?: string }): Array<{ field: string; message: string }> {
  const details: Array<{ field: string; message: string }> = [];
  if (input.title !== undefined && (input.title.length < 1 || input.title.length > TITLE_MAX_LEN)) {
    details.push({ field: 'title', message: `INVALID_LENGTH：标题需 1~${TITLE_MAX_LEN} 字` });
  }
  if (input.systemPrompt !== undefined && input.systemPrompt.length > SYSTEM_PROMPT_MAX_LEN) {
    details.push({ field: 'systemPrompt', message: `INVALID_LENGTH：提示词不得超过 ${SYSTEM_PROMPT_MAX_LEN} 字` });
  }
  return details;
}

/**
 * API-04 `GET /api/chat/conversations/:id` —— 越权白名单：**登记**
 *
 * · `:id` 查找**只允许在 token 授权 scope 集合内遍历**；命中后再次校验 `scope`
 * · 越权 → **403 而非 404**（防状态码探测他 scope 会话是否存在）
 */
export async function handleConversationGet(res: ServerResponse, id: string, ctx: ChatRouteContext): Promise<void> {
  const hit = await resolveConversationInScopes(ctx, id, `/conversations/${id}`, res);
  if (!hit) return;
  sendOk(res, 200, { conv: hit.conv });
}

/** API-05 `PATCH /api/chat/conversations/:id` —— 改 title/systemPrompt；幂等；无字段可改 → 400 */
export async function handleConversationPatch(req: IncomingMessage, res: ServerResponse, id: string, ctx: ChatRouteContext): Promise<void> {
  const hit = await resolveConversationInScopes(ctx, id, `/conversations/${id}`, res);
  if (!hit) return;

  const body = (await readJsonBody(req)) as { title?: unknown; systemPrompt?: unknown };
  const title = typeof body?.title === 'string' ? body.title : undefined;
  const systemPrompt = typeof body?.systemPrompt === 'string' ? body.systemPrompt : undefined;

  if (title === undefined && systemPrompt === undefined) {
    throw new ChatApiError(400, 'CONVERSATION_INVALID', '至少提供 title 或 systemPrompt 之一');
  }
  const details = validateConversationFields({ title, systemPrompt });
  if (details.length > 0) throw new ChatApiError(400, 'CONVERSATION_INVALID', '参数不合法', details);

  const conv = await patchConversation(hit.scope, id, {
    ...(title !== undefined ? { title } : {}),
    ...(systemPrompt !== undefined ? { systemPrompt } : {}),
  });

  sendOk(res, 200, {
    conv: { id: conv.id, title: conv.title, systemPrompt: conv.systemPrompt, updatedAt: conv.updatedAt },
  });
}

/** API-06 `POST /api/chat/conversations/:id/archive` —— 归档/恢复；幂等 */
export async function handleConversationArchive(req: IncomingMessage, res: ServerResponse, id: string, ctx: ChatRouteContext): Promise<void> {
  const hit = await resolveConversationInScopes(ctx, id, `/conversations/${id}/archive`, res);
  if (!hit) return;

  const body = (await readJsonBody(req)) as { archived?: unknown };
  if (typeof body?.archived !== 'boolean') {
    throw new ChatApiError(400, 'CONVERSATION_INVALID', 'archived 应为布尔值');
  }

  const conv = await archiveConversation(hit.scope, id, body.archived);
  sendOk(res, 200, {
    conv: { id: conv.id, archived: conv.archived, archivedAt: conv.archivedAt, updatedAt: conv.updatedAt },
  });
}

/**
 * REQ-20261013-001 R8 `POST /api/chat/conversations/:id/compact` —— 手动压缩上下文。
 *
 * 三种 mode：
 * · `auto`（缺省）：有模型 → 摘要式；未配置模型 → 截断式（**响应里明示**，护栏 #5）
 * · `summary`：必须有模型；未配置模型 → 400（**不静默降级为截断**，护栏 #5）
 * · `truncate`：直接丢弃早期消息（用户显式选择）
 *
 * 两条安全约束：
 * · **生成中拒绝**（409）：压缩会改写消息序列，与生成并发的读-改-写不可交错；
 * · 摘要失败 → 抛错（500），**会话保持原样** —— 宁可压缩失败，也不静默丢历史。
 */
export async function handleConversationCompact(
  req: IncomingMessage,
  res: ServerResponse,
  id: string,
  ctx: ChatRouteContext,
): Promise<void> {
  const hit = await resolveConversationInScopes(ctx, id, `/conversations/${id}/compact`, res);
  if (!hit) return;
  if (generating.has(id)) {
    sendErr(res, 409, CHAT_ERROR_CODES.CONVERSATION_GENERATING, '该会话正在生成中，请先停止或等待完成再压缩');
    return;
  }

  const body = (await readJsonBody(req)) as { mode?: unknown; keepRecent?: unknown };
  const mode = body?.mode === 'summary' || body?.mode === 'truncate' ? body.mode : 'auto';
  const keepRecent = typeof body?.keepRecent === 'number' ? body.keepRecent : undefined;

  const cfg = snapshotConfig(ctx);
  const status = resolveLlmStatus(cfg, ctx.configPath ?? cfg._configPath ?? '');
  if (mode === 'summary' && !status.enabled) {
    throw new ChatApiError(
      400,
      CHAT_ERROR_CODES.CHAT_DISABLED,
      '未配置模型，无法生成摘要；可改用截断式压缩（早期对话会被移出，但可从备份撤销）',
    );
  }
  // ★ P4 隐私门禁（与生成路径同源）：摘要会把早期对话发给外部模型，
  //   未确认外发时**不得**走摘要 —— 显式 summary 直接 403（与 API-08 一致），
  //   auto 降级为截断式并在响应里明示（用户仍能释放上下文，但内容不出本机）。
  if (mode === 'summary' && status.ackRequired) {
    sendErr(res, 403, CHAT_ERROR_CODES.DISCLOSURE_REQUIRED, '知识库内容外发未确认，请先完成隐私确认再使用摘要式压缩');
    return;
  }
  const useSummary = mode === 'truncate' ? false : (status.enabled && !status.ackRequired);

  const outcome = await compactConversation(hit.scope, id, {
    ...(keepRecent !== undefined ? { keepRecent } : {}),
    ...(useSummary ? { summarize: (covered: readonly ChatMessage[]) => summarizeForCompaction(covered) } : {}),
    // 压缩后把"下一次请求的上下文规模"按同一口径重算并落盘（否则面板会继续显示压缩前的旧值）
    projectContextChars: (conv: ConversationFile) => projectNextContextChars(conv).chars,
  });

  sendOk(res, 200, {
    id,
    scope: hit.scope,
    mode: outcome.mode,
    coveredCount: outcome.coveredCount,
    charsBefore: outcome.charsBefore,
    charsAfter: outcome.charsAfter,
    contextChars: outcome.conv.compaction?.contextChars ?? null,
    messageCount: outcome.conv.messageCount,
    backup: outcome.backup,
    ...(outcome.mode === 'truncate'
      ? {
        warning: (status.ackRequired
          ? '知识库内容外发未确认：本次为截断式压缩（早期对话被移出、未发送给模型、未生成摘要）。'
          : '未配置模型：本次为截断式压缩（早期对话被移出，未生成摘要）。')
          + '原对话已备份，可撤销。',
      }
      : {}),
  });
}

/**
 * REQ-20261013-001 R8 `DELETE /api/chat/conversations/:id/compact` —— 撤销压缩。
 *
 * · 从压缩前备份恢复 `messages`（会话级状态如标题/归档保持当前值）
 * · 无压缩记录 / 备份缺失损坏 → 400 fail-loud（不假装成功）
 */
export async function handleConversationCompactUndo(
  res: ServerResponse,
  id: string,
  ctx: ChatRouteContext,
): Promise<void> {
  const hit = await resolveConversationInScopes(ctx, id, `/conversations/${id}/compact`, res);
  if (!hit) return;
  if (generating.has(id)) {
    sendErr(res, 409, CHAT_ERROR_CODES.CONVERSATION_GENERATING, '该会话正在生成中，请先停止或等待完成再撤销');
    return;
  }
  const r = await undoCompaction(hit.scope, id);
  sendOk(res, 200, { id, scope: hit.scope, restored: r.restored, messageCount: r.conv.messageCount });
}

/** API-07 `DELETE /api/chat/conversations/:id` —— 物理删除 + 级联删本地图片（**绝不动 kb/**）；幂等 */
export async function handleConversationDelete(res: ServerResponse, id: string, ctx: ChatRouteContext): Promise<void> {
  const hit = await resolveConversationInScopes(ctx, id, `/conversations/${id}`, res);
  if (!hit) return;
  await deleteConversation(hit.scope, id);
  sendOk(res, 200, { id, deleted: true });
}

/**
 * API-14 `DELETE /api/chat/conversations?scope=` —— 清空该 scope 全部会话（N8）
 *
 * · 越权白名单：**登记**（带 scope 参数）
 * · 幂等：无会话时 `deleted: 0` + 200
 * · ★ 绝不触碰 `kb/{scope}/`
 */
export async function handleConversationsClear(res: ServerResponse, url: URL, ctx: ChatRouteContext): Promise<void> {
  if (ctx.role !== undefined && ctx.role !== 'admin') {
    sendErr(res, 403, 'OPS_FORBIDDEN', 'Forbidden: 只有管理员可以清空会话');
    return;
  }
  const scope = resolveListScope(url);
  if (!requireScope(ctx, scope, '/conversations', res)) return;
  const deleted = await deleteAllConversations(scope);
  sendOk(res, 200, { scope, deleted });
}

// ─────────────────────────────────────────────────────────────
// 生成类（API-08 / API-11 / API-12）—— 三者共用 SSE 写出与事件序
// ─────────────────────────────────────────────────────────────

/** 生成前置检查：llm 就绪 + 隐私已确认（P4）+ 会话非生成中（P5） */
function requireGenerationReady(
  res: ServerResponse,
  ctx: ChatRouteContext,
  convId: string,
): { cfg: KiConfig; status: LlmStatus; configPath: string } | null {
  const cfg = snapshotConfig(ctx);
  const configPath = ctx.configPath ?? cfg._configPath ?? '~/.ki/config.yaml';
  const status = resolveLlmStatus(cfg, configPath);

  // ★ P4：未确认隐私 → 403 DISCLOSURE_REQUIRED（前端本应拦截；后端兜底防绕过）
  if (status.ackRequired) {
    sendErr(res, 403, CHAT_ERROR_CODES.DISCLOSURE_REQUIRED, '知识库内容外发未确认，请先完成隐私确认');
    return null;
  }

  // 模型未配置 → 503 CHAT_DISABLED（前置拦截，不发起上游请求）
  if (!status.enabled) {
    sendErr(res, 503, CHAT_ERROR_CODES.CHAT_DISABLED, status.reason ?? '未配置模型');
    return null;
  }

  // ★ P5：会话正在生成中 → 409 CONVERSATION_GENERATING
  if (generating.has(convId)) {
    sendErr(res, 409, CHAT_ERROR_CODES.CONVERSATION_GENERATING, '该会话正在生成中，请先停止或等待完成');
    return null;
  }

  return { cfg, status, configPath };
}

/** 解析 `text` 字段（1~20000 字，去首尾空白后非空） */
function requireMessageText(body: { text?: unknown }): string {
  const text = typeof body?.text === 'string' ? body.text : '';
  if (text.trim().length === 0) {
    throw new ChatApiError(400, CHAT_ERROR_CODES.MESSAGE_INVALID, 'text 不能为空或仅含空白');
  }
  if (text.length > MESSAGE_MAX_LEN) {
    throw new ChatApiError(400, CHAT_ERROR_CODES.MESSAGE_INVALID, `text 不得超过 ${MESSAGE_MAX_LEN} 字`, [
      { field: 'text', message: `INVALID_LENGTH：长度需 1~${MESSAGE_MAX_LEN}` },
    ]);
  }
  return text;
}

/**
 * 解析并校验请求体的 `refs`（用户手动引用的文档片段，REQ-20261009-002 需求 B）。
 *
 * 口径（与契约里的 `CHAT_REF_*` 常量同源）：
 *   · 缺省 / null / 空数组 → `undefined`（视为未引用，不报错）
 *   · 条数、单条长度、合计长度超限 → 400 `MESSAGE_INVALID`（fail-loud，不静默截断）
 *   · 元素形状不符（缺 group/doc/text 或非字符串）→ 400
 *
 * ⚠️ 不校验 group/doc 是否属于本 scope：`text` 由前端提供、后端**不读原文**，
 *   不存在越权读取；跨 scope 泄漏由前端「切 scope 清空引用」保证（需求 R10）。
 */
/** 导出仅为测试可直测（纯函数，无副作用）；生产路径见 handleConversationMessages。 */
export function parseRefs(body: { refs?: unknown }): ChatRef[] | undefined {
  const raw = body?.refs;
  if (raw === undefined || raw === null) return undefined;
  if (!Array.isArray(raw)) {
    throw new ChatApiError(400, CHAT_ERROR_CODES.MESSAGE_INVALID, 'refs 必须是数组');
  }
  if (raw.length === 0) return undefined;
  if (raw.length > CHAT_REF_MAX_COUNT) {
    throw new ChatApiError(400, CHAT_ERROR_CODES.MESSAGE_INVALID, `一次提问最多引用 ${CHAT_REF_MAX_COUNT} 段内容`);
  }
  const refs: ChatRef[] = [];
  let total = 0;
  for (const item of raw) {
    const r = item as Partial<ChatRef> | null;
    if (!r || typeof r.group !== 'string' || typeof r.doc !== 'string' || typeof r.text !== 'string') {
      throw new ChatApiError(400, CHAT_ERROR_CODES.MESSAGE_INVALID, 'refs 每项必须含 group / doc / text 三个字符串字段');
    }
    // 元数据字段长度上限（code review P1）：只查类型会让恶意请求塞入超长 group/doc——
    // 落盘进会话 JSON（磁盘膨胀）+ 原样进 system 块（token 成本）。与 KB 路径段同量级即可。
    const g = r.group.trim();
    const d = r.doc.trim();
    if (!g || !d) {
      throw new ChatApiError(400, CHAT_ERROR_CODES.MESSAGE_INVALID, '引用必须指明 group 与文档名');
    }
    if (g.length > 255 || d.length > 255) {
      throw new ChatApiError(400, CHAT_ERROR_CODES.MESSAGE_INVALID, `引用的 group / 文档名过长（各 ≤255 字符）`);
    }
    const content = r.text.trim();
    if (content.length === 0) {
      throw new ChatApiError(400, CHAT_ERROR_CODES.MESSAGE_INVALID, `引用「${d}」的内容为空`);
    }
    if (content.length > CHAT_REF_TEXT_MAX) {
      throw new ChatApiError(400, CHAT_ERROR_CODES.MESSAGE_INVALID, `单条引用不得超过 ${CHAT_REF_TEXT_MAX} 字（「${d}」）`);
    }
    // 引用类型（2026-11-20）：缺省 = 划选片段；只认 'doc'（整篇），其它值视为畸形请求。
    // `totalChars` 仅用于注入块的「原文 M 字 / 此处 N 字」标注，非法值直接丢弃（不影响正文）。
    if (r.kind !== undefined && r.kind !== 'doc') {
      throw new ChatApiError(400, CHAT_ERROR_CODES.MESSAGE_INVALID, 'refs 每项的 kind 只能是 "doc" 或缺省');
    }
    const totalChars = typeof r.totalChars === 'number' && Number.isFinite(r.totalChars) && r.totalChars > 0
      ? Math.floor(r.totalChars)
      : undefined;
    total += content.length;
    refs.push({
      group: g,
      doc: d,
      text: content,
      ...(r.kind === 'doc' ? { kind: 'doc' as const } : {}),
      ...(totalChars !== undefined ? { totalChars } : {}),
    });
  }
  if (total > CHAT_REF_TOTAL_MAX) {
    throw new ChatApiError(400, CHAT_ERROR_CODES.MESSAGE_INVALID, `全部引用合计不得超过 ${CHAT_REF_TOTAL_MAX} 字`);
  }
  return refs;
}

/**
 * 解析并校验请求体的 `eventRefs`（用户手动引用的事件，REQ-20261217-003 · S-01）。
 * 导出仅为测试可直测（纯函数）；实际错误映射见 `parseEventRefsOrThrow`。
 */
export function parseEventRefsBody(body: { eventRefs?: unknown }): ChatEventRef[] | undefined {
  try {
    return parseEventRefs(body);
  } catch (err) {
    if (err instanceof EventRefInvalidError) {
      throw new ChatApiError(400, CHAT_ERROR_CODES.MESSAGE_INVALID, err.message);
    }
    throw err;
  }
}

/** 校验并解析事件引用（存在 / 范围 / 授权），失败映射 400 MESSAGE_INVALID */
function parseAndResolveEventRefs(
  body: { eventRefs?: unknown },
  sessionScope: string,
  authScopes: readonly string[] | null | undefined,
  config: KiConfig,
): ChatEventRef[] | undefined {
  const raw = parseEventRefsBody(body);
  if (!raw || raw.length === 0) return undefined;
  try {
    // 解析仅做校验（补齐字段不改变身份）；实际快照在 tool-loop 内按解析结果生成
    resolveEventRefs(sessionScope, raw, { sessionScope, config, ...(authScopes !== undefined ? { authScopes } : {}) });
  } catch (err) {
    if (err instanceof EventRefInvalidError) {
      throw new ChatApiError(400, CHAT_ERROR_CODES.MESSAGE_INVALID, err.message);
    }
    throw err;
  }
  return raw;
}

/**
 * 解析并校验请求体的 `skills`（用户用 `/` 斜杠点名的 skill id，2026-11-12）。
 *
 * 口径（与 `parseRefs` 同款，缺省不报错）：
 *   · 缺省 / null / 空数组 → `undefined`（视为未点名）
 *   · 非数组 / 元素非字符串或空白 → 400 `MESSAGE_INVALID`
 *   · 超过 `CHAT_SKILLS_MAX` 条 → 400（fail-loud，不静默截断）
 *   · 重复 id 去重保序（同一点两次没有额外语义）
 *
 * ⚠️ 这里只校验**形状**；id 是否真实存在 / 启用由 `assertSkillIdsUsable` 判定（要读配置）。
 * 导出仅为测试可直测（纯函数，无副作用）。
 */
export function parseSkillIds(body: { skills?: unknown }): string[] | undefined {
  const raw = body?.skills;
  if (raw === undefined || raw === null) return undefined;
  if (!Array.isArray(raw)) {
    throw new ChatApiError(400, CHAT_ERROR_CODES.MESSAGE_INVALID, 'skills 必须是字符串数组');
  }
  if (raw.length === 0) return undefined;
  if (raw.length > CHAT_SKILLS_MAX) {
    throw new ChatApiError(400, CHAT_ERROR_CODES.MESSAGE_INVALID, `一次提问最多点名 ${CHAT_SKILLS_MAX} 个 skill`);
  }
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string' || item.trim().length === 0) {
      throw new ChatApiError(400, CHAT_ERROR_CODES.MESSAGE_INVALID, 'skills 每项必须是非空字符串（skill id）');
    }
    const id = item.trim();
    if (id.length > 128) {
      throw new ChatApiError(400, CHAT_ERROR_CODES.MESSAGE_INVALID, 'skill id 过长（≤128 字符）');
    }
    if (!out.includes(id)) out.push(id);
  }
  return out;
}

/**
 * 点名 / 回放的 skill 是否真的可用（存在且启用）。
 *
 * ★ 为什么必须 fail-loud：本轮注入读的是 `findEnabledSkill`，id 不合法时正文**静默不注入**，
 *   用户会以为"点名成功了但 AI 没照做"，且没有任何入口能看出原因（用户偏好：fail-loud + 给出路）。
 *
 * @returns 不可用的 id 清单（空 = 全部可用）
 */
function unusableSkillIds(ids: readonly string[] | undefined): string[] {
  if (!ids || ids.length === 0) return [];
  const cfg = readPromptConfig(loadConfig()).config;
  return ids.filter((id) => findEnabledSkill(cfg, id) === null);
}

/**
 * API-08 `POST /api/chat/conversations/:id/messages` —— 发消息（SSE）
 *
 * · 非幂等（每次写一条 user 消息）
 * · 前置：`kbDisclosureAck === true`，否则 403 `DISCLOSURE_REQUIRED`
 * · 前置：会话非生成中，否则 409 `CONVERSATION_GENERATING`
 * · 事件序见 `chat-contract.ts` 的 `CHAT_EVENT_ORDER_RULES`
 */

// ─────────────────────────────────────────────────────────────
// API-09/10 会话图片（REQ-20261123-006）
// ─────────────────────────────────────────────────────────────


/** `data:image/png;base64,…` 形式的解析（前端 FileReader 直接产出这种） */
const DATA_URL_RE = /^data:([\w/+.-]+);base64,([\s\S]+)$/;

/**
 * 按**魔数**判定真实格式 —— 不信任客户端给的 mime，也不看文件名后缀。
 *
 * 为什么必须这样：`.exe` 改名 `.png` 再带一个 `Content-Type: image/png` 就能骗过类型检查，
 * 而畸形字节送进上游只会换回一句看不懂的 400（实测 SVG 就是这样被拒的）。
 */
function sniffUserImageMime(buf: Buffer): 'image/png' | 'image/jpeg' | 'image/webp' | null {
  if (buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'image/png';
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (
    buf.length >= 12
    && buf.subarray(0, 4).toString('latin1') === 'RIFF'
    && buf.subarray(8, 12).toString('latin1') === 'WEBP'
  ) return 'image/webp';
  return null;
}

/** 图片相关的生效开关与上限（配置缺省时给需求默认值） */
function imagePolicy(): { supported: boolean; maxBytes: number; maxCount: number } {
  const llm = resolveEffectiveLlm(loadConfig());
  return {
    supported: llm?.supportsImages === true,
    maxBytes: llm?.maxImageBytes ?? CHAT_BUDGET.maxImageBytes,
    maxCount: llm?.maxImagesPerMessage ?? CHAT_BUDGET.maxImagesPerMessage,
  };
}

/**
 * 解析并校验请求体里的图片引用（REQ-20261123-006）。
 *
 * 形状：`images?: string[] | Array<{ id: string }>`（前端传 id 最省事）。
 * 三道校验缺一不可：
 *   ① 张数 ≤ `llm.maxImagesPerMessage`（默认 4）；
 *   ② 每张**真实存在**于该会话 —— 否则消息里会挂上永远取不到图的死引用；
 *   ③ 去重 —— 同一张图被点两次不该发两遍（白付一次 image_tokens）。
 */
async function parseImages(
  scope: string,
  convId: string,
  body: { images?: unknown },
): Promise<ChatImageRef[]> {
  if (body.images === undefined || body.images === null) return [];
  if (!Array.isArray(body.images)) {
    throw new ChatApiError(400, CHAT_ERROR_CODES.MESSAGE_INVALID, 'images 必须是数组');
  }
  const policy = imagePolicy();
  if (body.images.length > policy.maxCount) {
    throw new ChatApiError(
      400,
      CHAT_ERROR_CODES.IMAGE_COUNT_EXCEEDED,
      `单条消息最多 ${policy.maxCount} 张图片（当前 ${body.images.length} 张）`,
    );
  }
  if (body.images.length > 0 && !policy.supported) {
    throw new ChatApiError(
      400,
      CHAT_ERROR_CODES.IMAGE_UNSUPPORTED,
      '当前模型未开启读图能力（llm.supportsImages），图片不会被发送',
    );
  }

  const out: ChatImageRef[] = [];
  const seen = new Set<string>();
  for (const item of body.images) {
    const id = typeof item === 'string'
      ? item
      : (item !== null && typeof item === 'object' && typeof (item as { id?: unknown }).id === 'string'
        ? (item as { id: string }).id
        : '');
    if (!id) throw new ChatApiError(400, CHAT_ERROR_CODES.IMAGE_INVALID, 'images 里每一项都要有 id');
    if (seen.has(id)) continue;
    const found = await statConversationImage(scope, convId, id);
    if (!found) {
      throw new ChatApiError(400, CHAT_ERROR_CODES.IMAGE_INVALID, `图片 ${id} 不存在或已被清理，请重新上传`);
    }
    seen.add(id);
    out.push({ id, mime: found.mime, bytes: found.bytes });
  }
  return out;
}

/**
 * API-09 `POST /api/chat/conversations/:id/images` —— 上传一张图片。
 *
 * body：`{ data: string }`，接受 `data:image/png;base64,…` 或纯 base64（后缀/mime 一律不信）。
 * 返回：`{ ok:true, image: ChatImageRef }` —— **不回传字节**（前端用 GET 自己取）。
 *
 * ★ 上传阶段**不检查张数**：张数是"单条消息"的语义，只有发送时才知道这一轮带几张。
 *   上传阶段的失败面只保留三类：模型不支持 / 格式非法 / 超字节。
 */
export async function handleConversationImageUpload(
  req: IncomingMessage,
  res: ServerResponse,
  id: string,
  ctx: ChatRouteContext,
): Promise<void> {
  const hit = await resolveConversationInScopes(ctx, id, `/conversations/${id}/images`, res);
  if (!hit) return;

  const policy = imagePolicy();
  if (!policy.supported) {
    // 早失败：不然用户传完、写进消息，发送时才被拦，白折腾一遍
    throw new ChatApiError(
      400,
      CHAT_ERROR_CODES.IMAGE_UNSUPPORTED,
      '当前模型未开启读图能力（llm.supportsImages），图片不会被发送。请联系管理员开启后重试',
    );
  }

  // base64 放大 4/3，再留 1MB 给 JSON 外壳
  const body = (await readJsonBody(req, Math.ceil((policy.maxBytes * 4) / 3) + 1024 * 1024)) as {
    data?: unknown;
  };
  const raw = typeof body.data === 'string' ? body.data.trim() : '';
  if (!raw) throw new ChatApiError(400, CHAT_ERROR_CODES.IMAGE_INVALID, '缺少图片数据（body.data）');

  const matched = DATA_URL_RE.exec(raw);
  const b64 = matched ? matched[2]! : raw;
  const buf = Buffer.from(b64, 'base64');
  // `Buffer.from(_, 'base64')` 对非法字符是**静默忽略**，所以要靠长度与魔数兜底
  if (buf.byteLength < 8) {
    throw new ChatApiError(400, CHAT_ERROR_CODES.IMAGE_INVALID, '图片数据不是合法 base64');
  }
  if (buf.byteLength > policy.maxBytes) {
    throw new ChatApiError(
      400,
      CHAT_ERROR_CODES.IMAGE_TOO_LARGE,
      `单张图片不得超过 ${Math.round(policy.maxBytes / 1024 / 1024)}MB（当前 ${(buf.byteLength / 1024 / 1024).toFixed(1)}MB）`,
    );
  }

  const mime = sniffUserImageMime(buf);
  if (!mime) {
    throw new ChatApiError(
      400,
      CHAT_ERROR_CODES.IMAGE_INVALID,
      '不是可识别的位图（仅支持 PNG / JPEG / WebP）；SVG 与其它格式会被模型服务直接拒绝',
    );
  }

  try {
    const image = await saveConversationImage(hit.scope, id, buf, mime);
    sendOk(res, 201, { image });
  } catch (err) {
    if (err instanceof ConversationImageInvalidError) {
      throw new ChatApiError(400, CHAT_ERROR_CODES.IMAGE_INVALID, err.message);
    }
    throw err;
  }
}

/**
 * `GET /api/chat/conversations/:id/images/:imgId` —— 取图片字节（前端缩略图 / 点击放大）。
 *
 * 与 `/api/asset` 的区别：那是知识库资产（只读、可按文档路径定位），
 * 这里是**会话私有**图片（必须走会话授权），两者不能互相替代。
 */
export async function handleConversationImageRead(
  res: ServerResponse,
  id: string,
  imgId: string,
  ctx: ChatRouteContext,
): Promise<void> {
  const hit = await resolveConversationInScopes(ctx, id, `/conversations/${id}/images/${imgId}`, res);
  if (!hit) return;

  const found = await readConversationImage(hit.scope, id, imgId);
  if (!found) {
    throw new ChatApiError(404, CHAT_ERROR_CODES.MESSAGE_NOT_FOUND, '图片不存在或已被清理');
  }
  res.writeHead(200, {
    'Content-Type': found.mime,
    'Content-Length': String(found.buffer.byteLength),
    // 会话图片是私有内容：只允许浏览器私有缓存，不进 CDN / 共享代理
    'Cache-Control': 'private, max-age=3600',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(found.buffer);
}

/** `DELETE /api/chat/conversations/:id/images/:imgId` —— 删除一张待发图片（幂等） */
export async function handleConversationImageDelete(
  res: ServerResponse,
  id: string,
  imgId: string,
  ctx: ChatRouteContext,
): Promise<void> {
  const hit = await resolveConversationInScopes(ctx, id, `/conversations/${id}/images/${imgId}`, res);
  if (!hit) return;
  const removed = await deleteConversationImage(hit.scope, id, imgId);
  sendOk(res, 200, { removed });
}

export async function handleConversationMessages(req: IncomingMessage, res: ServerResponse, id: string, ctx: ChatRouteContext): Promise<void> {
  // ① 定位会话 + 越权校验（授权范围内查不到 → 404）
  const hit = await resolveConversationInScopes(ctx, id, `/conversations/${id}/messages`, res);
  if (!hit) return;

  const body = (await readJsonBody(req)) as { text?: unknown; refs?: unknown; skills?: unknown; eventRefs?: unknown };
  const text = requireMessageText(body);
  // 用户手动引用的文档片段（可选）：形状 / 条数 / 长度校验见 parseRefs
  const refs = parseRefs(body);
  // 用户手动引用的事件（可选）：形状 / 条数 / 范围 / 授权校验（REQ-20261217-003）
  const cfgForRefs = snapshotConfig(ctx);
  const eventRefs = parseAndResolveEventRefs(body, hit.scope, ctx.authScopes, cfgForRefs);
  // 文档引用 + 事件引用合计不得超过 CHAT_REF_MAX_COUNT（fail-loud）
  if (refs && eventRefs && refs.length + eventRefs.length > CHAT_REF_MAX_COUNT) {
    throw new ChatApiError(400, CHAT_ERROR_CODES.MESSAGE_INVALID, `一次提问的引用（文档 + 事件）合计不得超过 ${CHAT_REF_MAX_COUNT} 条`);
  }
  // `/` 斜杠点名的 skill（可选）：形状校验在此，可用性在 runGeneration 前置判（2026-11-12）
  const skillIds = parseSkillIds(body);
  // 本轮上传的图片（可选）：张数 / 存在性 / 去重在此校验（REQ-20261123-006）
  const images = await parseImages(hit.scope, id, body as { images?: unknown });

  // ② 生成前置（P4 隐私 / CHAT_DISABLED / P5 会话忙）
  const ready = requireGenerationReady(res, ctx, id);
  if (!ready) return;

  await runGeneration(req, res, {
    scope: hit.scope,
    config: snapshotConfig(ctx),
    convId: id,
    userText: text,
    mode: 'append-user',
    refs,
    ...(eventRefs !== undefined ? { eventRefs } : {}),
    skillIds,
    ...(images.length > 0 ? { images } : {}),
    capabilities: ctx.capabilities,
    // 写工具的 member 授权校验（视图会话可指定成员库）
    authScopes: ctx.authScopes,
  });
}

/**
 * API-11 `POST /api/chat/conversations/:id/regenerate` —— 重新生成（SSE）
 *
 * · **不新增 user 消息**（R23）
 * · 删除最后一条 assistant 后重新生成 → `messageCount` 不变
 * · 无任何消息 → 400 `CONVERSATION_INVALID`
 */
export async function handleConversationRegenerate(req: IncomingMessage, res: ServerResponse, id: string, ctx: ChatRouteContext): Promise<void> {
  const hit = await resolveConversationInScopes(ctx, id, `/conversations/${id}/regenerate`, res);
  if (!hit) return;

  const ready = requireGenerationReady(res, ctx, id);
  if (!ready) return;

  // 定位最后一条 user 消息（无 user → 400 CONVERSATION_INVALID）
  const lastUser = [...hit.conv.messages].reverse().find((m) => m.role === 'user');
  if (!lastUser) {
    throw new ChatApiError(400, CHAT_ERROR_CODES.CONVERSATION_INVALID, '会话无可重新生成的对象（无 user 消息）');
  }

  await runGeneration(req, res, {
    scope: hit.scope,
    config: snapshotConfig(ctx),
    convId: id,
    userText: lastUser.content,
    mode: 'regenerate',
    capabilities: ctx.capabilities,
    // 写工具的 member 授权校验（视图会话可指定成员库）
    authScopes: ctx.authScopes,
  });
}

/**
 * API-12 `PATCH /api/chat/conversations/:id/messages/:msgId` —— 编辑并重发（SSE）
 *
 * · **原子截断**（N21）：同一把会话锁内完成"截断 + 替换 + 落盘"
 * · `:msgId` 指向 assistant → 400 `MESSAGE_INVALID`；不存在 → 404 `MESSAGE_NOT_FOUND`
 * · `meta.discardedCount` = 被截断的消息数
 */
export async function handleMessageEdit(req: IncomingMessage, res: ServerResponse, id: string, msgId: string, ctx: ChatRouteContext): Promise<void> {
  const hit = await resolveConversationInScopes(ctx, id, `/conversations/${id}/messages/${msgId}`, res);
  if (!hit) return;

  const body = (await readJsonBody(req)) as { text?: unknown; skills?: unknown; images?: unknown };
  const text = requireMessageText(body);
  // 编辑重发同样可能改动 `/` 点名：缺省 = 保留原消息的 skills，显式空数组 = 清空
  const skillIds = parseSkillIds(body);
  // 图片同样：缺省 = 保留原消息的 images（Q-A 复用原图），显式数组 = 覆盖（空数组 = 清空）
  const images = body.images === undefined ? undefined : await parseImages(hit.scope, id, body);

  const ready = requireGenerationReady(res, ctx, id);
  if (!ready) return;

  // 目标消息必须存在（API-12 契约：不存在 → 404 MESSAGE_NOT_FOUND）
  const target = hit.conv.messages.find((m) => m.id === msgId);
  if (!target) {
    sendErr(res, 404, CHAT_ERROR_CODES.MESSAGE_NOT_FOUND, '目标消息不存在');
    return;
  }
  if (target.role === 'assistant') {
    throw new ChatApiError(400, CHAT_ERROR_CODES.MESSAGE_INVALID, '只能编辑 user 消息');
  }

  await runGeneration(req, res, {
    scope: hit.scope,
    config: snapshotConfig(ctx),
    convId: id,
    userText: text,
    mode: 'edit',
    msgId,
    skillIds,
    ...(images !== undefined ? { images } : {}),
    capabilities: ctx.capabilities,
    // 写工具的 member 授权校验（视图会话可指定成员库）
    authScopes: ctx.authScopes,
  });
}

/** 生成参数（三个生成类接口共用） */
interface GenerationSpec {
  scope: string;
  /** 当前配置快照（规则注入按它读视图表 / 数据目录；缺省回退 loadConfig） */
  config?: KiConfig;
  /** 当前 principal 能力；缺省 = 不过滤（兼容旧调用方/测试） */
  capabilities?: ReadonlySet<Capability>;
  /**
   * 当前 Token 的授权 scope 集合（`null` = 鉴权未启用，全放行）。
   *
   * ★ 仅用于写工具的 `member` 授权校验：会话 scope 是视图时模型可指定成员库，
   *   不校验就会变成绕过视图成员授权的写入通道（详见 `chat/write-target.ts`）。
   */
  authScopes?: readonly string[] | null;
  convId: string;
  userText: string;
  mode: 'append-user' | 'regenerate' | 'edit';
  msgId?: string;
  /**
   * 用户手动引用的文档片段（REQ-20261009-002）。
   * 仅 `append-user` 分支消费；`regenerate` / `edit` 从落盘的 user 消息里读回（见下）。
   */
  refs?: ChatRef[];
  /**
   * 用户手动引用的事件（REQ-20261217-003）。
   * 仅 `append-user` 分支消费；`regenerate` / `edit` 从落盘的 user 消息里读回（与 `refs` 同口径）。
   */
  eventRefs?: ChatEventRef[];
  /**
   * `/` 斜杠点名的 skill id（2026-11-12）。
   *
   * · `append-user` / `edit`：由请求体给出，**不可用即 400**（fail-loud，不落消息）；
   * · `regenerate`：从落盘的末条 user 消息读回，不可用的**过滤掉**（历史回放降级不阻断 ——
   *   否则用户停用一个 skill 后，所有带过它的老会话都无法重新生成）。
   */
  skillIds?: string[];
  /**
   * 本轮上传的图片（REQ-20261123-006）。
   *
   * · `append-user` / `edit`：由请求体给出（已存在校验 + 张数校验）；
   * · `regenerate`：**不消费本字段** —— 从落盘的末条 user 读回（Q-A 拍板：复用原图）。
   */
  images?: ChatImageRef[];
}

/**
 * 生成主流程（三个生成类接口共用）。
 *
 * 锁边界（S02 §3.3「生成期间不持锁」）：
 *   ① 锁内 RMW：落 user 消息 / 截断+编辑 / （重新生成无需前置写）
 *   ② 锁外：SSE 生成
 *   ③ 锁内 RMW：落 assistant 消息
 *
 * ⚠️ 响应头在**前置写成功之后**才发（流建立前的错误仍能以 HTTP 状态表达）。
 */
async function runGeneration(
  _req: IncomingMessage,
  res: ServerResponse,
  spec: GenerationSpec,
): Promise<void> {
  const { scope, convId, mode } = spec;
  // 资格的检查与登记之间不能 await；覆盖前置写、生成与落盘的完整生命周期。
  if (generating.has(convId)) {
    sendErr(res, 409, CHAT_ERROR_CODES.CONVERSATION_GENERATING, '该会话正在生成中，请先停止或等待完成');
    return;
  }
  generating.add(convId);
  const ac = new AbortController();
  const onResponseClose = (): void => {
    if (!res.writableEnded) ac.abort();
  };
  res.once('close', onResponseClose);
  if (res.destroyed) ac.abort();

  try {
  let discardedCount: number | undefined;
  let userText = spec.userText;
  let replaceAnswer = false;
  /** 本轮实际生效的 `/` 点名（append/edit 来自请求体，regenerate 来自落盘的 user 消息） */
  let effectiveSkillIds: string[] = [];

  // ── ① 锁内前置写（锁随本次 RMW 结束即释放，生成不持锁）──
  let convAfterPrep: ConversationFile | null = null;
  if (mode === 'append-user') {
    // ★ 点名的 skill 必须可用，否则本轮注入必然落空 → 在**落盘之前** 400
    const badSkills = unusableSkillIds(spec.skillIds);
    if (badSkills.length > 0) {
      throw new ChatApiError(
        400,
        CHAT_ERROR_CODES.MESSAGE_INVALID,
        `skill 不存在或未启用：${badSkills.join('、')}（可在「对话配置 → Skill」中启用后重试）`,
      );
    }
    effectiveSkillIds = spec.skillIds ?? [];
    // user 消息**先落盘**：即使用户立刻关页或上游失败，提问也不丢。
    // id 由 store 在锁内统一为 `m{seq}`（调用方无需猜测 seq）。
    convAfterPrep = await appendMessage(scope, convId, {
      id: '',
      role: 'user',
      content: spec.userText,
      at: new Date().toISOString(),
      // 引用随 user 消息落盘 → 刷新 / 切会话后仍可回显（需求 R11）
      ...(spec.refs && spec.refs.length > 0 ? { refs: spec.refs } : {}),
      // 事件引用随 user 消息落盘（REQ-20261217-003）→ 刷新后回显；快照不落盘（每轮服务端生成）
      ...(spec.eventRefs && spec.eventRefs.length > 0 ? { eventRefs: spec.eventRefs } : {}),
      // `/` 点名随消息落盘 → 重新生成 / 编辑重发能复用同一轮语义（2026-11-12）
      ...(effectiveSkillIds.length > 0 ? { skills: effectiveSkillIds } : {}),
      // 图片元数据随消息落盘：刷新后回显缩略图、重新生成时复用原图（Q-A）
      ...(spec.images && spec.images.length > 0 ? { images: spec.images } : {}),
    });
  } else if (mode === 'edit') {
    const badSkills = unusableSkillIds(spec.skillIds);
    if (badSkills.length > 0) {
      throw new ChatApiError(
        400,
        CHAT_ERROR_CODES.MESSAGE_INVALID,
        `skill 不存在或未启用：${badSkills.join('、')}（可在「对话配置 → Skill」中启用后重试）`,
      );
    }
    // skills 传 undefined ⇒ 保留原消息上的（旧客户端）；传数组 ⇒ 覆盖（空数组 = 用户删掉了 `/名称`）
    const r = await truncateAfterAndEdit(scope, convId, spec.msgId!, spec.userText, spec.skillIds, spec.images);
    discardedCount = r.discardedCount;
    convAfterPrep = r.conv;
    const edited = r.conv.messages.find((m) => m.id === spec.msgId);
    effectiveSkillIds = spec.skillIds ?? edited?.skills ?? [];
  } else {
    // 磁盘旧答保留到提交；上游上下文只保留到本轮 user，防止旧答污染。
    const current = await readConversation(scope, convId);
    if (current) {
      let lastUserIndex = current.messages.length - 1;
      while (lastUserIndex >= 0 && current.messages[lastUserIndex]!.role !== 'user') lastUserIndex -= 1;
      if (lastUserIndex < 0) {
        throw new ChatApiError(400, CHAT_ERROR_CODES.CONVERSATION_INVALID, '会话无可重新生成的对象（无 user 消息）');
      }
      userText = current.messages[lastUserIndex]!.content;
      const storedSkills = current.messages[lastUserIndex]!.skills ?? [];
      // 历史回放：不可用的 id 静默降级（过滤），不阻断 —— 停用 skill 不应让老会话再也无法重新生成
      const badSkills = unusableSkillIds(storedSkills);
      effectiveSkillIds = badSkills.length === 0 ? storedSkills : storedSkills.filter((id) => !badSkills.includes(id));
      replaceAnswer = current.messages.at(-1)?.role === 'assistant';
      convAfterPrep = { ...current, messages: current.messages.slice(0, lastUserIndex + 1) };
    }
  }

  if (!convAfterPrep) {
    throw new ConversationNotFoundError(convId);
  }

  /**
   * ①.5 注入快照**在生成之前**固化（skill 按需加载，2026-10-13）。
   *
   * ★ 为什么必须前置而不是"流结束后再写"：`injected.blocks` 的定义是"**本次回答实际注入的内容**"，
   *   若在生成结束后才读配置写快照，用户在这段时间里改了提示词/skill，快照就会记下"第 1 轮没用过
   *   的版本"，此后每轮都按它注入 —— "第一轮"与"快照"从此不一致（challenger 质疑项，已修）。
   * ★ 写后重读会话：让本轮 tool-loop 直接用刚固化的快照，闭环"首轮注入 = 快照"。
   * ★ 失败只记日志、不阻断生成：快照是"少读配置"的优化，缺了也只是按当前配置重建一次。
   */
  try {
    if (!convAfterPrep.injected) {
      await applyInjectionState(scope, convId, {
        snapshot: buildInjectionSnapshot(readPromptConfig(loadConfig()).config),
      });
      const reread = await readConversation(scope, convId);
      if (reread) convAfterPrep = { ...reread, messages: convAfterPrep.messages };
    }
  } catch (err) {
    chatLog(CHAT_LOG_EVENTS.WRITE_FAILED, {
      convId,
      code: CHAT_ERROR_CODES.CHAT_WRITE_FAILED,
      retryable: true,
      detail: `注入快照落盘失败：${err instanceof Error ? err.message : String(err)}`,
    });
  }

  // ── ② 建立 SSE 响应（此后错误只能以事件下发）──
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });

  const t0 = Date.now();
  let content = '';
  let usage: ChatMessage['usage'];
  /**
   * 上下文用量（字符口径，REQ-20261013-001）：取**最后一次** `context` 事件
   * （= 最后一轮的请求基数）。落盘时再加上本轮生成的正文长度 → "此刻会话已占用"。
   */
  let contextChars: number | undefined;
  let contextParts: ContextCharsParts | undefined;
  let finishReason = 'stop';
  let sources: SourceRef[] = [];
  // 走查 #11：检索过程步骤摘要（随 assistant 消息落盘，生成结束后仍可回看）
  let progress: ChatProgressStep[] = [];
  /** 本轮**成功加载**的 skill id（2026-10-13；流结束后并入 `conv.loadedSkillIds`，供后续轮次重放） */
  const loadedSkills: string[] = [];
  /**
   * 本轮用 `/` 斜杠**点名**的 skill id（2026-11-12）。
   *
   * ★ 刻意**不并入** `loadedSkills` ⇒ 不写 `conv.loadedSkillIds`：点名的语义是"仅这一轮"，
   *   写进会话级清单会让一次点名**永久**占用后续所有轮次的上下文，且没有移除 API。
   */
  const forcedSkillIds = effectiveSkillIds;
  const forcedSet = new Set(forcedSkillIds);
  let messageId: string | null = null;
  let abortedFlag = false;
  // 批次 2：最近一次 tool_start 的工具名（tool_end 事件本身不带 name，日志用）
  let lastToolName: string | null = null;
  let streamError: { code: string; error: string; retryable?: boolean } | null = null;
  /**
   * tool-loop 在 `done` 事件里给出的 warning（`tool-rounds-exhausted` / `conversation-too-long`）。
   *
   * ★ 必须透传：路由会用落盘后的真实 `messageId` **重建** `done`，若此处不接住，
   *   tool-loop 的 warning 会被重建过程静默丢弃（前端失去"已达工具轮次上限"的提示依据）。
   */
  let streamWarning: 'tool-rounds-exhausted' | 'conversation-too-long' | undefined;

  try {
    // 引用来源：append-user 用请求传入的；regenerate / edit 从落盘的末条 user 读回
    // （否则「重新生成」会静默丢掉用户此前指定过的上下文）
    const effectiveRefs =
      spec.refs && spec.refs.length > 0 ? spec.refs : convAfterPrep.messages.at(-1)?.refs;
    // 事件引用：append-user 用请求传入的；regenerate / edit 从落盘的末条 user 读回（与 refs 同口径）
    const effectiveEventRefs =
      spec.eventRefs && spec.eventRefs.length > 0 ? spec.eventRefs : convAfterPrep.messages.at(-1)?.eventRefs;
    /*
     * S-02 / 2026-11-30：页面「AI 对话」每轮注入项目规则。
     * 为什么不能套 MCP 的「默认关 + 10 分钟」：服务端每轮重建 system prompt，
     * 历史只重放 user / assistant（`tool-loop::buildUpstreamMessages`），
     * 跳过的轮次模型就真的看不到规则。
     * 规则按物理库存放：视图先展开成成员库；读规则不触发 GC（读路径不写配置）。
     */
    let chatRulesBlock = '';
    try {
      const rulesConfig = spec.config ?? loadConfig();
      chatRulesBlock = buildRulesBlock(
        loadRulesForScopes(rulesConfig, expandViewScopes(rulesConfig, [scope])),
      );
    } catch {
      chatRulesBlock = '';
    }
    /*
     * 关联知识库块（2026-12-02 · REQ-20261201-002）—— **每轮现算**，不进 `conv.injected.blocks`。
     *
     * 为什么不能冻结成首轮快照：关联是运维期可变配置，沿用快照会导致"改了关联，老会话
     * 永远看不到"，与它"候选提示"的定位相悖（用户已拍板 Q1：不冻结）。
     *
     * 为什么放在 `convSystemPrompt` 尾部而非独立 system 块：
     * `tool-loop.ts` 文件头有实测记录 —— 独立 system 块曾被上游误认为"最新的用户输入"。
     *
     * 失败方向：解析异常 → 空串 → 整段不注入，绝不阻断对话（关联是增强项）。
     * 装配逻辑统一走 `resolveAiResources`（与 AI 分析 / 追问 / 沉淀 / MCP 共用一份实现）。
     */
    /*
     * 代码根说明（2026-12-14 · R2/R4）：**只有本轮真的会装配 fs_***（配置开关 + 能力允许）
     * 才注入 —— 否则等于告诉模型"这些目录可读"，它却调不到工具。
     */
    const chatFsExposed = (() => {
      try {
        const pc = readPromptConfig(spec.config ?? loadConfig()).config;
        if (pc.tools.fs_read === false) return false;
      } catch {
        // 配置读不到时按默认（fs_read 默认开）走，与工具面口径一致
      }
      return spec.capabilities === undefined || canUseTool(spec.capabilities, 'fs_read');
    })();
    const aiResources = await resolveAiResources({
      config: spec.config ?? loadConfig(),
      scope,
      authScopes: spec.authScopes ?? null,
      includeCodeRoots: chatFsExposed,
    });
    const scopeLinksBlock = aiResources.scopeLinksBlock;
    const codeRootsBlock = chatFsExposed ? aiResources.codeRootsBlock : '';
    const convSystemPrompt = [chatRulesBlock, scopeLinksBlock, codeRootsBlock, convAfterPrep.systemPrompt]
      .filter((s) => typeof s === 'string' && s.trim().length > 0)
      .join('\n\n');

    const events = runToolLoop({
      scope,
      conv: convAfterPrep,
      userText,
      convSystemPrompt,
      refs: effectiveRefs,
      ...(effectiveEventRefs && effectiveEventRefs.length > 0 ? { eventRefs: effectiveEventRefs } : {}),
      // `/` 点名（2026-11-12）：只影响本轮 system 组，不落 loadedSkillIds
      ...(forcedSkillIds.length > 0 ? { forcedSkillIds } : {}),
      signal: ac.signal,
      capabilities: spec.capabilities,
      ...(spec.authScopes !== undefined ? { authScopes: spec.authScopes } : {}),
    });

    for await (const ev of events) {
      // meta 补 discardedCount（API-12 契约：仅编辑重发时带）
      if (ev.type === 'meta') {
        messageId = ev.messageId;
        writeSseEvent(res, {
          ...ev,
          userMessageId: convAfterPrep.messages.at(-1)?.id,
          ...(discardedCount !== undefined ? { discardedCount } : {}),
        });
        continue;
      }
      if (ev.type === 'context') {
        // 上下文用量（字符口径）：可多次 —— 每轮请求前一次，**取最后一次**为落盘值
        contextChars = ev.chars;
        contextParts = ev.parts;
        writeSseEvent(res, ev);
        continue;
      }
      if (ev.type === 'reasoning') { writeSseEvent(res, ev); continue; }
      if (ev.type === 'content') { content += ev.text; writeSseEvent(res, ev); continue; }
      if (ev.type === 'usage') { usage = { promptTokens: ev.promptTokens, completionTokens: ev.completionTokens, ...(ev.reasoningTokens !== undefined ? { reasoningTokens: ev.reasoningTokens } : {}) }; writeSseEvent(res, ev); continue; }
      if (ev.type === 'sources') { sources = ev.sources; writeSseEvent(res, ev); continue; }
      if (ev.type === 'tool_start') {
        /**
         * 落盘：工具名 + 模式 + **检索词 + 入参摘要**（2026-11-11 变更，推翻原 N22/决策 #13）。
         *
         * ★ 原口径是"只记 name/mode，不落 query/args"（最小化会话文件），实测代价太大：
         *   query/args 只活在流式内存态，刷新或切会话后一律丢失 ⇒ 回看历史时 `ki_search`
         *   的入参只剩 `mode` 一个字段，其余工具连入参区都不渲染，用户无从核对"AI 到底调了什么"。
         *   原理由「用户问题已在 user 消息里」对 query 也不成立 —— query 是模型改写后的检索词，
         *   与原始提问不是一回事。
         *
         * · 体积仍受控：`args` 是 describe 摘要（大字段已排除、字符串值 ≤60 字符），
         *   query 按 CHAT_PROGRESS_QUERY_MAX 截断；
         * · afterChars = 此刻已发出的正文长度 → 前端据此把调用痕迹插在"哪句话之后"（interleave 锚点）。
         */
        lastToolName = ev.name;
        progress.push(toProgressStartStep(ev, content.length));
        writeSseEvent(res, ev);
        continue;
      }
      if (ev.type === 'tool_end') {
        // ★ 必打事件 ② 工具调用异常（§1.3）：检索/工具执行失败时落日志
        if (ev.error !== undefined) {
          chatLog(CHAT_LOG_EVENTS.TOOL_ERROR, {
            convId, msgId: messageId ?? undefined,
            tool: lastToolName ?? undefined,
            code: 'TOOL_ERROR',
            detail: ev.error,
          });
        }
        progress.push({
          phase: 'end',
          hits: ev.hits,
          ...(ev.response ? { response: ev.response } : {}),
          durationMs: ev.durationMs,
          afterChars: content.length,
          ...(ev.error !== undefined ? { error: ev.error } : {}),
        });
        writeSseEvent(res, ev);
        continue;
      }
      if (ev.type === 'skill') {
        /**
         * skill 按需加载（2026-10-13）：**单事件 → 一条 `phase:'end'` 步骤**（`kind:'skill'`）。
         *
         * · 落盘口径与工具步骤同级：只记 id / 名称 / 描述 / 正文字符数 / 锚点，不落正文
         *   （正文是用户在配置里写的规则文本，且随时可从配置再取；落盘只会撑大会话文件）；
         * · 失败与"重复加载"同样落一条步骤 —— 用户要看到的是"AI 试图加载过什么"，
         *   失败也必须有可见原因（不得静默丢弃）。
         */
        progress.push({
          phase: 'end',
          kind: 'skill',
          name: ev.name,
          skillId: ev.id,
          skillDescription: ev.description,
          chars: ev.chars,
          afterChars: content.length,
          ...(ev.alreadyLoaded === true ? { alreadyLoaded: true } : {}),
          ...(ev.error !== undefined ? { error: ev.error } : {}),
        });
        if (!ev.error && ev.alreadyLoaded !== true && ev.id && !loadedSkills.includes(ev.id) && !forcedSet.has(ev.id)) {
          loadedSkills.push(ev.id);
        }
        writeSseEvent(res, ev);
        continue;
      }
      if (ev.type === 'degraded') {
        // ★ 必打事件 ④ 检索降级触发（§1.3）：三类 reason
        chatLog(CHAT_LOG_EVENTS.RETRIEVAL_DEGRADED, {
          convId, msgId: messageId ?? undefined,
          reason: ev.reason,
          code: ev.reason.toUpperCase().replace(/-/g, '_'),
          detail: ev.message,
        }, 'info');
        writeSseEvent(res, ev);
        continue;
      }
      if (ev.type === 'aborted') { abortedFlag = true; break; }
      if (ev.type === 'error') {
        streamError = { code: ev.code, error: ev.error, ...(ev.retryable !== undefined ? { retryable: ev.retryable } : {}) };
        // ★ 必打事件 ① 上游调用失败（§1.3）：原文仅入 daemon 日志，不回传浏览器
        chatLog(CHAT_LOG_EVENTS.UPSTREAM_ERROR, {
          convId, msgId: messageId ?? undefined,
          code: ev.code,
          retryable: ev.retryable,
          detail: ev.error,
        });
        break;
      }
      if (ev.type === 'done') {
        finishReason = ev.finishReason;
        if (ev.sources && ev.sources.length > 0) sources = ev.sources;
        // ★ 接住 tool-loop 的 warning，供落盘后重建 done 时透传（见 streamWarning 声明）
        streamWarning = ev.warning;
        break;
      }
    }
  } catch (err) {
    if (ac.signal.aborted) {
      abortedFlag = true;
    } else {
      streamError = mapThrowToStreamError(err);
      // ★ 必打事件 ① 上游调用失败（§1.3）：异常路径同样落日志
      //   上游 HTTP 状态若在错误对象上则一并记录（契约要求"含 HTTP 状态"）
      const status = (err as { status?: number; httpStatus?: number });
      chatLog(CHAT_LOG_EVENTS.UPSTREAM_ERROR, {
        convId, msgId: messageId ?? undefined,
        code: streamError.code,
        retryable: streamError.retryable,
        ...(typeof status.status === 'number' ? { status: status.status }
          : typeof status.httpStatus === 'number' ? { status: status.httpStatus } : {}),
        detail: err instanceof Error ? err.message : String(err),
      });
    }
  }

  const totalMs = Date.now() - t0;

  // 落盘口径（REQ-20261013-001）：最后一次 `context`（**本轮请求基数**）+ 本轮正文长度
  // = "此刻会话已占用"（下一轮请求的历史规模近似）。截断式/无 context 事件时为 undefined。
  const persistedContextChars = contextChars !== undefined ? contextChars + content.length : undefined;
  const persistedContextParts = contextParts !== undefined
    ? { ...contextParts, assistant: contextParts.assistant + content.length }
    : undefined;

  // ── ③ 已加载 skill 落盘（skill 按需加载，2026-10-13）──
  //
  // · 快照已在 ①.5 前置固化（保证"首轮注入 = 快照"），这里只补**本轮加载的 skill id**；
  // · 追加去重，供后续轮次重放（不重放模型会反复调用 `use_skill`，既费轮次又让时间线噪音化）；
  // · 独立锁段、独立 try：它是元数据更新，失败只记日志，不能拖垮本轮回答的落盘与事件序。
  if (loadedSkills.length > 0) {
    try {
      await applyInjectionState(scope, convId, { addLoadedSkillIds: loadedSkills });
    } catch (err) {
      chatLog(CHAT_LOG_EVENTS.WRITE_FAILED, {
        convId,
        msgId: messageId ?? undefined,
        code: CHAT_ERROR_CODES.CHAT_WRITE_FAILED,
        retryable: true,
        detail: `已加载 skill 落盘失败：${err instanceof Error ? err.message : String(err)}`,
      });
    }
  }

  // ── ④ 锁内落 assistant ──
  try {
    if (streamError) {
      writeSseEvent(res, { type: 'error', code: streamError.code, error: streamError.error, ...(streamError.retryable !== undefined ? { retryable: streamError.retryable } : {}) });
    } else if (abortedFlag) {
      // 中止：**content 为空则不落盘**（避免空气泡污染会话与列表预览，S02 §5）
      if (content.trim().length > 0) {
        const partial = buildAssistantMessage({
          content, sources, usage, finishReason: 'aborted', aborted: true, totalMs, progress,
          contextChars: persistedContextChars, contextParts: persistedContextParts,
        });
        const saved = replaceAnswer
          ? await replaceLastAssistant(scope, convId, partial)
          : await appendMessage(scope, convId, partial);
        const savedId = saved.messages.at(-1)?.id ?? messageId ?? '';
        writeSseEvent(res, { type: 'aborted', messageId: savedId });
      } else {
        writeSseEvent(res, { type: 'aborted', messageId: messageId ?? '' });
      }
    } else if (content.length > 0) {
      // ★ 实现细节 c 的落地：重新生成要**替换**最后一条 assistant（messageCount 不变，R23）
      const convNow = await readConversation(scope, convId);
      if (!convNow) throw new ConversationNotFoundError(convId);

      const assistant = buildAssistantMessage({
        content, sources, usage, finishReason, aborted: false, totalMs, progress,
        contextChars: persistedContextChars, contextParts: persistedContextParts,
      });
      // ★ 只有「重新生成」才替换最后一条 assistant。
      //
      //   · regenerate：会话尾部是 […, u, a]，语义是"替换 a" → messageCount 不变（R23）
      //   · edit：前置写 `truncateAfterAndEdit` 已把尾部截断为 […, u']（末条是 user）。
      //     若此处仍走 `replaceLastAssistant`，它会从**更早那条 assistant**（如 a1）起
      //     截断到末尾 → 把刚保留的 u' 一并删除（P0：用户消息静默消失，实测 [u1,a1,u2] → [u1,a2]）
      //     → **必须 append**。
      const saved = replaceAnswer
        ? await replaceLastAssistant(scope, convId, assistant)
        : await appendMessage(scope, convId, assistant);

      const savedId = saved.messages.at(-1)?.id ?? messageId ?? '';
      const tooLong = saved.messages.length > CONVERSATION_TOO_LONG;
      // ★ 优先透传 tool-loop 的 warning（它已按"轮次耗尽 > 会话过长"排优先级）；
      //   路由自身只补一层"按落盘后真实条数判定"的会话过长兜底。
      const warning = streamWarning ?? (tooLong ? ('conversation-too-long' as const) : undefined);
      writeSseEvent(res, {
        type: 'done',
        messageId: savedId,
        finishReason,
        sources,
        ...(warning ? { warning } : {}),
      });
    } else {
      // 空终答：不落 assistant（避免空消息）；仍以 done 收尾保证事件序完整
      writeSseEvent(res, { type: 'done', messageId: '', finishReason, sources: [] });
    }
  } catch (err) {
    // 落盘失败：只能以事件下发（HTTP 已 200）
    writeSseEvent(res, {
      type: 'error',
      code: CHAT_ERROR_CODES.CHAT_WRITE_FAILED,
      error: '会话写入失败',
      retryable: true,
    });
    // ★ 必打事件 ③ 会话落盘失败（§1.3）；detail 经脱敏+截断（兜底防正文/片段外泄）
    chatLog(CHAT_LOG_EVENTS.WRITE_FAILED, {
      convId,
      msgId: messageId ?? undefined,
      code: CHAT_ERROR_CODES.CHAT_WRITE_FAILED,
      retryable: true,
      detail: err instanceof Error ? err.message : String(err),
    });
  }

  res.end();
  } finally {
    // 包含前置落盘失败、客户端断开等退出路径。
    res.off('close', onResponseClose);
    generating.delete(convId);
  }
}

/** 组装 assistant 消息（落盘形态） */
function buildAssistantMessage(p: {
  content: string;
  sources: SourceRef[];
  usage?: ChatMessage['usage'];
  finishReason: string;
  aborted: boolean;
  totalMs: number;
  /** 检索过程步骤摘要（走查 #11；为空则不落该字段） */
  progress?: ChatProgressStep[];
  /** 上下文字符用量（REQ-20261013-001；缺失则不落该字段，旧会话无此键） */
  contextChars?: number;
  contextParts?: ContextCharsParts;
}): ChatMessage {
  const msg: ChatMessage = {
    id: '',
    role: 'assistant',
    content: p.content,
    at: new Date().toISOString(),
    finishReason: p.finishReason,
    timing: { ttfbMs: null, firstContentMs: null, totalMs: p.totalMs },
  };
  if (p.aborted) msg.aborted = true;
  if (p.usage) msg.usage = p.usage;
  if (p.contextChars !== undefined) msg.contextChars = p.contextChars;
  if (p.contextParts !== undefined) msg.contextParts = p.contextParts;
  // 走查 #11：检索过程随消息落盘（无步骤则不落该字段，与 sources 的约定一致）
  if (p.progress && p.progress.length > 0) msg.progress = p.progress;
  // ★ N22：只落投影后的引用（无来源则不落该字段，与 SSE 语义一致）
  if (p.sources.length > 0) msg.sources = p.sources;
  return msg;
}

/**
 * `tool_start` 事件 → 落盘用的进度步骤。
 *
 * 单列成函数是为了**可单测**：落盘口径（query 截断、args 原样透传、afterChars 锚点）
 * 直接跑测试，不必拉起整条 SSE 流。口径说明见调用处的块注释。
 */
export function toProgressStartStep(
  ev: Extract<ChatEvent, { type: 'tool_start' }>,
  afterChars: number,
): ChatProgressStep {
  return {
    phase: 'start',
    name: ev.name,
    // 键只在该工具真有这个参数时才出现 —— 前端一律按「键是否存在」分支渲染，
    // 写 `mode: undefined` 会造出一个"存在但为空"的键，语义上更容易误判
    ...(ev.mode !== undefined ? { mode: ev.mode } : {}),
    ...(ev.query !== undefined ? { query: capProgressQuery(ev.query) } : {}),
    ...(ev.args !== undefined ? { args: ev.args } : {}),
    afterChars,
  };
}

/**
 * 落盘前截断检索词（`CHAT_PROGRESS_QUERY_MAX`）。
 *
 * 正常路径下 `tool-loop` 发出 `tool_start` 时已截过（流式与落盘必须同一份值），
 * 这里保留为**幂等兜底**：拦住任何绕过 guard 的调用方（如后续新增的事件来源）。
 */
function capProgressQuery(query: string): string {
  return query.length > CHAT_PROGRESS_QUERY_MAX ? `${query.slice(0, CHAT_PROGRESS_QUERY_MAX)}…` : query;
}

/** 把内部 throw 映射为 SSE error 事件的 code/retryable */
function mapThrowToStreamError(err: unknown): { code: string; error: string; retryable?: boolean } {
  const name = (err as Error)?.name ?? '';
  const message = (err as Error)?.message ?? String(err);
  if (name === 'LlmTimeoutError') return { code: CHAT_ERROR_CODES.LLM_TIMEOUT, error: message, retryable: true };
  if (name === 'ChatDisabledError') return { code: CHAT_ERROR_CODES.CHAT_DISABLED, error: message, retryable: false };
  if (name === 'LlmUpstreamError') {
    const retryable = (err as { retryable?: boolean }).retryable === true;
    return { code: CHAT_ERROR_CODES.LLM_UPSTREAM_ERROR, error: message, retryable };
  }
  if (name === 'ConversationNotFoundError') return { code: 'conversation-gone', error: '会话已不存在', retryable: false };
  if (name === 'ChatWriteFailedError') return { code: CHAT_ERROR_CODES.CHAT_WRITE_FAILED, error: message, retryable: true };
  return { code: CHAT_ERROR_CODES.LLM_UPSTREAM_ERROR, error: message, retryable: true };
}

/** 单帧 SSE 写出（`data: {...}\n\n`，**不使用 SSE `event:` 字段**） */
function writeSseEvent(res: ServerResponse, ev: ChatEvent | Record<string, unknown>): void {
  if (res.writableEnded || res.destroyed) return;
  try {
    res.write(`data: ${JSON.stringify(ev)}\n\n`);
  } catch {
    // 客户端已断开：忽略写失败（生成由 abort 信号收尾）
  }
}

// ─────────────────────────────────────────────────────────────
// SSE 写出（三个生成类接口共用，**唯一实现点**）
// ─────────────────────────────────────────────────────────────

/**
 * 把 `ChatEvent` 事件流转写为 SSE 响应。
 *
 * · 头：`Content-Type: text/event-stream; charset=utf-8`、`Cache-Control: no-cache, no-transform`、
 *   `X-Accel-Buffering: no`
 * · 帧格式：`data: {"type":...}\n\n`（**不使用 SSE `event:` 字段**，前端按 `data.type` 分派）
 * · 契约：**只转发不重排**；`meta` 必须是首帧
 */
export async function writeSseStream(res: ServerResponse, events: AsyncIterable<unknown>): Promise<void> {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  try {
    for await (const ev of events) {
      if (res.writableEnded || res.destroyed) break;
      res.write(`data: ${JSON.stringify(ev)}\n\n`);
    }
  } finally {
    if (!res.writableEnded) res.end();
  }
}

// ─────────────────────────────────────────────────────────────
// 生成中的会话登记（供 P5 与外部观测）
// ─────────────────────────────────────────────────────────────

/** 标记会话进入/退出生成态（P5 用；生成期间不持会话锁） */
export function markGenerating(convId: string, on: boolean): void {
  if (on) generating.add(convId);
  else generating.delete(convId);
}

/** 当前是否有会话正在生成（测试与观测用） */
export function isGenerating(convId: string): boolean {
  return generating.has(convId);
}
