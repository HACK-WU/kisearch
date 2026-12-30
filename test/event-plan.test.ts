/**
 * event-plan.test.ts —— 事件任务计划（事件 #26）内核 / 存储 / HTTP / MCP 测试
 *
 * 运行：env -u NODE_OPTIONS -u BASH_ENV npx jiti test/event-plan.test.ts
 *
 * 锁住的不变量：
 *   ① 规则校验：阻塞要原因、完成要依据、重开 / 解除阻塞要原因、禁自依赖与环、移出要原因且无下游依赖；
 *   ② 有效完成口径（方案 §4.2）：前置重开 → 下游已完成项持久标 needsReview、完成数下降；
 *      前置重新完成后下游**不自动恢复**，须 confirmReview 或重新完成才恢复；待开始的前置未满足归阻塞桶；
 *   ③ 存储：乐观锁 planRevision 冲突、requestId 幂等（同指纹生效 / 异指纹拒绝）、已收口拒绝、
 *      只读库拒写且文件字节不变、**不改 EventRecord 的 updatedAt / revision**、删除事件清理计划文件；
 *   ④ HTTP：GET（无计划 null）/ PATCH / history 分页（PageResult 口径）/ 路由权限登记 / 越权 scope 403；
 *   ⑤ MCP：ki_event_get 默认不带 plan 键、plan=summary/full/history 形状；
 *      ki_event_edit action=plan 成功 / 冲突 / 互斥参数拒绝 / 操作者身份取服务端 tokenId。
 */

import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import type { AddressInfo } from 'node:net';

// 隔离位置必须在 import 业务模块之前设置：config 模块首次加载会缓存
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'event-plan-'));
process.env.KI_HOME = path.join(root, 'home');
process.env.KI_CONFIG_PATH = path.join(root, 'ki.config.yaml');
process.env.KI_DAEMON_OWNER = '1';
delete process.env.KI_DAEMON_CLIENT;
fs.writeFileSync(
  process.env.KI_CONFIG_PATH,
  `dataDir: ${root}/kb
backupDir: ${root}/backup
vectorDir: ${root}/vector
scopeMode: default
`,
);

const { initScope } = await import('../src/lib/store.js');
const { createEvent, transitionEvent, deleteEvent } = await import('../src/lib/events/event-service.js');
const { mustFindEvent } = await import('../src/lib/events/store.js');
const { setScopeReadonlyInConfigFile, resetConfigCache } = await import('../src/lib/config.js');
const core = await import('../src/lib/events/plan-core.js');
const store = await import('../src/lib/events/plan-store.js');
const { matchRoute } = await import('../src/lib/auth/route-permissions.js');
const { handleGovernanceRoutes } = await import('../src/lib/governance-http.js');
const { McpServer } = await import('@modelcontextprotocol/sdk/server/mcp.js');
const { registerEventGetTool } = await import('../src/lib/mcp-tools/event-get.js');
const { registerEventEditTool } = await import('../src/lib/mcp-tools/event-edit.js');
const { GovernanceError } = await import('../src/lib/governance-errors.js');

const scope = `event-plan-${Date.now()}`;
const otherScope = `event-plan-other-${Date.now()}`;
initScope(scope);
initScope(otherScope);

const ACTOR = { type: 'user', label: '测试员', userId: 'u1' };

after(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

let seq = 0;
async function newEvent(title = '计划测试事件'): Promise<{ id: string; shortId: number }> {
  seq += 1;
  const ev = await createEvent(scope, { title: `${title} ${seq}`, typeId: 'et_3' });
  return { id: ev.id, shortId: ev.shortId };
}

function basePlan(): Record<string, unknown> {
  return {
    groups: [{ id: 'g_1', name: '需求与设计', order: 1 }],
    tasks: [],
    planRevision: 0,
    nextNumber: 1,
    nextGroupSeq: 2,
    updatedAt: 0,
    changes: [],
    receipts: [],
    version: 1,
    eventId: 'evt_x',
  };
}

function expectGovernanceCode(fn: () => unknown, code: string): GovernanceError {
  try {
    fn();
  } catch (err) {
    assert.ok(err instanceof GovernanceError, `应抛 GovernanceError，实际 ${String((err as Error).name)}：${(err as Error).message}`);
    assert.equal(err.code, code, `期望 ${code}，实际 ${err.code}（${err.message}）`);
    return err;
  }
  assert.fail(`期望抛 ${code}，但没有抛错`);
}

// ════════════════ ① 纯内核 ════════════════

describe('① plan-core 规则与有效完成口径', () => {
  function buildChain(): { doc: core.EventPlanDoc; taskIds: string[] } {
    const doc = core.emptyPlanDoc('evt_x');
    const out = core.applyPlanOps(doc, [
      { op: 'createGroup', ref: 'g', name: '主线' },
      { op: 'addTask', ref: 'a', groupId: 'g', title: 'A', dependsOn: null },
      { op: 'addTask', ref: 'b', groupId: 'g', title: 'B', dependsOn: 'a' },
      { op: 'addTask', ref: 'c', groupId: 'g', title: 'C', dependsOn: 'b' },
    ], ACTOR, { now: 1000 });
    assert.deepEqual(out.created.tasks.map((t) => t.number), [1, 2, 3]);
    return { doc: out.doc, taskIds: out.created.tasks.map((t) => t.id) };
  }

  function markDone(doc: core.EventPlanDoc, taskId: string, at: number): core.EventPlanDoc {
    return core.applyPlanOps(doc, [
      { op: 'updateTask', taskId, patch: { status: 'done', evidence: ['验收通过'] }, reason: '完成' },
    ], ACTOR, { now: at }).doc;
  }

  it('临时引用同批解析，编号连续；视图按组内顺序排序', () => {
    const { doc } = buildChain();
    assert.deepEqual(doc.tasks.map((t) => [t.id, t.number, t.dependsOn]), [
      ['t_1', 1, null],
      ['t_2', 2, 't_1'],
      ['t_3', 3, 't_2'],
    ]);
    const view = core.toPlanView(doc);
    assert.equal(view.activeTaskCount, 3);
    assert.deepEqual(view.tasks.map((t) => t.number), [1, 2, 3]);
  });

  it('前置重开 → 下游已完成项持久标 needsReview、完成数下降；重新完成后不自动恢复；确认复核后恢复', () => {
    let { doc, taskIds } = buildChain();
    for (const id of taskIds) doc = markDone(doc, id, 2000);
    assert.equal(core.toPlanView(doc).counts.done, 3, '三项均有效完成');

    // 重开 A（必须带原因）
    const reopened = core.applyPlanOps(doc, [
      { op: 'updateTask', taskId: 't_1', patch: { status: 'doing' }, reason: '范围调整' },
    ], ACTOR, { now: 3000 }).doc;
    const view1 = core.toPlanView(reopened);
    assert.equal(view1.counts.done, 0, 'A 重开后完成数 3 → 0（B/C 待复核）');
    assert.equal(view1.counts.blocked, 2, 'B/C 显示归阻塞桶');
    assert.equal(reopened.tasks.find((t) => t.id === 't_2')?.needsReview, true);
    assert.equal(reopened.tasks.find((t) => t.id === 't_3')?.needsReview, true);
    assert.equal(view1.tasks.find((t) => t.id === 't_2')?.displayStatus, 'blocked');
    assert.equal(view1.tasks.find((t) => t.id === 't_2')?.status, 'done', '记录状态保持 done');

    // A 重新完成 → A 有效完成，但 B/C 仍需显式确认
    const aDone = core.applyPlanOps(reopened, [
      { op: 'updateTask', taskId: 't_1', patch: { status: 'done', evidence: ['重新验收'] }, reason: '返工完成' },
    ], ACTOR, { now: 4000 }).doc;
    const view2 = core.toPlanView(aDone);
    assert.equal(view2.counts.done, 1, 'A 恢复完成，B/C 仍待复核（不自动恢复）');

    const bConfirmed = core.applyPlanOps(aDone, [{ op: 'confirmReview', taskId: 't_2' }], ACTOR, { now: 5000 }).doc;
    assert.equal(core.toPlanView(bConfirmed).counts.done, 2);
    const cConfirmed = core.applyPlanOps(bConfirmed, [{ op: 'confirmReview', taskId: 't_3' }], ACTOR, { now: 6000 }).doc;
    assert.equal(core.toPlanView(cConfirmed).counts.done, 3);
  });

  it('待开始任务前置未满足 → 显示归阻塞桶', () => {
    const { doc } = buildChain();
    const view = core.toPlanView(doc);
    assert.equal(view.counts.todo, 1, '仅 A 无前置 → 待开始');
    assert.equal(view.counts.blocked, 2, 'B/C 等待前置 → 阻塞桶');
    assert.equal(view.tasks.find((t) => t.id === 't_2')?.displayStatus, 'blocked');
    assert.equal(view.tasks.find((t) => t.id === 't_2')?.status, 'todo');
  });

  it('校验：阻塞要原因、完成要依据、重开 / 解除阻塞要原因、禁自依赖与环、未改内容拒绝', () => {
    const { doc } = buildChain();
    expectGovernanceCode(() => core.applyPlanOps(doc, [
      { op: 'updateTask', taskId: 't_1', patch: { status: 'blocked' }, reason: '卡住' },
    ], ACTOR, { now: 10 }), 'EVENT_PLAN_INVALID');
    expectGovernanceCode(() => core.applyPlanOps(doc, [
      { op: 'updateTask', taskId: 't_1', patch: { status: 'done' }, reason: '完成' },
    ], ACTOR, { now: 10 }), 'EVENT_PLAN_INVALID');
    expectGovernanceCode(() => core.applyPlanOps(doc, [
      { op: 'updateTask', taskId: 't_1', patch: { dependsOn: 't_1' } },
    ], ACTOR, { now: 10 }), 'EVENT_PLAN_INVALID');
    expectGovernanceCode(() => core.applyPlanOps(doc, [
      { op: 'updateTask', taskId: 't_1', patch: { dependsOn: 't_3' } },
    ], ACTOR, { now: 10 }), 'EVENT_PLAN_INVALID');
    expectGovernanceCode(() => core.applyPlanOps(doc, [
      { op: 'updateTask', taskId: 't_1', patch: { title: 'A' } },
    ], ACTOR, { now: 10 }), 'EVENT_PLAN_INVALID');

    // 解除阻塞必须给说明
    const blocked = core.applyPlanOps(doc, [
      { op: 'updateTask', taskId: 't_1', patch: { status: 'blocked', blocker: '等待接口' }, reason: '卡住' },
    ], ACTOR, { now: 20 }).doc;
    expectGovernanceCode(() => core.applyPlanOps(blocked, [
      { op: 'updateTask', taskId: 't_1', patch: { status: 'doing' } },
    ], ACTOR, { now: 30 }), 'EVENT_PLAN_INVALID');
    const unblocked = core.applyPlanOps(blocked, [
      { op: 'updateTask', taskId: 't_1', patch: { status: 'doing' }, reason: '接口已就绪' },
    ], ACTOR, { now: 30 }).doc;
    assert.equal(unblocked.tasks[0]?.status, 'doing');

    // 已完成重开必须给原因
    const done = markDone(doc, 't_1', 40);
    expectGovernanceCode(() => core.applyPlanOps(done, [
      { op: 'updateTask', taskId: 't_1', patch: { status: 'todo' } },
    ], ACTOR, { now: 50 }), 'EVENT_PLAN_INVALID');
  });

  it('移出任务：必须给原因；仍有下游依赖时拒绝；移出后编号不复用、不进分母', () => {
    const { doc } = buildChain();
    expectGovernanceCode(() => core.applyPlanOps(doc, [
      { op: 'removeTask', taskId: 't_1', reason: '' },
    ], ACTOR, { now: 10 }), 'EVENT_PLAN_INVALID');
    // t_2 依赖 t_1 → 先不能移出 t_1
    expectGovernanceCode(() => core.applyPlanOps(doc, [
      { op: 'removeTask', taskId: 't_1', reason: '不做了' },
    ], ACTOR, { now: 10 }), 'EVENT_PLAN_INVALID');

    // 移出叶子 t_3，再新增任务 → 编号 4（不复用 3）
    const removed = core.applyPlanOps(doc, [
      { op: 'removeTask', taskId: 't_3', reason: '合并到 t_2' },
    ], ACTOR, { now: 20 }).doc;
    const view = core.toPlanView(removed);
    assert.equal(view.activeTaskCount, 2);
    assert.equal(view.removedCount, 1);
    assert.equal(view.removedTasks[0]?.removedReason, '合并到 t_2');
    assert.equal(view.counts.done + view.counts.doing + view.counts.blocked + view.counts.todo, 2, '移出项不进分母');

    const added = core.applyPlanOps(removed, [
      { op: 'addTask', groupId: 'g_1', title: 'D' },
    ], ACTOR, { now: 30 });
    assert.equal(added.created.tasks[0]?.number, 4);
  });

  it('分组：重名拒绝、内有任务拒绝删除、空组可删', () => {
    const { doc } = buildChain();
    expectGovernanceCode(() => core.applyPlanOps(doc, [
      { op: 'createGroup', name: '主线' },
    ], ACTOR, { now: 10 }), 'EVENT_PLAN_INVALID');
    expectGovernanceCode(() => core.applyPlanOps(doc, [
      { op: 'deleteGroup', groupId: 'g_1' },
    ], ACTOR, { now: 10 }), 'EVENT_PLAN_INVALID');
    const withEmpty = core.applyPlanOps(doc, [
      { op: 'createGroup', ref: 'g2', name: '空组' },
    ], ACTOR, { now: 20 });
    const emptyGroupId = withEmpty.created.groups[0]!.id;
    const deleted = core.applyPlanOps(withEmpty.doc, [
      { op: 'deleteGroup', groupId: emptyGroupId },
    ], ACTOR, { now: 30 }).doc;
    assert.equal(deleted.groups.length, 1);
  });
  it('needsReview 生命周期：待复核任务改回 doing 不再挂待复核；显式重设 done 视为重新完成', () => {
    let { doc, taskIds } = buildChain();
    for (const id of taskIds) doc = markDone(doc, id, 2000);
    const reopenedA = core.applyPlanOps(doc, [
      { op: 'updateTask', taskId: 't_1', patch: { status: 'doing' }, reason: '返工' },
    ], ACTOR, { now: 3000 }).doc;
    assert.equal(reopenedA.tasks.find((t) => t.id === 't_2')?.needsReview, true);

    // 待复核的 T02 被重开（done+needsReview → doing）：标记必须清掉（否则进行中仍挂待复核）
    const reopenedB = core.applyPlanOps(reopenedA, [
      { op: 'updateTask', taskId: 't_2', patch: { status: 'doing' }, reason: '重新执行' },
    ], ACTOR, { now: 3500 }).doc;
    assert.equal(reopenedB.tasks.find((t) => t.id === 't_2')?.needsReview, false);

    // 待复核的 T03 通过显式 status=done + 依据更新 视作重新执行通过 → 清标记
    const doneB = core.applyPlanOps(reopenedB, [
      { op: 'updateTask', taskId: 't_2', patch: { status: 'done' }, reason: '重做完成' },
    ], ACTOR, { now: 3600 }).doc;
    const reDoneC = core.applyPlanOps(doneB, [
      { op: 'updateTask', taskId: 't_3', patch: { status: 'done', evidence: ['重新验收'] }, reason: '复核后重新执行' },
    ], ACTOR, { now: 3700 }).doc;
    assert.equal(reDoneC.tasks.find((t) => t.id === 't_3')?.needsReview, false);
  });

  it('整批 reason 兜底：顶层 reason 可满足重开已完成 / 解除阻塞的必填校验并记入变更', () => {
    let { doc, taskIds } = buildChain();
    for (const id of taskIds) doc = markDone(doc, id, 2000);
    const reopened = core.applyPlanOps(doc, [
      { op: 'updateTask', taskId: 't_1', patch: { status: 'doing' } },
    ], ACTOR, { now: 3000, reason: '整批原因替代' }).doc;
    assert.equal(reopened.tasks.find((t) => t.id === 't_1')?.status, 'doing');
    const change = reopened.changes.find((c) => c.taskId === 't_1' && c.kind === 'task-update');
    assert.equal(change?.reason, '整批原因替代');

    const blockedDoc = core.applyPlanOps(doc, [
      { op: 'updateTask', taskId: 't_1', patch: { status: 'blocked', blocker: '等接口' }, reason: '卡住' },
    ], ACTOR, { now: 4000 }).doc;
    const unblocked = core.applyPlanOps(blockedDoc, [
      { op: 'updateTask', taskId: 't_1', patch: { status: 'doing' } },
    ], ACTOR, { now: 5000, reason: '接口就绪' }).doc;
    assert.equal(unblocked.tasks.find((t) => t.id === 't_1')?.status, 'doing');
  });

  it('已移出任务不再被前置变更传播标记（不污染变更历史）', () => {
    let { doc, taskIds } = buildChain();
    for (const id of taskIds) doc = markDone(doc, id, 2000);
    const removedC = core.applyPlanOps(doc, [
      { op: 'removeTask', taskId: 't_3', reason: '不再需要' },
    ], ACTOR, { now: 2500 }).doc;
    const reopened = core.applyPlanOps(removedC, [
      { op: 'updateTask', taskId: 't_1', patch: { status: 'doing' }, reason: '返工' },
    ], ACTOR, { now: 3000 }).doc;
    const c = reopened.tasks.find((t) => t.id === 't_3');
    assert.equal(c?.removed, true);
    assert.equal(c?.needsReview, false, '已移出项不应再被标待复核');
    assert.equal(
      reopened.changes.some((ch) => ch.kind === 'task-review-required' && ch.taskId === 't_3'),
      false,
      '不应为已移出项写待复核变更',
    );
  });

});

// ════════════════ ② 存储与锁 ════════════════

describe('② plan-store 乐观锁 / 幂等 / 门禁 / 删除清理', () => {
  it('首次创建（baseRevision 0）→ 版本 1；旧 baseRevision 再提交 → EVENT_PLAN_REVISION_CONFLICT', async () => {
    const ev = await newEvent();
    const created = await store.applyEventPlan(scope, ev.id, {
      baseRevision: 0,
      ops: [{ op: 'createGroup', ref: 'g', name: '主线' }, { op: 'addTask', groupId: 'g', title: '任务一' }],
    }, ACTOR);
    assert.equal(created.plan.planRevision, 1);
    assert.equal(created.plan.activeTaskCount, 1);
    const hist = store.getEventPlanHistory(scope, ev.id, { limit: 5 }).history;
    assert.equal(hist.items[0]?.actor.type, 'user');
    assert.equal(hist.items[0]?.actor.userId, 'u1');

    await assert.rejects(
      () => store.applyEventPlan(scope, ev.id, {
        baseRevision: 0,
        ops: [{ op: 'addTask', groupId: 'g_1', title: '冲突任务' }],
      }, ACTOR),
      (err: unknown) => {
        assert.ok(err instanceof GovernanceError);
        assert.equal(err.code, 'EVENT_PLAN_REVISION_CONFLICT');
        assert.equal((err.details as Record<string, unknown>)?.currentPlanRevision, 1);
        return true;
      },
    );
  });

  it('requestId 幂等：同指纹重放返回 duplicate 且版本不增；异指纹拒绝', async () => {
    const ev = await newEvent();
    const ops = [{ op: 'createGroup', ref: 'g', name: '主线' }, { op: 'addTask', groupId: 'g', title: '幂等任务' }];
    const first = await store.applyEventPlan(scope, ev.id, { baseRevision: 0, ops, requestId: 'req-1' }, ACTOR);
    assert.equal(first.duplicate, false);
    assert.equal(first.plan.planRevision, 1);

    const replay = await store.applyEventPlan(scope, ev.id, { baseRevision: 0, ops, requestId: 'req-1' }, ACTOR);
    assert.equal(replay.duplicate, true);
    assert.equal(replay.plan.planRevision, 1, '幂等重放不递增版本、不重复建任务');
    assert.equal(store.getEventPlan(scope, ev.id).plan?.activeTaskCount, 1);

    await assert.rejects(
      () => store.applyEventPlan(scope, ev.id, {
        baseRevision: 0,
        ops: [{ op: 'addTask', groupId: 'g_1', title: '另一个内容' }],
        requestId: 'req-1',
      }, ACTOR),
      (err: unknown) => err instanceof GovernanceError && err.code === 'EVENT_PLAN_INVALID',
    );
  });

  it('不改 EventRecord 的 updatedAt / revision；已收口事件拒绝写入', async () => {
    const ev = await newEvent('不变事件字段');
    const before = mustFindEvent(scope, ev.id);
    await store.applyEventPlan(scope, ev.id, {
      baseRevision: 0,
      ops: [{ op: 'createGroup', name: '主线' }, { op: 'addTask', groupId: 'g_1', title: '任务' }],
    }, ACTOR);
    const afterWrite = mustFindEvent(scope, ev.id);
    assert.equal(afterWrite.updatedAt, before.updatedAt, 'updatedAt 不得被计划写入改动');
    assert.equal(afterWrite.revision, before.revision, 'revision 不得被计划写入改动');

    await transitionEvent(scope, { event: ev.id, stage: '已关闭' });
    await assert.rejects(
      () => store.applyEventPlan(scope, ev.id, { baseRevision: 1, ops: [{ op: 'addTask', groupId: 'g_1', title: '收口后' }] }, ACTOR),
      (err: unknown) => err instanceof GovernanceError && err.code === 'EVENT_CLOSED',
    );
  });

  it('只读库拒写且计划文件字节不变', async () => {
    const ev = await newEvent('只读库');
    await store.applyEventPlan(scope, ev.id, {
      baseRevision: 0,
      ops: [{ op: 'createGroup', name: '主线' }, { op: 'addTask', groupId: 'g_1', title: '任务' }],
    }, ACTOR);
    const file = store.getPlanPath(scope, ev.id);
    const bytes = fs.readFileSync(file);

    const toggled = setScopeReadonlyInConfigFile(scope, true);
    assert.equal(toggled.ok, true);
    resetConfigCache();
    try {
      await assert.rejects(
        () => store.applyEventPlan(scope, ev.id, { baseRevision: 1, ops: [{ op: 'addTask', groupId: 'g_1', title: '只读写入' }] }, ACTOR),
        (err: unknown) => (err as { code?: string }).code === 'SCOPE_READONLY',
      );
      assert.deepEqual(fs.readFileSync(file), bytes, '只读库拒绝写入时文件不得变化');
    } finally {
      const restored = setScopeReadonlyInConfigFile(scope, false);
      assert.equal(restored.ok, true);
      resetConfigCache();
    }
  });

  it('删除事件时清理 .plan.json', async () => {
    const ev = await newEvent('删除清理');
    await store.applyEventPlan(scope, ev.id, {
      baseRevision: 0,
      ops: [{ op: 'createGroup', name: '主线' }, { op: 'addTask', groupId: 'g_1', title: '任务' }],
    }, ACTOR);
    const file = store.getPlanPath(scope, ev.id);
    assert.ok(fs.existsSync(file));
    await transitionEvent(scope, { event: ev.id, stage: '已关闭' });
    await deleteEvent(scope, { event: ev.id, docAction: 'wiki' });
    assert.equal(fs.existsSync(file), false, '删除事件后计划文件应被清理');
  });
});

  it('结构损坏的计划文件（缺 receipts 等）→ EVENT_PLAN_INVALID 且保留原文件', async () => {
    const ev = await newEvent('坏文件');
    await store.applyEventPlan(scope, ev.id, {
      baseRevision: 0,
      ops: [{ op: 'createGroup', name: '主线' }, { op: 'addTask', groupId: 'g_1', title: '任务' }],
    }, ACTOR);
    const file = store.getPlanPath(scope, ev.id);
    const broken = JSON.parse(fs.readFileSync(file, 'utf-8')) as Record<string, unknown>;
    delete broken.receipts;
    fs.writeFileSync(file, JSON.stringify(broken), 'utf-8');
    const before = fs.readFileSync(file);
    assert.throws(
      () => store.getEventPlan(scope, ev.id),
      (err: unknown) => err instanceof GovernanceError && err.code === 'EVENT_PLAN_INVALID',
    );
    assert.deepEqual(fs.readFileSync(file), before, '坏文件不得被覆盖或删除');
  });

// ════════════════ ③ 治理 HTTP ════════════════

describe('③ 治理 HTTP /plan 路由', () => {
  let server: http.Server;
  let base = '';
  let authScopes: string[] | null = null;

  before(async () => {
    server = http.createServer((req, res) => {
      void handleGovernanceRoutes(req, res, new URL(req.url ?? '/', 'http://127.0.0.1'), { authScopes, operator: ACTOR })
        .then((handled) => { if (!handled) { res.writeHead(404); res.end(); } });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  async function call(method: string, p: string, body?: unknown): Promise<{ status: number; body: Record<string, any> }> {
    const res = await fetch(`${base}${p}`, {
      method,
      headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, body: await res.json() as Record<string, any> };
  }

  it('路由权限登记：GET plan=read / PATCH plan=write / GET history=read', () => {
    const g = matchRoute('GET', '/governance/events/evt_1/plan');
    assert.equal(g.kind, 'permission');
    assert.equal(g.kind === 'permission' && g.capability, 'knowledge.read');
    const p = matchRoute('PATCH', '/governance/events/evt_1/plan');
    assert.equal(p.kind, 'permission');
    assert.equal(p.kind === 'permission' && p.capability, 'knowledge.write');
    const h = matchRoute('GET', '/governance/events/evt_1/plan/history');
    assert.equal(h.kind, 'permission');
    assert.equal(h.kind === 'permission' && h.capability, 'knowledge.read');
  });

  it('GET 无计划 → plan:null；PATCH 创建 → 200；GET → 计划视图；冲突 409；历史分页', async () => {
    const ev = await newEvent('HTTP 计划');
    const empty = await call('GET', `/api/governance/events/${ev.id}/plan?scope=${scope}`);
    assert.equal(empty.status, 200);
    assert.equal(empty.body.plan, null);

    const created = await call('PATCH', `/api/governance/events/${ev.id}/plan`, {
      scope,
      baseRevision: 0,
      ops: [
        { op: 'createGroup', ref: 'g', name: '主线' },
        { op: 'addTask', groupId: 'g', title: '任务一' },
        { op: 'addTask', groupId: 'g', title: '任务二' },
      ],
      requestId: 'http-req-1',
    });
    assert.equal(created.status, 200);
    assert.equal(created.body.plan.planRevision, 1);
    assert.equal(created.body.plan.activeTaskCount, 2);
    assert.equal(created.body.duplicate, false);

    const got = await call('GET', `/api/governance/events/${ev.id}/plan?scope=${scope}`);
    assert.equal(got.body.plan.planRevision, 1);
    assert.equal(got.body.plan.tasks.length, 2);

    const conflict = await call('PATCH', `/api/governance/events/${ev.id}/plan`, {
      scope,
      baseRevision: 0,
      ops: [{ op: 'addTask', groupId: 'g_1', title: '过期提交' }],
    });
    assert.equal(conflict.status, 409);
    assert.equal(conflict.body.code, 'EVENT_PLAN_REVISION_CONFLICT');
    assert.equal(conflict.body.details.currentPlanRevision, 1);

    // 再写一次扩大历史，再验证分页
    const second = await call('PATCH', `/api/governance/events/${ev.id}/plan`, {
      scope,
      baseRevision: 1,
      ops: [{ op: 'updateTask', taskId: 't_1', patch: { status: 'done', evidence: ['验收一'] }, reason: '完成' }],
    });
    assert.equal(second.status, 200);
    assert.equal(second.body.plan.planRevision, 2);

    const page1 = await call('GET', `/api/governance/events/${ev.id}/plan/history?scope=${scope}&limit=1`);
    assert.equal(page1.status, 200);
    assert.equal(page1.body.items.length, 1);
    assert.equal(page1.body.hasMore, true);
    assert.equal(page1.body.total, 4, '两次提交共 4 条变更（建组 1 + 建任务 2 + 改任务 1）');

    const pageAll = await call('GET', `/api/governance/events/${ev.id}/plan/history?scope=${scope}&limit=50`);
    assert.equal(pageAll.body.items.length, 4);
    assert.equal(pageAll.body.hasMore, false);
  });

  it('参数错误 400；未授权 scope 403；事件不存在 404', async () => {
    const ev = await newEvent('HTTP 错误');
    const bad = await call('PATCH', `/api/governance/events/${ev.id}/plan`, { scope, baseRevision: 0, ops: [] });
    assert.equal(bad.status, 400);
    assert.equal(bad.body.code, 'EVENT_PLAN_INVALID');

    authScopes = ['other-scope-only'];
    try {
      const forbidden = await call('GET', `/api/governance/events/${ev.id}/plan?scope=${scope}`);
      assert.equal(forbidden.status, 403);
      assert.equal(forbidden.body.code, 'FORBIDDEN_SCOPE');
    } finally {
      authScopes = null;
    }

    const missing = await call('GET', `/api/governance/events/evt_missing/plan?scope=${scope}`);
    assert.equal(missing.status, 404);
    assert.equal(missing.body.code, 'EVENT_NOT_FOUND');
  });
});

// ════════════════ ④ MCP 工具 ════════════════

describe('④ MCP ki_event_get(plan) / ki_event_edit(action=plan)', () => {
  const server = new McpServer({ name: 'ki-event-plan-test', version: '0.0.0' });
  registerEventGetTool(server);
  registerEventEditTool(server, { tokenId: 'tok_abc123' });

  type ToolResult = { isError?: boolean; content: Array<{ type: string; text: string }> };
  function tool(name: string): { handler: (args: unknown, extra: unknown) => Promise<ToolResult> } {
    const tools = (server as unknown as { _registeredTools: Record<string, { handler: (args: unknown, extra: unknown) => Promise<ToolResult> }> })._registeredTools;
    const found = tools[name];
    assert.ok(found, `${name} 未注册`);
    return found;
  }
  function parse(res: ToolResult): Record<string, any> {
    return JSON.parse(res.content[res.content.length - 1]!.text) as Record<string, any>;
  }

  it('ki_event_get 默认不返回 plan 键；plan=summary/full/history 返回对应形状', async () => {
    const ev = await newEvent('MCP 计划');
    const created = parse(await tool('ki_event_edit').handler({
      scope, event: ev.id, action: 'plan', baseRevision: 0,
      ops: [
        { op: 'createGroup', name: '主线' },
        { op: 'addTask', groupId: 'g_1', title: '可接手任务' },
        { op: 'addTask', groupId: 'g_1', title: '阻塞任务', status: 'blocked', blocker: '等确认' },
      ],
    }, {}));
    assert.equal(created.ok, true);
    assert.equal(created.action, 'plan');
    assert.equal(created.planRevision, 1);
    assert.equal(created.created.tasks.length, 2);

    const plain = parse(await tool('ki_event_get').handler({ scope, event: ev.id }, {}));
    assert.equal('plan' in plain, false, '默认不传 plan 时响应不得多出 plan 键');

    const none = parse(await tool('ki_event_get').handler({ scope, event: ev.id, plan: 'none' }, {}));
    assert.equal('plan' in none, false);

    const summary = parse(await tool('ki_event_get').handler({ scope, event: ev.id, plan: 'summary' }, {}));
    assert.equal(summary.plan.planRevision, 1);
    assert.deepEqual(summary.plan.counts, { done: 0, doing: 0, blocked: 1, todo: 1 });
    assert.deepEqual(summary.plan.ready.map((r: Record<string, unknown>) => r.title), ['可接手任务']);

    const full = parse(await tool('ki_event_get').handler({ scope, event: ev.id, plan: 'full' }, {}));
    assert.equal(full.plan.tasks.length, 2);
    assert.equal(full.plan.groups.length, 1);

    const history = parse(await tool('ki_event_get').handler({ scope, event: ev.id, plan: 'history' }, {}));
    assert.equal(history.plan.planRevision, 1);
    assert.equal(history.plan.items.length, 3);
    assert.equal(history.plan.hasMore, false);
  });

  it('action=plan：操作者身份取服务端 tokenId（不采信入参）；版本冲突返回 code；多余字段拒绝', async () => {
    const ev = await newEvent('MCP 冲突');
    // 伪造身份字段：即使直接调 handler 混带入参 actor 也不会被采信（身份只取服务端 tokenId）
    const forged = parse(await tool('ki_event_edit').handler({
      scope, event: ev.id, action: 'plan', baseRevision: 0,
      ops: [{ op: 'createGroup', name: '主线' }],
      actor: { type: 'user', label: '伪造', userId: 'evil' },
    }, {}));
    assert.equal(forged.ok, true);
    const forgedHistory = parse(await tool('ki_event_get').handler({ scope, event: ev.id, plan: 'history' }, {}));
    assert.equal(forgedHistory.plan.items[0].actor.type, 'token', '不接受入参自报 actor');
    assert.equal(forgedHistory.plan.items[0].actor.tokenId, 'tok_abc123');

    // 正确调用（无伪造字段）
    const ok = parse(await tool('ki_event_edit').handler({
      scope, event: ev.id, action: 'plan', baseRevision: 1,
      ops: [{ op: 'addTask', groupId: 'g_1', title: '任务' }],
      requestId: 'mcp-req-2',
    }, {}));
    assert.equal(ok.ok, true);
    assert.equal(ok.planRevision, 2);

    const history = parse(await tool('ki_event_get').handler({ scope, event: ev.id, plan: 'history' }, {}));
    const createChange = history.plan.items.find((c: Record<string, any>) => c.kind === 'task-create');
    assert.equal(createChange.actor.type, 'token');
    assert.equal(createChange.actor.tokenId, 'tok_abc123', 'actor 来自服务端注入的 tokenId');

    // 版本冲突 → isError + code
    const conflict = await tool('ki_event_edit').handler({
      scope, event: ev.id, action: 'plan', baseRevision: 1,
      ops: [{ op: 'addTask', groupId: 'g_1', title: '过期任务' }],
    }, {});
    assert.equal(conflict.isError, true);
    const conflictBody = parse(conflict);
    assert.equal(conflictBody.code, 'EVENT_PLAN_REVISION_CONFLICT');

    // 互斥：plan 与 docRefs 混传被拒
    const mixed = await tool('ki_event_edit').handler({
      scope, event: ev.id, action: 'plan', baseRevision: 2,
      ops: [{ op: 'addTask', groupId: 'g_1', title: 'x' }],
      docRefs: [{ group: 'g', name: 'd' }],
    }, {});
    assert.equal(mixed.isError, true);
    assert.match(parse(mixed).error, /不接受这些字段/);
  });
  it('无 tokenId 但有已认证会话（Web 登录会话）→ 操作者记「登录会话」，不伪装成本机', async () => {
    const server2 = new McpServer({ name: 'ki-event-plan-auth-test', version: '0.0.0' });
    registerEventEditTool(server2, { tokenId: null, hasAuth: true });
    const tools = (server2 as unknown as { _registeredTools: Record<string, { handler: (args: unknown, extra: unknown) => Promise<ToolResult> }> })._registeredTools;
    const ev = await newEvent('会话身份');
    const res = await tools.ki_event_edit!.handler({
      scope, event: ev.id, action: 'plan', baseRevision: 0,
      ops: [{ op: 'createGroup', name: '主线' }],
    }, {});
    assert.equal(parse(res).ok, true);
    const hist = store.getEventPlanHistory(scope, ev.id, { limit: 5 }).history;
    const change = hist.items.find((c) => c.kind === 'group-create');
    assert.equal(change?.actor.type, 'user');
    assert.equal(change?.actor.label, '登录会话');
  });
});

