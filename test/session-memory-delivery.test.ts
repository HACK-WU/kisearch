/**
 * session-memory-delivery.test.ts —— v2 投递（#29）：PreToolUse / Stop 领取与封存、
 * 回执确认、租约回收、未知记录、Stop 续跑与最终回复覆盖、旧批失效、来源会话不回推。
 */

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
import { snapshot, transaction, hash, type Input } from '../src/lib/session-memory/store.js';
import { inFlightKeys } from '../src/lib/session-memory/batch.js';
import type { Model } from '../src/lib/session-memory/prompts.js';
import { getEventsDir } from '../src/lib/events/store.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ki-29-'));
const scope = 'delivery',
  cwd = path.join(root, 'work'),
  a = { tokenId: 'one', scope, cwd };
const config = path.join(root, 'config.yaml');
const chatDir = path.join(root, 'chat');
const policy = { retain: true, model: true, organize: true };
let base = '';
let organizationCalls: unknown[] = [];
const server = http.createServer((req, res) =>
  void handleOpenApiRequest(req, res, new URL(req.url!, base), {
    uploadApi: true,
    uploadMaxBytes: 65536,
    downloadApi: true,
    config: loadConfig(),
    resolveTokenAuth: (t) => ({ id: t, scopes: [scope], readOnly: false }),
  }),
);
function mapping() {
  fs.writeFileSync(
    path.join(chatDir, 'prompt-config.json'),
    JSON.stringify({ version: 1, shared: { targetDirs: { byScope: { [scope]: cwd } } } }),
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
/** 每个用例从干净状态开始：清空线程、自动记忆与授权，再按需重新授权 */
async function fresh() {
  transaction(scope, (d) => {
    d.threads = [];
    d.memories = [];
    d.grants = [];
    delete d.scopeConsent;
  });
  await api.consent(a, policy);
}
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
function delivery(threadId: string, extra: Record<string, unknown>) {
  return api.receiveDelivery(
    a,
    {
      scope,
      cwd,
      host: 'codex',
      epoch: 'initial',
      requestId: randomUUID(),
      delivery: 2,
      threadId,
      ...extra,
    } as never,
    deps,
  );
}
const scene = {
  goal: '导出格式',
  change: 'new',
  stage: '开发',
  anchors: ['导出'],
  evidence: '已确认',
  eventIds: [23],
  review: false,
};
const model: Model = async (step, context) => {
  if (step === 'scene') return scene;
  if (step === 'select')
    return {
      selected: JSON.parse(context.user)['候选记忆'].map((k: { id: string }) => k.id),
      review: [],
      reason: '直接相关',
    };
  const parsed = JSON.parse(context.user);
  organizationCalls.push(parsed);
  return { items: [], skipped: [] };
};
const deps = { check: () => true, model, lookup: async () => [] };
async function send(t: string, e: Input['event'], extra: Partial<Input> = {}, m: Model = model) {
  const r = await api.receive(a, input(t, e, extra), { ...deps, model: m });
  await r.background?.();
  return r.response;
}
/** 造一条归属事件 #23 的自动记忆（thread 决定来源会话），key 与 catalog 口径一致 */
function addMemory(id: string, thread: string, body: string, event = 'evt_23') {
  const now = Date.now();
  transaction(scope, (d) => {
    d.memories.push({
      id,
      owner: 'scope',
      thread,
      turns: [1],
      event,
      title: id,
      anchor: id,
      body,
      condition: '默认',
      version: 1,
      created: now,
      expiresAt: now + 86400000,
      state: 'active',
    });
  });
  return hash(id, 1);
}
function threadOf(t: string) {
  return snapshot(scope).threads.find((x) => x.threadId === t)!;
}
/** 让某个线程产出一个就绪批次：先绑定 #23 的实质输入，再跑完后台筛选 */
async function prepare(t: string, turnId = 't1') {
  await send(t, 'UserPromptSubmit', { turnId, text: '继续 #23 导出格式' });
  return threadOf(t).batches?.at(-1);
}

test('v2 投递：领取 → 释放 → 再次领取 → 封存 → 回执确认；并发只有一方领取', async () => {
  await fresh();
  const key = addMemory('m-export', 'source-other', '导出文件使用 CSV 格式');
  const batch = await prepare('B');
  assert.equal(batch?.state, 'pending');
  assert.deepEqual(batch?.keys, [key]);

  const first = await send('B', 'PreToolUse', { delivery: 2, turnId: 't1' });
  assert.ok(first.claim, 'PreToolUse 应领取到就绪批次');
  assert.equal(first.claim.items?.[0]?.key, key);
  assert.equal(first.pending, true, '领取后租约内仍属待取（封存结果不明时客户端据此继续探测）');
  assert.equal(threadOf('B').batches?.at(-1)?.state, 'claimed');

  // 并发第二个入口：批次已被领取，不再发出
  const second = await send('B', 'PreToolUse', { delivery: 2, turnId: 't1' });
  assert.equal(second.claim, undefined);
  assert.equal(second.pending, true);

  // 明确未输出 → 释放，批次回到待领取
  const released = await delivery('B', {
    action: 'release',
    batchId: first.claim.batchId,
    credential: first.claim.credential,
    reason: 'no-output',
  });
  assert.equal(released.released, true);
  assert.equal(released.pending, true);
  assert.equal(threadOf('B').batches?.at(-1)?.state, 'pending');

  // 再次领取 → 错误凭据 / 越界键封存均拒绝 → 正确封存
  const again = await send('B', 'PreToolUse', { delivery: 2, turnId: 't1' });
  assert.ok(again.claim);
  assert.notEqual(again.claim.credential, first.claim.credential);
  const badCred = await delivery('B', {
    action: 'seal',
    batchId: again.claim.batchId,
    credential: first.claim.credential,
    keys: [key],
  });
  assert.equal(badCred.sealed, false);
  const badKey = await delivery('B', {
    action: 'seal',
    batchId: again.claim.batchId,
    credential: again.claim.credential,
    keys: ['not-in-batch'],
  });
  assert.equal(badKey.sealed, false);
  const sealed = await delivery('B', {
    action: 'seal',
    batchId: again.claim.batchId,
    credential: again.claim.credential,
    keys: [key],
  });
  assert.equal(sealed.sealed, true);
  assert.equal(sealed.pending, false);
  assert.equal(threadOf('B').batches?.at(-1)?.state, 'sealed');
  // 同凭据重复封存幂等（响应丢失重试）；另一凭据（并发第二方）不得获得输出许可
  const dup = await delivery('B', {
    action: 'seal',
    batchId: again.claim.batchId,
    credential: again.claim.credential,
    keys: [key],
  });
  assert.equal(dup.sealed, true);
  const otherCred = await delivery('B', {
    action: 'seal',
    batchId: again.claim.batchId,
    credential: first.claim.credential,
    keys: [key],
  });
  assert.equal(otherCred.sealed, false);
  // 已封存不得再被 release 回池
  const relSealed = await delivery('B', {
    action: 'release',
    batchId: again.claim.batchId,
    credential: again.claim.credential,
  });
  assert.equal(relSealed.released, false);

  // 下一个事件携带凭据回执 → 确认并记已见；重复回执幂等
  const receipt = { credential: again.claim.credential, keys: [key] };
  await send('B', 'Stop', { turnId: 't1', text: '完成', delivery: 2, receipts: [receipt] });
  let t = threadOf('B');
  assert.equal(t.batches?.at(-1)?.state, 'confirmed');
  assert.deepEqual(t.batches?.at(-1)?.receipt?.keys, [key]);
  assert.ok(t.seen.includes(key));
  assert.equal(t.history.filter((h) => h.kind === 'receipt' && h.batchId === again.claim.batchId).length, 1);
  await send('B', 'Stop', { turnId: 't2', text: '完成', delivery: 2, receipts: [receipt] });
  t = threadOf('B');
  assert.equal(t.history.filter((h) => h.kind === 'receipt' && h.batchId === again.claim.batchId).length, 1);
  // 时间线记录给出入口与批次
  assert.ok(t.history.some((h) => h.kind === 'offered' && h.entry === 'PreToolUse' && h.batchId === again.claim.batchId));
});

test('v2 投递：领取租约过期只回收未封存批次，迟到凭据失效', async () => {
  await fresh();
  const key = addMemory('m-lease', 'source-other', '租约测试的导出规则');
  const batch = await prepare('L');
  assert.deepEqual(batch?.keys, [key]);
  const claimed = await send('L', 'PreToolUse', { delivery: 2, turnId: 't1' });
  assert.ok(claimed.claim);
  transaction(scope, (d) => {
    const t = d.threads.find((x) => x.threadId === 'L')!;
    t.batches!.at(-1)!.claim!.until = Date.now() - 1;
  });
  const late = await delivery('L', {
    action: 'seal',
    batchId: claimed.claim.batchId,
    credential: claimed.claim.credential,
    keys: [key],
  });
  assert.equal(late.sealed, false);
  assert.equal(threadOf('L').batches?.at(-1)?.state, 'pending');
  const retry = await send('L', 'PreToolUse', { delivery: 2, turnId: 't1' });
  assert.ok(retry.claim);
  assert.equal(
    (await delivery('L', {
      action: 'seal',
      batchId: retry.claim.batchId,
      credential: retry.claim.credential,
      keys: [key],
    })).sealed,
    true,
  );
});

test('v2 投递：封存后缺回执记录 unknown，不自动补发；被裁剪键不算送达', async () => {
  await fresh();
  addMemory('m-trim-1', 'source-other', '裁剪测试一 导出');
  addMemory('m-trim-2', 'source-other', '裁剪测试二 导出');
  addMemory('m-trim-3', 'source-other', '裁剪测试三 导出');
  addMemory('m-trim-4', 'source-other', '裁剪测试四 导出');
  const batch = await prepare('T');
  assert.ok(batch && batch.keys.length === 4, '就绪批次应包含四条候选');
  const claim = await send('T', 'PreToolUse', { delivery: 2, turnId: 't1' });
  assert.ok(claim.claim);
  assert.equal(claim.claim.items?.length, 3, '单次最多返回 3 条');
  const chosen = [claim.claim.items![0]!.key];
  const sealed = await delivery('T', {
    action: 'seal',
    batchId: claim.claim.batchId,
    credential: claim.claim.credential,
    keys: chosen,
  });
  assert.equal(sealed.sealed, true);
  const t = threadOf('T');
  const b = t.batches!.at(-1)!;
  assert.deepEqual(b.sealed?.keys, chosen);
  const trimmed = batch.keys.filter((k) => !chosen.includes(k));
  assert.equal(trimmed.length, 3);
  // 裁剪原因入时间线，且被裁剪键不算送达（不在 seen、不再属于在途键）
  assert.ok(t.history.some((h) => h.kind === 'skipped' && h.batchId === b.id && (h.keys ?? []).every((k) => trimmed.includes(k))));
  for (const k of trimmed) assert.equal(t.seen.includes(k), false);
  for (const k of trimmed) assert.equal(inFlightKeys(t).has(k), false);
  // 缺回执的封存批次：下一个事件（无该凭据）到来即记录 unknown
  await send('T', 'UserPromptSubmit', { turnId: 't2', text: '换个话题', delivery: 2 });
  assert.equal(threadOf('T').batches?.find((x) => x.id === b.id)?.state, 'unknown');
  assert.equal(threadOf('T').batches?.find((x) => x.id === b.id)?.reason, 'missing-receipt');
  assert.ok(inFlightKeys(threadOf('T')).has(chosen[0]!));
});

test('Stop 续跑：允许一次、封存即记 continued；最终回复覆盖暂存值且只整理一次', async () => {
  await fresh();
  const key = addMemory('m-stop', 'source-other', 'Stop 续跑测试 导出格式');
  const batch = await prepare('S', 'turn-1');
  assert.deepEqual(batch?.keys, [key]);
  // 不允许续跑时不返回 claim（普通停止照常记录回复）
  const plain = await send('S', 'Stop', { turnId: 'turn-1', text: 'STOP-NO', delivery: 2 });
  assert.equal(plain.claim, undefined);
  assert.equal(threadOf('S').turns.find((r) => r.id === 'turn-1')?.reply, 'STOP-NO');

  const yes = await send('S', 'Stop', { turnId: 'turn-1', text: 'STOP-PROVISIONAL', delivery: 2, canContinue: true });
  assert.ok(yes.claim, '允许续跑且批次就绪时应返回 claim');
  // 未封存不算续跑；首条回复已暂存不被第二条 Stop 覆盖
  assert.notEqual(threadOf('S').turns.find((r) => r.id === 'turn-1')?.continued, true);
  assert.equal(threadOf('S').turns.find((r) => r.id === 'turn-1')?.reply, 'STOP-NO');
  const sealed = await delivery('S', {
    action: 'seal',
    batchId: yes.claim.batchId,
    credential: yes.claim.credential,
    keys: [key],
  });
  assert.equal(sealed.sealed, true);
  let turn = threadOf('S').turns.find((r) => r.id === 'turn-1')!;
  assert.equal(turn.continued, true);
  assert.ok(threadOf('S').history.some((h) => h.kind === 'continued' && h.batchId === yes.claim.batchId));
  assert.ok(threadOf('S').history.some((h) => h.kind === 'sealed' && h.batchId === yes.claim.batchId));

  // 已续跑的轮次不再返回 claim，且最终回复覆盖暂存值
  const final = await send('S', 'Stop', { turnId: 'turn-1', text: 'STOP-FINAL', delivery: 2, canContinue: true });
  assert.equal(final.claim, undefined);
  turn = threadOf('S').turns.find((r) => r.id === 'turn-1')!;
  assert.equal(turn.reply, 'STOP-FINAL');
  // 续跑合成提示若带着同一 turnId 到达也不会成为新轮次
  const turnsBefore = threadOf('S').turns.length;
  await send('S', 'UserPromptSubmit', { turnId: 'turn-1', text: '合成的续跑提示', delivery: 2 });
  assert.equal(threadOf('S').turns.length, turnsBefore);

  // 整理使用最终回复，且只整理一次
  organizationCalls = [];
  const organizer: Model = async (step, context) => {
    if (step !== 'organize') return model(step, context);
    organizationCalls.push(JSON.parse(context.user));
    return {
      items: [{ title: '导出', anchor: '导出', condition: '默认', body: '导出门槛', turns: [1], action: 'propose' }],
      skipped: [],
    };
  };
  await send('S', 'SessionEnd', { delivery: 2 }, organizer);
  await send('S', 'SessionEnd', { delivery: 2 }, organizer);
  assert.equal(organizationCalls.length, 1);
  assert.match(JSON.stringify(organizationCalls[0]), /STOP-FINAL/);
  assert.doesNotMatch(JSON.stringify(organizationCalls[0]), /STOP-PROVISIONAL/);
  assert.equal(api.listAutomatic(a).filter((m) => m.body === '导出门槛').length, 1);
});

test('Stop 续跑：原始 Stop 作为暂存回复、续跑后才覆盖；中断后不可续跑', async () => {
  await fresh();
  addMemory('m-stop-2', 'source-other', 'Stop 约束测试');
  await prepare('SI', 'turn-2');
  await send('SI', 'Stop', { turnId: 'turn-2', text: '首次回复', delivery: 2 });
  assert.equal(threadOf('SI').turns.find((r) => r.id === 'turn-2')?.reply, '首次回复');
  await send('SI', 'Interrupt', { turnId: 'turn-2', delivery: 2 });
  const interrupted = await send('SI', 'Stop', { turnId: 'turn-2', text: '迟到', delivery: 2, canContinue: true });
  assert.equal(interrupted.claim, undefined);
  assert.equal(threadOf('SI').turns.find((r) => r.id === 'turn-2')?.interrupted, true);
});

test('旧批失效：新实质输入 / 中断 / 结束 / 更正 / 暂停均使未封存批次不可领取', async () => {
  await fresh();
  addMemory('m-inv-1', 'source-other', '失效测试一');
  // 新实质输入（后台判断为场景未变 → 不产生新批次）
  const b1 = await prepare('I1');
  assert.equal(threadOf('I1').batches?.at(-1)?.state, 'pending');
  await send('I1', 'UserPromptSubmit', { turnId: 't2', text: '重新讨论导出的细节', delivery: 2 }, async (step, ctx) =>
    step === 'scene' ? { ...scene, change: 'unchanged' } : model(step, ctx),
  );
  assert.equal(threadOf('I1').batches?.find((x) => x.id === b1?.id)?.state, 'invalid');
  assert.equal((await send('I1', 'PreToolUse', { delivery: 2 })).claim, undefined);
  // 中断
  await prepare('I1b');
  await send('I1b', 'Interrupt', { turnId: 't1', delivery: 2 });
  assert.equal(threadOf('I1b').batches?.at(-1)?.state, 'invalid');
  assert.equal((await send('I1b', 'PreToolUse', { delivery: 2 })).claim, undefined);
  // 结束
  await prepare('I2');
  await send('I2', 'SessionEnd', { delivery: 2 });
  assert.equal(threadOf('I2').batches?.at(-1)?.state, 'invalid');
  assert.equal((await send('I2', 'PreToolUse', { delivery: 2 })).claim, undefined);
  // 人工更正场景
  await prepare('I3');
  await api.control(a, 'I3', { kind: 'correct', goal: '新场景', anchors: ['新'] });
  assert.equal(threadOf('I3').batches?.at(-1)?.state, 'invalid');
  assert.equal((await send('I3', 'PreToolUse', { delivery: 2 })).claim, undefined);
  // 暂停
  await prepare('I4');
  await api.control(a, 'I4', { kind: 'pause' });
  assert.equal((await send('I4', 'PreToolUse', { delivery: 2 })).claim, undefined);
});

test('来源会话不回推：同一会话线程拿不到自己产出的自动记忆，其他线程可以', async () => {
  await fresh();
  const key = addMemory('m-src', 'T-self', '自产结论不可回推');
  const self = await send('T-self', 'UserPromptSubmit', { turnId: 't1', text: '继续 #23 导出格式' });
  assert.equal(self.claim, undefined);
  assert.equal(threadOf('T-self').batches?.at(-1), undefined);
  const other = await prepare('T-other');
  assert.ok(other?.keys.includes(key), '其他会话线程仍应选中该记忆');
});

test('旧客户端兼容：未声明 delivery=2 不返回 claim/pending，ready 仍随 items 投递', async () => {
  await fresh();
  addMemory('m-legacy', 'source-other', '旧客户端兼容测试');
  const r = await send('LEG', 'UserPromptSubmit', { turnId: 't1', text: '继续 #23 导出格式' });
  assert.equal(r.claim, undefined);
  assert.equal(r.pending, undefined);
  const short = await send('LEG', 'UserPromptSubmit', { turnId: 't2', text: '继续' });
  assert.equal(short.claim, undefined);
  assert.ok(short.items.length >= 1, '旧客户端仍从 items 拿到就绪候选');
});

test('HTTP：context 声明 sessionDelivery=2，observe 返回 claim，delivery 路由封存/释放', async () => {
  await fresh();
  addMemory('m-http', 'source-other', 'HTTP 投递测试');
  await prepare('H', 't-http');
  const call = (url: string, body?: unknown, token = 'one') =>
    fetch(base + '/open/v1/' + url, {
      headers: { authorization: 'Bearer ' + token },
      method: body ? 'POST' : 'GET',
      body: body ? JSON.stringify(body) : undefined,
    });
  const ctx = (await (await call('context?cwd=' + encodeURIComponent(cwd))).json()) as Record<string, unknown>;
  assert.equal(ctx.sessionProtocol, 1);
  assert.equal(ctx.sessionDelivery, 2);
  const claimRes = (await (await call('session/observe', input('H', 'PreToolUse', { delivery: 2, turnId: 't-http' }))).json()) as any;
  assert.ok(claimRes.claim);
  const released = await call('session/delivery', {
    host: 'codex', scope, cwd, threadId: 'H', epoch: 'initial', requestId: randomUUID(),
    delivery: 2, action: 'release', batchId: claimRes.claim.batchId, credential: claimRes.claim.credential,
  });
  assert.equal(released.status, 200);
  assert.equal(((await released.json()) as any).released, true);
  const again = (await (await call('session/observe', input('H', 'PreToolUse', { delivery: 2, turnId: 't-http' }))).json()) as any;
  assert.ok(again.claim);
  const sealed = await call('session/delivery', {
    host: 'codex', scope, cwd, threadId: 'H', epoch: 'initial', requestId: randomUUID(),
    delivery: 2, action: 'seal', batchId: again.claim.batchId, credential: again.claim.credential,
    keys: again.claim.items.map((x: { key: string }) => x.key),
  });
  assert.equal(sealed.status, 200);
  assert.equal(((await sealed.json()) as any).sealed, true);
  const bad = await call('session/delivery', { host: 'codex', scope, cwd });
  assert.equal(bad.status, 400);
});

test('迟到回执可确认 unknown 批次；PreToolUse 探测不记 unknown；delivery 路由可携带回执确认', async () => {
  await fresh();
  const key = addMemory('m-late', 'source-other', '迟到回执与确认测试');
  await prepare('R');
  const claim = await send('R', 'PreToolUse', { delivery: 2, turnId: 't1' });
  assert.ok(claim.claim);
  assert.equal(
    (await delivery('R', {
      action: 'seal', batchId: claim.claim.batchId, credential: claim.claim.credential, keys: [key],
    })).sealed,
    true,
  );
  const batchId = claim.claim.batchId;
  // PreToolUse 探测（无回执）不是边界，不把封存批次记 unknown
  await send('R', 'PreToolUse', { delivery: 2, turnId: 't1' });
  assert.equal(threadOf('R').batches?.find((b) => b.id === batchId)?.state, 'sealed');
  // 其它事件（边界）无回执 → unknown；随后迟到的回执仍可幂等确认并记已见
  await send('R', 'Stop', { turnId: 't1', text: '完成', delivery: 2 });
  assert.equal(threadOf('R').batches?.find((b) => b.id === batchId)?.state, 'unknown');
  assert.ok(threadOf('R').history.some((h) => h.kind === 'unknown' && h.batchId === batchId));
  await send('R', 'Stop', {
    turnId: 't2', text: '再次完成', delivery: 2,
    receipts: [{ credential: claim.claim.credential, keys: [key] }],
  });
  const t = threadOf('R');
  assert.equal(t.batches?.find((b) => b.id === batchId)?.state, 'confirmed');
  assert.ok(t.seen.includes(key));
  assert.equal(t.history.filter((h) => h.kind === 'receipt' && h.batchId === batchId).length, 1);

  // 回执随 delivery 路由（release）一并确认
  const key2 = addMemory('m-late-2', 'source-other', '路由携带回执测试');
  await prepare('R2');
  const c2 = await send('R2', 'PreToolUse', { delivery: 2, turnId: 't1' });
  assert.ok(c2.claim);
  assert.equal(
    (await delivery('R2', {
      action: 'seal', batchId: c2.claim.batchId, credential: c2.claim.credential, keys: [key2],
    })).sealed,
    true,
  );
  const rel = await delivery('R2', {
    action: 'release', batchId: c2.claim.batchId, credential: c2.claim.credential,
    receipts: [{ credential: c2.claim.credential, keys: [key2] }],
  });
  assert.equal(rel.released, false);
  const t2 = threadOf('R2');
  assert.equal(t2.batches?.find((b) => b.id === c2.claim.batchId)?.state, 'confirmed');
  assert.ok(t2.seen.includes(key2));
});

test('already-seen 释放记已见并关闭批次；unlink 与已领取批次均使旧批失效；旧客户端不重投封存/未知键', async () => {
  await fresh();
  const k1 = addMemory('m-as', 'source-other', '已选入释放测试');
  await prepare('A1');
  const c1 = await send('A1', 'PreToolUse', { delivery: 2, turnId: 't1' });
  assert.ok(c1.claim);
  const rel = await delivery('A1', {
    action: 'release', batchId: c1.claim.batchId, credential: c1.claim.credential,
    reason: 'already-seen', keys: [k1],
  });
  assert.equal(rel.released, false);
  const a1 = threadOf('A1');
  assert.equal(a1.batches?.find((b) => b.id === c1.claim.batchId)?.state, 'invalid');
  assert.equal(a1.batches?.find((b) => b.id === c1.claim.batchId)?.reason, 'client-seen');
  assert.ok(a1.seen.includes(k1));

  // unlink（MCP 路径）使未封存批次失效
  await fresh();
  addMemory('m-unlink', 'source-other', '解绑失效测试');
  const b = await prepare('U');
  assert.equal(threadOf('U').batches?.find((x) => x.id === b?.id)?.state, 'pending');
  assert.equal(await api.unlinkThreads(scope, 'one', 'evt_23', ['U']), 1);
  assert.equal(threadOf('U').batches?.find((x) => x.id === b?.id)?.state, 'invalid');
  assert.equal((await send('U', 'PreToolUse', { delivery: 2 })).claim, undefined);

  // 已领取（claimed）批次被新实质输入/中断失效，旧凭据无法封存
  await fresh();
  addMemory('m-claimed', 'source-other', '已领取失效测试');
  await prepare('I');
  const c2 = await send('I', 'PreToolUse', { delivery: 2, turnId: 't1' });
  assert.ok(c2.claim);
  await send('I', 'Interrupt', { turnId: 't1', delivery: 2 });
  assert.equal(threadOf('I').batches?.at(-1)?.state, 'invalid');
  assert.equal(
    (await delivery('I', {
      action: 'seal', batchId: c2.claim.batchId, credential: c2.claim.credential, keys: [threadOf('I').batches?.at(-1)?.keys[0]!],
    })).sealed,
    false,
  );

  // 旧客户端（无 delivery=2）不得再次拿到 unknown 批次的已封存键
  await fresh();
  const ku = addMemory('m-unknown', 'source-other', '旧客户端防重测试');
  await prepare('LG');
  const c3 = await send('LG', 'PreToolUse', { delivery: 2, turnId: 't1' });
  assert.ok(c3.claim);
  assert.equal(
    (await delivery('LG', {
      action: 'seal', batchId: c3.claim.batchId, credential: c3.claim.credential, keys: [ku],
    })).sealed,
    true,
  );
  await send('LG', 'Stop', { turnId: 't1', text: '完成', delivery: 2 });
  assert.equal(threadOf('LG').batches?.at(-1)?.state, 'unknown');
  const legacy = await send('LG', 'SessionStart', { source: 'resume' });
  assert.ok(!legacy.items.some((it) => it.key === ku), '旧客户端 resume 不得再拿到已封存/未知键');
});

test('简短输入与 SessionStart(resume) 也能领取就绪批次（并封存确认）', async () => {
  await fresh();
  const key = addMemory('m-short', 'source-other', '简短输入与恢复领取测试');
  await prepare('SP');
  assert.equal(threadOf('SP').batches?.at(-1)?.state, 'pending');
  const short = await send('SP', 'UserPromptSubmit', { turnId: 't2', text: '继续', delivery: 2 });
  assert.ok(short.claim, '简短输入应领取就绪批次');
  assert.equal(short.claim.items?.[0]?.key, key);
  assert.equal(threadOf('SP').batches?.at(-1)?.state, 'claimed');
  assert.equal(
    (await delivery('SP', {
      action: 'seal', batchId: short.claim.batchId, credential: short.claim.credential, keys: [key],
    })).sealed,
    true,
  );
  const receipt = { credential: short.claim.credential, keys: [key] };
  await send('SP', 'Stop', { turnId: 't2', text: '完成', delivery: 2, receipts: [receipt] });
  assert.ok(threadOf('SP').seen.includes(key));

  await fresh();
  const key2 = addMemory('m-resume', 'source-other', '恢复领取测试');
  await prepare('RS');
  const resume = await send('RS', 'SessionStart', { source: 'resume', delivery: 2 });
  assert.ok(resume.claim, 'SessionStart(resume) 应领取就绪批次');
  assert.equal(resume.claim.items?.[0]?.key, key2);
  assert.ok(!resume.items.some((it) => it.key === key2), '同一键不得同时在 legacy items 与 claim 中出现');
  assert.equal(
    (await delivery('RS', {
      action: 'seal', batchId: resume.claim.batchId, credential: resume.claim.credential, keys: [key2],
    })).sealed,
    true,
  );
});

test('非主轮次 Stop 拒绝领取；重复事件回带 pending；compact/clear/撤权使未封存批失效', async () => {
  await fresh();
  const key = addMemory('m-guard', 'source-other', '主轮次与失效补充测试');
  await prepare('M', 'turn-latest');
  // 构造一个非当前轮次的旧 turn：Stop 指向它不得领取
  transaction(scope, (d) => {
    const t = d.threads.find((x) => x.threadId === 'M')!;
    t.turns.push({ id: 'turn-old', seq: 0, time: Date.now() });
  });
  const stale = await send('M', 'Stop', { turnId: 'turn-old', text: '旧轮次', delivery: 2, canContinue: true });
  assert.equal(stale.claim, undefined);
  assert.equal(threadOf('M').batches?.at(-1)?.state, 'pending');
  // 重复 turnId 的 prompt 不推进状态，但回带当前 pending（不误清客户端的探测窗口）
  const dup = await send('M', 'UserPromptSubmit', { turnId: 'turn-latest', text: '继续 #23 导出格式', delivery: 2 });
  assert.equal(dup.pending, true);
  assert.equal(threadOf('M').batches?.at(-1)?.state, 'pending');

  // compact 换代
  const b1 = await prepare('C1');
  await send('C1', 'SessionStart', { source: 'compact', epoch: 'epoch-2', delivery: 2 });
  assert.equal(threadOf('C1').batches?.find((x) => x.id === b1?.id)?.state, 'invalid');
  assert.equal((await send('C1', 'PreToolUse', { delivery: 2, epoch: 'epoch-2' })).claim, undefined);
  // clear（wipe 直接清空状态，批次随之移除或失效）
  const b2 = await prepare('C2');
  await send('C2', 'SessionStart', { source: 'clear', epoch: 'epoch-clear', delivery: 2 });
  const cleared = threadOf('C2').batches?.find((x) => x.id === b2?.id);
  assert.ok(!cleared || cleared.state === 'invalid');
  assert.equal((await send('C2', 'PreToolUse', { delivery: 2, epoch: 'epoch-clear' })).claim, undefined);
  // 撤权 / 授权重置（consent 变化清空线程）
  await prepare('C3');
  assert.ok(threadOf('C3').batches?.at(-1));
  await api.consent(a, { retain: true, model: true, organize: false });
  assert.equal(threadOf('C3'), undefined);
  assert.equal((await send('C3', 'PreToolUse', { delivery: 2 })).claim, undefined);
  await api.consent(a, policy);
  assert.ok(key.length > 0);
});

test('批次淘汰优先丢终态，保留 sealed/unknown 等待迟到回执；RECEIPT_GRACE 兜底记 unknown', async () => {
  await fresh();
  const key = addMemory('m-prune', 'source-other', '淘汰与兜底测试');
  await prepare('P');
  const claim = await send('P', 'PreToolUse', { delivery: 2, turnId: 't1' });
  assert.ok(claim.claim);
  assert.equal(
    (await delivery('P', {
      action: 'seal', batchId: claim.claim.batchId, credential: claim.claim.credential, keys: [key],
    })).sealed,
    true,
  );
  // 人为追加超过上限的 invalid 批次：sealed 不得被挤出
  transaction(scope, (d) => {
    const t = d.threads.find((x) => x.threadId === 'P')!;
    for (let i = 0; i < 12; i++)
      t.batches!.unshift({ id: 'old-invalid-' + i, created: 1, epoch: t.epoch, revision: 0, seq: 0, keys: ['k' + i], state: 'invalid', reason: 'test' });
    t.batches = t.batches.slice(0, 20);
  });
  // 一次事件触发 prune（accept 内）
  await send('P', 'PreToolUse', { delivery: 2, turnId: 't1' });
  const t = threadOf('P');
  assert.ok(t.batches?.some((b) => b.id === claim.claim.batchId && b.state === 'sealed'), 'sealed 批次应保留');
  assert.ok((t.batches?.length ?? 0) <= 8, '终态批次应被淘汰到上限内');
  // 迟到回执仍能确认被保留的 sealed 批次
  await send('P', 'Stop', {
    turnId: 't1', text: '完成', delivery: 2,
    receipts: [{ credential: claim.claim.credential, keys: [key] }],
  });
  assert.equal(threadOf('P').batches?.find((b) => b.id === claim.claim.batchId)?.state, 'confirmed');
  assert.ok(threadOf('P').seen.includes(key));

  // RECEIPT_GRACE：超过时限的 sealed 在任意事件（含 PreToolUse）结算时记 unknown
  await fresh();
  const key2 = addMemory('m-grace', 'source-other', '超时兜底测试');
  await prepare('G');
  const c2 = await send('G', 'PreToolUse', { delivery: 2, turnId: 't1' });
  assert.ok(c2.claim);
  assert.equal(
    (await delivery('G', {
      action: 'seal', batchId: c2.claim.batchId, credential: c2.claim.credential, keys: [key2],
    })).sealed,
    true,
  );
  transaction(scope, (d) => {
    const gt = d.threads.find((x) => x.threadId === 'G')!;
    gt.batches!.find((b) => b.id === c2.claim!.batchId)!.sealed!.at = Date.now() - 31 * 60_000;
  });
  await send('G', 'PreToolUse', { delivery: 2, turnId: 't1' });
  assert.equal(threadOf('G').batches?.find((b) => b.id === c2.claim!.batchId)?.state, 'unknown');
});

test('压缩换代后已送事实保留（同键不重投）；新版本才有新资格；Stop 封存遇轮次推进释放回待领取；unknown 淘汰记已见；PreToolUse 不触发后台调度', async () => {
  await fresh();
  const key = addMemory('m-epoch', 'source-other', '压缩换代重新投递测试');
  await prepare('E');
  const c1 = await send('E', 'PreToolUse', { delivery: 2, turnId: 't1' });
  assert.ok(c1.claim);
  assert.equal(
    (await delivery('E', {
      action: 'seal', batchId: c1.claim.batchId, credential: c1.claim.credential, keys: [key],
    })).sealed,
    true,
  );
  await send('E', 'Stop', {
    turnId: 't1', text: '完成', delivery: 2,
    receipts: [{ credential: c1.claim.credential, keys: [key] }],
  });
  assert.ok(threadOf('E').seen.includes(key));
  // 事件 #28：已交付记录跨 epoch 保留（压缩 / 恢复不清空），同一版本不再发布
  await send('E', 'SessionStart', { source: 'compact', epoch: 'epoch-2', delivery: 2 });
  assert.ok(threadOf('E').seen.includes(key), '压缩不清空已送记录');
  const pendingFor = (k: string) => (threadOf('E').batches ?? []).some((b) => b.state === 'pending' && b.keys.includes(k));
  await send('E', 'UserPromptSubmit', { turnId: 't2', text: '继续 #23 导出格式', delivery: 2, epoch: 'epoch-2' });
  assert.equal(pendingFor(key), false, '新 epoch 下同一版本不得重新发布');
  // 新证据形成新版本 → 新资格
  transaction(scope, (d) => {
    const m = d.memories.find((x) => x.id === 'm-epoch')!;
    m.version += 1;
    m.updatedAt = Date.now();
  });
  await send('E', 'UserPromptSubmit', { turnId: 't3', text: '继续 #23 导出格式', delivery: 2, epoch: 'epoch-2' });
  assert.equal(pendingFor(hash('m-epoch', 2)), true, '新版本形成新键后才有投递资格');

  // Stop 封存前轮次被简短输入推进：释放领取回 pending，下一入口可再领取
  await fresh();
  const key2 = addMemory('m-turn', 'source-other', '轮次不可用释放测试');
  await prepare('TU', 't1');
  const stopClaim = await send('TU', 'Stop', { turnId: 't1', text: '准备结束', delivery: 2, canContinue: true });
  assert.ok(stopClaim.claim);
  await send('TU', 'UserPromptSubmit', { turnId: 't2', text: '继续', delivery: 2 });
  const lateSeal = await delivery('TU', {
    action: 'seal', batchId: stopClaim.claim.batchId, credential: stopClaim.claim.credential, keys: [key2],
  });
  assert.equal(lateSeal.sealed, false);
  const tu = threadOf('TU');
  assert.equal(tu.batches?.at(-1)?.state, 'pending');
  assert.equal(tu.batches?.at(-1)?.reason, 'turn-unavailable');
  const retry = await send('TU', 'PreToolUse', { delivery: 2, turnId: 't2' });
  assert.ok(retry.claim, '释放后的批次应可被下一入口领取');

  // unknown 批次被淘汰时记已见（防重不补发）
  await fresh();
  addMemory('m-prune-unknown', 'source-other', 'unknown 淘汰测试');
  await prepare('P2');
  transaction(scope, (d) => {
    const t = d.threads.find((x) => x.threadId === 'P2')!;
    t.ready = [];
    t.batches = [];
    for (let i = 0; i < 10; i++)
      t.batches.push({
        id: 'u-' + i, created: i, epoch: t.epoch, revision: t.revision, seq: 0,
        keys: ['ku-' + i], state: 'unknown', reason: 'missing-receipt',
        sealed: { at: Date.now(), keys: ['ku-' + i], credential: 'cred-' + i, entry: 'PreToolUse', requestId: 'r-' + i },
      });
  });
  await send('P2', 'PreToolUse', { delivery: 2, turnId: 't1' });
  const p2 = threadOf('P2');
  assert.ok((p2.batches?.length ?? 0) <= 8);
  assert.ok(p2.seen.includes('ku-0') && p2.seen.includes('ku-1'), '淘汰的 unknown 键应记已见');
  assert.ok(!p2.batches?.some((b) => b.id === 'u-0'));

  // PreToolUse 只取已就绪结果：不触发后台场景判断/筛选调度
  await fresh();
  addMemory('m-bg', 'source-other', '工具前不触发后台调度测试');
  const promptReq = api.receive(a, input('BG', 'UserPromptSubmit', { turnId: 't1', text: '继续 #23 导出格式', delivery: 2 }), deps);
  const pr = await promptReq;
  assert.ok(pr.background, '实质输入应触发后台场景判断');
  const pre = await api.receive(a, input('BG', 'PreToolUse', { delivery: 2, turnId: 't1' }), deps);
  assert.equal(pre.background, undefined, 'PreToolUse 不得触发后台调度');
  await pr.background?.();
});
