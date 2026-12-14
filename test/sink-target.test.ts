/**
 * sink-target.test.ts —— S-02 sink 目标判定（B3）
 *
 * 覆盖三分支与副作用（每一步都是「会不会动用户的库/配置」的判断）：
 *   ① 事件库已有 wiki 回写 → 直接写事件库；**不建库、不建视图、不写 registry**
 *   ② 未开回写 → 自动建 `{原库}-wiki`：config 注册 + 目录 + registry + 关联链接 + 视图
 *   ③ 同名库已存在但不在 registry → `SINK_SCOPE_NAME_CONFLICT`，**不改用户配置**
 *   ④ `create:false` 只读探测 → `SINK_SCOPE_NOT_WRITABLE`，零副作用
 *   ⑤ 幂等：重复解析不再新建/不再重复写链接
 *   ⑥ `ki_scope_list` 对 sink 库带 `aiSink.eventScope`，普通库不带
 *
 * 隔离：独立临时 YAML 配置 + 临时 dataDir（不触碰仓库 kb/ 与真实 ~/.ki）。
 * 运行：env -u NODE_OPTIONS -u BASH_ENV npx jiti test/sink-target.test.ts
 */

import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ki-sink-target-'));
const configPath = path.join(tmpDir, 'config.yaml');
const dataDir = path.join(tmpDir, 'kb');
const wikiBase = path.join(tmpDir, 'wiki');

fs.writeFileSync(configPath, [
  `dataDir: ${dataDir}`,
  `vectorDir: ${path.join(tmpDir, 'vector')}`,
  `backupDir: ${path.join(tmpDir, 'backup')}`,
  `wikiSink:`,
  `  rootDir: ${wikiBase}`,
  'scopeMode: default',
  'scopes:',
  '  ev: {}',
  '  # 已有 wiki 回写的库',
  '  ev-ready:',
  '    wikiSync:',
  '      enabled: true',
  `      sourceDir: ${path.join(tmpDir, 'ready-wiki')}`,
  '  # 用户自己占用了 sink 命名',
  '  occupied-wiki: {}',
  '  # 视图名被用户的知识库占用（验证视图失败不阻塞）',
  '  cf: {}',
  '  cf-wiki-view: {}',
  '  # 显式开了回写却没给 sourceDir（配置坏了）',
  '  ev-broken:',
  '    wikiSync:',
  '      enabled: true',
  '',
].join('\n'), 'utf-8');

process.env.KI_CONFIG_PATH = configPath;
process.env.KI_HOME = path.join(tmpDir, 'ki-home');

type ConfigLib = typeof import('../src/lib/config.js');
type SinkScopeLib = typeof import('../src/lib/sink-scope.js');
type RegistryLib = typeof import('../src/lib/sink-registry.js');

let configLib: ConfigLib;
let sinkScope: SinkScopeLib;
let registry: RegistryLib;

before(async () => {
  configLib = await import('../src/lib/config.js');
  sinkScope = await import('../src/lib/sink-scope.js');
  registry = await import('../src/lib/sink-registry.js');
  configLib.resetConfigCache();
});

after(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

function cfg() {
  configLib.resetConfigCache();
  return configLib.loadConfig();
}

describe('resolveSinkTarget · 分支①：事件库已开 wiki', () => {
  it('直接写事件库，不产生任何 sink 副作用', async () => {
    const res = await sinkScope.resolveSinkTarget(cfg(), 'ev-ready', { create: true });
    assert.equal(res.target.kind, 'event-scope');
    assert.equal(res.target.writeScope, 'ev-ready');
    assert.equal(res.target.view, null);
    assert.equal(res.target.scopeLink, null);
    assert.deepEqual(res.created, { scope: false, view: false, link: false });
    assert.equal(fs.existsSync(registry.getSinkRegistryPath(cfg())), false, '不得写 registry');
  });
});

describe('resolveSinkTarget · 分支②：自动建 sink 库', () => {
  it('建库 + config 注册 + 目录 + registry + 关联链接 + 视图', async () => {
    const res = await sinkScope.resolveSinkTarget(cfg(), 'ev', { create: true });
    assert.equal(res.target.kind, 'sink-scope');
    assert.equal(res.target.writeScope, 'ev-wiki');
    assert.equal(res.target.wikiRoot, path.join(wikiBase, 'ev-wiki'));
    assert.equal(fs.existsSync(path.join(wikiBase, 'ev-wiki')), true);

    // config：sink 库已注册且开了回写
    const sync = configLib.getScopeWikiSync(cfg(), 'ev-wiki');
    assert.equal(sync?.enabled, true);
    assert.equal(sync?.sourceDir, path.join(wikiBase, 'ev-wiki'));

    // registry：一条记录
    const reg = registry.readSinkRegistry(cfg());
    assert.equal(reg.ev?.sinkScope, 'ev-wiki');
    assert.equal(reg.ev?.view, 'ev-wiki-view');
    assert.match(reg.ev?.description ?? '', /AI 沉淀专用库/);

    // 视图：成员含两个库
    const views = (await import('../src/lib/scope-view.js')).readViews(cfg());
    assert.deepEqual([...views['ev-wiki-view']!.members].sort(), ['ev', 'ev-wiki']);

    // 关联链接：写进 prompt-config 的 shared.scopeLinks（2026-12-14 起归「AI 资源」共用域；
    // 磁盘上 analysis.scopeLinks 是服务端双写的**镜像**，供旧版本回滚读取）
    const prompt = (await import('../src/lib/chat/prompt-config.js')).readPromptConfig(cfg()).config;
    const links = prompt.shared?.scopeLinks ?? [];
    const hit = links.find((l) => l.from === 'ev' && l.to === 'ev-wiki');
    assert.ok(hit, '必须写入 from=ev,to=ev-wiki 的关联边');
    assert.match(hit!.description, /AI 沉淀专用库/);
    assert.deepEqual(
      prompt.analysis?.scopeLinks,
      links,
      'analysis.scopeLinks 必须与 shared.scopeLinks 一致（双写镜像）',
    );

    assert.equal(res.created.scope, true);
    assert.equal(res.created.view, true);
    assert.equal(res.created.link, true);
  });

  it('幂等：重复解析不再新建，也不重复写链接/记录', async () => {
    const before = JSON.stringify(registry.readSinkRegistry(cfg()).ev);
    const res = await sinkScope.resolveSinkTarget(cfg(), 'ev', { create: true });
    assert.deepEqual(res.created, { scope: false, view: false, link: false });
    assert.equal(JSON.stringify(registry.readSinkRegistry(cfg()).ev), before);

    const prompt = (await import('../src/lib/chat/prompt-config.js')).readPromptConfig(cfg()).config;
    const links = (prompt.analysis?.scopeLinks ?? []).filter((l) => l.from === 'ev' && l.to === 'ev-wiki');
    assert.equal(links.length, 1, '同一对库只能有一条关联边');
  });
});

describe('resolveSinkTarget · 分支③：同名冲突', () => {
  it('库已存在但不在 registry → SINK_SCOPE_NAME_CONFLICT，且不改它', async () => {
    await assert.rejects(
      () => sinkScope.resolveSinkTarget(cfg(), 'occupied', { create: true }),
      (err: any) => err?.code === 'SINK_SCOPE_NAME_CONFLICT',
    );
    // 用户的库保持原样（没有 wikiSync）
    assert.equal(configLib.getScopeWikiSync(cfg(), 'occupied-wiki'), null);
    assert.equal(registry.readSinkRegistry(cfg()).occupied, undefined);
  });
});

describe('resolveSinkTarget · 配置坏了（R4）', () => {
  it('enabled=true 但解析不出目录 → SINK_SCOPE_NOT_WRITABLE，不自动建库掩盖', async () => {
    await assert.rejects(
      () => sinkScope.resolveSinkTarget(cfg(), 'ev-broken', { create: true }),
      (err: any) => err?.code === 'SINK_SCOPE_NOT_WRITABLE',
    );
    assert.equal(fs.existsSync(path.join(wikiBase, 'ev-broken-wiki')), false);
    assert.equal(registry.readSinkRegistry(cfg())['ev-broken'], undefined);
  });
});

describe('resolveSinkTarget · 分支④：只读探测', () => {
  it('create:false 且未开 wiki → SINK_SCOPE_NOT_WRITABLE，零副作用', async () => {
    await assert.rejects(
      () => sinkScope.resolveSinkTarget(cfg(), 'probe', { create: false }),
      (err: any) => err?.code === 'SINK_SCOPE_NOT_WRITABLE',
    );
    assert.equal(fs.existsSync(path.join(wikiBase, 'probe-wiki')), false);
    assert.equal(registry.readSinkRegistry(cfg()).probe, undefined);
  });
});

describe('ki_scope_list · aiSink 标记', () => {
  it('sink 库带 aiSink.eventScope；普通库不带', async () => {
    await sinkScope.resolveSinkTarget(cfg(), 'ev', { create: true });
    const { executeScopeList } = await import('../src/scope.js');
    const list = await executeScopeList();
    const sinkEntry = list.scopes.find((s) => s.scope === 'ev-wiki');
    const normalEntry = list.scopes.find((s) => s.scope === 'ev');
    assert.equal(sinkEntry?.aiSink?.eventScope, 'ev');
    assert.equal(normalEntry?.aiSink, undefined);
  });
});

describe('resolveSinkTarget · 非阻塞失败', () => {
  it('视图名与已有 scope 撞名 → view=null + warning，沉淀照落 sink 库', async () => {
    const res = await sinkScope.resolveSinkTarget(cfg(), 'cf', { create: true });
    assert.equal(res.target.kind, 'sink-scope');
    assert.equal(res.target.writeScope, 'cf-wiki');
    assert.equal(res.target.view, null, '视图建不出来就不能谎报视图名');
    assert.equal(res.warnings.length > 0, true, '视图失败必须以 warning 透出');
    assert.match(res.warnings[0]!, /视图/);
    // 落点仍然成立：scope 注册与目录都在
    assert.equal(fs.existsSync(path.join(wikiBase, 'cf-wiki')), true);
    assert.equal(configLib.getScopeWikiSync(cfg(), 'cf-wiki')?.enabled, true);
  });
});
