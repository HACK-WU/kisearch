/**
 * doc-disposition.test.ts —— 通用处置计划的指纹口径（B4 · P2）
 *
 * token 是「确认删除」的唯一防漂移机制，错在这里的后果是**删错文档**，
 * 因此把「应当相同的输入」与「必须不同的输入」逐条钉住：
 *   · 顺序无关（候选重排不算漂移）
 *   · scope / group / name / contentHash 任一变化都算漂移（同名跨库、同名改文都要拦住）
 *   · 自动删除上限 20 篇是常量口径（防止有人「优化」成 200）
 *
 * 运行：env -u NODE_OPTIONS -u BASH_ENV npx jiti test/doc-disposition.test.ts
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  AUTO_DELETE_MAX_ITEMS,
  computeDispositionToken,
  dispositionItemKey,
  dispositionsMatchToken,
  summarizeDispositions,
  type DocDispositionItem,
} from '../src/lib/doc-disposition.js';

function item(over: Partial<DocDispositionItem> = {}): DocDispositionItem {
  return {
    scope: 'kisearch',
    group: '部署运维',
    name: '旧版手册',
    action: 'delete',
    reason: '已被新结论取代',
    contentHash: 'h1',
    readByRun: true,
    visibility: 'full',
    isImported: false,
    referencedByOtherEvent: false,
    ...over,
  };
}

describe('computeDispositionToken', () => {
  it('同样的候选 → 同样的指纹（可重复）', () => {
    const a = computeDispositionToken([item(), item({ name: '另一篇', contentHash: 'h2' })]);
    const b = computeDispositionToken([item(), item({ name: '另一篇', contentHash: 'h2' })]);
    assert.equal(a, b);
    assert.equal(a.length, 16, '固定 16 位十六进制');
  });

  it('顺序无关：重排不改变指纹（否则前端每次刷新都"候选已变"）', () => {
    const x = item();
    const y = item({ name: '另一篇', contentHash: 'h2' });
    assert.equal(computeDispositionToken([x, y]), computeDispositionToken([y, x]));
  });

  it('scope 变化 → 指纹变化（同名跨库不得撞）', () => {
    assert.notEqual(
      computeDispositionToken([item()]),
      computeDispositionToken([item({ scope: 'kisearch-wiki' })]),
    );
  });

  it('group / name / contentHash 各自变化 → 指纹变化', () => {
    const base = computeDispositionToken([item()]);
    assert.notEqual(base, computeDispositionToken([item({ group: '故障复盘' })]));
    assert.notEqual(base, computeDispositionToken([item({ name: '新版手册' })]));
    assert.notEqual(base, computeDispositionToken([item({ contentHash: 'h2' })]), '正文被改写必须判漂移');
  });

  it('不参与指纹的字段变化不影响结果（reason / readByRun / visibility）', () => {
    const base = computeDispositionToken([item()]);
    assert.equal(base, computeDispositionToken([item({ reason: '换个说法' })]));
    assert.equal(base, computeDispositionToken([item({ readByRun: false })]));
    assert.equal(base, computeDispositionToken([item({ visibility: 'hidden' })]));
  });

  it('空计划有稳定指纹（不是空串/NaN）', () => {
    const empty = computeDispositionToken([]);
    assert.equal(empty.length, 16);
    assert.equal(empty, computeDispositionToken([]));
  });
});

describe('dispositionsMatchToken', () => {
  it('一致 → true；任一字段漂移 → false', () => {
    const items = [item()];
    const token = computeDispositionToken(items);
    assert.equal(dispositionsMatchToken(items, token), true);
    assert.equal(dispositionsMatchToken([item({ contentHash: 'h9' })], token), false);
    assert.equal(dispositionsMatchToken([item({ scope: 'other' })], token), false);
  });
});

describe('键与汇总', () => {
  it('dispositionItemKey 含 scope（跨库同名不同键）', () => {
    assert.notEqual(
      dispositionItemKey(item()),
      dispositionItemKey(item({ scope: 'kisearch-wiki' })),
    );
  });

  it('summarizeDispositions 按库计数并稳定排序', () => {
    const res = summarizeDispositions([
      item({ scope: 'b' }),
      item({ scope: 'a' }),
      item({ scope: 'b', name: 'x' }),
    ]);
    assert.equal(res.total, 3);
    assert.deepEqual(res.byScope, [{ scope: 'a', count: 1 }, { scope: 'b', count: 2 }]);
  });
});

describe('安全上限', () => {
  it('自动删除上限是 20 篇（误删保护，不是成本预算）', () => {
    assert.equal(AUTO_DELETE_MAX_ITEMS, 20);
  });
});
