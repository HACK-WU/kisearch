/**
 * relation-heat.test.ts —— group / relation 冷热分档公共模块单测
 *
 * 锁住：
 *  1) 0 分项归 unused（不参与热/常温/冷分区、不占席位）；
 *  2) 分区守恒：hot + warm + cold + unused == 输入总数（组与关系）；
 *  3) 新兴热判定（group 占比、relation 近窗）；
 *  4) computeDocListHeats 文档级/分组级口径一致、0 分不标热。
 *
 * 运行：env -u NODE_OPTIONS -u BASH_ENV npx jiti test/relation-heat.test.ts
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  computeDocListHeats,
  getGroupAggregateScores,
  heatLevelOf,
  partitionGroups,
  partitionRelations,
} from '../src/lib/relation-heat.js';
import { DEFAULT_PARTITION_CONFIG } from '../src/lib/constants.js';
import type { Relation } from '../src/lib/scoring.js';

const NOW = 1_800_000_000_000;
const H = 3600_000;

const rel = (id: string, useCount: number, hoursAgo: number | null): Relation => ({
  id,
  text: id,
  score: 0,
  useCount,
  lastUsedTime: hoursAgo === null ? null : NOW - hoursAgo * H,
  isImported: false,
});

describe('relation-heat：0 分归无调用', () => {
  it('全 0 分组：全部落 unused，不得有任何热/常温/冷', () => {
    const paths = ['a', 'b', 'c'];
    const data = {
      a: { hot_relations: [rel('a1', 0, null)] },
      b: { hot_relations: [rel('b1', 0, null)] },
      c: { hot_relations: [] },
    };
    const scores = getGroupAggregateScores(data, NOW, 24);
    const p = partitionGroups(paths, scores, data, NOW, DEFAULT_PARTITION_CONFIG);
    assert.equal(p.hot.length, 0);
    assert.equal(p.warm.length, 0);
    assert.equal(p.cold.length, 0);
    assert.deepEqual([...p.unused].sort(), ['a', 'b', 'c']);
    assert.equal(heatLevelOf('a', p), 'unused');
  });

  it('混合：只有非 0 分组参与分档，0 分组不进热区', () => {
    const paths = ['hot', 'zero'];
    const data = {
      hot: { hot_relations: [rel('h1', 5, 1)] },
      zero: { hot_relations: [] },
    };
    const p = partitionGroups(paths, getGroupAggregateScores(data, NOW, 24), data, NOW, DEFAULT_PARTITION_CONFIG);
    assert.ok(p.hotSet.has('hot'));
    assert.ok(!p.hotSet.has('zero'), '0 分组不得标热');
    assert.ok(p.unusedSet.has('zero'));
    assert.equal(p.hot.length + p.warm.length + p.cold.length + p.unused.length, paths.length);
  });

  it('relation 分区：0 分关系归 unused，守恒', () => {
    const rels = [rel('r1', 5, 1), rel('r2', 0, null), rel('r3', 0, null)];
    const p = partitionRelations(rels, NOW, DEFAULT_PARTITION_CONFIG);
    assert.equal(p.hot.length + p.warm.length + p.cold.length + p.unused.length, rels.length);
    assert.ok(p.unusedSet.has('r2') && p.unusedSet.has('r3'));
    assert.equal(heatLevelOf('r2', p), 'unused');
  });

  it('新兴热优先级高于热；新兴席位在 hot 数组里', () => {
    const rels = [rel('fresh', 1, 1), rel('old', 10, 100)];
    const p = partitionRelations(rels, NOW, DEFAULT_PARTITION_CONFIG);
    assert.equal(heatLevelOf('fresh', p), 'emerging');
    assert.ok(p.hotSet.has('fresh'));
  });
});

describe('relation-heat：computeDocListHeats', () => {
  it('文档与分组各自分档；0 使用文档为 unused', () => {
    const docs = [
      { group: 'G1', name: '热档' },
      { group: 'G1', name: '冷档' },
      { group: 'G2', name: '未用' },
    ];
    const usage = {
      'G1\u0000热档': { useCount: 10, lastUsedTime: NOW - 1 * H },
      'G1\u0000冷档': { useCount: 1, lastUsedTime: NOW - 100 * H },
    };
    const { groupHeat, docHeat } = computeDocListHeats(
      docs,
      (key) => usage[key as keyof typeof usage],
      NOW,
      DEFAULT_PARTITION_CONFIG,
    );
    assert.equal(docHeat.get('G1\u0000热档'), 'emerging');
    assert.equal(docHeat.get('G2\u0000未用'), 'unused');
    assert.equal(groupHeat.get('G2'), 'unused');
    assert.ok(groupHeat.get('G1') !== 'unused', '有使用的分组应分到有效档位');
  });
});

describe('relation-heat：maxColdCount 截断不误判无调用', () => {
  it('配置 maxColdCount 时冷区被截断的已使用条目仍归 cold，不得落入 unused', () => {
    const rels = [
      rel('hot', 10, 1),
      ...Array.from({ length: 10 }, (_, i) => rel(`cold-${i}`, 1, 200 + i)),
    ];
    const p = partitionRelations(rels, NOW, { ...DEFAULT_PARTITION_CONFIG, maxColdCount: 2 });
    const all = p.hotSet.size + p.warmSet.size + p.coldSet.size + p.unusedSet.size;
    assert.equal(all, rels.length, '分档层不因 maxColdCount 丢条目');
    for (const r of rels) {
      assert.notEqual(heatLevelOf(r.id, p), 'unused', `${r.id} 有使用记录，不得被标无调用`);
    }
  });
});
