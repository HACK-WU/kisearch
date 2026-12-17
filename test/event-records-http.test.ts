/**
 * event-records-http.test.ts —— HTTP 详情透出与 Issue 删除接口（REQ-20261215-003 · S-03）
 *
 * 运行：env -u NODE_OPTIONS -u BASH_ENV npx jiti test/event-records-http.test.ts
 *
 * 覆盖：路由权限登记 / GET 详情 commits + issues 形状（含空值与归一）/
 *       DELETE Issue 成功 + 不存在 + 只读库拒绝 / 事件不存在
 */

import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';

import { registerTestScope, cleanupTestConfig } from './test-config.js';
import { initScope } from '../src/lib/store.js';
import { getKbDir } from '../src/lib/scope.js';
import { createEvent } from '../src/lib/events/event-service.js';
import { appendCommitRecord } from '../src/lib/events/commits-store.js';
import { reportIssue, updateIssue } from '../src/lib/events/issues-store.js';
import { matchRoute } from '../src/lib/auth/route-permissions.js';
import { handleGovernanceRoutes } from '../src/lib/governance-http.js';
import { setScopeReadonlyInConfigFile } from '../src/lib/config.js';

const scope = `event-records-http-${Date.now()}`;

let server: http.Server;
let base = '';

async function getDetail(eventId: string): Promise<{ status: number; body: Record<string, any> }> {
  const res = await fetch(`${base}/api/governance/events/${encodeURIComponent(eventId)}?scope=${encodeURIComponent(scope)}`);
  return { status: res.status, body: await res.json() as Record<string, any> };
}

async function deleteIssueHttp(eventId: string, issueId: string): Promise<{ status: number; body: Record<string, any> }> {
  const res = await fetch(
    `${base}/api/governance/events/${encodeURIComponent(eventId)}/issues/${encodeURIComponent(issueId)}?scope=${encodeURIComponent(scope)}`,
    { method: 'DELETE' },
  );
  return { status: res.status, body: await res.json() as Record<string, any> };
}

async function deleteCommitHttp(eventId: string, commitId: string): Promise<{ status: number; body: Record<string, any> }> {
  const res = await fetch(
    `${base}/api/governance/events/${encodeURIComponent(eventId)}/commits/${encodeURIComponent(commitId)}?scope=${encodeURIComponent(scope)}`,
    { method: 'DELETE' },
  );
  return { status: res.status, body: await res.json() as Record<string, any> };
}

async function clearCommitsHttp(eventId: string): Promise<{ status: number; body: Record<string, any> }> {
  const res = await fetch(
    `${base}/api/governance/events/${encodeURIComponent(eventId)}/commits?scope=${encodeURIComponent(scope)}`,
    { method: 'DELETE' },
  );
  return { status: res.status, body: await res.json() as Record<string, any> };
}

before(async () => {
  registerTestScope(scope);
  initScope(scope);
  server = http.createServer((req, res) => {
    void handleGovernanceRoutes(req, res, new URL(req.url ?? '/', 'http://127.0.0.1'), { authScopes: null })
      .then((handled) => {
        if (!handled) { res.writeHead(404); res.end(); }
      });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const { port } = server.address() as AddressInfo;
  base = `http://127.0.0.1:${port}`;
});

after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  const kbDir = getKbDir(scope);
  if (fs.existsSync(kbDir)) fs.rmSync(kbDir, { recursive: true, force: true });
  cleanupTestConfig();
});

describe('① 路由权限登记', () => {
  it('DELETE /governance/events/:id/issues/:issueId → permission + knowledge.write', () => {
    const m = matchRoute('DELETE', '/governance/events/evt_1/issues/iss_1');
    assert.equal(m.kind, 'permission');
    assert.equal(m.capability, 'knowledge.write');
  });

  it('DELETE /governance/events/:id/commits/:commitId 与 /commits → permission + knowledge.write', () => {
    const one = matchRoute('DELETE', '/governance/events/evt_1/commits/cmt_1');
    assert.equal(one.kind, 'permission');
    assert.equal(one.capability, 'knowledge.write');
    const all = matchRoute('DELETE', '/governance/events/evt_1/commits');
    assert.equal(all.kind, 'permission');
    assert.equal(all.capability, 'knowledge.write');
  });
});

describe('② GET 详情透出 commits / issues', () => {
  it('无记录时两个键恒在（空 origin / 空数组）；有记录时形状与归一正确', async () => {
    const ev = await createEvent(scope, { title: 'HTTP 详情', typeId: 'et_1' });
    const empty = await getDetail(ev.id);
    assert.equal(empty.status, 200);
    assert.deepEqual(empty.body.commits, { origin: '', branch: '', items: [] });
    assert.deepEqual(empty.body.issues, []);

    await appendCommitRecord(scope, ev.id, {
      branch: 'feat/x', origin: 'https://git.example.com/a.git',
      hash: 'abcdef1234567890abcdef1234567890abcdef12', description: 'feat: x',
      committedAt: '2026-12-15T10:30:00+08:00',
    });
    const full = await reportIssue(scope, ev.id, {
      description: '完整 Issue',
      severity: 'P0',
      blocking: true,
      file: 'src/lib/events/commits-store.ts:12',
      codeBlock: 'const a = 1',
      codeLanguage: 'typescript',
      consequence: '后果',
      fixSuggestion: '建议',
    });
    const bare = await reportIssue(scope, ev.id, { description: '只有描述', severity: 'P2', blocking: false });
    const rejected = await reportIssue(scope, ev.id, { description: '被拒的 Issue', severity: 'P1', blocking: true });
    await updateIssue(scope, ev.id, rejected.id, { status: 'rejected', rejectReason: '不成立' });

    const { body } = await getDetail(ev.id);
    assert.equal(body.commits.origin, 'https://git.example.com/a.git');
    assert.equal(body.commits.branch, 'feat/x');
    assert.equal(body.commits.items.length, 1);
    assert.equal(body.commits.items[0].branch, 'feat/x');
    assert.equal(body.commits.items[0].hash, 'abcdef1234567890abcdef1234567890abcdef12');
    assert.equal(body.commits.items[0].description, 'feat: x');
    assert.equal(body.commits.items[0].committedAt, Date.parse('2026-12-15T10:30:00+08:00'));
    assert.equal(typeof body.commits.items[0].reportedAt, 'number');

    assert.equal(body.issues.length, 3);
    const fullItem = body.issues.find((x: any) => x.id === full.id);
    assert.equal(fullItem.file, 'src/lib/events/commits-store.ts:12');
    assert.equal(fullItem.codeBlock, 'const a = 1');
    assert.equal(fullItem.codeLanguage, 'typescript');
    assert.equal(fullItem.consequence, '后果');
    assert.equal(fullItem.fixSuggestion, '建议');
    assert.equal(fullItem.severity, 'P0');
    assert.equal(fullItem.blocking, true);
    assert.equal(fullItem.status, 'open');
    assert.equal('rejectReason' in fullItem, false);

    const bareItem = body.issues.find((x: any) => x.id === bare.id);
    assert.equal('file' in bareItem, false);
    assert.equal(bareItem.codeBlock, '');
    assert.equal(bareItem.consequence, '');
    assert.equal(bareItem.fixSuggestion, '');
    assert.equal(bareItem.severity, 'P2');
    assert.equal(bareItem.blocking, false);
    assert.equal('codeLanguage' in bareItem, false);

    const rejItem = body.issues.find((x: any) => x.id === rejected.id);
    assert.equal(rejItem.status, 'rejected');
    assert.equal(rejItem.severity, 'P1');
    assert.equal(rejItem.blocking, true);
    assert.equal(rejItem.rejectReason, '不成立');
  });
});

describe('③ DELETE Issue', () => {
  it('删除成功 → 详情少一条；再删 / 不存在 → 404 EVENT_ISSUE_NOT_FOUND', async () => {
    const ev = await createEvent(scope, { title: 'HTTP 删除', typeId: 'et_1' });
    const a = await reportIssue(scope, ev.id, { description: 'A', severity: 'P1', blocking: true });
    const b = await reportIssue(scope, ev.id, { description: 'B', severity: 'P2', blocking: false });

    const ok = await deleteIssueHttp(ev.id, a.id);
    assert.equal(ok.status, 200);
    assert.equal(ok.body.ok, true);
    assert.equal(ok.body.scope, scope);
    assert.equal(ok.body.deletedId, a.id);

    const { body } = await getDetail(ev.id);
    assert.deepEqual(body.issues.map((x: any) => x.id), [b.id]);

    const again = await deleteIssueHttp(ev.id, a.id);
    assert.equal(again.status, 404);
    assert.equal(again.body.code, 'EVENT_ISSUE_NOT_FOUND');
  });

  it('事件不存在 → 404 EVENT_NOT_FOUND', async () => {
    const res = await deleteIssueHttp('evt_missing', 'iss_missing');
    assert.equal(res.status, 404);
    assert.equal(res.body.code, 'EVENT_NOT_FOUND');
  });

  it('只读库 → 409 SCOPE_READONLY（写锁门禁）', async () => {
    const ev = await createEvent(scope, { title: 'HTTP 只读库', typeId: 'et_1' });
    const issue = await reportIssue(scope, ev.id, { description: '只读库测试', severity: 'P1', blocking: true });

    const toggled = setScopeReadonlyInConfigFile(scope, true);
    assert.equal(toggled.ok, true);
    try {
      const res = await deleteIssueHttp(ev.id, issue.id);
      assert.equal(res.status, 409);
      assert.equal(res.body.code, 'SCOPE_READONLY');
    } finally {
      const restored = setScopeReadonlyInConfigFile(scope, false);
      assert.equal(restored.ok, true);
    }
  });
});

describe('④ DELETE 提交记录（单条 / 清空全部）', () => {
  it('删除单条成功 → 详情少一条；再删 / 不存在 → 404 EVENT_COMMIT_NOT_FOUND；事件不存在 → 404 EVENT_NOT_FOUND', async () => {
    const ev = await createEvent(scope, { title: 'HTTP 提交删除', typeId: 'et_1' });
    const a = await appendCommitRecord(scope, ev.id, {
      branch: 'feat/x', origin: 'https://git.example.com/a.git',
      hash: 'aaaaaa1111112222222222222222222222222222', description: 'A',
    });
    const b = await appendCommitRecord(scope, ev.id, {
      branch: 'feat/x', origin: 'https://git.example.com/a.git',
      hash: 'bbbbbb2222223333333333333333333333333333', description: 'B',
    });

    const ok = await deleteCommitHttp(ev.id, a.record.id);
    assert.equal(ok.status, 200);
    assert.equal(ok.body.ok, true);
    assert.equal(ok.body.deletedId, a.record.id);
    assert.equal(ok.body.remaining, 1);

    const { body } = await getDetail(ev.id);
    assert.deepEqual(body.commits.items.map((x: any) => x.id), [b.record.id]);

    const again = await deleteCommitHttp(ev.id, a.record.id);
    assert.equal(again.status, 404);
    assert.equal(again.body.code, 'EVENT_COMMIT_NOT_FOUND');

    const missingEvent = await deleteCommitHttp('evt_missing', 'cmt_1');
    assert.equal(missingEvent.status, 404);
    assert.equal(missingEvent.body.code, 'EVENT_NOT_FOUND');
  });

  it('清空全部 → 详情为空数组；重复清空幂等 cleared:0；事件不存在 → 404', async () => {
    const ev = await createEvent(scope, { title: 'HTTP 提交清空', typeId: 'et_1' });
    await appendCommitRecord(scope, ev.id, {
      branch: 'b', origin: 'https://git.example.com/a.git',
      hash: 'cccccc1111112222222222222222222222222222', description: 'C',
    });
    await appendCommitRecord(scope, ev.id, {
      branch: 'b', origin: 'https://git.example.com/a.git',
      hash: 'dddddd2222223333333333333333333333333333', description: 'D',
    });

    const out = await clearCommitsHttp(ev.id);
    assert.equal(out.status, 200);
    assert.equal(out.body.ok, true);
    assert.equal(out.body.cleared, 2);
    assert.equal(out.body.remaining, 0);

    const { body } = await getDetail(ev.id);
    assert.deepEqual(body.commits.items, []);
    // 保留事件级 origin / branch 外壳
    assert.equal(body.commits.origin, 'https://git.example.com/a.git');
    assert.equal(body.commits.branch, 'b');

    const again = await clearCommitsHttp(ev.id);
    assert.equal(again.status, 200);
    assert.equal(again.body.cleared, 0);

    const missingEvent = await clearCommitsHttp('evt_missing');
    assert.equal(missingEvent.status, 404);
    assert.equal(missingEvent.body.code, 'EVENT_NOT_FOUND');
  });

  it('只读库 → 409 SCOPE_READONLY（写锁门禁）', async () => {
    const ev = await createEvent(scope, { title: 'HTTP 提交只读库', typeId: 'et_1' });
    const c = await appendCommitRecord(scope, ev.id, {
      branch: 'b', origin: 'https://git.example.com/a.git',
      hash: 'eeeeee1111112222222222222222222222222222', description: 'E',
    });

    const toggled = setScopeReadonlyInConfigFile(scope, true);
    assert.equal(toggled.ok, true);
    try {
      const one = await deleteCommitHttp(ev.id, c.record.id);
      assert.equal(one.status, 409);
      assert.equal(one.body.code, 'SCOPE_READONLY');
      const all = await clearCommitsHttp(ev.id);
      assert.equal(all.status, 409);
      assert.equal(all.body.code, 'SCOPE_READONLY');
    } finally {
      const restored = setScopeReadonlyInConfigFile(scope, false);
      assert.equal(restored.ok, true);
    }
  });
});

describe('⑤ 提交记录删除 × AI 链路占用工作区（409 守卫）', () => {
  it('追问运行中（.ask.running.json 未过期）：清空 / 删最后一条 → 409；删非最后一条不受阻', async () => {
    const { writeAskRunning, clearAskRunning } = await import('../src/lib/events/analysis-ask-store.js');
    const ev = await createEvent(scope, { title: 'HTTP 提交删除-追问运行中', typeId: 'et_1' });
    const a = await appendCommitRecord(scope, ev.id, {
      branch: 'b', origin: 'https://git.example.com/a.git',
      hash: 'aaaaaa1111112222222222222222222222222223', description: 'A',
    });
    const b = await appendCommitRecord(scope, ev.id, {
      branch: 'b', origin: 'https://git.example.com/a.git',
      hash: 'bbbbbb2222223333333333333333333333333334', description: 'B',
    });
    const now = Date.now();
    writeAskRunning(scope, ev.id, {
      version: 1,
      id: 'ask_running_1',
      eventId: ev.id,
      question: '为什么？',
      runId: 'run_1',
      startedAt: now,
      updatedAt: now,
      answer: '',
      steps: [],
    });
    try {
      // 删非最后一条（还有剩余）→ 不清空工作区，不受 409 限制
      const mid = await deleteCommitHttp(ev.id, a.record.id);
      assert.equal(mid.status, 200);
      assert.equal(mid.body.remaining, 1);

      // 删最后一条 → 409 ANALYSIS_ALREADY_RUNNING
      const last = await deleteCommitHttp(ev.id, b.record.id);
      assert.equal(last.status, 409);
      assert.equal(last.body.code, 'ANALYSIS_ALREADY_RUNNING');

      // 清空（仍有 1 条）→ 409 ANALYSIS_ALREADY_RUNNING
      const clear = await clearCommitsHttp(ev.id);
      assert.equal(clear.status, 409);
      assert.equal(clear.body.code, 'ANALYSIS_ALREADY_RUNNING');

      // 数据未被破坏
      const { body } = await getDetail(ev.id);
      assert.deepEqual(body.commits.items.map((x: any) => x.id), [b.record.id]);
    } finally {
      clearAskRunning(scope, ev.id);
    }

    // 清理运行态后可正常清空
    const clearOk = await clearCommitsHttp(ev.id);
    assert.equal(clearOk.status, 200);
    assert.equal(clearOk.body.cleared, 1);
  });
});
