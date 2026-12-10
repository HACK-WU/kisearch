/**
 * agent-turn.test.ts —— 公共原语的行为钉（B0 · P1 降级路径）
 *
 * 背景：`streamTurn` / `packToolResult` 是 analysis 与 sink（AI 沉淀）共用的两段机械逻辑。
 * 它们本身很小，但踩过两类真缺陷，必须由用例锁住：
 *   1. **参数形状**：曾把整个 options 当第一个参数传给 `streamChat`，导致「LLM 配好了却报未配置模型」；
 *   2. **图片顺序**：先 `serializeToolResponse` 再抽 base64，会撞穿上限把图截坏。
 *
 * 覆盖：
 *   · streamTurn：content/thinking/usage 累加、tool_calls 末片获胜、thinking/content 回调顺序、异常上抛、
 *     timeouts/llm/signal 原样透传
 *   · packToolResult：标签包裹、文本截断、图片先抽 base64 再序列化、旧图片降级、标签可自定义
 *
 * 运行：env -u NODE_OPTIONS -u BASH_ENV npx jiti test/agent-turn.test.ts
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { streamTurn, packToolResult, runToolRounds } from '../src/lib/agent-turn.js';
import type { AgentToolEntry, RunToolRoundsInput, ToolRoundEvent } from '../src/lib/agent-turn.js';
import type { ChatTurn, LlmStreamPart, StreamChatOptions, ToolDef } from '../src/lib/chat/llm-client.js';

const LLM = { baseURL: 'http://unit.test', apiKey: 'k', model: 'm' };

const TOOLS: ToolDef[] = [
  {
    type: 'function',
    function: { name: 'ki_search', description: '检索', parameters: { type: 'object', properties: {} } },
  },
];

/** 造一个按给定分片产出的流函数，并把调用参数记录下来供断言 */
function fakeStream(parts: LlmStreamPart[], seen?: { messages?: ChatTurn[]; opts?: StreamChatOptions }) {
  return async function* (messages: ChatTurn[], opts?: StreamChatOptions): AsyncGenerator<LlmStreamPart> {
    if (seen) {
      seen.messages = messages;
      seen.opts = opts;
    }
    for (const p of parts) yield p;
  };
}

describe('streamTurn · 累加', () => {
  it('content / thinking 分别累加，usage 多片求和', async () => {
    const res = await streamTurn({
      messages: [{ role: 'user', content: 'hi' }],
      tools: TOOLS,
      llm: LLM,
      signal: new AbortController().signal,
      streamFn: fakeStream([
        { type: 'reasoning', text: '想' },
        { type: 'reasoning', text: '一下' },
        { type: 'content', text: '答' },
        { type: 'content', text: '案' },
        { type: 'usage', promptTokens: 10, completionTokens: 2 },
        { type: 'usage', promptTokens: 5, completionTokens: 3 },
      ]),
    });
    assert.equal(res.content, '答案');
    assert.equal(res.thinking, '想一下');
    assert.equal(res.promptTokens, 15);
    assert.equal(res.completionTokens, 5);
    assert.deepEqual(res.calls, []);
  });

  it('tool_calls 以最后一片为准（一轮只有一个终止片）', async () => {
    const res = await streamTurn({
      messages: [],
      tools: TOOLS,
      llm: LLM,
      signal: new AbortController().signal,
      streamFn: fakeStream([
        { type: 'tool_calls', calls: [{ id: 'a', name: 'x', arguments: '{}' }] },
        { type: 'tool_calls', calls: [{ id: 'b', name: 'ki_search', arguments: '{"q":"1"}' }] },
      ]),
    });
    assert.deepEqual(res.calls, [{ id: 'b', name: 'ki_search', arguments: '{"q":"1"}' }]);
  });

  it('content 回调逐片触发且带累计值（追问运行态依赖它，见 #82）', async () => {
    const seen: Array<[string, string]> = [];
    const res = await streamTurn({
      messages: [],
      tools: TOOLS,
      llm: LLM,
      signal: new AbortController().signal,
      streamFn: fakeStream([
        { type: 'content', text: '答' },
        { type: 'content', text: '案' },
      ]),
      onContent: async (chunk, accumulated) => {
        await new Promise<void>((r) => setImmediate(r));
        seen.push([chunk, accumulated]);
      },
    });
    assert.deepEqual(seen, [['答', '答'], ['案', '答案']]);
    assert.equal(res.content, '答案');
  });

  it('thinking 回调逐片触发且带累计值（顺序即分片顺序）', async () => {
    const seen: Array<[string, string]> = [];
    await streamTurn({
      messages: [],
      tools: TOOLS,
      llm: LLM,
      signal: new AbortController().signal,
      streamFn: fakeStream([
        { type: 'reasoning', text: 'A' },
        { type: 'reasoning', text: 'B' },
        { type: 'reasoning', text: 'C' },
      ]),
      onThinking: async (chunk, accumulated) => {
        // 模拟落盘：异步回调必须被 await，否则顺序会乱
        await new Promise<void>((r) => setImmediate(r));
        seen.push([chunk, accumulated]);
      },
    });
    assert.deepEqual(seen, [['A', 'A'], ['B', 'AB'], ['C', 'ABC']]);
  });
});

describe('streamTurn · 透传与异常', () => {
  it('llm / tools / signal / timeouts 原样交给流函数（防"options 当第一个参数"回归）', async () => {
    const seen: { messages?: ChatTurn[]; opts?: StreamChatOptions } = {};
    const messages: ChatTurn[] = [{ role: 'user', content: 'q' }];
    const ac = new AbortController();
    await streamTurn({
      messages,
      tools: TOOLS,
      llm: LLM,
      signal: ac.signal,
      timeouts: { requestTimeoutMs: 111, firstByteTimeoutMs: 222, idleTimeoutMs: 333 },
      streamFn: fakeStream([{ type: 'content', text: 'ok' }], seen),
    });
    assert.equal(seen.messages, messages, 'messages 必须是第一个参数（同一引用）');
    assert.deepEqual(seen.opts?.llm, LLM);
    assert.deepEqual(seen.opts?.tools, TOOLS);
    assert.equal(seen.opts?.signal, ac.signal);
    assert.equal(seen.opts?.requestTimeoutMs, 111);
    assert.equal(seen.opts?.firstByteTimeoutMs, 222);
    assert.equal(seen.opts?.idleTimeoutMs, 333);
  });

  it('未传 timeouts 时不写这三个键（交给上游默认）', async () => {
    const seen: { opts?: StreamChatOptions } = {};
    await streamTurn({
      messages: [],
      tools: TOOLS,
      llm: LLM,
      signal: new AbortController().signal,
      streamFn: fakeStream([{ type: 'content', text: 'ok' }], seen),
    });
    assert.equal('requestTimeoutMs' in (seen.opts ?? {}), false);
    assert.equal('firstByteTimeoutMs' in (seen.opts ?? {}), false);
    assert.equal('idleTimeoutMs' in (seen.opts ?? {}), false);
  });

  it('流内异常一律上抛（超时重试由调用方决定，不在原语里吞）', async () => {
    const boom = new Error('upstream boom');
    async function* failing(): AsyncGenerator<LlmStreamPart> {
      yield { type: 'content', text: '半截' };
      throw boom;
    }
    await assert.rejects(
      streamTurn({
        messages: [],
        tools: TOOLS,
        llm: LLM,
        signal: new AbortController().signal,
        streamFn: failing,
      }),
      (err: unknown) => err === boom,
    );
  });
});

describe('packToolResult · 文本结果', () => {
  it('按标签包裹并 push 一条 tool 消息；chars 与 text 同口径', () => {
    const messages: ChatTurn[] = [];
    const out = packToolResult({
      messages,
      toolCallId: 'call_1',
      result: { ok: true, n: 1 },
      tag: 'kb_doc',
      maxChars: 10_000,
    });
    assert.equal(messages.length, 1);
    assert.equal(messages[0]!.role, 'tool');
    assert.equal(messages[0]!.tool_call_id, 'call_1');
    assert.equal(typeof messages[0]!.content, 'string');
    assert.match(String(messages[0]!.content), /^<kb_doc>\n[\s\S]+\n<\/kb_doc>$/);
    assert.equal(String(messages[0]!.content).includes(out.text), true);
    assert.equal(out.chars, out.text.length);
    assert.equal(out.images, 0);
    assert.equal(out.imageResult, false);
  });

  it('超上限时截断（序列化文本不再包含尾部内容）', () => {
    const huge = 'x'.repeat(50_000);
    const out = packToolResult({
      messages: [],
      toolCallId: 'c',
      result: { ok: true, blob: huge },
      tag: 'kb_doc',
      maxChars: 500,
    });
    assert.equal(out.text.includes('x'.repeat(600)), false);
    assert.equal(out.chars <= 700, true, `chars=${out.chars} 应被截到上限附近`);
  });

  it('标签可自定义（sink 侧用不同标签区分写入回执）', () => {
    const messages: ChatTurn[] = [];
    packToolResult({
      messages,
      toolCallId: 'c',
      result: { ok: true },
      tag: 'sink_write_result',
      maxChars: 10_000,
    });
    assert.match(String(messages[0]!.content), /^<sink_write_result>/);
  });
});

describe('packToolResult · 图片结果', () => {
  /** 与 `ToolImageResult` 同形；data 用短 base64 占位（不写真图） */
  const IMG = {
    kind: 'images' as const,
    text: '已取图 1 张',
    images: [{ ref: 'a#1', mimeType: 'image/png', data: 'QUJD', bytes: 3 }],
  };

  it('先抽 base64 再序列化：落盘文本不含 data', () => {
    const messages: ChatTurn[] = [];
    const out = packToolResult({
      messages,
      toolCallId: 'c',
      result: IMG,
      tag: 'kb_doc',
      maxChars: 10_000,
    });
    assert.equal(out.imageResult, true);
    assert.equal(out.images, 1);
    assert.equal(out.text.includes('QUJD'), false, '展示/落盘文本绝不能带 base64');
    assert.equal(out.text.includes('a#1'), true, '但要保留 ref 供排查');
  });

  it('tool 消息是 parts：text + image_url，且文本仍带标签', () => {
    const messages: ChatTurn[] = [];
    packToolResult({ messages, toolCallId: 'c', result: IMG, tag: 'kb_doc', maxChars: 10_000 });
    const content = messages[0]!.content;
    assert.equal(Array.isArray(content), true);
    const parts = content as Array<{ type: string; text?: string }>;
    assert.equal(parts.filter((p) => p.type === 'image_url').length, 1);
    const textPart = parts.find((p) => p.type === 'text');
    assert.match(textPart?.text ?? '', /^<kb_doc>/);
  });

  it('push 前降级更早的图片（任何时刻最多一条带图消息）', () => {
    const older: ChatTurn = {
      role: 'tool',
      tool_call_id: 'old',
      content: [{ type: 'text', text: '<kb_doc>旧图</kb_doc>' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,OLD' } }],
    };
    const messages: ChatTurn[] = [older];
    packToolResult({ messages, toolCallId: 'new', result: IMG, tag: 'kb_doc', maxChars: 10_000 });

    assert.equal(typeof messages[0]!.content, 'string', '旧图片消息必须降级成字符串');
    assert.match(String(messages[0]!.content), /\[图片×1（已省略/);
    assert.equal(Array.isArray(messages[1]!.content), true, '新消息仍带图');
  });
});

// ─── 轮次骨架 runToolRounds（事件 #141 · L3）──────────────────

/** 按「每轮分片」脚本产出；记录每次调用的 messages 快照与 opts */
function scriptedStream(
  turns: LlmStreamPart[][],
  seen?: Array<{ messages: ChatTurn[]; opts?: StreamChatOptions }>,
) {
  let i = 0;
  return async function* (messages: ChatTurn[], opts?: StreamChatOptions): AsyncGenerator<LlmStreamPart> {
    seen?.push({ messages: messages.map((m) => ({ ...m })), opts });
    const parts = turns[i++] ?? [];
    for (const p of parts) yield p;
  };
}

function fakeEntry(name: string, impl: (args: Record<string, unknown>) => Promise<unknown>) {
  const calls: Array<Record<string, unknown>> = [];
  const entry: AgentToolEntry = {
    name,
    run: async (args) => {
      calls.push(args);
      return impl(args);
    },
  };
  return { entry, calls };
}

function baseInput(over: Partial<RunToolRoundsInput>): RunToolRoundsInput {
  return {
    messages: [{ role: 'user', content: 'q' }],
    tools: TOOLS,
    llm: LLM,
    signal: new AbortController().signal,
    streamFn: scriptedStream([[{ type: 'content', text: 'ok' }]]),
    resolveTool: () => undefined,
    tagFor: () => 'kb_doc',
    maxChars: 10_000,
    ...over,
  };
}

describe('runToolRounds · 基本流程', () => {
  it('无工具调用直接终答：不 push assistant，rounds=0、turns=1', async () => {
    const messages: ChatTurn[] = [{ role: 'user', content: 'q' }];
    const res = await runToolRounds(baseInput({
      messages,
      streamFn: scriptedStream([[{ type: 'content', text: '答' }, { type: 'usage', promptTokens: 3, completionTokens: 1 }]]),
    }));
    assert.equal(res.finalText, '答');
    assert.equal(res.stopReason, 'final');
    assert.equal(res.rounds, 0);
    assert.equal(res.turns, 1);
    assert.equal(res.promptTokens, 3);
    assert.equal(messages.length, 1, '终答轮不 push assistant');
  });

  it('单工具分发：assistant(tool_calls) + tool 消息形状正确，tag 用 result', async () => {
    const messages: ChatTurn[] = [{ role: 'user', content: 'q' }];
    const { entry, calls } = fakeEntry('ki_search', async () => ({ ok: true, hits: 1 }));
    const kinds: Array<[string, string]> = [];
    const after: ToolRoundEvent[] = [];
    const res = await runToolRounds(baseInput({
      messages,
      resolveTool: (n) => (n === 'ki_search' ? entry : undefined),
      tagFor: (n, kind) => { kinds.push([n, kind]); return 'kb_doc'; },
      afterTool: (e) => { after.push(e); },
      streamFn: scriptedStream([
        [{ type: 'tool_calls', calls: [{ id: 'c1', name: 'ki_search', arguments: '{"q":"x"}' }] }],
        [{ type: 'content', text: 'done' }],
      ]),
    }));
    assert.equal(res.finalText, 'done');
    assert.equal(res.rounds, 1);
    assert.deepEqual(calls, [{ q: 'x' }]);
    assert.deepEqual(kinds, [['ki_search', 'result']]);
    assert.equal(after.length, 1);
    assert.equal(after[0]!.packed?.chars! > 0, true);
    const assistant = messages[1]!;
    assert.equal(assistant.role, 'assistant');
    assert.deepEqual(assistant.tool_calls?.[0]?.function, { name: 'ki_search', arguments: '{"q":"x"}' });
    assert.equal(messages[2]!.role, 'tool');
    assert.equal(messages[2]!.tool_call_id, 'c1');
  });

  it('未授权工具：reject tag + 错误体，继续下一个 call', async () => {
    const messages: ChatTurn[] = [{ role: 'user', content: 'q' }];
    const kinds: string[] = [];
    const res = await runToolRounds(baseInput({
      messages,
      tagFor: (_n, kind) => { kinds.push(kind); return 'kb_doc'; },
      streamFn: scriptedStream([
        [{ type: 'tool_calls', calls: [{ id: 'c1', name: 'nope', arguments: '{}' }] }],
        [{ type: 'content', text: 'done' }],
      ]),
    }));
    assert.equal(res.finalText, 'done');
    assert.deepEqual(kinds, ['reject']);
    assert.match(String(messages[2]!.content), /未启用或不存在/);
  });

  it('参数不是合法 JSON：reject tag，不调用 entry', async () => {
    const { entry, calls } = fakeEntry('ki_search', async () => ({ ok: true }));
    const kinds: string[] = [];
    const res = await runToolRounds(baseInput({
      resolveTool: () => entry,
      tagFor: (_n, kind) => { kinds.push(kind); return 'kb_doc'; },
      streamFn: scriptedStream([
        [{ type: 'tool_calls', calls: [{ id: 'c1', name: 'ki_search', arguments: '{bad' }] }],
        [{ type: 'content', text: 'done' }],
      ]),
    }));
    assert.equal(res.finalText, 'done');
    assert.deepEqual(kinds, ['reject']);
    assert.equal(calls.length, 0);
  });

  it('beforeTool 拦截：reject tag，不调用 entry', async () => {
    const { entry, calls } = fakeEntry('ki_get_image', async () => ({ ok: true }));
    const kinds: string[] = [];
    await runToolRounds(baseInput({
      resolveTool: () => entry,
      tagFor: (_n, kind) => { kinds.push(kind); return 'kb_doc'; },
      beforeTool: () => ({ reject: { error: '额度已用完' } }),
      streamFn: scriptedStream([
        [{ type: 'tool_calls', calls: [{ id: 'c1', name: 'ki_get_image', arguments: '{}' }] }],
        [{ type: 'content', text: 'done' }],
      ]),
    }));
    assert.deepEqual(kinds, ['reject']);
    assert.equal(calls.length, 0);
  });
});

describe('runToolRounds · abort 与强制作答', () => {
  it('工具执行中 abort：afterRound 仍执行，晚返回结果不打包', async () => {
    const ac = new AbortController();
    const messages: ChatTurn[] = [{ role: 'user', content: 'q' }];
    const { entry } = fakeEntry('ki_search', async () => {
      ac.abort();
      return { ok: true, late: true };
    });
    let afterToolCalled = false;
    let afterRoundEvents: ToolRoundEvent[] = [];
    const res = await runToolRounds(baseInput({
      messages,
      signal: ac.signal,
      resolveTool: () => entry,
      afterTool: () => { afterToolCalled = true; },
      afterRound: (e) => { afterRoundEvents = e.events; },
      streamFn: scriptedStream([
        [{ type: 'tool_calls', calls: [{ id: 'c1', name: 'ki_search', arguments: '{}' }] }],
      ]),
    }));
    assert.equal(res.stopReason, 'aborted');
    assert.equal(afterToolCalled, false, '晚返回不得触发 afterTool');
    assert.equal(afterRoundEvents.length, 0, 'events 不含晚返回条目');
    assert.equal(messages.some((m) => m.role === 'tool'), false, '不打包 tool 消息');
  });

  it('maxRounds + forceAnswer：撤 tools 并注入消息，返回 final', async () => {
    const messages: ChatTurn[] = [{ role: 'user', content: 'q' }];
    const { entry } = fakeEntry('ki_search', async () => ({ ok: true }));
    const seen: Array<{ messages: ChatTurn[]; opts?: StreamChatOptions }> = [];
    const res = await runToolRounds(baseInput({
      messages,
      maxRounds: 1,
      forceAnswer: () => ({ role: 'user', content: '请给结论' }),
      resolveTool: () => entry,
      streamFn: scriptedStream([
        [{ type: 'tool_calls', calls: [{ id: 'c1', name: 'ki_search', arguments: '{}' }] }],
        [{ type: 'content', text: '结论' }],
      ], seen),
    }));
    assert.equal(res.finalText, '结论');
    assert.equal(res.stopReason, 'final');
    assert.equal(seen[1]!.opts?.tools?.length, 0, '强制作答轮撤 tools');
    assert.equal(messages.some((m) => m.role === 'user' && m.content === '请给结论'), true);
  });

  it('钩子顺序：beforeRound → onTurnProduced → beforeTool → afterTool → afterRound', async () => {
    const seq: string[] = [];
    const { entry } = fakeEntry('ki_search', async () => ({ ok: true }));
    await runToolRounds(baseInput({
      resolveTool: () => entry,
      beforeRound: (round) => { seq.push(`beforeRound:${round}`); },
      onTurnProduced: (round) => { seq.push(`onTurnProduced:${round}`); },
      beforeTool: (call) => { seq.push(`beforeTool:${call.id}`); return null; },
      afterTool: (e) => { seq.push(`afterTool:${e.call.id}`); },
      afterRound: (e) => { seq.push(`afterRound:${e.round}`); },
      streamFn: scriptedStream([
        [{ type: 'tool_calls', calls: [{ id: 'c1', name: 'ki_search', arguments: '{}' }] }],
        [{ type: 'content', text: 'done' }],
      ]),
    }));
    assert.deepEqual(seq, [
      'beforeRound:0', 'onTurnProduced:0', 'beforeTool:c1', 'afterTool:c1',
      'afterRound:1', 'beforeRound:1',
    ]);
  });

  it('onTurnProduced 先于 assistant push（ask 过渡语步骤依赖此时机）', async () => {
    const messages: ChatTurn[] = [{ role: 'user', content: 'q' }];
    let sawAssistant = false;
    await runToolRounds(baseInput({
      messages,
      onTurnProduced: () => { sawAssistant = messages.some((m) => m.role === 'assistant'); },
      streamFn: scriptedStream([
        [{ type: 'tool_calls', calls: [{ id: 'c1', name: 'ki_search', arguments: '{}' }] }],
        [{ type: 'content', text: 'done' }],
      ]),
      resolveTool: () => undefined,
    }));
    assert.equal(sawAssistant, false, 'onTurnProduced 时尚未 push assistant');
    assert.equal(messages.some((m) => m.role === 'assistant'), true, '之后仍会 push');
  });

  it('末条为 tool 的续跑态可正常进入循环（analysis resume）', async () => {
    const messages: ChatTurn[] = [
      { role: 'user', content: 'q' },
      { role: 'assistant', content: '', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'ki_search', arguments: '{}' } }] },
      { role: 'tool', tool_call_id: 'c1', content: '<kb_doc>已读</kb_doc>' },
    ];
    const res = await runToolRounds(baseInput({ messages }));
    assert.equal(res.stopReason, 'final');
    assert.equal(res.finalText, 'ok');
  });

  it('onTurnError 返回 retry 时同轮重来，成功后继续', async () => {
    let attempts = 0;
    const res = await runToolRounds(baseInput({
      onTurnError: () => (attempts++ < 1 ? 'retry' : 'throw'),
      streamFn: (async function* () {
        attempts += 0;
        if (attempts === 0) throw new Error('timeout');
        yield { type: 'content', text: 'retried' } as LlmStreamPart;
      }) as unknown as RunToolRoundsInput['streamFn'],
    }));
    assert.equal(res.finalText, 'retried');
    assert.equal(res.turns, 1);
  });
});
