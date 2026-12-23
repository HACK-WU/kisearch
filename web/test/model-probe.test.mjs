/**
 * model-probe.test.mjs —— 模型可用性检测纯函数（选项 / 载荷 / 结果汇总）
 *
 * 运行：cd web && node --test test/model-probe.test.mjs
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

const {
  MODEL_PROBE_DEFAULT_KEY,
  buildModelProbeOptions,
  defaultModelProbeKey,
  buildModelProbePayload,
  formatProbeElapsed,
  summarizeModelProbeResult,
  summarizeModelProbeError,
} = await vite.ssrLoadModule('/src/chat/modelProbe.ts');

after(async () => { await vite.close(); });

const LLM_DEFAULT = { baseURL: 'https://deploy.example.com/v1', model: 'qwen-deploy', apiKeySet: true };
const MODELS = [
  { id: 'm_1', model: 'deepseek-v4.1-flash', baseURL: 'https://a.example.com/v1' },
  { id: 'm_2', model: 'qwen3.8-flash', baseURL: 'https://b.example.com/v1' },
];

describe('buildModelProbeOptions · 可选模型清单', () => {
  it('界面条目在前、部署默认在后；标注当前启用与当前生效', () => {
    const opts = buildModelProbeOptions({
      models: MODELS,
      activeModelId: 'm_1',
      llmDefault: LLM_DEFAULT,
      keySetIds: ['m_1'],
      defaultAvailable: true,
    });
    assert.deepEqual(opts.map((o) => o.key), ['m_1', 'm_2', MODEL_PROBE_DEFAULT_KEY]);
    assert.equal(opts[0].label, 'deepseek-v4.1-flash（当前启用）');
    assert.equal(opts[1].label, 'qwen3.8-flash');
    assert.equal(opts[2].label, 'qwen-deploy（部署默认）');
    assert.match(opts[0].keySourceHint, /已保存的条目密钥/);
    assert.match(opts[1].keySourceHint, /沿用 config\.yaml 的部署密钥/);
    assert.match(opts[2].keySourceHint, /llm\.apiKey/);
  });

  it('未启用任何界面条目时，部署默认标注「当前生效」', () => {
    const opts = buildModelProbeOptions({ models: MODELS, activeModelId: undefined, llmDefault: LLM_DEFAULT, defaultAvailable: true });
    assert.match(opts[2].label, /部署默认 · 当前生效/);
  });

  it('无部署默认或无条目密钥且无部署密钥时的提示如实呈现', () => {
    const opts = buildModelProbeOptions({
      models: MODELS,
      llmDefault: { baseURL: 'https://deploy.example.com/v1', model: 'qwen-deploy', apiKeySet: false },
      keySetIds: [],
      defaultAvailable: true,
    });
    assert.equal(opts.length, 3);
    assert.match(opts[0].keySourceHint, /未配置 API 密钥/);
    assert.match(opts[2].keySourceHint, /未配置 llm\.apiKey/);
    assert.equal(opts[0].label, 'deepseek-v4.1-flash', '非当前启用条目不挂启用后缀');
  });

  it('同名模型挂多条时追加 host 消歧，避免下拉选错行', () => {
    const opts = buildModelProbeOptions({
      models: [
        { id: 'm_1', model: 'same-model', baseURL: 'https://a.example.com/v1' },
        { id: 'm_2', model: 'same-model', baseURL: 'https://b.example.com/v1' },
      ],
      defaultAvailable: false,
    });
    assert.match(opts[0].label, /a\.example\.com/);
    assert.match(opts[1].label, /b\.example\.com/);
    assert.notEqual(opts[0].label, opts[1].label);
  });

  it('空列表且无部署默认 → 空清单', () => {
    assert.deepEqual(buildModelProbeOptions({ models: [], defaultAvailable: false }), []);
  });
});

describe('defaultModelProbeKey · 默认选中', () => {
  const opts = buildModelProbeOptions({ models: MODELS, llmDefault: LLM_DEFAULT, defaultAvailable: true });
  it('优先当前启用条目 → 部署默认 → 第一个', () => {
    assert.equal(defaultModelProbeKey(opts, 'm_2'), 'm_2');
    assert.equal(defaultModelProbeKey(opts, undefined), MODEL_PROBE_DEFAULT_KEY);
    assert.equal(defaultModelProbeKey(opts.slice(0, 2), undefined), 'm_1');
    assert.equal(defaultModelProbeKey([], undefined), '');
  });
  it('activeModelId 指向不存在的条目时回落部署默认', () => {
    assert.equal(defaultModelProbeKey(opts, 'm_deleted'), MODEL_PROBE_DEFAULT_KEY);
  });
});

describe('buildModelProbePayload · 探测载荷（密钥不出浏览器）', () => {
  it('界面条目带 entryId 供服务端取已存密钥，且永不包含 apiKey 字段', () => {
    const opt = buildModelProbeOptions({ models: MODELS, keySetIds: ['m_1'], defaultAvailable: false })[0];
    const payload = buildModelProbePayload(opt);
    assert.deepEqual(payload, { baseURL: 'https://a.example.com/v1', model: 'deepseek-v4.1-flash', entryId: 'm_1' });
    assert.equal('apiKey' in payload, false);
  });

  it('部署默认不带 entryId（让服务端直接取 config.yaml 的 llm.apiKey）', () => {
    const opt = buildModelProbeOptions({ models: [], llmDefault: LLM_DEFAULT, defaultAvailable: true })[0];
    assert.deepEqual(buildModelProbePayload(opt), { baseURL: 'https://deploy.example.com/v1', model: 'qwen-deploy' });
  });
});

describe('结果汇总（弹窗文案 + 行内标签）', () => {
  const now = new Date(2026, 11, 23, 15, 4, 5);

  it('探测通过 → 模型可用 + 耗时格式化', () => {
    const s = summarizeModelProbeResult({ ok: true, data: { ok: true, elapsedMs: 823 } }, now);
    assert.equal(s.ok, true);
    assert.equal(s.title, '模型可用');
    assert.equal(s.badgeText, '可用');
    assert.match(s.detail, /823 ms/);
    assert.match(s.badgeTitle, /15:04:05/);

    assert.equal(formatProbeElapsed(1250), '1.25 s');
    assert.equal(formatProbeElapsed(undefined), '');
  });

  it('探测失败（200 + data.ok=false）→ 模型不可用 + 上游原因与耗时', () => {
    const s = summarizeModelProbeResult({
      ok: true,
      data: { ok: false, code: 'MODEL_CHECK_UNAUTHORIZED', error: '上游返回 401：API 密钥无效或无权限', elapsedMs: 210 },
    }, now);
    assert.equal(s.ok, false);
    assert.equal(s.title, '模型不可用');
    assert.equal(s.badgeText, '不可用');
    assert.match(s.detail, /401/);
    assert.match(s.detail, /210 ms/);
  });

  it('静态校验失败（400 fields）→ 直接拼接字段原因，不重复加字段名前缀', () => {
    const s = summarizeModelProbeResult({
      ok: false,
      code: 'MODEL_CONFIG_INVALID',
      error: '模型配置校验未通过',
      fields: [
        { field: 'apiKey', message: 'API 密钥（apiKey）不能为空' },
        { field: 'baseURL', message: '模型地址应为合法的 http(s):// URL（仅支持 OpenAI 兼容协议）' },
      ],
    }, now);
    assert.equal(s.ok, false);
    assert.equal(s.title, '配置校验未通过');
    assert.equal(s.detail, 'API 密钥（apiKey）不能为空；模型地址应为合法的 http(s):// URL（仅支持 OpenAI 兼容协议）');
    assert.equal(s.badgeText, '配置有误');
  });

  it('节流异常（429 code）→ 标题提示过于频繁，行内标「检测失败」而非误报「不可用」', () => {
    const err = Object.assign(new Error('连通性探测过于频繁，请 1 分钟后再试'), { code: 'MODEL_CHECK_THROTTLED' });
    const s = summarizeModelProbeError(err, now);
    assert.equal(s.ok, false);
    assert.equal(s.title, '检测过于频繁');
    assert.equal(s.badgeText, '检测失败');
    assert.match(s.detail, /过于频繁/);
  });

  it('普通异常（如客户端超时 / 403）→ 检测未完成并透出 message', () => {
    const s = summarizeModelProbeError(new Error('连通性检查超时（20s 未返回），请检查网络或该地址是否可达'), now);
    assert.equal(s.title, '检测未完成');
    assert.equal(s.badgeText, '检测失败');
    assert.match(s.detail, /超时/);
  });
});
