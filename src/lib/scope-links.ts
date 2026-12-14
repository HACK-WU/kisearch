/**
 * scope-links.ts —— 「知识库关联」的**唯一解析点**（REQ-20261201-002 · S-01）
 *
 * ═══ 它解决什么 ═══
 * 知识库按主题分库，但 AI 的检索范围被写死为会话 scope。视图能聚合却是**无差别并集** ——
 * 缺少"什么场景该查哪个库"的语义。本模块把用户配置的「关联边」（源库 → 目标库 + 描述）
 * 解析成一段**候选提示**，交给 AI 自行判断要不要跨库。
 *
 * ═══ 三条硬边界 ═══
 * 1. **只是候选，不是范围**：解析结果只用于生成 system 提示文本，
 *    **绝不并入检索目标**（是否跨库由模型决定，见 design/DESIGN.md §3）。
 * 2. **单一解析点**：对话、分析、设置页三处都调本模块，不得各自遍历配置 ——
 *    否则视图展开、鉴权剔除、去重合并三套口径必然漂移（`atlas/scope-map.ts` 的教训）。
 * 3. **鉴权复用**：一律走 `isScopeAccessAllowed`，不得自行比较数组 ——
 *    `all` 通配与视图「全有或全无」语义都在里面。
 *
 * ═══ 失败方向 ═══
 * `resolveScopeLinks` **不抛错**。任何一项读不到（配置损坏 / 视图表不可读）都降级为
 * "少注入几条"甚至"不注入"，绝不阻断对话与分析主流程 —— 关联是增强项，不是必需品。
 */

import type { KiConfig } from './config.js';
import { ALL_SCOPES } from './mcp-token.js';
import { isScopeAccessAllowed } from './scope-access.js';
import { listAllScopes } from './scope.js';
import { readViews } from './scope-view.js';
import {
  readPromptConfig,
  resolveSharedScopeLinks,
  SCOPE_LINKS_DESC_MAX_CHARS,
  SCOPE_LINKS_LIMIT,
  type ScopeLink,
} from './chat/prompt-config.js';

// ─── 常量 ──────────────────────────────────────────────────────────

/**
 * 描述字段的**建议上限**（字符）。SSOT 在 `prompt-config.ts`（那边要随 `limits` 下发），
 * 此处 re-export 便于调用方只 import 一个模块。
 *
 * 为什么是 120：实测（`review/p1-verification.md`）40 字左右即可让模型准确判断，
 * 120 留了充足余量；再长会挤占 system 提示预算，而描述的价值在「场景」不在篇幅。
 */
export { SCOPE_LINKS_DESC_MAX_CHARS };

/**
 * 配置级硬上限（单实例最多存多少条边）。SSOT 同上。
 *
 * 为什么是 50：远超实际需要（人工维护，实测一个库 2~3 条）。超过说明用法跑偏，
 * 且 `prompt-config.json` 是单文件整体读写，边太多会拖慢每次配置保存。
 */
export const SCOPE_LINKS_MAX = SCOPE_LINKS_LIMIT;

/**
 * 单次注入上限（进 system 提示的条数）。
 *
 * 为什么是 10：提示词预算有限，且关联块说"不必逐条扫"——列 20 条会诱导模型扫。
 * 超出部分在 `renderScopeLinksBlock` 里显式告知"另有 N 个未列出"（不静默丢弃）。
 */
export const SCOPE_LINKS_INJECT_MAX = 10;

// ─── 类型 ──────────────────────────────────────────────────────────

/** 解析后的单条关联（同一 `to` 的多条描述已合并） */
export interface ResolvedScopeLink {
  /** 目标库（物理库名） */
  to: string;
  /**
   * 人类填写的描述（同一 `to` 来自多条边时合并，如视图多成员各配了一条）。
   * 保持配置数组顺序；渲染时用 `；` 连接。
   */
  descriptions: string[];
}

export interface ScopeLinksResult {
  /** 可注入给 AI 的关联（已剔除失效 / 无权 / 重复，已按 `to` 字典序排序） */
  links: ResolvedScopeLink[];
  /**
   * 因**无权**被剔除的目标库。
   *
   * ⚠️ 仅供服务端日志与设置页诊断，**绝不注入模型**，调用方也**不得据此向用户提示**
   *    （"你无权访问 X"会泄露库名存在性）。
   */
  forbidden: string[];
  /** 因不存在 / 是视图被剔除的目标库（设置页标灰用） */
  invalid: Array<{ to: string; reason: 'missing' | 'is-view' }>;
  /** 被注入上限截断的条数（0 = 未截断） */
  truncated: number;
}

export interface ResolveScopeLinksArgs {
  config: KiConfig;
  /**
   * 调用方展开后的**物理库**集合（禁止传视图名）。
   * 单库会话 = `[scope]`；视图会话 = 该视图的成员库。
   */
  effectiveScopes: readonly string[];
  /** 授权集；`null` = 本机不限权 */
  authScopes: string[] | null;
  /** 注入条数上限，默认 {@link SCOPE_LINKS_INJECT_MAX} */
  maxInject?: number;
  /** 测试注入：可用库 / 视图清单来源（默认真实配置，测试不碰真实库） */
  deps?: {
    listScopes?: () => string[];
    listViews?: () => Record<string, { members: readonly string[] }>;
    /** 测试注入：直接给边表（跳过读 `prompt-config.json`） */
    scopeLinks?: readonly ScopeLink[];
  };
}

// ─── 解析 ──────────────────────────────────────────────────────────

/**
 * 把关联边解析成可注入的候选清单。
 *
 * 算法（6 步，顺序不可换）：
 *   ① `effectiveScopes` 去重；为空直接返回空结果
 *   ② 过滤：只留 `from ∈ effectiveScopes` 的边（天然满足"视图注入全部成员出边"）
 *   ③ 按 `to` 分组、合并描述（保持配置数组顺序）
 *   ④ 剔除 `to` 不存在 → `invalid{missing}`
 *   ⑤ 剔除 `to` 是视图 → `invalid{is-view}`（**必须先于授权判定**，理由见下）
 *   ⑥ 剔除 `to` 无权 → `forbidden`
 *   ⑦ 按 `to` 字典序排序；超 `maxInject` 截断
 *
 * ⚠️ 第 ⑤ 步为何必须在授权之前：用户可能被授权了**整个视图**（视图名出现在 `authScopes` 里），
 *    若先判授权会放行一条"关联目标为视图"的边 —— 而视图成员会变，关联语义不稳定。
 */
export function resolveScopeLinks(args: ResolveScopeLinksArgs): ScopeLinksResult {
  const empty: ScopeLinksResult = { links: [], forbidden: [], invalid: [], truncated: 0 };

  const effective = [...new Set(args.effectiveScopes.filter((s) => typeof s === 'string' && s !== ''))];
  if (effective.length === 0) return empty;

  const allLinks = args.deps?.scopeLinks ?? readScopeLinks(args.config);
  if (allLinks.length === 0) return empty;

  const effectiveSet = new Set(effective);
  // ② 只留出边
  const outgoing = allLinks.filter((l) => effectiveSet.has(l.from));
  if (outgoing.length === 0) return empty;

  // ③ 按 to 分组、合并描述（保持首次出现顺序，稍后统一排序）
  const grouped = new Map<string, string[]>();
  for (const link of outgoing) {
    const list = grouped.get(link.to);
    if (list) list.push(link.description);
    else grouped.set(link.to, [link.description]);
  }

  // ④⑤ 存在性与"是否为视图"判定（需两份清单，各取一次，不是每条边各取一次）
  const knownScopes = safeCall(() => args.deps?.listScopes?.() ?? listAllScopes(), [] as string[]);
  const knownScopesSet = new Set(knownScopes);
  const views = safeCall(() => args.deps?.listViews?.() ?? readViewsSafe(args.config), {});
  const viewNames = new Set(Object.keys(views));

  const forbidden: string[] = [];
  const invalid: ScopeLinksResult['invalid'] = [];
  const survivors: ResolvedScopeLink[] = [];

  const grant = args.authScopes ?? [ALL_SCOPES];
  for (const [to, descriptions] of grouped) {
    // ⑤ 先判"是视图"（**必须在授权之前**）
    if (viewNames.has(to)) {
      invalid.push({ to, reason: 'is-view' });
      continue;
    }
    // ④ 再判存在性
    if (!knownScopesSet.has(to)) {
      invalid.push({ to, reason: 'missing' });
      continue;
    }
    // ⑥ 最后判授权
    if (!isScopeAccessAllowed(grant, to, { viewMembers: (name) => views[name]?.members ? [...views[name].members] : null })) {
      forbidden.push(to);
      continue;
    }
    survivors.push({ to, descriptions });
  }

  // ⑦ 字典序排序（稳定输出，便于快照测试与截断可预期）
  survivors.sort((a, b) => (a.to < b.to ? -1 : a.to > b.to ? 1 : 0));

  const maxInject = Math.max(1, args.maxInject ?? SCOPE_LINKS_INJECT_MAX);
  const truncated = Math.max(0, survivors.length - maxInject);
  const links = truncated > 0 ? survivors.slice(0, maxInject) : survivors;

  return { links, forbidden, invalid, truncated };
}

// ─── 渲染 ──────────────────────────────────────────────────────────

/**
 * 生成注入 system 提示的关联段。
 *
 * 设计要点（实测依据见 `review/p1-verification.md`）：
 *   · **描述必须带"什么场景用"** —— 模型正是靠它判断该不该跨库（场景 ② 的问题里
 *     完全没提库名，模型仍正确推断，靠的就是描述里的使用场景）；
 *   · 末尾必写"不必逐条扫" —— 实测该句有效阻止了盲扫；
 *   · `links` 为空时返回**空串**，调用方据此整段跳过（不注入空标题）。
 */
export function renderScopeLinksBlock(result: ScopeLinksResult): string {
  if (result.links.length === 0) return '';

  const lines = result.links.map((l) => {
    // 描述折成单行（防破坏列表结构）：配置里粘了换行的描述很常见
    const desc = l.descriptions
      .map((d) => d.replace(/\s+/g, ' ').trim())
      .filter((d) => d.length > 0)
      .join('；');
    return `- ${l.to}：${desc}`;
  });

  const out = [
    '## 关联知识库（需要时再查，不必逐条扫）',
    ...lines,
    '',
    '以上只是候选：只有当你判断当前问题确实需要时，才用 scope 参数去查；',
    '查不到就如实说没有，不要为了"扫一遍"把每个库都查一遍。',
  ];

  if (result.truncated > 0) {
    out.push(`（另有 ${result.truncated} 个关联库未列出）`);
  }

  return out.join('\n');
}

// ─── 内部 ──────────────────────────────────────────────────────────

/** 读边表；配置损坏 / 未配置都返回空数组（失败方向：少注入，不阻断） */
function readScopeLinks(config: KiConfig): readonly ScopeLink[] {
  try {
    const { config: promptCfg } = readPromptConfig(config);
    // 2026-12-14：边表归「AI 资源」共用域（`shared.scopeLinks`），旧 `analysis.scopeLinks` 仅作回落
    return resolveSharedScopeLinks(promptCfg);
  } catch {
    return [];
  }
}

/** 读视图表；失败返回空对象（后续视图判定全部不命中，边按普通库处理） */
function readViewsSafe(config: KiConfig): Record<string, { members: readonly string[] }> {
  try {
    return readViews(config);
  } catch {
    return {};
  }
}

/** 泛型安全调用：抛错即回落到给定默认值 */
function safeCall<T>(fn: () => T, fallback: T): T {
  try {
    return fn();
  } catch {
    return fallback;
  }
}