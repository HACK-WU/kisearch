/**
 * 事件服务（REQ-20261113-004 · S-02）
 *
 * 三条最容易做错的语义，都在这里兜住：
 *   1. **收口以 `closedAt` 为唯一权威**，不用「是否停在末位」推导 —— 拖动排序会改末位；
 *   2. **已收口事件禁止流转**（400 `EVENT_CLOSED`）：收口时成员文档已按终态动作处理
 *      （可能已进回收站），再流转会让"文档已不在、事件又活过来"；
 *   3. **终态处理的事务边界**：事件文件先落盘，再回写文档；文档失败不回滚事件，
 *      用 `docsPending` 暴露出待补偿条数（反序会出现"文档已改、事件未收口"，无法自愈）。
 *
 * 索引可见性不在本层：B3 只改元数据并把目标档位写进 `.visibility-pending.json`，
 * 由 B4 的 `visibility-queue` 消费（阶段切换要摘/建四类索引，属 S-03）。
 *
 * 读写分离的一个细节：只读聚合用 `readAllGroupCaches`（快，但不含 version/scope），
 * **写回必须用 `loadGroupCache` 拿完整 doc** —— 直接把只读聚合结果写回会丢字段。
 */

import fs from 'fs';
import path from 'path';
import { withScopeWriteLock } from '../scope-write-lock.js';
import { GovernanceError } from '../governance-errors.js';
import { loadGroupCache, listGroupPaths, readAllGroupCaches, writeGroupCache, writeGroupCacheBatch, type GroupCacheDoc } from '../group-cache.js';
import { getKbDir } from '../scope.js';
import { readJson, writeJson } from '../store.js';
import { moveToTrash } from '../trash-service.js';
import {
  readAllEvents, isEventClosed, isEventTerminated, isEventPinned, isEventMarked, isEventArchived, writeEvent, removeEventFile, mustFindEvent,
  allocateShortId, newEventId,
} from './store.js';
import { appendStageLog, removeStageLog } from './stage-log.js';
import { recordEventChange, removeChangesFile, diffEntry, type EventChangeEntry } from './change-store.js';
import { addRefDocs, readRefs, removeRefsFile } from './refs-store.js';
import { REF_LIMIT } from './refs-service.js';
import { bindMembersLocked, collectMembers, MEMBER_LIMIT, type BindMembersOutcome, type MemberDoc } from './members.js';
import { removeAnalysisFile } from './analysis-store.js';
import { removeCommitsFile } from './commits-store.js';
import { removeIssuesFile } from './issues-store.js';
import { removePlanFile } from './plan-store.js';
import { removeEventWorkspace } from './workspace-service.js';
import { removeFindFile } from './find-store.js';
import { removeAskFile } from './analysis-ask-store.js';
import { getType, listTypes, resolveStageVisibility } from './type-service.js';
import { applyVisibility, applyVisibilityBatch, buildLookups, resolveVisibility, resolveVisibilityOfRelation, type IndexKind } from '../visibility-index.js';
import { planEventDeletion, computeDeletionPlanHash, buildCrossEventWarnings, type DeletionAction, type DeletionPlan, type DeletionPlanItem } from './deletion-plan.js';
import {
  EVENT_DESCRIPTION_MAX_CHARS,
  EVENT_EXPECTED_EFFECT_MAX_CHARS,
  type EventRecord,
  type EventTypeRecord,
  type Visibility,
} from './types.js';
import type { Relation } from '../scoring.js';


// ─────────────────────────────────────────────────────────────
// 成员聚合（Relation.eventId 反向索引）
// ─────────────────────────────────────────────────────────────

/**
 * 成员聚合搬到 `events/members.ts`（与绑定/解绑同文件，避免职责分散）。
 * 这里保留 re-export：`governance-http`、`analysis-runner` 与既有测试都从这里取。
 */
export { collectMembers } from './members.js';
export type { MemberDoc } from './members.js';

/** 写回用：按组拿完整 doc（readAllGroupCaches 不含 version/scope，不能直接写回） */
function loadFullDocs(scope: string, groups: Iterable<string>): Map<string, GroupCacheDoc> {
  const docs = new Map<string, GroupCacheDoc>();
  for (const group of groups) {
    const doc = loadGroupCache(scope, group);
    if (doc) docs.set(group, doc);
  }
  return docs;
}

// ─────────────────────────────────────────────────────────────
// 列表
// ─────────────────────────────────────────────────────────────

export type EventStatusFilter = 'open' | 'closed' | 'all' | 'marked' | 'archived';

/** 事件列表状态筛选的合法值（单一事实源）：HTTP / OpenAPI / MCP 复用，防多处手写漂移 */
export const EVENT_STATUSES = ['open', 'closed', 'all', 'marked', 'archived'] as const;

export interface ListEventsOptions {
  /**
   * 状态筛选：`open` / `closed` / `all` / `marked` 默认排除已归档事件；
   * `archived` 只返回已归档事件。已归档与关闭正交，归档不改 `closedAt`。
   */
  status?: EventStatusFilter;
  typeId?: string;
  q?: string;
  limit?: number;
  offset?: number;
  /** 每个事件附带的文档名条数（默认 3 / 上限 10，R42 防无界返回） */
  docsPreviewLimit?: number;
  /**
   * 返回置顶事件时**是否越过状态 / 类型筛选**（2026-11-19，默认 false）。
   *
   * 为什么要显式开关而不是默认免疫：本函数被 MCP `ki_event_list` 复用，
   * AI 要的是「按条件筛出来的精确集合」，混进不在条件内的事件会污染推理。
   * 所以"免疫"是 UI 的展示诉求，只能由 Web 端显式开启。
   *
   * **关键词 `q` 任何情况下都不免疫** —— 搜索是主动找特定事件，
   * 硬塞一条不匹配的置顶项等于骗人。
   */
  includePinned?: boolean;
}

export interface EventListItemView {
  event: EventRecord;
  type: EventTypeRecord | null;
  stage: { key: string; name: string; index: number; visibility: Visibility };
  members: MemberDoc[];
  memberTotal: number;
  visibilitySummary: { full: number; ftsOnly: number; hidden: number; overridden: number };
}

export function listEvents(scope: string, opts: ListEventsOptions = {}): {
  items: EventListItemView[];
  total: number;
  hasMore: boolean;
} {
  const status = opts.status ?? 'open';
  const limit = Math.min(Math.max(opts.limit ?? 20, 1), 100);
  const offset = Math.max(opts.offset ?? 0, 0);
  const previewLimit = Math.min(Math.max(opts.docsPreviewLimit ?? 3, 1), 10);
  const q = (opts.q ?? '').trim().toLowerCase();

  // 成员只扫一次，全量事件共用
  const membersByEvent = new Map<string, MemberDoc[]>();
  for (const [group, doc] of readAllGroupCaches(scope)) {
    for (const rel of doc.hot_relations) {
      if (!rel.eventId) continue;
      const list = membersByEvent.get(rel.eventId) ?? [];
      list.push({ group, name: rel.text, relation: rel });
      membersByEvent.set(rel.eventId, list);
    }
  }

  /*
   * 可见性汇总必须逐篇算（REQ-20261207-001）：成员可带 override，不再共享阶段档位。
   * 一次读事件/类型供全部成员复用，避免逐篇 buildLookups 造成 N 次读盘。
   */
  const visibilityLookups = buildLookups(scope);

  const types = new Map<string, EventTypeRecord | null>();
  const all = readAllEvents(scope)
    .filter((e) => {
      /*
       * 置顶免疫（2026-11-19）：`includePinned` 由 Web 端显式开启 —— 用户要的是
       * 「无论切到哪个筛选，置顶那条都在」。**只豁免状态与类型**：
       * 关键词搜索照旧严格匹配，否则搜 A 却冒出无关的 B 会让人以为搜索坏了。
       */
      const archived = isEventArchived(e);
      /*
       * 归档筛选**不受置顶免疫**：置顶事件免疫的是「状态 / 类型」筛选，
       * 但归档是用户主动「收起」的意图 —— 收起了就不该再被置顶塞回默认列表。
       */
      if (status === 'archived' ? !archived : archived) return false;
      if (status === 'marked') {
        if (!isEventMarked(e)) return false;
        if (opts.typeId && e.typeId !== opts.typeId) return false;
        if (q && !`${e.title} #${e.shortId}`.toLowerCase().includes(q)) return false;
        return true;
      }
      /*
       * 标记筛选（2026-12-28）：`status=marked` 严格按 `markedAt` 过滤，**不受置顶免疫影响**
       * —— 否则「只看已标记」会冒出未标记的置顶项；收口状态不参与，未收口 / 已收口都在。
       */

      const pinnedBypass = opts.includePinned === true && isEventPinned(e);
      if (!pinnedBypass) {
        if (status === 'open' && isEventClosed(e)) return false;
        if (status === 'closed' && !isEventClosed(e)) return false;
        if (opts.typeId && e.typeId !== opts.typeId) return false;
      }
      if (q && !`${e.title} #${e.shortId}`.toLowerCase().includes(q)) return false;
      return true;
    })
    /*
     * 置顶区恒在普通区之上（区内按「最近置顶在上」），普通区沿用 `updatedAt` 降序。
     * 分页截断发生在这之后，所以置顶项不会被 `offset` 挤掉。
     */
    .sort((a, b) => {
      const aPinned = isEventPinned(a);
      const bPinned = isEventPinned(b);
      if (aPinned !== bPinned) return aPinned ? -1 : 1;
      if (aPinned && bPinned) {
        const diff = (b.pinnedAt ?? 0) - (a.pinnedAt ?? 0);
        if (diff !== 0) return diff;
      }
      return b.updatedAt - a.updatedAt;
    });

  const page = all.slice(offset, offset + limit).map((event) => {
    if (!types.has(event.typeId)) types.set(event.typeId, getType(scope, event.typeId));
    const type = types.get(event.typeId) ?? null;
    const { visibility } = resolveStageVisibility(type, event.stageKey);
    const members = membersByEvent.get(event.id) ?? [];
    const stageIdx = type?.stages.findIndex((s) => s.key === event.stageKey) ?? -1;
    return {
      event,
      type,
      stage: {
        key: event.stageKey,
        name: type?.stages[stageIdx]?.name ?? '(未知阶段)',
        index: stageIdx,
        visibility,
      },
      members: members.slice(0, previewLimit),
      memberTotal: members.length,
      visibilitySummary: summarizeVisibility(members, visibilityLookups),
    };
  });

  /*
   * `total` / `hasMore` 按**合并后**的集合算：`includePinned=true` 时它们包含
   * 被筛选豁免的置顶项（页面只取 limit=100 的当前页，不受影响；
   * 若将来有消费方拿 total 当"符合筛选的条数"，需另给一个 `matchedTotal`）。
   */
  return { items: page, total: all.length, hasMore: offset + page.length < all.length };
}

/**
 * 逐篇按有效档位汇总（REQ-20261207-001 · #136）。
 *
 * 旧实现假设「同一事件所有成员共享阶段档位」，override 引入后该假设不成立：
 * 一个事件里可能同时有 hidden 指定与跟随阶段的成员。这里复用唯一判据
 * `resolveVisibility`，lookups 由调用方一次性建好，避免 N 次读盘。
 */
function summarizeVisibility(
  members: readonly MemberDoc[],
  lookups: ReturnType<typeof buildLookups>,
): { full: number; ftsOnly: number; hidden: number; overridden: number } {
  let full = 0;
  let ftsOnly = 0;
  let hidden = 0;
  let overridden = 0;
  for (const member of members) {
    const resolved = resolveVisibility({
      relation: member.relation,
      lookupEvent: (id) => lookups.events.get(id) ?? null,
      lookupType: (id) => lookups.types.get(id) ?? null,
    });
    if (resolved.source === 'override') overridden += 1;
    if (resolved.mode === 'full') full += 1;
    else if (resolved.mode === 'fts-only') ftsOnly += 1;
    else hidden += 1;
  }
  return { full, ftsOnly, hidden, overridden };
}

// ─────────────────────────────────────────────────────────────
// 创建 / 改名
// ─────────────────────────────────────────────────────────────

export interface CreateEventInput {
  title: string;
  /** 可选事件描述（REQ-20261113-003 · S-03） */
  description?: string;
  /** 可选预期效果（2026-11-24）：修好之后应当看到什么 */
  expectedEffect?: string;
  typeId: string;
  /**
   * 起始阶段 key（可选，缺省 = 首阶段）。
   * 必须是该类型已定义且**未停用**的阶段——前端弹窗有「起始阶段」选择，
   * 若这里不认这个参数，UI 的选择会被静默丢弃（事件落在首阶段，可能是 hidden）。
   */
  stageKey?: string;
  /** 初始成员（可选）；每项可带 `visibility` 指定该篇的可检索性（REQ-20261207-001） */
  docs?: Array<{ group: string; name: string; visibility?: 'stage' | 'searchable' | 'hidden' }>;
  /** 初始参考文档（可选）：只建立引用，不改被引文档的分类与可见性 */
  refs?: Array<{ group: string; name: string; visibility?: 'stage' | 'searchable' | 'hidden' }>;
  by?: 'user' | 'ai';
  /**
   * 创建者授权范围（2026-12-10）：仅供创建后的自动查找使用。
   * `null` = 本机不限权；不传 = 未知（自动查找只查事件所在库，不放开跨库）。
   * 不写入事件记录，也不参与绑定校验。
   */
  authScopes?: string[] | null;
}

/** 创建事件的完整结果（HTTP / MCP 需要一次性拿到绑定报告） */
export interface CreateEventOutcome {
  event: EventRecord;
  binding: {
    docs: {
      bound: BindMembersOutcome['bound'];
      skipped: BindMembersOutcome['skipped'];
      failed: BindMembersOutcome['failed'];
      visibilityFailed: BindMembersOutcome['visibilityFailed'];
    };
    refs: {
      added: number;
      addedList: Array<{ group: string; name: string }>;
      skipped: Array<{ group: string; name: string; reason: 'duplicate' | 'already-associated' }>;
      failed: Array<{ group: string; name: string; code: string; error: string }>;
    };
  };
  visibility: { mode: Visibility; dense: boolean; fts: boolean };
  pending: BindMembersOutcome['pending'];
  /**
   * 创建后自动查找的触发结果（REQ-20261222-003 · S-02）。
   *
   * 仅内存字段、不进事件记录；钩子未安装时为 `undefined`（MCP 工具据此给出
   * `skipped / not-installed`）。HTTP 创建响应逐字段挑选，不透出该字段。
   */
  autoFind?: EventAutoFindTrigger;
}

/** 创建后自动查找的触发结果（REQ-20261222-003 · S-02） */
export type EventAutoFindTrigger =
  | { status: 'started'; runId?: string; reused: boolean }
  | { status: 'skipped'; reason: 'disabled' | 'not-installed' | 'llm-not-ready' }
  | { status: 'failed'; code: string; message: string };

function normalizeEventDescription(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (trimmed.length > EVENT_DESCRIPTION_MAX_CHARS) {
    throw new GovernanceError(
      'EVENT_DESCRIPTION_TOO_LONG',
      `事件描述不得超过 ${EVENT_DESCRIPTION_MAX_CHARS} 字，实际 ${trimmed.length} 字`,
    );
  }
  return trimmed || undefined;
}

/**
 * 「预期效果」归一（2026-11-24）：与描述完全同构 —— `undefined` 保持「不改」，
 * 超长抛自己的错误码（复用描述的错误码会让提示说「事件描述不得超过」，对象说错），
 * `trim` 后为空串返回 `undefined`（= 清除）。
 *
 * 刻意不抽公共函数：两处只差常量与错误码，抽出去要传三个参数、还要把
 * `GovernanceError` 的 code 放宽成 string，得不偿失。三处以上再抽。
 */
function normalizeExpectedEffect(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (trimmed.length > EVENT_EXPECTED_EFFECT_MAX_CHARS) {
    throw new GovernanceError(
      'EVENT_EXPECTED_EFFECT_TOO_LONG',
      `预期效果不得超过 ${EVENT_EXPECTED_EFFECT_MAX_CHARS} 字，实际 ${trimmed.length} 字`,
    );
  }
  return trimmed || undefined;
}

/** 兼容入口：只要事件记录（既有测试与内部调用大量依赖这个形状） */
export async function createEvent(scope: string, input: CreateEventInput): Promise<EventRecord> {
  return (await createEventWithBinding(scope, input)).event;
}

/**
 * 创建事件并一次性完成文档绑定（HTTP / MCP 用）。
 *
 * 事务顺序固定为「事件落盘 → 绑关联文档（同一把锁，调用 locked 版）→ 参考文档」：
 * 文档侧失败不回滚事件，用 `binding.*.failed` 暴露待补偿项 —— 与 `transitionEvent` /
 * `deleteEvent` 的事务边界保持一致（反序会出现"文档已改、事件没建"的死局）。
 */
export async function createEventWithBinding(
  scope: string,
  input: CreateEventInput,
): Promise<CreateEventOutcome> {
  const outcome: CreateEventOutcome = await withScopeWriteLock(scope, 'event-create', async (): Promise<CreateEventOutcome> => {
    const title = input.title?.trim();
    if (!title) throw new GovernanceError('EVENT_NOT_FOUND', '事件标题不能为空');
    const description = normalizeEventDescription(input.description);
    const expectedEffect = normalizeExpectedEffect(input.expectedEffect);
    const type = getType(scope, input.typeId);
    if (!type) {
      throw new GovernanceError('TYPE_NOT_FOUND', `事件类型「${input.typeId}」不存在`, {
        available: listTypes(scope).map((t) => ({ id: t.id, name: t.name })),
      });
    }

    /**
     * 起始阶段：缺省首阶段；指定时必须存在且未停用。
     * `stage` 既接受 key（st_3）也接受阶段名（已定位）—— MCP 工具让 AI 直接传名称，
     * 少一次 `ki_event_type_list` 往返，也避免它抄错 key。
     */
    const stageRef = input.stageKey?.trim();
    const startIndex = stageRef
      ? type.stages.findIndex((s) => s.key === stageRef || s.name === stageRef)
      : 0;
    if (startIndex < 0) {
      throw new GovernanceError('STAGE_NOT_FOUND', `阶段「${input.stageKey}」不在类型「${type.name}」中`, {
        available: type.stages.map((s) => ({ key: s.key, name: s.name, disabled: s.disabled === true })),
      });
    }
    const startStage = type.stages[startIndex];
    if (startStage.disabled) {
      throw new GovernanceError('STAGE_DISABLED', `阶段「${startStage.name}」已停用，不能作为新事件的起始阶段`, {
        available: type.stages.filter((s) => !s.disabled).map((s) => ({ key: s.key, name: s.name })),
      });
    }

    const refs = input.refs ?? [];
    const docsInput = input.docs ?? [];
    // 两类上限都在事件落盘前判：否则会留下"事件建成、文档全没加"的半成品
    // （bindMembersLocked 的超限是整批抛错，落盘后抛等于事件已建但接口报错）
    if (docsInput.length > MEMBER_LIMIT) {
      throw new GovernanceError(
        'EVENT_MEMBER_LIMIT_EXCEEDED',
        `单个事件最多 ${MEMBER_LIMIT} 篇关联文档（本次 ${docsInput.length} 篇），事件未创建`,
        { limit: MEMBER_LIMIT, requested: docsInput.length },
      );
    }
    if (refs.length > REF_LIMIT) {
      throw new GovernanceError(
        'REF_LIMIT_EXCEEDED',
        `单个事件最多 ${REF_LIMIT} 条参考文档（本次 ${refs.length} 条），事件未创建`,
        { limit: REF_LIMIT, requested: refs.length },
      );
    }

    const now = Date.now();
    const event: EventRecord = {
      id: newEventId(now),
      shortId: allocateShortId(scope),
      scope,
      title,
      ...(description !== undefined ? { description } : {}),
      ...(expectedEffect !== undefined ? { expectedEffect } : {}),
      typeId: type.id,
      stageKey: startStage.key,
      stageIndex: startIndex,
      closedAt: null,
      revision: 1,
      createdAt: now,
      updatedAt: now,
    };

    writeEvent(scope, event);
    appendStageLog(scope, { eventId: event.id, fromKey: null, toKey: event.stageKey, at: now, by: input.by ?? 'user' });

    // 关联文档：同一把锁内调 locked 版（抢锁版会重入）
    const docsResult = await bindMembersLocked(scope, event, { docs: input.docs ?? [], by: input.by });

    // 参考文档：交集记为 skipped（不改 addRefs 的抛错语义）
    const memberKeys = new Set(collectMembers(scope, event.id).map((m) => `${m.group}\u0000${m.name}`));
    const refSkip: Array<{ group: string; name: string; reason: 'duplicate' | 'already-associated' }> = [];
    const refFailed: Array<{ group: string; name: string; code: string; error: string }> = [];
    const refWanted: Array<{ group: string; name: string }> = [];
    const refSeen = new Set<string>();
    for (const ref of refs) {
      /*
       * 引用不改变被引文档的可见性（A13 红线，Q3）：传非 stage 值必须**拒绝**而不是忽略
       * —— 静默忽略会让调用方以为设置生效了，实际文档档位没变。
       */
      if (ref.visibility !== undefined && ref.visibility !== 'stage') {
        throw new GovernanceError(
          'REF_VISIBILITY_NOT_ALLOWED',
          `「${ref.name}」作为参考文档时不能指定可见性（引用不改变被引文档）；`
            + '如需指定请把它挂成关联文档（docs）',
          { group: ref.group, name: ref.name, visibility: ref.visibility },
        );
      }
      const key = `${ref.group}\u0000${ref.name}`;
      if (memberKeys.has(key)) {
        refSkip.push({ ...ref, reason: 'already-associated' });
        continue;
      }
      if (refSeen.has(key)) {
        refSkip.push({ ...ref, reason: 'duplicate' });
        continue;
      }
      refSeen.add(key);
      refWanted.push(ref);
    }

    let refsAdded = 0;
    const refsAddedList: Array<{ group: string; name: string }> = [];
    if (refWanted.length > 0) {
      const existing = readRefs(scope, event.id).length;
      if (existing + refWanted.length > REF_LIMIT) {
        for (const ref of refWanted) {
          refFailed.push({
            ...ref,
            code: 'REF_LIMIT_EXCEEDED',
            error: `单个事件最多 ${REF_LIMIT} 条参考文档（已有 ${existing} 条）`,
          });
        }
      } else {
        const written = addRefDocs(
          scope,
          event.id,
          refWanted.map((ref) => ({
            scope,
            group: ref.group,
            name: ref.name,
            addedBy: input.by === 'ai' ? ('ai' as const) : ('manual' as const),
            addedAt: now,
          })),
          now,
        );
        refsAdded = written.added.length;
        for (const doc of written.added) refsAddedList.push({ group: doc.group, name: doc.name });
        for (const dup of written.skipped) {
          refSkip.push({ group: dup.group, name: dup.name, reason: 'duplicate' });
        }
      }
    }

    return {
      event: docsResult.event.updatedAt === now ? docsResult.event : { ...event, updatedAt: now },
      binding: {
        docs: {
          bound: docsResult.bound,
          skipped: docsResult.skipped,
          failed: docsResult.failed,
          visibilityFailed: docsResult.visibilityFailed,
        },
        refs: { added: refsAdded, addedList: refsAddedList, skipped: refSkip, failed: refFailed },
      },
      visibility: docsResult.visibility,
      pending: docsResult.pending,
    };
  });
  /*
   * 创建后钩子（2026-12-10）：只在事件已落盘、文档绑定完成、scope 写锁释放后触发。
   *
   * 与其他三个钩子不同，这里**await** —— 自动查找的启动需要先把 running 写进
   * `.find.json`，否则事件页进页面时 `meta=1` 可能先探测为空，看不到「查找中」。
   * 钩子内部只做启动（不跑模型）；模型循环仍是 fire-and-forget，不会拖住创建响应。
   */
  const autoFind = await notifyEventCreated(scope, outcome, input.authScopes);
  if (autoFind) outcome.autoFind = autoFind;
  return outcome;
}

export async function updateEvent(
  scope: string,
  eventRef: string,
  patch: { title?: string; description?: string; expectedEffect?: string; revision: number },
): Promise<EventRecord> {
  return withScopeWriteLock(scope, 'event-update', async () => {
    const event = mustFindEvent(scope, eventRef);
    if (event.revision !== patch.revision) {
      throw new GovernanceError('REVISION_CONFLICT', `事件已被他人修改（当前版本 ${event.revision}）`, { currentRevision: event.revision });
    }
    const nextTitle = patch.title !== undefined ? (patch.title.trim() || event.title) : event.title;
    const nextDesc = patch.description !== undefined
      ? normalizeEventDescription(patch.description)
      : event.description;
    /*
     * 三态与描述**必须逐字一致**（2026-11-24）：`undefined` = 不改 / 空串 = 清除 / 有值 = 写入。
     * 不要照抄上面 title 的 `trim() || event.title`（那是「空串保原值」语义）—— 抄过来
     * 用户就会清不掉预期效果：删空保存后刷新又回来了。
     */
    const nextExpected = patch.expectedEffect !== undefined
      ? normalizeExpectedEffect(patch.expectedEffect)
      : event.expectedEffect;
    const next: EventRecord = {
      ...event,
      title: nextTitle,
      revision: event.revision + 1,
      updatedAt: Date.now(),
    };
    if (nextDesc !== undefined) next.description = nextDesc;
    else delete next.description;
    if (nextExpected !== undefined) next.expectedEffect = nextExpected;
    else delete next.expectedEffect;
    writeEvent(scope, next);
    /* REQ-20261230-004：描述 / 预期效果 / 标题的变更差异（正文级 diff，不存旧正文） */
    const entries: EventChangeEntry[] = [];
    if (nextTitle !== event.title) {
      entries.push({ path: 'title', action: 'update', detail: `${event.title} → ${nextTitle}` });
    }
    const descEntry = diffEntry('description', event.description ?? '', nextDesc ?? '');
    if (descEntry) entries.push(descEntry);
    const expectedEntry = diffEntry('expectedEffect', event.expectedEffect ?? '', nextExpected ?? '');
    if (expectedEntry) entries.push(expectedEntry);
    if (entries.length > 0) recordEventChange(scope, event.id, { kind: 'description', entries });
    return next;
  });
}

export async function updateEventTitle(scope: string, eventRef: string, title: string, revision: number): Promise<EventRecord> {
  return updateEvent(scope, eventRef, { title, revision });
}

/**
 * 置顶 / 取消置顶（2026-11-19）。
 *
 * 三条刻意的取舍：
 *   1. **幂等**：已在目标态直接返回，不报错 —— 按钮连点两次不该出红条；
 *   2. **不动 `revision` / `updatedAt`**：置顶是列表偏好，不是内容变更。
 *      碰 `revision` 会让正在编辑描述的人莫名 409；碰 `updatedAt` 会改
 *      「最近更新」排序，让人以为事件被人动过；
 *   3. 取消置顶是**删字段**（不是写 0）：`pinnedAt === undefined` 才是唯一权威的"未置顶"。
 *
 * 与 `updateEvent` 分开而不是加进它的 patch：那条路径的错误码/乐观锁语义
 * （`REVISION_CONFLICT`）已被前端与 MCP 依赖，塞进一个不需要 revision 的开关会把它搅浑。
 */
export async function setEventPinned(scope: string, eventRef: string, pinned: boolean): Promise<EventRecord> {
  return withScopeWriteLock(scope, 'event-pin', async () => {
    const event = mustFindEvent(scope, eventRef);
    if (isEventPinned(event) === pinned) return event;
    const next: EventRecord = { ...event };
    if (pinned) next.pinnedAt = Date.now();
    else delete next.pinnedAt;
    writeEvent(scope, next);
    return next;
  });
}

/**
 * 标记 / 取消标记（2026-12-28）。
 *
 * 与 `setEventPinned` 同一套取舍（幂等 / 不动 `revision` 与 `updatedAt` / 取消是删字段），
 * 但**语义不同**：标记只是列表里的视觉标识，**不参与排序、不免疫筛选** ——
 * 置顶已经承担「排最前、不受筛选影响」，把标记也做成免疫会让两套偏好互相打架。
 */
export async function setEventMarked(scope: string, eventRef: string, marked: boolean): Promise<EventRecord> {
  return withScopeWriteLock(scope, 'event-mark', async () => {
    const event = mustFindEvent(scope, eventRef);
    if (isEventMarked(event) === marked) return event;
    const next: EventRecord = { ...event };
    if (marked) next.markedAt = Date.now();
    else delete next.markedAt;
    writeEvent(scope, next);
    return next;
  });
}

// ─────────────────────────────────────────────────────────────
// 归档（与关闭正交的列表收纳状态，REQ-20261228-002）
// ─────────────────────────────────────────────────────────────

/**
 * 归档 / 取消归档（单条）。
 *
 * 约束（与 `setEventPinned` 同构，改前先看）：
 *   · 仅已关闭（含已终止）事件可归档：未收口时关闭状态尚未确定，`EVENT_NOT_CLOSED`；
 *   · 只写 / 删 `archivedAt`，**不碰** `closedAt` / 阶段 / 文档可见性 / `updatedAt` /
 *     `revision` —— 归档不是内容变更，混进 `updatedAt` 会让「最近更新」排序与未读红点
 *     莫名变化；
 *   · 幂等：已在目标态直接返回；
 *   · 取消归档是删字段（不是写 null）：`archivedAt !== undefined` 且非 null 才算已归档。
 */
export async function setEventArchived(scope: string, eventRef: string, archived: boolean): Promise<EventRecord> {
  return withScopeWriteLock(scope, 'event-archive', async () => {
    const event = mustFindEvent(scope, eventRef);
    if (archived && !isEventClosed(event)) {
      throw new GovernanceError(
        'EVENT_NOT_CLOSED',
        `事件「#${event.shortId} ${event.title}」尚未收口，不能归档；请先关闭或终止事件`,
        { stageKey: event.stageKey, title: event.title, shortId: `#${event.shortId}` },
      );
    }
    if (isEventArchived(event) === archived) return event;
    const next = archived ? markArchived(event, Date.now()) : unmarkArchived(event);
    writeEvent(scope, next);
    return next;
  });
}

/**
 * 归档写入的单一变换（`setEventArchived` 与 `event-archive-scheduler` 共用，防两条路径漂移）：
 * 只改 `archivedAt`，不碰 `closedAt` / 阶段 / 文档 / `updatedAt` / `revision`。
 */
export function markArchived(event: EventRecord, at: number): EventRecord {
  return { ...event, archivedAt: at };
}

/** 取消归档的单一变换：删字段（不是写 null），`archivedAt === undefined` 才是未归档权威 */
export function unmarkArchived(event: EventRecord): EventRecord {
  const next: EventRecord = { ...event };
  delete next.archivedAt;
  return next;
}

// ─────────────────────────────────────────────────────────────
// 流转（唯一状态写入口）
// ─────────────────────────────────────────────────────────────

export interface TransitionInput {
  event: string;
  /** 目标阶段：key（st_3）或阶段名（已定位），二者都收 */
  stage: string;
  note?: string;
  by?: 'user' | 'ai';
  /**
   * 批量关闭上下文标记（REQ-20261228-002）：透传到 `EventClosedPayload.batchClose`，
   * 供自动沉淀钩子把任务投入串行队列（避免一次批量关闭并发启动 N 个 LLM 任务）。
   * 不改流转语义、不落盘。
   */
  batchClose?: boolean;
}

export interface TransitionOutcome {
  event: EventRecord;
  from: { key: string; name: string; index: number };
  to: { key: string; name: string; index: number };
  closed: boolean;
  affected: { docs: number; failed: number };
  visibility: { mode: Visibility; dense: boolean; fts: boolean };
  pending: string[];
  /**
   * 因带可见性指定而未随本次流转调整档位的成员数（REQ-20261207-001）。
   * 不透出的话，用户看到「流转成功但某篇档位没变」会以为是故障。
   */
  skippedOverridden?: number;
  /** 索引档位切换失败（文档仍可能被检索到）—— 必须透出，不得静默 */
  visibilityFailed?: Array<{ group: string; name: string; kind: string; error: string }>;
  logWarning: string | null;
  /** 变更记录写入失败时的提示（主状态已生效）；成功/无变更时为 null */
  changeWarning?: string | null;
  terminalAction?: 'keep' | 'trash';
}

/**
 * 事件「刚收口」的提交后钩子 —— AI 沉淀自动触发的**唯一挂点**（REQ-20261208-001 · S-04）。
 *
 * 为什么用注册式钩子而不是直接 `import` 沉淀服务：`sink-service` 依赖事件存储与事件服务，
 * 反向 import 会形成环；而且沉淀是**可选能力**（未接入 / 关闭开关时不应有任何副作用）。
 *
 * 语义边界（三条，改动前先看）：
 *   1. **提交后**才触发：此时事件已落盘、索引已切换，钩子失败不回滚流转；
 *   2. **不阻塞**：钩子以 fire-and-forget 方式跑，`transitionEvent` 的返回不等它；
 *   3. **只在真正收口时触发**：`outcome.closed` 为 true；普通阶段流转不触发。
 */
export interface EventClosedPayload {
  scope: string;
  event: EventRecord;
  /** 类型级终态动作（仅展示/审计用；收口已不再按它搬文档） */
  terminalAction?: 'keep' | 'trash';
  /** 收口时间（= `event.closedAt`，重开后重新计周期） */
  at: number;
  /** 批量关闭触发的收口（REQ-20261228-002）：钩子据此走串行队列 */
  batchClose?: true;
}

export type EventClosedHook = (payload: EventClosedPayload) => void | Promise<void>;

/** 重开：取消进行中的沉淀、把产物 `closedAt` 清空（旧产物保留） */
export type EventReopenedHook = (payload: { scope: string; eventId: string; at: number }) => void | Promise<void>;
/** 删除：取消运行并清理 `.sink.json`（sink wiki 永久保留，D15） */
export type EventDeletedHook = (payload: { scope: string; eventId: string; at: number }) => void | Promise<void>;

/**
 * 事件「刚创建」的提交后钩子（2026-12-10）—— 新建事件自动查找的唯一挂点。
 *
 * 语义与其它钩子不同：调用方 **await 它到「启动完成」**（写 running / 写失败汇总），
 * 但不等模型跑完；这是为了避免事件页的 `meta=1` 探测先于 `.find.json` 落盘。
 */
export interface EventCreatedPayload {
  scope: string;
  event: EventRecord;
  /** 创建者授权范围（null = 本机不限权；undefined = 未知，只查事件库） */
  authScopes?: string[] | null;
  at: number;
}

export interface EventCreatedHookResult {
  autoFind?: EventAutoFindTrigger;
}
export type EventCreatedHook = (
  payload: EventCreatedPayload,
) => EventCreatedHookResult | void | Promise<EventCreatedHookResult | void>;

let eventClosedHook: EventClosedHook | null = null;
let eventReopenedHook: EventReopenedHook | null = null;
let eventDeletedHook: EventDeletedHook | null = null;
let eventCreatedHook: EventCreatedHook | null = null;

/** 注册/注销钩子（传 `null` 注销）。单进程只允许一个消费者，重复注册以后者为准。 */
export function setEventClosedHook(hook: EventClosedHook | null): void {
  eventClosedHook = hook;
}

export function setEventReopenedHook(hook: EventReopenedHook | null): void {
  eventReopenedHook = hook;
}

export function setEventDeletedHook(hook: EventDeletedHook | null): void {
  eventDeletedHook = hook;
}

export function setEventCreatedHook(hook: EventCreatedHook | null): void {
  eventCreatedHook = hook;
}

function notifyHook(
  hook: ((payload: never) => void | Promise<void>) | null,
  payload: unknown,
  label: string,
): void {
  if (hook === null) return;
  void Promise.resolve()
    .then(() => (hook as (p: unknown) => void | Promise<void>)(payload))
    .catch((err: unknown) => {
      console.warn(`[events] ${label} 钩子失败：`, (err as Error)?.message ?? err);
    });
}

/** 收窄钩子返回的自动查找触发结果（形状非法 / 未知 status 一律拒绝）。 */
function isValidAutoFindTrigger(v: unknown): v is EventAutoFindTrigger {
  if (!v || typeof v !== 'object') return false;
  const o = v as Record<string, unknown>;
  if (o.status === 'started') {
    return (o.runId === undefined || typeof o.runId === 'string') && typeof o.reused === 'boolean';
  }
  if (o.status === 'skipped') return o.reason === 'disabled' || o.reason === 'not-installed' || o.reason === 'llm-not-ready';
  if (o.status === 'failed') return typeof o.code === 'string' && typeof o.message === 'string';
  return false;
}

/**
 * 通知「创建后」钩子：异常只告警，绝不冒泡到创建链路。
 *
 * 与其它钩子不同，这里 await 钩子的**启动阶段**（见 EventCreatedPayload 注释），
 * 因此钩子实现必须快速返回、不得在此等待模型执行。
 * 返回钩子给出的自动查找触发结果（无钩子 / 未返回为 undefined）。
 */
async function notifyEventCreated(
  scope: string,
  outcome: CreateEventOutcome,
  authScopes: string[] | null | undefined,
): Promise<EventAutoFindTrigger | undefined> {
  if (eventCreatedHook === null) return undefined;
  const payload: EventCreatedPayload = {
    scope,
    event: outcome.event,
    ...(authScopes !== undefined ? { authScopes } : {}),
    at: Date.now(),
  };
  try {
    const res = await eventCreatedHook(payload);
    if (res && typeof res === 'object' && 'autoFind' in res && res.autoFind !== undefined) {
      if (isValidAutoFindTrigger(res.autoFind)) return res.autoFind;
      console.warn(`[events] 创建后钩子返回的 autoFind 形状非法 (${scope}/${outcome.event.id})`);
      return { status: 'failed', code: 'FIND_AUTO_FAILED', message: '自动查找钩子返回非法触发结果' };
    }
    return undefined;
  } catch (err) {
    const message = (err as Error)?.message ?? String(err);
    console.warn(`[events] 事件创建钩子失败 (${scope}/${outcome.event.id}):`, message);
    return { status: 'failed', code: 'FIND_AUTO_FAILED', message };
  }
}

/** 通知钩子；任何异常只告警，绝不冒泡到流转链路 */
function notifyEventClosed(scope: string, outcome: TransitionOutcome, batchClose?: boolean): void {
  if (!outcome.closed || eventClosedHook === null) return;
  const payload: EventClosedPayload = {
    scope,
    event: outcome.event,
    ...(outcome.terminalAction ? { terminalAction: outcome.terminalAction } : {}),
    at: outcome.event.closedAt ?? Date.now(),
    ...(batchClose ? { batchClose: true as const } : {}),
  };
  void Promise.resolve()
    .then(() => eventClosedHook?.(payload))
    .catch((err: unknown) => {
      console.warn(`[sink] 事件关闭钩子失败 (${scope}/${outcome.event.id}):`, (err as Error)?.message ?? err);
    });
}

/** 事件关闭 / 终止后归档其下会话记忆；失败不阻断主流程，但返回告警文本供响应透出 */
async function archiveEventMemoriesQuiet(scope: string, eventId: string, now: number): Promise<string | null> {
  try {
    const { archiveEventMemories } = await import('../memory/anchors.js');
    await archiveEventMemories(scope, eventId, now);
    return null;
  } catch (err) {
    const msg = (err as Error)?.message ?? String(err);
    console.warn(`[events] 归档会话记忆失败 (${scope}/${eventId})：${msg}`);
    return `会话记忆归档失败：${msg}`;
  }
}

export async function transitionEvent(scope: string, input: TransitionInput): Promise<TransitionOutcome> {
  const outcome = await withScopeWriteLock(scope, 'event-transition', async () => {
    const event = mustFindEvent(scope, input.event);
    if (isEventClosed(event)) {
      throw new GovernanceError(
        'EVENT_CLOSED',
        `事件「#${event.shortId} ${event.title}」已收口，不能再流转；如需重新开始请用「重新打开」`,
        { closedAt: event.closedAt },
      );
    }

    const type = getType(scope, event.typeId);
    if (!type) {
      throw new GovernanceError('TYPE_NOT_FOUND', `事件所属类型「${event.typeId}」已不存在`, {
        hint: '类型被删除后事件无法流转，请先在页面恢复类型或把文档改绑其他事件',
      });
    }

    const targetIdx = type.stages.findIndex((s) => s.key === input.stage || s.name === input.stage);
    if (targetIdx < 0) {
      throw new GovernanceError('STAGE_NOT_FOUND', `阶段「${input.stage}」不在类型「${type.name}」中`, {
        available: type.stages.map((s, i) => ({ key: s.key, name: s.name, index: i })),
      });
    }
    const target = type.stages[targetIdx];
    if (target.disabled) {
      throw new GovernanceError('STAGE_DISABLED', `阶段「${target.name}」已停用，不能进入`);
    }
    if (target.key === event.stageKey) {
      throw new GovernanceError('STAGE_UNCHANGED', `事件已在阶段「${target.name}」`, { stageKey: target.key });
    }

    const now = Date.now();
    const isTerminal = targetIdx === type.stages.length - 1;
    const next: EventRecord = {
      ...event,
      stageKey: target.key,
      stageIndex: targetIdx,
      closedAt: isTerminal ? now : event.closedAt,
      revision: event.revision + 1,
      updatedAt: now,
    };

    // 事务边界：事件先落盘，再回写文档（文档失败不回滚事件）
    writeEvent(scope, next);

    // 事件关闭：归档其下会话记忆（active / review → archived；重开不自动恢复，需人工复核）
    const memoryArchiveWarning = isEventClosed(next)
      ? await archiveEventMemoriesQuiet(scope, next.id, now)
      : null;

    const members = collectMembers(scope, next.id);
    /*
     * ★ 收口不再搬文档（REQ-20261207-001 · 2026-12-08 拍板 D2 / Q4）。
     *
     * 原实现在流转到末位阶段时按类型级 `terminalAction` 整批处理（keep → 全部解绑成
     * wiki；trash → 全部进回收站）。新语义是：**收口只结算「现在能不能被搜到」**，
     * 文档去留推迟到删除事件时按逐篇有效档位判定。
     *
     * `terminalAction` 字段保留（类型管理页仍在展示），但**不再执行**
     * —— 见 `applyTerminalAction` 上的 deprecated 说明。
     */
    const affected = { docs: 0, failed: 0 };

    /*
     * ── 档位切换（REQ-20261207-001 修正，2026-12-08）─────────────────
     *
     * ★ 原实现只调 `enqueueVisibility`（只登记 pending、**不摘索引**），而
     *   `consumePending` 对 dense/fts 只有写入分支、没有删除分支 —— 于是从
     *   `full` 流转到 `hidden` 时索引原样留在库里，`ki_search`（主链路无读侧过滤）
     *   仍能召回。用户以为生效，是因为绑定/上传路径走了 `applyVisibilityBatch`。
     *   这里改为走同一出口，保证「声明 hidden」= 「索引里真的没有」。
     *
     * ★ 带可见性指定的成员**跳过**：指定优先于阶段，流转不应改写它。
     */
    const overridden = members.filter((m) => m.relation.visibilityOverride !== undefined);
    const adjustable = members.filter((m) => m.relation.visibilityOverride === undefined);

    let visibilityFailed: Array<{ group: string; name: string; kind: IndexKind; error: string }> = [];
    let pendingKinds: IndexKind[] = [];
    if (adjustable.length > 0) {
      /*
       * `from` 必须是**流转前**的档位。此时事件已落盘（stageKey 已是目标阶段），
       * 按当前语义现算会得到新档位 → `planTransition(from===to)` 空操作、索引一条都不摘。
       * 原阶段的档位由调用方已知（`event.stageKey` 是流转前的值）。
       */
      const fromVis = resolveStageVisibility(type, event.stageKey).visibility;
      try {
        const applied = await applyVisibilityBatch(
          scope,
          adjustable.map((m) => ({ group: m.group, relation: m.name, from: fromVis })),
          target.visibility,
        );
        pendingKinds = applied.pending;
        visibilityFailed = applied.failed.map((f) => ({
          group: f.group, name: f.relation, kind: f.kind, error: f.error,
        }));
      } catch (err) {
        /*
         * 索引切换失败不回滚事件（与「事件先落盘、文档失败不回滚」的既有事务边界一致），
         * 但必须透出，不能假装成功。
         */
        visibilityFailed = adjustable.map((m) => ({
          group: m.group, name: m.name, kind: 'dense' as IndexKind, error: (err as Error).message,
        }));
      }
    }

    const logged = appendStageLog(scope, {
      eventId: next.id,
      fromKey: event.stageKey,
      toKey: target.key,
      at: now,
      by: input.by ?? 'user',
      ...(input.note ? { note: input.note } : {}),
      status: 'committed',
    });

    const currentIdx = type.stages.findIndex((s) => s.key === event.stageKey);
    /* REQ-20261230-004：阶段流转算一次变更 */
    const changeRes = recordEventChange(scope, next.id, {
      kind: 'stage',
      entries: [{
        path: 'stage',
        action: 'update',
        detail: `阶段：${type.stages[currentIdx]?.name ?? event.stageKey} → ${target.name}${isTerminal ? '（收口）' : ''}`,
      }],
    });
    return {
      event: next,
      from: { key: event.stageKey, name: type.stages[currentIdx]?.name ?? '(未知)', index: currentIdx },
      to: { key: target.key, name: target.name, index: targetIdx },
      closed: isTerminal,
      affected,
      visibility: visibilityToFlags(target.visibility),
      /* 实际待补索引类别（来自 applyVisibilityBatch）；旧实现在这里写死了已废弃的 relation/path */
      pending: pendingKinds as string[],
      /* 指定优先的成员（本次流转未调整档位）—— 不透出的话用户会以为"流转了但档位没变"是故障 */
      ...(overridden.length > 0 ? { skippedOverridden: overridden.length } : {}),
      ...(visibilityFailed.length > 0 ? { visibilityFailed } : {}),
      logWarning: logged.warning ?? null,
      ...(([changeRes.warning, memoryArchiveWarning].filter(Boolean) as string[]).length > 0
        ? { changeWarning: ([changeRes.warning, memoryArchiveWarning].filter(Boolean) as string[]).join('；') }
        : {}),
      ...(isTerminal ? { terminalAction: type.terminalAction } : {}),
    };
  });

  // 提交后触发（不再持有 scope 写锁）：沉淀入队失败不能影响「事件已收口」这个事实
  notifyEventClosed(scope, outcome, input.batchClose);
  return outcome;
}

function visibilityToFlags(mode: Visibility): { mode: Visibility; dense: boolean; fts: boolean } {
  return { mode, dense: mode === 'full', fts: mode !== 'hidden' };
}

/** 变更记录写入失败时把它拼进 hint（主操作已成功，不静默吞掉） */
function withChangeWarning(hint: string, res: { ok: boolean; warning?: string }): string {
  return res.warning ? `${hint}（⚠ ${res.warning}）` : hint;
}

/**
 * 终态动作（`terminalAction` 是**类型级**，不挂阶段）。
 *   keep  → 文档改 wiki、清绑定（继续可检索）
 *   trash → 文档入回收站并从分片移除（回收站里的文档不该继续出现在知识库）
 */
function applyTerminalAction(
  scope: string,
  event: EventRecord,
  type: EventTypeRecord,
  members: MemberDoc[],
  now: number,
): { docs: number; failed: number } {
  if (members.length === 0) return { docs: 0, failed: 0 };

  const byGroup = new Map<string, MemberDoc[]>();
  for (const m of members) {
    const list = byGroup.get(m.group) ?? [];
    list.push(m);
    byGroup.set(m.group, list);
  }
  const docs = loadFullDocs(scope, byGroup.keys());
  let done = 0;
  let failed = 0;

  for (const [group, groupMembers] of byGroup) {
    const doc = docs.get(group);
    if (!doc) continue;
    const names = new Set(groupMembers.map((m) => m.name));

    if (type.terminalAction === 'trash') {
      /**
       * REQ-20261116-006（R8）：**数据源成员不搬回收站，改为 wiki**。
       * 它的正文由源侧文件托管：搬走后源文件还在，下次同步会重新导入，
       * 形成「回收站里有条目 + 检索又能命中」并存，比不清理更糟。
       * 与 `deleteEvent` 的同名分支必须保持同一口径（两处是终态动作仅有的出口）。
       */
      for (const m of groupMembers) {
        if (m.relation.isImported === true) continue;
        const moved = moveToTrash({
          scope, group, relation: m.name, reason: 'event-closed', now, relationSnapshot: m.relation,
        });
        if (moved.ok) done += 1;
        else failed += 1;
      }
      for (const rel of doc.hot_relations) {
        if (!names.has(rel.text) || rel.eventId !== event.id || rel.isImported !== true) continue;
        // 数据源成员：清掉分类即回 wiki，正文与索引都不动
        delete rel.lifecycle;
        delete rel.eventId;
        delete rel.expiresAt;
        delete rel.ttlDays;
        done += 1;
      }
      /**
       * 摘除口径**保持原样**（成员一律脱离该事件），只对 R8 的数据源成员开例外。
       * 刻意不改成「只摘真正进站的那些」：那会让 moveToTrash 失败（如读不到正文）的普通成员
       * 留在已收口事件上，挂着指向收口事件的悬空 `eventId`，还可能被终态阶段的档位判成
       * hidden —— 文档从"库里没有"变成"在库里但看不见"，更难排查。
       */
      doc.hot_relations = doc.hot_relations.filter(
        (r) => !(names.has(r.text) && r.eventId === event.id && r.isImported !== true),
      );
    } else {
      for (const rel of doc.hot_relations) {
        if (rel.eventId !== event.id) continue;
        delete rel.lifecycle;
        delete rel.eventId;
        delete rel.expiresAt;
        delete rel.ttlDays;
        done += 1;
      }
    }
  }

  if (docs.size > 0) writeGroupCacheBatch(scope, docs);
  return { docs: done, failed };
}

// ─────────────────────────────────────────────────────────────
// 删除 / 重新打开
// ─────────────────────────────────────────────────────────────

export interface DeleteEventInput {
  event: string;
  /**
   * 成员文档去向（REQ-20261207-001；2026-12-23 REQ-20261223-001 增转屏蔽）。
   *
   *   · `'auto'`（**缺省**）= 按逐篇有效档位判定：可检索解绑保留、普通不可检索进回收站、
   *     显式不可检索（override='hidden'）且受限不搬正文的转屏蔽黑名单（`block`）
   *   · `'wiki'`  = 尽量解绑保留为普通文档，但**显式 `override='hidden'` 的文档不豁免仍转屏蔽**（D2=B）
   *   · `'trash'` = 整批强制进回收站（计划已判 `block` 的受限/已屏蔽项保持 `block` 不进站）
   *
   * 为什么保留强制值：删除是破坏性操作，`auto` 之外需要一个人工兜底手段。
   */
  docAction?: 'auto' | 'wiki' | 'trash';
  /**
   * 只算不删（REQ-20261207-001 · Q5）：返回删除计划，**不写任何数据**。
   *
   * 与真实执行走同一个 `planEventDeletion` —— 预览说「保留 2 篇」、执行删了 3 篇
   * 是数据事故，两份实现必然漂移。
   */
  dryRun?: boolean;
  /**
   * 预览返回的计划指纹（#137）：真删时回传，服务端重算后比对；
   * 不一致则拒绝并返回新计划（`EVENT_DELETE_PLAN_STALE`，409）。
   * 不传 = 不做比对（保持旧调用方向后兼容）。
   */
  planHash?: string;
}

export interface DeleteEventOutcome {
  event: EventRecord;
  docAction: 'auto' | 'wiki' | 'trash';
  /** 本次是预览（未删除任何数据）；消费方必须先看这个字段再决定怎么读 affected */
  dryRun?: true;
  /**
   * 处置计数（按真删「实际落点」统计）。
   *
   * `retained` = 实际解绑普通保留、`blocked` = 最终带 `blockedAt` 黑名单屏蔽（含原已屏蔽保持与
   * 运行期降级转屏蔽）、`trashed` = 实际进回收站；`docs` = retained + trashed + blocked
   * （实际落点处置总数，不含仅解引用的参考文档）。
   * `failed` 沿用独立告警语义（首选计划未完成或索引摘除失败的告警数，可与落点桶重叠）。
   */
  affected: { docs: number; failed: number; retained: number; trashed: number; unlinked: number; blocked: number };
  /** 逐篇计划（dry_run 与执行同源）；调用方可据此向用户说明每篇的去向 */
  plan: DeletionPlan;
  shortIdReleased: false;
}

export async function deleteEvent(scope: string, input: DeleteEventInput): Promise<DeleteEventOutcome> {
  const outcome = await withScopeWriteLock(scope, 'event-delete', async () => {
    const event = mustFindEvent(scope, input.event);
    const closed = isEventClosed(event);
    const members = collectMembers(scope, event.id);

    /*
     * ★ 未收口事件一律不允许删除（2026-12-08 用户拍板，B 方案）。
     *
     * 原实现有一个 `force` + `confirm_title` 后门（用于清理测试 / 废弃事件），本次**移除**：
     * 删除判定的语义基础是「关闭后的状态 = 末位阶段的档位」，未收口时事件还在中途，
     * 当前阶段的档位不是用户对文档去留的表达。留一个能绕过它的后门，等于留一条
     * 「按中途档位处理文档」的路径。清理测试事件的正确做法是先在页面/工具里走到末位。
     */
    if (!closed) {
      throw new GovernanceError(
        'EVENT_NOT_CLOSED',
        `事件「#${event.shortId} ${event.title}」尚未收口，不能删除；请先流转到末位阶段「已关闭」`,
        { stageKey: event.stageKey, title: event.title, shortId: `#${event.shortId}` },
      );
    }
    const requested = input.docAction ?? 'auto';
    const now = Date.now();

    /*
     * ★ 逐篇判定（REQ-20261207-001 · S-03）：计划由 `planEventDeletion` 产出，
     *   与 `dry_run` 同源 —— 预览说"保留 2 篇"、执行删了 3 篇是数据事故。
     *
     * `docAction='wiki'|'trash'` 是**整批强制覆盖**（老的逃生口）：
     * 把计划里的成员动作统一改写，但**已有参考文档永远只解引用**（不属于本事件）。
     */
    const plan = planEventDeletion(scope, event.id);
    if (requested !== 'auto') {
      /*
       * ★ 强制覆盖不得静默推翻用户的显式指定（#138）。
       *
       * `docAction='trash'` 的语义是「把不要的文档清掉」，但计划里可能有用户
       * 显式指定为可检索（visibilitySource='override' 且 visibility!=='hidden'）
       * 的文档；无条件改写会把它们一起删掉。这里在改写前收集冲突并拒绝，
       * 要求调用方改用 auto（逐篇判定）或先解除指定。
       *
       * trash 方向仍做显式「可检索」冲突保护；wiki 方向按 D2=B 不豁免显式「不可检索」
       * （REQ-20261223-001：显式 override='hidden' 一律转 block，不被强制保留洗回可检索）。
       */
      if (requested === 'trash') {
        const conflicts = [...plan.members, ...plan.refs].filter((item) => (
          item.isImported !== true
          && item.visibilitySource === 'override'
          && item.visibility !== 'hidden'
        ));
        if (conflicts.length > 0) {
          throw new GovernanceError(
            'EVENT_DELETE_FORCE_CONFLICT',
            `强制进回收站会推翻 ${conflicts.length} 篇文档的显式「可检索」指定，请改用 docAction='auto' 或先解除指定`,
            {
              docAction: requested,
              conflicts: conflicts.map((item) => ({
                scope: item.scope,
                group: item.group,
                name: item.name,
                visibility: item.visibility,
                visibilitySource: item.visibilitySource,
                reason: item.reason,
              })),
            },
          );
        }
      }
      for (const item of plan.members) {
        if (requested === 'trash') {
          item.action = item.action === 'block' ? 'block' : (item.isImported !== true ? 'trash' : 'retain');
        } else {
          item.action = item.visibilitySource === 'override' && item.visibility === 'hidden' ? 'block' : 'retain';
        }
      }
      for (const item of plan.refs) {
        if (item.createdByEvent !== true) { item.action = 'unlink'; continue; }
        if (requested === 'trash') {
          item.action = item.action === 'block' ? 'block' : (item.isImported !== true ? 'trash' : 'retain');
        } else {
          item.action = item.visibilitySource === 'override' && item.visibility === 'hidden' ? 'block' : 'retain';
        }
      }
      const recount = (list: DeletionPlanItem[], a: DeletionAction): number => list.filter((i) => i.action === a).length;
      plan.summary = {
        retain: recount(plan.members, 'retain') + recount(plan.refs, 'retain'),
        trash: recount(plan.members, 'trash') + recount(plan.refs, 'trash'),
        unlink: recount(plan.refs, 'unlink'),
        block: recount(plan.members, 'block') + recount(plan.refs, 'block'),
        failed: 0,
      };
      // 动作被强制改写后同步重算跨事件引用告警（去掉旧动作残留告警、补齐新 block/trash 告警）
      plan.warnings = buildCrossEventWarnings([...plan.members, ...plan.refs], event.id, scope);
    }

    /*
     * ★ 计划指纹（#137）：在 docAction 覆盖改写之后算，保证 hash 对应用户
     * 实际看到的计划。预览返回该 hash；真删时若回传的 hash 与本次重算不一致，
     * 说明期间成员/档位有变动，拒绝执行并要求重新预览。
     */
    const planHash = computeDeletionPlanHash(plan);
    plan.planHash = planHash;
    if (input.planHash && input.planHash !== planHash) {
      throw new GovernanceError(
        'EVENT_DELETE_PLAN_STALE',
        '删除计划已变化（期间文档或可见性有变动），请重新预览后再确认',
        { plan, planHash },
      );
    }

    /*
     * ★ 预览出口（REQ-20261207-001 · Q5）：**必须在任何写动作之前**返回。
     *
     * 上方全部是只读操作（mustFindEvent / collectMembers / planEventDeletion），
     * 真正的写入从这里往下才开始（摘索引、moveToTrash、清分片、删事件文件）。
     * 放在这里而不是函数开头，是因为预览也要拿到「按 docAction 改写后的」计划 ——
     * 用户传 trash 时预览就应显示「全部进回收站」，而不是 auto 的结果。
     */
    if (input.dryRun === true) {
      return {
        event,
        docAction: requested,
        affected: {
          docs: 0,
          failed: 0,
          retained: plan.summary.retain,
          trashed: plan.summary.trash,
          unlinked: plan.summary.unlink,
          blocked: plan.summary.block,
        },
        plan,
        dryRun: true as const,
        shortIdReleased: false as const,
      };
    }

    const byGroup = new Map<string, MemberDoc[]>();
    for (const m of members) {
      const list = byGroup.get(m.group) ?? [];
      list.push(m);
      byGroup.set(m.group, list);
    }
    const docs = loadFullDocs(scope, byGroup.keys());
    let retained = 0;
    let trashed = 0;
    let blocked = 0;
    let unlinked = 0;
    let failed = 0;

    /*
     * 实际落点跟踪（REQ-20261223-001）：
     *   · `item.action` 恒为「用户确认的计划快照」，绝不在执行期改写 —— 否则回执里的
     *     `item.action` 会与已算好的 `planHash` 不一致；
     *   · 实际落点写 `finalAction`，仅在与计划不同时额外回显 `item.executedAction`；
     *   · `settled` 记录「已定位成功、落入确定处置桶」的项，未定位/未完成的只计 `failed`。
     */
    const finalAction = new Map<DeletionPlanItem, DeletionAction>();
    const settled = new Set<DeletionPlanItem>();

    /* 关联文档：按最终落点执行（trash 进站 / retain 解绑 / block 转屏蔽） */
    /*
     * ★ `moveToTrash` **只写回收站条目、不碰分片**（`trash-service.ts:86-123`），
     *   从库中删条目必须由调用方自己做。因此这里必须**记录真正搬成功的名字**：
     *   失败的文档若也按 `trashNames` 剔除，就会出现「库里没了、回收站也没有」
     *   —— 文档凭空消失，且不可恢复（2026-12-08 审查发现）。
     */
    const trashedNames = new Map<string, Set<string>>();
    for (const item of plan.members) {
      const doc = docs.get(item.group);
      if (!doc) { failed += 1; continue; }
      const rel = doc.hot_relations.find((r) => r.text === item.name && r.eventId === event.id);
      if (!rel) { failed += 1; continue; }

      if (item.action === 'trash') {
        /* ★ 顺序是硬约束：**先摘索引，再搬正文**。
         *   `moveToTrash` 不摘索引，搬走之后正文已不在原路径，摘除链路读不到内容会删不干净。
         *
         * ★ 强制 `from: 'full'`：本篇有效档位是 hidden，按 hidden→hidden 计算
         *   `planTransition` 会短路成空操作 —— 而需要摘的恰恰是"声明 hidden 但索引
         *   仍残留"的那批（历史摘除失败 / 旁路写入）。有索引才摘，没索引不白跑。
         */
        const hasIndex = (rel.memoryIds?.length ?? 0) > 0 || Boolean(rel.memoryId) || (rel.ftsIds?.length ?? 0) > 0;
        if (hasIndex) {
          try {
            await applyVisibility({ scope, group: item.group, relation: item.name, from: 'full', to: 'hidden', now });
          } catch (err) {
            // 摘不掉就不搬：否则留下"回收站有条目 + 检索仍命中"的更糟状态
            console.warn(`[events] 删除前摘索引失败（${item.group}/${item.name}）：${(err as Error).message}`);
            failed += 1;
            continue;
          }
        }
        const moved = moveToTrash({
          scope,
          group: item.group,
          relation: item.name,
          reason: 'event-closed',
          now,
          // 快照剥掉事件字段：恢复后不该复活死 eventId / 永久不可检索
          relationSnapshot: sanitizeSnapshotForEventDeletion(rel),
        });
        if (moved.ok) {
          trashed += 1;
          settled.add(item);
          finalAction.set(item, 'trash');
          const set = trashedNames.get(item.group) ?? new Set<string>();
          set.add(item.name);
          trashedNames.set(item.group, set);
        } else {
          /*
           * 进站失败兜底（NEG-03 / REQ-04③）：显式 override='hidden' 绝不能解绑补回 full 暴露，
           * 改走转屏蔽保护（保留在库）；非显式 hidden 维持原「解绑保留」兜底以限范围。
           */
          failed += 1;
          settled.add(item);
          if (item.visibilitySource === 'override' && item.visibility === 'hidden') {
            finalAction.set(item, 'block');
            item.executedAction = 'block';
            item.reason += '（运行期降级：进回收站未成功，已转屏蔽保留）';
            blocked += 1;
          } else {
            finalAction.set(item, 'retain');
            item.executedAction = 'retain';
            retained += 1;
          }
        }
      } else if (item.action === 'block') {
        settled.add(item);
        finalAction.set(item, 'block');
        blocked += 1;
      } else {
        settled.add(item);
        finalAction.set(item, 'retain');
        retained += 1;
      }
    }

    /* 关联文档：落字段（retain / block 解绑清事件字段；trash 的已由 moveToTrash 摘走） */
    for (const [group] of byGroup) {
      const doc = docs.get(group);
      if (!doc) continue;
      const trashNames = trashedNames.get(group) ?? new Set<string>();
      const keepItems = new Map<string, DeletionPlanItem>();
      for (const item of plan.members) {
        if (item.group !== group || !settled.has(item)) continue;
        const act = finalAction.get(item);
        if (act === 'retain' || act === 'block') keepItems.set(item.name, item);
      }
      for (const rel of doc.hot_relations) {
        if (rel.eventId !== event.id) continue;
        if (trashNames.has(rel.text)) continue;      // 已搬进回收站，条目整体消失
        const item = keepItems.get(rel.text);
        if (!item) continue;
        delete rel.lifecycle;
        delete rel.eventId;
        delete rel.expiresAt;
        delete rel.ttlDays;
        if (finalAction.get(item) === 'block') {
          /*
           * ★ block 必须保留 visibilityOverride='hidden' 不可清（硬不变量）：
           * 它既是 resolveVisibility 的 override 最高优先级保证，也是 import.ts hidden 守卫
           * 在文档已非 lifecycle='event' 后仍能于下次数据源同步后摘回索引的门控条件。
           */
          rel.visibilityOverride = 'hidden';
          if (rel.blockedAt === undefined) rel.blockedAt = now;
          if (!rel.blockedReason) rel.blockedReason = `事件 #${event.shortId} 删除转屏蔽（原显式不可检索）`;
        } else {
          /* ★ retain 解绑必须清 override，否则留下永久搜不到的孤儿 */
          delete rel.visibilityOverride;
        }
      }
      /* 只剔除**确实搬进回收站**的条目；失败的留在库里 */
      doc.hot_relations = doc.hot_relations.filter((r) => !(r.eventId === event.id && trashNames.has(r.text)));
    }

    /*
     * ★ 顺序：**先把成员字段落盘，再补/摘索引**。
     *
     * `applyVisibility` 只读自己的分片快照、且摘除成功后会 `clearDenseIdsInCache`
     * 回写分片。若在落盘前调用，它会读到「仍带 eventId 的旧条目」并把这批旧 id 写回，
     * 随后我的 `writeGroupCacheBatch` 又会用内存快照（含旧 memoryIds）覆盖一次 ——
     * 结果是「已解绑但 memoryIds 仍非空」或「block 字段被旧快照覆盖」的谎报状态。
     */
    if (docs.size > 0) writeGroupCacheBatch(scope, docs);

    /*
     * 解绑后补索引：成员可能原本处于 `hidden` / `fts-only`（例如数据源成员判 retain，
     * 而它当时正被 hidden 阶段锁住），清掉事件字段后有效档位变 `full` —— 不补索引就会
     * 「库里能读到、语义检索搜不到」。
     */
    const toRestore: Array<{ group: string; name: string; from: Visibility }> = [];
    const toBlock: Array<{ group: string; name: string }> = [];
    for (const item of plan.members) {
      if (!settled.has(item)) continue;
      if (finalAction.get(item) === 'retain' && item.visibility !== 'full') {
        toRestore.push({ group: item.group, name: item.name, from: item.visibility });
      } else if (finalAction.get(item) === 'block') {
        toBlock.push({ group: item.group, name: item.name });
      }
    }
    if (toRestore.length > 0) {
      try {
        await applyVisibilityBatch(
          scope,
          toRestore.map((r) => ({ group: r.group, relation: r.name, from: r.from })),
          'full',
        );
      } catch (err) {
        console.warn(`[events] 解绑后补索引失败：${(err as Error).message}`);
      }
    }
    if (toBlock.length > 0) {
      /*
       * block 强摘：强制 from='full'（避免 hidden→hidden 短路空摘）。
       * ★ applyVisibilityBatch 的摘除失败放在返回值的 failed 数组而非抛异常，必须显式读取！
       */
      try {
        const blockApplied = await applyVisibilityBatch(
          scope,
          toBlock.map((r) => ({ group: r.group, relation: r.name, from: 'full' as Visibility })),
          'hidden',
        );
        if (blockApplied.failed.length > 0) {
          const failedNames = new Set(blockApplied.failed.map((f) => `${f.group}::${f.relation}`));
          failed += failedNames.size;
          plan.warnings.push(
            `${failedNames.size} 篇转屏蔽文档的索引摘除未完成（屏蔽标记已落盘、保持不可检索），请检查向量/全文服务或运行 visibility-rebuild 修复`,
          );
        }
      } catch (err) {
        console.warn(`[events] 转屏蔽摘索引异常：${(err as Error).message}`);
        failed += toBlock.length;
        plan.warnings.push('转屏蔽索引摘除执行异常，屏蔽标记已落盘，请检查向量/全文服务或运行 visibility-rebuild 修复');
      }
    }

    /* 参考文档：本事件上传的可随事件清理/转屏蔽；已有文档只解引用（正文一律保留） */
    for (const item of plan.refs) {
      if (item.action === 'unlink') { unlinked += 1; continue; }
      if (item.action === 'block') {
        /*
         * 本事件上传参考文档转屏蔽：先写字段落盘（保留 visibilityOverride='hidden' + 写 blockedAt），
         * 再按 from='full' 强摘 dense/FTS。参考文档 lifecycle 本来就是 wiki，不动 lifecycle。
         */
        const cache = loadGroupCache(item.scope, item.group);
        const rel = cache?.hot_relations.find((r) => r.text === item.name);
        if (!cache || !rel) {
          failed += 1;
          plan.warnings.push(`参考文档「${item.name}」转屏蔽时未在库中定位到条目，未做处置`);
          continue;
        }
        rel.visibilityOverride = 'hidden';
        if (rel.blockedAt === undefined) rel.blockedAt = now;
        if (!rel.blockedReason) rel.blockedReason = `事件 #${event.shortId} 删除转屏蔽（本事件上传参考文档）`;
        writeGroupCache(item.scope, item.group, cache);
        try {
          const applied = await applyVisibility({
            scope: item.scope, group: item.group, relation: item.name, from: 'full', to: 'hidden', now,
          });
          if (applied.failed.length > 0) {
            failed += 1;
            plan.warnings.push(`参考文档「${item.name}」转屏蔽后索引摘除未完成（已保持屏蔽标记），请运行 visibility-rebuild 修复`);
          }
        } catch (err) {
          failed += 1;
          console.warn(`[events] 参考文档转屏蔽摘索引失败（${item.group}/${item.name}）：${(err as Error).message}`);
          plan.warnings.push(`参考文档「${item.name}」转屏蔽摘索引异常（已保持屏蔽标记），请运行 visibility-rebuild 修复`);
        }
        blocked += 1;
        continue;
      }
      if (item.action === 'retain') {
        /* 转普通文档：清 override 并补索引（它已不属于任何事件上下文） */
        const rel = loadGroupCache(item.scope, item.group)?.hot_relations.find((r) => r.text === item.name);
        if (rel && rel.visibilityOverride !== undefined) {
          const from = resolveVisibilityOfRelation(item.scope, rel).mode;
          delete rel.visibilityOverride;
          const cache = loadGroupCache(item.scope, item.group);
          if (cache) writeGroupCache(item.scope, item.group, cache);
          if (from !== 'full') {
            await applyVisibility({ scope: item.scope, group: item.group, relation: item.name, from, to: 'full', now });
          }
        }
        retained += 1;
        continue;
      }
      /* trash */
      const rel = loadGroupCache(item.scope, item.group)?.hot_relations.find((r) => r.text === item.name);
      if (rel) {
        const hasIndex = (rel.memoryIds?.length ?? 0) > 0 || Boolean(rel.memoryId) || (rel.ftsIds?.length ?? 0) > 0;
        if (hasIndex) {
          try {
            await applyVisibility({ scope: item.scope, group: item.group, relation: item.name, from: 'full', to: 'hidden', now });
          } catch (err) {
            console.warn(`[events] 删除参考文档前摘索引失败（${item.group}/${item.name}）：${(err as Error).message}`);
            failed += 1;
            continue;
          }
        }
      }
      const moved = moveToTrash({
        scope: item.scope,
        group: item.group,
        relation: item.name,
        reason: 'event-closed',
        now,
        ...(rel ? { relationSnapshot: sanitizeSnapshotForEventDeletion(rel) } : {}),
      });
      if (moved.ok) trashed += 1;
      else failed += 1;
    }

    /* ★ 分片已在成员处理阶段落盘过（见上方顺序说明）；此处不再重复刷盘 ——
       内存快照此时可能已被 `applyVisibility` 的 `clearDenseIdsInCache` 更新，
       再用它覆盖一次会把刚清掉的索引 id 写回。 */

    removeEventFile(scope, event.id);
    removeStageLog(scope, event.id);
    removeRefsFile(scope, event.id);
    removeAnalysisFile(scope, event.id);
    // 查找后台运行态（2026-12-10）：与 refs / analysis 同属事件附属文件，删除时一并清理
    removeFindFile(scope, event.id);
    // 提交记录 / Issue 列表 sidecar（REQ-20261215-003）：随事件删除一并清理
    removeCommitsFile(scope, event.id);
    removeIssuesFile(scope, event.id);
    // 任务计划 sidecar（事件 #26）：与其它事件附属文件一并清理（在 event-delete 写锁内，防迟到写重建孤儿）
    removePlanFile(scope, event.id);
    // 变更记录 sidecar（REQ-20261230-004）：同上
    removeChangesFile(scope, event.id);
    // 会话记忆关联（REQ-20261228-001 · §3.0/§5.4）：只摘链接与该事件线索，已采纳正式记忆保留
    try {
      const { purgeEventLinks } = await import('../session-memory/domain.js');
      await purgeEventLinks(scope, event.id);
    } catch (err) {
      console.warn(`[events] 清理会话记忆关联失败 (${scope}/${event.id})：${(err as Error).message}`);
    }
    plan.summary.failed = failed;
    return {
      event,
      docAction: requested,
      // `docs` = 实际落点处置总数（retained + trashed + blocked），不含仅解引用的参考文档
      affected: { docs: retained + trashed + blocked, failed, retained, trashed, unlinked, blocked },
      plan,
      shortIdReleased: false as const,
    };
  });

  // AI 工作区（工作树 + 记录）：锁外清理，避免等待工作区锁时阻塞同库其他写入
  try {
    const wsOut = await removeEventWorkspace(scope, outcome.event.id);
    if (wsOut.warning) console.warn(`[events] 删除工作区失败 (${scope}/${outcome.event.id})：${wsOut.warning}`);
  } catch (err) {
    console.warn(`[events] 删除工作区异常 (${scope}/${outcome.event.id})：${(err as Error).message}`);
  }

  // 删除后清理沉淀产物（锁外）：sink wiki 保留（D15），只删 `.sink.json` 与在跑任务
  notifyHook(eventDeletedHook, { scope, eventId: outcome.event.id, at: Date.now() }, 'event-deleted');
  return outcome;
}

/**
 * 进回收站前的快照净化（REQ-20261207-001）。
 *
 * 必须剥掉事件相关字段，否则恢复后：
 *   · `lifecycle='event'` + `eventId` → 复活一个指向**已删除事件**的死引用；
 *   · `visibilityOverride` → 恢复出来永久搜不到，而界面上它是一篇普通 wiki。
 *
 * ★ 放在**入站侧**而不是恢复侧：恢复路径有 wiki / temp / event 三条分支 + 两种时序
 *   （手动删除 / 自动过期），每加一处判据都要重审全部；入站剥一次，恢复侧零改动。
 */
function sanitizeSnapshotForEventDeletion(rel: Relation): Relation {
  const next = { ...rel };
  delete next.lifecycle;
  delete next.eventId;
  delete next.visibilityOverride;
  delete next.expiresAt;
  delete next.ttlDays;
  return next;
}

export interface TerminateOutcome {
  event: EventRecord;
  hint: string;
}

/**
 * 终止事件（REQ-20261217-004）：事件未收口时允许终止。
 *
 * 语义：写 `closedAt = now` 与 `terminatedAt = now`，**不改 `stageKey`**、**不动文档可见性**、
 * **不调用 `notifyEventClosed`**（AI 沉淀自动触发的唯一挂点，故终止不会触发沉淀）。
 * 写入 `closedAt` 后，删除事件的权限、列表筛选与收口锁（挂/删文档、流转、移动）
 * 自动按「已收口」生效，并归档其下会话记忆（失败在 `hint` 透出告警）。
 */
export async function terminateEvent(scope: string, eventRef: string): Promise<TerminateOutcome> {
  return withScopeWriteLock(scope, 'event-terminate', async () => {
    const event = mustFindEvent(scope, eventRef);
    if (isEventClosed(event)) {
      throw new GovernanceError(
        'EVENT_NOT_TERMINATABLE',
        isEventTerminated(event)
          ? `事件「#${event.shortId} ${event.title}」已终止，无需重复终止；如需恢复请用「继续事件」`
          : `事件「#${event.shortId} ${event.title}」已收口，不能再终止`,
        { closedAt: event.closedAt },
      );
    }
    const now = Date.now();
    const next: EventRecord = {
      ...event,
      closedAt: now,
      terminatedAt: now,
      revision: event.revision + 1,
      updatedAt: now,
    };
    writeEvent(scope, next);
    const memoryArchiveWarning = await archiveEventMemoriesQuiet(scope, next.id, now);
    appendStageLog(scope, {
      eventId: next.id,
      fromKey: event.stageKey,
      toKey: event.stageKey,
      at: now,
      by: 'user',
      note: '终止事件',
      status: 'committed',
    });
    const changeRes = recordEventChange(scope, next.id, {
      kind: 'stage',
      entries: [{ path: 'stage', action: 'update', detail: '事件已终止' }],
    });
    return {
      event: next,
      hint: withChangeWarning(
        `事件「#${next.shortId} ${next.title}」已终止；未触发 AI 沉淀，可随时点「继续事件」或删除该事件`,
        { ok: changeRes.ok, warning: [changeRes.warning, memoryArchiveWarning].filter(Boolean).join('；') || undefined },
      ),
    };
  });
}

export interface ContinueOutcome {
  event: EventRecord;
  hint: string;
}

/**
 * 继续事件（REQ-20261217-004）：已终止事件恢复为未收口，**留在原阶段**。
 *
 * 只清 `closedAt` / `terminatedAt`，阶段与文档可见性不变；不触发任何钩子。
 * 继续后再正常流转到末位「已关闭」时才走既有自动沉淀入口。
 */
export async function continueEvent(scope: string, eventRef: string): Promise<ContinueOutcome> {
  return withScopeWriteLock(scope, 'event-continue', async () => {
    const event = mustFindEvent(scope, eventRef);
    if (!isEventTerminated(event)) {
      throw new GovernanceError(
        'EVENT_NOT_TERMINATED',
        `事件「#${event.shortId} ${event.title}」未处于「已终止」状态，无需继续`,
      );
    }
    const now = Date.now();
    const next: EventRecord = {
      ...event,
      closedAt: null,
      terminatedAt: null,
      revision: event.revision + 1,
      updatedAt: now,
    };
    /* 继续事件同理：清归档标记，避免事件留在「已归档」视图 */
    delete next.archivedAt;
    writeEvent(scope, next);
    appendStageLog(scope, {
      eventId: next.id,
      fromKey: event.stageKey,
      toKey: event.stageKey,
      at: now,
      by: 'user',
      note: '继续事件',
      status: 'committed',
    });
    const changeRes = recordEventChange(scope, next.id, {
      kind: 'stage',
      entries: [{ path: 'stage', action: 'update', detail: '继续事件（回到未收口）' }],
    });
    return {
      event: next,
      hint: withChangeWarning(
        `事件「#${next.shortId} ${next.title}」已继续，停留在原阶段`,
        changeRes,
      ),
    };
  });
}

export interface ReopenOutcome {
  event: EventRecord;
  membersRestored: 0;
  hint: string;
}

/**
 * 重新打开已收口事件。
 *
 * **不自动恢复文档绑定**（历史语义）：收口时成员已按终态动作处理（可能已进回收站
 * 甚至已清理），反向恢复要重建索引且可能捞不回原文。
 *
 * ★ 2026-12-08 变更（REQ-20261207-001）：收口**不再搬文档**，成员留在事件上。
 *   于是重开会把阶段从末位（内置类型均为 `full`）拨回首阶段（均为 `hidden`）——
 *   必须**同步切换索引档位**，否则「界面说不可检索、`ki_search` 照样召回」。
 *   带可见性指定的成员跳过（指定优先于阶段）。
 */
export async function reopenEvent(scope: string, eventRef: string): Promise<ReopenOutcome> {
  return withScopeWriteLock(scope, 'event-reopen', async () => {
    const event = mustFindEvent(scope, eventRef);
    if (isEventTerminated(event)) {
      throw new GovernanceError(
        'EVENT_TERMINATED',
        `事件「#${event.shortId} ${event.title}」已终止，请用「继续事件」恢复（会留在原阶段），不要用「重新打开」`,
        { closedAt: event.closedAt, terminatedAt: event.terminatedAt },
      );
    }
    if (!isEventClosed(event)) {
      throw new GovernanceError('STAGE_UNCHANGED', `事件「#${event.shortId}」尚未收口，无需重新打开`);
    }
    const type = getType(scope, event.typeId);
    const first = type?.stages[0];
    if (!type || !first) {
      throw new GovernanceError('TYPE_NOT_FOUND', `事件所属类型「${event.typeId}」已不存在，无法重开`);
    }
    const now = Date.now();
    const fromVis = resolveStageVisibility(type, event.stageKey).visibility;
    const next: EventRecord = {
      ...event,
      stageKey: first.key,
      stageIndex: 0,
      closedAt: null,
      revision: event.revision + 1,
      updatedAt: now,
    };
    /* 重新打开回到进行中：同时清归档标记，否则事件会留在「已归档」视图里不可见 */
    delete next.archivedAt;
    writeEvent(scope, next);

    /*
     * 档位跟随阶段回拨（同 `transitionEvent` 的口径）。
     * 事件已落盘、stageKey 已是首阶段，因此 `from` 必须显式用**重开前**的档位。
     */
    const members = collectMembers(scope, next.id);
    const adjustable = members.filter((m) => m.relation.visibilityOverride === undefined);
    if (adjustable.length > 0) {
      try {
        await applyVisibilityBatch(
          scope,
          adjustable.map((m) => ({ group: m.group, relation: m.name, from: fromVis })),
          first.visibility,
        );
      } catch (err) {
        // 与 transitionEvent 同口径：不回滚事件，但索引失败不应静默（hint 里说明）
        console.warn(`[events] 重开后档位切换失败（#${next.shortId}）：${(err as Error).message}`);
      }
    }

    appendStageLog(scope, {
      eventId: next.id,
      fromKey: event.stageKey,
      toKey: first.key,
      at: now,
      by: 'user',
      note: '重新打开',
      status: 'committed',
    });
    const changeRes = recordEventChange(scope, next.id, {
      kind: 'stage',
      entries: [{
        path: 'stage',
        action: 'update',
        detail: `重新打开：${type.stages.find((s) => s.key === event.stageKey)?.name ?? event.stageKey} → ${first.name}`,
      }],
    });
    // 重开后旧沉淀进入「历史」：取消进行中的运行并清 closedAt（产物保留，见 S-01）
    notifyHook(eventReopenedHook, { scope, eventId: next.id, at: now }, 'event-reopened');
    return {
      event: next,
      membersRestored: 0,
      hint: withChangeWarning(
        adjustable.length > 0
          ? `事件已重开；${adjustable.length} 篇成员文档的可见性已按新阶段调整，文档绑定保持原样`
          : '事件已重开；成员文档的可见性保持原样（均为显式指定）',
        changeRes,
      ),
    };
  });
}

// ─────────────────────────────────────────────────────────────
// 内部工具
// ─────────────────────────────────────────────────────────────

/** 查找 + 抛错收敛到 `store.ts::mustFindEvent`（三处业务模块共用，避免各写一份） */

/**
 * 把目标档位登记进 `.visibility-pending.json`（B4 的 visibility-queue 消费）。
 *
 * B3 不摘/建索引：那要按 3×3 矩阵处理四类索引（S-03），与档位切换是同一份代码。
 * 先登记后消费，B4 上线时不用改本文件。
 */
function enqueueVisibility(
  scope: string,
  items: Array<{ group: string; relation: string }>,
  visibility: Visibility,
  now: number,
): void {
  if (items.length === 0) return;
  const filePath = path.join(getKbDir(scope), '.visibility-pending.json');
  try {
    const current = readJson<{ version: 1; items: Array<Record<string, unknown>> }>(filePath);
    const next = Array.isArray(current?.items) ? current!.items : [];
    const kinds = visibility === 'hidden'
      ? ['dense', 'fts', 'relation']
      : visibility === 'fts-only'
        ? ['dense']
        : ['dense', 'fts', 'relation', 'path'];
    for (const item of items) {
      const idx = next.findIndex((i) => i.relation === item.relation && i.group === item.group);
      const entry = {
        relation: item.relation,
        group: item.group,
        target: visibility,
        kinds,
        createdAt: now,
        attempts: 0,
      };
      if (idx >= 0) next[idx] = entry;
      else next.push(entry);
    }
    writeJson(filePath, { version: 1, items: next } as unknown as Record<string, unknown>);
  } catch (err) {
    console.warn(`[events] 登记索引档位失败：${(err as Error).message}`);
  }
}
