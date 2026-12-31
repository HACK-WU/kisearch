/**
 * memory-delivery-source.test.ts —— 来源排除 / 跨代防重 / 回执协调（事件 #28 · T05）
 *
 * 覆盖验收 A13–A16：
 *   A13 A 产出后压缩、恢复、更名、转永久、切换触发入口 → A 自动收到 0 次，仍可主动查看
 *   A14 B 同轮输入、工具前与 Stop 并发，再压缩重试 → 同一实质版本最多输出一次；新版本才有新资格
 *   A15 选中项被裁剪、封存后缺回执、迟到回执、旧协议重试 → 裁剪未送可重选，未知不重发，迟到只更新一次
 *   A16 A 与 B 合并来源、来源缺失、B 领取后成为来源 → 两来源均不回推，未知保守跳过，未封存项失效
 *
 * 运行：node_modules/.bin/jiti test/memory-delivery-source.test.ts
 */

import { test, after, before } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { randomUUID } from 'node:crypto';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ki-delivery-src-'));
const scope = 'delivery-src';
const cwd = path.join(root, 'work');
const chatDir = path.join(root, 'chat');
const config = path.join(root, 'config.yaml');
fs.mkdirSync(cwd, { recursive: true });
fs.mkdirSync(chatDir, { recursive: true });
fs.writeFileSync(config, JSON.stringify({
  dataDir: path.join(root, 'kb'),
  vectorDir: path.join(root, 'vector'),
  chatDir,
  scopes: { [scope]: {} },
}));
process.env.KI_CONFIG_PATH = config;
process.env.KI_HOME = root;

const { resetConfigCache } = await import('../src/lib/config.js');
const { initScope } = await import('../src/lib/store.js');
const { getEventsDir } = await import('../src/lib/events/store.js');
const api = await import('../src/lib/session-memory/service.js');
const domain = await import('../src/lib/session-memory/domain.js');
const anchors = await import('../src/lib/memory/anchors.js');
const { snapshot, transaction, hash, owner } = await import('../src/lib/session-memory/store.js');
type Input = import('../src/lib/session-memory/store.js').Input;
type Model = import('../src/lib/session-memory/prompts.js').Model;

const a = { scope, tokenId: 'tok', cwd };
const policy = { retain: true, model: true, organize: true };
const realNow = Date.now;

before(async () => {
  resetConfigCache();
  initScope(scope);
  const dir = getEventsDir(scope);
  fs.mkdirSync(dir, { recursive: true });
  for (const n of [23, 28]) {
    fs.writeFileSync(path.join(dir, `evt_${n}.json`), JSON.stringify({
      id: `evt_${n}`, scope, stageKey: 's', shortId: n, title: `事件${n}`,
      closedAt: null, terminatedAt: null, revision: 1, createdAt: 1, updatedAt: 1,
    }));
  }
});

after(() => {
  Date.now = realNow;
  try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* 忽略清理失败 */ }
  resetConfigCache();
});

const { writeMemories } = await import('../src/lib/memory/store.js');

async function fresh() {
  transaction(scope, (d) => {
    d.threads = [];
    d.memories = [];
    d.grants = [];
    delete d.scopeConsent;
  });
  writeMemories(scope, []);
  await api.consent(a, policy);
}

function input(threadId: string, event: Input['event'], extra: Partial<Input> = {}): Input {
  return {
    scope, cwd, host: 'codex', epoch: 'initial', threadId, turnId: 't1',
    requestId: randomUUID(), event, search: event === 'UserPromptSubmit', ...extra,
  };
}

function makeModel(eventIds: number[] = [23]): Model {
  return async (step, ctx) => {
    if (step === 'scene') {
      return { goal: '导出', change: 'new', stage: '开发', anchors: ['导出'], evidence: '已确认', eventIds, review: false };
    }
    if (step === 'select') {
      const candidates = JSON.parse(ctx.user)['候选记忆'] as Array<{ id: string }>;
      return { selected: candidates.map((c) => c.id), review: [], reason: '全部' };
    }
    return { items: [], skipped: [] };
  };
}

async function send(t: string, e: Input['event'], extra: Partial<Input> = {}, m?: Model) {
  const r = await api.receive(a, input(t, e, extra), {
    check: () => true, lookup: async () => [], model: m ?? makeModel([23]),
  });
  await r.background?.();
  return r.response;
}

function delivery(threadId: string, extra: Record<string, unknown>) {
  return api.receiveDelivery(a, {
    scope, cwd, host: 'codex', epoch: 'initial', requestId: randomUUID(), delivery: 2,
    threadId, ...extra,
  } as never, { check: () => true });
}

function addMemory(
  id: string,
  thread: string,
  body: string,
  extra: Record<string, unknown> = {},
) {
  const now = Date.now();
  transaction(scope, (d) => {
    d.memories.push({
      id, owner: 'scope', thread, turns: [1], event: 'evt_23', title: id, anchor: id, body,
      condition: '默认', version: 1, created: now, updatedAt: now, expiresAt: now + 86400000,
      state: 'active', ...extra,
    } as never);
  });
  return hash(id, 1);
}

function threadOf(t: string) {
  return snapshot(scope).threads.find((x) => x.threadId === t)!;
}

function pendingFor(t: string, key: string): boolean {
  return (threadOf(t).batches ?? []).some((b) => b.state === 'pending' && b.keys.includes(key));
}

/** 让线程产出一个就绪批次（绑定 #23 的实质输入 → 后台筛选 → 发布批次） */
async function prepare(t: string, turnId = 't1', m?: Model, epoch?: string) {
  await send(t, 'UserPromptSubmit', { turnId, text: '继续 #23 导出格式', ...(epoch ? { epoch } : {}) }, m);
  return threadOf(t).batches?.at(-1);
}

/* ════════════════ A13 来源会话永不回推 ════════════════ */
test('A13 A 产出后压缩 / 恢复 / 更名 / 转永久 / 切换入口：A 自动收到 0 次，仍可主动查看', async () => {
  await fresh();
  const key = addMemory('m-a13', 'A', '导出采用流式方案', { sourceThreads: ['A'] });
  // 产出会话 A：各入口均不投递
  assert.equal(await prepare('A'), undefined, 'A 不会拿到自己产出的记忆批次');
  assert.equal((await send('A', 'PreToolUse', { delivery: 2, turnId: 't1' })).claim, undefined);
  assert.equal((await send('A', 'Stop', { turnId: 't1', text: '完成', delivery: 2, canContinue: true })).claim, undefined);
  assert.equal((await send('A', 'SessionStart', { source: 'resume' })).items.length, 0);
  // 压缩 / 恢复后仍不回推
  assert.equal((await send('A', 'SessionStart', { source: 'compact', epoch: 'e2' })).items.length, 0);
  assert.equal(await prepare('A', 't2'), undefined, '压缩换代后 A 仍不接收自产记忆');
  // 主动查看仍允许
  assert.ok(domain.searchAutomaticMemories(scope, '导出').items.some((m) => m.title === 'm-a13'));

  // 其他会话（C）可正常收到
  const cBatch = await prepare('C');
  assert.ok(cBatch?.keys.includes(key), '非来源会话可接收');
  const cClaim = await send('C', 'PreToolUse', { delivery: 2, turnId: 't1' });
  assert.ok(cClaim.claim);
  assert.equal((await delivery('C', {
    action: 'seal', batchId: cClaim.claim!.batchId, credential: cClaim.claim!.credential, keys: [key],
  })).sealed, true);
});

test('A13 更名与转永久后仍保留来源限制（A 收到 0 次，其他会话可收到）', async () => {
  await fresh();
  const anchor = await anchors.registerAnchor(scope, { name: '前端规范', aiMode: 'direct' });
  const now = Date.now();
  transaction(scope, (d) => {
    d.memories.push({
      id: 'm-a13-norm', owner: owner(a), thread: 'A', sourceThreads: ['A'], turns: [1],
      title: '导出规范', anchor: '前端规范', anchorId: anchor.id, body: '导出保留 100 条', condition: '通用',
      version: 1, created: now, updatedAt: now, expiresAt: now + 30 * 86400000, state: 'active',
    } as never);
  });
  const key = hash('m-a13-norm', 1);
  // 更名后 A 仍被排除
  await anchors.editAnchor(scope, anchor.id, { name: '前端规范（新）', expectedRevision: 1 });
  assert.equal(await prepare('A', 't1', makeModel([])), undefined, '更名后 A 仍不接收');
  // 转永久（adopt）→ 正式记忆继承来源限制
  const m = snapshot(scope).memories.find((x) => x.id === 'm-a13-norm')!;
  await api.manage(a, m.id, { kind: 'adopt' });
  const formal = snapshot(scope).memories.find((x) => x.id === m.id)!.permanentId!;
  const { readMemories } = await import('../src/lib/memory/store.js');
  const rec = readMemories(scope).find((r) => r.id === formal)!;
  assert.deepEqual(rec.sourceThreads, ['A'], '转永久后正式记忆保留来源限制');
  // A 仍收不到（无事件线程）
  assert.equal(await prepare('A', 't2', makeModel([])), undefined, '转永久后 A 仍不接收');
  // C 可收到正式记忆
  const cBatch = await prepare('C', 't1', makeModel([]));
  assert.ok(cBatch?.keys.includes(hash(rec.id, rec.updatedAt, rec.content)), '其他会话可收到转永久记忆');
});

/* ════════════════ A14 并发与跨代去重 ════════════════ */
test('A14 同轮输入 / 工具前 / Stop 并发：同一版本最多输出一次；压缩重试不重发；新版本才有新资格', async () => {
  await fresh();
  const key = addMemory('m-a14', 'source-other', '导出使用 CSV 格式');
  await prepare('B');
  // 并发入口：先到的输入领取，工具前与 Stop 均拿不到同一批次
  const viaInput = await send('B', 'UserPromptSubmit', { turnId: 't2', text: '继续', delivery: 2 });
  assert.ok(viaInput.claim, '简短输入入口先领取');
  const viaPre = await send('B', 'PreToolUse', { turnId: 't2', delivery: 2 });
  assert.equal(viaPre.claim, undefined, '工具前入口不得重复领取');
  const viaStop = await send('B', 'Stop', { turnId: 't2', text: '完成', delivery: 2, canContinue: true });
  assert.equal(viaStop.claim, undefined, 'Stop 入口不得重复领取');
  assert.equal((await delivery('B', {
    action: 'seal', batchId: viaInput.claim!.batchId, credential: viaInput.claim!.credential, keys: [key],
  })).sealed, true);
  await send('B', 'Stop', {
    turnId: 't2', text: '完成', delivery: 2,
    receipts: [{ credential: viaInput.claim!.credential, keys: [key] }],
  });
  assert.ok(threadOf('B').seen.includes(key));

  // 压缩重试：同一版本不重发
  await send('B', 'SessionStart', { source: 'compact', epoch: 'e2', delivery: 2 });
  await prepare('B', 't3', undefined, 'e2');
  assert.equal(pendingFor('B', key), false, '压缩后同一版本不重新发布');
  assert.equal((await send('B', 'PreToolUse', { turnId: 't3', delivery: 2, epoch: 'e2' })).claim, undefined);

  // 新证据形成新版本 → 新资格
  transaction(scope, (d) => {
    const m = d.memories.find((x) => x.id === 'm-a14')!;
    m.version += 1;
    m.updatedAt = Date.now();
  });
  await prepare('B', 't4', undefined, 'e2');
  assert.equal(pendingFor('B', hash('m-a14', 2)), true, '新版本形成新键后可再次投递');
});

/* ════════════════ A15 裁剪 / 未知 / 迟到回执 / 旧协议 ════════════════ */
test('A15 裁剪未送可重选；封存后缺回执记 unknown 不重发；迟到回执只更新一次；旧协议重试不绕过', async () => {
  await fresh();
  const k1 = addMemory('m-a15-1', 'source-other', '导出保留 100 条');
  const k2 = addMemory('m-a15-2', 'source-other', '导出保留 200 条');
  await prepare('B');
  const claim = await send('B', 'PreToolUse', { turnId: 't1', delivery: 2 });
  assert.ok(claim.claim);
  const batchKeys = threadOf('B').batches?.at(-1)?.keys ?? [];
  assert.equal(batchKeys.length, 2);
  const sealedKey = batchKeys[0]!;
  const trimmedKey = batchKeys[1]!;
  assert.equal((await delivery('B', {
    action: 'seal', batchId: claim.claim!.batchId, credential: claim.claim!.credential, keys: [sealedKey],
  })).sealed, true);
  // 裁剪未送的键不算送达：不在 seen、不在在途，可被下一轮重新选中
  assert.equal(threadOf('B').seen.includes(trimmedKey), false, '裁剪项不得记为已见');
  await prepare('B', 't2');
  assert.equal(pendingFor('B', trimmedKey), true, '裁剪未送项可重选');

  // 封存后缺回执：下一个事件边界 → unknown，不重发；压缩换代后仍不重发
  await send('B', 'SessionStart', { source: 'resume' });
  const unknownBatch = threadOf('B').batches?.find((b) => b.sealed?.keys.includes(sealedKey));
  assert.equal(unknownBatch?.state, 'unknown', '封存后缺回执记 unknown');
  await prepare('B', 't3');
  assert.equal(pendingFor('B', sealedKey), false, 'unknown 键不重发');
  await send('B', 'SessionStart', { source: 'compact', epoch: 'e3', delivery: 2 });
  await prepare('B', 't4', undefined, 'e3');
  assert.equal(pendingFor('B', sealedKey), false, '压缩后 unknown 键仍不重发（跨 epoch 保留）');

  // 迟到回执：unknown → confirmed 只更新一次
  const late = await send('B', 'Stop', {
    turnId: 't4', text: '完成', delivery: 2, epoch: 'e3',
    receipts: [{ credential: unknownBatch!.sealed!.credential, keys: [sealedKey] }],
  });
  assert.equal(late.ok, true);
  const afterLate = threadOf('B').batches?.find((b) => b.id === unknownBatch!.id)!;
  assert.equal(afterLate.state, 'confirmed');
  const receiptAt = afterLate.receipt?.at;
  const again = await send('B', 'Stop', {
    turnId: 't4', text: '完成', delivery: 2, epoch: 'e3',
    receipts: [{ credential: unknownBatch!.sealed!.credential, keys: [sealedKey] }],
  });
  assert.equal(again.ok, true);
  assert.equal(threadOf('B').batches?.find((b) => b.id === unknownBatch!.id)!.receipt?.at, receiptAt, '重复迟到回执不重复更新');

  // 旧协议（无 delivery=2）重试：不得绕过在途 / 已送去重
  await fresh();
  const legacyKey = addMemory('m-a15-legacy', 'source-other', '旧协议导出规则');
  await prepare('L');
  const lClaim = await send('L', 'PreToolUse', { turnId: 't1', delivery: 2 });
  assert.ok(lClaim.claim);
  assert.equal((await delivery('L', {
    action: 'seal', batchId: lClaim.claim!.batchId, credential: lClaim.claim!.credential, keys: [legacyKey],
  })).sealed, true);
  const legacyRetry = await send('L', 'UserPromptSubmit', { turnId: 't2', text: '旧协议导出规则' });
  assert.equal(legacyRetry.items.some((i) => i.key === legacyKey), false, '旧协议重试不得重发已封存项');
});

/* ════════════════ A16 合并来源 / 来源缺失 / 领取后成为来源 ════════════════ */
test('A16 合并来源：两来源均不回推；来源缺失：不自动投递但可主动查阅；B 领取后成为来源：未封存项失效', async () => {
  await fresh();
  const key = addMemory('m-a16-merge', 'A', '合并后的导出规则', { sourceThreads: ['A', 'B'] });
  assert.equal(await prepare('A'), undefined, '来源 A 不接收');
  assert.equal(await prepare('B'), undefined, '来源 B 不接收');
  const cBatch = await prepare('C');
  assert.ok(cBatch?.keys.includes(key), '非来源 C 可接收');

  // 来源缺失：无 thread、无 sourceThreads → 不参与自动投递
  const now = Date.now();
  transaction(scope, (d) => {
    d.memories.push({
      id: 'm-a16-nosource', owner: 'scope', thread: '', turns: [], event: 'evt_23',
      title: '无来源规则', anchor: '无来源', body: '没有来源会话的导出规则', condition: '默认',
      version: 1, created: now, updatedAt: now, expiresAt: now + 86400000, state: 'active',
    } as never);
  });
  const nosourceKey = hash('m-a16-nosource', 1);
  const dBatch = await prepare('D');
  assert.equal((dBatch?.keys ?? []).includes(nosourceKey), false, '来源缺失不参与自动投递');
  assert.ok(domain.searchAutomaticMemories(scope, '没有来源会话').items.some((m) => m.title === '无来源规则'), '来源缺失仍可主动查阅');

  // B 领取后成为来源：封存时复核来源 → 未封存批次失效
  await fresh();
  const key2 = addMemory('m-a16-claim', 'source-other', '领取后成为来源的导出规则', { sourceThreads: ['source-other'] });
  await prepare('B');
  const claim = await send('B', 'PreToolUse', { turnId: 't1', delivery: 2 });
  assert.ok(claim.claim);
  transaction(scope, (d) => {
    const m = d.memories.find((x) => x.id === 'm-a16-claim')!;
    m.sourceThreads = [...new Set([...(m.sourceThreads ?? [m.thread]), 'B'])];
  });
  const sealed = await delivery('B', {
    action: 'seal', batchId: claim.claim!.batchId, credential: claim.claim!.credential, keys: [key2],
  });
  assert.equal(sealed.sealed, false, '领取后成为来源：封存被拒');
  const batch = threadOf('B').batches?.find((b) => b.id === claim.claim!.batchId)!;
  assert.equal(batch.state, 'invalid', '未封存批次直接失效');
  assert.equal(batch.reason, 'source-excluded');
  assert.equal(threadOf('B').seen.includes(key2), false, '未输出不计已送');
});
