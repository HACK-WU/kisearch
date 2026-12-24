/**
 * import-visibility-fts-only.test.ts —— 导入链路 fts-only 档位守卫（事件 #7 回归）
 *
 * 背景：导入内核的阶段可见性守卫只处理 `hidden`（`visibility.mode !== 'hidden'` 直接 continue），
 * 漏了 `fts-only` 档。上传/导入 `vector=true` 的事件文档在 fts-only 阶段照常写入 dense，
 * 语义检索仍可召回（阶段语义被静默推翻）。
 *
 * 修复口径（对齐 sync-relation）：
 *   · fts-only 档位的事件文档（含覆盖改写已存在 dense 的文档）：dense 被摘除、语义不召回；
 *     全文索引写入 FTS-only Collection 且可命中；
 *   · full 与 hidden 行为不回归。
 *
 * 运行：env -u NODE_OPTIONS -u BASH_ENV npx jiti test/import-visibility-fts-only.test.ts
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
import { createEvent } from '../src/lib/events/event-service.js';

const vectorClient = await import('../src/lib/vector-client.js');
const ftsClient = await import('../src/lib/fts-client.js');
const batchVectorize = await import('../src/lib/batch-vectorize.js');

type Entry = { path: string; text?: string; tags?: string[] };

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ki-import-fts-only-'));
const deletedVectorIds: string[] = [];
const vectorStoreCalls: string[][] = [];
const ftsStoreCalls: { text: string; relation: string }[] = [];

(vectorClient as any).ensureVectorAvailable = async () => ({ available: true });
(vectorClient as any).vectorDelete = async (params: { ids: string[] }) => {
  for (const id of params.ids) deletedVectorIds.push(id);
  return (vectorClient as any).normalizeVectorDeleteResult(params.ids, { ok: params.ids.length, failed: 0, errors: [] });
};
(vectorClient as any).optimizeVectorIndex = async () => ({ ok: true, wallMs: 1 });
(vectorClient as any).vectorDeleteScope = async () => {
  throw new Error('不得调用 Scope 级向量清空接口');
};
(vectorClient as any).vectorBulkStore = async (params: { scope: string; entries: { text: string; tags?: string[] }[] }) =>
  params.entries.map((entry, index) => ({
    index,
    success: true,
    memoryId: (vectorClient as any).generateDocId(entry.text, params.scope),
  }));

(ftsClient as any).closeFtsEngine = async () => {};
(ftsClient as any).ftsBulkStore = async (entries: { text: string; scope: string; group: string; relation: string; tags?: string[] }[]) => {
  for (const entry of entries) ftsStoreCalls.push({ text: entry.text, relation: entry.relation });
  return { ids: entries.map((entry) => ftsClient.getFtsDocId(entry)), failed: 0 };
};
(ftsClient as any).ftsDeleteByIds = async (params: { ids: string[] }) =>
  ({ deleted: params.ids.length, failed: 0, failedIds: [] });

const { handleDirectImport } = await import('../src/lib/import.js');

let vectorizeHook: ((entries: Entry[], scope: string) => Promise<Map<string, string>>) | null = null;
(batchVectorize as any).bulkVectorize = async (entries: Entry[], scope: string) => {
  const ok = vectorizeHook
    ? await vectorizeHook(entries, scope)
    : new Map(entries.map((entry) => [entry.path, (vectorClient as any).generateDocId(String(entry.text ?? ''), scope)]));
  vectorStoreCalls.push(entries.map((entry) => entry.path));
  return { ok, errors: [] };
};
// handleDirectImport 里按 vector-client.vectorBulkStore 不会直接被调用（经 batch-vectorize）；
// 但 vectorDelete 走到 visibility-index 的摘除链，需保留打桩。

after(() => {
  cleanupTestConfig();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

function mkSource(files: Record<string, string>): string {
  const dir = fs.mkdtempSync(path.join(tmpRoot, 'src-'));
  for (const [name, body] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), body);
  return dir;
}

function getRel(scope: string, group: string, relation: string) {
  return (readAllGroupCaches(scope).get(group)?.hot_relations ?? []).find((r) => r.text === relation);
}

describe('导入链路 fts-only 档位守卫（事件 #7 回归）', () => {
  it('fts-only 阶段事件 + vector=true 上传：dense 被摘除，FTS-only 写入并记录 ftsIds', async () => {
    const scope = `imp-ftsonly-${Date.now()}`;
    registerTestScope(scope);
    try {
      const event = await createEvent(scope, { title: 'fts-only 阶段', typeId: 'et_1', stageKey: 'st_2' });
      const src = mkSource({ 'fts-doc.md': '# 仅全文文档\n\n阶段为 fts-only 的正文。\n' });
      deletedVectorIds.length = 0;
      ftsStoreCalls.length = 0;

      const result = await handleDirectImport({
        scope, sourceDir: src, group: 'G', vector: true, conflictMode: 'incremental',
        isDatasourceDocument: false, lifecycle: 'event', eventId: event.id,
      });

      assert.equal(result.ok, true);
      const rel = getRel(scope, 'G', 'fts-doc');
      assert.ok(rel, '文档应落库');
      assert.equal(rel.lifecycle, 'event');
      assert.equal(rel.eventId, event.id);
      assert.equal(resolveVisibilityOfRelation(scope, rel as never).mode, 'fts-only');

      assert.ok(deletedVectorIds.length > 0, 'fts-only 阶段必须摘除刚写入的 dense 向量');
      assert.equal(rel.memoryIds?.length ?? 0, 0, 'dense id 不得留在分片里（否则会被语义召回）');
      assert.equal(rel.memoryId, undefined);
      assert.ok(ftsStoreCalls.some((call) => call.relation === 'fts-doc'), 'fts-only 文档必须写入 FTS-only Collection');
      assert.ok((rel.ftsIds?.length ?? 0) > 0, '应回写 ftsIds');
      assert.equal(rel.ftsIndexComplete, true);
    } finally {
      const kb = getKbDir(scope);
      if (fs.existsSync(kb)) fs.rmSync(kb, { recursive: true, force: true });
    }
  });

  it('覆盖已有 dense 文档到 fts-only 阶段事件：旧 dense 清理且新 dense 同样不得残留', async () => {
    const scope = `imp-ftsonly-ow-${Date.now()}`;
    registerTestScope(scope);
    try {
      const event = await createEvent(scope, { title: 'fts-only 覆盖', typeId: 'et_1', stageKey: 'st_2' });
      const src = mkSource({ 'doc.md': '# 文档\n\n第一版正文（dense）。\n' });

      const first = await handleDirectImport({
        scope, sourceDir: src, group: 'G', vector: true, conflictMode: 'incremental',
        isDatasourceDocument: false, lifecycle: 'wiki',
      });
      assert.equal(first.ok, true);
      const denseRel = getRel(scope, 'G', 'doc');
      assert.ok((denseRel?.memoryIds?.length ?? 0) > 0, '前置：普通文档应有 dense 索引');

      fs.writeFileSync(path.join(src, 'doc.md'), '# 文档\n\n第二版正文（覆盖为 fts-only 阶段）。\n');
      deletedVectorIds.length = 0;
      ftsStoreCalls.length = 0;

      const second = await handleDirectImport({
        scope, sourceDir: src, group: 'G', vector: true, conflictMode: 'incremental',
        isDatasourceDocument: false, lifecycle: 'event', eventId: event.id,
      });
      assert.equal(second.ok, true);
      const rel = getRel(scope, 'G', 'doc');
      assert.ok(rel);
      assert.equal(resolveVisibilityOfRelation(scope, rel as never).mode, 'fts-only');
      assert.ok(deletedVectorIds.length > 0, '覆盖到 fts-only 后必须摘除 dense 向量');
      assert.equal(rel.memoryIds?.length ?? 0, 0);
      assert.ok(ftsStoreCalls.some((call) => call.relation === 'doc'));
      assert.ok((rel.ftsIds?.length ?? 0) > 0);
    } finally {
      const kb = getKbDir(scope);
      if (fs.existsSync(kb)) fs.rmSync(kb, { recursive: true, force: true });
    }
  });

  it('full 阶段事件 + vector=true：dense 保留、不写 FTS-only Collection（不回归）', async () => {
    const scope = `imp-full-${Date.now()}`;
    registerTestScope(scope);
    try {
      const event = await createEvent(scope, { title: 'full 阶段', typeId: 'et_1', stageKey: 'st_4' });
      const src = mkSource({ 'full-doc.md': '# 全索引文档\n\n阶段为 full 的正文。\n' });
      deletedVectorIds.length = 0;
      ftsStoreCalls.length = 0;

      const result = await handleDirectImport({
        scope, sourceDir: src, group: 'G', vector: true, conflictMode: 'incremental',
        isDatasourceDocument: false, lifecycle: 'event', eventId: event.id,
      });
      assert.equal(result.ok, true);
      const rel = getRel(scope, 'G', 'full-doc');
      assert.ok(rel);
      assert.equal(resolveVisibilityOfRelation(scope, rel as never).mode, 'full');
      assert.ok((rel.memoryIds?.length ?? 0) > 0, 'full 阶段必须保留 dense 索引');
      assert.equal(deletedVectorIds.length, 0, 'full 阶段不摘 dense');
      assert.equal(ftsStoreCalls.some((call) => call.relation === 'full-doc'), false, 'full 阶段不写 FTS-only Collection');
    } finally {
      const kb = getKbDir(scope);
      if (fs.existsSync(kb)) fs.rmSync(kb, { recursive: true, force: true });
    }
  });
});
