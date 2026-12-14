/**
 * dir-sync-scheduler.test.ts —— 目录同步定时器（切片 5 · 工作项 3）
 *
 * 只测三类容易写错的点（定时器本体与数据源调度器同构，不重复铺满）：
 *   ① 有启用计划 → arm 到最近到期（due 用短 jitter）；到期 → run 恰好一次；
 *   ② 无计划 → 不 arm（按需存在，不空转）；
 *   ③ 关闭开关 → 不启动。
 *
 * 运行：npx jiti test/dir-sync-scheduler.test.ts
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { DirSyncScheduler, type DirSyncSchedulerDeps } from '../src/lib/dir-sync-scheduler.js';
import type { DirSyncEntry } from '../src/lib/dir-sync-registry.js';

const NOW = new Date(2026, 11, 14, 10, 0).getTime();
const MIN = 60_000;

interface FakeTimer {
  fn: () => void;
  ms: number;
  cleared: boolean;
  unref(): void;
}

function entry(overrides: Partial<DirSyncEntry> = {}): DirSyncEntry {
  return {
    scope: 'mem',
    dir: '/tmp/repo',
    realRoot: '/tmp/repo',
    schedule: {
      enabled: true,
      mode: 'interval',
      intervalValue: 30,
      intervalUnit: 'minute',
      at: null,
      repeat: null,
      revision: 1,
      enabledAt: NOW - 31 * MIN,
      enabledAtLocal: null,
    } as DirSyncEntry['schedule'],
    ...overrides,
  };
}

function harness(entries: DirSyncEntry[], opts: { disabled?: boolean } = {}) {
  let clock = NOW;
  let current = entries;
  const timers: FakeTimer[] = [];
  const runs: DirSyncEntry[] = [];
  const deps: DirSyncSchedulerDeps = {
    now: () => clock,
    readEntries: () => ({ entries: current, warning: null }),
    run: async (e) => {
      runs.push(e);
      // 模拟"跑完写回 lastSync"：否则下一轮仍然 due，会一直立刻重跑
      current = current.map((x) => (x.scope === e.scope && x.realRoot === e.realRoot
        ? { ...x, lastSync: { at: clock, outcome: 'succeeded' as const } }
        : x));
      return { ok: true, changed: true };
    },
    setTimer: (fn, ms) => {
      const t: FakeTimer = { fn, ms, cleared: false, unref: () => {} };
      timers.push(t);
      return t as unknown as ReturnType<typeof setTimeout>;
    },
    clearTimer: (timer) => {
      const t = timer as unknown as FakeTimer;
      t.cleared = true;
    },
    random: () => 0,
    disabled: () => opts.disabled === true,
  };
  const scheduler = new DirSyncScheduler(deps);
  return { scheduler, timers, runs, advance: (ms: number) => { clock += ms; } };
}

describe('① 有启用计划', () => {
  it('arm 在 0ms（已到期 + jitter=0），到点只跑一次', async () => {
    const h = harness([entry()]);
    h.scheduler.start();
    assert.equal(h.timers.length, 1);
    assert.equal(h.timers[0]!.ms, 0, '已到期应立即触发');

    h.timers[0]!.fn();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(h.runs.length, 1);
    assert.equal(h.runs[0]!.scope, 'mem');

    // 跑完 refresh 会按新的 lastSync 重新 arm（下一周期）
    const state = h.scheduler.getState();
    assert.equal(state.running, null);
    assert.ok(state.nextRunAt !== null && state.nextRunAt > NOW);
  });

  it('未到期 → arm 到剩余时间 (30min - 已过 1min)', () => {
    const fresh = entry({
      schedule: { ...entry().schedule, enabledAt: NOW - 1 * MIN } as DirSyncEntry['schedule'],
    });
    const h = harness([fresh]);
    h.scheduler.start();
    assert.equal(h.timers.length, 1);
    assert.ok(h.timers[0]!.ms >= 28 * MIN && h.timers[0]!.ms <= 30 * MIN, `实际 ${h.timers[0]!.ms}`);
  });
});

describe('②③ 无计划 / 关闭', () => {
  it('没有条目 → 不 arm', () => {
    const h = harness([]);
    h.scheduler.start();
    assert.equal(h.timers.length, 0);
    assert.equal(h.scheduler.getState().armed, false);
  });

  it('关闭开关 → 不启动', () => {
    const h = harness([entry()], { disabled: true });
    h.scheduler.start();
    assert.equal(h.timers.length, 0);
    assert.equal(h.scheduler.getState().started, false);
  });
});
