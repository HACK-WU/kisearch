/**
 * ai-resources.ts —— 「AI 资源」的**唯一装配点**（2026-12-14）
 *
 * ═══ 它解决什么问题 ═══
 * 「代码目录」与「关联知识库」是**全局共用**配置（配置域 `promptConfig.shared`），对每条 AI 链路
 * 都应生效：对话 / 分析 / 追问 / 沉淀 / MCP `ki_ask` 的 `read_source`。改造前它们的**解析**已经
 * 单点（`code-roots.ts` / `scope-links.ts`），但**装配**散落在每个 runner 里，各写一段
 * "读配置 → 解析 → 拼提示块"，于是：
 *   · 新增一条能力时很容易漏接（追问与 `ki_ask` 就漏了关联库）；
 *   · 每处各自决定读哪个配置域，改名时必然改漏（表现为"配了但读不到"，且不报错）。
 *
 * 本模块把"取哪份配置、怎么解析、失败时怎么办"收成一处，各链路只调用、不重写。
 *
 * ═══ 边界（改动前先读）═══
 * · **不做 system 提示的整体组装**：三条链路（对话 / 分析 / 沉淀）各有一套 system 拼装，
 *   本模块只产出**可拼接的块**，不接管装配顺序（那是 runner 架构，2026-12-14 明确不动）。
 * · **失败方向一律"降级为空"**：解析异常 → 空块 / 空根，绝不阻断对话或分析（关联与目录是增强项）。
 * · **鉴权剔除不外泄**：关联解析里"无权访问"的库被丢弃，不向用户提示库名存在性
 *   （见 `scope-links.ts` / `code-roots.ts` 的类型注释）。
 */

import {
  readPromptConfig,
  resolveSharedTargetDirs,
  type PromptConfig,
  type ScopeLink,
} from './chat/prompt-config.js';
import { resolveCodeRoots, type CodeRootsResolution } from './code-roots.js';
import { expandViewScopes } from './scope-view.js';
import { renderScopeLinksBlock, resolveScopeLinks } from './scope-links.js';
import type { KiConfig } from './config.js';

export interface ResolveAiResourceArgs {
  config: KiConfig;
  /** 当前会话 / 事件的 scope（可以是视图名） */
  scope: string;
  /** 已知的配置快照（省一次读盘）；缺省时内部读 `prompt-config.json` */
  promptConfig?: PromptConfig;
  /** 授权集：`null` = 本机不限权，`undefined` = 未知（按不限权处理） */
  authScopes?: readonly string[] | null;
  /**
   * 是否解析可读代码根。`false` = 这条链路不读代码（如 `ki_ask` 未开 `read_source`），
   * 跳过一次目录校验与 IO。缺省 `true`。
   */
  includeCodeRoots?: boolean;
  /**
   * 测试注入（与 `code-roots.ts::ResolveCodeRootsArgs.deps` 同一范式）：
   * `listScopes` 换掉全局库清单、`scopeLinks` 换掉磁盘边表，让关联块可做确定性断言。
   * 生产代码不传。
   */
  deps?: {
    listScopes?: () => string[];
    scopeLinks?: readonly ScopeLink[];
  };
}

export interface AiResources {
  /** 可读代码根；`includeCodeRoots: false` 时为 `null`（"未请求"，区别于"请求了但没有根"） */
  readonly codeRoots: CodeRootsResolution | null;
  /** 关联知识库提示块；空串 = 没有可用关联（调用方 `filter(Boolean)` 拼装即可） */
  readonly scopeLinksBlock: string;
}

/** 关联知识库提示块：失败当没有关联（读视图 / 边表都可能抛） */
export function renderAiScopeLinksBlock(args: {
  config: KiConfig;
  scope: string;
  authScopes?: readonly string[] | null;
  deps?: {
    listScopes?: () => string[];
    scopeLinks?: readonly ScopeLink[];
  };
}): string {
  try {
    return renderScopeLinksBlock(resolveScopeLinks({
      config: args.config,
      // 视图先展开成成员库：视图会话要把**全部成员**的出边并集注入
      effectiveScopes: expandViewScopes(args.config, [args.scope]),
      // `resolveScopeLinks` 的契约是可变数组（内部会去重 / 过滤），这里拷一份避免把只读传入
      authScopes: args.authScopes ? [...args.authScopes] : null,
      ...(args.deps !== undefined ? { deps: args.deps } : {}),
    }));
  } catch {
    return '';
  }
}

/**
 * 一次性取齐「AI 资源」在这条链路上要用的两份产物。
 *
 * 调用方优先走本函数（而不是各自 `readPromptConfig` + `resolveCodeRoots` + `resolveScopeLinks`），
 * 这样"配置读哪个域 / 失败怎么降级"只有一份实现。
 */
export function resolveAiResources(args: ResolveAiResourceArgs): AiResources {
  /** 配置读失败不回退整份默认：只当作"没配目录 / 没关联"，两条链路都不该因此中断 */
  let promptConfig: PromptConfig | undefined = args.promptConfig;
  if (!promptConfig) {
    try {
      promptConfig = readPromptConfig(args.config).config;
    } catch {
      promptConfig = undefined;
    }
  }

  const scopeLinksBlock = renderAiScopeLinksBlock({
    config: args.config,
    scope: args.scope,
    ...(args.authScopes !== undefined ? { authScopes: args.authScopes } : {}),
    ...(args.deps !== undefined ? { deps: args.deps } : {}),
  });

  if (args.includeCodeRoots === false) return { codeRoots: null, scopeLinksBlock };

  let codeRoots: CodeRootsResolution;
  try {
    codeRoots = resolveCodeRoots({
      config: args.config,
      scope: args.scope,
      targetDirs: resolveSharedTargetDirs(promptConfig),
      ...(args.authScopes !== undefined ? { authScopes: args.authScopes } : {}),
    });
  } catch (err) {
    // `resolveCodeRoots` 内部已尽量不抛；这里兜底，避免一条链路因目录配置异常整体失败
    process.stderr.write(`[ai-resources] 解析 scope「${args.scope}」的代码根失败：${(err as Error).message}\n`);
    codeRoots = { roots: [], skipped: [{ label: args.scope, reason: 'view-error' }], truncated: 0, views: [] };
  }

  return { codeRoots, scopeLinksBlock };
}
