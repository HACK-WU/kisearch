/**
 * doc-search-shared.test.mjs —— 文档搜索公共化的源码契约
 *
 * 2026-12-09：浏览页 / 分类页 / 事件弹窗 / 阅读器四套搜索统一到
 * `useDocSearchResult`（/api/doc/list?q=，名称 + Group 路径 + 视图展开）与
 * `DocSearchList`（名称 / Group 路径分区壳）。
 *
 * 不渲染 React（无 jsdom），按仓库既有做法锁源码入口，防止某个页面又写回自己的搜索。
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const webRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(webRoot, rel), 'utf-8');

const hook = read('src/lib/docSearch.ts');
const list = read('src/components/DocSearchList.tsx');
const browse = read('src/pages/BrowsePage.tsx');
const picker = read('src/components/governance/DocPickerModal.tsx');
const reader = read('src/components/ReaderLinkComposer.tsx');
const lifecycle = read('src/pages/LifecyclePage.tsx');

describe('公共 hook：唯一数据源与视图归一', () => {
  it('走 /api/doc/list（getDocList），并归一视图 buckets', () => {
    assert.match(hook, /getDocList/);
    assert.match(hook, /normalizeDocData/);
    assert.match(hook, /splitSearchDocs/);
    assert.match(hook, /hasSearchTerm/);
  });

  it('去重键含来源库 + 真实 Group（rawGroup）', () => {
    assert.match(hook, /doc\.scope \?\? ''/);
    assert.match(hook, /doc\.rawGroup \?\? doc\.group/);
  });

  it('空查询可显式开启（弹窗打开即列候选）', () => {
    assert.match(hook, /options\.enabled \?\?/);
    assert.match(hook, /debounceMs/);
  });
});

describe('公共列表壳：名称 / Group 路径分区', () => {
  it('默认分区标题与 limit 总上限', () => {
    assert.match(list, /名称命中/);
    assert.match(list, /Group 路径命中/);
    assert.match(list, /const cap = limit && limit > 0/);
  });

  it('行由宿主渲染（浏览页按钮 / 弹窗复选框 / 阅读器紧凑行）', () => {
    assert.match(list, /renderRow/);
    assert.match(list, /emptyHint/);
  });
});

describe('四个消费方都复用公共入口', () => {
  it('浏览页：useDocSearchResult + DocSearchList', () => {
    assert.match(browse, /useDocSearchResult\(scope, searchQ/);
    assert.match(browse, /<DocSearchList/);
    assert.match(browse, /Group 路径命中/);
  });

  it('事件弹窗：顶部 scope 搜索 + withVisibility + 跨库 sourceScope', () => {
    assert.match(picker, /useDocSearchResult\(searchScope, q/);
    assert.match(picker, /withVisibility: true/);
    assert.match(picker, /crossLibrary/);
  });

  it('事件弹窗：候选区固定高度，搜索态切换不跳', () => {
    assert.match(picker, /gov-cand-list--doc-picker/);
    const css = read('src/styles/governance.css');
    assert.match(css, /\.gov-cand-list--doc-picker \{ height: 260px; max-height: 260px; \}/);
  });

  it('阅读器：搜索仍走全视图（scope），不是成员库', () => {
    assert.match(reader, /useDocSearchResult\(scope, searchQ/);
  });

  it('分类页：占位文案与匹配口径一致（Group 路径）', () => {
    assert.match(lifecycle, /搜索文档名 \/ Group 路径/);
  });
});
