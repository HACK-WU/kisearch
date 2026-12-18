/**
 * sink-service.test.ts —— AI 沉淀骨架（B2 · S-01）的服务层行为
 *
 * 覆盖（都是后续 S-03/S-04/S-05 直接依赖的语义）：
 *   · 决策 sink / skip 两种正常收尾，`metrics` 落盘
 *   · 输出协议两条硬规则：sink 没写成功 → SINK_WIKI_MISSING；skip 却有 create → SINK_DECISION_MISMATCH
 *   · 非法 JSON 重试一次仍失败 → SINK_OUTPUT_INVALID
 *   · 单飞：在跑/排队时再次启动 → reused=true
 *   · 覆盖保护：已有 ready 且未 forceOverwrite → SINK_FORCE_CONFIRM_REQUIRED
 *   · 无可用 wiki 回写 → SINK_SCOPE_NOT_WRITABLE
 *   · 取消幂等：没在跑 → false
 *
 * 隔离：test-config 的临时配置 + 每个 scope 独立 wiki 目录。
 * 运行：env -u NODE_OPTIONS -u BASH_ENV npx jiti test/events/sink-service.test.ts
 */

import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { registerTestScope, cleanupTestConfig } from '../test-config.js';
import { initScope } from '../../src/lib/store.js';
import { getKbDir } from '../../src/lib/scope.js';
import { loadGroupCache, writeGroupCache } from '../../src/lib/group-cache.js';
import { loadConfig, setScopeWikiSyncInConfigFile, resetConfigCache, type KiConfig } from '../../src/lib/config.js';
import { createEvent, transitionEvent } from '../../src/lib/events/event-service.js';
import { listTypes } from '../../src/lib/events/type-service.js';
import { cancelSinkRun, getSinkDoc, listActiveSinkIds, listFinishedSinks, startSinkRun } from '../../src/lib/events/sink-service.js';
import {
  normalizeSinkExtraPrompt,
  SINK_EXTRA_PROMPT_MAX_CHARS,
  buildSinkOutputTail,
  validateSinkOutput,
  type SinkRunnerDeps,
} from '../../src/lib/events/sink-runner.js';
import type { ChatTurn, LlmStreamPart, StreamChatOptions } from '../../src/lib/chat/llm-client.js';

/*
 * 本用例会走「自动建 sink 库」分支，因而会写 `prompt-config.json`（关联链接）。
 * test-config 的 dataDir 是仓库 `kb/`，chatDir 推导为仓库 `chat/` —— 跑完必须清掉，
 * 否则会在工作区留下未跟踪的 `chat/prompt-config.json`（实测踩过一次）。
 */
const REPO_CHAT_DIR = path.resolve(import.meta.dirname, '..', '..', 'chat');
const repoChatExistedBefore = fs.existsSync(REPO_CHAT_DIR);

const scope = `sink-svc-${Date.now()}`;
const noWikiScope = `${scope}-nowiki`;
let tmpDir = '';
let wikiDir = '';

const okLlmStatus = () => ({
  enabled: true,
  reason: null,
  supportsImages: false,
  supportsTools: true,
  ackRequired: false,
  model: 'test-model',
  baseURL: 'http://localhost',
  contextChars: 1_000_000,
  maxToolRounds: Infinity,
  askMaxRounds: 6,
  askSessionTtlMs: 600_000,
});

/** 造一个「只回 content，不调用工具」的流：`texts` 按调用次序取，越界复用最后一个 */
function contentStream(texts: string[], seen?: { count: number }): typeof import('../../src/lib/chat/llm-client.js').streamChat {
  let i = 0;
  return async function* (_messages: ChatTurn[], _opts?: StreamChatOptions): AsyncGenerator<LlmStreamPart> {
    const text = texts[Math.min(i, texts.length - 1)]!;
    i += 1;
    if (seen) seen.count = i;
    yield { type: 'content', text };
    yield { type: 'usage', promptTokens: 11, completionTokens: 3 };
  };
}

function depsWith(texts: string[], seen?: { count: number }): SinkRunnerDeps {
  return {
    loadConfigFn: () => loadConfig(),
    resolveLlmStatusFn: okLlmStatus,
    streamChatFn: contentStream(texts, seen),
  };
}

type StreamFn = typeof import('../../src/lib/chat/llm-client.js').streamChat;

function depsWithStream(stream: StreamFn): SinkRunnerDeps {
  return {
    loadConfigFn: () => loadConfig(),
    resolveLlmStatusFn: okLlmStatus,
    streamChatFn: stream,
  };
}

/** 按脚本回放 content / tool_calls；记录每次请求的工具数与消息快照（收口测试用） */
function scriptedStream(
  script: Array<
    | { type: 'content'; text: string }
    | { type: 'tool_calls'; calls: Array<{ id: string; name: string; arguments: string }> }
  >,
  seen?: { count: number; tools: number[]; messages: ChatTurn[][] },
): StreamFn {
  let i = 0;
  return async function* (messages: ChatTurn[], opts?: StreamChatOptions): AsyncGenerator<LlmStreamPart> {
    const step = script[Math.min(i, script.length - 1)]!;
    i += 1;
    if (seen) {
      seen.count = i;
      seen.tools.push(opts?.tools?.length ?? 0);
      seen.messages.push(messages.map((m) => ({ ...m })));
    }
    if (step.type === 'tool_calls') {
      yield { type: 'tool_calls', calls: step.calls };
    } else {
      yield { type: 'content', text: step.text };
    }
    yield { type: 'usage', promptTokens: 11, completionTokens: 3 };
  };
}

const SINK_OK = JSON.stringify({
  decision: 'sink',
  confidence: 0.8,
  reason: '有可复用根因',
  summary: '登录超时的根因是 token 缺失未兜底',
  wiki: { group: '事件沉淀/故障', name: '登录超时', written: true },
  changes: [{ scope, group: '事件沉淀/故障', name: '登录超时', action: 'create', reason: '事件结论' }],
  pendingDeletions: [],
});

async function waitSettled(eventId: string, timeoutMs = 4000, targetScope = scope) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    const doc = getSinkDoc(targetScope, eventId);
    if (doc && doc.status !== 'queued' && doc.status !== 'running') return doc;
    await new Promise<void>((r) => setTimeout(r, 20));
  }
  throw new Error('等待沉淀收尾超时');
}

/** 造一篇「模型声称已写」的目标 wiki（存在性校验会回查缓存） */
function seedWikiDoc(target: string = scope): void {
  const prev = (loadGroupCache(target, '事件沉淀/故障')?.hot_relations ?? []) as Array<Record<string, unknown>>;
  writeGroupCache(target, '事件沉淀/故障', {
    version: 1,
    scope: target,
    hot_relations: [...prev.filter((r) => r.text !== '登录超时'), {
      id: 'rel_登录超时', text: '登录超时', score: 0, useCount: 0, lastUsedTime: null, isImported: false,
    }] as never,
    keywords: [],
    updatedAt: null,
  });
}

before(async () => {
  registerTestScope(scope);
  registerTestScope(noWikiScope);
  initScope(scope);
  initScope(noWikiScope);
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ki-sink-svc-'));
  wikiDir = path.join(tmpDir, 'wiki', scope);
  fs.mkdirSync(wikiDir, { recursive: true });
  // 该 scope 已开 wiki 回写（正常路径）；noWikiScope 故意不开
  const written = setScopeWikiSyncInConfigFile(scope, { enabled: true, sourceDir: wikiDir });
  assert.equal(written.ok, true);
  resetConfigCache();
  seedWikiDoc();
});

after(() => {
  const kbDir = getKbDir(scope);
  if (fs.existsSync(kbDir)) fs.rmSync(kbDir, { recursive: true, force: true });
  const kb2 = getKbDir(noWikiScope);
  if (fs.existsSync(kb2)) fs.rmSync(kb2, { recursive: true, force: true });
  fs.rmSync(tmpDir, { recursive: true, force: true });
  if (!repoChatExistedBefore && fs.existsSync(REPO_CHAT_DIR)) {
    fs.rmSync(REPO_CHAT_DIR, { recursive: true, force: true });
  }
  cleanupTestConfig();
});

describe('SinkService · 正常收尾', () => {
  it('decision=sink：ready + wiki + metrics 落盘', async () => {
    const ev = await createEvent(scope, { title: '沉淀正常路径', typeId: 'et_1' });
    const started = await startSinkRun(scope, ev.id, { deps: depsWith([SINK_OK]) });
    assert.equal(started.reused, false);
    assert.equal(started.doc.status, 'queued');

    const doc = await waitSettled(ev.id);
    assert.equal(doc.status, 'ready');
    assert.equal(doc.decision, 'sink');
    assert.equal(doc.wiki?.group, '事件沉淀/故障');
    assert.equal(doc.wiki?.name, '登录超时');
    assert.equal(doc.changes.length, 1);
    assert.equal(doc.metrics?.tokens, 14);
    assert.equal(doc.metrics?.toolCalls, 0);
    // 执行过程落盘：上下文步骤（前端复用 AnalysisStepsList 渲染）
    assert.equal(doc.steps?.[0]?.name, 'context');
    assert.match(doc.steps?.[0]?.title ?? '', /组装事件上下文/);
  });

  it('decision=skip：skipped（无 changes 时合法）', async () => {
    const ev = await createEvent(scope, { title: '不值得沉淀', typeId: 'et_1' });
    await startSinkRun(scope, ev.id, {
      deps: depsWith([JSON.stringify({
        decision: 'skip',
        reason: '只是一次性配置调整，没有可复用结论',
        summary: '',
        wiki: null,
        changes: [],
        pendingDeletions: [],
      })]),
    });
    const doc = await waitSettled(ev.id);
    assert.equal(doc.status, 'skipped');
    assert.equal(doc.decision, 'skip');
  });
});

describe('SinkService · 输出协议硬规则', () => {
  it('sink 但 wiki.written=false → failed SINK_WIKI_MISSING', async () => {
    const ev = await createEvent(scope, { title: '假装写成功', typeId: 'et_1' });
    await startSinkRun(scope, ev.id, {
      deps: depsWith([JSON.stringify({
        decision: 'sink', reason: 'r', summary: 's',
        wiki: { group: 'g', name: 'n', written: false }, changes: [], pendingDeletions: [],
      })]),
    });
    const doc = await waitSettled(ev.id);
    assert.equal(doc.status, 'failed');
    assert.equal(doc.errorCode, 'SINK_WIKI_MISSING');
  });

  it('skip 却产生 create → failed SINK_DECISION_MISMATCH', async () => {
    const ev = await createEvent(scope, { title: '自相矛盾', typeId: 'et_1' });
    await startSinkRun(scope, ev.id, {
      deps: depsWith([JSON.stringify({
        decision: 'skip', reason: 'r', summary: 's',
        wiki: null,
        changes: [{ scope, group: 'g', name: 'n', action: 'create', reason: 'x' }],
        pendingDeletions: [],
      })]),
    });
    const doc = await waitSettled(ev.id);
    assert.equal(doc.status, 'failed');
    assert.equal(doc.errorCode, 'SINK_DECISION_MISMATCH');
  });

  it('非法 JSON：纠错两次仍失败 → SINK_OUTPUT_INVALID（共调 3 次）', async () => {
    const ev = await createEvent(scope, { title: '输出不合法', typeId: 'et_1' });
    const seen = { count: 0 };
    await startSinkRun(scope, ev.id, { deps: depsWith(['这不是 JSON', '还不是 JSON', '仍不是 JSON'], seen) });
    const doc = await waitSettled(ev.id);
    assert.equal(doc.status, 'failed');
    assert.equal(doc.errorCode, 'SINK_OUTPUT_INVALID');
    assert.equal(seen.count, 3, '初始 + 2 次格式纠错');
    assert.match(doc.errorMessage ?? '', /已纠错 2 次/);
    const last = doc.steps?.filter((s) => s.name === 'format-retry-result').pop();
    assert.ok(last?.detail?.excerpt, '最后一次失败输出应进 detail.excerpt');
  });

  it('非法 JSON → 第 1 次纠错成功 → ready（共调 2 次）', async () => {
    const ev = await createEvent(scope, { title: '第一次纠错成功', typeId: 'et_1' });
    const seen = { count: 0 };
    await startSinkRun(scope, ev.id, { deps: depsWith(['这不是 JSON', SINK_OK], seen) });
    const doc = await waitSettled(ev.id);
    assert.equal(doc.status, 'ready');
    assert.equal(seen.count, 2, '初始 + 1 次格式纠错');
    const retry = doc.steps?.find((s) => s.name === 'format-retry-result');
    assert.match(retry?.title ?? '', /第 1 次纠错成功/);
  });

  it('非法 JSON → 第 2 次纠错成功 → ready（共调 3 次）', async () => {
    const ev = await createEvent(scope, { title: '第二次纠错成功', typeId: 'et_1' });
    const seen = { count: 0 };
    await startSinkRun(scope, ev.id, { deps: depsWith(['这不是 JSON', '还不是 JSON', SINK_OK], seen) });
    const doc = await waitSettled(ev.id);
    assert.equal(doc.status, 'ready');
    assert.equal(seen.count, 3, '初始 + 2 次格式纠错');
    const retry = doc.steps?.filter((s) => s.name === 'format-retry-result').pop();
    assert.match(retry?.title ?? '', /第 2 次纠错成功/);
  });

  it('格式纠错请求不带工具', async () => {
    const ev = await createEvent(scope, { title: '纠错不带工具', typeId: 'et_1' });
    const seen = { count: 0, tools: [] as number[], messages: [] as ChatTurn[][] };
    const stream = scriptedStream([
      { type: 'content', text: '不是 JSON' },
      { type: 'content', text: SINK_OK },
    ], seen);
    await startSinkRun(scope, ev.id, { deps: depsWithStream(stream) });
    const doc = await waitSettled(ev.id);
    assert.equal(doc.status, 'ready');
    assert.ok((seen.tools[0] ?? 0) > 0, '首轮仍带工具清单');
    assert.equal(seen.tools[1], 0, '纠错请求必须 tools=[]');
  });

  it('sink 但 wiki.written=false → 第 1 次语义修正成功 → ready', async () => {
    const ev = await createEvent(scope, { title: '语义修正成功', typeId: 'et_1' });
    const seen = { count: 0 };
    const bad = JSON.stringify({
      decision: 'sink', reason: 'r', summary: 's',
      wiki: { group: '事件沉淀/故障', name: '登录超时', written: false },
      changes: [], pendingDeletions: [],
    });
    await startSinkRun(scope, ev.id, { deps: depsWith([bad, SINK_OK], seen) });
    const doc = await waitSettled(ev.id);
    assert.equal(doc.status, 'ready');
    assert.equal(seen.count, 2, '语义错误只修正一次');
    const retry = doc.steps?.find((s) => s.name === 'format-retry');
    assert.match(retry?.title ?? '', /违反协议硬规则/);
  });

  it('工具轮次 22 提示收口、23 轮后无工具输出', async () => {
    const ev = await createEvent(scope, { title: '收口预留', typeId: 'et_1' });
    const seen = { count: 0, tools: [] as number[], messages: [] as ChatTurn[][] };
    const script = Array.from({ length: 23 }, (_, i) => ({
      type: 'tool_calls' as const,
      calls: [{ id: `c${i}`, name: 'unknown_tool', arguments: '{}' }],
    })).concat([{ type: 'content' as const, text: SINK_OK }]);
    await startSinkRun(scope, ev.id, { deps: depsWithStream(scriptedStream(script, seen)) });
    const doc = await waitSettled(ev.id);
    assert.equal(doc.status, 'ready');
    assert.equal(seen.count, 24, '23 轮工具 + 1 轮收口输出');
    assert.equal(seen.tools[23], 0, '收口轮必须不带工具');
    assert.ok(seen.tools.slice(0, 23).every((n) => n > 0), '前 23 轮仍带工具');
    const hinted = seen.messages[23]?.some((m) => m.role === 'user' && m.content.includes('工具轮次即将到上限'));
    assert.equal(hinted, true, '收口轮请求前应注入提示');
  });

  it('格式纠错期间取消 → cancelled（不落 failed）', async () => {
    const ev = await createEvent(scope, { title: '纠错中取消', typeId: 'et_1' });
    let calls = 0;
    const stream: StreamFn = async function* (_messages, opts) {
      calls += 1;
      if (calls === 1) {
        yield { type: 'content', text: '不是 JSON' };
        yield { type: 'usage', promptTokens: 1, completionTokens: 1 };
        return;
      }
      await new Promise<void>((resolve) => {
        if (opts?.signal?.aborted) { resolve(); return; }
        opts?.signal?.addEventListener('abort', () => resolve(), { once: true });
      });
      throw new Error('aborted');
    };
    await startSinkRun(scope, ev.id, { deps: depsWithStream(stream) });
    const deadline = Date.now() + 2000;
    let sawRetry = false;
    while (Date.now() < deadline) {
      const d = getSinkDoc(scope, ev.id);
      if (d?.steps?.some((s) => s.name === 'format-retry')) { sawRetry = true; break; }
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.equal(sawRetry, true, '应进入格式纠错');
    assert.equal(await cancelSinkRun(scope, ev.id), true);
    const doc = await waitSettled(ev.id);
    assert.equal(doc.status, 'cancelled');
  });

  it('声称写成功但库里没有该文档 → SINK_WIKI_MISSING（不能只信 written 标记）', async () => {
    const ev = await createEvent(scope, { title: '空口写', typeId: 'et_1' });
    await startSinkRun(scope, ev.id, {
      deps: depsWith([JSON.stringify({
        decision: 'sink', reason: 'r', summary: 's',
        wiki: { group: '事件沉淀/故障', name: '根本不存在', written: true },
        changes: [], pendingDeletions: [],
      })]),
    });
    const doc = await waitSettled(ev.id);
    assert.equal(doc.status, 'failed');
    assert.equal(doc.errorCode, 'SINK_WIKI_MISSING');
  });

  it('围栏包裹的 JSON 可以被解析（真实模型常见形态）', async () => {
    const ev = await createEvent(scope, { title: '围栏输出', typeId: 'et_1' });
    await startSinkRun(scope, ev.id, { deps: depsWith(['```json\n' + SINK_OK + '\n```']) });
    const doc = await waitSettled(ev.id);
    assert.equal(doc.status, 'ready');
  });
});

describe('SinkService · 列表状态源（运行中 / 终态）', () => {
  it('运行中 → listActiveSinkIds；结束后 → listFinishedSinks（ready）', async () => {
    const ev = await createEvent(scope, { title: '列表状态 ready', typeId: 'et_1' });
    await startSinkRun(scope, ev.id, { deps: depsWith([SINK_OK]) });
    assert.ok(listActiveSinkIds(scope).includes(ev.id), '启动后必须能查到运行中');
    const doc = await waitSettled(ev.id);
    assert.equal(doc.status, 'ready');
    assert.equal(listActiveSinkIds(scope).includes(ev.id), false, '收尾后必须移出运行中');
    const finished = listFinishedSinks(scope).find((item) => item.eventId === ev.id);
    assert.ok(finished, '终态必须进入列表状态源');
    assert.equal(finished.status, 'ready');
    assert.equal(finished.runId, doc.runId);
    assert.equal(finished.mode, 'manual');
  });

  it('失败 → listFinishedSinks（failed）', async () => {
    const ev = await createEvent(scope, { title: '列表状态 failed', typeId: 'et_1' });
    await startSinkRun(scope, ev.id, { deps: depsWith(['不是 JSON', '还不是 JSON']) });
    const doc = await waitSettled(ev.id);
    assert.equal(doc.status, 'failed');
    const finished = listFinishedSinks(scope).find((item) => item.eventId === ev.id);
    assert.ok(finished, '失败终态也要进入列表状态源');
    assert.equal(finished.status, 'failed');
  });
});

describe('SinkService · 单飞与覆盖保护', () => {
  it('已有 ready 且未 forceOverwrite → SINK_FORCE_CONFIRM_REQUIRED；force 后重跑', async () => {
    const ev = await createEvent(scope, { title: '覆盖保护', typeId: 'et_1' });
    await startSinkRun(scope, ev.id, { deps: depsWith([SINK_OK]) });
    await waitSettled(ev.id);

    await assert.rejects(
      () => startSinkRun(scope, ev.id, { deps: depsWith([SINK_OK]) }),
      (err: any) => err?.code === 'SINK_FORCE_CONFIRM_REQUIRED',
    );

    const again = await startSinkRun(scope, ev.id, { deps: depsWith([SINK_OK]), forceOverwrite: true });
    assert.equal(again.reused, false);
    const doc = await waitSettled(ev.id);
    assert.equal(doc.status, 'ready');
    assert.equal(doc.runId, again.doc.runId, '收尾产物必须属于新一轮 runId');
  });

  it('无 wiki 回写的事件库：自动建 `{原库}-wiki` 并作为落点', async () => {
    const ev = await createEvent(noWikiScope, { title: '没有 wiki', typeId: 'et_1' });
    const started = await startSinkRun(noWikiScope, ev.id, { deps: depsWith([SINK_OK]) });
    assert.equal(started.doc.targetScope, `${noWikiScope}-wiki`);
    // 目标库是本次才建的：建好后立刻种目标 wiki（后台任务在 setImmediate 才开始）
    seedWikiDoc(started.doc.targetScope);
    const doc = await waitSettled(ev.id, 4000, noWikiScope);
    assert.equal(doc.status, 'ready');
    assert.equal(doc.view, `${noWikiScope}-wiki-view`);
  });

  it('取消幂等：没在跑 → false', async () => {
    const ev = await createEvent(scope, { title: '取消幂等', typeId: 'et_1' });
    assert.equal(await cancelSinkRun(scope, ev.id), false);
  });
});

describe('SinkService · L3 骨架迁移', () => {
  it('未授权工具：sink_tool_error + 步骤 note「未启用」，随后正常收尾', async () => {
    const ev = await createEvent(scope, { title: '未授权工具', typeId: 'et_1' });
    const seen = { count: 0, tools: [] as number[], messages: [] as ChatTurn[][] };
    const stream = scriptedStream([
      { type: 'tool_calls', calls: [{ id: 'c1', name: 'ki_event_delete', arguments: '{}' }] },
      { type: 'content', text: SINK_OK },
    ], seen);
    await startSinkRun(scope, ev.id, { deps: depsWithStream(stream) });
    const doc = await waitSettled(ev.id);
    assert.equal(doc.status, 'ready');
    const round = doc.steps?.find((s) => s.name === 'round-1');
    assert.equal(round?.calls?.[0]?.note, '未启用');
    // 第二次请求必须带上被拒的 tool 消息（模型才知道这个工具不可用）
    const toolMsg = seen.messages[1]?.find((m) => m.role === 'tool');
    assert.ok(toolMsg, '被拒工具也要回一条 tool 消息，否则模型会一直等结果');
    assert.match(String(toolMsg!.content), /未启用或不存在于本次工具白名单/);
  });

  it('工具调用进入步骤与 metrics：ki_group_list 正常执行', async () => {
    const ev = await createEvent(scope, { title: '工具步骤', typeId: 'et_1' });
    const stream = scriptedStream([
      { type: 'tool_calls', calls: [{ id: 'c1', name: 'ki_group_list', arguments: '{}' }] },
      { type: 'content', text: SINK_OK },
    ]);
    await startSinkRun(scope, ev.id, { deps: depsWithStream(stream) });
    const doc = await waitSettled(ev.id);
    assert.equal(doc.status, 'ready');
    const round = doc.steps?.find((s) => s.name === 'round-1');
    assert.equal(round?.calls?.[0]?.name, 'ki_group_list');
    assert.equal(doc.metrics?.toolCalls, 1);
  });
});

describe('SinkService · 补充提示词（extraPrompt）', () => {
  const systemOf = (seen: { messages: ChatTurn[][] }): string =>
    String(seen.messages[0]?.find((m) => m.role === 'system')?.content ?? '');

  it('传入 extraPrompt → system 消息含补充块，且位于配置提示词之后、输出协议之前', async () => {
    const ev = await createEvent(scope, { title: '补充提示词注入', typeId: 'et_1' });
    const seen = { count: 0, tools: [] as number[], messages: [] as ChatTurn[][] };
    await startSinkRun(scope, ev.id, {
      deps: depsWithStream(scriptedStream([{ type: 'content', text: SINK_OK }], seen)),
      extraPrompt: '  本次请重点检查登录链路  ',
    });
    const doc = await waitSettled(ev.id);
    assert.equal(doc.status, 'ready');
    const system = systemOf(seen);
    assert.match(system, /本次补充要求（用户填写，与以上系统提示词叠加生效）/);
    assert.match(system, /本次请重点检查登录链路/);
    assert.equal(system.includes('  本次请重点检查登录链路  '), false, '首尾空白应被 trim');
    const extraAt = system.indexOf('本次请重点检查登录链路');
    const tailAt = system.indexOf('## 输出协议（必须遵守）');
    assert.ok(extraAt > 0 && tailAt > extraAt, '补充块必须位于输出协议之前');
    assert.ok(system.indexOf('## 运行环境') > extraAt, '补充块应紧跟配置提示词，位于运行环境之前');
  });

  it('留空 / 纯空白 / 不传 → system 不含补充块，行为与现状一致', async () => {
    for (const extra of [undefined, '', '   \n\t ']) {
      const ev = await createEvent(scope, { title: `留空-${String(extra)}`, typeId: 'et_1' });
      const seen = { count: 0, tools: [] as number[], messages: [] as ChatTurn[][] };
      await startSinkRun(scope, ev.id, {
        deps: depsWithStream(scriptedStream([{ type: 'content', text: SINK_OK }], seen)),
        ...(extra !== undefined ? { extraPrompt: extra } : {}),
      });
      const doc = await waitSettled(ev.id);
      assert.equal(doc.status, 'ready');
      assert.equal(systemOf(seen).includes('本次补充要求'), false, '留空时不得追加补充块');
    }
  });

  it('自动路径（mode=auto，不传 extraPrompt）→ system 不含补充块', async () => {
    const ev = await createEvent(scope, { title: '自动路径无补充', typeId: 'et_1' });
    // 自动模式要求事件已收口：把事件推进到最后一个阶段（已关闭）
    const type = listTypes(scope)[0]!;
    await transitionEvent(scope, { event: ev.id, stage: type.stages.at(-1)!.name });
    const seen = { count: 0, tools: [] as number[], messages: [] as ChatTurn[][] };
    await startSinkRun(scope, ev.id, {
      mode: 'auto',
      actor: 'auto',
      deps: depsWithStream(scriptedStream([{ type: 'content', text: SINK_OK }], seen)),
    });
    const doc = await waitSettled(ev.id);
    assert.equal(doc.status, 'ready');
    assert.equal(systemOf(seen).includes('本次补充要求'), false, '自动路径不应带补充块');
  });

  it('normalizeSinkExtraPrompt：去空白、非字符串归空、超长按码点截断不切坏 emoji', () => {
    assert.equal(normalizeSinkExtraPrompt(undefined), '');
    assert.equal(normalizeSinkExtraPrompt(123), '');
    assert.equal(normalizeSinkExtraPrompt('   '), '');
    assert.equal(normalizeSinkExtraPrompt('  重点  '), '重点');
    const emoji = '😀'.repeat(SINK_EXTRA_PROMPT_MAX_CHARS + 5);
    const cut = normalizeSinkExtraPrompt(emoji);
    assert.equal(Array.from(cut).length, SINK_EXTRA_PROMPT_MAX_CHARS, '按码点截断到上限');
    assert.equal(cut.includes('\uFFFD'), false, '不得切出半个代理对');
    assert.equal(/(?:[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF])/.test(cut), false, '不得出现孤立代理码元');
  });
});

describe('SinkService · changes[].scope 归一（假库名修复）', () => {
  it('validateSinkOutput：create/update 的 scope 一律归到 writeScope；delete/unlink 保留真实库名，不在 allowedScopes 的假库归到 writeScope', () => {
    const out = validateSinkOutput({
      decision: 'sink',
      reason: 'r',
      summary: 's',
      wiki: { group: 'g', name: 'n', written: true },
      changes: [
        { scope: 'kisearch-wiki', group: 'g', name: 'n', action: 'create', reason: '假库名照抄示例' },
        { scope: '', group: 'g', name: 'n2', action: 'update', reason: '空 scope' },
        { scope: 'kisearch', group: 'g', name: 'n3', action: 'delete', reason: '跨库删除' },
        { scope: 'kisearch', group: 'g', name: 'n4', action: 'unlink', reason: '跨库解绑' },
        { scope: 'kisearch-wiki', group: 'g', name: 'n5', action: 'delete', reason: '模型给假库名' },
        { scope: '', group: 'g', name: 'n6', action: 'unlink', reason: '空 scope 不猜落点' },
      ],
    }, { writeScope: 'kisearch-memory', allowedScopes: ['kisearch-memory', 'kisearch'] });
    assert.deepEqual(out.changes.map((c) => [c.name, c.scope]), [
      ['n', 'kisearch-memory'],
      ['n2', 'kisearch-memory'],
      ['n3', 'kisearch'],
      ['n4', 'kisearch'],
      ['n5', 'kisearch-memory'],
      ['n6', ''],
    ]);
  });

  it('validateSinkOutput：不传 writeScope 时保持原样（兼容既有调用）', () => {
    const out = validateSinkOutput({
      decision: 'sink',
      reason: 'r',
      summary: 's',
      wiki: { group: 'g', name: 'n', written: true },
      changes: [{ scope: 'kisearch-wiki', group: 'g', name: 'n', action: 'create', reason: 'r' }],
      pendingDeletions: [],
    });
    assert.equal(out.changes[0]!.scope, 'kisearch-wiki');
  });

  it('输出协议示例使用本次 writeScope，不再出现硬编码的 kisearch-wiki', () => {
    const tail = buildSinkOutputTail('kisearch-memory');
    assert.match(tail, /"scope": "kisearch-memory"/);
    assert.doesNotMatch(tail, /kisearch-wiki/);
    assert.match(tail, /本次沉淀写入库是 `kisearch-memory`/);
    // 非法字符回退占位符，避免示例 JSON 破形
    assert.match(buildSinkOutputTail('bad"scope`'), /<本次写入库>/);
    assert.doesNotMatch(buildSinkOutputTail('bad"scope`'), /bad"scope/);
  });

  it('全流程：模型输出假 scope → 落盘 changes[0].scope 等于 targetScope', async () => {
    const ev = await createEvent(scope, { title: '假 scope 归一', typeId: 'et_1' });
    const fakeScopeOk = JSON.stringify({
      decision: 'sink',
      confidence: 0.8,
      reason: '有可复用根因',
      summary: '登录超时的根因是 token 缺失未兜底',
      wiki: { group: '事件沉淀/故障', name: '登录超时', written: true },
      changes: [{ scope: 'kisearch-wiki', group: '事件沉淀/故障', name: '登录超时', action: 'create', reason: '照抄示例' }],
      pendingDeletions: [],
    });
    await startSinkRun(scope, ev.id, { deps: depsWith([fakeScopeOk]) });
    const doc = await waitSettled(ev.id);
    assert.equal(doc.status, 'ready');
    assert.equal(doc.targetScope, scope);
    assert.equal(doc.changes[0]!.scope, scope, 'create 的 scope 必须归到 targetScope');
  });

  it('全流程（{原库}-wiki 分支）：落点库不是事件库时，假 scope 也归到 targetScope', async () => {
    const ev = await createEvent(noWikiScope, { title: '假 scope 归一-自动建库', typeId: 'et_1' });
    const fakeScopeOk = JSON.stringify({
      decision: 'sink',
      confidence: 0.8,
      reason: '有可复用根因',
      summary: '登录超时的根因是 token 缺失未兜底',
      wiki: { group: '事件沉淀/故障', name: '登录超时', written: true },
      changes: [{ scope: 'kisearch-wiki', group: '事件沉淀/故障', name: '登录超时', action: 'create', reason: '照抄示例' }],
      pendingDeletions: [],
    });
    const started = await startSinkRun(noWikiScope, ev.id, { deps: depsWith([fakeScopeOk]) });
    const expectedTarget = `${noWikiScope}-wiki`;
    assert.equal(started.doc.targetScope, expectedTarget);
    seedWikiDoc(started.doc.targetScope);
    const doc = await waitSettled(ev.id, 4000, noWikiScope);
    assert.equal(doc.status, 'ready');
    assert.equal(doc.changes[0]!.scope, expectedTarget, '自动建库分支也要归到 targetScope');
  });
});
