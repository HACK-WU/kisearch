/**
 * doc-block.test.ts —— 文档屏蔽（REQ-20261210-002 · S-01）
 *
 * 运行：env -u NODE_OPTIONS -u BASH_ENV npx jiti test/doc-block.test.ts
 *
 * 覆盖：
 *   ① 屏蔽写入字段（override / blockedAt / blockedReason）与回执；
 *   ② 幂等（alreadyBlocked）、不存在（notFound）、重复入参（duplicate）；
 *   ③ 事件成员显式 hidden（无 blockedAt）转成显式屏蔽：from=hidden、不误摘索引；
 *   ④ 批量跨 group + 逐条原因覆盖批量原因。
 *
 * 不覆盖：真摘 dense/FTS（要起向量/全文服务，由 S-04 的集成回归覆盖）。
 */

import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { registerTestScope, cleanupTestConfig } from './test-config.js';
import { initScope, readJson, writeJson } from '../src/lib/store.js';
import { getKbDir, getLocalKbDir } from '../src/lib/scope.js';
import { loadGroupCache, writeGroupCache } from '../src/lib/group-cache.js';
import { executeDocBlock } from '../src/lib/mcp-tools/doc-block.js';
import type { Relation } from '../src/lib/scoring.js';

const scope = `doc-block-test-${Date.now()}`;
const GROUP_A = '错误库/Web前端界面';
const GROUP_B = '部署运维/旧版';

function seed(group: string, name: string, extra: Partial<Relation> = {}): void {
  const rel: Relation = {
    id: `rel_${name.length}_${name.replace(/\W/g, '')}`,
    text: name,
    score: 0,
    useCount: 0,
    lastUsedTime: null,
    isImported: false,
    ...extra,
  };
  const doc = loadGroupCache(scope, group) ?? { version: 1, scope, hot_relations: [], keywords: [], updatedAt: null };
  doc.hot_relations = doc.hot_relations.filter((r) => r.text !== name);
  doc.hot_relations.push(rel);
  writeGroupCache(scope, group, doc);

  const kbPath = getLocalKbDir(scope, group);
  fs.mkdirSync(path.dirname(kbPath), { recursive: true });
  const kb = readJson<Record<string, string>>(kbPath) ?? {};
  kb[name] = `# ${name}`;
  writeJson(kbPath, kb);
}

function findRel(group: string, name: string): Relation | undefined {
  return loadGroupCache(scope, group)?.hot_relations.find((r) => r.text === name);
}

before(() => {
  registerTestScope(scope);
  initScope(scope);
  seed(GROUP_A, '过时的部署手册');
  seed(GROUP_A, '旧接口说明', { memoryIds: [], ftsIds: [] });
  seed(GROUP_B, '迁移前的方案');
  // 事件成员显式 hidden（无 blockedAt）：模拟"阶段不可检索"，不是用户屏蔽
  seed(GROUP_A, '事件排查中的文档', { visibilityOverride: 'hidden', lifecycle: 'event' });
});

after(() => {
  const kbDir = getKbDir(scope);
  if (fs.existsSync(kbDir)) fs.rmSync(kbDir, { recursive: true, force: true });
  cleanupTestConfig();
});

describe('① 屏蔽写入', () => {
  it('写 override / blockedAt / blockedReason 并回执 blocked', async () => {
    const r = await executeDocBlock({
      scope,
      docs: [{ group: GROUP_A, name: '过时的部署手册' }],
      reason: '内容已过时',
    });
    assert.equal(r.ok, true);
    assert.equal(r.results.length, 1);
    assert.equal(r.results[0].status, 'blocked');
    assert.equal(r.results[0].from, 'full');
    assert.equal(r.summary.blocked, 1);

    const rel = findRel(GROUP_A, '过时的部署手册');
    assert.equal(rel?.visibilityOverride, 'hidden');
    assert.equal(typeof rel?.blockedAt, 'number');
    assert.equal(rel?.blockedReason, '内容已过时');
  });

  it('重复屏蔽幂等：alreadyBlocked，blockedAt 不被刷新', async () => {
    const first = findRel(GROUP_A, '过时的部署手册');
    const r = await executeDocBlock({
      scope,
      docs: [{ group: GROUP_A, name: '过时的部署手册' }],
      reason: '第二次',
    });
    assert.equal(r.results[0].status, 'alreadyBlocked');
    assert.equal(r.summary.alreadyBlocked, 1);
    const after = findRel(GROUP_A, '过时的部署手册');
    assert.equal(after?.blockedAt, first?.blockedAt);
    // 已有原因不被覆盖
    assert.equal(after?.blockedReason, '内容已过时');
  });

  it('事件成员显式 hidden 可转成显式屏蔽：from=hidden 且写入 blockedAt', async () => {
    const r = await executeDocBlock({
      scope,
      docs: [{ group: GROUP_A, name: '事件排查中的文档' }],
      reason: '结论已作废',
    });
    assert.equal(r.results[0].status, 'blocked');
    assert.equal(r.results[0].from, 'hidden');
    const rel = findRel(GROUP_A, '事件排查中的文档');
    assert.equal(rel?.visibilityOverride, 'hidden');
    assert.equal(typeof rel?.blockedAt, 'number');
  });
});

describe('② 异常与边界', () => {
  it('文档不存在 → notFound', async () => {
    const r = await executeDocBlock({ scope, docs: [{ group: GROUP_A, name: '不存在的文档' }] });
    assert.equal(r.results[0].status, 'notFound');
    assert.equal(r.summary.notFound, 1);
    assert.equal(r.ok, false);
  });

  it('同一批重复入参 → 第二条 duplicate', async () => {
    const r = await executeDocBlock({
      scope,
      docs: [
        { group: GROUP_B, name: '迁移前的方案' },
        { group: GROUP_B, name: '迁移前的方案' },
      ],
      reason: '已迁移到 v2',
    });
    assert.equal(r.results[0].status, 'blocked');
    assert.equal(r.results[1].status, 'duplicate');
    assert.equal(r.summary.duplicate, 1);
  });

  it('逐条原因覆盖批量原因', async () => {
    seed(GROUP_B, '逐条原因文档');
    const r = await executeDocBlock({
      scope,
      docs: [
        { group: GROUP_B, name: '逐条原因文档', reason: '逐条原因' },
        { group: GROUP_B, name: '迁移前的方案' },
      ],
      reason: '批量原因',
    });
    assert.equal(r.results[0].status, 'blocked');
    // 第二条已在上个用例屏蔽，此处幂等
    assert.equal(r.results[1].status, 'alreadyBlocked');
    const rel = findRel(GROUP_B, '逐条原因文档');
    assert.equal(rel?.blockedReason, '逐条原因');
  });

  it('批量跨 group 全部写入', async () => {
    seed(GROUP_A, '批量一');
    seed(GROUP_B, '批量二');
    const r = await executeDocBlock({
      scope,
      docs: [
        { group: GROUP_A, name: '批量一' },
        { group: GROUP_B, name: '批量二' },
      ],
      reason: '批量',
    });
    assert.equal(r.summary.blocked, 2);
    assert.equal(findRel(GROUP_A, '批量一')?.visibilityOverride, 'hidden');
    assert.equal(findRel(GROUP_B, '批量二')?.visibilityOverride, 'hidden');
  });
});

describe('③ 同名写入冲突', () => {
  it('屏蔽后同名覆盖写入返回 DOC_BLOCKED（不静默继承 hidden）', async () => {
    const { executeSyncRelation } = await import('../src/sync-relation.js');
    seed(GROUP_A, '被屏蔽后重写的文档');
    await executeDocBlock({
      scope,
      docs: [{ group: GROUP_A, name: '被屏蔽后重写的文档' }],
      reason: '等待重写',
    });
    const r = await executeSyncRelation({
      scope,
      group: GROUP_A,
      relation: '被屏蔽后重写的文档',
      moduleInfo: '# 新内容',
      vector: false,
    });
    assert.equal(r.ok, false);
    assert.equal((r as { code?: string }).code, 'DOC_BLOCKED');
    // 屏蔽状态未被破坏
    assert.equal(findRel(GROUP_A, '被屏蔽后重写的文档')?.visibilityOverride, 'hidden');
  });
});
