/**
 * B1 · 关联解析内核（REQ-20261201-002 · S-01）
 *
 * 验的是 `resolveScopeLinks` 的 6 步算法与 `renderScopeLinksBlock` 的渲染契约。
 * 全部用 `deps` 注入，不碰真实 `prompt-config.json` / `views.json`。
 *
 * 运行：`npx jiti test/scope-links.test.ts`
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  resolveScopeLinks,
  renderScopeLinksBlock,
  SCOPE_LINKS_INJECT_MAX,
} from '../src/lib/scope-links.js';
import type { ScopeLink } from '../src/lib/chat/prompt-config.js';
import type { KiConfig } from '../src/lib/config.js';

/** 解析不需要真实 config（全部走 deps 注入），给个占位对象即可 */
const FAKE_CFG = {} as KiConfig;

const mkLink = (from: string, to: string, description = '默认描述', at = '2026-12-02T00:00:00.000Z'): ScopeLink =>
  ({ from, to, description, at });

function run(opts: {
  effectiveScopes: string[];
  scopeLinks: ScopeLink[];
  authScopes?: string[] | null;
  scopes?: string[];
  views?: Record<string, { members: readonly string[] }>;
  maxInject?: number;
}) {
  return resolveScopeLinks({
    config: FAKE_CFG,
    effectiveScopes: opts.effectiveScopes,
    authScopes: opts.authScopes === undefined ? null : opts.authScopes,
    ...(opts.maxInject !== undefined ? { maxInject: opts.maxInject } : {}),
    deps: {
      listScopes: () => opts.scopes ?? ['a', 'b', 'c'],
      listViews: () => opts.views ?? {},
      scopeLinks: opts.scopeLinks,
    },
  });
}

describe('B1 · 出边过滤（只取 from ∈ effectiveScopes）', () => {
  it('单库：只返回自己作为 from 的边', () => {
    const r = run({
      effectiveScopes: ['a'],
      scopeLinks: [mkLink('a', 'b'), mkLink('c', 'b', '别人的边')],
    });
    assert.equal(r.links.length, 1);
    assert.equal(r.links[0]?.to, 'b');
  });

  it('视图会话：成员的出边**全部**并集注入', () => {
    const r = run({
      effectiveScopes: ['m1', 'm2'],
      scopes: ['m1', 'm2', 'x', 'y'],
      scopeLinks: [mkLink('m1', 'x'), mkLink('m2', 'y')],
    });
    assert.deepEqual(r.links.map((l) => l.to).sort(), ['x', 'y']);
  });

  it('无出边 → 空结果，渲染为空串（调用方据此整段跳过）', () => {
    const r = run({ effectiveScopes: ['a'], scopeLinks: [mkLink('b', 'c')] });
    assert.equal(r.links.length, 0);
    assert.equal(renderScopeLinksBlock(r), '');
  });

  it('effectiveScopes 为空 → 直接空结果', () => {
    const r = run({ effectiveScopes: [], scopeLinks: [mkLink('a', 'b')] });
    assert.equal(r.links.length, 0);
  });
});

describe('B1 · 同一目标库的描述合并（视图多成员场景）', () => {
  it('m1 与 m2 都关联 x → 合并成一条，两条描述都在', () => {
    const r = run({
      effectiveScopes: ['m1', 'm2'],
      scopes: ['m1', 'm2', 'x'],
      scopeLinks: [mkLink('m1', 'x', '来自 m1 的理由'), mkLink('m2', 'x', '来自 m2 的理由')],
    });
    assert.equal(r.links.length, 1, '同一 to 只能出现一次，否则模型会重复查');
    assert.equal(r.links[0]?.to, 'x');
    assert.deepEqual(r.links[0]?.descriptions, ['来自 m1 的理由', '来自 m2 的理由']);
  });

  it('合并后的描述在渲染时用「；」连接，仍是一行', () => {
    const r = run({
      effectiveScopes: ['m1', 'm2'],
      scopes: ['m1', 'm2', 'x'],
      scopeLinks: [mkLink('m1', 'x', '理由一'), mkLink('m2', 'x', '理由二')],
    });
    const text = renderScopeLinksBlock(r);
    assert.match(text, /- x：理由一；理由二/);
  });
});

describe('B1 · 失效剔除（不存在 / 是视图）', () => {
  it('目标库不存在 → invalid{missing}，不进 links', () => {
    const r = run({
      effectiveScopes: ['a'],
      scopeLinks: [mkLink('a', 'ghost')],
    });
    assert.equal(r.links.length, 0);
    assert.deepEqual(r.invalid, [{ to: 'ghost', reason: 'missing' }]);
  });

  it('目标库是视图 → invalid{is-view}，不进 links', () => {
    const r = run({
      effectiveScopes: ['a'],
      views: { 'my-view': { members: ['b'] } },
      scopeLinks: [mkLink('a', 'my-view')],
    });
    assert.equal(r.links.length, 0);
    assert.deepEqual(r.invalid, [{ to: 'my-view', reason: 'is-view' }]);
  });

  it('「是视图」判定**先于**授权判定：授权的视图名也不放行', () => {
    // authScopes 里含 all → 若先判授权会放行；正确行为仍是剔除
    const r = run({
      effectiveScopes: ['a'],
      authScopes: ['all'],
      views: { 'my-view': { members: ['b'] } },
      scopeLinks: [mkLink('a', 'my-view')],
    });
    assert.equal(r.links.length, 0);
    assert.equal(r.invalid[0]?.reason, 'is-view');
  });
});

describe('B1 · 鉴权剔除', () => {
  it('目标库无权 → forbidden，且**不进** links', () => {
    const r = run({
      effectiveScopes: ['a'],
      authScopes: ['a'],
      scopeLinks: [mkLink('a', 'b')],
    });
    assert.equal(r.links.length, 0);
    assert.deepEqual(r.forbidden, ['b']);
  });

  it('authScopes 为 null（本机不限权）→ 全部放行', () => {
    const r = run({
      effectiveScopes: ['a'],
      authScopes: null,
      scopeLinks: [mkLink('a', 'b'), mkLink('a', 'c')],
    });
    assert.equal(r.links.length, 2);
    assert.equal(r.forbidden.length, 0);
  });

  it('authScopes 含 all → 通配放行', () => {
    const r = run({
      effectiveScopes: ['a'],
      authScopes: ['all'],
      scopeLinks: [mkLink('a', 'b')],
    });
    assert.equal(r.links.length, 1);
  });
});

describe('B1 · 排序与截断', () => {
  it('按 to 字典序排序（稳定输出）', () => {
    const r = run({
      effectiveScopes: ['a'],
      scopes: ['a', 'z', 'm', 'b'],
      scopeLinks: [mkLink('a', 'z'), mkLink('a', 'm'), mkLink('a', 'b')],
    });
    assert.deepEqual(r.links.map((l) => l.to), ['b', 'm', 'z']);
  });

  it('超出注入上限 → 截断并记录 truncated 数', () => {
    const scopes = ['a', ...Array.from({ length: 15 }, (_, i) => `s${String(i).padStart(2, '0')}`)];
    const links = scopes.slice(1).map((to) => mkLink('a', to));
    const r = run({ effectiveScopes: ['a'], scopes, scopeLinks: links, maxInject: 5 });
    assert.equal(r.links.length, 5);
    assert.equal(r.truncated, 10);
  });

  it('截断后渲染包含「另有 N 个未列出」', () => {
    const scopes = ['a', ...Array.from({ length: 13 }, (_, i) => `s${String(i).padStart(2, '0')}`)];
    const links = scopes.slice(1).map((to) => mkLink('a', to));
    const r = run({ effectiveScopes: ['a'], scopes, scopeLinks: links, maxInject: SCOPE_LINKS_INJECT_MAX });
    const text = renderScopeLinksBlock(r);
    assert.match(text, /另有 3 个关联库未列出/);
  });

  it('未超限时 truncated 为 0，渲染不带"另有"', () => {
    const r = run({ effectiveScopes: ['a'], scopeLinks: [mkLink('a', 'b')] });
    assert.equal(r.truncated, 0);
    assert.doesNotMatch(renderScopeLinksBlock(r), /另有/);
  });
});

describe('B1 · 渲染契约', () => {
  it('含标题、列表项与两条约束句', () => {
    const r = run({ effectiveScopes: ['a'], scopeLinks: [mkLink('a', 'b', '查接口契约时看')] });
    const text = renderScopeLinksBlock(r);
    assert.match(text, /## 关联知识库/);
    assert.match(text, /- b：查接口契约时看/);
    assert.match(text, /不必逐条扫/);
    assert.match(text, /不要为了"扫一遍"把每个库都查一遍/);
  });

  it('描述含换行 → 折成单行（防破坏列表结构）', () => {
    const r = run({
      effectiveScopes: ['a'],
      scopeLinks: [mkLink('a', 'b', '第一行\n第二行')],
    });
    const text = renderScopeLinksBlock(r);
    assert.match(text, /- b：第一行 第二行/);
    // 不能出现以 "第二行" 单独开头的列表项
    assert.doesNotMatch(text, /\n第二行/);
  });

  it('空结果 → 空串（调用方不注入空标题）', () => {
    const r = run({ effectiveScopes: ['a'], scopeLinks: [] });
    assert.equal(renderScopeLinksBlock(r), '');
  });
});