/**
 * index-optimize.ts —— CLI：手动触发索引整理（optimize）= **重试入口**
 *
 * S-01（REQ-20261009-003）：导入收尾会自动异步触发整理；本命令用于
 *   ① 整理**失败/超时（= 中断）后的重试**；② 存量 scope 的按需整理。
 *
 * 用法：`ki index-optimize --scope <s> [--concurrency N] [--timeout-ms N]`
 * 输出：JSON（含 `degraded` 原因）；失败退出码 1。
 *
 * **执行位置**：优先在 daemon 进程内执行（走 RPC，`POST /api/vector/optimize` 同一实现）。
 *
 * 为什么必须走 daemon：collection 是**跨进程 flock**，daemon 常驻时长期持有该 scope 的锁。
 * 本进程直接 `optimizeVectorIndex` 必然拿到 `degraded:'unavailable'`——而这恰恰是
 * `ki restore --rebuild-vector` 之后最常见的情形（收尾整理在 daemon 里异步跑，
 * 提示语还让用户"重跑 ki index-optimize"，照做必然撞锁）。daemon 内执行天然不受锁影响。
 *
 * daemon 不可用（未启动 / owner 进程 / RPC 失败）时回退本进程执行，保持原行为。
 */
import { Command } from 'commander';
import { loadConfig, resolveScope } from './lib/config.js';
import { validateScope } from './lib/scope.js';
import { closeEngine, optimizeVectorIndex, type OptimizeIndexOutcome } from './lib/vector-client.js';
import { assertNotScopeViewCli } from './lib/scope-policy.js';
import { callDaemon, isDaemonOwner } from './lib/daemon-client.js';

const program = new Command();

program
  .name('ki index-optimize')
  .description('触发索引整理（optimize）——导入收尾会自动执行；本命令用于失败重试 / 存量按需整理')
  .requiredOption('-s, --scope <scope>', '目标 scope')
  .option('--concurrency <n>', '整理线程数（0 = 引擎自动；建议 1，实验 1 实测 ≈1 核）')
  .option('--timeout-ms <ms>', '等待上限；超时按"中断"处理（默认 600000）')
  .option('--local', '强制在本进程执行（默认优先在 daemon 内执行，避开 collection 锁）')
  .action(async (opts: { scope: string; concurrency?: string; timeoutMs?: string; local?: boolean }) => {
    const scope = resolveScope(loadConfig(), opts.scope);
    validateScope(scope);
    // 视图不是知识库：产物/落点都是 per-scope，视图名一律拒绝（REQ-20261104-003）
    assertNotScopeViewCli(scope, 'index-optimize');
    const optimizeOpts = {
      ...(opts.concurrency !== undefined ? { concurrency: Number(opts.concurrency) } : {}),
      ...(opts.timeoutMs !== undefined ? { timeoutMs: Number(opts.timeoutMs) } : {}),
    };

    /**
     * 在 daemon 内执行。
     *
     * 返回值三种语义，**必须区分**：
     *   - `OptimizeIndexOutcome`：RPC 正常返回，直接采信；
     *   - `'fallback'`：daemon **根本没连上**（未启动 / socket 不存在 / owner 进程）
     *     ⇒ 回退本进程执行，等价于旧行为；
     *   - `'unknown'`：RPC **已提交但超时/连接中断** — daemon 侧任务仍在跑。
     *     此时**绝不能**回退本进程：两边同时 optimize 同一 collection 会绕过互斥写锁。
     */
    async function viaDaemon(): Promise<OptimizeIndexOutcome | 'fallback' | 'unknown'> {
      if (opts.local || isDaemonOwner()) return 'fallback';
      try {
        const rpc = await callDaemon<{ ok: boolean } & Record<string, unknown>>(
          'vector-optimize',
          { scope, ...optimizeOpts },
          // 与 --timeout-ms 对齐：超时由 optimizeVectorIndex 内部判定并在 RPC 内返回 degraded，
          // 这里客户端侧再留 30s 余量，避免"服务端已判超时、客户端先报网络失败"。
          Math.max(0, (optimizeOpts.timeoutMs ?? 600_000) + 30_000),
        );
        const { action: _action, scope: _scope, ...outcome } = rpc as { action?: string; scope?: string } & Record<string, unknown>;
        return outcome as unknown as OptimizeIndexOutcome;
      } catch (err) {
        const message = String((err as Error)?.message ?? err);
        // callDaemon 内部对"超时"和"daemon 不可用"给的是不同文案：
        //   - 超时：`daemon RPC 超时（...）` + 明确说明"任务可能仍在 daemon 侧继续执行"
        //   - 连不上：ECONNREFUSED / ENOENT socket / daemon not running
        // 只有后者可以回退。
        if (/RPC 超时|仍在 daemon 侧/.test(message)) return 'unknown';
        return 'fallback';
      }
    }

    const remote = await viaDaemon();
    if (remote === 'unknown') {
      // 已提交但结果未知：不回退、不重跑，明确告知用户去 daemon 侧确认。
      console.log(JSON.stringify({
        action: 'index-optimize',
        scope,
        via: 'daemon',
        ok: false,
        degraded: 'unknown',
        reason: 'daemon RPC 超时/中断，任务可能仍在 daemon 侧继续执行。'
          + '为免与 daemon 争抢 collection 锁，本次不自动回退本进程执行。'
          + `请用 ki mcp status 查看队列，或稍后重试 ki index-optimize -s ${scope}`,
      }, null, 2));
      process.exit(1);
    }
    if (remote !== 'fallback') {
      console.log(JSON.stringify({ action: 'index-optimize', scope, via: 'daemon', ...remote }, null, 2));
      if (!remote.ok) process.exit(1);
      return;
    }

    const outcome = await optimizeVectorIndex(scope, optimizeOpts);
    // outcome 自身含 ok（联合类型），勿再重复声明
    console.log(JSON.stringify({ action: 'index-optimize', scope, via: 'local', ...outcome }, null, 2));
    // CLI per-call：必须关闭引擎（terminate worker + 释放 LOCK）；worker 空闲已 unref，不关也能退出，但不做 closeSync flush、锁要等进程结束
    await closeEngine();
    if (!outcome.ok) {
      /**
       * 本地执行失败时补一句**版本提示**：若失败原因是锁被 daemon 占用，
       * 最可能的情形是 daemon 尚未升级（没有 `vector-optimize` handler），
       * 此时 RPC 返回 DAEMON_OPERATION_UNSUPPORTED → 我们回退本地 → 撞锁。
       * `lockedHint` 只会说"应改由 daemon 执行"，但用户刚试过——必须点明要**重启**。
       */
      if ('degraded' in outcome && outcome.degraded === 'unavailable') {
        process.stderr.write(
          '提示：若 ki mcp --http --daemon 仍在运行，说明 daemon 版本较旧'
          + '（缺少 vector-optimize 能力）。请执行 ki mcp stop && ki mcp --http --daemon 重启后重试，'
          + '届时本命令会自动在 daemon 进程内执行，不再受 collection 锁限制。\n',
        );
      }
      process.exit(1);
    }
  });

// 仅在直接运行时解析参数（被 import 时不执行）——与其它 CLI 命令一致
const _isMain = (() => {
  try {
    const entry = process.argv[1];
    if (!entry || !import.meta.url) return false;
    return import.meta.url.endsWith(entry.replace(/\\/g, '/'));
  } catch { return false; }
})();
if (_isMain) program.parse();
