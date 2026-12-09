/**
 * governance-doc-search-scope.test.ts —— 文档搜索的「视图 + 事件归属库」口径
 *
 * 2026-12-09 真机问题：视图下浏览页能按名搜到 B 库文档，事件弹窗（事件在 A 库）搜不到。
 * 根因：弹窗把事件所属库当搜索库，且后端视图分支逐成员 `mustFindEvent` 报错。
 *
 * 本测试锁住四件事：
 *   ① 视图 + eventId 不再把非归属成员桶整体报「事件不存在」；
 *   ② 跨库命中带 `scope` / `matchedBy` / `logicalPath`；
 *   ③ 排除键含来源库：另一库的同组同名文档不被误伤；
 *   ④ `/api/doc/list?withVisibility=1` 与分类页 `q` 都复用同一匹配口径（Group 路径）。
 *
 * 运行：env -u NODE_OPTIONS -u BASH_ENV npx jiti test/governance-doc-search-scope.test.ts
 */

import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';

import { registerTestScope, cleanupTestConfig } from './test-config.js';
import { initScope } from '../src/lib/store.js';
import { getKbDir } from '../src/lib/scope.js';
import { loadConfig } from '../src/lib/config.js';
import { createView, deleteView } from '../src/lib/scope-view.js';
import { executeSyncRelation } from '../src/sync-relation.js';
import { createEvent } from '../src/lib/events/event-service.js';
import { handleApiRequest } from '../src/lib/mcp-http-api.js';

const stamp = Date.now();
const A = `gds-a-${stamp}`;
const B = `gds-b-${stamp}`;
const VIEW = `gds-view-${stamp}`;
const DOC_GROUP = '接口信息/故障分析';
const DOC_NAME = 'bk-incident create_task 创建故障事件任务接口';
const SHARED_GROUP = '共享/同名';
const SHARED_NAME = '跨库同名文档';

let base = '';
let close = (): Promise<void> => Promise.resolve();
let eventId = '';

async function startServer(): Promise<{ base: string; close: () => Promise<void> }> {
  const server = http.createServer((req, res) => {
    // 全量 API 入口：治理路由 + /api/doc/list 都在这里（withVisibility 只在 doc/list 上）
    void handleApiRequest(req, res, new URL(req.url ?? '/', 'http://127.0.0.1'), {
      authEnabled: false,
      localAdmin: true,
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const { port } = server.address() as AddressInfo;
  return {
    base: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

async function getJson(p: string): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await fetch(`${base}${p}`);
  return { status: res.status, body: await res.json() as Record<string, unknown> };
}

before(async () => {
  for (const s of [A, B]) {
    registerTestScope(s);
    initScope(s);
  }
  const bDoc = await executeSyncRelation({
    scope: B, group: DOC_GROUP, relation: DOC_NAME, moduleInfo: '# doc', vector: false,
  });
  assert.equal(bDoc.ok, true, bDoc.ok ? '' : bDoc.error);
  // 两库同组同名：验证排除键必须带来源库
  for (const s of [A, B]) {
    const r = await executeSyncRelation({
      scope: s, group: SHARED_GROUP, relation: SHARED_NAME, moduleInfo: '# shared', vector: false,
    });
    assert.equal(r.ok, true, r.ok ? '' : r.error);
  }
  // 事件在 A，挂 A 库的同名文档（这样 A 库这条会被排除，B 库那条不应被误伤）
  const event = await createEvent(A, {
    title: '跨库参考文档复现',
    typeId: 'et_1',
    docs: [{ group: SHARED_GROUP, name: SHARED_NAME }],
  });
  eventId = event.id;
  createView(loadConfig(), VIEW, [A, B]);

  const started = await startServer();
  base = started.base;
  close = started.close;
});

after(async () => {
  await close();
  try { deleteView(loadConfig(), VIEW); } catch { /* noop */ }
  for (const s of [A, B]) {
    const dir = getKbDir(s);
    if (fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
  }
  cleanupTestConfig();
});

describe('文档搜索：视图 + 事件归属库', { timeout: 120_000 }, () => {
  it('视图 + eventId：B 库文档命中，非归属成员桶不再报「事件不存在」', async () => {
    const { status, body } = await getJson(
      `/api/governance/docs/search?scope=${encodeURIComponent(VIEW)}&q=${encodeURIComponent('创建故障事件任务接口')}&eventId=${encodeURIComponent(eventId)}`,
    );
    assert.equal(status, 200);
    const hits = body.hits as Array<Record<string, unknown>>;
    assert.equal(hits.length, 1);
    assert.equal(hits[0].scope, B);
    assert.equal(hits[0].name, DOC_NAME);
    assert.equal(hits[0].matchedBy, 'name');
    assert.equal(hits[0].logicalPath, `${DOC_GROUP}/${DOC_NAME}`);
    const buckets = body.buckets as Array<{ scope: string; total?: number; error?: string }>;
    assert.equal(buckets.find((b) => b.scope === B)?.error, undefined, 'B 库不能报错');
    assert.equal(buckets.find((b) => b.scope === B)?.total, 1);
  });

  it('视图 + eventId：排除键含来源库，B 库同组同名文档不被 A 库成员误伤', async () => {
    const { status, body } = await getJson(
      `/api/governance/docs/search?scope=${encodeURIComponent(VIEW)}&q=${encodeURIComponent(SHARED_NAME)}&eventId=${encodeURIComponent(eventId)}`,
    );
    assert.equal(status, 200);
    const hits = body.hits as Array<Record<string, unknown>>;
    assert.deepEqual(hits.map((h) => h.scope), [B], 'A 库成员被排除，B 库同名文档必须保留');
  });

  it('Group 路径检索：分类页 q 复用同一匹配口径', async () => {
    const { status, body } = await getJson(
      `/api/governance/docs?scope=${encodeURIComponent(VIEW)}&q=${encodeURIComponent('故障分析')}`,
    );
    assert.equal(status, 200);
    const items = body.items as Array<{ scope?: string; group: string; name: string }>;
    assert.ok(items.some((item) => item.name === DOC_NAME && item.group === DOC_GROUP));
  });

  it('/api/doc/list?withVisibility=1：命中带 visibility / event 治理元数据', async () => {
    const { status, body } = await getJson(
      `/api/doc/list?scope=${encodeURIComponent(VIEW)}&q=${encodeURIComponent(SHARED_NAME)}&withVisibility=1&limit=10`,
    );
    assert.equal(status, 200);
    const buckets = body.buckets as Array<{ scope: string; docs: Array<Record<string, unknown>> }>;
    const aDoc = buckets.find((b) => b.scope === A)?.docs.find((d) => d.name === SHARED_NAME);
    const bDoc = buckets.find((b) => b.scope === B)?.docs.find((d) => d.name === SHARED_NAME);
    assert.ok(aDoc, 'A 库文档必须返回');
    assert.ok(bDoc, 'B 库文档必须返回');
    assert.equal(typeof aDoc.visibility, 'string');
    assert.equal((aDoc.event as { id?: string } | undefined)?.id, eventId, 'A 库成员应带所属事件');
    assert.equal(typeof bDoc.visibility, 'string');
    assert.equal(bDoc.event, undefined, 'B 库同名文档不能误标所属事件');
  });
});
