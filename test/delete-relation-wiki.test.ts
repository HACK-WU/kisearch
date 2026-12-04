/**
 * delete-relation-wiki.test.ts —— 文档级硬删（D7）
 *
 * 契约（REQ-20261019-005）：
 *   - 源目录已配置且 sourcePath 匹配 → unlink 源 .md；
 *   - sourcePath 不匹配 → 拒绝（source-mismatch），文件零变化；
 *   - 无 sourcePath（历史数据）→ 按文件名删除并标 legacy-name。
 *
 * 运行：npx jiti test/delete-relation-wiki.test.ts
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
const { ensureScopeDir } = await import('../src/lib/store.js');
const { getKbDir, setSource } = await import('../src/lib/scope.js');
const { resetConfigCache } = await import('../src/lib/config.js');

function setup(scope: string, sourcePath?: string) {
  ensureScopeDir(scope);
  const kbDir = getKbDir(scope);
  const sourceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ki-dr-src-'));
  setSource(scope, { dir: sourceDir });
  // 2026-11-12 起 wiki 写回/删除只认 wikiSync.sourceDir（source 块退出定位），
  // 这里把写回目标配成同一个目录，保持本文件「删源文件」的原意图可测。
  configureWikiSync(scope, sourceDir);

  fs.writeFileSync(path.join(kbDir, 'group-index.json'), JSON.stringify({
    version: 1, scope, groups: { wiki: {} }, source: { dir: sourceDir }, updatedAt: new Date().toISOString(),
  }), 'utf-8');

  const rel: Record<string, unknown> = {
    id: 'rel_1', text: 'a', score: 1, useCount: 0, lastUsedTime: null, isImported: true, memoryIds: ['m1'],
  };
  if (sourcePath) rel.sourcePath = sourcePath;
  fs.writeFileSync(path.join(kbDir, 'relations-cache.json'), JSON.stringify({
    version: 1, scope, partition_config: {}, groups: { wiki: { hot_relations: [rel], keywords: [] } },
    updatedAt: new Date().toISOString(),
  }), 'utf-8');

  fs.mkdirSync(path.join(kbDir, 'wiki'), { recursive: true });
  fs.writeFileSync(path.join(kbDir, 'wiki', 'index.json'), JSON.stringify({ a: '# body' }), 'utf-8');

  fs.mkdirSync(path.join(sourceDir, 'wiki'), { recursive: true });
  const file = path.join(sourceDir, 'wiki', 'a.md');
  fs.writeFileSync(file, '# body', 'utf-8');
  return { sourceDir, file };
}

let seq = 0;
function freshScope(): string {
  const s = `dr-wiki-${Date.now()}-${seq++}`;
  registerTestScope(s);
  return s;
}

function configureWikiSync(scope: string, wikiDir: string): void {
  const base = JSON.parse(fs.readFileSync(testConfigPath, 'utf-8'));
  base.scopes[scope] = { ...(base.scopes[scope] ?? {}), wikiSync: { enabled: true, sourceDir: wikiDir } };
  fs.writeFileSync(testConfigPath, JSON.stringify(base), 'utf-8');
  resetConfigCache();
}

/**
 * 单文件导入形态：`source` 块 = **一个 .md 文件**（不是目录），wiki 根只能由
 * wikiSync.sourceDir 提供。用于验证 wiki 根解析退化后的删除口径。
 */
function setupSingleFileScope(scope: string, sourcePath?: string): { wikiDir: string; srcFile: string } {
  ensureScopeDir(scope);
  const kbDir = getKbDir(scope);
  const srcFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ki-dr-one-')), 'imported.md');
  fs.writeFileSync(srcFile, '# imported', 'utf-8');
  const wikiDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ki-dr-wiki-'));

  setSource(scope, { dir: srcFile });
  fs.writeFileSync(path.join(kbDir, 'group-index.json'), JSON.stringify({
    version: 1, scope, groups: { wiki: {} }, source: { dir: srcFile }, updatedAt: new Date().toISOString(),
  }), 'utf-8');

  const rel: Record<string, unknown> = {
    id: 'rel_1', text: 'a', score: 1, useCount: 0, lastUsedTime: null, isImported: true, memoryIds: ['m1'],
  };
  if (sourcePath) rel.sourcePath = sourcePath;
  fs.writeFileSync(path.join(kbDir, 'relations-cache.json'), JSON.stringify({
    version: 1, scope, partition_config: {}, groups: { wiki: { hot_relations: [rel], keywords: [] } },
    updatedAt: new Date().toISOString(),
  }), 'utf-8');

  fs.mkdirSync(path.join(kbDir, 'wiki'), { recursive: true });
  fs.writeFileSync(path.join(kbDir, 'wiki', 'index.json'), JSON.stringify({ a: '# body' }), 'utf-8');

  configureWikiSync(scope, wikiDir);
  return { wikiDir, srcFile };
}

after(() => cleanupTestConfig());

describe('delete-relation · 文档级硬删', () => {
  it('sourcePath 匹配 → 删除源文件（wikiMatch 恒为 legacy-name）', async () => {
    const s = freshScope();
    const { file } = setup(s, 'wiki/a.md');
    const r = await executeDeleteRelation({ scope: s, group: 'wiki', relation: 'a' });
    assert.equal(r.ok, true);
    if (!r.ok) return;
    assert.equal(r.result.wikiRemoved, true);
    // REQ-20261204-001 · S-02：归属改按位置约定后，wikiMatch 恒为 legacy-name
    // （字段保留供既有消费方兼容）。原断言 'sourcePath' 已随判据统一而失效。
    assert.equal(r.result.wikiMatch, 'legacy-name');
    assert.equal(fs.existsSync(file), false);
  });

  /**
   * REQ-20261204-001 · S-02（用户已授权改此断言）：
   * 旧行为「sourcePath 不匹配 → 拒删」随归属判据统一而消失。
   * 新判据 = 配置了 wiki 回写 + 约定路径命中 ⇒ 可删，不再依赖 sourcePath 的语义。
   * 本用例保证的仍是「按约定路径删到正确的文件」。
   */
  it('sourcePath 与约定路径不一致 → 不再拒删（归属按位置约定）', async () => {
    const s = freshScope();
    const { file } = setup(s, 'other/a.md');
    const r = await executeDeleteRelation({ scope: s, group: 'wiki', relation: 'a' });
    assert.equal(r.ok, true);
    if (!r.ok) return;
    assert.equal(r.result.wikiRemoved, true);
    assert.equal(fs.existsSync(file), false);
  });

  it('软链逃逸 → 拒绝删除（outside-source-dir）', async () => {
    const s = freshScope();
    const { sourceDir, file } = setup(s);
    const outside = path.join(os.tmpdir(), `ki-outside-${Date.now()}.md`);
    fs.writeFileSync(outside, '# outside', 'utf-8');
    fs.rmSync(file);
    fs.symlinkSync(outside, file);
    const r = await executeDeleteRelation({ scope: s, group: 'wiki', relation: 'a' });
    assert.equal(r.ok, true);
    if (!r.ok) return;
    assert.equal(r.result.wikiRemoved, false);
    assert.equal(r.result.wikiSkipReason, 'outside-source-dir');
    assert.equal(fs.existsSync(outside), true);
    fs.rmSync(outside, { force: true });
  });

  it('无 sourcePath（历史数据）→ 按文件名删除并标 legacy-name', async () => {
    const s = freshScope();
    const { file } = setup(s);
    const r = await executeDeleteRelation({ scope: s, group: 'wiki', relation: 'a' });
    assert.equal(r.ok, true);
    if (!r.ok) return;
    assert.equal(r.result.wikiRemoved, true);
    assert.equal(r.result.wikiMatch, 'legacy-name');
    assert.equal(fs.existsSync(file), false);
  });

  // 2026-10-27：source 块指向单文件时，wiki 根退化为 wikiSync.sourceDir（见 wiki-sync.ts
  // resolveWikiRootDir）。此前该场景一律 wikiSkipReason='file-not-found'，什么都不删。
  it('单文件导入（source 块为文件）→ 按命名约定删掉 wikiSync 下的镜像', async () => {
    const s = freshScope();
    const { wikiDir } = setupSingleFileScope(s);
    const mirror = path.join(wikiDir, 'wiki', 'a.md');
    fs.mkdirSync(path.dirname(mirror), { recursive: true });
    fs.writeFileSync(mirror, '# wiki 镜像', 'utf-8');

    const r = await executeDeleteRelation({ scope: s, group: 'wiki', relation: 'a' });
    assert.equal(r.ok, true);
    if (!r.ok) return;
    assert.equal(r.result.wikiRemoved, true);
    assert.equal(r.result.wikiMatch, 'legacy-name');
    assert.equal(fs.existsSync(mirror), false);
  });

  /**
   * REQ-20261204-001 · S-02（用户已授权改此断言）：
   * 旧行为「sourcePath 与约定路径 realpath 不同 → 连镜像也不删」随归属判据统一而消失
   * （那正是上传通道删不掉 wiki 的根因）。
   *
   * 但**安全性依然成立且必须保持**：删除只作用于 `resolveWikiDocPath` 算出的约定路径，
   * wiki 根下的同名手工文件（不在约定位置）绝不受影响。
   */
  it('只删约定路径，wiki 根下同名手工文件不受影响', async () => {
    const s = freshScope();
    const { wikiDir } = setupSingleFileScope(s, 'a.md');
    // wiki 根下的同名手工文档：group=wiki 的约定路径是 <wikiDir>/wiki/a.md，与它无关
    const decoy = path.join(wikiDir, 'a.md');
    fs.writeFileSync(decoy, '# 手工 wiki 文档', 'utf-8');
    const mirror = path.join(wikiDir, 'wiki', 'a.md');
    fs.mkdirSync(path.dirname(mirror), { recursive: true });
    fs.writeFileSync(mirror, '# wiki 镜像', 'utf-8');

    const r = await executeDeleteRelation({ scope: s, group: 'wiki', relation: 'a' });
    assert.equal(r.ok, true);
    if (!r.ok) return;
    assert.equal(fs.existsSync(decoy), true, 'wiki 根下同名文件必须保留（不在约定路径）');
    assert.equal(r.result.wikiRemoved, true, '约定路径上的镜像应被删除');
    assert.equal(fs.existsSync(mirror), false);
  });
});

/**
 * REQ-20261204-001 · S-01 接入点 4/5 回归：删除链路统一到 resolveWikiDocPath。
 */
describe('delete-relation · 统一路径层（S-01 接入点 4/5）', () => {
  /** 造「指定 group + relation」的场景，返回该文档的 KB 与 wiki 落点 */
  function seedDoc(
    scope: string,
    group: string,
    relation: string,
    opts: { sourcePath?: string; wikiDir?: string; makeWikiFile?: boolean } = {},
  ): { wikiDir: string; wikiFile: string } {
    ensureScopeDir(scope);
    const kbDir = getKbDir(scope);
    const wikiDir = opts.wikiDir ?? fs.mkdtempSync(path.join(os.tmpdir(), 'ki-dr-u-'));
    configureWikiSync(scope, wikiDir);

    const rel: Record<string, unknown> = {
      id: 'rel_1', text: relation, score: 1, useCount: 0, lastUsedTime: null, isImported: true, memoryIds: ['m1'],
    };
    if (opts.sourcePath) rel.sourcePath = opts.sourcePath;
    fs.writeFileSync(path.join(kbDir, 'relations-cache.json'), JSON.stringify({
      version: 1, scope, partition_config: {}, groups: { [group]: { hot_relations: [rel], keywords: [] } },
      updatedAt: new Date().toISOString(),
    }), 'utf-8');
    fs.mkdirSync(path.join(kbDir, group), { recursive: true });
    fs.writeFileSync(path.join(kbDir, group, 'index.json'), JSON.stringify({ [relation]: '# body' }), 'utf-8');

    // 根组 wiki 文件落在 wiki 根，普通组落在 <wikiDir>/<group>/
    const wikiFile = group === '__root__'
      ? path.join(wikiDir, `${relation}.md`)
      : path.join(wikiDir, group, `${relation}.md`);
    if (opts.makeWikiFile !== false) {
      fs.mkdirSync(path.dirname(wikiFile), { recursive: true });
      fs.writeFileSync(wikiFile, '# body', 'utf-8');
    }
    return { wikiDir, wikiFile };
  }

  it('根组 __root__ → 删除 wiki 根下的文件（修 B-2）', async () => {
    const s = freshScope();
    const { wikiFile } = seedDoc(s, '__root__', 'archive');
    const r = await executeDeleteRelation({ scope: s, group: '__root__', relation: 'archive' });
    assert.equal(r.ok, true);
    if (!r.ok) return;
    assert.equal(r.result.wikiRemoved, true, '根组文件应被删除');
    assert.equal(fs.existsSync(wikiFile), false);
    assert.ok(!fs.existsSync(path.join(path.dirname(wikiFile), '__root__')), '不得出现 __root__ 目录');
  });

  it('导入源与 wiki 目录不同（上传通道形态）→ 仍能删（修 B-1）', async () => {
    const s = freshScope();
    // sourcePath 相对的是「导入源目录」，与 wiki 根无关
    const { wikiFile } = seedDoc(s, 'G', 'doc', { sourcePath: 'G/doc.md' });
    const r = await executeDeleteRelation({ scope: s, group: 'G', relation: 'doc' });
    assert.equal(r.ok, true);
    if (!r.ok) return;
    assert.equal(r.result.wikiRemoved, true, '上传通道形态也应删得掉');
    assert.equal(fs.existsSync(wikiFile), false);
  });

  it('文件名含 # → 正常删除（修 B-3 的删侧）', async () => {
    const s = freshScope();
    const name = '检索对不存在的库名静默返回空（#111 已修）';
    const { wikiFile } = seedDoc(s, 'G', name);
    const r = await executeDeleteRelation({ scope: s, group: 'G', relation: name });
    assert.equal(r.ok, true);
    if (!r.ok) return;
    assert.equal(r.result.wikiRemoved, true);
    assert.equal(fs.existsSync(wikiFile), false);
  });

  it('约定路径不存在 → file-not-found，不报错', async () => {
    const s = freshScope();
    seedDoc(s, 'G', 'doc', { makeWikiFile: false });
    const r = await executeDeleteRelation({ scope: s, group: 'G', relation: 'doc' });
    assert.equal(r.ok, true);
    if (!r.ok) return;
    assert.equal(r.result.wikiRemoved, false);
    assert.equal(r.result.wikiSkipReason, 'file-not-found');
  });

  it('预检与执行同源：inspect 的结论与 unlink 的结果一致', async () => {
    const { inspect, unlink } = await import('../src/lib/wiki-sync.js');
    const s = freshScope();

    // 场景 1：文件存在 → inspect.exists=true，unlink 后 deleted
    const a = seedDoc(s, 'G1', 'doc');
    const before = inspect(s, 'G1', 'doc');
    assert.equal(before.exists, true);
    assert.equal(fs.existsSync(a.wikiFile), true);
    const del = unlink(s, 'G1', 'doc');
    assert.equal(del.status, 'deleted');
    assert.equal(fs.existsSync(a.wikiFile), false);

    // 场景 2：文件不存在 → inspect.exists=false，unlink 返回 file-not-found
    const b = seedDoc(s, 'G2', 'doc', { makeWikiFile: false });
    const after = inspect(s, 'G2', 'doc');
    assert.equal(after.exists, false);
    const del2 = unlink(s, 'G2', 'doc');
    assert.equal(del2.status, 'file-not-found');
    assert.equal(fs.existsSync(b.wikiFile), false);
  });

  /**
   * 符号链接逃逸：磁盘上文件"存在"，但 unlink 会拒绝（outside-source-dir）。
   * 预检必须提前给出同一结论，否则弹窗会承诺一个做不到的操作（R5 的镜像）。
   */
  it('预检对符号链接逃逸给出 outside-source-dir，与 unlink 一致', async () => {
    const { inspect, unlink } = await import('../src/lib/wiki-sync.js');
    const s = freshScope();
    const { wikiFile, wikiDir } = seedDoc(s, 'G', 'doc');

    // 把文件替换成指向 wiki 目录外的符号链接
    const outside = path.join(os.tmpdir(), `ki-out-inspect-${Date.now()}.md`);
    fs.writeFileSync(outside, '# outside', 'utf-8');
    fs.rmSync(wikiFile);
    fs.symlinkSync(outside, wikiFile);

    const pre = inspect(s, 'G', 'doc');
    assert.equal(pre.exists, false, '预检必须判定为不可删');
    assert.equal(pre.reason, 'outside-source-dir', '原因须是逃逸而非"文件不存在"');

    const del = unlink(s, 'G', 'doc');
    assert.equal(del.status, 'outside-source-dir', '执行结论须与预检一致');
    assert.equal(fs.existsSync(outside), true, '目录外文件不得被删');

    fs.rmSync(outside, { force: true });
    assert.ok(wikiDir);
  });
});
