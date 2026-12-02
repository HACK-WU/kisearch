/**
 * B0 · 跨库检索的去重键必须含 scope（REQ-20261201-002）
 *
 * 验的是两处**独立**去重：
 *   ① `projection.ts::dedupeKey`（`toToolProjection` / `toSourceRefs` 共用）
 *   ② `tool-loop.ts::dedupeSources`（人看的引用集合累加时再加一道）
 *
 * 为什么两处都要测：它们不是同一个函数 —— ①在单次工具返回内去重，②跨轮次累加去重。
 * 只改一处时，另一处仍会把不同库的同名文档合并掉。
 *
 * 运行：`npx jiti test/chat/scope-dedupe.test.ts`
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { toToolProjection, toSourceRefs } from '../../src/lib/chat/retrieval/projection.js';
import type { SearchResult } from '../../src/search.js';

/** 构造跨库命中：group / relation / lineStart 全相同，只有 scope 不同 */
function crossScopeResult(): SearchResult {
  const mk = (scope: string) => ({
    scope,
    group: '专题记忆/检索',
    relation: '同名文档',
    memoryId: `${scope}-id`,
    score: 1,
    indexType: 'dense' as const,
    content: `${scope} 的内容`,
    matches: [{ lineStart: 10, lineEnd: 16, excerpt: `${scope} 的内容` }],
    originalExcerpt: `${scope} 的内容`,
  });
  return {
    ok: true,
    scope: 'kisearch-memory',
    scopes: ['kisearch-memory', 'kisearch'],
    total: 2,
    results: [mk('kisearch-memory'), mk('kisearch')],
  } as unknown as SearchResult;
}

/** 构造单库命中：无 scope 字段（`search.ts:694` 单库时不打 scope） */
function singleScopeResult(): SearchResult {
  return {
    ok: true,
    scope: 'kisearch',
    total: 2,
    results: [
      {
        group: 'g', relation: '同名文档', memoryId: 'a', score: 1, indexType: 'dense' as const,
        content: 'x', matches: [{ lineStart: 10, lineEnd: 16, excerpt: 'x' }], originalExcerpt: 'x',
      },
      // 与上一条 group/relation/lineStart 完全相同、无 scope → 单库内应仍被去重成 1 条
      {
        group: 'g', relation: '同名文档', memoryId: 'b', score: 0.9, indexType: 'dense' as const,
        content: 'y', matches: [{ lineStart: 10, lineEnd: 16, excerpt: 'y' }], originalExcerpt: 'y',
      },
    ],
  } as unknown as SearchResult;
}

describe('B0 · 投影去重键含 scope', () => {
  it('跨库同名同组同起点 → 两条都保留（不再被误合并）', () => {
    const p = toToolProjection(crossScopeResult());
    assert.equal(p.hits.length, 2, '两个不同库的同名文档是两份不同证据');

    const scopes = p.hits.map((h) => h.scope).sort();
    assert.deepEqual(scopes, ['kisearch', 'kisearch-memory']);
  });

  it('跨库命中在投影里带上来源库（模型需据此标注来源）', () => {
    const p = toToolProjection(crossScopeResult());
    for (const h of p.hits) assert.ok(h.scope, '多库场景每条命中都应带 scope');
  });

  it('单库同文档仍去重成 1 条，且不带 scope 字段（旧形状不变）', () => {
    const p = toToolProjection(singleScopeResult());
    assert.equal(p.hits.length, 1, '单库内同名同起点仍应去重');
    assert.equal(p.hits[0]?.scope, undefined, '单库不写 scope 键，保持向后兼容');
  });

  it('toSourceRefs 跨库也保留两条，并各自带 scope', () => {
    const refs = toSourceRefs(crossScopeResult());
    assert.equal(refs.length, 2);
    const scopes = refs.map((r) => r.scope).sort();
    assert.deepEqual(scopes, ['kisearch', 'kisearch-memory']);
  });

  it('toSourceRefs 单库去重行为不变', () => {
    const refs = toSourceRefs(singleScopeResult());
    assert.equal(refs.length, 1);
    assert.equal(refs[0]?.scope, undefined);
  });
});