/**
 * test/scope-heat.test.ts
 *
 * REQ-20261112-001 S-02 回归：scope 冷热分档。
 *   ① 0 调用的 scope 一律 `unused` 且**不参与相对分档**（否则 162 个里会算出 49 个「热」）；
 *   ② 全 unused 时不调用分区算法、不抛错；
 *   ③ 有调用的按相对分位分出 hot / warm / cold（3 / 4 / 3，10 个候选）；
 *   ④ 时钟回拨（lastUsedAt 在未来）不产生 Infinity / NaN；
 *   ⑤ `makeEmptyScopeUsage` 的 coveredDays 用全局 since 算，未满窗口时如实反映。
 *
 * 运行：npx jiti test/scope-heat.test.ts
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildScopeUsageMap, computeHeat, makeEmptyScopeUsage } from '../src/lib/scope-heat.js';
import { getUsageStorePath } from '../src/lib/scope-usage.js';
import type { KiConfig } from '../src/lib/config.js';

function dayOffset(offset: number): string {
  const d = new Date(Date.now() - offset * 86_400_000);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

test('① 0 调用的 scope 标 unused，且不占分区席位', () => {
  const now = Date.now();
  const entries = [
    { scope: 'hot-a', read: 100, write: 5, lastUsedAt: now },
    { scope: 'zero-1', read: 0, write: 0, lastUsedAt: 0 },
    { scope: 'zero-2', read: 0, write: 0, lastUsedAt: 0 },
  ];
  const heat = computeHeat(entries, now);
  assert.equal(heat.get('zero-1'), 'unused');
  assert.equal(heat.get('zero-2'), 'unused');
  // 唯一有调用的进热区（hotPercent 按「有调用的池子」算，不是按全部 3 个）
  assert.equal(heat.get('hot-a'), 'hot');
});

test('② 全 unused 时不进入分区算法，全标 unused', () => {
  const heat = computeHeat([
    { scope: 'a', read: 0, write: 0, lastUsedAt: 0 },
    { scope: 'b', read: 0, write: 0, lastUsedAt: 0 },
  ], Date.now());
  assert.deepEqual([...heat.values()], ['unused', 'unused']);
});

test('③ 10 个有调用 → 3 热 / 4 温 / 3 冷（相对分位，不因 0 调用被稀释）', () => {
  const now = Date.now();
  const entries = Array.from({ length: 10 }, (_, i) => ({
    scope: `s${i}`,
    read: 100 - i * 10,
    write: 0,
    lastUsedAt: now, // 同一时间，排除衰减干扰
  }));
  const heat = computeHeat(entries, now);
  const counts = { hot: 0, warm: 0, cold: 0, unused: 0 };
  for (const value of heat.values()) counts[value] += 1;
  assert.equal(counts.unused, 0, '都有调用，不应出现 unused');
  assert.equal(counts.hot, 3, 'hotPercent 0.3 × 10 = 3');
  assert.equal(counts.warm, 4, '热区外候选池 7 × 0.5 向上取整 = 4');
  assert.equal(counts.cold, 3);
  // 调用量最高的必须进热区
  assert.equal(heat.get('s0'), 'hot');
  // 调用量最低的必须进冷区
  assert.equal(heat.get('s9'), 'cold');
});

test('④ 时钟回拨（lastUsedAt 在未来）不产生 Infinity / NaN', () => {
  const now = Date.now();
  const future = now + 24 * 3_600_000;
  const heat = computeHeat([
    { scope: 'future', read: 10, write: 0, lastUsedAt: future },
    { scope: 'normal', read: 5, write: 0, lastUsedAt: now },
  ], now);
  for (const value of heat.values()) {
    assert.ok(['hot', 'warm', 'cold', 'unused'].includes(value), `档位应是合法值，实际 ${value}`);
  }
});

test('⑤ makeEmptyScopeUsage：coveredDays 用全局 since 算，不超过窗口', () => {
  const now = Date.now();
  const sinceThreeDaysAgo = dayOffset(3);
  const usage = makeEmptyScopeUsage({ since: sinceThreeDaysAgo, updatedAt: new Date(now).toISOString() }, now);

  assert.equal(usage.d7.read, 0);
  assert.equal(usage.d7.heat, 'unused');
  assert.equal(usage.d7.coveredDays, 4, '3 天前至今 = 4 天，未满 7 天如实反映');
  assert.equal(usage.d30.coveredDays, 4, '同样不超过已统计天数');
  assert.equal(usage.since, sinceThreeDaysAgo);
});

test('⑤b makeEmptyScopeUsage：统计已满窗口时 coveredDays 等于窗口天数', () => {
  const now = Date.now();
  const usage = makeEmptyScopeUsage({ since: dayOffset(200), updatedAt: new Date(now).toISOString() }, now);
  assert.equal(usage.d7.coveredDays, 7);
  assert.equal(usage.d30.coveredDays, 30);
  assert.equal(usage.d90.coveredDays, 90);
});

test('⑥ 162 个活跃 scope：热区不被 maxHotCount 截断（REQ-20261223-001）', () => {
  // ★ 回归锁：SCOPE_HEAT_CONFIG 此前漏改 maxHotCount（继承默认 10），
  // 162 个活跃 scope 按 hotPercent=0.3 应得 49 个热，实际只有 10 个，
  // 39 个本该是「热」的活跃库被静默挤进常温区（实测 hot=10 / warm=76 / cold=76）。
  const now = Date.now();
  const entries = Array.from({ length: 162 }, (_, i) => ({
    scope: `s${i}`,
    read: 1000 - i * 5,
    write: 0,
    lastUsedAt: now - i * 3_600_000,
  }));
  const heat = computeHeat(entries, now);
  const counts = { hot: 0, warm: 0, cold: 0, unused: 0 };
  for (const value of heat.values()) counts[value] += 1;

  assert.equal(counts.hot, Math.ceil(162 * 0.3), '热区应按 hotPercent=0.3 得 49 个，不被 maxHotCount 截断');
  assert.equal(counts.unused, 0, '全部有调用，不应出现 unused');
  assert.equal(counts.hot + counts.warm + counts.cold, 162, '三档守恒');
  assert.equal(heat.get('s0'), 'hot', '调用量最高的必须进热区');
});

test('⑦ 骨架视图不摊分 firstSeen 污染活跃成员 coveredDays；0 调用成员仍用自己的 firstSeen', () => {
  // ★ 回归锁（审查发现）：保留骨架后，若视图名有老骨架（firstSeen 200 天前、窗口内 0 调用），
  // 摊分到「3 天前才首次被统计、今天有调用」的成员身上会把其 firstSeen 拉低成 200 天前，
  // coveredDays 从 4 变满窗 7，提前摘掉前端「仅覆盖 4 天」提示。
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ki-scope-heat-view-'));
  const config = { dataDir, _configPath: path.join(dataDir, 'config.json'), scopes: {} } as unknown as KiConfig;
  try {
    const now = Date.now();
    // 视图配置：viewx 成员为 memA
    fs.writeFileSync(path.join(dataDir, 'views.json'), JSON.stringify({
      version: 2,
      views: { viewx: { id: 'v1', members: ['memA'], revision: 0 } },
    }), 'utf-8');
    const usageFile = getUsageStorePath(config);
    fs.mkdirSync(path.dirname(usageFile), { recursive: true });
    fs.writeFileSync(usageFile, JSON.stringify({
      v: 1,
      updatedAt: new Date(now).toISOString(),
      scopes: {
        // 视图老骨架：窗口内 0 调用，firstSeen 200 天前
        viewx: { firstSeen: dayOffset(200), lastUsedAt: now - 200 * 86_400_000, days: { [dayOffset(200)]: [99, 0, 0] } },
        // 活跃成员：3 天前才首次统计，今天有调用 → 真实覆盖 4 天
        memA: { firstSeen: dayOffset(3), lastUsedAt: now, days: { [dayOffset(0)]: [5, 1, 0] } },
        // 0 调用成员（自身骨架）：3 天前首次统计 → coveredDays 应为 4（自己 firstSeen），而非全局 since
        memZero: { firstSeen: dayOffset(3), lastUsedAt: now - 200 * 86_400_000, days: {} },
      },
    }), 'utf-8');

    const bundle = buildScopeUsageMap(config, now);
    assert.ok(bundle, '统计可用');
    const memA = bundle.byScope.get('memA');
    assert.ok(memA, '活跃成员应在结果里');
    assert.equal(memA.d7.read, 5, '成员计数不受 0 调用视图影响');
    assert.equal(memA.d7.coveredDays, 4, '成员 coveredDays 不得被视图老骨架拉成满窗 7');

    const memZero = bundle.byScope.get('memZero');
    assert.ok(memZero, '0 调用成员仍应出现在结果里（用自身 firstSeen）');
    assert.equal(memZero.d7.heat, 'unused');
    assert.equal(memZero.d7.coveredDays, 4, '0 调用成员用自己的 firstSeen 算 coveredDays');
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
