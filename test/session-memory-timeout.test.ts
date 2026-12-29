/**
 * session-memory-timeout.test.ts —— 会话记忆全局超时配置 + 失败批次退避隔离（事件 #23）
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ki-sm-timeout-'));
const chatDir = path.join(root, 'chat');
const cwd = path.join(root, 'work');
const scope = 'sessions';
const configPath = path.join(root, 'config.yaml');
fs.mkdirSync(chatDir, { recursive: true });
fs.mkdirSync(cwd, { recursive: true });
fs.writeFileSync(configPath, JSON.stringify({
  dataDir: path.join(root, 'kb'),
  vectorDir: path.join(root, 'vector'),
  chatDir,
  scopes: { [scope]: {} },
}));
fs.writeFileSync(path.join(chatDir, 'prompt-config.json'), JSON.stringify({
  version: 1,
  shared: {
    targetDirs: { byScope: { [scope]: cwd } },
    models: [{ id: 'm_ui', model: 'ui-model', baseURL: 'http://127.0.0.1:1/v1', apiKey: 'ui-key' }],
    activeModelId: 'm_ui',
  },
}));
process.env.KI_CONFIG_PATH = configPath;
process.env.KI_HOME = root;
process.env.KI_DAEMON_OWNER = '1';
delete process.env.KI_DAEMON_CLIENT;

const { initScope } = await import('../src/lib/store.js');
const { loadConfig, resetConfigCache } = await import('../src/lib/config.js');
const { getEventsDir } = await import('../src/lib/events/store.js');
const { handleSessionMemoryApi } = await import('../src/lib/session-memory/http.js');
const settingsApi = await import('../src/lib/session-memory/settings.js');
const prompts = await import('../src/lib/session-memory/prompts.js');
const sm = await import('../src/lib/session-memory/service.js');
const store = await import('../src/lib/session-memory/store.js');
const { matchRoute } = await import('../src/lib/auth/route-permissions.js');

const localAdmin = { kind: 'local-admin', label: '本机', scopes: null, readOnly: false };
const editor = {
  kind: 'session', sessionId: 's1', userId: 'u1', username: 'u1',
  role: 'editor', scopes: ['all'], readOnly: false,
};
const viewer = {
  kind: 'session', sessionId: 's2', userId: 'u2', username: 'u2',
  role: 'viewer', scopes: ['all'], readOnly: true,
};

function mkReq(method: string, body?: unknown): http.IncomingMessage {
  const req = new EventEmitter() as unknown as http.IncomingMessage;
  (req as unknown as { method: string }).method = method;
  (req as unknown as { headers: Record<string, string> }).headers = {};
  const raw = body === undefined ? '' : JSON.stringify(body);
  setImmediate(() => {
    if (raw) req.emit('data', Buffer.from(raw));
    req.emit('end');
  });
  return req;
}
function mkRes() {
  const out: { status: number; body: Record<string, any> } = { status: 0, body: {} };
  let raw = '';
  const res = {
    writeHead(code: number) { out.status = code; return res; },
    end(chunk?: string) { if (chunk) raw += chunk; out.body = JSON.parse(raw || '{}'); return res; },
  } as unknown as http.ServerResponse;
  return { res, out };
}
async function call(method: string, route: string, principal: any, body?: unknown) {
  const { res, out } = mkRes();
  const url = new URL(route, 'http://127.0.0.1');
  await handleSessionMemoryApi(mkReq(method, body), res, url, url.pathname, principal, loadConfig(), { authScopes: null });
  return out;
}

before(() => {
  initScope(scope);
  fs.mkdirSync(getEventsDir(scope), { recursive: true });
  for (const n of [23, 25]) {
    fs.writeFileSync(path.join(getEventsDir(scope), `evt_${n}.json`), JSON.stringify({
      id: `evt_${n}`, scope, typeId: 'et_1', stageKey: 'st_1', shortId: n,
      title: `事件${n}`, createdAt: Date.now(), updatedAt: Date.now(), revision: 1,
    }));
  }
});
after(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

test('route permissions: GET settings=knowledge.read, PUT settings=ops.write', () => {
  assert.deepEqual(matchRoute('GET', '/session-memory/settings'), { kind: 'permission', capability: 'knowledge.read' });
  assert.deepEqual(matchRoute('PUT', '/session-memory/settings'), { kind: 'permission', capability: 'ops.write', adminOnly: true });
  for (const route of ['retry', 'input-debug']) {
    assert.deepEqual(matchRoute('POST', '/session-memory/' + route), { kind: 'permission', capability: 'knowledge.write' });
  }
});

test('settings API: defaults, validation, CAS, permissions, and no thread reset', async () => {
  const get1 = await call('GET', '/session-memory/settings', viewer);
  assert.equal(get1.status, 200);
  assert.equal(get1.body.settings.organizeTimeoutMs, 120000);
  assert.equal(get1.body.settings.revision, 0);
  assert.equal(get1.body.settings.canWrite, false);
  const scoped = { kind: 'token', tokenId: 'example', scopes: [scope], readOnly: false };
  assert.equal((await call('PUT', '/session-memory/settings', scoped, { revision: 0, organizeTimeoutMs: 90000 })).status, 403);
  assert.equal(get1.body.settings.limits.organizeTimeoutMaxMs, 600000);

  // 未绑定 scope / 未开 consent 的读者也能读；写必须 ops.write（viewer / 只读 token 拒绝）
  const denied = await call('PUT', '/session-memory/settings', editor, { revision: 0, organizeTimeoutMs: 90000 });
  assert.equal(denied.status, 403);
  const deniedRo = await call('PUT', '/session-memory/settings', viewer, { revision: 0, organizeTimeoutMs: 90000 });
  assert.equal(deniedRo.status, 403);

  for (const bad of [10_000, 29_999, 600_001, 90_000.5, '120']) {
    const r = await call('PUT', '/session-memory/settings', localAdmin, { revision: 0, organizeTimeoutMs: bad });
    assert.equal(r.status, 400, `bad=${bad}`);
  }
  assert.equal((await call('GET', '/session-memory/settings', viewer)).body.settings.revision, 0);

  // 预置一个会话，确认改超时不会重置线程
  await sm.consent({ scope, tokenId: 't', cwd }, { retain: true, model: true, organize: true });
  await sm.receive({ scope, tokenId: 't', cwd }, {
    host: 'codex', scope, cwd, threadId: 'th-timeout-1', turnId: 'tu-1', epoch: 'e1',
    requestId: randomUUID(), event: 'UserPromptSubmit', text: '我们决定采用方案一处理超时配置', search: true,
  }, { check: () => true });
  assert.equal(store.snapshot(scope).threads.length, 1);

  const ok = await call('PUT', '/session-memory/settings', localAdmin, { revision: 0, organizeTimeoutMs: 90000 });
  assert.equal(ok.status, 200);
  assert.equal(ok.body.settings.organizeTimeoutMs, 90000);
  assert.equal(ok.body.settings.revision, 1);
  assert.equal(store.snapshot(scope).threads.length, 1, '改超时不应清空会话线程');
  assert.equal(settingsApi.timeoutForStep('organize').requestTimeoutMs, 90000);
  assert.equal(settingsApi.timeoutForStep('scene').requestTimeoutMs, 60000);

  const conflict = await call('PUT', '/session-memory/settings', localAdmin, { revision: 0, organizeTimeoutMs: 95000 });
  assert.equal(conflict.status, 409);
  assert.equal(conflict.body.code, 'SETTINGS_CONFLICT');

  await call('PUT', '/session-memory/settings', localAdmin, { revision: 1, organizeTimeoutMs: 120000 });
});

test('infer: uses effective UI model, drops yaml high reasoningEffort, and honors organize timeout', async () => {
  let seenBody: any;
  const local = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (d) => (raw += d));
    req.on('end', () => {
      seenBody = JSON.parse(raw);
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end('data: ' + JSON.stringify({ choices: [{ delta: { content: '{"ok":true}' } }] }) + '\n\ndata: [DONE]\n\n');
    });
  });
  await new Promise<void>((r) => local.listen(0, '127.0.0.1', r));
  const baseURL = `http://127.0.0.1:${(local.address() as import('node:net').AddressInfo).port}/v1`;
  const oldCfg = fs.readFileSync(configPath, 'utf8');
  try {
    fs.writeFileSync(configPath, JSON.stringify({
      ...JSON.parse(oldCfg),
      llm: { baseURL, apiKey: 'yaml-key', model: 'yaml-model', reasoningEffort: 'high', reasoningEfforts: ['low', 'high'] },
    }));
    resetConfigCache();
    const pc = JSON.parse(fs.readFileSync(path.join(chatDir, 'prompt-config.json'), 'utf8'));
    pc.shared.models[0].baseURL = baseURL;
    pc.shared.models[0].apiKey = 'ui-key';
    fs.writeFileSync(path.join(chatDir, 'prompt-config.json'), JSON.stringify(pc));

    const cur = settingsApi.readSessionSettings();
    await settingsApi.saveSessionSettings(cur.revision, 135000, true);
    const input = prompts.assemble('organize', [[], null, [], '']);
    const out = await prompts.infer('organize', input);
    assert.deepEqual(out, { ok: true });
    assert.equal(seenBody.model, 'ui-model');
    assert.equal(seenBody.reasoning_effort, undefined);

    // 模拟超时：上游挂住不返回，把设置调小到 30s 代价高 → 用 AbortSignal 等价路径改测 first-byte：
    // 直接验证 timeoutForStep 下发值（streamChat 已另有超时单测）。
    assert.deepEqual(settingsApi.timeoutForStep('organize'), { requestTimeoutMs: 135000, firstByteTimeoutMs: 30000 });
    assert.deepEqual(settingsApi.timeoutForStep('scene'), { requestTimeoutMs: 60000, firstByteTimeoutMs: 30000 });
  } finally {
    local.close();
    fs.writeFileSync(configPath, oldCfg);
    fs.writeFileSync(path.join(chatDir, 'prompt-config.json'), JSON.stringify({
      version: 1,
      shared: {
        targetDirs: { byScope: { [scope]: cwd } },
        models: [{ id: 'm_ui', model: 'ui-model', baseURL, apiKey: 'ui-key' }],
        activeModelId: 'm_ui',
      },
    }));
    resetConfigCache();
  }
});

test('failed unbound batch backs off and never blocks the event-bound batch (#23)', async () => {
  const threadId = 'th-isolate-1';
  const actor = { scope, tokenId: 't2', cwd };
  await store.consentScope(scope, cwd, { retain: true, model: true, organize: true });
  const pushTurn = async (seq: number, event?: string) => {
    await store.transaction(scope, (db) => {
      let t = db.threads.find((x) => x.threadId === threadId);
      if (!t) {
        t = {
          owner: 'scope', threadId, grant: db.scopeConsent!.revision, epoch: 'e1', seq: 0, revision: 0,
          links: [], blocked: [], turns: [], seen: [], ready: [], history: [], retired: [], processed: [],
          requests: [], until: 0,
        };
        db.threads.push(t);
      }
      t.seq = seq;
      t.until = seq;
      t.turns.push({ id: 'tu' + seq, seq, time: Date.now(), ...(event ? { event } : {}), prompt: 'p' + seq, reply: 'r' + seq });
    });
  };
  await pushTurn(1, undefined);
  await pushTurn(2, undefined);
  await pushTurn(3, 'evt_23');

  const organizedSeqs: number[][] = [];
  let unboundCalls = 0;
  const model: prompts.Model = async (step, input) => {
    const v = JSON.parse(input.user);
    if (step === 'organize') {
      const turns = v['新增轮次'] as Array<{ seq: number }>;
      if (!v['关联事件']) {
        unboundCalls++;
        throw Object.assign(new Error('LLM_TIMEOUT:overall'), { code: 'LLM_TIMEOUT', phase: 'overall' });
      }
      organizedSeqs.push(turns.map((r) => r.seq));
      return {
        items: [{ action: 'propose', title: '导出决定', anchor: '导出', condition: '在导出任务中', body: '确定采用流式导出方案', turns: turns.map((r) => r.seq) }],
        skipped: [],
      };
    }
    return { change: 'unchanged', goal: 'g', stage: 's', anchors: ['a'], constraints: [], eventIds: [], review: false, evidence: 'e' };
  };
  const r = await sm.receive(actor, {
    host: 'codex', scope, cwd, threadId, epoch: 'e1', requestId: randomUUID(),
    event: 'SessionEnd',
  }, { check: () => true, model, lookup: async () => [] });
  await r.background?.();

  assert.equal(unboundCalls, 1, '未绑事件批次本次调度只尝试一次，失败后不原地死循环');
  assert.deepEqual(organizedSeqs, [[3]], '未绑事件批次失败不能阻塞 #23 批次');
  const t = store.snapshot(scope).threads.find((x) => x.threadId === threadId)!;
  assert.equal(t.organizeBackoff?.['']?.failures, 1);
  assert(t.turns.find((x) => x.seq === 3)?.done === true);
  assert(t.turns.find((x) => x.seq === 1)?.done !== true);
  const failedTrace = t.history.find((h) => h.kind === 'failed' && h.reason === 'organize');
  assert(failedTrace?.detail?.includes('整体超时(overall)'), `detail=${failedTrace?.detail}`);
  assert.equal(failedTrace.event, undefined, '未绑事件组的失败 trace 不能挂到主任务事件上');
  assert.equal(failedTrace.seq, 1, '失败 trace 的 seq 应记录批次起始轮次');
  assert(!JSON.stringify(failedTrace).includes('p1'));
  const { historyScope } = await import('../src/lib/session-memory/domain.js');
  const state = () => historyScope(scope).find(x => x.threadId === threadId)!.history
    .filter(x => x.retry).at(-1)?.retry?.status;
  assert.equal(state(), 'pending');
  await store.transaction(scope, db => {
    const live = db.threads.find(x => x.threadId === threadId)!;
    const due = Date.now() - 1;
    live.organizeBackoff![''].nextAt = due;
    live.history.find(x => x.retry)!.retry!.nextAt = due;
  });
  assert.equal(state(), 'due');
  const { schedule } = await import('../src/lib/session-memory/worker.js');
  let calls = 0;
  const rerun = () => schedule({ a: actor, grant: t.grant, threadId }, {
    check: () => true,
    model: async () => {
      calls++;
      throw Object.assign(new Error('LLM_UPSTREAM'), { code: 'LLM_UPSTREAM', retryable: false });
    },
  });
  await rerun();
  assert.equal(state(), 'manual');
  await rerun();
  assert.equal(calls, 1);
});

test('settings JSON syntax corruption maps to SETTINGS_CONFIG_CORRUPT and can be repaired by PUT', async () => {
  const file = store.privateFile('settings');
  fs.writeFileSync(file, '{broken json', 'utf8');
  try {
    assert.throws(() => settingsApi.readSessionSettings(), /SETTINGS_CONFIG_CORRUPT/);
  } catch (e) {
    fs.rmSync(file, { force: true });
    throw e;
  }
  fs.rmSync(file, { force: true });
  const { describeOrganizeError } = await import('../src/lib/session-memory/worker.js');
  assert(!describeOrganizeError(new SyntaxError('Unexpected token {'), 5).includes('模型未返回合法 JSON'));
  assert(describeOrganizeError(Object.assign(new Error('LLM_INVALID_JSON'), { code: 'LLM_INVALID_JSON' }), 5).includes('模型未返回合法 JSON'));

  fs.writeFileSync(file, '{broken json', 'utf8');
  const degraded = await call('GET', '/session-memory/settings', localAdmin);
  assert.equal(degraded.body.settings.corrupt, true);
  assert.equal(settingsApi.timeoutForStep('organize').requestTimeoutMs, 120000);
  const repair = { revision: 0, organizeTimeoutMs: 125000, repair: true };
  assert.equal((await call('PUT', '/session-memory/settings', editor, repair)).status, 403);
  assert.equal((await call('PUT', '/session-memory/settings', localAdmin, { ...repair, repair: false })).status, 409);
  const repaired = await call('PUT', '/session-memory/settings', localAdmin, repair);
  assert.equal(repaired.body.settings.corrupt, false);
  const backup = fs.readdirSync(path.dirname(file)).find(name => name.endsWith('.bak'));
  assert(backup);
  assert.equal(fs.readFileSync(path.join(path.dirname(file), backup), 'utf8'), '{broken json');
  assert.equal(repaired.status, 200);
  assert.equal(repaired.body.settings.revision, 1);
  assert.equal(repaired.body.settings.organizeTimeoutMs, 125000);
  const cur = settingsApi.readSessionSettings();
  await settingsApi.saveSessionSettings(cur.revision, 120000, true);
});

test('failed backoff is not written after thread revision changes, and lock contention never re-invokes model', async () => {
  const { withScopeWriteLock } = await import('../src/lib/scope-write-lock.js');
  const threadId = 'th-backoff-race';
  await store.transaction(scope, (db) => {
    db.threads.push({
      owner: 'scope', threadId, grant: db.scopeConsent!.revision, epoch: 'e1', seq: 1, revision: 5,
      links: [], blocked: [], turns: [{ id: 'u1', seq: 1, time: Date.now(), prompt: 'pa1', reply: 'ra1' }],
      seen: [], ready: [], history: [], retired: [], processed: [], requests: [], until: 1,
    });
  });
  const actor = { scope, tokenId: 't2', cwd };
  let calls = 0;
  const r = await sm.receive(actor, {
    host: 'codex', scope, cwd, threadId, epoch: 'e1', requestId: randomUUID(), event: 'SessionEnd',
  }, {
    check: () => true,
    lookup: async () => [],
    model: async () => {
      calls++;
      if (calls === 1) {
        await store.transaction(scope, (db) => {
          const t = db.threads.find((x) => x.threadId === threadId)!;
          t.revision++;
        });
      }
      throw new Error('boom');
    },
  });
  await r.background?.();
  const t1 = store.snapshot(scope).threads.find((x) => x.threadId === threadId)!;
  assert.equal(calls, 2, '第一次 revision 过期不写退避也不计数，重读后再失败只记 1 次退避');
  assert.equal(t1.organizeBackoff?.['']?.failures, 1, '第一次过期失败不应累积退避计数');

  // 锁竞争：成功模型结果因写锁繁忙未落库 → 终止本轮调度而不是反复调模型
  let modelCalls = 0;
  await store.transaction(scope, (db) => {
    const t = db.threads.find((x) => x.threadId === threadId)!;
    delete t.organizeBackoff;
    t.until = 1;
  });
  const { schedule } = await import('../src/lib/session-memory/worker.js');
  const dbNow = store.snapshot(scope);
  const holdPromise = withScopeWriteLock(scope, 'session-memory', async () => {
    await new Promise((res) => setTimeout(res, 3800));
    return true;
  });
  await new Promise((res) => setTimeout(res, 80));
  const runPromise = schedule(
    { a: actor, threadId, grant: dbNow.scopeConsent!.revision },
    {
      check: () => true,
      lookup: async () => [],
      model: async () => {
        modelCalls++;
        return { items: [{ action: 'propose', title: '锁测试结论', anchor: '锁测试', condition: '测试条件', body: '测试正文', turns: [1] }], skipped: [] };
      },
    },
  );
  await Promise.all([holdPromise, runPromise]);
  assert.equal(modelCalls, 1, `写锁繁忙下已成功模型结果不应被丢弃重调（实际 ${modelCalls} 次）`);
});

test('done turns make retry status processed instead of pending', async () => {
  const { historyScope } = await import('../src/lib/session-memory/domain.js');
  await store.transaction(scope, (db) => {
    const t = db.threads.find((x) => x.threadId === 'th-isolate-1')!;
    for (const r of t.turns) if (r.seq === 1 || r.seq === 2) r.done = true;
    if (t.organizeBackoff?.['']) t.organizeBackoff[''].nextAt = Date.now() + 60_000;
  });
  const view = historyScope(scope).find((x) => x.threadId === 'th-isolate-1')!;
  const failedTrace = view.history.find((h) => h.retry && h.retry.turns.includes(1))!;
  assert(failedTrace.retry);
  assert.equal(failedTrace.retry.status, 'processed');
});
