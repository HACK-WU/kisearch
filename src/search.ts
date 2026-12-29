#!/usr/bin/env node
/**
 * search.ts - ki search CLI（src 版）
 *
 * 语义检索知识库内容（Vector Adapter / zvec）。
 *
 * 用法:
 *   ki search --scope <scope> --query "自然语言查询" [--limit 10] [--threshold 0.0]
 *   ki search --scope a,b "查询"   # 多 scope 聚合检索（逗号分隔，结果统一排序）
 */

import { Command } from 'commander';
import { getLocalKbDir } from './lib/scope.js';
import { resolveScopeTargets } from './lib/scope-view.js';
import { loadConfig } from './lib/config.js';
import { vectorSearch, fullTextSearch, vectorCountScope, ensureVectorAvailable, closeEngine, findMissingScopeCollections, SEARCH_TOPK_MAX } from './lib/vector-client.js';
import type { VectorSearchResult } from './lib/vector-client.js';
import { getRelationMap } from './lib/relation-map.js';
import { hiddenEditIndexIds } from './lib/relation-edit-draft.js';
import { readJson, scopeDirExists } from './lib/store.js';
import {
  createOriginalLocator,
  DEFAULT_ORIGINAL_MATCH_LIMIT,
  selectTopOriginalMatches,
  type FtsLocator,
  type OriginalMatch,
  type OriginalMatchRankingContext,
  type OriginalLocator,
  type SourceLineRange,
} from './lib/original-locator.js';
import { parseIntArg, parseFloatArg } from './lib/cli-args.js';
import { callDaemon, shouldUseDaemonClient } from './lib/daemon-client.js';
import { DEFAULT_QUERY_EMBED_TIMEOUT_MS, timeoutSecondsToMs } from './lib/query-timeout.js';
import { getPrecomputedQueryVector } from './lib/query-vector-precompute.js';
import { MEMORY_TAG } from './lib/memory/constants.js';
import {
  searchMemoryHits,
  recordMemoryUse,
  MEMORY_HIT_CONTENT_MAX,
  MEMORY_HIT_DEFAULT_LIMIT,
  MEMORY_HIT_MAX_LIMIT,
} from './lib/memory/service.js';
import type { MemorySearchHit, MemorySearchHitInternal } from './lib/memory/service.js';
import { searchAutomaticMemories } from './lib/session-memory/domain.js';

/**
 * tag 优先级：默认搜全部时，ki-search（内容）优先，其次 ki-relation / ki-path
 * 路径解析辅助向量，其余自定义 tag 垫底。
 */

/** 跨库重排的两路权重：字面分占 6 成、名次分占 4 成（等价 1 : 1.5） */
const MULTI_RERANK_BM25_WEIGHT = 1.5;

/** 分位数（升序取第 p 位；空数组返回 0） */
function percentile(values: number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))];
}

/**
 * 记忆分区选取：正式记忆与临时（会话自动）记忆分池排序，给临时条目保留最多一半名额，
 * 避免词法高分的临时条目按全局排序挤占正式记忆命中；某侧为空时名额全部让给另一侧。
 */
function pickMemoryHits(items: MemorySearchHitInternal[], limit: number): MemorySearchHitInternal[] {
  const byScore = (a: MemorySearchHitInternal, b: MemorySearchHitInternal) =>
    b.score - a.score || a.title.localeCompare(b.title, 'zh-CN');
  const formal = items.filter((x) => !x.temporary).sort(byScore);
  const auto = items.filter((x) => x.temporary).sort(byScore);
  if (!auto.length) return formal.slice(0, limit);
  if (!formal.length) return auto.slice(0, limit);
  if (limit === 1) return [...formal, ...auto].sort(byScore).slice(0, 1);
  const autoQuota = Math.max(1, Math.floor(limit / 2));
  const chosenFormal = formal.slice(0, limit - autoQuota);
  const chosenAuto = auto.slice(0, autoQuota);
  const rest = [...formal.slice(chosenFormal.length), ...auto.slice(chosenAuto.length)].sort(byScore);
  return [
    ...chosenFormal,
    ...chosenAuto,
    ...rest.slice(0, limit - chosenFormal.length - chosenAuto.length),
  ].sort(byScore);
}

/**
 * 多库（视图 / `--scope a,b`）跨库重排。
 *
 * 问题：跨库合并拿到的 `score` 是**各库内部**的 RRF 名次分 ——「2 篇小库的第 1 名」
 * 与「千篇大库的第 1 名」同分，于是内容极少的小库能把无关文档顶到最前。
 *
 * 做法：用引擎随 hybrid 一起返回的**分路原始分**（`ftsScore` = 字面路 BM25），
 * 与名次分各自按本次候选的最高分归一后加权（字面 6 成 / 名次 4 成）。
 * 某一路没召回该文档时用该路的 25 分位补偿 —— 直接记 0 会把「没被这一路召回」
 * 误判成「完全不相关」，语义相关但用词不同的文档会被埋掉。
 *
 * ★ 不需要额外检索：分路分数在单次 hybrid 调用里就带出来了，所以没有
 *   「再 fan-out 一轮」的性能代价。
 */
function rerankMultiScope(
  raw: VectorSearchResult[],
  ranking: MultiRankingAlgorithm = 'weighted',
): VectorSearchResult[] {
  if (raw.length <= 1) return raw;
  // 引擎没给出分路分（旧 daemon / 旧索引）时保持原序，避免用全 0 重排造成乱序
  if (!raw.some((h) => h.ftsScore !== undefined || h.vectorScore !== undefined)) return raw;

  /**
   * 定标加权 + 候选池自适应校正。
   *
   * 基线 `h.score` 是引擎在**库内**按定标加权算好的最终分（含 ratio≥10 压制档），
   * 这里只用候选池的 `bMax` 做 ±α 的微调：字面分高于池内中位则放大、低于则缩小。
   *
   * 为什么需要：定标加权的字面项是绝对量（b/1000），当整批候选字面分都很低时
   * （如泛词查询），字面项几乎为零、排序完全由名次决定，小库又会冒头。
   * 归一化能放大相对差异，但它本身依赖候选池 —— 所以只当**微调**，不当主公式。
   */
  if (ranking === 'calibrated-adaptive') {
    const bMax = Math.max(...raw.map((h) => h.ftsScore ?? 0), 1e-9);
    return [...raw]
      .map((h) => ({
        hit: h,
        score: (h.score ?? 0) * (1 + ADAPTIVE_ALPHA * ((h.ftsScore ?? 0) / bMax - 0.5)),
      }))
      .sort((a, b) => b.score - a.score)
      .map((x) => ({ ...x.hit, score: x.score }));
  }

  /**
   * TEMP(算法对比)：语义优先 —— 用**向量路绝对相似度**当主项，字面分只做辅助。
   *
   * 与 weighted 的差别：weighted 的语义项是 `rrf`（库内名次），小库的头名天然满分；
   * 这里换成 `vectorScore`（1/(1+cosine distance)，0.33~1），与库大小无关。
   * 权重 2:1 —— 「语义满分 + 无字面」= 1.0 分，高于「无语义 + 字面满分」= 0.5 分。
   */
  if (ranking === 'semantic-first') {
    const vecValues = raw.map((h) => h.vectorScore ?? 0).filter((v) => v > 0);
    const vecMax = Math.max(...vecValues, 1e-9);
    const ftsVals = raw.map((h) => h.ftsScore ?? 0).filter((v) => v > 0);
    const ftsMax2 = Math.max(...ftsVals, 1e-9);
    return [...raw]
      .map((h) => ({
        hit: h,
        score: (h.vectorScore ?? 0) / vecMax + 0.5 * ((h.ftsScore ?? 0) / ftsMax2),
      }))
      .sort((a, b) => b.score - a.score)
      .map((x) => ({ ...x.hit, score: x.score }));
  }

  const rrfMax = Math.max(...raw.map((h) => h.score ?? 0), 1e-9);
  const ftsValues = raw.map((h) => h.ftsScore ?? 0).filter((v) => v > 0);
  const ftsMax = Math.max(...ftsValues, 1e-9);
  // 补偿值：该路有效样本不足 3 条时分位不可信，按 0 处理
  const ftsFloor = ftsValues.length >= 3 ? percentile(ftsValues, 0.25) : 0;

  return [...raw]
    .map((h) => {
      const rrf = (h.score ?? 0) / rrfMax;
      const fts = ((h.ftsScore ?? 0) > 0 ? (h.ftsScore ?? 0) : ftsFloor) / ftsMax;
      return { hit: h, score: rrf + MULTI_RERANK_BM25_WEIGHT * fts };
    })
    .sort((a, b) => b.score - a.score)
    // 分数写回：前端与 MCP 都按 score 展示，重排后必须同步，否则顺序与数值对不上
    .map((x) => ({ ...x.hit, score: x.score }));
}


/**
 * 「无向量 Collection」跳过项的文案前缀。
 *
 * 降级为全文后必须按它把这类项移除：本次查询根本没有查向量，
 * "无向量 Collection … 请执行 ki import 重新导入" 与 "已降级为全文并给出结果" 同时出现时，
 * 用户看到的是"搜到了，但请重新导入"这种自相矛盾的提示（实测于 2026-11-02 降级验证）。
 */
/**
 * 判断给定 scope 的 dense 集合是否**完全没有数据**（FIX-4 的降级判据，§4.5 G4）。
 *
 * 为什么不复用 `vectorListTags` 判空：数组化后无标签文档 `tags` 为 `[]`，
 * `vectorListTags` 会跳过空标签 → 全库无用户标签时必然返回空，会把**有 dense 数据**
 * 的库误判为"只有全文索引"并静默降级，结果变差但没有任何报错。
 *
 * 判据：任一 scope 的 dense 集合有文档 → 不降级。全部为空/不存在 → 降级。
 * `vectorCountScope` 不传 tags 时走 `engine.info().docCount`，O(1)。
 */
async function isDenseCollectionEmpty(scopes: string[]): Promise<boolean> {
  for (const scope of scopes) {
    try {
      if (await vectorCountScope({ scope }) > 0) return false;
    } catch {
      // 单个 scope 计数失败不应触发降级：交给后续 vectorSearch 的 onScopeError 上报
      return false;
    }
  }
  return true;
}

const MISSING_COLLECTION_REASON_PREFIX = '无向量 Collection';

// ─── 纯函数（供 MCP / CLI 共享） ───

/** 搜索结果：附带 memoryId 反查的原文定位信息 */
export interface SearchHit extends VectorSearchResult {
  /** 命中所属 scope（多 scope 检索时标注来源；单 scope 不额外标注） */
  scope?: string;
  /** 所属 Group 路径（relations-cache 反查，可能缺失） */
  group?: string;
  /** 文件级 relation（方案 D：basename 去扩展名，可能缺失） */
  relation?: string;
  /** local KB/导入源相对路径（可能缺失） */
  sourcePath?: string;
  /** REQ-09：原文是否成功获取 */
  originalRetrieved?: boolean;
  /** REQ-09：原文内容（local KB 文件级原文，未清洗；获取失败时缺失） */
  original?: string;
  /** REQ-09：原文获取失败提示（精简，与 REQ-02 引导去重） */
  originalHint?: string;
  /** REQ-09：同一文件多 chunk 命中去重标记（原文已在前一条返回，本条省略） */
  deduplicated?: boolean;
  /** 文档级自定义标签全量（来自 relations-cache relation.tags 反查；缺省无自定义 tag） */
  tags?: string[];
  /** 文档级聚合后的 FTS ID；单条命中时通常只有一个。 */
  ftsIds?: string[];
  /** 全文检索对应的原文命中行片段。 */
  matches?: OriginalMatch[];
  /** 当前文档已复核的命中区域数；matchCountComplete=false 时是已知下界。 */
  matchCount?: number;
  /** 命中区域数是否完整；无法可靠定位 fallback，或候选池饱和且仍可能有额外 fallback 时为 false。 */
  matchCountComplete?: boolean;
  /** 命中区域超过返回上限，或计数不完整且可能仍有未返回区域时为 true。 */
  matchesTruncated?: boolean;
  /** 便于 MCP 直接展示的多个命中片段拼接文本。 */
  originalExcerpt?: string;
  /** 完整原文的总行数。 */
  totalLines?: number;
}

export type SearchSource = 'all' | 'wiki' | 'memory';

function fullTextDocumentKey(hit: Pick<SearchHit, 'scope' | 'group' | 'relation' | 'indexType' | 'ftsId' | 'memoryId'>): string {
  return hit.group && hit.relation
    ? JSON.stringify([hit.scope ?? '', hit.group, hit.relation])
    : JSON.stringify([hit.scope ?? '', hit.indexType ?? 'unknown', hit.ftsId ?? hit.memoryId]);
}

export type SearchResult =
  | {
      ok: true;
      scope: string;
      /** 多 scope 检索时实际检索的 scope 列表（单 scope 不返回，向后兼容） */
      scopes?: string[];
      /**
       * 本次请求涉及的视图名（REQ-20261104-003）。缺省 = 纯 scope 请求。
       *
       * 刻意叫 `matchedViews` 而不是 `views`：`ki_scope_list` 的响应里已有一个
       * `views: ViewInfo[]`（对象数组），同名不同类型在实现时极易混用。
       */
      matchedViews?: string[];
      /** wiki 分区（REQ-20261225-003 · S-01）：不含记忆文档（记忆在 memories 分区） */
      results: SearchHit[];
      /** 记忆分区（source=all/memory 时出现；source=wiki 省略）：只含 title/anchor/content/score/truncated? */
      memories?: MemorySearchHit[];
      /** 记忆命中候选池总数（被 memory_limit 截断时 > memories.length） */
      memoryTotal?: number;
      /** 记忆分区降级（向量不可用等）时的原因 */
      memoryDegradedReason?: string;
      /** 本次来源（all/wiki/memory） */
      source?: SearchSource;
      /** 被跳过或受召回上限影响的 scope 及原因（多 scope 未注册 / 任意 scope 缺向量 Collection / 单成员检索失败 / 引擎候选上限导致的召回受限；无则省略） */
      skipped?: { scope: string; reason: string }[];
      /**
       * 本次**返回结果**按来源库的条数（仅多 scope / 视图请求返回，按条数降序）。
       *
       * 用途：视图把 N 个库折叠成一个名字后，只看 `results` 无法判断"是不是只有一两个库
       * 有内容"。跨库合并是按分数全局截断的（每库 topk=limit 后平铺排序），
       * 单库完全可能吃满 limit —— 有了这个字段，调用方能立刻看出覆盖面，
       * 而不是把"其余 N-1 个库没命中"误读成"这些库没内容"。
       */
      matchedByScope?: { scope: string; count: number }[];
      /** O1：语义侧降级为 FTS-only（查询 embedding 超时/网络失败）时置 true */
      degraded?: boolean;
      /** O1：降级原因（供调用方与用户诊断） */
      degradedReason?: string;
      /** 当前检索模式；缺省为 hybrid，fulltext 表示未调用 embedding。 */
      mode?: 'hybrid' | 'fulltext';
      /** 当前返回的文档结果数。fulltext 模式按文档聚合后计数。 */
      total?: number;
      /**
       * 纯后端检索耗时（ms，REQ-20261202-002 R1）。
       *
       * 口径：`executeSearch` 的本地分支内部 —— scope/视图展开 → 向量+全文 fan-out
       * → 跨库重排 → 原文回填，**不含** MCP/HTTP 传输与 daemon 排队。
       * 缺省表示调用方拿不到（老版本 daemon / 客户端侧计时兜底）。
       */
      durationMs?: number;
    }
  | {
      ok: false;
      error: string;
      degraded?: boolean;
      /** 纯后端耗时（ms）：失败也带，用于"为什么这次这么慢"的诊断（REQ-20261202-002 R3）。 */
      durationMs?: number;
      /**
       * 结构化错误码（如 VECTOR_DIMENSION_MISMATCH）。前端据此显示与导入页一致的
       * 处置指引——只给文案会让前端退回字符串匹配，检索页与导入页口径分叉。
       */
      code?: string;
    };

/** REQ-09：从 local KB 按 (group, relation) 取文件级原文；失败返回 null + hint */
export function fetchOriginal(scope: string, group: string, relation: string): { original: string; hint?: string } | null {
  try {
    const localKbPath = getLocalKbDir(scope, group);
    const localKb = readJson<Record<string, string>>(localKbPath);
    const original = localKb?.[relation] ?? null;
    if (original) return { original };
    // 本地 KB 缺失该 relation → 精简提示（REQ-09 与 REQ-02 引导去重，不重复完整恢复文案）
    return {
      original: '',
      hint: `原文不可用：本地 KB 缺失 relation "${relation}"（可尝试 sync-relation 或 ki restore ${scope} --rebuild-vector）`,
    };
  } catch {
    return { original: '', hint: '原文不可用：本地 KB 读取异常' };
  }
}

function mergeOriginalMatches(first?: OriginalMatch[], second?: OriginalMatch[]): OriginalMatch[] {
  const all = [...(first ?? []), ...(second ?? [])]
    .sort((a, b) => a.lineStart - b.lineStart || a.lineEnd - b.lineEnd);
  const merged: OriginalMatch[] = [];
  for (const match of all) {
    const previous = merged.at(-1);
    if (previous && match.lineStart <= previous.lineEnd + 1) {
      previous.lineEnd = Math.max(previous.lineEnd, match.lineEnd);
      const lines = new Map<number, string>();
      for (const line of previous.excerpt.split('\n')) {
        const separator = line.indexOf(' | ');
        if (separator > 0) lines.set(Number(line.slice(0, separator)), line);
      }
      for (const line of match.excerpt.split('\n')) {
        const separator = line.indexOf(' | ');
        if (separator > 0) lines.set(Number(line.slice(0, separator)), line);
      }
      previous.excerpt = [...lines.entries()]
        .sort(([a], [b]) => a - b)
        .map(([, line]) => line)
        .join('\n');
    } else {
      merged.push({ ...match });
    }
  }
  return merged;
}

function buildOriginalExcerpt(matches?: OriginalMatch[]): string | undefined {
  if (!matches || matches.length === 0) return undefined;
  return matches.map((match) => match.excerpt).join('\n…\n');
}

/**
 * 多库重排算法。
 * - `semantic-similarity`：`绝对相似度 + (bm25/50) × 1/61` —— 两项都不含库内名次
 * - `weighted`：两路归一加权（字面 6 成 / 名次 4 成 + 25 分位补偿）
 * - `dynamic-ratio`：`rrf + 1e-5 × bm25/rrf`，**仅用于页面上的临时算法对比**，验证后删除
 */
export type MultiRankingAlgorithm =
  | 'semantic-similarity'
  | 'semantic-fts-dominant'
  | 'semantic-fts-boost'
  | 'weighted'
  | 'dynamic-ratio'
  | 'semantic-first'
  | 'calibrated-semantic'
  | 'calibrated-adaptive';

/**
 * 由**引擎在库内算出最终分**的算法 —— 上层不能再重排（否则同一份分数被改两遍），
 * 候选原料也要放大（引擎需要更多候选才能按最终分选出正确的 top-N）。
 */
const ENGINE_FINAL_RANKINGS = new Set<MultiRankingAlgorithm>([
  'semantic-similarity',
  'semantic-fts-dominant',
  'semantic-fts-boost',
  'dynamic-ratio',
  'calibrated-semantic',
]);

/**
 * 自适应校正的幅度（仅 `calibrated-adaptive` 生效）。
 *
 * 校正因子 = `1 + α·(b/bMax − 0.5)`：字面分高于候选池中位的放大、低于的缩小。
 * 实测 α=0.2 时无关小库条数 0.50 → 0.17，库覆盖不变；α=0.3 能压到 0 但覆盖从 2.33 降到 2.17。
 */
const ADAPTIVE_ALPHA = 0.2;

/**
 * 检索主流程（**不计时**）。所有出口的 `durationMs` 由外层 `executeSearchLocal` 统一补——
 * 这里刻意不逐个 return 加字段：出口有 5 个（无可用库 ×2 / 全成员失败 / 成功 ×2 / 异常），
 * 逐处补必然漏掉一个，而漏掉的那个恰恰是"失败时看不到耗时"。
 */
async function executeSearchLocalInner(params: {
  scope?: string;
  query: string;
  limit?: number;
  ranking?: MultiRankingAlgorithm;
  semanticBonus?: number;
  threshold?: number;
  tags?: string;
  source?: SearchSource;
  memoryLimit?: number;
  /** 查询 embedding 超时（ms）；CLI/MCP/Web 的 timeout 按秒转换后传入。 */
  timeoutMs?: number;
  /** REQ-09：是否返回 local KB 文件级原文（默认 false；CLI --original / MCP include_original 显式开启） */
  includeOriginal?: boolean;
  mode?: 'hybrid' | 'fulltext';
}): Promise<SearchResult> {
  try {
    /**
     * 多库排序算法：未指定时用「字面主导」（`semantic-fts-dominant`）——
     * `语义相似度 + 字面分 ÷ 100`，两项都是绝对量、跨库可比。
     *
     * 页面上已不再提供算法选择，调用方（CLI / MCP）仍可显式传入用于排查对比。
     */
    const ranking = params.ranking ?? 'semantic-fts-dominant';
    // scope 解析（支持逗号分隔多 scope + 视图名）：去重保序、逐段字符集校验（非法快速失败）。
    // ★ 视图名 → 成员 scope 的**唯一展开点**在这里（scope-view.ts::resolveScopeTargets）。
    //   下游（vector-client fan-out / 命中回填 / 原文读取）只认真实 scope，完全不感知视图。
    const config = loadConfig();
    const expandStartedAt = Date.now();
    const targets = resolveScopeTargets(config, params.scope);
    const skipped: { scope: string; reason: string }[] = [...targets.skipped];
    /**
     * 是否走多库响应结构（返回 scopes / 命中标来源库）。
     * ★ 用「请求形态」而不是「生效数量」：strict 下 `--scope a,b` 可能只剩 1 个生效，
     *   但响应仍须给 scopes（既有调用方据此知道实际检索了哪些库）。
     */
    const multi = targets.multiRequested || targets.views.length > 0;
    /**
     * KB 目录存在性闸门（事件 #111）—— 检索只对**真实存在**的库发起。
     *
     * 为什么必须有：`resolveScopeTargets` 只做字符集校验与视图展开，default 模式下
     * 任意名字都会解析成功（那是写路径为兼容「未注册但有数据」的库设计的放行语义）；
     * 而检索层对不存在的库只会返回空数组。于是同一个名字在 `ki search` 得到
     * `ok:true / total:0`、在 `ki_group_list` 得到「知识库尚未导入（KB 目录不存在）」，
     * 用户与 AI 无法区分「库名不存在」与「库里确实没搜到」，只会反复换关键词重试。
     *
     * 判据用 `scopeDirExists`（目录存在），**不用** `listAllScopes`（要求有 KB 关系数据）：
     * 写路径（group create / import / sync-relation）都会 ensureScopeDir，故有数据的库
     * 目录必然存在；反过来「已建库但还没导入文档」应继续返回空结果，不能报不存在。
     *
     * 为什么放在这里而不是 `resolveScopeTargets`：那个函数是视图的**唯一展开点**，被
     * doc / tag / group-info / group-list / scope-heat 等 9 处复用且是零 IO 纯函数，
     * 在它内部落盘探测会把影响面扩到所有调用方（见事件 #111 的影响分析）。
     */
    const scopes: string[] = [];
    for (const scope of targets.scopes) {
      if (scopeDirExists(scope)) {
        scopes.push(scope);
        continue;
      }
      skipped.push({
        scope,
        // ★ reason 刻意**不以** MISSING_COLLECTION_REASON_PREFIX（'无向量 Collection'）开头：
        //   hybrid 降级为全文时，下方会按该前缀整批清理 skipped（那条提示届时确实不成立），
        //   撞前缀会让「库根本不存在」这条唯一诊断在降级路径上被自己删掉 —— 修了等于没修。
        reason: `知识库 "${scope}" 尚未导入（KB 目录不存在）`,
      });
    }
    // O1：查询 embedding 降级为 FTS-only 时记录一次（两处 vectorSearch 调用共用）
    let degradeReason: string | undefined;

    if (scopes.length === 0) {
      /**
       * 纯单库请求（`multi=false`）走与 `ki_group_list` / `ki_get_module_info` 同源的文案
       * 并给出路，避免用户在同一名字上拿到两个答案。视图请求恒为 `multi=true`，
       * 多库 / 视图仍按既有格式逐项列出原因（调用方据此定位是哪一段写错了）。
       */
      const single = !multi && skipped.length === 1 ? skipped[0] : null;
      if (single) {
        return {
          ok: false,
          error: `${single.reason}；请核对库名，若以为是知识视图请执行 ki view list 查看`,
        };
      }
      return {
        ok: false,
        error: `无可检索的 scope：${skipped.map((k) => `${k.scope}（${k.reason}）`).join('；')}`,
      };
    }

    // 展开可观测（S-02 B13）：视图把 N 个库折叠成一个名字后，"慢在展开还是慢在 fan-out"
    // 从外部完全看不出来，故打一行；成员多或展开慢时升为 ⚠ 以便直接扫到。
    if (targets.views.length > 0) {
      const costMs = Date.now() - expandStartedAt;
      const heavy = scopes.length >= 10 || costMs > 50;
      process.stderr.write(
        `${heavy ? '⚠ ' : ''}[view] ${targets.views.join(',')} → ${scopes.length} 个成员`
        + `（展开 ${costMs}ms${skipped.length > 0 ? `，跳过 ${skipped.length}` : ''}）\n`,
      );
    }

    const searchSource: SearchSource = params.source === 'memory' ? 'memory' : params.source === 'wiki' ? 'wiki' : 'all';
    // ★ let 而非 const：默认 hybrid 但向量库无任何 tag（库内全是 FTS-only 文档）时，
    //   下方会回退为全文检索 —— 那次查询的语义与返回字段（mode/total、原文命中行号生成）
    //   都必须按全文处理，否则会返回"有结果却没有 excerpt/行号"的半成品。
    let isFullText = params.mode === 'fulltext';

    // 全文模式不依赖 embedding provider，也不要求 hybrid Collection 存在。
    // source=memory 时不查 wiki 分区，避免无谓的可用性检测/Collection 缺失提示。
    if (!isFullText && searchSource !== 'memory') {
      // 向量服务可用性检测（以首个 scope 触发中断标记前置检测引导）
      const avail = await ensureVectorAvailable(scopes[0]);
      if (!avail.available) {
        /**
         * ★ 向量能力不可用（未配置/无效 key、向量库被占用…）不应让**全文检索一起不可用**。
         * 原文返回 `ok:false`：降级启动（`ki mcp` 允许 embedding 不可用仍启动）生效后，
         * CLI 默认搜索与 MCP 的检索工具会整体报错 —— 用户明明有 FTS 索引却搜不到任何东西，
         * 与"至少能用全文检索"的降级目标直接冲突（Web 端不受影响：SearchPage 在
         * `vectorAvailable=false` 时本来就改发 `mode:'fulltext'`）。
         * 现改为降级到全文并继续执行，原因写进 degradedReason（禁止静默降级）。
         */
        isFullText = true;
        degradeReason = `向量检索不可用（${avail.reason || '未检测到向量服务'}），已降级为全文检索`;
      }
    }

    // Collection 缺失检测（REQ-11 降级标记）：vectorSearch 的 fan-out 会静默跳过
    // 「已解析为合法 scope、但 Collection 目录不存在或为空」的分片（避免查询意外
    // 创建新库）。不上报就是静默漏召回：存量未迁移或目录被外部删除都会表现为
    // “搜不到”且零可诊断信息，故在此显式记录并给出出路。
    const missingCollections = isFullText || searchSource === 'memory' ? [] : findMissingScopeCollections(scopes);
    for (const missing of missingCollections) {
      skipped.push({
        scope: missing,
        // 多库时口径不同：这些库是「没有语义能力」而不只是「没建索引」，
        // 提示要直接给替代路径，否则用户只会看到「一个库被跳过」。
        reason: multi
          ? `${MISSING_COLLECTION_REASON_PREFIX}；该库没有向量索引，未参与本次语义检索。如需检索它，请用全文模式（--mode fulltext）或单独指定该库`
          : `${MISSING_COLLECTION_REASON_PREFIX}（尚未导入，或仍是旧版单 Collection 布局）；当前不支持旧布局迁移，请执行 ki import 重新导入`,
      });
    }

    // 显式传 tags → 单次查询（多 tag OR，复用 vectorSearch 的 buildScopeTagFilter）。
    // 不传 tags（默认搜全部）→ 单次多 tag OR 查询：内部按 tag 分组取候选并保证
    // 无论哪条路径，最终都按 limit 统一截断。
    // 引擎单次检索 topk 上限为 1000（SEARCH_TOPK_MAX），所有放大都要先收敛。
    // 多 scope：各 Collection fan-out 后应用层合并，query vector 在 fan-out 前只生成一次。
    const hiddenByScope = new Map(scopes.map((scope) => [scope, hiddenEditIndexIds(scope)]));
    const hiddenTotal = [...hiddenByScope.values()].reduce((sum, ids) => sum + ids.size, 0);
    const HIDDEN_HEADROOM_CAP = 1_000;
    const hiddenHeadroom = Math.min(HIDDEN_HEADROOM_CAP, hiddenTotal);
    // 待隐藏 ID 超过补位上限时，被过滤的候选可能挤掉真实结果，导致返回条数少于 limit。
    // 这是无法在本层完全消除的近似（检索 topk 有界），但必须显式上报，避免静默漏召回。
    const hiddenOverflow = hiddenTotal > HIDDEN_HEADROOM_CAP;
    if (hiddenOverflow) {
      skipped.push({
        scope: scopes.join(','),
        reason: `有 ${hiddenTotal} 条索引处于编辑中间态，超出 ${HIDDEN_HEADROOM_CAP} 条补位上限；结果可能少于 limit，请稍后重试`,
      });
    }
    const isVisibleHit = (hit: VectorSearchResult): boolean => {
      const hitScope = hit.scope ?? (scopes.length === 1 ? scopes[0] : undefined);
      return !hitScope || !hiddenByScope.get(hitScope)?.has(hit.ftsId ?? hit.memoryId);
    };
    /**
     * 单成员失败（维度不匹配 / 库被占用 / 索引损坏…）：**跳过该成员并上报**，
     * 其余库照常出结果。
     *
     * 与「Collection 不存在」的处理口径对齐（那条路径一直走 skipped）；
     * 视图把跨时期导入的一批库聚在一起，其中残留旧维度是常态，
     * 若整单失败，N-1 个完好库一条也搜不到，用户无从知道是哪一环的问题。
     */
    const scopeErrors: { scope: string; reason: string; code?: string }[] = [];
    const onScopeError = (scope: string, err: Error): void => {
      const code = (err as Error & { code?: string }).code;
      scopeErrors.push({ scope, reason: err.message, ...(code ? { code } : {}) });
      skipped.push({ scope, reason: err.message });
    };
    /**
     * 全部成员都失败时不能返回"空结果"（会被误读成"没有命中"）—— 保留 fail-loud。
     * 分母是**真正参与查询的库**（缺 Collection 的库已单独进 skipped，不参与 fan-out）。
     */
    const abortIfAllScopesFailed = (): SearchResult | null => {
      const queried = scopes.length - missingCollections.length;
      if (scopeErrors.length === 0 || scopeErrors.length < queried) return null;
      return {
        ok: false,
        error: `所有成员库检索失败：${scopeErrors.map((e) => `${e.scope}（${e.reason}）`).join('；')}`,
        ...(scopeErrors[0]?.code ? { code: scopeErrors[0].code } : {}),
      };
    };
    let raw: VectorSearchResult[];
    let fullTextCandidateLimit = 0;
    if (searchSource === 'memory') {
      raw = [];
    } else if (isFullText) {
      const requestedCandidateLimit = Math.max((params.limit ?? 10) * 10, 50) + hiddenHeadroom;
      fullTextCandidateLimit = Math.min(requestedCandidateLimit, SEARCH_TOPK_MAX);
      if (requestedCandidateLimit > fullTextCandidateLimit) {
        skipped.push({
          scope: scopes.join(','),
          reason: `全文检索候选数 ${requestedCandidateLimit} 超过引擎单次检索上限 ${SEARCH_TOPK_MAX}；已按上限检索，结果可能少于 limit。可降低 limit`,
        });
      }
      raw = await fullTextSearch({
        scopes,
        query: params.query,
        // FTS 返回的是 chunk，先多取候选，再在本层按文档聚合并执行最终 limit，
        // 避免同一文档的多个 chunk 占满 MCP 的文档结果名额。
        limit: fullTextCandidateLimit,
        tags: params.tags,
        // source=all/wiki：results 只含 wiki，检索层用 not_contain_any 排除记忆（REQ-20261225-003 · S-01）
        excludeTags: [MEMORY_TAG],
        onScopeError,
      });
    } else {
      /**
       * FIX-2b（REQ-20261130-001）：**不传 tags = 不加任何 tag 过滤**。
       *
       * 原实现枚举全部 tag（`vectorListTags`），再按 `limit × tag 数` 放大 topk、
       * 按 tag 分组限额、最后按 `TAG_PRIORITY`（ki-search 优先）排序。三个问题：
       *   1. 配额算法对小标签极不划算（226 个标签里 220 个可能只有 1 条向量）；
       *   2. topk 被引擎上限 1000 截断后正文召回反而变少；
       *   3. 每次检索都要全量扫描标签（ai-docs 39464 条）。
       * 内建 tag 取消后这套机制的前提（"必须有 tag 才能检索"）已不存在，整段移除。
       *
       * ⚠️ 降级判据必须换（§4.5 G4）：原判据 `tagNames.length === 0` 在数组化后
       * **必然成立**（无标签文档 tags 为 `[]`，`vectorListTags` 会跳过空标签），
       * 会让 dense 检索全部静默降级为全文——结果变差但没有报错。
       * 改为「dense 集合是否真的有数据」。
       */
      const denseEmpty = await isDenseCollectionEmpty(scopes);

      if (denseEmpty) {
        /**
         * ★ 向量库确实没有 dense 数据 ⇒ 这些 scope 只有 FTS-only 文档
         * （`import --no-vector` 导入，或 embedding 不可用期间导入的那批）。
         * 回退到全文检索（与 `--mode fulltext` 同一条路径），并显式标记降级原因，
         * 避免用户看到"搜不到"却拿不到任何可诊断信息。
         */
        const requestedCandidateLimit = Math.max((params.limit ?? 10) * 10, 50) + hiddenHeadroom;
        fullTextCandidateLimit = Math.min(requestedCandidateLimit, SEARCH_TOPK_MAX);
        raw = await fullTextSearch({
          scopes,
          query: params.query,
          limit: fullTextCandidateLimit,
          tags: params.tags,
          excludeTags: [MEMORY_TAG],
          onScopeError,
        });
        isFullText = true;
        degradeReason ??= '向量库无任何索引（文档可能仅有全文索引），已降级为全文检索';
        // 本次查询不查向量 ⇒ 前面那条「无向量 Collection … 请执行 ki import 重新导入」不再成立
        for (let i = skipped.length - 1; i >= 0; i--) {
          if (skipped[i].reason.startsWith(MISSING_COLLECTION_REASON_PREFIX)) skipped.splice(i, 1);
        }
      } else {
        // 纯 scope 过滤（tags 为空时不加 tag 条件）：一次普通检索，不做 tag 配额分配。
        const mergeBoost = multi && !ENGINE_FINAL_RANKINGS.has(ranking) ? 2 : 1;
        const requestedTopk = ((params.limit ?? 10) + hiddenHeadroom) * mergeBoost;
        const topk = Math.min(requestedTopk, SEARCH_TOPK_MAX);
        if (requestedTopk > topk) {
          skipped.push({
            scope: scopes.join(','),
            reason: `limit ${params.limit ?? 10} 加隐藏补位 ${hiddenHeadroom} 超过引擎单次检索上限 ${SEARCH_TOPK_MAX}；已按 ${topk} 检索，结果可能少于 limit`,
          });
        }
        raw = await vectorSearch({
          scopes,
          query: params.query,
          limit: topk,
          threshold: params.threshold,
          tags: params.tags,
          excludeTags: [MEMORY_TAG],
          timeoutMs: params.timeoutMs,
          onDegrade: (reason) => { degradeReason ??= reason; },
          onScopeError,
          ranking,
          semanticBonus: params.semanticBonus,
        });
      }
    }

    // 全部成员都检索失败 → 保留 fail-loud（不能返回空结果冒充"没有命中"）
    const allScopesFailed = abortIfAllScopesFailed();
    if (allScopesFailed) return allScopesFailed;

    // 编辑发布期间，新索引尚未成为正式版本；清理失败的旧索引也不应继续召回。
    // 草稿清单先于 zvec 写入持久化，故读路径可按 ID 排除两类中间态。
    raw = raw.filter(isVisibleHit);

    /**
     * 多库跨库重排：把「库内名次分」与「字面绝对分」归一后加权，压住小库的虚高排名。
     *
     * 数据来自引擎随 hybrid 一起返回的 `ftsScore`（分路 BM25），**不需要再 fan-out 一轮**。
     * 不重排的三种情况：单库（零回归）、全文模式（本来就是字面排序）、
     * 本次已降级（两路已合并成一路，再加权等于同一份分数算两遍）。
     */
    /**
     * 多库跨库重排。
     *
     * ★ `dynamic-ratio` 不走这里：它的公式只依赖名次分的量级，引擎已经在**库内**
     *   算好最终分并按最终分截断 —— 再排一次等于把同一份分数改两遍。
     *   其余算法（依赖候选池最大值）仍在合并层做。
     */
    if (multi && !isFullText && degradeReason === undefined && !ENGINE_FINAL_RANKINGS.has(ranking)) {
      raw = rerankMultiScope(raw, ranking);
    }

    // 按 memoryId 反查 relations-cache：命中附加 group / relation 定位原文。
    // 多 scope：按命中所属 scope 选对应 relation-map（跨 scope 不错配）；
    // 命中缺 scope 字段时单 scope 兜底到唯一检索 scope。
    //（getRelationMap 带 TTL+mtime 缓存：首次构建 O(N)，后续 O(1)）
    const includeOriginal = params.includeOriginal === true;
    const originalFetchByDocument = new Map<string, ReturnType<typeof fetchOriginal>>();
    const originalLocatorByDocument = new Map<string, OriginalLocator>();
    const directMatchesByDocument = new Map<string, OriginalMatch[]>();
    const inferredRangeByChunk = new Map<string, SourceLineRange | undefined>();
    const unmappedChunkByDocument = new Set<string>();
    const fallbackMatchByDocument = new Set<string>();
    const rankingContextsByHit = new Map<SearchHit, OriginalMatchRankingContext[]>();
    const relationMaps = new Map<string, ReturnType<typeof getRelationMap>>(
      scopes.map((s) => [s, getRelationMap(s)]),
    );
    // FIX-4：辅助通道（ki-relation / ki-path）已取消，不再需要 aux 反查索引。
    const results: SearchHit[] = raw.map((r) => {
      const hit: SearchHit = { ...r };
      // 命中归属 scope：向量字段透出；单 scope 兜底唯一检索 scope（字段由全部写入路径填充，兜底仅防御）
      const hitScope = r.scope ?? (scopes.length === 1 ? scopes[0] : undefined);
      // 多 scope 命中标注来源（单 scope 保持现状不标注）；只标注确定归属，不猜测（与反查/原文路径同源）
      if (multi && hitScope) hit.scope = hitScope;
      const map = hitScope ? relationMaps.get(hitScope) : undefined;
      const lookupId = r.ftsId ?? r.memoryId;
      // FIX-4：辅助通道已取消，不再需要 aux 反推兜底
      const meta = map?.get(lookupId);
      if (meta) {
        hit.group = meta.group;
        // ki-path 命中只能定位到 Group（没有单一文件可指），relation 为空串时保持不写入
        if (meta.relation) hit.relation = meta.relation;
        if (meta.sourcePath) hit.sourcePath = meta.sourcePath;
        // 自定义标签以向量字段为准（FIX-4：tags 就是全量标签数组）；
        // relations-cache 的 meta.tags 仅在向量字段缺失时兜底。
        if ((!hit.tags || hit.tags.length === 0) && meta.tags && meta.tags.length > 0) {
          hit.tags = meta.tags;
        }
      }
      if (r.ftsId) hit.ftsIds = [r.ftsId];
      const documentKey = fullTextDocumentKey(hit);
      // 原文召回：includeOriginal 返回完整原文；fulltext 模式即使未请求完整原文，
      // 也必须读取 local KB 生成命中片段和行号，避免 MCP 只能看到清洗 chunk。
      // 原文不可用（含 relation 反查缺失）时降级：以向量文档 content 兜底，并提示没有原文。
      // 多 scope：按命中所属 scope 的本地 KB 取原文（跨 scope 不错配）
      if (includeOriginal || isFullText) {
        const originalGroup = meta?.group ?? hit.group;
        const originalRelation = meta?.relation ?? hit.relation;
        let fetched: ReturnType<typeof fetchOriginal>;
        if (originalFetchByDocument.has(documentKey)) {
          fetched = originalFetchByDocument.get(documentKey) ?? null;
        } else {
          fetched = originalGroup && originalRelation && hitScope
            ? fetchOriginal(hitScope, originalGroup, originalRelation)
            : null;
          originalFetchByDocument.set(documentKey, fetched);
        }
        if (fetched?.original) {
          hit.originalRetrieved = true;
          if (includeOriginal) hit.original = fetched.original;
          if (isFullText) {
            const locator: FtsLocator | undefined = meta?.ftsLocator;
            let sourceLocator = originalLocatorByDocument.get(documentKey);
            if (!sourceLocator) {
              sourceLocator = createOriginalLocator(fetched.original);
              originalLocatorByDocument.set(documentKey, sourceLocator);
              directMatchesByDocument.set(documentKey, sourceLocator.locate(params.query));
            }
            const directMatches = directMatchesByDocument.get(documentKey) ?? [];
            // FTS-only 优先使用持久化 locator；其他索引从 chunk 锚点推导范围，
            // 让字面查询命中之外的 fallback 仍关联到产生它的 chunk。若 direct 命中且
            // 全局候选池已饱和，则不对每个无 locator chunk 再搜索原文，完整性显式降级。
            const chunkKey = JSON.stringify([documentKey, r.content]);
            let inferredRange: SourceLineRange | undefined = locator;
            const canInferRange = !locator && (directMatches.length === 0 || raw.length < fullTextCandidateLimit);
            if (!inferredRange && canInferRange && inferredRangeByChunk.has(chunkKey)) {
              inferredRange = inferredRangeByChunk.get(chunkKey);
            } else if (!inferredRange && canInferRange) {
              inferredRange = sourceLocator.locateChunkRange(r.content);
              inferredRangeByChunk.set(chunkKey, inferredRange);
            }
            if (!locator && (!canInferRange || !inferredRange)) unmappedChunkByDocument.add(documentKey);
            let matches: OriginalMatch[];
            let rankingFallbackUsed = false;
            if (inferredRange) {
              const directChunkMatches = sourceLocator.locate(params.query, { range: inferredRange });
              if (directChunkMatches.length > 0) {
                matches = directChunkMatches;
              } else {
                matches = sourceLocator.locate(params.query, {
                  fallbackText: r.content,
                  range: inferredRange,
                  fallbackOnly: true,
                });
                rankingFallbackUsed = matches.length > 0;
                // 锚点范围可能只覆盖 chunk 的一小部分（清洗在行内删掉了路径/行号等，
                // 只有仍与原文连续的片段能当锚点）：此时范围外仍可能有该 chunk 的原文命中，
                // 硬过滤会让"原文有内容却查不到行号"。范围跨度小于 chunk 自身行数即视为
                // 不可信锚点，放开范围用 chunk 词项在整篇原文兜底，并把该 chunk 标记为
                // 未映射（matchCountComplete 因此降级，避免静默声称计数完整）。
                const chunkLineCount = r.content.split('\n').length;
                if (matches.length === 0 && chunkLineCount > inferredRange.lineEnd - inferredRange.lineStart + 1) {
                  const wideMatches = sourceLocator.locate(params.query, { fallbackText: r.content, fallbackOnly: true });
                  if (wideMatches.length > 0) {
                    matches = wideMatches;
                    rankingFallbackUsed = true;
                    unmappedChunkByDocument.add(documentKey);
                  }
                }
              }
            } else if (directMatches.length > 0) {
              matches = directMatches;
            } else {
              matches = sourceLocator.locate(params.query, { fallbackText: r.content });
              rankingFallbackUsed = matches.length > 0;
            }
            hit.matches = matches;
            if (rankingFallbackUsed) {
              fallbackMatchByDocument.add(documentKey);
              rankingContextsByHit.set(hit, [{ matches, fallbackText: r.content, score: r.score }]);
            }
            hit.totalLines = sourceLocator.totalLines;
            if (matches.length > 0) {
              hit.originalExcerpt = matches.map((match) => match.excerpt).join('\n…\n');
            } else {
              hit.originalHint = '原文存在，但无法从当前查询/清洗 chunk 复核精确命中行；未伪造行号';
            }
          }
        } else {
          hit.originalRetrieved = false;
          // fulltext 模式保留清洗 chunk 作为结果主体；includeOriginal 兼容旧行为也继续返回兜底内容。
          if (includeOriginal) hit.original = r.content;
          hit.originalHint = fetched?.hint ?? '原文不可用：无法定位 local KB 原文';
          if (isFullText) hit.matches = [];
        }
      }
      return hit;
    });

    // fulltext：按文档聚合 chunk/tag 命中。一个文档保留最高分，同时合并所有可复核的
    // FTS ID 与原文命中行区间；最终文档 limit 与每文档命中区域 limit 都在聚合后执行。
    if (isFullText) {
      const grouped = new Map<string, SearchHit>();
      const rankingContextsByDocument = new Map<string, OriginalMatchRankingContext[]>();
      for (const hit of results) {
        const key = fullTextDocumentKey(hit);
        const contexts = rankingContextsByHit.get(hit) ?? [];
        if (contexts.length > 0) {
          const documentContexts = rankingContextsByDocument.get(key);
          if (documentContexts) documentContexts.push(...contexts);
          else rankingContextsByDocument.set(key, [...contexts]);
        }
        const previous = grouped.get(key);
        if (!previous) {
          grouped.set(key, hit);
          continue;
        }
        const previousScore = previous.score ?? 0;
        const currentScore = hit.score ?? 0;
        if (currentScore > previousScore) {
          hit.ftsIds = [...new Set([...(previous.ftsIds ?? []), ...(hit.ftsIds ?? [])])];
          hit.matches = mergeOriginalMatches(previous.matches, hit.matches);
          hit.originalExcerpt = buildOriginalExcerpt(hit.matches);
          if (previous.original && !hit.original) hit.original = previous.original;
          if (previous.originalRetrieved && !hit.originalRetrieved) hit.originalRetrieved = true;
          if (!hit.totalLines) hit.totalLines = previous.totalLines;
          hit.deduplicated = true;
          grouped.set(key, hit);
        } else {
          previous.ftsIds = [...new Set([...(previous.ftsIds ?? []), ...(hit.ftsIds ?? [])])];
          previous.matches = mergeOriginalMatches(previous.matches, hit.matches);
          previous.originalExcerpt = buildOriginalExcerpt(previous.matches);
          previous.deduplicated = true;
          if (!previous.original && hit.original) previous.original = hit.original;
          if (hit.originalRetrieved) previous.originalRetrieved = true;
          if (!previous.totalLines) previous.totalLines = hit.totalLines;
        }
      }
      for (const hit of grouped.values()) {
        const key = fullTextDocumentKey(hit);
        const originalLocator = originalLocatorByDocument.get(key);
        const directMatches = directMatchesByDocument.get(key) ?? [];
        const candidateMatches = mergeOriginalMatches(hit.matches);
        // 合并完整原文直查与 chunk-specific fallback：直查覆盖所有字面命中，
        // fallback 补足清洗/分词差异；候选池饱和且存在额外 fallback 时只可确认下界。
        const allMatches = mergeOriginalMatches(directMatches, candidateMatches);
        const selectedMatches = selectTopOriginalMatches(
          allMatches,
          params.query,
          DEFAULT_ORIGINAL_MATCH_LIMIT,
          { fallbackContexts: rankingContextsByDocument.get(key) },
        );
        hit.matches = selectedMatches;
        // 逐条 chunk 的原始提示在聚合补齐命中后不再成立，否则会出现
        // "matches 有行号 + originalHint 说无法复核" 的自相矛盾响应。
        if (selectedMatches.length > 0) delete hit.originalHint;
        hit.matchCount = allMatches.length;
        const candidateAddsUnverifiedRegions = candidateMatches.some((candidate) => (
          !directMatches.some((direct) => candidate.lineStart >= direct.lineStart && candidate.lineEnd <= direct.lineEnd)
        ));
        hit.matchCountComplete = Boolean(originalLocator)
          && !unmappedChunkByDocument.has(key)
          && (raw.length < fullTextCandidateLimit || (
            directMatches.length > 0
            && !candidateAddsUnverifiedRegions
            && !fallbackMatchByDocument.has(key)
          ));
        hit.matchesTruncated = allMatches.length > selectedMatches.length
          || (Boolean(originalLocator) && !hit.matchCountComplete);
        hit.originalExcerpt = buildOriginalExcerpt(selectedMatches);
      }
      results.length = 0;
      results.push(...grouped.values());
      results.sort((a, b) => (b.score ?? 0) - (a.score ?? 0));
      results.splice(params.limit ?? 10);
    }

    // Multi-tag 去重：同一 (scope, group, relation) 因多 tag 写入产生多条向量命中 → 保留 score 最高的一条。
    // 多 scope 时 key 含 scope：不同 scope 的同名文档是不同知识，不得互相去重。
    //（sync-relation 为每个自定义 tag 各写一个 content 向量，搜索时同一文档会重复返回）
    if (!isFullText) {
      const best = new Map<string, SearchHit>();
      for (const hit of results) {
        const key = hit.group && hit.relation ? fullTextDocumentKey(hit) : '';
        if (!key) continue;
        const prev = best.get(key);
        if (!prev || (hit.score ?? 0) > (prev.score ?? 0)) {
          best.set(key, hit);
        }
      }
      if (best.size > 0 && best.size < results.length) {
        results.length = 0;
        results.push(...best.values());
        // 保持 score 降序（跨 scope 单集合，得分可比，统一排序）
        results.sort((a, b) => (b.score ?? 0) - (a.score ?? 0));
      }
    }

    // limit 是整次检索的返回条数上限（MCP 工具/CLI 的公开契约）：
    // 去重后统一截断。FIX-4 后不再有"辅助向量挤进 limit"的问题（辅助向量已取消），
    // 结果直接按分数降序即可。
    results.sort((a, b) => (b.score ?? 0) - (a.score ?? 0));
    results.splice(params.limit ?? 10);

    /**
     * 覆盖面统计（仅多 scope / 视图）：返回结果按来源库计数。
     *
     * 跨库合并是"每库 topk=limit → 平铺 → 按分数全局截断"，单库完全可能吃满 limit；
     * 没有这个字段时，"其余 N-1 个库一条没出"与"这些库本来就没内容"在响应上无法区分。
     */
    const matchedByScope = (() => {
      if (!multi) return undefined;
      const counts = new Map<string, number>();
      for (const hit of results) {
        const hitScope = hit.scope ?? (scopes.length === 1 ? scopes[0] : undefined);
        if (!hitScope) continue;
        counts.set(hitScope, (counts.get(hitScope) ?? 0) + 1);
      }
      return [...counts.entries()]
        .map(([scope, count]) => ({ scope, count }))
        .sort((a, b) => b.count - a.count || a.scope.localeCompare(b.scope));
    })();

    // 非全文模式保持原有 include_original 的完整原文去重行为；全文模式已在上方聚合。
    if (includeOriginal && !isFullText) {
      const seen = new Set<string>();
      for (const hit of results) {
        const key = hit.group && hit.relation ? fullTextDocumentKey(hit) : '';
        if (key && seen.has(key)) {
          // 同一文件多 chunk 命中：原文已在前一条返回，本条省略 original；
          // originalRetrieved 保持 true（非失败），并标注 deduplicated 供消费方区分
          delete hit.original;
          hit.originalRetrieved = true;
          hit.deduplicated = true;
        } else if (key) {
          seen.add(key);
        }
      }
    }

    // 记忆分区（REQ-20261225-003 · S-01）：source=all/memory 时查记忆并补全 title/锚点/正文。
    // 只进 memories 分区，不混入 results（results 恒为 wiki 分区）。
    let memories: MemorySearchHit[] | undefined;
    let memoryTotal: number | undefined;
    let memoryDegradedReason: string | undefined;
    if (searchSource !== 'wiki') {
      const memoryLimit = Math.min(
        MEMORY_HIT_MAX_LIMIT,
        Math.max(1, Math.floor(params.memoryLimit ?? MEMORY_HIT_DEFAULT_LIMIT)),
      );
      const collected: MemorySearchHitInternal[] = [];
      let totalHits = 0;
      const degradeNotes: string[] = [];
      // 复用 HTTP 预计算的查询向量（无预计算时 searchMemoryHits 内部自行 embed）
      const memTimeoutMs = params.timeoutMs ?? loadConfig().embedding.queryTimeoutMs ?? DEFAULT_QUERY_EMBED_TIMEOUT_MS;
      const precomputedVector = !isFullText
        ? getPrecomputedQueryVector(params.query, memTimeoutMs)
        : undefined;
      const sharedQueryVector = precomputedVector?.kind === 'vector' ? precomputedVector.vector : undefined;
      for (const sc of scopes) {
        try {
          const hitRes = await searchMemoryHits(sc, params.query, {
            ...(sharedQueryVector !== undefined ? { queryVector: sharedQueryVector } : {}),
            // 多取候选再按分数全局截断（memoryLimit 是最终返回上限）
            limit: MEMORY_HIT_MAX_LIMIT,
            mode: isFullText ? 'fulltext' : 'hybrid',
            ...(params.threshold !== undefined ? { threshold: params.threshold } : {}),
            ...(params.timeoutMs !== undefined ? { timeoutMs: params.timeoutMs } : {}),
          });
          totalHits += hitRes.total;
          if (hitRes.degradedReason) degradeNotes.push(hitRes.degradedReason);
          for (const it of hitRes.items) collected.push(it);
        } catch (err) {
          skipped.push({ scope: sc, reason: `记忆检索失败：${(err as Error).message}` });
        }
        try {
          // 自动记忆（会话记忆）只读合并（2026-12-29 用户拍板：写入即可搜；不写正式库/不计冷热）。
          // 其 autoScore 为词法分（0~0.99），不使用面向语义量表的 threshold，单独按名额选取。
          const auto = searchAutomaticMemories(sc, params.query, { limit: MEMORY_HIT_MAX_LIMIT });
          for (const it of auto.items) {
            const truncated = it.content.length > MEMORY_HIT_CONTENT_MAX;
            collected.push({
              scope: sc,
              relationKey: '',
              title: it.title,
              anchor: it.anchor,
              content: truncated ? `${it.content.slice(0, MEMORY_HIT_CONTENT_MAX)}…` : it.content,
              score: it.score,
              ...(truncated ? { truncated: true } : {}),
              temporary: true,
              expiresAt: it.expiresAt,
              ...(it.event ? { event: it.event } : {}),
            });
          }
          totalHits += Math.min(auto.total, MEMORY_HIT_MAX_LIMIT);
        } catch (err) {
          // 读取失败不阻断正式记忆检索，但要留下可观察的降级原因（不能静默当成「没有自动记忆」）
          degradeNotes.push(`自动记忆读取失败：${(err as Error).message}`);
        }
      }
      // 选取（冷热不参与排序；正式记忆与临时记忆分池，临时条目有独立名额）
      const picked = pickMemoryHits(collected, memoryLimit);
      memories = picked.map((it) => ({
        title: it.title,
        anchor: it.anchor,
        content: it.content,
        score: it.score,
        ...(it.truncated ? { truncated: true } : {}),
        ...(it.temporary ? { temporary: true } : {}),
        ...(it.expiresAt ? { expiresAt: it.expiresAt } : {}),
        ...(it.event ? { event: it.event } : {}),
      }));
      memoryTotal = totalHits;
      // 命中计数（REQ-20261225-003 · S-03）：只对本次实际返回的正式记忆触发 recordUse（5 分钟防刷）；
      // 自动记忆（temporary，无 relationKey）不计冷热，避免临时条目污染正式记忆热度。
      try {
        const keysByScope = new Map<string, string[]>();
        for (const it of picked) {
          if (it.temporary || !it.relationKey) continue;
          const list = keysByScope.get(it.scope) ?? [];
          list.push(it.relationKey);
          keysByScope.set(it.scope, list);
        }
        for (const [sc, keys] of keysByScope) recordMemoryUse(sc, keys);
      } catch { /* 计数失败不阻断检索 */ }
      if (degradeNotes.length > 0) memoryDegradedReason = [...new Set(degradeNotes)].join('；');
    }
    const memoryFields = memories !== undefined
      ? {
          source: searchSource,
          memories,
          ...(memoryTotal !== undefined ? { memoryTotal } : {}),
          ...(memoryDegradedReason ? { memoryDegradedReason } : {}),
        }
      : { source: searchSource };

    // 响应结构：单 scope 保持现状（向后兼容）；多 scope 增量返回 scopes 与命中级 scope。
    // skipped 不再仅限多 scope：单 scope 的 Collection 缺失同样是漏召回，必须显式标记。
    const degradeFields = degradeReason !== undefined
      ? { degraded: true, degradedReason: degradeReason }
      : {};
    // 纯 scope 请求不加该字段（与改造前逐字节一致）；只要用过视图就带上
    const viewFields = targets.views.length > 0 ? { matchedViews: targets.views } : {};
    const coverageFields = matchedByScope ? { matchedByScope } : {};
    return multi
      ? { ok: true, scope: scopes[0], scopes, ...viewFields, ...coverageFields, results, ...memoryFields, ...(isFullText ? { total: results.length } : {}), ...(skipped.length > 0 ? { skipped } : {}), ...(isFullText ? { mode: 'fulltext' as const } : {}), ...degradeFields }
      : { ok: true, scope: scopes[0], ...viewFields, ...coverageFields, results, ...memoryFields, ...(isFullText ? { total: results.length } : {}), ...(skipped.length > 0 ? { skipped } : {}), ...(isFullText ? { mode: 'fulltext' as const } : {}), ...degradeFields };
  } catch (err) {
    const e = err as Error & { code?: string };
    // 保留 code：HTTP/MCP 两条出口都按 code 透传，前端才能区分"维度不匹配需重建"与普通失败
    return { ok: false, error: e.message, ...(e.code ? { code: e.code } : {}) };
  }
}

/**
 * 检索入口（对外）：给内层结果补 `durationMs`（REQ-20261202-002 R1）。
 *
 * ★ 计时放在这一层而不是内层逐出口：内层有 5 个 return，逐处加必然漏；
 *   而"漏掉的那个"通常是 catch 或全成员失败 —— 正是用户最需要耗时的时候。
 * ★ 用 `performance.now()` 而不是 `Date.now()`：后者受系统时钟回拨影响，可能出负数。
 * ★ 向下取整到 1ms 下界：极快的空查询会量出 0.x ms，显示成 `0ms` 反而像没测。
 */
async function executeSearchLocal(params: Parameters<typeof executeSearchLocalInner>[0]): Promise<SearchResult> {
  const startedAt = performance.now();
  const result = await executeSearchLocalInner(params);
  const durationMs = Math.max(1, Math.round(performance.now() - startedAt));
  // 展开在结果之后：`durationMs` 由这里统一写，内层无需知情
  return { ...result, durationMs } as SearchResult;
}

export async function executeSearch(params: {
  scope?: string;
  query: string;
  limit?: number;
  threshold?: number;
  tags?: string;
  /** 查询 embedding 超时（ms）；未传时使用配置中的默认值。 */
  timeoutMs?: number;
  includeOriginal?: boolean;
  mode?: 'hybrid' | 'fulltext';
  /** 多库重排算法（默认 weighted；dynamic-ratio 仅用于算法对比，见 TEMP 注释） */
  ranking?: MultiRankingAlgorithm;
  /** 语义补充系数（仅 calibrated-semantic 生效）；未传时用 scoring.ts 的默认值 */
  semanticBonus?: number;
  /**
   * 检索来源（REQ-20261225-003 · S-01）：`all`（默认，wiki + 记忆）/ `wiki`（只搜 wiki）/ `memory`（只搜记忆）。
   * `results` 恒只含 wiki，记忆在 `memories` 分区。
   */
  source?: SearchSource;
  /** 记忆分区条数上限（默认 5，钳制 1~20） */
  memoryLimit?: number;
}): Promise<SearchResult> {
  if (shouldUseDaemonClient()) {
    // CLI/stdio 通过 daemon 时也要使用调用方配置文件的默认值，不能因请求未显式
    // 传 timeout 而悄悄回退到 daemon 启动时的另一份配置。
    const config = loadConfig();
    return callDaemon<SearchResult>('search', {
      ...params,
      timeoutMs: params.timeoutMs ?? config.embedding.queryTimeoutMs ?? DEFAULT_QUERY_EMBED_TIMEOUT_MS,
      mode: params.mode,
    });
  }
  return executeSearchLocal(params);
}

// ─── CLI ───

const program = new Command();

program
  .name('search')
  .showHelpAfterError()
  .description('语义检索知识库内容')
  .argument('[query]', '自然语言查询文本（位置参数，REQ-12；--query 保留兼容）')
  .option('-s, --scope <scope>', '项目隔离标识（多个用逗号分隔聚合检索；default 模式可省略，默认 default；strict 模式必填）')
  .option('-q, --query <query>', '自然语言查询文本')
  .option('--limit <limit>', '返回条数上限（整次检索最多返回的文档数；未传 --tags 时内部按 tag 取候选，最终仍按该值截断；引擎单次候选上限 1000，超出时部分 tag 召回可能减少）', '10')
  .option('--threshold <threshold>', '分数下限：低于此值的命中被丢弃（默认 0 不过滤；单库约 0.02~0.4，多库 / 视图约 0.3~4）', '0')
  .option('--tags <tags>', '过滤标签（不传则不按标签过滤，返回全部文档；多个用逗号分隔，OR 组合）')
  .option('--timeout <seconds>', '查询 embedding 超时（秒，范围 0.001-60；未传则使用配置值）')
  .option('--original', '返回 local KB 文件级原文（默认不返回，仅返回向量匹配数据，REQ-09）')
  .option('--mode <mode>', '检索模式：hybrid 或 fulltext', 'hybrid')
  .option('--ranking <algo>', '多库（视图）排序算法：semantic-fts-dominant（默认，字面主导） | semantic-similarity | semantic-fts-boost | weighted | dynamic-ratio | semantic-first | calibrated-semantic | calibrated-adaptive', 'semantic-fts-dominant')
  .option('--semantic-bonus <n>', '语义补充系数（calibrated-semantic 专用，默认 0.1）')
  .action(async (query: string | undefined, opts) => {
    const finalQuery = query ?? opts.query;
    if (!finalQuery) {
      console.error('错误: 缺少查询文本。用法: ki search <query> 或 ki search --query <query>');
      process.exit(1);
    }
    // NEG-02：非法数值显式警告并回退（避免 NaN 静默丢光结果）
    const parsedThreshold = parseFloatArg(opts.threshold, undefined, '--threshold');
    let timeoutMs: number | undefined;
    if (opts.timeout !== undefined) {
      try {
        timeoutMs = timeoutSecondsToMs(Number(opts.timeout), '--timeout');
      } catch (err) {
        console.error(`错误: ${(err as Error).message}`);
        process.exit(1);
      }
    }
    const result = await executeSearch({
      scope: opts.scope,
      query: finalQuery,
      limit: parseIntArg(opts.limit, 10, '--limit', { min: 1 }),
      threshold: parsedThreshold,
      tags: opts.tags,
      timeoutMs,
      includeOriginal: opts.original === true,
      mode: opts.mode === 'fulltext' ? 'fulltext' : 'hybrid',
      // 白名单外的值静默回退到默认算法（commander 不做枚举校验）
      ranking:
        opts.ranking === 'semantic-similarity'
        || opts.ranking === 'semantic-fts-boost'
        || opts.ranking === 'weighted'
        || opts.ranking === 'dynamic-ratio'
        || opts.ranking === 'semantic-first'
        || opts.ranking === 'calibrated-semantic'
        || opts.ranking === 'calibrated-adaptive'
          ? opts.ranking
          : 'semantic-fts-dominant',
      ...(opts.semanticBonus !== undefined ? { semanticBonus: Number(opts.semanticBonus) } : {}),
    });
    console.log(JSON.stringify(result, null, 2));
    // CLI per-call：关闭 engine（terminate worker + 释放 LOCK）；worker 空闲已 unref，不关也能退出，但不做 closeSync flush、锁要等进程结束
    await closeEngine();
    if (!result.ok) process.exit(1);
  });

// 仅在直接运行时解析参数（被 import 时不执行）
const _isMain = (() => {
  try {
    const entry = process.argv[1];
    if (!entry || !import.meta.url) return false;
    return import.meta.url.endsWith(entry.replace(/\\/g, '/'));
  } catch { return false; }
})();
if (_isMain) program.parse();
