/**
 * prompt-config 单测（对话配置层 · 批次 1）
 *
 * 验证页面默认值与模型 system 注入同源，并保留已保存的用户内容与空值。
 *
 * 其余覆盖：默认值 / 读写往返 / 校验（超长·未知名·内置不可删·重复）/
 *          服务端强制 builtin / 损坏文件回退 / 原子写保留权限 / 注入顺序。
 */

import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  ANALYSIS_TOOL_GROUPS,
  CAPABILITY_PROMPT_MAX_CHARS,
  FIND_TOOL_GROUPS,
  MAX_SKILLS,
  MCP_TOOL_GROUPS,
  MCP_TOOL_NAMES,
  PROMPT_MAX_CHARS,
  SINK_TOOL_GROUPS,
  SKILL_DESC_MAX_CHARS,
  SKILL_MAX_CHARS,
  PromptConfigError,
  buildInjectionSnapshot,
  builtinSkillDefaultContent,
  builtinSkillDefaultDescription,
  defaultPromptConfig,
  enabledSkillIds,
  findEnabledSkill,
  normalizePromptConfig,
  promptConfigPath,
  promptSnapshotBlocks,
  readPromptConfig,
  savePromptConfig,
} from '../../src/lib/chat/prompt-config.js';
import {
  DEFAULT_CHAT_PROMPT,
  HARD_RULES_BLOCK,
  RETRIEVAL_SKILL_DESCRIPTION,
  RETRIEVAL_SKILL_PROMPT,
  buildSystemMessages,
  deriveSkillSummary,
  renderSkillCatalog,
} from '../../src/lib/chat/retrieval/retrieval-skill.js';
import type { KiConfig } from '../../src/lib/config.js';

let root = '';
let cfg: KiConfig;

before(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'ki-prompt-config-'));
  // 只用到 dataDir / chatDir 两个字段，其余链路本文件不触碰
  cfg = { dataDir: path.join(root, 'kb'), chatDir: path.join(root, 'chat') } as KiConfig;
});

after(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

// ─────────────────────────────────────────────────────────────

describe('默认内容同源', () => {
  it('2026-10-13 起：恒定注入块 = 目录 → 基础提示词 → 硬性规则（**不含 skill 正文**）', () => {
    const blocks = promptSnapshotBlocks(defaultPromptConfig());
    assert.equal(blocks.length, 3);
    assert.ok(blocks[0]!.startsWith('【可用 skill】'), '目录在最前：AI 先要知道"有哪些 skill 可用"');
    assert.equal(blocks[1], DEFAULT_CHAT_PROMPT);
    assert.equal(blocks[2], HARD_RULES_BLOCK);
    assert.ok(
      !blocks.some((b) => b.includes('## 指令')),
      'skill 正文（按需加载）绝不能出现在恒定注入块里 —— 否则"按需"名存实亡',
    );
    assert.ok(blocks[2]!.includes('知识库中未找到'), '硬性反幻觉规则必须恒注入（N17 依赖）');
  });

  it('会话 prompt 非空时：注入块在前、会话 prompt 在最后（硬性规则不被用户文案覆盖）', () => {
    const convPrompt = '我的自定义系统提示';
    const msgs = buildSystemMessages(convPrompt, promptSnapshotBlocks(defaultPromptConfig()));
    assert.deepEqual(
      msgs.map((m) => m.content),
      [...promptSnapshotBlocks(defaultPromptConfig()), convPrompt],
    );
    assert.equal(msgs.at(-1)!.content, convPrompt, '会话 prompt 必须仍在最后一段');
  });

  it('文件不存在 → 默认配置且 issue 为 null（未配置是可预期状态，不是错误）', () => {
    const r = readPromptConfig(cfg);
    assert.equal(r.issue, null);
    assert.deepEqual(r.config, defaultPromptConfig());
  });
});

describe('默认值', () => {
  it('工具默认：只读全开、写入与删除全关', () => {
    const t = defaultPromptConfig().tools;
    assert.equal(t.ki_search, true);
    assert.equal(t.ki_scope_list, true);
    assert.equal(t.ki_store, false);
    assert.equal(t.ki_delete_relation, false);
    assert.equal(t.ki_group_delete_empty, false);
  });

  it('工具白名单为 18 个真实注册名（读 6 / 源码 4 / 写 6 / 删 2）', () => {
    // 2026-11-23：新增 ki_get_image（REQ-20261123-008），读 5 → 6
    // 2026-11-27：新增源码只读 4 个（REQ-20261127-001）
    assert.equal(MCP_TOOL_NAMES.length, 18);
    assert.ok(MCP_TOOL_NAMES.includes('ki_search'));
    assert.ok(MCP_TOOL_NAMES.includes('ki_get_image'));
    assert.ok(MCP_TOOL_NAMES.includes('ki_scope_list'));
    assert.ok(MCP_TOOL_NAMES.includes('ki_bulk_sync_relation'));
    assert.ok(MCP_TOOL_NAMES.includes('fs_read'));
    assert.ok(MCP_TOOL_NAMES.includes('fs_ls'));
  });

  it('AI 查找自动触发默认开启，显式 false 可关闭', () => {
    const defaults = defaultPromptConfig();
    assert.equal(defaults.find?.autoRun, true, '缺字段必须按默认开启');
    const issues: Parameters<typeof normalizePromptConfig>[1] = [];
    const normalized = normalizePromptConfig(
      { ...defaults, find: { ...defaults.find!, autoRun: false } },
      issues,
    );
    assert.deepEqual(issues, []);
    assert.equal(normalized.find?.autoRun, false);
  });

  it('MCP 创建事件后等待查找默认开启，显式 false 可关闭；缺字段沿用默认', () => {
    const defaults = defaultPromptConfig();
    assert.equal(defaults.find?.waitOnCreate, true, '缺字段必须按默认开启');
    const issues: Parameters<typeof normalizePromptConfig>[1] = [];
    const normalized = normalizePromptConfig(
      { ...defaults, find: { ...defaults.find!, waitOnCreate: false } },
      issues,
    );
    assert.deepEqual(issues, []);
    assert.equal(normalized.find?.waitOnCreate, false);
    // 旧配置（完全没有该字段）→ 读取后补默认开，与 autoRun 同一口径
    const legacyFind = { ...defaults.find! } as Record<string, unknown>;
    delete legacyFind.waitOnCreate;
    const legacy = normalizePromptConfig({ ...defaults, find: legacyFind }, []);
    assert.equal(legacy.find?.waitOnCreate, true);
  });

  it('基础规则和场景 skill 均非空，且可在配置编辑器中保存', () => {
    const defaults = defaultPromptConfig();
    assert.equal(defaults.prompt.content, DEFAULT_CHAT_PROMPT);
    assert.ok(DEFAULT_CHAT_PROMPT.trim().length > 0 && DEFAULT_CHAT_PROMPT.length <= PROMPT_MAX_CHARS);
    assert.ok(RETRIEVAL_SKILL_PROMPT.length <= SKILL_MAX_CHARS);
    const issues: Parameters<typeof normalizePromptConfig>[1] = [];
    normalizePromptConfig(defaults, issues);
    assert.deepEqual(issues, []);
  });
});

describe('读写往返', () => {
  it('已有配置：有意清空基础提示词、自定义内置 skill、禁用状态与其他 skill 不被新默认覆盖', () => {
    const input = defaultPromptConfig();
    input.prompt.content = '';
    input.skills[0]!.content = '用户自己写的检索策略';
    input.skills[0]!.enabled = false;
    // 名称自 2026-11-11 起必须英文（老配置里的中文名在保存路径靠「既有值放行」，见下方专测）
    input.skills.push({ id: 'custom', name: 'custom', description: '自定义 skill 的描述', content: '保留我的风格', builtin: false, enabled: true, at: input.prompt.at });
    const saved = savePromptConfig(cfg, input);
    const read = readPromptConfig(cfg).config;
    assert.deepEqual(read, saved);
    // 清空的基础提示词不发；停用的内置 skill 不进目录；启用的自定义 skill 只以"目录"形态出现
    assert.deepEqual(promptSnapshotBlocks(read), [
      renderSkillCatalog(read.skills)!,
      HARD_RULES_BLOCK,
    ]);
    assert.ok(promptSnapshotBlocks(read)[0]!.includes('保留我的风格') === false, '目录里只放描述，不放正文');
  });

  it('save → read 内容一致；落盘路径为 {chatDir}/prompt-config.json', () => {
    const input = {
      prompt: { content: '你是 kisearch 的知识库助手。' },
      skills: [
        { id: 'builtin-retrieval', name: 'knowledge-retrieval', content: RETRIEVAL_SKILL_PROMPT, enabled: true },
        { id: 'my-style', name: 'answer-style', content: '先给结论，再给依据。', enabled: true },
      ],
      tools: { ki_search: true, ki_store: true },
    };
    const saved = savePromptConfig(cfg, input);
    assert.equal(saved.prompt.content, '你是 kisearch 的知识库助手。');
    // 2 条提交 + 1 条内置补齐（builtin-doc-editing；见「内置 skill 缺失即补回」用例）
    assert.equal(saved.skills.length, 3);
    assert.equal(saved.tools.ki_store, true, '显式开启写入工具应被保存');

    assert.equal(promptConfigPath(cfg), path.join(root, 'chat', 'prompt-config.json'));
    assert.ok(fs.existsSync(promptConfigPath(cfg)), '配置文件应已落盘');

    const back = readPromptConfig(cfg);
    assert.equal(back.issue, null);
    assert.deepEqual(back.config, saved, '读回应与保存结果一致');
  });

  it('未显式给出的工具沿用默认值（不会被整体重置为空）', () => {
    const saved = savePromptConfig(cfg, { tools: { ki_store: true } });
    assert.equal(saved.tools.ki_store, true);
    assert.equal(saved.tools.ki_search, true, '未提及的只读工具应保持默认 true');
    assert.equal(saved.tools.ki_delete_relation, false);
  });
});

describe('校验（服务端强制）', () => {
  it('基础提示词超长 → 抛 PromptConfigError 且不落盘', () => {
    const before = fs.readFileSync(promptConfigPath(cfg), 'utf-8');
    let caught: unknown = null;
    try {
      savePromptConfig(cfg, { prompt: { content: 'x'.repeat(PROMPT_MAX_CHARS + 1) } });
    } catch (e) {
      caught = e;
    }
    assert.ok(caught instanceof PromptConfigError, `应抛 PromptConfigError，实际：${String(caught)}`);
    const err = caught as PromptConfigError;
    assert.equal(err.code, 'PROMPT_CONFIG_INVALID');
    assert.ok(err.issues.some((i) => i.path === 'prompt.content'));
    assert.equal(fs.readFileSync(promptConfigPath(cfg), 'utf-8'), before, '校验失败不得改动已有文件');
  });

  it('未知工具名 → 报错（不静默丢弃，否则拼错的名字会让人以为生效了）', () => {
    const issues: Parameters<typeof normalizePromptConfig>[1] = [];
    normalizePromptConfig({ tools: { ki_searh: true } }, issues);
    assert.ok(issues.some((i) => i.path === 'tools.ki_searh' && i.message.includes('未知工具名')));
  });

  it('内置 skill 缺失即补回默认条目（不报错：报错会让老配置整份回退默认）', () => {
    const issues: Parameters<typeof normalizePromptConfig>[1] = [];
    const out = normalizePromptConfig({ skills: [{ id: 'my-style', name: 'n', content: '' }] }, issues);
    assert.deepEqual(issues, []);
    assert.deepEqual(out.skills.map((s) => s.id), ['my-style', 'builtin-retrieval', 'builtin-doc-editing']);
    // 补齐沿用默认启用状态：第二个内置 skill 默认停用，补回不会凭空获得写库能力
    assert.equal(out.skills.find((s) => s.id === 'builtin-doc-editing')?.enabled, false);
  });

  // ─── 第二个内置 skill：doc-editing（2026-11-11）──────────────
  it('默认配置含两条内置 skill：doc-editing 默认停用、不进 AI 目录', () => {
    const d = defaultPromptConfig();
    assert.deepEqual(d.skills.map((s) => s.id), ['builtin-retrieval', 'builtin-doc-editing']);
    const doc = d.skills.find((s) => s.id === 'builtin-doc-editing')!;
    assert.equal(doc.enabled, false, '会写知识库的能力默认必须是关的');
    assert.equal(doc.name, 'doc-editing');
    assert.ok(doc.content.includes('ki_edit_relation'), '正文必须点明依赖的工具');
    assert.ok(doc.content.includes('finish') && doc.content.includes('cancel'), '正文要覆盖真实的草稿流程');
    assert.ok(!renderSkillCatalog(d.skills)!.includes('doc-editing'), '停用不进目录 = 调不到');
    assert.equal(builtinSkillDefaultContent('builtin-doc-editing'), doc.content);
    assert.equal(builtinSkillDefaultDescription('builtin-doc-editing'), doc.description);
  });

  it('老配置只有一个内置 skill → 读取补齐且 issue 为空（不得整份回退默认）', () => {
    fs.writeFileSync(promptConfigPath(cfg), JSON.stringify({
      prompt: { content: '用户自己的提示词' },
      skills: [{ id: 'builtin-retrieval', name: 'knowledge-retrieval', content: '用户改过的正文', enabled: true }],
      tools: { ki_search: true },
    }), 'utf-8');
    const r = readPromptConfig(cfg);
    assert.equal(r.issue, null, '补齐不得产生 issue（否则整份回退默认）');
    assert.deepEqual(r.config.skills.map((s) => `${s.id}:${s.enabled ? 'on' : 'off'}`), ['builtin-retrieval:on', 'builtin-doc-editing:off']);
    assert.equal(r.config.prompt.content, '用户自己的提示词', '提示词不得被覆盖');
    assert.equal(r.config.skills[0]!.content, '用户改过的正文', '正文不得被覆盖');
  });

  it('skill 启用但依赖工具未开 → 保存报错（防 API 直连绕过前端拦截）', () => {
    const issues: Parameters<typeof normalizePromptConfig>[1] = [];
    normalizePromptConfig({
      skills: [
        { id: 'builtin-retrieval', name: 'knowledge-retrieval', content: '', enabled: true },
        { id: 'builtin-doc-editing', name: 'doc-editing', content: '', enabled: true },
      ],
      tools: {},
    }, issues);
    assert.ok(issues.some((i) => i.path === 'skills' && i.message.includes('ki_edit_relation')));

    // 工具开启后放行
    const okIssues: Parameters<typeof normalizePromptConfig>[1] = [];
    const ok = normalizePromptConfig({
      skills: [
        { id: 'builtin-retrieval', name: 'knowledge-retrieval', content: '', enabled: true },
        { id: 'builtin-doc-editing', name: 'doc-editing', content: '', enabled: true },
      ],
      tools: { ki_edit_relation: true },
    }, okIssues);
    assert.deepEqual(okIssues, []);
    assert.equal(ok.skills.find((s) => s.id === 'builtin-doc-editing')?.enabled, true);
  });

  it('读取路径依赖不一致 → 就地停用该 skill 并透出原因（不报 issue）', () => {
    fs.writeFileSync(promptConfigPath(cfg), JSON.stringify({
      skills: [
        { id: 'builtin-retrieval', name: 'knowledge-retrieval', content: '', enabled: true },
        { id: 'builtin-doc-editing', name: 'doc-editing', content: '', enabled: true },
      ],
      tools: { ki_edit_relation: false },
    }), 'utf-8');
    const r = readPromptConfig(cfg);
    assert.equal(r.config.skills.find((s) => s.id === 'builtin-doc-editing')?.enabled, false, '工具没开就不能留着生效');
    assert.ok(String(r.issue).includes('ki_edit_relation'), '原因要透给界面（fail-loud + 给出路）');
  });

  it('内置 skill 可禁用（enabled:false 合法）', () => {
    const issues: Parameters<typeof normalizePromptConfig>[1] = [];
    const out = normalizePromptConfig(
      { skills: [{ id: 'builtin-retrieval', name: 'knowledge-retrieval', content: RETRIEVAL_SKILL_PROMPT, enabled: false }] },
      issues,
    );
    assert.deepEqual(issues, []);
    assert.equal(out.skills[0]!.enabled, false);
  });

  it('skill id / 名称非法或重复 → 报错', () => {
    const issues: Parameters<typeof normalizePromptConfig>[1] = [];
    normalizePromptConfig(
      {
        skills: [
          { id: 'Bad_Id', name: 'A', content: '' },
          { id: 'ok', name: '', content: '' },
          { id: 'dup', name: 'D', content: '' },
          { id: 'dup', name: 'D', content: '' },
        ],
      },
      issues,
    );
    const paths = issues.map((i) => i.path);
    assert.ok(paths.includes('skills[0].id'));
    assert.ok(paths.includes('skills[1].name'));
    assert.ok(issues.some((i) => i.message.includes('id 重复')));
  });

  it(`skill 条数上限 ${MAX_SKILLS}`, () => {
    const skills = Array.from({ length: MAX_SKILLS + 1 }, (_, i) => ({ id: `s-${i}`, name: `s${i}`, content: '' }));
    const issues: Parameters<typeof normalizePromptConfig>[1] = [];
    normalizePromptConfig({ skills }, issues);
    assert.ok(issues.some((i) => i.path === 'skills'));
  });

  it('builtin 由服务端按 id 强制（客户端传 false 也会被覆盖为 true）', () => {
    const issues: Parameters<typeof normalizePromptConfig>[1] = [];
    const out = normalizePromptConfig(
      { skills: [{ id: 'builtin-retrieval', name: '知识库检索', content: 'x', builtin: false }] },
      issues,
    );
    assert.deepEqual(issues, []);
    assert.equal(out.skills[0]!.builtin, true);
  });

  // ─── 名称必须英文（2026-11-11 用户拍板）───────────────────────
  it('内置 skill 名称由服务端强制：老配置里的中文名读回即 knowledge-retrieval', () => {
    const onDisk = { skills: [{ id: 'builtin-retrieval', name: '知识库检索', content: 'x', enabled: true }] };
    fs.writeFileSync(promptConfigPath(cfg), JSON.stringify(onDisk), 'utf-8');
    const r = readPromptConfig(cfg);
    assert.equal(r.issue, null, '老中文名不得把整份配置拖进"回退默认"');
    assert.equal(r.config.skills[0]!.name, 'knowledge-retrieval');
    assert.equal(r.config.skills[0]!.content, 'x', '迁移只动名称，正文/开关一律不碰');
  });

  it('新增 / 改名时名称非英文 → 报错（空格、中文、数字开头都被拒）', () => {
    for (const bad of ['知识库检索', 'my skill', '1st-skill', '风格']) {
      const issues: Parameters<typeof normalizePromptConfig>[1] = [];
      normalizePromptConfig({ skills: [{ id: 'builtin-retrieval', name: 'knowledge-retrieval', content: '' }, { id: 'x', name: bad, content: '' }] }, issues);
      assert.ok(
        issues.some((i) => i.path === 'skills[1].name' && i.message.includes('名称须为英文')),
        `「${bad}」应被拒，实际 issues=${JSON.stringify(issues)}`,
      );
    }
    const okIssues: Parameters<typeof normalizePromptConfig>[1] = [];
    normalizePromptConfig({ skills: [{ id: 'builtin-retrieval', name: 'knowledge-retrieval', content: '' }, { id: 'x', name: 'my_skill-2', content: '' }] }, okIssues);
    assert.deepEqual(okIssues, [], '字母开头 + 字母/数字/下划线/连字符 应合法');
  });

  it('老配置里的中文名自定义 skill：未改名时保存放行（防保存死锁），改名成中文仍拒', () => {
    const onDisk = {
      skills: [
        { id: 'builtin-retrieval', name: '知识库检索', content: 'x', enabled: true },
        { id: 'legacy', name: '老风格', content: '先给结论', enabled: true },
      ],
    };
    fs.writeFileSync(promptConfigPath(cfg), JSON.stringify(onDisk), 'utf-8');
    // ① 原样提交（只改描述）→ 放行
    const saved = savePromptConfig(cfg, {
      skills: [
        { id: 'builtin-retrieval', name: 'knowledge-retrieval', content: 'x', enabled: true },
        { id: 'legacy', name: '老风格', description: '改了描述', content: '先给结论', enabled: true },
      ],
    });
    assert.equal(saved.skills[1]!.description, '改了描述');
    // ② 改名成另一个中文名 → 拒（既有值只放行"没改名"的那种）
    const issues: Parameters<typeof normalizePromptConfig>[1] = [];
    normalizePromptConfig(
      { skills: [{ id: 'builtin-retrieval', name: 'knowledge-retrieval', content: '' }, { id: 'legacy', name: '新名字', content: '' }] },
      issues,
    );
    assert.ok(issues.some((i) => i.path === 'skills[1].name' && i.message.includes('名称须为英文')));
  });

  it('名称查重大小写不敏感（Foo 与 foo 对 AI 是同一个名字）', () => {
    const issues: Parameters<typeof normalizePromptConfig>[1] = [];
    normalizePromptConfig(
      {
        skills: [
          { id: 'builtin-retrieval', name: 'knowledge-retrieval', content: '' },
          { id: 'a', name: 'Foo', content: '' },
          { id: 'b', name: 'foo', content: '' },
        ],
      },
      issues,
    );
    assert.ok(issues.some((i) => i.path === 'skills[2].name' && i.message.includes('名称重复')));
  });
});

describe('损坏配置的回退', () => {
  it('非法 JSON → 回退默认 + issue 非空（生成链路不因此不可用）', () => {
    const file = promptConfigPath(cfg);
    fs.writeFileSync(file, '{ 这不是 JSON', 'utf-8');
    const r = readPromptConfig(cfg);
    assert.deepEqual(r.config, defaultPromptConfig());
    assert.ok(r.issue && r.issue.includes('不是合法 JSON'), `issue 应说明原因，实际：${r.issue}`);
  });

  it('JSON 合法但字段非法 → 回退默认 + issue 非空', () => {
    fs.writeFileSync(promptConfigPath(cfg), JSON.stringify({ skills: [{ id: 'BAD', name: '', content: '' }] }), 'utf-8');
    const r = readPromptConfig(cfg);
    assert.deepEqual(r.config, defaultPromptConfig());
    assert.ok(r.issue && r.issue.includes('已回退默认'));
  });
});

describe('写入的原子性与权限', () => {
  it('保留原文件权限（0600 不被降级为 0644）', () => {
    savePromptConfig(cfg, { prompt: { content: 'a' } });
    const file = promptConfigPath(cfg);
    fs.chmodSync(file, 0o600);
    savePromptConfig(cfg, { prompt: { content: 'b' } });
    const mode = fs.statSync(file).mode & 0o777;
    assert.equal(mode, 0o600, `权限应保持 0600，实际 ${mode.toString(8)}`);
    assert.equal(JSON.parse(fs.readFileSync(file, 'utf-8')).prompt.content, 'b');
  });
});

describe('注入顺序（恒注入块 · 2026-10-13 改口径）', () => {
  it('目录 → 基础提示词 → 硬性规则；停用项不进目录、空块不发', () => {
    const issues: Parameters<typeof normalizePromptConfig>[1] = [];
    const cfg2 = normalizePromptConfig(
      {
        prompt: { content: '基础提示词' },
        skills: [
          { id: 'builtin-retrieval', name: 'knowledge-retrieval', description: '检索知识库', content: RETRIEVAL_SKILL_PROMPT, enabled: true },
          { id: 'empty-one', name: 'empty', content: '   ', enabled: true },
          { id: 'style', name: 'my-style', description: '按我的风格回答', content: '先给结论', enabled: true },
          { id: 'off', name: 'off-skill', description: '不该出现', content: '不该出现', enabled: false },
        ],
      },
      issues,
    );
    assert.deepEqual(issues, []);
    const blocks = promptSnapshotBlocks(cfg2);
    assert.equal(blocks.length, 3);
    const catalog = blocks[0]!;
    assert.ok(catalog.includes('knowledge-retrieval（builtin-retrieval）：检索知识库'));
    assert.ok(catalog.includes('my-style（style）：按我的风格回答'));
    assert.ok(catalog.includes('（未填写描述）'), '空描述的条目仍进目录（否则 AI 永远不知道它存在）');
    assert.ok(!catalog.includes('off-skill'), '停用的 skill 不进目录 = 调不到');
    assert.equal(blocks[1], '基础提示词');
    assert.equal(blocks[2], HARD_RULES_BLOCK);
  });
});

describe('skill 描述（SKILL.md 规范，2026-10-13 新增）', () => {
  it('默认内置 skill 带描述；描述与正文是两份内容（描述进目录，正文按需加载）', () => {
    const s = defaultPromptConfig().skills[0]!;
    assert.equal(s.description, RETRIEVAL_SKILL_DESCRIPTION);
    assert.equal(builtinSkillDefaultDescription('builtin-retrieval'), RETRIEVAL_SKILL_DESCRIPTION);
    assert.equal(builtinSkillDefaultDescription('other'), null);
    assert.ok(s.description.length <= 120, '描述应落在建议长度内（1-2 句，避免清单里被截断）');
    assert.notEqual(s.description, s.content);
  });

  it('缺失描述 → 归一化为空串且不报错（旧配置兼容）', () => {
    const issues: Parameters<typeof normalizePromptConfig>[1] = [];
    const out = normalizePromptConfig(
      { skills: [{ id: 'builtin-retrieval', name: '知识库检索', content: RETRIEVAL_SKILL_PROMPT }] },
      issues,
    );
    assert.deepEqual(issues, []);
    assert.equal(out.skills[0]!.description, '');
  });

  it(`描述超 ${SKILL_DESC_MAX_CHARS} 字 → 报错（不静默截断）`, () => {
    const issues: Parameters<typeof normalizePromptConfig>[1] = [];
    normalizePromptConfig(
      { skills: [{ id: 'builtin-retrieval', name: 'n', description: 'x'.repeat(SKILL_DESC_MAX_CHARS + 1), content: '' }] },
      issues,
    );
    assert.ok(issues.some((i) => i.path === 'skills[0].description' && i.message.includes('描述不得超过')));
  });

  it('描述落盘 → 读回一致', () => {
    const saved = savePromptConfig(cfg, {
      skills: [{ id: 'builtin-retrieval', name: '知识库检索', description: '库内事实与排障。触发："查知识库"。', content: 'x' }],
    });
    assert.equal(saved.skills[0]!.description, '库内事实与排障。触发："查知识库"。');
    assert.equal(readPromptConfig(cfg).config.skills[0]!.description, saved.skills[0]!.description);
  });
});

describe('目录与快照（恒注入的内容与形状）', () => {
  it('目录带 id（调用键）+ 名称 + 描述，并写明"未加载的正文不可见"', () => {
    const catalog = renderSkillCatalog(defaultPromptConfig().skills)!;
    assert.ok(catalog.includes('builtin-retrieval'), 'id 是 use_skill 的调用键，必须出现');
    assert.ok(catalog.includes('knowledge-retrieval'), '名称必须是英文（2026-11-11 口径）');
    assert.ok(catalog.includes(RETRIEVAL_SKILL_DESCRIPTION));
    assert.ok(catalog.includes('use_skill'));
    assert.ok(catalog.includes('未加载的 skill 正文不在本次上下文中'), '必须防止模型凭名称编造规则');
  });

  it('全部停用 → null（调用方据此不注入空块）', () => {
    const skills = defaultPromptConfig().skills.map((s) => ({ ...s, enabled: false }));
    assert.equal(renderSkillCatalog(skills), null);
  });

  it('描述缺失时回退正文摘要（取「用途：」/「**目的**：」首句，≤120 字）', () => {
    const summary = deriveSkillSummary(RETRIEVAL_SKILL_PROMPT);
    assert.ok(summary.startsWith('用当前知识库中的可核对片段'), `实际：${summary}`);
    assert.ok(summary.length <= 121);
    assert.equal(deriveSkillSummary('# 标题\n\n**目的**：干这件事。细节略。'), '干这件事。');
    assert.equal(deriveSkillSummary('用途：查东西。补充说明。'), '查东西。');
  });

  it('快照：目录 + 提示词 + 硬规则 + 启用 id 列表，**绝不含 skill 正文**', () => {
    const snap = buildInjectionSnapshot(defaultPromptConfig(), '2026-10-13T00:00:00.000Z');
    assert.equal(snap.version, 1);
    assert.equal(snap.at, '2026-10-13T00:00:00.000Z');
    assert.deepEqual(snap.skillIds, ['builtin-retrieval']);
    assert.equal(snap.blocks.length, 3);
    assert.ok(!JSON.stringify(snap).includes('## 指令'), '快照含正文会把会话文件撑爆（护栏 #4）');
  });

  it('enabledSkillIds / findEnabledSkill：停用即不可调用', () => {
    const cfg2 = defaultPromptConfig();
    cfg2.skills[0]!.enabled = false;
    assert.deepEqual(enabledSkillIds(cfg2), []);
    assert.equal(findEnabledSkill(cfg2, 'builtin-retrieval'), null);
    cfg2.skills[0]!.enabled = true;
    assert.equal(findEnabledSkill(cfg2, 'builtin-retrieval')?.name, 'knowledge-retrieval');
    assert.equal(findEnabledSkill(cfg2, 'nope'), null);
  });
});

// ─────────────────────────────────────────────────────────────

describe('接入后：buildSystemMessages 渲染注入块（2026-10-13 改口径）', () => {
  it('不带块参数（兜底形态）：基础提示词 + 硬性规则，**没有 skill 正文**', () => {
    assert.deepEqual(
      buildSystemMessages('会话提示').map((m) => m.content),
      [DEFAULT_CHAT_PROMPT, HARD_RULES_BLOCK, '会话提示'],
    );
  });

  it('注入顺序：目录 → 基础提示词 → 硬性规则 → 会话 prompt', () => {
    const cfg = defaultPromptConfig();
    cfg.prompt.content = '基础提示词内容';
    cfg.skills.push({
      id: 'user-a', name: 'A', description: '用户 skill A 的描述', content: '用户 skill A 正文', builtin: false, enabled: true, at: cfg.prompt.at,
    });
    const msgs = buildSystemMessages('会话提示', promptSnapshotBlocks(cfg));
    const contents = msgs.map((m) => m.content);
    assert.equal(contents.length, 4);
    assert.ok(contents[0]!.includes('用户 skill A 的描述'));
    assert.ok(!contents[0]!.includes('用户 skill A 正文'), '目录里不得出现正文');
    assert.equal(contents[1], '基础提示词内容');
    assert.equal(contents[2], HARD_RULES_BLOCK, '硬性规则必须在会话 prompt 之前');
    assert.equal(contents[3], '会话提示');
    assert.ok(msgs.every((m) => m.role === 'system' && m.content.trim().length > 0), '不留空 system 消息');
  });

  it('停用的 skill 不进目录；纯空白块不发', () => {
    const cfg = defaultPromptConfig();
    cfg.skills.push(
      { id: 'off', name: '停用', description: '不该出现', content: '不该出现', builtin: false, enabled: false, at: cfg.prompt.at },
    );
    const contents = buildSystemMessages('', promptSnapshotBlocks(cfg)).map((m) => m.content);
    assert.equal(contents.length, 3);
    assert.ok(!contents.join('\n').includes('不该出现'));
  });

  it('显式传空块数组 → 只剩会话 prompt（调用方保留"清空注入"的能力）', () => {
    assert.deepEqual(buildSystemMessages('仅会话提示', []).map((m) => m.content), ['仅会话提示']);
  });
});

// ─────────────────────────────────────────────────────────────

/**
 * 能力级提示词（AI 分析 / AI 查找，2026-11-15）
 *
 * 这两条的核心风险**不是功能**（当前都没有消费方），而是"提前设计的可选字段"不能连累已有配置：
 * 读取路径非法时必须只忽略该字段，绝不能触发「任一字段非法 → 整份回退默认」。
 */
describe('能力级提示词（analysisPrompt / findPrompt）', () => {
  it('默认配置带两个非空提示词，且 save → read 往返一致（时间戳由服务端覆盖）', () => {
    const base = defaultPromptConfig();
    assert.ok(base.analysisPrompt!.content.length > 0);
    assert.ok(base.findPrompt!.content.length > 0);

    const saved = savePromptConfig(cfg, {
      analysisPrompt: { content: '我的分析提示词', at: '1970-01-01T00:00:00.000Z' },
      findPrompt: { content: '我的查找提示词' },
    });
    assert.equal(saved.analysisPrompt!.content, '我的分析提示词');
    assert.equal(saved.findPrompt!.content, '我的查找提示词');
    assert.notEqual(saved.analysisPrompt!.at, '1970-01-01T00:00:00.000Z', '时间戳必须由服务端打');

    const back = readPromptConfig(cfg);
    assert.equal(back.issue, null);
    assert.deepEqual(back.config, saved);
  });

  it('只提交其中一个 → 另一个**沿用磁盘现值**（缺键 ≠ 回默认，更 ≠ 清空）', () => {
    const saved = savePromptConfig(cfg, { analysisPrompt: { content: '只改分析' } });
    assert.equal(saved.analysisPrompt!.content, '只改分析');
    // 2026-11-15 修订：缺键语义由「回落内置默认」改为「本次不涉及」——
    // 前者会让旧标签页的一次保存把用户写的提示词重置（见下一条 ★ 用例）。
    assert.equal(saved.findPrompt!.content, '我的查找提示词', '应保留上一条用例写入的磁盘值');
  });

  it('★ 读取路径非法 → 只忽略该字段，其余配置照常（不得整份回退默认）', () => {
    fs.writeFileSync(promptConfigPath(cfg), JSON.stringify({
      prompt: { content: '用户自己的对话提示词' },
      analysisPrompt: { content: 42 },
      findPrompt: 'not-an-object',
    }), 'utf-8');
    const r = readPromptConfig(cfg);
    assert.equal(r.config.prompt.content, '用户自己的对话提示词', '不得整份回退默认（护栏 #3）');
    assert.equal(r.config.analysisPrompt!.content, defaultPromptConfig().analysisPrompt!.content, '非法字段回落内置');
    assert.ok(r.issue && r.issue.includes('analysisPrompt'), `issue 应点名被忽略的字段，实际：${r.issue}`);
  });

  it('★ 保存路径非法 → 400 且指出字段（不落盘、不静默丢弃）', () => {
    assert.throws(
      () => savePromptConfig(cfg, { analysisPrompt: { content: 'x'.repeat(CAPABILITY_PROMPT_MAX_CHARS + 1) } }),
      (err: unknown) => err instanceof PromptConfigError
        && err.issues.some((i) => i.path === 'analysisPrompt'),
    );
  });

  it('老配置缺该字段 → 读回内置文案；显式空串才是"空"', () => {
    fs.writeFileSync(promptConfigPath(cfg), JSON.stringify({ prompt: { content: '老配置' } }), 'utf-8');
    const r = readPromptConfig(cfg);
    assert.equal(r.issue, null);
    assert.equal(r.config.analysisPrompt!.content, defaultPromptConfig().analysisPrompt!.content);

    const saved = savePromptConfig(cfg, { analysisPrompt: { content: '' }, findPrompt: { content: '' } });
    assert.equal(saved.analysisPrompt!.content, '', '显式空串 = 用户主动清空，不是回默认');
  });

  /**
   * ★ 旧前端兼容（2026-11-15）：PUT 是整份替换，旧 bundle 的请求体里没有这两个键。
   *   若走"缺键 = 内置默认"，那么「在一个没刷新的旧标签页里改一下工具开关」
   *   就会把用户写好的分析提示词静默重置 —— 保存成功、无任何提示，属最难排查的丢失。
   */
  it('★ 入参缺该键 → 沿用磁盘现值（旧前端保存不得重置能力级提示词）', () => {
    savePromptConfig(cfg, { analysisPrompt: { content: '用户写好的分析提示词' } });
    // 模拟旧前端：请求体里完全没有 analysisPrompt / findPrompt
    const saved = savePromptConfig(cfg, { prompt: { content: '只改基础提示词' }, tools: { ki_search: false } });
    assert.equal(saved.analysisPrompt!.content, '用户写好的分析提示词', '缺键不得写成内置默认');
    assert.equal(saved.prompt.content, '只改基础提示词', '其它字段仍按提交覆盖');
  });
});

describe('AI 分析独立配置域（REQ-20261113-003 · S-01）', () => {
  it('默认配置带独立 analysis 域：8 个只读工具全开、写入组默认关、含 builtin-code-locate skill', () => {
    const base = defaultPromptConfig();
    assert.ok(base.analysis, '应包含 analysis 域');
    assert.equal(base.analysis!.skills.length, 1);
    assert.equal(base.analysis!.skills[0]!.id, 'builtin-code-locate');
    assert.equal(base.analysis!.skills[0]!.name, 'code-locate');
    assert.equal(base.analysis!.skills[0]!.enabled, true);
    for (const tool of ['fs_read', 'fs_grep', 'fs_find', 'fs_ls', 'ki_get_module_info', 'ki_search', 'ki_group_list', 'ki_tag_list']) {
      assert.equal(base.analysis!.tools[tool], true, `${tool} 默认应开启`);
    }
    // REQ-20261123-004：写入是危险组，默认必须关 —— 防「新增工具即默认授权」
    for (const tool of ['ki_store', 'ki_sync_relation', 'ki_bulk_sync_relation', 'ki_group_create']) {
      assert.equal(base.analysis!.tools[tool], false, `${tool} 默认必须关闭（危险组）`);
    }
    // 刻意不纳入分析面的四个工具：连开关都不该出现
    for (const tool of ['ki_delete_relation', 'ki_group_delete_empty', 'ki_bulk_store', 'ki_edit_relation']) {
      assert.equal(base.analysis!.tools[tool], undefined, `${tool} 不应登记进分析工具面`);
    }
    // REQ-20261127-001：对话侧源码只读默认开，与分析侧各自独立
    assert.equal(base.tools['fs_read'], true, '对话 tools 默认应开启 fs_read');
  });

  it('旧配置（analysis.tools 无写入键）升级后写工具为关 —— 缺键不得视作开启', () => {
    // 模拟升级前落盘的配置：只有 8 个只读工具键
    fs.writeFileSync(promptConfigPath(cfg), JSON.stringify({
      analysis: {
        tools: {
          fs_read: true, fs_grep: true, fs_find: true, fs_ls: true,
          ki_get_module_info: true, ki_search: true, ki_group_list: true, ki_tag_list: true,
        },
      },
    }), 'utf-8');
    const r = readPromptConfig(cfg);
    assert.equal(r.issue, null);
    for (const tool of ['ki_store', 'ki_sync_relation', 'ki_bulk_sync_relation', 'ki_group_create']) {
      assert.equal(r.config.analysis!.tools[tool], false, `${tool} 缺键必须回落为关`);
    }
  });

  it('内置 code-locate 带「先查知识库」纪律（不再把检索写成可选步骤）', () => {
    const content = defaultPromptConfig().analysis!.skills[0]!.content;
    /*
     * 2026-11-19 真机 #48：33 轮 60 次调用全是 fs_*，一次 ki_search 都没发。
     * 原因是「无文档时可用 ki_search」被写成可选建议，且正文按需加载从不生效。
     * 现在正文常驻 + 检索写成每轮必做，这里钉住关键措辞，防止改回去。
     */
    assert.ok(content.includes('先看预取清单'), '必须让模型先吃程序预取的清单');
    assert.ok(content.includes('ki_search'), '必须点名检索工具（预取不可用时的兜底）');
    assert.ok(content.includes('次数你判断'), '检索次数交给模型判断，不再写死硬限制');
    assert.ok(content.includes('limit: 5'), '检索口径要写死（limit），避免模型随手放大');
    assert.ok(content.includes('unconfirmed'), '0 命中要留痕到 unconfirmed，不能静默跳过');
    assert.equal(content.includes('至少检索 2 次'), false, '硬限制已撤回：改由程序预取保证确定性');
    // REQ-20261123-004：写入工具默认关，靠正文约束「什么时候才写」
    assert.ok(content.includes('写入知识库的纪律'), '必须含写入章节');
    assert.ok(content.includes('写前必读'), '写前必须读同名文档，避免覆盖人工内容');
    assert.ok(content.includes('最多写 3 篇'), '写入要有上限，避免模型批量刷库');
    // 四个写工具的分工与落点（2026-11-23 补齐）：没有这些，模型只知道「可以写」而不知道「写哪 / 何时批量 / 何时建组」
    assert.ok(content.includes('**落点**'), '必须说明写到哪个 group');
    assert.ok(content.includes('批量判据'), '必须给出 sync / bulk 的选用判据');
    assert.ok(content.includes('不要先调 `ki_group_create`'), 'sync 会自动补建 Group，避免多建空组');
    assert.ok(content.includes('不要复制整篇源码'), '写入内容口径：结论 + 证据，不搬源码');
  });

  it('targetDirs 只认 byScope（旧 defaultDir 静默忽略），拒绝相对路径与系统敏感路径', () => {
    const legacyDirs = { defaultDir: '/tmp/default-repo', byScope: { mem: '/root/knowledge-indexer' } };
    const saved = savePromptConfig(cfg, {
      analysis: {
        // 2026-12-14：默认目录已废弃 —— 提交它不报错，但不会被保存
        targetDirs: legacyDirs,
        prompt: { content: '自定义分析提示' },
        skills: [{ id: 'builtin-code-locate', name: 'code-locate', description: 'd', content: 'c', enabled: true }],
        tools: { fs_read: true, fs_grep: true },
      },
    });
    assert.equal(saved.analysis!.targetDirs!.byScope.mem, '/root/knowledge-indexer');
    assert.equal('defaultDir' in saved.analysis!.targetDirs!, false, '旧 defaultDir 不得写回');
    assert.equal('defaultDir' in (saved.shared!.targetDirs as Record<string, unknown>), false);

    assert.throws(
      () => savePromptConfig(cfg, { analysis: { targetDirs: { byScope: { mem: 'relative/path' } } } }),
      (err: unknown) => err instanceof PromptConfigError && err.issues.some((i) => i.path === 'analysis.targetDirs.byScope.mem'),
    );
    assert.throws(
      () => savePromptConfig(cfg, { analysis: { targetDirs: { byScope: { mem: '/proc/1' } } } }),
      (err: unknown) => err instanceof PromptConfigError && err.issues.some((i) => i.path === 'analysis.targetDirs.byScope.mem'),
    );
  });

  it('已取消的预算字段（maxRounds / maxFiles）静默忽略：提交不报错、不落盘', () => {
    const dirty = {
      analysis: {
        targetDirs: { byScope: {} },
        prompt: { content: '旧配置残留预算字段' },
        skills: [],
        tools: {},
        maxRounds: 8,
        maxFiles: 12,
      },
    } as unknown as Parameters<typeof savePromptConfig>[1];
    const saved = savePromptConfig(cfg, dirty);
    const persisted = saved.analysis as Record<string, unknown>;
    assert.equal(persisted.maxRounds, undefined, '旧字段不得写回磁盘');
    assert.equal(persisted.maxFiles, undefined);
  });

  it('读取老配置（仅 analysisPrompt 无 analysis）平滑承接；analysis 字段损坏只降级对应项', () => {
    fs.writeFileSync(promptConfigPath(cfg), JSON.stringify({
      prompt: { content: '老对话提示词' },
      analysisPrompt: { content: '老用户预设分析提示词' },
    }), 'utf-8');
    const r1 = readPromptConfig(cfg);
    assert.equal(r1.issue, null);
    assert.equal(r1.config.analysis!.prompt.content, '老用户预设分析提示词');

    fs.writeFileSync(promptConfigPath(cfg), JSON.stringify({
      prompt: { content: '我的对话提示词' },
      // 用真正非法的字段（byScope 类型错）验证"analysis 非法不连累对话"；
      // 旧 defaultDir 已废弃，写坏它不再算非法（另见下一条断言）。
      analysis: { targetDirs: { byScope: 'bad' }, maxRounds: 999 },
    }), 'utf-8');
    const r2 = readPromptConfig(cfg);
    assert.equal(r2.config.prompt.content, '我的对话提示词', 'analysis 非法不得连累对话配置');
    assert.ok(r2.issue && r2.issue.includes('analysis.targetDirs.byScope'));

    // 旧 defaultDir 写坏也不再报 issue（读取时静默忽略）
    fs.writeFileSync(promptConfigPath(cfg), JSON.stringify({
      prompt: { content: '我的对话提示词' },
      analysis: { targetDirs: { defaultDir: 'bad-rel', byScope: {} } },
    }), 'utf-8');
    const r3 = readPromptConfig(cfg);
    assert.equal(r3.issue, null, '废弃字段不得让整份配置看起来坏了');
  });

  it('关闭 fs_read 同时启用 builtin-code-locate → 保存 400 / 读取软停用', () => {
    assert.throws(
      () => savePromptConfig(cfg, {
        analysis: {
          targetDirs: { byScope: {} },
          prompt: { content: 'ok' },
          skills: [{ id: 'builtin-code-locate', name: 'code-locate', description: 'd', content: 'c', enabled: true }],
          tools: { fs_read: false },
        },
      }),
      (err: unknown) => err instanceof PromptConfigError && err.issues.some((i) => i.path === 'analysis.skills'),
    );

    fs.writeFileSync(promptConfigPath(cfg), JSON.stringify({
      prompt: { content: '对话提示' },
      analysis: {
        targetDirs: { byScope: {} },
        prompt: { content: '分析提示' },
        skills: [{ id: 'builtin-code-locate', name: 'code-locate', description: 'd', content: 'c', enabled: true }],
        tools: { fs_read: false },
      },
    }), 'utf-8');
    const r = readPromptConfig(cfg);
    assert.equal(r.config.analysis!.skills[0]!.enabled, false);
    assert.ok(r.issue && r.issue.includes('fs_read'));
  });
});

describe('内置条目「未改动则跟随代码升级」（2026-11-19）', () => {
  const writeRaw = (obj: unknown): void => {
    fs.writeFileSync(promptConfigPath(cfg), JSON.stringify(obj, null, 2), 'utf-8');
  };
  const base = defaultPromptConfig();

  it('保存：与代码默认一致 → edited=false；改过 → edited=true', () => {
    const saved = savePromptConfig(cfg, { prompt: { content: DEFAULT_CHAT_PROMPT } });
    assert.equal(saved.prompt.edited, false, '未改过的内置提示词应标记为可跟随升级');

    const custom = `${DEFAULT_CHAT_PROMPT}\n补充一句。`;
    const saved2 = savePromptConfig(cfg, { prompt: { content: custom } });
    assert.equal(saved2.prompt.edited, true, '改过就要钉住，不能被代码默认覆盖');
    assert.equal(saved2.prompt.content, custom);
  });

  it('读取：edited=false 的内置条目换成代码最新默认（四个域都算）', () => {
    writeRaw({
      version: 1,
      prompt: { content: '旧的基础提示词', at: '2020-01-01T00:00:00.000Z', edited: false },
      skills: [{ id: 'builtin-retrieval', name: 'knowledge-retrieval', description: '旧描述', content: '旧正文', enabled: true, edited: false }],
      analysis: {
        prompt: { content: '旧的分析提示词', at: '2020-01-01T00:00:00.000Z', edited: false },
        skills: [{ id: 'builtin-code-locate', name: 'code-locate', description: '旧描述', content: '旧正文', enabled: true, edited: false }],
        targetDirs: { byScope: {} },
      },
    });
    const { config } = readPromptConfig(cfg);
    assert.equal(config.prompt.content, DEFAULT_CHAT_PROMPT, 'AI 对话基础提示词应跟随代码升级');
    assert.equal(config.skills.find((s) => s.id === 'builtin-retrieval')!.content, RETRIEVAL_SKILL_PROMPT);
    assert.equal(config.analysis!.prompt.content, base.analysis!.prompt.content, 'AI 分析提示词应跟随代码升级');
    assert.equal(
      config.analysis!.skills.find((s) => s.id === 'builtin-code-locate')!.content,
      base.analysis!.skills[0]!.content,
      'AI 分析内置 skill 正文应跟随代码升级',
    );
  });

  it('读取：edited=true 或历史配置（无该字段）一律保留用户内容', () => {
    writeRaw({
      version: 1,
      prompt: { content: '我改过的提示词', at: '2020-01-01T00:00:00.000Z', edited: true },
      skills: [{ id: 'builtin-retrieval', name: 'knowledge-retrieval', description: '我改的描述', content: '我改的正文', enabled: true, edited: true }],
    });
    const kept = readPromptConfig(cfg).config;
    assert.equal(kept.prompt.content, '我改过的提示词');
    assert.equal(kept.skills.find((s) => s.id === 'builtin-retrieval')!.content, '我改的正文');

    // 历史配置：没有 edited 字段 → 同样保留（保守，不猜用户改没改过）
    writeRaw({
      version: 1,
      prompt: { content: '历史提示词', at: '2020-01-01T00:00:00.000Z' },
      skills: [{ id: 'builtin-retrieval', name: 'knowledge-retrieval', description: '历史描述', content: '历史正文', enabled: true }],
    });
    const legacy = readPromptConfig(cfg).config;
    assert.equal(legacy.prompt.content, '历史提示词');
    assert.equal(legacy.skills.find((s) => s.id === 'builtin-retrieval')!.content, '历史正文');
  });

  it('保存：页面拿着旧快照保存，不得把"未知"钉成 edited=true', () => {
    /*
     * 真机症状：设置页在代码升级前打开（里面是旧正文），用户只改了个无关开关就保存，
     * 旧正文被写成 edited:true → 从此永久停止跟随升级。
     */
    writeRaw({
      version: 1,
      prompt: { content: '升级前的旧提示词', at: '2020-01-01T00:00:00.000Z' },
      skills: [{ id: 'builtin-retrieval', name: 'knowledge-retrieval', description: '旧描述', content: '旧正文', enabled: true }],
    });
    // 用户没动正文，原样提交回来
    const saved = savePromptConfig(cfg, {
      prompt: { content: '升级前的旧提示词' },
      skills: [{ id: 'builtin-retrieval', name: 'knowledge-retrieval', description: '旧描述', content: '旧正文', enabled: true }],
    });
    assert.equal(saved.prompt.edited, undefined, '没动过的旧快照应保持"未知"，界面继续提示内置已更新');
    assert.equal(
      saved.skills.find((s) => s.id === 'builtin-retrieval')!.edited,
      undefined,
      '内置 skill 同理：内容与描述都没变就不该判成改过',
    );

    // 真改了正文 → 才算改过
    const edited = savePromptConfig(cfg, {
      prompt: { content: '升级前的旧提示词 + 我加的一句' },
    });
    assert.equal(edited.prompt.edited, true, '内容真的变了才钉住');
  });

  it('读取：历史配置内容恰好等于默认 → 补 edited=false（下次保存即跟随升级）', () => {
    writeRaw({ version: 1, prompt: { content: DEFAULT_CHAT_PROMPT, at: '2020-01-01T00:00:00.000Z' } });
    const { config } = readPromptConfig(cfg);
    assert.equal(config.prompt.edited, false, '内容等于默认时没有理由判成"用户改过"');
    assert.equal(
      config.skills.find((s) => s.id === 'builtin-retrieval')!.edited,
      false,
      '内置 skill 同理：内容/描述都等于默认就补标记',
    );
  });
});

describe('源码只读组：整套开关标记（2026-12-11 · 事件 #143）', () => {
  it('对话 code 组与分析 code-read 组都标 atomic，且组内工具一致', () => {
    const chatCode = MCP_TOOL_GROUPS.find((g) => g.key === 'code');
    const analysisCode = ANALYSIS_TOOL_GROUPS.find((g) => g.key === 'code-read');
    assert.ok(chatCode, '对话侧源码只读组必须存在');
    assert.ok(analysisCode, '分析侧源码只读组必须存在');
    assert.equal(chatCode.atomic, true, '对话侧源码只读必须整组一个开关');
    assert.equal(analysisCode.atomic, true, '分析侧源码只读必须整组一个开关');
    assert.deepEqual([...chatCode.names], ['fs_read', 'fs_grep', 'fs_find', 'fs_ls']);
    assert.deepEqual([...analysisCode.names], [...chatCode.names], '两侧组内工具必须一致，否则"组开关"语义不同');
  });

  it('沉淀 fs 组同样标 atomic（三处同一口径）', () => {
    assert.equal(SINK_TOOL_GROUPS.fs.atomic, true);
    assert.deepEqual([...SINK_TOOL_GROUPS.fs.tools], ['fs_read', 'fs_grep', 'fs_find', 'fs_ls']);
  });

  it('其它组不得标 atomic：危险组与知识库只读仍需逐行取舍', () => {
    for (const g of MCP_TOOL_GROUPS.filter((x) => x.key !== 'code')) {
      assert.notEqual(g.atomic, true, `${g.key} 不应是原子组`);
    }
    for (const g of ANALYSIS_TOOL_GROUPS.filter((x) => x.key !== 'code-read')) {
      assert.notEqual(g.atomic, true, `${g.key} 不应是原子组`);
    }
    for (const g of FIND_TOOL_GROUPS) {
      assert.notEqual(g.atomic, true, `查找侧 ${g.key} 不折（不含 fs_*）`);
    }
    for (const key of ['kb-read', 'wiki-write', 'event-edit', 'delete'] as const) {
      assert.notEqual(SINK_TOOL_GROUPS[key].atomic, true, `沉淀侧 ${key} 不应是原子组`);
    }
  });

  it('原子组不得同时是危险组（组开关没有危险确认通道）', () => {
    for (const g of MCP_TOOL_GROUPS.filter((x) => x.atomic === true)) {
      assert.notEqual(g.danger, true, `对话 ${g.key}：atomic + danger 会绕过二次确认`);
    }
    for (const g of ANALYSIS_TOOL_GROUPS.filter((x) => x.atomic === true)) {
      assert.notEqual(g.danger, true, `分析 ${g.key}：atomic + danger 会绕过二次确认`);
    }
    // `ToolsSection` 还有一道结构化兜底：danger 组即使标 atomic 也退回逐行
  });
});
