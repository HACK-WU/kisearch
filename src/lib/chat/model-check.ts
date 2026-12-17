/**
 * 模型配置保存前检查（2026-12-17 · REQ-20261217-001）。
 *
 * 两层：① 静态校验（必填 / URL / 数值 / 布尔；字段级错误）
 *       ② 连通性探测（向上游发 1 条极小 chat/completions 请求，验证地址可达 / 密钥有效 / 模型可用）
 *
 * 不写任何配置；文案**永不包含 apiKey**；不回传上游响应体（可能含任意内容）。
 */

import { resolveApiKey, type LlmConfig } from '../config.js';
import { CONTEXT_CHARS_MAX } from './prompt-config.js';

export const MODEL_CHECK_TIMEOUT_MS = 10_000;

export type ModelCheckErrorCode =
  | 'MODEL_CHECK_UNAUTHORIZED'
  | 'MODEL_CHECK_NOT_FOUND'
  | 'MODEL_CHECK_RATE_LIMITED'
  | 'MODEL_CHECK_UPSTREAM'
  | 'MODEL_CHECK_TIMEOUT'
  | 'MODEL_CHECK_NETWORK';

export interface ModelCheckFieldError {
  field: string;
  message: string;
}

export interface ModelCheckOutcome {
  ok: boolean;
  code?: ModelCheckErrorCode;
  error?: string;
  elapsedMs: number;
}

export type ModelCheckResult =
  | { ok: false; code: 'MODEL_CONFIG_INVALID'; error: string; fields: ModelCheckFieldError[] }
  | { ok: false; code: 'MODEL_CHECK_THROTTLED'; error: string }
  | { ok: true; data: ModelCheckOutcome };

export interface CheckModelConfigDeps {
  fetchFn?: typeof fetch;
  /** 未填 apiKey 时回落的既有密钥（调用方给**该条目保存后实际会用的那把**：条目既有密钥 → config.yaml 密钥） */
  effectiveLlm?: LlmConfig | undefined;
  /** `false` = 跳过节流名额（仅单测用；生产调用方不传） */
  acquireSlot?: boolean;
  timeoutMs?: number;
}

const INT_KEYS = ['contextChars', 'requestTimeoutMs', 'maxTokens', 'maxImagesPerMessage', 'maxImageBytes'] as const;
const BOOL_KEYS = ['supportsTools', 'supportsImages'] as const;

/**
 * 探测未填 apiKey 时的回落密钥：该条目既有密钥 → `config.yaml` 的 `llm.apiKey`。
 *
 * 刻意**不取「启用中条目」的密钥**：编辑非启用条目时会拿错 key（假通过/假失败），
 * 新增条目时又该用部署密钥而非启用条目的密钥。条目存的是未解析的 `${VAR}` 时返回空串，
 * 让静态校验直接报字段错，而不是偷偷用部署密钥探成功。
 */
export function resolveProbeApiKey(
  entryId: string | undefined,
  models: Array<{ id: string; apiKey?: string }> | undefined,
  deploymentLlm?: { apiKey?: string },
): string {
  if (entryId) {
    const hit = (models ?? []).find((m) => m.id === entryId);
    const raw = typeof hit?.apiKey === 'string' ? hit.apiKey.trim() : '';
    if (raw) return resolveApiKey(raw) ?? '';
  }
  return resolveApiKey(deploymentLlm?.apiKey) ?? '';
}

/** 静态校验（导出供单测；通过时 `value` 给出已解析的探测三要素） */
export function validateModelCheckInput(
  input: unknown,
  effectiveLlm?: LlmConfig,
): { ok: true; value: { baseURL: string; model: string; apiKey: string } } | { ok: false; fields: ModelCheckFieldError[] } {
  const fields: ModelCheckFieldError[] = [];
  const rec = (input !== null && typeof input === 'object' && !Array.isArray(input))
    ? (input as Record<string, unknown>)
    : {};

  const baseURL = typeof rec.baseURL === 'string' ? rec.baseURL.trim() : '';
  if (!baseURL) {
    fields.push({ field: 'baseURL', message: '模型地址（baseURL）不能为空' });
  } else {
    let valid = false;
    try {
      const u = new URL(baseURL);
      valid = u.protocol === 'http:' || u.protocol === 'https:';
    } catch {
      valid = false;
    }
    if (!valid) {
      fields.push({ field: 'baseURL', message: '模型地址应为合法的 http(s):// URL（仅支持 OpenAI 兼容协议）' });
    }
  }

  const model = typeof rec.model === 'string' ? rec.model.trim() : '';
  if (!model) fields.push({ field: 'model', message: '模型名称（model）不能为空' });

  let apiKey = typeof rec.apiKey === 'string' ? rec.apiKey.trim() : '';
  if (!apiKey) apiKey = (effectiveLlm?.apiKey ?? '').trim();
  if (!apiKey) {
    fields.push({ field: 'apiKey', message: 'API 密钥（apiKey）不能为空' });
  } else {
    const resolved = resolveApiKey(apiKey);
    if (!resolved) {
      const m = /^\$\{([A-Za-z_][A-Za-z0-9_]*)\}$/.exec(apiKey);
      fields.push({
        field: 'apiKey',
        message: m ? `环境变量 ${m[1]} 未设置（apiKey 引用了它）` : 'API 密钥无效',
      });
    } else {
      apiKey = resolved;
    }
  }

  for (const key of INT_KEYS) {
    const v = rec[key];
    if (v === undefined || v === null) continue;
    if (typeof v !== 'number' || !Number.isInteger(v) || v <= 0) {
      fields.push({ field: key, message: '应为正整数' });
    } else if (key === 'contextChars' && v > CONTEXT_CHARS_MAX) {
      // 与 PUT 落盘校验同一上界：检查放行、保存被拒会把真实字段错显示成"保存失败"
      fields.push({ field: key, message: `不得超过 ${CONTEXT_CHARS_MAX}` });
    }
  }
  if (rec.temperature !== undefined && rec.temperature !== null) {
    if (typeof rec.temperature !== 'number' || !Number.isFinite(rec.temperature)) {
      fields.push({ field: 'temperature', message: '应为数字' });
    }
  }
  for (const key of BOOL_KEYS) {
    const v = rec[key];
    if (v === undefined || v === null) continue;
    if (typeof v !== 'boolean') fields.push({ field: key, message: '应为布尔值（true / false）' });
  }

  if (fields.length > 0) return { ok: false, fields };
  return { ok: true, value: { baseURL, model, apiKey } };
}

function redact(text: string, secret: string): string {
  if (!secret) return text;
  return text.split(secret).join('***');
}

/**
 * 探测节流（同进程滑动窗口）：单次探测最长占 socket 10s，无约束时一个脚本就能把连接池打满。
 *
 * 关于 SSRF 面（审查 Q11）：本端点要求 `ops.write`（与 `PUT /api/chat/prompt-config` 同档 = 管理员），
 * 而 PUT 本身就能把任意 `baseURL` 写进全部 AI 链路、运行时同样会把密钥发往该地址 —— 探测端点
 * **没有扩大**既有攻击面，故不额外做内网/协议白名单（会误伤本机与内网自建网关这一真实使用场景）。
 * 这里只补"可被刷"这一层：限流 + 不透传上游响应体。
 */
const PROBE_WINDOW_MS = 60_000;
const PROBE_MAX_PER_WINDOW = 12;
const probeHits: number[] = [];

/** 取一个探测名额（顺带清窗口外的记录）；`false` = 已超限 */
export function acquireProbeSlot(now = Date.now()): boolean {
  while (probeHits.length > 0 && now - probeHits[0] > PROBE_WINDOW_MS) probeHits.shift();
  if (probeHits.length >= PROBE_MAX_PER_WINDOW) return false;
  probeHits.push(now);
  return true;
}

/** 仅供测试复位节流窗口 */
export function resetProbeThrottle(): void {
  probeHits.length = 0;
}

/**
 * 静态校验 → 探活。静态不通过返回 `{ ok:false, fields }`（由 HTTP 层转 400）；
 * 探活结果一律 `{ ok:true, data:{ ok, code?, error?, elapsedMs } }`（探活失败是"结果"不是"请求错误"）。
 */
export async function checkModelConfig(input: unknown, deps: CheckModelConfigDeps = {}): Promise<ModelCheckResult> {
  const validation = validateModelCheckInput(input, deps.effectiveLlm);
  if (!validation.ok) {
    return { ok: false, code: 'MODEL_CONFIG_INVALID', error: '模型配置校验未通过', fields: validation.fields };
  }
  if (deps.acquireSlot !== false && !acquireProbeSlot()) {
    return { ok: false, code: 'MODEL_CHECK_THROTTLED', error: '连通性探测过于频繁，请 1 分钟后再试' };
  }
  const { baseURL, model, apiKey } = validation.value;
  const fetchFn = deps.fetchFn ?? fetch;
  const timeoutMs = deps.timeoutMs ?? MODEL_CHECK_TIMEOUT_MS;
  const url = `${baseURL.replace(/\/+$/, '')}/chat/completions`;
  const t0 = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    // 探测请求不带 max_tokens（部分推理模型对它的合法取值限制严格，设小会 400）；
    // 只有 1 条 "ping" 消息，正常应答仅几个 token。
    const res = await fetchFn(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({ model, messages: [{ role: 'user', content: 'ping' }], stream: false }),
      signal: controller.signal,
    });
    const elapsedMs = Date.now() - t0;
    if (res.ok) return { ok: true, data: { ok: true, elapsedMs } };
    const status = res.status;
    const code: ModelCheckErrorCode = status === 401 || status === 403
      ? 'MODEL_CHECK_UNAUTHORIZED'
      : status === 404
        ? 'MODEL_CHECK_NOT_FOUND'
        : status === 429
          ? 'MODEL_CHECK_RATE_LIMITED'
          : 'MODEL_CHECK_UPSTREAM';
    const error = status === 401 || status === 403
      ? `上游返回 ${status}：API 密钥无效或无权限`
      : status === 404
        ? '上游返回 404：模型不存在或地址路径不对（请检查 baseURL 与 model）'
        : status === 429
          ? '上游返回 429：请求过于频繁或额度不足'
          : `上游返回 ${status}：连通性检查未通过`;
    return { ok: true, data: { ok: false, code, error, elapsedMs } };
  } catch (err) {
    const elapsedMs = Date.now() - t0;
    if (controller.signal.aborted || (err as { name?: string } | undefined)?.name === 'AbortError') {
      return {
        ok: true,
        data: {
          ok: false,
          code: 'MODEL_CHECK_TIMEOUT',
          error: `连通性检查超时（超过 ${Math.round(timeoutMs / 1000)} 秒）`,
          elapsedMs,
        },
      };
    }
    const causeCode = (err as { cause?: { code?: string } } | undefined)?.cause?.code;
    const detail = causeCode ?? redact(String((err as Error | undefined)?.message ?? ''), apiKey) ?? '';
    return {
      ok: true,
      data: {
        ok: false,
        code: 'MODEL_CHECK_NETWORK',
        error: `无法连接模型地址${detail ? `：${detail}` : ''}`,
        elapsedMs,
      },
    };
  } finally {
    clearTimeout(timer);
  }
}
