/**
 * git-sync.test.ts —— 目录 git 快进（切片 5 · 工作项 1）
 *
 * 用**真实仓库**（本地 bare remote + 两个 clone）验证，不 mock git：
 *   ① 状态：分支 / upstream / ahead / behind / dirty，未 fetch 时 behind 保持旧引用口径；
 *   ② 快进：干净落后 → HEAD 前进且文件到位；再跑一次 changed=false（"已是最新"）；
 *   ③ 分叉：两边都有提交 → DIVERGED，HEAD 与工作区**不变**；
 *   ④ 脏树阻挡：远端改了同一文件、本地有未提交改动 → DIRTY_BLOCKED，工作区逐字不变；
 *   ⑤ 非 git / 无 upstream / 不存在 → 结构化错误码；
 *   ⑥ 子目录映射：拉的是仓库根（`repoRoot`），不是子目录。
 *
 * 无 git 可执行文件时整体跳过（skip），不让环境差异把套件弄红。
 *
 * 运行：npx jiti test/git-sync.test.ts
 */

import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

import { fastForwardDir, inspectGitDir, isGitDir } from '../src/lib/git-sync.js';

const GIT = (() => {
  const r = spawnSync('git', ['--version'], { encoding: 'utf8' });
  return r.status === 0;
})();

let root = '';
let remote = '';
let work = '';
let other = '';

function git(cwd: string, ...args: string[]): string {
  // `commit.gpgsign=false`：本机可能全局开了签名，测试仓库无 key 会直接失败
  const r = spawnSync('git', [
    '-c', 'user.name=test', '-c', 'user.email=test@example.test', '-c', 'commit.gpgsign=false',
    ...args,
  ], {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_ASKPASS: 'true' },
  });
  assert.equal(r.status, 0, `git ${args.join(' ')} 失败：${r.stderr}`);
  return (r.stdout ?? '').trim();
}

before(() => {
  if (!GIT) return;
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'ki-git-sync-'));
  remote = path.join(root, 'remote.git');
  work = path.join(root, 'work');
  other = path.join(root, 'other');
  git(root, 'init', '--bare', '-b', 'main', remote);
  git(root, 'init', '-b', 'main', 'work');
  fs.mkdirSync(path.join(work, 'src'), { recursive: true });
  fs.writeFileSync(path.join(work, 'src', 'a.ts'), 'export const a = 1;\n', 'utf-8');
  git(work, 'add', '.');
  git(work, 'commit', '-m', 'init');
  git(work, 'remote', 'add', 'origin', remote);
  git(work, 'push', '-u', 'origin', 'main');
  git(root, 'clone', remote, other);
});

after(() => {
  if (root) fs.rmSync(root, { recursive: true, force: true });
});

describe('① 状态', { skip: GIT ? false : '本机没有 git' }, () => {
  it('干净仓库：分支 main、有 upstream、ahead/behind 都是 0、不脏', () => {
    const r = inspectGitDir(work, { fetch: false });
    assert.equal(r.ok, true);
    if (!r.ok) return;
    assert.equal(r.value.repoRoot, fs.realpathSync(work));
    assert.equal(r.value.branch, 'main');
    assert.equal(r.value.upstream, 'origin/main');
    assert.equal(r.value.ahead, 0);
    assert.equal(r.value.behind, 0);
    assert.equal(r.value.dirty, false);
  });

  it('远端有新提交：fetch 后 behind=1，不 fetch 时仍是旧引用口径', () => {
    fs.writeFileSync(path.join(other, 'b.ts'), 'export const b = 2;\n', 'utf-8');
    git(other, 'add', '.');
    git(other, 'commit', '-m', 'remote-ahead');
    git(other, 'push', 'origin', 'main');

    const stale = inspectGitDir(work, { fetch: false });
    assert.equal(stale.ok, true);
    if (!stale.ok) return;
    assert.equal(stale.value.behind, 0, '未 fetch 不得凭空知道远端有新提交');

    const fresh = inspectGitDir(work, { fetch: true });
    assert.equal(fresh.ok, true);
    if (!fresh.ok) return;
    assert.equal(fresh.value.behind, 1);
    assert.equal(fresh.value.ahead, 0);
  });
});

describe('② 快进', { skip: GIT ? false : '本机没有 git' }, () => {
  it('落后 1 个提交 → 快进成功，文件到位；再跑一次 changed=false', () => {
    const before = git(work, 'rev-parse', 'HEAD');
    const r = fastForwardDir(work);
    assert.equal(r.ok, true, JSON.stringify(r));
    if (!r.ok) return;
    assert.equal(r.value.changed, true);
    assert.equal(r.value.advanced, 1);
    assert.notEqual(r.value.after, before);
    assert.equal(fs.existsSync(path.join(work, 'b.ts')), true, '快进后远端文件必须到位');

    const again = fastForwardDir(work);
    assert.equal(again.ok, true);
    if (!again.ok) return;
    assert.equal(again.value.changed, false, '已是最新应报 changed=false，不制造"又同步了一次"的错觉');
  });

  it('子目录调用：拉的是仓库根', () => {
    fs.writeFileSync(path.join(other, 'c.ts'), 'export const c = 3;\n', 'utf-8');
    git(other, 'add', '.');
    git(other, 'commit', '-m', 'remote-ahead-2');
    git(other, 'push', 'origin', 'main');

    const r = fastForwardDir(path.join(work, 'src'));
    assert.equal(r.ok, true, JSON.stringify(r));
    if (!r.ok) return;
    assert.equal(r.value.repoRoot, fs.realpathSync(work));
    assert.equal(fs.existsSync(path.join(work, 'c.ts')), true);
  });
});

describe('③ 分叉 / 脏树（都必须"什么都不做"）', { skip: GIT ? false : '本机没有 git' }, () => {
  it('本地与远端各有新提交 → DIVERGED，HEAD 不变', () => {
    fs.writeFileSync(path.join(work, 'local.ts'), 'local\n', 'utf-8');
    git(work, 'add', '.');
    git(work, 'commit', '-m', 'local-ahead');
    fs.writeFileSync(path.join(other, 'remote2.ts'), 'remote\n', 'utf-8');
    git(other, 'add', '.');
    git(other, 'commit', '-m', 'remote-ahead-3');
    git(other, 'push', 'origin', 'main');

    const head = git(work, 'rev-parse', 'HEAD');
    const r = fastForwardDir(work);
    assert.equal(r.ok, false);
    assert.equal((r as { code: string }).code, 'DIVERGED');
    assert.equal(git(work, 'rev-parse', 'HEAD'), head);
    assert.equal(fs.existsSync(path.join(work, 'remote2.ts')), false, '分叉时不得写入任何远端文件');
  });

  it('本地未提交改动会被远端覆盖 → DIRTY_BLOCKED，工作区逐字不变', () => {
    // 先把本地分叉的快进停掉：reset 到远端挂起的旧点不影响本用例（用新目录更干净）
    const dirtyRoot = path.join(root, 'dirty');
    git(root, 'clone', remote, dirtyRoot);
    // 本地改 a.ts 不提交
    fs.writeFileSync(path.join(dirtyRoot, 'a.ts'), 'LOCAL-UNCOMMITTED\n', 'utf-8');
    // 远端也改 a.ts 并推送
    fs.writeFileSync(path.join(other, 'a.ts'), 'REMOTE-CHANGE\n', 'utf-8');
    git(other, 'add', '.');
    git(other, 'commit', '-m', 'remote-touch-a');
    git(other, 'push', 'origin', 'main');

    const head = git(dirtyRoot, 'rev-parse', 'HEAD');
    const r = fastForwardDir(dirtyRoot);
    assert.equal(r.ok, false);
    assert.equal((r as { code: string }).code, 'DIRTY_BLOCKED', JSON.stringify(r));
    assert.equal(git(dirtyRoot, 'rev-parse', 'HEAD'), head, '失败时 HEAD 不得移动');
    assert.equal(fs.readFileSync(path.join(dirtyRoot, 'a.ts'), 'utf-8').trim(), 'LOCAL-UNCOMMITTED');
  });
});

describe('④ 边界：非 git / 无 upstream / 不存在', { skip: GIT ? false : '本机没有 git' }, () => {
  it('普通目录 → NOT_GIT；isGitDir=false', () => {
    const plain = path.join(root, 'plain');
    fs.mkdirSync(plain, { recursive: true });
    const r = inspectGitDir(plain);
    assert.equal(r.ok, false);
    assert.equal((r as { code: string }).code, 'NOT_GIT');
    assert.equal(isGitDir(plain), false);
    assert.equal(isGitDir(work), true);
  });

  it('没有 upstream 的分支 → NO_UPSTREAM（不猜 origin/main）', () => {
    const lone = path.join(root, 'lone');
    git(root, 'init', '-b', 'main', 'lone');
    fs.writeFileSync(path.join(lone, 'x.ts'), 'x\n', 'utf-8');
    git(lone, 'add', '.');
    git(lone, 'commit', '-m', 'only');

    const r = fastForwardDir(lone);
    assert.equal(r.ok, false);
    assert.equal((r as { code: string }).code, 'NO_UPSTREAM');
  });

  it('目录不存在 → DIR_UNREADABLE', () => {
    const r = inspectGitDir(path.join(root, 'nope'));
    assert.equal(r.ok, false);
    assert.equal((r as { code: string }).code, 'DIR_UNREADABLE');
  });
});
