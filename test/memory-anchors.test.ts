/**
 * memory-anchors.test.ts —— 记忆锚点注册表 / 库默认 / 策略快照 / 预演提交撤销 / 事件失效（事件 #28 · T02）
 *
 * 覆盖验收 A01–A05（固定时钟 2026-12-30 12:00 UTC）：
 *   A01 注册判重（半角 / 大小写 / 空白 / 旧别名）、跨库独立、改名不换 ID、停用
 *   A02 普通继承 7 天 → 次日改库默认 30 天 → 旧项不变、新项 30 天；提前业务截止优先
 *   A03 永久改 30 天：仅新增零改动；存量预演 3 过期 / 4 有效 / 1 锁定跳过；提交后撤销恢复原期限
 *   A04 预演后改一条 → 提交零写入；重复提交仅一笔审计；后改名再撤销不覆盖改名
 *   A05 第 8 天确认事件待确认；先关闭再确认被拒；重开不自动恢复
 *
 * 运行：node_modules/.bin/jiti test/memory-anchors.test.ts
 */

import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ki-anchors-'));
const SCOPE = 'anchor-a';
const SCOPE_B = 'anchor-b';
const cwd = path.join(tmpRoot, 'work');
const chatDir = path.join(tmpRoot, 'chat');
const configPath = path.join(tmpRoot, 'config.yaml');

fs.mkdirSync(cwd, { recursive: true });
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
const { getKbDir } = await import('../src/lib/scope.js');
const { getEventsDir } = await import('../src/lib/events/store.js');
const anchors = await import('../src/lib/memory/anchors.js');
const sessionStore = await import('../src/lib/session-memory/store.js');
const sessionApi = await import('../src/lib/session-memory/service.js');
const { handleGovernanceRoutes } = await import('../src/lib/governance-http.js');
type AutoMemory = import('../src/lib/session-memory/store.js').AutoMemory;
type Model = import('../src/lib/session-memory/prompts.js').Model;

const T0 = Date.UTC(2026, 11, 30, 12, 0, 0);
const DAY = 86_400_000;
const realNow = Date.now;
const at = (ms: number) => { Date.now = () => ms; };
const resetClock = () => { Date.now = realNow; };

function writeEvent(scope: string, id: string, shortId: number, title: string, extra: Record<string, unknown> = {}) {
  const dir = getEventsDir(scope);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${id}.json`), JSON.stringify({
    id, shortId, scope, title, description: '', expectedEffect: '', typeId: 'et_1',
    stageKey: 'st_1', stageIndex: 0, closedAt: null, terminatedAt: null,
    revision: 1, createdAt: T0 - DAY, updatedAt: T0 - DAY, ...extra,
  }));
}

function readEvent(scope: string, id: string): Record<string, unknown> {
  return JSON.parse(fs.readFileSync(path.join(getEventsDir(scope), `${id}.json`), 'utf8')) as Record<string, unknown>;
}

function patchEvent(scope: string, id: string, patch: Record<string, unknown>) {
  const rec = readEvent(scope, id);
  fs.writeFileSync(path.join(getEventsDir(scope), `${id}.json`), JSON.stringify({ ...rec, ...patch }));
}

async function putMemory(scope: string, m: Partial<AutoMemory> & { id: string; anchor: string; title: string }) {
  await sessionStore.transaction(scope, (db) => {
    db.memories.push({
      owner: 'scope',
      thread: 'thread-1',
      turns: [1],
      body: '正文',
      condition: '条件',
      version: 1,
      created: Date.now(),
      expiresAt: null,
      state: 'active',
      ...m,
    } as AutoMemory);
  });
}

async function readMemory(scope: string, id: string): Promise<AutoMemory | undefined> {
  return sessionStore.snapshot(scope).memories.find((m) => m.id === id);
}

async function expectCode(promise: Promise<unknown>, code: string) {
  await assert.rejects(promise, (err: { code?: string; message?: string }) => {
    assert.equal(err.code, code, `期望错误码 ${code}，实际 ${err.code ?? err.message}`);
    return true;
  });
}

/* ─── HTTP 测试桩（与 memory-governance.test.ts 同款）─── */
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
    mkReq(method, payload),
    res,
    new URL(url, 'http://127.0.0.1'),
    { authScopes: null, operator: { type: 'user', label: 'test-admin' } },
  );
  assert.equal(handled, true, `路由未命中：${method} ${url}`);
  return { status: status(), body: json() };
}

before(() => {
  resetConfigCache();
  initScope(SCOPE);
  initScope(SCOPE_B);
  writeEvent(SCOPE, 'evt_23', 23, '会话记忆');
  writeEvent(SCOPE, 'evt_28', 28, '记忆治理');
});

after(() => {
  resetClock();
  try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch { /* 忽略清理失败 */ }
  resetConfigCache();
});

/* ════════════════ A01 注册表 ════════════════ */
describe('A01 锚点注册 / 判重 / 改名 / 停用 / 跨库独立', () => {
  let idA = '';
  let idB = '';
  let idFull = '';

  it('注册普通锚点：id 稳定、默认继承 / 需批准、revision=1', async () => {
    const a = await anchors.registerAnchor(SCOPE, { name: '前端开发规范', description: '前端约定' });
    idA = a.id;
    assert.match(a.id, /^a_[0-9a-f]{12}$/);
    assert.equal(a.kind, 'normal');
    assert.equal(a.name, '前端开发规范');
    assert.equal(a.status, 'active');
    assert.deepEqual(a.policy, { kind: 'inherit', days: null, resolvedDays: 7, source: 'scope_default' });
    assert.equal(a.aiMode, 'approve');
    assert.equal(a.revision, 1);
  });

  it('同库重复注册（空白 / 大小写 / 全角半角）→ NAME_TAKEN；跨库独立', async () => {
    await expectCode(anchors.registerAnchor(SCOPE, { name: '  前端开发规范  ' }), 'NAME_TAKEN');
    await expectCode(anchors.registerAnchor(SCOPE, { name: '前端开发规范' }), 'NAME_TAKEN');
    const full = await anchors.registerAnchor(SCOPE, { name: 'Front End' });
    idFull = full.id;
    // 全角字母 + 全角空格经 NFKC 归一后与半角等价
    await expectCode(anchors.registerAnchor(SCOPE, { name: 'Ｆｒｏｎｔ　Ｅｎｄ' }), 'NAME_TAKEN');
    await expectCode(anchors.registerAnchor(SCOPE, { name: 'front   end' }), 'NAME_TAKEN');
    // 跨库同名独立
    const b = await anchors.registerAnchor(SCOPE_B, { name: '前端开发规范' });
    idB = b.id;
    assert.notEqual(b.id, idA);
  });

  it('别名与名称共用判重；旧名改名后保留为别名', async () => {
    const edited = await anchors.editAnchor(SCOPE, idA, { aliases: ['前端规范'], expectedRevision: 1 });
    assert.deepEqual(edited.aliases, ['前端规范']);
    await expectCode(anchors.registerAnchor(SCOPE, { name: '前端规范' }), 'NAME_TAKEN');
    await expectCode(anchors.registerAnchor(SCOPE, { name: '前端开发规范' }), 'NAME_TAKEN');

    const renamed = await anchors.editAnchor(SCOPE, idA, { name: '前端开发约定', expectedRevision: 2 });
    assert.equal(renamed.id, idA, '改名不换 ID');
    assert.equal(renamed.name, '前端开发约定');
    assert.ok(renamed.aliases.includes('前端开发规范'), '旧名保留为别名');
    assert.ok(renamed.aliases.includes('前端规范'));
    assert.equal(renamed.revision, 3);
    // 旧名仍占用判重（别名）
    await expectCode(anchors.registerAnchor(SCOPE, { name: '前端开发规范' }), 'NAME_TAKEN');
    // 通过旧别名解析回同一锚点
    const store = anchors.readAnchorStore(SCOPE);
    assert.equal(anchors.resolveAnchorId(store, { anchor: '前端开发规范' }), idA);
  });

  it('停用只阻止新归类：状态落盘、有效记忆仍可用', async () => {
    const disabled = await anchors.editAnchor(SCOPE, idA, { status: 'disabled', expectedRevision: 3 });
    assert.equal(disabled.status, 'disabled');
    assert.ok(disabled.allowedActions.includes('enable'));
    await putMemory(SCOPE, {
      id: 'm-a01', anchor: '前端开发约定', anchorId: idA, title: '有效记忆',
      state: 'active', expiresAt: null, firstEffectiveAt: T0,
    });
    const m = await readMemory(SCOPE, 'm-a01');
    assert.equal(sessionApi.usable(m!, undefined), true, '停用锚点下的既有有效记忆照常可用');
    const restored = await anchors.editAnchor(SCOPE, idA, { status: 'active', expectedRevision: 4 });
    assert.equal(restored.status, 'active');
  });

  it('非法名称 / 策略被拒：空名、保留名、冒充事件编号、非法天数', async () => {
    await expectCode(anchors.registerAnchor(SCOPE, { name: '   ' }), 'ANCHOR_INVALID');
    await expectCode(anchors.registerAnchor(SCOPE, { name: '待归类' }), 'ANCHOR_INVALID');
    await expectCode(anchors.registerAnchor(SCOPE, { name: '#28' }), 'ANCHOR_INVALID');
    await expectCode(anchors.registerAnchor(SCOPE, { name: 'evt_abc' }), 'ANCHOR_INVALID');
    await expectCode(anchors.registerAnchor(SCOPE, { name: '坏策略', policy: { kind: 'days', days: 15 } }), 'INVALID_POLICY');
    await expectCode(anchors.registerAnchor(SCOPE, { name: '坏策略2', policy: { kind: 'follow_event' } }), 'INVALID_POLICY');
    // 事件锚点不可手工编辑
    await expectCode(anchors.editAnchor(SCOPE, 'event:evt_23', { name: '改事件锚点' }), 'ANCHOR_INVALID');
  });

  it('列表：普通 + 事件锚点、过滤与分页', async () => {
    const all = anchors.listAnchors(SCOPE, { limit: 50 });
    assert.ok(all.items.some((v) => v.id === idA && v.kind === 'normal'));
    assert.ok(all.items.some((v) => v.id === 'event:evt_23' && v.kind === 'event' && v.eventShortId === 23));
    const ev = anchors.listAnchors(SCOPE, { kind: 'event' });
    assert.equal(ev.items.every((v) => v.kind === 'event'), true);
    const q = anchors.listAnchors(SCOPE, { q: '前端开发约定' });
    assert.equal(q.items.length, 1);
    assert.equal(q.items[0]!.id, idA);
    const page1 = anchors.listAnchors(SCOPE, { limit: 1 });
    assert.equal(page1.items.length, 1);
    assert.ok(page1.nextCursor);
    const page2 = anchors.listAnchors(SCOPE, { limit: 1, cursor: page1.nextCursor! });
    assert.equal(page2.items.length, 1);
    assert.notEqual(page2.items[0]!.id, page1.items[0]!.id);
  });
});

/* ════════════════ A02 库默认与期限 ════════════════ */
describe('A02 库默认 7 天 → 次日改 30 天：旧项不变、新项 30 天、业务截止优先', () => {
  let anchorId = '';
  let threadSeq = 0;

  function input(threadId: string, event: 'UserPromptSubmit' | 'Stop' | 'SessionEnd', extra: Record<string, unknown> = {}) {
    return {
      scope: SCOPE, cwd, host: 'codex' as const, epoch: 'initial', threadId,
      turnId: 't1', requestId: randomUUID(), event, search: event === 'UserPromptSubmit', ...extra,
    };
  }

  const model: Model = async (step) => {
    if (step === 'scene') {
      return { goal: '锚点策略', change: 'new', stage: '开发', anchors: ['锚点'], evidence: '已确认', eventIds: [], review: false };
    }
    if (step === 'select') return { selected: [], review: [], reason: '无' };
    return {
      items: [{ action: 'propose', title: '策略快照规则', anchor: '前端开发约定-策略', condition: '同一轮', body: `正文-${threadSeq}`, turns: [1] }],
      skipped: [],
    };
  };
  const deps = { check: () => true, model, lookup: async () => [] as string[] };

  async function sendEvent(threadId: string, event: 'UserPromptSubmit' | 'Stop' | 'SessionEnd', extra: Record<string, unknown> = {}) {
    const r = await sessionApi.receive({ tokenId: 'tok', scope: SCOPE, cwd }, input(threadId, event, extra), deps);
    await r.background?.();
    return r.response;
  }

  async function organizeOne(threadId: string) {
    threadSeq += 1;
    await sendEvent(threadId, 'UserPromptSubmit', { text: '确认规则' });
    await sendEvent(threadId, 'Stop', { text: '已确认' });
    await sendEvent(threadId, 'SessionEnd', {});
  }

  before(async () => {
    await sessionApi.consent({ tokenId: 'tok', scope: SCOPE, cwd }, { retain: true, model: true, organize: true });
    const a = await anchors.registerAnchor(SCOPE, { name: '前端开发约定-策略', policy: { kind: 'inherit' }, aiMode: 'direct' });
    anchorId = a.id;
  });

  it('继承 7 天：新记忆按库默认落盘（firstEffectiveAt / policySnapshot / expiresAt）', async () => {
    at(T0);
    try {
      await organizeOne('t-a02-1');
      const list = sessionApi.listAutomatic({ tokenId: 'tok', scope: SCOPE, cwd });
      const m = list.find((x) => x.body === '正文-1');
      assert.ok(m, '整理应产出记忆');
      assert.equal(m!.anchorId, anchorId);
      assert.equal(m!.expiresAt, T0 + 7 * DAY);
      assert.equal(m!.firstEffectiveAt, T0);
      assert.equal(m!.policySnapshot?.kind, 'days');
      assert.equal(m!.policySnapshot?.resolvedDays, 7);
      assert.equal(m!.policySnapshot?.source, 'scope_default');
      assert.equal(m!.policySnapshot?.defaultsRevision, 0);
      assert.equal(sessionApi.usable(m as unknown as AutoMemory, undefined), true);
      // 第 7 天同一时刻失效
      at(T0 + 7 * DAY - 1);
      assert.equal(sessionApi.usable(m as unknown as AutoMemory, undefined), true);
      at(T0 + 7 * DAY);
      assert.equal(sessionApi.usable(m as unknown as AutoMemory, undefined), false, '达到截止瞬间即不可用');
    } finally {
      resetClock();
    }
  });

  it('次日改库默认 30 天：旧项保持第 7 天失效，新项从首次生效算 30 天', async () => {
    at(T0 + DAY);
    try {
      const saved = await anchors.setDefaults(SCOPE, { expectedRevision: 0, normal: { kind: 'days', days: 30 }, event: { kind: 'follow_event' } });
      assert.equal(saved.defaults.revision, 1);
      assert.deepEqual(saved.defaults.normal, { kind: 'days', days: 30 });
      const old = sessionApi.listAutomatic({ tokenId: 'tok', scope: SCOPE, cwd }).find((x) => x.body === '正文-1')!;
      assert.equal(old.expiresAt, T0 + 7 * DAY, '旧项期限不被新默认改写');
      await organizeOne('t-a02-2');
      const fresh = sessionApi.listAutomatic({ tokenId: 'tok', scope: SCOPE, cwd }).find((x) => x.body === '正文-2')!;
      assert.equal(fresh.firstEffectiveAt, T0 + DAY);
      assert.equal(fresh.expiresAt, T0 + DAY + 30 * DAY);
      assert.equal(fresh.policySnapshot?.resolvedDays, 30);
      assert.equal(fresh.policySnapshot?.defaultsRevision, 1);
      // 旧项到第 7 天仍失效
      at(T0 + 7 * DAY);
      assert.equal(sessionApi.usable(old as unknown as AutoMemory, undefined), false);
      assert.equal(sessionApi.usable(fresh as unknown as AutoMemory, undefined), true);
    } finally {
      resetClock();
    }
  });

  it('提前业务截止优先：hardDeadline 早于策略到期时取更早值', async () => {
    const m = sessionApi.listAutomatic({ tokenId: 'tok', scope: SCOPE, cwd }).find((x) => x.body === '正文-2') as unknown as AutoMemory;
    const policy = anchors.resolveNewMemoryPolicy(SCOPE, { anchor: '前端开发约定-策略' }).policy;
    const hard = T0 + DAY + 2 * DAY;
    assert.equal(anchors.computeExpiresAt(m.firstEffectiveAt!, policy, hard), hard);
    assert.equal(anchors.computeExpiresAt(m.firstEffectiveAt!, policy, hard + 60 * DAY), m.expiresAt, '晚于策略到期不生效');
  });

  it('库默认冲突与非法策略被拒', async () => {
    await expectCode(anchors.setDefaults(SCOPE, { expectedRevision: 0, normal: { kind: 'days', days: 30 } }), 'REVISION_CONFLICT');
    await expectCode(anchors.setDefaults(SCOPE, { expectedRevision: 1, normal: { kind: 'inherit' } }), 'INVALID_POLICY');
    await expectCode(anchors.setDefaults(SCOPE, { expectedRevision: 1, normal: { kind: 'days', days: 15 } }), 'INVALID_POLICY');
  });
});

/* ════════════════ A03 存量改期预演 / 提交 / 撤销 ════════════════ */
describe('A03 永久改 30 天：预演 3 过期 / 4 有效 / 1 锁定跳过，提交后可撤销', () => {
  const ages = [60, 45, 30, 29, 15, 3, 1, 90];
  let anchorId = '';
  const ids = ages.map((_, i) => `m-a03-${i}`);

  before(async () => {
    at(T0);
    try {
      const a = await anchors.registerAnchor(SCOPE, { name: '永久锚点', policy: { kind: 'permanent' } });
      anchorId = a.id;
      for (let i = 0; i < ages.length; i += 1) {
        await putMemory(SCOPE, {
          id: ids[i]!,
          anchor: '永久锚点',
          anchorId,
          title: `年龄 ${ages[i]} 天`,
          state: 'active',
          expiresAt: null,
          firstEffectiveAt: T0 - ages[i]! * DAY,
          policySnapshot: anchors.policySnapshotOf(
            { kind: 'permanent', days: null, resolvedDays: null, source: 'anchor', policyRevision: 1, anchorRevision: 1 },
            T0 - ages[i]! * DAY,
          ),
          ...(i === ages.length - 1 ? { locked: true } : {}),
        });
      }
    } finally {
      resetClock();
    }
  });

  it('仅新增模式：零改动（无存量记忆变更项）', async () => {
    at(T0);
    try {
      const preview = await anchors.previewChange(SCOPE, {
        operation: 'policy',
        targetIds: [anchorId],
        expectedVersions: { [anchorId]: 1 },
        payload: { policy: { kind: 'days', days: 30 }, applyTo: 'future' },
      });
      assert.equal(preview.total, 0);
      assert.equal(preview.expireNow, 0);
      assert.equal(preview.remainActive, 0);
      assert.deepEqual(preview.skipped, {});
    } finally {
      resetClock();
    }
  });

  it('存量预演：3 过期 / 4 有效 / 1 锁定跳过；提交后撤销恢复原期限', async () => {
    at(T0);
    try {
      const preview = await anchors.previewChange(SCOPE, {
        operation: 'policy',
        targetIds: [anchorId],
        expectedVersions: { [anchorId]: 1 },
        payload: { policy: { kind: 'days', days: 30 }, applyTo: 'future_and_existing' },
      });
      assert.equal(preview.total, 8);
      assert.equal(preview.expireNow, 3);
      assert.equal(preview.remainActive, 4);
      assert.deepEqual(preview.skipped, { locked: 1 });
      const locked = preview.items.find((i) => i.memoryId === ids[7])!;
      assert.equal(locked.effect, 'skipped');
      assert.equal(locked.reason, 'locked');
      for (const i of [0, 1, 2]) assert.equal(preview.items.find((x) => x.memoryId === ids[i])!.effect, 'expire_now');
      for (const i of [3, 4, 5, 6]) assert.equal(preview.items.find((x) => x.memoryId === ids[i])!.effect, 'remain_active');

      const applied = await anchors.applyChange(SCOPE, { previewId: preview.previewId, requestId: 'req-a03', confirmExpireNow: 3 });
      assert.equal(applied.counts.expireNow, 3);
      assert.equal(applied.counts.remainActive, 4);
      assert.equal(applied.revisions[anchorId], 2);
      const store = anchors.readAnchorStore(SCOPE);
      assert.deepEqual(store.anchors.find((a) => a.id === anchorId)!.policy, { kind: 'days', days: 30 });
      for (let i = 0; i < ages.length; i += 1) {
        const m = (await readMemory(SCOPE, ids[i]!))!;
        if (i === 7) {
          assert.equal(m.expiresAt, null, '锁定项跳过');
          assert.equal(m.version, 1);
          continue;
        }
        const expect = T0 - ages[i]! * DAY + 30 * DAY;
        assert.equal(m.expiresAt, expect, `年龄 ${ages[i]} 天按原始起点重算`);
        assert.equal(m.version, 2);
        if (i < 3) assert.equal(sessionApi.usable(m, undefined), false, '改短后已过期');
        else assert.equal(sessionApi.usable(m, undefined), true);
      }

      const undone = await anchors.undoChange(SCOPE, applied.changeId, { requestId: 'req-a03-undo' });
      assert.equal(undone.reversed, true);
      const afterUndo = anchors.readAnchorStore(SCOPE);
      assert.deepEqual(afterUndo.anchors.find((a) => a.id === anchorId)!.policy, { kind: 'permanent' });
      assert.equal(afterUndo.anchors.find((a) => a.id === anchorId)!.revision, 3);
      for (let i = 0; i < ages.length; i += 1) {
        const m = (await readMemory(SCOPE, ids[i]!))!;
        assert.equal(m.expiresAt, null, '撤销恢复原期限');
        assert.equal(m.version, i === 7 ? 1 : 3);
      }
      const changes = anchors.listChanges(SCOPE, { targetId: anchorId });
      assert.equal(changes.items.length, 2, '提交 + 撤销各一笔审计');
      assert.equal(changes.items[0]!.operation, 'undo');
      assert.equal(changes.items[1]!.undoneBy, changes.items[0]!.changeId);
    } finally {
      resetClock();
    }
  });
});

/* ════════════════ A04 并发 / 幂等 / 撤销边界 ════════════════ */
describe('A04 预演后改一条 → 提交零写入；重复提交一笔审计；后改名再撤销不覆盖改名', () => {
  let anchorId = '';
  let memId = '';

  before(async () => {
    at(T0);
    try {
      const a = await anchors.registerAnchor(SCOPE, { name: '冲突锚点', policy: { kind: 'permanent' } });
      anchorId = a.id;
      memId = 'm-a04-1';
      await putMemory(SCOPE, { id: memId, anchor: '冲突锚点', anchorId, title: '待改期', state: 'active', expiresAt: null, firstEffectiveAt: T0 - DAY });
    } finally {
      resetClock();
    }
  });

  it('预演后有人改一条 → 提交 409 PREVIEW_STALE 且零写入', async () => {
    at(T0);
    try {
      const preview = await anchors.previewChange(SCOPE, {
        operation: 'policy',
        targetIds: [anchorId],
        payload: { policy: { kind: 'days', days: 30 }, applyTo: 'future_and_existing' },
      });
      assert.equal(preview.remainActive, 1);
      // 预演后有人改了一条记忆
      await sessionStore.transaction(SCOPE, (db) => {
        const m = db.memories.find((x) => x.id === memId)!;
        m.body = '被改过的正文';
        m.version += 1;
        m.updatedAt = Date.now();
      });
      await expectCode(anchors.applyChange(SCOPE, { previewId: preview.previewId, requestId: 'req-a04-stale' }), 'PREVIEW_STALE');
      const store = anchors.readAnchorStore(SCOPE);
      assert.deepEqual(store.anchors.find((a) => a.id === anchorId)!.policy, { kind: 'permanent' }, '冲突时锚点零写入');
      assert.equal(store.anchors.find((a) => a.id === anchorId)!.revision, 1);
      const m = (await readMemory(SCOPE, memId))!;
      assert.equal(m.expiresAt, null, '冲突时记忆零写入');
      assert.equal(m.version, 2);
      assert.equal(anchors.listChanges(SCOPE, { targetId: anchorId }).items.length, 0, '冲突不产生审计记录');
    } finally {
      resetClock();
    }
  });

  it('重复提交幂等：同一 requestId 同负载返回原结果，仅一笔审计', async () => {
    at(T0);
    try {
      const preview = await anchors.previewChange(SCOPE, {
        operation: 'policy',
        targetIds: [anchorId],
        payload: { policy: { kind: 'days', days: 30 }, applyTo: 'future_and_existing' },
      });
      const first = await anchors.applyChange(SCOPE, { previewId: preview.previewId, requestId: 'req-a04' });
      const again = await anchors.applyChange(SCOPE, { previewId: preview.previewId, requestId: 'req-a04' });
      assert.equal(again.duplicate, true);
      assert.equal(again.changeId, first.changeId);
      assert.equal(anchors.listChanges(SCOPE, { targetId: anchorId }).items.length, 1, '重试仅一笔审计');
      const store = anchors.readAnchorStore(SCOPE);
      assert.equal(store.anchors.find((a) => a.id === anchorId)!.revision, 2, '重试不再推进 revision');
      // 同一 requestId 换负载 → 拒绝
      const preview2 = await anchors.previewChange(SCOPE, {
        operation: 'policy',
        targetIds: [anchorId],
        payload: { policy: { kind: 'days', days: 90 }, applyTo: 'future_and_existing' },
      });
      await expectCode(anchors.applyChange(SCOPE, { previewId: preview2.previewId, requestId: 'req-a04' }), 'REVISION_CONFLICT');
    } finally {
      resetClock();
    }
  });

  it('后改名再撤销原操作：撤销只恢复策略字段，不覆盖后续改名', async () => {
    at(T0 + 1000);
    try {
      const before = anchors.listChanges(SCOPE, { targetId: anchorId }).items[0]!;
      const renamed = await anchors.editAnchor(SCOPE, anchorId, { name: '冲突锚点（已改名）', expectedRevision: 2 });
      assert.equal(renamed.name, '冲突锚点（已改名）');
      assert.ok(renamed.aliases.includes('冲突锚点'));
      assert.equal(renamed.revision, 3);
      const undone = await anchors.undoChange(SCOPE, String(before.changeId), { requestId: 'req-a04-undo' });
      assert.equal(undone.reversed, true);
      const store = anchors.readAnchorStore(SCOPE);
      const a = store.anchors.find((x) => x.id === anchorId)!;
      assert.deepEqual(a.policy, { kind: 'permanent' }, '策略字段恢复');
      assert.equal(a.name, '冲突锚点（已改名）', '撤销不得覆盖后续改名');
      assert.ok(a.aliases.includes('冲突锚点'));
      assert.equal(a.revision, 4);
      const m = (await readMemory(SCOPE, memId))!;
      assert.equal(m.expiresAt, null);
      // 已撤销的变更再次撤销 → UNDO_CONFLICT
      await expectCode(anchors.undoChange(SCOPE, String(before.changeId), { requestId: 'req-a04-undo-2' }), 'UNDO_CONFLICT');
    } finally {
      resetClock();
    }
  });

  it('预演过期 / 不存在的 previewId → PREVIEW_STALE；缺确认项 → ANCHOR_INVALID', async () => {
    at(T0);
    try {
      const preview = await anchors.previewChange(SCOPE, {
        operation: 'policy',
        targetIds: [anchorId],
        payload: { policy: { kind: 'days', days: 90 }, applyTo: 'future' },
      });
      await expectCode(anchors.applyChange(SCOPE, { previewId: 'p_nope', requestId: 'req-x' }), 'PREVIEW_STALE');
      at(T0 + anchors.ANCHOR_PREVIEW_TTL_MS + 1);
      await expectCode(anchors.applyChange(SCOPE, { previewId: preview.previewId, requestId: 'req-y' }), 'PREVIEW_STALE');
      at(T0);
      await putMemory(SCOPE, {
        id: 'm-a04-old', anchor: '冲突锚点', anchorId, title: '很旧的记忆',
        state: 'active', expiresAt: null, firstEffectiveAt: T0 - 100 * DAY,
      });
      const p2 = await anchors.previewChange(SCOPE, {
        operation: 'policy',
        targetIds: [anchorId],
        payload: { policy: { kind: 'days', days: 30 }, applyTo: 'future_and_existing' },
      });
      assert.equal(p2.expireNow, 1);
      // 有立即过期项时必须确认数量
      await expectCode(anchors.applyChange(SCOPE, { previewId: p2.previewId, requestId: 'req-z' }), 'ANCHOR_INVALID');
    } finally {
      resetClock();
    }
  });
});

/* ════════════════ A05 待确认确认 / 事件关闭 / 重开 ════════════════ */
describe('A05 第 8 天确认事件待确认；先关闭再确认被拒；重开不自动恢复', () => {
  let reviewId = '';
  let reviewId2 = '';

  before(async () => {
    at(T0);
    try {
      reviewId = 'm-a05-1';
      reviewId2 = 'm-a05-2';
      await putMemory(SCOPE, {
        id: reviewId, anchor: '待确认结论', event: 'evt_23', anchorId: 'event:evt_23',
        title: '待确认一', state: 'review', expiresAt: null, created: T0, firstEffectiveAt: undefined,
      });
      await putMemory(SCOPE, {
        id: reviewId2, anchor: '待确认结论', event: 'evt_23', anchorId: 'event:evt_23',
        title: '待确认二', state: 'review', expiresAt: null, created: T0,
      });
    } finally {
      resetClock();
    }
  });

  it('第 8 天确认：事件未关闭可确认，从确认时起算（事件锚点跟随事件 → 无固定到期）', async () => {
    at(T0 + 8 * DAY);
    try {
      const res = await anchors.reviewMemory(SCOPE, { targetType: 'memory', targetId: reviewId, decision: 'confirm', expectedVersion: 1 });
      assert.equal(res.state, 'active');
      assert.equal(res.expiresAt, null);
      const m = (await readMemory(SCOPE, reviewId))!;
      assert.equal(m.state, 'active');
      assert.equal(m.firstEffectiveAt, T0 + 8 * DAY, '确认时起算');
      assert.equal(m.policySnapshot?.kind, 'follow_event');
      assert.equal(m.version, 2);
    } finally {
      resetClock();
    }
  });

  it('先关闭再确认 → 拒绝（EVENT_CLOSED）；重开不自动恢复', async () => {
    at(T0 + 9 * DAY);
    try {
      patchEvent(SCOPE, 'evt_23', { closedAt: T0 + 9 * DAY });
      await expectCode(anchors.reviewMemory(SCOPE, { targetType: 'memory', targetId: reviewId2, decision: 'confirm', expectedVersion: 1 }), 'EVENT_CLOSED');
      assert.equal((await readMemory(SCOPE, reviewId2))!.state, 'review', '拒绝后保持待确认');
      // 重开：不自动恢复
      patchEvent(SCOPE, 'evt_23', { closedAt: null });
      const afterReopen = (await readMemory(SCOPE, reviewId2))!;
      assert.equal(afterReopen.state, 'review', '重开不自动恢复为生效');
      // 重开后可人工复核确认
      const res = await anchors.reviewMemory(SCOPE, { targetType: 'memory', targetId: reviewId2, decision: 'confirm', expectedVersion: 1 });
      assert.equal(res.state, 'active');
    } finally {
      resetClock();
    }
  });

  it('真实关闭路径（transitionEvent）触发归档；事件锚点转为已归档只读', async () => {
    const { createEventWithBinding, transitionEvent } = await import('../src/lib/events/event-service.js');
    const { event } = await createEventWithBinding(SCOPE, { title: '关闭归档测试', typeId: 'et_1' });
    const memId = 'm-a05-6';
    await putMemory(SCOPE, {
      id: memId, anchor: '事件结论', event: event.id, anchorId: `event:${event.id}`,
      title: '有效结论', state: 'active', expiresAt: null, firstEffectiveAt: T0,
    });
    await transitionEvent(SCOPE, { event: event.id, stage: 'st_4', by: 'user' });
    const m = (await readMemory(SCOPE, memId))!;
    assert.equal(m.state, 'archived');
    assert.equal(m.archivedFrom, 'active');
    const view = anchors.listAnchors(SCOPE, { kind: 'event' }).items.find((v) => v.eventId === event.id)!;
    assert.equal(view.status, 'disabled');
    assert.equal(view.eventState, 'archived');
    assert.deepEqual(view.allowedActions, ['view']);
  });

  it('事件关闭归档：active / review → archived，重开不自动恢复；驳回 → disabled', async () => {
    at(T0 + 10 * DAY);
    try {
      const activeId = 'm-a05-3';
      const reviewId3 = 'm-a05-4';
      await putMemory(SCOPE, {
        id: activeId, anchor: '事件结论', event: 'evt_28', anchorId: 'event:evt_28',
        title: '事件有效', state: 'active', expiresAt: null, firstEffectiveAt: T0,
      });
      await putMemory(SCOPE, {
        id: reviewId3, anchor: '事件结论', event: 'evt_28', anchorId: 'event:evt_28',
        title: '事件待确认', state: 'review', expiresAt: null, created: T0,
      });
      patchEvent(SCOPE, 'evt_28', { closedAt: T0 + 10 * DAY });
      const archived = await anchors.archiveEventMemories(SCOPE, 'evt_28', T0 + 10 * DAY);
      assert.equal(archived, 2);
      const a1 = (await readMemory(SCOPE, activeId))!;
      assert.equal(a1.state, 'archived');
      assert.equal(a1.archivedFrom, 'active');
      assert.equal(a1.version, 2);
      const r1 = (await readMemory(SCOPE, reviewId3))!;
      assert.equal(r1.state, 'archived');
      assert.equal(r1.archivedFrom, 'review');
      assert.equal(sessionApi.usable(a1, 'evt_28'), false, '归档项不参与召回');
      // 重复归档幂等
      assert.equal(await anchors.archiveEventMemories(SCOPE, 'evt_28', T0 + 10 * DAY), 0);
      // 重开后 archived 不自动恢复；但可人工确认（review 来源）
      patchEvent(SCOPE, 'evt_28', { closedAt: null });
      assert.equal((await readMemory(SCOPE, activeId))!.state, 'archived');
      const confirmed = await anchors.reviewMemory(SCOPE, { targetType: 'memory', targetId: reviewId3, decision: 'confirm', expectedVersion: 2 });
      assert.equal(confirmed.state, 'active');
      // 驳回
      const rejId = 'm-a05-5';
      await putMemory(SCOPE, {
        id: rejId, anchor: '待确认结论', event: 'evt_28', anchorId: 'event:evt_28',
        title: '待驳回', state: 'review', expiresAt: null, created: T0,
      });
      const rejected = await anchors.reviewMemory(SCOPE, { targetType: 'memory', targetId: rejId, decision: 'reject', expectedVersion: 1 });
      assert.equal(rejected.state, 'disabled');
      // 非待确认项不可确认
      const activeVersion = (await readMemory(SCOPE, activeId))!.version;
      await expectCode(anchors.reviewMemory(SCOPE, { targetType: 'memory', targetId: activeId, decision: 'confirm', expectedVersion: activeVersion }), 'MEMORY_IMMUTABLE');
      await expectCode(anchors.reviewMemory(SCOPE, { targetType: 'memory', targetId: 'm-nope', decision: 'confirm', expectedVersion: 1 }), 'MEMORY_NOT_FOUND');
      await expectCode(anchors.reviewMemory(SCOPE, { targetType: 'memory', targetId: rejId, decision: 'confirm' }), 'ANCHOR_INVALID');
    } finally {
      resetClock();
    }
  });
});

/* ════════════════ HTTP 路由 ════════════════ */
describe('HTTP /api/governance/anchors*：注册 / 列表 / 默认 / 预演提交 / 撤销 / 复核', () => {
  let id = '';

  it('注册 → 列表 → 重复注册 409 → 编辑 → 默认策略', async () => {
    const reg = await call('POST', '/api/governance/anchors', { scope: SCOPE, name: 'HTTP 锚点', policy: { kind: 'inherit' } });
    assert.equal(reg.status, 200, JSON.stringify(reg.body));
    assert.equal(reg.body.ok, true);
    assert.equal(reg.body.anchor.name, 'HTTP 锚点');
    id = reg.body.anchor.id;

    const list = await call('GET', `/api/governance/anchors?scope=${SCOPE}&q=HTTP`);
    assert.equal(list.status, 200);
    assert.equal(list.body.items.length, 1);
    assert.equal(list.body.items[0].id, id);

    const dup = await call('POST', '/api/governance/anchors', { scope: SCOPE, name: ' http  锚点 ' });
    assert.equal(dup.status, 409);
    assert.equal(dup.body.ok, false);
    assert.equal(dup.body.code, 'NAME_TAKEN');

    const edit = await call('PATCH', `/api/governance/anchors/${id}`, { scope: SCOPE, expectedRevision: 1, description: 'HTTP 描述' });
    assert.equal(edit.status, 200, JSON.stringify(edit.body));
    assert.equal(edit.body.anchor.revision, 2);
    assert.equal(edit.body.anchor.description, 'HTTP 描述');

    const stale = await call('PATCH', `/api/governance/anchors/${id}`, { scope: SCOPE, expectedRevision: 1, description: '过期' });
    assert.equal(stale.status, 409);
    assert.equal(stale.body.code, 'REVISION_CONFLICT');

    const defaults = await call('GET', `/api/governance/anchors/defaults?scope=${SCOPE}`);
    assert.equal(defaults.status, 200);
    assert.equal(defaults.body.defaults.normal.days, 30, 'A02 中已改为 30 天');
    const badDefault = await call('PUT', '/api/governance/anchors/defaults', { scope: SCOPE, expectedRevision: defaults.body.defaults.revision, normal: { kind: 'inherit' } });
    assert.equal(badDefault.status, 400);
    assert.equal(badDefault.body.code, 'INVALID_POLICY');
  });

  it('预演 → 提交 → 变更记录 → 撤销；review 路由', async () => {
    await putMemory(SCOPE, {
      id: 'm-http-1', anchor: 'HTTP 锚点', anchorId: id, title: 'HTTP 记忆',
      state: 'active', expiresAt: null, firstEffectiveAt: T0 - 40 * DAY,
    });
    const preview = await call('POST', '/api/governance/anchors/changes/preview', {
      scope: SCOPE, operation: 'policy', targetIds: [id],
      expectedVersions: { [id]: 2 },
      payload: { policy: { kind: 'days', days: 30 }, applyTo: 'future_and_existing' },
    });
    assert.equal(preview.status, 200, JSON.stringify(preview.body));
    assert.equal(preview.body.total, 1);
    assert.equal(preview.body.expireNow, 1);
    const applied = await call('POST', '/api/governance/anchors/changes/apply', {
      scope: SCOPE, previewId: preview.body.previewId, requestId: 'http-req-1', confirmExpireNow: 1,
    });
    assert.equal(applied.status, 200, JSON.stringify(applied.body));
    assert.equal(applied.body.counts.expireNow, 1);
    const changes = await call('GET', `/api/governance/anchors/changes?scope=${SCOPE}&targetId=${id}`);
    assert.equal(changes.status, 200);
    assert.equal(changes.body.items.length, 1);
    const undo = await call('POST', `/api/governance/anchors/changes/${applied.body.changeId}/undo`, { scope: SCOPE, requestId: 'http-req-2' });
    assert.equal(undo.status, 200, JSON.stringify(undo.body));
    assert.equal(undo.body.reversed, true);

    await putMemory(SCOPE, {
      id: 'm-http-2', anchor: 'HTTP 结论', event: 'evt_23', anchorId: 'event:evt_23',
      title: 'HTTP 待确认', state: 'review', expiresAt: null, created: T0,
    });
    const review = await call('POST', '/api/governance/anchors/review', {
      scope: SCOPE, targetType: 'memory', targetId: 'm-http-2', decision: 'confirm', expectedVersion: 1,
    });
    assert.equal(review.status, 200, JSON.stringify(review.body));
    assert.equal(review.body.state, 'active');

    const missing = await call('POST', '/api/governance/anchors/review', { scope: SCOPE, targetType: 'memory', targetId: 'm-nope', decision: 'confirm', expectedVersion: 1 });
    assert.equal(missing.status, 404);
    assert.equal(missing.body.code, 'MEMORY_NOT_FOUND');

    const noVersion = await call('POST', '/api/governance/anchors/review', { scope: SCOPE, targetType: 'memory', targetId: 'm-nope', decision: 'confirm' });
    assert.equal(noVersion.status, 400);

    const noRoute = await call('DELETE', `/api/governance/anchors/${id}`, { scope: SCOPE });
    assert.equal(noRoute.status, 405);
    assert.equal(noRoute.body.code, 'ANCHOR_METHOD_NOT_ALLOWED');
  });
});

/* ════════════════ 合并 / 归类（T06 · A18 后端） ════════════════ */
describe('合并两个普通锚点 / 归类待归类记忆：别名、历史、撤销与拒绝场景', () => {
  let targetId = '';
  let sourceId = '';
  let memAutoId = '';
  let memManualId = '';
  const originalKeyOf = (id: string, version: number) => sessionStore.hash(id, version);

  before(async () => {
    at(T0);
    try {
      const t = await anchors.registerAnchor(SCOPE, { name: '合并目标', aliases: ['目标别名'], aiMode: 'direct' });
      targetId = t.id;
      const s = await anchors.registerAnchor(SCOPE, { name: '合并来源', aliases: ['来源别名'], aiMode: 'direct' });
      sourceId = s.id;
      memAutoId = 'm-merge-auto';
      memManualId = 'm-merge-manual';
      await putMemory(SCOPE, {
        id: memAutoId, anchor: '合并来源', anchorId: sourceId, title: '来源自动记忆',
        state: 'active', expiresAt: T0 + 10 * DAY, firstEffectiveAt: T0, version: 2,
      });
      const { writeMemories } = await import('../src/lib/memory/store.js');
      writeMemories(SCOPE, [{
        id: memManualId, title: '来源手动记忆', anchor: '合并来源', content: '正文',
        keywords: [], associations: [], createdAt: T0, updatedAt: T0, scope: SCOPE,
        source: 'test', relationKey: 'merge-manual', history: [],
      }]);
    } finally {
      resetClock();
    }
  });

  it('合并预演：目标别名合并、来源重定向、记忆换分类且不升版本（不改变投递键）', async () => {
    at(T0);
    try {
      const preview = await anchors.previewChange(SCOPE, {
        operation: 'merge', targetIds: [targetId, sourceId], payload: { targetAnchorId: targetId },
      });
      assert.equal(preview.total, 2);
      assert.deepEqual(preview.skipped, {});
      assert.equal(preview.items.filter((i) => i.effect === 'moved').length, 2);
      const applied = await anchors.applyChange(SCOPE, { previewId: preview.previewId, requestId: 'req-merge-1' });
      assert.equal(applied.revisions[targetId], 2);
      assert.equal(applied.revisions[sourceId], 2);
      const store = anchors.readAnchorStore(SCOPE);
      const target = store.anchors.find((a) => a.id === targetId)!;
      assert.deepEqual(target.aliases, ['目标别名', '合并来源', '来源别名']);
      const source = store.anchors.find((a) => a.id === sourceId)!;
      assert.equal(source.status, 'merged');
      assert.equal(source.mergedInto, targetId);
      const m = (await readMemory(SCOPE, memAutoId))!;
      assert.equal(m.anchorId, targetId);
      assert.equal(m.anchor, '合并目标');
      assert.equal(m.version, 2, '合并只换分类不升版本');
      assert.equal(sessionStore.hash(m.id, m.version), originalKeyOf(memAutoId, 2), '投递键不变（原事实不重复推送）');
      const { readMemories } = await import('../src/lib/memory/store.js');
      const manual = readMemories(SCOPE).find((r) => r.id === memManualId)!;
      assert.equal(manual.anchor, '合并目标');
      // 旧 ID 重定向到目标；默认列表不显示已合并锚点
      assert.equal(anchors.resolveAnchorId(store, { anchorId: sourceId, anchor: '合并来源' }), targetId);
      assert.equal(anchors.listAnchors(SCOPE, { kind: 'normal' }).items.some((v) => v.id === sourceId), false);
      assert.equal(anchors.listAnchors(SCOPE, { kind: 'normal', status: 'merged' }).items.some((v) => v.id === sourceId), true);
      // 已合并锚点不可编辑 / 再次参与变更
      await expectCode(anchors.editAnchor(SCOPE, sourceId, { name: '改名' }), 'ANCHOR_INVALID');
      await expectCode(anchors.previewChange(SCOPE, {
        operation: 'merge', targetIds: [targetId, sourceId], payload: { targetAnchorId: targetId },
      }), 'ANCHOR_INVALID');
      // 历史可查
      const changes = anchors.listChanges(SCOPE, { targetId });
      assert.equal(changes.items[0]!.operation, 'merge');
    } finally {
      resetClock();
    }
  });

  it('撤销合并：别名 / 来源状态 / 记忆归属恢复，版本与投递键不变', async () => {
    at(T0);
    try {
      const change = anchors.listChanges(SCOPE, { targetId }).items.find((c) => c.operation === 'merge')!;
      const undone = await anchors.undoChange(SCOPE, String(change.changeId), { requestId: 'req-merge-undo' });
      assert.equal(undone.reversed, true);
      const store = anchors.readAnchorStore(SCOPE);
      const target = store.anchors.find((a) => a.id === targetId)!;
      assert.deepEqual(target.aliases, ['目标别名']);
      const source = store.anchors.find((a) => a.id === sourceId)!;
      assert.equal(source.status, 'active');
      assert.equal(source.mergedInto, undefined);
      const m = (await readMemory(SCOPE, memAutoId))!;
      assert.equal(m.anchorId, sourceId);
      assert.equal(m.anchor, '合并来源');
      assert.equal(m.version, 2);
      const { readMemories } = await import('../src/lib/memory/store.js');
      assert.equal(readMemories(SCOPE).find((r) => r.id === memManualId)!.anchor, '合并来源');
    } finally {
      resetClock();
    }
  });

  it('合并拒绝：事件锚点 / 停用目标 / 别名冲突', async () => {
    at(T0);
    try {
      await expectCode(anchors.previewChange(SCOPE, {
        operation: 'merge', targetIds: [targetId, 'event:evt_23'], payload: { targetAnchorId: targetId },
      }), 'ANCHOR_INVALID');
      // 别名冲突：模拟存量数据中第三方锚点占用了来源别名（注册校验后不会产生，仅旧数据 / 外部写入）
      const storeFile = path.join(getKbDir(SCOPE), '.memory', 'anchors.json');
      const raw = JSON.parse(fs.readFileSync(storeFile, 'utf8')) as { anchors: Array<Record<string, unknown>> };
      raw.anchors.push({
        id: 'a_c0f1c0f1c0f1', kind: 'normal', name: '占用者', aliases: ['来源别名'], description: '',
        status: 'active', policy: { kind: 'inherit' }, aiMode: 'approve', permanentGrant: null,
        revision: 1, createdAt: T0, updatedAt: T0,
      });
      fs.writeFileSync(storeFile, JSON.stringify(raw));
      const other = { id: 'a_c0f1c0f1c0f1' };
      const preview = await anchors.previewChange(SCOPE, {
        operation: 'merge', targetIds: [targetId, sourceId], payload: { targetAnchorId: targetId },
      });
      assert.equal(preview.conflicts?.some((c) => c.anchorId === other.id), true);
      assert.equal(preview.skipped.aliasConflict, 1);
      await expectCode(anchors.applyChange(SCOPE, { previewId: preview.previewId, requestId: 'req-merge-conflict' }), 'NAME_TAKEN');
      assert.equal(anchors.readAnchorStore(SCOPE).anchors.find((a) => a.id === sourceId)!.status, 'active', '冲突零写入');
      // 停用目标
      const curRev = anchors.readAnchorStore(SCOPE).anchors.find((a) => a.id === targetId)!.revision;
      await anchors.editAnchor(SCOPE, targetId, { status: 'disabled', expectedRevision: curRev });
      await expectCode(anchors.previewChange(SCOPE, {
        operation: 'merge', targetIds: [targetId, sourceId], payload: { targetAnchorId: targetId },
      }), 'ANCHOR_INVALID');
      await anchors.editAnchor(SCOPE, targetId, { status: 'active', expectedRevision: curRev + 1 });
    } finally {
      resetClock();
    }
  });

  it('归类待归类记忆：沿用原到期日，版本 +1；撤销恢复', async () => {
    at(T0);
    try {
      const unId = 'm-classify-1';
      await putMemory(SCOPE, {
        id: unId, anchor: '未注册短语', title: '待归类', state: 'unclassified',
        expiresAt: T0 + 7 * DAY, firstEffectiveAt: T0, version: 1,
      });
      const preview = await anchors.previewChange(SCOPE, {
        operation: 'classify', targetIds: [unId], payload: { anchorId: targetId },
      });
      assert.equal(preview.total, 1);
      assert.equal(preview.items[0]!.effect, 'classified');
      const applied = await anchors.applyChange(SCOPE, { previewId: preview.previewId, requestId: 'req-classify-1' });
      const m = (await readMemory(SCOPE, unId))!;
      assert.equal(m.anchorId, targetId);
      assert.equal(m.anchor, '合并目标');
      assert.equal(m.expiresAt, T0 + 7 * DAY, '沿用原到期日（不因目标策略延长）');
      assert.equal(m.version, 2);
      assert.equal(applied.counts.expireNow, 0);
      // 非待归类不可归类
      await expectCode(anchors.previewChange(SCOPE, {
        operation: 'classify', targetIds: [memAutoId], payload: { anchorId: targetId },
      }), 'MEMORY_IMMUTABLE');
      // 撤销归类
      const undone = await anchors.undoChange(SCOPE, applied.changeId, { requestId: 'req-classify-undo' });
      assert.equal(undone.reversed, true);
      const back = (await readMemory(SCOPE, unId))!;
      assert.equal(back.anchorId, undefined);
      assert.equal(back.state, 'unclassified');
    } finally {
      resetClock();
    }
  });
});


/* ════════════════ 验收修复：事件锚点期限策略覆盖与固定期限上限 ════════════════ */
describe('事件锚点策略与 Demo 对齐：可改有效期与 AI 模式、身份禁改、关闭仍归档', () => {
  const EV_ID = 'evt_policy_override';
  const EV_ANCHOR = `event:${EV_ID}`;

  it('事件锚点禁止改名 / 别名 / 描述 / 手工启停；允许改有效期策略与 AI 模式', async () => {
    writeEvent(SCOPE, EV_ID, 923, '策略覆盖事件');
    await expectCode(anchors.editAnchor(SCOPE, EV_ANCHOR, { name: '改事件锚点' }), 'ANCHOR_INVALID');
    await expectCode(anchors.editAnchor(SCOPE, EV_ANCHOR, { aliases: ['别名'] }), 'ANCHOR_INVALID');
    await expectCode(anchors.editAnchor(SCOPE, EV_ANCHOR, { description: 'x' }), 'ANCHOR_INVALID');
    await expectCode(anchors.editAnchor(SCOPE, EV_ANCHOR, { status: 'disabled' }), 'ANCHOR_INVALID');
    await expectCode(anchors.editAnchor(SCOPE, EV_ANCHOR, { policy: { kind: 'days', days: 15 } }), 'INVALID_POLICY');

    const edited = await anchors.editAnchor(SCOPE, EV_ANCHOR, { policy: { kind: 'days', days: 7 }, aiMode: 'approve', expectedRevision: 1 });
    assert.equal(edited.kind, 'event');
    assert.equal(edited.name, '策略覆盖事件');
    assert.equal(edited.policy.kind, 'days');
    assert.equal(edited.policy.resolvedDays, 7);
    assert.equal(edited.aiMode, 'approve');

    const store = anchors.readAnchorStore(SCOPE);
    assert.equal(anchors.resolvePolicyForMemory(store, { event: EV_ID }).policy.kind, 'days');
    assert.equal(anchors.resolvePolicyForMemory(store, { event: EV_ID }).policy.days, 7);
  });

  it('事件锚点经预演 → 提交 → 撤销改期；固定期限作为最长存活期且事件关闭仍归档', async () => {
    at(T0);
    try {
      const evId = 'evt_policy_preview';
      writeEvent(SCOPE, evId, 924, '预演改期事件');
      const evAnchorId = `event:${evId}`;
      await putMemory(SCOPE, {
        id: 'm-ev-policy-1', anchor: '预演改期事件', event: evId, anchorId: evAnchorId,
        title: '事件内结论', state: 'active', expiresAt: null, firstEffectiveAt: T0,
      });
      // 事件默认策略仍可继承默认或 days；未改前跟随事件（expiresAt null）
      const preview = await anchors.previewChange(SCOPE, {
        operation: 'policy',
        targetIds: [evAnchorId],
        expectedVersions: { [evAnchorId]: 1 },
        payload: { policy: { kind: 'days', days: 30 }, applyTo: 'future_and_existing' },
      });
      assert.equal(preview.total, 1);
      assert.equal(preview.expireNow, 0);

      const applied = await anchors.applyChange(SCOPE, { previewId: preview.previewId, requestId: 'req-ev-policy-apply-1' });
      const rec = anchors.readAnchorStore(SCOPE).anchors.find((a) => a.id === evAnchorId && a.kind === 'event');
      assert.ok(rec, '事件锚点覆盖记录已落库');
      assert.deepEqual(rec!.policy, { kind: 'days', days: 30 });
      assert.equal((await readMemory(SCOPE, 'm-ev-policy-1'))!.expiresAt, T0 + 30 * DAY);

      const undone = await anchors.undoChange(SCOPE, applied.changeId, { requestId: 'req-ev-policy-undo-1' });
      assert.equal(undone.reversed, true);
      assert.deepEqual(anchors.readAnchorStore(SCOPE).anchors.find((a) => a.id === evAnchorId)!.policy, { kind: 'inherit' });
      assert.equal((await readMemory(SCOPE, 'm-ev-policy-1'))!.expiresAt, null);

      // 固定期限存在时，事件关闭仍优先归档
      patchEvent(SCOPE, evId, { closedAt: T0 + DAY });
      await anchors.archiveEventMemories(SCOPE, evId, T0 + DAY);
      const archived = (await readMemory(SCOPE, 'm-ev-policy-1'))!;
      assert.equal(archived.state, 'archived');
      assert.equal(archived.archivedFrom, 'active');
      const view = anchors.listAnchors(SCOPE, { kind: 'event' }).items.find((v) => v.eventId === evId)!;
      assert.deepEqual(view.allowedActions, ['view']);

      // 关闭事件确认冲突提案也拒绝
      await expectCode(anchors.editAnchor(SCOPE, evAnchorId, { name: '再改名' }), 'ANCHOR_INVALID');
    } finally {
      resetClock();
    }
  });

  it('非事件目标预演禁止改 follow_event 策略；事件锚点覆盖不影响普通锚点同名判重', async () => {
    const normal = await anchors.registerAnchor(SCOPE, { name: '与事件同名可区分', policy: { kind: 'days', days: 7 } });
    const before = anchors.listAnchors(SCOPE, { kind: 'normal', q: '与事件同名可区分' });
    assert.ok(before.items.some((v) => v.id === normal.id));
    await expectCode(anchors.previewChange(SCOPE, {
      operation: 'policy', targetIds: [normal.id], payload: { policy: { kind: 'follow_event' } },
    }), 'INVALID_POLICY');
  });
});
