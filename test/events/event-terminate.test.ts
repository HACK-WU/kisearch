/**
 * event-terminate.test.ts —— 事件终止与继续（REQ-20261217-004）
 *
 * 运行：env -u NODE_OPTIONS -u BASH_ENV npx jiti test/events/event-terminate.test.ts
 *
 * 覆盖：
 *   ① 终止：写 closedAt + terminatedAt，**不改 stageKey / 文档可见性**，不触发 AI 沉淀；
 *   ② 继续：已终止恢复未收口，**留在原阶段**，可再次流转；
 *   ③ 护栏：重复终止 / 非终止继续 409；已终止走 reopen 被拒（EVENT_TERMINATED）；
 *   ④ 迁移：migrate-closing-stage 跳过已终止事件，不吸附到末位；
 *   ⑤ 列表/详情/MCP：列表含 terminatedAt，详情 terminated/terminatedAt；
 *   ⑥ 清理：终止后删除事件按现有删除流程可删。
 */

import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';

import { registerTestScope, cleanupTestConfig } from '../test-config.js';
import { initScope } from '../../src/lib/store.js';
import { getKbDir } from '../../src/lib/scope.js';
import {
  createEvent, continueEvent, deleteEvent, listEvents, reopenEvent, terminateEvent, transitionEvent,
} from '../../src/lib/events/event-service.js';
import { isEventClosed, isEventTerminated, findEventIn, readAllEvents } from '../../src/lib/events/store.js';
import { getEventDetail, loadEventDetail } from '../../src/lib/events/event-detail.js';
import { migrateClosingStage } from '../../src/lib/events/migrate-closing-stage.js';
import { getSinkDoc } from '../../src/lib/events/sink-service.js';
import { installSinkAutoTrigger, resetSinkAutoTrigger } from '../../src/lib/events/sink-auto.js';
import { handleGovernanceRoutes } from '../../src/lib/governance-http.js';

const scope = `event-terminate-${Date.now()}`;

async function expectCode(fn: () => Promise<unknown> | unknown, code: string): Promise<void> {
  await assert.rejects(
    async () => { await fn(); },
    (err: { code?: string }) => {
      assert.equal(err?.code, code, `期望错误码 ${code}，实际 ${String(err?.code)}（${(err as Error)?.message}）`);
      return true;
    },
  );
}

before(() => {
  registerTestScope(scope);
  initScope(scope);
});

after(() => {
  resetSinkAutoTrigger();
  const kbDir = getKbDir(scope);
  if (fs.existsSync(kbDir)) fs.rmSync(kbDir, { recursive: true, force: true });
  cleanupTestConfig();
});

describe('① 终止：写 closedAt + terminatedAt，阶段与可见性不变、不触发沉淀', () => {
  it('终止后落盘状态正确；isEventClosed 与 isEventTerminated 均为 true', async () => {
    const ev = await createEvent(scope, { title: '待终止事件', typeId: 'et_1' });
    const beforeRec = findEventIn(readAllEvents(scope), ev.id)!;
    const out = await terminateEvent(scope, ev.id);

    assert.equal(isEventClosed(out.event), true);
    assert.equal(isEventTerminated(out.event), true);
    assert.equal(out.event.stageKey, beforeRec.stageKey, '终止不得改阶段');
    assert.equal(out.event.stageIndex, beforeRec.stageIndex);
    assert.equal(out.event.revision, beforeRec.revision + 1);

    const stored = findEventIn(readAllEvents(scope), ev.id)!;
    assert.equal(typeof stored.terminatedAt, 'number');
    assert.equal(stored.closedAt, stored.terminatedAt, '终止同时写 closedAt 与 terminatedAt');
  });

  it('不触发 AI 沉淀：没有 .sink.json 产物（关闭钩子未被调用）', async () => {
    installSinkAutoTrigger();
    try {
      const ev = await createEvent(scope, { title: '终止不沉淀', typeId: 'et_1' });
      await terminateEvent(scope, ev.id);
      await new Promise((r) => setTimeout(r, 80));
      assert.equal(getSinkDoc(scope, ev.id), null, '终止后不得出现沉淀产物');
    } finally {
      resetSinkAutoTrigger();
    }
  });

  it('重复终止 → EVENT_NOT_TERMINATABLE(409)', async () => {
    const ev = await createEvent(scope, { title: '重复终止', typeId: 'et_1' });
    await terminateEvent(scope, ev.id);
    await expectCode(() => terminateEvent(scope, ev.id), 'EVENT_NOT_TERMINATABLE');
  });

  it('正常收口（末位「已关闭」）的事件再终止 → EVENT_NOT_TERMINATABLE', async () => {
    const ev = await createEvent(scope, { title: '已收口再终止', typeId: 'et_1' });
    await transitionEvent(scope, { event: ev.id, stage: 'st_4', by: 'user' });
    await expectCode(() => terminateEvent(scope, ev.id), 'EVENT_NOT_TERMINATABLE');
  });
});

describe('② 继续：恢复未收口且留在原阶段', () => {
  it('终止 → 继续：阶段保持终止前，未收口', async () => {
    const ev = await createEvent(scope, { title: '继续事件', typeId: 'et_1' });
    await transitionEvent(scope, { event: ev.id, stage: 'st_2', by: 'user' });
    const beforeRec = findEventIn(readAllEvents(scope), ev.id)!;
    await terminateEvent(scope, ev.id);
    const cont = await continueEvent(scope, ev.id);

    assert.equal(cont.event.closedAt, null);
    assert.equal(cont.event.terminatedAt, null);
    assert.equal(isEventClosed(cont.event), false);
    assert.equal(isEventTerminated(cont.event), false);
    assert.equal(cont.event.stageKey, beforeRec.stageKey, '继续必须留在原阶段（不拨回首阶段）');
    assert.equal(cont.event.stageIndex, beforeRec.stageIndex);

    // 继续后可再次正常流转
    const next = await transitionEvent(scope, { event: ev.id, stage: 'st_3', by: 'user' });
    assert.equal(next.event.stageKey, 'st_3');
  });

  it('未终止 / 未收口事件调继续 → EVENT_NOT_TERMINATED', async () => {
    const ev = await createEvent(scope, { title: '未终止调继续', typeId: 'et_1' });
    await expectCode(() => continueEvent(scope, ev.id), 'EVENT_NOT_TERMINATED');
  });
});

describe('③ 护栏：已终止事件走 reopen 被拒；流转被 EVENT_CLOSED 拦', () => {
  it('已终止事件 reopen → EVENT_TERMINATED，阶段不被拨回首阶段', async () => {
    const ev = await createEvent(scope, { title: '终止后 reopen', typeId: 'et_1' });
    await transitionEvent(scope, { event: ev.id, stage: 'st_2', by: 'user' });
    await terminateEvent(scope, ev.id);
    await expectCode(() => reopenEvent(scope, ev.id), 'EVENT_TERMINATED');
    const stored = findEventIn(readAllEvents(scope), ev.id)!;
    assert.equal(stored.stageKey, 'st_2');
  });

  it('已终止事件不能再流转 → EVENT_CLOSED', async () => {
    const ev = await createEvent(scope, { title: '终止后流转', typeId: 'et_1' });
    await terminateEvent(scope, ev.id);
    await expectCode(() => transitionEvent(scope, { event: ev.id, stage: 'st_2', by: 'user' }), 'EVENT_CLOSED');
  });
});

describe('④ 迁移护栏：migrate-closing-stage 跳过已终止事件', () => {
  it('已终止且停在非末位阶段的事件不被吸附到「已关闭」', async () => {
    const ev = await createEvent(scope, { title: '迁移跳过已终止', typeId: 'et_1' });
    await transitionEvent(scope, { event: ev.id, stage: 'st_2', by: 'user' });
    await terminateEvent(scope, ev.id);
    const beforeRec = findEventIn(readAllEvents(scope), ev.id)!;

    const res = await migrateClosingStage(scope, { skipEvents: false });
    assert.equal(res.ok, true);
    const stored = findEventIn(readAllEvents(scope), ev.id)!;
    assert.equal(stored.stageKey, beforeRec.stageKey, '已终止事件不得被迁移吸附到末位');
  });
});

describe('⑤ 列表 / 详情 / MCP 字段', () => {
  it('listEvents 的已收口筛选包含已终止事件，且记录含 terminatedAt', async () => {
    const ev = await createEvent(scope, { title: '列表已终止', typeId: 'et_1' });
    await terminateEvent(scope, ev.id);
    const closedList = listEvents(scope, { status: 'closed' });
    const hit = closedList.items.find((i) => i.event.id === ev.id);
    assert.ok(hit, '已终止事件应出现在「已收口」筛选里');
    assert.equal(typeof hit!.event.terminatedAt, 'number');
  });

  it('详情 DTO：terminated=true、terminatedAt 非空', async () => {
    const ev = await createEvent(scope, { title: '详情已终止', typeId: 'et_1' });
    await terminateEvent(scope, ev.id);
    const detail = getEventDetail(scope, { ref: ev.id });
    assert.equal(detail.event.terminated, true);
    assert.equal(typeof detail.event.terminatedAt, 'number');
    const raw = loadEventDetail(scope, ev.id);
    assert.equal(isEventTerminated(raw.event), true);
  });
});

describe('⑥ 清理：终止后可删除（沿用现有删除流程）', () => {
  it('已终止事件 deleteEvent 成功（closedAt 非空即放行）', async () => {
    const ev = await createEvent(scope, { title: '终止后删除', typeId: 'et_1' });
    await terminateEvent(scope, ev.id);
    const out = await deleteEvent(scope, { event: ev.id });
    assert.equal(out.affected.docs, 0);
    assert.equal(findEventIn(readAllEvents(scope), ev.id), null);
  });
});

describe('⑦ HTTP 路由：terminate / continue', () => {
  let server: http.Server;
  let base = '';
  before(async () => {
    server = http.createServer((req, res) => {
      void handleGovernanceRoutes(req, res, new URL(req.url ?? '/', 'http://127.0.0.1'), { authScopes: null })
        .then((handled) => { if (!handled) { res.writeHead(404); res.end(); } });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  after(async () => {
    await new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve())));
  });

  const post = async (id: string, action: string): Promise<{ status: number; body: Record<string, any> }> => {
    const res = await fetch(`${base}/api/governance/events/${encodeURIComponent(id)}/${action}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ scope }),
    });
    return { status: res.status, body: await res.json() as Record<string, any> };
  };

  it('POST /terminate 后 POST /continue：200，状态正确；重复终止 409', async () => {
    const ev = await createEvent(scope, { title: 'HTTP 终止继续', typeId: 'et_1' });
    const t = await post(ev.id, 'terminate');
    assert.equal(t.status, 200);
    assert.equal(t.body.ok, true);
    assert.match(String(t.body.hint), /已终止/);
    assert.match(String(t.body.hint), /未触发 AI 沉淀/);

    const again = await post(ev.id, 'terminate');
    assert.equal(again.status, 409);
    assert.equal(again.body.code, 'EVENT_NOT_TERMINATABLE');

    const c = await post(ev.id, 'continue');
    assert.equal(c.status, 200);
    assert.equal(c.body.ok, true);
    assert.match(String(c.body.hint), /已继续/);
  });

  it('未终止事件 POST /continue → 409 EVENT_NOT_TERMINATED', async () => {
    const ev = await createEvent(scope, { title: 'HTTP 非终止继续', typeId: 'et_1' });
    const c = await post(ev.id, 'continue');
    assert.equal(c.status, 409);
    assert.equal(c.body.code, 'EVENT_NOT_TERMINATED');
  });
});
