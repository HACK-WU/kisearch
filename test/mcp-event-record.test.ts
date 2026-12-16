/**
 * mcp-event-record.test.ts —— `ki_event_record` MCP 写工具（REQ-20261215-003 · S-02）
 *
 * 运行：env -u NODE_OPTIONS -u BASH_ENV npx jiti test/mcp-event-record.test.ts
 *
 * 覆盖：注册面（只读 Token 不可见）/ action 字段互斥与必填 / commit / issue_add /
 *       issue_update（含 rejected 缺原因）/ issue_delete / 错误码透出 / 隔离（ki_event_get 无新字段）
 */

import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

import { registerTestScope, cleanupTestConfig } from './test-config.js';
import { initScope } from '../src/lib/store.js';
import { getKbDir } from '../src/lib/scope.js';
import { createEvent } from '../src/lib/events/event-service.js';
import { readCommitsDoc } from '../src/lib/events/commits-store.js';
import { readIssuesDoc } from '../src/lib/events/issues-store.js';
import { getEventDetail } from '../src/lib/events/event-detail.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { registerEventRecordTool } from '../src/lib/mcp-tools/event-record.js';
import { isReadOnlyTool, READ_ONLY_TOOL_NAMES } from '../src/lib/mcp-tools/tool-access.js';
import { TOOL_CAPABILITIES } from '../src/lib/auth/tool-permissions.js';

const scope = `mcp-event-record-${Date.now()}`;

interface ToolResult { isError?: boolean; content: Array<{ type: string; text: string }> }

const server = new McpServer({ name: 'ki-event-record-test', version: '0.0.0' });
registerEventRecordTool(server);

function tools(): Record<string, { handler: (args: unknown, extra: unknown) => Promise<ToolResult> }> {
  return (server as unknown as { _registeredTools: Record<string, { handler: (args: unknown, extra: unknown) => Promise<ToolResult> }> })
    ._registeredTools;
}

async function call(args: Record<string, unknown>): Promise<ToolResult> {
  const tool = tools()['ki_event_record'];
  if (!tool) throw new Error('工具未注册：ki_event_record');
  return tool.handler(args, { signal: new AbortController().signal });
}

function parse(res: ToolResult): Record<string, any> {
  return JSON.parse(res.content[0]!.text) as Record<string, any>;
}

before(() => {
  process.env.KI_DISABLE_AUTO_CONSUME = '1';
  registerTestScope(scope);
  initScope(scope);
});

after(async () => {
  const kbDir = getKbDir(scope);
  if (fs.existsSync(kbDir)) fs.rmSync(kbDir, { recursive: true, force: true });
  cleanupTestConfig();
  await server.close();
});

describe('① 工具面与权限', () => {
  it('已注册；能力 knowledge.write；不在只读白名单', () => {
    assert.ok(tools()['ki_event_record']);
    assert.equal(TOOL_CAPABILITIES['ki_event_record'], 'knowledge.write');
    assert.equal(isReadOnlyTool('ki_event_record'), false);
    assert.equal(READ_ONLY_TOOL_NAMES.includes('ki_event_record'), false);
  });
});

describe('② commit / issue_add / issue_update / issue_delete', () => {
  it('commit 上报 → 返回 cmt_ 标识；原样写入 sidecar', async () => {
    const ev = await createEvent(scope, { title: 'MCP commit', typeId: 'et_1' });
    const res = await call({
      scope,
      event: `#${ev.shortId}`,
      action: 'commit',
      branch: 'feat/event-commit-issue',
      origin: 'https://git.example.com/team/monitor.git',
      hash: 'ABCDEF1234567890abcdef1234567890abcdef12',
      description: 'feat: test',
      committedAt: '2026-12-15T10:30:00+08:00',
    });
    assert.equal(res.isError, undefined);
    const body = parse(res);
    assert.equal(body.ok, true);
    assert.equal(body.event, `#${ev.shortId}`);
    assert.match(body.commit.id, /^cmt_/);
    assert.equal(body.commit.branch, 'feat/event-commit-issue');
    assert.equal(body.commit.hash, 'abcdef1234567890abcdef1234567890abcdef12');
    assert.equal(body.commit.description, 'feat: test');
    assert.equal(body.commit.committedAt, Date.parse('2026-12-15T10:30:00+08:00'));
    assert.equal(body.duplicate, false);
    assert.equal(readCommitsDoc(scope, ev.id)?.commits.length, 1);
    assert.equal(readCommitsDoc(scope, ev.id)?.branch, 'feat/event-commit-issue');
  });

  it('commit 重复同 hash → duplicate=true 且返回已有记录，不追加第二条', async () => {
    const ev = await createEvent(scope, { title: 'MCP commit 幂等', typeId: 'et_1' });
    const base = {
      scope,
      event: ev.id,
      action: 'commit',
      branch: 'feat/idem',
      origin: 'https://git.example.com/team/monitor.git',
      hash: 'abcdef1234567890abcdef1234567890abcdef12',
    };
    const first = parse(await call({ ...base, description: 'first' }));
    assert.equal(first.duplicate, false);
    const second = parse(await call({ ...base, description: 'second' }));
    assert.equal(second.duplicate, true);
    assert.equal(second.commit.id, first.commit.id);
    assert.equal(second.commit.description, 'first');
    assert.equal(readCommitsDoc(scope, ev.id)?.commits.length, 1);
  });

  it('issue_add → issue_update（resolved / rejected 缺原因报错 / 带原因成功）→ issue_delete', async () => {
    const ev = await createEvent(scope, { title: 'MCP issue', typeId: 'et_1' });
    const added = parse(await call({
      scope,
      event: ev.id,
      action: 'issue_add',
      description: '没有走 scope 写锁',
      severity: 'P1',
      blocking: true,
      file: 'src/lib/events/commits-store.ts:12',
      codeBlock: 'const x = 1',
      codeLanguage: 'typescript',
      consequence: '并发丢数据',
      fixSuggestion: '用 withScopeWriteLock',
    }));
    assert.equal(added.ok, true);
    const issueId = added.issue.id as string;
    assert.match(issueId, /^iss_/);
    assert.equal(added.issue.status, 'open');
    assert.equal(added.issue.severity, 'P1');
    assert.equal(added.issue.blocking, true);
    assert.equal(added.issue.file, 'src/lib/events/commits-store.ts:12');

    const resolved = parse(await call({ scope, event: ev.id, action: 'issue_update', issueId, status: 'resolved', severity: 'P0', blocking: true }));
    assert.equal(resolved.issue.status, 'resolved');
    assert.equal(resolved.issue.severity, 'P0');
    assert.equal(resolved.issue.blocking, true);
    const moved = parse(await call({ scope, event: ev.id, action: 'issue_update', issueId, file: 'src/lib/events/issues-store.ts:31' }));
    assert.equal(moved.issue.file, 'src/lib/events/issues-store.ts:31');
    const unblocked = parse(await call({ scope, event: ev.id, action: 'issue_update', issueId, blocking: false }));
    assert.equal(unblocked.issue.blocking, false);

    const noReason = await call({ scope, event: ev.id, action: 'issue_update', issueId, status: 'rejected' });
    assert.equal(noReason.isError, true);
    assert.equal(parse(noReason).code, 'EVENT_ISSUE_REJECT_REASON_REQUIRED');

    const rejected = parse(await call({
      scope, event: ev.id, action: 'issue_update', issueId, status: 'rejected', rejectReason: '按已确认需求拒绝',
    }));
    assert.equal(rejected.issue.status, 'rejected');
    assert.equal(rejected.issue.rejectReason, '按已确认需求拒绝');

    const deleted = parse(await call({ scope, event: ev.id, action: 'issue_delete', issueId }));
    assert.equal(deleted.ok, true);
    assert.equal(deleted.deletedId, issueId);
    assert.equal(readIssuesDoc(scope, ev.id)?.issues.length, 0);

    const again = await call({ scope, event: ev.id, action: 'issue_delete', issueId });
    assert.equal(again.isError, true);
    assert.equal(parse(again).code, 'EVENT_ISSUE_NOT_FOUND');
  });
});

describe('③ action 字段互斥与必填（badArgs，普通 Error 无 code）', () => {
  it('commit 不接受 Issue 字段 / 缺 branch；issue_add 缺 description；issue_update 缺字段 / 空 rejectReason；issue_delete 缺 issueId', async () => {
    const ev = await createEvent(scope, { title: 'MCP badArgs', typeId: 'et_1' });
    const cases: Array<Record<string, unknown>> = [
      { scope, event: ev.id, action: 'commit', branch: 'b', origin: 'https://a', hash: 'abcdef', status: 'open' },
      { scope, event: ev.id, action: 'commit', branch: 'b', origin: 'https://a', hash: 'abcdef', severity: 'P0' },
      { scope, event: ev.id, action: 'commit', branch: 'b', origin: 'https://a', hash: 'abcdef', blocking: true },
      { scope, event: ev.id, action: 'commit', origin: 'https://a', hash: 'abcdef' },
      { scope, event: ev.id, action: 'commit', branch: 'b', origin: 'https://a' },
      { scope, event: ev.id, action: 'issue_add' },
      { scope, event: ev.id, action: 'issue_add', description: 'd' },
      { scope, event: ev.id, action: 'issue_add', description: 'd', severity: 'P1' },
      { scope, event: ev.id, action: 'issue_add', description: 'd', severity: 'P1', blocking: 'yes' },
      { scope, event: ev.id, action: 'issue_update', issueId: 'iss_x' },
      { scope, event: ev.id, action: 'issue_update', issueId: 'iss_x', status: 'rejected', rejectReason: '   ' },
      { scope, event: ev.id, action: 'issue_delete' },
    ];
    for (const args of cases) {
      const res = await call(args);
      assert.equal(res.isError, true, `应报错：${JSON.stringify(args)}`);
      const body = parse(res);
      assert.equal(body.ok, false);
      assert.equal(typeof body.error, 'string');
      assert.ok(body.error.length > 0);
    }
  });

  it('issue_add / issue_update 的 severity 非法 → EVENT_RECORD_INVALID（错误码透出）', async () => {
    const ev = await createEvent(scope, { title: 'MCP bad severity', typeId: 'et_1' });
    const res = await call({
      scope, event: ev.id, action: 'issue_add', description: 'd', severity: 'P9', blocking: true,
    });
    assert.equal(res.isError, true);
    assert.equal(parse(res).code, 'EVENT_RECORD_INVALID');
  });

  it('commit 的 hash 非法 / 分支不一致 → 明确错误码', async () => {
    const ev = await createEvent(scope, { title: 'MCP bad hash', typeId: 'et_1' });
    const badHash = await call({
      scope, event: ev.id, action: 'commit', branch: 'b', origin: 'https://a', hash: 'xyz',
    });
    assert.equal(badHash.isError, true);
    assert.equal(parse(badHash).code, 'EVENT_RECORD_INVALID');
    const ok = await call({
      scope, event: ev.id, action: 'commit', branch: 'b', origin: 'https://a', hash: 'abcdef123456',
    });
    assert.equal(ok.isError, undefined);
    const mismatch = await call({
      scope, event: ev.id, action: 'commit', branch: 'c', origin: 'https://a', hash: 'abcdef123456',
    });
    assert.equal(mismatch.isError, true);
    assert.equal(parse(mismatch).code, 'EVENT_COMMIT_BRANCH_MISMATCH');
  });

  it('commit 的 committedAt 非法 → EVENT_RECORD_INVALID（错误码透出）', async () => {
    const ev = await createEvent(scope, { title: 'MCP bad committedAt', typeId: 'et_1' });
    const res = await call({
      scope, event: ev.id, action: 'commit', branch: 'b', origin: 'https://a', hash: 'abcdef123456', committedAt: 'not-a-date',
    });
    assert.equal(res.isError, true);
    assert.equal(parse(res).code, 'EVENT_RECORD_INVALID');
  });

  it('事件不存在 → EVENT_NOT_FOUND', async () => {
    const res = await call({ scope, event: 'evt_missing', action: 'commit', branch: 'b', origin: 'https://a', hash: 'abcdef123456' });
    assert.equal(res.isError, true);
    assert.equal(parse(res).code, 'EVENT_NOT_FOUND');
  });
});

describe('④ 隔离：上报后 ki_event_get DTO 仍不含 commits / issues', () => {
  it('getEventDetail 的返回体无新字段 / 无哨兵内容', async () => {
    const ev = await createEvent(scope, { title: 'MCP 隔离', typeId: 'et_1' });
    await call({
      scope, event: ev.id, action: 'commit', branch: 'SENTINEL_BRANCH_7f3a', origin: 'https://sentinel.example/x', hash: 'abcdef123456',
    });
    await call({ scope, event: ev.id, action: 'issue_add', description: 'SENTINEL_ISSUE_9b2c', severity: 'P1', blocking: true });
    const json = JSON.stringify(getEventDetail(scope, { ref: ev.id }));
    assert.equal(json.includes('SENTINEL'), false);
    assert.equal(json.includes('"commits"'), false);
    assert.equal(json.includes('"issues"'), false);
  });
});
