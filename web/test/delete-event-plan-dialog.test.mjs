/**
 * 删除事件的逐篇计划弹窗（REQ-20261207-001 · Q5）· **渲染断言**
 *
 * 锁的是三件行为契约：
 *   ① 分组按「来源 × 动作」交叉（members 与 refs 各自可能 retain / trash / unlink），
 *      不能把 refs 整体当成「仅解除引用」—— 早先一版就这么重复渲染过两行；
 *   ② 空组不渲染、空计划只显示一句说明；
 *   ③ 底部三计数与 warnings 必须出现（用户据此判断"删这个事件会连带删哪些文档"）。
 *
 * 运行：cd web && node --test test/delete-event-plan-dialog.test.mjs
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
const { DeleteEventPlanDialog } = await vite.ssrLoadModule('/src/components/governance/DeleteEventPlanDialog.tsx');
after(async () => { await vite.close(); });

const render = (plan) => renderToStaticMarkup(React.createElement(DeleteEventPlanDialog, {
  plan,
  busy: false,
  onCancel: () => {},
  onConfirm: () => {},
}));

const item = (name, action, extra = {}) => ({
  group: 'wiki',
  name,
  visibility: action === 'retain' ? 'full' : 'hidden',
  visibilitySource: 'event-stage',
  action,
  reason: action === 'retain' ? '当前阶段可检索' : action === 'trash' ? '跟随阶段不可检索' : '引用不改变原文',
  ...extra,
});

/** 组标题 + 篇数（SSR 结构：<div class="gov-delplan__group-head">标题<span class="gov-delplan__count">N 篇</span>） */
const groupHead = (title, count) => new RegExp(
  `gov-delplan__group-head">${title}<span class="gov-delplan__count">${count} 篇`,
);

describe('① 分组按「来源 × 动作」交叉', () => {
  const plan = {
    event: { id: 'evt_1', shortId: 7, title: '登录页白屏' },
    closed: true,
    members: [item('a.md', 'retain'), item('b.md', 'trash')],
    refs: [
      item('c.md', 'retain', { group: 'refs' }),
      item('d.md', 'trash', { group: 'refs' }),
      item('e.md', 'unlink', { group: 'refs' }),
    ],
    summary: { retain: 2, trash: 2, unlink: 1, failed: 0 },
    warnings: ['1 篇文档还被其他事件引用，删除后那些引用会失效'],
  };

  it('五个组各自渲染，标题与篇数正确', () => {
    const html = render(plan);
    assert.match(html, groupHead('保留', 1));
    assert.match(html, groupHead('进回收站', 1));
    assert.match(html, groupHead('参考文档 · 转为普通文档', 1));
    assert.match(html, groupHead('参考文档 · 进回收站', 1));
    assert.match(html, groupHead('仅解除引用', 1));
  });

  it('保留的参考文档不会再被渲染成「仅解除引用」', () => {
    const html = render(plan);
    const unlinkAt = html.indexOf('gov-delplan__group-head">仅解除引用');
    assert.ok(unlinkAt >= 0);
    // 仅解除引用组里只有 e.md（该组可能是最后一组，没有下一个组头）
    const nextAt = html.indexOf('gov-delplan__group-head', unlinkAt + 1);
    const block = nextAt > 0 ? html.slice(unlinkAt, nextAt) : html.slice(unlinkAt);
    assert.match(block, /e\.md/);
    assert.doesNotMatch(block, /c\.md/);
  });

  it('底部三计数 + warnings 必须出现', () => {
    const html = render(plan);
    assert.match(html, /保留 2 · 进回收站 2 · 仅解除引用 1/);
    assert.match(html, /1 篇文档还被其他事件引用/);
    assert.match(html, /确认删除/);
  });
});

describe('② 空组与空计划', () => {
  it('没有 refs 时不渲染「仅解除引用」等参考组', () => {
    const html = render({
      event: { id: 'evt_2', shortId: 8, title: '只有一个成员' },
      closed: true,
      members: [item('a.md', 'trash')],
      refs: [],
      summary: { retain: 0, trash: 1, unlink: 0, failed: 0 },
      warnings: [],
    });
    assert.match(html, groupHead('进回收站', 1));
    assert.doesNotMatch(html, /仅解除引用/);
    assert.doesNotMatch(html, /参考文档 · 进回收站/);
  });

  it('空计划只给一句说明', () => {
    const html = render({
      event: { id: 'evt_3', shortId: 9, title: '没有文档' },
      closed: true,
      members: [],
      refs: [],
      summary: { retain: 0, trash: 0, unlink: 0, failed: 0 },
      warnings: [],
    });
    assert.match(html, /这个事件没有需要处理的文档/);
    assert.doesNotMatch(html, /gov-delplan__group/);
  });
});

describe('③ 转屏蔽分组与计数（REQ-20261223-001）', () => {
  it('members / refs 的 block 各自成组，底部计数含转屏蔽且不混入「保留」组', () => {
    const html = render({
      event: { id: 'evt_b1', shortId: 11, title: '含转屏蔽事件' },
      closed: true,
      members: [
        item('keep.md', 'retain'),
        item('blk1.md', 'block', { visibilitySource: 'override', reason: '已指定为不可检索且数据源托管不搬回收站，转屏蔽黑名单' }),
      ],
      refs: [
        item('blk2.md', 'block', { group: 'refs', visibilitySource: 'override', reason: '本事件上传且已指定不可检索，受限不搬回收站，转屏蔽黑名单' }),
      ],
      summary: { retain: 1, trash: 0, unlink: 0, block: 2, failed: 0 },
      warnings: ['1 篇转屏蔽文档仍被其他事件引用'],
    });

    assert.match(html, groupHead('转屏蔽', 1));
    assert.match(html, groupHead('参考文档 · 转屏蔽', 1));
    assert.match(html, /保留 1 · 进回收站 0 · 转屏蔽 2/);
    assert.match(html, /黑名单/);
    assert.match(html, /blk1\.md/);
    assert.match(html, /blk2\.md/);
    // 转屏蔽项不能被渲染进「保留」组（保留组里只有 keep.md）
    const keepAt = html.indexOf('gov-delplan__group-head">保留<');
    const nextGroupAt = html.indexOf('gov-delplan__group-head', keepAt + 1);
    const keepSection = html.slice(keepAt, nextGroupAt);
    assert.match(keepSection, /keep\.md/);
    assert.doesNotMatch(keepSection, /blk1\.md/);
  });

  it('兼容旧 daemon summary 无 block 字段：不出现 NaN、空计划不误判非空', () => {
    const htmlEmpty = render({
      event: { id: 'evt_b2', shortId: 12, title: '旧后端空计划' },
      closed: true,
      members: [],
      refs: [],
      summary: { retain: 0, trash: 0, unlink: 0, failed: 0 },
      warnings: [],
    });
    assert.match(htmlEmpty, /这个事件没有需要处理的文档/);
    assert.doesNotMatch(htmlEmpty, /NaN/);

    const htmlLegacy = render({
      event: { id: 'evt_b3', shortId: 13, title: '旧后端非空计划' },
      closed: true,
      members: [item('a.md', 'trash')],
      refs: [],
      summary: { retain: 0, trash: 1, unlink: 0, failed: 0 },
      warnings: [],
    });
    assert.doesNotMatch(htmlLegacy, /NaN/);
    assert.doesNotMatch(htmlLegacy, /转屏蔽/);
  });
});
