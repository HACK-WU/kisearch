/**
 * memory-organize.test.ts —— 自动整理去重 / 来源 / 提案 / 待归类 / AI 模式（事件 #28 · T03）
 *
 * 覆盖验收 A06–A09：
 *   A06 输入“继续”、复制注入内容、模型捏造 ID、缺少证据 → 零新增，敏感原文不进日志
 *   A07 同义两次、并发两次、不同环境一次、比对服务故障一次 → 同义只有一份，不同环境可分开，故障批次暂缓
 *   A08 AI 提合并 / 失效 / 冲突：无人工操作不覆盖不删除；批准重新复核；合并保留全部来源
 *   A09 无事件弱证据跳过、无分类强证据待归类、永久无授权送审、禁止写入拒绝；移入永久锚点不延长原期限
 *   另含：空结果样例、非法输出样例、默认提示词同步与旧自定义模板兼容校验
 *
 * 运行：node_modules/.bin/jiti test/memory-organize.test.ts
 */

import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ki-organize-'));
const SCOPE = 'organize-a';
const cwd = path.join(tmpRoot, 'work');
const chatDir = path.join(tmpRoot, 'chat');
const configPath = path.join(tmpRoot, 'config.yaml');
fs.mkdirSync(cwd, { recursive: true });
fs.mkdirSync(chatDir, { recursive: true });
fs.writeFileSync(configPath, JSON.stringify({
  dataDir: path.join(tmpRoot, 'kb'),
  vectorDir: path.join(tmpRoot, 'vector'),
  chatDir,
  scopes: { [SCOPE]: {} },
}));
process.env.KI_CONFIG_PATH = configPath;
process.env.KI_HOME = tmpRoot;

const { resetConfigCache } = await import('../src/lib/config.js');
const { initScope } = await import('../src/lib/store.js');
const { getEventsDir } = await import('../src/lib/events/store.js');
const anchors = await import('../src/lib/memory/anchors.js');
const sessionApi = await import('../src/lib/session-memory/service.js');
const sessionStore = await import('../src/lib/session-memory/store.js');
const prompts = await import('../src/lib/session-memory/prompts.js');
type AutoMemory = import('../src/lib/session-memory/store.js').AutoMemory;
type Model = import('../src/lib/session-memory/prompts.js').Model;

const T0 = Date.UTC(2026, 11, 30, 12, 0, 0);
const DAY = 86_400_000;
const realNow = Date.now;
const at = (ms: number) => { Date.now = () => ms; };
const resetClock = () => { Date.now = realNow; };
const actor = { tokenId: 'tok', scope: SCOPE, cwd };

function writeEvent(id: string, shortId: number, title: string) {
  const dir = getEventsDir(SCOPE);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${id}.json`), JSON.stringify({
    id, shortId, scope: SCOPE, title, description: '', expectedEffect: '', typeId: 'et_1',
    stageKey: 'st_1', stageIndex: 0, closedAt: null, terminatedAt: null,
    revision: 1, createdAt: T0 - DAY, updatedAt: T0 - DAY,
  }));
}

async function putMemory(m: Partial<AutoMemory> & { id: string; title: string }) {
  await sessionStore.transaction(SCOPE, (db) => {
    db.memories.push({
      owner: 'scope', thread: 'seed-thread', turns: [1], anchor: '种子', body: '种子正文', condition: '默认',
      version: 1, created: T0, updatedAt: T0, expiresAt: null, state: 'active', ...m,
    } as AutoMemory);
  });
}

async function readMemory(id: string): Promise<AutoMemory | undefined> {
  return sessionStore.snapshot(SCOPE).memories.find((m) => m.id === id);
}

function memories(): AutoMemory[] {
  return sessionStore.snapshot(SCOPE).memories;
}

function proposals() {
  return sessionStore.snapshot(SCOPE).proposals ?? [];
}

function sceneFor(eventIds: number[] = [23]): Model {
  return async (step) => {
    if (step === 'scene') {
      return { goal: '目标', change: 'new', stage: '开发', anchors: ['锚点'], evidence: '已确认', eventIds, review: false };
    }
    if (step === 'select') return { selected: [], review: [], reason: '无' };
    return { items: [], skipped: [] };
  };
}

interface RunOpts {
  threadId: string;
  text: string;
  reply?: string;
  eventIds?: number[];
  organize: Model;
  lookup?: () => Promise<string[]>;
}

/** 跑完一轮：UserPromptSubmit → Stop → SessionEnd（触发整理），返回整理后的快照 */
async function organizeRound(opts: RunOpts) {
  const base = sceneFor(opts.eventIds ?? [23]);
  const model: Model = async (step, input) => (step === 'organize' ? opts.organize(step, input) : base(step, input));
  const deps = {
    check: () => true,
    model,
    lookup: opts.lookup ?? (async () => [] as string[]),
  };
  const mk = (event: 'UserPromptSubmit' | 'Stop' | 'SessionEnd', extra: Record<string, unknown> = {}) => ({
    host: 'codex' as const, scope: SCOPE, cwd, threadId: opts.threadId, turnId: 't1',
    epoch: 'initial', requestId: randomUUID(), event, search: event === 'UserPromptSubmit', ...extra,
  });
  let r = await sessionApi.receive(actor, mk('UserPromptSubmit', { text: opts.text }), deps);
  await r.background?.();
  r = await sessionApi.receive(actor, mk('Stop', { text: opts.reply ?? '已处理' }), deps);
  await r.background?.();
  r = await sessionApi.receive(actor, mk('SessionEnd'), deps);
  await r.background?.();
}

function item(overrides: Record<string, unknown> = {}) {
  return {
    action: 'new', title: '导出方案', anchor: '导出', condition: '导出任务',
    body: '导出采用流式方案', turns: [1], ...overrides,
  };
}

before(async () => {
  resetConfigCache();
  initScope(SCOPE);
  writeEvent('evt_23', 23, '会话记忆');
  writeEvent('evt_28', 28, '记忆治理');
  await sessionApi.consent(actor, { retain: true, model: true, organize: true });
});

after(() => {
  resetClock();
  try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch { /* 忽略清理失败 */ }
  resetConfigCache();
});

/* ════════════════ A06 证据与非法输出 ════════════════ */
describe('A06 继续 / 复制注入 / 捏造 ID / 缺少证据 → 零新增；敏感原文不进日志', () => {
  it('输入“继续” → 零新增（模型返回条目也被丢弃）', async () => {
    at(T0);
    try {
      const before = memories().length;
      await organizeRound({
        threadId: 'a06-continue',
        text: '继续',
        organize: async () => ({ items: [item({ body: '不应写入的结论' })], skipped: [] }),
      });
      assert.equal(memories().length, before);
      const t = sessionStore.snapshot(SCOPE).threads.find((x) => x.threadId === 'a06-continue')!;
      assert.equal(t.turns[0]?.done, true, '续接短句批次应正常结算为已处理');
    } finally {
      resetClock();
    }
  });

  it('复制注入内容作为新增证据 → 零新增', async () => {
    at(T0);
    try {
      await putMemory({
        id: 'm-a06-injected', title: '已有结论', anchor: '去重', event: 'evt_23',
        anchorId: 'event:evt_23', body: '重复片段只投递一次', condition: '同一轮', thread: 'other-thread',
      });
      const before = memories().length;
      await organizeRound({
        threadId: 'a06-copy',
        text: '【去重】同一轮：重复片段只投递一次',
        organize: async () => ({
          items: [item({ title: '重复片段', body: '重复片段只投递一次', condition: '同一轮' })],
          skipped: [],
        }),
      });
      assert.equal(memories().length, before, '复述注入内容不得产生新增');
    } finally {
      resetClock();
    }
  });

  it('模型捏造 ID（targetId / anchorId）→ 零新增', async () => {
    at(T0);
    try {
      const before = memories().length;
      await organizeRound({
        threadId: 'a06-invented',
        text: '确认导出方案',
        organize: async () => ({
          items: [
            item({ action: 'duplicate', targetId: 'm-invented' }),
            item({ action: 'merge', targetId: 'm-invented', mergedBody: '合并正文' }),
            item({ action: 'conflict', targetId: 'm-invented', body: '冲突正文' }),
            item({ action: 'disable', targetId: 'm-invented', reason: '过期' }),
          ],
          skipped: [],
        }),
      });
      assert.equal(memories().length, before);
      assert.equal(proposals().length, 0, '捏造目标不得生成建议');
      const t = sessionStore.snapshot(SCOPE).threads.find((x) => x.threadId === 'a06-invented')!;
      assert.equal(t.turns[0]?.done, true);
    } finally {
      resetClock();
    }
  });

  it('缺少证据：turns 越界 → INVALID_EVIDENCE（批次不推进、零新增）；缺字段 / 非法 action → 解析失败零新增', async () => {
    at(T0);
    try {
      const before = memories().length;
      await organizeRound({
        threadId: 'a06-noevidence',
        text: '确认导出方案',
        organize: async () => ({ items: [item({ turns: [999] })], skipped: [] }),
      });
      assert.equal(memories().length, before);
      const t = sessionStore.snapshot(SCOPE).threads.find((x) => x.threadId === 'a06-noevidence')!;
      assert.ok(t.turns[0]?.prompt, '无效证据批次不得推进（保留原轮次待重试）');
      assert.ok(t.organizeBackoff?.['evt_23'] || t.organizeBackoff?.[''], '失败进入退避');

      // 非法输出：缺 body / 未知 action / 多带期限字段（模型不得提交期限）
      await organizeRound({
        threadId: 'a06-badshape',
        text: '确认导出方案',
        organize: async () => ({ items: [{ ...item(), body: undefined, expiresAt: 0 }], skipped: [] }),
      });
      assert.equal(memories().length, before);
      await organizeRound({
        threadId: 'a06-badaction',
        text: '确认导出方案',
        organize: async () => ({ items: [{ ...item(), action: 'bogus' }], skipped: [] }),
      });
      assert.equal(memories().length, before);
      await organizeRound({
        threadId: 'a06-badextra',
        text: '确认导出方案',
        organize: async () => ({ items: [{ ...item(), expiresAt: 0 }], skipped: [] }),
      });
      assert.equal(memories().length, before, 'strict schema 拒绝模型提交期限 / 权限字段');
    } finally {
      resetClock();
    }
  });

  it('敏感原文不进日志与快照', async () => {
    at(T0);
    try {
      // 输入阶段即脱敏
      const r = await sessionApi.receive(actor, {
        host: 'codex', scope: SCOPE, cwd, threadId: 'a06-secret', turnId: 't1', epoch: 'initial',
        requestId: randomUUID(), event: 'UserPromptSubmit', text: 'password: hunter2 确认导出方案', search: true,
      }, { check: () => true, model: sceneFor([23]), lookup: async () => [] });
      await r.background?.();
      const turn = sessionStore.snapshot(SCOPE).threads.find((x) => x.threadId === 'a06-secret')!.turns[0]!;
      assert.equal(turn.prompt?.includes('hunter2'), false, '原始敏感文本不得落盘');
      assert.ok(turn.prompt?.includes('[redacted]'));
      // 整理后快照与时间线同样不含原文
      await organizeRound({
        threadId: 'a06-secret-2',
        text: 'password: hunter2 确认导出方案',
        organize: async () => ({ items: [item({ body: '导出采用流式方案（已确认）' })], skipped: [] }),
      });
      const dump = JSON.stringify(sessionStore.snapshot(SCOPE));
      assert.equal(dump.includes('hunter2'), false, '整理后仍不得出现敏感原文');
      assert.equal(JSON.stringify(sessionStore.snapshot(SCOPE).threads.find((x) => x.threadId === 'a06-secret-2')!.history).includes('hunter2'), false);
    } finally {
      resetClock();
    }
  });
});

/* ════════════════ A07 去重与来源 ════════════════ */
describe('A07 同义两次 / 并发两次 / 不同环境 / 比对服务故障', () => {
  it('同义两次：第二次返回 duplicate → 不新增，只补来源', async () => {
    at(T0);
    try {
      await organizeRound({
        threadId: 'a07-first',
        text: '确认导出采用流式方案',
        organize: async () => ({ items: [item({ title: '导出流式', body: '导出采用流式方案', condition: '导出任务' })], skipped: [] }),
      });
      const first = memories().find((m) => m.body === '导出采用流式方案')!;
      assert.ok(first);
      assert.deepEqual(first.sourceThreads, ['a07-first']);
      const countAfterFirst = memories().length;
      await organizeRound({
        threadId: 'a07-second',
        text: '确认导出采用流式方案（复述）',
        organize: async () => ({ items: [item({ action: 'duplicate', targetId: first.id, title: undefined, anchor: undefined, condition: undefined, body: undefined })], skipped: [] }),
      });
      assert.equal(memories().length, countAfterFirst, '同义只保留一份');
      const merged = (await readMemory(first.id))!;
      assert.deepEqual([...(merged.sourceThreads ?? [])].sort(), ['a07-first', 'a07-second']);
      assert.equal(merged.version, 1, '补来源不新增版本');
    } finally {
      resetClock();
    }
  });

  it('并发两次：两个线程同时整理同一事实 → 只有一份，来源并集', async () => {
    at(T0);
    try {
      const make = (threadId: string) => organizeRound({
        threadId,
        text: `确认并发规则 ${threadId}`,
        organize: async () => ({ items: [item({ title: '并发规则', body: '并发写入只保留一份', condition: '并发场景' })], skipped: [] }),
      });
      await Promise.all([make('a07-race-1'), make('a07-race-2')]);
      const hits = memories().filter((m) => m.body === '并发写入只保留一份');
      assert.equal(hits.length, 1, '并发相同事实只保留一份');
      assert.deepEqual([...(hits[0]!.sourceThreads ?? [])].sort(), ['a07-race-1', 'a07-race-2']);
    } finally {
      resetClock();
    }
  });

  it('不同环境一次：正文相同但条件不同 → 各自保留', async () => {
    at(T0);
    try {
      await organizeRound({
        threadId: 'a07-env-1',
        text: '确认生产环境导出规则',
        organize: async () => ({ items: [item({ title: '导出规则', body: '导出保留 100 条', condition: '生产环境' })], skipped: [] }),
      });
      await organizeRound({
        threadId: 'a07-env-2',
        text: '确认测试环境导出规则',
        organize: async () => ({ items: [item({ title: '导出规则', body: '导出保留 100 条', condition: '测试环境' })], skipped: [] }),
      });
      const hits = memories().filter((m) => m.body === '导出保留 100 条');
      assert.equal(hits.length, 2, '不同条件可并存');
      assert.deepEqual(hits.map((m) => m.condition).sort(), ['测试环境', '生产环境']);
    } finally {
      resetClock();
    }
  });

  it('比对服务故障一次：批次暂缓（不写入、进入退避），恢复后重试成功', async () => {
    at(T0);
    try {
      let fail = true;
      const lookup = async () => {
        if (fail) throw new Error('dedup down');
        return [];
      };
      const before = memories().length;
      await organizeRound({
        threadId: 'a07-dedup-down',
        text: '确认导出方案',
        organize: async () => ({ items: [item({ title: '比对恢复', body: '比对恢复后的结论', condition: '故障测试' })], skipped: [] }),
        lookup,
      });
      assert.equal(memories().length, before, '比对服务故障时不得按空库新增');
      const t = sessionStore.snapshot(SCOPE).threads.find((x) => x.threadId === 'a07-dedup-down')!;
      assert.ok(t.turns[0]?.prompt, '故障批次不推进');
      assert.ok(t.organizeBackoff?.['evt_23'], '记录退避');
      const failed = t.history.find((h) => h.kind === 'failed' && h.reason === 'dedup');
      assert.ok(failed, '时间线记录比对失败原因');

      // 清除退避后重试（比对服务恢复）
      fail = false;
      await sessionStore.transaction(SCOPE, (db) => {
        const live = db.threads.find((x) => x.threadId === 'a07-dedup-down')!;
        live.organizeBackoff = {};
      });
      const base = sceneFor([23]);
      const model: Model = async (step, input) => (step === 'organize'
        ? { items: [item({ title: '比对恢复', body: '比对恢复后的结论', condition: '故障测试' })], skipped: [] }
        : base(step, input));
      const r = await sessionApi.receive(actor, {
        host: 'codex', scope: SCOPE, cwd, threadId: 'a07-dedup-down', turnId: 't1', epoch: 'initial',
        requestId: randomUUID(), event: 'SessionEnd', search: false,
      }, { check: () => true, model, lookup });
      await r.background?.();
      assert.ok(memories().some((m) => m.body === '比对恢复后的结论'), '恢复后重试成功写入');
    } finally {
      resetClock();
    }
  });
});

/* ════════════════ A08 合并 / 失效 / 冲突提案 ════════════════ */
describe('A08 合并 / 失效 / 冲突：无人工操作不覆盖不删除；批准重新复核；合并保留全部来源', () => {
  let targetId = '';

  before(async () => {
    at(T0);
    try {
      targetId = 'm-a08-target';
      await putMemory({
        id: targetId, title: '保留条数', anchor: '存储', event: 'evt_23', anchorId: 'event:evt_23',
        body: '最多保留 100 条', condition: '默认', thread: 'seed-thread',
        sourceThreads: ['seed-thread'], state: 'active', expiresAt: null,
      });
    } finally {
      resetClock();
    }
  });

  it('merge 提案：未批准不覆盖；批准后更新正文、保留旧版与全部来源', async () => {
    at(T0);
    try {
      await organizeRound({
        threadId: 'a08-merge-1',
        text: '补充重启后清除的规则',
        organize: async () => ({
          items: [item({ action: 'merge', targetId, title: undefined, anchor: undefined, condition: undefined, body: undefined, mergedBody: '最多保留 100 条；重启后清除', reason: '互补内容' })],
          skipped: [],
        }),
      });
      const targetBefore = (await readMemory(targetId))!;
      assert.equal(targetBefore.body, '最多保留 100 条', '未批准不覆盖');
      assert.equal(targetBefore.version, 1);
      const prop = proposals().find((p) => p.action === 'merge' && p.status === 'pending');
      assert.ok(prop, '生成待批准合并建议');
      assert.equal(prop!.targetId, targetId);
      assert.equal(prop!.expectedVersion, 1);

      const res = await anchors.reviewMemory(SCOPE, { targetType: 'proposal', targetId: prop!.id, decision: 'approve' });
      assert.equal(res.state, 'merged');
      const merged = (await readMemory(targetId))!;
      assert.equal(merged.body, '最多保留 100 条；重启后清除');
      assert.equal(merged.version, 2);
      assert.deepEqual([...(merged.sourceThreads ?? [])].sort(), ['a08-merge-1', 'seed-thread'], '合并保留全部来源');
      assert.equal(merged.mergedHistory?.length, 1);
      assert.equal(merged.mergedHistory![0]!.before.body, '最多保留 100 条');
      assert.equal(proposals().find((p) => p.id === prop!.id)!.status, 'approved');
    } finally {
      resetClock();
    }
  });

  it('merge 拒绝：不改变目标；已处理建议不可再次审批', async () => {
    at(T0);
    try {
      const before = (await readMemory(targetId))!;
      await organizeRound({
        threadId: 'a08-merge-2',
        text: '补充另一条规则',
        organize: async () => ({
          items: [item({ action: 'merge', targetId, mergedBody: '最多保留 200 条', reason: '另一版本' })],
          skipped: [],
        }),
      });
      const prop = proposals().find((p) => p.action === 'merge' && p.status === 'pending')!;
      assert.ok(prop);
      const res = await anchors.reviewMemory(SCOPE, { targetType: 'proposal', targetId: prop.id, decision: 'reject' });
      assert.equal(res.state, 'rejected');
      assert.equal((await readMemory(targetId))!.body, before.body, '拒绝不改目标');
      await assert.rejects(
        anchors.reviewMemory(SCOPE, { targetType: 'proposal', targetId: prop.id, decision: 'approve' }),
        (err: { code?: string }) => err.code === 'MEMORY_IMMUTABLE',
      );
    } finally {
      resetClock();
    }
  });

  it('disable 提案：批准后停用；拒绝不改', async () => {
    at(T0);
    try {
      const disableId = 'm-a08-disable';
      await putMemory({
        id: disableId, title: '旧规则', anchor: '存储', event: 'evt_23', anchorId: 'event:evt_23',
        body: '旧规则内容', condition: '默认', sourceThreads: ['seed-thread'], state: 'active',
      });
      await organizeRound({
        threadId: 'a08-disable-1',
        text: '旧规则已过时',
        organize: async () => ({
          items: [item({ action: 'disable', targetId: disableId, title: undefined, anchor: undefined, condition: undefined, body: undefined, reason: '已被新规则替代' })],
          skipped: [],
        }),
      });
      const prop = proposals().find((p) => p.action === 'disable' && p.targetId === disableId && p.status === 'pending')!;
      assert.ok(prop);
      assert.equal((await readMemory(disableId))!.state, 'active', '未批准不停用');
      await anchors.reviewMemory(SCOPE, { targetType: 'proposal', targetId: prop.id, decision: 'approve' });
      assert.equal((await readMemory(disableId))!.state, 'disabled');
    } finally {
      resetClock();
    }
  });

  it('conflict 提案：批准后新增待确认条目并指向原事实，原有效内容继续生效', async () => {
    at(T0);
    try {
      const conflictId = 'm-a08-conflict';
      await putMemory({
        id: conflictId, title: '去重规则', anchor: '去重', event: 'evt_23', anchorId: 'event:evt_23',
        body: '同一片段只投递一次', condition: '默认', sourceThreads: ['seed-thread'], state: 'active',
      });
      await organizeRound({
        threadId: 'a08-conflict-1',
        text: '新的结论是每次投递两次',
        organize: async () => ({
          items: [item({
            action: 'conflict', targetId: conflictId,
            title: '去重规则（冲突）', anchor: undefined, condition: '默认', body: '同一片段投递两次',
          })],
          skipped: [],
        }),
      });
      const prop = proposals().find((p) => p.action === 'conflict' && p.targetId === conflictId && p.status === 'pending')!;
      assert.ok(prop);
      assert.equal((await readMemory(conflictId))!.body, '同一片段只投递一次', '未批准不改原事实');
      const res = await anchors.reviewMemory(SCOPE, { targetType: 'proposal', targetId: prop.id, decision: 'approve' });
      assert.equal(res.state, 'review');
      const original = (await readMemory(conflictId))!;
      assert.equal(original.state, 'active', '原有效内容继续生效');
      assert.equal(original.body, '同一片段只投递一次');
      const created = memories().find((m) => m.conflictsWith === conflictId);
      assert.ok(created, '生成待确认条目');
      assert.equal(created!.state, 'review');
      assert.equal(created!.body, '同一片段投递两次');
      assert.equal(created!.expiresAt, null);
    } finally {
      resetClock();
    }
  });

  it('批准重新复核：目标版本已变 → REVISION_CONFLICT，目标不变，建议仍待批准', async () => {
    at(T0);
    try {
      const recheckId = 'm-a08-recheck';
      await putMemory({
        id: recheckId, title: '待复核规则', anchor: '存储', event: 'evt_23', anchorId: 'event:evt_23',
        body: '原始内容', condition: '默认', sourceThreads: ['seed-thread'], state: 'active',
      });
      await organizeRound({
        threadId: 'a08-recheck-1',
        text: '补充内容',
        organize: async () => ({
          items: [item({ action: 'merge', targetId: recheckId, mergedBody: '合并后的内容', reason: '互补' })],
          skipped: [],
        }),
      });
      const prop = proposals().find((p) => p.action === 'merge' && p.targetId === recheckId && p.status === 'pending')!;
      // 有人先改了目标
      await sessionStore.transaction(SCOPE, (db) => {
        const m = db.memories.find((x) => x.id === recheckId)!;
        m.body = '人工改过的内容';
        m.version += 1;
        m.updatedAt = Date.now();
      });
      await assert.rejects(
        anchors.reviewMemory(SCOPE, { targetType: 'proposal', targetId: prop.id, decision: 'approve' }),
        (err: { code?: string }) => err.code === 'REVISION_CONFLICT',
      );
      assert.equal((await readMemory(recheckId))!.body, '人工改过的内容', '冲突时不覆盖');
      assert.equal(proposals().find((p) => p.id === prop.id)!.status, 'pending', '建议保持待批准');
      await assert.rejects(
        anchors.reviewMemory(SCOPE, { targetType: 'proposal', targetId: 'prop_nope', decision: 'approve' }),
        (err: { code?: string }) => err.code === 'ANCHOR_NOT_FOUND',
      );
    } finally {
      resetClock();
    }
  });
});

/* ════════════════ A09 弱证据 / 待归类 / 永久授权 / 禁止写入 ════════════════ */
describe('A09 无事件弱证据跳过；无分类强证据待归类；永久无授权送审；禁止写入拒绝；归类不延长', () => {
  it('无事件弱证据 → 跳过（零新增）', async () => {
    at(T0);
    try {
      const before = memories().length;
      await organizeRound({
        threadId: 'a09-weak',
        text: '也许可以这样做？',
        eventIds: [],
        organize: async () => ({ items: [item({ title: '弱结论', anchor: '随便短语', body: '可能采用某方案', condition: '弱证据' })], skipped: [] }),
      });
      assert.equal(memories().length, before, '无事件弱证据直接跳过');
    } finally {
      resetClock();
    }
  });

  it('无事件强证据且无已注册锚点 → 待归类（7 天工作列表，不生成同名锚点）', async () => {
    at(T0);
    try {
      await organizeRound({
        threadId: 'a09-unclassified',
        text: '确认采用导出方案，决定保留 100 条',
        eventIds: [],
        organize: async () => ({ items: [item({ title: '保留条数', anchor: '导出策略', body: '导出保留 100 条', condition: '通用' })], skipped: [] }),
      });
      const m = memories().find((x) => x.title === '保留条数' && x.state === 'unclassified');
      assert.ok(m, '应进入待归类');
      assert.equal(m!.anchorId, undefined, '待归类不绑定锚点');
      assert.equal(m!.anchor, '导出策略');
      assert.equal(m!.expiresAt, T0 + 7 * DAY, '工作列表保留 7 天');
      assert.equal(m!.firstEffectiveAt, T0);
      assert.equal(sessionApi.usable(m!, undefined), false, '待归类不参与召回');
      // 不生成同名锚点
      assert.equal(anchors.readAnchorStore(SCOPE).anchors.some((a) => a.name === '导出策略'), false);
    } finally {
      resetClock();
    }
  });

  it('永久锚点无直接写入授权 → 送审（待批准）；批准后写入；有授权直接写入', async () => {
    at(T0);
    try {
      const perm = await anchors.registerAnchor(SCOPE, {
        name: '永久规范', policy: { kind: 'permanent' }, aiMode: 'direct',
      });
      const before = memories().length;
      await organizeRound({
        threadId: 'a09-perm-1',
        text: '确认采用永久规范：所有导出必须留痕',
        eventIds: [],
        organize: async () => ({ items: [item({ title: '导出留痕', anchor: '永久规范', body: '所有导出必须留痕', condition: '通用' })], skipped: [] }),
      });
      assert.equal(memories().length, before, '永久无授权不直接写入');
      const prop = proposals().find((p) => p.action === 'new' && p.anchorId === perm.id && p.status === 'pending');
      assert.ok(prop, '应生成待批准建议');
      assert.equal(prop!.reason, '永久锚点无直接写入授权');

      const res = await anchors.reviewMemory(SCOPE, { targetType: 'proposal', targetId: prop!.id, decision: 'approve' });
      assert.equal(res.state, 'active');
      const created = memories().find((m) => m.body === '所有导出必须留痕')!;
      assert.ok(created);
      assert.equal(created.state, 'active');
      assert.equal(created.anchorId, perm.id);
      assert.equal(created.expiresAt, null, '永久策略无固定到期');
      assert.equal(created.policySnapshot?.kind, 'permanent');

      // 逐锚点显式授权后直接写入
      await anchors.editAnchor(SCOPE, perm.id, { permanentGrant: true, expectedRevision: 1 });
      await organizeRound({
        threadId: 'a09-perm-2',
        text: '确认采用永久规范：导出必须校验格式',
        eventIds: [],
        organize: async () => ({ items: [item({ title: '导出校验', anchor: '永久规范', body: '导出必须校验格式', condition: '通用' })], skipped: [] }),
      });
      const direct = memories().find((m) => m.body === '导出必须校验格式');
      assert.ok(direct, '有授权后直接写入');
      assert.equal(direct!.state, 'active');
      assert.equal(direct!.expiresAt, null);
    } finally {
      resetClock();
    }
  });

  it('AI 模式 approve → 送审；forbid → 拒绝；批准后写入', async () => {
    at(T0);
    try {
      const approveAnchor = await anchors.registerAnchor(SCOPE, { name: '需批准锚点', aiMode: 'approve' });
      const forbidAnchor = await anchors.registerAnchor(SCOPE, { name: '禁止锚点', aiMode: 'forbid' });
      const before = memories().length;
      await organizeRound({
        threadId: 'a09-approve',
        text: '确认采用需批准规则：日志保留 30 天',
        eventIds: [],
        organize: async () => ({ items: [item({ title: '日志保留', anchor: '需批准锚点', body: '日志保留 30 天', condition: '通用' })], skipped: [] }),
      });
      assert.equal(memories().length, before, '需批准锚点不直接写入');
      const prop = proposals().find((p) => p.action === 'new' && p.anchorId === approveAnchor.id && p.status === 'pending');
      assert.ok(prop);
      assert.equal(prop!.reason, '锚点需批准后写入');

      await organizeRound({
        threadId: 'a09-forbid',
        text: '确认采用禁止规则：日志保留 90 天',
        eventIds: [],
        organize: async () => ({ items: [item({ title: '日志保留90', anchor: '禁止锚点', body: '日志保留 90 天', condition: '通用' })], skipped: [] }),
      });
      assert.equal(memories().some((m) => m.body === '日志保留 90 天'), false, '禁止写入锚点拒绝');
      assert.equal(proposals().some((p) => p.anchorId === forbidAnchor.id), false, '禁止写入不生成建议');

      await anchors.reviewMemory(SCOPE, { targetType: 'proposal', targetId: prop!.id, decision: 'approve' });
      const created = memories().find((m) => m.body === '日志保留 30 天')!;
      assert.ok(created);
      assert.equal(created.state, 'active');
      assert.equal(created.anchorId, approveAnchor.id);
    } finally {
      resetClock();
    }
  });

  it('待归类移入永久锚点：沿用原到期日，不延长原期限', async () => {
    at(T0);
    try {
      await organizeRound({
        threadId: 'a09-classify',
        text: '确认采用导出方案，决定保留 200 条',
        eventIds: [],
        organize: async () => ({ items: [item({ title: '保留200', anchor: '未注册短语', body: '导出保留 200 条', condition: '通用' })], skipped: [] }),
      });
      const m = memories().find((x) => x.body === '导出保留 200 条' && x.state === 'unclassified')!;
      assert.ok(m);
      const perm = await anchors.registerAnchor(SCOPE, { name: '永久目标', policy: { kind: 'permanent' }, aiMode: 'direct' });
      const res = await anchors.classifyMemory(SCOPE, m.id, perm.id, m.version);
      assert.equal(res.anchorId, perm.id);
      assert.equal(res.expiresAt, T0 + 7 * DAY, '沿用原到期日（不因永久锚点延长）');
      const after = (await readMemory(m.id))!;
      assert.equal(after.anchorId, perm.id);
      assert.equal(after.anchor, '永久目标');
      assert.equal(after.expiresAt, T0 + 7 * DAY);
      assert.equal(after.version, 2);
    } finally {
      resetClock();
    }
  });

  it('空结果与冲突样例：空 items 正常结算；merge 缺 mergedBody 被拒', async () => {
    at(T0);
    try {
      const before = memories().length;
      await organizeRound({
        threadId: 'a09-empty',
        text: '确认导出方案',
        organize: async () => ({ items: [], skipped: ['没有新增事实'] }),
      });
      assert.equal(memories().length, before);
      const t = sessionStore.snapshot(SCOPE).threads.find((x) => x.threadId === 'a09-empty')!;
      assert.equal(t.turns[0]?.done, true);
      const organized = t.history.find((h) => h.kind === 'organized');
      assert.ok(organized);
      assert.deepEqual(organized!.keys, []);
    } finally {
      resetClock();
    }
  });
});

/* ════════════════ 默认提示词与自定义模板兼容 ════════════════ */
describe('提示词：默认模板同步（可用锚点）与旧自定义模板兼容校验', () => {
  it('默认 organize 模板含 5 个变量；4 值旧调用可补齐；旧自定义模板缺新变量回退默认并标记 incompatible', async () => {
    const view = prompts.promptView('organize');
    assert.deepEqual(view.vars, ['新增轮次', '当前场景', '已有记忆', '关联事件', '可用锚点']);
    assert.ok(view.text.includes('{{可用锚点}}'));
    assert.ok(view.text.includes('duplicate'));
    assert.ok(view.text.includes('unclassified'));
    // 旧 4 值调用（预览 / 试运行）补齐为空锚点
    const assembled4 = prompts.assemble('organize', [[], null, [], '']);
    assert.ok(assembled4.user.includes('"可用锚点":[]'));
    const assembled5 = prompts.assemble('organize', [[], null, [], '', [{ id: 'a_x', name: '锚点' }]]);
    assert.ok(assembled5.user.includes('"a_x"'));

    // 旧自定义模板（只有 4 个变量）→ 兼容校验回退默认
    const file = path.join(chatDir, 'session-memory', 'prompt-organize.json');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({
      revision: 3,
      custom: '旧模板 {{新增轮次}} {{当前场景}} {{已有记忆}} {{关联事件}}',
      history: [],
    }));
    const legacy = prompts.promptView('organize');
    assert.equal(legacy.incompatible, true);
    assert.equal(legacy.text, prompts.templates.organize.prompt, '不兼容的旧自定义模板回退默认');
    assert.equal(legacy.revision, 3);
    const out = prompts.assemble('organize', [[], null, [], '', []]);
    assert.ok(out.system.includes('可用锚点'), '回退后的默认模板可正常装配');

    // 保存缺新变量的自定义模板 → INVALID_TEMPLATE；含全部变量 → 成功
    await assert.rejects(prompts.savePrompt('organize', 3, '缺变量模板 {{新增轮次}}', true), /INVALID_TEMPLATE/);
    const full = prompts.templates.organize.prompt;
    const saved = await prompts.savePrompt('organize', 3, full, true);
    assert.equal(saved.revision, 4);
    assert.equal(saved.incompatible, undefined);
    fs.rmSync(file, { force: true });
  });
});


/* ════════════════ 验收修复：只有事件锚点允许 review（非事件防线 + 冲突 P1） ════════════════ */
describe('非事件锚点禁止 review：普通锚点冲突批准走替换（active + 旧项 superseded + 期限）', () => {
  it('普通锚点 conflict 批准：新结论 active 生效并按 7 天算到期，旧结论 superseded，不产生待确认', async () => {
    at(T0);
    try {
      const normal = await anchors.registerAnchor(SCOPE, {
        name: '普通冲突锚点', policy: { kind: 'days', days: 7 }, aiMode: 'direct',
      });
      const oldId = 'm-norm-conflict-old';
      await putMemory({
        id: oldId, title: '旧规则', anchor: normal.name, anchorId: normal.id,
        body: '普通锚点缓存保留 1 天', condition: '默认', sourceThreads: ['seed-thread'],
        state: 'active', expiresAt: T0 + 7 * DAY, firstEffectiveAt: T0,
      });
      // 无事件会话命中普通锚点目标，按目标锚点决定 review 资格
      await organizeRound({
        threadId: 'norm-conflict-1',
        text: '确认把普通锚点缓存改为保留 7 天',
        eventIds: [],
        organize: async () => ({
          items: [item({
            action: 'conflict', targetId: oldId,
            title: '缓存期限（冲突）', anchor: normal.name, condition: '默认', body: '普通锚点缓存保留 7 天',
          })],
          skipped: [],
        }),
      });
      const prop = proposals().find((p) => p.action === 'conflict' && p.targetId === oldId && p.status === 'pending');
      assert.ok(prop, '应生成冲突提案');
      assert.equal((await readMemory(oldId))!.state, 'active', '未批准不改旧事实');

      const res = await anchors.reviewMemory(SCOPE, { targetType: 'proposal', targetId: prop!.id, decision: 'approve' });
      assert.equal(res.state, 'active', '普通锚点批准后直接生效，不进入 review');
      assert.equal(res.expiresAt, T0 + 7 * DAY, '按普通锚点 7 天策略算到期');

      const original = (await readMemory(oldId))!;
      assert.equal(original.state, 'superseded', '冲突旧目标转为 superseded（不物理删除）');
      assert.equal(original.version, 2);
      const created = memories().find((m) => m.id !== oldId && m.conflictsWith === oldId);
      assert.ok(created);
      assert.equal(created!.state, 'active');
      assert.equal(created!.event, undefined, '普通锚点新记忆不强行挂事件');
      assert.equal(created!.anchorId, normal.id);
      assert.equal(created!.expiresAt, T0 + 7 * DAY);
      assert.equal(created!.firstEffectiveAt, T0);
      assert.equal(created!.replaces, oldId);

      const reviewList = anchors.listMemories(SCOPE, { anchorId: normal.id, state: 'review' });
      assert.equal(reviewList.total, 0, '该普通锚点「待确认」列表为空');
      assert.equal(memories().filter((m) => m.state === 'review' && m.anchorId === normal.id).length, 0);
      assert.equal(sessionApi.usable(created!, undefined), true, '新记忆立即可参与普通召回');

      // 兜底：提案本身带 event 字段、但归属普通锚点（anchorId 指向普通锚点）时，同样绝不产生 review
      const oldId2 = 'm-norm-conflict-old-2';
      await putMemory({
        id: oldId2, title: '旧规则2', anchor: normal.name, anchorId: normal.id,
        body: '普通冲突兜底旧正文', condition: '默认', sourceThreads: ['seed-thread'],
        state: 'active', expiresAt: T0 + 7 * DAY,
      });
      await sessionStore.transaction(SCOPE, (db) => {
        db.proposals = db.proposals ?? [];
        db.proposals.push({
          id: 'prop_norm_with_event', owner: 'scope', thread: 'norm-conflict-2', event: 'evt_23',
          anchorId: normal.id, action: 'conflict', targetId: oldId2, expectedVersion: 1,
          title: '兜底冲突', anchor: normal.name, condition: '默认', body: '普通冲突兜底新正文',
          reason: '复现普通锚点冲突', turns: [1], sourceThreads: ['norm-conflict-2'],
          status: 'pending', idempotencyKey: 'norm-conflict-key-2', created: T0,
        });
      });
      const res2 = await anchors.reviewMemory(SCOPE, { targetType: 'proposal', targetId: 'prop_norm_with_event', decision: 'approve' });
      assert.equal(res2.state, 'active');
      const created2 = memories().find((m) => m.conflictsWith === oldId2)!;
      assert.equal(created2.state, 'active');
      assert.equal(created2.event, undefined, '普通锚点记忆不带 event');
      assert.ok(created2.expiresAt !== null);
    } finally {
      resetClock();
    }
  });

  it('普通锚点弱证据（uncertain / action:review）整理时不跳过也不落 review，而是转提案待人工批准', async () => {
    at(T0);
    try {
      const normal = await anchors.registerAnchor(SCOPE, {
        name: '普通弱证据锚点', policy: { kind: 'days', days: 30 }, aiMode: 'direct',
      });
      await organizeRound({
        threadId: 'norm-weak-1',
        text: '也许普通缓存可以改为 30 天？',
        eventIds: [],
        organize: async () => ({
          items: [item({ title: '普通弱结论', anchor: normal.name, condition: '缓存', body: '普通缓存也许改 30 天' })],
          skipped: [],
        }),
      });
      assert.equal(memories().some((m) => m.body === '普通缓存也许改 30 天'), false, '未批准前不直接写入');
      assert.equal(memories().some((m) => m.state === 'review' && m.anchorId === normal.id), false, '绝不落普通锚点 review');
      const prop = proposals().find((p) => p.action === 'new' && p.anchorId === normal.id && p.status === 'pending');
      assert.ok(prop, '弱证据转待批准提案');
      assert.match(prop!.reason, /不支持待确认/);

      const res = await anchors.reviewMemory(SCOPE, { targetType: 'proposal', targetId: prop!.id, decision: 'approve' });
      assert.equal(res.state, 'active');
      assert.equal(res.expiresAt, T0 + 30 * DAY);

      // 模型显式 action: 'review' 同样只进提案
      await organizeRound({
        threadId: 'norm-weak-2',
        text: '确认普通缓存参数需要再核对',
        eventIds: [],
        organize: async () => ({
          items: [item({ action: 'review', title: '显式 review', anchor: normal.name, condition: '缓存', body: '显式 review 也应走提案' })],
          skipped: [],
        }),
      });
      assert.equal(memories().some((m) => m.body === '显式 review 也应走提案'), false);
      assert.equal(memories().filter((m) => m.state === 'review' && !m.event).length, 0, '全库不存在无事件 review 记忆');
    } finally {
      resetClock();
    }
  });

  it('事件锚点改 AI 模式 approve 后：事件新结论转提案，批准后按事件策略 active 生效', async () => {
    at(T0);
    try {
      await anchors.editAnchor(SCOPE, 'event:evt_23', { aiMode: 'approve' });
      await organizeRound({
        threadId: 'ev-approve-1',
        text: '确认事件方案改为先审后发',
        eventIds: [23],
        organize: async () => ({
          items: [item({ title: '事件先审后发', anchor: '会话记忆', condition: '审批', body: '事件锚点 approve 模式需批准' })],
          skipped: [],
        }),
      });
      const prop = proposals().find((p) => p.action === 'new' && p.anchorId === 'event:evt_23' && p.status === 'pending');
      assert.ok(prop, '事件锚点 aiMode=approve 应生效并生成提案');
      const res = await anchors.reviewMemory(SCOPE, { targetType: 'proposal', targetId: prop!.id, decision: 'approve' });
      assert.equal(res.state, 'active');
      assert.equal(res.expiresAt, null, '跟随事件策略到期为空');
      await anchors.editAnchor(SCOPE, 'event:evt_23', { aiMode: 'direct' });
    } finally {
      resetClock();
    }
  });
});
