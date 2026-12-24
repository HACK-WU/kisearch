/**
 * open-api-upload-wiki-writeback.test.ts —— 「上传即回写」
 *
 * 背景（2026-11-13 用户报障）：对外上传接口 `POST /open/v1/import/upload` 导入成功，
 * 但 `scopes.<scope>.wikiSync.sourceDir` 下没有任何文件。根因是 HTTP 三条链路共用的
 * `runImportJob` 从未把 `wikiWriteback` 传给导入内核，只有 CLI `ki import` 传了 true。
 *
 * 覆盖：
 *   A. 对外上传端到端（真实走 handleOpenApiImportUpload）→ 导入完成后 wiki 目录出现文档
 *   B. `/open/v1/import/status` 的 result 暴露 wikiWriteback 计数（不含服务端路径）
 *      与数据源口径对照（不传 wikiWriteback → 零写回）
 *   C. 各上传入口的 wikiWriteback 显式取值（源码守卫）：finalize / /api/import/run /
 *      /retry-incomplete / 对外上传路由传 true，事件参考文档传 false（按参数块锚点定位，不做全文计数）
 *
 * 运行：npx jiti test/open-api-upload-wiki-writeback.test.ts
 */
import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';

import { registerTestScope, cleanupTestConfig, testConfigPath } from './test-config.js';
import { handleOpenApiImportUpload, handleOpenApiImportStatus } from '../src/lib/open-api/routes/import.js';
import type { OpenApiContext } from '../src/lib/open-api/index.js';
import { createJob, getJobById, runImportJob } from '../src/lib/mcp-http-api.js';
import { loadConfig, resetConfigCache } from '../src/lib/config.js';
import { ensureScopeDir } from '../src/lib/store.js';
import { getKbDir } from '../src/lib/scope.js';

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ki-openapi-wiki-'));
// 上传暂存根目录取自 os.homedir()（~/.ki/import-uploads），把 HOME 指到临时目录避免污染真实家目录
process.env.HOME = tmpRoot;

const scope = `openapi-wiki-${Date.now()}`;
const wikiDir = path.join(tmpRoot, 'wiki');
fs.mkdirSync(wikiDir, { recursive: true });
registerTestScope(scope);
const rawConfig = JSON.parse(fs.readFileSync(testConfigPath, 'utf-8'));
rawConfig.scopes[scope] = { wikiSync: { enabled: true, sourceDir: wikiDir } };
fs.writeFileSync(testConfigPath, JSON.stringify(rawConfig), 'utf-8');
resetConfigCache();
ensureScopeDir(scope);

const BOUNDARY = '----ki-test-boundary';

function multipartBody(filename: string, content: string): Buffer {
  return Buffer.from(
    `--${BOUNDARY}\r\nContent-Disposition: form-data; name="files"; filename="${filename}"\r\n`
    + `Content-Type: text/markdown\r\n\r\n${content}\r\n--${BOUNDARY}--\r\n`,
    'utf8',
  );
}

function fakeReq(buffer: Buffer): http.IncomingMessage {
  const req = Readable.from([buffer]) as unknown as http.IncomingMessage;
  (req as unknown as { headers: Record<string, string> }).headers = {
    'content-type': `multipart/form-data; boundary=${BOUNDARY}`,
  };
  return req;
}

function fakeRes(): { res: http.ServerResponse; state: { status: number; body: string; ended: boolean } } {
  const state = { status: 0, body: '', ended: false };
  const res = {
    get writableEnded(): boolean { return state.ended; },
    writeHead(code: number): unknown { state.status = code; return res; },
    end(chunk?: string): void { if (chunk) state.body += chunk; state.ended = true; },
  };
  return { res: res as unknown as http.ServerResponse, state };
}

function openApiContext(): OpenApiContext {
  return {
    resolveTokenAuth: () => undefined,
    uploadApi: true,
    uploadMaxBytes: 16 * 1024 * 1024,
    config: loadConfig(),
  };
}

async function waitForJob(taskId: string, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const job = getJobById(taskId);
    if (job && (job.state === 'done' || job.state === 'failed' || job.state === 'cancelled')) return job;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`导入任务 ${taskId} 超时未结束`);
}

after(() => {
  try { fs.rmSync(getKbDir(scope), { recursive: true, force: true }); } catch { /* best effort */ }
  cleanupTestConfig();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

describe('A. 对外上传接口：导入完成后写回 wiki', () => {
  it('POST /open/v1/import/upload → wikiSync.sourceDir 出现文档，job.result 带 wikiWriteback', async () => {
    const { res, state } = fakeRes();
    await handleOpenApiImportUpload({
      req: fakeReq(multipartBody('uploaded.md', '# 对外上传的文档\n\n正文内容。\n')),
      res,
      url: new URL(`http://127.0.0.1/open/v1/import/upload?scope=${scope}&group=${encodeURIComponent('上传组')}&vector=0`),
      ctx: openApiContext(),
      principal: { scopes: [scope], readOnly: false },
    });

    assert.equal(state.status, 200, `上传应受理：${state.body}`);
    const accepted = JSON.parse(state.body) as { ok: boolean; taskId: string };
    assert.equal(accepted.ok, true);
    assert.ok(accepted.taskId, '响应必须带 taskId');

    const job = await waitForJob(accepted.taskId);
    assert.equal(job.state, 'done', `导入应成功：${job.error ?? ''}`);

    const dest = path.join(wikiDir, '上传组', 'uploaded.md');
    assert.equal(fs.existsSync(dest), true, '导入完成后 wiki 目录应出现同名文档');
    const text = fs.readFileSync(dest, 'utf-8');
    // 事件 #126：写回内容 = 上传文档正文原文，不注入 frontmatter
    assert.equal(text, '# 对外上传的文档\n\n正文内容。\n', '写回文件应与上传正文逐字一致');
    assert.equal(text.startsWith('---'), false, '不得注入 ki 生成的 frontmatter');
  });

  it('GET /open/v1/import/status → result.wikiWriteback 给出计数（不含 targetDir）', async () => {
    const srcDir = path.join(tmpRoot, 'status-src');
    fs.mkdirSync(srcDir, { recursive: true });
    fs.writeFileSync(path.join(srcDir, 'status-doc.md'), '# 状态用例\n\n正文。\n', 'utf-8');
    const job2 = createJob(scope, 'import', loadConfig(), {
      operator: { type: 'token', label: 'Token test' },
      source: 'open-api',
    });
    await runImportJob(job2, {
      scope,
      sourceDir: srcDir,
      group: '状态组',
      vector: false,
      wikiWriteback: true,
    }, loadConfig());
    assert.equal(job2.state, 'done', `导入应成功：${job2.error ?? ''}`);

    const statusRes = fakeRes();
    await handleOpenApiImportStatus({
      req: fakeReq(Buffer.alloc(0)),
      res: statusRes.res,
      url: new URL(`http://127.0.0.1/open/v1/import/status?taskId=${job2.id}`),
      ctx: openApiContext(),
      principal: { scopes: [scope], readOnly: false },
    });

    assert.equal(statusRes.state.status, 200);
    const payload = JSON.parse(statusRes.state.body) as {
      result?: { wikiWriteback?: Record<string, unknown> };
    };
    assert.deepEqual(payload.result?.wikiWriteback, { written: 1, skipped: 0, failed: 0 });
    assert.equal('targetDir' in (payload.result?.wikiWriteback ?? {}), false, '对外响应不得暴露服务端路径');
  });
});

describe('B. 不传 wikiWriteback（数据源同步口径）：零写回', () => {
  it('runImportJob 缺省 → 结果无 wikiWriteback，wiki 目录不新增文件', async () => {
    const srcDir = path.join(tmpRoot, 'ds-src');
    fs.mkdirSync(srcDir, { recursive: true });
    fs.writeFileSync(path.join(srcDir, 'ds-doc.md'), '# 数据源口径\n\n正文。\n', 'utf-8');

    const job = createJob(scope, 'import', loadConfig(), {
      operator: { type: 'token', label: 'Token test' },
      source: 'open-api',
    });
    await runImportJob(job, { scope, sourceDir: srcDir, group: '数据源组', vector: false }, loadConfig());

    assert.equal(job.state, 'done');
    assert.equal((job.result as { wikiWriteback?: unknown }).wikiWriteback, undefined);
    assert.equal(fs.existsSync(path.join(wikiDir, '数据源组', 'ds-doc.md')), false);
  });
});

/** 提取源码里所有 runImportJob(...) 调用的参数对象字面量（按花括号配对切片，不依赖行号或全文计数） */
function runImportJobArgBlocks(source: string): string[] {
  const blocks: string[] = [];
  const marker = 'runImportJob(';
  let from = 0;
  for (;;) {
    const idx = source.indexOf(marker, from);
    if (idx < 0) break;
    // 跳过函数声明 `function runImportJob(`，只取真实调用点
    if (/function\s+$/.test(source.slice(Math.max(0, idx - 20), idx))) {
      from = idx + marker.length;
      continue;
    }
    const openBrace = source.indexOf('{', idx + marker.length);
    assert.ok(openBrace > 0, 'runImportJob 调用后应紧跟参数对象 {');
    let depth = 0;
    let end = -1;
    for (let i = openBrace; i < source.length; i += 1) {
      if (source[i] === '{') depth += 1;
      else if (source[i] === '}') {
        depth -= 1;
        if (depth === 0) { end = i; break; }
      }
    }
    assert.ok(end > openBrace, 'runImportJob 参数对象花括号应配对闭合');
    blocks.push(source.slice(openBrace, end + 1));
    from = end + 1;
  }
  return blocks;
}

/** 按入口语义锚点定位唯一参数块：定位不到不静默跳过，失败信息带锚点与实际命中数 */
function uniqueBlockWith(blocks: string[], label: string, needles: string[]): string {
  const hits = blocks.filter((block) => needles.every((n) => block.includes(n)));
  assert.equal(
    hits.length,
    1,
    `未能唯一定位「${label}」的 runImportJob 参数块（锚点 ${needles.join(' / ')}，实际命中 ${hits.length} 块）`,
  );
  return hits[0] as string;
}

describe('C. 各上传入口的 wikiWriteback 显式取值（按入口块锚定的源码守卫）', () => {
  // 锚定语义标识符而非全局计数：未来新增合法入口不会把全文计数顶爆导致误报（事件 #5）
  const trueProp = /^\s*wikiWriteback:\s*true\b/m;
  const falseProp = /^\s*wikiWriteback:\s*false\b/m;
  const blocksOf = (rel: string) =>
    runImportJobArgBlocks(fs.readFileSync(new URL(rel, import.meta.url), 'utf-8'));

  it('Web 上传 / 分步 finalize / 重试补导入口都显式传 wikiWriteback: true', () => {
    const blocks = blocksOf('../src/lib/mcp-http-api.ts');
    const cases: Array<[string, string[]]> = [
      ['分步上传 finalize 入口', ['group: body.finalize.group']],
      ['/api/import/run（含子集重试）入口', ['pickMode: requestedPickMode']],
      // REQ-20261204-001 · S-02 镜像原则：配了 wiki 回写的 scope 重试补导也必须写回，不能「KB 有、wiki 没有」
      ['/api/import/retry-incomplete 重试补导入口', ['group: record.params.group']],
    ];
    for (const [label, needles] of cases) {
      const block = uniqueBlockWith(blocks, label, needles);
      assert.match(block, trueProp, `${label} 必须显式传 wikiWriteback: true`);
    }
  });

  it('对外上传路由（/open/v1/import/upload）显式传 true', () => {
    const block = uniqueBlockWith(
      blocksOf('../src/lib/open-api/routes/import.ts'),
      '/open/v1/import/upload 对外上传路由',
      ['sourceDir: received.contentDir'],
    );
    assert.match(block, trueProp);
  });

  it('事件参考文档上传（governance-http）显式传 false，防自我复制', () => {
    const block = uniqueBlockWith(
      blocksOf('../src/lib/governance-http.ts'),
      '事件参考文档上传',
      ['isDatasourceDocument: false'],
    );
    assert.match(block, falseProp);
  });
});
