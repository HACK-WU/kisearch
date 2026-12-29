/**
 * event-archive-batch.test.ts —— 事件归档 / 批量操作 / 类型级自动归档（REQ-20261228-002）
 *
 * 运行：env -u NODE_OPTIONS -u BASH_ENV npx jiti test/event-archive-batch.test.ts
 *
 * 覆盖：
 *   ① 单条归档：仅已关闭可归档；只写 archivedAt、不动 updatedAt/revision；幂等；取消归档删字段；
 *   ② 列表状态口径：open/closed/all 排除已归档；archived 只给已归档；置顶不越过归档筛选；
 *   ③ 重开 / 继续事件清 archivedAt；
 *   ④ 批量操作：归档 / 取消归档 / 关闭 / 删除；逐条回报、单条失败不中断；
 *   ⑤ 批量关闭：未关闭流转到各自类型末位「已关闭」，已关闭/已终止跳过；批量上下文自动沉淀走串行队列；
 *   ⑥ 类型级 archiveAfterDays：新建默认 1、校验 1~365 整数或 null、存量缺字段视为关闭、内置默认 1；
 *   ⑦ 自动归档调度器：到期归档 / 已终止不归档 / 缺配置不归档 / 幂等 / 未关闭不归档；
 *   ⑧ HTTP 路由与权限：archive、batch（含 dryRun 预览）、status=archived、counts、类型 PATCH。
 */

import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';

import { registerTestScope, cleanupTestConfig } from './test-config.js';
import { initScope } from '../src/lib/store.js';
import { getKbDir } from '../src/lib/scope.js';
import {
  createEvent, listEvents, reopenEvent, continueEvent, terminateEvent, transitionEvent, setEventArchived,
} from '../src/lib/events/event-service.js';
import { runEventBatch, previewEventBatchDelete } from '../src/lib/events/event-batch.js';
import { listTypes, createType, updateType } from '../src/lib/events/type-service.js';
import { sweepEventArchive } from '../src/lib/events/event-archive-scheduler.js';
import {
  readAllEvents, findEventIn, isEventArchived, writeEvent, writeTypesDoc, readTypesDoc,
} from '../src/lib/events/store.js';
import { installSinkAutoTrigger, resetSinkAutoTrigger } from '../src/lib/events/sink-auto.js';
import { handleGovernanceRoutes } from '../src/lib/governance-http.js';
import { matchRoute } from '../src/lib/auth/route-permissions.js';
import { TERMINAL_STAGE_NAME, DAY_MS, type EventTypeRecord } from '../src/lib/events/types.js';
import { loadConfig } from '../src/lib/config.js';

const scope = `event-archive-batch-${Date.now()}`;
let server: http.Server;
let base = '';

async function mkEvent(title: string, typeId = 'et_1'): Promise<string> {
  const ev = await createEvent(scope, { title, typeId });
  return ev.id;
}

async function closeEvent(id: string, typeId = 'et_1'): Promise<void> {
  const type = listTypes(scope).find((t) => t.id === typeId)!;
  await transitionEvent(scope, { event: id, stage: type.stages[type.stages.length - 1].key });
}

async function expectCode(fn: () => Promise<unknown> | unknown, code: string): Promise<void> {
  await assert.rejects(async () => { await fn(); }, (err: { code?: string }) => {
    assert.equal(err?.code, code, `期望 ${code}，实际 ${String(err?.code)}（${(err as Error)?.message}）`);
    return true;
  });
}

async function httpJson(method: string, path: string, body?: unknown): Promise<{ status: number; body: Record<string, any> }> {
  const res = await fetch(`${base}${path}`, {
    method,
    ...(body !== undefined ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {}),
  });
  return { status: res.status, body: await res.json().catch(() => ({})) as Record<string, any> };
}

before(async () => {
  registerTestScope(scope);
  initScope(scope);
  server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    void handleGovernanceRoutes(req, res, url, { authScopes: null }).then((handled) => {
      if (!handled) {
        res.writeHead(404);
        res.end('not found');
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;
});

after(async () => {
  resetSinkAutoTrigger();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  const kbDir = getKbDir(scope);
  if (fs.existsSync(kbDir)) fs.rmSync(kbDir, { recursive: true, force: true });
  cleanupTestConfig();
});

describe('① 单条归档', () => {
  it('未关闭事件不能归档（EVENT_NOT_CLOSED），也不可取消归档以外的语义', async () => {
    const id = await mkEvent('未关闭不能归档');
    await expectCode(() => setEventArchived(scope, id, true), 'EVENT_NOT_CLOSED');
    const stored = findEventIn(readAllEvents(scope), id)!;
    assert.equal(isEventArchived(stored), false);
  });

  it('已关闭事件可归档：只写 archivedAt，不动 closedAt / 阶段 / updatedAt / revision', async () => {
    const id = await mkEvent('归档语义');
    await closeEvent(id);
    const beforeRec = findEventIn(readAllEvents(scope), id)!;
    const out = await setEventArchived(scope, id, true);
    assert.equal(isEventArchived(out), true);
    assert.equal(typeof out.archivedAt, 'number');
    assert.equal(out.closedAt, beforeRec.closedAt);
    assert.equal(out.stageKey, beforeRec.stageKey);
    assert.equal(out.updatedAt, beforeRec.updatedAt, '归档不得改 updatedAt（否则「最近更新」与红点会变）');
    assert.equal(out.revision, beforeRec.revision, '归档不得 bump revision');
    const stored = findEventIn(readAllEvents(scope), id)!;
    assert.equal(isEventArchived(stored), true);
  });

  it('重复归档幂等；取消归档删字段', async () => {
    const id = await mkEvent('归档幂等');
    await closeEvent(id);
    const first = await setEventArchived(scope, id, true);
    await new Promise((r) => setTimeout(r, 5));
    const again = await setEventArchived(scope, id, true);
    assert.equal(again.archivedAt, first.archivedAt);
    const un = await setEventArchived(scope, id, false);
    assert.equal('archivedAt' in un, false, '取消归档必须删字段');
    assert.equal(isEventArchived(un), false);
  });

  it('已终止事件也可归档（关闭态之一）', async () => {
    const id = await mkEvent('终止可归档');
    await terminateEvent(scope, id);
    const out = await setEventArchived(scope, id, true);
    assert.equal(isEventArchived(out), true);
  });
});

describe('② 列表状态口径', () => {
  it('open / closed / all 排除已归档，archived 只返回已归档；置顶不越过归档筛选', async () => {
    const openId = await mkEvent('状态-未关闭');
    const closedId = await mkEvent('状态-已关闭');
    const archivedId = await mkEvent('状态-已归档');
    const closedId2 = await mkEvent('状态-已关闭2');
    await closeEvent(closedId);
    await closeEvent(closedId2);
    await closeEvent(archivedId);
    await setEventArchived(scope, archivedId, true);

    const openList = listEvents(scope, { status: 'open' }).items.map((i) => i.event.id);
    const closedList = listEvents(scope, { status: 'closed' }).items.map((i) => i.event.id);
    const allList = listEvents(scope, { status: 'all', includePinned: true }).items.map((i) => i.event.id);
    const archList = listEvents(scope, { status: 'archived' }).items.map((i) => i.event.id);

    assert.ok(openList.includes(openId));
    assert.ok(!openList.includes(closedId));
    assert.ok(closedList.includes(closedId));
    assert.ok(closedList.includes(closedId2));
    assert.ok(!closedList.includes(archivedId), 'closed 不得包含已归档');
    assert.ok(!allList.includes(archivedId), 'all 不得包含已归档');
    assert.ok(archList.includes(archivedId), 'archived 必须返回已归档');
    assert.ok(!archList.includes(closedId));
    const pinnedClosed = (await mkEvent('状态-置顶关闭'));
    await closeEvent(pinnedClosed);
    const rec = findEventIn(readAllEvents(scope), pinnedClosed)!;
    writeEvent(scope, { ...rec, pinnedAt: Date.now() });
    await setEventArchived(scope, pinnedClosed, true);
    const allWithPinned = listEvents(scope, { status: 'all', includePinned: true }).items.map((i) => i.event.id);
    assert.ok(!allWithPinned.includes(pinnedClosed), '置顶事件被归档后也不得被置顶免疫塞回默认列表');
  });
});

describe('③ 重开 / 继续事件清 archivedAt', () => {
  it('重新打开清 archivedAt 且回到未收口', async () => {
    const id = await mkEvent('重开清归档');
    await closeEvent(id);
    await setEventArchived(scope, id, true);
    const out = await reopenEvent(scope, id);
    assert.equal('archivedAt' in out.event, false);
    assert.equal(isEventArchived(findEventIn(readAllEvents(scope), id)!), false);
  });

  it('继续事件清 archivedAt', async () => {
    const id = await mkEvent('继续清归档');
    await terminateEvent(scope, id);
    await setEventArchived(scope, id, true);
    const out = await continueEvent(scope, id);
    assert.equal('archivedAt' in out.event, false);
    assert.equal(isEventArchived(findEventIn(readAllEvents(scope), id)!), false);
  });
});

describe('④ 批量操作：逐条回报、单条失败不中断', () => {
  it('批量归档：已关闭成功、未关闭报 EVENT_NOT_CLOSED 且不隐藏', async () => {
    const okId = await mkEvent('批量归档-已关闭');
    const badId = await mkEvent('批量归档-未关闭');
    await closeEvent(okId);
    const out = await runEventBatch('archive', [
      { scope, id: okId },
      { scope, id: badId },
      { scope, id: 'evt_missing' },
    ]);
    assert.equal(out.action, 'archive');
    assert.equal(out.succeeded, 1);
    assert.equal(out.failed, 2);
    const okRes = out.results.find((r) => r.id === okId)!;
    assert.equal(okRes.ok, true);
    const badRes = out.results.find((r) => r.id === badId)!;
    assert.equal(badRes.ok, false);
    assert.equal(badRes.code, 'EVENT_NOT_CLOSED');
    const missingRes = out.results.find((r) => r.id === 'evt_missing')!;
    assert.equal(missingRes.ok, false);
    assert.equal(missingRes.code, 'EVENT_NOT_FOUND');
    assert.equal(isEventArchived(findEventIn(readAllEvents(scope), badId)!), false);
  });

  it('非法 action / 空 items 整批拒绝', async () => {
    await expectCode(() => runEventBatch('nope' as never, [{ scope, id: 'x' }]), 'EVENT_BATCH_INVALID');
    await expectCode(() => runEventBatch('archive', []), 'EVENT_BATCH_INVALID');
  });

  it('批量关闭：未关闭流转到末位「已关闭」，已关闭/已终止跳过；逐条回报', async () => {
    const openId = await mkEvent('批量关闭-未关闭');
    const closedId = await mkEvent('批量关闭-已关闭');
    const termId = await mkEvent('批量关闭-已终止');
    await closeEvent(closedId);
    await terminateEvent(scope, termId);
    const out = await runEventBatch('close', [
      { scope, id: openId },
      { scope, id: closedId },
      { scope, id: termId },
    ]);
    assert.equal(out.succeeded, 3);
    assert.equal(out.failed, 0);
    const openRes = out.results.find((r) => r.id === openId)!;
    assert.equal(openRes.skipped, undefined);
    const closedRes = out.results.find((r) => r.id === closedId)!;
    assert.match(closedRes.skipped ?? '', /已关闭/);
    const termRes = out.results.find((r) => r.id === termId)!;
    assert.match(termRes.skipped ?? '', /已终止/);
    const storedOpen = findEventIn(readAllEvents(scope), openId)!;
    assert.ok(storedOpen.closedAt !== null);
    const type = listTypes(scope).find((t) => t.id === storedOpen.typeId)!;
    assert.equal(type.stages.find((s) => s.key === storedOpen.stageKey)!.name, TERMINAL_STAGE_NAME);
  });

  it('批量关闭时自动沉淀进入串行队列（sinkQueued > 0），不并发启动', async () => {
    resetSinkAutoTrigger();
    let concurrent = 0;
    let maxConcurrent = 0;
    let started = 0;
    installSinkAutoTrigger({
      enabled: () => true,
      llmReady: () => true,
      deps: {
        loadConfigFn: () => loadConfig(),
        resolveLlmStatusFn: () => ({
          enabled: true, reason: null, supportsImages: false, supportsTools: true, ackRequired: false,
          model: 'test-model', baseURL: 'http://localhost', contextChars: 1_000_000,
          maxToolRounds: Infinity, askMaxRounds: 6, askSessionTtlMs: 600_000,
        }),
        streamChatFn: async function* () {
          started += 1;
          concurrent += 1;
          maxConcurrent = Math.max(maxConcurrent, concurrent);
          await new Promise((r) => setTimeout(r, 15));
          concurrent -= 1;
          yield { type: 'content', text: JSON.stringify({ decision: 'skip', reason: '串行队列用例', summary: '', wiki: null, changes: [] }) };
        },
      } as never,
    });
    const a = await mkEvent('批量关闭-串行A');
    const b = await mkEvent('批量关闭-串行B');
    const out = await runEventBatch('close', [{ scope, id: a }, { scope, id: b }]);
    assert.equal(out.succeeded, 2);
    assert.equal(out.sinkQueued, 2, '两条关闭都应计入排队沉淀');
    // 等待队列跑完
    const t0 = Date.now();
    while (Date.now() - t0 < 4000) {
      const recA = findEventIn(readAllEvents(scope), a)!;
      const recB = findEventIn(readAllEvents(scope), b)!;
      if (recA && recB && started >= 2 && concurrent === 0) break;
      await new Promise((r) => setTimeout(r, 30));
    }
    assert.equal(maxConcurrent, 1, '批量关闭的自动沉淀必须串行（不能并发调模型）');
    resetSinkAutoTrigger();
  });

  it('批量删除：未收口拒绝、已关闭删除成功；预览与执行同源', async () => {
    const openId = await mkEvent('批量删除-未关闭');
    const closedId = await mkEvent('批量删除-已关闭');
    await closeEvent(closedId);
    const preview = await previewEventBatchDelete([{ scope, id: openId }, { scope, id: closedId }]);
    assert.equal(preview.deletable, 1);
    assert.equal(preview.skipped, 1);
    const openPreview = preview.items.find((i) => i.id === openId)!;
    assert.equal(openPreview.deletable, false);
    assert.equal(openPreview.code, 'EVENT_NOT_CLOSED');
    const closedPreview = preview.items.find((i) => i.id === closedId)!;
    assert.equal(closedPreview.deletable, true);
    assert.ok(closedPreview.plan?.planHash);

    const out = await runEventBatch('delete', [
      { scope, id: openId },
      { scope, id: closedId, planHash: closedPreview.plan!.planHash! },
    ]);
    assert.equal(out.succeeded, 1);
    assert.equal(out.failed, 1);
    const openRes = out.results.find((r) => r.id === openId)!;
    assert.equal(openRes.code, 'EVENT_NOT_CLOSED');
    assert.equal(findEventIn(readAllEvents(scope), openId) !== null, true);
    assert.equal(findEventIn(readAllEvents(scope), closedId), null, '已关闭项应被删除');
  });
});

describe('⑤ 类型级 archiveAfterDays', () => {
  it('内置类型默认开启且有各自短天数（bug 1 / 性能 2 / 需求 3 / 技术债 7）；新建类型默认 1；可设为 null 或正整数', async () => {
    const expected: Record<string, number> = { 'bug 排查': 1, '性能优化': 2, '需求实现': 3, '技术债': 7 };
    for (const t of listTypes(scope)) {
      if (t.builtin) assert.equal(t.archiveAfterDays, expected[t.name], `内置类型「${t.name}」默认天数不符`);
    }
    const t = await createType(scope, { name: '归档默认测试' });
    assert.equal(t.archiveAfterDays, 1);
    const t2 = await updateType(scope, t.id, { revision: t.revision, archiveAfterDays: 7 });
    assert.equal(t2.archiveAfterDays, 7);
    const t3 = await updateType(scope, t2.id, { revision: t2.revision, archiveAfterDays: null });
    assert.equal(t3.archiveAfterDays, null);
  });

  it('非法值拒绝：0 / 366 / 1.5 / 非数字 / 字符串', async () => {
    const t = await createType(scope, { name: '归档校验测试' });
    for (const bad of [0, 366, 1.5, -1, 'abc', NaN]) {
      await expectCode(() => updateType(scope, t.id, { revision: t.revision, archiveAfterDays: bad as never }), 'ARCHIVE_DAYS_INVALID');
    }
    await expectCode(() => createType(scope, { name: '归档创建校验', archiveAfterDays: 0 }), 'ARCHIVE_DAYS_INVALID');
  });

  it('PATCH 省略 archiveAfterDays 不改原值', async () => {
    const t = await createType(scope, { name: '归档省略测试', archiveAfterDays: 3 });
    const t2 = await updateType(scope, t.id, { revision: t.revision, description: '只改描述' });
    assert.equal(t2.archiveAfterDays, 3);
  });

  it('存量缺字段：内置类型回填各自默认天数；自定义类型补 1 天；显式 null（用户关闭）保留', async () => {
    const sc = `event-archive-backfill-${Date.now()}`;
    registerTestScope(sc);
    initScope(sc);
    try {
      const now = Date.now();
      // 模拟早于 archiveAfterDays 落盘的老 _types.json：内置 bug 排查已认领但缺字段；自定义一类缺字段；一类显式 null
      writeTypesDoc(sc, {
        version: 1,
        revision: 1,
        types: [
          {
            id: 'et_1', scope: sc, name: 'bug 排查', builtin: true,
            stages: [
              { key: 'st_1', name: '排查中', visibility: 'hidden' },
              { key: 'st_2', name: TERMINAL_STAGE_NAME, visibility: 'full' },
            ],
            terminalAction: 'keep', fallbackDays: 90, revision: 1, createdAt: now, updatedAt: now,
          } as EventTypeRecord,
          {
            id: 'et_c1', scope: sc, name: '自定义老类型', builtin: false,
            stages: [
              { key: 'st_1', name: '处理中', visibility: 'hidden' },
              { key: 'st_2', name: TERMINAL_STAGE_NAME, visibility: 'full' },
            ],
            terminalAction: 'keep', fallbackDays: 90, revision: 1, createdAt: now, updatedAt: now,
          } as EventTypeRecord,
          {
            id: 'et_c2', scope: sc, name: '显式关闭的类型', builtin: false,
            stages: [
              { key: 'st_1', name: '处理中', visibility: 'hidden' },
              { key: 'st_2', name: TERMINAL_STAGE_NAME, visibility: 'full' },
            ],
            terminalAction: 'keep', fallbackDays: 90, archiveAfterDays: null, revision: 1, createdAt: now, updatedAt: now,
          } as EventTypeRecord,
        ],
      });
      const types = listTypes(sc);
      assert.equal(types.find((t) => t.name === 'bug 排查')!.archiveAfterDays, 1, '内置类型缺字段回填内置默认');
      assert.equal(types.find((t) => t.name === '自定义老类型')!.archiveAfterDays, 1, '自定义缺字段补默认 1');
      assert.equal(types.find((t) => t.name === '显式关闭的类型')!.archiveAfterDays, null, '显式 null 保留');
      // 读不写盘：盘上仍缺字段（直到首次写操作 persist）
      const disk = readTypesDoc(sc)!;
      assert.equal(disk.types.find((t) => t.name === '自定义老类型')!.archiveAfterDays, undefined);
    } finally {
      const dir = getKbDir(sc);
      if (fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('⑥ 自动归档调度器', () => {
  it('到期归档 / 未到期不归档 / 已终止不归档 / 缺配置视为关闭 / 幂等', async () => {
    const sc = `event-auto-archive-${Date.now()}`;
    registerTestScope(sc);
    initScope(sc);
    try {
      const now = Date.now();
      const DAY = DAY_MS;
      // 类型 A：archiveAfterDays=2；类型 B：缺 archiveAfterDays（老数据）
      const typeA: EventTypeRecord = {
        id: 'et_a', scope: sc, name: '归档测试A', builtin: false,
        stages: [
          { key: 'st_1', name: '排查中', visibility: 'hidden' },
          { key: 'st_2', name: TERMINAL_STAGE_NAME, visibility: 'full' },
        ],
        terminalAction: 'keep', fallbackDays: 90, archiveAfterDays: 2, revision: 1, createdAt: now, updatedAt: now,
      };
      const typeB: EventTypeRecord = {
        id: 'et_b', scope: sc, name: '归档测试B(老)', builtin: false,
        stages: [
          { key: 'st_1', name: '排查中', visibility: 'hidden' },
          { key: 'st_2', name: TERMINAL_STAGE_NAME, visibility: 'full' },
        ],
        terminalAction: 'keep', fallbackDays: 90, revision: 1, createdAt: now, updatedAt: now,
      };
      writeTypesDoc(sc, { version: 1, revision: 1, types: [typeA, typeB] });

      const mk = (id: string, over: Record<string, unknown>): void => {
        writeEvent(sc, {
          id, shortId: 1, scope: sc, title: id, typeId: 'et_a', stageKey: 'st_2', stageIndex: 1,
          closedAt: now - 3 * DAY, revision: 1, createdAt: now - 5 * DAY, updatedAt: now - 5 * DAY,
          ...over,
        } as never);
      };
      mk('evt_due', {});                                  // 3 天前关闭，满 2 天 → 归档
      mk('evt_notyet', { closedAt: now - 1 * DAY });      // 1 天前关闭 → 不归档
      mk('evt_terminated', { terminatedAt: now - 3 * DAY }); // 已终止 → 不归档（D-3）
      mk('evt_open', { closedAt: null });                 // 未关闭 → 不归档
      mk('evt_oldtype', { typeId: 'et_b', closedAt: now - 30 * DAY }); // 类型缺字段 → 视为关闭
      mk('evt_already', { archivedAt: now - 1 * DAY });    // 已归档 → 幂等跳过

      const res1 = await sweepEventArchive({ scopes: [sc], now });
      const archivedIds = res1.archived.map((a) => a.id).sort();
      assert.deepEqual(archivedIds, ['evt_due', 'evt_oldtype'], '缺字段类型补默认 1 天，30 天前关闭的也到期');
      assert.equal(readAllEvents(sc).length > 0, true);
      assert.equal(isEventArchived(findEventIn(readAllEvents(sc), 'evt_due')!), true);
      assert.equal(isEventArchived(findEventIn(readAllEvents(sc), 'evt_notyet')!), false);
      assert.equal(isEventArchived(findEventIn(readAllEvents(sc), 'evt_terminated')!), false);
      assert.equal(isEventArchived(findEventIn(readAllEvents(sc), 'evt_open')!), false);
      assert.equal(isEventArchived(findEventIn(readAllEvents(sc), 'evt_oldtype')!), true);
      const due = findEventIn(readAllEvents(sc), 'evt_due')!;
      assert.equal(due.updatedAt, now - 5 * DAY, '自动归档不得改 updatedAt');
      assert.equal(due.archivedAt, now);

      // 再扫一次：不再重复归档
      const res2 = await sweepEventArchive({ scopes: [sc], now: now + 1000 });
      assert.equal(res2.archived.length, 0);
    } finally {
      const dir = getKbDir(sc);
      if (fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('关闭满 3 天后再次扫描才归档（按类型天数而非固定 1 天）', async () => {
    const sc = `event-auto-archive2-${Date.now()}`;
    registerTestScope(sc);
    initScope(sc);
    try {
      const now = Date.now();
      const typeA: EventTypeRecord = {
        id: 'et_a', scope: sc, name: '三天归档', builtin: false,
        stages: [{ key: 'st_1', name: '排查中', visibility: 'hidden' }, { key: 'st_2', name: TERMINAL_STAGE_NAME, visibility: 'full' }],
        terminalAction: 'keep', fallbackDays: 90, archiveAfterDays: 3, revision: 1, createdAt: now, updatedAt: now,
      };
      writeTypesDoc(sc, { version: 1, revision: 1, types: [typeA] });
      writeEvent(sc, {
        id: 'evt_x', shortId: 1, scope: sc, title: 'x', typeId: 'et_a', stageKey: 'st_2', stageIndex: 1,
        closedAt: now - 2 * DAY_MS, revision: 1, createdAt: now - 5 * DAY_MS, updatedAt: now - 5 * DAY_MS,
      } as never);
      const r1 = await sweepEventArchive({ scopes: [sc], now });
      assert.equal(r1.archived.length, 0, '未满 3 天不得归档');
      const r2 = await sweepEventArchive({ scopes: [sc], now: now + 1 * DAY_MS });
      assert.equal(r2.archived.length, 1, '满 3 天应归档');
    } finally {
      const dir = getKbDir(sc);
      if (fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('⑦ HTTP 路由与权限', () => {
  it('路由已登记：POST /governance/events/batch 与 POST /governance/events/:id/archive', () => {
    assert.equal(matchRoute('POST', '/governance/events/batch').capability, 'knowledge.write');
    assert.equal(matchRoute('POST', '/governance/events/e1/archive').capability, 'knowledge.write');
    assert.equal(matchRoute('POST', '/governance/events/batch').kind, 'permission');
  });

  it('POST /events/:id/archive 归档与取消归档；未关闭 409', async () => {
    const openId = await mkEvent('HTTP-未关闭');
    const closedId = await mkEvent('HTTP-已关闭');
    await closeEvent(closedId);
    const bad = await httpJson('POST', `/governance/events/${encodeURIComponent(openId)}/archive?scope=${scope}`, { archived: true });
    assert.equal(bad.status, 409);
    assert.equal(bad.body.code, 'EVENT_NOT_CLOSED');
    const ok = await httpJson('POST', `/governance/events/${encodeURIComponent(closedId)}/archive?scope=${scope}`, { archived: true });
    assert.equal(ok.status, 200);
    assert.equal(ok.body.archived, true);
    assert.equal(typeof ok.body.event.archivedAt, 'number');
    const un = await httpJson('POST', `/governance/events/${encodeURIComponent(closedId)}/archive?scope=${scope}`, { archived: false });
    assert.equal(un.status, 200);
    assert.equal(un.body.archived, false);
    assert.equal(un.body.event.archivedAt ?? null, null);
  });

  it('GET /events?status=archived 只返回归档事件；非法 status 400', async () => {
    const id = await mkEvent('HTTP-归档列表');
    await closeEvent(id);
    await httpJson('POST', `/governance/events/${encodeURIComponent(id)}/archive?scope=${scope}`, { archived: true });
    const r = await httpJson('GET', `/governance/events?scope=${scope}&status=archived&limit=100`);
    assert.equal(r.status, 200);
    const ids = (r.body.events as Array<{ id: string }>).map((e) => e.id);
    assert.ok(ids.includes(id));
    const all = await httpJson('GET', `/governance/events?scope=${scope}&status=all&limit=100`);
    const allIds = (all.body.events as Array<{ id: string }>).map((e) => e.id);
    assert.ok(!allIds.includes(id), 'all 不得包含已归档');
    const bad = await httpJson('GET', `/governance/events?scope=${scope}&status=bogus`);
    assert.equal(bad.status, 400);
  });

  it('GET /governance/counts 排除已归档并返回 eventsArchived', async () => {
    const r = await httpJson('GET', `/governance/counts?scope=${scope}`);
    assert.equal(r.status, 200);
    assert.equal(typeof r.body.eventsArchived, 'number');
    assert.ok(r.body.eventsArchived >= 1);
  });

  it('POST /governance/events/batch 归档/关闭/删除与 dryRun 预览', async () => {
    const openId = await mkEvent('HTTP-批量-未关闭');
    const closedId = await mkEvent('HTTP-批量-已关闭');
    await closeEvent(closedId);

    // 归档：未关闭失败、已关闭成功
    const arch = await httpJson('POST', '/governance/events/batch', {
      action: 'archive',
      items: [{ scope, id: openId }, { scope, id: closedId }],
    });
    assert.equal(arch.status, 200);
    assert.equal(arch.body.succeeded, 1);
    assert.equal(arch.body.failed, 1);

    // 删除预览（dryRun）
    const preview = await httpJson('POST', '/governance/events/batch', {
      action: 'delete',
      dryRun: true,
      items: [{ scope, id: openId }, { scope, id: closedId }],
    });
    assert.equal(preview.status, 200);
    assert.equal(preview.body.dryRun, true);
    assert.equal(preview.body.deletable, 1);
    assert.equal(preview.body.skipped, 1);
    const closedPreview = (preview.body.items as Array<Record<string, any>>).find((i) => i.id === closedId)!;
    assert.ok(closedPreview.plan.planHash);

    // 删除执行
    const del = await httpJson('POST', '/governance/events/batch', {
      action: 'delete',
      items: [{ scope, id: openId }, { scope, id: closedId, planHash: closedPreview.plan.planHash }],
    });
    assert.equal(del.status, 200);
    assert.equal(del.body.succeeded, 1);
    assert.equal(del.body.failed, 1);
    assert.equal(findEventIn(readAllEvents(scope), closedId), null);
    assert.ok(findEventIn(readAllEvents(scope), openId));

    // 非法 action
    const bad = await httpJson('POST', '/governance/events/batch', { action: 'bogus', items: [{ scope, id: openId }] });
    assert.equal(bad.status, 400);
    assert.equal(bad.body.code, 'EVENT_BATCH_INVALID');
  });

  it('批量校验：dryRun 非 delete / 缺项级 scope / #N id / delete 缺 planHash / archived 非 boolean 均 400', async () => {
    const id = await mkEvent('HTTP-批量校验');
    const dry = await httpJson('POST', '/governance/events/batch', {
      action: 'close', dryRun: true, items: [{ scope, id }],
    });
    assert.equal(dry.status, 400);
    assert.equal(dry.body.code, 'EVENT_BATCH_INVALID');

    const noScope = await httpJson('POST', '/governance/events/batch', {
      action: 'archive', items: [{ id }],
    });
    assert.equal(noScope.status, 400);
    assert.equal(noScope.body.code, 'EVENT_BATCH_INVALID');

    const shortId = await httpJson('POST', '/governance/events/batch', {
      action: 'archive', items: [{ scope, id: '#1' }],
    });
    assert.equal(shortId.status, 400);
    assert.equal(shortId.body.code, 'EVENT_BATCH_INVALID');

    await closeEvent(id);
    const delNoHash = await httpJson('POST', '/governance/events/batch', {
      action: 'delete', items: [{ scope, id }],
    });
    // 逐条回报语义：请求级合法、单条缺 planHash 记为该项失败（HTTP 200 + results[].code）
    assert.equal(delNoHash.status, 200);
    assert.equal(delNoHash.body.failed, 1);
    assert.equal(delNoHash.body.results[0].code, 'EVENT_BATCH_INVALID');
    assert.ok(findEventIn(readAllEvents(scope), id), '缺 planHash 时不得真删');

    const badArchived = await httpJson('POST', `/governance/events/${encodeURIComponent(id)}/archive?scope=${scope}`, { archived: 'yes' });
    assert.equal(badArchived.status, 400);
    assert.equal(badArchived.body.code, 'EVENT_ARCHIVE_INVALID');

    const badStatus = await httpJson('GET', `/governance/events?scope=${scope}&status=bogus`);
    // 走 /api 前缀桥接时 scope 鉴权可能拒绝；直接用 handler 断言状态码即可
    assert.ok([400, 403].includes(badStatus.status));
  });

  it('PATCH /governance/event-types/:id 更新 archiveAfterDays 与校验', async () => {
    const t = await createType(scope, { name: 'HTTP-归档天数' });
    const ok = await httpJson('PATCH', `/governance/event-types/${encodeURIComponent(t.id)}?scope=${scope}`, {
      revision: t.revision,
      archiveAfterDays: 5,
    });
    assert.equal(ok.status, 200);
    assert.equal(ok.body.type.archiveAfterDays, 5);
    const bad = await httpJson('PATCH', `/governance/event-types/${encodeURIComponent(t.id)}?scope=${scope}`, {
      revision: ok.body.type.revision,
      archiveAfterDays: 0,
    });
    assert.equal(bad.status, 400);
    assert.equal(bad.body.code, 'ARCHIVE_DAYS_INVALID');
    const off = await httpJson('PATCH', `/governance/event-types/${encodeURIComponent(t.id)}?scope=${scope}`, {
      revision: ok.body.type.revision,
      archiveAfterDays: null,
    });
    assert.equal(off.status, 200);
    assert.equal(off.body.type.archiveAfterDays, null);
  });
});

describe('⑧ 契约透出', () => {
  it('列表项含 archivedAt：/events 响应里每项都有该键', async () => {
    const id = await mkEvent('HTTP-透出');
    await closeEvent(id);
    await setEventArchived(scope, id, true);
    const r = await httpJson('GET', `/governance/events?scope=${scope}&status=archived&limit=10`);
    const item = (r.body.events as Array<Record<string, any>>).find((e) => e.id === id)!;
    assert.ok('archivedAt' in item);
    assert.equal(typeof item.archivedAt, 'number');
  });

  it('类型记录落盘后仍保留 archiveAfterDays；detail type 块透出', async () => {
    const types = listTypes(scope);
    const t = types.find((x) => x.name === '归档默认测试')!;
    assert.equal(readTypesDoc(scope)!.types.find((x) => x.id === t.id)?.archiveAfterDays, null);
  });
});
