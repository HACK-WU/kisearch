/**
 * S-02 读取面单测
 *
 * 覆盖：搜索规则 payload 开关、external framing、recall 系统提示词注入顺序。
 * 运行：node scripts/run-tests.mjs test/search-rules.test.ts
 */

import { after, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import type { KiConfig } from '../src/lib/config.js';
import { buildRulesPayload, scopesFromSearchResult } from '../src/lib/mcp-tools/rules-payload.js';
import { buildRecallSystemPrompt, type RecallRuntimeCfg } from '../src/lib/recall/recall-prompt.js';
import { createHumanRule } from '../src/lib/rules/lifecycle.js';
import {
  RULES_RETURN_STALE_MS,
  markToolsCalled,
  resetRulesReturnPolicy,
  shouldReturnRules,
} from '../src/lib/rules/return-policy.js';
import { expandViewMembers } from '../src/lib/scope-view.js';
import { BUILTIN_RULES, buildRulesBlock } from '../src/lib/rules/index.js';

const BUILTIN_COUNT = BUILTIN_RULES.length;
const dirs: string[] = [];

function makeConfig(): KiConfig {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ki-rules-s02-'));
  dirs.push(dir);
  return { dataDir: dir, chatDir: path.join(dir, 'chat') } as KiConfig;
}

after(() => {
  for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true });
});

describe('S-02 读取面', () => {
  it('ki_search rules：有规则时返回文本/计数；空 scope 时 undefined', () => {
    const config = makeConfig();
    createHumanRule(config, {
      scope: 'deployment',
      text: '查部署问题优先「部署运维」组',
      expiresAt: null,
      createdBy: 'user:1',
    });

    const on = buildRulesPayload(config, ['deployment']);
    assert.ok(on);
    // 1 条库规则 + 读时补齐的内置规则（__global__）
    assert.equal(on!.count, 1 + BUILTIN_COUNT);
    assert.equal(on!.truncated, 0);
    assert.match(on!.text, /查部署问题优先/);
    assert.match(on!.text, /供你调整检索行为/);

    assert.equal(buildRulesPayload(config, []), undefined);
  });

  it('external 与 internal 的 framing 不同', () => {
    const rule = {
      id: 'r_1', scope: 's', text: '规则正文', source: 'human' as const,
      expiresAt: null, createdAt: '2026-11-27T00:00:00.000Z',
      updatedAt: '2026-11-27T00:00:00.000Z', createdBy: 'user:1',
    };
    const loaded = { byScope: { s: [rule] }, total: 1, truncated: 0, chars: 4 };

    const internal = buildRulesBlock(loaded, { audience: 'internal' });
    const external = buildRulesBlock(loaded, { audience: 'external' });
    assert.match(internal, /与输出格式冲突/);
    assert.match(external, /供你调整检索行为/);
    assert.doesNotMatch(external, /与输出格式冲突/);
  });

  it('旧规则带换行时渲染仍为单行', () => {
    const rule = {
      id: 'r_2', scope: 's', text: '第一行\n第二行', source: 'human' as const,
      expiresAt: null, createdAt: '2026-11-27T00:00:00.000Z',
      updatedAt: '2026-11-27T00:00:00.000Z', createdBy: 'user:1',
    };
    const block = buildRulesBlock({ byScope: { s: [rule] }, total: 1, truncated: 0, chars: 7 });
    assert.match(block, /- 第一行 第二行/);
    assert.doesNotMatch(block, /\n第二行/);
  });

  it('全局规则随任一 scope 的 payload 返回，且排在库规则之前', () => {
    const config = makeConfig();
    createHumanRule(config, {
      scope: '__global__', text: '全局交付约定', expiresAt: null, createdBy: 'user:1',
    });
    createHumanRule(config, {
      scope: 'deployment', text: '库内约定', expiresAt: null, createdBy: 'user:1',
    });

    const payload = buildRulesPayload(config, ['deployment']);
    assert.ok(payload);
    // 1 条用户全局 + 1 条库规则 + 读时补齐的内置规则
    assert.equal(payload!.count, 2 + BUILTIN_COUNT);
    assert.match(payload!.text, /全局交付约定/);
    assert.match(payload!.text, /库内约定/);
    // 全局段在前
    assert.ok(
      payload!.text.indexOf('全局规则（所有知识库）') < payload!.text.indexOf('### deployment'),
      '全局段应排在库段之前',
    );
  });

  it('内置规则：MCP rules 载荷里出现内置条目的默认正文', () => {
    const config = makeConfig();
    const payload = buildRulesPayload(config, ['deployment']);
    assert.ok(payload);
    for (const def of BUILTIN_RULES) {
      assert.ok(payload!.text.includes(def.text), `rules.text 应含内置规则：${def.name}`);
    }
  });

  it('内置规则禁用后：MCP rules 载荷里不再出现该条', () => {
    const config = makeConfig();
    const def = BUILTIN_RULES[0]!;
    // 通过写盘置 enabled=false（模拟页面启停）
    const filePath = path.join(config.chatDir!, 'scope-rules.json');
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, JSON.stringify({
      version: 1,
      rules: [{
        id: def.id, scope: '__global__', text: def.text, name: def.name, source: 'human',
        expiresAt: null, createdAt: '1970-01-01T00:00:00.000Z', updatedAt: '1970-01-01T00:00:00.000Z',
        createdBy: 'system', builtin: true, enabled: false, edited: false,
      }],
    }), 'utf8');

    const payload = buildRulesPayload(config, ['deployment']);
    assert.ok(payload);
    assert.equal(payload!.text.includes(def.text), false, '禁用后不应注入该内置规则');
    assert.ok(payload!.text.includes(BUILTIN_RULES[1]!.text), '其余内置规则照常注入');
  });

  it('recall 系统提示词顺序：prompt → skill → rules → scopeNote → 预算', () => {
    const cfg: RecallRuntimeCfg = {
      prompt: 'BASE_PROMPT',
      tools: {},
      maxRounds: 3,
      toolResponseChars: 1000,
      maxToolCalls: 5,
      skills: [{ id: 's1', name: 'SKILL_ONE', content: 'SKILL_BODY', enabled: true }],
      rulesBlock: 'RULES_BLOCK',
      scopeNote: 'SCOPE_NOTE',
    };
    const prompt = buildRecallSystemPrompt(cfg);

    const iPrompt = prompt.indexOf('BASE_PROMPT');
    const iSkill = prompt.indexOf('SKILL_ONE');
    const iRules = prompt.indexOf('RULES_BLOCK');
    const iScope = prompt.indexOf('SCOPE_NOTE');
    const iBudget = prompt.indexOf('工具调用预算');

    assert.ok(iPrompt >= 0 && iSkill > iPrompt && iRules > iSkill && iScope > iRules && iBudget > iScope);
  });

  it('rulesBlock 为空时不插入空段', () => {
    const cfg: RecallRuntimeCfg = {
      prompt: 'BASE_PROMPT',
      tools: {},
      maxRounds: 3,
      toolResponseChars: 1000,
      skills: [],
    };
    const prompt = buildRecallSystemPrompt(cfg);
    assert.doesNotMatch(prompt, /## 项目规则/);
  });
});

describe('规则随响应返回的 10 分钟兜底（return-policy）', () => {
  beforeEach(() => resetRulesReturnPolicy());

  it('无记录 → 视为已过期，显式 false 也返回', () => {
    assert.equal(shouldReturnRules(['a'], false, 1_000), true);
    assert.equal(shouldReturnRules(['a'], true, 1_000), true);
  });

  it('恰好 10 分钟不算「超过」；10 分钟内按开关', () => {
    markToolsCalled(['a'], 1_000);
    assert.equal(shouldReturnRules(['a'], false, 1_000 + RULES_RETURN_STALE_MS), false);
    assert.equal(shouldReturnRules(['a'], true, 1_000 + 1), true);
  });

  it('超过 10 分钟 → 忽略开关自动返回', () => {
    markToolsCalled(['a'], 1_000);
    assert.equal(shouldReturnRules(['a'], false, 1_000 + RULES_RETURN_STALE_MS + 1), true);
  });

  it('多 scope：任一过期即返回全部', () => {
    markToolsCalled(['a', 'b'], 1_000);
    markToolsCalled(['b'], 1_000 + RULES_RETURN_STALE_MS);
    assert.equal(shouldReturnRules(['a', 'b'], false, 1_000 + RULES_RETURN_STALE_MS + 1), true);
  });

  it('成功调用即刷新（即使本次没返回规则）', () => {
    markToolsCalled(['a'], 1_000);
    assert.equal(shouldReturnRules(['a'], false, 1_000 + RULES_RETURN_STALE_MS + 1), true);
    markToolsCalled(['a'], 1_000 + RULES_RETURN_STALE_MS + 1);
    assert.equal(shouldReturnRules(['a'], false, 1_000 + RULES_RETURN_STALE_MS + 2), false);
  });

  it('空 scope → 永不返回（显式 true 也不行）', () => {
    assert.equal(shouldReturnRules([], true, 1_000), false);
  });
});

describe('expandViewMembers（规则按物理库加载）', () => {
  it('视图展开为成员库并去重；非视图原样保留', () => {
    const views = { v: { members: ['a', 'b'] } } as unknown as Parameters<typeof expandViewMembers>[0];
    assert.deepEqual(expandViewMembers(views, ['v', 'c', 'a']), ['a', 'b', 'c']);
  });

  it('空成员视图按原名保留（不静默丢弃）', () => {
    const views = { empty: { members: [] } } as unknown as Parameters<typeof expandViewMembers>[0];
    assert.deepEqual(expandViewMembers(views, ['empty']), ['empty']);
  });
});

describe('scopesFromSearchResult（单库响应没有 scopes 字段）', () => {
  it('单库：回退到 scope', () => {
    assert.deepEqual(scopesFromSearchResult({ ok: true, scope: 'kb-a' }), ['kb-a']);
  });

  it('多库 / 视图：优先用 scopes', () => {
    assert.deepEqual(
      scopesFromSearchResult({ ok: true, scope: 'kb-a,kb-b', scopes: ['kb-a', 'kb-b'] }),
      ['kb-a', 'kb-b'],
    );
  });

  it('都没有 → 空数组（不返回规则）', () => {
    assert.deepEqual(scopesFromSearchResult({ ok: true }), []);
  });
});
