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
  diagramFixReceipt,
  replaceDiagramBlock,
  requestFixedDiagram,
  runDiagramFix,
} = await vite.ssrLoadModule('/src/lib/docDiagramFix.ts');
after(async () => vite.close());

const DOC = [
  '# 标题',
  '',
  '```mermaid',
  'flowchart TD',
  'A-->',
  '```',
  '',
  '中间段落',
  '',
  '```plantuml',
  'A -> B',
  '```',
  '',
].join('\n');

describe('replaceDiagramBlock', () => {
  it('replaces only the matching block and keeps every other byte', () => {
    const result = replaceDiagramBlock(DOC, 'mermaid', 'flowchart TD\nA-->', 'flowchart TD\nA-->B');
    assert.equal(result.ok, true);
    if (!result.ok) return;
    assert.match(result.content, /flowchart TD\nA-->B/);
    assert.match(result.content, /中间段落/);
    assert.match(result.content, /```plantuml\nA -> B\n```/);
    assert.equal(result.content.split('\n').length, DOC.split('\n').length);
  });

  it('rejects when the original block is absent', () => {
    const result = replaceDiagramBlock(DOC, 'mermaid', 'flowchart LR\nX-->Y', 'flowchart TD\nA-->B');
    assert.equal(result.ok, false);
  });

  it('rejects when the same block appears more than once', () => {
    const duplicated = `${DOC}\n\`\`\`mermaid\nflowchart TD\nA-->\n\`\`\`\n`;
    const result = replaceDiagramBlock(duplicated, 'mermaid', 'flowchart TD\nA-->', 'flowchart TD\nA-->B');
    assert.equal(result.ok, false);
    if (!result.ok) assert.match(result.error, /多个/);
  });

  it('matches plantuml aliases (puml) for the target kind', () => {
    const content = '```puml\nA -> B\n```\n';
    const result = replaceDiagramBlock(content, 'plantuml', 'A -> B', 'A -> C');
    assert.equal(result.ok, true);
    if (result.ok) assert.equal(result.content, '```puml\nA -> C\n```\n');
  });
});

describe('diagramFixReceipt', () => {
  it('separates KB / vector / wiki states', () => {
    assert.match(diagramFixReceipt({ vectorStored: true, wikiSynced: true }), /向量已更新 · wiki 已同步/);
    assert.match(
      diagramFixReceipt({ vectorStored: false, vectorReason: '当前档位为 fts-only', wikiSynced: false, wikiReason: '未配置' }),
      /向量未写入（当前档位为 fts-only） · wiki 未同步（未配置）/,
    );
    // fts-only 文档：只写全文索引，回执不能说"向量未写入"就完事
    assert.match(diagramFixReceipt({ fullTextStored: true }), /全文索引已更新/);
  });
});

describe('requestFixedDiagram（编辑器草稿用）', () => {
  it('returns the validated source without touching the document', async () => {
    const result = await requestFixedDiagram({
      kind: 'mermaid',
      source: 'flowchart TD\nA-->',
      error: 'Parse error',
      requestFix: async () => ({ ok: true, source: 'flowchart TD\nA-->B' }),
      validate: async () => ({ ok: true }),
      // 故意不提供 readDocument / apply：编辑器路径不应该写库
    });
    assert.deepEqual(result, { ok: true, source: 'flowchart TD\nA-->B' });
  });

  it('stops after three failed validations and reports the last error', async () => {
    let rounds = 0;
    const result = await requestFixedDiagram({
      kind: 'mermaid',
      source: 'flowchart TD\nA-->',
      error: 'Parse error',
      requestFix: async () => {
        rounds += 1;
        return { ok: true, source: `flowchart TD\nA-->B${rounds}` };
      },
      validate: async () => ({ ok: false, error: `bad ${rounds}` }),
    });
    assert.equal(result.ok, false);
    if (!result.ok) assert.match(result.error, /3 轮未通过：bad 3/);
    assert.equal(rounds, 3);
  });
});

describe('runDiagramFix', () => {
  const base = {
    kind: 'mermaid',
    source: 'flowchart TD\nA-->',
    error: 'Parse error on line 2',
    baseRevision: 'rev-1',
    tags: ['api', 'auth'],
  };

  function makeDeps(overrides = {}) {
    const calls = { request: [], apply: [] };
    const deps = {
      requestFix: async (request) => {
        calls.request.push(request);
        return { ok: true, source: 'flowchart TD\nA-->B' };
      },
      validate: async () => ({ ok: true }),
      readDocument: async () => ({ revision: 'rev-1', content: DOC, tags: ['api', 'auth'] }),
      apply: async (args) => {
        calls.apply.push(args);
        return { vectorStored: true, wikiSynced: true };
      },
      ...overrides,
    };
    return { deps, calls };
  }

  it('applies on the first round with the original tags', async () => {
    const { deps, calls } = makeDeps();
    const result = await runDiagramFix({ ...base, ...deps });
    assert.equal(result.ok, true);
    if (!result.ok) return;
    assert.match(result.receipt, /已修复并保存/);
    assert.equal(calls.request.length, 1);
    assert.deepEqual(calls.apply[0].tags, ['api', 'auth']);
    assert.match(calls.apply[0].content, /A-->B/);
  });

  it('retries on bad model output and carries the last error forward', async () => {
    let round = 0;
    const { deps, calls } = makeDeps({
      requestFix: async (request) => {
        calls.request.push(request);
        round += 1;
        return round === 1
          ? { ok: false, code: 'AI_FIX_BAD_OUTPUT', error: '不是单个围栏块', retryable: true }
          : { ok: true, source: 'flowchart TD\nA-->B' };
      },
    });
    const result = await runDiagramFix({ ...base, ...deps });
    assert.equal(result.ok, true);
    assert.equal(calls.request.length, 2);
    assert.equal(calls.request[1].error, '不是单个围栏块');
  });

  it('stops after three failed validations without writing', async () => {
    const { deps, calls } = makeDeps({
      validate: async () => ({ ok: false, error: 'Parse error on line 3' }),
    });
    const result = await runDiagramFix({ ...base, ...deps });
    assert.equal(result.ok, false);
    if (!result.ok) assert.match(result.error, /3 轮未通过/);
    assert.equal(calls.request.length, 3);
    assert.equal(calls.apply.length, 0);
  });

  it('aborts without writing when the document revision changed', async () => {
    const { deps, calls } = makeDeps({
      readDocument: async () => ({ revision: 'rev-2', content: DOC, tags: [] }),
    });
    const result = await runDiagramFix({ ...base, ...deps });
    assert.equal(result.ok, false);
    if (!result.ok) assert.match(result.error, /文档已更新/);
    assert.equal(calls.apply.length, 0);
  });

  it('stops immediately on non-retryable AI failures', async () => {
    const { deps, calls } = makeDeps({
      requestFix: async (request) => {
        calls.request.push(request);
        return { ok: false, code: 'AI_FIX_UNAVAILABLE', error: '未配置模型' };
      },
    });
    const result = await runDiagramFix({ ...base, ...deps });
    assert.equal(result.ok, false);
    assert.equal(calls.request.length, 1);
    assert.equal(calls.apply.length, 0);
  });

  it('does not retry transport failures even when marked retryable', async () => {
    const { deps, calls } = makeDeps({
      requestFix: async (request) => {
        calls.request.push(request);
        return { ok: false, code: 'AI_FIX_TIMEOUT', error: '上游整体超时', retryable: true };
      },
    });
    const result = await runDiagramFix({ ...base, ...deps });
    assert.equal(result.ok, false);
    assert.equal(calls.request.length, 1);
    assert.equal(calls.apply.length, 0);
  });
});
