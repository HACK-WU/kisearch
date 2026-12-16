/**
 * `commit add` 测试：真实本地 git 仓库 + 本地 mock `/open/v1/events/commit`。
 *
 * 守的是：
 *   1. 默认只报 HEAD，branch / 归一后的 origin / 完整 hash / committedAt / 提交信息正确；
 *   2. `--range` / `--since` 从旧到新补报、互斥、空范围报错；`--description` 仅单条覆盖；
 *   3. 同 hash 重跑为已存在（duplicate）、不重复新增；
 *   4. detach / 非仓库 / 无 origin / 旧服务端能力缺失 / 部分失败输出；
 *   5. origin 归一规则（SSH→HTTPS、去凭证、保留 http(s) 协议）。
 *
 * 运行：npm test（会先 build）
 */

import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { execFileSync } from 'node:child_process';

import { parseArgs } from '../dist/args.js';
import { runCommit, normalizeOrigin } from '../dist/commands/commit.js';
import { assertCommitCapability, pingRemote } from '../dist/http.js';
import { ClientError } from '../dist/errors.js';

let server;
let base;
let repoDir;
let commitHashes = [];
const state = {
  calls: [],
  queryScopes: [],
  duplicateHashes: new Set(),
  failHash: null,
  capability: true,
};
let nextId = 0;

function remote(overrides = {}) {
  return { name: 'test', url: base, token: 'tok', source: 'config', ...overrides };
}

function git(args, cwd = repoDir) {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

function makeRemoteRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ki-client-commit-'));
  git(['init', '-b', 'feat/commit-test'], dir);
  git(['config', 'user.email', 'dev@example.com'], dir);
  git(['config', 'user.name', 'Dev'], dir);
  git(['config', 'commit.gpgsign', 'false'], dir);
  git(['remote', 'add', 'origin', 'git@github.com:team/demo.git'], dir);

  const commits = [
    { msg: 'feat: first commit\n\nbody of first', date: '2026-12-14T10:00:00+08:00' },
    { msg: 'fix: second commit', date: '2026-12-15T11:00:00+08:00' },
    { msg: 'docs: third commit', date: '2026-12-15T12:00:00+08:00' },
  ];
  const hashes = [];
  for (const c of commits) {
    fs.writeFileSync(path.join(dir, `${hashes.length}.txt`), `${c.msg}\n`, 'utf8');
    git(['add', '.'], dir);
    execFileSync('git', ['commit', '-m', c.msg], {
      cwd: dir,
      env: { ...process.env, GIT_AUTHOR_DATE: c.date, GIT_COMMITTER_DATE: c.date },
      stdio: 'ignore',
    });
    hashes.push(git(['rev-parse', 'HEAD'], dir));
  }
  return { dir, hashes };
}

/** 捕获 stdout（runCommit 人读输出走 console.log） */
function capture(fn) {
  const lines = [];
  const original = console.log;
  console.log = (...parts) => lines.push(parts.join(' '));
  return Promise.resolve()
    .then(fn)
    .then((code) => ({ code, out: lines.join('\n') }))
    .finally(() => { console.log = original; });
}

function expectCode(fn, code) {
  try {
    fn();
  } catch (err) {
    assert.ok(err instanceof ClientError, `期望 ClientError，实际 ${err?.constructor?.name}`);
    assert.equal(err.code, code, `期望 ${code}，实际 ${err.code}：${err.message}`);
    return err;
  }
  assert.fail(`期望抛出 ${code}，实际没有抛`);
}

async function expectRejectsCode(fn, code) {
  try {
    await fn();
  } catch (err) {
    assert.ok(err instanceof ClientError, `期望 ClientError，实际 ${err?.constructor?.name}`);
    assert.equal(err.code, code, `期望 ${code}，实际 ${err.code}：${err.message}`);
    return err;
  }
  assert.fail(`期望拒绝并抛 ${code}，实际成功`);
}

before(async () => {
  const made = makeRemoteRepo();
  repoDir = made.dir;
  commitHashes = made.hashes;

  server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const json = (status, body) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    if (url.pathname === '/open/v1/ping' && req.method === 'GET') {
      return json(200, {
        ok: true,
        contractVersion: 1,
        capabilities: {
          download: { asset: true, doc: true },
          maxAssetSize: 1024,
          atlas: { upload: true, download: true, maxPackageSize: 1024 },
          prune: { query: true },
          eventRecord: { commit: state.capability },
        },
        scopes: ['kb'],
        readOnly: false,
        uploadApi: true,
      });
    }
    if (url.pathname === '/open/v1/events/commit' && req.method === 'POST') {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        state.calls.push(body);
        state.queryScopes.push(url.searchParams.get('scope'));
        if (body.event === '#99') {
          return json(404, {
            ok: false,
            code: 'OPEN_API_EVENT_NOT_FOUND',
            error: `事件「${body.event}」不存在`,
            available: [{ id: 'evt_1', shortId: 3, title: '可用事件' }],
          });
        }
        if (state.failHash === body.hash) {
          return json(409, {
            ok: false,
            code: 'OPEN_API_EVENT_COMMIT_BRANCH_MISMATCH',
            error: 'branch 与事件已有分支不一致（已有：other）',
            existingBranch: 'other',
            providedBranch: body.branch,
          });
        }
        const duplicate = state.duplicateHashes.has(body.hash);
        if (!duplicate) state.duplicateHashes.add(body.hash);
        nextId += 1;
        return json(200, {
          ok: true,
          scope: url.searchParams.get('scope'),
          event: body.event,
          commit: {
            id: duplicate ? 'cmt_existing' : `cmt_${nextId}`,
            branch: body.branch,
            hash: body.hash,
            description: body.description ?? '',
            ...(body.committedAt ? { committedAt: Date.parse(body.committedAt) } : {}),
            reportedAt: 1765800000000,
          },
          duplicate,
        });
      });
      return;
    }
    return json(404, { ok: false, code: 'OPEN_API_NOT_FOUND', error: 'Not Found' });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  await new Promise((resolve) => server.close(resolve));
  if (repoDir && fs.existsSync(repoDir)) fs.rmSync(repoDir, { recursive: true, force: true });
});

describe('normalizeOrigin：可点击地址与凭证剥离', () => {
  it('scp 风格 / ssh:// → https://，保留路径与 .git', () => {
    assert.equal(normalizeOrigin('git@github.com:org/repo.git'), 'https://github.com/org/repo.git');
    assert.equal(normalizeOrigin('ssh://git@gitlab.example.com:2222/group/repo.git'), 'https://gitlab.example.com/group/repo.git');
  });

  it('http(s) 保留协议并剥离凭证 / query / hash / 末尾斜杠', () => {
    assert.equal(
      normalizeOrigin('https://oauth2:secret@gitlab.example.com/group/repo.git?x=1#frag'),
      'https://gitlab.example.com/group/repo.git',
    );
    assert.equal(normalizeOrigin('http://git.example.com/team/repo/'), 'http://git.example.com/team/repo');
  });

  it('不可识别地址 → GIT_ERROR，且不在错误信息里回显凭据', () => {
    const ftp = expectCode(() => normalizeOrigin('ftp://user:TOPSECRET@example.com/repo.git'), 'GIT_ERROR');
    assert.equal(ftp.message.includes('TOPSECRET'), false);
    const malformed = expectCode(() => normalizeOrigin('https://user:TOPSECRET@exa mple.com/repo.git'), 'GIT_ERROR');
    assert.equal(malformed.message.includes('TOPSECRET'), false);
    expectCode(() => normalizeOrigin('not-a-remote'), 'GIT_ERROR');
    expectCode(() => normalizeOrigin('   '), 'GIT_ERROR');
  });
});

describe('commit add：默认 HEAD 与参数', () => {
  it('默认只报 HEAD：branch/origin/hash/committedAt/完整提交信息正确', async () => {
    state.calls = [];
    state.queryScopes = [];
    state.duplicateHashes.clear();
    const { code, out } = await capture(() => runCommit(
      parseArgs(['add', '--scope', 'kb', '--event', '#3', '--repo', repoDir]),
      remote(),
    ));
    assert.equal(code, 0);
    assert.equal(state.calls.length, 1);
    assert.equal(state.queryScopes[0], 'kb');
    const body = state.calls[0];
    assert.equal(body.event, '#3');
    assert.equal(body.branch, 'feat/commit-test');
    assert.equal(body.origin, 'https://github.com/team/demo.git');
    assert.equal(body.hash, commitHashes[2]);
    assert.equal(body.description, 'docs: third commit');
    assert.equal(body.committedAt, '2026-12-15T12:00:00+08:00');
    assert.match(out, /已上报/);
    assert.match(out, /完成：新建 1 条 \/ 已存在 0 条/);
  });

  it('--description 覆盖 HEAD 提交信息；与 --range 同用报 USAGE；超长说明本地预检拦截', async () => {
    state.calls = [];
    state.duplicateHashes.clear();
    const { code } = await capture(() => runCommit(
      parseArgs(['add', '--scope', 'kb', '--event', '#3', '--repo', repoDir, '--description', '自定义说明']),
      remote(),
    ));
    assert.equal(code, 0);
    assert.equal(state.calls[0].description, '自定义说明');

    await expectRejectsCode(() => runCommit(
      parseArgs(['add', '--scope', 'kb', '--event', '#3', '--repo', repoDir, '--range', `${commitHashes[0]}..HEAD`, '--description', 'x']),
      remote(),
    ), 'USAGE');

    const beforeLong = state.calls.length;
    const longErr = await expectRejectsCode(() => runCommit(
      parseArgs(['add', '--scope', 'kb', '--event', '#3', '--repo', repoDir, '--description', 'x'.repeat(1001)]),
      remote(),
    ), 'USAGE');
    assert.match(longErr.message, /超过 1000 字/);
    assert.equal(state.calls.length, beforeLong, '超长说明必须在首次 POST 前拦住');
  });

  it('参数互斥 / 缺失 / 未知子命令报 USAGE，不发请求', async () => {
    const before = state.calls.length;
    await expectRejectsCode(() => runCommit(parseArgs(['add', '--event', '#3']), remote()), 'USAGE');
    await expectRejectsCode(() => runCommit(parseArgs(['add', '--scope', 'kb']), remote()), 'USAGE');
    await expectRejectsCode(() => runCommit(parseArgs(['add', '--scope', 'kb', '--event', '#3', '--repo=']), remote()), 'USAGE');
    await expectRejectsCode(() => runCommit(parseArgs(['add', '--scope', 'kb', '--event', '#3', '--range', 'a..b', '--since', '2026-01-01']), remote()), 'USAGE');
    await expectRejectsCode(() => runCommit(parseArgs(['list', '--scope', 'kb', '--event', '#3']), remote()), 'USAGE');
    assert.equal(state.calls.length, before);
  });
});

describe('commit add：重复 / 范围 / 失败', () => {
  it('同 hash 重跑 → 已存在（duplicate），不新增；--json 结构稳定', async () => {
    state.calls = [];
    state.duplicateHashes = new Set(commitHashes);
    const { code, out } = await capture(() => runCommit(
      parseArgs(['add', '--scope', 'kb', '--event', '#3', '--repo', repoDir, '--json']),
      remote(),
    ));
    assert.equal(code, 0);
    const body = JSON.parse(out);
    assert.equal(body.ok, true);
    assert.equal(body.remote, 'test');
    assert.equal(body.reported.length, 0);
    assert.equal(body.duplicates.length, 1);
    assert.equal(body.duplicates[0].hash, commitHashes[2]);
    assert.equal(body.duplicates[0].shortHash, commitHashes[2].slice(0, 6));
  });

  it('--range 从旧到新补报；--since 可指定时间范围', async () => {
    state.calls = [];
    state.duplicateHashes.clear();
    const range = `${commitHashes[0]}..HEAD`;
    const first = await capture(() => runCommit(
      parseArgs(['add', '--scope', 'kb', '--event', '#3', '--repo', repoDir, '--range', range]),
      remote(),
    ));
    assert.equal(first.code, 0);
    assert.deepEqual(state.calls.map((c) => c.hash), [commitHashes[1], commitHashes[2]]);

    state.calls = [];
    state.duplicateHashes.clear();
    const since = await capture(() => runCommit(
      parseArgs(['add', '--scope', 'kb', '--event', '#3', '--repo', repoDir, '--since', '2000-01-01']),
      remote(),
    ));
    assert.equal(since.code, 0);
    assert.deepEqual(state.calls.map((c) => c.hash), commitHashes);

    await expectRejectsCode(() => runCommit(
      parseArgs(['add', '--scope', 'kb', '--event', '#3', '--repo', repoDir, '--range', 'HEAD..HEAD']),
      remote(),
    ), 'USAGE');
  });

  it('部分失败：前一条保留、停止并输出失败；--json 返回 ok:false + failed', async () => {
    state.calls = [];
    state.duplicateHashes.clear();
    state.failHash = commitHashes[2];
    const humanLines = [];
    const original = console.log;
    console.log = (...parts) => humanLines.push(parts.join(' '));
    let err;
    try {
      await runCommit(
        parseArgs(['add', '--scope', 'kb', '--event', '#3', '--repo', repoDir, '--range', `${commitHashes[0]}..HEAD`]),
        remote(),
      );
    } catch (e) {
      err = e;
    } finally {
      console.log = original;
      state.failHash = null;
    }
    assert.ok(err instanceof ClientError);
    assert.match(humanLines.join('\n'), /已上报/);
    assert.match(humanLines.join('\n'), /中断：新建 1 条 \/ 已存在 0 条；失败/);

    state.calls = [];
    state.duplicateHashes.clear();
    state.failHash = commitHashes[2];
    const { code, out } = await capture(() => runCommit(
      parseArgs(['add', '--scope', 'kb', '--event', '#3', '--repo', repoDir, '--range', `${commitHashes[0]}..HEAD`, '--json']),
      remote(),
    ));
    state.failHash = null;
    assert.equal(code, 1);
    const body = JSON.parse(out);
    assert.equal(body.ok, false);
    assert.equal(body.reported.length, 1);
    assert.equal(body.failed.hash, commitHashes[2]);
    assert.equal(body.failed.serverCode, 'OPEN_API_EVENT_COMMIT_BRANCH_MISMATCH');
  });

  it('事件不存在 → 退出码 1 + available 清单', async () => {
    const { code, out } = await capture(() => runCommit(
      parseArgs(['add', '--scope', 'kb', '--event', '#99', '--repo', repoDir]),
      remote(),
    ));
    assert.equal(code, 1);
    assert.match(out, /不存在/);
    assert.match(out, /#3 {2}可用事件/);
  });

  it('detached HEAD / 非仓库 → GIT_ERROR 并给出路', async () => {
    const detachedDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ki-client-detached-'));
    try {
      git(['init', '-b', 'main'], detachedDir);
      git(['config', 'user.email', 'dev@example.com'], detachedDir);
      git(['config', 'user.name', 'Dev'], detachedDir);
      git(['config', 'commit.gpgsign', 'false'], detachedDir);
      fs.writeFileSync(path.join(detachedDir, 'a.txt'), 'a\n');
      git(['add', '.'], detachedDir);
      git(['commit', '-m', 'init'], detachedDir);
      git(['remote', 'add', 'origin', 'git@github.com:team/demo.git'], detachedDir);
      git(['checkout', '--detach'], detachedDir);
      const err = await expectRejectsCode(() => runCommit(
        parseArgs(['add', '--scope', 'kb', '--event', '#3', '--repo', detachedDir]),
        remote(),
      ), 'GIT_ERROR');
      assert.match(err.message, /detached HEAD/);

      const emptyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ki-client-norepo-'));
      try {
        const err2 = await expectRejectsCode(() => runCommit(
          parseArgs(['add', '--scope', 'kb', '--event', '#3', '--repo', emptyDir]),
          remote(),
        ), 'GIT_ERROR');
        assert.match(err2.message, /不是 git 仓库/);
      } finally {
        fs.rmSync(emptyDir, { recursive: true, force: true });
      }
    } finally {
      fs.rmSync(detachedDir, { recursive: true, force: true });
    }
  });

  it('旧服务端无能力位 → CONTRACT_TOO_OLD（不拿 404 猜路径）', async () => {
    state.capability = false;
    try {
      const info = await pingRemote(remote(), 'kb');
      assert.equal(info.capabilities.eventRecord.commit, false);
      const err = expectCode(() => assertCommitCapability(info, 'test'), 'CONTRACT_TOO_OLD');
      assert.match(err.hint, /MCP/);
      await expectRejectsCode(() => runCommit(
        parseArgs(['add', '--scope', 'kb', '--event', '#3', '--repo', repoDir]),
        remote(),
      ), 'CONTRACT_TOO_OLD');
    } finally {
      state.capability = true;
    }
  });
});
