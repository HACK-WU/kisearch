/**
 * dir-sync-runner.ts —— 目录同步的执行层（2026-12-14 · 切片 5 · 工作项 3）
 *
 * 顺序固定：**校验 → 建任务 → 加锁 → 快进 → 回写台账 → 结束任务**。
 *
 * ═══ 为什么不取 scope 写锁 ═══
 * `datasource-sync` 取 scope 写锁是因为它要写知识库元数据；目录同步**只动 git 工作树**，
 * 拿 scope 写锁会让「拉一个 2GB 的仓库」期间整库文档写入排队。这里用**按仓库根的进程内锁**：
 * 同一仓库的并发同步互斥即可，其它写操作不受影响。
 *
 * ═══ 失败方向 ═══
 * 任何失败都写任务台账（`failed` + code）并在台账里记 `lastSync`；
 * 但**不修改工作区**（`git-sync` 只用 ff-only，失败面是"没动"）。
 */

import fs from 'node:fs';
import path from 'node:path';

import { isScopeReadonly, loadConfig, type KiConfig } from './config.js';
import { createTaskReporter } from './task-registry.js';
import type { GitBranchErrorCode, GitSyncErrorCode } from './git-sync.js';
import { fastForwardDir, inspectGitDir, isValidBranchName, maskRemoteUrl, switchGitBranch } from './git-sync.js';
import { findDirSyncEntry, recordDirSyncResult, type DirSyncEntry, type DirSyncLastResult } from './dir-sync-registry.js';
import { computeNextRun } from './datasource-schedule.js';

export type DirSyncTrigger = 'manual' | 'schedule';

export type DirSyncRunCode =
  | GitSyncErrorCode
  | 'SCOPE_READONLY'
  | 'BUSY'
  | 'TASK_UNAVAILABLE';

export type DirBranchSwitchCode =
  | GitBranchErrorCode
  | 'SCOPE_REQUIRED'
  | 'SCOPE_READONLY'
  | 'BUSY'
  | 'TASK_UNAVAILABLE';

export interface DirBranchSwitchOk {
  ok: true;
  taskId: string;
  repoRoot: string;
  branch: string;
  /** false = 本来就在该分支（未做任何 git 动作，也未写台账结果） */
  switched: boolean;
}

export interface DirBranchSwitchFail {
  ok: false;
  code: DirBranchSwitchCode;
  error: string;
  taskId?: string;
}

export type DirBranchSwitchResult = DirBranchSwitchOk | DirBranchSwitchFail;

export interface DirSyncRunOk {
  ok: true;
  taskId: string;
  repoRoot: string;
  changed: boolean;
  before: string | null;
  after: string | null;
  advanced: number;
}

export interface DirSyncRunFail {
  ok: false;
  code: DirSyncRunCode;
  error: string;
  taskId?: string;
}

export type DirSyncRunResult = DirSyncRunOk | DirSyncRunFail;

/** 同一仓库根的并发保护（进程内；跨进程靠仓库自身的 index.lock） */
const running = new Map<string, DirSyncTrigger>();

function resolveRealRoot(dir: string): string {
  try {
    return fs.realpathSync(dir);
  } catch {
    return path.resolve(dir);
  }
}

export interface RunDirSyncDeps {
  /** 测试注入台账目录 */
  kiDir?: string;
  /** 单条 git 命令超时 */
  timeoutMs?: number;
  now?: () => number;
}

/**
 * 执行一次目录同步（手动 / 定时共用）。
 *
 * @param scope 归属库（只用于任务台账与结果记录；git 操作与库无关）
 * @param dir 用户配置的目录（可为仓库子目录；实际拉仓库根）
 */
export async function runDirSync(
  args: { config?: KiConfig; scope: string; dir: string; trigger: DirSyncTrigger; operatorLabel?: string },
  deps: RunDirSyncDeps = {},
): Promise<DirSyncRunResult> {
  const config = args.config ?? loadConfig();
  const scope = args.scope.trim();
  const dir = args.dir.trim();
  if (!scope) return { ok: false, code: 'SCOPE_REQUIRED' as DirSyncRunCode, error: '缺少 scope' };
  if (!dir) return { ok: false, code: 'DIR_UNREADABLE', error: '缺少目录' };
  if (isScopeReadonly(config, scope)) {
    return { ok: false, code: 'SCOPE_READONLY', error: '该知识库为只读：不能触发目录同步' };
  }

  // 先轻量校验（不 fetch）：非 git / 不可读不该占用任务台账
  const probe = inspectGitDir(dir, { fetch: false });
  if (!probe.ok) return probe;
  const realRoot = probe.value.repoRoot;

  /*
   * 同时登记「仓库根」与「配置时写的目录」：
   * AI 资源常映射仓库子目录（如 `repo/src/lib`），读根守卫用的是映射目录的 realRoot，
   * 只登记仓库根会让"子目录正在同步"漏判 —— 恰恰是最常见的映射形态。
   */
  const configuredRoot = resolveRealRoot(dir);
  const locks = lockKeys(realRoot, configuredRoot);
  if (!tryLockRepo(locks, args.trigger)) {
    return { ok: false, code: 'BUSY', error: '该仓库正在同步中，请稍后再试' };
  }

  let task;
  const taskId = globalThis.crypto.randomUUID();
  try {
    task = createTaskReporter(config, {
      id: taskId,
      // 任务台账的 source 只认枚举（web / scheduler）；手动入口来自设置页
      source: args.trigger === 'schedule' ? 'scheduler' : 'web',
      operation: 'dir-sync',
      scope,
      operator: { type: args.trigger === 'schedule' ? 'scheduler' : 'user', label: args.operatorLabel ?? '目录同步' },
    });
  } catch (err) {
    // 不建任务就不跑：否则"跑了但没人知道"（护栏 #3）
    unlockRepo(locks);
    return { ok: false, code: 'TASK_UNAVAILABLE', error: `任务台账不可用：${(err as Error).message}` };
  }
  // REQ-20261217-002：台账只落目录 basename（不落绝对路径——任务台账跨用户共享，
  // 完整路径会泄漏主机目录结构；单段名足以区分同库多目录）。
  // 根路径 / 尾斜杠等取不到有效单段名时不写字段，前端降级为只显示「目录同步」。
  task.update({
    state: 'running',
    startedAt: (deps.now ?? Date.now)(),
    ...(path.basename(dir) ? { params: { dirName: path.basename(dir), dirAction: 'sync' } } : {}),
  });

  try {
    const ff = fastForwardDir(dir, { ...(deps.timeoutMs !== undefined ? { timeoutMs: deps.timeoutMs } : {}) });
    const at = (deps.now ?? Date.now)();
    if (!ff.ok) {
      recordDirSyncResult(scope, dir, {
        at, outcome: 'failed', code: ff.code, error: ff.error,
      }, { ...(deps.kiDir !== undefined ? { kiDir: deps.kiDir } : {}) });
      task.finish('failed', { errorCode: ff.code, error: ff.error });
      return { ok: false, code: ff.code, error: ff.error, taskId };
    }

    recordDirSyncResult(scope, dir, {
      at,
      outcome: 'succeeded',
      before: ff.value.before,
      after: ff.value.after,
      advanced: ff.value.advanced,
    }, { ...(deps.kiDir !== undefined ? { kiDir: deps.kiDir } : {}) });
    task.finish('succeeded');
    return {
      ok: true,
      taskId,
      repoRoot: ff.value.repoRoot,
      changed: ff.value.changed,
      before: ff.value.before,
      after: ff.value.after,
      advanced: ff.value.advanced,
    };
  } catch (err) {
    const message = (err as Error).message;
    try {
      task.finish('failed', { errorCode: 'GIT_FAILED', error: message });
    } catch { /* 台账写失败不掩盖真实错误 */ }
    return { ok: false, code: 'GIT_FAILED', error: message, taskId };
  } finally {
    unlockRepo(locks);
  }
}

/** 按仓库根 + 配置目录取锁键（去重，避免同一路径重复登记） */
function lockKeys(...dirs: string[]): string[] {
  return [...new Set(dirs.filter(Boolean))];
}

function tryLockRepo(keys: string[], trigger: DirSyncTrigger): boolean {
  if (keys.some((key) => running.has(key))) return false;
  for (const key of keys) running.set(key, trigger);
  return true;
}

function unlockRepo(keys: string[]): void {
  for (const key of keys) running.delete(key);
}

/**
 * 切换一个目录所在仓库的分支（用户显式动作，**不写 lastSync**）。
 *
 * 与 `runDirSync` 同构：校验 → 锁 → 建任务 → 执行 → 结束任务。
 * 差异：不落台账结果（切分支不是一次同步）、不 fetch+ff（只切，落后多少交给「立即同步」）。
 */
export async function runDirBranchSwitch(
  args: { config?: KiConfig; scope: string; dir: string; branch: string; operatorLabel?: string },
  deps: { kiDir?: string; timeoutMs?: number; now?: () => number } = {},
): Promise<DirBranchSwitchResult> {
  const config = args.config ?? loadConfig();
  const scope = args.scope.trim();
  const dir = args.dir.trim();
  const branch = args.branch.trim();
  if (!scope) return { ok: false, code: 'SCOPE_REQUIRED', error: '缺少 scope' };
  if (!dir) return { ok: false, code: 'DIR_UNREADABLE', error: '缺少目录' };
  if (!isValidBranchName(branch)) {
    return { ok: false, code: 'BRANCH_INVALID', error: branch ? `分支名不合法：${branch}` : '缺少分支名' };
  }
  if (isScopeReadonly(config, scope)) {
    return { ok: false, code: 'SCOPE_READONLY', error: '该知识库为只读：不能切换目录分支' };
  }

  // 非 git / 不可读不该占用任务台账
  const probe = inspectGitDir(dir, { fetch: false });
  if (!probe.ok) return probe;
  const realRoot = probe.value.repoRoot;
  const configuredRoot = resolveRealRoot(dir);
  const locks = lockKeys(realRoot, configuredRoot);
  if (!tryLockRepo(locks, 'manual')) {
    return { ok: false, code: 'BUSY', error: '该仓库正在同步或切换中，请稍后再试' };
  }

  let task;
  const taskId = globalThis.crypto.randomUUID();
  try {
    task = createTaskReporter(config, {
      id: taskId,
      source: 'web',
      // 复用 dir-sync：协调器把该 operation 判为 engine-only（不占 scope 写锁）。
      // 新增 operation 名必须登记 operation-coordinator，收益为零。
      operation: 'dir-sync',
      scope,
      operator: { type: 'user', label: args.operatorLabel ?? 'AI 资源 · 切换分支' },
    });
  } catch (err) {
    unlockRepo(locks);
    return { ok: false, code: 'TASK_UNAVAILABLE', error: `任务台账不可用：${(err as Error).message}` };
  }
  task.update({
    state: 'running',
    startedAt: (deps.now ?? Date.now)(),
    ...(path.basename(dir) ? { params: { dirName: path.basename(dir), dirAction: 'branch' } } : {}),
  });

  try {
    const r = switchGitBranch(dir, branch, { ...(deps.timeoutMs !== undefined ? { timeoutMs: deps.timeoutMs } : {}) });
    if (!r.ok) {
      task.finish('failed', { errorCode: r.code, error: r.error });
      return { ok: false, code: r.code, error: r.error, taskId };
    }
    task.finish('succeeded');
    return {
      ok: true,
      taskId,
      repoRoot: r.value.repoRoot,
      branch: r.value.branch,
      switched: r.value.switched,
    };
  } catch (err) {
    const message = (err as Error).message;
    try {
      task.finish('failed', { errorCode: 'GIT_FAILED', error: message });
    } catch { /* 台账写失败不掩盖真实错误 */ }
    return { ok: false, code: 'GIT_FAILED', error: message, taskId };
  } finally {
    unlockRepo(locks);
  }
}

/** 是否有该仓库的同步在跑（读根守卫用：同步中不读半更新工作区） */
export function isDirSyncing(dir: string): boolean {
  return running.has(resolveRealRoot(dir));
}

export interface DirSyncStatus {
  dir: string;
  repoRoot: string;
  branch: string | null;
  upstream: string | null;
  ahead: number;
  behind: number;
  dirty: boolean;
  syncing: boolean;
  /** 脱敏后的 `remote.origin.url`（服务端打码：凭据不下发浏览器）；无 origin 时 null */
  remoteUrl: string | null;
  /** null = 这个目录没配同步计划（手动仍可用） */
  plan: { schedule: DirSyncEntry['schedule']; nextRunAt: number | null; due: boolean } | null;
  lastSync: DirSyncLastResult | null;
}

/**
 * 目录同步状态（**不 fetch**）：面板每行都要它，fetch 会把一次渲染变成一轮远端请求。
 * 远端"落后几个提交"由 `POST /ai-resources/sync` 之后的结果回答。
 */
export function describeDirSync(
  scope: string,
  dir: string,
  opts: { kiDir?: string; now?: number } = {},
): { ok: true; value: DirSyncStatus } | { ok: false; code: string; error: string } {
  const probe = inspectGitDir(dir, { fetch: false });
  if (!probe.ok) return probe;
  const entry = findDirSyncEntry(scope, dir, opts);
  const now = opts.now ?? Date.now();
  const next = entry
    ? computeNextRun({ schedule: entry.schedule, lastSyncAt: entry.lastSync?.at ?? null, now })
    : null;
  return {
    ok: true,
    value: {
      dir,
      repoRoot: probe.value.repoRoot,
      branch: probe.value.branch,
      upstream: probe.value.upstream,
      ahead: probe.value.ahead,
      behind: probe.value.behind,
      dirty: probe.value.dirty,
      syncing: isDirSyncing(dir),
      remoteUrl: maskRemoteUrl(probe.value.remoteUrl),
      plan: entry && next
        ? { schedule: entry.schedule, nextRunAt: next.nextRunAt, due: next.due }
        : null,
      lastSync: entry?.lastSync ?? null,
    },
  };
}
