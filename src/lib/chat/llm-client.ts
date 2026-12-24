/**
 * LLM 客户端（S-01 + §9 v2）
 *
 * ═══ 通用语义契约 ═══
 * · 前置：`config.llm` 就绪（`resolveLlmStatus().enabled === true`），否则抛 `ChatDisabledError`
 * · 出参分流：`reasoning_content` → `reasoning` 事件（**仅转发**）；`content` → `content`；`usage` → `usage`
 * · ★ **不变量**：`reasoning` 永不进入 `messages`（N12）——实测单次思考可达 2635 字，
 *   误回传同时放大成本与延迟，并诱导模型复述自己的推理
 * · 空值：上游缺 `reasoning_content` 字段 → 按普通流处理（**不视为异常**，避免误伤非 reasoning 模型）
 * · 错误：上游 4xx/5xx、SSE/JSON 显式错误、无终态 EOF → `LlmUpstreamError`；连续 >10 块 JSON 解析失败 → 同上
 * · 超时：双层 —— `firstByteTimeoutMs` 只约束"建立连接并收到首个 chunk"；
 *   `requestTimeoutMs` 约束整体（**不约束工具轮次**，工具预算见 tool-loop）
 * · 中止：接受 `AbortSignal`；中止后**返回已累积内容**，由调用方落盘为 `aborted:true`
 * · 幂等：非幂等（每次调用都是一次上游请求）
 * · 副作用：仅出网到用户自配的上游；不落盘、不改本地状态
 *
 * ═══ v2 增量（D13）═══
 * · 支持 `tools` 参数透传；**无 `tools` 时行为与 v1 完全一致**（回归点）
 * · 流式 `delta.tool_calls` 必须**按 `index` 累积拼接**（首块给 id/name，后续块给 arguments 片段）
 *   —— 这是流式 function calling 的标准陷阱，**不可用"最后一块覆盖"的写法**
 * · 识别"tools not supported"类上游错误 → 抛 `ToolsUnsupportedError`（供预检索降级分支捕获）
 *
 * @see design/S01_模型配置与后端chat代理_DESIGN.md §9
 */

import type { ChatConfigOk, RetrievalMode } from './chat-contract.js';
import { CHAT_BUDGET } from './chat-contract.js';
import { ASK_MAX_ROUNDS_DEFAULT, ASK_SESSION_TTL_DEFAULT_MS } from './ask/ask-contract.js';
import { loadConfig, type KiConfig } from '../config.js';
import { readPromptConfig, resolveEffectiveLlm, type PromptConfig } from './prompt-config.js';

// ─────────────────────────────────────────────────────────────
// 配置状态
// ─────────────────────────────────────────────────────────────

/** 工具轮次上限（**SSOT = `chat-contract.ts` 的 `CHAT_BUDGET.maxToolRounds`**，此处仅再导出） */
export { CHAT_BUDGET as LLM_BUDGET } from './chat-contract.js';

export interface LlmStatus {
  enabled: boolean;
  model: string | null;
  baseURLHost: string | null;
  requestTimeoutMs: number | null;
  reason: string | null;
  code: string | null;
  /** 决定走【工具路径】还是【预检索降级路径】；**不决定能否检索** */
  supportsTools: boolean;
  /** = `!ackRequired`（与 supportsTools 正交） */
  retrievalEnabled: boolean;
  ackRequired: boolean;
  maxToolRounds: number;
  /**
   * 是否支持读图（`llm.supportsImages`，**手填开关**，D11 不做自动探测）。
   * 可选：分析 / 追问等既有构造点不必补（缺省 = 不支持）。
   */
  supportsImages?: boolean;
  /** 单图字节上限（`llm.maxImageBytes`，缺省 4MB） */
  maxImageBytes?: number;
  /** 单消息张数上限（`llm.maxImagesPerMessage`，缺省 4） */
  maxImagesPerMessage?: number;
  /**
   * 上下文上限的**部署默认**（**字符数**，取自 `config.yaml` 的 `llm.contextChars`，缺省 1000K）。
   *
   * ⚠️ REQ-20261014-001 起：这是三级优先链的**第二级**，**不是最终生效值** ——
   * 对话配置层可存用户覆盖值，生效值由 `handleConfigGet` 组装（`覆盖 ?? 本值`）。
   */
  contextChars: number;
  /**
   * `ki_ask` 单次问答的**内层工具轮次上限**（取 `llm.askMaxRounds`，缺省 6，范围 1~12）。
   *
   * ⚠️ 与 `maxToolRounds`（对话链路，恒 `Infinity`）**互不影响**：
   *    后者是"页面聊多久都行"，前者是"一次 MCP 调用必须在客户端 60s 内返回"。
   */
  askMaxRounds: number;
  /** 短会话**滑动** TTL（毫秒，缺省 600000 = 10 分钟）—— 二期 S-03 */
  askSessionTtlMs: number;
}

/** v2 默认预算（SSOT = chat-contract 的 CHAT_BUDGET；此处只取所需两项，避免循环 import 语义混淆） */
const DEFAULT_REQUEST_TIMEOUT_MS = 300_000;
const DEFAULT_FIRST_BYTE_TIMEOUT_MS = 30_000;
/**
 * 流内「静默」超时（2026-11-20）：**已经收到过数据之后**，超过这么久没有任何 chunk 就主动中断。
 *
 * 为什么需要第三层：首块超时只覆盖「一个字节都没来」，整体超时要等满 5 分钟。
 * 上游在思考中途挂住（连接不断、心跳不出、也没有 reasoning chunk）时，前两层都拦不住 ——
 * 用户看到的就是「一直显示正在思考」，点停止也只是在等一个永不到来的收尾。
 * 60s 是经验值：正常的思考流会持续吐 reasoning 片段，真的静默 60s 基本可以判定卡死。
 */
const DEFAULT_IDLE_TIMEOUT_MS = 60_000;
/**
 * 工具轮次上限（2026-09-30 用户裁决**取消约束**：一句一检的长节奏不该被"已达检索轮次上限"截断）。
 * Infinity → tool-loop 的 reachedLimit 恒 false，「拿掉 tools 再调一次」分支与
 * `tool-rounds-exhausted` warning 均不再触发；循环仍受模型自然停手 / 用户中止 / 超时保护。
 */
const DEFAULT_MAX_TOOL_ROUNDS = Number.POSITIVE_INFINITY;

/**
 * 供后端自动触发安装桥（`mcp-http.ts`）读取「当前 LLM 是否已配置」（REQ-20261224-002）。
 *
 * 与运行时门禁同源（`resolveLlmStatus().enabled`），同一次 `readPromptConfig` 快照喂给判定避免重复读盘；
 * 缓存新鲜度：同链路先于它执行的 `enabled` 回调已调 `invalidateConfigFreshness()` 并重读（只失效 mtime、
 * 不清 `_configLoadIssue`），这里直接读同一缓存快照，避免二次解析及两次读盘之间配置漂移；单独调用时
 * `loadConfig` 自身的 mtime 检测也会感知文件改动。读取异常 fail-open 返回 true。
 */
export function readLlmReadyFromConfig(loadImpl: typeof loadConfig = loadConfig): boolean {
  try {
    const cfg = loadImpl();
    return resolveLlmStatus(cfg, cfg._configPath ?? '', readPromptConfig(cfg).config).enabled;
  } catch {
    return true;
  }
}

/** 未就绪时的统一形状（v2 字段仍需返回，前端据以统一渲染禁用态） */
function notReady(reason: string, maxToolRounds = DEFAULT_MAX_TOOL_ROUNDS): LlmStatus {
  return {
    enabled: false,
    model: null,
    baseURLHost: null,
    requestTimeoutMs: null,
    reason,
    code: 'CHAT_DISABLED',
    supportsTools: false,
    retrievalEnabled: false,
    ackRequired: false,
    maxToolRounds,
    // 未就绪也给出上限：面板仍可显示"已用多少"，只是不能生成
    contextChars: CHAT_BUDGET.defaultContextChars,
    askMaxRounds: ASK_MAX_ROUNDS_DEFAULT,
    askSessionTtlMs: ASK_SESSION_TTL_DEFAULT_MS,
  };
}

/**
 * 解析 `config.llm` 就绪状态（**不缓存** —— 配置热更新后下次请求即生效）。
 *
 * · `enabled:false` 时 `reason` 为人话、`code` 为 `CHAT_DISABLED`
 * · 只暴露 host，**绝不回传 apiKey 或完整 URL 路径**
 *
 * ⚠️ `apiKey` 已在 `config.ts::parseAndExpand` 预解析（支持 `${ENV}`），此处不再重复解析 ——
 *    避免两处解析规则漂移（S01 §3 的"为什么这样写"末条）。
 */
export function resolveLlmStatus(
  cfg: unknown,
  configPath: string,
  promptCfg?: PromptConfig | null,
): LlmStatus {
  void configPath;
  // ⚠️ 会读盘：未传 `promptCfg` 时 `resolveEffectiveLlm` 要自己读 prompt-config.json 并全量归一化。
  //    同一条请求链路里已经读过配置的调用方（tool-loop / compaction / config GET）**必须把它传进来**，
  //    否则一次消息要重复读盘 2-3 次，且两次之间文件被保存会拿到不一致的 status 与 llm。
  // 有效 llm = 启用中的界面模型（prompt-config 的 shared.models + activeModelId）→ config.yaml llm 段 → 未配置
  // （统一入口 `resolveEffectiveLlm`；不要在调用方各写一份合并逻辑）
  const llm = resolveEffectiveLlm(cfg as KiConfig | undefined, promptCfg);

  if (!llm?.baseURL || !llm?.model || !llm?.apiKey) {
    return notReady('未配置模型：请在配置文件的 llm 段填写 baseURL / model / apiKey');
  }

  let host: string;
  try {
    host = new URL(llm.baseURL).host;
  } catch {
    return notReady(`baseURL 不是合法 URL：${llm.baseURL}`);
  }

  const supportsTools = llm.supportsTools ?? true;   // T10：默认开（不支持时降级，不是禁用）
  const ackRequired = llm.kbDisclosureAck !== true;  // T12：未确认 → 阻塞发送

  return {
    enabled: true,
    model: llm.model,
    baseURLHost: host,
    requestTimeoutMs: llm.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
    reason: null,
    code: null,
    supportsTools,
    retrievalEnabled: !ackRequired,   // ★ 确认后即可检索（工具路径或预检索降级路径）
    ackRequired,
    maxToolRounds: DEFAULT_MAX_TOOL_ROUNDS,
    contextChars: llm.contextChars ?? CHAT_BUDGET.defaultContextChars,
    askMaxRounds: llm.askMaxRounds ?? ASK_MAX_ROUNDS_DEFAULT,
    askSessionTtlMs: llm.askSessionTtlMs ?? ASK_SESSION_TTL_DEFAULT_MS,
    // 图片能力（REQ-20261123-006）：前端据此决定入口可用性与张数提示
    supportsImages: llm.supportsImages === true,
    maxImageBytes: llm.maxImageBytes ?? CHAT_BUDGET.maxImageBytes,
    maxImagesPerMessage: llm.maxImagesPerMessage ?? CHAT_BUDGET.maxImagesPerMessage,
  };
}

/** 组装 API-01 的响应（含 4 个 v2 字段） */
export function toChatConfigOk(status: LlmStatus, configPath: string): ChatConfigOk {
  return {
    ok: true,
    enabled: status.enabled,
    model: status.model,
    baseURLHost: status.baseURLHost,
    configPath,
    requestTimeoutMs: status.requestTimeoutMs,
    reason: status.reason,
    code: status.code,
    supportsTools: status.supportsTools,
    retrievalEnabled: status.retrievalEnabled,
    ackRequired: status.ackRequired,
    maxToolRounds: status.maxToolRounds,
    contextChars: status.contextChars,
    supportsImages: status.supportsImages === true,
    maxImageBytes: status.maxImageBytes ?? CHAT_BUDGET.maxImageBytes,
    maxImagesPerMessage: status.maxImagesPerMessage ?? CHAT_BUDGET.maxImagesPerMessage,
  };
}

// ─────────────────────────────────────────────────────────────
// 流式调用
// ─────────────────────────────────────────────────────────────

/**
 * 上游消息 content 的分片（OpenAI 多模态形态，REQ-20261123-008 B2）。
 *
 * 只有两类：常规文本与 `data:` URI 内联图片。
 *
 * ★ 数组形态**只出现在工具消息**上（`ki_get_image` 的返回）。
 *   · system 块、历史消息、本轮 user 仍是 `string`；
 *   · 历史轮次不重建图片 —— `conv.messages` 只落字符串，所以「历史只带最近 1 次带图结果」
 *     在跨轮场景**天然成立**；同一生成内的多轮工具循环才需要显式降级（B4 的 `demoteOldImages`）。
 *
 * ★ 为什么内联 `data:` 而不是 http URL：图在本机 KB 目录里，`127.0.0.1` 模型侧取不到，
 *   且把内部地址发给上游也不合适（详见 DESIGN §D4 与实测 C1）。
 */
export type ChatContentPart =
  | { type: 'text'; text: string }
  | { type: 'image_url'; image_url: { url: string } };

/** 上游消息（**只含 `content`**，不含 reasoning） */
export interface ChatTurn {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string | ChatContentPart[];
  /** 仅 assistant 且本轮发起了工具调用时存在 */
  tool_calls?: Array<{ id: string; type: 'function'; function: { name: string; arguments: string } }>;
  /** 仅 role=tool */
  tool_call_id?: string;
}

/** 工具定义（OpenAI function-calling 格式；实际 schema 见 retrieval-skill.ts） */
export interface ToolDef {
  type: 'function';
  function: { name: string; description: string; parameters: Record<string, unknown> };
}

export type LlmStreamPart =
  | { type: 'reasoning'; text: string }
  | { type: 'content'; text: string }
  | { type: 'usage'; promptTokens: number; completionTokens: number; reasoningTokens?: number }
  /** 回合结束时产出，供 tool-loop 消费 */
  | { type: 'tool_calls'; calls: Array<{ id: string; name: string; arguments: string }> }
  | { type: 'done'; finishReason: string };

export interface StreamChatOptions {
  tools?: ToolDef[];
  signal?: AbortSignal;
  /** 覆盖配置中的超时（测试用） */
  requestTimeoutMs?: number;
  firstByteTimeoutMs?: number;
  /** 流内静默超时（默认为 60s）：收到过数据后，超过这么久没有任何 chunk 就中断 */
  idleTimeoutMs?: number;
  /** 调用方注入的配置（缺省由参数直接给出；tool-loop 从会话上下文传入） */
  llm?: {
    baseURL: string; apiKey: string; model: string; temperature?: number; maxTokens?: number;
    /**
     * 思考级别（REQ-20261016-001）：OpenAI 通用协议**顶层** `reasoning_effort`，纯透传。
     * **`undefined` = 不下发该键**（未配置时的默认行为与改造前逐字节一致 —— 回归点）。
     */
    reasoningEffort?: string;
  };
}

/** 连续 JSON 解析失败超过该值即中断（S01 §5） */
const MAX_PARSE_FAILURES = 10;

/** 上游工具不支持类错误的识别（宽松匹配，避免漏判导致降级路径失效） */
function looksLikeToolsUnsupported(status: number, body: string): boolean {
  if (status < 400 || status >= 500) return false;
  const b = body.toLowerCase();
  // ★ REQ-20261016-001（设计 §4.7）：文案提及思考级别时**不得**判为"工具不支持" ——
  //   某些网关把未知参数一并列出（如 "unknown parameters: tools, reasoning_effort"），
  //   误判会走进"去掉 tools 再试一次"的降级路径，但档位仍在 ⇒ 再失败且提示指向错误方向。
  if (/reasoning[_ ]effort/.test(b)) return false;
  if (!b.includes('tool') && !b.includes('function')) return false;
  return (
    b.includes('not support') ||
    b.includes('unsupported') ||
    b.includes('does not support') ||
    b.includes('is not available') ||
    b.includes('unknown parameter') ||
    b.includes('invalid parameter') ||
    b.includes('unrecognized')
  );
}

/** 解析上游错误码 → 本地错误类型映射（S01 §5） */
function mapUpstreamError(status: number, body: string, reasoningEffort?: string): Error {
  if (status === 429) return new LlmUpstreamError(`上游限流（HTTP 429）：${truncate(body, 200)}`, true);
  if (status === 401 || status === 403) {
    return new LlmUpstreamError(`上游凭据无效（HTTP ${status}）：${truncate(body, 200)}（提示：凭据无效）`, false);
  }
  // ★ REQ-20261016-001（设计 §4.7 · R7）：本次请求携带了思考级别且上游判 4xx ⇒ 给出可操作出路。
  //   动机：D5 决定"纯透传、不加适配开关"，换模型/网关后上游可能直接 400，
  //   用户面对原始报错无从下手 —— 这条提示是唯一的可恢复路径（N8：面板可一键改回"不传"）。
  const effortHint = (status >= 400 && status < 500 && reasoningEffort !== undefined)
    ? '（提示：若该模型不支持思考级别，请在对话配置中把「思考级别」恢复默认（即不传），或修正 config.yaml 的 llm.reasoningEffort / llm.reasoningEfforts）'
    : '';
  return new LlmUpstreamError(`上游异常（HTTP ${status}）：${truncate(body, 200)}${effortHint}`, status >= 500);
}

function truncate(s: string, n: number): string {
  return s.length > n ? `${s.slice(0, n)}…` : s;
}

/**
 * 调用 `${baseURL}/chat/completions`（`stream:true`, `stream_options.include_usage`），
 * 逐块解析上游 SSE 并产出归一化分片。
 *
 * **实现要点**：`delta.tool_calls` 按 `index` 累积（见文件头 v2 增量第 2 条）。
 */
export async function* streamChat(
  messages: ChatTurn[],
  opts?: StreamChatOptions,
): AsyncGenerator<LlmStreamPart> {
  const llm = opts?.llm;
  if (!llm?.baseURL || !llm?.apiKey || !llm?.model) {
    throw new ChatDisabledError('未配置模型：请在配置文件的 llm 段填写 baseURL / model / apiKey');
  }

  const overallMs = opts?.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  const firstByteMs = opts?.firstByteTimeoutMs ?? DEFAULT_FIRST_BYTE_TIMEOUT_MS;
  const idleMs = opts?.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;

  // 中止：外部 signal 与本地超时 controller 联动
  const local = new AbortController();
  const onExternalAbort = (): void => local.abort();
  if (opts?.signal) {
    if (opts.signal.aborted) local.abort();
    else opts.signal.addEventListener('abort', onExternalAbort, { once: true });
  }

  let firstByteTimer: NodeJS.Timeout | undefined;
  let overallTimer: NodeJS.Timeout | undefined;
  let idleTimer: NodeJS.Timeout | undefined;
  let timedOut: 'first-byte' | 'overall' | 'idle' | null = null;
  let sawFirstChunk = false;

  const clearTimers = (): void => {
    if (firstByteTimer) clearTimeout(firstByteTimer);
    if (overallTimer) clearTimeout(overallTimer);
    if (idleTimer) clearTimeout(idleTimer);
    firstByteTimer = undefined;
    overallTimer = undefined;
    idleTimer = undefined;
  };

  /**
   * 重置「静默」计时：每收到一块上游数据就重置。
   * 只有**一个 chunk 都不来**才会触发 —— 正常的思考流会持续吐 reasoning 片段，不受影响。
   */
  const bumpIdle = (): void => {
    if (!(idleMs > 0)) return;
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      timedOut = 'idle';
      local.abort();
    }, idleMs);
  };

  firstByteTimer = setTimeout(() => {
    if (!sawFirstChunk) {
      timedOut = 'first-byte';
      local.abort();
    }
  }, firstByteMs);
  overallTimer = setTimeout(() => {
    timedOut = 'overall';
    local.abort();
  }, overallMs);

  const body: Record<string, unknown> = {
    model: llm.model,
    messages: messages.map((m) => {
      // ★ reasoning 隔离（N12）：只挑白名单字段，绝不透传任何思考内容
      const out: Record<string, unknown> = { role: m.role, content: m.content };
      if (m.tool_calls) out.tool_calls = m.tool_calls;
      if (m.tool_call_id) out.tool_call_id = m.tool_call_id;
      return out;
    }),
    stream: true,
    stream_options: { include_usage: true },
  };
  if (opts?.tools && opts.tools.length > 0) body.tools = opts.tools;
  if (llm.temperature !== undefined) body.temperature = llm.temperature;
  if (llm.maxTokens !== undefined) body.max_tokens = llm.maxTokens;
  // ★ 思考级别（REQ-20261016-001 · D5 通用协议）：仅在配置了档位时出现 —— 未配置时该**键不得存在**
  if (llm.reasoningEffort !== undefined) body.reasoning_effort = llm.reasoningEffort;
  // ⚠️ 不传 max_tokens 是默认行为（S01 §3：该上游 reasoning token 与 max_tokens 关系不确定）

  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  /** tool_calls 只在正常结束或用户中止时交给调用方；错误流不执行半截工具。 */
  const toolAcc = new Map<number, { id: string; name: string; arguments: string }>();
  let finishReason = 'stop';
  let sawTerminal = false;
  const usageState: { value: { promptTokens: number; completionTokens: number; reasoningTokens?: number } | null } = { value: null };
  const markFirstChunk = (): void => {
    if (sawFirstChunk) return;
    sawFirstChunk = true;
    if (firstByteTimer) clearTimeout(firstByteTimer);
    firstByteTimer = undefined;
    bumpIdle(); // 首块到手 → 交给「静默」保护接力
  };

  try {
    const resp = await fetch(`${llm.baseURL.replace(/\/+$/, '')}/chat/completions`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${llm.apiKey}`,
        'Content-Type': 'application/json',
        Accept: 'text/event-stream',
      },
      body: JSON.stringify(body),
      signal: local.signal,
    });
    if (!resp.body) throw new LlmUpstreamError('上游未返回流式响应体', true);
    reader = resp.body.getReader();

    // 错误正文同样受整体/首块超时和外部中止保护，且不无限读取错误页面。
    if (!resp.ok || /application\/(?:[\w.+-]*\+)?json/i.test(resp.headers.get('content-type') ?? '')) {
      const text = await readBoundedErrorBody(reader, markFirstChunk);
      if (looksLikeToolsUnsupported(resp.ok ? 400 : resp.status, text)) {
        throw new ToolsUnsupportedError(`上游不支持 function calling：${truncate(text, 200)}`);
      }
      if (!resp.ok) throw mapUpstreamError(resp.status, text, llm.reasoningEffort);
      throw new LlmUpstreamError(`上游返回非 SSE JSON 响应：${truncate(text, 200)}`, true);
    }

    const decoder = new TextDecoder('utf-8');
    let buffer = '';
    let parseFailures = 0;
    let sawDone = false;
    const consumeFrame = (frame: string): LlmStreamPart[] => {
      const payload = extractDataPayload(frame);
      if (payload === null) return [];
      if (payload.trim() === '[DONE]') {
        sawTerminal = true;
        sawDone = true;
        return [];
      }
      let chunk: UpstreamChunk;
      try {
        chunk = JSON.parse(payload) as UpstreamChunk;
      } catch {
        parseFailures += 1;
        if (parseFailures > MAX_PARSE_FAILURES) {
          throw new LlmUpstreamError(`上游 chunk 连续解析失败超过 ${MAX_PARSE_FAILURES} 次`, false);
        }
        return [];
      }
      parseFailures = 0;
      // 显式错误必须在 JSON.parse 的 catch 之外处理，避免被当作可忽略的坏帧。
      if (!chunk || typeof chunk !== 'object' || Array.isArray(chunk)) {
        throw new LlmUpstreamError('上游 chunk 不是合法对象', false);
      }
      if (chunk.error != null) {
        const detail = typeof chunk.error === 'string' ? chunk.error : JSON.stringify(chunk.error);
        if (looksLikeToolsUnsupported(400, detail)) throw new ToolsUnsupportedError(truncate(detail, 200));
        throw new LlmUpstreamError(`上游流返回错误：${truncate(detail, 200)}`, true);
      }
      const emitted = handleChunk(chunk, toolAcc);
      if (emitted.finishReason) {
        finishReason = emitted.finishReason;
        sawTerminal = true;
      }
      if (emitted.usage) usageState.value = emitted.usage;
      return emitted.parts;
    };

    while (!sawDone) {
      const { done, value } = await reader.read();
      if (!done) {
        markFirstChunk();
        bumpIdle(); // 每块数据都重置静默计时：只有「一直没有任何 chunk」才判卡死
      }
      buffer += done ? decoder.decode() : decoder.decode(value, { stream: true });
      let sep = findFrameBoundary(buffer);
      while (sep !== -1 && !sawDone) {
        const frame = buffer.slice(0, sep.index);
        buffer = buffer.slice(sep.index + sep.length);
        for (const part of consumeFrame(frame)) yield part;
        sep = findFrameBoundary(buffer);
      }
      if (done) {
        // 兼容终帧未带空行的上游；UTF-8 decoder 也必须 flush。
        if (!sawDone && buffer.trim()) {
          for (const part of consumeFrame(buffer)) yield part;
        }
        break;
      }
    }
    if (!sawTerminal) {
      throw new LlmUpstreamError('上游流提前结束：未收到 finish_reason 或 [DONE]', true);
    }
  } catch (err) {
    if (timedOut) throw new LlmTimeoutError(timedOut);
    if (opts?.signal?.aborted) {
      if (toolAcc.size > 0) yield { type: 'tool_calls', calls: sortedCalls(toolAcc) };
      return;
    }
    if (err instanceof LlmUpstreamError || err instanceof ToolsUnsupportedError) throw err;
    throw new LlmUpstreamError(`上游请求失败：${(err as Error).message}`, true);
  } finally {
    clearTimers();
    if (opts?.signal) opts.signal.removeEventListener('abort', onExternalAbort);
    // 包括 DONE 后上游仍保持连接、消费方提前 return 和异常解析的路径。
    local.abort();
    if (reader) {
      try { await reader.cancel(); } catch { /* 已中止/关闭的 reader 无须重复报错 */ }
      reader.releaseLock();
    }
  }

  // 回合结束：先补发已累积的 tool_calls，再给 done
  if (toolAcc.size > 0) {
    yield { type: 'tool_calls', calls: sortedCalls(toolAcc) };
    // finish_reason 由上游给出（通常 'tool_calls'）；若上游缺省则按有工具调用判定
    if (finishReason === 'stop') finishReason = 'tool_calls';
  }
  if (usageState.value) yield { type: 'usage', ...usageState.value };
  yield { type: 'done', finishReason };
}

/** 错误体最多读取 16 KiB；异常页可能很大或持续输出，不能阻塞错误收尾。 */
async function readBoundedErrorBody(reader: ReadableStreamDefaultReader<Uint8Array>, onChunk: () => void): Promise<string> {
  const decoder = new TextDecoder('utf-8');
  const limit = 16 * 1024;
  let bytes = 0;
  let text = '';
  while (bytes < limit) {
    const { done, value } = await reader.read();
    if (done) break;
    onChunk();
    const part = value.subarray(0, limit - bytes);
    bytes += part.byteLength;
    text += decoder.decode(part, { stream: true });
  }
  return text + decoder.decode();
}

/** 上游 chunk 的最小形状（只声明用到的字段） */
interface UpstreamChunk {
  error?: unknown;
  choices?: Array<{
    delta?: {
      content?: string | null;
      reasoning_content?: string | null;
      tool_calls?: Array<{
        index?: number;
        id?: string;
        type?: string;
        function?: { name?: string; arguments?: string };
      }>;
    };
    finish_reason?: string | null;
  }>;
  usage?: { prompt_tokens?: number; completion_tokens?: number; completion_tokens_details?: { reasoning_tokens?: number } } | null;
}

function sortedCalls(acc: Map<number, { id: string; name: string; arguments: string }>): Array<{ id: string; name: string; arguments: string }> {
  return [...acc.entries()].sort((a, b) => a[0] - b[0]).map(([, v]) => ({ id: v.id, name: v.name, arguments: v.arguments }));
}

/** 处理单个上游 chunk：产出分片并更新 tool_calls 累积器 */
function handleChunk(
  chunk: UpstreamChunk,
  toolAcc: Map<number, { id: string; name: string; arguments: string }>,
): {
  parts: LlmStreamPart[];
  finishReason?: string;
  usage?: { promptTokens: number; completionTokens: number; reasoningTokens?: number };
} {
  const parts: LlmStreamPart[] = [];
  let finishReason: string | undefined;

  const choice = chunk.choices?.[0];
  const delta = choice?.delta;
  if (delta) {
    // ★ reasoning_content → reasoning 分片（仅转发，永不回传上游）
    if (typeof delta.reasoning_content === 'string' && delta.reasoning_content.length > 0) {
      parts.push({ type: 'reasoning', text: delta.reasoning_content });
    }
    if (typeof delta.content === 'string' && delta.content.length > 0) {
      parts.push({ type: 'content', text: delta.content });
    }
    if (Array.isArray(delta.tool_calls)) {
      for (const tc of delta.tool_calls) {
        // ★ 按 index 累积：缺 index 时按 0 处理（部分上游首块省略 index）
        const idx = typeof tc.index === 'number' ? tc.index : 0;
        const prev = toolAcc.get(idx) ?? { id: '', name: '', arguments: '' };
        // 首块给 id/name；后续块只给 arguments 片段 → 用 ?? 保留已有值，绝不覆盖为空
        const id = tc.id ?? prev.id;
        const name = tc.function?.name ?? prev.name;
        const argsFragment = tc.function?.arguments ?? '';
        toolAcc.set(idx, { id, name, arguments: prev.arguments + argsFragment });
      }
    }
  }
  if (typeof choice?.finish_reason === 'string' && choice.finish_reason) {
    finishReason = choice.finish_reason;
  }

  let usage: { promptTokens: number; completionTokens: number; reasoningTokens?: number } | undefined;
  if (chunk.usage) {
    const u = chunk.usage;
    usage = {
      promptTokens: u.prompt_tokens ?? 0,
      completionTokens: u.completion_tokens ?? 0,
    };
    const rt = u.completion_tokens_details?.reasoning_tokens;
    if (typeof rt === 'number') usage.reasoningTokens = rt;
  }

  return { parts, finishReason, usage };
}

/** 在缓冲区中找帧边界（\n\n 或 \r\n\r\n），返回起点与长度 */
function findFrameBoundary(buf: string): { index: number; length: number } | -1 {
  const a = buf.indexOf('\n\n');
  const b = buf.indexOf('\r\n\r\n');
  if (a < 0 && b < 0) return -1;
  if (a >= 0 && (b < 0 || a <= b)) return { index: a, length: 2 };
  return { index: b, length: 4 };
}

/** 从一帧中提取 `data:` 载荷（多行 data 按 SSE 规范用 \n 连接；无 data 行返回 null） */
function extractDataPayload(frame: string): string | null {
  const lines = frame.split(/\r?\n/);
  const dataLines: string[] = [];
  for (const line of lines) {
    if (line.startsWith('data:')) {
      dataLines.push(line.slice('data:'.length).replace(/^ /, ''));
    }
  }
  if (dataLines.length === 0) return null;
  return dataLines.join('\n');
}

// ─────────────────────────────────────────────────────────────
// 错误类型（供上层映射为错误码 / 触发降级）
// ─────────────────────────────────────────────────────────────

export class ChatDisabledError extends Error {
  constructor(public readonly reason: string) {
    super(reason);
    this.name = 'ChatDisabledError';
  }
}

export class LlmUpstreamError extends Error {
  constructor(public readonly detail: string, public readonly retryable = true) {
    super(detail);
    this.name = 'LlmUpstreamError';
  }
}

export class LlmTimeoutError extends Error {
  constructor(public readonly phase: 'first-byte' | 'overall' | 'idle') {
    super(
      phase === 'first-byte'
        ? '上游首块超时'
        : phase === 'idle'
          ? '上游长时间没有任何输出（已主动中断）'
          : '上游整体超时',
    );
    this.name = 'LlmTimeoutError';
  }
}

/** 上游明确表示不支持 function calling —— **供 S07 §3.7 预检索降级捕获**（不作为 502） */
export class ToolsUnsupportedError extends Error {
  constructor(public readonly detail: string) {
    super(detail);
    this.name = 'ToolsUnsupportedError';
  }
}

/** 供上层构造 tool_start 事件使用 */
export interface ResolvedToolCall {
  id: string;
  name: string;
  query: string;
  mode: RetrievalMode;
}
