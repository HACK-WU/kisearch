/**
 * vector-fetch-docs-scope.test.ts —— vectorFetchDocs 的 scope 隔离回归
 *
 * 背景（2026-12-11）：文档编辑保存的 dense 发布查重调用 `vectorFetchDocs(denseIds)`，
 * 该函数遍历 collections 下全部 scope；打开到旧 schema 的 ai-docs-v3 时迁移超限抛错，
 * 导致 scope=wiki-test 的保存失败，报错文案还指向 ai-docs-v3。
 *
 * 本测试锁定两件事：
 *   1. 传 `{ scope }` 时只打开该库，坏库完全不参与（不报错、不被迁移/打开）；
 *   2. 不传 scope 的跨库查找遇到打不开的库时跳过，并通过 onScopeError 上报，不再整体抛错。
 *
 * 运行：npx jiti test/vector-fetch-docs-scope.test.ts
 */

import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const DIM = 4;
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ki-fetch-docs-scope-'));
const configPath = path.join(tmpDir, 'config.json');
fs.writeFileSync(configPath, JSON.stringify({
  vectorDir: path.join(tmpDir, 'vector'),
  dataDir: path.join(tmpDir, 'kb'),
  embedding: {
    provider: 'siliconflow',
    baseURL: 'https://offline.invalid/v1',
    model: 'local-test',
    dimension: DIM,
    apiKey: 'offline-dummy',
  },
  scopes: { default: {} },
}), 'utf8');
process.env.KI_CONFIG_PATH = configPath;

const GOOD = 'good-scope';
const POISON = 'aaa-poison'; // 字母序在 GOOD 之前，跨库扫描必然先撞上它
const GOOD_ID = 'doc-good-1';

let vc: typeof import('../src/lib/vector-client.js');

before(async () => {
  vc = await import('../src/lib/vector-client.js');
  const engine = await vc.getEngine(GOOD);
  const res = await engine.upsert([{
    id: GOOD_ID,
    vector: [1, 0, 0, 0],
    fields: { tag: [], scope: GOOD, group: 'g', content: 'good doc' },
  }]);
  assert.equal(res.failed, 0, '种子文档写入不应失败');

  /**
   * 伪造一个「目录存在但打不开」的 Collection：`scopeCollectionExists` 只认
   * manifest.* / idmap.* 条目，open 时 manifest 解析失败即抛错——等价于旧实现里
   * 一个坏库把整个 vectorFetchDocs 拖垮。
   */
  const poisonDir = path.join(tmpDir, 'vector', 'collections', POISON);
  fs.mkdirSync(path.join(poisonDir, 'idmap.0'), { recursive: true });
  fs.writeFileSync(path.join(poisonDir, 'manifest.0'), 'not-a-zvec-manifest');
});

after(async () => {
  if (vc) await vc.closeEngine();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe('vectorFetchDocs：scope 隔离', () => {
  it('传 { scope } 时只查目标库，坏库不参与（不抛错、不回调）', async () => {
    const skipped: string[] = [];
    const docs = await vc.vectorFetchDocs([GOOD_ID], {
      scope: GOOD,
      onScopeError: (scope) => { skipped.push(scope); },
    });
    assert.equal(docs.length, 1);
    assert.equal(docs[0].docId, GOOD_ID);
    assert.deepEqual(skipped, [], '限定 scope 时不应触碰其它库');
  });

  it('不传 scope 的跨库查找：坏库跳过并上报，目标库结果照常返回', async () => {
    const skipped: Array<{ scope: string; message: string }> = [];
    const docs = await vc.vectorFetchDocs([GOOD_ID], {
      onScopeError: (scope, error) => { skipped.push({ scope, message: error.message }); },
    });
    assert.equal(docs.length, 1, '坏库不应吞掉目标库命中的文档');
    assert.equal(docs[0].docId, GOOD_ID);
    assert.deepEqual(skipped.map((item) => item.scope), [POISON], '坏库应被跳过并上报');
    assert.ok(skipped[0].message.length > 0, '上报内容应带失败原因');
  });

  it('限定 scope 的库不存在 → 返回空数组（不抛错）', async () => {
    assert.deepEqual(await vc.vectorFetchDocs([GOOD_ID], { scope: 'missing-scope' }), []);
  });
});

describe('doc delete 预览：目标 scope 优先 + 坏库不阻断', () => {
  it('正常 id：只查目标 scope，进入确认预览', async () => {
    const { executeDocDelete } = await import('../src/doc.js');
    const res = await executeDocDelete({ scope: GOOD, ids: [GOOD_ID], yes: false });
    assert.equal(res.ok, false);
    if (!res.ok) {
      assert.equal(res.requireConfirm, true);
      assert.deepEqual(res.notFound, []);
      assert.ok(res.willDelete?.some((doc) => doc.docId === GOOD_ID), '应回显将删除的目标文档');
      assert.equal(res.skippedScopes, undefined, '未触发跨库兜底时不应有跳过记录');
    }
  });

  it('id 不在本 scope：跨库兜底遇到坏库只记录跳过，仍给出 notFound 预览', async () => {
    const { executeDocDelete } = await import('../src/doc.js');
    const res = await executeDocDelete({ scope: GOOD, ids: ['missing-id-xyz'], yes: false });
    assert.equal(res.ok, false);
    if (!res.ok) {
      assert.equal(res.requireConfirm, true);
      assert.deepEqual(res.notFound, ['missing-id-xyz']);
      assert.deepEqual(res.skippedScopes?.map((item) => item.scope), [POISON], '坏库应被记录为跳过');
      assert.match(res.error, /库无法打开/);
    }
  });
});
