/**
 * sync-relation.ts 测试
 *
 * 覆盖：Relation 写入、本地 KB 写入、存储不设上限（maxHotCount 仅展示分区口径）、批量模式、单条失败不中断
 *
 * 批次 3（REQ-05）：keywords 校验机制已删除，相关测试移除。
 */

import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import path from 'path';
import { registerTestScope, getTestEnv, cleanupTestConfig, execCli } from './test-config.js';

// ─── 辅助 ───

const SCRIPT_PATH = path.resolve(
  import.meta.dirname,
  '..',
  'src',
  'sync-relation.ts'
);

function runSync(args: string[]): any {
  try {
    // 统一走 execCli：默认 120s 超时 + SIGKILL（REQ-20261115-002），不再各自拼 execFileSync
    const output = execCli(SCRIPT_PATH, { args });
    return JSON.parse(output);
  } catch (err: any) {
    if (err.stdout) {
      try { return JSON.parse(err.stdout); } catch { /* ignore */ }
    }
    return { ok: false, error: err.message };
  }
}

// ─── 测试 ───

const scope = `sync-test-${Date.now()}`;

before(async () => {
  // 注册 scope 到测试配置，然后初始化 scope 目录
  registerTestScope(scope);
  const { initScope } = await import('../src/lib/store.js');
  initScope(scope);
});

after(async () => {
  // 先释放引擎句柄再删目录：before 里 import 了 store.js，其依赖链会拉起 zvec/FTS 引擎，
  // 不显式关闭时 node:test 在用例全部通过后仍不退出（测试跑完却看不到汇总）。
  try {
    const { closeEngine } = await import('../src/lib/vector-client.js');
    await closeEngine();
  } catch { /* 未打开引擎时忽略 */ }
  try {
    const { closeFtsEngine } = await import('../src/lib/fts-client.js');
    await closeFtsEngine();
  } catch { /* 同上 */ }

  const { getKbDir } = await import('../src/lib/scope.js');
  const kbDir = getKbDir(scope);
  if (fs.existsSync(kbDir)) {
    fs.rmSync(kbDir, { recursive: true, force: true });
  }
  cleanupTestConfig();
});

describe('sync-relation 单条模式', () => {
  it('成功写入 Relation 到缓存和本地 KB', () => {
    const result = runSync([
      '--scope', scope,
      '--group', '项目根/监控/告警中心',
      '--relation', '告警规则CRUD流程',
      '--module-info', '# 告警规则CRUD\n\n## 概述\n告警规则的创建、查询、更新、删除流程。\n## 关键模块\n- 规则引擎\n- 阈值校验',
    ]);

    assert.strictEqual(result.ok, true);
    assert.strictEqual(result.relation, '告警规则CRUD流程');
    assert.strictEqual(result.evicted, null);
  });

  it('单条 --no-vector 写入后标记完整 FTS-only 状态', async () => {
    const result = runSync([
      '--scope', scope,
      '--group', '项目根/FTS状态',
      '--relation', '单条全文文档',
      '--module-info', '# 单条全文文档\n\n正文内容',
      '--no-vector',
    ]);
    assert.equal(result.ok, true, JSON.stringify(result));

    const { readJson } = await import('../src/lib/store.js');
    const { getRelationsCachePath } = await import('../src/lib/scope.js');
    const { loadCacheShape } = await import('../src/lib/group-cache.js');
    const cache = loadCacheShape(scope) as any;
    const relation = cache.groups['项目根/FTS状态'].hot_relations.find((item: any) => item.text === '单条全文文档');
    assert.ok(relation?.ftsIds?.length > 0);
    assert.equal(relation.ftsIndexComplete, true);
    assert.equal(relation.memoryId, undefined);
  });

  it('Relation 已写入 relations-cache.json', async () => {
    const { readJson } = await import('../src/lib/store.js');
    const { getRelationsCachePath } = await import('../src/lib/scope.js');

    const { loadCacheShape } = await import('../src/lib/group-cache.js');
    const cache = loadCacheShape(scope) as any;
    const groupData = cache.groups['项目根/监控/告警中心'];
    assert.ok(groupData);
    assert.ok(groupData.hot_relations.length >= 1);

    const rel = groupData.hot_relations.find((r: any) => r.text === '告警规则CRUD流程');
    assert.ok(rel);
    assert.ok(rel.id.startsWith('rel_'));
    assert.strictEqual(rel.isImported, false);
  });

  it('本地 KB index.json 已写入 Markdown', async () => {
    const { readJson } = await import('../src/lib/store.js');
    const { getLocalKbDir } = await import('../src/lib/scope.js');

    // 批次 2 审查修复：旧布局 scope 的组键**保持原样**（不剥 项目根/ 前缀，见 normalizeGroupKeyForWrite）——
    // 本地 KB 与元数据条目同键，故 KB 断言必须用传入的组名（与 HEAD 行为一致）
    const localKb = readJson<any>(getLocalKbDir(scope, '项目根/监控/告警中心'))!;
    assert.ok(localKb['告警规则CRUD流程']);
    assert.ok(localKb['告警规则CRUD流程'].includes('告警规则CRUD'));
  });

  it('重复写入同一 Relation 不创建新条目', async () => {
    const { readJson } = await import('../src/lib/store.js');
    const { getRelationsCachePath } = await import('../src/lib/scope.js');

    // 先写入
    runSync([
      '--scope', scope,
      '--group', '项目根/监控/告警中心',
      '--relation', '聚合策略配置',
      '--module-info', '# 聚合策略配置\n\n## 概述\n配置告警聚合策略，包括时间窗口和分组规则。',
    ]);

    const { loadCacheShape } = await import('../src/lib/group-cache.js');
    const cache1 = loadCacheShape(scope) as any;
    const count1 = cache1.groups['项目根/监控/告警中心'].hot_relations.length;

    // 再次写入同一 Relation（内容更新）
    runSync([
      '--scope', scope,
      '--group', '项目根/监控/告警中心',
      '--relation', '聚合策略配置',
      '--module-info', '# 聚合策略配置\n\n## 概述\n配置告警聚合策略，包括时间窗口和分组规则。支持去重。',
    ]);

    const cache2 = loadCacheShape(scope) as any;
    const count2 = cache2.groups['项目根/监控/告警中心'].hot_relations.length;

    // 数量不应增加
    assert.strictEqual(count2, count1);

    // Relation 不应含 keywords 字段（REQ-05 已删除）
    const rel = cache2.groups['项目根/监控/告警中心'].hot_relations.find(
      (r: any) => r.text === '聚合策略配置'
    );
    assert.ok(rel);
    assert.strictEqual(rel.keywords, undefined);
  });
});

describe('sync-relation 存储不设上限', () => {
  it('超过 maxHotCount 后新 Relation 全部保留，不再逐出', async () => {
    // 创建一个新 scope 以控制 maxHotCount（展示侧分区口径，非存储上限）
    const evictionScope = `evict-test-${Date.now()}`;
    const { initScope, readJson, writeJson } = await import('../src/lib/store.js');
    const { getRelationsCachePath, getKbDir } = await import('../src/lib/scope.js');

    try {
      registerTestScope(evictionScope);
      initScope(evictionScope);

      // 设置 maxHotCount = 2（仅影响展示分区，不应影响存储）
      const cachePath = getRelationsCachePath(evictionScope);
      const cache = readJson<any>(cachePath)!;
      cache.partition_config.maxHotCount = 2;
      writeJson(cachePath, cache);

      // 连续写入 3 个 Relation（超过 maxHotCount）
      for (const name of ['功能A描述', '功能B描述', '功能C描述']) {
        runSync([
          '--scope', evictionScope,
          '--group', '项目根/测试',
          '--relation', name,
          '--module-info', `# ${name}\n\n这是${name}的说明文档。`,
        ]);
      }

      // 验证：3 条全部保留，evicted 恒为 null（批次 2：断言改布局无关读，键经清洗归一）
      const { loadCacheShape } = await import('../src/lib/group-cache.js');
      const updatedCache = loadCacheShape(evictionScope) as any;
      const groupData = updatedCache.groups['项目根/测试'];
      assert.strictEqual(groupData.hot_relations.length, 3, '存储层不应有上限，3 条应全部保留');
      for (const name of ['功能A描述', '功能B描述', '功能C描述']) {
        assert.ok(groupData.hot_relations.some((r: any) => r.text === name), `${name} 应保留`);
      }
    } finally {
      const kbDir = getKbDir(evictionScope);
      if (fs.existsSync(kbDir)) {
        fs.rmSync(kbDir, { recursive: true, force: true });
      }
    }
  });
});

describe('sync-relation 批量模式', () => {
  it('批量写入多条 Relation', async () => {
    const batchScope = `batch-test-${Date.now()}`;
    const { initScope, readJson } = await import('../src/lib/store.js');
    const { getRelationsCachePath, getKbDir } = await import('../src/lib/scope.js');

    try {
      registerTestScope(batchScope);
      initScope(batchScope);

      // 创建批量输入文件
      const inputFile = path.join(
        path.dirname(getKbDir(batchScope)),
        `batch-input-${Date.now()}.json`
      );
      fs.writeFileSync(inputFile, JSON.stringify({
        items: [
          {
            group: '项目根/部署/前端',
            relation: '前端构建流程',
            module_info: '# 前端构建流程\n\n## 概述\n使用 npm 构建前端项目，输出到 dist 目录。',
          },
          {
            group: '项目根/部署/后端',
            relation: '后端部署脚本',
            module_info: '# 后端部署脚本\n\n## 概述\n使用 Docker 部署后端服务。',
          },
        ],
      }));

      const result = runSync([
        '--scope', batchScope,
        '--input', inputFile,
      ]);

      assert.strictEqual(result.ok, true);
      assert.strictEqual(result.total, 2);
      assert.strictEqual(result.failed, 0);
      assert.strictEqual(result.results.length, 2);

      // 验证写入
      const { loadCacheShape } = await import('../src/lib/group-cache.js');
      const cache = loadCacheShape(batchScope) as any;
      assert.ok(cache.groups['项目根/部署/前端']);
      assert.ok(cache.groups['项目根/部署/后端']);

      // 清理输入文件
      fs.unlinkSync(inputFile);
    } finally {
      const kbDir = getKbDir(batchScope);
      if (fs.existsSync(kbDir)) {
        fs.rmSync(kbDir, { recursive: true, force: true });
      }
    }
  });

  it('批量模式中空 module-info 被跳过并计入 failed', async () => {
    const batchScope = `batch-fail-test-${Date.now()}`;
    const { initScope, readJson } = await import('../src/lib/store.js');
    const { getRelationsCachePath, getKbDir } = await import('../src/lib/scope.js');

    try {
      registerTestScope(batchScope);
      initScope(batchScope);

      const inputFile = path.join(
        path.dirname(getKbDir(batchScope)),
        `batch-fail-${Date.now()}.json`
      );
      // 第二条 module_info 为空 → 跳过并计入 failed
      fs.writeFileSync(inputFile, JSON.stringify({
        items: [
          {
            group: '项目根/测试A',
            relation: '正常功能',
            module_info: '# 正常功能\n\n这是一个正常的功能说明。',
          },
          {
            group: '项目根/测试B',
            relation: '异常功能',
            module_info: '',
          },
        ],
      }));

      const result = runSync([
        '--scope', batchScope,
        '--input', inputFile,
      ]);

      assert.strictEqual(result.ok, true);
      assert.strictEqual(result.total, 2);
      assert.strictEqual(result.results.length, 2);
      assert.strictEqual(result.failed, 1, '空 module-info 应计入 failed');

      fs.unlinkSync(inputFile);
    } finally {
      const kbDir = getKbDir(batchScope);
      if (fs.existsSync(kbDir)) {
        fs.rmSync(kbDir, { recursive: true, force: true });
      }
    }
  });
});

describe('sync-relation 自定义 tags 解析', () => {
  it('parseContentTags：逗号分隔 + 去空格 + 去重', async () => {
    const { parseContentTags } = await import('../src/sync-relation.js');
    assert.deepStrictEqual(parseContentTags('api, auth ,api, bugfix'), ['api', 'auth', 'bugfix']);
  });

  it('parseContentTags：不再过滤 ki-search/ki-relation/ki-path（REQ-20261130-001 FIX-4）', async () => {
    const { parseContentTags } = await import('../src/sync-relation.js');
    // 内建 tag 语义已删除（797b56c），这三个名字不再被系统占用，
    // 因此也不再凭空禁止用户使用（旧实现会静默丢弃，见 constants.ts 注释）。
    assert.deepStrictEqual(
      parseContentTags('ki-search,api,ki-relation,ki-path'),
      ['ki-search', 'api', 'ki-relation', 'ki-path'],
    );
  });

  it('parseContentTags：空/未传返回空数组', async () => {
    const { parseContentTags } = await import('../src/sync-relation.js');
    assert.deepStrictEqual(parseContentTags(undefined), []);
    assert.deepStrictEqual(parseContentTags(''), []);
    assert.deepStrictEqual(parseContentTags('   '), []);
  });

  it('parseContentTags：统一转小写', async () => {
    const { parseContentTags } = await import('../src/sync-relation.js');
    assert.deepStrictEqual(parseContentTags('API,Auth'), ['api', 'auth']);
  });
});

describe('docId 只由内容与 scope 决定（797b56c 一份内容一条向量）', () => {
  it('generateDocId：同内容不同 tag → 同一个 docId（tag 不再参与）', async () => {
    const { generateDocId } = await import('../src/lib/vector-client.js');
    const idKi = generateDocId('内容', 'scope1', 'ki-search');
    const idApi = generateDocId('内容', 'scope1', 'api');
    const idAuth = generateDocId('内容', 'scope1', 'auth');
    // 同一份内容只应有一条向量，多 tag 是这条向量的 tags 数组，而不是多条向量
    assert.strictEqual(idKi, idApi, 'ki-search 与 api 应指向同一条向量');
    assert.strictEqual(idApi, idAuth, 'api 与 auth 应指向同一条向量');
  });

  it('generateDocId：同内容同 tag 同 scope → 同 docId（幂等 upsert）', async () => {
    const { generateDocId } = await import('../src/lib/vector-client.js');
    assert.strictEqual(generateDocId('内容', 'scope1', 'api'), generateDocId('内容', 'scope1', 'api'));
  });

  it('generateDocId：传不传 tag 结果相同（tag 参数已废弃）', async () => {
    const { generateDocId } = await import('../src/lib/vector-client.js');
    assert.strictEqual(generateDocId('内容', 'scope1', 'ki-search'), generateDocId('内容', 'scope1'));
  });

  it('generateDocId：不同 scope 的相同内容 → 不同 docId（隔离）', async () => {
    const { generateDocId } = await import('../src/lib/vector-client.js');
    assert.notStrictEqual(generateDocId('内容', 'scope1'), generateDocId('内容', 'scope2'));
  });
});

describe('sync-relation relation 名安全校验', () => {
  it('单条模式：含 "/" 的 relation 直接失败（ok:false）', () => {
    const result = runSync([
      '--scope', scope,
      '--group', '项目根/监控/告警中心',
      '--relation', '配置/加载流程',
      '--module-info', '# 配置加载流程\n\n## 概述\n配置加载相关流程。',
    ]);
    assert.strictEqual(result.ok, false);
    assert.match(result.error, /非法路径字符/);
    assert.match(result.error, /配置\/加载流程/);
  });

  it('单条模式：含 ".." 的 relation 直接失败', () => {
    const result = runSync([
      '--scope', scope,
      '--group', '项目根/监控/告警中心',
      '--relation', '..evil',
      '--module-info', '# evil\n\n## 概述\n路径穿越测试。',
    ]);
    assert.strictEqual(result.ok, false);
    assert.match(result.error, /非法路径字符/);
  });

  it('单条模式：非法 relation 未写入 cache（无半成品状态）', async () => {
    const { readJson } = await import('../src/lib/store.js');
    const { getRelationsCachePath } = await import('../src/lib/scope.js');
    runSync([
      '--scope', scope,
      '--group', '项目根/监控/告警中心',
      '--relation', '写不进去/的关系',
      '--module-info', '# x\n\n## 概述\n不应写入。',
    ]);
    const { loadCacheShape } = await import('../src/lib/group-cache.js');
    const cache = loadCacheShape(scope) as any;
    const groupData = cache.groups['项目根/监控/告警中心'];
    const found = (groupData?.hot_relations || []).find(
      (r: any) => r.text === '写不进去/的关系'
    );
    assert.strictEqual(found, undefined, '非法 relation 不应写入 cache');
  });

  it('批量模式：非法 relation 被跳过并计入 failed，合法条目正常写入', async () => {
    const guardScope = `guard-batch-${Date.now()}`;
    const { initScope, readJson } = await import('../src/lib/store.js');
    const { getRelationsCachePath, getKbDir } = await import('../src/lib/scope.js');
    try {
      registerTestScope(guardScope);
      initScope(guardScope);
      const inputFile = path.join(
        path.dirname(getKbDir(guardScope)),
        `guard-batch-${Date.now()}.json`
      );
      fs.writeFileSync(inputFile, JSON.stringify({
        items: [
          {
            group: '项目根/正常',
            relation: '合法关系',
            module_info: '# 合法关系\n\n## 概述\n正常写入。',
          },
          {
            group: '项目根/非法',
            relation: '非法/关系',
            module_info: '# 非法关系\n\n## 概述\n应被跳过。',
          },
        ],
      }));
      const result = runSync(['--scope', guardScope, '--input', inputFile]);
      assert.strictEqual(result.ok, true);
      assert.strictEqual(result.total, 2);
      assert.strictEqual(result.failed, 1, '非法 relation 应计入 failed');

      const { loadCacheShape } = await import('../src/lib/group-cache.js');
      const cache = loadCacheShape(guardScope) as any;
      assert.ok(cache.groups['项目根/正常'], '合法条目应写入');
      assert.strictEqual(cache.groups['项目根/非法'], undefined, '非法条目不应写入');

      fs.unlinkSync(inputFile);
    } finally {
      const kbDir = getKbDir(guardScope);
      if (fs.existsSync(kbDir)) {
        fs.rmSync(kbDir, { recursive: true, force: true });
      }
    }
  });
});

// ─── executeBulkSyncRelation 纯函数测试（非向量化模式，离线可测） ───

describe('executeBulkSyncRelation 批量同步（非向量化）', () => {
  it('从已有 dense relation 切换到 FTS-only 时清理旧 dense ID', async () => {
    const switchScope = `switch-novec-${Date.now()}`;
    const { initScope, readJson, writeJson } = await import('../src/lib/store.js');
    const { getRelationsCachePath, getKbDir } = await import('../src/lib/scope.js');

    try {
      registerTestScope(switchScope);
      initScope(switchScope);
      const cachePath = getRelationsCachePath(switchScope);
      const cache = readJson<any>(cachePath)!;
      cache.groups['项目根/切换'] = {
        hot_relations: [{
          id: 'rel_dense',
          text: '切换文档',
          score: 0,
          useCount: 0,
          lastUsedTime: null,
          isImported: true,
          memoryId: 'stale-dense-id',
          memoryIds: ['stale-dense-id'],
        }],
      };
      writeJson(cachePath, cache);

      const { executeBulkSyncRelation } = await import('../src/sync-relation.js');
      const result = await executeBulkSyncRelation({
        scope: switchScope,
        vector: false,
        items: [{ group: '项目根/切换', relation: '切换文档', module_info: '# FTS-only 文档\n\n正文' }],
      });
      assert.equal(result.ok, true);

      // 批次 2 第二轮审查 P0 后：键原样（不剥 `项目根/`），断言用传入的组键
      const { loadCacheShape } = await import('../src/lib/group-cache.js');
      const updated = loadCacheShape(switchScope) as any;
      const rel = updated.groups['项目根/切换'].hot_relations.find((item: any) => item.text === '切换文档');
      assert.ok(rel?.ftsIds?.length > 0);
      // 「无 dense」的规范表示是 memoryIds: []（import 同口径），消费侧一律按长度判定
      // （relation-edit-live.relationIndexMode / scoring.isFtsOnlyIndexedRelation）。
      // 这里断言的是不变量：不再被标记为已向量化，而不是某个字段是否缺席。
      assert.equal(rel.memoryId, undefined, '切到 FTS-only 后单值 memoryId 必须清除');
      assert.equal((rel.memoryIds ?? []).length, 0, '切到 FTS-only 后不得残留 dense docId 引用');
    } finally {
      const kbDir = getKbDir(switchScope);
      if (fs.existsSync(kbDir)) fs.rmSync(kbDir, { recursive: true, force: true });
    }
  });

  it('批量写入多条 Relation 到 cache + 本地 KB（一次落盘）', async () => {
    const bulkScope = `bulk-novec-${Date.now()}`;
    const { initScope, readJson } = await import('../src/lib/store.js');
    const { getRelationsCachePath, getLocalKbDir, getKbDir } = await import('../src/lib/scope.js');

    try {
      registerTestScope(bulkScope);
      initScope(bulkScope);

      const { executeBulkSyncRelation } = await import('../src/sync-relation.js');
      const result = await executeBulkSyncRelation({
        scope: bulkScope,
        vector: false,
        items: [
          {
            group: '项目根/模块A',
            relation: '功能A流程',
            module_info: '# 功能A\n\n## 概述\n功能A的说明。',
          },
          {
            group: '项目根/模块B',
            relation: '功能B流程',
            module_info: '# 功能B\n\n## 概述\n功能B的说明。',
          },
        ],
      });

      assert.strictEqual(result.ok, true);
      if (result.ok) {
        assert.strictEqual(result.total, 2);
        assert.strictEqual(result.succeeded, 2);
        assert.strictEqual(result.failed, 0);
        assert.strictEqual(result.results.length, 2);
        assert.strictEqual(result.vectorStored, false);
        // 非向量化时改写入 FTS-only Collection，仍有默认全文标签
        assert.deepStrictEqual(result.results[0].contentTags, []);
        assert.strictEqual(result.results[0].fullTextStored, true);
      }

      // 验证 cache 写入
      const { loadCacheShape } = await import('../src/lib/group-cache.js');
      const cache = loadCacheShape(bulkScope) as any;
      assert.ok(cache.groups['项目根/模块A']);
      assert.ok(cache.groups['项目根/模块B']);
      assert.ok(cache.groups['项目根/模块A'].hot_relations[0].ftsIds?.length > 0, 'FTS-only relation 应登记 ftsIds');
      assert.strictEqual(cache.groups['项目根/模块A'].hot_relations[0].ftsIndexComplete, true, '完整写入后应登记 FTS-only 完整状态');

      // 验证本地 KB 写入
      const kbA = readJson<any>(getLocalKbDir(bulkScope, '项目根/模块A'))!;
      assert.ok(kbA['功能A流程']);
      const kbB = readJson<any>(getLocalKbDir(bulkScope, '项目根/模块B'))!;
      assert.ok(kbB['功能B流程']);
    } finally {
      const kbDir = getKbDir(bulkScope);
      if (fs.existsSync(kbDir)) fs.rmSync(kbDir, { recursive: true, force: true });
    }
  });

  it('空 module_info / 非法 relation 被跳过并计入 failed，合法条目正常写入', async () => {
    const bulkScope = `bulk-skip-${Date.now()}`;
    const { initScope, readJson } = await import('../src/lib/store.js');
    const { getRelationsCachePath, getKbDir } = await import('../src/lib/scope.js');

    try {
      registerTestScope(bulkScope);
      initScope(bulkScope);

      const { executeBulkSyncRelation } = await import('../src/sync-relation.js');
      const result = await executeBulkSyncRelation({
        scope: bulkScope,
        vector: false,
        items: [
          {
            group: '项目根/正常',
            relation: '合法关系',
            module_info: '# 合法关系\n\n正常内容。',
          },
          {
            group: '项目根/空',
            relation: '空内容',
            module_info: '',
          },
          {
            group: '项目根/非法',
            relation: '非法/关系',
            module_info: '# 不应写入\n\n内容。',
          },
        ],
      });

      assert.strictEqual(result.ok, true);
      if (result.ok) {
        assert.strictEqual(result.total, 3);
        assert.strictEqual(result.failed, 2);
        assert.strictEqual(result.succeeded, 1);

        // 跳过的条目有 skipped 标记
        const skipped = result.results.filter((r) => r.skipped);
        assert.strictEqual(skipped.length, 2);
        assert.ok(skipped.some((r) => r.relation === '空内容'));
        assert.ok(skipped.some((r) => r.relation === '非法/关系'));
      }

      // 合法条目写入，非法条目未写入
      const { loadCacheShape } = await import('../src/lib/group-cache.js');
      const cache = loadCacheShape(bulkScope) as any;
      assert.ok(cache.groups['项目根/正常'], '合法条目应写入');
      assert.strictEqual(cache.groups['项目根/空'], undefined, '空内容条目不应写入');
      assert.strictEqual(cache.groups['项目根/非法'], undefined, '非法条目不应写入');
    } finally {
      const kbDir = getKbDir(bulkScope);
      if (fs.existsSync(kbDir)) fs.rmSync(kbDir, { recursive: true, force: true });
    }
  });

  it('自定义 tags 持久化到 cache 的 relRec.tags', async () => {
    const bulkScope = `bulk-tags-${Date.now()}`;
    const { initScope, readJson } = await import('../src/lib/store.js');
    const { getRelationsCachePath, getKbDir } = await import('../src/lib/scope.js');

    try {
      registerTestScope(bulkScope);
      initScope(bulkScope);

      const { executeBulkSyncRelation } = await import('../src/sync-relation.js');
      const result = await executeBulkSyncRelation({
        scope: bulkScope,
        vector: false,
        items: [
          {
            group: '项目根/带标签',
            relation: '带标签关系',
            module_info: '# 带标签\n\n内容。',
            tags: 'api,auth',
          },
        ],
      });

      assert.strictEqual(result.ok, true);
      if (result.ok) {
        // contentTags 只透出用户自定义标签；内建 ki-search 已取消（797b56c）
        assert.deepStrictEqual(result.results[0].contentTags, ['api', 'auth']);
        assert.strictEqual(result.results[0].fullTextStored, true);
      }

      // tags 持久化到 cache
      const { loadCacheShape } = await import('../src/lib/group-cache.js');
      const cache = loadCacheShape(bulkScope) as any;
      const rel = cache.groups['项目根/带标签'].hot_relations.find(
        (r: any) => r.text === '带标签关系'
      );
      assert.ok(rel);
      assert.deepStrictEqual(rel.tags, ['api', 'auth']);
      assert.ok(rel.ftsIds?.length > 0, '带标签 FTS-only relation 应登记全部 ftsIds');
      assert.strictEqual(rel.ftsIndexComplete, true, '带标签 FTS entries 完整写入后应标记 complete');
    } finally {
      const kbDir = getKbDir(bulkScope);
      if (fs.existsSync(kbDir)) fs.rmSync(kbDir, { recursive: true, force: true });
    }
  });

  it('空 items 数组返回错误', async () => {
    const { executeBulkSyncRelation } = await import('../src/sync-relation.js');
    const result = await executeBulkSyncRelation({
      scope: 'default',
      vector: false,
      items: [],
    });
    assert.strictEqual(result.ok, false);
  });

  it('单条 syncSingleRelation 异常不中断整个批量（容错隔离）', async () => {
    const bulkScope = `bulk-fault-${Date.now()}`;
    const { initScope, readJson } = await import('../src/lib/store.js');
    const { getRelationsCachePath, getKbDir } = await import('../src/lib/scope.js');

    try {
      registerTestScope(bulkScope);
      initScope(bulkScope);

      const { executeBulkSyncRelation } = await import('../src/sync-relation.js');
      const result = await executeBulkSyncRelation({
        scope: bulkScope,
        vector: false,
        items: [
          {
            group: '项目根/正常',
            relation: '正常关系',
            module_info: '# 正常\n\n内容。',
          },
          // 异常样本改用「空白 module_info」：2026-10-21 起 group 留空不再算参数缺失
          // （改为兜底落到与 scope 同名的组），原先拿 group: '   ' 当异常样本的写法已不符合契约。
          {
            group: '项目根/异常',
            relation: '异常关系',
            module_info: '   ',
          },
        ],
      });

      assert.strictEqual(result.ok, true);
      if (result.ok) {
        // 异常条目被跳过，正常条目正常写入
        assert.strictEqual(result.total, 2);
        assert.ok(result.failed >= 1, '异常条目应计入 failed');
        assert.ok(result.skipped >= 1, '异常条目应被标记 skipped');
        // 正常条目写入 cache
        const { loadCacheShape } = await import('../src/lib/group-cache.js');
      const cache = loadCacheShape(bulkScope) as any;
        assert.ok(cache.groups['项目根/正常'], '正常条目应写入');
      }
    } finally {
      const kbDir = getKbDir(bulkScope);
      if (fs.existsSync(kbDir)) fs.rmSync(kbDir, { recursive: true, force: true });
    }
  });

});

/**
 * Group 留空兜底（2026-11-02 起落点是根保留键 `__root__`）
 *
 * 三处调用方（写入页 / MCP 工具 / CLI）都必须同口径：group 留空不再是错误，
 * 而是落到**根**（`import-path.ts` 的 `ROOT_GROUP_KEY`，与导入的根目录口径一致），
 * 并且必须通过 hint 让调用方看见实际落点——否则字会"悄悄"写到一个用户没指定的组里。
 *
 * 为什么不再用 scope 名：2026-11-02 实测确认它会与「源目录里真实存在同名子目录」共用
 * group 键，同名文档被判幂等重导后内容丢失（见 `.debug/import-root-files-scope-group-20261102/`）。
 */
describe('sync-relation Group 留空兜底', () => {
  it('省略 --group → 落到根，hint 回显落点', async () => {
    const relation = '空组兜底文档';
    const result = runSync([
      '--scope', scope,
      '--relation', relation,
      '--module-info', '# 空组兜底\n\n正文内容',
      '--no-vector',
    ]);
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.match(String(result.hint ?? ''), /Group 为空/, 'hint 必须说明留空兜底');
    assert.match(String(result.hint ?? ''), /根目录/, 'hint 必须回显落点是根');
    assert.ok(!String(result.hint ?? '').includes('__root__'), 'hint 不得把内部保留键铺给用户');

    const { ROOT_GROUP_KEY } = await import('../src/lib/import-path.js');
    const { readJson } = await import('../src/lib/store.js');
    const { getLocalKbDir } = await import('../src/lib/scope.js');
    const localKb = readJson<any>(getLocalKbDir(scope, ROOT_GROUP_KEY));
    assert.ok(localKb?.[relation], '本地 KB 应落在 <kb>/__root__/index.json');

    const { loadCacheShape } = await import('../src/lib/group-cache.js');
    const cache = loadCacheShape(scope) as any;
    assert.ok(
      cache.groups[ROOT_GROUP_KEY]?.hot_relations.some((item: any) => item.text === relation),
      '元数据应记在根组下',
    );
    assert.equal(
      cache.groups[scope]?.hot_relations.some((item: any) => item.text === relation) ?? false,
      false,
      '不得再落到与 scope 同名的组（那会与同名子目录合并）',
    );
  });

  it('显式 --group 时不得出现兜底 hint（不误报）', () => {
    const result = runSync([
      '--scope', scope,
      '--group', '项目根/显式组',
      '--relation', '显式组文档',
      '--module-info', '# 显式\n\n正文',
      '--no-vector',
    ]);
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.doesNotMatch(String(result.hint ?? ''), /Group 为空/);
  });

  it('落点来源留痕：兜底写 scope-fallback，显式写入不带该字段', async () => {
    const relation = '落点来源文档';
    // 1) 留空 → 落根组，元数据应带 groupSource
    const r1 = runSync([
      '--scope', scope,
      '--relation', relation,
      '--module-info', '# 落点来源\n\n正文',
      '--no-vector',
    ]);
    assert.equal(r1.ok, true, JSON.stringify(r1));

    const { ROOT_GROUP_KEY } = await import('../src/lib/import-path.js');
    const { loadCacheShape } = await import('../src/lib/group-cache.js');
    let cache = loadCacheShape(scope) as any;
    let item = cache.groups[ROOT_GROUP_KEY]?.hot_relations.find((r: any) => r.text === relation);
    assert.ok(item, '应写入根组');
    assert.equal(item.groupSource, 'scope-fallback', '兜底写入必须留痕');

    // 2) 显式组写入同一 relation → 是**另一个组**（不再与根共用键），不带兜底标记
    const r2 = runSync([
      '--scope', scope,
      '--group', '显式落点组',
      '--relation', relation,
      '--module-info', '# 落点来源\n\n正文（显式）',
      '--no-vector',
    ]);
    assert.equal(r2.ok, true, JSON.stringify(r2));
    cache = loadCacheShape(scope) as any;
    item = cache.groups['显式落点组']?.hot_relations.find((r: any) => r.text === relation);
    assert.ok(item, '显式组应有该文档');
    assert.equal(item.groupSource, undefined, '显式写入不带兜底标记');
    // 根组那份仍在：显式写不同组不再覆盖根文档（旧口径下二者共用键才会互相覆盖）
    assert.ok(
      cache.groups[ROOT_GROUP_KEY]?.hot_relations.some((r: any) => r.text === relation),
      '根组那份应保留',
    );
  });

  it('用户手写保留键被拒（根只能靠留空到达）', () => {
    const result = runSync([
      '--scope', scope,
      '--group', '__root__',
      '--relation', '手写根键',
      '--module-info', '# x\n\n正文',
      '--no-vector',
    ]);
    assert.equal(result.ok, false, JSON.stringify(result));
    assert.match(String(result.error ?? ''), /保留名/);
  });

  it('批量模式 item.group 留空同样落根，且整批只提示一次', async () => {
    const bulkScope = `sync-bulk-group-empty-${Date.now()}`;
    registerTestScope(bulkScope);
    const { initScope } = await import('../src/lib/store.js');
    const { getKbDir } = await import('../src/lib/scope.js');
    initScope(bulkScope);
    const inputFile = path.join(getKbDir(bulkScope), 'bulk-empty-group.json');
    try {
      fs.writeFileSync(inputFile, JSON.stringify({
        items: [
          { group: '', relation: '批量空组A', module_info: '# A\n\n正文A' },
          { group: '  ', relation: '批量空组B', module_info: '# B\n\n正文B' },
        ],
      }), 'utf-8');
      const result = runSync([
        '--scope', bulkScope,
        '--input', inputFile,
        '--no-vector',
      ]);
      assert.equal(result.ok, true, JSON.stringify(result));
      assert.equal(result.succeeded, 2, JSON.stringify(result));
      const hints: string[] = result.hints ?? [];
      assert.equal(
        hints.filter((h) => h.includes('Group 为空')).length,
        1,
        `兜底提示应整批只出现一次，实际：${JSON.stringify(hints)}`,
      );
      assert.ok(hints.some((h) => h.includes('根目录')), 'hint 必须回显落点是根');
      assert.ok(!hints.some((h) => h.includes('__root__')), 'hint 不得泄露内部保留键');

      const { ROOT_GROUP_KEY } = await import('../src/lib/import-path.js');
      const { loadCacheShape } = await import('../src/lib/group-cache.js');
      const cache = loadCacheShape(bulkScope) as any;
      const texts = (cache.groups[ROOT_GROUP_KEY]?.hot_relations ?? []).map((item: any) => item.text);
      assert.ok(texts.includes('批量空组A') && texts.includes('批量空组B'), JSON.stringify(texts));
    } finally {
      const kbDir = getKbDir(bulkScope);
      if (fs.existsSync(kbDir)) fs.rmSync(kbDir, { recursive: true, force: true });
    }
  });
});

describe('sync-relation 超长正文提示（warning 字段，阈值 4000）', () => {
  it('超限返回 warning 且不拦截写入，未超限不出现该字段', async () => {
    const warnScope = `sync-warn-${Date.now()}`;
    const { initScope } = await import('../src/lib/store.js');
    const { getKbDir } = await import('../src/lib/scope.js');
    try {
      registerTestScope(warnScope);
      initScope(warnScope);

      const long = '内容'.repeat(2100); // 4200 字符
      const over = runSync([
        '--scope', warnScope, '--group', 'warn-group', '--relation', '超长提示',
        '--module-info', long, '--no-vector',
      ]);
      assert.equal(over.ok, true, `超长不应拦截写入：${JSON.stringify(over)}`);
      assert.equal(typeof over.warning, 'string', `应返回 warning 字段：${JSON.stringify(over)}`);
      assert.ok(
        over.warning.includes('4200') && over.warning.includes('建议上限 4000'),
        `warning 应含实际长度与阈值：${over.warning}`,
      );

      const short = '内容'.repeat(1900); // 3800 字符
      const under = runSync([
        '--scope', warnScope, '--group', 'warn-group', '--relation', '正常长度',
        '--module-info', short, '--no-vector',
      ]);
      assert.equal(under.ok, true, JSON.stringify(under));
      assert.equal(under.warning, undefined, `未超限不应有 warning：${JSON.stringify(under)}`);

      // 批量通道：逐条各带一条，短条目不带（契约面，两个通道口径必须一致）
      const inputFile = path.join(path.dirname(getKbDir(warnScope)), `bulk-warn-${Date.now()}.json`);
      fs.writeFileSync(inputFile, JSON.stringify({
        items: [
          { group: 'warn-group', relation: '批量超长', module_info: long },
          { group: 'warn-group', relation: '批量正常', module_info: short },
        ],
      }));
      const bulk = runSync(['--scope', warnScope, '--input', inputFile, '--no-vector']);
      assert.equal(bulk.ok, true, JSON.stringify(bulk));
      const overItem = (bulk.results ?? []).find((r: any) => r.relation === '批量超长');
      const underItem = (bulk.results ?? []).find((r: any) => r.relation === '批量正常');
      assert.equal(typeof overItem?.warning, 'string', `批量超长条目应带 warning：${JSON.stringify(bulk.results)}`);
      assert.equal(underItem?.warning, undefined, `批量正常条目不应带 warning：${JSON.stringify(underItem)}`);
    } finally {
      const kbDir = getKbDir(warnScope);
      if (fs.existsSync(kbDir)) fs.rmSync(kbDir, { recursive: true, force: true });
    }
  });
});
