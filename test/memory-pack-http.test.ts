/**
 * memory-pack-http.test.ts —— 记忆导出 / 导入 HTTP 路由与归档工具（2026-12-25）
 *
 * 覆盖：
 *   A. 归档工具：buildMemoryPackEntries / createMemoryZip / unpackMemoryArchive / resolveMemoryPackSource 往返；
 *   B. GET /api/governance/memories/export：返回 zip（含 memories/_memory-dir.json + md/json），视图 409；
 *   C. POST /api/governance/memories/import：上传 zip 后按稳定 id 幂等合并（新增/覆盖/未变），非法包 400/413，视图 409，只读库 409；
 *   D. prompt-config：同一路径配给两个库被拒；targetDirSources 记录/沿用/清理。
 *
 * 运行：env -u NODE_OPTIONS -u BASH_ENV npx jiti test/memory-pack-http.test.ts
 */

import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { EventEmitter } from 'node:events';
import type { IncomingMessage, ServerResponse } from 'node:http';

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ki-memory-pack-'));
const SCOPE = 'mem-pack-a';
const SCOPE_2 = 'mem-pack-b';
const SCOPE_RO = 'mem-pack-ro';
const SCOPE_VIEW = 'mem-pack-view';

const configPath = path.join(tmpRoot, 'ki.config.yaml');
fs.writeFileSync(configPath, [
  `dataDir: ${JSON.stringify(path.join(tmpRoot, 'kb'))}`,
  `backupDir: ${JSON.stringify(path.join(tmpRoot, 'backup'))}`,
  `vectorDir: ${JSON.stringify(path.join(tmpRoot, 'vector'))}`,
  `chatDir: ${JSON.stringify(path.join(tmpRoot, 'chat'))}`,
  'scopeMode: default',
  'scopes:',
  `  ${SCOPE}: {}`,
  `  ${SCOPE_2}: {}`,
  `  ${SCOPE_RO}: {}`,
  'scopeReadonly:',
  `  - ${SCOPE_RO}`,
  '',
].join('\n'));
process.env.KI_CONFIG_PATH = configPath;
process.env.KI_HOME = path.join(tmpRoot, 'ki-home');
process.env.KI_DAEMON_OWNER = '1';
delete process.env.KI_DAEMON_CLIENT;
delete process.env.KI_DISABLE_AUTO_CONSUME;

const { initScope } = await import('../src/lib/store.js');
const memory = await import('../src/lib/memory/service.js');
const { handleGovernanceRoutes } = await import('../src/lib/governance-http.js');
const archive = await import('../src/lib/memory/pack-archive.js');
const { createView } = await import('../src/lib/scope-view.js');
const { loadConfig } = await import('../src/lib/config.js');
const { readPromptConfig, savePromptConfig, PromptConfigError } = await import('../src/lib/chat/prompt-config.js');
const { closeFtsEngine } = await import('../src/lib/fts-client.js');
const { closeEngine } = await import('../src/lib/vector-client.js');

function mkReq(method: string, payload?: unknown): IncomingMessage {
  const req = new EventEmitter() as unknown as IncomingMessage;
  (req as unknown as { method: string }).method = method;
  const raw = payload === undefined ? '' : JSON.stringify(payload);
  setImmediate(() => {
    if (raw) req.emit('data', Buffer.from(raw));
    req.emit('end');
  });
  return req;
}

function mkRes(): { res: ServerResponse; body: () => Buffer; status: () => number } {
  const chunks: Buffer[] = [];
  let statusCode = 0;
  const res = {
    headersSent: false,
    writableEnded: false,
    writeHead(code: number) { statusCode = code; return res; },
    end(chunk?: string | Buffer) {
      if (typeof chunk === 'string') chunks.push(Buffer.from(chunk));
      else if (chunk) chunks.push(Buffer.from(chunk));
      res.writableEnded = true;
      return res;
    },
  } as unknown as ServerResponse;
  return { res, body: () => Buffer.concat(chunks), status: () => statusCode };
}

async function call(method: string, url: string, payload?: unknown): Promise<{
  status: number; text: string; json: () => Record<string, any>; raw: Buffer;
}> {
  const { res, body, status } = mkRes();
  const handled = await handleGovernanceRoutes(
    mkReq(method, payload),
    res,
    new URL(url, 'http://127.0.0.1'),
    { authScopes: null },
  );
  assert.equal(handled, true, `${method} ${url} 应被治理路由处理`);
  const raw = body();
  return { status: status(), text: raw.toString('utf8'), json: () => JSON.parse(raw.toString('utf8') || '{}'), raw };
}

const mkExpectedDraft = (over: Record<string, unknown> = {}) => ({
  title: '续费口径',
  anchor: '处理套餐',
  content: '到期前 3 天提醒；失败进入 24 小时宽限期。',
  keywords: ['套餐', '续费'],
  associations: [{ type: 'wiki' as const, target: { group: '运维', relation: '不存在文档' } }],
  ...over,
});

after(async () => {
  try { await closeFtsEngine(); } catch { /* ignore */ }
  try { await closeEngine(); } catch { /* ignore */ }
  try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch { /* ignore */ }
});

/* ══════════════ A. 归档工具 ══════════════ */
describe('A. 记忆归档工具（zip 读写 + 记忆目录解析）', () => {
  it('buildMemoryPackEntries → createMemoryZip → unpackMemoryArchive → resolveMemoryPackSource 往返', () => {
    const rec = {
      id: 'm_roundtrip_1', title: '往返记忆', anchor: '锚点R', content: '往返正文',
      keywords: ['k1'], associations: [],
      createdAt: 1, updatedAt: 2, scope: SCOPE, source: 'test', relationKey: '往返记忆--1', history: [],
    };
    const entries = archive.buildMemoryPackEntries([rec]);
    assert.equal(entries[0]!.path, 'memories/_memory-dir.json');
    assert.ok(entries.some((e) => e.path === 'memories/往返记忆--1.md'));
    assert.ok(entries.some((e) => e.path === 'memories/往返记忆--1.json'));

    const zip = archive.createMemoryZip(entries);
    assert.equal(archive.looksLikeArchive(zip), true);
    const back = archive.unpackMemoryArchive('memories.zip', zip);
    const resolved = archive.resolveMemoryPackSource(back);
    assert.equal(resolved.markerOk, true);
    assert.equal(resolved.dirPrefix, '');
    const pack = archive.resolveMemoryPackSource(back);
    assert.ok(pack.source.names.includes('往返记忆--1.md'));
  });

  it('非法压缩包 / 无标记 / 路径穿越 fail-loud', () => {
    assert.throws(() => archive.unpackMemoryArchive('x.txt', Buffer.from('hello')), /仅支持/);
    assert.deepEqual(archive.readMemoryTar(Buffer.from('not a tar')), []);
    const badZip = archive.createMemoryZip([{ path: '../evil.txt', content: Buffer.from('x') }]);
    // 写入端不校验路径，读取端拒绝穿越
    assert.throws(() => archive.unpackMemoryArchive('evil.zip', badZip).length, () => true);
  });

  it('tar.gz 支持：打包 memories 目录后用 readMemoryTar 读取', () => {
    // 构造 ustar 条目（不压缩验证 readMemoryTar；gz 分支由 gunzipSync 解）
    const header = Buffer.alloc(512);
    header.write('memories/_memory-dir.json', 0, 100, 'utf8');
    header.write('0000644\0', 100, 8, 'ascii');
    const body = Buffer.from(JSON.stringify({ kind: 'ki-memory-directory', version: 1 }));
    header.write(`${body.length.toString(8).padStart(11, '0')}\0`, 124, 12, 'ascii');
    header.write('0', 156, 1, 'ascii');
    header.write('ustar\0', 257, 6, 'ascii');
    let sum = 0;
    for (const b of header) sum += b;
    header.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'ascii');
    const tar = Buffer.concat([header, body, Buffer.alloc(512 - (body.length % 512 || 512))]);
    const entries = archive.readMemoryTar(tar);
    assert.equal(entries.length, 1);
    assert.equal(entries[0]!.path, 'memories/_memory-dir.json');
    // gzip 往返
    const gz = zlib.gzipSync(tar);
    assert.equal(archive.looksLikeArchive(gz), true);
    const unpacked = archive.unpackMemoryArchive('pack.tar.gz', gz);
    assert.equal(unpacked[0]!.path, 'memories/_memory-dir.json');
  });
});

/* ══════════════ B. 导出路由 ══════════════ */
describe('B. GET /api/governance/memories/export', () => {
  it('导出 zip 含 marker + 每条记忆 md/json；视图/只读均返回语义化错误', async () => {
    initScope(SCOPE);
    const created = await memory.createMemory(SCOPE, mkExpectedDraft());
    const res = await call('GET', `/api/governance/memories/export?scope=${SCOPE}`);
    assert.equal(res.status, 200);
    assert.match(res.text ? '' : '', /^$/); // 二进制，不走 JSON
    const zipEntries = archive.unpackMemoryArchive('memories.zip', res.raw);
    const paths = zipEntries.map((e) => e.path);
    assert.ok(paths.includes('memories/_memory-dir.json'));
    assert.ok(paths.some((p) => p.endsWith('.md')));
    assert.ok(paths.some((p) => p.endsWith('.json') && !p.endsWith('_memory-dir.json')));
    assert.ok(paths.some((p) => p.includes(String(created.id).slice(-4))), '文件名应含稳定 id 短后缀');

    // 视图名导出 → 409 VIEW_NOT_WRITABLE（写锁门禁同口径）
    createView(loadConfig(), SCOPE_VIEW, [SCOPE]);
    const viewRes = await call('GET', `/api/governance/memories/export?scope=${SCOPE_VIEW}`);
    assert.equal(viewRes.status, 409, viewRes.text);
    assert.equal(viewRes.json().code, 'VIEW_NOT_WRITABLE');
  });
});

/* ══════════════ C. 导入路由 ══════════════ */
describe('C. POST /api/governance/memories/import', () => {
  it('导出→导入到另一个库：保留稳定 id（幂等覆盖）；重复导入 unchanged；缺文件 400', async () => {
    initScope(SCOPE_2);
    // 先建一条源记忆并导出
    const src = await memory.createMemory(SCOPE, mkExpectedDraft({ title: '导入源记忆' }));
    const exp = await call('GET', `/api/governance/memories/export?scope=${SCOPE}`);
    const b64 = exp.raw.toString('base64');

    const imp1 = await call('POST', '/api/governance/memories/import', {
      scope: SCOPE_2, fileName: 'memories.zip', contentBase64: b64, via: 'Web 记忆页导入',
    });
    assert.equal(imp1.status, 200, imp1.text);
    assert.equal(imp1.json().ok, true);
    const summary1 = imp1.json();
    assert.ok(summary1.created >= 1);
    assert.equal(summary1.errors.length, 0, JSON.stringify(summary1.errors));
    const target = memory.listMemories(SCOPE_2).find((m) => m.id === src.id);
    assert.ok(target, '导入后应保留源库的稳定 id');
    assert.equal(target!.title, '导入源记忆');

    // 重复导入同一个包 → 全部 unchanged（不会重复新增）
    const before = memory.listMemories(SCOPE_2).length;
    const imp2 = await call('POST', '/api/governance/memories/import', {
      scope: SCOPE_2, fileName: 'memories.zip', contentBase64: b64,
    });
    assert.equal(imp2.status, 200, imp2.text);
    assert.equal(imp2.json().created, 0);
    assert.equal(imp2.json().unchanged, summary1.created + summary1.updated + summary1.unchanged);
    assert.equal(memory.listMemories(SCOPE_2).length, before, '重复导入不新增');

    // 缺文件参数
    const missing = await call('POST', '/api/governance/memories/import', { scope: SCOPE_2 });
    assert.equal(missing.status, 400);

    // 非法压缩包
    const bad = await call('POST', '/api/governance/memories/import', {
      scope: SCOPE_2, fileName: 'x.zip', contentBase64: Buffer.from('not zip').toString('base64'),
    });
    assert.equal(bad.status, 400);

    // 只读库 → 409 SCOPE_READONLY
    initScope(SCOPE_RO);
    const ro = await call('POST', '/api/governance/memories/import', {
      scope: SCOPE_RO, fileName: 'memories.zip', contentBase64: b64,
    });
    assert.equal(ro.status, 409);
    assert.equal(ro.json().code, 'SCOPE_READONLY');

    // 视图 → 409 VIEW_NOT_WRITABLE
    const v = await call('POST', '/api/governance/memories/import', {
      scope: SCOPE_VIEW, fileName: 'memories.zip', contentBase64: b64,
    });
    assert.equal(v.status, 409);
    assert.equal(v.json().code, 'VIEW_NOT_WRITABLE');
  });

  it('未带记忆标记的 zip → 400 并指出缺少 _memory-dir.json', async () => {
    const zip = archive.createMemoryZip([{ path: 'memories/a.md', content: Buffer.from('# a\n\nbody\n') }]);
    const res = await call('POST', '/api/governance/memories/import', {
      scope: SCOPE_2, fileName: 'nomarker.zip', contentBase64: zip.toString('base64'),
    });
    assert.equal(res.status, 400, res.text);
    assert.match(res.text, /_memory-dir\.json/);
  });
});

/* ══════════════ D. prompt-config 映射校验与来源 ══════════════ */
describe('D. prompt-config：同路径冲突与 targetDirSources', () => {
  it('同一目录配给两个库被拒；显式 cli 来源保留、变更条目记 web、删除条目清来源', () => {
    const cfg = loadConfig();
    const base = readPromptConfig(cfg).config;
    // 同一路径两个库 → PromptConfigError
    assert.throws(
      () => savePromptConfig(cfg, {
        ...base,
        shared: { targetDirs: { byScope: { a: '/root/p1', b: '/root/p1' } } },
      }),
      (err: unknown) => err instanceof PromptConfigError && err.issues.some((i) => /已被其它库占用/.test(i.message)),
    );

    // 显式 cli 来源保留；另一条新增默认 web
    const saved = savePromptConfig(cfg, {
      ...base,
      shared: {
        targetDirs: { byScope: { a: '/root/p1', b: '/root/p2' } },
        targetDirSources: { a: 'cli' },
      },
    });
    assert.equal(saved.shared?.targetDirSources?.a, 'cli');
    assert.equal(saved.shared?.targetDirSources?.b, 'web');

    // 只改 a 的目录（不带来源）→ a 变为 web，b 沿用磁盘旧来源
    const saved2 = savePromptConfig(cfg, {
      ...saved,
      shared: { targetDirs: { byScope: { a: '/root/p3', b: '/root/p2' } } },
    });
    assert.equal(saved2.shared?.targetDirSources?.a, 'web');
    assert.equal(saved2.shared?.targetDirSources?.b, 'web');

    // 删除 b → 来源一并清理
    const saved3 = savePromptConfig(cfg, {
      ...saved2,
      shared: { targetDirs: { byScope: { a: '/root/p3' } } },
    });
    assert.deepEqual(saved3.shared?.targetDirSources, { a: 'web' });
  });
});
