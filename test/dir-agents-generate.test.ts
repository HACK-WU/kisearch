/**
 * dir-agents-generate.test.ts —— 目录描述的 AI 生成/修改（2026-12-14 · R2）
 *
 * 覆盖：
 *   ① 目录树摘要：忽略依赖/产物、限深度、超条目截断；
 *   ② 输出归一化：整篇围栏要剥掉、空/超长判不合格；
 *   ③ 提示词组装：修改模式必须带现有正文 + 人工指令，并要求"只输出完整正文"；
 *   ④ 调用门禁：未配模型 / 未确认外发 → 结构化错误，不发请求；
 *   ⑤ 正常路径：把目录树发给上游、返回草稿（不写库）。
 *
 * 不联网：`streamFn` 全部注入。
 *
 * 运行：npx jiti test/dir-agents-generate.test.ts
 */

import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  DIR_TREE_MAX_ENTRIES,
  buildDirAgentsMessages,
  buildDirTreeText,
  generateDirAgents,
  normalizeDirAgentsOutput,
} from '../src/lib/dir-agents-generate.js';
import { DIR_AGENTS_MAX_CHARS } from '../src/lib/dir-agents.js';
import {
  DEFAULT_DIR_AGENTS_PROMPT,
  readPromptConfig,
  savePromptConfig,
} from '../src/lib/chat/prompt-config.js';
import type { KiConfig } from '../src/lib/config.js';

let root = '';
let repoDir = '';
let cfg: KiConfig;

before(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'ki-dir-gen-'));
  repoDir = path.join(root, 'repo');
  fs.mkdirSync(path.join(repoDir, 'src', 'lib'), { recursive: true });
  fs.mkdirSync(path.join(repoDir, 'node_modules', 'x'), { recursive: true });
  fs.mkdirSync(path.join(repoDir, '.git'), { recursive: true });
  fs.writeFileSync(path.join(repoDir, 'README.md'), '# demo\n', 'utf-8');
  fs.writeFileSync(path.join(repoDir, 'src', 'index.ts'), 'export {};\n', 'utf-8');
  fs.writeFileSync(path.join(repoDir, 'src', 'lib', 'core.ts'), 'export const x = 1;\n', 'utf-8');
  fs.writeFileSync(path.join(repoDir, 'node_modules', 'x', 'index.js'), '\n', 'utf-8');

  cfg = {
    dataDir: path.join(root, 'kb'),
    chatDir: path.join(root, 'chat'),
    _configPath: path.join(root, 'config.yaml'),
    scopes: { mem: {} },
    llm: {
      baseURL: 'https://example.invalid/v1',
      model: 'fake-model',
      apiKey: 'test-key',
      kbDisclosureAck: true,
    },
  } as unknown as KiConfig;

  const base = readPromptConfig(cfg).config;
  savePromptConfig(cfg, {
    ...base,
    shared: { targetDirs: { byScope: { mem: repoDir } } },
  });
});

after(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

/** 假上游：把收到的 messages 记下来，返回给定文本 */
function fakeStream(reply: string, sink?: { messages?: unknown }): any {
  return (messages: unknown) => (async function* () {
    if (sink) sink.messages = messages;
    yield { type: 'content', text: reply };
  })();
}

describe('① 目录树摘要', () => {
  it('列出真实结构，忽略 node_modules / .git', () => {
    const r = buildDirTreeText(repoDir);
    assert.equal(r.ok, true);
    if (!r.ok) return;
    assert.match(r.text, /src\//);
    assert.match(r.text, /core\.ts/);
    assert.doesNotMatch(r.text, /node_modules/);
    assert.doesNotMatch(r.text, /\.git/);
    assert.equal(r.truncated, false);
  });

  it('超过条目上限 → 截断并标注', () => {
    const big = path.join(root, 'big');
    fs.mkdirSync(big, { recursive: true });
    for (let i = 0; i < DIR_TREE_MAX_ENTRIES + 20; i += 1) {
      fs.writeFileSync(path.join(big, `f${i}.ts`), '\n', 'utf-8');
    }
    const r = buildDirTreeText(big);
    assert.equal(r.ok, true);
    if (!r.ok) return;
    assert.equal(r.truncated, true);
    assert.match(r.text, /已截断/);
  });

  it('空目录 / 全是被忽略项 → 报不可用（不是产出空摘要）', () => {
    const empty = path.join(root, 'empty');
    fs.mkdirSync(empty, { recursive: true });
    assert.equal(buildDirTreeText(empty).ok, false);
  });
});

describe('② 输出归一化', () => {
  it('整篇围栏剥掉；正文里的普通代码块保留', () => {
    assert.equal(normalizeDirAgentsOutput('```markdown\n# 目录\n- src\n```'), '# 目录\n- src');
    assert.equal(normalizeDirAgentsOutput('# 目录\n\n```bash\nnpm run build\n```'), '# 目录\n\n```bash\nnpm run build\n```');
  });

  it('空 / 超长 → null（fail-loud，不静默截断）', () => {
    assert.equal(normalizeDirAgentsOutput('   '), null);
    assert.equal(normalizeDirAgentsOutput('x'.repeat(DIR_AGENTS_MAX_CHARS + 1)), null);
  });
});

describe('③ 提示词组装', () => {
  it('缺省用内置提示词；修改模式带现有正文与人工指令', () => {
    const msgs = buildDirAgentsMessages({
      tree: 'src/',
      current: '# 旧正文',
      instruction: '补上模块职责',
    });
    assert.equal(msgs[0]?.role, 'system');
    assert.equal(msgs[0]?.content, DEFAULT_DIR_AGENTS_PROMPT);
    assert.match(String(msgs[1]?.content), /旧正文/);
    assert.match(String(msgs[1]?.content), /补上模块职责/);
    assert.match(String(msgs[1]?.content), /完整正文/);
  });
});

describe('④ 调用门禁（不发请求）', () => {
  it('未确认外发 → DIR_AGENTS_DISCLOSURE_REQUIRED', async () => {
    const noAck = { ...cfg, llm: { ...cfg.llm!, kbDisclosureAck: false } } as KiConfig;
    let called = false;
    const r = await generateDirAgents({ config: noAck, scope: 'mem' }, {
      streamFn: (() => { called = true; return fakeStream('x'); }) as any,
    });
    assert.equal(r.ok, false);
    assert.equal((r as { code: string }).code, 'DIR_AGENTS_DISCLOSURE_REQUIRED');
    assert.equal(called, false);
  });

  it('未配置模型 → DIR_AGENTS_UNAVAILABLE', async () => {
    const noLlm = { ...cfg, llm: undefined } as unknown as KiConfig;
    const r = await generateDirAgents({ config: noLlm, scope: 'mem' }, { streamFn: fakeStream('x') });
    assert.equal(r.ok, false);
    assert.equal((r as { code: string }).code, 'DIR_AGENTS_UNAVAILABLE');
  });
});

describe('⑤ 正常路径与目标校验', () => {
  it('生成：把目录树发给上游并返回草稿', async () => {
    const sink: { messages?: unknown } = {};
    const r = await generateDirAgents({ config: cfg, scope: 'mem' }, { streamFn: fakeStream('# 这是生成的说明\n- src 核心', sink) });
    assert.equal(r.ok, true);
    if (!r.ok) return;
    assert.match(r.content, /这是生成的说明/);
    const userText = String((sink.messages as Array<{ content: string }>)[1]?.content);
    assert.match(userText, /src\//, '目录树必须进 user 消息');
  });

  it('修改：instruction + current 都进消息', async () => {
    const sink: { messages?: unknown } = {};
    const r = await generateDirAgents({
      config: cfg,
      scope: 'mem',
      instruction: '删掉无关段落',
      current: '# 旧说明',
    }, { streamFn: fakeStream('# 新说明', sink) });
    assert.equal(r.ok, true);
    const userText = String((sink.messages as Array<{ content: string }>)[1]?.content);
    assert.match(userText, /旧说明/);
    assert.match(userText, /删掉无关段落/);
  });

  it('资源不存在 → DIR_AGENTS_DIR_MISSING；模型输出为空 → BAD_OUTPUT', async () => {
    const missing = await generateDirAgents({ config: cfg, scope: 'mem', resource: 'nope' }, { streamFn: fakeStream('x') });
    assert.equal(missing.ok, false);
    assert.equal((missing as { code: string }).code, 'DIR_AGENTS_DIR_MISSING');

    const bad = await generateDirAgents({ config: cfg, scope: 'mem' }, { streamFn: fakeStream('   ') });
    assert.equal(bad.ok, false);
    assert.equal((bad as { code: string }).code, 'DIR_AGENTS_BAD_OUTPUT');
  });
});
