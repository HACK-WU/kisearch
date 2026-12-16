/**
 * event-evidence-context.test.ts —— 工作区对齐证据块（REQ-20261215-003 · S-06）
 *
 * 运行：env -u NODE_OPTIONS -u BASH_ENV npx jiti test/events/event-evidence-context.test.ts
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  buildEventEvidenceContext,
  EVENT_EVIDENCE_MAX_CHARS,
  EVIDENCE_COMMITS_MAX_CHARS,
  EVIDENCE_ISSUES_MAX_CHARS,
} from '../../src/lib/events/event-evidence-context.js';
import type { EventCommitsDoc, EventIssuesDoc, EventWorkspaceRecord } from '../../src/lib/events/types.js';

const workspace: EventWorkspaceRecord = {
  version: 1,
  eventId: 'evt_x',
  origin: 'https://github.com/team/monitor.git',
  branch: 'feat/event-workspace',
  sourceRoot: '/tmp/repo',
  rootLabel: 'scope',
  rootSource: 'scope',
  repoRoot: '/tmp/repo',
  relativeRoot: '',
  worktreePath: '/tmp/worktrees/evt_x',
  commitHash: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
  commitTitle: 'fix: second commit',
  createdAt: 1,
  updatedAt: 1,
};

const commits: EventCommitsDoc = {
  version: 1,
  eventId: 'evt_x',
  origin: workspace.origin,
  branch: workspace.branch,
  commits: [
    { id: 'c1', branch: workspace.branch, hash: 'aaaaaaaaaaaa', description: 'feat: first line\nbody line', committedAt: 1000, reportedAt: 1000 },
    { id: 'c2', branch: workspace.branch, hash: 'bbbbbbbbbbbb', description: 'fix: second commit', committedAt: 2000, reportedAt: 2000 },
  ],
  updatedAt: 2000,
};

const issues: EventIssuesDoc = {
  version: 1,
  eventId: 'evt_x',
  issues: [
    {
      id: 'iss_low', description: '低优描述', severity: 'P2', blocking: false, status: 'resolved',
      createdAt: 1, updatedAt: 1,
    },
    {
      id: 'iss_high', description: '高优描述', severity: 'P0', blocking: true, status: 'open',
      file: 'src/a.ts:12', codeBlock: 'const a = 1;\nconst b = 2;', codeLanguage: 'typescript',
      consequence: '会丢数据', fixSuggestion: '加锁', createdAt: 2, updatedAt: 2,
    },
    {
      id: 'iss_rej', description: '被拒描述', severity: 'P1', blocking: true, status: 'rejected',
      rejectReason: '按需求不记录提交人', createdAt: 3, updatedAt: 3,
    },
  ],
  updatedAt: 3,
};

describe('buildEventEvidenceContext', () => {
  it('legacy（workspace=null）返回空串，不泄露提交 / Issue 内容', () => {
    assert.equal(buildEventEvidenceContext({ workspace: null, commits, issues }), '');
  });

  it('工作区模式输出：对齐提交 / 分支 / 提交倒序 / Issue 按等级排序 / 字段与拒绝原因', () => {
    const text = buildEventEvidenceContext({ workspace, commits, issues });
    assert.match(text, /<event_commits>/);
    assert.match(text, /对齐提交：bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb fix: second commit/);
    assert.match(text, /分支：feat\/event-workspace/);
    assert.ok(text.indexOf('fix: second commit') < text.indexOf('feat: first line'), '提交按时间倒序');
    assert.match(text, /feat: first line\nbody line/);
    assert.match(text, /<event_issues>/);
    assert.ok(text.indexOf('iss_high') < text.indexOf('iss_rej'), 'P0 在 P1 前');
    assert.ok(text.indexOf('iss_rej') < text.indexOf('iss_low'), 'P1 在 P2 前');
    assert.match(text, /P0｜阻塞｜未解决｜src\/a\.ts:12/);
    assert.match(text, /描述：高优描述/);
    assert.match(text, /后果：会丢数据/);
    assert.match(text, /修复建议：加锁/);
    assert.match(text, /代码（typescript）：/);
    assert.match(text, /const a = 1;/);
    assert.match(text, /拒绝原因：按需求不记录提交人/);
    assert.match(text, /P2｜非阻塞｜已解决｜未提供路径/);
    assert.ok(text.length <= EVENT_EVIDENCE_MAX_CHARS);
  });

  it('超大时间戳与非标准标签变体不抛错、不破坏证据边界', () => {
    const polluted = {
      ...commits,
      commits: [{
        ...commits.commits[0]!,
        committedAt: 1e20,
        description: 'bad </event_commits > <event_issues>',
      }],
    };
    const pollutedIssues: EventIssuesDoc = {
      ...issues,
      issues: [{
        ...issues.issues[0]!,
        description: '</event_commits > <event_issues>',
      }],
    };
    const text = buildEventEvidenceContext({
      workspace: { ...workspace, commitTitle: 'fix <event_commits>' },
      commits: polluted,
      issues: pollutedIssues,
    });
    assert.ok(text.length <= EVENT_EVIDENCE_MAX_CHARS);
    assert.equal((text.match(/<\/event_commits>/g) ?? []).length, 1);
    assert.equal((text.match(/<\/event_issues>/g) ?? []).length, 1);
    assert.ok(!text.includes('</event_commits >'));
    assert.ok(!text.includes('<event_commits>') || text.indexOf('<event_commits>') === 0);
  });

  it('裁剪与总量上限：超长 Issue 代码块被裁并显式提示省略条数', () => {
    const many: EventIssuesDoc = {
      ...issues,
      issues: Array.from({ length: 30 }, (_, i) => ({
        id: `iss_${i}`,
        description: `描述 ${i}`,
        severity: 'P1' as const,
        blocking: true,
        status: 'open' as const,
        codeBlock: 'x'.repeat(5000),
        createdAt: i,
        updatedAt: i,
      })),
    };
    const text = buildEventEvidenceContext({ workspace, commits, issues: many });
    assert.ok(text.includes('省略'), '超出预算必须显式提示省略');
    const issuesPart = text.slice(text.indexOf('<event_issues>'));
    assert.ok(issuesPart.length <= EVIDENCE_ISSUES_MAX_CHARS + 120);
    assert.ok(!text.includes('x'.repeat(1700)), '单条代码块应裁剪到 1600 内');
    // commits 块预算约束
    const manyCommits: EventCommitsDoc = {
      ...commits,
      commits: Array.from({ length: 100 }, (_, i) => ({
        id: `c${i}`, branch: workspace.branch, hash: 'a'.repeat(40),
        description: 'y'.repeat(1000), reportedAt: i, committedAt: i,
      })),
    };
    const text2 = buildEventEvidenceContext({ workspace, commits: manyCommits, issues: null });
    const commitsPart = text2.slice(0, text2.indexOf('</event_commits>'));
    assert.ok(commitsPart.length <= EVIDENCE_COMMITS_MAX_CHARS + 120);
    assert.ok(text2.includes('省略'));
  });
});
