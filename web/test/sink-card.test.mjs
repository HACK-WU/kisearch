/**
 * sink-card.test.mjs —— AI 沉淀卡 · 渲染断言（B8 · S-05；2026-12-09 改版）
 *
 * 锁的是「用户在事件详情里看到什么、能点什么」：
 *  ① 无产物：只说明自动沉淀，**不给手动入口**（顶栏「AI 沉淀」是唯一启动入口）；
 *  ② 运行中：状态 + 停止按钮，不给任何启动按钮（防双开）；
 *  ③ 已完成：结论块 + wiki 落点 + 改动清单（动作徽标 + 逐篇理由）+ 指标；
 *  ④ 跳过 / 失败：原因与错误码必须可见（不能只显示「完成」）；
 *  ⑤ 待确认删除：卡片内嵌，数据源/跨事件项不可勾选；
 *  ⑥ DTO → 视图项的护栏映射（isImported / referencedByOtherEvent）；
 *  ⑦ 整卡显隐闸门（未沉淀过且没点过 → 不渲染）。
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
const {
  SinkCardView,
  toPendingDeleteViews,
  shouldRenderSinkCard,
  shouldOpenSinkProcess,
  SINK_OVERWRITE_CONFIRM_TEXT,
} = mod;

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
    confidence: 0.86,
    reason: '有可复用根因',
    summary: '登录超时的根因是 token 缺失未兜底',
    targetScope: 'ks-wiki',
    wikiRoot: '/tmp/wiki',
    wiki: { group: '事件沉淀/故障', name: '登录超时', path: '/tmp/wiki/x.md', lifecycle: 'wiki' },
    view: 'ks-wiki-view',
    changes: [{ scope: 'ks-wiki', group: 'g', name: 'n', action: 'create', reason: 'r' }],
    metrics: { ms: 4200, toolCalls: 3, tokens: 1200 },
    steps: [],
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
    confirmOverwrite: false,
    onRequestOverwrite: () => {},
    onCancelOverwrite: () => {},
    onConfirmOverwrite: () => {},
    onStart: () => {},
    onCancel: () => {},
    onConfirmDeletion: () => {},
    ...props,
  }));
}

describe('SinkCardView · 无产物', () => {
  it('收口后：只说明自动沉淀，不再给手动入口', () => {
    const html = render({ sink: null, closed: true });
    assert.match(html, /AI 沉淀/);
    assert.match(html, /自动沉淀会在后台生成一篇永久 wiki/);
    // 2026-12-09：启动入口只有顶栏一个，卡内「立即沉淀」已删
    assert.doesNotMatch(html, /立即沉淀/, '卡内不得再有手动启动入口');
    assert.match(html, /gov-dcard gov-dcard--sink/);
    assert.match(html, /id="event-sink-card"/);
  });

  it('未收口：说明收口后自动，不承诺已发生', () => {
    const html = render({ sink: null, closed: false });
    assert.match(html, /收口后会自动沉淀结论/);
  });

  it('启动在途：提示正在启动（顶栏刚点下、产物还没回来）', () => {
    const html = render({ sink: null, starting: true });
    assert.match(html, /正在启动沉淀…/);
  });

  it('无写权限：不给任何启动 / 停止按钮', () => {
    const html = render({ sink: base(), canWrite: false });
    assert.doesNotMatch(html, /重新沉淀/);
    assert.doesNotMatch(html, /立即沉淀/);
  });
});

describe('SinkCardView · 运行中', () => {
  it('显示状态与停止，不给任何启动按钮（防双开）', () => {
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

  it('运行中过程区默认展开（点顶栏后要看得到进度）', () => {
    const html = render({
      sink: base({
        status: 'running',
        decision: null,
        wiki: null,
        steps: [{ name: 'round-1', title: '第 1 轮探索：fs_read', ms: 30, metrics: { calls: 1 }, calls: [] }],
      }),
    });
    assert.match(html, /执行过程 · 第 1 轮探索/);
    assert.match(html, /第 1 轮探索：fs_read/, '运行中必须直接看到步骤');
    assert.match(html, /收起/, '运行中入口文案是「收起」');
    assert.doesNotMatch(html, /查看过程/);
  });
});

describe('shouldOpenSinkProcess · 过程区默认展开态（2026-12-09）', () => {
  it('运行中 / 排队中 → 展开', () => {
    assert.equal(shouldOpenSinkProcess('running'), true);
    assert.equal(shouldOpenSinkProcess('queued'), true);
  });

  it('终态 → 折叠（看结果优先）', () => {
    assert.equal(shouldOpenSinkProcess('ready'), false);
    assert.equal(shouldOpenSinkProcess('skipped'), false);
    assert.equal(shouldOpenSinkProcess('failed'), false);
    assert.equal(shouldOpenSinkProcess('cancelled'), false);
  });

  it('还没有产物（刚点下、启动未返回）→ 不展开，状态跃迁时由 effect 补一次', () => {
    assert.equal(shouldOpenSinkProcess(null), false);
  });
});

describe('SinkCardView · 自动触发归属（2026-12-09）', () => {
  it('auto + 运行中：卡内一行「事件关闭后自动触发 · 正在整理…」', () => {
    const html = render({ sink: base({ status: 'running', decision: null, wiki: null }) });
    assert.match(html, /事件关闭后自动触发/);
    assert.match(html, /正在整理/);
    assert.match(html, /ki-sink-card__auto/);
  });

  it('auto + 终态：同一行带「已沉淀 / 沉淀失败 / 无需沉淀」', () => {
    assert.match(render({ sink: base() }), /事件关闭后自动触发 · 已沉淀/);
    assert.match(render({ sink: base({ status: 'failed', errorCode: 'SINK_FAILED', errorMessage: 'x' }) }), /事件关闭后自动触发 · 沉淀失败/);
    assert.match(render({ sink: base({ status: 'skipped', decision: 'skip' }) }), /事件关闭后自动触发 · 无需沉淀/);
  });

  it('manual：不显示自动归属行', () => {
    const html = render({ sink: base({ mode: 'manual' }) });
    assert.doesNotMatch(html, /事件关闭后自动触发/);
  });
});

describe('SinkCardView · 终态', () => {
  it('完成：结论块 + wiki 落点 + 改动清单 + 指标 + 重新沉淀；过程默认折叠但可展开', () => {
    const html = render({
      sink: base({
        steps: [{ name: 'round-1', title: '第 1 轮探索：fs_read', ms: 30, metrics: { calls: 1 }, calls: [] }],
      }),
    });
    assert.match(html, /执行过程 · 1 步/);
    assert.match(html, /查看过程/);
    // 终态默认折叠：轮次标题不渲染（点击“查看过程”才展开）
    assert.doesNotMatch(html, /第 1 轮探索：fs_read/);
    assert.match(html, /已完成/);
    // 结论模板：与 AI 分析同一套紫色结论壳（.gov-conclusion）
    assert.match(html, /class="gov-conclusion"/);
    assert.match(html, /沉淀结论/);
    assert.match(html, /登录超时的根因是 token 缺失未兜底/);
    assert.match(html, /决策：沉淀/);
    assert.match(html, /置信度 0\.86/);
    assert.match(html, /事件沉淀\/故障 \/ 登录超时/);
    assert.match(html, /本次改动 1 项/);
    assert.match(html, /ki-tree-doc__act--create/);
    assert.match(html, /耗时 4s/);
    assert.match(html, /1200 tokens/);
    assert.match(html, /重新沉淀/);
    assert.match(SINK_OVERWRITE_CONFIRM_TEXT, /覆盖该事件上一版 wiki/);
  });

  it('改动清单：update / unlink / delete 各有徽标；delete 标「删除提议」而非「删除」', () => {
    const html = render({
      sink: base({
        changes: [
          { scope: 'ks-wiki', group: 'g', name: 'a', action: 'update', reason: '补充根因' },
          { scope: 'ks', group: 'g2', name: 'b', action: 'unlink', reason: '与新结论冲突' },
          { scope: 'ks', group: 'g2', name: 'c', action: 'delete', reason: '已被取代' },
        ],
      }),
    });
    assert.match(html, /ki-tree-doc__act--update/);
    assert.match(html, /ki-tree-doc__act--unlink/);
    assert.match(html, /ki-tree-doc__act--delete/);
    assert.match(html, /更新 1 · 解绑 1 · 删除提议 1/);
    assert.match(html, /补充根因/);
    // 没有待确认删除区时不得说「以…为准」（那会指向一个不存在的区块）
    assert.doesNotMatch(html, /以「待确认删除」区为准/);
  });

  it('待确认删除区还在时：delete 行提示以该区为准', () => {
    const html = render({
      sink: base({
        changes: [{ scope: 'ks', group: 'g2', name: 'c', action: 'delete', reason: '已被取代' }],
        pendingDelete: {
          token: 't',
          computedAt: 1,
          warnings: [],
          confirmRequired: false,
          items: [{ scope: 'ks', group: 'g2', name: 'c', action: 'delete', reason: '已被取代' }],
        },
      }),
    });
    assert.match(html, /以「待确认删除」区为准/);
  });

  it('数量守恒：同一文档的重复条目合并成一行，计数按展示行数', () => {
    const html = render({
      sink: base({
        changes: [
          { scope: 'ks', group: 'g', name: 'a', action: 'unlink', reason: '工具侧审计' },
          { scope: 'ks', group: 'g', name: 'a', action: 'unlink', reason: '模型 JSON 又写了一遍' },
        ],
      }),
    });
    assert.match(html, /本次改动 1 项/);
    assert.match(html, /解绑 1/);
  });

  it('数量守恒：缺组 / 文档名的条目不渲染行，但如实说明条数', () => {
    const html = render({
      sink: base({
        changes: [
          { scope: 'ks', group: 'g', name: 'a', action: 'create', reason: 'r' },
          { scope: 'ks', group: '', name: 'b', action: 'create', reason: 'r' },
          { scope: 'ks', group: 'g', name: '', action: 'update', reason: 'r' },
        ],
      }),
    });
    assert.match(html, /本次改动 1 项/);
    assert.match(html, /另有 2 条缺少库 \/ 组 \/ 文档名/);
  });

  it('覆盖确认受控：只有 confirmOverwrite=true 才渲染确认条', () => {
    assert.doesNotMatch(render({ sink: base() }), /确认重新沉淀/);
    const html = render({ sink: base(), confirmOverwrite: true });
    assert.match(html, /确认重新沉淀/);
    assert.match(html, /取消/);
  });

  it('跳过：理由必须可见', () => {
    const html = render({ sink: base({ status: 'skipped', decision: 'skip', wiki: null, reason: '一次性配置调整' }) });
    assert.match(html, /已跳过/);
    assert.match(html, /一次性配置调整/);
  });

  it('失败：错误原因 + 错误码；若有已执行的部分改动，如实展示并提示不回滚', () => {
    const html = render({ sink: base({ status: 'failed', errorCode: 'SINK_OUTPUT_INVALID', errorMessage: '模型输出不是合法 JSON' }) });
    assert.match(html, /沉淀失败/);
    assert.match(html, /SINK_OUTPUT_INVALID/);
    assert.match(html, /已实际执行以下改动/);
    assert.match(html, /不会自动回滚/);
    assert.match(html, /本次改动 1 项/);
    // 无已执行改动（未调写工具即失败）时不渲染改动区
    const emptyHtml = render({ sink: base({ status: 'failed', errorCode: 'SINK_LLM_UNAVAILABLE', errorMessage: '未配置模型', changes: [] }) });
    assert.match(emptyHtml, /沉淀失败/);
    assert.doesNotMatch(emptyHtml, /本次改动/);
  });

  it('已停止：可重新沉淀；停止前已改写的旧文档仍展示在改动清单', () => {
    const html = render({ sink: base({ status: 'cancelled' }) });
    assert.match(html, /已停止/);
    assert.match(html, /重新沉淀/);
    assert.match(html, /本次改动/);
    assert.match(html, /不会自动回滚/);
    const emptyHtml = render({ sink: base({ status: 'cancelled', changes: [] }) });
    assert.doesNotMatch(emptyHtml, /本次改动/);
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

describe('shouldRenderSinkCard · 整卡显隐（2026-12-09）', () => {
  it('未沉淀过且没点过 → 整卡不渲染', () => {
    assert.equal(shouldRenderSinkCard({ sink: null, errorText: null, startSignal: 0 }), false);
  });

  it('刚点过顶栏「AI 沉淀」（信号 > 0）→ 必须渲染，否则点击没有接收者', () => {
    assert.equal(shouldRenderSinkCard({ sink: null, errorText: null, startSignal: 1 }), true);
  });

  it('有产物（含收口后自动沉淀）→ 渲染', () => {
    assert.equal(shouldRenderSinkCard({ sink: base(), errorText: null, startSignal: 0 }), true);
  });

  it('读取失败 → 渲染（错误要有地方显示）', () => {
    assert.equal(shouldRenderSinkCard({ sink: null, errorText: '读取沉淀状态失败：x', startSignal: 0 }), true);
  });
});

describe('toPendingDeleteViews · 护栏映射', () => {
  it('isImported → readOnly；referencedByOtherEvent → referencedOnly；isHandWrittenWiki → handEdited', () => {
    const views = toPendingDeleteViews([
      { scope: 's', group: 'g', name: 'a', action: 'delete', reason: 'r', isImported: true },
      { scope: 's', group: 'g', name: 'b', action: 'delete', reason: 'r', referencedByOtherEvent: true },
      { scope: 's', group: 'g', name: 'c', action: 'delete', reason: 'r' },
      { scope: 's', group: 'g', name: 'd', action: 'delete', reason: 'r', isHandWrittenWiki: true },
    ]);
    assert.equal(views[0].readOnly, true);
    assert.equal(views[1].referencedOnly, true);
    assert.equal(views[2].readOnly, false, '无标记时映射为 false（不是缺字段）');
    assert.equal(views[2].handEdited, false, '无标记时映射为 false');
    assert.equal(views[3].handEdited, true, 'wiki 文件与 KB 正文不一致 → 标注给用户');
  });
});
