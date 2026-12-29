/**
 * memory-context-mapping-ui.test.mjs —— 记忆页「上下文预览 / 本地工作空间 / 导入导出」结构契约（2026-12-25）
 *
 * 锁：
 *  ① 记忆页页内分段：记忆列表 / 上下文预览 / 本地工作空间；AI 资源页不再渲染上下文预览卡，模型配置号位回退 ④；
 *  ② 本地工作空间：映射读取走共享配置、写入走 prompt-config 保存（与 AI 资源页同一份 shared.targetDirs），
 *     手动添加映射弹窗校验走 `planMappingWrite`，无「去 AI 资源管理」按钮；
 *  ③ 导出记忆：确认即产出 zip 下载（`buildMemoryPackFiles` + `createZip`），按钮文案「导出记忆」/「确认」；
 *  ④ 导入记忆：解包 zip/tar.gz + 严格解析，确认后按已有 id 覆盖更新 / 新 id 新建；
 *  ⑤ 纯函数：planMappingWrite 校验与冲突、buildMemoryPackFiles 契约、parseMemoryPack 严格口径、readZip/readTar 往返。
 *
 * 运行：cd web && node --test test/memory-context-mapping-ui.test.mjs
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';

const webRoot = fileURLToPath(new URL('..', import.meta.url));
const vite = await createServer({
  configFile: path.join(webRoot, 'vite.config.ts'),
  root: webRoot,
  server: { middlewareMode: true },
  appType: 'custom',
  logLevel: 'silent',
});
const shared = await vite.ssrLoadModule('/src/lib/sharedConfig.ts');
const packMod = await vite.ssrLoadModule('/src/lib/memoryPack.ts');
const modelMod = await vite.ssrLoadModule('/src/lib/memoryModel.ts');
after(async () => { await vite.close(); });

const pageSrc = fs.readFileSync(path.join(webRoot, 'src/pages/MemoryPageV2.tsx'), 'utf-8');
const mapSrc = fs.readFileSync(path.join(webRoot, 'src/components/memory/MemoryMappingPanel.tsx'), 'utf-8');
const packSrc = fs.readFileSync(path.join(webRoot, 'src/components/memory/MemoryPackModals.tsx'), 'utf-8');
const layerSrc = fs.readFileSync(path.join(webRoot, 'src/chat/PromptConfigLayer.tsx'), 'utf-8');

describe('① 记忆页分段与 AI 资源页号位', () => {
  it('记忆页四个页签：记忆列表 / 会话记录 / 上下文预览 / 本地工作空间', () => {
    assert.match(pageSrc, /label: '记忆列表'/);
    assert.match(pageSrc, /label: '会话记录'/);
    assert.match(pageSrc, /label: '上下文预览'/);
    assert.match(pageSrc, /label: '本地工作空间'/);
    assert.match(pageSrc, /MemoryContextPreview/);
    assert.match(pageSrc, /MemoryMappingPanel/);
  });

  it('AI 资源页移除上下文预览卡，模型配置回到 ④', () => {
    assert.doesNotMatch(layerSrc, /ContextPreviewCard/);
    assert.match(layerSrc, /id="arModelTitle">④ 模型配置</);
    assert.doesNotMatch(layerSrc, /id="arModelTitle">⑤ 模型配置</);
  });

  it('页头按钮顺序：导入记忆 → 导出记忆 → 新建记忆（刷新在列表工具条）', () => {
    const start = pageSrc.indexOf('const header = (');
    assert.notEqual(start, -1);
    const header = pageSrc.slice(start, pageSrc.indexOf('</header>', start));
    const iImport = header.indexOf('导入记忆');
    const iExport = header.indexOf('导出记忆');
    const iCreate = header.indexOf('新建记忆');
    assert.ok(iImport > 0 && iExport > iImport && iCreate > iExport, '页头顺序应为 导入记忆 / 导出记忆 / 新建记忆');
    assert.match(pageSrc, /刷新/);
  });
});

describe('② 本地工作空间：读写口径与添加映射', () => {
  it('映射读取走 prompt-config 的 shared.targetDirs，并复用 sharedConfigOf', () => {
    assert.match(mapSrc, /getPromptConfig\(\)/);
    assert.match(mapSrc, /sharedConfigOf\(/);
    assert.match(mapSrc, /targetDirs/);
  });

  it('添加映射写回走 savePromptConfig（整份替换），校验走 planMappingWrite', () => {
    assert.match(mapSrc, /savePromptConfig\(/);
    assert.match(mapSrc, /planMappingWrite\(/);
    assert.match(mapSrc, /＋ 添加映射/);
    assert.doesNotMatch(mapSrc, /去 AI 资源管理/);
  });

  it('映射范围切换使用 gov-seg（不是被淘汰的 gov-seg--vis 小号 chip）', () => {
    assert.match(mapSrc, /className="gov-seg mem-map-filter"/);
    assert.doesNotMatch(mapSrc, /gov-seg--vis/);
  });
});

describe('③④ 导出 / 导入记忆', () => {
  it('导出确认：走后端导出接口（exportMemoryPack → 下载 zip），按钮为「确认」', () => {
    assert.match(packSrc, /exportMemoryPack\(scope\)/);
    assert.match(packSrc, /a\.download = fileName/);
    assert.match(packSrc, />确认<\/button>/);
    assert.doesNotMatch(packSrc, /模拟重跑/);
    const apiSrc = fs.readFileSync(path.join(webRoot, 'src/api/memoryApi.ts'), 'utf-8');
    assert.match(apiSrc, /export async function exportMemoryPack/);
    assert.match(apiSrc, /\/export\?/);
  });

  it('导入：前端解包预览（inspectMemoryArchive），确认后上传到后端 import 接口', () => {
    assert.match(packSrc, /inspectMemoryArchive\(/);
    assert.match(packSrc, /importMemoryPack\(scope,/);
    const apiSrc = fs.readFileSync(path.join(webRoot, 'src/api/memoryApi.ts'), 'utf-8');
    assert.match(apiSrc, /export async function importMemoryPack/);
    assert.match(apiSrc, /\/import`/);
  });

  it('本地工作空间：显示目录来源（web / cli / 来源未记录），保存时显式带 targetDirSources', () => {
    assert.match(mapSrc, /targetDirSources/);
    assert.match(mapSrc, /ki-client 远程写入/);
    assert.match(mapSrc, /Web 页面写入/);
    assert.match(mapSrc, /来源未记录/);
  });
});

describe('⑤ 纯函数：映射写入计划', () => {
  it('合法新增返回新表且 overwritten=false', () => {
    const r = shared.planMappingWrite({}, 'kisearch', ' /root/project ');
    assert.equal(r.ok, true);
    assert.equal(r.byScope.kisearch, '/root/project');
    assert.equal(r.overwritten, false);
  });

  it('同库覆盖回传 previous', () => {
    const r = shared.planMappingWrite({ kisearch: '/a' }, 'kisearch', '/b');
    assert.equal(r.ok, true);
    assert.equal(r.overwritten, true);
    assert.equal(r.previous, '/a');
    assert.equal(r.byScope.kisearch, '/b');
  });

  it('同路径被其它库占用、非绝对路径、系统路径、空值均拒绝', () => {
    assert.equal(shared.planMappingWrite({ a: '/x' }, 'b', '/x').ok, false);
    assert.equal(shared.planMappingWrite({}, 'a', 'relative/path').ok, false);
    assert.equal(shared.planMappingWrite({}, 'a', '/proc/x').ok, false);
    assert.equal(shared.planMappingWrite({}, 'a', '  ').ok, false);
    assert.equal(shared.planMappingWrite({}, '', '/x').ok, false);
  });
});

describe('⑤ 纯函数：记忆包导出 / 解析 / 压缩包往返', () => {
  const sample = {
    id: 'm_abc123', title: '记忆标题', anchor: '处理套餐',
    content: '第一行\n第二行', keywords: ['套餐', '续费'],
    associations: [{ type: 'wiki', target: { group: '套餐', relation: '试用规则' } }],
  };
  const draft = {
    title: sample.title, anchor: sample.anchor, content: sample.content,
    keywords: sample.keywords, associations: sample.associations,
  };

  it('buildMemoryPackPreview：marker + md + json 三件齐备', () => {
    const files = packMod.buildMemoryPackPreview([{ ...sample, createdAt: 1, updatedAt: 2, scope: 'kisearch', source: 'Web', history: [], unresolved: 0, associationTotal: 1 }]);
    const names = files.map((f) => f.name);
    assert.ok(names.includes('_memory-dir.json'));
    assert.ok(names.some((n) => n.endsWith('.md')));
    assert.ok(names.some((n) => n.endsWith('.json') && !n.endsWith('_memory-dir.json')));
    const marker = JSON.parse(files[0].content);
    assert.equal(marker.kind, 'ki-memory-directory');
    assert.equal(marker.count, 1);
  });

  it('inspectMemoryArchive：zip 解包 + 严格解析往返', async () => {
    const files = packMod.buildMemoryPackPreview([{ ...sample, createdAt: 1, updatedAt: 2, scope: 'kisearch', source: 'Web', history: [], unresolved: 0, associationTotal: 1 }]);
    const entries = files.map((f) => ({ path: `memories/${f.name}`, bytes: new TextEncoder().encode(f.content) }));
    const zip = packMod.createZip(entries);
    const inspected = await packMod.inspectMemoryArchive('memories.zip', zip);
    assert.equal(inspected.errors.length, 0, JSON.stringify(inspected.errors));
    assert.equal(inspected.itemCount, 1);
    assert.equal(inspected.ids[0], sample.id);
    assert.deepEqual(inspected.drafts[0], draft);
  });

  it('readTar 往返（tar 由测试手写 ustar）', () => {
    const content = new TextEncoder().encode('hello');
    const header = new Uint8Array(512);
    const put = (str, off) => header.set(new TextEncoder().encode(str), off);
    put('memories/a.md', 0);
    put('0000644\0', 100);
    put('0000005\0', 124);
    put('        ', 148);
    put('0', 156);
    put('ustar\0', 257);
    // checksum
    let sum = 0;
    for (let i = 0; i < 512; i += 1) sum += header[i];
    put(sum.toString(8).padStart(6, '0') + '\0 ', 148);
    const padded = new Uint8Array(512);
    padded.set(content);
    const end = new Uint8Array(1024);
    const tar = new Uint8Array(header.length + padded.length + end.length);
    tar.set(header, 0);
    tar.set(padded, 512);
    const out = packMod.readTar(tar);
    assert.equal(out.length, 1);
    assert.equal(out[0].path, 'memories/a.md');
    assert.equal(new TextDecoder().decode(out[0].bytes), 'hello');
  });

  it('parseMemoryPack 严格口径：缺标记 / 孤立 md / 坏 json 逐条报错', () => {
    const enc = (s) => new TextEncoder().encode(s);
    const noMarker = packMod.parseMemoryPack([{ path: 'memories/a.md', bytes: enc('# a\n\nbody\n') }]);
    assert.equal(noMarker.items.length, 0);
    assert.match(noMarker.errors[0].error, /_memory-dir\.json/);

    const marker = { path: 'memories/_memory-dir.json', bytes: enc(JSON.stringify({ kind: 'ki-memory-directory' })) };
    const orphan = packMod.parseMemoryPack([marker, { path: 'memories/orphan.md', bytes: enc('# x\n\nbody\n') }]);
    assert.equal(orphan.items.length, 0);
    assert.match(orphan.errors[0].error, /缺少配套同名 JSON/);

    const badJson = packMod.parseMemoryPack([
      marker,
      { path: 'memories/x.md', bytes: enc('# x\n\n【锚】body\n') },
      { path: 'memories/x.json', bytes: enc('{bad json') },
    ]);
    assert.equal(badJson.items.length, 0);
    assert.match(badJson.errors[0].error, /元数据无效/);
  });

  it('extractMemoryContent 反解正文模板（去标题 / 锚点前缀 / 关键词行）', () => {
    const md = modelMod.buildMemoryMarkdown(draft);
    assert.equal(packMod.extractMemoryContent(md, draft.anchor), draft.content);
  });
});
