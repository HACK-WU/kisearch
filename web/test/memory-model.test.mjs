/**
 * memory-model.test.mjs —— 记忆页纯逻辑层单测（REQ-20261224-004）
 *
 * 锁住：字段限额与错误文案、关键词归一、正文模板与同名 JSON、新增/变更互斥窗口口径、
 * 统计卡与锚点计数、列表筛选、变动记录分组。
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
const mod = await vite.ssrLoadModule('/src/lib/memoryModel.ts');
after(async () => vite.close());

const {
  MEMORY_LIMITS,
  buildMemoryMarkdown,
  buildMemoryJson,
  validateMemoryDraft,
  normalizeKeyword,
  memoryChangeKind,
  matchesMemoryWindow,
  computeMemoryStats,
  computeAnchorCounts,
  filterMemoryList,
  filterWikiCandidates,
  groupActivitiesByDay,
  safeMemoryStem,
  isDraftChanged,
  describeDraftDiff,
  hasAssociation,
} = mod;

// 本地中午固定时间戳：避免 UTC 晚上在 UTC+3 以后时区跨本地日导致按日分组断言漂移
const NOW = new Date(2026, 0, 15, 12, 0, 0).getTime();
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

function rec(over = {}) {
  return {
    id: over.id ?? 'm_test1',
    title: '标题',
    anchor: '处理套餐',
    content: '正文内容',
    keywords: ['套餐'],
    associations: [],
    createdAt: NOW - HOUR,
    updatedAt: NOW - HOUR,
    scope: 'kisearch',
    source: 'Web 记忆页',
    history: [],
    unresolved: 0,
    associationTotal: 0,
    ...over,
  };
}

describe('validateMemoryDraft', () => {
  it('必填与限额：空标题 / 超长正文 / 非法锚点 / 关键词超量全部拒绝', () => {
    const base = { title: '', anchor: '', content: '', keywords: [], associations: [] };
    const errs = validateMemoryDraft(base, { submitTried: true });
    assert.ok(errs.title && errs.anchor && errs.content);
    assert.equal(errs.keywords, undefined);

    const over = validateMemoryDraft({
      title: 'x'.repeat(MEMORY_LIMITS.title + 1),
      anchor: '含】锚点',
      content: 'y'.repeat(MEMORY_LIMITS.content + 5),
      keywords: Array.from({ length: MEMORY_LIMITS.kwCount + 1 }, (_, i) => `k${i}`),
      associations: [],
    }, { submitTried: true });
    assert.match(over.title, /不能超过 100 字/);
    assert.match(over.anchor, /不能包含「】」/);
    assert.match(over.content, /超出 5 字/);
    assert.match(over.keywords, /最多 10 个/);
  });

  it('未提交且未 touch 的字段不报错（但提交时全量校）', () => {
    const empty = { title: '', anchor: '', content: '', keywords: [], associations: [] };
    assert.deepEqual(validateMemoryDraft(empty, {}), {});
    assert.ok(validateMemoryDraft(empty, { submitTried: true }).title);
    assert.equal(validateMemoryDraft(empty, { touched: { title: true } }).anchor, undefined);
  });
});

describe('normalizeKeyword', () => {
  it('去空白 / 忽略大小写判重 / 超长与超量提示', () => {
    assert.deepEqual(normalizeKeyword('  回执  ', ['回执']), { ok: false, error: '关键词「回执」已存在（忽略大小写去重）' });
    assert.deepEqual(normalizeKeyword('Token', ['token']), { ok: false, error: '关键词「Token」已存在（忽略大小写去重）' });
    assert.equal(normalizeKeyword('x'.repeat(31), []).ok, false);
    assert.equal(normalizeKeyword('ok', Array.from({ length: 10 }, (_, i) => `k${i}`)).ok, false);
    assert.deepEqual(normalizeKeyword(' 新词 ', []), { ok: true, keyword: '新词' });
  });
});

describe('序列化', () => {
  it('正文模板：锚点前缀 + 关键词行，word count 只算用户正文', () => {
    const md = buildMemoryMarkdown({ title: 'T', anchor: '处理套餐', content: '正文', keywords: ['a', 'b'] });
    assert.equal(md, '# T\n\n【处理套餐】正文\n\n关键词：a、b\n');
  });
  it('同名 JSON 含稳定 id、单锚点、关联坐标', () => {
    const j = JSON.parse(buildMemoryJson({ id: 'm_1', title: 'T', anchor: 'A', keywords: ['k'], associations: [{ type: 'wiki', target: { group: '支付', relation: '退款' } }] }));
    assert.equal(j.id, 'm_1');
    assert.equal(j.anchor, 'A');
    assert.deepEqual(j.associations, [{ type: 'wiki', target: { group: '支付', relation: '退款' } }]);
  });
  it('safeMemoryStem 仅保留末尾短 id，非法字符被替换', () => {
    const stem = safeMemoryStem({ id: 'm_01JFQ8A1K9', title: 'a/b:c' });
    assert.ok(!stem.includes('/') && !stem.includes(':'));
    assert.equal(stem, 'a_b_c--a1k9');
  });
});

describe('新增/变更互斥口径（复用浏览页 60s 规则）', () => {
  it('创建后 60 秒内未改 → 新增；之后修改 → 变更', () => {
    const n = rec({ createdAt: NOW - 2 * HOUR, updatedAt: NOW - 2 * HOUR });
    const u = rec({ createdAt: NOW - 5 * DAY, updatedAt: NOW - HOUR });
    assert.equal(memoryChangeKind(n), 'new');
    assert.equal(memoryChangeKind(u), 'updated');
    assert.equal(matchesMemoryWindow(n, 'new', '7d', NOW), true);
    assert.equal(matchesMemoryWindow(n, 'updated', '7d', NOW), false);
    assert.equal(matchesMemoryWindow(u, 'updated', '24h', NOW), true);
    assert.equal(matchesMemoryWindow(u, 'new', 'all', NOW), false);
  });
  it('统计卡口径：窗口内计数 + 未解析', () => {
    const list = [
      rec({ id: 'a', createdAt: NOW - HOUR, updatedAt: NOW - HOUR, unresolved: 0 }),
      rec({ id: 'b', createdAt: NOW - 3 * DAY, updatedAt: NOW - HOUR, unresolved: 2, associationTotal: 2 }),
      rec({ id: 'c', createdAt: NOW - 40 * DAY, updatedAt: NOW - 40 * DAY }),
    ];
    const s = computeMemoryStats(list, '7d', NOW);
    assert.equal(s.total, 3);
    assert.equal(s.newCount, 1);
    assert.equal(s.updCount, 1);
    assert.equal(s.unresolvedTargets, 2);
    assert.equal(s.unresolvedMems, 1);
    assert.equal(computeMemoryStats(list, 'all', NOW).newCount, 2);
  });
  it('锚点计数按数量降序', () => {
    const a = computeAnchorCounts([rec({ anchor: 'B' }), rec({ anchor: 'A' }), rec({ anchor: 'B' })]);
    assert.deepEqual(a.map((x) => x.name), ['B', 'A']);
    assert.equal(a[0].count, 2);
  });
});

describe('筛选', () => {
  it('tab / 锚点 / 搜索 / 未解析筛选 + 最近变动倒序', () => {
    const list = [
      rec({ id: '1', title: '套餐续费', anchor: '处理套餐', content: '宽限期', updatedAt: NOW - 3 * HOUR }),
      rec({ id: '2', title: '部署先停', anchor: '部署运维', content: '滚动发版', updatedAt: NOW - HOUR, unresolved: 1 }),
    ];
    assert.deepEqual(filterMemoryList(list, { tab: 'all', anchor: '', query: '', unresolvedOnly: false, windowKey: '7d', now: NOW }).map((m) => m.id), ['2', '1']);
    assert.deepEqual(filterMemoryList(list, { tab: 'all', anchor: '部署运维', query: '', unresolvedOnly: false, windowKey: '7d', now: NOW }).map((m) => m.id), ['2']);
    assert.deepEqual(filterMemoryList(list, { tab: 'all', anchor: '', query: '宽限期', unresolvedOnly: false, windowKey: '7d', now: NOW }).map((m) => m.id), ['1']);
    assert.deepEqual(filterMemoryList(list, { tab: 'all', anchor: '', query: '', unresolvedOnly: true, windowKey: '7d', now: NOW }).map((m) => m.id), ['2']);
  });
  it('关联候选：已选标记 added', () => {
    const sel = [{ type: 'wiki', target: { group: '支付', relation: '退款' } }];
    const opts = filterWikiCandidates([{ group: '支付', relation: '退款' }, { group: '套餐', relation: '试用规则' }], '', sel);
    assert.equal(opts[0].added, true);
    assert.equal(opts[1].added, false);
    assert.equal(hasAssociation(sel, { type: 'wiki', target: { group: '支付', relation: '退款' } }), true);
  });
});

describe('变动记录', () => {
  it('按日分组并保序', () => {
    const g = groupActivitiesByDay([
      { id: '1', memoryId: 'm', title: 'T', anchor: 'A', kind: 'new', text: 'x', time: NOW, actor: 'a', via: 'v', scope: 's' },
      { id: '2', memoryId: 'm', title: 'T', anchor: 'A', kind: 'updated', text: 'y', time: NOW - DAY, actor: 'a', via: 'v', scope: 's' },
      { id: '3', memoryId: 'm', title: 'T', anchor: 'A', kind: 'updated', text: 'z', time: NOW - HOUR, actor: 'a', via: 'v', scope: 's' },
    ], NOW);
    assert.equal(g.length, 2);
    assert.equal(g[0].items.length, 2);
  });
  it('变更字段摘要', () => {
    const old = rec();
    assert.equal(isDraftChanged(old, { title: '标题', anchor: '处理套餐', content: '正文内容', keywords: ['套餐'], associations: [] }), false);
    assert.equal(describeDraftDiff(old, { title: '新标题', anchor: '处理套餐', content: '正文内容', keywords: ['套餐'], associations: [] }), '标题');
    assert.equal(isDraftChanged(old, { title: '新标题', anchor: '处理套餐', content: '正文内容', keywords: ['套餐'], associations: [] }), true);
  });
});
