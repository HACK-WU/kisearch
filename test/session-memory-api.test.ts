/**
 * session-memory-api.test.ts —— 会话记忆 Web 管理接口 + 普通检索立即可见（REQ-20261228-001）
 *
 * 覆盖：
 *   A. 身份解析（token principal / session 用户 / local-admin）与 consent 读写、只读拒绝、越权拒绝
 *   B. threads / control / memories / manage / links（分页、版本冲突、事件解绑）
 *   C. R10 提示词 API：读、保存 CAS、无效不覆盖、恢复默认、预览不调模型、只读拒绝
 *   D. 自动记忆进入普通 ki_search（temporary 标记、过期硬过滤、不写正式库）
 *   E. 事件删除清理关联（purgeEventLinks）+ ki_event_edit sessions 参数形状
 */

import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import type http from 'node:http';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ki-session-api-'));
const KI_HOME = path.join(root, 'ki-home');
const dataDir = path.join(root, 'kb');
const chatDir = path.join(root, 'chat');
const cwd = path.join(root, 'work');
const SCOPE = 'sessions';
const configPath = path.join(root, 'config.json');
const usersPath = path.join(KI_HOME, 'users.json');

fs.mkdirSync(KI_HOME, { recursive: true });
fs.mkdirSync(cwd, { recursive: true });
fs.writeFileSync(configPath, JSON.stringify({
  dataDir,
  backupDir: path.join(root, 'backup'),
  vectorDir: path.join(root, 'vector'),
  chatDir,
  scopeMode: 'default',
  scopes: { [SCOPE]: {}, nomap: {} },
}));
const nowIso = new Date().toISOString();
fs.writeFileSync(path.join(KI_HOME, 'mcp-tokens.json'), JSON.stringify([
  { id: 'tok_a', token: 'secret-a', ownerId: 'u_a', createdBy: 'admin', scopes: [SCOPE], createdAt: nowIso },
  { id: 'tok_b', token: 'secret-b', ownerId: 'u_b', createdBy: 'admin', scopes: [SCOPE], createdAt: nowIso },
  { id: 'tok_ro', token: 'secret-ro', ownerId: 'u_a', createdBy: 'admin', scopes: [SCOPE], readOnly: true, createdAt: nowIso },
  { id: 'tok_o', token: 'secret-o', createdBy: 'cli', scopes: [SCOPE], createdAt: nowIso },
  { id: 'tok_nomap', token: 'secret-nomap', createdBy: 'cli', scopes: ['nomap'], createdAt: nowIso },
]));
const mkUser = (id: string, role: 'admin' | 'editor' | 'viewer') => ({
  id, username: id, usernameLower: id, passwordHash: 'scrypt$test-only', role,
  createdAt: nowIso, updatedAt: nowIso, passwordUpdatedAt: nowIso,
});
fs.writeFileSync(usersPath, JSON.stringify({
  version: 1,
  users: [mkUser('u_a', 'editor'), mkUser('u_b', 'editor'), mkUser('u_admin', 'admin'), mkUser('u_view', 'viewer')],
}));

process.env.KI_CONFIG_PATH = configPath;
process.env.KI_HOME = KI_HOME;
process.env.KI_DAEMON_OWNER = '1';
delete process.env.KI_DAEMON_CLIENT;
delete process.env.KI_DISABLE_AUTO_CONSUME;

const { initScope } = await import('../src/lib/store.js');
const { loadConfig } = await import('../src/lib/config.js');
const { getEventsDir } = await import('../src/lib/events/store.js');
const api = await import('../src/lib/session-memory/http.js');
const sm = await import('../src/lib/session-memory/service.js');
const store = await import('../src/lib/session-memory/store.js');
const domain = await import('../src/lib/session-memory/domain.js');
const prompts = await import('../src/lib/session-memory/prompts.js');
const { executeSearch } = await import('../src/search.js');
const { readMemories } = await import('../src/lib/memory/store.js');
const { McpServer } = await import('@modelcontextprotocol/sdk/server/mcp.js');
const { registerEventEditTool } = await import('../src/lib/mcp-tools/event-edit.js');

const principalTokenA = { kind: 'token' as const, tokenId: 'tok_a', scopes: [SCOPE], readOnly: false };
const principalTokenB = { kind: 'token' as const, tokenId: 'tok_b', scopes: [SCOPE], readOnly: false };
const principalTokenRO = { kind: 'token' as const, tokenId: 'tok_ro', scopes: [SCOPE], readOnly: true };
const sessionA = {
  kind: 'session' as const, sessionId: 's-a', userId: 'u_a', username: 'u_a',
  role: 'editor' as const, scopes: ['all'], readOnly: false,
};
const sessionB = {
  kind: 'session' as const, sessionId: 's-b', userId: 'u_b', username: 'u_b',
  role: 'editor' as const, scopes: ['all'], readOnly: false,
};
const sessionAdmin = {
  kind: 'session' as const, sessionId: 's-admin', userId: 'u_admin', username: 'u_admin',
  role: 'admin' as const, scopes: ['all'], readOnly: false,
};
const sessionViewer = {
  kind: 'session' as const, sessionId: 's-v', userId: 'u_view', username: 'u_view',
  role: 'viewer' as const, scopes: ['all'], readOnly: true,
};
const localAdmin = { kind: 'local-admin' as const, label: '本机', scopes: null, readOnly: false };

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

interface Captured { status: number; body: Record<string, any> }
function mkRes(): { res: http.ServerResponse; out: Captured } {
  const out: Captured = { status: 0, body: {} };
  let raw = '';
  const res = {
    writeHead(code: number) { out.status = code; return res; },
    end(chunk?: string) { if (chunk) raw += chunk; out.body = JSON.parse(raw || '{}'); return res; },
    setHeader() { return res; },
  } as unknown as http.ServerResponse;
  return { res, out };
}

async function call(
  method: string,
  route: string,
  principal: any,
  body?: unknown,
  authScopes: string[] | null = null,
): Promise<{ status: number; body: Record<string, any> }> {
  const { res, out } = mkRes();
  const url = new URL(route, 'http://127.0.0.1');
  await api.handleSessionMemoryApi(
    mkReq(method, body), res, url, url.pathname, principal, loadConfig(), { authScopes },
  );
  return out;
}

const actorA = { scope: SCOPE, tokenId: 'tok_a', cwd };
let grantA: store.Grant;

before(async () => {
  initScope(SCOPE);
  initScope('nomap');
  mapping();
  fs.mkdirSync(getEventsDir(SCOPE), { recursive: true });
  for (const n of [23, 25]) {
    fs.writeFileSync(path.join(getEventsDir(SCOPE), `evt_${n}.json`), JSON.stringify({
      id: `evt_${n}`, scope: SCOPE, typeId: 'et_1', stageKey: 'st_1', shortId: n,
      title: `事件${n}`, description: '', createdAt: Date.now(), updatedAt: Date.now(), revision: 1,
    }));
  }
});

function mapping(dir: string = cwd): void {
  fs.mkdirSync(chatDir, { recursive: true });
  fs.writeFileSync(
    path.join(chatDir, 'prompt-config.json'),
    JSON.stringify({ version: 1, shared: { targetDirs: { byScope: { [SCOPE]: dir } } } }),
  );
}

after(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

describe('A. 库级 consent（无 token 概念）', () => {
  it('PUT / GET consent 按 scope 生效；Hook 身份自动获得授权', async () => {
    const before0 = await call('GET', `/session-memory/consent?scope=${SCOPE}`, principalTokenA);
    assert.equal(before0.status, 200, JSON.stringify(before0.body));
    assert.equal(before0.body.consent, null);

    const put = await call('PUT', '/session-memory/consent', sessionA, {
      scope: SCOPE, retain: true, model: true, organize: true, project: '会话记忆项目',
    });
    assert.equal(put.status, 200, JSON.stringify(put.body));
    assert.deepEqual(put.body.consent, { retain: true, model: true, organize: true, project: '会话记忆项目' });
    grantA = store.permission(store.snapshot(SCOPE), actorA)!;
    assert.ok(grantA, '库级 consent 应让任意同库 Hook 身份拿到授权');
    assert.equal(grantA.owner, 'scope');
    assert.equal(grantA.retain, true);

    const got = await call('GET', `/session-memory/consent?scope=${SCOPE}`, principalTokenA);
    assert.equal(got.body.consent.retain, true);
    const ov = await call('GET', `/session-memory?scope=${SCOPE}`, principalTokenA);
    assert.equal(ov.status, 200);
    assert.equal(ov.body.counts.memories, 0);
    assert.equal(ov.body.cwd, cwd);

    // 页面不需要 token：任意具备库权限的登录用户都能读
    const otherUser = await call('GET', `/session-memory/consent?scope=${SCOPE}`, sessionB);
    assert.equal(otherUser.status, 200);
    assert.equal(otherUser.body.consent.retain, true);
  });

  it('只读身份 / 未授权 scope / 未映射目录一律拒绝', async () => {
    const ro = await call('PUT', '/session-memory/consent', principalTokenRO, {
      scope: SCOPE, retain: true, model: false, organize: false,
    });
    assert.equal(ro.status, 403);
    assert.equal(ro.body.code, 'TOKEN_READONLY');

    const viewer = await call('PUT', '/session-memory/consent', sessionViewer, {
      scope: SCOPE, retain: true, model: false, organize: false,
    });
    assert.equal(viewer.status, 403);
    assert.equal(viewer.body.code, 'USER_READONLY');

    const forbidden = await call('GET', `/session-memory/consent?scope=${SCOPE}`, principalTokenA, undefined, ['other']);
    assert.equal(forbidden.status, 403);
    assert.equal(forbidden.body.code, 'FORBIDDEN_SCOPE');

    const unmapped = await call('GET', '/session-memory/consent?scope=nomap', localAdmin);
    assert.equal(unmapped.status, 409);
    assert.equal(unmapped.body.code, 'SESSION_CWD_UNMAPPED');

    const badFlag = await call('PUT', '/session-memory/consent', sessionA, {
      scope: SCOPE, retain: 'yes', model: true, organize: true,
    });
    assert.equal(badFlag.status, 400);
    assert.equal(badFlag.body.code, 'INVALID_ARGUMENT');

    const partial = await call('PUT', '/session-memory/consent', sessionA, { scope: SCOPE, retain: true });
    assert.equal(partial.status, 400);
    assert.equal(partial.body.code, 'INVALID_ARGUMENT');

    // 撤销后不再有授权，随后恢复供后续用例使用
    const del = await call('DELETE', '/session-memory/consent', localAdmin, { scope: SCOPE });
    assert.equal(del.status, 200);
    assert.equal(del.body.consent, null);
    assert.equal(store.permission(store.snapshot(SCOPE), actorA), undefined);
    const restore = await call('PUT', '/session-memory/consent', sessionA, {
      scope: SCOPE, retain: true, model: true, organize: true, project: '会话记忆项目',
    });
    assert.equal(restore.status, 200);
    grantA = store.permission(store.snapshot(SCOPE), actorA)!;
  });
});

describe('B. threads / control / memories / manage / links', () => {
  let memoryId = '';
  before(async () => {
    await store.transaction(SCOPE, (db) => {
      const g = { owner: 'scope', revision: db.scopeConsent!.revision };
      const now = Date.now();
      db.threads.push({
        owner: g.owner, threadId: 'thread-1', grant: g.revision, epoch: 'initial', seq: 2, revision: 3,
        task: 'evt_23', links: [{ event: 'evt_23', role: 'task', via: 'manual', seq: 1 }],
        blocked: [], turns: [], seen: [], ready: [], retired: [], processed: [], requests: [], until: 0,
        history: [
          { kind: 'offered', time: now, seq: 1, event: 'evt_23', keys: ['k1'], items: [{ key: 'k1', text: '会话记忆片段' }] },
          { kind: 'linked', time: now, seq: 2, event: 'evt_23', reason: 'manual:task' },
        ],
      });
      db.memories.push({
        id: 'mem-1', owner: g.owner, thread: 'thread-1', turns: [1], event: 'evt_23',
        title: '离线导出决定', anchor: '离线导出', body: '本期先支持离线导出', condition: '仅限事件23',
        version: 1, created: now, expiresAt: now + 7 * 86400000, state: 'active',
      });
      db.memories.push({
        id: 'mem-expired', owner: g.owner, thread: 'thread-1', turns: [2],
        title: '过期决定', anchor: '过期', body: '过期内容不可召回', condition: '仅限事件23',
        version: 1, created: now - 8 * 86400000, expiresAt: now - 1, state: 'active',
      });
    });
  });

  it('线程列表分页 + 按事件过滤（含侧挂 link 区间）', async () => {
    const all = await call('GET', `/session-memory/threads?scope=${SCOPE}&limit=10`, principalTokenA);
    assert.equal(all.status, 200);
    assert.equal(all.body.total, 1);
    assert.equal(all.body.threads[0].threadId, 'thread-1');
    assert.equal(all.body.threads[0].revision, 3);

    const byEvent = await call('GET', `/session-memory/threads?scope=${SCOPE}&event=evt_23`, principalTokenA);
    assert.equal(byEvent.status, 200);
    assert.equal(byEvent.body.threads[0].history.length, 2);
    assert.equal(byEvent.body.threads[0].history.some((h: any) => h.kind === 'offered'), true);
    const t0 = byEvent.body.threads[0];
    assert.equal(t0.name, '事件23');
    assert.equal(t0.ended, false);
    assert.equal(t0.workspace, cwd);
    assert.ok(t0.updatedAt > 0);
    assert.deepEqual(t0.turns, []);
  });

  it('control 带 revision 乐观锁；解绑立即生效', async () => {
    const stale = await call('POST', '/session-memory/control', principalTokenA, {
      scope: SCOPE, threadId: 'thread-1', action: 'correct', goal: '新目标', anchors: ['新'], revision: 99,
    });
    assert.equal(stale.status, 409);
    assert.equal(stale.body.code, 'THREAD_CONFLICT');

    const okRes = await call('POST', '/session-memory/control', principalTokenA, {
      scope: SCOPE, threadId: 'thread-1', action: 'correct', goal: '新目标', anchors: ['新'], revision: 3,
    });
    assert.equal(okRes.status, 200, JSON.stringify(okRes.body));
    assert.equal(okRes.body.revision, 4); // control 先 revision++（3 → 4），correct 不改 task

    const thread = store.snapshot(SCOPE).threads.find((t) => t.threadId === 'thread-1')!;
    assert.equal(thread.scene?.goal, '新目标');
  });

  it('自动记忆列表与管理（版本冲突 / 采纳转正式幂等）', async () => {
    const list = await call('GET', `/session-memory/memories?scope=${SCOPE}`, principalTokenA);
    assert.equal(list.status, 200);
    assert.equal(list.body.total, 2);
    const expired = list.body.items.find((m: any) => m.id === 'mem-expired');
    assert.equal(expired.expired, true);

    memoryId = list.body.items.find((m: any) => m.id === 'mem-1').id;

    const stale = await call('POST', `/session-memory/memories/${memoryId}`, principalTokenA, {
      scope: SCOPE, action: 'edit', body: '改后的正文', condition: '仅限事件23', version: 99,
    });
    assert.equal(stale.status, 409);
    assert.equal(stale.body.code, 'MEMORY_CONFLICT');

    const edited = await call('POST', `/session-memory/memories/${memoryId}`, principalTokenA, {
      scope: SCOPE, action: 'edit',
      title: '离线导出决定（改）', anchor: '离线导出', body: '本期先支持离线导出（修订）', condition: '仅限事件23',
      keywords: ['导出', '离线'],
      associations: [{ type: 'wiki', target: { group: '专题记忆/不存在', relation: '无此文档' } }],
      version: 1,
    });
    assert.equal(edited.status, 200, JSON.stringify(edited.body));
    assert.equal(edited.body.item.version, 2);
    assert.equal(edited.body.item.title, '离线导出决定（改）');
    assert.deepEqual(edited.body.item.keywords, ['导出', '离线']);
    assert.equal(edited.body.item.associations.length, 1);
    assert.equal(edited.body.item.associations[0].resolved, false);
    assert.equal(edited.body.item.unresolved, 1);
    assert.ok(edited.body.item.updatedAt >= edited.body.item.created);

    const adopted1 = await call('POST', `/session-memory/memories/${memoryId}`, principalTokenA, {
      scope: SCOPE, action: 'adopt', version: 2,
    });
    assert.equal(adopted1.status, 200, JSON.stringify(adopted1.body));
    assert.ok(adopted1.body.permanentId);
    const adopted2 = await call('POST', `/session-memory/memories/${memoryId}`, principalTokenA, {
      scope: SCOPE, action: 'approve', version: 3,
    });
    assert.equal(adopted2.status, 409);
    assert.equal(adopted2.body.code, 'IMMUTABLE_MEMORY');
    assert.equal(readMemories(SCOPE).length, 1, '采纳只创建一条正式记忆');
    const formal = readMemories(SCOPE)[0]!;
    assert.deepEqual(formal.keywords, ['导出', '离线']);
    assert.equal(formal.associations.length, 1);

    // 未采纳的自动记忆可删除：直接从列表移除
    const delExpired = await call('POST', '/session-memory/memories/mem-expired', principalTokenA, {
      scope: SCOPE, action: 'delete', version: 1,
    });
    assert.equal(delExpired.status, 200, JSON.stringify(delExpired.body));
    const afterDel = await call('GET', `/session-memory/memories?scope=${SCOPE}`, principalTokenA);
    assert.equal(afterDel.body.items.some((m: any) => m.id === 'mem-expired'), false);

    // 不合法编辑被拒
    const badEdit = await call('POST', `/session-memory/memories/mem-1`, principalTokenA, {
      scope: SCOPE, action: 'edit', body: '', version: 2,
    });
    assert.equal(badEdit.status, 400);
  });

  it('links 追加 / 无 consent 拒绝 / 未知事件拒绝 / control unlink', async () => {
    const unknownThread = await call('POST', '/session-memory/links', principalTokenB, {
      scope: SCOPE, eventId: 'evt_25', threadIds: ['unknown-thread'], role: 'side',
    });
    assert.equal(unknownThread.status, 409);
    assert.equal(unknownThread.body.code, 'SESSION_LINK_FAILED');

    const missingEvent = await call('POST', '/session-memory/links', principalTokenA, {
      scope: SCOPE, eventId: 'evt_missing', threadIds: ['thread-1'], role: 'side',
    });
    assert.equal(missingEvent.status, 409);
    assert.equal(missingEvent.body.code, 'SESSION_LINK_FAILED');

    // 当前任务已是 evt_23 时追加 side 关联：不改变主任务（Q6）
    const sideOnTask = await call('POST', '/session-memory/links', principalTokenA, {
      scope: SCOPE, eventId: 'evt_23', threadIds: ['thread-1'], role: 'side',
    });
    assert.equal(sideOnTask.status, 200, JSON.stringify(sideOnTask.body));
    const tTask = store.snapshot(SCOPE).threads.find((t) => t.threadId === 'thread-1')!;
    assert.equal(tTask.task, 'evt_23');
    assert.equal(tTask.links.find((l) => l.event === 'evt_23')?.role, 'task');

    const linked = await call('POST', '/session-memory/links', principalTokenA, {
      scope: SCOPE, eventId: 'evt_25', threadIds: ['thread-1'], role: 'side',
    });
    assert.equal(linked.status, 200, JSON.stringify(linked.body));
    assert.equal(linked.body.linked, true);
    const thread = store.snapshot(SCOPE).threads.find((t) => t.threadId === 'thread-1')!;
    assert.equal(thread.links.some((l) => l.event === 'evt_25' && l.role === 'side'), true);

    const unlink = await call('POST', '/session-memory/control', principalTokenA, {
      scope: SCOPE, threadId: 'thread-1', action: 'unlink', event: 'evt_25',
    });
    assert.equal(unlink.status, 200);
    const after = store.snapshot(SCOPE).threads.find((t) => t.threadId === 'thread-1')!;
    assert.equal(after.links.some((l) => l.event === 'evt_25'), false);
    assert.equal(after.blocked.includes('evt_25'), true);
    // 解绑 side 事件不清当前任务场景（Q8）
    assert.equal(after.scene?.goal, '新目标');
    assert.equal(after.task, 'evt_23');
  });
});

describe('C. R10 提示词 API', () => {
  it('读三组模板；保存 CAS、无效不覆盖、恢复默认、回退版本', async () => {
    const got = await call('GET', '/session-memory/prompts', sessionA);
    assert.equal(got.status, 200);
    assert.deepEqual(Object.keys(got.body.steps).sort(), ['organize', 'scene', 'select']);
    assert.equal(got.body.steps.scene.revision, 0);
    const original = got.body.steps.scene.text as string;

    const trialDenied = await call('POST', '/session-memory/prompts/scene/trial', sessionA, {
      values: ['test', [], null, []], draft: original,
    });
    assert.equal(trialDenied.status, 403);
    assert.equal(trialDenied.body.code, 'OPS_WRITE_REQUIRED');

    const editorDenied = await call('PUT', '/session-memory/prompts/scene', sessionA, {
      revision: 0, change: `${original}\n## 补充\n保持简短。`,
    });
    assert.equal(editorDenied.status, 403);
    assert.equal(editorDenied.body.code, 'OPS_WRITE_REQUIRED');

    const saved = await call('PUT', '/session-memory/prompts/scene', sessionAdmin, {
      revision: 0, change: `${original}\n## 补充\n保持简短。`,
    });
    assert.equal(saved.status, 200, JSON.stringify(saved.body));
    assert.equal(saved.body.prompt.revision, 1);
    assert.ok(saved.body.prompt.text.includes('保持简短'));

    const conflict = await call('PUT', '/session-memory/prompts/scene', sessionAdmin, {
      revision: 0, change: `${original}\n第二条`,
    });
    assert.equal(conflict.status, 409);
    assert.equal(conflict.body.code, 'PROMPT_CONFLICT');

    const invalid = await call('PUT', '/session-memory/prompts/scene', sessionAdmin, {
      revision: 1, change: '缺少所有变量的模板',
    });
    assert.equal(invalid.status, 400);
    assert.equal(invalid.body.code, 'INVALID_TEMPLATE');
    assert.ok(prompts.promptView('scene').text.includes('保持简短'), '无效模板不得覆盖生效版本');

    const restored = await call('PUT', '/session-memory/prompts/scene', sessionAdmin, { revision: 1, change: null });
    assert.equal(restored.status, 200);
    assert.equal(restored.body.prompt.text, original);
    assert.equal(restored.body.prompt.revision, 2);

    const historyBack = await call('PUT', '/session-memory/prompts/scene', sessionAdmin, {
      revision: 2, change: { restore: 1 },
    });
    assert.equal(historyBack.status, 200);
    assert.ok(historyBack.body.prompt.text.includes('保持简短'));

    const unknownStep = await call('PUT', '/session-memory/prompts/nope', sessionAdmin, { revision: 0, change: null });
    assert.equal(unknownStep.status, 400);
    assert.equal(unknownStep.body.code, 'INVALID_STEP');
  });

  it('预览不调用模型；只读身份不能写', async () => {
    const preview = await call('POST', '/session-memory/prompts/scene/preview', sessionA, {
      draft: `${prompts.promptView('scene').text}\n预览追加`,
      values: ['项目简介', [{ seq: 1, prompt: '对话', reply: '回复' }], null, []],
    });
    assert.equal(preview.status, 200, JSON.stringify(preview.body));
    assert.ok(preview.body.system.includes('预览追加'));
    assert.ok(preview.body.user.includes('"项目简介":"项目简介"'));
    assert.equal(typeof preview.body.revision, 'number');

    const missing = await call('POST', '/session-memory/prompts/scene/preview', sessionA, { values: ['only-one'] });
    assert.equal(missing.status, 400);
    assert.equal(missing.body.code, 'MISSING_INPUT');

    const viewer = await call('PUT', '/session-memory/prompts/select', sessionViewer, {
      revision: 0, change: prompts.promptView('select').text,
    });
    assert.equal(viewer.status, 403);
    assert.equal(viewer.body.code, 'USER_READONLY');

    const ro = await call('PUT', '/session-memory/prompts/select', principalTokenRO, {
      revision: 0, change: prompts.promptView('select').text,
    });
    assert.equal(ro.status, 403);
    assert.equal(ro.body.code, 'TOKEN_READONLY');
  });

  it('历史条目损坏判 PROMPT_CONFIG_CORRUPT；损坏文件可用 revision=0 覆盖修复', async () => {
    const dir = path.join(chatDir, 'session-memory');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'prompt-select.json');
    fs.writeFileSync(file, JSON.stringify({ revision: 0, custom: null, history: [null] }));
    const bad = await call('GET', '/session-memory/prompts', sessionAdmin);
    assert.equal(bad.status, 500, JSON.stringify(bad.body));
    assert.equal(prompts.templates.select.prompt.length > 0, true);
    const repaired = await call('PUT', '/session-memory/prompts/select', sessionAdmin, {
      revision: 0, change: prompts.templates.select.prompt,
    });
    assert.equal(repaired.status, 200, JSON.stringify(repaired.body));
    assert.equal(repaired.body.prompt.revision, 1);
    assert.equal(repaired.body.prompt.text, prompts.templates.select.prompt);
    const ok = await call('GET', '/session-memory/prompts', sessionAdmin);
    assert.equal(ok.status, 200);
  });
});

describe('D. 自动记忆进入普通 ki_search（写入即可搜）', () => {
  before(async () => {
    await store.transaction(SCOPE, (db) => {
      const now = Date.now();
      const owner = 'scope';
      db.memories.push({
        id: 'mem-live', owner, thread: 'thread-1', turns: [3], event: 'evt_23',
        title: '立即可搜约定', anchor: '立即可搜', body: '自动记忆写入后即可被普通检索命中',
        condition: '仅限事件23', version: 1, created: now, expiresAt: now + 86400000, state: 'active',
      });
      db.memories.push({
        id: 'mem-dead', owner, thread: 'thread-1', turns: [4],
        title: '已过期约定', anchor: '已过期', body: '过期条目不应出现在任何结果里',
        condition: '无', version: 1, created: now - 9 * 86400000, expiresAt: now - 1000, state: 'active',
      });
    });
  });

  it('active 未过期命中带 temporary；过期硬过滤；正式库无写入', async () => {
    const res = await executeSearch({ scope: SCOPE, query: '普通检索命中', mode: 'fulltext', limit: 10, source: 'memory' });
    assert.equal(res.ok, true, res.ok ? '' : (res as { error: string }).error);
    if (!res.ok) return;
    const mems = res.memories ?? [];
    const live = mems.find((m) => m.title === '立即可搜约定');
    assert.ok(live, '写入后的自动记忆应立即可被普通检索命中');
    assert.equal((live as unknown as { temporary?: boolean }).temporary, true);
    assert.equal(typeof (live as unknown as { expiresAt?: number }).expiresAt, 'number');
    assert.equal((live as unknown as { event?: string }).event, 'evt_23');
    assert.equal(mems.some((m) => m.title === '已过期约定'), false, '过期自动记忆不得命中');
    assert.equal(readMemories(SCOPE).some((m) => m.title === '立即可搜约定'), false, '不应写入正式记忆库');
  });

  it('source=wiki 不含自动记忆；直接调用按 active/过期过滤', async () => {
    const wiki = await executeSearch({ scope: SCOPE, query: '普通检索命中', mode: 'fulltext', limit: 10, source: 'wiki' });
    assert.equal(wiki.ok, true);
    if (!wiki.ok) return;
    assert.equal(wiki.memories, undefined);

    const direct = domain.searchAutomaticMemories(SCOPE, '自动记忆过期 命中');
    assert.equal(direct.items.some((m) => m.title === '已过期约定'), false);
    assert.equal(domain.searchAutomaticMemories(SCOPE, '').items.length, 0);
  });

  it('catalog 条目带 ref（key → 记忆 id/标题），供时间线映射', async () => {
    const cat = domain.catalog(SCOPE, store.snapshot(SCOPE), 'evt_23');
    const hit = [...cat.values()].find((v) => v.ref?.id === 'mem-live');
    assert.ok(hit, '应能在候选里找到带 ref 的记忆');
    assert.equal(hit.ref?.title, '立即可搜约定');
    assert.notEqual(hit.key, hit.ref?.id, 'key 仍是 hash，映射靠 ref');
  });

  it('自动记忆命中同样按 500 字截断并标 truncated', async () => {
    await store.transaction(SCOPE, (db) => {
      const now = Date.now();
      db.memories.push({
        id: 'mem-long', owner: 'scope', thread: '', turns: [],
        title: '自动记忆超长条目', anchor: '超长', body: '自动记忆超长内容' + '甲'.repeat(800),
        condition: '通用', version: 1, created: now, expiresAt: now + 86400000, state: 'active',
      });
    });
    const res = await executeSearch({ scope: SCOPE, query: '自动记忆超长内容', mode: 'fulltext', limit: 10, source: 'memory' });
    assert.equal(res.ok, true, res.ok ? '' : (res as { error: string }).error);
    if (!res.ok) return;
    const hit = res.memories?.find((m) => m.title === '自动记忆超长条目') as { content: string; truncated?: boolean } | undefined;
    assert.ok(hit, '应命中超长自动记忆');
    assert.equal(hit.truncated, true);
    assert.ok(hit.content.length <= 501, `截断后长度应 ≤501（实测 ${hit.content.length}）`);
  });

  it('同库共享：库级列表对所有有权限用户可见全部 active 自动记忆', async () => {
    const sharedList = await call('GET', `/session-memory/memories?scope=${SCOPE}`, sessionB);
    assert.equal(sharedList.status, 200);
    const shared = sharedList.body.items.find((m: any) => m.id === 'mem-live');
    assert.ok(shared, '同库用户应能看到 active 共享记忆');
    assert.equal(shared.thread, 'thread-1');
    assert.equal('owner' in shared, false);
  });
});

describe('E. 事件删除清理 + event-edit sessions 形状', () => {
  it('purgeEventLinks 清理关联与任务指向，停用任务限定自动记忆，保留已采纳正式记忆', async () => {
    const formalBefore = readMemories(SCOPE).length;
    await store.transaction(SCOPE, (db) => {
      const t = db.threads.find((x) => x.threadId === 'thread-1')!;
      t.turns.push({ id: 'turn-purge', seq: 9, time: Date.now(), event: 'evt_23', prompt: 'p', reply: 'r' });
      t.history.push({ kind: 'offered', time: Date.now(), seq: 8, event: 'evt_23', keys: ['k-keep'] });
      db.threads.push({
        owner: 'scope', threadId: 'thread-side', grant: db.scopeConsent!.revision, epoch: 'initial', seq: 2, revision: 5,
        links: [{ event: 'evt_23', role: 'side', via: 'manual', seq: 1 }], blocked: [], turns: [], seen: [], ready: [],
        history: [{ time: Date.now(), kind: 'linked', seq: 1, event: 'evt_23' }], retired: [], processed: [], requests: [], until: 0,
      });
    });
    const n = await domain.purgeEventLinks(SCOPE, 'evt_23');
    assert.ok(n > 0);
    const db = store.snapshot(SCOPE);
    const t = db.threads.find((x) => x.threadId === 'thread-1')!;
    assert.equal(t.task, undefined);
    assert.equal(t.links.some((l) => l.event === 'evt_23'), false);
    assert.equal(t.history.some((h) => h.event === 'evt_23'), false);
    assert.equal(
      t.history.some((h) => h.kind === 'offered' && h.keys?.includes('k-keep') && h.event === undefined),
      true,
      '非关联类历史只清 event 归属，不整条删除（避免删事件清空整条时间线）',
    );
    const purgedTurn = t.turns.find((r) => r.id === 'turn-purge')!;
    assert.equal(purgedTurn.interrupted, true);
    assert.equal(purgedTurn.prompt, undefined);
    assert.equal(purgedTurn.event, undefined);
    const side = db.threads.find((x) => x.threadId === 'thread-side')!;
    assert.equal(side.links.length, 0);
    assert.ok(side.revision > 5, '仅摘 side 链接也应递增 revision');
    assert.equal(db.memories.find((m) => m.id === 'mem-live')?.state, 'disabled');
    assert.equal(db.memories.find((m) => m.id === 'mem-1')?.state, 'adopted');
    assert.equal(readMemories(SCOPE).length, formalBefore, '已采纳正式记忆不受影响');
  });

  it('ki_event_edit sessions 参数互斥与字段白名单', async () => {
    const server = new McpServer({ name: 'ki-event-edit-sessions-test', version: '0.0.0' });
    registerEventEditTool(server);
    const tool = (server as unknown as {
      _registeredTools: Record<string, { handler: (a: unknown, e: unknown) => Promise<{ content: Array<{ text: string }> }> }>;
    })._registeredTools.ki_event_edit!;
    const callTool = (args: Record<string, unknown>) => tool.handler(args, {});
    const parse = (r: { content: Array<{ text: string }> }) => {
      const last = r.content[r.content.length - 1]!;
      return last.text as string;
    };

    const badId = parse(await callTool({ action: 'sessions', event: '#23', threadIds: ['bad id'] }));
    assert.match(badId, /threadIds|会话 ID/);

    const conflict = parse(await callTool({
      action: 'sessions', event: '#23', threadIds: ['thread-a'], sessionAction: 'remove', sessionRole: 'task',
    }));
    assert.match(conflict, /remove.*sessionRole|sessionRole/);

    const mixed = parse(await callTool({ action: 'members', event: '#23', docRefs: [{ group: 'g', name: 'n' }], docAction: 'add', threadIds: ['thread-a'] }));
    assert.match(mixed, /不接受这些字段/);

    const noDeps = parse(await callTool({ action: 'sessions', event: '#23', threadIds: ['thread-a'] }));
    assert.match(noDeps, /未接入会话记忆/);
  });

  it('删除已采纳自动记忆：正式记忆进回收站，自动条目不回列表', async () => {
    const before = readMemories(SCOPE).length;
    const del = await call('POST', '/session-memory/memories/mem-1', principalTokenA, {
      scope: SCOPE, action: 'delete', version: 3,
    });
    assert.equal(del.status, 200, JSON.stringify(del.body));
    assert.equal(readMemories(SCOPE).length, before - 1);
    const list = await call('GET', `/session-memory/memories?scope=${SCOPE}`, principalTokenA);
    assert.equal(list.body.items.some((m: any) => m.id === 'mem-1'), false);
  });

  it('sessions 回包：shortId 不重复 #、无授权解绑报错、已是当前任务提示保持 task', async () => {
    const server = new McpServer({ name: 'ki-event-edit-sessions-deps', version: '0.0.0' });
    registerEventEditTool(server, {
      linkThreads: async () => true,
      unlinkThreads: async () => null,
    });
    const tool = (server as unknown as {
      _registeredTools: Record<string, { handler: (a: unknown, e: unknown) => Promise<{ content: Array<{ text: string }> }> }>;
    })._registeredTools.ki_event_edit!;
    const callTool = (args: Record<string, unknown>) => tool.handler(args, {});
    const textOf = (r: { content: Array<{ text: string }> }) => r.content[r.content.length - 1]!.text;

    const denied = await callTool({ scope: SCOPE, action: 'sessions', event: '#23', threadIds: ['thread-a'], sessionAction: 'remove' });
    assert.match(textOf(denied), /未授权此 scope|会话解绑未执行/);

    const added = await callTool({ scope: SCOPE, action: 'sessions', event: '#23', threadIds: ['thread-a'], sessionRole: 'side' });
    const addedText = textOf(added);
    assert.match(addedText, /"shortId": "#23"/, 'shortId 不应重复 # 前缀');
    assert.match(addedText, /保持 task/);
  });

  it('unlinkThreadsScope 只操作仍处于有效授权下的线程（不跨 owner/grant 解绑）', async () => {
    await store.transaction(SCOPE, (db) => {
      db.threads.push({
        owner: 'legacy-owner', threadId: 'alien-thread', grant: 'old-rev', epoch: 'e', seq: 1, revision: 1,
        links: [{ event: 'evt_25', role: 'side', via: 'manual', seq: 1 }],
        blocked: [], turns: [], seen: [], ready: [], history: [], retired: [], processed: [], requests: [], until: 0,
        updatedAt: Date.now(),
      });
    });
    assert.equal(await domain.unlinkThreadsScope(SCOPE, 'evt_25', ['alien-thread']), 0);
    const alien = store.snapshot(SCOPE).threads.find((t) => t.threadId === 'alien-thread')!;
    assert.equal(alien.links.some((l) => l.event === 'evt_25'), true);
  });
});


describe('F. 只检索模式（retain=false）去重', () => {
  it('同一线程第二轮不重复返回已推送片段', async () => {
    await store.consentScope(SCOPE, cwd, { retain: false, model: false, organize: false });
    const now = Date.now();
    await store.transaction(SCOPE, (db) => {
      db.memories.push({
        id: 'mem-retrieve', owner: 'scope', thread: 'source-other', turns: [],
        title: '只检索去重', anchor: '只检索', body: '确认去重规则', condition: '通用',
        version: 1, created: now, expiresAt: now + 86400000, state: 'active',
      });
    });
    const deps = { check: () => true, lookup: async () => [] };
    const input = (turnId: string, requestId: string) => ({
      host: 'codex' as const, scope: SCOPE, cwd, threadId: 'retrieve-thread', turnId,
      epoch: 'initial', requestId, event: 'UserPromptSubmit' as const, text: '确认去重规则', search: true,
    });
    const first = await sm.receive(actorA, input('t1', 'req-retrieve-1'), deps);
    assert.equal(first.response.items.length, 1);
    const second = await sm.receive(actorA, input('t2', 'req-retrieve-2'), deps);
    assert.equal(second.response.items.length, 0, '只检索模式第二轮不得重复返回同一片段');
  });

  it('目录映射变更后旧 consent 不再视为生效（读回 null）', async () => {
    mapping(path.join(root, 'work-other'));
    const stale = await call('GET', `/session-memory/consent?scope=${SCOPE}`, sessionA);
    assert.equal(stale.status, 200, JSON.stringify(stale.body));
    assert.equal(stale.body.consent, null, '映射目录变化后旧 consent 目录不匹配，应显示未开启');
    mapping();
    const back = await call('GET', `/session-memory/consent?scope=${SCOPE}`, sessionA);
    assert.equal(back.body.consent?.retain, false);
  });

  it('30 天清理按截断前最后活动时间计算：旧线程（无 updatedAt）10 天保留、31 天清理', async () => {
    const DAY = 86400000;
    const now = Date.now();
    await store.transaction(SCOPE, (db) => {
      const g = db.scopeConsent!;
      db.threads.push({
        owner: 'scope', threadId: 'legacy-10d', grant: g.revision, epoch: 'e', seq: 1, revision: 1,
        links: [], blocked: [], turns: [{ id: 't1', seq: 1, time: now - 10 * DAY, prompt: 'p' }],
        seen: [], ready: [], retired: [], processed: [], requests: [], until: 0,
        history: [{ kind: 'offered', time: now - 10 * DAY, seq: 1 }],
      });
      db.threads.push({
        owner: 'scope', threadId: 'legacy-31d', grant: g.revision, epoch: 'e', seq: 1, revision: 1,
        links: [], blocked: [], turns: [{ id: 't1', seq: 1, time: now - 31 * DAY, prompt: 'p' }],
        seen: [], ready: [], retired: [], processed: [], requests: [], until: 0,
        history: [{ kind: 'offered', time: now - 31 * DAY, seq: 1 }],
      });
    });
    await store.transaction(SCOPE, () => {});
    const db = store.snapshot(SCOPE);
    const kept = db.threads.find((t) => t.threadId === 'legacy-10d');
    assert.ok(kept, '10 天前的旧线程不得在 30 天窗口内被清理');
    assert.equal(kept!.updatedAt, now - 10 * DAY);
    assert.equal(db.threads.some((t) => t.threadId === 'legacy-31d'), false);
  });
});

describe('会话时间线 · 调试输入与定向重试', () => {
  const threadId = 'phase23';
  const policy = { retain: true, model: true, organize: true };
  const input = (id: string, text: string) => ({
    host: 'codex',
    scope: SCOPE,
    cwd,
    threadId,
    turnId: id,
    epoch: 'new',
    requestId: 'phase-' + id,
    event: 'UserPromptSubmit',
    text,
    search: true,
  });
  const deps = { check: () => true, lookup: async () => [] };
  const debug = (p: Parameters<typeof call>[2], b: object) =>
    call('POST', '/session-memory/input-debug', p, { scope: SCOPE, threadId, ...b });
  it('本人主动启用、仅采集后续脱敏输入、其他账号和通用列表无权查看、支持清除', async () => {
    mapping();
    await store.consentScope(SCOPE, cwd, policy);
    await sm.receive(actorA, input('one', 'before'), deps);
    for (const p of [sessionB, sessionAdmin, localAdmin, principalTokenA, sessionViewer, principalTokenRO])
      assert.equal((await debug(p, { hours: 1 })).status, 403);
    assert.equal((await debug(sessionA, { hours: 3 })).status, 400);
    const enabled = await debug(sessionA, { hours: 1 });
    assert.equal(enabled.status, 200, JSON.stringify(enabled.body));
    assert.deepEqual(enabled.body.seqs, []);
    await sm.receive(actorA, input('two', '验收 sample_only sk-test-redacted'), deps);
    assert.equal((await debug(sessionA, { seq: 1 })).body.text, undefined);
    assert.equal((await debug(sessionA, { seq: 2 })).body.text, '验收 sample_only [redacted]');
    assert.equal((await debug(sessionB, { seq: 2 })).status, 403);
    const threads = await call('GET', '/session-memory/threads?scope=' + SCOPE, sessionB);
    assert(!JSON.stringify(threads.body).includes('sample_only'));
    assert(!JSON.stringify(threads.body).includes('sourceHash'));
    assert.match(JSON.stringify(threads.body), /测试与验收/);
    await debug(sessionA, { hours: 0 });
    assert.equal((await debug(sessionA, { seq: 2 })).body.text, undefined);
  });
  it('重试只整理指定失败批次，拒绝重复执行，暂停清除调试副本', async () => {
    const { retryFailure } = await import('../src/lib/session-memory/worker.js');
    await debug(sessionA, { hours: 6 });
    await sm.receive(actorA, input('three', '新输入'), deps);
    const time = Date.now();
    const grant = await store.transaction(SCOPE, (db) => {
      const t = db.threads.find((x) => x.threadId === threadId)!;
      t.until = 3;
      for (const r of t.turns) r.reply = '已确认';
      t.organizeBackoff = { '': { failures: 1, nextAt: time + 60000 } };
      t.history.push({
        kind: 'failed',
        reason: 'organize',
        seq: 1,
        time,
        retry: { failures: 1, nextAt: time + 60000, turns: [1, 2] },
      });
      return t.grant;
    });
    let calls = 0;
    const run = () =>
      retryFailure(SCOPE, grant, threadId, time, 1, 'organize', {
        ...deps,
        model: async (step, x) => {
          calls++;
          assert.equal(step, 'organize');
          assert.deepEqual(
            JSON.parse(x.user)['新增轮次'].map((r: any) => r.seq),
            [1, 2],
          );
          return { items: [], skipped: [] };
        },
      });
    assert.equal(await run(), 'done');
    assert.equal(await run(), 'stale');
    assert.equal(calls, 1);
    assert(!store.snapshot(SCOPE).threads.find((t) => t.threadId === threadId)!.turns[2].done);
    assert.equal((await debug(sessionA, { seq: 3 })).body.text, '新输入');
    await domain.controlScope(SCOPE, threadId, { kind: 'pause' });
    assert.equal((await debug(sessionA, { seq: 3 })).status, 409);
    await domain.controlScope(SCOPE, threadId, { kind: 'resume' });
    assert.equal((await debug(sessionA, { seq: 3 })).status, 403);
  });
});

it('临时副本到期不可读、来源切换清空且不会继续采集', async () => {
  const { inputDebug, captureDebug, clearDebug } = await import('../src/lib/session-memory/input-debug.js');
  const original = Date.now;
  try {
    for (const hours of [1, 6, 24]) {
      const start = Date.now();
      inputDebug('k', 'who', 'source', hours);
      captureDebug('k', 'source', 1, 'example');
      assert.equal(inputDebug('k', 'who', 'source', undefined, 1).text, 'example');
      assert.equal(inputDebug('k', 'other', 'source', undefined, 1).text, undefined);
      Date.now = () => start + hours * 3600000 + 10;
      assert.equal(inputDebug('k', 'who', 'source', undefined, 1).text, undefined);
      Date.now = original;
    }
    inputDebug('k', 'who', 'source', 1);
    captureDebug('k', 'another', 2, 'example');
    assert.equal(inputDebug('k', 'who', 'source').expires, 0);
  } finally {
    Date.now = original;
    clearDebug('k');
  }
});

it('检索复查不重投，最新轮次允许场景与筛选重试', async () => {
  const { retryFailure } = await import('../src/lib/session-memory/worker.js');
  const threadId = 'retry-phase';
  await sm.receive(
    actorA,
    {
      host: 'codex',
      scope: SCOPE,
      cwd,
      threadId,
      turnId: 't1',
      epoch: 'e',
      requestId: 'rr1',
      event: 'UserPromptSubmit',
      text: '给导出增加筛选',
      search: true,
    },
    {
      check: () => true,
      lookup: async () => {
        throw Error('test');
      },
    },
  );
  const t = store.snapshot(SCOPE).threads.find((x) => x.threadId === threadId)!;
  const h = t.history.find((x) => x.reason === 'lookup')!;
  const run = async (reason: string, time: number, model: any) =>
    retryFailure(SCOPE, t.grant, threadId, time, 1, reason, {
      check: () => true,
      lookup: async () => [],
      model,
    });
  await store.transaction(SCOPE, db => {
    const turn = db.threads.find(x => x.threadId === threadId)!.turns[0]!;
    turn.event = 'evt_after_failure';
  });
  assert.equal(await run('lookup', h.time, null), 'done');
  const retried = store.snapshot(SCOPE).threads.find(x => x.threadId === threadId)!.history.at(-1)!;
  assert.equal(retried.kind, 'lookup-retry');
  assert.equal(retried.event, h.event);
  const failure = async (reason: string) =>
    store.transaction(SCOPE, (db) => {
      const live = db.threads.find((x) => x.threadId === threadId)!;
      store.trace(live, 'failed', { reason });
      return live.history.at(-1)!.time;
    });
  assert.equal(
    await run('scene', await failure('scene'), async (step: string) =>
      step === 'scene'
        ? {
            change: 'new',
            goal: '导出筛选',
            stage: '开发',
            anchors: ['导出'],
            review: false,
            evidence: '明确开发',
            eventIds: [],
          }
        : { selected: [], review: [], reason: '无匹配' },
    ),
    'done',
  );
  assert.equal(
    await run('select', await failure('select'), async () => ({
      selected: [],
      review: [],
      reason: '无匹配',
    })),
    'done',
  );
  const history = store.snapshot(SCOPE).threads.find((x) => x.threadId === threadId)!.history;
  assert.equal(history.filter((x) => x.kind === 'offered').length, 1);
  assert.equal(history.filter((x) => x.kind === 'prepared').length, 2);
});
