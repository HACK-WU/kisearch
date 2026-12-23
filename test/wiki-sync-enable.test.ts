/**
 * wiki-sync-enable.test.ts —— Wiki 回写「一键开启」与首次全量导出（REQ-20261223-001）
 *
 * 覆盖：
 *   A. 预检 preview：默认路径 / 已开启 / 数据源冲突 / 只读 / 视图名 / 非法 scope
 *   B. 权限矩阵：仅 admin 会话 + 本机 local-admin 可调；editor/viewer 会话与所有 Token 拒绝
 *   C. 开启：预检数据源冲突（写配置前拒绝）→ withConfigLock 写配置 → 建目录
 *   D. 首次全量导出任务：异步执行、读写入后的最新配置（不受请求快照影响）、统计落台账
 *   E. 幂等：重复开启不改配置、不重复起任务
 *
 * 运行：npx jiti test/wiki-sync-enable.test.ts
 */

import { describe, it, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';

import { createMcpHttpServer } from '../src/lib/mcp-http.js';
import { createUser } from '../src/lib/user-store.js';
import { clearSessions } from '../src/lib/web-session-store.js';
import { resetLoginRateLimit } from '../src/lib/web-auth.js';
import { resetConfigCache, loadConfig, getScopeDataDir } from '../src/lib/config.js';
import { createView } from '../src/lib/scope-view.js';
import { listTaskRecords } from '../src/lib/task-registry.js';
import { getRelationsCachePath, getLocalKbDir } from '../src/lib/scope.js';
import { ensureScopeDir } from '../src/lib/store.js';
import { previewWikiSyncEnable } from '../src/lib/wiki-sync-enable.js';

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ki-wiki-enable-'));
const savedEnv = {
  HOME: process.env.HOME,
  USERPROFILE: process.env.USERPROFILE,
  KI_CONFIG_PATH: process.env.KI_CONFIG_PATH,
};
process.env.HOME = tmpRoot;
process.env.USERPROFILE = tmpRoot;
const cfgPath = path.join(tmpRoot, 'config.json');
process.env.KI_CONFIG_PATH = cfgPath;

const dataDir = path.join(tmpRoot, 'data');
const scope = 'wse-demo';
const conflictScope = 'wse-ds';
const viewScope = 'wse-view';

function writeConfig(extra: Record<string, unknown> = {}): void {
  fs.mkdirSync(dataDir, { recursive: true });
  const cfg = {
    dataDir,
    backupDir: path.join(tmpRoot, 'backup'),
    vectorDir: path.join(tmpRoot, 'vector'),
    scopeMode: 'default',
    embedding: { provider: 'mock', model: 'mock' },
    scopes: {
      [scope]: {},
      [conflictScope]: {},
    },
    ...extra,
  };
  fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2), 'utf-8');
  resetConfigCache();
}

/** 给 scope 造 KB 数据（relations-cache + local KB），用于验证导出 */
function seedKb(target: string): void {
  const cachePath = getRelationsCachePath(target);
  fs.mkdirSync(path.dirname(cachePath), { recursive: true });
  fs.writeFileSync(cachePath, JSON.stringify({
    groups: {
      docs: { hot_relations: [{ text: 'guide', score: 1, sourcePath: 'docs/guide.md' }], keywords: [] },
      'nested/deep': { hot_relations: [{ text: 'deep-doc', score: 1, sourcePath: 'nested/deep.md' }], keywords: [] },
    },
    updatedAt: null,
  }));
  fs.mkdirSync(path.dirname(getLocalKbDir(target, 'docs')), { recursive: true });
  fs.writeFileSync(getLocalKbDir(target, 'docs'), JSON.stringify({ guide: '指南正文' }));
  fs.mkdirSync(path.dirname(getLocalKbDir(target, 'nested/deep')), { recursive: true });
  fs.writeFileSync(getLocalKbDir(target, 'nested/deep'), JSON.stringify({ 'deep-doc': '深层正文' }));
}

let currentClientAddr = '203.0.113.10';
let handle: { base: string; close: () => Promise<void> } | null = null;

async function jsonFetch(url: string, init: RequestInit = {}): Promise<{ status: number; body: Record<string, unknown>; cookie: string }> {
  const res = await fetch(url, init);
  let body: Record<string, unknown> = {};
  try { body = await res.json() as Record<string, unknown>; } catch { /* 非 JSON */ }
  const setCookie = res.headers.get('set-cookie') ?? '';
  return { status: res.status, body, cookie: setCookie.split(';')[0] ?? '' };
}

async function login(username: string, password: string): Promise<string> {
  const r = await jsonFetch(`${handle!.base}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, password }),
  });
  assert.equal(r.status, 200, `login ${username} 失败：${r.status} ${JSON.stringify(r.body)}`);
  return r.cookie;
}

async function mintToken(cookie: string, label: string, readOnly: boolean): Promise<string> {
  const r = await jsonFetch(`${handle!.base}/api/me/tokens`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', cookie },
    body: JSON.stringify({ label, readOnly, scopes: ['all'] }),
  });
  assert.equal(r.status, 201, `建 Token 失败：${r.status} ${JSON.stringify(r.body)}`);
  return String(r.body.token ?? '');
}

async function apiCall(
  method: 'GET' | 'POST',
  p: string,
  identity: { cookie?: string; token?: string },
  body?: Record<string, unknown>,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const headers: Record<string, string> = {};
  if (identity.cookie) headers.cookie = identity.cookie;
  if (identity.token) headers.authorization = `Bearer ${identity.token}`;
  if (method === 'POST') headers['Content-Type'] = 'application/json';
  const r = await jsonFetch(`${handle!.base}/api${p}`, {
    method,
    headers,
    ...(method === 'POST' ? { body: JSON.stringify(body ?? {}) } : {}),
  });
  return { status: r.status, body: r.body };
}

function readConfigRaw(): Record<string, unknown> {
  return JSON.parse(fs.readFileSync(cfgPath, 'utf-8')) as Record<string, unknown>;
}

function waitForExportTask(taskId: string, timeoutMs = 15_000): Promise<Record<string, unknown> | undefined> {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve, reject) => {
    const tick = (): void => {
      const rec = listTaskRecords({ dataDir }).find((t) => t.id === taskId);
      if (rec && ['succeeded', 'failed', 'partial', 'cancelled'].includes(rec.state)) {
        resolve(rec as unknown as Record<string, unknown>);
        return;
      }
      if (Date.now() > deadline) {
        reject(new Error(`等待导出任务 ${taskId} 超时（最后状态：${rec?.state ?? '不存在'}）`));
        return;
      }
      setTimeout(tick, 50);
    };
    tick();
  });
}

before(async () => {
  writeConfig();
  createUser({ username: 'admin1', password: 'AdminPass1!', role: 'admin' });
  createUser({ username: 'editor1', password: 'EditorPass1!', role: 'editor' });
  createUser({ username: 'viewer1', password: 'ViewerPass1!', role: 'viewer' });

  ensureScopeDir(scope);
  seedKb(scope);

  // 数据源冲突 scope：登记 datasource.json（与 wiki 回写互斥）
  const dsDir = getScopeDataDir(loadConfig(), conflictScope);
  fs.mkdirSync(dsDir, { recursive: true });
  fs.writeFileSync(path.join(dsDir, 'datasource.json'), JSON.stringify({
    version: 1, scope: conflictScope, dir: path.join(tmpRoot, 'ds-src'), group: 'wiki',
  }), 'utf-8');

  // 视图名
  createView(loadConfig(), viewScope, [scope]);

  const { httpServer, closeAllSessions } = createMcpHttpServer({
    authEnabled: true,
    token: 'test-token',
    buildServer: () => new McpServer({ name: 'kisearch', version: '0.0.0-test' }),
    webDir: null,
    resolveClientAddr: () => currentClientAddr,
  });
  await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', () => resolve()));
  const addr = httpServer.address() as AddressInfo;
  handle = {
    base: `http://127.0.0.1:${addr.port}`,
    close: async () => {
      await closeAllSessions();
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    },
  };
  resetLoginRateLimit();
  clearSessions();
});

beforeEach(() => {
  currentClientAddr = '203.0.113.10';
  resetLoginRateLimit();
  clearSessions();
});

after(async () => {
  await handle?.close();
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  resetConfigCache();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

describe('A. 预检 previewWikiSyncEnable（只读）', () => {
  it('未开启 → 默认路径 {dataDir}/../ki-wiki/{scope}，canEnable=true', () => {
    writeConfig();
    const p = previewWikiSyncEnable(scope);
    assert.equal(p.alreadyEnabled, false);
    assert.equal(p.hasDatasource, false);
    assert.equal(p.canEnable, true);
    assert.equal(p.wikiRoot, path.join(tmpRoot, 'ki-wiki', scope));
    // 预检不产生副作用
    assert.equal(fs.existsSync(p.wikiRoot), false);
    assert.equal((readConfigRaw().scopes as Record<string, Record<string, unknown>>)[scope]?.wikiSync, undefined);
  });

  it('数据源冲突 → canEnable=false 且给出互斥原因', () => {
    writeConfig();
    const p = previewWikiSyncEnable(conflictScope);
    assert.equal(p.hasDatasource, true);
    assert.equal(p.canEnable, false);
    assert.match(String(p.reason), /数据源/);
  });

  it('非法 scope / 视图名 → 抛 DocumentEditError（400）', () => {
    writeConfig();
    assert.throws(() => previewWikiSyncEnable('../bad'), (err: unknown) => (err as { code?: string }).code === 'BAD_SCOPE');
    assert.throws(() => previewWikiSyncEnable(viewScope), (err: unknown) => (err as { code?: string }).code === 'VIEW_NOT_WRITABLE');
  });
});

describe('B. 权限矩阵：仅 admin 会话 / 本机 local-admin', () => {
  it('editor / viewer 会话与所有 Token 都被拒绝；admin 会话与 local-admin 放行', async () => {
    writeConfig();
    const adminCookie = await login('admin1', 'AdminPass1!');
    const editorCookie = await login('editor1', 'EditorPass1!');
    const viewerCookie = await login('viewer1', 'ViewerPass1!');
    const editorToken = await mintToken(editorCookie, 'rw-editor', false);
    const viewerToken = await mintToken(viewerCookie, 'ro-viewer', true);
    const adminToken = await mintToken(adminCookie, 'rw-admin', false);

    const body = { scope: 'wse-perm' };
    // editor 会话：无 ops.write → OPS_FORBIDDEN
    const asEditor = await apiCall('POST', '/wiki-sync/enable', { cookie: editorCookie }, body);
    assert.equal(asEditor.status, 403);
    assert.equal(asEditor.body.code, 'OPS_FORBIDDEN');
    // viewer 会话：USER_READONLY
    const asViewer = await apiCall('POST', '/wiki-sync/enable', { cookie: viewerCookie }, body);
    assert.equal(asViewer.status, 403);
    assert.equal(asViewer.body.code, 'USER_READONLY');
    // 只读 Token：TOKEN_READONLY
    const asRoToken = await apiCall('POST', '/wiki-sync/enable', { token: viewerToken }, body);
    assert.equal(asRoToken.status, 403);
    assert.equal(asRoToken.body.code, 'TOKEN_READONLY');
    // 读写 Token（含 admin 签发的）→ ADMIN_ONLY（不是 ops.write 能力不够）
    for (const token of [editorToken, adminToken]) {
      const r = await apiCall('POST', '/wiki-sync/enable', { token }, body);
      assert.equal(r.status, 403, '读写 Token 必须被拒');
      assert.equal(r.body.code, 'ADMIN_ONLY', `Token 应落 ADMIN_ONLY：${JSON.stringify(r.body)}`);
    }
    // preview 同权限：其能力点是 knowledge.read（editor 具备），由 adminOnly 门禁拒绝
    const previewEditor = await apiCall('GET', `/wiki-sync/preview?scope=${scope}`, { cookie: editorCookie });
    assert.equal(previewEditor.status, 403);
    assert.equal(previewEditor.body.code, 'ADMIN_ONLY');
    const previewToken = await apiCall('GET', `/wiki-sync/preview?scope=${scope}`, { token: adminToken });
    assert.equal(previewToken.status, 403);
    assert.equal(previewToken.body.code, 'ADMIN_ONLY');

    // admin 会话：preview 200
    const previewAdmin = await apiCall('GET', `/wiki-sync/preview?scope=${scope}`, { cookie: adminCookie });
    assert.equal(previewAdmin.status, 200);
    assert.equal(previewAdmin.body.canEnable, true);

    // 本机 local-admin（无需登录）：preview 200
    currentClientAddr = '127.0.0.1';
    const previewLocal = await apiCall('GET', `/wiki-sync/preview?scope=${scope}`, {});
    assert.equal(previewLocal.status, 200);
    assert.equal(previewLocal.body.canEnable, true);
  });
});

describe('C. 开启：预检冲突 + 写配置 + 建目录', () => {
  it('数据源冲突在写配置前拒绝（配置零改动）', async () => {
    writeConfig();
    const adminCookie = await login('admin1', 'AdminPass1!');
    const r = await apiCall('POST', '/wiki-sync/enable', { cookie: adminCookie }, { scope: conflictScope });
    assert.equal(r.status, 409);
    assert.equal(r.body.code, 'WIKI_SYNC_DATASOURCE_CONFLICT');
    const raw = readConfigRaw();
    assert.equal((raw.scopes as Record<string, Record<string, unknown>>)[conflictScope]?.wikiSync, undefined, '冲突时不得写配置');
  });

  it('视图名 → 400 VIEW_NOT_WRITABLE；非法 scope → 400 BAD_SCOPE', async () => {
    writeConfig();
    const adminCookie = await login('admin1', 'AdminPass1!');
    const asView = await apiCall('POST', '/wiki-sync/enable', { cookie: adminCookie }, { scope: viewScope });
    assert.equal(asView.status, 400);
    assert.equal(asView.body.code, 'VIEW_NOT_WRITABLE');
    const asBad = await apiCall('POST', '/wiki-sync/enable', { cookie: adminCookie }, { scope: '../bad' });
    assert.equal(asBad.status, 400);
    assert.equal(asBad.body.code, 'BAD_SCOPE');
  });

  it('admin 开启成功：写入 wikiSync、建目录、起首次导出任务', async () => {
    writeConfig();
    const adminCookie = await login('admin1', 'AdminPass1!');
    const r = await apiCall('POST', '/wiki-sync/enable', { cookie: adminCookie }, { scope });
    assert.equal(r.status, 200, `开启失败：${JSON.stringify(r.body)}`);
    assert.equal(r.body.ok, true);
    assert.equal(r.body.changed, true);
    const expectedRoot = path.join(tmpRoot, 'ki-wiki', scope);
    assert.equal(r.body.wikiRoot, expectedRoot);
    assert.equal(typeof r.body.taskId, 'string');
    assert.equal(fs.existsSync(expectedRoot), true, '目标目录应已创建');

    resetConfigCache();
    const cfg = loadConfig();
    const ws = (cfg.scopes as Record<string, { wikiSync?: { enabled?: boolean; sourceDir?: string; autoBackfill?: boolean } }>)[scope]?.wikiSync;
    assert.equal(ws?.enabled, true);
    assert.equal(ws?.sourceDir, expectedRoot);
    assert.equal(ws?.autoBackfill, true);
  });

  it('幂等：已开启后再次开启 → changed=false、不新建任务', async () => {
    const adminCookie = await login('admin1', 'AdminPass1!');
    const r = await apiCall('POST', '/wiki-sync/enable', { cookie: adminCookie }, { scope });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.changed, false);
    assert.equal(r.body.alreadyEnabled, true);
    assert.equal(r.body.taskId, null);
  });
});

describe('D. 首次全量导出任务', () => {
  it('导出任务读写入后的最新配置并写出 wiki 文件，统计落台账', async () => {
    // 复用 C 组开启后的状态：任务可能已完成或进行中，按 scope 找最近一次 wiki-export 任务
    const tasks = listTaskRecords({ dataDir }).filter((t) => t.operation === 'wiki-export' && t.scope === scope);
    assert.ok(tasks.length >= 1, '应存在至少一个 wiki-export 任务');
    const latest = tasks.sort((a, b) => b.createdAt - a.createdAt)[0]!;
    const done = await waitForExportTask(latest.id);
    assert.equal(done.state, 'succeeded', `导出任务应成功：${JSON.stringify(done)}`);
    const result = done.result as { wikiExport?: { total: number; written: number; existed: number; failed: number } } | undefined;
    assert.ok(result?.wikiExport, '任务结果应带 wikiExport 统计');
    assert.equal(result!.wikiExport!.written, 2, '两篇文档应写入 wiki');
    assert.equal(result!.wikiExport!.failed, 0);

    const root = path.join(tmpRoot, 'ki-wiki', scope);
    assert.equal(fs.existsSync(path.join(root, 'docs', 'guide.md')), true);
    assert.equal(fs.existsSync(path.join(root, 'nested', 'deep', 'deep-doc.md')), true);
    assert.equal(fs.readFileSync(path.join(root, 'docs', 'guide.md'), 'utf-8'), '指南正文');

    // 幂等：已存在文件不覆盖
    fs.writeFileSync(path.join(root, 'docs', 'guide.md'), '手写内容', 'utf-8');
    const adminCookie = await login('admin1', 'AdminPass1!');
    const retry = await apiCall('POST', '/wiki-sync/export', { cookie: adminCookie }, { scope });
    assert.equal(retry.status, 200, JSON.stringify(retry.body));
    const retryDone = await waitForExportTask(String(retry.body.taskId));
    assert.equal(retryDone.state, 'succeeded', JSON.stringify(retryDone));
    const retryResult = retryDone.result as { wikiExport?: { written: number; existed: number } };
    assert.equal(retryResult.wikiExport?.written, 0);
    assert.equal(retryResult.wikiExport?.existed, 2);
    assert.equal(fs.readFileSync(path.join(root, 'docs', 'guide.md'), 'utf-8'), '手写内容', '已存在文件不得覆盖');
  });
});

describe('E. 失败恢复：建目录失败不写配置（可重试）', () => {
  it('wikiSink.rootDir 指向不可创建的路径 → 500 WIKI_ROOT_CREATE_FAILED，配置保持未开启', async () => {
    // 让默认 wiki 根落在一个「父路径是文件」的位置：mkdir 必然 ENOTDIR/EEXIST
    const blocker = path.join(tmpRoot, 'not-a-dir');
    fs.writeFileSync(blocker, 'x', 'utf-8');
    writeConfig({ wikiSink: { rootDir: path.join(blocker, 'wiki') } });
    const freshScope = 'wse-mkdir';
    const raw = JSON.parse(fs.readFileSync(cfgPath, 'utf-8')) as Record<string, unknown>;
    (raw.scopes as Record<string, unknown>)[freshScope] = {};
    fs.writeFileSync(cfgPath, JSON.stringify(raw, null, 2), 'utf-8');
    resetConfigCache();
    ensureScopeDir(freshScope);

    const adminCookie = await login('admin1', 'AdminPass1!');
    const r = await apiCall('POST', '/wiki-sync/enable', { cookie: adminCookie }, { scope: freshScope });
    assert.equal(r.status, 500, JSON.stringify(r.body));
    assert.equal(r.body.code, 'WIKI_ROOT_CREATE_FAILED');
    const after = readConfigRaw();
    assert.equal(
      (after.scopes as Record<string, Record<string, unknown>>)[freshScope]?.wikiSync,
      undefined,
      '建目录失败后不得写入 wikiSync（否则重试会被 alreadyEnabled 短路）',
    );
    // 恢复可写根目录后重试应成功（说明没有半成品状态）
    writeConfig();
    resetConfigCache();
    const retry = await apiCall('POST', '/wiki-sync/enable', { cookie: adminCookie }, { scope: freshScope });
    assert.equal(retry.status, 200, JSON.stringify(retry.body));
    assert.equal(retry.body.changed, true);
    assert.equal(typeof retry.body.taskId, 'string');
    await waitForExportTask(String(retry.body.taskId));
    fs.rmSync(blocker, { force: true });
  });
});
