/**
 * git-sync.ts —— 「AI 资源」目录的 git 快进同步（2026-12-14 · 切片 5）
 *
 * ═══ 它只做一件事 ═══
 * 把**远端已有**的提交快进到本地工作区：`git fetch` → `git merge --ff-only`。
 * **不导入知识库**（那是 datasource 的事，两者的语义在切片 5 里刻意分开）、
 * **不产生任何本地提交**、**不覆盖未提交改动**。
 *
 * ═══ 为什么只 ff-only（护栏 #2）═══
 * `git pull` 默认是 `merge`：分叉时会留下合并冲突、半合并索引甚至自动提交 ——
 * 用户打开工作区看到的是"被 ki 改过的仓库"。`reset --hard` 更糟：直接丢未提交内容。
 * `merge --ff-only` 的失败面是"什么都不做"，正是定时任务需要的方向。
 *
 * ═══ 例外：用户显式切换分支（REQ-20261214-001）═══
 * `switchGitBranch` 是**独立动作**，只由「同步计划 → 改分支并保存」触发；
 * 同步链路（`fastForwardDir` / 定时器）仍然只 fetch + ff-only，永不切分支。
 * 切换自带闸门：分支名白名单、工作区脏即拒绝、只切已存在或远端可跟踪的分支。
 *
 * ═══ 边界 ═══
 * · 目标目录可以是仓库的**子目录**（AI 资源经常映射到 `src/lib` 这类子路径）：
 *   实际拉取的是 `rev-parse --show-toplevel` 得到的仓库根。
 * · 没有 upstream / detached HEAD / 不是 git 目录 → 结构化错误，不猜分支。
 * · 网络或凭据问题同样结构化返回；调用方决定是否重试（定时器会按失败计数退避）。
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

export type GitSyncErrorCode =
  | 'NOT_GIT'
  | 'DIR_UNREADABLE'
  | 'GIT_UNAVAILABLE'
  | 'NO_UPSTREAM'
  | 'DETACHED_HEAD'
  | 'DIVERGED'
  | 'DIRTY_BLOCKED'
  | 'GIT_FAILED';

export interface GitRepoStatus {
  /** 传入目录所在的仓库根（可能是传入目录的上级） */
  repoRoot: string;
  /** 当前分支；detached 时 `null` */
  branch: string | null;
  head: string | null;
  /** `origin/main` 这类上游追踪名；无 upstream 时 `null` */
  upstream: string | null;
  /** 本地领先 / 落后上游的提交数（已 fetch 后的口径） */
  ahead: number;
  behind: number;
  /** 工作区有未提交改动（含未跟踪文件） */
  dirty: boolean;
  remoteUrl: string | null;
}

export interface GitSyncOk<T> {
  ok: true;
  value: T;
}

export interface GitSyncFail {
  ok: false;
  code: GitSyncErrorCode;
  error: string;
}

export type GitSyncResult<T> = GitSyncOk<T> | GitSyncFail;

/** 切换分支特有的错误码（同步链路的错误码 + 分支校验/存在性） */
export type GitBranchErrorCode =
  | GitSyncErrorCode
  | 'BRANCH_REQUIRED'
  | 'BRANCH_INVALID'
  | 'BRANCH_NOT_FOUND'
  | 'NO_REMOTE';

export interface GitBranchFail {
  ok: false;
  code: GitBranchErrorCode;
  error: string;
}

export type GitBranchResult<T> = GitSyncOk<T> | GitBranchFail;

/** 把 `remote.origin.url` 的凭据打码（展示 / 日志 / 错误文案唯一口径） */
export function maskRemoteUrl(url: string | null): string | null {
  if (!url) return null;
  let out = url;
  // https://user:token@host/... → https://***@host/...（scp 形态的 git@host:path 不含凭据，保持原样）
  const userinfo = /^([A-Za-z][A-Za-z0-9+.-]*:\/\/)([^/@\s]+)@/.exec(out);
  if (userinfo) out = `${userinfo[1]}***@${out.slice(userinfo[0].length)}`;
  // 查询串里偶尔带 token：?access_token=... / &private_token=...
  out = out.replace(/([?&](?:access_token|private_token|token|password|auth)=)[^&\s]+/gi, '$1***');
  return out;
}

/**
 * 把任意错误文本里的 URL 凭据打码。
 *
 * 为什么需要：git 会把**配置里的 remote 原样**写进 stderr
 * （如 `fatal: unable to access 'https://user:token@host/repo/'`），
 * 这段文本会进 API 响应与页面提示 —— 不打码等于把凭据送到浏览器。
 */
export function maskRemoteCredentials(text: string): string {
  return text.replace(/([A-Za-z][A-Za-z0-9+.-]*:\/\/)([^/@\s]+)@/g, '$1***@');
}

/**
 * 分支名白名单（防 `-` 选项注入 / 非法 ref）。
 *
 * 与 `git check-ref-format` 的常用子集对齐：不校验远端是否真有该分支（那是网络动作）。
 */
export function isValidBranchName(branch: string): boolean {
  const b = branch.trim();
  if (!b || b.length > 200) return false;
  if (b.startsWith('-')) return false;
  if (!/^[A-Za-z0-9._/-]+$/.test(b)) return false;
  if (b.includes('..') || b.includes('//')) return false;
  if (b.endsWith('.') || b.endsWith('/') || b.endsWith('.lock')) return false;
  for (const seg of b.split('/')) {
    if (!seg || seg.startsWith('.') || seg.endsWith('.lock')) return false;
  }
  return true;
}


export interface GitSyncOptions {
  /** 单条 git 命令超时（fetch 可能很慢；缺省 60s） */
  timeoutMs?: number;
  /** 远端名（缺省不指定，按 upstream 走） */
  remote?: string;
}

const DEFAULT_TIMEOUT_MS = 60_000;

class GitCommandError extends Error {
  constructor(public readonly stderr: string, public readonly status: number | null, message: string) {
    super(message);
  }
}

function runGit(dir: string, args: string[], timeoutMs: number): string {
  try {
    return execFileSync('git', ['-C', dir, ...args], {
      encoding: 'utf8',
      timeout: timeoutMs,
      maxBuffer: 4 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe'],
      // 绝不弹凭据提示（定时任务下会永久挂住）
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_ASKPASS: 'true' },
    }).trim();
  } catch (err) {
    const e = err as NodeJS.ErrnoException & { stderr?: Buffer | string; status?: number | null; killed?: boolean };
    if (e.code === 'ENOENT') {
      throw new GitCommandError('', null, 'git 可执行文件不存在');
    }
    const stderr = typeof e.stderr === 'string' ? e.stderr : (e.stderr?.toString('utf8') ?? '');
    if (e.killed === true) {
      throw new GitCommandError(stderr, null, `git 命令超时（${Math.round(timeoutMs / 1000)}s）`);
    }
    throw new GitCommandError(stderr, e.status ?? null, stderr.split('\n')[0] || (e.message ?? 'git 命令失败'));
  }
}

function classifyFetchError(err: GitCommandError): GitSyncErrorCode {
  const s = err.stderr.toLowerCase();
  if (s.includes('no such file or directory') && s.includes('.git')) return 'NOT_GIT';
  return 'GIT_FAILED';
}

/** 合并失败的分类：脏树阻挡 vs 历史分叉 vs 其它 */
function classifyMergeError(err: GitCommandError): GitSyncErrorCode {
  const s = err.stderr.toLowerCase();
  if (s.includes('would be overwritten') || s.includes('local changes')) return 'DIRTY_BLOCKED';
  if (s.includes('not possible to fast-forward') || s.includes('diverged') || s.includes('diverging')) {
    return 'DIVERGED';
  }
  return 'GIT_FAILED';
}

/**
 * 读仓库状态（会先 `fetch`，因为 ahead/behind 必须是"相对远端当前值"）。
 *
 * 不发 `fetch` 的调用方（如面板轮询）请用 `fetch: false` —— 否则一次面板渲染就会打远端。
 */
export function inspectGitDir(
  dir: string,
  opts: GitSyncOptions & { fetch?: boolean } = {},
): GitSyncResult<GitRepoStatus> {
  const timeout = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  if (!fs.existsSync(dir)) {
    return { ok: false, code: 'DIR_UNREADABLE', error: `目录不存在：${dir}` };
  }
  let root: string;
  try {
    root = runGit(dir, ['rev-parse', '--show-toplevel'], timeout);
  } catch (err) {
    const e = err as GitCommandError;
    if (e.message === 'git 可执行文件不存在') {
      return { ok: false, code: 'GIT_UNAVAILABLE', error: e.message };
    }
    return { ok: false, code: 'NOT_GIT', error: '不是 git 仓库（或当前用户无权访问）' };
  }

  const status: GitRepoStatus = {
    repoRoot: root,
    branch: null,
    head: null,
    upstream: null,
    ahead: 0,
    behind: 0,
    dirty: false,
    remoteUrl: null,
  };

  try {
    const branch = runGit(root, ['rev-parse', '--abbrev-ref', 'HEAD'], timeout);
    status.branch = branch === 'HEAD' ? null : branch;
    status.head = runGit(root, ['rev-parse', 'HEAD'], timeout);
    try {
      status.upstream = runGit(root, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}'], timeout);
    } catch {
      status.upstream = null;
    }
    status.dirty = runGit(root, ['status', '--porcelain'], timeout).length > 0;
    try {
      status.remoteUrl = runGit(root, ['config', '--get', 'remote.origin.url'], timeout) || null;
    } catch {
      status.remoteUrl = null;
    }
  } catch (err) {
    return { ok: false, code: 'GIT_FAILED', error: (err as Error).message };
  }

  if (opts.fetch !== false && status.upstream) {
    try {
      runGit(root, ['fetch', '--prune', ...(opts.remote ? [opts.remote] : [])], timeout);
    } catch (err) {
      const e = err as GitCommandError;
      if (e.message === 'git 可执行文件不存在') {
        return { ok: false, code: 'GIT_UNAVAILABLE', error: e.message };
      }
      return { ok: false, code: classifyFetchError(e), error: `fetch 失败：${maskRemoteCredentials(e.message)}` };
    }
  }

  if (status.upstream) {
    try {
      // `--left-right --count @{u}...HEAD` → "<behind>\t<ahead>"
      const counts = runGit(root, ['rev-list', '--left-right', '--count', '@{u}...HEAD'], timeout);
      const [behind, ahead] = counts.split(/\s+/).map((n) => Number.parseInt(n, 10));
      status.behind = Number.isFinite(behind) ? behind! : 0;
      status.ahead = Number.isFinite(ahead) ? ahead! : 0;
    } catch {
      // 上游引用还在但 rev-list 失败（浅克隆等）：保留 0 计数，不冒充"已同步"
      status.behind = 0;
      status.ahead = 0;
    }
  }

  return { ok: true, value: status };
}

export interface FastForwardResult {
  repoRoot: string;
  changed: boolean;
  before: string | null;
  after: string | null;
  /** 本次快进了多少提交 */
  advanced: number;
}

/**
 * 快进到一个仓库的远端上游。
 *
 * 成功但 `changed:false` = 本来就最新（调用方应显示"已是最新"而不是"同步成功"的错觉文案）。
 */
export function fastForwardDir(dir: string, opts: GitSyncOptions = {}): GitSyncResult<FastForwardResult> {
  const timeout = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  const first = inspectGitDir(dir, { ...opts, fetch: false });
  if (!first.ok) return first;
  const { repoRoot, upstream, branch } = first.value;
  if (branch === null) {
    return { ok: false, code: 'DETACHED_HEAD', error: '当前是 detached HEAD（不在任何分支上），不自动拉取' };
  }
  if (!upstream) {
    return {
      ok: false,
      code: 'NO_UPSTREAM',
      error: `分支「${branch}」没有上游（upstream），无法判断该拉哪里`,
    };
  }
  /*
   * 不因 `dirty` 一刀切拒绝：无关文件的未提交改动不影响快进，
   * 真正"是否会被覆盖"交给 `merge --ff-only` 自己判定（它拒绝时我们报 DIRTY_BLOCKED）。
   */

  const before = first.value.head;
  try {
    runGit(repoRoot, ['fetch', '--prune', ...(opts.remote ? [opts.remote] : [])], timeout);
  } catch (err) {
    const e = err as GitCommandError;
    if (e.message === 'git 可执行文件不存在') return { ok: false, code: 'GIT_UNAVAILABLE', error: e.message };
    return { ok: false, code: classifyFetchError(e), error: `fetch 失败：${maskRemoteCredentials(e.message)}` };
  }

  let behind = 0;
  let ahead = 0;
  try {
    const counts = runGit(repoRoot, ['rev-list', '--left-right', '--count', '@{u}...HEAD'], timeout);
    const [b, a] = counts.split(/\s+/).map((n) => Number.parseInt(n, 10));
    behind = Number.isFinite(b) ? b! : 0;
    ahead = Number.isFinite(a) ? a! : 0;
  } catch (err) {
    return { ok: false, code: 'GIT_FAILED', error: `无法比较远端与本地：${(err as Error).message}` };
  }

  if (behind === 0) {
    return { ok: true, value: { repoRoot, changed: false, before, after: before, advanced: 0 } };
  }
  if (ahead > 0) {
    return {
      ok: false,
      code: 'DIVERGED',
      error: `本地有 ${ahead} 个提交不在远端、远端多 ${behind} 个：历史已分叉，不自动合并`,
    };
  }

  try {
    // 只快进：不产生合并提交，不碰未提交改动（会被 git 自己拒绝）
    runGit(repoRoot, ['merge', '--ff-only', '@{u}'], timeout);
  } catch (err) {
    const e = err as GitCommandError;
    if (e.message === 'git 可执行文件不存在') return { ok: false, code: 'GIT_UNAVAILABLE', error: e.message };
    const code = classifyMergeError(e);
    const hints: Record<string, string> = {
      DIRTY_BLOCKED: '本地改动会被远端覆盖：先提交或 stash 后再同步（ki 不会替你丢改动）',
      DIVERGED: '本地与远端历史分叉：需要人工 merge/rebase 后再同步',
      GIT_FAILED: '快进失败',
    };
    return { ok: false, code, error: `${hints[code] ?? '快进失败'}：${maskRemoteCredentials(e.message)}` };
  }

  let after: string | null = null;
  try {
    after = runGit(repoRoot, ['rev-parse', 'HEAD'], timeout);
  } catch {
    after = null;
  }
  const advanced = before && after && before !== after ? behind : 0;
  return { ok: true, value: { repoRoot, changed: before !== after, before, after, advanced } };
}

export interface BranchSwitchResult {
  repoRoot: string;
  /** 切换后的分支名（= 请求的目标分支） */
  branch: string;
  /** false = 本来就在该分支（未做任何 git 动作） */
  switched: boolean;
}

function refExists(repoRoot: string, ref: string, timeout: number): boolean {
  try {
    runGit(repoRoot, ['rev-parse', '--verify', '--quiet', ref], timeout);
    return true;
  } catch {
    return false;
  }
}

/** fetch 一个分支失败时的分类：远端没有该分支 vs 网络/凭据 vs 其它 */
function classifyBranchFetchError(err: GitCommandError): GitBranchErrorCode {
  const s = err.stderr.toLowerCase();
  if (s.includes("couldn't find remote ref") || s.includes('remote ref does not exist')) {
    return 'BRANCH_NOT_FOUND';
  }
  return classifyFetchError(err);
}

/** 切换失败的分类：工作区会丢改动（git 拒绝）vs 其它 */
function classifySwitchError(err: GitCommandError): GitBranchErrorCode {
  const s = err.stderr.toLowerCase();
  if (
    s.includes('would be overwritten')
    || s.includes('local changes')
    || s.includes('untracked working tree files')
  ) return 'DIRTY_BLOCKED';
  return 'GIT_FAILED';
}

/**
 * 切换一个仓库的当前分支（用户显式动作，**不在同步链路里**）。
 *
 * 规则（REQ-20261214-001 已确认口径）：
 * · 目标 == 当前分支 → `switched:false`，不碰工作区（脏树也不报错）；
 * · 工作区有任何未提交改动（含未跟踪）→ `DIRTY_BLOCKED`，**不 stash、不覆盖**；
 * · 本地已有该分支 → `git switch <b>`；
 * · 本地没有 → `git fetch <remote> <b>` 后 `git switch -c <b> --track <remote>/<b>`；
 * · 不自动快进：切完落后多少由后续「立即同步」处理（一次动作只做一件事）。
 */
export function switchGitBranch(
  dir: string,
  branch: string,
  opts: GitSyncOptions = {},
): GitBranchResult<BranchSwitchResult> {
  const timeout = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const target = branch.trim();
  if (!target) return { ok: false, code: 'BRANCH_REQUIRED', error: '缺少分支名' };
  if (!isValidBranchName(target)) {
    return { ok: false, code: 'BRANCH_INVALID', error: `分支名不合法：${target}` };
  }

  const first = inspectGitDir(dir, { ...opts, fetch: false });
  if (!first.ok) return first;
  const { repoRoot, branch: current, dirty } = first.value;

  if (current === target) {
    return { ok: true, value: { repoRoot, branch: target, switched: false } };
  }
  if (dirty) {
    return {
      ok: false,
      code: 'DIRTY_BLOCKED',
      error: '工作区有未提交改动（含未跟踪文件）：先提交或 stash 再切换分支（ki 不会替你丢改动）',
    };
  }

  const remote = opts.remote ?? 'origin';
  const localExists = refExists(repoRoot, `refs/heads/${target}`, timeout);

  if (!localExists) {
    try {
      runGit(repoRoot, ['remote', 'get-url', remote], timeout);
    } catch {
      return { ok: false, code: 'NO_REMOTE', error: `没有远端「${remote}」，无法切换到该分支` };
    }
    try {
      /*
       * 显式 refspec，不能只写 `git fetch origin <b>`：
       * 单分支克隆（`clone --single-branch`，浅克隆常见）的 fetch refspec 只覆盖那一个分支，
       * 裸 fetch 只会写 FETCH_HEAD、**不会建 `refs/remotes/origin/<b>`**，
       * 后续 `switch --track origin/<b>` 就找不到这个远端引用（实测：浅克隆被判 BRANCH_NOT_FOUND）。
       */
      runGit(repoRoot, ['fetch', remote, `+refs/heads/${target}:refs/remotes/${remote}/${target}`], timeout);
    } catch (err) {
      const e = err as GitCommandError;
      if (e.message === 'git 可执行文件不存在') return { ok: false, code: 'GIT_UNAVAILABLE', error: e.message };
      const code = classifyBranchFetchError(e);
      const hint = code === 'BRANCH_NOT_FOUND'
        ? `远端「${remote}」没有分支「${target}」`
        : '拉取该分支失败';
      return { ok: false, code, error: `${hint}：${maskRemoteCredentials(e.message)}` };
    }
    if (!refExists(repoRoot, `refs/remotes/${remote}/${target}`, timeout)) {
      return { ok: false, code: 'BRANCH_NOT_FOUND', error: `远端「${remote}」没有分支「${target}」` };
    }
    try {
      /*
       * 不用 `switch -c <b> --track <remote>/<b>`：单分支克隆下 git 会判
       * `starting point 'origin/<b>' is not a branch`（实测浅克隆必现）。
       * 改为「在该远端引用上建分支 + 直接写 tracking 配置」，等价且不依赖自动探测。
       */
      runGit(repoRoot, ['switch', '--create', target, `refs/remotes/${remote}/${target}`], timeout);
      runGit(repoRoot, ['config', `branch.${target}.remote`, remote], timeout);
      runGit(repoRoot, ['config', `branch.${target}.merge`, `refs/heads/${target}`], timeout);
    } catch (err) {
      const e = err as GitCommandError;
      if (e.message === 'git 可执行文件不存在') return { ok: false, code: 'GIT_UNAVAILABLE', error: e.message };
      return { ok: false, code: classifySwitchError(e), error: `切换分支失败：${maskRemoteCredentials(e.message)}` };
    }
  } else {
    try {
      runGit(repoRoot, ['switch', target], timeout);
    } catch (err) {
      const e = err as GitCommandError;
      if (e.message === 'git 可执行文件不存在') return { ok: false, code: 'GIT_UNAVAILABLE', error: e.message };
      return { ok: false, code: classifySwitchError(e), error: `切换分支失败：${maskRemoteCredentials(e.message)}` };
    }
  }

  let now: string | null = null;
  try {
    now = runGit(repoRoot, ['rev-parse', '--abbrev-ref', 'HEAD'], timeout);
  } catch {
    now = null;
  }
  if (now !== target) {
    return { ok: false, code: 'GIT_FAILED', error: `切换后所在分支不是「${target}」（实际 ${now ?? '未知'}）` };
  }
  return { ok: true, value: { repoRoot, branch: target, switched: true } };
}

/** 目录是否是 git 仓库（不 fetch、不写盘；面板判断"是否显示同步入口"用） */
export function isGitDir(dir: string): boolean {
  try {
    const root = path.resolve(dir);
    if (!fs.existsSync(root)) return false;
    runGit(root, ['rev-parse', '--is-inside-work-tree'], 5_000);
    return true;
  } catch {
    return false;
  }
}
