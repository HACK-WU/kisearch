/**
 * test/scope-list-page.test.ts
 *
 * `ki_scope_list` 热度排序 + 分页（`lib/scope-list-page.ts`）回归。
 *
 * 口径来自 PM 报告 REQ-01~REQ-05：
 *   ① 默认前 10、热度降序（档 → 窗口调用量 → 文档数 → 名字）；
 *   ② `limit=0` = 全量（Web 页面靠它取全量）；
 *   ③ `offset` 翻页与 `hasMore` / `nextOffset`；越界给空页并标 `offsetOutOfRange`；
 *   ④ `usage === null` 排最后，且**不等于** `unused`；
 *   ⑤ 统计整体不可用 → `statsUnavailable`，排序退化为文档数降序（不是"假热榜"）；
 *   ⑥ `sort=name` 翻页稳定（同名不因统计变化而换位）；
 *   ⑦ `limit` 缺省/负数/超上限的钳制；
 *   ⑧ 窗口可切（d30 的数字与档位按所选窗口取）；
 *   ⑨ 空列表不报错、不算「统计不可用」、不标越界；
 *   ⑩ 默认不下发 `usage` 三档（`verbose:true` 才带）；
 *   ⑪ `views` 瘦身：summary 去 `memberMeta`/审计字段、full 原样、none 不带。
 *
 * 运行：npx jiti test/scope-list-page.test.ts
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { ScopeEntry, ViewInfo } from '../src/scope.js';
import type { ScopeHeat } from '../src/lib/scope-heat.js';
import { pageScopes, normalizeLimit, projectViews } from '../src/lib/scope-list-page.js';

function entry(
  scope: string,
  opts: { heat?: ScopeHeat; read?: number; write?: number; docs?: number; noStats?: boolean } = {},
): ScopeEntry {
  const read = opts.read ?? 0;
  const write = opts.write ?? 0;
  const usage = opts.noStats
    ? null
    : {
      d7: { read, write, lastUsedAt: read + write > 0 ? Date.now() : 0, heat: opts.heat ?? 'unused', coveredDays: 7 },
      d30: { read, write, lastUsedAt: 0, heat: opts.heat ?? 'unused', coveredDays: 30 },
      d90: { read, write, lastUsedAt: 0, heat: opts.heat ?? 'unused', coveredDays: 90 },
      since: '2026-01-01',
      updatedAt: '2026-12-11T00:00:00.000Z',
    };
  return {
    scope,
    kb: true,
    vector: true,
    registered: true,
    readonly: false,
    wikiCount: opts.docs ?? 0,
    ftsOnlyDocCount: 0,
    ftsDocCount: 0,
    topGroups: [],
    topGroupsStale: false,
    usage,
    wikiSync: { enabled: true, writableDir: '/tmp/kb', writableFrom: 'wiki-sync' },
  };
}

test('① 默认返回前 10 条、按热度降序、每条顶层带 heat/read/write', () => {
  const scopes: ScopeEntry[] = [
    entry('hot-big', { heat: 'hot', read: 100 }),
    entry('cold-a', { heat: 'cold', read: 1 }),
    entry('warm-a', { heat: 'warm', read: 10 }),
    entry('unused-a', { heat: 'unused', read: 0 }),
  ];
  for (let i = 0; i < 30; i += 1) scopes.push(entry(`filler-${String(i).padStart(2, '0')}`, { heat: 'unused' }));

  const page = pageScopes(scopes);

  assert.equal(page.total, 34);
  assert.equal(page.returned, 10);
  assert.equal(page.hasMore, true);
  assert.equal(page.nextOffset, 10);
  assert.equal(page.window, 7);
  assert.equal(page.sort, 'heat');
  assert.deepEqual(
    page.scopes.slice(0, 4).map((s) => [s.scope, s.heat, s.read]),
    [['hot-big', 'hot', 100], ['warm-a', 'warm', 10], ['cold-a', 'cold', 1], ['filler-00', 'unused', 0]],
  );
  // 顶层字段与 usage.d7 同源（不各算一遍）
  assert.equal(page.scopes[0].read, scopes[0].usage!.d7.read);
  assert.equal(page.scopes[0].coveredDays, 7);
});

test('② limit=0 返回全量，且不产生第二页', () => {
  const scopes = Array.from({ length: 30 }, (_, i) => entry(`s-${i}`, { heat: 'unused' }));
  const page = pageScopes(scopes, { limit: 0 });
  assert.equal(page.total, 30);
  assert.equal(page.returned, 30);
  assert.equal(page.hasMore, false);
  assert.equal(page.nextOffset, null);
});

test('③ offset 翻页不重不漏；越界返回空页并标 offsetOutOfRange', () => {
  const scopes = Array.from({ length: 45 }, (_, i) => entry(`s-${String(i).padStart(2, '0')}`, { heat: 'unused' }));

  const p1 = pageScopes(scopes, { limit: 20, offset: 0 });
  const p2 = pageScopes(scopes, { limit: 20, offset: p1.nextOffset! });
  const p3 = pageScopes(scopes, { limit: 20, offset: p2.nextOffset! });

  assert.deepEqual([p1.returned, p2.returned, p3.returned], [20, 20, 5]);
  assert.deepEqual([p1.hasMore, p2.hasMore, p3.hasMore], [true, true, false]);
  assert.equal(p3.nextOffset, null);

  const names = [...p1.scopes, ...p2.scopes, ...p3.scopes].map((s) => s.scope);
  assert.equal(new Set(names).size, 45);
  assert.deepEqual(names, [...names].sort());

  const out = pageScopes(scopes, { limit: 20, offset: 100 });
  assert.equal(out.returned, 0);
  assert.equal(out.offsetOutOfRange, true);
  assert.equal(out.hasMore, false);
});

test('④ usage=null 排最后，且 heat 为 null 而不是 unused', () => {
  const scopes = [
    entry('no-stats', { noStats: true, docs: 99 }),
    entry('unused-a', { heat: 'unused' }),
    entry('cold-a', { heat: 'cold', read: 2 }),
  ];
  const page = pageScopes(scopes);
  assert.deepEqual(page.scopes.map((s) => s.scope), ['cold-a', 'unused-a', 'no-stats']);
  assert.equal(page.scopes[2].heat, null);
  assert.equal(page.scopes[2].read, null);
  assert.equal(page.statsUnavailable, false);
});

test('⑤ 统计整体不可用 → statsUnavailable，按文档数降序兜底', () => {
  const scopes = [
    entry('few-docs', { noStats: true, docs: 1 }),
    entry('many-docs', { noStats: true, docs: 50 }),
    entry('mid-docs', { noStats: true, docs: 10 }),
  ];
  const page = pageScopes(scopes);
  assert.equal(page.statsUnavailable, true);
  assert.deepEqual(page.scopes.map((s) => s.scope), ['many-docs', 'mid-docs', 'few-docs']);
});

test('⑥ sort=name 稳定：与任意热度顺序无关', () => {
  const scopes = [
    entry('zeta', { heat: 'hot', read: 99 }),
    entry('alpha', { heat: 'unused' }),
    entry('mid', { heat: 'cold', read: 3 }),
  ];
  const page = pageScopes(scopes, { sort: 'name' });
  assert.deepEqual(page.scopes.map((s) => s.scope), ['alpha', 'mid', 'zeta']);
});

test('⑦ limit 钳制：缺省 10 / 负数按缺省 / 超上限截到 100', () => {
  assert.equal(normalizeLimit(undefined), 10);
  assert.equal(normalizeLimit(-5), 10);
  assert.equal(normalizeLimit(0), 0);
  assert.equal(normalizeLimit(1), 1);
  assert.equal(normalizeLimit(1000), 100);
  assert.equal(normalizeLimit(20.7), 20);
});

test('⑧ 窗口可切：d30 的调用量与热度按所选窗口取', () => {
  const s = entry('a', { heat: 'hot', read: 5 });
  s.usage!.d30 = { read: 500, write: 0, lastUsedAt: 1, heat: 'cold', coveredDays: 30 };
  const d7 = pageScopes([s], { window: 7 });
  const d30 = pageScopes([s], { window: 30 });
  assert.deepEqual([d7.scopes[0].read, d7.scopes[0].heat], [5, 'hot']);
  assert.deepEqual([d30.scopes[0].read, d30.scopes[0].heat], [500, 'cold']);
  assert.equal(d30.window, 30);
});

test('⑨ 空列表不报错、不算「统计不可用」、不标越界', () => {
  const page = pageScopes([]);
  assert.equal(page.total, 0);
  assert.equal(page.returned, 0);
  assert.equal(page.hasMore, false);
  assert.equal(page.statsUnavailable, false);
  assert.equal(page.offsetOutOfRange, false); // 空库 ≠ 翻过头，不产生 hint
});

test('⑩ 默认不下发 usage 三档（顶层字段仍在）；verbose=true 才带', () => {
  const scopes = [entry('a', { heat: 'hot', read: 5, write: 2 })];

  const slim = pageScopes(scopes);
  assert.equal('usage' in slim.scopes[0], false);
  assert.deepEqual(
    [slim.scopes[0].heat, slim.scopes[0].read, slim.scopes[0].write, slim.scopes[0].coveredDays],
    ['hot', 5, 2, 7],
  );

  const full = pageScopes(scopes, { verbose: true });
  assert.deepEqual(Object.keys(full.scopes[0].usage ?? {}), ['d7', 'd30', 'd90', 'since', 'updatedAt']);
});

test('⑪ views 瘦身：summary 去 memberMeta/审计字段，full 原样，none 不带', () => {
  const views: ViewInfo[] = [{
    view: 'v1',
    id: 'v_1',
    members: ['a', 'b'],
    memberMeta: [
      { scope: 'a', kb: true, vector: true, readonly: true, docCount: 3 },
      { scope: 'b', kb: true, vector: false, readonly: false },
    ],
    availableCount: 2,
    missing: [],
    createdBy: 'admin',
    revision: 2,
  }];

  assert.deepEqual(projectViews(views, 'summary'), [
    { view: 'v1', members: ['a', 'b'], availableCount: 2, missing: [] },
  ]);
  assert.equal(projectViews(views, 'full'), views);
  assert.equal(projectViews(views, 'none'), undefined);
  // 没有视图定义时，任何模式都保持 undefined（不压成 []）
  assert.equal(projectViews(undefined, 'summary'), undefined);
});
