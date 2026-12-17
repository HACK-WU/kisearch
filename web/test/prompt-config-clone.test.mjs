/**
 * 对话配置草稿拷贝（白名单）· 回归锁
 *
 * 背景：`PUT /api/chat/prompt-config` 是**整份替换**，草稿落一个字段 = 保存时把它清空。
 * 该坑在项目里已出现 4 次（contextChars / toolResponseChars / searchHitsPerCall / reasoningEffort），
 * 2026-11-15 新增 analysisPrompt / findPrompt 是第 5、6 个字段 —— 本文件把"必须搬运"变成可执行断言。
 *
 * 运行：cd web && node --test test/prompt-config-clone.test.mjs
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

const { clonePromptConfig } = await vite.ssrLoadModule('/src/chat/promptConfigClone.ts');

after(async () => { await vite.close(); });

/** 最小合法配置（技能 / 工具各一条，便于发现"整体被换掉"） */
const base = () => ({
  version: 1,
  prompt: { content: '基础提示词', at: '2026-01-01T00:00:00.000Z' },
  skills: [{ id: 'my-skill', name: 'my-skill', description: 'd', content: 'c', builtin: false, enabled: true, at: 't' }],
  tools: { ki_search: true },
});

describe('clonePromptConfig · 白名单字段搬运', () => {
  it('能力级提示词（analysisPrompt / findPrompt）必须被搬运', () => {
    const src = {
      ...base(),
      analysisPrompt: { content: '分析', at: 'a' },
      findPrompt: { content: '查找', at: 'f' },
    };
    const draft = clonePromptConfig(src);
    assert.deepEqual(draft.analysisPrompt, { content: '分析', at: 'a' });
    assert.deepEqual(draft.findPrompt, { content: '查找', at: 'f' });
  });

  it('能力级提示词是**深拷**：改草稿不得改到基线（否则"没保存也生效了"）', () => {
    const src = { ...base(), analysisPrompt: { content: '原值', at: 'a' } };
    const draft = clonePromptConfig(src);
    draft.analysisPrompt.content = '改动后';
    assert.equal(src.analysisPrompt.content, '原值', '基线被草稿污染');
  });

  it('全部已知可选字段同时存在时一个都不丢', () => {
    const src = {
      ...base(),
      contextChars: 500000,
      toolResponseChars: 20000,
      searchHitsPerCall: 8,
      reasoningEffort: 'high',
      analysisPrompt: { content: '分析', at: 'a' },
      findPrompt: { content: '查找', at: 'f' },
    };
    const draft = clonePromptConfig(src);
    assert.equal(draft.contextChars, 500000);
    assert.equal(draft.toolResponseChars, 20000);
    assert.equal(draft.searchHitsPerCall, 8);
    assert.equal(draft.reasoningEffort, 'high');
    assert.equal(draft.analysisPrompt.content, '分析');
    assert.equal(draft.findPrompt.content, '查找');
  });

  it('未覆盖的可选字段保持缺失（不得凭空造出空对象）', () => {
    const draft = clonePromptConfig(base());
    assert.ok(!('analysisPrompt' in draft), '缺省 ≠ 空对象：空对象会被当成"用户清空"落盘');
    assert.ok(!('findPrompt' in draft));
    assert.ok(!('contextChars' in draft));
  });

  it('skills / tools 是独立副本（改草稿不污染基线）', () => {
    const src = base();
    const draft = clonePromptConfig(src);
    draft.skills[0].name = 'renamed';
    draft.tools.ki_search = false;
    assert.equal(src.skills[0].name, 'my-skill');
    assert.equal(src.tools.ki_search, true);
  });

  it('analysis 独立配置域（targetDirs / prompt / skills / tools）深拷且不污染基线；已取消的预算字段丢弃', () => {
    const src = {
      ...base(),
      analysis: {
        targetDirs: { defaultDir: '/root/ws', byScope: { mem: '/root/knowledge-indexer' } },
        prompt: { content: 'p', at: 't' },
        skills: [{ id: 'builtin-code-locate', name: 'code-locate', description: 'd', content: 'c', builtin: true, enabled: true, at: 't' }],
        tools: { fs_read: true, fs_grep: true },
        maxRounds: 8,
        maxFiles: 10,
        reasoningEffort: 'medium',
      },
    };
    const draft = clonePromptConfig(src);
    draft.analysis.targetDirs.byScope.mem = '/changed';
    draft.analysis.prompt.content = 'changed';
    draft.analysis.skills[0].enabled = false;
    draft.analysis.tools.fs_read = false;
    assert.equal(src.analysis.targetDirs.byScope.mem, '/root/knowledge-indexer');
    assert.equal(src.analysis.prompt.content, 'p');
    assert.equal(src.analysis.skills[0].enabled, true);
    assert.equal(src.analysis.tools.fs_read, true);
    // 2026-11-18：预算取消，旧值不再搬运（否则会被整份替换原样提交回去）
    assert.equal('maxRounds' in draft.analysis, false, 'maxRounds 已取消');
    assert.equal('maxFiles' in draft.analysis, false, 'maxFiles 已取消');
    assert.equal(draft.analysis.reasoningEffort, 'medium');
  });

  it('shared 共用域（代码目录 + 关联知识库）深拷且不污染基线', () => {
    // 2026-12-14：这两项归「AI 资源」共用域；漏搬 = 改别的配置保存时把目录/关联清空。
    const src = {
      ...base(),
      shared: {
        targetDirs: { defaultDir: '/root/ws', byScope: { mem: '/root/knowledge-indexer' } },
        scopeLinks: [{ from: 'a', to: 'b', description: 'd', at: 't' }],
      },
    };
    const draft = clonePromptConfig(src);
    draft.shared.targetDirs.byScope.mem = '/changed';
    draft.shared.scopeLinks[0].description = 'changed';
    assert.equal(src.shared.targetDirs.byScope.mem, '/root/knowledge-indexer', 'byScope 必须深拷');
    assert.equal(src.shared.scopeLinks[0].description, 'd', '边表元素必须逐条拷贝');
  });

  it('shared.resources（关联资源）逐条深拷，改草稿不污染基线', () => {
    const src = {
      ...base(),
      shared: {
        targetDirs: { byScope: { mem: '/root/a' } },
        resources: { mem: [{ name: 'api-docs', dir: '/root/api' }] },
      },
    };
    const draft = clonePromptConfig(src);
    draft.shared.resources.mem[0].dir = '/changed';
    draft.shared.resources.mem.push({ name: 'sdk', dir: '/root/sdk' });
    assert.equal(src.shared.resources.mem[0].dir, '/root/api');
    assert.equal(src.shared.resources.mem.length, 1);
  });

  it('shared 缺省时不凭空造出空域（旧 daemon 无该字段）', () => {
    const draft = clonePromptConfig(base());
    assert.ok(!('shared' in draft));
  });

  it('shared.models（模型列表）必须被搬运且逐条深拷，改草稿不污染基线', () => {
    // 2026-12-17 · REQ-20261217-001：漏搬 = 改别的配置保存时把模型配置清空。
    const src = {
      ...base(),
      shared: {
        targetDirs: { byScope: {} },
        models: [{ id: 'm1', model: 'm', baseURL: 'https://h/v1', requestTimeoutMs: 60000, supportsImages: true }],
        activeModelId: 'm1',
      },
    };
    const draft = clonePromptConfig(src);
    assert.deepEqual(draft.shared.models, src.shared.models);
    assert.equal(draft.shared.activeModelId, 'm1');
    draft.shared.models[0].model = 'changed';
    draft.shared.models.push({ id: 'm2', model: 'x', baseURL: 'https://x/v1' });
    assert.equal(src.shared.models[0].model, 'm', '条目必须深拷一层');
    assert.equal(src.shared.models.length, 1);
  });

  it('shared.models / activeModelId 缺省时不凭空造出该键', () => {
    const draft = clonePromptConfig({ ...base(), shared: { targetDirs: { byScope: {} } } });
    assert.equal('models' in draft.shared, false);
    assert.equal('activeModelId' in draft.shared, false);
  });

  /**
   * 2026-12-02（REQ-20261201-002）：知识库关联边表。
   *
   * 这是本文件头警告的第 5 次同类坑 —— 漏搬不会报错，只会在"改别的配置保存"时
   * 把用户配的关联**静默清空**。所以既要验"搬了"，也要验"深拷"（改草稿不影响基线）。
   */
  it('analysis.scopeLinks 必须被搬运，且逐条深拷', () => {
    const src = {
      ...base(),
      analysis: {
        targetDirs: { byScope: {} },
        prompt: { content: 'p', at: 't' },
        skills: [],
        tools: {},
        scopeLinks: [
          { from: 'kisearch-memory', to: 'kisearch', description: '代码实现位置', at: '2026-12-01T00:00:00.000Z' },
          { from: 'kisearch-memory', to: 'kisearch-atlas', description: '架构图与链路', at: '2026-12-01T00:00:00.000Z' },
        ],
      },
    };
    const draft = clonePromptConfig(src);
    assert.equal(draft.analysis.scopeLinks.length, 2, '关联边必须被搬运');
    assert.equal(draft.analysis.scopeLinks[0].to, 'kisearch');
    assert.equal(draft.analysis.scopeLinks[1].description, '架构图与链路');

    // 深拷：改草稿的描述不得改到基线
    draft.analysis.scopeLinks[0].description = '改动后';
    assert.equal(src.analysis.scopeLinks[0].description, '代码实现位置', '基线被草稿污染');
  });

  it('无 scopeLinks 时不凭空造出该字段（缺省 ≠ 空数组）', () => {
    const src = {
      ...base(),
      analysis: { targetDirs: { byScope: {} }, prompt: { content: 'p', at: 't' }, skills: [], tools: {} },
    };
    const draft = clonePromptConfig(src);
    assert.equal('scopeLinks' in draft.analysis, false, '未配置时不该写出空数组（语义不同）');
  });

  /**
   * 2026-12-08（REQ-20261208-001 · S-05）：AI 沉淀域。
   *
   * 第 6 次同类坑 —— 漏搬 = 「改对话提示词一保存」把沉淀的工具组 / 自动开关清空。
   */
  it('sink 域必须被搬运，且 prompt / toolGroups 深拷', () => {
    const src = {
      ...base(),
      sink: {
        prompt: { content: '只写有证据的结论', at: 't' },
        tools: { fs_read: false, ki_search: true, ki_sink_delete: false },
        autoRun: false,
        confirmDelete: false,
      },
    };
    const draft = clonePromptConfig(src);
    assert.equal(draft.sink.prompt.content, '只写有证据的结论');
    assert.equal(draft.sink.autoRun, false);
    assert.equal(draft.sink.tools.ki_sink_delete, false);

    draft.sink.prompt.content = '改动后';
    draft.sink.tools.ki_search = false;
    assert.equal(src.sink.prompt.content, '只写有证据的结论', '基线被草稿污染');
    assert.equal(src.sink.tools.ki_search, true);
  });

  it('无 sink 时不凭空造出该字段（旧 daemon 不下发）', () => {
    const draft = clonePromptConfig(base());
    assert.equal('sink' in draft, false);
  });
});
