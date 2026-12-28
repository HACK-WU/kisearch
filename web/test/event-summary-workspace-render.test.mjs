/**
 * event-summary-workspace-render.test.mjs —— 概要卡工作区小节 SSR 渲染断言（REQ-20261215-003 · S-07）
 *
 * 运行：cd web && node --test test/event-summary-workspace-render.test.mjs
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
const { EventSummaryCard } = await vite.ssrLoadModule('/src/components/governance/event-detail/EventSummaryCard.tsx');
after(async () => { await vite.close(); });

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
    onTogglePin: noop,
    onToggleMark: noop,
    onReopen: noop,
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

const workspace = {
  path: '/root/.ki-data/default/.events/worktrees/evt_1',
  commitHash: '8f3a2c9e71b4d6c50a1f2e3d4c5b6a7980f1e2d3',
  commitTitle: 'feat: 事件详情新增提交记录与 Issue 列表',
};

describe('EventSummaryCard 工作区单节渲染', () => {
  it('有 workspace：位于阶段进度后、事件描述前，展示路径 / 12 位 hash + 完整 hash title / commit title', () => {
    const html = renderToStaticMarkup(React.createElement(EventSummaryCard, props({ workspace })));
    const stageAt = html.indexOf('stage-slot-probe');
    const wsAt = html.indexOf('gov-summary__workspace');
    const descAt = html.indexOf('>事件描述<');
    assert.ok(stageAt >= 0 && wsAt > stageAt && descAt > wsAt, '工作区应在阶段进度之后、事件描述之前');
    assert.ok(html.includes(workspace.path));
    assert.ok(html.includes('8f3a2c9e71b4'), '显示 hash 前 12 位');
    assert.ok(html.includes('完整 hash：8f3a2c9e71b4d6c50a1f2e3d4c5b6a7980f1e2d3'), 'title 含完整 hash');
    assert.ok(html.includes(workspace.commitTitle));
    assert.ok(html.includes('工作树模式 · 可复用'));
    assert.ok(html.includes('已就绪'));
    const block = html.slice(wsAt, descAt);
    assert.ok(!block.includes('<button'), '工作区小节不引入按钮');
  });

  it('无 workspace / commitTitle 空：整段不渲染 / 回退（无提交说明）', () => {
    const noWs = renderToStaticMarkup(React.createElement(EventSummaryCard, props({ workspace: null })));
    assert.ok(!noWs.includes('gov-summary__workspace'));
    assert.ok(noWs.includes('事件描述'));

    const emptyTitle = renderToStaticMarkup(React.createElement(EventSummaryCard, props({
      workspace: { ...workspace, commitTitle: '' },
    })));
    assert.ok(emptyTitle.includes('（无提交说明）'));
  });
});
