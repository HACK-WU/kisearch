/**
 * mcp-event-create-wait.test.ts —— `ki_event_create` 等待自动查找与 find 块（REQ-20261222-003 · S-03）
 *
 * 守十件：
 *   ① 自动查找开启 → 等待本轮终态，find.status='ready' 带 addedRefs（仅来自 autoAdded，不混入创建入参 refs）与 summary；
 *   ② summary 优先 result.summary，缺省回退 lastFind.summary；summarySaveError 透传；
 *   ③ 等待超时（timeout）→ 正常 payload、isError 未置、find.status='running'；
 *   ④ 查找 failed / cancelled → 对应 find；
 *   ⑤ 等待期间事件被关闭 → find.status='ready' + 已关闭汇总；
 *   ⑥ autoRun=false → find.status='skipped' & reason='disabled' 且不调用等待；
 *   ⑦ 启动门禁失败 → find.status='failed' 带启动错误与 lastFind 失败汇总；
 *   ⑧ missing（事件删除 / 状态丢失）→ find.status='failed' + FIND_STATE_LOST + 固定 message；
 *   ⑨ 工具超时计算：剩余预算 = find.timeoutMs + 20s - 创建耗时；remaining<=0 直接 running 且不调用等待；
 *   ⑩ 客户端 signal 中止（extra.signal）→ 等待收到 abort、工具返回 running、后台未取消；
 *   ⑪ 入参 waitFind=false / 全局 waitOnCreate=false → find.status='pending' 且不调用等待，后台查找继续；
 *   ⑫ 自动触发关闭 + waitFind=false → 仍 skipped/disabled（不冒充 pending）。
 *
 * 运行：env -u NODE_OPTIONS -u BASH_ENV npx jiti test/mcp-event-create-wait.test.ts
 */

import { after, afterEach, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { registerTestScope, cleanupTestConfig } from './test-config.js';
import { initScope } from '../src/lib/store.js';
import { getKbDir } from '../src/lib/scope.js';
import { loadGroupCache, writeGroupCache } from '../src/lib/group-cache.js';
import type { Relation } from '../src/lib/scoring.js';
import type { KiConfig } from '../src/lib/config.js';
import { defaultFindConfig } from '../src/lib/chat/prompt-config.js';
import { createEventWithBinding } from '../src/lib/events/event-service.js';
import { readRefs } from '../src/lib/events/refs-store.js';
import { cancelEventFind, getFindView } from '../src/lib/events/find-service.js';
import { installFindAutoTrigger, resetFindAutoTrigger } from '../src/lib/events/find-auto.js';
import { resetFindConcurrencyForTest, type DeepFindDeps } from '../src/lib/events/find-runner.js';
import {
  registerEventCreateTool,
  type EventCreateToolDeps,
} from '../src/lib/mcp-tools/event-create.js';
import type { ChatTurn, LlmStatus, StreamPart } from '../src/lib/chat/llm-client.js';
import type { FindWaitOutcome } from '../src/lib/events/find-service.js';

const scope = `mcp-create-wait-${Date.now()}`;
const GROUP = '等待上下文组';
const AUTO_A = '自动加入文档A';
const AUTO_B = '自动加入文档B';
const INIT_REF = '创建入参参考文档';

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

/** 一轮读正文 + 一轮候选（自动加入 A / B） */
function autoStream(): () => AsyncGenerator<StreamPart> {
  let turn = 0;
  return async function* (): AsyncGenerator<StreamPart> {
    turn += 1;
    if (turn === 1) {
      yield {
        type: 'tool_calls',
        calls: [AUTO_A, AUTO_B].map((name, i) => ({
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
        summary: '模型总结：这两篇与问题相关',
        uncertainties: ['是否与网关超时有关需人工确认'],
        candidates: [AUTO_A, AUTO_B].map((name) => ({ scope, group: GROUP, name, why: '正文相关' })),
      }),
    };
  };
}

function hangingStream(gate: Promise<void>): () => AsyncGenerator<StreamPart> {
  return async function* (): AsyncGenerator<StreamPart> {
    await gate;
    yield { type: 'content', text: JSON.stringify({ summary: '慢查找', candidates: [] }) };
  };
}

function makeServer(deps?: EventCreateToolDeps): {
  call: (args: Record<string, unknown>, extra?: { signal?: AbortSignal }) => Promise<{ isError?: boolean; content: Array<{ type: string; text: string }> }>;
} {
  const server = new McpServer({ name: 'ki-event-create-wait-test', version: '0.0.0' });
  registerEventCreateTool(server, null, deps);
  const tools = (server as unknown as {
    _registeredTools: Record<string, { handler: (args: unknown, extra: unknown) => Promise<{ isError?: boolean; content: Array<{ type: string; text: string }> }> }>;
  })._registeredTools;
  return {
    call: (args, extra) => tools['ki_event_create']!.handler(args, { signal: extra?.signal ?? new AbortController().signal }),
  };
}

function parse(res: { content: Array<{ type: string; text: string }> }): Record<string, any> {
  return JSON.parse(res.content[0]!.text) as Record<string, any>;
}

function fakeFindConfig(over: Partial<ReturnType<typeof defaultFindConfig>> = {}) {
  return { ...defaultFindConfig(), ...over };
}

/** 挂起流闸门：每个用例结束由 afterEach 统一释放，避免遗留未收尾的 activeRuns */
const pendingReleases: Array<() => void> = [];
function deferred(): { gate: Promise<void>; release: () => void } {
  let release = (): void => {};
  const gate = new Promise<void>((resolve) => {
    release = () => resolve();
  });
  pendingReleases.push(release);
  return { gate, release };
}

before(() => {
  process.env.KI_DISABLE_AUTO_CONSUME = '1';
  registerTestScope(scope);
  initScope(scope);
  seed(AUTO_A);
  seed(AUTO_B);
  seed(INIT_REF);
  cfg = {
    dataDir: path.dirname(getKbDir(scope)),
    chatDir: path.join(path.dirname(getKbDir(scope)), 'chat'),
    llm: { baseURL: 'http://localhost', model: 'fake-model', apiKey: 'k' },
  } as KiConfig;
});

afterEach(async () => {
  // 先放行挂起流（等待超时 / signal 中止 / 预算耗尽等用例留下的后台查找），
  // 再取消任何仍在运行的查找，避免 activeRuns 残留污染后续用例
  while (pendingReleases.length > 0) pendingReleases.pop()!();
  const { listActiveFindIds } = await import('../src/lib/events/find-service.js');
  for (const id of listActiveFindIds(scope)) {
    cancelEventFind(scope, id);
  }
  await new Promise((r) => setTimeout(r, 30));
  resetFindAutoTrigger();
  resetFindConcurrencyForTest();
});

after(async () => {
  resetFindAutoTrigger();
  const { waitForConsume } = await import('../src/lib/visibility-queue.js');
  await Promise.race([
    waitForConsume(scope).catch(() => null),
    new Promise((resolve) => setTimeout(resolve, 3000)),
  ]);
  const { closeEngine } = await import('../src/lib/vector-client.js');
  await closeEngine().catch(() => undefined);
  const kbDir = getKbDir(scope);
  if (fs.existsSync(kbDir)) fs.rmSync(kbDir, { recursive: true, force: true });
  cleanupTestConfig();
});

function installRealAuto(stream: () => AsyncGenerator<StreamPart>, status = okStatus): void {
  installFindAutoTrigger({
    enabled: () => true,
    deps: { kiConfig: cfg, runTool: defaultTool, llm: { stream, status: () => status() } },
  });
}

describe('① ready：自动加入清单与总结', () => {
  it('等待终态 → find.status=ready；addedRefs 仅来自 autoAdded（不混入创建入参 refs）；summary 含自动加入汇总 + 模型总结', async () => {
    const { call } = makeServer({ loadKiConfig: () => cfg });
    // 先装真实钩子，再调工具
    installRealAuto(autoStream());
    const res = await call({
      scope,
      title: '等待自动查找 ready',
      type: 'bug 排查',
      refs: [{ group: GROUP, name: INIT_REF }],
    });
    assert.equal(res.isError, undefined);
    const body = parse(res);
    assert.equal(body.find.status, 'ready');
    assert.equal(body.find.addedRefs.length, 2, '只应列出本轮自动加入的 2 篇');
    assert.deepEqual(
      body.find.addedRefs.map((r: { group: string; name: string }) => `${r.group}/${r.name}`).sort(),
      [`${GROUP}/${AUTO_A}`, `${GROUP}/${AUTO_B}`].sort(),
    );
    for (const r of body.find.addedRefs as Array<{ scope: string }>) {
      assert.equal(r.scope, scope, 'addedRefs 应带来源库三元组');
    }
    assert.equal(body.find.addedRefs.some((r: { name: string }) => r.name === INIT_REF), false, '创建入参 refs 不得混入 addedRefs');
    assert.match(body.find.summary, /^自动查找完成：加入 2 篇/);
    assert.match(body.find.summary, /模型总结：这两篇与问题相关/);
    assert.deepEqual(body.find.uncertainties, ['是否与网关超时有关需人工确认']);
    assert.match(body.hint, /自动查找已完成，参考文档与总结见 find 字段/);
    // 参考文档确实落盘（0 条自动 + 1 条创建入参 = 3 条）
    assert.equal(readRefs(scope, body.event.id).length, 3);
  });

  it('summary 优先 result.summary；summarySaveError 透传；partial 只取 timeout/budget', async () => {
    let capturedEventId = '';
    const waitEventFind: NonNullable<EventCreateToolDeps['waitEventFind']> = async (_s, eventId) => {
      capturedEventId = eventId;
      return {
        kind: 'terminal',
        view: {
          runId: 'find_fake',
          status: 'ready',
          startedAt: 1,
          updatedAt: 2,
          steps: [],
          summarySaveError: '磁盘只读',
          result: {
            candidates: [],
            steps: [],
            excluded: { associated: [], added: [] },
            total: 0,
            durationMs: 10,
            query: 'q',
            summary: '模型完整总结（未截断）',
            partial: { reason: 'timeout', usedRounds: 2, usedCalls: 5 },
            uncertainties: ['U1'],
            autoAdded: [`${scope}\u0000${GROUP}\u0000${AUTO_A}`, 'bad-key'],
          },
        },
      };
    };
    const { call } = makeServer({
      loadKiConfig: () => cfg,
      findConfig: fakeFindConfig(),
      waitEventFind,
    });
    installRealAuto(autoStream());
    const res = await call({ scope, title: 'summary/partial 透传', type: 'bug 排查' });
    const body = parse(res);
    assert.equal(body.find.status, 'ready');
    assert.equal(body.find.summary, '模型完整总结（未截断）', '优先 result.summary');
    assert.equal(body.find.summarySaveError, '磁盘只读');
    assert.deepEqual(body.find.partial, { reason: 'timeout', usedRounds: 2, usedCalls: 5 });
    assert.equal(body.find.addedRefs.length, 1, '非法 autoAdded 键应跳过');
    assert.equal(capturedEventId, body.event.id);
    assert.match(body.hint, /结果为超时前的部分结果/);
  });
});

describe('①b 补充覆盖：跨库 addedRefs / 回退 summary / cancelled 映射 / cap 取 min', () => {
  it('addedRefs 支持跨库 scope 三元组（otherScope\\0group\\0name）', async () => {
    const waitEventFind: NonNullable<EventCreateToolDeps['waitEventFind']> = async () => ({
      kind: 'terminal',
      view: {
        runId: 'find_cross',
        status: 'ready',
        startedAt: 1,
        updatedAt: 2,
        steps: [],
        result: {
          candidates: [],
          steps: [],
          excluded: { associated: [], added: [] },
          total: 0,
          durationMs: 1,
          query: 'q',
          summary: '跨库总结',
          autoAdded: [`other-scope\u0000${GROUP}\u0000${AUTO_A}`],
        },
      },
    });
    installRealAuto(autoStream());
    const { call } = makeServer({ loadKiConfig: () => cfg, findConfig: fakeFindConfig(), waitEventFind });
    const body = parse(await call({ scope, title: '跨库 addedRefs', type: 'bug 排查' }));
    assert.deepEqual(body.find.addedRefs, [{ scope: 'other-scope', group: GROUP, name: AUTO_A }]);
  });

  it('result.summary 缺失时回退 lastFind.summary', async () => {
    let release = (): void => {};
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const summaryStream = async function* (): AsyncGenerator<StreamPart> {
      await gate;
      yield { type: 'content', text: JSON.stringify({ summary: '模型无候选总结', candidates: [] }) };
    };
    installRealAuto(summaryStream);
    const waitEventFind: NonNullable<EventCreateToolDeps['waitEventFind']> = async (_s, eventId) => {
      const real = await import('../src/lib/events/find-service.js').then((m) =>
        m.waitEventFindTerminal(scope, eventId, { timeoutMs: 5_000, pollIntervalMs: 20 }),
      );
      assert.equal(real.kind, 'terminal');
      const view = (real as { kind: 'terminal'; view: Parameters<typeof JSON.parse>[0] }).view;
      // 模拟旧版 .find.json：result 无 summary（但 lastFind 已由服务端写入）
      const legacy = { ...view, result: { ...view.result, summary: undefined } };
      delete legacy.result.summary;
      return { kind: 'terminal', view: legacy };
    };
    const { call } = makeServer({ loadKiConfig: () => cfg, findConfig: fakeFindConfig(), waitEventFind });
    setTimeout(() => release(), 60);
    const body = parse(await call({ scope, title: 'summary 回退 lastFind', type: 'bug 排查' }));
    assert.equal(body.find.status, 'ready');
    assert.match(body.find.summary ?? '', /^自动查找完成：没有找到可加入的文档；模型无候选总结/);
  });

  it('查找 cancelled → find.status=cancelled + error + hint', async () => {
    const waitEventFind: NonNullable<EventCreateToolDeps['waitEventFind']> = async () => ({
      kind: 'terminal',
      view: {
        runId: 'find_cancel',
        status: 'cancelled',
        startedAt: 1,
        updatedAt: 2,
        steps: [],
        error: { code: 'FIND_CANCELED', message: '查找已被中止' },
      },
    });
    installRealAuto(autoStream());
    const { call } = makeServer({ loadKiConfig: () => cfg, findConfig: fakeFindConfig(), waitEventFind });
    const body = parse(await call({ scope, title: '查找已取消', type: 'bug 排查' }));
    assert.equal(body.find.status, 'cancelled');
    assert.deepEqual(body.find.error, { code: 'FIND_CANCELED', message: '查找已被中止' });
    assert.match(body.hint, /自动查找已停止/);
  });

  it('cap 更小时工具超时取 min：find 60s + cap 15s → 等待收到 35s', async () => {
    const observed: number[] = [];
    const waitEventFind: NonNullable<EventCreateToolDeps['waitEventFind']> = async (_s, _e, opts) => {
      observed.push(opts.timeoutMs);
      return {
        kind: 'terminal',
        view: {
          runId: 'r', status: 'ready', startedAt: 1, updatedAt: 2, steps: [],
          result: { candidates: [], steps: [], excluded: { associated: [], added: [] }, total: 0, durationMs: 1, query: '', summary: 'ok', autoAdded: [] },
        },
      };
    };
    installRealAuto(autoStream());
    const { call } = makeServer({
      loadKiConfig: () => cfg,
      findConfig: fakeFindConfig({ timeoutMs: 60_000 }),
      cap: { hardTimeoutMs: 15_000 },
      waitEventFind,
    });
    const body = parse(await call({ scope, title: 'cap 取 min', type: 'bug 排查' }));
    assert.equal(body.find.status, 'ready');
    assert.ok(typeof observed[0] === 'number', '等待入口应收到 timeoutMs');
    assert.equal(Math.min(observed[0]!, 35_000), observed[0], '剩余预算不得超过 min(60s, 15s) + 20s = 35s');
    assert.ok(observed[0]! > 34_000, `应接近 35s（实际 ${observed[0]}，扣除创建耗时）`);
  });
});

describe('② 等待边界：timeout / failed / cancelled / missing', () => {
  it('等待 timeout → 正常 payload、isError 未置、find.status=running', async () => {
    let waitCalls = 0;
    const waitEventFind = async (): Promise<FindWaitOutcome> => {
      waitCalls += 1;
      return { kind: 'timeout', view: null };
    };
    const { gate } = deferred();
    installRealAuto(hangingStream(gate));
    const { call } = makeServer({ loadKiConfig: () => cfg, findConfig: fakeFindConfig(), waitEventFind });
    const res = await call({ scope, title: '等待超时', type: 'bug 排查' });
    assert.equal(res.isError, undefined, '等待超时不得变成 isError');
    const body = parse(res);
    assert.equal(body.find.status, 'running');
    assert.equal(waitCalls, 1);
    assert.match(body.hint, /等待自动查找到达上限，查找仍在后台进行/);
    // 后台查找仍在跑，不取消
    assert.equal(getFindView(scope, body.event.id)?.status, 'running');
  });

  it('等待 missing → find.status=failed + FIND_STATE_LOST + 固定 message', async () => {
    const waitEventFind = async (): Promise<FindWaitOutcome> => ({ kind: 'missing' });
    installRealAuto(autoStream());
    const { call } = makeServer({ loadKiConfig: () => cfg, findConfig: fakeFindConfig(), waitEventFind });
    const res = await call({ scope, title: '等待状态丢失', type: 'bug 排查' });
    assert.equal(res.isError, undefined);
    const body = parse(res);
    assert.equal(body.find.status, 'failed');
    assert.equal(body.find.error.code, 'FIND_STATE_LOST');
    assert.equal(body.find.error.message, '查找状态文件已丢失或事件已被删除，无法读取本轮结果；请确认事件是否存在或稍后重试');
    assert.match(body.hint, /未能读取本轮自动查找结果/);
  });

  it('查找 failed → find.status=failed + error + summary（lastFind 失败汇总）', async () => {
    let release = (): void => {};
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const failingStream = async function* (): AsyncGenerator<StreamPart> {
      await gate;
      throw new Error('上游挂了');
    };
    installRealAuto(failingStream);
    const { call } = makeServer({ loadKiConfig: () => cfg, findConfig: fakeFindConfig() });
    const pending = call({ scope, title: '查找执行失败', type: 'bug 排查' });
    setTimeout(() => release(), 60);
    const res = await pending;
    const body = parse(res);
    assert.equal(body.find.status, 'failed');
    assert.equal(body.find.error.message.includes('上游挂了'), true);
    assert.match(body.find.summary ?? '', /^自动查找失败：/);
    assert.match(body.hint, /自动查找未完成/);
  });

  it('启动门禁失败 → 立即返回 find.status=failed，不调用等待', async () => {
    let waitCalls = 0;
    const waitEventFind = async (): Promise<FindWaitOutcome> => {
      waitCalls += 1;
      return { kind: 'timeout', view: null };
    };
    installRealAuto(autoStream(), () => ({ ...okStatus(), enabled: false, reason: '未配置模型' }));
    const { call } = makeServer({ loadKiConfig: () => cfg, findConfig: fakeFindConfig(), waitEventFind });
    const res = await call({ scope, title: '启动门禁失败', type: 'bug 排查' });
    const body = parse(res);
    assert.equal(body.find.status, 'failed');
    assert.equal(body.find.error.code, 'FIND_LLM_UNAVAILABLE');
    assert.match(body.find.summary ?? '', /^自动查找失败：/);
    assert.equal(waitCalls, 0, '启动失败不得调用等待');
  });

  it('等待期间事件被关闭 → find.status=ready + 已关闭汇总', async () => {
    let release = (): void => {};
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let sentTools = false;
    const scripted = async function* (): AsyncGenerator<StreamPart> {
      if (!sentTools) {
        sentTools = true;
        yield {
          type: 'tool_calls',
          calls: [{ id: 'c0', name: 'ki_get_module_info', arguments: JSON.stringify({ scope, group: GROUP, relation: AUTO_A }) }],
        };
        return;
      }
      await gate;
      yield { type: 'content', text: JSON.stringify({ summary: '候选', candidates: [{ scope, group: GROUP, name: AUTO_A, why: '相关' }] }) };
    };
    installRealAuto(scripted);
    const { call } = makeServer({ loadKiConfig: () => cfg, findConfig: fakeFindConfig() });
    const pending = call({ scope, title: '等待期间关闭', type: 'bug 排查' }, { signal: new AbortController().signal });
    // 等事件落盘后再关闭（轮询最多 2s，避免固定 sleep 在慢机抖动）
    const { listEvents, transitionEvent } = await import('../src/lib/events/event-service.js');
    let created: ReturnType<typeof listEvents>['items'][number] | undefined;
    for (let i = 0; i < 100; i += 1) {
      created = listEvents(scope).items.find((e) => e.event.title === '等待期间关闭');
      if (created) break;
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.ok(created, '事件应已落盘');
    await transitionEvent(scope, { event: created.event.id, stage: '已关闭', by: 'user' });
    release();
    const body = parse(await pending);
    assert.equal(body.find.status, 'ready');
    assert.match(body.find.summary ?? '', /事件已关闭/);
  });
});

describe('③ skipped 与超时预算', () => {
  it('autoRun=false → find.status=skipped & reason=disabled，且不调用等待', async () => {
    let waitCalls = 0;
    const waitEventFind = async (): Promise<FindWaitOutcome> => {
      waitCalls += 1;
      return { kind: 'timeout', view: null };
    };
    installFindAutoTrigger({ enabled: () => false, deps: { kiConfig: cfg } });
    const { call } = makeServer({ loadKiConfig: () => cfg, findConfig: fakeFindConfig(), waitEventFind });
    const res = await call({ scope, title: '开关关闭', type: 'bug 排查' });
    const body = parse(res);
    assert.deepEqual(body.find, { status: 'skipped', reason: 'disabled' });
    assert.equal(waitCalls, 0);
    assert.match(body.hint, /自动查找已关闭/);
  });

  it('LLM 未配置（磁盘 autoRun 仍开）→ skipped/llm-not-ready：不被 isValidAutoFindTrigger 改写成 failed、不空等、提示模型未配置而非已关闭', async () => {
    let waitCalls = 0;
    const waitEventFind = async (): Promise<FindWaitOutcome> => {
      waitCalls += 1;
      return { kind: 'timeout', view: null };
    };
    installFindAutoTrigger({ enabled: () => true, llmReady: () => false, deps: { kiConfig: cfg } });
    const { call } = makeServer({ loadKiConfig: () => cfg, findConfig: fakeFindConfig(), waitEventFind });
    const res = await call({ scope, title: '未配模型', type: 'bug 排查' });
    const body = parse(res);
    assert.deepEqual(body.find, { status: 'skipped', reason: 'llm-not-ready' }, 'isValidAutoFindTrigger 必须放行 llm-not-ready，不得改写为 failed');
    assert.equal(waitCalls, 0, '未启动查找绝不进入等待分支（即使 waitFind 默认 true）');
    assert.match(body.hint, /未配置 LLM 模型/);
    assert.doesNotMatch(body.hint, /自动查找已关闭/);
  });

  it('未装钩子 → skipped/not-installed 且不调用等待', async () => {
    let waitCalls = 0;
    const waitEventFind = async (): Promise<FindWaitOutcome> => {
      waitCalls += 1;
      return { kind: 'timeout', view: null };
    };
    const { call } = makeServer({ loadKiConfig: () => cfg, findConfig: fakeFindConfig(), waitEventFind });
    const res = await call({ scope, title: '未装钩子', type: 'bug 排查' });
    const body = parse(res);
    assert.deepEqual(body.find, { status: 'skipped', reason: 'not-installed' });
    assert.equal(waitCalls, 0);
    assert.match(body.hint, /服务未启用自动查找/);
  });

  it('工具超时 = find.timeoutMs + 20s，等待收到扣除创建耗时后的剩余预算（find.timeoutMs=10s）', async () => {
    const observed: number[] = [];
    let clock = 1_000_000;
    const nowFn = (): number => clock;
    const waitEventFind = async (_s: string, _e: string, opts: { timeoutMs: number }): Promise<FindWaitOutcome> => {
      observed.push(opts.timeoutMs);
      clock += 500; // 模拟等待本身耗时（随后返回终态）
      return { kind: 'terminal', view: { runId: 'r', status: 'ready', startedAt: 1, updatedAt: 2, steps: [], result: { candidates: [], steps: [], excluded: { associated: [], added: [] }, total: 0, durationMs: 1, query: '', summary: 'ok', autoAdded: [] } } };
    };
    const { call } = makeServer({
      loadKiConfig: () => cfg,
      findConfig: fakeFindConfig({ timeoutMs: 10_000 }),
      cap: { hardTimeoutMs: 300_000 },
      waitEventFind,
      nowFn,
    });
    installRealAuto(autoStream());
    const res = await call({ scope, title: '预算计算', type: 'bug 排查' });
    const body = parse(res);
    assert.equal(body.find.status, 'ready');
    assert.equal(observed.length, 1);
    assert.equal(observed[0], 30_000, 'find.timeoutMs 10s + 20s = 30s（且此时尚未经过等待耗时）');
  });

  it('创建耗时超过总预算（remaining<=0）→ 直接返回 running 且不调用等待', async () => {
    let waitCalls = 0;
    const waitEventFind = async (): Promise<FindWaitOutcome> => {
      waitCalls += 1;
      return { kind: 'timeout', view: null };
    };
    const { gate } = deferred();
    installRealAuto(hangingStream(gate));
    // nowFn 首次取 startedAt=0，后续取 40_000 → 创建后已超过 10s+20s 总预算
    let n = 0;
    const slowNow = (): number => {
      n += 1;
      return n === 1 ? 0 : 40_000;
    };
    const { call } = makeServer({
      loadKiConfig: () => cfg,
      findConfig: fakeFindConfig({ timeoutMs: 10_000 }),
      cap: { hardTimeoutMs: 300_000 },
      waitEventFind,
      nowFn: slowNow,
    });
    const res = await call({ scope, title: '预算耗尽', type: 'bug 排查' });
    assert.equal(res.isError, undefined);
    const body = parse(res);
    assert.equal(body.find.status, 'running');
    assert.equal(waitCalls, 0, '剩余预算 ≤0 不得调用等待');
  });

  it('入参 waitFind=false → find.status=pending 且不调用等待，后台查找继续', async () => {
    let waitCalls = 0;
    const waitEventFind = async (): Promise<FindWaitOutcome> => {
      waitCalls += 1;
      return { kind: 'timeout', view: null };
    };
    const { gate } = deferred();
    installRealAuto(hangingStream(gate));
    const { call } = makeServer({ loadKiConfig: () => cfg, findConfig: fakeFindConfig(), waitEventFind });
    const res = await call({ scope, title: '入参不等待', type: 'bug 排查', waitFind: false });
    assert.equal(res.isError, undefined);
    const body = parse(res);
    assert.deepEqual(body.find, { status: 'pending' });
    assert.equal(waitCalls, 0, 'waitFind=false 不得调用等待');
    assert.match(body.hint, /本次未等待结果/);
    assert.equal(getFindView(scope, body.event.id)?.status, 'running', '后台查找不得被取消');
  });

  it('全局 waitOnCreate=false → 即使入参 waitFind=true 也不等待（全局开关为主）', async () => {
    let waitCalls = 0;
    const waitEventFind = async (): Promise<FindWaitOutcome> => {
      waitCalls += 1;
      return { kind: 'timeout', view: null };
    };
    const { gate } = deferred();
    installRealAuto(hangingStream(gate));
    const { call } = makeServer({
      loadKiConfig: () => cfg,
      findConfig: fakeFindConfig({ waitOnCreate: false }),
      waitEventFind,
    });
    const res = await call({ scope, title: '全局关闭', type: 'bug 排查', waitFind: true });
    assert.equal(res.isError, undefined);
    const body = parse(res);
    assert.deepEqual(body.find, { status: 'pending' });
    assert.equal(waitCalls, 0, '全局关闭时入参 true 不得重新打开等待');
  });

  it('自动触发关闭 + 入参 waitFind=false → 仍返回 skipped/disabled（未启动就不冒充 pending）', async () => {
    let waitCalls = 0;
    const waitEventFind = async (): Promise<FindWaitOutcome> => {
      waitCalls += 1;
      return { kind: 'timeout', view: null };
    };
    installFindAutoTrigger({ enabled: () => false, deps: { kiConfig: cfg } });
    const { call } = makeServer({ loadKiConfig: () => cfg, findConfig: fakeFindConfig(), waitEventFind });
    const res = await call({ scope, title: '触发关且不等待', type: 'bug 排查', waitFind: false });
    const body = parse(res);
    assert.deepEqual(body.find, { status: 'skipped', reason: 'disabled' });
    assert.equal(waitCalls, 0);
  });
});

describe('④ 客户端 signal 中止', () => {
  it('extra.signal abort → 等待收到中止并返回 running；后台查找未被取消', async () => {
    let seenSignal: AbortSignal | undefined;
    const waitEventFind = async (
      _s: string,
      _e: string,
      opts: { signal?: AbortSignal },
    ): Promise<FindWaitOutcome> => {
      seenSignal = opts.signal;
      await new Promise<void>((resolve) => {
        if (opts.signal?.aborted) return resolve();
        opts.signal?.addEventListener('abort', () => resolve(), { once: true });
      });
      return { kind: 'timeout', view: null };
    };
    const { gate } = deferred();
    installRealAuto(hangingStream(gate));
    const { call } = makeServer({ loadKiConfig: () => cfg, findConfig: fakeFindConfig(), waitEventFind });
    const ac = new AbortController();
    const pending = call({ scope, title: '客户端中止', type: 'bug 排查' }, { signal: ac.signal });
    await new Promise((r) => setTimeout(r, 40));
    ac.abort();
    const res = await pending;
    assert.equal(res.isError, undefined);
    const body = parse(res);
    assert.equal(body.find.status, 'running');
    assert.ok(seenSignal, '等待入口应收到 extra.signal');
    assert.equal(seenSignal?.aborted, true);
    assert.equal(getFindView(scope, body.event.id)?.status, 'running', '客户端断开不得取消后台查找');
  });
});

it('Codex MCP 元数据只按 threadId 对齐，绑定失败不改变事件创建结果', async () => {
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
  const { InMemoryTransport } = await import('@modelcontextprotocol/sdk/inMemory.js');
  const server = new McpServer({ name: 'test-ki', version: '1' });
  const calls: unknown[] = [];
  registerEventCreateTool(server, null, {
    findConfig: fakeFindConfig({ autoRun: false }),
    async linkOrigin(input) {
      calls.push(input);
      if (calls.length > 1) throw new Error('not exposed');
      return 'linked';
    },
  });
  const client = new Client({ name: 'test-host', version: '1' });
  const [left, right] = InMemoryTransport.createLinkedPair();
  await server.connect(right);
  await client.connect(left);
  try {
    const create = async (_meta: Record<string, string>) => {
      const result = await client.callTool({
        name: 'ki_event_create', arguments: { scope, type: 'bug 排查', title: 'Codex 线程验证', waitFind: false }, _meta,
      });
      assert.ok(!result.isError);
      return JSON.parse((result.content as {text: string}[])[0]!.text);
    };
    const origin = { threadId: 'thread-a', sessionId: 'root' };
    const linked = await create(origin);
    assert.equal(linked.sessionLink, 'linked');
    assert.deepEqual(calls, [{scope, eventId: linked.event.id, origin}]);
    assert.equal((await create({sessionId:'root'})).sessionLink, undefined);
    assert.equal((await create({threadId:'bad id'})).sessionLink, undefined);
    assert.equal((await create({threadId:'thread-b'})).sessionLink, 'failed');
    assert.equal(calls.length, 2);
  } finally {
    await client.close();
    await server.close();
  }
});
