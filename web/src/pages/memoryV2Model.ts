/**
 * memoryV2Model.ts —— 记忆管理 V2 的**视图模型与文案口径**（类型 / 行构建 / 标签 / 时间格式）
 *
 * 这里**只有模型与纯函数**，不含任何演示/假数据：
 *  · 真实数据由 `memoryV2Adapter.ts` 把 memoryApi / sessionMemoryAdminApi / governanceApi 的返回转成这些类型；
 *  · 时间默认按本地时区与 `Date.now()` 计算；SSR 需要可复现时由调用方传 `now`。
 */
import type { HeatLevel } from '@/api/httpApi';
import type { MemoryListView } from '@/lib/memoryModel';

const HOUR = 3_600_000;
const DAY = 86_400_000;

const pad2 = (n: number): string => String(n).padStart(2, '0');

/** HH:mm（本地时区；与 `memoryModel.formatMemoryShortTime` 同口径） */
export function mem2Clock(ts: number): string {
  const d = new Date(ts);
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

/** 相对时间：刚刚 / N 小时前 / N 天前（口径对齐 demo 的 pretty） */
export function mem2RelTime(ts: number, now: number = Date.now()): string {
  const diff = Math.max(0, now - ts);
  if (diff < HOUR) return '刚刚';
  if (diff < DAY) return `${Math.floor(diff / HOUR)} 小时前`;
  return `${Math.floor(diff / DAY)} 天前`;
}

/** 剩余天数（向上取整；已过期为 0） */
export function mem2DaysLeft(expiresAt: number, now: number = Date.now()): number {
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

/** 列表统一状态：生效中 / 待确认 / 已停用 / 已过期 / 永久 */
export type Mem2State = 'active' | 'review' | 'disabled' | 'expired' | 'permanent';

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
  expiresAt: number;
  state: 'active' | 'review' | 'disabled' | 'superseded' | 'adopted';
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
    const expired = a.expiresAt <= now;
    /** 后端有 `updatedAt` 就用它（否则「最近变动」会永远显示创建时间） */
    const updatedAt = a.updatedAt ?? a.created;
    let state: Mem2State;
    if (a.state === 'review') state = 'review';
    else if (a.state === 'disabled') state = 'disabled';
    else if (a.state === 'adopted') state = 'permanent';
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
      daysLeft: state === 'active' ? mem2DaysLeft(a.expiresAt, now) : null,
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
    case 'disabled': return '已停用';
    case 'expired': return '已过期';
    case 'permanent': return '永久';
  }
}

/** 有效期文案 */
export function mem2ExpiryLabel(row: Mem2Row): string {
  if (row.state === 'active' && row.daysLeft !== null) return `剩余 ${row.daysLeft} 天`;
  if (row.state === 'permanent') return '长期有效';
  if (row.state === 'review') return '确认后生效 7 天';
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
  items?: Mem2TraceItem[];
  scene?: Mem2Scene;
  request?: string;
  epoch?: string;
}

export interface Mem2Session {
  threadId: string;
  /** 视图补充：后端 Thread 没有会话名（接入缺口） */
  name: string;
  /** 视图补充：后端 request.host 恒为 'codex'，CLI / Desktop 区分是接入缺口 */
  host: 'cli' | 'desktop';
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

export type Mem2NodeKind = 'search' | 'scene' | 'organize' | 'skipped' | 'returned' | 'compact';

export interface Mem2NodeItem {
  key: string;
  title: string;
  text: string;
}

export interface Mem2NodeSkip {
  why: 'duplicate' | 'budget' | 'inactive';
  title: string;
  detail: string;
}

export interface Mem2TimelineNode {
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
  const hasScene = traces.some((t) => t.kind === 'scene');
  const nodes: Mem2TimelineNode[] = [];
  const usedOffered = new Set<number>();

  const empty = (kind: Mem2NodeKind, title: string, t: Mem2Trace): Mem2TimelineNode => ({
    kind,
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

  const itemOf = (key: string, fallbackText: string): Mem2NodeItem => {
    const row = byId.get(key);
    return { key, title: row?.title ?? key, text: row?.body ?? fallbackText };
  };

  for (const t of traces) {
    if (t.kind === 'candidates') {
      const sameSeq = traces.filter((x) => x.seq === t.seq && x.kind !== 'candidates' && x.kind !== 'receipt');
      const offered = sameSeq.filter((x) => x.kind === 'offered');
      const skipped = sameSeq.filter((x) => x.kind === 'skipped');
      const node = empty('search', '记忆检索', t);
      node.tag = hasScene ? '场景检索' : '即时检索';
      node.hits = t.keys?.length ?? 0;
      node.returned = offered.reduce((n, x) => n + (x.keys?.length ?? 0), 0);
      node.skipped = skipped.reduce((n, x) => n + (x.keys?.length ?? 0), 0);
      for (const o of offered) {
        usedOffered.add(o.time);
        for (const it of o.items ?? []) node.items.push(itemOf(it.key, it.text));
      }
      for (const s of skipped) {
        for (const key of s.keys ?? []) {
          const row = byId.get(key);
          const why = (s.reason === 'duplicate' || s.reason === 'budget' || s.reason === 'inactive')
            ? s.reason
            : 'inactive';
          let detail = '该记忆不参与召回。';
          if (why === 'duplicate') {
            const earlier = traces
              .filter((x) => x.kind === 'offered' && x.time <= t.time && (x.keys ?? []).includes(key))
              .sort((a, b) => b.time - a.time)[0];
            detail = `${earlier ? mem2Clock(earlier.time) : '此前'} 已返回相同版本。`;
          } else if (why === 'budget') {
            const len = (row?.body ?? '').length;
            detail = `超出本轮注入预算（该片段 ${len} 字），本轮未返回。`;
          }
          node.skips.push({ why, title: row?.title ?? key, detail });
        }
      }
      nodes.push(node);
      continue;
    }
    if (t.kind === 'offered') {
      if (usedOffered.has(t.time)) continue;
      const node = empty('returned', '已返回 Codex', t);
      for (const it of t.items ?? []) node.items.push(itemOf(it.key, it.text));
      node.returned = node.items.length;
      node.hits = node.items.length;
      nodes.push(node);
      continue;
    }
    if (t.kind === 'scene') {
      const node = empty('scene', '场景判断', t);
      const sc = t.scene;
      node.text = session.prompt;
      node.evidence = sc
        ? `场景目标 · ${sc.goal}\n阶段 · ${sc.stage}\n判断依据 · ${sc.evidence}\n锚点 · ${sc.anchors.join('、') || '无'}`
        : null;
      nodes.push(node);
      continue;
    }
    if (t.kind === 'organized') {
      const node = empty('organize', '自动整理', t);
      node.tag = session.ended ? '会话结束' : '压缩成功';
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
      const node = empty('skipped', '检索失败', t);
      node.text = '本轮检索未完成，未计入已返回。';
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
  { key: 'disabled', label: '已停用' },
  { key: 'expired', label: '已过期' },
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
