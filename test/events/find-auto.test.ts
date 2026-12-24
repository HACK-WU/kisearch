/**
 * find-auto.test.ts —— 新建事件后自动查找 / 自动加入（2026-12-10）
 *
 * 守四条：
 *   ① 创建后自动跑一次，AI 候选按输出顺序取前 10 篇加入参考文档；
 *   ② `lastFind.origin='auto'`，汇总含加入数；
 *   ③ 开关关闭不触发；启动失败不阻断创建，只写失败汇总；
 *   ④ 手动 `startEventFind`（不传 autoAdd）仍保持「只出候选、不自动加入」。
 *
 * 运行：npx jiti test/events/find-auto.test.ts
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
import { createEvent, transitionEvent } from '../../src/lib/events/event-service.js';
import { readLastFind, readRefs } from '../../src/lib/events/refs-store.js';
import { addRefs } from '../../src/lib/events/refs-service.js';
import { resetFindConcurrencyForTest, type DeepFindDeps } from '../../src/lib/events/find-runner.js';
import {
  getFindView,
  listActiveFindIds,
  startEventFind,
  type FindServiceDeps,
} from '../../src/lib/events/find-service.js';
import { installFindAutoTrigger, resetFindAutoTrigger } from '../../src/lib/events/find-auto.js';
import type { ChatTurn, LlmStatus, StreamPart } from '../../src/lib/chat/llm-client.js';

const scope = `find-auto-${Date.now()}`;
const GROUP = '自动查找组';
const NAMES = Array.from({ length: 12 }, (_, i) => `自动候选-${String(i + 1).padStart(2, '0')}`);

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

/** 一轮读正文 + 一轮 12 个候选（deep-find-core 会按真实文档校验） */
function autoStream(): (messages: ChatTurn[], opts?: { signal?: AbortSignal }) => AsyncGenerator<StreamPart> {
  let turn = 0;
  return async function* (): AsyncGenerator<StreamPart> {
    turn += 1;
    if (turn === 1) {
      yield {
        type: 'tool_calls',
        calls: NAMES.map((name, i) => ({
          id: `c${i}`,
          name: 'ki_get_module_info',
          arguments: JSON.stringify({ scope, group: GROUP, relation: name }),
        })),
      };
      return;
    }
    yield {
      type: 'content',
      text: JSON.stringify({
        summary: '自动候选',
        candidates: NAMES.map((name) => ({ scope, group: GROUP, name, why: '正文相关' })),
      }),
    };
  };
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

async function waitTerminal(eventId: string, timeoutMs = 5_000) {
  const startedAt = Date.now();
  for (;;) {
    const view = getFindView(scope, eventId);
    if (view && view.status !== 'running') return view;
    if (Date.now() - startedAt > timeoutMs) {
      throw new Error(`等待查找终态超时（${eventId}）：${JSON.stringify(view)}`);
    }
    await new Promise((r) => setTimeout(r, 20));
  }
}

before(() => {
  registerTestScope(scope);
  initScope(scope);
  for (const name of NAMES) seed(name);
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

describe('自动触发与自动加入', () => {
  it('创建后自动加入前 10 篇，汇总与 origin 落盘', async () => {
    installFindAutoTrigger({
      enabled: () => true,
      deps: deps({ llm: { stream: autoStream(), status: () => okStatus() } }),
    });

    const ev = await createEvent(scope, { title: '自动查找验证', typeId: 'et_1' });
    const view = await waitTerminal(ev.id);
    assert.equal(view.status, 'ready');

    const refs = readRefs(scope, ev.id);
    assert.equal(refs.length, 10, '只应自动加入前 10 篇候选');

    const last = readLastFind(scope, ev.id);
    assert.equal(last?.origin, 'auto');
    assert.match(last?.summary ?? '', /加入 10 篇/);
    assert.equal(view.result?.summary, last?.summary, '面板回看的总结应包含自动加入计数');

    /*
     * B1（#140 症状 2）：自动加入成功的候选键必须回写 payload，
     * 面板据此标「已加入」而不是当成待勾选候选。键与前端 keyOf 同构。
     */
    const autoAdded = view.result?.autoAdded ?? [];
    assert.equal(autoAdded.length, 10, 'payload 应带 10 个已加入键');
    assert.deepEqual(
      autoAdded,
      NAMES.slice(0, 10).map((n) => `${scope}\u0000${GROUP}\u0000${n}`),
      '键 = 源库\\0group\\0name，顺序 = 候选顺序',
    );
    // 未加入的第 11、12 篇不得出现在 autoAdded
    assert.equal(autoAdded.some((k) => k.includes(NAMES[10])), false);
  });

  it('开关关闭：不触发、不写 .find.json', async () => {
    installFindAutoTrigger({ enabled: () => false, deps: deps() });

    const ev = await createEvent(scope, { title: '开关关闭验证', typeId: 'et_1' });
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(getFindView(scope, ev.id), null);
    assert.equal(readRefs(scope, ev.id).length, 0);
    assert.equal(readLastFind(scope, ev.id), null);
  });

  it('LLM 未配置（enabled() 仍 true）：不触发、不写失败汇总，返回 llm-not-ready 语义', async () => {
    installFindAutoTrigger({ enabled: () => true, llmReady: () => false, deps: deps() });

    const ev = await createEvent(scope, { title: '未配模型不触发验证', typeId: 'et_1' });
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(getFindView(scope, ev.id), null, '未启动任何查找（不产 running/failed 运行记录）');
    assert.equal(readRefs(scope, ev.id).length, 0);
    assert.equal(readLastFind(scope, ev.id), null, '不写「自动查找失败」的 lastFind 汇总，避免关着开关却报失败');
  });

  it('启动失败：事件创建成功，只写一条失败汇总', async () => {
    installFindAutoTrigger({
      enabled: () => true,
      deps: deps({
        llm: {
          stream: autoStream(),
          status: () => ({ ...okStatus(), enabled: false, why: '未配置模型' }),
        },
      }),
    });

    const ev = await createEvent(scope, { title: '启动失败验证', typeId: 'et_1' });
    assert.ok(ev.id, '查找失败不得影响事件创建');
    const last = readLastFind(scope, ev.id);
    assert.equal(last?.origin, 'auto');
    assert.match(last?.summary ?? '', /^自动查找失败：/);
    assert.equal(getFindView(scope, ev.id), null, '门禁失败不得留下 running 草稿');
  });

  it('创建返回时 running 已落盘；手动 start 复用同一 runId', async () => {
    let release = (): void => {};
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const hanging = async function* (): AsyncGenerator<StreamPart> {
      await gate;
      yield { type: 'content', text: JSON.stringify({ summary: '慢查找', candidates: [] }) };
    };
    installFindAutoTrigger({
      enabled: () => true,
      deps: deps({ llm: { stream: hanging, status: () => okStatus() } }),
    });

    const ev = await createEvent(scope, { title: '状态竞态验证', typeId: 'et_1' });
    const view = getFindView(scope, ev.id);
    assert.equal(view?.status, 'running', '创建返回前必须已写 running，页面 meta 探测才看得到');

    /*
     * G1（#140）：running 期间 listActiveFindIds 必须能枚举到该事件
     * （/events/running 的 findIds 数据源，列表行「查找中」浮标靠它）。
     */
    assert.ok(listActiveFindIds(scope).includes(ev.id), '运行中应枚举到该事件');

    const manual = await startEventFind(scope, ev.id, {
      targets: [scope],
      deps: deps({ llm: { stream: autoStream(), status: () => okStatus() } }),
    });
    assert.equal(manual.reused, true, '自动运行中手动查找必须复用，不重复烧模型');
    assert.equal(manual.view?.runId, view?.runId);

    release();
    assert.equal((await waitTerminal(ev.id)).status, 'ready');
    assert.equal(listActiveFindIds(scope).includes(ev.id), false, '终态后必须从活动集合移除');
  });

  it('查找期间事件关闭：不写引用，汇总说明已关闭', async () => {
    let release = (): void => {};
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let sentTools = false;
    const hanging = async function* (): AsyncGenerator<StreamPart> {
      if (!sentTools) {
        sentTools = true;
        yield {
          type: 'tool_calls',
          calls: NAMES.slice(0, 3).map((name, i) => ({
            id: `close-${i}`,
            name: 'ki_get_module_info',
            arguments: JSON.stringify({ scope, group: GROUP, relation: name }),
          })),
        };
        return;
      }
      await gate;
      yield {
        type: 'content',
        text: JSON.stringify({
          summary: '候选已出',
          candidates: NAMES.slice(0, 3).map((name) => ({ scope, group: GROUP, name, why: '相关' })),
        }),
      };
    };
    installFindAutoTrigger({
      enabled: () => true,
      deps: deps({ llm: { stream: hanging, status: () => okStatus() } }),
    });

    const ev = await createEvent(scope, { title: '关闭竞态验证', typeId: 'et_1' });
    await transitionEvent(scope, { event: ev.id, stage: '已关闭', by: 'user' });
    release();

    const view = await waitTerminal(ev.id);
    assert.equal(view.status, 'ready');
    assert.equal(readRefs(scope, ev.id).length, 0, '已关闭事件不得再加入参考文档');
    assert.match(readLastFind(scope, ev.id)?.summary ?? '', /事件已关闭/);
  });

  it('部分候选已存在：成功项保留，汇总计未加入', async () => {
    let release = (): void => {};
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let markToolStarted = (): void => {};
    const toolStarted = new Promise<void>((resolve) => { markToolStarted = resolve; });
    let sentTools = false;
    const scripted = async function* (): AsyncGenerator<StreamPart> {
      if (!sentTools) {
        sentTools = true;
        yield {
          type: 'tool_calls',
          calls: NAMES.slice(0, 3).map((name, i) => ({
            id: `partial-${i}`,
            name: 'ki_get_module_info',
            arguments: JSON.stringify({ scope, group: GROUP, relation: name }),
          })),
        };
        return;
      }
      await gate;
      yield {
        type: 'content',
        text: JSON.stringify({
          summary: '候选已出',
          candidates: NAMES.slice(0, 3).map((name) => ({ scope, group: GROUP, name, why: '相关' })),
        }),
      };
    };
    let firstTool = true;
    const observedTool: NonNullable<DeepFindDeps['runTool']> = async (name, args) => {
      if (firstTool) {
        firstTool = false;
        markToolStarted();
      }
      return defaultTool(name, args);
    };
    installFindAutoTrigger({
      enabled: () => true,
      deps: deps({ runTool: observedTool, llm: { stream: scripted, status: () => okStatus() } }),
    });

    const ev = await createEvent(scope, { title: '部分已存在验证', typeId: 'et_1' });
    await toolStarted;
    // 模拟查找期间用户/别的入口已加入第一篇：自动加入应跳过它、保留其余
    await addRefs(scope, ev.id, {
      docs: [{ group: GROUP, name: NAMES[0] }],
      addedBy: 'manual',
    });
    release();

    const view = await waitTerminal(ev.id);
    assert.equal(view.status, 'ready');
    assert.equal(readRefs(scope, ev.id).length, 3, '已存在的 1 篇 + 自动加入的 2 篇');
    const summary = readLastFind(scope, ev.id)?.summary ?? '';
    assert.match(summary, /加入 2 篇/);
    assert.match(summary, /已存在 1/);
  });

  it('手动 startEventFind（不传 autoAdd）仍只出候选、不自动加入', async () => {
    const ev = await createEvent(scope, { title: '手动查找验证', typeId: 'et_1' });
    const started = await startEventFind(scope, ev.id, {
      targets: [scope],
      deps: deps({ llm: { stream: autoStream(), status: () => okStatus() } }),
    });
    assert.equal(started.reused, false);

    const view = await waitTerminal(ev.id);
    assert.equal(view.status, 'ready');
    assert.equal(readRefs(scope, ev.id).length, 0, '手动查找不得自动加入');
    assert.equal(readLastFind(scope, ev.id)?.origin, 'manual');
  });
});
