/**
 * 任务列表查询模型单测（2026-10-30）
 *
 * 锁住「卡片即筛选」之后的口径：
 *   - 5 个筛选态与卡片计数同判据（原「最近结束」已删；2026-12-03 追加「有更新」）；
 *   - 搜索支持知识库 / 操作 / 来源 / 错误 / 摘要 / **状态关键词**；
 *   - 默认开始时间降序；点同列翻转、点新列回默认降序；
 *   - 持续时间排序：无耗时（运行中 / 排队中）固定排末尾，不随升降序翻转。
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
const {
  TASK_FILTERS, DEFAULT_TASK_SORT, buildTaskScopeOptions, countTasks, filterTaskScopeRows,
  matchesTaskFilter, matchesTaskScope, matchesTaskSearch, nextTaskSort, queryTasks,
  shouldShowTaskPager, sortTasks, taskDurationSeconds, taskFilterLabel, taskToolbarCount,
} = await vite.ssrLoadModule('/src/lib/taskQueryModel.ts');
const { taskHasUpdates } = await vite.ssrLoadModule('/src/lib/taskDetailModel.ts');

after(async () => { await vite.close(); });

const NOW = 1_790_000_000_000;

function task(overrides = {}) {
  return {
    id: overrides.id ?? 'T1',
    source: 'web',
    operation: 'datasource-sync',
    scope: 'blog-es',
    state: 'succeeded',
    createdAt: NOW,
    updatedAt: NOW,
    startedAt: NOW,
    finishedAt: NOW + 3_000,
    ...overrides,
  };
}

const text = (summary = '', sourceText = '网页', operationText = '数据源同步') => ({ summary, sourceText, operationText });

describe('筛选：4 个筛选态与卡片同判据', () => {
  const tasks = [
    task({ id: 'a', state: 'succeeded' }),
    task({ id: 'b', state: 'failed' }),
    task({ id: 'c', state: 'unknown' }),
    task({ id: 'd', state: 'partial' }),
    task({ id: 'e', state: 'running', finishedAt: undefined }),
    task({ id: 'f', state: 'queued', startedAt: undefined, finishedAt: undefined }),
    task({ id: 'g', state: 'cancelled' }),
  ];

  it('卡片顺序与标签固定（全部任务在最左，「有更新」在最后）', () => {
    assert.deepEqual(TASK_FILTERS.map((def) => def.key), ['all', 'failed', 'partial', 'running', 'updated']);
    assert.equal(TASK_FILTERS[4].label, '有更新');
    assert.equal(TASK_FILTERS[0].label, '全部任务');
    assert.equal(taskFilterLabel('failed'), '失败 / 状态未知');
  });

  it('各筛选态计数', () => {
    assert.equal(countTasks(tasks, 'all'), 7);
    assert.equal(countTasks(tasks, 'failed'), 2, '失败 + 状态未知');
    assert.equal(countTasks(tasks, 'partial'), 1);
    assert.equal(countTasks(tasks, 'running'), 2, '运行中 + 排队中');
  });

  it('已取消 / 已完成不落进任何异常筛选', () => {
    assert.equal(matchesTaskFilter(task({ state: 'cancelled' }), 'failed'), false);
    assert.equal(matchesTaskFilter(task({ state: 'succeeded' }), 'partial'), false);
  });

  it('「有更新」只认新增 / 变更 ≥1 篇，且与状态无关', () => {
    const created = task({ id: 'u1', result: { createdTotal: 2, modifiedTotal: 0 } });
    const modified = task({ id: 'u2', result: { createdTotal: 0, modifiedTotal: 3 } });
    const none = task({ id: 'u3', result: { createdTotal: 0, modifiedTotal: 0 } });
    const failedButUpdated = task({ id: 'u4', state: 'failed', result: { createdTotal: 1 } });
    assert.equal(matchesTaskFilter(created, 'updated'), true);
    assert.equal(matchesTaskFilter(modified, 'updated'), true);
    assert.equal(matchesTaskFilter(none, 'updated'), false);
    assert.equal(matchesTaskFilter(failedButUpdated, 'updated'), true, '失败任务也可能已写入部分文档');
    assert.equal(countTasks([created, modified, none, failedButUpdated], 'updated'), 3);
  });

  it('「有更新」不把「没有快照」读成「0 篇无变化」', () => {
    // 旧记录 / 运行中：result 缺失 ⇒ 不计入，但也不能当作明确的"无变化"证据
    assert.equal(taskHasUpdates(task({ result: undefined })), false);
    assert.equal(taskHasUpdates(task({ result: { files: { completed: 5, skipped: 0, incomplete: 0, unchanged: 0, duplicatesSkipped: 0 } } })), false);
    assert.equal(matchesTaskFilter(task({ result: undefined }), 'updated'), false);
  });

  it('「有更新」认明细兜底（只有 created/modified 数组、无 Total 的旧 daemon）', () => {
    assert.equal(taskHasUpdates(task({ result: { created: [['g', 'r']] } })), true);
    assert.equal(taskHasUpdates(task({ result: { modified: [['g', 'r']] } })), true);
    assert.equal(taskHasUpdates(task({ result: { created: [], modified: [] } })), false);
  });
});

describe('知识库筛选（独立维度，与状态卡叠加）', () => {
  const tasks = [
    task({ id: 'a', scope: 'blog-es' }),
    task({ id: 'b', scope: 'blog-es', result: { createdTotal: 1 } }),
    task({ id: 'c', scope: 'docs-site', state: 'failed' }),
    task({ id: 'd', scope: 'unknown' }),
  ];

  it('选项按任务数降序、同数按名字升序；unknown 不入选项', () => {
    assert.deepEqual(buildTaskScopeOptions(tasks), [
      { scope: 'blog-es', count: 2 },
      { scope: 'docs-site', count: 1 },
    ]);
  });

  it('空值放行（全部知识库），有值精确匹配', () => {
    assert.equal(matchesTaskScope(task({ scope: 'blog-es' }), ''), true);
    assert.equal(matchesTaskScope(task({ scope: 'blog-es' }), 'blog-es'), true);
    assert.equal(matchesTaskScope(task({ scope: 'blog-es' }), 'docs-site'), false);
  });

  it('knowledge 维度与状态卡叠加收窄', () => {
    const onlyBlog = queryTasks({ tasks, filter: 'all', query: '', sort: DEFAULT_TASK_SORT, scopeFilter: 'blog-es', describe: () => text() });
    assert.deepEqual(onlyBlog.map((t) => t.id), ['a', 'b']);
    const failedBlog = queryTasks({ tasks, filter: 'failed', query: '', sort: DEFAULT_TASK_SORT, scopeFilter: 'blog-es', describe: () => text() });
    assert.deepEqual(failedBlog.map((t) => t.id), []);
    const updatedBlog = queryTasks({ tasks, filter: 'updated', query: '', sort: DEFAULT_TASK_SORT, scopeFilter: 'blog-es', describe: () => text() });
    assert.deepEqual(updatedBlog.map((t) => t.id), ['b']);
  });

  it('不传 scopeFilter 时行为与旧版一致', () => {
    const all = queryTasks({ tasks, filter: 'all', query: '', sort: DEFAULT_TASK_SORT, describe: () => text() });
    assert.equal(all.length, 4);
  });

  it('卡片计数吃知识库维度：数字必须等于选中后列表的行数', () => {
    // 回归点（2026-12-03 实际复现过）：卡片只按状态计数时，选库后「卡上写 21、点进去 2 条」
    assert.equal(countTasks(tasks, 'all', 'blog-es'), 2);
    const visible = queryTasks({ tasks, filter: 'all', query: '', sort: DEFAULT_TASK_SORT, scopeFilter: 'blog-es', describe: () => text() });
    assert.equal(countTasks(tasks, 'all', 'blog-es'), visible.length, '卡片数字与列表行数必须同一口径');
    // 默认参数（不传知识库）保持旧行为
    assert.equal(countTasks(tasks, 'all'), 4);
  });
});

describe('搜索：支持状态关键词', () => {
  it('空关键词放行', () => {
    assert.equal(matchesTaskSearch(task(), '   ', text()), true);
  });

  it('状态词可命中（进行中 / 排队 / 失败 / 已完成）', () => {
    assert.equal(matchesTaskSearch(task({ state: 'running' }), '进行中', text()), true);
    assert.equal(matchesTaskSearch(task({ state: 'queued' }), '排队', text()), true);
    assert.equal(matchesTaskSearch(task({ state: 'failed' }), '失败', text()), true);
    assert.equal(matchesTaskSearch(task({ state: 'succeeded' }), '已完成', text()), true);
    assert.equal(matchesTaskSearch(task({ state: 'running' }), '已完成', text()), false);
  });

  it('知识库 / 操作 / 来源 / 错误 / 摘要均可命中', () => {
    assert.equal(matchesTaskSearch(task({ scope: 'langchain' }), 'langchain', text()), true);
    assert.equal(matchesTaskSearch(task(), '数据源同步', text('', '网页', '数据源同步')), true);
    assert.equal(matchesTaskSearch(task({ source: 'scheduler' }), '定时同步', text('', '定时同步')), true);
    assert.equal(matchesTaskSearch(task({ error: '磁盘写满' }), '磁盘', text()), true);
    assert.equal(matchesTaskSearch(task(), '新增 3 篇', text('成功 3 · 新增 3 篇')), true);
  });
});

describe('排序', () => {
  const a = task({ id: 'a', startedAt: NOW + 2_000, finishedAt: NOW + 2_000 + 45_000 });
  const b = task({ id: 'b', startedAt: NOW + 1_000, finishedAt: NOW + 1_000 + 500 });
  const c = task({ id: 'c', state: 'running', startedAt: NOW + 3_000, finishedAt: undefined });

  it('默认开始时间降序（最新在前）', () => {
    assert.deepEqual(DEFAULT_TASK_SORT, { key: 'start', dir: 'desc' });
    assert.deepEqual(sortTasks([b, a, c], DEFAULT_TASK_SORT).map((t) => t.id), ['c', 'a', 'b']);
  });

  it('同列翻转 / 换列回默认降序', () => {
    assert.deepEqual(nextTaskSort({ key: 'start', dir: 'desc' }, 'start'), { key: 'start', dir: 'asc' });
    assert.deepEqual(nextTaskSort({ key: 'start', dir: 'asc' }, 'duration'), { key: 'duration', dir: 'desc' });
  });

  it('持续时间降序：45s 在 0.5s 前', () => {
    assert.deepEqual(
      sortTasks([b, a, c], { key: 'duration', dir: 'desc' }).map((t) => t.id),
      ['a', 'b', 'c'],
    );
  });

  it('持续时间升序：无耗时行仍排末尾', () => {
    assert.deepEqual(
      sortTasks([a, c, b], { key: 'duration', dir: 'asc' }).map((t) => t.id),
      ['b', 'a', 'c'],
    );
  });

  it('<1s 记 0.4s，与 1s 可区分；缺时间戳为 null', () => {
    assert.equal(taskDurationSeconds(task({ startedAt: NOW, finishedAt: NOW + 300 })), 0.4);
    assert.equal(taskDurationSeconds(task({ startedAt: NOW, finishedAt: NOW + 1_000 })), 1);
    assert.equal(taskDurationSeconds(task({ state: 'running', finishedAt: undefined })), null);
  });
});

describe('组合查询', () => {
  const tasks = [
    task({ id: 'a', state: 'succeeded', scope: 'blog-es' }),
    task({ id: 'b', state: 'failed', scope: 'docs-site' }),
    task({ id: 'c', state: 'queued', scope: 'blog-es', startedAt: undefined }),
  ];

  it('筛选 + 搜索 + 排序 串起来', () => {
    const result = queryTasks({
      tasks,
      filter: 'all',
      query: 'blog-es',
      sort: DEFAULT_TASK_SORT,
      describe: () => text(),
    });
    assert.deepEqual(result.map((t) => t.id), ['a', 'c']);
  });

  it('筛选后搜索仍受筛选约束', () => {
    const result = queryTasks({
      tasks,
      filter: 'failed',
      query: 'blog-es',
      sort: DEFAULT_TASK_SORT,
      describe: () => text(),
    });
    assert.deepEqual(result.map((t) => t.id), []);
  });

  it('不修改入参数组', () => {
    const source = [...tasks];
    queryTasks({ tasks: source, filter: 'all', query: '', sort: DEFAULT_TASK_SORT, describe: () => text() });
    assert.deepEqual(source.map((t) => t.id), ['a', 'b', 'c']);
  });
});

/**
 * 分页栏可见性（2026-10-30 二次反转定稿）：
 * 空态整条收起，单页仍显示（保留「每页」选择器）。
 * 回归点：`b89dcaa` 曾要求「单页 / 空态都显示」，导致 0 条时页脚画出
 * 「第 1/1 页 · 共 0 个任务」——与空态卡片「暂无任务」自相矛盾。
 */
describe('知识库面板搜索与空态判据（filterTaskScopeRows）', () => {
  const rows = [
    { key: '', label: '全部知识库', count: 118 },
    { key: 'big-7', label: 'big-7', count: 31 },
    { key: 'big-6', label: 'big-6', count: 18 },
    { key: 'default', label: 'default', count: 16 },
  ];

  it('无搜索词：全部返回，不显示空态', () => {
    const r = filterTaskScopeRows(rows, '   ');
    assert.equal(r.rows.length, 4);
    assert.equal(r.empty, false);
  });

  it('回退行永不消失（它是清空筛选的唯一入口）', () => {
    const r = filterTaskScopeRows(rows, 'big');
    assert.equal(r.rows[0].key, '', '「全部知识库」必须在首位');
    assert.deepEqual(r.rows.map((x) => x.key), ['', 'big-7', 'big-6']);
  });

  it('大小写不敏感 + 包含匹配', () => {
    assert.deepEqual(filterTaskScopeRows(rows, 'DEFA').rows.map((x) => x.key), ['', 'default']);
  });

  // 回归点（2026-12-03 两次实现都错过）：
  it('真正无命中才报空态', () => {
    const r = filterTaskScopeRows(rows, 'zzz-not-exist');
    assert.equal(r.empty, true);
    assert.deepEqual(r.rows.map((x) => x.key), [''], '只剩回退行');
  });

  it('搜「全部」命中了回退行 → 不能报空态', () => {
    const r = filterTaskScopeRows(rows, '全部');
    assert.equal(r.empty, false, '用户搜的词就在眼前，报「没有匹配」是自相矛盾');
    assert.deepEqual(r.rows.map((x) => x.key), ['']);
  });

  it('回退行恒在，但不能当成「任意词都有匹配」', () => {
    // 曾经把「回退行恒在」误读成「有命中」，导致搜什么词都不报空态
    assert.equal(filterTaskScopeRows(rows, 'q').empty, true);
  });
});

describe('shouldShowTaskPager', () => {
  it('0 条 → 不渲染（本次修复的核心口径）', () => {
    assert.equal(shouldShowTaskPager({ loading: false, hasError: false, visibleCount: 0 }), false);
  });

  it('有数据但只有 1 页 → 仍渲染（每页选择器要在）', () => {
    assert.equal(shouldShowTaskPager({ loading: false, hasError: false, visibleCount: 3 }), true);
    assert.equal(shouldShowTaskPager({ loading: false, hasError: false, visibleCount: 1 }), true);
  });

  it('加载中 / 失败 → 不渲染（各自有专门提示）', () => {
    assert.equal(shouldShowTaskPager({ loading: true, hasError: false, visibleCount: 0 }), false);
    assert.equal(shouldShowTaskPager({ loading: true, hasError: false, visibleCount: 10 }), false);
    assert.equal(shouldShowTaskPager({ loading: false, hasError: true, visibleCount: 10 }), false);
  });

  it('判据吃「当前筛选条数」而非后端 total：筛到 0 条必须收起', () => {
    // 后端有 42 个任务，但当前筛选下 0 条 —— 表体是空态卡片，页脚不能写「共 0 个任务」
    const visibleTasks = queryTasks({
      tasks: [task({ id: 'n1' }), task({ id: 'n2' })],
      filter: 'failed',
      query: '',
      sort: DEFAULT_TASK_SORT,
      describe: () => text(),
    });
    assert.equal(visibleTasks.length, 0);
    assert.equal(
      shouldShowTaskPager({ loading: false, hasError: false, visibleCount: visibleTasks.length }),
      false,
    );
  });
});


describe('工具条计数（taskToolbarCount，2026-12-28）', () => {
  it('未收窄时取服务端 total：卡片 2000 与工具条 200 不再错位', () => {
    const c = taskToolbarCount({ filter: 'all', scopeFilter: '', search: '', visibleCount: 200, loadedCount: 200, total: 2000 });
    assert.equal(c.count, 2000, '全部任务未筛选时必须显示真实 total');
    assert.equal(c.truncated, true);
    assert.equal(c.loadedCount, 200);
  });

  it('未截断时数字与窗口一致', () => {
    const c = taskToolbarCount({ filter: 'all', scopeFilter: '', search: '', visibleCount: 16, loadedCount: 16, total: 16 });
    assert.equal(c.count, 16);
    assert.equal(c.truncated, false);
  });

  it('有筛选 / 搜索 / 知识库时回落为当前窗口的匹配数', () => {
    assert.equal(
      taskToolbarCount({ filter: 'failed', scopeFilter: '', search: '', visibleCount: 5, loadedCount: 200, total: 2000 }).count,
      5,
    );
    assert.equal(
      taskToolbarCount({ filter: 'all', scopeFilter: 'blog-es', search: '', visibleCount: 3, loadedCount: 200, total: 2000 }).count,
      3,
    );
    assert.equal(
      taskToolbarCount({ filter: 'all', scopeFilter: '', search: ' 失败 ', visibleCount: 2, loadedCount: 200, total: 2000 }).count,
      2,
    );
  });
});
