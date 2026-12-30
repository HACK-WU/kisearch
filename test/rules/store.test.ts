/**
 * rules/store 单测（S-01）
 *
 * 覆盖：路径派生、缺失文件降级、写读 round-trip、损坏降级、缓存失效、锁重入。
 * 运行：node scripts/run-tests.mjs test/rules
 */

import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import type { KiConfig } from '../../src/lib/config.js';
import { readRules, rulesFilePath, withRulesLock, writeRules } from '../../src/lib/rules/store.js';
import { BUILTIN_RULES } from '../../src/lib/rules/builtin.js';
import { MAX_RULE_CHARS, RulesError, type RuleRecord, type RulesFile } from '../../src/lib/rules/types.js';

const BUILTIN_COUNT = BUILTIN_RULES.length;

/** 非内置规则（断言条数时排除读时补齐的内置规则） */
function userRules(rules: RuleRecord[]): RuleRecord[] {
  return rules.filter((r) => r.builtin !== true);
}

const dirs: string[] = [];

function makeConfig(): KiConfig {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ki-rules-store-'));
  dirs.push(dir);
  return { dataDir: dir, chatDir: path.join(dir, 'chat') } as KiConfig;
}

function makeRule(over: Partial<RuleRecord> = {}): RuleRecord {
  return {
    id: 'r_00000001',
    scope: 'deployment',
    text: '查部署问题优先「部署运维」组',
    source: 'human',
    expiresAt: null,
    createdAt: '2026-11-20T08:00:00.000Z',
    updatedAt: '2026-11-20T08:00:00.000Z',
    createdBy: 'user:test',
    ...over,
  };
}

after(() => {
  for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true });
});

describe('rules/store', () => {
  it('路径落在 chatDir 下', () => {
    const config = makeConfig();
    assert.equal(rulesFilePath(config), path.join(config.chatDir!, 'scope-rules.json'));
  });

  it('文件不存在时返回空规则（读时补齐内置规则）', () => {
    const config = makeConfig();
    const got = readRules(config);
    assert.equal(got.version, 1);
    assert.equal(userRules(got.rules).length, 0);
    assert.equal(got.rules.filter((r) => r.builtin === true).length, BUILTIN_COUNT);
  });

  it('写读 round-trip', () => {
    const config = makeConfig();
    const file: RulesFile = { version: 1, rules: [makeRule()] };
    withRulesLock(config, () => writeRules(config, file));

    const got = readRules(config);
    assert.equal(got.version, 1);
    assert.equal(userRules(got.rules).length, 1);
    assert.equal(userRules(got.rules)[0]!.text, '查部署问题优先「部署运维」组');
  });

  it('损坏文件降级为空，且写路径拒绝覆盖', () => {
    const config = makeConfig();
    const filePath = rulesFilePath(config);
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, '{ not json', 'utf8');

    assert.equal(userRules(readRules(config).rules).length, 0);
    assert.equal(readRules(config).rules.filter((r) => r.builtin === true).length, BUILTIN_COUNT);
    assert.throws(
      () => withRulesLock(config, () => writeRules(config, { version: 1, rules: [] })),
      (err: unknown) => err instanceof RulesError && err.code === 'RULES_CORRUPT',
    );
  });

  it('外部写后缓存失效', () => {
    const config = makeConfig();
    withRulesLock(config, () => writeRules(config, { version: 1, rules: [makeRule()] }));
    assert.equal(userRules(readRules(config).rules).length, 1);

    const filePath = rulesFilePath(config);
    fs.writeFileSync(
      filePath,
      JSON.stringify({ version: 1, rules: [makeRule(), makeRule({ id: 'r_00000002', text: '第二条规则，长度不同' })] }),
      'utf8',
    );

    assert.equal(userRules(readRules(config).rules).length, 2);
  });

  it('同进程锁重入被拒绝', () => {
    const config = makeConfig();
    assert.throws(
      () => withRulesLock(config, () => withRulesLock(config, () => 1)),
      (err: unknown) => err instanceof RulesError && err.code === 'RULES_BUSY',
    );
  });

  it('writeRules 在锁外被拒绝', () => {
    const config = makeConfig();
    assert.throws(
      () => writeRules(config, { version: 1, rules: [] }),
      (err: unknown) => err instanceof RulesError && err.code === 'RULES_BUSY',
    );
  });

  it('单条坏记录被跳过', () => {
    const config = makeConfig();
    const filePath = rulesFilePath(config);
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(
      filePath,
      JSON.stringify({
        version: 1,
        rules: [makeRule(), makeRule({ id: 'r_00000002', text: 'x'.repeat(201) })],
      }),
      'utf8',
    );

    const got = readRules(config);
    assert.equal(userRules(got.rules).length, 1);
    assert.equal(userRules(got.rules)[0]!.id, 'r_00000001');
  });

  it('内置条目正文不超上限（超长会被 isRuleRecord 整条丢弃 → 用户的禁用/改文案被静默重置）', () => {
    // 硬闸门先判（否则被下面的余线吞掉、永远拿不到这条严重文案）：
    // 超过 MAX_RULE_CHARS 的记录会被 isRuleRecord 整条丢弃 → 用户的禁用 / 改文案被静默重置
    const over = BUILTIN_RULES.filter((d) => d.text.length > MAX_RULE_CHARS);
    assert.deepEqual(over.map((d) => `${d.name}:${d.text.length}字`), [], `内置条目必须 ≤${MAX_RULE_CHARS} 字（超长即整条丢弃并重置用户状态）`);
    // 余线：贴线写法下次加个词就掉进上面的硬闸门，所以先在这里拦
    const tight = BUILTIN_RULES.filter((d) => d.text.length > MAX_RULE_CHARS - 10 && d.text.length <= MAX_RULE_CHARS);
    assert.deepEqual(tight.map((d) => `${d.name}:${d.text.length}字`), [], `超出 ${MAX_RULE_CHARS - 10} 字余线：先压缩再加词，不要贴线`);
  });

  it('内置规则读时补齐：默认启用、edited=false、source=human', () => {
    const config = makeConfig();
    const builtins = readRules(config).rules.filter((r) => r.builtin === true);
    assert.equal(builtins.length, BUILTIN_COUNT);
    for (const b of builtins) {
      assert.equal(b.scope, '__global__');
      assert.equal(b.source, 'human');
      assert.equal(b.enabled, true);
      assert.equal(b.edited, false);
    }
  });

  it('内置规则：edited=false 跟随代码默认文案；edited=true 保留用户文案', () => {
    const config = makeConfig();
    const def = BUILTIN_RULES[0]!;
    const filePath = rulesFilePath(config);
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    // 盘上：第一条被改过（edited=true），text 与默认不同 → 保留；其余缺失 → 补齐
    fs.writeFileSync(filePath, JSON.stringify({
      version: 1,
      rules: [{
        ...makeRule(),
        id: def.id,
        scope: '__global__',
        text: '用户改过的文案',
        builtin: true,
        enabled: false,
        edited: true,
      }],
    }), 'utf8');

    const got = readRules(config);
    const mine = got.rules.find((r) => r.id === def.id)!;
    assert.equal(mine.text, '用户改过的文案');
    assert.equal(mine.enabled, false);
    assert.equal(got.rules.filter((r) => r.builtin === true).length, BUILTIN_COUNT);
  });

  it('内置规则：scope / source / expiresAt 由服务端强制归一（防手改绕过不可删）', () => {
    const config = makeConfig();
    const def = BUILTIN_RULES[0]!;
    const filePath = rulesFilePath(config);
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    // 手改成物理库 + AI 来源 + 有期限：三者都会破坏内置语义
    fs.writeFileSync(filePath, JSON.stringify({
      version: 1,
      rules: [{
        ...makeRule(),
        id: def.id,
        scope: 'alpha',
        text: def.text,
        source: 'ai',
        expiresAt: null,
        builtin: true,
      }, {
        ...makeRule(),
        id: BUILTIN_RULES[1]!.id,
        scope: '__global__',
        text: BUILTIN_RULES[1]!.text,
        source: 'human',
        expiresAt: '2030-01-01T00:00:00.000Z',
        builtin: true,
      }],
    }), 'utf8');

    const rules = readRules(config).rules;
    const a = rules.find((r) => r.id === def.id)!;
    assert.equal(a.scope, '__global__', 'scope 必须归一为全局哨兵');
    assert.equal(a.source, 'human', 'source=ai 会让 deleteAiRule 删掉内置条目');
    const b = rules.find((r) => r.id === BUILTIN_RULES[1]!.id)!;
    assert.equal(b.expiresAt, null, '内置条目永久有效，不接受 expiresAt');
  });

  it('内置规则：同 id 重复只保留首条', () => {
    const config = makeConfig();
    const def = BUILTIN_RULES[0]!;
    const filePath = rulesFilePath(config);
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, JSON.stringify({
      version: 1,
      rules: [
        { ...makeRule(), id: def.id, scope: '__global__', text: '第一条', builtin: true, edited: true },
        { ...makeRule(), id: def.id, scope: '__global__', text: '第二条重复', builtin: true, edited: true },
      ],
    }), 'utf8');

    const same = readRules(config).rules.filter((r) => r.id === def.id);
    assert.equal(same.length, 1);
    assert.equal(same[0]!.text, '第一条');
  });

  it('内置规则：坏 edited 值被删除（不留字符串导致 UI 判成「默认」且无法恢复）', () => {
    const config = makeConfig();
    const def = BUILTIN_RULES[0]!;
    const filePath = rulesFilePath(config);
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, JSON.stringify({
      version: 1,
      rules: [{
        ...makeRule(),
        id: def.id,
        scope: '__global__',
        text: '被改过的文案',
        builtin: true,
        edited: 'yes',
      }],
    }), 'utf8');

    const got = readRules(config).rules.find((r) => r.id === def.id)!;
    assert.equal(got.edited, undefined, '非布尔 edited 必须删掉，不能原样保留');
    assert.equal(got.text, '被改过的文案', '坏值不得导致用户文案被默认覆盖');
  });

  it('writeRules 传自建 RulesFile 后，缓存命中仍含内置规则', () => {
    const config = makeConfig();
    withRulesLock(config, () => writeRules(config, { version: 1, rules: [makeRule()] }));
    const got = readRules(config);
    assert.equal(got.rules.filter((r) => r.builtin === true).length, BUILTIN_COUNT);
    assert.equal(userRules(got.rules).length, 1);
  });

  it('内置规则：enabled 非布尔归一为 true', () => {
    const config = makeConfig();
    const def = BUILTIN_RULES[0]!;
    const filePath = rulesFilePath(config);
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, JSON.stringify({
      version: 1,
      rules: [{
        ...makeRule(),
        id: def.id,
        scope: '__global__',
        text: def.text,
        builtin: true,
        enabled: 'yes',
        edited: false,
      }],
    }), 'utf8');

    const got = readRules(config).rules.find((r) => r.id === def.id)!;
    assert.equal(got.enabled, true);
  });
});
