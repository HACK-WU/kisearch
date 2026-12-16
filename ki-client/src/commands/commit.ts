/**
 * `ki-client commit add` —— 从本地 git 仓库采集提交信息并上报事件（REQ-20261215-005）。
 *
 * 与 MCP 手动上报的关系：本命令只负责「把开发仓里真实的 branch / origin / hash /
 * committedAt / 提交信息读出来并逐条送到 `/open/v1/events/commit`」，不猜事件、
 * 不监听提交、不挂 hook；同事件同 hash 幂等由服务端保证，失败重跑即可续传。
 */

import { execFile } from 'node:child_process';
import fs from 'node:fs';

import type { ParsedArgs } from '../args.js';
import { ClientError } from '../errors.js';
import { assertCommitCapability, pingRemote, postJson } from '../http.js';
import type { ResolvedRemote } from '../remote.js';

const USAGE = 'commit add --scope <库> --event <#N|evt_…> [--repo <目录>] [--range <from..to> | --since <时间>] [--description <说明>] [--json]';

interface CommitMeta {
  hash: string;
  committedAt: string;
  description: string;
}

interface ServerCommit {
  id: string;
  branch: string;
  hash?: string;
  description: string;
  committedAt?: number;
  reportedAt: number;
}

interface CommitResponse {
  ok: boolean;
  scope: string;
  event: string;
  commit: ServerCommit;
  duplicate: boolean;
}

interface CommitSummary {
  hash: string;
  shortHash: string;
  title: string;
  id?: string;
}

type GitOutput =
  | { ok: true; stdout: string }
  | { ok: false; detail: string };

function execGit(repo: string, args: string[]): Promise<GitOutput> {
  return new Promise((resolve) => {
    execFile(
      'git',
      args,
      { cwd: repo, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 },
      (err, stdout, stderr) => {
        if (err) {
          const e = err as NodeJS.ErrnoException;
          const detail = e.code === 'ENOENT'
            ? '找不到 git 命令'
            : (String(stderr ?? '') || e.message || '').trim().split(/\r?\n/).slice(0, 2).join(' ');
          resolve({ ok: false, detail });
          return;
        }
        resolve({ ok: true, stdout: String(stdout) });
      },
    );
  });
}

function titleOf(description: string): string {
  const first = description.split(/\r?\n/, 1)[0]?.trim() ?? '';
  return first || description.trim() || '（无提交说明）';
}

/**
 * 把 git remote URL 归一为可点击地址：
 * - `git@host:org/repo.git` / `ssh://user@host[:port]/org/repo.git` → `https://host/org/repo.git`
 * - `http(s)://user:pass@host/org/repo.git` → 去凭证、去 query/hash、去末尾 `/`（保留 `.git` 与协议）
 */
export function normalizeOrigin(raw: string): string {
  const input = raw.trim();
  if (!input) {
    throw new ClientError('GIT_ERROR', 'origin remote 为空', '配置 git remote origin 后重试，或改用 MCP 上报');
  }

  if (!input.includes('://')) {
    const scp = /^[^@\s/]+@([^:\s/]+):(.+)$/.exec(input);
    if (scp) {
      const host = scp[1]!.trim();
      const pathname = scp[2]!.replace(/^\/+/, '').replace(/\/+$/, '');
      if (host && pathname) return `https://${host}/${pathname}`;
    }
    throw new ClientError(
      'GIT_ERROR',
      `无法识别 origin「${input}」为可点击的仓库地址`,
      '把 origin 配成 http(s) 或 SSH 地址（如 git@github.com:org/repo.git），或改用 MCP 上报',
    );
  }

  let url: URL;
  try {
    url = new URL(input);
  } catch {
    throw new ClientError(
      'GIT_ERROR',
      `无法解析 origin「${input}」`,
      '把 origin 配成 http(s) 或 SSH 地址，或改用 MCP 上报',
    );
  }

  if (url.protocol === 'http:' || url.protocol === 'https:') {
    url.username = '';
    url.password = '';
    url.search = '';
    url.hash = '';
    const pathname = url.pathname.replace(/\/+$/, '');
    return `${url.protocol}//${url.host}${pathname}`;
  }

  if (url.protocol === 'ssh:' || url.protocol === 'git+ssh:') {
    const pathname = url.pathname.replace(/^\/+/, '').replace(/\/+$/, '');
    if (url.hostname && pathname) return `https://${url.hostname}/${pathname}`;
  }

  throw new ClientError(
    'GIT_ERROR',
    `不支持的 origin 协议「${url.protocol}」（${input}）`,
    '把 origin 配成 http(s) 或 SSH 地址，或改用 MCP 上报',
  );
}

/** 解析 `git log -z --format=%H%x00%cI%x00%B` 的输出（每条 3 字段，末尾一个空段） */
export function parseGitLog(stdout: string): CommitMeta[] {
  const parts = stdout.split('\0');
  if (parts.length > 0 && parts[parts.length - 1] === '') parts.pop();
  if (parts.length === 0) return [];
  if (parts.length % 3 !== 0) {
    throw new ClientError('GIT_ERROR', '解析 git log 输出失败（字段数不完整）', '确认 git 版本正常后重试');
  }
  const items: CommitMeta[] = [];
  for (let i = 0; i < parts.length; i += 3) {
    const hash = (parts[i] ?? '').trim();
    const committedAt = (parts[i + 1] ?? '').trim();
    const description = (parts[i + 2] ?? '').trim();
    if (!hash) continue;
    items.push({ hash, committedAt, description });
  }
  return items;
}

async function readOrigin(repo: string): Promise<string> {
  const res = await execGit(repo, ['remote', 'get-url', 'origin']);
  const raw = res.ok ? res.stdout.trim() : '';
  if (!raw) {
    throw new ClientError(
      'GIT_ERROR',
      `当前仓库没有可用的 origin remote${res.ok ? '' : `：${res.detail}`}`,
      '先配置 git remote add origin <url>，或改用 MCP 上报',
    );
  }
  return normalizeOrigin(raw);
}

async function readBranch(repo: string): Promise<string> {
  const res = await execGit(repo, ['branch', '--show-current']);
  if (!res.ok) {
    throw new ClientError('GIT_ERROR', `读取当前分支失败：${res.detail}`, '确认仓库状态正常后重试，或改用 MCP 上报');
  }
  const branch = res.stdout.trim();
  if (!branch) {
    throw new ClientError(
      'GIT_ERROR',
      '当前处于 detached HEAD，无法确定分支',
      '切回分支后重试，或改用 MCP 上报',
    );
  }
  return branch;
}

async function readCommits(repo: string, range?: string, since?: string): Promise<CommitMeta[]> {
  const args = ['log', '-z', '--format=%H%x00%cI%x00%B'];
  if (range !== undefined) {
    args.push('--reverse', range);
  } else if (since !== undefined) {
    args.push('--reverse', `--since=${since}`, 'HEAD');
  } else {
    args.push('-1', 'HEAD');
  }
  const res = await execGit(repo, args);
  if (!res.ok) {
    const scope = range !== undefined ? `范围「${range}」` : since !== undefined ? `时间「${since}」` : 'HEAD';
    throw new ClientError(
      'GIT_ERROR',
      `读取提交失败（${scope}）：${res.detail}`,
      '确认仓库已有提交且范围/时间合法；浅克隆可先补齐历史',
    );
  }
  return parseGitLog(res.stdout);
}

function jsonError(
  remote: ResolvedRemote,
  scope: string,
  event: string,
  reported: CommitSummary[],
  duplicates: CommitSummary[],
  failed: CommitSummary,
  err: ClientError,
): string {
  return JSON.stringify({
    ok: false,
    remote: remote.name,
    scope,
    event,
    reported,
    duplicates,
    failed: {
      ...failed,
      code: err.code,
      ...(err.serverCode ? { serverCode: err.serverCode } : {}),
      message: err.message,
      ...(err.hint ? { hint: err.hint } : {}),
      ...(err.details ? { details: err.details } : {}),
    },
  }, null, 2);
}

function reportEventNotFound(
  asJson: boolean,
  remote: ResolvedRemote,
  scope: string,
  eventRef: string,
  err: ClientError,
): number {
  const available = Array.isArray(err.details?.available)
    ? (err.details!.available as Array<{ id?: string; shortId?: number; title?: string }>)
    : [];
  if (asJson) {
    console.log(JSON.stringify({
      ok: false,
      remote: remote.name,
      scope,
      event: eventRef,
      error: 'OPEN_API_EVENT_NOT_FOUND',
      available,
    }, null, 2));
    return 1;
  }
  console.log(`事件「${eventRef}」在 scope=${scope} 里不存在。`);
  console.log(available.length > 0 ? '可挂的未收口事件：' : '当前没有任何未收口事件（可先用 ki_event_create 建一个）。');
  for (const item of available) console.log(`  #${item.shortId}  ${item.title}`);
  if (available.length >= 5) {
    console.log(`（服务端最多回显 5 条，可能还有更多：ki-client events --scope ${scope} 看全量）`);
  }
  return 1;
}

export async function runCommit(args: ParsedArgs, remote: ResolvedRemote): Promise<number> {
  const sub = args.positionals[0];
  if (sub !== 'add') {
    throw new ClientError('USAGE', `不认识的子命令：${sub ?? '(空)'}`, `用法：\n  ${USAGE}`);
  }
  if (args.positionals.length > 1) {
    throw new ClientError('USAGE', `多余的参数：${args.positionals.slice(1).join(' ')}`, `用法：\n  ${USAGE}`);
  }

  const scope = args.string('scope')?.trim();
  const eventRef = args.string('event')?.trim();
  if (!scope) throw new ClientError('USAGE', '缺参数：scope', `用法：\n  ${USAGE}`);
  if (!eventRef) throw new ClientError('USAGE', '缺参数：event（#N 或 evt_…）', `用法：\n  ${USAGE}`);

  const repoRaw = args.has('repo') ? (args.string('repo') ?? '').trim() : undefined;
  if (repoRaw !== undefined && !repoRaw) {
    throw new ClientError('USAGE', '--repo 的值不能为空', `用法：\n  ${USAGE}`);
  }
  const repo = repoRaw ?? process.cwd();
  const rangeRaw = args.has('range') ? (args.string('range') ?? '').trim() : undefined;
  const sinceRaw = args.has('since') ? (args.string('since') ?? '').trim() : undefined;
  const descRaw = args.has('description') ? (args.string('description') ?? '').trim() : undefined;

  if (rangeRaw !== undefined && !rangeRaw) throw new ClientError('USAGE', '--range 的值不能为空', `用法：\n  ${USAGE}`);
  if (sinceRaw !== undefined && !sinceRaw) throw new ClientError('USAGE', '--since 的值不能为空', `用法：\n  ${USAGE}`);
  if (rangeRaw !== undefined && sinceRaw !== undefined) {
    throw new ClientError('USAGE', '--range 与 --since 不能同时使用', '二选一：--range A..B 或 --since <时间>');
  }
  if (rangeRaw !== undefined && rangeRaw.startsWith('-')) {
    throw new ClientError('USAGE', `--range 不能以 - 开头：${rangeRaw}`, '传入 git 范围（如 main..HEAD 或 v1..v2）');
  }
  if (descRaw !== undefined) {
    if (rangeRaw !== undefined || sinceRaw !== undefined) {
      throw new ClientError('USAGE', '--description 仅用于上报单条 HEAD，不能与 --range / --since 同用', '补报范围时各提交使用自己的提交信息');
    }
    if (!descRaw) throw new ClientError('USAGE', '--description 不能为空', `用法：\n  ${USAGE}`);
  }

  const asJson = args.bool('json');

  let repoStat: fs.Stats;
  try {
    repoStat = fs.statSync(repo);
  } catch {
    throw new ClientError('GIT_ERROR', `仓库目录不存在或不可访问：${repo}`, '检查 --repo 路径后重试，或改用 MCP 上报');
  }
  if (!repoStat.isDirectory()) {
    throw new ClientError('GIT_ERROR', `--repo 不是目录：${repo}`, '传入仓库目录路径，或改用 MCP 上报');
  }

  const repoCheck = await execGit(repo, ['rev-parse', '--is-inside-work-tree']);
  if (!repoCheck.ok || repoCheck.stdout.trim() !== 'true') {
    throw new ClientError(
      'GIT_ERROR',
      `不是 git 仓库或目录不可用：${repo}${repoCheck.ok ? '' : `（${repoCheck.detail}）`}`,
      '在 git 仓库内执行，或用 --repo 指定仓库目录；也可改用 MCP 上报',
    );
  }

  const ping = await pingRemote(remote, scope);
  assertCommitCapability(ping, remote.name);

  const [branch, origin] = await Promise.all([readBranch(repo), readOrigin(repo)]);
  const items = await readCommits(repo, rangeRaw, sinceRaw);
  if (items.length === 0) {
    throw new ClientError(
      'USAGE',
      `指定范围内没有提交${rangeRaw !== undefined ? `：${rangeRaw}` : sinceRaw !== undefined ? `：${sinceRaw}` : ''}`,
      '检查 --range / --since 参数，或改用默认 HEAD 上报',
    );
  }
  if (descRaw !== undefined) items[0]!.description = descRaw;

  const reported: CommitSummary[] = [];
  const duplicates: CommitSummary[] = [];

  for (const item of items) {
    const shortHash = item.hash.slice(0, 6);
    const title = titleOf(item.description);
    try {
      const res = await postJson<CommitResponse>(remote, '/open/v1/events/commit', {
        event: eventRef,
        branch,
        origin,
        hash: item.hash,
        ...(item.description ? { description: item.description } : {}),
        ...(item.committedAt ? { committedAt: item.committedAt } : {}),
      }, { scope });
      const summary: CommitSummary = {
        hash: item.hash,
        shortHash,
        title: titleOf(res.commit?.description ?? item.description),
        ...(res.commit?.id ? { id: res.commit.id } : {}),
      };
      if (res.duplicate) duplicates.push(summary);
      else reported.push(summary);
      if (!asJson) {
        console.log(`${res.duplicate ? '已存在' : '已上报'} ${shortHash}（${branch}）：${summary.title}`);
      }
    } catch (err) {
      if (!(err instanceof ClientError)) throw err;
      if (err.serverCode === 'OPEN_API_EVENT_NOT_FOUND') {
        return reportEventNotFound(asJson, remote, scope, eventRef, err);
      }
      if (asJson) {
        console.log(jsonError(remote, scope, eventRef, reported, duplicates, { hash: item.hash, shortHash, title }, err));
        return 1;
      }
      console.log(`中断：新建 ${reported.length} 条 / 已存在 ${duplicates.length} 条；失败 ${shortHash}：${err.message}`);
      throw err;
    }
  }

  if (asJson) {
    console.log(JSON.stringify({
      ok: true,
      remote: remote.name,
      scope,
      event: eventRef,
      reported,
      duplicates,
    }, null, 2));
  } else {
    console.log(`完成：新建 ${reported.length} 条 / 已存在 ${duplicates.length} 条（事件 ${eventRef}）`);
  }
  return 0;
}
