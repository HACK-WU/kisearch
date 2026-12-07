/**
 * governance-docs-since.test.ts —— 分类页时间维度伪分类（REQ-20261204-002）
 *
 * 锁住五条不变量：
 *  1) `changeKindOf` 的 60 秒分界与前端 `docChangeKind` 一致（同一篇文档不能被判成两类）；
 *  2) `matchChange` 的 new / updated **互斥**——两 tab 数字可相加；
 *  3) 时间窗校验用「归属对应的时间」：3 天前建、1 小时前改 → 只出现在「变更」；
 *  4) 缺时间字段一律不命中，不被兜底成 now；
 *  5) 非法 since / change 在治理路由层是 400（错误码已登记），不静默降级。
 *
 * 运行：env -u NODE_OPTIONS -u BASH_ENV npx jiti test/governance-docs-since.test.ts
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  changeKindOf,
  matchChange,
  matchSince,
  NEW_DOC_WINDOW_MS,
  SINCE_WINDOWS,
  type DocFilters,
} from '../src/lib/doc-filters.js';
import { GOVERNANCE_CODE_NUMBERS, GovernanceError, httpStatusFor } from '../src/lib/governance-errors.js';

const NOW = 1_800_000_000_000;
const HOUR = 3_600_000;

/** 构造 since 参数（与 parseDocFilters 内部形状一致） */
const since24h: DocFilters['since'] = { key: '24h', fromMs: NOW - 24 * HOUR };

describe('changeKindOf：60 秒分界', () => {
  it('创建后 59 秒内算 new', () => {
    assert.equal(changeKindOf({ name: 'a', group: 'g', createdAt: NOW, updatedAt: NOW + 59_000 }), 'new');
  });

  it('正好 60 秒算 updated（边界归变更）', () => {
    assert.equal(changeKindOf({ name: 'a', group: 'g', createdAt: NOW, updatedAt: NOW + NEW_DOC_WINDOW_MS }), 'updated');
  });

  it('创建后很久再改算 updated', () => {
    assert.equal(changeKindOf({ name: 'a', group: 'g', createdAt: NOW - 3 * 24 * HOUR, updatedAt: NOW }), 'updated');
  });

  it('缺 updatedAt → 无法判定（undefined），不得兜底成 new 或 updated', () => {
    assert.equal(changeKindOf({ name: 'a', group: 'g', createdAt: NOW }), undefined);
  });

  it('缺 createdAt 但有 updatedAt → updated（没有"刚建"的证据，不猜成新增）', () => {
    assert.equal(changeKindOf({ name: 'a', group: 'g', updatedAt: NOW }), 'updated');
  });

  it('两个字段都缺 → undefined', () => {
    assert.equal(changeKindOf({ name: 'a', group: 'g' }), undefined);
  });
});

describe('matchChange：new 与 updated 互斥', () => {
  const fresh = { name: 'fresh', group: 'g', createdAt: NOW - HOUR, updatedAt: NOW - HOUR + 10_000 };
  const edited = { name: 'edited', group: 'g', createdAt: NOW - 3 * 24 * HOUR, updatedAt: NOW - HOUR };

  it('同一篇文档不会同时命中两个 tab（两 tab 计数可相加）', () => {
    for (const doc of [fresh, edited]) {
      const asNew = matchChange(doc, 'new', since24h);
      const asUpd = matchChange(doc, 'updated', since24h);
      assert.notEqual(asNew, asUpd, `${doc.name} 必须且只能落在一侧`);
    }
  });

  it('刚创建未再改 → 只在 new', () => {
    assert.equal(matchChange(fresh, 'new', since24h), true);
    assert.equal(matchChange(fresh, 'updated', since24h), false);
  });

  it('3 天前创建、1 小时前改 → 只在 updated（时间窗看 updatedAt，不被旧 createdAt 挡掉）', () => {
    assert.equal(matchChange(edited, 'new', since24h), false);
    assert.equal(matchChange(edited, 'updated', since24h), true);
  });

  it('不传 kind 时不过滤', () => {
    assert.equal(matchChange(fresh, undefined, since24h), true);
  });
});

describe('matchChange：时间窗与缺字段', () => {
  it('窗口外的变更不命中', () => {
    const old = { name: 'old', group: 'g', createdAt: NOW - 10 * 24 * HOUR, updatedAt: NOW - 10 * 24 * HOUR };
    assert.equal(matchChange(old, 'updated', since24h), false);
  });

  it('缺时间字段的文档不命中任何伪分类（老数据不臆造）', () => {
    const undated = { name: 'u', group: 'g' };
    assert.equal(matchChange(undated, 'new', since24h), false);
    assert.equal(matchChange(undated, 'updated', since24h), false);
  });

  it('不给 since 时按"全部时间"筛（只给 change 也合法）', () => {
    const longAgo = { name: 'x', group: 'g', createdAt: NOW - 100 * 24 * HOUR, updatedAt: NOW - 99 * 24 * HOUR };
    assert.equal(matchChange(longAgo, 'updated'), true);
  });

  it('与本页共用的 matchSince 口径不冲突：有时间且在窗内才命中', () => {
    const doc = { name: 'a', group: 'g', createdAt: NOW - HOUR, updatedAt: NOW - HOUR };
    assert.equal(matchSince(doc, since24h), true);
  });
});

describe('changeCounts 必须带时间窗（用户反馈 #2 #4 的回归防线）', () => {
  /**
   * 复演 `buildDocsPayload` 的计数分支，锁住「计数随时间档位变化」这一不变量。
   *
   * 历史缺陷：旧实现只按 kind 累加计数器、完全不看 `since`，导致
   *  · 切 1h→7d 数字不动的（用户反馈 #4）
   *  · 「新增 8」与列表 3 行对不上（用户反馈 #2）—— 8 是全部时间的新增，3 是窗口内的
   */
  const countInWindow = (
    docs: Array<{ name: string; group: string; createdAt?: number; updatedAt?: number }>,
    fromMs: number,
  ): { new: number; updated: number } => {
    let nw = 0;
    let up = 0;
    for (const d of docs) {
      const kind = changeKindOf(d);
      if (kind === undefined) continue;
      const t = kind === 'new' ? d.createdAt : d.updatedAt;
      if (typeof t === 'number' && t >= fromMs) {
        if (kind === 'new') nw += 1;
        else up += 1;
      }
    }
    return { new: nw, updated: up };
  };

  const docs = [
    // 30 分钟前创建 → 1h/6h/24h/7d 全进
    { name: 'a', group: 'g', createdAt: NOW - 30 * 60_000, updatedAt: NOW - 30 * 60_000 },
    // 3 小时前创建 → 6h/24h/7d 进
    { name: 'b', group: 'g', createdAt: NOW - 3 * HOUR, updatedAt: NOW - 3 * HOUR },
    // 3 天前创建、2 小时前改 → 6h/24h/7d 的「变更」进（1h 不进）
    { name: 'c', group: 'g', createdAt: NOW - 72 * HOUR, updatedAt: NOW - 2 * HOUR },
    // 10 天前，全不进
    { name: 'd', group: 'g', createdAt: NOW - 240 * HOUR, updatedAt: NOW - 240 * HOUR },
    // 无时间，全不进
    { name: 'e', group: 'g' },
  ];

  it('计数随窗口收窄而减少（切档位数字必须变）', () => {
    const at1h = countInWindow(docs, NOW - HOUR);
    const at6h = countInWindow(docs, NOW - 6 * HOUR);
    const at7d = countInWindow(docs, NOW - 7 * 24 * HOUR);
    assert.deepEqual(at1h, { new: 1, updated: 0 }, '1h 内只有 a');
    assert.deepEqual(at6h, { new: 2, updated: 1 }, '6h 内 a/b 新增 + c 变更');
    assert.deepEqual(at7d, { new: 2, updated: 1 }, '7d 结果同 6h（无更多落在 6h-7d 之间）');
  });

  it('计数与同窗口的列表行数完全相等（用户反馈的「8 对不上 3」）', () => {
    for (const key of ['1h', '6h', '24h', '7d'] as const) {
      const since = { key, fromMs: NOW - SINCE_WINDOWS[key] };
      const counted = countInWindow(docs, since.fromMs);
      const listNew = docs.filter((d) => matchChange(d, 'new', since)).length;
      const listUpdated = docs.filter((d) => matchChange(d, 'updated', since)).length;
      assert.equal(counted.new, listNew, `${key} 新增：计数必须等于列表行数`);
      assert.equal(counted.updated, listUpdated, `${key} 变更：计数必须等于列表行数`);
    }
  });

  it('窗口外的文档不进计数（旧实现的最大缺陷）', () => {
    const at1h = countInWindow(docs, NOW - HOUR);
    assert.equal(at1h.new + at1h.updated, 1, '10 天前那条与无时间那条都不得计入');
  });
});

describe('错误码登记（非法 since / change → 400）', () => {
  it('INVALID_SINCE / INVALID_CHANGE 已登记且落在分类号段 1000-1099', () => {
    assert.equal(GOVERNANCE_CODE_NUMBERS.INVALID_SINCE, 1012);
    assert.equal(GOVERNANCE_CODE_NUMBERS.INVALID_CHANGE, 1013);
  });

  it('两者都映射到 400（参数错，不是数据状态冲突）', () => {
    assert.equal(httpStatusFor(new GovernanceError('INVALID_SINCE', 'x')), 400);
    assert.equal(httpStatusFor(new GovernanceError('INVALID_CHANGE', 'x')), 400);
  });
});

/**
 * 全库最大时间戳（2026-12-07）：侧栏「分类」红点与 tab 未读点的判据。
 *
 * 复演 `summarizeDocsTime` 的归属判定。与上面 `countInWindow` 的关键差别是
 * **不受时间窗约束** —— 红点要回答"库里有没有新东西"，不该随用户选的 1h/7d 变化。
 */
describe('全库最大值：不属于任何窗口，归属必须互斥', () => {
  const maxByKind = (
    docs: Array<{ name: string; group: string; createdAt?: number; updatedAt?: number }>,
  ): { createdAt: number; updatedAt: number } => {
    let maxCreated = 0;
    let maxUpdated = 0;
    for (const d of docs) {
      const kind = changeKindOf(d);
      if (kind === 'new') {
        if (typeof d.createdAt === 'number' && d.createdAt > maxCreated) maxCreated = d.createdAt;
      } else if (kind === 'updated') {
        if (typeof d.updatedAt === 'number' && d.updatedAt > maxUpdated) maxUpdated = d.updatedAt;
      }
    }
    return { createdAt: maxCreated, updatedAt: maxUpdated };
  };

  it('刚建未再改的文档只顶「新增」，不会同时顶「变更」', () => {
    // 若两个 max 各扫各的字段，这里 createdAt == updatedAt 会让两侧都亮 —— 但它只属于新增
    const only = [{ name: 'a', group: 'g', createdAt: NOW, updatedAt: NOW }];
    assert.deepEqual(maxByKind(only), { createdAt: NOW, updatedAt: 0 });
  });

  it('创建后改过的文档只顶「变更」', () => {
    const edited = [{ name: 'a', group: 'g', createdAt: NOW - 3 * 24 * HOUR, updatedAt: NOW }];
    assert.deepEqual(maxByKind(edited), { createdAt: 0, updatedAt: NOW });
  });

  it('取各自的最大值，而非最后一条', () => {
    const mixed = [
      { name: 'a', group: 'g', createdAt: NOW - 10 * HOUR, updatedAt: NOW - 10 * HOUR }, // new
      { name: 'b', group: 'g', createdAt: NOW - 2 * HOUR, updatedAt: NOW - 2 * HOUR },   // new（更新）
      { name: 'c', group: 'g', createdAt: NOW - 50 * HOUR, updatedAt: NOW - 5 * HOUR },  // updated
      { name: 'd', group: 'g', createdAt: NOW - 80 * HOUR, updatedAt: NOW - 1 * HOUR },  // updated（更新）
    ];
    assert.deepEqual(maxByKind(mixed), { createdAt: NOW - 2 * HOUR, updatedAt: NOW - 1 * HOUR });
  });

  it('无时间记录的老文档不进任何一侧（不臆造时间）', () => {
    assert.deepEqual(maxByKind([{ name: 'a', group: 'g' }]), { createdAt: 0, updatedAt: 0 });
  });

  it('与窗口无关：10 天前新增的文档仍顶「新增」最大值（窗口内计数为 0）', () => {
    const old = [{ name: 'a', group: 'g', createdAt: NOW - 240 * HOUR, updatedAt: NOW - 240 * HOUR }];
    // 窗口内计数：10 天前不在 1h 窗口里
    assert.equal(matchChange(old[0], 'new', { key: '1h', fromMs: NOW - HOUR }), false,
      '1h 窗口内确实是 0 篇');
    assert.deepEqual(maxByKind(old), { createdAt: NOW - 240 * HOUR, updatedAt: 0 },
      '但全库最大值仍是它 —— 红点必须据此判断，不能用窗口计数');
  });
});