/**
 * event-terminate.test.mjs —— 事件终止与继续（REQ-20261217-004）· **渲染断言 + 源码契约**
 *
 * 锁的是阶段 0 已确认的口径：
 *   ① 流转弹窗右上「终止事件」→ 二次确认弹窗（不触发 AI 沉淀 / 阶段与可见性不变 / 可继续或删除）；
 *   ② 概要卡：已终止态主按钮为「继续事件」（同位置替换「重新打开」）、meta 行「已终止」胶囊；
 *      已终止时「AI 沉淀」与「AI 分析」均禁用；
 *   ③ 列表行阶段徽标旁「已终止」；
 *   ④ SinkCard 收口探测在 terminated 时跳过；EventSinkCard 透传 terminated；
 *   ⑤ 接线：onTerminate 打开确认弹窗、确认后调 terminateEvent；onContinue 调 continueEvent。
 *
 * 运行：cd web && node --test test/event-terminate.test.mjs
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

const webRoot = fileURLToPath(new URL('..', import.meta.url));
const read = (rel) => fs.readFileSync(path.join(webRoot, rel), 'utf-8');

const vite = await createServer({
  configFile: path.join(webRoot, 'vite.config.ts'),
  root: webRoot,
  server: { middlewareMode: true },
  appType: 'custom',
  logLevel: 'silent',
});
const { EventSummaryCard } = await vite.ssrLoadModule('/src/components/governance/event-detail/EventSummaryCard.tsx');
const apiMod = await vite.ssrLoadModule('/src/api/governanceApi.ts');
after(async () => { await vite.close(); });

const page = read('src/pages/EventsPage.tsx');
const summaryCard = read('src/components/governance/event-detail/EventSummaryCard.tsx');
const sinkCard = read('src/components/governance/event-detail/SinkCard.tsx');
const api = read('src/api/governanceApi.ts');
const css = read('src/styles/governance.css');

function props(over = {}) {
  const noop = () => {};
  return {
    event: {
      id: 'evt_1', shortId: 38, title: '事件标题', typeId: 'et_1', stageKey: 'fix',
      description: '事件描述正文', expectedEffect: '预期效果正文',
      closedAt: null, pinnedAt: null, revision: 1, createdAt: 1, updatedAt: 1,
    },
    typeName: '需求',
    stageName: '修复中',
    memberCount: 2,
    refCount: 1,
    closed: false,
    terminated: false,
    pinned: false,
    marked: false,
    canWrite: true,
    busy: false,
    delConfirm: false,
    descEdit: { open: false, draft: '', saving: false },
    expectEdit: { open: false, draft: '', saving: false },
    stageSlot: React.createElement('div', { className: 'stage-slot-probe' }, '阶段进度'),
    showAnalyzeGuide: false,
    onAnalyze: noop,
    onSink: noop,
    onTogglePin: noop,
    onToggleMark: noop,
    onReopen: noop,
    onContinue: noop,
    onDelete: noop,
    onTransition: noop,
    onDescEdit: noop,
    onDescChange: noop,
    onDescSave: noop,
    onDescCancel: noop,
    onExpectEdit: noop,
    onExpectChange: noop,
    onExpectSave: noop,
    onExpectCancel: noop,
    ...over,
  };
}

describe('① 流转弹窗：「终止事件」在右上 + 二次确认', () => {
  it('TransitionModal 头部有 onTerminate 按钮（danger-ghost）', () => {
    const modal = page.slice(page.indexOf('function TransitionModal('), page.indexOf('function TerminateConfirmModal('));
    assert.match(modal, /onTerminate\?: \(\) => void;/);
    assert.match(modal, /gov-modal__head--row/);
    assert.match(modal, /gov-btn--danger-ghost[\s\S]*?终止事件/);
  });

  it('确认弹窗文案：不触发 AI 沉淀 / 可见性不变 / 可继续或删除；按钮「确认终止」', () => {
    const start = page.indexOf('function TerminateConfirmModal(');
    const block = page.slice(start, page.indexOf('function DropdownFilter(', start));
    assert.match(block, /不触发 AI 沉淀/);
    assert.match(block, /关联文档的检索可见性保持当前阶段不变/);
    assert.match(block, /继续事件/);
    assert.match(block, /确认终止/);
  });

  it('接线：TransitionModal onTerminate 打开确认弹窗；确认后调 terminateEvent', () => {
    assert.match(page, /onTerminate=\{\(\) => \{ setTransOpen\(false\); setTerminateConfirmOpen\(true\); \}\}/);
    assert.match(page, /const r = await terminateEvent\(eventScope, active\.id\);/);
    assert.match(page, /terminateConfirmOpen && active \? \(/);
  });
});

describe('② 概要卡三态', () => {
  it('已终止：主按钮「继续事件」+ meta 胶囊「已终止」', () => {
    const html = renderToStaticMarkup(React.createElement(EventSummaryCard, props({
      closed: true, terminated: true,
      event: { ...props().event, closedAt: 1, terminatedAt: 1 },
    })));
    assert.match(html, /继续事件/);
    assert.match(html, /已终止/);
    assert.match(html, /gov-summary__sink--terminated/);
    assert.doesNotMatch(html, />重新打开</);
  });

  it('正常已收口（非终止）：仍是「重新打开」，没有终止胶囊与继续按钮', () => {
    const html = renderToStaticMarkup(React.createElement(EventSummaryCard, props({
      closed: true, terminated: false,
      event: { ...props().event, closedAt: 1, terminatedAt: null },
    })));
    assert.match(html, /重新打开/);
    assert.doesNotMatch(html, />继续事件</);
    assert.doesNotMatch(html, /已终止/);
  });

  it('未收口：主按钮仍是「流转」', () => {
    const html = renderToStaticMarkup(React.createElement(EventSummaryCard, props()));
    assert.match(html, />流转</);
  });

  it('已终止时 AI 沉淀 与 AI 分析 都禁用', () => {
    const html = renderToStaticMarkup(React.createElement(EventSummaryCard, props({
      closed: true, terminated: true,
      event: { ...props().event, closedAt: 1, terminatedAt: 1 },
    })));
    assert.match(html, /AI 沉淀不可用|事件已终止：AI 沉淀不可用/);
    assert.match(html, /事件已终止：AI 分析不可用/);
  });

  it('已终止时删除事件按钮可用（closed 为真）', () => {
    const html = renderToStaticMarkup(React.createElement(EventSummaryCard, props({
      closed: true, terminated: true,
      event: { ...props().event, closedAt: 1, terminatedAt: 1 },
    })));
    const delIdx = html.indexOf('删除事件');
    const btn = html.slice(html.lastIndexOf('<button', delIdx), delIdx);
    assert.ok(!/disabled=""/.test(btn), '已终止时删除按钮不应禁用');
  });
});

describe('③ 列表行 + 页面接线', () => {
  it('列表行阶段徽标旁渲染「已终止」', () => {
    assert.match(page, /const isTerminated = event\.terminatedAt !== null && event\.terminatedAt !== undefined;/);
    assert.match(page, /isTerminated \? \([\s\S]*?已终止[\s\S]*?\) : null/);
  });

  it('概要卡与沉淀卡传入 terminated；onContinue 调 continueEvent', () => {
    assert.match(page, /terminated=\{terminated\}/);
    assert.match(page, /const r = await continueEvent\(eventScope, active\.id\);/);
    assert.match(page, /const terminated = active\?\.terminatedAt !== null && active\?\.terminatedAt !== undefined;/);
  });

  it('API 封装：terminateEvent / continueEvent POST 到对应路由', () => {
    assert.match(api, /export function terminateEvent\(scope: string, event: string\)/);
    assert.match(api, /\/terminate`/);
    assert.match(api, /export function continueEvent\(scope: string, event: string\)/);
    assert.match(api, /\/continue`/);
    assert.equal(typeof apiMod.terminateEvent, 'function');
    assert.equal(typeof apiMod.continueEvent, 'function');
  });
});

describe('④ 沉淀卡终止态', () => {
  it('terminated 时跳过收口探测，且透传给 SinkCardView', () => {
    assert.match(sinkCard, /if \(terminated\) return undefined;/);
    assert.match(sinkCard, /terminated=\{terminated\}/);
    assert.match(sinkCard, /事件已终止，不触发 AI 沉淀/);
  });
});

describe('⑤ 样式钩子', () => {
  it('已终止胶囊样式与弹窗头部行样式存在', () => {
    assert.match(css, /\.gov-summary__sink--terminated \{/);
    assert.match(css, /\.gov-modal__head--row \{/);
  });
});
