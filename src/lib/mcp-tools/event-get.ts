/**
 * `ki_event_get` —— 单事件详情（只读）
 *
 * 与 `ki_event_list` 的分工：**list 用来找，get 用来读**。list 只给 `conclusionPreview`
 * （截 120 字）与位置预览，拿不到未确认点、参考文档、阶段日志；要判断"这条事件现在缺什么"
 * 必须走 get。
 *
 * 体积纪律（详见 `events/event-detail.ts` 文件头）：过程与候选正文不返回；每块带 `total`，
 * 截断时给 `note`；五个 limit 参数里任何一个传 0 就是不返回该块。
 */

import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { getEventDetail } from '../events/event-detail.js';
import { mustFindEvent } from '../events/store.js';
import { readChangesDoc, type EventChangeDoc, type EventChangeEntry } from '../events/change-store.js';
import { getEventPlan, getEventPlanHistory } from '../events/plan-store.js';
import type { EventPlanViewDto } from '../governance-contract.js';
import { withTimeout, TOOL_TIMEOUT } from './util.js';
import { toolError } from './event-create.js';

function summarizePlan(view: EventPlanViewDto): Record<string, unknown> {
  const ready = view.tasks
    .filter((task) => task.displayStatus === 'todo' && !task.removed)
    .map((task) => ({
      id: task.id,
      number: task.number,
      code: `T${String(task.number).padStart(2, '0')}`,
      title: task.title,
      assignee: task.assignee,
      groupId: task.groupId,
    }));
  return {
    planRevision: view.planRevision,
    updatedAt: view.updatedAt,
    counts: view.counts,
    activeTaskCount: view.activeTaskCount,
    removedCount: view.removedCount,
    groups: view.groups,
    ready,
  };
}

/**
 * 提交记录 / Issue 内容属 HTTP 详情专属（`event-detail.ts` 的 `includeRecords` 只给 HTTP）：
 * view=changes 对 `kind=record` 只给 path + action，不返回 detail（issue 描述 / commit 说明）。
 */
function changeEntriesForMcp(doc: EventChangeDoc): EventChangeEntry[] {
  if (doc.kind !== 'record') return doc.entries;
  return doc.entries.map((entry) => ({ path: entry.path, action: entry.action }));
}

function buildChangeView(doc: EventChangeDoc, limit: number): Record<string, unknown> {
  const all = changeEntriesForMcp(doc);
  const total = all.length;
  const entries = limit === 0 ? [] : all.slice(0, limit);
  return {
    changeSeq: doc.changeSeq,
    at: doc.at,
    kind: doc.kind,
    entries,
    total,
    ...(limit === 0
      ? { note: 'changes_limit=0：不返回 entries（仍给 total）' }
      : entries.length < total
        ? { note: `仅返回前 ${entries.length} 条（共 ${total} 条）；可用 changes_limit 调整` }
        : {}),
  };
}

export function registerEventGetTool(server: McpServer): void {
  server.tool(
    'ki_event_get',
    '读取单条事件的完整详情（只读）：描述全文 / 类型与阶段链 / 当前阶段可见性 / 关联文档（每篇带 visibility 与 visibilitySource）/ '
      + '参考文档 / AI 分析结论与未确认点 / 已确认代码位置 / 阶段日志。'
      + 'view=changes 时改为「看变更」模式：只返回最近一次变更的差异清单（对比变更前改了什么），不返回现状全量。'
      + '找事件用 ki_event_list，读事件用本工具',
    {
      scope: z.string().optional().default('default').describe('知识库名'),
      event: z.string().describe('事件 id（evt_…）、#shortId（如 #3）或纯数字（3）'),
      view: z.enum(['current', 'changes']).optional().default('current')
        .describe('读取视角：current=看当前内容（默认，与现在完全一致）/ changes=看变更内容：只返回最近一次变更的差异清单（不含现状全量；无记录时 change.empty=true）'),
      changes_limit: z
        .number().int().min(0).max(50).optional().default(20)
        .describe('view=changes 时返回的差异条目上限，默认 20，上限 50；0 = 不返回 entries（仍给 total）'),
      members_limit: z
        .number().int().min(0).max(50).optional().default(20)
        .describe('关联文档返回条数，默认 20，上限 50；0 = 不返回该块（仍给 total）'),
      refs_limit: z
        .number().int().min(0).max(50).optional().default(20)
        .describe('参考文档返回条数，默认 20，上限 50；0 = 不返回该块（仍给 total）'),
      logs_limit: z
        .number().int().min(0).max(100).optional().default(20)
        .describe('阶段日志返回最近 N 条，默认 20，上限 100；0 = 不返回该块'),
      locations_limit: z
        .number().int().min(0).max(50).optional().default(20)
        .describe('已确认代码位置返回条数，默认 20，上限 50；0 = 不返回该块'),
      location_snippet_limit: z
        .number().int().min(0).max(2000).optional().default(200)
        .describe('每个代码位置的快照字符数，默认 200；0 = 只给位置不给代码'),
      plan: z.enum(['none', 'summary', 'full', 'history']).optional().default('none')
        .describe('任务计划（事件 #26）：none=不返回（默认，响应不变）/ summary=版本 + 进度计数 + 可接手任务 / full=全量分组与任务 / history=最近 50 条变更记录'),
    },
    async (args) => {
      try {
        /*
         * 「看变更」模式（REQ-20261230-004）：与「看当前内容」二选一 —— 只返回最近一次
         * 变更的差异清单，不返回现状全量（不调 getEventDetail，不夹带 members/analysis 等）。
         */
        if ((args.view ?? 'current') === 'changes') {
          const event = mustFindEvent(args.scope, args.event);
          const doc = readChangesDoc(args.scope, event.id);
          const payload = {
            ok: true,
            scope: args.scope,
            view: 'changes',
            event: { id: event.id, shortId: event.shortId, title: event.title },
            change: doc
              ? buildChangeView(doc, args.changes_limit ?? 20)
              : {
                empty: true,
                note: '尚无变更记录：该事件还没有被记录到的内容变更',
              },
            hint: 'view=changes 只返回最近一次变更的差异（对比变更前改了什么），不含现状全量；要看事件现状请用 view=current（默认）。'
              + '其余 members_limit / refs_limit / logs_limit / locations_limit / plan 参数只在 view=current 生效，view=changes 下会被忽略',
          };
          return { content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }] };
        }

        const detail = await withTimeout(
          Promise.resolve().then(() => getEventDetail(args.scope, {
            ref: args.event,
            membersLimit: args.members_limit,
            refsLimit: args.refs_limit,
            logsLimit: args.logs_limit,
            locationsLimit: args.locations_limit,
            snippetLimit: args.location_snippet_limit,
          })),
          TOOL_TIMEOUT.READ,
          'ki_event_get',
        );

        const planWant = args.plan ?? 'none';
        let planBlock: unknown;
        if (planWant !== 'none') {
          const read = getEventPlan(args.scope, args.event);
          if (planWant === 'full') {
            planBlock = read.plan;
          } else if (planWant === 'history') {
            const hist = getEventPlanHistory(args.scope, args.event, { limit: 50 });
            planBlock = { planRevision: read.plan?.planRevision ?? 0, ...hist.history };
          } else {
            planBlock = read.plan ? summarizePlan(read.plan) : null;
          }
        }

        const payload = {
          ok: true,
          scope: args.scope,
          ...detail,
          ...(planWant !== 'none' ? { plan: planBlock } : {}),
          hint: [
            '成员与引用每条都带 (scope, group, name) 三元组，取正文直接调 ki_get_module_info，不要只按名字猜 group',
            // 事件本身不含文档正文（只有成员/引用的三元组），图片清单挂在正文读取工具上；
            // 在事件侧再算一遍会缺 group 锚点，属误导，故这里只做引导
            '成员/参考文档里的图片不在本工具返回：先用 ki_get_module_info 读出该文档，其返回体的 images 给出清单与 ref',
            'refs 的 visibility 指「被引文档自身」的档位（它可能绑在另一个未收口事件上而收窄），不是引用关系本身的可见性',
            '已确认位置与候选的 file 是相对 analysis.targetDir 的路径，两者一起才定位得到代码',
            ...(planWant !== 'none'
              ? ['任务计划已随 plan 返回；修改计划用 ki_event_edit action=plan（必带 baseRevision=当前 planRevision，ops 批量原子提交）']
              : []),
            detail.event.terminated
              ? '事件已终止：不再接受流转；如需恢复请用「继续事件」（留在原阶段，不触发 AI 沉淀）'
              : detail.event.closed
                ? '事件已收口：不再接受流转（需在页面重新打开）；要追加文档请另建事件'
                : '推进阶段用 ki_event_edit stage；挂证据用 ki_event_edit references（不改文档可见性），不要用 ki_event_edit members 挂分析材料',
          ].join('；'),
        };

        return { content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }] };
      } catch (err) {
        return toolError(err);
      }
    },
  );
}
