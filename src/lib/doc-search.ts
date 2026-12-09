/**
 * doc-search.ts —— 文档搜索的**唯一匹配口径**（名称 / Group 路径 / 导入源路径）。
 *
 * 背景：项目里原先有三套「搜文档」：
 *   ① `/api/doc/list?q=`（浏览页 / 阅读器）—— 走 `doc-path.ts`，名称 + 逻辑路径；
 *   ② `/api/governance/docs?q=`（分类页）—— 只比 `rel.text`，占位文案却写「名称 / 路径」；
 *   ③ `/api/governance/docs/search`（事件弹窗）—— 单库、`name.includes || group.includes`。
 * 三套在「Group 路径能不能搜」「视图能不能跨库」「分隔符要不要归一」上各不相同，
 * 同一关键词在不同入口给出不同结果。本模块把 ②③ 收敛到 ① 的匹配口径，并给
 * 调用方提供可复用的「按 scope 搜索 + 命中来源」原语。
 *
 * 边界：
 *   - 本模块只读分片（`readAllGroupCaches`），不做权限 / 视图展开 / 事件排除；
 *     视图展开由调用方复用 `scope-view.ts`，排除由治理侧传入 `filter`。
 *   - 匹配规则全部来自 `doc-path.ts`（纯函数），前端展示的 `matchedBy` / `logicalPath`
 *     也由同一份规则产出 —— 前后端不再各写一套。
 */

import { readAllGroupCaches } from './group-cache.js';
import {
  logicalDocPath,
  matchDocQuery,
  normalizeSearchQuery,
  type SearchableDoc,
} from './doc-path.js';
import type { Relation } from './scoring.js';

/** 一条搜索命中：文档三元组 + 命中来源 + 展示用逻辑路径 */
export interface DocSearchHit extends SearchableDoc {
  /** 命中文档实际所在的物理库（视图展开后由调用方填成员库） */
  scope: string;
  /** 仅在有检索词时给出；空检索词 = 列出候选，不算“命中” */
  matchedBy?: 'name' | 'path';
  /** Group + sourcePath 合并后的完整路径（展示 / 高亮用） */
  logicalPath: string;
  /**
   * 原始 Relation（仅 `withRelation` 时带出）。
   *
   * 治理侧要用它算可见性 / 事件归属；**禁止把本字段直接序列化给前端**。
   */
  relation?: Relation;
}

export interface DocSearchOptions {
  /** 最多返回多少条（默认 50；0 = 不返回；上限 500，防误传超大值扫全库） */
  limit?: number;
  /** 命中后的额外过滤（如排除事件已关联 / 已加入的文档） */
  filter?: (hit: DocSearchHit) => boolean;
  /** 是否带出原始 relation（默认 false） */
  withRelation?: boolean;
}

/**
 * 在**单个物理库**内按名称 / Group 路径搜索文档。
 *
 * - `q` 归一后为空 → 不过滤，按分片顺序返回前 `limit` 篇（事件弹窗打开时列候选）；
 * - 非空 → `matchDocQuery` 先比名称、再比逻辑路径（已含 Group 与 sourcePath）；
 * - `limit` 在过滤之后计数，避免“前 N 条都被排除 → 看起来一篇都没有”。
 *
 * 顺序沿用分片读取顺序（与 `/api/doc/list` 的非排序分支一致），不在这里额外排序：
 * 排序是展示层的事，混进来会让两个入口的顺序再次分叉。
 */
export function searchDocsInScope(
  scope: string,
  q: string,
  options: DocSearchOptions = {},
): DocSearchHit[] {
  const query = normalizeSearchQuery(q);
  /*
   * 非法 / 超大 limit 不能退化成"扫全库"：`limit=abc` 会被解析成 NaN，
   * 而 `out.length >= NaN` 恒为 false —— 旧实现会一路扫完整个分片。
   * 这里统一收敛到 [0, 500]；未传 / 非有限值走默认 50。
   */
  const requested = options.limit ?? 50;
  const limit = Number.isFinite(requested)
    ? Math.min(Math.max(Math.floor(requested), 0), 500)
    : 50;
  if (limit === 0) return [];

  const out: DocSearchHit[] = [];
  for (const [group, cache] of readAllGroupCaches(scope)) {
    for (const rel of cache.hot_relations ?? []) {
      if (!rel.text) continue;
      const doc: SearchableDoc = {
        name: rel.text,
        group,
        ...(rel.sourcePath ? { path: rel.sourcePath } : {}),
      };
      const matchedBy = query ? matchDocQuery(doc, query) : undefined;
      if (query && matchedBy === null) continue;

      const hit: DocSearchHit = {
        scope,
        group,
        name: rel.text,
        ...(rel.sourcePath ? { path: rel.sourcePath } : {}),
        ...(matchedBy ? { matchedBy } : {}),
        logicalPath: logicalDocPath(doc),
        ...(options.withRelation ? { relation: rel } : {}),
      };
      if (options.filter && !options.filter(hit)) continue;
      out.push(hit);
      if (out.length >= limit) return out;
    }
  }
  return out;
}

/**
 * 文档在「来源库 + Group + 名称」三维上的唯一键。
 *
 * 视图下同名同组文档可能来自不同成员库：只按 `group\0name` 去重 / 排除会把
 * 另一个库的文档误伤（事件参考文档的 `sourceScope` 支持跨库，必须带库名）。
 */
export function docSearchKey(scope: string, group: string, name: string): string {
  return `${scope}\u0000${group}\u0000${name}`;
}
