/**
 * `ki_event_delete` —— 删除事件
 *
 * 三条护栏（不因为换成 MCP 就放宽）：
 *   · **未收口一律拒绝**（`EVENT_NOT_CLOSED`）：删除判定的语义基础是「关闭后的状态」，
 *     未收口时事件还在中途。2026-12-08 起移除了原先的 `force` + `confirm_title` 后门
 *     —— 留一个能绕过它的路径，等于留一条"按中途档位处理文档"的路。
 *   · **`doc_action` 缺省 `auto`**（2026-12-08；2026-12-23 增转屏蔽）：按每篇文档的有效档位自动判定
 *     （可检索→保留；普通不可检索→进回收站；显式不可检索且受限不搬正文→转屏蔽黑名单）。
 *     `wiki` / `trash` 保留为强制覆盖入口（`wiki` 对显式标记不可检索的文档不豁免，仍转屏蔽）。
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
      + 'doc_action 缺省 auto：按每篇文档的可见性自动决定（可检索→保留；普通不可检索→回收站；显式标记不可检索且受限不搬正文的→转屏蔽黑名单）。'
      + '不确定会删什么时先传 dry_run=true 拿计划（不删任何数据）。',
    {
      scope: z.string().optional().default('default').describe('知识库名'),
      event: z.string().describe('事件 id（evt_…）或 #shortId（如 #3）'),
      doc_action: z.enum(['auto', 'wiki', 'trash']).optional().describe(
        '缺省 auto：按每篇文档的可见性自动决定（可检索保留 / 普通不可检索进回收站 / 显式不可检索且受限的转屏蔽）。'
          + 'wiki / trash 为强制覆盖入口（wiki 尽量解绑保留，但显式标记不可检索的文档不豁免仍转屏蔽 / trash 进回收站）',
      ),
      dry_run: z.boolean().optional().describe(
        '只返回删除计划（每篇文档的去向与原因），**不删除任何数据**。建议先预览、再决定是否真删',
      ),
      plan_hash: z.string().optional().describe(
        '预览返回的 planHash（#137）：真删时回传，服务端重算比对；不一致会拒绝并要求重新预览',
      ),
    },
    async (args) => {
      try {
        const outcome = await withTimeout(
          deleteEvent(args.scope, {
            event: args.event,
            ...(args.doc_action ? { docAction: args.doc_action } : {}),
            ...(args.dry_run ? { dryRun: true } : {}),
            ...(args.plan_hash ? { planHash: args.plan_hash } : {}),
          }),
          TOOL_TIMEOUT.WRITE,
          'ki_event_delete',
        );

        /*
         * ★ 预览分支必须**早于**任何副作用：`dry_run` 没有删事件，此时清「已结束分析 /
         * 追问」的缓存会让侧栏红点灭掉，而事件其实还在 —— 用户会以为事件没了。
         */
        if (outcome.dryRun !== true) {
          forgetFinishedAnalysis(args.scope, outcome.event.id);
          forgetFinishedAskForEvent(args.scope, outcome.event.id);
        }

        if (outcome.dryRun === true) {
          const s = outcome.plan.summary;
          /* 本文件没有 `ok()` 辅助（其他工具模块才有）：统一直接拼 content 返回 */
          const previewPayload = {
            ok: true,
            scope: args.scope,
            dryRun: true,
            event: {
              id: outcome.event.id,
              shortId: `#${outcome.event.shortId}`,
              title: outcome.event.title,
            },
            docAction: outcome.docAction,
            plan: outcome.plan,
            hint: `这是预览，未删除任何数据：将保留 ${s.retain} 篇、进回收站 ${s.trash} 篇`
              + (s.block > 0 ? `、转屏蔽 ${s.block} 篇` : '')
              + (s.unlink > 0 ? `、仅解除引用 ${s.unlink} 篇` : '')
              + (s.block > 0 ? '（转屏蔽 = 写入黑名单 blockedAt：不进回收站、不可按 7 天恢复，检索与按名读取均不可见，同名重写会被拒，仅人工在 Web「分类 → 已屏蔽」解除）' : '')
              + (outcome.plan.warnings.length > 0 ? `。注意：${outcome.plan.warnings.join('；')}` : '')
              + '。确认无误后去掉 dry_run、带上 plan_hash 再调用一次即可执行',
          };
          return { content: [{ type: 'text', text: JSON.stringify(previewPayload, null, 2) }] };
        }

        const { retained, trashed, unlinked, blocked, failed } = outcome.affected;
        const tail = [
          retained > 0 ? `${retained} 篇保留在库` : '',
          trashed > 0 ? `${trashed} 篇进回收站（7 天内可恢复）` : '',
          blocked > 0 ? `${blocked} 篇转屏蔽（黑名单不可检索，仅人工在 Web「已屏蔽」解除）` : '',
          unlinked > 0 ? `${unlinked} 篇参考文档仅解除引用` : '',
          failed > 0 ? `${failed} 篇处理失败或需检查` : '',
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
