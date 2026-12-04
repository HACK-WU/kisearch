/**
 * wiki-mutex.test.ts —— wiki 回写与数据源双向互斥（REQ-20261204-001 · S-05）
 *
 * 契约：
 *   - `hasUsableWikiSync`：enabled !== false 且 sourceDir 非空才算可用
 *   - wiki-first（写数据源时校验）：已有可用 wikiSync → 拒
 *   - datasource-first（加载配置时校验）：已有 datasource.json → 拒
 *   - 两向都 fail-loud，不做静默降级
 *
 * 运行：npx jiti test/wiki-mutex.test.ts
 */
import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import path from 'path';
import os from 'os';
import { registerTestScope, cleanupTestConfig, testConfigPath } from './test-config.js';

const { hasUsableWikiSync, hasDatasource, checkWikiDatasourceMutex } = await import('../src/lib/wiki-mutex.js');
const { loadConfig, resetConfigCache } = await import('../src/lib/config.js');
const { getKbDir } = await import('../src/lib/scope.js');
const { checkWikiDatasourceMutexOnLoad } = await import('../src/lib/config-schema.js');

let seq = 0;

after(() => cleanupTestConfig());

function freshScope(): string {
  seq += 1;
  const scope = `mutex-${Date.now()}-${seq}`;
  registerTestScope(scope);
  return scope;
}

function setWikiSync(scope: string, wikiSync: Record<string, unknown> | undefined): void {
  const base = JSON.parse(fs.readFileSync(testConfigPath, 'utf-8'));
  const entry = { ...(base.scopes[scope] ?? {}) };
  if (wikiSync === undefined) delete entry.wikiSync;
  else entry.wikiSync = wikiSync;
  base.scopes[scope] = entry;
  fs.writeFileSync(testConfigPath, JSON.stringify(base), 'utf-8');
  resetConfigCache();
}

/** 造出 datasource.json（内容不重要，只要文件存在） */
function makeDatasource(scope: string): void {
  const kbDir = getKbDir(scope);
  fs.mkdirSync(kbDir, { recursive: true });
  fs.writeFileSync(path.join(kbDir, 'datasource.json'), JSON.stringify({ version: 2, type: 'directory', dir: os.tmpdir() }), 'utf-8');
}

describe('hasUsableWikiSync', () => {
  it('未配置 → false', () => {
    const scope = freshScope();
    setWikiSync(scope, undefined);
    assert.equal(hasUsableWikiSync(scope, loadConfig()), false);
  });

  it('enabled: true + sourceDir → true', () => {
    const scope = freshScope();
    setWikiSync(scope, { enabled: true, sourceDir: '/tmp/w' });
    assert.equal(hasUsableWikiSync(scope, loadConfig()), true);
  });

  it('enabled 缺省 + sourceDir → true（缺省视为开启）', () => {
    const scope = freshScope();
    setWikiSync(scope, { sourceDir: '/tmp/w' });
    assert.equal(hasUsableWikiSync(scope, loadConfig()), true);
  });

  it('enabled: false + sourceDir → false（显式关闭即不可用）', () => {
    const scope = freshScope();
    setWikiSync(scope, { enabled: false, sourceDir: '/tmp/w' });
    assert.equal(hasUsableWikiSync(scope, loadConfig()), false);
  });

  it('sourceDir 为空 → false', () => {
    const scope = freshScope();
    setWikiSync(scope, { enabled: true, sourceDir: '   ' });
    assert.equal(hasUsableWikiSync(scope, loadConfig()), false);
  });
});

describe('checkWikiDatasourceMutex · wiki-first（写数据源时）', () => {
  it('未配 wikiSync → 无冲突', () => {
    const scope = freshScope();
    setWikiSync(scope, undefined);
    assert.equal(checkWikiDatasourceMutex(scope, loadConfig(), 'wiki-first'), null);
  });

  it('已配可用 wikiSync → 拒绝，文案含 sourceDir 与解除方式', () => {
    const scope = freshScope();
    setWikiSync(scope, { enabled: true, sourceDir: '/root/learning/k8s' });
    const c = checkWikiDatasourceMutex(scope, loadConfig(), 'wiki-first');
    assert.ok(c);
    assert.equal(c!.code, 'ADD_DATASOURCE_CONFLICT');
    assert.equal(c!.conflictWith, 'wikiSync');
    assert.equal(c!.wikiSourceDir, '/root/learning/k8s');
    assert.ok(c!.message.includes('/root/learning/k8s'), '文案要带上冲突的目录');
    assert.ok(c!.message.includes('移除'), '文案要给出解除方式');
  });

  it('enabled: false → 不拦（未启用即不可用）', () => {
    const scope = freshScope();
    setWikiSync(scope, { enabled: false, sourceDir: '/tmp/w' });
    assert.equal(checkWikiDatasourceMutex(scope, loadConfig(), 'wiki-first'), null);
  });
});

describe('checkWikiDatasourceMutex · datasource-first（加载配置时）', () => {
  it('无 datasource.json → 无冲突', () => {
    const scope = freshScope();
    setWikiSync(scope, { enabled: true, sourceDir: '/tmp/w' });
    assert.equal(hasDatasource(scope), false);
    assert.equal(checkWikiDatasourceMutex(scope, loadConfig(), 'datasource-first'), null);
  });

  it('有 datasource.json → 拒绝', () => {
    const scope = freshScope();
    setWikiSync(scope, { enabled: true, sourceDir: '/tmp/w' });
    makeDatasource(scope);
    assert.equal(hasDatasource(scope), true);
    const c = checkWikiDatasourceMutex(scope, loadConfig(), 'datasource-first');
    assert.ok(c);
    assert.equal(c!.conflictWith, 'datasource');
    assert.ok(c!.message.includes('删除数据源配置'));
  });
});

describe('checkWikiDatasourceMutexOnLoad · 启动期互斥校验', () => {
  it('scope 同时有 wikiSync 与 datasource.json → 报错', () => {
    const scope = freshScope();
    makeDatasource(scope);
    const errors: { path: string; message: string }[] = [];
    checkWikiDatasourceMutexOnLoad(
      { dataDir: path.dirname(getKbDir(scope)), scopes: { [scope]: { wikiSync: { enabled: true, sourceDir: '/tmp/w' } } } },
      (p, message) => errors.push({ path: p, message }),
    );
    assert.ok(errors.some((e) => e.path === `scopes.${scope}.wikiSync`), '应报在 wikiSync 上');
    assert.ok(errors.some((e) => e.message.includes('数据源')));
  });

  it('只有 wikiSync 无数据源 → 不报', () => {
    const scope = freshScope();
    const errors: { path: string; message: string }[] = [];
    checkWikiDatasourceMutexOnLoad(
      { dataDir: path.dirname(getKbDir(scope)), scopes: { [scope]: { wikiSync: { enabled: true, sourceDir: '/tmp/w' } } } },
      (p, message) => errors.push({ path: p, message }),
    );
    assert.equal(errors.length, 0);
  });

  it('wikiSync.enabled: false 时即使有数据源也不报', () => {
    const scope = freshScope();
    makeDatasource(scope);
    const errors: { path: string; message: string }[] = [];
    checkWikiDatasourceMutexOnLoad(
      { dataDir: path.dirname(getKbDir(scope)), scopes: { [scope]: { wikiSync: { enabled: false, sourceDir: '/tmp/w' } } } },
      (p, message) => errors.push({ path: p, message }),
    );
    assert.equal(errors.length, 0);
  });

  it('kbDir 形态的 scope 也能定位到 datasource.json', () => {
    const scope = freshScope();
    const kbRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ki-mutex-kb-'));
    const scopeDir = path.join(kbRoot, 'kb', scope);
    fs.mkdirSync(scopeDir, { recursive: true });
    fs.writeFileSync(path.join(scopeDir, 'datasource.json'), '{"version":2}', 'utf-8');
    const errors: { path: string; message: string }[] = [];
    checkWikiDatasourceMutexOnLoad(
      { dataDir: '/tmp/unused', scopes: { [scope]: { kbDir: kbRoot, wikiSync: { enabled: true, sourceDir: '/tmp/w' } } } },
      (p, message) => errors.push({ path: p, message }),
    );
    assert.ok(errors.some((e) => e.path === `scopes.${scope}.wikiSync`));
  });
});