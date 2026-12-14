/**
 * shared-config.test.ts —— 「AI 资源」共用配置域（2026-12-14）
 *
 * 覆盖四件事（都是"改坏了不会报错、只会静默丢配置"的地方）：
 *   ① **抬升**：老配置只有 `analysis.targetDirs` / `analysis.scopeLinks` → 读取后 `shared` 有值；
 *   ② **双写镜像**：写 `shared` 后磁盘同时有 `analysis.*` 镜像（旧版本回滚仍能读到）；
 *   ③ **旧前端整份 PUT**：不带 `shared` 且 `analysis` 不带旧键 → 沿用磁盘现值，不清零；
 *   ④ **软通道**：读取路径里 `shared` 字段非法只忽略该项（写 softNotes），不触发整份回退默认。
 *
 * 运行：npx jiti test/chat/shared-config.test.ts
 */

import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  defaultPromptConfig,
  normalizePromptConfig,
  promptConfigPath,
  readPromptConfig,
  resolveSharedScopeLinks,
  resolveSharedTargetDirs,
  savePromptConfig,
} from '../../src/lib/chat/prompt-config.js';
import type { KiConfig } from '../../src/lib/config.js';

let root = '';
let cfg: KiConfig;

before(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'ki-shared-config-'));
  cfg = { dataDir: path.join(root, 'kb'), chatDir: path.join(root, 'chat') } as KiConfig;
});

after(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

/** 直接写盘：模拟"老版本留下的配置文件" */
function writeDisk(raw: unknown): void {
  const file = promptConfigPath(cfg);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(raw, null, 2), 'utf-8');
}

function readDisk(): Record<string, unknown> {
  return JSON.parse(fs.readFileSync(promptConfigPath(cfg), 'utf-8')) as Record<string, unknown>;
}

const LEGACY = {
  version: 1,
  prompt: { content: '基础提示词', at: 't' },
  skills: [],
  tools: {},
  analysis: {
    // 故意带上已废弃的 defaultDir：抬升时只能迁 byScope，defaultDir 必须被丢掉
    targetDirs: { defaultDir: '/tmp/repo', byScope: { mem: '/root/knowledge-indexer' } },
    scopeLinks: [{ from: 'mem', to: 'other', description: '模块专家契约层', at: '2026-01-01T00:00:00.000Z' }],
    prompt: { content: 'p', at: 't' },
    skills: [],
    tools: {},
  },
};

describe('① 老配置抬升', () => {
  it('只有 analysis.targetDirs / analysis.scopeLinks 时，读取后 shared 有值且口径一致', () => {
    writeDisk(LEGACY);
    const { config, issue } = readPromptConfig(cfg);
    assert.equal(issue, null, `不应报问题：${issue}`);
    assert.equal(config.shared?.targetDirs.byScope.mem, '/root/knowledge-indexer');
    assert.equal('defaultDir' in (config.shared!.targetDirs as Record<string, unknown>), false, '默认目录已废弃，不得迁移');
    assert.equal(config.shared?.scopeLinks?.length, 1);
    assert.equal(config.shared?.scopeLinks?.[0]?.to, 'other');
    // 读取不写盘（读操作不改文件）
    assert.equal((readDisk() as { shared?: unknown }).shared, undefined, '读取路径不得回写 shared');
  });

  it('全新配置（无 analysis 旧键）→ shared 取默认值，不报 issue', () => {
    fs.rmSync(promptConfigPath(cfg), { force: true });
    const { config, issue } = readPromptConfig(cfg);
    assert.equal(issue, null);
    assert.deepEqual(config.shared?.targetDirs, { byScope: {} });
  });
});

describe('② 保存双写镜像', () => {
  it('写 shared 后，磁盘上 shared 与 analysis.* 值一致（供旧版本回滚）', () => {
    fs.rmSync(promptConfigPath(cfg), { force: true });
    const base = readPromptConfig(cfg).config;
    savePromptConfig(cfg, {
      ...base,
      shared: {
        targetDirs: { byScope: { mem: '/root/knowledge-indexer' } },
        scopeLinks: [{ from: 'mem', to: 'other', description: '新描述', at: '2026-01-02T00:00:00.000Z' }],
      },
    });
    const disk = readDisk() as {
      shared: { targetDirs: unknown; scopeLinks: unknown };
      analysis: { targetDirs: unknown; scopeLinks: unknown };
    };
    assert.deepEqual(disk.shared.targetDirs, { byScope: { mem: '/root/knowledge-indexer' } });
    assert.deepEqual(disk.analysis.targetDirs, disk.shared.targetDirs, '镜像必须与 shared 完全一致');
    assert.deepEqual(disk.analysis.scopeLinks, disk.shared.scopeLinks, '边表镜像必须一致');
  });

  it('清空全部关联时，旧镜像的边表也必须被删掉（否则回滚会让边凭空复活）', () => {
    const base = readPromptConfig(cfg).config;
    savePromptConfig(cfg, { ...base, shared: { targetDirs: base.shared!.targetDirs } });
    const disk = readDisk() as { shared: { scopeLinks?: unknown }; analysis: { scopeLinks?: unknown } };
    assert.equal(disk.shared.scopeLinks, undefined);
    assert.equal(disk.analysis.scopeLinks, undefined, '镜像里不得留下陈旧边');
  });
});

describe('③ 旧前端整份 PUT 不清零', () => {
  it('请求体不带 shared、analysis 也不带旧键 → 沿用磁盘现值', () => {
    const before = readPromptConfig(cfg).config;
    assert.ok(Object.keys(before.shared?.targetDirs.byScope ?? {}).length > 0, '前置：磁盘已有目录配置');
    const { shared: _drop, ...withoutShared } = before;
    const legacyAnalysis = { ...withoutShared.analysis! };
    delete legacyAnalysis.targetDirs;
    delete legacyAnalysis.scopeLinks;
    const saved = savePromptConfig(cfg, {
      ...withoutShared,
      analysis: legacyAnalysis,
    });
    assert.deepEqual(saved.shared?.targetDirs.byScope, before.shared!.targetDirs.byScope, '旧前端保存不得清掉目录');
  });
});

describe('④ 软通道：非法 shared 不连累其它配置', () => {
  it('读取路径：shared 字段非法只忽略该项并写 softNotes', () => {
    writeDisk({ ...LEGACY, shared: { targetDirs: 'not-an-object' } });
    const { config, issue } = readPromptConfig(cfg);
    assert.ok(issue?.includes('shared.targetDirs'), `softNotes 应指明字段：${issue}`);
    // 其它域照常读出（没有被整份回退默认）
    assert.equal(config.analysis?.prompt.content, 'p');
  });

  it('保存路径：同样非法 → 400（不落盘）', () => {
    const base = readPromptConfig(cfg).config;
    assert.throws(() => savePromptConfig(cfg, { ...base, shared: { targetDirs: 'not-an-object' } }));
  });
});

describe('R3 · 关联资源目录（resources）', () => {
  it('保存后落 shared.resources，读回一致；analysis 镜像不带它', () => {
    const base = readPromptConfig(cfg).config;
    const saved = savePromptConfig(cfg, {
      ...base,
      shared: {
        ...base.shared!,
        resources: { mem: [{ name: 'api-docs', dir: '/tmp/api-docs' }] },
      },
    });
    assert.deepEqual(saved.shared?.resources, { mem: [{ name: 'api-docs', dir: '/tmp/api-docs' }] });
    const disk = readDisk() as { shared: { resources?: unknown }; analysis: Record<string, unknown> };
    assert.deepEqual(disk.shared.resources, { mem: [{ name: 'api-docs', dir: '/tmp/api-docs' }] });
    assert.equal('resources' in disk.analysis, false, '旧 analysis 域不得出现 resources（旧版本不认识）');
  });

  it('非法资源名 / 重名 / 重目录 / 相对路径 / 超上限 一律 400', () => {
    const base = readPromptConfig(cfg).config;
    const mk = (resources: unknown) => ({ ...base, shared: { ...base.shared!, resources } });
    for (const bad of [
      { mem: [{ name: 'a/b', dir: '/tmp/x' }] },
      { mem: [{ name: '__root__', dir: '/tmp/x' }] },
      { mem: [{ name: 'dup', dir: '/tmp/x' }, { name: 'dup', dir: '/tmp/y' }] },
      { mem: [{ name: 'a', dir: '/tmp/x' }, { name: 'b', dir: '/tmp/x' }] },
      { mem: [{ name: 'a', dir: 'relative/path' }] },
      { mem: Array.from({ length: 11 }, (_, i) => ({ name: `r${i}`, dir: `/tmp/r${i}` })) },
    ]) {
      assert.throws(
        () => savePromptConfig(cfg, mk(bad)),
        (err: unknown) => err instanceof Error,
        `应拒绝：${JSON.stringify(bad).slice(0, 80)}`,
      );
    }
  });

  it('资源目录与主目录互不影响：删掉 resources 不影响 byScope', () => {
    const base = readPromptConfig(cfg).config;
    savePromptConfig(cfg, { ...base, shared: { targetDirs: { byScope: { mem: '/tmp/repo' } } } });
    const after = readPromptConfig(cfg).config;
    assert.equal(after.shared?.targetDirs.byScope.mem, '/tmp/repo');
    assert.equal(after.shared?.resources, undefined, '未提交 resources = 没有资源（不凭空造空对象）');
  });
});

describe('R2 · 目录描述生成的提示词（shared.prompt）', () => {
  it('默认**不落**提示词（内置值只在生成时回退，避免钉死旧默认）；保存自定义后读回一致', () => {
    fs.rmSync(promptConfigPath(cfg), { force: true });
    const def = readPromptConfig(cfg).config;
    assert.equal(def.shared?.prompt, undefined, '默认不得把内置提示词写进配置');
    // 生成时仍会用它：见 dir-agents-generate.test.ts 的「缺省用内置提示词」

    const saved = savePromptConfig(cfg, {
      ...def,
      shared: { ...def.shared!, prompt: { content: '只写目录职责，不要写安装步骤' } },
    });
    assert.equal(saved.shared?.prompt?.content, '只写目录职责，不要写安装步骤');
    assert.equal(readPromptConfig(cfg).config.shared?.prompt?.content, '只写目录职责，不要写安装步骤');
  });

  it('非字符串 / 超长 → 400', () => {
    const base = readPromptConfig(cfg).config;
    for (const prompt of [{ content: 123 }, { content: 'x'.repeat(200_000) }]) {
      assert.throws(() => savePromptConfig(cfg, { ...base, shared: { ...base.shared!, prompt } }));
    }
  });
});

describe('读取口径 helper', () => {
  it('resolveSharedTargetDirs / resolveSharedScopeLinks：shared 优先，旧 analysis 回落', () => {
    const legacy = normalizePromptConfig(LEGACY, [], { analysisSoft: true });
    assert.equal(resolveSharedTargetDirs(legacy)?.byScope.mem, '/root/knowledge-indexer');
    assert.equal(resolveSharedScopeLinks(legacy).length, 1);

    const onlyShared = { ...defaultPromptConfig(), shared: { targetDirs: { byScope: { mem: '/tmp/s' } } } };
    assert.equal(resolveSharedTargetDirs(onlyShared)?.byScope.mem, '/tmp/s');
    assert.deepEqual(resolveSharedScopeLinks(onlyShared), []);

    // 两份都有时 shared 胜出（analysis 只是镜像）
    const both = {
      ...onlyShared,
      analysis: { ...defaultPromptConfig().analysis!, targetDirs: { byScope: { mem: '/tmp/old' } } },
    };
    assert.equal(resolveSharedTargetDirs(both)?.byScope.mem, '/tmp/s');
  });
});
