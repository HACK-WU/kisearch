/**
 * memory-governance.test.ts —— 知识治理「记忆」全链路集成测试（REQ-20261224-004）
 *
 * 覆盖：
 *   A. 记忆 CRUD / 校验限额 / 正文模板 / 稳定 id / 变动记录 / wikiSync 侧 .md+.json
 *   B. 保留标签与保留组硬拦截（sync-relation / bulk / import --tags / store / 通用编辑删除移动 / 生命周期 / 组删 / 行编辑）
 *   C. HTTP 路由 /api/governance/memories*（列表/检索/新建/编辑/删除/变动记录/wiki 候选/校验错误）
 *   D. 分类页彻底隔离（docs 列表 / lifecycleCounts / changeCounts / 红点 max / counts / 视图聚合）
 *   E. 检索（内置标签 T 限定 / 锚点 contain_all / 关键词进正文 / embedding 不可用降级全文 / ki_search 语义不变）
 *   F. ki export 产出 memories/（.md+同名 .json+marker）、显式 --group 目录名、wikiSync 写回同步 .json
 *   G. ki import 记忆目录分流（D1 严格 / 幂等 / JSON-only 变更 / 孤立 md 报错 / 未解析关联回执 / 混合包）
 *   H. 删除 C1 回收站快照 + 恢复还原（元数据/关联/标签/索引/wiki 文件/生命周期不被改档）
 *   I. 只读 scope / 视图只读聚合与写拒绝 / operation-coordinator 登记
 *   J. 备份快照包含 .memory 元数据 + pruneStale 不处理记忆
 *
 * 运行：env -u NODE_OPTIONS -u BASH_ENV npx jiti test/memory-governance.test.ts
 */

import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import type { IncomingMessage, ServerResponse } from 'node:http';

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ki-memory-gov-'));
const wikiDirA = path.join(tmpRoot, 'wiki-a');
const SCOPE_A = 'mem-gov-a';
const SCOPE_B = 'mem-gov-b';
const SCOPE_C = 'mem-gov-c';
const SCOPE_IMP = 'mem-gov-imp';
const SCOPE_IMP2 = 'mem-gov-imp2';
const SCOPE_IMP3 = 'mem-gov-imp3';
const SCOPE_RO = 'mem-gov-ro';
const VIEW = 'mem-gov-view';

fs.mkdirSync(wikiDirA, { recursive: true });
const configPath = path.join(tmpRoot, 'ki.config.yaml');
fs.writeFileSync(configPath, [
  `dataDir: ${JSON.stringify(path.join(tmpRoot, 'kb'))}`,
  `backupDir: ${JSON.stringify(path.join(tmpRoot, 'backup'))}`,
  `vectorDir: ${JSON.stringify(path.join(tmpRoot, 'vector'))}`,
  'scopeMode: default',
  'scopes:',
  `  ${SCOPE_A}:`,
  '    wikiSync:',
  '      enabled: true',
  `      sourceDir: ${JSON.stringify(wikiDirA)}`,
  '      autoBackfill: false',
  `  ${SCOPE_B}: {}`,
  `  ${SCOPE_C}: {}`,
  `  ${SCOPE_IMP}: {}`,
  `  ${SCOPE_IMP2}: {}`,
  `  ${SCOPE_IMP3}: {}`,
  `  ${SCOPE_RO}: {}`,
  'scopeReadonly:',
  `  - ${SCOPE_RO}`,
  '',
].join('\n'));

process.env.KI_CONFIG_PATH = configPath;
process.env.KI_HOME = path.join(tmpRoot, 'ki-home');
process.env.KI_DAEMON_OWNER = '1';
delete process.env.KI_DAEMON_CLIENT;
delete process.env.KI_DISABLE_AUTO_CONSUME;

const { initScope, readJson } = await import('../src/lib/store.js');
const memory = await import('../src/lib/memory/service.js');
const memStore = await import('../src/lib/memory/store.js');
const { MEMORY_TAG, MEMORY_GROUP_KEY, MEMORY_DIR_NAME, MEMORY_DIR_MARKER_FILE, anchorTag } = await import('../src/lib/memory/constants.js');
const { buildMemoryMarkdown } = await import('../src/lib/memory/model.js');
const { handleGovernanceRoutes, summarizeDocsTime } = await import('../src/lib/governance-http.js');
const { handleExport } = await import('../src/export.js');
const { handleDirectImport } = await import('../src/lib/import.js');
const { executeSyncRelation, executeBulkSyncRelation } = await import('../src/sync-relation.js');
const { executeSearch } = await import('../src/search.js');
const { executeGroupCreate } = await import('../src/lib/group-create.js');
const { precheckLifecycle, changeLifecycle } = await import('../src/lib/relation-lifecycle.js');
const { executeDeleteRelationLocal, executeBatchDelete } = await import('../src/delete-relation.js');
const { deleteDocument } = await import('../src/lib/doc-delete.js');
const { moveDocument } = await import('../src/lib/doc-move.js');
const { readDocumentForEdit, saveDocumentEdit } = await import('../src/lib/document-editor.js');
const { executeEditRelationLocal } = await import('../src/edit-relation.js');
const { planGroupDelete } = await import('../src/lib/group-delete.js');
const { executeStore } = await import('../src/store.js');
const { executeBackup } = await import('../src/lib/backup.js');
const { readPruneLibSnapshot } = await import('../src/lib/import-prune.js');
const { createView } = await import('../src/lib/scope-view.js');
const { loadConfig } = await import('../src/lib/config.js');
const { loadGroupCache, readAllGroupCaches } = await import('../src/lib/group-cache.js');
const { getLocalKbDir, getKbDir } = await import('../src/lib/scope.js');
const { listTrash } = await import('../src/lib/trash-store.js');
const { restoreAnyFromTrash } = await import('../src/lib/trash-service.js');
const { withScopeWriteLock } = await import('../src/lib/scope-write-lock.js');
const { closeFtsEngine } = await import('../src/lib/fts-client.js');
const { closeEngine } = await import('../src/lib/vector-client.js');
const { consumePending } = await import('../src/lib/visibility-queue.js');
const { kindForOperation } = await import('../src/lib/operation-coordinator.js');

/* ─── HTTP 测试桩 ─── */

function mkReq(method: string, payload?: unknown): IncomingMessage {
  const req = new EventEmitter() as unknown as IncomingMessage;
  (req as unknown as { method: string }).method = method;
  const raw = payload === undefined ? '' : JSON.stringify(payload);
  setImmediate(() => {
    if (raw) req.emit('data', raw);
    req.emit('end');
  });
  return req;
}

function mkRes(): { res: ServerResponse; json: () => Record<string, any>; status: () => number } {
  let body = '';
  let statusCode = 0;
  const res = {
    headersSent: false,
    writableEnded: false,
    writeHead(code: number) { statusCode = code; return res; },
    end(chunk?: string) { if (chunk) body += chunk; res.writableEnded = true; return res; },
  } as unknown as ServerResponse;
  return { res, json: () => JSON.parse(body || '{}') as Record<string, any>, status: () => statusCode };
}

async function call(method: string, url: string, payload?: unknown): Promise<{ status: number; body: Record<string, any> }> {
  const { res, json, status } = mkRes();
  const handled = await handleGovernanceRoutes(
    mkReq(method, payload),
    res,
    new URL(url, 'http://127.0.0.1'),
    { authScopes: null },
  );
  assert.equal(handled, true, `${method} ${url} 应被治理路由处理`);
  return { status: status(), body: json() };
}

const memUrl = (scope: string, query = ''): string =>
  `/api/governance/memories?scope=${encodeURIComponent(scope)}${query ? `&${query}` : ''}`;

function memoryRelations(scope: string): Array<Record<string, any>> {
  return (readAllGroupCaches(scope).get(MEMORY_GROUP_KEY)?.hot_relations ?? []) as Array<Record<string, any>>;
}

after(async () => {
  try { await closeFtsEngine(); } catch { /* ignore */ }
  try { await closeEngine(); } catch { /* ignore */ }
  try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch { /* ignore */ }
});

/* ══════════════════════════════════════════════════════════
 * A. 记忆 CRUD / 校验 / 删除回收站与恢复
 * ══════════════════════════════════════════════════════════ */
describe('A. 记忆 CRUD、模板、删除与回收站恢复', () => {
  it('新建：写入 KB __memory__、标签 T+锚点、正文模板、.memory 元数据、wiki 目录 md/json/marker', async () => {
    initScope(SCOPE_A);
    const created = await memory.createMemory(SCOPE_A, {
      title: '套餐续费口径',
      anchor: '处理套餐',
      content: '到期前 3 天提醒；失败进入 24 小时宽限期。',
      keywords: ['套餐', '续费'],
      associations: [{ type: 'wiki', target: { group: '支付', relation: '退款流程' } }],
    }, { actor: 'tester', via: '单测' });

    assert.match(created.id, /^m_/);
    assert.equal(created.relationKey.length > 0, true);
    assert.equal(created.unresolved, 1);
    assert.equal(created.associationTotal, 1);
    assert.equal(created.source, '单测');

    const rels = memoryRelations(SCOPE_A);
    assert.equal(rels.length, 1);
    const rel = rels[0]!;
    assert.equal(rel.text, created.relationKey);
    assert.deepEqual(rel.tags, [MEMORY_TAG, anchorTag('处理套餐')]);
    assert.equal(rel.lifecycle, undefined, '记忆固定 wiki（不落 lifecycle 字段）');

    const kb = readJson<Record<string, string>>(getLocalKbDir(SCOPE_A, MEMORY_GROUP_KEY));
    assert.equal(
      kb?.[created.relationKey],
      buildMemoryMarkdown({
        title: '套餐续费口径',
        anchor: '处理套餐',
        content: '到期前 3 天提醒；失败进入 24 小时宽限期。',
        keywords: ['套餐', '续费'],
      }),
    );
    assert.match(kb![created.relationKey]!, /^# 套餐续费口径\n\n【处理套餐】到期前 3 天提醒；失败进入 24 小时宽限期。\n\n关键词：套餐、续费\n$/);

    const recs = memStore.readMemories(SCOPE_A);
    assert.equal(recs.length, 1);
    assert.equal(recs[0]!.id, created.id);

    // wikiSync 侧：md + 同名 json + marker
    const memDir = path.join(wikiDirA, MEMORY_DIR_NAME);
    assert.equal(fs.existsSync(path.join(memDir, MEMORY_DIR_MARKER_FILE)), true);
    assert.equal(fs.existsSync(path.join(memDir, `${created.relationKey}.md`)), true);
    const sidecar = JSON.parse(fs.readFileSync(path.join(memDir, `${created.relationKey}.json`), 'utf-8')) as Record<string, any>;
    assert.equal(sidecar.id, created.id);
    assert.equal(sidecar.anchor, '处理套餐');
    assert.deepEqual(sidecar.keywords, ['套餐', '续费']);
    assert.deepEqual(sidecar.associations, [{ type: 'wiki', target: { group: '支付', relation: '退款流程' } }]);
    assert.equal('memoryId' in sidecar, false);

    const acts = memory.listActivities(SCOPE_A);
    assert.equal(acts.length, 1);
    assert.equal(acts[0]!.kind, 'new');
    assert.equal(acts[0]!.memoryId, created.id);
  });

  it('编辑：有改动才刷新 updatedAt、写变动记录、同步 wiki json；无改动返回 changed=false', async () => {
    const before = memory.listMemories(SCOPE_A)[0]!;
    await new Promise((r) => setTimeout(r, 5));
    const res = await memory.updateMemory(SCOPE_A, before.id, {
      title: '套餐续费口径（v2）',
      anchor: '处理套餐',
      content: '到期前 5 天提醒；失败重试 3 次。',
      keywords: ['套餐'],
      associations: [],
    }, { actor: 'tester2', via: '单测' });
    assert.equal(res.changed, true);
    assert.equal(res.memory.title, '套餐续费口径（v2）');
    assert.equal(res.memory.id, before.id, 'id 永不随编辑改变');
    assert.ok(res.memory.updatedAt >= before.updatedAt);
    assert.ok(res.memory.history.some((h) => h.kind === 'updated' && h.text.includes('标题')));

    const acts = memory.listActivities(SCOPE_A);
    assert.equal(acts[0]!.kind, 'updated');
    assert.equal(acts[0]!.actor, 'tester2');

    const kb = readJson<Record<string, string>>(getLocalKbDir(SCOPE_A, MEMORY_GROUP_KEY));
    assert.match(kb![before.relationKey]!, /^# 套餐续费口径（v2）\n\n【处理套餐】到期前 5 天提醒；失败重试 3 次。\n\n关键词：套餐\n$/);

    const jsonSidecar = JSON.parse(
      fs.readFileSync(path.join(wikiDirA, MEMORY_DIR_NAME, `${before.relationKey}.json`), 'utf-8'),
    ) as Record<string, any>;
    assert.equal(jsonSidecar.title, '套餐续费口径（v2）');
    assert.deepEqual(jsonSidecar.associations, []);

    const same = await memory.updateMemory(SCOPE_A, before.id, {
      title: '套餐续费口径（v2）',
      anchor: '处理套餐',
      content: '到期前 5 天提醒；失败重试 3 次。',
      keywords: ['套餐'],
      associations: [],
    });
    assert.equal(same.changed, false);
    assert.equal(memory.listActivities(SCOPE_A).length, 2, '无改动不追加动态');
  });

  it('删除 C1 进回收站：快照含 memorySnapshot；KB/索引/wiki 文件清理；恢复完整还原且不改档', async () => {
    const rec = memory.listMemories(SCOPE_A)[0]!;
    const updated = await memory.updateMemory(SCOPE_A, rec.id, {
      title: rec.title,
      anchor: rec.anchor,
      content: rec.content,
      keywords: rec.keywords,
      associations: [{ type: 'wiki', target: { group: '支付', relation: '退款流程' } }],
    });
    assert.equal(updated.changed, true);
    const before = updated.memory;

    await memory.deleteMemory(SCOPE_A, before.id, { actor: 'tester', via: '单测' });
    assert.equal(memory.listMemories(SCOPE_A).length, 0);
    assert.equal(memoryRelations(SCOPE_A).length, 0);
    assert.equal(fs.existsSync(path.join(wikiDirA, MEMORY_DIR_NAME, `${before.relationKey}.md`)), false);
    assert.equal(fs.existsSync(path.join(wikiDirA, MEMORY_DIR_NAME, `${before.relationKey}.json`)), false);

    const trash = listTrash(SCOPE_A);
    assert.equal(trash.total, 1);
    const item = trash.items[0]!;
    assert.equal(item.group, MEMORY_GROUP_KEY);
    assert.equal((item.memorySnapshot as Record<string, any>)?.id, before.id);
    assert.equal((item.memorySnapshot as Record<string, any>)?.anchor, before.anchor);

    const acts = memory.listActivities(SCOPE_A);
    assert.equal(acts[0]!.kind, 'deleted');

    const restored = await withScopeWriteLock(SCOPE_A, 'trash-restore', async () =>
      restoreAnyFromTrash({ scope: SCOPE_A, group: item.group, dirName: item.dirName }));
    assert.equal(restored.ok, true, restored.ok ? '' : restored.error);
    if (!restored.ok) return;
    assert.equal(restored.lifecycle, 'wiki', '记忆恢复必须保持 wiki（不能被默认改成 temp 7 天）');
    assert.ok(restored.hint?.includes('记忆元数据与关联已还原'), restored.hint);
    assert.equal(restored.hint?.includes('已按原期限续期'), false);

    const afterRestore = memory.listMemories(SCOPE_A);
    assert.equal(afterRestore.length, 1);
    const m = afterRestore[0]!;
    assert.equal(m.id, before.id);
    assert.equal(m.title, before.title);
    assert.equal(m.anchor, before.anchor);
    assert.equal(m.content, before.content);
    assert.deepEqual(m.keywords, before.keywords);
    assert.deepEqual(
      m.associations.map((a) => `${a.type}|${a.target.group}|${a.target.relation}`),
      ['wiki|支付|退款流程'],
    );
    const rel = memoryRelations(SCOPE_A)[0]!;
    assert.deepEqual(rel.tags, [MEMORY_TAG, anchorTag(before.anchor)], '恢复后标签必须原样还原');
    assert.equal(fs.existsSync(path.join(wikiDirA, MEMORY_DIR_NAME, `${before.relationKey}.md`)), true);
    assert.equal(fs.existsSync(path.join(wikiDirA, MEMORY_DIR_NAME, `${before.relationKey}.json`)), true);
  });

  it('校验限额（P-01）：逐条拒绝且不部分写入', async () => {
    const countBefore = memory.listMemories(SCOPE_A).length;
    const base = {
      title: '合法标题',
      anchor: '合法锚点',
      content: '合法正文',
      keywords: [] as string[],
      associations: [] as Array<{ type: 'wiki'; target: { group: string; relation: string } }>,
    };
    const cases: Array<[string, Record<string, unknown>, string]> = [
      ['title', { ...base, title: 'x'.repeat(101) }, 'title'],
      ['content', { ...base, content: 'x'.repeat(2001) }, 'content'],
      ['empty title', { ...base, title: '   ' }, 'title'],
      ['empty anchor', { ...base, anchor: '' }, 'anchor'],
      ['anchor close bracket', { ...base, anchor: '处理】套餐' }, 'anchor'],
      ['anchor newline', { ...base, anchor: '处理\n套餐' }, 'anchor'],
      ['anchor len', { ...base, anchor: 'x'.repeat(51) }, 'anchor'],
      ['kw count', { ...base, keywords: Array.from({ length: 11 }, (_, i) => `k${i}`) }, 'keywords'],
      ['kw len', { ...base, keywords: ['x'.repeat(31)] }, 'keywords'],
      ['kw newline', { ...base, keywords: ['a\nb'] }, 'keywords'],
      ['assoc unsafe', { ...base, associations: [{ type: 'wiki', target: { group: '../etc', relation: 'x' } }] }, 'associations'],
      ['assoc count', { ...base, associations: Array.from({ length: 51 }, (_, i) => ({ type: 'wiki' as const, target: { group: 'g', relation: `r${i}` } })) }, 'associations'],
    ];
    for (const [label, draft, field] of cases) {
      await assert.rejects(
        () => memory.createMemory(SCOPE_A, draft as never),
        (err: any) => {
          assert.equal(err.code, 'MEMORY_VALIDATION', `${label} 应报 MEMORY_VALIDATION`);
          assert.equal(err.status, 400);
          assert.ok(err.details?.errors?.[field], `${label} 应带字段级错误 ${field}`);
          return true;
        },
      );
    }
    assert.equal(memory.listMemories(SCOPE_A).length, countBefore, '校验失败不得部分写入');
  });

  it('合法边界：关键词去重（忽略大小写）、上限边界值可接受', async () => {
    const created = await memory.createMemory(SCOPE_A, {
      title: 'x'.repeat(100),
      anchor: 'y'.repeat(50),
      content: 'z'.repeat(2000),
      keywords: ['Pack', 'pack', 'PACK', '套餐'],
      associations: [],
    });
    assert.deepEqual(created.keywords, ['Pack', '套餐']);
    await memory.deleteMemory(SCOPE_A, created.id);
  });
});

/* ══════════════════════════════════════════════════════════
 * B. 保留标签 / 保留组硬拦截
 * ══════════════════════════════════════════════════════════ */
describe('B. 内置标签与记忆保留组拦截', () => {
  let editedId = '';
  before(async () => {
    const created = await memory.createMemory(SCOPE_A, {
      title: '拦截测试记忆',
      anchor: '拦截锚点',
      content: '用于通用入口拦截验证。',
      keywords: [],
      associations: [],
    });
    editedId = created.id;
  });

  it('sync-relation / bulk-sync-relation 拒绝记忆组与保留标签', async () => {
    const r1 = await executeSyncRelation({ scope: SCOPE_A, group: MEMORY_GROUP_KEY, relation: 'x', moduleInfo: 'y', vector: false });
    assert.equal(r1.ok, false);
    assert.equal((r1 as { code?: string }).code, 'MEMORY_GROUP_RESERVED');

    const r2 = await executeSyncRelation({ scope: SCOPE_A, group: '普通组', relation: 'x', moduleInfo: 'y', vector: false, tags: MEMORY_TAG });
    assert.equal(r2.ok, false);
    assert.equal((r2 as { code?: string }).code, 'RESERVED_TAG_FORBIDDEN');
    assert.match((r2 as { error: string }).error, /系统记忆专属标签/);

    const r3 = await executeSyncRelation({ scope: SCOPE_A, group: '普通组', relation: 'x', moduleInfo: 'y', vector: false, tags: `foo,${MEMORY_TAG.toUpperCase()}` });
    assert.equal(r3.ok, false);
    assert.equal((r3 as { code?: string }).code, 'RESERVED_TAG_FORBIDDEN');

    const b1 = await executeBulkSyncRelation({ scope: SCOPE_A, vector: false, items: [{ group: '普通组', relation: 'x', module_info: 'y', tags: MEMORY_TAG }] });
    assert.equal(b1.ok, false);

    const b2 = await executeBulkSyncRelation({ scope: SCOPE_A, vector: false, items: [{ group: MEMORY_GROUP_KEY, relation: 'x', module_info: 'y' }] });
    assert.equal(b2.ok, false);
    assert.equal((b2 as { code?: string }).code, 'MEMORY_GROUP_RESERVED');
  });

  it('store / import --tags / group create 拦截', async () => {
    const s = await executeStore({ scope: SCOPE_A, text: 'abc', tags: MEMORY_TAG });
    assert.equal(s.ok, false);
    assert.match(s.ok ? '' : s.error, /系统记忆专属标签/);

    const src = path.join(tmpRoot, 'plain-src');
    fs.mkdirSync(src, { recursive: true });
    fs.writeFileSync(path.join(src, 'a.md'), '# A\n\nhello', 'utf-8');
    await assert.rejects(
      () => handleDirectImport({ scope: SCOPE_A, sourceDir: src, tags: MEMORY_TAG, vector: false }),
      (err: any) => err.code === 'RESERVED_TAG_FORBIDDEN',
    );
    await assert.rejects(
      () => handleDirectImport({ scope: SCOPE_A, sourceDir: src, group: MEMORY_GROUP_KEY, vector: false }),
      (err: any) => err.code === 'INVALID_GROUP',
    );

    const g = await executeGroupCreate({ scope: SCOPE_A, path: MEMORY_GROUP_KEY, keywords: [] } as never);
    assert.equal(g.ok, false);
    assert.match(g.ok ? '' : g.error, /记忆保留组/);
  });

  it('通用编辑/行编辑/删除/移动/组删除/生命周期一律拒绝记忆', async () => {
    const rec = memory.listMemories(SCOPE_A).find((m) => m.id === editedId)!;
    assert.ok(rec);

    const ro = readDocumentForEdit({ scope: SCOPE_A, group: MEMORY_GROUP_KEY, relation: rec.relationKey });
    assert.equal((ro as Record<string, any>).memory, true);
    await assert.rejects(
      () => saveDocumentEdit({
        scope: SCOPE_A, group: MEMORY_GROUP_KEY, relation: rec.relationKey,
        content: '# hacked', expectedRevision: ro.revision, vectorize: false,
      }),
      (err: any) => err.code === 'MEMORY_IMMUTABLE' && err.status === 409,
    );

    await assert.rejects(
      () => deleteDocument({ scope: SCOPE_A, group: MEMORY_GROUP_KEY, relation: rec.relationKey }),
      (err: any) => err.code === 'MEMORY_IMMUTABLE',
    );
    await assert.rejects(
      () => moveDocument({ scope: SCOPE_A, group: MEMORY_GROUP_KEY, relation: rec.relationKey, targetGroup: '普通组' }),
      (err: any) => err.code === 'MEMORY_IMMUTABLE',
    );

    const lineEdit = await executeEditRelationLocal({
      action: 'edit', scope: SCOPE_A, group: MEMORY_GROUP_KEY, relation: rec.relationKey,
      expectedRevision: 'x', edits: [{ start_line: 1, end_line: 1, new_text: 'x' }],
    });
    assert.equal(lineEdit.ok, false);
    assert.equal(lineEdit.code, 'MEMORY_IMMUTABLE');

    const del = await executeDeleteRelationLocal({ scope: SCOPE_A, group: MEMORY_GROUP_KEY, relation: rec.relationKey });
    assert.equal(del.ok, false, '通用删除通道不带 memorySnapshot 必须拒绝');
    const batch = await executeBatchDelete(SCOPE_A, [{ group: MEMORY_GROUP_KEY, relation: rec.relationKey }]);
    assert.equal(batch.failed, 1, '批量删除同样被拒');

    const plan = await planGroupDelete({ scope: SCOPE_A, path: MEMORY_GROUP_KEY });
    assert.equal(plan.ok, false);
    assert.equal((plan as { code?: string }).code, 'MEMORY_GROUP_RESERVED');

    const rel = memoryRelations(SCOPE_A).find((r) => r.text === rec.relationKey)!;
    const preTemp = precheckLifecycle({
      scope: SCOPE_A, group: MEMORY_GROUP_KEY, relation: rec.relationKey,
      existing: rel as never, locked: false, lifecycle: 'temp', ttlDays: 7, now: Date.now(),
    });
    assert.equal(preTemp.ok, false);
    assert.equal((preTemp as { code?: string }).code, 'MEMORY_IMMUTABLE');
    const preWiki = precheckLifecycle({
      scope: SCOPE_A, group: MEMORY_GROUP_KEY, relation: rec.relationKey,
      existing: rel as never, locked: false, lifecycle: 'wiki', now: Date.now(),
    });
    assert.equal(preWiki.ok, true);
    assert.equal(preWiki.ok ? preWiki.summary.lifecycle : '', 'wiki');

    const ch = await changeLifecycle({ scope: SCOPE_A, group: MEMORY_GROUP_KEY, name: rec.relationKey, lifecycle: 'temp', ttlDays: 7 });
    assert.equal(ch.ok, false);
    assert.equal(ch.ok ? '' : ch.code, 'MEMORY_IMMUTABLE');

    const still = memory.listMemories(SCOPE_A).find((m) => m.id === editedId);
    assert.ok(still);
    assert.equal(still.content, '用于通用入口拦截验证。');
  });
});

/* ══════════════════════════════════════════════════════════
 * C/D/E. HTTP 接口、分类隔离、检索与降级
 * ══════════════════════════════════════════════════════════ */
describe('C/D/E. HTTP 接口、分类隔离与记忆检索', () => {
  let normalCreatedAt = 0;
  let countsBaseline: Record<string, any> = {};
  let id1 = '';
  let id2 = '';
  let id3 = '';

  it('准备：普通文档 1 篇（带 other-tag）+ 记忆 3 条（走真实 HTTP 路由）', async () => {
    initScope(SCOPE_B);
    const normal = await executeSyncRelation({
      scope: SCOPE_B, group: '运维', relation: 'normal-doc',
      moduleInfo: '# normal\n\n续费与部署普通文档', vector: false, tags: 'other-tag',
    });
    assert.equal(normal.ok, true, normal.ok ? '' : normal.error);
    const rel = loadGroupCache(SCOPE_B, '运维')?.hot_relations.find((r) => r.text === 'normal-doc');
    normalCreatedAt = rel?.createdAt ?? 0;
    assert.ok(normalCreatedAt > 0);

    countsBaseline = (await call('GET', `/api/governance/counts?scope=${SCOPE_B}`)).body;

    const r1 = await call('POST', '/api/governance/memories', {
      scope: SCOPE_B,
      title: '续费宽限规则',
      anchor: '处理套餐',
      content: '到期后进入续费宽限期，宽限期内仍可用。',
      keywords: ['renew-timeout-xyz'],
      associations: [{ type: 'wiki', target: { group: '运维', relation: '已删除文档' } }],
    });
    assert.equal(r1.status, 200, JSON.stringify(r1.body));
    assert.equal(r1.body.ok, true);
    id1 = r1.body.memory.id;
    assert.equal(r1.body.memory.unresolved, 1);

    const r2 = await call('POST', '/api/governance/memories', {
      scope: SCOPE_B,
      title: '套餐续费失败重试',
      anchor: '处理套餐',
      content: '续费失败后重试三次再告警。',
      keywords: ['套餐'],
      associations: [],
    });
    assert.equal(r2.status, 200, JSON.stringify(r2.body));
    id2 = r2.body.memory.id;

    const r3 = await call('POST', '/api/governance/memories', {
      scope: SCOPE_B,
      title: '网关续费降级开关',
      anchor: '部署运维',
      content: '大促期间续费链路可手动降级。',
      keywords: ['网关'],
      associations: [],
    });
    assert.equal(r3.status, 200, JSON.stringify(r3.body));
    id3 = r3.body.memory.id;

    const list = await call('GET', memUrl(SCOPE_B));
    assert.equal(list.status, 200);
    assert.equal(list.body.items.length, 3);
    assert.equal(list.body.searchMode, 'hybrid');

    const acts = await call('GET', `/api/governance/memories/activities?scope=${SCOPE_B}`);
    assert.equal(acts.status, 200);
    assert.equal(acts.body.items.length, 3);
    assert.ok(acts.body.items.every((a: any) => a.kind === 'new' && a.scope === SCOPE_B));

    const cands = await call('GET', `/api/governance/memories/wiki-candidates?scope=${SCOPE_B}&q=normal`);
    assert.equal(cands.status, 200);
    assert.deepEqual(cands.body.items, [{ group: '运维', relation: 'normal-doc' }]);
    const candsAll = await call('GET', `/api/governance/memories/wiki-candidates?scope=${SCOPE_B}`);
    assert.equal(candsAll.body.items.some((c: any) => c.group === MEMORY_GROUP_KEY), false, '候选不得包含记忆组');
  });

  it('HTTP 校验错误 / 404 / PATCH 幂等', async () => {
    const bad = await call('POST', '/api/governance/memories', {
      scope: SCOPE_B, title: '', anchor: 'a', content: 'c', keywords: [], associations: [],
    });
    assert.equal(bad.status, 400);
    assert.equal(bad.body.code, 'MEMORY_VALIDATION');
    assert.ok(bad.body.details?.errors?.title);

    const missing = await call('PATCH', '/api/governance/memories/m_not_exist', {
      scope: SCOPE_B, title: 't', anchor: 'a', content: 'c', keywords: [], associations: [],
    });
    assert.equal(missing.status, 404);
    assert.equal(missing.body.code, 'MEMORY_NOT_FOUND');

    const delMissing = await call('DELETE', `/api/governance/memories/m_not_exist?scope=${SCOPE_B}`);
    assert.equal(delMissing.status, 404);

    const upd = await call('PATCH', `/api/governance/memories/${id2}`, {
      scope: SCOPE_B, title: '套餐续费失败重试（已修订）', anchor: '处理套餐',
      content: '续费失败后重试五次再告警。', keywords: ['套餐', '重试'], associations: [],
    });
    assert.equal(upd.status, 200);
    assert.equal(upd.body.changed, true);
    assert.equal(upd.body.memory.id, id2);

    const same = await call('PATCH', `/api/governance/memories/${id2}`, {
      scope: SCOPE_B, title: '套餐续费失败重试（已修订）', anchor: '处理套餐',
      content: '续费失败后重试五次再告警。', keywords: ['套餐', '重试'], associations: [],
    });
    assert.equal(same.status, 200);
    assert.equal(same.body.changed, false);
  });

  it('分类页彻底隔离：docs / lifecycleCounts / changeCounts / 红点 / counts 不含记忆', async () => {
    const stats = summarizeDocsTime(SCOPE_B);
    assert.equal(stats.docs, 1, 'summarizeDocsTime 只计普通文档');
    assert.equal(stats.maxCreatedAt, normalCreatedAt);
    assert.equal(stats.maxUpdatedAt, 0, '记忆编辑/新建不抬 docsMaxUpdatedAt');

    const docs = await call('GET', `/api/governance/docs?scope=${SCOPE_B}&limit=200&since=24h`);
    assert.equal(docs.status, 200);
    assert.equal(docs.body.total, 1);
    assert.equal(docs.body.items.length, 1);
    assert.equal(docs.body.items[0].group, '运维');
    assert.equal(docs.body.lifecycleCounts.all, 1);
    assert.equal(docs.body.lifecycleCounts.wiki, 1);
    assert.deepEqual(docs.body.changeCounts, { new: 1, updated: 0 });
    assert.equal(docs.body.docsMaxCreatedAt, normalCreatedAt);
    assert.equal(docs.body.docsMaxUpdatedAt, 0);

    const filtered = await call('GET', `/api/governance/docs?scope=${SCOPE_B}&group=${encodeURIComponent(MEMORY_GROUP_KEY)}`);
    assert.equal(filtered.body.items.length, 0, '按记忆组筛分类列表也必须为空');

    const counts = await call('GET', `/api/governance/counts?scope=${SCOPE_B}`);
    assert.equal(counts.body.docs, countsBaseline.docs);
    assert.equal(counts.body.docs, 1);
    assert.equal(counts.body.docsMaxCreatedAt, countsBaseline.docsMaxCreatedAt);
    assert.equal(counts.body.docsMaxUpdatedAt, countsBaseline.docsMaxUpdatedAt);
  });

  it('记忆检索：标签限定 + 锚点 contain_all + 关键词命中 + embedding 不可用降级全文', async () => {
    const byText = await call('GET', memUrl(SCOPE_B, 'q=' + encodeURIComponent('续费')));
    assert.equal(byText.status, 200);
    assert.equal(byText.body.searchMode, 'fulltext', '无 embedding 配置应降级全文');
    assert.ok(String(byText.body.degradedReason ?? '').length > 0);
    const textIds = new Set(byText.body.items.map((m: any) => m.id));
    assert.equal(textIds.has(id1), true);
    assert.equal(textIds.has(id2), true);
    assert.equal(textIds.has(id3), true);
    assert.ok(byText.body.items.every((m: any) => memoryRelations(SCOPE_B).some((r) => r.text === m.relationKey)), '结果全部属于记忆组');

    const byAnchor = await call('GET', memUrl(SCOPE_B, `q=${encodeURIComponent('续费')}&anchor=${encodeURIComponent('处理套餐')}`));
    assert.equal(byAnchor.status, 200);
    const anchorIds = new Set(byAnchor.body.items.map((m: any) => m.id));
    assert.deepEqual(anchorIds, new Set([id1, id2]));
    assert.equal(byAnchor.body.searchMode, 'fulltext');

    const anchorOnly = await call('GET', memUrl(SCOPE_B, `anchor=${encodeURIComponent('处理套餐')}`));
    assert.equal(anchorOnly.status, 200);
    assert.deepEqual(new Set(anchorOnly.body.items.map((m: any) => m.id)), new Set([id1, id2]));

    const byKeyword = await call('GET', memUrl(SCOPE_B, `q=${encodeURIComponent('renew-timeout-xyz')}`));
    assert.deepEqual(byKeyword.body.items.map((m: any) => m.id), [id1]);

    const none = await call('GET', memUrl(SCOPE_B, `q=${encodeURIComponent('zzzqqqxxxnoexisttoken')}`));
    assert.equal(none.status, 200);
    assert.deepEqual(none.body.items, []);
  });

  it('ki_search（executeSearch）来源分区（REQ-20261225-003）：默认 all=wiki+记忆分区、不混在 results；tags 只作用 wiki 分区', async () => {
    // 默认 all：results 恒为 wiki（不含记忆组），记忆在 memories 分区（title/anchor/content，无 keywords）
    const all = await executeSearch({ scope: SCOPE_B, query: '续费', mode: 'fulltext', limit: 20 });
    assert.equal(all.ok, true, all.ok ? '' : (all as { error: string }).error);
    if (!all.ok) return;
    const allGroups = new Set(all.results.map((r) => r.group));
    assert.equal(allGroups.has(MEMORY_GROUP_KEY), false, 'results 不得包含记忆组（记忆进 memories 分区）');
    assert.equal(allGroups.has('运维'), true, '普通文档照常返回');
    assert.ok(Array.isArray(all.memories) && all.memories.length >= 3, '默认同时搜记忆');
    assert.ok(all.memories!.every((m) => typeof m.title === 'string' && typeof m.anchor === 'string' && typeof m.content === 'string'));
    assert.equal(all.memories!.some((m) => 'keywords' in (m as unknown as Record<string, unknown>)), false, '记忆分区不展示关键词');

    // source=wiki：不返回记忆分区
    const wikiOnly = await executeSearch({ scope: SCOPE_B, query: '续费', mode: 'fulltext', limit: 20, source: 'wiki' });
    assert.equal(wikiOnly.ok, true);
    if (!wikiOnly.ok) return;
    assert.equal(wikiOnly.results.some((r) => r.group === MEMORY_GROUP_KEY), false, '只搜 wiki 不含记忆');
    assert.equal(wikiOnly.memories, undefined, 'source=wiki 不返回 memories 分区');
    assert.equal(new Set(wikiOnly.results.map((r) => r.group)).has('运维'), true);

    // source=memory：results 为空数组，只返回记忆
    const memOnly = await executeSearch({ scope: SCOPE_B, query: '续费', mode: 'fulltext', limit: 20, source: 'memory' });
    assert.equal(memOnly.ok, true);
    if (!memOnly.ok) return;
    assert.deepEqual(memOnly.results, []);
    assert.ok((memOnly.memories ?? []).length >= 3);

    // tags 仅作用 wiki 分区：传 T 时 wiki 仍不含记忆，记忆分区照常返回
    const withTag = await executeSearch({ scope: SCOPE_B, query: '续费', mode: 'fulltext', limit: 20, tags: MEMORY_TAG });
    assert.equal(withTag.ok, true);
    if (!withTag.ok) return;
    assert.equal(withTag.results.some((r) => r.group === MEMORY_GROUP_KEY), false);
    assert.ok((withTag.memories ?? []).length >= 3);

    // 混传 tags 仍按 OR 并集处理 wiki 分区
    const orUnion = await executeSearch({ scope: SCOPE_B, query: '续费', mode: 'fulltext', limit: 20, tags: `${MEMORY_TAG},other-tag` });
    assert.equal(orUnion.ok, true);
    if (!orUnion.ok) return;
    assert.equal(new Set(orUnion.results.map((r) => r.group)).has('运维'), true);
  });

  it('operation-coordinator 登记：记忆写 op=write，读 op=read', () => {
    assert.equal(kindForOperation('memory-save'), 'write');
    assert.equal(kindForOperation('memory-delete'), 'write');
    assert.equal(kindForOperation('memory-list-api'), 'read');
    assert.equal(kindForOperation('memory-activities-api'), 'read');
    assert.equal(kindForOperation('memory-wiki-candidates-api'), 'read');
    assert.equal(kindForOperation('memory-use-api'), 'read');
  });
});

/* ══════════════════════════════════════════════════════════
 * F/G. 导出 / 导入
 * ══════════════════════════════════════════════════════════ */
describe('F/G. export memories/ 与 import 记忆目录分流', () => {
  let exportDir = '';
  const exportedIds: string[] = [];

  it('全量导出 memories/（无 frontmatter 的 md + 同名 json + marker）；显式 --group 目录名同为 memories/；import 幂等与 JSON-only 变更', async () => {
    exportDir = path.join(tmpRoot, 'export-out');
    const exp = handleExport({ scope: SCOPE_B, output: exportDir });
    assert.equal(exp.ok, true);
    assert.ok(exp.stats.exported >= 4, `应导出 1 篇普通 + 3 条记忆，实际 ${exp.stats.exported}`);
    const exportedMemDir = path.join(exportDir, SCOPE_B, MEMORY_DIR_NAME);
    assert.equal(fs.existsSync(path.join(exportedMemDir, MEMORY_DIR_MARKER_FILE)), true);
    const marker = JSON.parse(fs.readFileSync(path.join(exportedMemDir, MEMORY_DIR_MARKER_FILE), 'utf-8')) as Record<string, any>;
    assert.equal(marker.kind, 'ki-memory-directory');
    assert.equal(marker.tag, MEMORY_TAG);

    const files = fs.readdirSync(exportedMemDir);
    const mdFiles = files.filter((f) => f.endsWith('.md')).sort();
    const jsonFiles = files.filter((f) => f.endsWith('.json') && f !== MEMORY_DIR_MARKER_FILE).sort();
    assert.equal(mdFiles.length, 3);
    assert.equal(jsonFiles.length, 3);

    for (const md of mdFiles) {
      const text = fs.readFileSync(path.join(exportedMemDir, md), 'utf-8');
      assert.equal(text.startsWith('---'), false, '记忆 md 不带普通 frontmatter');
      assert.match(text, /^# /);
    }
    for (const jf of jsonFiles) {
      const meta = JSON.parse(fs.readFileSync(path.join(exportedMemDir, jf), 'utf-8')) as Record<string, any>;
      exportedIds.push(meta.id);
      assert.ok(meta.id && meta.title && meta.anchor);
      assert.equal('memoryId' in meta, false);
      for (const a of meta.associations ?? []) {
        assert.equal(a.type, 'wiki');
        assert.ok(a.target.group && a.target.relation);
      }
    }
    assert.equal(new Set(exportedIds).size, 3);

    const normalMd = fs.readFileSync(path.join(exportDir, SCOPE_B, '运维', 'normal-doc.md'), 'utf-8');
    assert.match(normalMd, /^---\ngroupPath: 运维\n/);

    // 显式 --group 导出记忆组：目录名固定 memories/ 而非 __memory__
    const outGroup = path.join(tmpRoot, 'export-group');
    const expG = handleExport({ scope: SCOPE_B, group: MEMORY_GROUP_KEY, output: outGroup });
    assert.equal(expG.ok, true);
    assert.equal(fs.existsSync(path.join(outGroup, MEMORY_DIR_NAME, MEMORY_DIR_MARKER_FILE)), true);
    assert.equal(fs.existsSync(path.join(outGroup, MEMORY_GROUP_KEY)), false);
    assert.equal(fs.readdirSync(path.join(outGroup, MEMORY_DIR_NAME)).filter((f) => f.endsWith('.md')).length, 3);

    // 导入到 SCOPE_C（sourceDir = 导出外层父目录 → 需识别 <src>/<scope>/memories）
    initScope(SCOPE_C);
    const imp1 = await handleDirectImport({ scope: SCOPE_C, sourceDir: exportDir, vector: false });
    assert.equal(imp1.ok, true);
    const mi1 = imp1.memoryImport!;
    assert.ok(mi1);
    assert.equal(mi1.created, 3);
    assert.equal(mi1.updated, 0);
    assert.equal(mi1.unchanged, 0);
    assert.equal(mi1.errors.length, 0);
    assert.deepEqual(mi1.unresolvedAssociations.map((u) => `${u.group}/${u.relation}`), ['运维/已删除文档']);

    const groupsC = [...readAllGroupCaches(SCOPE_C).keys()];
    assert.equal(groupsC.includes(MEMORY_GROUP_KEY), true);
    assert.equal(groupsC.some((g) => g.includes(MEMORY_DIR_NAME)), false, 'memories 不得成为普通 Group');
    assert.equal(groupsC.includes(`${SCOPE_B}/运维`), true, `普通文档应落 ${SCOPE_B}/运维，实际 ${JSON.stringify(groupsC)}`);

    const listC = memory.listMemories(SCOPE_C);
    assert.equal(listC.length, 3);
    const target = listC.find((m) => m.unresolved === 1)!;
    assert.ok(target, '未解析关联应保留');

    // 幂等重导
    const imp2 = await handleDirectImport({ scope: SCOPE_C, sourceDir: exportDir, vector: false });
    assert.equal(imp2.ok, true);
    assert.equal(imp2.memoryImport?.created, 0);
    assert.equal(imp2.memoryImport?.updated, 0);
    assert.equal(imp2.memoryImport?.unchanged, 3);
    assert.equal(memory.listMemories(SCOPE_C).length, 3);

    // 只改 JSON 的 associations（md 不动）→ 重导判定变更
    const outMod = path.join(tmpRoot, 'export-out-mod');
    fs.cpSync(exportDir, outMod, { recursive: true });
    const modMemDir = path.join(outMod, SCOPE_B, MEMORY_DIR_NAME);
    const targetJsonPath = path.join(modMemDir, `${target.relationKey}.json`);
    const meta = JSON.parse(fs.readFileSync(targetJsonPath, 'utf-8')) as Record<string, any>;
    meta.associations = [{ type: 'wiki', target: { group: `${SCOPE_B}/运维`, relation: 'normal-doc' } }];
    fs.writeFileSync(targetJsonPath, JSON.stringify(meta, null, 2));

    const imp3 = await handleDirectImport({ scope: SCOPE_C, sourceDir: outMod, vector: false });
    assert.equal(imp3.ok, true);
    assert.equal(imp3.memoryImport?.updated, 1, '只改 JSON 也应判变更');
    assert.equal(imp3.memoryImport?.unchanged, 2);
    assert.equal(imp3.memoryImport?.created, 0);
    const updatedMem = memory.listMemories(SCOPE_C).find((m) => m.id === target.id)!;
    assert.equal(updatedMem.associations.length, 1);
    assert.equal(updatedMem.associations[0]!.resolved, true);
    assert.equal(updatedMem.unresolved, 0);
    assert.equal(updatedMem.id, target.id, '重导 id 不变');
    assert.ok(memory.listActivities(SCOPE_C).some((a) => a.kind === 'updated' && a.text.includes('ki import 覆盖更新记忆')));
  });

  it('D1 严格：孤立 md / 损坏 json / 缺 id / 超限 json 逐条报错且不落 KB、不降级普通组；合法记忆照常导入', async () => {
    initScope(SCOPE_IMP);
    const pack = path.join(tmpRoot, 'pack-strict');
    const mdir = path.join(pack, MEMORY_DIR_NAME);
    fs.mkdirSync(mdir, { recursive: true });
    fs.writeFileSync(path.join(mdir, MEMORY_DIR_MARKER_FILE), JSON.stringify({ kind: 'ki-memory-directory', version: 1 }));

    const validStem = 'valid--abcd';
    fs.writeFileSync(path.join(mdir, `${validStem}.md`), '# 合法记忆\n\n【锚点A】正文A\n');
    fs.writeFileSync(path.join(mdir, `${validStem}.json`), JSON.stringify({
      version: 1, id: 'm_valid_abcd', title: '合法记忆', anchor: '锚点A', content: '正文A',
      keywords: ['k1'], associations: [],
    }, null, 2));

    fs.writeFileSync(path.join(mdir, 'stray.md'), '# 孤立\n\n不应导入');
    fs.writeFileSync(path.join(mdir, 'bad.md'), '# 坏\n\n正文');
    fs.writeFileSync(path.join(mdir, 'bad.json'), '{ not json');
    fs.writeFileSync(path.join(mdir, 'noid.md'), '# 无 id\n\n正文');
    fs.writeFileSync(path.join(mdir, 'noid.json'), JSON.stringify({ title: '无 id', anchor: 'a', keywords: [], associations: [] }));
    fs.writeFileSync(path.join(mdir, 'over.md'), '# 超限\n\n正文');
    fs.writeFileSync(path.join(mdir, 'over.json'), JSON.stringify({ version: 1, id: 'm_over_x', title: 'x'.repeat(150), anchor: 'a', keywords: [], associations: [] }));

    const res = await handleDirectImport({ scope: SCOPE_IMP, sourceDir: pack, vector: false });
    assert.equal(res.ok, true);
    const mi = res.memoryImport!;
    assert.equal(mi.created, 1, `只导入合法 1 条，实际 ${JSON.stringify(mi)}`);
    assert.equal(mi.errors.length, 4, JSON.stringify(mi.errors));
    assert.ok(mi.errors.some((e) => e.path === 'stray.md' && e.error.includes('缺少配套同名 JSON')));
    assert.ok(mi.errors.some((e) => e.path === 'bad.json' && e.error.includes('元数据无效')));
    assert.ok(mi.errors.some((e) => e.path === 'noid.json' && e.error.includes('缺少 id')));
    assert.ok(mi.errors.some((e) => e.error.includes('字段校验失败')));
    assert.equal(res.errors.length, 4, '顶层 errors 同步汇总记忆导入');

    const groups = [...readAllGroupCaches(SCOPE_IMP).keys()];
    assert.deepEqual(groups, [MEMORY_GROUP_KEY], '非法条目不得降级成普通 Group');
    const list = memory.listMemories(SCOPE_IMP);
    assert.equal(list.length, 1);
    assert.equal(list[0]!.id, 'm_valid_abcd');
    assert.equal(list[0]!.anchor, '锚点A');
    const rel = memoryRelations(SCOPE_IMP)[0]!;
    assert.deepEqual(rel.tags, [MEMORY_TAG, anchorTag('锚点A')]);
  });
});

/* ══════════════════════════════════════════════════════════
 * H/I/J. 回收站恢复索引、只读与视图、备份与 prune、混合导入
 * ══════════════════════════════════════════════════════════ */
describe('H/I/J. 恢复索引、只读与视图边界、备份与 prune', () => {
  it('删除后可检索索引摘除、恢复后经 pending 消费重建标签索引并可被记忆检索命中', async () => {
    const allBefore = memory.listMemories(SCOPE_C);
    const victim = allBefore.find((m) => m.title === '续费宽限规则')
      ?? allBefore.find((m) => m.title === '网关续费降级开关')
      ?? allBefore[0]!;
    const victimId = victim.id;
    const victimAnchor = victim.anchor;
    const victimKeyword = victim.keywords[0] ?? '续费';

    // 删除前可检索
    const hitBefore = await call('GET', memUrl(SCOPE_C, `q=${encodeURIComponent(victimKeyword)}`));
    assert.equal(hitBefore.body.items.some((m: any) => m.id === victimId), true);

    // 通过 HTTP DELETE 删除
    const del = await call('DELETE', `/api/governance/memories/${victimId}?scope=${SCOPE_C}`);
    assert.equal(del.status, 200, JSON.stringify(del.body));
    assert.equal(memory.listMemories(SCOPE_C).some((m) => m.id === victimId), false);

    // 删除后检索不再命中该记忆
    const hitAfterDel = await call('GET', memUrl(SCOPE_C, `q=${encodeURIComponent(victimKeyword)}`));
    assert.equal(hitAfterDel.body.items.some((m: any) => m.id === victimId), false, '删除后不应再被检索命中');

    // 回收站恢复（HTTP 路由会触发 scheduleConsume；测试里显式消费 pending 同步等待）
    const trash = listTrash(SCOPE_C);
    const item = trash.items.find((t) => t.group === MEMORY_GROUP_KEY)!;
    assert.ok(item);
    const restored = await call('POST', '/api/governance/trash/restore', {
      scope: SCOPE_C, group: item.group, dirName: item.dirName,
    });
    assert.equal(restored.status, 200, JSON.stringify(restored.body));
    assert.equal(restored.body.lifecycle, 'wiki');

    const consumed = await consumePending(SCOPE_C);
    // 无 embedding 配置时 dense 重建必然失败（保留在 pending 重试），但 FTS 重建成功即可全文命中
    for (const f of consumed.failed) {
      assert.match(f.reason, /embedding|向量|apiKey/i, JSON.stringify(f));
    }

    // 索引重建后：FTS 命中 + 标签（T + 锚点）保留
    const relAfter = memoryRelations(SCOPE_C).find((r) => r.text === victim.relationKey)!;
    assert.deepEqual(relAfter.tags, [MEMORY_TAG, anchorTag(victimAnchor)]);
    const hitAfterRestore = await call('GET', memUrl(SCOPE_C, `q=${encodeURIComponent(victimKeyword)}&anchor=${encodeURIComponent(victimAnchor)}`));
    assert.equal(hitAfterRestore.body.items.some((m: any) => m.id === victimId), true, '恢复并重建索引后应可检索命中');
  });

  it('视图只读聚合成员库记忆并标来源库；视图下写操作被拒绝（VIEW_NOT_WRITABLE）', async () => {
    createView(loadConfig(), VIEW, [SCOPE_B, SCOPE_C]);
    const viewList = await call('GET', memUrl(VIEW, 'view=1'));
    assert.equal(viewList.status, 200, JSON.stringify(viewList.body));
    assert.equal(viewList.body.view, VIEW);
    assert.deepEqual(viewList.body.members, [SCOPE_B, SCOPE_C]);
    const scopesInItems = new Set(viewList.body.items.map((m: any) => m.scope));
    assert.equal(scopesInItems.has(SCOPE_B), true);
    assert.equal(scopesInItems.has(SCOPE_C), true);
    assert.ok(viewList.body.items.some((m: any) => m.title === '续费宽限规则'));

    const acts = await call('GET', `/api/governance/memories/activities?scope=${VIEW}`);
    assert.equal(acts.status, 200);
    assert.equal(acts.body.view, VIEW);
    assert.ok(acts.body.items.length >= 4);

    const wPost = await call('POST', '/api/governance/memories', {
      scope: VIEW, title: '视图写', anchor: 'a', content: 'c', keywords: [], associations: [],
    });
    assert.equal(wPost.status, 409, JSON.stringify(wPost.body));
    assert.equal(wPost.body.code, 'VIEW_NOT_WRITABLE');

    const wDel = await call('DELETE', `/api/governance/memories/${victimIdFromView(viewList.body.items)}?scope=${VIEW}`);
    assert.equal(wDel.status, 409, JSON.stringify(wDel.body));
    assert.equal(wDel.body.code, 'VIEW_NOT_WRITABLE');

    function victimIdFromView(items: Array<Record<string, any>>): string {
      return String(items[0]?.id ?? 'm_none');
    }
  });

  it('只读 scope：记忆新建/编辑/删除被拒（SCOPE_READONLY）且磁盘零写入', async () => {
    initScope(SCOPE_RO);
    // 先用写锁外的直写方式放一条记忆（模拟存量），再验证只读门禁
    const seedScope = SCOPE_RO;
    const kbDir = getKbDir(seedScope);
    memStore.writeMemories(seedScope, [{
      id: 'm_seed_ro', title: '只读库存量记忆', anchor: '锚点RO', content: '只读库内容',
      keywords: [], associations: [], createdAt: 1, updatedAt: 1, scope: seedScope,
      source: 'seed', relationKey: '只读库存量记忆--ro', history: [],
    }]);
    const before = fs.readFileSync(path.join(kbDir, '.memory', 'memories.json'), 'utf-8');

    const post = await call('POST', '/api/governance/memories', {
      scope: SCOPE_RO, title: '写入尝试', anchor: 'a', content: 'c', keywords: [], associations: [],
    });
    assert.equal(post.status, 409, JSON.stringify(post.body));
    assert.equal(post.body.code, 'SCOPE_READONLY');

    const upd = await call('PATCH', `/api/governance/memories/m_seed_ro`, {
      scope: SCOPE_RO, title: '改标题', anchor: 'a', content: 'c', keywords: [], associations: [],
    });
    assert.equal(upd.status, 409, JSON.stringify(upd.body));
    assert.equal(upd.body.code, 'SCOPE_READONLY');

    const del = await call('DELETE', `/api/governance/memories/m_seed_ro?scope=${SCOPE_RO}`);
    assert.equal(del.status, 409, JSON.stringify(del.body));
    assert.equal(del.body.code, 'SCOPE_READONLY');

    const after = fs.readFileSync(path.join(kbDir, '.memory', 'memories.json'), 'utf-8');
    assert.equal(after, before, '只读库磁盘零写入');

    // 读接口仍可用
    const list = await call('GET', memUrl(SCOPE_RO));
    assert.equal(list.status, 200);
    assert.equal(list.body.items.length, 1);
  });

  it('备份快照包含 .memory 元数据；pruneStale 快照不包含记忆', async () => {
    const backup = executeBackup({ scope: SCOPE_B });
    assert.equal(backup.ok, true);
    assert.ok(backup.snapshotPath && fs.existsSync(backup.snapshotPath));
    // tar -tzf 查快照中含 .memory/memories.json
    const proc = await import('node:child_process');
    const listing = proc.execFileSync('tar', ['-tzf', backup.snapshotPath!], { encoding: 'utf-8' });
    assert.match(listing, /\.memory\/memories\.json/);
    assert.match(listing, /\.memory\/activities\.json/);

    const snap = readPruneLibSnapshot(SCOPE_B, '');
    assert.equal(snap.items.some((i) => i.group === MEMORY_GROUP_KEY), false, 'prune 快照不含记忆');
    assert.equal(Object.keys(snap.groupDocs).includes(MEMORY_GROUP_KEY), false);
  });

  it('混合导入：普通 markdown 子目录 + memories/ 同包，普通进各自 Group、记忆进记忆组且顶层 errors 汇总', async () => {
    initScope(SCOPE_IMP3);
    const pack = path.join(tmpRoot, 'mixed-pack');
    fs.mkdirSync(path.join(pack, '业务'), { recursive: true });
    fs.mkdirSync(path.join(pack, MEMORY_DIR_NAME), { recursive: true });
    fs.writeFileSync(path.join(pack, '业务', 'doc1.md'), '# 业务文档\n\n这是普通文档内容', 'utf-8');
    fs.writeFileSync(path.join(pack, MEMORY_DIR_NAME, MEMORY_DIR_MARKER_FILE), JSON.stringify({ kind: 'ki-memory-directory', version: 1 }));
    fs.writeFileSync(path.join(pack, MEMORY_DIR_NAME, 'mem1--1234.md'), '# 记忆一\n\n【锚点M】记忆正文M\n');
    fs.writeFileSync(path.join(pack, MEMORY_DIR_NAME, 'mem1--1234.json'), JSON.stringify({
      version: 1, id: 'm_mix_1234', title: '记忆一', anchor: '锚点M', keywords: ['混导'], associations: [],
    }));
    fs.writeFileSync(path.join(pack, MEMORY_DIR_NAME, 'orphan.md'), '# 孤立\n\n无 json');

    const res = await handleDirectImport({ scope: SCOPE_IMP3, sourceDir: pack, vector: false });
    assert.equal(res.ok, true);
    assert.equal(res.createdTotal, 1, '普通文档导入 1 篇');
    assert.equal(res.memoryImport?.created, 1, '记忆导入 1 条');
    assert.equal(res.memoryImport?.errors.length, 1);
    assert.equal(res.errors.length, 1, '记忆错误并入顶层 errors');
    const groups = [...readAllGroupCaches(SCOPE_IMP3).keys()].sort();
    assert.deepEqual(groups, [MEMORY_GROUP_KEY, '业务'].sort());
    assert.equal(memory.listMemories(SCOPE_IMP3).length, 1);
    assert.equal(loadGroupCache(SCOPE_IMP3, '业务')?.hot_relations.length, 1);
    assert.equal(memoryRelations(SCOPE_IMP3).length, 1);
  });
});

/* ══════════════════════════════════════════════════════════
 * K. OCR 修复回归：恢复 fail-closed / 检索锚点精确 / count 接口 / DELETE scope 读 body
 * ══════════════════════════════════════════════════════════ */
describe('K. OCR 复审修复点回归', () => {
  it('记忆恢复：元数据快照缺失/损坏时 fail-closed 拒绝且保留回收站条目、不写 KB 半态', async () => {
    initScope(SCOPE_IMP2);
    const created = await memory.createMemory(SCOPE_IMP2, {
      title: '恢复校验记忆', anchor: '锚点R', content: '恢复校验正文', keywords: ['k'], associations: [],
    });
    await memory.deleteMemory(SCOPE_IMP2, created.id);
    const item = listTrash(SCOPE_IMP2).items[0]!;
    assert.ok(item.memorySnapshot);

    // 破坏回收站 meta.json 的 memorySnapshot（去掉 id）
    const metaDir = path.join(getKbDir(SCOPE_IMP2), '.trash', MEMORY_GROUP_KEY, item.dirName, 'meta.json');
    const meta = JSON.parse(fs.readFileSync(metaDir, 'utf-8')) as Record<string, any>;
    meta.memorySnapshot = { title: '缺 id 的坏快照' };
    fs.writeFileSync(metaDir, JSON.stringify(meta));

    const restored = await withScopeWriteLock(SCOPE_IMP2, 'trash-restore', async () =>
      restoreAnyFromTrash({ scope: SCOPE_IMP2, group: item.group, dirName: item.dirName }));
    assert.equal(restored.ok, false);
    assert.equal((restored as { code?: string }).code, 'TRASH_CORRUPTED');
    // 回收站条目必须保留
    assert.equal(listTrash(SCOPE_IMP2).total, 1, '恢复失败不得删除回收站条目');
    // KB 不得留下半态关系
    assert.equal(memoryRelations(SCOPE_IMP2).length, 0, 'fail-closed：不得先写 KB 再失败');
    assert.equal(memory.listMemories(SCOPE_IMP2).length, 0);
  });

  it('记忆检索：锚点带查询词时按元数据精确二次确认（大小写不同不混入）', async () => {
    initScope(SCOPE_IMP2);
    const upper = await memory.createMemory(SCOPE_IMP2, {
      title: '大小写锚点 A', anchor: 'DeployFlow', content: '大小写测试正文', keywords: ['dupword'], associations: [],
    });
    const lower = await memory.createMemory(SCOPE_IMP2, {
      title: '大小写锚点 B', anchor: 'deployflow', content: '大小写测试正文', keywords: ['dupword'], associations: [],
    });
    const q = await call('GET', memUrl(SCOPE_IMP2, `q=dupword&anchor=${encodeURIComponent('DeployFlow')}`));
    assert.equal(q.status, 200);
    const ids = new Set(q.body.items.map((m: any) => m.id));
    assert.equal(ids.has(upper.id), true);
    assert.equal(ids.has(lower.id), false, '不同大小写锚点不应被检索混入');
  });

  it('记忆计数接口 count=1 只返回 total；DELETE 从 body/query 统一解析 scope', async () => {
    const count = await call('GET', memUrl(SCOPE_IMP2, 'count=1'));
    assert.equal(count.status, 200);
    assert.equal(typeof count.body.total, 'number');
    assert.equal(count.body.total, 2);
    assert.equal('items' in count.body, false, 'count 接口不下发全量 items');

    const created = await memory.createMemory(SCOPE_IMP2, {
      title: '删除 scope 测试', anchor: '锚点D', content: '删除正文', keywords: [], associations: [],
    });
    // 仅传 body.scope（query 不带 scope）应命中正确库而不是 default
    const del = await call('DELETE', `/api/governance/memories/${created.id}`, { scope: SCOPE_IMP2 });
    assert.equal(del.status, 200, JSON.stringify(del.body));
    assert.equal(del.body.scope, SCOPE_IMP2);
    assert.equal(memory.listMemories(SCOPE_IMP2).some((m) => m.id === created.id), false);
  });
});

/* ══════════════════════════════════════════════════════════
 * L. 第二轮 OCR 复审修复回归：import 桶化不串改、JSON 反向严格、恢复先校验后写、tagsAll 空集拒绝
 * ══════════════════════════════════════════════════════════ */
describe('L. 第二轮 OCR 修复回归', () => {
  it('同包「新增一条 + 更新已有」不会因 unshift 下标错位串改其他记忆；只缺 md 的孤立 json 报错', async () => {
    initScope(SCOPE_RO === '' ? 'x' : 'mem-gov-l1');
    const scope = `mem-gov-l1-${Date.now()}`;
    // 配置里需注册 scope? scopeMode=default 允许任意合法名
    initScope(scope);
    const a = await memory.createMemory(scope, { title: '旧A', anchor: 'A', content: '旧正文A', keywords: [], associations: [] });
    const b = await memory.createMemory(scope, { title: '旧B', anchor: 'B', content: '旧正文B', keywords: [], associations: [] });
    const pack = path.join(tmpRoot, 'pack-order');
    const mdir = path.join(pack, MEMORY_DIR_NAME);
    fs.mkdirSync(mdir, { recursive: true });
    fs.writeFileSync(path.join(mdir, MEMORY_DIR_MARKER_FILE), JSON.stringify({ kind: 'ki-memory-directory', version: 1 }));
    fs.writeFileSync(path.join(mdir, 'new--1111.md'), '# 新C\n\n【C】新正文C\n');
    fs.writeFileSync(path.join(mdir, 'new--1111.json'), JSON.stringify({ version: 1, id: 'm_newc_1111', title: '新C', anchor: 'C', content: '新正文C', keywords: [], associations: [] }));
    fs.writeFileSync(path.join(mdir, 'olda--2222.md'), '# 旧A改\n\n【A】旧正文A改\n');
    fs.writeFileSync(path.join(mdir, 'olda--2222.json'), JSON.stringify({ version: 1, id: a.id, title: '旧A改', anchor: 'A', content: '旧正文A改', keywords: [], associations: [] }));
    // 仅 .json 无 .md（反向孤立）
    fs.writeFileSync(path.join(mdir, 'metaonly--3333.json'), JSON.stringify({ version: 1, id: 'm_metaonly', title: '仅元数据', anchor: 'M', keywords: [], associations: [] }));

    const res = await handleDirectImport({ scope, sourceDir: pack, vector: false });
    assert.equal(res.ok, true);
    const mi = res.memoryImport!;
    assert.equal(mi.created, 1);
    assert.equal(mi.updated, 1);
    assert.ok(mi.errors.some((e) => e.path === 'metaonly--3333.json' && e.error.includes('缺少配套同名 Markdown')), JSON.stringify(mi.errors));

    const after = memory.listMemories(scope);
    const byId = new Map(after.map((m) => [m.id, m]));
    assert.equal(byId.get(b.id)?.title, '旧B', '无关旧记忆不得被串改');
    assert.equal(byId.get(a.id)?.content, '旧正文A改', '目标旧记忆必须被正确更新');
    assert.equal(byId.get('m_newc_1111')?.title, '新C');
    assert.equal(byId.size, 3);
  });

  it('tagsAll 归一化后为空时拒绝（不静默退化为不过滤）', async () => {
    const { fullTextSearch } = await import('../src/lib/vector-client.js');
    await assert.rejects(
      () => fullTextSearch({ scope: SCOPE_B, query: '续费', tagsAll: ['   ', ''] }),
      (err: any) => /tagsAll|不能为空/.test(String(err?.message ?? '')),
    );
  });

  it('记忆恢复：memories.json 损坏时按 fail-closed 拒绝且 KB/回收站均不被半写', async () => {
    const scope = `mem-gov-l2-${Date.now()}`;
    initScope(scope);
    const created = await memory.createMemory(scope, { title: '坏存储恢复', anchor: 'R2', content: '正文R2', keywords: [], associations: [] });
    await memory.deleteMemory(scope, created.id);
    const item = listTrash(scope).items[0]!;
    // 把 memories.json 写坏（非法 JSON），触发 readMemories 读取抛错
    const memFile = path.join(getKbDir(scope), '.memory', 'memories.json');
    fs.writeFileSync(memFile, '{ broken json');
    const restored = await withScopeWriteLock(scope, 'trash-restore', async () =>
      restoreAnyFromTrash({ scope, group: item.group, dirName: item.dirName }));
    assert.equal(restored.ok, false);
    assert.equal((restored as { code?: string }).code, 'TRASH_CORRUPTED');
    assert.equal(listTrash(scope).total, 1, '回收站条目保留');
    // 注意：createMemory 写入后 deleteMemory 已清空 KB 关系；失败恢复不得重新写入
    assert.equal(memoryRelations(scope).length, 0, 'KB 不得被先写半态');
    // local KB 的 __memory__ 片段在删除时保留空对象/壳，只要不含该记忆正文即可
    const kb = readJson<Record<string, string>>(getLocalKbDir(scope, MEMORY_GROUP_KEY)) ?? {};
    assert.equal(Object.values(kb).some((t) => typeof t === 'string' && t.includes('正文R2')), false, 'local KB 无半写正文');
  });
});
