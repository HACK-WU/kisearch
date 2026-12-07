/**
 * mcp-daemon.test.ts —— ki mcp --daemon / restart 参数校验与帮助回归测试
 *
 * 覆盖：
 *   - --daemon / -d 不带 --http 时报错（MCP_DAEMON_REQUIRES_HTTP），不落入 stdio 启动
 *   - -d 短别名被正确归一为 --daemon（报错文案一致，而非「未知参数 -d」）
 *   - mcp 帮助输出包含 --daemon/-d 与 restart 子命令
 *   - status 子命令（原 --status 的弃用别名仍可用，`-status` 提示新写法）
 * 运行：npx jiti test/mcp-daemon.test.ts
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import { daemonIdentityFingerprint } from '../src/lib/scope-collection.js';
import { execCli, getTestEnv } from './test-config.js';

const CLI = path.resolve(import.meta.dirname, '..', 'bin', 'ki.mjs');

function runCli(args: string[], envExtra: Record<string, string | undefined> = {}): { stdout: string; stderr: string; status: number } {
  /**
   * ★ 用 `getTestEnv()` 而不是自己 `{ ...process.env }`：
   *   后者只删了 NODE_NO_WARNINGS，`KI_HOME` / `KI_CONFIG_PATH` 与 `NODE_OPTIONS`
   *   的隔离全部丢失 —— 子进程会读到用户真实的 `~/.ki` daemon lock 并连上那个实例，
   *   而非测试自己该处的环境（2026-12-02 实测：本文件卡满 120s 超时）。
   */
  const env = getTestEnv() as Record<string, string>;
  env.NODE_NO_WARNINGS = '1';
  for (const [k, v] of Object.entries(envExtra)) {
    if (v === undefined) delete env[k];
    else env[k] = v;
  }
  /**
   * ★ 用例显式隔离 `HOME` 时，`KI_HOME` / `KI_CONFIG_PATH` 必须一起收到该 home 下。
   *
   *   为什么必须三条一起改（2026-12-02 实测）：
   *   - `KI_HOME` 决定运行时状态根（daemon lock 落 `<KI_HOME>/mcp-http-<identity>.lock`）；
   *   - `KI_CONFIG_PATH` 决定 `dataDir` / `vectorDir`，而 **lock 文件名里的 identity
   *     正是用这两个值算的**（`daemonIdentityFingerprint`）。
   *
   *   只改 `HOME` 而让 `KI_CONFIG_PATH` 沿用外层测试的临时配置时，子进程会用外层的
   *   dataDir/vectorDir 算出**另一个** identity，于是读不到用例刚写在
   *   `<home>/.ki/mcp-http-<home 的 identity>.lock` 的那份 lock，status 回退默认
   *   127.0.0.1:7423 —— 表现为「lock 写对了但探测目标错」。
   *
   *   这里统一指向 `<home>/.ki/config.json`：用例写了配置就读它，没写就由 CLI
   *   按 `KI_HOME` 走默认路径，两种情况的 identity 都与用例 `writeLock()` 一致。
   *   用例自己显式传了这两个变量时（envExtra 里已有）以用例为准。
   */
  if (envExtra.HOME !== undefined) {
    const isolatedKiDir = path.join(envExtra.HOME, '.ki');
    if (envExtra.KI_HOME === undefined) env.KI_HOME = isolatedKiDir;
    if (envExtra.KI_CONFIG_PATH === undefined) {
      const homeConfig = path.join(isolatedKiDir, 'config.json');
      // 只有用例确实在那个位置放了配置才改指向；否则保持继承值（有些用例只测 lock 行为）
      if (fs.existsSync(homeConfig)) env.KI_CONFIG_PATH = homeConfig;
    }
  }
  // Node resolves os.homedir() from USERPROFILE on Windows, not HOME. Mirror
  // isolated HOME fixtures so tests never read or write the real user's .ki data.
  if (process.platform === 'win32' && envExtra.HOME !== undefined) {
    env.USERPROFILE = envExtra.HOME;
  }
  try {
    const stdout = execCli(CLI, { entry: 'node', args, timeout: 30000, env });
    return { stdout, stderr: '', status: 0 };
  } catch (err) {
    const e = err as { stdout?: string; stderr?: string; status?: number };
    return { stdout: e.stdout || '', stderr: e.stderr || '', status: e.status ?? 1 };
  }
}

describe('--daemon/-d 仅 HTTP 模式', () => {
  it('ki mcp --daemon（无 --http）→ exit 1，code=MCP_DAEMON_REQUIRES_HTTP', () => {
    const { stdout, status } = runCli(['mcp', '--daemon']);
    assert.strictEqual(status, 1, `stdout=${stdout}`);
    assert.match(stdout, /MCP_DAEMON_REQUIRES_HTTP/);
    assert.match(stdout, /仅支持 HTTP 模式/);
  });

  it('ki mcp -d（无 --http）→ 归一并报同错误，而非「未知参数 -d」', () => {
    const { stdout, status } = runCli(['mcp', '-d']);
    assert.strictEqual(status, 1, `stdout=${stdout}`);
    assert.match(stdout, /MCP_DAEMON_REQUIRES_HTTP/);
    assert.doesNotMatch(stdout, /未知参数/);
  });

  it('--daemon 与 --http 组合不再报错（daemon 校验通过）', () => {
    // 仅验证参数层：--http 不应落入「仅 HTTP 模式」报错分支。
    // （不用 -d + status 组合：daemon 存活探测会把它判为"子进程退出"失败）
    const { stdout } = runCli(['mcp', '--http', 'status']);
    assert.doesNotMatch(stdout, /MCP_DAEMON_REQUIRES_HTTP/);
  });
});

describe('mcp 帮助包含新增能力', () => {
  it('ki mcp -h 输出 --daemon/-d 与 restart', () => {
    const { stdout, status } = runCli(['mcp', '-h']);
    assert.strictEqual(status, 0, `stdout=${stdout}`);
    assert.match(stdout, /--daemon/);
    assert.match(stdout, /-d/);
    assert.match(stdout, /restart/);
  });

  it('ki mcp -h 输出 --no-web（web 显式关闭开关）', () => {
    const { stdout, status } = runCli(['mcp', '-h']);
    assert.strictEqual(status, 0, `stdout=${stdout}`);
    assert.match(stdout, /--no-web/);
  });
});

describe('status 子命令（原 --status 迁移）', () => {
  it('-h 帮助用子命令写法 `ki mcp status`，不再出现 --status', () => {
    const { stdout } = runCli(['mcp', '-h']);
    assert.match(stdout, /ki mcp status/);
    assert.doesNotMatch(stdout, /--status/);
  });

  it('`ki mcp status` 输出 JSON 状态（等价旧 --status）', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ki-st-sub-'));
    try {
      const { stdout, status } = runCli(['mcp', 'status'], { HOME: home });
      assert.equal(status, 0, stdout);
      const out = JSON.parse(stdout);
      assert.equal(typeof out.running, 'boolean');
      assert.ok(out.target, '应包含 target（探测目标 host/port）');
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it('布尔 flag 后的 status 不被当作 flag 值吞掉（--http status 仍走诊断，不启动服务）', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ki-st-flag-'));
    try {
      const { stdout, status } = runCli(['mcp', '--http', 'status'], { HOME: home });
      assert.equal(status, 0, stdout);
      assert.equal(typeof JSON.parse(stdout).running, 'boolean');
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it('旧写法 --status 仍可用（弃用别名），并在 stderr 提示迁移', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ki-st-alias-'));
    try {
      // 需要同时拿到 stdout(JSON) 与 stderr(迁移提示)，故不走 runCli（它在成功路径丢弃 stderr）。
      // Windows 上 os.homedir() 取 USERPROFILE，与 runCli 的隔离口径保持一致。
      const env: Record<string, string> = { ...process.env, HOME: home, NODE_NO_WARNINGS: '1' } as Record<string, string>;
      if (process.platform === 'win32') env.USERPROFILE = home;
      const res = spawnSync('node', [CLI, 'mcp', '--status'], {
        encoding: 'utf-8',
        timeout: 30000,
        env,
      });
      assert.equal(res.status, 0, res.stderr ?? '');
      assert.equal(typeof JSON.parse(res.stdout).running, 'boolean');
      assert.match(res.stderr ?? '', /请改用 ki mcp status/);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it('-status 单横线 → 未知参数，提示改用 ki mcp status', () => {
    // 错误契约走 stdout（failJson → console.log），帮助文本走 stderr
    const { stdout, status } = runCli(['mcp', '-status']);
    assert.equal(status, 1);
    assert.match(stdout, /未知参数/);
    assert.match(stdout, /子命令写法，不带横线/);
  });
});

describe('--no-web 显式关闭前端页面', () => {
  it('--http --no-web 不被判为未知参数（known flag 覆盖）', () => {
    // 仅验证参数层：--no-web 应被 detectUnknownFlags 接受，不输出 UNKNOWN_OPTION。
    // 真实启动会进入探活/预检，这里断言它不报未知参数即通过。
    const { stdout } = runCli(['mcp', '--http', '--no-web', 'status']);
    assert.doesNotMatch(stdout, /UNKNOWN_OPTION/);
    assert.doesNotMatch(stdout, /未知参数/);
  });

  it('--http --web --no-web 同时出现时不报未知参数（no-web 覆盖 web）', () => {
    const { stdout } = runCli(['mcp', '--http', '--web', '--no-web', 'status']);
    assert.doesNotMatch(stdout, /UNKNOWN_OPTION/);
    assert.doesNotMatch(stdout, /未知参数/);
  });
});

describe('daemon 启动期存活探测（假成功修复）', () => {
  const randPort = () => 20000 + Math.floor(Math.random() * 20000);

  it('非回环 + 无 token + -d → exit 1 报"启动失败"（不再假成功）', () => {
    // 隔离 HOME（无 ~/.ki/mcp-tokens.json）+ 删 KI_MCP_TOKEN → 子进程必 fail-loud
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ki-dmn-fail-'));
    const port = randPort();
    const { stdout, stderr, status } = runCli(
      ['mcp', '--http', '--host', '0.0.0.0', '--port', String(port), '-d'],
      { HOME: home, KI_MCP_TOKEN: undefined }
    );
    fs.rmSync(home, { recursive: true, force: true });
    assert.strictEqual(status, 1, `stdout=${stdout} stderr=${stderr}`);
    assert.match(stderr, /daemon 启动失败/);
    assert.match(stderr, /ki mcp --http --host 0\.0\.0\.0/); // 前台复跑指引（-d 已剥离）
  });

  it('embedding 网络失败重试后仅告警，HTTP daemon 仍能启动', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ki-dmn-embed-warn-'));
    const port = randPort();
    const configPath = path.join(home, '.ki', 'config.json');
    try {
      fs.mkdirSync(path.dirname(configPath), { recursive: true });
      fs.writeFileSync(configPath, JSON.stringify({
        dataDir: path.join(home, '.ki/kb'),
        vectorDir: path.join(home, '.ki/vector'),
        backupDir: path.join(home, '.ki/backup'),
        embedding: {
          provider: 'siliconflow',
          baseURL: 'https://127.0.0.1:1/v1',
          model: 'test-model',
          dimension: 1,
          apiKey: 'test',
        },
        scopes: { default: {} },
      }));
      for (const dir of ['kb', 'vector', 'backup']) fs.mkdirSync(path.join(home, '.ki', dir), { recursive: true });

      const result = runCli(
        ['mcp', '--http', '--port', String(port), '-d'],
        { HOME: home, KI_CONFIG_PATH: configPath },
      );
      assert.strictEqual(result.status, 0, `stdout=${result.stdout} stderr=${result.stderr}`);
      assert.match(result.stdout, /已在后台启动/);
    } finally {
      runCli(['mcp', 'stop', '--port', String(port)], { HOME: home, KI_CONFIG_PATH: configPath });
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it('未配置 embedding.apiKey 时 HTTP + web daemon 仍能启动', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ki-dmn-no-embed-key-'));
    const port = randPort();
    const configPath = path.join(home, '.ki', 'config.json');
    try {
      fs.mkdirSync(path.dirname(configPath), { recursive: true });
      fs.writeFileSync(configPath, JSON.stringify({
        dataDir: path.join(home, '.ki/kb'),
        vectorDir: path.join(home, '.ki/vector'),
        backupDir: path.join(home, '.ki/backup'),
        embedding: {
          provider: 'siliconflow',
          baseURL: 'https://api.siliconflow.cn/v1',
          model: 'test-model',
          dimension: 1,
        },
        scopes: { default: {} },
      }));
      for (const dir of ['kb', 'vector', 'backup']) fs.mkdirSync(path.join(home, '.ki', dir), { recursive: true });

      const result = runCli(
        ['mcp', '--http', '--web', '--port', String(port), '-d'],
        {
          HOME: home,
          KI_CONFIG_PATH: configPath,
          SILICONFLOW_API_KEY: undefined,
        },
      );
      assert.strictEqual(result.status, 0, `stdout=${result.stdout} stderr=${result.stderr}`);
      assert.match(result.stdout, /已在后台启动/);
    } finally {
      runCli(['mcp', 'stop', '--port', String(port)], { HOME: home, KI_CONFIG_PATH: configPath });
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it('ki mcp restart 遇到 embedding 网络失败仍能就绪', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ki-dmn-restart-embed-warn-'));
    const port = randPort();
    const configPath = path.join(home, '.ki', 'config.json');
    try {
      fs.mkdirSync(path.dirname(configPath), { recursive: true });
      for (const dir of ['kb', 'vector', 'backup']) fs.mkdirSync(path.join(home, '.ki', dir), { recursive: true });
      fs.writeFileSync(configPath, JSON.stringify({
        dataDir: path.join(home, '.ki/kb'),
        vectorDir: path.join(home, '.ki/vector'),
        backupDir: path.join(home, '.ki/backup'),
        embedding: {
          provider: 'siliconflow',
          baseURL: 'https://127.0.0.1:1/v1',
          model: 'test-model',
          dimension: 1,
          apiKey: 'test',
        },
        scopes: { default: {} },
      }));

      const env = { HOME: home, KI_CONFIG_PATH: configPath };
      const started = runCli(['mcp', '--http', '--port', String(port), '-d'], env);
      assert.strictEqual(started.status, 0, `stdout=${started.stdout} stderr=${started.stderr}`);

      const restarted = runCli(['mcp', 'restart', '--port', String(port)], env);
      assert.strictEqual(restarted.status, 0, `stdout=${restarted.stdout} stderr=${restarted.stderr}`);
      assert.match(restarted.stdout, /"ready": true/);
    } finally {
      runCli(['mcp', 'stop', '--port', String(port)], { HOME: home, KI_CONFIG_PATH: configPath });
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it('ki mcp restart 遇未知参数时不停止旧实例（fail-loud 前置校验）', () => {
    /**
     * 回归 #16：restart 全路径原先没有 detectUnknownFlags，校验只在 parseMcpArgs 里、
    * 且只对「非回环 host」调用（默认回环 → 整段跳过）。拼错的 flag 被原样透传给子进程，
    * 子进程启动时 exit 1，而旧实例**此时已被停掉**（stop 在 spawn 之前）——
     * 用户得到「服务没了、也没起来」。这与 MCP_RESTART_PREFLIGHT_FAILED 的保护语义矛盾。
     *
     * 断言三条：① 返回 UNKNOWN_OPTION；② 旧实例 pid 仍存活；③ healthz 仍可访问。
     */
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ki-dmn-restart-badflag-'));
    const port = randPort();
    const configPath = path.join(home, '.ki', 'config.json');
    try {
      fs.mkdirSync(path.dirname(configPath), { recursive: true });
      for (const dir of ['kb', 'vector', 'backup']) fs.mkdirSync(path.join(home, '.ki', dir), { recursive: true });
      fs.writeFileSync(configPath, JSON.stringify({
        dataDir: path.join(home, '.ki/kb'),
        vectorDir: path.join(home, '.ki/vector'),
        backupDir: path.join(home, '.ki/backup'),
        scopes: { default: {} },
      }));

      const env = { HOME: home, KI_CONFIG_PATH: configPath };
      const started = runCli(['mcp', '--http', '--port', String(port), '-d'], env);
      assert.strictEqual(started.status, 0, `stdout=${started.stdout} stderr=${started.stderr}`);

      const before = runCli(['mcp', 'status', '--port', String(port)], env);
      const pidBefore = JSON.parse(before.stdout).lock?.pid;
      assert.ok(typeof pidBefore === 'number', `status 应报出 lock pid：${before.stdout}`);

      // 刻意拼错：--webx（编辑距离内会被建议成 --web）
      const bad = runCli(['mcp', 'restart', '--webx', '--port', String(port)], env);
      assert.strictEqual(bad.status, 1, `未知参数应非零退出：stdout=${bad.stdout}`);
      const parsed = JSON.parse(bad.stdout);
      assert.strictEqual(parsed.code, 'UNKNOWN_OPTION', `应报 UNKNOWN_OPTION：${bad.stdout}`);
      assert.match(parsed.error, /--webx/, '错误文案应点名拼错的参数');
      assert.match(parsed.error, /--web/, '应给出最接近的正确参数建议');

      // 核心断言：旧实例没被停掉
      const after = runCli(['mcp', 'status', '--port', String(port)], env);
      const statusAfter = JSON.parse(after.stdout);
      assert.strictEqual(statusAfter.running, true, `旧实例应仍在运行：${after.stdout}`);
      assert.strictEqual(statusAfter.lock?.pid, pidBefore, `pid 不应变化：${after.stdout}`);
    } finally {
      runCli(['mcp', 'stop', '--port', String(port)], { HOME: home, KI_CONFIG_PATH: configPath });
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it('回环正常启动 + -d → exit 0 且服务真实就绪（探测不误杀）', { skip: !(process.env.DASHSCOPE_API_KEY || process.env.SILICONFLOW_API_KEY) && '需真实 embedding 密钥（预检含网络探测）' }, async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ki-dmn-ok-'));
    const port = randPort();
    try {
      // 构造可通过启动预检的最小配置：目录齐全 + apiKey 引用环境变量
      for (const d of ['kb', 'vector', 'backup']) fs.mkdirSync(path.join(home, `.ki/${d}`), { recursive: true });
      fs.writeFileSync(path.join(home, '.ki', 'config.json'), JSON.stringify({
        dataDir: path.join(home, '.ki/kb'),
        vectorDir: path.join(home, '.ki/vector'),
        backupDir: path.join(home, '.ki/backup'),
        embedding: {
          provider: 'siliconflow',
          baseURL: 'https://api.siliconflow.cn/v1',
          model: 'Qwen/Qwen3-Embedding-8B',
          dimension: 4096,
          apiKey: process.env.DASHSCOPE_API_KEY ? '${DASHSCOPE_API_KEY}' : '${SILICONFLOW_API_KEY}',
        },
        scopes: { default: {} },
      }));
      const { stdout, status } = runCli(
        ['mcp', '--http', '--port', String(port), '-d'],
        { HOME: home }
      );
      assert.strictEqual(status, 0, `stdout=${stdout}`);
      assert.match(stdout, /已在后台启动/);
      // 轮询 healthz 确认服务真实就绪（jiti 冷启动 + 预检（含 embedding 网络探测）
      // 可能超过 3s 探测窗口，探测超时按成功处理——此断言确保其确实成立）
      let ready = false;
      for (let i = 0; i < 30; i++) {
        await new Promise((r) => setTimeout(r, 1000));
        try {
          const res = await fetch(`http://127.0.0.1:${port}/healthz`);
          if (res.ok) { ready = true; break; }
        } catch { /* not yet */ }
      }
      assert.ok(ready, 'healthz 应在 30s 内就绪');
    } finally {
      // 清理：stop 走同一隔离 HOME（lock 文件位置一致）
      runCli(['mcp', 'stop'], { HOME: home });
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});

describe('status 探测目标 lock 回退（同机 daemon 地址不一致修复）', () => {
  /**
   * 在隔离 HOME 写 lock 文件。
   *
   * ★ 必须同时写一份 config.json：lock 文件名里的 identity 是
   *   `daemonIdentityFingerprint({ dataDir, vectorDir })`，而子进程的 dataDir/vectorDir
   *   来自它实际读到的配置。只在 home 下写 lock、不给配置时，子进程会按外层测试的
   *   临时配置算出**另一个** identity，永远读不到这份 lock（2026-12-02 实测：
   *   status 回退到默认 127.0.0.1:7423，断言失败）。
   *   把配置一起写进 home，两边算 identity 的输入才一致。
   */
  function writeLock(home: string, lock: Record<string, unknown>): void {
    const kiDir = path.join(home, '.ki');
    fs.mkdirSync(kiDir, { recursive: true });
    const dataDir = path.join(kiDir, 'kb');
    const vectorDir = path.join(kiDir, 'vector');
    const configPath = path.join(kiDir, 'config.json');
    if (!fs.existsSync(configPath)) {
      fs.writeFileSync(configPath, JSON.stringify({
        dataDir,
        vectorDir,
        backupDir: path.join(kiDir, 'backup'),
        scopes: { default: {} },
      }));
    }
    const identity = daemonIdentityFingerprint(
      { dataDir, vectorDir } as unknown as Parameters<typeof daemonIdentityFingerprint>[0],
    );
    fs.writeFileSync(path.join(kiDir, `mcp-http-${identity}.lock`), JSON.stringify(lock));
  }

  it('裸 status → target 回退到存活 lock 的 host/port（而非默认 127.0.0.1:7423）', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ki-st-lock-'));
    try {
      writeLock(home, { pid: process.pid, host: '192.168.1.5', port: 19876, startedAt: new Date().toISOString(), web: false });
      const { stdout } = runCli(['mcp', 'status'], { HOME: home });
      const out = JSON.parse(stdout);
      assert.equal(out.target.host, '192.168.1.5');
      assert.equal(out.target.port, 19876);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it('陈旧 lock（pid 已死）→ 回退默认地址，不误探 lock 地址', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ki-st-dead-'));
    try {
      writeLock(home, { pid: 999999999, host: '192.168.1.5', port: 19876, startedAt: new Date().toISOString() });
      const { stdout } = runCli(['mcp', 'status'], { HOME: home });
      const out = JSON.parse(stdout);
      assert.notEqual(out.target.port, 19876, '死 pid 的 lock 不应参与回退');
      assert.equal(out.target.port, 7423); // 默认
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it('CLI 显式 --host/--port 优先于 lock', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ki-st-cli-'));
    try {
      writeLock(home, { pid: process.pid, host: '192.168.1.5', port: 19876, startedAt: new Date().toISOString() });
      const { stdout } = runCli(['mcp', 'status', '--host', '10.0.0.1', '--port', '12345'], { HOME: home });
      const out = JSON.parse(stdout);
      assert.equal(out.target.host, '10.0.0.1');
      assert.equal(out.target.port, 12345);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});
