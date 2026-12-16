/**
 * workspace-service.ts —— 事件 AI 工作区编排（REQ-20261215-003 · S-05）
 *
 * 职责：
 *   · 有提交记录时按事件 origin/branch/锚点提交准备唯一工作区（复用 / 同路径更新 / 原地重建 / 创建）；
 *   · 只按已配置代码根匹配 remote，只 fetch 本地 remote；绝不 clone 事件 origin、不改用户工作区；
 *   · 事件删除清理、daemon 启动清理无主残留、断点续跑只校验。
 */

import fs from 'node:fs';
import path from 'node:path';
import { loadConfig, type KiConfig } from '../config.js';
import {
  readPromptConfig,
  defaultPromptConfig,
  resolveSharedTargetDirs,
  resolveSharedResources,
  type PromptConfig,
} from '../chat/prompt-config.js';
import { resolveCodeRoots, type ResolvedCodeRoot } from '../code-roots.js';
import { listAllScopes } from '../scope.js';
import { GovernanceError } from '../governance-errors.js';
import { isValidBranchName, maskRemoteUrl } from '../git-sync.js';
import {
  probeGitRepo,
  findMatchingRemote,
  resolveFullCommit,
  localBranchContainsCommit,
  fetchRemoteBranch,
  remoteBranchContainsCommit,
  addDetachedWorktree,
  switchWorktreeDetached,
  inspectWorktree,
  removeWorktree,
  pruneWorktrees,
  type GitWorktreeResult,
} from '../git-worktree.js';
import { readCommitsDoc } from './commits-store.js';
import { findEventIn, getEventPath, readAllEvents } from './store.js';
import {
  getEventWorkspacePath,
  getEventWorktreePath,
  getEventWorktreesDir,
  isSafeWorkspaceEventId,
  readEventWorkspace,
  writeEventWorkspace,
  removeEventWorkspaceFile,
  listWorkspaceEventIds,
  resolveWorkspaceMappedRoot,
  withWorkspaceLock,
} from './workspace-store.js';
import { validateTargetRootDir } from './analysis-fs-tools.js';
import type { EventCommitsDoc, EventCommitRecord, EventWorkspaceRecord } from './types.js';

export interface WorkspaceServiceDeps {
  loadConfigFn?: () => KiConfig;
  nowFn?: () => number;
}

export type WorkspacePrepareResult =
  | { mode: 'legacy'; workspace: null }
  | { mode: 'workspace'; workspace: EventWorkspaceRecord; action: 'created' | 'reused' | 'updated' };

const RESUME_UNAVAILABLE_MESSAGE = '工作区已更新或不可用，请重新分析';
/** 删除事件时若工作区锁被后台准备短时占用，等待重试的上限与间隔 */
const CLEANUP_LOCK_RETRY_MS = 5_000;
const CLEANUP_LOCK_RETRY_INTERVAL_MS = 50;

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function workspaceStepTitle(action: 'created' | 'reused' | 'updated'): string {
  if (action === 'created') return '准备工作区：创建工作树';
  if (action === 'updated') return '准备工作区：更新到最新提交';
  return '准备工作区：复用已有工作区';
}

function wsError(code: ConstructorParameters<typeof GovernanceError>[0], message: string, details?: Record<string, unknown>): GovernanceError {
  return new GovernanceError(code, message, details);
}

function gitFailure<T>(res: Extract<GitWorktreeResult<T>, { ok: false }>, phase: 'probe' | 'fetch' | 'create' | 'update'): never {
  if (res.code === 'GIT_UNAVAILABLE') {
    throw wsError('EVENT_WORKSPACE_GIT_UNAVAILABLE', '未找到可用的 git 可执行文件，无法准备工作区');
  }
  if (res.code === 'BRANCH_NOT_FOUND') {
    throw wsError('EVENT_WORKSPACE_BRANCH_NOT_FOUND', `事件分支不存在或不可用：${res.error}`);
  }
  if (res.code === 'COMMIT_NOT_FOUND') {
    throw wsError('EVENT_WORKSPACE_COMMIT_NOT_FOUND', `事件提交不存在或不在分支历史上：${res.error}`);
  }
  if (res.code === 'FETCH_FAILED') {
    throw wsError('EVENT_WORKSPACE_FETCH_FAILED', `更新远端分支失败：${res.error}`);
  }
  if (phase === 'update') {
    throw wsError('EVENT_WORKSPACE_UPDATE_FAILED', `更新工作区失败：${res.error}`);
  }
  if (phase === 'create' || res.code === 'WORKTREE_FAILED') {
    throw wsError('EVENT_WORKSPACE_CREATE_FAILED', `创建 / 校验工作树失败：${res.error}`);
  }
  throw wsError('EVENT_WORKSPACE_REPO_NOT_FOUND', `无法准备事件工作区：${res.error}`);
}

function titleOf(description: string): string {
  const first = description.split(/\r?\n/, 1)[0]?.trim() ?? '';
  return first || description.trim();
}

interface Anchor {
  origin: string;
  branch: string;
  hash: string;
  title: string;
}

/** 从事件提交记录选锚点（按 committedAt ?? reportedAt 最大；同值取 reportedAt 大者；再同值取数组靠后者） */
function pickAnchor(doc: EventCommitsDoc): Anchor {
  const origin = String(doc.origin ?? '').trim();
  if (!origin) {
    throw wsError('EVENT_WORKSPACE_REPO_NOT_FOUND', '事件提交记录缺少 origin，无法匹配代码仓库');
  }
  const branch = String(doc.branch ?? doc.commits[0]?.branch ?? '').trim();
  if (!branch || !isValidBranchName(branch)) {
    throw wsError('EVENT_WORKSPACE_BRANCH_NOT_FOUND', `事件分支名不合法或为空：${branch || '（空）'}`);
  }
  let anchor: EventCommitRecord | null = null;
  let bestTime = -Infinity;
  let bestReported = -Infinity;
  for (const c of doc.commits) {
    const time = typeof c.committedAt === 'number' && Number.isFinite(c.committedAt)
      ? c.committedAt
      : c.reportedAt;
    if (time > bestTime || (time === bestTime && c.reportedAt >= bestReported)) {
      anchor = c;
      bestTime = time;
      bestReported = c.reportedAt;
    }
  }
  const rawHash = String(anchor?.hash ?? '').trim().toLowerCase();
  if (!anchor || !/^[0-9a-f]{6,64}$/.test(rawHash)) {
    throw wsError('EVENT_WORKSPACE_COMMIT_MISSING', '事件最新提交缺少有效的 commit hash，无法对齐工作区');
  }
  return { origin, branch, hash: rawHash, title: titleOf(anchor.description ?? '') };
}

function resolvePromptConfig(config: KiConfig, provided?: PromptConfig): PromptConfig {
  if (provided) return provided;
  try {
    return readPromptConfig(config).config;
  } catch {
    return defaultPromptConfig();
  }
}

function resolveRoots(
  config: KiConfig,
  scope: string,
  promptConfig: PromptConfig,
  authScopes: readonly string[] | null | undefined,
): readonly ResolvedCodeRoot[] {
  const resolution = resolveCodeRoots({
    config,
    scope,
    targetDirs: resolveSharedTargetDirs(promptConfig),
    resourcesByScope: resolveSharedResources(promptConfig),
    ...(authScopes !== undefined ? { authScopes } : {}),
  });
  return resolution.roots;
}

function findRecordRoot(roots: readonly ResolvedCodeRoot[], record: EventWorkspaceRecord): ResolvedCodeRoot | null {
  const want = path.resolve(record.sourceRoot);
  return roots.find((r) => path.resolve(r.realRoot) === want) ?? null;
}

function validateRunRoot(workspace: EventWorkspaceRecord): string {
  const workRoot = resolveWorkspaceMappedRoot(workspace);
  const checked = validateTargetRootDir(workRoot);
  if (!checked.ok) {
    throw wsError(
      'EVENT_WORKSPACE_CREATE_FAILED',
      `工作区映射目录不可用：${checked.error}`,
      { path: workRoot },
    );
  }
  return checked.realRoot;
}

/** 在命中仓库中验证 branch 包含锚点 commit（本地优先，必要时 fetch 远端） */
async function verifyAnchorInRepo(
  repoRoot: string,
  origin: string,
  branch: string,
  hash: string,
): Promise<{ fullHash: string; remoteName: string }> {
  const remote = await findMatchingRemote(repoRoot, origin);
  if (!remote) {
    throw wsError('EVENT_WORKSPACE_REPO_NOT_FOUND', `已配置仓库的 remote 与事件 origin 不匹配（${maskRemoteUrl(origin) ?? '（无法识别）'}）`);
  }
  let fullHash = await resolveFullCommit(repoRoot, hash);
  if (fullHash) {
    const local = await localBranchContainsCommit(repoRoot, branch, fullHash);
    if (local.containsCommit) return { fullHash, remoteName: remote.name };
  }
  const fetched = await fetchRemoteBranch(repoRoot, remote.name, branch);
  if (!fetched.ok) gitFailure(fetched, 'fetch');
  if (!fullHash) fullHash = await resolveFullCommit(repoRoot, hash);
  if (!fullHash) {
    throw wsError('EVENT_WORKSPACE_COMMIT_NOT_FOUND', `事件提交 ${hash} 在仓库中不存在`);
  }
  const contains = await remoteBranchContainsCommit(repoRoot, remote.name, branch, fullHash);
  if (!contains) {
    throw wsError(
      'EVENT_WORKSPACE_COMMIT_NOT_FOUND',
      `事件提交 ${fullHash.slice(0, 12)} 不在分支「${branch}」的提交历史上`,
    );
  }
  return { fullHash, remoteName: remote.name };
}

function lstatSafe(target: string): fs.Stats | null {
  try {
    return fs.lstatSync(target);
  } catch {
    return null;
  }
}

/** 清理确定性的工作区目录 + 记录（不跟随 symlink） */
async function cleanupWorkspaceStorage(
  scope: string,
  eventId: string,
  repoRootHint?: string | null,
): Promise<{ removed: boolean; warning?: string }> {
  const expected = getEventWorktreePath(scope, eventId);
  const warnings: string[] = [];
  const stat = lstatSafe(expected);
  let removed = false;
  if (stat) {
    if (!stat.isDirectory() || stat.isSymbolicLink()) {
      try {
        fs.rmSync(expected, { force: true });
        removed = true;
      } catch (err) {
        warnings.push(`删除工作区路径失败：${(err as Error).message}`);
      }
    } else {
      let gitRemoved = false;
      if (repoRootHint) {
        const res = await removeWorktree(repoRootHint, expected);
        if (res.ok) {
          gitRemoved = true;
          removed = true;
        } else if (res.code === 'GIT_UNAVAILABLE') {
          warnings.push('git 不可用，回退为目录删除');
        }
        await pruneWorktrees(repoRootHint).catch(() => undefined);
      }
      if (!gitRemoved && lstatSafe(expected)) {
        try {
          fs.rmSync(expected, { recursive: true, force: true });
          removed = true;
        } catch (err) {
          warnings.push(`删除工作区目录失败：${(err as Error).message}`);
        }
      }
      if (repoRootHint) await pruneWorktrees(repoRootHint).catch(() => undefined);
    }
  }
  removeEventWorkspaceFile(scope, eventId);
  return { removed, ...(warnings.length > 0 ? { warning: warnings.join('；') } : {}) };
}

async function inspectUsableRecord(record: EventWorkspaceRecord): Promise<boolean> {
  const inspected = await inspectWorktree(record.worktreePath);
  if (!inspected.ok) {
    if (inspected.code === 'GIT_UNAVAILABLE') {
      throw wsError('EVENT_WORKSPACE_GIT_UNAVAILABLE', '未找到可用的 git 可执行文件，无法校验工作区');
    }
    return false;
  }
  if (inspected.value.headCommit !== record.commitHash || !inspected.value.clean) return false;
  try {
    validateRunRoot(record);
  } catch {
    return false;
  }
  return true;
}

const prepQueues = new Map<string, Promise<void>>();

async function runWorkspaceQueue<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const previous = prepQueues.get(key) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => { release = resolve; });
  const tail = previous.then(() => current);
  prepQueues.set(key, tail);
  await previous;
  try {
    return await fn();
  } finally {
    release();
    if (prepQueues.get(key) === tail) prepQueues.delete(key);
  }
}

function eventExists(scope: string, eventId: string): boolean {
  if (isSafeWorkspaceEventId(eventId)) return fs.existsSync(getEventPath(scope, eventId));
  return findEventIn(readAllEvents(scope), eventId) !== null;
}

export async function prepareEventWorkspace(
  scope: string,
  eventId: string,
  opts?: {
    config?: KiConfig;
    promptConfig?: PromptConfig;
    authScopes?: readonly string[] | null;
    deps?: WorkspaceServiceDeps;
    /** 已有分析在跑时禁止切换共享工作树提交（由调用方按活动运行态传入） */
    draftRunning?: boolean;
  },
): Promise<WorkspacePrepareResult> {
  const doc = readCommitsDoc(scope, eventId);
  if (!doc || doc.commits.length === 0) return { mode: 'legacy', workspace: null };
  const anchor = pickAnchor(doc);
  const config = opts?.config ?? opts?.deps?.loadConfigFn?.() ?? loadConfig();
  const promptConfig = resolvePromptConfig(config, opts?.promptConfig);
  const now = opts?.deps?.nowFn?.() ?? Date.now();

  return runWorkspaceQueue(`${scope}\u0000${eventId}`, async () => {
    try {
      return await withWorkspaceLock(scope, eventId, 'event-workspace-prepare', async () => {
        if (!eventExists(scope, eventId)) {
          // 事件删除竞态：清理可能残留的工作区后失败，避免把已删事件的工作树留在盘上
          const stale = readEventWorkspace(scope, eventId);
          await cleanupWorkspaceStorage(scope, eventId, stale?.repoRoot ?? null);
          throw wsError('EVENT_NOT_FOUND', `事件 ${eventId} 不存在`);
        }
        const roots = resolveRoots(config, scope, promptConfig, opts?.authScopes);
        const worktreePath = getEventWorktreePath(scope, eventId);
        const existing = readEventWorkspace(scope, eventId);

        if (existing) {
          const rootMatched = findRecordRoot(roots, existing) !== null;
          if (!rootMatched) {
            throw wsError(
              'EVENT_WORKSPACE_REPO_NOT_FOUND',
              `工作区记录的配置代码根当前不可用或未授权（${existing.rootLabel}），已保留已有工作区`,
              { rootLabel: existing.rootLabel },
            );
          }
          const matchesEvent = existing.origin === anchor.origin && existing.branch === anchor.branch;
          const usable = matchesEvent ? await inspectUsableRecord(existing) : false;
          if (usable) {
            const sameCommit = existing.commitHash === anchor.hash
              || (anchor.hash.length < 40 && existing.commitHash.startsWith(anchor.hash));
            if (sameCommit) {
              if (!eventExists(scope, eventId)) {
                await cleanupWorkspaceStorage(scope, eventId, existing.repoRoot);
                throw wsError('EVENT_NOT_FOUND', `事件 ${eventId} 不存在`);
              }
              return { mode: 'workspace' as const, workspace: existing, action: 'reused' as const };
            }
            if (opts?.draftRunning) {
              throw wsError('EVENT_WORKSPACE_BUSY', '该事件正在分析中，工作区暂不切换提交，请稍后重试');
            }
            // 同路径更新：先验证新锚点（失败不动旧记录 / 旧工作区）
            const verified = await verifyAnchorInRepo(existing.repoRoot, anchor.origin, anchor.branch, anchor.hash);
            if (verified.fullHash !== existing.commitHash) {
              const switched = await switchWorktreeDetached(worktreePath, verified.fullHash);
              if (!switched.ok) {
                // 同路径原地重建（不新建第二个工作区）
                const removed = await cleanupWorkspaceStorage(scope, eventId, existing.repoRoot);
                if (removed.warning) {
                  throw wsError('EVENT_WORKSPACE_UPDATE_FAILED', `更新工作区失败：${removed.warning}`);
                }
                const added = await addDetachedWorktree(existing.repoRoot, worktreePath, verified.fullHash);
                if (!added.ok) {
                  removeEventWorkspaceFile(scope, eventId);
                  gitFailure(added, 'update');
                }
              }
            }
            try {
              validateRunRoot({ ...existing, commitHash: verified.fullHash });
            } catch (err) {
              await cleanupWorkspaceStorage(scope, eventId, existing.repoRoot);
              throw wsError('EVENT_WORKSPACE_UPDATE_FAILED', `更新工作区失败：${(err as Error).message}`);
            }
            if (!eventExists(scope, eventId)) {
              await cleanupWorkspaceStorage(scope, eventId, existing.repoRoot);
              throw wsError('EVENT_NOT_FOUND', `事件 ${eventId} 不存在`);
            }
            const updated: EventWorkspaceRecord = {
              ...existing,
              commitHash: verified.fullHash,
              commitTitle: anchor.title,
              updatedAt: now,
            };
            writeEventWorkspace(scope, updated);
            return { mode: 'workspace' as const, workspace: updated, action: 'updated' as const };
          }
          await cleanupWorkspaceStorage(scope, eventId, existing.repoRoot);
        } else {
          // 记录不存在时也清理可能残留的确定性目录（不信任任何外部路径）
          await cleanupWorkspaceStorage(scope, eventId, null);
        }

        // 首次创建：只在当前可读代码根的 Git 仓库中匹配 remote
        let matched: {
          root: ResolvedCodeRoot;
          repoRoot: string;
          relativeRoot: string;
        } | null = null;
        for (const root of roots) {
          const probe = await probeGitRepo(root.realRoot);
          if (!probe.ok) {
            if (probe.code === 'GIT_UNAVAILABLE') gitFailure(probe, 'probe');
            continue;
          }
          const remote = await findMatchingRemote(probe.value.repoRoot, anchor.origin);
          if (remote) {
            matched = { root, repoRoot: probe.value.repoRoot, relativeRoot: probe.value.relativeRoot };
            break;
          }
        }
        if (!matched) {
          throw wsError(
            'EVENT_WORKSPACE_REPO_NOT_FOUND',
            `未在已配置代码目录中找到 remote 匹配事件 origin 的 Git 仓库（${maskRemoteUrl(anchor.origin) ?? '无法识别 origin'}）；不会按 origin 自动 clone`,
          );
        }
        const verified = await verifyAnchorInRepo(matched.repoRoot, anchor.origin, anchor.branch, anchor.hash);

        // 预清理确定性路径（上面已清理过；add 前 prune 在 git 模块内处理）
        const added = await addDetachedWorktree(matched.repoRoot, worktreePath, verified.fullHash);
        if (!added.ok) gitFailure(added, 'create');

        const record: EventWorkspaceRecord = {
          version: 1,
          eventId,
          origin: anchor.origin,
          branch: anchor.branch,
          sourceRoot: matched.root.realRoot,
          rootLabel: matched.root.label,
          rootSource: matched.root.source,
          repoRoot: matched.repoRoot,
          relativeRoot: matched.relativeRoot,
          worktreePath,
          commitHash: verified.fullHash,
          commitTitle: anchor.title,
          createdAt: now,
          updatedAt: now,
        };
        try {
          validateRunRoot(record);
        } catch (err) {
          await cleanupWorkspaceStorage(scope, eventId, matched.repoRoot);
          throw wsError('EVENT_WORKSPACE_CREATE_FAILED', (err as Error).message);
        }
        const inspected = await inspectWorktree(worktreePath);
        if (!inspected.ok || inspected.value.headCommit !== verified.fullHash || !inspected.value.clean) {
          await cleanupWorkspaceStorage(scope, eventId, matched.repoRoot);
          if (!inspected.ok) gitFailure(inspected, 'create');
          throw wsError('EVENT_WORKSPACE_CREATE_FAILED', '工作树检出结果与锚点提交不一致');
        }
        if (!eventExists(scope, eventId)) {
          await cleanupWorkspaceStorage(scope, eventId, matched.repoRoot);
          throw wsError('EVENT_NOT_FOUND', `事件 ${eventId} 不存在`);
        }
        writeEventWorkspace(scope, record);
        return { mode: 'workspace' as const, workspace: record, action: 'created' as const };
      });
    } catch (err) {
      const code = (err as { code?: string }).code;
      if (code === 'SCOPE_OPERATION_BUSY') {
        throw wsError('EVENT_WORKSPACE_BUSY', '该事件的工作区正在准备中，请稍后重试');
      }
      if (code !== 'EVENT_NOT_FOUND' && !eventExists(scope, eventId)) {
        try {
          await removeEventWorkspace(scope, eventId);
        } catch { /* 保留原始错误 */ }
      }
      throw err;
    }
  });
}

export async function verifyEventWorkspaceForResume(
  scope: string,
  eventId: string,
  draftCommit: string | null,
  opts?: {
    config?: KiConfig;
    promptConfig?: PromptConfig;
    authScopes?: readonly string[] | null;
    deps?: WorkspaceServiceDeps;
  },
): Promise<WorkspacePrepareResult> {
  const record = readEventWorkspace(scope, eventId);
  const doc = readCommitsDoc(scope, eventId);
  if (!doc || doc.commits.length === 0) {
    if (record) throw wsError('ANALYSIS_RESUME_UNAVAILABLE', RESUME_UNAVAILABLE_MESSAGE);
    return { mode: 'legacy', workspace: null };
  }
  const config = opts?.config ?? opts?.deps?.loadConfigFn?.() ?? loadConfig();
  const promptConfig = resolvePromptConfig(config, opts?.promptConfig);
  if (!record || !draftCommit || !record.commitHash.startsWith(draftCommit)) {
    throw wsError('ANALYSIS_RESUME_UNAVAILABLE', RESUME_UNAVAILABLE_MESSAGE);
  }
  const roots = resolveRoots(config, scope, promptConfig, opts?.authScopes);
  if (!findRecordRoot(roots, record)) {
    throw wsError('ANALYSIS_RESUME_UNAVAILABLE', RESUME_UNAVAILABLE_MESSAGE);
  }
  const inspected = await inspectWorktree(record.worktreePath);
  if (!inspected.ok) {
    if (inspected.code === 'GIT_UNAVAILABLE') {
      throw wsError('EVENT_WORKSPACE_GIT_UNAVAILABLE', '未找到可用的 git 可执行文件，无法校验工作区');
    }
    throw wsError('ANALYSIS_RESUME_UNAVAILABLE', RESUME_UNAVAILABLE_MESSAGE);
  }
  if (inspected.value.headCommit !== record.commitHash || !inspected.value.clean) {
    throw wsError('ANALYSIS_RESUME_UNAVAILABLE', RESUME_UNAVAILABLE_MESSAGE);
  }
  try {
    validateRunRoot(record);
  } catch {
    throw wsError('ANALYSIS_RESUME_UNAVAILABLE', RESUME_UNAVAILABLE_MESSAGE);
  }
  return { mode: 'workspace', workspace: record, action: 'reused' };
}

export async function removeEventWorkspace(
  scope: string,
  eventId: string,
): Promise<{ removed: boolean; warning?: string }> {
  const deadline = Date.now() + CLEANUP_LOCK_RETRY_MS;
  for (;;) {
    try {
      return await withWorkspaceLock(scope, eventId, 'event-workspace-cleanup', async () => {
        const record = readEventWorkspace(scope, eventId);
        return cleanupWorkspaceStorage(scope, eventId, record?.repoRoot ?? null);
      });
    } catch (err) {
      const code = (err as { code?: string }).code;
      if (code === 'SCOPE_OPERATION_BUSY') {
        if (Date.now() < deadline) {
          await delay(CLEANUP_LOCK_RETRY_INTERVAL_MS);
          continue;
        }
        return { removed: false, warning: '工作区正在准备中，跳过本次清理' };
      }
      return { removed: false, warning: (err as Error).message };
    }
  }
}

async function pruneConfiguredRepos(
  config: KiConfig,
  scope: string,
  promptConfig: PromptConfig,
  seen: Set<string>,
): Promise<void> {
  const roots = resolveRoots(config, scope, promptConfig, undefined);
  for (const root of roots) {
    const probe = await probeGitRepo(root.realRoot);
    if (!probe.ok || seen.has(probe.value.repoRoot)) continue;
    seen.add(probe.value.repoRoot);
    await pruneWorktrees(probe.value.repoRoot).catch(() => undefined);
  }
}

export async function cleanupOrphanEventWorkspaces(opts?: { config?: KiConfig }): Promise<{
  removedRecords: number;
  removedDirs: number;
  warnings: string[];
}> {
  const config = opts?.config ?? loadConfig();
  const promptConfig = resolvePromptConfig(config);
  const warnings: string[] = [];
  let removedRecords = 0;
  let removedDirs = 0;
  let scopes: string[] = [];
  try {
    scopes = listAllScopes();
  } catch (err) {
    warnings.push(`枚举 scope 失败：${(err as Error).message}`);
    return { removedRecords, removedDirs, warnings };
  }
  const prunedRepos = new Set<string>();
  for (const scope of scopes) {
    const recordedIds = listWorkspaceEventIds(scope);
    const worktreesDir = getEventWorktreesDir(scope);
    let names: string[] = [];
    try {
      names = fs.readdirSync(worktreesDir);
    } catch {
      names = [];
    }
    const candidates = new Set<string>([
      ...recordedIds,
      ...names.filter((name) => isSafeWorkspaceEventId(name)),
    ]);
    let scopeRemovedDirs = 0;
    for (const id of candidates) {
      try {
        await withWorkspaceLock(scope, id, 'event-workspace-orphan-sweep', async () => {
          if (eventExists(scope, id)) return;
          const record = readEventWorkspace(scope, id);
          const worktreePath = getEventWorktreePath(scope, id);
          const dirExists = lstatSafe(worktreePath) !== null;
          if (!record && !dirExists) return;
          const recordPath = getEventWorkspacePath(scope, id);
          const hadRecord = fs.existsSync(recordPath);
          const out = await cleanupWorkspaceStorage(scope, id, record?.repoRoot ?? null);
          if (out.warning) warnings.push(`[${scope}/${id}] ${out.warning}`);
          if (hadRecord && !fs.existsSync(recordPath)) removedRecords += 1;
          if (out.removed) {
            removedDirs += 1;
            scopeRemovedDirs += 1;
          }
        });
      } catch (err) {
        const code = (err as { code?: string }).code;
        if (code === 'SCOPE_OPERATION_BUSY') continue;
        warnings.push(`[${scope}/${id}] 清理孤儿工作区失败：${(err as Error).message}`);
      }
    }
    if (scopeRemovedDirs > 0) {
      await pruneConfiguredRepos(config, scope, promptConfig, prunedRepos).catch((err: unknown) => {
        warnings.push(`[${scope}] prune 配置仓库失败：${(err as Error).message}`);
      });
    }
  }
  return { removedRecords, removedDirs, warnings };
}
