/**
 * 真链路验证：真实 `/open/v1/events` 路由 + 真实事件存储，用 `runEvents`（即 `ki-client events`
 * 的实现）去打，确认客户端与真实服务端契约对得上 —— 单测里打的是 mock，只能证明「按契约定型解析」，
 * 证明不了「契约本身对得上」。
 *
 * 覆盖四种真实分支：
 *   1. 未收口事件 → 阶段/可见性/终态动作（标注不生效）全部正确回显
 *   2. 已收口事件 → 如实回显 closed（不拒绝），客户端提示挂不了
 *   3. 不存在的编号 → 服务端 404 + available，客户端打出清单并返回 1
 *   4. 列表：默认只给未收口；status=all 时含已收口
 *
 * 运行：npx jiti test/open-api-events-client.test.ts
 */

import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import fs from 'node:fs';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';

import { createMcpHttpServer } from '../src/lib/mcp-http.js';
import { registerTestScope, testConfigPath } from './test-config.js';
import { resetConfigCache } from '../src/lib/config.js';
import { ensureScopeDir } from '../src/lib/store.js';
import { allocateShortId, newEventId, writeEvent, writeTypesDoc } from '../src/lib/events/store.js';
import type { EventRecord, EventTypeRecord } from '../src/lib/events/types.js';
import { runEvents } from '../ki-client/src/commands/events.js';
import { parseArgs } from '../ki-client/src/args.js';
import { getJson } from '../ki-client/src/http.js';
import { ClientError } from '../ki-client/src/errors.js';

const scope = `ki-client-events-${Date.now()}`;
registerTestScope(scope);
const rawConfig = JSON.parse(fs.readFileSync(testConfigPath, 'utf-8'));
rawConfig.scopes[scope] = {};
fs.writeFileSync(testConfigPath, JSON.stringify(rawConfig), 'utf-8');
resetConfigCache();
ensureScopeDir(scope);

const typeId = 'et_client_test';
const trashTypeId = 'et_client_trash';
const baseType: EventTypeRecord = {
  id: typeId,
  scope,
  name: '客户端联调类型',
  builtin: false,
  stages: [
    { key: 'st_1', name: '排查中', visibility: 'hidden' },
    { key: 'st_2', name: '已定位', visibility: 'fts-only' },
    { key: 'st_3', name: '已关闭', visibility: 'full' },
  ],
  terminalAction: 'keep',
  fallbackDays: 90,
  revision: 1,
  createdAt: Date.now(),
  updatedAt: Date.now(),
};
writeTypesDoc(scope, {
  version: 1,
  revision: 1,
  types: [baseType, { ...baseType, id: trashTypeId, name: '性能优化', terminalAction: 'trash' }],
});

const base = { scope, typeId, revision: 1, createdAt: Date.now(), updatedAt: Date.now() };
const openEvent: EventRecord = {
  ...base, id: newEventId(), shortId: allocateShortId(scope),
  title: '登录页白屏', stageKey: 'st_2', stageIndex: 1, closedAt: null,
};
const closedEvent: EventRecord = {
  ...base, id: newEventId(), shortId: allocateShortId(scope),
  title: '支付回调丢失', stageKey: 'st_3', stageIndex: 2, closedAt: Date.now(),
};
const trashEvent: EventRecord = {
  ...base, id: newEventId(), shortId: allocateShortId(scope),
  title: '列表首屏慢', typeId: trashTypeId, stageKey: 'st_1', stageIndex: 0, closedAt: null,
};
for (const event of [openEvent, closedEvent, trashEvent]) writeEvent(scope, event);

let handle: { base: string; close: () => Promise<void> };

function buildTestServer(): McpServer {
  const server = new McpServer({ name: 'kisearch', version: '0.0.0-test' });
  server.tool('ping', 'test ping', {}, async () => ({ content: [{ type: 'text', text: 'pong' }] }));
  return server;
}

/** 远端解析：直接构造，不走配置文件（测试不写用户 HOME） */
function remote() {
  return { name: 'test', url: handle.base, token: 'tok-rw', source: 'config' as const };
}

/** 捕获 stdout（`events` 是人读输出，断言要能看到具体行） */
async function capture(fn: () => Promise<number>): Promise<{ code: number; out: string }> {
  const lines: string[] = [];
  const original = console.log;
  console.log = (...parts: unknown[]) => lines.push(parts.join(' '));
  try {
    const code = await fn();
    return { code, out: lines.join('\n') };
  } finally {
    console.log = original;
  }
}

before(async () => {
  const { httpServer, closeAllSessions } = createMcpHttpServer({
    authEnabled: false,
    resolveClientAddr: () => '127.0.0.1',
    resolveTokenAuth: (t: string) => (t === 'tok-rw'
      ? { id: 'tok-rw', scopes: [scope, 'default'], readOnly: false }
      : undefined),
    uploadApi: true,
    downloadApi: true,
    uploadMaxBytes: 8 * 1024 * 1024,
    buildServer: buildTestServer,
  });
  await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', () => resolve()));
  const { port } = httpServer.address() as AddressInfo;
  handle = {
    base: `http://127.0.0.1:${port}`,
    close: async () => {
      await closeAllSessions();
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    },
  };
});

after(async () => {
  await handle.close();
});

describe('真链路：单事件预检', () => {
  it('未收口事件回显阶段可见性与终态动作（标注不生效）', async () => {
    const { code, out } = await capture(() =>
      runEvents(parseArgs(['--scope', scope, '--event', `#${openEvent.shortId}`]), remote()));
    assert.equal(code, 0);
    assert.match(out, new RegExp(`#${openEvent.shortId} 登录页白屏`));
    assert.match(out, /未收口（可以挂）/);
    assert.match(out, /已定位（可见性 fts-only/);
    assert.match(out, /终态动作：keep（当前不生效）/);
    assert.match(out, /收口只改检索档位、不搬文档/);
  });

  it('evt_ 开头的 id 与 #shortId 等价', async () => {
    const { code, out } = await capture(() =>
      runEvents(parseArgs(['--scope', scope, '--event', openEvent.id]), remote()));
    assert.equal(code, 0);
    assert.match(out, new RegExp(`#${openEvent.shortId}`));
  });

  it('trash 类型要回显终态动作但不承诺收口搬文档', async () => {
    const { code, out } = await capture(() =>
      runEvents(parseArgs(['--scope', scope, '--event', `#${trashEvent.shortId}`]), remote()));
    assert.equal(code, 0);
    assert.match(out, /终态动作：trash（当前不生效）/);
    assert.match(out, /去留在删除事件时按逐篇可见性判定/);
    assert.match(out, /可见性 hidden：语义与全文都搜不到/);
  });

  it('已收口事件如实回显，客户端提示挂不了', async () => {
    const { code, out } = await capture(() =>
      runEvents(parseArgs(['--scope', scope, '--event', `#${closedEvent.shortId}`]), remote()));
    assert.equal(code, 0);
    assert.match(out, /已收口（挂不了文档/);
  });
});

describe('真链路：事件不存在 → available 清单', () => {
  it('打出可挂的未收口事件并返回退出码 1', async () => {
    const { code, out } = await capture(() =>
      runEvents(parseArgs(['--scope', scope, '--event', '#9999']), remote()));
    assert.equal(code, 1);
    assert.match(out, /不存在/);
    assert.match(out, new RegExp(`#${openEvent.shortId}  登录页白屏`));
    // 已收口的不该出现在「可挂」清单里
    assert.equal(out.includes('支付回调丢失'), false);
  });

  it('服务端 404 透出可判别的 serverCode（调用方不必匹配文案）', async () => {
    // events 命令内部把「事件不存在」当预期分支消化掉，不会上抛；所以这里直接打 HTTP 层
    // 取证：错误对象必须同时带 SERVER_ERROR 与 serverCode=OPEN_API_EVENT_NOT_FOUND，
    // 且 available 在 details 里（这正是 events 分支判据的来源）。
    await assert.rejects(
      () => getJson(remote(), '/open/v1/events', { scope, event: '#9999' }),
      (err: unknown) => {
        assert.ok(err instanceof ClientError);
        assert.equal(err.code, 'SERVER_ERROR');
        assert.equal(err.serverCode, 'OPEN_API_EVENT_NOT_FOUND');
        const available = err.details?.available as Array<{ shortId: number }>;
        // 未收口的有两个（open + trash 类型那个），已收口的不在清单里
        assert.deepEqual(
          available.map((item) => item.shortId).sort((a, b) => a - b),
          [openEvent.shortId, trashEvent.shortId].sort((a, b) => a - b),
        );
        assert.equal(available.some((item) => item.shortId === closedEvent.shortId), false);
        return true;
      },
    );
  });
});

describe('真链路：列表', () => {
  it('默认只列未收口（open）', async () => {
    const { code, out } = await capture(() => runEvents(parseArgs(['--scope', scope]), remote()));
    assert.equal(code, 0);
    assert.match(out, /status=open/);
    assert.match(out, /登录页白屏/);
    assert.equal(out.includes('支付回调丢失'), false, '默认不含已收口');
  });

  it('--status all 含已收口；--q 按标题过滤', async () => {
    const all = await capture(() => runEvents(parseArgs(['--scope', scope, '--status', 'all']), remote()));
    assert.match(all.out, /支付回调丢失/);

    const filtered = await capture(() => runEvents(parseArgs(['--scope', scope, '--status', 'all', '--q', '支付']), remote()));
    assert.match(filtered.out, /支付回调丢失/);
    assert.equal(filtered.out.includes('登录页白屏'), false);
  });
});