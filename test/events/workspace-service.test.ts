/**
 * workspace-service.test.ts —— 事件 AI 工作区服务（REQ-20261215-003 · S-05）
 *
 * 运行：env -u NODE_OPTIONS -u BASH_ENV npx jiti test/events/workspace-service.test.ts
 *
 * 覆盖：legacy 无提交 / 锚点校验 / remote 归一化匹配 / 本地创建 / 远端 fetch /
 *       复用 / 同路径更新 / 并发只建一个 / 子目录映射 / 失效重建 / 删除清理 / 启动清理
 */

import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

import { registerTestScope, cleanupTestConfig } from '../test-config.js';
import { initScope } from '../../src/lib/store.js';
import { getKbDir } from '../../src/lib/scope.js';
import { loadConfig, type KiConfig } from '../../src/lib/config.js';
import { savePromptConfig } from '../../src/lib/chat/prompt-config.js';
import { createEvent, deleteEvent, transitionEvent } from '../../src/lib/events/event-service.js';
import { appendCommitRecord, getCommitsPath } from '../../src/lib/events/commits-store.js';
import { getEventsDir, removeEventFile } from '../../src/lib/events/store.js';
import {
  prepareEventWorkspace,
  verifyEventWorkspaceForResume,
  removeEventWorkspace,
  cleanupOrphanEventWorkspaces,
} from '../../src/lib/events/workspace-service.js';
import {
  getEventWorkspacePath,
  getEventWorktreePath,
  getEventWorktreesDir,
  isSafeWorkspaceEventId,
  listWorkspaceEventIds,
  readEventWorkspace,
  withWorkspaceLock,
} from '../../src/lib/events/workspace-store.js';
import { normalizeRemoteUrl } from '../../src/lib/git-worktree.js';

const scope = `ws-${Date.now()}`;
let tmpRoot = '';
let remoteDir = '';
let repoDir = '';
let otherDir = '';
let cfg: KiConfig;
let baseHash = '';
let secondHash = '';
const origin = 'https://github.com/team/monitor.git';
const branch = 'feat/event-workspace';

function git(args: string[], cwd: string): string {
  return execFileSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_ASKPASS: 'true' },
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

async function expectCode(fn: () => Promise<unknown> | unknown, code: string): Promise<void> {
  await assert.rejects(
    async () => { await fn(); },
    (err: { code?: string }) => {
      assert.equal(err?.code, code, `期望 ${code}，实际 ${String(err?.code)}（${(err as Error)?.message}）`);
      return true;
    },
  );
}

function setTargetDir(dir: string): void {
  savePromptConfig(cfg, { shared: { targetDirs: { byScope: { [scope]: dir } } } });
}

function worktreeCount(repo: string): number {
  const out = execFileSync('git', ['-C', repo, 'worktree', 'list', '--porcelain'], { encoding: 'utf8' });
  return out.split('\n').filter((l) => l.startsWith('worktree ')).length;
}

function workspaceLockFile(scopeName: string, eventId: string): string {
  const hash = crypto.createHash('sha256').update(`${scopeName}\0${eventId}`).digest('hex').slice(0, 24);
  const key = `\u0000workspace:${hash}`;
  return path.join(loadConfig().dataDir, '.ki-scope-locks', `${crypto.createHash('sha256').update(key).digest('hex')}.lock`);
}

async function waitForFile(file: string, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!fs.existsSync(file)) {
    if (Date.now() > deadline) throw new Error(`等待文件出现超时：${file}`);
    await new Promise<void>((resolve) => { setImmediate(resolve); });
  }
}

async function makeEvent(title: string, opts?: { branch?: string; origin?: string; hash?: string }): Promise<{ id: string; hash: string }> {
  const ev = await createEvent(scope, { title, typeId: 'et_1' });
  const hash = opts?.hash ?? baseHash;
  await appendCommitRecord(scope, ev.id, {
    branch: opts?.branch ?? branch,
    origin: opts?.origin ?? origin,
    hash,
    description: 'feat: base commit',
    committedAt: '2026-12-15T10:00:00+08:00',
  });
  return { id: ev.id, hash };
}

before(() => {
  registerTestScope(scope);
  initScope(scope);
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ki-workspace-'));
  remoteDir = path.join(tmpRoot, 'remote.git');
  repoDir = path.join(tmpRoot, 'repo');
  otherDir = path.join(tmpRoot, 'other');
  fs.mkdirSync(repoDir, { recursive: true });

  git(['init', '--bare', remoteDir], tmpRoot);
  git(['init'], repoDir);
  git(['config', 'user.email', 'test@example.com'], repoDir);
  git(['config', 'user.name', 'Test'], repoDir);
  git(['config', 'commit.gpgsign', 'false'], repoDir);
  fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(repoDir, 'src', 'a.ts'), 'export const a = 1;\n');
  git(['add', '.'], repoDir);
  git(['commit', '-m', 'feat: base'], repoDir);
  git(['branch', '-M', 'main'], repoDir);
  git(['checkout', '-b', branch], repoDir);
  baseHash = git(['rev-parse', 'HEAD'], repoDir);

  // remote origin URL 匹配事件 origin；insteadOf 把 fetch/push 重写到本地 bare 远端
  git(['remote', 'add', 'origin', origin], repoDir);
  git(['config', `url.file://${remoteDir}.insteadOf`, origin], repoDir);
  git(['push', remoteDir, `${branch}:refs/heads/${branch}`], repoDir);

  // 第二个仓库克隆远端并追加一个提交，主仓库本地没有它 → 验证 fetch 路径
  execFileSync('git', ['clone', remoteDir, otherDir], { encoding: 'utf8' });
  git(['config', 'user.email', 'test@example.com'], otherDir);
  git(['config', 'user.name', 'Test'], otherDir);
  git(['config', 'commit.gpgsign', 'false'], otherDir);
  git(['checkout', branch], otherDir);
  fs.writeFileSync(path.join(otherDir, 'src', 'b.ts'), 'export const b = 2;\n');
  git(['add', '.'], otherDir);
  git(['commit', '-m', 'fix: second commit'], otherDir);
  secondHash = git(['rev-parse', 'HEAD'], otherDir);
  git(['push', 'origin', branch], otherDir);

  cfg = {
    dataDir: tmpRoot,
    chatDir: path.join(tmpRoot, 'chat'),
    llm: { baseURL: 'http://localhost', model: 'test-model', apiKey: 'k', supportsTools: true },
  } as KiConfig;
  setTargetDir(repoDir);
});

after(() => {
  const kbDir = getKbDir(scope);
  if (fs.existsSync(kbDir)) fs.rmSync(kbDir, { recursive: true, force: true });
  if (tmpRoot && fs.existsSync(tmpRoot)) fs.rmSync(tmpRoot, { recursive: true, force: true });
  cleanupTestConfig();
});

describe('① remote 归一化', () => {
  it('ssh / https 等价、去 .git 与 userinfo、拒绝非 http/ssh 协议', () => {
    assert.equal(normalizeRemoteUrl('git@github.com:team/monitor.git'), 'github.com/team/monitor');
    assert.equal(normalizeRemoteUrl('https://user:token@github.com/team/monitor.git'), 'github.com/team/monitor');
    assert.equal(normalizeRemoteUrl('ssh://git@github.com:22/team/monitor/'), 'github.com/team/monitor');
    assert.equal(normalizeRemoteUrl('/tmp/local/repo.git'), null);
    assert.equal(normalizeRemoteUrl('file:///tmp/repo.git'), null);
  });
});

describe('② 准备与复用', () => {
  it('无提交记录 → legacy，不落工作区', async () => {
    const ev = await createEvent(scope, { title: 'legacy', typeId: 'et_1' });
    const prep = await prepareEventWorkspace(scope, ev.id, { config: cfg });
    assert.equal(prep.mode, 'legacy');
    assert.equal(readEventWorkspace(scope, ev.id), null);
  });

  it('本地分支已包含锚点 → 创建 detached worktree；不改原仓库 HEAD / 分支 / 未提交文件', async () => {
    const dirty = path.join(repoDir, 'dirty.txt');
    fs.writeFileSync(dirty, 'keep me\n');
    const beforeCount = worktreeCount(repoDir);
    const ev = await makeEvent('创建');
    const prep = await prepareEventWorkspace(scope, ev.id, { config: cfg });
    assert.equal(prep.mode, 'workspace');
    assert.equal(prep.action, 'created');
    const ws = prep.workspace!;
    assert.equal(ws.commitHash, baseHash);
    assert.equal(ws.rootLabel, scope);
    assert.equal(ws.rootSource, 'scope');
    assert.equal(ws.relativeRoot, '');
    assert.equal(ws.worktreePath, getEventWorktreePath(scope, ev.id));
    assert.ok(fs.existsSync(path.join(ws.worktreePath, '.git')));
    assert.equal(git(['rev-parse', 'HEAD'], ws.worktreePath), baseHash);
    assert.equal(git(['rev-parse', '--abbrev-ref', 'HEAD'], repoDir), branch);
    assert.equal(git(['rev-parse', 'HEAD'], repoDir), baseHash);
    assert.equal(fs.readFileSync(dirty, 'utf8'), 'keep me\n');
    assert.equal(worktreeCount(repoDir), beforeCount + 1);
    fs.rmSync(dirty, { force: true });
  });

  it('已有有效工作区同提交 → 直接复用（不新增 worktree）', async () => {
    const ev = await makeEvent('复用');
    const first = await prepareEventWorkspace(scope, ev.id, { config: cfg });
    assert.equal(first.action, 'created');
    const countAfterFirst = worktreeCount(repoDir);
    const second = await prepareEventWorkspace(scope, ev.id, { config: cfg });
    assert.equal(second.action, 'reused');
    assert.equal(second.workspace!.worktreePath, first.workspace!.worktreePath);
    assert.equal(worktreeCount(repoDir), countAfterFirst);
  });

  it('本地缺提交、远端有 → fetch 后创建；无匹配 remote → REPO_NOT_FOUND', async () => {
    const ev = await makeEvent('远端提交', { hash: secondHash });
    assert.throws(() => git(['cat-file', '-e', `${secondHash}^{commit}`], repoDir), '主仓库本地不应已有远端提交对象');
    const prep = await prepareEventWorkspace(scope, ev.id, { config: cfg });
    assert.equal(prep.action, 'created');
    assert.equal(prep.workspace!.commitHash, secondHash);
    assert.equal(git(['rev-parse', 'HEAD'], prep.workspace!.worktreePath), secondHash);
    // 原仓库 HEAD 仍在原分支旧提交（不切分支 / 不动工作区）
    assert.equal(git(['rev-parse', 'HEAD'], repoDir), baseHash);

    const ev2 = await makeEvent('不匹配', { origin: 'https://github.com/other/repo.git' });
    await expectCode(() => prepareEventWorkspace(scope, ev2.id, { config: cfg }), 'EVENT_WORKSPACE_REPO_NOT_FOUND');
  });

  it('已有工作区 + 事件锚点更新 → 同路径更新（不建第二个 worktree）', async () => {
    const beforeCount = worktreeCount(repoDir);
    const ev = await makeEvent('更新');
    const created = await prepareEventWorkspace(scope, ev.id, { config: cfg });
    assert.equal(created.action, 'created');
    const afterCreateCount = worktreeCount(repoDir);
    assert.equal(afterCreateCount, beforeCount + 1);
    await appendCommitRecord(scope, ev.id, {
      branch, origin, hash: secondHash, description: 'fix: second commit',
      committedAt: '2026-12-15T11:00:00+08:00',
    });
    const updated = await prepareEventWorkspace(scope, ev.id, { config: cfg });
    assert.equal(updated.action, 'updated');
    assert.equal(updated.workspace!.worktreePath, created.workspace!.worktreePath);
    assert.equal(updated.workspace!.commitHash, secondHash);
    assert.equal(git(['rev-parse', 'HEAD'], updated.workspace!.worktreePath), secondHash);
    assert.equal(worktreeCount(repoDir), afterCreateCount);
  });

  it('并发准备 → 只创建一个 worktree，两次都成功', async () => {
    const beforeCount = worktreeCount(repoDir);
    const ev = await makeEvent('并发');
    const results = await Promise.all([
      prepareEventWorkspace(scope, ev.id, { config: cfg }),
      prepareEventWorkspace(scope, ev.id, { config: cfg }),
    ]);
    assert.deepEqual(results.map((r) => r.mode), ['workspace', 'workspace']);
    const actions = results.map((r) => (r.mode === 'workspace' ? r.action : '')).sort();
    assert.deepEqual(actions, ['created', 'reused']);
    assert.equal(worktreeCount(repoDir), beforeCount + 1);
  });

  it('配置目录为仓库子目录 → 记录 relativeRoot，工作区按子目录映射', async () => {
    setTargetDir(path.join(repoDir, 'src'));
    const ev = await makeEvent('子目录', { hash: secondHash });
    const prep = await prepareEventWorkspace(scope, ev.id, { config: cfg });
    assert.equal(prep.mode, 'workspace');
    assert.equal(prep.workspace!.relativeRoot, 'src');
    assert.ok(fs.existsSync(path.join(prep.workspace!.worktreePath, 'src', 'b.ts')));
    setTargetDir(repoDir);
  });

  it('无 hash / 分支不存在 / commit 不在分支历史 → 明确错误', async () => {
    // 无 hash：手写 sidecar（模拟老数据）
    const evNoHash = await createEvent(scope, { title: '无 hash', typeId: 'et_1' });
    fs.mkdirSync(getEventsDir(scope), { recursive: true });
    fs.writeFileSync(getCommitsPath(scope, evNoHash.id), JSON.stringify({
      version: 1, eventId: evNoHash.id, origin, branch,
      commits: [{ id: 'cmt_x', branch, description: 'old', reportedAt: 1 }], updatedAt: 1,
    }));
    await expectCode(() => prepareEventWorkspace(scope, evNoHash.id, { config: cfg }), 'EVENT_WORKSPACE_COMMIT_MISSING');

    const evNoBranch = await makeEvent('无分支', { branch: 'feat/missing' });
    await expectCode(() => prepareEventWorkspace(scope, evNoBranch.id, { config: cfg }), 'EVENT_WORKSPACE_BRANCH_NOT_FOUND');

    const evBadCommit = await makeEvent('坏提交', { hash: 'deadbeef'.repeat(5) });
    await expectCode(() => prepareEventWorkspace(scope, evBadCommit.id, { config: cfg }), 'EVENT_WORKSPACE_COMMIT_NOT_FOUND');
  });

  it('工作区目录被删 → 同路径重建（不残留失效记录）', async () => {
    setTargetDir(repoDir);
    const ev = await makeEvent('重建');
    const created = await prepareEventWorkspace(scope, ev.id, { config: cfg });
    assert.equal(created.action, 'created');
    fs.rmSync(created.workspace!.worktreePath, { recursive: true, force: true });
    const rebuilt = await prepareEventWorkspace(scope, ev.id, { config: cfg });
    assert.equal(rebuilt.action, 'created');
    assert.equal(rebuilt.workspace!.worktreePath, created.workspace!.worktreePath);
    assert.ok(fs.existsSync(rebuilt.workspace!.worktreePath));
  });
});

describe('③ 续跑校验与清理', () => {
  it('verifyEventWorkspaceForResume：提交前缀一致才通过，不一致 / 缺失抛 ANALYSIS_RESUME_UNAVAILABLE', async () => {
    const ev = await makeEvent('续跑');
    const prep = await prepareEventWorkspace(scope, ev.id, { config: cfg });
    assert.equal(prep.mode, 'workspace');
    const short = prep.workspace!.commitHash.slice(0, 8);
    const ok = await verifyEventWorkspaceForResume(scope, ev.id, short, { config: cfg });
    assert.equal(ok.mode, 'workspace');
    await expectCode(
      () => verifyEventWorkspaceForResume(scope, ev.id, '0000000', { config: cfg }),
      'ANALYSIS_RESUME_UNAVAILABLE',
    );
    await expectCode(
      () => verifyEventWorkspaceForResume(scope, ev.id, null, { config: cfg }),
      'ANALYSIS_RESUME_UNAVAILABLE',
    );
  });

  it('removeEventWorkspace 与删除事件清理工作树 + 记录', async () => {
    setTargetDir(repoDir);
    const ev = await makeEvent('删除清理');
    const prep = await prepareEventWorkspace(scope, ev.id, { config: cfg });
    const path1 = prep.workspace!.worktreePath;
    const beforeRemove = worktreeCount(repoDir);
    const out = await removeEventWorkspace(scope, ev.id);
    assert.equal(out.removed, true);
    assert.equal(fs.existsSync(path1), false);
    assert.equal(fs.existsSync(getEventWorkspacePath(scope, ev.id)), false);
    assert.equal(worktreeCount(repoDir), beforeRemove - 1);

    const ev2 = await makeEvent('删除事件');
    const prep2 = await prepareEventWorkspace(scope, ev2.id, { config: cfg });
    const path2 = prep2.workspace!.worktreePath;
    await transitionEvent(scope, { event: ev2.id, stage: '已关闭' });
    await deleteEvent(scope, { event: ev2.id, docAction: 'auto' });
    assert.equal(fs.existsSync(path2), false);
    assert.equal(fs.existsSync(getEventWorkspacePath(scope, ev2.id)), false);
  });

  it('删除事件遇工作区锁短时占用 → 等待重试并完成清理', async () => {
    const ev = await makeEvent('删除等待锁');
    const prep = await prepareEventWorkspace(scope, ev.id, { config: cfg });
    const wt = prep.workspace!.worktreePath;
    const before = worktreeCount(repoDir);
    await transitionEvent(scope, { event: ev.id, stage: '已关闭' });

    let release!: () => void;
    let entered!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const lockAcquired = new Promise<void>((resolve) => { entered = resolve; });
    const holding = withWorkspaceLock(scope, ev.id, 'test-hold-lock', async () => {
      entered();
      await gate;
    });
    await lockAcquired;

    const deleting = deleteEvent(scope, { event: ev.id, docAction: 'auto' });
    setTimeout(() => release(), 150);
    await Promise.all([holding, deleting]);

    assert.equal(fs.existsSync(wt), false);
    assert.equal(fs.existsSync(getEventWorkspacePath(scope, ev.id)), false);
    assert.equal(worktreeCount(repoDir), before - 1);
  });

  it('事件已删除时准备工作区先清理残留再抛 EVENT_NOT_FOUND', async () => {
    const ev = await makeEvent('事件已删清理');
    const prep = await prepareEventWorkspace(scope, ev.id, { config: cfg });
    const wt = prep.workspace!.worktreePath;
    removeEventFile(scope, ev.id);

    await expectCode(
      () => prepareEventWorkspace(scope, ev.id, { config: cfg }),
      'EVENT_NOT_FOUND',
    );
    assert.equal(fs.existsSync(wt), false);
    assert.equal(fs.existsSync(getEventWorkspacePath(scope, ev.id)), false);
  });

  it('复用分支在 prepare 期间事件被删除 → 清理工作区并抛 EVENT_NOT_FOUND', async () => {
    const ev = await makeEvent('复用被删');
    const prep = await prepareEventWorkspace(scope, ev.id, { config: cfg });
    const wt = prep.workspace!.worktreePath;
    const before = worktreeCount(repoDir);

    const pending = prepareEventWorkspace(scope, ev.id, { config: cfg });
    await waitForFile(workspaceLockFile(scope, ev.id));
    removeEventFile(scope, ev.id);

    await expectCode(() => pending, 'EVENT_NOT_FOUND');
    assert.equal(fs.existsSync(wt), false);
    assert.equal(fs.existsSync(getEventWorkspacePath(scope, ev.id)), false);
    assert.equal(worktreeCount(repoDir), before - 1);
  });

  it('事件 ID / relativeRoot 越界记录被拒绝，孤儿扫描不识别 ..', async () => {
    assert.equal(isSafeWorkspaceEventId('..'), false);
    assert.throws(() => getEventWorktreePath(scope, '..'));
    const eventsDir = getEventsDir(scope);
    fs.mkdirSync(eventsDir, { recursive: true });
    const stray = path.join(eventsDir, '...workspace.json');
    fs.writeFileSync(stray, '{}');
    assert.equal(listWorkspaceEventIds(scope).includes('..'), false);
    fs.rmSync(stray, { force: true });

    const ev = await makeEvent('越界记录');
    fs.writeFileSync(getEventWorkspacePath(scope, ev.id), JSON.stringify({
      version: 1,
      eventId: ev.id,
      origin,
      branch,
      sourceRoot: path.join(repoDir, '..', '..'),
      rootLabel: scope,
      rootSource: 'scope',
      repoRoot: repoDir,
      relativeRoot: '../../',
      worktreePath: getEventWorktreePath(scope, ev.id),
      commitHash: baseHash,
      commitTitle: 'feat: bad',
      createdAt: 1,
      updatedAt: 1,
    }));
    assert.equal(readEventWorkspace(scope, ev.id), null);
  });

  it('已有分析在跑时禁止切换工作区到新提交', async () => {
    const ev = await makeEvent('运行中不切换');
    const prep = await prepareEventWorkspace(scope, ev.id, { config: cfg });
    const wt = prep.workspace!.worktreePath;
    await appendCommitRecord(scope, ev.id, {
      branch, origin, hash: secondHash, description: 'fix: second commit',
      committedAt: '2026-12-15T11:00:00+08:00',
    });
    await expectCode(
      () => prepareEventWorkspace(scope, ev.id, { config: cfg, draftRunning: true }),
      'EVENT_WORKSPACE_BUSY',
    );
    assert.equal(git(['rev-parse', 'HEAD'], wt), baseHash);
    assert.equal(readEventWorkspace(scope, ev.id)?.commitHash, baseHash);
  });

  it('配置根暂不可用 / 未授权时保留已有工作区', async () => {
    const ev = await makeEvent('保留工作区');
    const prep = await prepareEventWorkspace(scope, ev.id, { config: cfg });
    const wt = prep.workspace!.worktreePath;
    setTargetDir(otherDir);
    try {
      await expectCode(
        () => prepareEventWorkspace(scope, ev.id, { config: cfg }),
        'EVENT_WORKSPACE_REPO_NOT_FOUND',
      );
      assert.equal(fs.existsSync(wt), true);
      assert.ok(readEventWorkspace(scope, ev.id));
    } finally {
      setTargetDir(repoDir);
    }
  });

  it('续跑时 commits sidecar 缺失且存在工作区记录 → ANALYSIS_RESUME_UNAVAILABLE', async () => {
    const ev = await makeEvent('续跑缺提交');
    const prep = await prepareEventWorkspace(scope, ev.id, { config: cfg });
    const short = prep.workspace!.commitHash.slice(0, 8);
    fs.rmSync(getCommitsPath(scope, ev.id), { force: true });
    await expectCode(
      () => verifyEventWorkspaceForResume(scope, ev.id, short, { config: cfg }),
      'ANALYSIS_RESUME_UNAVAILABLE',
    );
  });

  it('cleanupOrphanEventWorkspaces 清掉无主工作树目录与孤儿记录', async () => {
    const orphanDir = path.join(getEventWorktreesDir(scope), 'evt_orphan');
    fs.mkdirSync(orphanDir, { recursive: true });
    const res = await cleanupOrphanEventWorkspaces({ config: cfg });
    assert.equal(fs.existsSync(orphanDir), false);
    assert.ok(res.removedDirs >= 1);
  });
});
