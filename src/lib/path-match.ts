/**
 * path-match.ts —— Group 路径与 Relation 名称的本地模糊匹配内核（零依赖、纯内存）
 *
 * 替代原 `path-search.ts` 的向量语义兜底：不再调用 embedding / zvec，改为
 * 「归一化 → 相邻二元组覆盖率 → 倒排索引」的纯本地匹配。
 *
 * 为什么换掉向量：
 *   - `path-search.ts` 的 `DEFAULT_THRESHOLD = 0` 表示"永远接受 top-1"，调用方只做
 *     路径存在性校验、不校验像不像 → 假查询也会凭空给答案（实测 `完全不存在的分组XYZ`
 *     返回 `系统配置与异常`，score 0.02）。
 *   - 向量兜底每次要一次 embedding 网络请求（实测 93–156ms），而本地匹配
 *     912 条路径建索引 20.8ms、单次查询 0.086ms（快 3 个数量级）。
 *
 * 打分规则（阈值 0.5 是实测分界线：真查询 1.00 / 假查询 ≤0.14，中间 0.36 安全间隔）：
 *   二元组**覆盖率** = 命中的查询 gram 数 / 查询 gram 总数
 *     · 完全相等 / 查询被路径包含 → 1.00
 *     · 部分相似                   → 按命中比例
 *   < threshold（默认 0.5）        → 视为未匹配
 *
 * ⚠️ 是覆盖率而非 Dice：需求 §4.2 原文括号里写的"命中 gram 数 / 查询 gram 数"正是覆盖率，
 * 但名字写成了 Dice 系数。按 §4.8 原型实测（4 条真查询 top-1 全 1.00）反推，跑的是覆盖率——
 * 用 Dice 的话 `数据链路` vs `数据链路专家` 只有 0.75、`采集配置` vs `错误库/采集配置` 只有 0.60，
 * 都与实测的 1.00 不符。故统一用覆盖率，不引入 Dice。
 *
 * 缓存策略（与 `relation-map.ts` 同构）：
 *   - 按 scope 建索引（**不合并**：跨库同名路径如 `错误库/采集配置` 在多个库都存在，
 *     合并会把 A 库的组返回给 B 库）
 *   - 身份判定 = `group-index.json` 的 mtime + size（内容等长原地改写由 TTL 兜底）
 *   - TTL 10 分钟
 *   - 写路径主动失效（`onScopeRelationsInvalidated`）
 *   - 懒构建：无定时器，首次访问 O(N)，之后 O(1)
 *
 * 数据缺失（`group-index.json` 不存在）→ 返回空结果，不抛错（N4）；
 * 数据损坏（JSON 解析失败）→ 同样降级为空结果并记录，不让路径匹配炸掉调用方
 * （这与 relation-map 的 fail-loud 口径不同：路径补全只是"锦上添花"，
 * 而反查映射缺失会让用户完全无法定位文档）。
 */

import fs from 'node:fs';
import { getGroupIndexPath } from './scope.js';
import type { Relation } from './scoring.js';
import { getRelationsCacheIdentity, readGroupCache, onScopeRelationsInvalidated } from './group-cache.js';

// ─── 类型 ───

/** 匹配结果：命中路径 + 分数 */
export interface LocalMatch {
  path: string;
  score: number;
}

export interface MatchPathOptions {
  /** 返回条数上限（默认 5） */
  topN?: number;
  /** 分数下限，低于该值视为未匹配（默认 0.5） */
  threshold?: number;
}

/** 默认阈值：实测真查询 1.00、假查询 ≤0.14，0.5 留有 0.36 间隔 */
const DEFAULT_THRESHOLD = 0.5;
const DEFAULT_TOP_N = 5;
const DEFAULT_TTL_MS = 10 * 60 * 1000;

// ─── 归一化与切分 ───

/**
 * 归一化：去掉 `/ \ space _ - .` 与全角空格，转小写。
 *
 * 去掉分隔符是刻意的——`wiki/部署运维` 与 `wiki 部署运维`、`custom_skills  `
 * （真实存在的双尾空格目录）都应归一到同一形态。中文路径本身无空格分词，
 * 归一化后直接切二元组即可。
 */
export function normalizeMatchText(s: string): string {
  return s
    .toLowerCase()
    .replace(/[\s\u3000/\\_\-.]/g, '');
}

/**
 * 切相邻二元组。单字符输入返回单元素集合（避免空集导致覆盖率恒为 0）。
 */
function bigrams(normalized: string): Set<string> {
  if (normalized.length === 0) return new Set();
  if (normalized.length === 1) return new Set([normalized]);
  const out = new Set<string>();
  for (let i = 0; i < normalized.length - 1; i++) {
    out.add(normalized.slice(i, i + 2));
  }
  return out;
}

/**
 * 主打分：**覆盖率** = 命中的查询二元组数 / 查询二元组总数。
 *
 * 这个公式天然覆盖三种情形，不需要额外的"完全相等 / 包含"特例分支：
 *   完全相等 → 查询的每个 gram 都在候选里 → 1.00
 *   查询被包含 → 同上 → 1.00（`采集配置` ⊂ `错误库/采集配置` → 3/3）
 *   部分相似 → 按命中比例递减
 *
 * ⚠️ 需求 §4.2 原文写的是"Dice 系数（命中 gram 数 / 查询 gram 数）"，但这个括号
 * 描述的是覆盖率，不是 Dice。按 §4.8 的原型实测数据（4 条真查询 top-1 全为 1.00、
 * 假查询 0.10/0.14）反推，原型跑的是覆盖率：
 *
 *   采集配置  → 错误库/采集配置        gram 3/3 命中 → 1.00
 *   数据链路  → 数据链路专家            gram 3/3 命中 → 1.00
 *   告警屏蔽  → 数据流/告警屏蔽        gram 3/3 命中 → 1.00
 *
 * 若用 Dice，`数据链路` vs `数据链路专家` 只有 6/8=0.75，与实测不符。
 * 因此这里以覆盖率为准。
 */
function coverage(queryGrams: Set<string>, candidateGrams: Set<string>): number {
  if (queryGrams.size === 0) return 0;
  let hit = 0;
  for (const gram of queryGrams) {
    if (candidateGrams.has(gram)) hit++;
  }
  return hit / queryGrams.size;
}

// ─── 索引 ───

interface ScopeIndex {
  builtAt: number;
  /** group-index.json 的身份戳；文件不存在时为 null（空索引） */
  mtimeMs: number;
  size: number;
  /** 全部归一化路径 */
  normalizedPaths: string[];
  /** 原始路径（与 normalizedPaths 同序） */
  rawPaths: string[];
  /** 二元组 → 路径下标倒排（仅用于候选裁剪；打分仍走完整覆盖率计算） */
  inverted: Map<string, number[]>;
}

interface ScopeCacheEntry extends ScopeIndex {
  /** 构建时刻，用于 TTL 判定 */
  builtAt: number;
}

const cache = new Map<string, ScopeCacheEntry>();

// 写路径主动失效：任一写路径落盘后立即丢弃，免去下一次靠 stat 才发现变了
onScopeRelationsInvalidated((scope) => {
  cache.delete(scope);
});

/**
 * 候选二元组缓存：key 是归一化串。
 * 用 Map 而非 WeakMap（string 不能做 WeakMap key），随 scope 索引一起失效。
 */
const gramCache = new Map<string, Set<string>>();

let gramCacheSize = 0;
const GRAM_CACHE_MAX = 20000;

function bigramOfCandidate(normalized: string): Set<string> {
  const hit = gramCache.get(normalized);
  if (hit) return hit;
  const grams = bigrams(normalized);
  if (gramCacheSize >= GRAM_CACHE_MAX) {
    gramCache.clear();
    gramCacheSize = 0;
  }
  gramCache.set(normalized, grams);
  gramCacheSize++;
  return grams;
}

/** 从 group-index.json 的树展开全部路径（含中间节点） */
function collectPathsFromTree(groups: Record<string, Record<string, unknown>>): string[] {
  const out: string[] = [];
  const walk = (node: Record<string, unknown>, prefix: string): void => {
    for (const key of Object.keys(node)) {
      if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
      const full = prefix ? `${prefix}/${key}` : key;
      out.push(full);
      const child = node[key];
      if (child && typeof child === 'object' && !Array.isArray(child)) {
        walk(child as Record<string, unknown>, full);
      }
    }
  };
  walk(groups, '');
  return out;
}

function buildIndex(scope: string): ScopeCacheEntry {
  const indexPath = getGroupIndexPath(scope);
  let mtimeMs = 0;
  let size = 0;
  let rawPaths: string[] = [];

  try {
    const stat = fs.statSync(indexPath);
    mtimeMs = stat.mtimeMs;
    size = stat.size;
  } catch {
    // 文件不存在 → 空索引（N4：不崩溃、不臆造）
    return emptyEntry();
  }

  try {
    const parsed = JSON.parse(fs.readFileSync(indexPath, 'utf-8')) as {
      groups?: Record<string, Record<string, unknown>>;
      roots?: Record<string, Record<string, unknown>>;
    };
    // 兼容旧格式（roots）：迁移由 readGroupIndex 负责，这里只读不写
    const tree = parsed.groups ?? parsed.roots ?? {};
    rawPaths = collectPathsFromTree(tree);
  } catch {
    // JSON 损坏 → 降级为空索引（路径补全失败好过整个命令炸掉）
    return emptyEntry();
  }

  const normalizedPaths = rawPaths.map(normalizeMatchText);
  const inverted = new Map<string, number[]>();
  for (let i = 0; i < normalizedPaths.length; i++) {
    for (const gram of bigrams(normalizedPaths[i])) {
      const bucket = inverted.get(gram);
      if (bucket) bucket.push(i);
      else inverted.set(gram, [i]);
    }
  }

  return {
    builtAt: Date.now(),
    mtimeMs,
    size,
    normalizedPaths,
    rawPaths,
    inverted,
  };
}

function emptyEntry(): ScopeCacheEntry {
  return {
    builtAt: Date.now(),
    mtimeMs: 0,
    size: 0,
    normalizedPaths: [],
    rawPaths: [],
    inverted: new Map(),
  };
}

/**
 * 取（必要时重建）scope 索引。
 * 失效条件：文件 mtime/size 变化，或 TTL 过期。
 */
function getIndex(scope: string, ttlMs: number): ScopeCacheEntry {
  const now = Date.now();
  const cached = cache.get(scope);

  let currentMtime = 0;
  let currentSize = 0;
  try {
    const stat = fs.statSync(getGroupIndexPath(scope));
    currentMtime = stat.mtimeMs;
    currentSize = stat.size;
  } catch {
    currentMtime = 0;
    currentSize = 0;
  }

  if (cached) {
    const identitySame = cached.mtimeMs === currentMtime && cached.size === currentSize;
    const fresh = now - cached.builtAt <= ttlMs;
    if (identitySame && fresh) return cached;
    cache.delete(scope);
  }

  const rebuilt = buildIndex(scope);
  cache.set(scope, rebuilt);
  return rebuilt;
}

// ─── 对外 API ───

/**
 * Group 路径模糊匹配：全库路径 → 二元组打分 → top-N。
 *
 * 只返回 `< threshold` 以上的候选；完全没有像的路径时返回空数组
 * （而不是硬给 top-1 —— 这正是本次改造要修的质量门）。
 *
 * @param query 用户输入的路径（可含空格/下划线等分隔符）
 * @param scope 项目隔离标识（索引按 scope 独立建，不跨库合并）
 */
export function matchPath(query: string, scope: string, opts: MatchPathOptions = {}): LocalMatch[] {
  const threshold = opts.threshold ?? DEFAULT_THRESHOLD;
  const topN = opts.topN ?? DEFAULT_TOP_N;

  const queryNorm = normalizeMatchText(query);
  if (queryNorm.length === 0) return []; // N1：空查询不退化为全表返回

  const index = getIndex(scope, DEFAULT_TTL_MS);
  if (index.rawPaths.length === 0) return [];

  const queryGrams = bigrams(queryNorm);

  // 倒排裁剪：候选 = "至少命中一个查询二元组"的路径下标。
  // 候选为空说明一个二元组都没命中 → 覆盖率必然为 0，任何阈值下都不可能达标，直接返回。
  const candidateIdx = new Set<number>();
  for (const gram of queryGrams) {
    const bucket = index.inverted.get(gram);
    if (!bucket) continue;
    for (const idx of bucket) candidateIdx.add(idx);
  }
  if (candidateIdx.size === 0) return [];

  const scored: LocalMatch[] = [];
  // 候选集小于全量的 1/4 时只扫候选（省去大量无谓打分），否则直接扫全量
  // （候选集接近全量时，倒排裁剪没有收益，反而多一层 Set 迭代开销）
  const iterable: Iterable<number> =
    candidateIdx.size < index.rawPaths.length / 4 ? candidateIdx : index.rawPaths.keys();

  for (const idx of iterable) {
    const candidateNorm = index.normalizedPaths[idx];
    const score = coverage(queryGrams, bigramOfCandidate(candidateNorm));
    if (score === 0 || score < threshold) continue;
    scored.push({ path: index.rawPaths[idx], score });
  }

  // 分数降序；同分按路径长度升序（短的更可能是用户想要的那一层，
  // 如 `知识地图` 会排在 `知识地图/05-元数据管理` 之前）
  scored.sort((a, b) => (b.score - a.score) || (a.path.length - b.path.length));
  return scored.slice(0, topN);
}

/**
 * 单结果版本：取 top-1，未匹配返回 null。
 *
 * 调用方（`group-resolve`）用它替换原来的 `searchPath(...).matched` 分支：
 * 语义从"总有结果"变成"可能没有"，这是本次改造的核心收益。
 */
export function matchPathOne(query: string, scope: string): LocalMatch | null {
  const results = matchPath(query, scope, { topN: 1 });
  return results.length > 0 ? results[0] : null;
}

/**
 * Relation 名称模糊匹配：只在给定组的 `hot_relations` 内找。
 *
 * 与路径匹配的差别：
 *   - 数据源是已加载的 `GroupData.hot_relations`（不再读盘、不跨库）
 *   - 候选通常是几十条量级，不需要倒排
 *   - 关系名可能带 `-01` 这类 chunk 后缀，**不做后缀剥离**（N12）：
 *     只做归一化后的名字匹配，长成什么样就按什么样比
 */
export function matchRelation(query: string, relations: Relation[]): LocalMatch | null {
  const queryNorm = normalizeMatchText(query);
  if (queryNorm.length === 0 || relations.length === 0) return null;

  const queryGrams = bigrams(queryNorm);
  let best: LocalMatch | null = null;

  for (const rel of relations) {
    const nameNorm = normalizeMatchText(rel.text);
    if (nameNorm.length === 0) continue;

    const score = coverage(queryGrams, bigramOfCandidate(nameNorm));
    if (score === 0 || score < DEFAULT_THRESHOLD) continue;

    // 同分时优先更短的名字（更可能是用户指的那条）
    if (!best || score > best.score || (score === best.score && rel.text.length < best.path.length)) {
      best = { path: rel.text, score };
    }
  }

  return best;
}

/**
 * 清空缓存（测试用；也供调用方在确认外部改写了 group-index 后强制刷新）。
 */
export function clearPathMatchCache(scope?: string): void {
  if (scope === undefined) {
    cache.clear();
    gramCache.clear();
    gramCacheSize = 0;
    return;
  }
  cache.delete(scope);
}
