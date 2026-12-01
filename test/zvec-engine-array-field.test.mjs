/**
 * zvec-engine-array-field.test.mjs —— ARRAY_STRING 字段与包含式过滤
 *
 * 需求：REQ-20261201-001（`CodeWikiHub/kisearch/requirements/zvec-engine-array-field/`）
 * 覆盖：§7.1 A1-A15（功能验收）+ §7.2 B1-B7（负向验收）
 *
 * 建库需真实 zvec worker；编译期用例单独一组（只测 compileFilter，不启引擎）。
 */

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { ZvecEngine, InvalidFilterError, SchemaMismatchError } from '../dist/zvec-engine/index.js';
import {
  buildAllowedFields,
  compileFilter,
  MAX_CONTAIN_VALUES,
} from '../dist/zvec-engine/filter/compiler.js';
import { DIM, hashVector, makeDbPath } from './zvec-engine-fixtures.mjs';

// ─── 编译期用例（纯函数，不启引擎） ───

const SCALAR_FIELDS = [
  { name: 'tags', dataType: 'ARRAY_STRING', indexed: true },
  { name: 'tag', dataType: 'STRING', indexed: true },
  { name: 'score', dataType: 'FLOAT' },
  { name: 'content', dataType: 'STRING' },
];
const allowed = buildAllowedFields(SCALAR_FIELDS, 'content');
const compile = (f) => compileFilter(f, allowed, SCALAR_FIELDS);

describe('编译期 · contain 操作符', () => {
  test('A3 语法：contain_any 单值', () => {
    assert.equal(compile({ field: 'tags', op: 'contain_any', values: ['a'] }), "tags CONTAIN_ANY ('a')");
  });

  test('A3 语法：contain_any 多值 OR 语义（单条表达式）', () => {
    assert.equal(
      compile({ field: 'tags', op: 'contain_any', values: ['a', 'b'] }),
      "tags CONTAIN_ANY ('a','b')",
    );
  });

  test('A4 语法：contain_all 多值', () => {
    assert.equal(
      compile({ field: 'tags', op: 'contain_all', values: ['a', 'b'] }),
      "tags CONTAIN_ALL ('a','b')",
    );
  });

  test('A5 语法：not_contain_any 用后缀式否定', () => {
    const sql = compile({ field: 'tags', op: 'not_contain_any', values: ['a'] });
    assert.equal(sql, "tags NOT CONTAIN_ANY ('a')");
    assert.ok(!sql.startsWith('NOT'), '不得产出前缀式 NOT（引擎解析不了）');
  });

  test('A6 中文值原样进入表达式', () => {
    assert.equal(
      compile({ field: 'tags', op: 'contain_any', values: ['采集下发'] }),
      "tags CONTAIN_ANY ('采集下发')",
    );
  });

  test('A7 与标量条件 AND 组合', () => {
    const sql = compile({
      and: [
        { field: 'tag', op: '==', value: 'x' },
        { field: 'tags', op: 'contain_any', values: ['a'] },
      ],
    });
    assert.equal(sql, "(tag = 'x') AND (tags CONTAIN_ANY ('a'))");
  });

  test('A10 contain_any 33 值 → 2 条 OR 分批，外层有括号', () => {
    const values = Array.from({ length: 33 }, (_, i) => `t${i}`);
    const sql = compile({ field: 'tags', op: 'contain_any', values });
    const parts = sql.split(' OR ');
    assert.equal(parts.length, 2, `应拆 2 批，got: ${sql}`);
    assert.ok(sql.startsWith('(') && sql.endsWith(')'), '分批结果必须有外层括号');
    // 首批 32 个值，次批 1 个（t0..t31 / t32）
    assert.equal(parts[0].split(',').length, MAX_CONTAIN_VALUES, `首批应为 ${MAX_CONTAIN_VALUES} 值`);
    assert.equal(parts[1].split(',').length, 1);
  });

  test('A11 contain_all 40 值 → AND 分批', () => {
    const values = Array.from({ length: 40 }, (_, i) => `t${i}`);
    const sql = compile({ field: 'tags', op: 'contain_all', values });
    assert.equal(sql.split(' AND ').length, 2, `contain_all 分批应 AND 连接，got: ${sql}`);
    assert.ok(sql.startsWith('(') && sql.endsWith(')'));
  });

  test('A12 not_contain_any 40 值 → AND 分批', () => {
    const values = Array.from({ length: 40 }, (_, i) => `t${i}`);
    const sql = compile({ field: 'tags', op: 'not_contain_any', values });
    assert.equal(sql.split(' AND ').length, 2, `not_contain_any 分批应 AND 连接，got: ${sql}`);
    assert.ok(sql.startsWith('(') && sql.endsWith(')'));
  });

  test('A10/A11/A12 边界：恰好 32 值不拆批', () => {
    const values = Array.from({ length: MAX_CONTAIN_VALUES }, (_, i) => `t${i}`);
    const sql = compile({ field: 'tags', op: 'contain_any', values });
    assert.ok(!sql.includes(' OR '), `32 值不应拆批，got: ${sql}`);
  });

  test('重复值去重：不占 32 值配额、不撑长表达式', () => {
    // 33 个值但只有 a/b 两个唯一值 → 不拆批
    const dup = [...Array(32).fill('a'), 'b'];
    const sql = compile({ field: 'tags', op: 'contain_any', values: dup });
    assert.ok(!sql.includes(' OR '), `重复值不应触发拆批，got: ${sql}`);
    assert.equal(sql, "tags CONTAIN_ANY ('a','b')");
  });

  test('去重不改变语义：contain_all 重复值等价于唯一值', async () => {
    // 语义论证：重复值不增加约束，assertStringArray 已保证非空
    const sql = compile({ field: 'tags', op: 'contain_all', values: ['a', 'a', 'b'] });
    assert.equal(sql, "tags CONTAIN_ALL ('a','b')");
  });

  test('B5 值含单引号只转义引号', () => {
    assert.equal(compile({ field: 'tags', op: 'contain_any', values: ["a'b"] }), "tags CONTAIN_ANY ('a\\'b')");
  });

  test('B6 值含反斜杠不双写', () => {
    const sql = compile({ field: 'tags', op: 'contain_any', values: [String.raw`C:\path\doc`] });
    assert.equal(sql, String.raw`tags CONTAIN_ANY ('C:\path\doc')`);
    assert.ok(!sql.includes('\\\\'), `反斜杠不应双写，got: ${sql}`);
  });
});

describe('编译期 · 负向', () => {
  test('B1 STRING 字段用 contain_any → InvalidFilterError（含字段名）', () => {
    assert.throws(
      () => compile({ field: 'tag', op: 'contain_any', values: ['a'] }),
      (err) => err instanceof InvalidFilterError && err.message.includes('tag'),
    );
  });

  test('B2 contain_any([]) → InvalidFilterError', () => {
    assert.throws(() => compile({ field: 'tags', op: 'contain_any', values: [] }), InvalidFilterError);
  });

  test('B3 contain_any 非字符串值 → InvalidFilterError', () => {
    assert.throws(
      () => compile({ field: 'tags', op: 'contain_any', values: [1, 2, 3] }),
      InvalidFilterError,
    );
  });

  test('标量操作符配数组值 → 报 array 并指向 contain 操作符（不报含糊的 object）', () => {
    assert.throws(
      () => compile({ field: 'tag', op: '==', value: ['a', 'b'] }),
      (err) => err instanceof InvalidFilterError
        && err.message.includes('array')
        && err.message.includes('contain_any'),
    );
  });

  test('B7 值以反斜杠结尾 → InvalidFilterError', () => {
    assert.throws(
      () => compile({ field: 'tags', op: 'contain_any', values: ['x\\'] }),
      InvalidFilterError,
    );
    assert.throws(
      () => compile({ field: 'tag', op: '==', value: 'x\\' }),
      InvalidFilterError,
    );
  });

  test('B7b 反斜杠紧邻单引号 → InvalidFilterError（引擎无法表达）', () => {
    // `a\'b` 经转义会变成 `'a\\'b'`，值里的反斜杠丢失 → lexer error / 永远查不到
    assert.throws(
      () => compile({ field: 'tags', op: 'contain_any', values: ["a\\'b"] }),
      (err) => err instanceof InvalidFilterError && err.message.includes('backslash before quote'),
    );
    assert.throws(
      () => compile({ field: 'tag', op: '==', value: "a\\'b" }),
      InvalidFilterError,
    );
  });

  test('ARRAY_STRING 字段用 == → InvalidFilterError（指向 contain 操作符）', () => {
    assert.throws(
      () => compile({ field: 'tags', op: '==', value: 'a' }),
      (err) => err instanceof InvalidFilterError && err.message.includes('contain_any'),
    );
  });

  test('N11 not 已删除：{ not } 不再产出前缀式表达式', () => {
    assert.throws(() => compile({ not: { field: 'tag', op: '==', value: 'A' } }));
  });

  test('运行期拒绝未知 op（.mjs 调用方不受 TS 保护，不得静默落入 NOT CONTAIN_ANY）', () => {
    assert.throws(
      () => compile({ field: 'tags', op: 'no_such_op', values: ['a'] }),
      (err) => err instanceof InvalidFilterError && err.message.includes('unknown contain operator'),
    );
    // 误把标量操作符配 values：原本会静默产出 NOT CONTAIN_ANY（语义完全相反）
    assert.throws(
      () => compile({ field: 'tags', op: '==', values: ['a', 'b'] }),
      (err) => err instanceof InvalidFilterError && err.message.includes('unknown contain operator'),
    );
  });

  test('contain 类操作符缺 values → 提示缺数组，而非误导"改用 contain_any"', () => {
    assert.throws(
      () => compile({ field: 'tags', op: 'contain_any' }),
      (err) => err instanceof InvalidFilterError
        && err.message.includes('requires a "values" array')
        && !err.message.includes('use contain_any'),
    );
    assert.throws(
      () => compile({ field: 'tags', op: 'contain_all', value: 'a' }),
      (err) => err instanceof InvalidFilterError && err.message.includes('got: value'),
    );
  });

  test('遗漏 scalarFields 时 contain 不静默成功', () => {
    const onlyNames = buildAllowedFields(SCALAR_FIELDS, 'content');
    assert.throws(
      () => compileFilter({ field: 'tags', op: 'contain_any', values: ['a'] }, onlyNames),
      InvalidFilterError,
    );
  });

  test('MAX_DEPTH：33 层 and 嵌套 → InvalidFilterError', () => {
    let deep = { field: 'tag', op: '==', value: 'A' };
    for (let i = 0; i < 33; i++) deep = { and: [deep] };
    assert.throws(() => compile(deep), InvalidFilterError);
  });

  test('MAX_FILTER_LENGTH：超长表达式 → InvalidFilterError', () => {
    // 每批 32 值 × 约 40 字符 ≈ 1280 字符/批；1500 个值约 47 批 → 远超 4000
    const values = Array.from({ length: 1500 }, (_, i) => `tag-value-${i}`);
    assert.throws(
      () => compile({ field: 'tags', op: 'contain_any', values }),
      (err) => err instanceof InvalidFilterError && err.message.includes('too long'),
    );
  });

  test('MAX_FILTER_LENGTH 同样约束标量 or 堆积（作用域是整个产物，不只是 contain）', () => {
    const clauses = Array.from({ length: 300 }, (_, i) => ({
      field: 'tag', op: '==', value: `v${i}-padding-padding`,
    }));
    assert.throws(
      () => compile({ or: clauses }),
      (err) => err instanceof InvalidFilterError && err.message.includes('too long'),
    );
  });

  test('业务分批规模（50 个 group OR）仍在限内', () => {
    const clauses = Array.from({ length: 50 }, (_, i) => ({
      field: 'tag', op: '==', value: `langchain/stages/${i}-入门与模型层`,
    }));
    const sql = compile({ or: clauses });
    assert.ok(sql.length < 4000, `50 组应远低于上限，got: ${sql.length}`);
  });
});

// ─── 引擎集成用例（真实 zvec worker） ───

/** 建一个含 ARRAY_STRING 字段的 engine */
async function freshArrayEngine(t, dbPath = makeDbPath('zvec-arr-')) {
  const engine = await ZvecEngine.create({
    dbPath,
    collection: {
      name: 'arr_col',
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
      embed: async (texts) => texts.map((x) => hashVector(x)),
    },
  });
  t.after(async () => { try { await engine.close(); } catch { /* 已关 */ } });
  return engine;
}

const SEED = [
  { id: 'a1', text: 'alpha doc', fields: { tags: ['api', 'decision'], scope: 's1' } },
  { id: 'a2', text: 'beta doc', fields: { tags: ['api'], scope: 's1' } },
  { id: 'a3', text: 'gamma doc', fields: { tags: [], scope: 's1' } },
  { id: 'a4', text: 'delta 采集下发', fields: { tags: ['采集下发'], scope: 's2' } },
];

describe('引擎集成 · ARRAY_STRING', () => {
  let engine;
  before(async () => {
    engine = await ZvecEngine.create({
      dbPath: makeDbPath('zvec-arr-shared-'),
      collection: {
        name: 'arr_col',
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
        embed: async (texts) => texts.map((x) => hashVector(x)),
      },
    });
    await engine.upsert(SEED);
  });
  after(async () => { try { await engine.close(); } catch { /* 已关 */ } });

  test('A1 建表含 ARRAY_STRING + indexed 成功', async () => {
    const info = await engine.info();
    const tags = info.scalarFields.find((f) => f.name === 'tags');
    assert.ok(tags, 'schema 应含 tags 字段');
    assert.equal(tags.dataType, 'ARRAY_STRING');
  });

  test('A2 fetch 读回数组，不被静默丢弃', async () => {
    const docs = await engine.fetch(['a1']);
    assert.equal(docs.length, 1);
    assert.deepEqual(docs[0].fields.tags, ['api', 'decision']);
  });

  test('A2 检索结果同样带回数组字段', async () => {
    const hits = await engine.vectorSearch({ vector: hashVector('alpha doc'), topk: 1 });
    assert.equal(hits.length, 1);
    assert.deepEqual(hits[0].fields.tags, ['api', 'decision']);
  });

  test('A3 contain_any 过滤', async () => {
    const ids = await engine.listIds({ field: 'tags', op: 'contain_any', values: ['api'] }, 100);
    assert.deepEqual(ids.sort(), ['a1', 'a2']);
  });

  test('A4 contain_all 过滤', async () => {
    const ids = await engine.listIds({ field: 'tags', op: 'contain_all', values: ['api', 'decision'] }, 100);
    assert.deepEqual(ids, ['a1']);
  });

  test('A5 not_contain_any 过滤（含空数组文档）', async () => {
    const ids = await engine.listIds({ field: 'tags', op: 'not_contain_any', values: ['api'] }, 100);
    assert.deepEqual(ids.sort(), ['a3', 'a4'], 'tags: [] 的文档应命中 not_contain_any');
  });

  test('A6 中文标签过滤', async () => {
    const ids = await engine.listIds({ field: 'tags', op: 'contain_any', values: ['采集下发'] }, 100);
    assert.deepEqual(ids, ['a4']);
  });

  test('A7 与 scope 条件 AND 组合', async () => {
    const ids = await engine.listIds({
      and: [
        { field: 'scope', op: '==', value: 's1' },
        { field: 'tags', op: 'contain_any', values: ['api'] },
      ],
    }, 100);
    assert.deepEqual(ids.sort(), ['a1', 'a2']);
  });

  test('A8 纯标量过滤（listIds 路径）不受影响', async () => {
    const ids = await engine.listIds({ field: 'scope', op: '==', value: 's2' }, 100);
    assert.deepEqual(ids, ['a4']);
  });

  test('A9 按 contain_any 枚举后删除（deleteByFilter 的等价两步路径）', async (t) => {
    const eng = await freshArrayEngine(t);
    await eng.upsert([
      { id: 'd1', text: 'x1', fields: { tags: ['del'], scope: 's1' } },
      { id: 'd2', text: 'x2', fields: { tags: ['keep'], scope: 's1' } },
    ]);
    const ids = await eng.listIds({ field: 'tags', op: 'contain_any', values: ['del'] }, 1000);
    assert.deepEqual(ids, ['d1']);
    const res = await eng.delete(ids);
    assert.equal(res.ok, 1);
    const left = await eng.listIds(undefined, 100);
    assert.deepEqual(left, ['d2']);
  });

  test('A10 引擎层：33 个值分批后结果正确', async () => {
    const values = Array.from({ length: 33 }, (_, i) => `n${i}`);
    // 前 32 个都不存在，第 33 个存在（'api' 不在 values 里，故另建一条）
    values[32] = 'api';
    const ids = await engine.listIds({ field: 'tags', op: 'contain_any', values }, 100);
    assert.deepEqual(ids.sort(), ['a1', 'a2']);
  });

  test('A11 引擎层：40 个值 contain_all 跨批 AND 语义', async (t) => {
    const eng = await freshArrayEngine(t);
    const all40 = Array.from({ length: 40 }, (_, i) => `v${i}`);
    // full 含全部 40 个（跨两批都满足）；partial 缺批 2 里的一个（批 1 满足、批 2 不满足）
    await eng.upsert([
      { id: 'full', text: 'full doc', fields: { tags: all40, scope: 's1' } },
      { id: 'partial', text: 'partial doc', fields: { tags: all40.slice(0, 39), scope: 's1' } },
    ]);
    const ids = await eng.listIds({ field: 'tags', op: 'contain_all', values: all40 }, 100);
    assert.deepEqual(ids, ['full'], '只有含全部 40 个值的文档命中（AND 跨批等价）');
  });

  test('A12 引擎层：40 个值 not_contain_any 分批', async () => {
    const values = Array.from({ length: 40 }, (_, i) => `n${i}`);
    values[0] = 'api';
    const ids = await engine.listIds({ field: 'tags', op: 'not_contain_any', values }, 100);
    assert.deepEqual(ids.sort(), ['a3', 'a4'], 'tags: [] 与不含 api 的文档应命中');
  });

  test('B5 中文 + 单引号值过滤正确', async (t) => {
    const eng = await freshArrayEngine(t);
    await eng.upsert([{ id: 'q1', text: 'q', fields: { tags: ["it's 组"], scope: 's1' } }]);
    const ids = await eng.listIds({ field: 'tags', op: 'contain_any', values: ["it's 组"] }, 100);
    assert.deepEqual(ids, ['q1']);
  });

  test('B6 含反斜杠的值单写可命中', async (t) => {
    const eng = await freshArrayEngine(t);
    const tricky = String.raw`C:\path\doc`;
    await eng.upsert([{ id: 'w1', text: 'w', fields: { tags: [tricky], scope: 's1' } }]);
    const ids = await eng.listIds({ field: 'tags', op: 'contain_any', values: [tricky] }, 100);
    assert.deepEqual(ids, ['w1']);
  });
});

// ─── schema 回读（A13 / A14） ───

describe('引擎集成 · schema 回读与 schemaAssert', () => {
  test('A13/A14 数组字段经 info 回读 + schemaAssert 同 schema 断言通过', async (t) => {
    const dbPath = makeDbPath('zvec-arr-schema-');
    const scalarFields = [
      { name: 'tags', dataType: 'ARRAY_STRING', indexed: true },
      { name: 'content', dataType: 'STRING' },
    ];
    const engine = await ZvecEngine.create({
      dbPath,
      collection: {
        name: 'arr_col',
        denseField: 'dense',
        dimension: DIM,
        metric: 'COSINE',
        scalarFields,
        fts: { field: 'content', tokenizer: 'jieba' },
      },
      embedding: { dimension: DIM, embed: async (texts) => texts.map((x) => hashVector(x)) },
    });
    t.after(async () => { try { await engine.close(); } catch { /* 已关 */ } });

    // A13：info() 回读的 dataType 必须是 ARRAY_STRING（不是 STRING）
    const info = await engine.info();
    const tags = info.scalarFields.find((f) => f.name === 'tags');
    assert.equal(tags.dataType, 'ARRAY_STRING', 'reverseDataType 必须命中 ARRAY_STRING 分支');

    await engine.close();

    // A14：同一份 schema 作 schemaAssert 必须通过（A13 未修时会误报 expected ARRAY_STRING, got STRING）
    const engine2 = await ZvecEngine.open({
      dbPath,
      collectionName: 'arr_col',
      embedding: { dimension: DIM, embed: async (texts) => texts.map((x) => hashVector(x)) },
      schemaAssert: { dimension: DIM, metric: 'COSINE', scalarFields },
    });
    assert.equal(engine2.isOpen(), true);
    await engine2.close();
  });

  test('N10 旧库 STRING 用 ARRAY_STRING 断言 → SchemaMismatchError（fail-loud）', async (t) => {
    const dbPath = makeDbPath('zvec-arr-old-');
    const engine = await ZvecEngine.create({
      dbPath,
      collection: {
        name: 'old_col',
        denseField: 'dense',
        dimension: DIM,
        metric: 'COSINE',
        scalarFields: [
          { name: 'tags', dataType: 'STRING', indexed: true },
          { name: 'content', dataType: 'STRING' },
        ],
        fts: { field: 'content', tokenizer: 'jieba' },
      },
      embedding: { dimension: DIM, embed: async (texts) => texts.map((x) => hashVector(x)) },
    });
    await engine.close();
    t.after(async () => { try { await engine.close(); } catch { /* 已关 */ } });

    await assert.rejects(
      () => ZvecEngine.open({
        dbPath,
        collectionName: 'old_col',
        embedding: { dimension: DIM, embed: async (texts) => texts.map((x) => hashVector(x)) },
        schemaAssert: { scalarFields: [{ name: 'tags', dataType: 'ARRAY_STRING' }] },
      }),
      (err) => err instanceof SchemaMismatchError
        && err.message.includes('ARRAY_STRING')
        && err.message.includes('STRING'),
    );
  });

  test('B4 ARRAY_STRING 作 FTS 字段 → InvalidSchemaError', async () => {
    await assert.rejects(
      () => ZvecEngine.create({
        dbPath: makeDbPath('zvec-arr-fts-'),
        collection: {
          name: 'bad_col',
          denseField: 'dense',
          dimension: DIM,
          metric: 'COSINE',
          scalarFields: [{ name: 'tags', dataType: 'ARRAY_STRING' }],
          fts: { field: 'tags', tokenizer: 'jieba' },
        },
        embedding: { dimension: DIM, embed: async (texts) => texts.map((x) => hashVector(x)) },
      }),
      /must be STRING type, got: ARRAY_STRING/,
    );
  });

  test('N6 写入 tags: null → 拒绝并报错，不静默转 []', async (t) => {
    const eng = await freshArrayEngine(t);
    // 原生层拒绝 null 标量字段（'Expected scalar field[tags] to be an array'），
    // 引擎把批级异常向上抛——关键是**不静默转成 []**（转 [] 会破坏 NOT CONTAIN_ANY 语义）。
    await assert.rejects(
      () => eng.upsert([{ id: 'n1', text: 'null tags', fields: { tags: null, scope: 's1' } }]),
      /Expected scalar field\[tags\] to be an array/,
    );
    const left = await eng.listIds(undefined, 10);
    assert.deepEqual(left, [], '失败的文档不应留下半成品');
  });
});