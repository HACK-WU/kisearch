/**
 * doc-block.ts —— `ki_doc_block`：文档屏蔽（黑名单）的唯一写入入口（REQ-20261210-002）
 *
 * 产品口径（用户拍板 2026-12-10）：
 *   · **只屏蔽，不解除，不列已屏蔽**。屏蔽后的文档对 Agent 完全不可见（检索 / group_list /
 *     文档列表 / 精确读全部收敛），所以本工具**不可能**再定位它——解除只能由人工在 Web
 *     「分类」页完成。不要为了"对称"给这里加 unblock / list：那会让 Agent 能静默推翻
 *     用户的人工决定。
 *   · 屏蔽 = 文档级事实：写 `visibilityOverride='hidden'` + `blockedAt`（+ 可选原因），
 *     再走 `applyVisibilityBatch` 真摘 dense/FTS。**不得只写标记**（历史缺陷：声明 hidden
 *     但索引残留，`ki_search` 仍能召回）。
 *   · 同名冲突：屏蔽文档仍占 group + 文件名，`upsertRelation` 会复用旧 relation 对象 ⇒
 *     同名新文档会静默继承 hidden。写入路径必须显式拒绝（`DOC_BLOCKED`）。
 *
 * ⚠️ 本列表**不是**"不可检索文档"列表，只收**用户显式屏蔽**（`blockedAt` 存在）。
 *    事件阶段导致的 hidden、事件成员显式 hidden 没有本字段，不在这里出现。
 */

import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { loadConfig, resolveScope } from '../config.js';
import { validateScope } from '../scope.js';
import { loadGroupCache, writeGroupCacheBatch, type GroupCacheDoc } from '../group-cache.js';
import { resolveVisibilityBatch, applyVisibilityBatch } from '../visibility-index.js';
import type { Relation } from '../scoring.js';
import type { Visibility } from '../events/types.js';
import { withTimeout, TOOL_TIMEOUT } from './util.js';
import { withScopeWriteLock } from '../scope-write-lock.js';

/** 单次屏蔽上限：屏蔽本身不贵，但一次几十篇通常是 AI 误判"整组都过时" */
export const DOC_BLOCK_MAX_ITEMS = 20;

export type DocBlockStatus = 'blocked' | 'alreadyBlocked' | 'notFound' | 'duplicate' | 'failed';

export interface DocBlockItemResult {
  group: string;
  name: string;
  status: DocBlockStatus;
  /** 来源档位（改字段前的有效档位，便于排障） */
  from?: Visibility;
  /** 索引摘除失败明细（dense/fts） */
  failed?: Array<{ kind: string; error: string }>;
}

export interface DocBlockResult {
  ok: boolean;
  scope: string;
  results: DocBlockItemResult[];
  summary: {
    blocked: number;
    alreadyBlocked: number;
    notFound: number;
    duplicate: number;
    failed: number;
    /** 本次入队的索引写入类别（解除时补写用；屏蔽方向通常为空） */
    pending: string[];
  };
  hint: string;
}

interface BlockCandidate {
  group: string;
  name: string;
  reason?: string;
  rel: Relation;
  /** 在输入数组中的下标（结果按输入顺序回填） */
  index: number;
}

/**
 * 执行屏蔽（纯服务层，便于直测）。
 *
 * 顺序不可调换：**先取 `from` 快照 → 再改字段落盘 → 最后切索引**。
 * `resolveVisibilityBatch` 按当前磁盘状态算档位，改完再算会把自己算成 hidden，
 * `planTransition(hidden, hidden)` 退化成空操作，一条索引都不摘。
 */
export async function executeDocBlock(args: {
  scope: string;
  docs: Array<{ group: string; name: string; reason?: string }>;
  reason?: string;
}): Promise<DocBlockResult> {
  const scope = resolveScope(loadConfig(), args.scope);
  validateScope(scope);

  const now = Date.now();
  /** 与输入一一对应的输出槽（重复项也保留一条 duplicate，回执逐条可核对） */
  const slots: Array<DocBlockItemResult | undefined> = new Array(args.docs.length).fill(undefined);
  const candidates: BlockCandidate[] = [];
  const groupDocs = new Map<string, GroupCacheDoc | null>();
  const seen = new Set<string>();

  for (let i = 0; i < args.docs.length; i++) {
    const item = args.docs[i];
    const key = `${item.group}\u0000${item.name}`;
    if (seen.has(key)) {
      slots[i] = { group: item.group, name: item.name, status: 'duplicate' };
      continue;
    }
    seen.add(key);

    if (!groupDocs.has(item.group)) groupDocs.set(item.group, loadGroupCache(scope, item.group));
    const doc = groupDocs.get(item.group);
    const rel = doc?.hot_relations.find((r) => r.text === item.name);
    if (!doc || !rel) {
      slots[i] = { group: item.group, name: item.name, status: 'notFound' };
      continue;
    }
    // 已是显式屏蔽：幂等返回（不重复摘索引）。若本次给了原因而旧记录没有，补写原因。
    if (rel.visibilityOverride === 'hidden' && rel.blockedAt !== undefined) {
      const reason = item.reason ?? args.reason;
      if (reason && !rel.blockedReason) rel.blockedReason = reason;
      slots[i] = { group: item.group, name: item.name, status: 'alreadyBlocked' };
      continue;
    }
    candidates.push({
      group: item.group,
      name: item.name,
      reason: item.reason ?? args.reason,
      rel,
      index: i,
    });
  }

  const results = (): DocBlockItemResult[] => slots.filter((s): s is DocBlockItemResult => s !== undefined);

  if (candidates.length === 0) {
    return buildResult(scope, results(), []);
  }

  // ① 改字段前的档位快照（事件阶段 hidden 的文档也算 from=hidden）
  const fromMap = resolveVisibilityBatch(
    scope,
    candidates.map((c) => ({ group: c.group, relation: c.name })),
  );

  // ② 落字段 + 只写被改动的 group（一次批量提交）
  const touched = new Map<string, GroupCacheDoc>();
  for (const c of candidates) {
    c.rel.visibilityOverride = 'hidden';
    c.rel.blockedAt = now;
    if (c.reason) c.rel.blockedReason = c.reason;
    const doc = groupDocs.get(c.group);
    if (doc) touched.set(c.group, doc);
  }
  writeGroupCacheBatch(scope, touched);

  // ③ 摘索引（唯一出口；不得绕过）
  const applied = await applyVisibilityBatch(
    scope,
    candidates.map((c) => ({
      group: c.group,
      relation: c.name,
      from: fromMap.get(`${c.group}\u0000${c.name}`) ?? 'full',
    })),
    'hidden',
  );

  const failedByKey = new Map<string, Array<{ kind: string; error: string }>>();
  for (const f of applied.failed) {
    const key = `${f.group}\u0000${f.relation}`;
    const list = failedByKey.get(key) ?? [];
    list.push({ kind: f.kind, error: f.error });
    failedByKey.set(key, list);
  }

  for (const c of candidates) {
    const key = `${c.group}\u0000${c.name}`;
    const failed = failedByKey.get(key);
    slots[c.index] = {
      group: c.group,
      name: c.name,
      status: failed && failed.length > 0 ? 'failed' : 'blocked',
      from: fromMap.get(key) ?? 'full',
      ...(failed && failed.length > 0 ? { failed } : {}),
    };
  }

  return buildResult(scope, results(), applied.pending);
}

function buildResult(scope: string, results: DocBlockItemResult[], pending: string[]): DocBlockResult {
  const summary = {
    blocked: results.filter((r) => r.status === 'blocked').length,
    alreadyBlocked: results.filter((r) => r.status === 'alreadyBlocked').length,
    notFound: results.filter((r) => r.status === 'notFound').length,
    duplicate: results.filter((r) => r.status === 'duplicate').length,
    failed: results.filter((r) => r.status === 'failed').length,
    pending,
  };
  const hints: string[] = [];
  if (summary.blocked > 0 || summary.alreadyBlocked > 0) {
    hints.push('已屏蔽：检索 / ki_group_list / 文档列表 / ki_get_module_info 均不再返回该文档；'
      + '解除必须由人工在 Web「分类」页的「已屏蔽」中操作（本工具不提供解除）');
  }
  if (summary.failed > 0) {
    hints.push('有索引摘除失败项：文档已标记屏蔽但索引可能残留，请稍后重试或检查向量/全文服务；'
      + '诊断记录见该库 .visibility-failures.json');
  }
  if (summary.notFound > 0) {
    hints.push('有文档不存在（notFound）：请先用 ki_group_list 确认 group 与名称；已屏蔽的文档本工具也查不到');
  }
  return {
    ok: summary.blocked + summary.alreadyBlocked + summary.failed > 0,
    scope,
    results,
    summary,
    hint: hints.join('；'),
  };
}

export function registerDocBlockTool(server: McpServer): void {
  server.tool(
    'ki_doc_block',
    '屏蔽文档（黑名单）：把内容错误/过时、又无法删除或修改的文档设为"不可检索"。'
      + '屏蔽会立即摘除该文档的语义向量与全文索引，此后 ki_search / ki_recall / ki_group_list / '
      + '文档列表 / ki_get_module_info 都不再返回它；需要重写时请用**新名称**另建一篇（同名会被拒绝）。'
      + '★ 本工具**只做屏蔽**：不提供解除、不列出已屏蔽文档。解除只能由人工在 Web「分类」页完成'
      + '（屏蔽后的文档对 Agent 不可见，本工具已无法定位）。'
      + '只读知识库也可屏蔽与人工解除（仅写本地黑名单元数据，不改正文与源文件）。'
      + '可选填写原因（reason），会显示在分类页便于日后判断。',
    {
      scope: z.string().optional().default('default').describe('知识库名（省略则用 default；strict 模式下必须传且须在白名单内）'),
      docs: z.array(z.object({
        group: z.string().describe('Group 路径（支持 / 层级）'),
        name: z.string().describe('文档名（Relation 名称）'),
        reason: z.string().optional().describe('该篇的屏蔽原因（覆盖批量 reason）'),
      })).min(1).max(DOC_BLOCK_MAX_ITEMS).describe(`要屏蔽的文档，1~${DOC_BLOCK_MAX_ITEMS} 篇`),
      reason: z.string().optional().describe('批量缺省原因（每条可单独覆盖）'),
    },
    async (args) => {
      try {
        const targetScope = resolveScope(loadConfig(), args.scope);
        const result = await withTimeout(
          withScopeWriteLock(targetScope, 'doc-block', () => executeDocBlock({
            scope: targetScope,
            docs: args.docs,
            reason: args.reason,
          })),
          TOOL_TIMEOUT.WRITE,
          'ki_doc_block',
        );
        return {
          isError: !result.ok && result.summary.failed > 0,
          content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
        };
      } catch (err) {
        return {
          isError: true,
          content: [{ type: 'text', text: `ki_doc_block 失败：${(err as Error).message}` }],
        };
      }
    },
  );
}
