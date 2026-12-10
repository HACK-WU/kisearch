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

import { streamTurn, packToolResult } from '../src/lib/agent-turn.js';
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
