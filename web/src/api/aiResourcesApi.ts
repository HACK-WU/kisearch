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
