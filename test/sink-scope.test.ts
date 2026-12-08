/**
 * sink-scope.test.ts —— AI 沉淀的 P4 地基（B1）
 *
 * 覆盖两块**后续全部依赖**的地基行为：
 *   1. `ensureScopeWithWikiSync`：给 scope 开 wiki 回写（写 config + 建目录 + 初始化 scope）
 *      · YAML 注释 / 兄弟键保留（用户手写的 config 不能被写坏）
 *      · 幂等（第二次 created=false / changed=false）
 *      · 纠正（enabled:false 或 sourceDir 指向别处 → repaired=true）
 *      · fail-loud（无配置文件 / 根目录相对路径 / 根目录在 KB 内）
 *      · strict 模式：必须先注册再建目录（否则 ensureScopeDir 直接拒绝）
 *   2. `setEventClosedHook`：收口后触发、普通流转不触发、钩子抛错不影响流转
 *
 * 隔离：独立临时 YAML 配置（含注释）+ 临时 dataDir；不触碰真实 ~/.ki。
 * 运行：env -u NODE_OPTIONS -u BASH_ENV npx jiti test/sink-scope.test.ts
 */

import { describe, it, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ki-sink-scope-'));
const configPath = path.join(tmpDir, 'config.yaml');
const dataDir = path.join(tmpDir, 'kb');
const wikiRootBase = path.join(tmpDir, 'wiki');

/*
 * 刻意写成 YAML 且带注释：这是「写配置不能清空用户注释」回归的载体。
 * `strict` 模式同时把「先注册再建目录」的顺序钉死 —— 顺序反了这里最先红。
 */
fs.writeFileSync(configPath, [
  '# 用户手写注释：这一行必须保留',
  `dataDir: ${dataDir}`,
  `vectorDir: ${path.join(tmpDir, 'vector')}`,
  `backupDir: ${path.join(tmpDir, 'backup')}`,
  'scopeMode: strict',
  'scopes:',
  '  # 已有业务库（本用例不应改动它的兄弟键）',
  '  demo:',
  '    kbDir: ' + path.join(tmpDir, 'custom-kb'),
  '',
].join('\n'), 'utf-8');

process.env.KI_CONFIG_PATH = configPath;
process.env.KI_HOME = path.join(tmpDir, 'ki-home');

const SCOPE = 'demo';
const SINK_SCOPE = 'demo-wiki';

type ConfigLib = typeof import('../src/lib/config.js');
type SinkScopeLib = typeof import('../src/lib/sink-scope.js');
type EventLib = typeof import('../src/lib/events/event-service.js');
type TypeLib = typeof import('../src/lib/events/type-service.js');

let configLib: ConfigLib;
let sinkScope: SinkScopeLib;
let events: EventLib;
let types: TypeLib;

function readConfigText(): string {
  return fs.readFileSync(configPath, 'utf-8');
}

function wikiSyncOf(scope: string): { enabled: boolean; sourceDir?: string; autoBackfill?: boolean } | null {
  configLib.resetConfigCache();
  return configLib.getScopeWikiSync(configLib.loadConfig(), scope);
}

before(async () => {
  configLib = await import('../src/lib/config.js');
  sinkScope = await import('../src/lib/sink-scope.js');
  events = await import('../src/lib/events/event-service.js');
  types = await import('../src/lib/events/type-service.js');
  configLib.resetConfigCache();
});

after(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

beforeEach(() => {
  configLib.resetConfigCache();
});

describe('ensureScopeWithWikiSync · 正常路径', () => {
  it('新建 sink scope：写入 wikiSync、保留注释与兄弟键、建目录', async () => {
    const root = path.join(wikiRootBase, SINK_SCOPE);
    const res = await sinkScope.ensureScopeWithWikiSync(SINK_SCOPE, root);

    assert.equal(res.created, true);
    assert.equal(res.repaired, false);
    assert.equal(res.wikiRoot, root);
    assert.equal(fs.existsSync(root), true, 'wiki 根目录必须被创建');

    const text = readConfigText();
    assert.match(text, /# 用户手写注释：这一行必须保留/, '顶部注释不能被写坏');
    assert.match(text, /# 已有业务库/, 'scopes 内的注释也要保留');

    const sync = wikiSyncOf(SINK_SCOPE);
    assert.deepEqual(sync, { enabled: true, sourceDir: root, autoBackfill: false });

    // 兄弟键不受影响：demo 的 kbDir 必须还在
    const demo = configLib.loadConfig().scopes[SCOPE];
    assert.equal(demo?.kbDir, path.join(tmpDir, 'custom-kb'));
  });

  it('重复调用幂等：created=false / repaired=false，配置内容不变', async () => {
    const root = path.join(wikiRootBase, SINK_SCOPE);
    const before = readConfigText();
    const res = await sinkScope.ensureScopeWithWikiSync(SINK_SCOPE, root);

    assert.equal(res.created, false);
    assert.equal(res.repaired, false);
    assert.equal(readConfigText(), before, '内容应逐字不变（changed=false）');
  });
});

describe('ensureScopeWithWikiSync · 纠正', () => {
  it('enabled=false → repaired=true 并改回 true', async () => {
    const root = path.join(wikiRootBase, SINK_SCOPE);
    const written = configLib.setScopeWikiSyncInConfigFile(SINK_SCOPE, {
      enabled: false,
      sourceDir: root,
    });
    assert.equal(written.ok, true);

    const res = await sinkScope.ensureScopeWithWikiSync(SINK_SCOPE, root);
    assert.equal(res.created, false);
    assert.equal(res.repaired, true);
    assert.equal(wikiSyncOf(SINK_SCOPE)?.enabled, true);
  });

  it('sourceDir 指向别处 → repaired=true 并改回目标根目录', async () => {
    const root = path.join(wikiRootBase, SINK_SCOPE);
    configLib.setScopeWikiSyncInConfigFile(SINK_SCOPE, { enabled: true, sourceDir: path.join(tmpDir, 'other-wiki') });
    configLib.resetConfigCache();

    const res = await sinkScope.ensureScopeWithWikiSync(SINK_SCOPE, root);
    assert.equal(res.repaired, true);
    assert.equal(wikiSyncOf(SINK_SCOPE)?.sourceDir, root);
  });
});

describe('ensureScopeWithWikiSync · fail-loud', () => {
  it('相对路径根目录 → SINK_WIKI_ROOT_INVALID', async () => {
    await assert.rejects(
      sinkScope.ensureScopeWithWikiSync(SINK_SCOPE, 'relative/wiki'),
      (err: any) => err?.code === 'SINK_WIKI_ROOT_INVALID',
    );
  });

  it('根目录位于该 scope 的 KB 目录内 → SINK_WIKI_ROOT_INVALID', async () => {
    const kbDir = path.join(dataDir, SINK_SCOPE);
    await assert.rejects(
      sinkScope.ensureScopeWithWikiSync(SINK_SCOPE, path.join(kbDir, 'wiki')),
      (err: any) => err?.code === 'SINK_WIKI_ROOT_INVALID',
    );
  });

  it('根目录等于 KB 目录 → SINK_WIKI_ROOT_INVALID', async () => {
    await assert.rejects(
      sinkScope.ensureScopeWithWikiSync(SINK_SCOPE, path.join(dataDir, SINK_SCOPE)),
      (err: any) => err?.code === 'SINK_WIKI_ROOT_INVALID',
    );
  });

  it('配置文件不存在 → SINK_SCOPE_CONFIG_FAILED（不自动建文件）', async () => {
    const missing = path.join(tmpDir, 'nope.yaml');
    const prev = process.env.KI_CONFIG_PATH;
    process.env.KI_CONFIG_PATH = missing;
    configLib.resetConfigCache();
    try {
      await assert.rejects(
        sinkScope.ensureScopeWithWikiSync('ghost-wiki', path.join(wikiRootBase, 'ghost-wiki')),
        (err: any) => err?.code === 'SINK_SCOPE_CONFIG_FAILED',
      );
      assert.equal(fs.existsSync(missing), false, '不得自动创建配置文件');
    } finally {
      process.env.KI_CONFIG_PATH = prev;
      configLib.resetConfigCache();
    }
  });
});

describe('setEventClosedHook · 提交后钩子', () => {
  it('收口触发一次，普通流转不触发', async () => {
    const scope = `${SCOPE}`;
    const type = types.listTypes(scope)[0]!;
    const terminal = type.stages.at(-1)!;
    const middle = type.stages[1] ?? type.stages[0]!;

    const seen: Array<{ scope: string; eventId: string; at: number; terminalAction?: string }> = [];
    events.setEventClosedHook((p) => {
      seen.push({ scope: p.scope, eventId: p.event.id, at: p.at, ...(p.terminalAction ? { terminalAction: p.terminalAction } : {}) });
    });

    try {
      const ev = await events.createEvent(scope, { title: '钩子测试', typeId: type.id });
      await events.transitionEvent(scope, { event: ev.id, stage: middle.name });
      await new Promise<void>((r) => setImmediate(r));
      assert.equal(seen.length, 0, '普通流转不得触发收口钩子');

      const out = await events.transitionEvent(scope, { event: ev.id, stage: terminal.name });
      assert.equal(out.closed, true);
      await new Promise<void>((r) => setImmediate(r));
      assert.equal(seen.length, 1);
      assert.equal(seen[0]!.scope, scope);
      assert.equal(seen[0]!.eventId, ev.id);
      assert.equal(seen[0]!.at, out.event.closedAt);
    } finally {
      events.setEventClosedHook(null);
    }
  });

  it('钩子抛错不影响流转结果', async () => {
    const scope = `${SCOPE}`;
    const type = types.listTypes(scope)[1] ?? types.listTypes(scope)[0]!;
    const terminal = type.stages.at(-1)!;

    events.setEventClosedHook(() => {
      throw new Error('hook boom');
    });
    try {
      const ev = await events.createEvent(scope, { title: '钩子抛错', typeId: type.id });
      const out = await events.transitionEvent(scope, { event: ev.id, stage: terminal.name });
      assert.equal(out.closed, true, '钩子失败不能让流转失败');
    } finally {
      events.setEventClosedHook(null);
    }
  });
});
