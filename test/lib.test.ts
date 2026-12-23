/**
 * lib 模块单元测试
 * 
 * 覆盖：WAL 读写一致性、tmp 清理、scope 校验、评分公式、recordUse 防刷、
 *       partitionByScore 冷热分区（守恒不变量 / 上限截断回流 / 新兴席位 / 纯函数）
 */

import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import path from 'path';
import os from 'os';

import { walWrite, cleanupTmpFiles } from '../src/lib/wal.js';
import { validateScope, getKbDir, getGroupIndexPath } from '../src/lib/scope.js';
import { loadConfig, resetConfigCache } from '../src/lib/config.js';
import {
  calculateScore,
  normalizePartitionConfig,
  recordUse,
  partitionByScore,
  type Relation,
} from '../src/lib/scoring.js';
import { DEFAULT_EMERGING_MIN_RATIO, DEFAULT_PARTITION_CONFIG } from '../src/lib/constants.js';

// ─── 临时目录 ───

let tmpDir: string;

before(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ki-test-'));

  // 隔离配置：创建测试专用 config.json，确保不依赖全局配置
  const testConfigDir = path.join(tmpDir, '.ki');
  fs.mkdirSync(testConfigDir, { recursive: true });
  const testConfig = { dataDir: path.join(tmpDir, 'kb'), backupDir: path.join(tmpDir, 'backup'), scopes: {} };
  fs.writeFileSync(path.join(testConfigDir, 'config.json'), JSON.stringify(testConfig));
  resetConfigCache();
  loadConfig(path.join(testConfigDir, 'config.json'));
});

after(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

// ─── WAL 测试 ───

describe('WAL 写入', () => {
  it('写入后读取数据一致', () => {
    const filePath = path.join(tmpDir, 'test.json');
    const data = { version: 1, name: 'test', items: [1, 2, 3] };
    walWrite(filePath, data);

    const read = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
    assert.deepStrictEqual(read, data);
  });

  it('写入后无 .tmp 残留', () => {
    const filePath = path.join(tmpDir, 'test2.json');
    walWrite(filePath, { ok: true });

    const files = fs.readdirSync(tmpDir);
    assert.ok(!files.some((f) => f.endsWith('.tmp')));
  });

  it('覆盖写入保留数据完整性', () => {
    const filePath = path.join(tmpDir, 'test3.json');
    walWrite(filePath, { v: 1 });
    walWrite(filePath, { v: 2 });

    const read = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
    assert.strictEqual(read.v, 2);
  });
});

describe('WAL 残留清理', () => {
  it('清理目录中的 .tmp 文件', () => {
    const cleanDir = path.join(tmpDir, 'clean-test');
    fs.mkdirSync(cleanDir, { recursive: true });
    fs.writeFileSync(path.join(cleanDir, 'a.tmp'), 'x');
    fs.writeFileSync(path.join(cleanDir, 'b.tmp'), 'y');
    fs.writeFileSync(path.join(cleanDir, 'c.json'), 'z');

    const count = cleanupTmpFiles(cleanDir);
    assert.strictEqual(count, 2);

    const remaining = fs.readdirSync(cleanDir);
    assert.deepStrictEqual(remaining, ['c.json']);
  });

  it('空目录返回 0', () => {
    const emptyDir = path.join(tmpDir, 'empty-test');
    fs.mkdirSync(emptyDir, { recursive: true });
    assert.strictEqual(cleanupTmpFiles(emptyDir), 0);
  });
});

// ─── Scope 校验测试 ───

describe('Scope 校验', () => {
  it('合法 scope 通过', () => {
    assert.doesNotThrow(() => validateScope('project-a'));
    assert.doesNotThrow(() => validateScope('my_project'));
    assert.doesNotThrow(() => validateScope('test123'));
  });

  it('非法 scope 拒绝', () => {
    assert.throws(() => validateScope(''), /不能为空/);
    assert.throws(() => validateScope('../etc'), /不合法/);
    assert.throws(() => validateScope('a/b'), /不合法/);
    assert.throws(() => validateScope('a b'), /不合法/);
    assert.throws(() => validateScope('a..b'), /不合法/);
  });

  it('路径构造函数使用合法 scope', () => {
    const kbDir = getKbDir('project-a');
    assert.ok(kbDir.endsWith('/project-a'), `kbDir should end with /project-a, got: ${kbDir}`);

    const indexPath = getGroupIndexPath('project-a');
    assert.ok(indexPath.endsWith('/project-a/group-index.json'));
  });
});

// ─── 评分公式测试 ───

describe('评分公式 calculateScore', () => {
  const now = Date.now();

  it('useCount=0 返回 0', () => {
    assert.strictEqual(calculateScore(0, null, now), 0);
  });

  it('高频使用（刚用过）≈ useCount', () => {
    const score = calculateScore(10, now - 6000, now); // 0.1 小时前
    assert.ok(score > 9.5);
  });

  it('中频使用（1天前）≈ 2.5', () => {
    const score = calculateScore(5, now - 24 * 3600000, now);
    assert.ok(Math.abs(score - 2.5) < 0.1);
  });

  it('新内容首次使用 = 1.0', () => {
    const score = calculateScore(1, now, now);
    assert.strictEqual(score, 1);
  });

  it('长时间未用自然衰减', () => {
    const score = calculateScore(3, now - 7 * 24 * 3600000, now); // 7天前
    assert.ok(score < 0.5);
  });

  it('lastUsedTime=null 视为刚使用', () => {
    const score = calculateScore(5, null, now);
    assert.strictEqual(score, 5);
  });

  it('halfLifeHours 参数生效', () => {
    const score1 = calculateScore(5, now - 24 * 3600000, now, 24);
    const score2 = calculateScore(5, now - 24 * 3600000, now, 48);
    assert.ok(score2 > score1); // 半衰期更长，衰减更慢
  });

  it('评分特性表验证', () => {
    // 低频使用（2天前）
    const score = calculateScore(2, now - 48 * 3600000, now);
    assert.ok(Math.abs(score - 0.67) < 0.1);
  });

  it('缓存损坏（useCount 缺失 / NaN / 负数）按无使用记录计 0，不外溢 NaN', () => {
    for (const bad of [undefined, NaN, -3]) {
      const score = calculateScore(bad as unknown as number, null, now);
      assert.strictEqual(score, 0, `useCount=${String(bad)} 应为 0，实际 ${score}`);
      assert.ok(Number.isFinite(score));
    }
  });

  it('lastUsedTime / halfLifeHours 为非法值时不产生 NaN', () => {
    const score = calculateScore(5, NaN as unknown as number, now);
    assert.strictEqual(score, 5); // 视为 null → 不衰减
    const score2 = calculateScore(5, now - 24 * 3600000, now, 0);
    assert.strictEqual(score2, 2.5); // halfLife 非法 → 回退 24h
    assert.ok(Number.isFinite(score2));
  });

  it('时钟回拨（lastUsedTime 在未来）clamp 为「刚刚用过」，不产生 Infinity / 负分', () => {
    // 改造前无 clamp：分母 1 + hours/halfLife 在 hours 为负时 < 1 乃至 ≤ 0，
    // 实测 useCount=10/halfLife=24h：now+23.9h ⇒ 2400、now+24h ⇒ Infinity、now+25h ⇒ −240。
    // Infinity 会在 partitionByScore 降序排序中占住热区首位，负分则让条目垫底。
    const H = 3_600_000;
    for (const ahead of [1, 12, 23.9, 24, 25, 48, 72, 500]) {
      const score = calculateScore(10, now + ahead * H, now, 24);
      assert.ok(Number.isFinite(score), `now+${ahead}h 不得产生 Infinity/NaN，实际 ${score}`);
      assert.ok(score > 0, `now+${ahead}h 不得为负分，实际 ${score}`);
      assert.strictEqual(score, 10, `now+${ahead}h 应 clamp 为「刚刚用过」= useCount`);
    }
    // 与「就是现在」完全等价
    assert.strictEqual(calculateScore(10, now + 500 * H, now, 24), calculateScore(10, now, now, 24));
  });
});

// ─── recordUse 测试 ───

describe('recordUse 防刷分', () => {
  const now = Date.now();

  const baseRelation: Relation = {
    id: 'rel_001',
    text: '测试',
    score: 0,
    useCount: 0,
    lastUsedTime: null,
    isImported: false,
  };

  it('首次使用 useCount=1', () => {
    const result = recordUse(baseRelation, now);
    assert.strictEqual(result.useCount, 1);
    assert.strictEqual(result.lastUsedTime, now);
  });

  it('5分钟内重复使用不计数', () => {
    const used = { ...baseRelation, useCount: 3, lastUsedTime: now };
    const result = recordUse(used, now + 2 * 60 * 1000); // 2分钟后
    assert.strictEqual(result.useCount, 3); // 不变
  });

  it('5分钟后使用计数+1', () => {
    const used = { ...baseRelation, useCount: 3, lastUsedTime: now };
    const result = recordUse(used, now + 6 * 60 * 1000); // 6分钟后
    assert.strictEqual(result.useCount, 4);
  });

  it('不超过 maxUseCount=10', () => {
    const maxed = { ...baseRelation, useCount: 10, lastUsedTime: now - 3600000 };
    const result = recordUse(maxed, now);
    assert.strictEqual(result.useCount, 10);
  });

  it('不修改原始对象', () => {
    const original = { ...baseRelation, useCount: 2, lastUsedTime: now - 3600000 };
    const result = recordUse(original, now);
    assert.strictEqual(original.useCount, 2); // 原始不变
    assert.strictEqual(result.useCount, 3);
  });
});

// ─── partitionByScore 冷热分区测试 ───

describe('partitionByScore 冷热分区', () => {
  const now = Date.now();
  const H = 3600 * 1000;

  function makeRelation(id: string, useCount: number, hoursAgo: number | null, isImported = false): Relation {
    return {
      id,
      text: id,
      score: 0,
      useCount,
      lastUsedTime: hoursAgo === null ? null : now - hoursAgo * H,
      isImported,
    };
  }

  /** 复刻 query-group.partitionRelations 的调用方式：重算 score + 按 recentHours 识别新兴 */
  function partition(relations: Relation[], config = DEFAULT_PARTITION_CONFIG) {
    const items = relations.map((r) => ({
      ...r,
      score: calculateScore(r.useCount, r.lastUsedTime, now, config.halfLifeHours),
    }));
    const threshold = config.recentHours * H;
    const emergingIds = new Set(
      // clamp 与 src/query-group.ts 的 partitionRelations 保持一致（未来时间戳按「刚刚用过」算）
      items.filter((r) => r.lastUsedTime && Math.max(0, now - r.lastUsedTime) < threshold).map((r) => r.id)
    );
    return partitionByScore(items, {
      getId: (r) => r.id,
      getScore: (r) => r.score,
      isEmerging: (r) => emergingIds.has(r.id),
      getEmergingSortScore: (r) => r.lastUsedTime ?? 0,
    }, config);
  }

  const idSet = (arr: Relation[]) => new Set(arr.map((r) => r.id));

  it('基本分区功能', () => {
    const items = [
      makeRelation('r1', 10, 0.1),  // 高分
      makeRelation('r2', 5, 1),     // 中分
      makeRelation('r3', 2, 48),    // 低分
      makeRelation('r4', 1, 168),   // 很低
    ];

    const result = partition(items);
    assert.ok(result.hot.length >= 1);
    assert.strictEqual(result.hot.length + result.warm.length + result.cold.length, 4);
  });

  it('分区守恒：跨越热区上限阈值时条目不会凭空消失（回归 2026-09-04 P0）', () => {
    // N=34 是默认配置（maxHotCount=10, hotPercent=0.3）下首个触发截断的规模；
    // 修复前 N=34 丢 1 条、N=120 丢 36 条（被截断项既不在 hot 也不在 warm/cold）
    for (const n of [1, 10, 33, 34, 40, 100, 120]) {
      const items = Array.from({ length: n }, (_, i) => makeRelation(`r${i}`, 1 + (i % 9), 100 + i));
      const result = partition(items);
      const total = result.hot.length + result.warm.length + result.cold.length;
      const seen = new Set([...idSet(result.hot), ...idSet(result.warm), ...idSet(result.cold)]);
      assert.strictEqual(total, n, `N=${n} 三区之和应等于输入总数`);
      assert.strictEqual(seen.size, n, `N=${n} 不应有条目在所有分区都查不到`);
    }
  });

  it('热区上限截断生效，溢出项回流常温/冷区', () => {
    const items = Array.from({ length: 20 }, (_, i) => makeRelation(`r${i}`, 10 - i * 0.5, 100 + i));

    const result = partition(items, { ...DEFAULT_PARTITION_CONFIG, maxHotCount: 3 });
    assert.ok(result.hot.length <= 3);
    assert.strictEqual(result.hot.length + result.warm.length + result.cold.length, 20);

    const hotIds = idSet(result.hot);
    const rest = new Set([...idSet(result.warm), ...idSet(result.cold)]);
    for (const r of items) {
      if (!hotIds.has(r.id)) assert.ok(rest.has(r.id), `${r.id} 被挤出热区后应在常温或冷区`);
    }
  });

  it('回流不改变热区语义：hot 仍是全局评分最高的那批', () => {
    const items = Array.from({ length: 40 }, (_, i) => makeRelation(`r${i}`, 1 + (i % 9), 100 + i));
    const result = partition(items);

    const top10 = items
      .map((r) => ({ id: r.id, score: calculateScore(r.useCount, r.lastUsedTime, now, 24) }))
      .sort((a, b) => b.score - a.score)
      .slice(0, 10)
      .map((r) => r.id)
      .sort();
    assert.deepStrictEqual(result.hot.map((r) => r.id).sort(), top10);
  });

  it('maxHotCount=0 表示历史热区不展示（而非退化为不限制）', () => {
    const items = Array.from({ length: 10 }, (_, i) => makeRelation(`z${i}`, 5, 100 + i));
    const result = partition(items, { ...DEFAULT_PARTITION_CONFIG, maxHotCount: 0 });
    assert.strictEqual(result.hot.length, 0);
    assert.strictEqual(result.warm.length + result.cold.length, 10);
  });

  it('maxWarmCount 截断的溢出项回流冷区', () => {
    const items = Array.from({ length: 120 }, (_, i) => makeRelation(`w${i}`, 1 + (i % 9), 100 + i));
    const result = partition(items, { ...DEFAULT_PARTITION_CONFIG, maxWarmCount: 5 });
    assert.ok(result.warm.length <= 5);
    assert.strictEqual(result.hot.length + result.warm.length + result.cold.length, 120);
  });

  it('全新兴场景（recentHours 内全部使用过）仍守恒', () => {
    // 席位预算独立后：新兴席位 10（reservedEmerging）+ 历史热区席位 10（maxHotCount）
    // = hot 20，两类互不挤占。改造前二者共用 10 席池，新兴占满后历史热门 0 席。
    const items = Array.from({ length: 40 }, (_, i) => makeRelation(`e${i}`, 5, i * 0.5));
    const result = partition(items);
    assert.strictEqual(result.hot.length + result.warm.length + result.cold.length, 40);
    assert.strictEqual(result.emergingSet.size, 40, 'emergingSet 仍是全体新兴候选');
    assert.strictEqual(result.emerging.length, DEFAULT_PARTITION_CONFIG.reservedEmerging,
      '实际占新兴席位数 = reservedEmerging');
    assert.strictEqual(result.hot.length, 20, 'hot = 新兴席位 10 + 历史热区席位 10');
  });

  it('maxColdCount 是守恒不变量的唯一例外：仅截断评分最低的冷区末端', () => {
    const items = Array.from({ length: 120 }, (_, i) => makeRelation(`c${i}`, 1 + (i % 9), 100 + i));
    const result = partition(items, { ...DEFAULT_PARTITION_CONFIG, maxColdCount: 5 });

    assert.strictEqual(result.cold.length, 5);
    assert.strictEqual(result.hot.length, 10);  // 热区上限不受冷区配置影响
    assert.strictEqual(result.warm.length, 50); // 常温上限（已含热区溢出回流）

    const kept = new Set([...result.hot, ...result.warm, ...result.cold].map((r) => r.id));
    const discarded = items.filter((r) => !kept.has(r.id));
    assert.strictEqual(discarded.length, 55, '超出冷区上限的末端条目按配置丢弃');

    // 丢弃的必须是评分最低的那批（不能误删热知识）
    const scoreOf = (r: Relation) => calculateScore(r.useCount, r.lastUsedTime, now, 24);
    const keptColdMin = Math.min(...result.cold.map(scoreOf));
    const discardedMax = Math.max(...discarded.map(scoreOf));
    assert.ok(discardedMax <= keptColdMin, '丢弃项评分不得高于保留的冷区项');
  });

  it('常温区以「热区之外的候选池」为基准（配比与热区规模解耦）', () => {
    const items = Array.from({ length: 40 }, (_, i) => makeRelation(`p${i}`, 1 + (i % 9), 100 + i));
    const result = partition(items);
    const pool = items.length - result.hot.length;
    assert.strictEqual(result.warm.length, Math.ceil(pool * DEFAULT_PARTITION_CONFIG.warmPercent));
  });

  it('席位预算独立：新兴占满 reservedEmerging 后，高分历史项仍能进历史热区', () => {
    // 席位预算独立后的核心回归锁：新兴席位**不消耗**历史热区额度。
    // 15 个新兴（reservedEmerging=15 全部占席）+ 5 个分数更高的历史项。
    // 改造前：新兴占满 maxHotCount=10 席 → 高分历史项全部被挤到常温区（本用例原本就锁这个旧行为）。
    // 改造后：新兴 15 席 + 历史热区 min(10, max(1, ceil(20*0.3)=6))=6 席（候选仅 5 条 → 全进）。
    // 若有人把两类预算改回共用池子，「h0..h4 在 hot 里」这条断言立即变红。
    const items = [
      ...Array.from({ length: 15 }, (_, i) => makeRelation(`e${i}`, 3, 1 + i)),
      ...Array.from({ length: 5 }, (_, i) => makeRelation(`h${i}`, 10, 50 + i)),
    ];
    const result = partition(items, {
      ...DEFAULT_PARTITION_CONFIG, reservedEmerging: 15, maxHotCount: 10,
    });

    assert.strictEqual(result.emerging.length, 15, '15 个新兴全部占到新兴席位');
    // 顺序敏感：getEmergingSortScore 取 lastUsedTime 降序，hoursAgo 越小越新
    assert.deepStrictEqual(
      result.emerging.map((r) => r.id),
      ['e0', 'e1', 'e2', 'e3', 'e4', 'e5', 'e6', 'e7', 'e8', 'e9', 'e10', 'e11', 'e12', 'e13', 'e14'],
      '新兴席位按 recency 降序，15 个全部保留'
    );

    // ★ 关键断言：高分历史项不再被新兴挤占
    const hotIds = idSet(result.hot);
    for (const id of ['h0', 'h1', 'h2', 'h3', 'h4']) {
      assert.ok(hotIds.has(id), `${id} 应占历史热区席位（不被新兴挤占）`);
    }
    assert.strictEqual(result.hot.length, 20, 'hot = 新兴 15 席 + 历史热区 5 席');

    // 守恒不破：全部 20 条都在 hot，无条目消失
    assert.strictEqual(result.hot.length + result.warm.length + result.cold.length, 20);
    assert.strictEqual(result.warm.length + result.cold.length, 0);
  });

  it('新兴热区保留席位：低分新条目不被历史高分挤出', () => {
    const items = [
      ...Array.from({ length: 3 }, (_, i) => makeRelation(`new${i}`, 1, i + 1)),
      ...Array.from({ length: 17 }, (_, i) => makeRelation(`old${i}`, 9, 100 + i)),
    ];
    const result = partition(items);

    const hotIds = idSet(result.hot);
    for (const id of ['new0', 'new1', 'new2']) {
      assert.ok(hotIds.has(id), `${id} 应占新兴保留席位`);
    }
    assert.strictEqual(result.emergingSet.size, 3);
  });

  it('新兴热区基于最近使用，不区分 isImported', () => {
    const items = [
      makeRelation('imported', 10, 1, true), // 导入的，最近使用
      makeRelation('native', 5, 2, false),   // 原生的，最近使用
    ];

    const result = partition(items, { ...DEFAULT_PARTITION_CONFIG, reservedEmerging: 5 });
    const hotIds = idSet(result.hot);
    assert.ok(hotIds.has('imported'), 'imported item should be in hot (emerging)');
    assert.ok(hotIds.has('native'), 'native item should be in hot (emerging)');
  });

  it('导入态条目（useCount=0/lastUsedTime=null）不计入新兴，评分为 0', () => {
    const items = [
      makeRelation('imp', 0, null, true),
      makeRelation('used', 1, 0.1),
    ];
    const result = partition(items);
    assert.ok(!result.emergingSet.has('imp'));
    assert.ok(result.emergingSet.has('used'));
  });

  it('emerging 数组 = 实际占席者，emergingSet = 全体候选（席位不足时二者不等）', () => {
    // 5 个新兴候选但 reservedEmerging=2 ⇒ 只有 2 个占新兴席位。
    // 落选者 n2、n3 仍按 score 竞争进**历史热区**（因此它们在 `hot` 且属于 `emergingSet`，
    // 但不在 `emerging`）—— 这正是「判新兴热不能用 hot ∩ emergingSet」的区分场景。
    const items = Array.from({ length: 5 }, (_, i) => makeRelation(`n${i}`, 1, 1 + i));
    const result = partition(items, { ...DEFAULT_PARTITION_CONFIG, reservedEmerging: 2 });

    assert.strictEqual(result.emergingSet.size, 5, 'emergingSet 是全体候选');
    assert.deepStrictEqual(result.emerging.map((r) => r.id), ['n0', 'n1'], '实际占席者：按 recency 取前 2');
    assert.deepStrictEqual(result.hot.map((r) => r.id), ['n0', 'n1', 'n2', 'n3'], 'hot = 新兴 2 席 + 历史热区 2 席');
    assert.deepStrictEqual(result.warm.map((r) => r.id), ['n4']);
    assert.deepStrictEqual(result.cold.map((r) => r.id), []);

    // 核心区分断言：n2 同时在 hot 与 emergingSet（旧口径 hot∩emergingSet 会把它误标 [新兴热]），
    // 但不在实际占席的 emerging 里。若有人把判断改回 hot∩emergingSet，本断言所防的口径即破。
    const seated = new Set(result.emerging.map((r) => r.id));
    const legacyLabelSet = new Set(result.hot.filter((r) => result.emergingSet.has(r.id)).map((r) => r.id));
    assert.ok(result.emergingSet.has('n2') && idSet(result.hot).has('n2') && !seated.has('n2'),
      'n2 属 hot ∩ emergingSet 但不占新兴席位');
    assert.strictEqual(legacyLabelSet.size, 4, '旧口径 hot∩emergingSet 会把 4 条都判成新兴热（错误）');
  });

  it('未抢到新兴席位的新兴候选仍按 score 竞争历史热区席位（席位是保底不是牢笼）', () => {
    // 3 个新兴候选，reservedEmerging=1 ⇒ 1 个占新兴席位。
    // 历史热区席位 = max(minHotCount=1, ceil(3*0.3)=1) = 1，
    // 落选的 2 个新兴候选里分数高的那个应按 score 补进历史热区。
    const items = [
      makeRelation('n0', 1, 1),   // 最新 → 占新兴席位
      makeRelation('n1', 9, 20),  // 落选新兴，但分数最高 → 应进历史热区
      makeRelation('n2', 2, 30),  // 落选新兴，分数低
    ];
    const result = partition(items, { ...DEFAULT_PARTITION_CONFIG, reservedEmerging: 1 });

    assert.deepStrictEqual(result.emerging.map((r) => r.id), ['n0']);
    const hotIds = idSet(result.hot);
    assert.ok(hotIds.has('n0'), 'n0 占新兴席位');
    assert.ok(hotIds.has('n1'), 'n1 落选新兴但分数最高，应补进历史热区席位');
    assert.strictEqual(result.hot.length, 2, '新兴 1 席 + 历史热区 1 席');
    assert.strictEqual(result.hot.length + result.warm.length + result.cold.length, 3);
  });

  it('重复 id 全部落在热区外时不丢条目（输入违约兜底）', () => {
    // getId 唯一是守恒前提；违约时的兜底表现需明确锁定，避免将来无意改回「静默丢弃」。
    // 注意重复 id 有两种情形（详见 partitionByScore JSDoc），本用例只锁情形②：
    // 重复项必须**全部落在热区之外**（热区席位被高分项占满）——这是唯一能区分
    // 「候选池是否对池内重复项二次去重」的场景；若重复项有一个进了热区（情形①），
    // 其 id 会被 seen 挡掉，去重与不去重两种实现结果相同。
    const items = [
      makeRelation('p', 10, 10), makeRelation('q', 9, 10),
      makeRelation('x', 3, 10), makeRelation('x', 1, 10),
    ];
    const result = partitionByScore(items, {
      getId: (r) => r.id,
      getScore: (r) => calculateScore(r.useCount, r.lastUsedTime, now, 24),
      isEmerging: () => false,
    }, DEFAULT_PARTITION_CONFIG);

    // 热区仍按 id 去重（totalHotSeats = max(1, ceil(4*0.3)) = 2）
    assert.deepStrictEqual(result.hot.map((r) => r.id), ['p', 'q']);
    // 守恒不破：三区之和 == 输入长度（重构前为 3，x 的第二条被静默丢弃）
    assert.strictEqual(
      result.hot.length + result.warm.length + result.cold.length, items.length,
      '情形②下不得静默丢条目'
    );
  });

  it('重复 id 有一个入热区时，其余同 id 项被丢弃（输入违约情形①）', () => {
    // 锁定 JSDoc 描述的情形①：与上例相反，此时**不守恒**属预期行为（非本次重构引入）。
    // 4 条但只有 2 个唯一 id，且两个 id 都能进热区（totalHotSeats=2）→ 候选池为空。
    const items = [
      makeRelation('a', 9, 100), makeRelation('a', 5, 110),
      makeRelation('b', 3, 120), makeRelation('b', 1, 130),
    ];
    const result = partitionByScore(items, {
      getId: (r) => r.id,
      getScore: (r) => calculateScore(r.useCount, r.lastUsedTime, now, 24),
      isEmerging: () => false,
    }, DEFAULT_PARTITION_CONFIG);

    assert.deepStrictEqual(result.hot.map((r) => r.id), ['a', 'b']);
    assert.strictEqual(result.warm.length + result.cold.length, 0, '同 id 项已全部被热区去重挡下');
    assert.strictEqual(
      result.hot.length + result.warm.length + result.cold.length, 2,
      '情形①下三区之和为唯一 id 数（< items.length），属违约兜底而非缺陷'
    );
  });

  it('含新兴候选时的溢出回流：未入席项按 score 落 warm/cold 的具体名单（非仅守恒）', () => {
    // 5 个新兴候选（hoursAgo 1..5）+ 3 个非新兴候选（hoursAgo 100..102）= 8 条。
    // reservedEmerging=1 ⇒ 新兴只 1 席（n0）；maxHotCount=2 ⇒ 历史热区席位 = min(2, ceil(8*0.3)=3) = 2 席。
    // 占席结果：新兴 n0 + 历史热区（未占新兴席位的 7 条里 score 最高 2 条：n1(useCount5) 与 n2(useCount4)）
    // hot = [n0, n1, n2]（3 条），pool = 其余 5 条（按 score 降序：n3(uc3) > n4(uc2) > n5(uc1,非新兴) > n6(uc1) > n7(uc1)）。
    // warmCount = ceil(5 * 0.5) = 3 → warm = pool 前 3 条，cold = 剩 2 条。
    const items = [
      makeRelation('n0', 2, 1), makeRelation('n1', 5, 2), makeRelation('n2', 4, 3),
      makeRelation('n3', 3, 4), makeRelation('n4', 2, 5),
      makeRelation('m0', 1, 100), makeRelation('m1', 1, 101), makeRelation('m2', 1, 102),
    ];
    const result = partition(items, {
      ...DEFAULT_PARTITION_CONFIG, reservedEmerging: 1, maxHotCount: 2,
    });

    assert.deepStrictEqual(result.emerging.map((r) => r.id), ['n0'], '新兴 1 席');
    assert.deepStrictEqual(result.hot.map((r) => r.id), ['n0', 'n1', 'n2'],
      'hot = 新兴 n0 + 历史热区分数最高的 n1、n2');
    // 落选新兴候选 n3、n4 溢出到常温，而非凭空消失；非新兴候选 m* 落冷区
    assert.deepStrictEqual(result.warm.map((r) => r.id), ['n3', 'n4', 'm0'], '候选池前 3 条进常温');
    assert.deepStrictEqual(result.cold.map((r) => r.id), ['m1', 'm2'], '其余回流冷区');
    assert.strictEqual(result.hot.length + result.warm.length + result.cold.length, 8, '守恒');
  });

  it('纯函数：不修改输入数组与条目', () => {
    const items = Array.from({ length: 40 }, (_, i) => makeRelation(`r${i}`, 1 + (i % 9), 100 + i));
    const snapshot = items.map((r) => ({ ...r }));

    partition(items);

    assert.deepStrictEqual(items, snapshot);
  });

  it('上限为负数 → 该区不展示，不抛 RangeError', () => {
    const relations = [
      makeRelation('r1', 10, 0.1), makeRelation('r2', 5, 1),
      makeRelation('r3', 2, 48), makeRelation('r4', 1, 168),
    ];
    for (const bad of [-1, -100]) {
      // reservedEmerging: 0 隔离新兴席位，单独验证「历史热区不展示」
      const result = partition(relations, {
        ...DEFAULT_PARTITION_CONFIG, maxHotCount: bad, reservedEmerging: 0,
      });
      assert.strictEqual(result.hot.length, 0, `maxHotCount=${bad} 应视为 0（历史热区不展示）`);
      assert.strictEqual(
        result.hot.length + result.warm.length + result.cold.length, relations.length,
        '截断为 0 时条目仍须守恒（回流常温/冷区）'
      );
    }
    // ★ 席位预算独立：maxHotCount=0 只关历史热区，新兴席位仍占席（r1/r2 在 recentHours=48 内）
    const emergingOnly = partition(relations, { ...DEFAULT_PARTITION_CONFIG, maxHotCount: 0 });
    assert.strictEqual(emergingOnly.emerging.length, 2, 'maxHotCount=0 不得影响新兴席位');
    assert.deepStrictEqual(
      emergingOnly.hot.map((r) => r.id), ['r1', 'r2'],
      '热区仅含新兴席位（按 recency 降序），历史热区 0 席'
    );
    const warmNegative = partition(relations, { ...DEFAULT_PARTITION_CONFIG, maxWarmCount: -5 });
    assert.strictEqual(warmNegative.warm.length, 0);
    assert.strictEqual(
      warmNegative.hot.length + warmNegative.warm.length + warmNegative.cold.length, relations.length
    );
  });

  it('百分比 / 席位数为 NaN 时回退默认，不出现「全部落热区」', () => {
    const relations = Array.from({ length: 20 }, (_, i) => makeRelation(`r${i}`, 20 - i, 100 + i));
    const result = partition(relations, {
      ...DEFAULT_PARTITION_CONFIG,
      hotPercent: NaN,
      warmPercent: NaN,
      reservedEmerging: NaN,
      minHotCount: NaN,
    });
    assert.strictEqual(
      result.hot.length, Math.ceil(relations.length * DEFAULT_PARTITION_CONFIG.hotPercent),
      'NaN 百分比应回退默认 0.3'
    );
    assert.strictEqual(
      result.hot.length + result.warm.length + result.cold.length, relations.length
    );
  });

  it('上限为 NaN / null 时视为不限制（不丢条目）', () => {
    const relations = Array.from({ length: 30 }, (_, i) => makeRelation(`r${i}`, 30 - i, 100 + i));
    for (const cap of [NaN, null]) {
      const result = partition(relations, {
        ...DEFAULT_PARTITION_CONFIG,
        maxHotCount: cap as unknown as number,
        maxWarmCount: cap as unknown as number,
        maxColdCount: cap as unknown as number,
      });
      assert.strictEqual(
        result.hot.length + result.warm.length + result.cold.length, relations.length,
        `上限=${String(cap)} 时不得丢条目`
      );
    }
  });
});

describe('normalizePartitionConfig 的字段级归一（REQ-20261223-001）', () => {
  it('缺 emergingMinRatio（老 manifest）回退默认 0.2，且其余配置字段原样保留', () => {
    // 模拟老库 manifest 的 partition_config：没有 emergingMinRatio 字段。
    // 不回退时 `ratio >= undefined` 恒 false ⇒ 新兴热区静默全灭。
    const legacy = { ...DEFAULT_PARTITION_CONFIG };
    delete legacy.emergingMinRatio;   // 可选字段，delete 合法，无需强转
    const n = normalizePartitionConfig(legacy);
    assert.strictEqual(n.emergingMinRatio, DEFAULT_EMERGING_MIN_RATIO);
    assert.strictEqual(n.emergingMinRatio, 0.2);
    // 其余字段（尤其 ...config 透传项）必须原样保留，防有人把实现改成枚举字段清单时漏掉 recentHours/halfLifeHours
    assert.strictEqual(n.halfLifeHours, DEFAULT_PARTITION_CONFIG.halfLifeHours);
    assert.strictEqual(n.recentHours, DEFAULT_PARTITION_CONFIG.recentHours);
    assert.strictEqual(n.maxKeywordCount, DEFAULT_PARTITION_CONFIG.maxKeywordCount);
  });

  it('emergingMinRatio 非有限值回退默认、越界夹到 [0, 1]', () => {
    const base = DEFAULT_PARTITION_CONFIG;
    const badValues: Array<number | undefined> = [NaN, Infinity, -Infinity, undefined];
    for (const bad of badValues) {
      const n = normalizePartitionConfig({ ...base, emergingMinRatio: bad });
      assert.strictEqual(n.emergingMinRatio, DEFAULT_EMERGING_MIN_RATIO, `bad=${String(bad)} 应回退默认`);
    }
    assert.strictEqual(normalizePartitionConfig({ ...base, emergingMinRatio: -0.5 }).emergingMinRatio, 0, '负数夹到 0');
    assert.strictEqual(normalizePartitionConfig({ ...base, emergingMinRatio: 1.5 }).emergingMinRatio, 1, '>1 夹到 1');
    assert.strictEqual(normalizePartitionConfig({ ...base, emergingMinRatio: 0.35 }).emergingMinRatio, 0.35, '合法值原样保留');
  });

  it('recentHours 缺字段 / NaN / <=0 回退默认 48（防 recentThreshold=NaN 致新兴静默全灭）', () => {
    const legacy = { ...DEFAULT_PARTITION_CONFIG };
    delete (legacy as Partial<typeof legacy>).recentHours;
    for (const bad of [undefined, NaN, Infinity, 0, -24] as Array<number | undefined>) {
      const n = normalizePartitionConfig({ ...DEFAULT_PARTITION_CONFIG, recentHours: bad as number });
      assert.strictEqual(n.recentHours, 48, `recentHours=${String(bad)} 应回退默认 48`);
    }
    assert.strictEqual(normalizePartitionConfig(legacy).recentHours, 48, '缺 recentHours 字段应回退默认');
    assert.strictEqual(normalizePartitionConfig({ ...DEFAULT_PARTITION_CONFIG, recentHours: 24 }).recentHours, 24, '合法值原样保留');
  });
});

describe('minHotScore 绝对分门槛（历史热区不按相对分位凑低分）', () => {
  it('候选普遍低分时历史热区可空（守恒不破）；设 null 关闭门槛后恢复相对分位', () => {
    // 5 个组全部低分（均 < 0.5），非新兴。默认 minHotScore=0.5 ⇒ 历史热区不拿 0.29 分的组凑数。
    const items = [0.29, 0.28, 0.2, 0.1, 0.05].map((score, i) => ({ id: `g${i}`, score }));
    const call = (cfg: Partial<typeof DEFAULT_PARTITION_CONFIG>) =>
      partitionByScore(items, {
        getId: (x) => x.id,
        getScore: (x) => x.score,
        isEmerging: () => false,
      }, { ...DEFAULT_PARTITION_CONFIG, ...cfg });

    const gated = call({});
    assert.strictEqual(gated.hot.length, 0, '低于门槛的组不得占历史热区席位');
    assert.strictEqual(gated.hot.length + gated.warm.length + gated.cold.length, 5, '不凑数但须守恒');

    const off = call({ minHotScore: null });
    assert.strictEqual(off.hot.length, Math.ceil(5 * DEFAULT_PARTITION_CONFIG.hotPercent),
      'minHotScore=null 关闭门槛后恢复 hotPercent 相对分位');
  });

  it('恰好等于门槛的候选可以进热区（score >= minHotScore 口径）', () => {
    const items = [{ id: 'eq', score: 0.5 }, { id: 'below', score: 0.49 }];
    const res = partitionByScore(items, {
      getId: (x) => x.id, getScore: (x) => x.score, isEmerging: () => false,
    }, { ...DEFAULT_PARTITION_CONFIG, minHotScore: 0.5 });
    assert.deepStrictEqual(res.hot.map((x) => x.id), ['eq'], '等于 0.5 应可入席，0.49 不可');
  });

  it('新兴席位不受 minHotScore 约束（低分新兴组仍可占保底席位，标新兴热而非热）', () => {
    // 组 S：分 0.1（低于门槛）但 isEmerging=true；组 L：分 0.29（低于门槛）非新兴
    const items = [{ id: 'S', score: 0.1, em: true }, { id: 'L', score: 0.29, em: false }];
    const res = partitionByScore(items, {
      getId: (x) => x.id, getScore: (x) => x.score, isEmerging: (x) => x.em,
    }, { ...DEFAULT_PARTITION_CONFIG, reservedEmerging: 1, minHotScore: 0.5 });
    assert.deepStrictEqual(res.emerging.map((x) => x.id), ['S'], '新兴保底席位不受分数门槛限制');
    assert.ok(res.hot.some((x) => x.id === 'S'), '新兴席位在 hot 合集里');
    assert.ok(!res.hot.some((x) => x.id === 'L'), '低分非新兴组不占历史热区席位');
    assert.strictEqual(res.hot.length + res.warm.length + res.cold.length, 2, '守恒');
  });

  it('normalizePartitionConfig：显式 null 保留不启用；缺字段/NaN/负数回退默认 0.5；0 保留', () => {
    const base = DEFAULT_PARTITION_CONFIG;
    assert.strictEqual(normalizePartitionConfig({ ...base, minHotScore: null }).minHotScore, null);
    assert.strictEqual(normalizePartitionConfig(base).minHotScore, 0.5, '默认配置值为 0.5');
    const legacy = { ...base };
    delete (legacy as Partial<typeof legacy>).minHotScore;
    assert.strictEqual(normalizePartitionConfig(legacy).minHotScore, 0.5, '老 manifest 缺字段回退默认');
    assert.strictEqual(normalizePartitionConfig({ ...base, minHotScore: NaN }).minHotScore, 0.5);
    assert.strictEqual(normalizePartitionConfig({ ...base, minHotScore: -1 }).minHotScore, 0.5);
    assert.strictEqual(normalizePartitionConfig({ ...base, minHotScore: 0 }).minHotScore, 0);
  });
});
