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
import { readDirAgents, type DirAgentsSource, type ReadDirAgentsResult } from './dir-agents.js';
import type { KiConfig } from './config.js';

/** 单个根的说明注入上限（防一份 KIAGENTS.md 撑爆上下文） */
export const DIR_AGENTS_INJECT_PER_ROOT = 1500;

/** 全部根的说明总量上限 */
export const DIR_AGENTS_INJECT_TOTAL = 5000;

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
   * 可选：调用方已解析好的有效代码根（如工作区替换后的根）。
   * 传入时跳过内部 resolveCodeRoots，并用它对根做目录说明；旧调用方不传 → 行为不变。
   */
  codeRootsOverride?: CodeRootsResolution;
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

export interface AiResourceRootDescription {
  /** 根标签（= 库名，fs_* 的 root 入参；**绝不注入绝对路径**） */
  readonly label: string;
  /** local = 目录本地 KIAGENTS.md（只读）；kb = 知识库副本；none = 都没有 */
  readonly source: DirAgentsSource;
  /** 已按注入上限裁剪的正文（none 时为空串） */
  readonly content: string;
  /** 正文被裁剪过（本地超大或注入上限） */
  readonly truncated: boolean;
}

export interface AiResources {
  /** 可读代码根；`includeCodeRoots: false` 时为 `null`（"未请求"，区别于"请求了但没有根"） */
  readonly codeRoots: CodeRootsResolution | null;
  /** 关联知识库提示块；空串 = 没有可用关联（调用方 `filter(Boolean)` 拼装即可） */
  readonly scopeLinksBlock: string;
  /**
   * 可读根的「目录说明」块（R2）：**只有真正装配了 fs_* 的链路才该拼进 system**。
   * 空串 = 没有根 / 所有根都没说明（此时不注入，避免只留一个空标题）。
   */
  readonly codeRootsBlock: string;
  /** 每个根的说明来源与内容（界面展示 / 排错用） */
  readonly rootDescriptions: readonly AiResourceRootDescription[];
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
 * 一次性取齐「AI 资源」在这条链路上要用的产物。
 *
 * 调用方优先走本函数（而不是各自 `readPromptConfig` + `resolveCodeRoots` + `resolveScopeLinks`），
 * 这样"配置读哪个域 / 失败怎么降级"只有一份实现。
 *
 * ⚠️ 自 2026-12-14（R2）起是 **async**：要读每个根的 KIAGENTS.md（本地文件 / 知识库副本）。
 */
export async function resolveAiResources(args: ResolveAiResourceArgs): Promise<AiResources> {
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

  if (args.includeCodeRoots === false) {
    return { codeRoots: null, scopeLinksBlock, codeRootsBlock: '', rootDescriptions: [] };
  }

  let codeRoots: CodeRootsResolution;
  if (args.codeRootsOverride) {
    codeRoots = args.codeRootsOverride;
  } else {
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
  }

  const rootDescriptions = await describeRoots(codeRoots);
  return {
    codeRoots,
    scopeLinksBlock,
    codeRootsBlock: renderCodeRootsBlock(rootDescriptions),
    rootDescriptions,
  };
}

/**
 * 为每个可读根取目录说明。
 *
 * 说明的**归属是库**（不是路径）：主根 / 视图成员 / 关联库的目录都落在 `byScope[库名]`，
 * 因此统一按 `root.label` 去读该库的 primary 描述；关联资源（切片 3）会带自己的
 * `resource` 标识，届时再按资源名读。
 */
async function describeRoots(roots: CodeRootsResolution): Promise<AiResourceRootDescription[]> {
  const out: AiResourceRootDescription[] = [];
  for (const root of roots.roots) {
    /*
     * 描述归属：
     * · 主根 / 视图成员 / 关联库 → 那个库自己的根目录说明（group=''）；
     * · 关联资源 → **它被配置时所属的库**下的 `<资源名>/KIAGENTS.md`
     *   （不能按 label 猜：同名资源可能挂在两个库下）。
     */
    const isResource = root.source === 'resource' && typeof root.resourceName === 'string';
    const owner = isResource ? (root.ownerScope ?? root.label) : root.label;
    let desc: ReadDirAgentsResult | null = null;
    try {
      desc = await readDirAgents({
        scope: owner,
        dir: root.realRoot,
        target: isResource
          ? { kind: 'resource', resource: root.resourceName as string }
          : { kind: 'primary' },
      });
    } catch {
      desc = null; // 说明是增强项：读不到就当没有
    }
    const raw = desc?.content ?? '';
    const clipped = raw.length > DIR_AGENTS_INJECT_PER_ROOT
      ? `${raw.slice(0, DIR_AGENTS_INJECT_PER_ROOT)}……（已截断）`
      : raw;
    out.push({
      label: root.label,
      source: desc?.source ?? 'none',
      content: clipped,
      truncated: raw.length > DIR_AGENTS_INJECT_PER_ROOT,
    });
  }
  return out;
}

/**
 * 拼「目录说明」块。
 *
 * 口径（与既有的"不外发绝对路径"一致）：
 * · 只给根**标签**，不给绝对路径；
 * · 所有根都没有说明 → 返回空串（调用方 `filter(Boolean)`，不注入空标题）；
 * · 单根 + 总量双上限，超出按"先到先得"截断并标「已截断」。
 */
export function renderCodeRootsBlock(descriptions: readonly AiResourceRootDescription[]): string {
  if (descriptions.length === 0) return '';
  if (!descriptions.some((d) => d.content.length > 0)) return '';

  const lines: string[] = [
    '【可读代码目录说明】（fs_* 只能读下列根；引用源码时用 root:path:line）',
  ];
  let used = 0;
  for (const d of descriptions) {
    if (d.content.length === 0) {
      lines.push(`- ${d.label}（未配置说明）`);
      continue;
    }
    const remain = DIR_AGENTS_INJECT_TOTAL - used;
    if (remain <= 0) {
      lines.push(`- ${d.label}（说明因长度上限未列出）`);
      continue;
    }
    const body = d.content.length > remain ? `${d.content.slice(0, remain)}……（已截断）` : d.content;
    used += body.length;
    lines.push(`- ${d.label}`, body);
  }
  return lines.join('\n');
}
