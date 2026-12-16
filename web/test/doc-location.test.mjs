/**
 * 抽屉头部「在知识目录中定位」入口单测（REQ-20261211-001）
 *
 * 锁住四条不变量：
 *   1) 链接与浏览页深链接同一契约：`/browse?scope=..&group=..&relation=..[&member=..]`；
 *   2) 视图模式必须带 `member`（来源库），否则同名多库会 409；
 *   3) 不可定位的场景一律不给链接：根散文件（`__root__`）、空 group、缺 scope / module；
 *   4) 接线守卫：抽屉头部用的是本模块的链接（不是手拼），回收站显式关闭入口。
 *
 * 运行：cd web && npm run test
 */
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';

const webRoot = fileURLToPath(new URL('..', import.meta.url));
const vite = await createServer({
  configFile: path.join(webRoot, 'vite.config.ts'),
  root: webRoot,
  server: { middlewareMode: true },
  appType: 'custom',
  logLevel: 'silent',
});
const { canLocateDoc, docLocationHref, docDirectoryHref } = await vite.ssrLoadModule('/src/lib/docLocation.ts');
after(async () => vite.close());

const target = (over = {}) => ({
  scope: 'monitor-memory',
  group: '专题记忆/UnifyQuery查询',
  module: 'interval 双身份与 without_time 数值等价性',
  ...over,
});

describe('canLocateDoc', () => {
  it('scope + group + module 齐备时可定位', () => {
    assert.equal(canLocateDoc(target()), true);
  });

  it('根散文件（__root__）没有路径段，不可定位', () => {
    assert.equal(canLocateDoc(target({ group: '__root__' })), false);
  });

  it('缺 group / group 为空串不可定位', () => {
    assert.equal(canLocateDoc(target({ group: undefined })), false);
    assert.equal(canLocateDoc(target({ group: '' })), false);
  });

  it('缺 scope 或 module 不可定位', () => {
    assert.equal(canLocateDoc(target({ scope: '' })), false);
    assert.equal(canLocateDoc(target({ module: '' })), false);
  });

  it('null / undefined 不抛错', () => {
    assert.equal(canLocateDoc(null), false);
    assert.equal(canLocateDoc(undefined), false);
  });
});

describe('docLocationHref', () => {
  it('产出 /browse 深链接，三参齐备', () => {
    const href = docLocationHref(target());
    assert.ok(href && href.startsWith('/browse?'));
    const params = new URLSearchParams(href.slice('/browse?'.length));
    assert.equal(params.get('scope'), 'monitor-memory');
    assert.equal(params.get('group'), '专题记忆/UnifyQuery查询');
    assert.equal(params.get('relation'), 'interval 双身份与 without_time 数值等价性');
    assert.equal(params.get('member'), null);
  });

  it('视图模式带上来源库 member', () => {
    const href = docLocationHref(target({ scope: 'kisearch-view', member: 'monitor-memory' }));
    const params = new URLSearchParams(href.slice('/browse?'.length));
    assert.equal(params.get('scope'), 'kisearch-view');
    assert.equal(params.get('member'), 'monitor-memory');
  });

  it('特殊字符经 URL 编码后可原样解析回来', () => {
    const group = 'a&b / c=d / 100% 覆盖率';
    const href = docLocationHref(target({ group, module: 'x?y#z' }));
    const params = new URLSearchParams(href.slice('/browse?'.length));
    assert.equal(params.get('group'), group);
    assert.equal(params.get('relation'), 'x?y#z');
  });

  it('不可定位时返回 null（调用方退回纯文本）', () => {
    assert.equal(docLocationHref(target({ group: '__root__' })), null);
    assert.equal(docLocationHref(target({ group: undefined })), null);
    assert.equal(docLocationHref(null), null);
  });
});

describe('docDirectoryHref（视图感知）', () => {
  const paramsOf = (href) => new URLSearchParams(href.slice('/browse?'.length));

  it('浏览页 / 对话形态：scope 已是视图名，group 补成树路径', () => {
    const href = docDirectoryHref(target({ scope: 'kisearch-view', member: 'monitor-memory' }));
    const params = paramsOf(href);
    assert.equal(params.get('scope'), 'kisearch-view');
    assert.equal(params.get('member'), 'monitor-memory');
    assert.equal(params.get('group'), 'monitor-memory/专题记忆/UnifyQuery查询');
  });

  it('治理页 / 检索页形态：scope 是真实库，靠 navigationScope 停回视图', () => {
    const href = docDirectoryHref(target({ navigationScope: 'kisearch-view' }));
    const params = paramsOf(href);
    assert.equal(params.get('scope'), 'kisearch-view');
    assert.equal(params.get('member'), 'monitor-memory');
    assert.equal(params.get('group'), 'monitor-memory/专题记忆/UnifyQuery查询');
  });

  it('单库模式（navigationScope 缺省或与 scope 相同）不补前缀、不带 member', () => {
    for (const href of [docDirectoryHref(target()), docDirectoryHref(target({ navigationScope: 'monitor-memory' }))]) {
      const params = paramsOf(href);
      assert.equal(params.get('scope'), 'monitor-memory');
      assert.equal(params.get('member'), null);
      assert.equal(params.get('group'), '专题记忆/UnifyQuery查询');
    }
  });

  it('视图下的根散文件落到裸库名节点（不是 库/__root__）', () => {
    const href = docDirectoryHref(target({ scope: 'kisearch-view', member: 'monitor-memory', group: '__root__' }));
    assert.equal(paramsOf(href).get('group'), 'monitor-memory');
  });

  it('已是树路径的 group 不重复补前缀（老数据幂等）', () => {
    const href = docDirectoryHref(target({
      navigationScope: 'kisearch-view',
      group: 'monitor-memory/专题记忆/UnifyQuery查询',
    }));
    assert.equal(paramsOf(href).get('group'), 'monitor-memory/专题记忆/UnifyQuery查询');
  });

  it('不可定位时返回 null', () => {
    assert.equal(docDirectoryHref(target({ group: '' })), null);
    assert.equal(docDirectoryHref(null), null);
  });
});

describe('接线守卫', () => {
  it('抽屉头部复用本模块的 href，且带可点样式与焦点可达', async () => {
    const source = await readFile(path.join(webRoot, 'src/components/ModuleDrawer.tsx'), 'utf8');
    assert.match(source, /docDirectoryHref\(/);
    assert.match(source, /navigationScope/);
    assert.match(source, /ki-drawer__path--link/);
    assert.match(source, /在知识目录中定位此文档/);
    assert.match(source, /showDirectoryLink/);
  });

  it('视图上下文由页面传 navigationScope（缺了就会切库）', async () => {
    for (const file of ['src/pages/EventsPage.tsx', 'src/pages/LifecyclePage.tsx', 'src/pages/SearchPage.tsx']) {
      const source = await readFile(path.join(webRoot, file), 'utf8');
      const expected = file.endsWith('EventsPage.tsx')
        ? /navigationScope=\{cacheScope \?\? undefined\}/ // 事件页：单库/视图用 cacheScope，多库聚合不传
        : /navigationScope=\{scope\}/;
      assert.match(source, expected, `${file} 未传 navigationScope`);
    }
  });

  it('回收站显式关闭定位入口（文档已从 KB 摘除）', async () => {
    const source = await readFile(path.join(webRoot, 'src/pages/TrashPage.tsx'), 'utf8');
    assert.match(source, /showDirectoryLink=\{false\}/);
  });
});
