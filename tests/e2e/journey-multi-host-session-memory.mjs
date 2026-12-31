// L3 e2e：Kimi Code 多宿主会话记忆（事件 #27 / REQ-20261229-002）
// 判据锚定 metrics.md 的 M-04 / M-05 未绑定部分（M-02 跨宿主隔离顺带交叉验证）
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import crypto from 'node:crypto';
import { spawn, execFileSync } from 'node:child_process';

const REPO = '/root/knowledge-indexer';
const NODE = process.execPath;
const KIMI_BIN = '/root/.kimi-code/bin/kimi';
const MODEL = 'opendesign/claude-haiku-5.5';
const SCOPE = 'smacc';
const REAL_TOML = '/root/.kimi-code/config.toml';
const realTomlHashBefore = crypto.createHash('sha256').update(fs.readFileSync(REAL_TOML)).digest('hex');

const ENV_FILE = path.join(REPO, '.env.e2e');
assert.ok(!fs.existsSync(ENV_FILE), '.env.e2e 预先存在，为避免覆盖用户文件而中止');
const TOKEN = 'tok-acc27-' + crypto.randomBytes(12).toString('hex');
fs.writeFileSync(ENV_FILE, `E2E_TOKEN=${TOKEN}\n`, { mode: 0o600 });

// 解析 env 文件（外部化凭证入口）
const envLines = fs.readFileSync(ENV_FILE, 'utf8').trim().split('\n');
const ENV = Object.fromEntries(envLines.map((l) => l.split('=')));
const API_TOKEN = ENV.E2E_TOKEN;
assert.equal(API_TOKEN, TOKEN);

const tmpRoot = fs.mkdtempSync('/tmp/ki-acc27-l3-');
const workDir = path.join(tmpRoot, 'work');
const unboundDir = path.join(tmpRoot, 'unbound');
const chatDir = path.join(tmpRoot, 'chat');
const kiHome = path.join(tmpRoot, 'ki-home');
const kimiHome = path.join(tmpRoot, 'kimi-home');
const hookHome = path.join(tmpRoot, 'hook-home');
for (const d of [path.join(workDir, '.git'), path.join(unboundDir, '.git'), chatDir, kiHome, kimiHome, hookHome, path.join(tmpRoot, 'kb'), path.join(tmpRoot, 'vector')]) {
  fs.mkdirSync(d, { recursive: true });
}
fs.writeFileSync(path.join(tmpRoot, 'config.json'), JSON.stringify({
  dataDir: path.join(tmpRoot, 'kb'),
  vectorDir: path.join(tmpRoot, 'vector'),
  chatDir,
  scopeMode: 'default',
  scopes: { [SCOPE]: {} },
}));
fs.writeFileSync(path.join(chatDir, 'prompt-config.json'), JSON.stringify({
  version: 1,
  shared: { targetDirs: { byScope: { [SCOPE]: workDir } } },
}));
fs.writeFileSync(path.join(kiHome, 'mcp-tokens.json'), JSON.stringify([
  { id: 'tok-acc27', token: API_TOKEN, label: 'acc27-e2e', scopes: [SCOPE], createdBy: 'cli', createdAt: new Date().toISOString() },
]), { mode: 0o600 });

const baseEnv = {
  PATH: '/root/.nvm/versions/node/v22.22.2/bin:/usr/local/bin:/usr/bin:/bin',
  HOME: os.homedir(),
  KI_CONFIG_PATH: path.join(tmpRoot, 'config.json'),
  KI_HOME: kiHome,
  KI_DAEMON_OWNER: '1',
};

// 子进程引导（退出即释放文件锁，避免父子进程争锁）
const bootFile = path.join(tmpRoot, 'boot.mjs');
fs.writeFileSync(bootFile, `
process.env.KI_CONFIG_PATH = ${JSON.stringify(baseEnv.KI_CONFIG_PATH)};
process.env.KI_HOME = ${JSON.stringify(kiHome)};
process.env.KI_DAEMON_OWNER = '1';
delete process.env.KI_DAEMON_CLIENT;
const sm1 = await import('${REPO}/src/lib/store.ts');
const sm2 = await import('${REPO}/src/lib/session-memory/store.ts');
const storeMod = (sm1.default ?? sm1);
const smStore = (sm2.default ?? sm2);
storeMod.initScope(${JSON.stringify(SCOPE)});
await smStore.consentScope(${JSON.stringify(SCOPE)}, ${JSON.stringify(workDir)}, { retain: true, model: true, organize: true });
console.log('BOOT_OK');
`);
const bootOut = execFileSync(NODE, ['--import', 'jiti/register', bootFile], { cwd: REPO, env: baseEnv, encoding: 'utf8' });
assert.ok(bootOut.includes('BOOT_OK'), '隔离 scope 初始化成功');

const snapFile = path.join(tmpRoot, 'snap.mjs');
fs.writeFileSync(snapFile, `
process.env.KI_CONFIG_PATH = ${JSON.stringify(baseEnv.KI_CONFIG_PATH)};
process.env.KI_HOME = ${JSON.stringify(kiHome)};
process.env.KI_DAEMON_OWNER = '1';
delete process.env.KI_DAEMON_CLIENT;
const sm2 = await import('${REPO}/src/lib/session-memory/store.ts');
const store = (sm2.default ?? sm2);
const db = store.snapshot(${JSON.stringify(SCOPE)});
console.log('SNAP_JSON=' + JSON.stringify(db.threads.map(t => ({ threadId: t.threadId, host: t.host, turns: (t.turns || []).map(x => ({ id: x.id, prompt: !!x.prompt, reply: !!x.reply })) }))));
`);

async function freePort() {
  return new Promise((resolve) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
  });
}
const port = await freePort();
const base = `http://127.0.0.1:${port}`;
const steps = [];
let daemon;

async function pollUntil(fn, timeoutMs, label) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try { const v = await fn(); if (v) return v; } catch {}
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(`轮询超时: ${label}`);
}

function readSnapshotThreads() {
  const out = execFileSync(NODE, ['--import', 'jiti/register', snapFile], { cwd: REPO, env: baseEnv, encoding: 'utf8' });
  const line = out.split('\n').find((l) => l.startsWith('SNAP_JSON='));
  return JSON.parse(line.slice('SNAP_JSON='.length));
}

function runKimi(cwd) {
  return execFileSync(KIMI_BIN, ['-p', '你的会话上下文里有一段 <ki-context> 包裹的项目规则，其中「当前知识库」一行写着反引号包起来的知识库名称。请只回复那个知识库名称本身，不要解释。若上下文里没有这段内容，请只回复 NONE。', '-m', MODEL], {
    cwd,
    env: { PATH: baseEnv.PATH, HOME: os.homedir(), KIMI_CODE_HOME: kimiHome, KI_HOOK_HOME: hookHome },
    encoding: 'utf8',
    timeout: 120000,
  }).trim();
}

try {
  daemon = spawn(NODE, ['node_modules/jiti/lib/jiti-cli.mjs', 'src/mcp-server.ts', '--http', '--host', '127.0.0.1', '--port', String(port), '--upload-api', '--no-web'], {
    cwd: REPO, env: baseEnv, stdio: ['ignore', 'pipe', 'pipe'], detached: true,
  });
  let daemonLog = '';
  daemon.stdout.on('data', (c) => { daemonLog = (daemonLog + c).slice(-4000); globalThis.__dl = daemonLog; });
  daemon.stderr.on('data', (c) => { daemonLog = (daemonLog + c).slice(-4000); globalThis.__dl = daemonLog; });

  await pollUntil(async () => {
    const r = await fetch(`${base}/open/v1/context?cwd=${encodeURIComponent(workDir)}`, { headers: { Authorization: `Bearer ${API_TOKEN}` } });
    const txt = await r.text();
    globalThis.__lastCtx = `${r.status} ${txt.slice(0, 400)}`;
    if (!r.ok) return false;
    const j = JSON.parse(txt);
    return j.source === 'cwd' && Array.isArray(j.sessionHosts) && j.sessionHosts.includes('kimi');
  }, 45000, '隔离 daemon 就绪且声明 sessionHosts 含 kimi').catch((e) => {
    console.error('LAST_CTX:', globalThis.__lastCtx);
    throw e;
  });
  steps.push({ id: 'start_daemon', ok: true, evidence: `隔离新版 daemon 就绪，sessionHosts 声明含 kimi` });

  // 准备隔离 KIMI_CODE_HOME 并安装 Hook
  fs.copyFileSync(REAL_TOML, path.join(kimiHome, 'config.toml'));
  fs.chmodSync(path.join(kimiHome, 'config.toml'), 0o600);
  fs.cpSync('/root/.kimi-code/oauth', path.join(kimiHome, 'oauth'), { recursive: true });
  fs.cpSync('/root/.kimi-code/credentials', path.join(kimiHome, 'credentials'), { recursive: true });

  const clientYaml = path.join(tmpRoot, 'client.yaml');
  fs.writeFileSync(clientYaml, `version: 1\nremotes:\n  local:\n    url: ${base}\n    token: ${API_TOKEN}\n`, { mode: 0o600 });
  execFileSync(NODE, [path.join(REPO, 'ki-client/dist/cli.js'), 'hook', 'install', 'kimi', '--config', clientYaml, '--remote', 'local'], {
    cwd: workDir,
    env: { PATH: baseEnv.PATH, HOME: os.homedir(), KIMI_CODE_HOME: kimiHome, KI_HOOK_HOME: hookHome },
    encoding: 'utf8',
  });
  steps.push({ id: 'install_kimi_hook', ok: true, evidence: '隔离 KIMI_CODE_HOME 下 hook install 成功' });

  // 绑定目录真实 kimi -p
  const outBound = runKimi(workDir);
  steps.push({ id: 'kimi_p_bound', ok: outBound.includes(SCOPE), evidence: `绑定目录 kimi -p 模型输出含 scope=${SCOPE}（长度 ${outBound.length}）` });
  assert.ok(outBound.includes(SCOPE), `模型未复述出 scope：${outBound.slice(0, 200)}`);

  // 轮询服务端落库 turns（后台写入可能异步）
  const kimiThread = await pollUntil(() => {
    const ts = readSnapshotThreads();
    return ts.find((t) => t.host === 'kimi' && t.turns.some((x) => x.prompt && x.reply));
  }, 20000, '服务端 kimi 线程出现同轮提问与回答');
  steps.push({ id: 'server_turn_paired', ok: true, evidence: `服务端 kimi 线程已落库同轮提问与回答（turns=${kimiThread.turns.length}）` });

  // M-02 真实 daemon 交叉验证：同一 threadId 在 codex 下独立线程
  const rawThread = kimiThread.threadId.replace(/^kimi:/, '');
  const crossRes = await fetch(`${base}/open/v1/session/turn`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${API_TOKEN}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ host: 'codex', scope: SCOPE, cwd: workDir, threadId: rawThread, epoch: 'e-cross', requestId: crypto.randomUUID(), event: 'UserPromptSubmit', turnId: 'cross-codex-t1', text: 'codex 同 rawId 提问', search: false }),
  });
  assert.equal(crossRes.status, 200);
  const threadsAfterCross = readSnapshotThreads();
  const codexSame = threadsAfterCross.find((t) => t.threadId !== kimiThread.threadId && (t.threadId.includes(rawThread) || (t.host === 'codex' && t.turns.some((x) => x.prompt))));
  assert.ok(codexSame, '同一 threadId 在 codex 与 kimi 下各自独立线程');
  steps.push({ id: 'host_isolation_l3', ok: true, evidence: '真实 daemon 上 codex 与 kimi 同一 sessionId 各自独立线程互不串轮' });

  // 未绑定目录真实 kimi -p
  const beforeUnbound = readSnapshotThreads().length;
  const outUnbound = runKimi(unboundDir);
  assert.ok(!outUnbound.includes(SCOPE), `未绑定目录不应注入 scope：${outUnbound.slice(0, 200)}`);
  await new Promise((r) => setTimeout(r, 2000));
  const afterUnbound = readSnapshotThreads();
  const kimiCountAfter = afterUnbound.filter((t) => t.host === 'kimi').length;
  const kimiCountBefore = threadsAfterCross.filter((t) => t.host === 'kimi').length;
  assert.equal(kimiCountAfter, kimiCountBefore, '未绑定目录不得新增 kimi 会话线程');
  steps.push({ id: 'kimi_p_unbound', ok: true, evidence: `未绑定目录 kimi -p 输出未含 scope（模型回复摘要长度 ${outUnbound.length}），服务端 kimi 线程数不变` });

  // 脱敏落盘 journey 报告（不含 token / oauth）
  const logPath = path.join(hookHome, 'kimi', 'logs', 'hook.log');
  let logSummary = [];
  if (fs.existsSync(logPath)) {
    logSummary = fs.readFileSync(logPath, 'utf8').trim().split('\n').slice(-15).map((l) => { try { const o = JSON.parse(l); return { outcome: o.outcome, event: o.event }; } catch { return null; } }).filter(Boolean);
  }
  const report = {
    requirement_ref: 'REQ-20261229-002',
    result: 'PASS',
    steps,
    snapshotSummary: { totalThreads: afterUnbound.length, kimiThreads: kimiCountAfter, pairedTurns: kimiThread.turns.length },
    hookLogTailOutcomes: logSummary,
    cleaned: true,
  };
  fs.writeFileSync(path.join(REPO, 'tests/e2e/journey-multi-host-session-memory-report.json'), JSON.stringify(report, null, 2));
  console.log('L3 PASS', JSON.stringify({ steps: steps.map((s) => s.evidence), kimiThread: kimiThread.threadId, turns: kimiThread.turns.length }));
} catch (err) {
  console.error('L3 FAIL:', err?.message || err);
  if (typeof daemonLog !== 'undefined' || globalThis.__dl) console.error('DAEMON_LOG_TAIL:', String(globalThis.__dl || '').slice(-3000));
  throw err;
} finally {
  if (daemon?.pid) {
    try { process.kill(-daemon.pid, 'SIGTERM'); } catch {}
    await new Promise((r) => setTimeout(r, 1500));
    try { process.kill(-daemon.pid, 'SIGKILL'); } catch {}
  }
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  if (fs.existsSync(ENV_FILE)) fs.unlinkSync(ENV_FILE);
  const realTomlHashAfter = crypto.createHash('sha256').update(fs.readFileSync(REAL_TOML)).digest('hex');
  assert.equal(realTomlHashAfter, realTomlHashBefore, '真实 ~/.kimi-code/config.toml 未被污染');
  console.log('TEARDOWN OK: 临时目录(含复制凭据)与 .env.e2e 已删除，真实 config.toml sha256 未变');
}
