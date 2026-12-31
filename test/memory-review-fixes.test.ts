/**
 * memory-review-fixes.test.ts —— 事件 #28 审查修复回归（OCR / auto-review 确认项）
 *
 * 覆盖：
 *  - Q51 / Q63：review 乐观锁、scope 解析优先级、视图 400、405 与 limit 校验
 *  - Q44：锚点 tab 计数不受筛选影响
 *  - Q17：editAnchor 直接改策略写审计且可撤销
 *  - Q40 / Q34 / Q60 / Q61 / Q53：factKey 刷新、replace 不绕过授权、approve 守卫、待归类键与期限
 *  - Q64：wipe（clear / pause）前封存键并入 seen
 *  - Q55：提示词 history 保存自定义原文而非回退默认文本
 *  - Q62：recoverPendingChanges 单条失败保留 pending，不阻塞其余恢复
 */

import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import type { IncomingMessage, ServerResponse } from 'node:http';

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ki-anchor-review-'));
const SCOPE = 'revfix-a';
const SCOPE_B = 'revfix-b';
const chatDir = path.join(tmpRoot, 'chat');
const configPath = path.join(tmpRoot, 'config.yaml');

fs.mkdirSync(chatDir, { recursive: true });
fs.writeFileSync(configPath, JSON.stringify({
  dataDir: path.join(tmpRoot, 'kb'),
  vectorDir: path.join(tmpRoot, 'vector'),
  chatDir,
  scopes: { [SCOPE]: {}, [SCOPE_B]: {} },
}));
process.env.KI_CONFIG_PATH = configPath;
process.env.KI_HOME = tmpRoot;

const { loadConfig, resetConfigCache } = await import('../src/lib/config.js');
const { initScope } = await import('../src/lib/store.js');
const { getEventsDir } = await import('../src/lib/events/store.js');
const { getMemoryStoreDir } = await import('../src/lib/memory/store.js');
const { createView } = await import('../src/lib/scope-view.js');
const { matchRoute } = await import('../src/lib/auth/route-permissions.js');
const { handleGovernanceRoutes } = await import('../src/lib/governance-http.js');
const anchors = await import('../src/lib/memory/anchors.js');
const sessionStore = await import('../src/lib/session-memory/store.js');
const domain = await import('../src/lib/session-memory/domain.js');
const prompts = await import('../src/lib/session-memory/prompts.js');
const organizeMod = await import('../src/lib/session-memory/organize.js');
type AutoMemory = import('../src/lib/session-memory/store.js').AutoMemory;

const T0 = Date.UTC(2026, 11, 31, 10, 0, 0);
const DAY = 86_400_000;
const realNow = Date.now;
const at = (ms: number) => { Date.now = () => ms; };
const resetClock = () => { Date.now = realNow; };

function writeEvent(scope: string, id: string, shortId: number, closedAt: number | null) {
  const dir = getEventsDir(scope);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${id}.json`), JSON.stringify({
    id, shortId, scope, title: `事件${shortId}`, description: '', expectedEffect: '', typeId: 'et_1',
    stageKey: closedAt ? 'st_end' : 'st_1', stageIndex: closedAt ? 1 : 0, closedAt, terminatedAt: null,
    revision: 1, createdAt: T0 - DAY, updatedAt: T0 - DAY,
  }));
}

function mkReq(method: string, payload?: unknown, rawOverride?: string): IncomingMessage {
  const req = new EventEmitter() as unknown as IncomingMessage;
  (req as unknown as { method: string }).method = method;
  const raw = rawOverride ?? (payload === undefined ? '' : JSON.stringify(payload));
  setImmediate(() => {
    if (raw) req.emit('data', Buffer.from(raw, 'utf8'));
    req.emit('end');
  });
  return req;
}

function mkRes(): { res: ServerResponse; json: () => Record<string, any>; status: () => number } {
  let body = '';
  let statusCode = 0;
  const res = {
    headersSent: false,
    writableEnded: false,
    writeHead(code: number) { statusCode = code; return res; },
    end(chunk?: string) { if (chunk) body += chunk; res.writableEnded = true; return res; },
  } as unknown as ServerResponse;
  return { res, json: () => JSON.parse(body || '{}') as Record<string, any>, status: () => statusCode };
}

async function call(
  method: string,
  url: string,
  payload?: unknown,
  authScopes: string[] | null = null,
  rawOverride?: string,
): Promise<{ status: number; body: Record<string, any> }> {
  const { res, json, status } = mkRes();
  const handled = await handleGovernanceRoutes(
    mkReq(method, payload, rawOverride),
    res,
    new URL(url, 'http://127.0.0.1'),
    { authScopes, operator: { type: 'user', label: 'test-admin' } } as never,
  );
  assert.equal(handled, true, `路由未命中：${method} ${url}`);
  return { status: status(), body: json() };
}

async function putMemory(m: Partial<AutoMemory> & { id: string; anchor: string; title: string }, scope = SCOPE): Promise<void> {
  await sessionStore.transaction(scope, (db) => {
    db.memories.push({
      owner: 'scope', thread: 'thread-seed', turns: [1], body: '正文', condition: '条件',
      version: 1, created: Date.now(), expiresAt: null, state: 'active', ...m,
    } as AutoMemory);
  });
}

async function readMemory(id: string): Promise<AutoMemory | undefined> {
  return sessionStore.snapshot(SCOPE).memories.find((m) => m.id === id);
}

async function expectCode(promise: Promise<unknown>, code: string) {
  await assert.rejects(promise, (err: { code?: string; message?: string }) => {
    assert.equal(err.code, code, `期望错误码 ${code}，实际 ${err.code ?? err.message}`);
    return true;
  });
}

before(() => {
  resetConfigCache();
  initScope(SCOPE);
  initScope(SCOPE_B);
  writeEvent(SCOPE, 'evt_rf_open', 91, null);
  writeEvent(SCOPE, 'evt_rf_closed', 92, T0 - 1000);
  at(T0);
});

after(() => {
  resetClock();
  try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch { /* ignore */ }
  resetConfigCache();
});

describe('① HTTP 路由：scope 优先级 / 视图 / 参数与 405 / 权限', () => {
  it('body.scope 优先于 query.scope；query.scope 也可生效；越权 403；视图 400', async () => {
    const bodyWins = await call('POST', `/api/governance/anchors?scope=${SCOPE_B}`, { scope: SCOPE, name: '查询串不生效锚点' });
    assert.equal(bodyWins.status, 200, JSON.stringify(bodyWins.body));
    assert.equal(bodyWins.body.scope, SCOPE);
    assert.equal(anchors.listAnchors(SCOPE_B, { q: '查询串不生效锚点' }).items.length, 0);
    assert.equal(anchors.listAnchors(SCOPE, { q: '查询串不生效锚点' }).items.length, 1);

    const queryOnly = await call('POST', `/api/governance/anchors?scope=${SCOPE_B}`, { name: '纯查询库锚点' });
    assert.equal(queryOnly.status, 200);
    assert.equal(queryOnly.body.scope, SCOPE_B);
    assert.equal(anchors.listAnchors(SCOPE_B, { q: '纯查询库锚点' }).items.length, 1);

    const forbidden = await call('GET', `/api/governance/anchors?scope=${SCOPE_B}`, undefined, [SCOPE]);
    assert.equal(forbidden.status, 403);

    createView(loadConfig(), 'rf-view', [SCOPE]);
    const viewGet = await call('GET', '/api/governance/anchors?scope=rf-view');
    assert.equal(viewGet.status, 400);
    assert.equal(viewGet.body.code, 'ANCHOR_INVALID');
    const viewPost = await call('POST', '/api/governance/anchors?scope=rf-view', { name: '视图写入锚点' });
    assert.equal(viewPost.status, 400);
    assert.equal(viewPost.body.code, 'ANCHOR_INVALID');
  });

  it('limit 非法 400；保留路径 PATCH / 未知方法 → 405；畸形路径编码 400', async () => {
    for (const bad of ['abc', '0', '201', '-1']) {
      const r = await call('GET', `/api/governance/anchors?scope=${SCOPE}&limit=${bad}`);
      assert.equal(r.status, 400, `limit=${bad} 应 400`);
      assert.equal(r.body.code, 'ANCHOR_INVALID');
    }
    assert.equal((await call('GET', `/api/governance/anchors?scope=${SCOPE}&limit=5`)).status, 200);

    const patchDefaults = await call('PATCH', `/api/governance/anchors/defaults?scope=${SCOPE}`, { normal: { kind: 'days', days: 7 } });
    assert.equal(patchDefaults.status, 405);
    assert.equal(patchDefaults.body.code, 'ANCHOR_METHOD_NOT_ALLOWED');

    const delBase = await call('DELETE', `/api/governance/anchors?scope=${SCOPE}`);
    assert.equal(delBase.status, 405);
    assert.equal(delBase.body.code, 'ANCHOR_METHOD_NOT_ALLOWED');

    const badUri = await call('GET', `/api/governance/anchors/%E0%A4%A?scope=${SCOPE}`);
    assert.equal(badUri.status, 400);
    assert.equal(badUri.body.code, 'ANCHOR_INVALID');
  });

  it('review 权限保持 knowledge.write（非 adminOnly），4 个 GET 带 scopeInQuery', () => {
    const review = matchRoute('POST', '/governance/anchors/review');
    assert.equal(review.capability, 'knowledge.write');
    assert.equal(review.adminOnly, undefined);
    for (const p of ['/governance/anchors', '/governance/anchors/memories', '/governance/anchors/defaults', '/governance/anchors/changes']) {
      const r = matchRoute('GET', p);
      assert.equal(r.capability, 'knowledge.read');
      assert.equal(r.scopeInQuery, true);
    }
    assert.equal(matchRoute('PATCH', '/governance/anchors/defaults').adminOnly, undefined);
  });

  it('review 记忆强制 expectedVersion（Q51）', async () => {
    await putMemory({ id: 'm-rf-q51', anchor: '待确认锚点', title: '待确认', state: 'review', event: 'evt_rf_open' });
    await expectCode(anchors.reviewMemory(SCOPE, { targetType: 'memory', targetId: 'm-rf-q51', decision: 'confirm' }), 'ANCHOR_INVALID');
    await expectCode(anchors.reviewMemory(SCOPE, { targetType: 'memory', targetId: 'm-rf-q51', decision: 'confirm', expectedVersion: 99 }), 'REVISION_CONFLICT');
    const ok = await anchors.reviewMemory(SCOPE, { targetType: 'memory', targetId: 'm-rf-q51', decision: 'confirm', expectedVersion: 1 });
    assert.equal(ok.state, 'active');
  });
});

describe('② 计数、审计与撤销', () => {
  it('listAnchors 的 counts 不受 q / kind 筛选影响（Q44）', async () => {
    await anchors.registerAnchor(SCOPE, { name: '计数基准甲' });
    await anchors.registerAnchor(SCOPE, { name: '计数基准乙' });
    const full = anchors.listAnchors(SCOPE, { limit: 200 });
    const filtered = anchors.listAnchors(SCOPE, { kind: 'event', q: '计数基准甲', limit: 5 });
    assert.equal(filtered.items.length, 0);
    assert.deepEqual(filtered.counts, full.counts);
  });

  it('editAnchor 改策略写 operation=edit 审计且可撤销恢复原策略（Q17）', async () => {
    const a = await anchors.registerAnchor(SCOPE, { name: '审计锚点', policy: { kind: 'days', days: 30 } });
    const edited = await anchors.editAnchor(SCOPE, a.id, { policy: { kind: 'days', days: 90 } });
    assert.equal(edited.revision, 2);
    const changes = anchors.listChanges(SCOPE, { targetId: a.id });
    const editRec = changes.items.find((r) => r.operation === 'edit');
    assert.ok(editRec, '应有 operation=edit 审计记录');
    assert.equal(editRec!.undoable, true);

    await anchors.undoChange(SCOPE, String(editRec!.changeId), { requestId: 'undo-edit-q17' });
    const after = anchors.readAnchorStore(SCOPE).anchors.find((x) => x.id === a.id)!;
    assert.deepEqual({ kind: after.policy.kind, days: after.policy.days }, { kind: 'days', days: 30 });
  });
});

describe('③ factKey、replace 授权与 approve 守卫', () => {
  it('edit 与 classify 同步刷新 factKey（Q40 / Q34）', async () => {
    await anchors.registerAnchor(SCOPE, { name: '事实键目标', policy: { kind: 'days', days: 30 } });
    const store = anchors.readAnchorStore(SCOPE);
    const target = store.anchors.find((a) => a.name === '事实键目标')!;

    await putMemory({ id: 'm-fk-edit', anchor: '事实键目标', anchorId: target.id, title: '原题', body: '原文', condition: '条件A', state: 'active' });
    await domain.manageScope(SCOPE, 'm-fk-edit', { kind: 'edit', body: '修改后的正文' });
    const edited = (await readMemory('m-fk-edit'))!;
    assert.equal(edited.factKey, anchors.factKeyOf(target.id, '条件A', '修改后的正文'));

    await putMemory({ id: 'm-fk-cls', anchor: '未注册方向', title: '待归类', body: '归类正文', condition: '条件B', state: 'unclassified' });
    await anchors.classifyMemory(SCOPE, 'm-fk-cls', target.id);
    const cls = (await readMemory('m-fk-cls'))!;
    assert.equal(cls.factKey, anchors.factKeyOf(target.id, '条件B', '归类正文'));
    assert.equal(cls.anchorId, target.id);
  });

  it('applyOrganizeOutput：replace 不绕过 forbid / 需批准锚点；显式 unclassified 用 legacy 键与 7 天一致期限（Q60 / Q53）', async () => {
    const forbidA = await anchors.registerAnchor(SCOPE, { name: '禁写锚点X', aiMode: 'forbid' });
    const approveA = await anchors.registerAnchor(SCOPE, { name: '需批锚点Y', aiMode: 'approve', policy: { kind: 'days', days: 30 } });
    await putMemory({ id: 'm-rp-forbid', anchor: forbidA.name, anchorId: forbidA.id, title: '禁写原结论', body: '旧正文', condition: '条件F', state: 'active' });
    await putMemory({ id: 'm-rp-appr', anchor: approveA.name, anchorId: approveA.id, title: '需批原结论', body: '旧正文', condition: '条件G', state: 'active' });

    const batch = [{ seq: 1, id: 'turn-1', prompt: '更正：改为新的结论规则', at: T0 }];
    const store = anchors.readAnchorStore(SCOPE);
    const res = await sessionStore.transaction(SCOPE, (db) => {
      const live = db.threads.find((t) => t.threadId === 'th-replace-test') ?? {
        owner: 'scope', threadId: 'th-replace-test', cwd: tmpRoot, epoch: 'e1', seq: 1, seen: [], turns: [], history: [], ready: [], links: [], blocked: [], batches: [],
      };
      return organizeMod.applyOrganizeOutput(
        { db, live: live as never, batch: batch as never, now: T0, store },
        {
          items: [
            { action: 'replace', targetId: 'm-rp-forbid', anchor: forbidA.name, title: '新禁写结论', condition: '条件F', body: '禁止绕过写入的新正文', turns: [1] },
            { action: 'replace', targetId: 'm-rp-appr', anchor: approveA.name, title: '新需批结论', condition: '条件G', body: '需批准替换的新正文', turns: [1] },
            { action: 'unclassified', anchor: '未注册方向', title: '未归类强结论', condition: '条件U', body: '明确决定采用的新方案', turns: [1] },
          ],
          skipped: [],
        },
      );
    });

    const after = sessionStore.snapshot(SCOPE).memories;
    assert.equal(after.find((m) => m.id === 'm-rp-forbid')!.state, 'active', 'forbid 锚点目标不得被 replace 直接停用');
    assert.equal(after.find((m) => m.id === 'm-rp-appr')!.state, 'active', '需批准锚点目标不得被 replace 直接停用');
    assert.ok(!after.some((m) => m.body === '禁止绕过写入的新正文' && m.state === 'active'), 'forbid 锚点不得产生新 active');
    assert.ok(!after.some((m) => m.body === '需批准替换的新正文' && m.state === 'active'), '无事件需批准锚点不得直接产生 active');

    const un = after.find((m) => m.title === '未归类强结论')!;
    assert.ok(un, '显式 unclassified 强证据应落待归类');
    assert.equal(un.state, 'unclassified');
    assert.equal(un.factKey, anchors.factKeyOf(anchors.legacyAnchorId('未注册方向'), '条件U', '明确决定采用的新方案'));
    assert.equal(un.expiresAt, T0 + 7 * DAY);
    assert.equal(res.created.includes(un.id), true);
  });

  it('approve 守卫：拒绝 unclassified 与已关闭事件 review，放行开放事件 review（Q61）', async () => {
    await putMemory({ id: 'm-ap-un', anchor: '未归类', title: '待归类项', state: 'unclassified' });
    await assert.rejects(domain.manageScope(SCOPE, 'm-ap-un', { kind: 'approve' }), (err: Error) => err.message === 'INACTIVE_MEMORY');

    await putMemory({ id: 'm-ap-closed', anchor: '事件结论', title: '已关闭事件待确认', event: 'evt_rf_closed', state: 'review' });
    await assert.rejects(domain.manageScope(SCOPE, 'm-ap-closed', { kind: 'approve' }), (err: Error) => err.message === 'INACTIVE_MEMORY');
    assert.equal((await readMemory('m-ap-closed'))!.state, 'review');

    await putMemory({ id: 'm-ap-open', anchor: '事件结论', title: '开放事件待确认', event: 'evt_rf_open', state: 'review' });
    await domain.manageScope(SCOPE, 'm-ap-open', { kind: 'approve' });
    assert.equal((await readMemory('m-ap-open'))!.state, 'active');
  });
});

describe('④ 会话状态保留与提示词历史', () => {
  it('wipe 前把 sealed / unknown 批次键并入 seen，避免 clear / pause 后重投（Q64）', () => {
    const t = {
      threadId: 't-wipe-q64', seen: ['k_old'],
      batches: [
        { id: 'b1', seq: 1, state: 'sealed', keys: ['k1'], sealed: { keys: ['k1', 'k2'], at: 1 } },
        { id: 'b2', seq: 2, state: 'unknown', keys: ['k3'], sealed: { keys: ['k3'], at: 2 } },
        { id: 'b3', seq: 3, state: 'claimed', keys: ['k4'] },
      ],
      turns: [], history: [], ready: [], revision: 1,
    } as unknown as import('../src/lib/session-memory/store.js').Thread;
    sessionStore.wipe(t);
    assert.deepEqual([...t.seen].sort(), ['k1', 'k2', 'k3', 'k_old']);
    assert.deepEqual(t.batches, []);
    assert.equal(t.revision, 2);
  });

  it('savePrompt 的 history 保存旧自定义原文（Q55）', async () => {
    const base = prompts.templates.scene.prompt;
    const custom1 = `${base}\n<!-- custom-rev-one -->`;
    const custom2 = `${base}\n<!-- custom-rev-two -->`;
    const s1 = await prompts.savePrompt('scene', 0, custom1, true);
    assert.equal(s1.revision, 1);
    const s2 = await prompts.savePrompt('scene', 1, custom2, true);
    assert.equal(s2.revision, 2);
    const restored = await prompts.savePrompt('scene', 2, { restore: 1 }, true);
    assert.equal(restored.text, custom1);
    assert.equal(restored.history[0]!.text, custom2);
  });
});

describe('⑤ recoverPendingChanges 部分失败隔离（Q62）', () => {
  it('单条恢复抛错保持 pending 且不阻塞后续记录，修复后下次恢复完成', async () => {
    await putMemory({ id: 'm-rec-ok', anchor: '恢复锚点', title: '恢复测试', expiresAt: null, version: 1 });
    const file = path.join(getMemoryStoreDir(SCOPE), 'anchor-changes.json');
    const baseRec = {
      at: T0, actor: 'test', operation: 'policy', targetIds: ['m-rec-ok'],
      before: {}, after: {}, affectedCount: 1, undoable: true, undoReason: null, payloadHash: '', anchorChanges: [], memoryChanges: [], manualChanges: [],
    };
    const items = [
      {
        ...baseRec, changeId: 'c_pending_bad', status: 'pending', requestId: 'req-p-bad',
        memoryChanges: [{ memoryId: 'm-rec-ok', anchorId: undefined, before: { expiresAt: null, version: 1 }, after: undefined }],
      },
      {
        ...baseRec, changeId: 'c_pending_good', status: 'pending', requestId: 'req-p-good',
        memoryChanges: [{ memoryId: 'm-rec-ok', anchorId: undefined, before: { expiresAt: null, version: 1 }, after: { expiresAt: T0 + 5 * DAY, version: 2 } }],
      },
    ];
    fs.writeFileSync(file, JSON.stringify({ version: 1, scope: SCOPE, items }));

    await anchors.recoverPendingChanges(SCOPE);
    const after1 = JSON.parse(fs.readFileSync(file, 'utf8')) as { items: Array<{ changeId: string; status: string }> };
    assert.equal(after1.items.find((r) => r.changeId === 'c_pending_bad')!.status, 'pending', '失败记录保持 pending');
    assert.equal(after1.items.find((r) => r.changeId === 'c_pending_good')!.status, 'committed', '后续成功记录标 committed');
    const m = (await readMemory('m-rec-ok'))!;
    assert.equal(m.expiresAt, T0 + 5 * DAY);
    assert.equal(m.version, 2);

    // 清理人为构造的坏记录，避免后续测试每次重试
    after1.items = after1.items.filter((r) => r.changeId !== 'c_pending_bad');
    fs.writeFileSync(file, JSON.stringify({ version: 1, scope: SCOPE, items: after1.items }));
  });
});
