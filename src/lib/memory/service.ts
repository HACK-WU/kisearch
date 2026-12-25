/**
 * 记忆服务（REQ-20261224-004）
 *
 * 唯一写入入口：Web 记忆页 / 记忆目录导入 / 回收站恢复。负责：
 * - 校验（P-01 限额 + 单锚点 + 关联坐标）与统一序列化（正文模板 + 同名 JSON）；
 * - 写 KB `__memory__` 组（内置标签 ki-mem-internal-v1 + 锚点编码标签 + lifecycle=wiki）；
 * - 写/读 `{kbDir}/.memory/` 结构化元数据与变动流水；
 * - 删除按 P-05=C1 进回收站（快照含 memorySnapshot）并清理同名 JSON；
 * - 列表/检索（带内置标签限定，可按锚点 contain_all 过滤；向量不可用降级全文）。
 */

import {
  anchorTag,
  isMemoryGroup,
  MEMORY_GROUP_KEY,
  MEMORY_TAG,
  MEMORY_ERR_NOT_FOUND,
  MEMORY_ERR_VALIDATION,
} from './constants.js';
import {
  buildMemoryMarkdown,
  describeDraftDiff,
  isDraftChanged,
  isUnsafeCoordSegment,
  newMemoryId,
  safeMemoryStem,
  validateMemoryDraft,
  withAssociationView,
  type MemoryActivity,
  type MemoryDraft,
  type MemoryListView,
  type MemoryRecord,
} from './model.js';
import {
  appendMemoryActivity,
  historyOf,
  readMemories,
  readMemoryActivities,
  writeMemories,
} from './store.js';
import { writeMemoryWikiSidecar, removeMemoryWikiSidecar } from './wiki.js';
import { withScopeWriteLock } from '../scope-write-lock.js';
import { readAllGroupCaches } from '../group-cache.js';
import { searchDocsInScope } from '../doc-search.js';
import { loadConfig, resolveScope } from '../config.js';
import { validateScope } from '../scope.js';

export class MemoryError extends Error {
  readonly code: string;
  readonly status: number;
  readonly details?: Record<string, unknown>;
  constructor(code: string, message: string, status = 400, details?: Record<string, unknown>) {
    super(message);
    this.name = 'MemoryError';
    this.code = code;
    this.status = status;
    if (details) this.details = details;
  }
}

/** 解析已有记忆的关联目标（排除记忆组本身） */
function buildResolver(scope: string): (group: string, relation: string) => boolean {
  const existing = new Set<string>();
  for (const [group, cache] of readAllGroupCaches(scope)) {
    if (isMemoryGroup(group)) continue;
    for (const rel of cache.hot_relations ?? []) existing.add(`${group}\u0000${rel.text}`);
  }
  return (group, relation) => existing.has(`${group}\u0000${relation}`) && !isMemoryGroup(group);
}

export function listMemories(scope: string): MemoryListView[] {
  const resolved = buildResolver(scope);
  const activities = readMemoryActivities(scope);
  return readMemories(scope).map((rec) => {
    // history 以变动流水为准（元数据里存的只作兜底）
    const history = historyOf(activities, rec.id);
    const merged: MemoryRecord = { ...rec, history: history.length > 0 ? history : rec.history };
    return withAssociationView(merged, resolved);
  });
}

export function listActivities(scope: string): MemoryActivity[] {
  return readMemoryActivities(scope);
}

/** 现有记录保证有 relationKey（历史迁移兜底） */
function ensureRelationKey(rec: MemoryRecord): string {
  return rec.relationKey || safeMemoryStem(rec);
}

function uniqueRelationKey(scope: string, desired: string): string {
  const all = readMemories(scope);
  const taken = new Set(all.map((r) => ensureRelationKey(r)));
  if (!taken.has(desired)) return desired;
  let i = 2;
  while (taken.has(`${desired}-${i}`)) i += 1;
  return `${desired}-${i}`;
}

function memoryTags(anchor: string): string {
  // 内置标签 + 锚点编码标签（全小写 / 编码后无逗号空格，过滤器安全）
  return `${MEMORY_TAG},${anchorTag(anchor)}`;
}

async function writeMemoryToKb(params: {
  scope: string;
  relation: string;
  body: string;
  anchor: string;
}): Promise<void> {
  const { writeMemoryRelation } = await import('../../sync-relation.js');
  const res = await writeMemoryRelation({
    scope: params.scope,
    group: MEMORY_GROUP_KEY,
    relation: params.relation,
    moduleInfo: params.body,
    tags: memoryTags(params.anchor),
  });
  if (!res.ok) {
    throw new MemoryError('MEMORY_WRITE_FAILED', `记忆写入知识库失败：${res.error}`, 500);
  }
}

export interface MutateOptions {
  actor?: string;
  via?: string;
}

/** 新建记忆（调用方无需持锁；本函数内部取 scope 写锁） */
export async function createMemory(scopeInput: string, draft: MemoryDraft, opts: MutateOptions = {}): Promise<MemoryListView> {
  const scope = resolveScope(loadConfig(), scopeInput);
  validateScope(scope);
  const v = validateMemoryDraft(draft);
  if (!v.ok) {
    const first = v.errors.title ?? v.errors.anchor ?? v.errors.content ?? v.errors.keywords ?? v.errors.associations ?? '校验失败';
    throw new MemoryError(MEMORY_ERR_VALIDATION, first, 400, { errors: v.errors });
  }
  const normalized = v.normalized;
  return withScopeWriteLock(scope, 'memory-save', async () => {
    const records = readMemories(scope);
    const now = Date.now();
    const id = newMemoryId(now);
    const relationKey = uniqueRelationKey(scope, safeMemoryStem({ id, title: normalized.title }));
    const body = buildMemoryMarkdown(normalized);
    const rec: MemoryRecord = {
      id,
      title: normalized.title,
      anchor: normalized.anchor,
      content: normalized.content,
      keywords: normalized.keywords,
      associations: normalized.associations,
      createdAt: now,
      updatedAt: now,
      scope,
      source: opts.via ?? 'Web 记忆页',
      relationKey,
      history: [],
    };
    const activity: MemoryActivity = {
      id: `act_${now.toString(36)}_${Math.random().toString(36).slice(2, 8)}`,
      memoryId: id,
      title: rec.title,
      anchor: rec.anchor,
      kind: 'new',
      text: `新建记忆；锚点「${rec.anchor}」，关键词 ${rec.keywords.length} 个，关联 wiki ${rec.associations.length} 篇`,
      time: now,
      actor: opts.actor ?? '管理员',
      via: opts.via ?? 'Web 记忆页',
      scope,
    };
    // 先落元数据再写 KB：元数据落盘失败时不会留下「KB 有、元数据无」的孤立关系；
    // KB 写入失败则回滚元数据（两侧同写同败）
    const priorRecords = records.slice();
    records.unshift(rec);
    writeMemories(scope, records);
    try {
      await writeMemoryToKb({ scope, relation: relationKey, body, anchor: normalized.anchor });
    } catch (err) {
      writeMemories(scope, priorRecords);
      throw err;
    }
    writeMemoryWikiSidecar(scope, relationKey);
    appendMemoryActivity(scope, activity);
    const resolved = buildResolver(scope);
    return withAssociationView({ ...rec, history: [activity] }, resolved);
  });
}

export async function updateMemory(
  scopeInput: string,
  id: string,
  draft: MemoryDraft,
  opts: MutateOptions = {},
): Promise<{ memory: MemoryListView; changed: boolean }> {
  const scope = resolveScope(loadConfig(), scopeInput);
  validateScope(scope);
  const v = validateMemoryDraft(draft);
  if (!v.ok) {
    const first = v.errors.title ?? v.errors.anchor ?? v.errors.content ?? v.errors.keywords ?? v.errors.associations ?? '校验失败';
    throw new MemoryError(MEMORY_ERR_VALIDATION, first, 400, { errors: v.errors });
  }
  const normalized = v.normalized;
  return withScopeWriteLock(scope, 'memory-save', async () => {
    const records = readMemories(scope);
    const idx = records.findIndex((r) => r.id === id);
    if (idx < 0) throw new MemoryError(MEMORY_ERR_NOT_FOUND, '记忆不存在或已被删除', 404);
    const old = records[idx]!;
    const oldForCompare: MemoryRecord = {
      ...old,
      keywords: old.keywords ?? [],
      associations: old.associations ?? [],
    };
    const changed = isDraftChanged(oldForCompare, normalized);
    const relationKey = old.relationKey || safeMemoryStem(old);
    if (!changed) {
      const resolved = buildResolver(scope);
      const memory = withAssociationView({ ...oldForCompare, relationKey }, resolved);
      return { memory, changed: false };
    }
    const now = Date.now();
    const body = buildMemoryMarkdown(normalized);
    const updated: MemoryRecord = {
      ...oldForCompare,
      title: normalized.title,
      anchor: normalized.anchor,
      content: normalized.content,
      keywords: normalized.keywords,
      associations: normalized.associations,
      updatedAt: now,
      relationKey,
    };
    const delta = describeDraftDiff(oldForCompare, normalized);
    const activity: MemoryActivity = {
      id: `act_${now.toString(36)}_${Math.random().toString(36).slice(2, 8)}`,
      memoryId: updated.id,
      title: updated.title,
      anchor: updated.anchor,
      kind: 'updated',
      text: `修改了${delta}`,
      time: now,
      actor: opts.actor ?? '管理员',
      via: opts.via ?? 'Web 记忆页',
      scope,
    };
    // 先落元数据再写 KB；KB 失败回滚元数据，避免两侧分叉
    const priorRecords = records.slice();
    records[idx] = updated;
    writeMemories(scope, records);
    try {
      await writeMemoryToKb({ scope, relation: relationKey, body, anchor: normalized.anchor });
    } catch (err) {
      writeMemories(scope, priorRecords);
      throw err;
    }
    writeMemoryWikiSidecar(scope, relationKey);
    appendMemoryActivity(scope, activity);
    const resolved = buildResolver(scope);
    return { memory: withAssociationView({ ...updated, history: [activity, ...oldForCompare.history] }, resolved), changed: true };
  });
}

/** 删除记忆：C1 移入回收站（快照含 memorySnapshot 与关联），清理 KB/索引/JSON */
export async function deleteMemory(scopeInput: string, id: string, opts: MutateOptions = {}): Promise<MemoryListView> {
  const scope = resolveScope(loadConfig(), scopeInput);
  validateScope(scope);
  return withScopeWriteLock(scope, 'memory-delete', async () => {
    const records = readMemories(scope);
    const idx = records.findIndex((r) => r.id === id);
    if (idx < 0) throw new MemoryError(MEMORY_ERR_NOT_FOUND, '记忆不存在或已被删除', 404);
    const rec = records[idx]!;
    const relationKey = rec.relationKey || safeMemoryStem(rec);
    const resolvedBefore = buildResolver(scope);
    const snapshot = withAssociationView(rec, resolvedBefore);
    const { executeDeleteRelationLocal } = await import('../../delete-relation.js');
    const outcome = await executeDeleteRelationLocal({
      scope,
      group: MEMORY_GROUP_KEY,
      relation: relationKey,
      trashReason: 'manual',
      memorySnapshot: rec as unknown as Record<string, unknown>,
      internalMemoryDelete: true,
    });
    if (!outcome.ok) {
      throw new MemoryError('MEMORY_DELETE_FAILED', `删除记忆失败：${outcome.error}`, 500);
    }
    records.splice(idx, 1);
    writeMemories(scope, records);
    removeMemoryWikiSidecar(scope, relationKey);
    const now = Date.now();
    appendMemoryActivity(scope, {
      id: `act_${now.toString(36)}_${Math.random().toString(36).slice(2, 8)}`,
      memoryId: rec.id,
      title: rec.title,
      anchor: rec.anchor,
      kind: 'deleted',
      text: '移入回收站（元数据与关联快照随条目保留）',
      time: now,
      actor: opts.actor ?? '管理员',
      via: opts.via ?? 'Web 记忆页',
      scope,
    });
    return snapshot;
  });
}

/** 校验记忆快照形状（磁盘数据不可信）：返回错误原因；null 表示可用。trash-service 预检与还原共用 */
export function validateMemorySnapshotShape(snapshot: unknown): string | null {
  if (!snapshot || typeof snapshot !== 'object') return '缺少记忆元数据快照（memorySnapshot）';
  const s = snapshot as { id?: unknown; title?: unknown; relationKey?: unknown };
  if (typeof s.id !== 'string' || !s.id.trim()) return '记忆元数据快照不完整（缺 id）';
  if (typeof s.title !== 'string') return '记忆元数据快照不完整（缺 title）';
  if (s.relationKey !== undefined && (typeof s.relationKey !== 'string' || !s.relationKey.trim() || isUnsafeCoordSegment(s.relationKey) || s.relationKey.includes('/') || s.relationKey.includes('\\'))) {
    return '记忆元数据快照的 relationKey 非法（含路径分隔或 ..）';
  }
  return null;
}

/** 回收站恢复时由 trash-service 回调：把 memorySnapshot 写回记忆元数据 */
export function restoreMemoryRecordFromSnapshot(scope: string, snapshot: MemoryRecord): void {
  const shapeIssue = validateMemorySnapshotShape(snapshot);
  if (shapeIssue) throw new Error(shapeIssue);
  const records = readMemories(scope);
  const idx = records.findIndex((r) => r.id === snapshot.id);
  const restored: MemoryRecord = {
    ...snapshot,
    scope,
    // relationKey 不可信时按安全规则重建，防止写/删越出 memories/ 目录
    relationKey: snapshot.relationKey && !isUnsafeCoordSegment(snapshot.relationKey) && !snapshot.relationKey.includes('/')
      ? snapshot.relationKey
      : safeMemoryStem(snapshot),
    keywords: snapshot.keywords ?? [],
    associations: snapshot.associations ?? [],
    history: snapshot.history ?? [],
  };
  if (idx >= 0) records[idx] = restored;
  else records.unshift(restored);
  writeMemories(scope, records);
  writeMemoryWikiSidecar(scope, restored.relationKey);
}

export interface WikiCandidate {
  group: string;
  relation: string;
}

export function listWikiCandidates(scopeInput: string, query: string): WikiCandidate[] {
  const scope = resolveScope(loadConfig(), scopeInput);
  validateScope(scope);
  const q = query.trim().toLowerCase();
  const hits = searchDocsInScope(scope, query, {
    limit: 200,
    filter: (hit) => !isMemoryGroup(hit.group),
  });
  const out: WikiCandidate[] = [];
  const seen = new Set<string>();
  for (const hit of hits) {
    const key = `${hit.group}\u0000${hit.name}`;
    if (seen.has(key)) continue;
    if (q && !`${hit.group}/${hit.name}`.toLowerCase().includes(q)) continue;
    seen.add(key);
    out.push({ group: hit.group, relation: hit.name });
    if (out.length >= 50) break;
  }
  return out;
}

/** 记忆检索（REQ-04）：内置标签 T + 可选锚点 contain_all；向量不可用降级全文并回传降级原因 */
export async function searchMemories(
  scopeInput: string,
  query: string,
  anchor?: string,
): Promise<{ items: MemoryListView[]; mode: 'hybrid' | 'fulltext'; degradedReason?: string }> {
  const scope = resolveScope(loadConfig(), scopeInput);
  validateScope(scope);
  const q = query.trim();
  const all = listMemories(scope);
  // 无查询词：直接返回元数据列表（按锚点过滤可选）
  if (!q) {
    const items = anchor ? all.filter((m) => m.anchor === anchor) : all;
    return { items, mode: 'hybrid' };
  }
  const tagsAll = [MEMORY_TAG, ...(anchor ? [anchorTag(anchor)] : [])];
  const { getRelationMap } = await import('../relation-map.js');
  const hitRelationKeys = (hits: Array<{ memoryId?: string; ftsId?: string }>): string[] => {
    const map = getRelationMap(scope);
    const out: string[] = [];
    for (const h of hits) {
      const key = h.ftsId ?? h.memoryId;
      const meta = key ? map.get(key) : undefined;
      if (meta && isMemoryGroup(meta.group) && meta.relation) out.push(meta.relation);
    }
    return out;
  };
  let ids: string[] = [];
  let mode: 'hybrid' | 'fulltext' = 'hybrid';
  let degradedReason: string | undefined;
  /** 本轮是否已经执行过全文检索（已执行则不再重复补检） */
  let fullTextRan = false;
  try {
    const { vectorSearch, fullTextSearch, ensureVectorAvailable } = await import('../vector-client.js');
    const avail = await ensureVectorAvailable(scope);
    if (!avail.available) {
      mode = 'fulltext';
      degradedReason = `向量检索不可用（${avail.reason || '未检测到向量服务'}），已降级为全文检索`;
    } else {
      const hits = await vectorSearch({
        scope,
        query: q,
        limit: 50,
        tagsAll,
        // embedding 查询失败（超时/网络）时 vectorSearch 内部降级为全文检索并已返回 FTS 命中，这里同步标降级
        onDegrade: (reason) => {
          mode = 'fulltext';
          degradedReason = reason;
          fullTextRan = true;
        },
      });
      ids = hitRelationKeys(hits);
      if (!fullTextRan && ids.length === 0) {
        const fts = await fullTextSearch({ scope, query: q, limit: 50, tagsAll });
        fullTextRan = true;
        const ftsIds = hitRelationKeys(fts);
        if (ftsIds.length > 0) {
          ids = ftsIds;
          mode = 'fulltext';
          degradedReason = '向量检索无命中，已用全文检索补充';
        }
      }
    }
  } catch (err) {
    mode = 'fulltext';
    degradedReason = `向量检索不可用（${(err as Error).message}），已降级为全文检索`;
  }
  if (mode === 'fulltext' && !fullTextRan) {
    try {
      const { fullTextSearch } = await import('../vector-client.js');
      const fts = await fullTextSearch({ scope, query: q, limit: 50, tagsAll });
      ids = hitRelationKeys(fts);
    } catch (err) {
      degradedReason = `${degradedReason ?? ''}；全文检索失败：${(err as Error).message}`.trim();
    }
  }
  const hitKeys = new Set(ids);
  // 锚点标签经小写/编码后可能大小写折叠；带查询词时同样按元数据 anchor 精确二次确认（与无查询词分支同口径）
  const items = all.filter((m) => hitKeys.has(m.relationKey || safeMemoryStem(m)) && (!anchor || m.anchor === anchor));
  return { items, mode, ...(degradedReason ? { degradedReason } : {}) };
}
