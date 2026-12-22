/**
 * rules/lifecycle 单测（S-01）
 *
 * 覆盖：并集去重、过期过滤（human 过滤 / ai 不过滤）、2000 字截断、AI 去重、
 *       40 条宽限期与淘汰、100 条硬上限、人工 2000 字配额、AI 规则不可编辑/不可被 Agent 删。
 * 运行：node scripts/run-tests.mjs test/rules
 */

import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import type { KiConfig } from '../../src/lib/config.js';
import {
  addAiRule,
  addPermanentRule,
  createHumanRule,
  deleteAiRule,
  deleteRule,
  gcRules,
  loadRulesForScopes,
  promoteAiRule,
  resetBuiltinRule,
  setBuiltinRuleEnabled,
  updateHumanRule,
} from '../../src/lib/rules/lifecycle.js';
import { readRules, withRulesLock, writeRules } from '../../src/lib/rules/store.js';
import { BUILTIN_RULES } from '../../src/lib/rules/builtin.js';
import { GLOBAL_RULE_SCOPE, GLOBAL_RULE_SCOPE_LABEL, MAX_SCOPE_HUMAN_CHARS, RulesError, type RuleRecord } from '../../src/lib/rules/types.js';

const DAY = 24 * 60 * 60 * 1000;
const BUILTIN_COUNT = BUILTIN_RULES.length;
const dirs: string[] = [];

function makeConfig(): KiConfig {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ki-rules-life-'));
  dirs.push(dir);
  return { dataDir: dir, chatDir: path.join(dir, 'chat') } as KiConfig;
}

function makeRule(over: Partial<RuleRecord>): RuleRecord {
  return {
    id: 'r_00000001',
    scope: 's',
    text: '规则',
    source: 'human',
    expiresAt: null,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    createdBy: 'user:test',
    ...over,
  };
}

/** 直接落盘 N 条 AI 规则（跳过 addAiRule，便于构造年龄/容量场景） */
function seedAi(config: KiConfig, scope: string, count: number, createdAt: string, chars = 20): void {
  const rules: RuleRecord[] = [];
  for (let i = 0; i < count; i += 1) {
    const text = `规则${String(i).padStart(2, '0')}${'x'.repeat(Math.max(0, chars - 4))}`.slice(0, chars);
    rules.push(makeRule({
      id: `r_${String(i).padStart(8, '0')}`,
      scope,
      text,
      source: 'ai',
      expiresAt: null,
      createdAt,
      updatedAt: createdAt,
      createdBy: 'token:test',
    }));
  }
  withRulesLock(config, () => {
    writeRules(config, { version: 1, rules: [...readRules(config).rules, ...rules] });
  });
}

after(() => {
  for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true });
});

describe('rules/lifecycle', () => {
  it('跨 scope 并集按文本去重', () => {
    const config = makeConfig();
    createHumanRule(config, { scope: 'a', text: '共同规则', expiresAt: null, createdBy: 'user:1' });
    createHumanRule(config, { scope: 'b', text: '共同规则', expiresAt: null, createdBy: 'user:1' });

    const loaded = loadRulesForScopes(config, ['a', 'b']);
    // 内置规则（__global__）读时补齐并恒参与注入
    assert.equal(loaded.total, 1 + BUILTIN_COUNT);
    assert.equal(loaded.byScope[GLOBAL_RULE_SCOPE]?.length, BUILTIN_COUNT);
    assert.equal(loaded.byScope.a?.length, 1);
    assert.equal(loaded.byScope.b, undefined);
  });

  it('过期人工规则不注入，AI 规则不受时间过滤', () => {
    const config = makeConfig();
    const now = new Date();
    createHumanRule(config, {
      scope: 's',
      text: '会过期的人工规则',
      expiresAt: new Date(now.getTime() + 60 * 60 * 1000).toISOString(),
      createdBy: 'user:1',
    });
    addAiRule(config, { scope: 's', text: 'AI 规则', createdBy: 'token:1' }, new Date(now.getTime() - 2 * DAY));

    const loaded = loadRulesForScopes(config, ['s'], { now: new Date(now.getTime() + 2 * 60 * 60 * 1000) });
    assert.equal(loaded.byScope.s?.length, 1);
    assert.equal(loaded.byScope.s?.[0]?.source, 'ai');
    assert.equal(loaded.total, 1 + BUILTIN_COUNT);
  });

  it('2000 字截断按 human 优先、剩余条数正确', () => {
    const config = makeConfig();
    const now = new Date();
    for (let i = 0; i < 11; i += 1) {
      addAiRule(
        config,
        { scope: 's', text: `${'规'.repeat(196)}${String(i).padStart(4, '0')}`, createdBy: 'token:1' },
        now,
      );
    }

    const loaded = loadRulesForScopes(config, ['s'], { now, maxChars: 2000 });
    assert.equal(loaded.chars, 2000);
    assert.equal(loaded.truncated, 1);
    assert.equal(loaded.byScope.s?.length, 10);
  });

  it('全局规则对所有 scope 生效，且排在库规则之前', () => {
    const config = makeConfig();
    createHumanRule(config, {
      scope: GLOBAL_RULE_SCOPE, text: '全局约定：交付前先跑测试', expiresAt: null, createdBy: 'user:1',
    });
    createHumanRule(config, { scope: 'a', text: 'A 库约定', expiresAt: null, createdBy: 'user:1' });

    // 调用方只传库名，全局由内核兜底（含读时补齐的内置规则）
    const loaded = loadRulesForScopes(config, ['a']);
    assert.equal(loaded.total, 2 + BUILTIN_COUNT);
    assert.deepEqual(Object.keys(loaded.byScope), [GLOBAL_RULE_SCOPE, 'a']);
    assert.equal(loaded.byScope[GLOBAL_RULE_SCOPE]?.length, 1 + BUILTIN_COUNT);
    assert.ok(loaded.byScope[GLOBAL_RULE_SCOPE]?.some((r) => r.text === '全局约定：交付前先跑测试'));
  });

  it('全局规则同文本时覆盖库规则（只出现一次，且来自全局）', () => {
    const config = makeConfig();
    const shared = '交付前先跑测试';
    createHumanRule(config, { scope: GLOBAL_RULE_SCOPE, text: shared, expiresAt: null, createdBy: 'user:1' });
    createHumanRule(config, { scope: 'a', text: shared, expiresAt: null, createdBy: 'user:1' });

    const loaded = loadRulesForScopes(config, ['a']);
    assert.equal(loaded.total, 1 + BUILTIN_COUNT);
    assert.ok(loaded.byScope[GLOBAL_RULE_SCOPE]?.some((r) => r.text === shared && r.scope === GLOBAL_RULE_SCOPE));
    assert.equal(loaded.byScope.a, undefined);
  });

  it('全局规则独立配额：占满 2000 字不影响库规则写入', () => {
    const config = makeConfig();
    // 单条上限 200 字，占满配额需多条
    for (let i = 0; i < MAX_SCOPE_HUMAN_CHARS / 200; i += 1) {
      createHumanRule(config, {
        scope: GLOBAL_RULE_SCOPE, text: `全${String(i).padStart(3, '0')}${'x'.repeat(196)}`, expiresAt: null, createdBy: 'user:1',
      });
    }

    // 全局已满，库仍可写自己的额度
    const rule = createHumanRule(config, {
      scope: 'a', text: '库规则', expiresAt: null, createdBy: 'user:1',
    });
    assert.equal(rule.scope, 'a');

    // 全局再加一条应被拒
    assert.throws(
      () => createHumanRule(config, { scope: GLOBAL_RULE_SCOPE, text: '多一条', expiresAt: null, createdBy: 'user:1' }),
      (err: unknown) => err instanceof RulesError && err.code === 'RULE_SCOPE_QUOTA',
    );
  });

  it('注入总预算 4000：全局占满后库规则仍有空间', () => {
    const config = makeConfig();
    for (let i = 0; i < MAX_SCOPE_HUMAN_CHARS / 200; i += 1) {
      createHumanRule(config, {
        scope: GLOBAL_RULE_SCOPE, text: `全${String(i).padStart(3, '0')}${'x'.repeat(196)}`, expiresAt: null, createdBy: 'user:1',
      });
      createHumanRule(config, {
        scope: 'a', text: `库${String(i).padStart(3, '0')}${'y'.repeat(196)}`, expiresAt: null, createdBy: 'user:1',
      });
    }

    const loaded = loadRulesForScopes(config, ['a']);
    assert.equal(loaded.truncated, 0, '总预算 4000 应容下全局 2000 + 库 2000');
    assert.equal(loaded.chars, 4000);
    assert.equal(loaded.byScope.a?.length, 10, '库规则不应被全局规则挤出');
  });

  it('AI 规则同文本去重', () => {
    const config = makeConfig();
    const first = addAiRule(config, { scope: 's', text: '重复规则', createdBy: 'token:1' });
    const second = addAiRule(config, { scope: 's', text: ' 重复规则 ', createdBy: 'token:1' });

    assert.equal(second.deduped, true);
    assert.equal(second.rule.id, first.rule.id);
    assert.equal(readRules(config).rules.filter((r) => !r.builtin).length, 1);
  });

  it('40 条满 1 天后加第 41 条：淘汰到 20', () => {
    const config = makeConfig();
    const now = new Date();
    seedAi(config, 's', 40, new Date(now.getTime() - 25 * 60 * 60 * 1000).toISOString());

    const res = addAiRule(config, { scope: 's', text: '新规则', createdBy: 'token:1' }, now);
    assert.equal(res.evicted.length, 21);
    assert.equal(readRules(config).rules.filter((r) => r.source === 'ai').length, 20);
  });

  it('40 条都不满 1 天：允许暂时超过 20，不淘汰', () => {
    const config = makeConfig();
    const now = new Date();
    seedAi(config, 's', 40, now.toISOString());

    const res = addAiRule(config, { scope: 's', text: '新规则', createdBy: 'token:1' }, now);
    assert.equal(res.evicted.length, 0);
    assert.equal(readRules(config).rules.filter((r) => r.source === 'ai').length, 41);
  });

  it('100 条且无可淘汰项：拒绝新增', () => {
    const config = makeConfig();
    const now = new Date();
    seedAi(config, 's', 100, now.toISOString());

    assert.throws(
      () => addAiRule(config, { scope: 's', text: '第 101 条', createdBy: 'token:1' }, now),
      (err: unknown) => err instanceof RulesError && err.code === 'RULES_AI_HARD_CAP',
    );
  });

  it('人工规则每 scope 2000 字配额', () => {
    const config = makeConfig();
    for (let i = 0; i < 10; i += 1) {
      createHumanRule(
        config,
        { scope: 's', text: `${'规'.repeat(196)}${String(i).padStart(4, '0')}`, expiresAt: null, createdBy: 'user:1' },
      );
    }
    assert.throws(
      () => createHumanRule(config, { scope: 's', text: '再多一条', expiresAt: null, createdBy: 'user:1' }),
      (err: unknown) => err instanceof RulesError && err.code === 'RULE_SCOPE_QUOTA',
    );
  });

  it('AI 规则不可编辑；Agent 不可删人工规则', () => {
    const config = makeConfig();
    const ai = addAiRule(config, { scope: 's', text: 'AI 规则', createdBy: 'token:1' });
    const human = createHumanRule(config, { scope: 's', text: '人工规则', expiresAt: null, createdBy: 'user:1' });

    assert.throws(
      () => updateHumanRule(config, ai.rule.id, { text: '改一下' }, 'user:1'),
      (err: unknown) => err instanceof RulesError && err.code === 'RULE_NOT_HUMAN',
    );
    assert.throws(
      () => deleteAiRule(config, { scope: 's', text: human.text }, 'token:1'),
      (err: unknown) => err instanceof RulesError && err.code === 'RULE_NOT_AI',
    );
  });

  it('转永久时校验人工配额', () => {
    const config = makeConfig();
    for (let i = 0; i < 10; i += 1) {
      createHumanRule(
        config,
        { scope: 's', text: `${'规'.repeat(196)}${String(i).padStart(4, '0')}`, expiresAt: null, createdBy: 'user:1' },
      );
    }
    const ai = addAiRule(config, { scope: 's', text: '十个字的AI规则', createdBy: 'token:1' });

    assert.throws(
      () => promoteAiRule(config, ai.rule.id, 'user:1'),
      (err: unknown) => err instanceof RulesError && err.code === 'RULE_SCOPE_QUOTA',
    );
  });

  it('更新人工规则：改文本并保留永久', () => {
    const config = makeConfig();
    const rule = createHumanRule(config, { scope: 's', text: '旧文本', expiresAt: null, createdBy: 'user:1' });
    const updated = updateHumanRule(config, rule.id, { text: '新文本' }, 'user:1');

    assert.equal(updated.text, '新文本');
    assert.equal(updated.expiresAt, null);
    assert.equal(readRules(config).rules.find((r) => r.id === rule.id)!.text, '新文本');
  });

  it('AI 规则转永久后进入人工池', () => {
    const config = makeConfig();
    const ai = addAiRule(config, { scope: 's', text: 'AI 规则', createdBy: 'token:1' });
    const promoted = promoteAiRule(config, ai.rule.id, 'user:1');

    assert.equal(promoted.source, 'human');
    assert.equal(promoted.expiresAt, null);
    assert.equal(readRules(config).rules.find((r) => r.id === ai.rule.id)!.source, 'human');
  });

  it('按 id 删除人工 / AI 规则', () => {
    const config = makeConfig();
    const human = createHumanRule(config, { scope: 's', text: '人工规则', expiresAt: null, createdBy: 'user:1' });
    const ai = addAiRule(config, { scope: 's', text: 'AI 规则', createdBy: 'token:1' });

    assert.equal(deleteRule(config, human.id, 'user:1').id, human.id);
    assert.equal(deleteAiRule(config, { id: ai.rule.id, scope: 's' }, 'token:1').id, ai.rule.id);
    assert.equal(readRules(config).rules.filter((r) => !r.builtin).length, 0);
  });

  it('排序：人工规则在 AI 规则之前（即使 AI 更早）', () => {
    const config = makeConfig();
    addAiRule(config, { scope: 's', text: 'AI 先加', createdBy: 'token:1' }, new Date(Date.now() - 60_000));
    createHumanRule(config, { scope: 's', text: '人工后加', expiresAt: null, createdBy: 'user:1' });

    const loaded = loadRulesForScopes(config, ['s']);
    assert.equal(loaded.byScope.s?.[0]?.source, 'human');
    assert.equal(loaded.byScope.s?.[1]?.source, 'ai');
  });

  it('空 patch 与无删除目标被拒绝', () => {
    const config = makeConfig();
    const human = createHumanRule(config, { scope: 's', text: '人工规则', expiresAt: null, createdBy: 'user:1' });

    assert.throws(
      () => updateHumanRule(config, human.id, {}, 'user:1'),
      (err: unknown) => err instanceof RulesError && err.code === 'RULE_PATCH_EMPTY',
    );
    assert.throws(
      () => deleteAiRule(config, { scope: 's' }, 'token:1'),
      (err: unknown) => err instanceof RulesError && err.code === 'RULE_TARGET_INVALID',
    );
  });

  it('规则正文换行归一为空格', () => {
    const config = makeConfig();
    const rule = createHumanRule(config, {
      scope: 's',
      text: '第一行\n第二行',
      expiresAt: null,
      createdBy: 'user:1',
    });
    assert.equal(rule.text, '第一行 第二行');
  });

  it('permanent=true：新建人工永久规则', () => {
    const config = makeConfig();
    const res = addPermanentRule(config, { scope: 's', text: '永久规则', createdBy: 'token:1' });

    assert.equal(res.deduped, false);
    assert.equal(res.promoted, false);
    assert.equal(res.rule.source, 'human');
    assert.equal(res.rule.expiresAt, null);
    assert.equal(res.rule.createdBy, 'token:1');
    assert.equal(readRules(config).rules.filter((r) => !r.builtin).length, 1);
  });

  it('permanent=true：AI 同文本原地转永久', () => {
    const config = makeConfig();
    const ai = addAiRule(config, { scope: 's', text: 'AI 规则', createdBy: 'token:1' });
    const res = addPermanentRule(config, { scope: 's', text: ' AI 规则 ', createdBy: 'token:1' });

    assert.equal(res.deduped, false);
    assert.equal(res.promoted, true);
    assert.equal(res.rule.id, ai.rule.id);
    assert.equal(res.rule.source, 'human');
    assert.equal(res.rule.expiresAt, null);
    assert.equal(readRules(config).rules.filter((r) => r.source === 'ai').length, 0);
  });

  it('permanent=true：人工有期限规则改为永久', () => {
    const config = makeConfig();
    const expiring = createHumanRule(config, {
      scope: 's',
      text: '会过期的人工规则',
      expiresAt: new Date(Date.now() + DAY).toISOString(),
      createdBy: 'user:1',
    });
    const res = addPermanentRule(config, { scope: 's', text: '会过期的人工规则', createdBy: 'token:1' });

    assert.equal(res.deduped, true);
    assert.equal(res.promoted, true);
    assert.equal(res.rule.id, expiring.id);
    assert.equal(res.rule.expiresAt, null);
    assert.equal(readRules(config).rules.filter((r) => !r.builtin).length, 1);
  });

  it('permanent=true：同文本永久规则幂等', () => {
    const config = makeConfig();
    const first = addPermanentRule(config, { scope: 's', text: '永久规则', createdBy: 'token:1' });
    const second = addPermanentRule(config, { scope: 's', text: '永久规则', createdBy: 'token:1' });

    assert.equal(second.deduped, true);
    assert.equal(second.promoted, false);
    assert.equal(second.rule.id, first.rule.id);
    assert.equal(readRules(config).rules.filter((r) => !r.builtin).length, 1);
  });

  it('permanent=true：旧数据换行文本按归一后去重', () => {
    const config = makeConfig();
    withRulesLock(config, () => {
      writeRules(config, {
        version: 1,
        rules: [makeRule({ scope: 's', text: '永久\n规则', source: 'human', expiresAt: null })],
      });
    });
    const res = addPermanentRule(config, { scope: 's', text: '永久 规则', createdBy: 'token:1' });

    assert.equal(res.deduped, true);
    assert.equal(res.promoted, false);
    assert.equal(readRules(config).rules.filter((r) => !r.builtin).length, 1);
  });

  it('permanent=true：人工配额超限时拒绝且不落盘', () => {
    const config = makeConfig();
    for (let i = 0; i < 10; i += 1) {
      createHumanRule(
        config,
        { scope: 's', text: `${'规'.repeat(196)}${String(i).padStart(4, '0')}`, expiresAt: null, createdBy: 'user:1' },
      );
    }
    const before = readRules(config).rules.filter((r) => !r.builtin).length;

    assert.throws(
      () => addPermanentRule(config, { scope: 's', text: '再多一条', createdBy: 'token:1' }),
      (err: unknown) => err instanceof RulesError && err.code === 'RULE_SCOPE_QUOTA',
    );
    assert.equal(readRules(config).rules.filter((r) => !r.builtin).length, before);
  });

  it('permanent=true：AI 转永久同样校验人工配额', () => {
    const config = makeConfig();
    for (let i = 0; i < 10; i += 1) {
      createHumanRule(
        config,
        { scope: 's', text: `${'规'.repeat(196)}${String(i).padStart(4, '0')}`, expiresAt: null, createdBy: 'user:1' },
      );
    }
    addAiRule(config, { scope: 's', text: '十个字的AI规则', createdBy: 'token:1' });

    assert.throws(
      () => addPermanentRule(config, { scope: 's', text: '十个字的AI规则', createdBy: 'token:1' }),
      (err: unknown) => err instanceof RulesError && err.code === 'RULE_SCOPE_QUOTA',
    );
  });

  it('GC 只淘汰 AI 规则，永久规则保留', () => {
    const config = makeConfig();
    const now = new Date();
    const permanent = addPermanentRule(config, { scope: 's', text: '永久规则', createdBy: 'token:1' }, now);
    seedAi(config, 's', 21, new Date(now.getTime() - 25 * 60 * 60 * 1000).toISOString());

    const res = gcRules(config, ['s'], now);
    const rules = readRules(config).rules;

    assert.equal(res.removed, 1);
    assert.equal(rules.filter((r) => r.source === 'ai').length, 20);
    assert.ok(rules.some((r) => r.id === permanent.rule.id && r.expiresAt === null));
  });
});

describe('内置规则', () => {
  const def = BUILTIN_RULES[0]!;

  it('读时补齐：10 条内置规则落在 __global__，默认启用', () => {
    const config = makeConfig();
    const loaded = loadRulesForScopes(config, ['s']);
    const globalRules = loaded.byScope[GLOBAL_RULE_SCOPE] ?? [];
    assert.equal(globalRules.length, BUILTIN_COUNT);
    assert.ok(globalRules.every((r) => r.builtin === true && r.enabled === true));
    assert.equal(loaded.byScope.s, undefined);
  });

  it('内置条目不占注入总预算也不被截断（预算恰好被库规则占满）', () => {
    const config = makeConfig();
    // 库规则占满 2000 字（10 条 × 200）
    for (let i = 0; i < 10; i += 1) {
      createHumanRule(config, {
        scope: 's',
        text: `${'规'.repeat(196)}${String(i).padStart(4, '0')}`,
        expiresAt: null,
        createdBy: 'user:1',
      });
    }
    /*
     * maxChars 必须压到 2000（= 库规则总量）：若用默认 4000，库 2000 + 内置 933 = 2933
     * 仍在预算内，**即使内置计入预算也不会截断**，该用例就守不住「不占预算」这条行为。
     */
    const loaded = loadRulesForScopes(config, ['s'], { maxChars: MAX_SCOPE_HUMAN_CHARS });
    assert.equal(loaded.truncated, 0, '内置条目不占预算，库规则不被挤出');
    assert.equal(loaded.chars, MAX_SCOPE_HUMAN_CHARS, 'chars 只累计非内置规则');
    assert.equal(loaded.byScope[GLOBAL_RULE_SCOPE]?.length, BUILTIN_COUNT);
    assert.equal(loaded.byScope.s?.length, 10);
  });

  it('禁用内置条目：不参与注入；其余内置条目照常注入', () => {
    const config = makeConfig();
    setBuiltinRuleEnabled(config, def.id, false, 'user:1');
    const loaded = loadRulesForScopes(config, ['s']);
    const globalRules = loaded.byScope[GLOBAL_RULE_SCOPE] ?? [];
    assert.equal(globalRules.length, BUILTIN_COUNT - 1);
    assert.ok(!globalRules.some((r) => r.id === def.id));
    // 重新启用恢复
    setBuiltinRuleEnabled(config, def.id, true, 'user:1');
    const again = loadRulesForScopes(config, ['s']);
    assert.equal(again.byScope[GLOBAL_RULE_SCOPE]?.length, BUILTIN_COUNT);
  });

  it('编辑内置条目：允许改 text（置 edited=true），跳过配额', () => {
    const config = makeConfig();
    const updated = updateHumanRule(config, def.id, { text: '我改过的内置规则' }, 'user:1');
    assert.equal(updated.text, '我改过的内置规则');
    assert.equal(updated.edited, true);
    assert.equal(updated.expiresAt, null);
    assert.equal(updated.builtin, true);
  });

  it('恢复默认：文案回到代码默认、edited=false；不改启停', () => {
    const config = makeConfig();
    setBuiltinRuleEnabled(config, def.id, false, 'user:1');
    updateHumanRule(config, def.id, { text: '我改过的内置规则' }, 'user:1');
    const restored = resetBuiltinRule(config, def.id, 'user:1');
    assert.equal(restored.text, def.text);
    assert.equal(restored.edited, false);
    assert.equal(restored.enabled, false, '恢复默认不改启停');
  });

  it('删除内置条目被拒绝（RULE_BUILTIN_LOCKED）', () => {
    const config = makeConfig();
    assert.throws(
      () => deleteRule(config, def.id, 'user:1'),
      (err: unknown) => err instanceof RulesError && err.code === 'RULE_BUILTIN_LOCKED',
    );
    // 记录仍在
    assert.ok(readRules(config).rules.some((r) => r.id === def.id));
  });

  it('启停不得重置 edited：编辑→禁用→读回仍是用户文案', () => {
    const config = makeConfig();
    updateHumanRule(config, def.id, { text: '用户改过的内置文案' }, 'user:1');
    // 启停只改 enabled；若顺带把 edited 抹成 false，下次读时补齐会用默认文案覆盖用户内容
    setBuiltinRuleEnabled(config, def.id, false, 'user:1');
    const afterDisable = readRules(config).rules.find((r) => r.id === def.id)!;
    assert.equal(afterDisable.edited, true, '禁用不得清掉 edited 标记');
    assert.equal(afterDisable.text, '用户改过的内置文案', '禁用不得覆盖用户文案');

    setBuiltinRuleEnabled(config, def.id, true, 'user:1');
    const afterEnable = readRules(config).rules.find((r) => r.id === def.id)!;
    assert.equal(afterEnable.edited, true);
    assert.equal(afterEnable.text, '用户改过的内置文案');
  });

  it('截断跳过大条后继续装小条（内置排除依赖 continue 语义）', () => {
    const config = makeConfig();
    // 大条在前、小条在后：break 语义会一条不剩，continue 语义应保留小条
    createHumanRule(config, { scope: 's', text: '大'.repeat(150), expiresAt: null, createdBy: 'user:1' });
    createHumanRule(config, { scope: 's', text: '小条', expiresAt: null, createdBy: 'user:1' });

    const loaded = loadRulesForScopes(config, ['s'], { maxChars: 100 });
    const kept = loaded.byScope.s ?? [];
    assert.equal(kept.length, 1, '超预算的大条被跳过，小条仍应注入');
    assert.equal(kept[0]!.text, '小条');
    assert.equal(loaded.truncated, 1, 'truncated 计被跳过的条数');
    assert.equal(loaded.chars, 2);
  });

  it('非内置规则不能启停 / 恢复默认', () => {
    const config = makeConfig();
    const human = createHumanRule(config, { scope: 's', text: '人工规则', expiresAt: null, createdBy: 'user:1' });
    assert.throws(
      () => setBuiltinRuleEnabled(config, human.id, false, 'user:1'),
      (err: unknown) => err instanceof RulesError && err.code === 'RULE_BUILTIN_LOCKED',
    );
    assert.throws(
      () => resetBuiltinRule(config, human.id, 'user:1'),
      (err: unknown) => err instanceof RulesError && err.code === 'RULE_BUILTIN_LOCKED',
    );
  });

  it('内置条目不计入用户人工配额（全局配额仍可写满 2000 字）', () => {
    const config = makeConfig();
    for (let i = 0; i < 10; i += 1) {
      createHumanRule(config, {
        scope: GLOBAL_RULE_SCOPE,
        text: `全${String(i).padStart(3, '0')}${'x'.repeat(196)}`,
        expiresAt: null,
        createdBy: 'user:1',
      });
    }
    assert.throws(
      () => createHumanRule(config, { scope: GLOBAL_RULE_SCOPE, text: '多一条', expiresAt: null, createdBy: 'user:1' }),
      (err: unknown) => err instanceof RulesError && err.code === 'RULE_SCOPE_QUOTA',
    );
  });
});
