/**
 * model-config-override.test.ts —— 模型配置列表（`shared.models` + `activeModelId`，2026-12-17 · REQ-20261217-001）
 *
 * 覆盖：shared.models 解析 / 归一化 / 软通道 / resolveEffectiveLlm（启用中条目 → config.yaml → 未配置）/
 *      resolveLlmStatus 接入 / apiKey 按 id 缺省沿用。
 *
 * 运行：npx jiti test/chat/model-config-override.test.ts
 */

import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  SHARED_MODELS_MAX,
  defaultPromptConfig,
  normalizePromptConfig,
  promptConfigPath,
  readPromptConfig,
  resolveActiveModelEntry,
  resolveEffectiveLlm,
  resolveSharedModels,
  savePromptConfig,
  type PromptConfig,
} from '../../src/lib/chat/prompt-config.js';
import { resolveLlmStatus } from '../../src/lib/chat/llm-client.js';
import type { KiConfig } from '../../src/lib/config.js';

let root = '';
let cfg: KiConfig;

before(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'ki-model-override-'));
  cfg = {
    dataDir: path.join(root, 'kb'),
    chatDir: path.join(root, 'chat'),
    llm: { baseURL: 'https://default.example/v1', model: 'default-model', apiKey: 'sk-default' },
  } as KiConfig;
});

after(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

function writeDisk(raw: unknown): void {
  const file = promptConfigPath(cfg);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(raw, null, 2), 'utf-8');
}

function readDisk(): Record<string, unknown> {
  return JSON.parse(fs.readFileSync(promptConfigPath(cfg), 'utf-8')) as Record<string, unknown>;
}

const ENTRY = {
  id: 'm1',
  model: 'ov-model',
  baseURL: 'https://ov.example/v1',
  apiKey: 'sk-override',
  contextChars: 200000,
  requestTimeoutMs: 60000,
  maxTokens: 4096,
  temperature: 0.7,
  supportsTools: false,
  supportsImages: true,
  maxImagesPerMessage: 2,
  maxImageBytes: 1048576,
};

describe('shared.models 解析与归一化', () => {
  it('合法条目全量保存 + activeModelId 指向存在的条目', () => {
    fs.rmSync(promptConfigPath(cfg), { force: true });
    const base = readPromptConfig(cfg).config;
    const saved = savePromptConfig(cfg, {
      ...base,
      shared: { targetDirs: { byScope: {} }, models: [{ ...ENTRY }], activeModelId: 'm1' },
    });
    assert.deepEqual(saved.shared?.models, [ENTRY]);
    assert.equal(saved.shared?.activeModelId, 'm1');
    const disk = readDisk() as { shared?: { models?: unknown; activeModelId?: string } };
    assert.deepEqual(disk.shared?.models, [ENTRY], 'shared.models 必须落盘');
    assert.equal(disk.shared?.activeModelId, 'm1');
  });

  it('resolveSharedModels / resolveActiveModelEntry：启用中条目按 activeModelId 取', () => {
    const c = readPromptConfig(cfg).config;
    assert.equal(resolveSharedModels(c).length, 1);
    assert.equal(resolveActiveModelEntry(c)?.id, 'm1');
    assert.equal(resolveActiveModelEntry({ ...c, shared: { ...c.shared!, activeModelId: 'nope' } }), undefined);
    assert.equal(resolveActiveModelEntry({ ...c, shared: { ...c.shared!, activeModelId: undefined } }), undefined);
  });

  it('非法字段（未知键 / 缺必填 / id 重复 / active 不存在 / 非数组 / 超上限）→ 报 issue', () => {
    fs.rmSync(promptConfigPath(cfg), { force: true });
    const base = readPromptConfig(cfg).config;
    const tryNorm = (shared: Record<string, unknown>): string[] => {
      const issues: { path: string; message: string }[] = [];
      normalizePromptConfig({ ...base, shared }, issues as never);
      return issues.map((i) => i.path);
    };
    const td = { byScope: {} };
    assert.ok(tryNorm({ targetDirs: td, models: [{ ...ENTRY, nope: 1 }] }).includes('shared.models[0].nope'));
    assert.ok(tryNorm({ targetDirs: td, models: [{ ...ENTRY, model: '  ' }] }).includes('shared.models[0].model'));
    assert.ok(tryNorm({ targetDirs: td, models: [{ ...ENTRY, baseURL: '' }] }).includes('shared.models[0].baseURL'));
    assert.ok(tryNorm({ targetDirs: td, models: [{ ...ENTRY, id: '' }] }).includes('shared.models[0].id'));
    assert.ok(tryNorm({ targetDirs: td, models: [ENTRY, { ...ENTRY, model: 'other' }] }).includes('shared.models[1].id'));
    assert.ok(tryNorm({ targetDirs: td, models: [{ ...ENTRY, maxTokens: -1 }] }).includes('shared.models[0].maxTokens'));
    assert.ok(tryNorm({ targetDirs: td, models: [{ ...ENTRY, supportsImages: 'yes' }] }).includes('shared.models[0].supportsImages'));
    assert.ok(tryNorm({ targetDirs: td, models: [{ ...ENTRY, temperature: 'hot' }] }).includes('shared.models[0].temperature'));
    assert.ok(tryNorm({ targetDirs: td, models: 'nope' }).includes('shared.models'));
    assert.ok(tryNorm({ targetDirs: td, models: [{ ...ENTRY }], activeModelId: 'ghost' }).includes('shared.activeModelId'));
    const many = Array.from({ length: SHARED_MODELS_MAX + 1 }, (_, i) => ({ ...ENTRY, id: `m${i}`, model: `mm${i}` }));
    assert.ok(tryNorm({ targetDirs: td, models: many }).includes('shared.models'));
  });

  it('读取软通道：个别条目字段非法只忽略该项，不整份回退默认', () => {
    writeDisk({
      version: 1,
      prompt: { content: '磁盘上的提示词', at: 't' },
      skills: [],
      tools: {},
      shared: {
        targetDirs: { byScope: {} },
        models: [
          { id: 'ok', model: 'ok-model', baseURL: 'https://h/v1' },
          { id: 'bad', model: 'bad-model', baseURL: 'https://h/v1', maxTokens: -1 },
          'garbage',
        ],
        activeModelId: 'ok',
      },
    });
    const { config, issue } = readPromptConfig(cfg);
    assert.equal(config.prompt.content, '磁盘上的提示词', '不能被整份回退默认');
    assert.equal(config.shared?.models?.length, 2, '非法条目跳过（maxTokens 非法的那个仍保留合法字段）');
    assert.equal(config.shared?.activeModelId, 'ok');
    assert.ok(issue && issue.includes('shared.models'), `应给软提示：${issue}`);
  });

  it('模型列表为空数组时不落盘 models 键', () => {
    const base = readPromptConfig(cfg).config;
    const saved = savePromptConfig(cfg, { ...base, shared: { targetDirs: { byScope: {} }, models: [] } });
    assert.equal(saved.shared?.models, undefined);
  });
});

describe('resolveEffectiveLlm（启用中条目 → config.yaml → 未配置）', () => {
  it('没有启用中条目时原样返回 config.yaml llm', () => {
    const eff = resolveEffectiveLlm(cfg, null);
    assert.equal(eff?.baseURL, 'https://default.example/v1');
    assert.equal(eff?.model, 'default-model');
    assert.equal(eff?.apiKey, 'sk-default');
  });

  it('启用中条目覆盖 model/baseURL/可选字段；未写的可选项回落 base；contextChars 跟着条目走', () => {
    const prompt: PromptConfig = {
      ...defaultPromptConfig(),
      shared: {
        targetDirs: { byScope: {} },
        models: [{
          id: 'm1', model: 'ov-model', baseURL: 'https://ov.example/v1',
          contextChars: 200000, supportsImages: true, maxTokens: 2048,
        }],
        activeModelId: 'm1',
      },
    };
    const eff = resolveEffectiveLlm(cfg, prompt);
    assert.equal(eff?.model, 'ov-model');
    assert.equal(eff?.baseURL, 'https://ov.example/v1');
    assert.equal(eff?.apiKey, 'sk-default', '条目没写 apiKey → 沿用部署默认密钥');
    assert.equal(eff?.supportsImages, true);
    assert.equal(eff?.maxTokens, 2048);
    assert.equal(eff?.contextChars, 200000);
    const status = resolveLlmStatus(cfg, '');
    // resolveLlmStatus 走盘上的 prompt-config（未写 → 回落部署默认）
    assert.equal(status.model, 'default-model');
  });

  it('activeModelId 失效/未设 → 回落 config.yaml llm', () => {
    const prompt: PromptConfig = {
      ...defaultPromptConfig(),
      shared: {
        targetDirs: { byScope: {} },
        models: [{ id: 'm1', model: 'ov-model', baseURL: 'https://ov.example/v1' }],
        activeModelId: 'ghost',
      },
    };
    const eff = resolveEffectiveLlm(cfg, prompt);
    assert.equal(eff?.model, 'default-model');
  });

  it('无 promptCfg 参数时内部读盘（resolveEffectiveLlm(cfg)）', () => {
    writeDisk({
      version: 1,
      prompt: { content: 'p', at: 't' },
      skills: [],
      tools: {},
      shared: {
        targetDirs: { byScope: {} },
        models: [{ id: 'd1', model: 'disk-active', baseURL: 'https://d.example/v1' }],
        activeModelId: 'd1',
      },
    });
    assert.equal(resolveEffectiveLlm(cfg)?.model, 'disk-active');
    fs.rmSync(promptConfigPath(cfg), { force: true });
  });

  it('config.yaml 无 llm 且无启用模型 → undefined；只有启用模型（三必填齐全）→ 就绪', () => {
    const bare = { dataDir: path.join(root, 'kb2'), chatDir: path.join(root, 'chat2') } as KiConfig;
    assert.equal(resolveEffectiveLlm(bare, null), undefined);
    const file = promptConfigPath(bare);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({
      version: 1,
      prompt: { content: 'p', at: 't' },
      skills: [],
      tools: {},
      shared: {
        targetDirs: { byScope: {} },
        models: [{ id: 'a', model: 'ov-model', baseURL: 'https://ov.example/v1', apiKey: 'sk-ov' }],
        activeModelId: 'a',
      },
    }), 'utf-8');
    const status = resolveLlmStatus(bare, '');
    assert.equal(status.enabled, true);
    assert.equal(status.model, 'ov-model');
    assert.equal(status.baseURLHost, 'ov.example');
    fs.rmSync(file, { force: true });
  });

  it('条目 apiKey 支持 ${ENV_VAR}：未设置 → 空串（未就绪）；设置后生效', () => {
    const mk = (apiKey: string): PromptConfig => ({
      ...defaultPromptConfig(),
      shared: {
        targetDirs: { byScope: {} },
        models: [{ id: 'm1', model: 'm', baseURL: 'https://h/v1', apiKey }],
        activeModelId: 'm1',
      },
    });
    assert.equal(resolveEffectiveLlm(cfg, mk('${KI_TEST_OV_KEY}'))?.apiKey, '');
    const prev = process.env.KI_TEST_OV_KEY;
    process.env.KI_TEST_OV_KEY = 'sk-from-env';
    try {
      assert.equal(resolveEffectiveLlm(cfg, mk('${KI_TEST_OV_KEY}'))?.apiKey, 'sk-from-env');
    } finally {
      if (prev === undefined) delete process.env.KI_TEST_OV_KEY;
      else process.env.KI_TEST_OV_KEY = prev;
    }
  });
});

describe('保存：apiKey 不回传 → 按条目 id 缺省沿用既有密钥', () => {
  it('同 id 缺 apiKey → 沿用磁盘该条密钥；新 id 不继承；传新值 → 替换；删除条目 → 清掉', () => {
    fs.rmSync(promptConfigPath(cfg), { force: true });
    const base = readPromptConfig(cfg).config;
    savePromptConfig(cfg, {
      ...base,
      shared: {
        targetDirs: { byScope: {} },
        models: [{ id: 'm1', model: 'ov-model', baseURL: 'https://ov.example/v1', apiKey: 'sk-override' }],
        activeModelId: 'm1',
      },
    });

    // 前端 GET 脱敏后回传：条目不含 apiKey，只改了 model
    const cur = readPromptConfig(cfg).config;
    const noKey = { ...cur.shared!.models![0] } as Record<string, unknown>;
    delete noKey.apiKey;
    savePromptConfig(cfg, {
      ...cur,
      shared: {
        targetDirs: { byScope: {} },
        models: [{ ...noKey, model: 'renamed' } as never],
        activeModelId: 'm1',
      },
    });
    let diskModels = (readDisk() as { shared: { models: Array<Record<string, unknown>> } }).shared.models;
    assert.equal(diskModels[0].apiKey, 'sk-override', '同 id 缺省 apiKey 必须沿用既有密钥');
    assert.equal(diskModels[0].model, 'renamed');

    // 新加一条同款（无 apiKey）→ 不继承别人的密钥
    const cur2 = readPromptConfig(cfg).config;
    savePromptConfig(cfg, {
      ...cur2,
      shared: {
        targetDirs: { byScope: {} },
        models: [...cur2.shared!.models!, { id: 'm2', model: 'new-model', baseURL: 'https://new/v1' }],
      },
    });
    diskModels = (readDisk() as { shared: { models: Array<Record<string, unknown>> } }).shared.models;
    assert.equal(diskModels.find((m) => m.id === 'm2')?.apiKey, undefined);

    // 显式传新 apiKey → 替换
    const cur3 = readPromptConfig(cfg).config;
    savePromptConfig(cfg, {
      ...cur3,
      shared: {
        targetDirs: { byScope: {} },
        models: cur3.shared!.models!.map((m) => (m.id === 'm1' ? { ...m, apiKey: 'sk-new' } : m)),
      },
    });
    diskModels = (readDisk() as { shared: { models: Array<Record<string, unknown>> } }).shared.models;
    assert.equal(diskModels.find((m) => m.id === 'm1')?.apiKey, 'sk-new');

    // 删除条目 → 不再保留
    const cur4 = readPromptConfig(cfg).config;
    savePromptConfig(cfg, {
      ...cur4,
      shared: { targetDirs: { byScope: {} }, models: cur4.shared!.models!.filter((m) => m.id !== 'm1') },
    });
    diskModels = (readDisk() as { shared: { models: Array<Record<string, unknown>> } }).shared.models;
    assert.equal(diskModels.some((m) => m.id === 'm1'), false);
  });
});

describe('界面模型条目的覆盖边界（审查 Q6）', () => {
  it('SharedModelEntry 不含 reasoningEffort —— 三处装配点取源已统一，新增字段须同步改', () => {
    const src = fs.readFileSync(path.join(process.cwd(), 'src/lib/chat/prompt-config.ts'), 'utf-8');
    const from = src.indexOf('export interface SharedModelEntry');
    const to = src.indexOf('export const SHARED_MODELS_MAX');
    assert.ok(from > 0 && to > from, '未找到 SharedModelEntry 定义');
    assert.doesNotMatch(src.slice(from, to), /reasoningEffort/,
      '条目一旦能覆盖思考级别，analysis / find / sink 三处取源必须一并改走 resolveEffectiveLlm');
  });
});

describe('resolveLlmStatus 复用调用方传入的快照（二审 Q7/Q9）', () => {
  it('传 null / 空配置 = 忽略磁盘覆盖取部署默认；不传仍按磁盘覆盖（旧调用点不变）', () => {
    writeDisk({
      ...defaultPromptConfig(),
      shared: { targetDirs: { byScope: {} }, models: [ENTRY], activeModelId: ENTRY.id },
    });
    assert.equal(resolveLlmStatus(cfg, '').model, ENTRY.model, '不传快照 → 仍读磁盘覆盖');
    assert.equal(resolveLlmStatus(cfg, '', null).model, 'default-model', '传 null 必须生效，否则 promptCfg 是死参数');
    assert.equal(resolveLlmStatus(cfg, '', defaultPromptConfig() as PromptConfig).model, 'default-model');
  });
});
