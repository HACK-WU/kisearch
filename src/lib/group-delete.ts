/**
 * group-delete.ts — 唯一删组 core（REQ-20261019-005 / S-01）
 *
 * planGroupDelete：只读预览，零写入。
 * executeGroupDelete：写锁 + 迁移守卫 + 两段元数据提交窗口 + 向量/FTS 清理。
 *
 * 约束：
 * - 只精确匹配路径，不做语义补全；
 * - 组级删除不触碰 source.dir / wiki 目标目录（D3/D4）；
 * - 元数据窗口内只做小 JSON 写，大目录 rmSync 在窗口外；
 * - 向量/FTS 失败不抛错，返回 degraded + orphanIds。
 */

import fs from 'node:fs';
import path from 'node:path';
import { readJson, readGroupIndex, writeJson } from '../lib/store.js';
import {
  getGroupIndexPath,
  getRelationsCachePath,
  getKbDir,
  getLocalKbDir,
  validateScope,
  migrateGroupIndex,
} from '../lib/scope.js';
import { loadConfig, resolveScope } from '../lib/config.js';
import { resolveWikiGroupPath } from './wiki-doc-path.js';
import { unlinkDir, countMdFilesInDir } from './wiki-sync.js';
import { withScopeWriteLock } from '../lib/scope-write-lock.js';
import {
  assertNoPendingVectorMigration,
  vectorDelete,
  generateDocId,
} from '../lib/vector-client.js';
import { ftsDeleteByIds } from '../lib/fts-client.js';
import { getSharedOperationCoordinator } from '../lib/operation-coordinator.js';
import { activeDrafts } from '../lib/relation-edit-draft.js';
import {
  listGroupPaths,
  loadGroupCache,
  deleteGroupCache,
  hasShardedLayout,
  loadCacheShape,
} from '../lib/group-cache.js';
import type { Relation } from './scoring.js';
import { callDaemon, shouldUseDaemonClient } from '../lib/daemon-client.js';
import { moveGroupToTrash } from './trash-service.js';
import { isMemoryGroup, MEMORY_UI_HINT } from './memory/constants.js';
import { removeTrashItem, readTrashItem, updateTrashItemMeta, type TrashReason } from './trash-store.js';

export interface GroupDeleteOptions {
  scope?: string;
  path: string;
  /** MCP 空节点删除：仅允许无子组、无 relation、无 KB 文件 */
  requireEmpty?: boolean;
  /**
   * 是否入站（REQ-20261123-005 · S03，默认 true）。
   * 仅用于观测期应急回滚：`false` 或 `KI_TRASH_DISABLED=1` 时走旧行为（物理删，不可恢复）。
   */
  trashEnabled?: boolean;
}

export interface GroupDeleteTargets {
  groups: string[];          // 自身 + 全部子组
  relations: number;
  kbDir: string;
  kbFiles: number;
  assets: number;
  vectors: number;
  ftsDocs: number;
  emptyParents: string[];
  /** S-03：将被删除的 wiki 目录（null = 未配置 wiki 回写） */
  wikiDir: string | null;
  /** S-03：该目录下 .md 数量（null = 未配置） */
  wikiFiles: number | null;
}

export interface GroupDeletePlan {
  ok: true;
  scope: string;
  path: string;
  exists: true;
  willDelete: GroupDeleteTargets;
  hint: string;
}

export type GroupDeleteErrorCode =
  | 'INVALID_PATH'
  | 'GROUP_NOT_FOUND'
  | 'SCOPE_NOT_INITIALIZED'
  | 'GROUP_NOT_EMPTY'
  | 'DRAFT_IN_PROGRESS'
  /** S-03：根组整组删除被拒（wiki 目录 == wiki 根，会清空整个仓库） */
  | 'GROUP_ROOT_NOT_DELETABLE'
  | 'MEMORY_GROUP_RESERVED'
  | 'SCOPE_OPERATION_BUSY'
  | 'VECTOR_MIGRATION_PENDING'
  /** 回收站入站失败：组快照写不出来，整组删除已中止（未删除任何数据） */
  | 'TRASH_WRITE_FAILED';

export interface GroupDeleteError {
  ok: false;
  scope: string;
  path: string;
  code: GroupDeleteErrorCode;
  error: string;
  candidates?: string[];
  detail?: Record<string, unknown>;
}

export interface GroupDeleteResult {
  ok: boolean;
  scope: string;
  path: string;
  deleted: {
    groups: string[];
    relations: number;
    kbDir: boolean;
    tree: boolean;
    /** S-03：wiki 目录是否已删除（true 含「本来就不存在」） */
    wikiDir?: boolean;
    /** S-03：本次删掉的 .md 数量 */
    wikiFiles?: number;
  };
  /** S-03：wiki 删除的非致命问题（失败只降级不回滚，KB 已删） */
  wikiWarning?: string;
  vectors: {
    deleted: number;
    failed: number;
    skipped: number;
    orphanIds: string[];
    /** 内容向量因「同一 docId 仍被存活组引用」而保留的条数（同内容跨组共享） */
    sharedContentKept?: number;
  };
  fts: { deleted: number; failed: number; orphanIds: string[] };
  degraded: boolean;
  warnings: string[];
  error?: string;
  code?: GroupDeleteErrorCode;
  /**
   * 入站回执（REQ-20261123-005 · S03）：进站成功才有。
   * `trashEnabled=false` / `KI_TRASH_DISABLED=1` 时不出现 —— 此时删除不可恢复。
   */
  trash?: {
    dirName: string;
    reason: TrashReason;
    expiresAt: number;
    ttlDays: number;
    /** 快照里的篇数（取「分片键 ∪ KB 键」并集后的真实数量） */
    docs: number;
    /** 被删组连同子组的节点数 */
    groups: number;
  };
}

interface TreeGroups {
  [key: string]: TreeGroups;
}

interface CacheRelation extends Relation {
  sourcePath?: string;
}

function errResult(
  scope: string,
  rawPath: string,
  code: GroupDeleteErrorCode,
  error: string,
  extra?: { candidates?: string[]; detail?: Record<string, unknown> },
): GroupDeleteError {
  return { ok: false, scope, path: rawPath, code, error, ...extra };
}

/** 归一化并校验组路径；非法时抛 Error（由调用方转 INVALID_PATH） */
export function normalizeGroupPath(raw: string): string {
  if (typeof raw !== 'string') throw new Error('路径必须是字符串');
  let decoded = raw.trim();
  if (!decoded) throw new Error('路径不能为空');
  try {
    decoded = decodeURIComponent(decoded);
  } catch {
    throw new Error(`路径包含非法编码：${raw}`);
  }
  decoded = decoded.trim();
  if (!decoded) throw new Error('路径不能为空');
  if (decoded.includes('\0')) throw new Error('路径包含 NUL 字符');
  if (decoded.includes('\\')) throw new Error('路径不能包含反斜杠');
  const segs = decoded.split('/').filter((s, i, arr) => {
    // 允许首尾斜杠，但中间的空段一律拒绝
    if (s !== '') return true;
    if (i === 0 || i === arr.length - 1) return false;
    throw new Error('路径包含空段');
  });
  if (segs.length === 0) throw new Error('路径不能为空');
  for (const seg of segs) {
    if (seg === '.' || seg === '..') throw new Error(`路径不能包含 "${seg}"`);
    if (seg.trim() !== seg) throw new Error('路径段不能包含首尾空白');
  }
  return segs.join('/');
}

function walkTree(node: TreeGroups, prefix: string, out: string[]): void {
  for (const [name, child] of Object.entries(node)) {
    const p = prefix ? `${prefix}/${name}` : name;
    out.push(p);
    if (child && typeof child === 'object') walkTree(child, p, out);
  }
}

/**
 * 纯读取得归一化后的 Group 树（legacy `roots` → `groups`，**不写盘**）。
 *
 * 预览必须零写入，但也要与执行路径看到同一棵树：执行前会 `readGroupIndex` 触发迁移，
 * 预览若只读原始 `groups`，老 scope 上会出现「预览说没有、执行却删了」（K-03）。
 */
function readNormalizedGroups(scope: string): TreeGroups {
  const raw = readJson<Record<string, unknown>>(getGroupIndexPath(scope));
  if (!raw) return {};
  const migrated = migrateGroupIndex(raw);
  const doc = (migrated ?? raw) as { groups?: TreeGroups };
  return doc.groups ?? {};
}

function readShardKeys(scope: string): string[] {
  try {
    if (hasShardedLayout(scope)) return listGroupPaths(scope);
    const legacy = loadCacheShape(scope) as unknown as { groups?: Record<string, unknown> };
    return Object.keys(legacy?.groups ?? {});
  } catch {
    return [];
  }
}

function treeHasExact(node: TreeGroups, p: string): boolean {
  const segs = p.split('/').filter(Boolean);
  let cur: TreeGroups | undefined = node;
  for (const seg of segs) {
    if (!cur || typeof cur[seg] !== 'object' || cur[seg] === null) return false;
    cur = cur[seg] as TreeGroups;
  }
  return true;
}

function findTreeNode(node: TreeGroups, p: string): TreeGroups | null {
  const segs = p.split('/').filter(Boolean);
  let cur: TreeGroups | undefined = node;
  for (const seg of segs) {
    if (!cur || typeof cur[seg] !== 'object' || cur[seg] === null) return null;
    cur = cur[seg] as TreeGroups;
  }
  return cur;
}

export function resolveExactGroupPath(
  scope: string,
  rawPath: string,
): { canonical: string; groups: string[] } | null {
  let canonical: string;
  try {
    canonical = normalizeGroupPath(rawPath);
  } catch {
    return null;
  }
  const tree = readNormalizedGroups(scope);
  const shardKeys = readShardKeys(scope);
  const treeExact = treeHasExact(tree, canonical);
  const shardExact = shardKeys.includes(canonical);
  if (!treeExact && !shardExact) return null;

  const treeGroups: string[] = [];
  const node = findTreeNode(tree, canonical);
  if (node) {
    treeGroups.push(canonical);
    walkTree(node, canonical, treeGroups);
  }
  const shardGroups = shardKeys.filter(
    (k) => k === canonical || k.startsWith(`${canonical}/`),
  );
  const groups = [...new Set([...treeGroups, ...shardGroups])].sort();
  return { canonical, groups };
}

function candidatePaths(scope: string, limit = 5): string[] {
  const tree = readNormalizedGroups(scope);
  const all: string[] = [];
  walkTree(tree, '', all);
  for (const k of readShardKeys(scope)) if (!all.includes(k)) all.push(k);
  return all.slice(0, limit);
}

function countFiles(dir: string): { files: number; assets: number } {
  let files = 0;
  let assets = 0;
  const walk = (d: string, inAssets: boolean): void => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(d, entry.name);
      if (entry.isDirectory()) {
        walk(full, inAssets || entry.name === 'assets');
      } else if (entry.isFile()) {
        files++;
        if (inAssets) assets++;
      }
    }
  };
  walk(dir, false);
  return { files, assets };
}

function loadRelations(scope: string, keys: string[]): CacheRelation[] {
  if (hasShardedLayout(scope)) {
    return keys.flatMap((k) => (loadGroupCache(scope, k)?.hot_relations ?? []) as CacheRelation[]);
  }
  const cache = loadCacheShape(scope) as unknown as {
    groups?: Record<string, { hot_relations?: CacheRelation[] }>;
  };
  return keys.flatMap((k) => cache.groups?.[k]?.hot_relations ?? []);
}

/**
 * 带归属的读取（REQ-20261123-005 · S03）：入站快照要按 group 分目录存，
 * 而 `loadRelations` flatMap 之后丢了归属，只能重新按 group 读一遍。
 */
function loadRelationsWithGroup(
  scope: string,
  keys: string[],
): Array<{ group: string; name: string; relation: CacheRelation }> {
  const out: Array<{ group: string; name: string; relation: CacheRelation }> = [];
  if (hasShardedLayout(scope)) {
    for (const key of keys) {
      for (const rel of (loadGroupCache(scope, key)?.hot_relations ?? []) as CacheRelation[]) {
        out.push({ group: key, name: rel.text, relation: rel });
      }
    }
    return out;
  }
  const cache = loadCacheShape(scope) as unknown as {
    groups?: Record<string, { hot_relations?: CacheRelation[] }>;
  };
  for (const key of keys) {
    for (const rel of cache.groups?.[key]?.hot_relations ?? []) {
      out.push({ group: key, name: rel.text, relation: rel });
    }
  }
  return out;
}

/** 共享 docId 保护扫描的组数上限：超限时放弃判定（宁可保留辅助向量，也不误删存活组的） */
const SURVIVOR_SCAN_GROUP_CAP = 5000;

/**
 * 收集**未被删除**的组引用的 relation 名与内容向量 id。
 *
 * 为什么需要：向量 docId 是确定性的且**不含 group**——
 *  - 内容向量 `sha256(内容 + scope + tag)`：同内容跨组共用一条；
 *  - ki-relation `sha256(relation 名 + scope + tag)`：同名跨组共用一条
 *    （import 还会按 chunk 追加 `-NN` 后缀）。
 * 直接按「本组元数据」删除会连带删掉别的组仍在用的向量，故先扫存活组求引用集合。
 *
 * 超过 `SURVIVOR_SCAN_GROUP_CAP` 个存活组时返回 `degraded: true`：调用方退回
 * 保守策略（跳过辅助向量清扫），不冒误删风险。
 */
function collectSurvivingReferences(
  scope: string,
  deletedGroups: string[],
): { names: Set<string>; ids: Set<string>; degraded: boolean } {
  const names = new Set<string>();
  const ids = new Set<string>();
  const deletedSet = new Set(deletedGroups);
  const consider = (rels: CacheRelation[]): void => {
    for (const r of rels) {
      if (r.text) names.add(r.text);
      for (const id of r.memoryIds ?? (r.memoryId ? [r.memoryId] : [])) if (id) ids.add(id);
    }
  };

  if (hasShardedLayout(scope)) {
    const keys = listGroupPaths(scope).filter((k) => !deletedSet.has(k));
    if (keys.length > SURVIVOR_SCAN_GROUP_CAP) return { names, ids, degraded: true };
    for (const key of keys) {
      consider((loadGroupCache(scope, key)?.hot_relations ?? []) as CacheRelation[]);
    }
    return { names, ids, degraded: false };
  }

  const cache = loadCacheShape(scope) as unknown as {
    groups?: Record<string, { hot_relations?: CacheRelation[] }>;
  };
  const entries = Object.entries(cache?.groups ?? {});
  if (entries.length > SURVIVOR_SCAN_GROUP_CAP) return { names, ids, degraded: true };
  for (const [key, group] of entries) {
    if (deletedSet.has(key)) continue;
    consider(group.hot_relations ?? []);
  }
  return { names, ids, degraded: false };
}

/**
 * S-03：wiki 目录的定位与删除已统一到 `wiki-doc-path.resolveWikiGroupPath`
 * 与 `wiki-sync.unlinkDir`（含根组拒绝与 containment）。
 * 原先这里的 `resolveWikiSourceDir` 只用于「报告」目录，现已无调用方。
 */

function computeEmptyParents(scope: string, target: string, groups: string[]): string[] {
  const segs = target.split('/').filter(Boolean);
  const result: string[] = [];
  const remaining = new Set(groups);
  for (let i = segs.length - 1; i >= 1; i--) {
    const ancestor = segs.slice(0, i).join('/');
    const hasOther = [...remaining].some(
      (p) => !(p === target || p.startsWith(`${target}/`))
        && p !== ancestor
        && p.startsWith(`${ancestor}/`),
    );
    if (hasOther) continue;
    const kbDir = path.dirname(getLocalKbDir(scope, ancestor));
    if (fs.existsSync(kbDir)) continue;
    result.push(ancestor);
  }
  return result;
}

export async function planGroupDelete(
  opts: GroupDeleteOptions,
): Promise<GroupDeletePlan | GroupDeleteError> {
  let scope = opts.scope ?? '';
  let canonical = opts.path;
  try {
    scope = resolveScope(loadConfig(), opts.scope);
    validateScope(scope);
    canonical = normalizeGroupPath(opts.path);
  } catch (err) {
    return errResult(scope, canonical, 'INVALID_PATH', (err as Error).message);
  }

  // 只读感知：不可解析 / 不存在 → 视为未初始化（保持既有语义，不改成 existsSync——
  // 那会把"文件损坏"从 SCOPE_NOT_INITIALIZED 变成 GROUP_NOT_FOUND，属无授权的行为变更）
  const hasIndex = readJson<Record<string, unknown>>(getGroupIndexPath(scope)) !== null;
  const shardKeys = readShardKeys(scope);
  if (!hasIndex && shardKeys.length === 0) {
    return errResult(scope, canonical, 'SCOPE_NOT_INITIALIZED', `scope "${scope}" 尚未初始化`);
  }

  /**
   * 保留段拦截（REQ-20261123-005 · S02/S03）：`.trash` 就在 kbDir 根下，
   * 若允许删同名组，`fs.rmSync(kbDir/.trash)` 会连整个回收站一起清空。
   * **必须在 plan 阶段拒**，不能等入站时才拒 —— 那时删除已经在路上。
   */
  if (canonical.split('/').includes('.trash')) {
    return errResult(scope, canonical, 'INVALID_PATH', '组路径不得包含保留段 ".trash"（与回收站根目录同路径）');
  }
  // 记忆保留组（REQ-20261224-004）：整组删除会让 `.memory/memories.json` 与恢复快照脱钩，
  // 记忆只能经记忆页逐条删除（C1 带快照进回收站）。
  if (isMemoryGroup(canonical)) {
    return errResult(scope, canonical, 'MEMORY_GROUP_RESERVED', `记忆保留组不支持整组删除；请在${MEMORY_UI_HINT}逐条删除`);
  }

  const resolved = resolveExactGroupPath(scope, canonical);
  if (!resolved) {
    return errResult(scope, canonical, 'GROUP_NOT_FOUND', `Group "${canonical}" 不存在（只精确匹配）`, {
      candidates: candidatePaths(scope),
    });
  }

  const relations = loadRelations(scope, resolved.groups);
  const vectorIds = new Set<string>();
  let ftsDocs = 0;
  for (const rel of relations) {
    const ids = rel.memoryIds ?? (rel.memoryId ? [rel.memoryId] : []);
    for (const id of ids) if (id) vectorIds.add(id);
    ftsDocs += rel.ftsIds?.length ?? 0;
  }

  const kbDir = path.dirname(getLocalKbDir(scope, resolved.canonical));
  const stats = fs.existsSync(kbDir) ? countFiles(kbDir) : { files: 0, assets: 0 };
  const wikiGroup = resolveWikiGroupPath(scope, resolved.canonical);

  /**
   * REQ-20261204-001 · S-03：根组整组删除**整体拒绝**（用户裁定）。
   *
   * 根组经 `groupToRelDir` 归零后 wiki 目录就是 wiki 根本身，
   * `rmSync(recursive)` 会把整个仓库删光（k8s 就是这种配置）。
   * 不是"跳过 wiki 删除"，而是这个操作本身不成立 —— 必须在 plan 阶段就拦，
   * 不能等执行时才失败（那时 KB 已经删了）。
   */
  if (wikiGroup.root && wikiGroup.isRootGroup) {
    return errResult(
      scope,
      resolved.canonical,
      'GROUP_ROOT_NOT_DELETABLE',
      '根组不允许整组删除：它的 wiki 目录就是 wiki 根目录本身，整组删除会清空整个 wiki 仓库。'
        + '请逐篇删除根组下的文档。',
    );
  }

  return {
    ok: true,
    scope,
    path: resolved.canonical,
    exists: true,
    willDelete: {
      groups: resolved.groups,
      relations: relations.length,
      kbDir,
      kbFiles: stats.files,
      assets: stats.assets,
      // 只统计内容向量：797b56c 取消了 ki-path 组路径向量（路径改本地二元组匹配），
      // 不再为组路径额外生成向量，故这里不能加 resolved.groups.length。
      vectors: vectorIds.size,
      ftsDocs,
      emptyParents: computeEmptyParents(scope, resolved.canonical, resolved.groups),
      /** S-03：wiki 目录（null = 未配置 wiki 回写） */
      wikiDir: wikiGroup.root ? wikiGroup.dir : null,
      /** S-03：该目录下 .md 数量（预览用；null = 未配置） */
      wikiFiles: wikiGroup.root ? countWikiMdFiles(wikiGroup.dir) : null,
    },
    // 跨组共享的 docId 会被保留，因此实际删除数可能少于预览值
    hint: '确认无误后追加 --yes 执行（删除前会先把整组移入回收站，可在 Web 回收站恢复；'
      + 'wiki 目录会一并删除；'
      + '跨组共享的同内容向量会保留，实际删除数可能少于预览）',
  };
}

/** 统计 wiki 目录下的 .md 数量（预览用）—— 与 wiki-sync 的计数同实现，避免两份漂移 */
function countWikiMdFiles(dir: string): number {
  return countMdFilesInDir(dir);
}

function removeTreeNode(groups: TreeGroups, target: string): boolean {
  const segs = target.split('/').filter(Boolean);
  const walk = (node: TreeGroups, idx: number): boolean => {
    const key = segs[idx];
    if (!(key in node)) return false;
    if (idx === segs.length - 1) {
      delete node[key];
      return true;
    }
    const child = node[key];
    if (typeof child !== 'object' || child === null) return false;
    return walk(child as TreeGroups, idx + 1);
  };
  return walk(groups, 0);
}

function relationsCountForKey(scope: string, key: string): number {
  if (hasShardedLayout(scope)) return loadGroupCache(scope, key)?.hot_relations.length ?? 0;
  try {
    const cache = loadCacheShape(scope) as unknown as {
      groups?: Record<string, { hot_relations?: unknown[] }>;
    };
    return cache.groups?.[key]?.hot_relations?.length ?? 0;
  } catch {
    return 0;
  }
}

function pruneEmptyParents(scope: string, groups: TreeGroups, target: string): void {
  const segs = target.split('/').filter(Boolean);
  for (let i = segs.length - 1; i >= 1; i--) {
    const ancestor = segs.slice(0, i).join('/');
    const node = findTreeNode(groups, ancestor);
    if (!node) continue;
    // 仍有子节点（树）→ 不清理
    if (Object.keys(node).length > 0) break;
    // 该父节点自身或其子键仍有 relation → 不清理（空键本身不算数据）
    const keysUnder = readShardKeys(scope).filter(
      (k) => k === ancestor || k.startsWith(`${ancestor}/`),
    );
    if (keysUnder.some((k) => relationsCountForKey(scope, k) > 0)) break;
    const kbDir = path.dirname(getLocalKbDir(scope, ancestor));
    if (fs.existsSync(kbDir)) break;
    removeTreeNode(groups, ancestor);
  }
}

export async function executeGroupDelete(
  opts: GroupDeleteOptions,
): Promise<GroupDeleteResult> {
  if (shouldUseDaemonClient()) {
    return callDaemon<GroupDeleteResult>('group-delete', opts);
  }
  let scope = opts.scope ?? '';
  try {
    scope = resolveScope(loadConfig(), opts.scope);
  } catch (err) {
    return {
      ok: false, scope, path: opts.path, code: 'INVALID_PATH',
      deleted: { groups: [], relations: 0, kbDir: false, tree: false },
      vectors: { deleted: 0, failed: 0, skipped: 0, orphanIds: [] },
      fts: { deleted: 0, failed: 0, orphanIds: [] },
      degraded: false, warnings: [], error: (err as Error).message,
    };
  }
  try {
    return await withScopeWriteLock(scope, 'group-delete', () => executeLocal(scope, opts));
  } catch (err) {
    const message = (err as Error).message;
    return {
      ok: false, scope, path: opts.path,
      // 按结构化 code 判定，不依赖中文文案（文案一改就会静默失效）
      code: (err as { code?: string }).code === 'SCOPE_OPERATION_BUSY' ? 'SCOPE_OPERATION_BUSY' : undefined,
      deleted: { groups: [], relations: 0, kbDir: false, tree: false },
      vectors: { deleted: 0, failed: 0, skipped: 0, orphanIds: [] },
      fts: { deleted: 0, failed: 0, orphanIds: [] },
      degraded: false, warnings: [], error: message,
    };
  }
}

async function executeLocal(scope: string, opts: GroupDeleteOptions): Promise<GroupDeleteResult> {
  const emptyResult: GroupDeleteResult = {
    ok: false,
    scope,
    path: opts.path,
    deleted: { groups: [], relations: 0, kbDir: false, tree: false },
    vectors: { deleted: 0, failed: 0, skipped: 0, orphanIds: [] },
    fts: { deleted: 0, failed: 0, orphanIds: [] },
    degraded: false,
    warnings: [],
  };

  try {
    assertNoPendingVectorMigration(scope);
  } catch (err) {
    return { ...emptyResult, code: 'VECTOR_MIGRATION_PENDING', error: (err as Error).message };
  }

  // 执行路径允许做一次 legacy 迁移写（在写锁内）；plan 本身保持零写入
  try { readGroupIndex(scope); } catch { /* plan 会自行兜底 */ }
  const plan = await planGroupDelete({ scope, path: opts.path });
  if (!plan.ok) {
    return { ...emptyResult, path: plan.path, code: plan.code, error: plan.error };
  }
  const target = plan.path;
  const children = plan.willDelete.groups.filter((g) => g !== target);
  if (opts.requireEmpty && (children.length > 0 || plan.willDelete.relations > 0 || plan.willDelete.kbFiles > 0)) {
    return {
      ...emptyResult,
      path: target,
      code: 'GROUP_NOT_EMPTY',
      error: `Group "${target}" 非空：子组 ${children.length}、relation ${plan.willDelete.relations}、KB 文件 ${plan.willDelete.kbFiles}；`
        + `级联删除请用 CLI: ki group delete "${target}" --yes`,
    };
  }

  const drafts = activeDrafts(scope).filter(
    (d) => d.group === target || d.group.startsWith(`${target}/`),
  );
  if (drafts.length > 0) {
    return {
      ...emptyResult,
      path: target,
      code: 'DRAFT_IN_PROGRESS',
      error: `该 group 下有 ${drafts.length} 条未结束的编辑草稿（`
        + drafts.map((d) => `${d.group}/${d.relation}:${d.status}`).join(', ')
        + '）；请先 cancel 或 finish 后再删除',
    };
  }

  const relations = loadRelations(scope, plan.willDelete.groups);
  const relationIds = relations
    .flatMap((r) => r.memoryIds ?? (r.memoryId ? [r.memoryId] : []))
    .filter(Boolean);
  const ftsIds = [...new Set(relations.flatMap((r) => r.ftsIds ?? []))];

  const result: GroupDeleteResult = {
    ...emptyResult,
    path: target,
    deleted: {
      groups: plan.willDelete.groups,
      relations: relations.length,
      kbDir: false,
      tree: false,
    },
  };

  // FIX-4：辅助向量（ki-relation / ki-path）已取消内建 tag，不再有需要清扫的辅助向量。
  // 原实现在此处按 group 枚举并清扫这两类向量，随内建 tag 一起移除。

  // 存活组的引用集合：确定性 docId 是**跨组共享**的，直接按本组元数据删会误删别的组
  //  - 内容向量：docId = sha256(内容 + scope + tag)，同内容跨组共用一条；
  //  - ki-relation：docId 只由 relation 名 + scope + tag 决定（import 还会按 chunk 加 `-NN`）。
  // 扫描失败一律按 degraded 处理并退回「不保护」的旧行为，不能让删除因兄弟分片损坏而中断。
  let survivors: { names: Set<string>; ids: Set<string>; degraded: boolean } = {
    names: new Set(), ids: new Set(), degraded: false,
  };
  // 只需保护内容向量：docId = sha256(内容 + scope) 跨组共享
  const needSurvivorScan = relationIds.length > 0;
  if (needSurvivorScan) {
    try {
      survivors = collectSurvivingReferences(scope, plan.willDelete.groups);
    } catch (err) {
      survivors = { names: new Set(), ids: new Set(), degraded: true };
      result.warnings.push(`存活组引用扫描失败，跳过共享保护与辅助向量清扫: ${(err as Error).message}`);
    }
  }

  const vectorIds = new Set<string>();
  let sharedContentKept = 0;
  for (const id of relationIds) {
    if (!survivors.degraded && survivors.ids.has(id)) {
      sharedContentKept++;
      continue;
    }
    vectorIds.add(id);
  }
  result.vectors.sharedContentKept = sharedContentKept;

  if (survivors.degraded) {
    result.warnings.push(
      `存活组数量超过 ${SURVIVOR_SCAN_GROUP_CAP}，跳过共享内容向量保护`
      + `（同内容跨组共享的向量可能被一并删除）`,
    );
  }

  /**
   * ── 入站闸门（REQ-20261123-005 · S03）──
   *
   * 必须在**删除任何数据之前**成功：快照没写成就不许删 —— 「删了但没备份」不可逆，
   * 「删不掉」用户还能重试。与文档级同一纪律（delete-relation.ts:219-254）。
   *
   * 篇目集合由 `moveGroupToTrash` 取「分片键 ∪ KB 键」并集，因为真正删数据的是
   * 下面的 `fs.rmSync(kbGroupDir)`，它删的是磁盘上所有文件。
   *
   * 应急回滚：`KI_TRASH_DISABLED=1` 或显式 `trashEnabled:false` → 走旧行为（物理删）。
   */
  const trashEnabled = opts.trashEnabled !== false && process.env.KI_TRASH_DISABLED !== '1';
  let trashReceipt: GroupDeleteResult['trash'];
  if (trashEnabled) {
    const moved = moveGroupToTrash({
      scope,
      group: target,
      groups: plan.willDelete.groups,
      reason: 'manual',
      relations: loadRelationsWithGroup(scope, plan.willDelete.groups).map((entry) => ({
        group: entry.group,
        name: entry.name,
        snapshot: entry.relation as unknown as Relation,
      })),
    });
    if (!moved.ok) {
      return { ...result, code: 'TRASH_WRITE_FAILED', error: `${moved.code}: ${moved.error}（未删除任何数据）` };
    }
    trashReceipt = {
      dirName: moved.item.dirName,
      reason: moved.item.reason,
      expiresAt: moved.item.expiresAt,
      ttlDays: moved.item.ttlDays,
      docs: moved.docs,
      groups: plan.willDelete.groups.length,
    };
  }

  /**
   * 回滚快照 —— **只在「不可回滚区」之前可用**。
   *
   * 窗口 1（删 relations 分片）一旦成功，这批文档在列表里已经看不见了；此时再回滚快照，
   * 用户就既看不到也找不回 —— 那比留一个垃圾条目严重得多。所以窗口 1 之后的任何失败
   * 一律**保留快照**，并把 dirName 写进 warnings 让人能去恢复或彻底删除。
   */
  const rollbackTrash = (why: string): void => {
    if (!trashReceipt) return;
    const removed = removeTrashItem(scope, target, trashReceipt.dirName);
    result.warnings.push(removed
      ? `回收站快照已回滚（${why}；未删除任何数据）`
      : `回收站快照回滚失败，残留条目 ${trashReceipt.dirName}，请在回收站彻底删除`);
  };
  /** 进入不可回滚区后的失败：快照是唯一副本，必须留着并告知用户 */
  const keepTrash = (): void => {
    if (!trashReceipt) return;
    result.warnings.push(`回收站已保留整组快照（${trashReceipt.dirName}），可在 Web 回收站恢复或彻底删除`);
  };

  // ── 窗口 1：删除 relations 分片（列表先消失） ──
  try {
    getSharedOperationCoordinator().withMetadataCommitSync(scope, () => {
      if (hasShardedLayout(scope)) {
        deleteGroupCache(scope, target);
      } else {
        const cachePath = getRelationsCachePath(scope);
        const cache = loadCacheShape(scope) as unknown as {
          groups: Record<string, unknown>;
          [k: string]: unknown;
        };
        for (const key of plan.willDelete.groups) delete cache.groups[key];
        writeJson(cachePath, cache as unknown as Record<string, unknown>);
      }
    });
  } catch (err) {
    // 分片没删成 = 列表仍完整 ⇒ 还在可回滚区，快照回滚是安全的
    rollbackTrash('relations 元数据删除失败');
    return { ...result, error: `relations 元数据删除失败: ${(err as Error).message}` };
  }

  // ── 窗口外：递归删除 KB 目录（含 assets）；失败保留树节点，可重跑 ──
  const kbGroupDir = plan.willDelete.kbDir;
  try {
    if (fs.existsSync(kbGroupDir)) {
      const rel = path.relative(getKbDir(scope), kbGroupDir);
      if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
        // 分片已删（不可回滚区），快照必须留
        keepTrash();
        return { ...result, error: `KB 路径越界，拒绝递归删除: ${kbGroupDir}` };
      }
      fs.rmSync(kbGroupDir, { recursive: true, force: true });
      result.deleted.kbDir = true;
    } else {
      result.deleted.kbDir = true;
    }
  } catch (err) {
    keepTrash();
    return { ...result, error: `KB 目录删除失败（树节点保留，可重跑）: ${(err as Error).message}` };
  }

  /**
   * ── 窗口外：删除 wiki 目录（REQ-20261204-001 · S-03）──
   *
   * 与 KB 目录删除对称（镜像原则：KB 删了 wiki 也删）。
   * ★ **失败只降级不回滚**：KB 已删，回滚 wiki 反而制造「KB 没了 wiki 还在」的不一致。
   * ★ 根组在 plan 阶段已被拒（`GROUP_ROOT_NOT_DELETABLE`），此处不会再遇到。
   */
  try {
    const wiki = unlinkDir(scope, plan.path);
    if (wiki.status === 'deleted') {
      result.deleted.wikiDir = true;
      result.deleted.wikiFiles = wiki.files;
      // 回填回收站条目：恢复时据此决定是否重建 wiki（缺省/旧条目 = 不重建）
      if (trashReceipt?.dirName) {
        try {
          const existing = readTrashItem(scope, target, trashReceipt.dirName);
          if (existing) {
            updateTrashItemMeta(scope, target, trashReceipt.dirName, {
              groupSnapshot: { ...(existing.item.groupSnapshot ?? { version: 1, path: target, groups: [], docCount: 0, assets: [] }), wikiDirRemoved: true },
            } as never);
          }
        } catch { /* 回填失败：恢复时退化为「旧条目不重建」，不影响删除 */ }
      }
    } else if (wiki.status === 'dir-not-found') {
      result.deleted.wikiDir = true; // 本来就没有目录，等价于已完成
    } else if (wiki.status === 'root-group-rejected') {
      // plan 阶段应已拦下；走到这里说明调用方绕过了 plan，保守跳过并留痕
      result.wikiWarning = '根组不允许整组删除 wiki 目录，已跳过（KB 已删除）';
    } else if (wiki.status === 'io-error') {
      result.wikiWarning = `wiki 目录删除失败（KB 已删除、不回滚）：${wiki.error}`;
    }
    // not-configured：未配置 wiki 回写，零副作用
  } catch (err) {
    result.wikiWarning = `wiki 目录删除异常（KB 已删除、不回滚）：${(err as Error).message}`;
  }

  // ── 窗口 2：删除树节点 + 清理确认为空的父节点 ──
  try {
    getSharedOperationCoordinator().withMetadataCommitSync(scope, () => {
      const indexPath = getGroupIndexPath(scope);
      const raw = readJson<Record<string, unknown>>(indexPath);
      if (!raw) return;
      // legacy roots 归一化（不依赖窗口外那次迁移是否成功）
      const doc = (migrateGroupIndex(raw) ?? raw) as Record<string, unknown> & { groups?: TreeGroups };
      const groups = doc.groups ?? {};
      const removed = removeTreeNode(groups, target);
      if (removed) {
        pruneEmptyParents(scope, groups, target);
        doc.groups = groups;
        writeJson(indexPath, doc);
      }
      result.deleted.tree = removed;
    });
  } catch (err) {
    keepTrash();
    return { ...result, error: `group-index 树节点删除失败: ${(err as Error).message}` };
  }

  // ── 向量 / FTS（失败只降级，不回滚元数据） ──
  const idsToDelete = [...vectorIds];
  if (idsToDelete.length > 0) {
    try {
      const del = await vectorDelete({ scope, ids: idsToDelete });
      result.vectors.deleted = idsToDelete.length - del.failedIds.length;
      result.vectors.failed = del.failedIds.length;
      result.vectors.orphanIds = del.failedIds;
    } catch (err) {
      result.vectors.failed = idsToDelete.length;
      result.vectors.orphanIds = idsToDelete;
      result.warnings.push(`向量删除失败: ${(err as Error).message}`);
    }
  }
  if (ftsIds.length > 0) {
    try {
      const fts = await ftsDeleteByIds({ scope, ids: ftsIds });
      result.fts.deleted = ftsIds.length - fts.failed;
      result.fts.failed = fts.failed;
      if (fts.failed > 0) result.fts.orphanIds = ftsIds;
    } catch (err) {
      result.fts.failed = ftsIds.length;
      result.fts.orphanIds = ftsIds;
      result.warnings.push(`FTS 删除失败: ${(err as Error).message}`);
    }
  }

  result.degraded = result.vectors.failed > 0 || result.fts.failed > 0;
  if (result.degraded) {
    result.warnings.push('部分向量/FTS 未删除，可用 ki doc delete 清理孤儿索引');
  }
  // 走到这里才是「整组真的删成了」，此时才把入站回执交出去（中途失败不带 trash）
  if (trashReceipt) result.trash = trashReceipt;
  result.ok = true;
  return result;
}
