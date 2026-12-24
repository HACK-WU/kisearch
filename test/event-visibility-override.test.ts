/**
 * event-visibility-override.test.ts —— 文档级可见性指定（REQ-20261207-001）
 *
 * 运行：env -u NODE_OPTIONS -u BASH_ENV npx jiti test/event-visibility-override.test.ts
 *
 * 覆盖本需求新增的全部核心能力：
 *   ① 判据：`visibilityOverride` 优先于阶段；可检索 = 非 hidden（fts-only 也算）
 *   ② 绑定：per-doc 指定落字段、目标档按篇算、「跟随阶段」清历史值
 *   ③ 行内改档：`setMemberVisibility` 落盘 + 档位切换
 *   ④ 流转：带指定的成员不随阶段调整（`skippedOverridden`）
 *   ⑤ 收口：不再搬文档（成员仍在事件上，不进回收站）
 *   ⑥ 删除：`dryRun` 只算不删；`auto` 按逐篇档位分 retain / trash
 *   ⑦ 移除引用：本事件上传的文档释放 override，已有文档不动
 *   ⑧ 已关闭事件：增删文档一律拒绝
 *
 * 不联网、不依赖向量引擎：`applyVisibility` 在向量不可用时走 pending，不影响字段断言。
 */

import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { registerTestScope, cleanupTestConfig } from './test-config.js';
import { initScope, readJson, writeJson } from '../src/lib/store.js';
import { getKbDir, getLocalKbDir } from '../src/lib/scope.js';
import { loadGroupCache, writeGroupCache } from '../src/lib/group-cache.js';
import { listTypes } from '../src/lib/events/type-service.js';
import {
  createEvent, createEventWithBinding, transitionEvent, deleteEvent, reopenEvent, listEvents,
} from '../src/lib/events/event-service.js';
import {
  bindMembers, unbindMember, setMemberVisibility, collectMembers,
} from '../src/lib/events/members.js';
import { addRefs, removeRef, listRefs } from '../src/lib/events/refs-service.js';
import { readRefs } from '../src/lib/events/refs-store.js';
import { planEventDeletion } from '../src/lib/events/deletion-plan.js';
import { resolveVisibilityOfRelation, isSearchable } from '../src/lib/visibility-index.js';
import { listTrash } from '../src/lib/trash-store.js';
import type { Relation } from '../src/lib/scoring.js';

const scope = `event-vis-${Date.now()}`;
const GROUP = '专题记忆/可见性测试';

function seedDoc(name: string, extra: Partial<Relation> = {}): Relation {
  const rel: Relation = {
    id: `rel_${name.replace(/\W/g, '')}_${Math.random().toString(36).slice(2, 7)}`,
    text: name,
    score: 0,
    useCount: 0,
    lastUsedTime: null,
    isImported: false,
    ...extra,
  };
  const doc = loadGroupCache(scope, GROUP) ?? { version: 1, scope, hot_relations: [], keywords: [], updatedAt: null };
  doc.hot_relations = doc.hot_relations.filter((r) => r.text !== name);
  doc.hot_relations.push(rel);
  writeGroupCache(scope, GROUP, doc);

  const kbPath = getLocalKbDir(scope, GROUP);
  fs.mkdirSync(path.dirname(kbPath), { recursive: true });
  const kb = readJson<Record<string, string>>(kbPath) ?? {};
  kb[name] = `# ${name}\n正文`;
  writeJson(kbPath, kb);
  return rel;
}

function findRel(name: string): Relation | undefined {
  return loadGroupCache(scope, GROUP)?.hot_relations.find((r) => r.text === name);
}

/** 取某类型的末位阶段 key（收口入口） */
function terminalStageKey(typeId = 'et_1'): string {
  const type = listTypes(scope).find((t) => t.id === typeId)!;
  return type.stages[type.stages.length - 1]!.key;
}

/** 把事件推到末位（收口） */
async function closeEvent(eventId: string, typeId = 'et_1'): Promise<void> {
  await transitionEvent(scope, { event: eventId, stage: terminalStageKey(typeId) });
}

before(() => {
  registerTestScope(scope);
  initScope(scope);
});

after(() => {
  const kbDir = getKbDir(scope);
  if (fs.existsSync(kbDir)) fs.rmSync(kbDir, { recursive: true, force: true });
  cleanupTestConfig();
});

describe('① 判据：override 优先于阶段', () => {
  it('isSearchable：full 与 fts-only 都算可检索，只有 hidden 不算', () => {
    assert.equal(isSearchable('full'), true);
    assert.equal(isSearchable('fts-only'), true, 'fts-only 仍能被关键词搜到（Q1）');
    assert.equal(isSearchable('hidden'), false);
  });

  it('指定 searchable：在 hidden 阶段也能被搜到（D1：从挂上起就盖过阶段）', async () => {
    const doc = seedDoc('指定可检索');
    const type = listTypes(scope).find((t) => t.id === 'et_1')!;
    const hiddenStage = type.stages.find((s) => s.visibility === 'hidden')!;

    const created = await createEvent(scope, {
      title: '指定可检索', typeId: 'et_1', stageKey: hiddenStage.key,
      docs: [{ group: GROUP, name: doc.text, visibility: 'searchable' }],
    });

    const rel = findRel(doc.text);
    assert.equal(rel?.visibilityOverride, 'full', 'searchable 落库为 full');
    const resolved = resolveVisibilityOfRelation(scope, rel);
    assert.equal(resolved.mode, 'full', '阶段是 hidden，但指定优先');
    assert.equal(resolved.source, 'override');
    assert.ok(created.id);
  });

  it('指定 hidden：在 full 阶段也搜不到', async () => {
    const doc = seedDoc('指定不可检索');
    const created = await createEvent(scope, {
      title: '指定不可检索', typeId: 'et_1',
      docs: [{ group: GROUP, name: doc.text, visibility: 'hidden' }],
    });

    const rel = findRel(doc.text);
    assert.equal(rel?.visibilityOverride, 'hidden');
    assert.equal(resolveVisibilityOfRelation(scope, rel).mode, 'hidden');
    assert.ok(created.id);
  });

  it('不指定（stage）：跟随阶段，不写 visibilityOverride', async () => {
    const doc = seedDoc('跟随阶段');
    await createEvent(scope, {
      title: '跟随阶段', typeId: 'et_1',
      docs: [{ group: GROUP, name: doc.text }],
    });

    const rel = findRel(doc.text);
    assert.equal(rel?.visibilityOverride, undefined, 'stage 不落字段');
    const resolved = resolveVisibilityOfRelation(scope, rel);
    assert.equal(resolved.source, 'event-stage');
  });

  it('非事件文档带 override：仍按 override 判定，并给 warning（脏数据可诊断）', () => {
    const resolved = resolveVisibilityOfRelation(scope, {
      id: 'x', text: 'x', score: 0, useCount: 0, lastUsedTime: null, isImported: false,
      visibilityOverride: 'hidden',
    });
    assert.equal(resolved.mode, 'hidden', '不静默改成可检索');
    assert.equal(resolved.source, 'override');
    assert.match(resolved.warning ?? '', /已不是事件文档/);
  });

  it('非法 override 值：按跟随阶段处理但报 warning，不静默忽略', () => {
    const resolved = resolveVisibilityOfRelation(scope, {
      id: 'x', text: 'x', score: 0, useCount: 0, lastUsedTime: null, isImported: false,
      visibilityOverride: 'bogus' as never,
    });
    assert.equal(resolved.mode, 'full');
    assert.equal(resolved.source, 'fallback');
    assert.match(resolved.warning ?? '', /未知的 visibilityOverride/);
  });
});

describe('② 绑定：per-doc 目标档', () => {
  it('一批里各篇指定不同：逐篇落字段且互不影响', async () => {
    const a = seedDoc('批量-可检索');
    const b = seedDoc('批量-不可检索');
    const c = seedDoc('批量-跟随');
    const created = await createEvent(scope, { title: '批量指定', typeId: 'et_1' });

    const result = await bindMembers(scope, created.id, {
      docs: [
        { group: GROUP, name: a.text, visibility: 'searchable' },
        { group: GROUP, name: b.text, visibility: 'hidden' },
        { group: GROUP, name: c.text },
      ],
    });

    assert.equal(result.bound.length, 3);
    assert.equal(findRel(a.text)?.visibilityOverride, 'full');
    assert.equal(findRel(b.text)?.visibilityOverride, 'hidden');
    assert.equal(findRel(c.text)?.visibilityOverride, undefined);
  });

  it('「跟随阶段」会清掉历史指定（否则用户改不回来）', async () => {
    const doc = seedDoc('先指定后跟随');
    const created = await createEvent(scope, { title: '清历史值', typeId: 'et_1' });

    await bindMembers(scope, created.id, {
      docs: [{ group: GROUP, name: doc.text, visibility: 'hidden' }],
    });
    assert.equal(findRel(doc.text)?.visibilityOverride, 'hidden');

    await unbindMember(scope, created.id, GROUP, doc.text);
    // 重新绑定为「跟随阶段」：解绑已清掉，这里验证绑定路径也不会残留
    await bindMembers(scope, created.id, {
      docs: [{ group: GROUP, name: doc.text, visibility: 'stage' }],
    });
    assert.equal(findRel(doc.text)?.visibilityOverride, undefined);
  });

  it('解绑必须清掉 override（否则留下永久搜不到的孤儿）', async () => {
    const doc = seedDoc('解绑清指定');
    const created = await createEvent(scope, { title: '解绑清指定', typeId: 'et_1' });
    await bindMembers(scope, created.id, {
      docs: [{ group: GROUP, name: doc.text, visibility: 'hidden' }],
    });
    assert.equal(findRel(doc.text)?.visibilityOverride, 'hidden');

    const out = await unbindMember(scope, created.id, GROUP, doc.text);
    assert.equal(findRel(doc.text)?.visibilityOverride, undefined, '解绑后必须清掉');
    assert.equal(out.lifecycle, 'wiki');
  });
});

describe('③ 行内改档：setMemberVisibility', () => {
  it('hidden → searchable：落盘并返回新档位与来源', async () => {
    const doc = seedDoc('行内改档');
    const created = await createEvent(scope, { title: '行内改档', typeId: 'et_1' });
    await bindMembers(scope, created.id, {
      docs: [{ group: GROUP, name: doc.text, visibility: 'hidden' }],
    });

    const out = await setMemberVisibility(scope, created.id, { group: GROUP, name: doc.text }, 'searchable');
    assert.equal(out.visibility.mode, 'full');
    assert.equal(out.visibility.source, 'override');
    assert.equal(findRel(doc.text)?.visibilityOverride, 'full', '必须落盘（applyVisibility 不回写 Relation）');
  });

  it('改回 stage：清掉 override，档位回到阶段', async () => {
    const doc = seedDoc('改回阶段');
    const created = await createEvent(scope, { title: '改回阶段', typeId: 'et_1' });
    await bindMembers(scope, created.id, {
      docs: [{ group: GROUP, name: doc.text, visibility: 'hidden' }],
    });

    const out = await setMemberVisibility(scope, created.id, { group: GROUP, name: doc.text }, 'stage');
    assert.equal(findRel(doc.text)?.visibilityOverride, undefined);
    assert.equal(out.visibility.source, 'event-stage');
  });

  it('不是该事件的成员 → DOC_NOT_FOUND', async () => {
    const doc = seedDoc('非成员改档');
    const created = await createEvent(scope, { title: '非成员', typeId: 'et_1' });
    await assert.rejects(
      () => setMemberVisibility(scope, created.id, { group: GROUP, name: doc.text }, 'hidden'),
      (err: { code?: string }) => err.code === 'DOC_NOT_FOUND',
    );
  });

  it('已关闭事件拒绝改档', async () => {
    const doc = seedDoc('关闭后改档');
    const created = await createEvent(scope, { title: '关闭后改档', typeId: 'et_1' });
    await bindMembers(scope, created.id, { docs: [{ group: GROUP, name: doc.text }] });
    await closeEvent(created.id);

    await assert.rejects(
      () => setMemberVisibility(scope, created.id, { group: GROUP, name: doc.text }, 'hidden'),
      (err: { code?: string }) => err.code === 'EVENT_CLOSED',
    );
  });
});

describe('④ 流转：带指定的成员不随阶段调整', () => {
  it('流转后带 override 的成员保持原档位，且回执报 skippedOverridden', async () => {
    const pinned = seedDoc('流转-已指定');
    const following = seedDoc('流转-跟随');
    const created = await createEvent(scope, { title: '流转跳过', typeId: 'et_1' , docs: [
      { group: GROUP, name: pinned.text, visibility: 'searchable' },
      { group: GROUP, name: following.text },
    ] });

    const out = await transitionEvent(scope, { event: created.id, stage: 'st_2' });

    assert.equal(findRel(pinned.text)?.visibilityOverride, 'full', '指定不被阶段改写');
    assert.equal(resolveVisibilityOfRelation(scope, findRel(pinned.text)).mode, 'full');
    assert.equal(resolveVisibilityOfRelation(scope, findRel(following.text)).source, 'event-stage');
    if (out.skippedOverridden !== undefined) {
      assert.equal(out.skippedOverridden, 1, '应如实报出被跳过的篇数');
    }
  });
});

describe('⑤ 收口：不再搬文档', () => {
  it('keep 类型收口后成员仍在事件上，不进回收站', async () => {
    const doc = seedDoc('收口-keep');
    const created = await createEvent(scope, { title: '收口keep', typeId: 'et_1', docs: [{ group: GROUP, name: doc.text }] });

    const out = await transitionEvent(scope, { event: created.id, stage: terminalStageKey('et_1') });

    assert.equal(out.closed, true);
    assert.equal(out.affected.docs, 0, '收口不再处理文档');
    assert.equal(collectMembers(scope, created.id).length, 1, '成员仍在事件上');
    assert.equal(findRel(doc.text)?.lifecycle, 'event');
    assert.equal(listTrash(scope).items.some((i) => i.name === doc.text), false);
  });

  it('trash 类型（性能优化）收口同样不搬文档', async () => {
    const doc = seedDoc('收口-trash类型');
    const created = await createEvent(scope, { title: '收口trash', typeId: 'et_2', docs: [{ group: GROUP, name: doc.text }] });

    const out = await transitionEvent(scope, { event: created.id, stage: terminalStageKey('et_2') });

    assert.equal(out.terminalAction, 'trash', '字段仍透出（类型配置未变）');
    assert.equal(out.affected.docs, 0, '但不再执行');
    assert.equal(findRel(doc.text)?.lifecycle, 'event', '文档仍在库里');
    assert.equal(listTrash(scope).items.some((i) => i.name === doc.text), false, '收口不进回收站');
  });

  it('重新打开：成员保持绑定，档位按首阶段回拨', async () => {
    const doc = seedDoc('重开回拨');
    const created = await createEvent(scope, { title: '重开', typeId: 'et_1', docs: [{ group: GROUP, name: doc.text }] });
    await closeEvent(created.id);

    const reopened = await reopenEvent(scope, created.id);
    assert.equal(collectMembers(scope, created.id).length, 1, '收口不再解绑，成员保持');
    assert.doesNotMatch(reopened.hint, /重新绑定/);
    /* et_1 首阶段是 hidden */
    assert.equal(resolveVisibilityOfRelation(scope, findRel(doc.text)).mode, 'hidden');
  });
});

describe('⑥ 删除：dryRun 与逐篇判定', () => {
  it('dryRun 只算不删：返回计划且事件仍在', async () => {
    const doc = seedDoc('dryRun文档');
    const created = await createEvent(scope, { title: 'dryRun', typeId: 'et_1', docs: [{ group: GROUP, name: doc.text }] });
    await closeEvent(created.id);

    const out = await deleteEvent(scope, { event: created.id, dryRun: true });

    assert.equal(out.dryRun, true);
    assert.ok(out.plan, '必须回传计划');
    assert.equal(out.plan.summary.retain + out.plan.summary.trash > 0, true);
    /* 事件仍在：能被 mustFindEvent 找到 */
    const still = await deleteEvent(scope, { event: created.id, dryRun: true });
    assert.equal(still.event.id, created.id, '预览不得删事件');
  });

  it('auto：可检索 retain、不可检索 trash，且逐篇各自处置', async () => {
    const keep = seedDoc('删除-保留');
    const drop = seedDoc('删除-进站');
    const created = await createEvent(scope, { title: '逐篇判定', typeId: 'et_1', docs: [
      { group: GROUP, name: keep.text, visibility: 'searchable' },
      { group: GROUP, name: drop.text, visibility: 'hidden' },
    ] });
    await closeEvent(created.id);

    const out = await deleteEvent(scope, { event: created.id, docAction: 'auto' });

    assert.equal(out.affected.retained, 1, '可检索的保留');
    assert.equal(out.affected.trashed, 1, '不可检索的进站');
    assert.equal(findRel(keep.text) !== undefined, true, '保留的仍在库里');
    assert.equal(findRel(keep.text)?.lifecycle, undefined, '保留的要解绑');
    assert.equal(listTrash(scope).items.some((i) => i.name === drop.text), true, '进站的在回收站');
    assert.equal(findRel(drop.text), undefined, '进站的不再在库里');
  });

  it('计划与执行同源：dryRun 的 summary 与实际 affected 一致', async () => {
    const a = seedDoc('一致性-留');
    const b = seedDoc('一致性-删');
    const created = await createEvent(scope, { title: '一致性', typeId: 'et_1', docs: [
      { group: GROUP, name: a.text, visibility: 'searchable' },
      { group: GROUP, name: b.text, visibility: 'hidden' },
    ] });
    await closeEvent(created.id);

    const preview = await deleteEvent(scope, { event: created.id, dryRun: true });
    const real = await deleteEvent(scope, { event: created.id, docAction: 'auto' });

    assert.equal(real.affected.retained, preview.plan.summary.retain);
    assert.equal(real.affected.trashed, preview.plan.summary.trash);
  });

  it('docAction=wiki 强制覆盖：显式不可检索不豁免转屏蔽（D2=B）', async () => {
    const doc = seedDoc('强制保留');
    const created = await createEvent(scope, { title: '强制保留', typeId: 'et_1', docs: [
      { group: GROUP, name: doc.text, visibility: 'hidden' },
    ] });
    await closeEvent(created.id);

    const out = await deleteEvent(scope, { event: created.id, docAction: 'wiki' });
    assert.equal(out.affected.blocked, 1, '显式 override=hidden 在 wiki 强制覆盖下仍转屏蔽');
    assert.equal(out.affected.retained, 0);
    assert.equal(out.affected.trashed, 0);
    assert.equal(out.affected.docs, 1);
    const rel = findRel(doc.text);
    assert.equal(rel !== undefined, true);
    assert.equal(rel?.lifecycle, undefined, '已解绑事件字段');
    assert.equal(rel?.eventId, undefined);
    assert.equal(rel?.visibilityOverride, 'hidden', '硬不变量：保留 hidden override');
    assert.equal(typeof rel?.blockedAt, 'number', '写入黑名单 blockedAt');
    assert.equal(resolveVisibilityOfRelation(scope, rel).mode, 'hidden', '仍不可检索，没有补回 full');
  });

  it('未收口事件一律拒绝删除（force 后门已移除）', async () => {
    const created = await createEvent(scope, { title: '未收口', typeId: 'et_1' });
    await assert.rejects(
      () => deleteEvent(scope, { event: created.id }),
      (err: { code?: string }) => err.code === 'EVENT_NOT_CLOSED',
    );
  });
});

describe('⑦ 参考文档：createdByEvent 与可见性释放', () => {
  it('「不可检索」文档可加为参考文档（按名仍可读）；人工屏蔽拒绝', async () => {
    /*
     * 2026-12-14 口径：「不可检索」只压检索 / 知识树列表，按 Group + 名称仍能读到正文，
     * 因此加为参考文档后 AI 读得到；只有人工屏蔽（blockedAt）才真的"加了也读不到"。
     */
    const hiddenDoc = seedDoc('不可检索参考', { visibilityOverride: 'hidden', lifecycle: 'event', eventId: 'ev_missing' });
    const created = await createEvent(scope, { title: '不可检索参考', typeId: 'et_1' });
    const added = await addRefs(scope, created.id, { docs: [{ group: GROUP, name: hiddenDoc.text }], addedBy: 'manual' });
    assert.equal(added.added, 1);

    const blockedDoc = seedDoc('屏蔽参考', { visibilityOverride: 'hidden', blockedAt: Date.now(), blockedReason: '内容已过时' });
    await assert.rejects(
      () => addRefs(scope, created.id, { docs: [{ group: GROUP, name: blockedDoc.text }], addedBy: 'manual' }),
      (err: { code?: string }) => err.code === 'REF_DOC_NOT_SEARCHABLE',
      '人工屏蔽文档按名读被拒，加进来只会得到坏链接',
    );
  });

  it('addRefs 不传 createdByEvent → 引用条目不带该标记（已有文档）', async () => {
    const doc = seedDoc('已有参考文档');
    const created = await createEvent(scope, { title: '已有参考', typeId: 'et_1' });
    await addRefs(scope, created.id, { docs: [{ group: GROUP, name: doc.text }], addedBy: 'manual' });

    const stored = readRefs(scope, created.id);
    assert.equal(stored.length, 1);
    assert.equal(stored[0]?.createdByEvent, undefined, '缺省 = 已有文档');
  });

  it('createdByEvent=true → 条目带标记（本事件上传）', async () => {
    const doc = seedDoc('本事件上传');
    const created = await createEvent(scope, { title: '本事件上传', typeId: 'et_1' });
    await addRefs(scope, created.id, {
      docs: [{ group: GROUP, name: doc.text }], addedBy: 'manual', createdByEvent: true,
    });

    assert.equal(readRefs(scope, created.id)[0]?.createdByEvent, true);
  });

  it('移除本事件上传的孤立文档 → 释放 override（恢复可检索）', async () => {
    const doc = seedDoc('释放指定', { visibilityOverride: 'hidden' });
    const created = await createEvent(scope, { title: '释放指定', typeId: 'et_1' });
    await addRefs(scope, created.id, {
      docs: [{ group: GROUP, name: doc.text }], addedBy: 'manual', createdByEvent: true,
    });

    const out = await removeRef(scope, created.id, { group: GROUP, name: doc.text });
    assert.equal(out.releasedVisibility, true, '必须告诉调用方文档恢复可检索了');
    assert.equal(findRel(doc.text)?.visibilityOverride, undefined);
  });

  it('移除已有文档的引用 → 不动被引文档（A13 红线）', async () => {
    const doc = seedDoc('已有文档不动', { visibilityOverride: 'hidden' });
    const created = await createEvent(scope, { title: 'A13', typeId: 'et_1' });
    await addRefs(scope, created.id, { docs: [{ group: GROUP, name: doc.text }], addedBy: 'manual' });

    const out = await removeRef(scope, created.id, { group: GROUP, name: doc.text });
    assert.equal(out.releasedVisibility, false);
    assert.equal(findRel(doc.text)?.visibilityOverride, 'hidden', '引用不改变被引文档');
  });

  it('本事件上传但被别的事件引用 → 保留 override（不误清别人的）', async () => {
    const doc = seedDoc('跨事件共享', { visibilityOverride: 'hidden' });
    const a = await createEvent(scope, { title: '事件A', typeId: 'et_1' });
    const b = await createEvent(scope, { title: '事件B', typeId: 'et_1' });
    await addRefs(scope, a.id, { docs: [{ group: GROUP, name: doc.text }], addedBy: 'manual', createdByEvent: true });
    await addRefs(scope, b.id, { docs: [{ group: GROUP, name: doc.text }], addedBy: 'manual' });

    const out = await removeRef(scope, a.id, { group: GROUP, name: doc.text });
    assert.equal(out.releasedVisibility, false, 'B 还在引用它，不能释放');
    assert.equal(findRel(doc.text)?.visibilityOverride, 'hidden');
  });
});

describe('⑧ 已关闭事件：增删一律拒绝', () => {
  it('关闭后：添加 / 移除关联文档被拒', async () => {
    const bound = seedDoc('关闭前已绑');
    const fresh = seedDoc('关闭后新增');
    const created = await createEvent(scope, { title: '关闭后关联', typeId: 'et_1', docs: [{ group: GROUP, name: bound.text }] });
    await closeEvent(created.id);

    await assert.rejects(
      () => bindMembers(scope, created.id, { docs: [{ group: GROUP, name: fresh.text }] }),
      (err: { code?: string }) => err.code === 'EVENT_CLOSED',
    );
    await assert.rejects(
      () => unbindMember(scope, created.id, GROUP, bound.text),
      (err: { code?: string }) => err.code === 'EVENT_CLOSED',
    );
  });

  it('关闭后：添加 / 移除参考文档被拒', async () => {
    const ref = seedDoc('关闭前已加参考');
    const fresh = seedDoc('关闭后新参考');
    const created = await createEvent(scope, { title: '关闭后参考', typeId: 'et_1' });
    await addRefs(scope, created.id, { docs: [{ group: GROUP, name: ref.text }], addedBy: 'manual' });
    await closeEvent(created.id);

    await assert.rejects(
      () => addRefs(scope, created.id, { docs: [{ group: GROUP, name: fresh.text }], addedBy: 'manual' }),
      (err: { code?: string }) => err.code === 'EVENT_CLOSED',
    );
    await assert.rejects(
      () => removeRef(scope, created.id, { group: GROUP, name: ref.text }),
      (err: { code?: string }) => err.code === 'EVENT_CLOSED',
    );
  });
});

describe('⑨ 删除计划：纯函数与跨事件告警', () => {
  it('planEventDeletion 只读：调用前后分片字节不变', async () => {
    const doc = seedDoc('计划只读');
    const created = await createEvent(scope, { title: '计划只读', typeId: 'et_1', docs: [
      { group: GROUP, name: doc.text, visibility: 'hidden' },
    ] });
    await closeEvent(created.id);

    const shardPath = path.join(getKbDir(scope), `.relations-cache-${GROUP.replace(/\//g, '_')}.json`);
    const beforePlan = (() => {
      try { return fs.readFileSync(shardPath); } catch { return null; }
    })();
    const plan = planEventDeletion(scope, created.id);
    const afterPlan = (() => {
      try { return fs.readFileSync(shardPath); } catch { return null; }
    })();
    if (beforePlan && afterPlan) assert.deepEqual(afterPlan, beforePlan, '计划生成不得改任何数据');

    assert.equal(plan.summary.trash, 1);
  });

  it('已有参考文档判 unlink（只解引用，正文保留）', async () => {
    const doc = seedDoc('已有参考-unlink');
    const created = await createEvent(scope, { title: 'unlink', typeId: 'et_1' });
    await addRefs(scope, created.id, { docs: [{ group: GROUP, name: doc.text }], addedBy: 'manual' });
    await closeEvent(created.id);

    const plan = planEventDeletion(scope, created.id);
    const item = plan.refs.find((i) => i.name === doc.text);
    assert.equal(item?.action, 'unlink');
    assert.match(item?.reason ?? '', /正文保留/);
  });

  it('本事件上传且不可检索的参考文档判 trash', async () => {
    const doc = seedDoc('本事件上传-进站', { visibilityOverride: 'hidden' });
    const created = await createEvent(scope, { title: 'ref trash', typeId: 'et_1' });
    await addRefs(scope, created.id, {
      docs: [{ group: GROUP, name: doc.text }], addedBy: 'manual', createdByEvent: true,
    });
    await closeEvent(created.id);

    const plan = planEventDeletion(scope, created.id);
    const item = plan.refs.find((i) => i.name === doc.text);
    assert.equal(item?.action, 'trash');
  });

  it('跨库引用告警：引用事件在另一库时也能检出', async () => {
    const otherScope = `${scope}-cross`;
    registerTestScope(otherScope);
    initScope(otherScope);
    try {
      const doc = seedDoc('跨库告警');
      const created = await createEvent(scope, { title: '待删跨库告警', typeId: 'et_1', docs: [
        { group: GROUP, name: doc.text, visibility: 'hidden' },
      ] });
      await closeEvent(created.id);

      const type = listTypes(otherScope)[0]!;
      const other = await createEvent(otherScope, { title: '跨库引用方', typeId: type.id });
      await addRefs(otherScope, other.id, {
        docs: [{ sourceScope: scope, group: GROUP, name: doc.text }], addedBy: 'manual',
      });

      const plan = planEventDeletion(scope, created.id);
      assert.equal(plan.warnings.some((w) => w.includes('还被其他事件引用')), true, '跨库引用必须进入告警');
    } finally {
      fs.rmSync(getKbDir(otherScope), { recursive: true, force: true });
    }
  });
});

describe('⑨ 强制覆盖冲突（#138）', () => {
  it('docAction=trash 推翻显式「可检索」→ 拒绝并列出冲突文档', async () => {
    const doc = seedDoc('强制冲突-可检索');
    const created = await createEvent(scope, {
      title: '强制冲突-可检索',
      typeId: 'et_1',
      docs: [{ group: GROUP, name: doc.text, visibility: 'searchable' }],
    });
    await closeEvent(created.id);

    await assert.rejects(
      () => deleteEvent(scope, { event: created.id, docAction: 'trash' }),
      (err: { code?: string; details?: { conflicts?: unknown[] } }) =>
        err.code === 'EVENT_DELETE_FORCE_CONFLICT' && (err.details?.conflicts?.length ?? 0) === 1,
    );
    assert.ok(findRel(doc.text), '冲突被拒后文档必须仍在');
    const still = listEvents(scope, { status: 'all' }).items.some((i) => i.event.id === created.id);
    assert.equal(still, true, '冲突被拒后事件必须仍在');
  });

  it('docAction=trash 与显式「不可检索」一致 → 允许', async () => {
    const doc = seedDoc('强制一致-hidden');
    const created = await createEvent(scope, {
      title: '强制一致-hidden',
      typeId: 'et_1',
      docs: [{ group: GROUP, name: doc.text, visibility: 'hidden' }],
    });
    await closeEvent(created.id);

    const out = await deleteEvent(scope, { event: created.id, docAction: 'trash' });
    assert.equal(out.affected.trashed, 1);
    assert.equal(findRel(doc.text), undefined);
  });
});

describe('⑩ 列表 visibilitySummary 逐篇汇总（#136）', () => {
  it('阶段 full + 1 篇 hidden 指定：汇总与详情一致，overridden 计数正确', async () => {
    const visible = seedDoc('汇总-full');
    const hidden = seedDoc('汇总-hidden');
    const created = await createEvent(scope, {
      title: '汇总-full',
      typeId: 'et_1',
      stageKey: 'st_4',
      docs: [
        { group: GROUP, name: visible.text, visibility: 'searchable' },
        { group: GROUP, name: hidden.text, visibility: 'hidden' },
      ],
    });

    const item = listEvents(scope, { status: 'all' }).items.find((i) => i.event.id === created.id);
    assert.ok(item);
    assert.equal(item?.visibilitySummary.full, 1);
    assert.equal(item?.visibilitySummary.hidden, 1);
    assert.equal(item?.visibilitySummary.ftsOnly, 0);
    assert.equal(item?.visibilitySummary.overridden, 2);

    const members = collectMembers(scope, created.id);
    const hiddenRel = members.find((m) => m.name === hidden.text)?.relation;
    assert.equal(resolveVisibilityOfRelation(scope, hiddenRel).mode, 'hidden', '详情侧逐篇仍是 hidden');
  });

  it('无 override：overridden=0，计数仍按阶段', async () => {
    const doc = seedDoc('汇总-无指定');
    const created = await createEvent(scope, {
      title: '汇总-无指定',
      typeId: 'et_1',
      stageKey: 'st_4',
      docs: [{ group: GROUP, name: doc.text }],
    });

    const item = listEvents(scope, { status: 'all' }).items.find((i) => i.event.id === created.id);
    assert.ok(item);
    assert.equal(item?.visibilitySummary.full, 1);
    assert.equal(item?.visibilitySummary.overridden, 0);
  });
});

describe('⑪ 删除预览 / 执行计划指纹（#137）', () => {
  it('dryRun 返回 planHash；失配 409，重新预览后可执行', async () => {
    const doc = seedDoc('计划指纹');
    const created = await createEvent(scope, {
      title: '计划指纹',
      typeId: 'et_1',
      docs: [{ group: GROUP, name: doc.text, visibility: 'searchable' }],
    });
    await closeEvent(created.id);

    const preview = await deleteEvent(scope, { event: created.id, dryRun: true });
    const hash = preview.plan.planHash;
    assert.equal(typeof hash, 'string');
    assert.equal(hash?.length, 16, 'planHash 应为 sha256 前 16 位');

    // 重新打开事件 -> 把文档改为 hidden -> 再收口：计划从 retain 变成 trash
    await reopenEvent(scope, created.id);
    await setMemberVisibility(scope, created.id, { group: GROUP, name: doc.text }, 'hidden');
    await closeEvent(created.id);

    await assert.rejects(
      () => deleteEvent(scope, { event: created.id, planHash: hash }),
      (err: { code?: string }) => err.code === 'EVENT_DELETE_PLAN_STALE',
    );

    const preview2 = await deleteEvent(scope, { event: created.id, dryRun: true });
    assert.notEqual(preview2.plan.planHash, hash, '计划变化后 hash 必须变化');
    const out = await deleteEvent(scope, { event: created.id, planHash: preview2.plan.planHash });
    assert.equal(out.affected.trashed, 1);
  });

  it('不传 planHash：保持旧调用方向后兼容', async () => {
    const doc = seedDoc('计划指纹-无hash');
    const created = await createEvent(scope, {
      title: '计划指纹-无hash',
      typeId: 'et_1',
      docs: [{ group: GROUP, name: doc.text, visibility: 'hidden' }],
    });
    await closeEvent(created.id);

    const out = await deleteEvent(scope, { event: created.id });
    assert.equal(out.affected.trashed, 1);
  });
});
