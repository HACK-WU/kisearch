/**
 * dir-sync-branch.test.ts —— 目录分支切换（REQ-20261214-001 · 工作项 4/7）
 *
 * 覆盖：
 *   ① 本地已有分支 → `git switch` 成功；② 仅远端有 → 建跟踪分支；
 *   ③ 同分支 → switched:false；④ 脏工作区 → DIRTY_BLOCKED 且 HEAD 不变；
 *   ⑤ 分支不存在 → BRANCH_NOT_FOUND；⑥ 非法分支名 / 只读库 → 不建任务；
 *   ⑦ 无 origin + 本地无分支 → NO_REMOTE；⑧ 切换不写 lastSync（台账结果不被污染）；
 *   ⑨ `describeDirSync` 下发脱敏后的 remoteUrl（凭据不出服务端）。
 *
 * 运行：npx jiti test/dir-sync-branch.test.ts
 */

import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

import { describeDirSync, runDirBranchSwitch } from '../src/lib/dir-sync-runner.js';
import { findDirSyncEntry, saveDirSyncEntry } from '../src/lib/dir-sync-registry.js';
import { listTaskRecords } from '../src/lib/task-registry.js';
import type { KiConfig } from '../src/lib/config.js';

const GIT = spawnSync('git', ['--version'], { encoding: 'utf8' }).status === 0;
const SKIP = GIT ? false : '本机没有 git';

let root = '';
let kiDir = '';
let remote = '';
let other = '';
let work = '';
let masked = '';
let localOnly = '';
let shallow = '';
let cfg: KiConfig;

function git(cwd: string, ...args: string[]): string {
  const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...args], {
    cwd, encoding: 'utf8', env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_ASKPASS: 'true' },
  });
  assert.equal(r.status, 0, `git ${args.join(' ')} 失败：${r.stderr}`);
  return (r.stdout ?? '').trim();
}

function head(cwd: string): string {
  return git(cwd, 'rev-parse', 'HEAD');
}

function currentBranch(cwd: string): string {
  return git(cwd, 'rev-parse', '--abbrev-ref', 'HEAD');
}

function tasksOf(scope: string): Array<{ operation: string; state: string; params?: { dirName?: string; dirAction?: string } }> {
  return listTaskRecords(cfg)
    .filter((t) => t.scope === scope)
    .map((t) => ({ operation: t.operation, state: t.state, params: t.params }));
}

before(() => {
  if (!GIT) return;
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'ki-dir-branch-'));
  kiDir = path.join(root, 'ki-home');
  fs.mkdirSync(kiDir, { recursive: true });
  remote = path.join(root, 'remote.git');
  work = path.join(root, 'work');

  // 远端 main + dev（推送两条分支），再 clone 出 work / other
  git(root, 'init', '--bare', '-b', 'main', remote);
  git(root, 'init', '-b', 'main', 'seed');
  fs.writeFileSync(path.join(root, 'seed', 'a.ts'), 'a\n', 'utf-8');
  git(path.join(root, 'seed'), 'add', '.');
  git(path.join(root, 'seed'), 'commit', '-m', 'init');
  git(path.join(root, 'seed'), 'remote', 'add', 'origin', remote);
  git(path.join(root, 'seed'), 'push', '-u', 'origin', 'main');

  other = path.join(root, 'other');
  git(root, 'clone', remote, other);
  git(other, 'switch', '-c', 'dev');
  fs.writeFileSync(path.join(other, 'dev.ts'), 'dev\n', 'utf-8');
  git(other, 'add', '.');
  git(other, 'commit', '-m', 'dev only');
  git(other, 'push', '-u', 'origin', 'dev');
  git(other, 'switch', '-c', 'remote-only');
  fs.writeFileSync(path.join(other, 'r.ts'), 'r\n', 'utf-8');
  git(other, 'add', '.');
  git(other, 'commit', '-m', 'remote only branch');
  git(other, 'push', '-u', 'origin', 'remote-only');

  git(root, 'clone', remote, work);
  git(work, 'fetch', 'origin');
  git(work, 'switch', 'dev');   // 本地建立 dev（跟踪 origin/dev）
  git(work, 'switch', 'main');

  // 浅克隆（--depth 1 走 file:// 才会真正生效）：验证"仅远端分支"在浅仓库也能建跟踪
  shallow = path.join(root, 'shallow');
  git(root, 'clone', '--depth', '1', '--branch', 'main', `file://${remote}`, shallow);

  // 无 origin 的本地仓库（验证 NO_REMOTE 与 remoteUrl=null）
  localOnly = path.join(root, 'local-only');
  git(root, 'init', '-b', 'main', localOnly);
  fs.writeFileSync(path.join(localOnly, 'x.ts'), 'x\n', 'utf-8');
  git(localOnly, 'add', '.');
  git(localOnly, 'commit', '-m', 'local');

  // 地址带凭据的 clone（验证服务端脱敏；不 fetch，只读 config）
  masked = path.join(root, 'masked');
  git(root, 'clone', remote, masked);
  git(masked, 'remote', 'set-url', 'origin', 'https://user:topsecret@example.invalid/org/repo.git');

  cfg = {
    dataDir: path.join(root, 'kb'),
    scopes: { mem: {}, ro: {} },
    scopeReadonly: ['ro'],
    _configPath: path.join(root, 'config.yaml'),
  } as unknown as KiConfig;
  fs.mkdirSync(cfg.dataDir!, { recursive: true });
});

after(() => {
  if (root) fs.rmSync(root, { recursive: true, force: true });
});

describe('分支切换', { skip: SKIP }, () => {
  it('① 本地已有分支 → switch 成功，HEAD 落在 dev 的提交上', async () => {
    const devHead = git(work, 'rev-parse', 'dev');
    const r = await runDirBranchSwitch({ config: cfg, scope: 'mem', dir: work, branch: 'dev' }, { kiDir });
    assert.equal(r.ok, true, JSON.stringify(r));
    if (!r.ok) return;
    assert.equal(r.switched, true);
    assert.equal(currentBranch(work), 'dev');
    assert.equal(head(work), devHead);
    assert.equal(tasksOf('mem').at(-1)?.operation, 'dir-sync');
    // REQ-20261217-002：切换分支写 dirAction=branch（与同步区分，不冒充「同步成功」）
    assert.equal(tasksOf('mem').at(-1)?.params?.dirAction, 'branch');
    assert.equal(tasksOf('mem').at(-1)?.params?.dirName, path.basename(work));
  });

  it('② 仅远端有 → 建跟踪分支并切换', async () => {
    assert.equal(currentBranch(work), 'dev');
    const r = await runDirBranchSwitch({ config: cfg, scope: 'mem', dir: work, branch: 'remote-only' }, { kiDir });
    assert.equal(r.ok, true, JSON.stringify(r));
    if (!r.ok) return;
    assert.equal(r.switched, true);
    assert.equal(currentBranch(work), 'remote-only');
    assert.equal(git(work, 'rev-parse', '--abbrev-ref', '@{u}'), 'origin/remote-only');
  });

  it('③ 同分支 → switched:false，脏工作区也不报错、不动文件', async () => {
    fs.writeFileSync(path.join(work, 'in-progress.txt'), 'wip\n', 'utf-8');
    const before = head(work);
    const r = await runDirBranchSwitch({ config: cfg, scope: 'mem', dir: work, branch: 'remote-only' }, { kiDir });
    assert.equal(r.ok, true, JSON.stringify(r));
    if (!r.ok) return;
    assert.equal(r.switched, false);
    assert.equal(head(work), before);
    assert.equal(fs.existsSync(path.join(work, 'in-progress.txt')), true);
    fs.rmSync(path.join(work, 'in-progress.txt'));
  });

  it('④ 脏工作区切别的分支 → DIRTY_BLOCKED，HEAD 与文件不变', async () => {
    fs.writeFileSync(path.join(work, 'a.ts'), 'changed\n', 'utf-8');
    fs.writeFileSync(path.join(work, 'untracked.txt'), 'u\n', 'utf-8');
    const before = head(work);
    const r = await runDirBranchSwitch({ config: cfg, scope: 'mem', dir: work, branch: 'main' }, { kiDir });
    assert.equal(r.ok, false);
    if (r.ok) return;
    assert.equal(r.code, 'DIRTY_BLOCKED');
    assert.equal(head(work), before);
    assert.equal(currentBranch(work), 'remote-only');
    assert.equal(fs.readFileSync(path.join(work, 'a.ts'), 'utf-8'), 'changed\n');
    git(work, 'restore', 'a.ts');
    fs.rmSync(path.join(work, 'untracked.txt'));
    git(work, 'switch', 'main');
  });

  it('⑤ 分支不存在 → BRANCH_NOT_FOUND，HEAD 不变', async () => {
    const before = head(work);
    const r = await runDirBranchSwitch({ config: cfg, scope: 'mem', dir: work, branch: 'no-such-branch' }, { kiDir });
    assert.equal(r.ok, false);
    if (r.ok) return;
    assert.equal(r.code, 'BRANCH_NOT_FOUND');
    assert.equal(head(work), before);
  });

  it('⑥ 非法分支名 / 只读库 → 直接拒绝且不建任务', async () => {
    const beforeTasks = tasksOf('mem').length;
    const bad = await runDirBranchSwitch({ config: cfg, scope: 'mem', dir: work, branch: '-rf' }, { kiDir });
    assert.equal(bad.ok, false);
    if (bad.ok) return;
    assert.equal(bad.code, 'BRANCH_INVALID');
    assert.equal(tasksOf('mem').length, beforeTasks, '非法输入不应占用任务台账');

    const ro = await runDirBranchSwitch({ config: cfg, scope: 'ro', dir: work, branch: 'main' }, { kiDir });
    assert.equal(ro.ok, false);
    if (ro.ok) return;
    assert.equal(ro.code, 'SCOPE_READONLY');
    assert.equal(tasksOf('ro').length, 0);
  });

  it('⑪ 浅克隆仓库：仅远端分支也能建跟踪并切换', async () => {
    const r = await runDirBranchSwitch({ config: cfg, scope: 'mem', dir: shallow, branch: 'dev' }, { kiDir });
    assert.equal(r.ok, true, JSON.stringify(r));
    if (!r.ok) return;
    assert.equal(r.switched, true);
    assert.equal(currentBranch(shallow), 'dev');
  });

  it('⑦ 无 origin 且本地无该分支 → NO_REMOTE', async () => {
    const r = await runDirBranchSwitch({ config: cfg, scope: 'mem', dir: localOnly, branch: 'dev' }, { kiDir });
    assert.equal(r.ok, false);
    if (r.ok) return;
    assert.equal(r.code, 'NO_REMOTE');
  });

  it('⑧ 切换不写 lastSync（不污染“上次同步”口径）', async () => {
    saveDirSyncEntry(cfg, { scope: 'mem', dir: work, schedule: { enabled: false, mode: 'interval', intervalValue: 30, intervalUnit: 'minute' } }, { kiDir });
    assert.equal(findDirSyncEntry('mem', work, { kiDir })?.lastSync, undefined);
    const r = await runDirBranchSwitch({ config: cfg, scope: 'mem', dir: work, branch: 'dev' }, { kiDir });
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(findDirSyncEntry('mem', work, { kiDir })?.lastSync, undefined, '切换不应写 lastSync');
  });

  it('⑩ fetch 失败的错误文案不带凭据（git 会把 remote 原样写进 stderr）', async () => {
    const r = await runDirBranchSwitch(
      { config: cfg, scope: 'mem', dir: masked, branch: 'no-such-branch' },
      { kiDir, timeoutMs: 15_000 },
    );
    assert.equal(r.ok, false, JSON.stringify(r));
    if (r.ok) return;
    assert.equal(/topsecret/.test(r.error), false, `错误文案泄漏凭据：${r.error}`);
  });
});

describe('状态字段', { skip: SKIP }, () => {
  it('⑨ describeDirSync 下发脱敏 remoteUrl；无 origin 为 null', () => {
    const s = describeDirSync('mem', masked, { kiDir });
    assert.equal(s.ok, true, JSON.stringify(s));
    if (!s.ok) return;
    assert.equal(s.value.remoteUrl, 'https://***@example.invalid/org/repo.git');
    assert.equal(s.value.remoteUrl?.includes('topsecret'), false);

    const none = describeDirSync('mem', localOnly, { kiDir });
    assert.equal(none.ok, true, JSON.stringify(none));
    if (!none.ok) return;
    assert.equal(none.value.remoteUrl, null);
  });
});
