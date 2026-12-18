/**
 * pending-delete-card.test.mjs —— AI 沉淀「待确认删除」卡片 · 渲染断言（B4 · P2）
 *
 * 为什么用渲染而不是读源码：这张卡是删除的**唯一入口**，锁源码文本只能保证「某句话还在」，
 * 锁不住「无权限时按钮该不该出现」「数据源文档该不该可勾选」这类行为。
 *
 * 覆盖：
 *  ① 空态不出现确认按钮；
 *  ② 跨库候选：标题计数、全选计数、来源库标记、逐篇理由；
 *  ③ 无权限：不渲染确认按钮，复选框 disabled，给出可执行提示；
 *  ④ 数据源文档不可勾选（计数不含它）且行内标注；
 *  ⑤ warnings / confirmRequired 必须可见；
 *  ⑥ 二次确认文案常显「回收站 · 7 天可恢复」。
 *
 * 运行：cd web && node --test test/pending-delete-card.test.mjs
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
const cardMod = await vite.ssrLoadModule('/src/components/governance/PendingDeleteCard.tsx');
const model = await vite.ssrLoadModule('/src/lib/pendingDeleteModel.ts');

const { PendingDeleteCard, PENDING_DELETE_CONFIRM_TEXT } = cardMod;
const { buildPendingDeleteTree, pendingDeleteKey, selectablePendingItems } = model;

after(async () => { await vite.close(); });

function render(props) {
  return renderToStaticMarkup(
    React.createElement(PendingDeleteCard, {
      items: [],
      canConfirm: true,
      onConfirm: () => {},
      ...props,
    }),
  );
}

const ITEMS = [
  { scope: 'kisearch-wiki', group: '事件沉淀/故障', name: '登录超时', reason: '已被新结论取代' },
  { scope: 'kisearch', group: '部署运维', name: '旧版手册', reason: '与当前实现冲突' },
  { scope: 'kisearch', group: '部署运维', name: '2.0 升级指南', reason: '内容重复' },
];

describe('PendingDeleteCard · 空态', () => {
  it('没有候选：只给说明，不出现确认按钮', () => {
    const html = render({ items: [] });
    assert.match(html, /当前没有待删除的文档/);
    assert.doesNotMatch(html, /删除所选/);
    // 空态不渲染任何危险按钮（aria-label「待确认删除」不算）
    assert.doesNotMatch(html, /ki-btn--danger/);
  });
});

describe('PendingDeleteCard · 跨库候选', () => {
  it('标题/全选计数正确，来源库与逐篇理由都渲染', () => {
    const html = render({ items: ITEMS });
    assert.match(html, /待确认删除 3 篇/);
    assert.match(html, /全选（3）/);
    assert.match(html, /删除所选 0 篇/);
    assert.match(html, /登录超时/);
    assert.match(html, /已被新结论取代/, '逐篇理由必须可见（用户要据此判断）');
    assert.match(html, /kisearch-wiki/, '跨库候选要标出来源库');
    assert.match(html, /事件沉淀\/故障/);
  });

  it('二次确认文案常显「回收站 / 7 天可恢复」', () => {
    const html = render({ items: ITEMS });
    assert.match(html, /回收站/);
    assert.match(html, /7 天内可恢复/);
    assert.match(PENDING_DELETE_CONFIRM_TEXT, /不会物理删除/);
  });
});

describe('PendingDeleteCard · 权限', () => {
  it('无权限：不渲染确认按钮，复选框 disabled 且有提示', () => {
    const html = render({ items: ITEMS, canConfirm: false });
    assert.match(html, /当前账号无权确认删除/);
    assert.doesNotMatch(html, /删除所选/);
    // 勾选框 disabled（而非仅靠 CSS 拦截点击）
    assert.match(html, /type="checkbox"[^>]*disabled/);
  });
});

describe('PendingDeleteCard · 数据源只读', () => {
  it('数据源文档不计入可勾选数，且行内标注', () => {
    const items = [
      ...ITEMS,
      { scope: 'kisearch', group: '数据源', name: '托管文档', reason: '外部同步', readOnly: true },
    ];
    const html = render({ items });
    assert.match(html, /全选（3）/, '可勾选只有 3 篇（数据源那篇排除）');
    assert.match(html, /数据源 · 外部同步/);
    assert.equal(selectablePendingItems(items).length, 3);
  });

  it('referencedOnly（只解绑）同样不可勾选', () => {
    const items = [{ ...ITEMS[0], referencedOnly: true }];
    assert.equal(selectablePendingItems(items).length, 0);
  });

  it('handEdited（wiki 已手改）只标注不禁止勾选，提示可见', () => {
    const items = [{ ...ITEMS[0], handEdited: true }];
    assert.equal(selectablePendingItems(items).length, 1, '仍需人工确认，不禁止勾选');
    const html = render({ items });
    assert.match(html, /wiki 已手改/);
  });
});

describe('PendingDeleteCard · 警告与强制确认', () => {
  it('warnings 与 confirmRequired 都要可见（不能静默）', () => {
    const html = render({
      items: ITEMS,
      warnings: ['理由缺少内容证据'],
      confirmRequired: true,
    });
    assert.match(html, /理由缺少内容证据/);
    assert.match(html, /该计划要求人工确认/);
  });
});

describe('pendingDeleteModel', () => {
  it('树按 scope → group → 文档分层，path 全局唯一', () => {
    const tree = buildPendingDeleteTree(ITEMS);
    assert.equal(tree.length, 2, '两个来源库 = 两个根');
    const paths = tree.flatMap((s) => s.children.flatMap((g) => g.children.map((f) => f.path)));
    assert.equal(new Set(paths).size, paths.length, '折叠键必须唯一');
    assert.equal(tree.reduce((n, s) => n + s.total, 0), 3);
  });

  it('勾选键含 scope（同名跨库不串）', () => {
    assert.notEqual(
      pendingDeleteKey({ scope: 'a', group: 'g', name: 'n' }),
      pendingDeleteKey({ scope: 'b', group: 'g', name: 'n' }),
    );
  });
});
