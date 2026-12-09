/**
 * doc-search.test.ts —— 文档搜索的唯一匹配口径（名称 / Group 路径 / 导入源路径）。
 *
 * 背景（2026-12-09）：浏览页 `/api/doc/list?q=` 支持名称 + 逻辑路径，分类页只比
 * `rel.text`，事件弹窗只比 `name || group`。同一个关键词在三个入口结果不同。
 * 本测试锁住公共 `searchDocsInScope` 的口径，三个入口都复用它。
 *
 * 运行：env -u NODE_OPTIONS -u BASH_ENV npx jiti test/doc-search.test.ts
 */

import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

import { registerTestScope, cleanupTestConfig } from './test-config.js';
import { initScope } from '../src/lib/store.js';
import { getKbDir } from '../src/lib/scope.js';
import { executeSyncRelation } from '../src/sync-relation.js';
import { docSearchKey, searchDocsInScope } from '../src/lib/doc-search.js';

const scope = `doc-search-${Date.now()}`;
const GROUP = '接口信息/故障分析';
const DOC = 'bk-incident create_task 创建故障事件任务接口';
const GROUP2 = 'wiki/API接口文档';
const DOC2 = 'API认证与授权';

after(() => {
  const dir = getKbDir(scope);
  if (fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
  cleanupTestConfig();
});

describe('searchDocsInScope：名称 / Group 路径同一口径', { timeout: 120_000 }, () => {
  it('准备：两个 Group 各一篇（其中一篇带 sourcePath）', async () => {
    registerTestScope(scope);
    initScope(scope);
    const a = await executeSyncRelation({
      scope,
      group: GROUP,
      relation: DOC,
      moduleInfo: '# doc',
      vector: false,
    });
    const b = await executeSyncRelation({
      scope,
      group: GROUP2,
      relation: DOC2,
      moduleInfo: '# api',
      vector: false,
      sourcePath: 'API接口文档/API认证与授权.md',
    });
    assert.equal(a.ok, true, a.ok ? '' : a.error);
    assert.equal(b.ok, true, b.ok ? '' : b.error);
  });

  it('文档名命中 → matchedBy=name', () => {
    const hits = searchDocsInScope(scope, '创建故障事件任务接口');
    assert.equal(hits.length, 1);
    assert.equal(hits[0].name, DOC);
    assert.equal(hits[0].scope, scope);
    assert.equal(hits[0].matchedBy, 'name');
    assert.equal(hits[0].logicalPath, `${GROUP}/${DOC}`);
  });

  it('只输 Group 片段也能命中 → matchedBy=path', () => {
    const hits = searchDocsInScope(scope, '故障分析');
    assert.equal(hits.length, 1);
    assert.equal(hits[0].name, DOC);
    assert.equal(hits[0].matchedBy, 'path');
  });

  it('Group/文件名路径命中（含 sourcePath 重叠合并）', () => {
    const hits = searchDocsInScope(scope, 'wiki/API接口文档/API认证');
    assert.equal(hits.length, 1);
    assert.equal(hits[0].name, DOC2);
    assert.equal(hits[0].matchedBy, 'path');
    // 最长重叠合并：不能出现 wiki/API接口文档/API接口文档/...
    assert.equal(hits[0].logicalPath, 'wiki/API接口文档/API认证与授权.md');
  });

  it('分隔符归一：反斜杠 / 全角斜杠与 `/` 等价', () => {
    for (const q of ['wiki\\API接口文档', 'wiki／API接口文档']) {
      const hits = searchDocsInScope(scope, q);
      assert.equal(hits.length, 1, `检索词 ${q} 应命中`);
      assert.equal(hits[0].name, DOC2);
      assert.equal(hits[0].matchedBy, 'path');
    }
  });

  it('空检索词 = 列候选（不算命中，按分片顺序截断）', () => {
    const hits = searchDocsInScope(scope, '   ', { limit: 1 });
    assert.equal(hits.length, 1);
    assert.equal(hits[0].matchedBy, undefined);
    assert.ok(hits[0].logicalPath.length > 0);
  });

  it('filter 在 limit 之前生效（排除后仍能凑满 N 条）', () => {
    const hits = searchDocsInScope(scope, '', {
      limit: 1,
      filter: (hit) => hit.name !== DOC,
    });
    assert.equal(hits.length, 1);
    assert.equal(hits[0].name, DOC2);
  });

  it('去重键带来源库：同名同组文档跨库不互相误伤', () => {
    assert.notEqual(
      docSearchKey('lib-a', GROUP, DOC),
      docSearchKey('lib-b', GROUP, DOC),
    );
  });
});
