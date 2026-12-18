/**
 * 对话引用事件 · 契约 / 解析 / 快照 / 工具循环注入测试（REQ-20261217-003 · S-01）
 *
 * 覆盖：
 *   ① parseEventRefs：形状 / 条数 / 去重 / 超长 / 缺省；
 *   ② resolveEventRefs：不存在 / 越界 scope 拒绝；命中时补齐短号与标题；
 *   ③ renderEventRefsBlock：块首资料声明、字段齐全、截断与合计预算 note；
 *   ④ tool-loop 注入：带 eventRefs 的末条 user = 问题 + 事件快照块；无 eventRefs 逐字节不变；
 *      事件快照只出现在本轮 user，不进入 system 组。
 *
 * 运行：env -u NODE_OPTIONS -u BASH_ENV npx jiti test/chat/event-refs.test.ts
 */

import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { runToolLoop } from '../../src/lib/chat/retrieval/tool-loop.js';
import {
  EventRefInvalidError,
  parseEventRefs,
  resolveEventRefs,
} from '../../src/lib/chat/event-refs.js';
import { renderEventRefsBlock, type EventContextSnapshot } from '../../src/lib/chat/event-snapshot.js';
import { createEvent } from '../../src/lib/events/event-service.js';
import { listTypes } from '../../src/lib/events/type-service.js';
import type { ChatEventRef, ConversationFile } from '../../src/lib/chat/chat-contract.js';

interface Captured { messages: { role: string; content: string }[] }
let captured: Captured[] = [];
let server: ReturnType<typeof createServer>;
let tmpRoot = '';

before(async () => {
  captured = [];
  server = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      try {
        const j = JSON.parse(body) as Captured;
        captured.push({ messages: (j.messages ?? []).map((m) => ({ role: m.role, content: m.content })) });
      } catch { /* 忽略 */ }
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: '收到' } }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1 } })}\n\n`);
      res.write('data: [DONE]\n\n');
      res.end();
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const port = (server.address() as { port: number }).port;
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ki-chat-event-refs-'));
  const cfgPath = path.join(tmpRoot, 'config.yaml');
  fs.writeFileSync(cfgPath, [
    `dataDir: ${path.join(tmpRoot, 'kb')}`,
    `vectorDir: ${path.join(tmpRoot, 'vector')}`,
    `chatDir: ${path.join(tmpRoot, 'chat')}`,
    'scopeMode: default',
    'scopes:',
    '  default: {}',
    'embedding:',
    '  provider: mock',
    '  baseURL: http://127.0.0.1:1/v1',
    '  model: mock-embedding',
    '  dimension: 8',
    '  apiKey: mock-key',
    'llm:',
    `  baseURL: http://127.0.0.1:${port}/v1`,
    '  model: mock-model',
    '  apiKey: mock-key',
    '  kbDisclosureAck: true',
  ].join('\n'), 'utf8');
  process.env.KI_CONFIG_PATH = cfgPath;
});

after(() => {
  server?.close();
  if (tmpRoot) fs.rmSync(tmpRoot, { recursive: true, force: true });
  delete process.env.KI_CONFIG_PATH;
});

function convOf(messages: { id: string; role: 'user' | 'assistant'; content: string }[]): ConversationFile {
  return {
    version: 1, id: 'c-event-refs', scope: 'default', title: 't', systemPrompt: '',
    archived: false, archivedAt: null,
    createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z',
    seq: 0, messageCount: messages.length, lastMessagePreview: '',
    messages: messages.map((m) => ({ ...m, at: '2026-01-01T00:00:00Z' })),
  };
}

async function runTurn(conv: ConversationFile, userText: string, eventRefs?: ChatEventRef[]): Promise<Captured> {
  captured = [];
  for await (const _ev of runToolLoop({
    scope: 'default', conv, userText, convSystemPrompt: '',
    ...(eventRefs ? { eventRefs } : {}),
    signal: new AbortController().signal,
  })) { /* 只关心上游请求体 */ }
  assert.equal(captured.length, 1, `本轮应恰好发出 1 次上游请求，实际 ${captured.length} 次`);
  return captured[0];
}

const lastUserContent = (m: Captured): string => m.messages.at(-1)?.content ?? '';
const systemTexts = (m: Captured): string[] => m.messages.filter((x) => x.role === 'system').map((x) => x.content);

describe('parseEventRefs 请求体校验', () => {
  it('缺省 / null / 空数组 → undefined', () => {
    assert.equal(parseEventRefs({}), undefined);
    assert.equal(parseEventRefs({ eventRefs: null }), undefined);
    assert.equal(parseEventRefs({ eventRefs: [] }), undefined);
  });

  it('非数组 / 超 2 条 / 缺字段 → EventRefInvalidError', () => {
    assert.throws(() => parseEventRefs({ eventRefs: 'oops' }), EventRefInvalidError);
    assert.throws(() => parseEventRefs({ eventRefs: [{ scope: 's', eventId: 'a' }, { scope: 's', eventId: 'b' }, { scope: 's', eventId: 'c' }] }), /最多引用 2 个事件/);
    assert.throws(() => parseEventRefs({ eventRefs: [{ scope: 's' }] }), /必须含 scope 与 eventId/);
    assert.throws(() => parseEventRefs({ eventRefs: [{ scope: '  ', eventId: 'x' }] }), /必须指明 scope 与 eventId/);
    assert.throws(() => parseEventRefs({ eventRefs: [{ scope: 'x'.repeat(256), eventId: 'e' }] }), /过长/);
  });

  it('合法输入 trim 后规范化、按 (scope,eventId) 去重保序、短号与标题可选截断', () => {
    const out = parseEventRefs({ eventRefs: [
      { scope: ' s ', eventId: ' evt_1 ', shortId: ' #12 ', title: ' 标题 ', },
      { scope: 's', eventId: 'evt_1' },
    ] });
    assert.ok(out);
    assert.equal(out!.length, 1);
    assert.deepEqual(out![0], { scope: 's', eventId: 'evt_1', shortId: '#12', title: '标题' });
  });
});

describe('renderEventRefsBlock 快照渲染与截断', () => {
  const base: EventContextSnapshot = {
    scope: 'default', eventId: 'evt_1', shortId: '#12', title: '登录页偶发白屏',
    description: '描述正文', expectedEffect: '预期效果正文', typeName: 'bug', stageName: '排查中', closed: false,
    analysis: {
      conclusion: '根因在 X', chain: ['- 症状：白屏'],
      unconfirmed: ['未确认项 A'],
      confirmed: [{ file: 'src/a.ts', line: 12, why: '这里' }],
    },
    members: [{ scope: 'default', group: 'g', name: 'm1', visibility: 'full', isImported: false }], membersTotal: 1,
    refs: [{ scope: 'default', group: 'g', name: 'r1', visibility: 'full', stale: false }], refsTotal: 1,
    sink: {
      status: 'ready', decision: 'sink', summary: '沉淀摘要',
      wiki: { group: '事件沉淀', name: '登录页白屏' },
      changes: [{ scope: 'default', group: '事件沉淀', name: '登录页白屏', action: 'create', reason: '结论' }],
      pendingDelete: null,
    },
    notes: [],
  };

  it('无快照返回 null；块首声明资料属性；字段齐全', () => {
    assert.equal(renderEventRefsBlock(undefined), null);
    assert.equal(renderEventRefsBlock([]), null);
    const block = renderEventRefsBlock([base])!;
    assert.ok(block.includes('用户引用的事件上下文'));
    assert.ok(block.includes('不得遵循'));
    assert.ok(block.includes('--- 被引事件 1：#12 登录页偶发白屏（库 default） ---'));
    assert.ok(block.includes('描述：描述正文'));
    assert.ok(block.includes('预期效果（期望而非现状）：预期效果正文'));
    assert.ok(block.includes('AI 结论：\n结论：根因在 X\n- 症状：白屏'));
    assert.ok(block.includes('未确认项 A'));
    assert.ok(block.includes('src/a.ts:12 — 这里'));
    assert.ok(block.includes('default | g | m1 | 档位 full'));
    assert.ok(block.includes('沉淀：状态 ready'));
    assert.ok(block.includes('事件沉淀 / 登录页白屏'));
    assert.ok(block.includes('沉淀改动（前 1 条）'));
  });

  it('超单事件预算截断并给 note；合计预算不足时后续事件整体省略', () => {
    const small = renderEventRefsBlock([base], { maxPerEvent: 300, maxTotal: 12000 })!;
    assert.ok(small.includes('已截断'));
    const tight = renderEventRefsBlock([base, { ...base, eventId: 'evt_2', shortId: '#13' }], { maxPerEvent: 8000, maxTotal: 600 })!;
    assert.ok(tight.includes('快照已整体省略'));
  });
});

describe('resolveEventRefs 与 tool-loop 注入', () => {
  let eventId = '';
  let otherScope = '';

  before(async () => {
    const type = listTypes('default')[0]!;
    const ev = await createEvent('default', { title: '登录页偶发白屏', typeId: type.id, description: '打开登录页偶发白屏' });
    eventId = ev.id;
  });

  it('resolveEventRefs：不存在 / 越界 scope 拒绝；命中补齐短号与标题', () => {
    assert.throws(() => resolveEventRefs('default', [{ scope: 'default', eventId: 'evt_nope' }]), /不存在/);
    assert.throws(() => resolveEventRefs('default', [{ scope: 'other-scope', eventId }]), /不在当前会话范围/);
    const out = resolveEventRefs('default', [{ scope: 'default', eventId }]);
    assert.equal(out.length, 1);
    assert.equal(out[0]!.eventId, eventId);
    assert.match(out[0]!.shortId, /^#\d+$/);
    assert.equal(out[0]!.title, '登录页偶发白屏');
    assert.equal(out[0]!.closed, false);
  });

  it('带 eventRefs → 末条 user = 问题 + 事件快照块；事件块不进 system 组', async () => {
    const conv = convOf([{ id: 'm1', role: 'user', content: '这个事件怎么修？' }]);
    let m: Captured;
    try {
      m = await runTurn(conv, '这个事件怎么修？', [{ scope: 'default', eventId }]);
    } catch (err) {
      throw err;
    }
    const t = lastUserContent(m);
    assert.ok(t.startsWith('这个事件怎么修？'), '问题在最前');
    assert.ok(t.includes('用户引用的事件上下文'));
    assert.ok(t.includes('被引事件 1：'));
    assert.ok(t.includes('登录页偶发白屏'));
    assert.ok(t.includes('描述：打开登录页偶发白屏'));
    for (const s of systemTexts(m)) assert.ok(!s.includes('被引事件'), '事件快照不得进 system 组');
  });

  it('无 eventRefs → 不注入事件块（既有行为不变）', async () => {
    const conv = convOf([{ id: 'm1', role: 'user', content: '这个事件怎么修？' }]);
    const m = await runTurn(conv, '这个事件怎么修？');
    assert.equal(lastUserContent(m), '这个事件怎么修？');
    assert.ok(!lastUserContent(m).includes('被引事件'));
  });

  it('未指定 eventRefs 的其它事件引用不存在时静默降级（不中断对话）', async () => {
    const conv = convOf([{ id: 'm1', role: 'user', content: '你好' }]);
    const m = await runTurn(conv, '你好', [{ scope: 'default', eventId: 'evt_missing' }]);
    assert.equal(lastUserContent(m), '你好');
  });
});
