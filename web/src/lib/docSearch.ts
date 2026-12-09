/**
 * docSearch.ts —— 文档搜索的**前端唯一入口**（浏览页 / 阅读器 / 事件弹窗共用）。
 *
 * 数据源统一走 `GET /api/doc/list?q=`：
 *   - 后端 `doc-path.ts` 负责名称 → Group / 导入源路径的匹配（前后端同一份规则）；
 *   - 视图（多库）响应是 `buckets`，必须先 `normalizeDocData` 归一，否则命中恒为 0
 *     （这是 2026-11-25 阅读器踩过的坑，不是理论问题）；
 *   - `matchedBy` 由后端下发，前端只按它分「名称命中 / Group 路径命中」，不再自己猜。
 *
 * 本模块不渲染 UI：`DocSearchList` 负责分区壳，宿主通过 `renderRow` 决定行长什么样
 * （浏览页要「页内打开」按钮、事件弹窗要复选框、阅读器要左栏紧凑行）。
 */

import { useEffect, useMemo, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import {
  getDocList,
  type DocItem,
  type DocListFilterParams,
  type DocListResponse,
} from '@/api/httpApi';
import { hasSearchTerm, splitSearchDocs } from '@/lib/browseSearchGroups';
import { normalizeDocData } from '@/lib/viewBuckets';

/** 名称 / Group 路径两个分区（与后端 `matchedBy` 一一对应） */
export interface DocSearchSections {
  nameHits: DocItem[];
  pathHits: DocItem[];
}

export interface DocSearchResultOptions {
  /**
   * 透传给 `/api/doc/list` 的筛选参数（tags / since / event / sort / group）。
   * `q` 由本 hook 负责，调用方不要重复传。
   */
  params?: Omit<DocListFilterParams, 'q'>;
  /**
   * 是否发请求。缺省 = 有有效检索词或有 group 过滤时才发。
   * 事件弹窗打开即列候选，需要显式传 `true`。
   */
  enabled?: boolean;
  /** 单页上限（事件弹窗 30~50；浏览页检索后端放宽到 2000，不传） */
  limit?: number;
  /** 附带 visibility / event（事件弹窗用；浏览页不传，避免整页可见性解析） */
  withVisibility?: boolean;
  /**
   * 输入防抖（ms）。缺省：有检索词 300ms、空词 0ms。
   * 宿主已经防抖（浏览页 / 阅读器）时传 0，避免双重延迟。
   */
  debounceMs?: number;
}

export interface DocSearchResult {
  raw: DocListResponse | undefined;
  data: DocListResponse | undefined;
  docs: DocItem[];
  sections: DocSearchSections;
  total: number;
  /** 输入防抖未到点或请求进行中（空结果时先显示「搜索中」而不是「未找到」） */
  pending: boolean;
  enabled: boolean;
  debouncedQuery: string;
  isFetching: boolean;
  isError: boolean;
  error: Error | null;
}

/** 通用防抖（组件卸载/输入变化时取消定时器，避免旧词覆盖新词） */
export function useDebouncedValue<T>(value: T, delayMs: number): T {
  const [debounced, setDebounced] = useState(value);
  useEffect(() => {
    if (delayMs <= 0) {
      setDebounced(value);
      return;
    }
    const timer = window.setTimeout(() => setDebounced(value), delayMs);
    return () => window.clearTimeout(timer);
  }, [value, delayMs]);
  return debounced;
}

/**
 * 跨组 / 跨库文档搜索。
 *
 * `query` 传原始输入即可（本 hook 内部防抖）；`scope` 可以是视图名。
 * 视图响应经 `normalizeDocData` 后，每条命中带 `scope`（成员库）与 `rawGroup`，
 * 调用方要用这两个字段做「来源库」展示与去重键，不能再拿 `group` 当真实路径。
 */
export function useDocSearchResult(
  scope: string,
  query: string,
  options: DocSearchResultOptions = {},
): DocSearchResult {
  const q = query.trim();
  const debounceMs = options.debounceMs ?? (q ? 300 : 0);
  const debouncedQuery = useDebouncedValue(q, debounceMs);
  const enabled = options.enabled ?? (hasSearchTerm(debouncedQuery) || Boolean(options.params?.group));

  const paramsKey = JSON.stringify(options.params ?? {});
  const queryResult = useQuery<DocListResponse>({
    // 挂在 `docList` 前缀下：导入 / 写入完成时既有 invalidate 能一并失效
    queryKey: [
      'docList',
      scope,
      'search',
      debouncedQuery,
      paramsKey,
      options.limit ?? '',
      options.withVisibility ? 'visibility' : '',
    ],
    queryFn: () => getDocList(scope, {
      ...(options.params ?? {}),
      ...(debouncedQuery ? { q: debouncedQuery } : {}),
      ...(options.limit ? { limit: options.limit } : {}),
      ...(options.withVisibility ? { withVisibility: true } : {}),
    }),
    enabled,
    staleTime: 10_000,
    retry: 1,
    placeholderData: (previousData) => previousData,
  });

  const data = useMemo(() => normalizeDocData(queryResult.data), [queryResult.data]);
  const docs = useMemo(() => data?.docs ?? [], [data]);
  const sections = useMemo(() => splitSearchDocs(docs), [docs]);
  const pending = enabled && (debouncedQuery !== q || queryResult.isFetching);

  return {
    raw: queryResult.data,
    data,
    docs,
    sections,
    total: data?.total ?? docs.length,
    pending,
    enabled,
    debouncedQuery,
    isFetching: queryResult.isFetching,
    isError: queryResult.isError,
    error: queryResult.error,
  };
}

/**
 * 文档在「来源库 + 真实 Group + 名称」上的唯一键。
 *
 * 视图下 `doc.group` 被 `normalizeDocData` 加了「库名/」前缀，去重/排除必须回到
 * `doc.rawGroup`；参考文档的 `sourceScope` 同理。只按 group+name 会在跨库同名时误伤。
 */
export function docSearchKey(doc: {
  scope?: string;
  rawGroup?: string;
  group?: string;
  name: string;
}): string {
  return `${doc.scope ?? ''}\u0000${doc.rawGroup ?? doc.group ?? ''}\u0000${doc.name}`;
}
