/**
 * mcp-http 单元测试 —— HTTP 共享单例模式
 *
 * 覆盖：
 *   - isLoopbackHost 判定（回环免鉴权的依据）
 *   - /healthz 免鉴权探活（单例复用的基础）
 *   - 回环绑定（authEnabled=false）：无 Token 也能 initialize
 *   - 非回环绑定（authEnabled=true）：无/错 Token → 401，正确 Token → 200 + sessionId
 *   - 会话隔离：两次 initialize 得到不同 sessionId，共享同一进程
 *   - probeHealthz：实例在线返回 true，端口关闭返回 false（幂等单例判定）
 *
 * 运行：npx jiti test/mcp-http.test.ts
 */

import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';

import {
  createMcpHttpServer,
  isLoopbackHost,
  probeHealthz,
  fetchHealthz,
  describeListenError,
  DEFAULT_MCP_HTTP_PORT,
  getHttpLockPath,
} from '../src/lib/mcp-http.js';
import { resolveHostIdentity, type HostIdentity } from '../src/lib/host-identity.js';
import { daemonIdentityFingerprint } from '../src/lib/scope-collection.js';
import type { TokenAuth } from '../src/lib/mcp-token.js';

// ─── 测试用最小 McpServer 工厂（不触碰向量引擎） ───
function buildTestServer(_auth: TokenAuth | null = null): McpServer {
  const server = new McpServer({ name: 'kisearch', version: '0.0.0-test' });
  server.tool('ping', 'test ping', {}, async () => ({
    content: [{ type: 'text', text: 'pong' }],
  }));
  // 模拟枚举类无参工具（schema 为 {}），用于验证 HTTP 闸门对白名单工具的豁免
  server.tool('ki_scope_list', 'test scope list', {}, async () => ({
    content: [{ type: 'text', text: JSON.stringify({ scopes: [] }) }],
  }));
  return server;
}

interface TestHandle {
  base: string;
  port: number;
  close: () => Promise<void>;
}

async function startTestServer(
  opts: {
    authEnabled: boolean;
    token?: string;
    maxSessions?: number;
    advertiseAddr?: { host: string; port: number };
    clientAddr?: string;
    resolveTokenAuth?: (token: string) => TokenAuth | undefined;
    buildServer?: (auth: TokenAuth | null) => McpServer;
    /** 启动 host 的语义快照（REQ-20261214-001）；不传 = 不启用 Host 校验 */
    hostIdentity?: HostIdentity;
    /** Host 拒绝形态（缺省 forbid）：drop = 直接断连 */
    hostReject?: 'forbid' | 'drop';
  } = { authEnabled: false },
): Promise<TestHandle> {
  const { httpServer, closeAllSessions } = createMcpHttpServer({
    authEnabled: opts.authEnabled,
    token: opts.token,
    maxSessions: opts.maxSessions,
    advertiseAddr: opts.advertiseAddr,
    hostIdentity: opts.hostIdentity,
    hostReject: opts.hostReject,
    // 测试注入客户端地址：缺省为本地回环（127.0.0.1）；传入 clientAddr 模拟远程来源以验证远程鉴权
    resolveClientAddr: () => opts.clientAddr ?? '127.0.0.1',
    resolveTokenAuth: opts.resolveTokenAuth,
    buildServer: opts.buildServer ?? buildTestServer,
  });
  await new Promise<void>((resolve) =>
    httpServer.listen(0, '127.0.0.1', () => resolve()),
  );
  const addr = httpServer.address() as AddressInfo;
  const base = `http://127.0.0.1:${addr.port}`;
  return {
    base,
    port: addr.port,
    close: async () => {
      await closeAllSessions();
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    },
  };
}

/** 发一个 initialize 请求，返回状态码与 mcp-session-id（不解析 SSE 正文） */
async function initialize(
  base: string,
  token?: string,
): Promise<{ status: number; sid: string | null }> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Accept: 'application/json, text/event-stream',
  };
  if (token) headers['Authorization'] = `Bearer ${token}`;
  const res = await fetch(`${base}/mcp`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-06-18',
        capabilities: {},
        clientInfo: { name: 'test-client', version: '1.0.0' },
      },
    }),
  });
  const sid = res.headers.get('mcp-session-id');
  try {
    await res.body?.cancel();
  } catch {
    /* 忽略 */
  }
  return { status: res.status, sid };
}

/** 发一个 tools/call 请求（带 sessionId），返回状态码 */
async function callTool(
  base: string,
  sid: string,
  token: string | undefined,
  scope: string,
): Promise<{ status: number }> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Accept: 'application/json, text/event-stream',
    'mcp-session-id': sid,
  };
  if (token) headers['Authorization'] = `Bearer ${token}`;
  const res = await fetch(`${base}/mcp`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'ping', arguments: { scope } },
    }),
  });
  try {
    await res.body?.cancel();
  } catch {
    /* 忽略 */
  }
  return { status: res.status };
}

/** 发一个 tools/call 请求并读取响应体文本（用于验证 403 脱敏：响应体不含 scope 名） */
async function callToolReadBody(
  base: string,
  sid: string,
  token: string | undefined,
  scope: string,
): Promise<{ status: number; body: string }> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Accept: 'application/json, text/event-stream',
    'mcp-session-id': sid,
  };
  if (token) headers['Authorization'] = `Bearer ${token}`;
  const res = await fetch(`${base}/mcp`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'ping', arguments: { scope } },
    }),
  });
  const body = await res.text();
  return { status: res.status, body };
}

/** 发一个 JSON-RPC batch 请求（含两个 tools/call），返回状态码（用于验证 batch 越权绕过被拦截） */
async function callToolBatch(
  base: string,
  sid: string,
  token: string | undefined,
  scopes: [string, string],
): Promise<{ status: number }> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Accept: 'application/json, text/event-stream',
    'mcp-session-id': sid,
  };
  if (token) headers['Authorization'] = `Bearer ${token}`;
  const res = await fetch(`${base}/mcp`, {
    method: 'POST',
    headers,
    body: JSON.stringify([
      { jsonrpc: '2.0', id: 10, method: 'tools/call', params: { name: 'ping', arguments: { scope: scopes[0] } } },
      { jsonrpc: '2.0', id: 11, method: 'tools/call', params: { name: 'ping', arguments: { scope: scopes[1] } } },
    ]),
  });
  try {
    await res.body?.cancel();
  } catch {
    /* 忽略 */
  }
  return { status: res.status };
}

/** 发一个任意 tools/call 请求（自定义工具名与 arguments），返回状态码与响应体 */
async function callToolRaw(
  base: string,
  sid: string,
  token: string | undefined,
  name: string,
  args?: Record<string, unknown>,
): Promise<{ status: number; body: string }> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Accept: 'application/json, text/event-stream',
    'mcp-session-id': sid,
  };
  if (token) headers['Authorization'] = `Bearer ${token}`;
  const params: Record<string, unknown> = { name };
  if (args !== undefined) params.arguments = args;
  const res = await fetch(`${base}/mcp`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params,
    }),
  });
  const body = await res.text();
  return { status: res.status, body };
}

// ─── A. isLoopbackHost ───

describe('isLoopbackHost', () => {
  it('回环地址判定为 true', () => {
    assert.equal(isLoopbackHost('127.0.0.1'), true);
    assert.equal(isLoopbackHost('localhost'), true);
    assert.equal(isLoopbackHost('::1'), true);
    assert.equal(isLoopbackHost('LOCALHOST'), true);
  });
  it('非回环地址判定为 false', () => {
    assert.equal(isLoopbackHost('0.0.0.0'), false);
    assert.equal(isLoopbackHost('192.168.1.10'), false);
    assert.equal(isLoopbackHost('::'), false);
  });
});

describe('默认端口常量', () => {
  it('DEFAULT_MCP_HTTP_PORT 为 7423', () => {
    assert.equal(DEFAULT_MCP_HTTP_PORT, 7423);
  });
});

describe('HTTP lock 身份隔离', () => {
  it('不同 vectorDir/dataDir 使用不同 lock 路径', () => {
    const a = { vectorDir: '/tmp/vector-a', dataDir: '/tmp/kb-a' } as any;
    const b = { vectorDir: '/tmp/vector-b', dataDir: '/tmp/kb-b' } as any;
    assert.equal(getHttpLockPath(a), path.join(process.env.HOME!, '.ki', `mcp-http-${daemonIdentityFingerprint(a)}.lock`));
    assert.notEqual(getHttpLockPath(a), getHttpLockPath(b));
  });
});

// ─── B. /healthz 免鉴权 ───

describe('/healthz 探活', () => {
  let srv: TestHandle;
  before(async () => {
    srv = await startTestServer({ authEnabled: true, token: 'secret' });
  });
  after(async () => {
    await srv.close();
  });

  it('即使开启鉴权，/healthz 仍免鉴权返回 kisearch 标识', async () => {
    const res = await fetch(`${srv.base}/healthz`);
    assert.equal(res.status, 200);
    const body = (await res.json()) as { ok: boolean; name: string; pid: number };
    assert.equal(body.ok, true);
    assert.equal(body.name, 'kisearch');
    assert.equal(typeof body.pid, 'number');
  });

  it('S0-4：process 资源证据字段齐全（rss/heap/cpu/eventLoop/activeHandles/uptime）', async () => {
    const res = await fetch(`${srv.base}/healthz`);
    assert.equal(res.status, 200);
    const body = (await res.json()) as {
      process?: {
        rssBytes?: number; heapUsedBytes?: number; heapTotalBytes?: number;
        cpuUserMs?: number; cpuSystemMs?: number; activeHandles?: number | null;
        eventLoopDelayMs?: number; uptimeMs?: number;
      };
    };
    const p = body.process ?? {};
    // 导入成功输出后 CPU/内存仍高的归因证据：字段缺失 = 排查入口断档
    assert.ok(typeof p.rssBytes === 'number' && p.rssBytes > 0, 'rssBytes 应为正数');
    assert.ok(typeof p.heapUsedBytes === 'number' && p.heapUsedBytes >= 0);
    assert.ok(typeof p.heapTotalBytes === 'number' && p.heapTotalBytes >= 0);
    assert.ok(typeof p.cpuUserMs === 'number' && p.cpuUserMs >= 0);
    assert.ok(typeof p.cpuSystemMs === 'number' && p.cpuSystemMs >= 0);
    assert.ok(p.activeHandles === null || typeof p.activeHandles === 'number');
    assert.ok(typeof p.eventLoopDelayMs === 'number' && p.eventLoopDelayMs >= 0, '事件循环延迟应为非负数（ms）');
    assert.ok(typeof p.uptimeMs === 'number' && p.uptimeMs > 0);
  });
});

// ─── C. 回环绑定：免鉴权 ───

describe('回环绑定（authEnabled=false）', () => {
  let srv: TestHandle;
  before(async () => {
    srv = await startTestServer({ authEnabled: false });
  });
  after(async () => {
    await srv.close();
  });

  it('未设 Token 也能直接 initialize', async () => {
    const { status, sid } = await initialize(srv.base);
    assert.equal(status, 200);
    assert.ok(sid && sid.length > 0, '应返回 mcp-session-id');
  });
});

// ─── D. 非回环绑定：本地来源豁免，远程来源鉴权 ───

describe('非回环绑定 + 本地来源（authEnabled=true, remote=127.0.0.1）', () => {
  let srv: TestHandle;
  before(async () => {
    // 缺省 clientAddr=127.0.0.1：本地回环来源，即使对外绑定也应免鉴权
    srv = await startTestServer({ authEnabled: true, token: 'secret-token' });
  });
  after(async () => {
    await srv.close();
  });

  it('无 Token → 200（本地来源豁免鉴权）', async () => {
    const { status } = await initialize(srv.base);
    assert.equal(status, 200);
  });
});

describe('非回环绑定 + 远程来源（authEnabled=true, remote=192.168.1.10）', () => {
  let srv: TestHandle;
  before(async () => {
    // 注入远程客户端地址：远程来源必须鉴权
    srv = await startTestServer({ authEnabled: true, token: 'secret-token', clientAddr: '192.168.1.10' });
  });
  after(async () => {
    await srv.close();
  });

  it('无 Token → 401', async () => {
    const { status } = await initialize(srv.base);
    assert.equal(status, 401);
  });

  it('错误 Token → 401', async () => {
    const { status } = await initialize(srv.base, 'wrong-token');
    assert.equal(status, 401);
  });

  it('正确 Token → 200 且返回 sessionId', async () => {
    const { status, sid } = await initialize(srv.base, 'secret-token');
    assert.equal(status, 200);
    assert.ok(sid && sid.length > 0);
  });
});

// ─── E. 会话隔离 ───

describe('会话隔离', () => {
  let srv: TestHandle;
  before(async () => {
    srv = await startTestServer({ authEnabled: false });
  });
  after(async () => {
    await srv.close();
  });

  it('两次 initialize 得到不同 sessionId（共享同一进程）', async () => {
    const a = await initialize(srv.base);
    const b = await initialize(srv.base);
    assert.equal(a.status, 200);
    assert.equal(b.status, 200);
    assert.ok(a.sid && b.sid);
    assert.notEqual(a.sid, b.sid);
  });
});

// ─── G. 会话数上限保护 ───

describe('会话数上限保护', () => {
  let srv: TestHandle;
  before(async () => {
    srv = await startTestServer({ authEnabled: false, maxSessions: 1 });
  });
  after(async () => {
    await srv.close();
  });

  it('超过 maxSessions 后新的 initialize 返回 503', async () => {
    const a = await initialize(srv.base);
    assert.equal(a.status, 200, '首个会话应成功');
    const b = await initialize(srv.base);
    assert.equal(b.status, 503, '超上限的新会话应被拒绝');
  });
});

// ─── H. probeHealthz（幂等单例判定） ───

describe('probeHealthz', () => {
  it('实例在线返回 true，关闭后返回 false', async () => {
    const srv = await startTestServer({ authEnabled: false });
    const up = await probeHealthz('127.0.0.1', srv.port);
    assert.equal(up, true, '在线实例应探活命中');
    await srv.close();
    const down = await probeHealthz('127.0.0.1', srv.port, 800);
    assert.equal(down, false, '端口关闭后应探活失败');
  });
});

// ─── I. fetchHealthz 与 advertiseAddr / localhost 归一（NEG-01） ───

describe('fetchHealthz + advertiseAddr', () => {
  let srv: TestHandle;
  before(async () => {
    srv = await startTestServer({
      authEnabled: false,
      advertiseAddr: { host: '0.0.0.0', port: 7423 },
    });
  });
  after(async () => {
    await srv.close();
  });

  it('/healthz 回体携带 advertiseAddr 的 host/port', async () => {
    const info = await fetchHealthz('127.0.0.1', srv.port);
    assert.ok(info, '应返回 healthz 信息');
    assert.equal(info!.name, 'kisearch');
    assert.equal(info!.host, '0.0.0.0');
    assert.equal(info!.port, 7423);
  });

  it("localhost 归一到 127.0.0.1，探活同一实例（NEG-01）", async () => {
    const info = await fetchHealthz('localhost', srv.port);
    assert.ok(info, "localhost 应归一为 127.0.0.1 并命中同一实例");
    assert.equal(info!.name, 'kisearch');
  });
});

// ─── J. describeListenError 分类（NEG-04） ───

describe('describeListenError', () => {
  const mk = (code: string): NodeJS.ErrnoException => {
    const e = new Error(code) as NodeJS.ErrnoException;
    e.code = code;
    return e;
  };
  it('EADDRINUSE 提示端口占用与换端口', () => {
    const msg = describeListenError(mk('EADDRINUSE'), '0.0.0.0', 7423);
    assert.match(msg, /已被占用/);
    assert.match(msg, /--port/);
  });
  it('EACCES 提示提权/高位端口', () => {
    const msg = describeListenError(mk('EACCES'), '0.0.0.0', 80);
    assert.match(msg, /权限|高位端口/);
  });
  it('EADDRNOTAVAIL 提示地址不存在', () => {
    const msg = describeListenError(mk('EADDRNOTAVAIL'), '10.1.2.3', 7423);
    assert.match(msg, /本机不存在该地址|无法绑定/);
  });
  it('未知错误回退到通用文案且包含 code', () => {
    const msg = describeListenError(mk('EPERM'), '0.0.0.0', 7423);
    assert.match(msg, /EPERM/);
  });
});

// ─── K. scope 越权校验（RBAC：token → 授权 scope 集合） ───

describe('scope 越权校验（RBAC）', () => {
  let srv: TestHandle;
  before(async () => {
    // 注入 token→scope 查询：'team-a-token' 仅授权 ['team-a']，其余 token 未授权
    srv = await startTestServer({
      authEnabled: true,
      clientAddr: '192.168.1.10', // 远程来源，强制鉴权
      resolveTokenAuth: (t) => (t === 'team-a-token' ? { scopes: ['team-a'], readOnly: false } : undefined),
    });
  });
  after(async () => {
    await srv.close();
  });

  it('授权 scope 的 tools/call → 放行（200）', async () => {
    const { status, sid } = await initialize(srv.base, 'team-a-token');
    assert.equal(status, 200);
    assert.ok(sid);
    const res = await callTool(srv.base, sid!, 'team-a-token', 'team-a');
    assert.equal(res.status, 200);
  });

  it('未授权 scope 的 tools/call → 拒绝（403）', async () => {
    const { sid } = await initialize(srv.base, 'team-a-token');
    assert.ok(sid);
    const res = await callTool(srv.base, sid!, 'team-a-token', 'team-b');
    assert.equal(res.status, 403);
  });

  it('403 响应体脱敏：不泄露具体 scope 名（防枚举探测）', async () => {
    const { sid } = await initialize(srv.base, 'team-a-token');
    assert.ok(sid);
    const res = await callToolReadBody(srv.base, sid!, 'team-a-token', 'team-b');
    assert.equal(res.status, 403);
    assert.ok(!res.body.includes('team-b'), '响应体不应包含被拒的 scope 名');
  });

  it('batch 中任一 tools/call 越权 → 整体拒绝（403，防绕过）', async () => {
    const { sid } = await initialize(srv.base, 'team-a-token');
    assert.ok(sid);
    // 首项合法 team-a，次项越权 team-b：必须整体拒绝，不能只校验首项
    const res = await callToolBatch(srv.base, sid!, 'team-a-token', ['team-a', 'team-b']);
    assert.equal(res.status, 403);
  });

  it('无 scope 参数工具（白名单）无参调用 → 放行（200，输出由工具层按授权过滤）', async () => {
    const { sid } = await initialize(srv.base, 'team-a-token');
    assert.ok(sid);
    const res = await callToolRaw(srv.base, sid!, 'team-a-token', 'ki_scope_list', {});
    assert.equal(res.status, 200);
  });

  it('batch 混合：白名单工具豁免 + 越权 scope 工具仍整体拒绝（豁免不扩大化）', async () => {
    const { sid } = await initialize(srv.base, 'team-a-token');
    assert.ok(sid);
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      Authorization: 'Bearer team-a-token',
      'mcp-session-id': sid!,
    };
    const res = await fetch(`${srv.base}/mcp`, {
      method: 'POST',
      headers,
      body: JSON.stringify([
        // 白名单工具：无 scope 参数，HTTP 层不做缺省校验
        { jsonrpc: '2.0', id: 20, method: 'tools/call', params: { name: 'ki_scope_list', arguments: {} } },
        // 普通 scope 工具越权：必须整体拦截
        { jsonrpc: '2.0', id: 21, method: 'tools/call', params: { name: 'ping', arguments: { scope: 'team-b' } } },
      ]),
    });
    try {
      await res.body?.cancel();
    } catch {
      /* 忽略 */
    }
    assert.equal(res.status, 403);
  });

  it('scope 工具完全省略 arguments 字段 → 视为缺省 default 参与校验（防缺参绕过）', async () => {
    const { sid } = await initialize(srv.base, 'team-a-token');
    assert.ok(sid);
    // 省略 arguments 时工具层 zod 会缺省 scope='default'，而 'default' 不在授权集合内，必须拦截
    const res = await callToolRaw(srv.base, sid!, 'team-a-token', 'ping');
    assert.equal(res.status, 403);
  });

  it("'all' 权限 token 可访问任意 scope", async () => {
    const srv2 = await startTestServer({
      authEnabled: true,
      clientAddr: '192.168.1.10',
      resolveTokenAuth: (t) => (t === 'admin-token' ? { scopes: ['all'], readOnly: false } : undefined),
    });
    try {
      const { sid } = await initialize(srv2.base, 'admin-token');
      assert.ok(sid);
      const res = await callTool(srv2.base, sid!, 'admin-token', 'any-scope');
      assert.equal(res.status, 200);
    } finally {
      await srv2.close();
    }
  });

  it('授权（scope + 只读标记）正确传递到 buildServer 工厂（枚举过滤与工具集装配依据）', async () => {
    let received: TokenAuth | null = null;
    const srv2 = await startTestServer({
      authEnabled: true,
      clientAddr: '192.168.1.10',
      resolveTokenAuth: (t) => (t === 'team-a-token' ? { scopes: ['team-a'], readOnly: false } : undefined),
      buildServer: (auth) => {
        received = auth;
        return buildTestServer(auth);
      },
    });
    try {
      const { sid } = await initialize(srv2.base, 'team-a-token');
      assert.ok(sid);
      assert.deepEqual(received, { scopes: ['team-a'], readOnly: false });
    } finally {
      await srv2.close();
    }
  });

  it('只读 Token 的 readOnly 标记同样传递到 buildServer（决定是否注册写工具）', async () => {
    let received: TokenAuth | null = null;
    const srv2 = await startTestServer({
      authEnabled: true,
      clientAddr: '192.168.1.10',
      resolveTokenAuth: (t) => (t === 'ro-token' ? { id: 'ro123456', scopes: ['team-a'], readOnly: true } : undefined),
      buildServer: (auth) => {
        received = auth;
        return buildTestServer(auth);
      },
    });
    try {
      const { sid } = await initialize(srv2.base, 'ro-token');
      assert.ok(sid);
      assert.deepEqual(received, { id: 'ro123456', scopes: ['team-a'], readOnly: true });
    } finally {
      await srv2.close();
    }
  });

  it('免鉴权（回环）时 buildServer 收到 null（不过滤）', async () => {
    let received: TokenAuth | null = 'unset' as unknown as TokenAuth | null;
    const srv2 = await startTestServer({
      authEnabled: false,
      buildServer: (auth) => {
        received = auth;
        return buildTestServer(auth);
      },
    });
    try {
      const { sid } = await initialize(srv2.base);
      assert.ok(sid);
      assert.equal(received, null);
    } finally {
      await srv2.close();
    }
  });
});

/**
 * 只读 Token：tools/list 里不出现写工具由 buildKiMcpServer 保证
 * （白盒用例见 test/mcp-token-readonly.test.ts）。
 * 这里验证 HTTP 层 tools/call 的兜底拦截 —— 客户端缓存旧列表或直接构造 JSON-RPC 时仍必须被拒。
 */
describe('只读 Token：tools/call 拦截（fail-safe 白名单）', () => {
  let srv: TestHandle;
  before(async () => {
    srv = await startTestServer({
      authEnabled: true,
      clientAddr: '192.168.1.10', // 远程来源，强制鉴权
      resolveTokenAuth: (t) => (t === 'ro-token'
        ? { id: 'ro123456', scopes: ['all'], readOnly: true }
        : t === 'rw-token' ? { scopes: ['all'], readOnly: false } : undefined),
    });
  });
  after(async () => {
    await srv.close();
  });

  it('只读 Token 可正常建连（initialize 200）', async () => {
    const { status, sid } = await initialize(srv.base, 'ro-token');
    assert.equal(status, 200);
    assert.ok(sid);
  });

  it('只读 Token 构造非白名单工具调用（不经过 tools/list）→ 403 + 只读文案', async () => {
    const { sid } = await initialize(srv.base, 'ro-token');
    assert.ok(sid);
    const res = await callToolRaw(srv.base, sid!, 'ro-token', 'ping');
    assert.equal(res.status, 403);
    assert.match(res.body, /只读/);
    assert.ok(!res.body.includes('scope readonly'), '不得引导调用方去关掉库级只读保护');
  });

  it('只读 Token 调用白名单内的读工具 → 200（不误伤）', async () => {
    const { sid } = await initialize(srv.base, 'ro-token');
    assert.ok(sid);
    const res = await callToolRaw(srv.base, sid!, 'ro-token', 'ki_scope_list', {});
    assert.equal(res.status, 200);
  });

  it('读写 Token 调用同一工具 → 200（拦截不扩大到读写）', async () => {
    const { sid } = await initialize(srv.base, 'rw-token');
    assert.ok(sid);
    const res = await callToolRaw(srv.base, sid!, 'rw-token', 'ping', { scope: 'all' });
    assert.equal(res.status, 200);
  });

  it('只读 Token 的 batch 请求 → 整体 403（逐项判定，不只校验首项）', async () => {
    const { sid } = await initialize(srv.base, 'ro-token');
    assert.ok(sid);
    const res = await callToolBatch(srv.base, sid!, 'ro-token', ['all', 'all']);
    assert.equal(res.status, 403);
  });
});

// ─── K. 对外身份守卫（REQ-20261214-001） ───
//
// 所有入口面（/healthz、/open/v1、/api、/mcp、静态页）都经 handleRequest 分流，
// 因此 guard 只需一处；这里逐个面验证它真的在最前面，并验证回环豁免与通配不收紧。

/** 用 node:http 直发请求：fetch 会按 URL 自动写 Host，无法造出「Host 不匹配」的场景 */
function rawRequest(
  port: number,
  reqPath: string,
  opts: { host?: string; method?: string; body?: string; headers?: Record<string, string> } = {},
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        path: reqPath,
        method: opts.method ?? 'GET',
        headers: {
          ...(opts.host ? { Host: opts.host } : {}),
          ...(opts.headers ?? {}),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => resolve({
          status: res.statusCode ?? 0,
          body: Buffer.concat(chunks).toString('utf-8'),
        }));
      },
    );
    req.on('error', reject);
    if (opts.body) req.write(opts.body);
    req.end();
  });
}

describe('对外身份守卫：域名实例只认该域名（REQ-20261214-001）', () => {
  const HOST = 'www.example.com';
  let srv: TestHandle;

  before(async () => {
    // 模拟「外部客户端」：来源不是回环，故 Host 必须匹配
    srv = await startTestServer({
      authEnabled: true,
      token: 't',
      clientAddr: '10.1.2.3',
      hostIdentity: resolveHostIdentity(HOST, 7433),
    });
  });

  after(async () => { await srv.close(); });

  it('/healthz：Host = 域名 → 200（全部入口面都在 guard 之内，不是豁免项）', async () => {
    const res = await rawRequest(srv.port, '/healthz', { host: `${HOST}:${srv.port}` });
    assert.equal(res.status, 200);
    assert.match(res.body, /"ok":true/);
  });

  it('/healthz：Host = 127.0.0.1（非回环来源）→ 403，且响应体不泄露配置', async () => {
    const res = await rawRequest(srv.port, '/healthz', { host: `127.0.0.1:${srv.port}` });
    assert.equal(res.status, 403);
    assert.match(res.body, /Forbidden/);
    // 静默拒绝：正确域名 / 别名配置 / 回环旁路一律不出网
    assert.ok(!res.body.includes(HOST), '响应体不得回显正确域名');
    assert.ok(!res.body.includes('--allowed-hosts'));
    assert.ok(!res.body.includes('proxy_set_header'));
  });

  it('/healthz：伪造 Host → 403', async () => {
    const res = await rawRequest(srv.port, '/healthz', { host: 'evil.example.org' });
    assert.equal(res.status, 403);
  });

  it('/api/*：Host 不匹配 → 403（不是 401/404，说明在鉴权与路由之前拦下）', async () => {
    const res = await rawRequest(srv.port, '/api/doc/list', { host: 'evil.example.org' });
    assert.equal(res.status, 403);
    assert.match(res.body, /Forbidden/);
  });

  it('/open/v1/ping：Host 不匹配 → 403', async () => {
    const res = await rawRequest(srv.port, '/open/v1/ping', { host: 'evil.example.org' });
    assert.equal(res.status, 403);
  });

  it('/：静态页入口（未开 --web 时本应 404）同样先被拦成 403', async () => {
    const res = await rawRequest(srv.port, '/', { host: 'evil.example.org' });
    assert.equal(res.status, 403);
  });

  it('/mcp：Host 不匹配 → 403 + JSON-RPC 信封（客户端能解析，不显示通用连接错误）', async () => {
    const res = await rawRequest(srv.port, '/mcp', {
      host: 'evil.example.org',
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'x', version: '1' } },
      }),
    });
    assert.equal(res.status, 403);
    const payload = JSON.parse(res.body) as { jsonrpc?: string; error?: { code?: number; message?: string; data?: unknown } };
    assert.equal(payload.jsonrpc, '2.0');
    assert.equal(payload.error?.code, -32003);
    assert.equal(payload.error?.message, 'Forbidden');
    // 信封里也不放 data：detail 只进本机 stderr
    assert.equal(payload.error?.data, undefined);
    assert.ok(!res.body.includes(HOST));
  });
});

describe('对外身份守卫：回环来源与通配绑定（不收紧既有部署）', () => {
  const HOST = 'www.example.com';

  it('回环来源（本机探活 / status）即使 Host 是 127.0.0.1 也放行', async () => {
    const srv = await startTestServer({
      authEnabled: true,
      token: 't',
      clientAddr: '127.0.0.1',
      hostIdentity: resolveHostIdentity(HOST, 7433),
    });
    try {
      const res = await rawRequest(srv.port, '/healthz', { host: `127.0.0.1:${srv.port}` });
      assert.equal(res.status, 200);
    } finally {
      await srv.close();
    }
  });

  /*
   * 回环白名单是「按来源」放行，不区分「本机运维」与「同机反向代理」——两者在服务端
   * 完全同形（remoteAddress 都是 127.0.0.1），无法分辨。
   *
   * 这条用例把该行为**明确钉住**，防止后人「顺手收紧」：
   *   - 收紧成「Host 也必须是回环」并不能解决反代场景（反代常把 Host 写成 127.0.0.1:port，
   *     仍在白名单内），却会把 `ki mcp status` 这类本机调用一起拦掉；
   *   - 真正的边界是鉴权：同机反代透传的请求仍要过 Bearer / 登录。
   * 代价也必须说清：**同机反代不保留 Host 时，域名校验被透明绕过**（文档已写明）。
   */
  it('回环来源 + 任意 Host 一律放行（同机反代与本机运维在服务端同形，无法分辨）', async () => {
    const srv = await startTestServer({
      authEnabled: true,
      token: 't',
      clientAddr: '127.0.0.1',
      hostIdentity: resolveHostIdentity(HOST, 7433),
    });
    try {
      const res = await rawRequest(srv.port, '/healthz', { host: 'backend.internal:7433' });
      assert.equal(res.status, 200, '回环来源不得被 Host 校验拦截（否则本机运维与同机反代全断）');
    } finally {
      await srv.close();
    }
  });

  it('--host 0.0.0.0（通配）下任意 Host 都不拦（现有 LAN 部署升级后不 403）', async () => {
    const srv = await startTestServer({
      authEnabled: true,
      token: 't',
      clientAddr: '10.1.2.3',
      hostIdentity: resolveHostIdentity('0.0.0.0', 7433),
    });
    try {
      const res = await rawRequest(srv.port, '/healthz', { host: 'ki.lan:7433' });
      assert.equal(res.status, 200);
    } finally {
      await srv.close();
    }
  });
});

describe('对外身份守卫：畸形 Host 不得变成 500（REQ-20261214-001）', () => {
  it('Host 无法构造 URL 时 → 403 Forbidden，而不是 500 Internal error', async () => {
    const srv = await startTestServer({
      authEnabled: true,
      token: 't',
      clientAddr: '10.1.2.3',
      hostIdentity: resolveHostIdentity('www.example.com', 7433),
    });
    try {
      const res = await rawRequest(srv.port, '/healthz', { host: 'weird host[' });
      assert.equal(res.status, 403);
      assert.match(res.body, /Forbidden/);
    } finally {
      await srv.close();
    }
  });
});

describe('对外身份守卫：drop 模式（对外无响应）', () => {
  it('Host 不匹配 → 连接被销毁，客户端收不到任何响应字节', async () => {
    const srv = await startTestServer({
      authEnabled: true,
      token: 't',
      clientAddr: '10.1.2.3',
      hostIdentity: resolveHostIdentity('www.example.com', 7433),
      hostReject: 'drop',
    });
    try {
      await assert.rejects(
        () => rawRequest(srv.port, '/healthz', { host: 'evil.example.org' }),
        /socket hang up|ECONNRESET|aborted/i,
      );
      // 正名 Host 仍正常：drop 只作用于不匹配的请求
      const ok = await rawRequest(srv.port, '/healthz', { host: `www.example.com:${srv.port}` });
      assert.equal(ok.status, 200);
    } finally {
      await srv.close();
    }
  });
});
