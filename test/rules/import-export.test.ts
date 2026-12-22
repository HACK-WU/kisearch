/**
 * S-05 导入导出单测
 *
 * 覆盖：导出过滤、合并去重、覆盖语义、AI 跳过、过期/孤儿计数、配额、整单事务。
 * 运行：node scripts/run-tests.mjs test/rules/import-export.test.ts
 */

import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import type { KiConfig } from '../../src/lib/config.js';
import {
  applyImport,
  buildExportPackage,
  MAX_PACKAGE_RULES,
  planImport,
} from '../../src/lib/rules/import-export.js';
import { addAiRule, createHumanRule, setBuiltinRuleEnabled, updateHumanRule } from '../../src/lib/rules/lifecycle.js';
import { readRules, withRulesLock, writeRules } from '../../src/lib/rules/store.js';
import { BUILTIN_RULES } from '../../src/lib/rules/builtin.js';
import { RulesError, type RuleRecord } from '../../src/lib/rules/types.js';

let root = '';
let config: KiConfig;

before(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'ki-rules-ie-'));
  const kbDir = path.join(root, 'kb');
  for (const s of ['alpha', 'beta']) {
    fs.mkdirSync(path.join(kbDir, s), { recursive: true });
    fs.writeFileSync(path.join(kbDir, s, 'relations-cache.json'), '{}', 'utf8');
  }
  const configPath = path.join(root, 'config.yaml');
  fs.writeFileSync(configPath, JSON.stringify({ dataDir: kbDir, chatDir: path.join(root, 'chat') }), 'utf8');
  process.env.KI_CONFIG_PATH = configPath;
  fs.writeFileSync(path.join(root, 'views.json'), JSON.stringify({
    version: 2,
    views: { authView: { id: 'v_ie', members: ['alpha'], revision: 0 } },
  }), 'utf8');
  config = { dataDir: kbDir, chatDir: path.join(root, 'chat'), _configPath: configPath } as KiConfig;
});

after(() => {
  delete process.env.KI_CONFIG_PATH;
  fs.rmSync(root, { recursive: true, force: true });
});

function makeConfigWithChat(chat: string): KiConfig {
  return { ...config, chatDir: path.join(root, chat) } as KiConfig;
}

function pkg(rules: unknown[]): unknown {
  return { version: 1, exportedAt: new Date().toISOString(), rules };
}

function item(scope: string, text: string, over: Record<string, unknown> = {}): Record<string, unknown> {
  return { scope, text, source: 'human', expiresAt: null, createdAt: new Date().toISOString(), ...over };
}

describe('S-05 导入导出', () => {
  it('导出按 scope 过滤，AI 可选', () => {
    createHumanRule(config, { scope: 'alpha', text: 'alpha 人工', expiresAt: null, createdBy: 'user:1' });
    createHumanRule(config, { scope: 'beta', text: 'beta 人工', expiresAt: null, createdBy: 'user:1' });
    addAiRule(config, { scope: 'alpha', text: 'alpha AI', createdBy: 'token:1' });

    const humanOnly = buildExportPackage(config, { scopes: ['alpha'], includeAi: false });
    assert.equal(humanOnly.rules.length, 1);
    assert.equal(humanOnly.rules[0]!.source, 'human');

    const withAi = buildExportPackage(config, { scopes: ['alpha'], includeAi: true });
    assert.equal(withAi.rules.length, 2);

    const all = buildExportPackage(config, { scopes: null, includeAi: false });
    assert.equal(all.rules.length, 2);
    assert.equal(all.version, 1);
    assert.equal(all.generator, 'kisearch/ai-rules');
    assert.equal(Object.prototype.hasOwnProperty.call(all.rules[0]!, 'id'), false);
  });

  it('合并导入：去重 / 跳过 AI / 过期与孤儿计数', () => {
    const beforeCount = readRules(config).rules.length;
    const plan = planImport(config, pkg([
      item('alpha', 'alpha 人工'), // 已存在 → 跳过
      item('alpha', '新的合并规则'),
      item('alpha', 'AI 规则', { source: 'ai' }),
      item('beta', '已过期规则', { expiresAt: '2026-01-01T00:00:00.000Z' }),
      item('legacy', '孤儿规则'),
    ]), 'merge', new Date('2026-11-27T12:00:00.000Z'));

    assert.equal(plan.result.imported, 3);
    assert.equal(plan.result.skippedDuplicate, 1);
    assert.equal(plan.result.skippedAi, 1);
    assert.equal(plan.result.expired, 1);
    assert.deepEqual(plan.result.orphanScopes, [{ scope: 'legacy', count: 1 }]);
    assert.equal(plan.nextFile.rules.length, beforeCount + 3);
    assert.equal(plan.nextFile.rules.some((r) => r.source === 'ai' && r.text === 'AI 规则'), false);
  });

  it('apply 幂等：第二次全部跳过', () => {
    const packageRules = [item('beta', '只导一次')];
    const first = applyImport(config, pkg(packageRules), 'merge');
    assert.equal(first.imported, 1);

    const second = applyImport(config, pkg(packageRules), 'merge');
    assert.equal(second.imported, 0);
    assert.equal(second.skippedDuplicate, 1);
  });

  it('覆盖模式：只清包内 scope 的人工规则，AI 保留', () => {
    const alphaAi = addAiRule(config, { scope: 'alpha', text: '覆盖测试 AI', createdBy: 'token:1' });
    applyImport(config, pkg([item('alpha', '覆盖后的规则')]), 'replace');

    const rules = readRules(config).rules.filter((r) => r.scope === 'alpha');
    const human = rules.filter((r) => r.source === 'human');
    assert.equal(human.length, 1);
    assert.equal(human[0]!.text, '覆盖后的规则');
    assert.ok(rules.some((r) => r.id === alphaAi.rule.id), 'AI 规则不应被覆盖清掉');
  });

  it('超过 500 条人工规则可导出并 round-trip 到新库', () => {
    const source = makeConfigWithChat('chat-large-a');
    const target = makeConfigWithChat('chat-large-b');
    const rules = Array.from({ length: 600 }, (_, i) => item(
      i % 2 === 0 ? 'alpha' : 'beta',
      `r${i}`,
    ));

    assert.equal(applyImport(source, pkg(rules), 'merge').imported, 600);

    const exported = buildExportPackage(source, { scopes: null, includeAi: false });
    assert.equal(exported.rules.length, 600);

    assert.equal(applyImport(target, exported, 'merge').imported, 600);
    assert.equal(readRules(target).rules.filter((r) => !r.builtin).length, 600);
    assert.equal(readRules(target).rules.filter((r) => r.builtin).length, BUILTIN_RULES.length);
  });

  it('导出超过单包条数上限时拒绝', () => {
    const config = makeConfigWithChat('chat-export-large');
    const rules: RuleRecord[] = Array.from({ length: MAX_PACKAGE_RULES + 1 }, (_, i) => ({
      id: `r_export_${i}`,
      scope: 'alpha',
      text: `x${i}`,
      source: 'human',
      expiresAt: null,
      createdAt: '2026-11-01T00:00:00.000Z',
      updatedAt: '2026-11-01T00:00:00.000Z',
      createdBy: 'user:test',
    }));
    withRulesLock(config, () => writeRules(config, { version: 1, rules }));

    assert.throws(
      () => buildExportPackage(config, { scopes: null, includeAi: false }),
      (err: unknown) => err instanceof RulesError && err.code === 'RULES_EXPORT_TOO_LARGE',
    );
  });

  it('配额 / 版本 / 条数 / 空包 / 超长文本', () => {
    const many = Array.from({ length: 11 }, (_, i) => item('beta', `${'规'.repeat(196)}${String(i).padStart(4, '0')}`));
    assert.throws(
      () => planImport(config, pkg(many), 'merge'),
      (err: unknown) => err instanceof RulesError && err.code === 'RULES_IMPORT_QUOTA',
    );

    assert.throws(
      () => planImport(config, { version: 2, rules: [] }, 'merge'),
      (err: unknown) => err instanceof RulesError && err.code === 'RULES_IMPORT_INVALID',
    );
    assert.throws(
      () => planImport(config, pkg([]), 'merge'),
      (err: unknown) => err instanceof RulesError && err.code === 'RULES_IMPORT_EMPTY',
    );
    assert.throws(
      () => planImport(
        config,
        pkg(Array.from({ length: MAX_PACKAGE_RULES + 1 }, () => item('beta', 'x'))),
        'merge',
      ),
      (err: unknown) => err instanceof RulesError && err.code === 'RULES_IMPORT_TOO_LARGE',
    );
    assert.throws(
      () => planImport(config, pkg([item('beta', 'x'.repeat(201))]), 'merge'),
      (err: unknown) => err instanceof RulesError && err.code === 'RULE_TEXT_INVALID',
    );
    assert.throws(
      () => planImport(config, pkg([item('authView', '视图规则')]), 'merge'),
      (err: unknown) => err instanceof RulesError && err.code === 'RULES_IMPORT_INVALID',
    );
  });

  it('内置规则：导出包不含内置条目；replace 导入保留内置的启停与改动', () => {
    const cfg = makeConfigWithChat('chat-builtin-protect');
    const exported = buildExportPackage(cfg, { scopes: null, includeAi: true });
    assert.equal(exported.rules.some((r) => r.text === BUILTIN_RULES[0]!.text), false, '导出不应含内置条目');

    /*
     * 先把内置条目改成「禁用 + 已修改」再 replace：
     * 只断言「内置条数仍为 10」是**假守护** —— 读时补齐会把被清掉的内置按默认补回来，
     * 条数恒成立，真正会丢的是用户设置的 enabled=false 与改过的文案。
     */
    const def = BUILTIN_RULES[0]!;
    setBuiltinRuleEnabled(cfg, def.id, false, 'user:1');
    updateHumanRule(cfg, def.id, { text: '用户改过的内置文案' }, 'user:1');

    const res = applyImport(cfg, pkg([item('__global__', '用户手写的全局规则')]), 'replace');
    assert.equal(res.imported, 1);
    const rules = readRules(cfg).rules;
    assert.equal(rules.filter((r) => r.builtin === true).length, BUILTIN_RULES.length, '内置条目不应被 replace 清掉');
    const mine = rules.find((r) => r.id === def.id)!;
    assert.equal(mine.enabled, false, 'replace 不得重置内置的禁用状态');
    assert.equal(mine.edited, true, 'replace 不得清掉 edited 标记');
    assert.equal(mine.text, '用户改过的内置文案', 'replace 不得覆盖用户改过的内置文案');
    assert.ok(rules.some((r) => r.scope === '__global__' && r.builtin !== true && r.text === '用户手写的全局规则'));
  });

  it('内置规则：同 scope 同文本的导入不被内置当成重复跳过', () => {
    const cfg = makeConfigWithChat('chat-builtin-dedupe');
    // 必须用 __global__（内置所在 scope）：用别的库时 key 含 scope 本就不同，测不到该过滤
    const res = planImport(cfg, pkg([item('__global__', BUILTIN_RULES[0]!.text)]), 'merge');
    assert.equal(res.result.skippedDuplicate, 0, '内置条目不参与去重集合');
    assert.equal(res.result.imported, 1);
  });
});
