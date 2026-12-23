/**
 * `/api/ai-resources/context-preview` 的 handler 级契约（REQ-20261222-002 · S-05）
 *
 * 契约：
 *   1. 200 与 `buildContextBundle` 同源（同一 block / views / sections）；
 *   2. 缺 scope → 400 `AI_RESOURCES_SCOPE_INVALID`；
 *   3. scope 是视图 → 400 `VIEW_NOT_WRITABLE`（与 /api/ai-resources/agents 同口径）；
 *   4. 未授权 scope → 403；
 *   5. scope 不存在 → 404 `AI_RESOURCES_SCOPE_NOT_FOUND`；
 *   6. 路由已在 route-permissions 登记（`matchRoute` 非 unknown）。
 *
 * 运行：env -u NODE_OPTIONS -u BASH_ENV npx jiti test/context-preview-api.test.ts
 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';

import { useTempHome } from './isolate-home.js';
import { resetConfigCache } from '../src/lib/config.js';
import { matchRoute } from '../src/lib/auth/route-permissions.js';

const tempHome = useTempHome('ki-ctx-preview-');

const { handleApiRequest } = await import('../src/lib/mcp-http-api.js');
const { buildContextBundle } = await import('../src/lib/context-bundle.js');

const SCOPE = `ctx-preview-${Date.now().toString(36)}`;
const OTHER = `ctx-preview-other-${Date.now().toString(36)}`;

let tmpRoot = '';
let configPath = '';
let originalConfigPath: string | undefined;

function writeFile(file: string, content: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content, 'utf8');
}

before(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ki-ctx-preview-src-'));
  const kb = path.join(tmpRoot, 'kb');
  const chat = path.join(tmpRoot, 'chat');
  configPath = path.join(tmpRoot, 'config.yaml');
  writeFile(configPath, JSON.stringify({ dataDir: kb, chatDir: chat, scopeMode: 'default' }));
  writeFile(path.join(tmpRoot, 'views.json'), JSON.stringify({
    version: 2,
    views: { 'preview-view': { id: 'v_pv', members: [SCOPE], revision: 1 } },
  }));
  writeFile(path.join(chat, 'prompt-config.json'), JSON.stringify({
    version: 1,
    shared: { targetDirs: { byScope: {} } },
  }));
  for (const s of [SCOPE, OTHER]) {
    writeFile(path.join(kb, s, 'relations-cache.json'), JSON.stringify({ scope: s, groups: {} }));
  }
  originalConfigPath = process.env.KI_CONFIG_PATH;
  process.env.KI_CONFIG_PATH = configPath;
  resetConfigCache();
});

after(() => {
  if (originalConfigPath === undefined) delete process.env.KI_CONFIG_PATH;
  else process.env.KI_CONFIG_PATH = originalConfigPath;
  resetConfigCache();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  tempHome.restore();
});

async function callPreview(
  scope: string | undefined,
  ctx: { authEnabled: boolean; token?: string; clientAddr?: string; resolveTokenScopes?: () => string[] },
): Promise<{ status: number; body: Record<string, unknown> }> {
  const qs = scope === undefined ? '' : `?scope=${encodeURIComponent(scope)}`;
  const req = Readable.from([]) as unknown as Record<string, unknown>;
  Object.assign(req, {
    method: 'GET',
    headers: { authorization: 'Bearer test-bearer' },
    socket: { remoteAddress: ctx.clientAddr ?? '127.0.0.1' },
  });
  let status = 0;
  let raw = '';
  const res = {
    writeHead(code: number) { status = code; return this; },
    setHeader() { /* noop */ },
    write(chunk: unknown) { raw += String(chunk); return true; },
    end(chunk?: unknown) { if (chunk) raw += String(chunk); },
  };
  await handleApiRequest(
    req as never,
    res as never,
    new URL(`http://127.0.0.1/api/ai-resources/context-preview${qs}`),
    ctx as never,
  );
  return { status, body: JSON.parse(raw) as Record<string, unknown> };
}

const LOCAL = { authEnabled: false, clientAddr: '127.0.0.1' };

describe('route-permissions 登记', () => {
  it('GET /ai-resources/context-preview 已登记（非 unknown）', () => {
    const m = matchRoute('GET', '/ai-resources/context-preview');
    assert.notEqual(m.kind, 'unknown');
    assert.equal(m.capability, 'knowledge.read');
  });
});

describe('context-preview · 契约', () => {
  it('200 且与 buildContextBundle 同源（block/views/sections 逐字段相等）', async () => {
    const { status, body } = await callPreview(SCOPE, LOCAL);
    assert.equal(status, 200);
    assert.equal(body.ok, true);
    const direct = await buildContextBundle({ scope: SCOPE, authScopes: null });
    assert.equal(body.block, direct.block);
    assert.deepEqual(body.views, direct.views);
    assert.deepEqual(body.sections, direct.sections);
  });

  it('缺 scope → 400 AI_RESOURCES_SCOPE_INVALID', async () => {
    const { status, body } = await callPreview(undefined, LOCAL);
    assert.equal(status, 400);
    assert.equal(body.code, 'AI_RESOURCES_SCOPE_INVALID');
  });

  it('scope 是视图名 → 400 VIEW_NOT_WRITABLE（与 agents 同口径）', async () => {
    const { status, body } = await callPreview('preview-view', LOCAL);
    assert.equal(status, 400);
    assert.equal(body.code, 'VIEW_NOT_WRITABLE');
  });

  it('远程 + 其他 scope 授权 → 403', async () => {
    const { status, body } = await callPreview(SCOPE, {
      authEnabled: true, token: 'not-matched', clientAddr: '10.1.2.3', resolveTokenScopes: () => [OTHER],
    });
    assert.equal(status, 403);
    assert.match(String(body.error), /Forbidden/);
  });

  it('scope 不存在 → 404 AI_RESOURCES_SCOPE_NOT_FOUND', async () => {
    const { status, body } = await callPreview('no-such-scope-xyz', LOCAL);
    assert.equal(status, 404);
    assert.equal(body.code, 'AI_RESOURCES_SCOPE_NOT_FOUND');
  });
});
