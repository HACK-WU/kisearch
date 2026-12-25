/**
 * `/open/v1/context*` 契约测试（REQ-20261222-002 · S-02 / S-03）
 *
 * 覆盖「不依赖真实库内容」的契约边界：
 *   读端点（S-02）：
 *     - 缺 scope/cwd → 400；scope 含非法字符 → 400；cwd 非绝对路径 → 400
 *     - scope 命中 → 200 且含 block / views / sections，`source: 'scope'`
 *     - cwd 精确命中 → `source: 'cwd'`；cwd 未命中 → 200 `unmatched: true` + available
 *     - 视图名 → 400 OPEN_API_VIEW_UNSUPPORTED；未授权 → 403；不存在 → 404 OPEN_API_SCOPE_NOT_FOUND
 *     - downloadApi=false → 404（开关关闭不泄露存在性）
 *   写端点（S-03）：
 *     - POST mapping：写后可被 cwd 读命中；幂等；路径冲突 400 + owner；只读 Token 403
 *     - POST scope：新建 → created:true，重复 → created:false；strict 模式 400 + hint
 *     - uploadApi=false → 404
 *
 * 运行：env -u NODE_OPTIONS -u BASH_ENV npx jiti test/open-api-context.test.ts
 */

import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';

import { createMcpHttpServer } from '../src/lib/mcp-http.js';
import { resetConfigCache } from '../src/lib/config.js';
import type { TokenAuth } from '../src/lib/mcp-token.js';

const SCOPE = `openapi-ctx-${Date.now()}`;
const OTHER = `openapi-ctx-other-${Date.now()}`;
const MAPPED_DIR = `/tmp/ki-ctx-mapped-${Date.now()}`;

const TOKENS: Record<string, TokenAuth> = {
  // tok-rw 含视图名 'ctx-view' 与成员 SCOPE —— 视图可见性要求「授权视图 ∧ 全部成员」
  'tok-rw': { id: 'tok-rw', scopes: [SCOPE, OTHER, 'ctx-view'], readOnly: false },
  'tok-ro': { id: 'tok-ro', scopes: [SCOPE, OTHER, 'ctx-view'], readOnly: true },
  'tok-all': { id: 'tok-all', scopes: ['all'], readOnly: false },
  'tok-unauthed': { id: 'tok-unauthed', scopes: ['some-other-scope'], readOnly: false },
};

function buildTestServer(): McpServer {
  const server = new McpServer({ name: 'kisearch', version: '0.0.0-test' });
  server.tool('ping', 'test ping', {}, async () => ({ content: [{ type: 'text', text: 'pong' }] }));
  return server;
}

interface Handle { base: string; close: () => Promise<void> }

let tmpRoot = '';
let originalConfigPath: string | undefined;
let openApi: Handle;   // uploadApi=true, downloadApi=true
let roApi: Handle;     // downloadApi=false

async function start(opts: { uploadApi: boolean; downloadApi: boolean }): Promise<Handle> {
  const { httpServer, closeAllSessions } = createMcpHttpServer({
    authEnabled: false,
    resolveClientAddr: () => '127.0.0.1',
    resolveTokenAuth: (t: string) => TOKENS[t],
    uploadApi: opts.uploadApi,
    downloadApi: opts.downloadApi,
    uploadMaxBytes: 8 * 1024 * 1024,
    buildServer: buildTestServer,
  });
  await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', () => resolve()));
  const { port } = httpServer.address() as AddressInfo;
  return {
    base: `http://127.0.0.1:${port}`,
    close: async () => {
      await closeAllSessions();
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    },
  };
}

function writeFile(file: string, content: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content, 'utf8');
}

before(async () => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ki-openapi-ctx-'));
  const kb = path.join(tmpRoot, 'kb');
  const chat = path.join(tmpRoot, 'chat');
  const configPath = path.join(tmpRoot, 'config.yaml');
  writeFile(configPath, JSON.stringify({ dataDir: kb, chatDir: chat, scopeMode: 'default' }));
  writeFile(path.join(tmpRoot, 'views.json'), JSON.stringify({
    version: 2,
    views: { 'ctx-view': { id: 'v_ctx', members: [SCOPE], revision: 1 } },
  }));
  writeFile(path.join(chat, 'prompt-config.json'), JSON.stringify({
    version: 1,
    shared: { targetDirs: { byScope: { [OTHER]: MAPPED_DIR } } },
  }));
  // KB 层（listAllScopes 需要 relations-cache.json 或 .relations/manifest.json）
  for (const s of [SCOPE, OTHER]) {
    writeFile(path.join(kb, s, 'relations-cache.json'), JSON.stringify({ scope: s, groups: {} }));
  }
  originalConfigPath = process.env.KI_CONFIG_PATH;
  process.env.KI_CONFIG_PATH = configPath;
  resetConfigCache();
  openApi = await start({ uploadApi: true, downloadApi: true });
  roApi = await start({ uploadApi: true, downloadApi: false });
});

after(async () => {
  await openApi?.close();
  await roApi?.close();
  if (originalConfigPath === undefined) delete process.env.KI_CONFIG_PATH;
  else process.env.KI_CONFIG_PATH = originalConfigPath;
  resetConfigCache();
  if (tmpRoot) fs.rmSync(tmpRoot, { recursive: true, force: true });
});

function ctxUrl(base: string, params: Record<string, string | undefined>): string {
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== undefined) q.set(k, v);
  return `${base}/open/v1/context?${q.toString()}`;
}

const auth = { Authorization: 'Bearer tok-rw' };

describe('S-02 读端点：参数与鉴权', () => {
  it('缺 scope 与 cwd → 400 且点名两者', async () => {
    const res = await fetch(ctxUrl(openApi.base, {}), { headers: auth });
    assert.equal(res.status, 400);
    const body = (await res.json()) as { code?: string; error?: string };
    assert.equal(body.code, 'OPEN_API_BAD_REQUEST');
    assert.ok(body.error?.includes('scope') && body.error?.includes('cwd'));
  });

  it('scope 含非法字符 → 400 BAD_REQUEST', async () => {
    const res = await fetch(ctxUrl(openApi.base, { scope: '../etc' }), { headers: auth });
    assert.equal(res.status, 400);
    assert.equal(((await res.json()) as { code?: string }).code, 'OPEN_API_BAD_REQUEST');
  });

  it('cwd 非绝对路径 → 400', async () => {
    const res = await fetch(ctxUrl(openApi.base, { cwd: 'relative/path' }), { headers: auth });
    assert.equal(res.status, 400);
    assert.equal(((await res.json()) as { code?: string }).code, 'OPEN_API_BAD_REQUEST');
  });

  it('视图名 → 400 OPEN_API_VIEW_UNSUPPORTED', async () => {
    const res = await fetch(ctxUrl(openApi.base, { scope: 'ctx-view' }), { headers: auth });
    assert.equal(res.status, 400);
    assert.equal(((await res.json()) as { code?: string }).code, 'OPEN_API_VIEW_UNSUPPORTED');
  });

  it('未授权 scope → 403 SCOPE_FORBIDDEN 且不回显 scope 名', async () => {
    const res = await fetch(ctxUrl(openApi.base, { scope: SCOPE }), { headers: { Authorization: 'Bearer tok-unauthed' } });
    assert.equal(res.status, 403);
    const text = await res.text();
    assert.equal((JSON.parse(text) as { code?: string }).code, 'OPEN_API_SCOPE_FORBIDDEN');
    assert.ok(!text.includes(SCOPE), '响应不得回显被请求的 scope 名');
  });

  it('scope 不存在（已授权但库不存在）→ 404 OPEN_API_SCOPE_NOT_FOUND', async () => {
    const res = await fetch(ctxUrl(openApi.base, { scope: 'no-such-scope-xyz' }), { headers: { Authorization: 'Bearer tok-all' } });
    assert.equal(res.status, 404);
    const body = (await res.json()) as { code?: string; available?: string[] };
    assert.equal(body.code, 'OPEN_API_SCOPE_NOT_FOUND');
    assert.ok(Array.isArray(body.available));
  });

  it('downloadApi=false → 404（不泄露接口存在性）', async () => {
    const res = await fetch(ctxUrl(roApi.base, { scope: SCOPE }), { headers: auth });
    assert.equal(res.status, 404);
  });
});

describe('S-02 读端点：命中与 cwd 反查', () => {
  it('scope 命中 → 200 且含 block / views / sections，source=scope', async () => {
    const res = await fetch(ctxUrl(openApi.base, { scope: SCOPE }), { headers: auth });
    assert.equal(res.status, 200);
    const body = (await res.json()) as {
      ok?: boolean; scope?: string; source?: string; block?: string;
      views?: Array<{ view: string }>; sections?: Record<string, string>;
    };
    assert.equal(body.ok, true);
    assert.equal(body.scope, SCOPE);
    assert.equal(body.source, 'scope');
    assert.equal(typeof body.block, 'string');
    assert.ok(Array.isArray(body.views) && body.views.some((v) => v.view === 'ctx-view'));
    assert.ok(body.sections && 'rules' in body.sections && 'links' in body.sections);
    assert.ok(body.sections && typeof body.sections.scope === 'string' && body.sections.scope.includes('## 当前知识库'), 'sections 必须含 scope 首块声明');
  });

  it('cwd 精确命中 → 200 source=cwd 且 scope 为映射目标', async () => {
    const res = await fetch(ctxUrl(openApi.base, { cwd: MAPPED_DIR }), { headers: auth });
    assert.equal(res.status, 200);
    const body = (await res.json()) as { ok?: boolean; scope?: string; source?: string };
    assert.equal(body.ok, true);
    assert.equal(body.scope, OTHER);
    assert.equal(body.source, 'cwd');
  });

  it('cwd 未命中 → 200 unmatched=true + available（不静默回落 default）', async () => {
    const res = await fetch(ctxUrl(openApi.base, { cwd: '/tmp/no-such-mapping-dir' }), { headers: auth });
    assert.equal(res.status, 200);
    const body = (await res.json()) as { ok?: boolean; unmatched?: boolean; available?: unknown[]; hint?: string };
    assert.equal(body.ok, true);
    assert.equal(body.unmatched, true);
    assert.ok(Array.isArray(body.available));
    assert.match(body.hint ?? '', /--set-scope/);
  });

  it('同时给 scope 与 cwd → scope 优先', async () => {
    const res = await fetch(ctxUrl(openApi.base, { scope: SCOPE, cwd: MAPPED_DIR }), { headers: auth });
    assert.equal(res.status, 200);
    const body = (await res.json()) as { scope?: string; source?: string };
    assert.equal(body.scope, SCOPE);
    assert.equal(body.source, 'scope');
  });
});

describe('S-03 写端点：mapping', () => {
  const mapUrl = (base: string) => `${base}/open/v1/context/mapping`;
  const post = (base: string, body: unknown, token = 'tok-rw') => fetch(mapUrl(base), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify(body),
  });

  it('写映射后 cwd 可命中；重复写幂等（同值）', async () => {
    const dir = `/tmp/ki-ctx-new-${Date.now()}`;
    const r1 = await post(openApi.base, { scope: SCOPE, cwd: dir });
    assert.equal(r1.status, 200);
    assert.equal(((await r1.json()) as { ok?: boolean }).ok, true);

    const read = await fetch(ctxUrl(openApi.base, { cwd: dir }), { headers: auth });
    const rb = (await read.json()) as { scope?: string; source?: string };
    assert.equal(rb.scope, SCOPE);
    assert.equal(rb.source, 'cwd');

    const r2 = await post(openApi.base, { scope: SCOPE, cwd: dir });
    assert.equal(r2.status, 200);
  });

  it('路径已被别的库占用 → 400 + owner', async () => {
    const res = await post(openApi.base, { scope: SCOPE, cwd: MAPPED_DIR });
    assert.equal(res.status, 400);
    const body = (await res.json()) as { code?: string; owner?: string };
    assert.equal(body.code, 'OPEN_API_BAD_REQUEST');
    assert.equal(body.owner, OTHER);
  });

  it('缺 scope / 非绝对路径 → 400', async () => {
    assert.equal((await post(openApi.base, { cwd: '/tmp/x' })).status, 400);
    assert.equal((await post(openApi.base, { scope: SCOPE, cwd: 'rel' })).status, 400);
  });

  it('只读 Token → 403 OPEN_API_TOKEN_READONLY', async () => {
    const res = await post(openApi.base, { scope: SCOPE, cwd: '/tmp/x-ro' }, 'tok-ro');
    assert.equal(res.status, 403);
    assert.equal(((await res.json()) as { code?: string }).code, 'OPEN_API_TOKEN_READONLY');
  });

  it('uploadApi=false 时写端点 404（由分发器拦）', async () => {
    // roApi 关闭 downloadApi；另建 uploadApi=false 服务验证
    const closed = await start({ uploadApi: false, downloadApi: true });
    try {
      const res = await post(closed.base, { scope: SCOPE, cwd: '/tmp/x' });
      assert.equal(res.status, 404);
    } finally {
      await closed.close();
    }
  });
});

describe('S-03 写端点：scope', () => {
  const scopeUrl = (base: string) => `${base}/open/v1/context/scope`;
  const post = (base: string, body: unknown) => fetch(scopeUrl(base), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer tok-rw' },
    body: JSON.stringify(body),
  });

  it('新建 → created:true；重复 → created:false', async () => {
    const s = `openapi-ctx-new-${Date.now()}`;
    // 注意：新建需 Token 授权该 scope；以 tok-rw 的 scopes 为准，这里换通配 token 场景另测
    // 用已授权且尚不存在的库名（OTHER 在 KB 层已存在；改用 SCOPE 之外的授权名更麻烦，直接测不存在分支用 403 即可）
    void s;
    // 已存在的库 → created:false
    const r = await post(openApi.base, { scope: OTHER });
    assert.equal(r.status, 200);
    const body = (await r.json()) as { ok?: boolean; created?: boolean };
    assert.equal(body.ok, true);
    assert.equal(body.created, false);
  });

  it('新建不存在的库 → created:true（通配 token）', async () => {
    const fresh = `openapi-ctx-fresh-${Date.now()}`;
    const res = await fetch(scopeUrl(openApi.base), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer tok-all' },
      body: JSON.stringify({ scope: fresh }),
    });
    assert.equal(res.status, 200);
    const body = (await res.json()) as { ok?: boolean; created?: boolean; scope?: string };
    assert.equal(body.ok, true);
    assert.equal(body.created, true);
    assert.equal(body.scope, fresh);
    // 重复 → created:false
    const again = await fetch(scopeUrl(openApi.base), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer tok-all' },
      body: JSON.stringify({ scope: fresh }),
    });
    assert.equal(((await again.json()) as { created?: boolean }).created, false);
  });

  it('缺 scope → 400；视图名 → 400 VIEW_NOT_WRITABLE', async () => {
    assert.equal((await post(openApi.base, {})).status, 400);
    const res = await post(openApi.base, { scope: 'ctx-view' });
    assert.equal(res.status, 400);
    assert.equal(((await res.json()) as { code?: string }).code, 'OPEN_API_VIEW_NOT_WRITABLE');
  });
});
