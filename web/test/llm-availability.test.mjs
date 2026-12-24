/**
 * useLlmAvailability / LlmGateNotice（REQ-20261224-002）
 *
 * 覆盖：① `computeLlmAvailability` 的口径（未配置 enabled=false、未知态/接口失败 fail-open、
 * ackRequired 不影响 llmReady、无未消费死字段）；② 「去配置模型」链接落 AI 资源分区、
 * 设置页内切换保留既有合法 from；③ `LlmGateNotice` SSR 渲染与 prop 优先级；④ 保存事件 → 单订阅缓存失效链路。
 *
 * 加载口径：react-query / react-router-dom 用 Node 原生 import，依赖 Vite SSR 默认 externalize 与组件内部
 * 共享同一个 node_modules 模块实例（不走 `vite.ssrLoadModule` 内联 CJS，否则 react-router 会报 module is not defined）。
 *
 * 运行：cd web && node --test test/llm-availability.test.mjs
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';

const webRoot = fileURLToPath(new URL('..', import.meta.url));
const vite = await createServer({
  configFile: path.join(webRoot, 'vite.config.ts'),
  root: webRoot,
  server: { middlewareMode: true },
  appType: 'custom',
  logLevel: 'silent',
});
const { emitChatConfigSaved } = await vite.ssrLoadModule('/src/lib/chatConfigEvents.ts');
const { computeLlmAvailability, llmConfigHref, subscribeLlmConfigSync } = await vite.ssrLoadModule('/src/lib/llmAvailability.ts');
const { resolveAiSettingsBack } = await vite.ssrLoadModule('/src/lib/aiSettingsUrl.ts');
const { LlmGateNotice } = await vite.ssrLoadModule('/src/components/LlmGateNotice.tsx');
const { AuthProvider } = await vite.ssrLoadModule('/src/lib/authContext.tsx');

after(async () => { await vite.close(); });

function renderNotice({ enabled, llmReadyProp }) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 60_000 } } });
  if (enabled !== undefined) {
    qc.setQueryData(['chatConfig'], { ok: true, enabled, reason: enabled ? null : '未配置模型', ackRequired: false });
  }
  const props = llmReadyProp !== undefined ? { llmReady: llmReadyProp } : {};
  return renderToStaticMarkup(
    React.createElement(QueryClientProvider, { client: qc },
      React.createElement(MemoryRouter, { initialEntries: ['/governance/events'] },
        React.createElement(AuthProvider, null,
          React.createElement(LlmGateNotice, props)))),
  );
}

describe('① computeLlmAvailability 口径（接口最小面：只含被消费的字段）', () => {
  it('未配置（enabled=false）→ llmReady=false；导出值不含未使用的 reason/loading 死字段', () => {
    const r = computeLlmAvailability({ ok: true, enabled: false, reason: '未配置模型', ackRequired: false });
    assert.deepEqual(Object.keys(r).sort(), ['ackRequired', 'llmReady']);
    assert.equal(r.llmReady, false);
    assert.equal(r.ackRequired, false);
  });

  it('未知态（无 data / 请求中）fail-open → llmReady=true，不误锁全站开关', () => {
    assert.equal(computeLlmAvailability(undefined).llmReady, true);
  });

  it('拍板 3A：ackRequired=true 不改变 llmReady（模型已配置就不置灰设置开关）', () => {
    const r = computeLlmAvailability({ ok: true, enabled: true, reason: null, ackRequired: true });
    assert.equal(r.llmReady, true);
    assert.equal(r.ackRequired, true);
  });
});

describe('② llmConfigHref 跳转链接', () => {
  it('普通来源页带 from，cap=shared，且 resolveAiSettingsBack 能安全解析回来源', () => {
    const href = llmConfigHref('/governance/events', '?event=evt_1');
    const u = new URL(href, 'http://local');
    assert.equal(u.pathname, '/settings/ai');
    assert.equal(u.searchParams.get('cap'), 'shared');
    assert.equal(u.searchParams.get('from'), '/governance/events?event=evt_1');
    assert.equal(resolveAiSettingsBack(u.searchParams.get('from')), '/governance/events?event=evt_1');
  });

  it('设置页内切换分组（Q15）：保留既有合法 from；无 from 或 from 非法/外部链接时不带 from', () => {
    const keep = new URL(llmConfigHref('/settings/ai', '?cap=chat&from=' + encodeURIComponent('/governance/events?event=evt_1')), 'http://local');
    assert.equal(keep.searchParams.get('cap'), 'shared');
    assert.equal(keep.searchParams.get('from'), '/governance/events?event=evt_1');

    const none = new URL(llmConfigHref('/settings/ai', '?cap=chat'), 'http://local');
    assert.equal(none.searchParams.get('from'), null);

    const evil = new URL(llmConfigHref('/settings/ai', '?cap=chat&from=' + encodeURIComponent('//evil.example.com')), 'http://local');
    assert.equal(evil.searchParams.get('from'), null, '不合法 from 不透传（resolveAiSettingsBack 白名单校验）');
  });

  it('llmConfigHref 对 //host 形态非法来源不拼 from', () => {
    const u = new URL(llmConfigHref('//evil.example.com/x', ''), 'http://local');
    assert.equal(u.searchParams.get('cap'), 'shared');
    assert.equal(u.searchParams.get('from'), null);
  });
});

describe('③ LlmGateNotice SSR 渲染与 prop 优先级', () => {
  it('缓存中 LLM enabled=false → 渲染统一提示文案与状态角色', () => {
    const html = renderNotice({ enabled: false });
    assert.match(html, /LLM 未配置，AI 功能无法使用/);
    assert.match(html, /role="status"/);
    assert.match(html, /class="ki-llm-gate/);
  });

  it('缓存中 LLM enabled=true → 返回空字符串不占高度', () => {
    assert.equal(renderNotice({ enabled: true }), '');
  });

  it('prop 优先级：外部显式传 llmReady=true 时覆盖缓存 false 隐藏', () => {
    assert.equal(renderNotice({ enabled: false, llmReadyProp: true }), '');
  });

  it('prop 优先级：外部显式传 llmReady=false 时即使缓存 true 也显示', () => {
    assert.match(renderNotice({ enabled: true, llmReadyProp: false }), /LLM 未配置，AI 功能无法使用/);
  });
});

describe('④ 保存事件 → 缓存失效单订阅链路（防多实例并发重拉）', () => {
  it('subscribeLlmConfigSync 触发一次只 invalidate 一次，unsubscribe 后不再触发', () => {
    const prevWindow = globalThis.window;
    globalThis.window = new EventTarget();
    const qc = new QueryClient();
    let calls = 0;
    const orig = qc.invalidateQueries.bind(qc);
    qc.invalidateQueries = (filters, opts) => { calls += 1; assert.deepEqual(filters?.queryKey, ['chatConfig']); return orig(filters, opts); };
    try {
      const unsub = subscribeLlmConfigSync(qc);
      emitChatConfigSaved();
      assert.equal(calls, 1, '一次保存事件恰好触发一次失效');
      unsub();
      emitChatConfigSaved();
      assert.equal(calls, 1, '卸载清理函数生效后不再触发');
    } finally {
      if (prevWindow === undefined) delete globalThis.window;
      else globalThis.window = prevWindow;
    }
  });

  it('结构守卫：全局同步只在 App.tsx 挂一次，useLlmAvailability 内部不各自订阅 window 事件', () => {
    const hookSrc = fs.readFileSync(path.join(webRoot, 'src/lib/llmAvailability.ts'), 'utf8');
    const hookBody = hookSrc.slice(hookSrc.indexOf('export function useLlmAvailability()'));
    assert.doesNotMatch(hookBody, /onChatConfigSaved\(/, 'Hook 内不得再 per-instance 订阅 onChatConfigSaved');
    const appSrc = fs.readFileSync(path.join(webRoot, 'src/App.tsx'), 'utf8');
    assert.equal((appSrc.match(/subscribeLlmConfigSync\(queryClient\)/g) ?? []).length, 1, 'App.tsx 仅挂一次 subscribeLlmConfigSync');
  });
});
