/**
 * ai-resources.test.ts —— 「AI 资源」唯一装配点（2026-12-14）
 *
 * 这个模块是 5 条 AI 链路共用的注入源，写坏一处会同时影响对话 / 分析 / 追问 / 沉淀 / MCP，
 * 且都是"少注入一段提示"这种**静默降级**（不报错、不 500），所以必须用测试钉住三条口径：
 *   ① 关联块来自 `shared.scopeLinks`（旧 `analysis.scopeLinks` 仍可回落）；
 *   ② `includeCodeRoots: false` 时**不解析**根（返回 null，"未请求"≠"没有根"）；
 *   ③ 失败方向是"空块 / 空根"，绝不抛（关联与目录都是增强项，不该阻断链路）。
 *
 * 运行：npx jiti test/ai-resources.test.ts
 */

import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { renderAiScopeLinksBlock, resolveAiResources } from '../src/lib/ai-resources.js';
import { promptConfigPath, savePromptConfig, readPromptConfig } from '../src/lib/chat/prompt-config.js';
import type { KiConfig } from '../src/lib/config.js';

let root = '';
let cfg: KiConfig;
let repoDir = '';

before(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'ki-ai-resources-'));
  repoDir = path.join(root, 'repo');
  fs.mkdirSync(repoDir, { recursive: true });
  cfg = {
    dataDir: path.join(root, 'kb'),
    chatDir: path.join(root, 'chat'),
    scopes: { mem: {}, other: {} },
    scopeMode: 'default',
  } as unknown as KiConfig;
  // 关联边的两端都必须是**真实存在的库**（存在性校验不过 → 边被判 missing、整块为空）
  for (const scope of ['mem', 'other']) fs.mkdirSync(path.join(cfg.dataDir!, scope), { recursive: true });

  const base = readPromptConfig(cfg).config;
  savePromptConfig(cfg, {
    ...base,
    shared: {
      targetDirs: { byScope: { mem: repoDir } },
      scopeLinks: [{ from: 'mem', to: 'other', description: '查接口职责时看', at: '2026-12-14T00:00:00.000Z' }],
    },
  });
  assert.ok(fs.existsSync(promptConfigPath(cfg)));
});

after(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

describe('resolveAiResources', () => {
  /** 关联解析要查全局库清单（本机 ~/.ki），测试注入固定清单 + 固定边表 */
  const deps = {
    listScopes: () => ['mem', 'other'],
    scopeLinks: [{ from: 'mem', to: 'other', description: '查接口职责时看', at: '2026-12-14T00:00:00.000Z' }],
  };

  it('关联块来自 shared.scopeLinks（块里只列目标库 + 描述，源库是隐含的）', async () => {
    const res = await resolveAiResources({ config: cfg, scope: 'mem', includeCodeRoots: false, deps });
    assert.match(res.scopeLinksBlock, /other/);
    assert.match(res.scopeLinksBlock, /查接口职责时看/);
    assert.match(res.scopeLinksBlock, /不必逐条扫/, '渲染层的固定收尾句必须在（它是"别盲扫"的唯一约束）');
  });

  it('includeCodeRoots:false → codeRoots 为 null（未请求，不是"没有根"）', async () => {
    const res = await resolveAiResources({ config: cfg, scope: 'mem', includeCodeRoots: false, deps });
    assert.equal(res.codeRoots, null);
  });

  it('includeCodeRoots 缺省 = 解析根，目录取自 shared.targetDirs', async () => {
    const res = await resolveAiResources({ config: cfg, scope: 'mem', deps });
    assert.ok(res.codeRoots);
    assert.equal(res.codeRoots.roots.length, 1);
    assert.equal(res.codeRoots.roots[0]?.realRoot, repoDir);
  });

  it('无关联的库 → 空块（调用方 filter(Boolean) 即可，不必判 undefined）', () => {
    const empty = renderAiScopeLinksBlock({
      config: cfg,
      scope: 'other',
      deps: { listScopes: () => ['mem', 'other'], scopeLinks: [] },
    });
    assert.equal(empty, '', '没有边就必须是空串，而不是只带标题的空段');
  });

  it('根的目录说明（R2）：本地 KIAGENTS.md 优先，并进 codeRootsBlock', async () => {
    fs.writeFileSync(path.join(repoDir, 'KIAGENTS.md'), '# 仓库结构\n- src/lib 核心逻辑', 'utf-8');
    try {
      const res = await resolveAiResources({ config: cfg, scope: 'mem', deps });
      assert.equal(res.rootDescriptions.length, 1);
      assert.equal(res.rootDescriptions[0]?.source, 'local');
      assert.match(res.codeRootsBlock, /src\/lib 核心逻辑/);
      assert.match(res.codeRootsBlock, /- mem/, '块里用根标签，不给绝对路径');
      assert.doesNotMatch(res.codeRootsBlock, new RegExp(repoDir), '绝不能把绝对路径发给模型');
    } finally {
      fs.rmSync(path.join(repoDir, 'KIAGENTS.md'), { force: true });
    }
  });

  it('没有任何说明 → codeRootsBlock 为空串（不注入空标题）', async () => {
    const res = await resolveAiResources({ config: cfg, scope: 'mem', deps });
    assert.equal(res.rootDescriptions[0]?.source, 'none');
    assert.equal(res.codeRootsBlock, '');
  });

  it('配置读不出来时不抛：降级为空块 + 空根', async () => {
    const broken = { dataDir: path.join(root, 'nope'), chatDir: '' } as unknown as KiConfig;
    const res = await resolveAiResources({ config: broken, scope: 'mem', deps });
    assert.equal(typeof res.scopeLinksBlock, 'string');
    assert.ok(Array.isArray(res.codeRoots?.roots));
  });
});

/**
 * 接线守卫：本次改造的核心价值是"一处装配、各链路调用"。
 * 单测只能证明装配点本身对；**有没有被各 runner 真正调用**只能从源码结构钉住 ——
 * 否则下次新增能力时又会各自写一段（这正是改造前的病根）。
 */
describe('接线守卫：五个消费方都必须走 resolveAiResources', () => {
  const readSrc = (rel: string): string => fs.readFileSync(path.join(process.cwd(), rel), 'utf-8');

  const CONSUMERS = [
    'src/lib/chat/chat-routes.ts',
    'src/lib/events/analysis-runner.ts',
    'src/lib/events/analysis-ask-runner.ts',
    'src/lib/events/sink-runner.ts',
    'src/lib/mcp-tools/ask.ts',
  ];

  it('每条链路都调用装配点，且不再自己拼关联块', () => {
    for (const file of CONSUMERS) {
      const src = readSrc(file);
      assert.match(src, /resolveAiResources\(/, `${file} 未接入 resolveAiResources`);
      assert.doesNotMatch(src, /renderScopeLinksBlock\(/, `${file} 仍在自行渲染关联块`);
    }
  });

  it('不再有消费方直接读 analysis.targetDirs / analysis.scopeLinks', () => {
    for (const file of [...CONSUMERS, 'src/lib/scope-links.ts', 'src/lib/chat/retrieval/tool-loop.ts']) {
      const src = readSrc(file);
      assert.doesNotMatch(src, /\.analysis\?\.targetDirs/, `${file} 仍直接读旧域（应走 resolveSharedTargetDirs）`);
      assert.doesNotMatch(src, /\.analysis\?\.scopeLinks/, `${file} 仍直接读旧域（应走 resolveSharedScopeLinks）`);
    }
  });
});
