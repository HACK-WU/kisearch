/**
 * 事件成员（关联文档）的绑定 / 解绑（REQ-20261116-004 · S-01）
 *
 * 为什么单独成文件：`event-service.ts` 承担事件状态机（创建 / 流转 / 收口 / 删除），
 * 已近 700 行；成员语义（校验 + 档位切换）与状态机没有共用状态，混在一起会让两者都难测。
 *
 * 三条硬约束都在本层兜住（页面 / HTTP / MCP / CLI 四个入口共用）：
 *   1. **归属冲突、数据源锁、上限**必须拦在服务层 —— 只在 HTTP 层拦等于给 MCP 留后门；
 *   2. **绑定/解绑必须走 `applyVisibility*`**（唯一出口）：摘除是语义正确性要求，
 *      只入队不摘除会让 hidden 阶段的文档继续被 `ki_search` 召回；
 *   3. **`createEvent` 已持 scope 写锁，只能调 `bindMembersLocked`** ——
 *      抢锁版在同 scope 内重入会排队到 `lock_timeout` 后失败。
 */

import { withScopeWriteLock } from '../scope-write-lock.js';
import { GovernanceError } from '../governance-errors.js';
import { isSinkBypassActive } from './sink-run-registry.js';
import { isChatEventBypassActive } from './event-chat-bypass.js';
import {
  loadGroupCache, writeGroupCache, writeGroupCacheBatch,
  readAllGroupCaches, type GroupCacheDoc,
} from '../group-cache.js';
import { isEventClosed, mustFindEvent, readAllEvents, writeEvent } from './store.js';
import { recordEventChange } from './change-store.js';
import { getType, resolveStageVisibility } from './type-service.js';
import { precheckLifecycle } from '../relation-lifecycle.js';
import {
  applyVisibility, applyVisibilityBatch, resolveVisibilityBatch, resolveVisibilityOfRelation,
  type IndexKind,
} from '../visibility-index.js';
import type { Relation } from '../scoring.js';
import type { EventRecord, Visibility } from './types.js';

/** 单事件关联文档上限（与 `REF_LIMIT` 对齐，避免返回体无界） */
export const MEMBER_LIMIT = 50;

export interface MemberRef {
  group: string;
  name: string;
  /**
   * 该篇的可见性指定（REQ-20261207-001）。
   *   · 'stage'（缺省）= 跟随事件阶段
   *   · 'searchable'   = 可检索（盖过阶段；删事件后保留）
   *   · 'hidden'       = 不可检索（盖过阶段；删事件时进回收站）
   *
   * 放在 `MemberRef` 上而不是独立的 `visibilityByKey`：HTTP / MCP 的入参本来就是
   * 文档数组，逐项带字段是最自然、也最不容易在层间转换时丢信息的形状。
   */
  visibility?: MemberVisibilityChoice;
}

/** API 层三选一；与 `governance-contract.ts` 的 `DocVisibilityChoiceDto` 同义 */
export type MemberVisibilityChoice = 'stage' | 'searchable' | 'hidden';

/**
 * 把 API 的三选一翻成落库取值。
 *
 * `stage` → `undefined`（**不写字段**，与"从未设置"等价，避免冗余且让解绑清理有明确语义）
 */
export function toVisibilityOverride(choice: MemberVisibilityChoice | undefined): 'full' | 'hidden' | undefined {
  if (choice === 'searchable') return 'full';
  if (choice === 'hidden') return 'hidden';
  return undefined;
}

/** 落库取值反解成 API 三选一（页面回显 / 行内改档用） */
export function fromVisibilityOverride(override: 'full' | 'hidden' | undefined): MemberVisibilityChoice {
  if (override === 'full') return 'searchable';
  if (override === 'hidden') return 'hidden';
  return 'stage';
}

export interface MemberDoc {
  group: string;
  name: string;
  relation: Relation;
}

export type MemberSkipReason = 'already-bound' | 'duplicate-in-request';

export interface MemberSkip extends MemberRef {
  reason: MemberSkipReason;
}

export interface MemberFailure extends MemberRef {
  code: string;
  error: string;
}

export interface MemberVisibilityFailure extends MemberRef {
  kind: IndexKind;
  error: string;
}

export interface BindMembersInput {
  docs: MemberRef[];
  by?: 'user' | 'ai';
}

export interface BindMembersOutcome {
  event: EventRecord;
  visibility: { mode: Visibility; dense: boolean; fts: boolean };
  bound: MemberRef[];
  skipped: MemberSkip[];
  failed: MemberFailure[];
  /** 已绑定成功但索引摘除失败（文档仍可能被检索到）——调用方必须透出 */
  visibilityFailed: MemberVisibilityFailure[];
  pending: IndexKind[];
}

export interface UnbindMemberOutcome {
  event: EventRecord;
  removed: MemberRef;
  lifecycle: 'wiki';
  visibility: { mode: 'full'; dense: true; fts: true };
  pending: IndexKind[];
}

/** 只读聚合：扫全部分片收集某事件的成员（单机低频，全量扫可接受） */
export function collectMembers(scope: string, eventId: string): MemberDoc[] {
  const out: MemberDoc[] = [];
  for (const [group, doc] of readAllGroupCaches(scope)) {
    for (const rel of doc.hot_relations) {
      if (rel.eventId === eventId) out.push({ group, name: rel.text, relation: rel });
    }
  }
  return out;
}

function visibilityFlags(mode: Visibility): { mode: Visibility; dense: boolean; fts: boolean } {
  return { mode, dense: mode === 'full', fts: mode !== 'hidden' };
}

/** 查找 + 抛错收敛到 `store.ts::mustFindEvent` */

/** `docs` 入参归一化：缺失 / 非数组 / 元素不合法 → `EVENT_DOCS_INVALID`；空数组合法 */
function normalizeDocs(raw: unknown): MemberRef[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) {
    throw new GovernanceError('EVENT_DOCS_INVALID', 'docs 必须是数组（[{ group, name }]）');
  }
  const out: MemberRef[] = [];
  for (const item of raw) {
    const group = typeof item?.group === 'string' ? item.group.trim() : '';
    const name = typeof item?.name === 'string' ? item.name.trim() : '';
    if (!group || !name) {
      throw new GovernanceError('EVENT_DOCS_INVALID', 'docs 的每一项都必须包含非空的 group 与 name', {
        item: { group: item?.group ?? null, name: item?.name ?? null },
      });
    }
    /*
     * ★ 必须把 `visibility` 一起带出去（REQ-20261207-001）。
     *
     * 这里曾经只 push `{ group, name }` —— 字段被静默丢掉，导致「上传/添加时指定
     * 可检索性」在绑定路径上完全失效，而且**没有任何报错**：调用方传了 hidden，
     * 文档却是跟随阶段。tsc 也发现不了（`visibility` 是可选的）。
     * 同理，非法取值要当场拒绝，不能默认为跟随阶段（否则用户以为设置生效了）。
     */
    const visibility = (item as { visibility?: unknown })?.visibility;
    if (visibility !== undefined && visibility !== 'stage' && visibility !== 'searchable' && visibility !== 'hidden') {
      throw new GovernanceError(
        'EVENT_DOCS_INVALID',
        `docs 的 visibility 只能是 stage / searchable / hidden，收到「${String(visibility)}」`,
        { item: { group, name, visibility } },
      );
    }
    out.push({
      group,
      name,
      ...(visibility !== undefined ? { visibility: visibility as MemberVisibilityChoice } : {}),
    });
  }
  return out;
}

/** 抢锁版：页面 / HTTP / MCP 入口用 */
export async function bindMembers(
  scope: string,
  eventRef: string,
  input: BindMembersInput,
): Promise<BindMembersOutcome> {
  return withScopeWriteLock(scope, 'event-update', async () => {
    const event = mustFindEvent(scope, eventRef);
    return bindMembersLocked(scope, event, input);
  });
}

/**
 * 不加锁版：调用方必须已持 scope 写锁（`createEvent`、`bindMembers`）。
 *
 * 所有校验先跑完再落盘，保证"一批里 3 篇成功 1 篇冲突"能给出完整报告。
 */
export async function bindMembersLocked(
  scope: string,
  event: EventRecord,
  input: BindMembersInput,
): Promise<BindMembersOutcome> {
  if (isEventClosed(event) && !isChatEventBypassActive(scope, event.id)) {
    throw new GovernanceError(
      'EVENT_CLOSED',
      `事件「#${event.shortId} ${event.title}」已收口，不能新增关联文档；如需继续请先「重新打开」`,
      { closedAt: event.closedAt },
    );
  }
  const type = getType(scope, event.typeId);
  if (!type) {
    throw new GovernanceError('TYPE_NOT_FOUND', `事件所属类型「${event.typeId}」已不存在，无法绑定文档`, {
      hint: '类型被删除后事件无法绑定文档，请先在页面恢复类型或改绑其他事件',
    });
  }

  const docs = normalizeDocs(input.docs);
  const now = Date.now();
  const to = resolveStageVisibility(type, event.stageKey).visibility;

  const members = collectMembers(scope, event.id);
  const memberKeys = new Set(members.map((m) => `${m.group}\u0000${m.name}`));

  // ── 去重 + 幂等（skipped）──────────────────────────────
  const skipped: MemberSkip[] = [];
  const wanted: MemberRef[] = [];
  const seen = new Set<string>();
  for (const doc of docs) {
    const key = `${doc.group}\u0000${doc.name}`;
    if (seen.has(key)) {
      skipped.push({ ...doc, reason: 'duplicate-in-request' });
      continue;
    }
    seen.add(key);
    if (memberKeys.has(key)) {
      skipped.push({ ...doc, reason: 'already-bound' });
      continue;
    }
    wanted.push(doc);
  }

  // ── 批次前置 A3：上限（整批拒绝，不截断）────────────────
  if (members.length + wanted.length > MEMBER_LIMIT) {
    throw new GovernanceError(
      'EVENT_MEMBER_LIMIT_EXCEEDED',
      `单个事件最多 ${MEMBER_LIMIT} 篇关联文档（当前 ${members.length} 篇，本次 ${wanted.length} 篇），本次未执行`,
      { limit: MEMBER_LIMIT, current: members.length, requested: wanted.length },
    );
  }

  if (wanted.length === 0) {
    return {
      event,
      visibility: visibilityFlags(to),
      bound: [],
      skipped,
      failed: [],
      visibilityFailed: [],
      pending: [],
    };
  }

  // ── 逐条校验 B1~B5 ────────────────────────────────────
  const events = readAllEvents(scope);
  const byGroup = new Map<string, GroupCacheDoc>();
  for (const doc of wanted) {
    if (byGroup.has(doc.group)) continue;
    const cache = loadGroupCache(scope, doc.group);
    if (cache) byGroup.set(doc.group, cache);
  }

  // `from` 必须在改字段前算：改完再算会把自己算成新档位
  const fromMap = resolveVisibilityBatch(
    scope,
    wanted.map((d) => ({ group: d.group, relation: d.name })),
  );

  const failed: MemberFailure[] = [];
  const accepted: Array<{ ref: MemberRef; rel: Relation; from: Visibility }> = [];
  const touchedGroups = new Set<string>();

  for (const doc of wanted) {
    const cache = byGroup.get(doc.group);
    const rel = cache?.hot_relations.find((r) => r.text === doc.name);
    if (!cache || !rel) {
      failed.push({ ...doc, code: 'DOC_NOT_FOUND', error: `文档不存在：${doc.group}/${doc.name}` });
      continue;
    }
    const check = precheckLifecycle({
      scope,
      group: doc.group,
      relation: doc.name,
      existing: rel,
      locked: rel.isImported === true,
      lifecycle: 'event',
      eventId: event.id,
      now,
      events,
    });
    if (!check.ok) {
      failed.push({ ...doc, code: check.code, error: check.message });
      continue;
    }
    accepted.push({
      ref: doc,
      rel,
      from: fromMap.get(`${doc.group}\u0000${doc.name}`) ?? 'full',
    });
    touchedGroups.add(doc.group);
  }

  // ── 落字段 ────────────────────────────────────────────
  for (const item of accepted) {
    item.rel.lifecycle = 'event';
    item.rel.eventId = event.id;
    delete item.rel.expiresAt;
    delete item.rel.ttlDays;
    /*
     * 可见性指定（REQ-20261207-001）：显式选了才落字段；选「跟随阶段」时**必须清掉**
     * 历史值 —— 否则用户从「不可检索」改回「跟随阶段」后行为不变（字段还在）。
     */
    const override = toVisibilityOverride(item.ref.visibility);
    if (override) item.rel.visibilityOverride = override;
    else delete item.rel.visibilityOverride;
  }
  if (touchedGroups.size > 0) {
    const batch = new Map<string, GroupCacheDoc>();
    for (const group of touchedGroups) {
      const cache = byGroup.get(group);
      if (cache) batch.set(group, cache);
    }
    writeGroupCacheBatch(scope, batch);
  }

  // ── 档位切换（批量：一次快照 / 一次 lookups；逐篇目标档）────────────
  const applied = await applyVisibilityBatch(
    scope,
    accepted.map((item) => {
      const override = toVisibilityOverride(item.ref.visibility);
      return {
        group: item.ref.group,
        relation: item.ref.name,
        from: item.from,
        // 指定优先，否则落到当前阶段档位（批量缺省 to）
        ...(override ? { to: override } : {}),
      };
    }),
    to,
  );

  // ── 事件 updatedAt（**不动 revision**：那是描述编辑的乐观锁）──
  let event2 = event;
  if (accepted.length > 0) {
    event2 = { ...event, updatedAt: now };
    writeEvent(scope, event2);
    recordEventChange(scope, event.id, {
      kind: 'members',
      entries: accepted.map((item) => ({
        path: `member:${item.ref.group}/${item.ref.name}`,
        action: 'add' as const,
        ...(item.ref.visibility && item.ref.visibility !== 'stage'
          ? { detail: `可见性：${item.ref.visibility}` }
          : {}),
      })),
    });
  }

  return {
    event: event2,
    visibility: visibilityFlags(to),
    bound: accepted.map((item) => item.ref),
    skipped,
    failed,
    visibilityFailed: applied.failed.map((f) => ({
      group: f.group,
      name: f.relation,
      kind: f.kind,
      error: f.error,
    })),
    pending: applied.pending,
  };
}

/** 解绑：文档回 `wiki`（长期保留、可检索），**不删除文档、不进回收站** */
export async function unbindMember(
  scope: string,
  eventRef: string,
  group: string,
  name: string,
): Promise<UnbindMemberOutcome> {
  return withScopeWriteLock(scope, 'event-update', async () => {
    const event = mustFindEvent(scope, eventRef);
    /*
     * ★ 已收口事件不允许再移除文档（2026-12-08 用户拍板：关闭后不可增删）。
     *
     * 与 `bindMembersLocked` 的 `EVENT_CLOSED` 对称：收口后文档去留已定格，
     * 删一篇会让「删除事件时的逐篇判定」与用户看到的列表不一致。
     * 需要调整时先「重新打开」。
     */
    /*
     * AI 沉淀的可写窗口（REQ-20261208-001 · S-04）：事件刚收口时沉淀需要解绑/改绑成员，
     * 而普通用户路径必须继续被拦。旁路条件见 `isSinkBypassActive`（actor + 活跃 runId 双条件），
     * 它只在该事件某次沉淀的调用栈内成立。
     */
    if (isEventClosed(event) && !isSinkBypassActive(scope, event.id) && !isChatEventBypassActive(scope, event.id)) {
      throw new GovernanceError(
        'EVENT_CLOSED',
        `事件「#${event.shortId} ${event.title}」已收口，不能再移除关联文档；如需修改请先「重新打开」`,
        { closedAt: event.closedAt },
      );
    }
    const doc = loadGroupCache(scope, group);
    const rel = doc?.hot_relations.find((r) => r.text === name);
    if (!doc || !rel) {
      throw new GovernanceError('DOC_NOT_FOUND', `文档不存在：${group}/${name}`, { memberOf: null });
    }
    if (rel.eventId !== event.id) {
      throw new GovernanceError(
        'DOC_NOT_FOUND',
        `「${name}」不是事件 #${event.shortId} 的关联文档`,
        { memberOf: rel.eventId ?? null },
      );
    }

    const now = Date.now();
    /**
     * from 必须在改字段前算。
     *
     * ★ 解绑必须**同时清掉可见性指定**（REQ-20261207-001）：否则文档转成 wiki 后
     * `visibilityOverride='hidden'` 仍在 → 判据照旧返回 hidden → 留下一篇**永久搜不到**
     * 的孤儿文档，而界面上它显示为普通 wiki，用户无法解释也无法自愈。
     */
    const from = resolveVisibilityOfRelation(scope, rel).mode;

    delete rel.lifecycle;
    delete rel.eventId;
    delete rel.expiresAt;
    delete rel.ttlDays;
    delete rel.visibilityOverride;
    writeGroupCache(scope, group, doc);

    const applied = from === 'full'
      ? { pending: [] as IndexKind[] }
      : await applyVisibility({ scope, group, relation: name, from, to: 'full', now });

    const next: EventRecord = { ...event, updatedAt: now };
    writeEvent(scope, next);
    recordEventChange(scope, event.id, {
      kind: 'members',
      entries: [{ path: `member:${group}/${name}`, action: 'remove' }],
    });

    return {
      event: next,
      removed: { group, name },
      lifecycle: 'wiki',
      visibility: { mode: 'full' as const, dense: true as const, fts: true as const },
      pending: applied.pending,
    };
  });
}

export interface SetMemberVisibilityOutcome {
  event: EventRecord;
  doc: { group: string; name: string };
  /** 改档后的有效档位 */
  visibility: { mode: Visibility; source: 'override' | 'event-stage' | 'lifecycle' | 'fallback' };
  pending: IndexKind[];
  /** 摘除失败（文档仍可能被检索到）—— 调用方必须透出，不得静默 */
  visibilityFailed: Array<{ group: string; name: string; kind: IndexKind; error: string }>;
}

/**
 * 行内改档：给**已有成员**改可见性指定（REQ-20261207-001 · S-02 §3.2）。
 *
 * 与「解绑再绑定」的区别（为什么单独开一个入口）：
 *   · 解绑会把文档转成 wiki 并补索引，再绑定又摘一次 —— 两次档位切换 + **中间态可检索**；
 *   · 解绑会丢失 `eventId` 的连续性，且是用户可见的破坏性动作（可能被别处引用）。
 *
 * 已收口事件拒绝：收口后事件不可变是既有语义（`EVENT_CLOSED`），改档需要先「重新打开」。
 */
export async function setMemberVisibility(
  scope: string,
  eventRef: string,
  doc: MemberRef,
  choice: MemberVisibilityChoice,
): Promise<SetMemberVisibilityOutcome> {
  return withScopeWriteLock(scope, 'event-update', async () => {
    const event = mustFindEvent(scope, eventRef);
    if (isEventClosed(event) && !isChatEventBypassActive(scope, event.id)) {
      throw new GovernanceError(
        'EVENT_CLOSED',
        `事件「#${event.shortId} ${event.title}」已收口，不能再改文档可见性；如需修改请先「重新打开」`,
        { closedAt: event.closedAt },
      );
    }

    const cache = loadGroupCache(scope, doc.group);
    const rel = cache?.hot_relations.find((r) => r.text === doc.name);
    if (!cache || !rel) {
      throw new GovernanceError('DOC_NOT_FOUND', `文档不存在：${doc.group}/${doc.name}`, { memberOf: null });
    }
    if (rel.eventId !== event.id) {
      throw new GovernanceError(
        'DOC_NOT_FOUND',
        `「${doc.name}」不是事件 #${event.shortId} 的关联文档`,
        { memberOf: rel.eventId ?? null },
      );
    }

    const now = Date.now();
    // from 必须在改字段前算（改完再算会把自己算成新档位）
    const from = resolveVisibilityOfRelation(scope, rel).mode;
    const prevOverride = rel.visibilityOverride;

    const override = toVisibilityOverride(choice);
    if (override) rel.visibilityOverride = override;
    else delete rel.visibilityOverride;

    // ★ 必须落盘：`applyVisibility` 只读自己的分片快照，不回写 Relation。
    //   少了这一句，override 改动会在响应结束前丢失，而接口仍返回成功。
    writeGroupCache(scope, doc.group, cache);

    const to = resolveVisibilityOfRelation(scope, rel);
    const applied = from === to.mode
      ? { pending: [] as IndexKind[], failedDetails: [] as Array<{ kind: IndexKind; error: string }> }
      : await applyVisibility({ scope, group: doc.group, relation: doc.name, from, to: to.mode, now });

    const next: EventRecord = { ...event, updatedAt: now };
    writeEvent(scope, next);
    /* 无实际变化（档位与指定都没变）不记账：否则空操作会冲掉上一条真实变更 */
    if (from !== to.mode || prevOverride !== override) {
      recordEventChange(scope, event.id, {
        kind: 'members',
        entries: [{ path: `member:${doc.group}/${doc.name}`, action: 'update', detail: `可见性 ${from} → ${to.mode}` }],
      });
    }

    return {
      event: next,
      doc: { group: doc.group, name: doc.name },
      visibility: { mode: to.mode, source: to.source },
      pending: applied.pending,
      visibilityFailed: (applied.failedDetails ?? []).map((d) => ({
        group: doc.group,
        name: doc.name,
        kind: d.kind,
        error: d.error,
      })),
    };
  });
}
