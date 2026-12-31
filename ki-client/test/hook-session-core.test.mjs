import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { writeConfig } from '../dist/config.js';
import { codexAdapter } from '../dist/hook/codex/index.js';
import { runHookEventWithAdapter } from '../dist/hook/core/runtime.js';

const CORE_MEMORY_TS = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../src/hook/core/session-memory.ts');

test('core/session-memory.ts 不含任何具体宿主名称', () => {
  const content = fs.readFileSync(CORE_MEMORY_TS, 'utf8');
  assert.doesNotMatch(content, /codex|kimi|qoder|codebuddy/i);
});

test('服务端未在 sessionHosts 声明支持新宿主时，轮次不上报但基础三阶段注入仍正常', async (t) => {
  const { createSessionMemoryRunner } = await import('../dist/hook/core/session-memory.js');
  const requests = [];
  const server = http.createServer(async (req, res) => {
    let raw = '';
    for await (const c of req) raw += c;
    requests.push({ url: req.url, body: raw ? JSON.parse(raw) : null });
    res.setHeader('content-type', 'application/json');
    if (req.url.startsWith('/open/v1/context')) {
      res.end(JSON.stringify({
        ok: true, scope: 's', source: 'cwd', sessionProtocol: 1, sessionDelivery: 2,
        sessionHosts: ['codex'], block: '## 当前知识库\n测试', sections: {},
      }));
      return;
    }
    res.end(JSON.stringify({ ok: true, scope: 's', requestId: 'r' }));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  const port = server.address().port;

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ki-gate-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const cfgPath = path.join(dir, 'config.yaml');
  writeConfig(cfgPath, { version: 1, remotes: { default: { url: `http://127.0.0.1:${port}`, token: 'test-only' } } });
  const home = path.join(dir, 'home');
  fs.mkdirSync(home, { recursive: true });
  const fakeAdapter = {
    ...codexAdapter,
    id: 'fake',
    session: {
      host: 'fake',
      extraEvents: ['Stop'],
      isMainAgent: () => true,
      extractPromptText: (p) => p.prompt,
      extractReplyText: (p) => p.last_assistant_message,
      classifyReset: () => null,
    },
  };
  const run = createSessionMemoryRunner(fakeAdapter, fakeAdapter.session);
  const baseEvt = { session_id: 'sid-gate-1', cwd: dir, transcript_path: '/tmp/t.jsonl' };
  const startOut = JSON.parse(await run(home, 'start', JSON.stringify({
    ...baseEvt, hook_event_name: 'SessionStart', source: 'startup',
  }), { configPath: cfgPath }));
  assert.ok(startOut.hookSpecificOutput?.additionalContext, '基础三阶段注入仍应返回');

  const stopOut = await run(home, 'stop', JSON.stringify({
    ...baseEvt, hook_event_name: 'Stop', turn_id: 'turn-1', last_assistant_message: 'hello',
  }), { configPath: cfgPath });
  assert.equal(stopOut, '{}');
  assert.equal(requests.filter((r) => !r.url.startsWith('/open/v1/context')).length, 0, '未声明 host 时不得打轮次接口');
});
