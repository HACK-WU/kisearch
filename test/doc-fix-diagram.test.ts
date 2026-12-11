/**
 * doc-fix-diagram.test.ts —— 「AI 修复」图表源码的提示词 / 解析 / 错误映射
 *
 * 运行：npx jiti test/doc-fix-diagram.test.ts
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildDiagramFixMessages,
  diagramFixHttpStatus,
  fixDiagramSource,
  normalizeDiagramFixInput,
  parseDiagramFixOutput,
} from '../src/lib/doc-fix-diagram.js';
import { ChatDisabledError, LlmTimeoutError, type LlmStreamPart } from '../src/lib/chat/llm-client.js';
import { matchRoute } from '../src/lib/auth/route-permissions.js';
import type { KiConfig } from '../src/lib/config.js';

const cfgWithLlm = {
  llm: {
    baseURL: 'http://localhost:9999/v1',
    model: 'test-model',
    apiKey: 'sk-test',
    // 隐私确认：未确认时端点必须 403（与对话同口径），成功路径需要显式 true
    kbDisclosureAck: true,
  },
} as unknown as KiConfig;

function streamOf(text: string) {
  return async function* (): AsyncIterable<LlmStreamPart> {
    yield { type: 'content', text };
    yield { type: 'done', finishReason: 'stop' };
  };
}

describe('normalizeDiagramFixInput', () => {
  it('accepts the three kinds and clamps attempt into 1..3', () => {
    for (const kind of ['mermaid', 'plantuml', 'echarts']) {
      const result = normalizeDiagramFixInput({ kind, source: 'A-->B', attempt: 99 });
      assert.equal(result.ok, true);
      if (result.ok) {
        assert.equal(result.value.kind, kind);
        assert.equal(result.value.attempt, 3);
      }
    }
  });

  it('rejects unknown kind, empty source and oversized source', () => {
    assert.equal(normalizeDiagramFixInput({ kind: 'dot', source: 'x' }).ok, false);
    const empty = normalizeDiagramFixInput({ kind: 'mermaid', source: '   ' });
    assert.equal(empty.ok, false);
    if (!empty.ok) assert.equal(empty.code, 'DIAGRAM_SOURCE_INVALID');
    const huge = normalizeDiagramFixInput({ kind: 'mermaid', source: 'x'.repeat(20_001) });
    assert.equal(huge.ok, false);
    if (!huge.ok) assert.equal(huge.code, 'DIAGRAM_SOURCE_INVALID');
  });

  it('truncates the engine error to 400 chars', () => {
    const result = normalizeDiagramFixInput({ kind: 'mermaid', source: 'x', error: 'e'.repeat(1000) });
    assert.equal(result.ok, true);
    if (result.ok) assert.equal(result.value.error.length, 400);
  });
});

describe('buildDiagramFixMessages', () => {
  it('puts kind, source and error into the user turn and forbids prose', () => {
    const messages = buildDiagramFixMessages({
      kind: 'mermaid', source: 'flowchart TD\nA-->', error: 'Parse error on line 2', attempt: 2,
    });
    assert.equal(messages[0].role, 'system');
    assert.match(String(messages[0].content), /一个/);
    assert.match(String(messages[0].content), /mermaid/);
    assert.match(String(messages[1].content), /Parse error on line 2/);
    assert.match(String(messages[1].content), /flowchart TD/);
    assert.match(String(messages[1].content), /第 2 轮/);
  });
});

describe('parseDiagramFixOutput', () => {
  it('accepts a single fenced block, including CRLF and plantuml aliases', () => {
    assert.equal(parseDiagramFixOutput('```mermaid\nflowchart TD\nA-->B\n```', 'mermaid'), 'flowchart TD\nA-->B');
    assert.equal(parseDiagramFixOutput('```puml\r\nA -> B\r\n```', 'plantuml'), 'A -> B');
    assert.equal(parseDiagramFixOutput('  ```echarts\n{"xAxis":{}}\n```  ', 'echarts'), '{"xAxis":{}}');
  });

  it('rejects prose, wrong language, multiple blocks and empty body', () => {
    assert.equal(parseDiagramFixOutput('修复如下：\n```mermaid\nA-->B\n```', 'mermaid'), null);
    assert.equal(parseDiagramFixOutput('```plantuml\nA-->B\n```', 'mermaid'), null);
    assert.equal(parseDiagramFixOutput('```mermaid\nA-->B\n```\n```mermaid\nC-->D\n```', 'mermaid'), null);
    assert.equal(parseDiagramFixOutput('```mermaid\n\n```', 'mermaid'), null);
  });
});

describe('fixDiagramSource', () => {
  const base = { kind: 'mermaid' as const, source: 'flowchart TD\nA-->', error: 'Parse error', attempt: 1 };

  it('returns AI_FIX_UNAVAILABLE when llm is not configured', async () => {
    const result = await fixDiagramSource(base, {} as KiConfig);
    assert.equal(result.ok, false);
    if (!result.ok) assert.equal(result.code, 'AI_FIX_UNAVAILABLE');
  });

  it('returns AI_FIX_DISCLOSURE_REQUIRED when privacy ack is missing', async () => {
    const cfg = {
      llm: { baseURL: 'http://localhost:9999/v1', model: 'm', apiKey: 'k' },
    } as unknown as KiConfig;
    const result = await fixDiagramSource(base, cfg, {
      streamFn: streamOf('```mermaid\nA-->B\n```'),
    });
    assert.equal(result.ok, false);
    if (!result.ok) {
      assert.equal(result.code, 'AI_FIX_DISCLOSURE_REQUIRED');
      assert.equal(diagramFixHttpStatus(result.code), 403);
    }
  });

  it('returns the fixed source on a valid model output', async () => {
    const result = await fixDiagramSource(base, cfgWithLlm, {
      streamFn: streamOf('```mermaid\nflowchart TD\nA-->B\n```'),
    });
    assert.deepEqual(result, { ok: true, source: 'flowchart TD\nA-->B' });
  });

  it('flags prose output as retryable AI_FIX_BAD_OUTPUT', async () => {
    const result = await fixDiagramSource(base, cfgWithLlm, {
      streamFn: streamOf('好的，修复后如下：\n```mermaid\nA-->B\n```'),
    });
    assert.equal(result.ok, false);
    if (!result.ok) {
      assert.equal(result.code, 'AI_FIX_BAD_OUTPUT');
      assert.equal(result.retryable, true);
    }
  });

  it('maps timeouts and disabled-model errors to their own codes', async () => {
    const timeout = await fixDiagramSource(base, cfgWithLlm, {
      streamFn: async function* (): AsyncIterable<LlmStreamPart> { throw new LlmTimeoutError('overall'); },
    });
    assert.equal(timeout.ok, false);
    if (!timeout.ok) assert.equal(timeout.code, 'AI_FIX_TIMEOUT');

    const disabled = await fixDiagramSource(base, cfgWithLlm, {
      streamFn: async function* (): AsyncIterable<LlmStreamPart> { throw new ChatDisabledError('未配置模型'); },
    });
    assert.equal(disabled.ok, false);
    if (!disabled.ok) assert.equal(disabled.code, 'AI_FIX_UNAVAILABLE');
  });
});

describe('diagramFixHttpStatus', () => {
  it('maps codes to 400 / 503 / 504 / 422 / 502', () => {
    assert.equal(diagramFixHttpStatus('DIAGRAM_KIND_INVALID'), 400);
    assert.equal(diagramFixHttpStatus('DIAGRAM_SOURCE_INVALID'), 400);
    assert.equal(diagramFixHttpStatus('AI_FIX_UNAVAILABLE'), 503);
    assert.equal(diagramFixHttpStatus('AI_FIX_TIMEOUT'), 504);
    assert.equal(diagramFixHttpStatus('AI_FIX_BAD_OUTPUT'), 422);
    assert.equal(diagramFixHttpStatus('AI_FIX_UPSTREAM'), 502);
  });
});

describe('route registration', () => {
  it('registers POST /doc/fix-diagram as knowledge.write + modelConsuming', () => {
    const route = matchRoute('POST', '/doc/fix-diagram');
    assert.equal(route.kind, 'permission');
    assert.equal(route.capability, 'knowledge.write');
    assert.equal(route.modelConsuming, true);
    assert.equal(matchRoute('GET', '/doc/fix-diagram').kind, 'unknown');
  });
});
