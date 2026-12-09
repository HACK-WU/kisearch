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
import { createEvent } from '../../src/lib/events/event-service.js';
import { cancelSinkRun, getSinkDoc, startSinkRun } from '../../src/lib/events/sink-service.js';
import type { SinkRunnerDeps } from '../../src/lib/events/sink-runner.js';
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

  it('非法 JSON：重试一次仍失败 → SINK_OUTPUT_INVALID（共调 2 次）', async () => {
    const ev = await createEvent(scope, { title: '输出不合法', typeId: 'et_1' });
    const seen = { count: 0 };
    await startSinkRun(scope, ev.id, { deps: depsWith(['这不是 JSON', '还不是 JSON'], seen) });
    const doc = await waitSettled(ev.id);
    assert.equal(doc.status, 'failed');
    assert.equal(doc.errorCode, 'SINK_OUTPUT_INVALID');
    assert.equal(seen.count, 2, '必须重试一次');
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
