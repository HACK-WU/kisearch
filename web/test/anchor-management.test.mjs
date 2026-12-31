/**
 * anchor-management.test.mjs —— 锚点管理页签（事件 #28 · T06）渲染契约与纯模型测试
 *
 * 验证：
 *  1. 三视图（普通锚点 / 事件锚点 / 待归类）+ 计数 + 列表 / 详情内容；
 *  2. 只读身份全部写按钮真 disabled（默认策略 / 注册 / 编辑 / 停用 / 合并 / 确认待确认…）；
 *  3. 弹层：注册 / 编辑（含应用范围与 AI 写入）、默认策略、变更记录（可撤销）、关联记忆（确认 / 驳回）、
 *     合并 / 归类（目标选择 + 冲突提示）、停用确认；
 *  4. 三态：加载 / 加载失败（role="alert" + 重试）/ 空态（没有匹配的记录 + 清空筛选）；
 *  5. 记忆管理页签接入：锚点管理页签顺序与 aria-selected；
 *  6. 纯模型：有效期 / 状态 / 记忆状态文案、筛选、别名解析、表单校验、预演摘要、冲突文案。
 *
 * 运行：cd web && node --test test/anchor-management.test.mjs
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
const { AnchorManagementPanel } = await vite.ssrLoadModule('/src/components/memory/AnchorManagementPanel.tsx');
const { MemoryPageV2 } = await vite.ssrLoadModule('/src/pages/MemoryPageV2.tsx');
const model = await vite.ssrLoadModule('/src/lib/anchorAdminModel.ts');
after(async () => { await vite.close(); });

const NOW = Date.UTC(2026, 11, 30, 12, 0, 0);
const HOUR = 3_600_000;
const DAY = 86_400_000;

const normalAnchor = (over = {}) => ({
  id: 'a_fe', kind: 'normal', name: '前端开发规范', aliases: ['前端规范'], description: '组件复用与样式约定',
  status: 'active', eventId: null, eventShortId: null, eventState: null,
  policy: { kind: 'inherit', days: null, resolvedDays: 7, source: 'scope_default' },
  aiMode: 'approve', permanentGrant: null,
  counts: { active: 3, review: 1, expired: 1, disabled: 0 },
  lastUsedAt: NOW - HOUR, revision: 2, allowedActions: ['edit', 'disable', 'merge'], ...over,
});

const eventAnchor = (over = {}) => normalAnchor({
  id: 'event:evt_23', kind: 'event', name: '会话记忆', aliases: [], description: '',
  eventId: 'evt_23', eventShortId: 23, eventState: 'open',
  policy: { kind: 'follow_event', days: null, resolvedDays: null, source: 'event' },
  allowedActions: ['view'], counts: { active: 2, review: 1, expired: 0, disabled: 0 }, ...over,
});

const mem = (over = {}) => ({
  id: 'm_1', source: 'auto', title: '待确认的导出规则', anchorId: 'event:evt_23', anchorName: '会话记忆',
  eventId: 'evt_23', state: 'review', expiresAt: null, expiresSource: null, version: 2,
  createdAt: NOW - HOUR, updatedAt: NOW - 600_000, missingVerification: '缺少实测结果',
  allowedActions: ['confirm', 'reject', 'edit'], ...over,
});

const defaults = { normal: { kind: 'days', days: 7 }, event: { kind: 'follow_event' }, revision: 0 };

const changes = [{
  changeId: 'c_1', at: NOW - 60_000, actor: 'local-admin', operation: 'policy', targetIds: ['a_fe'],
  before: {}, after: {}, affectedCount: 8, undoable: true, undoReason: null, requestId: 'req-1',
}];

function baseData() {
  return {
    anchors: [normalAnchor(), normalAnchor({ id: 'a_be', name: '后端开发规范', aliases: [], description: '接口与权限', counts: { active: 1, review: 0, expired: 0, disabled: 0 } }), eventAnchor()],
    counts: { normal: 2, event: 1, unclassified: 1 },
    defaults,
    changes,
    unclassified: [mem({ id: 'm_u1', source: 'auto', title: '待归类结论', anchorName: '导出策略', state: 'unclassified', missingVerification: undefined })],
    memories: [mem(), mem({ id: 'm_2', title: '已生效规则', state: 'active', missingVerification: undefined, expiresAt: NOW + 2 * DAY })],
  };
}

function renderPanel(props = {}) {
  return renderToStaticMarkup(React.createElement(AnchorManagementPanel, {
    scope: 'kisearch-memory', readOnly: false, authReady: true, initialData: baseData(), ...props,
  }));
}

function findButton(html, label) {
  const re = /<button([^>]*)>([\s\S]*?)<\/button>/g;
  let m;
  let partial = null;
  while ((m = re.exec(html)) !== null) {
    const text = m[2].replace(/<[^>]*>/g, '').trim();
    if (text === label || m[1].includes(`aria-label="${label}"`)) return m[1];
    if (partial === null && text.includes(label)) partial = m[1];
  }
  return partial;
}

function assertDisabled(html, label) {
  const attrs = findButton(html, label);
  assert.ok(attrs !== null, `应存在按钮：${label}`);
  assert.ok(/\sdisabled(=""|\s|>|$)/.test(attrs), `按钮应禁用：${label}（attrs=${attrs}）`);
}

function assertEnabled(html, label) {
  const attrs = findButton(html, label);
  assert.ok(attrs !== null, `应存在按钮：${label}`);
  assert.equal(/\sdisabled(=""|\s|>|$)/.test(attrs), false, `按钮应可用：${label}（attrs=${attrs}）`);
}

/* ════════════════ 纯模型 ════════════════ */
describe('anchorAdminModel 纯函数', () => {
  it('有效期 / 状态 / 记忆状态文案', () => {
    assert.equal(model.anchorPolicyLabel(normalAnchor()), '继承 · 7 天');
    assert.equal(model.anchorPolicyBadge(normalAnchor()), '7 天');
    assert.equal(model.anchorPolicyLabel(normalAnchor({ policy: { kind: 'permanent', days: null, resolvedDays: null, source: 'anchor' } })), '永久');
    assert.equal(model.anchorPolicyLabel(normalAnchor({ policy: { kind: 'days', days: 30, resolvedDays: 30, source: 'anchor' } })), '30 天');
    assert.equal(model.anchorPolicyLabel(eventAnchor()), '跟随事件');
    assert.equal(model.anchorStatusLabel(normalAnchor()), '已启用');
    assert.equal(model.anchorStatusLabel(normalAnchor({ status: 'disabled' })), '已停用');
    assert.equal(model.anchorStatusLabel(normalAnchor({ status: 'merged' })), '已合并');
    assert.equal(model.anchorStatusLabel(eventAnchor()), '进行中');
    assert.equal(model.anchorStatusLabel(eventAnchor({ status: 'disabled' })), '已归档');
    assert.equal(model.memoryStateLabel('review'), '待确认');
    assert.equal(model.memoryStateLabel('unclassified'), '待归类');
    assert.equal(model.memoryStateLabel('archived'), '已归档');
    assert.equal(model.anchorSubtitle(eventAnchor()), '#23 · 进行中');
    assert.equal(model.anchorSubtitle(eventAnchor({ eventState: 'archived' })), '#23 · 已归档');
  });

  it('列表筛选：q 匹配名称 / 别名 / 描述 / 事件短号；period / state', () => {
    const list = [normalAnchor(), normalAnchor({ id: 'a_be', name: '后端开发规范', aliases: ['服务端'], description: '接口与权限', policy: { kind: 'days', days: 30, resolvedDays: 30, source: 'anchor' } }), eventAnchor()];
    assert.equal(model.filterAnchors(list, { q: '前端规范' }).length, 1);
    assert.equal(model.filterAnchors(list, { q: '接口' }).length, 1);
    assert.equal(model.filterAnchors(list, { q: '#23' }).length, 1);
    assert.equal(model.filterAnchors(list, { period: 'days:7' }).length, 1);
    assert.equal(model.filterAnchors(list, { period: 'days:30' }).length, 1);
    assert.equal(model.filterAnchors(list, { period: 'follow_event' }).length, 1);
    assert.equal(model.filterAnchors(list, { state: 'active' }).length, 3);
    assert.equal(model.filterAnchors(list, { state: 'disabled' }).length, 0);
    assert.ok(model.periodOptions(1).some((o) => o.value === 'follow_event'));
    assert.equal(model.periodOptions(0).some((o) => o.value === 'follow_event'), false);
  });

  it('最近使用筛选：不过滤状态、按 lastUsedAt 倒序（空值最后），不改原数组顺序', () => {
    const oldEv = eventAnchor({ id: 'event:evt_1', name: '旧事件', eventShortId: 1, status: 'disabled', lastUsedAt: NOW - 5 * DAY });
    const newEv = eventAnchor({ id: 'event:evt_2', name: '新事件', eventShortId: 2, status: 'active', lastUsedAt: NOW - HOUR });
    const neverEv = eventAnchor({ id: 'event:evt_3', name: '未使用事件', eventShortId: 3, lastUsedAt: null });
    const input = [oldEv, neverEv, newEv];
    const out = model.filterAnchors(input, { state: 'recent' });
    assert.deepEqual(out.map((a) => a.id), ['event:evt_2', 'event:evt_1', 'event:evt_3']);
    assert.deepEqual(input.map((a) => a.id), ['event:evt_1', 'event:evt_3', 'event:evt_2']);
  });

  it('别名解析 / 表单校验 / 策略输入', () => {
    assert.deepEqual(model.parseAliases('前端规范、 UI 规范，前端规范'), ['前端规范', 'UI 规范']);
    assert.equal(model.validateAnchorForm({ name: '', description: 'x' }), '请填写锚点名称');
    assert.equal(model.validateAnchorForm({ name: 'a', description: '' }), '请填写适用范围（描述）');
    assert.equal(model.validateAnchorForm({ name: 'a', description: 'b' }), null);
    assert.deepEqual(model.buildPolicyInput({ policyKind: 'days', policyDays: 30 }), { kind: 'days', days: 30 });
    assert.deepEqual(model.buildPolicyInput({ policyKind: 'inherit', policyDays: 7 }), { kind: 'inherit' });
  });

  it('预演摘要与冲突文案', () => {
    const s = model.previewSummary({
      ok: true, operation: 'policy', previewId: 'p', expiresAt: '', total: 8, expireNow: 3, remainActive: 4,
      skipped: { locked: 1 }, items: [],
    });
    assert.equal(s.confirmRequired, true);
    assert.ok(s.lines.includes('立即过期 3 条'));
    assert.ok(s.lines.includes('继续有效 4 条'));
    assert.ok(s.lines.some((l) => l.includes('人工锁定')));
    assert.equal(model.conflictsText([{ name: '前端规范', anchorName: '占用者' }]), '别名冲突：「前端规范」已被「占用者」占用');
    assert.equal(model.conflictsText(undefined), '');
    assert.equal(model.changeOperationLabel('merge'), '合并锚点');
    assert.equal(model.changeOperationLabel('classify'), '归类记忆');
  });

  it('关联记忆筛选', () => {
    const items = [mem({ id: '1', state: 'review' }), mem({ id: '2', state: 'active' }), mem({ id: '3', state: 'expired' })];
    assert.equal(model.filterAnchorMemories(items, 'all').length, 3);
    assert.equal(model.filterAnchorMemories(items, 'review').length, 1);
    assert.equal(model.filterAnchorMemories(items, 'active').length, 1);
  });
});

/* ════════════════ 面板渲染 ════════════════ */
describe('锚点管理面板渲染', () => {
  it('三视图 + 计数 + 列表行 + 详情面板', () => {
    const html = renderPanel();
    for (const label of ['普通锚点', '事件锚点', '待归类', '锚点管理', '默认策略', '注册锚点', '变更记录']) {
      assert.ok(html.includes(label), `应包含：${label}`);
    }
    assert.ok(html.includes('前端开发规范'));
    assert.ok(html.includes('组件复用与样式约定'));
    assert.ok(html.includes('继承 · 7 天'), '详情展示继承后的实际期限');
    assert.ok(html.includes('需人工批准'));
    assert.ok(html.includes('关联记忆 · 4'));
    assert.ok(html.includes('编辑策略'));
    assert.ok(html.includes('停用锚点'));
    // 普通锚点默认选中第一条
    assert.ok(html.includes('aria-label="锚点详情"'));
    assert.equal(findButton(html, '管理记忆'), null, '详情面板已移除重复的「管理记忆」按钮');
    assert.ok(html.includes('查看全部 ›'), '保留「查看全部」入口');
  });

  it('事件锚点视图：跟随事件 / 进行中 / 待确认计数 / 可编辑策略但无停用入口', () => {
    const html = renderPanel({ initialSubTab: 1 });
    assert.ok(html.includes('会话记忆'));
    assert.ok(html.includes('跟随事件'));
    assert.ok(html.includes('进行中'));
    assert.ok(html.includes('#23 · 进行中'));
    assert.ok(html.includes('待确认'));
    assert.match(html, /<option value="recent"[^>]*selected[^>]*>最近使用<\/option>/, '事件锚点默认选中「最近使用」');
    assert.equal(findButton(html, '管理记忆'), null);
    assertEnabled(html, '编辑策略');
    assert.equal(findButton(html, '停用锚点'), null, '事件锚点不提供停用');
  });

  it('事件锚点编辑弹层：只改有效期与 AI 模式（含跟随事件），不改名称与启停', () => {
    const html = renderPanel({ initialSubTab: 1, initialSelectedId: 'event:evt_23', initialDialog: { kind: 'edit', anchorId: 'event:evt_23' } });
    assert.ok(html.includes('编辑锚点策略'));
    assert.ok(html.includes('名称与来源事件同步，不能手工修改'));
    assert.ok(html.includes('aria-label="默认有效期"'));
    assert.match(html, /<option value="follow_event"[^>]*>跟随事件<\/option>/);
    assert.ok(html.includes('aria-label="AI 自动写入"'));
    assert.ok(!html.includes('aria-label="锚点名称"'), '事件锚点不渲染名称输入');
    assert.ok(!html.includes('aria-label="适用范围"'), '事件锚点不渲染适用范围输入');
    assert.equal(findButton(html, '停用锚点'), null);
    const closedHtml = renderPanel({
      initialData: {
        anchors: [eventAnchor({ id: 'event:evt_23', status: 'disabled' })], counts: { normal: 0, event: 1, unclassified: 0 },
        defaults, changes: [], unclassified: [],
      },
      initialSubTab: 1,
      initialSelectedId: 'event:evt_23',
    });
    assert.equal(findButton(closedHtml, '编辑策略'), null, '已归档事件锚点不提供编辑入口');
  });

  it('待归类视图：列出待归类记忆 + 归类入口', () => {
    const html = renderPanel({ initialSubTab: 2 });
    assert.ok(html.includes('待归类结论'));
    assert.ok(html.includes('仅在管理页可见'));
    assert.ok(html.includes('选择目标锚点'));
    assert.ok(html.includes('归类'));
  });

  it('只读身份：写按钮全部真 disabled', () => {
    const html = renderPanel({ readOnly: true });
    for (const label of ['默认策略', '注册锚点', '编辑策略', '停用锚点']) {
      assertDisabled(html, label);
    }
    const editHtml = renderPanel({ readOnly: true, initialDialog: { kind: 'edit', anchorId: 'a_fe' } });
    assertDisabled(editHtml, '保存修改');
    const memHtml = renderPanel({ readOnly: true, initialDialog: { kind: 'memories', anchorId: 'event:evt_23', filter: 'all' } });
    assertDisabled(memHtml, '确认');
    assertDisabled(memHtml, '驳回');
    const mergeHtml = renderPanel({ readOnly: true, initialDialog: { kind: 'merge', ids: ['a_fe', 'a_be'] } });
    assertDisabled(mergeHtml, '确认合并');
  });

  it('可写身份：注册 / 编辑 / 默认策略按钮可用', () => {
    const html = renderPanel();
    for (const label of ['默认策略', '注册锚点', '编辑策略', '停用锚点', '变更记录']) {
      assertEnabled(html, label);
    }
  });

  it('加载失败（role="alert" + 重试）与空态（清空筛选）', () => {
    const errHtml = renderPanel({ initialStatus: 'error', initialData: { anchors: [], counts: { normal: 0, event: 0, unclassified: 0 }, defaults, changes: [], unclassified: [] } });
    assert.ok(errHtml.includes('role="alert"'));
    assert.ok(errHtml.includes('重试加载'));
    const emptyHtml = renderPanel({
      initialData: { anchors: [], counts: { normal: 0, event: 0, unclassified: 0 }, defaults, changes: [], unclassified: [] },
    });
    assert.ok(emptyHtml.includes('没有匹配的记录'));
    assert.ok(emptyHtml.includes('清空筛选'));
  });

  it('注册 / 编辑弹层：字段与保存按钮', () => {
    const reg = renderPanel({ initialDialog: { kind: 'edit', anchorId: null } });
    assert.ok(reg.includes('注册普通锚点'));
    for (const label of ['锚点名称', '适用范围', '别名', '默认有效期', 'AI 自动写入']) assert.ok(reg.includes(label));
    assert.ok(reg.includes('注册锚点'));
    const edit = renderPanel({ initialDialog: { kind: 'edit', anchorId: 'a_fe' } });
    assert.ok(edit.includes('编辑锚点策略'));
    assert.ok(edit.includes('仅应用于新增记忆'));
    assert.ok(edit.includes('同时应用于已有记忆'));
    assert.ok(edit.includes('保存修改'));
  });

  it('默认策略 / 变更记录（可撤销）弹层', () => {
    const def = renderPanel({ initialDialog: { kind: 'defaults' } });
    assert.ok(def.includes('知识库默认策略'));
    assert.ok(def.includes('普通锚点默认'));
    assert.ok(def.includes('跟随事件'));
    assert.ok(def.includes('保存修改'));
    const ch = renderPanel({ initialDialog: { kind: 'changes' } });
    assert.ok(ch.includes('变更记录'));
    assert.ok(ch.includes('改期'));
    assert.ok(ch.includes('影响 8 项'));
    assertEnabled(ch, '撤销');
    const roCh = renderPanel({ readOnly: true, initialDialog: { kind: 'changes' } });
    assertDisabled(roCh, '撤销');
  });

  it('关联记忆弹层：状态筛选 + 待确认确认 / 驳回 + 记忆详情', () => {
    const html = renderPanel({ initialDialog: { kind: 'memories', anchorId: 'event:evt_23', filter: 'all' } });
    assert.ok(html.includes('关联记忆'));
    assert.ok(html.includes('anchor-mem-head'));
    assert.ok(html.includes('anchor-modal__foot'));
    assert.ok(html.includes('按锚点直接列出，不需要检索词'));
    assert.ok(html.includes('待确认的导出规则'));
    assert.ok(html.includes('待确认 · 仅限本事件 · 缺少实测结果'));
    assertEnabled(html, '确认');
    assertEnabled(html, '驳回');
    const detail = renderPanel({ initialDialog: { kind: 'memory', memory: mem(), anchorId: 'event:evt_23' } });
    assert.ok(detail.includes('记忆详情'));
    assert.ok(detail.includes('确认并生效'));
    assert.ok(detail.includes('仅内部 AI 整理或检索显式传入匹配的事件 ID 时可语义召回'));
  });

  it('合并 / 归类 / 停用确认弹层', () => {
    const merge = renderPanel({ initialDialog: { kind: 'merge', ids: ['a_fe', 'a_be'] } });
    assert.ok(merge.includes('合并锚点'));
    assert.ok(merge.includes('保留的目标锚点'));
    assert.ok(merge.includes('后端开发规范：1 条'));
    assert.ok(merge.includes('旧名称保留为别名'));
    assertDisabled(merge, '确认合并'); // 预演未完成前不可提交
    const classify = renderPanel({ initialDialog: { kind: 'classify', memoryIds: ['m_u1'] } });
    assert.ok(classify.includes('归类记忆'));
    assert.ok(classify.includes('目标锚点'));
    assert.ok(classify.includes('沿用剩余期限'));
    const toggle = renderPanel({ initialDialog: { kind: 'toggle', anchor: normalAnchor() } });
    assert.ok(toggle.includes('停用锚点'));
    assert.ok(toggle.includes('停止新记忆归类'));
    assertEnabled(toggle, '确定');
  });
});

/* ════════════════ 记忆管理页签接入 ════════════════ */
describe('记忆管理页签接入', () => {
  it('页签顺序含锚点管理，initialTab=anchors 时选中并渲染面板', () => {
    const html = renderToStaticMarkup(React.createElement(MemoryPageV2, {
      initialTab: 'anchors',
      initialData: { now: NOW, rows: [], sessions: [], events: [], sideFragments: [] },
    }));
    const order = ['记忆列表', '会话记录', '锚点管理', '上下文预览', '本地工作空间'];
    let last = -1;
    for (const label of order) {
      const idx = html.indexOf(label);
      assert.ok(idx > last, `页签顺序应包含并依次出现：${label}`);
      last = idx;
    }
    assert.ok(html.includes('role="tabpanel" aria-label="锚点管理"'));
    const selected = html.match(/<button[^>]*role="tab"[^>]*aria-selected="true"[^>]*>([\s\S]*?)<\/button>/);
    assert.ok(selected && selected[1].includes('锚点管理'), '锚点管理页签应为选中态');
  });
});

/* ════════════════ auto-review 回归锁定（#28 前端审查修复） ════════════════ */
import fs from 'node:fs';

describe('审查回归：纯模型与文案口径', () => {
  it('有效筛选包含 active 与 permanent（手动 / 已采纳记忆），与详情计数一致', () => {
    const items = [
      mem({ id: '1', state: 'permanent' }),
      mem({ id: '2', state: 'active' }),
      mem({ id: '3', state: 'expired' }),
      mem({ id: '4', state: 'review' }),
    ];
    assert.deepEqual(model.filterAnchorMemories(items, 'active').map((m) => m.id), ['1', '2']);
    assert.equal(model.filterAnchorMemories(items, 'all').length, 4);
  });

  it('编辑操作文案与剩余时间计算', () => {
    assert.equal(model.changeOperationLabel('edit'), '编辑锚点');
    assert.equal(model.memoryRemainingLabel({ expiresAt: NOW + 3 * DAY, state: 'unclassified' }, NOW), '剩 3 天');
    assert.equal(model.memoryRemainingLabel({ expiresAt: NOW + HOUR, state: 'unclassified' }, NOW), '今天到期');
    assert.equal(model.memoryRemainingLabel({ expiresAt: NOW - HOUR, state: 'unclassified' }, NOW), '已过期');
  });
});

describe('审查回归：窄屏详情弹层与最近使用默认选中', () => {
  it('kind=detail 普通锚点弹层含完整操作（编辑策略 / 查看全部 / 停用锚点），非静态 dl', () => {
    const html = renderPanel({ initialDialog: { kind: 'detail', id: 'a_fe' } });
    assert.ok(html.includes('role="dialog"'));
    assert.ok(html.includes('aria-label="锚点详情"'));
    assertEnabled(html, '编辑策略');
    assert.ok(html.includes('查看全部 ›'));
    assertEnabled(html, '停用锚点');
  });

  it('kind=detail 待归类记忆 id 打开待归类详情（含选择目标锚点），不返回空；不存在 id 也有提示弹层', () => {
    const unHtml = renderPanel({ initialSubTab: 2, initialDialog: { kind: 'detail', id: 'm_u1' } });
    assert.ok(unHtml.includes('role="dialog"'), '待归类行详情必须渲染弹层 DOM');
    assert.ok(unHtml.includes('待归类详情'));
    assertEnabled(unHtml, '选择目标锚点');
    const gone = renderPanel({ initialDialog: { kind: 'detail', id: 'not-exist' } });
    assert.ok(gone.includes('role="dialog"'));
    assert.ok(gone.includes('该记录已不在当前列表中'));
  });

  it('事件页签初始选中项与「最近使用」首项一致', () => {
    const oldEv = eventAnchor({ id: 'event:evt_old', name: '旧事件锚点', eventShortId: 21, lastUsedAt: NOW - 10 * DAY });
    const newEv = eventAnchor({ id: 'event:evt_new', name: '新事件锚点', eventShortId: 22, lastUsedAt: NOW - HOUR });
    const html = renderPanel({
      initialSubTab: 1,
      initialData: { ...baseData(), anchors: [oldEv, newEv] },
    });
    const onRow = html.match(/<div[^>]*class="anchor-row anchor-row--on"[^>]*>([\s\S]*?)<\/div>\s*<span class="anchor-row__policy"/);
    assert.ok(onRow && onRow[1].includes('新事件锚点'), `最近使用首行应高亮，实际：${onRow?.[1] ?? '未匹配'}`);
    assert.ok(html.indexOf('新事件锚点') < html.indexOf('旧事件锚点'), '列表顺序应按最近使用排序');
  });

  it('停用普通锚点不渲染合并勾选框；待归类显示真实剩余时间与记录时间列头', () => {
    const off = normalAnchor({ id: 'a_off', name: '已停用规范', status: 'disabled' });
    const html = renderPanel({ initialData: { ...baseData(), anchors: [normalAnchor(), off] } });
    assert.equal(html.includes('aria-label="选择已停用规范"'), false, '停用锚点不提供合并勾选');
    assert.ok(html.includes('aria-label="选择前端开发规范"'));
    const un = renderPanel({ initialSubTab: 2, initialData: { ...baseData(), unclassified: [mem({ id: 'm_u1', state: 'unclassified', expiresAt: Date.now() + 4 * DAY })] } });
    assert.ok(un.includes('剩 4 天'));
    assert.ok(un.includes('记录时间'));
  });
});

describe('审查回归：管理权限与记忆审核权限拆分', () => {
  it('非管理员有 knowledge.write（editor）：结构写/归类/撤销禁用，但确认/驳回可用', () => {
    const base = { canManageAnchors: false, canReviewMemories: true };
    const html = renderPanel(base);
    for (const label of ['默认策略', '注册锚点', '编辑策略', '停用锚点']) assertDisabled(html, label);
    const ch = renderPanel({ ...base, initialDialog: { kind: 'changes' } });
    assertDisabled(ch, '撤销');
    const un = renderPanel({ ...base, initialSubTab: 2 });
    assertDisabled(un, '归类');
    const memDialog = renderPanel({ ...base, initialDialog: { kind: 'memories', anchorId: 'event:evt_23', filter: 'all' } });
    assertEnabled(memDialog, '确认');
    assertEnabled(memDialog, '驳回');
    const oneMem = renderPanel({ ...base, initialDialog: { kind: 'memory', memory: mem(), anchorId: 'event:evt_23', fromFilter: 'review' } });
    assertEnabled(oneMem, '确认并生效');
  });

  it('只读身份（viewer）：待归类行内归类、确认并生效、停用确认确定全部禁用', () => {
    assertDisabled(renderPanel({ readOnly: true, initialSubTab: 2 }), '归类');
    assertDisabled(renderPanel({ readOnly: true, initialDialog: { kind: 'memory', memory: mem(), anchorId: 'event:evt_23' } }), '确认并生效');
    assertDisabled(renderPanel({ readOnly: true, initialDialog: { kind: 'toggle', anchor: normalAnchor() } }), '确定');
  });

  it('视图库（viewFlag=true）：显示切库提示且不发请求渲染列表', () => {
    const html = renderPanel({ viewFlag: true, canManageAnchors: false, canReviewMemories: false });
    assert.ok(html.includes('当前为知识视图（只读聚合），锚点管理请切换到具体知识库'));
    assert.equal(html.includes('anchor-row--on'), false);
  });
});

describe('审查回归：关键链路源码契约（防回退）', () => {
  const panelSrc = fs.readFileSync(path.join(webRoot, 'src/components/memory/AnchorManagementPanel.tsx'), 'utf8');
  const cssSrc = fs.readFileSync(path.join(webRoot, 'src/styles/anchor-admin.css'), 'utf8');

  it('改期含存量：立即过期确认拦截发生在任何业务写入（apply / PATCH）之前', () => {
    const start = panelSrc.indexOf('// 应用范围含存量');
    assert.ok(start > 0, '应存在改期存量提交段');
    const block = panelSrc.slice(start, start + 2200);
    const checkIdx = block.indexOf('confirmExpireNow !== p.expireNow');
    const applyIdx = block.indexOf('applyAnchorChange(');
    const patchIdx = block.indexOf('editAnchor(');
    assert.ok(checkIdx > 0 && applyIdx > checkIdx, '先核对确认数量再 apply');
    assert.ok(patchIdx === -1 || patchIdx > applyIdx, '非策略字段 PATCH 在策略提交成功之后（或无需补写时不发）');
    assert.ok(block.includes("'ui-apply-' + p.previewId"), '同一预演提交使用固定幂等 requestId');
  });

  it('非策略变更（policy 未变）不附带 policy 字段，避免误清授权', () => {
    assert.ok(panelSrc.includes('...(policyChanged ? { policy } : {})'));
    assert.ok(!panelSrc.includes("...(form.policyKind !== 'permanent' ? { policy } : {})"));
  });

  it('默认策略弹层使用受控 value（不用局部变量 + defaultValue）', () => {
    assert.ok(panelSrc.includes('value={normalValue}'));
    assert.ok(!panelSrc.includes('defaultValue={defaults.normal.kind'));
  });

  it('幂等与暗色主题：撤销固定 requestId、列表/详情不硬编码白底', () => {
    assert.ok(panelSrc.includes("'ui-undo-' + c.changeId"));
    assert.ok(!cssSrc.includes('background: #fff;'), 'CSS 列表/详情背景应使用主题 token');
    assert.ok(!cssSrc.includes('background: #f7faf8;'), 'hover 背景应使用主题 token');
  });
});
