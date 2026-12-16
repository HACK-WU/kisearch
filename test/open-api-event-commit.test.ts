/**
 * open-api-event-commit.test.ts —— `POST /open/v1/events/commit`（REQ-20261215-005）
 *
 * 覆盖：路由 / 鉴权（Bearer 写 Token、只读 Token、scope 越权）/ uploadApi 开关 /
 *       ping 能力位 / 事件不存在 available / 成功写入与同 hash 幂等 /
 *       origin·branch 冲突 / 非法字段 / 只读库拒绝。
 *
 * 运行：env -u NODE_OPTIONS -u BASH_ENV npx jiti test/open-api-event-commit.test.ts
 */

import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';

import { registerTestScope, cleanupTestConfig, testConfigPath } from './test-config.js';
import { createMcpHttpServer } from '../src/lib/mcp-http.js';
import { resetConfigCache } from '../src/lib/config.js';
import type { TokenAuth } from '../src/lib/mcp-token.js';
import { initScope } from '../src/lib/store.js';
import { createEvent } from '../src/lib/events/event-service.js';
import { readCommitsDoc } from '../src/lib/events/commits-store.js';

const TAG = `${Date.now()}`.slice(-6);
const SCOPE = `oa-event-commit-${TAG}`;
const SCOPE_RO = `oa-event-commit-ro-${TAG}`;
registerTestScope(SCOPE);
registerTestScope(SCOPE_RO);

const TOKENS: Record<string, TokenAuth> = {
  'tok-rw': { id: 'tok-rw', scopes: [SCOPE, SCOPE_RO], readOnly: false },
  'tok-ro': { id: 'tok-ro', scopes: [SCOPE, SCOPE_RO], readOnly: true },
  'tok-other': { id: 'tok-other', scopes: ['some-other-scope'], readOnly: false },
};

function buildTestServer(): McpServer {
  const server = new McpServer({ name: 'kisearch', version: '0.0.0-test' });
  server.tool('ping', 'test ping', {}, async () => ({ content: [{ type: 'text', text: 'pong' }] }));
  return server;
}

interface Handle { base: string; close: () => Promise<void> }

async function start(uploadApi: boolean): Promise<Handle> {
  const { httpServer, closeAllSessions } = createMcpHttpServer({
    authEnabled: false,
    resolveClientAddr: () => '127.0.0.1',
    resolveTokenAuth: (t: string) => TOKENS[t],
    uploadApi,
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

interface Reply { status: number; body: any; headers: Headers }

async function call(
  base: string,
  pathname: string,
  init: { method?: string; token?: string; body?: unknown } = {},
): Promise<Reply> {
  const headers: Record<string, string> = {};
  if (init.token) headers.Authorization = `Bearer ${init.token}`;
  let body: string | undefined;
  if (init.body !== undefined) {
    headers['Content-Type'] = 'application/json';
    body = typeof init.body === 'string' ? init.body : JSON.stringify(init.body);
  }
  const res = await fetch(`${base}${pathname}`, { method: init.method ?? 'GET', headers, ...(body ? { body } : {}) });
  const text = await res.text();
  let parsed: any;
  try { parsed = JSON.parse(text); } catch { parsed = text; }
  return { status: res.status, body: parsed, headers: res.headers };
}

function postCommit(base: string, scope: string, body: unknown, token = 'tok-rw'): Promise<Reply> {
  return call(base, `/open/v1/events/commit?scope=${encodeURIComponent(scope)}`, {
    method: 'POST', token, body,
  });
}

function markReadonly(scope: string): void {
  const cfg = JSON.parse(fs.readFileSync(testConfigPath, 'utf-8')) as Record<string, unknown>;
  const list = new Set<string>(Array.isArray(cfg.scopeReadonly) ? (cfg.scopeReadonly as string[]) : []);
  list.add(scope);
  cfg.scopeReadonly = [...list];
  fs.writeFileSync(testConfigPath, JSON.stringify(cfg), 'utf-8');
  resetConfigCache();
}

let openApi: Handle;
let closedApi: Handle;

before(async () => {
  initScope(SCOPE);
  initScope(SCOPE_RO);
  markReadonly(SCOPE_RO);
  fs.writeFileSync(path.join(path.dirname(testConfigPath), 'views.json'), JSON.stringify({
    version: 2,
    views: {
      'e2e-view': { id: 'v_e2e', members: [SCOPE], createdAt: new Date(0).toISOString(), revision: 0 },
    },
  }), 'utf-8');
  openApi = await start(true);
  closedApi = await start(false);
});

after(async () => {
  await openApi?.close();
  await closedApi?.close();
  cleanupTestConfig();
});

const HASH_1 = 'abcdef1234567890abcdef1234567890abcdef12';
const HASH_2 = '1111222233334444555566667777888899990000';
const BASE_COMMIT = {
  branch: 'feat/auto-commit',
  origin: 'https://github.com/team/monitor.git',
  hash: HASH_1,
  description: 'feat: add auto commit report',
  committedAt: '2026-12-15T10:30:00+08:00',
};

describe('① 路由 / 鉴权 / 开关 / 能力位', () => {
  it('ping 回显 capabilities.eventRecord.commit；uploadApi=false 时为 false', async () => {
    const open = await call(openApi.base, `/open/v1/ping?scope=${SCOPE}`, { token: 'tok-rw' });
    assert.equal(open.status, 200);
    assert.equal(open.body.capabilities?.eventRecord?.commit, true);

    const closed = await call(closedApi.base, `/open/v1/ping?scope=${SCOPE}`, { token: 'tok-rw' });
    assert.equal(closed.status, 200);
    assert.equal(closed.body.capabilities?.eventRecord?.commit, false);
  });

  it('无 token → 401；只读 Token → 403；越权 scope → 403', async () => {
    const none = await call(openApi.base, `/open/v1/events/commit?scope=${SCOPE}`, { method: 'POST', body: {} });
    assert.equal(none.status, 401);
    assert.equal(none.body.code, 'OPEN_API_TOKEN_REQUIRED');

    const ro = await postCommit(openApi.base, SCOPE, {}, 'tok-ro');
    assert.equal(ro.status, 403);
    assert.equal(ro.body.code, 'OPEN_API_TOKEN_READONLY');

    const other = await postCommit(openApi.base, SCOPE, {}, 'tok-other');
    assert.equal(other.status, 403);
    assert.equal(other.body.code, 'OPEN_API_SCOPE_FORBIDDEN');
  });

  it('uploadApi=false → 404（不泄露存在性）；方法不符 → 405 Allow POST', async () => {
    const closed = await postCommit(closedApi.base, SCOPE, { event: '#1' });
    assert.equal(closed.status, 404);
    assert.equal(closed.body.code, 'OPEN_API_NOT_FOUND');

    const wrong = await call(openApi.base, `/open/v1/events/commit?scope=${SCOPE}`, { token: 'tok-rw' });
    assert.equal(wrong.status, 405);
    assert.equal(wrong.body.code, 'OPEN_API_METHOD_NOT_ALLOWED');
    assert.equal(wrong.headers.get('allow'), 'POST');
  });
});

describe('② 成功写入与同 hash 幂等', () => {
  it('上报成功 → 返回 commit 与 duplicate=false；重复同 hash → duplicate=true 同一条记录', async () => {
    const ev = await createEvent(SCOPE, { title: 'OA commit', typeId: 'et_1' });
    const first = await postCommit(openApi.base, SCOPE, { event: `#${ev.shortId}`, ...BASE_COMMIT });
    assert.equal(first.status, 200, JSON.stringify(first.body));
    assert.equal(first.body.ok, true);
    assert.equal(first.body.scope, SCOPE);
    assert.equal(first.body.event, `#${ev.shortId}`);
    assert.equal(first.body.duplicate, false);
    assert.match(first.body.commit.id, /^cmt_/);
    assert.equal(first.body.commit.branch, BASE_COMMIT.branch);
    assert.equal(first.body.commit.hash, HASH_1);
    assert.equal(first.body.commit.description, BASE_COMMIT.description);
    assert.equal(first.body.commit.committedAt, Date.parse(BASE_COMMIT.committedAt));
    assert.equal(readCommitsDoc(SCOPE, ev.id)?.commits.length, 1);

    const again = await postCommit(openApi.base, SCOPE, {
      event: `#${ev.shortId}`, ...BASE_COMMIT, description: 'changed description ignored',
    });
    assert.equal(again.status, 200);
    assert.equal(again.body.duplicate, true);
    assert.equal(again.body.commit.id, first.body.commit.id);
    assert.equal(again.body.commit.description, BASE_COMMIT.description);
    assert.equal(readCommitsDoc(SCOPE, ev.id)?.commits.length, 1);

    const second = await postCommit(openApi.base, SCOPE, {
      event: ev.id, ...BASE_COMMIT, hash: HASH_2, description: 'fix: second commit',
    });
    assert.equal(second.status, 200);
    assert.equal(second.body.duplicate, false);
    assert.equal(readCommitsDoc(SCOPE, ev.id)?.commits.length, 2);
    assert.equal(readCommitsDoc(SCOPE, ev.id)?.branch, BASE_COMMIT.branch);
  });

  it('数字 event（正整数 shortId）与错误文案一致，可正常上报', async () => {
    const ev = await createEvent(SCOPE, { title: 'OA 数字事件', typeId: 'et_1' });
    const res = await postCommit(openApi.base, SCOPE, {
      event: ev.shortId,
      ...BASE_COMMIT,
      branch: 'feat/numeric-event',
      origin: 'https://github.com/team/numeric.git',
      hash: '2222333344445555666677778888999900001111',
    });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.ok, true);
    assert.equal(res.body.event, `#${ev.shortId}`);
    assert.equal(res.body.duplicate, false);
  });
});

describe('③ 错误映射与安全边界', () => {
  it('origin 不一致 → 409 ORIGIN_MISMATCH；branch 不一致 → 409 BRANCH_MISMATCH', async () => {
    const ev = await createEvent(SCOPE, { title: 'OA 冲突', typeId: 'et_1' });
    const first = await postCommit(openApi.base, SCOPE, { event: ev.id, ...BASE_COMMIT });
    assert.equal(first.status, 200);

    const originBad = await postCommit(openApi.base, SCOPE, {
      event: ev.id, ...BASE_COMMIT, hash: HASH_2, origin: 'https://github.com/team/other.git',
    });
    assert.equal(originBad.status, 409);
    assert.equal(originBad.body.code, 'OPEN_API_EVENT_COMMIT_ORIGIN_MISMATCH');
    assert.equal(originBad.body.existingOrigin, BASE_COMMIT.origin);
    assert.equal(originBad.body.providedOrigin, 'https://github.com/team/other.git');
    assert.match(originBad.body.hint, /origin/);

    const branchBad = await postCommit(openApi.base, SCOPE, {
      event: ev.id, ...BASE_COMMIT, hash: HASH_2, branch: 'feat/other',
    });
    assert.equal(branchBad.status, 409);
    assert.equal(branchBad.body.code, 'OPEN_API_EVENT_COMMIT_BRANCH_MISMATCH');
    assert.equal(branchBad.body.existingBranch, BASE_COMMIT.branch);
    assert.equal(branchBad.body.providedBranch, 'feat/other');
    assert.match(branchBad.body.hint, /分支/);
    assert.equal(readCommitsDoc(SCOPE, ev.id)?.commits.length, 1);
  });

  it('非法字段 → 400 RECORD_INVALID；事件不存在 → 404 + available；缺 event / 坏 JSON → 400', async () => {
    const ev = await createEvent(SCOPE, { title: 'OA 校验', typeId: 'et_1' });
    const badHash = await postCommit(openApi.base, SCOPE, { event: ev.id, ...BASE_COMMIT, hash: 'xyz' });
    assert.equal(badHash.status, 400);
    assert.equal(badHash.body.code, 'OPEN_API_EVENT_RECORD_INVALID');

    const missingBranch = await postCommit(openApi.base, SCOPE, { event: ev.id, origin: BASE_COMMIT.origin, hash: HASH_1 });
    assert.equal(missingBranch.status, 400);
    assert.equal(missingBranch.body.code, 'OPEN_API_EVENT_RECORD_INVALID');

    const missingEvent = await postCommit(openApi.base, SCOPE, { ...BASE_COMMIT });
    assert.equal(missingEvent.status, 400);
    assert.equal(missingEvent.body.code, 'OPEN_API_BAD_REQUEST');

    const badJson = await postCommit(openApi.base, SCOPE, '{not json');
    assert.equal(badJson.status, 400);
    assert.equal(badJson.body.code, 'OPEN_API_BAD_REQUEST');

    const notFound = await postCommit(openApi.base, SCOPE, { event: '#999999', ...BASE_COMMIT });
    assert.equal(notFound.status, 404);
    assert.equal(notFound.body.code, 'OPEN_API_EVENT_NOT_FOUND');
    assert.ok(Array.isArray(notFound.body.available));
    const ids = (notFound.body.available as Array<{ id: string }>).map((x) => x.id);
    assert.ok(ids.includes(ev.id), '未收口事件应出现在 available 里');
  });

  it('只读库 → 403 OPEN_API_SCOPE_READONLY', async () => {
    const res = await postCommit(openApi.base, SCOPE_RO, { event: '#1', ...BASE_COMMIT });
    assert.equal(res.status, 403);
    assert.equal(res.body.code, 'OPEN_API_SCOPE_READONLY');
  });

  it('视图名 → 400 OPEN_API_VIEW_NOT_WRITABLE', async () => {
    const res = await postCommit(openApi.base, 'e2e-view', { event: '#1', ...BASE_COMMIT });
    assert.equal(res.status, 400);
    assert.equal(res.body.code, 'OPEN_API_VIEW_NOT_WRITABLE');
  });
});
