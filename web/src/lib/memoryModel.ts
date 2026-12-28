/**
 * memoryModel.ts —— 知识治理「记忆」纯逻辑层（REQ-20261224-004）
 *
 * 只放**可单测、无副作用**的东西：字段限额、草稿校验、正文模板 / 同名 JSON 序列化、
 * 新增/变更互斥口径、时间窗与锚点统计、活动分组。
 *
 * 页面与假 API 层共用这一份，避免校验规则在表单与数据层各写一套后漂移。
 * 复用说明：时间相对文案 / 新增变更判定直接复用浏览页那一份（browseFilters），
 * 绝对时间格式复用数据源页的 `formatDateTime`，不另写第二套。
 */

import { docChangeKind, relTime } from '@/lib/browseFilters';
import type { HeatLevel } from '@/api/httpApi';

/** 字段限额（与需求文档 §5-P01 拍板默认值一致） */
export const MEMORY_LIMITS = {
  title: 100,
  content: 2000,
  anchor: 50,
  kwCount: 10,
  kwLen: 30,
  relCount: 50,
  /** 关联 wiki 候选下拉最多展示条数 */
  candidatePreview: 8,
} as const;

/** 记忆内置分组与目录（与需求文档术语一致；本页只做展示与导出预览） */
export const MEMORY_GROUP_KEY = '__memory__';
export const MEMORY_DIR_NAME = 'memories';
export const MEMORY_TAG = 'ki-mem-internal-v1';

/** 统计时间窗（记忆独立页专用；新增/变更只在这里统计，不进分类页） */
export type MemoryWindowKey = '24h' | '7d' | '30d' | 'all';
export const MEMORY_WINDOWS: ReadonlyArray<{ key: MemoryWindowKey; label: string; ms: number }> = [
  { key: '24h', label: '近 24 小时', ms: 24 * 3_600_000 },
  { key: '7d', label: '近 7 天', ms: 7 * 24 * 3_600_000 },
  { key: '30d', label: '近 30 天', ms: 30 * 24 * 3_600_000 },
  { key: 'all', label: '全部', ms: Number.POSITIVE_INFINITY },
];
export const MEMORY_WINDOW_DEFAULT: MemoryWindowKey = '7d';
export function memoryWindowMeta(key: MemoryWindowKey): { key: MemoryWindowKey; label: string; ms: number } {
  return MEMORY_WINDOWS.find((w) => w.key === key) ?? MEMORY_WINDOWS[1]!;
}

export type MemoryKind = 'new' | 'updated';
export type MemoryActivityKind = 'new' | 'updated' | 'deleted';

/** 关联目标坐标：首版只支持 wiki（`group + relation` 稳定坐标，跨环境可解析） */
export interface MemoryAssociationTarget {
  /** 预留：跨库关联时的成员库名；当前首版不生成 */
  scope?: string;
  group: string;
  relation: string;
}
export interface MemoryAssociation {
  /** 当前版本只产生 'wiki'；未来扩展 event / file 等类型 */
  type: 'wiki';
  target: MemoryAssociationTarget;
}

export interface MemoryActivity {
  id: string;
  memoryId: string;
  title: string;
  anchor: string;
  kind: MemoryActivityKind;
  /** 变更字段说明（如「修改了标题、关键词」） */
  text: string;
  time: number;
  actor: string;
  via: string;
  scope: string;
}

export interface MemoryRecord {
  /** 稳定唯一 ID（跨改名 / 跨环境导入不变；关联主键） */
  id: string;
  title: string;
  /** 单值记忆锚点（每条记忆仅 1 个） */
  anchor: string;
  content: string;
  keywords: string[];
  associations: MemoryAssociation[];
  createdAt: number;
  updatedAt: number;
  scope: string;
  /** 来源渠道展示文案（Web 记忆页 / ki import 等） */
  source: string;
  history: MemoryActivity[];
}

/** 带解析状态的关联（列表 / 详情的只读派生形态；`resolved` 由数据层算，不参与保存） */
export interface MemoryAssociationView extends MemoryAssociation {
  /** 目标 wiki 文档是否存在于当前库（未解析 = 目标缺失 / 尚未导入） */
  resolved: boolean;
}

/** 列表视图需要的派生字段（假 API 与未来真接口共用形状） */
export interface MemoryListView extends Omit<MemoryRecord, 'associations'> {
  associations: MemoryAssociationView[];
  /** 未解析的关联目标数（目标缺失 / 尚未导入） */
  unresolved: number;
  /** 关联目标总数 */
  associationTotal: number;
  /**
   * 冷热档位（REQ-20261225-003 · S-04）：后端按 wiki 同一套 relation-heat 分档下发；
   * 旧 daemon 不下发时缺失 → 按「无调用」处理（不染色）。
   */
  heat?: HeatLevel;
  /** 稳定 relationKey（后端下发；用于与 __memory__ 分片的冷热对齐，旧数据可缺省） */
  relationKey?: string;
}

export interface MemoryDraft {
  title: string;
  anchor: string;
  content: string;
  keywords: string[];
  associations: MemoryAssociation[];
}

export interface MemoryDraftErrors {
  title?: string;
  anchor?: string;
  content?: string;
  keywords?: string;
  associations?: string;
}

/** 校验模式：touched/submitTried 用来控制「未碰过不报错」，与表单体验一致 */
export interface ValidateMemoryDraftOptions {
  submitTried?: boolean;
  touched?: Partial<Record<'title' | 'anchor' | 'content' | 'keywords', boolean>>;
}

/** 单个字段的错误文案（空串 = 无错） */
export function validateMemoryField(
  draft: MemoryDraft,
  field: 'title' | 'anchor' | 'content' | 'keywords',
  opts: ValidateMemoryDraftOptions = {},
): string {
  const show = opts.submitTried === true || opts.touched?.[field] === true;
  if (!show) return '';
  if (field === 'title') {
    const title = draft.title.trim();
    if (!title) return '标题不能为空';
    if (title.length > MEMORY_LIMITS.title) {
      return `标题不能超过 ${MEMORY_LIMITS.title} 字（当前 ${title.length} 字）`;
    }
    return '';
  }
  if (field === 'anchor') {
    const anchor = draft.anchor.trim();
    if (!anchor) return '记忆锚点不能为空（每条记忆仅 1 个锚点）';
    if (anchor.length > MEMORY_LIMITS.anchor) {
      return `锚点不能超过 ${MEMORY_LIMITS.anchor} 字（当前 ${anchor.length} 字）`;
    }
    if (anchor.includes('】') || /[\r\n]/.test(anchor)) return '锚点不能包含「】」或换行符';
    return '';
  }
  if (field === 'content') {
    if (!draft.content.trim()) return '记忆正文不能为空';
    if (draft.content.length > MEMORY_LIMITS.content) {
      const over = draft.content.length - MEMORY_LIMITS.content;
      return `正文不能超过 ${MEMORY_LIMITS.content} 字（当前 ${draft.content.length} 字，超出 ${over} 字）`;
    }
    return '';
  }
  // keywords
  if (draft.keywords.length > MEMORY_LIMITS.kwCount) {
    return `关键词最多 ${MEMORY_LIMITS.kwCount} 个（当前 ${draft.keywords.length} 个）`;
  }
  const tooLong = draft.keywords.find((k) => k.length > MEMORY_LIMITS.kwLen);
  if (tooLong) return `单个关键词不能超过 ${MEMORY_LIMITS.kwLen} 字：「${tooLong}」`;
  const bad = draft.keywords.find((k) => /[\r\n]/.test(k));
  if (bad !== undefined) return '关键词不能包含换行符';
  return '';
}

/** 全量校验：只返回当前应展示的错误（空对象 = 通过） */
export function validateMemoryDraft(draft: MemoryDraft, opts: ValidateMemoryDraftOptions = {}): MemoryDraftErrors {
  const errors: MemoryDraftErrors = {};
  for (const field of ['title', 'anchor', 'content', 'keywords'] as const) {
    const msg = validateMemoryField(draft, field, opts);
    if (msg) errors[field] = msg;
  }
  if (draft.associations.length > MEMORY_LIMITS.relCount) {
    errors.associations = `关联 wiki 文档不能超过 ${MEMORY_LIMITS.relCount} 篇（当前 ${draft.associations.length} 篇）`;
  }
  return errors;
}

/** 是否可提交（不看 touched：提交时所有字段都按必填校验） */
export function isMemoryDraftValid(draft: MemoryDraft): boolean {
  const errs = validateMemoryDraft(draft, { submitTried: true });
  return Object.keys(errs).length === 0;
}

/** 关键词归一：去首尾空白、忽略大小写去重（保留首次写法）、过滤空项 */
export function normalizeKeyword(raw: string, existing: readonly string[]): { ok: true; keyword: string } | { ok: false; error: string } {
  const keyword = raw.trim();
  if (!keyword) return { ok: false, error: '' };
  if (keyword.length > MEMORY_LIMITS.kwLen) {
    return { ok: false, error: `单个关键词不能超过 ${MEMORY_LIMITS.kwLen} 字（当前 ${keyword.length} 字）` };
  }
  if (/[\r\n]/.test(keyword)) return { ok: false, error: '关键词不能包含换行符' };
  if (existing.some((k) => k.toLowerCase() === keyword.toLowerCase())) {
    return { ok: false, error: `关键词「${keyword}」已存在（忽略大小写去重）` };
  }
  if (existing.length >= MEMORY_LIMITS.kwCount) {
    return { ok: false, error: `关键词最多 ${MEMORY_LIMITS.kwCount} 个，请先移除部分关键词` };
  }
  return { ok: true, keyword };
}

/**
 * 正文模板（落盘正文 = 用户正文 + 系统拼接的标题 / 锚点前缀 / 关键词行）。
 * 字数上限只统计 `content` 原文，不计系统拼接部分。
 */
export function buildMemoryMarkdown(m: Pick<MemoryDraft, 'title' | 'anchor' | 'content' | 'keywords'>): string {
  const lines = [`# ${m.title}`];
  if (m.anchor.trim()) {
    lines.push('', `【${m.anchor.trim()}】${m.content}`);
  } else {
    lines.push('', m.content);
  }
  const kws = m.keywords.filter((k) => k.trim().length > 0);
  if (kws.length > 0) lines.push('', `关键词：${kws.join('、')}`);
  return `${lines.join('\n')}\n`;
}

/** 同名 `.json`：承载稳定 id、单锚点、关键词元数据与关联坐标 */
export function buildMemoryJson(m: Pick<MemoryRecord, 'id' | 'title' | 'anchor' | 'keywords' | 'associations'>): string {
  return `${JSON.stringify({
    version: 1,
    id: m.id,
    title: m.title,
    anchor: m.anchor,
    keywords: m.keywords,
    associations: m.associations.map((a) => ({
      type: a.type,
      target: {
        ...(a.target.scope ? { scope: a.target.scope } : {}),
        group: a.target.group,
        relation: a.target.relation,
      },
    })),
  }, null, 2)}\n`;
}

/** 导出文件名：安全化标题 + 短 id 后缀（避免非法字符 / 重名覆盖） */
export function safeMemoryStem(m: Pick<MemoryRecord, 'id' | 'title'>): string {
  // 顺序：去控制字符与非法字符 → 截断 → 再去尾部点/空白（截断后可能重新出现）
  const base = m.title
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/[\\/:*?"<>|]/g, '_')
    .replace(/\.+$/, '')
    .trim()
    .slice(0, 40)
    .replace(/[\s.]+$/g, '') || 'memory';
  const suffix = m.id.replace(/[^a-zA-Z0-9]/g, '').slice(-4).toLowerCase();
  return `${base}--${suffix || 'mem'}`;
}

/** 新建记忆的本地临时 ID（真接口由后端签发稳定 ID；此处形状一致） */
export function newMemoryId(): string {
  const rand = Math.random().toString(36).slice(2, 10);
  const t = Date.now().toString(36).slice(-4);
  return `m_${rand}${t}`;
}

/** 关联坐标的唯一键 */
export function associationKey(a: MemoryAssociation): string {
  // 与 associationFingerprint 同口径：scope 参与键，避免跨库关联被误判为同一项
  return `${a.target.scope ?? ''}\u0000${a.target.group}\u0000${a.target.relation}`;
}

/** 是否已关联同一篇 wiki（按 group + relation，重复添加要拦） */
export function hasAssociation(list: readonly MemoryAssociation[], next: MemoryAssociation): boolean {
  const k = associationKey(next);
  return list.some((a) => associationKey(a) === k);
}

/** 一条记忆的新增/变更互斥归属（复用浏览页 docChangeKind 的 60s 规则） */
export function memoryChangeKind(m: Pick<MemoryRecord, 'createdAt' | 'updatedAt'>): MemoryKind {
  return docChangeKind({ createdAt: m.createdAt, updatedAt: m.updatedAt });
}

/** 窗口内是否命中某类归属（新增看 createdAt、变更看 updatedAt，互斥） */
export function matchesMemoryWindow(
  m: Pick<MemoryRecord, 'createdAt' | 'updatedAt'>,
  kind: MemoryKind,
  windowKey: MemoryWindowKey,
  now = Date.now(),
): boolean {
  if (memoryChangeKind(m) !== kind) return false;
  const ms = memoryWindowMeta(windowKey).ms;
  if (!Number.isFinite(ms)) return true;
  const t = kind === 'new' ? m.createdAt : m.updatedAt;
  return t >= now - ms;
}

/** 时间窗内的统计（记忆独立页统计卡 / tab 计数同源） */
export function computeMemoryStats(
  list: readonly MemoryListView[],
  windowKey: MemoryWindowKey,
  now = Date.now(),
): { total: number; newCount: number; updCount: number; unresolvedTargets: number; unresolvedMems: number } {
  let newCount = 0;
  let updCount = 0;
  let unresolvedTargets = 0;
  let unresolvedMems = 0;
  for (const m of list) {
    if (matchesMemoryWindow(m, 'new', windowKey, now)) newCount += 1;
    if (matchesMemoryWindow(m, 'updated', windowKey, now)) updCount += 1;
    if (m.unresolved > 0) {
      unresolvedTargets += m.unresolved;
      unresolvedMems += 1;
    }
  }
  return { total: list.length, newCount, updCount, unresolvedTargets, unresolvedMems };
}

/** 锚点 → 数量（按数量降序、同数量按中文序） */
export function computeAnchorCounts(list: readonly MemoryListView[]): Array<{ name: string; count: number }> {
  const map = new Map<string, number>();
  for (const m of list) {
    if (m.anchor) map.set(m.anchor, (map.get(m.anchor) ?? 0) + 1);
  }
  return [...map.entries()]
    .map(([name, count]) => ({ name, count }))
    .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name, 'zh-CN'));
}

export interface MemoryListFilter {
  tab: 'all' | MemoryKind;
  anchor: string;
  query: string;
  unresolvedOnly: boolean;
  windowKey: MemoryWindowKey;
  /** 冷热档位过滤（undefined = 全部；精确匹配，与浏览页 matchesDirHeat 同口径） */
  heatFilter?: HeatLevel;
  now?: number;
}

/** 列表筛选与排序（最近变动倒序） */
export function filterMemoryList(list: readonly MemoryListView[], f: MemoryListFilter): MemoryListView[] {
  const now = f.now ?? Date.now();
  const q = f.query.trim().toLowerCase();
  return list
    .filter((m) => {
      if (f.tab !== 'all' && !matchesMemoryWindow(m, f.tab, f.windowKey, now)) return false;
      if (f.anchor && m.anchor !== f.anchor) return false;
      if (f.unresolvedOnly && m.unresolved === 0) return false;
      if (f.heatFilter && (m.heat ?? 'unused') !== f.heatFilter) return false;
      if (q) {
        const hay = [m.title, m.content, m.anchor, m.keywords.join(' ')].join('\n').toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    })
    .sort((a, b) => b.updatedAt - a.updatedAt);
}

/** 关联文档候选（搜索当前 scope 的 wiki 文档）：按 group / relation 匹配，已选标记 added */
export function filterWikiCandidates(
  docs: ReadonlyArray<{ group: string; relation: string }>,
  query: string,
  selected: readonly MemoryAssociation[],
): Array<{ group: string; relation: string; added: boolean }> {
  const q = query.trim().toLowerCase();
  const chosen = new Set(selected.map((a) => associationKey(a)));
  return docs
    .filter((d) => !q || `${d.group}/${d.relation}`.toLowerCase().includes(q))
    .slice(0, MEMORY_LIMITS.candidatePreview)
    .map((d) => ({
      ...d,
      added: chosen.has(associationKey({ type: 'wiki', target: { group: d.group, relation: d.relation } })),
    }));
}

/** 相对时间（复用浏览页口径） */
export function memoryRelTime(ts: number): string {
  return relTime(ts);
}

/** 把变动记录按「日」分组（保持原顺序：调用方已按时间倒序） */
export function groupActivitiesByDay(
  activities: readonly MemoryActivity[],
  now = Date.now(),
): Array<{ label: string; items: MemoryActivity[] }> {
  const startOfToday = new Date(now);
  startOfToday.setHours(0, 0, 0, 0);
  const groups: Array<{ label: string; items: MemoryActivity[] }> = [];
  const index = new Map<string, number>();
  for (const a of activities) {
    const d = new Date(a.time);
    const dayStart = new Date(d);
    dayStart.setHours(0, 0, 0, 0);
    const diffDays = Math.round((startOfToday.getTime() - dayStart.getTime()) / 86_400_000);
    const md = `${d.getMonth() + 1} 月 ${d.getDate()} 日`;
    let label = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    if (diffDays === 0) label = `今天 · ${md}`;
    else if (diffDays === 1) label = `昨天 · ${md}`;
    const at = index.get(label);
    if (at === undefined) {
      index.set(label, groups.length);
      groups.push({ label, items: [a] });
    } else {
      groups[at]!.items.push(a);
    }
  }
  return groups;
}

/** 关联坐标的归一序列化（只比 type + target，忽略派生字段 `resolved`） */
function associationFingerprint(list: ReadonlyArray<MemoryAssociation>): string {
  return JSON.stringify(list.map((a) => ({
    type: a.type,
    scope: a.target.scope ?? '',
    group: a.target.group,
    relation: a.target.relation,
  })));
}

/** 关键词比较归一：忽略顺序（重排不算改动） */
function keywordsSignature(list: readonly string[]): string {
  return JSON.stringify([...list].map((k) => k.trim().toLowerCase()).sort());
}

/** 变更字段集合（唯一比较口径；describeDraftDiff / isDraftChanged 共用） */
export function memoryChangedFields(old: MemoryRecord, draft: MemoryDraft): string[] {
  const changed: string[] = [];
  if (old.title !== draft.title.trim()) changed.push('标题');
  if (old.anchor !== draft.anchor.trim()) changed.push('锚点');
  if (old.content.trim() !== draft.content.trim()) changed.push('正文');
  if (keywordsSignature(old.keywords) !== keywordsSignature(draft.keywords)) changed.push('关键词');
  if (associationFingerprint(old.associations) !== associationFingerprint(draft.associations)) changed.push('关联');
  return changed;
}

/** 变更字段摘要（编辑保存时写入变动记录的一句话） */
export function describeDraftDiff(old: MemoryRecord, draft: MemoryDraft): string {
  const changed = memoryChangedFields(old, draft);
  return changed.length > 0 ? changed.join('、') : '内容微调';
}

/** 与旧记录相比是否有实际改动（没有改动不必写变动记录） */
export function isDraftChanged(old: MemoryRecord, draft: MemoryDraft): boolean {
  return memoryChangedFields(old, draft).length > 0;
}

const pad2 = (n: number): string => String(n).padStart(2, '0');

/** 表格「最近变动」用短时间：MM-DD HH:mm */
export function formatMemoryShortTime(ts: number): string {
  const d = new Date(ts);
  return `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

/** 时间线用时分秒：HH:mm:ss */
export function formatMemoryClock(ts: number): string {
  const d = new Date(ts);
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
}
