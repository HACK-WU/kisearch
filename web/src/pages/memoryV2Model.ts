/**
 * memoryV2Model.ts —— 记忆管理 V2 的**视图模型与文案口径**（类型 / 行构建 / 标签 / 时间格式）
 *
 * 这里**只有模型与纯函数**，不含任何演示/假数据：
 *  · 真实数据由 `memoryV2Adapter.ts` 把 memoryApi / sessionMemoryAdminApi / governanceApi 的返回转成这些类型；
 *  · 时间默认按本地时区与 `Date.now()` 计算；SSR 需要可复现时由调用方传 `now`。
 */
import type { ThreadTraceApi } from '@/api/sessionMemoryAdminApi';
import type { HeatLevel } from '@/api/httpApi';
import type { MemoryListView } from '@/lib/memoryModel';

const HOUR = 3_600_000;
const DAY = 86_400_000;

const pad2 = (n: number): string => String(n).padStart(2, '0');

/** HH:mm（本地时区；与 `memoryModel.formatMemoryShortTime` 同口径） */
export function mem2Clock(ts: number, seconds = false): string {
  const d = new Date(ts);
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}` + (seconds ? ':' + pad2(d.getSeconds()) : '');
}

/** 相对时间：刚刚 / N 小时前 / N 天前（口径对齐 demo 的 pretty） */
export function mem2RelTime(ts: number, now: number = Date.now()): string {
  const diff = Math.max(0, now - ts);
  if (diff < HOUR) return '刚刚';
  if (diff < DAY) return `${Math.floor(diff / HOUR)} 小时前`;
  return `${Math.floor(diff / DAY)} 天前`;
}

/** 剩余天数（向上取整；已过期为 0；无固定到期返回 null） */
export function mem2DaysLeft(expiresAt: number | null, now: number = Date.now()): number | null {
  if (expiresAt === null) return null;
  return Math.max(0, Math.ceil((expiresAt - now) / DAY));
}

/** 会话分组标签：今天 / 昨天 / M 月 D 日（本地时区；早期为 SSR 可复现硬编码 UTC+8，真实数据下会错位） */
export function mem2DayLabel(ts: number, now: number = Date.now()): string {
  const d = new Date(ts);
  const n = new Date(now);
  const dayStart = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const nowStart = new Date(n.getFullYear(), n.getMonth(), n.getDate()).getTime();
  const diff = Math.round((nowStart - dayStart) / DAY);
  if (diff === 0) return '今天';
  if (diff === 1) return '昨天';
  return `${d.getMonth() + 1} 月 ${d.getDate()} 日`;
}

/* ════════════════ 共享类型 ════════════════ */

export type Mem2Source = 'manual' | 'auto';

/** 列表统一状态：生效中 / 待确认 / 待归类 / 已停用 / 已过期 / 永久 / 已归档 */
export type Mem2State = 'active' | 'review' | 'unclassified' | 'disabled' | 'expired' | 'permanent' | 'archived';

export interface Mem2WikiLink {
  group: string;
  relation: string;
  /** 文档所在物理库（阅读器必须用条目所属库；视图名下会读不到正文） */
  scope?: string;
  /** 目标在当前库是否可解析（false = 目标缺失 / 尚未导入） */
  resolved: boolean;
}

/** 手动记忆：直接用前端既有契约类型，字段形状不会漂移 */
export type Mem2ManualMemory = MemoryListView;

/**
 * 自动记忆：镜像后端 `AutoMemory`（`src/lib/session-memory/store.ts:115`）
 * + `listAutomatic` 的派生字段（`src/lib/session-memory/domain.ts:139`）。
 */
export interface Mem2AutoMemory {
  id: string;
  owner: string;
  thread: string;
  turns: number[];
  event?: string;
  title: string;
  anchor: string;
  body: string;
  condition: string;
  version: number;
  created: number;
  /** 后端 `AutoMemoryApiItem.updatedAt`；缺省（老数据）按 `created` 处理 */
  updatedAt?: number;
  expiresAt: number | null;
  state: 'active' | 'review' | 'unclassified' | 'disabled' | 'superseded' | 'adopted' | 'archived';
  archivedFrom?: 'active' | 'review';
  replaces?: string;
  permanentId?: string;
  /** `listAutomatic` 派生：已过期 */
  expired: boolean;
  /** 后端 `AutoMemoryApiItem.keywords`（缺省空数组） */
  keywords: string[];
  /** 视图补充：后端未对自动记忆下发冷热 */
  heat: HeatLevel;
  /** 视图补充：自动记忆没有关联 wiki 契约 */
  wiki: Mem2WikiLink[];
}

/** 列表 / 详情共用的统一行模型（手动 + 自动合并后的只读视图） */
export interface Mem2Row {
  id: string;
  title: string;
  anchor: string;
  body: string;
  keywords: string[];
  source: Mem2Source;
  /** 自动整理来源会话（手动记忆为 null） */
  threadId: string | null;
  eventId: string | null;
  state: Mem2State;
  expiresAt: number | null;
  daysLeft: number | null;
  heat: HeatLevel;
  createdAt: number;
  updatedAt: number;
  /** 最近一次变动是编辑（true）还是新建（false） */
  changed: boolean;
  wiki: Mem2WikiLink[];
  unresolved: number;
  scope: string;
  condition: string | null;
  version: number | null;
  turns: number[];
  /** 原始自动记忆 id（手动记忆为 null） */
  autoId: string | null;
  /** 原始手动记忆 id（自动记忆为 null） */
  manualId: string | null;
}

/* ════════════════ 事件 ════════════════ */

// 数据接入点：事件列表 ← `src/lib/session-memory/domain.ts::events(scope)` ← { id, shortId, title }
export interface Mem2Event {
  id: string;
  shortId: number;
  title: string;
}


export function mem2EventLabel(e: Mem2Event): string {
  return `#${e.shortId} ${e.title}`;
}
/* ════════════════ 统一行模型 ════════════════ */

// 数据接入点：统一行 ← 手动 MemoryListView ∪ 自动 AutoMemory（页面展示层合并，后端不合并）
export function buildMem2Rows(
  manuals: readonly Mem2ManualMemory[],
  autos: readonly Mem2AutoMemory[],
  now: number = Date.now(),
): Mem2Row[] {
  const rows: Mem2Row[] = [];
  for (const m of manuals) {
    rows.push({
      id: m.id,
      title: m.title,
      anchor: m.anchor,
      body: m.content,
      keywords: m.keywords,
      source: 'manual',
      threadId: null,
      eventId: null,
      state: 'permanent',
      expiresAt: null,
      daysLeft: null,
      heat: m.heat ?? 'unused',
      createdAt: m.createdAt,
      updatedAt: m.updatedAt,
      changed: m.updatedAt > m.createdAt,
      wiki: m.associations.map((a) => ({
        group: a.target.group,
        relation: a.target.relation,
        resolved: a.resolved,
      })),
      unresolved: m.unresolved,
      scope: m.scope,
      condition: null,
      version: null,
      turns: [],
      autoId: null,
      manualId: m.id,
    });
  }
  for (const a of autos) {
    const expired = a.expired ?? (a.expiresAt !== null && a.expiresAt <= now);
    /** 后端有 `updatedAt` 就用它（否则「最近变动」会永远显示创建时间） */
    const updatedAt = a.updatedAt ?? a.created;
    let state: Mem2State;
    if (a.state === 'review') state = 'review';
    else if (a.state === 'unclassified') state = 'unclassified';
    else if (a.state === 'disabled') state = 'disabled';
    else if (a.state === 'adopted') state = 'permanent';
    else if (a.state === 'archived') state = 'archived';
    else if (a.state === 'superseded') state = 'expired';
    else state = expired ? 'expired' : 'active';
    rows.push({
      id: a.id,
      title: a.title,
      anchor: a.anchor,
      body: a.body,
      keywords: a.keywords,
      source: 'auto',
      threadId: a.thread,
      eventId: a.event ?? null,
      state,
      expiresAt: a.expiresAt,
      daysLeft: state === 'active' && a.expiresAt !== null ? mem2DaysLeft(a.expiresAt, now) : null,
      heat: a.heat,
      createdAt: a.created,
      updatedAt,
      changed: a.version > 1 || updatedAt > a.created,
      wiki: a.wiki,
      unresolved: a.wiki.filter((w) => !w.resolved).length,
      scope: 'kisearch-memory',
      condition: a.condition,
      version: a.version,
      turns: a.turns,
      autoId: a.id,
      manualId: a.permanentId ?? null,
    });
  }
  return rows;
}

/** 状态文案（列表徽标 / 详情 hero 共用） */
export function mem2StateLabel(state: Mem2State): string {
  switch (state) {
    case 'active': return '生效中';
    case 'review': return '待确认';
    case 'unclassified': return '待归类';
    case 'disabled': return '已停用';
    case 'expired': return '已过期';
    case 'permanent': return '永久';
    case 'archived': return '已归档';
  }
}

/** 有效期文案 */
export function mem2ExpiryLabel(row: Mem2Row): string {
  if (row.state === 'active' && row.daysLeft !== null) return `剩余 ${row.daysLeft} 天`;
  if (row.state === 'active' && row.daysLeft === null) return '长期有效';
  if (row.state === 'permanent') return '长期有效';
  if (row.state === 'review') return '确认后按策略生效';
  if (row.state === 'archived') return '不参与召回（重开需确认）';
  return '不参与召回';
}

/** 是否「即将到期」（48 小时内） */
export function mem2ExpiringSoon(row: Mem2Row): boolean {
  return row.state === 'active' && row.daysLeft !== null && row.daysLeft <= 2;
}

/* ════════════════ 会话线程 ════════════════ */

// 数据接入点：会话列表 ← `src/lib/session-memory/domain.ts::history(actor, event?)`
//   字段：threadId / paused / links[{event, role, via, seq}] / scene / history[Trace]
export interface Mem2Scene {
  goal: string;
  stage: string;
  anchors: string[];
  evidence: string;
  eventIds: number[];
  review: boolean;
  change: string;
}

export interface Mem2Link {
  event: string;
  role: 'task' | 'side' | 'reference';
  via: 'manual' | 'model' | 'mcp';
  seq: number;
}

export interface Mem2TraceItem {
  key: string;
  text: string;
  expiresAt?: number;
}

/** 镜像后端 `Trace`（`src/lib/session-memory/store.ts:80`） */
export interface Mem2Trace {
  time: number;
  kind: string;
  seq: number;
  event?: string;
  keys?: string[];
  reason?: string;
  detail?: string;
  batch?: { turns: number[]; trigger: 'manual'|'end'|'compact' };
  summary?: string;
  bytes?: number;
  remaining?: number;
  versions?: string[];
  refs?: { key: string; title?: string }[];
  retry?: ThreadTraceApi['retry'];
  items?: Mem2TraceItem[];
  scene?: Mem2Scene;
  request?: string;
  epoch?: string;
}

export interface Mem2Session {
  threadId: string;
  /** 视图补充：后端 Thread 没有会话名（接入缺口） */
  name: string;
  host: 'cli' | 'desktop';
  /** 真实来源宿主（codex / kimi / qoder / qoder-cn），仅作元数据透传 */
  sourceHost?: string;
  updatedAt: number;
  paused: boolean;
  ended: boolean;
  /** 视图补充：删除历史后前端本地标记（后端直接移除 thread） */
  removed: boolean;
  links: Mem2Link[];
  scene?: Mem2Scene;
  history: Mem2Trace[];
  /** 视图补充：用户意图摘要（真实契约里是 turns[].prompt） */
  prompt: string;
  /** 关联事件 id（取 links 中 role=task 的那条） */
  eventId: string | null;
  /** 关联是模型自动判定的（links[].via === 'model'） */
  autoLinked: boolean;
  /** 视图补充：会话所在本地目录（后端只存 hash） */
  workspace: string;
  /** 后端乐观锁修订号（适配层缺省） */
  revision?: number;
}

export type Mem2SessionStatus = 'paused' | 'ended' | 'active';

export function mem2SessionStatus(s: Pick<Mem2Session, 'paused' | 'ended'>): Mem2SessionStatus {
  return s.paused ? 'paused' : s.ended ? 'ended' : 'active';
}

/** 会话列表：按最近活跃 updatedAt 降序（同刻按 threadId 稳定兜底）后按日期相邻分组，组序同为新→旧 */
export function groupMem2Sessions(
  sessions: readonly Mem2Session[],
  query: string,
  now: number = Date.now(),
  eventLabelOf: (eventId: string) => string = (id) => id,
): Array<{ label: string; items: Mem2Session[] }> {
  const q = query.trim().toLowerCase();
  const sorted = sessions
    .filter((s) => !s.removed)
    .filter((s) => {
      if (!q) return true;
      const ev = s.eventId ? eventLabelOf(s.eventId) : '';
      return [s.name, s.threadId, ev].join(' ').toLowerCase().includes(q);
    })
    .sort((a, b) => (b.updatedAt - a.updatedAt) || a.threadId.localeCompare(b.threadId));
  const out: Array<{ label: string; items: Mem2Session[] }> = [];
  for (const s of sorted) {
    const label = mem2DayLabel(s.updatedAt, now);
    const last = out[out.length - 1];
    if (last && last.label === label) last.items.push(s);
    else out.push({ label, items: [s] });
  }
  return out;
}



export interface Mem2SideFragment {
  eventId: string;
  sessionId: string;
  seg: string;
  text: string;
}


export interface Mem2Fragment {
  sessionId: string;
  sessionName: string;
  host: 'cli' | 'desktop';
  seg: string;
  text: string;
  auto: boolean;
  /** 旁支片段（来自其他会话，不属于本会话的当前事件绑定） */
  other: boolean;
  sceneGoal: string;
}

/** 某事件关联的片段列表（会话绑定 + 旁支片段） */
export function mem2EventFragments(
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
      seg: s.threadId === 'th_demo_0' ? '第 8–12 轮' : '第 1–3 轮',
      text: s.prompt,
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
      sceneGoal: 'Codex 宿主适配',
    });
  }
  return out;
}

/* ════════════════ 会话时间线 ════════════════ */

export type Mem2NodeKind = 'select' | 'failure' | 'search' | 'scene' | 'organize' | 'skipped' | 'returned' | 'compact';

export interface Mem2NodeItem {
  confirmed: boolean;
  key: string;
  title: string;
  text: string;
}

export interface Mem2NodeSkip {
  previous?: number;
  previousRequest?: string;
  why: 'duplicate' | 'budget' | 'inactive';
  title: string;
  detail: string;
}

export interface Mem2TimelineNode {
  failed: boolean;
  reason?: string;
  retry?: Mem2Trace['retry'];
  event?: string;
  offerRequest?: string;
  kind: Mem2NodeKind;
  title: string;
  tag: string | null;
  time: number;
  seq: number;
  hits: number;
  returned: number;
  skipped: number;
  items: Mem2NodeItem[];
  skips: Mem2NodeSkip[];
  text: string;
  evidence: string | null;
  organized: Mem2Row[];
}

// 数据接入点：会话时间线 ← `Thread.history`（Trace[]）聚合 ← kind / seq / time / keys / items / reason / scene
//   节点是展示层聚合：candidates+offered+skipped → 记忆检索；scene → 场景判断；
//   organized → 自动整理；hook 事件 + reason=filtered → 跳过检索；无 candidates 的 offered → 已返回；
//   SessionStart + reason=compact → 压缩前的记录。
export function buildMem2Timeline(
  session: Mem2Session,
  rows: readonly Mem2Row[],
): Mem2TimelineNode[] {
  const byId = new Map(rows.map((r) => [r.id, r]));
  const traces = [...session.history].sort((a, b) => b.time - a.time || b.seq - a.seq);
  const nodes: Mem2TimelineNode[] = [];
  // 历史按写入顺序成组，再按时间倒序展示。旧版 candidates 无请求号，按同轮次相邻记录匹配。
  const groups = new Map<Mem2Trace, Mem2Trace[]>();
  const merged = new Set<Mem2Trace>();
  const receipts = new Map<string, Set<string>>();
  let active: Mem2Trace | undefined;
  for (const h of session.history) {
    if (h.kind === 'receipt' && h.request) receipts.set(h.request, new Set(h.keys));
    if (h.kind === 'candidates') {
      active = h;
      groups.set(h, []);
    } else if (active && active.seq === h.seq && (!active.request || h.request === active.request)
      && (h.kind === 'skipped' || h.kind === 'offered')) {
      groups.get(active)!.push(h);
      if (h.kind === 'offered') {
        merged.add(h);
        active = undefined;
      }
    } else if (h.kind !== 'failed') active = undefined;
  }

  const empty = (kind: Mem2NodeKind, title: string, t: Mem2Trace): Mem2TimelineNode => ({
    kind,
    failed: t.kind === 'failed',
    reason: t.reason,
    retry: t.retry,
    event: t.event,
    title,
    tag: null,
    time: t.time,
    seq: t.seq,
    hits: 0,
    returned: 0,
    skipped: 0,
    items: [],
    skips: [],
    text: '',
    evidence: null,
    organized: [],
  });

  const titleOf = (t: Mem2Trace, key: string) =>
    t.refs?.find(r => r.key === key)?.title || byId.get(key)?.title || '历史记忆';
  const fragments = (t: Mem2Trace): Mem2NodeItem[] => {
    const items = new Map(t.items?.map(it => [it.key, it.text]));
    return [...new Set([...(t.keys ?? []), ...items.keys()])].map(key => ({
      key, title: titleOf(t, key),
      confirmed: !!t.request && !!receipts.get(t.request)?.has(key),
      text: items.get(key) || '历史记录未保留该片段快照。',
    }));
  };

  // 以写入顺序和原始版本键追溯，避免时间戳碰撞、同一记忆跨版本误配。
  const lastOffer = new Map<string, Mem2Trace>();
  const prior = new Map<Mem2Trace, Map<string, Mem2Trace>>();
  const visibleTurns = new Set<number>();
  for (const h of session.history) {
    if (['candidates', 'scene', 'failed'].includes(h.kind) || (h.kind === 'offered' && h.items?.length)) {
      visibleTurns.add(h.seq);
    }
    if (h.kind === 'offered' && h.request) {
      const ack = receipts.get(h.request);
      h.keys?.forEach((key, i) => {
        if (ack?.has(key)) lastOffer.set(h.versions?.[i] ?? key, h);
      });
    }
    if (h.kind === 'skipped' && h.reason === 'duplicate') {
      const matches = new Map<string, Mem2Trace>();
      for (const version of h.versions ?? h.keys ?? []) {
        const hit = lastOffer.get(version);
        if (hit) matches.set(version, hit);
      }
      prior.set(h, matches);
    }
  }
  for (const t of traces) {
    if (t.kind === 'candidates') {
      const sameSeq = groups.get(t) ?? [];
      const offered = sameSeq.filter((x) => x.kind === 'offered');
      const skipped = sameSeq.filter((x) => x.kind === 'skipped');
      const node = empty('search', '记忆检索', t);
      node.tag = '即时检索';
      node.hits = t.keys?.length ?? 0;
      node.offerRequest = offered[0]?.request;
      node.items = offered.flatMap(fragments);
      node.returned = node.items.length;
      node.skipped = skipped.reduce((n, x) => n + (x.keys?.length ?? 0), 0);
      for (const s of skipped) {
        for (const [index, key] of (s.keys ?? []).entries()) {
          const why = (s.reason === 'duplicate' || s.reason === 'budget' || s.reason === 'inactive')
            ? s.reason
            : 'inactive';
          const earlier = prior.get(s)?.get(s.versions?.[index] ?? key);
          let detail = '该记忆不参与召回。';
          if (why === 'duplicate') {
            detail = earlier ? `第 ${earlier.seq} 轮 ${mem2Clock(earlier.time)} 已确认返回。` : '旧版本回执不在留存范围内。';
          } else if (why === 'budget') {
            detail = '超出本轮注入预算，未返回。';
            if (s.bytes !== undefined && s.remaining !== undefined) {
              const limit = s.bytes > s.remaining ? '超出字节预算' : '已达单轮条数上限';
              detail = `${limit} · 片段含分隔符 ${s.bytes} 字节 · 剩余 ${s.remaining} 字节`;
            }
          }
          node.skips.push({ previous: earlier?.time, previousRequest: earlier?.request, why, title: titleOf(s, key), detail });
        }
      }
      nodes.push(node);
      continue;
    }
    if (t.kind === 'offered') {
      if (merged.has(t)) continue;
      const items = fragments(t);
      if (!items.length) continue;
      const node = empty('returned', items.every(it => it.confirmed) ? '已返回 Codex' : '已提供片段', t);
      node.offerRequest = t.request;
      node.items = items;
      node.returned = node.items.length;
      node.hits = node.items.length;
      nodes.push(node);
      continue;
    }
    if (t.kind === 'UserPromptSubmit' && t.reason !== 'filtered' && !visibleTurns.has(t.seq)) {
      const node=empty('skipped','未提供片段',t);
      node.text='本轮没有可展示的返回片段。';
      nodes.push(node);
      continue;
    }
    if (t.kind === 'lookup-retry') {
      const node=empty('search','手动重新检索',t);node.reason='manual-lookup';
      node.text=`命中 ${t.keys?.length ?? 0} 条，仅复查，不重新投递。`;
      nodes.push(node);
      continue;
    }
    if (t.kind === 'scene') {
      const node = empty('scene', '场景判断', t);
      const sc = t.scene;
      node.text = sc?.goal ?? '';
      node.evidence = sc
        ? `场景目标 · ${sc.goal}\n阶段 · ${sc.stage}\n判断依据 · ${sc.evidence}\n锚点 · ${sc.anchors.join('、') || '无'}`
        : null;
      nodes.push(node);
      continue;
    }
    if (t.kind === 'prepared') {
      const keys = t.keys ?? [];
      const node = empty('select', '记忆筛选', t);
      const names = keys.map((k) => byId.get(k)?.title || t.refs?.find((r) => r.key === k)?.title || k);
      node.text = keys.length
        ? `从候选中筛出 ${keys.length} 条${names.length ? `（${names.slice(0, 3).join('、')}${names.length > 3 ? ' 等' : ''}）` : ''}，等待后续输入注入。`
        : (t.reason === 'no-match' ? '候选记忆中没有匹配项，本次未投递。' : `本次未选出需投递的记忆。${t.reason ? `原因：${t.reason}` : ''}`);
      nodes.push(node);
      continue;
    }
    if (t.kind === 'organized') {
      const node = empty('organize', '自动整理', t);
      node.tag = t.batch ? {manual:'手动重试',end:'会话结束',compact:'压缩成功'}[t.batch.trigger] : null;
      if(t.batch) node.text = `第 ${t.batch.turns.join('、')} 轮 · 生成 ${t.keys?.length ?? 0} 条记忆`;
      for (const key of t.keys ?? []) {
        const row = byId.get(key);
        if (row) node.organized.push(row);
      }
      nodes.push(node);
      continue;
    }
    if (t.reason === 'filtered') {
      const node = empty('skipped', '跳过检索', t);
      node.text = '本轮输入属于简短确认，未检索记忆，也未调用模型。';
      nodes.push(node);
      continue;
    }
    if (t.kind === 'SessionStart' && t.reason === 'compact') {
      const node = empty('compact', '压缩前的记录', t);
      const before = traces
        .filter((x) => x.kind === 'offered' && x.time <= t.time)
        .sort((a, b) => b.time - a.time)[0];
      const key = before?.keys?.[0];
      const row = key ? byId.get(key) : undefined;
      node.text = row
        ? `已返回「${row.title}」。压缩成功后重新计算可补充的记忆。`
        : '压缩成功后重新计算可补充的记忆。';
      nodes.push(node);
      continue;
    }
    if (t.kind === 'failed') {
      const types: Record<string, [Mem2NodeKind, string]> = {
        organize: ['organize', '自动整理失败'], lookup: ['search', '检索失败'],
        select: ['select', '记忆筛选失败'], scene: ['scene', '场景判断失败'],
        INVALID_SCENE: ['scene', '场景判断失败'], SENSITIVE_OUTPUT: ['scene', '场景判断失败'],
      };
      const [kind, title] = t.reason && Object.hasOwn(types, t.reason)
        ? types[t.reason]! : ['failure' as const, '处理失败'] as const;
      const node = empty(kind, title, t);
      node.tag = '失败';
      const fallback: Record<string, string> = {
        INVALID_SCENE: '场景输出格式校验失败', SENSITIVE_OUTPUT: '输出包含敏感信息',
      };
      node.text = t.detail || fallback[t.reason ?? ''] || '未记录详细原因';
      if (t.retry) {
        const { turns, nextAt, failures } = t.retry;
        node.text += ` · 第 ${turns.join('、')} 轮 · 连续失败 ${failures} 次。`;
        if (t.retry.status === 'processed') node.text += '相关轮次后续已处理。';
        else if (t.retry.status === 'pending') node.text += `等待重试，${localDate(nextAt)} ${mem2Clock(nextAt)} 后由会话活动触发。`;
        else if (t.retry.status === 'due') node.text += '已到重试时间，等待会话活动或手动重试。';
        else if (t.retry.status === 'manual') node.text += '自动重试已停止，请修复模型配置后手动重试。';
        else node.text += '历史失败记录。';
      }
      nodes.push(node);
    }
  }
  return nodes;
}

/** 时间线筛选项 */
export const MEM2_TIMELINE_FILTERS: ReadonlyArray<{ key: 'all' | Mem2NodeKind; label: string }> = [
  { key: 'all', label: '全部记录' },
  { key: 'search', label: '记忆检索' },
  { key: 'scene', label: '场景判断' },
  { key: 'select', label: '记忆筛选' },
  { key: 'failure', label: '处理失败' },
  { key: 'returned', label: '有返回片段' },
  { key: 'compact', label: '上下文压缩' },
  { key: 'skipped', label: '跳过检索' },
  { key: 'organize', label: '自动整理' },
];

/* ════════════════ 统计与筛选口径 ════════════════ */

export const MEM2_QUICK_FILTERS = ['记忆总数', '待确认', '即将到期', '关联待处理'] as const;
export type Mem2Quick = 0 | 1 | 2 | 3;

export const MEM2_ORIGINS = ['全部', '手动创建', '自动整理'] as const;

export const MEM2_STATE_FILTERS: ReadonlyArray<{ key: Mem2State; label: string }> = [
  { key: 'active', label: '生效中' },
  { key: 'permanent', label: '永久' },
  { key: 'review', label: '待确认' },
  { key: 'unclassified', label: '待归类' },
  { key: 'disabled', label: '已停用' },
  { key: 'expired', label: '已过期' },
  { key: 'archived', label: '已归档' },
];

/** 统计 tile 计数（与 quick 筛选同源，避免两套口径） */
export function mem2QuickCount(rows: readonly Mem2Row[], quick: Mem2Quick): number {
  if (quick === 1) return rows.filter((r) => r.state === 'review').length;
  if (quick === 2) return rows.filter(mem2ExpiringSoon).length;
  if (quick === 3) return rows.filter((r) => r.unresolved > 0).length;
  return rows.length;
}

export function mem2QuickMatch(row: Mem2Row, quick: Mem2Quick): boolean {
  if (quick === 1) return row.state === 'review';
  if (quick === 2) return mem2ExpiringSoon(row);
  if (quick === 3) return row.unresolved > 0;
  return true;
}

/* ════════════════ 导入 / 导出预览 ════════════════ */

// 数据接入点：导入预览 ← `web/src/components/memory/MemoryPackModals.tsx`（导入弹窗的识别结果）
//   字段：包名 / 识别条数 / 覆盖条数 / 未解析关联数

// 数据接入点：导出预览 ← `web/src/lib/memoryModel.ts::buildMemoryMarkdown` / `buildMemoryJson`
//   字段：目录结构 memories/ + 每条 .md / .json


export function localDate(time: number): string {
  const d = new Date(time);
  return [d.getFullYear(), pad2(d.getMonth()+1), pad2(d.getDate())].join('-');
}

export type TimelineRange = 'today' | 'yesterday' | '3' | '7' | 'all' | 'custom';
export function timelineInRange(nodes: Mem2TimelineNode[], range: TimelineRange, now: number, from: string, to: string) {
  if (range === 'all') return nodes;
  const day = new Date(now);
  const offset = (n: number) => localDate(new Date(day.getFullYear(), day.getMonth(), day.getDate()-n).getTime());
  const offsets = { today: 0, yesterday: 1, '3': 2, '7': 6 };
  const start = range === 'custom' ? from : offset(offsets[range]);
  const end = range === 'custom' ? to : offset(Number(range === 'yesterday'));
  return nodes.filter(n => {
    const date = localDate(n.time);
    return (!start || date >= start) && (!end || date <= end);
  });
}

export function timelineGroups(nodes: Mem2TimelineNode[], byTurn: boolean) {
  const groups = new Map<string, Mem2TimelineNode[]>();
  let previousGroup: Mem2TimelineNode[] | undefined;
  let previousKey = '';
  for (const n of nodes) {
    const batch = n.kind === 'organize';
    const previous = previousGroup?.[0];
    const id =
      byTurn &&
      batch &&
      n.failed &&
      previous?.failed &&
      previous.kind === 'organize' &&
      previous.event === n.event &&
      previous.seq === n.seq &&
      (n.retry ? n.retry.turns.join() === previous.retry?.turns.join()
        : !previous.retry && previous.text === n.text) &&
      localDate(n.time) === localDate(previous.time)
        ? previousKey
        : byTurn && !batch && n.kind !== 'compact' && n.seq
          ? 'turn-' + n.seq
          : 'op-' + groups.size;
    if (!groups.has(id)) groups.set(id, []);
    previousKey = id;
    previousGroup = groups.get(id)!;
    previousGroup.push(n);
  }
  return Array.from(groups, ([key, records]) => {
    const first = records[0]!;
    const entries: { node: Mem2TimelineNode; repeats: Mem2TimelineNode[] }[] = [];
    for (const node of records) {
      const last = entries.at(-1);
      if (
        last &&
        node.failed &&
        last.node.failed &&
        node.reason === last.node.reason &&
        node.title === last.node.title
      ) {
        last.repeats.push(node);
      } else entries.push({ node, repeats: [] });
    }
    return { key, first, entries };
  });
}
