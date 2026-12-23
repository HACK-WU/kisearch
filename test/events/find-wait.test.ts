/**
 * find-wait.test.ts —— 查找等待入口 + created 钩子触发结果（REQ-20261222-003 · S-02）
 *
 * 守六条：
 *   ① created 钩子返回：autoRun=false → skipped/disabled；启动成功 → started 含 runId；
 *      启动门禁失败 → failed + lastFind 失败汇总；未安装钩子 → outcome.autoFind undefined；
 *   ② waitEventFindTerminal：已终态立即返回；运行中完成通知唤醒；
 *   ③ 超时返回 timeout 且后台仍运行（不取消查找）；
 *   ④ 事件文件不存在 / `.find.json` 无有效 draft → missing；
 *   ⑤ runId 被新一轮覆盖 → missing（不挂到新 run）；
 *   ⑥ signal 中止返回 timeout 并清理监听器。
 *
 * 运行：env -u NODE_OPTIONS -u BASH_ENV npx jiti test/events/find-wait.test.ts
 */

import { after, before, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { registerTestScope, cleanupTestConfig } from '../test-config.js';
import { initScope } from '../../src/lib/store.js';
import { getKbDir } from '../../src/lib/scope.js';
import { loadGroupCache, writeGroupCache } from '../../src/lib/group-cache.js';
import type { Relation } from '../../src/lib/scoring.js';
import type { KiConfig } from '../../src/lib/config.js';
import {
  createEventWithBinding,
  deleteEvent,
  transitionEvent,
} from '../../src/lib/events/event-service.js';
import { getEventPath } from '../../src/lib/events/store.js';
import { readLastFind } from '../../src/lib/events/refs-store.js';
import { getFindPath } from '../../src/lib/events/find-store.js';
import { resetFindConcurrencyForTest, type DeepFindDeps } from '../../src/lib/events/find-runner.js';
import {
  cancelEventFind,
  getFindView,
  startEventFind,
  waitEventFindTerminal,
  type FindServiceDeps,
} from '../../src/lib/events/find-service.js';
import { installFindAutoTrigger, resetFindAutoTrigger } from '../../src/lib/events/find-auto.js';
import type { ChatTurn, LlmStatus, StreamPart } from '../../src/lib/chat/llm-client.js';

const scope = `find-wait-${Date.now()}`;
const GROUP = '等待验证组';
const ART = '等待验证文档';

let cfg: KiConfig;

function okStatus(): LlmStatus {
  return {
    enabled: true,
    why: null,
    supportsImages: false,
    supportsTools: true,
    ackRequired: false,
    model: 'fake-model',
    baseURL: 'http://localhost',
    contextChars: 1_000_000,
    maxToolRounds: Infinity,
    askMaxRounds: 6,
    askSessionTtlMs: 600_000,
  };
}

function seed(name: string): void {
  const rel: Relation = {
    id: `rel_${name.length}_${name.replace(/\W/g, '')}`,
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
}

function scriptedStream(script: Array<{ text?: string; calls?: Array<{ name: string; args: unknown }> }>) {
  let turn = 0;
  const fn = async function* (): AsyncGenerator<StreamPart> {
    const step = script[Math.min(turn, script.length - 1)]!;
    turn += 1;
    if (step.calls) {
      yield {
        type: 'tool_calls',
        calls: step.calls.map((c, i) => ({ id: `c${turn}-${i}`, name: c.name, arguments: JSON.stringify(c.args) })),
      };
      return;
    }
    yield { type: 'content', text: step.text ?? '' };
  };
  return { fn };
}

function okStream(): () => AsyncGenerator<StreamPart> {
  return scriptedStream([
    { calls: [{ name: 'ki_get_module_info', args: { scope, group: GROUP, relation: ART } }] },
    { text: JSON.stringify({ summary: '命中一篇', candidates: [{ scope, group: GROUP, name: ART, why: '正文相关' }] }) },
  ]).fn;
}

const defaultTool: NonNullable<DeepFindDeps['runTool']> = async (name, args) => {
  if (name === 'ki_get_module_info') {
    return {
      text: JSON.stringify({ doc: { content: '正文' } }),
      read: {
        scope: String(args.scope ?? scope),
        group: String(args.group ?? ''),
        name: String(args.relation ?? ''),
        truncated: false,
      },
    };
  }
  return { text: JSON.stringify({ results: [] }), ...(name === 'ki_search' ? { searchMode: 'hybrid' as const } : {}) };
};

function deps(over: Partial<FindServiceDeps> = {}): FindServiceDeps {
  return { kiConfig: cfg, runTool: defaultTool, ...over };
}

before(() => {
  registerTestScope(scope);
  initScope(scope);
  seed(ART);
  cfg = {
    dataDir: path.dirname(getKbDir(scope)),
    chatDir: path.join(path.dirname(getKbDir(scope)), 'chat'),
    llm: { baseURL: 'http://localhost', model: 'fake-model', apiKey: 'k' },
  } as KiConfig;
});

beforeEach(() => {
  resetFindConcurrencyForTest();
  resetFindAutoTrigger();
});

after(() => {
  resetFindAutoTrigger();
  resetFindConcurrencyForTest();
  const kbDir = getKbDir(scope);
  if (fs.existsSync(kbDir)) fs.rmSync(kbDir, { recursive: true, force: true });
  cleanupTestConfig();
});

describe('① created 钩子触发结果', () => {
  it('开关关闭 → autoFind = skipped/disabled，不写 .find.json', async () => {
    installFindAutoTrigger({ enabled: () => false, deps: deps() });
    const outcome = await createEventWithBinding(scope, { title: '钩子关闭', typeId: 'et_1' });
    assert.deepEqual(outcome.autoFind, { status: 'skipped', reason: 'disabled' });
    assert.equal(getFindView(scope, outcome.event.id), null);
  });

  it('启动成功 → autoFind = started 含 runId；running 已落盘', async () => {
    installFindAutoTrigger({
      enabled: () => true,
      deps: deps({ llm: { stream: okStream(), status: () => okStatus() } }),
    });
    const outcome = await createEventWithBinding(scope, { title: '钩子启动', typeId: 'et_1' });
    assert.equal(outcome.autoFind?.status, 'started');
    const view = getFindView(scope, outcome.event.id);
    assert.equal(view?.status, 'running');
    assert.equal((outcome.autoFind as { runId?: string }).runId, view?.runId, 'started 应带回本轮 runId');
  });

  it('启动门禁失败 → autoFind = failed 且写 lastFind 失败汇总', async () => {
    installFindAutoTrigger({
      enabled: () => true,
      deps: deps({
        llm: {
          stream: okStream(),
          status: () => ({ ...okStatus(), enabled: false, reason: '未配置模型' }),
        },
      }),
    });
    const outcome = await createEventWithBinding(scope, { title: '钩子门禁失败', typeId: 'et_1' });
    assert.equal(outcome.autoFind?.status, 'failed');
    assert.equal((outcome.autoFind as { message?: string }).message?.includes('未配置模型'), true);
    const last = readLastFind(scope, outcome.event.id);
    assert.equal(last?.origin, 'auto');
    assert.match(last?.summary ?? '', /^自动查找失败：/);
  });

  it('未安装钩子 → outcome.autoFind 为 undefined（不改变既有形状）', async () => {
    const outcome = await createEventWithBinding(scope, { title: '未装钩子', typeId: 'et_1' });
    assert.equal(outcome.autoFind, undefined);
  });
});

describe('② waitEventFindTerminal 终态与通知', () => {
  it('已终态立即返回 terminal', async () => {
    const ev = await createEventWithBinding(scope, { title: '等待已终态', typeId: 'et_1' });
    await startEventFind(scope, ev.event.id, {
      targets: [scope],
      deps: deps({ llm: { stream: okStream(), status: () => okStatus() } }),
    });
    const waitReady = await waitEventFindTerminal(scope, ev.event.id, { timeoutMs: 5_000, pollIntervalMs: 20 });
    assert.equal(waitReady.kind, 'terminal');
    const again = await waitEventFindTerminal(scope, ev.event.id, { timeoutMs: 50 });
    assert.equal(again.kind, 'terminal');
  });

  it('运行中：完成通知立即唤醒（不等到超时）', async () => {
    let release = (): void => {};
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const hanging = async function* (): AsyncGenerator<StreamPart> {
      await gate;
      yield { type: 'content', text: JSON.stringify({ summary: '慢查找', candidates: [] }) };
    };
    const ev = await createEventWithBinding(scope, { title: '等待通知唤醒', typeId: 'et_1' });
    const started = await startEventFind(scope, ev.event.id, {
      targets: [scope],
      deps: deps({ llm: { stream: hanging, status: () => okStatus() } }),
    });
    assert.equal(started.reused, false);
    const waitPromise = waitEventFindTerminal(scope, ev.event.id, {
      timeoutMs: 5_000,
      runId: started.view?.runId,
      pollIntervalMs: 1_000,
    });
    await new Promise((r) => setTimeout(r, 30));
    const before = Date.now();
    release();
    const outcome = await waitPromise;
    assert.equal(outcome.kind, 'terminal');
    assert.equal(outcome.kind === 'terminal' ? outcome.view.status : '', 'ready');
    assert.ok(Date.now() - before < 900, '应由完成通知唤醒，而不是等 1s 轮询间隔');
  });

  it('超时返回 timeout 且后台查找不被取消（status 仍 running）', async () => {
    let release = (): void => {};
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const hanging = async function* (): AsyncGenerator<StreamPart> {
      await gate;
      yield { type: 'content', text: JSON.stringify({ summary: '很慢', candidates: [] }) };
    };
    const ev = await createEventWithBinding(scope, { title: '等待超时不取消', typeId: 'et_1' });
    const started = await startEventFind(scope, ev.event.id, {
      targets: [scope],
      deps: deps({ llm: { stream: hanging, status: () => okStatus() } }),
    });
    const outcome = await waitEventFindTerminal(scope, ev.event.id, {
      timeoutMs: 80,
      runId: started.view?.runId,
      pollIntervalMs: 20,
    });
    assert.equal(outcome.kind, 'timeout');
    assert.equal(getFindView(scope, ev.event.id)?.status, 'running', '等待超时不得取消后台查找');
    // 收尾：让挂起流结束，避免污染后续用例
    release();
    const done = await waitEventFindTerminal(scope, ev.event.id, { timeoutMs: 5_000, pollIntervalMs: 20 });
    assert.equal(done.kind, 'terminal');
  });

  it('signal 中止 → timeout 并清理监听器（不再触发）', async () => {
    let release = (): void => {};
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const hanging = async function* (): AsyncGenerator<StreamPart> {
      await gate;
      yield { type: 'content', text: JSON.stringify({ summary: '慢', candidates: [] }) };
    };
    const ev = await createEventWithBinding(scope, { title: '等待 signal 中止', typeId: 'et_1' });
    await startEventFind(scope, ev.event.id, {
      targets: [scope],
      deps: deps({ llm: { stream: hanging, status: () => okStatus() } }),
    });
    const ac = new AbortController();
    const waitPromise = waitEventFindTerminal(scope, ev.event.id, {
      timeoutMs: 5_000,
      signal: ac.signal,
      pollIntervalMs: 1_000,
    });
    await new Promise((r) => setTimeout(r, 30));
    ac.abort();
    const outcome = await waitPromise;
    assert.equal(outcome.kind, 'timeout');
    assert.equal(cancelEventFind(scope, ev.event.id), true, '后台查找仍在活动，可被手动取消（证明未随等待一起取消）');
    release();
  });
});

describe('③ waitEventFindTerminal 缺失路径', () => {
  it('事件文件不存在 → missing', async () => {
    const outcome = await waitEventFindTerminal(scope, 'evt_does_not_exist', { timeoutMs: 500, pollIntervalMs: 20 });
    assert.equal(outcome.kind, 'missing');
  });

  it('事件存在但 .find.json 缺失 / 损坏（view 为 null）→ missing', async () => {
    const ev = await createEventWithBinding(scope, { title: '等待状态缺失', typeId: 'et_1' });
    assert.equal(fs.existsSync(getFindPath(scope, ev.event.id)), false);
    const outcome = await waitEventFindTerminal(scope, ev.event.id, { timeoutMs: 500, pollIntervalMs: 20 });
    assert.equal(outcome.kind, 'missing');
  });

  it('runId 不匹配 / 被新一轮覆盖 → missing（不挂到新 run）', async () => {
    const ev = await createEventWithBinding(scope, { title: '等待 runId 覆盖', typeId: 'et_1' });
    await startEventFind(scope, ev.event.id, {
      targets: [scope],
      deps: deps({ llm: { stream: okStream(), status: () => okStatus() } }),
    });
    // 先等第一轮 ready，再手动发起第二轮，旧 runId 的等待应判 missing
    const first = await waitEventFindTerminal(scope, ev.event.id, { timeoutMs: 5_000, pollIntervalMs: 20 });
    assert.equal(first.kind, 'terminal');
    const firstRunId = first.kind === 'terminal' ? first.view.runId : '';
    let release = (): void => {};
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const hanging = async function* (): AsyncGenerator<StreamPart> {
      await gate;
      yield { type: 'content', text: JSON.stringify({ summary: '第二轮', candidates: [] }) };
    };
    await startEventFind(scope, ev.event.id, {
      targets: [scope],
      deps: deps({ llm: { stream: hanging, status: () => okStatus() } }),
    });
    const outcome = await waitEventFindTerminal(scope, ev.event.id, {
      timeoutMs: 500,
      runId: firstRunId,
      pollIntervalMs: 20,
    });
    assert.equal(outcome.kind, 'missing');
    release();
  });

  it('等待期间事件被删除 → missing（不等到上限）', async () => {
    let release = (): void => {};
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const hanging = async function* (): AsyncGenerator<StreamPart> {
      await gate;
      yield { type: 'content', text: JSON.stringify({ summary: '慢', candidates: [] }) };
    };
    const ev = await createEventWithBinding(scope, { title: '等待删除竞态', typeId: 'et_1' });
    await startEventFind(scope, ev.event.id, {
      targets: [scope],
      deps: deps({ llm: { stream: hanging, status: () => okStatus() } }),
    });
    const waitPromise = waitEventFindTerminal(scope, ev.event.id, { timeoutMs: 5_000, pollIntervalMs: 20 });
    await new Promise((r) => setTimeout(r, 30));
    const type = { id: 'et_1' };
    void type;
    // 收口后删除（删除要求事件已关闭）
    await transitionEvent(scope, { event: ev.event.id, stage: '已关闭', by: 'user' });
    await deleteEvent(scope, { event: ev.event.id });
    const outcome = await waitPromise;
    assert.equal(outcome.kind, 'missing');
    assert.equal(fs.existsSync(getEventPath(scope, ev.event.id)), false);
    release();
  });

  it('等待期间事件被关闭（收口）→ 查找以 ready 收口，等待返回 terminal(ready)', async () => {
    let release = (): void => {};
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let sentTools = false;
    const scripted = async function* (): AsyncGenerator<StreamPart> {
      if (!sentTools) {
        sentTools = true;
        yield {
          type: 'tool_calls',
          calls: [{ id: 'c-close', name: 'ki_get_module_info', arguments: JSON.stringify({ scope, group: GROUP, relation: ART }) }],
        };
        return;
      }
      await gate;
      yield { type: 'content', text: JSON.stringify({ summary: '候选已出', candidates: [{ scope, group: GROUP, name: ART, why: '相关' }] }) };
    };
    const ev = await createEventWithBinding(scope, { title: '等待关闭竞态', typeId: 'et_1' });
    await startEventFind(scope, ev.event.id, {
      targets: [scope],
      autoAdd: { max: 10 },
      origin: 'auto',
      deps: deps({ llm: { stream: scripted, status: () => okStatus() } }),
    });
    const waitPromise = waitEventFindTerminal(scope, ev.event.id, { timeoutMs: 5_000, pollIntervalMs: 20 });
    await new Promise((r) => setTimeout(r, 30));
    await transitionEvent(scope, { event: ev.event.id, stage: '已关闭', by: 'user' });
    release();
    const outcome = await waitPromise;
    assert.equal(outcome.kind, 'terminal');
    if (outcome.kind === 'terminal') {
      assert.equal(outcome.view.status, 'ready', '事件关闭后查找应以 ready 收口，不误判 failed');
      assert.match(outcome.view.result?.summary ?? '', /事件已关闭/);
    }
  });
});
