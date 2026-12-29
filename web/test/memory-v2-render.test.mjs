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
