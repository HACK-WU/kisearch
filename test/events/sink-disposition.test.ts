/**
 * sink-disposition.test.ts —— AI 沉淀的文档处置（B5 · S-03）
 *
 * 覆盖的都是「会不会删错/删多」的判断，因此每条都从真实存储取证（group cache + KB 正文 +
 * wiki 文件 + refs.json），不使用 mock：
 *   ① 数据源文档 → 拒绝（SINK_DATA_SOURCE_READONLY），不进计划
 *   ② 被其他事件引用 → 只解绑（unlinkables），不进计划
 *   ③ provenance：本次没读过正文 → 强制确认
 *   ④ 手写 wiki 原稿（无 ki frontmatter）→ 强制确认
 *   ⑤ 超过 20 篇 → 强制确认
 *   ⑥ 正文变化 → 执行时判 SINK_TOKEN_STALE，不按旧理由删
 *   ⑦ 正常执行 → 进回收站、KB 里消失
 *   ⑧ 确认端点：无计划 / token 失配 / 空勾选 三个拒绝
 *   ⑨ 已收口事件的解绑：旁路内可以，普通调用仍被 EVENT_CLOSED 拒绝
 *
 * 运行：env -u NODE_OPTIONS -u BASH_ENV npx jiti test/events/sink-disposition.test.ts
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
import { addRefs } from '../../src/lib/events/refs-service.js';
import { listTypes as listEventTypes } from '../../src/lib/events/type-service.js';
import type { Relation } from '../../src/lib/scoring.js';
import {
  confirmSinkDispositions,
  dispositionKeyOf,
  executeSinkDispositions,
  planSinkDispositions,
  unlinkSinkCandidates,
} from '../../src/lib/events/sink-disposition.js';
import { writeSinkDocUnlocked, CURRENT_BOOT_ID } from '../../src/lib/events/sink-store.js';
import { registerActiveSinkRun, runWithSinkBypass, unregisterActiveSinkRun } from '../../src/lib/events/sink-run-registry.js';
import { unbindMember } from '../../src/lib/events/members.js';

const scope = `sink-disp-${Date.now()}`;
let tmpDir = '';
let wikiDir = '';

function seedDoc(group: string, name: string, opts?: { isImported?: boolean; hidden?: boolean }): void {
  const rel: Relation = {
    id: `rel_${name}`,
    text: name,
    score: 0,
    useCount: 0,
    lastUsedTime: null,
    isImported: opts?.isImported === true,
    ...(opts?.hidden ? { lifecycle: 'event' as const, visibilityOverride: 'hidden' as const } : {}),
  };
  // 同组多篇要**合并**，整组覆盖会让前一篇消失（批量 21 篇的用例依赖这点）。
  // 必须走 `loadGroupCache`：双轨布局下原始 relations-cache.json 可能已被迁移。
  const prev = (loadGroupCache(scope, group)?.hot_relations ?? []) as Relation[];
  const merged = [...prev.filter((r) => r.text !== name), rel];
  writeGroupCache(scope, group, {
    version: 1,
    scope,
    hot_relations: merged,
    keywords: [],
    updatedAt: null,
  });
  // 正文（loadDocument 读的是 group 目录下 index.json 的 relation → content 映射）
  const kbJson = getLocalKbDir(scope, group);
  fs.mkdirSync(path.dirname(kbJson), { recursive: true });
  const existing = fs.existsSync(kbJson) ? JSON.parse(fs.readFileSync(kbJson, 'utf-8')) as Record<string, string> : {};
  existing[name] = `正文-${name}`;
  fs.writeFileSync(kbJson, JSON.stringify(existing), 'utf-8');
}

/** 造 ki 管理的 wiki 文件（带 frontmatter → 非手写） */
function seedWiki(group: string, name: string, handwritten = false): void {
  const file = path.join(wikiDir, group, `${name}.md`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const head = handwritten
    ? '# 手写笔记\n没有 frontmatter\n'
    : `---\nscope: ${scope}\ngroup: ${group}\nname: ${name}\n---\n正文-${name}\n`;
  fs.writeFileSync(file, head, 'utf-8');
}

/** 造一条「已 ready」的 sink 产物（待确认计划需要宿主文档） */
function seedSinkDoc(eventId: string, pendingPlan?: { token: string; items: unknown[] }): void {
  writeSinkDocUnlocked(scope, eventId, {
    version: 1,
    eventId,
    scope,
    runId: 'sink_test',
    bootId: CURRENT_BOOT_ID,
    mode: 'manual',
    status: 'ready',
    closedAt: Date.now(),
    startedAt: Date.now(),
    decision: 'sink',
    reason: 'r',
    summary: 's',
    targetScope: scope,
    wikiRoot: wikiDir,
    wiki: null,
    view: null,
    scopeLink: null,
    changes: [],
    pendingDelete: pendingPlan
      ? {
          token: pendingPlan.token,
          computedAt: Date.now(),
          items: pendingPlan.items as never,
          warnings: [],
          confirmRequired: true,
          executed: false,
        }
      : null,
    actor: 'user',
  });
}

before(async () => {
  registerTestScope(scope);
  initScope(scope);
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ki-sink-disp-'));
  wikiDir = path.join(tmpDir, 'wiki', scope);
  fs.mkdirSync(wikiDir, { recursive: true });
  const written = setScopeWikiSyncInConfigFile(scope, { enabled: true, sourceDir: wikiDir });
  assert.equal(written.ok, true);
  resetConfigCache();
});

after(() => {
  const kb = getKbDir(scope);
  if (fs.existsSync(kb)) fs.rmSync(kb, { recursive: true, force: true });
  fs.rmSync(tmpDir, { recursive: true, force: true });
  cleanupTestConfig();
});

describe('planSinkDispositions · 护栏', () => {
  it('数据源文档 → 拒绝，不进计划', () => {
    seedDoc('ds', '托管文档', { isImported: true });
    const res = planSinkDispositions({
      eventScope: scope,
      eventId: 'ev_x',
      candidates: [{ scope, group: 'ds', name: '托管文档', reason: '过时' }],
      confirmDelete: false,
      readByRun: new Set([`${scope}\u0000ds\u0000托管文档`]),
    });
    assert.equal(res.plan, null);
    assert.equal(res.rejected[0]?.code, 'SINK_DATA_SOURCE_READONLY');
  });

  it('本次没读过正文 → 强制确认', () => {
    seedDoc('g1', '没读过');
    seedWiki('g1', '没读过');
    const res = planSinkDispositions({
      eventScope: scope,
      eventId: 'ev_x',
      candidates: [{ scope, group: 'g1', name: '没读过', reason: '被新结论取代' }],
      confirmDelete: false,
      readByRun: new Set(),
    });
    assert.equal(res.plan?.items.length, 1);
    assert.equal(res.plan?.confirmRequired, true);
    assert.equal(res.plan?.warnings.length > 0, true);
  });

  it('读过 + 非手写 + 未超上限 + 确认关闭 → 不强制确认', () => {
    seedDoc('g2', '证据充分');
    seedWiki('g2', '证据充分');
    const res = planSinkDispositions({
      eventScope: scope,
      eventId: 'ev_x',
      candidates: [{ scope, group: 'g2', name: '证据充分', reason: '与当前实现冲突（证据：README 第 3 节）' }],
      confirmDelete: false,
      readByRun: new Set([`${scope}\u0000g2\u0000证据充分`]),
    });
    assert.equal(res.plan?.confirmRequired, false);
    assert.equal(res.plan?.items[0]?.readByRun, true);
    assert.equal(res.plan?.items[0]?.isHandWrittenWiki, false);
  });

  it('手写 wiki（无 frontmatter）→ 强制确认', () => {
    seedDoc('g3', '手写稿');
    seedWiki('g3', '手写稿', true);
    const res = planSinkDispositions({
      eventScope: scope,
      eventId: 'ev_x',
      candidates: [{ scope, group: 'g3', name: '手写稿', reason: '重复' }],
      confirmDelete: false,
      readByRun: new Set([`${scope}\u0000g3\u0000手写稿`]),
    });
    assert.equal(res.plan?.items[0]?.isHandWrittenWiki, true);
    assert.equal(res.plan?.confirmRequired, true);
  });

  it('超过 20 篇 → 强制确认（整批转人工）', () => {
    const names = Array.from({ length: 21 }, (_, i) => `批量-${i}`);
    for (const name of names) {
      seedDoc('bulk', name);
      seedWiki('bulk', name);
    }
    const res = planSinkDispositions({
      eventScope: scope,
      eventId: 'ev_x',
      candidates: names.map((name) => ({ scope, group: 'bulk', name, reason: '过时' })),
      confirmDelete: false,
      readByRun: new Set(names.map((name) => `${scope}\u0000bulk\u0000${name}`)),
    });
    assert.equal(res.plan?.items.length, 21);
    assert.equal(res.plan?.confirmRequired, true);
  });

  it('理由只有「搜不到」+ hidden → 警告且强制确认', () => {
    seedDoc('g4', '阶段隐藏', { hidden: true });
    seedWiki('g4', '阶段隐藏');
    const res = planSinkDispositions({
      eventScope: scope,
      eventId: 'ev_x',
      candidates: [{ scope, group: 'g4', name: '阶段隐藏', reason: '搜不到' }],
      confirmDelete: false,
      readByRun: new Set([`${scope}\u0000g4\u0000阶段隐藏`]),
    });
    assert.equal(res.plan?.items[0]?.visibility, 'hidden');
    assert.equal(res.plan?.confirmRequired, true, 'hidden 不等于过时，必须人工确认');
    assert.equal(res.plan?.warnings.some((w) => w.includes('hidden 不等于过时')), true);
  });
});

describe('planSinkDispositions · 跨事件引用', () => {
  it('被其他事件引用 → unlinkables，不进删除计划', async () => {
    const type = listEventTypes(scope)[0]!;
    const other = await createEvent(scope, { title: '引用方', typeId: type.id });
    seedDoc('g5', '共享文档');
    seedWiki('g5', '共享文档');
    await addRefs(scope, other.id, { docs: [{ group: 'g5', name: '共享文档' }], addedBy: 'manual' });

    const res = planSinkDispositions({
      eventScope: scope,
      eventId: 'ev_self',
      candidates: [{ scope, group: 'g5', name: '共享文档', reason: '过时' }],
      confirmDelete: false,
      readByRun: new Set([`${scope}\u0000g5\u0000共享文档`]),
    });
    assert.equal(res.plan, null, '跨事件引用的文档不进删除计划');
    assert.equal(res.unlinkables.length, 1);
  });
});

describe('executeSinkDispositions · 重校验', () => {
  it('正文变化 → SINK_TOKEN_STALE，文档保留', () => {
    seedDoc('g6', '会变');
    seedWiki('g6', '会变');
    const planned = planSinkDispositions({
      eventScope: scope,
      eventId: 'ev_x',
      candidates: [{ scope, group: 'g6', name: '会变', reason: '过时' }],
      confirmDelete: false,
      readByRun: new Set([`${scope}\u0000g6\u0000会变`]),
    }).plan!;

    // 模拟正文被改
    const json = getLocalKbDir(scope, 'g6');
    fs.writeFileSync(json, JSON.stringify({ 会变: '改过的正文' }), 'utf-8');

    return executeSinkDispositions({
      eventId: 'ev_x',
      plan: planned,
      selection: { keys: new Set([dispositionKeyOf({ scope, group: 'g6', name: '会变' })]) },
    }).then((report) => {
      assert.equal(report.deleted, 0);
      assert.equal(report.failed[0]?.code, 'SINK_TOKEN_STALE');
    });
  });

  it('正常执行 → 从 KB 删除并进回收站', async () => {
    seedDoc('g7', '该删');
    seedWiki('g7', '该删');
    const planned = planSinkDispositions({
      eventScope: scope,
      eventId: 'ev_x',
      candidates: [{ scope, group: 'g7', name: '该删', reason: '被新结论取代' }],
      confirmDelete: false,
      readByRun: new Set([`${scope}\u0000g7\u0000该删`]),
    }).plan!;
    assert.equal(planned.confirmRequired, false);

    const report = await executeSinkDispositions({
      eventId: 'ev_x',
      plan: planned,
      selection: { keys: new Set(planned.items.map(dispositionKeyOf)) },
    });
    assert.equal(report.deleted, 1);
    assert.equal(report.failed.length, 0);
    const { loadGroupCache } = await import('../../src/lib/group-cache.js');
    const cache = loadGroupCache(scope, 'g7');
    assert.equal(cache?.hot_relations.some((r) => r.text === '该删'), false);
  });
});

describe('confirmSinkDispositions', () => {
  it('没有待确认计划 → SINK_CONFIRM_REQUIRED', async () => {
    const type = listEventTypes(scope)[0]!;
    const ev = await createEvent(scope, { title: '无计划', typeId: type.id });
    await assert.rejects(
      () => confirmSinkDispositions({ scope, eventId: ev.id, token: 'x', selected: [{ scope, group: 'g', name: 'n' }], by: 'user' }),
      (err: any) => err?.code === 'SINK_CONFIRM_REQUIRED',
    );
  });

  it('token 失配 → SINK_TOKEN_STALE；空勾选 → SINK_SELECTION_EMPTY', async () => {
    const type = listEventTypes(scope)[0]!;
    const ev = await createEvent(scope, { title: 'token 校验', typeId: type.id });
    seedSinkDoc(ev.id, { token: 'abc123', items: [] });

    await assert.rejects(
      () => confirmSinkDispositions({ scope, eventId: ev.id, token: 'wrong', selected: [{ scope, group: 'g', name: 'n' }], by: 'user' }),
      (err: any) => err?.code === 'SINK_TOKEN_STALE',
    );
    await assert.rejects(
      () => confirmSinkDispositions({ scope, eventId: ev.id, token: 'abc123', selected: [], by: 'user' }),
      (err: any) => err?.code === 'SINK_SELECTION_EMPTY',
    );
  });
});

describe('已收口事件的解绑旁路', () => {
  it('普通调用被 EVENT_CLOSED 拒绝；旁路内可解绑', async () => {
    const type = listEventTypes(scope)[0]!;
    const terminal = type.stages.at(-1)!;
    const ev = await createEvent(scope, { title: '旁路', typeId: type.id });
    seedDoc('g8', '成员文档');
    // 绑定成员（事件未收口）
    const { bindMembers } = await import('../../src/lib/events/members.js');
    await bindMembers(scope, ev.id, { docs: [{ group: 'g8', name: '成员文档' }] });
    await transitionEvent(scope, { event: ev.id, stage: terminal.name });

    await assert.rejects(
      () => unbindMember(scope, ev.id, 'g8', '成员文档'),
      (err: any) => err?.code === 'EVENT_CLOSED',
    );

    registerActiveSinkRun(scope, ev.id, 'run_bypass_test');
    try {
      const res = await unlinkSinkCandidates({
        eventScope: scope,
        eventId: ev.id,
        runId: 'run_bypass_test',
        candidates: [{ scope, group: 'g8', name: '成员文档', reason: '过时' }],
      });
      assert.equal(res.unlinked.length, 1);
      assert.equal(res.failed.length, 0);
    } finally {
      unregisterActiveSinkRun(scope, ev.id, 'run_bypass_test');
    }
  });

  it('runId 不活跃时旁路不成立（双条件）', async () => {
    const type = listEventTypes(scope)[0]!;
    const terminal = type.stages.at(-1)!;
    const ev = await createEvent(scope, { title: '双条件', typeId: type.id });
    seedDoc('g9', '成员文档2');
    const { bindMembers } = await import('../../src/lib/events/members.js');
    await bindMembers(scope, ev.id, { docs: [{ group: 'g9', name: '成员文档2' }] });
    await transitionEvent(scope, { event: ev.id, stage: terminal.name });

    // 有上下文但 run 未登记 → 仍拒绝
    await assert.rejects(
      () => runWithSinkBypass({ scope, eventId: ev.id, runId: 'ghost' }, () => unbindMember(scope, ev.id, 'g9', '成员文档2')),
      (err: any) => err?.code === 'EVENT_CLOSED',
    );
  });
});
