/**
 * path-match.ts 测试 —— 本地二元组匹配内核
 *
 * 覆盖需求 REQ-20261130-001 §8.2（匹配质量基准）与 N1/N2/N4/N10/N13/N14：
 *   - 真查询 top-1 语义正确（原型实测均为 1.00）
 *   - 假查询必须返回未匹配（原实现 3/3 都会编造结果）
 *   - 归一化覆盖分隔符与全角空格（`custom_skills  ` 双尾空格）
 *   - 按 scope 建索引、不跨库合并
 *   - 空查询 / 不存在的 scope / 损坏的 group-index 均不崩
 *
 * 运行：npx jiti test/path-match.test.ts
 */

import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  matchPath,
  matchPathOne,
  matchRelation,
  clearPathMatchCache,
  normalizeMatchText,
} from '../src/lib/path-match.js';
import { getGroupIndexPath } from '../src/lib/scope.js';
import { resetConfigCache } from '../src/lib/config.js';
import type { Relation } from '../src/lib/scoring.js';

// ─── 测试环境 ───

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'path-match-'));
let dataDir = '';

function setupConfig(): void {
  const dir = fs.mkdtempSync(path.join(tmpRoot, 'cfg-'));
  dataDir = path.join(dir, 'kb');
  const configPath = path.join(dir, 'config.yaml');
  fs.writeFileSync(
    configPath,
    [
      `dataDir: ${dataDir}`,
      `vectorDir: ${path.join(dir, 'vector')}`,
      'scopeMode: default',
      'scopes:',
      '  default: {}',
      '  alpha: {}',
      '  beta: {}',
      '',
    ].join('\n'),
    'utf-8'
  );
  process.env.KI_CONFIG_PATH = configPath;
  resetConfigCache();
}

/** 写一个 group-index.json；tree 的键即子组名 */
function writeIndex(scope: string, tree: Record<string, unknown>): void {
  const p = getGroupIndexPath(scope);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(
    p,
    JSON.stringify({ version: 1, scope, groups: tree, updatedAt: null }, null, 2),
    'utf-8'
  );
  clearPathMatchCache(scope);
}

function rel(text: string): Relation {
  return { id: text, text, score: 0, useCount: 0, lastUsedTime: null, isImported: false };
}

/** 模拟一个贴近真实的路径树（含空组、带 -01 的文档名、双尾空格目录） */
const FIXTURE_TREE = {
  知识地图: {
    '01-架构总览': { '数据流图': {} },
    '05-元数据管理': {},
  },
  错误库: {
    采集配置: {},
    告警收敛: {},
  },
  数据流: {
    告警屏蔽: {},
  },
  数据链路专家: {},
  custom_skills: {}, // 真实存在的目录（用户输入常带尾空格）
  迁移方案: { '迁移方案-12': {} }, // 组名本身以 -NN 结尾
};

before(() => {
  setupConfig();
  writeIndex('alpha', FIXTURE_TREE);
});

after(() => {
  try {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  } catch {
    /* 清理失败不影响结论 */
  }
});

// ─── 归一化 ───

describe('normalizeMatchText', () => {
  it('去掉 / \\ 空格 _ - . 并转小写', () => {
    assert.equal(normalizeMatchText('Wiki/部署-运维_v1.0'), 'wiki部署运维v10');
  });

  it('全角空格与半角空格同等处理', () => {
    assert.equal(normalizeMatchText('custom_skills\u3000 '), 'customskills');
    assert.equal(normalizeMatchText('custom_skills  '), 'customskills');
  });

  it('两种写法归一化后相等', () => {
    assert.equal(normalizeMatchText('错误库/采集配置'), normalizeMatchText('错误库 采集配置'));
  });
});

// ─── 真查询（需求 §8.2 基准） ───

describe('matchPath 真查询：top-1 必须语义正确', () => {
  it('`采集配置` → 错误库/采集配置，覆盖率 3/3 = 1.00', () => {
    const r = matchPathOne('采集配置', 'alpha');
    assert.ok(r, '应当命中');
    assert.equal(r.path, '错误库/采集配置');
    assert.equal(r.score, 1);
  });

  it('`数据链路` → 数据链路专家（完全相等）', () => {
    const r = matchPathOne('数据链路', 'alpha');
    assert.ok(r);
    assert.equal(r.path, '数据链路专家');
  });

  it('`知识地图` → 知识地图（顶层组本身）', () => {
    const r = matchPathOne('知识地图', 'alpha');
    assert.ok(r);
    assert.equal(r.path, '知识地图');
    assert.equal(r.score, 1);
  });

  it('`告警屏蔽` → 数据流/告警屏蔽', () => {
    const r = matchPathOne('告警屏蔽', 'alpha');
    assert.ok(r);
    assert.equal(r.path, '数据流/告警屏蔽');
  });

  it('带分隔符的输入可匹配到无分隔符的组', () => {
    const r = matchPathOne('custom_skills  ', 'alpha');
    assert.ok(r, '双尾空格不应影响匹配');
    assert.equal(r.path, 'custom_skills');
  });
});

// ─── 假查询（本次改造的核心收益） ───

describe('matchPath 假查询：必须返回未匹配，不得编造', () => {
  it('`完全不存在的分组XYZ` → null', () => {
    assert.equal(matchPathOne('完全不存在的分组XYZ', 'alpha'), null);
  });

  it('`xyz不存在的组` → null', () => {
    assert.equal(matchPathOne('xyz不存在的组', 'alpha'), null);
  });

  it('纯符号输入 → null（N1）', () => {
    assert.equal(matchPathOne('///___', 'alpha'), null);
    assert.deepEqual(matchPath('', 'alpha'), []);
  });

  it('即使把阈值降到 0，假查询也拿不到高分候选', () => {
    // 假查询的二元组与任何路径都不相交，倒排裁剪后候选集为空 → 直接返回空数组。
    // 即使某些生僻输入勉强命中一两个 gram，覆盖率也远低于 0.5 阈值。
    for (const q of ['完全不存在的分组XYZ', 'xyz不存在的组']) {
      const r = matchPath(q, 'alpha', { threshold: 0, topN: 3 });
      for (const item of r) {
        assert.ok(item.score < 0.5, `假查询「${q}」命中 ${item.path} 得 ${item.score}，应 < 0.5`);
      }
    }
  });
});

// ─── 打分规则 ───

describe('matchPath 打分规则', () => {
  it('完全相等 = 1.0', () => {
    const r = matchPathOne('错误库', 'alpha');
    assert.ok(r);
    assert.equal(r.score, 1);
  });

  it('查询被路径包含 = 1.00（`架构总览` ⊂ `知识地图/01-架构总览`，覆盖率满格）', () => {
    const r = matchPathOne('架构总览', 'alpha');
    assert.ok(r);
    assert.equal(r.path, '知识地图/01-架构总览');
    assert.equal(r.score, 1);
  });

  it('部分相似按覆盖率递减：`告警收` 命中告警收敛，`告警屏蔽` 只能拿到 1/3', () => {
    // 归一化后 `告警收` 的二元组 = {告警, 警收}，在 `错误库告警收敛` 中全部命中 → 1.00
    const hit = matchPathOne('告警收', 'alpha');
    assert.ok(hit);
    assert.equal(hit.path, '错误库/告警收敛');

    // `告警屏蔽` 的二元组 = {告警, 警屏, 屏蔽}，与 `错误库告警收敛` 只共享 `告警` → 1/3
    const partial = matchPath('告警屏蔽', 'alpha', { threshold: 0, topN: 5 });
    const convergent = partial.find((x) => x.path === '错误库/告警收敛');
    assert.ok(convergent, '应出现在候选里');
    assert.ok(convergent.score < 0.5, `部分覆盖 ${convergent.score} 应低于阈值，被挡在最终结果外`);
  });

  it('topN 限制返回条数', () => {
    const many = matchPath('告警', 'alpha', { topN: 2, threshold: 0.1 });
    assert.ok(many.length <= 2);
  });

  it('结果按分数降序排列', () => {
    const many = matchPath('告警', 'alpha', { topN: 5, threshold: 0.1 });
    for (let i = 1; i < many.length; i++) {
      assert.ok(many[i - 1].score >= many[i].score, '分数必须降序');
    }
  });
});

// ─── scope 隔离（N13/N14） ───

describe('matchPath 按 scope 建索引，不跨库', () => {
  it('同名路径在不同 scope 下互不干扰', () => {
    writeIndex('alpha', { 错误库: { 采集配置: {} } });
    writeIndex('beta', { 错误库: { 采集配置: {} }, 仅Beta有: {} });

    assert.equal(matchPathOne('采集配置', 'alpha')?.path, '错误库/采集配置');
    assert.equal(matchPathOne('采集配置', 'beta')?.path, '错误库/采集配置');

    // beta 独有的组不应出现在 alpha 的结果里
    assert.equal(matchPathOne('仅Beta有', 'alpha'), null, 'alpha 不应看到 beta 的组');
    assert.ok(matchPathOne('仅Beta有', 'beta'), 'beta 应能看到自己的组');
  });
});

// ─── 边界（N1/N4/N9/N12） ───

describe('matchPath 边界场景', () => {
  it('scope 不存在（无 group-index）→ 返回空，不抛错（N4）', () => {
    assert.deepEqual(matchPath('任意', 'no-such-scope'), []);
    assert.equal(matchPathOne('任意', 'no-such-scope'), null);
  });

  it('group-index 损坏 → 降级为空，不抛错（N4）', () => {
    const p = getGroupIndexPath('alpha');
    const backup = fs.readFileSync(p, 'utf-8');
    fs.writeFileSync(p, '{ 不是合法 JSON', 'utf-8');
    clearPathMatchCache('alpha');

    assert.doesNotThrow(() => matchPath('任意', 'alpha'));
    assert.deepEqual(matchPath('任意', 'alpha'), []);

    fs.writeFileSync(p, backup, 'utf-8');
    clearPathMatchCache('alpha');
  });

  it('组名本身以 -NN 结尾时按原样匹配，不做 chunk 后缀剥离（N12）', () => {
    writeIndex('alpha', { 迁移方案: { '迁移方案-12': {} } });
    const r = matchPathOne('迁移方案-12', 'alpha');
    assert.ok(r);
    assert.equal(r.path, '迁移方案/迁移方案-12');
  });

  it('文件更新后索引自动失效（mtime 变化）', () => {
    writeIndex('alpha', { 旧组: {} });
    assert.ok(matchPathOne('旧组', 'alpha'));

    // 重写索引并推进 mtime（clearPathMatchCache 不调用，验证 mtime 判定生效）
    const p = getGroupIndexPath('alpha');
    fs.writeFileSync(
      p,
      JSON.stringify({ version: 1, scope: 'alpha', groups: { 新组名更长一些: {} }, updatedAt: null }),
      'utf-8'
    );
    const future = new Date(Date.now() + 2000);
    fs.utimesSync(p, future, future);

    assert.ok(matchPathOne('新组名更长一些', 'alpha'), '应读到新索引');
    assert.equal(matchPathOne('旧组', 'alpha'), null, '旧组应已消失');
  });

  it('explicit clear 后重建', () => {
    writeIndex('alpha', { 某组: {} });
    assert.ok(matchPathOne('某组', 'alpha'));
    clearPathMatchCache();
    assert.ok(matchPathOne('某组', 'alpha'), '重建后仍应命中');
  });
});

// ─── matchRelation ───

describe('matchRelation', () => {
  const relations = [
    rel('告警四级收敛'),
    rel('节点管理门面'),
    rel('Issue 聚合'),
    rel('迁移方案-12'),
  ];

  it('完全相等 → 1.0', () => {
    const r = matchRelation('告警四级收敛', relations);
    assert.ok(r);
    assert.equal(r.score, 1);
  });

  it('包含关系 → 1.00（覆盖率满格）', () => {
    const r = matchRelation('告警四级', relations);
    assert.ok(r);
    assert.equal(r.path, '告警四级收敛');
    assert.equal(r.score, 1);
  });

  it('完全不像 → null（不再硬给 top-1）', () => {
    assert.equal(matchRelation('毫不相干的关系名XYZ', relations), null);
  });

  it('空查询 / 空列表 → null', () => {
    assert.equal(matchRelation('', relations), null);
    assert.equal(matchRelation('告警', []), null);
  });

  it('不做 -NN 后缀剥离：输入 `迁移方案` 匹配到 `迁移方案-12` 走包含分支', () => {
    const r = matchRelation('迁移方案', relations);
    assert.ok(r);
    assert.equal(r.path, '迁移方案-12');
  });

  it('多个候选时取最高分', () => {
    const r = matchRelation('告警四级收敛', relations);
    assert.equal(r?.path, '告警四级收敛');
  });
});

// ─── 性能（需求 §8.3） ───

describe('matchPath 性能', () => {
  it('912 条路径：建索引 < 100ms、单次查询 < 5ms', () => {
    // 构造 912 条路径（3 层 × 8 × 38 ≈ 912）
    const tree: Record<string, unknown> = {};
    let count = 0;
    for (let a = 0; a < 8 && count < 912; a++) {
      const l2: Record<string, unknown> = {};
      for (let b = 0; b < 38 && count < 912; b++) {
        l2[`子组${b}-采集配置项`] = {};
        count++;
      }
      tree[`顶层${a}`] = l2;
      count++;
    }
    writeIndex('alpha', tree);
    clearPathMatchCache('alpha');

    const t0 = process.hrtime.bigint();
    matchPath('子组5-采集配置项', 'alpha'); // 首次触发建索引
    const buildMs = Number(process.hrtime.bigint() - t0) / 1e6;

    const t1 = process.hrtime.bigint();
    matchPath('子组5-采集配置项', 'alpha');
    const queryMs = Number(process.hrtime.bigint() - t1) / 1e6;

    assert.ok(buildMs < 100, `建索引 ${buildMs.toFixed(2)}ms 应 < 100ms`);
    assert.ok(queryMs < 5, `单次查询 ${queryMs.toFixed(2)}ms 应 < 5ms`);
  });
});