/**
 * ai-resources-panel.test.mjs —— 「AI 资源」面板 · 渲染断言（2026-12-14）
 *
 * 锁四件事：
 *  ① 两张卡都在（① 代码目录 / ② 关联资源目录），并明确标注资源数据是前端预览；
 *  ② 空态有引导文案，不渲染空白表格；
 *  ③ 只读账号：面板内**所有**按钮 disabled（不是只靠 CSS）；
 *  ④ 描述徽标：已有知识库副本的行显示「已生成」，未生成的行显示「未生成」。
 *
 * 运行：cd web && node --test test/ai-resources-panel.test.mjs
 */
import assert from 'node:assert/strict';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
import fs from 'node:fs';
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
const { AiResourcesPanel } = await vite.ssrLoadModule('/src/chat/AiResourcesPanel.tsx');
const panelSrc = fs.readFileSync(path.join(webRoot, 'src/chat/AiResourcesPanel.tsx'), 'utf-8');

after(async () => { await vite.close(); });

const noop = () => {};

function render(props = {}) {
  return renderToStaticMarkup(React.createElement(AiResourcesPanel, {
    readOnly: false,
    rows: [{ scope: 'kisearch-memory', dir: '/root/knowledge-indexer' }],
    scopes: [],
    badge: { text: '已配置', cls: ' ki-chat-cfg__badge--ok' },
    onPickScope: noop,
    onDirChange: noop,
    onDirBlur: noop,
    onRemove: noop,
    onAdd: noop,
    resources: [],
    onAddResource: () => null,
    onRemoveResource: noop,
    ...props,
  }));
}

describe('AiResourcesPanel · 结构与状态', () => {
  it('两张卡都在；描述、AI 生成、git 同步都已接真实数据', () => {
    const html = render();
    assert.match(html, /① 代码目录（按 scope 映射）/);
    assert.match(html, /② 关联资源目录/);
    assert.match(html, /描述 \/ AI 生成 \/ git 同步均已接入/);
    assert.match(html, /KIAGENTS\.md/);
  });

  it('关联资源行显示「所属库 + 资源名」，且描述列可编辑', () => {
    const html = render({ resources: [{ scope: 'kisearch-memory', name: 'api-docs', dir: '/root/api-docs' }] });
    assert.match(html, /kisearch-memory/);
    assert.match(html, /api-docs/);
    assert.match(html, /aria-label="编辑 api-docs 的描述"/);
  });

  it('空态给引导文案，不渲染空表头之外的空白', () => {
    const html = render({ rows: [] });
    assert.match(html, /还没有配置任何代码目录/);
    assert.match(html, /未映射的库不会兜底读取/);
  });

  it('只读账号：面板内所有按钮 disabled', () => {
    const html = render({ readOnly: true });
    const buttons = html.match(/<button[^>]*>/g) ?? [];
    assert.ok(buttons.length > 0, '只读态也应有可查看的行（按钮存在但禁用）');
    assert.ok(buttons.every((b) => b.includes('disabled')), `存在未禁用的按钮：${buttons.find((b) => !b.includes('disabled'))}`);
  });

  it('描述徽标：SSR 未预取时显示「未生成」（真实状态由客户端拉取后更新）', () => {
    const html = render();
    assert.match(html, /未生成/);
    assert.doesNotMatch(html, /已生成/);
  });

  it('每行有只读预览入口；描述列用缩略文本而不是「已生成」', () => {
    const html = render();
    assert.match(html, /aria-label="预览 kisearch-memory 的描述"/, '缺少预览按钮');
    assert.match(html, /aria-label="预览 kisearch-memory 的描述"[^>]*disabled/, '没有描述时预览应禁用');
    // 缩略文本 + 只读弹框（SSR 无数据时渲染不出文本，锁源码契约）
    assert.match(panelSrc, /ar-desc__snippet/, '描述列应渲染缩略文本按钮');
    assert.match(panelSrc, /ar-preview__body/, '预览弹框需要独立正文容器');
    assert.doesNotMatch(panelSrc, /descBadge/, '旧的「已生成」徽标已移除');
    // 抽屉内的预览是**切换**（不跳弹框，编辑按钮不能被挡住）
    assert.match(panelSrc, /toggleDrawerPreview/, '抽屉必须提供预览切换入口');
    assert.match(panelSrc, /drawerPreviewing/, '抽屉需要区分编辑/预览两种正文渲染');
    assert.match(panelSrc, /ar-preview__body ki-markdown/, '抽屉预览必须渲染 markdown，而不是原文');
  });

  it('行内操作按类型禁用：未加载状态 / 普通目录的同步按钮不可用', () => {
    const html = render({ rows: [{ scope: 'monitor', dir: '/root/monitor' }] });
    // 未加载（SSR 不跑 effect）或普通目录：sync / plan 两个按钮 disabled，编辑与移除仍可用
    const disabledCount = (html.match(/disabled/g) ?? []).length;
    assert.ok(disabledCount >= 2, '普通目录的同步与计划应禁用');
  });

  it('图标说明走 IconTip：不再用原生 title，按钮保留 aria-label 与 aria-describedby', () => {
    const html = render({ resources: [{ scope: 'kisearch-memory', name: 'api-docs', dir: '/root/api-docs' }] });
    assert.match(html, /ki-tip-trigger/, '操作按钮应包在 IconTip 锚点里');
    for (const label of ['立即同步', '同步计划', '移除映射', '移除资源']) {
      assert.ok(html.includes(`aria-label="${label}"`), `缺少 ${label} 的 aria-label`);
      assert.equal(html.includes(`title="${label}"`), false, `${label} 不应再有原生 title`);
    }
    assert.equal(html.includes('title="编辑描述"'), false, '编辑按钮不应再有原生 title');
    assert.match(html, /aria-describedby/, '触发按钮需要 aria-describedby 关联浮层');
  });

  it('同步必须先过确认：图标不直接调 syncNow；改分支走两步提交', () => {
    assert.match(panelSrc, /setSyncConfirm\(descKey\('dir', row\.scope\)\)/, '行内同步按钮应打开确认态');
    assert.match(panelSrc, /setSyncConfirm\(descKey\('res', res\.scope, res\.name\)\)/, '资源行同步按钮应打开确认态');
    assert.match(panelSrc, /setPlanSyncConfirm\(true\)/, '计划页脚「立即同步」应打开确认条');
    assert.doesNotMatch(panelSrc, /onClick=\{\(\) => syncNow\(/, '按钮不得绕过确认直接同步');
    assert.match(panelSrc, /switchDirSyncBranch\(t\.scope, t\.dir, target\)/, '改分支必须先切分支');
    assert.match(panelSrc, /分支已切换至/, '两步提交失败要有明确文案');
  });

  it('定时开启时同步列显示上次同步时间；未开启不显示（2026-12-17）', () => {
    // 副行条件必须是 schedule?.enabled && !syncing：
    // 未开启定时的行显示上次时间会造成"它在自动同步"的错觉
    assert.match(panelSrc, /schedule\?\.enabled && !meta\.syncing/, '上次同步副行只在定时开启且非同步中时出现');
    assert.match(panelSrc, /上次 \$\{formatShortTime\(meta\.lastSync\.at\)\}/, '副行显示上次同步时间（当天时分、跨天带日期）');
    assert.match(panelSrc, /尚未同步/, '定时开启但从未同步要明说，不留空白');
    // tooltip 给完整时刻（复用 datasourceSchedule 的 formatDateTime，不另写格式化）
    assert.match(panelSrc, /上次同步 \$\{formatDateTime\(meta\.lastSync\.at\)\}/, 'title 应含完整上次同步时间');
    assert.match(panelSrc, /ar-sync__sub/, '副行需要独立样式类');
    const css = fs.readFileSync(path.join(webRoot, 'src/styles/ai-resources.css'), 'utf-8');
    assert.match(css, /\.ar-sync__sub\b/, '样式表缺 .ar-sync__sub');
    // 同步列加宽到能容纳「上次 14:32」；目录列缩权重（2fr→1.3fr）消除类型列前的大片留白
    assert.match(css, /grid-template-columns: minmax\(120px, 1fr\) minmax\(120px, 1\.3fr\) 88px 112px/, '列模板未按 2026-12-17 调整');
    // ★ 每行是独立 grid：fit-content/max-content 会按各行内容算宽，行间列错位（首版翻车）
    assert.doesNotMatch(css, /\.ar-table__row\s*\{[^}]*fit-content/, '行间独立 grid 禁用 fit-content 列宽');
  });
});
