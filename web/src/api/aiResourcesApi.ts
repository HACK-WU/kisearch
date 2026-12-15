/**
 * aiResourcesApi.ts —— `/api/ai-resources/*` 封装（2026-12-14 · R2/R3）
 *
 * 只做两件事：读一个目录的 `KIAGENTS.md`（本地文件优先，回落知识库）、写知识库副本。
 *
 * 为什么不复用 `chatApi.reqJson`：它是模块私有函数，且错误类型绑定 `/api/chat` 的错误码分段；
 * 这里只有「读不到 / 写失败」两类，直接抛带 `code` 的普通 Error 更好用。
 *
 * 服务端契约（`src/lib/mcp-http-api.ts`）：
 *   GET  ?scope=&resource=  → { ok, source: local|kb|none, content, group, relation, truncated?, note?, configured }
 *   POST { scope, resource?, content } → { ok, group, relation, chars }
 */

export type DirAgentsSource = 'local' | 'kb' | 'none';

export interface DirAgentsResponse {
  ok: boolean;
  source: DirAgentsSource;
  content: string;
  group: string;
  relation: string;
  truncated?: boolean;
  note?: string;
  /** false = 该库还没配主目录（此时 source 恒 none） */
  configured?: boolean;
}

export class AiResourcesApiError extends Error {
  constructor(public status: number, public code: string | undefined, message: string) {
    super(message);
    this.name = 'AiResourcesApiError';
  }
}

async function reqJson<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(path, {
    ...init,
    headers: { 'Content-Type': 'application/json', ...(init?.headers ?? {}) },
  });
  let body: unknown;
  try {
    body = await res.json();
  } catch {
    body = undefined;
  }
  if (!res.ok) {
    const b = body as { error?: string; code?: string } | undefined;
    throw new AiResourcesApiError(res.status, b?.code, b?.error ?? `HTTP ${res.status}`);
  }
  return body as T;
}

/** 读目录描述；`resource` 缺省 = 该库主目录 */
export function getDirAgents(scope: string, resource?: string): Promise<DirAgentsResponse> {
  const qs = new URLSearchParams({ scope });
  if (resource) qs.set('resource', resource);
  return reqJson<DirAgentsResponse>(`/api/ai-resources/agents?${qs.toString()}`);
}

/** 写知识库副本（服务端顺带重建该文档的向量与 FTS） */
export function saveDirAgents(scope: string, content: string, resource?: string): Promise<{ ok: boolean; chars: number }> {
  return reqJson<{ ok: boolean; chars: number }>('/api/ai-resources/agents', {
    method: 'POST',
    body: JSON.stringify({ scope, ...(resource ? { resource } : {}), content }),
  });
}


export interface DirAgentsGenerateResponse {
  ok: boolean;
  content?: string;
  /** 目录树是否被截断（提示用户"摘要只看了前 150 项"） */
  truncated?: boolean;
  code?: string;
  error?: string;
}

/**
 * AI 生成 / 修改目录描述（R2）。
 *
 * 与其它接口不同：**非 2xx 也把响应体返回**（错误码/文案由抽屉直接展示），不抛异常。
 * `instruction` 非空 = 修改模式；`current` 传当前草稿，让模型在原文基础上改。
 */
export async function generateDirAgents(
  scope: string,
  opts: { resource?: string; instruction?: string; current?: string } = {},
): Promise<DirAgentsGenerateResponse> {
  const res = await fetch('/api/ai-resources/agents/generate', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      scope,
      ...(opts.resource ? { resource: opts.resource } : {}),
      ...(opts.instruction ? { instruction: opts.instruction } : {}),
      ...(opts.current ? { current: opts.current } : {}),
    }),
  });
  try {
    return (await res.json()) as DirAgentsGenerateResponse;
  } catch {
    return { ok: false, code: 'DIR_AGENTS_BAD_RESPONSE', error: `HTTP ${res.status}` };
  }
}

/* ══════════ 目录 git 同步（切片 5） ══════════ */

/** 后端 `DataSourceSchedule` 的前端形状（只读展示 + 回传保存） */
export interface DirSyncSchedule {
  enabled: boolean;
  mode: 'interval' | 'at';
  intervalValue: number | null;
  intervalUnit: 'minute' | 'hour' | 'day' | null;
  at: string | null;
  repeat: 'once' | 'daily' | null;
  revision: number;
  enabledAt?: number | null;
}

export interface DirSyncLastResult {
  at: number;
  outcome: 'succeeded' | 'failed' | 'skipped';
  before?: string | null;
  after?: string | null;
  advanced?: number;
  code?: string;
  error?: string;
}

export interface DirSyncStatus {
  dir: string;
  repoRoot: string;
  branch: string | null;
  upstream: string | null;
  ahead: number;
  behind: number;
  dirty: boolean;
  syncing: boolean;
  /** 服务端已脱敏的 `remote.origin.url`；无 origin 为 null */
  remoteUrl: string | null;
  plan: { schedule: DirSyncSchedule; nextRunAt: number | null; due: boolean } | null;
  lastSync: DirSyncLastResult | null;
}

export interface DirSyncStatusResponse {
  ok: boolean;
  value?: DirSyncStatus;
  code?: string;
  error?: string;
}

/** 目录同步状态（**不 fetch**，可随面板渲染频繁调用） */
export function getDirSync(scope: string, dir: string): Promise<DirSyncStatusResponse> {
  const qs = new URLSearchParams({ scope, dir });
  return reqJson<DirSyncStatusResponse>(`/api/ai-resources/sync?${qs.toString()}`);
}

export interface DirSyncRunResponse {
  ok: boolean;
  changed?: boolean;
  advanced?: number;
  before?: string | null;
  after?: string | null;
  code?: string;
  error?: string;
  taskId?: string;
}

/** 立即同步（只 fetch + ff-only；失败时工作区不动） */
export function runDirSync(scope: string, dir: string): Promise<DirSyncRunResponse> {
  return reqJson<DirSyncRunResponse>('/api/ai-resources/sync', {
    method: 'POST',
    body: JSON.stringify({ scope, dir }),
  });
}

export interface DirBranchSwitchResponse {
  ok: boolean;
  /** 切换后的分支（= 请求的目标分支） */
  branch?: string;
  /** false = 本来就在该分支 */
  switched?: boolean;
  code?: string;
  error?: string;
  taskId?: string;
}

/**
 * 用户显式切换目录分支（**不在同步链路里**）。
 *
 * 服务端会校验：脏工作区 / 分叉 / 分支不存在 / 无 origin → 结构化拒绝且工作区不动。
 * 前端保存计划时先调它，成功后才保存 schedule（两步提交）。
 */
export function switchDirSyncBranch(scope: string, dir: string, branch: string): Promise<DirBranchSwitchResponse> {
  return reqJson<DirBranchSwitchResponse>('/api/ai-resources/sync/branch', {
    method: 'POST',
    body: JSON.stringify({ scope, dir, branch }),
  });
}

/** 保存同步计划（`schedule` 直接是 `ScheduleFormState` 转换后的后端形状） */
export function saveDirSyncSchedule(
  scope: string,
  dir: string,
  schedule: unknown,
  baseRevision?: number,
): Promise<{ ok: boolean; entry?: unknown; code?: string; error?: string }> {
  return reqJson('/api/ai-resources/sync/schedule', {
    method: 'POST',
    body: JSON.stringify({ scope, dir, schedule, ...(baseRevision !== undefined ? { baseRevision } : {}) }),
  });
}

/** 删除同步计划（目录与知识库都不动） */
export function removeDirSyncSchedule(scope: string, dir: string): Promise<{ ok: boolean; removed: boolean }> {
  return reqJson('/api/ai-resources/sync/unschedule', {
    method: 'POST',
    body: JSON.stringify({ scope, dir }),
  });
}
