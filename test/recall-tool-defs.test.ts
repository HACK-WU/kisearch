/**
 * recall-tool-defs.test.ts —— L2 单一来源钉子（事件 #141）
 *
 * 背景：查找/预取内核的工具 schema 曾与 `chat/mcp-tool-registry` 两份并存，
 * `ki_search` 的描述已实证漂移（对话面"给字面片段" vs 查找面"同义多试"）。
 * 现在定义只在 registry 各 entry 的 `recallDef` 声明，`run-recall` 只做白名单查询。
 *
 * 本用例锁住：
 *   · 5 个工具都在 registry 有 recallDef，且 `function.name` 与 entry 名一致
 *   · `toolDefsFor` 只返回开启项、保持传入键序、未知/未声明项被过滤
 *   · 查找面刻意保持窄参数（读正文无分页/批量，Group 树无 subtree/mode）
 *
 * 运行：env -u NODE_OPTIONS -u BASH_ENV npx jiti test/recall-tool-defs.test.ts
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { CHAT_MCP_TOOLS, getRecallTool } from '../src/lib/chat/mcp-tool-registry.js';
import { RECALL_TOOL_NAMES, toolDefsFor } from '../src/lib/recall/run-recall.js';

function paramsOf(name: string): Record<string, unknown> {
  const def = getRecallTool(name);
  assert.ok(def, `${name} 缺少 recallDef`);
  const params = def!.function.parameters as { properties?: Record<string, unknown> };
  return params.properties ?? {};
}

describe('recall 工具定义 · 单一来源', () => {
  it('5 个工具都有 recallDef，且 function.name 与登记名一致', () => {
    for (const name of RECALL_TOOL_NAMES) {
      const def = getRecallTool(name);
      assert.ok(def, `${name} 缺少 recallDef`);
      assert.equal(def!.function.name, name);
      assert.equal(def!.type, 'function');
    }
  });

  it('反向也锁：registry 里带 recallDef 的条目必须全部登记进 RECALL_TOOL_NAMES', () => {
    const declared = CHAT_MCP_TOOLS.filter((t) => t.recallDef).map((t) => t.name).sort();
    assert.deepEqual(declared, [...RECALL_TOOL_NAMES].sort());
  });

  it('toolDefsFor 只返回开启项、保持传入键序、未知项被过滤', () => {
    const defs = toolDefsFor({
      ki_scope_list: true,
      ki_search: true,
      ki_store: true, // 写入工具不在查找面
      unknown_tool: true,
    });
    assert.deepEqual(
      defs.map((d) => d.function.name),
      ['ki_scope_list', 'ki_search'],
    );
  });

  it('查找面保持窄参数（防无意扩张成对话面超集）', () => {
    assert.deepEqual(Object.keys(paramsOf('ki_get_module_info')), ['group', 'relation', 'scope']);
    assert.deepEqual(Object.keys(paramsOf('ki_group_list')), ['scope', 'groups', 'depth']);
    assert.deepEqual(Object.keys(paramsOf('ki_search')), ['query', 'mode', 'limit', 'scope']);
  });
});
