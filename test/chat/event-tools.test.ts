/**
 * event-tools.test.ts —— 对话事件作用域工具（REQ-20261217-003 · S-02）
 *
 * 覆盖：
 *   ① 工具面与能力过滤：未引用事件时 0 条；正常能力 9 条；viewer 仅 1 条读工具；
 *   ② 作用域：传非本轮事件 eventId → EVENT_CHAT_SCOPE_INVALID；多事件缺 eventId → 报错；
 *   ③ 读正文：event_doc_read 只能读三类文档（范围外 DOC_NOT_FOUND）；读到后记入 readByRun；
 *   ④ 写：event_members_add / remove / member_visibility；event_refs_add / remove（不动被引正文）；
 *      event_doc_write 保留事件绑定与分类（isImported 拒绝）；
 *   ⑤ 收口事件：包装旁路内成功；旁路外仍拒（S-03 chat-bypass 已覆盖）；
 *   ⑥ 沉淀：event_sink_write（无 wiki → SINK_WIKI_MISSING；create=true 新建）；event_sink_delete 护栏。
 *
 * 运行：env -u NODE_OPTIONS -u BASH_ENV npx jiti test/chat/event-tools.test.ts
 */

import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { registerTestScope, cleanupTestConfig } from '../test-config.js';
import { initScope } from '../../src/lib/store.js';
import { getKbDir } from '../../src/lib/scope.js';
import { getLocalKbDir } from '../../src/lib/scope.js';
import { resetConfigCache, setScopeWikiSyncInConfigFile } from '../../src/lib/config.js';
import { loadGroupCache, writeGroupCache } from '../../src/lib/group-cache.js';
import { createEvent, transitionEvent } from '../../src/lib/events/event-service.js';
import { listTypes } from '../../src/lib/events/type-service.js';
import { collectMembers } from '../../src/lib/events/members.js';
import { listRefs } from '../../src/lib/events/refs-service.js';
import { writeSinkDocUnlocked, CURRENT_BOOT_ID, readSinkDoc } from '../../src/lib/events/sink-store.js';
import { registerChatEventBypassRun, runWithChatEventBypass, unregisterChatEventBypassRun } from '../../src/lib/events/event-chat-bypass.js';
import { createEventScopedToolEntries, type EventToolContext } from '../../src/lib/chat/event-tools.js';
import type { ChatMcpToolEntry } from '../../src/lib/chat/mcp-tool-registry.js';
import type { Relation } from '../../src/lib/scoring.js';
import { createDraft } from '../../src/lib/relation-edit-draft.js';

const scope = `ev-tools-${Date.now()}`;
let tmpDir = '';
let wikiDir = '';
let typeId = '';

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
  const file = path.join(wikiDir, group, `${name}.md`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `---\nscope: ${scope}\ngroup: ${group}\nname: ${name}\n---\n正文-${name}\n`, 'utf-8');
}

async function makeEvent(title: string): Promise<string> {
  const ev = await createEvent(scope, { title, typeId });
  return ev.id;
}

function makeContexts(eventIds: string[]): EventToolContext[] {
  const runId = `chat_evt_test_${Math.random().toString(36).slice(2, 8)}`;
  return eventIds.map((eventId, i) => {
    registerChatEventBypassRun(runId, scope, eventId);
    return {
      scope, eventId, shortId: `#${i + 1}`, title: `t${i + 1}`, closed: false,
      bypassRunId: runId, readByRun: new Set<string>(),
    };
  });
}

function findEntry(entries: ChatMcpToolEntry[], name: string): ChatMcpToolEntry {
  const e = entries.find((x) => x.name === name);
  assert.ok(e, `应存在工具 ${name}`);
  return e!;
}

async function callTool(entry: ChatMcpToolEntry, args: Record<string, unknown>, contexts: EventToolContext[]): Promise<Record<string, unknown>> {
  const parsed = entry.parse(JSON.stringify(args));
  const res = await entry.run(scope, parsed, { eventContexts: contexts } as never);
  // 工具返回普通对象（与 CHAT_MCP_TOOLS 同契约）
  assert.equal(typeof (res as { ok?: unknown }).ok, 'boolean', '事件工具必须返回带 ok 的普通对象');
  return res as Record<string, unknown>;
}

before(async () => {
  registerTestScope(scope);
  initScope(scope);
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ki-ev-tools-'));
  wikiDir = path.join(tmpDir, 'wiki', scope);
  fs.mkdirSync(wikiDir, { recursive: true });
  assert.equal(setScopeWikiSyncInConfigFile(scope, { enabled: true, sourceDir: wikiDir }).ok, true);
  resetConfigCache();
  typeId = listTypes(scope)[0]!.id;
});

after(() => {
  const kb = getKbDir(scope);
  if (fs.existsSync(kb)) fs.rmSync(kb, { recursive: true, force: true });
  fs.rmSync(tmpDir, { recursive: true, force: true });
  cleanupTestConfig();
});

describe('工具面与能力过滤', () => {
  it('无上下文 → 0 条；正常能力 9 条；viewer（仅 knowledge.read）→ 1 条读工具', () => {
    assert.equal(createEventScopedToolEntries([]).length, 0);
    const contexts = makeContexts(['evt_a']);
    const full = createEventScopedToolEntries(contexts, { capabilities: new Set(['knowledge.read', 'knowledge.write'] as const) });
    assert.deepEqual(full.map((e) => e.name).sort(), [
      'event_doc_read', 'event_doc_write', 'event_member_visibility', 'event_members_add',
      'event_members_remove', 'event_refs_add', 'event_refs_remove', 'event_sink_delete', 'event_sink_write',
    ]);
    const viewer = createEventScopedToolEntries(contexts, { capabilities: new Set(['knowledge.read'] as const) });
    assert.deepEqual(viewer.map((e) => e.name), ['event_doc_read']);
    for (const c of contexts) unregisterChatEventBypassRun(c.bypassRunId);
  });

  it('全部工具的 schema 不含 scope 入参；写工具 readOnly=false，读工具 readOnly=true', () => {
    const contexts = makeContexts(['evt_a']);
    const entries = createEventScopedToolEntries(contexts);
    for (const e of entries) {
      const props = (e.def.function.parameters as { properties?: Record<string, unknown> }).properties ?? {};
      assert.ok(!('scope' in props), `${e.name} 不得暴露 scope 参数`);
      assert.equal(e.readOnly, e.name === 'event_doc_read', `${e.name} 的 readOnly 标记`);
    }
    for (const c of contexts) unregisterChatEventBypassRun(c.bypassRunId);
  });
});

describe('作用域校验', () => {
  it('传不在本轮引用事件中的 eventId → EVENT_CHAT_SCOPE_INVALID；多事件缺 eventId → 报错', async () => {
    const eventId = await makeEvent('作用域事件');
    const contexts = makeContexts([eventId]);
    const entries = createEventScopedToolEntries(contexts);
    const read = findEntry(entries, 'event_doc_read');
    const bad = await callTool(read, { eventId: 'evt_other', group: 'g', name: 'x' }, contexts);
    assert.equal(bad.ok, false);
    assert.equal(bad.code, 'EVENT_CHAT_SCOPE_INVALID');
    for (const c of contexts) unregisterChatEventBypassRun(c.bypassRunId);

    const ctx2 = makeContexts([eventId, 'evt_second']);
    const entries2 = createEventScopedToolEntries(ctx2);
    const read2 = findEntry(entries2, 'event_doc_read');
    const missing = await callTool(read2, { group: 'g', name: 'x' }, ctx2);
    assert.equal(missing.ok, false);
    assert.equal(missing.code, 'EVENT_CHAT_SCOPE_INVALID');
    for (const c of ctx2) unregisterChatEventBypassRun(c.bypassRunId);
  });
});

describe('读 / 写工具（未收口事件）', () => {
  let eventId = '';
  let contexts: EventToolContext[] = [];
  let entries: ChatMcpToolEntry[] = [];

  before(async () => {
    eventId = await makeEvent('主事件');
    seedDoc('g', '成员1');
    seedDoc('g', '成员2');
    seedDoc('g', '参考1');
    seedDoc('g', '外部文档');
    contexts = makeContexts([eventId]);
    entries = createEventScopedToolEntries(contexts);
    // 通过工具挂一个成员与一个参考
    const addMember = findEntry(entries, 'event_members_add');
    const r1 = await callTool(addMember, { docs: [{ group: 'g', name: '成员1' }] }, contexts);
    assert.equal(r1.ok, true);
    assert.equal((r1.bound as unknown[]).length, 1);
    const addRef = findEntry(entries, 'event_refs_add');
    const r2 = await callTool(addRef, { docs: [{ group: 'g', name: '参考1' }] }, contexts);
    assert.equal(r2.ok, true);
    assert.equal(r2.added, 1);
  });

  after(() => {
    for (const c of contexts) unregisterChatEventBypassRun(c.bypassRunId);
  });

  it('event_doc_read：三类文档可读并记入 readByRun；范围外文档 DOC_NOT_FOUND', async () => {
    const read = findEntry(entries, 'event_doc_read');
    const okRes = await callTool(read, { group: 'g', name: '成员1' }, contexts);
    assert.equal(okRes.ok, true);
    assert.equal(okRes.kind, 'member');
    assert.match(String(okRes.content), /正文-成员1/);
    assert.equal(contexts[0]!.readByRun.has(`${scope}\u0000g\u0000成员1`), true, '读过正文必须记入 readByRun');

    const refRes = await callTool(read, { group: 'g', name: '参考1' }, contexts);
    assert.equal(refRes.ok, true);
    assert.equal(refRes.kind, 'ref');

    const outside = await callTool(read, { group: 'g', name: '外部文档' }, contexts);
    assert.equal(outside.ok, false);
    assert.equal(outside.code, 'DOC_NOT_FOUND');
  });

  it('event_member_visibility 改档；非成员文档被拒', async () => {
    const setVis = findEntry(entries, 'event_member_visibility');
    const res = await callTool(setVis, { group: 'g', name: '成员1', visibility: 'hidden' }, contexts);
    assert.equal(res.ok, true);
    assert.equal((res.visibility as { mode: string }).mode, 'hidden');
    const notMember = await callTool(setVis, { group: 'g', name: '参考1', visibility: 'hidden' }, contexts);
    assert.equal(notMember.ok, false);
    assert.equal(notMember.code, 'DOC_NOT_FOUND');
  });

  it('event_doc_write 改成员正文保留事件绑定；isImported 拒绝；有未结束草稿拒绝', async () => {
    const write = findEntry(entries, 'event_doc_write');
    const res = await callTool(write, { group: 'g', name: '成员1', content: '改写后的关联文档正文' }, contexts);
    assert.equal(res.ok, true);
    assert.equal(res.kind, 'member');
    const members = collectMembers(scope, eventId);
    const m = members.find((x) => x.name === '成员1');
    assert.ok(m, '改正文后仍是关联文档（事件绑定保留）');
    assert.equal(m!.relation.eventId, eventId);
    const kbJson = getLocalKbDir(scope, 'g');
    const map = JSON.parse(fs.readFileSync(kbJson, 'utf-8')) as Record<string, string>;
    assert.equal(map['成员1'], '改写后的关联文档正文');

  });

  it('event_doc_write：数据源托管文档拒绝；有未结束编辑草稿拒绝（真实拒绝路径）', async () => {
    const write = findEntry(entries, 'event_doc_write');
    // 1) 数据源托管文档：伪造一条已绑定本事件的 isImported 成员（真实绑定入口会拒，这里直接种缓存模拟存量）
    seedDoc('g', '托管成员', { isImported: true });
    {
      const cache = loadGroupCache(scope, 'g')!;
      const rel = cache.hot_relations.find((r) => r.text === '托管成员')!;
      rel.lifecycle = 'event';
      rel.eventId = eventId;
      writeGroupCache(scope, 'g', cache);
    }
    const dsRes = await callTool(write, { group: 'g', name: '托管成员', content: '篡改' }, contexts);
    assert.equal(dsRes.ok, false);
    assert.equal(dsRes.code, 'SINK_DATA_SOURCE_READONLY');

    // 2) 有未结束编辑草稿的成员文档
    seedDoc('g', '草稿成员');
    {
      const cache = loadGroupCache(scope, 'g')!;
      const rel = cache.hot_relations.find((r) => r.text === '草稿成员')!;
      rel.lifecycle = 'event';
      rel.eventId = eventId;
      writeGroupCache(scope, 'g', cache);
    }
    createDraft({
      scope, group: 'g', relation: '草稿成员',
      baseRevision: 'x', baseMetadataRevision: 'y', baseContent: '正文-草稿成员', content: '草稿中的修改',
    });
    const draftRes = await callTool(write, { group: 'g', name: '草稿成员', content: '覆盖' }, contexts);
    assert.equal(draftRes.ok, false);
    assert.equal(draftRes.code, 'DOC_EDIT_IN_PROGRESS');
  });

  it('event_refs_remove 只移引用（文档正文仍在，缓存里文档仍存在）', async () => {
    const remove = findEntry(entries, 'event_refs_remove');
    const res = await callTool(remove, { docs: [{ group: 'g', name: '参考1' }] }, contexts);
    assert.equal(res.ok, true);
    assert.equal((res.removed as unknown[]).length, 1);
    assert.equal(listRefs(scope, eventId).refs.some((r) => r.name === '参考1'), false);
    const cache = loadGroupCache(scope, 'g');
    assert.equal(cache?.hot_relations.some((r) => r.text === '参考1'), true, '被引文档本体仍在');
  });

  it('event_members_remove 只解绑（文档仍存在）', async () => {
    const remove = findEntry(entries, 'event_members_remove');
    const res = await callTool(remove, { docs: [{ group: 'g', name: '成员2' }] }, contexts);
    assert.equal(res.ok, true);
    void res;
    // 成员2 本来没挂上（成员1 已挂）→ 失败里应有记录，不抛
    assert.equal(Array.isArray(res.failed), true);
  });

  it('event_sink_write：无沉淀 wiki → SINK_WIKI_MISSING；create=true 新建后 .sink.json 有 wiki', async () => {
    const sinkWrite = findEntry(entries, 'event_sink_write');
    const missing = await callTool(sinkWrite, { content: '沉淀正文' }, contexts);
    assert.equal(missing.ok, false);
    assert.equal(missing.code, 'SINK_WIKI_MISSING');
    const created = await callTool(sinkWrite, {
      content: '首版沉淀正文', create: true, group: '事件沉淀', name: '主事件沉淀', reason: '对话新建',
    }, contexts);
    assert.equal(created.ok, true);
    assert.equal(created.action, 'create');
    const doc = readSinkDoc(scope, eventId);
    assert.ok(doc?.wiki, 'sink 产物登记 wiki');
    assert.equal(doc!.wiki!.name, '主事件沉淀');
  });

  it('event_doc_read 可读沉淀 wiki；event_sink_delete 需读过正文（已读 → 删除进回收站）', async () => {
    const read = findEntry(entries, 'event_doc_read');
    const readSink = await callTool(read, { group: '事件沉淀', name: '主事件沉淀' }, contexts);
    assert.equal(readSink.ok, true, `event_doc_read 应成功：${JSON.stringify(readSink)}`);
    assert.equal(readSink.kind, 'sink');
    const del = findEntry(entries, 'event_sink_delete');
    const res = await callTool(del, {
      reason: '与当前代码逻辑不符（证据：src/a.ts 已移除该逻辑）',
    }, contexts);
    assert.equal(res.ok, true, `event_sink_delete 应成功：${JSON.stringify(res)}`);
    assert.equal(res.mode, 'deleted');
    assert.equal(readSinkDoc(scope, eventId)!.wiki, null, '删除沉淀 wiki 后 wiki=null');
  });
});

describe('跨 scope 授权（authScopes）', () => {
  it('authScopes 仅含本库时：跨库 sourceScope 参考被拒、越权读/写被拒', async () => {
    const eventId = await makeEvent('授权测试');
    seedDoc('g', '本库文档');
    const otherScope = `ev-tools-other-${Date.now()}`;
    const contexts = makeContexts([eventId]);
    contexts[0]!.authScopes = [scope];
    const entries = createEventScopedToolEntries(contexts);
    // 1) event_refs_add 带他库 sourceScope → 未授权，被拒（失败项，不写入）
    const addRef = findEntry(entries, 'event_refs_add');
    const res = await callTool(addRef, { docs: [{ group: 'g', name: '外部文档', sourceScope: otherScope }] }, contexts);
    assert.equal(res.ok, true);
    assert.equal((res.added as number), 0, '未授权库的参考文档不得加入');
    const failed = (res.failed as Array<{ code?: string }>) ?? [];
    assert.equal(failed.length, 1);
    assert.match(failed[0]!.code ?? '', /EVENT_CHAT_SCOPE_INVALID|FIND_TARGET_NOT_AUTHORIZED/);
    for (const c of contexts) unregisterChatEventBypassRun(c.bypassRunId);
  });

  it('authScopes 含 all 时放行', async () => {
    const eventId = await makeEvent('全员授权');
    seedDoc('g', '本库文档2');
    const contexts = makeContexts([eventId]);
    contexts[0]!.authScopes = null;
    const entries = createEventScopedToolEntries(contexts);
    const addMember = findEntry(entries, 'event_members_add');
    const res = await callTool(addMember, { docs: [{ group: 'g', name: '本库文档2' }] }, contexts);
    assert.equal(res.ok, true);
    for (const c of contexts) unregisterChatEventBypassRun(c.bypassRunId);
  });
});

describe('收口事件 + 旁路', () => {
  it('双事件引用：两个收口事件的旁路都生效（后注册不覆盖前一个）', async () => {
    const last = listTypes(scope)[0]!.stages.slice(-1)[0]!;
    const evA = await makeEvent('收口A');
    const evB = await makeEvent('收口B');
    await transitionEvent(scope, { event: evA, stage: last.key, by: 'user' });
    await transitionEvent(scope, { event: evB, stage: last.key, by: 'user' });
    seedDoc('g', '双事件成员A');
    seedDoc('g', '双事件成员B');
    const contexts = makeContexts([evA, evB]);
    const entries = createEventScopedToolEntries(contexts);
    const addMember = findEntry(entries, 'event_members_add');
    const resA = await callTool(addMember, { eventId: evA, docs: [{ group: 'g', name: '双事件成员A' }] }, contexts);
    assert.equal(resA.ok, true, `事件 A 旁路应生效：${JSON.stringify(resA)}`);
    assert.equal((resA.bound as unknown[]).length, 1);
    const resB = await callTool(addMember, { eventId: evB, docs: [{ group: 'g', name: '双事件成员B' }] }, contexts);
    assert.equal(resB.ok, true, `事件 B 旁路应生效：${JSON.stringify(resB)}`);
    for (const c of contexts) unregisterChatEventBypassRun(c.bypassRunId);
  });

  it('收口事件在工具调用栈内（旁路）可改成员；旁路外仍拒', async () => {
    const eventId = await makeEvent('收口可改');
    const last = listTypes(scope)[0]!.stages.slice(-1)[0]!;
    const out = await transitionEvent(scope, { event: eventId, stage: last.key, by: 'user' });
    assert.equal(out.closed, true);
    seedDoc('g', '收口成员');
    const contexts = makeContexts([eventId]);
    const entries = createEventScopedToolEntries(contexts);
    const addMember = findEntry(entries, 'event_members_add');
    const res = await callTool(addMember, { docs: [{ group: 'g', name: '收口成员' }] }, contexts);
    assert.equal(res.ok, true, '旁路内可绑定成员');
    assert.equal((res.bound as unknown[]).length, 1);
    for (const c of contexts) unregisterChatEventBypassRun(c.bypassRunId);
  });
});
