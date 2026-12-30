/**
 * event-detail-tabs.test.mjs —— 事件详情「五个定位 Tab」（事件 #30 · 2026-12-30）
 *
 * 口径：
 * - 五个 Tab 依次为 概要 / 任务计划 / 代码与问题 / AI 分析与沉淀 / 文档（顺序 = DOM 锚点顺序）；
 * - 点击定位：滚到 `[data-detail-section]` 锚点，扣掉吸顶 hero 的高度；
 * - 滚动反推高亮：当前分区自动高亮（滚到底强制高亮末分区）；
 * - 空分区：卡都空时不显示提示，对应 Tab 直接置灰（disabled + title 说明），不参与滚动高亮；
 * - hero 吸顶：操作栏 + 标题 + Tab 条一起 sticky（同 demo 的 hero 常驻）。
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

const page = read('src/pages/EventsPage.tsx');
const css = read('src/styles/governance.css');
const card = read('src/components/governance/event-detail/EventSummaryCard.tsx');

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

describe('① 五个定位 Tab：文案、顺序与锚点', () => {
  it('DETAIL_TABS 顺序固定：概要 → 任务计划 → 代码与问题 → AI 分析与沉淀 → 文档', () => {
    const tabBlock = page.slice(page.indexOf('const DETAIL_TABS'), page.indexOf('];', page.indexOf('const DETAIL_TABS')));
    for (const label of ['概要', '任务计划', '代码与问题', 'AI 分析与沉淀', '文档']) {
      assert.ok(tabBlock.includes(`label: '${label}'`), `缺 Tab「${label}」`);
    }
    const order = ['概要', '任务计划', '代码与问题', 'AI 分析与沉淀', '文档'].map((l) => tabBlock.indexOf(`label: '${l}'`));
    assert.deepEqual([...order].sort((a, b) => a - b), order, 'Tab 顺序必须为 概要→任务计划→代码与问题→AI 分析与沉淀→文档');
  });

  it('五个锚点都在详情流里，且 DOM 顺序与 Tab 一致', () => {
    // 概要锚点在 EventSummaryCard 的本体 section 上，其余四个在 EventsPage 的详情流里
    assert.match(card, /data-detail-section="summary"/);
    assert.ok(
      page.indexOf('<EventSummaryCard') < page.indexOf('data-detail-section="plan"'),
      '概要（EventSummaryCard）应在任务计划之前',
    );
    const order = ['plan', 'code', 'ai', 'docs'].map((k) => page.indexOf(`data-detail-section="${k}"`));
    order.forEach((n, i) => assert.ok(n > 0, `缺锚点 ${i + 1}`));
    assert.deepEqual([...order].sort((a, b) => a - b), order, '锚点顺序必须与 Tab 一致');
  });

  it('Tab 条：点击调用 jumpDetailTab，当前项带 aria-current', () => {
    assert.match(page, /aria-current=\{detailTab === t\.key \? 'true' : undefined\}/);
    assert.match(page, /onClick=\{\(\) => jumpDetailTab\(t\.key\)\}/);
    assert.match(page, /<nav className="gov-detail-tabs" aria-label="详情分区">/);
  });

  it('空分区不显示提示：对应 Tab 直接置灰（disabled + title），不再挂 data-empty 占位', () => {
    assert.doesNotMatch(page, /data-empty=/);
    assert.doesNotMatch(css, /\.gov-detail-sec:empty::after/);
    assert.match(page, /disabled=\{empty\}/);
    assert.match(page, /title=\{empty \? \(t\.key === 'code' \? '暂无提交记录或关联问题' : '暂无 AI 分析结果或沉淀记录'\) : undefined\}/);
    assert.match(css, /\.gov-detail-tabs button:disabled \{[^}]*opacity/);
    assert.ok(css.includes('.gov-detail-sec {'), '缺分组容器样式');
  });

  it('空分组判定：盯住两个锚点容器的子节点（MutationObserver），空则置灰并从滚动高亮里剔除', () => {
    assert.match(page, /ref=\{detailCodeSecRef\}/);
    assert.match(page, /ref=\{detailAiSecRef\}/);
    assert.match(page, /new MutationObserver\(sync\)/);
    assert.match(page, /childElementCount === 0/);
    assert.match(page, /if \(emptyDetailSections\.code\) disabledKeys\.add\('code'\)/);
    assert.match(page, /const anchors = allAnchors\.filter\(\(el\) => \(/);
    assert.match(page, /!disabledKeys\.has\(el\.dataset\.detailSection \?\? ''\)/);
    /* 隐藏锚点不参与高亮（空分区 :empty display:none / 详情还没挂完，rect 全 0 会让高亮落到末分区） */
    assert.match(page, /el\.getClientRects\(\)\.length > 0/);
    assert.match(css, /\.gov-detail-sec:empty \{ display: none; \}/);
  });

  it('空分区判定的生命周期：详情未到不判空（否则误置灰），等 detail 命中当前事件后才判', () => {
    assert.match(page, /if \(detail\?\.event\.id !== active\.id\) return undefined;/);
    assert.match(page, /setEmptyDetailSections\(\{ code: false, ai: false \}\)/);
  });
});

describe('①b 时序回归（2026-12-30 T2 独立审查阻塞项）', () => {
  it('滚动高亮 effect 的依赖含 tab 与 active?.id：切「事件类型」再切回 / 新建事件后仍能重挂监听', () => {
    const start = page.indexOf('当前分区自动高亮');
    const end = page.indexOf('}, [tab, activeId, active?.id, pickDetailScroller, emptyDetailSections]);', start);
    assert.ok(start > 0 && end > start, '未找到滚动高亮 effect 的新依赖数组');
    const block = page.slice(start, end);
    assert.match(block, /if \(tab !== 'list' \|\| !activeId \|\| !pane\) return undefined;/);
  });

  it('空分区 MutationObserver effect 的依赖也含 tab 与 active?.id（详情 DOM 重建后重挂）', () => {
    const start = page.indexOf('「代码与问题」「AI 分析与沉淀」两组的卡都是');
    const end = page.indexOf('}, [tab, activeId, active?.id, detail]);', start);
    assert.ok(start > 0 && end > start, '未找到空分区 effect 的新依赖数组');
    const block = page.slice(start, end);
    assert.match(block, /if \(tab !== 'list' \|\| !activeId \|\| !active \|\| !codeEl \|\| !aiEl\) return undefined;/);
  });

  it('hero 卡头允许换行（hero overflow:visible，中等宽度下按钮溢出会外露）', () => {
    const m = css.match(/\.gov-detail-hero > \.gov-dcard__head \{([^}]*)\}/);
    assert.ok(m, '未找到 hero 卡头规则');
    assert.match(m[1], /flex-wrap: wrap/);
  });
});

describe('② hero 吸顶：操作栏 + 标题 + Tab 条', () => {
  it('EventSummaryCard 拆出 hero：标题后跟 tabs 插槽，卡片本体带 summary 锚点', () => {
    assert.match(card, /gov-dcard gov-dcard--summary gov-detail-hero/);
    assert.match(card, /\{tabs\}/);
    assert.match(card, /<section className="gov-dcard gov-dcard--summary" data-detail-section="summary">/);
  });

  it('hero 是 sticky（桌面吸在右栏滚动容器顶、单列窄屏吸在 .ki-content 顶）', () => {
    assert.match(css, /\.gov-detail-hero \{[^}]*position: sticky;/);
    assert.match(css, /\.gov-detail-hero \{[^}]*top: 0;/);
    assert.match(css, /\.gov-detail-tabs button\[aria-current='true'\] \{[^}]*border-bottom-color: currentColor/);
  });

  it('SSR：标题在 Tab 插槽之前，卡片本体（summary 锚点）在 Tab 之后', () => {
    const html = renderToStaticMarkup(React.createElement(EventSummaryCard, props({
      tabs: React.createElement('nav', { className: 'gov-detail-tabs' }, 'TAB-PROBE'),
    })));
    const heroAt = html.indexOf('gov-detail-hero');
    const titleAt = html.indexOf('事件标题');
    const tabsAt = html.indexOf('TAB-PROBE');
    const bodyAt = html.indexOf('data-detail-section="summary"');
    assert.ok(heroAt >= 0, '缺 hero');
    assert.ok(titleAt > heroAt, '标题应在 hero 内');
    assert.ok(tabsAt > titleAt, 'Tab 条应在标题之后');
    assert.ok(bodyAt > tabsAt, '卡片本体应在 Tab 条之后（锚点从 meta 起）');
    assert.ok(html.indexOf('>事件描述<') > bodyAt, '描述仍在卡片本体内');
  });
});

describe('③ 定位与滚动高亮：两套滚动容器都兼容', () => {
  it('点击定位扣掉 hero 高度（分区标题不被吸顶条盖住）', () => {
    const jump = page.slice(page.indexOf('const jumpDetailTab = useCallback'), page.indexOf('}, [pickDetailScroller]);'));
    assert.match(jump, /getBoundingClientRect\(\)\.height/);
    assert.match(jump, /data-detail-section="\$\{key\}"/);
    assert.match(jump, /scrollTo\(/);
    assert.match(jump, /prefers-reduced-motion/);
  });

  it('滚动容器按实际可滚动者选：桌面 .gov-pane--flat / 窄屏 .ki-content', () => {
    const pickAt = page.indexOf('const pickDetailScroller = useCallback');
    const pick = page.slice(pickAt, page.indexOf('}, []);', pickAt));
    assert.match(pick, /pane\.scrollHeight > pane\.clientHeight \+ 1/);
    assert.match(pick, /document\.querySelector\('\.ki-content'\)/);
  });

  it('滚动反推高亮：监听 scroll + resize，滚到底高亮末分区，点击后短暂锁住防闪', () => {
    assert.match(page, /addEventListener\('scroll', onScroll, \{ passive: true \}\)/);
    assert.match(page, /addEventListener\('resize', onScroll\)/);
    assert.match(page, /scroller\.scrollTop \+ scroller\.clientHeight >= scroller\.scrollHeight - 2/);
    assert.match(page, /if \(Date\.now\(\) < detailJumpLockRef\.current\) return;/);
  });

  it('切事件：右栏回顶 + 高亮回到「概要」', () => {
    const block = page.slice(page.indexOf('切事件后右栏回到顶部'), page.indexOf('}, [activeId]);', page.indexOf('切事件后右栏回到顶部')));
    assert.match(block, /el\.scrollTop = 0;/);
    assert.match(block, /setDetailTab\('summary'\)/);
  });
});
