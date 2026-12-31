import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { writeConfig } from '../dist/config.js';
import { kimiAdapter, kimiModule } from '../dist/hook/kimi/index.js';
import { runHookForAgent } from '../dist/hook/runtime-api.js';
import {
  KIMI_HOOKS_BEGIN, KIMI_HOOKS_END, removeManagedHooks, upsertManagedHooks,
} from '../dist/hook/kimi/toml-hooks.js';
import { listSupportedAgents } from '../dist/hook/registry.js';

const originalEnv = { ...process.env };
let root;
let homeDir;
let agentHome;
let kimiHome;
let configPath;
let contextHosts = ['kimi'];

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'ki kimi-test-'));
  homeDir = path.join(root, 'ki-hooks');
  agentHome = path.join(homeDir, 'kimi');
  kimiHome = path.join(root, 'kimi-code-home');
  process.env.KI_HOOK_HOME = homeDir;
  process.env.KIMI_CODE_HOME = kimiHome;
  fs.mkdirSync(kimiHome, { recursive: true });
  configPath = path.join(root, 'client.yaml');
  writeConfig(configPath, { version: 1, remotes: { local: { url: 'http://127.0.0.1:1', token: 'test-only' } } });
});

afterEach(() => {
  process.env = { ...originalEnv };
});

function makeCtx(extra = {}) {
  return { agentHome, configPath, remoteName: 'local', force: true, ...extra };
}

describe('Kimi Code Hook 安装与适配（事件 #27）', () => {
  it('kimi 已注册且具备独立目录', () => {
    assert.ok(listSupportedAgents().includes('kimi'));
  });

  it('install / 重装 / uninstall 只改标记块，块外字节完全保留，四字段白名单 + 绝对路径', async () => {
    const tomlPath = path.join(kimiHome, 'config.toml');
    const prefix = '# 我的配置\n[providers.demo]\napi_key = "secret-test-key"\n[[hooks]]\nevent = "Notification"\ncommand = "echo hi"\n';
    const suffix = '\n[[hooks]]\nevent = "PreToolUse"\ncommand = "echo mine"\n';
    fs.writeFileSync(tomlPath, prefix + suffix);

    const res = await kimiModule.install(makeCtx(), 'plugin');
    assert.equal(res.agent, 'kimi');
    const afterInstall = fs.readFileSync(tomlPath, 'utf8');
    assert.ok(afterInstall.includes(prefix), '前缀必须原样保留');
    assert.ok(afterInstall.includes(suffix), '后缀必须原样保留');
    assert.ok(afterInstall.includes(KIMI_HOOKS_BEGIN) && afterInstall.includes(KIMI_HOOKS_END));

    const block = afterInstall.slice(afterInstall.indexOf(KIMI_HOOKS_BEGIN), afterInstall.indexOf(KIMI_HOOKS_END));
    assert.equal((block.match(/\[\[hooks\]\]/g) || []).length, 7, '7 个事件');
    assert.ok(!block.includes('matcher ='), '未配置 matcher 则不写该字段');
    for (const m of block.matchAll(/^(\w+) =/gm)) {
      assert.ok(['event', 'command', 'timeout'].includes(m[1]), `白名单外字段 ${m[1]}`);
    }
    assert.ok(block.includes(process.execPath));

    // 二次安装幂等：只保留一个标记块
    await kimiModule.install(makeCtx(), 'plugin');
    const twice = fs.readFileSync(tomlPath, 'utf8');
    assert.equal(twice.split(KIMI_HOOKS_BEGIN).length - 1, 1);

    await kimiModule.uninstall(makeCtx());
    const afterUninstall = fs.readFileSync(tomlPath, 'utf8');
    assert.equal(afterUninstall.includes(KIMI_HOOKS_BEGIN), false);
    assert.ok(afterUninstall.includes(prefix) && afterUninstall.includes(suffix));
    assert.equal(fs.existsSync(path.join(agentHome, 'hook.mjs')), false);
    assert.equal(fs.existsSync(path.join(agentHome, 'install.json')), false);
  });

  it('残缺/重复标记拒绝改写原文件；install-settings 明确拒绝', async () => {
    const tomlPath = path.join(kimiHome, 'config.toml');
    const broken = `[providers.x]\nkey = "v"\n${KIMI_HOOKS_BEGIN}\n`;
    fs.writeFileSync(tomlPath, broken);
    await assert.rejects(() => kimiModule.install(makeCtx(), 'plugin'));
    assert.equal(fs.readFileSync(tomlPath, 'utf8'), broken, '残缺标记时绝不改写原文件');
    await assert.rejects(() => kimiModule.install(makeCtx(), 'settings'));
  });

  it('切换 KIMI_CODE_HOME 后 statusExtra 给出 doctorBlocked；恢复原目录后清除', async () => {
    await kimiModule.install(makeCtx(), 'plugin');
    let extra = await kimiModule.statusExtra({ agentHome });
    assert.equal(extra.doctorBlocked, undefined);
    assert.equal(extra.managedBlockPresent, true);

    process.env.KIMI_CODE_HOME = path.join(root, 'other-kimi-home');
    extra = await kimiModule.statusExtra({ agentHome });
    assert.ok(extra.doctorBlocked && extra.doctorBlocked.includes('KIMI_CODE_HOME'));

    process.env.KIMI_CODE_HOME = kimiHome;
    extra = await kimiModule.statusExtra({ agentHome });
    assert.equal(extra.doctorBlocked, undefined);
  });

  it('纯文本工具函数块边界检查', () => {
    const realBlock = `${KIMI_HOOKS_BEGIN}\n[[hooks]]\nevent = "Stop"\ncommand = "x"\ntimeout = 5\n${KIMI_HOOKS_END}`;
    const text = upsertManagedHooks('b = 2\n', realBlock);
    assert.ok(text.startsWith('b = 2\n'));
    assert.equal(removeManagedHooks(upsertManagedHooks('a = 1\n', realBlock)), 'a = 1\n');
  });

  it('端到端链路：绑定目录 → 基础注入 → 真实 Kimi 事件序列配对轮次上报；歧义/插话不猜配', async (t) => {
    const requests = [];
    const server = http.createServer(async (req, res) => {
      let raw = '';
      for await (const c of req) raw += c;
      requests.push({ url: req.url, body: raw ? JSON.parse(raw) : null });
      res.setHeader('content-type', 'application/json');
      if (req.url.startsWith('/open/v1/context')) {
        res.end(JSON.stringify({
          ok: true, scope: 'ks', source: 'cwd', sessionProtocol: 1, sessionDelivery: 2,
          sessionHosts: contextHosts, block: '## 当前知识库\n测试', sections: {},
        }));
        return;
      }
      const body = raw ? JSON.parse(raw) : {};
      res.end(JSON.stringify({ ok: true, scope: 'ks', requestId: body.requestId || 'r', items: [] }));
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    t.after(() => server.close());
    writeConfig(configPath, {
      version: 1,
      remotes: { local: { url: `http://127.0.0.1:${server.address().port}`, token: 'test-only' } },
    });
    await kimiModule.install(makeCtx(), 'plugin');

    const work = path.join(root, 'work');
    fs.mkdirSync(path.join(work, '.git'), { recursive: true });
    const common = { session_id: 'session_kimi_1', cwd: work };
    const run = (hint, payload) => runHookForAgent('kimi', hint, JSON.stringify({ ...common, ...payload }), { configPath });

    const startOut = JSON.parse(await run('start', { hook_event_name: 'SessionStart', source: 'startup' }));
    assert.ok(startOut.hookSpecificOutput?.additionalContext);

    // 真实顺序：UserPromptSubmit（无 turn_id，prompt 数组）→ TurnStarted(0) → Stop(0)
    await run('prompt', { hook_event_name: 'UserPromptSubmit', prompt: [{ type: 'text', text: '把导出改成 CSV' }], agent_id: 'main', is_steer: false });
    await run('turn-start', { hook_event_name: 'TurnStarted', turn_id: 0 });
    await run('stop', { hook_event_name: 'Stop', turn_id: 0, response_text: '已改为 CSV', agent_id: 'main', stop_hook_active: false });

    const turns = requests.filter((r) => r.url.startsWith('/open/v1/session/turn'));
    const observes = requests.filter((r) => r.url.startsWith('/open/v1/session/observe'));
    assert.equal(turns.length, 1, '提问应上报 /turn');
    assert.equal(turns[0].body.host, 'kimi');
    assert.equal(turns[0].body.text, '把导出改成 CSV');
    assert.ok(turns[0].body.turnId);
    const replyObs = observes.find((r) => r.body.event === 'Stop');
    assert.ok(replyObs, '回答应上报 /observe');
    assert.equal(replyObs.body.text, '已改为 CSV');
    assert.equal(replyObs.body.turnId, turns[0].body.turnId, '提问与回答的 turnId 必须相同');
    assert.equal(turns[0].body.host === 'kimi' && turns[0].body.cwd, work);

    // 子 Agent 不建轮
    await run('prompt', { hook_event_name: 'UserPromptSubmit', prompt: [{ type: 'text', text: '子任务' }], agent_id: 'sub-1' });
    assert.equal(requests.filter((r) => r.url.startsWith('/open/v1/session/turn')).length, 1);

    // 同时两个未配对提问且无 TurnStarted 绑定时，Stop 无法唯一归属 → 放弃配对
    await run('prompt', { hook_event_name: 'UserPromptSubmit', prompt: [{ type: 'text', text: '第一问' }] });
    await run('prompt', { hook_event_name: 'UserPromptSubmit', prompt: [{ type: 'text', text: '第二问' }] });
    const beforeStopCount = requests.filter((r) => r.url.includes('/open/v1/session/')).length;
    const ambOut = await run('stop', { hook_event_name: 'Stop', turn_id: 9, response_text: '歧义回答' });
    assert.equal(ambOut, '{}');
    assert.equal(requests.filter((r) => r.url.includes('/open/v1/session/')).length, beforeStopCount, '歧义 Stop 不得上报');
  });
});
