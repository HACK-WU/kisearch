/**
 * httpApi.ts —— /api/* 接口封装（方案 A：扩展 mcp-http 路由）
 *
 * 与 ki mcp --http 同源，直接 fetch 同源路径（--web 提供页面）。
 * dev 模式下经 Vite proxy 转发到 daemon（目标见 `vite.config.ts` 的 `KI_API_TARGET`，默认 :7433）。
 */

import { notifyUnauthorized } from '@/lib/authEvents';

// ─── 类型（对齐 mcp-http-api.ts 返回） ────────────────

export interface HealthItem {
  name: string;
  status: 'pass' | 'warn' | 'fail';
  detail?: string;
  message?: string;
}

export interface HealthReport {
  /**
   * 通过项数（**数值**）。
   * ⚠️ 旧定义误写为 `boolean`，与后端不符 —— `src/lib/health-check.ts:36-41` 的
   * HealthReport 三项（pass/warn/fail）均为 count 数值；订正前前端无任何消费点，
   * 故直接更正（REQ-20261016-003 R2 起角标改用该计数）。
   */
  pass?: number;
  fail?: number;
  warn?: number;
  items: HealthItem[];
  [k: string]: unknown;
}

export interface HealthResponse {
  ok: boolean;
  report?: HealthReport;
  error?: string;
  code?: string;
}

export interface HttpReadinessResponse {
  ok: boolean;
  name?: string;
}

export interface SearchConfigResponse {
  ok: boolean;
  /** 语义检索 query embedding 默认超时（秒） */
  timeout: number;
  error?: string;
}

/**
 * `/healthz` 返回体中前端会用到的字段（完整结构见 `src/lib/mcp-http.ts` 的 `HealthzInfo`）。
 *
 * 只取**稳定**子集：`port` 是 daemon 实际监听端口（前端显示 MCP 端口的唯一权威来源，
 * 见 `lib/daemonPort.ts`），`version` 是 daemon 进程版本。
 */
export interface HealthzInfo {
  ok: boolean;
  name?: string;
  version?: string;
  /** 对外暴露的绑定地址；`--port 0` 或旧版本可能缺省 */
  host?: string;
  port?: number;
}

export interface DocItem {
  name: string;
  group: string;
  /** 导入源相对路径（relation.sourcePath）；MCP / CLI 写入的文档没有该字段 */
  path?: string;
  /**
   * 视图模式（多库 / `data.scope === 视图名`）下由 `normalizeDocData` 注入的**成员库名**。
   * 视图名不是物理库：读正文、写入都必须回到成员库，否则后端找不到文档。
   */
  scope?: string;
  /**
   * 视图模式下的**后端真实 group**（不含 `库名/` 前缀）。
   *
   * `group` 带库前缀是为了让树路径 / 同名文档可区分（展示与去重用）；
   * **读正文必须用 `rawGroup`** —— 把前缀传给 `ki_get_module_info` 会报「未匹配到有效路径」。
   */
  rawGroup?: string;
  /** 冷热档位（文档级 relation 冷热；旧 daemon 不下发时缺失，按无调用处理） */
  heat?: HeatLevel;
  /**
   * 检索命中来源（**仅 `q` 检索时下发**）：`name` 名称命中 / `path` 路径命中。
   * 旧版 daemon 不返回 → 组件按"名称命中"降级，不丢结果。
   */
  matchedBy?: 'name' | 'path';
  /** 检索时下发：Group 与 sourcePath 合并后的完整路径（后端唯一拼装点，避免各端拼出不同路径） */
  logicalPath?: string;
  /**
   * 仅 `withVisibility=1` 时下发：文档自身当前检索档位。
   * 事件弹窗（添加关联 / 参考文档）用它标「不可检索」；浏览 / 阅读不请求该字段。
   */
  visibility?: 'full' | 'fts-only' | 'hidden';
  /** 仅 `withVisibility=1` 时下发：已绑在另一个未收口事件上（弹窗据此禁用并标注） */
  event?: { id: string; shortId: number; title: string };
  /** 文档级自定义标签（来自 relations-cache relation.tags） */
  tags?: string[];
  /**
   * 落点来源（REQ-20261021-001）：`scope-fallback` = 写入时 Group 留空，
   * 由「Group 留空 → 根（`__root__`）」兜底落进来。**缺省 = 用户显式指定了 Group**（老数据同此）。
   */
  groupSource?: 'scope-fallback';
  /**
   * 是否已向量化（KB 层登记的 memoryId/memoryIds 非空）→ 决定是否渲染 RAG 状态标签。
   * undefined = 后端未提供该字段（旧版 daemon），同样不渲染标签。
   */
  vectorized?: boolean;
  /** 是否有完整的 FTS-only 索引（旧 relation 缺少完整状态时以非空 ftsIds 兼容判定）。 */
  fullTextIndexed?: boolean;
  /**
   * 首次进入本库（REQ-20261120-001，毫秒）。
   * **老数据缺省 = 未知**：不得当成 0 / now 参与「最近」判定，按「更新」展示即可。
   */
  createdAt?: number;
  /** 正文最近一次变更（毫秒）；仅元数据变更（分类 / 事件 / 置顶）不会刷新它 */
  updatedAt?: number;
  /** 仅「事件成员」文档才有（`lifecycle='event'` 且绑定了事件） */
  eventId?: string;
}

/**
 * 单个 Group 的完整路径与本组文档数（不含子 Group）。
 * count 由后端按精确 group 名统计，不受 docs 分页 limit 截断影响。
 */
export interface DocGroup {
  name: string;
  count: number;
  /** 冷热档位（分组级；旧 daemon 不下发时缺失，按无调用处理） */
  heat?: HeatLevel;
}

/** 冷热档位：与后端 `src/lib/relation-heat.ts` 的 HeatLevel 一一对应 */
export type HeatLevel = 'emerging' | 'hot' | 'warm' | 'cold' | 'unused';

export interface DocListResponse {
  ok: boolean;
  scope: string;
  docs: DocItem[];
  total: number;
  truncated?: boolean;
  /** 服务端分页：本页起始偏移（S0-2；旧 daemon 不返回该字段） */
  offset?: number;
  /** 完整 group 列表 + 文档数量（不受 docs 分页 limit 影响），用于构建 Group 树 */
  groups?: DocGroup[];
  /** 全部文档的自定义 tag 去重列表（供前端 tag 过滤下拉使用） */
  tags?: string[];
  /** 回显本次生效的过滤条件（后端仅在带筛选时下发，便于排障核对） */
  filters?: { since?: string; tags?: string[]; event?: string; heat?: string; sort?: string };
  /**
   * 仅带 `since` 时下发：**本该命中、但因没有时间字段被时间窗排除**的条数。
   * 视图下按成员桶各自返回，前端累加后提示「另有 N 篇历史文档无时间记录，已排除」。
   */
  undatedExcluded?: number;
  error?: string;
}

export interface EditableDocument {
  ok: true;
  scope: string;
  group: string;
  relation: string;
  content: string;
  revision: string;
  sourceConfigured: boolean;
  sourceRevision?: string;
  sourceError?: string;
  /** 源文件校验错误的分类：只有 CONTENT_DIVERGED 允许「以 KB 覆盖源文件」 */
  sourceErrorCode?: 'CONTENT_DIVERGED' | 'SOURCE_MISMATCH' | 'SOURCE_UNAVAILABLE' | 'SOURCE_DISABLED';
  /** 分叉时回传源文件绝对路径，供强制保存的确认弹窗展示 */
  sourceFile?: string;
  /** 该 scope 登记的数据源（仅分叉时回传）；前端只作为「以源为准」的提示，不可点 */
  dataSource?: { type: 'git' | 'directory'; target: string };
  warning?: string;
  indexMode: 'fts' | 'dense';
  /**
   * 文档级自定义标签（2026-12-11 新增）：AI 修复应用时必须原样回传 ——
   * `ki_sync_relation` 不传 tags 会清空文档标签。旧 daemon 不返回时按空数组处理。
   */
  tags?: string[];
}

export interface SaveDocumentResponse {
  ok: true;
  revision: string;
  sourceConfigured: boolean;
  sourceWritten: boolean;
  /** 本次走的是「以 KB 覆盖源文件」的强制路径（旧 daemon 不返回，按普通保存处理） */
  forced?: boolean;
  fullTextUpdated: boolean;
  vectorStored: boolean;
  indexedAs: 'fts' | 'dense' | 'unchanged';
  warning?: string;
}

export interface UploadFile {
  name: string;
  path?: string;
  size: number;
}

export interface UploadResponse {
  ok: boolean;
  uploadId?: string;
  jobId?: string;
  scope?: string;
  files?: UploadFile[];
  total?: number;
  errors?: { name: string; error: string }[];
  error?: string;
}

export interface UploadStatusResponse {
  ok: boolean;
  uploadId: string;
  scope: string;
  state: 'uploading' | 'importing' | 'done' | 'failed';
  jobId?: string;
  active: boolean;
  errors: { name: string; error: string }[];
}

export interface ImportConfigResponse {
  ok: boolean;
  scope: string;
  extensions: string[];
  maxFileSize: number;
  assets: boolean;
  assetExtensions: string[];
  maxAssetSize: number;
  maxRequestBody: number;
  vectorDimension?: { configured: number; persisted?: number; compatible: boolean | null; error?: string };
  error?: string;
}

export interface RunImportResponse {
  ok: boolean;
  jobId?: string;
  scope?: string;
  error?: string;
  /** REQ-20261019-002：同步错误码（如 IMPORT_JOB_PARAMS_MISMATCH），供前端分流 */
  code?: string;
}

/**
 * 同名文档处理策略（REQ-20261010-001）。
 * `incremental`（默认）= 增量导入：同 sourcePath 重复导入时内容未变则跳过重算，
 * 内容变了照常覆盖；同名不同 sourcePath（或同批重复 rel）**一律直接覆盖**，不生成后缀副本。
 */
export type ImportConflictMode = 'incremental' | 'overwrite' | 'skip' | 'suffix';

export interface ImportJob {
  id: string;
  scope: string;
  state: 'running' | 'done' | 'failed' | 'cancelled';
  phase?: string;
  progress?: { done: number; total: number };
  result?: Record<string, unknown>;
  error?: string;
  /** REQ-20261019-002：可判别错误码（ALL_FILES_DUPLICATES 等），前端据此渲染可纠正提示 */
  errorCode?: string;
  startedAt: number;
  finishedAt?: number;
  /**
   * S-02/S-03（REQ-20261009-003）：**两级完成口径**（后端纯新增字段）。
   *   - `usable`：元数据提交那一刻即 true ⇒「文档立即可用」，**不被索引整理推迟**；
   *   - `indexState`：`indexing` →（`optimized` | `available` | `skipped`）。
   *     `indexing` 期间前端**必须继续轮询**（`state` 已是 'done'），落到 `optimized` 才收尾；
   *   - `indexReadiness`：A11 交叉判据（索引实体 ∨ 引擎信号），`unknown` = 读取失败≠未建。
   */
  usable?: boolean;
  indexState?: 'indexing' | 'optimized' | 'available' | 'skipped';
  /** 整理结果未落定（unknown ≠ 失败）：前端不得渲染成 error，也不引导重跑 */
  indexMaintenanceUnknown?: boolean;
  indexMaintenance?: { scheduled: boolean; merged: boolean };
  indexMaintenanceDegraded?: { degraded?: string; reason?: string };
  indexReadiness?: {
    denseIndexed: boolean;
    completeness?: { dense?: number; fts?: number; scalar?: number };
    unknown?: boolean;
    reason?: string;
  };
  /**
   * 事件参考文档上传（REQ-20261118-001）：导入结束后的建引用结果。
   *
   * 只有 `POST /governance/events/:id/refs/upload` 起的 job 有该字段；
   * **它晚于 `state='done'` 写入** —— 见 done 但无该字段时继续短轮询，别急着判"没挂上"。
   */
  refsBinding?: {
    added: number;
    skipped: string[];
    /** 同 Group 同名已存在、**未被覆盖**的文档（引用指向库中旧内容） */
    skippedConflicts: string[];
    failed: Array<{ name: string; error: string }>;
    expected: number;
  };
}

export interface StatusResponse {
  ok: boolean;
  job?: ImportJob;
  error?: string;
}

// ─── 基础 fetch 封装 ──────────────────────────────────

/**
 * 最近一次成功请求的往返耗时（ms）。
 * 总览「MCP HTTP 服务」健康项用它展示「最近一次响应 N ms」（demo 同款口径）。
 */
let lastRttMs: number | null = null;

/** 读取最近一次请求耗时；null = 尚无成功请求 */
export function getLastRttMs(): number | null {
  return lastRttMs;
}

async function req<T>(path: string, init?: RequestInit): Promise<T> {
  const startedAt = performance.now();
  const res = await fetch(path, {
    ...init,
    headers: { 'Content-Type': 'application/json', ...(init?.headers ?? {}) },
  });
  let body: T | undefined;
  try {
    body = (await res.json()) as T;
  } catch {
    /* 非 JSON（如 404 HTML） */
  }
  if (!res.ok || !body) {
    if (res.status === 401) notifyUnauthorized('api');
    const err = (body as { error?: string } | undefined)?.error ?? `HTTP ${res.status}`;
    throw Object.assign(new Error(err), { status: res.status, body });
  }
  lastRttMs = Math.max(1, Math.round(performance.now() - startedAt));
  return body as T;
}

// ─── 业务封装 ─────────────────────────────────────────

export async function getHealth(): Promise<HealthResponse> {
  return req<HealthResponse>('/api/health');
}

/** 只确认 MCP HTTP 进程可响应；不执行 embedding 等外部健康诊断。 */
export async function getHttpReadiness(): Promise<HttpReadinessResponse> {
  return req<HttpReadinessResponse>('/healthz');
}

export async function getSearchConfig(): Promise<SearchConfigResponse> {
  return req<SearchConfigResponse>('/api/search-config');
}

// ─── 图集（REQ-20261120-003 S-04）────────────────────
// 字段与 `ki atlas status --json` 同构：页面状态栏与 CLI 共用一套名字，避免两端口径漂移。

export interface AtlasStatusResponse {
  ok: boolean;
  exists: boolean;
  scope?: string;
  title?: string;
  branch?: string;
  baseline?: string;
  generatedAt?: string;
  viewCount?: number;
  /** entry html 字节数 */
  size?: number;
  /** 原始 zip 字节数 */
  packageSize?: number;
  sha256?: string;
  uploadedAt?: string;
  uploadedBy?: string;
  entries?: { name: string; size: number }[];
}

export async function getAtlasStatus(scope: string): Promise<AtlasStatusResponse> {
  return req<AtlasStatusResponse>(`/api/atlas/status?scope=${encodeURIComponent(scope)}`);
}

/** 单片 base64 大小：2 MB 原文，base64 后约 2.7 MB，远低于服务端 uploadMaxBytes */
const ATLAS_CHUNK_BYTES = 2 * 1024 * 1024;

/**
 * 分片上传图集包（S-06 §3.4）。
 *
 * 分片而不是一次 POST：整包 base64 会同时压垮服务端请求体上限与前端内存；
 * 分片还能让「失败重试同一 uploadId」天然续传（服务端按 batchIndex 落盘）。
 */
export async function uploadAtlasPackage(
  scope: string,
  file: File,
  onProgress?: (sent: number, total: number) => void,
): Promise<AtlasStatusResponse & { archived?: boolean }> {
  const bytes = new Uint8Array(await file.arrayBuffer());
  const total = Math.max(1, Math.ceil(bytes.length / ATLAS_CHUNK_BYTES));
  const uploadId = `u${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
  let last: AtlasStatusResponse & { archived?: boolean } = { ok: true, exists: false };

  for (let i = 0; i < total; i++) {
    const slice = bytes.subarray(i * ATLAS_CHUNK_BYTES, (i + 1) * ATLAS_CHUNK_BYTES);
    // 分段 fromCharCode：直接 apply 整个 2 MB 数组会触发参数个数上限
    let bin = '';
    for (let k = 0; k < slice.length; k += 8192) {
      bin += String.fromCharCode(...slice.subarray(k, k + 8192));
    }
    last = await req<AtlasStatusResponse & { archived?: boolean }>('/api/atlas/package', {
      method: 'POST',
      body: JSON.stringify({
        scope,
        uploadId,
        batchIndex: i,
        batchCount: total,
        files: [{ name: `part-${i}`, content: btoa(bin) }],
      }),
    });
    onProgress?.(i + 1, total);
  }
  return last;
}

/** 卸载当前图集（archive/ 保留，可回滚） */
export async function deleteAtlasPackage(scope: string): Promise<{ ok: boolean; removed: boolean }> {
  return req<{ ok: boolean; removed: boolean }>(`/api/atlas/package?scope=${encodeURIComponent(scope)}`, { method: 'DELETE' });
}

/**
 * 探活端点 `/healthz`（免鉴权，MCP 单例探活同源）。
 *
 * 刻意**不走 `req()`**：`req` 会把耗时写进 `lastRttMs`，而总览页「MCP HTTP 服务」
 * 展示的是「最近一次 /api 请求响应 N ms」；让探活覆盖它会把运维指标污染成 1ms 级假象。
 */
export async function getHealthz(): Promise<HealthzInfo> {
  const res = await fetch('/healthz', { headers: { Accept: 'application/json' } });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return (await res.json()) as HealthzInfo;
}

export interface DocListFilterParams {
  /** 检索词（名称 / 逻辑路径） */
  q?: string;
  group?: string;
  /** 兼容单标签（FTS 检索只支持单 tag） */
  tag?: string;
  /** 自定义标签，多值 **OR**（REQ-20261120-001；用重复参数避免 tag 名含逗号歧义） */
  tags?: string[];
  /** 时间窗档位；非法值由服务端 400（前端只用枚举） */
  since?: '1h' | '6h' | '24h' | '7d';
  /** `evt_xxx` = 事件成员；`none` = 未关联任何事件 */
  event?: string;
  /** 冷热档位过滤（服务端只校验枚举）；`hot` 同时匹配热与新兴热 */
  heat?: HeatLevel;
  /** 仅在筛选态请求：按「最近变更」倒序 */
  sort?: 'recent';
  offset?: number;
  /** 服务端单页上限（缺省 500；检索态可放宽到 2000） */
  limit?: number;
  /** 附带治理元数据（visibility / event）；仅事件弹窗使用，浏览页不传以免多做可见性解析 */
  withVisibility?: boolean;
}

export async function getDocList(
  scope: string,
  opts: DocListFilterParams = {},
): Promise<DocListResponse> {
  const params = new URLSearchParams({ scope });
  if (opts.q) params.set('q', opts.q);
  // 指定 group 时按 [offset, offset+limit) 分页返回该 group 文档（S0-2 服务端分页）
  if (opts.group) params.set('group', opts.group);
  // 按自定义 tag 过滤（relation.tags 精确匹配）
  if (opts.tag) params.set('tag', opts.tag);
  // 多标签：重复参数（`tags=a&tags=b`），与后端 getAll 口径一致
  for (const tag of opts.tags ?? []) {
    if (tag) params.append('tags', tag);
  }
  if (opts.since) params.set('since', opts.since);
  if (opts.event) params.set('event', opts.event);
  if (opts.heat) params.set('heat', opts.heat);
  if (opts.sort) params.set('sort', opts.sort);
  // 服务端分页偏移（与 limit 组合翻页；缺省 0 = 第一页）
  if (opts.offset !== undefined && opts.offset > 0) params.set('offset', String(opts.offset));
  if (opts.limit !== undefined && opts.limit > 0) params.set('limit', String(opts.limit));
  if (opts.withVisibility) params.set('withVisibility', '1');
  return req<DocListResponse>(`/api/doc/list?${params.toString()}`);
}

/**
 * 文档在回收站里的落点（`/api/doc/get` 404 且命中央回收站时下发）。
 *
 * `kind==='doc'` 是这篇被单独删除，`'group'` 是整组被删（该篇随之进站）。
 * `expiresAt` 之后条目会被物理清理，届时再也恢复不了 —— 页面必须显示这个期限。
 */
export interface DocTrashHit {
  /** 文档原本所在的库；视图模式下是**成员库**，不是视图名 */
  scope: string;
  kind: 'doc' | 'group';
  group: string;
  name: string;
  reason: 'manual' | 'temp-expired' | 'event-closed' | 'event-expired';
  deletedAt: number;
  expiresAt: number;
  dirName: string;
}

/** GET /api/doc/get 返回：单篇文档正文（浏览页阅读器） */
export interface DocContentResponse {
  ok?: boolean;
  scope?: string;
  content?: string;
  revision?: string;
  totalLines?: number;
  error?: string;
  hint?: string;
  /**
   * `DOC_IN_TRASH` = 这篇文档已经进回收站（不是路径写错、也不是没权限）。
   *
   * 后端只在 404 时才可能给：正常读取不带该字段。
   */
  code?: string;
  trash?: DocTrashHit;
  /**
   * 回写 Wiki 的可用性（2026-12-07，「回写 Wiki」按钮的显隐判据）。
   *
   * ★ 后端按文档**真实所属库**算（视图分支已回填 `member`）：不能拿 `scopeList.wikiSync` 判断 ——
   *   视图下 `scope` 是视图名，而 `scopes[]` 按 Token 授权过滤，成员库通常不在里面。
   * ★ 旧 daemon 不返回该字段 ⇒ 前端一律不显示按钮（宁缺功能，不给点了会报错的入口）。
   */
  wiki?: {
    /** 该库是否配置了 wiki 回写（= resolveWikiDocPath 能算出路径） */
    configured: boolean;
    /** 目标文件绝对路径；`configured=false` 时不出现 */
    file?: string;
  };
  /**
   * 该文档当前检索档位（2026-12-14）。
   *
   * `hidden` = 「不可检索」：`ki_search` / `ki_group_list` 取不到，但页面仍能打开正文
   * （知道 Group + 名称即可）。阅读器据此在正文上方给常驻提示，避免被读成"文档坏了"。
   * 旧 daemon 不返回该字段 ⇒ 不提示（宁缺提示，不说错话）。
   */
  visibility?: 'full' | 'fts-only' | 'hidden';
  /**
   * 当前文档已绑定的关联文档事件摘要（REQ-20261224-001，`/api/doc/get` 增量可选字段）：
   * 供阅读器「关联事件」弹窗提示「当前已关联到事件 #N」防重复操作。
   * 旧 daemon 或文档未绑定事件时不返回 ⇒ 前端不显示该提示，不阻断关联流程。
   */
  event?: { id: string; shortId: number; title: string };
}

/**
 * 读取单篇文档正文（浏览页阅读器专用）。
 *
 * 为什么不再走 MCP `ki_get_module_info`：MCP 请求在后端按缺省 `write` 入队，
 * 导入/向量化长任务期间同 scope 的读被排到队尾（隔离实测 8745ms）；本接口走 `read`
 * 通道（只与元数据提交窗口短互斥），实测导入期间 3ms 级返回。
 * 代价：不做向量模糊兜底 —— group/relation 须精确（浏览页本就来自文档列表/深链接）。
 * 未命中时后端返回 404 + error/hint，这里拼成一条消息抛出（与 MCP 路径的提示口径一致）。
 */
export async function getDocContent(
  scope: string,
  group: string,
  relation: string,
  /**
   * 来源库（视图模式必传）。
   *
   * 视图下 `scope` 是**视图名**，`group + relation` 可能同时存在于多个成员库 —— 后端此时
   * 返回 409 `AMBIGUOUS_VIEW_DOC`（不静默挑一个：两份同名文档可能语义完全不同）。
   * 传 `member` 即指定读哪个成员库。单库模式不传，行为与改造前一致。
   */
  member?: string,
): Promise<DocContentResponse> {
  const params = new URLSearchParams({ scope, group, relation });
  if (member) params.set('member', member);
  try {
    return await req<DocContentResponse>(`/api/doc/get?${params.toString()}`);
  } catch (err) {
    const body = (err as { body?: DocContentResponse }).body;
    if (body && (body.error || body.hint)) {
      /*
       * `body` 必须挂到抛出的 Error 上：404 有两种完全不同的成因 ——
       * 路径/名称不对（改条件重试）与被删除（只能去回收站恢复）。
       * 后端用 `code` / `trash` 区分，只把 message 抛上去的话，调用方就只剩一句
       * 「未找到」，又会退回到"看不出该做什么"的状态（2026-11-25）。
       */
      throw Object.assign(new Error([body.error, body.hint].filter(Boolean).join('；')), {
        status: (err as { status?: number }).status,
        body,
      });
    }
    throw err;
  }
}

/**
 * 取全指定 Group 的文档（S0-2）：按 offset 翻页聚合到 truncated:false 或取完 total。
 * 安全护栏 GROUP_DOCS_MAX_PAGES 防御 total 异常膨胀导致的无限循环（500 × 1000 = 50 万篇封顶）。
 */
const GROUP_DOCS_MAX_PAGES = 1000;

export async function fetchGroupDocsAll(
  scope: string,
  group: string,
  extra: DocListFilterParams = {},
): Promise<DocListResponse> {
  const first = await getDocList(scope, { group, ...extra });
  if (!first.truncated || first.docs.length === 0) return first;
  const total = Math.max(first.total, first.docs.length);
  const docs = [...first.docs];
  let offset = docs.length;
  for (let page = 1; page < GROUP_DOCS_MAX_PAGES && docs.length < total; page++) {
    const next = await getDocList(scope, { group, ...extra, offset });
    if (next.docs.length === 0) break;
    docs.push(...next.docs);
    offset += next.docs.length;
  }
  return { ...first, docs, truncated: docs.length < total };
}

export async function getEditableDocument(scope: string, group: string, relation: string): Promise<EditableDocument> {
  return req<EditableDocument>(`/api/doc/edit?${new URLSearchParams({ scope, group, relation }).toString()}`);
}

export async function saveEditableDocument(args: {
  scope: string;
  group: string;
  relation: string;
  content: string;
  expectedRevision: string;
  expectedSourceRevision?: string;
  vectorize?: boolean;
  editId?: string;
  /** 强制以 KB 覆盖源文件（跳过源文件侧校验；KB 侧乐观锁照常生效） */
  force?: boolean;
}): Promise<SaveDocumentResponse> {
  return req<SaveDocumentResponse>('/api/doc/edit', { method: 'POST', body: JSON.stringify(args) });
}

/** 「AI 修复」图表源码的返回体（`POST /api/doc/fix-diagram`，2026-12-11） */
export interface DiagramFixResponse {
  ok: boolean;
  /** ok=true 时：修正后的整块源码（不含围栏） */
  source?: string;
  code?: string;
  error?: string;
  retryable?: boolean;
}

/**
 * 请求 AI 修一块图表源码（纯转换，不写库）。
 *
 * 非 2xx 时 `req` 会抛错，但错误体里带着结构化 code（AI_FIX_BAD_OUTPUT / AI_FIX_UNAVAILABLE…），
 * 这里统一转成返回值，让上层按 code 决定"重试 / 停止"。
 */
export async function requestDiagramFix(args: {
  scope: string;
  group: string;
  relation: string;
  kind: 'mermaid' | 'plantuml' | 'echarts';
  source: string;
  error?: string;
  attempt: number;
}): Promise<DiagramFixResponse> {
  try {
    return await req<DiagramFixResponse>('/api/doc/fix-diagram', {
      method: 'POST',
      body: JSON.stringify(args),
    });
  } catch (error) {
    const body = (error as { body?: DiagramFixResponse }).body;
    if (body && typeof body === 'object' && typeof body.ok === 'boolean') return body;
    return { ok: false, error: (error as Error).message };
  }
}

/** 移动文档的返回体（`POST /api/doc/move`，REQ-20261112-002） */
export interface MoveDocumentResponse {
  ok: true;
  from: { scope: string; group: string; relation: string };
  to: { scope: string; group: string; relation: string };
  /** wiki 源文件搬迁结果：未配置 wiki 回写时 configured=false、moved=false */
  source: { configured: boolean; moved: boolean; from?: string; to?: string; reason?: string };
  indexMode: 'dense' | 'fts';
  /** 已移动但需要用户知道的事（源文件未搬、回滚失败等），不是错误 */
  warnings: string[];
}

/**
 * 把文档移动到其他 Group（可选同时改名）。
 *
 * 错误统一由 `req` 抛出，携带 `status` 与 `body.code`：
 * `TARGET_EXISTS`（同名，需改名）/ `DATASOURCE_BLOCKED`（数据源维护）/ `SCOPE_READONLY` 等
 * 由调用方按 code 给不同文案，服务端文案只作兜底。
 */
export async function moveDocument(args: {
  scope: string;
  group: string;
  relation: string;
  targetGroup: string;
  targetRelation?: string;
  expectedRevision?: string;
}): Promise<MoveDocumentResponse> {
  return req<MoveDocumentResponse>('/api/doc/move', { method: 'POST', body: JSON.stringify(args) });
}

// ─── 删除文档（2026-11-13）─────────────────────────────────

/**
 * 删除前的预检结果（`POST /api/doc/delete` + `dryRun`）。
 *
 * 为什么要预检而不是「点了就删、出事再说」：删除不可恢复，弹窗必须在用户按下确认**之前**
 * 说清「源文件会不会一起没」「有没有未结束的草稿会挡住」「这片是不是数据源同步下来的」。
 */
export interface DocDeletePrecheckResponse {
  ok: true;
  scope: string;
  group: string;
  relation: string;
  exists: boolean;
  /** > 0 时后端会 409 拒绝：请先在编辑器里保存或取消 */
  pendingDrafts: number;
  /** wiki 源文件绝对路径（未配置源目录时不出现） */
  wikiPath?: string;
  /** 勾「同时删除源文件」时是否真的会删 */
  wikiWillDelete: boolean;
  /** wikiWillDelete=false 时的原因 */
  wikiSkipReason?: 'not-configured' | 'file-not-found' | 'outside-source-dir';
  /** 数据源管辖的实体文件：有值 ⇒ 删掉后下次同步仍会重新导入 */
  datasourceSource?: string;
}

/** 回收站回执：缺省 = 本次未进站（应急开关 / 数据源 prune），不是失败 */
export interface DocDeleteTrashReceipt {
  dirName: string;
  reason: 'temp-expired' | 'event-closed' | 'event-expired' | 'manual';
  expiresAt: number;
  ttlDays: number;
}

/** 删除结果（`POST /api/doc/delete`） */
export interface DeleteDocumentResponse {
  ok: true;
  scope: string;
  group: string;
  relation: string;
  deleted: boolean;
  wikiRemoved: boolean;
  wikiSkipReason?: string;
  datasourceSource?: string;
  /**
   * 回收站回执（REQ-20261123-005 · S01）：有值 ⇒ 正文与元数据已进站，可恢复；
   * 缺失 ⇒ 本次未进站，按"不可恢复"提示。
   */
  trash?: DocDeleteTrashReceipt;
  /** 成功但需要用户知道的事（源文件没删掉的原因、数据源会重新导入等） */
  warnings: string[];
}

/** 只预检，不删除（不产生任何副作用） */
export async function precheckDocumentDelete(args: {
  scope: string;
  group: string;
  relation: string;
}): Promise<DocDeletePrecheckResponse> {
  return req<DocDeletePrecheckResponse>('/api/doc/delete', {
    method: 'POST',
    body: JSON.stringify({ ...args, dryRun: true }),
  });
}

/**
 * 删除一篇文档：正文与元数据**先移入回收站**（可在回收站恢复），索引在恢复时重建。
 *
 * `wikiDelete` 缺省 true = 连仓库里的 .md 一起删 —— 源文件是物理删除，回收站**不保留**它；
 * 传 false 只从知识库移除、源文件原地不动。
 * 错误由 `req` 抛出，带 `status` 与 `body.code`：
 * `DOC_NOT_FOUND` / `DOC_EDIT_IN_PROGRESS`（草稿未收口）/ `SCOPE_READONLY` / `DOC_DELETE_FAILED`。
 */
export async function deleteDocument(args: {
  scope: string;
  group: string;
  relation: string;
  wikiDelete?: boolean;
}): Promise<DeleteDocumentResponse> {
  return req<DeleteDocumentResponse>('/api/doc/delete', { method: 'POST', body: JSON.stringify(args) });
}

// ─── 屏蔽文档（REQ-20261210-002）────────────────────────

export interface BlockDocumentResponse {
  ok: boolean;
  scope: string;
  results: Array<{
    group: string;
    name: string;
    status: 'blocked' | 'alreadyBlocked' | 'notFound' | 'duplicate' | 'failed';
    from?: string;
    failed?: Array<{ kind: string; error: string }>;
  }>;
  summary: {
    blocked: number; alreadyBlocked: number; notFound: number; duplicate: number; failed: number;
    pending: string[];
  };
  hint?: string;
}

/**
 * 屏蔽一篇文档（阅读器 ⋯ 菜单）。原因可选，会显示在分类页「已屏蔽」。
 * 屏蔽后该文档退出检索 / 列表 / 精确读；解除只能去分类页（本接口不提供）。
 */
export async function blockDocument(args: {
  scope: string;
  group: string;
  relation: string;
  reason?: string;
}): Promise<BlockDocumentResponse> {
  return req<BlockDocumentResponse>('/api/doc/block', { method: 'POST', body: JSON.stringify(args) });
}

// ─── 回写 Wiki（2026-12-07）──────────────────────────────

/**
 * 预检结果（`GET /api/doc/wiki-writeback`）：只读，不产生任何写入。
 *
 * 为什么要预检而不是「点了就写」：覆盖会丢弃 wiki 侧手写内容，确认弹窗必须在用户按下
 * 之前说清「写到哪个文件」「现在一致不一致」——后者决定了这次点击到底有没有内容损失。
 */
export interface WikiWritebackPrecheckResponse {
  ok: true;
  scope: string;
  group: string;
  relation: string;
  /** 目标文件的绝对路径（直接展示给用户） */
  file: string;
  /** 目标文件当前是否存在（false = 本次会新建） */
  exists: boolean;
  /**
   * 已存在且与 KB 正文不同（false 时回写幂等，没有内容损失）。
   *
   * ★ `null` = 文件存在但**比对不了**（权限 / 竞态删除）。必须单列一支文案，
   *   不得落进「已一致」分支 —— 那是对用户的假承诺（实际可能整篇分叉）。
   */
  diverged: boolean | null;
  kbBytes: number;
  fileBytes?: number;
  /** > 0 时执行会被 409 拒绝（草稿未收口，KB 正文不是用户眼前那份） */
  pendingDrafts: number;
}

export interface WikiWritebackResponse {
  ok: true;
  scope: string;
  group: string;
  relation: string;
  written: boolean;
  file: string;
}

/** 预检：问「写到哪 / 现在一致不一致 / 有没有草稿挡着」（不写盘） */
export async function precheckWikiWriteback(args: {
  scope: string;
  group: string;
  relation: string;
}): Promise<WikiWritebackPrecheckResponse> {
  const params = new URLSearchParams({
    scope: args.scope, group: args.group, relation: args.relation,
  });
  return req<WikiWritebackPrecheckResponse>(`/api/doc/wiki-writeback?${params.toString()}`);
}

/**
 * 用 KB 正文覆盖该文档在 wiki 仓库里的文件（不存在则创建）。
 *
 * 纯单向导出：不写索引、不动关系元数据。错误由 `req` 抛出，带 `status` 与 `body.code`：
 * `WIKI_NOT_CONFIGURED`（没配 sourceDir / enabled=false）/ `DOC_EDIT_IN_PROGRESS`（草稿）/
 * `DOC_NOT_FOUND` / `SCOPE_READONLY` / `WIKI_WRITE_FAILED`（权限、磁盘等）。
 */
export async function writebackWiki(args: {
  scope: string;
  group: string;
  relation: string;
}): Promise<WikiWritebackResponse> {
  return req<WikiWritebackResponse>('/api/doc/wiki-writeback', { method: 'POST', body: JSON.stringify(args) });
}

export async function getImportConfig(scope: string): Promise<ImportConfigResponse> {
  return req<ImportConfigResponse>(`/api/import/config?${new URLSearchParams({ scope }).toString()}`);
}

/** 请求取消导入任务：服务端在当前 embedding/zvec 批次完成后停止后续写入（POST /api/import/cancel） */
export async function cancelImport(jobId: string): Promise<{ ok: boolean; jobId: string; state: string; message?: string }> {
  const res = await fetch('/api/import/cancel', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jobId }),
  });
  const data = (await res.json().catch(() => ({}))) as { ok?: boolean; jobId?: string; state?: string; message?: string; error?: string };
  if (!res.ok || data.ok === false) {
    throw new Error(data.error ?? `取消请求失败（HTTP ${res.status}）`);
  }
  return { ok: true, jobId: data.jobId ?? jobId, state: data.state ?? 'cancelling', message: data.message };
}

export async function uploadFiles(
  scope: string,
  files: { name: string; content: string }[],
  uploadId: string,
  batchIndex: number,
  batchCount: number,
  finalize?: Omit<Parameters<typeof runImport>[0], 'scope' | 'uploadId'>,
): Promise<UploadResponse> {
  return req<UploadResponse>('/api/import/upload', {
    method: 'POST',
    headers: { 'X-Ki-Upload-Id': uploadId },
    body: JSON.stringify({
      scope,
      uploadId,
      batchIndex,
      batchCount,
      ...(finalize ? { finalize } : {}),
      files: files.map((f) => ({
        name: f.name,
        content: f.content,
        size: Math.round((f.content.length * 3) / 4), // base64 → 原始字节估算
      })),
    }),
  });
}

/** R6（REQ-20261010-001）：重复导入预检命中的一条（内容一致但来源路径不同） */
export interface ImportPreflightDuplicate {
  /** 本次待导入文件的相对路径 */
  rel: string;
  existingGroup: string;
  existingRelation: string;
  /** 库中该文档记录的来源路径（可能为空：手工写入的文档没有 sourcePath） */
  existingSourcePath: string;
}

export interface ImportPreflightResult {
  ok: boolean;
  scope?: string;
  error?: string;
  files?: { scanned: number; matched: number };
  duplicates?: ImportPreflightDuplicate[];
  /** 明细被截断（files.matched 仍是完整计数） */
  truncated?: boolean;
}

/**
 * 重复导入预检（只读，无任何写入）：导出前提示"本次 N 篇与库中已有文档内容一致、
 * 但来源路径不同，直接导入会新建副本"，由用户确认后再调 `runImport`。
 */
export async function preflightImport(args: {
  scope: string;
  uploadId: string;
  /**
   * 本次导入的 Group（与 `runImport` 同参数）。
   * ★ 必须传：落点 = group + 文件相对路径，服务端只比裸相对路径时，
   *   「上次选父目录、本次选 group 子目录」的幂等更新会被误报成重复。
   */
  group?: string;
  onlyRelPaths?: string[];
}): Promise<ImportPreflightResult> {
  return req<ImportPreflightResult>('/api/import/preflight', {
    method: 'POST',
    body: JSON.stringify(args),
  });
}

export async function runImport(args: {
  scope: string;
  uploadId: string;
  /** 自定义 Group 路径前缀（如 "wiki/我的文档"） */
  group?: string;
  chunkSize?: number;
  chunkOverlap?: number;
  vector?: boolean;
  /** 文档级自定义标签（逗号分隔），对本次导入全部文件生效 */
  tags?: string;
  /** 同名文档处理策略，默认 incremental；skip = 库中已存在的一律不动（只导入新文件） */
  conflictMode?: ImportConflictMode;
  /** 自动后缀模板，必须包含 {n} */
  conflictSuffix?: string;
  /**
   * R2（REQ-20261009-001）：只重试这些文件（相对暂存目录的路径）。
   * 用同一 uploadId 重跑未完成子集——不必重新上传，已完成文件不重算 embedding。
   */
  onlyRelPaths?: string[];
  /**
   * REQ-20261019-002：跳过「内容与库中一致但 sourcePath 不同」的疑似重复文档。
   * 缺省不传 = 与改前行为一致；由服务端按同一判据重算（前端清单只用于展示）。
   */
  skipDuplicates?: boolean;
  /**
   * REQ-20261019-001：本次选择方式。只有 `'dir'` 才会计算清理候选；
   * `'files'` / `'mixed'`（目录与文件混合）一律不产候选。
   */
  pickMode?: 'dir' | 'files' | 'mixed';
  /** REQ-20261019-001：导入后是否计算「库中存在、本次目录已没有」的候选（默认关） */
  pruneStale?: boolean;
  /** 上传阶段失败的文件 rel（视为「本次有」，永不进候选）；仅在所有批次成功应答时提供 */
  preserveRels?: string[];
}): Promise<RunImportResponse> {
  return req<RunImportResponse>('/api/import/run', {
    method: 'POST',
    body: JSON.stringify(args),
  });
}

// ─── REQ-20261019-001：清理候选 ────────────────────────────

/** 与后端 `ImportPrunePlan` 逐字段一致的镜像（后端为准，改动需同步两端） */
export interface ImportPruneCandidate {
  group: string;
  relation: string;
  sourcePath: string;
  /** 所属 group 本次没有任何文件落入（前端默认不勾选） */
  untouched: boolean;
}

export interface ImportPrunePlan {
  scope: string;
  scopeGroups: number;
  libDocs: number;
  judicable: number;
  scanned: number;
  overlap: number;
  coordRatio: number;
  deleteRatio: number;
  /** 删除占比超 20%：不关闭功能，但必须强制二次确认 */
  warn: boolean;
  overLimit: boolean;
  total: number;
  items: ImportPruneCandidate[];
  truncated: boolean;
  unableCount: number;
  untouchedGroups: string[];
  token?: string;
  skipReason?: string;
  skipDetail?: string;
}

export interface PruneImportArgs {
  scope: string;
  /** 与导入时同口径；缺省 = 全 scope */
  group?: string;
  /** 首选：服务端重扫同一暂存目录（与 run 同源）。与 `scannedRels` 至少给一个 */
  uploadId?: string;
  /** 降级通道：仅 CLI/脚本使用 */
  scannedRels?: string[];
  /** 必须与 run 时一致（上传失败的文件视为「本次有」），否则 token 恒失配 */
  preserveRels?: string[];
  /** `dryRun` 时可省 */
  token?: string;
  /** true = 只重算并返回新清单与 token，不删除 */
  dryRun?: boolean;
  /** **必填**（fail-safe）：只删这些 `{group, relation}`；`[]` 不删任何东西 */
  selected: { group: string; relation: string }[];
}

export interface PruneImportResponse {
  ok: boolean;
  scope?: string;
  dryRun?: boolean;
  /** 候选已空（重复点击 / 上次已删完），不是错误 */
  allDone?: boolean;
  requested?: number;
  selected?: number;
  deleted?: number;
  skipped?: { group: string; relation: string; reason: string }[];
  failed?: { group: string; relation: string; reason: string }[];
  plan?: ImportPrunePlan;
  code?: string;
  error?: string;
  skipReason?: string;
  skipDetail?: string;
}

export async function pruneImport(args: PruneImportArgs): Promise<PruneImportResponse> {
  return req<PruneImportResponse>('/api/import/prune', {
    method: 'POST',
    body: JSON.stringify(args),
  });
}

export async function getImportStatus(jobId: string): Promise<StatusResponse> {
  return req<StatusResponse>(`/api/import/status?jobId=${encodeURIComponent(jobId)}`);
}

export async function getImportUploadStatus(scope: string, uploadId: string): Promise<UploadStatusResponse> {
  return req<UploadStatusResponse>(`/api/import/upload-status?${new URLSearchParams({ scope, uploadId }).toString()}`);
}

// ─── Tag 相关 ───────────────────────────────────────────

export interface TagInfo {
  tag: string;
  count: number;
}

/** R8 二期：超时降级的响应标记（与 `/vector/status/refresh` 的 `degraded` 同形） */
export interface TagsDegraded {
  reason: 'timeout';
  waitedMs: number;
}

export interface TagsResponse {
  ok: boolean;
  tags: TagInfo[];
  scope: string;
  error?: string;
  /**
   * R8 二期（REQ-20261009-003）：引擎未在超时上限内响应时为 `{reason:'timeout', waitedMs}`，
   * 此时 `ok=false`、`tags` 为空 —— 调用方应**保留现有标签、不视为故障**
   * （SearchPage / ImportPage / WritePage 现有 `if (res.ok)` 守卫已兼容）。
   * ⚠️ 与后端 `TagListResult.degraded`（boolean）**同名不同形**：后者不上线，
   *    本字段只表示 timeout 降级。
   */
  degraded?: TagsDegraded;
}

/** 获取 tag 列表（向量库中实际出现的自定义标签；FIX-4 起已无内建保留 tag） */
export async function fetchTags(scope?: string): Promise<TagsResponse> {
  const sp = scope ? `?scope=${encodeURIComponent(scope)}` : '';
  return req<TagsResponse>(`/api/tags${sp}`);
}

// ─── 数据源（REQ-20261020-001 · 页面只读 + 唯一写动作「删除待删候选」） ───

export type DataSourceSyncState = 'ok' | 'partial' | 'failed' | 'cancelled';
export type DataSourceKind = 'directory' | 'git';

export interface SyncAvailabilityView {
  allowed: boolean;
  nextAvailableAt: number | null;
  retryAfterSec: number | null;
  reason: 'active' | 'cooldown' | null;
}

export interface DataSourcePendingItem {
  group: string;
  relation: string;
  sourcePath?: string;
  untouched?: boolean;
  /**
   * 物理库名（REQ-20261208-001）。数据源待删候选隐含单库，故缺省；
   * AI 沉淀的待删除候选可能跨库，带上它才能「行内显示来源库 + 勾选键不串」。
   */
  scope?: string;
}

export interface DataSourcePendingDelete {
  token?: string;
  computedAt: number;
  total: number;
  overLimit: boolean;
  truncated: boolean;
  items: DataSourcePendingItem[];
  untouchedGroups: string[];
  unableCount: number;
  eligibleCount: number;
  stale: boolean;
  staleReason: 'source-missing' | 'source-unreadable' | 'not-recomputed' | null;
  blocked: string | null;
  skipDetail?: string;
}

export interface DataSourceResultView {
  files: {
    scanned: number;
    /** 旧 daemon 缺省 → 回退 scanned */
    fullScanned?: number;
    /** 旧 daemon 缺省 → 回退 scanned */
    changed?: number;
    completed: number;
    unchanged: number;
    skipped: number;
    incomplete: number;
    duplicatesSkipped: number;
  };
  vectorized: number;
  fullTextIndexed: number;
  groups: string[];
  conflicts: { path: string; relation: string; action: string; unchanged?: boolean }[];
  failures: { path: string; reason: string }[];
  /** 本次新建的文档（旧快照不返回 → 卡片显示"无记录"而非"0 篇"） */
  created?: { group: string; relation: string }[];
  createdTotal?: number;
  createdTruncated?: boolean;
  /**
   * 本次**变更**（被覆盖重写）的文档。只记标识，服务端不采集内容/差异。
   * 旧快照不返回该字段 → 卡片显示"未记录"而非"0 篇"。
   */
  modified?: { group: string; relation: string }[];
  modifiedTotal?: number;
  modifiedTruncated?: boolean;
  /**
   * 本次同步的失败错误码（仅 failed 态写入；旧快照/旧 daemon 缺省）。
   * 缺省时页面**不显示**「错误码」行，不从 warnings 里猜（那里混着过程性提示码）。
   */
  errorCode?: string;
}

export interface DataSourceGitSyncView {
  commit: string | null;
  runCommit: string | null;
  shortCommit: string | null;
  subject: string | null;
  authorTime: number | null;
  changedCount: number;
  fullScanned: number;
  untrackedMarkdown: number;
  update: 'updated' | 'up-to-date' | 'skipped' | 'failed';
  updateDetail?: string;
  fetch: 'ok' | 'failed' | 'skipped';
  fetchDetail?: string;
}

export interface DataSourceWarningView {
  code: string;
  message: string;
}

/**
 * 一条「仓库子目录 → 落点 Group」映射（REQ-20261104-002）。
 * 后端 `DataSourceMappingItem` 的镜像；旧 daemon 不下发 → 页面按单值降级（见 rowsFromMappings）。
 */
export interface DataSourceMappingView {
  /** 仓库内相对路径；空串 = 仓库根 */
  subdir: string;
  /** null = 按该子目录内的顶层目录自动命名 */
  group: string | null;
}

export interface DataSourceLastSyncView {
  at: number;
  durationMs: number;
  state: DataSourceSyncState;
  taskId?: string;
  params: {
    group: string | null;
    /** 本次同步实际使用的映射（旧快照缺省 → 由 group 合成 1 条） */
    mappings?: DataSourceMappingView[];
    conflictMode: string;
    vector: boolean;
    chunkSize: number | null;
    chunkOverlap: number | null;
    /** 旧快照缺省 → 视作全量 */
    mode?: 'incremental' | 'full';
  };
  result: DataSourceResultView;
  /** 服务端内部扫描基线，detail 接口不下发（页面不消费） */
  seenRels?: string[];
  pendingDelete: DataSourcePendingDelete;
  git?: DataSourceGitSyncView;
  warnings?: DataSourceWarningView[];
}

/** 当前同步运行态（来自任务台账）：null = 空闲 */
export type DataSourceActiveState = 'queued' | 'running';

export type DataSourceScheduleMode = 'interval' | 'at';
export type DataSourceScheduleUnit = 'minute' | 'hour' | 'day';
export type DataSourceScheduleRepeat = 'once' | 'daily';

export interface DataSourceScheduleView {
  enabled: boolean;
  mode: DataSourceScheduleMode;
  intervalValue: number | null;
  intervalUnit: DataSourceScheduleUnit | null;
  at: string | null;
  repeat: DataSourceScheduleRepeat | null;
  revision: number;
  /** 启用锚点（服务端写，客户端只读）：周期模式的起算基准之一，旧 daemon 不返回 */
  enabledAt?: number | null;
  consecutiveFailures: number;
  lastAutoAt: number | null;
  lastAutoFor: number | null;
  lastAutoState: DataSourceSyncState | null;
  lastSkipReason: string | null;
  lastSkipAt: number | null;
  nextRunAt: number | null;
}

export interface DataSourceScheduleInput {
  enabled: boolean;
  mode: DataSourceScheduleMode;
  intervalValue: number | null;
  intervalUnit: DataSourceScheduleUnit | null;
  at: string | null;
  repeat: DataSourceScheduleRepeat | null;
  baseRevision?: number;
}

export interface DataSourceScheduleResponse {
  ok: boolean;
  scope: string;
  schedule: DataSourceScheduleView;
  nextRunAt: number | null;
  warnings: { code: string; message: string }[];
  schedulerDisabled: boolean;
}

export interface DataSourceRecordView {
  version: number;
  scope: string;
  type?: DataSourceKind;
  dir: string;
  git?: {
    repoRoot: string;
    relativeRoot: string;
    branch: string | null;
    remoteUrl: string | null;
    managed: boolean;
    remoteBranch: string | null;
  };
  group: string | null;
  /**
   * 映射列表（1..N）。**旧 daemon 不下发** → 页面降级为 1 条（`relativeRoot` + `group`）
   * 并把映射编辑置灰，不做「提交了但没生效」的假功能。
   */
  mappings?: DataSourceMappingView[];
  conflictMode: string;
  conflictSuffix: string;
  vector: boolean;
  chunkSize: number | null;
  chunkOverlap: number | null;
  createdAt: number;
  updatedAt: number;
  /** 配置修订号（仅登记/编辑同步参数 +1；旧 daemon 不返回，按 0 处理） */
  revision?: number;
  /** 旧 daemon 不下发 → 页面隐藏定时入口 */
  schedule?: DataSourceScheduleView;
  lastSync: DataSourceLastSyncView | null;
}

export interface DataSourceListRow {
  scope: string;
  type?: DataSourceKind;
  git?: {
    repoRoot: string;
    relativeRoot: string;
    branch: string | null;
    managed: boolean;
    shortCommit: string | null;
    commitTime: number | null;
    untrackedMarkdown: number;
  } | null;
  syncAvailability?: SyncAvailabilityView;
  dir: string;
  group: string | null;
  /** 映射列表（旧 daemon 不下发 → 列表按 `group` 单值显示） */
  mappings?: DataSourceMappingView[];
  conflictMode: string;
  vector: boolean;
  registeredAt: number;
  updatedAt: number;
  lastSync: {
    at: number;
    durationMs: number;
    state: DataSourceSyncState;
    files: DataSourceResultView['files'];
    pendingDelete: { total: number; overLimit: boolean; stale: boolean; blocked: string | null };
  } | null;
  running: boolean;
  /** 当前运行态（精确口径）；`running === (activeState !== null)`。旧 daemon 不返回，按 running 兜底 */
  activeState?: DataSourceActiveState | null;
  /** 本次同步开始时间（仅 running） */
  activeStartedAt?: number | null;
  stale: boolean;
  /** 定时计划视图（旧 daemon 不下发） */
  schedule?: DataSourceScheduleView;
}

export interface DataSourceListResponse {
  ok: boolean;
  total: number;
  /** 能力声明：旧 daemon 不返回 ⇒ 隐藏「编辑」与只读开关 */
  capabilities?: {
    datasourceUpdate?: boolean;
    scopeReadonly?: boolean;
  };
  schedulerDisabled?: boolean;
  sources: DataSourceListRow[];
  missing: { scope: string; reason: string; schedule?: DataSourceScheduleView }[];
  corrupt?: { scope: string; reason: string }[];
}

export interface DataSourceDetailResponse {
  ok: boolean;
  running: boolean;
  /** 旧 daemon 缺省；页面用 running 兜底 */
  activeState?: DataSourceActiveState | null;
  activeStartedAt?: number | null;
  /** 旧 daemon 缺省 → 页面隐藏同步入口并提示升级 */
  syncAvailability?: SyncAvailabilityView;
  schedulerDisabled?: boolean;
  source: DataSourceRecordView;
}

export interface DataSourceSyncTriggerResponse {
  ok: boolean;
  scope: string;
  taskId: string;
  mode: 'incremental' | 'full';
  state: 'queued';
}

export interface DataSourcePruneResponse {
  ok: boolean;
  scope: string;
  deleted: number;
  failed: number;
  results: { group: string; relation: string; deleted: boolean; wikiRemoved: boolean; wikiSkipReason?: string; reason?: string }[];
  skipped: { group: string; relation: string; reason: string }[];
  pendingDelete: DataSourcePendingDelete;
}

export async function getDataSourceList(scope?: string): Promise<DataSourceListResponse> {
  const sp = scope ? `?scope=${encodeURIComponent(scope)}` : '';
  return req<DataSourceListResponse>(`/api/datasource/list${sp}`);
}

export async function getDataSourceDetail(scope: string): Promise<DataSourceDetailResponse> {
  return req<DataSourceDetailResponse>(`/api/datasource/detail?scope=${encodeURIComponent(scope)}`);
}

/** 页面同步（服务端负责限频/并发闸门；返回 taskId） */
export async function syncDataSource(input: {
  scope: string;
  full?: boolean;
}): Promise<DataSourceSyncTriggerResponse> {
  return req<DataSourceSyncTriggerResponse>('/api/datasource/sync', {
    method: 'POST',
    body: JSON.stringify(input),
  });
}

/** 保存定时设置（唯一配置入口；baseRevision 用于多标签页乐观锁） */
export async function saveDataSourceSchedule(input: {
  scope: string;
  schedule: DataSourceScheduleInput;
}): Promise<DataSourceScheduleResponse> {
  return req<DataSourceScheduleResponse>('/api/datasource/schedule', {
    method: 'POST',
    body: JSON.stringify(input),
  });
}

/** S-05：页面添加 Git URL 数据源（服务端 clone + 登记 + 自动入队首次同步） */
export interface AddRemoteDataSourceResponse {
  ok: boolean;
  scope: string;
  taskId: string;
  state: 'queued';
}

export async function addRemoteDataSource(input: {
  scope: string;
  url: string;
  branch?: string;
  /** 单值兼容位（未传 mappings 时生效） */
  subdir?: string;
  /** 单值兼容位（未传 mappings 时生效） */
  group?: string | null;
  /** 映射列表（页面入口）：传了就以它为准 */
  mappings?: DataSourceMappingView[];
  vector?: boolean;
  /** 新建 scope 时同时设为只读（写 config.scopeReadonly；失败由任务警告回报） */
  readonly?: boolean;
}): Promise<AddRemoteDataSourceResponse> {
  return req<AddRemoteDataSourceResponse>('/api/datasource/add-remote', {
    method: 'POST',
    body: JSON.stringify(input),
  });
}

/** 编辑同步参数（2026-10-30）：只改传入字段；身份字段不在其中 */
export interface UpdateDataSourceConfigInput {
  scope: string;
  /** 乐观锁：打开编辑弹窗时的 record.revision */
  baseRevision?: number;
  patch: {
    /** 整体替换映射（REQ-20261104-002）；只影响下次同步 */
    mappings?: DataSourceMappingView[];
    conflictMode?: string;
    conflictSuffix?: string;
    vector?: boolean;
    chunkSize?: number | null;
    chunkOverlap?: number | null;
  };
}

export interface UpdateDataSourceConfigResponse {
  ok: boolean;
  scope: string;
  record: DataSourceRecordView;
  changed: string[];
  schedulerDisabled?: boolean;
}

export async function updateDataSourceConfig(
  input: UpdateDataSourceConfigInput,
): Promise<UpdateDataSourceConfigResponse> {
  return req<UpdateDataSourceConfigResponse>('/api/datasource/update', {
    method: 'POST',
    body: JSON.stringify(input),
  });
}

export async function pruneDataSource(input: {
  scope: string;
  token: string;
  selected: { group: string; relation: string }[];
}): Promise<DataSourcePruneResponse> {
  return req<DataSourcePruneResponse>('/api/datasource/prune', {
    method: 'POST',
    body: JSON.stringify(input),
  });
}

/** 取消数据源登记的结果（不删库内文档） */
export interface RemoveDataSourceResponse {
  ok: boolean;
  scope: string;
  /** false = 读到之后、删除之前登记已被并发移除（按成功处理，不是失败） */
  removed: boolean;
  /** 托管 clone 根目录（仅要求 purge 且为托管源时返回） */
  managedCloneDir?: string;
  cloneRemoved?: boolean;
  /** 其他 scope 仍在复用该 clone，已跳过删除 */
  cloneRemoveSkipped?: boolean;
  cloneRemoveReason?: string;
  cloneRemoveError?: string;
  /** REQ-20261222-001：移除后是否已固定写入 scopeReadonly 名单（保持只读） */
  lockPersisted?: boolean;
  /** 写名单失败时的告警（不移除回滚） */
  lockWarning?: string;
}

/**
 * 移除数据源登记（等价 CLI `ki datasource remove`），**不删库内文档**。
 * - `purge`：一并删除服务端托管的 clone 目录（受引用计数保护）
 * - `force`：仅用于不可解析的登记（CORRUPT / INVALID）——坏文件解析不了，这是唯一出口
 */
export async function removeDataSource(input: {
  scope: string;
  purge?: boolean;
  force?: boolean;
}): Promise<RemoveDataSourceResponse> {
  return req<RemoveDataSourceResponse>('/api/datasource/remove', {
    method: 'POST',
    body: JSON.stringify(input),
  });
}

// ─── Wiki 回写一键开启（REQ-20261223-001）────────────────────────────

export interface WikiSyncEnablePreviewResponse {
  ok: true;
  scope: string;
  /** 自动生成的目标目录 */
  wikiRoot: string;
  alreadyEnabled: boolean;
  writableDir: string | null;
  writableFrom: 'source' | 'wiki-sync' | null;
  hasDatasource: boolean;
  readonly: boolean;
  readonlyReason: 'datasource' | 'manual' | null;
  canEnable: boolean;
  reason?: string;
}

/** 预检（只读）：自动路径 / 数据源冲突 / 只读状态。仅管理员本人可调。 */
export async function previewWikiSyncEnable(scope: string): Promise<WikiSyncEnablePreviewResponse> {
  return req<WikiSyncEnablePreviewResponse>(`/api/wiki-sync/preview?${new URLSearchParams({ scope }).toString()}`);
}

export interface WikiSyncEnableResponse {
  ok: true;
  scope: string;
  wikiRoot: string;
  configPath: string;
  changed: boolean;
  readonlyUnlocked: boolean;
  /** 首次全量导出任务 id；已开启（幂等命中）时为 null */
  taskId: string | null;
  state?: 'queued';
  alreadyEnabled: boolean;
  /** 配置已开启但导出任务未起（如已有在跑的导出任务）时给出原因 */
  taskWarning?: string;
}

/** 一键开启并起首次全量导出任务（仅管理员本人可调） */
export async function enableWikiSync(args: { scope: string }): Promise<WikiSyncEnableResponse> {
  return req<WikiSyncEnableResponse>('/api/wiki-sync/enable', {
    method: 'POST',
    body: JSON.stringify(args),
  });
}

/** 重试全量导出（仅管理员本人可调） */
export async function exportWikiSync(args: { scope: string }): Promise<{ ok: true; scope: string; taskId: string; state: 'queued'; wikiRoot: string }> {
  return req('/api/wiki-sync/export', {
    method: 'POST',
    body: JSON.stringify(args),
  });
}
