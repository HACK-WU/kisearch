/**
 * B1 · scopeLinks 归一化（REQ-20261201-002 · S-01 §3.2）
 *
 * 核心不变量：**单条非法只影响该条，绝不触发"整份回退默认"**。
 * 为什么这条最重要：`readPromptConfig` 的既有语义是「任一 issue → 整份回退默认」，
 * 若这些校验走 issues 通道，用户手改坏一条关联就会把提示词 / skill / 工具开关
 * 一起打回默认值 —— 那是比"少一条关联"严重得多的损失。
 *
 * 运行：`npx jiti test/chat/scope-links-normalize.test.ts`
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  normalizePromptConfig,
  SCOPE_LINKS_DESC_MAX_CHARS,
  SCOPE_LINKS_LIMIT,
} from '../../src/lib/chat/prompt-config.js';

/**
 * 以 `analysisSoft: true`（读取路径的实际口径）归一化一段 scopeLinks。
 * 返回 `{ links, issues, softNotes }` —— issues 必须恒为空数组。
 */
function normalize(raw: unknown): {
  links: Array<{ from: string; to: string; description: string; at: string }> | undefined;
  issues: Array<{ path: string; message: string }>;
  softNotes: string[];
} {
  const issues: Array<{ path: string; message: string }> = [];
  const softNotes: string[] = [];
  const out = normalizePromptConfig({ analysis: { scopeLinks: raw } }, issues, {
    analysisSoft: true,
    softNotes,
  });
  return { links: out.analysis?.scopeLinks, issues, softNotes };
}

describe('B1 · scopeLinks 归一化 · 正常路径', () => {
  it('合法 2 条原样保留（at 归一为 ISO）', () => {
    const r = normalize([
      { from: 'a', to: 'b', description: '描述1', at: '2026-12-02T00:00:00Z' },
      { from: 'a', to: 'c', description: '描述2', at: '2026-12-02T00:00:00Z' },
    ]);
    assert.equal(r.issues.length, 0);
    assert.equal(r.softNotes.length, 0);
    assert.equal(r.links?.length, 2);
    assert.equal(r.links?.[0]?.at, '2026-12-02T00:00:00.000Z');
  });

  it('未配置 → 不产生该键（不等于空数组）', () => {
    const issues: Array<{ path: string; message: string }> = [];
    const out = normalizePromptConfig({ analysis: {} }, issues, { analysisSoft: true, softNotes: [] });
    assert.equal(out.analysis?.scopeLinks, undefined);
    assert.equal(issues.length, 0);
  });

  it('空数组 → 保留为空数组', () => {
    const r = normalize([]);
    assert.deepEqual(r.links, []);
    assert.equal(r.issues.length, 0);
  });
});

describe('B1 · scopeLinks 归一化 · 单条被丢弃（走 failField，仍不进 issues）', () => {
  const dropCases: Array<{ name: string; link: unknown; match: RegExp }> = [
    { name: '自关联', link: { from: 'a', to: 'a', description: 'x' }, match: /不能关联自己/ },
    { name: '描述为空', link: { from: 'a', to: 'b', description: '  ' }, match: /描述不能为空/ },
    { name: '描述缺失', link: { from: 'a', to: 'b' }, match: /描述不能为空/ },
    { name: 'from 缺失', link: { to: 'b', description: 'x' }, match: /都必须是非空字符串/ },
    { name: '非法库名', link: { from: 'a', to: '../etc', description: 'x' }, match: /不是合法库名/ },
    { name: '原型污染键', link: { from: '__proto__', to: 'b', description: 'x' }, match: /保留键/ },
    { name: '非对象条目', link: 'not-an-object', match: /应为对象/ },
  ];

  for (const c of dropCases) {
    it(`${c.name} → 丢弃该条，issues 仍为空`, () => {
      const r = normalize([c.link]);
      assert.equal(r.issues.length, 0, '绝不能进 issues（否则整份回退默认）');
      assert.equal(r.links?.length, 0);
      assert.equal(r.softNotes.length, 1);
      assert.match(r.softNotes[0] ?? '', c.match);
      assert.match(r.softNotes[0] ?? '', /已忽略该项/, '真正丢弃时才说"已忽略该项"');
    });
  }

  it('一条坏的不影响同批其它条', () => {
    const r = normalize([
      { from: 'a', to: 'b', description: '好的' },
      { from: 'a', to: 'a', description: '自关联坏的' },
      { from: 'a', to: 'c', description: '也是好的' },
    ]);
    assert.equal(r.links?.length, 2);
    assert.deepEqual(r.links?.map((l) => l.to), ['b', 'c']);
  });
});

describe('B1 · scopeLinks 归一化 · 保留但修正（走 noteField）', () => {
  it('描述超长 → 截断补 …，**关联本身保留**，提示不说"已忽略"', () => {
    const long = 'x'.repeat(SCOPE_LINKS_DESC_MAX_CHARS + 50);
    const r = normalize([{ from: 'a', to: 'b', description: long }]);
    assert.equal(r.links?.length, 1, '关联必须保留 —— 用户本意是留这条');
    const desc = r.links![0]!.description;
    assert.equal([...desc].length, SCOPE_LINKS_DESC_MAX_CHARS + 1, '120 字 + 省略号');
    assert.ok(desc.endsWith('…'));
    assert.equal(r.softNotes.length, 1);
    assert.match(r.softNotes[0] ?? '', /已截断/);
    assert.doesNotMatch(r.softNotes[0] ?? '', /已忽略该项/, '保留的项不能说"已忽略"');
  });

  it('重复 (from,to) → 后者覆盖前者，关联仍生效', () => {
    const r = normalize([
      { from: 'a', to: 'b', description: '旧描述' },
      { from: 'a', to: 'b', description: '新描述' },
    ]);
    assert.equal(r.links?.length, 1);
    assert.equal(r.links?.[0]?.description, '新描述', '用户删了再加应看到新内容');
    assert.match(r.softNotes[0] ?? '', /覆盖/);
    assert.doesNotMatch(r.softNotes[0] ?? '', /已忽略该项/);
  });

  it('at 非法 → 补当前时间，不报错不丢弃', () => {
    const r = normalize([{ from: 'a', to: 'b', description: 'x', at: 'not-a-date' }]);
    assert.equal(r.links?.length, 1);
    assert.ok(Number.isFinite(Date.parse(r.links![0]!.at)));
    assert.equal(r.softNotes.length, 0, 'at 是纯元数据，补值不该打扰用户');
  });
});

describe('B1 · scopeLinks 归一化 · 整段非法', () => {
  it('非数组（对象）→ 整段忽略，issues 仍为空', () => {
    const r = normalize({ not: 'array' });
    assert.equal(r.issues.length, 0);
    assert.equal(r.links, undefined);
    assert.match(r.softNotes[0] ?? '', /应为数组/);
  });

  it('超过配置级硬上限 → 多余的被丢弃并提示', () => {
    const many = Array.from({ length: SCOPE_LINKS_LIMIT + 3 }, (_, i) => ({
      from: 'a',
      to: `s${i}`,
      description: 'x',
    }));
    const r = normalize(many);
    assert.equal(r.links?.length, SCOPE_LINKS_LIMIT);
    assert.ok(r.softNotes.some((n) => /超过上限/.test(n)));
  });
});