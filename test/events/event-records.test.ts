/**
 * event-records.test.ts —— 事件附属记录（提交记录 / Issue 列表）服务层（REQ-20261215-003 · S-01）
 *
 * 运行：env -u NODE_OPTIONS -u BASH_ENV npx jiti test/events/event-records.test.ts
 *
 * 覆盖：提交记录上报（origin 事件级 / 多条 / 校验 / 上限）；Issue 上报 / 修改 / 状态与拒绝原因 /
 *       删除；不 bump EventRecord.revision/updatedAt；删除事件清理 sidecar；
 *       loadEventDetail 读取面（includeRecords 缺省 false）与 AI 隔离哨兵。
 */

import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

import { registerTestScope, cleanupTestConfig } from '../test-config.js';
import { initScope } from '../../src/lib/store.js';
import { getKbDir } from '../../src/lib/scope.js';
import { createEvent, deleteEvent, transitionEvent } from '../../src/lib/events/event-service.js';
import { getEventsDir, mustFindEvent } from '../../src/lib/events/store.js';
import { appendCommitRecord, clearCommitRecords, deleteCommitRecord, readCommitsDoc, getCommitsPath } from '../../src/lib/events/commits-store.js';
import { reportIssue, updateIssue, deleteIssue, readIssuesDoc, getIssuesPath } from '../../src/lib/events/issues-store.js';
import { getEventDetail, loadEventDetail } from '../../src/lib/events/event-detail.js';
import { buildLightEventContext } from '../../src/lib/events/analysis-runner.js';
import { EVENT_RECORD_LIMITS } from '../../src/lib/events/types.js';

const scope = `event-records-${Date.now()}`;

async function expectCode(fn: () => Promise<unknown> | unknown, code: string): Promise<void> {
  await assert.rejects(
    async () => { await fn(); },
    (err: { code?: string }) => {
      assert.equal(err?.code, code, `期望错误码 ${code}，实际 ${String(err?.code)}（${(err as Error)?.message}）`);
      return true;
    },
  );
}

before(() => {
  registerTestScope(scope);
  initScope(scope);
});

after(() => {
  const kbDir = getKbDir(scope);
  if (fs.existsSync(kbDir)) fs.rmSync(kbDir, { recursive: true, force: true });
  cleanupTestConfig();
});

describe('① 提交记录（appendCommitRecord）', () => {
  it('成功上报：cmt_ 标识 / 多条追加 / origin 事件级 / 不改 EventRecord 的 revision 与 updatedAt', async () => {
    const ev = await createEvent(scope, { title: '提交记录', typeId: 'et_1' });
    const before = mustFindEvent(scope, ev.id);

    const { record: rec, duplicate: firstDuplicate } = await appendCommitRecord(scope, ev.id, {
      branch: 'feat/event-commit-issue',
      origin: 'https://git.example.com/team/monitor.git',
      hash: 'ABCDEF1234567890ABCDEF1234567890ABCDEF12',
      description: '  feat: test  ',
      committedAt: '2026-12-15T10:30:00+08:00',
    });
    assert.equal(firstDuplicate, false);
    assert.match(rec.id, /^cmt_/);
    assert.equal(rec.branch, 'feat/event-commit-issue');
    assert.equal(rec.hash, 'abcdef1234567890abcdef1234567890abcdef12');
    assert.equal(rec.description, 'feat: test');
    assert.equal(rec.committedAt, Date.parse('2026-12-15T10:30:00+08:00'));
    assert.equal(typeof rec.reportedAt, 'number');

    const { record: rec2 } = await appendCommitRecord(scope, ev.id, {
      branch: 'feat/event-commit-issue',
      origin: 'https://git.example.com/team/monitor.git',
      hash: '1111112222223333334444445555556666667777',
      committedAt: 1765800000000,
    });
    assert.equal(rec2.description, '');
    assert.equal(rec2.committedAt, 1765800000000);
    const { record: rec3 } = await appendCommitRecord(scope, ev.id, {
      branch: 'feat/event-commit-issue',
      origin: 'https://git.example.com/team/monitor.git',
      hash: 'deadbeefcafebabe1234567890abcdef12345678',
    });
    assert.equal('committedAt' in rec3, false, '未传 committedAt 时不写键（前端回退 reportedAt）');
    const doc = readCommitsDoc(scope, ev.id);
    assert.equal(doc?.origin, 'https://git.example.com/team/monitor.git');
    assert.equal(doc?.branch, 'feat/event-commit-issue', '分支是事件级唯一字段');
    assert.equal(doc?.commits.length, 3);

    const afterEv = mustFindEvent(scope, ev.id);
    assert.equal(afterEv.revision, before.revision);
    assert.equal(afterEv.updatedAt, before.updatedAt);
  });

  it('老数据无 doc.branch：回退首条 commit.branch，后续同分支可写、异分支拒绝', async () => {
    const ev = await createEvent(scope, { title: '老提交记录', typeId: 'et_1' });
    fs.mkdirSync(getEventsDir(scope), { recursive: true });
    fs.writeFileSync(getCommitsPath(scope, ev.id), JSON.stringify({
      version: 1,
      eventId: ev.id,
      origin: 'https://legacy.example/repo.git',
      commits: [{ id: 'cmt_old', branch: 'legacy/branch', description: 'old', reportedAt: 1 }],
      updatedAt: 1,
    }));
    const { record: rec } = await appendCommitRecord(scope, ev.id, {
      branch: 'legacy/branch', origin: 'https://legacy.example/repo.git', hash: 'abcdef123456', description: 'new',
    });
    assert.equal(rec.branch, 'legacy/branch');
    assert.equal(readCommitsDoc(scope, ev.id)?.branch, 'legacy/branch');
    await expectCode(
      () => appendCommitRecord(scope, ev.id, {
        branch: 'other', origin: 'https://legacy.example/repo.git', hash: 'abcdef123456',
      }),
      'EVENT_COMMIT_BRANCH_MISMATCH',
    );
  });

  it('校验：缺 branch / hash 非法 / 超长 / origin 与 branch 不一致 / 事件不存在', async () => {
    const ev = await createEvent(scope, { title: '校验', typeId: 'et_1' });
    const h = 'abcdef123456';
    await expectCode(() => appendCommitRecord(scope, ev.id, { branch: '   ', origin: 'https://a', hash: h }), 'EVENT_RECORD_INVALID');
    await expectCode(
      () => appendCommitRecord(scope, ev.id, { branch: 'b', origin: 'https://a' } as any),
      'EVENT_RECORD_INVALID',
    );
    await expectCode(
      () => appendCommitRecord(scope, ev.id, { branch: 'b', origin: 'https://a', hash: 'xyz' }),
      'EVENT_RECORD_INVALID',
    );
    await expectCode(
      () => appendCommitRecord(scope, ev.id, { branch: 'b', origin: 'https://a', hash: 'abcdef', committedAt: 'not-a-date' }),
      'EVENT_RECORD_INVALID',
    );
    await expectCode(
      () => appendCommitRecord(scope, ev.id, { branch: 'b', origin: 'https://a', hash: 'abcdef', committedAt: -1 }),
      'EVENT_RECORD_INVALID',
    );
    await expectCode(
      () => appendCommitRecord(scope, ev.id, { branch: 'a'.repeat(EVENT_RECORD_LIMITS.COMMIT_BRANCH_MAX + 1), origin: 'https://a', hash: 'abcdef' }),
      'EVENT_RECORD_INVALID',
    );
    await expectCode(() => appendCommitRecord(scope, ev.id, { branch: 'b', origin: '   ', hash: 'abcdef' }), 'EVENT_RECORD_INVALID');
    await appendCommitRecord(scope, ev.id, { branch: 'b', origin: 'https://one', hash: h });
    await expectCode(
      () => appendCommitRecord(scope, ev.id, { branch: 'c', origin: 'https://two', hash: h }),
      'EVENT_COMMIT_ORIGIN_MISMATCH',
    );
    await expectCode(
      () => appendCommitRecord(scope, ev.id, { branch: 'c', origin: 'https://one', hash: h }),
      'EVENT_COMMIT_BRANCH_MISMATCH',
    );
    await expectCode(() => appendCommitRecord(scope, 'evt_missing', { branch: 'b', origin: 'https://a', hash: h }), 'EVENT_NOT_FOUND');
  });

  it('幂等：同事件同 hash 返回已有记录且不新增；老记录无 hash 不参与匹配；上限前先判重', async () => {
    const ev = await createEvent(scope, { title: '幂等', typeId: 'et_1' });
    const first = await appendCommitRecord(scope, ev.id, {
      branch: 'b', origin: 'https://a', hash: 'ABCDEF123456', description: 'first',
    });
    assert.equal(first.duplicate, false);
    const second = await appendCommitRecord(scope, ev.id, {
      branch: 'b', origin: 'https://a', hash: 'abcdef123456', description: 'different description ignored',
    });
    assert.equal(second.duplicate, true);
    assert.equal(second.record.id, first.record.id);
    assert.equal(second.record.description, 'first');
    assert.equal(readCommitsDoc(scope, ev.id)?.commits.length, 1);

    // 写锁是 fail-fast（并发同 scope 会得到 SCOPE_OPERATION_BUSY）；放行者返回已存在，重试仍幂等
    const concurrent = await Promise.all(Array.from({ length: 4 }, () => appendCommitRecord(scope, ev.id, {
      branch: 'b', origin: 'https://a', hash: 'abcdef123456',
    }).catch((err) => err as Error)));
    const ok = concurrent.filter((x): x is Exclude<typeof x, Error> => !(x instanceof Error));
    const busy = concurrent.filter((x): x is Error => x instanceof Error);
    assert.ok(ok.length >= 1);
    assert.equal(ok.every((x) => x.duplicate && x.record.id === first.record.id), true);
    assert.equal(busy.every((e) => (e as Error & { code?: string }).code === 'SCOPE_OPERATION_BUSY'), true);
    assert.equal(readCommitsDoc(scope, ev.id)?.commits.length, 1);

    // 老记录无 hash：不参与匹配；新 hash 正常追加
    const legacyEv = await createEvent(scope, { title: '老记录无 hash', typeId: 'et_1' });
    fs.mkdirSync(getEventsDir(scope), { recursive: true });
    fs.writeFileSync(getCommitsPath(scope, legacyEv.id), JSON.stringify({
      version: 1,
      eventId: legacyEv.id,
      origin: 'https://a',
      branch: 'b',
      commits: [{ id: 'cmt_legacy', branch: 'b', description: 'old', reportedAt: 1 }],
      updatedAt: 1,
    }));
    const appended = await appendCommitRecord(scope, legacyEv.id, { branch: 'b', origin: 'https://a', hash: 'abcdef123456' });
    assert.equal(appended.duplicate, false);
    assert.equal(readCommitsDoc(scope, legacyEv.id)?.commits.length, 2);

    // 已满 100 条时：重复已有 hash 仍成功；新 hash 才报上限
    const fullEv = await createEvent(scope, { title: '满上限幂等', typeId: 'et_1' });
    fs.mkdirSync(getEventsDir(scope), { recursive: true });
    fs.writeFileSync(getCommitsPath(scope, fullEv.id), JSON.stringify({
      version: 1,
      eventId: fullEv.id,
      origin: 'https://a',
      branch: 'b',
      commits: Array.from({ length: EVENT_RECORD_LIMITS.COMMIT_MAX_COUNT }, (_, i) => ({
        id: `cmt_f${i}`,
        branch: 'b',
        ...(i === 0 ? { hash: 'abcdef123456' } : {}),
        description: '',
        reportedAt: 1,
      })),
      updatedAt: 1,
    }));
    const dupAtLimit = await appendCommitRecord(scope, fullEv.id, { branch: 'b', origin: 'https://a', hash: 'abcdef123456' });
    assert.equal(dupAtLimit.duplicate, true);
    assert.equal(dupAtLimit.record.id, 'cmt_f0');
    await expectCode(
      () => appendCommitRecord(scope, fullEv.id, { branch: 'b', origin: 'https://a', hash: 'fedcba654321' }),
      'EVENT_COMMIT_LIMIT_EXCEEDED',
    );
  });

  it('上限：已满 100 条再上报 → EVENT_COMMIT_LIMIT_EXCEEDED', async () => {
    const ev = await createEvent(scope, { title: '上限', typeId: 'et_1' });
    fs.mkdirSync(getEventsDir(scope), { recursive: true });
    fs.writeFileSync(getCommitsPath(scope, ev.id), JSON.stringify({
      version: 1,
      eventId: ev.id,
      origin: 'https://a',
      commits: Array.from({ length: EVENT_RECORD_LIMITS.COMMIT_MAX_COUNT }, (_, i) => ({
        id: `cmt_x${i}`, branch: 'b', description: '', reportedAt: 1,
      })),
      updatedAt: 1,
    }));
    await expectCode(
      () => appendCommitRecord(scope, ev.id, { branch: 'b', origin: 'https://a', hash: 'abcdef123456' }),
      'EVENT_COMMIT_LIMIT_EXCEEDED',
    );
  });

  it('删除单条：按 id 移除该条；再删 / 不存在 → EVENT_COMMIT_NOT_FOUND；不 bump revision', async () => {
    const ev = await createEvent(scope, { title: '提交记录删除', typeId: 'et_1' });
    const a = await appendCommitRecord(scope, ev.id, { branch: 'b', origin: 'https://a', hash: 'aaaaaa111111', description: 'A' });
    const b = await appendCommitRecord(scope, ev.id, { branch: 'b', origin: 'https://a', hash: 'bbbbbb222222', description: 'B' });
    const before = mustFindEvent(scope, ev.id);

    const out = await deleteCommitRecord(scope, ev.id, a.record.id);
    assert.equal(out.deletedId, a.record.id);
    assert.equal(out.remaining, 1);
    assert.deepEqual(readCommitsDoc(scope, ev.id)?.commits.map((c) => c.id), [b.record.id]);
    // 保留事件级 origin / branch 外壳
    assert.equal(readCommitsDoc(scope, ev.id)?.origin, 'https://a');
    assert.equal(readCommitsDoc(scope, ev.id)?.branch, 'b');

    const after = mustFindEvent(scope, ev.id);
    assert.equal(after.revision, before.revision);
    assert.equal(after.updatedAt, before.updatedAt);

    await expectCode(() => deleteCommitRecord(scope, ev.id, a.record.id), 'EVENT_COMMIT_NOT_FOUND');
    await expectCode(() => deleteCommitRecord(scope, ev.id, 'cmt_missing'), 'EVENT_COMMIT_NOT_FOUND');
    await expectCode(() => deleteCommitRecord(scope, 'evt_missing', 'cmt_1'), 'EVENT_NOT_FOUND');
  });

  it('清空全部：commits 归空且保留外壳；空列表 / 无文件幂等 cleared:0', async () => {
    const ev = await createEvent(scope, { title: '提交记录清空', typeId: 'et_1' });
    await appendCommitRecord(scope, ev.id, { branch: 'b', origin: 'https://a', hash: 'aaaaaa111111' });
    await appendCommitRecord(scope, ev.id, { branch: 'b', origin: 'https://a', hash: 'bbbbbb222222' });

    const out = await clearCommitRecords(scope, ev.id);
    assert.equal(out.cleared, 2);
    assert.equal(out.remaining, 0);
    assert.deepEqual(readCommitsDoc(scope, ev.id)?.commits, []);
    assert.equal(readCommitsDoc(scope, ev.id)?.origin, 'https://a');

    const again = await clearCommitRecords(scope, ev.id);
    assert.equal(again.cleared, 0);
    assert.equal(again.remaining, 0);

    const emptyEv = await createEvent(scope, { title: '无记录清空', typeId: 'et_1' });
    const emptyOut = await clearCommitRecords(scope, emptyEv.id);
    assert.equal(emptyOut.cleared, 0);
    assert.equal(readCommitsDoc(scope, emptyEv.id), null);

    await expectCode(() => clearCommitRecords(scope, 'evt_missing'), 'EVENT_NOT_FOUND');
  });
});

describe('② Issue 列表（reportIssue / updateIssue / deleteIssue）', () => {
  it('上报：初始 open；可选字段缺省不写键；描述必填', async () => {
    const ev = await createEvent(scope, { title: 'Issue 上报', typeId: 'et_1' });
    const rec = await reportIssue(scope, ev.id, {
      description: '  MCP 上报提交记录没有走写锁  ',
      severity: ' p1 ',
      blocking: true,
      file: '  src/lib/events/commits-store.ts:12  ',
      codeBlock: 'const x = 1;',
      codeLanguage: 'TypeScript',
      consequence: '并发可能丢数据',
      fixSuggestion: '统一用 withScopeWriteLock',
    });
    assert.match(rec.id, /^iss_/);
    assert.equal(rec.status, 'open');
    assert.equal(rec.codeLanguage, 'typescript');
    assert.equal(rec.description, 'MCP 上报提交记录没有走写锁');
    assert.equal(rec.severity, 'P1');
    assert.equal(rec.blocking, true);
    assert.equal(rec.file, 'src/lib/events/commits-store.ts:12');

    const bare = await reportIssue(scope, ev.id, { description: '只有描述', severity: 'P2', blocking: false });
    assert.equal(bare.severity, 'P2');
    assert.equal(bare.blocking, false);
    assert.equal('file' in bare, false);
    assert.equal('codeBlock' in bare, false);
    assert.equal('consequence' in bare, false);
    assert.equal('fixSuggestion' in bare, false);
    assert.equal('rejectReason' in bare, false);

    await expectCode(() => reportIssue(scope, ev.id, { description: '   ', severity: 'P1', blocking: true }), 'EVENT_RECORD_INVALID');
    await expectCode(
      () => reportIssue(scope, ev.id, { description: 'd' } as any),
      'EVENT_RECORD_INVALID',
    );
    await expectCode(
      () => reportIssue(scope, ev.id, { description: 'd', severity: 'P9', blocking: true } as any),
      'EVENT_RECORD_INVALID',
    );
    await expectCode(
      () => reportIssue(scope, ev.id, { description: 'd', severity: 'P1', blocking: 'yes' } as any),
      'EVENT_RECORD_INVALID',
    );
    await expectCode(
      () => reportIssue(scope, ev.id, { description: 'd', severity: 'P1', blocking: true, file: 'a'.repeat(EVENT_RECORD_LIMITS.ISSUE_FILE_MAX + 1) }),
      'EVENT_RECORD_INVALID',
    );
    assert.equal(readIssuesDoc(scope, ev.id)?.issues.length, 2);
  });

  it('修改与状态：rejected 必须带原因；改回 resolved 清空原因；空 patch / 不存在报错', async () => {
    const ev = await createEvent(scope, { title: 'Issue 修改', typeId: 'et_1' });
    const issue = await reportIssue(scope, ev.id, { description: '原始描述', severity: 'P2', blocking: false });

    const updated = await updateIssue(scope, ev.id, issue.id, { description: '新描述', status: 'resolved', file: 'src/lib/events/issues-store.ts:31', severity: 'P0', blocking: true });
    assert.equal(updated.description, '新描述');
    assert.equal(updated.status, 'resolved');
    assert.equal(updated.file, 'src/lib/events/issues-store.ts:31');
    assert.equal(updated.severity, 'P0');
    assert.equal(updated.blocking, true);
    const cleared = await updateIssue(scope, ev.id, issue.id, { file: '' });
    assert.equal('file' in cleared, false);

    await expectCode(() => updateIssue(scope, ev.id, issue.id, { severity: 'P9' as any }), 'EVENT_RECORD_INVALID');
    await expectCode(() => updateIssue(scope, ev.id, issue.id, { blocking: 'yes' as any }), 'EVENT_RECORD_INVALID');

    await expectCode(() => updateIssue(scope, ev.id, issue.id, { status: 'rejected' }), 'EVENT_ISSUE_REJECT_REASON_REQUIRED');
    const rejected = await updateIssue(scope, ev.id, issue.id, { status: 'rejected', rejectReason: '按需求拒绝' });
    assert.equal(rejected.status, 'rejected');
    assert.equal(rejected.rejectReason, '按需求拒绝');

    await expectCode(
      () => updateIssue(scope, ev.id, issue.id, { status: 'resolved', rejectReason: 'x' }),
      'EVENT_RECORD_INVALID',
    );
    const resolved = await updateIssue(scope, ev.id, issue.id, { status: 'resolved' });
    assert.equal(resolved.status, 'resolved');
    assert.equal('rejectReason' in resolved, false);

    await expectCode(() => updateIssue(scope, ev.id, issue.id, {}), 'EVENT_RECORD_INVALID');
    await expectCode(() => updateIssue(scope, ev.id, 'iss_missing', { description: 'x' }), 'EVENT_ISSUE_NOT_FOUND');
  });

  it('删除：移除该条；再删 / 不存在 → EVENT_ISSUE_NOT_FOUND', async () => {
    const ev = await createEvent(scope, { title: 'Issue 删除', typeId: 'et_1' });
    const a = await reportIssue(scope, ev.id, { description: 'A', severity: 'P1', blocking: true });
    const b = await reportIssue(scope, ev.id, { description: 'B', severity: 'P2', blocking: false });

    const out = await deleteIssue(scope, ev.id, a.id);
    assert.equal(out.deletedId, a.id);
    const doc = readIssuesDoc(scope, ev.id);
    assert.equal(doc?.issues.length, 1);
    assert.equal(doc?.issues[0]?.id, b.id);

    await expectCode(() => deleteIssue(scope, ev.id, a.id), 'EVENT_ISSUE_NOT_FOUND');
  });

  it('上限：已满 100 条再上报 → EVENT_ISSUE_LIMIT_EXCEEDED', async () => {
    const ev = await createEvent(scope, { title: 'Issue 上限', typeId: 'et_1' });
    fs.mkdirSync(getEventsDir(scope), { recursive: true });
    fs.writeFileSync(getIssuesPath(scope, ev.id), JSON.stringify({
      version: 1,
      eventId: ev.id,
      issues: Array.from({ length: EVENT_RECORD_LIMITS.ISSUE_MAX_COUNT }, (_, i) => ({
        id: `iss_x${i}`, description: 'd', status: 'open', createdAt: 1, updatedAt: 1,
      })),
      updatedAt: 1,
    }));
    await expectCode(() => reportIssue(scope, ev.id, { description: 'new', severity: 'P1', blocking: true }), 'EVENT_ISSUE_LIMIT_EXCEEDED');
  });
});

describe('③ 生命周期与读取面 / AI 隔离', () => {
  it('删除事件：commits / issues sidecar 一并清理', async () => {
    const ev = await createEvent(scope, { title: '删除清理', typeId: 'et_1' });
    await appendCommitRecord(scope, ev.id, { branch: 'b', origin: 'https://a', hash: 'abcdef123456' });
    await reportIssue(scope, ev.id, { description: 'd', severity: 'P1', blocking: true });
    assert.ok(fs.existsSync(getCommitsPath(scope, ev.id)));
    assert.ok(fs.existsSync(getIssuesPath(scope, ev.id)));

    await transitionEvent(scope, { event: ev.id, stage: '已关闭' });
    await deleteEvent(scope, { event: ev.id, docAction: 'auto' });

    assert.equal(fs.existsSync(getCommitsPath(scope, ev.id)), false);
    assert.equal(fs.existsSync(getIssuesPath(scope, ev.id)), false);
  });

  it('loadEventDetail：缺省不读 sidecar（null）；includeRecords:true 才读到', async () => {
    const ev = await createEvent(scope, { title: '读取面', typeId: 'et_1' });
    await appendCommitRecord(scope, ev.id, { branch: 'b', origin: 'https://a', hash: 'abcdef123456' });
    await reportIssue(scope, ev.id, { description: 'd', severity: 'P1', blocking: true });

    const plain = loadEventDetail(scope, ev.id);
    assert.equal(plain.commits, null);
    assert.equal(plain.issues, null);

    const withRecords = loadEventDetail(scope, ev.id, { includeRecords: true });
    assert.equal(withRecords.commits?.commits.length, 1);
    assert.equal(withRecords.issues?.issues.length, 1);
  });

  it('AI 隔离哨兵：buildLightEventContext 与 MCP getEventDetail 均不含 sidecar 内容 / 字段', async () => {
    const ev = await createEvent(scope, { title: '隔离', typeId: 'et_1' });
    await appendCommitRecord(scope, ev.id, {
      branch: 'SENTINEL_BRANCH_7f3a',
      origin: 'https://sentinel.example/x',
      hash: 'abcdef1234567890',
      description: 'SENTINEL_COMMIT_DESC',
    });
    await reportIssue(scope, ev.id, { description: 'SENTINEL_ISSUE_9b2c', severity: 'P1', blocking: true });

    const event = mustFindEvent(scope, ev.id);
    const ctx = buildLightEventContext({ event, type: null, members: [], refs: [], logs: [] });
    assert.equal(ctx.includes('SENTINEL'), false, 'AI 上下文不得含提交记录 / Issue 内容');

    const mcpDetail = getEventDetail(scope, { ref: ev.id });
    const json = JSON.stringify(mcpDetail);
    assert.equal(json.includes('SENTINEL'), false, 'MCP ki_event_get DTO 不得含 sidecar 内容');
    assert.equal(json.includes('"commits"'), false, 'MCP ki_event_get DTO 不得含 commits 字段');
    assert.equal(json.includes('"issues"'), false, 'MCP ki_event_get DTO 不得含 issues 字段');
  });
});
