/**
 * 记忆管理页（governance/memories）渲染契约
 *
 * 页面本身不再带任何假数据（`memoryV2Model.ts` 只有类型与纯函数），本文件用**自己构造的测试夹具**
 * 经 `initialData` 注入，锁住纯逻辑测不到的四件事：
 *  1. 页签顺序与统计 tile 口径（记忆列表 / 会话记录 / 上下文预览 / 本地工作空间）；
 *  2. 只读 / 无写权限时**所有**写操作按钮都是真 `disabled`（不是 CSS pointer-events）；
 *  3. 三态：加载骨架 / 加载失败（role="alert" + 重试）/ 表单校验错误（role="alert"）；
 *  4. 四处空态：没有符合条件的记忆 / 暂无会话记录 / 暂无关联片段 / 暂无关联。
 *
 * ★ 只验证 DOM 结构与文案，不验证像素；视觉走查见 /tmp/ki-v2-shots。
 * 运行：cd web && node --test test/memory-v2-render.test.mjs
 */
import assert from 'node:assert/strict';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

const webRoot = fileURLToPath(new URL('..', import.meta.url));
const vite = await createServer({
  configFile: path.join(webRoot, 'vite.config.ts'),
  root: webRoot,
  server: { middlewareMode: true },
  appType: 'custom',
  logLevel: 'silent',
});
const { MemoryPageV2 } = await vite.ssrLoadModule('/src/pages/MemoryPageV2.tsx');
const model = await vite.ssrLoadModule('/src/pages/memoryV2Model.ts');
after(async () => { await vite.close(); });

const NOW = Date.UTC(2026, 11, 29, 8, 42, 0);
const HOUR = 3_600_000;
const DAY = 86_400_000;

/** 夹具：手动记忆（MemoryListView 形状） */
const manual = (id, over = {}) => ({
  id,
  title: id,
  anchor: '锚点',
  content: '正文',
  keywords: ['关键词'],
  associations: [],
  unresolved: 0,
  associationTotal: 0,
  createdAt: NOW - 2 * DAY,
  updatedAt: NOW - HOUR,
  scope: 'kisearch-memory',
  source: 'Web 记忆页',
  history: [],
  heat: 'emerging',
  ...over,
});

/** 夹具：自动记忆（Mem2AutoMemory 形状） */
const auto = (id, over = {}) => ({
  id,
  owner: '',
  thread: 'th_1',
  turns: [1, 2],
  title: id,
  anchor: '锚点',
  body: '自动正文',
  condition: '条件',
  version: 1,
  created: NOW - 2 * HOUR,
  expiresAt: NOW + DAY,
  state: 'active',
  expired: false,
  keywords: [],
  heat: 'unused',
  wiki: [],
  ...over,
});

/** 夹具：会话（Mem2Session 形状） */
const session = (over = {}) => ({
  threadId: 'th_1',
  name: '测试会话',
  host: 'desktop',
  updatedAt: NOW - 60_000,
  paused: false,
  ended: false,
  removed: false,
  links: [{ event: 'evt_1', role: 'task', via: 'model', seq: 1 }],
  scene: {
    goal: '测试目标',
    stage: '实现',
    anchors: ['锚点'],
    evidence: '人工更正',
    eventIds: [],
    review: false,
    change: 'changed',
  },
  history: [],
  prompt: '测试提示',
  eventId: 'evt_1',
  autoLinked: true,
  workspace: '~/projects/test',
  ...over,
});

const event = (over = {}) => ({ id: 'evt_1', shortId: 23, title: '测试事件', ...over });

/** 默认夹具：2 条手动 + 1 条自动 + 1 个会话 + 1 个事件 */
function baseData() {
  const rows = model.buildMem2Rows(
    [
      manual('m_1'),
      manual('m_2', {
        heat: 'hot',
        title: '带关联的记忆',
        associations: [{ type: 'wiki', target: { group: 'g', relation: 'r' }, resolved: true }],
        associationTotal: 1,
      }),
    ],
    [auto('am_1', { title: '自动整理的提议' })],
    NOW,
  );
  return { now: NOW, rows, sessions: [session()], events: [event()], sideFragments: [] };
}

function render(props = {}) {
  return renderToStaticMarkup(React.createElement(MemoryPageV2, { initialData: baseData(), ...props }));
}

/** 按文案（或 aria-label）找按钮的开标签属性；disabled 只可能出现在开标签上 */
function buttonAttrs(html, label) {
  const re = /<button([^>]*)>([\s\S]*?)<\/button>/g;
  let m;
  while ((m = re.exec(html)) !== null) {
    const text = m[2].replace(/<[^>]*>/g, '').trim();
    if (text === label || m[1].includes(`aria-label="${label}"`)) return m[1];
  }
  return null;
}

function assertDisabled(html, label) {
  const attrs = buttonAttrs(html, label);
  assert.ok(attrs !== null, `未找到按钮：${label}`);
  assert.match(attrs, /disabled/, `只读时「${label}」必须 disabled`);
}

describe('MemoryPageV2 渲染', () => {
  it('页头 + 4 个页签顺序 + 4 个统计 tile + 7 列表头', () => {
    const html = render();
    assert.match(html, /记忆管理/);
    const order = ['记忆列表', '会话记录', '上下文预览', '本地工作空间'];
    let prev = -1;
    for (const label of order) {
      const at = html.indexOf(label);
      assert.ok(at > prev, `页签顺序不对：${label}`);
      prev = at;
    }
    for (const label of ['记忆总数', '待确认', '即将到期', '关联待处理']) {
      assert.match(html, new RegExp(label));
    }
    for (const th of ['记忆标题 / 摘要', '记忆锚点', '来源', '状态与有效期', '关联 Wiki', '最近变动', '操作']) {
      assert.match(html, new RegExp(th.replace(/[/.]/g, '\\$&')));
    }
    // 夹具 3 条（2 手动 + 1 自动），来源分段计数与统计 tile 同源
    assert.match(html, /共 3 条/);
    assert.match(html, /全部<span class="mem2-seg__count">3<\/span>/);
    assert.match(html, /手动创建<span class="mem2-seg__count">2<\/span>/);
    assert.match(html, /自动整理<span class="mem2-seg__count">1<\/span>/);
  });

  it('页面不带任何演示开关（B2 回归守卫）', () => {
    const html = render();
    assert.doesNotMatch(html, /mem2-demo-switch/);
    assert.doesNotMatch(html, /模拟只读视图/);
  });

  it('只读：页头写按钮 + 详情底栏写按钮真 disabled + 只读徽标', () => {
    const html = render({ initialReadOnly: true, initialDetailId: 'am_1' });
    assert.match(html, /只读/);
    assert.doesNotMatch(html, /mem2-demo-switch/);
    for (const label of ['导入记忆', '导出记忆', '新建记忆', '编辑', '删除', '停用', '延长 7 天', '转为永久']) {
      assertDisabled(html, label);
    }
  });

  it('只读：会话写操作（暂停记录 / 更正 / 会话管理）也 disabled', () => {
    const html = render({ initialReadOnly: true, initialTab: 'sessions' });
    for (const label of ['暂停记录', '更正', '会话管理']) {
      assertDisabled(html, label);
    }
  });

  it('加载骨架：出 mem2-skeleton-row，不出表格', () => {
    const html = render({ initialStatus: 'loading' });
    assert.match(html, /mem2-skeleton-row/);
    assert.doesNotMatch(html, /<table class="mem2-tbl"/);
  });

  it('加载失败：role="alert" + 「重试加载」按钮（同屏只有一块）', () => {
    const html = render({ initialStatus: 'error' });
    assert.match(html, /role="alert"/);
    assert.match(html, /记忆列表加载失败/);
    assert.equal((html.match(/重试加载/g) ?? []).length, 1, '加载失败只应出现一块');
  });

  it('空态 1：没有符合条件的记忆', () => {
    const html = render({ initialTerm: 'zzz-不存在的检索词' });
    assert.match(html, /没有符合条件的记忆/);
  });

  it('空态 2：暂无会话记录（会话已被移除）', () => {
    const html = render({
      initialData: { ...baseData(), sessions: [session({ removed: true })] },
      initialTab: 'sessions',
    });
    assert.match(html, /暂无会话记录/);
  });

  it('空态 3：暂无关联片段（事件没有任何会话绑定）', () => {
    const html = render({
      initialData: { ...baseData(), sessions: [session({ links: [], eventId: null })] },
      initialTab: 'sessions',
      initialSubTab: 'events',
      initialEventId: 'evt_1',
    });
    assert.match(html, /暂无关联片段/);
  });

  it('空态 4：暂无关联（记忆没有任何 Wiki 关联）', () => {
    const html = render({ initialDetailId: 'm_1', initialWikiOpen: true });
    assert.match(html, /暂无关联/);
  });

  it('手动记忆详情：hero + 正文 + 属性 + 落盘 Markdown / JSON + 冷热徽标', () => {
    const html = render({ initialDetailId: 'm_2' });
    assert.match(html, /记忆详情/);
    assert.match(html, /记忆正文/);
    assert.match(html, /查看 Markdown \/ JSON/);
    assert.match(html, /落盘 Markdown（与记忆包一致）/);
    assert.match(html, /同名 \.json/);
    assert.match(html, /记忆锚点/);
    assert.match(html, /关键词/);
    // 冷热徽标复用既有类，不自造颜色
    assert.match(html, /ki-doc-heat-badge ki-heat-hot/);
  });

  it('自动记忆详情：自动整理依据 + 不伪造记忆包 .json', () => {
    const html = render({ initialDetailId: 'am_1' });
    assert.match(html, /自动整理依据/);
    assert.match(html, /自动记忆由会话记忆存储，不落记忆包 \.json/);
  });

  it('表单校验错误：更正场景 / 编辑记忆都用 role="alert"', () => {
    const correct = render({
      initialDialog: { kind: 'correct', sessionId: 'th_1' },
      initialSceneError: '请填写工作场景',
    });
    assert.match(correct, /role="alert"/);
    assert.match(correct, /请填写工作场景/);
    assert.match(correct, /aria-invalid="true"/);

    const edit = render({ initialDialog: { kind: 'edit', memoryId: null }, initialDraftTried: true });
    assert.match(edit, /role="alert"/);
    assert.match(edit, /标题不能为空/);
  });

  it('无数据时：空列表 + 暂无会话记录（页面不自带假数据）', () => {
    const html = render({ initialData: { now: NOW } });
    assert.match(html, /没有符合条件的记忆/);
    const sessions = render({ initialData: { now: NOW }, initialTab: 'sessions' });
    assert.match(sessions, /暂无会话记录/);
  });
});

describe('顶部提示：只在未开启会话记忆时出现', () => {
  it('已开启：不再有任何会话记忆提示条', () => {
    const html = render({ initialData: { ...baseData(), sessionConsent: 'on' } });
    assert.doesNotMatch(html, /尚未开启会话记忆/);
    assert.doesNotMatch(html, /会话与自动记忆来自会话记忆/);
    assert.doesNotMatch(html, /需开启会话记忆/);
  });

  it('未开启：提示一次并给去开启的入口', () => {
    const html = render({ initialData: { ...baseData(), sessionConsent: 'off' } });
    assert.match(html, /尚未开启会话记忆/);
    assert.match(html, /href="\/settings\/ai\?cap=sessionMemory"/);
  });

  it('未知（未配置目录 / 视图）：不显示提示，也不冒充「未开启」', () => {
    const html = render({ initialData: { ...baseData(), sessionConsent: 'unknown' } });
    assert.doesNotMatch(html, /尚未开启会话记忆/);
    assert.doesNotMatch(html, /需开启会话记忆/);
  });
});

describe('会话时间线 · 日期、回执、失败与快照', () => {
  const trace = (kind, fields = {}) => ({ kind, time: NOW, seq: 9, ...fields });
  const nodes = (history) => model.buildMem2Timeline(session({ history }), baseData().rows);
  it('同轮五条全重复，没有空返回节点', () => {
    const keys = ['1', '2', '3', '4', '5'];
    const list = nodes([
      trace('candidates', { keys }),
      ...keys.map((k) => trace('skipped', { keys: [k], reason: 'duplicate' })),
      trace('offered', { time: NOW + 1, keys: [], items: [] }),
      trace('offered', { seq: 10, keys: [] }),
    ]);
    assert.deepEqual(
      list.map((n) => [n.kind, n.hits, n.returned, n.skipped]),
      [['search', 5, 0, 5]],
    );
  });
  it('相同轮次与毫秒内的独立请求不串，回执按请求和片段匹配，保留历史快照', () => {
    const list = nodes([
      trace('candidates', { request: 'a', keys: ['m_1'] }),
      trace('offered', {
        request: 'a',
        keys: ['m_1'],
        items: [{ key: 'm_1', text: '旧快照' }],
        refs: [{ key: 'm_1', title: '旧标题' }],
      }),
      trace('offered', { request: 'b', keys: ['m_1'] }),
      trace('receipt', { request: 'a', keys: ['m_1'] }),
    ]);
    assert.equal(list.length, 2);
    assert.deepEqual(list[0].items[0], { key: 'm_1', text: '旧快照', title: '旧标题', confirmed: true });
    assert.equal(list[1].items[0].confirmed, false);
    assert.match(list[1].items[0].text, /未保留/);
  });
  it('自然日边界按本地时间，包含结束日', () => {
    const now = new Date(2026, 0, 1, 0, 0).getTime();
    const items = [{ time: now }, { time: now - 1 }, { time: now - 3 * DAY }];
    assert.deepEqual(model.timelineInRange(items, 'today', now, '', ''), items.slice(0, 1));
    assert.deepEqual(model.timelineInRange(items, 'yesterday', now, '', ''), items.slice(1, 2));
    assert.deepEqual(model.timelineInRange(items, '3', now, '', ''), items.slice(0, 2));
    assert.deepEqual(
      model.timelineInRange(items, 'custom', now, '2025-12-31', '2026-01-01'),
      items.slice(0, 2),
    );
    assert.equal(model.timelineInRange(items, 'all', now, '', '').length, 3);
  });
  it('默认今天，区分失败阶段，不把失败显示为未命中或没有产出', () => {
    const history = [
      trace('failed', {
        reason: 'organize',
        retry: { status: 'pending', turns: [2, 3], nextAt: NOW + 60000, failures: 2 },
      }),
      trace('failed', { reason: 'lookup' }),
      trace('failed', { reason: 'select' }),
      trace('failed', { reason: 'scene', time: NOW - DAY }),
    ];
    const html = render({
      initialTab: 'sessions',
      initialData: { ...baseData(), sessions: [session({ history })] },
    });
    for (const term of ['自动整理失败', '检索失败', '记忆筛选失败', '等待重试', '仅看失败', '失败 3 条'])
      assert.ok(html.includes(term), term);
    assert.doesNotMatch(html, /场景判断失败|本轮没有命中|本次整理没有产出/);
  });
});

describe('会话追溯', () => {
  it('按轮次聚合，同批次连续失败折叠，时间视图仍逐条显示', () => {
    const retry = { turns: [1, 2], failures: 1, nextAt: NOW + 60000 };
    const history = [
      { seq: 3, time: NOW - 4, kind: 'UserPromptSubmit', summary: '测试与验收 · 10 字' },
      { seq: 3, time: NOW - 3, kind: 'scene', scene: session().scene },
      { seq: 3, time: NOW - 2, kind: 'prepared', reason: 'no-match' },
      ...[1, 0].map((n) => ({ seq: 1, time: NOW - n, kind: 'failed', reason: 'organize', retry })),
    ];
    const entries = model.buildMem2Timeline(session({ history }), []);
    const groups = model.timelineGroups(entries, true);
    assert.equal(groups.length, 2);
    assert.equal(groups[0].entries[0].repeats.length, 1);
    assert.equal(groups[1].entries.length, 2);
    assert.equal(model.timelineGroups(entries, false).length, 4);
    const html = render({
      initialTab: 'sessions',
      initialData: { ...baseData(), sessions: [session({ history })] },
    });
    assert.match(html, /测试与验收 · 10 字/);
    assert.match(html, /连续失败 2 次/);
    assert.match(html, /临时输入调试/);
  });
  it('同毫秒按请求号和版本定位，避免跳到另一版本', () => {
    const history = ['one', 'two'].flatMap((request) => [
      { seq: 1, time: NOW, kind: 'offered', request, versions: [request], keys: ['m'] },
      { seq: 1, time: NOW, kind: 'receipt', request, versions: [request], keys: ['m'] },
    ]);
    history.push({ seq: 2, time: NOW, kind: 'candidates' },
      { seq: 2, time: NOW, kind: 'skipped', reason: 'duplicate', versions: ['one'], keys: ['m'] });
    const nodes = model.buildMem2Timeline(session({ history }), []);
    assert.equal(nodes[0].skips[0].previousRequest, 'one');
    assert.deepEqual(nodes.slice(1).map(n => n.offerRequest), ['one', 'two']);
  });
  it('过期的失败不展示重试，待处理记录可手动重试', () => {
    for (const status of ['historical', 'due', 'manual']) {
      const history = [{ seq: 1, time: NOW, kind: 'failed', reason: 'organize',
        retry: { status, failures: 1, nextAt: NOW, turns: [1] } }];
      const html = render({ initialTab: 'sessions', initialData: { ...baseData(), sessions: [session({ history })] } });
      assert.equal(html.includes('重试此批次'), status !== 'historical');
    }
  });
  it('追溯已确认返回与实际预算，不拿当前内容长度猜测', () => {
    const nodes = model.buildMem2Timeline(
      session({
        history: [
          { seq: 1, time: 1, kind: 'offered', request: 'a', keys: ['a'] },
          { seq: 1, time: 2, kind: 'receipt', request: 'a', keys: ['a'] },
          { seq: 2, time: 3, kind: 'candidates', keys: ['a', 'b'] },
          { seq: 2, time: 3, kind: 'skipped', reason: 'duplicate', keys: ['a'] },
          { seq: 2, time: 3, kind: 'skipped', reason: 'budget', keys: ['b'], bytes: 345, remaining: 12 },
        ],
      }),
      [],
    );
    assert.equal(nodes[0].skips[0].previous, 1);
    assert.match(nodes[0].skips[1].detail, /345 字节.*12 字节/);
  });
});

describe('会话记录列表：最近活跃降序与状态徽标', () => {
  const localNoon = new Date(2026, 11, 29, 12, 0, 0).getTime();

  it('groupMem2Sessions：跨组与组内均按 updatedAt 降序、同刻按 threadId、过滤已删与搜索词、不改原数组', () => {
    const list = [
      session({ threadId: 'th_a', name: 'alpha', updatedAt: localNoon - 5 * HOUR }),
      session({ threadId: 'th_c', name: 'charlie', updatedAt: localNoon - 26 * HOUR }),
      session({ threadId: 'th_e', name: 'echo', updatedAt: localNoon - HOUR }),
      session({ threadId: 'th_b', name: 'bravo', updatedAt: localNoon - HOUR, eventId: 'evt_2' }),
      session({ threadId: 'th_d', name: 'delta', updatedAt: localNoon - 25 * HOUR }),
      session({ threadId: 'th_old', name: 'removed-newest', updatedAt: localNoon, removed: true }),
    ];
    const snapshot = list.map((s) => s.threadId);
    const groups = model.groupMem2Sessions(list, '', localNoon, (id) => `事件-${id}`);
    assert.deepEqual(groups.map((g) => g.label), ['今天', '昨天']);
    assert.deepEqual(groups[0].items.map((s) => s.threadId), ['th_b', 'th_e', 'th_a']);
    assert.deepEqual(groups[1].items.map((s) => s.threadId), ['th_d', 'th_c']);
    assert.deepEqual(list.map((s) => s.threadId), snapshot, '不得原地修改 sessions 顺序');

    const byEventLabel = model.groupMem2Sessions(list, 'evt_2', localNoon, (id) => `标签${id}`);
    assert.equal(byEventLabel.length, 1);
    assert.deepEqual(byEventLabel[0].items.map((s) => s.threadId), ['th_b']);
    const byId = model.groupMem2Sessions(list, 'th_d', localNoon);
    assert.deepEqual(byId.map((g) => g.items.map((s) => s.threadId)), [['th_d']]);
  });

  it('列表项展示进行中/已结束/已暂停徽标，侧栏 DOM 顺序为最近活跃在前，详情徽标口径一致', () => {
    const html = render({
      initialTab: 'sessions',
      initialData: {
        ...baseData(),
        now: localNoon,
        sessions: [
          session({ threadId: 'th_live', name: '会话甲-活跃', updatedAt: localNoon - 2 * HOUR, paused: false, ended: false }),
          session({ threadId: 'th_end', name: '会话乙-结束', updatedAt: localNoon - HOUR, paused: false, ended: true }),
          session({ threadId: 'th_pause', name: '会话丙-暂停', updatedAt: localNoon - 3 * HOUR, paused: true, ended: false }),
        ],
      },
    });
    const start = html.indexOf('全部会话');
    const end = html.indexOf('mem2-sessions__main');
    assert.ok(start > 0 && end > start);
    const aside = html.slice(start, end);
    assert.ok(aside.indexOf('会话乙-结束') < aside.indexOf('会话甲-活跃'));
    assert.ok(aside.indexOf('会话甲-活跃') < aside.indexOf('会话丙-暂停'));

    const cards = [...aside.matchAll(/<button[^>]*class="mem2-entry"[^>]*>([\s\S]*?)<\/button>/g)].map((m) => m[1]);
    assert.equal(cards.length, 3);
    assert.match(cards[0], /mem2-tag--muted">已结束<\/span>/);
    assert.doesNotMatch(cards[0], /mem2-live-dot/);
    assert.match(cards[1], /mem2-tag">([^<]*<i[^>]*mem2-live-dot[^>]*><\/i>)?进行中<\/span>/);
    assert.match(cards[1], /mem2-live-dot/);
    assert.match(cards[2], /mem2-tag--warn">已暂停<\/span>/);
    assert.doesNotMatch(cards[2], /mem2-live-dot/);
    assert.match(html.slice(end), /mem2-sessions__title"><h1>会话甲-活跃<\/h1><span class="mem2-tag"><i class="mem2-live-dot"[^>]*><\/i>进行中<\/span>/);
  });
});

describe('会话时间线失败节点', () => {
  it('区分自动整理失败与检索失败，并透出脱敏 detail', () => {
    const session = { history: [
      { kind: 'failed', time: 2000, seq: 4, reason: 'organize', detail: '整体超时(overall) · 120010ms' },
      { kind: 'failed', time: 1000, seq: 1, reason: 'lookup' },
    ] };
    const nodes = model.buildMem2Timeline(session, []);
    assert.equal(nodes[0].title, '自动整理失败');
    assert.equal(nodes[0].kind, 'organize');
    assert.match(nodes[0].text, /整体超时\(overall\)/);
    assert.equal(nodes[1].title, '检索失败');
  });
  it('prepared trace 生成正常记忆筛选节点，支持筛选器命中', () => {
    const nodes = model.buildMem2Timeline({ history: [{ kind: 'prepared', time: 3000, seq: 2, keys: ['k1'], reason: '直接相关' }] }, [{ id: 'k1', title: '流式导出方案' }]);
    assert.equal(nodes.length, 1);
    assert.equal(nodes[0].kind, 'select');
    assert.equal(nodes[0].title, '记忆筛选');
    assert.match(nodes[0].text, /流式导出方案/);
  });
});
