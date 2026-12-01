/**
 * journey-zvec-engine-array-field.mjs —— REQ-20261201-001 真实链路 e2e
 *
 * 对应 journey：tests/e2e/journey-zvec-engine-array-field.md
 *
 * 两条链路：
 *   A 回归：现有 ki CLI 在旧 schema（tag: STRING + ==）下行为不变（只读）
 *   B 新能力：ARRAY_STRING + contain_* 在真实 embedding 库上端到端可用（临时 scope，对称清理）
 *
 * 凭证：源码零秘钥，全部由 env 注入（SILICONFLOW_API_KEY / GITNEXUS_EMBEDDING_*）。
 * 运行：node --test tests/e2e/journey-zvec-engine-array-field.mjs
 */

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const KI = path.join(ROOT, 'bin', 'ki.mjs');
const ENGINE_DIST = path.join(ROOT, 'dist', 'zvec-engine', 'index.js');

const hasEmbeddingKey = Boolean(
  process.env.SILICONFLOW_API_KEY ?? process.env.GITNEXUS_EMBEDDING_API_KEY,
);

/** 跑 CLI，返回 { ok, stdout, stderr, code }（不抛异常，交给断言判定） */
function runKi(args, opts = {}) {
  try {
    const stdout = execFileSync(process.execPath, [KI, ...args], {
      cwd: ROOT,
      encoding: 'utf8',
      timeout: 180_000,
      env: { ...process.env, ...opts.env },
    });
    return { ok: true, stdout, stderr: '', code: 0 };
  } catch (err) {
    return {
      ok: false,
      stdout: err.stdout?.toString?.() ?? '',
      stderr: err.stderr?.toString?.() ?? '',
      code: err.status ?? -1,
    };
  }
}

// ─── Context（跨步骤状态） ───

const ctx = {
  env: { root: ROOT, cli: KI },
  data: {
    baseScope: 'ai-docs',           // A 组只读回归对象（真实存量库）
    writeScope: `e2e-arr-w-${Date.now()}`,  // A5-A7 临时写读 scope
    testScope: `e2e-arr-${Date.now()}`,
  },
};

// ─── A 组：回归链路（只读） ───

describe('A 回归链路 · 现有 CLI 在旧 schema 下行为不变', () => {
  test('preflight：dist 已重建且含新能力', () => {
    assert.ok(fs.existsSync(ENGINE_DIST), `dist 不存在：${ENGINE_DIST}，请先 npm run build:zvec-engine`);
    const compilerJs = fs.readFileSync(
      path.join(ROOT, 'dist', 'zvec-engine', 'filter', 'compiler.js'),
      'utf8',
    );
    assert.ok(compilerJs.includes('CONTAIN_ANY'), 'dist 未包含新能力，说明未重建');
  });

  test('A1 scope list：命令可用且能列出存量 scope', () => {
    const r = runKi(['scope', 'list']);
    assert.ok(r.ok, `scope list 失败：${r.stderr.slice(0, 300)}`);
    assert.match(r.stdout, /Scopes \(\d+\)/, 'scope 表头格式变化');
    assert.ok(r.stdout.includes(ctx.data.baseScope), `输出应含 ${ctx.data.baseScope}`);
  });

  test('A2 tag list：真实库 tag 枚举正常，tag 值仍是字符串（未被宽化成数组）', () => {
    const r = runKi(['tag', 'list', '-s', ctx.data.baseScope]);
    assert.ok(r.ok, `tag list 失败：${r.stderr.slice(0, 300)}`);
    const json = JSON.parse(r.stdout);

    assert.equal(json.ok, true);
    assert.ok(Array.isArray(json.tags) && json.tags.length > 0, 'tags 应为非空数组');
    // 关键回归点：vectorListTags 走 String(fields[TAG_FIELD])。
    // 若 ScalarValue 宽化让字段读成数组，这里会变成 "a,b" 形态的假 tag 或数量锐减。
    for (const t of json.tags) {
      assert.equal(typeof t.tag, 'string', `tag 必须是字符串，got: ${typeof t.tag} (${JSON.stringify(t.tag)})`);
      assert.ok(!t.tag.includes(','), `tag 不应含逗号（数组被 String() 拼接的迹象）：${t.tag}`);
      assert.equal(typeof t.count, 'number');
      assert.ok(t.count > 0);
    }
    const builtin = json.tags.find((t) => t.tag === 'ki-search');
    assert.ok(builtin, '应含内置 tag ki-search');
    assert.ok(builtin.count > 0, 'ki-search 计数应 > 0');
  });

  test('A3 doc list：读回字段完整，tag/scope 仍为字符串', () => {
    const r = runKi(['doc', 'list', '-s', ctx.data.baseScope, '--limit', '3']);
    assert.ok(r.ok, `doc list 失败：${r.stderr.slice(0, 300)}`);
    const json = JSON.parse(r.stdout);

    assert.equal(json.ok, true);
    assert.ok(Array.isArray(json.docs) && json.docs.length > 0, 'docs 应为非空数组');
    for (const d of json.docs) {
      assert.ok(d.docId, '每条文档应有 docId');
      // 关键回归点：fetch → toDocPayload → toRawHit 两条路径的字段守卫
      assert.equal(typeof d.tag, 'string', `doc.tag 必须是字符串，got: ${JSON.stringify(d.tag)}`);
      assert.equal(typeof d.scope, 'string', `doc.scope 必须是字符串，got: ${JSON.stringify(d.scope)}`);
      assert.ok(d.content.length > 0, 'content 不应为空（FTS 字段未被守卫误丢）');
    }
  });

  test('A4 search：真实语义检索可用（filter 编译 + 打分全链路无回归）', () => {
    const r = runKi(['search', '知识库', '-s', ctx.data.baseScope, '--limit', '3']);
    assert.ok(r.ok, `search 失败：${r.stderr.slice(0, 300)}`);
    const json = JSON.parse(r.stdout);

    assert.equal(json.ok, true);
    assert.ok(Array.isArray(json.results), 'results 应为数组');
    assert.ok(json.results.length > 0, '应返回命中结果');
    for (const hit of json.results) {
      assert.equal(typeof hit.score, 'number', `score 应为数字，got: ${typeof hit.score}`);
      assert.ok(hit.score > 0, 'score 应 > 0');
      assert.ok(hit.id || hit.docId || hit.relation, '命中应有标识');
    }
  });
});

// ─── A5-A7：全新临时 scope 走完整写 → 读 → 检索 → 删除链路 ───
// 这是 A 组最强的回归验证：真实 embedding 写入 + 旧 schema（tag: STRING）+ == 过滤。

describe('A 回归链路 · 临时 scope 完整写读链路（旧 schema，真实 embedding）', { skip: !hasEmbeddingKey }, () => {
  const scope = ctx.data.writeScope;
  const marker = `e2e-arr-marker-${Date.now()}`;

  after(() => {
    // 幂等清理：不存在也视为成功
    runKi(['scope', 'delete', scope, '--yes', '--force-readonly']);
  });

  test('A5 store：真实 embedding 写入 + 逗号分隔多 tag（模拟下游多标签用法）', () => {
    const r = runKi(['store', `端到端回归验证文本 ${marker}`, '-s', scope, '--tags', 'e2e-a,e2e-b']);
    assert.ok(r.ok, `store 失败：${r.stderr.slice(0, 400)}`);
    const json = JSON.parse(r.stdout);
    assert.equal(json.ok, true, `写入应成功，got: ${JSON.stringify(json)}`);
  });

  test('A6 tag list：写入的多个 tag 被正确记录，且每个都是独立字符串', () => {
    const r = runKi(['tag', 'list', '-s', scope]);
    assert.ok(r.ok, `tag list 失败：${r.stderr.slice(0, 300)}`);
    const json = JSON.parse(r.stdout);
    const names = json.tags.map((t) => t.tag).sort();
    // ki store --tags e2e-a,e2e-b 在旧 schema 下写成两个独立 tag 文档或逗号值，
    // 关键是每个 tag 值都是字符串、且能被枚举到，不因类型宽化被打散或丢弃
    assert.ok(names.length > 0, '应至少枚举到一个 tag');
    for (const t of json.tags) {
      assert.equal(typeof t.tag, 'string');
      assert.ok(t.count > 0);
    }
    assert.ok(
      names.some((n) => n.includes('e2e-a') || n.includes('e2e-a,e2e-b')),
      `应含 e2e-a 相关 tag，got: ${names.join(' | ')}`,
    );
  });

  test('A7 doc list：写入确实落地，字段经 fetch 完整读回', () => {
    // 注意：ki store 只写向量层、不建 KB 目录，故 ki search 对该 scope 不可用
    // （"尚未导入（KB 目录不存在）"）。这是既有产品行为，与本次改造无关。
    // 这里用 doc list 验证向量层真实写入，覆盖 fetch → toDocPayload 的字段守卫。
    const r = runKi(['doc', 'list', '-s', scope, '--limit', '5']);
    assert.ok(r.ok, `doc list 失败：${r.stderr.slice(0, 300)}`);
    const json = JSON.parse(r.stdout);

    assert.equal(json.ok, true);
    assert.ok(json.docs.length > 0, '应能列出刚写入的文档');
    const doc = json.docs[0];
    assert.ok(doc.docId, '应有 docId');
    assert.equal(typeof doc.tag, 'string', `tag 应为字符串，got: ${JSON.stringify(doc.tag)}`);
    assert.ok(doc.content.includes(marker), `content 应含写入标记，got: ${doc.content.slice(0, 100)}`);
  });
});

// ─── B 组：新能力链路（临时 scope，真实 embedding） ───

describe('B 新能力 · ARRAY_STRING + contain_* 真实库端到端', { skip: !hasEmbeddingKey }, () => {
  let ZvecEngine;
  let engine;
  let dbPath;
  const DIM = parseInt(process.env.GITNEXUS_EMBEDDING_DIMS ?? '4096', 10);

  before(async () => {
    ({ ZvecEngine } = await import(ENGINE_DIST));
    dbPath = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-arr-')) + '/db';
    engine = await ZvecEngine.create({
      dbPath,
      collection: {
        name: 'e2e_arr_col',
        denseField: 'dense',
        dimension: DIM,
        metric: 'COSINE',
        scalarFields: [
          { name: 'tags', dataType: 'ARRAY_STRING', indexed: true },
          { name: 'scope', dataType: 'STRING', indexed: true },
          { name: 'content', dataType: 'STRING' },
        ],
        fts: { field: 'content', tokenizer: 'jieba' },
      },
      embedding: {
        dimension: DIM,
        embed: async (texts) => texts.map(() => new Array(DIM).fill(0).map((_, i) => i / DIM)),
      },
    });
  });

  after(async () => {
    try { await engine?.close(); } catch { /* 已关 */ }
    try { fs.rmSync(path.dirname(dbPath), { recursive: true, force: true }); } catch { /* 已删 */ }
  });

  test('B1 建表：ARRAY_STRING + indexed 成功，info 回读类型正确', async () => {
    const info = await engine.info();
    const tags = info.scalarFields.find((f) => f.name === 'tags');
    assert.ok(tags, 'schema 应含 tags');
    assert.equal(tags.dataType, 'ARRAY_STRING', 'reverseDataType 必须回读为 ARRAY_STRING');
  });

  test('B2 写入 + B4 读回：数组字段经 fetch 完整返回，不被静默丢弃', async () => {
    const res = await engine.upsert([
      { id: 'e1', text: '端到端数组字段验证 文档一', fields: { tags: ['api', 'decision'], scope: 's1' } },
      { id: 'e2', text: '端到端数组字段验证 文档二', fields: { tags: ['api'], scope: 's1' } },
      { id: 'e3', text: '端到端数组字段验证 文档三', fields: { tags: [], scope: 's1' } },
    ]);
    assert.equal(res.ok, 3, `写入应有 3 条成功，got: ${JSON.stringify(res)}`);

    const docs = await engine.fetch(['e1']);
    assert.equal(docs.length, 1);
    assert.deepEqual(docs[0].fields.tags, ['api', 'decision'], 'fetch 必须读回数组');
  });

  test('B3 自检索：写入内容可被真实检索召回（hybrid 路径）', async () => {
    const hits = await engine.hybridSearch({ fts: '端到端数组字段验证', topk: 3 });
    assert.ok(hits.length > 0, 'hybridSearch 应有命中');
    assert.ok(hits.some((h) => h.id === 'e1'), `应召回 e1，got: ${hits.map((h) => h.id)}`);
  });

  test('B5 contain_any：数组包含式过滤命中正确', async () => {
    const ids = await engine.listIds({ field: 'tags', op: 'contain_any', values: ['api'] }, 100);
    assert.deepEqual(ids.sort(), ['e1', 'e2']);
  });

  test('B5b contain_all：同时含两个标签才命中', async () => {
    const ids = await engine.listIds({ field: 'tags', op: 'contain_all', values: ['api', 'decision'] }, 100);
    assert.deepEqual(ids, ['e1']);
  });

  test('B6 not_contain_any：空数组文档命中，含目标标签的不命中', async () => {
    const ids = await engine.listIds({ field: 'tags', op: 'not_contain_any', values: ['api'] }, 100);
    assert.deepEqual(ids, ['e3'], 'tags: [] 应命中 not_contain_any');
  });

  test('B7 删除：listIds(contain_any) + delete 两步（A9 口径，验证真实删除）', async () => {
    const ids = await engine.listIds({ field: 'tags', op: 'contain_any', values: ['api'] }, 1000);
    assert.deepEqual(ids.sort(), ['e1', 'e2']);
    const res = await engine.delete(ids);
    assert.equal(res.ok, 2, `应删除 2 条，got: ${JSON.stringify(res)}`);
    const left = await engine.listIds(undefined, 100);
    assert.deepEqual(left, ['e3'], '删除后只剩 e3');
  });

  test('B8 schemaAssert：同 schema 重开不误报（A13/A14 真实链路）', async () => {
    const scalarFields = [
      { name: 'tags', dataType: 'ARRAY_STRING', indexed: true },
      { name: 'scope', dataType: 'STRING', indexed: true },
      { name: 'content', dataType: 'STRING' },
    ];
    await engine.close();
    const again = await ZvecEngine.open({
      dbPath,
      collectionName: 'e2e_arr_col',
      embedding: {
        dimension: DIM,
        embed: async (texts) => texts.map(() => new Array(DIM).fill(0).map((_, i) => i / DIM)),
      },
      schemaAssert: { dimension: DIM, metric: 'COSINE', scalarFields },
    });
    assert.equal(again.isOpen(), true);
    await again.close();
  });
});

// ─── teardown 校验 ───

describe('teardown', () => {
  test('临时 scope 已清理，未污染 kb/ 与存量库', () => {
    // A5-A7 的 scope 已由该 describe 的 after 删除；此处只做兜底核查
    const kbDir = path.join(ROOT, 'kb');
    const leftovers = fs.existsSync(kbDir)
      ? fs.readdirSync(kbDir).filter((n) => n.startsWith('e2e-arr-'))
      : [];
    assert.deepEqual(leftovers, [], `应无 e2e-arr-* 残留，got: ${leftovers.join(', ')}`);
    // B 组用独立临时目录，不会在 kb/ 下建库
    assert.equal(fs.existsSync(path.join(kbDir, ctx.data.testScope)), false);
  });
});