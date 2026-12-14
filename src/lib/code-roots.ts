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
 * 1. **只认精确映射**（2026-12-14 起连单库也不回落任何"默认目录"）
 *    视图成员回落会让所有成员指向同一仓库；关联库 / 关联资源同理（`resolveByScopeOnly` 的注释）。
 *    未映射的库 = 没有可读根，由上层决定是硬错（分析）还是少挂工具（对话）。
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
  type SharedResourceEntry,
} from './chat/prompt-config.js';
import { validateTargetRootDir } from './events/analysis-fs-tools.js';
import { isDirSyncing } from './dir-sync-runner.js';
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
  /** 关联资源目录超过可读根上限（`MAX_CODE_ROOTS`）被跳过 */
  | 'resource-limit'
  /** 该目录正在 git 同步（工作区半更新，不读） */
  | 'syncing'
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
  /** 该根的来源：主 scope / 视图成员 / 关联库 / 关联资源目录（展示与排错用） */
  readonly source: 'scope' | 'view-member' | 'linked' | 'resource';
  /**
   * 关联资源来源（`source='resource'` 时才有）：资源名 + 归属库。
   * 描述（KIAGENTS.md）按 `{ownerScope, resourceName}` 定位，不能按 `label` 猜 ——
   * 同名资源可能挂在两个不同的库下。
   */
  readonly resourceName?: string;
  readonly ownerScope?: string;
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
   * 按 scope 的关联资源目录（R3）。视图会话取成员并集；与主根 / 关联库共享
   * `MAX_CODE_ROOTS` 额度 —— 多根 grep 会打满 IO，额度不能只对新类型放水。
   */
  resourcesByScope?: Record<string, readonly SharedResourceEntry[]>;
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
 * ⚠️ **一次性问答（`ki_ask`）的开关在工具层**：`read_source=true` 时由
 *    `mcp-tools/ask.ts` 解析并下传 `codeRoots`，本函数只负责“给定 scope 能读哪些根”。
 *    默认关闭时 ask 通道不会走到这里（`toolFace === 'ask'` 且未开启）。
 */
export function resolveCodeRoots(args: ResolveCodeRootsArgs): CodeRootsResolution {
  const { config, scope, targetDirs } = args;

  // ① 展开视图。`ViewError` 的两种码与旧实现保持一字不差。
  let targets;
  try {
    targets = resolveScopeTargets(config, scope);
  } catch (err) {
    if (err instanceof ViewError && err.code === 'VIEW_EMPTY') {
      return { ...EMPTY, skipped: [{ label: scope, reason: 'view-empty' }], views: [scope] };
    }
    process.stderr.write(`[code-roots] 解析 scope「${scope}」失败：${(err as Error).message}\n`);
    // 视图文件坏了不代表单库没配置：单库仍按精确映射工作（这个 scope 可能就是视图，
    // 借别的库的目录会读错仓库）。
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

  /** 直接构造（资源根要带 resourceName / ownerScope，走不了 addRoot 的合并路径） */
  const makeRoot = (
    label: string,
    realRoot: string,
    source: ResolvedCodeRoot['source'],
    primary: boolean,
  ): ResolvedCodeRoot => ({ label, realRoot, aliases: [], primary, source });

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

  /**
   * 资源根的标签：优先用资源名（AI 好记、也是描述里的名字）。
   * 与既有根标签撞名时加后缀 —— fs_* 的 `root` 参数按标签定位，重名会让两个根不可区分。
   */
  const rootLabelFor = (name: string): string => {
    const taken = new Set([...byRealRoot.values()].map((r) => r.label));
    if (!taken.has(name)) return name;
    for (let i = 2; i < 100; i += 1) {
      const candidate = `${name}#${i}`;
      if (!taken.has(candidate)) return candidate;
    }
    return `${name}#x`;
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
    if (isDirSyncing(checked.realRoot)) return { ...EMPTY, skipped: [{ label: scope, reason: 'syncing' }] };
    effectiveScopes.push(scope);
    addRoot(scope, checked.realRoot, 'scope', true);
  }

  // ③ 关联库（仅 byScope 精确映射）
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
      if (isDirSyncing(checked.realRoot)) {
        skipped.push({ label: lib, reason: 'syncing' });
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

  /*
   * ④ 关联资源目录（R3，2026-12-14）。
   *
   * 与关联库的区别：关联库是「另一个库」的目录（描述落对方库的根），
   * 关联资源是「当前库还要参考的目录」——描述落在**当前库**的 `<资源名>/KIAGENTS.md`。
   * 视图会话取成员并集：每个资源仍归属它被配置时的那个成员库。
   */
  const resourceEntries: Array<{ ownerScope: string; name: string; dir: string }> = [];
  const byScopeResources = args.resourcesByScope ?? {};
  for (const owner of effectiveScopes) {
    for (const entry of byScopeResources[owner] ?? []) {
      resourceEntries.push({ ownerScope: owner, name: entry.name, dir: entry.dir });
    }
  }
  for (const entry of resourceEntries) {
    const checked = validateTargetRootDir(entry.dir);
    if (!checked.ok) {
      skipped.push({ label: entry.name, reason: 'unreadable' });
      continue;
    }
    if (isDirSyncing(checked.realRoot)) {
      skipped.push({ label: entry.name, reason: 'syncing' });
      continue;
    }
    if (byRealRoot.has(checked.realRoot)) {
      // 与既有根同目录：只记别名（描述仍按资源身份读，alias 仅用于展示）
      addRoot(rootLabelFor(entry.name), checked.realRoot, 'resource', false);
      continue;
    }
    if (byRealRoot.size >= MAX_CODE_ROOTS) {
      skipped.push({ label: entry.name, reason: 'resource-limit' });
      continue;
    }
    const root = makeRoot(rootLabelFor(entry.name), checked.realRoot, 'resource', false);
    byRealRoot.set(checked.realRoot, { ...root, resourceName: entry.name, ownerScope: entry.ownerScope });
  }

  return {
    roots: [...byRealRoot.values()],
    skipped,
    truncated,
    views: [...targets.views],
  };
}