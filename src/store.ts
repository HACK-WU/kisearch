#!/usr/bin/env node
/**
 * store.ts - ki store CLI（src 版）
 *
 * 存储文本到向量索引（Vector Adapter / zvec）。
 *
 * 用法:
 *   ki store --scope <scope> --text "存储内容" [--tags "tag1"]
 *   ki store "存储内容" [--scope <scope>]   # 位置参数（REQ-12，--text 保留兼容）
 */

import { Command } from 'commander';
import { validateScope } from './lib/scope.js';
import { loadConfig, resolveScope } from './lib/config.js';
import { withScopeWriteLock } from './lib/scope-write-lock.js';
import { vectorStore, ensureVectorAvailable, closeEngine } from './lib/vector-client.js';
import { callDaemon, shouldUseDaemonClient } from './lib/daemon-client.js';
import { assertNoReservedMemoryTags } from './lib/memory/constants.js';
import { parseContentTags } from './lib/constants.js';

// ─── 纯函数（供 MCP / CLI 共享） ───

export type StoreResult =
  | { ok: true; scope: string; docId: string }
  | { ok: false; error: string; code?: string };

async function executeStoreLocal(params: {
  scope?: string;
  text: string;
  tags?: string;
}): Promise<StoreResult> {
  try {
    // scope 护栏：default 模式下缺省回退 default，strict 模式下强制显式且须注册
    const scope = resolveScope(loadConfig(), params.scope);
    validateScope(scope);
    // 内置记忆标签（P-02）：普通向量存储通道禁止显式携带
    assertNoReservedMemoryTags(parseContentTags(params.tags));

    const avail = await ensureVectorAvailable();
    if (!avail.available) {
      return {
        ok: false,
        error: `向量存储暂不可用（${avail.reason || '未检测到向量服务'}）`,
      };
    }

    const result = await vectorStore({
      scope,
      text: params.text,
      tags: params.tags,
    });

    return { ok: true, scope, docId: result.docId };
  } catch (err) {
    const code = (err as { code?: string }).code;
    return { ok: false, error: (err as Error).message, ...(code ? { code } : {}) };
  }
}

export async function executeStore(params: {
  scope?: string;
  text: string;
  tags?: string;
}): Promise<StoreResult> {
  if (shouldUseDaemonClient()) return callDaemon<StoreResult>('store', params);
  try {
    return await withScopeWriteLock(resolveScope(loadConfig(), params.scope), 'store', () => executeStoreLocal(params));
  } catch (error) { return { ok: false, error: (error as Error).message }; }
}

// ─── CLI ───

const program = new Command();

program
  .name('store')
  .showHelpAfterError()
  .description('存储文本到向量索引')
  .argument('[text]', '待向量化文本（位置参数，REQ-12；--text 保留兼容）')
  .option('-s, --scope <scope>', '项目隔离标识（default 模式可省略，默认 default；strict 模式必填）')
  .option('-t, --text <text>', '待向量化文本')
  .option('--tags <tags>', '标签（逗号分隔；不传则无标签）')
  .action(async (text: string | undefined, opts) => {
    const finalText = text ?? opts.text;
    if (!finalText) {
      console.error('错误: 缺少存储文本。用法: ki store <text> 或 ki store --text <text>');
      process.exit(1);
    }
    const result = await executeStore({
      scope: opts.scope,
      text: finalText,
      tags: opts.tags,
    });
    console.log(JSON.stringify(result, null, 2));
    // CLI per-call：关闭 engine（terminate worker + 释放 LOCK）；worker 空闲已 unref，不关也能退出，但不做 closeSync flush、锁要等进程结束
    await closeEngine();
    if (!result.ok) process.exit(1);
  });

// 仅在直接运行时解析参数（被 import 时不执行）
const _isMain = (() => {
  try {
    const entry = process.argv[1];
    if (!entry || !import.meta.url) return false;
    return import.meta.url.endsWith(entry.replace(/\\/g, '/'));
  } catch { return false; }
})();
if (_isMain) program.parse();
