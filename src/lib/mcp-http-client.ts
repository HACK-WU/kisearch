/**
 * mcp-http-client.ts —— daemon 探活与 lock 路径解析（轻量客户端侧）。
 *
 * 为什么从 `mcp-http.ts` 抽出来：那个文件是**服务端**实现，有 30 个 import（MCP SDK /
 * open-api / chat / trash / visibility-queue …），jiti 转译实测 2.7~3.1s。而
 * `ki mcp status` / `stop` / `restart` 只需要「发个 /healthz 请求」「拼个 lock 路径」，
 * 却因此付出整条服务端依赖图的编译成本 —— `ki mcp -h` 要 3.4s 的主因之一。
 *
 * 本模块只依赖 node 内置模块 + 两个轻量常量，实测 ~5ms。
 * `mcp-http.ts` 保留同名 re-export 以兼容既有调用方（含 `test/mcp-http.test.ts`）。
 */

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';

import { SERVICE_NAME } from './constants.js';
import { getKiDir, loadConfig, type KiConfig } from './config.js';
import { daemonIdentityFingerprint } from './scope-collection.js';
import { tokenCount } from './mcp-token.js';
import { resolveUploadApi } from './upload-api-flag.js';
import { listLiveStdioLocks, pidAlive as localPidVisible } from './mcp-stdio-lock.js';

/** /healthz 的返回体（仅列客户端会读取的字段） */
export interface HealthzInfo {
  ok?: boolean;
  name?: string;
  pid?: number;
  version?: string;
  /** 启动以来的鉴权失败次数（仅非回环鉴权模式下出现） */
  authFailures?: number;
  [key: string]: unknown;
}

/**
 * 探活目标归一：`0.0.0.0` / `::` / 空 / `localhost` 一律按回环探测。
 * （绑定全地址时，本机探测要走 127.0.0.1 才连得上）
 */
export function probeHost(host: string): string {
  const h = host.trim().toLowerCase();
  if (h === '0.0.0.0' || h === '::' || h === '' || h === 'localhost') return '127.0.0.1';
  return host;
}

/** GET /healthz 并解析返回体；失败返回 null */
export function fetchHealthz(
  host: string,
  port: number,
  timeoutMs = 1500,
): Promise<HealthzInfo | null> {
  return new Promise((resolve) => {
    const req = http.get(
      { host: probeHost(host), port, path: '/healthz', timeout: timeoutMs },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          try {
            const body = JSON.parse(Buffer.concat(chunks).toString('utf-8')) as HealthzInfo;
            resolve(res.statusCode === 200 ? body : null);
          } catch {
            resolve(null);
          }
        });
      },
    );
    req.on('error', () => resolve(null));
    req.on('timeout', () => {
      req.destroy();
      resolve(null);
    });
  });
}

/** 探活：命中健康的 kisearch 实例返回 true（供幂等单例判定） */
export function probeHealthz(host: string, port: number, timeoutMs = 1500): Promise<boolean> {
  return fetchHealthz(host, port, timeoutMs).then(
    (info) => info?.ok === true && info?.name === SERVICE_NAME,
  );
}

/**
 * HTTP lock 按 daemon 身份隔离，避免多份配置并存时 bridge 连错实例。
 *
 * ⚠️ 必须走 `getKiDir()` 而不是读 `KI_HOME`：测试只隔离配置文件（`KI_CONFIG_PATH`）时
 * 它仍会读到用户真实 daemon 的 lock，于是测试子进程连上已在运行的实例、卡到超时。
 */
export function getHttpLockPath(config: KiConfig = loadConfig()): string {
  return path.join(getKiDir(), `mcp-http-${daemonIdentityFingerprint(config)}.lock`);
}

/** 供 stop 清理多配置实例；只返回受控命名格式的 lock。 */
export function listHttpLockPaths(): string[] {
  const dir = getKiDir();
  try {
    const derived = fs.readdirSync(dir)
      .filter((name) => /^mcp-http-[a-f0-9]{16,128}\.lock$/.test(name))
      .map((name) => path.join(dir, name));
    // 仅供 stop 清理升级前遗留的固定 lock；status/bridge 不读取它，避免连错实例。
    const legacy = path.join(dir, 'mcp-http.lock');
    return fs.existsSync(legacy) ? [legacy, ...derived] : derived;
  } catch {
    return [];
  }
}

/** 输出 ki mcp 运行状态（ki mcp status）：读取 HTTP lock + stdio lock + 探活，便于确认实例全貌（NEG-01/02） */
export async function printHttpStatus(host: string, port: number): Promise<void> {
  let lock: unknown = null;
  try {
    lock = JSON.parse(fs.readFileSync(getHttpLockPath(), 'utf-8'));
  } catch {
    /* 无 lock 文件视为未运行 */
  }
  const info = await fetchHealthz(host, port);
  const running = info?.ok === true && info?.name === SERVICE_NAME;
  const tokenTotal = tokenCount();
  // 上传 API 开关回显：lock（运行实例的真实值）> 配置 > 默认，并标注来源。
  // 配置读坏时不能整个 status 挂掉——它是「服务起不来时唯一能看的诊断入口」。
  const lockRecord = (lock && typeof lock === 'object') ? lock as { uploadApi?: unknown } : null;
  let configUploadApi: boolean | undefined;
  try {
    configUploadApi = loadConfig().mcp?.http?.uploadApi;
  } catch {
    configUploadApi = undefined;
  }
  const uploadResolution = resolveUploadApi({
    configValue: configUploadApi,
    // ★ 只在实例**确实在跑**时采信 lock：残留 lock（进程已被 kill -9 / 断电）里记的是
    //   上一次运行的开关，用它回显等于告诉运维「现在是关的」，而实际下次启动会按配置/默认开。
    //   与 status 里 host/port 的 liveLock 校验同一口径（陈旧 lock 不参与回退）。
    lockValue: running && typeof lockRecord?.uploadApi === 'boolean' ? lockRecord.uploadApi : undefined,
  });
  // stdio 多实例：遍历 lock 目录，报告所有存活实例（排除当前进程）
  const stdioInstances = listLiveStdioLocks().map((l) => ({ pid: l.pid, startedAt: l.startedAt }));
  /**
   * 本机能否对这个健康实例发信号。
   *
   * healthz 走网络、拿的是对方自报的 pid；容器 / 沙箱 / 远端主机里该 pid 属于另一个
   * PID 命名空间，`kill` 会 ESRCH。旧输出只报 running:true，运维拿着它去 kill 却毫无
   * 反应，看不出是命名空间隔断。remote 时下游（stop 的 unreachable 分支、本处 hint）
   * 都据此给出「去宿主侧操作」的指引。
   */
  const pidVisibility: 'local' | 'remote' | 'unknown' = !running
    ? 'unknown'
    : typeof info?.pid === 'number' && localPidVisible(info.pid)
      ? 'local'
      : typeof info?.pid === 'number'
        ? 'remote'
        : 'unknown';
  console.log(
    JSON.stringify(
      {
        ok: true,
        running,
        target: { host: probeHost(host), port },
        healthz: running ? info : null,
        /** 健康实例的 pid 是否落在当前 PID 命名空间内：remote = 本地信号停不掉它 */
        pidVisibility,
        lock: lock ?? null,
        // 第三方上传 API 开关（设计 S-03 §3.2 的 status 回显）：`uploadApiSource` 标注可信度——
        // 只有 lock 来自运行中的实例，config/default 表示「没读到运行值，按配置推断」。
        uploadApi: uploadResolution.uploadApi,
        uploadApiSource: uploadResolution.source,
        ...(uploadResolution.uploadApi
          ? {}
          : { uploadApiHint: '上传通道已关闭（/open/v1/import/* 返回 404）；恢复：ki mcp restart --upload-api，或配置 mcp.http.uploadApi: true' }),
        // stdio 多实例：存活实例列表（stdio 可与 HTTP daemon 同时存在，仅用于进程管理）
        stdioInstances,
        // 多 Token 存储：仅报告数量，绝不回显明文
        managedTokens: { count: tokenTotal },
        hint: running
          ? pidVisibility === 'remote'
            ? `实例健康（pid ${info?.pid ?? '未知'}），但该进程不在当前 PID 命名空间内（容器/沙箱/远端主机的正常现象）：` +
              `本地 kill / ki mcp stop 对它无效（信号会 ESRCH）。请在启动它的宿主侧停止，或改用 URL 型接入。`
            : (info?.authFailures ?? 0) > 0
              ? `实例健康，但启动以来已有 ${info!.authFailures} 次鉴权失败：很可能有客户端 Token 配置错误，` +
                `请核对各 IDE 的 Authorization: Bearer 与 ki mcp token list 输出完全一致（服务端 stderr 日志有失败原因）。`
              : '已有健康的 kisearch HTTP 实例在运行；请让所有 IDE 使用同一 URL 连接以共享单例，避免锁冲突。'
          : stdioInstances.length > 0
            ? `未探测到 HTTP 实例，但有 ${stdioInstances.length} 个 stdio 实例在运行（pid ${stdioInstances.map((s) => s.pid).join(', ')}）；用 ki mcp stop 可全部关闭。`
            : '未探测到运行中的 kisearch 实例（可能未启动，或 --host/--port 与实例不一致）。',
      },
      null,
      2,
    ),
  );
}
