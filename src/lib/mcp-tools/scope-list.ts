import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { executeScopeList, type ScopeListResult, type ViewInfo } from '../../scope.js';
import { countOpenEvents } from '../events/store.js';
import { isScopeAuthorized } from '../mcp-token.js';
import { filterAuthorizedViews } from './view-auth.js';
import { withTimeout, TOOL_TIMEOUT } from './util.js';
import {
  pageScopes,
  projectViews,
  SCOPE_PAGE_DEFAULT_LIMIT,
  SCOPE_PAGE_MAX_LIMIT,
  type ScopePageEntry,
  type ScopeSortKey,
  type ScopeWindowDays,
  type ViewsMode,
  type ViewSummary,
} from '../scope-list-page.js';
import type { AtlasScopeMap } from '../atlas/scope-map.js';

/**
 * 图集映射的 RBAC 过滤：主库与图集库**都**可授权才保留该条。
 *
 * 与 scopes / views 同一口径：受限 Token 不能借 `atlas.mappings` 枚举未授权库名。
 */
function filterAtlasMap(atlas: AtlasScopeMap, authScopes: string[]): AtlasScopeMap {
  const mappings: Record<string, string> = {};
  for (const [main, target] of Object.entries(atlas.mappings)) {
    if (isScopeAuthorized(authScopes, main) && isScopeAuthorized(authScopes, target)) {
      mappings[main] = target;
    }
  }
  return { suffix: atlas.suffix, mappings };
}

export interface ScopeListResponseOptions {
  /** 当前会话授权集合（null = 免鉴权不限）；过滤必须发生在分页之前 */
  authScopes: string[] | null;
  limit?: number;
  offset?: number;
  window?: ScopeWindowDays;
  sort?: ScopeSortKey;
  verbose?: boolean;
  views?: ViewsMode;
}

/** `ki_scope_list` 的响应体（工具出参，也是单测的断言对象） */
export interface ScopeListPayload {
  ok: true;
  scopeMode: ScopeListResult['scopeMode'];
  vectorAvailable: boolean;
  vectorReason?: string;
  /** 可见总数（豁免分页），与 `total` 同值；保留旧字段名给既有消费方 */
  count: number;
  scopes: ScopePageEntry[];
  total: number;
  returned: number;
  hasMore: boolean;
  nextOffset: number | null;
  window: ScopeWindowDays;
  sort: ScopeSortKey;
  statsUnavailable?: true;
  statsSince?: string;
  statsUpdatedAt?: string;
  hint?: string;
  views?: ViewInfo[] | ViewSummary[];
  viewsWarning?: string;
  atlas?: AtlasScopeMap;
}

/**
 * 组装 `ki_scope_list` 的响应（纯函数）。
 *
 * 抽出来的理由：这是整条链路里**唯一**做「鉴权 → 分页 → 瘦身」三段拼接的地方，顺序错一步
 * 就是越权或数据缺口；放在 handler 里无法直接单测（要 mock `executeScopeList`），抽成
 * 纯函数后可用一个假 `ScopeListResult` 穷举默认态 / verbose / views / RBAC 组合。
 */
export function buildScopeListResponse(
  result: ScopeListResult,
  options: ScopeListResponseOptions,
): ScopeListPayload {
  const { authScopes } = options;
  // RBAC：按授权 scope 过滤（null 免鉴权不过滤；否则仅保留授权范围内的 scope）
  const visible = authScopes === null
    ? result.scopes
    : result.scopes.filter((s) => isScopeAuthorized(authScopes, s.scope));
  // 分页 / 排序 / 顶层冷热：共享纯函数，与应用内对话工具同一口径
  const page = pageScopes(visible, {
    limit: options.limit,
    offset: options.offset,
    window: options.window,
    sort: options.sort,
    verbose: options.verbose,
  });
  // 视图可见性（D3 / R-02）走共享实现，与 ki_view_list 同一口径，见 view-auth.ts
  const visibleViews = filterAuthorizedViews(result.views, authScopes);
  // 先鉴权再瘦身：summary 只丢 memberMeta/审计字段，不改变可见视图集合
  const projectedViews = projectViews(visibleViews, options.views ?? 'summary');
  /*
   * ★ 逐字段组装，**不 spread `...result`**：`result.views` / `result.atlas` 是未过滤的
   *   全集，靠"后面覆盖前面"去鉴权，任何一次字段顺序调整都可能把未授权库名漏出去。
   *   这里只挑白名单字段，鉴权结果直接落位。
   */
  return {
    ok: result.ok,
    scopeMode: result.scopeMode,
    vectorAvailable: result.vectorAvailable,
    ...(result.vectorReason === undefined ? {} : { vectorReason: result.vectorReason }),
    // count 保持「可见总数」语义（不改成本页条数），本页条数另给 returned
    count: visible.length,
    scopes: page.scopes,
    total: page.total,
    returned: page.returned,
    hasMore: page.hasMore,
    nextOffset: page.nextOffset,
    window: page.window,
    sort: page.sort,
    ...(page.statsUnavailable ? { statsUnavailable: true as const } : {}),
    ...(page.statsSince === undefined ? {} : { statsSince: page.statsSince }),
    ...(page.statsUpdatedAt === undefined ? {} : { statsUpdatedAt: page.statsUpdatedAt }),
    ...(page.offsetOutOfRange
      ? { hint: `offset=${options.offset ?? 0} 超出可见 scope 总数 ${page.total}，本次返回空数组；请从 offset=0 重新开始` }
      : {}),
    ...(projectedViews === undefined ? {} : { views: projectedViews }),
    ...(result.viewsWarning === undefined ? {} : { viewsWarning: result.viewsWarning }),
    ...(result.atlas
      ? { atlas: authScopes === null ? result.atlas : filterAtlasMap(result.atlas, authScopes) }
      : {}),
  };
}

/**
 * 注册 ki_scope_list 工具。
 *
 * 排序 / 分页 / 顶层冷热统一走 `lib/scope-list-page.ts`（与应用内对话工具同源）。
 * 分页**必须在 RBAC 过滤之后**：先切片再鉴权会让受限 Token 拿到"空页但 total 很大"。
 *
 * @param authScopes 当前会话的授权 scope 集合（null = 免鉴权不限）；非 null 时按授权过滤，
 *   避免持有受限 Token 的客户端通过枚举泄露未授权 scope 的存在与结构。
 */
export function registerScopeListTool(server: McpServer, authScopes: string[] | null = null): void {
  server.tool(
    'ki_scope_list',
    '列出所有 scope（KB 目录层 + 向量语义层并集，标注每个 scope 存在于哪层、是否已在配置注册）。'
    + '默认按热度（所选窗口内「查询+写入」次数）降序返回前 10 个，每条顶层带 heat（hot/warm/cold/unused，'
    + 'null = 未统计）与该窗口的 read / write / lastUsedAt；翻页用 offset（响应带 total / hasMore / nextOffset），'
    + 'limit=0 取全量，window 可切 7/30/90 天。views 默认只回摘要（视图名 + 成员），要成员只读态 / 文档数时'
    + '传 views="full"；要原始三档统计（d7/d30/d90）时传 verbose=true。'
    + '要每库未收口事件数时传 events=true（Web 总览页用；默认不算，避免每次枚举都读事件目录）。'
    + '精确查询像翻书：本工具 → ki_group_list → ki_get_module_info 逐层定位到整篇原文，结果确定无遗漏；'
    + '只有模糊描述、不知落在哪一篇时改用 ki_search（语义检索）。',
    {
      window: z.union([z.literal(7), z.literal(30), z.literal(90)])
        .optional()
        .default(7)
        .describe('热度统计窗口（天），默认 7；与 Web 总览页默认一致'),
      limit: z.number().int().min(0).max(SCOPE_PAGE_MAX_LIMIT)
        .optional()
        .default(SCOPE_PAGE_DEFAULT_LIMIT)
        .describe(`每页条数：默认 ${SCOPE_PAGE_DEFAULT_LIMIT}，上限 ${SCOPE_PAGE_MAX_LIMIT}，0 = 全量（Web 页面靠它取全量）`),
      offset: z.number().int().min(0)
        .optional()
        .default(0)
        .describe('偏移量，默认 0；翻页用上一页响应的 nextOffset'),
      sort: z.enum(['heat', 'name', 'docs'])
        .optional()
        .default('heat')
        .describe('排序：heat=热度降序（默认，档 → 窗口调用量 → 文档数 → 名字）；name=名字升序（翻页稳定）；docs=文档数降序'),
      verbose: z.boolean()
        .optional()
        .default(false)
        .describe('是否随每条下发 usage 三档（d7/d30/d90）；默认 false，顶层 heat/read/write 已覆盖当前窗口。Web 页面本地切窗口时需要 true'),
      views: z.enum(['summary', 'full', 'none'])
        .optional()
        .default('summary')
        .describe('视图块详细度：summary=视图名 + 成员（默认，省 memberMeta）；full=含成员只读态/文档数等；none=不返回'),
      events: z.boolean()
        .optional()
        .default(false)
        .describe('是否随每条返回未收口事件数 openEvents（默认 false；null=读不到，调用方须渲染为「—」而不是 0）'),
    },
    async (args) => {
      try {
        const result = await withTimeout(
          executeScopeList(),
          TOOL_TIMEOUT.READ,
          'ki_scope_list'
        );
        const { events, ...pageArgs } = args;
        const payload = buildScopeListResponse(result, { authScopes, ...pageArgs });
        /*
         * 未收口事件数只对**本次真正返回**的行计算：RBAC 过滤与分页已经做完，
         * 不会为未授权 / 未翻到的 scope 读事件目录。`events` 默认 false，
         * MCP 侧上下文与磁盘开销都不受影响。
         */
        if (events === true) {
          payload.scopes = payload.scopes.map((row) => ({
            ...row,
            openEvents: countOpenEvents(row.scope),
          }));
        }
        return {
          content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
        };
      } catch (err) {
        return {
          isError: true,
          content: [{ type: 'text', text: (err as Error).message }],
        };
      }
    }
  );
}
