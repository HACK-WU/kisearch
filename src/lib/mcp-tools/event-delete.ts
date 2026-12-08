/**
 * `ki_event_delete` —— 删除事件
 *
 * 三条护栏（不因为换成 MCP 就放宽）：
 *   · **未收口一律拒绝**（`EVENT_NOT_CLOSED`）：删除判定的语义基础是「关闭后的状态」，
 *     未收口时事件还在中途。2026-12-08 起移除了原先的 `force` + `confirm_title` 后门
 *     —— 留一个能绕过它的路径，等于留一条"按中途档位处理文档"的路。
 *   · **`doc_action` 缺省 `auto`**（2026-12-08）：按每篇文档的有效档位自动判定
 *     （可检索→保留、不可检索→进回收站）。`wiki` / `trash` 保留为整批强制覆盖的逃生口。
 *   · **已有参考文档永远只解除引用**：它们不属于本事件，正文一律保留。
 */

import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { deleteEvent } from '../events/event-service.js';
import { forgetFinishedAskForEvent } from '../events/analysis-ask-runner.js';
import { forgetFinishedAnalysis } from '../events/analysis-runner.js';
import { withTimeout, TOOL_TIMEOUT } from './util.js';
import { toolError } from './event-create.js';

export function registerEventDeleteTool(server: McpServer): void {
  server.tool(
    'ki_event_delete',
    '删除已关闭的事件（未收口会被拒绝：先用 ki_event_edit 的 action=stage 走到末位「已关闭」）。'
      + 'doc_action 缺省 auto：按每篇文档的可见性自动决定（可检索→保留、不可检索→回收站）',
    {
      scope: z.string().optional().default('default').describe('知识库名'),
      event: z.string().describe('事件 id（evt_…）或 #shortId（如 #3）'),
      doc_action: z.enum(['auto', 'wiki', 'trash']).optional().describe(
        '缺省 auto：按每篇文档的可见性自动决定（可检索保留 / 不可检索进回收站）。'
          + 'wiki / trash 为整批强制覆盖（wiki 全部保留 / trash 全部进回收站）',
      ),
    },
    async (args) => {
      try {
        const outcome = await withTimeout(
          deleteEvent(args.scope, {
            event: args.event,
            ...(args.doc_action ? { docAction: args.doc_action } : {}),
          }),
          TOOL_TIMEOUT.WRITE,
          'ki_event_delete',
        );
        /*
         * 与 HTTP DELETE 同口径（2026-11-30 补齐）：清掉进程内「已结束分析 / 追问」登记。
         * 事件删掉后没有列表行可点，而侧栏红点读的正是这份缓存 —— 不清就永远灭不掉。
         */
        forgetFinishedAnalysis(args.scope, outcome.event.id);
        forgetFinishedAskForEvent(args.scope, outcome.event.id);

        const { retained, trashed, unlinked, failed } = outcome.affected;
        const tail = [
          retained > 0 ? `${retained} 篇保留在库` : '',
          trashed > 0 ? `${trashed} 篇进回收站（7 天内可恢复）` : '',
          unlinked > 0 ? `${unlinked} 篇参考文档仅解除引用` : '',
          failed > 0 ? `${failed} 篇处理失败` : '',
        ].filter(Boolean).join('、');

        const payload = {
          ok: true,
          scope: args.scope,
          event: {
            id: outcome.event.id,
            shortId: `#${outcome.event.shortId}`,
            title: outcome.event.title,
          },
          docAction: outcome.docAction,
          affected: outcome.affected,
          plan: outcome.plan,
          hint: `事件已删除；${tail || '无文档需要处理'}`
            + (outcome.plan.warnings.length > 0 ? `。注意：${outcome.plan.warnings.join('；')}` : ''),
        };

        return { content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }] };
      } catch (err) {
        return toolError(err);
      }
    },
  );
}
