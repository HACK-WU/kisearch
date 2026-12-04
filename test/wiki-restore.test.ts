/**
 * wiki-restore.test.ts —— 回收站 wiki 快照与恢复重写（REQ-20261204-001 · S-03）
 *
 * 契约：
 *   - 删除文档时回收站条目记录 `wikiSnapshot`（file / existed / removed）
 *   - 恢复时按 **KB 正文**把 wiki 文件写回（不依赖 snapshot.file，配置可能已变）
 *   - 三态：无快照不重写 / existed=false 不凭空创建 / wikiSync 已关时如实回执
 *   - 组级删除：`unlinkDir` 删整目录；**根组拒绝**（否则会清空整个 wiki 仓库）
 *
 * 运行：npx jiti test/wiki-restore.test.ts
 */
import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import path from 'path';
import os from 'os';
import { registerTestScope, cleanupTestConfig, testConfigPath } from './test-config.js';

const vectorClient = await import('../src/lib/vector-client.js');
(vectorClient as any).ensureVectorAvailable = async () => ({ available: true, reason: undefined });
(vectorClient as any).vectorDelete = async () => ({ deleted: 1, failedIds: [], errors: [] });

const { executeDeleteRelation } = await import('../src/delete-relation.js');
const { restoreFromTrash, restoreGroupFromTrash } = await import('../src/lib/trash-service.js');
const { readTrashItem, listTrash, writeGroupTrashItem } = await import('../src/lib/trash-store.js');
const { unlinkDir } = await import('../src/lib/wiki-sync.js');
const { resolveWikiDocPath } = await import('../src/lib/wiki-doc-path.js');
const { ensureScopeDir } = await import('../src/lib/store.js');
const { getKbDir } = await import('../src/lib/scope.js');
const { resetConfigCache } = await import('../src/lib/config.js');

let seq = 0;
after(() => cleanupTestConfig());

function configureWikiSync(scope: string, wikiDir: string | null): void {
  const base = JSON.parse(fs.readFileSync(testConfigPath, 'utf-8'));
  const entry = { ...(base.scopes[scope] ?? {}) };
  if (wikiDir === null) delete entry.wikiSync;
  else entry.wikiSync = { enabled: true, sourceDir: wikiDir };
  base.scopes[scope] = entry;
  fs.writeFileSync(testConfigPath, JSON.stringify(base), 'utf-8');
  resetConfigCache();
}

/** 造一篇文档：KB + cache + 可选 wiki 文件 */
function seedDoc(
  scope: string,
  group: string,
  relation: string,
  opts: { content?: string; makeWikiFile?: boolean } = {},
): { wikiDir: string; wikiFile: string; kbDir: string } {
  ensureScopeDir(scope);
  const kbDir = getKbDir(scope);
  const content = opts.content ?? '# 正文\n\n内容';

  const rel: Record<string, unknown> = {
    id: `rel_${relation}`, text: relation, score: 1, useCount: 0, lastUsedTime: null, isImported: true, memoryIds: ['m1'],
  };
  const cachePath = path.join(kbDir, 'relations-cache.json');
  const existing = fs.existsSync(cachePath) ? JSON.parse(fs.readFileSync(cachePath, 'utf-8')) : null;
  const groups = existing?.groups ?? {};
  groups[group] = { hot_relations: [rel], keywords: [] };
  fs.writeFileSync(cachePath, JSON.stringify({
    version: 1, scope, partition_config: {}, groups, updatedAt: new Date().toISOString(),
  }), 'utf-8');

  fs.mkdirSync(path.join(kbDir, group), { recursive: true });
  const kbIndex = path.join(kbDir, group, 'index.json');
  const kbData = fs.existsSync(kbIndex) ? JSON.parse(fs.readFileSync(kbIndex, 'utf-8')) : {};
  kbData[relation] = content;
  fs.writeFileSync(kbIndex, JSON.stringify(kbData), 'utf-8');

  const p = resolveWikiDocPath(scope, group, relation);
  const wikiFile = p.file ?? '';
  if (opts.makeWikiFile !== false) {
    fs.mkdirSync(path.dirname(wikiFile), { recursive: true });
    fs.writeFileSync(wikiFile, content, 'utf-8');
  }
  return { wikiDir: p.root ?? '', wikiFile, kbDir };
}

function freshScope(wikiDir?: string): { scope: string; wikiDir: string } {
  seq += 1;
  const scope = `wrs-${Date.now()}-${seq}`;
  registerTestScope(scope);
  const dir = wikiDir ?? fs.mkdtempSync(path.join(os.tmpdir(), 'ki-wrs-wiki-'));
  configureWikiSync(scope, dir);
  return { scope, wikiDir: dir };
}

describe('回收站记录 wiki 快照', () => {
  it('删除时记录 file/existed/removed，且文件真被删掉', async () => {
    const { scope } = freshScope();
    const { wikiFile } = seedDoc(scope, 'G', 'doc');
    assert.equal(fs.existsSync(wikiFile), true);

    const r = await executeDeleteRelation({ scope, group: 'G', relation: 'doc' });
    assert.equal(r.ok, true);
    if (!r.ok) return;
    assert.equal(r.result.wikiRemoved, true);
    assert.equal(fs.existsSync(wikiFile), false, 'wiki 文件应被删除');

    // 回收站条目应带 wikiSnapshot
    const list = listTrash(scope, {});
    assert.ok(list.total > 0 || list.items.length > 0, '应有回收站条目');
    const item = list.items[0];
    const found = readTrashItem(scope, item.group, item.dirName);
    assert.ok(found);
    const snap = found!.item.wikiSnapshot;
    assert.ok(snap, '条目应记录 wikiSnapshot');
    assert.equal(snap!.existed, true);
    assert.equal(snap!.removed, true);
  });

  it('wiki 文件本来不存在 → existed=false，恢复时不凭空创建', async () => {
    const { scope } = freshScope();
    const { wikiFile } = seedDoc(scope, 'G', 'doc', { makeWikiFile: false });
    const r = await executeDeleteRelation({ scope, group: 'G', relation: 'doc' });
    assert.equal(r.ok, true);
    if (!r.ok) return;
    assert.equal(r.result.wikiRemoved, false);
    assert.equal(r.result.wikiSkipReason, 'file-not-found');

    const item = listTrash(scope, {}).items[0];
    const found = readTrashItem(scope, item.group, item.dirName);
    assert.equal(found!.item.wikiSnapshot?.existed, false);

    // 恢复后不应创建 wiki 文件
    const restored = restoreFromTrash({ scope, group: item.group, dirName: item.dirName });
    assert.equal(restored.ok, true);
    assert.equal(fs.existsSync(wikiFile), false, '原本没写回成功，不该凭空创建');
  });
});

describe('恢复时按 KB 正文重写 wiki', () => {
  it('删除 → 恢复 → wiki 文件重新出现且内容是 KB 正文', async () => {
    const { scope } = freshScope();
    const content = '# 正文\n\n恢复后应一字不差';
    const { wikiFile } = seedDoc(scope, 'G', 'doc', { content });
    const r = await executeDeleteRelation({ scope, group: 'G', relation: 'doc' });
    assert.equal(r.ok, true);
    assert.equal(fs.existsSync(wikiFile), false);

    const item = listTrash(scope, {}).items[0];
    const restored = restoreFromTrash({ scope, group: item.group, dirName: item.dirName });
    assert.equal(restored.ok, true);
    if (!restored.ok) return;
    assert.equal(fs.existsSync(wikiFile), true, 'wiki 文件应被重建');
    assert.equal(fs.readFileSync(wikiFile, 'utf-8'), content, '内容必须来自 KB 正文');
    assert.match(restored.hint ?? '', /wiki 文件已按知识库正文重写/);
  });

  it('恢复时 wikiSync 已关 → KB 正常恢复，回执说明未写回', async () => {
    const { scope } = freshScope();
    const { wikiFile } = seedDoc(scope, 'G', 'doc');
    await executeDeleteRelation({ scope, group: 'G', relation: 'doc' });
    const item = listTrash(scope, {}).items[0];

    configureWikiSync(scope, null); // 关掉 wiki 回写
    const restored = restoreFromTrash({ scope, group: item.group, dirName: item.dirName });
    assert.equal(restored.ok, true);
    if (!restored.ok) return;
    assert.equal(fs.existsSync(wikiFile), false, '已关闭回写，不应写文件');
    assert.match(restored.hint ?? '', /已关闭 wiki 回写/);
  });
});

describe('unlinkDir · 组级删除 wiki 目录', () => {
  it('普通组 → 整目录删除', () => {
    const { scope, wikiDir } = freshScope();
    const dir = path.join(wikiDir, '部署运维');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'a.md'), 'x');
    fs.writeFileSync(path.join(dir, 'b.md'), 'y');

    const r = unlinkDir(scope, '部署运维');
    assert.equal(r.status, 'deleted');
    if (r.status !== 'deleted') return;
    assert.equal(r.files, 2);
    assert.equal(fs.existsSync(dir), false);
  });

  it('根组 __root__ → 拒绝（否则会清空整个 wiki 仓库）', () => {
    const { scope, wikiDir } = freshScope();
    fs.writeFileSync(path.join(wikiDir, 'archive.md'), 'x');

    const r = unlinkDir(scope, '__root__');
    assert.equal(r.status, 'root-group-rejected');
    assert.equal(fs.existsSync(wikiDir), true, 'wiki 根目录必须完好');
    assert.equal(fs.existsSync(path.join(wikiDir, 'archive.md')), true);
  });

  it('目录不存在 → dir-not-found（不报错）', () => {
    const { scope } = freshScope();
    const r = unlinkDir(scope, '不存在的组');
    assert.equal(r.status, 'dir-not-found');
  });

  it('未配置 wikiSync → not-configured', () => {
    const { scope } = freshScope();
    configureWikiSync(scope, null);
    const r = unlinkDir(scope, 'G');
    assert.equal(r.status, 'not-configured');
  });
});

/**
 * REQ-20261204-001 · S-03 回归：旧组条目恢复时**不得**凭空创建 wiki 文件。
 *
 * `groupSnapshot.wikiDirRemoved` 缺省（S-03 之前创建的条目）= 当年没删过 wiki。
 * 若恢复时无条件重建，会出现「先删组 → 后给 scope 配 wikiSync → 再恢复」
 * 就多出一批从没写过的文件的静默问题。
 */
describe('旧组条目恢复不重建 wiki', () => {
  it('wikiDirRemoved 缺省 → 不重建，回执说明', () => {
    const { scope, wikiDir } = freshScope();
    // 直接构造一个「旧条目」：有 docs 快照、无 wikiDirRemoved
    ensureScopeDir(scope);
    const now = Date.now();
    const item = writeGroupTrashItem({
      scope,
      group: 'legacy-group',
      now,
      reason: 'manual',
      keepDays: 7,
      groups: ['legacy-group'],
      docs: [{ group: 'legacy-group', name: 'a', content: '# a' }],
      assets: [],
    });
    // 模拟旧条目：删掉 wikiDirRemoved（新条目默认可能带 true）
    const before = readTrashItem(scope, 'legacy-group', item.dirName);
    const snap = { ...(before!.item.groupSnapshot!) };
    delete snap.wikiDirRemoved;
    (before!.item as any).groupSnapshot = snap;
    fs.writeFileSync(
      path.join(before!.dir, 'meta.json'),
      JSON.stringify(before!.item),
      'utf-8',
    );

    const r = restoreGroupFromTrash({ scope, group: 'legacy-group', dirName: item.dirName });
    assert.equal(r.ok, true);
    if (!r.ok) return;
    // 关键：wiki 目录下不该出现这个文件
    assert.equal(fs.existsSync(path.join(wikiDir, 'legacy-group', 'a.md')), false, '旧条目不得重建 wiki');
    assert.match(r.hint ?? '', /未重建 wiki 文件/);
  });
});