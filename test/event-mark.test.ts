/**
 * event-mark.test.ts —— 事件标记（2026-12-28）
 *
 * 运行：env -u NODE_OPTIONS -u BASH_ENV npx jiti test/event-mark.test.ts
 *
 * 钉住四条语义：
 *   1. 只写 `markedAt`，**不动** `updatedAt` / `revision`（标记是列表偏好，不是内容变更）；
 *   2. 幂等：重复标记 / 重复取消都不报错；取消是**删字段**；
 *   3. `status=marked` 严格按标记过滤（含已收口），**不受置顶免疫影响** ——
 *      未标记的置顶项不得混进「已标记」结果；
 *   4. 列表 / 详情 DTO 透出 `markedAt`；HTTP POST /mark 真跑一次。
 */

import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';

import { registerTestScope, cleanupTestConfig } from './test-config.js';
import { initScope } from '../src/lib/store.js';
import { getKbDir } from '../src/lib/scope.js';
import { createEventWithBinding, listEvents, setEventMarked, setEventPinned, transitionEvent } from '../src/lib/events/event-service.js';
import { isEventMarked, readAllEvents, findEventIn } from '../src/lib/events/store.js';
import { getEventDetail } from '../src/lib/events/event-detail.js';
import { handleGovernanceRoutes } from '../src/lib/governance-http.js';

const scope = `event-mark-${Date.now()}`;

async function mkEvent(title: string, typeId = 'et_1'): Promise<string> {
  const outcome = await createEventWithBinding(scope, { title, typeId });
  return outcome.event.id;
}

const tick = (ms = 5): Promise<void> => new Promise((r) => setTimeout(r, ms));

before(() => {
  registerTestScope(scope);
  initScope(scope);
});

after(() => {
  const kbDir = getKbDir(scope);
  if (fs.existsSync(kbDir)) fs.rmSync(kbDir, { recursive: true, force: true });
  cleanupTestConfig();
});

describe('① 落盘语义：只写 markedAt', () => {
  it('标记后 markedAt 有值，updatedAt / revision 原样', async () => {
    const id = await mkEvent('会被标记的事件');
    const before = findEventIn(readAllEvents(scope), id)!;
    const marked = await setEventMarked(scope, id, true);

    assert.equal(isEventMarked(marked), true);
    assert.equal(typeof marked.markedAt, 'number');
    assert.equal(marked.updatedAt, before.updatedAt, '标记不得改动 updatedAt（否则「最近更新」排序会莫名变化）');
    assert.equal(marked.revision, before.revision, '标记不得 bump revision（否则正在编辑描述的人会撞 409）');

    const stored = findEventIn(readAllEvents(scope), id)!;
    assert.equal(isEventMarked(stored), true, '必须真的落盘，不能只改内存对象');
  });

  it('重复标记幂等：markedAt 不变、不抛错', async () => {
    const id = await mkEvent('幂等标记');
    const first = await setEventMarked(scope, id, true);
    await tick();
    const again = await setEventMarked(scope, id, true);
    assert.equal(again.markedAt, first.markedAt, '已在目标态时不应重写时间戳');
  });

  it('取消标记 = 删字段（不是写 0 / false）', async () => {
    const id = await mkEvent('取消标记');
    await setEventMarked(scope, id, true);
    const off = await setEventMarked(scope, id, false);
    assert.equal('markedAt' in off, false, '取消后不得残留 markedAt 键');
    assert.equal(isEventMarked(off), false);
    await setEventMarked(scope, id, false);
  });

  it('事件不存在 → EVENT_NOT_FOUND', async () => {
    await assert.rejects(
      () => setEventMarked(scope, 'evt_not_exist', true),
      (err: { code?: string }) => err.code === 'EVENT_NOT_FOUND',
    );
  });
});

describe('② 列表：status=marked 严格按标记过滤，不受置顶免疫影响', () => {
  const listScope = `${scope}-list`;
  let openMarkedId = '';
  let closedMarkedId = '';
  let openUnmarkedId = '';
  let pinnedUnmarkedId = '';

  before(async () => {
    registerTestScope(listScope);
    initScope(listScope);
    const a = await createEventWithBinding(listScope, { title: '未收口已标记', typeId: 'et_1' });
    const b = await createEventWithBinding(listScope, { title: '已收口已标记', typeId: 'et_1' });
    const c = await createEventWithBinding(listScope, { title: '未收口未标记', typeId: 'et_1' });
    const d = await createEventWithBinding(listScope, { title: '未标记但置顶', typeId: 'et_1' });
    openMarkedId = a.event.id;
    closedMarkedId = b.event.id;
    openUnmarkedId = c.event.id;
    pinnedUnmarkedId = d.event.id;

    await transitionEvent(listScope, { event: closedMarkedId, stage: 'st_4', by: 'user' });
    await setEventMarked(listScope, openMarkedId, true);
    await setEventMarked(listScope, closedMarkedId, true);
    await setEventPinned(listScope, pinnedUnmarkedId, true);
  });

  after(() => {
    const kbDir = getKbDir(listScope);
    if (fs.existsSync(kbDir)) fs.rmSync(kbDir, { recursive: true, force: true });
  });

  const ids = (r: ReturnType<typeof listEvents>): string[] => r.items.map((i) => i.event.id);

  it('status=marked 返回所有已标记（未收口 + 已收口），不含未标记项', () => {
    const r = listEvents(listScope, { status: 'marked' });
    assert.deepEqual(new Set(ids(r)), new Set([openMarkedId, closedMarkedId]));
    assert.ok(!ids(r).includes(openUnmarkedId), '未标记事件不得出现');
  });

  it('status=marked 即使 includePinned=true 也不免疫：未标记的置顶项不得混入', () => {
    const r = listEvents(listScope, { status: 'marked', includePinned: true });
    assert.deepEqual(new Set(ids(r)), new Set([openMarkedId, closedMarkedId]));
    assert.ok(!ids(r).includes(pinnedUnmarkedId), '置顶免疫不得覆盖标记筛选');
  });

  it('status=marked + typeId 类型筛选仍生效', () => {
    const r = listEvents(listScope, { status: 'marked', typeId: 'et_2' });
    assert.deepEqual(ids(r), [], 'et_2 下没有已标记事件');
  });

  it('status=marked + q 关键词仍严格匹配', () => {
    const r = listEvents(listScope, { status: 'marked', q: '已收口' });
    assert.deepEqual(ids(r), [closedMarkedId]);
  });

  it('标记不影响 pin 的置顶免疫：includePinned 下未标记置顶项照旧免疫状态筛选', async () => {
    const r = listEvents(listScope, { status: 'closed', includePinned: true });
    assert.ok(ids(r).includes(pinnedUnmarkedId), '置顶语义维持原样，未被标记改动');
  });

  it('列表项视图透出 markedAt（undefined 表示未标记）', () => {
    const r = listEvents(listScope, { status: 'all' });
    const item = r.items.find((i) => i.event.id === openMarkedId);
    assert.ok(item, '已标记事件应在 all 结果里');
    assert.equal(typeof item!.event.markedAt, 'number');
  });
});

describe('③ 详情 DTO 透出 markedAt', () => {
  it('MCP 详情白名单含 markedAt（未标记为 null）', async () => {
    const id = await mkEvent('详情标记');
    const before = getEventDetail(scope, { ref: id });
    assert.equal(before.event.markedAt, null, '未标记事件详情应为 null');
    await setEventMarked(scope, id, true);
    const after = getEventDetail(scope, { ref: id });
    assert.equal(typeof after.event.markedAt, 'number');
  });
});

describe('④ HTTP 路由（handler 真跑一次）', () => {
  const httpScope = `${scope}-http`;

  async function startServer(): Promise<{ base: string; close: () => Promise<void> }> {
    const server = http.createServer((req, res) => {
      void handleGovernanceRoutes(req, res, new URL(req.url ?? '/', 'http://127.0.0.1'), { authScopes: null })
        .then((handled) => { if (!handled) { res.writeHead(404); res.end(); } });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const { port } = server.address() as AddressInfo;
    return {
      base: `http://127.0.0.1:${port}`,
      close: () => new Promise<void>((resolve) => server.close(() => resolve())),
    };
  }

  before(() => {
    registerTestScope(httpScope);
    initScope(httpScope);
  });

  after(() => {
    const kbDir = getKbDir(httpScope);
    if (fs.existsSync(kbDir)) fs.rmSync(kbDir, { recursive: true, force: true });
  });

  it('POST /mark → 200 + hint；GET 列表 status=marked 可见', { timeout: 10_000 }, async () => {
    const created = await createEventWithBinding(httpScope, { title: 'HTTP 标记', typeId: 'et_1' });
    const { base, close } = await startServer();
    try {
      const res = await fetch(`${base}/api/governance/events/${created.event.id}/mark`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ scope: httpScope, marked: true }),
      });
      assert.equal(res.status, 200);
      const payload = await res.json() as { ok: boolean; marked: boolean; hint: string; event: { markedAt?: number } };
      assert.equal(payload.ok, true);
      assert.equal(payload.marked, true);
      assert.equal(typeof payload.event.markedAt, 'number');
      assert.match(payload.hint, /标记/);

      const listRes = await fetch(`${base}/api/governance/events?scope=${httpScope}&status=marked`);
      const list = await listRes.json() as { events: Array<{ id: string; markedAt?: number }> };
      assert.deepEqual(list.events.map((e) => e.id), [created.event.id]);
      assert.equal(typeof list.events[0].markedAt, 'number');
    } finally {
      await close();
    }
  });

  it('POST /mark 传 marked=false → 取消标记', { timeout: 10_000 }, async () => {
    const created = await createEventWithBinding(httpScope, { title: 'HTTP 取消标记', typeId: 'et_1' });
    const { base, close } = await startServer();
    try {
      await fetch(`${base}/api/governance/events/${created.event.id}/mark`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ scope: httpScope, marked: true }),
      });
      const res = await fetch(`${base}/api/governance/events/${created.event.id}/mark`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ scope: httpScope, marked: false }),
      });
      const payload = await res.json() as { marked: boolean; hint: string; event: { markedAt?: number } };
      assert.equal(payload.marked, false);
      assert.equal(payload.event.markedAt, undefined);
      assert.match(payload.hint, /取消标记/);
    } finally {
      await close();
    }
  });
});
