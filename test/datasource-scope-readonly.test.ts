/**
 * datasource-scope-readonly.test.ts —— 数据源 scope 自动只读（REQ-20261222-001）
 *
 * 契约：
 *   - 存在 `datasource.json` 的 scope 派生只读（`scopeReadonlyReason = 'datasource'`）；
 *   - 存在可用 `wikiSync`（enabled !== false 且 sourceDir 非空）时否决只读（自动解除）；
 *   - 有数据源时 `ki scope readonly --off` 被拒绝（SCOPE_READONLY_LOCKED），`--on` 幂等成功；
 *   - 移除数据源后保持只读（写入 scopeReadonly 名单，返回 lockPersisted）；
 *   - `setScopeWikiSyncInConfigFile` 写可用 wikiSync 时移除名单；不可用不解除；
 *   - 代码目录操作（dir-sync）不受知识库只读拦截（REQ-09）。
 *
 * 运行：npx jiti test/datasource-scope-readonly.test.ts
 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ki-ds-ro-'));
const dataDir = path.join(tmpRoot, 'data');
const cfgPath = path.join(tmpRoot, 'config.json');
const dsScope = 'ds-scope';
const manualScope = 'manual-scope';

function writeConfig(extra: Record<string, unknown> = {}): void {
  fs.writeFileSync(cfgPath, JSON.stringify({
    dataDir,
    backupDir: path.join(tmpRoot, 'backup'),
    vectorDir: path.join(tmpRoot, 'vector'),
    scopeMode: 'default',
    scopes: { [dsScope]: {}, [manualScope]: {} },
    ...extra,
  }, null, 2), 'utf-8');
}

function makeDatasource(scope: string): void {
  const dir = path.join(dataDir, scope);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'datasource.json'), JSON.stringify({ version: 3, scope, type: 'directory', dir: tmpRoot }), 'utf-8');
}

function rmDatasource(scope: string): void {
  const file = path.join(dataDir, scope, 'datasource.json');
  if (fs.existsSync(file)) fs.unlinkSync(file);
}

let config: typeof import('../src/lib/config.js');
let scopeMod: typeof import('../src/scope.js');
let policy: typeof import('../src/lib/scope-policy.js');

before(async () => {
  process.env.KI_CONFIG_PATH = cfgPath;
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(path.join(tmpRoot, 'backup'), { recursive: true });
  fs.mkdirSync(path.join(tmpRoot, 'vector'), { recursive: true });
  writeConfig();
  config = await import('../src/lib/config.js');
  scopeMod = await import('../src/scope.js');
  policy = await import('../src/lib/scope-policy.js');
  config.resetConfigCache();
});

after(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

describe('派生只读判定（REQ-01）', () => {
  it('有 datasource.json → 只读，原因为 datasource', () => {
    makeDatasource(dsScope);
    config.resetConfigCache();
    const cfg = config.loadConfig();
    assert.equal(config.isScopeReadonly(cfg, dsScope), true);
    assert.equal(config.scopeReadonlyReason(cfg, dsScope), 'datasource');
    // 无数据源且不在名单 → 可写
    assert.equal(config.isScopeReadonly(cfg, manualScope), false);
    assert.equal(config.scopeReadonlyReason(cfg, manualScope), null);
  });

  it('无数据源时存在可用 wikiSync → 否决手工只读（enabled:false / 空 sourceDir 不算可用）', () => {
    rmDatasource(dsScope);
    // 真实场景：移除数据源后手改 config.yaml 配 wikiSync 解锁（数据源与可用 wikiSync 在加载期互斥）
    const base = { dataDir, backupDir: path.join(tmpRoot, 'backup'), vectorDir: path.join(tmpRoot, 'vector'), scopeMode: 'default' as const };
    const withUsable = { ...base, scopes: { [dsScope]: { wikiSync: { enabled: true, sourceDir: path.join(tmpRoot, 'wiki') } } }, scopeReadonly: [dsScope] } as unknown as import('../src/lib/config.js').KiConfig;
    assert.equal(config.isScopeReadonly(withUsable, dsScope), false);
    assert.equal(config.scopeReadonlyReason(withUsable, dsScope), null);

    const disabled = { ...base, scopes: { [dsScope]: { wikiSync: { enabled: false, sourceDir: path.join(tmpRoot, 'wiki') } } }, scopeReadonly: [dsScope] } as unknown as import('../src/lib/config.js').KiConfig;
    assert.equal(config.isScopeReadonly(disabled, dsScope), true);

    const blank = { ...base, scopes: { [dsScope]: { wikiSync: { enabled: true, sourceDir: '   ' } } }, scopeReadonly: [dsScope] } as unknown as import('../src/lib/config.js').KiConfig;
    assert.equal(config.isScopeReadonly(blank, dsScope), true);

    // 数据源优先：数据源仍存在时即使构造出可用 wikiSync 也判只读（加载期互斥会拒绝这种配置）
    makeDatasource(dsScope);
    const dsWithWiki = { ...base, scopes: { [dsScope]: { wikiSync: { enabled: true, sourceDir: path.join(tmpRoot, 'wiki') } } }, scopeReadonly: [] } as unknown as import('../src/lib/config.js').KiConfig;
    assert.equal(config.isScopeReadonly(dsWithWiki, dsScope), true);
    assert.equal(config.scopeReadonlyReason(dsWithWiki, dsScope), 'datasource');
    rmDatasource(dsScope);
    writeConfig();
    config.resetConfigCache();

    // 数据源仍存在 + 可用 wikiSync：加载期互斥校验拒绝
    makeDatasource(dsScope);
    writeConfig({ scopes: { [dsScope]: { wikiSync: { enabled: true, sourceDir: path.join(tmpRoot, 'wiki') } } } });
    config.resetConfigCache();
    assert.throws(() => config.loadConfig(), /CONFIG_FIELD_INVALID|与数据源同步不能同时配置/);
    rmDatasource(dsScope);

    writeConfig();
    config.resetConfigCache();
  });

  it('手工从配置删 scopeReadonly 名单无法绕过派生只读', () => {
    makeDatasource(dsScope);
    writeConfig({ scopeReadonly: [] });
    config.resetConfigCache();
    const cfg = config.loadConfig();
    assert.equal(config.isScopeReadonly(cfg, dsScope), true);
    assert.equal(config.scopeReadonlyReason(cfg, dsScope), 'datasource');
    writeConfig();
    config.resetConfigCache();
  });
});

describe('禁止解除（REQ-02）', () => {
  it('有数据源时 --off 返回 SCOPE_READONLY_LOCKED；--on 幂等成功', () => {
    makeDatasource(dsScope);
    writeConfig({ scopeReadonly: [dsScope] });
    config.resetConfigCache();

    const off = scopeMod.executeScopeSetReadonlyLocal({ scope: dsScope, readonly: false });
    assert.equal(off.ok, false);
    if (off.ok) return;
    assert.equal(off.code, 'SCOPE_READONLY_LOCKED');
    assert.ok(off.error.includes('禁止解除'));
    assert.ok(off.error.includes('移除数据源'));

    const on = scopeMod.executeScopeSetReadonlyLocal({ scope: dsScope, readonly: true });
    assert.equal(on.ok, true);
  });

  it('无数据源的 scope --off 正常解除', () => {
    writeConfig({ scopeReadonly: [manualScope] });
    config.resetConfigCache();
    const off = scopeMod.executeScopeSetReadonlyLocal({ scope: manualScope, readonly: false });
    assert.equal(off.ok, true);
    if (!off.ok) return;
    assert.equal(off.readonly, false);
    writeConfig();
    config.resetConfigCache();
  });

  it('门禁错误文案按原因分流：数据源锁定不提示可直接执行的 --off 命令', () => {
    makeDatasource(dsScope);
    writeConfig({ scopeReadonly: [manualScope] });
    config.resetConfigCache();
    assert.throws(
      () => policy.assertOperationWritable(dsScope, 'store'),
      (err: unknown) => {
        const e = err as { code?: string; message?: string };
        return e.code === 'SCOPE_READONLY'
          && String(e.message).includes('配置了数据源')
          && String(e.message).includes('移除数据源');
      },
    );
    // 手动只读保留原提示
    assert.throws(
      () => policy.assertOperationWritable(manualScope, 'store'),
      (err: unknown) => {
        const e = err as { code?: string; message?: string };
        return e.code === 'SCOPE_READONLY'
          && String(e.message).includes(`ki scope readonly ${manualScope} --off`);
      },
    );
    writeConfig();
    config.resetConfigCache();
  });
});

describe('移除后保持只读（REQ-03）与 wiki 回写自动解除（REQ-04）', () => {
  it('removeDataSource 后写入名单保持只读；配置可用 wikiSync 自动解除并移除名单', async () => {
    const { removeDataSource } = await import('../src/lib/datasource.js');
    makeDatasource(dsScope);
    writeConfig();
    config.resetConfigCache();

    const removed = await removeDataSource(dsScope, config.loadConfig());
    assert.equal(removed.ok, true);
    if (!removed.ok) return;
    assert.equal(removed.removed, true);
    assert.equal(removed.lockPersisted, true);
    assert.equal(removed.lockWarning, undefined);

    let cfg = config.loadConfig();
    assert.equal(config.isScopeReadonly(cfg, dsScope), true);
    assert.equal(config.scopeReadonlyReason(cfg, dsScope), 'manual');
    assert.ok(config.getScopeReadonlyScopes(cfg).includes(dsScope));

    // 此时无数据源：可手动解除
    const off = scopeMod.executeScopeSetReadonlyLocal({ scope: dsScope, readonly: false });
    assert.equal(off.ok, true);
    config.resetConfigCache();
    assert.equal(config.isScopeReadonly(config.loadConfig(), dsScope), false);

    // 重新变为只读后再配置可用 wikiSync → 自动解除
    makeDatasource(dsScope);
    const dsFile = path.join(dataDir, dsScope, 'datasource.json');
    fs.unlinkSync(dsFile);
    config.setScopeReadonlyInConfigFile(dsScope, true);
    config.resetConfigCache();
    assert.equal(config.isScopeReadonly(config.loadConfig(), dsScope), true);

    const written = config.setScopeWikiSyncInConfigFile(dsScope, { enabled: true, sourceDir: path.join(tmpRoot, 'wiki2') });
    assert.equal(written.ok, true);
    config.resetConfigCache();
    cfg = config.loadConfig();
    assert.equal(config.isScopeReadonly(cfg, dsScope), false);
    assert.equal(config.getScopeReadonlyScopes(cfg).includes(dsScope), false);

    // 清理
    rmDatasource(dsScope);
    writeConfig();
    config.resetConfigCache();
  });

  it('写入不可用 wikiSync（enabled:false）不移除名单，仍保持只读', () => {
    writeConfig({ scopeReadonly: [dsScope] });
    config.resetConfigCache();
    const written = config.setScopeWikiSyncInConfigFile(dsScope, { enabled: false, sourceDir: path.join(tmpRoot, 'wiki3') });
    assert.equal(written.ok, true);
    config.resetConfigCache();
    const cfg = config.loadConfig();
    assert.equal(config.isScopeReadonly(cfg, dsScope), true);
    assert.ok(config.getScopeReadonlyScopes(cfg).includes(dsScope));
    writeConfig();
    config.resetConfigCache();
  });
});

describe('数据源维护通道与代码目录解耦（REQ-09）', () => {
  it('datasource-prune 在只读库放行（EXEMPT_OPS），逐条写入仍拦截', () => {
    makeDatasource(dsScope);
    writeConfig({ scopeReadonly: [manualScope] });
    config.resetConfigCache();
    assert.equal(policy.describeOperationPolicy('datasource-prune'), 'exempt');
    policy.assertOperationWritable(dsScope, 'datasource-prune');
    policy.assertOperationWritable(manualScope, 'datasource-prune');
    assert.throws(
      () => policy.assertOperationWritable(dsScope, 'store'),
      (err: unknown) => (err as { code?: string }).code === 'SCOPE_READONLY',
    );
    assert.throws(
      () => policy.assertOperationWritable(manualScope, 'batch-delete'),
      (err: unknown) => (err as { code?: string }).code === 'SCOPE_READONLY',
    );
    writeConfig();
    config.resetConfigCache();
  });

  it('数据源仍存在时写入可用 wikiSync 被拒绝（ADD_DATASOURCE_CONFLICT）', () => {
    makeDatasource(dsScope);
    writeConfig();
    config.resetConfigCache();
    const written = config.setScopeWikiSyncInConfigFile(dsScope, { enabled: true, sourceDir: path.join(tmpRoot, 'wiki4') });
    assert.equal(written.ok, false);
    if (written.ok) return;
    assert.equal(written.code, 'ADD_DATASOURCE_CONFLICT');
    // enabled:false 的 wikiSync 不算可用，允许写入（兼容历史配置）
    const disabled = config.setScopeWikiSyncInConfigFile(dsScope, { enabled: false, sourceDir: path.join(tmpRoot, 'wiki4') });
    assert.equal(disabled.ok, true);
    writeConfig();
    config.resetConfigCache();
  });

  it('scope list 透出 readonlyReason；视图成员 meta 同口径', async () => {
    makeDatasource(dsScope);
    writeConfig({ scopeReadonly: [manualScope] });
    config.resetConfigCache();
    const { buildMemberMeta } = await import('../src/lib/view-member-meta.js');
    const meta = buildMemberMeta({
      members: [dsScope, manualScope],
      kbScopes: new Set([dsScope, manualScope]),
      vectorScopes: new Set(),
      isReadonly: (s) => config.isScopeReadonly(config.loadConfig(), s),
      readonlyReasonOf: (s) => config.scopeReadonlyReason(config.loadConfig(), s),
      docCountOf: () => 0,
      scheduledScopes: new Map(),
    });
    assert.equal(meta.memberMeta[0]?.readonly, true);
    assert.equal(meta.memberMeta[0]?.readonlyReason, 'datasource');
    assert.equal(meta.memberMeta[1]?.readonlyReason, 'manual');
    writeConfig();
    config.resetConfigCache();
  });
});

describe('数据源待删候选清理真实链路（datasource-prune op 放行）', () => {
  it('只读数据源 scope：datasource-prune 批量删除可执行，普通 batch-delete 仍被拦', async () => {
    const { initScope, readJson, writeJson } = await import('../src/lib/store.js');
    const { getRelationsCachePath, getKbDir, getLocalKbDir } = await import('../src/lib/scope.js');
    const { executeBatchDelete } = await import('../src/delete-relation.js');
    const scope = 'pr-scope';
    fs.writeFileSync(cfgPath, JSON.stringify({
      dataDir,
      backupDir: path.join(tmpRoot, 'backup'),
      vectorDir: path.join(tmpRoot, 'vector'),
      scopeMode: 'default',
      scopes: { [scope]: {} },
    }, null, 2), 'utf-8');
    config.resetConfigCache();
    initScope(scope);
    const cachePath = getRelationsCachePath(scope);
    const cache = readJson(cachePath) as { groups?: Record<string, unknown> };
    const rel = 'gone-doc';
    cache.groups = {
      g: {
        hot_relations: [{
          id: 'r1', text: rel, score: 0, useCount: 0, lastUsedTime: null,
          sourcePath: `g/${rel}.md`, ftsIds: [], ftsIndexComplete: false,
        }],
        keywords: [],
      },
    };
    writeJson(cachePath, cache);
    const kbPath = getLocalKbDir(scope, 'g');
    fs.mkdirSync(path.dirname(kbPath), { recursive: true });
    writeJson(kbPath, { [rel]: '# body' });
    fs.writeFileSync(path.join(getKbDir(scope), 'datasource.json'), JSON.stringify({ version: 3, scope, type: 'directory', dir: tmpRoot }), 'utf-8');

    const blocked = await executeBatchDelete(scope, [{ group: 'g', relation: rel }], { wikiDelete: false });
    assert.equal(blocked.ok, false);
    assert.ok(String(blocked.results[0]?.reason ?? '').includes('SCOPE_READONLY') || String(blocked.results[0]?.reason ?? '').includes('为只读'));

    const pruned = await executeBatchDelete(scope, [{ group: 'g', relation: rel }], { wikiDelete: false, op: 'datasource-prune' });
    assert.equal(pruned.results.filter((item) => item.deleted).length, 1, JSON.stringify(pruned.results));
    writeConfig();
    config.resetConfigCache();
  });
});
