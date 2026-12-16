/**
 * event-summary-workspace.test.mjs —— 事件概要卡工作区小节（REQ-20261215-003 · S-07）
 *
 * 源码契约断言（无 jsdom，沿用仓库做法）：
 *   1) API/类型：EventWorkspaceView + EventDetail.workspace?
 *   2) EventsPage：activeWorkspace 守卫、传入概要卡；onReloadDetail 回调
 *   3) EventSummaryCard：阶段进度后 / 事件描述前渲染；路径 / 12 位 hash + 完整 hash title / title 空回退；只读无按钮
 *   4) 分析 / 追问 / 沉淀刷新时机：onReloadDetail 透传并调用
 *   5) CSS 与已确认 demo 对齐（路径换行 / 可选中复制 / 移动端单列，无硬编码颜色）
 *
 * 运行：cd web && node --test test/event-summary-workspace.test.mjs
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const webRoot = fileURLToPath(new URL('..', import.meta.url));
const read = (rel) => fs.readFileSync(path.join(webRoot, rel), 'utf-8');

const api = read('src/api/governanceApi.ts');
const types = read('src/components/governance/event-detail/types.ts');
const summary = read('src/components/governance/event-detail/EventSummaryCard.tsx');
const page = read('src/pages/EventsPage.tsx');
const analysisCard = read('src/components/governance/event-detail/EventAnalysisCard.tsx');
const analyzePanel = read('src/components/governance/AiAnalyzePanel.tsx');
const askBlock = read('src/components/governance/event-detail/AskBlock.tsx');
const sinkCard = read('src/components/governance/event-detail/SinkCard.tsx');
const css = read('src/styles/governance.css');

describe('① API / 类型契约', () => {
  it('governanceApi 定义 EventWorkspaceView 与 EventDetail.workspace（可选 / 可 null）', () => {
    assert.match(api, /export interface EventWorkspaceView \{[\s\S]*?path: string;[\s\S]*?commitHash: string;[\s\S]*?commitTitle: string;[\s\S]*?\}/);
    assert.match(api, /workspace\?: EventWorkspaceView \| null;/);
  });

  it('EventSummaryCardProps 接收 workspace', () => {
    assert.match(types, /workspace\?: EventWorkspaceView \| null;/);
    assert.match(types, /import type \{[^}]*EventWorkspaceView[^}]*\} from '@\/api\/governanceApi';/);
  });
});

describe('② EventsPage 取数与刷新回调', () => {
  it('activeWorkspace 与 activeCommits 同守卫：detail.event.id === active.id', () => {
    assert.match(page, /const activeWorkspace = detail\?\.event\.id === active\?\.id \? \(detail\?\.workspace \?\? null\) : null;/);
    assert.match(page, /<EventSummaryCard[\s\S]*?workspace=\{activeWorkspace\}[\s\S]*?\/>/);
  });

  it('reloadDetail 复用 loadDetail，并传给 EventAnalysisCard / EventSinkCard', () => {
    assert.match(page, /const reloadDetail = useCallback\(\(\): void => \{[\s\S]*?if \(activeIdRef\.current\) void loadDetail\(activeIdRef\.current\);[\s\S]*?\}, \[loadDetail\]\);/);
    const analysisAt = page.indexOf('<EventAnalysisCard');
    const sinkAt = page.indexOf('<EventSinkCard');
    const docsAt = page.indexOf('<EventDocsCard');
    assert.ok(analysisAt >= 0 && sinkAt > analysisAt && docsAt > sinkAt, '刷新回调测试锚点必须存在且顺序正确');
    const analysisChunk = page.slice(analysisAt, sinkAt);
    const sinkChunk = page.slice(sinkAt, docsAt);
    assert.match(analysisChunk, /onReloadDetail=\{reloadDetail\}/);
    assert.match(sinkChunk, /onReloadDetail=\{reloadDetail\}/);
  });
});

describe('③ 概要卡工作区小节（已确认 UI）', () => {
  it('位于 stageSlot 之后、事件描述之前', () => {
    const stageAt = summary.indexOf('{stageSlot}');
    const wsAt = summary.indexOf('className="gov-summary__workspace"');
    const descAt = summary.indexOf('<span className="gov-summary__desc-title">事件描述</span>');
    assert.ok(stageAt > 0 && wsAt > stageAt && descAt > wsAt, '工作区必须在阶段进度之后、事件描述之前');
  });

  it('仅 workspace 非空渲染；展示路径 / 12 位 hash + 完整 hash title / title 空回退；无按钮与 canWrite 依赖', () => {
    assert.match(summary, /const \{[^}]*\bworkspace\b[^}]*\} = props;/);
    assert.match(summary, /\{workspace \? \(/);
    assert.match(summary, /className="gov-summary__workspace"/);
    assert.match(summary, /工作树模式 · 可复用/);
    assert.match(summary, /gov-dchip gov-dchip--ok gov-workspace-status/);
    assert.match(summary, /className="gov-workspace-path">\{workspace\.path\}<\/code>/);
    assert.match(summary, /workspace\.commitHash\?\.trim\(\) \? workspace\.commitHash\.slice\(0, 12\) : '（无 hash）'/);
    assert.match(summary, /title=\{workspace\.commitHash\?\.trim\(\) \? `完整 hash：\$\{workspace\.commitHash\}` : undefined\}/);
    assert.match(summary, /workspace\.commitTitle \|\| '（无提交说明）'/);

    const wsStart = summary.indexOf('{workspace ? (');
    const wsEnd = summary.indexOf(') : null}', wsStart);
    const block = summary.slice(wsStart, wsEnd);
    assert.doesNotMatch(block, /<button/, '工作区小节不得有操作按钮');
    assert.doesNotMatch(block, /\bcanWrite\b/, '工作区展示与写权限无关（只读账号同样可见）');
    assert.doesNotMatch(block, /<details/, '工作区小节常显，不折叠');
  });
});

describe('④ 工作区准备后刷新 detail 的时机', () => {
  it('AiAnalyzePanel：startEventAnalysis 成功后调用 onReloadDetail', () => {
    assert.match(analyzePanel, /onReloadDetailRef\.current = args\.onReloadDetail;/);
    assert.match(analyzePanel, /const res = await startEventAnalysis\([\s\S]{0,200}?syncFromAnalysis\(res\.analysis, true\);[\s\S]{0,80}?onReloadDetailRef\.current\?\.\(\);/);
  });

  it('AskBlock：send finally 调 onReloadDetail', () => {
    assert.match(askBlock, /onReloadDetail\?: \(\) => void;/);
    assert.match(askBlock, /finally \{[\s\S]{0,200}?setAsking\(false\);[\s\S]{0,80}?onReloadDetail\?\.\(\);/);
  });

  it('SinkCard：状态跃迁时调 onReloadDetail', () => {
    assert.match(sinkCard, /onReloadDetail\?: \(\) => void;/);
    assert.match(sinkCard, /prevStatusForReloadRef/);
    assert.match(sinkCard, /onReloadDetail\?\.\(\);/);
  });

  it('EventAnalysisCard 把 onReloadDetail 透传给 AiAnalyzePanel 与 AskBlock', () => {
    assert.match(analysisCard, /onReloadDetail\?: \(\) => void;/);
    const aiAt = analysisCard.indexOf('<AiAnalyzePanel');
    const askAt = analysisCard.indexOf('<AskBlock');
    assert.ok(aiAt > 0 && askAt > aiAt, '应包含 AiAnalyzePanel 与 AskBlock');
    const aiChunk = analysisCard.slice(aiAt, askAt);
    const askChunk = analysisCard.slice(askAt, askAt + 1500);
    assert.match(aiChunk, /onReloadDetail/);
    assert.match(askChunk, /onReloadDetail/);
  });
});

describe('⑤ 样式对齐已确认 demo', () => {
  it('工作区小节基于既有 token：路径换行 + 可整段选中复制；移动端单列；无硬编码 hex', () => {
    const marker = '/* 工作区（工作树模式）：嵌入事件概要卡';
    const start = css.indexOf(marker);
    assert.ok(start >= 0, '应存在工作区样式块');
    const end = css.indexOf('/* ── AI 分析卡的「分析结论」块', start);
    const block = css.slice(start, end > start ? end : start + 2500);
    assert.match(block, /\.gov-summary__workspace \{/);
    assert.match(block, /\.gov-workspace-field \{[^}]*grid-template-columns: 64px minmax\(0, 1fr\);/);
    assert.match(block, /\.gov-workspace-path \{[\s\S]*?overflow-wrap: anywhere; word-break: break-all;[\s\S]*?user-select: all;/);
    assert.match(block, /\.gov-workspace-commit__hash \{[\s\S]*?background: color-mix\(in srgb, var\(--ki-color-primary\) 10%, transparent\);/);
    assert.doesNotMatch(block, /#[0-9a-fA-F]{3,8}\b/, '工作区样式不得散落硬编码颜色');
    assert.match(css, /@media \(max-width: 640px\) \{[\s\S]*?\.gov-workspace-field \{ grid-template-columns: 1fr; gap: 2px; \}[\s\S]*?\.gov-workspace-commit__title \{ flex-basis: 100%; \}/);
  });
});
