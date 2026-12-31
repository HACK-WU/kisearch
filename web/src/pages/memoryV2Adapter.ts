/**
 * memoryV2Adapter.ts —— MemoryPageV2 的真实接口 → 页面视图模型 映射
 *
 * 只做数据转换（不改布局 / 样式）：
 *   · 手动记忆（MemoryListView）与自动记忆（session-memory 后端）→ Mem2Row
 *   · 会话（session-memory threads）→ Mem2Session（trace 的 hash key 按 refs 换回记忆 id）
 *   · 事件（governance events）→ Mem2Event；事件片段 / 旁支片段从会话 links 派生
 */

import type { EventView } from '@/api/governanceApi';
import type { AutoMemoryApiItem, ThreadApiItem } from '@/api/sessionMemoryAdminApi';
import type { MemoryAssociation, MemoryDraft, MemoryListView } from '@/lib/memoryModel';
import {
  buildMem2Rows,
  type Mem2AutoMemory,
  type Mem2Event,
  type Mem2Fragment,
  type Mem2Row,
  type Mem2Session,
  type Mem2SideFragment,
  type Mem2Trace,
  type Mem2WikiLink,
} from './memoryV2Model';

type AssocLike = {
  target: { scope?: string; group: string; relation: string };
  resolved?: boolean;
};

function wikiLinksOf(associations: readonly AssocLike[], scope: string): Mem2WikiLink[] {
  return associations.map((a) => ({
    scope: a.target.scope ?? scope,
    group: a.target.group,
    relation: a.target.relation,
    resolved: a.resolved !== false,
  }));
}

export function eventsFromApi(events: readonly EventView[]): Mem2Event[] {
  return events.map((e) => ({ id: e.id, shortId: e.shortId, title: e.title }));
}

export function rowsFromApi(
  manuals: readonly MemoryListView[],
  autos: readonly AutoMemoryApiItem[],
  scope: string,
  now: number,
): Mem2Row[] {
  const manualRows = buildMem2Rows(manuals, [], now).map((row) => {
    const src = manuals.find((m) => m.id === row.id);
    if (!src) return row;
    return { ...row, scope: src.scope || scope, wiki: wikiLinksOf(src.associations, scope) };
  });
  const autoModels: Mem2AutoMemory[] = autos.map((m) => ({
    id: m.id,
    owner: '',
    thread: m.thread ?? '',
    turns: m.turns ?? [],
    ...(m.event ? { event: m.event } : {}),
    title: m.title,
    anchor: m.anchor,
    body: m.body,
    condition: m.condition,
    version: m.version,
    created: m.created,
    ...(m.updatedAt !== undefined ? { updatedAt: m.updatedAt } : {}),
    expiresAt: m.expiresAt,
    state: m.state,
    expired: m.expired,
    keywords: m.keywords ?? [],
    // 自动记忆不参与正式记忆冷热体系（按约定显示为未使用，不染色）
    heat: 'unused',
    wiki: wikiLinksOf(m.associations ?? [], scope),
    ...(m.replaces ? { replaces: m.replaces } : {}),
    ...(m.permanentId ? { permanentId: m.permanentId } : {}),
  }));
  const autoRows = buildMem2Rows([], autoModels, now).map((row) => ({ ...row, scope }));
  return [...manualRows, ...autoRows];
}

export function sessionFromApi(t: ThreadApiItem, now: number): Mem2Session {
  const refMap = new Map<string, string>();
  for (const h of t.history) {
    for (const r of h.refs ?? []) {
      if (r.id) refMap.set(r.key, r.id);
    }
  }
  const history: Mem2Trace[] = t.history.map((h) => ({
    time: h.time,
    kind: h.kind,
    ...(h.batch ? { batch: h.batch } : {}),
    ...(h.summary ? { summary: h.summary } : {}),
    ...(h.bytes !== undefined ? { bytes: h.bytes } : {}),
    ...(h.remaining !== undefined ? { remaining: h.remaining } : {}),
    seq: h.seq,
    ...(h.event ? { event: h.event } : {}),
    ...(h.scene ? { scene: h.scene } : {}),
    ...(h.keys ? { versions:h.keys, keys: h.keys.map((k) => refMap.get(k) ?? k) } : {}),
    ...(h.reason !== undefined ? { reason: h.reason } : {}),
    ...(h.retry ? { retry: h.retry } : {}),
    ...(h.refs ? { refs: h.refs.map(r => ({ key: r.id ?? r.key, title: r.title })) } : {}),
    ...(h.detail !== undefined ? { detail: h.detail } : {}),
    ...(h.items
      ? { items: h.items.map((it) => ({ ...it, key: refMap.get(it.key) ?? it.key })) }
      : {}),
    ...(h.request ? { request: h.request } : {}),
    ...(h.epoch ? { epoch: h.epoch } : {}),
  }));
  const taskLink = t.links.find((l) => l.role === 'task');
  return {
    threadId: t.threadId,
    name: t.name || t.threadId.slice(0, 8),
    // 后端不下发 host（用户已要求删除 CLI / Desktop 筛选，界面也不再展示宿主维度）；
    // 字段仅为兼容视图模型类型保留，恒为 desktop，不参与渲染
    host: 'desktop',
    ...(t.host ? { sourceHost: t.host } : {}),
    updatedAt: t.updatedAt || now,
    paused: t.paused,
    ended: t.ended,
    removed: false,
    links: t.links.map((l) => ({ ...l })),
    ...(t.scene ? { scene: t.scene } : {}),
    history,
    prompt: t.scene?.goal ?? '',
    eventId: taskLink?.event ?? null,
    autoLinked: taskLink?.via === 'model',
    workspace: t.workspace ?? '—',
  };
}

export function sessionsFromApi(threads: readonly ThreadApiItem[], now: number): Mem2Session[] {
  return threads.map((t) => sessionFromApi(t, now));
}

/** 轮次区间文案（由时间线 seq 推导） */
export function segLabelOf(session: Mem2Session): string {
  const seqs = session.history.map((h) => h.seq).filter((n) => Number.isFinite(n));
  if (seqs.length === 0) return '第 1 轮';
  const min = Math.min(...seqs);
  const max = Math.max(...seqs);
  return min === max ? `第 ${min} 轮` : `第 ${min}–${max} 轮`;
}

/** 旁支片段：会话 links 里非 task 的事件关联 */
export function sideFragmentsFromSessions(sessions: readonly Mem2Session[]): Mem2SideFragment[] {
  const out: Mem2SideFragment[] = [];
  for (const s of sessions) {
    if (s.removed) continue;
    for (const l of s.links) {
      if (l.role === 'task') continue;
      out.push({
        eventId: l.event,
        sessionId: s.threadId,
        seg: segLabelOf(s),
        text: s.scene?.goal || s.prompt || '（无场景摘要）',
      });
    }
  }
  return out;
}

export function fragmentsForEvent(
  eventId: string,
  sessions: readonly Mem2Session[],
  side: readonly Mem2SideFragment[],
): Mem2Fragment[] {
  const out: Mem2Fragment[] = [];
  for (const s of sessions) {
    if (s.removed || s.eventId !== eventId) continue;
    out.push({
      sessionId: s.threadId,
      sessionName: s.name,
      host: s.host,
      seg: segLabelOf(s),
      text: s.prompt || s.scene?.goal || '（无场景摘要）',
      auto: s.autoLinked,
      other: false,
      sceneGoal: s.scene?.goal ?? '',
    });
  }
  for (const f of side) {
    if (f.eventId !== eventId) continue;
    const s = sessions.find((x) => x.threadId === f.sessionId);
    if (!s || s.removed) continue;
    out.push({
      sessionId: s.threadId,
      sessionName: s.name,
      host: s.host,
      seg: f.seg,
      text: f.text,
      auto: false,
      other: true,
      sceneGoal: s.scene?.goal ?? '',
    });
  }
  return out;
}

/** Mem2Row.wiki → 后端 MemoryAssociation[]（保存手动记忆时不能把已有 WIKI 关联丢掉） */
export function associationsOfRow(row: Mem2Row, scope: string): MemoryAssociation[] {
  return row.wiki.map((w) => ({
    type: 'wiki' as const,
    target: {
      ...(w.scope && w.scope !== scope ? { scope: w.scope } : {}),
      group: w.group,
      relation: w.relation,
    },
  }));
}

export function draftOfRow(row: Mem2Row, scope: string): MemoryDraft {
  return {
    title: row.title,
    anchor: row.anchor,
    content: row.body,
    keywords: [...row.keywords],
    associations: associationsOfRow(row, scope),
  };
}
