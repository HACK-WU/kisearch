/**
 * event-code-roots.ts —— 工作区模式下的有效代码根解析（REQ-20261215-003 · S-06）
 *
 * 复用 code-roots.ts::resolveCodeRoots（唯一根解析），仅把命中工作区的根 realRoot
 * 替换为 worktreePath/relativeRoot；其余根 / 顺序 / label / 来源元数据不变。
 */

import path from 'node:path';
import type { KiConfig } from '../config.js';
import {
  resolveCodeRoots,
  type CodeRootsResolution,
  type ResolvedCodeRoot,
} from '../code-roots.js';
import {
  resolveSharedTargetDirs,
  resolveSharedResources,
  type PromptConfig,
} from '../chat/prompt-config.js';
import { GovernanceError } from '../governance-errors.js';
import type { AnalysisCodeRoot } from './analysis-fs-tools.js';
import type { EventWorkspaceRecord } from './types.js';

export interface EventRootContext {
  /** 已替换工作树路径的有效根（保留原顺序 / 元数据） */
  resolved: CodeRootsResolution;
  /** 供 fsCtx 使用的同序根 */
  fsRoots: AnalysisCodeRoot[];
  /** 主有效根（原主根命中则为其工作树映射子目录，否则原主根） */
  primaryRealRoot: string;
  /** null = legacy */
  workspace: EventWorkspaceRecord | null;
}

export function resolveEventRootContext(args: {
  config: KiConfig;
  scope: string;
  promptConfig: PromptConfig;
  authScopes?: readonly string[] | null;
  workspace: EventWorkspaceRecord | null;
}): EventRootContext {
  const base = resolveCodeRoots({
    config: args.config,
    scope: args.scope,
    targetDirs: resolveSharedTargetDirs(args.promptConfig),
    resourcesByScope: resolveSharedResources(args.promptConfig),
    ...(args.authScopes !== undefined ? { authScopes: args.authScopes } : {}),
  });

  if (!args.workspace) {
    const fsRoots: AnalysisCodeRoot[] = base.roots.map((r) => ({
      label: r.label,
      realRoot: r.realRoot,
      primary: r.primary,
    }));
    const primary = base.roots.find((r) => r.primary) ?? base.roots[0];
    return { resolved: base, fsRoots, primaryRealRoot: primary?.realRoot ?? '', workspace: null };
  }

  const ws = args.workspace;
  const sourceRoot = path.resolve(ws.sourceRoot);
  let matched = false;
  const roots: ResolvedCodeRoot[] = base.roots.map((root) => {
    if (path.resolve(root.realRoot) !== sourceRoot) return root;
    matched = true;
    return {
      ...root,
      realRoot: path.join(ws.worktreePath, ws.relativeRoot),
    };
  });
  if (!matched) {
    throw new GovernanceError(
      'EVENT_WORKSPACE_REPO_NOT_FOUND',
      `工作区记录的配置代码根已不存在（${ws.rootLabel}），请检查 AI 资源代码目录配置`,
    );
  }
  const resolved: CodeRootsResolution = { ...base, roots };
  const fsRoots: AnalysisCodeRoot[] = roots.map((r) => ({
    label: r.label,
    realRoot: r.realRoot,
    primary: r.primary,
  }));
  const primaryRoot = roots.find((r) => r.primary) ?? roots[0];
  return {
    resolved,
    fsRoots,
    primaryRealRoot: primaryRoot?.realRoot ?? '',
    workspace: ws,
  };
}
