/**
 * event-changes.test.ts —— 事件变更感知（REQ-20261230-004）
 *
 * 运行：env -u NODE_OPTIONS -u BASH_ENV npx jiti test/events/event-changes.test.ts
 *
 * 覆盖：diffText 行级 diff 与截断 / 变更记录覆盖写（只留最近一条，changeSeq 递增）/
 *       损坏 fail-loud（EVENT_CHANGE_INVALID）/ 写路径埋点（描述、阶段、成员、Issue、提交、正文）/
 *       ki_event_get view=changes 只返回最近一条差异、默认 view=current 行为不变 /
 *       删除事件清理变更记录 sidecar。
 */

import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { registerTestScope, cleanupTestConfig } from '../test-config.js';
import { initScope, readJson, writeJson } from '../../src/lib/store.js';
import { getKbDir, getLocalKbDir } from '../../src/lib/scope.js';
import { loadGroupCache, writeGroupCache } from '../../src/lib/group-cache.js';
import { createEvent, updateEvent, transitionEvent, deleteEvent } from '../../src/lib/events/event-service.js';
import { mustFindEvent } from '../../src/lib/events/store.js';
import { bindMembers, setMemberVisibility } from '../../src/lib/events/members.js';
import { appendCommitRecord } from '../../src/lib/events/commits-store.js';
import { reportIssue } from '../../src/lib/events/issues-store.js';
import {
  recordEventChange, readChangesDoc, removeChangesFile, getChangesPath, diffText,
} from '../../src/lib/events/change-store.js';
import { executeSyncRelation } from '../../src/sync-relation.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { registerEventGetTool } from '../../src/lib/mcp-tools/event-get.js';
import type { Relation } from '../../src/lib/scoring.js';

const scope = `event-changes-${Date.now()}`;
const GROUP = '专题记忆/事件变更测试';

function seedDoc(name: string): Relation {
  const rel: Relation = {
    id: `rel_${name.replace(/\W/g, '')}`,
    text: name,
    score: 0,
    useCount: 0,
    lastUsedTime: null,
    isImported: false,
  };
  const doc = loadGroupCache(scope, GROUP) ?? { version: 1, scope, hot_relations: [], keywords: [], updatedAt: null };
  doc.hot_relations = doc.hot_relations.filter((r) => r.text !== name);
  doc.hot_relations.push(rel);
  writeGroupCache(scope, GROUP, doc);
  const kbPath = getLocalKbDir(scope, GROUP);
  fs.mkdirSync(path.dirname(kbPath), { recursive: true });
  const kb = readJson<Record<string, string>>(kbPath) ?? {};
  kb[name] = `# ${name}\n正文`;
  writeJson(kbPath, kb);
  return rel;
}

const server = new McpServer({ name: 'ki-event-changes-test', version: '0.0.0' });
registerEventGetTool(server);

function eventGetHandler(): (args: unknown, extra: unknown) => Promise<{ content: Array<{ text: string }> }> {
  const tools = (server as unknown as {
    _registeredTools: Record<string, { handler: (args: unknown, extra: unknown) => Promise<{ content: Array<{ text: string }> }> }>;
  })._registeredTools;
  const tool = tools['ki_event_get'];
  if (!tool) throw new Error('ki_event_get 未注册');
  return tool.handler;
}

async function callGet(args: Record<string, unknown>): Promise<Record<string, any>> {
  const res = await eventGetHandler()(args, { signal: new AbortController().signal });
  return JSON.parse(res.content[0]!.text) as Record<string, any>;
}

before(() => {
  process.env.KI_DISABLE_AUTO_CONSUME = '1';
  registerTestScope(scope);
  initScope(scope);
});

after(async () => {
  try {
    const { waitForConsume } = await import('../../src/lib/visibility-queue.js');
    await Promise.race([
      waitForConsume(scope).catch(() => null),
      new Promise((resolve) => setTimeout(resolve, 3000)),
    ]);
  } catch { /* ignore */ }
  const { closeEngine } = await import('../../src/lib/vector-client.js');
  await closeEngine().catch(() => undefined);
  const kbDir = getKbDir(scope);
  if (fs.existsSync(kbDir)) fs.rmSync(kbDir, { recursive: true, force: true });
  cleanupTestConfig();
  await server.close();
});

describe('① diffText 行级 diff', () => {
  it('未变返回 null；改动给出 +/− 行；超长截断并标 truncated', () => {
    assert.equal(diffText('a\nb', 'a\nb'), null);
    const d = diffText('a\nb\nc', 'a\nB\nc');
    assert.ok(d);
    assert.ok(d!.diff.includes('-b'), d!.diff);
    assert.ok(d!.diff.includes('+B'), d!.diff);
    assert.equal(d!.truncated, false);

    const oldText = `${'x\n'.repeat(50)}old`;
    const newText = `${'x\n'.repeat(50)}new`;
    const t = diffText(oldText, newText, 10);
    assert.ok(t);
    assert.equal(t!.truncated, true);
    assert.ok(t!.diff.length < 80, `截断后不应超长：${t!.diff.length}`);
  });
});

describe('② 变更记录侧车：覆盖写 / 递增 / 损坏 fail-loud / 清理', () => {
  it('只留最近一条：第二次写入覆盖第一条，changeSeq 递增', () => {
    const evId = 'evt_change_sidecar_test';
    assert.equal(readChangesDoc(scope, evId), null);

    const r1 = recordEventChange(scope, evId, {
      kind: 'members',
      entries: [{ path: 'member:g/a', action: 'add' }],
    });
    assert.equal(r1.ok, true);
    const doc1 = readChangesDoc(scope, evId)!;
    assert.equal(doc1.changeSeq, 1);
    assert.equal(doc1.kind, 'members');
    assert.equal(doc1.entries.length, 1);

    recordEventChange(scope, evId, {
      kind: 'stage',
      entries: [{ path: 'stage', action: 'update', detail: '阶段：排查中 → 已定位' }],
    });
    const doc2 = readChangesDoc(scope, evId)!;
    assert.equal(doc2.changeSeq, 2);
    assert.equal(doc2.kind, 'stage');
    assert.equal(doc2.entries[0]!.detail, '阶段：排查中 → 已定位');

    removeChangesFile(scope, evId);
    assert.equal(readChangesDoc(scope, evId), null);
  });

  it('损坏的变更记录读取 fail-loud（EVENT_CHANGE_INVALID），不静默返回空', () => {
    const evId = 'evt_change_corrupt_test';
    const file = getChangesPath(scope, evId);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '{broken json', 'utf-8');

    assert.throws(
      () => readChangesDoc(scope, evId),
      (err: { code?: string }) => err?.code === 'EVENT_CHANGE_INVALID',
    );
    removeChangesFile(scope, evId);
  });
});

describe('③ 写路径埋点：描述 / 阶段 / 成员 / Issue / 提交 / 正文 diff', () => {
  it('描述编辑 → kind=description 带 diff；再改一次只留最近一条', async () => {
    const ev = await createEvent(scope, { title: '变更感知-描述', typeId: 'et_1' });
    assert.equal(readChangesDoc(scope, ev.id), null);

    await updateEvent(scope, ev.id, { description: '第一版描述', revision: ev.revision });
    let doc = readChangesDoc(scope, ev.id)!;
    assert.equal(doc.kind, 'description');
    assert.equal(doc.changeSeq, 1);
    const descEntry = doc.entries.find((e) => e.path === 'description');
    assert.ok(descEntry?.diff?.includes('+第一版描述'), JSON.stringify(doc));

    const cur = mustFindEvent(scope, ev.id);
    await updateEvent(scope, ev.id, { description: '第一版描述\n新增一行', revision: cur.revision });
    doc = readChangesDoc(scope, ev.id)!;
    assert.equal(doc.changeSeq, 2);
    assert.ok(doc.entries.some((e) => e.diff?.includes('+新增一行')));
  });

  it('阶段流转 → kind=stage（含 排查中 → 已定位）', async () => {
    const ev = await createEvent(scope, { title: '变更感知-阶段', typeId: 'et_1' });
    await transitionEvent(scope, { event: ev.id, stage: '已定位' });
    const doc = readChangesDoc(scope, ev.id)!;
    assert.equal(doc.kind, 'stage');
    assert.equal(doc.entries[0]!.path, 'stage');
    assert.match(String(doc.entries[0]!.detail), /排查中 → 已定位/);
  });

  it('成员绑定 → kind=members entries', async () => {
    const ev = await createEvent(scope, { title: '变更感知-成员', typeId: 'et_1' });
    seedDoc('变更感知文档');
    const res = await bindMembers(scope, ev.id, { docs: [{ group: GROUP, name: '变更感知文档' }], by: 'ai' });
    assert.equal(res.bound.length, 1);
    const doc = readChangesDoc(scope, ev.id)!;
    assert.equal(doc.kind, 'members');
    assert.equal(doc.entries[0]!.path, `member:${GROUP}/变更感知文档`);
    assert.equal(doc.entries[0]!.action, 'add');
  });

  it('Issue / 提交记录 → kind=record', async () => {
    const ev = await createEvent(scope, { title: '变更感知-记录', typeId: 'et_1' });
    await reportIssue(scope, ev.id, { description: '测试 Issue', severity: 'P1', blocking: false });
    let doc = readChangesDoc(scope, ev.id)!;
    assert.equal(doc.kind, 'record');
    assert.equal(doc.entries[0]!.action, 'add');
    assert.match(doc.entries[0]!.path, /^issue:/);

    await appendCommitRecord(scope, ev.id, {
      branch: 'feat/change-watch',
      origin: 'https://git.example.com/team/demo.git',
      hash: 'ABCDEF1234567890ABCDEF1234567890ABCDEF12',
      description: 'feat: 测试提交',
    });
    doc = readChangesDoc(scope, ev.id)!;
    assert.equal(doc.changeSeq, 2);
    assert.equal(doc.entries[0]!.action, 'add');
    assert.match(doc.entries[0]!.path, /^commit:/);
  });

  it('成员文档正文修改 → kind=doc-content 带行级 diff（不存旧正文）', async () => {
    const ev = await createEvent(scope, { title: '变更感知-正文', typeId: 'et_1' });
    const first = await executeSyncRelation({
      scope, group: GROUP, relation: '正文 diff 文档', moduleInfo: '第一行\n旧内容',
      lifecycle: 'event', eventId: ev.id, vector: false,
    });
    assert.equal(first.ok, true, first.ok ? '' : first.error);

    const second = await executeSyncRelation({
      scope, group: GROUP, relation: '正文 diff 文档', moduleInfo: '第一行\n新内容',
      vector: false,
    });
    assert.equal(second.ok, true, second.ok ? '' : second.error);

    const doc = readChangesDoc(scope, ev.id)!;
    assert.equal(doc.kind, 'doc-content');
    const entry = doc.entries[0]!;
    assert.equal(entry.path, `doc:${GROUP}/正文 diff 文档`);
    assert.equal(entry.action, 'update');
    assert.ok(entry.diff?.includes('-旧内容'), entry.diff);
    assert.ok(entry.diff?.includes('+新内容'), entry.diff);
  });
});

describe('④ ki_event_get view=changes / view=current', () => {
  it('view=changes 无记录时返回 empty；有记录时只返回最近一条差异，不夹带现状全量', async () => {
    const ev = await createEvent(scope, { title: '看变更模式', typeId: 'et_1' });

    const empty = await callGet({ scope, event: ev.id, view: 'changes' });
    assert.equal(empty.ok, true);
    assert.equal(empty.view, 'changes');
    assert.equal(empty.change.empty, true);

    await updateEvent(scope, ev.id, { description: '改一下描述', revision: ev.revision });
    const body = await callGet({ scope, event: ev.id, view: 'changes' });
    assert.equal(body.view, 'changes');
    assert.equal(body.change.kind, 'description');
    assert.equal(body.change.changeSeq, 1);
    // 不返回现状全量块
    assert.equal(body.members, undefined);
    assert.equal(body.analysis, undefined);
    assert.equal(body.logs, undefined);

    // 默认（不带 view）行为不变：当前内容全量
    const current = await callGet({ scope, event: ev.id });
    assert.equal(current.view, undefined);
    assert.ok(current.members);
    assert.equal(current.event.description, '改一下描述');
  });

  it('删除事件清理变更记录 sidecar', async () => {
    const ev = await createEvent(scope, { title: '变更感知-删除', typeId: 'et_1' });
    await updateEvent(scope, ev.id, { description: '先改一下', revision: ev.revision });
    assert.ok(readChangesDoc(scope, ev.id));
    // 未收口不能删：先流转到末位「已关闭」
    await transitionEvent(scope, { event: ev.id, stage: '已关闭' });
    await deleteEvent(scope, { event: ev.id, docAction: 'wiki' });
    assert.equal(readChangesDoc(scope, ev.id), null);
  });
});

describe('⑤ OCR 复审修复回归', () => {
  it('view=changes：kind=record 不返回 detail（issue 描述 / commit 说明不进 MCP 通道）', async () => {
    const ev = await createEvent(scope, { title: '隔离回归', typeId: 'et_1' });
    await reportIssue(scope, ev.id, { description: 'SENTINEL_ISSUE_DESC', severity: 'P1', blocking: false });
    const body = await callGet({ scope, event: ev.id, view: 'changes' });
    assert.equal(body.change.kind, 'record');
    assert.equal(body.change.entries.length, 1);
    assert.equal(body.change.entries[0].detail, undefined);
    assert.equal(JSON.stringify(body).includes('SENTINEL_ISSUE_DESC'), false);
  });

  it('changes_limit：截断 entries 并给 total + note；0 不返回 entries', async () => {
    const ev = await createEvent(scope, { title: 'limit 回归', typeId: 'et_1' });
    seedDoc('limit-doc-a');
    seedDoc('limit-doc-b');
    await bindMembers(scope, ev.id, {
      docs: [{ group: GROUP, name: 'limit-doc-a' }, { group: GROUP, name: 'limit-doc-b' }],
      by: 'ai',
    });
    const body = await callGet({ scope, event: ev.id, view: 'changes', changes_limit: 1 });
    assert.equal(body.change.total, 2);
    assert.equal(body.change.entries.length, 1);
    assert.match(String(body.change.note), /共 2 条/);

    const zero = await callGet({ scope, event: ev.id, view: 'changes', changes_limit: 0 });
    assert.equal(zero.change.entries.length, 0);
    assert.equal(zero.change.total, 2);
    assert.ok(zero.change.note);
  });

  it('无实际变化不记账：同档可见性重设不覆盖上一条真实变更', async () => {
    const ev = await createEvent(scope, { title: 'noop 回归', typeId: 'et_1' });
    seedDoc('noop-doc');
    await bindMembers(scope, ev.id, { docs: [{ group: GROUP, name: 'noop-doc' }], by: 'ai' });
    const before = readChangesDoc(scope, ev.id)!;
    assert.equal(before.kind, 'members');

    await setMemberVisibility(scope, ev.id, { group: GROUP, name: 'noop-doc' }, 'stage');
    const after = readChangesDoc(scope, ev.id)!;
    assert.equal(after.changeSeq, before.changeSeq);
    assert.equal(after.at, before.at);
  });

  it('diffText 多段改动：各自 hunk 头 + 省略号分隔', () => {
    const oldLines = Array.from({ length: 12 }, (_, i) => `line-${i}`);
    const newLines = [...oldLines];
    newLines[1] = 'CHANGED-1';
    newLines[10] = 'CHANGED-10';
    const d = diffText(oldLines.join('\n'), newLines.join('\n'))!;
    const headers = d.diff.match(/@@ -\d+ @@/g) ?? [];
    assert.ok(headers.length >= 2, d.diff);
    assert.ok(d.diff.includes('…'), d.diff);
  });
});
