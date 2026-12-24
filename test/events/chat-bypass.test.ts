/**
 * chat-bypass.test.ts —— 对话事件轮次的收口窄旁路（REQ-20261217-003 · S-03）
 *
 * 覆盖三条件与边界：
 *   ① 普通调用（无旁路上下文）改已收口事件的成员 / 参考文档 → 仍抛 EVENT_CLOSED；
 *   ② 旁路上下文中（runId 已登记且活跃、scope/eventId 匹配）→ 5 个写函数放行；
 *   ③ runId 注销后旁路失效；eventId 不匹配不生效。
 *
 * 运行：env -u NODE_OPTIONS -u BASH_ENV npx jiti test/events/chat-bypass.test.ts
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
import { createEvent, transitionEvent } from '../../src/lib/events/event-service.js';
import { listTypes } from '../../src/lib/events/type-service.js';
import { bindMembers, unbindMember, setMemberVisibility } from '../../src/lib/events/members.js';
import { addRefs, removeRef } from '../../src/lib/events/refs-service.js';
import {
  isChatEventBypassActive,
  registerChatEventBypassRun,
  runWithChatEventBypass,
  unregisterChatEventBypassRun,
} from '../../src/lib/events/event-chat-bypass.js';
import type { Relation } from '../../src/lib/scoring.js';

const scope = `chat-bypass-${Date.now()}`;
let tmpDir = '';
let wikiDir = '';

function seedDoc(group: string, name: string): void {
  const rel: Relation = {
    id: `rel_${name}`, text: name, score: 0, useCount: 0, lastUsedTime: null, isImported: false,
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
  fs.writeFileSync(file, `---\nscope: ${scope}\nname: ${name}\n---\n正文\n`, 'utf-8');
}

before(async () => {
  registerTestScope(scope);
  initScope(scope);
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ki-chat-bypass-'));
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

/** 造一个已收口的事件（流转到末位阶段） */
async function makeClosedEvent(title: string) {
  const type = listTypes(scope)[0]!;
  const ev = await createEvent(scope, { title, typeId: type.id });
  const last = type.stages[type.stages.length - 1]!;
  const out = await transitionEvent(scope, { event: ev.id, stage: last.key, by: 'user' });
  assert.equal(out.closed, true, '事件应已收口');
  return ev.id;
}

describe('isChatEventBypassActive 三条件', () => {
  it('无上下文 false；登记后上下文内 true；注销 / 不匹配 false', () => {
    assert.equal(isChatEventBypassActive(scope, 'evt_x'), false);
    registerChatEventBypassRun('run_a', scope, 'evt_x');
    runWithChatEventBypass({ scope, eventId: 'evt_x', runId: 'run_a' }, () => {
      assert.equal(isChatEventBypassActive(scope, 'evt_x'), true);
      assert.equal(isChatEventBypassActive(scope, 'evt_y'), false, 'eventId 不匹配');
      assert.equal(isChatEventBypassActive('other', 'evt_x'), false, 'scope 不匹配');
    });
    unregisterChatEventBypassRun('run_a');
    runWithChatEventBypass({ scope, eventId: 'evt_x', runId: 'run_a' }, () => {
      assert.equal(isChatEventBypassActive(scope, 'evt_x'), false, 'runId 注销后失效');
    });
  });
});

describe('已收口事件：普通调用仍拒，旁路内放行', () => {
  it('普通调用：成员 add/remove/visibility 与参考 add/remove 均抛 EVENT_CLOSED', async () => {
    const eventId = await makeClosedEvent('收口锁测试');
    seedDoc('g', 'm1');
    await assert.rejects(() => bindMembers(scope, eventId, { docs: [{ group: 'g', name: 'm1' }] }), /已收口/);
    await assert.rejects(() => unbindMember(scope, eventId, 'g', 'm1'), /已收口/);
    await assert.rejects(() => setMemberVisibility(scope, eventId, { group: 'g', name: 'm1' }, 'hidden'), /已收口/);
    await assert.rejects(() => addRefs(scope, eventId, { docs: [{ group: 'g', name: 'm1' }], addedBy: 'ai' }), /已收口/);
    await assert.rejects(() => removeRef(scope, eventId, { group: 'g', name: 'm1' }), /已收口/);
  });

  it('旁路内：5 个写函数均放行（成员绑定 / 解绑 / 改档 + 参考加入 / 移除）', async () => {
    const eventId = await makeClosedEvent('旁路放行测试');
    seedDoc('g', 'm2');
    seedDoc('g', 'r2');
    registerChatEventBypassRun('run_b', scope, eventId);
    try {
      await runWithChatEventBypass({ scope, eventId, runId: 'run_b' }, async () => {
        const bound = await bindMembers(scope, eventId, { docs: [{ group: 'g', name: 'm2' }], by: 'ai' });
        assert.equal(bound.bound.length, 1, '旁路内可绑定成员');
        const vis = await setMemberVisibility(scope, eventId, { group: 'g', name: 'm2' }, 'hidden');
        assert.equal(vis.visibility.mode, 'hidden', '旁路内可改档');
        const unbound = await unbindMember(scope, eventId, 'g', 'm2');
        assert.equal(unbound.removed.name, 'm2', '旁路内可解绑');
        const added = await addRefs(scope, eventId, { docs: [{ group: 'g', name: 'r2' }], addedBy: 'ai' });
        assert.equal(added.added, 1, '旁路内可加参考');
        const removed = await removeRef(scope, eventId, { group: 'g', name: 'r2' });
        assert.equal(typeof removed.releasedVisibility, 'boolean', '旁路内可移参考');
      });
    } finally {
      unregisterChatEventBypassRun('run_b');
    }
    // 旁路外依然锁
    await assert.rejects(() => unbindMember(scope, eventId, 'g', 'r2'), /已收口|不是事件/);
  });
});
