/**
 * 事件自动归档调度器（REQ-20261228-002 · 二期）
 *
 * 按事件类型配置的 `archiveAfterDays` 延迟自动归档：
 *   · **默认开启**（2026-12-28）：新建类型默认 1 天，内置类型 bug 1 / 性能 2 / 需求 3 / 技术债 7 天；
 *     早先落盘、缺该字段的存量类型由 `type-service` 读取时回填默认天数；用户显式存 `null` 才关闭；
 *   · 判定 `closedAt != null && archivedAt == null && terminatedAt == null（D-3）
 *     && now - closedAt >= archiveAfterDays * 86_400_000` → 写 `archivedAt = now`；
 *   · 归档只写 `archivedAt`，**不动 `updatedAt` / `revision` / 阶段 / 文档**（与 `setEventArchived`
 *     同构）；
 *   · 已终止事件不自动归档（D-3）；重新打开 / 继续事件会清 `archivedAt` 且 `closedAt=null`，
 *     不会再次满足条件。
 *
 * 触发方式：daemon 启动补扫一次 + 周期扫描（默认 10 分钟，unref 不阻止进程退出）。
 * 幂等与并发：按 scope 写锁串行 + 锁内重读事件，避免与手动归档 / 重开并发；进程级锁
 * 防多 daemon 实例重复跑；单个 scope / 单条事件失败只告警不中断整体。
 */

import { loadConfig } from '../config.js';
import { listAllScopes } from '../scope.js';
import { withScopeWriteLock } from '../scope-write-lock.js';
import { acquireProcessLock, type SchedulerLock } from '../scheduler-lock.js';
import { readAllEvents, findEventIn, isEventArchived, writeEvent } from './store.js';
import { listTypes } from './type-service.js';
import { markArchived } from './event-service.js';
import { validateScope } from '../scope.js';
import { DAY_MS, type EventRecord } from './types.js';

const LOCK_NAME = '.event-archive-scheduler.lock';
/** 周期扫描间隔（10 分钟）：归档是「天」级语义，分钟级精度足够 */
export const ARCHIVE_SWEEP_INTERVAL_MS = 10 * 60 * 1000;

export interface EventArchiveSweepResult {
  scannedScopes: number;
  scannedEvents: number;
  archived: Array<{ scope: string; id: string; shortId: number; title: string }>;
  failed: Array<{ scope: string; id?: string; error: string }>;
}

export interface EventArchiveSweepOptions {
  /** 当前时间（测试注入） */
  now?: number;
  /** 扫描的 scope 列表（缺省 = 配置里注册的库 + 有 KB 数据的库） */
  scopes?: string[];
}

/**
 * 列出需要扫描的库：`listAllScopes()`（有 KB 数据）∪ 配置里注册的库（事件可能先于 KB 数据创建）。
 * 只保留合法库名，跳过视图名（视图不是物理目录）。
 */
export function listEventArchiveScopes(): string[] {
  const set = new Set<string>();
  const add = (name: string): void => {
    try {
      validateScope(name);
      set.add(name);
    } catch {
      /* 非法/保留名跳过（legacy 过滤与校验统一走 validateScope，防两套规则漂移） */
    }
  };
  try {
    for (const s of listAllScopes()) add(s);
  } catch {
    /* 配置读取失败：退化为仅扫描已配置 scopes */
  }
  try {
    const config = loadConfig();
    for (const name of Object.keys(config.scopes ?? {})) add(name);
  } catch {
    /* 忽略 */
  }
  return [...set];
}

/**
 * 到期且可归档的单一判据（外层预筛与锁内复核共用，防两层漂移）：
 * 类型配置了 1~365 的整数天、事件已关闭（未终止）、未归档、已满该天数。
 */
function isArchiveEligible(event: EventRecord, days: number | null | undefined, now: number): boolean {
  if (typeof days !== 'number' || !Number.isInteger(days) || days < 1 || days > 365) return false;
  if (isEventArchived(event)) return false;
  if (event.closedAt === null || event.closedAt === undefined) return false;
  if (event.terminatedAt !== null && event.terminatedAt !== undefined) return false; // D-3：已终止不自动归档
  return now - event.closedAt >= days * DAY_MS;
}

/**
 * 执行一次扫描（幂等）：找出所有到期且未归档、非终止的事件并写 `archivedAt`。
 *
 * 每个库在 `withScopeWriteLock(scope, 'event-auto-archive')` 内一次处理完候选批次
 * （只读库会被只读门禁拦截，catch 后记 failed 不中断其它库）；锁内重读一次事件表与类型表，
 * 防止并发重开 / 手动归档穿透。
 */
export async function sweepEventArchive(opts: EventArchiveSweepOptions = {}): Promise<EventArchiveSweepResult> {
  const now = opts.now ?? Date.now();
  const scopes = opts.scopes ?? listEventArchiveScopes();
  const result: EventArchiveSweepResult = { scannedScopes: 0, scannedEvents: 0, archived: [], failed: [] };

  for (const scope of scopes) {
    result.scannedScopes += 1;
    let events: EventRecord[];
    try {
      events = readAllEvents(scope);
    } catch (err) {
      result.failed.push({ scope, error: (err as Error).message });
      continue;
    }
    if (events.length === 0) continue;

    let types: Map<string, number | null>;
    try {
      types = new Map(listTypes(scope).map((t) => [t.id, t.archiveAfterDays ?? null] as const));
    } catch (err) {
      result.failed.push({ scope, error: (err as Error).message });
      continue;
    }

    // 预筛：外层用与锁内同一套判据（isArchiveEligible），避免两层校验漂移
    const candidates = events.filter((ev) => isArchiveEligible(ev, types.get(ev.typeId), now));
    result.scannedEvents += events.length;
    if (candidates.length === 0) continue;

    /*
     * 一次 scope 锁内做完整批：候选可能上千条，逐条取锁+逐条 readAllEvents/listTypes 是
     * O(due × total) 同步盘 I/O（阻塞 daemon 事件循环）。锁内只重读一次事件表与类型表，
     * 单条失败只记 failed 不中断其余。
     */
    try {
      await withScopeWriteLock(scope, 'event-auto-archive', async () => {
        const latestEvents = readAllEvents(scope);
        const latestTypes = new Map(listTypes(scope).map((t) => [t.id, t.archiveAfterDays ?? null] as const));
        for (const ev of candidates) {
          const cur = findEventIn(latestEvents, ev.id);
          if (!cur) continue;
          const days = latestTypes.get(cur.typeId);
          if (!isArchiveEligible(cur, days, now)) continue;
          const next = markArchived(cur, now);
          writeEvent(scope, next);
          result.archived.push({ scope, id: cur.id, shortId: cur.shortId, title: cur.title });
        }
      });
    } catch (err) {
      const code = (err as { code?: string }).code;
      if (code === 'SCOPE_READONLY' || code === 'VIEW_NOT_WRITABLE') continue; // 只读库跳过，不算失败
      result.failed.push({ scope, error: (err as Error).message });
    }
  }
  return result;
}

export interface EventArchiveSchedulerState {
  started: boolean;
  disabled: boolean;
  lastRunAt: number | null;
  lastResult: EventArchiveSweepResult | null;
  nextRunAt: number | null;
}

let timer: ReturnType<typeof setInterval> | null = null;
let running = false;
let lock: SchedulerLock | null = null;
let started = false;
let lastRunAt: number | null = null;
let lastResult: EventArchiveSweepResult | null = null;
/** 下一次周期扫描的预定时刻（按 setInterval 启动时刻记录，不在读状态时重算，避免漂移） */
let nextRunAt: number | null = null;

function disabled(): boolean {
  return process.env.KI_DISABLE_EVENT_ARCHIVE_SCHEDULER === '1';
}

async function runOnce(): Promise<void> {
  if (disabled() || running) return;
  running = true;
  try {
    const res = await sweepEventArchive();
    lastRunAt = Date.now();
    lastResult = res;
    if (res.archived.length > 0) {
      console.log(`[event-archive] 自动归档 ${res.archived.length} 条事件`);
    }
    if (res.failed.length > 0) {
      console.warn(`[event-archive] 扫描 ${res.failed.length} 项失败：${res.failed[0]?.error ?? ''}`);
    }
  } catch (err) {
    console.warn(`[event-archive] 自动归档扫描异常：${(err as Error).message}`);
  } finally {
    running = false;
  }
}

/** 启动自动归档调度器（daemon 调用，幂等）：首轮补扫（可延后）+ 周期扫描 */
export function startEventArchiveScheduler(opts?: { initialDelayMs?: number }): void {
  if (started) return;
  if (disabled()) {
    console.warn('[event-archive] 已通过 KI_DISABLE_EVENT_ARCHIVE_SCHEDULER=1 关闭');
    return;
  }
  try {
    lock = acquireProcessLock(loadConfig().dataDir, LOCK_NAME);
    if (!lock) {
      console.warn('[event-archive] 未能获取进程锁（其它实例持有），本实例不启动自动归档调度');
      return;
    }
  } catch (err) {
    console.warn(`[event-archive] 启动失败：${(err as Error).message}`);
    return;
  }
  started = true;
  const delay = opts?.initialDelayMs ?? 0;
  if (delay > 0) {
    // 首轮延后：避免 daemon 刚启动接流量时做全库同步读盘
    const t = setTimeout(() => { void runOnce(); }, delay);
    t.unref?.();
  } else {
    void runOnce();
  }
  nextRunAt = Date.now() + ARCHIVE_SWEEP_INTERVAL_MS;
  timer = setInterval(() => {
    nextRunAt = Date.now() + ARCHIVE_SWEEP_INTERVAL_MS;
    void runOnce();
  }, ARCHIVE_SWEEP_INTERVAL_MS);
  timer.unref?.();
}

export function stopEventArchiveScheduler(): void {
  if (timer) {
    clearInterval(timer);
    timer = null;
  }
  started = false;
  nextRunAt = null;
  try {
    lock?.release();
  } catch {
    /* 忽略 */
  }
  lock = null;
}

export function getEventArchiveSchedulerState(): EventArchiveSchedulerState {
  return {
    started,
    disabled: disabled(),
    lastRunAt,
    lastResult,
    nextRunAt: timer ? nextRunAt : null,
  };
}
