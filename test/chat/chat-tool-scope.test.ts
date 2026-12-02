/**
 * B3 · 对话侧模型自选 scope（REQ-20261201-002 · S-02）
 *
 * 验的是三件事：
 *   ① 未注入 resolver → **范围锁定**（旧调用 / `ki_ask` 通道行为不变，安全默认）；
 *   ② 注入 resolver → 按模型实参解析，失败**不回落默认**；
 *   ③ 视图 / 逗号多值的展开交给 resolver（此处只验"是否把正确入参传下去"）。
 *
 * 运行：`npx jiti test/chat/chat-tool-scope.test.ts`
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { getChatTool } from '../../src/lib/chat/mcp-tool-registry.js';
import type { ChatScopeResolver, ChatToolRunContext } from '../../src/lib/chat/code-tools-types.js';

/**
 * 记录最后一次入参的假 resolver。
 * `behave` 控制返回成功还是错误，用于验证"失败不回落"。
 */
function fakeResolver(behave: 'ok' | 'error' = 'ok'): {
  resolver: ChatScopeResolver;
  calls: string[][];
} {
  const calls: string[][] = [];
  const resolver: ChatScopeResolver = {
    resolveScope: (requested) => {
      calls.push([...requested]);
      if (behave === 'error') return { error: `这些 scope 不可用：${requested.join('、')}` };
      // 模拟视图展开：请求名映射成两个物理库
      const physical = requested.flatMap((n) => (n === 'my-view' ? ['m1', 'm2'] : [n]));
      return { physical, display: [...requested] };
    },
    scopeCatalog: () => ({ scopes: ['a', 'b'], views: { 'my-view': ['m1', 'm2'] } }),
  };
  return { resolver, calls };
}

const ctxWith = (resolver?: ChatScopeResolver): ChatToolRunContext => ({
  ...(resolver ? { scopeResolver: resolver } : {}),
});

/**
 * 这些工具的 `run` 会真的去查库，单元测试无法执行。
 * 所以本文件只验「入参解析 + 锁定分支」两条不触 IO 的路径 ——
 * 真实执行留待集成/真机。
 */
describe('B3 · ki_search 的 scope 参数解析', () => {
  const ki = getChatTool('ki_search')!;

  it('scope 进入白名单（不再被静默丢弃）', () => {
    const a = ki.parse('{"query":"x","scope":"b"}') as Record<string, unknown>;
    assert.equal(a.scope, 'b');
  });

  it('逗号多值原样保留（拆分由 run 侧负责）', () => {
    const a = ki.parse('{"query":"x","scope":"a,b"}') as Record<string, unknown>;
    assert.equal(a.scope, 'a,b');
  });

  it('未传 scope 时不写入该键（走默认范围）', () => {
    const a = ki.parse('{"query":"x"}') as Record<string, unknown>;
    assert.equal('scope' in a, false);
  });
});

describe('B3 · 未注入 resolver = 范围锁定（安全默认）', () => {
  it('模型传了 scope 但无 resolver → 返回可行动错误，**不执行检索**', async () => {
    const ki = getChatTool('ki_search')!;
    const args = ki.parse('{"query":"x","scope":"b"}');
    // 未传 ctx.scopeResolver → 应在执行前就被拒
    const result = await ki.run('a', args, ctxWith(undefined)) as { ok?: boolean; error?: string };
    assert.equal(result.ok, false);
    assert.match(result.error ?? '', /不允许改变检索范围/);
    assert.match(result.error ?? '', /默认范围：a/, '错误里要给出默认范围，模型才知道该退到哪');
  });
});

describe('B3 · 注入 resolver 后的入参传递', () => {
  it('单库名原样交给 resolver', async () => {
    const { resolver, calls } = fakeResolver('ok');
    const ki = getChatTool('ki_search')!;
    const args = ki.parse('{"query":"x","scope":"b"}');
    // 注意：这里会真的去检索 b（可能失败），本用例只断言 resolver 被正确调用
    await ki.run('a', args, ctxWith(resolver)).catch(() => undefined);
    assert.deepEqual(calls, [['b']]);
  });

  it('逗号多值被拆成名字列表再交给 resolver', async () => {
    const { resolver, calls } = fakeResolver('ok');
    const ki = getChatTool('ki_search')!;
    const args = ki.parse('{"query":"x","scope":"a, b"}');
    await ki.run('a', args, ctxWith(resolver)).catch(() => undefined);
    assert.deepEqual(calls, [['a', 'b']], '应拆成两个名字（含空格裁剪）');
  });

  it('resolver 报错 → 直接返回该错误，**不回落默认范围**', async () => {
    const { resolver } = fakeResolver('error');
    const ki = getChatTool('ki_search')!;
    const args = ki.parse('{"query":"x","scope":"ghost"}');
    const result = await ki.run('a', args, ctxWith(resolver)) as { ok?: boolean; error?: string };
    assert.equal(result.ok, false);
    assert.match(result.error ?? '', /不可用/);
    assert.doesNotMatch(result.error ?? '', /undefined/, '错误文案不得出现 undefined');
  });
});

describe('B3 · 写工具不受影响', () => {
  it('写工具 schema 不含 scope（跨库写入会落错库）', () => {
    for (const name of ['ki_store', 'ki_bulk_store', 'ki_sync_relation', 'ki_bulk_sync_relation']) {
      const tool = getChatTool(name);
      if (!tool) continue; // 某些部署可能未启用
      const props = Object.keys((tool.def.function.parameters as { properties?: Record<string, unknown> }).properties ?? {});
      assert.ok(!props.includes('scope'), `${name} 是写工具，不得暴露 scope`);
    }
  });
});