/**
 * model-check.test.ts —— 模型配置保存前检查（静态校验 + 连通性探测，2026-12-17 · REQ-20261217-001）
 *
 * 运行：npx jiti test/chat/model-check.test.ts
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { checkModelConfig, resetProbeThrottle, resolveProbeApiKey, validateModelCheckInput } from '../../src/lib/chat/model-check.js';

const GOOD = { baseURL: 'https://h.example/v1', model: 'm', apiKey: 'sk-abc' };

describe('validateModelCheckInput · 静态校验', () => {
  it('合法输入通过', () => {
    const v = validateModelCheckInput({ ...GOOD, maxTokens: 100, temperature: 0.5, supportsImages: true });
    assert.equal(v.ok, true);
    if (v.ok) assert.equal(v.value.apiKey, 'sk-abc');
  });

  it('缺 baseURL / 非法 URL → 字段错误（仅支持 http(s)）', () => {
    for (const baseURL of ['', 'ftp://h/v1', 'not-a-url']) {
      const v = validateModelCheckInput({ ...GOOD, baseURL });
      assert.equal(v.ok, false);
      if (!v.ok) assert.ok(v.fields.some((f) => f.field === 'baseURL'), `baseURL=${baseURL}`);
    }
  });

  it('缺 model；缺 apiKey（且无既有生效密钥）→ 字段错误', () => {
    const v = validateModelCheckInput({ baseURL: GOOD.baseURL, model: '  ', apiKey: '' });
    assert.equal(v.ok, false);
    if (!v.ok) {
      assert.ok(v.fields.some((f) => f.field === 'model'));
      assert.ok(v.fields.some((f) => f.field === 'apiKey'));
    }
  });

  it('apiKey 留空 → 回落既有生效密钥', () => {
    const v = validateModelCheckInput(
      { baseURL: GOOD.baseURL, model: 'm' },
      { baseURL: 'https://old/v1', model: 'old', apiKey: 'sk-existing' },
    );
    assert.equal(v.ok, true);
    if (v.ok) assert.equal(v.value.apiKey, 'sk-existing');
  });

  it('${ENV_VAR} 未设置 → 指出变量名；设置了则解析通过', () => {
    const payload = { ...GOOD, apiKey: '${KI_TEST_CHECK_KEY}' };
    const missing = validateModelCheckInput(payload);
    assert.equal(missing.ok, false);
    if (!missing.ok) {
      const f = missing.fields.find((x) => x.field === 'apiKey');
      assert.ok(f && f.message.includes('KI_TEST_CHECK_KEY'));
    }
    process.env.KI_TEST_CHECK_KEY = 'sk-env';
    try {
      const ok = validateModelCheckInput(payload);
      assert.equal(ok.ok, true);
      if (ok.ok) assert.equal(ok.value.apiKey, 'sk-env');
    } finally {
      delete process.env.KI_TEST_CHECK_KEY;
    }
  });

  it('数值 / 布尔字段非法 → 字段错误', () => {
    const v = validateModelCheckInput({
      ...GOOD,
      maxTokens: -1,
      requestTimeoutMs: 1.5,
      maxImagesPerMessage: 0,
      maxImageBytes: '4MB',
      temperature: 'hot',
      supportsTools: 'yes',
      supportsImages: 1,
      contextChars: 0,
    });
    assert.equal(v.ok, false);
    if (!v.ok) {
      const fields = v.fields.map((f) => f.field);
      for (const key of ['maxTokens', 'requestTimeoutMs', 'maxImagesPerMessage', 'maxImageBytes', 'temperature', 'supportsTools', 'supportsImages', 'contextChars']) {
        assert.ok(fields.includes(key), `应报 ${key}`);
      }
    }
  });
});

describe('checkModelConfig · 连通性探测', () => {
  it('2xx → data.ok=true；请求发往 {baseURL}/chat/completions 并带 Bearer（尾斜杠归一）', async () => {
    let seen: { url?: string; init?: RequestInit } = {};
    const res = await checkModelConfig(
      { ...GOOD, baseURL: 'https://h.example/v1/' },
      {
        fetchFn: (async (url: string | URL | Request, init?: RequestInit) => {
          seen = { url: String(url), init };
          return new Response('{}', { status: 200 });
        }) as unknown as typeof fetch,
      },
    );
    assert.equal(res.ok, true);
    if (res.ok) assert.equal(res.data.ok, true);
    assert.equal(seen.url, 'https://h.example/v1/chat/completions');
    assert.equal((seen.init?.headers as Record<string, string>).Authorization, 'Bearer sk-abc');
    const body = JSON.parse(String(seen.init?.body)) as { model: string; stream: boolean; max_tokens?: number };
    assert.equal(body.model, 'm');
    assert.equal(body.stream, false);
    assert.equal('max_tokens' in body, false, '探测请求不带 max_tokens（兼容严格推理模型）');
  });

  it('401 / 404 / 429 / 500 → 可读错误码，文案不含 apiKey', async () => {
    for (const [status, code] of [
      [401, 'MODEL_CHECK_UNAUTHORIZED'],
      [404, 'MODEL_CHECK_NOT_FOUND'],
      [429, 'MODEL_CHECK_RATE_LIMITED'],
      [500, 'MODEL_CHECK_UPSTREAM'],
    ] as const) {
      const res = await checkModelConfig(GOOD, {
        fetchFn: (async () => new Response('secret-body-should-not-leak', { status })) as unknown as typeof fetch,
      });
      assert.equal(res.ok, true);
      if (res.ok) {
        assert.equal(res.data.ok, false);
        assert.equal(res.data.code, code);
        assert.ok(!String(res.data.error).includes('sk-abc'), '错误文案不得包含 apiKey');
        assert.ok(!String(res.data.error).includes('secret-body'), '不得透传上游响应体');
      }
    }
  });

  it('fetch 抛网络错 → MODEL_CHECK_NETWORK', async () => {
    const res = await checkModelConfig(GOOD, {
      fetchFn: (async () => {
        const err = new Error('fetch failed');
        (err as unknown as { cause?: unknown }).cause = { code: 'ENOTFOUND' };
        throw err;
      }) as unknown as typeof fetch,
    });
    assert.equal(res.ok, true);
    if (res.ok) {
      assert.equal(res.data.ok, false);
      assert.equal(res.data.code, 'MODEL_CHECK_NETWORK');
      assert.ok(String(res.data.error).includes('ENOTFOUND'));
    }
  });

  it('挂起超时 → MODEL_CHECK_TIMEOUT', async () => {
    const fetchFn = ((_url: string, init?: RequestInit) => new Promise((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => {
        const err = new Error('aborted');
        err.name = 'AbortError';
        reject(err);
      });
    })) as unknown as typeof fetch;
    const res = await checkModelConfig(GOOD, { fetchFn, timeoutMs: 20 });
    assert.equal(res.ok, true);
    if (res.ok) {
      assert.equal(res.data.ok, false);
      assert.equal(res.data.code, 'MODEL_CHECK_TIMEOUT');
    }
  });

  it('静态不通过 → { ok:false, code:MODEL_CONFIG_INVALID, fields }，不发请求', async () => {
    let called = false;
    const res = await checkModelConfig(
      { baseURL: '', model: '', apiKey: '' },
      { fetchFn: (async () => { called = true; return new Response('{}'); }) as unknown as typeof fetch },
    );
    assert.equal(res.ok, false);
    if (!res.ok) {
      assert.equal(res.code, 'MODEL_CONFIG_INVALID');
      assert.ok(res.fields.length >= 3);
    }
    assert.equal(called, false, '静态不通过不得发探测请求');
  });

  it('apiKey 留空 → 用既有生效密钥发探测', async () => {
    let auth = '';
    await checkModelConfig(
      { baseURL: GOOD.baseURL, model: 'm' },
      {
        effectiveLlm: { baseURL: 'https://old/v1', model: 'old', apiKey: 'sk-existing' },
        fetchFn: (async (_url: string, init?: RequestInit) => {
          auth = String((init?.headers as Record<string, string>).Authorization ?? '');
          return new Response('{}', { status: 200 });
        }) as unknown as typeof fetch,
      },
    );
    assert.equal(auth, 'Bearer sk-existing');
  });
});

describe('resolveProbeApiKey · 探测未填密钥时取哪一把（审查 Q4）', () => {
  const models = [{ id: 'a', apiKey: 'sk-a' }, { id: 'b', apiKey: '${KI_TEST_UNSET_VAR}' }, { id: 'c' }];

  it('命中条目且该条存过密钥 → 用该条密钥，不用部署密钥（编辑非启用条目时不再拿错 key）', () => {
    assert.equal(resolveProbeApiKey('a', models, { apiKey: 'sk-deploy' }), 'sk-a');
  });

  it('条目密钥是未解析的 ${VAR} → 空串（静态校验报字段错，不借部署密钥假通过）', () => {
    delete process.env.KI_TEST_UNSET_VAR;
    assert.equal(resolveProbeApiKey('b', models, { apiKey: 'sk-deploy' }), '');
  });

  it('无 entryId / 条目不存在 / 该条未存密钥 → 回落 config.yaml 部署密钥', () => {
    assert.equal(resolveProbeApiKey(undefined, models, { apiKey: 'sk-deploy' }), 'sk-deploy');
    assert.equal(resolveProbeApiKey('zz', models, { apiKey: 'sk-deploy' }), 'sk-deploy');
    assert.equal(resolveProbeApiKey('c', models, { apiKey: 'sk-deploy' }), 'sk-deploy');
  });
});

describe('checkModelConfig · 探测节流（审查 Q11）', () => {
  it('同窗口第 13 次 → MODEL_CHECK_THROTTLED 且不再打上游', async () => {
    resetProbeThrottle();
    let calls = 0;
    const fetchFn = (async () => {
      calls += 1;
      return { ok: true, status: 200, json: () => ({}) } as unknown as Response;
    }) as unknown as typeof fetch;
    for (let i = 0; i < 12; i += 1) {
      const r = await checkModelConfig(GOOD, { fetchFn });
      assert.equal(r.ok, true, `第 ${i + 1} 次应放行`);
    }
    const throttled = await checkModelConfig(GOOD, { fetchFn });
    assert.equal(throttled.ok, false);
    if (!throttled.ok) assert.equal(throttled.code, 'MODEL_CHECK_THROTTLED');
    assert.equal(calls, 12, '超限后不得再向上游发请求');
    resetProbeThrottle();
  });
});

describe('validateModelCheckInput · 与 PUT 同一上界（二审）', () => {
  it('contextChars 超 CONTEXT_CHARS_MAX → 字段错（不得"过了检查仍 400"）', () => {
    const v = validateModelCheckInput({ ...GOOD, contextChars: 1_000_000_000 });
    assert.equal(v.ok, false);
    if (!v.ok) assert.ok(v.fields.some((f) => f.field === 'contextChars'), JSON.stringify(v.fields));
  });
});
