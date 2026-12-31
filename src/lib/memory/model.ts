/**
 * 记忆领域模型（REQ-20261224-004）
 *
 * 纯函数：字段限额校验、关键词归一、安全文件键、正文模板与同名 JSON 序列化、
 * 新增/变更互斥归属。与前端 `web/src/lib/memoryModel.ts` 同一口径；
 * 所有内存/磁盘读写由 `store.ts` / `service.ts` 承担。
 */

import crypto from 'node:crypto';
import { MEMORY_LIMITS } from './constants.js';

/** 关联目标坐标：首版只支持 wiki（`group + relation` 稳定坐标，跨环境可解析） */
export interface MemoryAssociationTarget {
  /** 预留：跨库关联时的成员库名；首版不生成 */
  scope?: string;
  group: string;
  relation: string;
}

export interface MemoryAssociation {
  type: 'wiki';
  target: MemoryAssociationTarget;
}

export type MemoryActivityKind = 'new' | 'updated' | 'deleted';

/** 来源会话集合归一（trim、去空、去重、上限 50） */
export function normalizeSourceThreads(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const s = item.trim();
    if (!s || seen.has(s)) continue;
    seen.add(s);
    out.push(s);
    if (out.length >= 50) break;
  }
  return out;
}

export interface MemoryActivity {
  id: string;
  memoryId: string;
  title: string;
  anchor: string;
  kind: MemoryActivityKind;
  /** 变更字段说明 */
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
  anchor: string;
  content: string;
  keywords: string[];
  associations: MemoryAssociation[];
  createdAt: number;
  updatedAt: number;
  scope: string;
  /** 来源渠道展示文案 */
  source: string;
  /**
   * KB 内 `__memory__` 组下的 Relation 名 / 文件键（创建时由 安全标题 + 短 id 生成，
   * 之后**保持稳定**：改名只改 title 与正文模板，不搬动 Relation，避免索引/关联漂移）。
   */
  relationKey: string;
  /** 单条记忆的变动留痕（倒序，最多保留最近 N 条） */
  history: MemoryActivity[];
  /**
   * 来源会话集合（自动记忆转永久后仍保留来源限制；事件 #28）：命中这些会话时不自动回推。
   * 注意：仅 `createMemory` 写入；记忆导入/导出包（`buildMemoryJson`）暂不携带该字段，导出再导入后转为普通人工记忆。
   */
  sourceThreads?: string[];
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

export function validateMemoryDraft(draft: MemoryDraft): { ok: true; normalized: MemoryDraft } | { ok: false; errors: MemoryDraftErrors } {
  const errors: MemoryDraftErrors = {};
  const title = String(draft.title ?? '').trim();
  const anchor = String(draft.anchor ?? '').trim();
  const content = String(draft.content ?? '');
  if (!title) errors.title = '标题不能为空';
  else if (title.length > MEMORY_LIMITS.title) errors.title = `标题不能超过 ${MEMORY_LIMITS.title} 字（当前 ${title.length} 字）`;

  if (!anchor) errors.anchor = '记忆锚点不能为空（每条记忆仅 1 个锚点）';
  else if (anchor.length > MEMORY_LIMITS.anchor) errors.anchor = `锚点不能超过 ${MEMORY_LIMITS.anchor} 字（当前 ${anchor.length} 字）`;
  else if (anchor.includes('】') || /[\r\n]/.test(anchor)) errors.anchor = '锚点不能包含「】」或换行符';

  if (!content.trim()) errors.content = '记忆正文不能为空';
  else if (content.length > MEMORY_LIMITS.content) {
    const over = content.length - MEMORY_LIMITS.content;
    errors.content = `正文不能超过 ${MEMORY_LIMITS.content} 字（当前 ${content.length} 字，超出 ${over} 字）`;
  }

  // 关键词归一：trim、过滤空项、忽略大小写去重保留首次写法
  const rawKeywords = Array.isArray(draft.keywords) ? draft.keywords : [];
  const keywords: string[] = [];
  const seen = new Set<string>();
  for (const raw of rawKeywords) {
    const kw = String(raw ?? '').trim();
    if (!kw) continue;
    if (kw.length > MEMORY_LIMITS.kwLen) {
      errors.keywords = `单个关键词不能超过 ${MEMORY_LIMITS.kwLen} 字：「${kw}」`;
      break;
    }
    if (/[\r\n]/.test(kw)) {
      errors.keywords = '关键词不能包含换行符';
      break;
    }
    const lower = kw.toLowerCase();
    if (seen.has(lower)) continue;
    seen.add(lower);
    keywords.push(kw);
  }
  if (!errors.keywords) {
    if (keywords.length > MEMORY_LIMITS.kwCount) {
      errors.keywords = `关键词最多 ${MEMORY_LIMITS.kwCount} 个（当前 ${keywords.length} 个）`;
    }
  }

  const rawAssoc = Array.isArray(draft.associations) ? draft.associations : [];
  const associations: MemoryAssociation[] = [];
  const assocSeen = new Set<string>();
  for (const item of rawAssoc) {
    if (!item || item.type !== 'wiki') continue;
    const group = String(item.target?.group ?? '').trim();
    const relation = String(item.target?.relation ?? '').trim();
    if (!group || !relation) continue;
    // 目标坐标安全校验：禁绝对路径 / 反斜杠 / `..` 段（导入时同口径）
    if (isUnsafeCoordSegment(group) || isUnsafeCoordSegment(relation)) {
      errors.associations = `关联坐标非法：${group}/${relation}`;
      break;
    }
    const target: MemoryAssociationTarget = {
      ...(item.target.scope ? { scope: String(item.target.scope).trim() } : {}),
      group,
      relation,
    };
    const key = associationKey({ type: 'wiki', target });
    if (assocSeen.has(key)) continue;
    assocSeen.add(key);
    associations.push({ type: 'wiki', target });
  }
  if (!errors.associations && associations.length > MEMORY_LIMITS.relCount) {
    errors.associations = `关联 wiki 文档不能超过 ${MEMORY_LIMITS.relCount} 篇（当前 ${associations.length} 篇）`;
  }

  if (Object.keys(errors).length > 0) return { ok: false, errors };
  return {
    ok: true,
    normalized: { title, anchor, content: content.trim(), keywords, associations },
  };
}

export function isUnsafeCoordSegment(seg: string): boolean {
  if (!seg || seg.startsWith('/') || seg.includes('\\')) return true;
  // 有意从严：坐标里任何位置出现 `..` 一律拒绝（含 `a..b` 这类合法名），确保不会拼出穿越路径
  return seg.includes('..');
}

/** 新建记忆的稳定 ID：`m_` + 时间序 + 随机（跨改名 / 跨环境不变） */
export function newMemoryId(now: number = Date.now()): string {
  const rand = crypto.randomBytes(6).toString('hex');
  const t = now.toString(36).padStart(8, '0').slice(-8);
  return `m_${t}${rand}`;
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

/**
 * 落盘正文模板（= local KB 里的 moduleInfo 原文）：
 * `# {title}` + 空行 + `【{anchor}】{content}` + 空行 + `关键词：...`。
 * 字数上限只统计 `content`，不把系统拼接部分算进用户额度。
 */
export function buildMemoryMarkdown(m: Pick<MemoryDraft, 'title' | 'anchor' | 'content' | 'keywords'>): string {
  const lines = [`# ${m.title}`];
  if (m.anchor.trim()) lines.push('', `【${m.anchor.trim()}】${m.content}`);
  else lines.push('', m.content);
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

/** 解析同名 `.json`（导入 / 导出对账用）：失败时返回错误信息，不静默降级 */
export function parseMemoryJson(
  raw: string,
): { ok: true; value: Pick<MemoryRecord, 'id' | 'title' | 'anchor' | 'keywords' | 'associations'> } | { ok: false; error: string } {
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch (err) {
    return { ok: false, error: `JSON 解析失败：${(err as Error).message}` };
  }
  if (!data || typeof data !== 'object') return { ok: false, error: 'JSON 顶层不是对象' };
  const obj = data as Record<string, unknown>;
  const id = typeof obj.id === 'string' ? obj.id.trim() : '';
  if (!id) return { ok: false, error: '缺少 id 字段' };
  if (id.includes('/') || id.includes('\\') || id.includes('..')) return { ok: false, error: `id 含非法字符：${id}` };
  const title = typeof obj.title === 'string' ? obj.title : '';
  const anchor = typeof obj.anchor === 'string' ? obj.anchor : '';
  const keywords = Array.isArray(obj.keywords) ? obj.keywords.filter((k): k is string => typeof k === 'string') : [];
  const associations: MemoryAssociation[] = [];
  const rawAssoc = Array.isArray(obj.associations) ? obj.associations : [];
  for (const item of rawAssoc) {
    if (!item || typeof item !== 'object') continue;
    const a = item as Record<string, unknown>;
    if (a.type !== 'wiki') continue; // 未知关联类型：首版不解析，由调用方保留原始 JSON 的版本演进提示
    const target = (a.target ?? {}) as Record<string, unknown>;
    const group = typeof target.group === 'string' ? target.group.trim() : '';
    const relation = typeof target.relation === 'string' ? target.relation.trim() : '';
    if (!group || !relation) continue;
    if (isUnsafeCoordSegment(group) || isUnsafeCoordSegment(relation)) {
      return { ok: false, error: `关联坐标非法：${group}/${relation}` };
    }
    associations.push({
      type: 'wiki',
      target: {
        ...(typeof target.scope === 'string' && target.scope.trim() ? { scope: target.scope.trim() } : {}),
        group,
        relation,
      },
    });
  }
  return { ok: true, value: { id, title, anchor, keywords, associations } };
}

export function associationKey(a: MemoryAssociation): string {
  return `${a.target.group}\u0000${a.target.relation}`;
}

export function associationsFingerprint(list: ReadonlyArray<MemoryAssociation>): string {
  return JSON.stringify(list.map((a) => ({
    type: a.type,
    scope: a.target.scope ?? '',
    group: a.target.group,
    relation: a.target.relation,
  })));
}

/** 变更字段摘要（编辑保存时写入变动记录的一句话） */
export function describeDraftDiff(old: MemoryRecord, draft: MemoryDraft): string {
  const changed: string[] = [];
  if (old.title !== draft.title.trim()) changed.push('标题');
  if (old.anchor !== draft.anchor.trim()) changed.push('锚点');
  if (old.content.trim() !== draft.content.trim()) changed.push('正文');
  if (JSON.stringify(old.keywords) !== JSON.stringify(draft.keywords)) changed.push('关键词');
  if (associationsFingerprint(old.associations) !== associationsFingerprint(draft.associations)) changed.push('关联');
  return changed.length > 0 ? changed.join('、') : '内容微调';
}

export function isDraftChanged(old: MemoryRecord, draft: MemoryDraft): boolean {
  return old.title !== draft.title.trim()
    || old.anchor !== draft.anchor.trim()
    || old.content.trim() !== draft.content.trim()
    || JSON.stringify(old.keywords) !== JSON.stringify(draft.keywords)
    || associationsFingerprint(old.associations) !== associationsFingerprint(draft.associations);
}

/** 关联目标解析状态（视图派生字段，不参与保存） */
export interface MemoryAssociationView extends MemoryAssociation {
  resolved: boolean;
}

export interface MemoryListView extends Omit<MemoryRecord, 'associations'> {
  associations: MemoryAssociationView[];
  unresolved: number;
  associationTotal: number;
  /** 冷热档位（REQ-20261225-003 · S-04）：由 relation-heat 分档下发；缺省按 unused 处理 */
  heat?: import('../relation-heat.js').HeatLevel;
}

/** 给前端列表 / 详情补关联解析态 */
export function withAssociationView(
  rec: MemoryRecord,
  isWikiTargetResolved: (group: string, relation: string) => boolean,
): MemoryListView {
  let unresolved = 0;
  const associations: MemoryAssociationView[] = rec.associations.map((a) => {
    const resolved = isWikiTargetResolved(a.target.group, a.target.relation);
    if (!resolved) unresolved += 1;
    return { ...a, resolved };
  });
  return { ...rec, associations, unresolved, associationTotal: rec.associations.length };
}
