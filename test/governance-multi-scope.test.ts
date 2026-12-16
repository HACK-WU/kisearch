/**
 * governance-multi-scope.test.ts —— 治理读路径的显式多库（scopes=，只读）
 *
 * 运行：env -u NODE_OPTIONS -u BASH_ENV npx jiti test/governance-multi-scope.test.ts
 *
 * 覆盖：
 *   ① `scopes=a,b,c` 复用聚合字段（members / buckets / multi），保序、不全局截断；
 *   ② 每库各取 limit，hasMore 反映任一库截断；
 *   ③ typeName 按类型名跨库筛选；
 *   ④ event-types / counts / events.running / events/:id 的多库支持；
 *   ⑤ scope + scopes 冲突、空/非法/视图名、逐库鉴权、12 上限；
 *   ⑥ 旧契约 `scope=a,b` 仍 400 SCOPE_MULTI_UNSUPPORTED。
 */

import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';

import { registerTestScope, cleanupTestConfig } from './test-config.js';
import { initScope } from '../src/lib/store.js';
import { getKbDir } from '../src/lib/scope.js';
import { loadConfig } from '../src/lib/config.js';
import { createView, deleteView } from '../src/lib/scope-view.js';
import { createEventWithBinding } from '../src/lib/events/event-service.js';
import { resolveGovernanceTargets } from '../src/lib/governance-scope.js';
import { handleGovernanceRoutes } from '../src/lib/governance-http.js';

const stamp = Date.now();
const A = `gms-a-${stamp}`;
const B = `gms-b-${stamp}`;
const C = `gms-c-${stamp}`;
const VIEW = `gms-view-${stamp}`;

let evtA1 = '';
let evtA2 = '';
let evtB1 = '';

async function startServer(authScopes: string[] | null): Promise<{ base: string; close: () => Promise<void> }> {
  const server = http.createServer((req, res) => {
    void handleGovernanceRoutes(req, res, new URL(req.url ?? '/', 'http://127.0.0.1'), { authScopes })
      .then((handled) => {
        if (!handled) { res.writeHead(404); res.end(); }
      });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const { port } = server.address() as AddressInfo;
  return {
    base: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

async function getJson(base: string, path: string): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await fetch(`${base}${path}`);
  return { status: res.status, body: await res.json() as Record<string, unknown> };
}

function q(params: Record<string, string>): string {
  return new URLSearchParams(params).toString();
}

after(async () => {
  try { deleteView(loadConfig(), VIEW); } catch { /* 可能没建 */ }
  for (const s of [A, B, C]) {
    const dir = getKbDir(s);
    if (fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
  }
  cleanupTestConfig();
});

describe('治理读路径显式多库（scopes=）', { timeout: 120_000 }, () => {
  it('准备：三个库（A 两条 / B 一条 / C 空）+ 一个视图', async () => {
    for (const s of [A, B, C]) {
      registerTestScope(s);
      initScope(s);
    }
    evtA1 = (await createEventWithBinding(A, { title: 'A bug 事件', typeId: 'et_1' })).event.id;
    evtA2 = (await createEventWithBinding(A, { title: 'A 性能事件', typeId: 'et_2' })).event.id;
    evtB1 = (await createEventWithBinding(B, { title: 'B bug 事件', typeId: 'et_1' })).event.id;
    createView(loadConfig(), VIEW, [A, B]);
  });

  it('events：members 保序、buckets 完整（含 0 条库）、事件带 scope、无 view', async () => {
    const started = await startServer(null);
    try {
      const { status, body } = await getJson(started.base, `/api/governance/events?${q({
        scopes: `${A},${B},${C}`, status: 'all', limit: '100', includePinned: '1',
      })}`);
      assert.equal(status, 200);
      assert.equal(body.ok, true);
      assert.equal(body.multi, true);
      assert.equal(body.view, undefined, '显式多库不得伪装成命名视图');
      assert.deepEqual(body.members, [A, B, C]);
      assert.equal(body.total, 3);
      assert.equal(body.hasMore, false);
      const buckets = body.buckets as Array<{ scope: string; total: number }>;
      assert.deepEqual(buckets.map((b) => [b.scope, b.total]), [[A, 2], [B, 1], [C, 0]]);
      const events = body.events as Array<{ scope: string; id: string }>;
      assert.deepEqual(events.map((e) => e.scope), [A, A, B], '保持成员顺序，不跨库全局重排');
      assert.deepEqual(events.map((e) => e.id), [evtA2, evtA1, evtB1]);
    } finally {
      await started.close();
    }
  });

  it('events：成员顺序按请求顺序（B 在前）；每库各取 limit、hasMore 取任一库截断', async () => {
    const started = await startServer(null);
    try {
      const ordered = await getJson(started.base, `/api/governance/events?${q({
        scopes: `${B},${A}`, status: 'all', limit: '100', includePinned: '1',
      })}`);
      assert.deepEqual(ordered.body.members, [B, A]);
      assert.deepEqual((ordered.body.events as Array<{ scope: string }>).map((e) => e.scope), [B, A, A]);

      const limited = await getJson(started.base, `/api/governance/events?${q({
        scopes: `${A},${B}`, status: 'all', limit: '1', includePinned: '1',
      })}`);
      const evs = limited.body.events as Array<{ scope: string }>;
      assert.deepEqual(evs.map((e) => e.scope), [A, B], '每库各取 1 条，B 不能被 A 挤掉');
      assert.equal(limited.body.total, 3, 'total 仍是全量合计');
      assert.equal(limited.body.hasMore, true, '任一库 total > 返回条数 → hasMore');
    } finally {
      await started.close();
    }
  });

  it('events：typeName 按类型名跨库匹配；无同名类型返回空', async () => {
    const started = await startServer(null);
    try {
      const perf = await getJson(started.base, `/api/governance/events?${q({
        scopes: `${A},${B}`, status: 'all', typeName: '性能优化', includePinned: '1',
      })}`);
      assert.equal(perf.status, 200);
      assert.deepEqual((perf.body.events as Array<{ id: string }>).map((e) => e.id), [evtA2]);
      assert.deepEqual((perf.body.buckets as Array<{ scope: string; total: number }>).map((b) => b.total), [1, 0]);

      const missing = await getJson(started.base, `/api/governance/events?${q({
        scopes: `${A},${B}`, status: 'all', typeName: '不存在的类型', includePinned: '1',
      })}`);
      assert.equal(missing.status, 200);
      assert.deepEqual(missing.body.events, []);
      assert.equal(missing.body.total, 0);
    } finally {
      await started.close();
    }
  });

  it('event-types / counts / running / detail 均支持 scopes', async () => {
    const started = await startServer(null);
    try {
      const types = await getJson(started.base, `/api/governance/event-types?${q({ scopes: `${A},${B}` })}`);
      assert.equal(types.status, 200);
      assert.equal(types.body.multi, true);
      assert.deepEqual(types.body.members, [A, B]);
      const list = types.body.types as Array<{ id: string; scope: string; typeKey: string }>;
      assert.equal(list.some((t) => t.scope === A && t.typeKey === `${A}:et_1`), true);
      assert.equal(list.some((t) => t.scope === B && t.typeKey === `${B}:et_1`), true);

      const counts = await getJson(started.base, `/api/governance/counts?${q({ scopes: `${A},${B},${C}` })}`);
      assert.equal(counts.status, 200);
      assert.equal(counts.body.multi, true);
      assert.equal(counts.body.eventsOpen, 3);
      assert.equal((counts.body.buckets as unknown[]).length, 3);

      const running = await getJson(started.base, `/api/governance/events/running?${q({ scopes: `${A},${B}` })}`);
      assert.equal(running.status, 200);
      assert.equal(running.body.multi, true);
      assert.deepEqual(running.body.ids, []);

      const detail = await getJson(started.base, `/api/governance/events/${evtA2}?${q({ scopes: `${A},${B}` })}`);
      assert.equal(detail.status, 200);
      assert.equal(detail.body.multi, true);
      assert.equal(detail.body.scope, A, 'scope 回填事件所属库');
      assert.equal((detail.body.event as { id: string }).id, evtA2);
    } finally {
      await started.close();
    }
  });

  it('参数/鉴权错误：scope+scopes 冲突、空/非法/视图名、逐库鉴权、旧 scope=a,b 仍 400', async () => {
    const started = await startServer(null);
    try {
      const conflict = await getJson(started.base, `/api/governance/events?${q({
        scope: A, scopes: `${A},${B}`,
      })}`);
      assert.equal(conflict.status, 400);
      assert.equal(conflict.body.code, 'SCOPE_PARAM_CONFLICT');

      const empty = await getJson(started.base, `/api/governance/events?${q({ scopes: ' , , ' })}`);
      assert.equal(empty.status, 400);
      assert.equal(empty.body.code, 'SCOPE_SELECTION_INVALID');

      const badName = await getJson(started.base, `/api/governance/events?${q({ scopes: `${A},../etc` })}`);
      assert.equal(badName.status, 400);
      assert.equal(badName.body.code, 'SCOPE_SELECTION_INVALID');

      const viewName = await getJson(started.base, `/api/governance/events?${q({ scopes: VIEW })}`);
      assert.equal(viewName.status, 400);
      assert.equal(viewName.body.code, 'SCOPE_SELECTION_INVALID');

      const legacy = await getJson(started.base, `/api/governance/events?${q({ scope: `${A},${B}` })}`);
      assert.equal(legacy.status, 400);
      assert.equal(legacy.body.code, 'SCOPE_MULTI_UNSUPPORTED');
    } finally {
      await started.close();
    }

    const restricted = await startServer([A]);
    try {
      const denied = await getJson(restricted.base, `/api/governance/events?${q({ scopes: `${A},${B}` })}`);
      assert.equal(denied.status, 403);
      assert.equal(denied.body.code, 'FORBIDDEN_SCOPE');
      assert.deepEqual((denied.body.details as { scopes?: string[] }).scopes, [B]);
    } finally {
      await restricted.close();
    }
  });

  it('12 成员上限：保序截断 + skipped/truncated', () => {
    const names = Array.from({ length: 13 }, (_, i) => `gms-cap-${i}`);
    const targets = resolveGovernanceTargets(loadConfig(), undefined, {
      authScopes: null,
      scopesParam: names.join(','),
    });
    assert.equal(targets.multi, true);
    assert.equal(targets.view, null);
    assert.equal(targets.members.length, 12);
    assert.deepEqual(targets.members, names.slice(0, 12));
    assert.equal(targets.truncated, true);
    assert.deepEqual(targets.skipped.map((s) => s.scope), [names[12]]);
  });

  it('scopeMode=strict：未注册库进 skipped（不计入 truncated）；全部未注册报 SCOPE_SELECTION_INVALID', () => {
    const cfg = loadConfig();
    const strictCfg = { ...cfg, scopeMode: 'strict' as const, scopes: { [A]: {} } };
    const partial = resolveGovernanceTargets(strictCfg, undefined, {
      authScopes: null,
      scopesParam: `${A},${B}`,
    });
    assert.deepEqual(partial.members, [A]);
    assert.deepEqual(partial.skipped.map((s) => s.scope), [B]);
    assert.equal(partial.truncated, false, 'strict 跳过的未注册库不算超上限截断');
    assert.throws(
      () => resolveGovernanceTargets(strictCfg, undefined, {
        authScopes: null,
        scopesParam: `${B},${C}`,
      }),
      (err: unknown) => (err as { code?: string }).code === 'SCOPE_SELECTION_INVALID',
    );
  });
});
