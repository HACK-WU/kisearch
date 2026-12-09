/**
 * sync-relation-event-visibility.test.ts —— `ki_sync_relation` 绑定事件 + 指定可见性（REQ-20261207-001）
 *
 * 覆盖：
 *   ① 写入时 `lifecycle=event + event + visibility=hidden/searchable` 落 `visibilityOverride`，
 *      且 hidden 不写任何索引、searchable 在 hidden 阶段仍写 dense；
 *   ② `visibility=stage` 清除指定并重新跟随阶段（含 fts-only 阶段只写 FTS、不写 dense）；
 *   ③ 不传 visibility 时保持原值（覆盖正文不重置用户指定）；
 *   ④ 非事件文档传 visibility 必须 fail-fast（VISIBILITY_REQUIRES_EVENT），且不落任何数据；
 *   ⑤ 把事件文档改回 wiki 时清掉残留 override（避免「普通 wiki 永久搜不到」）。
 *
 * 不联网：vector / fts 全 mock（与 sync-relation-fts-cleanup.test.ts 同策略）。
 *
 * 运行：env -u NODE_OPTIONS -u BASH_ENV npx jiti test/sync-relation-event-visibility.test.ts
 */

import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

import { registerTestScope, cleanupTestConfig } from './test-config.js';

let vectorClientModule: typeof import('../src/lib/vector-client.js');
let ftsClientModule: typeof import('../src/lib/fts-client.js');
let syncModule: typeof import('../src/sync-relation.js');
let storeModule: typeof import('../src/lib/store.js');
let scopeModule: typeof import('../src/lib/scope.js');
let gcModule: typeof import('../src/lib/group-cache.js');
let eventService: typeof import('../src/lib/events/event-service.js');
let visibilityIndex: typeof import('../src/lib/visibility-index.js');

const GROUP = '同步绑定/可见性';
const RELATION = '同步绑定文档';

let vectorStoreCalls = 0;
let ftsStoreCalls = 0;
let mockVectorDeleteFails = false;

async function loadModulesWithMock(): Promise<void> {
  vectorClientModule = await import('../src/lib/vector-client.js');
  (vectorClientModule as any).ensureVectorAvailable = async () => ({ available: true });
  (vectorClientModule as any).assertVectorDimensionCompatible = async () => undefined;
  (vectorClientModule as any).vectorBulkStore = async (params: any) => {
    vectorStoreCalls += 1;
    const results = params.entries.map((_: unknown, i: number) => ({ index: i, memoryId: `mock_${i}`, success: true }));
    return { total: results.length, succeeded: results.length, failed: 0, results };
  };
  (vectorClientModule as any).vectorDelete = async (params: any) => {
    if (mockVectorDeleteFails) throw new Error('mock: 向量删除失败');
    return vectorClientModule.normalizeVectorDeleteResult(params.ids, { ok: params.ids.length, failed: 0, errors: [] });
  };

  ftsClientModule = await import('../src/lib/fts-client.js');
  (ftsClientModule as any).ftsBulkStore = async (entries: { scope: string; group: string; relation: string; tag?: string; text: string }[]) => {
    ftsStoreCalls += 1;
    return { ids: entries.map((entry) => ftsClientModule.getFtsDocId(entry)), failed: 0 };
  };
  (ftsClientModule as any).ftsDeleteByIds = async (params: { ids: string[] }) => ({
    deleted: params.ids.length,
    failed: 0,
    failedIds: [],
  });
  (ftsClientModule as any).closeFtsEngine = async () => {};

  syncModule = await import('../src/sync-relation.js');
  storeModule = await import('../src/lib/store.js');
  scopeModule = await import('../src/lib/scope.js');
  gcModule = await import('../src/lib/group-cache.js');
  eventService = await import('../src/lib/events/event-service.js');
  visibilityIndex = await import('../src/lib/visibility-index.js');
}

function makeScope(tag: string): string {
  const scope = `sync-ev-vis-${tag}-${Date.now()}-${Math.floor(Math.random() * 1000)}`;
  registerTestScope(scope);
  storeModule.initScope(scope);
  return scope;
}

function dropScope(scope: string): void {
  const kbDir = scopeModule.getKbDir(scope);
  if (fs.existsSync(kbDir)) fs.rmSync(kbDir, { recursive: true, force: true });
}

function findRel(scope: string): any {
  return gcModule.loadGroupCache(scope, GROUP)?.hot_relations.find((r) => r.text === RELATION);
}

/** 建一个事件，返回 { id, stage }；stageKey 缺省用首阶段 st_1（hidden） */
async function makeEvent(scope: string, stageKey = 'st_1'): Promise<string> {
  const ev = await eventService.createEvent(scope, {
    title: `同步绑定-${stageKey}`,
    typeId: 'et_1',
    stageKey,
  });
  return ev.id;
}

before(async () => {
  await loadModulesWithMock();
});

after(() => {
  cleanupTestConfig();
});

describe('① 绑定时指定可见性', () => {
  it('hidden：落 override，且不写 dense / FTS（阶段 hidden 也不写）', async () => {
    const scope = makeScope('hidden');
    try {
      const eventId = await makeEvent(scope);
      vectorStoreCalls = 0;
      ftsStoreCalls = 0;

      const r = await syncModule.executeSyncRelation({
        scope,
        group: GROUP,
        relation: RELATION,
        moduleInfo: '# 同步绑定\n正文',
        lifecycle: 'event',
        eventId,
        visibility: 'hidden',
        vector: false,
      });

      assert.equal(r.ok, true);
      if (!r.ok) return;
      assert.equal(r.visibility?.mode, 'hidden');
      assert.equal(r.visibility?.source, 'override');

      const rel = findRel(scope);
      assert.equal(rel?.visibilityOverride, 'hidden');
      assert.equal(visibilityIndex.resolveVisibilityOfRelation(scope, rel).mode, 'hidden');
      assert.equal(vectorStoreCalls, 0, 'hidden 不得写 dense');
      assert.equal(ftsStoreCalls, 0, 'hidden 不得写 FTS');
    } finally {
      dropScope(scope);
    }
  });

  it('searchable：落 override=full，阶段 hidden 时仍写 dense', async () => {
    const scope = makeScope('searchable');
    try {
      const eventId = await makeEvent(scope);
      vectorStoreCalls = 0;
      ftsStoreCalls = 0;

      const r = await syncModule.executeSyncRelation({
        scope,
        group: GROUP,
        relation: RELATION,
        moduleInfo: '# 同步绑定\n正文',
        lifecycle: 'event',
        eventId,
        visibility: 'searchable',
      });

      assert.equal(r.ok, true);
      if (!r.ok) return;
      assert.equal(r.visibility?.mode, 'full');
      assert.equal(r.visibility?.source, 'override');

      const rel = findRel(scope);
      assert.equal(rel?.visibilityOverride, 'full');
      assert.equal(visibilityIndex.resolveVisibilityOfRelation(scope, rel).mode, 'full', '阶段 hidden 也被指定覆盖');
      assert.equal(vectorStoreCalls, 1, '指定可检索必须写 dense');
    } finally {
      dropScope(scope);
    }
  });

  it('不传 visibility：覆盖正文保持原指定（不静默重置成跟随阶段）', async () => {
    const scope = makeScope('keep');
    try {
      const eventId = await makeEvent(scope);
      await syncModule.executeSyncRelation({
        scope, group: GROUP, relation: RELATION, moduleInfo: '# 第一版',
        lifecycle: 'event', eventId, visibility: 'hidden', vector: false,
      });

      const r = await syncModule.executeSyncRelation({
        scope, group: GROUP, relation: RELATION, moduleInfo: '# 第二版',
        vector: false,
      });

      assert.equal(r.ok, true);
      const rel = findRel(scope);
      assert.equal(rel?.visibilityOverride, 'hidden', '不传 = 保持原值');
      assert.equal(visibilityIndex.resolveVisibilityOfRelation(scope, rel).source, 'override');
    } finally {
      dropScope(scope);
    }
  });
});

describe('② stage：清除指定并跟随阶段', () => {
  it('hidden → stage（首阶段 hidden）：override 清空，仍不写索引', async () => {
    const scope = makeScope('stage-hidden');
    try {
      const eventId = await makeEvent(scope);
      await syncModule.executeSyncRelation({
        scope, group: GROUP, relation: RELATION, moduleInfo: '# v1',
        lifecycle: 'event', eventId, visibility: 'hidden', vector: false,
      });

      vectorStoreCalls = 0;
      ftsStoreCalls = 0;
      const r = await syncModule.executeSyncRelation({
        scope, group: GROUP, relation: RELATION, moduleInfo: '# v2',
        visibility: 'stage',
      });

      assert.equal(r.ok, true);
      if (!r.ok) return;
      const rel = findRel(scope);
      assert.equal(rel?.visibilityOverride, undefined);
      assert.equal(r.visibility?.mode, 'hidden');
      assert.equal(r.visibility?.source, 'event-stage');
      assert.equal(vectorStoreCalls, 0);
      assert.equal(ftsStoreCalls, 0);
    } finally {
      dropScope(scope);
    }
  });

  it('stage 为 fts-only：只写 FTS，不写 dense', async () => {
    const scope = makeScope('stage-fts');
    try {
      const eventId = await makeEvent(scope, 'st_2'); // 已定位 = fts-only
      vectorStoreCalls = 0;
      ftsStoreCalls = 0;

      const r = await syncModule.executeSyncRelation({
        scope, group: GROUP, relation: RELATION, moduleInfo: '# 仅全文阶段',
        lifecycle: 'event', eventId, visibility: 'stage',
      });

      assert.equal(r.ok, true);
      if (!r.ok) return;
      assert.equal(r.visibility?.mode, 'fts-only');
      assert.equal(r.visibility?.source, 'event-stage');
      assert.equal(r.vectorStored, false, 'fts-only 不得写 dense');
      assert.equal(r.fullTextStored, true, 'fts-only 必须写全文');
      assert.equal(vectorStoreCalls, 0);
      assert.equal(ftsStoreCalls, 1);
      assert.equal(findRel(scope)?.visibilityOverride, undefined);
    } finally {
      dropScope(scope);
    }
  });
});

describe('③ 非法用法 fail-fast', () => {
  it('非事件文档传 visibility：VISIBILITY_REQUIRES_EVENT，且不落数据', async () => {
    const scope = makeScope('invalid');
    try {
      const r = await syncModule.executeSyncRelation({
        scope, group: GROUP, relation: RELATION, moduleInfo: '# 非法',
        visibility: 'hidden', vector: false,
      });

      assert.equal(r.ok, false);
      if (r.ok) return;
      assert.equal(r.code, 'VISIBILITY_REQUIRES_EVENT');
      assert.equal(findRel(scope), undefined, '校验必须在写正文之前');
    } finally {
      dropScope(scope);
    }
  });
});

describe('④ 改回 wiki 清残留 override', () => {
  it('event(hidden) → wiki：override 删除，文档恢复可检索', async () => {
    const scope = makeScope('to-wiki');
    try {
      const eventId = await makeEvent(scope);
      await syncModule.executeSyncRelation({
        scope, group: GROUP, relation: RELATION, moduleInfo: '# v1',
        lifecycle: 'event', eventId, visibility: 'hidden', vector: false,
      });

      const r = await syncModule.executeSyncRelation({
        scope, group: GROUP, relation: RELATION, moduleInfo: '# v2',
        lifecycle: 'wiki', vector: false,
      });

      assert.equal(r.ok, true);
      const rel = findRel(scope);
      assert.equal(rel?.visibilityOverride, undefined, '离开事件必须清 override');
      assert.equal(rel?.eventId, undefined);
      assert.equal(visibilityIndex.resolveVisibilityOfRelation(scope, rel).mode, 'full');
      assert.equal(visibilityIndex.resolveVisibilityOfRelation(scope, rel).source, 'lifecycle');
    } finally {
      dropScope(scope);
    }
  });
});

describe('⑤ 已收口事件冻结改档', () => {
  it('收口后 sync 改 visibility 被拒，但只改正文仍允许', async () => {
    const scope = makeScope('closed');
    try {
      const eventId = await makeEvent(scope);
      await syncModule.executeSyncRelation({
        scope, group: GROUP, relation: RELATION, moduleInfo: '# v1',
        lifecycle: 'event', eventId, visibility: 'hidden', vector: false,
      });
      await eventService.transitionEvent(scope, { event: eventId, stage: 'st_4' });

      const denied = await syncModule.executeSyncRelation({
        scope, group: GROUP, relation: RELATION, moduleInfo: '# v2',
        visibility: 'searchable', vector: false,
      });
      assert.equal(denied.ok, false);
      if (denied.ok) return;
      assert.equal(denied.code, 'EVENT_CLOSED');
      assert.equal(findRel(scope)?.visibilityOverride, 'hidden', '被拒后不得改动原指定');

      const contentOnly = await syncModule.executeSyncRelation({
        scope, group: GROUP, relation: RELATION, moduleInfo: '# v3',
        vector: false,
      });
      assert.equal(contentOnly.ok, true, '不传 visibility 的正文覆盖不受收口冻结影响');
    } finally {
      dropScope(scope);
    }
  });
});

describe('⑥ 摘除失败必须上报', () => {
  it('hidden 的索引摘除失败 → visibilityFailed + hint，不能只报成功', async () => {
    const scope = makeScope('remove-fail');
    try {
      const eventId = await makeEvent(scope);
      /* 先写 dense，确保 hidden 时有 ids 可摘 */
      await syncModule.executeSyncRelation({
        scope, group: GROUP, relation: RELATION, moduleInfo: '# v1',
        lifecycle: 'event', eventId, visibility: 'searchable',
      });
      assert.ok((findRel(scope)?.memoryIds ?? []).length > 0, '前置：应已有 dense id');

      mockVectorDeleteFails = true;
      const r = await syncModule.executeSyncRelation({
        scope, group: GROUP, relation: RELATION, moduleInfo: '# v2',
        visibility: 'hidden',
      });
      assert.equal(r.ok, true);
      if (!r.ok) return;
      assert.equal(r.visibility?.mode, 'hidden');
      assert.ok((r.visibilityFailed?.length ?? 0) > 0, '摘除失败必须回传');
      assert.match(String(r.hint ?? ''), /未能摘除/);
    } finally {
      mockVectorDeleteFails = false;
      dropScope(scope);
    }
  });
});

describe('⑦ 批量写入按有效档位分流（#135）', () => {
  it('覆盖写 hidden override 文档：不写 dense/FTS，回执带 visibilitySkipped', async () => {
    const scope = makeScope('bulk-hidden');
    try {
      const eventId = await makeEvent(scope);
      await syncModule.executeSyncRelation({
        scope, group: GROUP, relation: RELATION, moduleInfo: '# v1',
        lifecycle: 'event', eventId, visibility: 'hidden', vector: false,
      });
      vectorStoreCalls = 0;
      ftsStoreCalls = 0;

      const r = await syncModule.executeBulkSyncRelation({
        scope,
        items: [{ group: GROUP, relation: RELATION, module_info: '# v2' }],
        vector: true,
      });

      assert.equal(r.ok, true);
      if (!r.ok) return;
      assert.equal(r.visibilitySkipped, 1, '应报告 1 篇因不可检索跳过');
      assert.equal(r.results[0]?.visibility, 'hidden');
      assert.equal(r.results[0]?.visibilitySkipped, true);
      assert.equal(vectorStoreCalls, 0, 'hidden 不得写 dense');
      assert.equal(ftsStoreCalls, 0, 'hidden 不得写 FTS');
      const rel = findRel(scope);
      assert.equal(rel?.visibilityOverride, 'hidden', '覆盖正文不得清除用户指定');
      assert.equal(visibilityIndex.resolveVisibilityOfRelation(scope, rel).mode, 'hidden');
      assert.equal((rel?.memoryIds ?? []).length, 0, '不得留下 dense id');
    } finally {
      dropScope(scope);
    }
  });

  it('覆盖写 fts-only 文档：不写 dense，只写 FTS', async () => {
    const scope = makeScope('bulk-fts');
    try {
      const eventId = await makeEvent(scope, 'st_2');
      await syncModule.executeSyncRelation({
        scope, group: GROUP, relation: RELATION, moduleInfo: '# v1',
        lifecycle: 'event', eventId, vector: false,
      });
      vectorStoreCalls = 0;
      ftsStoreCalls = 0;

      const r = await syncModule.executeBulkSyncRelation({
        scope,
        items: [{ group: GROUP, relation: RELATION, module_info: '# v2' }],
        vector: true,
      });

      assert.equal(r.ok, true);
      if (!r.ok) return;
      assert.equal(r.results[0]?.visibility, 'fts-only');
      assert.equal(vectorStoreCalls, 0, 'fts-only 不得写 dense');
      assert.equal(ftsStoreCalls, 1, 'fts-only 必须写 FTS');
    } finally {
      dropScope(scope);
    }
  });

  it('批量把事件文档改成 wiki：清掉残留 override', async () => {
    const scope = makeScope('bulk-unbind');
    try {
      const eventId = await makeEvent(scope);
      await syncModule.executeSyncRelation({
        scope, group: GROUP, relation: RELATION, moduleInfo: '# v1',
        lifecycle: 'event', eventId, visibility: 'hidden', vector: false,
      });
      assert.equal(findRel(scope)?.visibilityOverride, 'hidden', '前置：应先有 override');

      const r = await syncModule.executeBulkSyncRelation({
        scope,
        items: [{ group: GROUP, relation: RELATION, module_info: '# v2', lifecycle: 'wiki' }],
        vector: false,
      });

      assert.equal(r.ok, true);
      if (!r.ok) return;
      const rel = findRel(scope);
      assert.equal(rel?.visibilityOverride, undefined, '转 wiki 必须清 override');
      assert.equal(rel?.eventId, undefined);
      assert.equal(visibilityIndex.resolveVisibilityOfRelation(scope, rel).mode, 'full');
    } finally {
      dropScope(scope);
    }
  });
});
