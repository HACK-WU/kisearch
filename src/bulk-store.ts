#!/usr/bin/env node
/**
 * bulk-store.ts - ki bulk-store CLI（src 版）
 *
 * 批量存储文本到向量索引（Vector Adapter / zvec）。
 *
 * 用法:
 *   ki bulk-store --scope <scope> --input /path/to/batch.json
 *
 * batch.json 格式:
 *   [
 *     { "text": "内容1", "tags": "api,decision" },
 *     { "text": "内容2" }
 *   ]
 *
 * 批次 3（REQ-13）：命令名由 bulk_store 改为 bulk-store；keywords 机制已删除（REQ-05）。
 */

import { Command } from 'commander';
import fs from 'fs';
import path from 'path';
import { validateScope } from './lib/scope.js';
import { loadConfig, resolveScope } from './lib/config.js';
import { vectorBulkStore, ensureVectorAvailable, closeEngine } from './lib/vector-client.js';
import { parseContentTags } from './lib/constants.js';
import type { BulkStoreItemResult } from './lib/vector-client.js';
import { callDaemon, shouldUseDaemonClient } from './lib/daemon-client.js';
import { withScopeWriteLock } from './lib/scope-write-lock.js';
import { assertNoReservedMemoryTags } from './lib/memory/constants.js';

// ─── 纯函数（供 MCP / CLI 共享） ───

export type BulkStoreResult =
  | { ok: true; scope: string; total: number; succeeded: number; failed: number; results: BulkStoreItemResult[] }
  | { ok: false; error: string; scope: string; total: number; attempted?: number; succeeded: number; failed: number; notProcessed?: number; cancelled?: number; results: BulkStoreItemResult[]; stopReason: NonNullable<Awaited<ReturnType<typeof vectorBulkStore>>['stopReason']> }
  | { ok: false; error: string; code?: string };

async function executeBulkStoreLocal(params: {
  scope?: string;
  inputFile: string;
}): Promise<BulkStoreResult> {
  try {
    // scope 护栏：default 模式下缺省回退 default，strict 模式下强制显式且须注册
    const scope = resolveScope(loadConfig(), params.scope);
    validateScope(scope);

    const avail = await ensureVectorAvailable();
    if (!avail.available) {
      return {
        ok: false,
        error: `向量存储暂不可用（${avail.reason || '未检测到向量服务'}）`,
      };
    }

    // 读取并校验输入文件
    if (!fs.existsSync(params.inputFile)) {
      return { ok: false, error: `输入文件不存在: ${params.inputFile}` };
    }

    let entries: { text: string; tags?: string | string[] }[];
    try {
      const raw = JSON.parse(fs.readFileSync(params.inputFile, 'utf-8'));
      if (!Array.isArray(raw)) {
        return { ok: false, error: '输入文件必须是 JSON 数组' };
      }
      entries = raw.map((item: any, i: number) => {
        if (!item.text || typeof item.text !== 'string') {
          throw new Error(`第 ${i} 条缺少 text 字段`);
        }
        return {
          text: item.text,
          tags: item.tags,
        };
      });
    } catch (err) {
      return { ok: false, error: `输入文件解析失败: ${(err as Error).message}` };
    }

    // 内置记忆标签（P-02）：普通批量向量存储禁止显式携带
    for (const [i, entry] of entries.entries()) {
      if (entry.tags !== undefined
        && typeof entry.tags !== 'string'
        && !(Array.isArray(entry.tags) && entry.tags.every((t) => typeof t === 'string'))) {
        return { ok: false, error: `第 ${i} 条 tags 必须是字符串或字符串数组` };
      }
      const tags = Array.isArray(entry.tags)
        ? entry.tags.flatMap((t) => parseContentTags(t))
        : parseContentTags(entry.tags);
      assertNoReservedMemoryTags(tags);
    }
    const result = await vectorBulkStore({ scope, entries });
    if (result.stopReason) {
      return {
        ok: false,
        error: `批量向量化已停止：${result.stopReason.reason}`,
        scope,
        ...result,
        stopReason: result.stopReason,
      };
    }
    return { ok: true, scope, ...result };
  } catch (err) {
    const code = (err as { code?: string }).code;
    return { ok: false, error: (err as Error).message, ...(code ? { code } : {}) };
  }
}

export async function executeBulkStore(params: {
  scope?: string;
  inputFile: string;
}): Promise<BulkStoreResult> {
  // daemon 的 cwd 属于常驻进程，不能解释 CLI 调用方的相对路径；在客户端
  // 先绝对化，保证从不同 cwd 连续执行 bulk-store 仍读取用户指定的文件。
  const normalized = { ...params, inputFile: path.resolve(params.inputFile) };
  // timeoutMs=0：批量写入逐条向量化，条目多时远超固定客户端超时。
  if (shouldUseDaemonClient()) return callDaemon<BulkStoreResult>('bulk-store', normalized, 0);
  try {
    const scope = resolveScope(loadConfig(), normalized.scope);
    return await withScopeWriteLock(scope, 'bulk-store', () => executeBulkStoreLocal(normalized));
  } catch (error) {
    return { ok: false, error: (error as Error).message };
  }
}

// ─── CLI ───

const program = new Command();

program
  .name('bulk-store')
  .showHelpAfterError()
  .description('批量存储文本到向量索引')
  .option('-s, --scope <scope>', '项目隔离标识（default 模式可省略，默认 default；strict 模式必填）')
  .requiredOption('-i, --input <file>', '批量数据 JSON 文件路径')
  .action(async (opts) => {
    const result = await executeBulkStore({
      scope: opts.scope,
      inputFile: opts.input,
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
