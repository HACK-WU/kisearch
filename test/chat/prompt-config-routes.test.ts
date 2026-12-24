/**
 * prompt-config 路由级测试（对话配置层 · 批次 1 · 工作项 2）
 *
 * ═══ 为什么单开一个文件（而不是并进 prompt-config.test.ts）═══
 * `prompt-config.test.ts` 测的是**模块函数**（读/写/校验/注入）；
 * 本文件测的是**HTTP 路由契约**：状态码、`{ok,error,code,details}` 外壳、落盘副作用。
 * 两者失败原因完全不同（一个是逻辑错、一个是接线错），分开才能一眼定位。
 *
 * ═══ 手法（与 e2e-sr01-edit.test.ts 同模式）═══
 * 起真实 http server 挂 `handleChatRoutes`，`configSnapshot` 注入**临时 chatDir**
 * → 全程不碰真实 `~/.ki` 配置；断言同时读 HTTP 响应（契约）与磁盘（落盘真的发生）。
 *
 * 运行：`npx jiti test/chat/prompt-config-routes.test.ts`
 */

import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** 避开本机 daemon(7423) 与既有 e2e 端口（7489 / 7491） */
const PORT = 7493;
const BASE = `http://127.0.0.1:${PORT}`;

let root = '';
let chatDir = '';
let server: Server;
let handleChatRoutes: (req: never, res: never, url: URL, ctx: unknown) => Promise<boolean>;
/** 按请求覆盖 ctx（只读门禁用例）：缺省空对象 = 本地全权 */
let ctxExtra: Record<string, unknown> = {};

/** 配置文件落点（与 prompt-config.ts::promptConfigPath 同口径） */
const configFile = (): string => path.join(chatDir, 'prompt-config.json');

interface ApiRes {
  status: number;
  json: Record<string, unknown> | null;
  text: string;
}

async function api(method: string, p: string, body?: unknown): Promise<ApiRes> {
  const res = await fetch(`${BASE}${p}`, {
    method,
    ...(body !== undefined
      ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }
      : {}),
  });
  const text = await res.text();
  let json: Record<string, unknown> | null = null;
  try {
    json = text ? (JSON.parse(text) as Record<string, unknown>) : null;
  } catch {
    /* 非 JSON 响应保留 text，供断言看原文 */
  }
  return { status: res.status, json, text };
}

before(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'ki-prompt-cfg-routes-'));
  chatDir = path.join(root, 'chat');
  const mod = await import('../../src/lib/chat/chat-routes.js');
  handleChatRoutes = mod.handleChatRoutes as typeof handleChatRoutes;
  const cfgSnapshot = { dataDir: path.join(root, 'kb'), chatDir, _configPath: path.join(root, 'config.yaml') };
  // 视图定义与 config 同目录（getViewsPath = dirname(_configPath)/views.json）
  fs.writeFileSync(path.join(root, 'views.json'), JSON.stringify({
    version: 2,
    views: { authView: { id: 'v_test', members: ['alpha', 'beta'], revision: 0 } },
  }), 'utf8');

  server = createServer((rq, rs) => {
    void (async () => {
      // 注意：**不要**在这里预读 body —— handleChatRoutes 内部会读，预读会把流消费掉
      const url = new URL(rq.url ?? '/', BASE);
      const handled = await handleChatRoutes(rq as never, rs as never, url, {
        authScopes: null,
        configSnapshot: cfgSnapshot,
        // 只读门禁用例按请求覆盖（缺省不传 = 本地全权，与既有用例口径一致）
        ...ctxExtra,
      });
      if (!handled) {
        rs.writeHead(404, { 'Content-Type': 'application/json' });
        rs.end(JSON.stringify({ ok: false, code: 'NOT_HANDLED' }));
      }
    })();
  });
  await new Promise<void>((resolve) => server.listen(PORT, '127.0.0.1', resolve));
});

after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  fs.rmSync(root, { recursive: true, force: true });
});

// ─────────────────────────────────────────────────────────────

describe('GET /api/chat/prompt-config', () => {
  // ★ 顺序敏感：本用例必须在任何 PUT 之前跑（断言"从未配置过"的状态）
  it('未配置过 → 200，config 等于 defaults，issue 为 null（不是错误）', async () => {
    const r = await api('GET', '/api/chat/prompt-config');
    assert.equal(r.status, 200);
    assert.equal(r.json?.ok, true);
    assert.deepEqual(r.json?.config, r.json?.defaults, '未配置时 config 应等于内置默认');
    const config = r.json?.config as { prompt: { content: string }; skills: Array<{ content: string }> };
    assert.ok(config.prompt.content.trim().length > 0, '基础规则必须在编辑器中可见');
    assert.ok(config.skills[0].content.length > 1000, '返回场景检索 skill，而非旧的简短模板');
    assert.equal(r.json?.issue, null);
    assert.ok(!fs.existsSync(configFile()), '读接口不得创建配置文件');
  });

  it('codeRoots：无 scope → 空壳；带 scope → 形状正确；非法 scope → 400', async () => {
    const noScope = await api('GET', '/api/chat/prompt-config');
    assert.deepEqual(noScope.json?.codeRoots, { scope: null, isView: false, roots: [], skipped: [] });

    const withScope = await api('GET', '/api/chat/prompt-config?scope=default');
    const cr = withScope.json?.codeRoots as Record<string, unknown>;
    assert.equal(cr.scope, 'default');
    assert.equal(typeof cr.isView, 'boolean');
    assert.ok(Array.isArray(cr.roots));
    assert.ok(Array.isArray(cr.skipped));

    const bad = await api('GET', '/api/chat/prompt-config?scope=bad%2Fscope');
    assert.equal(bad.status, 400);
    assert.equal(bad.json?.code, 'INVALID_SCOPE');
  });

  it('limits 与 toolGroups 由服务端下发（前端不必硬编码上限，更不该硬编码工具名）', async () => {
    const r = await api('GET', '/api/chat/prompt-config');
    const limits = r.json?.limits as Record<string, number>;
    assert.equal(limits.promptMaxChars, 4000);
    assert.equal(limits.skillMaxChars, 8000);
    assert.equal(limits.maxSkills, 20);
    assert.equal(typeof limits.skillNameMaxChars, 'number');

    // 工具分组（工作项 4 落地时补下发）：顺序固定 + 总数 = 代码里真实注册的工具数
    const groups = r.json?.toolGroups as Array<{ key: string; danger: boolean; names: string[]; descs: Record<string, string> }>;
    assert.deepEqual(groups.map((g) => g.key), ['read', 'code', 'write', 'delete']);
    assert.deepEqual(groups.map((g) => g.danger), [false, false, true, true], '只读与源码只读不是危险组');
    /*
     * 不硬编码总数（2026-11-19）：工具增减过一次，硬编码 14 让这条用例常红，
     * 与真实契约（"下发必须与代码里注册的一致"）也无关。改为与源码常量对照。
     */
    const { MCP_TOOL_GROUPS } = await import('../../src/lib/chat/prompt-config.js');
    assert.equal(
      groups.reduce((n, g) => n + g.names.length, 0),
      MCP_TOOL_GROUPS.reduce((n, g) => n + g.names.length, 0),
      '下发的工具总数必须与代码里真实注册的工具数一致',
    );

    // 走查 #7：每个工具都要有非空短描述（配置层工具行的说明文案，SSOT 在服务端）
    for (const g of groups) {
      for (const n of g.names) {
        assert.ok(typeof g.descs[n] === 'string' && g.descs[n].length > 0, `工具 ${n} 缺少描述`);
      }
    }
  });

  it('文件损坏 → 200 + config 回退默认 + issue 非 null（fail-loud 不静默）', async () => {
    fs.mkdirSync(chatDir, { recursive: true });
    fs.writeFileSync(configFile(), '{ 这不是 JSON', 'utf-8');
    const r = await api('GET', '/api/chat/prompt-config');
    assert.equal(r.status, 200);
    assert.deepEqual(r.json?.config, r.json?.defaults, '损坏时应回退默认');
    assert.match(String(r.json?.issue), /JSON/, 'issue 要说明原因');
    fs.rmSync(configFile(), { force: true });
  });
});

describe('PUT /api/chat/prompt-config', () => {
  it('合法输入 → 200，落盘，再 GET 能读回同一份', async () => {
    const next = {
      prompt: { content: '你是 kisearch 助手。' },
      skills: [
        { id: 'builtin-retrieval', name: 'knowledge-retrieval', content: '内置默认内容（被改过）', enabled: true },
        // skill 名必须是英文（现行校验规则）：中文名会被 PROMPT_CONFIG_INVALID 拒掉
        { id: 'deploy-search', name: 'deploy-search', content: '先 ki_query_group 看结构。', enabled: true },
      ],
      tools: { ki_search: true, ki_store: true },
    };
    const put = await api('PUT', '/api/chat/prompt-config', next);
    assert.equal(put.status, 200);
    assert.equal(put.json?.ok, true);

    // 落盘副作用（不是只看响应）
    assert.ok(fs.existsSync(configFile()), 'PUT 应把配置写到 chatDir/prompt-config.json');
    const onDisk = JSON.parse(fs.readFileSync(configFile(), 'utf-8')) as { prompt: { content: string } };
    assert.equal(onDisk.prompt.content, '你是 kisearch 助手。');

    // 读回一致
    const got = await api('GET', '/api/chat/prompt-config');
    const cfg = got.json?.config as { prompt: { content: string }; skills: Array<{ id: string }>; tools: Record<string, boolean> };
    assert.equal(cfg.prompt.content, '你是 kisearch 助手。');
    // 提交的两个 skill 必须按原顺序保留在前；其余是服务端自动补齐的内置 skill（数量会随版本增加，不硬编码全表）
    assert.deepEqual(cfg.skills.map((s) => s.id).slice(0, 2), ['builtin-retrieval', 'deploy-search']);
    assert.equal(cfg.tools.ki_store, true);
  });

  it('内置与否由服务端决定：客户端传 builtin:false 也被纠正为 true', async () => {
    const put = await api('PUT', '/api/chat/prompt-config', {
      skills: [{ id: 'builtin-retrieval', name: 'knowledge-retrieval', content: 'x', builtin: false, enabled: true }],
    });
    assert.equal(put.status, 200);
    const saved = put.json?.config as { skills: Array<{ id: string; builtin: boolean }> };
    assert.equal(saved.skills.find((s) => s.id === 'builtin-retrieval')?.builtin, true);
  });

  it('提示词超长 → 400 PROMPT_CONFIG_INVALID，details 指向 prompt.content，且不落盘', async () => {
    const before = fs.existsSync(configFile()) ? fs.readFileSync(configFile(), 'utf-8') : null;
    const r = await api('PUT', '/api/chat/prompt-config', { prompt: { content: 'x'.repeat(4001) } });
    assert.equal(r.status, 400);
    assert.equal(r.json?.ok, false);
    assert.equal(r.json?.code, 'PROMPT_CONFIG_INVALID');
    const details = r.json?.details as Array<{ field: string; message: string }>;
    assert.ok(details.some((d) => d.field === 'prompt.content'), `details 应指向 prompt.content：${JSON.stringify(details)}`);
    const after_ = fs.existsSync(configFile()) ? fs.readFileSync(configFile(), 'utf-8') : null;
    assert.equal(after_, before, '校验失败不得落盘（半截写入会污染后续生成）');
  });

  it('未知工具名 → 400，details 指向该工具（拼错名字不静默丢弃）', async () => {
    const r = await api('PUT', '/api/chat/prompt-config', { tools: { ki_serach: true } });
    assert.equal(r.status, 400);
    assert.equal(r.json?.code, 'PROMPT_CONFIG_INVALID');
    const details = r.json?.details as Array<{ field: string }>;
    assert.ok(details.some((d) => d.field === 'tools.ki_serach'), JSON.stringify(details));
  });

  it('传空 skills 数组 → 200，内置 skill 自动补齐（内置可禁用不可删除）', async () => {
    const r = await api('PUT', '/api/chat/prompt-config', { skills: [] });
    assert.equal(r.status, 200);
    // 现行规则：空数组按"没传"处理并补回内置 skill，而不是报错
    const saved = r.json?.config as { skills: Array<{ id: string; builtin: boolean }> };
    const builtin = saved.skills.find((s) => s.id === 'builtin-retrieval');
    assert.ok(builtin, `内置 skill 必须被补齐：${JSON.stringify(saved.skills.map((s) => s.id))}`);
    assert.equal(builtin?.builtin, true);
  });

  it('skill 重名 → 400，details 指向 name', async () => {
    const r = await api('PUT', '/api/chat/prompt-config', {
      skills: [
        { id: 'builtin-retrieval', name: '同名', content: 'a', enabled: true },
        { id: 'other', name: '同名', content: 'b', enabled: true },
      ],
    });
    assert.equal(r.status, 400);
    const details = r.json?.details as Array<{ field: string }>;
    assert.ok(details.some((d) => d.field.endsWith('.name')), JSON.stringify(details));
  });

  it('请求体不是合法 JSON → 400（错误外壳与其他接口一致）', async () => {
    const res = await fetch(`${BASE}/api/chat/prompt-config`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: '{ 坏 JSON',
    });
    assert.equal(res.status, 400);
    const body = (await res.json()) as { ok: boolean; code: string };
    assert.equal(body.ok, false);
    assert.equal(body.code, 'API_ERROR');
  });

  it('PUT {} → 200 且内容回到默认（整体替换语义）', async () => {
    const r = await api('PUT', '/api/chat/prompt-config', {});
    assert.equal(r.status, 200);
    const got = await api('GET', '/api/chat/prompt-config');
    const cfg = got.json?.config as {
      prompt: { content: string };
      skills: Array<{ id: string; content: string }>;
      tools: Record<string, boolean>;
    };
    const def = got.json?.defaults as typeof cfg;
    // 注意：不能整体 deepEqual —— `at` 由服务端打本次写入时间（有意区分"改过"与"没改过"），
    // 前端「恢复默认」的判定也应比较内容而不是整对象（口径见 plan.md 决策 #7）。
    assert.equal(cfg.prompt.content, def.prompt.content, '基础提示词应回到当前默认规则');
    assert.deepEqual(cfg.skills.map((s) => [s.id, s.content]), def.skills.map((s) => [s.id, s.content]));
    assert.deepEqual(cfg.tools, def.tools, '工具开关应回到默认（只读开、写删关）');
  });
});

/**
 * 只读门禁（2026-11-15 · AI 设置入口）
 *
 * 此前 PUT 只看「是否持有全 scope」—— viewer 角色若拿到 all-scope token 仍能改全局 AI 配置。
 * 本组锁住能力维度：缺 `knowledge.write` 一律 403，且**不落盘**。
 */
describe('PUT /api/chat/prompt-config · 只读能力门禁', () => {
  it('capabilities 缺 knowledge.write → 403，且请求被拒时不落盘', async () => {
    const before = fs.existsSync(configFile()) ? fs.readFileSync(configFile(), 'utf-8') : null;
    ctxExtra = { capabilities: new Set(['knowledge.read', 'chat.use']) };
    try {
      const r = await api('PUT', '/api/chat/prompt-config', { prompt: { content: '只读不该写进来' } });
      assert.equal(r.status, 403);
      assert.match(String(r.json?.error ?? ''), /knowledge\.write/, '错误文案要点明缺哪个能力');
      const after2 = fs.existsSync(configFile()) ? fs.readFileSync(configFile(), 'utf-8') : null;
      assert.equal(after2, before, '被拒的请求不得改动配置文件');
    } finally {
      ctxExtra = {};
    }
  });

  it('capabilities 含 knowledge.write → 放行（能力与 scope 两道都要过）', async () => {
    ctxExtra = { capabilities: new Set(['knowledge.read', 'knowledge.write']) };
    try {
      const r = await api('PUT', '/api/chat/prompt-config', { prompt: { content: '有写权限应放行' } });
      assert.equal(r.status, 200);
    } finally {
      ctxExtra = {};
    }
  });
});

describe('护栏自检（可脚本化）', () => {
  it('守 #1：冻结契约未被改动（chat-contract.ts 不含本轮新增错误码）', () => {
    const contract = fs.readFileSync(
      path.join(import.meta.dirname, '..', '..', 'src', 'lib', 'chat', 'chat-contract.ts'),
      'utf-8',
    );
    assert.equal(
      contract.includes('PROMPT_CONFIG_INVALID'),
      false,
      'PROMPT_CONFIG_INVALID 必须仍是 chat-routes.ts 的本地常量（契约冻结期不得并入）',
    );
  });
});

describe('GET /prompt-config?scope=视图 · authScopes 收紧', () => {
  const rootsOf = (r: ApiRes): {
    isView: boolean;
    roots: unknown[];
    skipped: Array<{ label: string; reason: string }>;
  } => r.json?.codeRoots as {
    isView: boolean;
    roots: unknown[];
    skipped: Array<{ label: string; reason: string }>;
  };

  it('受限 Token 成员不全 → forbidden，不返回目录', async () => {
    ctxExtra = { authScopes: ['alpha'] };
    try {
      const cr = rootsOf(await api('GET', '/api/chat/prompt-config?scope=authView'));
      assert.equal(cr.isView, true);
      assert.deepEqual(cr.roots, []);
      assert.deepEqual(cr.skipped, [{ label: 'authView', reason: 'forbidden' }]);
    } finally {
      ctxExtra = {};
    }
  });

  it('成员全部在授权范围 → 不返回 forbidden', async () => {
    ctxExtra = { authScopes: ['alpha', 'beta'] };
    try {
      const cr = rootsOf(await api('GET', '/api/chat/prompt-config?scope=authView'));
      assert.equal(cr.isView, true);
      assert.ok(cr.skipped.every((item) => item.reason !== 'forbidden'));
    } finally {
      ctxExtra = {};
    }
  });

  it('显式授权视图名（成员不全）→ 放行', async () => {
    ctxExtra = { authScopes: ['authView'] };
    try {
      const cr = rootsOf(await api('GET', '/api/chat/prompt-config?scope=authView'));
      assert.ok(cr.skipped.every((item) => item.reason !== 'forbidden'));
    } finally {
      ctxExtra = {};
    }
  });

  it('非视图 scope 不在授权范围 → forbidden（原行为不变）', async () => {
    ctxExtra = { authScopes: ['alpha'] };
    try {
      const cr = rootsOf(await api('GET', '/api/chat/prompt-config?scope=beta'));
      assert.deepEqual(cr.skipped, [{ label: 'beta', reason: 'forbidden' }]);
    } finally {
      ctxExtra = {};
    }
  });
});

describe('模型配置列表 shared.models（2026-12-17 · REQ-20261217-001）', () => {
  it('PUT shared.models + activeModelId → 落盘含 apiKey；响应与 GET 均脱敏（无 apiKey 明文）+ llmApiKeySetIds', async () => {
    const put = await api('PUT', '/api/chat/prompt-config', {
      prompt: { content: '你是 kisearch 助手。' },
      shared: {
        targetDirs: { byScope: {} },
        models: [
          { id: 'm1', model: 'deepseek-v4', baseURL: 'https://ov.example/v1', apiKey: 'sk-secret-123', supportsImages: true },
          { id: 'm2', model: 'qwen-max', baseURL: 'https://q.example/v1' },
        ],
        activeModelId: 'm1',
      },
    });
    assert.equal(put.status, 200);
    assert.ok(!put.text.includes('sk-secret-123'), 'PUT 响应不得回显 apiKey');
    const onDisk = JSON.parse(fs.readFileSync(configFile(), 'utf-8')) as { shared?: { models?: Array<Record<string, unknown>>; activeModelId?: string } };
    assert.equal(onDisk.shared?.models?.find((m) => m.id === 'm1')?.apiKey, 'sk-secret-123');
    assert.equal(onDisk.shared?.activeModelId, 'm1');

    const got = await api('GET', '/api/chat/prompt-config');
    assert.ok(!got.text.includes('sk-secret-123'), 'GET 响应不得回显 apiKey');
    const cfg = got.json?.config as { shared?: { models?: Array<Record<string, unknown>>; activeModelId?: string } };
    assert.equal(cfg.shared?.models?.length, 2);
    assert.equal('apiKey' in (cfg.shared?.models?.[0] ?? {}), false, 'GET 脱敏：条目不回传 apiKey');
    assert.equal(cfg.shared?.activeModelId, 'm1');
    assert.deepEqual(got.json?.llmApiKeySetIds, ['m1']);
  });

  it('脱敏后回传（条目不带 apiKey）→ 按 id 保留既有密钥；新条目无密钥', async () => {
    const got = await api('GET', '/api/chat/prompt-config');
    const cfg = got.json?.config as { shared: { targetDirs: unknown; models: Array<Record<string, unknown>>; activeModelId?: string } };
    const models = cfg.shared.models.map((m) => (m.id === 'm1' ? { ...m, model: 'deepseek-v4-renamed' } : m));
    const put = await api('PUT', '/api/chat/prompt-config', {
      prompt: { content: '你是 kisearch 助手。' },
      shared: { ...cfg.shared, models: [...models, { id: 'm3', model: 'glm', baseURL: 'https://g.example/v1' }] },
    });
    assert.equal(put.status, 200);
    const onDisk = JSON.parse(fs.readFileSync(configFile(), 'utf-8')) as { shared?: { models?: Array<Record<string, unknown>> } };
    const m1 = onDisk.shared?.models?.find((m) => m.id === 'm1');
    assert.equal(m1?.apiKey, 'sk-secret-123', '缺省 apiKey 必须沿用既有值（按 id）');
    assert.equal(m1?.model, 'deepseek-v4-renamed');
    assert.equal(onDisk.shared?.models?.find((m) => m.id === 'm3')?.apiKey, undefined);
  });

  it('删除启用中条目 → activeModelId 清空；llmApiKeySetIds 不再含它', async () => {
    const put = await api('PUT', '/api/chat/prompt-config', {
      prompt: { content: '你是 kisearch 助手。' },
      shared: { targetDirs: { byScope: {} }, models: [{ id: 'm2', model: 'qwen-max', baseURL: 'https://q.example/v1' }] },
    });
    assert.equal(put.status, 200);
    const onDisk = JSON.parse(fs.readFileSync(configFile(), 'utf-8')) as { shared?: { models?: unknown[]; activeModelId?: string } };
    assert.equal(onDisk.shared?.activeModelId, undefined);
    assert.equal(onDisk.shared?.models?.length, 1);
    const got = await api('GET', '/api/chat/prompt-config');
    assert.deepEqual(got.json?.llmApiKeySetIds, []);
  });

  it('旧标签页兼容：提交 shared 但不带 models 键 → 沿用磁盘模型（不清空）', async () => {
    // 自带 seed：不依赖上一条用例留下的磁盘状态（对调顺序也得成立）
    const seed = await api('PUT', '/api/chat/prompt-config', {
      prompt: { content: '你是 kisearch 助手。' },
      shared: {
        targetDirs: { byScope: {} },
        models: [{ id: 'm8', model: 'glm-8', baseURL: 'https://g.example/v1', apiKey: 'sk-m8' }],
        activeModelId: 'm8',
      },
    });
    assert.equal(seed.status, 200);
    const put = await api('PUT', '/api/chat/prompt-config', {
      prompt: { content: '你是 kisearch 助手。' },
      shared: { targetDirs: { byScope: {} } },
    });
    assert.equal(put.status, 200);
    const onDisk = JSON.parse(fs.readFileSync(configFile(), 'utf-8')) as { shared?: { models?: Array<Record<string, unknown>>; activeModelId?: string } };
    assert.equal(onDisk.shared?.models?.length, 1, '键缺省 = 本次不涉及，模型列表必须原样保留');
    assert.equal(onDisk.shared?.models?.[0]?.apiKey, 'sk-m8', '继承来的条目不得丢密钥');
    assert.equal(onDisk.shared?.activeModelId, 'm8', '启用项须一并沿用');
  });

  it('显式清空：提交 models: [] → 落盘不再含模型列表', async () => {
    const put = await api('PUT', '/api/chat/prompt-config', {
      prompt: { content: '你是 kisearch 助手。' },
      shared: { targetDirs: { byScope: {} }, models: [] },
    });
    assert.equal(put.status, 200);
    const onDisk = JSON.parse(fs.readFileSync(configFile(), 'utf-8')) as { shared?: { models?: unknown[]; activeModelId?: string } };
    assert.equal(onDisk.shared?.models, undefined, '删到空要能真删掉（显式空数组 = 清空）');
    assert.equal(onDisk.shared?.activeModelId, undefined);
  });

  it('提交 models 但不带 activeModelId → 不复原磁盘启用项（「切回部署默认」不得静默失效）', async () => {
    const seed = await api('PUT', '/api/chat/prompt-config', {
      prompt: { content: '你是 kisearch 助手。' },
      shared: {
        targetDirs: { byScope: {} },
        models: [{ id: 'm7', model: 'glm-7', baseURL: 'https://g.example/v1' }],
        activeModelId: 'm7',
      },
    });
    assert.equal(seed.status, 200);
    // ④ 卡片点「部署默认」开关 = 提交完整 models、删掉 activeModelId 键
    const put = await api('PUT', '/api/chat/prompt-config', {
      prompt: { content: '你是 kisearch 助手。' },
      shared: { targetDirs: { byScope: {} }, models: [{ id: 'm7', model: 'glm-7', baseURL: 'https://g.example/v1' }] },
    });
    assert.equal(put.status, 200);
    const onDisk = JSON.parse(fs.readFileSync(configFile(), 'utf-8')) as { shared?: { models?: unknown[]; activeModelId?: string } };
    assert.equal(onDisk.shared?.activeModelId, undefined, '本次提交了 models ⇒ 启用项按本次输入走，不得从磁盘复原');
    assert.equal(onDisk.shared?.models?.length, 1);
  });

  it('条目 apiKey: null = 显式清除（不被按 id 继承补回）', async () => {
    const seed = await api('PUT', '/api/chat/prompt-config', {
      prompt: { content: '你是 kisearch 助手。' },
      shared: {
        targetDirs: { byScope: {} },
        models: [{ id: 'm5', model: 'glm-5', baseURL: 'https://g.example/v1', apiKey: 'sk-m5' }],
      },
    });
    assert.equal(seed.status, 200);
    // GET 脱敏后回传（不含 apiKey）+ 显式 null = 清除
    const put = await api('PUT', '/api/chat/prompt-config', {
      prompt: { content: '你是 kisearch 助手。' },
      shared: {
        targetDirs: { byScope: {} },
        models: [{ id: 'm5', model: 'glm-5', baseURL: 'https://g.example/v1', apiKey: null }],
      },
    });
    assert.equal(put.status, 200);
    const onDisk = JSON.parse(fs.readFileSync(configFile(), 'utf-8')) as { shared?: { models?: Array<Record<string, unknown>> } };
    assert.equal('apiKey' in (onDisk.shared?.models?.[0] ?? {}), false, 'null 必须真清除，不能被继承补回');
    const got = await api('GET', '/api/chat/prompt-config');
    assert.deepEqual(got.json?.llmApiKeySetIds, []);
  });

  it('只提交 activeModelId（不带 models 键）→ 指向盘上存在条目不得报 400（审查 Q4）', async () => {
    const seed = await api('PUT', '/api/chat/prompt-config', {
      prompt: { content: '你是 kisearch 助手。' },
      shared: {
        targetDirs: { byScope: {} },
        models: [
          { id: 'm3', model: 'glm-3', baseURL: 'https://g.example/v1' },
          { id: 'm4', model: 'glm-4', baseURL: 'https://g.example/v1' },
        ],
        activeModelId: 'm3',
      },
    });
    assert.equal(seed.status, 200);
    const put = await api('PUT', '/api/chat/prompt-config', {
      prompt: { content: '你是 kisearch 助手。' },
      shared: { targetDirs: { byScope: {} }, activeModelId: 'm4' },
    });
    assert.equal(put.status, 200, put.text);
    const onDisk = JSON.parse(fs.readFileSync(configFile(), 'utf-8')) as { shared?: { models?: unknown[]; activeModelId?: string } };
    assert.equal(onDisk.shared?.activeModelId, 'm4');
    assert.equal(onDisk.shared?.models?.length, 2, '整表须原样沿用');
  });

  it('models[*].contextChars 超上界 → 400（与对话域同一护栏，审查 Q5）', async () => {
    const put = await api('PUT', '/api/chat/prompt-config', {
      prompt: { content: '你是 kisearch 助手。' },
      shared: {
        targetDirs: { byScope: {} },
        models: [{ id: 'm6', model: 'glm-6', baseURL: 'https://g.example/v1', contextChars: 1_000_000_000 }],
      },
    });
    assert.equal(put.status, 400);
    assert.ok(put.text.includes('contextChars'), put.text);
  });

  it('旧前端只提交 analysis 旧键、完全不提交 shared → 模型列表与启用项仍保留', async () => {
    const seed = await api('PUT', '/api/chat/prompt-config', {
      prompt: { content: '你是 kisearch 助手。' },
      shared: { targetDirs: { byScope: {} }, models: [{ id: 'm9', model: 'glm-9', baseURL: 'https://g.example/v1' }], activeModelId: 'm9' },
    });
    assert.equal(seed.status, 200);
    // 2026-11 之前的前端把代码目录 / 关联库写在 `analysis.*`，整份 PUT 时根本不带 `shared` 键
    const put = await api('PUT', '/api/chat/prompt-config', {
      prompt: { content: '你是 kisearch 助手。' },
      analysis: { targetDirs: { byScope: {} }, scopeLinks: [] },
    });
    assert.equal(put.status, 200);
    const onDisk = JSON.parse(fs.readFileSync(configFile(), 'utf-8')) as { shared?: { models?: unknown[]; activeModelId?: string } };
    assert.equal(onDisk.shared?.models?.length, 1, 'legacy 通道同样不得清空模型（auto-review Q2）');
    assert.equal(onDisk.shared?.activeModelId, 'm9', '启用项须一并沿用');
  });
});

describe('find.waitOnCreate 与统一 LLM 状态源（2026-12-24 · REQ-20261224-002 收敛）', () => {
  it('waitOnCreate 落盘并可读回；prompt-config 不再重复下发 llmReady，统一由 /api/chat/config.enabled 提供', async () => {
    const got = await api('GET', '/api/chat/prompt-config');
    assert.equal(got.status, 200);
    assert.equal(got.json?.llmReady, undefined, '已收敛双源：prompt-config 不再下发 llmReady（统一走 /api/chat/config.enabled）');

    const put = await api('PUT', '/api/chat/prompt-config', {
      prompt: { content: '你是 kisearch 助手。' },
      find: { waitOnCreate: false },
    });
    assert.equal(put.status, 200, put.text);
    assert.equal(put.json?.llmReady, undefined, 'PUT 响应同样不再回传 llmReady');
    const saved = put.json?.config as { find?: { waitOnCreate?: boolean } };
    assert.equal(saved.find?.waitOnCreate, false, '显式 false 必须写回');

    const back = await api('GET', '/api/chat/prompt-config');
    assert.equal((back.json?.config as { find?: { waitOnCreate?: boolean } }).find?.waitOnCreate, false);

    const chatCfg = await api('GET', '/api/chat/config');
    assert.equal(chatCfg.status, 200);
    assert.equal(chatCfg.json?.enabled, false, '公共 Hook 读的 /api/chat/config.enabled 在未配模型时为 false');
  });
});

describe('readLlmReadyFromConfig（生产自动触发桥读取函数，REQ-20261224-002）', () => {
  it('无模型 → false；启用界面模型三要素齐全 → true；读配置抛错 → fail-open true（不污染真实配置）', async () => {
    const { readLlmReadyFromConfig } = await import('../../src/lib/chat/llm-client.js');
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'llm-ready-unit-'));
    const fakeCfg = { chatDir: tmpDir, dataDir: tmpDir, _configPath: path.join(tmpDir, 'config.yaml') };
    try {
      assert.equal(readLlmReadyFromConfig((() => fakeCfg) as never), false, '无 llm 段且无界面模型 → 未配置');
      fs.writeFileSync(path.join(tmpDir, 'prompt-config.json'), JSON.stringify({
        shared: {
          models: [{ id: 'm1', model: 'test-llm', baseURL: 'http://127.0.0.1:11434/v1', apiKey: 'sk-test-0000' }],
          activeModelId: 'm1',
        },
      }), 'utf-8');
      assert.equal(readLlmReadyFromConfig((() => fakeCfg) as never), true, '界面启用模型三要素齐全 → 已配置');
      assert.equal(readLlmReadyFromConfig((() => { throw new Error('boom'); }) as never), true, '读盘异常 fail-open true');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
