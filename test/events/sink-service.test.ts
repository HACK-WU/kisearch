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
import { getKbDir, getLocalKbDir } from '../../src/lib/scope.js';
import { loadGroupCache, writeGroupCache } from '../../src/lib/group-cache.js';
import { loadConfig, setScopeWikiSyncInConfigFile, resetConfigCache, type KiConfig } from '../../src/lib/config.js';
import { createEvent, transitionEvent } from '../../src/lib/events/event-service.js';
import { listTypes } from '../../src/lib/events/type-service.js';
import { addRefs } from '../../src/lib/events/refs-service.js';
import { executeSyncRelation } from '../../src/sync-relation.js';
import {
  cancelSinkRun, getSinkDoc, listActiveSinkIds, listFinishedSinks, mergeSinkAuditChanges, startSinkRun,
} from '../../src/lib/events/sink-service.js';
import {
  normalizeSinkExtraPrompt,
  SINK_EXTRA_PROMPT_MAX_CHARS,
  buildSinkChangesFromTools,
  buildSinkOutputTail,
  validateSinkOutput,
  type SinkRunnerDeps,
  type SinkToolFact,
} from '../../src/lib/events/sink-runner.js';
import type { SinkChange } from '../../src/lib/events/sink-store.js';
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
  it('decision=sink：真实工具写主 wiki → ready + wiki + changes + metrics 落盘', async () => {
    const ev = await createEvent(scope, { title: '沉淀正常路径', typeId: 'et_1' });
    const wikiName = `登录超时-新wiki-${ev.shortId ?? Date.now()}`;
    const okJson = JSON.stringify({
      decision: 'sink', confidence: 0.8, reason: '有可复用根因', summary: '登录超时的根因是 token 缺失未兜底',
      wiki: { group: '事件沉淀/故障', name: wikiName, written: true },
      changes: [{ scope, group: '事件沉淀/故障', name: wikiName, action: 'create', reason: '事件结论' }],
    });
    const started = await startSinkRun(scope, ev.id, {
      deps: depsWithStream(scriptedStream([
        { type: 'tool_calls', calls: [{ id: 'w1', name: 'ki_sync_relation', arguments: JSON.stringify({ group: '事件沉淀/故障', relation: wikiName, module_info: '登录超时根因正文', vector: false }) }] },
        { type: 'content', text: okJson },
      ])),
    });
    assert.equal(started.reused, false);
    assert.equal(started.doc.status, 'queued');

    const doc = await waitSettled(ev.id);
    assert.equal(doc.status, 'ready');
    assert.equal(doc.decision, 'sink');
    assert.equal(doc.wiki?.group, '事件沉淀/故障');
    assert.equal(doc.wiki?.name, wikiName);
    assert.equal(doc.changes.length, 1);
    assert.equal(doc.changes[0]?.action, 'create');
    assert.equal(doc.changes[0]?.reason, '事件结论', '模型自报的 reason 作为说明补充保留');
    assert.equal(doc.metrics?.tokens, 28, '两轮 stream 的 usage 累加');
    assert.equal(doc.metrics?.toolCalls, 1);
    // 执行过程落盘：上下文步骤（前端复用 AnalysisStepsList 渲染）
    assert.equal(doc.steps?.[0]?.name, 'context');
    assert.match(doc.steps?.[0]?.title ?? '', /组装事件上下文/);
  });

  it('只输出 JSON 自报 changes 未调任何写工具 → changes 为空（防止空口声称已改/已写）', async () => {
    const ev = await createEvent(scope, { title: '只自报不动手', typeId: 'et_1' });
    await startSinkRun(scope, ev.id, { deps: depsWith([SINK_OK]) });
    const doc = await waitSettled(ev.id);
    assert.equal(doc.status, 'ready', '目标 wiki 已由前置种子存在，存在性校验通过');
    assert.equal(doc.changes.length, 0, '模型未调用 ki_sync_relation，自报的 create 不得进改动清单');
    assert.equal(doc.metrics?.toolCalls, 0);
    assert.equal(doc.metrics?.tokens, 14);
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
        wiki: { group: 'g', name: 'n', written: false }, changes: [],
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
      changes: [],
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
        changes: [],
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
    });
    assert.equal(out.changes[0]!.scope, 'kisearch-wiki');
  });

  it('输出协议示例使用本次 writeScope，不再出现硬编码的 kisearch-wiki，且不含未消费的 pendingDeletions 字段', () => {
    const tail = buildSinkOutputTail('kisearch-memory');
    assert.match(tail, /"scope": "kisearch-memory"/);
    assert.doesNotMatch(tail, /kisearch-wiki/);
    assert.match(tail, /本次沉淀写入库是 `kisearch-memory`/);
    assert.doesNotMatch(tail, /"pendingDeletions"/, '协议 JSON 不再承诺 pendingDeletions（删除统一走 ki_sink_delete 工具）');
    assert.match(tail, /ki_sink_delete/);
    // 非法字符回退占位符，避免示例 JSON 破形
    assert.match(buildSinkOutputTail('bad"scope`'), /<本次写入库>/);
    assert.doesNotMatch(buildSinkOutputTail('bad"scope`'), /bad"scope/);
  });

  it('全流程：模型输出假 scope → 落盘 changes[0].scope 等于 targetScope', async () => {
    const ev = await createEvent(scope, { title: '假 scope 归一', typeId: 'et_1' });
    const name = `登录超时-假scope-${ev.shortId ?? Date.now()}`;
    const fakeScopeOk = JSON.stringify({
      decision: 'sink',
      confidence: 0.8,
      reason: '有可复用根因',
      summary: '登录超时的根因是 token 缺失未兜底',
      wiki: { group: '事件沉淀/故障', name, written: true },
      changes: [{ scope: 'kisearch-wiki', group: '事件沉淀/故障', name, action: 'create', reason: '照抄示例' }],
    });
    await startSinkRun(scope, ev.id, {
      deps: depsWithStream(scriptedStream([
        { type: 'tool_calls', calls: [{ id: 'w1', name: 'ki_sync_relation', arguments: JSON.stringify({ group: '事件沉淀/故障', relation: name, module_info: '正文', vector: false }) }] },
        { type: 'content', text: fakeScopeOk },
      ])),
    });
    const doc = await waitSettled(ev.id);
    assert.equal(doc.status, 'ready');
    assert.equal(doc.targetScope, scope);
    assert.equal(doc.changes[0]!.scope, scope, '真实工具写入本落点库，scope 必为 targetScope');
  });

  it('全流程（{原库}-wiki 分支）：落点库不是事件库时，真实工具写入落在 targetScope', async () => {
    const ev = await createEvent(noWikiScope, { title: '假 scope 归一-自动建库', typeId: 'et_1' });
    const name = `登录超时-自动库-${ev.shortId ?? Date.now()}`;
    const fakeScopeOk = JSON.stringify({
      decision: 'sink',
      confidence: 0.8,
      reason: '有可复用根因',
      summary: '登录超时的根因是 token 缺失未兜底',
      wiki: { group: '事件沉淀/故障', name, written: true },
      changes: [{ scope: 'kisearch-wiki', group: '事件沉淀/故障', name, action: 'create', reason: '照抄示例' }],
    });
    const started = await startSinkRun(noWikiScope, ev.id, {
      deps: depsWithStream(scriptedStream([
        { type: 'tool_calls', calls: [{ id: 'w1', name: 'ki_sync_relation', arguments: JSON.stringify({ group: '事件沉淀/故障', relation: name, module_info: '正文', vector: false }) }] },
        { type: 'content', text: fakeScopeOk },
      ])),
    });
    const expectedTarget = `${noWikiScope}-wiki`;
    assert.equal(started.doc.targetScope, expectedTarget);
    const doc = await waitSettled(ev.id, 6000, noWikiScope);
    assert.equal(doc.status, 'ready', `沉淀失败原因：${doc.errorMessage ?? ''}`);
    assert.equal(doc.changes[0]!.scope, expectedTarget, '自动建库分支真实工具写入也归到 targetScope');
  });
});

describe('SinkService · 过期文档处置闭环（事件 #9）', () => {
  function readKbBody(group: string, name: string): string | undefined {
    const file = getLocalKbDir(scope, group);
    const map = JSON.parse(fs.readFileSync(file, 'utf-8')) as Record<string, string>;
    return map[name];
  }

  async function seedOldDoc(group: string, name: string, body: string): Promise<void> {
    const res = await executeSyncRelation({ scope, group, relation: name, moduleInfo: body, vector: false });
    assert.equal(res.ok, true, `种子文档写入失败：${res.error ?? ''}`);
  }

  it('事件 #4 场景回归：部分过期旧文档被 ki_sync_relation 原地改写，即使模型 JSON 漏报 update，卡片 changes 仍展示更新', async () => {
    const group = '专题记忆/事件治理';
    const name = `事件文档绑定门禁-${Date.now()}`;
    const wikiName = `参考文档新沉淀-${Date.now()}`;
    await seedOldDoc(group, name, '旧结论：refs 直调 addRefs 不经写锁。\n前端防坑 ①②③④（仍有效）。');

    const outJson = JSON.stringify({
      decision: 'sink', reason: '修复结论值得沉淀', summary: 'refs 已统一加锁',
      wiki: { group: '事件沉淀/故障', name: wikiName, written: true },
      // 模型只申报了新 wiki，漏报了旧文档的 update
      changes: [{ scope, group: '事件沉淀/故障', name: wikiName, action: 'create', reason: '事件结论' }],
      // 模型即使在 JSON 里塞一个没人执行的 pendingDeletions 也必须被忽略（协议已移除该字段）
      pendingDeletions: [{ scope, group, name, reason: '已被新结论取代' }],
    });
    const ev = await createEvent(scope, { title: '事件 #4 部分过期旧文档改写回归', typeId: 'et_1' });
    await startSinkRun(scope, ev.id, {
      deps: depsWithStream(scriptedStream([
        { type: 'tool_calls', calls: [{ id: 'r1', name: 'ki_get_module_info', arguments: JSON.stringify({ scope, group, relation: name }) }] },
        {
          type: 'tool_calls',
          calls: [{ id: 'w1', name: 'ki_sync_relation', arguments: JSON.stringify({ group, relation: name, module_info: '新结论：refs 已统一走 withScopeWriteLock。\n前端防坑 ①②③④（仍有效）。', vector: false }) }],
        },
        { type: 'tool_calls', calls: [{ id: 'w2', name: 'ki_sync_relation', arguments: JSON.stringify({ group: '事件沉淀/故障', relation: wikiName, module_info: '事件 #4 新沉淀正文', vector: false }) }] },
        { type: 'content', text: outJson },
      ])),
    });
    const doc = await waitSettled(ev.id, 8000);
    assert.equal(doc.status, 'ready', `沉淀失败原因：${doc.errorMessage ?? ''}`);

    const oldBody = readKbBody(group, name) ?? '';
    assert.match(oldBody, /已统一走 withScopeWriteLock/, '旧文档已被原地改写');
    assert.doesNotMatch(oldBody, /直调 addRefs 不经写锁/, '失效结论已移除');
    assert.match(oldBody, /前端防坑 ①②③④（仍有效）/, '仍有效的前端防坑段落被保留');

    const oldChange = doc.changes.find((c) => c.group === group && c.name === name);
    assert.ok(oldChange, '模型 JSON 漏报时，后端仍按真实工具轨迹把旧文档补进本次改动');
    assert.equal(oldChange!.action, 'update');
    assert.equal(oldChange!.scope, scope);
    assert.equal(doc.changes.filter((c) => c.action === 'create' || c.action === 'update').length, 2, '一新一旧共 2 篇写入');
    assert.equal(doc.pendingDelete, null, 'JSON 自报的 pendingDeletions 不会进删除计划');
  });

  it('只写新 wiki 加「时效提醒」但未改未删旧文档 → changes 只含新 wiki，不伪造对旧文档的处置', async () => {
    const group = '专题记忆/事件治理';
    const name = `只提醒不改-${Date.now()}`;
    const wikiName = `带时效提醒的新wiki-${Date.now()}`;
    const staleBody = '旧结论原文：不经写锁（模型没改它）。';
    await seedOldDoc(group, name, staleBody);

    const outJson = JSON.stringify({
      decision: 'sink', reason: 'r', summary: 's',
      wiki: { group: '事件沉淀/故障', name: wikiName, written: true },
      changes: [
        { scope, group: '事件沉淀/故障', name: wikiName, action: 'create', reason: '事件结论' },
        { scope, group, name, action: 'update', reason: '自报已更新' },
        { scope, group, name: `${name}-删`, action: 'delete', reason: '自报删除提议' },
      ],
    });
    const ev = await createEvent(scope, { title: '只写新 wiki 未处置旧文档', typeId: 'et_1' });
    await startSinkRun(scope, ev.id, {
      deps: depsWithStream(scriptedStream([
        { type: 'tool_calls', calls: [{ id: 'w2', name: 'ki_sync_relation', arguments: JSON.stringify({ group: '事件沉淀/故障', relation: wikiName, module_info: '新正文（含时效提醒）', vector: false }) }] },
        { type: 'content', text: outJson },
      ])),
    });
    const doc = await waitSettled(ev.id, 8000);
    assert.equal(doc.status, 'ready');
    assert.equal(doc.changes.length, 1, '未真实执行的 update / delete 自报项全部剔除');
    assert.equal(doc.changes[0]!.name, wikiName);
    assert.equal(readKbBody(group, name), staleBody, '旧文档未被模型触碰时保持原样');
    assert.equal(doc.pendingDelete, null);
  });

  it('整篇失效旧文档调 ki_sink_delete → 入 pendingDelete 待确认区，且 changes 展示「删除提议」', async () => {
    const group = '部署运维';
    const name = `整篇失效手册-${Date.now()}`;
    const wikiName = `取代手册的新wiki-${Date.now()}`;
    await seedOldDoc(group, name, '整篇都是旧架构的部署步骤，已被本次事件完全推翻。');

    const outJson = JSON.stringify({
      decision: 'sink', reason: 'r', summary: 's',
      wiki: { group: '事件沉淀/故障', name: wikiName, written: true },
      changes: [{ scope, group: '事件沉淀/故障', name: wikiName, action: 'create', reason: '新方案' }],
    });
    const ev = await createEvent(scope, { title: '提议删除整篇过期文档', typeId: 'et_1' });
    await startSinkRun(scope, ev.id, {
      deps: depsWithStream(scriptedStream([
        { type: 'tool_calls', calls: [{ id: 'r1', name: 'ki_get_module_info', arguments: JSON.stringify({ scope, group, relation: name }) }] },
        { type: 'tool_calls', calls: [{ id: 'd1', name: 'ki_sink_delete', arguments: JSON.stringify({ scope, group, name, reason: '已被新部署方案取代（content 证据充分）' }) }] },
        { type: 'tool_calls', calls: [{ id: 'w2', name: 'ki_sync_relation', arguments: JSON.stringify({ group: '事件沉淀/故障', relation: wikiName, module_info: '新部署方案正文', vector: false }) }] },
        { type: 'content', text: outJson },
      ])),
    });
    const doc = await waitSettled(ev.id, 8000);
    assert.equal(doc.status, 'ready', `沉淀失败原因：${doc.errorMessage ?? ''}`);
    assert.ok(doc.pendingDelete, 'ki_sink_delete 提议必须落进 pendingDelete');
    assert.equal(doc.pendingDelete!.executed, false);
    assert.equal(doc.pendingDelete!.items.length, 1);
    assert.equal(doc.pendingDelete!.items[0]!.name, name);
    assert.equal(readKbBody(group, name)?.length > 0, true, 'confirmDelete=true 时未经确认不得真删');

    const delChange = doc.changes.find((c) => c.name === name);
    assert.ok(delChange, '删除提议也体现在本次改动清单中');
    assert.equal(delChange!.action, 'delete');
    assert.match(delChange!.reason, /已被新部署方案取代/);
  });

  it('本事件引用了且被其他事件引用的文档调 ki_sink_delete → 真解绑本事件引用、本体保留，changes 记 unlink', async () => {
    const group = '项目踩坑点';
    const name = `跨事件共享旧结论-${Date.now()}`;
    const wikiName = `共享结论处理沉淀-${Date.now()}`;
    await seedOldDoc(group, name, '被事件 A 引用的旧结论，部分过时但本体需保留。');
    const other = await createEvent(scope, { title: `其他引用事件-${Date.now()}`, typeId: 'et_1' });
    await addRefs(scope, other.id, { docs: [{ group, name }], addedBy: 'manual' });

    const outJson = JSON.stringify({
      decision: 'sink', reason: 'r', summary: 's',
      wiki: { group: '事件沉淀/故障', name: wikiName, written: true },
      changes: [],
    });
    const ev = await createEvent(scope, { title: '跨事件只解绑测试', typeId: 'et_1' });
    await addRefs(scope, ev.id, { docs: [{ group, name }], addedBy: 'manual' });
    await startSinkRun(scope, ev.id, {
      deps: depsWithStream(scriptedStream([
        { type: 'tool_calls', calls: [{ id: 'r1', name: 'ki_get_module_info', arguments: JSON.stringify({ scope, group, relation: name }) }] },
        { type: 'tool_calls', calls: [{ id: 'd1', name: 'ki_sink_delete', arguments: JSON.stringify({ scope, group, name, reason: '部分结论过期但被其他事件引用' }) }] },
        { type: 'tool_calls', calls: [{ id: 'w2', name: 'ki_sync_relation', arguments: JSON.stringify({ group: '事件沉淀/故障', relation: wikiName, module_info: '修正后的新 wiki', vector: false }) }] },
        { type: 'content', text: outJson },
      ])),
    });
    const doc = await waitSettled(ev.id, 8000);
    assert.equal(doc.status, 'ready', `沉淀失败原因：${doc.errorMessage ?? ''}`);
    assert.equal(doc.pendingDelete, null, '跨事件引用不进入删除计划');
    assert.ok(readKbBody(group, name), '文档本体保留未删');
    const unlinkRow = doc.changes.find((c) => c.name === name);
    assert.ok(unlinkRow, '工具写入的 unlink 审计在收尾合并后不丢');
    assert.equal(unlinkRow!.action, 'unlink');
    // 本事件的 ref 被解绑，其他事件的 ref 仍在（refs-store 用 sourceScope 或本库匹配）
    const refsStore = await import('../../src/lib/events/refs-store.js');
    assert.equal(refsStore.readRefs(scope, ev.id).some((r) => r.name === name), false, '本事件的引用已移除');
    assert.equal(refsStore.readRefs(scope, other.id).some((r) => r.name === name), true, '其他事件的引用保留');
  });

  it('仅被其他事件引用、本事件未引用时调 ki_sink_delete → 无实际解绑，不伪造「解绑」改动行', async () => {
    const group = '项目踩坑点';
    const name = `仅他事件引用-${Date.now()}`;
    const wikiName = `无操作沉淀-${Date.now()}`;
    await seedOldDoc(group, name, '只被别的事件引用，本事件没引用它。');
    const other = await createEvent(scope, { title: `外部引用方-${Date.now()}`, typeId: 'et_1' });
    await addRefs(scope, other.id, { docs: [{ group, name }], addedBy: 'manual' });

    const outJson = JSON.stringify({
      decision: 'sink', reason: 'r', summary: 's',
      wiki: { group: '事件沉淀/故障', name: wikiName, written: true },
      changes: [],
    });
    const ev = await createEvent(scope, { title: '本事件未引用不解绑测试', typeId: 'et_1' });
    await startSinkRun(scope, ev.id, {
      deps: depsWithStream(scriptedStream([
        { type: 'tool_calls', calls: [{ id: 'r1', name: 'ki_get_module_info', arguments: JSON.stringify({ scope, group, relation: name }) }] },
        { type: 'tool_calls', calls: [{ id: 'd1', name: 'ki_sink_delete', arguments: JSON.stringify({ scope, group, name, reason: '以为旧了但本事件未引用' }) }] },
        { type: 'tool_calls', calls: [{ id: 'w2', name: 'ki_sync_relation', arguments: JSON.stringify({ group: '事件沉淀/故障', relation: wikiName, module_info: '新 wiki 正文', vector: false }) }] },
        { type: 'content', text: outJson },
      ])),
    });
    const doc = await waitSettled(ev.id, 8000);
    assert.equal(doc.status, 'ready', `沉淀失败原因：${doc.errorMessage ?? ''}`);
    assert.equal(doc.changes.some((c) => c.name === name), false, '本事件未发生任何解绑/删除/改写，changes 不得出现该文档');
    assert.equal(doc.changes.length, 1);
    assert.ok(readKbBody(group, name), '文档本体保留');
  });

  it('数据源托管文档（isImported）被写前闸门拒绝 → 不记 write 事实，正文不被覆盖', async () => {
    const group = '专题记忆/事件治理';
    const name = `数据源托管文档-${Date.now()}`;
    await seedOldDoc(group, name, '数据源托管原文，不可改。');
    // 标记 isImported = true（模拟数据源同步文档）
    const prev = (loadGroupCache(scope, group)?.hot_relations ?? []) as Array<Record<string, unknown>>;
    writeGroupCache(scope, group, {
      version: 1,
      scope,
      hot_relations: prev.map((r) => (r.text === name ? { ...r, isImported: true } : r)) as never,
      keywords: [],
      updatedAt: null,
    });

    const wikiName = `拦截测试新wiki-${Date.now()}`;
    const outJson = JSON.stringify({
      decision: 'sink', reason: 'r', summary: 's',
      wiki: { group: '事件沉淀/故障', name: wikiName, written: true },
      changes: [{ scope, group, name, action: 'update', reason: '尝试覆盖数据源文档' }],
    });
    const ev = await createEvent(scope, { title: '数据源闸门拦截', typeId: 'et_1' });
    await startSinkRun(scope, ev.id, {
      deps: depsWithStream(scriptedStream([
        {
          type: 'tool_calls',
          calls: [
            { id: 'badw1', name: 'ki_sync_relation', arguments: JSON.stringify({ group, relation: name, scope: 'nonexistent-bypass-scope', module_info: '绕过尝试A', vector: false }) },
            { id: 'badw2', name: 'ki_sync_relation', arguments: JSON.stringify({ group: `/${group}/`, relation: name, module_info: '绕过尝试B', vector: false }) },
          ],
        },
        { type: 'tool_calls', calls: [{ id: 'w2', name: 'ki_sync_relation', arguments: JSON.stringify({ group: '事件沉淀/故障', relation: wikiName, module_info: '新 wiki 正文', vector: false }) }] },
        { type: 'content', text: outJson },
      ])),
    });
    const doc = await waitSettled(ev.id, 8000);
    assert.equal(doc.status, 'ready', `沉淀失败原因：${doc.errorMessage ?? ''}`);
    assert.equal(doc.changes.some((c) => c.name === name), false, '被 isImported 闸门拒绝的写入不得进入 changes');
    assert.equal(readKbBody(group, name), '数据源托管原文，不可改。', '数据源文档正文未被绕过覆盖');
  });

  it('带首尾斜杠的 group 原地改写旧文档 → 事实按真实落盘 group 归集且判为 update（不误报 create）', async () => {
    const group = '专题记忆/事件治理';
    const name = `斜杠路径旧文档-${Date.now()}`;
    await seedOldDoc(group, name, '原文：旧规则。');
    const wikiName = `斜杠测试主wiki-${Date.now()}`;
    const outJson = JSON.stringify({
      decision: 'sink', reason: 'r', summary: 's',
      // wiki.group 也故意带首尾斜杠：后端存在性回查与落盘都按真实存储键归一
      wiki: { group: '/事件沉淀/故障/', name: wikiName, written: true },
      changes: [],
    });
    const ev = await createEvent(scope, { title: '斜杠 group 归一测试', typeId: 'et_1' });
    await startSinkRun(scope, ev.id, {
      deps: depsWithStream(scriptedStream([
        { type: 'tool_calls', calls: [{ id: 'w1', name: 'ki_sync_relation', arguments: JSON.stringify({ group: `/${group}/`, relation: name, module_info: '新文：已修正规则。', vector: false }) }] },
        { type: 'tool_calls', calls: [{ id: 'w2', name: 'ki_sync_relation', arguments: JSON.stringify({ group: '事件沉淀/故障', relation: wikiName, module_info: '主 wiki 正文', vector: false }) }] },
        { type: 'content', text: outJson },
      ])),
    });
    const doc = await waitSettled(ev.id, 8000);
    assert.equal(doc.status, 'ready', `斜杠 wiki.group 不应误判 SINK_WIKI_MISSING：${doc.errorMessage ?? ''}`);
    assert.equal(doc.wiki?.group, '事件沉淀/故障');
    const oldChange = doc.changes.find((c) => c.name === name);
    assert.ok(oldChange, '斜杠 group 写入也计入改动清单');
    assert.equal(oldChange!.group, group, 'changes 记录真实落盘 group（无多余斜杠），前端可定位');
    assert.equal(oldChange!.action, 'update');
  });

  it('模型改写旧文档后中途被停止（cancelled）→ 已发生的改写不回滚且仍保留在 changes 审计中', async () => {
    const group = '专题记忆/事件治理';
    const name = `取消前已改写旧文档-${Date.now()}`;
    await seedOldDoc(group, name, '停止前的旧正文。');
    const ev = await createEvent(scope, { title: '中途停止保留改动审计', typeId: 'et_1' });

    let calls = 0;
    const cancelStream: StreamFn = async function* () {
      calls += 1;
      if (calls === 1) {
        yield { type: 'tool_calls', calls: [{ id: 'w1', name: 'ki_sync_relation', arguments: JSON.stringify({ group, relation: name, module_info: '停止前已落盘的新正文', vector: false }) }] };
      } else {
        // 第 1 轮工具已真实写盘：此刻触发取消，让 runToolRounds 回到循环头时 signal.aborted=true → aborted
        await cancelSinkRun(scope, ev.id);
        yield { type: 'tool_calls', calls: [{ id: 'noop', name: 'fs_ls', arguments: '{}' }] };
      }
      yield { type: 'usage', promptTokens: 5, completionTokens: 2 };
    };
    await startSinkRun(scope, ev.id, { deps: depsWithStream(cancelStream) });
    const doc = await waitSettled(ev.id, 8000);
    assert.equal(doc.status, 'cancelled');
    assert.equal(readKbBody(group, name), '停止前已落盘的新正文', '已写入的文档确实在库中未被回滚');
    const change = doc.changes.find((c) => c.name === name);
    assert.ok(change, '取消收口必须保留取消前已发生的写操作审计，不能落 changes:[] 误导用户');
    assert.equal(change!.action, 'update');
  });
});

describe('SinkChanges 合并纯函数口径', () => {
  it('buildSinkChangesFromTools：真实工具事实为准、reason 合并、同一文档多次写归一行', () => {
    const facts: SinkToolFact[] = [
      { kind: 'write', scope: 's1', group: 'g', name: '旧文档', preExists: true },
      { kind: 'write', scope: 's1', group: 'g', name: '旧文档', preExists: false },
      { kind: 'write', scope: 's1', group: 'g', name: '新文档', preExists: false },
      { kind: 'write', scope: 's1', group: 'g', name: '先建后删', preExists: false },
      { kind: 'delete-queued', scope: 's1', group: 'g', name: '先建后删', reason: '后发现重复' },
      { kind: 'delete-done', scope: 's1', group: 'g', name: '直删文档', reason: '护栏全过直删' },
    ];
    const reported: SinkChange[] = [
      { scope: 's1', group: 'g', name: '旧文档', action: 'update', reason: '修正写锁结论' },
      { scope: 's1', group: 'g', name: '幻觉文档', action: 'update', reason: '没调工具瞎报' },
    ];
    const out = buildSinkChangesFromTools(facts, reported);
    assert.equal(out.length, 4, '幻觉自报的「幻觉文档」剔除；同文档多次写合并为一行');
    assert.deepEqual(out.map((c) => [c.name, c.action]), [
      ['旧文档', 'update'],
      ['新文档', 'create'],
      ['先建后删', 'delete'],
      ['直删文档', 'delete'],
    ]);
    assert.equal(out[0]!.reason, '修正写锁结论');
    assert.match(out[3]!.reason, /已移入回收站/);
  });

  it('mergeSinkAuditChanges：computed 优先，cur.changes 中未覆盖的工具审计追加保留且不重复', () => {
    const computed: SinkChange[] = [{ scope: 's', group: 'g', name: 'a', action: 'update', reason: '真实改写' }];
    const existing: SinkChange[] = [
      { scope: 's', group: 'g', name: 'a', action: 'unlink', reason: '同文档旧审计不抢占首行' },
      { scope: 's', group: 'g', name: 'b', action: 'unlink', reason: '解绑审计保留' },
    ];
    const out = mergeSinkAuditChanges(existing, computed);
    assert.equal(out.length, 2);
    assert.equal(out[0]!.name, 'a');
    assert.equal(out[1]!.name, 'b');
    assert.equal(out[1]!.action, 'unlink');
  });
});
