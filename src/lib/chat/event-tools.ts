/**
 * event-tools.ts —— 对话事件作用域工具（REQ-20261217-003 · S-02）
 *
 * ═══ 为什么按轮动态追加而不是登记进 CHAT_MCP_TOOLS ═══
 *   · 未引用事件时模型不可见（作用域天然锁本轮引用事件）；
 *   · 不触发 `CHAT_MCP_TOOLS` / `MCP_TOOL_GROUPS` 的 18 条断言与配置面板；
 *   · 不重开「事件写能力进对话工具面」的旧否决边界（只暴露三类文档操作，
 *     不暴露改描述 / 改阶段 / analysis / 删事件 / 建事件）。
 *
 * ═══ 作用域（服务端锁定）═══
 *   · `eventId` 入参可选：本轮仅 1 个引用事件时缺省即它；多事件必填且必须命中本轮 contexts；
 *   · 未命中 → `EVENT_CHAT_SCOPE_INVALID`；
 *   · 文档目标库由服务端按「成员 / 参考 / 沉淀」三类解析，模型不能传任意 scope。
 *
 * ═══ 写通道 ═══
 *   · 写工具经 `submitEventToolWrite` 走 `chat-mcp-<tool>` 写串行 + 配置快照；
 *   · 收口事件：写工具包 `runWithChatEventBypass`（S-03 旁路），普通调用栈仍受 EVENT_CLOSED 锁。
 */

import type { Capability } from '../auth/capabilities.js';
import type { ChatMcpToolEntry, ChatToolArgs, ChatToolDescribe } from './mcp-tool-registry.js';
import { parseToolArgs } from './mcp-tool-registry.js';
import type { ToolDef } from './llm-client.js';
import { getSharedOperationCoordinator } from '../operation-coordinator.js';
import { loadConfig, runWithConfigSnapshot } from '../config.js';
import { withTimeout, TOOL_TIMEOUT } from '../mcp-tools/util.js';
import { GovernanceError } from '../governance-errors.js';
import { executeSyncRelation } from '../../sync-relation.js';
import { executeGetModuleInfo } from '../../get-module-info.js';
import { bindMembers, collectMembers, setMemberVisibility, unbindMember, type MemberVisibilityChoice } from '../events/members.js';
import { addRefs, listRefs, removeRef } from '../events/refs-service.js';
import { readSinkDoc } from '../events/sink-store.js';
import { runWithChatEventBypass } from '../events/event-chat-bypass.js';
import {
  assertWritableDoc as assertWritableDocForChat,
  chatCreateSinkWiki,
  chatDeleteSinkDoc,
  chatWriteSinkWiki,
  resolveChatSinkTarget,
} from '../events/sink-chat-ops.js';
import { ALL_SCOPES } from '../mcp-token.js';
import { isScopeAccessAllowed } from '../scope-access.js';
import { scheduleConsume } from '../visibility-queue.js';

export interface EventToolContext {
  /** 事件所在物理库 */
  scope: string;
  eventId: string;
  shortId: string;
  title: string;
  closed: boolean;
  /** 收口旁路令牌（本轮工具会话级，由 tool-loop 生成并登记） */
  bypassRunId: string;
  /** 本工具会话内读过正文的文档键集合（`scope\0group\0name`），供沉淀删除护栏使用 */
  readByRun: Set<string>;
  /**
   * 当前 Token 的授权 scope 集合（`null` = 鉴权未启用，全放行；`undefined` = 不校验，兼容单测）。
   * 写入目标 / 读取目标超出该集合时拒绝（跨库参考文档 / 沉淀目标库 `-wiki` 必须校验）。
   */
  authScopes?: readonly string[] | null;
}

type EventDocKind = 'member' | 'ref' | 'sink';

interface ResolvedEventDoc {
  kind: EventDocKind;
  scope: string;
  group: string;
  name: string;
}

const MAX_DOCS_PER_CALL = 10;
const MAX_CONTENT_CHARS = 20000;

/**
 * 目标库是否在 Token 授权范围内（Q3 修复）。
 *
 * `authScopes === undefined` = 不校验（兼容直接调用工具条目的单测）；`null` = 鉴权未启用；
 * 数组 = 按 `isScopeAccessAllowed` 判定（视图授权「全有或全无」）。
 */
function assertScopeAllowed(ctx: EventToolContext, targetScope: string): void {
  if (ctx.authScopes === undefined || ctx.authScopes === null) return;
  if (!isScopeAccessAllowed([...ctx.authScopes], targetScope, { config: loadConfig() })) {
    throw new GovernanceError(
      'EVENT_CHAT_SCOPE_INVALID',
      `无权访问知识库「${targetScope}」中的文档（超出当前 Token 授权范围）`,
      { targetScope },
    );
  }
}

/**
 * 工具返回走**普通对象**（与 `CHAT_MCP_TOOLS` 注册表同契约）：tool-loop 归一逻辑据此识别
 * `{ ok:false }` 并设置 `tool_end.error`；返回 MCP content 包装会让失败被静默。 */
function ok(payload: Record<string, unknown>) {
  return payload;
}

function fail(error: unknown) {
  if (error instanceof GovernanceError) {
    return { ok: false, code: error.code, error: error.message, ...(error.details ? { details: error.details } : {}) };
  }
  const message = error instanceof Error ? error.message : String(error);
  return { ok: false, error: message };
}

/** 命中本轮引用事件（`eventId` 缺省 = 单事件；多事件必填） */
function pickEventContext(contexts: readonly EventToolContext[], eventIdRaw: unknown): EventToolContext {
  if (contexts.length === 0) {
    throw new GovernanceError('EVENT_CHAT_SCOPE_INVALID', '本轮没有引用事件，不能使用事件工具');
  }
  const asked = typeof eventIdRaw === 'string' ? eventIdRaw.trim() : '';
  if (!asked) {
    if (contexts.length === 1) return contexts[0]!;
    throw new GovernanceError(
      'EVENT_CHAT_SCOPE_INVALID',
      `本轮引用了 ${contexts.length} 个事件，请用 eventId 指定：${contexts.map((c) => `${c.shortId} ${c.title}（${c.eventId}）`).join('、')}`,
    );
  }
  const hit = contexts.find((c) => c.eventId === asked || c.shortId === asked);
  if (!hit) {
    throw new GovernanceError(
      'EVENT_CHAT_SCOPE_INVALID',
      `事件「${asked}」不在本轮引用事件中；只能操作：${contexts.map((c) => `${c.shortId} ${c.title}（${c.eventId}）`).join('、')}`,
    );
  }
  return hit;
}

/**
 * 认定文档属于该事件的哪一类（成员 / 参考 / 沉淀）并解析真实目标库。
 * 同时命中多类时优先成员（与事件页行为一致）。
 */
async function resolveEventDocTarget(
  ctx: EventToolContext,
  doc: { group: string; name: string; sourceScope?: string },
): Promise<ResolvedEventDoc> {
  const group = doc.group.trim();
  const name = doc.name.trim();
  if (!group || !name) {
    throw new GovernanceError('EVENT_DOCS_INVALID', '文档目标需要 group 与 name');
  }
  const members = collectMembers(ctx.scope, ctx.eventId);
  if (members.some((m) => m.group === group && m.name === name)) {
    return { kind: 'member', scope: ctx.scope, group, name };
  }
  const refs = listRefs(ctx.scope, ctx.eventId).refs;
  const refHit = refs.find((r) => r.group === group && r.name === name);
  if (refHit) {
    return { kind: 'ref', scope: refHit.sourceScope ?? ctx.scope, group, name };
  }
  const sink = readSinkDoc(ctx.scope, ctx.eventId);
  if (sink && ((sink.wiki && sink.wiki.group === group && sink.wiki.name === name)
    || (sink.changes ?? []).some((c) => c.group === group && c.name === name))) {
    const target = await resolveChatSinkTarget(ctx.scope, ctx.eventId);
    return { kind: 'sink', scope: target.targetScope, group, name };
  }
  throw new GovernanceError(
    'DOC_NOT_FOUND',
    `「${group} / ${name}」不属于本轮引用事件（${ctx.shortId} ${ctx.title}）的关联 / 参考 / 沉淀文档；请先看事件快照清单或 event_doc_read`,
    { group, name, eventId: ctx.eventId },
  );
}

/** 写工具底座：写串行 + 配置快照 + 收口旁路包裹（旁路只在本调用栈内生效） */
export function submitEventToolWrite<T>(
  toolName: string,
  context: EventToolContext,
  fn: () => Promise<T>,
): Promise<T> {
  const config = loadConfig();
  return getSharedOperationCoordinator()
    .submit(
      { operation: `chat-mcp-${toolName}`, params: { scope: context.scope } },
      () => runWithConfigSnapshot(config, () => runWithChatEventBypass(
        { scope: context.scope, eventId: context.eventId, runId: context.bypassRunId },
        fn,
      )),
      [context.scope],
    )
    .then((outcome) => outcome.result as T);
}

/** 读工具底座：读车道（`READ_MCP_TOOLS` 已登记 event_doc_read）+ 配置快照 */
function submitEventToolRead<T>(
  toolName: string,
  context: EventToolContext,
  fn: () => Promise<T>,
): Promise<T> {
  const config = loadConfig();
  return getSharedOperationCoordinator()
    .submit(
      { operation: `chat-mcp-${toolName}`, params: { scope: context.scope } },
      () => runWithConfigSnapshot(config, fn),
      [context.scope],
    )
    .then((outcome) => outcome.result as T);
}

function describeArgs(args: ChatToolArgs): ChatToolDescribe {
  const summarized: Record<string, string | number | boolean> = {};
  for (const [k, v] of Object.entries(args)) {
    if (k === 'content' || k === 'docs') continue; // 大字段不进摘要
    if (typeof v === 'string') summarized[k] = v.length > 60 ? `${v.slice(0, 60)}…` : v;
    else if (typeof v === 'number' || typeof v === 'boolean') summarized[k] = v;
  }
  return Object.keys(summarized).length > 0 ? { args: summarized } : {};
}

type EventArgSpec = Parameters<typeof parseToolArgs>[2][number];

function makeEventToolEntry(config: {
  name: string;
  readOnly: boolean;
  description: string;
  properties: Record<string, unknown>;
  required: readonly string[];
  specs: readonly EventArgSpec[];
  run: (ctx: EventToolContext, args: ChatToolArgs) => Promise<unknown>;
}): ChatMcpToolEntry {
  const def: ToolDef = {
    type: 'function',
    function: {
      name: config.name,
      description: config.description,
      parameters: {
        type: 'object',
        properties: {
          eventId: { type: 'string', description: '本轮引用的事件 id（仅引用 1 个事件时可省略；多个事件时必须是其中之一）' },
          ...config.properties,
        },
        required: [...config.required],
      },
    },
  };
  const specs: EventArgSpec[] = [{ key: 'eventId', type: 'string' }, ...config.specs.map((sp) => {
    const anySp = sp as EventArgSpec & { enum?: readonly string[] };
    if (anySp.enum && !anySp.values) {
      const { enum: en, ...rest } = anySp;
      return { ...rest, values: en } as EventArgSpec;
    }
    return sp;
  })];
  return {
    name: config.name,
    readOnly: config.readOnly,
    def,
    parse: (raw) => parseToolArgs(raw, config.name, specs),
    describe: describeArgs,
    run: async (_scope, args, ctx) => {
      const contexts = ctx?.eventContexts ?? [];
      try {
        const picked = pickEventContext(contexts, args.eventId);
        return await config.run(picked, args);
      } catch (err) {
        return fail(err);
      }
    },
  };
}

/** 构造 9 个事件作用域工具条目（按能力过滤：viewer 只留 event_doc_read） */
export function createEventScopedToolEntries(
  contexts: readonly EventToolContext[],
  opts?: { capabilities?: ReadonlySet<Capability> },
): ChatMcpToolEntry[] {
  if (contexts.length === 0) return [];
  const caps = opts?.capabilities;
  const allowRead = !caps || caps.has('knowledge.read');
  const allowWrite = !caps || caps.has('knowledge.write');
  const entries: ChatMcpToolEntry[] = [];

  if (allowRead) {
    entries.push(makeEventToolEntry({
      name: 'event_doc_read',
      readOnly: true,
      description: '读取本轮引用事件的三类文档正文（关联文档 / 参考文档 / 沉淀 wiki 或 changes 中记录的文档）；只能读属于该事件的文档。',
      properties: {
        group: { type: 'string', description: '文档所在 Group 路径' },
        name: { type: 'string', description: '文档名（relation）' },
        start_line: { type: 'integer', minimum: 1, description: '分段读取：起始行（1-based）' },
        max_chars: { type: 'integer', minimum: 200, maximum: 60000, description: '分段读取：本次正文的字符上限' },
      },
      required: ['group', 'name'],
      specs: [
        { key: 'group', type: 'string', required: true },
        { key: 'name', type: 'string', required: true },
        { key: 'start_line', type: 'int' },
        { key: 'max_chars', type: 'int' },
      ],
      run: async (ctx, a) => {
        const target = await resolveEventDocTarget(ctx, { group: a.group as string, name: a.name as string });
        assertScopeAllowed(ctx, target.scope);
        const res = await submitEventToolRead('event_doc_read', ctx, () => withTimeout(
          Promise.resolve().then(() => executeGetModuleInfo({
            scope: target.scope,
            group: target.group,
            relation: target.name,
            ...(a.start_line !== undefined ? { startLine: a.start_line as number } : {}),
            ...(a.max_chars !== undefined ? { maxChars: a.max_chars as number } : {}),
          })),
          TOOL_TIMEOUT.READ,
          'event_doc_read',
        ));
        if (!res.ok) {
          throw new GovernanceError('DOC_NOT_FOUND', res.error ?? `读取失败：${target.group}/${target.name}`, { group: target.group, name: target.name });
        }
        // 读过正文 → 记入本轮证据集（沉淀删除护栏用）
        ctx.readByRun.add(`${target.scope}\u0000${target.group}\u0000${target.name}`);
        return ok({
          ok: true,
          kind: target.kind,
          scope: target.scope,
          group: target.group,
          name: target.name,
          content: res.content,
          revision: res.revision,
          totalLines: res.totalLines,
          ...(res.truncated === true ? { truncated: true, nextStart: res.nextStart } : {}),
        });
      },
    }));
  }

  if (!allowWrite) return entries;

  entries.push(makeEventToolEntry({
    name: 'event_members_add',
    readOnly: false,
    description: '给本轮引用的事件新增关联文档（绑定库里已有文档；同库；可选档位 stage=跟随阶段 / searchable=可检索 / hidden=不可检索）。',
    properties: {
      docs: {
        type: 'array', maxItems: MAX_DOCS_PER_CALL,
        description: '要绑定的文档列表（≤10）',
        items: {
          type: 'object',
          properties: {
            group: { type: 'string' },
            name: { type: 'string' },
            visibility: { type: 'string', enum: ['stage', 'searchable', 'hidden'] },
          },
          required: ['group', 'name'],
        },
      },
    },
    required: ['docs'],
    specs: [{ key: 'docs', type: 'objectArray', required: true, itemKeys: ['group', 'name', 'visibility'], itemRequired: ['group', 'name'] }],
    run: async (ctx, a) => {
      const docs = (a.docs as Array<{ group: string; name: string; visibility?: string }>).map((d) => ({
        group: String(d.group ?? '').trim(),
        name: String(d.name ?? '').trim(),
        ...(d.visibility ? { visibility: d.visibility as MemberVisibilityChoice } : {}),
      }));
      const result = await submitEventToolWrite('event_members_add', ctx, () => withTimeout(
        bindMembers(ctx.scope, ctx.eventId, { docs, by: 'ai' }),
        TOOL_TIMEOUT.WRITE,
        'event_members_add',
      ));
      if (result.pending.length > 0) void scheduleConsume(ctx.scope);
      const parts = [`已挂上 ${result.bound.length} 篇`];
      if (result.skipped.length > 0) parts.push(`跳过 ${result.skipped.length} 篇（已在本事件或重复提交）`);
      if (result.failed.length > 0) parts.push(`${result.failed.length} 篇被拒：${result.failed[0]!.error}`);
      if (result.visibilityFailed.length > 0) parts.push(`⚠ ${result.visibilityFailed.length} 篇索引未能摘除，仍可能被检索到`);
      return ok({
        ok: true,
        action: 'members_add',
        event: { id: result.event.id, shortId: `#${result.event.shortId}` },
        bound: result.bound,
        skipped: result.skipped,
        failed: result.failed,
        ...(result.visibilityFailed.length > 0 ? { visibilityFailed: result.visibilityFailed } : {}),
        visibility: result.visibility,
        hint: parts.join('；'),
      });
    },
  }));

  entries.push(makeEventToolEntry({
    name: 'event_members_remove',
    readOnly: false,
    description: '移除本轮引用事件的关联文档（= 解绑回 wiki，文档仍可检索、**不删除文档、不进回收站**）。',
    properties: {
      docs: {
        type: 'array', maxItems: MAX_DOCS_PER_CALL,
        description: '要移除的关联文档列表（≤10）',
        items: { type: 'object', properties: { group: { type: 'string' }, name: { type: 'string' } }, required: ['group', 'name'] },
      },
    },
    required: ['docs'],
    specs: [{ key: 'docs', type: 'objectArray', required: true, itemKeys: ['group', 'name'], itemRequired: ['group', 'name'] }],
    run: async (ctx, a) => {
      const docs = a.docs as Array<{ group: string; name: string }>;
      const removed: Array<{ group: string; name: string }> = [];
      const failed: Array<{ group: string; name: string; code: string; error: string }> = [];
      let pending: string[] = [];
      for (const doc of docs) {
        try {
          const res = await submitEventToolWrite('event_members_remove', ctx, () => withTimeout(
            unbindMember(ctx.scope, ctx.eventId, doc.group, doc.name),
            TOOL_TIMEOUT.WRITE,
            'event_members_remove',
          ));
          removed.push(res.removed);
          if (res.pending.length > 0) pending = [...new Set([...pending, ...res.pending])];
        } catch (err) {
          const code = (err as { code?: string }).code ?? 'UNBIND_FAILED';
          failed.push({ ...doc, code, error: (err as Error).message });
        }
      }
      if (pending.length > 0) void scheduleConsume(ctx.scope);
      return ok({
        ok: true,
        action: 'members_remove',
        removed,
        failed,
        ...(pending.length > 0 ? { indexPending: pending } : {}),
        hint: `已解绑 ${removed.length} 篇（文档回长期保留，仍可被检索；未删除文档正文）`
          + (failed.length > 0 ? `；${failed.length} 篇失败：${failed[0]!.error}` : ''),
      });
    },
  }));

  entries.push(makeEventToolEntry({
    name: 'event_member_visibility',
    readOnly: false,
    description: '修改本轮引用事件的一篇关联文档的可检索档位：stage（跟随阶段）/ searchable（可检索）/ hidden（不可检索）。',
    properties: {
      group: { type: 'string', description: '关联文档 Group 路径' },
      name: { type: 'string', description: '关联文档名' },
      visibility: { type: 'string', enum: ['stage', 'searchable', 'hidden'], description: '目标档位' },
    },
    required: ['group', 'name', 'visibility'],
    specs: [
      { key: 'group', type: 'string', required: true },
      { key: 'name', type: 'string', required: true },
      { key: 'visibility', type: 'string', required: true, enum: ['stage', 'searchable', 'hidden'] },
    ],
    run: async (ctx, a) => {
      const doc = { group: a.group as string, name: a.name as string };
      const target = await resolveEventDocTarget(ctx, doc);
      if (target.kind !== 'member') {
        throw new GovernanceError('DOC_NOT_FOUND', `「${doc.group} / ${doc.name}」不是事件 ${ctx.shortId} 的关联文档（只有关联文档才能改档位）`, doc);
      }
      const result = await submitEventToolWrite('event_member_visibility', ctx, () => withTimeout(
        setMemberVisibility(ctx.scope, ctx.eventId, doc, a.visibility as MemberVisibilityChoice),
        TOOL_TIMEOUT.WRITE,
        'event_member_visibility',
      ));
      if (result.pending.length > 0) void scheduleConsume(ctx.scope);
      return ok({
        ok: true,
        action: 'memberVisibility',
        doc: result.doc,
        visibility: result.visibility,
        pending: result.pending,
        ...(result.visibilityFailed.length > 0 ? { visibilityFailed: result.visibilityFailed } : {}),
        hint: `已将「${doc.name}」设为${result.visibility.mode === 'hidden' ? '不可检索' : result.visibility.mode === 'fts-only' ? '仅全文可命中' : '可检索'}`
          + (result.visibility.source === 'override' ? '（已指定，不再跟随阶段）' : '（跟随事件阶段）')
          + (result.visibilityFailed.length > 0 ? `；⚠ ${result.visibilityFailed.length} 项索引未能摘除，仍可能被检索到` : '')
          + (result.pending.length > 0 ? '；索引补齐中，数秒后生效' : ''),
      });
    },
  }));

  entries.push(makeEventToolEntry({
    name: 'event_refs_add',
    readOnly: false,
    description: '给本轮引用的事件新增参考文档（只建立引用，不改变被引文档的分类与可见性；可跨库用 sourceScope）。',
    properties: {
      docs: {
        type: 'array', maxItems: MAX_DOCS_PER_CALL,
        description: '要加入参考的文档列表（≤10）',
        items: {
          type: 'object',
          properties: {
            group: { type: 'string' },
            name: { type: 'string' },
            sourceScope: { type: 'string', description: '文档实际所在库（跨库引用时填）' },
          },
          required: ['group', 'name'],
        },
      },
    },
    required: ['docs'],
    specs: [{ key: 'docs', type: 'objectArray', required: true, itemKeys: ['group', 'name', 'sourceScope'], itemRequired: ['group', 'name'] }],
    run: async (ctx, a) => {
      const docs = (a.docs as Array<{ group: string; name: string; sourceScope?: string }>).map((d) => ({
        group: String(d.group ?? '').trim(),
        name: String(d.name ?? '').trim(),
        ...(d.sourceScope ? { sourceScope: d.sourceScope } : {}),
      }));
      const added: Array<{ group: string; name: string }> = [];
      const skipped: Array<{ group: string; name: string; reason: 'duplicate' | 'already-associated' }> = [];
      const failed: Array<{ group: string; name: string; code: string; error: string }> = [];
      for (const doc of docs) {
        try {
          const src = doc.sourceScope ?? ctx.scope;
          assertScopeAllowed(ctx, src);
          const res = await submitEventToolWrite('event_refs_add', ctx, () => withTimeout(
            Promise.resolve().then(() => addRefs(ctx.scope, ctx.eventId, {
              docs: [doc],
              addedBy: 'ai',
              // 跨库鉴权：与 HTTP / MCP 同口径（缺省不传 = 只允许事件库）
              ...(ctx.authScopes !== undefined ? { tokenScopes: ctx.authScopes === null ? [ALL_SCOPES] : [...ctx.authScopes] } : {}),
            })),
            TOOL_TIMEOUT.WRITE,
            'event_refs_add',
          ));
          if (res.added > 0) added.push({ group: doc.group, name: doc.name });
          for (const _dup of res.skipped) skipped.push({ group: doc.group, name: doc.name, reason: 'duplicate' });
        } catch (err) {
          const code = (err as { code?: string }).code ?? 'REF_ADD_FAILED';
          if (code === 'REF_ALREADY_ADDED') skipped.push({ group: doc.group, name: doc.name, reason: 'duplicate' });
          else if (code === 'REF_ALREADY_ASSOCIATED') skipped.push({ group: doc.group, name: doc.name, reason: 'already-associated' });
          else failed.push({ ...doc, code, error: (err as Error).message });
        }
      }
      return ok({
        ok: true,
        action: 'refs_add',
        added: added.length,
        addedList: added,
        skipped,
        failed,
        hint: `已加入 ${added.length} 条参考文档`
          + (failed.length > 0 ? `；${failed.length} 条失败：${failed[0]!.error}` : '')
          + '；被引文档的分类与可见性未做任何改动',
      });
    },
  }));

  entries.push(makeEventToolEntry({
    name: 'event_refs_remove',
    readOnly: false,
    description: '移除本轮引用事件的一条参考文档（只解除引用，**不删除被引文档正文、不改其分类**）。',
    properties: {
      docs: {
        type: 'array', maxItems: MAX_DOCS_PER_CALL,
        description: '要移除的参考文档列表（≤10）',
        items: {
          type: 'object',
          properties: { group: { type: 'string' }, name: { type: 'string' }, sourceScope: { type: 'string' } },
          required: ['group', 'name'],
        },
      },
    },
    required: ['docs'],
    specs: [{ key: 'docs', type: 'objectArray', required: true, itemKeys: ['group', 'name', 'sourceScope'], itemRequired: ['group', 'name'] }],
    run: async (ctx, a) => {
      const docs = a.docs as Array<{ group: string; name: string; sourceScope?: string }>;
      const removed: Array<{ group: string; name: string }> = [];
      const failed: Array<{ group: string; name: string; code: string; error: string }> = [];
      const releasedVisibility: Array<{ group: string; name: string }> = [];
      for (const doc of docs) {
        try {
          assertScopeAllowed(ctx, doc.sourceScope ?? ctx.scope);
          const outcome = await submitEventToolWrite('event_refs_remove', ctx, () => withTimeout(
            removeRef(ctx.scope, ctx.eventId, { ...(doc.sourceScope ? { sourceScope: doc.sourceScope } : {}), group: doc.group, name: doc.name }),
            TOOL_TIMEOUT.WRITE,
            'event_refs_remove',
          ));
          if (outcome.releasedVisibility) releasedVisibility.push({ group: doc.group, name: doc.name });
          removed.push({ group: doc.group, name: doc.name });
        } catch (err) {
          const code = (err as { code?: string }).code ?? 'REF_REMOVE_FAILED';
          failed.push({ ...doc, code, error: (err as Error).message });
        }
      }
      return ok({
        ok: true,
        action: 'refs_remove',
        removed,
        failed,
        ...(releasedVisibility.length > 0 ? { releasedVisibility } : {}),
        hint: `已移除 ${removed.length} 条参考文档（被引文档未改动）`
          + (failed.length > 0 ? `；${failed.length} 条失败：${failed[0]!.error}` : ''),
      });
    },
  }));

  entries.push(makeEventToolEntry({
    name: 'event_doc_write',
    readOnly: false,
    description: '改写本轮引用事件的关联 / 参考 / 沉淀文档正文（覆盖整篇正文；保留原分类与事件绑定；数据源托管文档与有未结束编辑草稿的文档会被拒绝）。改沉淀 wiki 正文也可用 event_sink_write。',
    properties: {
      group: { type: 'string', description: '文档 Group 路径' },
      name: { type: 'string', description: '文档名（relation）' },
      content: { type: 'string', description: `新的完整 Markdown 正文（≤${MAX_CONTENT_CHARS} 字）` },
      reason: { type: 'string', description: '为什么改（写入回执，可选）' },
    },
    required: ['group', 'name', 'content'],
    specs: [
      { key: 'group', type: 'string', required: true },
      { key: 'name', type: 'string', required: true },
      { key: 'content', type: 'string', required: true },
      { key: 'reason', type: 'string' },
    ],
    run: async (ctx, a) => {
      const content = String(a.content ?? '');
      if (!content.trim()) throw new GovernanceError('EVENT_DOCS_INVALID', 'content 不能为空');
      if (content.length > MAX_CONTENT_CHARS) {
        throw new GovernanceError('EVENT_DOCS_INVALID', `content 不得超过 ${MAX_CONTENT_CHARS} 字（收到 ${content.length}）`);
      }
      const target = await resolveEventDocTarget(ctx, { group: a.group as string, name: a.name as string });
      assertScopeAllowed(ctx, target.scope);
      // 数据源托管 / 屏蔽 / 有未结束编辑草稿 → 拒绝改正文（与 event_sink_write 共用同一校验）
      assertWritableDocForChat(target.scope, target.group, target.name);
      const res = await submitEventToolWrite('event_doc_write', ctx, () => withTimeout(
        Promise.resolve().then(() => executeSyncRelation({
          scope: target.scope,
          group: target.group,
          relation: target.name,
          moduleInfo: content,
        })),
        TOOL_TIMEOUT.WRITE,
        'event_doc_write',
      ));
      if (!res.ok) {
        throw new GovernanceError('SINK_DELETE_FAILED', `写入失败：${res.error ?? '未知错误'}`, { group: target.group, name: target.name });
      }
      return ok({
        ok: true,
        action: 'doc_write',
        kind: target.kind,
        scope: target.scope,
        group: target.group,
        name: target.name,
        wikiSynced: res.wikiSynced === true,
        lifecycle: res.lifecycle,
        ...(res.visibility ? { visibility: res.visibility } : {}),
        hint: `已更新「${target.group} / ${target.name}」正文（${target.kind === 'member' ? '关联文档' : target.kind === 'ref' ? '参考文档' : '沉淀文档'}）`
          + (res.wikiSynced ? '，wiki 源文件已同步' : ''),
      });
    },
  }));

  entries.push(makeEventToolEntry({
    name: 'event_sink_write',
    readOnly: false,
    description: '改写或新建本轮引用事件的沉淀 wiki：create=false（缺省）覆盖已有沉淀 wiki 正文；create=true 仅当该事件当前没有沉淀 wiki 时新建（需给 group 与 name）。',
    properties: {
      content: { type: 'string', description: `新的完整 Markdown 正文（≤${MAX_CONTENT_CHARS} 字）` },
      create: { type: 'boolean', description: 'true = 新建沉淀 wiki（仅当前没有沉淀 wiki 时允许）；缺省 false' },
      group: { type: 'string', description: 'create=true 时必填：新建沉淀 wiki 的 Group 路径' },
      name: { type: 'string', description: 'create=true 时必填：新建沉淀 wiki 的文档名' },
      reason: { type: 'string', description: '为什么改 / 新建（写入 .sink.json 的 changes）' },
    },
    required: ['content'],
    specs: [
      { key: 'content', type: 'string', required: true },
      { key: 'create', type: 'boolean' },
      { key: 'group', type: 'string' },
      { key: 'name', type: 'string' },
      { key: 'reason', type: 'string' },
    ],
    run: async (ctx, a) => {
      const content = String(a.content ?? '');
      if (!content.trim()) throw new GovernanceError('EVENT_DOCS_INVALID', 'content 不能为空');
      if (content.length > MAX_CONTENT_CHARS) {
        throw new GovernanceError('EVENT_DOCS_INVALID', `content 不得超过 ${MAX_CONTENT_CHARS} 字（收到 ${content.length}）`);
      }
      const create = a.create === true;
      const targetScope = (await resolveChatSinkTarget(ctx.scope, ctx.eventId)).targetScope;
      assertScopeAllowed(ctx, targetScope);
      const res = await submitEventToolWrite('event_sink_write', ctx, () => withTimeout(
        Promise.resolve().then(() => create
          ? chatCreateSinkWiki({
            scope: ctx.scope, eventId: ctx.eventId, content,
            group: String(a.group ?? '').trim(),
            name: String(a.name ?? '').trim(),
            ...(a.reason ? { reason: String(a.reason) } : {}),
          })
          : chatWriteSinkWiki({
            scope: ctx.scope, eventId: ctx.eventId, content,
            ...(a.reason ? { reason: String(a.reason) } : {}),
          })),
        TOOL_TIMEOUT.WRITE,
        'event_sink_write',
      ));
      return ok({ ok: true, action: res.action, targetScope: res.targetScope, wiki: res.wiki, wikiSynced: res.wikiSynced, hint: res.hint });
    },
  }));

  entries.push(makeEventToolEntry({
    name: 'event_sink_delete',
    readOnly: false,
    description: '删除本轮引用事件的沉淀文档（移入回收站，7 天内可恢复）。依据事件描述与真实代码逻辑判断过期 / 内容错误后使用；必须先读过该文档正文并给出理由。护栏：数据源文档拒绝、被其他事件引用的只解绑、手写 wiki / 未读正文 / 理由缺证据 / 超 20 篇拒绝。缺省删沉淀 wiki 本身。',
    properties: {
      group: { type: 'string', description: '要删的沉淀文档 Group（缺省 = 沉淀 wiki）' },
      name: { type: 'string', description: '要删的沉淀文档名（缺省 = 沉淀 wiki）' },
      reason: { type: 'string', description: '删除理由（必填；需给出内容证据：被谁取代 / 与什么冲突 / 与代码哪处不符）' },
    },
    required: ['reason'],
    specs: [
      { key: 'group', type: 'string' },
      { key: 'name', type: 'string' },
      { key: 'reason', type: 'string', required: true },
    ],
    run: async (ctx, a) => {
      const targetScope = (await resolveChatSinkTarget(ctx.scope, ctx.eventId)).targetScope;
      assertScopeAllowed(ctx, targetScope);
      const res = await submitEventToolWrite('event_sink_delete', ctx, () => withTimeout(
        Promise.resolve().then(() => chatDeleteSinkDoc({
          scope: ctx.scope,
          eventId: ctx.eventId,
          ...(a.group ? { group: String(a.group) } : {}),
          ...(a.name ? { name: String(a.name) } : {}),
          reason: String(a.reason ?? ''),
          readByRun: ctx.readByRun,
          runId: ctx.bypassRunId,
        })),
        TOOL_TIMEOUT.WRITE,
        'event_sink_delete',
      ));
      return ok({
        ok: true,
        action: 'sink_delete',
        mode: res.mode,
        ...(res.deleted !== undefined ? { deleted: res.deleted } : {}),
        ...(res.unlinked ? { unlinked: res.unlinked } : {}),
        ...(res.trash ? { trash: res.trash } : {}),
        hint: res.hint,
      });
    },
  }));

  return entries;
}
