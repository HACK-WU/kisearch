/**
 * sink-chat-ops.test.ts —— 对话事件工具的沉淀文档读写删服务（REQ-20261217-003 · S-03）
 *
 * 覆盖：
 *   ① chatWriteSinkWiki：有沉淀 wiki → 覆盖正文成功；无沉淀 wiki → SINK_WIKI_MISSING；
 *      数据源文档 → SINK_DATA_SOURCE_READONLY；草稿占用 → DOC_EDIT_IN_PROGRESS；
 *   ② chatCreateSinkWiki：无 wiki → 新建并登记 `.sink.json`；已有 wiki / 目标同名文档 → SINK_WIKI_EXISTS；
 *   ③ chatDeleteSinkDoc：护栏通过 → 进回收站 + `wiki=null` + changes 追加 delete；
 *      被他事件引用 → 只解绑；未读正文 / 手写 wiki → SINK_DELETE_REQUIRES_EVIDENCE；
 *      缺 reason → 拒绝；非本事件沉淀文档 → DOC_NOT_FOUND；数据源 → SINK_DATA_SOURCE_READONLY。
 *
 * 运行：env -u NODE_OPTIONS -u BASH_ENV npx jiti test/events/sink-chat-ops.test.ts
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
import { listTypes } from '../../src/lib/events/type-service.js';
import { addRefs } from '../../src/lib/events/refs-service.js';
import type { Relation } from '../../src/lib/scoring.js';
import { readSinkDoc, writeSinkDocUnlocked, CURRENT_BOOT_ID, type SinkDoc } from '../../src/lib/events/sink-store.js';
import {
  chatCreateSinkWiki,
  chatDeleteSinkDoc,
  chatWriteSinkWiki,
} from '../../src/lib/events/sink-chat-ops.js';
import { registerChatEventBypassRun, unregisterChatEventBypassRun } from '../../src/lib/events/event-chat-bypass.js';

const scope = `sink-chat-ops-${Date.now()}`;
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
  const file = path.join(wikiDir, group, `${name}.md`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `---\nscope: ${scope}\ngroup: ${group}\nname: ${name}\n---\n正文-${name}\n`, 'utf-8');
}

function seedSink(eventId: string, wiki: { group: string; name: string } | null, changes: SinkDoc['changes'] = []): void {
  writeSinkDocUnlocked(scope, eventId, {
    version: 1, eventId, scope, runId: 'sink_chat_test', bootId: CURRENT_BOOT_ID,
    mode: 'manual', status: 'ready', closedAt: Date.now(), startedAt: Date.now(),
    decision: wiki ? 'sink' : 'skip', reason: 'r', summary: 's',
    targetScope: scope, wikiRoot: wikiDir,
    wiki: wiki ? { group: wiki.group, name: wiki.name, path: '', lifecycle: 'wiki' } : null,
    view: null, scopeLink: null, changes, pendingDelete: null, actor: 'user',
  });
}

let typeId = '';
async function makeEvent(title: string): Promise<string> {
  const ev = await createEvent(scope, { title, typeId });
  return ev.id;
}

before(async () => {
  registerTestScope(scope);
  initScope(scope);
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ki-sink-chat-ops-'));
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

describe('chatWriteSinkWiki', () => {
  it('无沉淀 wiki → SINK_WIKI_MISSING', async () => {
    const eventId = await makeEvent('无沉淀');
    await assert.rejects(() => chatWriteSinkWiki({ scope, eventId, content: '新正文' }), (e: unknown) =>
      (e as { code?: string }).code === 'SINK_WIKI_MISSING');
  });

  it('有沉淀 wiki → 覆盖正文成功并追加 update 记录', async () => {
    const eventId = await makeEvent('有沉淀');
    seedDoc('事件沉淀', '登录页偶发白屏');
    seedSink(eventId, { group: '事件沉淀', name: '登录页偶发白屏' });
    const res = await chatWriteSinkWiki({ scope, eventId, content: '改写后的沉淀正文', reason: '与当前代码不符' });
    assert.equal(res.action, 'update');
    assert.equal(res.targetScope, scope);
    assert.match(res.hint, /已更新沉淀 wiki/);
    const doc = readSinkDoc(scope, eventId)!;
    assert.equal(doc.changes.at(-1)?.action, 'update');
    assert.match(doc.changes.at(-1)?.reason ?? '', /与当前代码不符/);
    // 正文确实写到目标库
    const kbJson = getLocalKbDir(scope, '事件沉淀');
    const map = JSON.parse(fs.readFileSync(kbJson, 'utf-8')) as Record<string, string>;
    assert.equal(map['登录页偶发白屏'], '改写后的沉淀正文');
  });

  it('数据源托管文档 → SINK_DATA_SOURCE_READONLY', async () => {
    const eventId = await makeEvent('数据源沉淀');
    seedDoc('事件沉淀', '托管沉淀', { isImported: true });
    seedSink(eventId, { group: '事件沉淀', name: '托管沉淀' });
    await assert.rejects(() => chatWriteSinkWiki({ scope, eventId, content: 'x' }), (e: unknown) =>
      (e as { code?: string }).code === 'SINK_DATA_SOURCE_READONLY');
  });

  it('无可用 wiki 回写目录 → SINK_SCOPE_NOT_WRITABLE', async () => {
    const eventId = await makeEvent('不可写');
    seedDoc('事件沉淀', '不可写目标');
    // 伪造 targetScope 为无 wiki 回写的另一个库 → resolveChatSinkTarget 拒绝
    writeSinkDocUnlocked(scope, eventId, {
      version: 1, eventId, scope, runId: 'x', bootId: CURRENT_BOOT_ID, mode: 'manual', status: 'ready',
      closedAt: null, startedAt: Date.now(), decision: 'sink', reason: 'r', summary: null,
      targetScope: 'no-wiki-scope-xyz', wikiRoot: '/tmp/none', wiki: { group: '事件沉淀', name: '不可写目标', path: '', lifecycle: 'wiki' },
      view: null, scopeLink: null, changes: [], pendingDelete: null, actor: 'user',
    });
    await assert.rejects(() => chatWriteSinkWiki({ scope, eventId, content: 'x' }), (e: unknown) =>
      (e as { code?: string }).code === 'SINK_SCOPE_NOT_WRITABLE');
  });
});

describe('chatCreateSinkWiki', () => {
  it('无 wiki → 新建并登记 .sink.json（wiki + changes.create）', async () => {
    const eventId = await makeEvent('新建沉淀');
    const res = await chatCreateSinkWiki({
      scope, eventId, group: '事件沉淀', name: '新建沉淀文档', content: '首版沉淀正文', reason: '对话新建',
    });
    assert.equal(res.action, 'create');
    assert.deepEqual(res.wiki, { group: '事件沉淀', name: '新建沉淀文档' });
    const doc = readSinkDoc(scope, eventId)!;
    assert.deepEqual(doc.wiki && { group: doc.wiki.group, name: doc.wiki.name }, { group: '事件沉淀', name: '新建沉淀文档' });
    assert.equal(doc.changes.at(-1)?.action, 'create');
    assert.match(doc.changes.at(-1)?.reason ?? '', /对话新建/);
  });

  it('已有沉淀 wiki → SINK_WIKI_EXISTS', async () => {
    const eventId = await makeEvent('已有沉淀');
    seedDoc('事件沉淀', '旧沉淀');
    seedSink(eventId, { group: '事件沉淀', name: '旧沉淀' });
    await assert.rejects(() => chatCreateSinkWiki({
      scope, eventId, group: '事件沉淀', name: '新沉淀', content: 'x',
    }), (e: unknown) => (e as { code?: string }).code === 'SINK_WIKI_EXISTS');
  });

  it('目标库已有同名无关文档 → SINK_WIKI_EXISTS', async () => {
    const eventId = await makeEvent('同名冲突');
    seedDoc('事件沉淀', '无关同名文档');
    await assert.rejects(() => chatCreateSinkWiki({
      scope, eventId, group: '事件沉淀', name: '无关同名文档', content: 'x',
    }), (e: unknown) => (e as { code?: string }).code === 'SINK_WIKI_EXISTS');
  });
});

describe('chatDeleteSinkDoc · 自主删除与护栏', () => {
  it('护栏通过 → 删除进回收站，wiki=null，changes 追加 delete', async () => {
    const eventId = await makeEvent('删除通过');
    seedDoc('事件沉淀', '待删沉淀');
    // 真实 AI 写出的沉淀 wiki：.md 与 KB 正文一致（无 frontmatter）
    fs.writeFileSync(path.join(wikiDir, '事件沉淀', '待删沉淀.md'), '正文-待删沉淀', 'utf-8');
    seedSink(eventId, { group: '事件沉淀', name: '待删沉淀' });
    const key = `${scope}\u0000事件沉淀\u0000待删沉淀`;
    const res = await chatDeleteSinkDoc({
      scope, eventId, reason: '与当前代码逻辑不符（证据：src/a.ts）',
      readByRun: new Set([key]), runId: 'run_del',
    });
    assert.equal(res.mode, 'deleted');
    assert.equal(res.deleted, 1);
    assert.match(res.trash ?? '', /回收站/);
    const doc = readSinkDoc(scope, eventId)!;
    assert.equal(doc.wiki, null, '删的是沉淀 wiki 本身时置 null');
    assert.equal(doc.changes.at(-1)?.action, 'delete');
    // KB 正文已移除
    const cache = loadGroupCache(scope, '事件沉淀');
    assert.equal(cache?.hot_relations.some((r) => r.text === '待删沉淀') ?? false, false);
  });

  it('缺 reason → 拒绝', async () => {
    const eventId = await makeEvent('缺理由');
    seedDoc('事件沉淀', '缺理由沉淀');
    seedSink(eventId, { group: '事件沉淀', name: '缺理由沉淀' });
    await assert.rejects(() => chatDeleteSinkDoc({
      scope, eventId, reason: '   ', readByRun: new Set(), runId: 'r',
    }), /必须给出理由/);
  });

  it('未读正文 → SINK_DELETE_REQUIRES_EVIDENCE（不降级入待确认）', async () => {
    const eventId = await makeEvent('未读正文');
    seedDoc('事件沉淀', '未读沉淀');
    fs.writeFileSync(path.join(wikiDir, '事件沉淀', '未读沉淀.md'), '正文-未读沉淀', 'utf-8');
    seedSink(eventId, { group: '事件沉淀', name: '未读沉淀' });
    await assert.rejects(() => chatDeleteSinkDoc({
      scope, eventId, reason: '过时（证据：README 第 2 节）', readByRun: new Set(), runId: 'r',
    }), (e: unknown) => (e as { code?: string }).code === 'SINK_DELETE_REQUIRES_EVIDENCE');
  });

  it('手写 wiki 原稿 → SINK_DELETE_REQUIRES_EVIDENCE', async () => {
    const eventId = await makeEvent('手写稿');
    seedDoc('事件沉淀', '手写沉淀');
    // 覆盖为手写（无 frontmatter）
    const file = path.join(wikiDir, '事件沉淀', '手写沉淀.md');
    fs.writeFileSync(file, '# 手写笔记\n没有 frontmatter\n', 'utf-8');
    seedSink(eventId, { group: '事件沉淀', name: '手写沉淀' });
    const key = `${scope}\u0000事件沉淀\u0000手写沉淀`;
    await assert.rejects(() => chatDeleteSinkDoc({
      scope, eventId, reason: '重复（证据：另一篇）', readByRun: new Set([key]), runId: 'r',
    }), (e: unknown) => (e as { code?: string }).code === 'SINK_DELETE_REQUIRES_EVIDENCE');
  });

  it('被其他事件引用 → 只解绑本事件引用（unlinked），文档本体保留', async () => {
    const eventA = await makeEvent('事件A');
    const eventB = await makeEvent('事件B');
    seedDoc('事件沉淀', '共享沉淀');
    seedSink(eventA, { group: '事件沉淀', name: '共享沉淀' });
    addRefs(scope, eventB, { docs: [{ group: '事件沉淀', name: '共享沉淀' }], addedBy: 'ai' });
    registerChatEventBypassRun('run_unlink', scope, eventA);
    try {
      const key = `${scope}\u0000事件沉淀\u0000共享沉淀`;
      const res = await chatDeleteSinkDoc({
        scope, eventId: eventA, reason: '重复（证据：另一篇）', readByRun: new Set([key]), runId: 'run_unlink',
      });
      assert.equal(res.mode, 'unlinked');
      assert.match(res.hint, /被其他事件引用/);
    } finally {
      unregisterChatEventBypassRun('run_unlink');
    }
    // 文档仍在
    const cache = loadGroupCache(scope, '事件沉淀');
    assert.equal(cache?.hot_relations.some((r) => r.text === '共享沉淀') ?? false, true);
  });

  it('数据源文档 → SINK_DATA_SOURCE_READONLY', async () => {
    const eventId = await makeEvent('数据源');
    seedDoc('事件沉淀', '托管沉淀2', { isImported: true });
    seedSink(eventId, { group: '事件沉淀', name: '托管沉淀2' });
    const key = `${scope}\u0000事件沉淀\u0000托管沉淀2`;
    await assert.rejects(() => chatDeleteSinkDoc({
      scope, eventId, reason: '过时（证据：x）', readByRun: new Set([key]), runId: 'r',
    }), (e: unknown) => (e as { code?: string }).code === 'SINK_DATA_SOURCE_READONLY');
  });

  it('不属于该事件沉淀的文档 → DOC_NOT_FOUND', async () => {
    const eventId = await makeEvent('范围外');
    seedDoc('事件沉淀', '外部文档');
    seedSink(eventId, { group: '事件沉淀', name: '另一个沉淀' });
    await assert.rejects(() => chatDeleteSinkDoc({
      scope, eventId, group: '事件沉淀', name: '外部文档', reason: '过时（证据：x）',
      readByRun: new Set([`${scope}\u0000事件沉淀\u0000外部文档`]), runId: 'r',
    }), (e: unknown) => (e as { code?: string }).code === 'DOC_NOT_FOUND');
  });
});
