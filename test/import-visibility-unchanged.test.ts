/**
 * import-visibility-unchanged.test.ts —— 增量「内容未变」跳过不吞 visibilityOverride（事件 #2 回归）
 *
 * 背景（bug #2 审查发现 B1）：`handleDirectImport` 在 `conflictMode === 'incremental' && vector`
 * 且内容未变时走「零写入跳过」（不进 Phase 4 元数据窗口）。若此时调用方显式把 `visibilityOverride`
 * 改成不同值，跳过会导致 override 不落盘，上传接口却已回显 `visibility.applied`。
 * 修复口径：仅当「非数据源上传（isDatasourceDocument:false）+ 显式传了 visibilityOverride + 与旧值不同」
 * 时绕开未变跳过；同值或不传 override 时保持原有「零重算跳过」优化，数据源通道完全不受影响。
 *
 * 运行：env -u NODE_OPTIONS -u BASH_ENV npx jiti test/import-visibility-unchanged.test.ts
 */
import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

import { registerTestScope, cleanupTestConfig } from './test-config.js';
import { getKbDir } from '../src/lib/scope.js';
import { readAllGroupCaches } from '../src/lib/group-cache.js';
import { resolveVisibilityOfRelation } from '../src/lib/visibility-index.js';

const vectorClient = await import('../src/lib/vector-client.js');
const batchVectorize = await import('../src/lib/batch-vectorize.js');
const { handleDirectImport } = await import('../src/lib/import.js');

type Entry = { path: string; text?: string };

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ki-vis-unchanged-'));
let vectorCalls: string[][] = [];

// isContentUnchanged 按 generateDocId(text, scope) 比对 memoryIds，因此 mock 向量层返回同口径 ID；
// optimizeVectorIndex 一并打桩，避免打开真实引擎 worker 吊住事件循环。
(vectorClient as any).vectorDelete = async (params: { ids: string[] }) =>
  (vectorClient as any).normalizeVectorDeleteResult(params.ids, { ok: params.ids.length, failed: 0, errors: [] });
(vectorClient as any).optimizeVectorIndex = async () => ({ ok: true, wallMs: 1 });
(vectorClient as any).vectorDeleteScope = async () => {
  throw new Error('不得调用 Scope 级向量清空接口');
};
(vectorClient as any).vectorBulkStore = async (params: { scope: string; entries: { text: string }[] }) => ({
  results: params.entries.map((entry, index) => ({
    index,
    success: true,
    memoryId: (vectorClient as any).generateDocId(entry.text, params.scope),
  })),
});
(batchVectorize as any).bulkVectorize = async (entries: Entry[]) => ({
  ok: new Map(entries.map((entry) => [entry.path, (vectorClient as any).generateDocId(String(entry.text ?? ''), '')])),
  errors: [],
});

after(() => {
  cleanupTestConfig();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

describe('增量未变跳过不吞 visibilityOverride（事件 #2 回归）', () => {
  it('vector=true 增量：同值未变零重算跳过，改 override 绕开跳过并落盘', async () => {
    const scope = `vis-unchanged-${Date.now()}`;
    registerTestScope(scope);
    try {
      // 先跑一次确定 scope，再让 bulkVectorize 用同一个 scope 生成 docId
      const src = fs.mkdtempSync(path.join(tmpRoot, 'src-'));
      fs.writeFileSync(path.join(src, 'v.md'), '# 标题\n\n正文保持不变。\n');
      (batchVectorize as any).bulkVectorize = async (entries: Entry[]) => {
        vectorCalls.push(entries.map((entry) => entry.path));
        return {
          ok: new Map(entries.map((entry) => [entry.path, (vectorClient as any).generateDocId(String(entry.text ?? ''), scope)])),
          errors: [],
        };
      };

      const base = { scope, sourceDir: src, group: 'G', vector: true, conflictMode: 'incremental' as const, isDatasourceDocument: false };
      const getRel = () => (readAllGroupCaches(scope).get('G')?.hot_relations ?? []).find((r) => r.text === 'v');

      const r1 = await handleDirectImport({ ...base, visibilityOverride: 'full' });
      assert.equal(r1.ok, true);
      assert.equal(r1.stats.files.unchanged, 0);
      assert.equal(getRel()?.visibilityOverride, 'full');
      const callsAfterR1 = vectorCalls.length;
      assert.ok(callsAfterR1 > 0, '首趟应有向量化调用，证明走的是 vector=true 路径');

      // ① 同内容同 override：增量「零重算跳过」必须保持有效
      const r2 = await handleDirectImport({ ...base, visibilityOverride: 'full' });
      assert.equal(r2.stats.files.unchanged, 1, '同内容同 override 应仍走未变跳过');
      assert.equal(vectorCalls.length, callsAfterR1, '未变跳过不得重复向量化');
      assert.equal(getRel()?.visibilityOverride, 'full');

      // ② 同内容但显式把 override 从 full 改成 hidden：不得被未变跳过吞掉
      const r3 = await handleDirectImport({ ...base, visibilityOverride: 'hidden' });
      assert.equal(r3.ok, true);
      assert.equal(r3.stats.files.unchanged, 0, '显式修改 visibilityOverride 时不得走未变跳过');
      const rel3 = getRel();
      assert.equal(rel3?.visibilityOverride, 'hidden');
      assert.equal(resolveVisibilityOfRelation(scope, rel3 as never).mode, 'hidden');
    } finally {
      const kb = getKbDir(scope);
      if (fs.existsSync(kb)) fs.rmSync(kb, { recursive: true, force: true });
    }
  });

  it('数据源通道（未传 isDatasourceDocument:false）不写 visibilityOverride', async () => {
    const scope = `vis-ds-${Date.now()}`;
    registerTestScope(scope);
    try {
      const src = fs.mkdtempSync(path.join(tmpRoot, 'src-ds-'));
      fs.writeFileSync(path.join(src, 'ds.md'), '# 数据源\n\n正文。\n');
      (batchVectorize as any).bulkVectorize = async (entries: Entry[]) => ({
        ok: new Map(entries.map((entry) => [entry.path, (vectorClient as any).generateDocId(String(entry.text ?? ''), scope)])),
        errors: [],
      });

      await handleDirectImport({
        scope, sourceDir: src, group: 'G', vector: true, conflictMode: 'incremental',
        visibilityOverride: 'hidden',
      });
      const rel = (readAllGroupCaches(scope).get('G')?.hot_relations ?? []).find((r) => r.text === 'ds');
      assert.ok(rel);
      assert.equal(rel.isImported, true);
      assert.equal(rel.visibilityOverride, undefined, '数据源文档门（isDatasourceDocument !== false）不受 override 影响');
    } finally {
      const kb = getKbDir(scope);
      if (fs.existsSync(kb)) fs.rmSync(kb, { recursive: true, force: true });
    }
  });
});
