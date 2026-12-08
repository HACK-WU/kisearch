/**
 * sink-card.test.mjs —— AI 沉淀卡 · 渲染断言（B8 · S-05）
 *
 * 锁的是「用户在事件详情里看到什么、能点什么」：
 *  ① 无产物：给出口（收口后自动 / 现在手动），无写权限时不给按钮；
 *  ② 运行中：状态 + 停止按钮，不给「立即沉淀」（防双开）；
 *  ③ 已完成：wiki 落点 + 摘要 + 改动数 + 指标；
 *  ④ 跳过 / 失败：原因与错误码必须可见（不能只显示「完成」）；
 *  ⑤ 待确认删除：卡片内嵌，数据源/跨事件项不可勾选；
 *  ⑥ DTO → 视图项的护栏映射（isImported / referencedByOtherEvent）。
 *
 * 运行：cd web && node --test test/sink-card.test.mjs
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
const mod = await vite.ssrLoadModule('/src/components/governance/event-detail/SinkCard.tsx');
const { SinkCardView, toPendingDeleteViews, SINK_OVERWRITE_CONFIRM_TEXT } = mod;

after(async () => { await vite.close(); });

function base(over = {}) {
  return {
    version: 1,
    eventId: 'evt_1',
    scope: 'ks',
    runId: 'sink_1',
    mode: 'auto',
    status: 'ready',
    closedAt: 1,
    startedAt: 1,
    decision: 'sink',
    reason: '有可复用根因',
    summary: '登录超时的根因是 token 缺失未兜底',
    targetScope: 'ks-wiki',
    wikiRoot: '/tmp/wiki',
    wiki: { group: '事件沉淀/故障', name: '登录超时', path: '/tmp/wiki/x.md', lifecycle: 'wiki' },
    view: 'ks-wiki-view',
    changes: [{ scope: 'ks-wiki', group: 'g', name: 'n', action: 'create', reason: 'r' }],
    metrics: { ms: 4200, toolCalls: 3, tokens: 1200 },
    pendingDelete: null,
    actor: 'auto',
    ...over,
  };
}

function render(props) {
  return renderToStaticMarkup(React.createElement(SinkCardView, {
    sink: null,
    closed: true,
    canWrite: true,
    onStart: () => {},
    onCancel: () => {},
    onConfirmDeletion: () => {},
    ...props,
  }));
}

describe('SinkCardView · 无产物', () => {
  it('收口后：说明自动沉淀 + 手动入口', () => {
    const html = render({ sink: null, closed: true });
    assert.match(html, /AI 沉淀/);
    assert.match(html, /自动沉淀/);
    assert.match(html, /立即沉淀/);
  });

  it('未收口：说明收口后自动，不承诺已发生', () => {
    const html = render({ sink: null, closed: false });
    assert.match(html, /收口后会自动沉淀/);
  });

  it('无写权限：不给按钮', () => {
    const html = render({ sink: null, canWrite: false });
    assert.doesNotMatch(html, /立即沉淀/);
  });
});

describe('SinkCardView · 运行中', () => {
  it('显示状态与停止，不给立即沉淀', () => {
    const html = render({ sink: base({ status: 'running', decision: null, wiki: null }) });
    assert.match(html, /沉淀中/);
    assert.match(html, /停止/);
    assert.doesNotMatch(html, /立即沉淀/);
    assert.doesNotMatch(html, /重新沉淀/);
  });

  it('排队中也算运行中', () => {
    const html = render({ sink: base({ status: 'queued' }) });
    assert.match(html, /排队中/);
    assert.match(html, /停止/);
  });
});

describe('SinkCardView · 终态', () => {
  it('完成：wiki 落点 + 摘要 + 改动数 + 指标 + 重新沉淀', () => {
    const html = render({ sink: base() });
    assert.match(html, /已完成/);
    assert.match(html, /事件沉淀\/故障 \/ 登录超时/);
    assert.match(html, /本次改动 1 项/);
    assert.match(html, /耗时 4s/);
    assert.match(html, /1200 tokens/);
    assert.match(html, /重新沉淀/);
    assert.match(SINK_OVERWRITE_CONFIRM_TEXT, /覆盖该事件上一版 wiki/);
  });

  it('跳过：理由必须可见', () => {
    const html = render({ sink: base({ status: 'skipped', decision: 'skip', wiki: null, reason: '一次性配置调整' }) });
    assert.match(html, /已跳过/);
    assert.match(html, /一次性配置调整/);
  });

  it('失败：错误原因 + 错误码', () => {
    const html = render({ sink: base({ status: 'failed', errorCode: 'SINK_OUTPUT_INVALID', errorMessage: '模型输出不是合法 JSON' }) });
    assert.match(html, /沉淀失败/);
    assert.match(html, /SINK_OUTPUT_INVALID/);
  });

  it('已停止：可重新沉淀', () => {
    const html = render({ sink: base({ status: 'cancelled' }) });
    assert.match(html, /已停止/);
    assert.match(html, /重新沉淀/);
  });
});

describe('SinkCardView · 待确认删除', () => {
  const pending = {
    token: 't1',
    computedAt: 1,
    warnings: ['理由缺少内容证据'],
    confirmRequired: true,
    items: [
      { scope: 'ks', group: 'g', name: '旧手册', action: 'delete', reason: '被取代' },
    ],
  };

  it('内嵌待删除卡：标题 / 理由 / 确认入口', () => {
    const html = render({ sink: base({ pendingDelete: pending }) });
    assert.match(html, /待确认删除 1 篇/);
    assert.match(html, /被取代/);
    assert.match(html, /删除所选/);
    assert.match(html, /理由缺少内容证据/);
  });

  it('已执行（executed=true）不再显示确认区', () => {
    const html = render({ sink: base({ pendingDelete: { ...pending, executed: true } }) });
    assert.doesNotMatch(html, /待确认删除/);
  });
});

describe('toPendingDeleteViews · 护栏映射', () => {
  it('isImported → readOnly；referencedByOtherEvent → referencedOnly', () => {
    const views = toPendingDeleteViews([
      { scope: 's', group: 'g', name: 'a', action: 'delete', reason: 'r', isImported: true },
      { scope: 's', group: 'g', name: 'b', action: 'delete', reason: 'r', referencedByOtherEvent: true },
      { scope: 's', group: 'g', name: 'c', action: 'delete', reason: 'r' },
    ]);
    assert.equal(views[0].readOnly, true);
    assert.equal(views[1].referencedOnly, true);
    assert.equal(views[2].readOnly, false, '无标记时映射为 false（不是缺字段）');
  });
});
