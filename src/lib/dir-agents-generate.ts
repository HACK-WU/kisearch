/**
 * dir-agents-generate.ts —— 「目录描述」的 AI 生成 / 修改（2026-12-14 · R2）
 *
 * ═══ 职责 ═══
 * 读一个目录的**结构摘要**（限深度 / 条数，忽略构建产物与依赖），连同人工指令交给模型，
 * 产出一份可直接保存的 markdown 正文（= `KIAGENTS.md`）。
 *
 * ═══ 与同类能力的边界 ═══
 * · 对标 `doc-fix-diagram.ts`：**一次性转换**，不建会话、不调工具、不写库；
 *   保存由调用方（前端点「保存」→ `/api/ai-resources/agents`）负责 ——
 *   "AI 生成"和"落盘"分开，用户才有机会先看一眼。
 * · 只把**目录结构**发给上游（不发文件正文）：既省 token，也避免把源码内容外发。
 *
 * ═══ 失败方向 ═══
 * 一切失败都返回结构化错误码（不抛）：HTTP 层据此映射状态码，前端据此显示原因。
 */

import fs from 'node:fs';
import path from 'node:path';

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
import {
  DIR_AGENTS_MAX_CHARS,
  readDirAgents,
} from './dir-agents.js';
import {
  DEFAULT_DIR_AGENTS_PROMPT,
  readPromptConfig,
  resolveEffectiveLlm,
  resolveSharedResources,
  resolveSharedTargetDirs,
  type PromptConfig,
} from './chat/prompt-config.js';
import type { KiConfig } from './config.js';

/** 目录树摘要的深度上限（再深对"这是什么仓库"没有增量信息） */
export const DIR_TREE_MAX_DEPTH = 3;
/** 目录树摘要的条目上限（超过就截断并标注） */
export const DIR_TREE_MAX_ENTRIES = 150;
/** 人工指令长度上限 */
export const DIR_AGENTS_INSTRUCTION_MAX_CHARS = 2_000;

/** 生成时忽略的目录/文件（依赖、构建产物、编辑器缓存） */
const IGNORED_NAMES = new Set([
  '.git', '.svn', '.hg', 'node_modules', 'dist', 'build', 'out', 'coverage',
  '.next', '.nuxt', '.cache', '.turbo', '.venv', 'venv', '__pycache__',
  '.idea', '.vscode', '.DS_Store', 'target', 'vendor',
]);

export type DirAgentsGenCode =
  | 'DIR_AGENTS_DIR_MISSING'
  | 'DIR_AGENTS_DIR_UNREADABLE'
  | 'DIR_AGENTS_DISCLOSURE_REQUIRED'
  | 'DIR_AGENTS_UNAVAILABLE'
  | 'DIR_AGENTS_TIMEOUT'
  | 'DIR_AGENTS_UPSTREAM'
  | 'DIR_AGENTS_BAD_OUTPUT';

export type DirAgentsGenResult =
  | { ok: true; content: string; truncated: boolean }
  | { ok: false; code: DirAgentsGenCode; error: string; retryable?: boolean };

export interface DirAgentsGenDeps {
  /** 测试注入：替换上游流式调用 */
  streamFn?: typeof streamChat;
  configPath?: string;
}

/** 目录结构摘要：只列名字，不带正文；超限截断并标记 */
export function buildDirTreeText(dir: string): { ok: true; text: string; truncated: boolean } | { ok: false; error: string } {
  const lines: string[] = [];
  let count = 0;
  let truncated = false;

  const walk = (abs: string, depth: number, prefix: string): void => {
    if (truncated) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(abs, { withFileTypes: true });
    } catch {
      if (depth === 0) throw new Error('目录不可读');
      return;
    }
    const visible = entries
      .filter((e) => !IGNORED_NAMES.has(e.name))
      .sort((a, b) => (a.isDirectory() === b.isDirectory() ? a.name.localeCompare(b.name) : a.isDirectory() ? -1 : 1));
    for (const entry of visible) {
      if (count >= DIR_TREE_MAX_ENTRIES) {
        truncated = true;
        return;
      }
      count += 1;
      const suffix = entry.isDirectory() ? '/' : '';
      lines.push(`${prefix}${entry.name}${suffix}`);
      if (entry.isDirectory() && depth + 1 < DIR_TREE_MAX_DEPTH) {
        walk(path.join(abs, entry.name), depth + 1, `${prefix}  `);
      }
    }
  };

  try {
    walk(dir, 0, '');
  } catch (err) {
    return { ok: false, error: (err as Error).message };
  }
  if (lines.length === 0) return { ok: false, error: '目录为空或全部被忽略（.git / node_modules 等不计）' };
  return {
    ok: true,
    text: lines.join('\n') + (truncated ? '\n…（已截断，仅列出前 150 项）' : ''),
    truncated,
  };
}

/**
 * 组装消息：system = 配置的提示词（缺省内置），user = 目录树 + 现有描述 + 人工指令。
 *
 * `current` 非空即"修改"模式：模型被要求**在原文基础上**改，而不是重写一份语气不同的东西。
 */
export function buildDirAgentsMessages(args: {
  systemPrompt?: string;
  tree: string;
  current?: string;
  instruction?: string;
}): ChatTurn[] {
  const system = (args.systemPrompt ?? '').trim() || DEFAULT_DIR_AGENTS_PROMPT;
  const parts: string[] = ['【目录结构摘要】', args.tree];
  const current = (args.current ?? '').trim();
  if (current) {
    parts.push('', '【现有 KIAGENTS.md 正文】', current);
  }
  const instruction = (args.instruction ?? '').trim();
  if (instruction) {
    parts.push('', '【人工修改指令】', instruction, '', '只输出修改后的**完整正文**（不要解释、不要围栏）。');
  } else {
    parts.push('', '只输出 KIAGENTS.md 的完整正文（不要解释、不要围栏）。');
  }
  return [
    { role: 'system', content: system },
    { role: 'user', content: parts.join('\n') },
  ];
}

/**
 * 归一化模型输出：剥掉"整篇被围栏包住"的情况，裁长度；不合格返回 null。
 *
 * 只剥**整篇**围栏（模型常见写法），不碰正文里的单个代码块 —— 那可能是它举的例子。
 */
export function normalizeDirAgentsOutput(raw: string): string | null {
  let text = raw.trim();
  if (text.startsWith('```')) {
    const firstLineEnd = text.indexOf('\n');
    if (firstLineEnd > 0 && text.endsWith('```')) {
      text = text.slice(firstLineEnd + 1, -3).trim();
    }
  }
  if (!text) return null;
  if (text.length > DIR_AGENTS_MAX_CHARS) return null;
  return text;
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

/** 解析目标目录（主目录或关联资源） */
function resolveTargetDir(promptCfg: PromptConfig, scope: string, resource?: string): string | null {
  if (resource) {
    return (resolveSharedResources(promptCfg)[scope] ?? []).find((r) => r.name === resource)?.dir ?? null;
  }
  return resolveSharedTargetDirs(promptCfg)?.byScope?.[scope]?.trim() ?? null;
}

/**
 * 生成 / 修改一份目录描述。**不落库**：只返回草稿，保存由调用方决定。
 *
 * @param scope 归属库（描述最终写进这个库的知识库）
 * @param resource 关联资源名；缺省 = 该库主目录
 * @param current 现有正文（修改模式）；缺省时也会尝试读一次知识库副本，让"修改"有基准
 * @param instruction 人工修改指令（如"补上模块职责"）；缺省 = 全新生成
 */
export async function generateDirAgents(args: {
  config: KiConfig;
  scope: string;
  resource?: string;
  current?: string;
  instruction?: string;
}, deps: DirAgentsGenDeps = {}): Promise<DirAgentsGenResult> {
  const status = resolveLlmStatus(args.config, deps.configPath ?? args.config._configPath ?? '~/.ki/config.yaml');
  if (status.ackRequired) {
    return {
      ok: false,
      code: 'DIR_AGENTS_DISCLOSURE_REQUIRED',
      error: '知识库内容外发未确认：请先在 AI 对话面板完成隐私确认（config.yaml 的 llm.kbDisclosureAck）',
    };
  }
  if (!status.enabled) {
    return {
      ok: false,
      code: 'DIR_AGENTS_UNAVAILABLE',
      error: `AI 不可用：${status.reason ?? '未配置模型（config.yaml 的 llm 段）'}`,
    };
  }

  let promptCfg: PromptConfig;
  try {
    promptCfg = readPromptConfig(args.config).config;
  } catch {
    return { ok: false, code: 'DIR_AGENTS_DIR_MISSING', error: '读取配置失败，无法确定目录' };
  }
  const dir = resolveTargetDir(promptCfg, args.scope, args.resource);
  if (!dir) {
    return {
      ok: false,
      code: 'DIR_AGENTS_DIR_MISSING',
      error: args.resource
        ? `该库没有名为「${args.resource}」的关联资源目录`
        : '该库还没有配置代码目录',
    };
  }

  const tree = buildDirTreeText(dir);
  if (!tree.ok) {
    return { ok: false, code: 'DIR_AGENTS_DIR_UNREADABLE', error: `目录不可读：${tree.error}` };
  }

  // 修改模式的基准：优先用调用方传来的草稿（可能含用户刚改的内容），否则读一次知识库副本
  let current = (args.current ?? '').trim();
  if (!current && (args.instruction ?? '').trim()) {
    try {
      const existing = await readDirAgents({
        scope: args.scope,
        dir,
        target: args.resource ? { kind: 'resource', resource: args.resource } : { kind: 'primary' },
      });
      current = existing.source === 'none' ? '' : existing.content.trim();
    } catch {
      current = '';
    }
  }

  const llm = resolveEffectiveLlm(args.config);
  const streamFn = deps.streamFn ?? streamChat;
  const options: StreamChatOptions = {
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
  };

  try {
    const raw = await collectContent(streamFn(buildDirAgentsMessages({
      systemPrompt: promptCfg.shared?.prompt?.content,
      tree: tree.text,
      ...(current ? { current } : {}),
      ...((args.instruction ?? '').trim() ? { instruction: args.instruction } : {}),
    }), options));
    const content = normalizeDirAgentsOutput(raw);
    if (content === null) {
      return {
        ok: false,
        code: 'DIR_AGENTS_BAD_OUTPUT',
        error: `模型输出不是一段可保存的正文（空、纯围栏或超过 ${DIR_AGENTS_MAX_CHARS} 字）`,
        retryable: true,
      };
    }
    return { ok: true, content, truncated: tree.truncated };
  } catch (error) {
    if (error instanceof ChatDisabledError) {
      return { ok: false, code: 'DIR_AGENTS_UNAVAILABLE', error: error.message };
    }
    if (error instanceof LlmTimeoutError) {
      return { ok: false, code: 'DIR_AGENTS_TIMEOUT', error: error.message, retryable: true };
    }
    if (error instanceof LlmUpstreamError) {
      return { ok: false, code: 'DIR_AGENTS_UPSTREAM', error: error.message, retryable: true };
    }
    return { ok: false, code: 'DIR_AGENTS_UPSTREAM', error: (error as Error).message };
  }
}

/** 错误码 → HTTP 状态（与其它 AI 端点同一套口径） */
export function dirAgentsGenHttpStatus(code: DirAgentsGenCode): number {
  switch (code) {
    case 'DIR_AGENTS_BAD_OUTPUT':
      return 422;
    case 'DIR_AGENTS_DISCLOSURE_REQUIRED':
      return 409;
    case 'DIR_AGENTS_UNAVAILABLE':
      return 503;
    case 'DIR_AGENTS_TIMEOUT':
      return 504;
    case 'DIR_AGENTS_DIR_MISSING':
      return 404;
    case 'DIR_AGENTS_DIR_UNREADABLE':
      return 400;
    case 'DIR_AGENTS_UPSTREAM':
    default:
      return 502;
  }
}
