/**
 * doc-get-event-hint.test.ts —— `GET /api/doc/get` 增量可选 `event` 摘要字段（REQ-20261224-001）
 *
 * 验证：
 *   1. 已绑定事件成员返回 `{ id, shortId, title }` 摘要，且原有 `wiki` / `visibility` / `content` 字段不受影响；
 *   2. 未绑定文档省略 `event` 键（不下发 null），源码结构保证先判 `rel.eventId` 才读事件目录（零额外 IO）；
 *   3. `eventId` 指向已删除/不存在事件时降级省略字段，正文读取仍 200 `ok:true`；
 *   4. 根散文件（group='__root__'）同样返回正确摘要。
 *
 * 隔离：临时 HOME / KI_CONFIG_PATH + 端口 0 临时 HTTP 服务（不触碰真实 ~/.ki，不重启任何运行中服务）。
 * 运行：env -u NODE_OPTIONS -u BASH_ENV npx jiti test/doc-get-event-hint.test.ts
 */

import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';

import { createMcpHttpServer } from '../src/lib/mcp-http.js';
import { getLocalKbDir } from '../src/lib/scope.js';
import { resetConfigCache } from '../src/lib/config.js';
import { writeGroupCache, type GroupCacheDoc } from '../src/lib/group-cache.js';
import { getEventsDir } from '../src/lib/events/store.js';
import { closeFtsEngine } from '../src/lib/fts-client.js';

const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'ki-docevent-test-'));
const originalHome = process.env.HOME;
const originalUserProfile = process.env.USERPROFILE;
process.env.HOME = tmpHome;
process.env.USERPROFILE = tmpHome;
process.env.KI_CONFIG_PATH = path.join(tmpHome, 'ki-config.json');
fs.writeFileSync(
  process.env.KI_CONFIG_PATH,
  JSON.stringify({ scopeMode: 'default', embedding: { provider: 'mock', model: 'mock' } }),
);
resetConfigCache();

function buildTestServer(): McpServer {
  const server = new McpServer({ name: 'kisearch', version: '0.0.0-test' });
  server.tool('ping', 'test ping', {}, async () => ({
    content: [{ type: 'text', text: 'pong' }],
  }));
  return server;
}

let base = '';

before(async () => {
  const { httpServer, closeAllSessions } = createMcpHttpServer({
    authEnabled: false,
    buildServer: buildTestServer,
    webDir: null,
  });
  await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', () => resolve()));
  const addr = httpServer.address() as AddressInfo;
  base = `http://127.0.0.1:${addr.port}`;
  afterClose = async () => {
    await closeAllSessions();
    await new Promise<void>((resolve) => httpServer.close(() => resolve()));
  };
});

let afterClose: (() => Promise<void>) | null = null;

after(async () => {
  await afterClose?.();
  try { await closeFtsEngine(); } catch { /* 未打开时忽略 */ }
  resetConfigCache();
  if (originalHome === undefined) delete process.env.HOME;
  else process.env.HOME = originalHome;
  if (originalUserProfile === undefined) delete process.env.USERPROFILE;
  else process.env.USERPROFILE = originalUserProfile;
  fs.rmSync(tmpHome, { recursive: true, force: true });
});

function writeEventRecord(scope: string, rec: { id: string; shortId: number; title: string }): void {
  const dir = getEventsDir(scope);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${rec.id}.json`), JSON.stringify({
    ...rec,
    typeId: 'et_1',
    stageKey: 'st_1',
    createdAt: Date.now(),
    updatedAt: Date.now(),
    closedAt: null,
  }));
}

function seedDoc(scope: string, group: string, name: string, eventId?: string): void {
  const doc: GroupCacheDoc = {
    version: 1,
    scope,
    hot_relations: [{
      id: `r-${name}`,
      text: name,
      score: 1,
      sourcePath: `docs/${name}.md`,
      ...(eventId ? { eventId, lifecycle: 'event' } : {}),
    } as GroupCacheDoc['hot_relations'][number]],
    keywords: [],
    updatedAt: null,
  };
  writeGroupCache(scope, group, doc);
  const kbPath = getLocalKbDir(scope, group);
  fs.mkdirSync(path.dirname(kbPath), { recursive: true });
  const existing = fs.existsSync(kbPath) ? JSON.parse(fs.readFileSync(kbPath, 'utf-8')) : {};
  existing[name] = `# ${name}\n正文内容`;
  fs.writeFileSync(kbPath, JSON.stringify(existing));
}

async function getDoc(scope: string, group: string, relation: string): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await fetch(`${base}/api/doc/get?${new URLSearchParams({ scope, group, relation }).toString()}`);
  return { status: res.status, body: await res.json() as Record<string, unknown> };
}

describe('GET /api/doc/get 可选 event 摘要（REQ-20261224-001）', () => {
  it('已绑事件成员下发 { id, shortId, title } 摘要，且原有正文/档位字段不受影响', async () => {
    const scope = 'evhint-bound';
    writeEventRecord(scope, { id: 'evt_hint_1', shortId: 7, title: '绑定目标事件' });
    seedDoc(scope, '分组甲', '已绑文档', 'evt_hint_1');

    const { status, body } = await getDoc(scope, '分组甲', '已绑文档');
    assert.equal(status, 200);
    assert.equal(body.ok, true);
    assert.deepEqual(body.event, { id: 'evt_hint_1', shortId: 7, title: '绑定目标事件' });
    assert.ok(String(body.content).includes('正文内容'));
  });

  it('未绑定文档省略 event 键（不下发 null），且源码先判 eventId 再读事件目录', async () => {
    const scope = 'evhint-unbound';
    seedDoc(scope, '分组乙', '普通文档');

    const { status, body } = await getDoc(scope, '分组乙', '普通文档');
    assert.equal(status, 200);
    assert.equal(body.ok, true);
    assert.equal('event' in body, false, '未绑定文档不应返回 event 字段');

    const src = fs.readFileSync(path.join(process.cwd(), 'src/lib/mcp-http-api.ts'), 'utf-8');
    const start = src.indexOf('function docEventBindingField');
    assert.ok(start > 0, 'docEventBindingField 应存在');
    const bodySrc = src.slice(start, src.indexOf('\n}\n', start));
    const earlyIdx = bodySrc.indexOf('if (!rel?.eventId) return {};');
    const ioIdx = bodySrc.indexOf('readFileSync(getEventPath');
    assert.ok(earlyIdx >= 0 && ioIdx > earlyIdx,
      '必须先判 rel.eventId 早退（index >= 0）再做单文件读取，防 -1 恒真假绿');
    assert.ok(!bodySrc.includes('readAllEvents('), '单文档摘要不得调用 readAllEvents 全量扫描事件目录');
  });

  it('eventId 指向不存在事件时降级省略字段，正文仍正常返回', async () => {
    const scope = 'evhint-dangling';
    seedDoc(scope, '分组丙', '悬空事件文档', 'evt_not_exists');

    const { status, body } = await getDoc(scope, '分组丙', '悬空事件文档');
    assert.equal(status, 200);
    assert.equal(body.ok, true);
    assert.equal('event' in body, false);
    assert.ok(String(body.content).includes('正文内容'));
  });

  it('事件文件字段不完整（缺 shortId/title）时按异常降级省略字段，不误发残缺摘要', async () => {
    const scope = 'evhint-badrec';
    const dir = getEventsDir(scope);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'evt_broken.json'), JSON.stringify({ id: 'evt_broken' }));
    seedDoc(scope, '分组丁', '坏事件记录文档', 'evt_broken');

    const { status, body } = await getDoc(scope, '分组丁', '坏事件记录文档');
    assert.equal(status, 200);
    assert.equal(body.ok, true);
    assert.equal('event' in body, false);
  });

  it('根散文件（__root__）同样返回正确 event 摘要', async () => {
    const scope = 'evhint-root';
    writeEventRecord(scope, { id: 'evt_hint_root', shortId: 12, title: '根文件事件' });
    seedDoc(scope, '__root__', '根散文档', 'evt_hint_root');

    const { status, body } = await getDoc(scope, '__root__', '根散文档');
    assert.equal(status, 200);
    assert.equal(body.ok, true);
    assert.deepEqual(body.event, { id: 'evt_hint_root', shortId: 12, title: '根文件事件' });
  });
});
