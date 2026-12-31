import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { randomUUID } from 'node:crypto';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ki-sm-hosts-'));
const scope = 'smhosts';
const cwd = path.join(root, 'work');
const chatDir = path.join(root, 'chat');
const configPath = path.join(root, 'config.json');

fs.mkdirSync(cwd, { recursive: true });
fs.mkdirSync(chatDir, { recursive: true });
fs.writeFileSync(configPath, JSON.stringify({
  dataDir: path.join(root, 'kb'),
  vectorDir: path.join(root, 'vector'),
  chatDir,
  scopeMode: 'default',
  scopes: { [scope]: {} },
}));
fs.writeFileSync(path.join(chatDir, 'prompt-config.json'), JSON.stringify({
  version: 1,
  shared: { targetDirs: { byScope: { [scope]: cwd } } },
}));

process.env.KI_CONFIG_PATH = configPath;
process.env.KI_HOME = path.join(root, 'ki-home');
process.env.KI_DAEMON_OWNER = '1';
delete process.env.KI_DAEMON_CLIENT;

const { initScope } = await import('../src/lib/store.js');
const { loadConfig } = await import('../src/lib/config.js');
const { handleOpenApiRequest } = await import('../src/lib/open-api/index.js');
const sm = await import('../src/lib/session-memory/service.js');
const store = await import('../src/lib/session-memory/store.js');

let base = '';
const server = http.createServer((req, res) => void handleOpenApiRequest(req, res, new URL(req.url!, base), {
  uploadApi: true,
  downloadApi: true,
  uploadMaxBytes: 65536,
  config: loadConfig(),
  resolveTokenAuth: (token) => token === 'secret-ok' ? { id: 'tok-1', scopes: [scope], readOnly: false } : null,
}));

before(async () => {
  initScope(scope);
  await store.consentScope(scope, cwd, { retain: true, model: true, organize: true });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = 'http://127.0.0.1:' + (server.address() as import('node:net').AddressInfo).port;
});

after(() => {
  server.close();
  fs.rmSync(root, { recursive: true, force: true });
});

async function call(method: string, p: string, body?: unknown) {
  const res = await fetch(base + p, {
    method,
    headers: { Authorization: 'Bearer secret-ok', 'Content-Type': 'application/json' },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  return { status: res.status, json: await res.json() as Record<string, unknown> };
}

function ev(host: string, threadId: string, event: string, extra: Record<string, unknown> = {}) {
  return {
    host, scope, cwd, threadId,
    epoch: 'e1', requestId: randomUUID(), event,
    search: false,
    ...extra,
  };
}

describe('多宿主会话隔离与协商（事件 #27 W1/W2）', () => {
  it('request schema 接受白名单宿主并拒绝未知宿主', () => {
    for (const h of store.SESSION_HOSTS) assert.equal(store.request.safeParse(ev(h, 's1', 'SessionStart')).success, true, h);
    assert.equal(store.request.safeParse(ev('unknown-agent', 's1', 'SessionStart')).success, false);
    assert.equal(store.deliveryRequest.safeParse({
      host: 'kimi', scope, cwd, threadId: 's1', epoch: 'e1', requestId: randomUUID(),
      delivery: 2, action: 'release', batchId: 'b1', credential: 'c1',
    }).success, true);
  });

  it('context 响应带独立的 sessionHosts 声明，且与 sessionDelivery 分开', async () => {
    const r = await call('GET', `/open/v1/context?cwd=${encodeURIComponent(cwd)}`);
    assert.equal(r.status, 200);
    assert.equal(r.json.sessionProtocol, 1);
    assert.equal(r.json.sessionDelivery, 2);
    assert.deepEqual(r.json.sessionHosts, [...store.SESSION_HOSTS]);
  });

  it('同一 threadId 在 codex 与 kimi 下产生两条独立会话且不串轮；无 host 旧记录仍归属 codex', async () => {
    const rawId = 'same-thread-1';
    // 模拟存量无 host 字段的 Codex 线程（落盘后去掉 host）
    await call('POST', '/open/v1/session/turn', ev('codex', rawId, 'UserPromptSubmit', {
      turnId: 't-codex', text: 'Codex 侧提问：导出用 CSV',
    }));
    await call('POST', '/open/v1/session/observe', ev('codex', rawId, 'Stop', {
      turnId: 't-codex', text: 'Codex 侧回答',
    }));
    await store.transaction(scope, (db) => {
      const t = db.threads.find((x) => x.threadId === rawId);
      assert.ok(t);
      delete t.host;
    });

    await call('POST', '/open/v1/session/turn', ev('kimi', rawId, 'UserPromptSubmit', {
      turnId: 't-kimi-1', text: 'Kimi 侧提问：导出用什么格式',
    }));
    await call('POST', '/open/v1/session/observe', ev('kimi', rawId, 'Stop', {
      turnId: 't-kimi-1', text: 'Kimi 侧回答：JSON',
    }));

    const db = store.snapshot(scope);
    const codexT = db.threads.find((t) => t.threadId === rawId && !t.host);
    const kimiT = db.threads.find((t) => t.host === 'kimi');
    assert.ok(codexT && kimiT);
    assert.equal(codexT.turns.length, 1);
    assert.equal(codexT.turns[0].prompt, 'Codex 侧提问：导出用 CSV');
    assert.equal(codexT.turns[0].reply, 'Codex 侧回答');
    assert.equal(kimiT.turns.length, 1);
    assert.equal(kimiT.turns[0].prompt, 'Kimi 侧提问：导出用什么格式');
    assert.equal(kimiT.turns[0].reply, 'Kimi 侧回答：JSON');

    const listed = (await call('GET', `/api/governance/session-memory/threads?scope=${scope}`)).json;
    if (listed && Array.isArray((listed.data as { threads?: unknown[] })?.threads)) {
      const threads = (listed.data as { threads: Array<{ threadId: string; host: string }> }).threads;
      assert.equal(threads.find((t) => t.threadId === rawId)?.host, 'codex');
      assert.equal(threads.find((t) => t.threadId === `kimi:${rawId}`)?.host, 'kimi');
    }
  });

  it('PreCompact 对非 codex 宿主推进整理游标并轮换 epoch（Codex 仍只在 SessionStart(compact) 轮换）', async () => {
    const r1 = await call('POST', '/open/v1/session/turn', ev('kimi', 'kim-compact-1', 'UserPromptSubmit', {
      epoch: 'ep1', turnId: 'turn-a', text: '压缩前的问题',
    }));
    assert.equal(r1.status, 200);
    await call('POST', '/open/v1/session/observe', ev('kimi', 'kim-compact-1', 'Stop', {
      epoch: 'ep1', turnId: 'turn-a', text: '压缩前的回答',
    }));
    const pre = await call('POST', '/open/v1/session/observe', ev('kimi', 'kim-compact-1', 'PreCompact', {
      epoch: 'ep2',
    }));
    assert.equal(pre.status, 200);
    // 旧 epoch 迟到的回答被忽略（epoch 已退役）
    await call('POST', '/open/v1/session/observe', ev('kimi', 'kim-compact-1', 'Stop', {
      epoch: 'ep1', turnId: 'turn-a', text: '迟到旧段回答',
    }));
    const t = store.snapshot(scope).threads.find((x) => x.host === 'kimi' && x.threadId === 'kimi:kim-compact-1');
    assert.ok(t);
    assert.equal(t.epoch, 'ep2');
    assert.ok(t.retired.includes('ep1'));
    assert.equal(t.until, t.seq);
    assert.equal(t.turns[0].reply, '压缩前的回答');
  });
});
