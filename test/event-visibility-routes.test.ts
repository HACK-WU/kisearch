/**
 * event-visibility-routes.test.ts —— 可见性相关入口的路由层登记（REQ-20261207-001）
 *
 * 运行：env -u NODE_OPTIONS -u BASH_ENV npx jiti test/event-visibility-routes.test.ts
 *
 * 为什么单独守路由层：本仓踩过多次「路由写好了但没登记 → 404 而不是 403 / 200」，
 * 而 404 看起来像"接口不存在"，排查方向会被带偏。这里只断言**登记情况**，
 * 不重复验证业务语义（那些在 event-visibility-override.test.ts）。
 *
 * 覆盖：
 *   ① `PATCH /governance/events/:id/members`（行内改档）已登记为写操作
 *   ② `DELETE /governance/events/:id`（含 dryRun）已登记
 *   ③ `POST /governance/events/:id/refs/upload`（可见性上传）已登记
 *   ④ 未登记的路由仍返回 unknown（反向锁：证明 ①~③ 的断言不是因为"任何路径都通"）
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { matchRoute } from '../src/lib/auth/route-permissions.js';

/** 取某路由的登记结果（kind + capability），便于逐条断言 */
function routeOf(method: string, path: string): { kind: string; capability?: string } {
  const m = matchRoute(method, path) as { kind: string; capability?: string };
  return { kind: m.kind, ...(m.capability ? { capability: m.capability } : {}) };
}

describe('① 行内改档路由已登记', () => {
  it('PATCH /governance/events/:id/members → 写操作', () => {
    const r = routeOf('PATCH', '/governance/events/evt_abc/members');
    assert.notEqual(r.kind, 'unknown', '漏登记会让行内改档直接 404');
    assert.equal(r.kind, 'permission');
    assert.equal(r.capability, 'knowledge.write', '改档是写操作');
  });

  it('同路径的 POST / DELETE 仍各自登记（没被 PATCH 抢掉）', () => {
    assert.equal(routeOf('POST', '/governance/events/evt_abc/members').kind, 'permission');
    assert.equal(routeOf('DELETE', '/governance/events/evt_abc/members').kind, 'permission');
  });
});

describe('② 删除事件路由已登记', () => {
  it('DELETE /governance/events/:id → 写操作（dryRun 走同一路由，不改权限）', () => {
    const r = routeOf('DELETE', '/governance/events/evt_abc');
    assert.equal(r.kind, 'permission');
    assert.equal(r.capability, 'knowledge.write', '预览也要写权限：避免只读会话探测文档结构');
  });
});

describe('③ 参考上传路由已登记', () => {
  it('POST /governance/events/:id/refs/upload → 写操作', () => {
    const r = routeOf('POST', '/governance/events/evt_abc/refs/upload');
    assert.equal(r.kind, 'permission');
    assert.equal(r.capability, 'knowledge.write');
  });
});

describe('④ 反向锁：未登记的路径仍是 unknown', () => {
  it('随便编一个子路径不会被当成已登记', () => {
    assert.equal(routeOf('PATCH', '/governance/events/evt_abc/members/nested').kind, 'unknown');
    assert.equal(routeOf('PUT', '/governance/events/evt_abc/members').kind, 'unknown');
    assert.equal(routeOf('PATCH', '/governance/events/evt_abc/unknown-thing').kind, 'unknown');
  });
});
