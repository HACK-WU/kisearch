/**
 * memory-retrieval.test.ts —— 管理列举 / 内部语义检索 / 普通搜索矩阵（事件 #28 · T04）
 *
 * 覆盖验收 A10–A12：
 *   A10 不传搜索词按锚点列举（管理列表可见待确认）；普通语义 / 全文 / 公开接口伪造用途均无待确认片段与计数
 *   A11 内部整理与内部检索：漏传事件、错事件、同号异库、C 越权、A 正确传入 —— 仅最后一种可取事件待确认
 *   A12 已建索引后解绑 / 撤权 / 关闭事件，再命中旧缓存 → 无标题、摘要、计数或输出泄露
 *
 * 运行：node_modules/.bin/jiti test/memory-retrieval.test.ts
 */

import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import type { IncomingMessage, ServerResponse } from 'node:http';

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ki-retrieval-'));
const SCOPE = 'retrieval-a';
const SCOPE_X = 'retrieval-x';
const cwd = path.join(tmpRoot, 'work');
const chatDir = path.join(tmpRoot, 'chat');
const configPath = path.join(tmpRoot, 'config.yaml');
fs.mkdirSync(cwd, { recursive: true });
fs.mkdirSync(chatDir, { recursive: true });
fs.writeFileSync(configPath, JSON.stringify({
  dataDir: path.join(tmpRoot, 'kb'),
  vectorDir: path.join(tmpRoot, 'vector'),
  chatDir,
  scopes: { [SCOPE]: {}, [SCOPE_X]: {} },
}));
process.env.KI_CONFIG_PATH = configPath;
process.env.KI_HOME = tmpRoot;

const { resetConfigCache } = await import('../src/lib/config.js');
const { initScope } = await import('../src/lib/store.js');
const { getEventsDir } = await import('../src/lib/events/store.js');
const anchors = await import('../src/lib/memory/anchors.js');
const sessionStore = await import('../src/lib/session-memory/store.js');
const domain = await import('../src/lib/session-memory/domain.js');
const { internalRecall } = await import('../src/lib/session-memory/internal-recall.js');
const { executeSearch } = await import('../src/search.js');
const { writeMemories } = await import('../src/lib/memory/store.js');
const { handleGovernanceRoutes } = await import('../src/lib/governance-http.js');
type AutoMemory = import('../src/lib/session-memory/store.js').AutoMemory;
type Model = import('../src/lib/session-memory/prompts.js').Model;

const T0 = Date.UTC(2026, 11, 30, 12, 0, 0);
const DAY = 86_400_000;
const realNow = Date.now;
const at = (ms: number) => { Date.now = () => ms; };
const resetClock = () => { Date.now = realNow; };
const actor = { tokenId: 'tok', scope: SCOPE, cwd };
let normalAnchorId = '';

function writeEvent(scope: string, id: string, shortId: number, title: string, closedAt: number | null = null) {
  const dir = getEventsDir(scope);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${id}.json`), JSON.stringify({
    id, shortId, scope, title, description: '', expectedEffect: '', typeId: 'et_1',
    stageKey: 'st_1', stageIndex: 0, closedAt, terminatedAt: null,
    revision: 1, createdAt: T0 - DAY, updatedAt: T0 - DAY,
  }));
}

function patchEvent(scope: string, id: string, patch: Record<string, unknown>) {
  const file = path.join(getEventsDir(scope), `${id}.json`);
  const rec = JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>;
  fs.writeFileSync(file, JSON.stringify({ ...rec, ...patch }));
}

async function putMemory(m: Partial<AutoMemory> & { id: string; title: string }) {
  await sessionStore.transaction(SCOPE, (db) => {
    db.memories.push({
      owner: 'scope', thread: 'seed-thread', turns: [1], anchor: '种子', body: '种子正文', condition: '默认',
      version: 1, created: T0, updatedAt: T0, expiresAt: null, state: 'active', ...m,
    } as AutoMemory);
  });
}

/* HTTP 测试桩 */
function mkReq(method: string, payload?: unknown): IncomingMessage {
  const req = new EventEmitter() as unknown as IncomingMessage;
  (req as unknown as { method: string }).method = method;
  const raw = payload === undefined ? '' : JSON.stringify(payload);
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
async function call(method: string, url: string, payload?: unknown): Promise<{ status: number; body: Record<string, any> }> {
  const { res, json, status } = mkRes();
  const handled = await handleGovernanceRoutes(
    mkReq(method, payload), res, new URL(url, 'http://127.0.0.1'),
    { authScopes: null, operator: { type: 'user', label: 'test-admin' } },
  );
  assert.equal(handled, true, `路由未命中：${method} ${url}`);
  return { status: status(), body: json() };
}

before(async () => {
  resetConfigCache();
  initScope(SCOPE);
  initScope(SCOPE_X);
  at(T0);
  writeEvent(SCOPE, 'evt_23', 23, '会话记忆');
  writeEvent(SCOPE, 'evt_28', 28, '记忆治理');
  writeEvent(SCOPE, 'evt_29', 29, '已关闭事件', T0 - DAY);
  writeEvent(SCOPE_X, 'evt_x23', 23, '异库同号事件');
  const normal = await anchors.registerAnchor(SCOPE, { name: '前端规范', aiMode: 'direct' });
  normalAnchorId = normal.id;
  writeMemories(SCOPE, [{
    id: 'm-manual-1', title: '正式导出规范', anchor: '前端规范', content: '导出正式记忆：保留 100 条',
    keywords: [], associations: [], createdAt: T0 - DAY, updatedAt: T0 - DAY, scope: SCOPE,
    source: 'test', relationKey: 'manual-export', history: [],
  }]);
  await putMemory({ id: 'm-normal', title: '普通生效导出', anchor: '前端规范', anchorId: normalAnchorId, body: '导出保留 100 条', condition: '通用', state: 'active', expiresAt: T0 + 30 * DAY });
  await putMemory({ id: 'm-evt-active', title: '事件生效导出', anchor: '会话记忆', event: 'evt_23', anchorId: 'event:evt_23', body: '导出采用流式方案', condition: '事件内', state: 'active', expiresAt: null });
  await putMemory({ id: 'm-evt-review', title: '事件待确认导出', anchor: '会话记忆', event: 'evt_23', anchorId: 'event:evt_23', body: '导出可能采用批量方案', condition: '事件内', state: 'review', expiresAt: null, missingVerification: '缺少实测结果' });
  await putMemory({ id: 'm-evt28-active', title: '另一事件导出', anchor: '记忆治理', event: 'evt_28', anchorId: 'event:evt_28', body: '导出保留 200 条', condition: '事件内', state: 'active', expiresAt: null });
  await putMemory({ id: 'm-closed', title: '已关闭事件导出', anchor: '已关闭事件', event: 'evt_29', anchorId: 'event:evt_29', body: '已关闭事件的导出结论', condition: '事件内', state: 'active', expiresAt: null });
  await putMemory({ id: 'm-closed-review', title: '已关闭事件待确认', anchor: '已关闭事件', event: 'evt_29', anchorId: 'event:evt_29', body: '已关闭事件的待确认导出', condition: '事件内', state: 'review', expiresAt: null });
  await putMemory({ id: 'm-unclassified', title: '待归类导出', anchor: '导出策略', body: '待归类的导出规则', condition: '通用', state: 'unclassified', expiresAt: T0 + 7 * DAY, firstEffectiveAt: T0 });
  await putMemory({ id: 'm-disabled', title: '停用导出', anchor: '前端规范', anchorId: normalAnchorId, body: '导出停用结论', condition: '通用', state: 'disabled', expiresAt: T0 + 30 * DAY });
  await putMemory({ id: 'm-archived', title: '归档导出', anchor: '会话记忆', event: 'evt_23', anchorId: 'event:evt_23', body: '导出归档结论', condition: '事件内', state: 'archived', archivedFrom: 'active', expiresAt: null });
  await putMemory({ id: 'm-normal-review', title: '普通待确认导出', anchor: '前端规范', anchorId: normalAnchorId, body: '普通待确认导出结论', condition: '通用', state: 'review', expiresAt: null });
  await putMemory({ id: 'm-expired', title: '过期导出', anchor: '前端规范', anchorId: normalAnchorId, body: '导出过期结论', condition: '通用', state: 'active', expiresAt: T0 - 1 });
});

after(() => {
  resetClock();
  try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch { /* 忽略清理失败 */ }
  resetConfigCache();
});

/* ════════════════ A10 管理列举 vs 普通检索 ════════════════ */
describe('A10 不传搜索词按锚点列举；普通语义 / 全文 / 伪造用途均无待确认', () => {
  it('管理列表按锚点列举（无搜索词）：事件待确认可见且带缺失依据', async () => {
    at(T0);
    try {
      const review = anchors.listMemories(SCOPE, { anchorId: 'event:evt_23', state: 'review' });
      assert.equal(review.total, 1);
      assert.equal(review.items[0]!.id, 'm-evt-review');
      assert.equal(review.items[0]!.state, 'review');
      assert.equal(review.items[0]!.missingVerification, '缺少实测结果');
      assert.equal(review.items[0]!.anchorId, 'event:evt_23');

      const all = anchors.listMemories(SCOPE, { anchorId: normalAnchorId });
      const ids = all.items.map((i) => i.id);
      assert.ok(ids.includes('m-normal'), '自动生效记忆');
      assert.ok(ids.includes('m-manual-1'), '手动正式记忆（source=manual, state=permanent）');
      assert.ok(ids.includes('m-normal-review'), '旧普通待确认可被管理列举');
      assert.ok(ids.includes('m-expired'), '过期项可被管理筛选');
      assert.ok(ids.includes('m-disabled'));
      assert.equal(all.items.find((i) => i.id === 'm-manual-1')!.state, 'permanent');
      assert.equal(all.items.find((i) => i.id === 'm-expired')!.state, 'expired');

      const unclassified = anchors.listMemories(SCOPE, { bucket: 'unclassified' });
      assert.equal(unclassified.total, 1);
      assert.equal(unclassified.items[0]!.id, 'm-unclassified');
      assert.equal(unclassified.items[0]!.anchorId, null);
      assert.equal(unclassified.items[0]!.state, 'unclassified');

      // 不传 anchorId 也不传 bucket → 400；非法 state → 400
      await assert.rejects(Promise.resolve().then(() => anchors.listMemories(SCOPE, {})), (err: { code?: string }) => err.code === 'ANCHOR_INVALID');
      await assert.rejects(Promise.resolve().then(() => anchors.listMemories(SCOPE, { anchorId: normalAnchorId, state: 'bogus' })), (err: { code?: string }) => err.code === 'ANCHOR_INVALID');
      // 分页
      const p1 = anchors.listMemories(SCOPE, { anchorId: normalAnchorId, limit: 1 });
      assert.equal(p1.items.length, 1);
      assert.ok(p1.nextCursor);
      const p2 = anchors.listMemories(SCOPE, { anchorId: normalAnchorId, limit: 1, cursor: p1.nextCursor! });
      assert.notEqual(p2.items[0]!.id, p1.items[0]!.id);
    } finally {
      resetClock();
    }
  });

  it('HTTP GET /api/governance/anchors/memories：按锚点 / 状态 / 待归类分页', async () => {
    at(T0);
    try {
      const res = await call('GET', `/api/governance/anchors/memories?scope=${SCOPE}&anchorId=${encodeURIComponent('event:evt_23')}&state=review`);
      assert.equal(res.status, 200, JSON.stringify(res.body));
      assert.equal(res.body.total, 1);
      assert.equal(res.body.items[0].id, 'm-evt-review');
      const un = await call('GET', `/api/governance/anchors/memories?scope=${SCOPE}&bucket=unclassified`);
      assert.equal(un.status, 200);
      assert.equal(un.body.total, 1);
      const bad = await call('GET', `/api/governance/anchors/memories?scope=${SCOPE}`);
      assert.equal(bad.status, 400);
      assert.equal(bad.body.code, 'ANCHOR_INVALID');
    } finally {
      resetClock();
    }
  });

  it('普通语义 / 全文检索：无待确认、无关闭事件、无待归类 / 停用 / 归档 / 过期；计数同样排除', async () => {
    at(T0);
    try {
      const res = await executeSearch({ scope: SCOPE, query: '导出', mode: 'fulltext', limit: 20, source: 'memory' });
      assert.equal(res.ok, true, res.ok ? '' : (res as { error: string }).error);
      if (!res.ok) return;
      const mems = res.memories ?? [];
      const titles = mems.map((m) => m.title);
      assert.ok(titles.includes('普通生效导出'));
      assert.ok(titles.includes('事件生效导出'));
      assert.ok(titles.includes('另一事件导出'));
      for (const bad of ['事件待确认导出', '普通待确认导出', '已关闭事件导出', '已关闭事件待确认', '待归类导出', '停用导出', '归档导出', '过期导出']) {
        assert.equal(titles.includes(bad), false, `普通检索不得返回：${bad}`);
      }
      const total = (res as unknown as { memoryTotal?: number }).memoryTotal ?? 0;
      assert.ok(total >= 3);
      assert.ok(total <= 6, `计数不得包含待确认 / 关闭事件等（memoryTotal=${total}）`);
      // 全文直查（domain 层）
      const direct = domain.searchAutomaticMemories(SCOPE, '导出');
      assert.equal(direct.items.some((m) => m.title === '事件待确认导出'), false);
      assert.equal(direct.items.some((m) => m.title === '已关闭事件导出'), false);
    } finally {
      resetClock();
    }
  });

  it('公开接口伪造用途（eventId / purpose 透传）：仍无待确认', async () => {
    at(T0);
    try {
      const forged = await executeSearch({
        scope: SCOPE, query: '导出', mode: 'fulltext', limit: 20, source: 'memory',
        eventId: 'evt_23', purpose: 'internal', internal: true,
      } as unknown as Parameters<typeof executeSearch>[0]);
      assert.equal(forged.ok, true);
      if (!forged.ok) return;
      const titles = (forged.memories ?? []).map((m) => m.title);
      assert.equal(titles.includes('事件待确认导出'), false, '公开检索不得因伪造参数解锁待确认');
      assert.equal(titles.includes('普通待确认导出'), false);
    } finally {
      resetClock();
    }
  });
});

/* ════════════════ A11 内部检索 / 内部整理 ════════════════ */
describe('A11 内部检索与内部整理：漏传 / 错事件 / 同号异库 / C 越权 / A 正确传入', () => {
  it('内部检索：仅显式传同库开放且有权的事件 ID 才返回事件待确认（带状态与缺失依据）', () => {
    at(T0);
    try {
      const base = { scope: SCOPE, query: '导出', purpose: 'organize' as const };
      // 漏传 eventId
      const missing = internalRecall({ ...base });
      assert.equal(missing.items.some((i) => i.id === 'm-evt-review'), false);
      assert.equal(missing.items.some((i) => i.id === 'm-evt-active'), false, '无事件上下文不返回事件内容');
      assert.ok(missing.items.some((i) => i.id === 'm-normal'), '普通有效仍可参与');
      // 错事件（evt_28）
      const wrong = internalRecall({ ...base, eventId: 'evt_28' });
      assert.equal(wrong.items.some((i) => i.id === 'm-evt-review'), false);
      assert.ok(wrong.items.some((i) => i.id === 'm-evt28-active'));
      assert.equal(wrong.items.some((i) => i.id === 'm-evt-active'), false);
      // 同号异库（另一库的 #23 事件 id；以及短号 '#23'）
      const otherScope = internalRecall({ ...base, eventId: 'evt_x23' });
      assert.equal(otherScope.eventId, null);
      assert.equal(otherScope.items.some((i) => i.id === 'm-evt-review'), false);
      const shortId = internalRecall({ ...base, eventId: '#23' });
      assert.equal(shortId.eventId, null);
      assert.equal(shortId.items.some((i) => i.id === 'm-evt-review'), false);
      // C 越权
      const denied = internalRecall({ ...base, eventId: 'evt_23', authorize: () => false });
      assert.equal(denied.eventId, null);
      assert.equal(denied.items.some((i) => i.id === 'm-evt-review'), false);
      assert.equal(denied.items.some((i) => i.id === 'm-evt-active'), false);
      // A 正确传入
      const ok = internalRecall({ ...base, eventId: 'evt_23', authorize: () => true });
      assert.equal(ok.eventId, 'evt_23');
      const review = ok.items.find((i) => i.id === 'm-evt-review');
      assert.ok(review, '显式匹配事件才可取待确认');
      assert.equal(review!.state, 'review');
      assert.equal(review!.missingVerification, '缺少实测结果');
      assert.ok(ok.items.some((i) => i.id === 'm-evt-active'));
      // 待归类 / 停用 / 归档 / 过期 / 旧普通待确认均不参与
      for (const bad of ['m-unclassified', 'm-disabled', 'm-archived', 'm-expired', 'm-normal-review', 'm-closed', 'm-closed-review']) {
        assert.equal(ok.items.some((i) => i.id === bad), false, `内部检索不得返回：${bad}`);
      }
      // purpose 必填（服务端调用链决定）
      assert.throws(() => internalRecall({ scope: SCOPE, query: '导出', eventId: 'evt_23', purpose: '' }), /INTERNAL_RECALL_PURPOSE_REQUIRED/);
    } finally {
      resetClock();
    }
  });

  it('反复命中不续期、不产生投递副作用', () => {
    at(T0);
    try {
      const before = JSON.stringify(sessionStore.snapshot(SCOPE).memories.find((m) => m.id === 'm-evt-active'));
      internalRecall({ scope: SCOPE, query: '导出', eventId: 'evt_23', purpose: 'memory-search' });
      internalRecall({ scope: SCOPE, query: '导出', eventId: 'evt_23', purpose: 'memory-search' });
      const after = JSON.stringify(sessionStore.snapshot(SCOPE).memories.find((m) => m.id === 'm-evt-active'));
      assert.equal(after, before, '命中不修改 expiresAt / updatedAt');
      const threads = sessionStore.snapshot(SCOPE).threads;
      assert.equal(threads.some((t) => (t.batches ?? []).length > 0), false, '内部检索不产生投递批次');
    } finally {
      resetClock();
    }
  });

  it('内部整理：候选随事件上下文限定（绑定 #23 可见其待确认；无事件 / 其他事件不可见）', async () => {
    at(T0);
    try {
      await sessionStore.transaction(SCOPE, (db) => {
        db.threads = db.threads.filter((t) => !t.threadId.startsWith('a11-'));
      });
      const { consent } = sessionStore;
      await consent(actor, { retain: true, model: true, organize: true });
      const seen: Record<string, Array<{ id: string; state: string }>> = {};
      const makeModel = (key: string, eventIds: number[]): Model => async (step, input) => {
        if (step === 'scene') {
          return { goal: '目标', change: 'new', stage: '开发', anchors: ['锚点'], evidence: '已确认', eventIds, review: false };
        }
        if (step === 'select') return { selected: [], review: [], reason: '无' };
        const parsed = JSON.parse(input.user) as { 已有记忆?: Array<{ id: string; state: string }> };
        seen[key] = (parsed['已有记忆'] ?? []).map((c) => ({ id: c.id, state: c.state }));
        return { items: [], skipped: ['无新增'] };
      };
      const run = async (threadId: string, text: string, eventIds: number[]) => {
        const deps = { check: () => true, model: makeModel(threadId, eventIds), lookup: async () => [] as string[] };
        const mk = (event: 'UserPromptSubmit' | 'Stop' | 'SessionEnd', extra: Record<string, unknown> = {}) => ({
          host: 'codex' as const, scope: SCOPE, cwd, threadId, turnId: 't1', epoch: 'initial',
          requestId: randomUUID(), event, search: event === 'UserPromptSubmit', ...extra,
        });
        let r = await (await import('../src/lib/session-memory/service.js')).receive(actor, mk('UserPromptSubmit', { text }), deps);
        await r.background?.();
        r = await (await import('../src/lib/session-memory/service.js')).receive(actor, mk('Stop', { text: '已处理' }), deps);
        await r.background?.();
        r = await (await import('../src/lib/session-memory/service.js')).receive(actor, mk('SessionEnd'), deps);
        await r.background?.();
      };
      await run('a11-bound-23', '确认 #23 的导出规则', [23]);
      const c23 = seen['a11-bound-23'] ?? [];
      assert.ok(c23.some((c) => c.id === 'm-evt-review' && c.state === 'review'), '绑定 #23 的内部整理可见事件待确认候选');
      assert.ok(c23.some((c) => c.id === 'm-evt-active'));
      assert.equal(c23.some((c) => c.id === 'm-evt28-active'), false, '其他事件候选不可见');
      assert.equal(c23.some((c) => c.id === 'm-normal-review'), false, '旧普通待确认不参与内部整理');

      await run('a11-unbound', '确认通用导出规则', []);
      const cNone = seen['a11-unbound'] ?? [];
      assert.equal(cNone.some((c) => c.id === 'm-evt-review'), false, '漏传事件不返回待确认');
      assert.ok(cNone.some((c) => c.id === 'm-normal'), '普通有效可见');

      await run('a11-bound-28', '确认 #28 的导出规则', [28]);
      const c28 = seen['a11-bound-28'] ?? [];
      assert.ok(c28.some((c) => c.id === 'm-evt28-active'));
      assert.equal(c28.some((c) => c.id === 'm-evt-review'), false, '错事件不返回 #23 待确认');
    } finally {
      resetClock();
    }
  });
});

/* ════════════════ A12 缓存 / 关闭 / 解绑 / 撤权 ════════════════ */
describe('A12 已建索引后关闭事件 / 解绑 / 撤权：无标题、摘要、计数或输出泄露', () => {
  it('先命中再关闭事件：普通检索与内部检索立即不再返回', () => {
    at(T0);
    try {
      // 已建索引（先命中一次，触发缓存）
      const before = domain.searchAutomaticMemories(SCOPE, '导出');
      assert.ok(before.items.some((m) => m.title === '事件生效导出'));
      const recallBefore = internalRecall({ scope: SCOPE, query: '导出', eventId: 'evt_23', purpose: 'memory-search' });
      assert.ok(recallBefore.items.some((i) => i.id === 'm-evt-review'));

      // 关闭事件（不改会话状态文件，验证事件状态实时判定）
      patchEvent(SCOPE, 'evt_23', { closedAt: T0 });
      const after = domain.searchAutomaticMemories(SCOPE, '导出');
      assert.equal(after.items.some((m) => m.title === '事件生效导出'), false, '关闭事件后普通检索不得返回');
      assert.equal(after.items.some((m) => m.title === '事件待确认导出'), false);
      const recallAfter = internalRecall({ scope: SCOPE, query: '导出', eventId: 'evt_23', purpose: 'memory-search' });
      assert.equal(recallAfter.items.some((i) => i.id === 'm-evt-review'), false, '关闭事件后内部检索不返回');
      assert.equal(recallAfter.items.some((i) => i.id === 'm-evt-active'), false);
      assert.equal(recallAfter.eventId, null);

      // 重新打开：恢复可见（原状态未丢）
      patchEvent(SCOPE, 'evt_23', { closedAt: null });
      assert.ok(domain.searchAutomaticMemories(SCOPE, '导出').items.some((m) => m.title === '事件生效导出'));
    } finally {
      resetClock();
    }
  });

  it('解绑（事件删除清理）后：记忆停用，检索无泄露；撤权后内部检索不返回', async () => {
    at(T0);
    try {
      await domain.purgeEventLinks(SCOPE, 'evt_23');
      const m = sessionStore.snapshot(SCOPE).memories.find((x) => x.id === 'm-evt-active')!;
      assert.equal(m.state, 'disabled', '解绑后事件记忆停用');
      assert.equal(domain.searchAutomaticMemories(SCOPE, '导出').items.some((x) => x.title === '事件生效导出'), false);
      const recall = internalRecall({ scope: SCOPE, query: '导出', eventId: 'evt_23', purpose: 'memory-search' });
      assert.equal(recall.items.some((i) => i.id === 'm-evt-active'), false);

      // 撤权：内部检索拒绝返回事件内容与待确认（evt_28）
      const denied = internalRecall({ scope: SCOPE, query: '导出', eventId: 'evt_28', purpose: 'memory-search', authorize: () => false });
      assert.equal(denied.items.some((i) => i.id === 'm-evt28-active'), false);
      assert.equal(denied.total <= 2, true, '计数同样不包含未授权事件记录');
      // 管理列举计数：事件锚点下的待确认归档后不计入 review
      const counts = anchors.listAnchors(SCOPE, { kind: 'event' }).items.find((v) => v.eventId === 'evt_23')!.counts;
      assert.equal(counts.review, 0, '待确认项已停用 / 不参与 review 计数');
    } finally {
      resetClock();
    }
  });
});
