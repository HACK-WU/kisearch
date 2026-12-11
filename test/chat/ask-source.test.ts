/**
 * ki_ask 源码可用性提示（read_source，2026-12-10）
 *
 * 覆盖：
 *   · `buildAskSourceCodeInfo` —— 有根 / 无映射 / 不可读 / 空 skipped 的提示形状
 *   · `MCP_ASK_SOURCE_BLOCK` —— “整体 / 非当前工作区 / root:path:line” 三条边界
 *
 * 运行：env -u NODE_OPTIONS -u BASH_ENV npx jiti test/chat/ask-source.test.ts
 */

import { it } from 'node:test';
import assert from 'node:assert/strict';

import { buildAskSourceCodeInfo } from '../../src/lib/mcp-tools/ask.js';
import { MCP_ASK_SOURCE_BLOCK } from '../../src/lib/chat/ask/ask-prompt.js';

const root = { label: 'kisearch', realRoot: '/tmp/repo', aliases: [] as const };

it('① 有根 → available=true + roots 标签', () => {
  const info = buildAskSourceCodeInfo({ roots: [root], skipped: [] });
  assert.deepEqual(info, { requested: true, available: true, roots: ['kisearch'] });
});

it('② 无映射 → available=false + unmapped 提示', () => {
  const info = buildAskSourceCodeInfo({ roots: [], skipped: [{ label: 'kisearch', reason: 'unmapped' }] });
  assert.equal(info.available, false);
  assert.equal(info.reason, 'unmapped');
  assert.match(info.message ?? '', /未配置可读的源码目录/);
});

it('③ 不可读 → reason=unreadable', () => {
  const info = buildAskSourceCodeInfo({ roots: [], skipped: [{ label: 'kisearch', reason: 'unreadable' }] });
  assert.equal(info.reason, 'unreadable');
  assert.match(info.message ?? '', /不可读/);
});

it('④ 空 skipped 也按 unmapped 处理', () => {
  const info = buildAskSourceCodeInfo({ roots: [], skipped: [] });
  assert.equal(info.reason, 'unmapped');
});

it('⑤ strict-skipped → 提示“授权 / 治理白名单”', () => {
  const info = buildAskSourceCodeInfo({ roots: [], skipped: [{ label: 'kisearch', reason: 'strict-skipped' }] });
  assert.equal(info.reason, 'strict-skipped');
  assert.match(info.message ?? '', /授权/);
});

it('⑥ 源码提示块包含“当前工作区 / 整体 / root:path:line”三条边界', () => {
  assert.match(MCP_ASK_SOURCE_BLOCK, /当前工作区/);
  assert.match(MCP_ASK_SOURCE_BLOCK, /整体/);
  assert.match(MCP_ASK_SOURCE_BLOCK, /root:path:line/);
});
