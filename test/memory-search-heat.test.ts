/**
 * memory-search-heat.test.ts —— 记忆检索分区 / 冷热 / 记忆 MCP / AI 查找总结（REQ-20261225-003）
 *
 * 覆盖：
 *   A. source 分区：all（results=wiki、memories=记忆）/ wiki（排除记忆）/ memory（results 为空）；memory_limit 与 500 字截断
 *   B. 冷热：写入即 emerging、读取计数 recordMemoryUse（5 分钟防刷）、POST /api/governance/memories/:id/use、列表 heat 字段
 *   C. ki_memory 单工具：create / update（整篇草稿）/ delete（回收站）、URL 生成、只读 Token 不注册、只读库拒写
 *   D. AI 查找：候选剔除记忆（不进参考候选）、总结追加「相关记忆」段、memoryTrace 合并
 *
 * 运行：env -u NODE_OPTIONS -u BASH_ENV npx jiti test/memory-search-heat.test.ts
 */

import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import type { IncomingMessage, ServerResponse } from 'node:http';

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ki-memory-heat-'));
const SCOPE = 'mem-heat-a';
const SCOPE_RO = 'mem-heat-ro';
const configPath = path.join(tmpRoot, 'ki.config.yaml');
fs.writeFileSync(configPath, [
  `dataDir: ${JSON.stringify(path.join(tmpRoot, 'kb'))}`,
  `backupDir: ${JSON.stringify(path.join(tmpRoot, 'backup'))}`,
  `vectorDir: ${JSON.stringify(path.join(tmpRoot, 'vector'))}`,
  'scopeMode: default',
  'scopes:',
  `  ${SCOPE}: {}`,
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
const memStore = await import('../src/lib/memory/store.js');
const { MEMORY_GROUP_KEY } = await import('../src/lib/memory/constants.js');
const { executeSearch } = await import('../src/search.js');
const { handleGovernanceRoutes } = await import('../src/lib/governance-http.js');
const { executeSyncRelation } = await import('../src/sync-relation.js');
const { executeMemoryTool } = await import('../src/lib/mcp-tools/memory.js');
const { memoryUrl } = await import('../src/lib/mcp-tools/doc-link.js');
const { buildKiMcpServer } = await import('../src/lib/mcp-server-factory.js');
const { loadGroupCache } = await import('../src/lib/group-cache.js');
const { runDeepFindCore } = await import('../src/lib/events/deep-find-core.js');
const { closeEngine } = await import('../src/lib/vector-client.js');
const { closeFtsEngine } = await import('../src/lib/fts-client.js');
const { deleteMemory } = await import('../src/lib/memory/service.js');

function mkReq(method: string, payload?: unknown): IncomingMessage {
  const req = new EventEmitter() as unknown as IncomingMessage;
  (req as unknown as { method: string }).method = method;
  const raw = payload === undefined ? '' : JSON.stringify(payload);
  setImmediate(() => {
    if (raw) req.emit('data', raw);
    req.emit('end');
  });
  return req;
}

function mkRes(): { res: ServerResponse; json: () => Record<string, any>; status: () => number } {
  let body = '';
  let statusCode = 0;
  const res = {
    headersSent: false,
    writableEnded: false,
    writeHead(code: number) { statusCode = code; return res; },
    end(chunk?: string) { if (chunk) body += chunk; (res as { writableEnded: boolean }).writableEnded = true; return res; },
    setHeader() { return res; },
    getHeader() { return undefined; },
  } as unknown as ServerResponse;
  return { res, json: () => JSON.parse(body || '{}'), status: () => statusCode };
}

async function call(method: string, pathWithQuery: string, payload?: unknown): Promise<{ status: number; body: Record<string, any> }> {
  const { res, json, status } = mkRes();
  const ok = await handleGovernanceRoutes(
    mkReq(method, payload),
    res,
    new URL(pathWithQuery, 'http://127.0.0.1'),
    { authScopes: null },
  );
  assert.equal(ok, true, `route not handled: ${method} ${pathWithQuery}`);
  return { status: status(), body: json() };
}

before(async () => {
  initScope(SCOPE);
  initScope(SCOPE_RO);
});

after(async () => {
  await closeEngine();
  await closeFtsEngine();
  delete process.env.KI_CONFIG_PATH;
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

describe('A. source 分区与记忆命中', () => {
  let memId = '';
  let relationKey = '';

  it('准备：普通文档 + 1 条超长记忆（>500 字）', async () => {
    const normal = await executeSyncRelation({
      scope: SCOPE, group: '运维', relation: 'deploy-doc',
      moduleInfo: '# deploy\n\n记忆与部署的普通文档 冷热验证', vector: false, tags: 'other-tag',
    });
    assert.equal(normal.ok, true, normal.ok ? '' : normal.error);
    const longContent = '冷热验证正文'.repeat(90); // 540 字 > 500
    const created = await memory.createMemory(SCOPE, {
      title: '冷热分区记忆',
      anchor: '冷热',
      content: longContent,
      keywords: ['冷热验证'],
      associations: [],
    }, { via: '单测' });
    memId = created.id;
    relationKey = created.relationKey;
  });

  it('默认 all：results=wiki（不含记忆）、memories=记忆（title/anchor/content≤500/truncated，无 keywords）', async () => {
    const res = await executeSearch({ scope: SCOPE, query: '冷热验证', mode: 'fulltext', limit: 20 });
    assert.equal(res.ok, true, res.ok ? '' : (res as { error: string }).error);
    if (!res.ok) return;
    assert.equal(res.results.some((r) => r.group === MEMORY_GROUP_KEY), false, 'results 不得含记忆');
    assert.equal(res.results.some((r) => r.relation === 'deploy-doc'), true);
    assert.ok(Array.isArray(res.memories) && res.memories.length === 1);
    const hit = res.memories![0]!;
    assert.equal(hit.title, '冷热分区记忆');
    assert.equal(hit.anchor, '冷热');
    assert.equal(hit.content.length, 501, '500 字 + 省略号');
    assert.equal(hit.truncated, true);
    assert.equal(hit.content.endsWith('…'), true);
    assert.equal('keywords' in (hit as unknown as Record<string, unknown>), false, '不展示关键词');
    assert.equal('relationKey' in (hit as unknown as Record<string, unknown>), false, '查询结果不返回 relationKey');
    assert.equal(res.memoryTotal, 1);
  });

  it('source=wiki 排除记忆；source=memory 只返回记忆（results 为空）；非法 source 由 MCP zod 拒', async () => {
    const wiki = await executeSearch({ scope: SCOPE, query: '冷热验证', mode: 'fulltext', limit: 20, source: 'wiki' });
    assert.equal(wiki.ok, true);
    if (!wiki.ok) return;
    assert.equal(wiki.results.some((r) => r.group === MEMORY_GROUP_KEY), false);
    assert.equal(wiki.memories, undefined);

    const mem = await executeSearch({ scope: SCOPE, query: '冷热验证', mode: 'fulltext', limit: 20, source: 'memory' });
    assert.equal(mem.ok, true);
    if (!mem.ok) return;
    assert.deepEqual(mem.results, []);
    assert.equal((mem.memories ?? []).length, 1);
    assert.equal(mem.memories![0]!.title, '冷热分区记忆');
  });

  it('memory_limit 限条数与候选池 memoryTotal', async () => {
    await memory.createMemory(SCOPE, { title: '冷热记忆二', anchor: '冷热', content: '冷热验证第二条', keywords: [], associations: [] });
    await memory.createMemory(SCOPE, { title: '冷热记忆三', anchor: '冷热', content: '冷热验证第三条', keywords: [], associations: [] });
    const limited = await executeSearch({ scope: SCOPE, query: '冷热验证', mode: 'fulltext', limit: 20, source: 'memory', memoryLimit: 2 });
    assert.equal(limited.ok, true);
    if (!limited.ok) return;
    assert.equal(limited.memories!.length, 2);
    assert.equal(limited.memoryTotal, 3);
  });
});

describe('B. 冷热：写入即新兴热 / 使用计数 / :id/use', () => {
  it('写入即 recordUse → 列表 heat 字段有值（三条同日新写入记忆均落在新兴热/热档，至少非 unused）', async () => {
    const list = await call('GET', `/api/governance/memories?scope=${SCOPE}`);
    assert.equal(list.status, 200);
    const items = list.body.items as Array<{ id: string; heat?: string }>;
    assert.ok(items.length >= 3);
    assert.ok(items.every((m) => typeof m.heat === 'string'), '列表每条带 heat');
    for (const m of items) {
      assert.ok(['emerging', 'hot', 'warm', 'cold'].includes(m.heat!), `新写入记忆不该是 unused（实际 ${m.heat}）`);
    }
  });

  it('recordMemoryUse 5 分钟防刷 + :id/use 路由（view/count 返回 counted）', async () => {
    const rec = memStore.readMemories(SCOPE)[0]!;
    const relBefore = loadGroupCache(SCOPE, MEMORY_GROUP_KEY)?.hot_relations.find((r) => r.text === rec.relationKey);
    assert.ok(relBefore);
    const countBefore = relBefore!.useCount;

    const r = await call('POST', `/api/governance/memories/${rec.id}/use`, { scope: SCOPE });
    assert.equal(r.status, 200);
    assert.equal(r.body.ok, true);
    assert.equal(r.body.counted, true);
    // 刚写入（1 次）与刚计数在同一 5 分钟窗口内 → 防刷不增长，但计数链路可走通
    const relAfter = loadGroupCache(SCOPE, MEMORY_GROUP_KEY)?.hot_relations.find((rel) => rel.text === rec.relationKey);
    assert.ok(relAfter!.useCount >= countBefore, '防刷窗口内不减少');
    // 换一个未来时间点验证 recordMemoryUse 确实累加（绕过防刷）
    memory.recordMemoryUse(SCOPE, [rec.relationKey], Date.now() + 6 * 60 * 1000);
    const relLater = loadGroupCache(SCOPE, MEMORY_GROUP_KEY)?.hot_relations.find((rel) => rel.text === rec.relationKey);
    assert.equal(relLater!.useCount, countBefore + 1, '超过 5 分钟窗口记一次使用');

    const missing = await call('POST', '/api/governance/memories/m_not_exist/use', { scope: SCOPE });
    assert.equal(missing.status, 404);
    assert.equal(missing.body.code, 'MEMORY_NOT_FOUND');
  });

  it('computeMemoryHeats 全量分档每档合法；分片缺失不报错（按 unused）', async () => {
    const heats = memory.computeMemoryHeats(SCOPE, memStore.readMemories(SCOPE));
    assert.ok(heats.size >= 3);
    for (const v of heats.values()) {
      assert.ok(['emerging', 'hot', 'warm', 'cold', 'unused'].includes(v), `非法档位 ${v}`);
    }
    const empty = memory.computeMemoryHeats('not-a-real-scope-xyz', [{ relationKey: 'x' }]);
    assert.equal(empty.get('x') ?? 'unused', 'unused', '分片缺失按 unused');
  });
});

describe('C. ki_memory 单工具与登记', () => {
  it('create 返回 url（与 memoryUrl 一致）；update 整篇草稿缺字段报错；delete 走回收站', async () => {
    const created = await executeMemoryTool({
      scope: SCOPE, action: 'create', title: 'MCP 记忆', anchor: 'MCP', content: '来自 ki_memory 的记忆',
    });
    assert.equal(created.action, 'create');
    assert.equal(created.memory.title, 'MCP 记忆');
    assert.equal(created.memory.source, 'MCP ki_memory');
    // 测试环境未开 --web 时无 url 字段；若存在则必须等于 memoryUrl 输出
    const expectedUrl = memoryUrl({ scope: SCOPE, id: created.memory.id });
    if (created.url !== undefined) assert.equal(created.url, expectedUrl);

    await assert.rejects(
      () => executeMemoryTool({ scope: SCOPE, action: 'update', title: '只传标题' }),
      (err: any) => err.code === 'MEMORY_VALIDATION',
    );
    await assert.rejects(
      () => executeMemoryTool({ scope: SCOPE, action: 'update', id: created.memory.id, title: '只传标题' }),
      (err: any) => err.code === 'MEMORY_VALIDATION' && Boolean(err.details?.errors?.anchor) && Boolean(err.details?.errors?.content),
    );
    const upd = await executeMemoryTool({
      scope: SCOPE, action: 'update', id: created.memory.id,
      title: 'MCP 记忆（改）', anchor: 'MCP', content: '改后正文', keywords: ['k'], associations: [],
    });
    assert.equal(upd.changed, true);
    assert.equal(upd.memory.title, 'MCP 记忆（改）');

    await assert.rejects(
      () => executeMemoryTool({ scope: SCOPE, action: 'delete', id: created.memory.id, title: 'x' }),
      (err: any) => err.code === 'MEMORY_VALIDATION',
    );
    const del = await executeMemoryTool({ scope: SCOPE, action: 'delete', id: created.memory.id });
    assert.equal(del.deleted, true);
    assert.equal(del.url, undefined, 'delete 不返回 url');
    assert.equal(memStore.readMemories(SCOPE).some((m) => m.id === created.memory.id), false);
  });

  it('门禁：只读库拒写；只读 Token 会话不注册 ki_memory；能力表登记 knowledge.write', async () => {
    await assert.rejects(
      () => executeMemoryTool({ scope: SCOPE_RO, action: 'create', title: 't', anchor: 'a', content: 'c' }),
      (err: any) => err.code === 'SCOPE_READONLY',
    );
    const roServer = buildKiMcpServer({ id: 'ro', scopes: ['*'], readOnly: true } as never) as unknown as {
      _registeredTools?: Record<string, unknown>;
    };
    assert.equal(Object.keys(roServer._registeredTools ?? {}).includes('ki_memory'), false, '只读会话不注册 ki_memory');
    const rwServer = buildKiMcpServer(null) as unknown as { _registeredTools?: Record<string, unknown> };
    assert.equal(Object.keys(rwServer._registeredTools ?? {}).includes('ki_memory'), true, '写会话注册 ki_memory');
    const { TOOL_CAPABILITIES } = await import('../src/lib/auth/tool-permissions.js');
    assert.equal(TOOL_CAPABILITIES.ki_memory, 'knowledge.write');
  });

  it('memoryUrl 规则：scope+id 拼 /governance/memories；缺参或未开 web 返回 undefined', () => {
    assert.equal(memoryUrl({ scope: '', id: 'm_1' }), undefined);
    assert.equal(memoryUrl({ scope: 's', id: '' }), undefined);
    const rt = { webEnabled: true, publicUrl: undefined, publicBase: 'http://127.0.0.1:7433' } as never;
    assert.equal(memoryUrl({ scope: 'kisearch-memory', id: 'm_abc' }, undefined, rt), 'http://127.0.0.1:7433/governance/memories?scope=kisearch-memory&id=m_abc');
  });
});

describe('D. AI 查找：候选剔除记忆、总结追加记忆段', () => {
  it('记忆候选不进 candidates、进 memories，summary 追加「相关记忆」段且只追加一次', async () => {
    const caches = (): Map<string, { hot_relations: Array<{ text: string }> }> => new Map([
      ['__memory__', { hot_relations: [{ text: '冷热分区记忆' }] }],
      ['错误库', { hot_relations: [{ text: 'doc-a' }] }],
    ]);
    let round = 0;
    const stream = (async function* () {
      round += 1;
      if (round === 1) {
        yield {
          type: 'tool_calls',
          calls: [
            { id: 'c1', name: 'ki_get_module_info', arguments: JSON.stringify({ group: '错误库', relation: 'doc-a' }) },
            { id: 'c2', name: 'ki_get_module_info', arguments: JSON.stringify({ group: '__memory__', relation: '冷热分区记忆' }) },
          ],
        };
        return;
      }
      yield {
        type: 'content',
        text: JSON.stringify({
          summary: '最该先读 doc-a。',
          candidates: [
            { scope: SCOPE, group: '错误库', name: 'doc-a', why: '直接相关' },
            { scope: SCOPE, group: '__memory__', name: '冷热分区记忆', why: '记忆里讲过同一现象' },
          ],
          uncertainties: [],
          needMore: [],
        }),
      };
    }) as never;

    const res = await runDeepFindCore({
      event: { id: 'evt-1', title: '冷热问题', description: '', scope: SCOPE, stageKey: 's1' } as never,
      eventType: { name: 'bug 排查' },
      members: [],
      refs: [] as never,
      targets: [SCOPE],
      viewOf: () => null,
      prompt: '测试提示词',
      skills: [{ name: 'refs-locate', content: 'x', enabled: true }],
      usedKeys: new Set<string>(),
      llm: { apiKey: 'k', baseURL: 'http://127.0.0.1:1/v1', model: 'm' },
      runTool: async (name, a) => ({
        text: '{"doc":{"content":"正文"}}',
        ...(name === 'ki_get_module_info'
          ? { read: { scope: SCOPE, group: String(a.group ?? ''), name: String(a.relation ?? ''), truncated: false } }
          : {}),
      }),
      stream,
      cachesOf: caches,
    });

    assert.equal(res.candidates.some((c) => c.group === '__memory__'), false, '记忆不得进入参考候选');
    assert.equal(res.candidates.length, 1);
    assert.ok((res.memories ?? []).some((m) => m.title === '冷热分区记忆'), '记忆进入 memories');
    assert.match(res.summary ?? '', /相关记忆（\d+ 条）：/, '总结追加记忆段');
    assert.equal((res.summary ?? '').split('相关记忆（').length, 2, '记忆段只追加一次');
  });

  it('工具轨迹 memoryTrace（ki_search.memories）也会进入 memories 与 summary 记忆段（回归：去重集合不得提前 add）', async () => {
    let round = 0;
    const stream = (async function* () {
      round += 1;
      if (round === 1) {
        yield { type: 'tool_calls', calls: [{ id: 'c1', name: 'ki_search', arguments: JSON.stringify({ query: 'x', limit: 5 }) }] } as never;
        return;
      }
      yield { type: 'content', text: JSON.stringify({ summary: '模型结论', candidates: [], uncertainties: [], needMore: [] }) } as never;
    }) as never;
    const res = await runDeepFindCore({
      event: { id: 'evt-1', title: '冷热问题', description: '', scope: SCOPE, stageKey: 's1' } as never,
      eventType: null,
      members: [],
      refs: [] as never,
      targets: [SCOPE],
      viewOf: () => null,
      prompt: 'p',
      skills: [],
      usedKeys: new Set<string>(),
      llm: {},
      stream,
      cachesOf: () => new Map(),
      runTool: async () => ({
        text: JSON.stringify({ results: [], memories: [{ title: '轨迹记忆', anchor: '验收', content: '轨迹正文' }] }),
        memoryHits: [{ title: '轨迹记忆', anchor: '验收', content: '轨迹正文' }],
      }),
    });
    assert.ok((res.memories ?? []).some((m) => m.title === '轨迹记忆'), 'memoryTrace 应进入 memories');
    assert.match(res.summary ?? '', /相关记忆（1 条）：/);
    assert.match(res.summary ?? '', /【验收】轨迹记忆/);
  });
});
