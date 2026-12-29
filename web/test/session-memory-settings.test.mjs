import assert from 'node:assert/strict';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

const webRoot = fileURLToPath(new URL('..', import.meta.url));
const vite = await createServer({
  configFile: path.join(webRoot, 'vite.config.ts'),
  root: webRoot,
  server: { middlewareMode: true },
  appType: 'custom',
  logLevel: 'silent',
});
const { validateOrganizeTimeoutSeconds, SessionMemorySettingsPanel } = await vite.ssrLoadModule(
  '/src/components/session-memory/SessionMemorySettingsPanel.tsx',
);
const api = await vite.ssrLoadModule('/src/api/sessionMemoryApi.ts');
after(async () => { await vite.close(); });

const limits = { organizeTimeoutMinMs: 30000, organizeTimeoutMaxMs: 600000, organizeTimeoutDefaultMs: 120000 };

describe('自动整理超时设置', () => {
  it('秒数边界校验：30~600 整数秒合法，越界与非整数报错', () => {
    assert.equal(validateOrganizeTimeoutSeconds('120', limits), null);
    assert.equal(validateOrganizeTimeoutSeconds('30', limits), null);
    assert.equal(validateOrganizeTimeoutSeconds('600', limits), null);
    assert.notEqual(validateOrganizeTimeoutSeconds('29', limits), null);
    assert.notEqual(validateOrganizeTimeoutSeconds('601', limits), null);
    assert.notEqual(validateOrganizeTimeoutSeconds('120.5', limits), null);
    assert.notEqual(validateOrganizeTimeoutSeconds('', limits), null);
  });

  it('加载中 SSR 只展示说明，尚未拿到全局授权不显示写按钮', () => {
    const html = renderToStaticMarkup(React.createElement(SessionMemorySettingsPanel, { readOnly: true }));
    assert.match(html, /运行参数/);
    assert.match(html, /全局生效/);
    assert.doesNotMatch(html, /<button/);
  });
});

it('运行参数读取校验、显式修复和版本冲突', async (t) => {
  const settings = { revision: 0, organizeTimeoutMs: 120000, limits, corrupt: true, canWrite: true };
  const queue = [
    new Response(JSON.stringify({ settings })),
    new Response(JSON.stringify({ settings: { ...settings, corrupt: false, revision: 1 } })),
    new Response(JSON.stringify({ code: 'SETTINGS_CONFLICT' }), { status: 409 }),
    new Response(JSON.stringify({ settings: { ...settings, limits: {} } })),
    new Response(JSON.stringify({ settings }).replace('"revision":0', '"revision":1e999')),
  ];
  const http = t.mock.method(globalThis, 'fetch', async () => queue.shift());
  assert.deepEqual(await api.fetchSessionSettings(), settings);
  assert.equal((await api.saveSessionSettings(0, 120000, true)).corrupt, false);
  const [url, init] = http.mock.calls[1].arguments;
  assert.equal(url, '/api/session-memory/settings');
  assert.equal(init.method, 'PUT');
  assert.deepEqual(JSON.parse(init.body), { revision: 0, organizeTimeoutMs: 120000, repair: true });
  await assert.rejects(api.saveSessionSettings(1, 90000), { code: 'SETTINGS_CONFLICT' });
  for (let i = 0; i < 2; i++) await assert.rejects(api.fetchSessionSettings(), { code: 'BAD_RESPONSE' });
});
