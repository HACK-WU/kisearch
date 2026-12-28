import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { writeConfig } from '../dist/config.js';
import { codexAdapter, codexModule } from '../dist/hook/codex/index.js';
import { getAgentModule } from '../dist/hook/registry.js';

function fixture(t, url = 'http://127.0.0.1:1') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ki codex-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const agentHome = path.join(root, 'hooks', 'codex');
  const configPath = path.join(root, 'test.yaml');
  writeConfig(configPath, { version: 1, remotes: { local: { url, token: 'test-only' } } });
  const dir = path.join(agentHome, 'marketplace');
  const plugin = path.join(dir, 'plugins/ki-context');
  const calls = [];
  let registered = false, installed = false;
  const runCli = async args => {
    const cmd = args.join(' ');
    calls.push(cmd);
    let data = {};
    if (cmd === 'plugin marketplace list --json') {
      data = { marketplaces: registered ? [{ name: 'ki-client', root: dir }] : [] };
    } else if (cmd === 'plugin list --marketplace ki-client --json') {
      data = { installed: installed ? [{ pluginId: 'ki-context@ki-client', enabled: true }] : [] };
    } else if (cmd === 'plugin marketplace add ' + dir) registered = true;
    else if (cmd === 'plugin add ki-context@ki-client') installed = true;
    else if (cmd === 'plugin remove ki-context@ki-client') installed = false;
    else if (cmd === 'plugin marketplace remove ki-client') registered = false;
    else assert.fail(cmd);
    return { code: 0, stdout: JSON.stringify(data), stderr: '' };
  };
  return { root, plugin, calls, ctx: { agentHome, configPath, runCli, force: true } };
}

test('Codex 注册、目录归一及不跨 worktree 查找', t => {
  assert.equal(getAgentModule('codex'), codexModule);
  const { root } = fixture(t);
  const tree = path.join(root, 'tree');
  fs.mkdirSync(path.join(root, '.git'));
  fs.mkdirSync(tree);
  fs.writeFileSync(path.join(tree, '.git'), 'gitdir: ../.git/worktrees/tree');
  assert.equal(codexAdapter.resolveWorkspaceDir({ cwd: path.join(tree, 'src') }), tree);
  assert.equal(codexAdapter.resolveStage('start', { hook_event_name: 'Stop' }), null);
  assert.equal(codexAdapter.resolveStage('', { hook_event_name: 'UserPromptSubmit' }), 'prompt');
});

test('Codex 插件安装、复装、状态和重复卸载只处理自有市场', async t => {
  const { ctx, plugin, calls } = fixture(t);
  await assert.rejects(codexModule.install(ctx, 'settings'), { code: 'USAGE' });
  assert.equal(fs.existsSync(ctx.agentHome), false);
  const result = await codexModule.install(ctx, 'plugin');
  assert.match(result.notes.join(' '), /\/hooks/);
  await codexModule.install(ctx, 'plugin');
  assert.equal(calls.filter(c => c.startsWith('plugin marketplace add')).length, 1);
  assert.equal((await codexModule.statusExtra(ctx)).pluginEnabled, true);
  assert.ok(!fs.readFileSync(path.join(plugin, 'hook.mjs'), 'utf8').includes('test-only'));
  await codexModule.uninstall(ctx);
  await codexModule.uninstall(ctx);
  assert.equal(calls.filter(c => c.startsWith('plugin remove')).length, 1);
  assert.ok(!fs.existsSync(plugin));
  assert.ok(fs.existsSync(ctx.configPath));
  assert.equal((await codexModule.statusExtra(ctx)).pluginListedInCodex, false);
});

test('同名市场归属不符、CLI 格式异常或缺失时绝不覆盖或卸载', async t => {
  const { ctx, root } = fixture(t);
  for (const stdout of ['bad json', '{}', JSON.stringify({ marketplaces: [{ name: 'ki-client', root }] })]) {
    ctx.runCli = async args => {
      assert.deepEqual(args, ['plugin', 'marketplace', 'list', '--json']);
      return { code: 0, stdout, stderr: '' };
    };
    await assert.rejects(codexModule.install(ctx, 'plugin'), { code: 'CONFIG_INVALID' });
    await assert.rejects(codexModule.uninstall(ctx), { code: 'CONFIG_INVALID' });
    assert.ok(!fs.existsSync(ctx.agentHome));
  }
  ctx.runCli = async () => ({ code: 127, stdout: '', stderr: 'missing' });
  assert.equal((await codexModule.statusExtra(ctx)).pluginListedInCodex, null);
  await assert.rejects(codexModule.install(ctx, 'plugin'), /missing/);
});

test('实际生成的命令：启动、普通轮、压缩和恢复、未绑定及离线', async t => {
  const requests = [];
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const cwd = url.searchParams.get('cwd');
    requests.push(cwd);
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify(cwd.endsWith('unbound') ? { ok: true, unmatched: true } : {
      ok: true, scope: 'mem', source: 'cwd', block: 'CODEX_TEST_RULE',
    }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const { ctx, root, plugin } = fixture(t, 'http://127.0.0.1:' + server.address().port);
  await codexModule.install({ ...ctx, force: false }, 'plugin');
  requests.length = 0;
  const hooks = JSON.parse(fs.readFileSync(path.join(plugin, 'hooks/hooks.json'), 'utf8')).hooks;
  assert.deepEqual(Object.keys(hooks).sort(), ['Interrupt', 'PreCompact', 'SessionEnd', 'SessionStart', 'Stop', 'UserPromptSubmit']);
  assert.equal(Object.hasOwn(hooks.PreCompact[0].hooks[0], 'additionalContextLimit'), false);
  for (const event of ['SessionStart', 'UserPromptSubmit']) {
    assert.equal(hooks[event][0].hooks[0].additionalContextLimit, 9000);
  }
  const run = (event, data = {}) => new Promise((resolve, reject) => {
    const env = { ...process.env, PLUGIN_ROOT: plugin };
    delete env.KI_REMOTE;
    delete env.KI_CLIENT_CONFIG;
    delete env.KI_HOOK_HOME;
    const command = hooks[event][0].hooks[0].command;
    const child = spawn(command, { env, shell: true, cwd: root });
    let out = '', err = '';
    child.stdout.on('data', chunk => out += chunk);
    child.stderr.on('data', chunk => err += chunk);
    child.on('error', reject);
    child.on('close', code => {
      try {
        assert.equal(code, 0, err);
        assert.equal(err, '');
        resolve(JSON.parse(out));
      } catch (error) { reject(error); }
    });
    child.stdin.end(JSON.stringify({ hook_event_name: event, cwd: root, session_id: 'thread-1', ...data }));
  });
  const start = await run('SessionStart', { source: 'startup' });
  assert.equal(start.hookSpecificOutput.hookEventName, 'SessionStart');
  assert.match(start.hookSpecificOutput.additionalContext, /CODEX_TEST_RULE/);
  assert.deepEqual(await run('UserPromptSubmit'), {});
  assert.deepEqual(requests, [root]);
  for (const source of ['compact', 'resume']) {
    const count = requests.length;
    if (source === 'compact') assert.deepEqual(await run('PreCompact'), {});
    assert.deepEqual(await run('SessionStart', { source }), {});
    assert.deepEqual(await run('UserPromptSubmit', { session_id: 'thread-2' }), {});
    assert.equal(requests.length, count);
    const next = await run('UserPromptSubmit');
    assert.equal(next.hookSpecificOutput.hookEventName, 'UserPromptSubmit');
    assert.match(next.hookSpecificOutput.additionalContext, /CODEX_TEST_RULE/);
    assert.deepEqual(await run('UserPromptSubmit'), {});
    assert.equal(requests.length, count + 1);
  }
  assert.deepEqual(await run('SessionStart', { session_id: 'other', cwd: path.join(root, 'unbound') }), {});
  server.close();
  assert.deepEqual(await run('SessionStart', { session_id: 'offline' }), {});
});

test('首次安装中断只注销本轮空市场，允许重试', async t => {
  const { ctx, calls } = fixture(t);
  const runCli = args => args[1] === 'add'
    ? { code: 1, stdout: '', stderr: 'test failure' }
    : ctx.runCli(args);
  await assert.rejects(codexModule.install({ ...ctx, runCli }, 'plugin'), /test failure/);
  assert.equal(calls.at(-1), 'plugin marketplace remove ki-client');
  assert.ok(!fs.existsSync(path.join(ctx.agentHome, 'install.json')));
  await codexModule.install(ctx, 'plugin');
  assert.equal((await codexModule.statusExtra(ctx)).pluginEnabled, true);
});

test('未知目录不得被安装或卸载清空', async t => {
  const { ctx } = fixture(t);
  const dir = path.join(ctx.agentHome, 'marketplace');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'keep');
  fs.writeFileSync(file, 'keep');
  await assert.rejects(codexModule.install(ctx, 'plugin'), /归属/);
  await assert.rejects(codexModule.uninstall(ctx), /归属/);
  assert.equal(fs.readFileSync(file, 'utf8'), 'keep');
});

test('切换配置后阻止误报，恢复配置或重装后解除；老安装提示补录', async t => {
  const { ctx, root } = fixture(t);
  await codexModule.install(ctx, 'plugin');
  const next = { ...ctx, configPath: path.join(root, 'second.yaml') };
  fs.copyFileSync(ctx.configPath, next.configPath);
  const drift = await codexModule.statusExtra(next);
  assert.equal(drift.installedConfig, ctx.configPath);
  assert.equal(drift.currentConfig, next.configPath);
  assert.match(drift.doctorBlocked, /--config.*install codex/);
  assert.equal((await codexModule.statusExtra(ctx)).doctorBlocked, undefined);
  await codexModule.install(next, 'plugin');
  assert.equal((await codexModule.statusExtra(next)).doctorBlocked, undefined);
  const record = path.join(ctx.agentHome, 'install.json');
  const saved = JSON.parse(fs.readFileSync(record, 'utf8'));
  assert.equal(saved.configPath, next.configPath);
  assert.equal(saved.homeDir, path.dirname(ctx.agentHome));
  fs.writeFileSync(record, JSON.stringify({ ...saved, homeDir: root }));
  assert.match((await codexModule.statusExtra(next)).doctorBlocked, /KI_HOOK_HOME/);
  delete saved.configPath;
  fs.writeFileSync(record, JSON.stringify(saved));
  assert.match((await codexModule.statusExtra(next)).doctorBlocked, /缺少安装时路径/);
});

test('Codex 事件冲突只记诊断，不输出输入内容或写入补投状态', async t => {
  const { ctx } = fixture(t);
  const { runHookForAgent } = await import('../dist/hook/runtime-api.js');
  const raw = JSON.stringify({ hook_event_name: 'SessionStart', prompt: 'PRIVATE_INPUT', session_id: 'test-session' });
  const result = await runHookForAgent('codex', 'pre-compact', raw, { homeDir: path.dirname(ctx.agentHome) });
  assert.deepEqual(JSON.parse(result), {});
  const log = fs.readFileSync(path.join(ctx.agentHome, 'logs/hook.log'), 'utf8');
  assert.equal(JSON.parse(log).outcome, 'invalid-stage');
  assert.doesNotMatch(log, /PRIVATE_INPUT|test-session/);
  assert.equal(fs.existsSync(path.join(ctx.agentHome, 'state')), false);
});

test('CLI 帮助展示所有已注册宿主、Codex 安装限制和环境变量', async () => {
  const { execFileSync } = await import('node:child_process');
  const { listSupportedAgents } = await import('../dist/hook/registry.js');
  const help = execFileSync(process.execPath, ['dist/cli.js', '--help'], { encoding: 'utf8' });
  assert.ok(help.includes(listSupportedAgents().join(' | ')));
  for (const word of ['CODEX_BIN', 'CODEX_HOME', 'KI_HOOK_HOME', 'codex 不支持 install-settings']) {
    assert.ok(help.includes(word));
  }
});

test('doctor 路径冲突先于取件，status 与 doctor 返回同一诊断，重装后才访问新源', async t => {
  const { parseArgs } = await import('../dist/args.js');
  const { runHook } = await import('../dist/commands/hook.js');
  const hits = [];
  const server = http.createServer((req, res) => {
    hits.push(req.url);
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ ok: true, scope: 'two', source: 'cwd', block: 'RULE-two' }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const { ctx, root } = fixture(t);
  const previousHome = process.env.KI_HOOK_HOME;
  process.env.KI_HOOK_HOME = path.dirname(ctx.agentHome);
  t.after(() => {
    if (previousHome === undefined) delete process.env.KI_HOOK_HOME;
    else process.env.KI_HOOK_HOME = previousHome;
  });
  const status = codexModule.statusExtra;
  t.mock.method(codexModule, 'statusExtra', input => status({ ...input, runCli: ctx.runCli }));
  let report;
  t.mock.method(console, 'log', text => { report = JSON.parse(text); });
  await codexModule.install(ctx, 'plugin');
  const second = path.join(root, 'two.yaml');
  const url = 'http://127.0.0.1:' + server.address().port;
  writeConfig(second, { version: 1, remotes: { local: { url, token: 'test-only' } } });
  const command = sub => runHook(parseArgs([sub, 'codex', '--json']), second);
  assert.equal(await command('status'), 0);
  const warning = report.doctorBlocked;
  assert.match(warning, /--config/);
  assert.equal(await command('doctor'), 1);
  assert.equal(report.doctorBlocked, warning);
  assert.equal(report.preview, undefined);
  assert.equal(hits.length, 0);
  await codexModule.install({ ...ctx, configPath: second }, 'plugin');
  assert.equal(await command('doctor'), 0);
  assert.equal(report.scope, 'two');
  assert.equal(report.doctorBlocked, undefined);
  assert.equal(hits.length, 1);
});

test('Codex 会话协议：真实插件命令、记录边界、补投和线程隔离', { timeout: 20000 }, async t => {
  const received = [];
  let mode = 'normal';
  let signalArrival, release;
  const arrived = new Promise(resolve => signalArrival = resolve);
  const hold = new Promise(resolve => release = resolve);
  const server = http.createServer(async (req, res) => {
    if (req.method === 'GET') {
      return res.end(JSON.stringify({ ok: true, scope: 'mem', source: 'cwd', block: 'BASE', sessionProtocol: 1 }));
    }
    let raw = '';
    for await (const part of req) raw += part;
    const b = JSON.parse(raw);
    received.push({ path: req.url, ...b });
    if (b.text === 'slow') {
      signalArrival();
      await hold;
    }
    if (mode === 'timeout') { res.write('{'); return; }
    const items = [
      ...(b.text === 'slow' ? [{ key: 'obsolete', text: 'OLD' }] : []),
      ...(b.text === 'new' ? [{ key: 'm.r2', text: 'NEW' }] : []),
      { key: 'expired', text: 'EXPIRED', expiresAt: 1 },
      { key: 'oversize', text: 'X'.repeat(10000) },
      { key: 'm.r1', text: '记忆一' },
      { key: 'm.r1', text: '重复' },
    ];
    res.end(JSON.stringify({ ok: true, requestId: b.requestId, scope: mode === 'wrong' ? 'other' : 'mem', items }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const { ctx, root, plugin } = fixture(t, 'http://127.0.0.1:' + server.address().port);
  await codexModule.install(ctx, 'plugin');
  const hooks = JSON.parse(fs.readFileSync(path.join(plugin, 'hooks/hooks.json'), 'utf8')).hooks;
  for (const event of ['Interrupt', 'Stop', 'SessionEnd']) {
    const handler = hooks[event][0].hooks[0];
    assert.equal(handler.additionalContextLimit, undefined);
    if (event !== 'Stop') assert.ok(handler.timeout <= 3);
  }
  const run = async (event, data = {}) => {
    const env = { ...process.env, PLUGIN_ROOT: plugin };
    delete env.KI_REMOTE;
    const proc = spawn(hooks[event][0].hooks[0].command, { cwd: root, env, shell: true });
    let stdout = '', stderr = '';
    proc.stdout.on('data', v => stdout += v);
    proc.stderr.on('data', v => stderr += v);
    proc.stdin.end(JSON.stringify({ hook_event_name: event, cwd: root, session_id: 'A', turn_id: 't1',
      transcript_path: '/never-read', ...data }));
    const [code] = await new Promise(resolve => proc.once('close', (...args) => resolve(args)));
    assert.equal(code, 0);
    assert.equal(stderr, '');
    return JSON.parse(stdout).hookSpecificOutput?.additionalContext ?? '';
  };
  const prompt = (text, data) => run('UserPromptSubmit', { prompt: text, ...data });
  const start = await run('SessionStart', { source: 'startup' });
  assert.match(start, /BASE[\s\S]+记忆一/);
  assert.doesNotMatch(start, /EXPIRED|重复|XXXX/);
  assert.equal(await prompt('继续'), '');
  assert.equal(received.at(-1).search, false);
  assert.deepEqual(received.at(-1).receipt.keys, ['m.r1']);
  assert.equal(await prompt('继续，但不修改数据库<ki-context>SECRET</ki-context>'), '');
  assert.equal(received.at(-1).search, true);
  assert.equal(received.at(-1).text, '继续，但不修改数据库');
  assert.equal(received.at(-1).path, '/open/v1/session/turn');
  assert.equal(await run('Stop', { last_assistant_message: 'REPLY', tool_input: 'SECRET' }), '');
  assert.equal(received.at(-1).text, 'REPLY');
  assert.equal(received.at(-1).path, '/open/v1/session/observe');
  const count = received.length;
  for (const data of [{cwd: os.tmpdir()}, {turn_id: ''}, {agent_id: 'sub'}, {transcript_path: null},
      {is_internal_continuation: true}, {session_id: 'B'}]) await prompt('SECRET', data);
  assert.equal(received.length, count);
  assert.match(await run('SessionStart', { session_id: 'B' }), /记忆一/);
  assert.equal(await run('PreCompact'), '');
  assert.match(await run('SessionStart', { source: 'compact' }), /记忆一/);
  assert.notEqual(received[0].epoch, received.at(-1).epoch);
  assert.match(await prompt('补投'), /BASE/);
  await run('SessionStart', { source: 'resume' });
  assert.match(await prompt('恢复'), /BASE/);
  const slow = prompt('slow');
  await arrived;
  assert.match(await prompt('new', { turn_id: 't2' }), /NEW/);
  release();
  assert.equal(await slow, '');
  assert.equal(await prompt('new', { turn_id: 't3' }), '');
  assert.equal(await run('Interrupt'), '');
  assert.equal(await run('SessionEnd', { turn_id: undefined }), '');
  assert.equal(received.at(-1).event, 'SessionEnd');
  assert.doesNotMatch(JSON.stringify(received), /SECRET|never-read/);
  assert.doesNotMatch(fs.readFileSync(path.join(ctx.agentHome, 'state/A.json'), 'utf8'), /REPLY|记忆一|数据库/);
  mode = 'wrong';
  assert.doesNotMatch(await run('SessionStart', { session_id: 'C' }), /记忆一/);
  mode = 'timeout';
  assert.match(await run('SessionStart', { session_id: 'D' }), /BASE/);
});
