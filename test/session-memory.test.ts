import { test, after, before } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import http from 'node:http';
import { randomUUID } from 'node:crypto';
import { handleOpenApiRequest } from '../src/lib/open-api/index.js';
import { loadConfig, resetConfigCache } from '../src/lib/config.js';
import { initScope } from '../src/lib/store.js';
import * as api from '../src/lib/session-memory/service.js';
import { snapshot, transaction, type Input } from '../src/lib/session-memory/store.js';
import type { Model } from '../src/lib/session-memory/prompts.js';
import { getEventsDir } from '../src/lib/events/store.js';
import { readMemories } from '../src/lib/memory/store.js';
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ki-23-'));
const scope = 'sessions',
  cwd = path.join(root, 'work'),
  a = { tokenId: 'one', scope, cwd };
const config = path.join(root, 'config.yaml');
const chatDir = path.join(root, 'chat');
const policy = { retain: true, model: true, organize: true };
let base = '',
  enabled = true;
const server = http.createServer(
  (req, res) =>
    void handleOpenApiRequest(req, res, new URL(req.url!, base), {
      uploadApi: true,
      uploadMaxBytes: 65536,
      downloadApi: enabled,
      config: loadConfig(),
      resolveTokenAuth: (t) => ({ id: t, scopes: [scope], readOnly: t === 'reader' }),
    }),
);
function mapping(extra = {}) {
  fs.writeFileSync(
    path.join(chatDir, 'prompt-config.json'),
    JSON.stringify({ version: 1, shared: { targetDirs: { byScope: { [scope]: cwd, ...extra } } } }),
  );
}
before(async () => {
  process.env.KI_CONFIG_PATH = config;
  process.env.KI_HOME = root;
  process.env.KI_DAEMON_OWNER = '1';
  delete process.env.KI_DAEMON_CLIENT;
  fs.mkdirSync(chatDir);
  fs.writeFileSync(
    config,
    JSON.stringify({
      dataDir: path.join(root, 'kb'),
      vectorDir: path.join(root, 'vector'),
      chatDir,
      scopes: { [scope]: {} },
    }),
  );
  resetConfigCache();
  initScope(scope);
  mapping();
  fs.mkdirSync(getEventsDir(scope), { recursive: true });
  for (const n of [23, 25])
    fs.writeFileSync(
      path.join(getEventsDir(scope), 'evt_' + n + '.json'),
      JSON.stringify({ id: 'evt_' + n, scope, stageKey: 's', shortId: n, title: '事件' + n }),
    );
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = 'http://127.0.0.1:' + (server.address() as import('node:net').AddressInfo).port;
});
after(() => {
  server.close();
  fs.rmSync(root, { recursive: true, force: true });
});
function input(threadId: string, event: Input['event'], extra: Partial<Input> = {}): Input {
  return {
    scope,
    cwd,
    host: 'codex',
    epoch: 'initial',
    threadId,
    turnId: 't1',
    requestId: randomUUID(),
    event,
    search: event === 'UserPromptSubmit',
    ...extra,
  };
}
const scene = {
  goal: '会话去重',
  change: 'new',
  stage: '开发',
  anchors: ['去重'],
  evidence: '已确认',
  eventIds: [23],
  review: false,
};
const item = {
  title: '去重规则',
  anchor: '去重',
  condition: '同一轮',
  body: '重复片段只投递一次',
  turns: [1],
  action: 'propose',
};
const model: Model = async (step, context) => {
  if (step === 'scene') return scene;
  if (step === 'select')
    return {
      selected: JSON.parse(context.user)['候选记忆'].map((k: { id: string }) => k.id),
      review: [],
      reason: '直接相关',
    };
  return { items: [item], skipped: [] };
};
const deps = { check: () => true, model, lookup: async () => [] };
async function send(t: string, e: Input['event'], extra: Partial<Input> = {}, m = model) {
  const r = await api.receive(a, input(t, e, extra), { ...deps, model: m });
  await r.background?.();
  return r.response;
}
test('HTTP protocol negotiated only on granted unique mapping and writable identity', async () => {
  const call = (url: string, body?: unknown, token = 'one') =>
    fetch(base + '/open/v1/' + url, {
      headers: { authorization: 'Bearer ' + token },
      method: body ? 'POST' : 'GET',
      body: body ? JSON.stringify(body) : undefined,
    });
  const get = async (token = 'one') =>
    ((await (await call('context?cwd=' + encodeURIComponent(cwd), undefined, token)).json()) as any)
      .sessionProtocol;
  assert.equal(await get(), undefined);
  await api.consent(a, { retain: false, model: false, organize: false });
  assert.equal(await get(), 1);
  assert.equal(await get('reader'), undefined);
  const turn = input('net', 'UserPromptSubmit', { text: '继续' });
  assert.equal((await call('session/turn', turn, 'reader')).status, 403);
  assert.equal((await call('session/turn', turn, 'other')).status, 403);
  assert.equal((await call('session/observe', turn)).status, 400);
  assert.equal((await call('session/turn', turn)).status, 200);
  assert.equal((await call('session/observe', input('net', 'Stop', { text: 'private' }))).status, 200);
  assert(!JSON.stringify(snapshot(scope)).includes('private'));
  mapping({ other: cwd });
  assert.equal(await get(), undefined);
  assert.equal((await call('session/turn', turn)).status, 403);
  mapping();
  enabled = false;
  assert.equal((await call('session/turn', turn)).status, 404);
  enabled = true;
  await api.consent(a, policy);
});
test('prompt validation and CAS, runtime assembly and rollback', async () => {
  const p = api.promptView('scene');
  assert.throws(() => api.savePrompt('scene', 0, null, false));
  await assert.rejects(api.savePrompt('scene', 0, 'invalid', true));
  const old = api.assemble('scene', [1, 2, 3, 4]);
  await api.savePrompt('scene', 0, p.text + '\n调整', true);
  assert(api.assemble('scene', [1, 2, 3, 4]).system.includes('调整'));
  assert(!old.system.includes('调整'));
  await assert.rejects(api.savePrompt('scene', 0, null, true));
  await api.savePrompt('scene', 1, { restore: 0 }, true);
  assert.equal(api.promptView('scene').text, p.text);
  assert.equal(api.promptView('select').revision, 0);
});
test('checkpoint is not compression; incremental evidence and duplicate end', async () => {
  await send('A', 'UserPromptSubmit', { text: '确认 #23 的去重规则' });
  await send('A', 'Stop', { text: '同一轮不重复' });
  await send('A', 'PreCompact');
  assert.equal(api.listAutomatic(a).length, 0);
  await send('A', 'SessionStart', { source: 'compact', epoch: 'next' });
  await send('A', 'SessionEnd', { epoch: 'next' });
  await send('A', 'SessionEnd', { epoch: 'next' });
  const list = api.listAutomatic(a);
  assert.equal(list.length, 1);
  assert.equal(list[0].event, 'evt_23');
  // 事件锚点默认跟随事件（事件 #28 期限策略）：无固定到期时间，策略快照记录 follow_event
  assert.equal(list[0].expiresAt, null);
  assert.equal(list[0].policySnapshot?.kind, 'follow_event');
  assert.equal(snapshot(scope).threads[0].turns[0].prompt, undefined);
});
test('event handoff, acknowledgments, side tasks and epoch isolation', async () => {
  const b = await send('B', 'UserPromptSubmit', { text: '继续 #23' });
  assert.equal(b.items.length, 1);
  const receipt = { requestId: b.requestId, keys: b.items.map((x) => x.key) };
  await send('B', 'Stop', { receipt, text: '处理' });
  assert(await api.linkThreads(scope, 'one', 'evt_25', ['B', 'A']));
  assert.equal(snapshot(scope).threads.find((t) => t.threadId === 'B')?.task, 'evt_23');
  assert.equal((await send('B', 'UserPromptSubmit', { turnId: '2', text: '去重' })).items.length, 0);
  assert.equal((await send('C', 'UserPromptSubmit', { text: '继续 #25 去重' })).items.length, 0);
  assert.equal((await send('B', 'SessionStart', { source: 'resume' })).items.length, 0);
  // 事件 #28：已送事实跨 epoch 保留（压缩 / 恢复不解除同版本去重），压缩后同一版本不重投
  assert.equal((await send('B', 'SessionStart', { source: 'compact', epoch: 'new' })).items.length, 0);
  assert.equal((await send('B', 'UserPromptSubmit', { turnId: '3', text: '去重' })).items.length, 0);
  assert(api.history(a).some((t) => t.history.some((h) => h.kind === 'receipt')));
  assert(!JSON.stringify(api.history(a, 'evt_25')).includes(item.body));
  await api.control(a, 'B', { kind: 'unlink', event: 'evt_23' });
  await send('B', 'UserPromptSubmit', { turnId: '4', text: '去重', epoch: 'new' });
  assert(!snapshot(scope).threads.find((t) => t.threadId === 'B')?.task);
});
test('short input can consume a prepared result; expiry checked again', async () => {
  await send('D', 'UserPromptSubmit', { text: '项目进度' });
  assert.equal((await send('D', 'UserPromptSubmit', { turnId: '2', text: '继续' })).items.length, 1);
  const m = api.listAutomatic(a)[0];
  await api.manage(a, m.id, { kind: 'edit', body: '新规则', condition: '仅限当前场景' });
  // 事件锚点默认跟随事件（无固定到期）；显式写入到期时间后验证延期与过期复核
  await transaction(scope, (d) => {
    d.memories[0].expiresAt = Date.now() + 86400000;
  });
  const beforeExtend = snapshot(scope).memories[0].expiresAt!;
  await api.manage(a, m.id, { kind: 'extend', days: 2 });
  assert.equal(api.listAutomatic(a)[0].expiresAt, beforeExtend + 2 * 86400000);
  await transaction(scope, (d) => {
    d.memories[0].expiresAt = Date.now();
  });
  assert.equal((await send('D', 'SessionStart', { source: 'resume' })).items.length, 0);
  await api.manage(a, m.id, { kind: 'approve' });
  const ids = await Promise.all([1, 2].map(() => api.manage(a, m.id, { kind: 'adopt' })));
  assert.equal(ids[0], ids[1]);
  assert.equal(readMemories(scope).length, 1);
});
test('delayed result loses to manual correction; no model after revocation', async () => {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  let entered!: () => void;
  const started = new Promise<void>((r) => (entered = r));
  const r = await api.receive(a, input('race', 'UserPromptSubmit', { text: '处理会话' }), {
    ...deps,
    model: async () => {
      entered();
      await gate;
      return scene;
    },
  });
  const pending = r.background!();
  await started;
  await api.control(a, 'race', { kind: 'correct', goal: '新场景', anchors: ['新'] });
  release();
  await pending;
  assert.equal(api.history(a).find((t) => t.threadId === 'race')?.scene?.goal, '新场景');
  const hold = await api.receive(a, input('Z', 'UserPromptSubmit', { text: 'test' }), deps);
  await api.consent(a, null);
  await hold.background?.();
  assert.equal(snapshot(scope).threads.length, 0);
  await assert.rejects(api.receive(a, input('Z', 'SessionStart'), deps));
});

test('invalid evidence cannot advance the cursor; retry, interrupt and replacement', async () => {
  await api.consent(a, policy);
  const proposal =
    (patch: Partial<typeof item> & { targetId?: string }): Model =>
    async (step, input) =>
      step === 'organize' ? { items: [{ ...item, ...patch }], skipped: [] } : model(step, input);
  await send('E', 'UserPromptSubmit', { text: '确认 #25 导出' });
  await send('E', 'Stop', { text: '已确认' });
  await send('E', 'SessionEnd', {}, proposal({ turns: [999] }));
  assert(snapshot(scope).threads.find((t) => t.threadId === 'E')?.turns[0].prompt);
  // 首次失败后同组进入退避窗口：退避期内新事件只跳过该组、不重复调模型；退避到期后重试成功
  const backoffGroup = Object.keys(snapshot(scope).threads.find((t) => t.threadId === 'E')?.organizeBackoff || {})[0];
  const backoffBefore = backoffGroup !== undefined ? snapshot(scope).threads.find((t) => t.threadId === 'E')?.organizeBackoff?.[backoffGroup] : undefined;
  assert(backoffBefore && backoffBefore.failures === 1 && backoffBefore.nextAt > Date.now());
  await send('E', 'SessionEnd', {}, proposal({ body: '不应在退避内写入' }));
  assert(!api.listAutomatic(a).some((m) => m.body === '不应在退避内写入'));
  await transaction(scope, (db) => {
    const live = db.threads.find((t) => t.threadId === 'E');
    if (live?.organizeBackoff?.[backoffGroup]) live.organizeBackoff[backoffGroup].nextAt = 0;
  });
  await send('E', 'SessionEnd', {}, proposal({ body: '确认导出' }));
  const old = api.listAutomatic(a).find((m) => m.body === '确认导出')!;
  assert.equal(old.state, 'active');
  await send('E', 'UserPromptSubmit', { turnId: '2', text: '改为暂缓导出' });
  await send('E', 'Stop', { turnId: '2', text: '已更新' });
  await send(
    'E',
    'SessionEnd',
    {},
    proposal({ turns: [2], body: '暂缓导出', action: 'replace', targetId: old.id }),
  );
  assert.equal(api.listAutomatic(a).find((m) => m.id === old.id)?.state, 'superseded');
  await assert.rejects(api.manage(a, old.id, { kind: 'approve' }));
  await send('E', 'UserPromptSubmit', { turnId: '3', text: '是否保留图片？' });
  await send('E', 'Stop', { turnId: '3', text: '可以讨论' });
  await send('E', 'SessionEnd', {}, proposal({ turns: [3], body: '保留图片' }));
  assert.equal(api.listAutomatic(a).find((m) => m.body === '保留图片')?.state, 'review');
  await send('E', 'UserPromptSubmit', { turnId: '4', text: '中断测试' });
  await send('E', 'Interrupt', { turnId: '4' });
  await send('E', 'Stop', { turnId: '4', text: '迟到' });
  await send('E', 'SessionEnd', {}, proposal({ turns: [4], body: '不应写入' }));
  assert(!api.listAutomatic(a).some((m) => m.body === '不应写入'));
});
test('privacy: independent token, no raw text, blocked binding, deletion and pause', async () => {
  const b = { ...a, tokenId: 'two' };
  await api.consent(b, { retain: true, model: false, organize: false });
  assert.deepEqual(api.history(b), []);
  assert(!api.listAutomatic(b).some((m) => m.state === 'review' || m.thread));
  assert(!(await api.linkThreads(scope, b.tokenId, 'evt_23', ['E'])));
  const x = await api.receive(b, input('E', 'UserPromptSubmit', { text: 'private user text' }), deps);
  assert(!x.background);
  assert(!JSON.stringify(snapshot(scope)).includes('private user text'));
  await api.control(b, 'E', { kind: 'pause' });
  assert.equal((await api.receive(b, input('E', 'SessionStart'), deps)).response.items.length, 0);
  await api.control(b, 'E', { kind: 'delete' });
  assert.equal(api.history(b).length, 0);
  assert(api.clean('Bearer example-fake').includes('redacted'));
});
test('unchanged scene does not repeat selection; revoked pending model is not called', async () => {
  let calls = 0;
  const unchanged: Model = async () => {
    calls++;
    return { ...scene, change: 'unchanged' };
  };
  await send('F', 'UserPromptSubmit', { text: '场景未变' }, unchanged);
  assert.equal(calls, 1);
  const hold = await api.receive(a, input('F', 'UserPromptSubmit', { turnId: '2', text: '新场景' }), {
    ...deps,
    model: unchanged,
  });
  await api.control(a, 'F', { kind: 'pause' });
  await hold.background?.();
  assert.equal(calls, 1);
});
test('model adapter sends structured data to an isolated local stream without tools', async () => {
  const { infer } = await import('../src/lib/session-memory/prompts.js');
  let payload: any;
  const local = http.createServer((req, res) => {
    let body = '';
    req.on('data', (v) => (body += v));
    req.on('end', () => {
      payload = JSON.parse(body);
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end(
        'data: ' +
          JSON.stringify({
            choices: [{ delta: { content: JSON.stringify(scene) }, finish_reason: 'stop' }],
          }) +
          '\n\ndata: [DONE]\n\n',
      );
    });
  });
  await new Promise<void>((r) => local.listen(0, '127.0.0.1', r));
  const old = fs.readFileSync(config, 'utf8');
  try {
    const url = 'http://127.0.0.1:' + (local.address() as import('node:net').AddressInfo).port;
    fs.writeFileSync(
      config,
      JSON.stringify({ ...JSON.parse(old), llm: { baseURL: url, apiKey: 'test-only', model: 'local-test' } }),
    );
    resetConfigCache();
    const args = api.assemble('scene', ['KI', 'example', null, []]);
    assert.deepEqual(await infer('scene', args), scene);
    assert.equal(payload.tools, undefined);
    assert.equal(payload.messages[1].content, args.user);
  } finally {
    local.close();
    fs.writeFileSync(config, old);
    resetConfigCache();
  }
});

test('navigation cannot become a decision or trigger lookup, new constraints still trigger lookup', async () => {
  await api.consent(a, policy);
  let lookups = 0;
  const submit = async (text: string, turnId: string) => {
    const r = await api.receive(a, input('navigation', 'UserPromptSubmit', { text, turnId }), {
      ...deps, model, lookup: async () => { lookups++; return []; },
    });
    await r.background?.();
  };
  await submit('继续验收', '1');
  assert.equal(lookups, 0);
  await send('navigation', 'Stop', { turnId: '1', text: '我会先查一下去重' });
  await send('navigation', 'SessionEnd', {}, async () => ({ items: [{ ...item, body: '虚构的决定' }], skipped: [] }));
  assert(!api.listAutomatic(a).some(m => m.body === '虚构的决定'));
  assert(snapshot(scope).threads.find(t => t.threadId === 'navigation')?.turns[0].done);
  await submit('继续验收，但不要改数据库', '2');
  assert(lookups > 0);
});

test('ambiguous events do not block scene retrieval or bind a task', async () => {
  const r = await api.receive(a, input('untied', 'UserPromptSubmit', { text: '检查去重规则' }), {
    ...deps, model: async (step, input) => step === 'scene' ? { ...scene, eventIds: [23,25] } : model(step,input),
  });
  await r.background?.();
  const t = snapshot(scope).threads.find(t => t.threadId === 'untied')!;
  assert.equal(t.task, undefined);
  assert.equal(t.scene?.eventReview, true);
  assert(t.history.some(h => h.kind === 'prepared'));
});

test('prompt trial validates structure and evidence without changing session state', async () => {
  const { trial } = await import('../src/lib/session-memory/trial.js');
  const original = snapshot(scope);
  const draft = api.promptView('organize').text;
  const args = [[{seq: 1, prompt: '继续验收'}], null, [], ''];
  const ok = await trial('organize', args, draft, async (_, input, usage) => {
    assert(input.system.includes('"maxItems"'));
    usage(42);
    return {items:[item],skipped:[]};
  });
  assert.equal(ok.effect, '跳过续接指令');
  assert.equal(ok.tokens, 42);
  for (const bad of [{items:[],skipped:[{}]}, {items:[{...item,turns:[8]}],skipped:[]}]) {
    assert.equal((await trial('organize', args, draft, async () => bad)).valid, false);
  }
  assert.deepEqual(snapshot(scope), original);
});
