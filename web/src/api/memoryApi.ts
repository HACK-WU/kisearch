/**
 * memoryApi.ts —— 知识治理「记忆」数据层（REQ-20261224-004）
 *
 * 真实后端接口：`/api/governance/memories*`（src/lib/governance-http.ts 记忆路由）。
 * 返回形状与 `web/src/lib/memoryModel.ts` 的 MemoryRecord / MemoryListView / MemoryActivity 对齐；
 * 错误统一抛 MemoryApiError（保留 code 供页面分支）。
 *
 * 设计对齐需求口径：
 * - 记忆归属**物理 scope**（视图下只读聚合多个成员库）；
 * - 每条记忆有稳定 `id`、单值锚点、关键词、关联 wiki 坐标（`group + relation`）；
 * - 新增 / 变更统计与变动记录只在记忆域（不进入分类页）。
 */

import {
  MEMORY_LIMITS,
  type MemoryActivity,
  type MemoryAssociation,
  type MemoryAssociationView,
  type MemoryDraft,
  type MemoryListView,
} from '@/lib/memoryModel';

const MEMORIES_BASE = '/api/governance/memories';
const VIA_WEB_PAGE = 'Web 记忆页';

export class MemoryApiError extends Error {
  readonly code?: string;
  readonly status: number;
  readonly details?: unknown;
  constructor(message: string, status: number, code?: string, details?: unknown) {
    super(message);
    this.name = 'MemoryApiError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

async function req<T>(path: string, init?: RequestInit): Promise<T> {
  let res: Response;
  try {
    res = await fetch(path, {
      credentials: 'same-origin',
      ...init,
      headers: { 'Content-Type': 'application/json', ...(init?.headers ?? {}) },
    });
  } catch (err) {
    // 仅真实传输失败归为「连接不上服务」；其它异常保留原消息便于排障
    if (err instanceof TypeError || (err as { name?: string })?.name === 'AbortError') {
      throw new MemoryApiError('连接不上服务（可能正在重启或网络中断），请稍后重试', 0);
    }
    throw new MemoryApiError((err as Error)?.message || '请求失败', 0, undefined, { cause: String(err) });
  }
  let payload: Record<string, unknown> = {};
  try {
    payload = ((await res.json()) ?? {}) as Record<string, unknown>;
  } catch {
    if (res.ok) {
      throw new MemoryApiError(`服务返回了非 JSON 响应（HTTP ${res.status}）`, res.status, 'BAD_RESPONSE');
    }
  }
  if (!res.ok || payload.ok === false) {
    throw new MemoryApiError(
      String(payload.error ?? `HTTP ${res.status}`),
      res.status,
      typeof payload.code === 'string' ? payload.code : undefined,
      payload.details,
    );
  }
  return payload as T;
}

/** 判断顶栏 scope 是否为知识视图（多库聚合）——复用现有 `/api/views` 能力，失败按物理库处理 */
export async function detectViewScope(scope: string): Promise<{ isView: boolean; members: string[] }> {
  try {
    const res = await fetch('/api/views', { credentials: 'same-origin' });
    if (!res.ok) return { isView: false, members: [] };
    const body = (await res.json()) as { views?: Array<{ view?: string; name?: string; members?: string[] }> };
    const hit = (body.views ?? []).find((v) => (v.view ?? v.name) === scope);
    if (hit) return { isView: true, members: hit.members ?? [] };
  } catch {
    /* 接口不可用时按物理库处理 */
  }
  return { isView: false, members: [] };
}

export interface ListMemoriesResult {
  ok: true;
  scope: string;
  members?: string[];
  searchMode?: 'hybrid' | 'fulltext';
  degradedReason?: string;
  items: MemoryListView[];
}

interface RawListResponse {
  ok: true;
  scope: string;
  members?: string[];
  items: MemoryListView[];
  searchMode?: 'hybrid' | 'fulltext';
  degradedReason?: string;
}

/** 列出某 scope（或视图只读聚合）下的记忆；传 q 时走后端检索（内置标签 + 可选锚点 contain_all，向量不可用自动降级全文） */
export async function listMemories(
  scope: string,
  opts: { view?: boolean; q?: string; anchor?: string } = {},
): Promise<ListMemoriesResult> {
  const params = new URLSearchParams({ scope });
  if (opts.view) params.set('view', '1');
  if (opts.q?.trim()) params.set('q', opts.q.trim());
  if (opts.anchor?.trim()) params.set('anchor', opts.anchor.trim());
  const body = await req<RawListResponse>(`${MEMORIES_BASE}?${params.toString()}`);
  return {
    ok: true,
    scope: body.scope ?? scope,
    ...(body.members ? { members: body.members } : {}),
    ...(body.searchMode ? { searchMode: body.searchMode } : {}),
    ...(body.degradedReason ? { degradedReason: body.degradedReason } : {}),
    items: body.items ?? [],
  };
}

/**
 * 记忆详情打开计数（REQ-20261225-003 · S-04）：POST /api/governance/memories/:id/use
 * 只写使用计数元数据（5 分钟防刷），失败不阻断打开详情。
 */
export async function markMemoryViewed(scope: string, id: string): Promise<void> {
  try {
    await req(`${MEMORIES_BASE}/${encodeURIComponent(id)}/use`, {
      method: 'POST',
      body: JSON.stringify({ scope }),
    });
  } catch {
    /* 计数失败不影响查看 */
  }
}

/** 侧栏计数用：轻量 count 接口（只返回条数，不下发全量记忆；不再拉 /api/views + 全表） */
export async function countMemories(scope: string, opts: { view?: boolean } = {}): Promise<number> {
  const params = new URLSearchParams({ scope, count: '1' });
  if (opts.view) params.set('view', '1');
  const body = await req<{ ok: true; total?: number }>(`${MEMORIES_BASE}?${params.toString()}`);
  return typeof body.total === 'number' ? body.total : 0;
}

/** 页面统一入口：自动判断物理库 / 视图，并按 scope 取记忆列表 */
export async function loadMemories(
  scope: string,
  opts: { q?: string; anchor?: string } = {},
): Promise<ListMemoriesResult & { isView: boolean }> {
  const target = await detectViewScope(scope);
  const res = await listMemories(scope, {
    view: target.isView,
    ...(opts.q?.trim() ? { q: opts.q.trim() } : {}),
    ...(opts.anchor?.trim() ? { anchor: opts.anchor.trim() } : {}),
  });
  return { ...res, isView: target.isView };
}

export interface ListActivitiesResult {
  ok: true;
  scope: string;
  items: MemoryActivity[];
}

/** 变动记录（记忆域独立记录；按时间倒序） */
export async function listMemoryActivities(scope: string, opts: { view?: boolean } = {}): Promise<ListActivitiesResult> {
  const params = new URLSearchParams({ scope });
  if (opts.view) params.set('view', '1');
  const body = await req<{ ok: true; scope: string; items: MemoryActivity[] }>(
    `${MEMORIES_BASE}/activities?${params.toString()}`,
  );
  return { ok: true, scope: body.scope ?? scope, items: body.items ?? [] };
}

/** 页面统一入口：变动记录（视图走只读聚合） */
export async function loadMemoryActivities(scope: string): Promise<ListActivitiesResult & { isView: boolean }> {
  const target = await detectViewScope(scope);
  const res = await listMemoryActivities(scope, { view: target.isView });
  return { ...res, isView: target.isView };
}

export interface CreateMemoryResult {
  ok: true;
  memory: MemoryListView;
}

/** 新建记忆（校验超限即拒绝；不改动分类页任何数据） */
export async function createMemory(scope: string, draft: MemoryDraft): Promise<CreateMemoryResult> {
  const body = await req<{ ok: true; scope: string; memory: MemoryListView }>(MEMORIES_BASE, {
    method: 'POST',
    body: JSON.stringify({ scope, ...draft, via: VIA_WEB_PAGE }),
  });
  return { ok: true, memory: body.memory };
}

export interface UpdateMemoryResult {
  ok: true;
  memory: MemoryListView;
  changed: boolean;
}

/** 编辑记忆：保留稳定 id / createdAt；有改动才刷新 updatedAt 并写变动记录 */
export async function updateMemory(scope: string, id: string, draft: MemoryDraft): Promise<UpdateMemoryResult> {
  const body = await req<{ ok: true; scope: string; memory: MemoryListView; changed: boolean }>(
    `${MEMORIES_BASE}/${encodeURIComponent(id)}`,
    {
      method: 'PATCH',
      body: JSON.stringify({ scope, ...draft, via: VIA_WEB_PAGE }),
    },
  );
  return { ok: true, memory: body.memory, changed: body.changed === true };
}

export interface DeleteMemoryResult {
  ok: true;
  memory: MemoryListView;
}

/** 删除记忆（P-05=C1：移入回收站，可恢复；分类页统计不受影响） */
export async function deleteMemory(scope: string, id: string): Promise<DeleteMemoryResult> {
  const body = await req<{ ok: true; scope: string; memory: MemoryListView }>(
    `${MEMORIES_BASE}/${encodeURIComponent(id)}?scope=${encodeURIComponent(scope)}`,
    { method: 'DELETE' },
  );
  return { ok: true, memory: body.memory };
}

export interface WikiCandidate {
  group: string;
  relation: string;
}

/** 关联 wiki 文档候选：当前 scope 的文档池（排除记忆内置组） */
export async function listWikiCandidates(scope: string, query = ''): Promise<WikiCandidate[]> {
  const params = new URLSearchParams({ scope, q: query.trim() });
  const body = await req<{ ok: true; scope: string; items: WikiCandidate[] }>(
    `${MEMORIES_BASE}/wiki-candidates?${params.toString()}`,
  );
  return body.items ?? [];
}

/**
 * 导出记忆包（2026-12-25）：GET `/api/governance/memories/export?scope=` → zip 字节。
 * 与后端 `ki export` 同一序列化（`memories/` + `_memory-dir.json` + `<relationKey>.md/.json`）。
 */
export async function exportMemoryPack(scope: string): Promise<{ fileName: string; bytes: Uint8Array }> {
  let res: Response;
  try {
    res = await fetch(`${MEMORIES_BASE}/export?${new URLSearchParams({ scope }).toString()}`, { credentials: 'same-origin' });
  } catch (err) {
    if (err instanceof TypeError) {
      throw new MemoryApiError('连接不上服务（可能正在重启或网络中断），请稍后重试', 0);
    }
    throw new MemoryApiError((err as Error)?.message || '导出请求失败', 0);
  }
  if (!res.ok) {
    let payload: Record<string, unknown> = {};
    try { payload = ((await res.json()) ?? {}) as Record<string, unknown>; } catch { /* ignore */ }
    throw new MemoryApiError(
      String(payload.error ?? `导出失败（HTTP ${res.status}）`),
      res.status,
      typeof payload.code === 'string' ? payload.code : undefined,
      payload.details,
    );
  }
  const disposition = res.headers.get('Content-Disposition') ?? '';
  const matched = /filename="([^"]+)"/.exec(disposition);
  const bytes = new Uint8Array(await res.arrayBuffer());
  return { fileName: matched ? matched[1]! : 'memories.zip', bytes };
}

export interface ImportMemoryPackResult {
  ok: true;
  scope: string;
  created: number;
  updated: number;
  unchanged: number;
  unresolvedAssociations: Array<{ memoryId: string; title: string; group: string; relation: string }>;
  errors: Array<{ path: string; error: string }>;
}

/**
 * 导入记忆包（2026-12-25）：POST `/api/governance/memories/import`（base64 上传 zip / tar.gz）。
 * 后端走 `importMemoryPack`：按稳定 id 幂等合并（同 id 覆盖、新 id 新增、未变跳过），并解析关联。
 */
export async function importMemoryPack(
  scope: string,
  payload: { fileName: string; contentBase64: string; via?: string; actor?: string },
): Promise<ImportMemoryPackResult> {
  const body = await req<ImportMemoryPackResult>(`${MEMORIES_BASE}/import`, {
    method: 'POST',
    body: JSON.stringify({ scope, ...payload }),
  });
  return { ...body, scope: body.scope ?? scope };
}

/** 供表单提示与限额显示复用（避免页面硬编码数字） */
export const MEMORY_UI_LIMITS = MEMORY_LIMITS;

export type { MemoryAssociation, MemoryAssociationView };
