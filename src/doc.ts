#!/usr/bin/env node
/**
 * doc.ts - ki doc CLI（src 版）
 *
 * 向量层文档的查看与删除（管理面）。
 *
 * 用法:
 *   ki doc list   [--scope <scope>] [--limit <n>] [--tags tag1,tag2] [--full]
 *   ki doc delete <docid...> [--scope <scope>] --yes
 *
 * 说明:
 *   - list 顺序不保证（引擎无排序 / 时间字段），--limit 返回任意顺序前 N 条
 *   - delete 仅删向量层单条记忆；按 scope 护栏，只删归属该 scope 的 docid，
 *     跨 scope 的 docid 列入 scopeMismatch 跳过（docid = sha256(text+scope)，一条只属一个 scope）
 *   - 若该 docid 来自 ki import / ki sync-relation，KB 层 relations-cache 的 memoryId 会变悬空引用
 *     （删关系请用 ki delete-relation）
 */

import { Command } from 'commander';
import {
  vectorListDocs,
  vectorFetchDocs,
  vectorDelete,
  ensureVectorAvailable,
  closeEngine,
  type VectorDocInfo,
} from './lib/vector-client.js';
import { parseIntArg } from './lib/cli-args.js';
import { loadConfig, resolveScope } from './lib/config.js';
import { isViewRequest, resolveScopeTargets } from './lib/scope-view.js';
import { withScopeWriteLock } from './lib/scope-write-lock.js';
import { callDaemon, shouldUseDaemonClient } from './lib/daemon-client.js';

const PREVIEW_LEN = 200;

// ─── 辅助 ───

/** 解析逗号分隔 tags；空 → undefined（不按 tag 过滤） */
function parseTags(raw?: string): string[] | undefined {
  if (raw === undefined) return undefined;
  const arr = raw.split(',').map((t) => t.trim()).filter((t) => t.length > 0);
  return arr.length > 0 ? arr : undefined;
}

/** 截断内容预览 */
function truncate(content: string): string {
  if (content.length <= PREVIEW_LEN) return content;
  return content.slice(0, PREVIEW_LEN) + '…';
}

function shapeDocs(docs: VectorDocInfo[], full: boolean): VectorDocInfo[] {
  if (full) return docs;
  return docs.map((d) => ({ ...d, content: truncate(d.content) }));
}

// ─── 纯函数（供 CLI 共享） ───

export type DocListResult =
  | { ok: true; scope: string; tags: string[] | 'all'; count: number; docs: VectorDocInfo[] }
  | { ok: false; error: string; degraded?: boolean };

async function executeDocListLocal(params: {
  scope: string;
  tags?: string[];
  limit?: number;
  full?: boolean;
}): Promise<DocListResult> {
  try {
    const avail = await ensureVectorAvailable();
    if (!avail.available) {
      return { ok: false, error: `向量服务暂不可用（${avail.reason || '未检测到向量服务'}）`, degraded: true };
    }
    const docs = await vectorListDocs({
      scope: params.scope,
      tags: params.tags,
      limit: params.limit ?? 10,
    });
    return {
      ok: true,
      scope: params.scope,
      tags: params.tags ?? 'all',
      count: docs.length,
      docs: shapeDocs(docs, params.full ?? false),
    };
  } catch (err) {
    return { ok: false, error: (err as Error).message };
  }
}

export async function executeDocList(params: { scope: string; tags?: string[]; limit?: number; full?: boolean }): Promise<DocListResult> {
  if (shouldUseDaemonClient()) return callDaemon<DocListResult>('doc-list', params);
  return executeDocListLocal(params);
}

/** 删前预览时无法打开、因而被跳过的库（不阻断其它库的查找） */
export interface DocDeleteSkippedScope { scope: string; reason: string }

export type DocDeleteResult =
  | { ok: true; scope: string; requested: number; deleted: number; errors: { id: string; reason: string }[]; skippedScopes?: DocDeleteSkippedScope[] }
  | { ok: false; error: string; requireConfirm?: boolean; willDelete?: VectorDocInfo[]; notFound?: string[]; scopeMismatch?: VectorDocInfo[]; skippedScopes?: DocDeleteSkippedScope[] };

async function executeDocDeleteLocal(params: {
  scope: string;
  ids: string[];
  yes: boolean;
}): Promise<DocDeleteResult> {
  try {
    if (params.ids.length === 0) {
      return { ok: false, error: '未提供 docid' };
    }
    const avail = await ensureVectorAvailable();
    if (!avail.available) {
      return { ok: false, error: `向量服务暂不可用（${avail.reason || '未检测到向量服务'}）` };
    }

    // 删前取回，用于预览 / 核对（docid 不透明，防删错）。
    // ★ 先只查目标 scope：正常删除只开一个库，避免遍历全部集合时顺带触发
    //   旧库自动迁移写盘，也避免无关库打不开就阻断本次删除
    //   （实测：ai-docs-v3 旧集合曾让无关 scope 的删除/预览整体失败）。
    const skippedScopes: DocDeleteSkippedScope[] = [];
    const foundInScope = await vectorFetchDocs(params.ids, { scope: params.scope });
    const foundIdsInScope = new Set(foundInScope.map((d) => d.docId));
    // 仅当有 id 不在本 scope 时才跨库兜底查（用于回显「不属于本 scope」），
    // 兜底同样逐库容错，不影响真正的删除。
    const missing = params.ids.filter((id) => !foundIdsInScope.has(id));
    const otherScopeDocs = missing.length === 0 ? [] : await vectorFetchDocs(missing, {
      onScopeError: (scope, error) => { skippedScopes.push({ scope, reason: error.message }); },
    });
    const found = [...foundInScope, ...otherScopeDocs.filter((d) => d.scope !== params.scope)];
    const foundIds = new Set(found.map((d) => d.docId));
    const notFound = params.ids.filter((id) => !foundIds.has(id));
    // scope 护栏：docid = sha256(text+scope)，一条 doc 只属于一个 scope。
    // 只删归属目标 scope 的；不属于的列入 scopeMismatch 跳过（防跨 scope 误删）。
    const inScope = found.filter((d) => d.scope === params.scope);
    const scopeMismatch = found.filter((d) => d.scope !== params.scope);

    // 未确认：拒绝并回显将删项预览
    if (!params.yes) {
      const extra = [
        notFound.length ? `${notFound.length} 条未找到` : '',
        scopeMismatch.length ? `${scopeMismatch.length} 条不属于 scope "${params.scope}"（已跳过）` : '',
        skippedScopes.length ? `${skippedScopes.length} 个库无法打开、未参与查找（${skippedScopes.map((s) => s.scope).join('，')}）` : '',
      ].filter((s) => s.length > 0).join('，');
      return {
        ok: false,
        error: `破坏性操作需 --yes 确认：将删除 ${inScope.length} 条${extra ? `（${extra}）` : ''}`,
        requireConfirm: true,
        willDelete: inScope.map((d) => ({ ...d, content: truncate(d.content) })),
        notFound,
        scopeMismatch: scopeMismatch.map((d) => ({ ...d, content: truncate(d.content) })),
        ...(skippedScopes.length > 0 ? { skippedScopes } : {}),
      };
    }

    // 确认后：只删归属本 scope 的 docid（scope 护栏在此强制生效）
    const inScopeIds = inScope.map((d) => d.docId);
    if (inScopeIds.length === 0) {
      return {
        ok: true, scope: params.scope, requested: params.ids.length, deleted: 0, errors: [],
        ...(skippedScopes.length > 0 ? { skippedScopes } : {}),
      };
    }
    const res = await vectorDelete({ scope: params.scope, ids: inScopeIds });
    // 管理面按 id 逐条回显：NOT_FOUND 在向量层属幂等成功，但用户需要知道它没删到东西
    return {
      ok: true,
      scope: params.scope,
      requested: params.ids.length,
      deleted: res.deleted,
      errors: [
        ...res.errors,
        ...res.notFoundIds.map((id) => ({ id, reason: 'doc 不存在（未删除任何内容）' })),
      ],
      ...(skippedScopes.length > 0 ? { skippedScopes } : {}),
    };
  } catch (err) {
    return { ok: false, error: (err as Error).message };
  }
}

export async function executeDocDelete(params: { scope: string; ids: string[]; yes: boolean }): Promise<DocDeleteResult> {
  if (shouldUseDaemonClient()) return callDaemon<DocDeleteResult>('doc-delete', params);
  try {
    return await withScopeWriteLock(params.scope, 'doc-delete', () => executeDocDeleteLocal(params));
  } catch (error) { return { ok: false, error: (error as Error).message }; }
}

// ─── CLI ───

const program = new Command();
program.name('doc').showHelpAfterError().description('向量层文档查看与删除（管理面）');

program
  .command('list')
  .description('列出指定 scope 下文档（顺序不保证）')
  .option('-s, --scope <scope>', '项目隔离标识（default 模式可省略，默认 default；strict 模式必填）')
  .option('--limit <limit>', '返回条数上限', '10')
  .option('--tags <tags>', '过滤标签，逗号分隔多值（不传=全部）')
  .option('--full', '显示完整内容（默认截断预览 200 字）', false)
  .action(async (opts) => {
    const listOpts = {
      tags: parseTags(opts.tags),
      limit: parseIntArg(opts.limit, 10, '--limit', { min: 1 }),
      full: !!opts.full,
    };

    /**
     * 视图模式：按成员库**分桶**（与 group list 同口径）。
     * 向量文档的 docid 在库之间可能重复，合并成一个列表会无法追溯归属。
     */
    const config = loadConfig();
    const targets = resolveScopeTargets(config, opts.scope);
    if (isViewRequest(targets)) {
      if (targets.scopes.length === 0) {
        console.log(JSON.stringify({
          ok: false,
          view: targets.views[0],
          error: `视图 ${targets.views[0]} 没有可用的成员库`,
          skipped: targets.skipped,
        }, null, 2));
        await closeEngine();
        process.exit(1);
      }
      const buckets: { scope: string; result?: unknown; error?: string }[] = [];
      for (const member of targets.scopes) {
        try {
          const r = await executeDocList({ scope: member, ...listOpts });
          buckets.push(r.ok ? { scope: member, result: r } : { scope: member, error: r.error });
        } catch (err) {
          buckets.push({ scope: member, error: (err as Error).message });
        }
      }
      console.log(JSON.stringify({
        ok: true,
        view: targets.views[0],
        members: targets.scopes,
        buckets,
        ...(targets.skipped.length > 0 ? { skipped: targets.skipped } : {}),
      }, null, 2));
      await closeEngine();
      return;
    }

    const scope = resolveScope(loadConfig(), opts.scope);
    const result = await executeDocList({ scope, ...listOpts });
    console.log(JSON.stringify(result, null, 2));
    await closeEngine();
    if (!result.ok) process.exit(1);
  });

program
  .command('delete')
  .description('按 docid 删除向量层记忆（可多个）')
  .argument('<docid...>', '一个或多个 docid')
  .option('-s, --scope <scope>', '项目隔离标识（护栏：仅删归属该 scope 的 docid，跨 scope 跳过）')
  .option('--yes', '确认执行删除（缺省则仅预览并拒绝）', false)
  .action(async (docids: string[], opts) => {
    const scope = resolveScope(loadConfig(), opts.scope);
    const result = await executeDocDelete({
      scope,
      ids: docids,
      yes: !!opts.yes,
    });
    console.log(JSON.stringify(result, null, 2));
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
