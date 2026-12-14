/**
 * dir-agents.test.ts —— 「目录描述」（KIAGENTS.md）读写与注入裁剪（2026-12-14 · R2）
 *
 * 覆盖的都是"错了不会报错、只会让 AI 看不到说明"的地方：
 *   ① 写主目录 → 落知识库 group=''；写关联资源 → group=<资源名>；
 *   ② 读优先级：**目录本地 KIAGENTS.md > 知识库副本**；本地为空 ≠ 没有；
 *   ③ 资源名校验（路径分隔符 / 保留名 / assets）；
 *   ④ 写入的长度与空值校验（fail-loud，不静默截断用户输入）；
 *   ⑤ 注入块裁剪：单根上限、总量上限、全空不注入。
 *
 * 不联网：vector / fts 全 mock（同 `sync-relation-event-visibility.test.ts` 策略）。
 *
 * 运行：env -u NODE_OPTIONS -u BASH_ENV npx jiti test/dir-agents.test.ts
 */

import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { registerTestScope, cleanupTestConfig } from './test-config.js';

type DirAgentsModule = typeof import('../src/lib/dir-agents.js');
type AiResourcesModule = typeof import('../src/lib/ai-resources.js');

let dirAgents: DirAgentsModule;
let aiResources: AiResourcesModule;
let storeModule: typeof import('../src/lib/store.js');
let scopeModule: typeof import('../src/lib/scope.js');

/** 每个用例独立的临时目录（模拟"映射的代码目录"） */
const tmpDirs: string[] = [];

function makeTmpDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ki-dir-agents-'));
  tmpDirs.push(dir);
  return dir;
}

function makeScope(tag: string): string {
  const scope = `dir-agents-${tag}-${Date.now()}-${Math.floor(Math.random() * 1000)}`;
  registerTestScope(scope);
  storeModule.initScope(scope);
  return scope;
}

/** 写入类的 scope 只在 before 里初始化一次：`initScope` 与首写各要数秒（zvec worker 起停） */
let scopeA = '';
let scopeB = '';
let scopeC = '';

before(async () => {
  const vectorClient = await import('../src/lib/vector-client.js');
  (vectorClient as any).ensureVectorAvailable = async () => ({ available: true });
  (vectorClient as any).assertVectorDimensionCompatible = async () => undefined;
  (vectorClient as any).vectorBulkStore = async (params: any) => {
    const results = params.entries.map((_: unknown, i: number) => ({ index: i, memoryId: `mock_${i}`, success: true }));
    return { total: results.length, succeeded: results.length, failed: 0, results };
  };
  (vectorClient as any).vectorDelete = async (params: any) => {
    if (typeof vectorClient.normalizeVectorDeleteResult === 'function') {
      return vectorClient.normalizeVectorDeleteResult(params.ids, { ok: params.ids.length, failed: 0, errors: [] });
    }
    return { ok: params.ids.length, failed: 0, errors: [] };
  };

  const ftsClient = await import('../src/lib/fts-client.js');
  (ftsClient as any).ftsBulkStore = async (entries: any[]) => ({ ids: entries.map((e) => `${e.scope}/${e.group}/${e.relation}`), failed: 0 });
  (ftsClient as any).ftsDeleteByIds = async (params: { ids: string[] }) => ({ deleted: params.ids.length, failed: 0, failedIds: [] });
  (ftsClient as any).closeFtsEngine = async () => {};

  storeModule = await import('../src/lib/store.js');
  scopeModule = await import('../src/lib/scope.js');
  dirAgents = await import('../src/lib/dir-agents.js');
  aiResources = await import('../src/lib/ai-resources.js');

  scopeA = makeScope('a');
  scopeB = makeScope('b');
  // C 只读：不 initScope（"库还不存在"本身就是要覆盖的一种状态）
  scopeC = `dir-agents-c-${Date.now()}`;
  registerTestScope(scopeC);
});

after(() => {
  for (const dir of tmpDirs) fs.rmSync(dir, { recursive: true, force: true });
  cleanupTestConfig();
});

describe('① 写入落点：主目录在根，资源在 <资源名>/', () => {
  it('主目录 → group 为空串（根），读回 source=kb', async () => {
    const written = await dirAgents.writeDirAgents({
      scope: scopeA,
      target: { kind: 'primary' },
      content: '# 仓库结构\n- src/lib 核心逻辑\n- web/src 前端',
    });
    assert.equal(written.ok, true, JSON.stringify(written));

    const read = await dirAgents.readDirAgents({ scope: scopeA, dir: makeTmpDir(), target: { kind: 'primary' } });
    assert.equal(read.source, 'kb');
    assert.equal(read.group, '');
    assert.equal(read.relation, 'KIAGENTS');
    assert.match(read.content, /src\/lib 核心逻辑/);
  });

  it('关联资源 → group = 资源名', async () => {
    const written = await dirAgents.writeDirAgents({
      scope: scopeB,
      target: { kind: 'resource', resource: 'api-docs' },
      content: '# 接口契约\n- openapi.yaml 是唯一真源',
    });
    assert.equal(written.ok, true, JSON.stringify(written));

    const read = await dirAgents.readDirAgents({
      scope: scopeB,
      dir: makeTmpDir(),
      target: { kind: 'resource', resource: 'api-docs' },
    });
    assert.equal(read.source, 'kb');
    assert.equal(read.group, 'api-docs');
    assert.match(read.content, /openapi\.yaml/);
  });
});

describe('② 读优先级：本地文件 > 知识库副本', () => {
  it('本地有 KIAGENTS.md 时优先本地（知识库里那份不被采用）', async () => {
    const dir = makeTmpDir();
    fs.writeFileSync(path.join(dir, 'KIAGENTS.md'), '# 本地说明\n只读优先', 'utf-8');

    // scopeA 的根已有知识库副本（① 写入的"仓库结构"），这里必须拿到本地那版
    const read = await dirAgents.readDirAgents({ scope: scopeA, dir, target: { kind: 'primary' } });
    assert.equal(read.source, 'local');
    assert.match(read.content, /本地说明/);
    assert.doesNotMatch(read.content, /仓库结构/);
  });

  it('本地文件超上限 → 截断并标记（不整份塞进上下文）', async () => {
    const dir = makeTmpDir();
    fs.writeFileSync(path.join(dir, 'KIAGENTS.md'), 'x'.repeat(dirAgents.DIR_AGENTS_FILE_MAX_BYTES + 100), 'utf-8');

    const read = await dirAgents.readDirAgents({ scope: scopeC, dir, target: { kind: 'primary' } });
    assert.equal(read.source, 'local');
    assert.equal(read.truncated, true);
    assert.ok(read.content.length <= dirAgents.DIR_AGENTS_FILE_MAX_BYTES);
  });

  it('本地文件存在但为空 → source=local、内容为空（不是 none）', async () => {
    const dir = makeTmpDir();
    fs.writeFileSync(path.join(dir, 'KIAGENTS.md'), '   \n', 'utf-8');

    const read = await dirAgents.readDirAgents({ scope: scopeC, dir, target: { kind: 'primary' } });
    assert.equal(read.source, 'local');
    assert.equal(read.content.trim(), '');
  });

  it('本地与知识库都没有 → none', async () => {
    const read = await dirAgents.readDirAgents({ scope: scopeC, dir: makeTmpDir(), target: { kind: 'primary' } });
    assert.equal(read.source, 'none');
    assert.equal(read.content, '');
  });
});

describe('③ 资源名校验', () => {
  it('合法名字原样返回；路径分隔符 / 保留名 / assets 一律拒绝', () => {
    assert.equal(dirAgents.resourceGroupName('api-docs'), 'api-docs');
    assert.equal(dirAgents.resourceGroupName('  前端  '), '前端');
    for (const bad of ['', 'a/b', 'a\\b', '..', '__root__', 'assets', '.hidden', 'a b']) {
      assert.equal(dirAgents.resourceGroupName(bad), null, `应拒绝：${bad}`);
    }
  });

  it('dirAgentsGroup：非法资源名抛错（调用方转成 400）', () => {
    assert.equal(dirAgents.dirAgentsGroup({ kind: 'primary' }), '');
    assert.throws(() => dirAgents.dirAgentsGroup({ kind: 'resource', resource: 'a/b' }));
  });
});

describe('④ 写入校验（fail-loud，不静默截断）', () => {
  it('空内容 / 超长内容 → 400（不写知识库）', async () => {
    const empty = await dirAgents.writeDirAgents({ scope: scopeC, target: { kind: 'primary' }, content: '   ' });
    assert.equal(empty.ok, false);
    assert.equal((empty as { code: string }).code, 'DIR_AGENTS_INVALID');

    const tooLong = await dirAgents.writeDirAgents({
      scope: scopeC,
      target: { kind: 'primary' },
      content: 'y'.repeat(dirAgents.DIR_AGENTS_MAX_CHARS + 1),
    });
    assert.equal(tooLong.ok, false);

    const read = await dirAgents.readDirAgents({ scope: scopeC, dir: makeTmpDir(), target: { kind: 'primary' } });
    assert.equal(read.source, 'none', '非法写入不得落库');
  });
});

describe('⑤ 注入块：裁剪与"全空不注入"', () => {
  it('没有任何说明 → 空串（不注入空标题）', () => {
    assert.equal(aiResources.renderCodeRootsBlock([]), '');
    assert.equal(aiResources.renderCodeRootsBlock([
      { label: 'a', source: 'none', content: '', truncated: false },
      { label: 'b', source: 'none', content: '', truncated: false },
    ]), '');
  });

  it('单根超限 → 截断标记；总量超限 → 后续根只留标签', () => {
    const long = 'z'.repeat(aiResources.DIR_AGENTS_INJECT_PER_ROOT + 500);
    const block = aiResources.renderCodeRootsBlock([
      { label: 'kisearch', source: 'kb', content: long, truncated: false },
      { label: 'monitor', source: 'kb', content: 'm'.repeat(4000), truncated: false },
    ]);
    assert.match(block, /kisearch/);
    assert.match(block, /已截断/);
    assert.ok(block.length <= aiResources.DIR_AGENTS_INJECT_PER_ROOT + aiResources.DIR_AGENTS_INJECT_TOTAL + 500);
    assert.match(block, /monitor/);
  });

  it('无说明的根仍列标签（告诉 AI 这个 root 能填）', () => {
    const block = aiResources.renderCodeRootsBlock([
      { label: 'a', source: 'kb', content: '有说明', truncated: false },
      { label: 'b', source: 'none', content: '', truncated: false },
    ]);
    assert.match(block, /- a\n有说明/);
    assert.match(block, /- b（未配置说明）/);
  });
});
