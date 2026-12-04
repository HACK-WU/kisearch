/**
 * wiki-doc-path.test.ts —— 路径唯一层（REQ-20261204-001 · S-01）
 *
 * 契约：
 *   - 未配置 wiki 回写 → root: null, reason: 'not-configured'
 *   - 根组 `__root__` → relDir ''，文件落在 wiki 根目录（不出现 `__root__/`）
 *   - 普通组 → relDir 即 group，文件在 <root>/<group>/<relation>.md
 *   - 非法 relation（含 / \ ..）→ reason: 'unsafe-relation'
 *   - 整组路径：根组 → isRootGroup: true（调用方据此拒绝删除）
 *
 * 运行：npx jiti test/wiki-doc-path.test.ts
 */
import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import path from 'path';
import os from 'os';
import { registerTestScope, cleanupTestConfig, testConfigPath } from './test-config.js';

const { resolveWikiDocPath, resolveWikiGroupPath } = await import('../src/lib/wiki-doc-path.js');
const { resetConfigCache } = await import('../src/lib/config.js');

let seq = 0;

after(() => cleanupTestConfig());

/** 给已有 scope 追加 wikiSync 配置（与 delete-relation-wiki.test.ts 同款） */
function configureWikiSync(scope: string, wikiDir: string): void {
  const base = JSON.parse(fs.readFileSync(testConfigPath, 'utf-8'));
  base.scopes[scope] = { ...(base.scopes[scope] ?? {}), wikiSync: { enabled: true, sourceDir: wikiDir } };
  fs.writeFileSync(testConfigPath, JSON.stringify(base), 'utf-8');
  resetConfigCache();
}

/** 造一个配了 wikiSync.sourceDir 的 scope，返回 wiki 根目录 */
function withWiki(): { scope: string; wikiDir: string } {
  seq += 1;
  const scope = `wdp-${Date.now()}-${seq}`;
  registerTestScope(scope);
  const wikiDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ki-wdp-wiki-'));
  configureWikiSync(scope, wikiDir);
  return { scope, wikiDir };
}

/** 造一个没配 wikiSync 的 scope */
function withoutWiki(): string {
  seq += 1;
  const scope = `wdp-nowiki-${Date.now()}-${seq}`;
  registerTestScope(scope);
  resetConfigCache();
  return scope;
}

describe('resolveWikiDocPath', () => {
  it('未配置 wiki 回写 → root null + not-configured', () => {
    const scope = withoutWiki();
    const p = resolveWikiDocPath(scope, 'G', 'doc');
    assert.equal(p.root, null);
    assert.equal(p.file, null);
    assert.equal(p.reason, 'not-configured');
  });

  it('普通组 → <root>/<group>/<relation>.md', () => {
    const { scope, wikiDir } = withWiki();
    const p = resolveWikiDocPath(scope, '部署运维', '发版流程');
    assert.equal(p.root, path.resolve(wikiDir));
    assert.equal(p.relDir, '部署运维');
    assert.equal(p.file, path.join(path.resolve(wikiDir), '部署运维', '发版流程.md'));
  });

  it('多级 group → 完整相对路径保留', () => {
    const { scope, wikiDir } = withWiki();
    const p = resolveWikiDocPath(scope, 'stages/1-心智模型', 'overview');
    assert.equal(p.file, path.join(path.resolve(wikiDir), 'stages/1-心智模型', 'overview.md'));
  });

  it('根组 __root__ → 落在 wiki 根目录，不出现 __root__/', () => {
    const { scope, wikiDir } = withWiki();
    const p = resolveWikiDocPath(scope, '__root__', 'archive');
    assert.equal(p.relDir, '');
    assert.equal(p.file, path.join(path.resolve(wikiDir), 'archive.md'));
    assert.ok(!p.file!.includes('__root__'), '路径里不得出现 __root__');
  });

  it('空 group 与根组等价', () => {
    const { scope, wikiDir } = withWiki();
    const p = resolveWikiDocPath(scope, '', 'archive');
    assert.equal(p.relDir, '');
    assert.equal(p.file, path.join(path.resolve(wikiDir), 'archive.md'));
  });

  it('relation 含 / → unsafe-relation', () => {
    const { scope } = withWiki();
    const p = resolveWikiDocPath(scope, 'G', 'a/b');
    assert.equal(p.root, null);
    assert.equal(p.reason, 'unsafe-relation');
  });

  it('relation 含 .. → unsafe-relation', () => {
    const { scope } = withWiki();
    const p = resolveWikiDocPath(scope, 'G', '..evil');
    assert.equal(p.root, null);
    assert.equal(p.reason, 'unsafe-relation');
  });

  it('relation 含 # 是合法文件名（不得拦）', () => {
    const { scope, wikiDir } = withWiki();
    const p = resolveWikiDocPath(scope, 'G', '检索对不存在的库名静默返回空（#111 已修）');
    assert.equal(p.file, path.join(path.resolve(wikiDir), 'G', '检索对不存在的库名静默返回空（#111 已修）.md'));
  });
});

describe('resolveWikiGroupPath', () => {
  it('未配置 → not-configured', () => {
    const scope = withoutWiki();
    const p = resolveWikiGroupPath(scope, 'G');
    assert.equal(p.dir, null);
    assert.equal(p.reason, 'not-configured');
  });

  it('普通组 → <root>/<group>', () => {
    const { scope, wikiDir } = withWiki();
    const p = resolveWikiGroupPath(scope, '部署运维');
    assert.equal(p.dir, path.join(path.resolve(wikiDir), '部署运维'));
    assert.equal(p.isRootGroup, false);
  });

  it('根组 → isRootGroup true（调用方据此拒绝整组删除）', () => {
    const { scope, wikiDir } = withWiki();
    const p = resolveWikiGroupPath(scope, '__root__');
    assert.equal(p.isRootGroup, true);
    assert.equal(p.dir, path.resolve(wikiDir), '根组的目录就是 wiki 根本身');
  });
});