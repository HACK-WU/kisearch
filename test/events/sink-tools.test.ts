/**
 * sink-tools.test.ts —— `ki_sink_delete` 的三态与参数契约（B5 · S-03）
 *
 * 工具层是模型能碰到的唯一删除入口，这里锁的是**对外契约**：
 *   · 缺 reason / 目标库不可写 → 明确报错（不静默）；
 *   · 数据源文档 → SINK_DATA_SOURCE_READONLY；
 *   · 确认开启（默认）→ `queued`（只入待确认，绝不删）；
 *   · 确认关闭 + 护栏全过 → `deleted`（进回收站）；
 *   · 跨事件引用 → `unlinked`（文档本体仍在）。
 *
 * 运行：env -u NODE_OPTIONS -u BASH_ENV npx jiti test/events/sink-tools.test.ts
 */

import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { registerTestScope, cleanupTestConfig } from '../test-config.js';
import { initScope } from '../../src/lib/store.js';
import { getKbDir, getLocalKbDir } from '../../src/lib/scope.js';
import { resetConfigCache, setScopeWikiSyncInConfigFile } from '../../src/lib/config.js';
import { loadGroupCache, writeGroupCache } from '../../src/lib/group-cache.js';
import { createEvent } from '../../src/lib/events/event-service.js';
import { addRefs } from '../../src/lib/events/refs-service.js';
import { listTypes } from '../../src/lib/events/type-service.js';
import type { Relation } from '../../src/lib/scoring.js';
import { buildSinkDeleteToolEntry, guardWritableEntries, type SinkToolContext } from '../../src/lib/chat/sink-tools.js';
import { readSinkDoc, writeSinkDocUnlocked, CURRENT_BOOT_ID } from '../../src/lib/events/sink-store.js';

const scope = `sink-tools-${Date.now()}`;
let tmpDir = '';
let wikiDir = '';

function seedDoc(group: string, name: string, opts?: { isImported?: boolean }): void {
  const rel: Relation = {
    id: `rel_${name}`, text: name, score: 0, useCount: 0, lastUsedTime: null,
    isImported: opts?.isImported === true,
  };
  const prev = (loadGroupCache(scope, group)?.hot_relations ?? []) as Relation[];
  writeGroupCache(scope, group, {
    version: 1, scope, hot_relations: [...prev.filter((r) => r.text !== name), rel], keywords: [], updatedAt: null,
  });
  const json = getLocalKbDir(scope, group);
  fs.mkdirSync(path.dirname(json), { recursive: true });
  const map = fs.existsSync(json) ? JSON.parse(fs.readFileSync(json, 'utf-8')) as Record<string, string> : {};
  map[name] = `正文-${name}`;
  fs.writeFileSync(json, JSON.stringify(map), 'utf-8');
  // wiki 回写文件与 KB 正文一致（#126 起写回 = 原文，不生成 frontmatter）
  const file = path.join(wikiDir, group, `${name}.md`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `正文-${name}`, 'utf-8');
}

function seedSink(eventId: string): void {
  writeSinkDocUnlocked(scope, eventId, {
    version: 1, eventId, scope, runId: 'sink_tool_test', bootId: CURRENT_BOOT_ID,
    mode: 'manual', status: 'ready', closedAt: Date.now(), startedAt: Date.now(),
    decision: 'sink', reason: 'r', summary: 's', targetScope: scope, wikiRoot: wikiDir,
    wiki: null, view: null, scopeLink: null, changes: [], pendingDelete: null, actor: 'user',
  });
}

function ctx(over: Partial<SinkToolContext> & { eventId: string }): SinkToolContext {
  return {
    scope,
    runId: 'run_tool_test',
    writeScope: scope,
    confirmDelete: true,
    allowedScopes: [scope],
    readByRun: new Set<string>(),
    ...over,
  };
}

before(async () => {
  registerTestScope(scope);
  initScope(scope);
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ki-sink-tools-'));
  wikiDir = path.join(tmpDir, 'wiki', scope);
  fs.mkdirSync(wikiDir, { recursive: true });
  assert.equal(setScopeWikiSyncInConfigFile(scope, { enabled: true, sourceDir: wikiDir }).ok, true);
  resetConfigCache();
});

after(() => {
  const kb = getKbDir(scope);
  if (fs.existsSync(kb)) fs.rmSync(kb, { recursive: true, force: true });
  fs.rmSync(tmpDir, { recursive: true, force: true });
  cleanupTestConfig();
});

describe('ki_sink_delete · 参数与闸门', () => {
  it('缺 reason → SINK_OUTPUT_INVALID（不能静默删）', async () => {
    const type = listTypes(scope)[0]!;
    const ev = await createEvent(scope, { title: '缺理由', typeId: type.id });
    const tool = buildSinkDeleteToolEntry(ctx({ eventId: ev.id }));
    await assert.rejects(
      () => tool.run({ scope, group: 'g', name: 'n' }),
      (err: any) => err?.code === 'SINK_OUTPUT_INVALID',
    );
  });

  it('候选不在本次可用范围 → SINK_PERMISSION_DENIED', async () => {
    const type = listTypes(scope)[0]!;
    const ev = await createEvent(scope, { title: '跨库', typeId: type.id });
    const tool = buildSinkDeleteToolEntry(ctx({ eventId: ev.id, allowedScopes: [scope] }));
    await assert.rejects(
      () => tool.run({ scope: 'another-lib', group: 'g', name: 'n', reason: 'r' }),
      (err: any) => err?.code === 'SINK_PERMISSION_DENIED',
    );
  });

  it('数据源文档 → SINK_DATA_SOURCE_READONLY', async () => {
    const type = listTypes(scope)[0]!;
    const ev = await createEvent(scope, { title: '数据源', typeId: type.id });
    seedDoc('guard', '托管', { isImported: true });
    const tool = buildSinkDeleteToolEntry(ctx({ eventId: ev.id }));
    await assert.rejects(
      () => tool.run({ scope, group: 'guard', name: '托管', reason: '过时' }),
      (err: any) => err?.code === 'SINK_DATA_SOURCE_READONLY',
    );
  });

  it('写入工具的数据源闸门：isImported 的单文档写入被拒（模型不传 scope 也不炸）', async () => {
    seedDoc('guard2', '托管2', { isImported: true });
    seedDoc('guard3', '普通文档');
    const makeGuard = () => guardWritableEntries([{
      name: 'ki_sync_relation',
      def: { type: 'function', function: { name: 'ki_sync_relation', description: '', parameters: {} } },
      describe: () => ({ label: '写', summary: '' }),
      run: async () => ({ ok: true }),
    }], scope);

    // ★ 写工具 schema 里没有 scope（由程序注入）——闸门必须回退到事件库查缓存，
    //   否则空 scope 会让 loadGroupCache 抛错，表现为「所有写入都失败」。
    await assert.rejects(
      () => makeGuard()[0]!.run({ group: 'guard2', relation: '托管2' }),
      (err: any) => err?.code === 'SINK_DATA_SOURCE_READONLY',
    );
    // 普通文档放行（不误杀）
    const ok = await makeGuard()[0]!.run({ group: 'guard3', relation: '普通文档' });
    assert.equal((ok as Record<string, unknown>).ok, true);
  });

  it('数据源闸门不可绕过：伪造 args.scope、带首尾斜杠 group、根目录文档一律拦截', async () => {
    const { ROOT_GROUP_KEY } = await import('../../src/lib/import-path.js');
    seedDoc('guardSlash', '斜杠托管', { isImported: true });
    seedDoc('guardSlash', '普通同组', { isImported: false });
    seedDoc(ROOT_GROUP_KEY, '根目录托管', { isImported: true });
    const guard = guardWritableEntries([{
      name: 'ki_sync_relation',
      def: { type: 'function', function: { name: 'ki_sync_relation', description: '', parameters: {} } },
      describe: () => ({ label: '写', summary: '' }),
      run: async () => ({ ok: true, ran: true }),
    }], scope)[0]!;

    // 路径 A：模型多传未声明的 scope（真实写入仍落 writeScope，但旧实现按 args.scope 查缓存落空放行）
    await assert.rejects(
      () => guard.run({ group: 'guardSlash', relation: '斜杠托管', scope: 'nonexistent-other-scope' }),
      (err: any) => err?.code === 'SINK_DATA_SOURCE_READONLY',
    );
    // 路径 B：首尾带斜杠 group（旧实现查 '/guardSlash/' 落空，真实落盘剥斜杠后覆盖 isImported）
    await assert.rejects(
      () => guard.run({ group: '/guardSlash/', relation: '斜杠托管' }),
      (err: any) => err?.code === 'SINK_DATA_SOURCE_READONLY',
    );
    // 路径 C：根目录文档（group 传 '' 或 '/' 时旧实现 `if (group)` 直接跳过检查）
    for (const g of ['', '/']) {
      await assert.rejects(
        () => guard.run({ group: g, relation: '根目录托管' }),
        (err: any) => err?.code === 'SINK_DATA_SOURCE_READONLY',
      );
    }
    // 非数据源文档即使多传假 scope / 带斜杠 group 也照常放行（由写工具自身校验落点）
    const ok = await guard.run({ group: '/guardSlash/', relation: '普通同组', scope: 'nonexistent' });
    assert.equal((ok as Record<string, unknown>).ran, true);
  });

  it('数据源文档名带首尾空格时按原始字符串精确匹配（不 trim，与底层写盘键一致）', async () => {
    seedDoc('guardTrim', '带空格托管 ', { isImported: true });
    seedDoc('guardTrim', '带空格托管', { isImported: false });
    const guard = guardWritableEntries([{
      name: 'ki_sync_relation',
      def: { type: 'function', function: { name: 'ki_sync_relation', description: '', parameters: {} } },
      describe: () => ({ label: '写', summary: '' }),
      run: async () => ({ ok: true, ran: true }),
    }], scope)[0]!;

    await assert.rejects(
      () => guard.run({ group: 'guardTrim', relation: '带空格托管 ' }),
      (err: any) => err?.code === 'SINK_DATA_SOURCE_READONLY',
      '底层按未 trim 的 relation 精确写入，闸门也不能 trim 后查',
    );
    // 少尾空格的是另一篇非数据源文档，不误杀
    const ok = await guard.run({ group: 'guardTrim', relation: '带空格托管' });
    assert.equal((ok as Record<string, unknown>).ran, true);
  });
});

describe('ki_sink_delete · 三态', () => {
  it('确认开启（默认）→ queued，只入待确认且写进 .sink.json', async () => {
    const type = listTypes(scope)[0]!;
    const ev = await createEvent(scope, { title: '默认确认', typeId: type.id });
    seedDoc('q', '待确认文档');
    seedSink(ev.id);
    const tool = buildSinkDeleteToolEntry(ctx({ eventId: ev.id }));
    const out = await tool.run({
      scope, group: 'q', name: '待确认文档', reason: '与当前实现冲突',
    }) as Record<string, unknown>;

    assert.equal(out.mode, 'queued');
    assert.equal(out.pendingCount, 1);
    const doc = readSinkDoc(scope, ev.id);
    assert.equal(doc?.pendingDelete?.items.length, 1);
    assert.equal(doc?.pendingDelete?.confirmRequired, true, '确认开关开启时必须人工确认');
    // 文档仍在
    assert.equal(loadGroupCache(scope, 'q')?.hot_relations.some((r) => r.text === '待确认文档'), true);
  });

  it('确认关闭 + 读过 + 非手写 + 未超限 → deleted（进回收站）', async () => {
    const type = listTypes(scope)[0]!;
    const ev = await createEvent(scope, { title: '直接删', typeId: type.id });
    seedDoc('d', '直接删文档');
    seedSink(ev.id);
    const tool = buildSinkDeleteToolEntry(ctx({
      eventId: ev.id,
      confirmDelete: false,
      readByRun: new Set([`${scope}\u0000d\u0000直接删文档`]),
    }));
    const out = await tool.run({
      scope, group: 'd', name: '直接删文档', reason: '被新结论取代（证据：README）',
    }) as Record<string, unknown>;

    assert.equal(out.mode, 'deleted');
    assert.equal(out.deleted, 1);
    assert.equal(loadGroupCache(scope, 'd')?.hot_relations.some((r) => r.text === '直接删文档'), false);
  });

  it('跨事件引用 → unlinked，文档本体保留', async () => {
    const type = listTypes(scope)[0]!;
    const ev = await createEvent(scope, { title: '解绑方', typeId: type.id });
    const other = await createEvent(scope, { title: '引用方2', typeId: type.id });
    seedDoc('u', '共享2');
    await addRefs(scope, other.id, { docs: [{ group: 'u', name: '共享2' }], addedBy: 'manual' });
    seedSink(ev.id);

    const tool = buildSinkDeleteToolEntry(ctx({
      eventId: ev.id,
      confirmDelete: false,
      readByRun: new Set([`${scope}\u0000u\u0000共享2`]),
    }));
    const out = await tool.run({ scope, group: 'u', name: '共享2', reason: '过时' }) as Record<string, unknown>;

    assert.equal(out.mode, 'unlinked');
    // 文档仍在（只解绑本事件引用；本事件本来就没引用它 → 解绑成员路径会失败，因此这里断言不删）
    assert.equal(loadGroupCache(scope, 'u')?.hot_relations.some((r) => r.text === '共享2'), true);
  });
});
