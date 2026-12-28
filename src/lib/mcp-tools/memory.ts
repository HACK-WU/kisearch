/**
 * `ki_memory` —— 记忆增删改的唯一 MCP 写工具（REQ-20261225-003 · S-02）。
 *
 * 单值 `action`：`create` / `update` / `delete`，一次只做一类：
 *   · create：整篇草稿（title/anchor/content 必填，keywords/associations 可选缺省 []）
 *   · update：必须带 id，整篇草稿语义（缺必填字段报 MEMORY_VALIDATION，不静默清空）
 *   · delete：必须带 id，走回收站快照（可恢复），不返回 url
 * 底层复用 `memory/service.ts` 的 createMemory/updateMemory/deleteMemory（校验、KB 写入、
 * `.memory` 元数据、变动流水、回收站、wiki sidecar、写锁与只读/视图门禁全复用）。
 * 仅 create/update 成功时返回记忆页深链 `url`（取不到不出现该字段）。
 */

import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { withTimeout, TOOL_TIMEOUT } from './util.js';
import { createMemory, updateMemory, deleteMemory, MemoryError } from '../memory/service.js';
import type { MemoryAssociation, MemoryDraft, MemoryListView } from '../memory/model.js';
import { MEMORY_LIMITS } from '../memory/constants.js';
import { memoryUrl } from './doc-link.js';

const AssociationInput = z.object({
  type: z.literal('wiki').default('wiki'),
  target: z.object({
    scope: z.string().optional(),
    group: z.string(),
    relation: z.string(),
  }),
});

export interface MemoryToolArgs {
  scope?: string;
  action: 'create' | 'update' | 'delete';
  id?: string;
  title?: string;
  anchor?: string;
  content?: string;
  keywords?: string[];
  associations?: MemoryAssociation[];
}

export interface MemoryToolResult {
  ok: true;
  scope: string;
  action: 'create' | 'update' | 'delete';
  memory: MemoryListView;
  changed?: boolean;
  deleted?: boolean;
  url?: string;
}

export const MEMORY_TOOL_VIA = 'MCP ki_memory';

/** 动作形状校验（返回错误文案；null = 通过） */
function actionShapeError(args: MemoryToolArgs): string | null {
  const hasDraft = args.title !== undefined || args.anchor !== undefined || args.content !== undefined
    || args.keywords !== undefined || args.associations !== undefined;
  if (args.action === 'create') {
    if (args.id !== undefined) return 'action=create 不允许传 id（新建会生成新的稳定 id）';
    return null;
  }
  if (args.action === 'update') {
    if (typeof args.id !== 'string' || !args.id.trim()) return 'action=update 需要 id（要修改的记忆 id）';
    return null;
  }
  if (args.action === 'delete') {
    if (typeof args.id !== 'string' || !args.id.trim()) return 'action=delete 需要 id（要删除的记忆 id）';
    if (hasDraft) return 'action=delete 不允许携带 title/anchor/content/keywords/associations';
    return null;
  }
  return `未知 action：${String(args.action)}（应为 create / update / delete）`;
}

function toDraft(args: MemoryToolArgs): MemoryDraft {
  return {
    title: String(args.title ?? ''),
    anchor: String(args.anchor ?? ''),
    content: String(args.content ?? ''),
    keywords: Array.isArray(args.keywords) ? args.keywords : [],
    associations: Array.isArray(args.associations) ? args.associations : [],
  };
}

/**
 * 执行层（薄壳）：不依赖 McpServer，便于单测。抛出 MemoryError（由工具处理器转 isError JSON）。
 */
export async function executeMemoryTool(args: MemoryToolArgs, ctx?: { via?: string }): Promise<MemoryToolResult> {
  const shapeErr = actionShapeError(args);
  if (shapeErr) throw new MemoryError('MEMORY_VALIDATION', shapeErr, 400);
  const scope = String(args.scope ?? '').trim() || 'default';
  const via = ctx?.via ?? MEMORY_TOOL_VIA;
  if (args.action === 'create') {
    const memory = await createMemory(scope, toDraft(args), { via });
    const url = memoryUrl({ scope: memory.scope || scope, id: memory.id });
    return { ok: true, scope, action: 'create', memory, ...(url ? { url } : {}) };
  }
  if (args.action === 'update') {
    const res = await updateMemory(scope, String(args.id), toDraft(args), { via });
    const url = memoryUrl({ scope: res.memory.scope || scope, id: res.memory.id });
    return { ok: true, scope, action: 'update', memory: res.memory, changed: res.changed, ...(url ? { url } : {}) };
  }
  const memory = await deleteMemory(scope, String(args.id), { via });
  return { ok: true, scope, action: 'delete', memory, deleted: true };
}

function memoryToolError(err: unknown): { isError: true; content: Array<{ type: 'text'; text: string }> } {
  const e = err as Error & { code?: string; status?: number; details?: Record<string, unknown> };
  const payload = {
    ok: false,
    code: e?.code ?? 'MEMORY_TOOL_FAILED',
    error: e?.message ?? String(err),
    ...(e?.details ? { details: e.details } : {}),
  };
  return { isError: true, content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }] };
}

export function registerMemoryTool(server: McpServer): void {
  server.tool(
    'ki_memory',
    '记忆（知识治理 → 记忆页）增删改：单值 action=create/update/delete。'
      + 'create/update 为整篇草稿语义（title/anchor/content 必填，keywords/associations 可选缺省空），'
      + '缺必填或超限返回字段级 MEMORY_VALIDATION（不落盘、不静默清空）；delete 按 id 移入回收站（可恢复）。'
      + '仅 create/update 成功时返回记忆页深链 url（取不到不出现该字段）。'
      + '写入受 knowledge.write、只读库（SCOPE_READONLY）、视图（VIEW_NOT_WRITABLE）门禁；只读 Token 不可见本工具。',
    {
      scope: z.string().optional().default('default').describe('知识库名（物理库；视图只读不可写，传视图会被拒）'),
      action: z.enum(['create', 'update', 'delete']).describe('要做的唯一一类操作：create 新建 / update 修改 / delete 删除（入回收站）'),
      id: z.string().optional().describe('[update/delete] 要操作记忆的稳定 id（m_…）；create 不允许传'),
      title: z.string().optional().describe(`[create/update] 标题（必填，≤${MEMORY_LIMITS.title} 字）`),
      anchor: z.string().optional().describe(`[create/update] 单值记忆锚点（必填，≤${MEMORY_LIMITS.anchor} 字，禁「】」与换行）`),
      content: z.string().optional().describe(`[create/update] 正文（必填，≤${MEMORY_LIMITS.content} 字）`),
      keywords: z.array(z.string()).optional().describe(`[create/update] 关键词（可选，0~${MEMORY_LIMITS.kwCount} 个，单个 ≤${MEMORY_LIMITS.kwLen} 字）`),
      associations: z.array(AssociationInput).optional().describe(`[create/update] 关联 wiki 文档（可选，≤${MEMORY_LIMITS.relCount} 篇；type=wiki + target{group,relation}）`),
    },
    async (args) => {
      try {
        const parsed: MemoryToolArgs = {
          scope: args.scope,
          action: args.action,
          ...(args.id !== undefined ? { id: args.id } : {}),
          ...(args.title !== undefined ? { title: args.title } : {}),
          ...(args.anchor !== undefined ? { anchor: args.anchor } : {}),
          ...(args.content !== undefined ? { content: args.content } : {}),
          ...(args.keywords !== undefined ? { keywords: args.keywords } : {}),
          ...(args.associations !== undefined ? { associations: args.associations as MemoryAssociation[] } : {}),
        };
        const result = await withTimeout(executeMemoryTool(parsed), TOOL_TIMEOUT.WRITE, 'ki_memory');
        return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
      } catch (err) {
        return memoryToolError(err);
      }
    },
  );
}
