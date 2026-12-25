/**
 * Hook 安装器与 CLI 路由测试（REQ-20261223-002，含 agent 独立目录隔离架构守护）。
 */

import { describe, it, before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { parseArgs } from '../dist/args.js';
import { writeConfig } from '../dist/config.js';
import { ClientError } from '../dist/errors.js';
import { runHook } from '../dist/commands/hook.js';
import {
  codebuddyModule,
  buildCodebuddyHooksJson,
  buildCodebuddyMarketplaceFiles,
} from '../dist/hook/codebuddy/index.js';
import { listSupportedAgents } from '../dist/hook/registry.js';
import { mergeCodebuddySettingsForTest } from '../dist/hook/codebuddy/installer.js';

const SRC_HOOK_DIR = path.resolve(fileURLToPath(new URL('../src/hook/', import.meta.url)));

let server;
let base;
let root;
let homeDir;
let agentHome;
let configPath;
let fakeRunCliCalls;
let fakeCliExitCode;

let foreignMarket = false;
let marketplaceListStdout = null;
let contextOverride = null;
let prevCodebuddyBin;
let mockCodebuddyBinPath;
const initialTestEnv = {
  KI_HOOK_HOME: process.env.KI_HOOK_HOME,
  KI_REMOTE: process.env.KI_REMOTE,
  MOCK_CODEBUDDY_PLUGIN_LIST_OUT: process.env.MOCK_CODEBUDDY_PLUGIN_LIST_OUT,
};

function fakeRunCliFactory() {
  return async (args) => {
    fakeRunCliCalls.push(args);
    if (args[0] === 'plugin' && args[1] === 'marketplace' && args[2] === 'list') {
      if (marketplaceListStdout !== null) {
        return { code: 0, stdout: marketplaceListStdout, stderr: '' };
      }
      const items = [];
      if (!foreignMarket) items.push({ name: 'ki', type: 'directory', description: `Marketplace from ${agentHome}/marketplace` });
      if (foreignMarket) items.push({ name: 'ki', type: 'directory', description: 'Marketplace from /other/user/owned/path' });
      return { code: 0, stdout: JSON.stringify(items), stderr: '' };
    }
    return { code: fakeCliExitCode, stdout: 'ki-context@ki installed', stderr: '' };
  };
}

function makeCtx(overrides = {}) {
  return {
    agentHome,
    configPath,
    remoteName: 'test',
    runCli: fakeRunCliFactory(),
    runtimeAbsPath: path.resolve('dist/hook/runtime-api.js'),
    ...overrides,
  };
}

function runNodeChild(script, args, opts) {
  return new Promise((resolve, reject) => {
    const t0 = Date.now();
    const child = spawn(process.execPath, [script, ...args], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: opts.env,
      timeout: 15000,
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (c) => { stdout += String(c); });
    child.stderr.on('data', (c) => { stderr += String(c); });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout, stderr, elapsedMs: Date.now() - t0 }));
    child.stdin.end(opts.input);
  });
}

before(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'ki-hook-install-'));
  homeDir = path.join(root, 'hook-home');
  agentHome = path.join(homeDir, 'codebuddy');
  configPath = path.join(root, 'config.yaml');
  mockCodebuddyBinPath = path.join(root, 'mock-codebuddy-bin.sh');
  fs.writeFileSync(mockCodebuddyBinPath, '#!/bin/sh\nif [ "$1" = "plugin" ] && [ "$2" = "list" ]; then printf "%s\\n" "${MOCK_CODEBUDDY_PLUGIN_LIST_OUT:-[]}"; fi\nexit 0\n', { encoding: 'utf8', mode: 0o755 });
  server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (url.pathname === '/open/v1/context') {
      if (contextOverride) {
        contextOverride(req, res, url);
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        ok: true,
        scope: 'mem',
        block: '## 项目规则\n- 端到端子进程规则标记 E2E_RULE_9921',
        sections: { rules: '## 项目规则\n- 端到端子进程规则标记 E2E_RULE_9921', links: '', resources: '', events: '', views: '' },
      }));
      return;
    }
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: false, code: 'OPEN_API_NOT_FOUND', error: 'Not Found' }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  await new Promise((resolve) => server.close(resolve));
  fs.rmSync(root, { recursive: true, force: true });
});

beforeEach(() => {
  fakeRunCliCalls = [];
  fakeCliExitCode = 0;
  foreignMarket = false;
  marketplaceListStdout = null;
  contextOverride = null;
  prevCodebuddyBin = process.env.CODEBUDDY_BIN;
  process.env.CODEBUDDY_BIN = mockCodebuddyBinPath;
  fs.rmSync(homeDir, { recursive: true, force: true });
  writeConfig(configPath, { version: 1, remotes: { test: { url: base, token: 'SECRET_TOKEN_ABC_777' } } });
});

afterEach(() => {
  if (initialTestEnv.KI_HOOK_HOME === undefined) delete process.env.KI_HOOK_HOME;
  else process.env.KI_HOOK_HOME = initialTestEnv.KI_HOOK_HOME;
  if (initialTestEnv.KI_REMOTE === undefined) delete process.env.KI_REMOTE;
  else process.env.KI_REMOTE = initialTestEnv.KI_REMOTE;
  if (initialTestEnv.MOCK_CODEBUDDY_PLUGIN_LIST_OUT === undefined) delete process.env.MOCK_CODEBUDDY_PLUGIN_LIST_OUT;
  else process.env.MOCK_CODEBUDDY_PLUGIN_LIST_OUT = initialTestEnv.MOCK_CODEBUDDY_PLUGIN_LIST_OUT;
  if (prevCodebuddyBin === undefined) delete process.env.CODEBUDDY_BIN;
  else process.env.CODEBUDDY_BIN = prevCodebuddyBin;
});

describe('agent 独立目录隔离架构守护', () => {
  it('core/ 不含任何 codebuddy 专属字样；每个注册 agent 都有独立目录与模块文件', () => {
    const coreDir = path.join(SRC_HOOK_DIR, 'core');
    for (const f of fs.readdirSync(coreDir).filter((x) => x.endsWith('.ts'))) {
      const content = fs.readFileSync(path.join(coreDir, f), 'utf8');
      assert.doesNotMatch(content, /codebuddy/i, `core/${f} 不应包含 codebuddy 专属内容`);
    }
    assert.ok(!fs.existsSync(path.join(SRC_HOOK_DIR, 'agents')), '不再使用多余的 agents/ 中间层目录');

    for (const agent of listSupportedAgents()) {
      const dir = path.join(SRC_HOOK_DIR, agent);
      assert.equal(path.dirname(dir), SRC_HOOK_DIR, 'codebuddy 目录必须直接位于 src/hook/ 下');
      assert.ok(fs.statSync(dir).isDirectory(), `缺少 agent 独立目录 ${dir}`);
      for (const required of ['index.ts', 'adapter.ts', 'installer.ts']) {
        assert.ok(fs.existsSync(path.join(dir, required)), `缺少 ${dir}/${required}`);
      }
    }
  });

  it('codebuddy 卸载只清理自己的 agentHome，不动同级其它 agent 目录', async () => {
    await codebuddyModule.install(makeCtx(), 'plugin');
    const sibling = path.join(homeDir, 'qoder');
    fs.mkdirSync(sibling, { recursive: true });
    fs.writeFileSync(path.join(sibling, 'keep.json'), '{"keep":true}');

    await codebuddyModule.uninstall(makeCtx());
    assert.ok(!fs.existsSync(path.join(agentHome, 'marketplace')));
    assert.ok(!fs.existsSync(path.join(agentHome, 'install.json')));
    assert.ok(fakeRunCliCalls.some((c) => c.join(' ') === 'plugin marketplace remove ki'), '卸载应注销指向本目录的自有市场');
    assert.ok(fs.existsSync(path.join(sibling, 'keep.json')), '不得影响同级其它 agent 目录');
  });
});

describe('CodeBuddy hooks.json 与市场包结构', () => {
  it('SessionStart.matcher 为 ""，POSIX command 用 ELECTRON_RUN_AS_NODE 与 PLUGIN_ROOT', () => {
    const obj = buildCodebuddyHooksJson('/tmp/unused/hook.mjs', true, 'linux');
    assert.equal(obj.hooks.SessionStart[0].matcher, '');
    const ssCmd = obj.hooks.SessionStart[0].hooks[0].command;
    assert.ok(ssCmd.startsWith('ELECTRON_RUN_AS_NODE=1 "${CODEBUDDY_NODE_BIN:-node}"'));
    assert.ok(ssCmd.includes('"${CODEBUDDY_PLUGIN_ROOT}/hook.mjs" session-start'));
    assert.equal(obj.hooks.UserPromptSubmit[0].hooks[0].timeout, 8);
    assert.equal(obj.hooks.PreCompact[0].hooks[0].timeout, 5);
  });

  it('Windows 下 command 不含 ${CODEBUDDY_PLUGIN_ROOT} 而用绝对正斜杠路径', () => {
    const obj = buildCodebuddyHooksJson('C:\\Program Files\\ki\\hook.mjs', true, 'win32');
    const cmd = obj.hooks.SessionStart[0].hooks[0].command;
    assert.ok(!cmd.includes('CODEBUDDY_PLUGIN_ROOT'));
    assert.ok(cmd.includes('C:/Program Files/ki/hook.mjs'));
  });

  it('marketplace 文件映射包含合法 market/plugin 清单，版本号带内容哈希且两处一致（Q2）', () => {
    const map = buildCodebuddyMarketplaceFiles('/abs/dist/hook/runtime-api.js', '/abs/hook.mjs', 'linux');
    const market = JSON.parse(map.get('.codebuddy-plugin/marketplace.json'));
    assert.equal(market.name, 'ki');
    assert.equal(market.plugins.length, 1);
    assert.equal(market.plugins[0].name, 'ki-context');
    assert.equal(market.plugins[0].source, './plugins/ki-context');
    assert.equal(market.plugins[0].description, 'Inject ki scope startup context via ki-client context');
    assert.match(market.plugins[0].version, /^\d+\.\d+\.\d+\+[0-9a-f]{8}$/);
    const plugin = JSON.parse(map.get('plugins/ki-context/.codebuddy-plugin/plugin.json'));
    assert.equal(plugin.name, 'ki-context');
    assert.equal(plugin.version, market.plugins[0].version);
    const mapB = buildCodebuddyMarketplaceFiles('/abs/dist/hook/other-runtime.js', '/abs/hook.mjs', 'linux');
    assert.notEqual(JSON.parse(mapB.get('.codebuddy-plugin/marketplace.json')).plugins[0].version, plugin.version, '模板/入口变化时版本哈希必须变化');
    const hooks = JSON.parse(map.get('plugins/ki-context/hooks/hooks.json'));
    assert.equal(hooks.hooks.SessionStart[0].matcher, '');
  });
});

describe('CodeBuddy 安装 / 卸载与 A1 settings 回退', () => {
  it('插件模式安装生成文件与 install.json（不含 token）', async () => {
    const res = await codebuddyModule.install(makeCtx(), 'plugin');
    assert.equal(res.mode, 'plugin');
    assert.ok(fs.existsSync(path.join(agentHome, 'marketplace', '.codebuddy-plugin', 'marketplace.json')));
    const installText = fs.readFileSync(path.join(agentHome, 'install.json'), 'utf8');
    assert.ok(!installText.includes('SECRET_TOKEN_ABC_777'));
    assert.ok(fakeRunCliCalls.some((c) => c[0] === 'plugin' && c[1] === 'marketplace' && c[2] === 'add'));
    assert.ok(fakeRunCliCalls.some((c) => c[0] === 'plugin' && c[1] === 'install' && c[2] === 'ki-context@ki'));
  });

  it('A1 settings 模式幂等合并 + 卸载只摘自己不动邻近 hooks', async () => {
    const settingsPath = path.join(root, '.codebuddy', 'settings.json');
    fs.mkdirSync(path.dirname(settingsPath), { recursive: true });
    const initial = {
      model: 'my-model',
      hooks: {
        PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'my-other-check.sh' }] }],
        SessionStart: [{ matcher: 'startup', hooks: [{ type: 'command', command: 'other-session-hook.sh' }] }],
      },
    };
    fs.writeFileSync(settingsPath, JSON.stringify(initial, null, 2), 'utf8');

    const opts = makeCtx({ settingsPath, runtimeAbsPath: path.join(root, 'rt.js') });
    await codebuddyModule.install(opts, 'settings');
    await codebuddyModule.install(opts, 'settings');

    let parsed = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
    assert.equal(parsed.model, 'my-model');
    assert.deepEqual(parsed.hooks.PreToolUse, initial.hooks.PreToolUse);
    assert.equal(parsed.hooks.SessionStart.length, 2);
    assert.equal(parsed.hooks.UserPromptSubmit.length, 1);

    await codebuddyModule.uninstall(opts);
    parsed = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
    assert.equal(parsed.model, 'my-model');
    assert.deepEqual(parsed.hooks.PreToolUse, initial.hooks.PreToolUse);
    assert.deepEqual(parsed.hooks.SessionStart, initial.hooks.SessionStart);
    assert.ok(!parsed.hooks.UserPromptSubmit || parsed.hooks.UserPromptSubmit.length === 0);
  });

  it('用户原有同名 ki 市场（指向其他路径）时卸载不误删该市场', async () => {
    foreignMarket = true;
    await codebuddyModule.install(makeCtx(), 'plugin');
    await codebuddyModule.uninstall(makeCtx());
    assert.ok(!fakeRunCliCalls.some((c) => c.join(' ') === 'plugin marketplace remove ki'), '外部路径的同名市场绝不可注销');
  });

  it('缺 agent / 非法 agent 报 USAGE；多源未指定 remote 拒绝安装且零文件写入', async () => {
    await assert.rejects(() => runHook(parseArgs(['install']), configPath), (e) => e instanceof ClientError && e.code === 'USAGE');
    await assert.rejects(() => runHook(parseArgs(['install', '../evil']), configPath), (e) => e instanceof ClientError && e.code === 'USAGE');
    assert.equal(fakeRunCliCalls.length, 0);

    writeConfig(configPath, { version: 1, remotes: { a: { url: base, token: 't1' }, b: { url: base, token: 't2' } } });
    await assert.rejects(
      () => codebuddyModule.install({ agentHome, configPath, runCli: fakeRunCliFactory() }, 'plugin'),
      (e) => e instanceof ClientError && e.code === 'NO_REMOTE_SPECIFIED',
    );
    assert.ok(!fs.existsSync(path.join(agentHome, 'marketplace')));
  });

  it('路径含 shell 危险字符时拒绝生成 command', () => {
    assert.throws(() => buildCodebuddyHooksJson('/tmp/bad"path/hook.mjs', false, 'linux'), ClientError);
  });

  it('重复安装触发 marketplace update，已安装时改走 plugin update 刷新宿主缓存（Q2）', async () => {
    await codebuddyModule.install(makeCtx(), 'plugin');
    assert.ok(fakeRunCliCalls.some((c) => c.join(' ') === 'plugin marketplace update ki'));
    assert.ok(!fakeRunCliCalls.some((c) => c[0] === 'plugin' && c[1] === 'update'), '首次全新安装无需 plugin update');

    const calls = [];
    const reinstallRunCli = async (args) => {
      calls.push(args);
      if (args[0] === 'plugin' && args[1] === 'marketplace' && args[2] === 'list') {
        return { code: 0, stdout: JSON.stringify([{ name: 'ki', description: `Marketplace from ${agentHome}/marketplace` }]), stderr: '' };
      }
      if (args[0] === 'plugin' && args[1] === 'install') {
        return { code: 1, stdout: '', stderr: 'Error: plugin ki-context@ki is already installed' };
      }
      return { code: 0, stdout: 'ok', stderr: '' };
    };
    await codebuddyModule.install(makeCtx({ runCli: reinstallRunCli }), 'plugin');
    assert.ok(calls.some((c) => c.join(' ') === 'plugin marketplace update ki'), '重装必须先刷新本地市场索引');
    assert.ok(calls.some((c) => c.join(' ') === 'plugin update ki-context@ki'), '已安装插件必须显式 update 刷新缓存');
    assert.ok(calls.some((c) => c.join(' ') === 'plugin enable ki-context@ki'));
  });

  it('非标准 settings.json hooks 结构拒绝覆盖（CONFIG_INVALID），原文件与 install.json 不被改写（Q5）', async () => {
    const badTexts = [
      '{not json',
      '[1,2]',
      '{"hooks": null}',
      '{"hooks": []}',
      '{"hooks": "bad"}',
      '{"hooks": {"SessionStart": {}}}',
      '{"hooks": {"SessionStart": [{"hooks": "bad"}]}}',
    ];
    for (const text of badTexts) {
      assert.throws(() => mergeCodebuddySettingsForTest(text, path.join(agentHome, 'hook.mjs'), false), (e) => e instanceof ClientError && e.code === 'CONFIG_INVALID');
    }

    const settingsPath = path.join(root, 'nonstd-settings.json');
    const originalText = '{"model":"keep-me","hooks":{"SessionStart":"not-an-array"}}';
    fs.writeFileSync(settingsPath, originalText, 'utf8');
    await assert.rejects(
      () => codebuddyModule.install(makeCtx({ settingsPath }), 'settings'),
      (e) => e instanceof ClientError && e.code === 'CONFIG_INVALID',
    );
    assert.equal(fs.readFileSync(settingsPath, 'utf8'), originalText, '结构非法时绝不覆盖用户 settings.json');
    assert.ok(!fs.existsSync(path.join(agentHome, 'install.json')), 'settings 合并失败不得写入成功安装记录');
  });

  it('卸载时 install.json 的 hookScript 越界到 agentHome 之外：不删外部文件也不动其匹配的 settings（Q6）', async () => {
    const outsideScript = path.join(root, 'outside-victim-hook.mjs');
    fs.writeFileSync(outsideScript, '// external file must survive\n', 'utf8');
    const externalSettings = path.join(root, 'external-settings.json');
    const extSettingsObj = {
      hooks: {
        SessionStart: [
          { matcher: '', hooks: [{ type: 'command', command: `node "${outsideScript}" session-start` }] },
          { matcher: '', hooks: [{ type: 'command', command: 'my-other-session-hook.sh' }] },
        ],
      },
    };
    fs.writeFileSync(externalSettings, JSON.stringify(extSettingsObj, null, 2), 'utf8');
    fs.mkdirSync(agentHome, { recursive: true });
    fs.writeFileSync(path.join(agentHome, 'hook.mjs'), '// canonical\n', 'utf8');
    fs.writeFileSync(path.join(agentHome, 'install.json'), JSON.stringify({ mode: 'settings', hookScript: outsideScript, settingsPath: externalSettings }), 'utf8');

    await codebuddyModule.uninstall({ agentHome, configPath, settingsPath: externalSettings, runCli: fakeRunCliFactory() });

    assert.ok(fs.existsSync(outsideScript), 'agentHome 外的 hookScript 绝不删除');
    assert.equal(fs.readFileSync(externalSettings, 'utf8'), JSON.stringify(extSettingsObj, null, 2), '越界 hookScript 不得用于清理任何 settings.json');
    assert.ok(!fs.existsSync(path.join(agentHome, 'hook.mjs')), 'agentHome 内的规范 hook.mjs 正常清理');
    assert.ok(!fs.existsSync(path.join(agentHome, 'install.json')));
  });
});

describe('真实生成的插件 hook.mjs 子进程协议', () => {
  it('安装产物里的 hook.mjs 子进程 exit 0、stderr 为空、stdout 含规则、写完即退（<2s）', async () => {
    await codebuddyModule.install(makeCtx({ runtimeAbsPath: path.resolve('dist/hook/runtime-api.js') }), 'plugin');
    const hookScript = path.join(agentHome, 'marketplace', 'plugins', 'ki-context', 'hook.mjs');
    assert.ok(fs.existsSync(hookScript));

    const proj = path.join(root, 'gitproj');
    fs.mkdirSync(path.join(proj, '.git'), { recursive: true });

    const res = await runNodeChild(hookScript, ['session-start'], {
      input: `﻿${JSON.stringify({ session_id: 'e2e-child-1', source: 'startup' })}`,
      env: { ...process.env, KI_HOOK_HOME: homeDir, KI_CLIENT_CONFIG: configPath, KI_REMOTE: 'test', CODEBUDDY_PROJECT_DIR: proj },
    });
    assert.equal(res.code, 0, `exit code 非 0: ${res.stderr}`);
    assert.equal(res.stderr, '', `stderr 不应有输出: ${res.stderr}`);
    assert.ok(res.elapsedMs < 2000, `子进程应快速退出（实际 ${res.elapsedMs}ms）`);
    const parsed = JSON.parse(res.stdout);
    assert.ok(parsed.hookSpecificOutput.additionalContext.includes('E2E_RULE_9921'));
    assert.ok(fs.existsSync(path.join(agentHome, 'state')), '状态应写入本 agent 自己的 state 目录');

    const bad = await runNodeChild(hookScript, ['session-start'], {
      input: 'not-json',
      env: { ...process.env, KI_HOOK_HOME: path.join(root, 'empty-home'), KI_CLIENT_CONFIG: path.join(root, 'nonexistent.yaml') },
    });
    assert.equal(bad.code, 0);
    assert.equal(bad.stderr, '');
    assert.deepEqual(JSON.parse(bad.stdout), {});
  });
});

describe('doctor / status --json', () => {
  it('doctor 输出归一目录与注入预览 JSON，status 经 CODEBUDDY_BIN mock 隔离真实 CLI', async () => {
    process.env.KI_HOOK_HOME = homeDir;
    process.env.KI_REMOTE = 'test';
    process.env.MOCK_CODEBUDDY_PLUGIN_LIST_OUT = 'ki-context@ki (mocked)';
    const lines = [];
    const orig = console.log;
    console.log = (...parts) => lines.push(parts.join(' '));
    try {
      const code = await runHook(parseArgs(['doctor', 'codebuddy', '--cwd', '/tmp/unmatched-test-dir', '--json']), configPath);
      assert.equal(code, 0);
      const report = JSON.parse(lines.join('\n'));
      assert.equal(report.matched, true);
      assert.equal(report.scope, 'mem');
      assert.equal(report.pluginListedInCodebuddy, true, 'doctor 的 statusExtra 同样走 CODEBUDDY_BIN mock（mock 输出含 ki-context 时应为 true）');
      lines.length = 0;
      await runHook(parseArgs(['status', 'codebuddy', '--json']), configPath);
      const statusJson = JSON.parse(lines.join('\n'));
      assert.equal(statusJson.agent, 'codebuddy');
      assert.equal(statusJson.pluginListedInCodebuddy, true, 'mock 的 plugin list 输出含 ki-context 应判 true，证明读的是 mock 而非真实本机 CLI');
    } finally {
      console.log = orig;
    }
  });

  it('doctor unmatched 分支返回 matched:false（不再被恒 matched mock 掩盖）', async () => {
    process.env.KI_HOOK_HOME = homeDir;
    process.env.KI_REMOTE = 'test';
    contextOverride = (req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, unmatched: true, source: 'cwd' }));
    };
    const lines = [];
    const orig = console.log;
    console.log = (...parts) => lines.push(parts.join(' '));
    try {
      const code = await runHook(parseArgs(['doctor', 'codebuddy', '--cwd', '/tmp/unmatched-test-dir', '--json']), configPath);
      assert.equal(code, 0);
      const report = JSON.parse(lines.join('\n'));
      assert.equal(report.matched, false);
      assert.equal(report.scope, undefined);
    } finally {
      console.log = orig;
    }
  });

  it('doctor truncated 字段使用精确裁剪标志（中文短 block 回退截断也正确报 true）', async () => {
    process.env.KI_HOOK_HOME = homeDir;
    process.env.KI_REMOTE = 'test';
    fs.mkdirSync(agentHome, { recursive: true });
    fs.writeFileSync(path.join(agentHome, 'install.json'), JSON.stringify({ maxBytes: 80 }), 'utf8');
    contextOverride = (req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, scope: 'mem', block: '中'.repeat(15), sections: { rules: '', links: '', resources: '', events: '', views: '' } }));
    };
    const lines = [];
    const orig = console.log;
    console.log = (...parts) => lines.push(parts.join(' '));
    try {
      await runHook(parseArgs(['doctor', 'codebuddy', '--json']), configPath);
      const report = JSON.parse(lines.join('\n'));
      assert.equal(report.truncated, true);
      assert.ok(report.injectedBytes <= 80);
      lines.length = 0;
      await runHook(parseArgs(['doctor', 'codebuddy']), configPath);
      assert.ok(lines.join('\n').includes('（已按规则优先裁剪）'));
    } finally {
      console.log = orig;
    }
  });
});

describe('T3 复审卸载安全与市场边界回归', () => {
  it('注销市场要求来源路径精确等于本 marketplaceDir：相邻 codebuddy2 / 非同名 ki 不误删', async () => {
    marketplaceListStdout = JSON.stringify([
      { name: 'ki', type: 'directory', description: `Marketplace from ${agentHome}2/marketplace` },
      { name: 'ki-similar', type: 'directory', description: `Marketplace from ${path.join(agentHome, 'marketplace')}` },
    ]);
    await codebuddyModule.uninstall(makeCtx());
    assert.ok(!fakeRunCliCalls.some((c) => c.join(' ') === 'plugin marketplace remove ki'), '相邻前缀路径或非精确同名不得触发注销');

    fakeRunCliCalls = [];
    marketplaceListStdout = JSON.stringify([{ name: 'ki', type: 'directory', path: path.join(agentHome, 'marketplace') }]);
    await codebuddyModule.uninstall(makeCtx());
    assert.ok(fakeRunCliCalls.some((c) => c.join(' ') === 'plugin marketplace remove ki'), 'path 字段精确匹配本 marketplaceDir 时应正常注销');
  });

  it('非 JSON marketplace list 输出按行判断，杜绝 A 行有 ki B 行有路径的跨行误配', async () => {
    const ownDir = path.join(agentHome, 'marketplace');
    marketplaceListStdout = `ki - Marketplace from /other/external/mkt\nother-name - Marketplace from ${ownDir}\n`;
    await codebuddyModule.uninstall(makeCtx());
    assert.ok(!fakeRunCliCalls.some((c) => c.join(' ') === 'plugin marketplace remove ki'), '跨行拼凑不得误注销');

    fakeRunCliCalls = [];
    marketplaceListStdout = `ki - Marketplace from ${ownDir}\n`;
    await codebuddyModule.uninstall(makeCtx());
    assert.ok(fakeRunCliCalls.some((c) => c.join(' ') === 'plugin marketplace remove ki'));
  });

  it('卸载遇非法 settings.json：不改写非法文件、继续注销市场并清理自有文件且整体不抛错（Q4）', async () => {
    const hookPath = path.join(agentHome, 'hook.mjs');
    fs.mkdirSync(path.join(agentHome, 'marketplace'), { recursive: true });
    fs.writeFileSync(hookPath, '// canonical hook\n', 'utf8');
    fs.writeFileSync(path.join(agentHome, 'marketplace', 'dummy.txt'), 'mkt\n', 'utf8');
    const badSettings = path.join(root, 'broken-settings.json');
    const brokenText = '{"hooks": [1, 2,], "note": "' + hookPath + '"';
    fs.writeFileSync(badSettings, brokenText, 'utf8');
    fs.writeFileSync(path.join(agentHome, 'install.json'), JSON.stringify({ mode: 'settings', hookScript: hookPath, settingsPath: badSettings }), 'utf8');

    process.env.KI_SETTINGS_PATH = badSettings;
    try {
      const res = await codebuddyModule.uninstall({ agentHome, configPath, settingsPath: badSettings, runCli: fakeRunCliFactory() });
      assert.ok(Array.isArray(res.notes));
      assert.ok(res.notes.some((n) => n.includes('跳过') && n.includes(badSettings)), 'notes 应提示跳过非法 settings 清理');
    } finally {
      delete process.env.KI_SETTINGS_PATH;
    }

    assert.equal(fs.readFileSync(badSettings, 'utf8'), brokenText, '非法 JSON 必须原样保留不强行改写');
    assert.ok(fakeRunCliCalls.some((c) => c.join(' ') === 'plugin marketplace remove ki'), 'settings 清理失败不得中断自有市场注销');
    assert.ok(!fs.existsSync(path.join(agentHome, 'marketplace')), 'settings 清理失败不得残留 marketplace 目录');
    assert.ok(!fs.existsSync(hookPath), 'settings 清理失败不得残留 hook.mjs');
    assert.ok(!fs.existsSync(path.join(agentHome, 'install.json')), 'settings 清理失败不得残留 install.json');
  });

  it('settings 卸载精确匹配完整 hook.mjs：不误删 .bak、不因 note 字段重写、保留原有空组且不补空事件键（F-B1）', async () => {
    const hookPath = path.join(agentHome, 'hook.mjs');
    fs.mkdirSync(agentHome, { recursive: true });
    fs.writeFileSync(hookPath, '// canonical\n', 'utf8');
    const customSettings = path.join(root, 'precise-settings.json');
    fs.writeFileSync(path.join(agentHome, 'install.json'), JSON.stringify({ mode: 'settings', hookScript: hookPath, settingsPath: customSettings }), 'utf8');
    const bakCmd = `node "${hookPath}.bak" session-start`;

    process.env.KI_SETTINGS_PATH = customSettings;
    try {
      // Case 1：只有 note 字段提到 hookPath、SessionStart 挂的是 hook.mjs.bak，且文件为非格式化单行 JSON
      const compactOnly = JSON.stringify({ note: hookPath, hooks: { SessionStart: [{ hooks: [{ type: 'command', command: bakCmd }] }] } });
      fs.writeFileSync(customSettings, compactOnly, 'utf8');
      await codebuddyModule.uninstall({ agentHome, configPath, settingsPath: customSettings, runCli: fakeRunCliFactory() });
      assert.equal(fs.readFileSync(customSettings, 'utf8'), compactOnly, '无自有命令匹配时绝不改写 settings.json（连格式化都不变）');
      assert.ok(!fs.existsSync(hookPath), '规范 hook.mjs 文件本身仍正常被卸载清理');
    } finally {
      delete process.env.KI_SETTINGS_PATH;
    }

    // Case 2：同时存在自有命令、.bak 命令、用户原有空组，且不配置 UserPromptSubmit
    fs.mkdirSync(agentHome, { recursive: true });
    fs.writeFileSync(hookPath, '// canonical\n', 'utf8');
    fs.writeFileSync(path.join(agentHome, 'install.json'), JSON.stringify({ mode: 'settings', hookScript: hookPath, settingsPath: customSettings }), 'utf8');
    const ownCmd = `ELECTRON_RUN_AS_NODE=1 "\${CODEBUDDY_NODE_BIN:-node}" "${hookPath}" session-start`;
    const mixedObj = {
      model: 'keep',
      hooks: {
        SessionStart: [
          { matcher: '', hooks: [{ type: 'command', command: ownCmd }] },
          { matcher: '', hooks: [{ type: 'command', command: bakCmd }] },
        ],
        PreCompact: [{ matcher: 'empty-marker', hooks: [] }],
      },
    };
    fs.writeFileSync(customSettings, JSON.stringify(mixedObj, null, 4), 'utf8');
    await codebuddyModule.uninstall({ agentHome, configPath, settingsPath: customSettings, runCli: fakeRunCliFactory() });
    const parsed = JSON.parse(fs.readFileSync(customSettings, 'utf8'));
    assert.equal(parsed.model, 'keep');
    assert.deepEqual(parsed.hooks.SessionStart, [{ matcher: '', hooks: [{ type: 'command', command: bakCmd }] }], '只摘自有精确命令，保留 .bak 邻近脚本');
    assert.deepEqual(parsed.hooks.PreCompact, [{ matcher: 'empty-marker', hooks: [] }], '用户原本存在的空 hooks 组原样保留');
    assert.ok(!('UserPromptSubmit' in parsed.hooks), '摘除时不凭空生成 UserPromptSubmit 空数组键');
  });

  it('marketplace 路径后缀为 .bak 时不触发注销（JSON 与非 JSON 双分支，F-B2）', async () => {
    const bakDir = `${path.join(agentHome, 'marketplace')}.bak`;
    marketplaceListStdout = JSON.stringify([{ name: 'ki', type: 'directory', description: `Marketplace from ${bakDir}` }]);
    await codebuddyModule.uninstall(makeCtx());
    assert.ok(!fakeRunCliCalls.some((c) => c.join(' ') === 'plugin marketplace remove ki'), 'JSON .bak 路径不得注销');

    fakeRunCliCalls = [];
    marketplaceListStdout = `ki - Marketplace from ${bakDir}\n`;
    await codebuddyModule.uninstall(makeCtx());
    assert.ok(!fakeRunCliCalls.some((c) => c.join(' ') === 'plugin marketplace remove ki'), '非 JSON .bak 路径不得注销');
  });
});
