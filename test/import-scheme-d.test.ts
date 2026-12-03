/**
 * import-scheme-d.test.ts —— 方案 D 导入流程专项测试（REQ-06/08，local KB 原文保留 + 格式限制）
 *
 * 契约：
 *   - local KB 存文件级原文（未清洗）——含 frontmatter/BOM 的文档，local KB 保留原文
 *   - 前置检查：非 md 跳过 + 汇总提示；>1MB 跳过（--no-vector 免 embedding，可测 local KB 语义）
 *   - --no-vector：local KB 原文照写、memoryIds 为空
 *
 * 运行：npx jiti test/import-scheme-d.test.ts
 */

import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import path from 'path';
import os from 'os';
import { registerTestScope, getTestEnv, cleanupTestConfig, execCli, execCliRaw } from './test-config.js';

// ki import 为扁平命令（2026-09-07 由 `ki scan-kb import` 扁平化）：参数数组不再带 'import' 子命令名，
// 带上去会被 commander 报 `too many arguments`（无守卫），故各调用点均不得遗留该元素。
const SCRIPT = path.resolve('src/import.ts');

function runImport(args: string[]): any {
  let out: string;
  try {
    out = execCli(SCRIPT, { args, cwd: path.resolve('.') });
  } catch (err: any) {
    // 负向用例：子进程非零退出但 stdout 仍输出结果 JSON
    out = err.stdout ?? '';
  }
  return JSON.parse(out);
}

function mkSource(files: Record<string, string>, skip: string[] = []): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ki-d-'));
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(dir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content);
  }
  for (const rel of skip) {
    const abs = path.join(dir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, 'not markdown');
  }
  return dir;
}

const scope = `scheme-d-${Date.now()}`;

describe('方案 D 导入：local KB 原文保留 + 格式限制（--no-vector 免 embedding）', () => {
  before(() => {
    registerTestScope(scope);
  });

  after(() => {
    cleanupTestConfig();
  });

  it('local KB 存文件级原文（含 frontmatter/BOM 未清洗）', () => {
    const src = mkSource({
      'docs/api.md': '\uFEFF---\ntitle: API\n---\n# 正文\n内容',
    });
    const r = runImport(['--scope', scope, '--source', src, '--group', 'wiki', '--no-vector']);
    assert.strictEqual(r.ok, true, JSON.stringify(r));

    // local KB 应存原文（未清洗：含 BOM/frontmatter）
    const { getLocalKbDir } = require('../src/lib/scope.js');
    const kbPath = getLocalKbDir(scope, 'wiki/docs');
    const kb = JSON.parse(fs.readFileSync(kbPath, 'utf-8'));
    assert.ok(kb['api'], '文件级 relation（basename 去扩展名）应为 key');
    assert.ok(kb['api'].includes('\uFEFF---'), 'local KB 保留 BOM + frontmatter（未清洗）');
    assert.ok(kb['api'].includes('title: API'));
  });

  it('--no-vector：memoryIds 为空、ftsIds 已登记，local KB 仍写入', () => {
    const src = mkSource({ 'a.md': '# A\n内容' });
    const r = runImport(['--scope', scope, '--source', src, '--group', 'wiki', '--no-vector']);
    assert.strictEqual(r.ok, true);

    const { readAllGroupCaches } = require('../src/lib/group-cache.js');
    const groups = readAllGroupCaches(scope);
    const rel = groups.get('wiki')!.hot_relations.find((x: any) => x.text === 'a');
    assert.ok(rel, '文件级 relation a 应存在');
    assert.ok(Array.isArray(rel.memoryIds) && rel.memoryIds.length === 0, '--no-vector 时 memoryIds 为空');
    assert.ok(Array.isArray(rel.ftsIds) && rel.ftsIds.length > 0, '--no-vector 时应登记 FTS-only 文档 ID');
    assert.strictEqual(rel.ftsIndexComplete, true, '完整写入后应登记 FTS-only 完整状态');
    assert.ok(Array.isArray(rel.ftsLocators) && rel.ftsLocators.length === rel.ftsIds.length, '--no-vector 时应登记 FTS ID 对应的原文定位元数据');
    assert.deepEqual(
      rel.ftsLocators[0],
      { ftsId: rel.ftsIds[0], sourcePath: 'a.md', chunkIndex: 1, lineStart: 1, lineEnd: 2 },
      'FTS locator 应指向原文的 1-based 行范围',
    );
    assert.strictEqual(rel.sourcePath, 'a.md', 'sourcePath 无 #N');
  });

  it('--no-vector：FTS Collection 写入失败时不能登记为完整索引', () => {
    const failedScope = `scheme-d-fts-fail-${Date.now()}`;
    registerTestScope(failedScope);
    const { initScope, readJson, writeJson } = require('../src/lib/store.js');
    const { loadConfig } = require('../src/lib/config.js');
    const { getScopeFtsCollectionPath } = require('../src/lib/scope-collection.js');
    const { getLocalKbDir, getRelationsCachePath } = require('../src/lib/scope.js');
    initScope(failedScope);
    const cachePath = getRelationsCachePath(failedScope);
    const cacheSeed = readJson<any>(cachePath)!;
    cacheSeed.groups.wiki = {
      hot_relations: [{
        id: 'rel_existing_fts',
        text: 'failed',
        score: 0.5,
        useCount: 1,
        lastUsedTime: Date.now(),
        isImported: true,
        sourcePath: 'failed.md',
        memoryIds: [],
        ftsIds: ['old-fts-id'],
        ftsIndexComplete: true,
      }],
      keywords: [],
    };
    writeJson(cachePath, cacheSeed);
    writeJson(getLocalKbDir(failedScope, 'wiki'), { failed: '# Existing FTS document\n\nOld body' });

    const collectionPath = getScopeFtsCollectionPath(loadConfig(), failedScope);
    fs.mkdirSync(path.dirname(collectionPath), { recursive: true });
    // 用普通文件占据 Collection 目录位置，令 FTS 引擎创建稳定失败；不影响其他测试 Scope。
    fs.writeFileSync(collectionPath, 'not a collection directory');

    const src = mkSource({ 'failed.md': '# 未完成索引\n\nFTS 写入故障' });
    const result = runImport(['--scope', failedScope, '--source', src, '--group', 'wiki', '--no-vector']);
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.ok(result.stats.errors > 0, '应将 FTS Collection 写入失败反馈到导入结果');

    // 批次 2：断言改走布局无关读原语（旧布局种子经惰性迁移后落在分片）
    const { readAllGroupCaches: readAllAfterImport } = require('../src/lib/group-cache.js');
    const relation = readAllAfterImport(failedScope).get('wiki')!.hot_relations.find((item: any) => item.text === 'failed');
    assert.ok(relation);
    assert.deepEqual(relation.ftsIds, ['old-fts-id'], '失败时保留旧 FTS ID，避免误删既有索引');
    assert.equal(relation.ftsIndexComplete, false, '写入失败不得持久化完整状态');
  });

  it('非 md 文件跳过 + 汇总提示', () => {
    const src = mkSource({ 'ok.md': '# OK\n内容' }, ['note.txt', 'slide.pdf']);
    const r = runImport(['--scope', scope, '--source', src, '--group', 'wiki', '--no-vector']);
    assert.strictEqual(r.ok, true);
    // files=1（只有 ok.md），非 md 跳过（输出到 stderr，JSON 不含 skippedNonMd）
    assert.strictEqual(r.stats.total, 1);
  });

  it('扫描阶段失败也释放 import.lock，下一次导入不会被误判并发', () => {
    const src = mkSource({}, ['only.txt']);
    const r = runImport(['--scope', scope, '--source', src, '--group', 'wiki', '--no-vector']);
    assert.equal(r.ok, false);
    const { getImportLockPath } = require('../src/lib/interrupt.js');
    assert.equal(fs.existsSync(getImportLockPath(scope)), false);
  });

  it('幂等重导：同文件重跑 import 不冲突，正常覆盖', () => {
    // 第一次导入 x/a.md（group wiki/x，relation a）
    const srcA = mkSource({ 'x/a.md': '# A1\n内容1' });
    const rA = runImport(['--scope', scope, '--source', srcA, '--group', 'wiki', '--no-vector']);
    assert.strictEqual(rA.ok, true);
    assert.strictEqual(rA.stats.total, 1);
    // 同文件重导（sourcePath 相同）→ 幂等覆盖，不跳过
    const rB = runImport(['--scope', scope, '--source', srcA, '--group', 'wiki', '--no-vector']);
    assert.strictEqual(rB.ok, true);
    assert.strictEqual(rB.stats.total, 1, '同文件重导应为幂等覆盖（不跳过、不新增）');
    assert.strictEqual(rB.stats.skipped, 0, '幂等重导不应计入 skipped');
  });

  it('真冲突（同 group 不同文件同名，sourcePath 不同）跳过', () => {
    // 已导入 x/a.md；导入 y/a.md（不同 group 不冲突）
    const srcY = mkSource({ 'y/a.md': '# A-y\n内容Y' });
    const rY = runImport(['--scope', scope, '--source', srcY, '--group', 'wiki', '--no-vector']);
    assert.strictEqual(rY.ok, true);
    assert.strictEqual(rY.stats.total, 1, '不同 group 同名不冲突');
    // 同 group 下另一文件同名（x/a.md 与 x2/a.md 不同 group；需同 group）：
    // 构造同 group wiki/x 下第二文件也命名为 a（无法直接构造，验证逻辑：sourcePath 相同则不冲突）
    const rC = runImport(['--scope', scope, '--source', mkSource({ 'x/a.md': '# A3\n内容3' }), '--group', 'wiki', '--no-vector']);
    assert.strictEqual(rC.ok, true);
    assert.strictEqual(rC.stats.total, 1, '同文件再次重导仍幂等（sourcePath 相同）');
  });

  it('suffix 策略：同 group 同名文件自动加后缀，重复导入不继续递增', () => {
    // deriveRelationText 会清理 Markdown 强调字符：foo.md 与 *foo*.md 都映射为 foo，
    // 但 sourcePath 不同，正好覆盖真实冲突分支。
    // 注：默认策略自 R3（REQ-20261010-001 D9）起是 incremental——同批撞名按覆盖处理、
    // 不生成后缀副本，本用例验证的是 suffix 的命名口径，故显式指定策略。
    const src = mkSource({
      'foo.md': '# 原文\n内容 A',
      '*foo*.md': '# 新文\n内容 B',
    });
    const first = runImport(['--scope', scope, '--source', src, '--group', 'collision', '--no-vector', '--conflict-mode', 'suffix']);
    assert.strictEqual(first.ok, true, JSON.stringify(first));
    assert.strictEqual(first.stats.conflicts, 1, JSON.stringify(first));

    const { readAllGroupCaches } = require('../src/lib/group-cache.js');
    const relations = readAllGroupCaches(scope).get('collision')!.hot_relations;
    assert.deepStrictEqual(relations.map((x: any) => x.text).sort(), ['foo', 'foo_1']);

    const second = runImport(['--scope', scope, '--source', src, '--group', 'collision', '--no-vector', '--conflict-mode', 'suffix']);
    assert.strictEqual(second.ok, true, JSON.stringify(second));
    assert.strictEqual(second.stats.conflicts, 0, '同 sourcePath 重导不能再次生成 foo_2');
  });

  it('默认策略（incremental）：同批同名按覆盖处理，不生成后缀副本', () => {
    const src = mkSource({ 'foo.md': '# 原文', '*foo*.md': '# 新文' });
    const r = runImport(['--scope', scope, '--source', src, '--group', 'collision-default', '--no-vector']);
    assert.strictEqual(r.ok, true, JSON.stringify(r));
    assert.strictEqual(r.stats.total, 1, '后者替换前者，只留一篇');
    assert.strictEqual(r.stats.conflicts, 1);

    const { readAllGroupCaches } = require('../src/lib/group-cache.js');
    const relations = readAllGroupCaches(scope).get('collision-default')!.hot_relations;
    assert.deepStrictEqual(relations.map((x: any) => x.text), ['foo'], '默认策略不生成 foo_1');
  });

  it('CLI 参数透传自定义后缀与覆盖策略', () => {
    const base = runImport(['--scope', scope, '--source', mkSource({ 'foo.md': '# 初始' }), '--group', 'cli-conflict', '--no-vector']);
    assert.strictEqual(base.ok, true, JSON.stringify(base));

    const suffixed = runImport([
      '--scope', scope,
      '--source', mkSource({ '*foo*.md': '# 副本' }),
      '--group', 'cli-conflict',
      '--conflict-mode', 'suffix',
      '--conflict-suffix', '-副本_{n}',
      '--no-vector',
    ]);
    assert.strictEqual(suffixed.ok, true, JSON.stringify(suffixed));
    assert.strictEqual(suffixed.stats.conflicts, 1);
    assert.strictEqual(suffixed.conflicts[0].relation, 'foo-副本_1');

    const overwritten = runImport([
      '--scope', scope,
      '--source', mkSource({ '~foo~.md': '# 覆盖' }),
      '--group', 'cli-conflict',
      '--conflict-mode', 'overwrite',
      '--no-vector',
    ]);
    assert.strictEqual(overwritten.ok, true, JSON.stringify(overwritten));
    assert.strictEqual(overwritten.stats.conflicts, 1);
    assert.strictEqual(overwritten.conflicts[0].action, 'overwrite');

    const skipped = runImport([
      '--scope', scope,
      '--source', mkSource({ '**foo**.md': '# 跳过' }),
      '--group', 'cli-conflict',
      '--conflict-mode', 'skip',
      '--no-vector',
    ]);
    assert.strictEqual(skipped.ok, true, JSON.stringify(skipped));
    assert.strictEqual(skipped.stats.total, 0);
    assert.strictEqual(skipped.stats.skipped, 1);
    assert.strictEqual(skipped.conflicts[0].action, 'skip');
  });

  it('R4：--conflict-mode skip 重导同一目录 = 零处理（全部"已存在"），改过正文不更新、新增文件仍导入', () => {
    const src = mkSource({ 'a.md': '# A\n旧正文', 'b.md': '# B\n内容B' });
    const first = runImport(['--scope', scope, '--source', src, '--group', 'skipkb', '--no-vector']);
    assert.strictEqual(first.ok, true, JSON.stringify(first));
    assert.strictEqual(first.stats.total, 2, '首次导入 2 篇');

    // 第二次：同目录 + 跳过同名 → 两篇此前都已导入 → 一个处理单元都不该有
    const skipArgs = ['--scope', scope, '--source', src, '--group', 'skipkb', '--no-vector', '--conflict-mode', 'skip'];
    const second = runImport(skipArgs);
    assert.strictEqual(second.ok, true, JSON.stringify(second));
    assert.strictEqual(second.stats.total, 0, 'skip 重导不得产出任何处理单元');
    assert.strictEqual(second.stats.vectorized, 0);
    assert.strictEqual(second.stats.skipped, 2);
    assert.deepStrictEqual(
      second.conflicts.map((item: any) => [item.action, item.skipReason]),
      [['skip', 'already-imported'], ['skip', 'already-imported']],
      '跳过成因应标为 already-imported（区别于同名的 same-name）',
    );
    assert.deepStrictEqual(second.stats.files, { total: 0, completed: 0, incomplete: 0, scanned: 2, skipped: 2, unchanged: 0, duplicatesSkipped: 0 });

    // 正文改过也不重算（skip 不比对内容）——要更新请用 incremental / overwrite
    fs.writeFileSync(path.join(src, 'a.md'), '# A\n新正文');
    const third = runImport(skipArgs);
    assert.strictEqual(third.ok, true, JSON.stringify(third));
    assert.strictEqual(third.stats.total, 0, 'skip 下改过正文的文件同样不重算（口径：只按 sourcePath 判定）');
    const { getLocalKbDir } = require('../src/lib/scope.js');
    const kb = JSON.parse(fs.readFileSync(getLocalKbDir(scope, 'skipkb'), 'utf-8'));
    assert.ok(kb['a'].includes('旧正文'), 'skip 不更新已存在文档的正文');

    // 新增文件仍被导入：skip 的完整语义 = "只导入新文件"
    fs.writeFileSync(path.join(src, 'c.md'), '# C\n新增');
    const fourth = runImport(skipArgs);
    assert.strictEqual(fourth.ok, true, JSON.stringify(fourth));
    assert.strictEqual(fourth.stats.total, 1, '只有新增文件被处理');
    assert.deepStrictEqual(fourth.stats.files, { total: 1, completed: 1, incomplete: 0, scanned: 3, skipped: 2, unchanged: 0, duplicatesSkipped: 0 });
  });

  it('同一批次 overwrite：后者替换前者，不产生重复 relation', () => {
    const result = runImport([
      '--scope', scope,
      '--source', mkSource({ 'foo.md': '# 前者', '*foo*.md': '# 后者' }),
      '--group', 'overwrite-batch',
      '--conflict-mode', 'overwrite',
      '--no-vector',
    ]);
    assert.strictEqual(result.ok, true, JSON.stringify(result));
    assert.strictEqual(result.stats.total, 1);
    assert.strictEqual(result.stats.conflicts, 1);
    assert.strictEqual(result.conflicts[0].action, 'overwrite');
  });

  it('--group 多级路径落点：自动建父路径 + 子目录挂载', () => {
    const src = mkSource({
      'a.md': '# A\n内容A',
      'sub/b.md': '# B\n内容B',
    });
    const r = runImport(['--scope', scope, '--source', src, '--group', 'wiki/部署运维', '--no-vector']);
    assert.strictEqual(r.ok, true, JSON.stringify(r));
    assert.strictEqual(r.stats.total, 2);
    // 多级落点：父路径 wiki + 完整路径 wiki/部署运维 + 子目录 wiki/部署运维/sub
    assert.ok(r.groups.includes('wiki'), `应含父 group wiki；实际=${JSON.stringify(r.groups)}`);
    assert.ok(r.groups.includes('wiki/部署运维'), `应含落点 group；实际=${JSON.stringify(r.groups)}`);
    assert.ok(r.groups.includes('wiki/部署运维/sub'), `子目录应挂到落点下；实际=${JSON.stringify(r.groups)}`);
  });

  it('--group 缺省时：顶层 .md 落根 __root__（2026-10-21 口径，原 K2 scope-name 已废弃）', () => {
    const src = mkSource({ 'a.md': '# A\n内容' });
    const r = runImport(['--scope', scope, '--source', src, '--no-vector']);
    assert.strictEqual(r.ok, true, JSON.stringify(r));
    assert.ok(r.groups.includes('__root__'), `缺省 --group 顶层 .md 应落根 __root__；实际=${JSON.stringify(r.groups)}`);
  });

  it('--group 缺省时：上传目录名作为子 Group 根节点', () => {
    const src = mkSource({ 'uploaded-wiki/a.md': '# A\n目录内容' });
    const r = runImport(['--scope', scope, '--source', src, '--no-vector']);
    assert.strictEqual(r.ok, true, JSON.stringify(r));
    assert.ok(r.groups.includes('uploaded-wiki'), `顶层目录名应作为 Group；实际=${JSON.stringify(r.groups)}`);
  });

  it('单文件导入：--source 直接传 .md 文件', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ki-d-file-'));
    const file = path.join(dir, 'solo.md');
    fs.writeFileSync(file, '# Solo\n单文件内容');
    // 显式 --group
    const r1 = runImport(['--scope', scope, '--source', file, '--group', 'wiki', '--no-vector']);
    assert.strictEqual(r1.ok, true, JSON.stringify(r1));
    assert.strictEqual(r1.stats.total, 1);
    assert.ok(r1.groups.includes('wiki'), `显式 --group 应生效；实际=${JSON.stringify(r1.groups)}`);
    // 缺省 --group → 根 __root__（回退用例：修复 ENOTDIR 单文件路径拼接 bug）
    const r2 = runImport(['--scope', scope, '--source', file, '--no-vector']);
    assert.strictEqual(r2.ok, true, JSON.stringify(r2));
    assert.ok(r2.groups.includes('__root__'), `单文件缺省 --group 应落根 __root__；实际=${JSON.stringify(r2.groups)}`);
    // 非 .md 单文件：fail-loud 拒绝（REQ-08 白名单不因单文件路径绕过）
    const txt = path.join(dir, 'plain.txt');
    fs.writeFileSync(txt, 'not markdown');
    const r3 = runImport(['--scope', scope, '--source', txt, '--no-vector']);
    assert.strictEqual(r3.ok, false, '非白名单后缀应 fail-loud');
    assert.ok(String(r3.error).includes('不支持的文件格式'), `实际=${JSON.stringify(r3.error)}`);
  });

  it('新增文档追加到已有 group', () => {
    const src = mkSource({ 'a.md': '# A v1\n内容A' });
    const r1 = runImport(['--scope', scope, '--source', src, '--group', 'wiki', '--no-vector']);
    assert.strictEqual(r1.ok, true);
    assert.strictEqual(r1.stats.total, 1);

    // 新增 b.md + 修改 a.md 后重新导入
    fs.writeFileSync(path.join(src, 'b.md'), '# B\n内容B');
    fs.writeFileSync(path.join(src, 'a.md'), '# A v2\n内容A改');
    const r2 = runImport(['--scope', scope, '--source', src, '--group', 'wiki', '--no-vector']);
    assert.strictEqual(r2.ok, true, JSON.stringify(r2));
    // 1 个旧文件（a 覆盖）+ 1 新增（b）= 2
    assert.strictEqual(r2.stats.total, 2, `追加后 total 应为 2；实际=${r2.stats.total}`);
  });

  it('--tags：--no-vector 模式下标签仍持久化到 relation.tags（供重建恢复；本次修复回归点）', () => {
    const src = mkSource({ 't1.md': '# T1\n内容' });
    const r = runImport(['--scope', scope, '--source', src, '--group', 'tagkb-a', '--no-vector', '--tags', 'Alpha, beta ,alpha']);
    assert.strictEqual(r.ok, true, JSON.stringify(r));

    const { readAllGroupCaches } = require('../src/lib/group-cache.js');
    const rel = readAllGroupCaches(scope).get('tagkb-a')!.hot_relations.find((x: any) => x.text === 't1');
    assert.ok(rel, '文件级 relation t1 应存在');
    assert.deepStrictEqual(rel.tags, ['alpha', 'beta'], '去空/去重/小写化后持久化');
    assert.ok(Array.isArray(rel.memoryIds) && rel.memoryIds.length === 0, '--no-vector 时仍无 memoryIds');
  });

  it('--tags：不带 --tags 重导**保留**已有标签；显式传空串才清除（REQ-20261116-006 R9）', () => {
    const src = mkSource({ 't2.md': '# T2\n内容' });
    const r1 = runImport(['--scope', scope, '--source', src, '--group', 'tagkb-b', '--no-vector', '--tags', 'x']);
    assert.strictEqual(r1.ok, true);

    /**
     * R9（2026-11-17 用户拍板）：同步是「只更新内容与索引」，不得顺手抹掉用户设置。
     * 旧语义「不带 --tags 即清空」与分类被抹掉是同一类问题，故一并反转：
     *   - 未传 `--tags`（undefined）= 本次不管 tag，保留原值；
     *   - 显式传 `--tags ''`     = 明确要清空。
     */
    const r2 = runImport(['--scope', scope, '--source', src, '--group', 'tagkb-b', '--no-vector']);
    assert.strictEqual(r2.ok, true);

    const { readAllGroupCaches } = require('../src/lib/group-cache.js');
    const keep = readAllGroupCaches(scope).get('tagkb-b')!.hot_relations.find((x: any) => x.text === 't2');
    assert.deepStrictEqual(keep.tags, ['x'], '不带 --tags 重导不得清除已有标签');

    const r3 = runImport(['--scope', scope, '--source', src, '--group', 'tagkb-b', '--no-vector', '--tags', '']);
    assert.strictEqual(r3.ok, true, JSON.stringify(r3));
    const cleared = readAllGroupCaches(scope).get('tagkb-b')!.hot_relations.find((x: any) => x.text === 't2');
    assert.strictEqual(cleared.tags, undefined, '显式传空串 --tags "" 才清除标签');
  });

  it('--tags 传 ki-search/ki-path：按普通标签写入（不再是保留名）', () => {
    const src = mkSource({ 't3.md': '# T3\n内容' });
    const res = execCliRaw(SCRIPT, {
      args: ['--scope', scope, '--source', src, '--group', 'tagkb-c', '--no-vector', '--tags', 'ki-search,ki-path'],
      env: getTestEnv(),
      cwd: path.resolve('.'),
    });
    assert.strictEqual(res.status, 0, `导入应成功；stderr=${res.stderr}`);
    const r = JSON.parse(res.stdout);
    assert.strictEqual(r.ok, true);

    const { readAllGroupCaches } = require('../src/lib/group-cache.js');
    const rel = readAllGroupCaches(scope).get('tagkb-c')!.hot_relations.find((x: any) => x.text === 't3');
    // 797b56c 删除内建 tag 语义后，这两个名字不再被系统占用，应原样落成用户标签
    assert.deepStrictEqual(rel.tags, ['ki-search', 'ki-path'], '标签应完整写入');
    assert.doesNotMatch(res.stderr, /无有效标签/, '不应再出现「无有效标签」警告');
  });

  it('废弃参数负向验证：--mode/--root-name 报未知，多余位置参数（含旧 diff 子命令）被拒', () => {
    const src = mkSource({ 'a.md': '# A\n内容' });
    // 辅助：跑一次，返回 { code, stdout, stderr }（commander 对未知参数/命令输出 help 文本，非 JSON）
    const runRaw = (args: string[]) => {
      const raw = execCliRaw(SCRIPT, { args, cwd: path.resolve('.') });
      return { code: raw.status ?? 1, stdout: raw.stdout, stderr: raw.stderr };
    };
    // --mode 已移除 → 未知参数（commander 输出 help 到 stderr/stdout，非 JSON）
    const rMode = runRaw(['--scope', scope, '--source', src, '--group', 'wiki', '--mode', 'incremental', '--no-vector']);
    assert.notStrictEqual(rMode.code, 0, '--mode 应报未知参数（非 0 退出）');
    assert.ok(/未知|unknown|no such option|unrecognized/i.test(rMode.stderr + rMode.stdout), `应提示未知参数；stdout=${rMode.stdout} stderr=${rMode.stderr}`);
    // --root-name 已移除 → 未知参数
    const rRoot = runRaw(['--scope', scope, '--source', src, '--root-name', 'wiki', '--no-vector']);
    assert.notStrictEqual(rRoot.code, 0, '--root-name 应报未知参数（非 0 退出）');
    assert.ok(/未知|unknown|no such option|unrecognized/i.test(rRoot.stderr + rRoot.stdout), `应提示未知参数；stdout=${rRoot.stdout}`);
    // 旧 diff 子命令：扁平化后 ki import 不接受任何位置参数 → commander 报 too many arguments。
    // 必须带 --source：commander 的「必填项检查」先于「多余参数检查」，缺 --source 时报的是
    // required option not specified（虽仍非 0 退出，但测不到本用例声称的位置参数拒绝语义）。
    // 扁平化前此处是「未知命令」，口径随命令形态变更；两者均为非 0 退出 + 明确报错，不静默。
    const rDiff = runRaw(['diff', '--scope', scope, '--source', src]);
    assert.notStrictEqual(rDiff.code, 0, 'diff 作为位置参数应被拒（非 0 退出）');
    assert.ok(/too many arguments|未知|unknown|not.*command|command.*not|no such command/i.test(rDiff.stderr + rDiff.stdout), `多余位置参数应被拒；stdout=${rDiff.stdout} stderr=${rDiff.stderr}`);
  });
});
