/**
 * doc-fix-diagram.ts —— 文档正文「AI 修复」图表源码（2026-12-11）
 *
 * 职责：把「一块渲染失败的图表源码 + 引擎报错」交给模型，返回**只含该块**的修正源码。
 * 纯转换：不读 KB、不写 KB、不写索引、不留会话 —— 应用由前端走 `ki_sync_relation`（见设计）。
 *
 * 复用既有 AI 核心：`streamChat`（llm-client）+ `resolveLlmStatus`（配置与可用性判定），
 * 不新增模型通道、不建会话。错误码与 HTTP 状态的映射由本文件唯一给出。
 */

import {
  ChatDisabledError,
  LlmTimeoutError,
  LlmUpstreamError,
  resolveLlmStatus,
  streamChat,
  type ChatTurn,
  type LlmStreamPart,
  type StreamChatOptions,
} from './chat/llm-client.js';
import { resolveEffectiveLlm } from './chat/prompt-config.js';
import type { KiConfig } from './config.js';

export type DiagramFixKind = 'mermaid' | 'plantuml' | 'echarts';

const DIAGRAM_FIX_KINDS: readonly DiagramFixKind[] = ['mermaid', 'plantuml', 'echarts'];

/** 单块源码上限：超过它说明这不是「修一块图」，应走人工/编辑通道 */
export const DIAGRAM_FIX_MAX_SOURCE = 20_000;
/** 报错摘要上限（前端已截到 160，这里再兜一层） */
export const DIAGRAM_FIX_MAX_ERROR = 400;
/** 首修 + 2 次重试 */
export const DIAGRAM_FIX_MAX_ATTEMPT = 3;

export type DiagramFixCode =
  | 'DIAGRAM_KIND_INVALID'
  | 'DIAGRAM_SOURCE_INVALID'
  | 'AI_FIX_DISCLOSURE_REQUIRED'
  | 'AI_FIX_UNAVAILABLE'
  | 'AI_FIX_TIMEOUT'
  | 'AI_FIX_UPSTREAM'
  | 'AI_FIX_BAD_OUTPUT';

export interface DiagramFixOk {
  ok: true;
  source: string;
}

export interface DiagramFixFail {
  ok: false;
  code: DiagramFixCode;
  error: string;
  retryable?: boolean;
}

export type DiagramFixResult = DiagramFixOk | DiagramFixFail;

export interface DiagramFixInput {
  kind: DiagramFixKind;
  source: string;
  error?: string;
  attempt?: number;
}

export interface NormalizedDiagramFix {
  kind: DiagramFixKind;
  source: string;
  error: string;
  attempt: number;
}

/** 入参校验（HTTP 层与单测共用；任何不合法都在调模型之前拒绝） */
export function normalizeDiagramFixInput(
  body: Record<string, unknown> | undefined,
): { ok: true; value: NormalizedDiagramFix } | DiagramFixFail {
  const kind = typeof body?.kind === 'string' ? body.kind : '';
  if (!DIAGRAM_FIX_KINDS.includes(kind as DiagramFixKind)) {
    return {
      ok: false,
      code: 'DIAGRAM_KIND_INVALID',
      error: `kind 只能是 ${DIAGRAM_FIX_KINDS.join(' / ')}，收到「${kind || '(空)'}」`,
    };
  }
  const source = typeof body?.source === 'string' ? body.source : '';
  if (!source.trim()) {
    return { ok: false, code: 'DIAGRAM_SOURCE_INVALID', error: 'source 不能为空' };
  }
  if (source.length > DIAGRAM_FIX_MAX_SOURCE) {
    return {
      ok: false,
      code: 'DIAGRAM_SOURCE_INVALID',
      error: `源码超过 ${DIAGRAM_FIX_MAX_SOURCE} 字符，不适合走单块修复`,
    };
  }
  const rawAttempt = typeof body?.attempt === 'number' ? body.attempt : Number(body?.attempt ?? 1);
  const attempt = Number.isFinite(rawAttempt) ? Math.min(Math.max(Math.trunc(rawAttempt), 1), DIAGRAM_FIX_MAX_ATTEMPT) : 1;
  const error = typeof body?.error === 'string' ? body.error.slice(0, DIAGRAM_FIX_MAX_ERROR) : '';
  return { ok: true, value: { kind: kind as DiagramFixKind, source, error, attempt } };
}

/** 提示词：只修语法、只回一个围栏块；语义不许改（AI 改歪比不修更糟） */
export function buildDiagramFixMessages(input: NormalizedDiagramFix): ChatTurn[] {
  const lang = input.kind;
  const system = [
    '你是图表源码修复器。用户会给你一段渲染失败的图表源码与引擎报错。',
    `只修复语法/结构错误，让它在 ${lang} 引擎里能正常渲染。`,
    '硬性要求：',
    '1. 不得改变图的语义：节点文字、连线方向、层级关系尽量保持原样，不要增删节点；',
    '2. 只输出**一个**围栏代码块，语言标记必须是 ' + lang + '，块内是修复后的完整源码；',
    '3. 围栏块之外不要输出任何文字、解释或前后缀；',
    '4. 不要输出多个围栏块，不要用注释说明改了什么。',
    input.kind === 'echarts'
      ? '5. ECharts 源码必须是合法 JSON（不能有注释、多余逗号、中文引号）。'
      : '5. 保持原有缩进风格，不要改写无关行。',
  ].join('\n');

  const user = [
    `第 ${input.attempt} 轮修复（共最多 ${DIAGRAM_FIX_MAX_ATTEMPT} 轮）。`,
    input.error ? `引擎报错：${input.error}` : '引擎报错：（未提供）',
    '待修复源码：',
    '```' + lang,
    input.source,
    '```',
    input.error
      ? '注意：上一轮的输出仍未通过校验时，请优先针对该报错修正，不要整篇重写。'
      : '',
  ].filter(Boolean).join('\n');

  return [
    { role: 'system', content: system },
    { role: 'user', content: user },
  ];
}

/** 语言别名：PlantUML 的围栏可能是 puml/uml，ECharts 偶尔写 json */
function langAliases(kind: DiagramFixKind): string[] {
  if (kind === 'plantuml') return ['plantuml', 'puml', 'uml'];
  if (kind === 'echarts') return ['echarts', 'json'];
  return ['mermaid'];
}

/**
 * 严格解析模型输出：必须**整段**就是一个围栏块，块外只有空白。
 *
 * 为什么严格（而不是"从回答里抠出代码块"）：一旦允许夹带解释，模型很容易顺手改正文其它部分；
 * 抠出来的块也无法保证是"同一张图"。宁可判 AI_FIX_BAD_OUTPUT 让前端重试。
 */
export function parseDiagramFixOutput(text: string, kind: DiagramFixKind): string | null {
  const trimmed = text.trim();
  if (!trimmed) return null;
  const aliases = langAliases(kind).join('|');
  const fence = new RegExp(`^\`\`\`(?:${aliases})[ \\t]*\\r?\\n([\\s\\S]*?)\\r?\\n\`\`\`$`, 'i');
  const matched = fence.exec(trimmed);
  if (!matched) return null;
  const body = matched[1];
  if (!body.trim()) return null;
  // 块内再出现围栏 = 多个块 / 嵌套，判不合规
  if (body.includes('```')) return null;
  return body.replace(/\r\n/g, '\n');
}

/** 错误码 → HTTP 状态（前端按状态与 code 区分"可重试"与"配置问题"） */
export function diagramFixHttpStatus(code: DiagramFixCode): number {
  switch (code) {
    case 'DIAGRAM_KIND_INVALID':
    case 'DIAGRAM_SOURCE_INVALID':
      return 400;
    case 'AI_FIX_DISCLOSURE_REQUIRED':
      return 403;
    case 'AI_FIX_UNAVAILABLE':
      return 503;
    case 'AI_FIX_TIMEOUT':
      return 504;
    case 'AI_FIX_BAD_OUTPUT':
      return 422;
    default:
      return 502;
  }
}

export interface DiagramFixDeps {
  /** 注入点：单测替换，生产走真实 `streamChat` */
  streamFn?: (messages: ChatTurn[], opts: StreamChatOptions) => AsyncIterable<LlmStreamPart>;
  configPath?: string;
}

function collectContent(parts: AsyncIterable<LlmStreamPart>): Promise<string> {
  return (async () => {
    let text = '';
    for await (const part of parts) {
      if (part.type === 'content') text += part.text;
    }
    return text;
  })();
}

/** 调模型修一块图；失败一律返回结构化错误（不抛），由 HTTP 层映射状态码 */
export async function fixDiagramSource(
  input: NormalizedDiagramFix,
  cfg: KiConfig,
  deps: DiagramFixDeps = {},
): Promise<DiagramFixResult> {
  const status = resolveLlmStatus(cfg, deps.configPath ?? cfg._configPath ?? '~/.ki/config.yaml');
  /*
   * 隐私确认与对话同口径（chat/chat-routes.ts 的 P4）：未确认「知识库内容外发」时
   * 一律不把文档内容发给上游。顺序也与对话一致：先判 ack，再判模型是否配置。
   */
  if (status.ackRequired) {
    return {
      ok: false,
      code: 'AI_FIX_DISCLOSURE_REQUIRED',
      error: '知识库内容外发未确认：请先在 AI 对话面板完成隐私确认（config.yaml 的 llm.kbDisclosureAck）',
    };
  }
  if (!status.enabled) {
    return {
      ok: false,
      code: 'AI_FIX_UNAVAILABLE',
      error: `AI 不可用：${status.reason ?? '未配置模型（config.yaml 的 llm 段）'}`,
    };
  }

  const llm = resolveEffectiveLlm(cfg);
  const streamFn = deps.streamFn ?? streamChat;
  try {
    const output = await collectContent(streamFn(buildDiagramFixMessages(input), {
      llm: {
        baseURL: llm?.baseURL ?? '',
        apiKey: llm?.apiKey ?? '',
        model: llm?.model ?? '',
        ...(llm?.temperature !== undefined ? { temperature: llm.temperature } : {}),
        ...(llm?.maxTokens !== undefined ? { maxTokens: llm.maxTokens } : {}),
      },
      ...(llm?.requestTimeoutMs !== undefined ? { requestTimeoutMs: llm.requestTimeoutMs } : {}),
      ...(llm?.firstByteTimeoutMs !== undefined ? { firstByteTimeoutMs: llm.firstByteTimeoutMs } : {}),
      ...(llm?.idleTimeoutMs !== undefined ? { idleTimeoutMs: llm.idleTimeoutMs } : {}),
    }));
    const fixed = parseDiagramFixOutput(output, input.kind);
    if (fixed === null) {
      return {
        ok: false,
        code: 'AI_FIX_BAD_OUTPUT',
        error: '模型输出不是单个合规的围栏代码块（块外不得有文字，语言标记必须匹配）',
        retryable: true,
      };
    }
    return { ok: true, source: fixed };
  } catch (error) {
    if (error instanceof ChatDisabledError) {
      return { ok: false, code: 'AI_FIX_UNAVAILABLE', error: error.message };
    }
    if (error instanceof LlmTimeoutError) {
      return { ok: false, code: 'AI_FIX_TIMEOUT', error: error.message, retryable: true };
    }
    if (error instanceof LlmUpstreamError) {
      return {
        ok: false,
        code: 'AI_FIX_UPSTREAM',
        error: error.message,
        retryable: (error as LlmUpstreamError & { retryable?: boolean }).retryable === true,
      };
    }
    return { ok: false, code: 'AI_FIX_UPSTREAM', error: (error as Error).message, retryable: true };
  }
}
