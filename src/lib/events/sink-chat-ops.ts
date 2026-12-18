/**
 * sink-chat-ops.ts —— 对话事件工具专用的沉淀文档读写删服务（REQ-20261217-003 · S-03）
 *
 * ═══ 职责 ═══
 * 给 S-02 的 `event_sink_write` / `event_sink_delete` 提供三个服务端动作：
 *   1. `chatWriteSinkWiki`：覆盖沉淀 wiki 正文（目标库按事件解析，模型不可指定 scope）；
 *   2. `chatCreateSinkWiki`：无沉淀 wiki 时新建（每事件单 wiki；写 `.sink.json` 的 wiki 与 changes）；
 *   3. `chatDeleteSinkDoc`：AI 自主删除（直接进回收站）——复用 `planSinkDispositions` 护栏，
 *      传 `confirmDelete:false` 只关掉「全局确认开关」；数据源只读 / 被其他事件引用只解绑 /
 *      手写 wiki / 未读正文 / 理由缺证据 / >20 篇 命中一律拒绝，不降级入待确认。
 *
 * ═══ 两条边界 ═══
 *   · 不改沉淀 runner（`sink-runner.ts`）与 `ki_sink_delete` 的既有语义；
 *   · 删除仍走 `deleteDocument`（进回收站 7 天可恢复），不物理删除。
 */

import { GovernanceError } from '../governance-errors.js';
import { loadConfig } from '../config.js';
import { executeSyncRelation } from '../../sync-relation.js';
import { resolveSinkTarget } from '../sink-scope.js';
import { resolveWikiRootDir } from '../wiki-doc-path.js';
import { loadGroupCache } from '../group-cache.js';
import { activeDrafts } from '../relation-edit-draft.js';
import { findEventIn, readAllEvents } from './store.js';
import { readSinkDoc, patchSinkDoc, writeSinkDocUnlocked, withSinkLock, CURRENT_BOOT_ID } from './sink-store.js';
import {
  dispositionKeyOf,
  executeSinkDispositions,
  planSinkDispositions,
  unlinkSinkCandidates,
} from './sink-disposition.js';
import type { SinkDoc } from './sink-store.js';

export interface ChatWriteSinkArgs {
  scope: string;
  eventId: string;
  content: string;
  /** 仅 `chatCreateSinkWiki` 必填：新建沉淀 wiki 的 group / name */
  group?: string;
  name?: string;
  /** 新建 / 覆盖的理由（写入 `.sink.json` 的 changes） */
  reason?: string;
}

export interface ChatSinkWriteResult {
  ok: true;
  action: 'update' | 'create';
  targetScope: string;
  wiki: { group: string; name: string };
  wikiSynced?: boolean;
  /** 元数据（.sink.json）回写失败的提示：文档已变更但记录未同步 */
  warning?: string;
  hint: string;
}

export interface ChatDeleteSinkArgs {
  scope: string;
  eventId: string;
  /** 目标文档（缺省 = 沉淀 wiki 本身）；只允许该事件沉淀产物中的文档 */
  group?: string;
  name?: string;
  reason: string;
  /** 本轮对话工具会话内真正读过正文的文档键（`scope\0group\0name`） */
  readByRun: ReadonlySet<string>;
  /** 本轮工具会话的旁路令牌（unlink 走 sink 旁路需活跃 runId；删除本身不进旁路） */
  runId: string;
}

export interface ChatSinkDeleteResult {
  ok: true;
  mode: 'deleted' | 'unlinked';
  deleted?: number;
  unlinked?: string[];
  trash?: string;
  /** 元数据（.sink.json）回写失败的提示：文档已删除但记录未同步 */
  warning?: string;
  hint: string;
}

function requireEvent(scope: string, eventId: string) {
  const event = findEventIn(readAllEvents(scope), eventId);
  if (!event) {
    throw new GovernanceError('EVENT_NOT_FOUND', `事件 ${eventId} 不存在（可能已被删除）`, { eventId });
  }
  return event;
}

/**
 * 解析事件的沉淀目标库：已有 `.sink.json` → `targetScope`；
 * 否则 `resolveSinkTarget(create:false)`（不自动建库；无 wiki 回写目录 → `SINK_SCOPE_NOT_WRITABLE`）。
 */
export async function resolveChatSinkTarget(
  scope: string,
  eventId: string,
): Promise<{ targetScope: string; wikiRoot: string }> {
  const doc = readSinkDoc(scope, eventId);
  if (doc) {
    const root = resolveWikiRootDir(doc.targetScope);
    if (!root.dir) {
      throw new GovernanceError(
        'SINK_SCOPE_NOT_WRITABLE',
        `沉淀目标库「${doc.targetScope}」没有可用的 wiki 回写目录，不能写入沉淀文档`,
        { targetScope: doc.targetScope },
      );
    }
    return { targetScope: doc.targetScope, wikiRoot: root.dir };
  }
  const cfg = loadConfig();
  const resolved = await resolveSinkTarget(cfg, scope, { create: false });
  return { targetScope: resolved.target.writeScope, wikiRoot: resolved.target.wikiRoot };
}

/** 改正文前的通用校验：文档存在、非数据源、非屏蔽、无未结束草稿（event_doc_write 共用） */
export function assertWritableDoc(targetScope: string, group: string, name: string): void {
  const cache = loadGroupCache(targetScope, group);
  const rel = cache?.hot_relations.find((r) => r.text === name);
  if (cache && rel) {
    if (rel.isImported === true) {
      throw new GovernanceError(
        'SINK_DATA_SOURCE_READONLY',
        `「${name}」是数据源托管文档，正文由外部同步，不能改也不能删`,
        { group, name },
      );
    }
    if (rel.blockedAt !== undefined) {
      throw new GovernanceError(
        'DOC_BLOCKED',
        `「${name}」已被屏蔽，不能同名覆盖写入；请先在 Web「分类」页解除屏蔽`,
        { group, name },
      );
    }
  }
  // 未结束编辑草稿：改正文会与在途草稿冲突，删除入口同样会被拒（doc-delete 预检）
  const drafts = activeDrafts(targetScope).filter((d) => d.group === group && d.relation === name);
  if (drafts.length > 0) {
    throw new GovernanceError(
      'DOC_EDIT_IN_PROGRESS',
      `「${name}」有 ${drafts.length} 条未结束的编辑草稿，请先在编辑器里保存或取消后再操作`,
      { group, name, pendingDrafts: drafts.length },
    );
  }
}

/** 覆盖沉淀 wiki 正文（要求该事件已有沉淀产物且 `wiki` 指向文档） */
export async function chatWriteSinkWiki(args: ChatWriteSinkArgs): Promise<ChatSinkWriteResult> {
  const { scope, eventId, content } = args;
  requireEvent(scope, eventId);
  const doc = readSinkDoc(scope, eventId);
  if (!doc || !doc.wiki) {
    throw new GovernanceError(
      'SINK_WIKI_MISSING',
      `事件 ${eventId} 还没有沉淀 wiki；如需新建请用 create=true（或先跑一次 AI 沉淀）`,
      { eventId },
    );
  }
  const wiki = doc.wiki;
  const target = await resolveChatSinkTarget(scope, eventId);
  assertWritableDoc(target.targetScope, wiki.group, wiki.name);
  const res = await executeSyncRelation({
    scope: target.targetScope,
    group: wiki.group,
    relation: wiki.name,
    moduleInfo: content,
  });
  if (!res.ok) {
    throw new GovernanceError('SINK_DELETE_FAILED', `写入沉淀 wiki 失败：${res.error ?? '未知错误'}`, { group: wiki.group, name: wiki.name });
  }
  let warning: string | undefined;
  await patchSinkDoc(scope, eventId, 'chat-sink-write', (cur) => ({
    ...cur,
    changes: [
      ...(cur.changes ?? []),
      {
        scope: target.targetScope,
        group: wiki.group,
        name: wiki.name,
        action: 'update' as const,
        reason: args.reason?.trim() || '对话中改写沉淀 wiki 正文',
      },
    ],
  })).catch((err: unknown) => {
    warning = `沉淀记录（.sink.json）回写失败：${err instanceof Error ? err.message : String(err)}`;
  });
  return {
    ok: true,
    action: 'update',
    targetScope: target.targetScope,
    wiki: { group: wiki.group, name: wiki.name },
    wikiSynced: res.wikiSynced === true,
    ...(warning ? { warning } : {}),
    hint: `已更新沉淀 wiki「${wiki.group} / ${wiki.name}」正文（目标库 ${target.targetScope}）${res.wikiSynced ? '，wiki 源文件已同步' : ''}${warning ? `；⚠ ${warning}` : ''}`,
  };
}

/** 新建沉淀 wiki（仅当该事件当前没有沉淀 wiki；每事件单 wiki） */
export async function chatCreateSinkWiki(
  args: ChatWriteSinkArgs & { group: string; name: string; reason?: string },
): Promise<ChatSinkWriteResult> {
  const { scope, eventId, content, group, name } = args;
  const event = requireEvent(scope, eventId);
  const existing = readSinkDoc(scope, eventId);
  if (existing?.wiki) {
    throw new GovernanceError(
      'SINK_WIKI_EXISTS',
      `事件 ${eventId} 已有沉淀 wiki「${existing.wiki.group} / ${existing.wiki.name}」；请用 create=false 改正文，或先删除旧 wiki 再新建`,
      { existing: existing.wiki },
    );
  }
  const target = await resolveChatSinkTarget(scope, eventId);
  // 目标已有同名文档（非本事件沉淀）→ 拒绝，防止覆盖无关文档
  const cache = loadGroupCache(target.targetScope, group);
  if (cache?.hot_relations.some((r) => r.text === name)) {
    throw new GovernanceError(
      'SINK_WIKI_EXISTS',
      `目标库「${target.targetScope}」已存在同名文档「${group} / ${name}」，不能作为新沉淀 wiki 覆盖`,
      { group, name },
    );
  }
  const res = await executeSyncRelation({
    scope: target.targetScope,
    group,
    relation: name,
    moduleInfo: content,
    lifecycle: 'wiki',
  });
  if (!res.ok) {
    throw new GovernanceError('SINK_DELETE_FAILED', `写入沉淀 wiki 失败：${res.error ?? '未知错误'}`, { group, name });
  }
  const now = Date.now();
  await withSinkLock(scope, eventId, 'chat-sink-create', async () => {
    const cur = readSinkDoc(scope, eventId);
    if (cur?.wiki) {
      throw new GovernanceError(
        'SINK_WIKI_EXISTS',
        `事件 ${eventId} 已有沉淀 wiki「${cur.wiki.group} / ${cur.wiki.name}」`,
        { existing: cur.wiki },
      );
    }
    const wiki = { group, name, path: '', lifecycle: 'wiki' as const };
    const change = {
      scope: target.targetScope,
      group,
      name,
      action: 'create' as const,
      reason: args.reason?.trim() || '对话中新建沉淀 wiki',
    };
    if (cur) {
      writeSinkDocUnlocked(scope, eventId, {
        ...cur,
        wiki,
        changes: [...(cur.changes ?? []), change],
      });
    } else {
      const fresh: SinkDoc = {
        version: 1,
        eventId,
        scope,
        runId: `chat_${now.toString(36)}_${Math.random().toString(36).slice(2, 8)}`,
        bootId: CURRENT_BOOT_ID,
        mode: 'manual',
        status: 'ready',
        closedAt: event.closedAt ?? null,
        startedAt: now,
        finishedAt: now,
        decision: 'sink',
        confidence: undefined,
        reason: args.reason?.trim() || '对话中新建沉淀 wiki',
        summary: null,
        targetScope: target.targetScope,
        wikiRoot: target.wikiRoot,
        wiki,
        view: null,
        scopeLink: null,
        changes: [change],
        pendingDelete: null,
        actor: 'user',
      };
      writeSinkDocUnlocked(scope, eventId, fresh);
    }
  });
  return {
    ok: true,
    action: 'create',
    targetScope: target.targetScope,
    wiki: { group, name },
    wikiSynced: res.wikiSynced === true,
    hint: `已新建沉淀 wiki「${group} / ${name}」并登记到事件 ${eventId}（目标库 ${target.targetScope}）`,
  };
}

/** 目标文档是否属于该事件的沉淀产物（`wiki` 或 `changes` 中记录过的文档） */
function isEventSinkDoc(doc: SinkDoc | null, targetScope: string, group: string, name: string): boolean {
  if (!doc) return false;
  if (doc.wiki && doc.wiki.group === group && doc.wiki.name === name) return true;
  return (doc.changes ?? []).some(
    (c) => c.group === group && c.name === name && (c.scope === targetScope || c.scope === doc.targetScope || c.scope === doc.scope),
  );
}

/**
 * AI 自主删除沉淀文档（进回收站）。
 *
 * 护栏全部保留：数据源只读 / 被其他事件引用只解绑 / 手写 wiki 拒绝 / 未读正文拒绝 /
 * 理由缺证据拒绝 / >20 篇拒绝 / hash 重校验失败拒绝。
 */
export async function chatDeleteSinkDoc(args: ChatDeleteSinkArgs): Promise<ChatSinkDeleteResult> {
  const { scope, eventId } = args;
  requireEvent(scope, eventId);
  const reason = args.reason.trim();
  if (!reason) {
    throw new GovernanceError('SINK_OUTPUT_INVALID', '删除沉淀文档必须给出理由（reason），不能静默删');
  }
  const doc = readSinkDoc(scope, eventId);
  const target = await resolveChatSinkTarget(scope, eventId);
  const group = (args.group ?? doc?.wiki?.group ?? '').trim();
  const name = (args.name ?? doc?.wiki?.name ?? '').trim();
  if (!group || !name) {
    throw new GovernanceError('DOC_NOT_FOUND', '该事件没有可删除的沉淀文档（无沉淀 wiki 且未指定 group/name）', { eventId });
  }
  if (!isEventSinkDoc(doc, target.targetScope, group, name)) {
    throw new GovernanceError(
      'DOC_NOT_FOUND',
      `「${group} / ${name}」不是事件 ${eventId} 的沉淀文档；只能删除本事件沉淀 wiki 或其 changes 记录的文档`,
      { group, name },
    );
  }
  const planned = planSinkDispositions({
    eventScope: scope,
    eventId,
    candidates: [{ scope: target.targetScope, group, name, reason }],
    // 只关掉「全局确认开关」；其余护栏命中即拒绝（见下方 confirmRequired 分支）
    confirmDelete: false,
    readByRun: args.readByRun,
    // AI 写出的沉淀 wiki 没有 frontmatter（wiki-sync 不生成），会被 detectHandWrittenWiki 误判为手写稿；
    // 此处只对本事件沉淀产物登记的文档豁免，用户手写稿仍被拦（见 sink-disposition.ts 注释）
    exemptHandWrittenFor: [`${target.targetScope}\u0000${group}\u0000${name}`],
  });
  const rejected = planned.rejected[0];
  if (rejected) {
    throw new GovernanceError(rejected.code as never, rejected.message, { group, name });
  }
  // 被其他事件引用：只解绑本事件引用，不删文档本体（D8）
  if (planned.unlinkables.length > 0) {
    const res = await unlinkSinkCandidates({
      eventScope: scope,
      eventId,
      runId: args.runId,
      candidates: planned.unlinkables,
    });
    const failure = res.failed[0];
    if (failure) {
      throw new GovernanceError('SINK_DELETE_FAILED', `解绑失败：${failure.message}`);
    }
    const note = res.skipped.length > 0
      ? '该文档被其他事件引用，但本事件未引用它，无需解绑（文档与其他事件引用均保留）'
      : '该文档被其他事件引用：已移除本事件的引用，文档本体保留';
    return { ok: true, mode: 'unlinked', unlinked: res.unlinked.map((k) => k.split('\u0000')[2] ?? name), hint: note };
  }
  if (!planned.plan) {
    throw new GovernanceError('DOC_NOT_FOUND', `没有可删除的候选：${group} / ${name}`, { group, name });
  }
  if (planned.plan.confirmRequired) {
    // provenance 护栏（未读正文 / 手写 wiki / 理由缺证据 / >20 篇）：聊天自主删除不允许绕过，拒绝并说明
    const reasons: string[] = [];
    if (planned.plan.warnings.length > 0) reasons.push(...planned.plan.warnings);
    for (const item of planned.plan.items) {
      if (!item.readByRun) reasons.push(`「${item.name}」本轮尚未读正文（先 event_doc_read 再删）`);
      if (item.isHandWrittenWiki === true) reasons.push(`「${item.name}」是手写 wiki 原稿，不能自动删除`);
    }
    const unique = [...new Set(reasons)];
    throw new GovernanceError(
      'SINK_DELETE_REQUIRES_EVIDENCE',
      `删除被护栏拦截：${unique.length > 0 ? unique.join('；') : '不满足自动删除条件'}`,
      { group, name, warnings: unique },
    );
  }
  const keys = new Set(planned.plan.items.map((item) => dispositionKeyOf(item)));
  const report = await executeSinkDispositions({
    eventId,
    plan: planned.plan,
    selection: { keys },
  });
  const failure = report.failed[0];
  if (failure) {
    throw new GovernanceError(failure.code as never, `删除失败：${failure.message}`, { group, name });
  }
  // 更新 .sink.json：追加 delete change；删的是沉淀 wiki 本身时置 null
  let warning: string | undefined;
  await patchSinkDoc(scope, eventId, 'chat-sink-delete', (cur) => {
    const isWiki = cur.wiki !== null && cur.wiki.group === group && cur.wiki.name === name;
    return {
      ...cur,
      ...(isWiki ? { wiki: null } : {}),
      changes: [
        ...(cur.changes ?? []),
        { scope: target.targetScope, group, name, action: 'delete' as const, reason },
      ],
    };
  }).catch((err: unknown) => {
    warning = `沉淀记录（.sink.json）回写失败：${err instanceof Error ? err.message : String(err)}`;
  });
  return {
    ok: true,
    mode: 'deleted',
    deleted: report.deleted,
    trash: '回收站（7 天内可恢复）',
    ...(warning ? { warning } : {}),
    hint: `已删除沉淀文档「${group} / ${name}」并移入回收站（7 天内可恢复）${warning ? `；⚠ ${warning}` : ''}`,
  };
}
