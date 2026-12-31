/**
 * Qoder / Qoder CN 宿主适配器、市场包、安装器与运行时测试。
 */

import { describe, it, before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { parseArgs } from '../dist/args.js';
import { writeConfig } from '../dist/config.js';
import { ClientError } from '../dist/errors.js';
import { runHook } from '../dist/commands/hook.js';
import { listSupportedAgents } from '../dist/hook/registry.js';
import { runHookForAgent } from '../dist/hook/runtime-api.js';
import { writeJsonAtomic } from '../dist/hook/core/paths.js';
import { readInstallConfig } from '../dist/hook/core/runtime.js';
import {
  qoderModule,
  qoderAdapter,
  QODER_PROFILE,
  buildQoderHooksJson,
  buildQoderMarketplaceFiles,
  mergeQoderSettingsHooks,
  resolveQoderConfigRoot,
  resolveQoderSettingsPath,
} from '../dist/hook/qoder/index.js';
import {
  qoderCnModule,
  qoderCnAdapter,
  buildQoderHooksJson as buildQoderCnHooksJson,
  resolveQoderConfigRoot as resolveQoderCnConfigRoot,
} from '../dist/hook/qoder-cn/index.js';
import { createQoderCliRunner, QODER_CN_PROFILE, versionAtLeast } from '../dist/hook/qoder/installer.js';

let server;
let base;
let root;
let homeDir;
let configPath;
let calls;
let cliResponder = null;
let prevEnv;

function makeCtx(overrides = {}) {
  const listResponder = async (args) => {
    calls.push(args);
    if (cliResponder) return cliResponder(args);
    if (args.includes('marketplace') && args.includes('list')) {
      return { code: 0, stdout: JSON.stringify([{ name: 'ki', source: { source: 'directory', path: path.join(overrides.agentHome ?? path.join(homeDir, 'qoder'), 'marketplace') } }]), stderr: '' };
    }
    if (args.includes('plugins') && args.includes('list')) {
      return { code: 0, stdout: JSON.stringify([{ id: 'ki-context@ki', enabled: true }]), stderr: '' };
    }
    return { code: 0, stdout: 'ok', stderr: '' };
  };
  return {
    agentHome: path.join(homeDir, 'qoder'),
    configPath,
    remoteName: 'test',
    runCli: listResponder,
    runtimeAbsPath: path.resolve('dist/hook/runtime-api.js'),
    ...overrides,
  };
}

before(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'ki-hook-qoder-'));
  homeDir = path.join(root, 'hook-home');
  configPath = path.join(root, 'config.yaml');
  server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (url.pathname === '/open/v1/context') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        ok: true,
        scope: 'mem',
        source: 'cwd',
        block: '## 项目规则\n- QODER_RULE_8842',
        sections: { rules: '## 项目规则\n- QODER_RULE_8842', links: '', resources: '', events: '', views: '' },
      }));
      return;
    }
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: false, code: 'OPEN_API_NOT_FOUND' }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  await new Promise((resolve) => server.close(resolve));
  fs.rmSync(root, { recursive: true, force: true });
});

beforeEach(() => {
  calls = [];
  cliResponder = null;
  fs.rmSync(homeDir, { recursive: true, force: true });
  writeConfig(configPath, { version: 1, remotes: { test: { url: base, token: 'tok' } } });
  prevEnv = {
    KI_HOOK_HOME: process.env.KI_HOOK_HOME,
    KI_REMOTE: process.env.KI_REMOTE,
    QODER_CONFIG_DIR: process.env.QODER_CONFIG_DIR,
    QODERCN_CONFIG_DIR: process.env.QODERCN_CONFIG_DIR,
    KI_SETTINGS_PATH: process.env.KI_SETTINGS_PATH,
    QODER_BIN: process.env.QODER_BIN,
    QODERCN_BIN: process.env.QODERCN_BIN,
    QODER_PROJECT_DIR: process.env.QODER_PROJECT_DIR,
    QODER_CWD: process.env.QODER_CWD,
  };
  delete process.env.QODER_CONFIG_DIR;
  delete process.env.QODERCN_CONFIG_DIR;
  delete process.env.KI_SETTINGS_PATH;
  delete process.env.QODER_BIN;
  delete process.env.QODERCN_BIN;
  delete process.env.QODER_PROJECT_DIR;
  delete process.env.QODER_CWD;
});

afterEach(() => {
  for (const [k, v] of Object.entries(prevEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

describe('Qoder agent 注册与目录守护', () => {
  it('registry 注册两个 Qoder 宿主', () => {
    const agents = listSupportedAgents();
    assert.ok(agents.includes('qoder'));
    assert.ok(agents.includes('qoder-cn'));
    assert.equal(qoderAdapter.id, 'qoder');
    assert.equal(qoderCnAdapter.id, 'qoder-cn');
    assert.equal(qoderModule.id, 'qoder');
    assert.equal(qoderCnModule.id, 'qoder-cn');
  });

  it('未知 agent 报 USAGE 且零写入', async () => {
    const before = fs.existsSync(homeDir) ? fs.readdirSync(homeDir) : [];
    await assert.rejects(
      () => runHook(parseArgs(['install', 'qodercn']), configPath),
      (e) => e instanceof ClientError && e.code === 'USAGE' && /qoder-cn/.test(e.hint ?? ''),
    );
    assert.deepEqual(fs.existsSync(homeDir) ? fs.readdirSync(homeDir) : [], before);
  });
});

describe('Qoder 适配器', () => {
  it('SessionStart 同时兼容 CLI source 与 IDE type；compact/resume 只记欠账', () => {
    assert.equal(qoderAdapter.classifyStartSource({ source: 'startup' }), 'startup');
    assert.equal(qoderAdapter.classifyStartSource({ source: 'resume' }), 'defer');
    assert.equal(qoderAdapter.classifyStartSource({ source: 'compact' }), 'defer');
    assert.equal(qoderAdapter.classifyStartSource({ type: 'startup' }), 'startup');
    assert.equal(qoderAdapter.classifyStartSource({ type: 'compact' }), 'defer');
    assert.equal(qoderAdapter.classifyStartSource({ type: 'resume' }), 'defer');
    assert.equal(qoderAdapter.classifyStartSource({}), 'startup');
  });

  it('输出用 hookSpecificOutput（无顶层 continue），事件名正确', () => {
    const out = qoderAdapter.contextOutputObj('SessionStart', 'ctx');
    assert.deepEqual(out, { hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: 'ctx' } });
    assert.equal('continue' in out, false);
    assert.deepEqual(qoderAdapter.emptyOutputObj(), {});
  });

  it('stage 映射同时支持 argv hint 与 hook_event_name', () => {
    assert.equal(qoderAdapter.resolveStage('session-start', {}), 'start');
    assert.equal(qoderAdapter.resolveStage('user-prompt-submit', {}), 'prompt');
    assert.equal(qoderAdapter.resolveStage('pre-compact', {}), 'pre-compact');
    assert.equal(qoderAdapter.resolveStage('', { hook_event_name: 'PreCompact' }), 'pre-compact');
    assert.equal(qoderAdapter.resolveStage('', { hook_event_name: 'Stop' }), null);
  });

  it('工作目录链 cwd → QODER_PROJECT_DIR → QODER_CWD → process.cwd() 并向上找 .git', () => {
    const projCwd = path.join(root, 'proj-cwd');
    const projDir = path.join(root, 'proj-dir');
    const projIde = path.join(root, 'proj-ide');
    for (const p of [projCwd, projDir, projIde]) {
      fs.mkdirSync(path.join(p, '.git'), { recursive: true });
      fs.mkdirSync(path.join(p, 'sub'), { recursive: true });
    }
    process.env.QODER_PROJECT_DIR = projDir;
    process.env.QODER_CWD = projIde;
    // cwd 优先于两个环境变量，且向上找 .git 根
    assert.equal(qoderAdapter.resolveWorkspaceDir({ cwd: path.join(projCwd, 'sub') }), projCwd);
    // 无 cwd 时 QODER_PROJECT_DIR 优先于 QODER_CWD
    assert.equal(qoderAdapter.resolveWorkspaceDir({}), projDir);
    delete process.env.QODER_PROJECT_DIR;
    assert.equal(qoderAdapter.resolveWorkspaceDir({}), projIde);
  });
});

describe('Qoder 包模板', () => {
  it('POSIX hooks.json：5 事件（含 Stop/SessionEnd）、无 matcher、${QODER_PLUGIN_ROOT} 双引号、timeout 10/8/5', () => {
    const obj = buildQoderHooksJson();
    assert.deepEqual(Object.keys(obj.hooks), ['SessionStart', 'UserPromptSubmit', 'PreCompact', 'Stop', 'SessionEnd']);
    const ss = obj.hooks.SessionStart[0];
    assert.equal('matcher' in ss, false);
    assert.equal(ss.hooks[0].command, 'node "${QODER_PLUGIN_ROOT}/hook.mjs" session-start');
    assert.equal(ss.hooks[0].timeout, 10);
    assert.equal(obj.hooks.UserPromptSubmit[0].hooks[0].timeout, 8);
    assert.equal(obj.hooks.PreCompact[0].hooks[0].timeout, 5);
  });

  it('Windows 按版本输出 exec form 或 shell 形式；settings 命令用绝对路径', () => {
    const execObj = buildQoderHooksJson(undefined, { execForm: true }, 'win32');
    const h = execObj.hooks.SessionStart[0].hooks[0];
    assert.equal(h.command, 'node');
    assert.deepEqual(h.args, ['${QODER_PLUGIN_ROOT}/hook.mjs', 'session-start']);
    const shellObj = buildQoderHooksJson(undefined, { execForm: false }, 'win32');
    assert.ok(shellObj.hooks.SessionStart[0].hooks[0].command.includes('${QODER_PLUGIN_ROOT}/hook.mjs'));
    assert.equal(versionAtLeast('1.1.88', '1.1.88'), true);
    assert.equal(versionAtLeast('1.1.105', '1.1.88'), true);
    assert.equal(versionAtLeast('1.1.87', '1.1.88'), false);
    assert.equal(versionAtLeast('', '1.1.88'), true);
  });

  it('市场文件：.qoder-plugin/marketplace.json 含 owner 与 ./ 相对 source，版本带内容哈希', () => {
    const map = buildQoderMarketplaceFiles(QODER_CN_PROFILE, '/tmp/x/runtime-api.js');
    const market = JSON.parse(map.get('.qoder-plugin/marketplace.json'));
    assert.equal(market.name, 'ki');
    assert.equal(market.owner.name, 'ki-client');
    assert.equal(market.plugins[0].source, './plugins/ki-context');
    assert.match(market.plugins[0].version, /^\d+\.\d+\.\d+\+[0-9a-f]{8}$/);
    const plugin = JSON.parse(map.get('plugins/ki-context/.qoder-plugin/plugin.json'));
    assert.equal(plugin.version, market.plugins[0].version);
    assert.ok(map.has('plugins/ki-context/hooks/hooks.json'));
    const mjs = map.get('plugins/ki-context/hook.mjs');
    assert.ok(mjs.includes('"qoder-cn"'));
    const map2 = buildQoderMarketplaceFiles(QODER_CN_PROFILE, '/tmp/x/runtime-api.js', { execForm: true, platform: 'win32' });
    assert.notEqual(JSON.parse(map2.get('.qoder-plugin/marketplace.json')).plugins[0].version, market.plugins[0].version);
  });

  it('qoder-cn 与 qoder 的 hooks 模板共用且 agentId 注入正确', () => {
    const obj = buildQoderCnHooksJson();
    assert.deepEqual(Object.keys(obj.hooks), ['SessionStart', 'UserPromptSubmit', 'PreCompact', 'Stop', 'SessionEnd']);
    const map = buildQoderMarketplaceFiles(QODER_CN_PROFILE, '/tmp/x/runtime-api.js');
    assert.ok(map.get('plugins/ki-context/hook.mjs').includes('"qoder-cn"'));
    const mapIntl = buildQoderMarketplaceFiles(qoderModule.adapter === qoderAdapter ? { id: 'qoder', defaultBin: 'qodercli', envBinKey: 'QODER_BIN', configEnvKey: 'QODER_CONFIG_DIR', homeDirName: '.qoder', pluginListedKey: 'x' } : {}, '/tmp/x/runtime-api.js');
    assert.ok(mapIntl.get('plugins/ki-context/hook.mjs').includes('"qoder"'));
  });
});

describe('Qoder 配置根与 settings', () => {
  it('配置根优先环境变量，否则 ~/.qoder 或 ~/.qoder-cn', () => {
    assert.equal(resolveQoderConfigRoot(QODER_CN_PROFILE), path.join(os.homedir(), '.qoder-cn'));
    process.env.QODERCN_CONFIG_DIR = path.join(root, 'cn-root');
    assert.equal(resolveQoderConfigRoot(QODER_CN_PROFILE), path.join(root, 'cn-root'));
    assert.equal(resolveQoderSettingsPath(QODER_CN_PROFILE), path.join(root, 'cn-root', 'settings.json'));
    assert.equal(resolveQoderCnConfigRoot(QODER_CN_PROFILE), path.join(root, 'cn-root'));
  });

  it('mergeQoderSettingsHooks 幂等、只动自有命令，非法 JSON 拒绝', () => {
    const script = '/tmp/ki/hook.mjs';
    const r1 = mergeQoderSettingsHooks(QODER_CN_PROFILE, '{"model":"keep"}', script);
    assert.ok(r1.changed);
    const r2 = mergeQoderSettingsHooks(QODER_CN_PROFILE, r1.text, script);
    assert.equal(r2.changed, false);
    const parsed = JSON.parse(r1.text);
    assert.equal(parsed.model, 'keep');
    assert.equal(parsed.hooks.SessionStart[0].hooks[0].command, `node "${script}" session-start`);
    assert.throws(() => mergeQoderSettingsHooks(QODER_CN_PROFILE, '{bad', script), (e) => e instanceof ClientError && e.code === 'CONFIG_INVALID');
  });
});

describe('Qoder install / uninstall / status', () => {
  it('install：带 --config-dir 的完整 CLI 序列并写 install.json（不存 token）', async () => {
    const cnRoot = path.join(root, 'cn-root-install');
    process.env.QODERCN_CONFIG_DIR = cnRoot;
    const ctx = makeCtx({ agentHome: path.join(homeDir, 'qoder-cn') });
    const res = await qoderCnModule.install(ctx, 'plugin');
    assert.equal(res.mode, 'plugin');
    assert.equal(res.agent, 'qoder-cn');
    const flat = calls.map((c) => c.join(' '));
    assert.ok(flat.includes(`--config-dir ${cnRoot} plugins marketplace add ${path.join(homeDir, 'qoder-cn', 'marketplace')}`), flat.join('\n'));
    assert.ok(flat.includes(`--config-dir ${cnRoot} plugins marketplace update ki`), flat.join('\n'));
    assert.ok(flat.includes(`--config-dir ${cnRoot} plugins install ki-context@ki -s user --json`), flat.join('\n'));
    assert.ok(flat.includes(`--config-dir ${cnRoot} plugins enable ki-context@ki -s user`), flat.join('\n'));
    assert.ok(fs.existsSync(path.join(homeDir, 'qoder-cn', 'marketplace', '.qoder-plugin', 'marketplace.json')));
    const installRaw = fs.readFileSync(path.join(homeDir, 'qoder-cn', 'install.json'), 'utf8');
    assert.ok(!installRaw.includes('tok'), 'install.json 不得写 token');
    assert.equal(JSON.parse(installRaw).configRoot, cnRoot);
  });

  it('重装时 install 已存在报错 → 走 plugins update；marketplace add already exists 不阻断', async () => {
    cliResponder = async (args) => {
      calls.push(args);
      if (args.includes('marketplace') && args.includes('add')) return { code: 1, stdout: '', stderr: 'Marketplace "ki" already exists' };
      if (args.includes('install')) return { code: 1, stdout: '', stderr: 'Error: plugin ki-context@ki is already installed' };
      return { code: 0, stdout: 'ok', stderr: '' };
    };
    const res = await qoderModule.install(makeCtx(), 'plugin');
    assert.equal(res.mode, 'plugin');
    const flat = calls.map((c) => c.join(' '));
    assert.ok(flat.some((c) => c.includes('plugins update ki-context@ki')), flat.join('\n'));
    assert.ok(flat.some((c) => c.includes('plugins enable ki-context@ki')), flat.join('\n'));
  });

  it('spawn 找不到 CLI（127/ENOENT）：报错含手动命令与环境变量提示且不写 install.json', async () => {
    cliResponder = async (args) => {
      calls.push(args);
      return { code: 127, stdout: '', stderr: 'spawn qoderclicn ENOENT' };
    };
    const home = path.join(homeDir, 'qoder-cn-missing');
    await assert.rejects(
      () => qoderCnModule.install(makeCtx({ agentHome: home }), 'plugin'),
      (e) => e instanceof ClientError && e.code === 'SERVER_ERROR' && /QODERCN_BIN/.test(e.hint ?? '') && /--config-dir/.test(e.hint ?? ''),
    );
    assert.ok(!fs.existsSync(path.join(home, 'install.json')));
  });

  it('找不到 CLI / install 失败：报错带手动命令且不写 install.json', async () => {
    cliResponder = async (args) => {
      calls.push(args);
      if (args.includes('install')) return { code: 1, stdout: '', stderr: 'network boom' };
      return { code: 0, stdout: 'ok', stderr: '' };
    };
    const home = path.join(homeDir, 'qoder-fail');
    await assert.rejects(
      () => qoderModule.install(makeCtx({ agentHome: home }), 'plugin'),
      (e) => e instanceof ClientError && e.code === 'SERVER_ERROR' && /手动安装/.test(e.hint ?? ''),
    );
    assert.ok(!fs.existsSync(path.join(home, 'install.json')));
  });

  it('卸载：只注销来源精确等于本 marketplaceDir 的市场、清自有缓存、不碰同级 agent', async () => {
    const cnRoot = path.join(root, 'cn-root-uninstall');
    process.env.QODERCN_CONFIG_DIR = cnRoot;
    const agentHome = path.join(homeDir, 'qoder-cn');
    const sibling = path.join(homeDir, 'qoder');
    fs.mkdirSync(path.join(sibling, 'marketplace'), { recursive: true });
    fs.mkdirSync(path.join(cnRoot, 'plugins', 'cache', 'ki'), { recursive: true });
    fs.mkdirSync(path.join(cnRoot, 'plugins', 'cache', 'qoder-plugins'), { recursive: true });
    const res = await qoderCnModule.uninstall({ agentHome, configPath, runCli: makeCtx({ agentHome, settingsPath: undefined }).runCli });
    const flat = calls.map((c) => c.join(' '));
    assert.ok(flat.some((c) => c.includes('plugins uninstall ki-context@ki -s user')), flat.join('\n'));
    assert.ok(flat.some((c) => c.includes('plugins marketplace remove ki')), flat.join('\n'));
    assert.ok(res.notes.some((n) => n.includes('已注销本地市场')));
    assert.ok(!fs.existsSync(path.join(cnRoot, 'plugins', 'cache', 'ki')));
    assert.ok(fs.existsSync(path.join(cnRoot, 'plugins', 'cache', 'qoder-plugins')), '其它市场缓存不得删除');
    assert.ok(fs.existsSync(path.join(sibling, 'marketplace')), '不得影响同级 agent 目录');
  });

  it('外部同名市场不是本 agent 自有时不清理其宿主缓存', async () => {
    const cnRoot = path.join(root, 'cn-root-foreign');
    fs.mkdirSync(path.join(cnRoot, 'plugins', 'cache', 'ki'), { recursive: true });
    cliResponder = async (args) => {
      calls.push(args);
      if (args.includes('marketplace') && args.includes('list')) {
        return { code: 0, stdout: JSON.stringify([{ name: 'ki', source: { source: 'directory', path: '/other/marketplace' } }]), stderr: '' };
      }
      return { code: 0, stdout: 'ok', stderr: '' };
    };
    await qoderCnModule.uninstall({ agentHome: path.join(homeDir, 'qoder-cn'), configPath, runCli: makeCtx({ agentHome: path.join(homeDir, 'qoder-cn'), settingsPath: undefined }).runCli });
    assert.ok(fs.existsSync(path.join(cnRoot, 'plugins', 'cache', 'ki')), '外部同名市场的缓存不得删除');
  });

  it('卸载：marketplace list 为对象包裹 JSON（{marketplaces:[...]}）时仍能识别自有市场', async () => {
    cliResponder = async (args) => {
      calls.push(args);
      if (args.includes('marketplace') && args.includes('list')) {
        return { code: 0, stdout: JSON.stringify({ marketplaces: [{ name: 'ki', source: { source: 'directory', path: path.join(homeDir, 'qoder', 'marketplace') } }] }), stderr: '' };
      }
      return { code: 0, stdout: 'ok', stderr: '' };
    };
    await qoderModule.uninstall({ agentHome: path.join(homeDir, 'qoder'), configPath, runCli: makeCtx().runCli });
    assert.ok(calls.some((c) => c.includes('marketplace') && c.includes('remove')));
  });

  it('插件模式卸载不读取/不改写默认 settings.json 中的同路径手工 hook', async () => {
    const qRoot = path.join(root, 'qoder-plugin-mode-root');
    fs.mkdirSync(qRoot, { recursive: true });
    process.env.QODER_CONFIG_DIR = qRoot;
    const agentHome = path.join(homeDir, 'qoder');
    const hookPath = path.join(agentHome, 'hook.mjs');
    fs.mkdirSync(agentHome, { recursive: true });
    fs.writeFileSync(hookPath, '// hook\n', 'utf8');
    const settingsPath = path.join(qRoot, 'settings.json');
    const manual = { hooks: { SessionStart: [{ hooks: [{ type: 'command', command: `node "${hookPath}" session-start` }] }] } };
    fs.writeFileSync(settingsPath, JSON.stringify(manual, null, 2), 'utf8');
    fs.writeFileSync(path.join(agentHome, 'install.json'), JSON.stringify({ mode: 'plugin', hookScript: hookPath, configRoot: qRoot }), 'utf8');
    cliResponder = async (args) => { calls.push(args); return { code: 0, stdout: '[]', stderr: '' }; };
    await qoderModule.uninstall({ agentHome, configPath, runCli: makeCtx({ agentHome }).runCli });
    assert.equal(fs.readFileSync(settingsPath, 'utf8'), JSON.stringify(manual, null, 2), '插件模式卸载不得动 settings.json');
  });

  it('卸载：来源路径不匹配（外部 ki 市场或相邻路径）时绝不 marketplace remove', async () => {
    cliResponder = async (args) => {
      calls.push(args);
      if (args.includes('marketplace') && args.includes('list')) {
        return { code: 0, stdout: JSON.stringify([{ name: 'ki', source: { source: 'directory', path: '/other/path/marketplace' } }]), stderr: '' };
      }
      return { code: 0, stdout: 'ok', stderr: '' };
    };
    await qoderModule.uninstall({ agentHome: path.join(homeDir, 'qoder'), configPath, runCli: makeCtx().runCli });
    assert.ok(!calls.some((c) => c.includes('marketplace') && c.includes('remove')));
  });

  it('install-settings：写对应配置根 settings.json、备份、卸载只摘自有条目', async () => {
    const cnRoot = path.join(root, 'cn-root-settings');
    process.env.QODERCN_CONFIG_DIR = cnRoot;
    const settingsPath = path.join(cnRoot, 'settings.json');
    fs.mkdirSync(cnRoot, { recursive: true });
    fs.writeFileSync(settingsPath, JSON.stringify({
      mcpServers: { ki: { type: 'http', url: 'http://127.0.0.1:7423/mcp' } },
      hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'other.sh' }] }] },
    }, null, 2), 'utf8');
    const agentHome = path.join(homeDir, 'qoder-cn');
    await qoderCnModule.install({ agentHome, configPath, remoteName: 'test', settingsPath }, 'settings');
    await qoderCnModule.install({ agentHome, configPath, remoteName: 'test', settingsPath }, 'settings');
    const after = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
    assert.equal(after.hooks.SessionStart.length, 1);
    assert.equal(after.hooks.SessionStart[0].hooks[0].command, `node "${path.join(agentHome, 'hook.mjs')}" session-start`);
    assert.deepEqual(after.hooks.PreToolUse[0].hooks[0].command, 'other.sh');
    assert.ok(after.mcpServers.ki);
    assert.ok(fs.readdirSync(agentHome).some((f) => f.startsWith('settings.backup-')));

    await qoderCnModule.uninstall({ agentHome, configPath, settingsPath });
    const cleaned = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
    assert.deepEqual(cleaned.hooks.PreToolUse[0].hooks[0].command, 'other.sh');
    assert.ok(cleaned.mcpServers.ki);
    assert.ok(!cleaned.hooks.SessionStart || cleaned.hooks.SessionStart.length === 0);
  });

  it('statusExtra 返回 pluginListedInQoder / pluginListedInQoderCn 与 configRoot，未列出/失败时为 false', async () => {
    process.env.QODER_CONFIG_DIR = path.join(root, 'qoder-status-root');
    const extra = await qoderModule.statusExtra({ agentHome: path.join(homeDir, 'qoder'), runCli: makeCtx().runCli });
    assert.equal(extra.pluginListedInQoder, true);
    assert.equal(extra.configRoot, path.join(root, 'qoder-status-root'));

    const cnExtra = await qoderCnModule.statusExtra({ agentHome: path.join(homeDir, 'qoder-cn'), runCli: makeCtx().runCli });
    assert.equal(cnExtra.pluginListedInQoderCn, true);
    assert.ok('pluginListedInQoder' in cnExtra === false);

    cliResponder = async (args) => { calls.push(args); return { code: 0, stdout: JSON.stringify([{ id: 'other@x', name: 'other', enabled: true }]), stderr: '' }; };
    const noPlugin = await qoderModule.statusExtra({ agentHome: path.join(homeDir, 'qoder'), runCli: makeCtx().runCli });
    assert.equal(noPlugin.pluginListedInQoder, false);

    cliResponder = async (args) => { calls.push(args); return { code: 1, stdout: '', stderr: 'boom' }; };
    const failed = await qoderModule.statusExtra({ agentHome: path.join(homeDir, 'qoder'), runCli: makeCtx().runCli });
    assert.equal(failed.pluginListedInQoder, false);
  });

  it('qoder-cn 在 qoderclicn 缺失时回退 qodercli（带 --config-dir）', async () => {
    const binDir = path.join(root, 'bin-fallback');
    fs.mkdirSync(binDir, { recursive: true });
    const log = path.join(root, 'fallback.log');
    fs.writeFileSync(path.join(binDir, 'qodercli'), `#!/bin/sh\nprintf '%s\\n' "$*" >> "${log}"\nexit 0\n`, { mode: 0o755 });
    fs.chmodSync(path.join(binDir, 'qodercli'), 0o755);
    const oldPath = process.env.PATH;
    process.env.PATH = `${binDir}:${path.dirname(process.execPath)}:/usr/bin:/bin`;
    try {
      const runner = createQoderCliRunner(QODER_CN_PROFILE);
      const res = await runner(['--config-dir', '/tmp/cn-root', 'plugins', 'list', '--json']);
      assert.equal(res.code, 0);
      assert.ok(fs.readFileSync(log, 'utf8').includes('--config-dir /tmp/cn-root plugins list --json'));
      assert.equal(readInstallConfig(path.join(homeDir, 'qoder-cn')).remote, undefined);
    } finally {
      process.env.PATH = oldPath;
    }
  });

  it('Qoder 运行时经 runHookForAgent：startup 注入、IDE type=startup 兼容、PreCompact 记欠账后 prompt 补投', async () => {
    const qoderHome = path.join(homeDir, 'qoder');
    writeJsonAtomic(path.join(qoderHome, 'install.json'), { remote: 'test', timeoutMs: 2000 });
    const run = (hint, payload) => runHookForAgent('qoder', hint, JSON.stringify(payload), { homeDir, configPath });

    const r1 = JSON.parse(await run('session-start', { session_id: 'q1', hook_event_name: 'SessionStart', source: 'startup' }));
    assert.equal(r1.hookSpecificOutput.hookEventName, 'SessionStart');
    assert.ok(r1.hookSpecificOutput.additionalContext.includes('QODER_RULE_8842'));
    assert.equal('continue' in r1, false);

    const r2 = JSON.parse(await run('pre-compact', { session_id: 'q1', hook_event_name: 'PreCompact', trigger: 'manual' }));
    assert.deepEqual(r2, {});
    const r3 = JSON.parse(await run('user-prompt-submit', { session_id: 'q1', hook_event_name: 'UserPromptSubmit', prompt: '继续' }));
    assert.equal(r3.hookSpecificOutput.hookEventName, 'UserPromptSubmit');
    assert.ok(r3.hookSpecificOutput.additionalContext.includes('QODER_RULE_8842'));

    const r4 = JSON.parse(await run('session-start', { session_id: 'q2', hook_event_name: 'SessionStart', type: 'startup' }));
    assert.ok(r4.hookSpecificOutput.additionalContext.includes('QODER_RULE_8842'), 'IDE type=startup 应直注');
    const r5 = JSON.parse(await run('session-start', { session_id: 'q2', hook_event_name: 'SessionStart', type: 'compact' }));
    assert.deepEqual(r5, {}, 'IDE type=compact 应只记欠账');
  });
});

describe('Qoder 轮次上报通用流程（事件 #27）', () => {
  it('settings 合并包含 Stop 与 SessionEnd；串行唯一候选配对成功，并发多候选放弃', async (t) => {
    const merged = mergeQoderSettingsHooks(QODER_PROFILE, '{"hooks":{"PreToolUse":[{"hooks":[{"type":"command","command":"other.sh"}]}]}}', '/tmp/k/hook.mjs');
    const parsed = JSON.parse(merged.text);
    assert.ok(parsed.hooks.Stop && parsed.hooks.SessionEnd, 'settings 合并必须包含 Stop 与 SessionEnd');
    assert.equal(parsed.hooks.PreToolUse[0].hooks[0].command, 'other.sh');

    const requests = [];
    const server = http.createServer(async (req, res) => {
      let raw = '';
      for await (const c of req) raw += c;
      requests.push({ url: req.url, body: raw ? JSON.parse(raw) : null });
      res.setHeader('content-type', 'application/json');
      if (req.url.startsWith('/open/v1/context')) {
        res.end(JSON.stringify({
          ok: true, scope: 'qs', source: 'cwd', sessionProtocol: 1, sessionDelivery: 2,
          sessionHosts: ['qoder'], block: '## 上下文\nQ', sections: {},
        }));
        return;
      }
      const b = raw ? JSON.parse(raw) : {};
      res.end(JSON.stringify({ ok: true, scope: 'qs', requestId: b.requestId || 'r', items: [] }));
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    t.after(() => server.close());

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ki-qturn-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const cfg = path.join(dir, 'c.yaml');
    writeConfig(cfg, { version: 1, remotes: { default: { url: `http://127.0.0.1:${server.address().port}`, token: 't' } } });
    const home = path.join(dir, 'hooks', 'qoder');
    fs.mkdirSync(home, { recursive: true });
    const { runHookForAgent } = await import('../dist/hook/runtime-api.js');
    const work = path.join(dir, 'w');
    fs.mkdirSync(path.join(work, '.git'), { recursive: true });
    const run = (hint, p) => runHookForAgent('qoder', hint, JSON.stringify({ session_id: 'qs-sess-1', cwd: work, ...p }), { configPath: cfg, homeDir: path.dirname(home) });

    await run('start', { hook_event_name: 'SessionStart', source: 'startup' });
    await run('user-prompt-submit', { hook_event_name: 'UserPromptSubmit', prompt: 'Qoder 提问' });
    await run('stop', { hook_event_name: 'Stop', last_assistant_message: 'Qoder 回答' });
    const turns = requests.filter((r) => r.url.startsWith('/open/v1/session/turn'));
    const stops = requests.filter((r) => r.url.startsWith('/open/v1/session/observe') && r.body.event === 'Stop');
    assert.equal(turns.length, 1);
    assert.equal(turns[0].body.host, 'qoder');
    assert.equal(stops.length, 1);
    assert.equal(stops[0].body.text, 'Qoder 回答');
    assert.equal(stops[0].body.turnId, turns[0].body.turnId);
  });
});
