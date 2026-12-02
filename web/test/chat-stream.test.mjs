import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';
const root = fileURLToPath(new URL('..', import.meta.url));
const require = createRequire(import.meta.url);
const ts = require('typescript');
// Unit boundary: React hooks retain one instance; UI/DOM rendering is covered by the browser journey.
// Actual hook, reducer and SSE parser run unchanged; only event sources / fetch are controlled.
function load(relative, dependencies = {}) {
  const mod = { exports: {} };
  const code = ts.transpileModule(fs.readFileSync(path.join(root, relative), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  new Function('require', 'module', 'exports', code)((id) => dependencies[id] ?? require(id), mod, mod.exports);
  return mod.exports;
}
const hooks = { useCallback: (f) => f, useMemo: (f) => f(), useRef: (v) => ({ current: v }), useEffect: () => {} };
const tick = () => new Promise((resolve) => setImmediate(resolve));
function deferred() { let resolve; const promise = new Promise((r) => { resolve = r; }); return { promise, resolve }; }
function setup(events) {
  const { createChatStore } = load('src/chat/chatStore.ts');
  const store = createChatStore();
  const module = load('src/chat/useChatStream.ts', { react: hooks, '@/api/chatApi': { getConversation: async () => { throw new Error('unavailable in this test'); }, ...events }, '@/api/chatContract': { DEGRADED_LABELS: {} } });
  store.dispatch({ type: 'setActiveConv', convId: 'A' });
  return { store, api: module.useChatStream(store), getError: module.getStreamError };
}
const history = () => [
  { id: 'm1', role: 'user', content: 'old question' },
  { id: 'm2', role: 'assistant', content: 'old answer', sources: [{ doc: 'old' }] },
  { id: 'm3', role: 'user', content: 'later question' },
  { id: 'm4', role: 'assistant', content: 'later answer' },
];
describe('chat stream ownership and committed edit state', () => {
  it('keeps the background stream alive after switching conversation (REQ-20261202-004)', async () => {
    // ★ 语义反转：旧实现断言"切走后 A 的内容被拒绝"，新实现要求 A 继续推进。
    const oldGate = deferred();
    const { store, api } = setup({ streamMessage: async function* () {
      yield { type: 'meta', messageId: 'm2' };
      await oldGate.promise;
      yield { type: 'content', text: 'OLD_A' };
      yield { type: 'done', messageId: 'm2', sources: [] };
    } });
    const a = api.send('A', 'A question'); await tick();
    // 只切会话，**不 abort**（用户点会话 B 的路径）
    store.dispatch({ type: 'setActiveConv', convId: 'B' });
    oldGate.resolve();
    assert.equal(await a, true, '后台流应正常收到 done');

    // A 的桶走到结束 → 桶被清；且**不得**污染 B 的 messages（跨会话归属）
    assert.equal(store.getState().streamingByConv['A'], undefined);
    assert.deepEqual(store.getState().messages, [], 'A 的回答不得写进 B 的消息列表');
  });

  it('rejects stale content when the stream was explicitly aborted', async () => {
    const oldGate = deferred();
    const { store, api } = setup({ streamMessage: async function* (id) {
      yield { type: 'meta', messageId: 'm2' };
      await oldGate.promise;
      yield { type: 'content', text: 'LATE' };
      yield { type: 'done', messageId: 'm2', sources: [] };
    } });
    const a = api.send('A', 'A question'); await tick();
    api.abort('A');
    store.dispatch({ type: 'setActiveConv', convId: 'B' });
    oldGate.resolve(); await a;
    assert.deepEqual(store.getState().messages, [], '中止后的迟到帧不得落进任何会话');
  });

  it('keeps two conversations streaming at the same time without mixing content', async () => {
    const gateA = deferred(), gateB = deferred();
    const { store, api } = setup({ streamMessage: async function* (id) {
      yield { type: 'meta', messageId: id === 'A' ? 'm2' : 'm2' };   // ★ 故意同 id：跨会话重名
      if (id === 'A') {
        await gateA.promise;
        yield { type: 'content', text: 'FROM_A' };
        yield { type: 'done', messageId: 'm2', sources: [] };
      } else {
        await gateB.promise;
        yield { type: 'content', text: 'FROM_B' };
        yield { type: 'done', messageId: 'm2', sources: [] };
      }
    } });
    const a = api.send('A', 'A question'); await tick();
    const b = api.send('B', 'B question'); await tick();

    // 两条流各自的桶互不干扰
    assert.equal(store.getState().streamingByConv['A'].messageId, 'm2');
    assert.equal(store.getState().streamingByConv['B'].messageId, 'm2');

    // ★ 关键场景：用户在 A 生成中切到 B，然后 A 才收尾
    store.dispatch({ type: 'setActiveConv', convId: 'B' });
    gateA.resolve(); await a;
    assert.equal(store.getState().streamingByConv['A'], undefined, 'A 收尾后桶被清');
    assert.equal(store.getState().streamingByConv['B']?.active, true, 'B 仍在生成');
    assert.deepEqual(store.getState().messages, [], 'A 收尾时用户在看 B，A 的内容不得并入 B');

    gateB.resolve(); await b;
    assert.equal(store.getState().messages.at(-1).content, 'FROM_B');
    assert.equal(store.getState().streamingByConv['B'], undefined);
  });

  it('retains side maps for a background conversation that finishes while user watches another', async () => {
    // 审查修复项：跨会话收尾时旁挂 map（降级标记 / 思考分段）必须照样留存，
    // 否则切回 A 时生成过程中看到的两块内容会凭空消失（N17 要求标记"不得静默"）。
    const gateA = deferred();
    const { store, api } = setup({ streamMessage: async function* () {
      yield { type: 'meta', messageId: 'm2' };
      yield { type: 'reasoning', text: '先想一想' };
      yield { type: 'degraded', reason: 'semantic-degraded', message: '语义降级' };
      await gateA.promise;
      yield { type: 'content', text: 'A 的回答' };
      yield { type: 'done', messageId: 'm2', sources: [] };
    } });
    const a = api.send('A', 'A question'); await tick();
    store.dispatch({ type: 'setActiveConv', convId: 'B' });
    gateA.resolve(); await a;

    // 桶已清、messages 未被污染
    assert.equal(store.getState().streamingByConv['A'], undefined);
    assert.deepEqual(store.getState().messages, []);
    // 旁挂数据按 convId 留存（键含 A:）
    assert.equal(store.getState().degradedByMessage['A:m2']?.reason, 'semantic-degraded');
    assert.ok(store.getState().reasoningSegsByMessage['A:m2']?.length > 0);
  });

  it('accumulates instant ids when two streams finish without switching conversation', async () => {
    // 审查修复项：lastStreamedIds 原为每次覆盖 → 后收尾的那条把先收尾的 id 冲掉，
    // 已收尾消息会重播入场动画（"闪一下"）。
    // 注意：`setActiveConv` 会主动清空该数组（不跨会话继承动画标记，属设计行为），
    // 所以这里让两条流在**同一会话视角**下收尾，单测才能观察到累积。
    const gateA = deferred(), gateB = deferred();
    const { store, api } = setup({ streamMessage: async function* (id) {
      yield { type: 'meta', messageId: id === 'A' ? 'm2' : 'm3' };
      if (id === 'A') { await gateA.promise; yield { type: 'content', text: 'A' }; yield { type: 'done', messageId: 'm2', sources: [] }; }
      else { await gateB.promise; yield { type: 'content', text: 'B' }; yield { type: 'done', messageId: 'm3', sources: [] }; }
    } });
    const a = api.send('A', 'qa'); await tick();
    const b = api.send('B', 'qb'); await tick();
    // 两条都对着同一个 activeConvId 收尾（A 先、B 后）。两条的 id 都应留存：
    // 集合改为累积后，后收尾的那条不再冲掉前一条 → 已收尾消息不会重播入场动画。
    gateA.resolve(); await a;
    gateB.resolve(); await b;
    assert.deepEqual(store.getState().lastStreamedIds, ['m2', 'm3']);
  });
  it('syncs edited user and truncation on meta even when generation fails', async () => {
    const { store, api, getError } = setup({ streamEditMessage: async function* () {
      yield { type: 'meta', messageId: 'm5', discardedCount: 3 };
      yield { type: 'content', text: 'partial edited answer' };
      yield { type: 'error', code: 'LLM_UPSTREAM_ERROR', error: 'failed' };
    } });
    store.dispatch({ type: 'setMessages', messages: history() });
    assert.equal(await api.editAndResend('A', 'm1', 'new question'), false);
    assert.deepEqual(store.getState().messages.map((m) => m.content), ['new question', 'partial edited answer']);
    assert.equal(getError('A').code, 'LLM_UPSTREAM_ERROR');
  });
  it('does not truncate optimistic history when edit fails before meta', async () => {
    const { store, api } = setup({ streamEditMessage: async function* () { throw new Error('HTTP 409'); } });
    const messages = history(); store.dispatch({ type: 'setMessages', messages });
    await api.editAndResend('A', 'm1', 'new question');
    assert.equal(store.getState().messages, messages);
  });

  it('drops side-map entries of a conversation on streamDrop (no leak after delete)', async () => {
    // 审查修复项：旁挂 map 键为 `${convId}:${messageId}`，删除/归档会话后必须一并清理，
    // 否则条目永久残留（随会话数增长的内存泄漏）。**桶已收尾（无桶）时同样要清**。
    const { store } = setup({});
    store.dispatch({ type: 'streamStart', convId: 'A', messageId: 'm2', seq: 1 });
    store.dispatch({ type: 'streamContent', convId: 'A', text: '答' });
    store.dispatch({ type: 'streamDegraded', convId: 'A', mark: { reason: 'semantic-degraded', label: '降级' } });
    store.dispatch({ type: 'streamEnd', convId: 'A', seq: 1 });
    assert.ok(Object.keys(store.getState().degradedByMessage).some((k) => k.startsWith('A:')));
    assert.equal(store.getState().streamingByConv['A'], undefined, '收尾后桶已清');

    // 桶已不存在，但旁挂条目仍在 —— streamDrop 必须照样清掉
    store.dispatch({ type: 'streamDrop', convId: 'A' });
    assert.deepEqual(Object.keys(store.getState().degradedByMessage), []);
  });

  it('keeps other conversations side maps intact when dropping one', async () => {
    const { store } = setup({});
    for (const id of ['A', 'B']) {
      store.dispatch({ type: 'streamStart', convId: id, messageId: 'm2', seq: id === 'A' ? 1 : 2 });
      store.dispatch({ type: 'streamContent', convId: id, text: '答' });
      store.dispatch({ type: 'streamDegraded', convId: id, mark: { reason: 'semantic-degraded', label: '降级' } });
      store.dispatch({ type: 'streamEnd', convId: id, seq: id === 'A' ? 1 : 2 });
    }
    store.dispatch({ type: 'streamDrop', convId: 'A' });
    const keys = Object.keys(store.getState().degradedByMessage);
    assert.ok(!keys.some((k) => k.startsWith('A:')), 'A 的条目应被清');
    assert.ok(keys.some((k) => k.startsWith('B:')), 'B 的条目不得被误删');
  });
  it('keeps the old answer if regeneration stops without replacement content', async () => {
    const gate = deferred();
    const { store, api } = setup({ streamRegenerate: async function* () { yield { type: 'meta', messageId: 'm3' }; await gate.promise; } });
    const messages = history().slice(0, 2); store.dispatch({ type: 'setMessages', messages });
    const generation = api.regenerate('A'); await tick(); api.abort(); gate.resolve(); await generation;
    assert.equal(store.getState().messages, messages);
    // REQ-20261202-004：流结束后该会话的桶被删除（分桶后没有"全局 streaming 初值"）
    assert.equal(store.getState().streamingByConv['A'], undefined);
  });
  it('keeps the persisted old reply and labels failed regeneration content as local only', async () => {
    const { store, api } = setup({ streamRegenerate: async function* () {
      yield { type: 'meta', messageId: 'm3' }; yield { type: 'content', text: 'replacement' };
      yield { type: 'error', code: 'LLM_TIMEOUT', error: 'timeout' };
    } });
    store.dispatch({ type: 'setMessages', messages: history().slice(0, 2) });
    await api.regenerate('A');
    assert.equal(store.getState().messages.length, 3);
    assert.equal(store.getState().messages[1].content, 'old answer');
    assert.equal(store.getState().messages.at(-1).content, 'replacement');
    assert.match(store.getState().messages.at(-1).id, /^local-assistant-/);
    assert.equal(store.getState().messages.at(-1).sources, undefined);
  });
  it('does not retain the replaced answer tool summaries when regeneration performs no tools', async () => {
    const { store, api } = setup({ streamRegenerate: async function* () {
      yield { type: 'meta', messageId: 'm3' };
      yield { type: 'content', text: 'new answer without tools' };
      yield { type: 'done', messageId: 'm3', sources: [] };
    } });
    const messages = history().slice(0, 2);
    messages[1].progress = [{ phase: 'start', name: 'old tool' }, { phase: 'end', hits: 1 }];
    store.dispatch({ type: 'setMessages', messages });
    await api.regenerate('A');
    assert.equal(store.getState().messages.at(-1).content, 'new answer without tools');
    assert.equal(store.getState().messages.at(-1).progress, undefined);
    assert.equal(store.getState().messages.at(-1).sources, undefined);
  });
  it('coordinates the accepted optimistic user id without overwriting stream content', async () => {
    const read = deferred(), stream = deferred();
    const { store, api } = setup({
      getConversation: () => read.promise,
      streamMessage: async function* () {
        yield { type: 'meta', messageId: 'm2' };
        yield { type: 'content', text: 'partial' };
        await stream.promise;
        yield { type: 'error', code: 'LLM_TIMEOUT', error: 'timeout' };
      },
    });
    const generation = api.send('A', 'accepted'); await tick();
    read.resolve({ conv: { messages: [{ id: 'm1', role: 'user', content: 'accepted', at: 'server-time' }] } });
    await tick();
    assert.equal(store.getState().messages[0].id, 'm1');
    assert.equal(store.getState().streamingByConv['A'].content, 'partial');
    stream.resolve(); await generation;
    assert.equal(store.getState().messages[0].id, 'm1');
  });
  it('uses the committed user id from meta even if history reads are unavailable', async () => {
    let reads = 0;
    const { store, api } = setup({
      getConversation: async () => { reads++; throw new Error('offline'); },
      streamMessage: async function* () {
        yield { type: 'meta', messageId: 'm2', userMessageId: 'm1' };
        yield { type: 'content', text: 'partial' };
        yield { type: 'error', code: 'LLM_TIMEOUT', error: 'timeout' };
      },
    });
    await api.send('A', 'accepted');
    assert.equal(store.getState().messages[0].id, 'm1');
    assert.equal(store.getState().messages[0].content, 'accepted');
    assert.equal(store.getState().messages.at(-1).content, 'partial');
    assert.equal(reads, 0);
  });
  it('rejects a late accepted-user reconciliation after another conversation is selected', async () => {
    const read = deferred(), stream = deferred();
    const { store, api } = setup({
      getConversation: () => read.promise,
      streamMessage: async function* () { yield { type: 'meta', messageId: 'm2' }; await stream.promise; },
    });
    const generation = api.send('A', 'accepted'); await tick();
    api.abort(); store.dispatch({ type: 'setActiveConv', convId: 'B' });
    read.resolve({ conv: { messages: [{ id: 'm1', role: 'user', content: 'accepted' }] } });
    await tick();
    assert.equal(store.getState().messages.length, 0);
    stream.resolve(); await generation;
  });
  it('does not allow regeneration retry for an unconfirmed rejected send', async () => {
    const { store, api, getError } = setup({ streamMessage: async function* () { throw Object.assign(new Error('HTTP 409'), { status: 409 }); } });
    await api.send('A', 'rejected');
    assert.equal(store.getState().messages.length, 0);
    assert.equal(getError('A').accepted, false);
    assert.equal(getError('A').retryable, false);
  });
  it('keeps a question explicitly unconfirmed when stopped before the server acknowledgement', async () => {
    const gate = deferred();
    const { store, api, getError } = setup({ streamMessage: async function* () { await gate.promise; } });
    const pending = api.send('A', 'possibly committed'); await tick();
    api.abort(); gate.resolve(); await pending;
    assert.equal(store.getState().messages[0].content, 'possibly committed');
    assert.match(store.getState().messages[0].id, /^local-user-/);
    assert.equal(getError('A').code, 'REQUEST_UNCONFIRMED');
    assert.equal(getError('A').retryable, false);
  });
  it('marks a graceful EOF without a terminal event as interrupted', async () => {
    const { store, api, getError } = setup({ streamMessage: async function* () { yield { type: 'meta', messageId: 'm2' }; yield { type: 'content', text: 'partial' }; } });
    assert.equal(await api.send('A', 'question'), false);
    assert.equal(store.getState().messages.at(-1).content, 'partial');
    assert.equal(getError('A').code, 'STREAM_INTERRUPTED');
  });
});

describe('actual SSE parser with controlled HTTP body', () => {
  it('does not emit already buffered frames after abort and cancels the reader', async () => {
    const priorFetch = globalThis.fetch; let cancelled = false;
    globalThis.fetch = async () => new Response(new ReadableStream({
      start(controller) { controller.enqueue(new TextEncoder().encode('data: {"type":"meta","messageId":"m2"}\n\ndata: {"type":"content","text":"late"}\n\n')); },
      cancel() { cancelled = true; },
    }));
    try {
      const { streamMessage } = load('src/api/chatApi.ts', {
        '@/lib/authEvents': { notifyUnauthorized: () => {} },
      });
      const ctrl = new AbortController(); const iterator = streamMessage('A', 'question', ctrl.signal);
      assert.equal((await iterator.next()).value.type, 'meta'); ctrl.abort();
      assert.equal((await iterator.next()).done, true); assert.equal(cancelled, true);
    } finally { globalThis.fetch = priorFetch; }
  });
});

it('preserves actual tool response text through SSE consumption and stream completion', async () => {
  const response = { text: '{"ok":true,"results":[{"originalExcerpt":"完整正文"}]}', originalChars: 50, truncated: false };
  const { store, api } = setup({ streamMessage: async function* () {
    yield { type: 'meta', messageId: 'm2' };
    yield { type: 'tool_start', name: 'kb_search', mode: 'hybrid', query: 'question' };
    yield { type: 'tool_end', hits: 1, durationMs: 3, response };
    yield { type: 'content', text: 'answer' };
    yield { type: 'done', messageId: 'm2', sources: [] };
  } });
  assert.equal(await api.send('A', 'question'), true);
  // REQ-20261202-004：旁挂 map 的键带 convId（m{seq} 跨会话重名）
  assert.deepEqual(store.getState().progressByMessage['A:m2'][1].response, response);
});
