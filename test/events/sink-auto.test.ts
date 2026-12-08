/**
 * sink-auto.test.ts —— 事件关闭自动沉淀 + 重开/删除清理（B6 · S-04）
 *
 * 覆盖：
 *   ① 关闭事件 → 自动入队并产出（`mode=auto`），**不阻塞** transitionEvent；
 *   ② 同一 closedAt 已有结论 → 不重复跑（自动路径幂等，不抛 409）；
 *   ③ 全局开关关闭 → 关闭事件后不产生任何产物；
 *   ④ 重开 → 在跑任务取消、旧产物 `closedAt` 清空（历史一版保留）；
 *   ⑤ 删除事件 → `.sink.json` 清理，**sink wiki 保留**（D15）。
 *
 * 运行：env -u NODE_OPTIONS -u BASH_ENV npx jiti test/events/sink-auto.test.ts
 */

import { describe, it, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { registerTestScope, cleanupTestConfig } from '../test-config.js';
import { initScope } from '../../src/lib/store.js';
import { getKbDir } from '../../src/lib/scope.js';
import { loadConfig, resetConfigCache, setScopeWikiSyncInConfigFile } from '../../src/lib/config.js';
import { createEvent, deleteEvent, reopenEvent, transitionEvent } from '../../src/lib/events/event-service.js';
import { listTypes } from '../../src/lib/events/type-service.js';
import { getSinkDoc, startSinkRun } from '../../src/lib/events/sink-service.js';
import { getSinkPath, readSinkDoc, writeSinkDocUnlocked, CURRENT_BOOT_ID } from '../../src/lib/events/sink-store.js';
import {
  installSinkAutoTrigger,
  resetSinkAutoTrigger,
} from '../../src/lib/events/sink-auto.js';
import type { SinkRunnerDeps } from '../../src/lib/events/sink-runner.js';
import type { ChatTurn, LlmStreamPart, StreamChatOptions } from '../../src/lib/chat/llm-client.js';

const scope = `sink-auto-${Date.now()}`;
let tmpDir = '';
let wikiDir = '';

const okLlmStatus = () => ({
  enabled: true, reason: null, supportsImages: false, supportsTools: true, ackRequired: false,
  model: 'test-model', baseURL: 'http://localhost', contextChars: 1_000_000,
  maxToolRounds: Infinity, askMaxRounds: 6, askSessionTtlMs: 600_000,
});

/** 直接给 skip 结论的假流（不调工具，最快的收尾路径） */
function skipDeps(): SinkRunnerDeps {
  return {
    loadConfigFn: () => loadConfig(),
    resolveLlmStatusFn: okLlmStatus,
    streamChatFn: async function* (_m: ChatTurn[], _o?: StreamChatOptions): AsyncGenerator<LlmStreamPart> {
      yield {
        type: 'content',
        text: JSON.stringify({ decision: 'skip', reason: '自动触发用例', summary: '', wiki: null, changes: [], pendingDeletions: [] }),
      };
    },
  };
}

async function waitSettled(eventId: string, timeoutMs = 4000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    const doc = getSinkDoc(scope, eventId);
    if (doc && doc.status !== 'queued' && doc.status !== 'running') return doc;
    await new Promise<void>((r) => setTimeout(r, 20));
  }
  throw new Error('等待自动沉淀收尾超时');
}

async function closeEvent(evId: string): Promise<void> {
  const type = listTypes(scope)[0]!;
  await transitionEvent(scope, { event: evId, stage: type.stages.at(-1)!.name });
}

function seedSinkDoc(eventId: string, closedAt: number | null): void {
  writeSinkDocUnlocked(scope, eventId, {
    version: 1, eventId, scope, runId: 'sink_seed', bootId: CURRENT_BOOT_ID,
    mode: 'auto', status: 'skipped', closedAt, startedAt: Date.now(), finishedAt: Date.now(),
    decision: 'skip', reason: '种子', summary: 's', targetScope: scope, wikiRoot: wikiDir,
    wiki: null, view: null, scopeLink: null, changes: [], pendingDelete: null, actor: 'auto',
  });
}

before(async () => {
  registerTestScope(scope);
  initScope(scope);
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ki-sink-auto-'));
  wikiDir = path.join(tmpDir, 'wiki', scope);
  fs.mkdirSync(wikiDir, { recursive: true });
  assert.equal(setScopeWikiSyncInConfigFile(scope, { enabled: true, sourceDir: wikiDir }).ok, true);
  resetConfigCache();
});

beforeEach(() => {
  resetSinkAutoTrigger();
});

after(() => {
  resetSinkAutoTrigger();
  const kb = getKbDir(scope);
  if (fs.existsSync(kb)) fs.rmSync(kb, { recursive: true, force: true });
  fs.rmSync(tmpDir, { recursive: true, force: true });
  cleanupTestConfig();
});

describe('自动触发', () => {
  it('关闭 → 自动产出（mode=auto），且 transitionEvent 不等它', async () => {
    installSinkAutoTrigger({ deps: skipDeps() });
    const type = listTypes(scope)[0]!;
    const ev = await createEvent(scope, { title: '自动触发', typeId: type.id });
    const started = Date.now();
    await closeEvent(ev.id);
    const cost = Date.now() - started;
    // 关闭本身不应等模型（假流是即时的，这里只做粗粒度保护）
    assert.ok(cost < 2000, `关闭耗时 ${cost}ms，不应阻塞在沉淀上`);

    const doc = await waitSettled(ev.id);
    assert.equal(doc.mode, 'auto');
    assert.equal(doc.actor, 'auto');
    assert.equal(doc.status, 'skipped');
    assert.equal(doc.closedAt, readSinkDoc(scope, ev.id)?.closedAt);
  });

  it('自动路径幂等：同 closedAt 已有结论 → reused，不抛覆盖错误', async () => {
    installSinkAutoTrigger({ deps: skipDeps() });
    const type = listTypes(scope)[0]!;
    const ev = await createEvent(scope, { title: '幂等', typeId: type.id });
    await closeEvent(ev.id);
    await waitSettled(ev.id);

    const again = await startSinkRun(scope, ev.id, { mode: 'auto', actor: 'auto', deps: skipDeps() });
    assert.equal(again.reused, true);
    assert.equal(again.doc.status, 'skipped');
  });

  it('全局开关关闭 → 不产生产物', async () => {
    installSinkAutoTrigger({ enabled: () => false, deps: skipDeps() });
    const type = listTypes(scope)[0]!;
    const ev = await createEvent(scope, { title: '开关关闭', typeId: type.id });
    await closeEvent(ev.id);
    await new Promise<void>((r) => setTimeout(r, 300));
    assert.equal(getSinkDoc(scope, ev.id), null);
  });
});

describe('重开与删除', () => {
  it('重开 → 旧产物保留但 closedAt 清空', async () => {
    installSinkAutoTrigger({ enabled: () => false });
    const type = listTypes(scope)[0]!;
    const ev = await createEvent(scope, { title: '重开', typeId: type.id });
    await closeEvent(ev.id);
    const closedAt = Date.now();
    seedSinkDoc(ev.id, closedAt);

    await reopenEvent(scope, ev.id);
    await new Promise<void>((r) => setImmediate(r));

    const doc = readSinkDoc(scope, ev.id);
    assert.ok(doc, '重开不能删产物（旧一版是历史）');
    assert.equal(doc!.closedAt, null);
    assert.equal(doc!.status, 'skipped');
  });

  it('删除事件 → 清理 .sink.json，sink wiki 文件保留（D15）', async () => {
    installSinkAutoTrigger({ enabled: () => false });
    const type = listTypes(scope)[0]!;
    const ev = await createEvent(scope, { title: '删除清理', typeId: type.id });
    await closeEvent(ev.id);
    seedSinkDoc(ev.id, Date.now());

    const wikiFile = path.join(wikiDir, '事件沉淀', '故障', '保留.md');
    fs.mkdirSync(path.dirname(wikiFile), { recursive: true });
    fs.writeFileSync(wikiFile, '---\nscope: x\n---\n永久 wiki\n', 'utf-8');

    await deleteEvent(scope, { event: ev.id, docAction: 'auto' });
    await new Promise<void>((r) => setTimeout(r, 100));

    assert.equal(fs.existsSync(getSinkPath(scope, ev.id)), false, '.sink.json 必须清理');
    assert.equal(fs.existsSync(wikiFile), true, 'sink wiki 是永久产物，不能随事件删除');
  });
});
