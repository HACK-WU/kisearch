/**
 * CLI 帮助回归测试：所有子命令必须支持 -h / --help
 *
 * 背景：手写 argv 解析的命令（backup/restore/export）早期缺少 -h/--help 预处理，
 * 导致 `ki restore -h` 把 -h 当作 scope 参数执行 restore_list（输出 scope: "-h"）。
 * mcp-server / doctor 曾有同类问题，现统一要求：任何子命令遇到 -h/--help 必须
 * 打印帮助并以退出码 0 结束，绝不落入业务逻辑。
 *
 * 覆盖：
 *   - 遍历全部子命令：-h 与 --help 均退出码 0
 *   - 手写解析命令（backup/restore/export）：额外断言输出帮助文案、不产出 JSON 业务结果
 *
 * 运行：npx jiti test/cli-help.test.ts
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import path from 'path';
import { spawn } from 'node:child_process';
import { execCli } from './test-config.js';

const CLI = path.resolve(import.meta.dirname, '..', 'bin', 'ki.mjs');

/**
 * 子命令清单**从 bin/ki.mjs 的 COMMANDS 映射派生**，不再维护手工副本。
 *
 * 为何改：此处原为硬编码列表 + 注释「与 COMMANDS 保持一致；新增子命令时同步维护」，
 * 但该注释的断言长期为假——`wiki-backfill` 自加入 COMMANDS 起就未被列入（18 vs 19）。
 * 更隐蔽的是：缺一个命令**不会让本套件变红**，只是静默少测一个（覆盖率降低无人察觉）。
 * 改为派生后，新增命令自动纳入本套件，一致性由结构保证而非靠人记得同步。
 */
const SUB_COMMANDS: string[] = (() => {
  const src = fs.readFileSync(CLI, 'utf-8');
  const block = /const COMMANDS = \{([\s\S]*?)\n\};/.exec(src)?.[1];
  if (!block) {
    throw new Error(`无法从 ${CLI} 解析 COMMANDS 映射——入口结构已变，请同步本测试的解析规则`);
  }
  // 剥掉整行注释再匹配：否则块内注释里的 `'xxx':` 会被当成活命令，生成指向不存在命令的
  // 幻影用例（实测：在块内写一行「// 历史：'mcp-legacy': '...' 已移除」或注释掉一个条目，
  // 都会让本套件假红且报错指向一个从未存在的命令，排查者会先怀疑 CLI 坏了而非解析规则）
  const code = block.replace(/^\s*\/\/.*$/gm, '');
  const cmds = [...code.matchAll(/'([^']+)'\s*:/g)].map((m) => m[1]);
  // fail-loud：解析到空清单时拒绝「空跑绿」（否则本套件会因零用例而静默失去守护作用）
  if (cmds.length === 0) {
    throw new Error(`从 ${CLI} 解析到 0 个命令——解析规则已失效，不得以空清单跑绿`);
  }
  // fail-loud：重复命令名意味着解析误纳了注释或块外内容（剥注释后仍重复 → 规则真的错了）
  const dup = cmds.filter((c, i) => cmds.indexOf(c) !== i);
  if (dup.length > 0) {
    throw new Error(`从 ${CLI} 派生出重复命令名 [${[...new Set(dup)].join(', ')}]——解析规则可能误纳了注释或块外内容`);
  }
  return cmds;
})();

function runCli(args: string[]): { stdout: string; status: number } {
  try {
    const stdout = execCli(CLI, { entry: 'node', args, env: { ...process.env, NODE_NO_WARNINGS: '1' } });
    return { stdout, status: 0 };
  } catch (err: any) {
    return { stdout: err.stdout || '', status: err.status ?? 1 };
  }
}

// ─── 并发辅助 ───
//
// 为什么需要：`ki <cmd> -h` 不是入口直接打印帮助，而是 spawn 一个 jiti 子进程去加载
// `COMMANDS[cmd]` 对应的 src/xxx.ts（见 bin/ki.mjs），单次 40ms~4.1s 不等
// （同理 `ki mcp -h` 要 4.1s，因为它把 mcp-server.ts 整个模块图拉起来了）。
// 本套件 28 个命令 × 2 种 flag = 56 次同步 spawn，实测 57~61s，
// 是全量测试里最贵的单个文件，而它只是检查退出码与帮助文案。
// 实测同样的 56 次并发执行约 7s，因此改为异步 + 限流并发。
//
// 限流而非全开：每个子进程都是完整 Node + jiti 转译，全开会在 CI 小机器上打满内存。
const CLI_HELP_CONCURRENCY = 8;

/** 异步跑 CLI 并返回 stdout/status（不抛，失败状态由调用方断言） */
function runCliAsync(args: string[]): Promise<{ stdout: string; status: number }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, ...args], {
      env: { ...process.env, NODE_NO_WARNINGS: '1' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    child.stdout.on('data', (c) => { stdout += c.toString(); });
    child.stderr.on('data', () => { /* 帮助输出只关心 stdout */ });
    child.on('error', () => resolve({ stdout, status: 1 }));
    child.on('close', (code) => resolve({ stdout, status: code ?? 1 }));
  });
}

/** 把一批 (名称, 参数) 断言并发跑完；断言在收集阶段统一执行，避免并发中的断言交织输出 */
type HelpCase = { title: string; args: string[]; verify: (r: { stdout: string; status: number }) => void };

function describeConcurrent(cases: HelpCase[]): void {
  for (const testCase of cases) {
    it(testCase.title, async () => {
      testCase.verify(await runCliAsync(testCase.args));
    });
  }
}

/** 简单号牌限流：保证同时运行的子进程不超过 n 个 */
function makeLimiter(n: number): <T>(task: () => Promise<T>) => Promise<T> {
  let running = 0;
  const queue: Array<() => void> = [];
  return async <T>(task: () => Promise<T>): Promise<T> => {
    if (running >= n) await new Promise<void>((resolve) => queue.push(resolve));
    running++;
    try {
      return await task();
    } finally {
      running--;
      queue.shift()?.();
    }
  };
}

describe('所有子命令支持 -h / --help', { concurrency: CLI_HELP_CONCURRENCY }, () => {
  // node:test 同文件内的 it 默认**串行**（concurrency 默认 1），必须显式开并发，
  // 否则下面的 async 只是把同步等待换成异步等待，总耗时不变（实测仍然 56s）。
  const limit = makeLimiter(CLI_HELP_CONCURRENCY);
  for (const cmd of SUB_COMMANDS) {
    it(`ki ${cmd} -h → 退出码 0，不输出业务 JSON`, async () => {
      const { stdout, status } = await limit(() => runCliAsync([cmd, '-h']));
      assert.strictEqual(
        status,
        0,
        `ki ${cmd} -h 应退出 0，实际 status=${status}\nstdout=${stdout}`
      );
      // 防「-h 分支写错 → 静默输出业务 JSON 且 exit 0」：帮助输出不得含 JSON 契约标记
      assert.ok(!stdout.includes('"ok":'), `帮助输出不应含业务 JSON：${stdout}`);
    });
    it(`ki ${cmd} --help → 退出码 0，不输出业务 JSON`, async () => {
      const { stdout, status } = await limit(() => runCliAsync([cmd, '--help']));
      assert.strictEqual(
        status,
        0,
        `ki ${cmd} --help 应退出 0，实际 status=${status}\nstdout=${stdout}`
      );
      assert.ok(!stdout.includes('"ok":'), `帮助输出不应含业务 JSON：${stdout}`);
    });
  }
});

/**
 * 嵌套子命令帮助（2026-11-04 补）
 *
 * 背景：`ki mcp token -h` 曾被全局 `-h` 门禁当作 `ki mcp -h`，打印父级帮助——
 * token 的四个子命令与参数说明永远看不到。本组把「子命令帮助不得被父级吞掉」
 * 变成结构断言：既要求 token 帮助含子命令与参数，也要求父级帮助不被劫持。
 */
describe('嵌套子命令 `ki mcp token` 支持 -h / --help', { concurrency: CLI_HELP_CONCURRENCY }, () => {
  const limit = makeLimiter(CLI_HELP_CONCURRENCY);
  for (const flag of ['-h', '--help']) {
    it(`ki mcp token ${flag} 输出 token 子命令帮助而非 mcp 顶层帮助`, async () => {
      const { stdout, status } = await limit(() => runCliAsync(['mcp', 'token', flag]));
      assert.strictEqual(status, 0, `stdout=${stdout}`);
      assert.match(stdout, /ki mcp token - /, '应输出 token 子命令帮助标题');
      for (const word of ['list', 'generate', 'update', 'delete']) {
        assert.match(stdout, new RegExp(`\\b${word}\\b`), `token 帮助应列出子命令 ${word}`);
      }
      for (const flagName of ['--scope', '--read-only', '--read-write']) {
        assert.ok(stdout.includes(flagName), `token 帮助应列出参数 ${flagName}`);
      }
      assert.doesNotMatch(stdout, /HTTP 模式参数/, '不应输出 mcp 顶层帮助的 HTTP 参数段');
    });
  }

  it('ki mcp token generate -h 同样输出 token 帮助（不依赖子命令位置）', async () => {
    const { stdout, status } = await limit(() => runCliAsync(['mcp', 'token', 'generate', '-h']));
    assert.strictEqual(status, 0, `stdout=${stdout}`);
    assert.match(stdout, /ki mcp token - /);
    assert.ok(stdout.includes('--scope'));
  });

  it('ki mcp -h 仍输出顶层帮助（不被 token 帮助劫持）', async () => {
    const { stdout, status } = await limit(() => runCliAsync(['mcp', '-h']));
    assert.strictEqual(status, 0, `stdout=${stdout}`);
    assert.match(stdout, /HTTP 模式参数/);
    assert.doesNotMatch(stdout, /^ki mcp token - /m);
  });
});

/**
 * 子命令专属帮助的**全族**覆盖（2026-12-07 补）
 *
 * 背景：上面的 token 组只锁了 token 一个。restart / status / stop 当时是同族副本——
 * `-h` 门禁排在子命令分发之前且只判 `argv.includes('-h')`，三者一律被父级帮助吃掉。
 * 用户实际反馈正是 `ki mcp restart -h` 看不到它支持的选项（进而不知道 `--web` 可用）。
 *
 * 本组把「每个子命令的 -h 必须打印自己的帮助」变成参数化结构断言：
 * 新增子命令时若忘了登记 SUBCOMMAND_HELP，这里会红，而不是等用户发现。
 */
describe('ki mcp 子命令专属帮助（restart / status / stop）', { concurrency: CLI_HELP_CONCURRENCY }, () => {
  const limit = makeLimiter(CLI_HELP_CONCURRENCY);

  /** 子命令 → 帮助标题 + 必须出现的参数/关键词（漏写关键参数即红） */
  const cases: Array<{ sub: string; title: RegExp; mustHave: string[] }> = [
    {
      sub: 'restart',
      title: /^ki mcp restart - /m,
      // restart 最容易踩的坑就是不知道这些能透传（#16 的诱因面）
      mustHave: ['--host', '--port', '--token', '--allowed-hosts', '--web', '--no-web', '--upload-api', '--no-upload-api'],
    },
    {
      sub: 'status',
      title: /^ki mcp status - /m,
      mustHave: ['--host', '--port'],
    },
    {
      sub: 'stop',
      title: /^ki mcp stop - /m,
      mustHave: ['--host', '--port'],
    },
  ];

  for (const { sub, title, mustHave } of cases) {
    for (const flag of ['-h', '--help']) {
      it(`ki mcp ${sub} ${flag} 输出专属帮助而非父级帮助`, async () => {
        const { stdout, status } = await limit(() => runCliAsync(['mcp', sub, flag]));
        assert.strictEqual(status, 0, `stdout=${stdout}`);
        assert.match(stdout, title, `应输出 ${sub} 子命令帮助标题`);
        for (const name of mustHave) {
          assert.ok(stdout.includes(name), `${sub} 帮助应列出参数 ${name}`);
        }
        // 父级帮助的特征段落不得出现（证明没被父级劫持）
        assert.doesNotMatch(stdout, /^HTTP 模式参数：/m, '不应输出 mcp 顶层帮助的 HTTP 参数段');
      });
    }

    it(`ki mcp ${sub} -h 不依赖子命令位置（带值 flag 在前也命中）`, async () => {
      const { stdout, status } = await limit(() => runCliAsync(['mcp', '--port', '7423', sub, '-h']));
      assert.strictEqual(status, 0, `stdout=${stdout}`);
      assert.match(stdout, title, '--port 的值不应被当成子命令，也不能挡住子命令识别');
    });
  }

  it('未知子命令的 -h 仍回父级帮助（不误判成子命令）', async () => {
    const { stdout, status } = await limit(() => runCliAsync(['mcp', 'nonexistent', '-h']));
    assert.strictEqual(status, 0, `stdout=${stdout}`);
    assert.match(stdout, /^ki mcp - 启动 kisearch MCP Server/m);
  });
});

/**
 * `ki mcp ... -h` 的 bin 层快路径守卫（2026-12-07 补）
 *
 * 背景：`ki mcp -h` 原要 3.4s（冷启动 6.9s）——`bin/ki.mjs` spawn jiti 去加载
 * `src/mcp-server.ts`，而该入口顶部静态 import 了 mcp-http（2.7~3.1s）/
 * mcp-server-factory（2.3s）等重量级依赖，只因要打印一段硬编码文本。
 *
 * 修法：帮助文本抽到 `src/lib/mcp-help.mjs`（纯 JS），`bin/ki.mjs` 命中 `mcp ... -h`
 * 时直接 import 它并打印，不启动 jiti。实测 3.4s → ~40ms。
 *
 * 本组守住两件事：
 *   1. 快路径确实生效（输出正确、且**不再**付出 jiti 成本）
 *   2. 不存在文本漂移——bin 快路径的输出必须与 mcp-help.mjs 的常量逐字一致
 *      （#17 的教训就是"两处各写一份"，这里用断言把第二份钉死在同一来源上）
 */
describe('`ki mcp ... -h` 的 bin 层快路径', () => {
  const limit = makeLimiter(CLI_HELP_CONCURRENCY);

  it('快路径输出的帮助与 mcp-help.mjs 常量逐字一致（防文本漂移）', async () => {
    const help = await import('../src/lib/mcp-help.mjs');
    const cases: Array<[string[], string, string]> = [
      [['mcp', '-h'], 'MCP_HELP', help.MCP_HELP],
      [['mcp', 'restart', '-h'], 'RESTART_HELP', help.RESTART_HELP],
      [['mcp', 'status', '-h'], 'STATUS_HELP', help.STATUS_HELP],
      [['mcp', 'stop', '-h'], 'STOP_HELP', help.STOP_HELP],
      [['mcp', 'token', '-h'], 'TOKEN_HELP', help.TOKEN_HELP],
    ];
    for (const [argv, name, expected] of cases) {
      const { stdout, status } = await limit(() => runCliAsync(argv));
      assert.strictEqual(status, 0, `ki ${argv.join(' ')} 应退出 0`);
      assert.strictEqual(stdout.trimEnd(), expected.trimEnd(),
        `ki ${argv.join(' ')} 的输出必须与 mcp-help.mjs 的 ${name} 逐字一致`);
    }
  });

  it('快路径确实跳过了 jiti（耗时显著低于走 src 的路径）', async () => {
    // 走 src 的 `ki mcp token list` 需要 jiti 加载整个入口；-h 不应有同等成本。
    // 阈值取 1200ms：实测 -h ≈40ms、走 src 的 mcp 子命令 ≥250ms（本仓当前环境），
    // 留足余量避免 CI 慢机器假红，同时仍能拦住"退回到 spawn jiti"（那会 >3000ms）。
    const t0 = Date.now();
    const { status } = await limit(() => runCliAsync(['mcp', 'restart', '-h']));
    const elapsed = Date.now() - t0;
    assert.strictEqual(status, 0);
    assert.ok(elapsed < 1200,
      `ki mcp restart -h 耗时 ${elapsed}ms，超过 1200ms —— 快路径可能已失效（退回 jiti 加载整条依赖图）`);
  });
});

describe('手写解析命令的 -h 不被当作 scope 参数', { concurrency: CLI_HELP_CONCURRENCY }, () => {
  const manual: Array<{ cmd: string; help: RegExp }> = [
    { cmd: 'backup', help: /ki backup -/ },
    { cmd: 'restore', help: /ki restore -/ },
    { cmd: 'export', help: /ki export -/ },
  ];
  const limit = makeLimiter(CLI_HELP_CONCURRENCY);
  for (const { cmd, help } of manual) {
    it(`ki ${cmd} -h 输出帮助文案而非业务 JSON`, async () => {
      const { stdout, status } = await limit(() => runCliAsync([cmd, '-h']));
      assert.strictEqual(status, 0, `stdout=${stdout}`);
      assert.match(stdout, help, `应输出 ${cmd} 帮助文案`);
      assert.ok(!stdout.includes('"ok":'), `不应输出 JSON 业务结果：${stdout}`);
    });
  }
});

describe('已删除命令走未知命令分支', { concurrency: CLI_HELP_CONCURRENCY }, () => {
  for (const command of ['setup', 'migrate-vector']) {
    it(`ki ${command} → 退出码 1，stderr 提示未知命令`, () => {
      try {
        execCli(CLI, { entry: 'node', args: [command] });
        assert.fail(`ki ${command} 应失败退出`);
      } catch (err: any) {
        assert.strictEqual(err.status, 1, `stdout=${err.stdout} stderr=${err.stderr}`);
        assert.match(err.stderr, /未知命令/, `stderr 应提示未知命令：${err.stderr}`);
      }
    });
  }
});

/**
 * 顶层帮助清单的**覆盖性**（2026-10-12 补）
 *
 * 背景：`index-optimize` 注册进 COMMANDS 后**未加入 `ki -h` 的命令清单** —— 命令能用，
 * 但用户照帮助找不到入口（`migrate-relation-cache` 同样漏，属既有）。本用例把
 * 「COMMANDS ⊆ 帮助清单」变成结构断言：新增命令若忘记登记帮助，**本套件直接红**。
 *
 * 匹配规则：只认「行首两空格 + 命令名 + 空白」的行，避免描述文本里出现同名子串造成假通过。
 */
describe('顶层帮助清单必须覆盖全部已注册命令', () => {
  it('COMMANDS 的每个命令都必须出现在 ki -h 的「命令：」区段', () => {
    const { stdout, status } = runCli(['-h']);
    assert.strictEqual(status, 0, `ki -h 应退出 0，实际 status=${status}`);
    const block = /命令：([\s\S]*?)\n\n全局参数：/.exec(stdout)?.[1];
    assert.ok(block, '未能从顶层帮助解析出「命令：」区段 —— 帮助格式已变，请同步本测试的解析规则');
    const listed = new Set(
      block
        .split('\n')
        .map((line) => /^ {2}([a-z][a-z-]*)\s/.exec(line)?.[1])
        .filter((x): x is string => Boolean(x)),
    );
    // fail-loud：解析到空清单时拒绝「空跑绿」（否则本用例静默失去守护作用）
    assert.ok(listed.size > 0, '未从帮助解析到任何命令行 —— 解析规则已失效，不得以空清单跑绿');
    const missing = SUB_COMMANDS.filter((cmd) => !listed.has(cmd));
    assert.deepEqual(
      missing,
      [],
      `以下命令已注册进 COMMANDS 但未出现在 ki -h 帮助清单（用户照帮助找不到入口）：${missing.join(', ')}`,
    );
  });
});
