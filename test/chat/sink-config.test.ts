/**
 * sink-config.test.ts —— AI 沉淀配置域（B7 · S-05）
 *
 * 覆盖口径（每一项都对应一条会「静默丢配置」的坑）：
 *   ① 默认：五组全开 / 自动开 / 删除需确认 / 内置提示词；
 *   ② 老配置（无 sink 键）读取 → 默认补齐，**不报 issue**（否则整份回退默认会连累对话配置）；
 *   ③ 读取路径字段非法 → 只忽略该项（softNotes），提示词等其余内容照常读出；
 *   ④ 保存路径字段非法 → 400（不落盘）；
 *   ⑤ 保存往返一致（自定义提示词 + 关掉自动 + 关掉一组工具）；
 *   ⑥ 旧前端整份提交不带 sink → 沿用磁盘既有域（不复位用户开关）；
 *   ⑦ `isSinkToolOn`：按组判定、未知工具默认关。
 *
 * 运行：env -u NODE_OPTIONS -u BASH_ENV npx jiti test/chat/sink-config.test.ts
 */

import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ki-sink-config-'));
const configPath = path.join(tmpDir, 'config.json');
fs.writeFileSync(configPath, JSON.stringify({
  dataDir: path.join(tmpDir, 'kb'),
  vectorDir: path.join(tmpDir, 'vector'),
  backupDir: path.join(tmpDir, 'backup'),
  scopes: {},
}), 'utf-8');
process.env.KI_CONFIG_PATH = configPath;
process.env.KI_HOME = path.join(tmpDir, 'ki-home');

type Lib = typeof import('../../src/lib/chat/prompt-config.js');
type ConfigLib = typeof import('../../src/lib/config.js');

let pc: Lib;
let cfgLib: ConfigLib;

function read() {
  cfgLib.resetConfigCache();
  return pc.readPromptConfig(cfgLib.loadConfig());
}

before(async () => {
  cfgLib = await import('../../src/lib/config.js');
  pc = await import('../../src/lib/chat/prompt-config.js');
  cfgLib.resetConfigCache();
});

after(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe('默认与读取兼容', () => {
  it('默认：五组全开 / 自动开 / 删除确认开 / 提示词为内置文案', () => {
    const def = pc.defaultSinkConfig();
    assert.equal(def.autoRun, true);
    assert.equal(def.confirmDelete, true);
    // 2026-12-08：配置粒度改为工具级（分组只做展示）
    assert.equal(Object.keys(def.tools).length, 13);
    assert.equal(def.tools.fs_read, true);
    assert.equal(def.tools.ki_sink_delete, true);
    assert.equal(def.prompt.content, pc.DEFAULT_SINK_PROMPT);
    assert.deepEqual(pc.defaultPromptConfig().sink, def);
  });

  it('老配置（无 sink 键）→ 默认补齐且无 issue', () => {
    const res = read();
    assert.equal(res.issue, null);
    assert.equal(res.config.sink?.autoRun, true);
    assert.equal(res.config.sink?.tools.ki_search, true);
  });
});

describe('读取路径：软降级', () => {
  it('toolGroups.fs 非法 → 只忽略该项，自定义提示词仍读出', () => {
    // 先写一个带合法 sink 的文件，再手改坏一个字段（模拟用户/旧版本写坏）
    pc.savePromptConfig(cfgLib.loadConfig(), {
      prompt: { content: '对话提示词-自定义' },
      sink: { prompt: { content: '沉淀提示词-自定义' }, autoRun: false },
    });
    const file = path.join(tmpDir, 'chat', 'prompt-config.json');
    assert.equal(fs.existsSync(file), true, 'chatDir 应在临时目录内');
    const disk = JSON.parse(fs.readFileSync(file, 'utf-8')) as Record<string, any>;
    disk.sink.tools = { fs_read: 'not-a-boolean' };
    fs.writeFileSync(file, JSON.stringify(disk), 'utf-8');

    const res = read();
    assert.equal(res.config.prompt.content, '对话提示词-自定义', '不得整份回退默认');
    assert.equal(res.config.sink?.prompt.content, '沉淀提示词-自定义');
    assert.equal(res.config.sink?.autoRun, false);
    assert.equal(res.config.sink?.tools.fs_read, true, '非法值回退默认（开）');
    assert.equal(typeof res.issue, 'string');
    assert.match(res.issue!, /sink\.tools\.fs_read/);
  });
});

describe('保存路径：严格 + 往返', () => {
  it('合法保存往返一致（提示词 / 自动开关 / 工具组）', () => {
    const saved = pc.savePromptConfig(cfgLib.loadConfig(), {
      prompt: { content: '对话' },
      sink: {
        prompt: { content: '只写有证据的结论' },
        autoRun: false,
        confirmDelete: false,
        tools: { fs_read: false, ki_search: true },
      },
    });
    assert.equal(saved.sink?.prompt.content, '只写有证据的结论');
    assert.equal(saved.sink?.autoRun, false);
    assert.equal(saved.sink?.confirmDelete, false);

    const back = read().config;
    assert.equal(back.sink?.prompt.content, '只写有证据的结论');
    assert.equal(back.sink?.autoRun, false);
    assert.equal(back.sink?.confirmDelete, false);
    assert.equal(back.sink?.tools.fs_read, false);
    assert.equal(back.sink?.tools.ki_sink_delete, true, '未提交的工具沿用默认（开）');
  });

  it('保存路径字段非法 → 抛 PromptConfigError 且不落盘', () => {
    const before = read().config.sink;
    assert.throws(
      () => pc.savePromptConfig(cfgLib.loadConfig(), { sink: { autoRun: 'yes' } }),
      (err: any) => err?.code === 'PROMPT_CONFIG_INVALID',
    );
    assert.deepEqual(read().config.sink, before, '失败不得改盘');
  });

  it('旧前端整份提交不带 sink → 沿用磁盘既有域', () => {
    // 磁盘当前 sink.autoRun=false（上一条往返留下）
    const saved = pc.savePromptConfig(cfgLib.loadConfig(), { prompt: { content: '只改对话' } });
    assert.equal(saved.sink?.autoRun, false, '未提交 sink 时不得复位用户开关');
    assert.equal(saved.prompt.content, '只改对话');
  });
});

describe('isSinkToolOn', () => {
  it('按工具判定；缺键=开；清单外的名字一律关', () => {
    const cfg = pc.defaultSinkConfig();
    assert.equal(pc.isSinkToolOn(cfg, 'ki_search'), true);
    cfg.tools.ki_search = false;
    assert.equal(pc.isSinkToolOn(cfg, 'ki_search'), false);
    assert.equal(pc.isSinkToolOn(cfg, 'ki_get_module_info'), true, '同组其它工具不受影响（工具级）');
    assert.equal(pc.isSinkToolOn(cfg, 'not_a_tool'), false, '未登记的工具不得凭空暴露');

    const sparse = { ...cfg, tools: {} } as typeof cfg;
    assert.equal(pc.isSinkToolOn(sparse, 'fs_read'), true, '缺键按默认开，不让旧配置意外禁用');
  });

  it('五组恰好覆盖沉淀实际工具面（防止新增工具漏配）', () => {
    const names = pc.SINK_TOOL_GROUP_KEYS.flatMap((k) => pc.SINK_TOOL_GROUPS[k].tools);
    assert.equal(new Set(names).size, names.length, '工具名不得跨组重复');
    assert.deepEqual([...names].sort(), [...pc.SINK_ALL_TOOL_NAMES].sort());
    for (const required of ['fs_read', 'ki_search', 'ki_sync_relation', 'ki_event_edit', 'ki_sink_delete']) {
      assert.equal(names.includes(required), true, `缺少工具分组：${required}`);
    }
    for (const name of names) {
      assert.equal(typeof pc.SINK_TOOL_DESCRIPTIONS[name], 'string', `缺少工具说明：${name}`);
    }
  });

  it('新默认提示词不再含误导性的「只写 1 篇独立 wiki」，明确原地改写旧文档与 ki_sink_delete 分工', () => {
    assert.doesNotMatch(pc.DEFAULT_SINK_PROMPT, /只写 1 篇独立 wiki/);
    assert.match(pc.DEFAULT_SINK_PROMPT, /ki_sink_delete/);
    assert.match(pc.DEFAULT_SINK_PROMPT, /原地/);
    assert.ok(pc.LEGACY_DEFAULT_SINK_PROMPTS.includes(pc.LEGACY_DEFAULT_SINK_PROMPT_V1));
    assert.notEqual(pc.LEGACY_DEFAULT_SINK_PROMPT_V1, pc.DEFAULT_SINK_PROMPT);
  });

  describe('sink 内置提示词跟随升级（事件 #9）', () => {
    const writeDiskSinkPrompt = (promptObj: Record<string, unknown>) => {
      const file = path.join(tmpDir, 'chat', 'prompt-config.json');
      const disk = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf-8')) : {};
      disk.sink = { ...(disk.sink ?? {}), prompt: promptObj };
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, JSON.stringify(disk), 'utf-8');
    };

    it('历史无 edited 但正文精确等于旧版内置文案 → 自动升级到新默认并补 edited:false', () => {
      writeDiskSinkPrompt({ content: pc.LEGACY_DEFAULT_SINK_PROMPT_V1, at: '1970-01-01T00:00:00.000Z' });
      const got = read().config.sink!.prompt;
      assert.equal(got.content, pc.DEFAULT_SINK_PROMPT);
      assert.equal(got.edited, false);
    });

    it('用户自定义提示词（edited:true）→ 不被默认覆盖；保存往返保留 edited', () => {
      pc.savePromptConfig(cfgLib.loadConfig(), { sink: { prompt: { content: '用户自定义的沉淀提示词 v2' } } });
      assert.equal(read().config.sink?.prompt.content, '用户自定义的沉淀提示词 v2');
      const file = path.join(tmpDir, 'chat', 'prompt-config.json');
      const disk = JSON.parse(fs.readFileSync(file, 'utf-8'));
      assert.equal(disk.sink.prompt.edited, true, '写盘持久化 edited 标记，下次读取靠它保护自定义文案');
    });

    it('历史无 edited 且内容不在已知内置清单 → 保守保留，不猜成内置快照', () => {
      writeDiskSinkPrompt({ content: '手工写入但未标 edited 的非内置提示词', at: '1970-01-01T00:00:00.000Z' });
      assert.equal(read().config.sink?.prompt.content, '手工写入但未标 edited 的非内置提示词');
    });

    it('旧标签页回传旧内置正文但只改开关 → 不把 edited 钉成 true，读取仍是新默认且开关生效', () => {
      writeDiskSinkPrompt({ content: pc.LEGACY_DEFAULT_SINK_PROMPT_V1, at: '1970-01-01T00:00:00.000Z' });
      const readFresh = read().config; // 服务端 GET 已刷新成新默认（edited:false）
      const staleTabPrompt = { content: pc.LEGACY_DEFAULT_SINK_PROMPT_V1 }; // 旧标签页手里的旧正文
      pc.savePromptConfig(cfgLib.loadConfig(), {
        sink: { ...readFresh.sink!, prompt: staleTabPrompt, autoRun: false },
      });
      const back = read().config.sink!;
      assert.equal(back.prompt.content, pc.DEFAULT_SINK_PROMPT, '读取刷新为新默认');
      assert.equal(back.prompt.edited, false);
      assert.equal(back.autoRun, false, '用户改的开关照常保存');
    });

    it('用户显式指定 edited:true 保存旧内置文案（故意钉住旧版）→ 保留原文不刷新', () => {
      pc.savePromptConfig(cfgLib.loadConfig(), {
        sink: { prompt: { content: pc.LEGACY_DEFAULT_SINK_PROMPT_V1, at: '1970-01-01T00:00:00.000Z', edited: true } },
      });
      const back = read().config.sink!.prompt;
      assert.equal(back.content, pc.LEGACY_DEFAULT_SINK_PROMPT_V1);
      assert.equal(back.edited, true);
    });
  });

  it('旧配置 toolGroups 仍可读：组 false 展开为组内工具 false（只读兼容）', () => {
    // 直接构造磁盘旧形状，验证读取路径
    const file = path.join(tmpDir, 'chat', 'prompt-config.json');
    const disk = {
      prompt: { content: '对话' },
      sink: { prompt: { content: '沉淀' }, toolGroups: { 'kb-read': false, fs: true } },
    };
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(disk), 'utf-8');
    const back = read().config.sink!;
    assert.equal(back.tools.ki_search, false, '组 false 展开成组内工具 false');
    assert.equal(back.tools.fs_read, true);
    assert.equal(back.tools.ki_sink_delete, true, '未提及的组默认开');
  });
});
