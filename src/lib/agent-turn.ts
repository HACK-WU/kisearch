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
 * 轮次骨架（{@link runToolRounds}）只接管**机械段**：轮次计数、工具分发、结果打包、
 * 强制作答的「撤 tools」形状。以下仍由调用方钩子决定，骨架不感知：
 *   · 超时重试预算与取消来源（`onTurnError` 返回 retry / abort / throw）；
 *   · 每轮落盘（步骤、CAS、续跑）与工具后处理（图片预算、provenance）；
 *   · 强制作答注入什么消息（`forceAnswer`）。
 * {@link streamTurn} 只负责**抛错**，由调用方的 catch 决定「超时重试」还是「fatalError」。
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

// ─── 轮次骨架（事件 #141 · L3）──────────────────────────────

/** 工具执行入口：调用方按名装配（analysis / sink / ask 各自的 entryMap） */
export interface AgentToolEntry {
  readonly name: string;
  run(args: Record<string, unknown>): Promise<unknown>;
  /** 仅用于步骤展示；骨架不调用 */
  describe?(args: Record<string, unknown>): { label: string; summary?: string };
}

/** 单条工具调用的事件（afterTool / afterRound 消费） */
export interface ToolRoundEvent {
  /** 1-based 工具轮次 */
  round: number;
  call: AgentToolCall;
  name: string;
  args: Record<string, unknown>;
  /** 执行结果（含错误体）；未授权/参数错/拦截时缺省 */
  result?: unknown;
  /** 未授权 / 参数错 / 拦截 / 执行抛错 / 返回体 ok:false */
  error?: string;
  /** 已打包结果（afterTool 可读 images / chars） */
  packed?: PackToolResultOutput;
  ms: number;
}

/** 每轮收口事件（afterRound 消费） */
export interface TurnRoundEvent {
  round: number;
  turn: StreamTurnResult;
  events: ToolRoundEvent[];
  ms: number;
}

export interface RunToolRoundsInput {
  messages: ChatTurn[];
  tools: ToolDef[];
  llm: NonNullable<StreamChatOptions['llm']>;
  signal: AbortSignal;
  timeouts?: {
    requestTimeoutMs?: number;
    firstByteTimeoutMs?: number;
    idleTimeoutMs?: number;
  };
  streamFn: (messages: ChatTurn[], opts?: StreamChatOptions) => AsyncIterable<LlmStreamPart>;
  /** 工具白名单查表；返回 undefined = 未授权 */
  resolveTool: (name: string) => AgentToolEntry | undefined;
  /**
   * 结果包裹标签。`kind='reject'` 仅覆盖「未授权 / 参数非法 / beforeTool 拦截」；
   * 工具执行抛错仍走 `kind='result'`（与三个 runner 现状一致，别把执行错误标成拒绝）。
   */
  tagFor: (name: string, kind: 'reject' | 'result') => string;
  /** 序列化字符上限（码点口径） */
  maxChars: number;
  /** 工具轮次上限；缺省 = 不限（analysis） */
  maxRounds?: number;
  /** 强制作答轮注入的消息（sink 用 user 指令 / ask 用 system）；返回 null = 不注入 */
  forceAnswer?: (round: number) => ChatTurn | null;
  /** 每轮开始（ask 的 runId CAS 复查 / sink 的收口提示） */
  beforeRound?: (round: number) => void | Promise<void>;
  /**
   * 单轮产出后、push assistant 之前调用（ask 的过渡语步骤 `r{round}-note` 依赖此时机）。
   * 仅在 `turn.calls.length > 0` 时触发。
   */
  onTurnProduced?: (round: number, turn: StreamTurnResult) => void | Promise<void>;
  /** 特殊工具（analysis 的 use_skill）：返回 'handled' 表示调用方已自行 push 消息 */
  onSpecialTool?: (call: AgentToolCall, round: number) => Promise<'handled' | 'fallthrough'>;
  /** 执行前拦截（analysis 的取图额度）；返回 reject 则打包拒绝体并跳过 run */
  beforeTool?: (call: AgentToolCall, args: Record<string, unknown>, round: number) => { reject: unknown } | null;
  afterTool?: (e: ToolRoundEvent) => void | Promise<void>;
  afterRound?: (e: TurnRoundEvent) => void | Promise<void>;
  /**
   * 单轮异常策略：retry=同轮重来（强制作答轮上按 abort 处理，避免重复注入消息）；
   * abort=返回 stopReason:'turnError'；throw=向上抛（缺省）。
   */
  onTurnError?: (err: unknown, round: number) => 'retry' | 'abort' | 'throw';
  onThinking?: (chunk: string, accumulated: string, round: number) => void | Promise<void>;
  onContent?: (chunk: string, accumulated: string, round: number) => void | Promise<void>;
}

export interface RunToolRoundsResult {
  finalText: string;
  /** 工具轮次（模型发起 tool_calls 的轮数） */
  rounds: number;
  /** 模型往返（一次 streamTurn 计 1，含终答轮与强制作答轮） */
  turns: number;
  promptTokens: number;
  completionTokens: number;
  /** 退出原因（单一来源，不设 aborted 布尔避免两套口径） */
  stopReason: 'final' | 'aborted' | 'turnError';
}

/**
 * 跑「模型 → 工具 → 再模型」轮次循环。
 *
 * 骨架零 IO：不读配置、不写存储、不判断取消来源；领域语义全部经钩子注入。
 * 钩子顺序（单测锁定）：beforeRound → streamTurn → onTurnProduced → assistant push
 * → 每个 call（onSpecialTool → resolveTool → parse → beforeTool → run → abort 复查 →
 * pack → afterTool）→ afterRound → abort 复查。
 */
export async function runToolRounds(input: RunToolRoundsInput): Promise<RunToolRoundsResult> {
  const {
    messages, tools, llm, signal, timeouts, streamFn,
    resolveTool, tagFor, maxChars, maxRounds, forceAnswer,
    beforeRound, onTurnProduced, onSpecialTool, beforeTool, afterTool, afterRound,
    onTurnError, onThinking, onContent,
  } = input;

  /** 已完成的工具轮数（钩子里的 round 一律 0 基，与 r{round} / writeResume.round 一致） */
  let round = 0;
  let turns = 0;
  let promptTokens = 0;
  let completionTokens = 0;

  const result = (finalText: string, stopReason: RunToolRoundsResult['stopReason']): RunToolRoundsResult => ({
    finalText,
    rounds: round,
    turns,
    promptTokens,
    completionTokens,
    stopReason,
  });

  /** 包一层把 round 透给回调（streamTurn 的原语签名保持两参不变） */
  const callTurn = (turnTools: ToolDef[]): Promise<StreamTurnResult> => streamTurn({
    messages,
    tools: turnTools,
    llm,
    signal,
    ...(timeouts ? { timeouts } : {}),
    streamFn,
    ...(onThinking ? { onThinking: (chunk: string, acc: string) => onThinking(chunk, acc, round) } : {}),
    ...(onContent ? { onContent: (chunk: string, acc: string) => onContent(chunk, acc, round) } : {}),
  });

  while (true) {
    if (signal.aborted) return result('', 'aborted');

    await beforeRound?.(round);

    if (maxRounds !== undefined && round >= maxRounds) {
      const injected = forceAnswer?.(round) ?? null;
      if (injected) messages.push(injected);
      let turn: StreamTurnResult;
      try {
        turn = await callTurn([]);
      } catch (err) {
        const action = onTurnError?.(err, round) ?? 'throw';
        // 强制作答轮消息已注入：retry 会回到循环头重复注入，按 abort 处理
        if (action === 'retry' || action === 'abort') return result('', 'turnError');
        throw err;
      }
      turns += 1;
      promptTokens += turn.promptTokens;
      completionTokens += turn.completionTokens;
      return result(turn.content, 'final');
    }

    let turn: StreamTurnResult;
    try {
      turn = await callTurn(tools);
    } catch (err) {
      const action = onTurnError?.(err, round) ?? 'throw';
      if (action === 'retry') continue;
      if (action === 'abort') return result('', 'turnError');
      throw err;
    }
    turns += 1;
    promptTokens += turn.promptTokens;
    completionTokens += turn.completionTokens;

    if (turn.calls.length === 0) return result(turn.content, 'final');

    await onTurnProduced?.(round, turn);
    round += 1;
    messages.push({
      role: 'assistant',
      content: turn.content,
      tool_calls: turn.calls.map((c) => ({
        id: c.id,
        type: 'function' as const,
        function: { name: c.name, arguments: c.arguments },
      })),
    });

    const roundStarted = Date.now();
    const events: ToolRoundEvent[] = [];

    for (const call of turn.calls) {
      if (signal.aborted) break;
      const t0 = Date.now();

      if (await onSpecialTool?.(call, round) === 'handled') {
        events.push({ round, call, name: call.name, args: {}, ms: Date.now() - t0 });
        continue;
      }

      const entry = resolveTool(call.name);
      if (!entry) {
        const packed = packToolResult({
          messages,
          toolCallId: call.id,
          result: { error: `工具 ${call.name} 未启用或不存在于本次工具白名单` },
          tag: tagFor(call.name, 'reject'),
          maxChars,
        });
        const ev: ToolRoundEvent = {
          round, call, name: call.name, args: {}, error: '未授权工具', packed, ms: Date.now() - t0,
        };
        events.push(ev);
        await afterTool?.(ev);
        continue;
      }

      let args: Record<string, unknown> = {};
      let parseFailed = false;
      try {
        args = call.arguments ? (JSON.parse(call.arguments) as Record<string, unknown>) : {};
      } catch {
        parseFailed = true;
      }
      if (parseFailed) {
        const packed = packToolResult({
          messages,
          toolCallId: call.id,
          result: { error: '工具参数不是合法 JSON' },
          tag: tagFor(call.name, 'reject'),
          maxChars,
        });
        const ev: ToolRoundEvent = {
          round, call, name: entry.name, args: {}, error: '参数解析失败', packed, ms: Date.now() - t0,
        };
        events.push(ev);
        await afterTool?.(ev);
        continue;
      }

      const rejected = beforeTool?.(call, args, round);
      if (rejected) {
        const packed = packToolResult({
          messages,
          toolCallId: call.id,
          result: rejected.reject,
          tag: tagFor(call.name, 'reject'),
          maxChars,
        });
        const ev: ToolRoundEvent = {
          round, call, name: entry.name, args, error: '执行前拦截', packed, ms: Date.now() - t0,
        };
        events.push(ev);
        await afterTool?.(ev);
        continue;
      }

      let resultBody: unknown;
      let callErr: string | undefined;
      try {
        resultBody = await entry.run(args);
        if (resultBody && typeof resultBody === 'object') {
          const rec = resultBody as Record<string, unknown>;
          if (typeof rec.error === 'string') callErr = rec.error;
          else if (rec.ok === false) callErr = '工具返回 ok:false（细节见返回体）';
        }
      } catch (err) {
        callErr = (err as Error).message;
        resultBody = { error: callErr };
      }

      /*
       * abort 晚返回复查（W3）：KB 工具不接 signal，用户停止后仍可能返回。
       * 命中则不打包、不进 events、不触发 afterTool —— 别把结果再喂给上游。
       */
      if (signal.aborted) break;

      const packed = packToolResult({
        messages,
        toolCallId: call.id,
        result: resultBody,
        tag: tagFor(call.name, 'result'),
        maxChars,
      });
      const ev: ToolRoundEvent = {
        round,
        call,
        name: entry.name,
        args,
        result: resultBody,
        ...(callErr ? { error: callErr } : {}),
        packed,
        ms: Date.now() - t0,
      };
      events.push(ev);
      await afterTool?.(ev);
    }

    await afterRound?.({ round, turn, events, ms: Date.now() - roundStarted });
    if (signal.aborted) return result('', 'aborted');
  }
}
