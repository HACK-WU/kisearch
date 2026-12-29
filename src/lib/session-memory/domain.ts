import { readAllEvents, isEventClosed, isEventTerminated } from '../events/store.js';
import { readMemories } from '../memory/store.js';
import { createMemory, searchMemoryHits } from '../memory/service.js';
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
  permission,
  snapshot,
  type State,
  type Thread,
  thread,
  trace,
  transaction,
  wipe,
} from './store.js';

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
  if (role === 'task' && t.task !== event) {
    for (const l of t.links) if (l.role === 'task') l.role = 'reference';
    t.task = event;
    t.ready = [];
    t.revision++;
  }
  const link = t.links.find((l) => l.event === event);
  if (!link) t.links.push({ event, seq: t.seq, role, via });
  else if (via === 'manual' || role === 'task') Object.assign(link, { role, via });
  if (role !== 'task' && via === 'manual' && t.task === event) {
    delete t.task;
    t.revision++;
    t.ready = [];
  }
  trace(t, 'linked', { event, reason: via + ':' + role });
  return true;
}
export function authorized(db: State, a: Actor) {
  const g = permission(db, a);
  if (!g || !a.tokenId) throw Error('SESSION_NOT_AUTHORIZED');
  return g;
}
export function current(db: State, a: Actor, threadId: string) {
  const t = thread(db, authorized(db, a), threadId);
  if (!t) throw Error('UNKNOWN_THREAD');
  return t;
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
    const who = owner({ scope, tokenId, cwd: '' }),
      g = db.grants.find((g) => g.owner === who);
    if (!g?.retain || !events(scope).some((e) => e.id === eventId)) return false;
    const threads = [...new Set(ids)].map((key) => thread(db, g, key));
    if (threads.some((t) => !t || t.paused || (origin && t.blocked.includes(eventId)))) return false;
    for (const t of threads) if (t && !bind(t, eventId, role, origin ? 'mcp' : 'manual')) return false;
    return true;
  });
}
export function control(
  a: Actor,
  threadId: string,
  action:
    | { kind: 'pause' | 'resume' | 'delete'; disableDerived?: boolean }
    | { kind: 'unlink'; event: string }
    | { kind: 'correct'; goal: string; anchors: string[] },
) {
  return transaction(a.scope, (db) => {
    const t = current(db, a, threadId);
    t.revision++;
    t.ready = [];
    delete t.pendingScene;
    switch (action.kind) {
      case 'delete':
        if (action.disableDerived)
          for (const m of db.memories)
            if (m.owner === t.owner && m.thread === threadId && ['active', 'review'].includes(m.state)) {
              m.state = 'disabled';
              m.version++;
            }
        db.threads = db.threads.filter((x) => x !== t);
        return;
      case 'pause':
        t.paused = true;
        wipe(t);
        break;
      case 'resume':
        t.paused = false;
        break;
      case 'unlink':
        t.links = t.links.filter((l) => l.event !== action.event);
        if (!t.blocked.includes(action.event)) t.blocked.push(action.event);
        if (t.task === action.event) delete t.task;
        for (const r of t.turns) if (r.event === action.event) r.interrupted = true;
        delete t.scene;
        break;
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
  });
}
// Private history excludes raw prompts and assistant replies even for the owner.
export function history(a: Actor, event?: string) {
  const db = snapshot(a.scope),
    g = authorized(db, a);
  if (!g.retain) return [];
  return db.threads
    .filter(
      (t) =>
        t.owner === g.owner && t.grant === g.revision && (!event || t.links.some((l) => l.event === event)),
    )
    .map((t) => ({
      threadId: t.threadId,
      paused: !!t.paused,
      links: t.links.filter((l) => !event || l.event === event),
      scene: event ? undefined : t.scene,
      history: t.history
        .filter((h) => h.time > Date.now() - 7 * DAY && (!event || h.event === event))
        .map((h) => (event ? { kind: h.kind, seq: h.seq, time: h.time } : h)),
    }));
}
export function usable(m: AutoMemory, task?: string) {
  return m.state === 'active' && m.expiresAt > Date.now() && (!m.event || m.event === task);
}
export function listAutomatic(a: Actor, event?: string) {
  const db = snapshot(a.scope),
    g = authorized(db, a);
  return db.memories
    .filter((m) => (!event || m.event === event) && (m.owner === g.owner || usable(m, m.event)))
    .map((m) => {
      const { owner, thread, turns, ...rest } = m;
      return { ...rest, expired: m.expiresAt <= Date.now(), ...(owner === g.owner ? { thread, turns } : {}) };
    });
}
export type Action =
  | { kind: 'adopt' | 'disable' | 'approve' }
  | { kind: 'extend'; days: number }
  | { kind: 'edit'; body: string; condition: string };
export function manage(a: Actor, key: string, action: Action) {
  return transaction(a.scope, async (db) => {
    const g = authorized(db, a);
    const m = db.memories.find((v) => v.id === key && v.owner === g.owner);
    if (!m) throw Error('UNKNOWN_MEMORY');
    if (action.kind === 'adopt' && m.permanentId) return m.permanentId;
    if (m.state === 'superseded' || m.state === 'adopted') throw Error('IMMUTABLE_MEMORY');
    switch (action.kind) {
      case 'disable':
        m.state = 'disabled';
        break;
      case 'extend':
        if (m.state !== 'active' || m.expiresAt <= Date.now()) throw Error('INACTIVE_MEMORY');
        m.expiresAt += DAY * z.number().int().min(1).max(365).parse(action.days);
        break;
      case 'approve':
        m.state = 'active';
        m.expiresAt = Date.now() + 7 * DAY;
        break;
      case 'edit':
        m.body = z.string().min(1).max(1200).parse(clean(action.body));
        m.condition = z.string().min(1).max(300).parse(clean(action.condition));
        break;
      case 'adopt': {
        if (!usable(m, m.event)) throw Error('INACTIVE_MEMORY');
        // Recover a previous successful creation if the process stopped before saving the adoption marker.
        const via = 'session-memory:' + m.id;
        const existing = readMemories(a.scope).find((r) => r.source === via);
        const record =
          existing ??
          (await createMemory(
            a.scope,
            {
              title: m.title,
              anchor: m.anchor,
              content: m.condition + '\n' + m.body,
              keywords: [],
              associations: [],
            },
            { via },
          ));
        m.permanentId = record.id;
        m.state = 'adopted';
        break;
      }
    }
    m.version++;
    return m.permanentId;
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
export function catalog(scope: string, db: State, task?: string) {
  const open = events(scope),
    effective = open.some((e) => e.id === task) ? task : undefined;
  const items = new Map<string, Item & { relation?: string; event?: string }>();
  for (const m of db.memories) {
    if (!usable(m, effective)) continue;
    const key = hash(m.id, m.version);
    items.set(key, {
      key,
      text: clean('【' + m.anchor + '】' + m.condition + '：' + m.body).slice(0, 1600),
      expiresAt: m.expiresAt,
      event: m.event,
    });
  }
  for (const r of readMemories(scope)) {
    const key = hash(r.id, r.updatedAt, r.content);
    items.set(key, {
      key,
      text: clean('【' + r.anchor + '】' + r.title + '：' + r.content).slice(0, 1600),
      relation: r.relationKey,
    });
  }
  return items;
}
export function candidates(all: ReturnType<typeof catalog>, q: string, ranked: string[], resume = false) {
  const values = [...all.values()];
  const exact = ranked.flatMap((k) => values.filter((v) => v.relation === k));
  const other = values.filter((v) => (resume && v.event) || (q && relevant(q, v.text)));
  return [...new Set([...exact, ...other])].slice(0, 20);
}
