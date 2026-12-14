/**
 * dir-sync-scheduler.ts —— 目录 git 同步的定时器（2026-12-14 · 切片 5 · 工作项 3）
 *
 * ═══ 为什么不塞进 datasource-scheduler ═══
 * 那个调度器的候选类型、运行入口、状态结构都绑在 `DataSourceRecord` 上
 * （`runScheduledSync` → `syncDataSource` → 导入）。把第二种候选塞进去会让
 * "同步会导入"这条既有语义出现分叉，风险大于收益。这里**复用同一套零件**：
 * · 到期计算：`computeNextRun`（与数据源逐字同口径）；
 * · 进程锁：`acquireProcessLock`（同一实现，只是锁文件名不同）；
 * · 任务台账：`runDirSync` 内部建 `dir-sync` 任务。
 *
 * ═══ 运行形态 ═══
 * 按需定时器：只有存在启用计划时才 arm 最近到期的一个；fire → 跑一次 → 重算。
 * 运行在 daemon HTTP 进程内（与数据源调度器同生命周期），进程级锁防多实例重复触发。
 */

import { loadConfig, type KiConfig } from './config.js';
import { computeNextRun } from './datasource-schedule.js';
import { nextDirSyncRun, readDirSyncRegistry, type DirSyncEntry } from './dir-sync-registry.js';
import { runDirSync } from './dir-sync-runner.js';
import { acquireProcessLock, type SchedulerLock } from './scheduler-lock.js';

const MAX_TIMER_MS = 2_147_000_000;
const SKIP_RETRY_MS = 5 * 60 * 1000;
const READ_FAIL_RETRY_MS = 60 * 1000;
const JITTER_FUTURE_MS = 60_000;
const JITTER_DUE_MS = 10_000;
const LOCK_NAME = '.dir-sync-scheduler.lock';

export interface DirSyncSchedulerState {
  started: boolean;
  disabled: boolean;
  enabledEntries: number;
  armed: boolean;
  running: string | null;
  nextRunAt: number | null;
}

export interface DirSyncSchedulerDeps {
  now(): number;
  readEntries(): { entries: DirSyncEntry[]; warning: string | null };
  run(entry: DirSyncEntry): Promise<{ ok: boolean; changed?: boolean; code?: string }>;
  setTimer(fn: () => void, ms: number): ReturnType<typeof setTimeout>;
  clearTimer(timer: ReturnType<typeof setTimeout>): void;
  random(): number;
  disabled(): boolean;
  acquireLock?(): SchedulerLock | null;
  config?(): KiConfig;
}

function log(message: string): void {
  process.stderr.write(`[kisearch-dir-sync] ${message}\n`);
}

interface Candidate {
  entry: DirSyncEntry;
  at: number;
  due: boolean;
}

function candidatesOf(deps: DirSyncSchedulerDeps, now: number): Candidate[] {
  const { entries, warning } = deps.readEntries();
  if (warning) log(warning);
  const out: Candidate[] = [];
  for (const entry of entries) {
    const next = computeNextRun({ schedule: entry.schedule, lastSyncAt: entry.lastSync?.at ?? null, now });
    if (next.nextRunAt === null) continue;
    out.push({ entry, at: next.nextRunAt, due: next.due });
  }
  out.sort((a, b) => a.at - b.at);
  return out;
}

function keyOf(entry: DirSyncEntry): string {
  return `${entry.scope}\u0000${entry.realRoot}`;
}

export class DirSyncScheduler {
  private readonly deps: DirSyncSchedulerDeps;
  private started = false;
  private disabled = false;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private firing = false;
  private runningKey: string | null = null;
  private lock: SchedulerLock | null = null;
  private enabledEntries = 0;
  private nextRunAt: number | null = null;

  constructor(deps: DirSyncSchedulerDeps) {
    this.deps = deps;
  }

  start(): void {
    if (this.started) return;
    if (this.deps.disabled()) {
      this.disabled = true;
      log('已通过 KI_DISABLE_DIR_SYNC_SCHEDULER=1 关闭');
      return;
    }
    if (this.deps.acquireLock) {
      this.lock = this.deps.acquireLock();
      if (!this.lock) {
        log('未获取到调度锁（可能已有 daemon 在调度），本进程不启动');
        return;
      }
    }
    this.started = true;
    log('启动');
    this.refresh();
  }

  stop(): void {
    if (!this.started && !this.lock) return;
    this.started = false;
    this.clearTimer();
    this.runningKey = null;
    this.lock?.release();
    this.lock = null;
  }

  refresh(): void {
    if (!this.started || this.runningKey !== null) return;
    this.clearTimer();
    let candidates: Candidate[];
    try {
      candidates = candidatesOf(this.deps, this.deps.now());
    } catch (err) {
      log(`读取计划失败，${READ_FAIL_RETRY_MS}ms 后重试：${(err as Error).message}`);
      this.arm(READ_FAIL_RETRY_MS, null);
      return;
    }
    this.enabledEntries = candidates.length;
    if (candidates.length === 0) {
      this.nextRunAt = null;
      return;
    }
    const first = candidates[0]!;
    this.nextRunAt = first.at;
    const base = Math.max(0, Math.min(first.at - this.deps.now(), MAX_TIMER_MS));
    const jitter = this.deps.random() * (first.due ? JITTER_DUE_MS : JITTER_FUTURE_MS);
    this.arm(base + Math.round(jitter), first.at);
  }

  getState(): DirSyncSchedulerState {
    return {
      started: this.started,
      disabled: this.disabled,
      enabledEntries: this.enabledEntries,
      armed: this.timer !== null,
      running: this.runningKey,
      nextRunAt: this.nextRunAt,
    };
  }

  private clearTimer(): void {
    if (this.timer !== null) {
      this.deps.clearTimer(this.timer);
      this.timer = null;
    }
  }

  private arm(ms: number, nextRunAt: number | null): void {
    this.clearTimer();
    this.nextRunAt = nextRunAt;
    const timer = this.deps.setTimer(() => { void this.fire(); }, Math.max(0, ms));
    timer.unref?.();
    this.timer = timer;
  }

  private async fire(): Promise<void> {
    this.timer = null;
    if (!this.started || this.firing) return;
    this.firing = true;
    try {
      const due = candidatesOf(this.deps, this.deps.now()).filter((c) => c.due);
      if (due.length === 0) {
        this.refresh();
        return;
      }
      const target = due[0]!;
      const key = keyOf(target.entry);
      this.runningKey = key;
      const result = await this.deps.run(target.entry);
      if (!result.ok) {
        log(`${target.entry.scope} 同步失败：${result.code ?? 'failed'}`);
      } else {
        log(`${target.entry.scope} ${result.changed ? '已快进' : '已是最新'}`);
      }
    } catch (err) {
      log(`执行失败：${(err as Error).message}`);
    } finally {
      this.firing = false;
      this.runningKey = null;
      this.refresh();
    }
  }

  /** 测试用：重置内部状态（不释放锁） */
  __resetForTest(): void {
    this.clearTimer();
    this.started = false;
    this.disabled = false;
    this.firing = false;
    this.runningKey = null;
    this.enabledEntries = 0;
    this.nextRunAt = null;
  }
}

const productionDeps: DirSyncSchedulerDeps = {
  now: () => Date.now(),
  readEntries: () => readDirSyncRegistry(),
  run: async (entry) => {
    const r = await runDirSync({ scope: entry.scope, dir: entry.dir, trigger: 'schedule' });
    return r.ok ? { ok: true, changed: r.changed } : { ok: false, code: r.code };
  },
  setTimer: (fn, ms) => setTimeout(fn, ms),
  clearTimer: (timer) => clearTimeout(timer),
  random: () => Math.random(),
  disabled: () => process.env.KI_DISABLE_DIR_SYNC_SCHEDULER === '1',
  acquireLock: () => acquireProcessLock(loadConfig().dataDir, LOCK_NAME),
};

let singleton: DirSyncScheduler | null = null;

function getSingleton(): DirSyncScheduler {
  if (!singleton) singleton = new DirSyncScheduler(productionDeps);
  return singleton;
}

/** 仅 HTTP daemon 调用；幂等 */
export function startDirSyncScheduler(): void {
  getSingleton().start();
}

export function stopDirSyncScheduler(): void {
  singleton?.stop();
}

/** 计划保存 / 删除后重算到期；未启动时无操作 */
export function refreshDirSyncScheduler(): void {
  singleton?.refresh();
}

export function getDirSyncSchedulerState(): DirSyncSchedulerState {
  return singleton?.getState() ?? {
    started: false,
    disabled: process.env.KI_DISABLE_DIR_SYNC_SCHEDULER === '1',
    enabledEntries: 0,
    armed: false,
    running: null,
    nextRunAt: null,
  };
}
