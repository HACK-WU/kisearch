import { readAllEvents, isEventClosed, isEventTerminated } from '../events/store.js';
import { readMemories, writeMemories } from '../memory/store.js';
import { MEMORY_ERR_NOT_FOUND } from '../memory/constants.js';
import { buildResolver, createMemory, deleteMemory, searchMemoryHits } from '../memory/service.js';
import { normalizeSourceThreads, validateMemoryDraft, type MemoryAssociation, type MemoryDraft } from '../memory/model.js';
import { z } from 'zod';
import {
  type Actor,
  type AutoMemory,
  DAY,
  hash,
  id,
  type Item,
  type Link,
  owner,
  SCOPE_OWNER,
  permission,
  snapshot,
  snapshotReadonly,
  type State,
  type Thread,
  thread,
  threadByStoredId,
  type SessionHost,
  trace,
  transaction,
  wipe,
} from './store.js';
import { clearReady } from './batch.js';
import { computeExpiresAt, factKeyOf, readAnchorStore, resolveAnchorId, resolveNewMemoryPolicy } from '../memory/anchors.js';

export function events(scope: string) {
  return readAllEvents(scope)
    .filter((e) => e.scope === scope && !isEventClosed(e) && !isEventTerminated(e))
    .map(({ id, shortId, title }) => ({ id, shortId, title: title.slice(0, 160) }));
}
export function clean(text = '') {
  return text
    .replace(/<ki-context\b[^>]*>[\s\S]*?(?:<\/ki-context>|$)/gi, '')
    .replace(/\0/g, '')
    .replace(/(?:bearer\s+|sk-|ghp_|github_pat_)[\w.\-+/=]+/gi, '[redacted]')
    .replace(/(?:password|api[_-]?key|token|secret|密码|密钥)\s*[:=：]\s*\S+/gi, '[redacted]')
    .replace(/-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*/gi, '[redacted]')
    .trim()
    .slice(0, 8192);
}
export function bind(t: Thread, event: string, role: Link['role'], via: Link['via']) {
  if (via !== 'manual' && t.blocked.includes(event)) return false;
  if (t.links.some((l) => l.event === event && l.role === role && l.via === via)) return true;
  if (via === 'manual') t.blocked = t.blocked.filter((e) => e !== event);
  // 已是当前任务的关联：再追加/改记为旁支或参考为无操作（保持 task 角色，不切换主任务）
  if (role !== 'task' && t.task === event) return true;
  if (role === 'task' && t.task !== event) {
    for (const l of t.links) if (l.role === 'task') l.role = 'reference';
    t.task = event;
    clearReady(t, 'task-change');
    t.revision++;
  }
  const link = t.links.find((l) => l.event === event);
  if (!link) t.links.push({ event, seq: t.seq, role, via });
  else if (via === 'manual' || role === 'task') Object.assign(link, { role, via });
  trace(t, 'linked', { event, reason: via + ':' + role });
  return true;
}
export function authorized(db: State, a: Actor) {
  const g = permission(db, a);
  if (!g || !a.tokenId) throw Error('SESSION_NOT_AUTHORIZED');
  return g;
}
/** threadId 为 Hook 原始会话号；传了 host 按宿主存储键定位，缺省按 codex */
export function current(db: State, a: Actor, threadId: string, host?: SessionHost) {
  const t = thread(db, authorized(db, a), threadId, host ?? a.host ?? 'codex');
  if (!t) throw Error('UNKNOWN_THREAD');
  return t;
}
/** storedId 为存储键（非 codex 为 `host:rawId`），供 Job / Web 按存储键定位 */
export function currentByStoredId(db: State, a: Actor, storedId: string) {
  const t = threadByStoredId(db, authorized(db, a), storedId);
  if (!t) throw Error('UNKNOWN_THREAD');
  return t;
}
/** 该 token 在库内的授权：优先按 token 的授权，其次库级授权（Web 面按 scope 开启） */
function grantForToken(db: State, scope: string, tokenId: string) {
  const who = owner({ scope, tokenId, cwd: '' });
  const own = db.grants.find((g) => g.owner === who);
  if (own) return own;
  const scoped = db.scopeConsent;
  if (!scoped) return undefined;
  return {
    owner: SCOPE_OWNER,
    directory: scoped.directory,
    cwd: scoped.cwd,
    retain: scoped.retain,
    model: scoped.model,
    organize: scoped.organize,
    ...(scoped.project !== undefined ? { project: scoped.project } : {}),
    revision: scoped.revision,
  };
}
export async function linkThreads(
  scope: string,
  tokenId: string,
  eventId: string,
  threadIds: string[],
  role: Link['role'] = 'side',
  origin = false,
) {
  const ids = z.array(id).min(1).max(50).parse(threadIds);
  return transaction(scope, (db) => {
    const g = grantForToken(db, scope, tokenId);
    if (!g?.retain || !events(scope).some((e) => e.id === eventId)) return false;
    const threads = [...new Set(ids)].map((key) => threadByStoredId(db, g, key));
    if (threads.some((t) => !t || t.paused || (origin && t.blocked.includes(eventId)))) return false;
    for (const t of threads) if (t && !bind(t, eventId, role, origin ? 'mcp' : 'manual')) return false;
    return true;
  });
}
/** 库级关联（Web 面按 scope 使用，不带 token）：按 threadId 在库内定位已登记会话 */
export async function linkThreadsScope(
  scope: string,
  eventId: string,
  threadIds: string[],
  role: Link['role'] = 'side',
  origin = false,
) {
  const ids = z.array(id).min(1).max(50).parse(threadIds);
  return transaction(scope, (db) => {
    if (!db.scopeConsent?.retain) return false;
    if (!events(scope).some((e) => e.id === eventId)) return false;
    const revision = db.scopeConsent.revision;
    const threads = [...new Set(ids)].map((key) =>
      db.threads.find((t) => t.threadId === key && t.owner === SCOPE_OWNER && t.grant === revision));
    if (threads.some((t) => !t || t.paused || (origin && t.blocked.includes(eventId)))) return false;
    for (const t of threads) if (t && !bind(t, eventId, role, origin ? 'mcp' : 'manual')) return false;
    return true;
  });
}
/**
 * 库级解除（Web 面 / 本地 stdio MCP 按 scope 使用）：按 threadId 在库内定位会话并解除关联。
 * 只允许操作仍处于有效授权（scopeConsent 或历史 per-token grant）下的线程，避免混用模式下跨 owner 解绑。
 */
export async function unlinkThreadsScope(scope: string, eventId: string, threadIds?: string[]) {
  return transaction(scope, (db) => {
    const activeGrants = new Map<string, string>();
    if (db.scopeConsent) activeGrants.set(SCOPE_OWNER, db.scopeConsent.revision);
    for (const g of db.grants) activeGrants.set(g.owner, g.revision);
    if (!activeGrants.size) return 0;
    let count = 0;
    for (const t of db.threads) {
      if (activeGrants.get(t.owner) !== t.grant) continue;
      if (threadIds && !threadIds.includes(t.threadId)) continue;
      if (!t.links.some((l) => l.event === eventId)) continue;
      const wasTask = t.task === eventId;
      t.links = t.links.filter((l) => l.event !== eventId);
      if (!t.blocked.includes(eventId)) t.blocked.push(eventId);
      if (wasTask) {
        delete t.task;
        delete t.scene;
      }
      for (const r of t.turns) if (r.event === eventId) r.interrupted = true;
      t.revision++;
      clearReady(t, 'unlink');
      delete t.pendingScene;
      trace(t, 'unlink', { event: eventId });
      count++;
    }
    return count;
  });
}

/** 按 token 归属解除事件与会话的关联（事件侧批量操作；不需要 cwd，与 linkThreads 同口径）；无授权返回 null 以便与「无匹配」区分 */
export async function unlinkThreads(scope: string, tokenId: string, eventId: string, threadIds?: string[]): Promise<number | null> {
  return transaction(scope, (db) => {
    const g = grantForToken(db, scope, tokenId);
    if (!g) return null;
    let count = 0;
    for (const t of db.threads) {
      if (t.owner !== g.owner || t.grant !== g.revision) continue;
      if (threadIds && !threadIds.includes(t.threadId)) continue;
      if (!t.links.some((l) => l.event === eventId)) continue;
      const wasTask = t.task === eventId;
      t.links = t.links.filter((l) => l.event !== eventId);
      if (!t.blocked.includes(eventId)) t.blocked.push(eventId);
      if (wasTask) {
        delete t.task;
        delete t.scene;
      }
      for (const r of t.turns) if (r.event === eventId) r.interrupted = true;
      t.revision++;
      clearReady(t, 'unlink');
      delete t.pendingScene;
      trace(t, 'unlink', { event: eventId });
      count++;
    }
    return count;
  });
}

/**
 * 事件删除时清理会话关联（REQ-20261228-001 · 需求 §3.0 / §5.4）：
 * 只摘链接、任务指向与该事件线索；已采纳转正式的保留，任务限定自动记忆停用不跨任务使用。
 */
export async function purgeEventLinks(scope: string, eventId: string) {
  let db: State;
  try {
    db = snapshot(scope);
  } catch {
    return 0;
  }
  const touched = db.threads.some(
    (t) => t.task === eventId || t.links.some((l) => l.event === eventId) || t.history.some((h) => h.event === eventId),
  ) || db.memories.some((m) => m.event === eventId && (m.state === 'active' || m.state === 'review'));
  if (!touched) return 0;
  return transaction(scope, (d) => {
    let count = 0;
    for (const t of d.threads) {
      let changed = false;
      if (t.task === eventId) {
        delete t.task;
        changed = true;
      }
      const beforeLinks = t.links.length;
      t.links = t.links.filter((l) => l.event !== eventId);
      if (t.links.length !== beforeLinks) changed = true;
      // trace() 默认把每条记录的 event 记为当时的 t.task：不能按 event 整条删除（会把线程其余时间线清空）。
      // 仅移除直接描述该事件关联的 linked/unlink 记录，其余记录清掉 event 归属即可。
      const beforeHistory = t.history.length;
      t.history = t.history.filter(
        (h) => !(h.event === eventId && (h.kind === 'linked' || h.kind === 'unlink')),
      );
      if (t.history.length !== beforeHistory) changed = true;
      for (const h of t.history) {
        if (h.event !== eventId) continue;
        delete h.event;
        changed = true;
      }
      for (const r of t.turns) {
        if (r.event !== eventId) continue;
        r.interrupted = true;
        delete r.prompt;
        delete r.reply;
        delete r.event;
        changed = true;
      }
      if (changed) {
        t.revision++;
        t.updatedAt = Date.now();
        clearReady(t, 'event-purge');
        delete t.pendingScene;
        count++;
      }
    }
    for (const m of d.memories) {
      if (m.event === eventId && (m.state === 'active' || m.state === 'review')) {
        m.state = 'disabled';
        m.version++;
        m.updatedAt = Date.now();
        count++;
      }
    }
    return count;
  });
}

type ControlAction =
  | { kind: 'pause' | 'resume' | 'delete'; disableDerived?: boolean }
  | { kind: 'unlink'; event: string }
  | { kind: 'correct'; goal: string; anchors: string[] };

function applyControl(db: State, t: Thread, action: ControlAction, expectedRevision?: number) {
  if (expectedRevision !== undefined && t.revision !== expectedRevision) {
    throw Error('THREAD_CONFLICT');
  }
  t.revision++;
  t.updatedAt = Date.now();
  clearReady(t, 'control-' + action.kind);
  delete t.pendingScene;
  switch (action.kind) {
    case 'delete':
      if (action.disableDerived)
        for (const m of db.memories)
          if (m.owner === t.owner && m.thread === t.threadId && ['active', 'review'].includes(m.state)) {
            m.state = 'disabled';
            m.version++;
          }
      db.threads = db.threads.filter((x) => x !== t);
      return t.revision;
    case 'pause':
      t.paused = true;
      wipe(t);
      break;
    case 'resume':
      t.paused = false;
      break;
    case 'unlink': {
      const wasTask = t.task === action.event;
      t.links = t.links.filter((l) => l.event !== action.event);
      if (!t.blocked.includes(action.event)) t.blocked.push(action.event);
      if (wasTask) {
        delete t.task;
        delete t.scene;
      }
      for (const r of t.turns) if (r.event === action.event) r.interrupted = true;
      break;
    }
    case 'correct':
      t.scene = {
        goal: clean(action.goal).slice(0, 300),
        anchors: action.anchors.slice(0, 3).map((v) => clean(v).slice(0, 80)),
        evidence: '人工更正',
        change: 'changed',
        stage: '人工更正',
        review: false,
        eventIds: [],
      };
      break;
  }
  trace(t, action.kind, { scene: t.scene });
  return t.revision;
}

export function control(a: Actor, threadId: string, action: ControlAction, expectedRevision?: number) {
  return transaction(a.scope, (db) => applyControl(db, current(db, a, threadId), action, expectedRevision));
}

/** 库级控制（Web 面按 scope 使用，不带 token）：按 threadId 在库内定位会话 */
export function controlScope(scope: string, threadId: string, action: ControlAction, expectedRevision?: number) {
  return transaction(scope, (db) => {
    const t = db.threads.find((x) => x.threadId === threadId);
    if (!t) throw Error('UNKNOWN_THREAD');
    return applyControl(db, t, action, expectedRevision);
  });
}
// Private history excludes raw prompts and assistant replies even for the owner.
function threadView(
  t: Thread,
  cwd: string | null,
  titles: Map<string, string>,
  event?: string,
) {
  const now = Date.now();
  const turns = new Map(t.turns.map(r => [r.seq, r]));
  const completed = new Set(t.history.flatMap(h => h.kind === 'organized' ? h.batch?.turns ?? [] : []));
  function retryStatus(h: Thread['history'][number]) {
    const batch = h.retry!.turns;
    if (batch.every(seq => turns.get(seq)?.done || completed.has(seq))) return 'processed' as const;
    const cursor = t.organizeBackoff?.[h.event ?? ''];
    if (!cursor || cursor.nextAt !== h.retry!.nextAt || cursor.failures !== h.retry!.failures ||
      !batch.every(seq => {
        const r = turns.get(seq);
        return r && !r.interrupted && !r.done && r.event === h.event && r.time > now - DAY &&
          seq <= t.until && r.prompt && r.reply;
      })) return 'historical' as const;
    if (cursor.manualOnly) return 'manual' as const;
    return cursor.nextAt > now ? 'pending' as const : 'due' as const;
  }
  const link = event ? t.links.find((l) => l.event === event) : undefined;
  // 该事件关联的一段时间：[link.seq, 下一个其他关联的 seq)（防止把之后其他事件的 trace 也纳入）
  const nextLinkSeq = link
    ? Math.min(
        ...t.links.filter((l) => l !== link && l.seq > link.seq).map((l) => l.seq),
        Number.POSITIVE_INFINITY,
      )
    : Number.POSITIVE_INFINITY;
  const updatedAt = t.updatedAt ?? Math.max(0, ...t.turns.map((r) => r.time), ...t.history.map((h) => h.time));
  const taskTitle = t.task ? titles.get(t.task) : undefined;
  return {
    threadId: t.threadId,
    host: t.host ?? 'codex',
    /** 会话名：任务事件标题 → 场景目标 → 线程 id */
    name: (taskTitle || t.scene?.goal || t.threadId).slice(0, 120),
    paused: !!t.paused,
    ended: !!t.ended,
    revision: t.revision,
    updatedAt,
    workspace: cwd,
    links: t.links.filter((l) => !event || l.event === event),
    scene: t.scene ?? null,
    turns: t.turns.map((r) => ({
      seq: r.seq,
      time: r.time,
      ...(r.event ? { event: r.event } : {}),
      ...(r.interrupted ? { interrupted: true } : {}),
      ...(r.done ? { done: true } : {}),
    })),
    history: t.history
      .filter(
        (h) =>
          h.time > Date.now() - 7 * DAY
          // 侧挂事件的注入记录 event 仍是主任务 id；按 link 起点纳入该事件的轮次区间
          && (!event || h.event === event || (link !== undefined && h.seq >= link.seq && h.seq < nextLinkSeq)),
      )
      .map((h) => {
        const retry = h.retry
          ? {
              ...h.retry,
              status: retryStatus(h),
            }
          : undefined;
        if (!event) {
          return retry ? { ...h, retry } : h;
        }
        return {
          kind: h.kind, seq: h.seq, time: h.time,
          ...(h.refs ? { refs: h.refs } : {}),
          ...(h.reason ? { reason: h.reason } : {}),
          ...(h.detail ? { detail: h.detail } : {}),
          ...(h.request ? { request: h.request } : {}),
          ...(retry ? { retry } : {}),
        };
      })
  };
}
function eventTitles(scope: string) {
  return new Map(
    readAllEvents(scope)
      .filter((e) => e.scope === scope)
      .map((e) => [e.id, e.title] as const),
  );
}
export function history(a: Actor, event?: string) {
  const db = snapshot(a.scope),
    g = authorized(db, a);
  if (!g.retain) return [];
  const titles = eventTitles(a.scope);
  return db.threads
    .filter(
      (t) =>
        t.owner === g.owner && t.grant === g.revision && (!event || t.links.some((l) => l.event === event)),
    )
    .map((t) => threadView(t, g.cwd ?? null, titles, event));
}
/** 库级会话列表（Web 面按 scope 使用，不带 token）：汇总库内全部会话线程 */
export function historyScope(scope: string, event?: string) {
  const db = snapshot(scope);
  const titles = eventTitles(scope);
  const cwdByGrant = new Map<string, string>();
  for (const g of db.grants) if (g.cwd) cwdByGrant.set(`${g.owner}|${g.revision}`, g.cwd);
  if (db.scopeConsent) cwdByGrant.set(`${SCOPE_OWNER}|${db.scopeConsent.revision}`, db.scopeConsent.cwd);
  return db.threads
    .filter((t) => !event || t.links.some((l) => l.event === event))
    .map((t) => threadView(t, cwdByGrant.get(`${t.owner}|${t.grant}`) ?? null, titles, event));
}
/** 自动记忆的来源会话集合：sourceThreads 优先，旧数据回退 thread；空数组 = 来源缺失 */
export function memorySources(m: Pick<AutoMemory, 'thread' | 'sourceThreads'>): string[] {
  const list = m.sourceThreads && m.sourceThreads.length ? m.sourceThreads : (m.thread ? [m.thread] : []);
  return normalizeSourceThreads(list);
}

/** 正式记忆的有效来源会话集合（自动记忆转永久的旧记录可能未写 sourceThreads，按 source 反查关联自动记忆） */
function formalSources(r: { source: string; sourceThreads?: string[] }, db: State): string[] {
  const own = normalizeSourceThreads(r.sourceThreads);
  if (own.length) return own;
  if (r.source?.startsWith('session-memory:')) {
    const autoId = r.source.slice('session-memory:'.length);
    const auto = db.memories.find((m) => m.id === autoId);
    if (auto) return memorySources(auto);
  }
  return [];
}

export function isSourceExcluded(m: Pick<AutoMemory, 'thread' | 'sourceThreads'>, threadId: string | undefined): boolean {
  if (!threadId) return false;
  return memorySources(m).includes(threadId);
}

export function usable(m: AutoMemory, task?: string) {
  return m.state === 'active' && (m.expiresAt === null || m.expiresAt > Date.now()) && (!m.event || m.event === task);
}
function automaticView(
  m: AutoMemory,
  resolver: (group: string, relation: string) => boolean,
  withPrivate: boolean,
) {
  const { owner: _o, thread, turns, ...rest } = m;
  const associations = (m.associations ?? []).map((x) => ({
    ...x,
    resolved: x.type === 'wiki' ? resolver(x.target.group, x.target.relation) : true,
  }));
  return {
    ...rest,
    keywords: m.keywords ?? [],
    updatedAt: m.updatedAt ?? m.created,
    associations,
    unresolved: associations.filter((x) => !x.resolved).length,
    expired: m.expiresAt !== null && m.expiresAt <= Date.now(),
    ...(withPrivate ? { thread, turns } : {}),
  };
}
export function listAutomatic(a: Actor, event?: string) {
  const db = snapshot(a.scope),
    g = authorized(db, a);
  const resolver = buildResolver(a.scope);
  return db.memories
    .filter((m) => (!event || m.event === event) && (m.owner === g.owner || usable(m, m.event)))
    .map((m) => automaticView(m, resolver, m.owner === g.owner));
}
/** 库级自动记忆列表（Web 面按 scope 使用）：全部会话的自动记忆（同库共享），带会话来源 */
export function listAutomaticScope(scope: string, event?: string) {
  const db = snapshot(scope);
  const resolver = buildResolver(scope);
  return db.memories
    .filter((m) => !event || m.event === event)
    .map((m) => automaticView(m, resolver, true));
}
export type Action =
  | { kind: 'adopt' | 'disable' | 'approve' | 'delete' }
  | { kind: 'extend'; days: number }
  | {
      kind: 'edit';
      title?: string;
      anchor?: string;
      body?: string;
      condition?: string;
      keywords?: string[];
      associations?: MemoryAssociation[];
    };
async function applyManage(
  scope: string,
  db: State,
  m: AutoMemory,
  action: Action,
  expectedVersion?: number,
) {
  if (expectedVersion !== undefined && m.version !== expectedVersion) throw Error('MEMORY_CONFLICT');
  if (action.kind === 'delete') {
    // 未采纳的自动条目直接移除；已采纳转正式的由事务提交后再走 deleteMemory（避免正式记忆先删、状态写盘失败留悬挂指针）
    const permanentId = m.state === 'adopted' ? m.permanentId : undefined;
    db.memories = db.memories.filter((v) => v !== m);
    return permanentId;
  }
  if (action.kind === 'adopt' && m.permanentId) return m.permanentId;
  if (m.state === 'superseded' || m.state === 'adopted') throw Error('IMMUTABLE_MEMORY');
  switch (action.kind) {
    case 'disable':
      m.state = 'disabled';
      break;
    case 'extend':
      if (m.state !== 'active' || m.expiresAt === null || m.expiresAt <= Date.now()) throw Error('INACTIVE_MEMORY');
      m.expiresAt += DAY * z.number().int().min(1).max(365).parse(action.days);
      break;
    case 'approve': {
      // 允许确认「待确认」、重激活已停用 / 已过期的生效项，以及事件重开后归档来源为 review 的记录；
      // 待归类须先归类、active 来源归档不自动恢复；所属事件必须仍开放（Q61）。
      const confirmable = m.state === 'review' || m.state === 'active' || m.state === 'disabled'
        || (m.state === 'archived' && m.archivedFrom === 'review');
      if (!confirmable) throw Error('INACTIVE_MEMORY');
      if (m.event && !events(scope).some((e) => e.id === m.event)) throw Error('INACTIVE_MEMORY');
      const now = Date.now();
      const { policy, snapshot: policySnap } = resolveNewMemoryPolicy(scope, { event: m.event, anchor: m.anchor });
      m.state = 'active';
      delete m.archivedFrom;
      m.firstEffectiveAt = now;
      m.policySnapshot = policySnap;
      m.expiresAt = computeExpiresAt(now, policy, m.hardDeadline ?? null);
      m.factKey = factKeyOf(resolveAnchorId(readAnchorStore(scope), m), m.condition, m.body);
      break;
    }
    case 'edit': {
      const draft: MemoryDraft = {
        title: action.title ?? m.title,
        anchor: action.anchor ?? m.anchor,
        content: action.body ?? m.body,
        keywords: action.keywords ?? m.keywords ?? [],
        associations: action.associations ?? m.associations ?? [],
      };
      const v = validateMemoryDraft(draft);
      if (!v.ok) throw Error('INVALID_MEMORY');
      const body = clean(v.normalized.content);
      if (!body || body.length > 1200) throw Error('INVALID_MEMORY');
      const condition = action.condition === undefined ? m.condition : clean(action.condition);
      if (!condition || condition.length > 300) throw Error('INVALID_MEMORY');
      if (v.normalized.anchor !== m.anchor) delete m.anchorId;
      m.title = v.normalized.title;
      m.anchor = v.normalized.anchor;
      m.body = body;
      m.condition = condition;
      m.keywords = v.normalized.keywords;
      m.associations = v.normalized.associations;
      // Q40：编辑后刷新规范化事实键（否则后续去重引用旧内容）
      m.factKey = factKeyOf(resolveAnchorId(readAnchorStore(scope), m), m.condition, m.body);
      break;
    }
    case 'adopt': {
      if (!usable(m, m.event)) throw Error('INACTIVE_MEMORY');
      // Recover a previous successful creation if the process stopped before saving the adoption marker.
      const via = 'session-memory:' + m.id;
      const existing = readMemories(scope).find((r) => r.source === via);
      const record =
        existing ??
        (await createMemory(
          scope,
          {
            title: m.title,
            anchor: m.anchor,
            content: m.condition + '\n' + m.body,
            keywords: m.keywords ?? [],
            associations: m.associations ?? [],
          },
          { via, sourceThreads: memorySources(m) },
        ));
      if (!record.sourceThreads?.length && memorySources(m).length) {
        // 兼容历史 adopt 记录：补写来源会话集合
        const records = readMemories(scope);
        const target = records.find((r) => r.id === record.id);
        if (target) {
          target.sourceThreads = memorySources(m);
          writeMemories(scope, records);
        }
      }
      m.permanentId = record.id;
      m.state = 'adopted';
      break;
    }
  }
  m.version++;
  m.updatedAt = Date.now();
  return m.permanentId;
}
/** 已采纳转正式记忆的删除放到会话事务提交之后（进回收站可恢复；并发已被删则忽略） */
async function deleteAdoptedFormal(scope: string, permanentId: string) {
  try {
    await deleteMemory(scope, permanentId, { actor: '会话记忆', via: 'session-memory' });
  } catch (err) {
    if ((err as { code?: string }).code !== MEMORY_ERR_NOT_FOUND) throw err;
  }
}
export function manage(a: Actor, key: string, action: Action, expectedVersion?: number) {
  return transaction(a.scope, async (db) => {
    const g = authorized(db, a);
    const m = db.memories.find((v) => v.id === key && v.owner === g.owner);
    if (!m) throw Error('UNKNOWN_MEMORY');
    return applyManage(a.scope, db, m, action, expectedVersion);
  }).then(async (permanentId) => {
    if (action.kind === 'delete' && permanentId) await deleteAdoptedFormal(a.scope, permanentId);
    return permanentId;
  });
}
/** 库级自动记忆管理（Web 面按 scope 使用，不带 token，按记忆 id 定位） */
export function manageScope(scope: string, key: string, action: Action, expectedVersion?: number) {
  return transaction(scope, async (db) => {
    const m = db.memories.find((v) => v.id === key);
    if (!m) throw Error('UNKNOWN_MEMORY');
    return applyManage(scope, db, m, action, expectedVersion);
  }).then(async (permanentId) => {
    if (action.kind === 'delete' && permanentId) await deleteAdoptedFormal(scope, permanentId);
    return permanentId;
  });
}
function relevant(query: string, text: string) {
  const q = query.toLowerCase(),
    s = text.toLowerCase();
  return (q.match(/[\p{Script=Han}]{2,}|[a-z0-9_-]{2,}/gu) ?? []).some((w) => {
    if (s.includes(w)) return true;
    if (!/\p{Script=Han}/u.test(w)) return false;
    for (let i = 1; i < w.length; i++) if (s.includes(w.slice(i - 1, i + 1))) return true;
    return false;
  });
}
export async function search(scope: string, q: string) {
  const hits = await searchMemoryHits(scope, q, { mode: 'fulltext', limit: 15 });
  return hits.items.map((h) => h.relationKey);
}
export function catalog(scope: string, db: State, task?: string, excludeThread?: string) {
  const open = events(scope),
    effective = open.some((e) => e.id === task) ? task : undefined;
  const items = new Map<string, Item & { relation?: string; event?: string; updatedAt: number; source: string }>();
  for (const m of db.memories) {
    if (!usable(m, effective)) continue;
    const sources = memorySources(m);
    // 来源缺失（无任何可信来源）：只允许授权主动查阅，不参与自动投递
    if (!sources.length) continue;
    // 来源会话永不自动回推（#28）：接收方属于来源集合（含合并后的多来源）即排除
    if (excludeThread && isSourceExcluded(m, excludeThread)) continue;
    const key = hash(m.id, m.version);
    items.set(key, {
      key,
      text: clean('【' + m.anchor + '】' + m.condition + '：' + m.body).slice(0, 1600),
      ...(m.expiresAt !== null ? { expiresAt: m.expiresAt } : {}),
      updatedAt: m.updatedAt ?? m.created, source: 'automatic',
      event: m.event,
      ref: { id: m.id, title: m.title },
    });
  }
  for (const r of readMemories(scope)) {
    // 自动记忆转永久后仍保留来源限制：命中来源会话时不自动回推（兼容未写 sourceThreads 的旧 adopt 记录）
    const fs = formalSources(r, db);
    if (excludeThread && fs.includes(excludeThread)) continue;
    const key = hash(r.id, r.updatedAt, r.content);
    items.set(key, {
      key,
      text: clean('【' + r.anchor + '】' + r.title + '：' + r.content).slice(0, 1600),
      updatedAt: r.updatedAt, source: 'manual',
      relation: r.relationKey,
      ref: { id: r.id, title: r.title },
    });
  }
  return items;
}
export function autoTerms(query: string): string[] {
  return query.toLowerCase().match(/[\p{Script=Han}]{2,}|[a-z0-9_-]{2,}/gu) ?? [];
}

export function autoScore(terms: string[], text: string): number {
  let raw = 0;
  for (const term of terms) {
    if (text.includes(term)) {
      raw += 2;
      continue;
    }
    if (/\p{Script=Han}/u.test(term) && term.length > 2) {
      let hits = 0;
      for (let i = 1; i < term.length; i++) {
        if (text.includes(term.slice(i - 1, i + 1))) hits++;
      }
      const ratio = hits / (term.length - 1);
      if (ratio >= 0.5) raw += ratio;
    }
  }
  return raw > 0 ? Math.min(0.99, raw / (terms.length * 2)) : 0;
}

export interface AutomaticSearchHit {
  title: string;
  anchor: string;
  content: string;
  score: number;
  expiresAt?: number;
  event?: string;
}

/**
 * 普通检索（ki_search）对自动记忆的只读合并（2026-12-29 用户拍板：写入即可搜）。
 * - 只读 `snapshot`，不写正式记忆库/索引、不动使用计数（冷热由调用方跳过）；
 * - 按服务端时间硬过滤过期与未生效（仅 active）；事件限定条目标注 event，不在此处做任务过滤
 *   （普通检索没有任务上下文；Hook 侧仍由 catalog/usable 按 task 过滤）。
 */
export function searchAutomaticMemories(
  scope: string,
  query: string,
  opts: { limit?: number; threshold?: number } = {},
): { items: AutomaticSearchHit[]; total: number } {
  const terms = autoTerms(query.trim());
  if (!terms.length) return { items: [], total: 0 };
  const db: State = snapshotReadonly(scope);
  const now = Date.now();
  // 事件 #28（T04）：普通语义 / 全文检索只返回仍开放事件下的生效记忆；关闭 / 终止 / 删除事件的记忆立即排除
  // （不依赖状态文件缓存刷新；事件目录每次读取）。
  const openEvents = new Set(
    readAllEvents(scope)
      .filter((e) => e.scope === scope && !isEventClosed(e) && !isEventTerminated(e))
      .map((e) => e.id),
  );
  const scored: AutomaticSearchHit[] = [];
  for (const m of db.memories) {
    if (m.state !== 'active' || (m.expiresAt !== null && m.expiresAt <= now)) continue;
    if (m.event && !openEvents.has(m.event)) continue;
    const text = `${m.anchor} ${m.title} ${m.condition} ${m.body} ${(m.keywords ?? []).join(' ')}`.toLowerCase();
    const score = autoScore(terms, text);
    if (score <= 0) continue;
    if (opts.threshold !== undefined && score < opts.threshold) continue;
    scored.push({
      title: m.title,
      anchor: m.anchor,
      content: `${m.condition}\n${m.body}`.trim(),
      score,
      ...(m.expiresAt !== null ? { expiresAt: m.expiresAt } : {}),
      ...(m.event ? { event: m.event } : {}),
    });
  }
  scored.sort((a, b) => b.score - a.score || (b.expiresAt ?? Infinity) - (a.expiresAt ?? Infinity) || a.title.localeCompare(b.title, 'zh-CN'));
  const limit = Math.max(1, Math.min(50, Math.floor(opts.limit ?? 10)));
  return { items: scored.slice(0, limit), total: scored.length };
}

export function candidates(all: ReturnType<typeof catalog>, q: string, ranked: string[], resume = false) {
  const values = [...all.values()];
  const exact = ranked.flatMap((k) => values.filter((v) => v.relation === k));
  const other = values.filter((v) => (resume && v.event) || (q && relevant(q, v.text)));
  return [...new Set([...exact, ...other])].slice(0, 20);
}
