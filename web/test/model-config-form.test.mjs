/**
 * model-config-form.test.mjs —— 模型配置抽屉表单纯函数（2026-12-17 · REQ-20261217-001）
 *
 * 运行：cd web && node --test test/model-config-form.test.mjs
 */
import assert from 'node:assert/strict';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';

const webRoot = fileURLToPath(new URL('..', import.meta.url));
const vite = await createServer({
  configFile: path.join(webRoot, 'vite.config.ts'),
  root: webRoot,
  server: { middlewareMode: true },
  appType: 'custom',
  logLevel: 'silent',
});

const { EMPTY_MODEL_FORM, buildModelForm, modelFormFromEntry } = await vite.ssrLoadModule('/src/chat/modelConfigForm.ts');

after(async () => { await vite.close(); });

describe('modelConfigForm · 模型配置表单纯函数', () => {
  it('空表单 → 必填字段错误（模型ID / 模型地址），不产出 entry', () => {
    const built = buildModelForm(EMPTY_MODEL_FORM);
    assert.ok(built.fields.model, '模型ID 必填');
    assert.ok(built.fields.baseURL, '模型地址必填');
    assert.equal(built.entry, undefined);
  });

  it('合法必填 → entry 含 model / baseURL；apiKey 留空不写进 entry', () => {
    const built = buildModelForm({ ...EMPTY_MODEL_FORM, model: ' deepseek-chat ', baseURL: ' https://h/v1 ' });
    assert.deepEqual(built.fields, {});
    assert.equal(built.entry.model, 'deepseek-chat');
    assert.equal(built.entry.baseURL, 'https://h/v1');
    assert.equal('apiKey' in built.entry, false);
    assert.equal('apiKey' in built.checkPayload, false, 'apiKey 留空由服务端回落既有生效密钥');
  });

  it('roundtrip：modelFormFromEntry → buildModelForm 还原全部字段（apiKey 永不回填）', () => {
    const entry = {
      id: 'm1',
      model: 'ov-model',
      baseURL: 'https://ov.example/v1',
      apiKey: 'sk-should-never-come-back',
      contextChars: 500000,
      requestTimeoutMs: 60000,
      maxTokens: 4096,
      temperature: 0.7,
      supportsTools: false,
      supportsImages: true,
      maxImagesPerMessage: 2,
      maxImageBytes: 1048576,
    };
    const form = modelFormFromEntry(entry);
    assert.equal(form.apiKey, '', 'apiKey 永不回填');
    const built = buildModelForm(form);
    const { id: _id, apiKey: _drop, ...expected } = entry;
    assert.deepEqual(built.fields, {});
    assert.deepEqual(built.entry, expected);
  });

  it('填了新 apiKey → 进 entry 与检查载荷', () => {
    const form = { ...EMPTY_MODEL_FORM, model: 'm', baseURL: 'https://h/v1', apiKey: ' ${KI_LLM_KEY} ' };
    const built = buildModelForm(form);
    assert.deepEqual(built.fields, {});
    assert.equal(built.entry.apiKey, '${KI_LLM_KEY}');
    assert.equal(built.checkPayload.apiKey, '${KI_LLM_KEY}');
  });

  it('contextChars 按 K → 字符换算；maxImageBytes 按 MB → 字节换算', () => {
    const form = { ...EMPTY_MODEL_FORM, model: 'm', baseURL: 'https://h/v1', contextChars: '1000', maxImageBytes: '4' };
    const built = buildModelForm(form);
    assert.equal(built.entry.contextChars, 1000000);
    assert.equal(built.checkPayload.contextChars, 1000000);
    assert.equal(built.entry.maxImageBytes, 4 * 1024 * 1024);
  });

  it('本地非法输入 → 字段错误', () => {
    const form = {
      ...EMPTY_MODEL_FORM,
      model: 'm',
      baseURL: 'https://h/v1',
      contextChars: 'abc',
      requestTimeoutMs: '-1',
      maxTokens: '1.5',
      temperature: 'hot',
      maxImagesPerMessage: '0',
      maxImageBytes: 'x',
    };
    const built = buildModelForm(form);
    for (const key of ['contextChars', 'requestTimeoutMs', 'maxTokens', 'temperature', 'maxImagesPerMessage', 'maxImageBytes']) {
      assert.ok(built.fields[key], `应报 ${key}`);
    }
    assert.equal(built.entry, undefined);
  });

  it('supportsTools / supportsImages 为空时不写进 entry；true/false 写成布尔', () => {
    const none = buildModelForm({ ...EMPTY_MODEL_FORM, model: 'm', baseURL: 'https://h/v1' });
    assert.equal('supportsTools' in none.entry, false);
    const on = buildModelForm({ ...EMPTY_MODEL_FORM, model: 'm', baseURL: 'https://h/v1', supportsTools: 'false', supportsImages: 'true' });
    assert.equal(on.entry.supportsTools, false);
    assert.equal(on.entry.supportsImages, true);
    assert.equal(on.checkPayload.supportsTools, false);
    assert.equal(on.checkPayload.supportsImages, true);
  });
});
