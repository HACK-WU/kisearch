/**
 * `ki_event_record` —— 事件附属记录写工具（REQ-20261215-003 · S-02）
 *
 * 单值 action：`commit`（上报提交记录）/ `issue_add`（上报 Issue）/
 * `issue_update`（修改 Issue 字段或状态）/ `issue_delete`（删除 Issue）。
 *
 * 为什么不并进 `ki_event_edit`：那边已有 `description` = 事件描述，再承载提交描述 /
 * Issue 描述会**同名字段冲突**；且这 4 个动作语义是「事件附属记录」而非事件本体编辑。
 *
 * 校验分层：MCP 层只做 action 字段互斥与必填（`badArgs`，普通 Error 不占错误码号段）；
 * 业务校验 / 写锁 / 只读库拦截由 S-01 服务层兜底（`GovernanceError` 经 `toolError` 返回）。
 */

import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { appendCommitRecord } from '../events/commits-store.js';
import { deleteIssue, reportIssue, updateIssue } from '../events/issues-store.js';
import type { EventIssueSeverity } from '../events/types.js';
import { mustFindEvent } from '../events/store.js';
import { withTimeout, TOOL_TIMEOUT } from './util.js';
import { toolError } from './event-create.js';

type RecordAction = 'commit' | 'issue_add' | 'issue_update' | 'issue_delete';

const ALLOWED_FIELDS: Record<RecordAction, readonly string[]> = {
  commit: ['branch', 'origin', 'hash', 'description', 'committedAt'],
  issue_add: ['file', 'codeBlock', 'codeLanguage', 'description', 'severity', 'blocking', 'consequence', 'fixSuggestion'],
  issue_update: ['issueId', 'file', 'codeBlock', 'codeLanguage', 'description', 'severity', 'blocking', 'consequence', 'fixSuggestion', 'status', 'rejectReason'],
  issue_delete: ['issueId'],
};

const KNOWN_FIELDS = [
  'branch', 'origin', 'hash', 'description', 'committedAt', 'issueId', 'file', 'codeBlock', 'codeLanguage',
  'severity', 'blocking', 'consequence', 'fixSuggestion', 'status', 'rejectReason',
] as const;

interface RecordArgs {
  scope: string;
  event: string;
  action: RecordAction;
  branch?: string;
  origin?: string;
  hash?: string;
  description?: string;
  committedAt?: string | number;
  issueId?: string;
  file?: string;
  codeBlock?: string;
  codeLanguage?: string;
  severity?: EventIssueSeverity;
  blocking?: boolean;
  consequence?: string;
  fixSuggestion?: string;
  status?: 'open' | 'resolved' | 'rejected';
  rejectReason?: string;
}

function ok(payload: Record<string, unknown>) {
  return { content: [{ type: 'text' as const, text: JSON.stringify(payload, null, 2) }] };
}

function badArgs(message: string): never {
  throw new Error(message);
}

/** action 与字段的互斥 / 必填校验（不占错误码号段；业务校验在 S-01 服务层） */
function assertRecordActionShape(args: RecordArgs): void {
  const allowed = ALLOWED_FIELDS[args.action];
  const extra = KNOWN_FIELDS.filter((k) => !allowed.includes(k) && (args as unknown as Record<string, unknown>)[k] !== undefined);
  if (extra.length > 0) {
    badArgs(`action=${args.action} 不接受这些字段：${extra.join(', ')}。一次只做一类，请拆成多次调用`);
  }
  switch (args.action) {
    case 'commit':
      if (!args.branch || !args.branch.trim()) badArgs('action=commit 需要非空 branch');
      if (!args.origin || !args.origin.trim()) badArgs('action=commit 需要非空 origin');
      if (!args.hash || !args.hash.trim()) badArgs('action=commit 需要非空 hash（commit hash）');
      return;
    case 'issue_add':
      if (!args.description || !args.description.trim()) badArgs('action=issue_add 需要非空 description（Issue 描述）');
      if (!args.severity || !String(args.severity).trim()) badArgs('action=issue_add 需要非空 severity（P0 / P1 / P2 / P3）');
      if (typeof args.blocking !== 'boolean') badArgs('action=issue_add 需要 blocking 布尔值（true=阻塞 / false=非阻塞）');
      return;
    case 'issue_update': {
      if (!args.issueId || !args.issueId.trim()) badArgs('action=issue_update 需要 issueId');
      const patchKeys = ['file', 'codeBlock', 'codeLanguage', 'description', 'severity', 'blocking', 'consequence', 'fixSuggestion', 'status', 'rejectReason'] as const;
      if (!patchKeys.some((k) => args[k] !== undefined)) {
        badArgs('action=issue_update 至少需要一个可改字段');
      }
      // 只拦「传了但为空」；未传且库里无可用理由由服务层判（EVENT_ISSUE_REJECT_REASON_REQUIRED）
      if (args.rejectReason !== undefined && !args.rejectReason.trim()) {
        badArgs('rejectReason 一旦传入就不能为空（置为已拒绝时必须提供非空理由）');
      }
      return;
    }
    case 'issue_delete':
      if (!args.issueId || !args.issueId.trim()) badArgs('action=issue_delete 需要 issueId');
      return;
    default:
      badArgs(`未知 action：${String(args.action)}`);
  }
}

async function handleCommit(args: RecordArgs) {
  const result = await withTimeout(
    appendCommitRecord(args.scope, args.event, {
      branch: args.branch!,
      origin: args.origin!,
      hash: args.hash!,
      ...(args.description !== undefined ? { description: args.description } : {}),
      ...(args.committedAt !== undefined ? { committedAt: args.committedAt } : {}),
    }),
    TOOL_TIMEOUT.WRITE,
    'ki_event_record',
  );
  const ev = mustFindEvent(args.scope, args.event);
  return ok({
    ok: true,
    scope: args.scope,
    event: `#${ev.shortId}`,
    commit: result.record,
    duplicate: result.duplicate,
  });
}

async function handleIssueAdd(args: RecordArgs) {
  const rec = await withTimeout(
    reportIssue(args.scope, args.event, {
      description: args.description!,
      severity: args.severity!,
      blocking: args.blocking!,
      ...(args.file !== undefined ? { file: args.file } : {}),
      ...(args.codeBlock !== undefined ? { codeBlock: args.codeBlock } : {}),
      ...(args.codeLanguage !== undefined ? { codeLanguage: args.codeLanguage } : {}),
      ...(args.consequence !== undefined ? { consequence: args.consequence } : {}),
      ...(args.fixSuggestion !== undefined ? { fixSuggestion: args.fixSuggestion } : {}),
    }),
    TOOL_TIMEOUT.WRITE,
    'ki_event_record',
  );
  const ev = mustFindEvent(args.scope, args.event);
  return ok({ ok: true, scope: args.scope, event: `#${ev.shortId}`, issue: rec });
}

async function handleIssueUpdate(args: RecordArgs) {
  const rec = await withTimeout(
    updateIssue(args.scope, args.event, args.issueId!, {
      ...(args.severity !== undefined ? { severity: args.severity } : {}),
      ...(args.blocking !== undefined ? { blocking: args.blocking } : {}),
      ...(args.file !== undefined ? { file: args.file } : {}),
      ...(args.codeBlock !== undefined ? { codeBlock: args.codeBlock } : {}),
      ...(args.codeLanguage !== undefined ? { codeLanguage: args.codeLanguage } : {}),
      ...(args.description !== undefined ? { description: args.description } : {}),
      ...(args.consequence !== undefined ? { consequence: args.consequence } : {}),
      ...(args.fixSuggestion !== undefined ? { fixSuggestion: args.fixSuggestion } : {}),
      ...(args.status !== undefined ? { status: args.status } : {}),
      ...(args.rejectReason !== undefined ? { rejectReason: args.rejectReason } : {}),
    }),
    TOOL_TIMEOUT.WRITE,
    'ki_event_record',
  );
  const ev = mustFindEvent(args.scope, args.event);
  return ok({ ok: true, scope: args.scope, event: `#${ev.shortId}`, issue: rec });
}

async function handleIssueDelete(args: RecordArgs) {
  const out = await withTimeout(
    deleteIssue(args.scope, args.event, args.issueId!),
    TOOL_TIMEOUT.WRITE,
    'ki_event_record',
  );
  const ev = mustFindEvent(args.scope, args.event);
  return ok({ ok: true, scope: args.scope, event: `#${ev.shortId}`, deletedId: out.deletedId });
}

export function registerEventRecordTool(server: McpServer): void {
  server.tool(
    'ki_event_record',
    '上报 / 修改 / 删除事件的提交记录与 Issue（MCP 上报；事件详情页只读展示，Issue 可在页面删除；两块数据不进 AI 分析上下文）。'
      + '单值 action：commit=上报提交记录（branch、origin、hash 必填，description / committedAt 可选；同事件同 hash 幂等，已存在时返回 duplicate=true 与已有记录）；'
      + 'issue_add=上报 Issue（description、severity、blocking 必填；severity 为 P0 / P1 / P2 / P3；blocking 为 true=阻塞 / false=非阻塞）；'
      + 'issue_update=修改 Issue 字段或状态（issueId + 至少一个可改字段，含 severity、blocking；status=rejected 需 rejectReason）；'
      + 'issue_delete=删除 Issue（issueId）。一次只做一类，字段不匹配即报错。',
    {
      scope: z.string().optional().default('default').describe('知识库名'),
      event: z.string().describe('事件 id（evt_…）、#38 或 38'),
      action: z.enum(['commit', 'issue_add', 'issue_update', 'issue_delete']).describe(
        '要做的唯一一类操作：commit / issue_add / issue_update / issue_delete',
      ),
      branch: z.string().optional().describe('[commit] 分支名（必填）'),
      origin: z.string().optional().describe('[commit] origin 地址（必填；须与事件已有 origin 一致）'),
      hash: z.string().optional().describe('[commit] commit hash（必填；6–64 位十六进制；页面展示前 6 位）'),
      description: z.string().optional().describe(
        'action=commit 时为提交描述（可选）；action=issue_add / issue_update 时为 Issue 描述（issue_add 必填）',
      ),
      committedAt: z.union([z.string(), z.number()]).optional().describe(
        '[commit] commit 的日期时间（可选；ISO 8601 字符串如 2026-12-15T10:30:00+08:00 或毫秒时间戳）；缺省时详情页回退显示上报时间',
      ),
      issueId: z.string().optional().describe('[issue_update / issue_delete] Issue 标识（iss_…）'),
      file: z.string().optional().describe('[issue_add / issue_update] 代码路径（如 src/lib/events/commits-store.ts:12），显示在代码块头部，复制时去掉行号'),
      codeBlock: z.string().optional().describe('[issue_add / issue_update] 代码块（≤8000 字）'),
      codeLanguage: z.string().optional().describe('[issue_add / issue_update] 代码块语法名（如 typescript / json），可选'),
      severity: z.enum(['P0', 'P1', 'P2', 'P3']).optional().describe(
        '[issue_add / issue_update] Issue 严重等级：P0（最高）/ P1 / P2 / P3；issue_add 必填',
      ),
      blocking: z.boolean().optional().describe(
        '[issue_add / issue_update] 是否阻塞：true=阻塞 / false=非阻塞；issue_add 必填',
      ),
      consequence: z.string().optional().describe('[issue_add / issue_update] 后果（≤2000 字）'),
      fixSuggestion: z.string().optional().describe('[issue_add / issue_update] 修复建议（≤2000 字）'),
      status: z.enum(['open', 'resolved', 'rejected']).optional().describe('[issue_update] 目标状态：open / resolved / rejected'),
      rejectReason: z.string().optional().describe('[issue_update] 拒绝原因（status=rejected 时必填且不能为空）'),
    },
    async (args) => {
      try {
        const a = args as RecordArgs;
        assertRecordActionShape(a);
        switch (a.action) {
          case 'commit': return await handleCommit(a);
          case 'issue_add': return await handleIssueAdd(a);
          case 'issue_update': return await handleIssueUpdate(a);
          case 'issue_delete': return await handleIssueDelete(a);
          default: return badArgs(`未知 action：${String(a.action)}`);
        }
      } catch (err) {
        return toolError(err);
      }
    },
  );
}
