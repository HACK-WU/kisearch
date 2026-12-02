/**
 * code-roots.ts —— 可读代码根的**唯一解析点**（2026-12-02 · 事件 #121）
 *
 * ═══ 为什么要有这个模块 ═══
 * 改造前同一份 `byScope` 配置在四条链路上各有各的解释：
 *   · 页面对话（`chat/code-tools.ts`）：单库 `byScope → defaultDir`，视图只取成员 `byScope`；
 *   · 主分析（`events/analysis-runner.ts`）：主根 + 关联库，跳过原因构造后无人消费；
 *   · 追问（`events/analysis-ask-runner.ts`）：单根，明确不认关联边；
 *   · 一次性问答（`chat/ask/ask-runner.ts`）：恒不装配 `fs_*`。
 * 结果是「配了关联库却读不到」且没有任何提示。本模块把前三处的解析收敛成一份，
 * 口径差异不再靠人记，而是被**同一个函数**强制。
 *
 * ═══ 三条口径（改动前先读）═══
 * 1. **单库回落 `defaultDir`，视图成员 / 关联库绝不回落**
 *    视图成员回落会让所有成员指向同一仓库；关联库回落同理（`resolveByScopeOnly` 的注释）。
 * 2. **关联库取自动态边，不取视图成员**
 *    关联是运维期可变配置，每轮现算（与 `chat-routes` 注入关联块同口径）。
 * 3. **`forbidden` 一律丢弃，绝不外泄**
 *    关联解析里"无权访问"的库名属于敏感信息（`scope-links.ts` 的类型注释明确写了
 *    "不得据此向用户提示"）。本模块只把 `unmapped` / `unreadable` 交给上层展示。
 *
 * ═══ 失败方向 ═══
 * 关联解析抛错 → 当作没有关联（读主根照常）；单库 / 视图解析抛错 → 沿用旧行为
 * （`view-empty` / `view-error`）。任何一步都不阻断对话或分析。
 */

import { resolveScopeTargets, ViewError } from './scope-view.js';
import { resolveScopeLinks } from './scope-links.js';
import {
  resolveAnalysisTargetDir,
  resolveByScopeOnly,
  type AnalysisTargetConfig,
} from './chat/prompt-config.js';
import { validateTargetRootDir } from './events/analysis-fs-tools.js';
import type { KiConfig } from './config.js';

/** 单次可读根上限：与分析侧 `ANALYSIS_MAX_CODE_ROOTS` 同值（多根 grep 会打满 IO） */
export const MAX_CODE_ROOTS = 5;

/**
 * 未参与读取的原因码（**这里是唯一定义**）。
 *
 * 前端契约 `chat/code-tools-types.ts::CodeRootSkipReason` 由它派生（`| 'forbidden'`），
 * 两边不再各写一份 —— 否则加码时必然有一侧漏掉，界面表现为"原因空白"。
 *
 * `forbidden` 不在此列：它由 `chat/routes` 的鉴权前置产生，本模块有意不产出 ——
 * "你无权访问 X"会泄露库名存在性（见文件头第 3 条口径）。
 */
export type CodeRootSkipCode =
  | 'unmapped'
  | 'unreadable'
  | 'strict-skipped'
  | 'view-empty'
  | 'view-error'
  /** 关联库没配代码目录（与成员库 `unmapped` 分开：下一步动作不同） */
  | 'linked-unmapped'
  /** 关联库配了目录但读不到 */
  | 'linked-unreadable';

/** 一个可读根。`primary` 只在分析域有意义（对话侧忽略） */
export interface ResolvedCodeRoot {
  /** 根标签 = 库名，作为 `fs_*` 的 `root` 入参 */
  readonly label: string;
  /** `validateTargetRootDir` 之后的真实路径 */
  readonly realRoot: string;
  /** 同一 `realRoot` 的其它库名：仅展示，不作为 `root` 入参 */
  readonly aliases: readonly string[];
  /** true = 当前 scope 自身（分析侧据此判主根）；关联库 / 视图成员均为 false */
  readonly primary: boolean;
  /** 该根的来源：主 scope / 视图成员 / 关联库（展示与排错用） */
  readonly source: 'scope' | 'view-member' | 'linked';
}

export interface CodeRootsResolution {
  readonly roots: readonly ResolvedCodeRoot[];
  readonly skipped: ReadonlyArray<{ label: string; reason: CodeRootSkipCode }>;
  /** 关联库因超出上限被截断的条数（0 = 未截断） */
  readonly truncated: number;
  /** 视图名（非视图请求为空数组）；上层据此判断"本次是视图会话" */
  readonly views: readonly string[];
}

export interface ResolveCodeRootsArgs {
  config: KiConfig;
  /** 当前会话 / 事件的 scope（可以是视图名） */
  scope: string;
  targetDirs?: AnalysisTargetConfig;
  /**
   * 授权集：`null` = 本机不限权，`undefined` = 未知（**按不限权处理**）。
   * 关联库会按它剔除无权项（剔除结果不外泄）。
   */
  authScopes?: readonly string[] | null;
  /** 测试注入：跳过真实读配置 */
  deps?: {
    links?: (effectiveScopes: string[]) => { links: Array<{ to: string }> };
  };
}

const EMPTY: CodeRootsResolution = { roots: [], skipped: [], truncated: 0, views: [] };

/**
 * 解析可读代码根（**全仓唯一入口**）。
 *
 * ⚠️ **为什么没有「一次性问答」模式**：`chat/ask/ask-runner.ts` 的通道整条不装配
 *    `fs_*`（`toolFace === 'ask'` 时连解析都不做）。给它留一个 `includeLinked` 开关
 *    等于留一条永远走不到的代码路径 —— 早先版本有过，已按"不写死分支"原则删掉。
 *    若将来该通道真要读代码，它应该直接调本函数，而不是加旁路。
 *
 * 顺序：展开视图 → 取主/成员根（`byScope`，单库可回落 `defaultDir`）→ 按 realRoot 去重
 * → 追加关联库（仅 `byScope`）→ 截断到 {@link MAX_CODE_ROOTS}。
 */
export function resolveCodeRoots(args: ResolveCodeRootsArgs): CodeRootsResolution {
  const { config, scope, targetDirs } = args;
  const includeLinked = args.includeLinked !== false;

  // ① 展开视图。`ViewError` 的两种码与旧实现保持一字不差。
  let targets;
  try {
    targets = resolveScopeTargets(config, scope);
  } catch (err) {
    if (err instanceof ViewError && err.code === 'VIEW_EMPTY') {
      return { ...EMPTY, skipped: [{ label: scope, reason: 'view-empty' }], views: [scope] };
    }
    process.stderr.write(`[code-roots] 解析 scope「${scope}」失败：${(err as Error).message}\n`);
    // 视图文件坏了不代表单库没配置：单库仍按精确映射工作，但**绝不回落 defaultDir**
    // （这个 scope 可能就是视图，回落会读错仓库）。
    const dir = resolveByScopeOnly(targetDirs, scope);
    if (!dir) return { ...EMPTY, skipped: [{ label: scope, reason: 'view-error' }] };
    const checked = validateTargetRootDir(dir);
    if (!checked.ok) return { ...EMPTY, skipped: [{ label: scope, reason: 'unreadable' }] };
    return {
      roots: [{ label: scope, realRoot: checked.realRoot, aliases: [], primary: true, source: 'scope' }],
      skipped: [],
      truncated: 0,
      views: [],
    };
  }

  const isView = targets.views.length > 0;
  const byRealRoot = new Map<string, ResolvedCodeRoot>();
  const skipped: Array<{ label: string; reason: CodeRootSkipCode }> = [];
  /** 参与关联解析的物理库（主 scope 或视图成员） */
  const effectiveScopes: string[] = [];

  /** 去重写入：同一 realRoot 只留一个根，其余库名进 aliases */
  const addRoot = (
    label: string,
    realRoot: string,
    source: ResolvedCodeRoot['source'],
    primary: boolean,
  ): void => {
    const existing = byRealRoot.get(realRoot);
    if (existing) {
      // 主 scope 已有的根不因后来者降级：primary 一旦为 true 保持
      byRealRoot.set(realRoot, {
        ...existing,
        primary: existing.primary || primary,
        aliases: existing.aliases.includes(label) ? [...existing.aliases] : [...existing.aliases, label],
      });
      return;
    }
    byRealRoot.set(realRoot, { label, realRoot, aliases: [], primary, source });
  };

  // ② 主根 / 成员根
  if (isView) {
    for (const member of targets.skipped) {
      skipped.push({ label: member.scope, reason: 'strict-skipped' });
    }
    for (const member of targets.scopes) {
      effectiveScopes.push(member);
      const dir = resolveByScopeOnly(targetDirs, member);
      if (!dir) {
        skipped.push({ label: member, reason: 'unmapped' });
        continue;
      }
      const checked = validateTargetRootDir(dir);
      if (!checked.ok) {
        skipped.push({ label: member, reason: 'unreadable' });
        continue;
      }
      addRoot(member, checked.realRoot, 'view-member', false);
    }
  } else {
    const dir = resolveAnalysisTargetDir(targetDirs, scope);
    if (!dir) return EMPTY;
    const checked = validateTargetRootDir(dir);
    if (!checked.ok) return { ...EMPTY, skipped: [{ label: scope, reason: 'unreadable' }] };
    effectiveScopes.push(scope);
    addRoot(scope, checked.realRoot, 'scope', true);
  }

  // ③ 关联库（仅 byScope 精确映射，**不回落 defaultDir**）
  let truncated = 0;
  if (effectiveScopes.length > 0) {
    let linked: readonly string[] = [];
    try {
      if (args.deps?.links) {
        linked = args.deps.links(effectiveScopes).links.map((l) => l.to);
      } else {
        /*
         * 视图会话要取**全部成员**的出边并集，单库只取自己。
         *
         * ⚠️ 这里**必须用 `effectiveScopes`（已过 strict 白名单校验的结果），
         * 不能重新 `expandViewScopes`**：后者不校验白名单，会把 strict 模式下
         * 被剔除的成员重新放回来 —— 等于用一条关联边绕过了治理边界。
         */
        linked = resolveScopeLinks({
          config,
          effectiveScopes,
          // 未传（undefined）= 不限权。关联解析内部把 null 视作 all。
          authScopes: (args.authScopes ?? null) as string[] | null,
        }).links.map((l) => l.to);
      }
    } catch (err) {
      // 关联是增强项：解析失败只记一行，主根照常可用
      process.stderr.write(`[code-roots] 关联库解析失败（${scope}）：${(err as Error).message}\n`);
      linked = [];
    }

    for (const lib of linked) {
      if (lib === scope) continue; // 自环防御：关联指向自己时不必重复成根
      const dir = resolveByScopeOnly(targetDirs, lib);
      if (!dir) {
        skipped.push({ label: lib, reason: 'linked-unmapped' });
        continue;
      }
      const checked = validateTargetRootDir(dir);
      if (!checked.ok) {
        skipped.push({ label: lib, reason: 'linked-unreadable' });
        continue;
      }
      // 与既有根同目录：只在 aliases 里记名，不新增根（避免同名文件在两个根下串台）
      if (byRealRoot.has(checked.realRoot)) {
        addRoot(lib, checked.realRoot, 'linked', false);
        continue;
      }
      if (byRealRoot.size >= MAX_CODE_ROOTS) {
        truncated += 1;
        continue;
      }
      addRoot(lib, checked.realRoot, 'linked', false);
    }
  }

  return {
    roots: [...byRealRoot.values()],
    skipped,
    truncated,
    views: [...targets.views],
  };
}