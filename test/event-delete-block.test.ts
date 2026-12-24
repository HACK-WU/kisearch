/**
 * event-delete-block.test.ts —— 事件删除受限文档转屏蔽与只读库屏蔽豁免（REQ-20261223-001）
 *
 * 运行：env -u NODE_OPTIONS -u BASH_ENV npx jiti test/event-delete-block.test.ts
 *
 * 隔离说明：独立 mkdtemp dataDir + 独立 config.json（不 import test-config.ts，不碰项目 kb/ 或用户配置），
 * vectorDir 指向隔离空目录（无向量服务、无真实 memoryIds 种子时按 no-dense-ids 跳过，离线快速稳定）。
 *
 * 覆盖：
 *   ① 计划层判定与指纹：显式 override=hidden 门控、isImported / 已屏蔽条件、阶段型不转 block、summary 恒等式、planHash
 *   ② 执行层转屏蔽：blockedAt + 保留 override='hidden' + 清事件字段、不进回收站、幂等、跨事件引用告警、参考文档 block
 *   ③ moveToTrash 进站失败兜底与 docAction（wiki 不豁免 D2=B、trash 保持 block）
 *   ④ 只读策略登记表与写锁：EXEMPT/BLOCKED、只读库事件仍禁删、视图门禁
 *   ⑤ HTTP 端到端：/api/doc/block 与 /governance/docs/unblock 在 manual / datasource 只读库放行、反向锁仍 409
 *   ⑥ MCP 工具入口：ki_doc_block 只读放行与写锁视图门禁、ki_event_delete 回执 hint 与计数
 */

import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import type { AddressInfo } from 'node:net';

import type { Relation } from '../src/lib/scoring.js';
import type { DeletionPlanItem } from '../src/lib/events/deletion-plan.js';

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ki-event-block-'));
const dataDir = path.join(tmpRoot, 'data');
const cfgPath = path.join(tmpRoot, 'config.json');

const writableScope = 'evb-writable';
const manualRoScope = 'evb-manual-ro';
const dsRoScope = 'evb-ds-ro';
const crossRefRoScope = 'evb-cross-ref-ro';
const GROUP = '专题记忆/事件转屏蔽测试';

function writeConfig(extra: Record<string, unknown> = {}): void {
  fs.writeFileSync(cfgPath, JSON.stringify({
    dataDir,
    backupDir: path.join(tmpRoot, 'backup'),
    vectorDir: path.join(tmpRoot, 'vector'),
    scopeMode: 'default',
    scopes: {
      [writableScope]: {},
      [manualRoScope]: {},
      [dsRoScope]: {},
      [crossRefRoScope]: {},
    },
    scopeReadonly: [manualRoScope, crossRefRoScope],
    ...extra,
  }, null, 2), 'utf-8');
  fs.writeFileSync(path.join(tmpRoot, 'views.json'), JSON.stringify({
    version: 1,
    views: { teamview: { members: [manualRoScope] } },
    updatedAt: new Date().toISOString(),
  }, null, 2), 'utf-8');
  configMod?.resetConfigCache();
}

function makeDatasource(scope: string): void {
  const dir = path.join(dataDir, scope);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'datasource.json'),
    JSON.stringify({ version: 3, scope, type: 'directory', dir: tmpRoot }),
    'utf-8',
  );
  configMod?.resetConfigCache();
}

let configMod: typeof import('../src/lib/config.js');
let storeMod: typeof import('../src/lib/store.js');
let scopeMod: typeof import('../src/lib/scope.js');
let groupCacheMod: typeof import('../src/lib/group-cache.js');
let typeMod: typeof import('../src/lib/events/type-service.js');
let eventService: typeof import('../src/lib/events/event-service.js');
let refsService: typeof import('../src/lib/events/refs-service.js');
let deletionPlanMod: typeof import('../src/lib/events/deletion-plan.js');
let visMod: typeof import('../src/lib/visibility-index.js');
let trashStore: typeof import('../src/lib/trash-store.js');
let policyMod: typeof import('../src/lib/scope-policy.js');
let lockMod: typeof import('../src/lib/scope-write-lock.js');
let mcpHttpMod: typeof import('../src/lib/mcp-http-api.js');
let docBlockToolMod: typeof import('../src/lib/mcp-tools/doc-block.js');
let eventDeleteToolMod: typeof import('../src/lib/mcp-tools/event-delete.js');

let server: http.Server | undefined;
let base = '';

function seedDoc(scope: string, name: string, extra: Partial<Relation> = {}): Relation {
  const rel: Relation = {
    id: `rel_${Math.random().toString(36).slice(2, 9)}`,
    text: name,
    score: 0,
    useCount: 0,
    lastUsedTime: null,
    isImported: false,
    ...extra,
  };
  const doc = groupCacheMod.loadGroupCache(scope, GROUP)
    ?? { version: 1, scope, hot_relations: [], keywords: [], updatedAt: null };
  doc.hot_relations = doc.hot_relations.filter((r) => r.text !== name);
  doc.hot_relations.push(rel);
  groupCacheMod.writeGroupCache(scope, GROUP, doc);

  const kbPath = scopeMod.getLocalKbDir(scope, GROUP);
  fs.mkdirSync(path.dirname(kbPath), { recursive: true });
  const kb = storeMod.readJson<Record<string, string>>(kbPath) ?? {};
  kb[name] = `# ${name}\n正文内容 ${name}`;
  storeMod.writeJson(kbPath, kb);
  return rel;
}

function findRel(scope: string, name: string): Relation | undefined {
  return groupCacheMod.loadGroupCache(scope, GROUP)?.hot_relations.find((r) => r.text === name);
}

function clearLocalKbBody(scope: string, name: string): void {
  const kbPath = scopeMod.getLocalKbDir(scope, GROUP);
  const kb = storeMod.readJson<Record<string, string>>(kbPath) ?? {};
  kb[name] = '';
  storeMod.writeJson(kbPath, kb);
}

function terminalStageKey(scope: string, typeId = 'et_1'): string {
  const type = typeMod.listTypes(scope).find((t) => t.id === typeId)!;
  return type.stages[type.stages.length - 1]!.key;
}

async function closeEvent(scope: string, eventId: string): Promise<void> {
  await eventService.transitionEvent(scope, { event: eventId, stage: terminalStageKey(scope) });
}

async function makeClosedImportedHiddenEvent(
  title: string,
  name: string,
  visibilitySource: 'override' | 'event-stage' = 'override',
): Promise<{ eventId: string; docName: string }> {
  const doc = seedDoc(writableScope, name);
  const created = await eventService.createEvent(writableScope, {
    title,
    typeId: 'et_1',
    docs: [{ group: GROUP, name: doc.text, ...(visibilitySource === 'override' ? { visibility: 'hidden' as const } : {}) }],
  });
  if (visibilitySource === 'event-stage') {
    const firstStage = typeMod.listTypes(writableScope)[0]!.stages[0]!;
    assert.equal(firstStage.visibility, 'hidden', '测试前提：内置 et_1 首阶段应为 hidden');
  }
  // 数据源同步覆盖：置 isImported=true，保留 lifecycle/eventId/visibilityOverride
  const cache = groupCacheMod.loadGroupCache(writableScope, GROUP)!;
  const rel = cache.hot_relations.find((r) => r.text === name)!;
  rel.isImported = true;
  groupCacheMod.writeGroupCache(writableScope, GROUP, cache);
  await closeEvent(writableScope, created.id);
  return { eventId: created.id, docName: doc.text };
}

async function postJson(p: string, body: Record<string, unknown>): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await fetch(`${base}${p}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() as Record<string, unknown> };
}

type ToolResult = { isError?: boolean; content: Array<{ type: string; text: string }> };
type ToolHandler = (args: Record<string, unknown>) => Promise<ToolResult>;

function makeFakeMcpServer(): {
  server: unknown;
  handlers: Record<string, ToolHandler>;
  descriptions: Record<string, string>;
} {
  const handlers: Record<string, ToolHandler> = {};
  const descriptions: Record<string, string> = {};
  return {
    handlers,
    descriptions,
    server: {
      tool(name: string, desc: string, _schema: unknown, cb: ToolHandler) {
        descriptions[name] = desc;
        handlers[name] = cb;
      },
    },
  };
}

before(async () => {
  process.env.KI_CONFIG_PATH = cfgPath;
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(path.join(tmpRoot, 'backup'), { recursive: true });
  fs.mkdirSync(path.join(tmpRoot, 'vector'), { recursive: true });
  writeConfig();

  configMod = await import('../src/lib/config.js');
  configMod.resetConfigCache();
  storeMod = await import('../src/lib/store.js');
  scopeMod = await import('../src/lib/scope.js');
  groupCacheMod = await import('../src/lib/group-cache.js');
  typeMod = await import('../src/lib/events/type-service.js');
  eventService = await import('../src/lib/events/event-service.js');
  refsService = await import('../src/lib/events/refs-service.js');
  deletionPlanMod = await import('../src/lib/events/deletion-plan.js');
  visMod = await import('../src/lib/visibility-index.js');
  trashStore = await import('../src/lib/trash-store.js');
  policyMod = await import('../src/lib/scope-policy.js');
  lockMod = await import('../src/lib/scope-write-lock.js');
  mcpHttpMod = await import('../src/lib/mcp-http-api.js');
  docBlockToolMod = await import('../src/lib/mcp-tools/doc-block.js');
  eventDeleteToolMod = await import('../src/lib/mcp-tools/event-delete.js');

  for (const s of [writableScope, manualRoScope, dsRoScope, crossRefRoScope]) {
    storeMod.initScope(s);
  }
  makeDatasource(dsRoScope);
  configMod.resetConfigCache();

  server = http.createServer((req, res) => {
    void mcpHttpMod.handleApiRequest(req, res, new URL(req.url ?? '/', 'http://127.0.0.1'), {
      authEnabled: false,
      localAdmin: true,
    });
  });
  await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', () => resolve()));
  const { port } = server.address() as AddressInfo;
  base = `http://127.0.0.1:${port}`;
});

after(async () => {
  if (server) {
    const s = server;
    await new Promise<void>((resolve) => {
      s.close(() => resolve());
      s.closeAllConnections?.();
    });
  }
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

describe('① 计划层判定与指纹（REQ-01）', () => {
  it('唯一门控：仅显式 override=hidden 且（isImported 或已屏蔽）判 block；其余不产出 block', async () => {
    const s = writableScope;
    const { eventId } = await makeClosedImportedHiddenEvent('计划门控主事件', '门控-托管显式hidden');
    const plan = deletionPlanMod.planEventDeletion(s, eventId);
    const item = plan.members.find((i) => i.name === '门控-托管显式hidden')!;
    assert.equal(item.action, 'block');
    assert.equal(item.visibilitySource, 'override');
    assert.equal(plan.summary.block, 1);
    assert.equal(
      plan.summary.retain + plan.summary.trash + plan.summary.unlink + plan.summary.block,
      plan.members.length + plan.refs.length,
    );
    const preview = await eventService.deleteEvent(s, { event: eventId, dryRun: true });
    assert.equal(preview.affected.blocked, preview.plan.summary.block);
    assert.equal(preview.affected.docs, 0);

    // 对照组：同库新事件里放 3 类成员验证不误判
    const dFull = seedDoc(s, '门控-显式可检索');
    const dStageImp = seedDoc(s, '门控-阶段hidden托管');
    const dNormalHidden = seedDoc(s, '门控-普通显式hidden');
    const type = typeMod.listTypes(s).find((t) => t.id === 'et_1')!;
    const hiddenStage = type.stages[0]!;
    assert.equal(hiddenStage.visibility, 'hidden');
    const mixed = await eventService.createEvent(s, {
      title: '计划门控对照事件',
      typeId: 'et_1',
      stageKey: hiddenStage.key,
      docs: [
        { group: GROUP, name: dFull.text, visibility: 'searchable' },
        { group: GROUP, name: dStageImp.text },
        { group: GROUP, name: dNormalHidden.text, visibility: 'hidden' },
      ],
    });
    const cache = groupCacheMod.loadGroupCache(s, GROUP)!;
    const rStage = cache.hot_relations.find((r) => r.text === dStageImp.text)!;
    assert.equal(rStage.visibilityOverride, undefined, '跟随阶段成员不应有 override');
    rStage.isImported = true;
    groupCacheMod.writeGroupCache(s, GROUP, cache);
    await closeEvent(s, mixed.id);

    const mPlan = deletionPlanMod.planEventDeletion(s, mixed.id);
    const byName = (n: string): DeletionPlanItem => mPlan.members.find((i) => i.name === n)!;
    assert.equal(byName(dFull.text).action, 'retain', '显式可检索仍 retain');
    assert.equal(byName(dStageImp.text).action, 'retain', '阶段型 hidden + isImported 不自动转 block');
    assert.equal(byName(dStageImp.text).visibilitySource, 'event-stage');
    assert.equal(byName(dNormalHidden.text).action, 'trash', '普通非 isImported 显式 hidden 在 auto 计划层仍 trash');
    assert.equal(mPlan.summary.block, 0, '对照组无 block 项');
  });

  it('已带 blockedAt 的显式 hidden 托管成员计划判 block 并标「已处于屏蔽」', async () => {
    const { eventId, docName } = await makeClosedImportedHiddenEvent('已屏蔽计划', '计划-已屏蔽');
    // 已收口事件不能直接改文档 override，但它是 isImported 且原 override='hidden'；直接补写 blockedAt 模拟已屏蔽状态
    const cache = groupCacheMod.loadGroupCache(writableScope, GROUP)!;
    const rel = cache.hot_relations.find((r) => r.text === docName)!;
    rel.blockedAt = 1700000000000;
    rel.blockedReason = '先前已人工屏蔽';
    groupCacheMod.writeGroupCache(writableScope, GROUP, cache);

    const plan = deletionPlanMod.planEventDeletion(writableScope, eventId);
    const item = plan.members.find((i) => i.name === docName)!;
    assert.equal(item.action, 'block');
    assert.ok(item.reason.includes('已处于屏蔽'));

    const out = await eventService.deleteEvent(writableScope, { event: eventId });
    assert.equal(out.affected.blocked, 1);
    const after = findRel(writableScope, docName)!;
    assert.equal(after.blockedAt, 1700000000000, '原 blockedAt 时间戳不被刷新');
    assert.equal(after.blockedReason, '先前已人工屏蔽', '已有屏蔽原因不被覆盖');
  });

  it('跨库参考文档 unlink 不动只读源库文档字段（H-01 维持现状）', async () => {
    const crossDoc = seedDoc(crossRefRoScope, '跨库-只读参考文档', {
      visibilityOverride: 'hidden',
      blockedAt: undefined,
    });
    const created = await eventService.createEvent(writableScope, { title: '跨库引用事件', typeId: 'et_1' });
    await refsService.addRefs(writableScope, created.id, {
      docs: [{ sourceScope: crossRefRoScope, group: GROUP, name: crossDoc.text }],
      addedBy: 'manual',
    });
    await closeEvent(writableScope, created.id);

    const plan = deletionPlanMod.planEventDeletion(writableScope, created.id);
    const refItem = plan.refs.find((i) => i.name === crossDoc.text)!;
    assert.equal(refItem.action, 'unlink');
    assert.equal(refItem.scope, crossRefRoScope);

    const out = await eventService.deleteEvent(writableScope, { event: created.id });
    assert.equal(out.affected.unlinked, 1);
    const still = findRel(crossRefRoScope, crossDoc.text)!;
    assert.equal(still.visibilityOverride, 'hidden', '原 hidden 保持');
    assert.equal(still.blockedAt, undefined, '不升级为 blockedAt 黑名单');
  });
});

describe('② 执行层转屏蔽与不变量（REQ-02、NEG-01/05/06）', () => {
  it('isImported 显式 hidden 转 block：字段完整、不进回收站、planHash 自洽、预览真删一致', async () => {
    const { eventId, docName } = await makeClosedImportedHiddenEvent('转屏蔽执行主测', '执行-托管显式hidden');
    // 模拟已有残留 dense ids（验证强摘路径不会因未清 override 而报错；无向量服务时 ids 不存在应安全跳过或入 skipped）
    const preview = await eventService.deleteEvent(writableScope, { event: eventId, dryRun: true });
    assert.equal(preview.plan.summary.block, 1);
    assert.equal(preview.affected.blocked, 1);
    const planItemPreview = preview.plan.members.find((i) => i.name === docName)!;
    assert.equal(planItemPreview.action, 'block');
    assert.ok(planItemPreview.reason.includes('转屏蔽'));

    const out = await eventService.deleteEvent(writableScope, {
      event: eventId,
      planHash: preview.plan.planHash,
    });
    assert.equal(out.affected.blocked, 1);
    assert.equal(out.affected.retained, 0);
    assert.equal(out.affected.trashed, 0);
    assert.equal(out.affected.docs, out.affected.retained + out.affected.trashed + out.affected.blocked);
    assert.equal(out.plan.planHash, preview.plan.planHash, '无运行期降级时预览与真删 planHash 一致');

    const rel = findRel(writableScope, docName)!;
    assert.equal(rel.lifecycle, undefined);
    assert.equal(rel.eventId, undefined);
    assert.equal(rel.expiresAt, undefined);
    assert.equal(rel.visibilityOverride, 'hidden', '硬不变量：必须保留 override=hidden');
    assert.equal(typeof rel.blockedAt, 'number');
    assert.ok(rel.blockedReason?.includes('事件 #'));
    assert.equal(visMod.resolveVisibilityOfRelation(writableScope, rel).mode, 'hidden');
    assert.equal(trashStore.listTrash(writableScope).items.some((t) => t.name === docName), false, '不搬回收站');
    assert.equal(eventService.listEvents(writableScope, { status: 'all', limit: 100 }).items.some((e) => e.id === eventId), false, '事件本身已删除');

    // 计划快照未被运行期改写：planHash 仍可复算一致
    assert.equal(deletionPlanMod.computeDeletionPlanHash(out.plan), out.plan.planHash);
  });

  it('本事件上传参考文档（createdByEvent=true）若变 isImported 且显式 hidden → 转 block', async () => {
    const doc = seedDoc(writableScope, '参考-上传变托管');
    const created = await eventService.createEvent(writableScope, { title: '参考转屏蔽事件', typeId: 'et_1' });
    await refsService.addRefs(writableScope, created.id, {
      docs: [{ group: GROUP, name: doc.text }],
      addedBy: 'manual',
      createdByEvent: true,
    });
    // 上传参考文档生命周期为 wiki，要让它带显式 override='hidden'，通过行内改档不可用于 refs，
    // 模拟上传时带 visibilityOverride 落库字段（import.ts 对 isDatasourceDocument=false 会写该字段）
    const cache = groupCacheMod.loadGroupCache(writableScope, GROUP)!;
    const rel = cache.hot_relations.find((r) => r.text === doc.text)!;
    rel.visibilityOverride = 'hidden';
    rel.isImported = true;
    groupCacheMod.writeGroupCache(writableScope, GROUP, cache);
    await closeEvent(writableScope, created.id);

    const preview = await eventService.deleteEvent(writableScope, { event: created.id, dryRun: true });
    const refPlan = preview.plan.refs.find((i) => i.name === doc.text)!;
    assert.equal(refPlan.action, 'block');

    const out = await eventService.deleteEvent(writableScope, { event: created.id });
    assert.equal(out.affected.blocked, 1);
    const after = findRel(writableScope, doc.text)!;
    assert.equal(typeof after.blockedAt, 'number');
    assert.equal(after.visibilityOverride, 'hidden');
    assert.equal(trashStore.listTrash(writableScope).items.some((t) => t.name === doc.text), false);
  });

  it('跨事件引用告警（NEG-01）：转屏蔽文档被其他事件引用时预览与真删 warnings 均提示按名读被拒', async () => {
    const { eventId, docName } = await makeClosedImportedHiddenEvent('跨事件引用源事件', '跨事件-托管显式hidden');
    const other = await eventService.createEvent(writableScope, { title: '引用方未收口事件', typeId: 'et_1' });
    await refsService.addRefs(writableScope, other.id, {
      docs: [{ group: GROUP, name: docName }],
      addedBy: 'manual',
    });

    const preview = await eventService.deleteEvent(writableScope, { event: eventId, dryRun: true });
    assert.ok(preview.plan.warnings.some((w) => w.includes('其他事件引用') && w.includes('按名读取')), `warnings: ${preview.plan.warnings.join('|')}`);

    const out = await eventService.deleteEvent(writableScope, { event: eventId });
    assert.ok(out.plan.warnings.some((w) => w.includes('其他事件引用')));

    // 转 blockedAt 后，其他未引用过它的事件也不能再把它加为参考文档（黑名单收敛）
    const third = await eventService.createEvent(writableScope, { title: '第三引用方事件', typeId: 'et_1' });
    await assert.rejects(
      () => refsService.addRefs(writableScope, third.id, {
        docs: [{ group: GROUP, name: docName }],
        addedBy: 'manual',
      }),
      (err: unknown) => (err as { code?: string }).code === 'REF_DOC_NOT_SEARCHABLE',
    );
  });
});

describe('③ 进站失败兜底与 docAction（REQ-04，D2=B）', () => {
  it('moveToTrash 进站失败：显式 override=hidden 降级转屏蔽，不补回 full，item.action 不被改写', async () => {
    const doc = seedDoc(writableScope, '进站失败-显式hidden');
    const created = await eventService.createEvent(writableScope, {
      title: '进站失败事件',
      typeId: 'et_1',
      docs: [{ group: GROUP, name: doc.text, visibility: 'hidden' }],
    });
    await closeEvent(writableScope, created.id);
    // 清空本地 KB 正文使 moveToTrash 返回 TRASH_CONTENT_MISSING（ok=false）
    clearLocalKbBody(writableScope, doc.text);

    const out = await eventService.deleteEvent(writableScope, { event: created.id, docAction: 'auto' });
    const planItem = out.plan.members.find((i) => i.name === doc.text)!;
    assert.equal(planItem.action, 'trash', '计划快照 action 保持原 trash 不改写');
    assert.equal(planItem.executedAction, 'block', '实际执行落点回显 block');
    assert.ok(planItem.reason.includes('运行期降级'));
    assert.equal(deletionPlanMod.computeDeletionPlanHash(out.plan), out.plan.planHash, 'planHash 与 plan 自洽');
    assert.equal(out.affected.blocked, 1);
    assert.equal(out.affected.trashed, 0);
    assert.ok(out.affected.failed >= 1);

    const rel = findRel(writableScope, doc.text)!;
    assert.equal(rel.visibilityOverride, 'hidden');
    assert.equal(typeof rel.blockedAt, 'number');
    assert.equal(rel.lifecycle, undefined);
    assert.equal(visMod.resolveVisibilityOfRelation(writableScope, rel).mode, 'hidden');
    assert.equal(trashStore.listTrash(writableScope).items.some((t) => t.name === doc.text), false);
  });

  it('docAction=wiki（D2=B）：原生 trash 的普通显式 hidden 也转 block；非显式门控仍 retain', async () => {
    const dHidden = seedDoc(writableScope, 'wiki强制-显式hidden');
    const dSearch = seedDoc(writableScope, 'wiki强制-可检索');
    const dStageOnly = seedDoc(writableScope, 'wiki强制-仅阶段无override');
    const type = typeMod.listTypes(writableScope).find((t) => t.id === 'et_1')!;
    const hiddenStage = type.stages.find((st) => st.visibility === 'hidden')!;
    const created = await eventService.createEvent(writableScope, {
      title: 'wiki强制覆盖D2B',
      typeId: 'et_1',
      stageKey: hiddenStage.key,
      docs: [
        { group: GROUP, name: dHidden.text, visibility: 'hidden' },
        { group: GROUP, name: dSearch.text, visibility: 'searchable' },
        { group: GROUP, name: dStageOnly.text },
      ],
    });
    await closeEvent(writableScope, created.id);

    const preview = await eventService.deleteEvent(writableScope, {
      event: created.id, docAction: 'wiki', dryRun: true,
    });
    const pByName = (n: string): DeletionPlanItem => preview.plan.members.find((i) => i.name === n)!;
    assert.equal(pByName(dHidden.text).action, 'block', '预览计划即显示显式 hidden 转 block');
    assert.equal(pByName(dSearch.text).action, 'retain');
    assert.equal(pByName(dStageOnly.text).action, 'retain', '阶段型 hidden 非显式 override，wiki 下仍按普通保留');
    assert.equal(preview.plan.summary.block, 1);

    const out = await eventService.deleteEvent(writableScope, {
      event: created.id, docAction: 'wiki', planHash: preview.plan.planHash,
    });
    assert.equal(out.affected.blocked, 1);
    assert.equal(out.affected.retained, 2);
    const hRel = findRel(writableScope, dHidden.text)!;
    assert.equal(typeof hRel.blockedAt, 'number');
    assert.equal(hRel.visibilityOverride, 'hidden');
    const sRel = findRel(writableScope, dSearch.text)!;
    assert.equal(sRel.blockedAt, undefined);
    assert.equal(visMod.resolveVisibilityOfRelation(writableScope, sRel).mode, 'full');
  });

  it('docAction=trash：计划 block 项保持 block 不进站；普通阶段 hidden 仍 trash', async () => {
    const { eventId, docName } = await makeClosedImportedHiddenEvent('trash覆盖保block', 'trash强制-托管显式hidden');
    const stageNormal = seedDoc(writableScope, 'trash强制-阶段hidden');
    // 往已收口事件不能加成员，故单独建事件对比阶段型 trash 行为
    const other = await eventService.createEvent(writableScope, {
      title: 'trash阶段对照', typeId: 'et_1', docs: [{ group: GROUP, name: stageNormal.text }],
    });
    await closeEvent(writableScope, other.id);
    const otherOut = await eventService.deleteEvent(writableScope, { event: other.id, docAction: 'trash' });
    assert.equal(otherOut.affected.trashed, 1);

    const out = await eventService.deleteEvent(writableScope, { event: eventId, docAction: 'trash' });
    assert.equal(out.affected.blocked, 1);
    assert.equal(out.affected.trashed, 0);
    const rel = findRel(writableScope, docName)!;
    assert.equal(typeof rel.blockedAt, 'number');
    assert.equal(rel.visibilityOverride, 'hidden');
  });

  it('docAction=wiki 强制改写动作后同步重算跨事件 warnings（无 trash 残留、有 block 提示）', async () => {
    const doc = seedDoc(writableScope, 'wiki改写-告警重算');
    const created = await eventService.createEvent(writableScope, {
      title: 'wiki告警源事件',
      typeId: 'et_1',
      docs: [{ group: GROUP, name: doc.text, visibility: 'hidden' }],
    });
    // 被另一个未收口事件引用为参考文档
    const other = await eventService.createEvent(writableScope, { title: 'wiki告警引用方', typeId: 'et_1' });
    await refsService.addRefs(writableScope, other.id, { docs: [{ group: GROUP, name: doc.text }], addedBy: 'manual' });
    await closeEvent(writableScope, created.id);

    const autoPreview = await eventService.deleteEvent(writableScope, { event: created.id, docAction: 'auto', dryRun: true });
    assert.ok(autoPreview.plan.warnings.some((w) => w.includes('文档已不存在')), 'auto 原生 trash 告警存在');

    const wikiPreview = await eventService.deleteEvent(writableScope, { event: created.id, docAction: 'wiki', dryRun: true });
    assert.equal(wikiPreview.plan.members[0].action, 'block');
    assert.ok(wikiPreview.plan.warnings.some((w) => w.includes('按名读取')), `改写后应有 block 告警：${wikiPreview.plan.warnings.join('|')}`);
    assert.ok(!wikiPreview.plan.warnings.some((w) => w.includes('文档已不存在')), `改写后不得残留 trash 告警：${wikiPreview.plan.warnings.join('|')}`);
  });
});

describe('④ 只读策略登记表与写锁（REQ-03、拍板 1=C、NEG-04）', () => {
  it('op 登记表：doc-block / doc-unblock 为 exempt，event-delete / store 仍为 block', () => {
    assert.equal(policyMod.describeOperationPolicy('doc-block'), 'exempt');
    assert.equal(policyMod.describeOperationPolicy('doc-unblock'), 'exempt');
    assert.equal(policyMod.describeOperationPolicy('event-delete'), 'block');
    assert.equal(policyMod.describeOperationPolicy('store'), 'block');

    assert.doesNotThrow(() => policyMod.assertOperationWritable(manualRoScope, 'doc-block'));
    assert.doesNotThrow(() => policyMod.assertOperationWritable(manualRoScope, 'doc-unblock'));
    assert.doesNotThrow(() => policyMod.assertOperationWritable(dsRoScope, 'doc-block'));
    assert.doesNotThrow(() => policyMod.assertOperationWritable(dsRoScope, 'doc-unblock'));
    assert.throws(
      () => policyMod.assertOperationWritable(manualRoScope, 'event-delete'),
      (err: unknown) => (err as { code?: string }).code === 'SCOPE_READONLY',
    );
  });

  it('只读库内事件本身仍禁删（含 dryRun 预览）；写锁内 doc-block 放行、视图门禁仍拦', async () => {
    assert.equal(configMod.isScopeReadonly(configMod.loadConfig(), manualRoScope), true);
    assert.equal(configMod.isScopeReadonly(configMod.loadConfig(), dsRoScope), true);

    await assert.rejects(
      () => eventService.deleteEvent(manualRoScope, { event: 'evt_none', dryRun: true }),
      (err: unknown) => (err as { code?: string }).code === 'SCOPE_READONLY',
    );

    await lockMod.withScopeWriteLock(manualRoScope, 'doc-block', async () => 'ok');
    await assert.rejects(
      () => lockMod.withScopeWriteLock('teamview', 'doc-block', async () => 'never'),
      (err: unknown) => (err as { code?: string }).code === 'VIEW_NOT_WRITABLE',
    );
    await assert.rejects(
      () => lockMod.withScopeWriteLock('teamview', 'doc-unblock', async () => 'never'),
      (err: unknown) => (err as { code?: string }).code === 'VIEW_NOT_WRITABLE',
    );
  });
});

describe('⑤ HTTP 端到端：只读库屏蔽与人工解除（REQ-03、D1=A、NEG-04）', () => {
  it('manual 只读库 POST /api/doc/block → 200 成功，再 POST /governance/docs/unblock → 200 解除', async () => {
    const doc = seedDoc(manualRoScope, 'HTTP-手动只读屏蔽');
    const b1 = await postJson('/api/doc/block', {
      scope: manualRoScope, group: GROUP, relation: doc.text, reason: '只读库屏蔽测试',
    });
    assert.equal(b1.status, 200, JSON.stringify(b1.body));
    assert.equal(b1.body.ok, true);
    const r1 = findRel(manualRoScope, doc.text)!;
    assert.equal(typeof r1.blockedAt, 'number');
    assert.equal(r1.blockedReason, '只读库屏蔽测试');

    const u1 = await postJson('/api/governance/docs/unblock', {
      scope: manualRoScope, group: GROUP, name: doc.text,
    });
    assert.equal(u1.status, 200, JSON.stringify(u1.body));
    assert.equal(u1.body.ok, true);
    const r2 = findRel(manualRoScope, doc.text)!;
    assert.equal(r2.blockedAt, undefined, '解除后 blockedAt 清除');
    assert.equal(r2.blockedReason, undefined, '解除后 blockedReason 清除');
    assert.equal(r2.visibilityOverride, undefined, '解除后 override 清除恢复可检索');
  });

  it('datasource 派生只读库 POST /api/doc/block → 200 成功；解除亦成功', async () => {
    const doc = seedDoc(dsRoScope, 'HTTP-数据源只读屏蔽');
    const b1 = await postJson('/api/doc/block', {
      scope: dsRoScope, group: GROUP, relation: doc.text,
    });
    assert.equal(b1.status, 200, JSON.stringify(b1.body));
    assert.equal(b1.body.ok, true);
    assert.equal(typeof findRel(dsRoScope, doc.text)!.blockedAt, 'number');

    const u1 = await postJson('/api/governance/docs/unblock', {
      scope: dsRoScope, group: GROUP, relation: doc.text,
    });
    assert.equal(u1.status, 200, JSON.stringify(u1.body));
    assert.equal(findRel(dsRoScope, doc.text)!.blockedAt, undefined);
  });

  it('反向锁：只读库建事件仍 409 SCOPE_READONLY；视图名屏蔽仍被拒；黑名单文档同名重写报 DOC_BLOCKED', async () => {
    process.env.KI_DAEMON_CLIENT = '0';
    const ev = await postJson('/api/governance/events', {
      scope: manualRoScope, title: '只读库应拒建', typeId: 'et_1',
    });
    assert.equal(ev.status, 409, JSON.stringify(ev.body));
    assert.equal(ev.body.code, 'SCOPE_READONLY');

    const v = await postJson('/api/doc/block', {
      scope: 'teamview', group: GROUP, relation: '任意名',
    });
    assert.notEqual(v.status, 200);
    assert.equal(v.body.ok, false);

    // 真实同名重写断言：在可写库先 HTTP 屏蔽一篇，再调同步服务同名覆盖 → 必须返回 DOC_BLOCKED 且不改写内容
    const blockedDoc = seedDoc(writableScope, '同名黑名单占用-真实DOC_BLOCKED');
    const blk = await postJson('/api/doc/block', {
      scope: writableScope, group: GROUP, relation: blockedDoc.text,
    });
    assert.equal(blk.status, 200, JSON.stringify(blk.body));
    const beforeBlockedAt = findRel(writableScope, blockedDoc.text)!.blockedAt;

    const { executeSyncRelation } = await import('../src/sync-relation.js');
    const syncRes = await executeSyncRelation({
      scope: writableScope,
      group: GROUP,
      relation: blockedDoc.text,
      moduleInfo: '这是尝试同名覆盖写入的新正文内容，不应生效',
      vector: false,
    });
    assert.equal(syncRes.ok, false, JSON.stringify(syncRes));
    assert.equal((syncRes as { code?: string }).code, 'DOC_BLOCKED', JSON.stringify(syncRes));
    assert.equal(findRel(writableScope, blockedDoc.text)!.blockedAt, beforeBlockedAt, '屏蔽时间戳未被同名写入覆盖');
  });
});

describe('⑥ MCP 工具入口（REQ-03、REQ-06）', () => {
  it('ki_doc_block MCP 回调在只读库执行成功，传视图名被拦截', async () => {
    const fake = makeFakeMcpServer();
    docBlockToolMod.registerDocBlockTool(fake.server as unknown as import('@modelcontextprotocol/sdk/server/mcp.js').McpServer);
    const cb = fake.handlers['ki_doc_block']!;
    assert.ok(fake.descriptions['ki_doc_block'].includes('只读知识库也可屏蔽'));

    const doc = seedDoc(manualRoScope, 'MCP-只读屏蔽');
    const r = await cb({ scope: manualRoScope, docs: [{ group: GROUP, name: doc.text }], reason: 'MCP 只读屏蔽' });
    const payload = JSON.parse(r.content[0].text) as { ok: boolean; results: Array<{ status: string }> };
    assert.equal(payload.ok, true, JSON.stringify(payload));
    assert.equal(payload.results[0].status, 'blocked');
    assert.equal(typeof findRel(manualRoScope, doc.text)!.blockedAt, 'number');

    const rv = await cb({ scope: 'teamview', docs: [{ group: GROUP, name: doc.text }] });
    assert.equal(rv.isError, true, '视图名调 ki_doc_block 必须被写锁内视图门禁拒绝');
  });

  it('ki_event_delete MCP 回调：dry_run 与真删 hint 均含转屏蔽计数与黑名单说明', async () => {
    const { eventId } = await makeClosedImportedHiddenEvent('MCP事件删除', 'MCP-转屏蔽文档');
    const fake = makeFakeMcpServer();
    eventDeleteToolMod.registerEventDeleteTool(fake.server as unknown as import('@modelcontextprotocol/sdk/server/mcp.js').McpServer);
    const cb = fake.handlers['ki_event_delete']!;
    assert.ok(fake.descriptions['ki_event_delete'].includes('转屏蔽'));

    const dry = await cb({ scope: writableScope, event: eventId, dry_run: true });
    const dp = JSON.parse(dry.content[0].text) as {
      ok: boolean; plan: { summary: { block: number }; planHash: string }; hint: string;
    };
    assert.equal(dp.ok, true);
    assert.equal(dp.plan.summary.block, 1);
    assert.ok(dp.hint.includes('转屏蔽 1 篇'), dp.hint);
    assert.ok(dp.hint.includes('黑名单'), dp.hint);

    const real = await cb({ scope: writableScope, event: eventId, plan_hash: dp.plan.planHash });
    const rp = JSON.parse(real.content[0].text) as {
      ok: boolean; affected: { blocked: number }; hint: string;
    };
    assert.equal(rp.ok, true);
    assert.equal(rp.affected.blocked, 1);
    assert.ok(rp.hint.includes('转屏蔽'), rp.hint);
  });
});

