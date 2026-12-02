/**
 * search-tool-error-json.test.ts —— MCP 工具失败/异常必须回 JSON（REQ-20261202-002 B1）
 *
 * 背景（真实故障形态）：工具 handler 的 catch 曾经返回**纯文本**
 *   `content:[{type:'text', text: err.message}]`
 * 而 Web 端 `callOnce` 只尝试 `JSON.parse`，解析失败就把字符串原样当结果返回。
 * 于是 `res.results` 是 undefined，页面渲染「未找到相关内容 / 0 条结果」——
 * **工具 60s 超时被伪装成「库里没有内容」**，用户只会反复换关键词重试。
 *
 * 本测试锁住两条：
 *   1) 异常出口回 JSON（可被 JSON.parse，且 ok:false + error + durationMs）；
 *   2) 业务失败出口同样回 JSON，且也带 durationMs（失败也要能看耗时）。
 *
 * 运行：npx jiti test/search-tool-error-json.test.ts
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { registerSearchTool, searchToolFailurePayload } from '../src/lib/mcp-tools/search.js';

/** 取出工具返回的第一段文本（与 web `callOnce` 同口径：只认 content[0].text） */
function firstText(result: { content?: unknown }): string {
  const content = result.content as { type?: string; text?: unknown }[] | undefined;
  const text = content?.[0]?.text;
  assert.equal(typeof text, 'string', '工具返回必须是一段文本');
  return text as string;
}

async function callSearch(args: Record<string, unknown>): Promise<{ isError?: boolean; payload: Record<string, unknown> }> {
  const server = new McpServer({ name: 'ki-search-tool-test', version: '0.0.0' });
  registerSearchTool(server);
  const client = new Client({ name: 'ki-search-tool-client', version: '0.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  try {
    const result = await client.callTool({ name: 'ki_search', arguments: args });
    const text = firstText(result);
    // ★ 关键断言：必须是可解析的 JSON。改成纯文本时这里会当场炸掉
    let payload: Record<string, unknown>;
    try {
      payload = JSON.parse(text) as Record<string, unknown>;
    } catch {
      assert.fail(`工具返回不是 JSON（前端会把它当成检索结果，显示成「未找到相关内容」）：${text.slice(0, 200)}`);
    }
    return { isError: result.isError === true, payload };
  } finally {
    await client.close();
    await server.close();
  }
}

describe('ki_search 工具返回形状', () => {
  it('业务失败（库尚未导入）→ JSON + ok:false + durationMs', async () => {
    // 不配置任何真实库：executeSearch 走「无可检索的 scope」失败出口
    const { payload } = await callSearch({ scope: 'definitely-not-a-real-scope-xyz', query: '任意查询' });
    assert.equal(payload.ok, false, '应返回业务失败');
    assert.equal(typeof payload.error, 'string');
    assert.equal(typeof payload.durationMs, 'number', '失败也必须带耗时（R3）');
    assert.ok((payload.durationMs as number) > 0);
  });

  it('异常出口 → JSON + ok:false + durationMs（不再是纯文本）', () => {
    // ★ 只能直测组装函数：zod 参数校验失败会在进 handler 之前被 SDK 拒绝（MCP error -32602），
    //   走不到 catch；用 -32602 去测等于测 SDK，测不到这里的回归。
    const { isError, content } = searchToolFailurePayload(
      Object.assign(new Error('工具 ki_search 执行超过 60000ms 超时。'), { code: 'TOOL_TIMEOUT' }),
      performance.now() - 60_000,
    );
    assert.equal(isError, true, '异常仍须标记 isError（让 MCP 客户端知道这是失败）');
    // ★ 关键：必须是可解析的 JSON。改回纯文本时这里当场炸掉
    const payload = JSON.parse(content[0].text) as Record<string, unknown>;
    assert.equal(payload.ok, false);
    assert.equal(payload.code, 'TOOL_TIMEOUT', '错误码要保留，前端据此区分超时与其他失败');
    assert.match(String(payload.error), /超时/);
    assert.equal(typeof payload.durationMs, 'number', '异常出口也要有耗时');
    assert.ok((payload.durationMs as number) >= 60_000, `应反映真实耗时，实际 ${String(payload.durationMs)}`);
  });
});