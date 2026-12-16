/**
 * git-worktree.ts —— 事件 AI 工作区的 Git 原语（REQ-20261215-003 · S-05）
 *
 * 与事件 / 知识库解耦：只负责异步 git 执行、remote 归一化与匹配、分支 / commit 校验、
 * detached worktree 创建 / 切换 / 检查 / 清理。业务编排在 events/workspace-service.ts。
 *
 * 约束：
 *   · 不信任外部 origin 执行 clone / fetch URL —— 调用方先 findMatchingRemote，只用本地 remote 名；
 *   · 所有 git 命令 execFile（无 shell）、禁交互凭据、带超时；错误信息经 maskRemoteCredentials；
 *   · 不改原仓库当前分支 / 工作区；工作树只以 detached HEAD 检出。
 */

import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { isValidBranchName, maskRemoteCredentials } from './git-sync.js';

export type GitWorktreeErrorCode =
  | 'NOT_GIT'
  | 'GIT_UNAVAILABLE'
  | 'GIT_FAILED'
  | 'BRANCH_NOT_FOUND'
  | 'COMMIT_NOT_FOUND'
  | 'FETCH_FAILED'
  | 'WORKTREE_FAILED';

export type GitWorktreeResult<T> =
  | { ok: true; value: T }
  | { ok: false; code: GitWorktreeErrorCode; error: string };

export const GIT_FETCH_TIMEOUT_MS = 30_000;
export const GIT_LOCAL_TIMEOUT_MS = 10_000;
export const GIT_WORKTREE_TIMEOUT_MS = 30_000;

class GitCommandError extends Error {
  readonly stderr: string;
  readonly killed: boolean;
  constructor(message: string, stderr: string, killed: boolean) {
    super(message);
    this.name = 'GitCommandError';
    this.stderr = stderr;
    this.killed = killed;
  }
}

function runGit(
  cwd: string | null,
  args: string[],
  timeoutMs: number,
): Promise<string> {
  const fullArgs = cwd ? ['-C', cwd, ...args] : args;
  return new Promise((resolve, reject) => {
    execFile(
      'git',
      fullArgs,
      {
        encoding: 'utf8',
        timeout: timeoutMs,
        maxBuffer: 4 * 1024 * 1024,
        windowsHide: true,
        env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_ASKPASS: 'true' },
      },
      (err, stdout, stderr) => {
        const out = String(stdout ?? '');
        const errText = String(stderr ?? '');
        if (!err) {
          resolve(out.trim());
          return;
        }
        const e = err as NodeJS.ErrnoException & { killed?: boolean; code?: string | number };
        if (e.code === 'ENOENT') {
          reject(new GitCommandError('git 可执行文件不存在', '', false));
          return;
        }
        if (e.killed === true) {
          reject(new GitCommandError(`git 命令超时（${Math.round(timeoutMs / 1000)}s）`, errText, true));
          return;
        }
        const first = errText.split('\n').find((line) => line.trim()) ?? e.message ?? 'git 命令失败';
        reject(new GitCommandError(maskRemoteCredentials(first), errText, false));
      },
    );
  });
}

function fail<T>(code: GitWorktreeErrorCode, error: string): GitWorktreeResult<T> {
  return { ok: false, code, error };
}

function isGitUnavailable(err: unknown): boolean {
  return err instanceof GitCommandError && err.message === 'git 可执行文件不存在';
}

function sanitizeGitError(err: unknown): string {
  if (err instanceof GitCommandError) return maskRemoteCredentials(err.message);
  return maskRemoteCredentials((err as Error)?.message ?? String(err));
}

function isSafeRemoteName(name: string): boolean {
  return Boolean(name) && name.length <= 200 && !name.startsWith('-') && /^[A-Za-z0-9._/-]+$/.test(name);
}

function stripGitSuffix(value: string): string {
  return value.replace(/\/+$/, '').replace(/\.git$/i, '');
}

/**
 * 归一化 repo URL 供 remote 匹配：ssh 与 https 等价、去 userinfo / `.git` / 尾斜杠，
 * 仅保留 host[:port]/path（host 小写、路径保留大小写）。无法识别返回 null。
 */
export function normalizeRemoteUrl(raw: string): string | null {
  const input = String(raw ?? '').trim();
  if (!input) return null;

  // scp-like: [user@]host:path（排除带 :// 的 URL）
  if (!input.includes('://')) {
    const scp = input.match(/^(?:[^@/\s]+@)?([^:/\s]+):(.+)$/);
    if (!scp) return null;
    const host = scp[1]!.toLowerCase();
    const p = stripGitSuffix(scp[2]!.replace(/^\/+/, ''));
    if (!host || !p) return null;
    return `${host}/${p}`;
  }

  let url: URL;
  try {
    url = new URL(input);
  } catch {
    return null;
  }
  const scheme = url.protocol.toLowerCase();
  if (scheme !== 'http:' && scheme !== 'https:' && scheme !== 'ssh:') return null;
  const host = url.hostname.toLowerCase();
  if (!host) return null;
  // 默认端口省略，非默认端口保留（host:port）
  const port = url.port && !(
    (scheme === 'https:' && url.port === '443')
    || (scheme === 'http:' && url.port === '80')
    || (scheme === 'ssh:' && url.port === '22')
  ) ? `:${url.port}` : '';
  const p = stripGitSuffix(url.pathname.replace(/^\/+/, ''));
  if (!p) return null;
  return `${host}${port}/${p}`;
}

/** 探测目录所在 Git 仓库根；返回 repoRoot（realpath）与 dir 相对仓库根的 POSIX 路径 */
export async function probeGitRepo(dir: string): Promise<GitWorktreeResult<{ repoRoot: string; relativeRoot: string }>> {
  const absolute = path.resolve(dir);
  let stat: fs.Stats;
  try {
    stat = fs.statSync(absolute);
  } catch {
    return fail('NOT_GIT', `目录不存在或不可访问：${dir}`);
  }
  if (!stat.isDirectory()) return fail('NOT_GIT', `不是目录：${dir}`);
  let top: string;
  try {
    top = await runGit(absolute, ['rev-parse', '--show-toplevel'], GIT_LOCAL_TIMEOUT_MS);
  } catch (err) {
    if (isGitUnavailable(err)) return fail('GIT_UNAVAILABLE', 'git 可执行文件不存在');
    return fail('NOT_GIT', '不是 Git 仓库（或当前用户无权访问）');
  }
  let repoRoot: string;
  let realDir: string;
  try {
    repoRoot = fs.realpathSync(top);
    realDir = fs.realpathSync(absolute);
  } catch {
    return fail('NOT_GIT', '无法解析 Git 仓库路径');
  }
  const rel = path.relative(repoRoot, realDir).split(path.sep).join('/');
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    return fail('NOT_GIT', '配置目录不在仓库内');
  }
  return { ok: true, value: { repoRoot, relativeRoot: rel } };
}

async function listRemotes(repoRoot: string): Promise<Array<{ name: string; url: string }>> {
  let namesRaw: string;
  try {
    namesRaw = await runGit(repoRoot, ['remote'], GIT_LOCAL_TIMEOUT_MS);
  } catch {
    return [];
  }
  const out: Array<{ name: string; url: string }> = [];
  for (const name of namesRaw.split('\n').map((s) => s.trim()).filter(Boolean)) {
    /*
     * 用 `git config --get-all` 读原始配置 URL，而不是 `git remote -v`：
     * 后者会应用 `url.<base>.insteadOf` 重写（镜像/本地代理场景会把 remote 显示成另一 URL），
     * 导致与事件 origin 匹配失败。fetch 仍按原 remote 名执行（由 git 自己重写）。
     */
    try {
      const raw = await runGit(repoRoot, ['config', '--get-all', `remote.${name}.url`], GIT_LOCAL_TIMEOUT_MS);
      const first = raw.split('\n').map((s) => s.trim()).find(Boolean);
      if (first) out.push({ name, url: first });
    } catch {
      // 该 remote 没有 URL（异常配置）：跳过
    }
  }
  return out;
}

/** 在仓库本地 remote 中查找 URL 归一化后与 origin 匹配的 remote（优先名为 origin，其余按名称排序） */
export async function findMatchingRemote(
  repoRoot: string,
  origin: string,
): Promise<{ name: string; url: string } | null> {
  const target = normalizeRemoteUrl(origin);
  if (!target) return null;
  const remotes = await listRemotes(repoRoot);
  const matches = remotes
    .filter((r) => normalizeRemoteUrl(r.url) === target)
    .sort((a, b) => {
      if (a.name === 'origin' && b.name !== 'origin') return -1;
      if (b.name === 'origin' && a.name !== 'origin') return 1;
      return a.name.localeCompare(b.name);
    });
  return matches[0] ?? null;
}

/** 将（可能是短 hash 的）commit 引用解析成完整 commit id；无效 / 不存在返回 null */
export async function resolveFullCommit(repoRoot: string, hash: string): Promise<string | null> {
  const h = String(hash ?? '').trim().toLowerCase();
  if (!/^[0-9a-f]{6,64}$/.test(h)) return null;
  try {
    const out = await runGit(repoRoot, ['rev-parse', '--verify', '--quiet', `${h}^{commit}`], GIT_LOCAL_TIMEOUT_MS);
    return /^[0-9a-f]{40,64}$/.test(out) ? out : null;
  } catch {
    return null;
  }
}

/** 本地分支是否存在且包含指定 commit（不 fetch） */
export async function localBranchContainsCommit(
  repoRoot: string,
  branch: string,
  commit: string,
): Promise<{ branchExists: boolean; containsCommit: boolean }> {
  if (!isValidBranchName(branch) || !/^[0-9a-f]{40,64}$/.test(commit)) {
    return { branchExists: false, containsCommit: false };
  }
  try {
    await runGit(repoRoot, ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`], GIT_LOCAL_TIMEOUT_MS);
  } catch {
    return { branchExists: false, containsCommit: false };
  }
  try {
    await runGit(repoRoot, ['merge-base', '--is-ancestor', commit, `refs/heads/${branch}`], GIT_LOCAL_TIMEOUT_MS);
    return { branchExists: true, containsCommit: true };
  } catch (err) {
    // merge-base --is-ancestor 的“非祖先”返回非零退出码；其他错误同样按不包含处理
    if (isGitUnavailable(err)) return { branchExists: true, containsCommit: false };
    return { branchExists: true, containsCommit: false };
  }
}

/**
 * fetch 指定分支到 `refs/remotes/<remote>/<branch>`（不更新本地分支 / 工作区，不用 FETCH_HEAD 防并发互串）。
 */
export async function fetchRemoteBranch(
  repoRoot: string,
  remoteName: string,
  branch: string,
  timeoutMs = GIT_FETCH_TIMEOUT_MS,
): Promise<GitWorktreeResult<{ headCommit: string }>> {
  if (!isSafeRemoteName(remoteName)) return fail('FETCH_FAILED', `非法 remote 名：${remoteName}`);
  if (!isValidBranchName(branch)) return fail('BRANCH_NOT_FOUND', `分支名不合法：${branch}`);
  const trackRef = `refs/remotes/${remoteName}/${branch}`;
  try {
    await runGit(
      repoRoot,
      ['fetch', '--no-tags', remoteName, `+refs/heads/${branch}:${trackRef}`],
      timeoutMs,
    );
  } catch (err) {
    if (isGitUnavailable(err)) return fail('GIT_UNAVAILABLE', 'git 可执行文件不存在');
    const raw = err instanceof GitCommandError ? `${err.stderr}\n${err.message}`.toLowerCase() : String((err as Error)?.message ?? '').toLowerCase();
    if (raw.includes("couldn't find remote ref") || raw.includes('remote ref does not exist') || raw.includes('could not find remote branch')) {
      return fail('BRANCH_NOT_FOUND', `远端不存在分支「${branch}」`);
    }
    return fail('FETCH_FAILED', sanitizeGitError(err));
  }
  try {
    const head = (await runGit(repoRoot, ['rev-parse', '--verify', trackRef], GIT_LOCAL_TIMEOUT_MS)).trim();
    if (!/^[0-9a-f]{40,64}$/.test(head)) return fail('FETCH_FAILED', 'fetch 后无法解析远端分支提交');
    return { ok: true, value: { headCommit: head } };
  } catch (err) {
    return fail('FETCH_FAILED', sanitizeGitError(err));
  }
}

/** 远端跟踪分支（已 fetch）是否包含指定 commit */
export async function remoteBranchContainsCommit(
  repoRoot: string,
  remoteName: string,
  branch: string,
  commit: string,
): Promise<boolean> {
  if (!isSafeRemoteName(remoteName) || !isValidBranchName(branch) || !/^[0-9a-f]{40,64}$/.test(commit)) return false;
  try {
    await runGit(
      repoRoot,
      ['merge-base', '--is-ancestor', commit, `refs/remotes/${remoteName}/${branch}`],
      GIT_LOCAL_TIMEOUT_MS,
    );
    return true;
  } catch {
    return false;
  }
}

export async function addDetachedWorktree(
  repoRoot: string,
  worktreePath: string,
  commit: string,
  timeoutMs = GIT_WORKTREE_TIMEOUT_MS,
): Promise<GitWorktreeResult<{ worktreePath: string }>> {
  if (!/^[0-9a-f]{40,64}$/.test(commit)) return fail('WORKTREE_FAILED', 'commit 必须是完整十六进制 id');
  const target = path.resolve(worktreePath);
  try {
    fs.mkdirSync(path.dirname(target), { recursive: true });
    // 陈旧 worktree 元数据会阻塞同一路径重建；prune 失败不致命
    await runGit(repoRoot, ['worktree', 'prune'], GIT_LOCAL_TIMEOUT_MS).catch(() => '');
    await runGit(repoRoot, ['worktree', 'add', '--detach', target, commit], timeoutMs);
  } catch (err) {
    if (isGitUnavailable(err)) return fail('GIT_UNAVAILABLE', 'git 可执行文件不存在');
    return fail('WORKTREE_FAILED', sanitizeGitError(err));
  }
  return { ok: true, value: { worktreePath: target } };
}

export async function switchWorktreeDetached(
  worktreePath: string,
  commit: string,
  timeoutMs = GIT_WORKTREE_TIMEOUT_MS,
): Promise<GitWorktreeResult<{ commit: string }>> {
  if (!/^[0-9a-f]{40,64}$/.test(commit)) return fail('WORKTREE_FAILED', 'commit 必须是完整十六进制 id');
  try {
    await runGit(worktreePath, ['checkout', '--detach', commit], timeoutMs);
  } catch (err) {
    if (isGitUnavailable(err)) return fail('GIT_UNAVAILABLE', 'git 可执行文件不存在');
    return fail('WORKTREE_FAILED', sanitizeGitError(err));
  }
  return { ok: true, value: { commit } };
}

/** 检查路径是否为有效 worktree（顶层=该路径）、HEAD 与干净状态 */
export async function inspectWorktree(
  worktreePath: string,
): Promise<GitWorktreeResult<{ headCommit: string; clean: boolean }>> {
  const expected = path.resolve(worktreePath);
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(expected);
  } catch {
    return fail('WORKTREE_FAILED', '工作树目录不存在');
  }
  if (!stat.isDirectory() || stat.isSymbolicLink()) return fail('WORKTREE_FAILED', '工作树路径不是真实目录');
  let top: string;
  let head: string;
  let status: string;
  try {
    top = await runGit(expected, ['rev-parse', '--show-toplevel'], GIT_LOCAL_TIMEOUT_MS);
    head = await runGit(expected, ['rev-parse', 'HEAD'], GIT_LOCAL_TIMEOUT_MS);
    status = await runGit(expected, ['status', '--porcelain', '--untracked-files=all'], GIT_LOCAL_TIMEOUT_MS);
  } catch (err) {
    if (isGitUnavailable(err)) return fail('GIT_UNAVAILABLE', 'git 可执行文件不存在');
    return fail('WORKTREE_FAILED', sanitizeGitError(err));
  }
  let topReal: string;
  let expectedReal: string;
  try {
    topReal = fs.realpathSync(top);
    expectedReal = fs.realpathSync(expected);
  } catch {
    return fail('WORKTREE_FAILED', '无法解析工作树路径');
  }
  if (topReal !== expectedReal) return fail('WORKTREE_FAILED', '路径不是独立工作树根');
  return { ok: true, value: { headCommit: head.trim(), clean: status.trim() === '' } };
}

export async function removeWorktree(
  repoRoot: string,
  worktreePath: string,
): Promise<GitWorktreeResult<{ removed: boolean }>> {
  try {
    await runGit(repoRoot, ['worktree', 'remove', '--force', worktreePath], GIT_WORKTREE_TIMEOUT_MS);
    return { ok: true, value: { removed: true } };
  } catch (err) {
    if (isGitUnavailable(err)) return fail('GIT_UNAVAILABLE', 'git 可执行文件不存在');
    // 目录已不存在时也算移除成功（随后由 prune 清元数据）
    try {
      if (!fs.existsSync(worktreePath)) {
        await runGit(repoRoot, ['worktree', 'prune'], GIT_LOCAL_TIMEOUT_MS).catch(() => '');
        return { ok: true, value: { removed: true } };
      }
    } catch { /* ignore */ }
    return fail('WORKTREE_FAILED', sanitizeGitError(err));
  }
}

export async function pruneWorktrees(repoRoot: string): Promise<GitWorktreeResult<{ pruned: boolean }>> {
  try {
    await runGit(repoRoot, ['worktree', 'prune'], GIT_LOCAL_TIMEOUT_MS);
    return { ok: true, value: { pruned: true } };
  } catch (err) {
    if (isGitUnavailable(err)) return fail('GIT_UNAVAILABLE', 'git 可执行文件不存在');
    return fail('GIT_FAILED', sanitizeGitError(err));
  }
}
