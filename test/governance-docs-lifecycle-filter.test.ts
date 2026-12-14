/**
 * governance-docs-lifecycle-filter.test.ts —— 分类页真分类 tab 的「计数 7 / 列表 0」缺陷回归
 *
 * 缺陷现场（2026-12-07 另一环境真机）：
 *   分类页「事件」tab 上写着「事件 7」，点进去列表却是「没有匹配的文档」。
 *   同页那句「列表仅加载前 200 篇（共 1170 篇）」是提示，不是原因。
 *
 * 根因（两条口径分叉，二者都没有错，错在集合不同）：
 *   · `lifecycleCounts` 在遍历**全库**时无条件累加 → tab 上的 7 是整库口径；
 *   · 列表走 `items`，带 `since` 时服务端先按时间倒序排（`sortItemsByDocTime`）
 *     再切前 200 条，前端在那 200 条里 `filter(d => d.lifecycle === filter)`。
 *   于是事件文档只要比库里大量 wiki 更旧（或老数据没有时间戳而被排到末尾），
 *   就全部落在第 200 条之外 → 筛出 0 条。
 *
 * 本测试锁住修复后的不变量：
 *   A) 服务端 `lifecycle` 参数在**切片之前**过滤 ⇒ `items` 全为该分类；
 *   B) `lifecycleCounts` 仍是整库口径，不受 `lifecycle` 参数影响（tab 数字不变）；
 *   C) `total` 是该分类的篇数（提示条与分页都按它算）；
 *   D) 旧数据（无时间戳）与「时间戳很旧」两种排位最不利的情形都要能看到；
 *   E) 非法 `lifecycle` 值 400（不静默降级成"不过滤"）。
 *
 * 运行：env -u NODE_OPTIONS -u BASH_ENV npx jiti test/governance-docs-lifecycle-filter.test.ts
 */

import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const HOUR = 3_600_000;

/** 240 篇 wiki（时间戳很新）+ 7 篇 event（时间戳取决于场景），远超 limit=200 */
const WIKI_COUNT = 240;
const EVENT_COUNT = 7;

let tmpRoot = '';
let prevConfigPath: string | undefined;

before(() => {
  /*
   * 隔离数据目录：用 `KI_CONFIG_PATH` 指一份临时配置，绝不碰用户的真实库。
   * 必须在 import 业务模块**之前**设好 —— `loadConfig` 有模块级缓存，
   * 先 import 会把真实配置钉住（本项目多处踩过）。
   */
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ki-lifecycle-filter-'));
  const configPath = path.join(tmpRoot, 'ki.config.yaml');
  fs.writeFileSync(configPath, [
    `dataDir: ${JSON.stringify(path.join(tmpRoot, 'kb'))}`,
    `backupDir: ${JSON.stringify(path.join(tmpRoot, 'backup'))}`,
    `vectorDir: ${JSON.stringify(path.join(tmpRoot, 'vector'))}`,
    'scopeMode: default',
    'scopes: {}',
    'scopeReadonly: []',
    '',
  ].join('\n'));
  prevConfigPath = process.env.KI_CONFIG_PATH;
  process.env.KI_CONFIG_PATH = configPath;
});

after(() => {
  if (prevConfigPath === undefined) delete process.env.KI_CONFIG_PATH;
  else process.env.KI_CONFIG_PATH = prevConfigPath;
  try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch { /* 清理失败不影响断言 */ }
});

/**
 * 动态 import：必须在 `before` 设完 KI_CONFIG_PATH 之后（见上面注释）。
 * 用顶层 await 在 `describe` 之前完成，避免每个用例各自 await。
 */
const { writeGroupCacheBatch } = await import('../src/lib/group-cache.js');
const { handleGovernanceRoutes } = await import('../src/lib/governance-http.js');
const { GOVERNANCE_CODE_NUMBERS } = await import('../src/lib/governance-errors.js');

const SCOPE = 'repro';

/** 造库：wiki 时间戳很新，event 的时间戳由参数决定（`undefined` = 老数据无时间字段） */
function seed(eventTime: number | undefined, tag: string): void {
  const scope = `${SCOPE}-${tag}`;
  const now = Date.now();
  fs.rmSync(path.join(tmpRoot, 'kb', scope), { recursive: true, force: true });

  const wiki = [];
  for (let i = 0; i < WIKI_COUNT; i++) {
    wiki.push({
      text: `wiki-${String(i).padStart(3, '0')}.md`, weight: 1, lifecycle: 'wiki',
      createdAt: now - HOUR, updatedAt: now - HOUR,
    });
  }
  const events = [];
  for (let i = 0; i < EVENT_COUNT; i++) {
    events.push({
      text: `event-${i}.md`, weight: 1, lifecycle: 'event', eventId: `evt_${i}`,
      ...(eventTime === undefined ? {} : { createdAt: eventTime, updatedAt: eventTime }),
    });
  }
  // 组序固定：wiki 在前、event 在后 —— 「按组遍历 + 无排序」时 event 天然排在第 240 位之后
  writeGroupCacheBatch(scope, new Map([
    ['GroupA', { hot_relations: wiki, keywords: [] }],
    ['GroupB', { hot_relations: events, keywords: [] }],
  ]));
}

function fakeRes() {
  let body = '';
  const self: Record<string, unknown> & { body: string; statusCode: number } = {
    statusCode: 0, headers: {}, body: '',
    writeHead(code: number) { self.statusCode = code; return self; },
    end(chunk?: string) { if (chunk) body += chunk; self.body = body; return self; },
  };
  return self as unknown as { statusCode: number; body: string; writeHead: (c: number) => unknown; end: (c?: string) => unknown };
}

function fakeReq() {
  return { method: 'GET', on() { return this; } } as unknown as import('node:http').IncomingMessage;
}

/** 走真实路由取响应（等价于浏览器发出的那个请求） */
async function getDocs(scope: string, query: string): Promise<Record<string, any>> {
  const url = new URL(`http://127.0.0.1/api/governance/docs?scope=${scope}&${query}`);
  const res = fakeRes();
  const handled = await handleGovernanceRoutes(fakeReq(), res as never, url, { authScopes: null });
  assert.equal(handled, true, '路由应被治理模块处理');
  return JSON.parse(res.body) as Record<string, any>;
}

const countByKind = (items: Array<{ lifecycle: string }>): Record<string, number> =>
  items.reduce<Record<string, number>>((acc, d) => ((acc[d.lifecycle] = (acc[d.lifecycle] ?? 0) + 1), acc), {});

describe('lifecycle 过滤：事件 tab 的「计数 7 / 列表 0」根因回归', () => {
  it('时间戳很旧时（被时间倒序排到末尾），带 lifecycle=event 仍能看到全部事件', async () => {
    // 缺陷现场最典型的一种：wiki 都是最近改的，事件是半年前建的
    seed(Date.now() - 180 * 24 * HOUR, 'old');
    const res = await getDocs(`${SCOPE}-old`, 'limit=200&since=24h&lifecycle=event');

    assert.equal(res.items.length, EVENT_COUNT, '事件必须全部返回（修复前这里是 0）');
    assert.deepEqual(countByKind(res.items), { event: EVENT_COUNT }, '返回条目只能是 event');
    assert.equal(res.total, EVENT_COUNT, 'total 应是该分类的篇数');
  });

  it('老数据无时间戳时（被排到最后），同样能看到全部事件', async () => {
    // 存量库 87% 的老文档没有时间字段；它们排序时取 -Infinity，一定垫底
    seed(undefined, 'undated');
    const res = await getDocs(`${SCOPE}-undated`, 'limit=200&since=24h&lifecycle=event');

    assert.equal(res.items.length, EVENT_COUNT, '无时间戳的事件也必须返回');
    assert.deepEqual(countByKind(res.items), { event: EVENT_COUNT });
  });

  it('lifecycleCounts 仍是整库口径，不被 lifecycle 参数收窄', async () => {
    // tab 上的数字描述"库里有几个事件"，与当前看哪个分类无关
    seed(Date.now() - 180 * 24 * HOUR, 'counts');
    const res = await getDocs(`${SCOPE}-counts`, 'limit=200&since=24h&lifecycle=event');

    assert.equal(res.lifecycleCounts.event, EVENT_COUNT, 'tab 计数不能被筛选改变');
    assert.equal(res.lifecycleCounts.wiki, WIKI_COUNT);
    assert.equal(res.lifecycleCounts.all, WIKI_COUNT + EVENT_COUNT);
  });

  it('修复前后对照：不传 lifecycle 时事件仍在 200 条之外（证明缺陷真实存在）', async () => {
    // 这条锁住"为什么必须在服务端筛"：不筛的话前 200 条里一条 event 都没有
    seed(Date.now() - 180 * 24 * HOUR, 'control');
    const res = await getDocs(`${SCOPE}-control`, 'limit=200&since=24h');

    assert.equal(res.items.length, 200, '不筛分类时按 limit 截断');
    assert.equal(
      res.items.filter((d: { lifecycle: string }) => d.lifecycle === 'event').length, 0,
      '事件被时间倒序挤出前 200 条 —— 这正是「tab 7 / 列表 0」的成因',
    );
    assert.equal(res.lifecycleCounts.event, EVENT_COUNT, '而计数仍显示 7');
  });

  it('wiki 视角下 total 与 items 都不受 200 条截断影响地反映该分类全量', async () => {
    seed(Date.now() - 180 * 24 * HOUR, 'wiki');
    const res = await getDocs(`${SCOPE}-wiki`, 'limit=200&since=24h&lifecycle=wiki');

    assert.equal(res.total, WIKI_COUNT, 'total 是该分类全量');
    assert.equal(res.items.length, 200, 'items 仍受 limit 约束（分页靠它）');
    assert.deepEqual(countByKind(res.items), { wiki: 200 }, '不该混进 event');
  });

  it('lifecycle 与 change 可组合（AND），互不覆盖', async () => {
    seed(Date.now() - 180 * 24 * HOUR, 'combo');
    const res = await getDocs(`${SCOPE}-combo`, 'limit=200&since=24h&lifecycle=event&change=new');

    // 事件是半年前建的 → 不在 24h 的 new 窗口内
    assert.equal(res.items.length, 0, '时间窗内确实没有新增的事件');
    const none = await getDocs(`${SCOPE}-combo`, 'limit=200&since=7d&lifecycle=event&change=updated');
    assert.equal(none.items.length, 0, '事件创建后没改过，不属于 updated');
  });

  it('非法 lifecycle 值 → 400 INVALID_LIFECYCLE（不静默当成不过滤）', async () => {
    seed(Date.now() - 180 * 24 * HOUR, 'bad');
    const url = new URL(`http://127.0.0.1/api/governance/docs?scope=${SCOPE}-bad&lifecycle=bogus`);
    const res = fakeRes();
    await handleGovernanceRoutes(fakeReq(), res as never, url, { authScopes: null });
    const payload = JSON.parse(res.body) as { ok: boolean; code?: string };

    assert.equal(res.statusCode, 400);
    assert.equal(payload.ok, false);
    assert.equal(payload.code, 'INVALID_LIFECYCLE');
  });
});

describe('可见性口径（2026-12-14）：不可检索可见，人工屏蔽只在「已屏蔽」', () => {
  it('「不可检索」进常规列表与计数；屏蔽文档只出现在 visibility=blocked', async () => {
    const scope = `${SCOPE}-visibility`;
    const now = Date.now();
    writeGroupCacheBatch(scope, new Map([
      ['GroupV', {
        hot_relations: [
          { text: '普通.md', weight: 1, lifecycle: 'wiki', createdAt: now, updatedAt: now },
          { text: '不可检索.md', weight: 1, lifecycle: 'wiki', visibilityOverride: 'hidden', createdAt: now, updatedAt: now },
          { text: '屏蔽.md', weight: 1, lifecycle: 'wiki', visibilityOverride: 'hidden', blockedAt: now, blockedReason: '内容已过时', createdAt: now, updatedAt: now },
        ],
        keywords: [],
      }],
    ]));

    const normal = await getDocs(scope, 'limit=200');
    assert.deepEqual(normal.items.map((d: { name: string }) => d.name).sort(), ['不可检索.md', '普通.md'].sort());
    assert.equal(normal.lifecycleCounts.all, 2, '「不可检索」计入分类计数；屏蔽只计 blocked');
    assert.equal(normal.lifecycleCounts.blocked, 1);

    const blocked = await getDocs(scope, 'limit=200&visibility=blocked');
    assert.deepEqual(blocked.items.map((d: { name: string }) => d.name), ['屏蔽.md']);
  });
});

describe('错误码登记', () => {
  it('INVALID_LIFECYCLE 落在分类号段 1000-1099 且未与既有码冲突', () => {
    const code = GOVERNANCE_CODE_NUMBERS.INVALID_LIFECYCLE;
    assert.equal(code, 1014);
    const numbers = Object.values(GOVERNANCE_CODE_NUMBERS);
    assert.equal(new Set(numbers).size, numbers.length, '任何两个码不得重号');
  });
});
