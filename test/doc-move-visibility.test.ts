/**
 * doc-move-visibility.test.ts —— 文档移动保留生命周期 / 可见性（#133）
 *
 * 覆盖：
 *   ① 事件成员（未收口）移动后仍带 lifecycle=event / eventId / visibilityOverride，
 *      collectMembers 能在新 Group 找回；hidden 文档移动后仍不可检索；
 *   ② temp 文档移动后 expiresAt / ttlDays 原样保留（不重置期限）；
 *   ③ 已收口事件的成员移动必须 fail-loud，源位置不动。
 *
 * 不联网：移动链路走 FTS 模式（seed 的 ftsIds 非空），fts 全 mock。
 *
 * 运行：env -u NODE_OPTIONS -u BASH_ENV npx jiti test/doc-move-visibility.test.ts
 */
import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const fixture = path.join(process.cwd(), 'temp', `doc-move-vis-${Date.now()}`);
fs.mkdirSync(fixture, { recursive: true });
const dataDir = path.join(fixture, 'kb');
const vectorDir = path.join(fixture, 'vector');
const configPath = path.join(fixture, 'config.json');
const scopes = ['move-vis-open', 'move-vis-temp', 'move-vis-closed'] as const;

fs.writeFileSync(configPath, JSON.stringify({
  dataDir,
  vectorDir,
  scopeMode: 'default',
  scopes: Object.fromEntries(scopes.map((name) => [name, {}])),
}));
process.env.KI_CONFIG_PATH = configPath;

const { resetConfigCache } = await import('../src/lib/config.js');
const { initScope, readJson, writeJson } = await import('../src/lib/store.js');
const { getRelationsCachePath, getLocalKbDir } = await import('../src/lib/scope.js');
const { loadGroupCache } = await import('../src/lib/group-cache.js');
const { moveDocument } = await import('../src/lib/doc-move.js');
const { createEvent, transitionEvent } = await import('../src/lib/events/event-service.js');
const { collectMembers } = await import('../src/lib/events/members.js');
const { resolveVisibilityOfRelation } = await import('../src/lib/visibility-index.js');
const { closeFtsEngine } = await import('../src/lib/fts-client.js');

const fts = await import('../src/lib/fts-client.js');
(fts as any).ftsBulkStore = async (entries: any[]) => ({
  ids: entries.map((entry) => fts.getFtsDocId(entry)),
  failed: 0,
});
(fts as any).ftsDeleteByIds = async (params: { ids: string[] }) => ({
  deleted: params.ids.length,
  failed: 0,
  failedIds: [],
});
(fts as any).closeFtsEngine = async () => {};

after(async () => {
  for (const scope of scopes) await closeFtsEngine(scope);
});

const fromGroup = '移动前组';
const toGroup = '移动后组';
const relation = '可见性文档';

function seed(scope: string, extra: Record<string, unknown>): void {
  resetConfigCache();
  initScope(scope);
  const cachePath = getRelationsCachePath(scope);
  const cache = readJson<any>(cachePath)!;
  cache.groups = {
    [fromGroup]: {
      hot_relations: [{
        id: 'rel_move_vis',
        text: relation,
        score: 0,
        useCount: 1,
        lastUsedTime: null,
        ftsIds: ['fts-move-vis'],
        ftsIndexComplete: true,
        ...extra,
      }],
      keywords: [],
    },
  };
  writeJson(cachePath, cache);
  const kbPath = getLocalKbDir(scope, fromGroup);
  fs.mkdirSync(path.dirname(kbPath), { recursive: true });
  writeJson(kbPath, { [relation]: '# 正文\n\n移动测试' });
}

describe('doc-move 保留生命周期与可见性（#133）', () => {
  it('未收口事件成员：移动后仍绑定事件，hidden override 不丢', async () => {
    const scope = 'move-vis-open';
    const event = await createEvent(scope, { title: '移动保留事件', typeId: 'et_1' });
    seed(scope, {
      lifecycle: 'event',
      eventId: event.id,
      visibilityOverride: 'hidden',
    });

    const result = await moveDocument({ scope, group: fromGroup, relation, targetGroup: toGroup });
    assert.equal(result.ok, true);

    const moved = loadGroupCache(scope, toGroup)?.hot_relations.find((r) => r.text === relation);
    assert.ok(moved, '目标 Group 应有移动后的文档');
    assert.equal(moved?.lifecycle, 'event');
    assert.equal(moved?.eventId, event.id, 'eventId 必须保留');
    assert.equal(moved?.visibilityOverride, 'hidden', 'override 必须保留');
    assert.equal(resolveVisibilityOfRelation(scope, moved).mode, 'hidden');
    assert.equal((moved?.memoryIds ?? []).length, 0, 'hidden 移动后不得留下 dense id');
    assert.equal((moved?.ftsIds ?? []).length, 0, 'hidden 移动后不得留下 FTS id');

    const members = collectMembers(scope, event.id);
    assert.ok(
      members.some((m) => m.group === toGroup && m.name === relation),
      'collectMembers 应能在新 Group 找回该成员',
    );
    assert.equal(
      members.some((m) => m.group === fromGroup && m.name === relation),
      false,
      '旧位置不应残留成员',
    );
  });

  it('temp 文档：移动后保留原 expiresAt / ttlDays，不重置期限', async () => {
    const scope = 'move-vis-temp';
    const expiresAt = Date.now() + 10 * 86_400_000;
    seed(scope, { lifecycle: 'temp', expiresAt, ttlDays: 10 });

    const result = await moveDocument({ scope, group: fromGroup, relation, targetGroup: toGroup });
    assert.equal(result.ok, true);

    const moved = loadGroupCache(scope, toGroup)?.hot_relations.find((r) => r.text === relation);
    assert.ok(moved);
    assert.equal(moved?.lifecycle, 'temp');
    assert.equal(moved?.expiresAt, expiresAt, '到期时间必须原样保留');
    assert.equal(moved?.ttlDays, 10, 'ttlDays 必须原样保留');
  });

  it('已收口事件成员：移动被拒，源位置不动', async () => {
    const scope = 'move-vis-closed';
    const event = await createEvent(scope, { title: '移动拒绝已收口', typeId: 'et_1' });
    await transitionEvent(scope, { event: event.id, stage: '已关闭' });
    seed(scope, { lifecycle: 'event', eventId: event.id });

    await assert.rejects(
      () => moveDocument({ scope, group: fromGroup, relation, targetGroup: toGroup }),
      (err: { code?: string }) => err.code === 'EVENT_CLOSED',
    );

    assert.ok(
      loadGroupCache(scope, fromGroup)?.hot_relations.some((r) => r.text === relation),
      '源位置必须保留',
    );
    assert.equal(
      loadGroupCache(scope, toGroup)?.hot_relations.some((r) => r.text === relation) ?? false,
      false,
      '目标位置不得出现副本',
    );
  });
});
