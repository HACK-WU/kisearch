/**
 * context-preview-card.test.mjs —— 记忆页「上下文预览」分段 · 结构断言
 *
 * 2026-12-25：上下文注入预览自「AI 资源」迁至「记忆」页「上下文预览」分段，AI 资源号位回退为 ④ 模型配置。
 * 锁五件事：
 *  ① AI 资源分区：③ 关联知识库 → ④ 模型配置（不再有 ⑤ / ContextPreviewCard）；
 *  ② 卡头**不含**「与 CodeBuddy SessionStart / PreCompact 实际注入的文本同源（只读）」那一行；
 *  ③ 组件存在关键元素：标题「上下文预览」/ 当前库徽标 / 渲染后的 Markdown 预览（MarkdownPreview，非 <pre> 源码）/ 复制按钮；
 *  ④ 只读账号下：查看与复制仍可用（提示文案存在，不提示禁用）；
 *  ⑤ 空块与失败态文案、视图空态文案存在。
 *
 * 运行：cd web && node --test test/context-preview-card.test.mjs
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
const { MemoryContextPreview } = await vite.ssrLoadModule('/src/components/memory/MemoryContextPreview.tsx');
const cardSrc = fs.readFileSync(path.join(webRoot, 'src/components/memory/MemoryContextPreview.tsx'), 'utf-8');
const layerSrc = fs.readFileSync(path.join(webRoot, 'src/chat/PromptConfigLayer.tsx'), 'utf-8');
const apiSrc = fs.readFileSync(path.join(webRoot, 'src/api/aiResourcesApi.ts'), 'utf-8');

after(async () => { await vite.close(); });

function render(props = {}) {
  return renderToStaticMarkup(React.createElement(MemoryContextPreview, {
    scope: 'kisearch',
    isView: false,
    readOnly: false,
    ...props,
  }));
}

describe('AI 资源分区 · 号位顺序（上下文预览迁出后）', () => {
  it('③ 关联知识库 → ④ 模型配置；不再渲染上下文预览卡', () => {
    const iLinks = layerSrc.indexOf('③ 关联知识库');
    const iModel = layerSrc.indexOf('④ 模型配置');
    assert.ok(iLinks > 0, '缺少 ③ 关联知识库');
    assert.ok(iModel > iLinks, '④ 模型配置必须排在 ③ 之后');
    assert.doesNotMatch(layerSrc, /<ContextPreviewCard/, 'AI 资源页不再渲染上下文预览卡');
  });

  it('模型配置标题是「④ 模型配置」，旧「⑤ 模型配置」标题不存在', () => {
    assert.match(layerSrc, /id="arModelTitle">④ 模型配置</);
    assert.doesNotMatch(layerSrc, /id="arModelTitle">⑤ 模型配置</);
  });
});

describe('卡头不含旧「同源」说明行', () => {
  it('PromptConfigLayer 与 ContextPreviewCard 都不出现该行原文', () => {
    const forbidden = '与 CodeBuddy SessionStart / PreCompact 实际注入的文本同源（只读）';
    assert.ok(!layerSrc.includes(forbidden), 'PromptConfigLayer 不得再含该说明行');
    assert.ok(!cardSrc.includes(forbidden), 'ContextPreviewCard 不得含该说明行');
  });

  it('渲染结果也不含「同源（只读）」文案', () => {
    const html = render();
    assert.doesNotMatch(html, /同源（只读）/);
  });
});

describe('MemoryContextPreview · 结构', () => {
  it('标题是「上下文预览」并展示当前库', () => {
    const html = render();
    assert.match(html, /上下文预览/);
    assert.match(html, /kisearch/);
  });

  it('渲染结果含预览区 / 复制按钮（加载态下 pre 尚未出现）', () => {
    const html = render();
    assert.match(html, /aria-labelledby="memCtxPreviewTitle"/);
    assert.match(html, /复制注入文本|加载中/);
  });

  it('组件源码含 MarkdownPreview 渲染（不是 <pre> 源码）、复制按钮、空块与失败态文案', () => {
    assert.match(cardSrc, /<MarkdownPreview\s+text=\{block\}/, '必须用 MarkdownPreview 渲染成 Markdown');
    assert.doesNotMatch(cardSrc, /<pre[\s>]/, '不得用 <pre> 直出 Markdown 源码');
    assert.match(cardSrc, /复制注入文本/);
    assert.match(cardSrc, /当前库暂无可注入内容/);
    assert.match(cardSrc, /加载失败/);
  });

  it('MarkdownPreview 把 "## 项目规则" 渲染为 <h2> 标签（不是原始源码文本）', async () => {
    const { MarkdownPreview } = await vite.ssrLoadModule('/src/components/MarkdownPreview.tsx');
    const html = renderToStaticMarkup(React.createElement(MarkdownPreview, { text: '## 项目规则\n\n- 规则一\n' }));
    assert.match(html, /<h2[^>]*>项目规则<\/h2>/, '标题应渲染成 <h2>');
    assert.match(html, /<li[^>]*>规则一<\/li>/, '列表项应渲染成 <li>');
    assert.doesNotMatch(html, /## 项目规则/, '不应出现 Markdown 源码字面量');
  });

  it('只读账号下：解释文案出现，但不把复制按钮置为 disabled（读操作）', () => {
    const readOnlyHtml = render({ readOnly: true });
    assert.match(readOnlyHtml, /只读账号可查看与复制/);
    assert.doesNotMatch(cardSrc, /disabled=\{readOnly/);
  });

  it('跟随顶栏 scope（不使用 ScopeMultiPicker 在卡内切库）', () => {
    assert.doesNotMatch(cardSrc, /ScopeMultiPicker/);
    assert.doesNotMatch(cardSrc, /from '@\/components\/ScopeSelect'/);
  });

  it('视图（只读聚合）显示空态并引导切物理库', () => {
    const html = render({ isView: true, onSwitchPhysical: () => {} });
    assert.match(html, /知识视图没有上下文预览/);
    assert.match(html, /切换到物理库/);
    assert.doesNotMatch(html, /复制注入文本/);
  });

  it('展示上下文字数：charCount = block.length，渲染「共 N 字」徽标，空态不显示', () => {
    assert.match(cardSrc, /const charCount = block\.length/);
    assert.match(cardSrc, /共 \{charCount\.toLocaleString\('en-US'\)\} 字/);
    assert.match(cardSrc, /charCount.*toLocaleString/s);
    // 空块态（isEmpty）不渲染字数徽标（与设计 §3.3「空/加载/错误态不显示」一致）
    assert.match(cardSrc, /!loading && !error && data !== null && !isEmpty/);
  });

  it('提示文案含「最近 24 小时更新的事件」（第五块已接入说明行）', () => {
    assert.match(cardSrc, /最近 24 小时更新的事件/);
  });

  it('提示文案与视图空态说明含首块「当前知识库」', () => {
    assert.match(cardSrc, /当前知识库 → 规则 → 关联知识库/);
    assert.match(cardSrc, /上下文按物理库装配（当前知识库 → 规则/);
  });
});

describe('aiResourcesApi · 预览封装', () => {
  it('getContextPreview 存在并请求 /api/ai-resources/context-preview', () => {
    assert.match(apiSrc, /export function getContextPreview/);
    assert.match(apiSrc, /\/api\/ai-resources\/context-preview/);
  });
});
