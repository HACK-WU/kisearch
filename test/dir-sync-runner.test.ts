/**
 * dir-sync-runner.test.ts —— 目录同步执行层（切片 5 · 工作项 3）
 *
 * 覆盖：
 *   ① 手动同步成功 → 任务台账 `dir-sync` 有 succeeded 记录，台账 lastSync 记录 before/after；
 *   ② 分叉 / 脏树失败 → 任务 failed + 台账 failed，HEAD 与工作区不变（git-sync 已保证，这里验账）；
 *   ③ 只读库 → SCOPE_READONLY，且**不建任务**；
 *   ④ 非 git / 不存在 → 结构化错误，不建任务（不把"校验失败"记成同步失败）。
 *
 * 运行：npx jiti test/dir-sync-runner.test.ts
 */

import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

import { runDirSync } from '../src/lib/dir-sync-runner.js';
import { findDirSyncEntry, saveDirSyncEntry } from '../src/lib/dir-sync-registry.js';
import { listTaskRecords } from '../src/lib/task-registry.js';
import type { KiConfig } from '../src/lib/config.js';

const GIT = spawnSync('git', ['--version'], { encoding: 'utf8' }).status === 0;

let root = '';
let kiDir = '';
let remote = '';
let work = '';
let other = '';
let cfg: KiConfig;

function git(cwd: string, ...args: string[]): string {
  const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...args], {
    cwd, encoding: 'utf8', env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_ASKPASS: 'true' },
  });
  assert.equal(r.status, 0, `git ${args.join(' ')} 失败：${r.stderr}`);
  return (r.stdout ?? '').trim();
}

function tasksOf(scope: string): Array<{ operation: string; state: string; params?: { dirName?: string; dirAction?: string } }> {
  return listTaskRecords(cfg)
    .filter((t) => t.scope === scope)
    .map((t) => ({ operation: t.operation, state: t.state, params: t.params }));
}

before(() => {
  if (!GIT) return;
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'ki-dir-sync-run-'));
  kiDir = path.join(root, 'ki-home');
  fs.mkdirSync(kiDir, { recursive: true });
  remote = path.join(root, 'remote.git');
  work = path.join(root, 'work');
  other = path.join(root, 'other');
  git(root, 'init', '--bare', '-b', 'main', remote);
  git(root, 'init', '-b', 'main', 'work');
  fs.writeFileSync(path.join(work, 'a.ts'), 'a\n', 'utf-8');
  git(work, 'add', '.');
  git(work, 'commit', '-m', 'init');
  git(work, 'remote', 'add', 'origin', remote);
  git(work, 'push', '-u', 'origin', 'main');
  git(root, 'clone', remote, other);

  cfg = {
    dataDir: path.join(kiDir, 'kb'),
    scopes: { mem: {} },
    scopeReadonly: [],
    _configPath: path.join(root, 'config.yaml'),
  } as unknown as KiConfig;
  fs.mkdirSync(cfg.dataDir!, { recursive: true });
});

after(() => {
  if (root) fs.rmSync(root, { recursive: true, force: true });
});

describe('① 成功路径', { skip: GIT ? false : '本机没有 git' }, () => {
  it('干净落后 → 快进成功：任务 succeeded + 台账记录 before/after', async () => {
    saveDirSyncEntry(cfg, { scope: 'mem', dir: work, schedule: { enabled: false, mode: 'interval', intervalValue: 30, intervalUnit: 'minute' } }, { kiDir });
    fs.writeFileSync(path.join(other, 'b.ts'), 'b\n', 'utf-8');
    git(other, 'add', '.');
    git(other, 'commit', '-m', 'remote');
    git(other, 'push', 'origin', 'main');

    const r = await runDirSync({ config: cfg, scope: 'mem', dir: work, trigger: 'manual' }, { kiDir });
    assert.equal(r.ok, true, JSON.stringify(r));
    if (!r.ok) return;
    assert.equal(r.changed, true);
    assert.notEqual(r.before, r.after);
    assert.equal(fs.existsSync(path.join(work, 'b.ts')), true);

    const entry = findDirSyncEntry('mem', work, { kiDir });
    assert.equal(entry?.lastSync?.outcome, 'succeeded');
    assert.equal(entry?.lastSync?.after, r.after);
    const tasks = tasksOf('mem');
    assert.ok(tasks.some((t) => t.operation === 'dir-sync' && t.state === 'succeeded'), JSON.stringify(tasks));
    // REQ-20261217-002：台账落目录 basename（不落绝对路径），供任务列表显示「目录同步 · work」
    const done = tasks.find((t) => t.operation === 'dir-sync' && t.state === 'succeeded');
    assert.equal(done?.params?.dirName, path.basename(work), '成功任务必须写 params.dirName');
    assert.equal(done?.params?.dirAction, 'sync', '同步任务必须写 dirAction=sync');
  });

  it('再次同步已是最新 → 仍然成功但 changed=false', async () => {
    const r = await runDirSync({ config: cfg, scope: 'mem', dir: work, trigger: 'manual' }, { kiDir });
    assert.equal(r.ok, true);
    if (!r.ok) return;
    assert.equal(r.changed, false);
  });
});

describe('② 失败路径要留痕', { skip: GIT ? false : '本机没有 git' }, () => {
  it('本地与远端分叉 → DIVERGED：任务 failed + 台账 failed，HEAD 不动', async () => {
    fs.writeFileSync(path.join(work, 'local.ts'), 'l\n', 'utf-8');
    git(work, 'add', '.');
    git(work, 'commit', '-m', 'local');
    fs.writeFileSync(path.join(other, 'r2.ts'), 'r\n', 'utf-8');
    git(other, 'add', '.');
    git(other, 'commit', '-m', 'remote-2');
    git(other, 'push', 'origin', 'main');

    const head = git(work, 'rev-parse', 'HEAD');
    const r = await runDirSync({ config: cfg, scope: 'mem', dir: work, trigger: 'manual' }, { kiDir });
    assert.equal(r.ok, false);
    assert.equal((r as { code: string }).code, 'DIVERGED');
    assert.equal(git(work, 'rev-parse', 'HEAD'), head);
    assert.equal(findDirSyncEntry('mem', work, { kiDir })?.lastSync?.code, 'DIVERGED');
    assert.ok(tasksOf('mem').some((t) => t.operation === 'dir-sync' && t.state === 'failed'));
  });
});

describe('③④ 前置校验不建任务', { skip: GIT ? false : '本机没有 git' }, () => {
  it('只读库 → 不因知识库只读拒绝（REQ-20261222-001 / REQ-09：代码目录操作与 KB 只读无关）', async () => {
    const readonlyCfg = { ...cfg, scopeReadonly: ['ro'], scopes: { ro: {} } } as unknown as KiConfig;
    const r = await runDirSync({ config: readonlyCfg, scope: 'ro', dir: work, trigger: 'manual' }, { kiDir });
    // 进入 git 流程（本仓库上一步已制造分叉 → DIVERGED），但绝不再是 SCOPE_READONLY
    assert.equal(r.ok, false, JSON.stringify(r));
    assert.equal((r as { code?: string }).code, 'DIVERGED', JSON.stringify(r));
  });

  it('普通目录 → NOT_GIT；不存在 → DIR_UNREADABLE', async () => {
    const plain = path.join(root, 'plain');
    fs.mkdirSync(plain, { recursive: true });
    const a = await runDirSync({ config: cfg, scope: 'mem', dir: plain, trigger: 'manual' }, { kiDir });
    assert.equal((a as { code: string }).code, 'NOT_GIT');
    const b = await runDirSync({ config: cfg, scope: 'mem', dir: path.join(root, 'nope'), trigger: 'manual' }, { kiDir });
    assert.equal((b as { code: string }).code, 'DIR_UNREADABLE');
  });
});
