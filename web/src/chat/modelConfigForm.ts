/**
 * 模型配置抽屉表单的纯函数（2026-12-17 · REQ-20261217-001）。
 *
 * `shared.models[]` 条目 ↔ 表单字符串互转；构建「检查载荷」与「条目字段」。
 * 抽成纯函数是为了可单测锁定（同 `promptConfigClone` 的思路）。
 *
 * 约定：模型ID（`model`）与 `baseURL` 必填；`apiKey` 永不回填（GET 脱敏），留空 = 沿用既有密钥。
 */

import type { SharedModelEntry } from '@/api/chatContract';
import { contextLimitToKText, parseContextLimitK } from '@/lib/contextUsage';

export interface ModelFormState {
  /** 模型ID（= API 的 model 字段；列表显示名与它一致） */
  model: string;
  baseURL: string;
  apiKey: string;
  /** K 单位（与「上下文窗口」同口径） */
  contextChars: string;
  requestTimeoutMs: string;
  maxTokens: string;
  temperature: string;
  /** '' = 跟随默认（不写该字段） */
  supportsTools: '' | 'true' | 'false';
  supportsImages: '' | 'true' | 'false';
  maxImagesPerMessage: string;
  /** MB 单位（落盘换算成字节） */
  maxImageBytes: string;
}

export const EMPTY_MODEL_FORM: ModelFormState = {
  model: '',
  baseURL: '',
  apiKey: '',
  contextChars: '',
  requestTimeoutMs: '',
  maxTokens: '',
  temperature: '',
  supportsTools: '',
  supportsImages: '',
  maxImagesPerMessage: '',
  maxImageBytes: '',
};

const bytesToMbText = (bytes: number | undefined): string => {
  if (bytes === undefined) return '';
  return String(Math.round((bytes / (1024 * 1024)) * 100) / 100);
};

/** 模型条目 → 表单初值（apiKey 永不回填） */
export function modelFormFromEntry(entry?: SharedModelEntry | null): ModelFormState {
  if (!entry) return { ...EMPTY_MODEL_FORM };
  return {
    model: entry.model,
    baseURL: entry.baseURL,
    apiKey: '',
    contextChars: entry.contextChars !== undefined ? contextLimitToKText(entry.contextChars) : '',
    requestTimeoutMs: entry.requestTimeoutMs !== undefined ? String(entry.requestTimeoutMs) : '',
    maxTokens: entry.maxTokens !== undefined ? String(entry.maxTokens) : '',
    temperature: entry.temperature !== undefined ? String(entry.temperature) : '',
    supportsTools: entry.supportsTools === undefined ? '' : entry.supportsTools ? 'true' : 'false',
    supportsImages: entry.supportsImages === undefined ? '' : entry.supportsImages ? 'true' : 'false',
    maxImagesPerMessage: entry.maxImagesPerMessage !== undefined ? String(entry.maxImagesPerMessage) : '',
    maxImageBytes: bytesToMbText(entry.maxImageBytes),
  };
}

export interface BuiltModelForm {
  /** 字段级错误（空对象 = 本地校验通过） */
  fields: Record<string, string>;
  /** 条目字段（不含 id —— 由调用方生成或沿用） */
  entry?: Omit<SharedModelEntry, 'id'>;
  /** 送 `/api/ai-resources/model/check` 的载荷 */
  checkPayload: Record<string, unknown>;
}

function parsePositiveIntText(text: string): number | null {
  const t = text.trim();
  if (!/^\d+$/.test(t)) return null;
  const n = Number(t);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

/** 表单 → 条目字段 + 检查载荷（本地静态解析；服务端会再校验一次） */
export function buildModelForm(form: ModelFormState): BuiltModelForm {
  const fields: Record<string, string> = {};
  const entry: Omit<SharedModelEntry, 'id'> = { model: '', baseURL: '' };
  const checkPayload: Record<string, unknown> = {};

  const model = form.model.trim();
  const baseURL = form.baseURL.trim();
  const apiKey = form.apiKey.trim();
  if (!model) fields.model = '模型ID不能为空';
  if (!baseURL) fields.baseURL = '模型地址不能为空';
  entry.model = model;
  entry.baseURL = baseURL;
  checkPayload.model = model;
  checkPayload.baseURL = baseURL;
  if (apiKey) {
    entry.apiKey = apiKey;
    checkPayload.apiKey = apiKey;
  }

  const intField = (
    key: 'requestTimeoutMs' | 'maxTokens' | 'maxImagesPerMessage',
    text: string,
  ): void => {
    if (text.trim() === '') return;
    const n = parsePositiveIntText(text);
    if (n === null) {
      fields[key] = '应为正整数';
      return;
    }
    entry[key] = n;
    checkPayload[key] = n;
  };
  intField('requestTimeoutMs', form.requestTimeoutMs);
  intField('maxTokens', form.maxTokens);
  intField('maxImagesPerMessage', form.maxImagesPerMessage);

  if (form.temperature.trim() !== '') {
    const n = Number(form.temperature);
    if (!Number.isFinite(n)) fields.temperature = '应为数字';
    else {
      entry.temperature = n;
      checkPayload.temperature = n;
    }
  }

  if (form.maxImageBytes.trim() !== '') {
    const mb = Number(form.maxImageBytes);
    if (!Number.isFinite(mb) || mb <= 0) {
      fields.maxImageBytes = '应为正数（MB）';
    } else {
      const bytes = Math.round(mb * 1024 * 1024);
      if (bytes <= 0) fields.maxImageBytes = '应为正数（MB）';
      else {
        entry.maxImageBytes = bytes;
        checkPayload.maxImageBytes = bytes;
      }
    }
  }

  if (form.supportsTools !== '') {
    const v = form.supportsTools === 'true';
    entry.supportsTools = v;
    checkPayload.supportsTools = v;
  }
  if (form.supportsImages !== '') {
    const v = form.supportsImages === 'true';
    entry.supportsImages = v;
    checkPayload.supportsImages = v;
  }

  if (form.contextChars.trim() !== '') {
    const chars = parseContextLimitK(form.contextChars);
    if (chars === null) fields.contextChars = '请输入正数（K），如 500、1000';
    else {
      entry.contextChars = chars;
      checkPayload.contextChars = chars;
    }
  }

  const hasErrors = Object.keys(fields).length > 0;
  return { fields, ...(hasErrors ? {} : { entry }), checkPayload };
}
