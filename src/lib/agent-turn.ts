/**
 * agent-turn.ts —— 上游「单轮流式请求」与「工具结果打包」的公共原语
 *
 * ═══ 为什么单独抽出来 ═══
 * `analysis-runner` 与 `sink-runner`（AI 沉淀）都是「模型 → 工具 → 再模型」的循环。
 * 循环骨架本身带大量领域逻辑（analysis 的草稿 CAS / 候选校验 / 续跑，sink 的决策协议 /
 * 待删除计划），无法低成本统一；但其中两段是**纯机械且最容易漂移**的：
 *
 *   1. {@link streamTurn}：调一次上游、累加 content / thinking / tool_calls / usage；
 *   2. {@link packToolResult}：图片分流 → 序列化截断 → 标签包裹 → 推入 messages。
 *
 * 这两段若各写一遍，迟早出现「一处把 base64 先序列化再截断（坏图）」「一处忘了
 * 降级更早的图片（超预算）」「截断口径不一致」这类只在一个入口暴露的缺陷 ——
 * 2026-11 分析链路取图就踩过第一种。抽成单一实现后，两条链路只传标签与上限。
 *
 * ═══ 不做什么 ═══
 * 不接管 abort / 超时重试 / 轮次统计：这些与调用方的状态机（步骤记录、续跑、取消来源）
 * 绑得太紧，硬抽会在最热路径上增加一层间接。{@link streamTurn} 只负责**抛错**，
 * 由调用方的 catch 决定「超时重试」还是「fatalError」。
 */

import type { ChatContentPart, ChatTurn, LlmStreamPart, StreamChatOptions, ToolDef } from './chat/llm-client.js';
import { serializeToolResponse } from './chat/retrieval/tool-response.js';
import { demoteOlderImages, isToolImageResult, toImageParts, toToolImageSummary } from './chat/retrieval/tool-image.js';

/** 模型发起的一次工具调用（上游原样透传的形态） */
export interface AgentToolCall {
  id: string;
  name: string;
  arguments: string;
}

/** 一次流式请求的累积结果 */
export interface StreamTurnResult {
  /** 本轮正文（模型给用户的可见文本；不含 reasoning） */
  content: string;
  /** 本轮思考片段：只给过程区展示，不回喂模型 */
  thinking: string;
  /** 本轮发起的工具调用；空数组 = 模型已给出最终答复 */
  calls: AgentToolCall[];
  promptTokens: number;
  completionTokens: number;
}

export interface StreamTurnInput {
  messages: ChatTurn[];
  tools: ToolDef[];
  llm: NonNullable<StreamChatOptions['llm']>;
  signal: AbortSignal;
  /** 透传给 `streamChat` 的三个超时；undefined 用上游默认 */
  timeouts?: {
    requestTimeoutMs?: number;
    firstByteTimeoutMs?: number;
    idleTimeoutMs?: number;
  };
  /** 注入流函数（单测替换；缺省由调用方传 `streamChat`） */
  streamFn: (messages: ChatTurn[], opts?: StreamChatOptions) => AsyncIterable<LlmStreamPart>;
  /**
   * 思考增量回调：**每个 reasoning chunk 调一次**，带累计值。
   * 调用方据此做节流落盘（analysis 的 `liveThinking`）；返回 Promise 时会被 await，
   * 保证落盘顺序与分片顺序一致（并发写会让过程区闪回旧快照）。
   */
  onThinking?: (chunk: string, accumulated: string) => void | Promise<void>;
  /**
   * 正文增量回调：**每个 content chunk 调一次**，带累计值。
   * 追问（analysis-ask）据此逐段刷新运行态（#82）；返回 Promise 时会被 await，
   * 保证顺序与分片一致。不传 = 行为与旧版完全一致（只累加）。
   */
  onContent?: (chunk: string, accumulated: string) => void | Promise<void>;
}

/**
 * 跑一轮上游请求，把流式分片累加成结构化结果。
 *
 * ⚠️ **异常一律向上抛**：`LlmTimeoutError`、`ChatDisabledError`、abort 都在这里不处理。
 * 调用方需要区分「超时重试」与「真失败」，这个判断依赖它自己的重试预算与取消来源。
 */
export async function streamTurn(input: StreamTurnInput): Promise<StreamTurnResult> {
  const { messages, tools, llm, signal, timeouts, streamFn, onThinking, onContent } = input;

  let content = '';
  let thinking = '';
  /** 最后一次 `tool_calls` 分片获胜（与上游语义一致：一轮只会有一个 tool_calls 终止片） */
  let calls: AgentToolCall[] = [];
  let promptTokens = 0;
  let completionTokens = 0;

  for await (const part of streamFn(messages, {
    tools,
    signal,
    ...(timeouts?.requestTimeoutMs !== undefined ? { requestTimeoutMs: timeouts.requestTimeoutMs } : {}),
    ...(timeouts?.firstByteTimeoutMs !== undefined ? { firstByteTimeoutMs: timeouts.firstByteTimeoutMs } : {}),
    ...(timeouts?.idleTimeoutMs !== undefined ? { idleTimeoutMs: timeouts.idleTimeoutMs } : {}),
    llm,
  })) {
    if (part.type === 'content') {
      content += part.text;
      await onContent?.(part.text, content);
    } else if (part.type === 'reasoning') {
      thinking += part.text;
      await onThinking?.(part.text, thinking);
    } else if (part.type === 'tool_calls') {
      calls = part.calls;
    } else if (part.type === 'usage') {
      promptTokens += part.promptTokens ?? 0;
      completionTokens += part.completionTokens ?? 0;
    }
  }

  return { content, thinking, calls, promptTokens, completionTokens };
}

export interface PackToolResultInput {
  /** 会话消息数组：本函数会**就地 push** 一条 `role:'tool'` 消息 */
  messages: ChatTurn[];
  toolCallId: string;
  /** 工具返回体（可能是错误对象；序列化口径与对话链路一致） */
  result: unknown;
  /**
   * 包裹标签：模型据此区分「这是源码 / 知识库文档 / 写入回执」。
   * analysis 用 `source_code` / `kb_doc` / `kb_write_result`；sink 另有自己的标签。
   */
  tag: string;
  /** 序列化字符上限（码点口径，见 `serializeToolResponse`） */
  maxChars: number;
}

export interface PackToolResultOutput {
  /** 已按 `maxChars` 截断的序列化文本（不含标签；用于步骤记录展示） */
  text: string;
  /** 文本长度（UTF-16，与既有 `responseChars` 记录口径一致） */
  chars: number;
  /** 本条结果携带的图片张数（0 = 非图片结果） */
  images: number;
  /** 是否为图片结果（调用方据此累计预算） */
  imageResult: boolean;
}

/**
 * 把工具返回体打包成一条 `role:'tool'` 消息。
 *
 * 顺序**不可调换**（2026-11 分析链路真机取证）：
 *   ① 先把 base64 从返回体抽走（`toToolImageSummary`）→ ② 再序列化并截断
 *   → ③ 最后用原文重拼成 text + image parts。
 * 若先 `serializeToolResponse` 整个返回体，base64 会撞穿上限被截断，解出来的图是坏的。
 *
 * 图片降级（`demoteOlderImages`）在 push **之前**执行，保证任何时刻最多一条消息带图。
 */
export function packToolResult(input: PackToolResultInput): PackToolResultOutput {
  const { messages, toolCallId, result, tag, maxChars } = input;

  const imageResult = isToolImageResult(result) ? result : null;
  const serialized = serializeToolResponse(
    imageResult ? toToolImageSummary(imageResult) : result,
    maxChars,
  );
  const wrappedText = `<${tag}>\n${serialized.text}\n</${tag}>`;

  if (imageResult) demoteOlderImages(messages);

  let content: string | ChatContentPart[] = wrappedText;
  if (imageResult) content = toImageParts(imageResult, wrappedText);

  messages.push({ role: 'tool', tool_call_id: toolCallId, content });

  return {
    text: serialized.text,
    chars: serialized.text.length,
    images: imageResult ? imageResult.images.length : 0,
    imageResult: imageResult !== null,
  };
}
