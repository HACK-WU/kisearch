/**
 * `events` 子命令测试：起本地 server 复刻 `/open/v1/events` 的两种响应形状。
 *
 * 守的是四件容易坏且坏得不明显的事：
 *   1. 单个事件必须把「终态动作」和「阶段可见性」都打出来 —— 这是「能不能挂产物」的全部依据；
 *      终态动作必须标明「当前不生效」（收口不搬文档，去留在删除时判定），不能承诺旧行为
 *   2. 事件不存在是**预期分支**：必须走 404 的 `available` 清单，退出码 1，且不能抛异常
 *   3. 别的 404（例如服务端太旧没这个端点）**不能**被当成「事件不存在」吞掉
 *   4. `--limit` / `--status` 在客户端就拦住非法值，不白跑一次请求
 *
 * 运行：npm test（会先 build）
 */

import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';

import { parseArgs } from '../dist/args.js';
import { runEvents } from '../dist/commands/events.js';
import { ClientError } from '../dist/errors.js';

let server;
let base;
let lastQuery = null;

const OPEN_EVENT = {
  id: 'evt_a', shortId: 3, title: '登录页白屏', typeName: 'bug 排查',
  terminalAction: 'keep', stage: { key: 'st_2', name: '已定位', visibility: 'fts-only' },
  closed: false, updatedAt: 1763000000000,
};
const CLOSED_EVENT = {
  id: 'evt_b', shortId: 7, title: '导出超时', typeName: '性能优化',
  terminalAction: 'trash', stage: { key: 'st_9', name: '已收口', visibility: 'full' },
  closed: true, updatedAt: 1763100000000,
};

function remote() {
  return { name: 'test', url: base, token: 'tok', source: 'config' };
}

/** 捕获 stdout，断言人读输出用 */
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
    if (url.pathname !== '/open/v1/events') return json(404, { ok: false, code: 'OPEN_API_NOT_FOUND', error: 'Not Found' });

    lastQuery = Object.fromEntries(url.searchParams);

    // 老服务端：整条端点不存在（与「事件不存在」必须区分开）
    if (url.searchParams.get('scope') === 'oldserver') {
      return json(404, { ok: false, code: 'OPEN_API_NOT_FOUND', error: 'Not Found' });
    }

    const eventRef = url.searchParams.get('event');
    if (eventRef) {
      if (eventRef === '#3' || eventRef === 'evt_a') return json(200, { ok: true, scope: 'kb', event: OPEN_EVENT });
      if (eventRef === '#7') return json(200, { ok: true, scope: 'kb', event: CLOSED_EVENT });
      return json(404, {
        ok: false,
        code: 'OPEN_API_EVENT_NOT_FOUND',
        error: `事件「${eventRef}」不存在`,
        // 服务端 available 硬上限 5 条：用一个刚好满 5 条的响应验证「截断提示」分支
        available: eventRef === '#capped'
          ? Array.from({ length: 5 }, (_, i) => ({ id: `evt_${i}`, shortId: i + 1, title: `事件${i + 1}` }))
          : [{ id: 'evt_a', shortId: 3, title: '登录页白屏' }],
      });
    }

    return json(200, {
      ok: true, scope: 'kb', status: url.searchParams.get('status') ?? 'open',
      total: 2, hasMore: false, events: [OPEN_EVENT, CLOSED_EVENT],
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  await new Promise((resolve) => server.close(resolve));
});

describe('events：单个事件（上传前预检）', () => {
  it('未收口事件要打出终态动作（标注不生效）与阶段可见性', async () => {
    const { code, out } = await capture(() => runEvents(parseArgs(['--scope', 'kb', '--event', '#3']), remote()));
    assert.equal(code, 0);
    assert.match(out, /#3 登录页白屏/);
    assert.match(out, /未收口（可以挂）/);
    assert.match(out, /终态动作：keep（当前不生效）/);
    assert.match(out, /收口只改检索档位、不搬文档/);
    assert.match(out, /已定位（可见性 fts-only：只能全文搜到/);
  });

  it('已收口事件必须明说挂不了，且终态动作同样标注不生效', async () => {
    const { code, out } = await capture(() => runEvents(parseArgs(['--scope', 'kb', '--event', '#7']), remote()));
    assert.equal(code, 0);
    assert.match(out, /已收口（挂不了文档/);
    assert.match(out, /终态动作：trash（当前不生效）/);
    assert.match(out, /去留在删除事件时按逐篇可见性判定/);
  });

  it('--json 原样透出服务端结构，并标出 remote（多源下要知道查的是哪台）', async () => {
    const { code, out } = await capture(() =>
      runEvents(parseArgs(['--scope', 'kb', '--event', '#3', '--json']), remote()));
    assert.equal(code, 0);
    const body = JSON.parse(out);
    assert.equal(body.remote, 'test');
    assert.equal(body.event.shortId, 3);
    assert.equal(body.event.stage.visibility, 'fts-only');
  });
});

describe('events：事件不存在是预期分支，不是故障', () => {
  it('走服务端 available 清单、退出码 1、不抛异常', async () => {
    const { code, out } = await capture(() => runEvents(parseArgs(['--scope', 'kb', '--event', '#99']), remote()));
    assert.equal(code, 1, '不存在应返回失败码，供脚本分支');
    assert.match(out, /不存在/);
    assert.match(out, /可挂的未收口事件/);
    assert.match(out, /#3 {2}登录页白屏/);
  });

  it('清单达到服务端上限时提示「可能还有更多」，不能冒充全量', async () => {
    const { code, out } = await capture(() => runEvents(parseArgs(['--scope', 'kb', '--event', '#capped']), remote()));
    assert.equal(code, 1);
    assert.match(out, /最多回显 5 条，可能还有更多/);
    assert.match(out, /ki-client events --scope kb 看全量/);
    // 兜底清单时不该还劝「改用其中之一的编号」，那会让人以为库里只有 5 个
    assert.equal(out.includes('改用其中之一的编号重跑'), false);
  });

  it('--json 时把 available 一起给出来（程序侧不用解析文案）', async () => {
    const { code, out } = await capture(() =>
      runEvents(parseArgs(['--scope', 'kb', '--event', '#99', '--json']), remote()));
    assert.equal(code, 1);
    const body = JSON.parse(out);
    assert.equal(body.error, 'OPEN_API_EVENT_NOT_FOUND');
    assert.deepEqual(body.available, [{ id: 'evt_a', shortId: 3, title: '登录页白屏' }]);
  });

  it('别的 404（服务端没这个端点）不能被当成「事件不存在」吞掉', async () => {
    await assert.rejects(
      () => runEvents(parseArgs(['--scope', 'oldserver', '--event', '#3']), remote()),
      (err) => {
        assert.ok(err instanceof ClientError);
        assert.equal(err.code, 'SERVER_ERROR');
        assert.equal(err.serverCode, 'OPEN_API_NOT_FOUND');
        return true;
      },
    );
  });
});

describe('events：列表与参数校验', () => {
  it('默认只列未收口，并按 #shortId 逐行回显', async () => {
    const { code, out } = await capture(() => runEvents(parseArgs(['--scope', 'kb']), remote()));
    assert.equal(code, 0);
    assert.equal(lastQuery.status, 'open', '默认 status 必须是 open');
    assert.match(out, /status=open total=2/);
    assert.match(out, /#3 {2}\[未收口\] 已定位\/fts-only {2}登录页白屏/);
  });

  it('--status / --q / --limit 原样进查询串', async () => {
    await capture(() => runEvents(
      parseArgs(['--scope', 'kb', '--status', 'all', '--q', '登录', '--limit', '5']),
      remote(),
    ));
    assert.equal(lastQuery.status, 'all');
    assert.equal(lastQuery.q, '登录');
    assert.equal(lastQuery.limit, '5');
  });

  it('非法 --status 与 --limit 在客户端就拦下（不白跑一次请求）', async () => {
    await assert.rejects(
      () => runEvents(parseArgs(['--scope', 'kb', '--status', 'done']), remote()),
      (err) => err instanceof ClientError && err.code === 'USAGE',
    );
    for (const bad of ['0', '51', '3.5', 'abc']) {
      await assert.rejects(
        () => runEvents(parseArgs(['--scope', 'kb', '--limit', bad]), remote()),
        (err) => err instanceof ClientError && err.code === 'USAGE',
        `--limit ${bad} 应被拒绝`,
      );
    }
  });

  it('--event 与列表筛选参数同时给要报错（不能静默忽略）', async () => {
    for (const extra of [['--status', 'all'], ['--q', 'x'], ['--limit', '5']]) {
      await assert.rejects(
        () => runEvents(parseArgs(['--scope', 'kb', '--event', '#3', ...extra]), remote()),
        (err) => {
          assert.ok(err instanceof ClientError);
          assert.equal(err.code, 'USAGE');
          assert.match(err.message, /不能同时使用/);
          return true;
        },
        `--event + ${extra[0]} 应被拒绝`,
      );
    }
  });

  it('--event 传空值要报错（否则会静默降级成列表查询）', async () => {
    // 典型来源：shell 里 `--event "$EVT"` 而变量未设
    await assert.rejects(
      () => runEvents(parseArgs(['--scope', 'kb', '--event', '']), remote()),
      (err) => {
        assert.ok(err instanceof ClientError);
        assert.equal(err.code, 'USAGE');
        assert.match(err.message, /不能为空/);
        return true;
      },
    );
  });

  it('缺 --scope 直接报用法错误', async () => {
    await assert.rejects(
      () => runEvents(parseArgs(['--event', '#3']), remote()),
      (err) => err instanceof ClientError && err.code === 'USAGE',
    );
  });
});