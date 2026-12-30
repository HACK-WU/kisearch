/**
 * 事件任务计划前端模型（`src/lib/eventPlanModel.ts`）单测
 *
 * 锁住的不变量（每条都对应一次真实的误读风险）：
 *   ① 状态筛选与分组按 `displayStatus`（待复核 / 等待前置归阻塞桶），不按记录状态；
 *   ② 行内提示：前置未满足的待办 → 等待 Txx；已完成但待复核 → 需复核；
 *   ③ 表单 → ops：新分组走同一批 `createGroup` 临时引用 `g_new`；重开已完成 / 解除阻塞必须填变更备注；
 *      完成必须有依据、阻塞必须有原因；未改动拒绝；
 *   ④ 前置候选排除自己与会成环的任务；
 *   ⑤ 交接摘要覆盖全部任务（含待复核提示）与移出项；
 *   ⑥ 错误码映射给可执行提示（冲突 / 已收口 / 只读 / 视图 / 写锁忙）。
 *
 * 运行：cd web && npm run test
 */
import assert from 'node:assert/strict';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';

const webRoot = fileURLToPath(new URL('..', import.meta.url));
const vite = await createServer({
  configFile: path.join(webRoot, 'vite.config.ts'),
  root: webRoot,
  server: { middlewareMode: true },
  appType: 'custom',
  logLevel: 'silent',
});
const model = await vite.ssrLoadModule('/src/lib/eventPlanModel.ts');
after(async () => vite.close());

const {
  assigneeOptions,
  buildHandoffText,
  buildSaveOps,
  depHint,
  dependencyCandidates,
  filterTasks,
  formatPlanTime,
  formFromTask,
  getTask,
  groupedTasks,
  planErrorText,
  taskCode,
} = model;

function makeTask(over = {}) {
  return {
    id: 't_1',
    number: 1,
    groupId: 'g_1',
    order: 1,
    title: '任务一',
    status: 'todo',
    displayStatus: 'todo',
    needsReview: false,
    assignee: null,
    dependsOn: null,
    blocker: '',
    nextStep: '',
    evidence: [],
    removed: false,
    removedReason: null,
    updatedAt: 0,
    ...over,
  };
}

function makeView(tasks, groups = [{ id: 'g_1', name: '主线', order: 1 }]) {
  const counts = { done: 0, doing: 0, blocked: 0, todo: 0 };
  for (const task of tasks) counts[task.displayStatus] += 1;
  return {
    eventId: 'evt_1',
    planRevision: 3,
    updatedAt: 1000,
    groups,
    tasks,
    removedTasks: tasks.filter((task) => task.removed),
    counts,
    activeTaskCount: tasks.filter((task) => !task.removed).length,
    removedCount: tasks.filter((task) => task.removed).length,
  };
}

describe('taskCode', () => {
  it('两位补零', () => {
    assert.equal(taskCode(1), 'T01');
    assert.equal(taskCode(12), 'T12');
  });
});

describe('depHint', () => {
  const dep = makeTask({ id: 't_1', number: 1, status: 'doing', displayStatus: 'doing' });
  it('前置未满足的待办 → 等待前置', () => {
    const task = makeTask({ id: 't_2', number: 2, dependsOn: 't_1', displayStatus: 'blocked' });
    const view = makeView([dep, task]);
    assert.deepEqual(depHint(view, task), { kind: 'wait', text: '等待 T01 完成' });
  });
  it('已完成但待复核 → 需复核', () => {
    const task = makeTask({
      id: 't_2', number: 2, dependsOn: 't_1', status: 'done', displayStatus: 'blocked', needsReview: true, evidence: ['x'],
    });
    const view = makeView([dep, task]);
    assert.equal(depHint(view, task)?.kind, 'review');
    assert.match(depHint(view, task).text, /需复核/);
  });
  it('正常状态无提示；人工阻塞不算等待/待复核提示', () => {
    const ok = makeTask({ id: 't_2', number: 2, displayStatus: 'blocked', status: 'blocked' });
    const view = makeView([dep, ok]);
    assert.equal(depHint(view, ok), null);
    assert.equal(depHint(view, dep), null);
  });
});

describe('filterTasks / groupedTasks / assigneeOptions', () => {
  const tasks = [
    makeTask({ id: 't_1', number: 1 }),
    makeTask({ id: 't_2', number: 2, title: '提示词配置', assignee: '后端 Agent', displayStatus: 'blocked' }),
    makeTask({ id: 't_3', number: 3, groupId: 'g_2', title: '联调', assignee: '测试 Agent', status: 'done', displayStatus: 'done', evidence: ['验收'] }),
  ];
  const view = makeView(tasks, [
    { id: 'g_1', name: '主线', order: 1 },
    { id: 'g_2', name: '验收', order: 2 },
  ]);

  it('按 displayStatus 筛选（待复核/等待归阻塞桶）', () => {
    assert.equal(filterTasks(view, { status: 'blocked', assignee: '', query: '' }).length, 1);
    assert.equal(filterTasks(view, { status: 'done', assignee: '', query: '' }).length, 1);
    assert.equal(filterTasks(view, { status: 'todo', assignee: '', query: '' }).length, 1);
  });

  it('执行人与关键词（名称或编号）', () => {
    assert.equal(filterTasks(view, { status: 'all', assignee: '后端 Agent', query: '' }).length, 1);
    assert.equal(filterTasks(view, { status: 'all', assignee: '未分派', query: '' }).length, 1);
    assert.equal(filterTasks(view, { status: 'all', assignee: '', query: 't03' }).length, 1);
    assert.equal(filterTasks(view, { status: 'all', assignee: '', query: '提示词' }).length, 1);
  });

  it('分组只返回有命中的组，且按 view.groups 顺序', () => {
    const groups = groupedTasks(view, filterTasks(view, { status: 'all', assignee: '', query: '' }));
    assert.deepEqual(groups.map((item) => item.group.name), ['主线', '验收']);
    const doneOnly = groupedTasks(view, filterTasks(view, { status: 'done', assignee: '', query: '' }));
    assert.deepEqual(doneOnly.map((item) => item.group.name), ['验收']);
  });

  it('无筛选时保留空分组（includeEmpty），筛选中只保留有命中的组', () => {
    const withEmpty = makeView(tasks, [
      { id: 'g_1', name: '主线', order: 1 },
      { id: 'g_2', name: '验收', order: 2 },
      { id: 'g_3', name: '空组', order: 3 },
    ]);
    const all = filterTasks(withEmpty, { status: 'all', assignee: '', query: '' });
    assert.deepEqual(groupedTasks(withEmpty, all, { includeEmpty: true }).map((g) => g.group.name), ['主线', '验收', '空组']);
    assert.equal(groupedTasks(withEmpty, all, { includeEmpty: true }).find((g) => g.group.name === '空组').tasks.length, 0);
    const done = filterTasks(withEmpty, { status: 'done', assignee: '', query: '' });
    assert.deepEqual(groupedTasks(withEmpty, done, { includeEmpty: false }).map((g) => g.group.name), ['验收']);
  });

  it('执行人选项去重且含未分派', () => {
    const options = assigneeOptions(tasks);
    assert.deepEqual(options, ['未分派', '后端 Agent', '测试 Agent']);
  });

  it('getTask 支持 null 视图', () => {
    assert.equal(getTask(null, 't_1'), null);
    assert.equal(getTask(view, 't_2')?.title, '提示词配置');
  });
});

describe('dependencyCandidates', () => {
  const tasks = [
    makeTask({ id: 't_1', number: 1, dependsOn: null }),
    makeTask({ id: 't_2', number: 2, dependsOn: 't_1' }),
    makeTask({ id: 't_3', number: 3, dependsOn: 't_2' }),
  ];
  const view = makeView(tasks);

  it('排除自己', () => {
    assert.equal(dependencyCandidates(view, 't_2').some((task) => task.id === 't_2'), false);
  });
  it('排除会成环的候选（t_1 不能选 t_2/t_3）', () => {
    assert.deepEqual(dependencyCandidates(view, 't_1').map((task) => task.id), []);
  });
  it('叶子 t_3 可选 t_1/t_2', () => {
    assert.deepEqual(dependencyCandidates(view, 't_3').map((task) => task.id), ['t_1', 't_2']);
  });
  it('新建任务时全部可选', () => {
    assert.equal(dependencyCandidates(view, null).length, 3);
  });
});

describe('buildSaveOps', () => {
  const view = makeView([
    makeTask({ id: 't_1', number: 1, title: '已完成项', status: 'done', displayStatus: 'done', evidence: ['验收'] }),
    makeTask({ id: 't_2', number: 2, title: '阻塞项', status: 'blocked', displayStatus: 'blocked', blocker: '等接口' }),
  ], [{ id: 'g_1', name: '主线', order: 1 }]);

  function baseForm(over = {}) {
    return { ...formFromTask(null, view), ...over };
  }

  it('新建任务到已有分组 → addTask', () => {
    const out = buildSaveOps(view, baseForm({ title: '新任务', groupName: '主线' }));
    assert.equal('ops' in out, true);
    assert.equal(out.ops.length, 1);
    assert.equal(out.ops[0].op, 'addTask');
    assert.equal(out.ops[0].groupId, 'g_1');
    assert.equal(out.ops[0].status, 'todo');
  });

  it('新建任务到新分组 → createGroup(ref=g_new) + addTask', () => {
    const out = buildSaveOps(view, baseForm({ title: '复现', groupName: '复现与回归' }));
    assert.deepEqual(out.ops.map((op) => op.op), ['createGroup', 'addTask']);
    assert.equal(out.ops[0].ref, 'g_new');
    assert.equal(out.ops[1].groupId, 'g_new');
  });

  it('校验：名称 / 分组 / 阻塞原因 / 完成依据', () => {
    assert.equal(buildSaveOps(view, baseForm({ title: '  ' })).error, '请填写名称和分组');
    assert.equal(buildSaveOps(view, baseForm({ title: 'x', groupName: '' })).error, '请填写名称和分组');
    assert.equal(buildSaveOps(view, baseForm({ title: 'x', groupName: '主线', status: 'blocked' })).error, '阻塞状态必须填写阻塞原因');
    assert.equal(buildSaveOps(view, baseForm({ title: 'x', groupName: '主线', status: 'done' })).error, '已完成任务必须填写完成依据');
  });

  it('编辑：重开已完成必须填变更备注；填了 → updateTask(patch.status)', () => {
    const done = getTask(view, 't_1');
    const noReason = buildSaveOps(view, { ...formFromTask(done, view), status: 'doing', reason: '' });
    assert.equal(noReason.error, '重开已完成任务必须填写变更备注');
    const ok = buildSaveOps(view, { ...formFromTask(done, view), status: 'doing', reason: '范围调整' });
    assert.equal(ok.ops[0].op, 'updateTask');
    assert.equal(ok.ops[0].taskId, 't_1');
    assert.equal(ok.ops[0].patch.status, 'doing');
    assert.equal(ok.ops[0].reason, '范围调整');
  });

  it('编辑：解除阻塞必须填变更备注', () => {
    const blocked = getTask(view, 't_2');
    const noReason = buildSaveOps(view, { ...formFromTask(blocked, view), status: 'doing', reason: '' });
    assert.equal(noReason.error, '解除阻塞必须填写变更备注');
    const ok = buildSaveOps(view, { ...formFromTask(blocked, view), status: 'doing', reason: '接口已就绪' });
    assert.equal(ok.ops[0].patch.status, 'doing');
  });

  it('编辑：未改动拒绝；改到新分组 → createGroup + updateTask', () => {
    const task = getTask(view, 't_2');
    assert.equal(buildSaveOps(view, formFromTask(task, view)).error, '尚未修改任务');
    const moved = buildSaveOps(view, { ...formFromTask(task, view), groupName: '新分组' });
    assert.deepEqual(moved.ops.map((op) => op.op), ['createGroup', 'updateTask']);
    assert.equal(moved.ops[1].patch.groupId, 'g_new');
  });
});

describe('buildHandoffText', () => {
  const tasks = [
    makeTask({ id: 't_1', number: 1, title: '阻塞项', status: 'blocked', displayStatus: 'blocked', blocker: '等确认', assignee: '后端 Agent' }),
    makeTask({ id: 't_2', number: 2, title: '待复核项', status: 'done', displayStatus: 'blocked', needsReview: true, evidence: ['验收'] }),
    makeTask({ id: 't_3', number: 3, title: '已完成项', status: 'done', displayStatus: 'done', evidence: ['验收'] }),
    makeTask({ id: 't_4', number: 4, title: '已移出项', removed: true, removedReason: '范围缩减' }),
  ];
  const view = makeView(tasks);
  const text = buildHandoffText(view, { title: '#23 会话记忆', stage: '实施中' });

  it('首行与完成数、四段齐全、覆盖全部未移出任务', () => {
    assert.match(text, /^#23 会话记忆 · 实施中/);
    assert.match(text, /已完成 1 \/ 3/);
    for (const label of ['【阻塞】', '【进行中】', '【待开始】', '【已完成】']) {
      assert.ok(text.includes(label), `缺 ${label}`);
    }
    for (const code of ['T01', 'T02', 'T03']) assert.ok(text.includes(code), `缺 ${code}`);
  });

  it('待复核标注与移出项原因', () => {
    assert.match(text, /需复核/);
    assert.match(text, /已移出 1 项/);
    assert.match(text, /原因：范围缩减/);
  });
});

describe('formatPlanTime / planErrorText', () => {
  it('毫秒时间戳格式化非空字符串', () => {
    assert.ok(formatPlanTime(1798530213553).length > 0);
  });
  it('错误码映射可执行文案', () => {
    assert.match(planErrorText({ code: 'EVENT_PLAN_REVISION_CONFLICT', message: 'x' }), /已被其他操作更新/);
    assert.match(planErrorText({ code: 'EVENT_CLOSED', message: 'x' }), /已收口/);
    assert.match(planErrorText({ code: 'SCOPE_READONLY', message: 'x' }), /只读/);
    assert.match(planErrorText({ code: 'VIEW_NOT_WRITABLE', message: 'x' }), /视图/);
    assert.match(planErrorText({ code: 'SCOPE_OPERATION_BUSY', message: 'x' }), /稍后重试/);
    assert.equal(planErrorText({ message: '原样透出' }), '原样透出');
  });
});
