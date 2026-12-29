/**
 * sessionMemoryApi.ts —— 会话记忆的数据层（前端只读/写 `/api/session-memory*`）
 *
 * 后端真源：`src/lib/session-memory/http.ts`（REQ-20261228-001 · R10）
 *   GET    /api/session-memory/prompts                三步模板（含 revision / custom / history）
 *   PUT    /api/session-memory/prompts/:step          { revision, change }（CAS；change = 完整模板 / null / { restore }）
 *   POST   /api/session-memory/prompts/:step/preview  { values, draft? } → { system, user }（**不发送模型请求**）
 *   GET    /api/session-memory/consent?scope=         库级开关现值（consent | null）+ cwd
 *   PUT    /api/session-memory/consent                { scope, retain, model, organize, project? }
 *   DELETE /api/session-memory/consent                { scope }（撤销授权，consent: null）
 *   GET    /api/session-memory?scope=                 概览（consent + counts）
 *
 * 写门禁：提示词 PUT 用管理员写权限 `ops.write`（与其它全局 AI 配置一致）；库级 consent 用
 * `knowledge.write`。前端按对应能力做体验层禁用，真正的 403 兜底在后端。
 *
 * 错误统一抛 `SessionMemoryApiError`（保留 code，页面按 PROMPT_CONFLICT / INVALID_TEMPLATE /
 * SESSION_CWD_UNMAPPED / VIEW_NOT_WRITABLE / TOKEN_READONLY / USER_READONLY 分支）。
 */

import { notifyUnauthorized } from '@/lib/authEvents';
import { STEP_META, STEP_ORDER, type PromptView, type PromptViews, type StepKey } from '@/lib/sessionPrompts';
import type { ConsentFlags, ConsentGrant, SessionCounts } from '@/lib/sessionConsent';

const BASE = '/api/session-memory';
const PROMPTS_BASE = `${BASE}/prompts`;
const CONSENT_BASE = `${BASE}/consent`;
const SETTINGS_BASE = `${BASE}/settings`;


export class SessionMemoryApiError extends Error {
  readonly code?: string;
  readonly status: number;
  constructor(message: string, status: number, code?: string) {
    super(message);
    this.name = 'SessionMemoryApiError';
    this.status = status;
    this.code = code;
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
      throw new SessionMemoryApiError('连接不上服务（可能正在重启或网络中断），请稍后重试', 0);
    }
    throw new SessionMemoryApiError((err as Error)?.message || '请求失败', 0);
  }
  let payload: Record<string, unknown> = {};
  try {
    payload = ((await res.json()) ?? {}) as Record<string, unknown>;
  } catch {
    if (res.ok) {
      throw new SessionMemoryApiError(`服务返回了非 JSON 响应（HTTP ${res.status}）`, res.status, 'BAD_RESPONSE');
    }
  }
  if (res.status === 401) {
    // 会话失效统一通知 AuthProvider（与 httpApi / chatApi 同口径），否则页面只显示「读取失败」不跳登录
    notifyUnauthorized('api');
  }
  if (!res.ok || payload.ok === false) {
    throw new SessionMemoryApiError(
      String(payload.error ?? `HTTP ${res.status}`),
      res.status,
      typeof payload.code === 'string' ? payload.code : undefined,
    );
  }
  return payload as T;
}

/** 后端返回的模板做一次防御性归一（数组字段缺失会让整页崩，宁可在这里抛可读错误） */
function normalizeView(raw: unknown, step: StepKey): PromptView {
  const v = (raw ?? {}) as Partial<PromptView>;
  if (!Array.isArray(v.vars) || typeof v.prompt !== 'string' || typeof v.text !== 'string') {
    throw new SessionMemoryApiError(`服务返回的「${STEP_META[step].title}」模板不完整`, 500, 'BAD_RESPONSE');
  }
  return {
    vars: v.vars.map((x) => String(x)),
    prompt: v.prompt,
    schema: typeof v.schema === 'string' ? v.schema : '',
    revision: typeof v.revision === 'number' ? v.revision : 0,
    custom: typeof v.custom === 'string' ? v.custom : null,
    history: Array.isArray(v.history)
      ? v.history.map((h) => ({
          revision: Number((h as { revision?: unknown }).revision ?? 0),
          text: String((h as { text?: unknown }).text ?? ''),
          at: Number((h as { at?: unknown }).at ?? 0),
        }))
      : [],
    text: v.text,
  };
}

/** 拉取三步模板（全局一份，不随 scope 变化） */
export async function fetchSessionPrompts(): Promise<PromptViews> {
  const body = await req<{ ok: true; steps: Record<string, unknown> }>(PROMPTS_BASE);
  const steps = body.steps ?? {};
  const out = {} as PromptViews;
  for (const key of STEP_ORDER) {
    if (!Object.hasOwn(steps, key)) {
      throw new SessionMemoryApiError(`服务未返回「${STEP_META[key].title}」模板`, 500, 'BAD_RESPONSE');
    }
    out[key] = normalizeView(steps[key], key);
  }
  return out;
}

export interface SavePromptResult {
  step: StepKey;
  prompt: PromptView;
}

/**
 * 保存 / 恢复默认 / 回退版本。
 * `change`：完整模板字符串；`null` = 恢复内置默认；`{ restore: 版本号 }` = 回退到历史版本。
 * `revision` 是 CAS 闸门：不匹配时后端返回 409 PROMPT_CONFLICT，页面必须重新拉取而不是重试覆盖。
 */
export async function saveSessionPrompt(
  step: StepKey,
  revision: number,
  change: string | null | { restore: number },
): Promise<SavePromptResult> {
  const body = await req<{ ok: true; step: StepKey; prompt: unknown }>(`${PROMPTS_BASE}/${step}`, {
    method: 'PUT',
    body: JSON.stringify({ revision, change }),
  });
  return { step: body.step ?? step, prompt: normalizeView(body.prompt, step) };
}

export interface PreviewPromptResult {
  step: StepKey;
  revision: number;
  system: string;
  user: string;
}

/** 组装预览：服务端拼 system + user，**不发送模型请求**；`draft` 传草稿可预览未保存版本 */
export async function previewSessionPrompt(
  step: StepKey,
  values: unknown[],
  draft?: string,
): Promise<PreviewPromptResult> {
  const body = await req<{ ok: true; step: StepKey; revision: number; system: string; user: string }>(
    `${PROMPTS_BASE}/${step}/preview`,
    {
      method: 'POST',
      body: JSON.stringify(draft === undefined ? { values } : { values, draft }),
    },
  );
  return {
    step: body.step ?? step,
    revision: typeof body.revision === 'number' ? body.revision : 0,
    system: String(body.system ?? ''),
    user: String(body.user ?? ''),
  };
}

// ── 库级开关（consent）与概览 ─────────────────────────────

function normalizeConsent(raw: unknown): ConsentGrant | null {
  if (!raw || typeof raw !== 'object') return null;
  const c = raw as Record<string, unknown>;
  return {
    retain: c.retain === true,
    model: c.model === true,
    organize: c.organize === true,
    project: typeof c.project === 'string' ? c.project : null,
  };
}

function num(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : 0;
}

function normalizeCounts(raw: unknown): SessionCounts {
  const c = (raw ?? {}) as Record<string, unknown>;
  return {
    threads: num(c.threads),
    memories: num(c.memories),
    review: num(c.review),
    expiringSoon: num(c.expiringSoon),
    unresolved: num(c.unresolved),
  };
}

export interface SessionConsentResult {
  scope: string;
  /** 该库绑定的代码目录（未配置映射时接口直接 409 SESSION_CWD_UNMAPPED，走不到这里） */
  cwd: string;
  consent: ConsentGrant | null;
}

export interface SessionOverviewResult extends SessionConsentResult {
  counts: SessionCounts;
}

function normalizeConsentResult(body: Record<string, unknown>, scope: string): SessionConsentResult {
  return {
    scope: typeof body.scope === 'string' ? body.scope : scope,
    cwd: typeof body.cwd === 'string' ? body.cwd : '',
    consent: normalizeConsent(body.consent),
  };
}

/** 当前库的开关现值（视图 scope 会被后端 403 VIEW_NOT_WRITABLE，前端应先判视图、不发请求） */
export async function fetchSessionConsent(scope: string): Promise<SessionConsentResult> {
  const params = new URLSearchParams({ scope });
  const body = await req<Record<string, unknown>>(`${CONSENT_BASE}?${params.toString()}`);
  return normalizeConsentResult(body, scope);
}

/**
 * 开启 / 调整开关。`project` 只在 `model=true` 的两档传（其余档位不注入项目简介，
 * 传了反而会覆盖掉后端现值）。
 * 后端会清空该库当前会话记录（档位或目录变化时），UI 必须先二次确认。
 */
export async function saveSessionConsent(
  scope: string,
  flags: ConsentFlags,
  project?: string,
): Promise<SessionConsentResult> {
  const body = await req<Record<string, unknown>>(CONSENT_BASE, {
    method: 'PUT',
    body: JSON.stringify({ scope, ...flags, ...(project === undefined ? {} : { project }) }),
  });
  return normalizeConsentResult(body, scope);
}

/** 关闭（撤销授权）：立即停止注入 / 记录 / 整理并清空会话记录，已有自动记忆保留 */
export async function deleteSessionConsent(scope: string): Promise<SessionConsentResult> {
  const body = await req<Record<string, unknown>>(CONSENT_BASE, {
    method: 'DELETE',
    body: JSON.stringify({ scope }),
  });
  return normalizeConsentResult(body, scope);
}

/** 本库现状：开关现值 + 五项计数（会话 / 自动记忆 / 待确认 / 48h 内到期 / 关联待处理） */
export async function fetchSessionOverview(scope: string): Promise<SessionOverviewResult> {
  const params = new URLSearchParams({ scope });
  const body = await req<Record<string, unknown>>(`${BASE}?${params.toString()}`);
  return { ...normalizeConsentResult(body, scope), counts: normalizeCounts(body.counts) };
}

export interface PromptTrial {
  valid: boolean;
  effect: string;
  elapsed: number;
  tokens: number | null;
  output?: unknown;
  errors?: string[];
}
export interface SessionSettingsView {
  corrupt: boolean;
  canWrite: boolean;
  revision: number;
  organizeTimeoutMs: number;
  limits: {
    organizeTimeoutMinMs: number;
    organizeTimeoutMaxMs: number;
    organizeTimeoutDefaultMs: number;
  };
}

function normalizeSettings(raw: unknown): SessionSettingsView {
  const s = (raw ?? {}) as Record<string, unknown>;
  const l = (s.limits ?? {}) as Record<string, unknown>;
  const min = Number(l.organizeTimeoutMinMs);
  const max = Number(l.organizeTimeoutMaxMs);
  const fallback = Number(l.organizeTimeoutDefaultMs);
  if (![s.revision, s.organizeTimeoutMs, l.organizeTimeoutMinMs, l.organizeTimeoutMaxMs,
    l.organizeTimeoutDefaultMs].every(Number.isSafeInteger) || Number(s.revision) < 0 ||
    min <= 0 || fallback < min || fallback > max || Number(s.organizeTimeoutMs) < min || Number(s.organizeTimeoutMs) > max) {
    throw new SessionMemoryApiError('服务返回的会话记忆运行参数不完整', 500, 'BAD_RESPONSE');
  }
  return {
    revision: Number(s.revision), organizeTimeoutMs: Number(s.organizeTimeoutMs),
    canWrite: s.canWrite === true, corrupt: s.corrupt === true,
    limits: { organizeTimeoutMinMs: min, organizeTimeoutMaxMs: max, organizeTimeoutDefaultMs: fallback },
  };
}

/** 全局运行参数（不依赖 scope 或目录映射） */
export async function fetchSessionSettings(): Promise<SessionSettingsView> {
  const body = await req<{ ok: true; settings: unknown }>(SETTINGS_BASE);
  return normalizeSettings(body.settings);
}

export async function saveSessionSettings(
  revision: number,
  organizeTimeoutMs: number,
  repair = false,
): Promise<SessionSettingsView> {
  const body = await req<{ ok: true; settings: unknown }>(SETTINGS_BASE, {
    method: 'PUT',
    body: JSON.stringify({ revision, organizeTimeoutMs, repair }),
  });
  return normalizeSettings(body.settings);
}

export async function trialSessionPrompt(step: StepKey, values: unknown[], draft: string) {
  return (await req<{result: PromptTrial}>(`${PROMPTS_BASE}/${step}/trial`, {
    method:'POST', body:JSON.stringify({values,draft}),
  })).result;
}
