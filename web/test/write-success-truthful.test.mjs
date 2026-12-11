/**
 * 写入回执真实性回归锁（2026-12-11）。
 *
 * 用户报：写入页显示「✅ 写入成功（Group 留空 → 写入根目录）」，但知识库里没有这篇文档。
 * 根因：`ki_sync_relation` 把可预期失败以 `{ok:false,error}` 正常返回（不设 isError），
 * 前端 `callOnce` 又不看 `isError`，`WritePage` 只 `await` 不检查返回值 —— 任何后端失败
 * 都会渲染成「写入成功」。
 *
 * 锁住四条不变量：
 *   1) MCP 结果 `isError:true` 必须抛错（业务失败不得被当成返回值）；
 *   2) 业务错误（McpToolError）不得走「重连后重放同一请求」的传输层重试；
 *   3) `kiSyncRelation` 遇到 `{ok:false}` 必须抛错；
 *   4) 成功回执必须消费返回值（向量未写入要如实说明），且成功后不再并排渲染
 *      「请先在上方确认目标」；Group 留空的落点文案与后端一致（根目录）。
 *
 * 运行：cd web && npm run test
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const webRoot = fileURLToPath(new URL('..', import.meta.url));
const client = readFileSync(path.join(webRoot, 'src/api/mcpClient.ts'), 'utf8');
const writePage = readFileSync(path.join(webRoot, 'src/pages/WritePage.tsx'), 'utf8');

describe('MCP 工具失败必须显式抛出', () => {
  it('callOnce 检查 isError 并抛出 McpToolError', () => {
    assert.match(client, /if \(res\.isError\) \{[\s\S]*?throw new McpToolError\(/, 'callOnce 未把 isError 转成异常');
  });

  it('业务失败不触发重连重试（避免重放写入）', () => {
    const callTool = client.slice(client.indexOf('export async function callTool'));
    assert.match(callTool, /if \(err instanceof McpToolError\) throw err;/, 'callTool 仍在重连后重放业务失败请求');
  });

  it('kiSyncRelation 对 {ok:false} 抛错', () => {
    const fn = client.slice(client.indexOf('export async function kiSyncRelation'));
    assert.match(fn, /if \(result && result\.ok === false\) \{[\s\S]*?throw new McpToolError\(/, 'kiSyncRelation 未把 ok:false 转成失败');
  });
});

describe('写入页回执与实际结果一致', () => {
  it('成功分支消费返回值（含向量降级说明）', () => {
    assert.match(writePage, /const stored = await kiSyncRelation\(/);
    assert.match(writePage, /stored\.vectorStored === false/, '向量未写入时回执未说明');
  });

  it('成功后不再并排渲染「请先确认目标」', () => {
    assert.match(writePage, /\{!submitting && saveBlockedReason && !result && \(/, '成功回执与阻断提示仍会同屏');
  });

  it('Group 留空的落点说明与后端一致（根目录）', () => {
    assert.match(writePage, /留空 = 写入「根」目录/);
    assert.doesNotMatch(writePage, /留空 = 写入「\$\{scope \|\| currentScope\}」组/);
  });

  it('「查看写入位置」用真实存储键（根 = __root__），不把空串当 group 传进去', () => {
    assert.match(
      writePage,
      /setSavedTarget\(\{ scope: target\.scope, group: groupFellBack \? ROOT_GROUP_KEY : target\.group \}\)/,
      '回执链接必须区分「提交用空串」与「浏览用 group 键」',
    );
  });
});
