/**
 * 文档可见性 UI（REQ-20261207-001 · S05）· **渲染 + 真值表**断言
 *
 * 为什么不用读源码的写法：本仓已踩过「源码契约类单测随重构失效」的坑（AGENTS.md），
 * 而这三处恰恰是行为契约：
 *   ① 三选一控件：默认/禁用态/自定义标题的渲染；
 *   ② `choiceFromOverride` / `visBadgeText` 的真值映射（与服务端 `fromVisibilityOverride` 同口径）；
 *   ③ 行内 `<select>` 的「跟随阶段」预览必须是**阶段档位**而不是有效档位
 *      （override 与阶段不同时，用有效档位会把选项标成相反的结果）。
 *
 * 运行：cd web && node --test test/doc-visibility-choice.test.mjs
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
const choiceMod = await vite.ssrLoadModule('/src/components/governance/DocVisibilityChoice.tsx');
const lineMod = await vite.ssrLoadModule('/src/components/governance/event-detail/DocLine.tsx');
after(async () => { await vite.close(); });

const { DocVisibilityChoice, choiceFromOverride, visBadgeText } = choiceMod;
const { DocLine } = lineMod;
const render = (el) => renderToStaticMarkup(el);

const choice = (props = {}) => render(React.createElement(DocVisibilityChoice, {
  value: 'stage',
  onChange: () => {},
  stageVisibility: 'hidden',
  stageName: '排查中',
  ...props,
}));

const docLine = (vis) => render(React.createElement(DocLine, {
  kind: 'doc',
  name: 'issue-list-merge.md',
  vis,
  canRemove: false,
  confirmRemove: false,
}));

describe('① choiceFromOverride（落库值 → 三选一）', () => {
  it('full → searchable / hidden → hidden / undefined → stage', () => {
    assert.equal(choiceFromOverride('full'), 'searchable');
    assert.equal(choiceFromOverride('hidden'), 'hidden');
    assert.equal(choiceFromOverride(undefined), 'stage');
  });
});

describe('② visBadgeText（档位 + 来源 → 徽标文案）', () => {
  it('override 显示「已指定」，阶段来源显示「跟随阶段」', () => {
    assert.equal(visBadgeText('full', 'override'), '已指定 · 可检索');
    assert.equal(visBadgeText('hidden', 'override'), '已指定 · 不可检索');
    assert.equal(visBadgeText('full', 'event-stage'), '跟随阶段 · 可检索');
    assert.equal(visBadgeText('hidden', 'event-stage'), '跟随阶段 · 不可检索');
  });

  it('fts-only 是阶段中间态：显示「仅全文可搜到」', () => {
    assert.equal(visBadgeText('fts-only', 'event-stage'), '跟随阶段 · 仅全文可搜到');
  });

  it('lifecycle / fallback / 未知来源不加前缀（不编一个说不清的标签）', () => {
    assert.equal(visBadgeText('full', 'lifecycle'), '可检索');
    assert.equal(visBadgeText('hidden', 'fallback'), '不可检索');
    assert.equal(visBadgeText('full', undefined), '可检索');
  });
});

describe('③ 三选一控件渲染', () => {
  it('三行选项 + 「跟随阶段」显示阶段名与阶段档位', () => {
    const html = choice();
    assert.match(html, /加入后的可见性/);
    assert.match(html, /当前：排查中 → 不可检索/);
    assert.match(html, /可检索/);
    assert.match(html, /不可检索/);
    // 用户界面不提供「仅全文」（Q1：那是阶段才有的中间态）
    assert.doesNotMatch(html, /仅全文/);
  });

  it('阶段未确定时不编值', () => {
    const html = choice({ stageVisibility: undefined, stageName: undefined });
    assert.match(html, /当前：阶段未确定/);
  });

  it('disabled 时渲染「保留（不改原文）」+ 原因，且没有单选项', () => {
    const html = choice({ disabled: true, disabledHint: '引用不会改变被引文档的可见性' });
    assert.match(html, /保留（不改原文）/);
    assert.match(html, /引用不会改变被引文档的可见性/);
    assert.doesNotMatch(html, /type="radio"/);
  });

  it('label 可被入口覆盖（上传弹窗应为「上传后的可见性」）', () => {
    assert.match(choice({ label: '上传后的可见性' }), /上传后的可见性/);
  });
});

describe('④ 行内改档下拉（DocLine）', () => {
  it('「跟随阶段」选项用阶段档位，不用有效档位', () => {
    // override=hidden（有效档位不可检索），阶段=full（语义+全文）
    const html = docLine({
      tone: 'hidden',
      text: '不可检索',
      stageText: '语义+全文',
      titleText: '已指定 · 不可检索',
      choice: 'hidden',
      onChange: () => {},
    });
    assert.match(html, /<select/);
    assert.match(html, /跟随阶段 · 语义\+全文/);
    assert.doesNotMatch(html, /跟随阶段 · 不可检索/);
  });

  it('没有 onChange 时保持纯展示徽标（参考卡 / 收口 / 只读）', () => {
    const html = docLine({ tone: 'hidden', text: '不可检索', titleText: '跟随阶段 · 不可检索' });
    assert.doesNotMatch(html, /<select/);
    assert.match(html, /跟随阶段 · 不可检索/);
  });
});
