/**
 * find-background.test.ts —— 「AI 查找」后台运行（2026-12-10 · 对齐 AI 分析）
 *
 * 守的是这次改造的四条不变量：
 *   ① 启动即返回（202 → running），进度与终态落 `.find.json`，不依赖请求还活着；
 *   ② 同一事件重复启动 → `reused:true`，不重复烧模型；
 *   ③ 停止 → 终态 `cancelled`，且不写查找总结；
 *   ④ daemon 重启遗留的 `running` → 读取时归一为 `failed (FIND_INTERRUPTED)`；
 *   ⑤ 终态总结由**服务端**写 `.refs.json`（切页/关页都不影响）。
 *
 * 运行：npx jiti test/events/find-background.test.ts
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
import { createEvent } from '../../src/lib/events/event-service.js';
import { readLastFind } from '../../src/lib/events/refs-store.js';
import { resetFindConcurrencyForTest, type DeepFindDeps } from '../../src/lib/events/find-runner.js';
import {
  cancelEventFind,
  getFindView,
  startEventFind,
  type FindServiceDeps,
} from '../../src/lib/events/find-service.js';
import { getFindPath } from '../../src/lib/events/find-store.js';
import { GovernanceError } from '../../src/lib/governance-errors.js';
import type { ChatTurn, LlmStatus, StreamPart } from '../../src/lib/chat/llm-client.js';

const scope = `find-bg-${Date.now()}`;
const GROUP = '部署运维';
const ART = '发布与回滚手册';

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

/** 一轮工具调用 + 一轮候选 JSON（与 find-runner.test.ts 同款脚本） */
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

/** 工具执行器：读正文一律成功，检索返回空（真伪由 deep-find-core 的校验判） */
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

function okStream() {
  return scriptedStream([
    { calls: [{ name: 'ki_get_module_info', args: { scope, group: GROUP, relation: ART } }] },
    { text: JSON.stringify({ summary: '命中一篇', candidates: [{ scope, group: GROUP, name: ART, why: '正文相关' }] }) },
  ]).fn;
}

/** 等待后台 run 收尾（轮询服务端视图，避免依赖内部 Promise） */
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
  seed(ART);
  cfg = {
    dataDir: path.dirname(getKbDir(scope)),
    chatDir: path.join(path.dirname(getKbDir(scope)), 'chat'),
    llm: { baseURL: 'http://localhost', model: 'fake-model', apiKey: 'k' },
  } as KiConfig;
});

beforeEach(() => {
  resetFindConcurrencyForTest();
});

after(() => {
  resetFindConcurrencyForTest();
  const kbDir = getKbDir(scope);
  if (fs.existsSync(kbDir)) fs.rmSync(kbDir, { recursive: true, force: true });
  cleanupTestConfig();
});

describe('① 启动即返回 + 终态落盘', () => {
  it('start → running；后台跑完 → ready，候选与总结都在（总结由服务端写 .refs.json）', async () => {
    const ev = await createEvent(scope, { title: '后台查找验证', typeId: 'et_1' });
    const started = await startEventFind(scope, ev.id, {
      targets: [scope],
      deps: deps({ llm: { stream: okStream(), status: () => okStatus() } }),
    });

    assert.equal(started.reused, false);
    assert.equal(started.view?.status, 'running', '启动接口必须立刻返回 running，不等模型');
    assert.deepEqual(started.view?.steps, []);

    const view = await waitTerminal(ev.id);
    assert.equal(view.status, 'ready');
    assert.equal(view.result?.candidates.length, 1, '候选必须随终态一起可读');
    assert.equal(view.result?.summary, '命中一篇');
    assert.ok(view.summarySavedAt, '总结应由服务端在终态自动落盘');
    assert.equal(readLastFind(scope, ev.id)?.summary, '命中一篇', '切页/关页后仍能从 refs 文件读回总结');

    // 步骤只存一份：视图里的 result.steps 由 getFindView 合并回来
    assert.ok((view.result?.steps?.length ?? 0) > 0, '结果视图必须带完整步骤');
  });

  it('门禁在启动阶段就给出可操作错误（不是等轮询）', async () => {
    const ev = await createEvent(scope, { title: '门禁验证', typeId: 'et_1' });
    await assert.rejects(
      () => startEventFind(scope, ev.id, {
        targets: [scope],
        deps: deps({
          llm: {
            stream: okStream(),
            status: () => ({ ...okStatus(), enabled: false, why: '未配置模型' }),
          },
        }),
      }),
      (e: unknown) => e instanceof GovernanceError && e.code === 'FIND_LLM_UNAVAILABLE',
    );
    assert.equal(getFindView(scope, ev.id), null, '门禁失败不得留下 running 草稿');
  });
});

describe('② 复用与停止', () => {
  it('同一事件并发启动 → 只有一个真正开跑（启动窗口内不双跑）', async () => {
    const ev = await createEvent(scope, { title: '并发启动验证', typeId: 'et_1' });
    let release = (): void => {};
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let started = 0;
    const hanging = async function* (): AsyncGenerator<StreamPart> {
      started += 1;
      await gate;
      yield { type: 'content', text: JSON.stringify({ summary: '并发', candidates: [] }) };
    };

    // 两个请求在同一个 tick 发起：第二个必须命中「启动中」占位，不能各跑一次模型
    const [first, second] = await Promise.all([
      startEventFind(scope, ev.id, {
        targets: [scope],
        deps: deps({ llm: { stream: hanging, status: () => okStatus() } }),
      }),
      startEventFind(scope, ev.id, {
        targets: [scope],
        deps: deps({ llm: { stream: hanging, status: () => okStatus() } }),
      }),
    ]);
    assert.equal(first.reused, false, '先到者应真正启动');
    assert.equal(second.reused, true, '后到者必须复用，不能双跑');
    // 后台任务是 fire-and-forget：等它真正进入模型流再断言次数
    for (let i = 0; i < 100 && started === 0; i += 1) {
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.equal(started, 1, '模型流只能被调用一次');

    release();
    const view = await waitTerminal(ev.id);
    assert.equal(view.status, 'ready');
  });

  it('同一事件重复启动 → reused，不重复烧模型', async () => {
    const ev = await createEvent(scope, { title: '复用验证', typeId: 'et_1' });
    let release = (): void => {};
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const hanging = async function* (): AsyncGenerator<StreamPart> {
      await gate;
      yield { type: 'content', text: JSON.stringify({ summary: '慢查找', candidates: [] }) };
    };

    const first = await startEventFind(scope, ev.id, {
      targets: [scope],
      deps: deps({ llm: { stream: hanging, status: () => okStatus() } }),
    });
    assert.equal(first.reused, false);

    const second = await startEventFind(scope, ev.id, {
      targets: [scope],
      deps: deps({ llm: { stream: okStream(), status: () => okStatus() } }),
    });
    assert.equal(second.reused, true, '在跑时再次启动必须复用');
    assert.equal(second.view?.runId, first.view?.runId, '复用同一 runId');

    release();
    const view = await waitTerminal(ev.id);
    assert.equal(view.status, 'ready');
  });

  it('停止 → cancelled，且不写总结', async () => {
    const ev = await createEvent(scope, { title: '停止验证', typeId: 'et_1' });
    const hanging = async function* (
      _messages: ChatTurn[],
      opts?: { signal?: AbortSignal },
    ): AsyncGenerator<StreamPart> {
      await new Promise<void>((resolve) => {
        if (opts?.signal?.aborted) return resolve();
        opts?.signal?.addEventListener('abort', () => resolve(), { once: true });
      });
    };

    await startEventFind(scope, ev.id, {
      targets: [scope],
      deps: deps({ llm: { stream: hanging, status: () => okStatus() } }),
    });
    assert.equal(cancelEventFind(scope, ev.id), true, '在跑时应能停止');
    assert.equal(cancelEventFind(scope, ev.id), true, '停止是幂等的（按钮可点两次）');

    const view = await waitTerminal(ev.id);
    assert.equal(view.status, 'cancelled');
    assert.equal(view.error?.code, 'FIND_CANCELED');
    assert.equal(readLastFind(scope, ev.id), null, '取消的查找不应写总结');
  });
});

describe('③ 重启僵尸恢复', () => {
  it('旧 bootId 的 running → 读取归一为 failed (FIND_INTERRUPTED)', async () => {
    const ev = await createEvent(scope, { title: '僵尸验证', typeId: 'et_1' });
    const doc = {
      version: 1,
      eventId: ev.id,
      draft: {
        runId: 'find_stale',
        bootId: 'stale-boot',
        status: 'running',
        startedAt: Date.now() - 10_000,
        updatedAt: Date.now() - 10_000,
        steps: [],
      },
      updatedAt: Date.now() - 10_000,
    };
    fs.mkdirSync(path.dirname(getFindPath(scope, ev.id)), { recursive: true });
    fs.writeFileSync(getFindPath(scope, ev.id), JSON.stringify(doc), 'utf-8');

    const view = getFindView(scope, ev.id);
    assert.equal(view?.status, 'failed');
    assert.equal(view?.error?.code, 'FIND_INTERRUPTED');

    // 僵尸态不应阻止重新发起
    const restarted = await startEventFind(scope, ev.id, {
      targets: [scope],
      deps: deps({ llm: { stream: okStream(), status: () => okStatus() } }),
    });
    assert.equal(restarted.reused, false);
    assert.equal((await waitTerminal(ev.id)).status, 'ready');
  });
});
