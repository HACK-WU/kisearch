/**
 * `context` 子命令测试（REQ-20261222-002 · S-04）：起本地 server 复刻 `/open/v1/context*` 响应形状。
 *
 * 守的是几件容易坏且坏得不明显的事：
 *   1. 默认输出 JSON（含 block / views / sections），`--raw` 只输出 block 纯文本；
 *   2. `--cwd` 未匹配：退出码 1，stdout 仍是 JSON（含 available / hint），stderr 给修复提示；
 *   3. `--scope` 显式优先（同给 cwd 时不发 cwd 反查）；
 *   4. `--set-scope` / `--create-scope` 走 POST，body 正确；
 *   5. 旧服务端缺 `capabilities.context` → `CONTRACT_TOO_OLD`。
 *
 * 运行：npm test（会先 build）
 */

import { describe, it, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';

import { parseArgs } from '../dist/args.js';
import { runContext } from '../dist/commands/context.js';
import { ClientError } from '../dist/errors.js';

let server;
let base;
let lastQuery = null;
let lastBody = null;
let lastPath = null;
let capsContext = { read: true, mapping: true };

const BLOCK = '## 当前知识库\n当前项目对应的 ki 知识库：`mem`（调用 ki_search、ki_recall、ki_ask 时 scope 传 `mem`）\n\n## 项目规则\n### 全局规则（所有知识库）\n- 先查文档\n\n## 知识视图\n- mem 属于视图 v1（成员：mem）';

function remote() {
  return { name: 'test', url: base, token: 'tok', source: 'config' };
}

function capture(fn) {
  const lines = [];
  const original = console.log;
  console.log = (...parts) => lines.push(parts.join(' '));
  return Promise.resolve()
    .then(fn)
    .then((code) => ({ code, out: lines.join('\n') }))
    .finally(() => { console.log = original; });
}

before(async () => {
  server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const json = (status, body) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      if (url.pathname === '/open/v1/ping') {
        return json(200, {
          ok: true,
          contractVersion: 1,
          capabilities: { download: { asset: true, doc: true }, context: capsContext },
          scopes: ['mem'],
        });
      }
      if (url.pathname === '/open/v1/context' && req.method === 'GET') {
        lastPath = url.pathname;
        lastQuery = Object.fromEntries(url.searchParams);
        const cwd = url.searchParams.get('cwd');
        if (cwd === '/unmatched/dir') {
          return json(200, {
            ok: true, unmatched: true, source: 'cwd', cwd,
            available: [{ scope: 'mem', dir: '/root/mem' }],
            hint: '该目录不在 targetDirs.byScope 中；可执行 ki-client context --cwd <路径> --set-scope <库> 上传映射',
          });
        }
        const scope = url.searchParams.get('scope') ?? 'mem';
        if (scope === 'no-such') {
          return json(404, { ok: false, code: 'OPEN_API_SCOPE_NOT_FOUND', error: '知识库不存在', available: ['mem'] });
        }
        return json(200, {
          ok: true, scope, source: url.searchParams.has('scope') ? 'scope' : 'cwd',
          block: BLOCK,
          views: [{ view: 'v1', members: ['mem'] }],
          sections: { scope: '## 当前知识库\n当前项目对应的 ki 知识库：`mem`（调用 ki_search、ki_recall、ki_ask 时 scope 传 `mem`）', rules: '## 项目规则', links: '', resources: '', events: '', views: '## 知识视图' },
        });
      }
      if (url.pathname === '/open/v1/context/mapping' && req.method === 'POST') {
        lastPath = url.pathname;
        lastBody = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
        if (lastBody.cwd === '/conflict') {
          return json(400, { ok: false, code: 'OPEN_API_BAD_REQUEST', error: '该目录已被其它库占用：other', owner: 'other' });
        }
        return json(200, { ok: true, scope: lastBody.scope, cwd: lastBody.cwd });
      }
      if (url.pathname === '/open/v1/context/scope' && req.method === 'POST') {
        lastPath = url.pathname;
        lastBody = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
        return json(200, { ok: true, scope: lastBody.scope, created: lastBody.scope !== 'existing' });
      }
      return json(404, { ok: false, code: 'OPEN_API_NOT_FOUND', error: 'Not Found' });
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  await new Promise((resolve) => server.close(resolve));
});

beforeEach(() => {
  lastQuery = null;
  lastBody = null;
  lastPath = null;
  capsContext = { read: true, mapping: true };
});

describe('context：读路径', () => {
  it('--scope 默认输出 JSON（含 block/views/sections）', async () => {
    const { code, out } = await capture(() => runContext(parseArgs(['--scope', 'mem']), remote()));
    assert.equal(code, 0);
    const body = JSON.parse(out);
    assert.equal(body.ok, true);
    assert.equal(body.scope, 'mem');
    assert.equal(body.source, 'scope');
    assert.ok(body.block.includes('## 项目规则'));
    assert.deepEqual(body.views, [{ view: 'v1', members: ['mem'] }]);
    assert.equal(body.remote, 'test');
  });

  it('--raw 只输出 block 纯文本（不是 JSON）', async () => {
    const { code, out } = await capture(() => runContext(parseArgs(['--scope', 'mem', '--raw']), remote()));
    assert.equal(code, 0);
    assert.equal(out, BLOCK);
    assert.throws(() => JSON.parse(out));
  });

  it('--cwd 命中：query 带 cwd，输出 JSON', async () => {
    const { code, out } = await capture(() => runContext(parseArgs(['--cwd', '/root/mem']), remote()));
    assert.equal(code, 0);
    assert.equal(lastQuery.cwd, '/root/mem');
    const body = JSON.parse(out);
    assert.equal(body.source, 'cwd');
  });

  it('--scope 与 --cwd 同给 → scope 优先（不发 cwd）', async () => {
    await capture(() => runContext(parseArgs(['--scope', 'mem', '--cwd', '/root/mem']), remote()));
    assert.equal(lastQuery.scope, 'mem');
    assert.equal(lastQuery.cwd, undefined);
  });

  it('--cwd 未匹配 → 退出码 1，stdout 仍为 JSON（含 available），stderr 给修复提示', async () => {
    const stderr = [];
    const origErr = console.error;
    console.error = (...p) => stderr.push(p.join(' '));
    try {
      const { code, out } = await capture(() => runContext(parseArgs(['--cwd', '/unmatched/dir']), remote()));
      assert.equal(code, 1);
      const body = JSON.parse(out);
      assert.equal(body.unmatched, true);
      assert.deepEqual(body.available, [{ scope: 'mem', dir: '/root/mem' }]);
      const errText = stderr.join('\n');
      assert.match(errText, /SCOPE_UNRESOLVED/);
      assert.match(errText, /--set-scope/);
    } finally {
      console.error = origErr;
    }
  });

  it('服务端 404 OPEN_API_SCOPE_NOT_FOUND → 抛 ClientError 且 serverCode 透出', async () => {
    await assert.rejects(
      () => runContext(parseArgs(['--scope', 'no-such']), remote()),
      (err) => err instanceof ClientError && err.serverCode === 'OPEN_API_SCOPE_NOT_FOUND',
    );
  });

  it('旧服务端缺 capabilities.context → CONTRACT_TOO_OLD', async () => {
    capsContext = { read: false, mapping: false };
    await assert.rejects(
      () => runContext(parseArgs(['--scope', 'mem']), remote()),
      (err) => err instanceof ClientError && err.code === 'CONTRACT_TOO_OLD',
    );
  });
});

describe('context：写路径', () => {
  it('--cwd --set-scope → POST /context/mapping，body={scope,cwd}', async () => {
    const { code, out } = await capture(() =>
      runContext(parseArgs(['--cwd', '/root/mem', '--set-scope', 'mem']), remote()));
    assert.equal(code, 0);
    assert.equal(lastPath, '/open/v1/context/mapping');
    assert.deepEqual(lastBody, { scope: 'mem', cwd: '/root/mem' });
    assert.equal(JSON.parse(out).ok, true);
  });

  it('--create-scope → POST /context/scope；可与 --set-scope 同给（先建库再写映射）', async () => {
    const { code } = await capture(() =>
      runContext(parseArgs(['--create-scope', 'fresh', '--set-scope', 'fresh', '--cwd', '/root/fresh']), remote()));
    assert.equal(code, 0);
    assert.equal(lastPath, '/open/v1/context/mapping');
    assert.deepEqual(lastBody, { scope: 'fresh', cwd: '/root/fresh' });
  });

  it('--set-scope 路径冲突 → 抛 ClientError（400）', async () => {
    await assert.rejects(
      () => runContext(parseArgs(['--cwd', '/conflict', '--set-scope', 'mem']), remote()),
      (err) => err instanceof ClientError && err.serverCode === 'OPEN_API_BAD_REQUEST',
    );
  });

  it('--create-scope 在写能力关闭时报 CONTRACT_TOO_OLD', async () => {
    capsContext = { read: true, mapping: false };
    await assert.rejects(
      () => runContext(parseArgs(['--create-scope', 'fresh']), remote()),
      (err) => err instanceof ClientError && err.code === 'CONTRACT_TOO_OLD',
    );
  });
});
