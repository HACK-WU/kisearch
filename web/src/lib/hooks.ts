/**
 * hooks.ts —— TanStack Query 数据获取 hooks
 */

import { useQueries, useQuery } from '@tanstack/react-query';
import {
  getDocList, fetchGroupDocsAll, getHealth, getDataSourceList, getDataSourceDetail, getHealthz, getAtlasStatus,
  type DocListResponse, type HealthResponse, type DataSourceListResponse, type DataSourceDetailResponse,
  type HealthzInfo, type AtlasStatusResponse,
} from '@/api/httpApi';
import { kiScopeList, type ScopeListResponse } from '@/api/mcpClient';
import {
  getVectorDimensionStatus,
  refreshVectorDimensionStatus,
  type VectorDimensionStatusResponse,
} from '@/api/tasksApi';
import { resolveMcpPort } from './daemonPort';
import { isLoopbackHost } from './resourcesPage';
import { EMPTY_FILTERS, filterKey, toDocListParams, type BrowseFilters } from './browseFilters';
import { resolveVectorAvailability, type VectorAvailability } from './vectorAvailability';
import { atlasScopeOf, mainScopeOf, DEFAULT_ATLAS_MAP } from './atlasTargets';

export type { ScopeListResponse, DocListResponse, HealthResponse };
export type ScopeEntry = ScopeListResponse['scopes'][number];
export { getDocList, fetchGroupDocsAll, getHealth };

/** 服务健康状态（仅加载时查一次，避免频繁触发 zvec 探活） */
export function useHealth() {
  return useQuery<HealthResponse>({
    queryKey: ['health'],
    queryFn: getHealth,
    staleTime: 60_000,
    retry: false,
  });
}

// ── 健康判据（REQ-20261016-003 起独立成 lib/healthSummary.ts）──
// 徽标 / 横幅 / 总览卡 / 明细面板共用同一判据；本文件只做 re-export，保持既有 import 路径不变
// （`summarizeHealth` 等仍可从 '@/lib/hooks' 取用）。纯逻辑独立成文件是为了可零依赖单测。
export {
  summarizeHealth,
  toHealthIssues,
  healthIssueCopyText,
  humanizeHealthError,
  isVectorHealthCheck,
  vectorOnlyFailureLabel,
  VECTOR_HEALTH_CHECK_NAMES,
} from './healthSummary';
import { useScopeValue } from './scopeContext';
export type { HealthLevel, HealthIssue, HealthSummary } from './healthSummary';
// 向量可用性判据同样独立成纯逻辑（lib/vectorAvailability.ts），可零依赖单测
export { resolveVectorAvailability, vectorAvailabilityHint, editorVectorizeHint, vectorBadgeLabel } from './vectorAvailability';
export type { VectorAvailability, VectorAvailabilityStatus } from './vectorAvailability';

/**
 * daemon 实际监听信息（`/healthz`）：**端口** + 版本，供侧栏页脚等展示。
 *
 * 用户 2026-10-27 反馈：页脚写死 `MCP 7423`，换端口（如 7433）后仍显示 7423，
 * 等于指着一个不存在的 MCP 地址。口径见 `lib/daemonPort.ts`：
 * 回环访问以 `/healthz.port` 为准（proxy 目标），其他设备以地址栏为准，逐级回落。
 *
 * `staleTime` 5 分钟：端口/版本运行期不会变，不值得反复探活；失败不重试，
 * 展示层各有回落（端口回落到地址栏，版本回落到本包 version）。
 */
export function useServerInfo(): { port: string; version?: string } {
  const { data } = useQuery<HealthzInfo>({
    queryKey: ['healthz'],
    queryFn: getHealthz,
    staleTime: 5 * 60_000,
    retry: false,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });
  const port = resolveMcpPort({
    healthzPort: data?.port,
    locationPort: window.location.port,
    protocol: window.location.protocol,
    isLoopback: isLoopbackHost(window.location.hostname),
  });
  return { port, version: data?.version };
}

/** scope 列表 */
export function useScopeList() {
  return useQuery<ScopeListResponse>({
    queryKey: ['scopeList'],
    queryFn: kiScopeList,
    staleTime: 30_000,
    retry: 1,
  });
}

/**
 * 该 scope 是否只读（REQ-20261029-001）。
 *
 * - 与 `useScopeList` 共用同一个 query key（`scopeList`）：全局 `ScopeSelect` 常驻已预热，
 *   阅读抽屉等深层组件调用本 hook **不会产生额外请求**。
 * - 列表未就绪 / 旧版 daemon 不返回 `readonly` 时一律按**可写**处理（前端只做体验保护，
 *   真正的边界在后端门禁）：保守放行不会把用户卡死，越权由后端 409 兜底。
 */
export function useScopeReadonly(scope: string | undefined): boolean {
  const { data } = useScopeList();
  if (!scope) return false;
  const entry = data?.scopes?.find((item) => item.scope === scope);
  return entry?.readonly === true;
}

/**
 * 该 scope 的只读原因（REQ-20261222-001）：`datasource` / `manual`。
 * 可写或旧版 daemon（不返回该字段）→ `undefined`，文案按 `manual` 兜底。
 */
export function useScopeReadonlyReason(scope: string | undefined): 'datasource' | 'manual' | undefined {
  const { data } = useScopeList();
  if (!scope) return undefined;
  const entry = data?.scopes?.find((item) => item.scope === scope);
  if (entry?.readonly !== true) return undefined;
  // 旧版 daemon 不返回 readonlyReason → 按手工只读兼容（与改前文案一致）
  return entry.readonlyReason ?? 'manual';
}

/**
 * 向量能力是否可用 —— 顶栏徽标与「导入 / 检索 / 写入」三处动作层保护**共用同一判据**。
 *
 * ★ 来源：windows 4e9d624 的 `useVectorAvailability`。2026-10-29 合并 66c3c19 时随 hooks.ts
 *   整取 master 版丢失，现以「纯函数（lib/vectorAvailability.ts）+ 本 hook 仅做 query 装配」接回。
 * ★ 不引入独立的 `/healthz` 存活探针（windows 版曾用 `useHttpReadiness`）：master 已有
 *   `useHealth` + `summarizeHealth` 区分 unreachable / slow，再加一套会让"服务活没活"出现两个答案。
 * ★ 两路 query 都是既有 key（`health` / `scopeList`）：本 hook 不产生额外请求，也不会因挂载
 *   顺序变化触发额外取数（`useHealth` 的 staleTime 60s、`useScopeList` 30s）。
 */
export function useVectorAvailability(): VectorAvailability {
  const health = useHealth();
  const scopeList = useScopeList();
  return resolveVectorAvailability({
    health: { data: health.data, error: health.error, isPending: health.isPending },
    scopeList: { data: scopeList.data, error: scopeList.error, isPending: scopeList.isPending },
  });
}

/**
 * 文档列表（服务端一次最多返回 500 条，`total` / `groups` 才是完整口径）。
 *
 * 完整列表**不是**全量：需要"按名称 / Group 路径找某篇"时用
 * `lib/docSearch.ts::useDocSearchResult`（服务端检索，视图自动展开），
 * 需要完整计数时用响应里的 `total` / `groups.length`（见 `lib/scopeCounts.ts`）。
 */
export function useDocList(scope: string) {
  return useQuery<DocListResponse>({
    queryKey: ['docList', scope],
    queryFn: () => getDocList(scope),
    staleTime: 30_000,
    retry: 1,
  });
}

/**
 * 当前 scope 的向量维度状态（REQ-20261016-002 起由 AppShell 与总览页共用）。
 *
 * ★ 与 AppShell 原内联实现**逐项等价**：快照 unknown 且已过期时补一次 refresh；真正检查失败
 *   的近期快照留给用户手动重试（守既有 "不引入自动轮询 / 重试" 口径）；staleTime 0、
 *   不随窗口聚焦 / 重连重取、`retry:false`。
 * ★ 两个消费方共用**同一 queryKey** ⇒ 总览页读的是 AppShell 已建立的缓存，不产生额外请求；
 *   也避免同 key 两套 queryFn 造成的语义漂移。
 * ★ `refetchOnMount: false` 是**行为等价性的必要项**（challenger 2026-10-16 质疑 #1）：本 hook
 *   有两个观察者，而 AppShell 的观察者一次挂载后长期在树（切路由不重挂）——改动前只有它会触发
 *   取数，故"每次进入总览页"不会取数。若用默认 true，每次进总览都会因 `staleTime: 0` 补一次
 *   GET；更关键的是当快照 unknown+已过期时，queryFn 会走 **POST refresh**，而该 operation 在
 *   coordinator 里按缺省 `write` 入队，长导入期间反复进出总览会堆积刷新请求。
 *   置 false 后：AppShell 首挂（无数据）照常取数、任务完成后的 invalidate 照常重取、
 *   手动「重新检查」照常生效 —— 与改动前完全一致。
 */
export function useVectorDimensionStatus(scope: string) {
  return useQuery<VectorDimensionStatusResponse>({
    queryKey: ['vectorDimensionStatus', scope],
    queryFn: async () => {
      const current = await getVectorDimensionStatus(scope);
      const { checkedAt, staleAfterMs, state } = current.status;
      // 快照缺失或过期时检查一次；真正检查失败的近期快照留给用户手动重试。
      if (state === 'unknown' && (checkedAt === undefined || Date.now() - checkedAt >= staleAfterMs)) {
        return refreshVectorDimensionStatus(scope);
      }
      return current;
    },
    staleTime: 0,
    refetchOnMount: false,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    retry: false,
  });
}

/**
 * 图集状态的共享查询选项（单库目标与视图逐成员目标共用同一份配置）。
 *
 * ★ 为什么抽工厂：同一个 queryKey 若被不同选项注册，react-query 会各按各自的 staleTime /
 *   retry 生效 —— 单库路径与视图路径的表现就不一致（一个自动重试、一个不重试）。
 * ★ 唯一消费方是 `useAtlasTargets`，但页面与顶栏都经它取数，所以「同一条配置」
 *   等价于「两处行为一致」。
 * ★ `retry: false`：`/api/atlas/status` 的失败态各有文案（401 会话过期 / 403 无权看这个库 /
 *   服务不可达），自动重试会把错误页拖成一直转圈。
 * ★ 不跟窗口聚焦重取：图集是**部署物**，不是转瞬即变的数据。
 */
function atlasStatusOptions(scope: string) {
  return {
    queryKey: ['atlasStatus', scope] as const,
    queryFn: () => getAtlasStatus(scope),
    staleTime: 0,
    refetchOnWindowFocus: false,
    retry: false,
  };
}

/** `useAtlasTargets` 的一项 */
export interface AtlasTarget {
  scope: string;
  /** 该目标是主库还是图集库（图集库由映射追加，2026-11-27） */
  kind: 'main' | 'atlas';
  /** 归一后的主库名：图集库取其主库，主库取自身 */
  mainScope: string;
  status?: AtlasStatusResponse;
  exists: boolean;
  uploadedAt?: string;
  isPending: boolean;
  isError: boolean;
  error: (Error & { status?: number }) | null;
}

export interface AtlasTargets {
  /** scopeList 是否已就绪。未就绪时**不能**判分支，否则会先按单库查视图名、闪一次空态 */
  ready: boolean;
  isView: boolean;
  /** 视图定义的成员总数（含库目录已缺失的成员） */
  memberCount: number;
  /** 待查的库：视图 = 成员库（排除 missing），单库 = `[scope]` */
  targets: AtlasTarget[];
  /** 任一目标还在查 */
  isPending: boolean;
}

/**
 * 知识地图的取数目标（视图感知）。
 *
 * 背景（2026-11-25 用户拍板）：图集是整幅 HTML 画布，多库合并不了，也不给视图单独装一份
 * （`/open/v1/atlas/*` 显式拒绝视图名）。所以视图下的正确做法是**从成员库里挑一份来看**：
 * 只配了一个就直接出图、不摆切换器；两个以上才需要切。
 *
 * ★ 单库：一个目标，key 仍是 `['atlasStatus', scope]` —— 与改造前完全一致，
 *   于是从视图切到某个成员库时能直接命中视图路径留下的缓存。
 * ★ 视图：逐成员库查。成员数 2-3 个，服务端只是读本机 `meta.json`，并发无压力；
 *   不做后端聚合是为了让后端零改动（成员清单前端 `scopeList` 已有）。
 * ★ `scopeList` 未就绪时**一个请求都不发**：否则会先拿视图名当库名查一次、
 *   返回 `exists:false` → 页面闪一次「还没有知识地图」再切到正确形态。
 * ★ 权限：`filterAuthorizedViews` 要求「视图名 ∧ 全部成员」都已授权才列出视图，
 *   所以能列出该视图 ⇒ 成员名全在授权集合 ⇒ 逐成员请求必放行（服务端 `scopeAllowed`）。
 */
export function useAtlasTargets(scope: string): AtlasTargets {
  const list = useScopeList();
  const view = (list.data?.views ?? []).find((item) => item.view === scope);
  const isView = view !== undefined;
  const missing = new Set(view?.missing ?? []);
  /**
   * 去重：`views.json` 的 members 由 CLI 写入，`--members a,a` 这类手误会产生重复项。
   * 不去重会让 `useQueries` 对同一 scope 建两条 query（key 相同 → 只发一个请求，
   * 但 `targets` 会出现两个同名项、切换器里也重复一行）。
   */
  const baseNames = list.isPending
    ? []
    : isView
      ? [...new Set(view?.members ?? [])].filter((name) => !missing.has(name))
      : [scope];

  /*
   * 追加图集库目标（2026-11-27）：主库 `kisearch` 的图集在 `kisearch-atlas`。
   * 映射数据来自 `ki_scope_list.atlas`（旧 daemon 缺省时按 `-atlas` 兜底）；
   * 已是图集库的成员不会二次追加。视图 13 成员 → 26 个 status 请求，
   * 服务端只是读本机 meta.json，沿用现有并发调度。
   */
  const atlas = list.data?.atlas ?? DEFAULT_ATLAS_MAP;
  const extra = baseNames
    .map((name) => atlasScopeOf(name, atlas))
    .filter((name) => !baseNames.includes(name));
  const names = [...baseNames, ...extra];

  const results = useQueries({
    queries: names.map((name) => atlasStatusOptions(name)),
  });
  const targets = names.map((name, index): AtlasTarget => {
    const result = results[index];
    const mainScope = mainScopeOf(name, atlas) ?? name;
    return {
      scope: name,
      kind: mainScope === name ? 'main' : 'atlas',
      mainScope,
      status: result?.data,
      exists: result?.data?.exists === true,
      uploadedAt: result?.data?.uploadedAt,
      isPending: result?.isPending === true,
      isError: result?.isError === true,
      error: (result?.error as (Error & { status?: number }) | null | undefined) ?? null,
    };
  });

  return {
    ready: !list.isPending,
    isView,
    memberCount: isView ? (view?.members ?? []).length : 1,
    targets,
    isPending: targets.some((item) => item.isPending),
  };
}

/**
 * 指定 group 的完整文档列表（S0-2：服务端分页翻页取全，单 Group >500 篇不漏），可选筛选条件。
 *
 * ★ 筛选条件必须**完整参与 queryKey**（`filterKey`），否则切换条件不会重新取数；
 * ★ 目录树不需要「按时间倒序」（组内顺序无意义），故这里把 `sort` 去掉再请求。
 */
export function useGroupDocs(
  scope: string,
  group: string | null,
  filters: BrowseFilters = EMPTY_FILTERS,
) {
  const params = { ...toDocListParams(filters), sort: undefined };
  return useQuery<DocListResponse>({
    queryKey: ['docList', scope, 'group', group ?? '', filterKey(filters)],
    queryFn: () => fetchGroupDocsAll(scope, group ?? '', params),
    enabled: !!group,
    staleTime: 30_000,
    retry: 1,
  });
}

// ─── 数据源（REQ-20261020-001） ─────────────────────────

/**
 * 数据源列表（跨 scope；页面只读）。
 * 轮询：**有任何一行正在同步就 3s，否则 15s**（2026-10-30）。
 * ★ 原先是固定 15s：实测「点同步 → 任务 0.8s 跑完 → 页面要等 15.2s 才从「同步中」恢复成「成功」」，
 *   用户看到的就是"持续时间不到 1s，页面却过了十几秒才变"。同步中的行需要更快的收敛速度，
 *   与 useDataSourceDetail 的 3s 口径保持一致；空闲时退回 15s，兼顾 CLI 在别处启动同步的感知。
 */
export function useDataSourceList(enabled = true) {
  return useQuery<DataSourceListResponse>({
    queryKey: ['dataSourceList'],
    queryFn: () => getDataSourceList(),
    enabled,
    staleTime: 15_000,
    retry: 1,
    refetchInterval: (query) => (query.state.data?.sources?.some((item) => item.running) ? 3_000 : 15_000),
  });
}

/** 单个数据源详情（含完整 lastSync + 待删候选）；同步进行中 3s，否则 15s 兜底 */
export function useDataSourceDetail(scope: string | null) {
  return useQuery<DataSourceDetailResponse>({
    queryKey: ['dataSourceDetail', scope],
    queryFn: () => getDataSourceDetail(scope as string),
    enabled: !!scope,
    staleTime: 5_000,
    retry: 1,
    refetchInterval: (query) => (query.state.data?.running ? 3_000 : 15_000),
  });
}

/**
 * 视图成员的只读态（REQ-20261104-003 / S-05）。
 *
 * ★ 为什么不能复用 `useScopeReadonly(成员名)`：`scopes[]` 按 Token 授权过滤，
 *   成员库通常**不在授权列表里**（授权视图 ≠ 授权成员名），查不到条目会回落成
 *   `readonly=false` —— 于是**只读库在视图模式下被显示成可写**。
 *   唯一可靠来源是 `views[].memberMeta[].readonly`。
 */
export function useViewMemberReadonly(view: string | undefined, member: string | undefined): boolean {
  const { data } = useScopeList();
  if (!view || !member) return false;
  const entry = data?.views?.find((v) => v.view === view);
  const meta = entry?.memberMeta.find((m) => m.scope === member);
  return meta?.readonly === true;
}

/** 视图成员的只读原因（REQ-20261222-001）：旧 daemon 缺省按 manual 兼容 */
export function useViewMemberReadonlyReason(
  view: string | undefined,
  member: string | undefined,
): 'datasource' | 'manual' | undefined {
  const { data } = useScopeList();
  if (!view || !member) return undefined;
  const entry = data?.views?.find((v) => v.view === view);
  const meta = entry?.memberMeta.find((m) => m.scope === member);
  if (meta?.readonly !== true) return undefined;
  return meta.readonlyReason ?? 'manual';
}

/** 当前顶栏选中的名字是否是视图（旧版 daemon 无 views 字段时恒 false） */
export function useIsViewName(name: string | undefined): boolean {
  const { data } = useScopeList();
  if (!name) return false;
  return (data?.views ?? []).some((v) => v.view === name);
}

/**
 * 可写 scope：写 / 导入 / 数据源三页用它。
 *
 * 顶栏选中视图时返回 `null` —— 这三页保持「未选择知识库」的既有形态，
 * **不会把视图名发进写请求**（否则每页都会撞 VIEW_NOT_WRITABLE）。
 */
export function useWritableScope(): string | null {
  const name = useScopeValue();
  const isView = useIsViewName(name);
  return isView ? null : name;
}

