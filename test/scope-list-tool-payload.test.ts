/**
 * test/scope-list-tool-payload.test.ts
 *
 * `ki_scope_list` **工具层**响应组装回归（review Q1：默认徒身路径此前只有纯函数单测）。
 *
 * 被测函数是 `mcp-tools/scope-list.ts::buildScopeListResponse` —— 整条链路上唯一做
 * 「鉴权 → 分页 → 瘦身」三段拼接的地方，顺序错一步就是越权或数据缺口。用一个假
 * `ScopeListResult` 穷举组合，避免 mock 真实 `executeScopeList`。
 *
 * 覆盖：
 *   ① 默认：10 条上限外不切片 / 不下发 usage / views 只回摘要 / 顶层带统计元信息；
 *   ② verbose + views="full"：usage 三档与 memberMeta 都回来（Web 形态）；
 *   ③ RBAC：scope / views / atlas 三处都按授权裁剪，且 count/total 按裁剪后口径；
 *   ④ offset 越界：空页 + hint（不静默空数组）；
 *   ⑤ views="none"：不带该字段（与「读不到视图定义」同形）。
 *
 * 运行：npx jiti test/scope-list-tool-payload.test.ts
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { ScopeEntry, ScopeListResult, ViewInfo } from '../src/scope.js';
import type { ScopeHeat } from '../src/lib/scope-heat.js';
import { buildScopeListResponse } from '../src/lib/mcp-tools/scope-list.js';

function entry(scope: string, opts: { heat?: ScopeHeat; read?: number; write?: number; docs?: number } = {}): ScopeEntry {
  const read = opts.read ?? 0;
  const write = opts.write ?? 0;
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
    wikiSync: { enabled: false, writableDir: null, writableFrom: null },
    usage: {
      d7: { read, write, lastUsedAt: 1, heat: opts.heat ?? 'unused', coveredDays: 7 },
      d30: { read, write, lastUsedAt: 1, heat: opts.heat ?? 'unused', coveredDays: 30 },
      d90: { read, write, lastUsedAt: 1, heat: opts.heat ?? 'unused', coveredDays: 30 },
      since: '2026-11-12',
      updatedAt: '2026-12-11T08:55:47.254Z',
    },
  };
}

const views: ViewInfo[] = [{
  view: 'v1',
  id: 'v_1',
  members: ['a', 'b'],
  memberMeta: [
    { scope: 'a', kb: true, vector: true, readonly: false, docCount: 3 },
    { scope: 'b', kb: true, vector: false, readonly: true },
  ],
  availableCount: 2,
  missing: [],
  revision: 0,
}];

function makeResult(): ScopeListResult {
  return {
    ok: true,
    scopeMode: 'default',
    vectorAvailable: true,
    count: 2,
    scopes: [entry('a', { heat: 'hot', read: 9, docs: 2 }), entry('b', { heat: 'warm', read: 1, docs: 5 })],
    views,
    atlas: { suffix: '-atlas', mappings: { a: 'a-atlas', b: 'b-atlas' } },
  };
}

test('① 默认：不下发 usage、views 只回摘要、顶层带统计元信息', () => {
  const payload = buildScopeListResponse(makeResult(), { authScopes: null });

  assert.equal(payload.count, 2);
  assert.equal(payload.total, 2);
  assert.equal(payload.returned, 2);
  assert.equal(payload.nextOffset, null);
  assert.equal(payload.window, 7);
  assert.equal(payload.sort, 'heat');

  // 默认瘦身：usage 三档不随行，但顶层窗口字段在
  assert.equal('usage' in payload.scopes[0], false);
  assert.deepEqual([payload.scopes[0].heat, payload.scopes[0].read], ['hot', 9]);

  // 视图摘要：没有 memberMeta / 审计字段
  const view = (payload.views as Array<Record<string, unknown>>)[0];
  assert.deepEqual(Object.keys(view).sort(), ['availableCount', 'members', 'missing', 'view']);
  assert.equal('memberMeta' in view, false);

  // 统计元信息（Q2 修复）：默认态也能判断统计起点与新鲜度
  assert.equal(payload.statsSince, '2026-11-12');
  assert.equal(payload.statsUpdatedAt, '2026-12-11T08:55:47.254Z');
  assert.equal(payload.atlas?.suffix, '-atlas');
});

test('② verbose + views=full：三档 usage 与 memberMeta 都回来（Web 形态）', () => {
  const payload = buildScopeListResponse(makeResult(), { authScopes: null, verbose: true, views: 'full' });

  assert.deepEqual(Object.keys(payload.scopes[0].usage ?? {}), ['d7', 'd30', 'd90', 'since', 'updatedAt']);
  const view = (payload.views as ViewInfo[])[0];
  assert.equal(view.memberMeta.length, 2);
  assert.equal(view.revision, 0);
});

test('③ RBAC：scope / views / atlas 三处都裁剪，count 与 total 按裁剪后口径', () => {
  // 图集映射要求「主库 ∧ 图集库」**都**授权，故 a-atlas 也要在集合里，否则 a 的映射同样被裁
  const payload = buildScopeListResponse(makeResult(), { authScopes: ['a', 'a-atlas'], views: 'full' });

  assert.deepEqual(payload.scopes.map((s) => s.scope), ['a']);
  assert.equal(payload.count, 1);
  assert.equal(payload.total, 1);
  // 视图按「视图名 ∧ 全部成员」判定：b 未授权 ⇒ 整个视图被过滤掉。
  // ★ 结果是 `[]` 而不是 `undefined`：`[]` 表示「有视图但全被授权过滤光」，
  //   `undefined` 表示「一个视图都没建 / 读不到定义」—— 两者语义不同，不能压合。
  assert.deepEqual(payload.views, []);
  // atlas 映射两边都要授权：b → b-atlas 被裁掉
  assert.deepEqual(payload.atlas?.mappings, { a: 'a-atlas' });
});

test('④ offset 越界：空页 + hint，不静默返回空数组', () => {
  const payload = buildScopeListResponse(makeResult(), { authScopes: null, offset: 99 });

  assert.equal(payload.returned, 0);
  assert.equal(payload.hasMore, false);
  assert.equal(payload.nextOffset, null);
  assert.match(payload.hint ?? '', /offset=99 超出可见 scope 总数 2/);
});

test('⑤ views="none"：不带该字段（与「读不到视图定义」同形）', () => {
  const payload = buildScopeListResponse(makeResult(), { authScopes: null, views: 'none' });
  assert.equal('views' in payload, false);
});
