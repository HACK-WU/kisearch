/**
 * test/context-bundle.test.ts —— 上下文装配薄层与视图反查（REQ-20261222-002 · S-01）
 *
 * 锁六件事：
 *   ⓪ 首部「当前知识库」声明恒非空（2026-12-25 用户要求）：空库也带、单行安全清洗、`sections.scope` 同源；
 *   ① 同一 scope 两次 buildContextBundle 结果恒等；首块 + 五块顺序固定；
 *   ② 规则含 `__global__`；空块不出现标题；
 *   ③ 资源目录只列名字 + 提示，**不注入 KIAGENTS 摘要**（2026-12-22 用户拍板）；
 *   ④ 最近 24 小时更新的事件：只列 #号 + 标题 + 阶段（不含描述），超 24h 排除、超上限说明；
 *   ⑤ findViewsForScope 按授权过滤（授权视图 ∧ 全部成员，缺任一整条视图不出现）。
 *
 * 隔离方式与 `test/rules/import-export.test.ts` 相同：`KI_CONFIG_PATH` 指向临时配置
 * + `resetConfigCache()` —— `readDirAgents` / `listAllScopes` 内部走全局配置的调用也能命中临时 KB。
 *
 * 运行：env -u NODE_OPTIONS -u BASH_ENV npx jiti test/context-bundle.test.ts
 */

import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { buildContextBundle, findViewsForScope, CONTEXT_EVENTS_INJECT_MAX } from '../src/lib/context-bundle.js';
import { readViews } from '../src/lib/scope-view.js';
import { resetConfigCache, type KiConfig } from '../src/lib/config.js';

let root = '';
let cfg: KiConfig;
/** 固定测试时间（避免 fixture 的 updatedAt 随真实时间漂移） */
const NOW = Date.parse('2026-12-23T00:00:00.000Z');

function writeFile(file: string, content: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content, 'utf8');
}

function seedViews(): void {
  writeFile(path.join(root, 'views.json'), JSON.stringify({
    version: 2,
    views: {
      'view-a': { id: 'v_1', members: ['mem', 'other'], revision: 1 },
      'view-b': { id: 'v_2', members: ['mem'], revision: 1 },
    },
  }));
}

before(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'ki-context-bundle-'));
  const kb = path.join(root, 'kb');
  const chat = path.join(root, 'chat');
  const configPath = path.join(root, 'config.yaml');
  writeFile(configPath, JSON.stringify({ dataDir: kb, chatDir: chat, scopeMode: 'default' }));
  process.env.KI_CONFIG_PATH = configPath;
  resetConfigCache();
  cfg = {
    dataDir: kb,
    chatDir: chat,
    _configPath: configPath,
    scopes: { mem: {}, other: {} },
    scopeMode: 'default',
  } as unknown as KiConfig;

  // KB 层存在判定（listAllScopes / readDirAgents 落点）：需 relations-cache.json + group-index.json，
  // 且资源 group 要登记在两者里（resolveGroupPath 才匹配得到）
  for (const s of ['mem', 'other']) {
    writeFile(path.join(kb, s, 'relations-cache.json'), JSON.stringify({
      scope: s,
      groups: { 'ghost-dir': { hot_relations: [{ id: 'rel_1', text: 'KIAGENTS', score: 1, useCount: 0, lastUsedTime: 0, isImported: false, createdAt: 0, updatedAt: 0, memoryIds: [], memoryId: 'm_1' }], keywords: [], updatedAt: null } },
      partition_config: { hotPercent: 0.3, warmPercent: 0.5, reservedEmerging: 10, recentHours: 48, minHotCount: 1, halfLifeHours: 24, maxHotCount: 10, maxWarmCount: 50, maxColdCount: null, maxKeywordCount: 50 },
    }));
    writeFile(path.join(kb, s, 'group-index.json'), JSON.stringify({ version: 1, scope: s, groups: { 'ghost-dir': {} } }));
  }

  // 规则：全局 1 条 + mem 1 条（RuleRecord 必填 createdBy 等字段）
  writeFile(path.join(chat, 'scope-rules.json'), JSON.stringify({
    version: 1,
    rules: [
      { id: 'r_global', scope: '__global__', text: '全局规则一条', source: 'human', expiresAt: null, createdAt: '2026-12-22T00:00:00.000Z', updatedAt: '2026-12-22T00:00:00.000Z', createdBy: 'tester' },
      { id: 'r_mem', scope: 'mem', text: 'mem 规则一条', source: 'human', expiresAt: null, createdAt: '2026-12-22T00:00:00.000Z', updatedAt: '2026-12-22T00:00:00.000Z', createdBy: 'tester' },
    ],
  }));

  seedViews();

  // prompt-config：resources（本地目录不存在）+ scopeLinks（目标库 other 存在于 KB 层）
  writeFile(path.join(chat, 'prompt-config.json'), JSON.stringify({
    version: 1,
    shared: {
      targetDirs: { byScope: {} },
      resources: { mem: [{ name: 'ghost-dir', dir: path.join(root, 'does-not-exist') }] },
      scopeLinks: [{ from: 'mem', to: 'other', description: '查接口时看', at: '2026-12-22T00:00:00.000Z' }],
    },
  }));

  // 资源目录的 KIAGENTS 知识库副本：KB 布局 <kbRoot>/<scope>/<group>/index.json = { <relation>: <content> }
  writeFile(path.join(kb, 'mem', 'ghost-dir', 'index.json'), JSON.stringify({
    KIAGENTS: '# 资源说明\n这是知识库副本中的说明',
  }));

  // 事件：mem 库 → kb/mem/.events/
  //   ev_1 1 小时前更新（性能优化 et_2 / 分析中 st_1）→ 应出现
  //   ev_2 25 小时前更新 → 应排除
  //   ev_3 已终止 → 状态追加「已终止」
  //   ev_4 已关闭（末位阶段）→ 阶段名「已关闭」
  const eventsDir = path.join(kb, 'mem', '.events');
  const eventBase = (over: Record<string, unknown>) => ({
    id: 'evt_x', shortId: 1, scope: 'mem', title: '标题', typeId: 'et_2', stageKey: 'st_1',
    stageIndex: 0, closedAt: null, revision: 1, createdAt: NOW - 2 * 3600_000, updatedAt: NOW - 3600_000,
    ...over,
  });
  writeFile(path.join(eventsDir, 'evt_1.json'), JSON.stringify(eventBase({
    id: 'evt_1', shortId: 1, title: '最近一小时更新的事件', typeId: 'et_2', stageKey: 'st_1',
    description: '这段描述不应出现在上下文里',
  })));
  writeFile(path.join(eventsDir, 'evt_2.json'), JSON.stringify(eventBase({
    id: 'evt_2', shortId: 2, title: '超过 24 小时的事件', updatedAt: NOW - 25 * 3600_000,
  })));
  writeFile(path.join(eventsDir, 'evt_3.json'), JSON.stringify(eventBase({
    id: 'evt_3', shortId: 3, title: '已终止的事件', closedAt: NOW - 1800_000, terminatedAt: NOW - 1800_000,
    updatedAt: NOW - 1800_000,
  })));
  writeFile(path.join(eventsDir, 'evt_4.json'), JSON.stringify(eventBase({
    id: 'evt_4', shortId: 4, title: '已关闭的事件', typeId: 'et_1', stageKey: 'st_4', stageIndex: 3,
    closedAt: NOW - 1200_000, updatedAt: NOW - 1200_000,
  })));
});

after(() => {
  delete process.env.KI_CONFIG_PATH;
  resetConfigCache();
  if (root) fs.rmSync(root, { recursive: true, force: true });
});

describe('buildContextBundle', () => {
  it('同一 scope 两次装配结果恒等（确定性）', async () => {
    const a = await buildContextBundle({ scope: 'mem', authScopes: null, config: cfg, nowMs: NOW });
    const b = await buildContextBundle({ scope: 'mem', authScopes: null, config: cfg, nowMs: NOW });
    assert.equal(a.block, b.block);
    assert.deepEqual(a.views, b.views);
  });

  it('首部「当前知识库」声明块：标题、库名与调用提示，且与 sections.scope 同源', async () => {
    const r = await buildContextBundle({ scope: 'mem', authScopes: null, config: cfg, nowMs: NOW });
    assert.match(r.block, /^## 当前知识库\n/);
    assert.match(r.sections.scope, /^## 当前知识库\n/);
    assert.match(r.sections.scope, /当前项目对应的 ki 知识库：`mem`/);
    assert.match(r.sections.scope, /scope 传 `mem`/);
    assert.equal(r.block.split('\n\n')[0], r.sections.scope, '首块必须与 sections.scope 完全一致');
    assert.ok(r.block.indexOf('## 当前知识库') < r.block.indexOf('## 项目规则'), 'scope 声明必须排在五块之前');
  });

  it('空库也注入 scope 首块（block 恒非空，五块仍不出现标题）', async () => {
    const r = await buildContextBundle({ scope: 'other', authScopes: null, config: cfg, nowMs: NOW });
    // other 无本库规则 / 无关联 / 无资源 / 无事件 / 无视图（用空视图配置验证全空场景）
    const savedViews = fs.readFileSync(path.join(root, 'views.json'), 'utf8');
    fs.writeFileSync(path.join(root, 'views.json'), JSON.stringify({ version: 2, views: {} }), 'utf8');
    try {
      const empty = await buildContextBundle({ scope: 'other', authScopes: null, config: cfg, nowMs: NOW });
      assert.ok(empty.block.trim().length > 0, '空库也必须有 scope 首块，block 不得为空');
      assert.ok(empty.block.startsWith(`${empty.sections.scope}\n\n`), 'scope 首块必须排在最前');
      assert.equal(empty.sections.links, '');
      assert.equal(empty.sections.resources, '');
      assert.equal(empty.sections.events, '');
      assert.equal(empty.sections.views, '');
      assert.doesNotMatch(empty.sections.rules, /### other/, '本库无规则时只保留全局规则段');
    } finally {
      fs.writeFileSync(path.join(root, 'views.json'), savedViews, 'utf8');
    }
    assert.match(r.block, /## 当前知识库/);
  });

  it('scope 含换行/控制字符/反引号时归一为单行安全文本（不破坏标题结构）', async () => {
    const mod = await import('../src/lib/context-bundle.js');
    const text = mod.buildScopeBlock('bad\n## 注入标题\r\t`x`');
    const lines = text.split('\n');
    assert.equal(lines.length, 2, 'scope 声明块恒为两行（标题 + 一行正文）');
    assert.equal(lines[0], '## 当前知识库');
    assert.ok(!lines[1]!.includes('\n') && !lines[1]!.includes('\r') && !lines[1]!.includes('\t'));
    assert.ok(!lines[1]!.includes('`x`'), '反引号应被替换，防破坏行内代码');
    const empty = mod.buildScopeBlock('   ');
    assert.match(empty, /unknown/);
  });

  it('首块 + 五块按顺序出现：当前知识库 → 规则 → 关联知识库 → 关联资源目录 → 最近事件 → 知识视图', async () => {
    const r = await buildContextBundle({ scope: 'mem', authScopes: null, config: cfg, nowMs: NOW });
    const order = ['## 当前知识库', '## 项目规则', '## 关联知识库', '## 关联资源目录', '## 最近 24 小时更新的事件', '## 知识视图']
      .map((k) => r.block.indexOf(k));
    for (const i of order) assert.ok(i >= 0, `块缺失：${i}`);
    assert.deepEqual(order, [...order].sort((x, y) => x - y), '首块与五块顺序必须固定');
  });

  it('最近 24 小时更新的事件：列 #号 + 标题 + 阶段，不含描述，超 24h 排除', async () => {
    const r = await buildContextBundle({ scope: 'mem', authScopes: null, config: cfg, nowMs: NOW });
    const ev = r.sections.events;
    assert.match(ev, /## 最近 24 小时更新的事件/);
    assert.match(ev, /- #1 最近一小时更新的事件 · 分析中/);
    assert.doesNotMatch(ev, /超过 24 小时的事件/, '25 小时前更新的事件不得出现');
    assert.doesNotMatch(ev, /这段描述不应出现在上下文里/, '事件描述不得进上下文');
    assert.match(ev, /- #3 已终止的事件 · 分析中·已终止/, '已终止事件状态追加「已终止」');
    assert.match(ev, /- #4 已关闭的事件 · 已关闭/, '已收口事件状态为末位阶段名');
  });

  it('脏记录缺 title/shortId 不抛错（单条容错，其余事件照常列出）', () => {
    return import('../src/lib/context-bundle.js').then((mod) => {
      const bad = {
        id: 'e_bad', scope: 'mem', typeId: 'et_1', stageKey: 'st_1', stageIndex: 0,
        closedAt: null, revision: 1, createdAt: NOW - 2000, updatedAt: NOW - 500,
      };
      const text = mod.buildEventsBlock({
        events: [bad as never],
        typeStageNames: new Map([['et_1\u0000st_1', '排查中']]),
        nowMs: NOW,
      });
      assert.match(text, /排查中/, '缺 title/shortId 仍输出该行状态，不得抛错');
    });
  });

  it('最近事件按 updatedAt 降序，且超上限时说明「另有 N 条未列出」', async () => {
    // 另建一个只有 fresh 事件太多的情况：临时写入 12 条（mem 库共用 eventsDir，用单独 scope「other」避免污染）
    // 直接调用 buildEventsBlock 纯函数校验上限更稳定
    const mod = await import('../src/lib/context-bundle.js');
    const many = Array.from({ length: CONTEXT_EVENTS_INJECT_MAX + 2 }, (_, i) => ({
      id: `e${i}`, shortId: i + 1, scope: 'mem', title: `事件${i + 1}`, typeId: 'et_1', stageKey: 'st_1',
      stageIndex: 0, closedAt: null, revision: 1, createdAt: NOW - 3600_000 * 2,
      updatedAt: NOW - 60_000 * (i + 1),
    }));
    const text = mod.buildEventsBlock({
      events: many as never,
      typeStageNames: new Map([['et_1\u0000st_1', '排查中']]),
      nowMs: NOW,
    });
    const lines = text.split('\n').filter((l) => l.startsWith('- #'));
    assert.equal(lines.length, CONTEXT_EVENTS_INJECT_MAX);
    assert.match(lines[0]!, /事件1/, '最新的排最前');
    assert.match(text, /另有 2 条未列出/);
  });

  it('规则块含 __global__ 规则与本库规则', async () => {
    const r = await buildContextBundle({ scope: 'mem', authScopes: null, config: cfg, nowMs: NOW });
    assert.match(r.sections.rules, /全局规则一条/);
    assert.match(r.sections.rules, /mem 规则一条/);
  });

  it('资源目录只列名字 + 提示，不注入 KIAGENTS 摘要', async () => {
    const r = await buildContextBundle({ scope: 'mem', authScopes: null, config: cfg, nowMs: NOW });
    assert.match(r.sections.resources, /ghost-dir/);
    assert.match(r.sections.resources, /可用 ki_ask 查/);
    assert.doesNotMatch(r.sections.resources, /知识库副本中的说明/, 'KIAGENTS 正文不得进注入上下文');
    assert.doesNotMatch(r.block, /知识库副本中的说明/);
  });

  it('空块不出现标题（other 无本库规则/无关联出边/无资源/无事件）', async () => {
    const r = await buildContextBundle({ scope: 'other', authScopes: null, config: cfg, nowMs: NOW });
    // other 只看到全局规则（本库小节为空）
    assert.doesNotMatch(r.sections.rules, /### other/);
    assert.equal(r.sections.links, '');
    assert.equal(r.sections.resources, '');
    assert.doesNotMatch(r.block, /## 关联知识库/);
    assert.doesNotMatch(r.block, /## 关联资源目录/);
    // other 是 view-a 成员（授权全开时可见）
    assert.match(r.sections.views, /view-a/);
  });

  it('视图块含所属视图与成员', async () => {
    const r = await buildContextBundle({ scope: 'mem', authScopes: null, config: cfg, nowMs: NOW });
    assert.match(r.sections.views, /view-a/);
    assert.match(r.sections.views, /mem/);
    assert.match(r.sections.views, /other/);
  });
});

describe('findViewsForScope 授权过滤', () => {
  it('authScopes=null（不限权）→ 返回全部含该成员的视图', () => {
    const views = findViewsForScope({ config: cfg, scope: 'mem', authScopes: null });
    assert.deepEqual(views.map((v) => v.view), ['view-a', 'view-b']);
  });

  it('只有成员无视图名 → 视图不出现（授权视图 ∧ 全部成员）', () => {
    const views = findViewsForScope({ config: cfg, scope: 'mem', authScopes: ['mem', 'other'] });
    assert.deepEqual(views, []);
  });

  it('授权视图名 + 全部成员 → 该视图出现；缺任一成员则整条不出现', () => {
    const ok = findViewsForScope({ config: cfg, scope: 'mem', authScopes: ['mem', 'other', 'view-a'] });
    assert.deepEqual(ok.map((v) => v.view), ['view-a']);
    const partial = findViewsForScope({ config: cfg, scope: 'mem', authScopes: ['mem', 'view-a'] });
    assert.deepEqual(partial, []);
  });

  it('视图表损坏时不抛，返回空数组', () => {
    fs.writeFileSync(path.join(root, 'views.json'), '{broken', 'utf8');
    try {
      const views = findViewsForScope({ config: cfg, scope: 'mem', authScopes: null });
      assert.deepEqual(views, []);
    } finally {
      seedViews();
    }
  });
});

describe('readViews 导出可用', () => {
  it('readViews 能读到视图表', () => {
    const views = readViews(cfg);
    assert.ok(Object.prototype.hasOwnProperty.call(views, 'view-a'));
  });
});
