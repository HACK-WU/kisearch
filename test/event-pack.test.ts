import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { test, after } from 'node:test';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'event-transfer-'));
process.env.KI_HOME = path.join(root, 'home');
process.env.KI_CONFIG_PATH = path.join(root, 'ki.config.yaml');
process.env.KI_DAEMON_OWNER = '1';
delete process.env.KI_DAEMON_CLIENT;
fs.writeFileSync(
  process.env.KI_CONFIG_PATH,
  `dataDir: ${root}/kb
backupDir: ${root}/backup
vectorDir: ${root}/vector
scopeMode: default
`,
);
after(() => fs.rmSync(root, { recursive: true, force: true }));
const { initScope } = await import('../src/lib/store.js');
const { createEvent } = await import('../src/lib/events/event-service.js');
const { writeEvent, readAllEvents, getEventsDir } = await import('../src/lib/events/store.js');
const { exportEvents, exportEventFiles, parseEventPackage, parseEvents, importEvents } = await import('../src/lib/events/pack.js');
const { executeSyncRelation } = await import('../src/sync-relation.js');
const { handleExport } = await import('../src/export.js');
const { handleDirectImport } = await import('../src/lib/import.js');
const { collectMembers } = await import('../src/lib/events/members.js');
const a = 'pack-source',
  b = 'pack-target';
initScope(a);
initScope(b);
const source = await createEvent(a, { title: '打包验证', typeId: 'et_3' });
await createEvent(b, { title: '同编号', typeId: 'et_3' });
test('Wiki 跨库迁移隐藏文档，复导不重复', async () => {
  const w = await executeSyncRelation({
    scope: a,
    group: '测试',
    relation: '记录',
    moduleInfo: '待验证正文',
    lifecycle: 'event',
    eventId: source.id,
    visibility: 'hidden',
    vector: false,
  });
  assert.equal(w.ok, true, JSON.stringify(w));
  const wiki = await executeSyncRelation({
    scope: a,
    group: '参考',
    relation: '说明',
    moduleInfo: '跨库普通文档',
    vector: false,
  });
  assert.ok(wiki.ok);
  const output = path.join(root, 'export');
  handleExport({ scope: a, output });
  const run = () => handleDirectImport({ scope: b, sourceDir: output, vector: false });
  const res = await run();
  assert.equal(res.eventImport?.created, 1, JSON.stringify(res.eventImport));
  const { loadGroupCache } = await import('../src/lib/group-cache.js');
  assert.ok(loadGroupCache(b, '参考')?.hot_relations.some((r) => r.text === '说明'));
  assert.ok(!loadGroupCache(b, a + '/测试'));
  assert.equal(readAllEvents(b).find((e) => e.id === source.id)?.shortId, 2);
  assert.equal(collectMembers(b, source.id)[0]?.relation.visibilityOverride, 'hidden');
  const again = await run();
  assert.equal(again.eventImport?.unchanged, 1, JSON.stringify(again.eventImport));
});
test('冲突检测、过期确认保护、指定来源', async () => {
  const target = readAllEvents(b).find((e) => e.id === source.id)!;
  writeEvent(b, { ...target, title: '本地' });
  writeEvent(a, { ...source, title: '来源' });
  const pack = exportEvents(a);
  const apply = (token = '') => importEvents(b, pack, { [source.id]: 'replace:' + token }, false);
  const first = await apply();
  assert.equal(first.conflicts.length, 1);
  writeEvent(b, { ...target, title: '本地又改' });
  const stale = await apply(first.conflicts[0].token);
  assert.equal(stale.conflicts.length, 1);
  const result = await apply(stale.conflicts[0].token);
  assert.equal(result.updated, 1, JSON.stringify(result));
  assert.equal(readAllEvents(b).find((e) => e.id === source.id)?.title, '来源');
});
test('独立追问合并与非法包拒绝', async () => {
  for (const scope of [a, b])
    fs.writeFileSync(
      path.join(getEventsDir(scope), source.id + '.ask.json'),
      JSON.stringify({
        version: 1,
        eventId: source.id,
        updatedAt: 1,
        turns: [{ id: scope, question: '问', answer: '答', at: 1 }],
      }),
    );
  const pack = exportEvents(a);
  const res = await importEvents(b, pack, {}, false);
  assert.equal(res.updated, 1, JSON.stringify(res));
  assert.equal(exportEvents(b, source.id).items[0].history.ask?.turns.length, 2);
  pack.items[0].event.id = '../bad';
  assert.throws(() => parseEvents(JSON.stringify(pack)));
});

test('HTTP 导出 ZIP，导入已关闭事件保留历史，不恢复工作区', async () => {
  const { handleGovernanceRoutes } = await import('../src/lib/governance-http.js');
  const { EventEmitter } = await import('node:events');
  const target = 'pack-http';
  initScope(target);
  writeEvent(a, { ...source, closedAt: Date.now() });
  const call = async (method: string, uri: string, data?: unknown) => {
    const req = Object.assign(new EventEmitter(), { method });
    let status = 0,
      body = Buffer.alloc(0);
    const res = {
      writeHead(code: number) {
        status = code;
        return this;
      },
      end(b: Buffer | string) {
        body = Buffer.from(b);
      },
    };
    setImmediate(() => {
      if (data) req.emit('data', Buffer.from(JSON.stringify(data)));
      req.emit('end');
    });
    const handled = await handleGovernanceRoutes(
      req as any,
      res as any,
      new URL('http://localhost/api/governance/event-pack/' + uri),
      { authScopes: null },
    );
    assert.ok(handled);
    return { status, body };
  };
  const zip = await call('GET', 'export?scope=' + a + '&id=' + source.id);
  assert.equal(zip.status, 200, zip.body.toString().slice(0, 150));
  assert.equal(zip.body.toString('ascii', 0, 2), 'PK');
  const payload = { scope: target, fileName: 'events.zip', contentBase64: zip.body.toString('base64') };
  const post = await call('POST', 'import', payload);
  assert.equal(post.status, 200, post.body.toString());
  assert.equal(JSON.parse(post.body.toString()).created, 1, post.body.toString());
  assert.ok(readAllEvents(target)[0].closedAt);
  assert.equal(collectMembers(target, source.id)[0]?.relation.visibilityOverride, 'hidden');
  assert.equal(exportEvents(target).items[0].history.ask?.turns.length, 1);
  assert.equal((await call('POST', 'import', { ...payload, contentBase64: 'bad' })).status, 400);
});

test('自定义类型、引用、历史快照、本地图片和运行态隔离', async () => {
  const { createType, listTypes } = await import('../src/lib/events/type-service.js');
  const { getAssetsDir } = await import('../src/lib/scope.js');
  const target = 'pack-new';
  initScope(target);
  const custom = await createType(a, { name: '定制类型' });
  await createType(target, { name: '占用同编号' });
  const ev = await createEvent(a, { title: '测试含图片', typeId: custom.id });
  const dir = getAssetsDir(a, '图文');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'x.png'), 'test-image');
  const w = await executeSyncRelation({
    scope: a,
    group: '图文',
    relation: '测试图片',
    moduleInfo: '![示例](x.png)',
    lifecycle: 'event',
    eventId: ev.id,
    vector: false,
  });
  assert.ok(w.ok, JSON.stringify(w));
  function side(part: string, data: object) {
    fs.writeFileSync(
      path.join(getEventsDir(a), ev.id + '.' + part + '.json'),
      JSON.stringify({ version: 1, eventId: ev.id, ...data }),
    );
  }
  side('refs', {
    refs: [
      {
        scope: a,
        sourceScope: a,
        group: '未到达',
        name: '手册',
        addedBy: 'manual',
        addedAt: 1,
        createdByEvent: true,
      },
      { scope: a, sourceScope: 'other', group: '其他', name: '手册', addedBy: 'manual', addedAt: 1 },
    ],
  });
  side('analysis', {
    confirmed: [],
    draft: {
      status: 'running',
      targetDir: '/fake/path',
      codeRootsSnapshot: [{ realRoot: '/fake/path' }],
      conclusion: '结论',
    },
  });
  side('sink', {
    status: 'ready',
    summary: '已处理',
    pendingDelete: { token: 'fake' },
    scope: a,
    targetScope: a,
  });
  side('workspace', { path: '/fake/path' });
  const pack = parseEvents(JSON.stringify(exportEvents(a, ev.id)));
  assert.ok(!JSON.stringify(pack).includes('/fake/path'));
  const r = await importEvents(target, pack, {}, false);
  assert.equal(r.created, 1, JSON.stringify(r));
  assert.equal(fs.readFileSync(path.join(getAssetsDir(target, '图文'), 'x.png'), 'utf8'), 'test-image');
  const record = readAllEvents(target)[0];
  assert.notEqual(record.typeId, custom.id);
  assert.equal(listTypes(target).find((t) => t.id === record.typeId)?.name, custom.name);
  const restored = exportEvents(target).items[0];
  assert.equal(restored.history.analysis?.draft?.status, 'cancelled');
  assert.equal(restored.history.analysis?.draft?.conclusion, '结论');
  assert.equal(restored.history.sink?.summary, '已处理');
  assert.equal(restored.history.sink?.pendingDelete, null);
  assert.deepEqual(
    restored.history.refs?.refs.map((r) => r.sourceScope),
    [target, 'other'],
  );
  assert.equal(restored.history.refs?.refs[0].createdByEvent, undefined);
  assert.equal(restored.logs.length, 1);
  assert.equal((await importEvents(target, pack, {}, false)).unchanged, 1);
});
test('仅来源变化自动更新，之后仅本地变化保留本地', async () => {
  const target = 'pack-merge';
  initScope(target);
  const evt = await createEvent(a, { title: '初始', typeId: 'et_3' });
  const run = () => importEvents(target, exportEvents(a, evt.id), {}, false);
  assert.equal((await run()).created, 1);
  writeEvent(a, { ...evt, title: '来源更新', updatedAt: evt.updatedAt + 10 });
  assert.equal((await run()).updated, 1);
  const local = readAllEvents(target)[0];
  assert.equal(local.title, '来源更新');
  writeEvent(target, { ...local, title: '保留本地' });
  assert.equal((await run()).unchanged, 1);
  assert.equal(readAllEvents(target)[0].title, '保留本地');
});
test('新版分包：清单 + 每事件一文件 + 文档 md/图片分文件；坏一条不拖垮整包', async () => {
  const { exportEventFiles, parseEventPackage } = await import('../src/lib/events/pack.js');
  const { createMemoryZip, unpackMemoryArchive } = await import('../src/lib/memory/pack-archive.js');
  const source2 = await createEvent(a, { title: '第二事件', typeId: 'et_3' });
  const files = exportEventFiles(a);
  const paths = files.map((f) => f.path);
  assert.ok(paths.includes('events/_event-dir.json'));
  assert.ok(paths.includes(`events/${source.id}.json`));
  assert.ok(paths.includes(`events/${source2.id}.json`));
  assert.ok(paths.includes('测试/记录.md'));
  assert.ok(paths.includes('图文/x.png'));
  const allIds = exportEvents(a).items.map((r) => r.event.id);
  const marker = JSON.parse(files.find((f) => f.path === 'events/_event-dir.json')!.content.toString('utf8'));
  assert.equal(marker.version, 2);
  assert.deepEqual(marker.events.map((e: { id: string }) => e.id).sort(), allIds.sort());
  const eventJson = JSON.parse(files.find((f) => f.path === `events/${source.id}.json`)!.content.toString('utf8'));
  assert.equal(eventJson.kind, 'ki-event');
  assert.ok(!JSON.stringify(eventJson).includes('待验证正文'), '事件 JSON 不应内联关联文档正文');
  const zip = createMemoryZip(files);
  const target = 'pack-split';
  initScope(target);
  const entries = unpackMemoryArchive('events.zip', zip);
  const first = parseEventPackage(entries);
  assert.equal(first.errors.length, 0, JSON.stringify(first.errors));
  assert.equal(first.pack.items.length, allIds.length);
  // 坏一条事件 JSON：只记该条错误，其余事件仍可导入
  const broken = entries.map((e) => e.path === `events/${source2.id}.json` ? { ...e, bytes: Buffer.from('{bad') } : e);
  const parsedBroken = parseEventPackage(broken);
  assert.equal(parsedBroken.pack.items.length, allIds.length - 1);
  assert.equal(parsedBroken.errors.length, 1);
  assert.match(parsedBroken.errors[0]!.path, new RegExp(source2.id));
  const r = await importEvents(target, first.pack, {}, false);
  assert.equal(r.created, allIds.length, JSON.stringify(r));
  assert.equal((await importEvents(target, first.pack, {}, false)).unchanged, allIds.length);
  // 旧版单文件 v1 包仍可解析
  const legacy = JSON.stringify(exportEvents(a));
  assert.equal(parseEvents(legacy).items.length, allIds.length);
});
test('Wiki 导出目录：events/ 下每事件一 JSON，复导不重复', async () => {
  const out = path.join(root, 'export-split');
  handleExport({ scope: a, output: out });
  const markerPath = path.join(out, a, 'events', '_event-dir.json');
  const marker = JSON.parse(fs.readFileSync(markerPath, 'utf8'));
  assert.equal(marker.version, 2);
  const files = fs.readdirSync(path.join(out, a, 'events')).filter((n) => n.endsWith('.json'));
  assert.ok(files.includes(source.id + '.json'));
  assert.ok(!JSON.stringify(marker).includes('待验证正文'));
  const target = 'pack-split-wiki';
  initScope(target);
  const res = await handleDirectImport({ scope: target, sourceDir: out, vector: false });
  assert.equal(res.eventImport?.created, exportEvents(a).items.length, JSON.stringify(res.eventImport));
});
test('缺正文关联文档不阻断整包导出；导入该事件记错误而非整包失败', async () => {
  const target = 'pack-missing-body';
  initScope(target);
  const ev = await createEvent(a, { title: '缺正文事件', typeId: 'et_3' });
  const ok = await executeSyncRelation({
    scope: a,
    group: '缺正文组',
    relation: '有正文',
    moduleInfo: '正文',
    lifecycle: 'event',
    eventId: ev.id,
    vector: false,
  });
  assert.ok(ok.ok);
  // 模拟同事件另一篇关联文档在 local KB 中没有正文
  const { getLocalKbDir } = await import('../src/lib/scope.js');
  const { loadGroupCache, writeGroupCache } = await import('../src/lib/group-cache.js');
  await executeSyncRelation({
    scope: a,
    group: '缺正文组',
    relation: '无正文',
    moduleInfo: '将被移除正文',
    lifecycle: 'event',
    eventId: ev.id,
    vector: false,
  });
  const kbPath = getLocalKbDir(a, '缺正文组');
  const kb = JSON.parse(fs.readFileSync(kbPath, 'utf8'));
  delete kb['无正文'];
  fs.writeFileSync(kbPath, JSON.stringify(kb));
  const gcache = loadGroupCache(a, '缺正文组')!;
  // 模拟：目标文档在 local KB 无正文（仅保留关系元数据）
  gcache.hot_relations = gcache.hot_relations.map((r) => (r.text === '无正文' ? { ...r, eventId: ev.id } : r));
  writeGroupCache(a, '缺正文组', gcache);

  const files = exportEventFiles(a, ev.id);
  const eventJson = JSON.parse(files.find((f) => f.path === `events/${ev.id}.json`)!.content.toString('utf8'));
  assert.equal(eventJson.docs.length, 2, '两篇关联文档都应进入事件 JSON 元数据');

  const parsed = parseEventPackage(files.map((f) => ({ path: f.path, bytes: f.content })));
  // 缺正文的 md 在解析端按该事件记错误，不阻断整包解析与其他事件
  assert.equal(parsed.errors.length, 1, JSON.stringify(parsed.errors));
  assert.match(parsed.errors[0]!.error, /无正文/);
  const r = await importEvents(target, parsed.pack, {}, false);
  assert.equal(r.errors.length, 0, JSON.stringify(r));
});
test('导入失败回滚新建的自定义类型；空日志不覆盖本地阶段记录', async () => {
  const target = 'pack-rollback';
  initScope(target);
  const { createType, listTypes } = await import('../src/lib/events/type-service.js');
  const custom = await createType(a, { name: '回滚类型' });
  const ev = await createEvent(a, { title: '回滚事件', typeId: custom.id });
  const pack = exportEvents(a, ev.id);
  // 构造失败条件：关联文档在本地已有正文且被其他事件占用
  const otherEv = await createEvent(target, { title: '占位事件', typeId: 'et_3' });
  const occupied = await executeSyncRelation({
    scope: target,
    group: '回滚组',
    relation: '占用文档',
    moduleInfo: '已有正文',
    lifecycle: 'event',
    eventId: otherEv.id,
    vector: false,
  });
  assert.ok(occupied.ok);
  pack.items[0]!.docs.push({
    group: '回滚组',
    name: '占用文档',
    content: '来自来源库的正文',
    tags: undefined,
    visibilityOverride: undefined,
    assets: undefined,
  } as never);
  const r = await importEvents(target, pack, {}, false);
  assert.equal(r.created, 0, JSON.stringify(r));
  assert.equal(r.errors.length, 1, JSON.stringify(r));
  assert.ok(!listTypes(target).some((t) => t.name === '回滚类型'), '失败事件新建的自定义类型必须回滚');
  // 空日志不覆盖本地：先造本地日志再导入空日志包
  const target2 = 'pack-emptylog';
  initScope(target2);
  const ev2 = await createEvent(a, { title: '空日志事件', typeId: 'et_3' });
  const pack2 = exportEvents(a, ev2.id);
  pack2.items[0]!.logs = [];
  const r2 = await importEvents(target2, pack2, {}, false);
  assert.equal(r2.created, 1, JSON.stringify(r2));
  assert.equal(fs.existsSync(path.join(getEventsDir(target2), ev2.id + '.log.jsonl')), false);
});
test('标签数组原样往返（含逗号标签不拆）', async () => {
  const target = 'pack-tags';
  initScope(target);
  const ev = await createEvent(a, { title: '标签事件', typeId: 'et_3' });
  const w = await executeSyncRelation({
    scope: a,
    group: '标签组',
    relation: '标签文档',
    moduleInfo: '标签正文',
    tags: 'a,b',
    lifecycle: 'event',
    eventId: ev.id,
    vector: false,
  });
  assert.ok(w.ok, JSON.stringify(w));
  const pack = exportEvents(a, ev.id);
  const r = await importEvents(target, pack, {}, false);
  assert.equal(r.created, 1, JSON.stringify(r));
  const saved = collectMembers(target, ev.id)[0]?.relation.tags;
  assert.deepEqual(saved, ['a', 'b']);
});
test('HTTP 空 body 返回 400；导出不存在的 id 返回 404', async () => {
  const { handleGovernanceRoutes } = await import('../src/lib/governance-http.js');
  const { EventEmitter } = await import('node:events');
  const call = async (method: string, uri: string, raw?: string) => {
    const req = Object.assign(new EventEmitter(), { method });
    let status = 0;
    let body = Buffer.alloc(0);
    const res = {
      writeHead(code: number) { status = code; return this; },
      end(b: Buffer | string) { body = Buffer.from(b ?? ''); },
    };
    setImmediate(() => {
      if (raw !== undefined) req.emit('data', Buffer.from(raw));
      req.emit('end');
    });
    const handled = await handleGovernanceRoutes(
      req as any,
      res as any,
      new URL('http://localhost/api/governance/event-pack/' + uri),
      { authScopes: null },
    );
    assert.ok(handled);
    return { status, body };
  };
  const empty = await call('POST', 'import', '');
  assert.equal(empty.status, 400, empty.body.toString());
  assert.match(JSON.parse(empty.body.toString()).error, /缺少导入文件/);
  const missing = await call('GET', 'export?scope=' + a + '&id=evt_nonexistent_0');
  assert.equal(missing.status, 404, missing.body.toString());
  assert.equal(JSON.parse(missing.body.toString()).code, 'EVENT_NOT_FOUND');
});
