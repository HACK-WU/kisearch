/**
 * 模型可用性检测（列表「检测」弹窗）的纯函数。
 *
 * 复用保存前检查的探测端点 `POST /api/ai-resources/model/check`（`checkModelConfig`）：
 *  - 界面条目：传 `baseURL` / `model` / `entryId`，**不传 apiKey 明文**（前端也拿不到），
 *    服务端按 `entryId` 取该条已存密钥、缺省回落 `config.yaml` 的 `llm.apiKey`。
 *  - 部署默认：只传 `baseURL` / `model`（不传 `entryId`），服务端直接用 `config.yaml` 的 `llm.apiKey`。
 * 不写任何配置、不影响启用态。
 */

import type { LlmConfigView, SharedModelEntry } from '@/api/chatContract';
import type { ModelCheckResponse } from '@/api/aiResourcesApi';

/** 部署默认模型在检测下拉框里的 key（条目 id 以 `m_` 开头，不会撞） */
export const MODEL_PROBE_DEFAULT_KEY = '__deploy_default__';

export interface ModelProbeOption {
  /** 界面条目的 `id`，或 `MODEL_PROBE_DEFAULT_KEY` */
  key: string;
  /** 下拉显示文案（模型名 + 当前启用 / 部署默认标记；重名时附 host 消歧） */
  label: string;
  /** 上游 `model` 字段 */
  model: string;
  baseURL: string;
  isDefault: boolean;
  /** 密钥来源说明（只描述来源，永不含密钥值） */
  keySourceHint: string;
}

export interface ModelProbeSummary {
  /** 是否确认模型可用（静态校验失败 / 限流 / 请求异常均为 false） */
  ok: boolean;
  /** 弹窗结果卡标题 */
  title: string;
  /** 弹窗结果详情（含失败原因、耗时或字段错误） */
  detail: string;
  elapsedMs?: number;
  /** 列表行内结果小标签文案 */
  badgeText: string;
  /** 列表行内结果小标签悬停提示（含检测时间与结论） */
  badgeTitle: string;
}

function hostOf(raw: string): string {
  if (!raw) return '';
  try {
    return new URL(raw).host || raw;
  } catch {
    return raw;
  }
}

function clockText(now: Date): string {
  const pad = (n: number): string => String(n).padStart(2, '0');
  return `${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`;
}

/** 构建检测弹窗的可选模型清单（顺序与列表一致：界面条目在前、部署默认在后） */
export function buildModelProbeOptions(input: {
  models: readonly SharedModelEntry[];
  activeModelId?: string;
  llmDefault?: LlmConfigView;
  keySetIds?: readonly string[];
  defaultAvailable?: boolean;
}): ModelProbeOption[] {
  const { models, activeModelId, llmDefault, keySetIds = [] } = input;
  const defaultAvailable = input.defaultAvailable
    ?? (!!llmDefault && !!(llmDefault.baseURL || llmDefault.model || llmDefault.apiKeySet));

  const raw = [
    ...models.map((m) => ({
      key: m.id,
      model: m.model,
      baseURL: m.baseURL,
      isDefault: false,
      mark: activeModelId === m.id ? '（当前启用）' : '',
      keySourceHint: keySetIds.includes(m.id)
        ? '使用已保存的条目密钥（由服务端读取，不回传浏览器）'
        : llmDefault?.apiKeySet
          ? '未单独设置密钥，沿用 config.yaml 的部署密钥'
          : '未配置 API 密钥（条目与 config.yaml 均未设置）',
    })),
    ...(defaultAvailable && llmDefault
      ? [{
        key: MODEL_PROBE_DEFAULT_KEY,
        model: llmDefault.model ?? '',
        baseURL: llmDefault.baseURL ?? '',
        isDefault: true,
        mark: activeModelId === undefined ? '（部署默认 · 当前生效）' : '（部署默认）',
        keySourceHint: llmDefault.apiKeySet
          ? '使用 config.yaml 的 llm.apiKey'
          : 'config.yaml 未配置 llm.apiKey',
      }]
      : []),
  ];

  // 同一个 model 名挂了多条（不同地址 / 密钥）时，下拉只靠模型名分不清，补 host 消歧
  const nameCounts = new Map<string, number>();
  for (const item of raw) nameCounts.set(item.model, (nameCounts.get(item.model) ?? 0) + 1);

  return raw.map((item) => ({
    key: item.key,
    model: item.model,
    baseURL: item.baseURL,
    isDefault: item.isDefault,
    keySourceHint: item.keySourceHint,
    label: `${item.model || '未配置 model'}${item.mark}${(nameCounts.get(item.model) ?? 0) > 1 ? ` · ${hostOf(item.baseURL) || '无地址'}` : ''}`,
  }));
}

/** 默认选中项：当前启用条目 → 部署默认 → 列表第一个；无可选项返回空串 */
export function defaultModelProbeKey(options: readonly ModelProbeOption[], activeModelId?: string): string {
  if (activeModelId && options.some((o) => o.key === activeModelId)) return activeModelId;
  const def = options.find((o) => o.isDefault);
  if (def) return def.key;
  return options[0]?.key ?? '';
}

/**
 * 组装送 `/api/ai-resources/model/check` 的载荷。
 * 刻意不带 `apiKey`：明文密钥不在浏览器，由服务端按 `entryId` / 部署配置解析。
 */
export function buildModelProbePayload(option: ModelProbeOption): Record<string, unknown> {
  return option.isDefault
    ? { baseURL: option.baseURL, model: option.model }
    : { baseURL: option.baseURL, model: option.model, entryId: option.key };
}

export function formatProbeElapsed(ms: number | undefined): string {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) return '';
  return ms < 1000 ? `${Math.round(ms)} ms` : `${(ms / 1000).toFixed(2)} s`;
}

/** 把 `checkModelConfig` 的正常响应汇总成弹窗结果与行内标签 */
export function summarizeModelProbeResult(res: ModelCheckResponse, now: Date = new Date()): ModelProbeSummary {
  const at = clockText(now);
  if (res.ok && res.data) {
    const elapsed = formatProbeElapsed(res.data.elapsedMs);
    const elapsedSuffix = elapsed ? `（耗时 ${elapsed}）` : '';
    if (res.data.ok) {
      return {
        ok: true,
        title: '模型可用',
        detail: `地址可达、密钥有效，模型正常应答${elapsedSuffix}。`,
        ...(res.data.elapsedMs !== undefined ? { elapsedMs: res.data.elapsedMs } : {}),
        badgeText: '可用',
        badgeTitle: `检测时间 ${at}：模型可用${elapsed ? `（${elapsed}）` : ''}`,
      };
    }
    const reason = res.data.error || '连通性检查未通过';
    return {
      ok: false,
      title: '模型不可用',
      detail: `${reason}${elapsedSuffix}`,
      ...(res.data.elapsedMs !== undefined ? { elapsedMs: res.data.elapsedMs } : {}),
      badgeText: '不可用',
      badgeTitle: `检测时间 ${at}：${reason}`,
    };
  }

  // HTTP 400 静态校验失败（`checkModelConfig` 不抛、返回 `{ ok:false, fields }`）：
  // 服务端 fields.message 已含字段名（如「API 密钥（apiKey）不能为空」），直接拼接不重复加前缀
  const fieldMsgs = (res.fields ?? []).map((f) => f.message).filter(Boolean);
  const detail = fieldMsgs.length > 0 ? fieldMsgs.join('；') : (res.error || '模型配置校验未通过');
  return {
    ok: false,
    title: '配置校验未通过',
    detail,
    badgeText: '配置有误',
    badgeTitle: `检测时间 ${at}：${detail}`,
  };
}

/** 把抛出的异常（429 节流 / 403 无权限 / 20s 客户端超时 / 网络错误）汇总成结果 */
export function summarizeModelProbeError(err: unknown, now: Date = new Date()): ModelProbeSummary {
  const at = clockText(now);
  const code = (err as { code?: string } | undefined)?.code;
  const msg = err instanceof Error ? err.message : '检测请求失败';
  const throttled = code === 'MODEL_CHECK_THROTTLED';
  return {
    ok: false,
    title: throttled ? '检测过于频繁' : '检测未完成',
    detail: msg,
    badgeText: '检测失败',
    badgeTitle: `检测时间 ${at}：${msg}`,
  };
}
