/**
 * export-empty-body.test.ts —— 事件 #126：导出空正文写空文件
 *
 * 覆盖：
 *   A. 空正文（缺省 / 空字符串 / null）导出为**空文件**，不产出"只有 frontmatter"的空壳
 *   B. 非空正文仍带 ki frontmatter（导出是新建产物，与 wiki 写回口径不同）
 *   C. 正文自带的用户 frontmatter 不被改动
 *
 * 运行：npx jiti test/export-empty-body.test.ts
 */
import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { registerTestScope, cleanupTestConfig } from './test-config.js';

process.env.KI_DAEMON_OWNER = '1';
const { ensureScopeDir } = await import('../src/lib/store.js');
const { getLocalKbDir, getRelationsCachePath } = await import('../src/lib/scope.js');
const { executeGroupCreate } = await import('../src/lib/group-create.js');
const { handleExport } = await import('../src/export.js');

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ki-export-empty-'));
const scope = `export-empty-${Date.now()}`;
const outDir = path.join(tmpRoot, 'out');

const USER_DOC = '---\ntitle: 用户头\nauthor: 我\n---\n正文第一行\n';

function seed(): void {
  fs.mkdirSync(path.dirname(getRelationsCachePath(scope)), { recursive: true });
  fs.writeFileSync(getRelationsCachePath(scope), JSON.stringify({
    groups: {
      '导出组': {
        hot_relations: [
          { text: 'null-body', score: 1 },
          { text: 'empty-string', score: 1 },
          { text: 'blank', score: 1 },
          { text: 'with-body', score: 1 },
        ],
        keywords: [],
      },
    },
    updatedAt: null,
  }));

  fs.mkdirSync(path.dirname(getLocalKbDir(scope, '导出组')), { recursive: true });
  fs.writeFileSync(getLocalKbDir(scope, '导出组'), JSON.stringify({
    // 三种"空"的形态都必须落到空文件：
    'null-body': { moduleInfo: null },
    'empty-string': { moduleInfo: '' },
    'blank': '',
    'with-body': { moduleInfo: USER_DOC },
  }));
}

function readExported(relation: string): string {
  return fs.readFileSync(path.join(outDir, scope, '导出组', `${relation}.md`), 'utf-8');
}

describe('导出空正文 → 空文件（事件 #126）', () => {
  it('三种空正文都导出为空文件，非空正文仍带 frontmatter', async () => {
    registerTestScope(scope);
    ensureScopeDir(scope);
    await executeGroupCreate({ scope, path: '导出组', keywords: [] } as never);
    seed();

    const r = handleExport({ scope, output: outDir } as never);
    assert.equal(r.ok, true);
    assert.equal(r.stats.total, 4);
    assert.equal(r.stats.empty, 3, 'null / 空串 / 空字段都应计为 empty');
    assert.equal(r.stats.exported, 1);

    for (const rel of ['null-body', 'empty-string', 'blank']) {
      assert.equal(readExported(rel), '', `${rel} 应导出为空文件，不能只有头部`);
    }

    const withBody = readExported('with-body');
    assert.match(withBody, /^---\ngroupPath: 导出组\nrelation: with-body\nexportedAt: /, '导出仍带 ki frontmatter');
    assert.ok(withBody.includes('title: 用户头'), '正文自带的用户 frontmatter 必须原样保留');
    assert.ok(withBody.endsWith('正文第一行\n'), '正文不得被裁剪或改写');
  });

  after(() => {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
    cleanupTestConfig();
  });
});