/**
 * governance-events-mark.test.mjs —— 事件标记（2026-12-28）
 *
 * 沿用仓库既有做法做源码契约断言（无 jsdom）：
 * 钉住「按钮在置顶左侧且是开关语义」「列表行渲染黄色五角星」「状态筛选有已标记选项」。
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const webRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(webRoot, rel), 'utf-8');

const page = read('src/pages/EventsPage.tsx');
const card = read('src/components/governance/event-detail/EventSummaryCard.tsx');
const cardTypes = read('src/components/governance/event-detail/types.ts');
const api = read('src/api/governanceApi.ts');
const contract = read('src/api/governanceContract.ts');
const css = read('src/styles/governance.css');

describe('① 详情动作区：标记是开关，在置顶左侧', () => {
  it('按钮用 aria-pressed 表达状态', () => {
    assert.match(card, /aria-pressed=\{marked\}/);
  });

  it('文案随状态切换：标记 / 取消标记', () => {
    assert.match(card, /\{marked \? '取消标记' : '标记'\}/);
  });

  it('标记按钮排在置顶左侧、AI 分析之前', () => {
    const actions = card.slice(card.indexOf('gov-dcard__actions'));
    assert.ok(actions.indexOf('onToggleMark') > 0, '缺少 onToggleMark 按钮');
    assert.ok(actions.indexOf('onToggleMark') < actions.indexOf('onTogglePin'), '标记应在置顶左侧');
    assert.ok(actions.indexOf('onTogglePin') < actions.indexOf('onAnalyze'), '置顶仍在 AI 分析左侧');
  });

  it('props 契约里 marked / onToggleMark 都在', () => {
    assert.match(cardTypes, /marked: boolean;/);
    assert.match(cardTypes, /onToggleMark: \(\) => void;/);
  });

  it('只读账号仍被禁用', () => {
    const actions = card.slice(card.indexOf('gov-dcard__actions'));
    const markBtn = actions.slice(actions.indexOf('onToggleMark') - 500, actions.indexOf('onToggleMark'));
    assert.match(markBtn, /disabled=\{busy \|\| !canWrite\}/, '标记按钮必须跟其它写操作一样受 canWrite 门禁');
  });

  it('按钮无边框、淡黄底（不搞专属边框），仅星标用黄色', () => {
    assert.match(css, /\.gov-btn--mark \{ border-color: transparent; background: var\(--gov-mark-soft\); \}/);
    assert.match(card, /className="gov-btn gov-btn--sm gov-btn--mark"/);
    assert.doesNotMatch(card, /gov-btn--marked/);
    assert.match(css, /\.gov-btn__mark \{[^}]*color: var\(--gov-mark\)/);
  });
});

describe('② 事件页：点击取反当前态、写到事件所属库', () => {
  it('点击取反当前态（不是永远标记）', () => {
    assert.match(page, /setEventMarked\(eventScope, active\.id, !isMarkedEvent\(active\)\)/);
  });

  it('isMarkedEvent 严格按 markedAt > 0 判', () => {
    assert.match(page, /function isMarkedEvent\(e: Pick<EventView, 'markedAt'>\): boolean \{[\s\S]{0,120}typeof e\.markedAt === 'number' && e\.markedAt > 0/);
  });

  it('EventSummaryCard 收到 marked / onToggleMark', () => {
    assert.match(page, /marked=\{isMarkedEvent\(active\)\}/);
    assert.match(page, /onToggleMark=\{\(\) => void run/);
  });
});

describe('③ 列表行：黄色五角星，未标记不渲染', () => {
  it('列表行有 mark 标识（meta 行、未标记不渲染）', () => {
    const row = page.slice(page.indexOf('const renderEventRow ='), page.indexOf('const closed = active?.closedAt'));
    assert.match(row, /isMarkedEvent\(event\) \? \(/, '星标必须按 markedAt 条件渲染');
    assert.match(row, /className="gov-ev__mark"/);
    assert.match(row, /aria-label="已标记"/);
  });

  it('行渲染函数只有一处星标（不复制行 JSX）', () => {
    const count = (page.match(/className="gov-ev__mark"/g) ?? []).length;
    assert.equal(count, 1, `行内星标 JSX 应只有一处（实际 ${count} 处）`);
  });

  it('星标用明亮黄色变量 --gov-mark（不是暗金棕 warning），放大到 14px，不设背景色', () => {
    assert.match(css, /\.gov-ev__mark \{[^}]*color: var\(--gov-mark\)/);
    assert.match(css, /\.gov-ev__mark svg \{ width: 14px; height: 14px; display: block; \}/);
    assert.match(css, /--gov-mark: #f5c211/);
    assert.match(css, /\[data-theme='dark'\] \.gov-page \{[\s\S]*?--gov-mark: #ffd23f/);
  });
});

describe('④ 状态筛选：新增「已标记」选项', () => {
  it('Status 类型含 marked', () => {
    assert.match(page, /type Status = 'open' \| 'closed' \| 'all' \| 'marked' \| 'archived';/);
  });

  it('下拉 options 有已标记项', () => {
    assert.match(page, /\{ value: 'marked', label: '已标记' \}/);
  });

  it('statusLabel 识别 marked（分区标题与下拉同口径）', () => {
    assert.match(page, /status === 'marked' \? '已标记'/);
  });

  it('接口层 status 类型含 marked、新增 setEventMarked', () => {
    assert.match(api, /status\?: 'open' \| 'closed' \| 'all' \| 'marked' \| 'archived';/);
    assert.match(api, /export function setEventMarked\(/);
    assert.match(api, /\/mark`, \{/);
  });

  it('契约类型补 markedAt（列表 + 详情）', () => {
    assert.match(contract, /markedAt\?: number;/);
    assert.match(contract, /markedAt: number \| null;/);
  });
});
