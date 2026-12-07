/**
 * mcp-stop.ts —— ki mcp stop：一键关闭本机所有 ki mcp 实例并清理 lock
 *
 * 背景：ki mcp 实际是多层进程链（ki 壳 → npm exec → sh → node mcp-server），
 * 手动 kill 顶层壳时真正持锁的孙进程会存活为孤儿，lock 也随之"看似不释放"。
 * 本命令按 lock 文件 + healthz 探活定位真正的服务进程（即持锁者本体），
 * 直接对其发信号——服务进程退出后各层壳会自然级联退出。
 *
 * 安全防线：杀前读 /proc/<pid>/cmdline 校验目标确为 ki mcp 进程，
 * 防止 pid 复用后误杀无辜进程（校验不可用的平台上退化为直接发信号）。
 * 流程：SIGTERM 优雅退出（走 exit 钩子自动清锁）→ 超时 SIGKILL 兜底 → 清理残留 lock。
 *
 * 跨 PID 命名空间（容器 / 沙箱 / 远端主机）：
 *   healthz 走网络、能拿到对方自报的 pid，但本机信号到不了那个进程（kill 返回 ESRCH）。
 *   旧实现把「本机 pid 不存活」当成「没有实例」，于是 stop 静默空转，还会把活实例的
 *   lock 当陈旧锁删掉。现在区分两种目标来源：
 *     - lock 登记的 pid：只在本机可见时才行动（否则可能误杀同号的本地进程）
 *     - healthz 确认的 pid：可信，即使本机不可见也登记，但只报 `unreachable` 不发信号
 *   lock 清理也加了反向证据：该 pid 仍是 healthz 报告的活实例时保留，避免 status 失去
 *   host/port 回退依据。
 */

import * as fs from 'node:fs';

// 走轻量客户端模块而非 mcp-http（后者 30 个 import，jiti 转译 2.7~3.1s）：
// stop 只需要「拼 lock 路径」与「发个 /healthz」，不该付整条 HTTP 服务端栈的成本。
import { getHttpLockPath, listHttpLockPaths, fetchHealthz } from './mcp-http-client.js';
import { getStdioLockDir, listStdioLockFiles, stdioLockPidFromPath, pidAlive } from './mcp-stdio-lock.js';
import { SERVICE_NAME } from './constants.js';

/** 待关闭的目标进程 */
interface StopTarget {
  pid: number;
  kind: 'stdio' | 'http';
  /**
   * 目标来源。healthz 自报的 pid 与 lock 登记的可信度不同：
   * lock 里的 pid 可能是宿主机号码，在本机同号进程上误杀；healthz 的 pid 由对方
   * 进程自己报出，pid 被复用后指向别人时探活本身就已失败，故可信。
   */
  origin: 'lock' | 'healthz';
  /** 本机 PID 命名空间内可见（false = 跨命名空间，信号到不了） */
  localVisible: boolean;
}

/** 单个目标的处理结果 */
export interface StopEntry {
  pid: number;
  kind: 'stdio' | 'http';
  /**
   * terminated=SIGTERM 退出；killed=SIGKILL 兜底；skipped=校验不通过未动；
   * unreachable=健康但不在本机 PID 命名空间内，信号无法送达（需在宿主侧停止）
   */
  result: 'terminated' | 'killed' | 'skipped' | 'unreachable';
  reason?: string;
}

export interface StopReport {
  stopped: StopEntry[];
  /** 被清理的 lock 文件路径（含陈旧锁） */
  cleanedLocks: string[];
  /** 因仍是健康实例而**保留**的 lock 路径（跨命名空间时不能再当陈旧锁删） */
  preservedLocks: string[];
}

export interface StopOptions {
  host: string;
  port: number;
  /** stdio lock 目录（每实例一个 mcp-stdio-<pid>.lock 文件），默认 ~/.ki */
  stdioLockDir?: string;
  httpLockPath?: string;
  /** SIGTERM 后等待优雅退出的时长（毫秒），超时 SIGKILL */
  gracefulTimeoutMs?: number;
  /**
   * pid 身份校验：true=确认是 ki mcp 进程；false=pid 已被复用应跳过；
   * null=无法校验（按可杀处理）。默认读 /proc/<pid>/cmdline。
   */
  verifyPid?: (pid: number) => boolean | null;
  /**
   * pid 存活判定，默认 process.kill(pid, 0)（EPERM 视为存活）。
   * 单测用它模拟「本机 PID 命名空间看不见该 pid」。
   */
  pidAlive?: (pid: number) => boolean;
  /**
   * healthz 探活，默认真实 HTTP 请求。
   * 单测用它构造「跨命名空间的健康实例」，避免起真实服务。
   */
  fetchHealthz?: (host: string, port: number) => Promise<{ ok?: boolean; name?: string; pid?: number } | null>;
}

/** 默认身份校验：Linux 下读 /proc/<pid>/cmdline，包含 mcp-server 特征即认定 */
export function defaultVerifyPid(pid: number): boolean | null {
  try {
    const cmdline = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf-8').replace(/\0/g, ' ');
    return /mcp-server|knowledge-indexer/.test(cmdline);
  } catch {
    return null; // 无 /proc 或不可读：无法校验
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** 读 lock 文件里的 pid（不做存活校验，容错损坏内容） */
function readLockPid(lockPath: string): number | null {
  try {
    const raw = JSON.parse(fs.readFileSync(lockPath, 'utf-8')) as { pid?: unknown };
    return Number.isInteger(raw.pid) && (raw.pid as number) > 0 ? (raw.pid as number) : null;
  } catch {
    return null;
  }
}

/** 读 lock 文件里的 host/port（供逐个 lock 独立探活，缺失即返回 null） */
function readLockAddr(lockPath: string): { host: string; port: number } | null {
  try {
    const raw = JSON.parse(fs.readFileSync(lockPath, 'utf-8')) as { host?: unknown; port?: unknown };
    const host = typeof raw.host === 'string' && raw.host.length > 0 ? raw.host : null;
    const port = Number.isInteger(raw.port) && (raw.port as number) > 0 ? (raw.port as number) : null;
    return host !== null && port !== null ? { host, port } : null;
  } catch {
    return null;
  }
}

/** 等待 pid 退出，超时返回 false */
async function waitPidExit(pid: number, timeoutMs: number, isAlive: (pid: number) => boolean = pidAlive): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isAlive(pid)) return true;
    await sleep(100);
  }
  return !isAlive(pid);
}

/**
 * 关闭本机所有 ki mcp 实例并清理 lock。
 * 定位来源：stdio lock、http lock、healthz 探活（lock 被手动删过时的兜底）。
 */
export async function stopMcpInstances(opts: StopOptions): Promise<StopReport> {
  const stdioLockDir = opts.stdioLockDir ?? getStdioLockDir();
  const httpLockPaths = opts.httpLockPath
    ? [opts.httpLockPath]
    : [...new Set([getHttpLockPath(), ...listHttpLockPaths()])];
  const gracefulTimeoutMs = opts.gracefulTimeoutMs ?? 3000;
  const verifyPid = opts.verifyPid ?? defaultVerifyPid;
  const isAlive = opts.pidAlive ?? pidAlive;
  const probeHealthz = opts.fetchHealthz ?? fetchHealthz;

  // ─── 收集目标（去重，排除自身） ───
  const targets: StopTarget[] = [];
  const index = new Map<number, StopTarget>();
  /**
   * @param origin lock=来自 lock 文件（pid 只是「本机视角」的号码，须本机可见才敢动）；
   *               healthz=对方进程自报，跨命名空间也确定是同一个实例。
   */
  const addTarget = (pid: number | null, kind: 'stdio' | 'http', origin: StopTarget['origin']) => {
    if (pid === null || pid === process.pid) return;
    const existing = index.get(pid);
    if (existing) {
      // healthz 证据更强：把 lock 登记的目标升级为「确定是活实例」，并刷新可见性
      if (origin === 'healthz') {
        existing.origin = 'healthz';
        existing.localVisible = isAlive(pid);
      }
      return;
    }
    const localVisible = isAlive(pid);
    // lock 来源且本机不可见：跨命名空间，既杀不到也可能是同号他人进程，不登记
    if (!localVisible && origin === 'lock') return;
    const target: StopTarget = { pid, kind, origin, localVisible };
    index.set(pid, target);
    targets.push(target);
  };
  // stdio：遍历目录下所有实例 lock 文件（多实例逐一登记，逐个定位）
  for (const lockFile of listStdioLockFiles(stdioLockDir)) {
    addTarget(stdioLockPidFromPath(lockFile), 'stdio', 'lock');
  }
  for (const lockPath of httpLockPaths) addTarget(readLockPid(lockPath), 'http', 'lock');
  // healthz 兜底：lock 丢失但服务仍在跑（返回体自带 kisearch 身份，无需再校验 cmdline）
  const live = await probeHealthz(opts.host, opts.port);
  const livePid = live?.ok === true && live?.name === SERVICE_NAME && typeof live.pid === 'number'
    ? live.pid
    : null;
  if (livePid !== null) addTarget(livePid, 'http', 'healthz');

  // ─── SIGTERM 优雅退出 → 超时 SIGKILL 兜底 ───
  const stopped: StopEntry[] = [];
  for (const t of targets) {
    // 跨命名空间：信号到不了。必须如实报告而不是静默忽略——否则命令看起来成功、
    // 服务其实还在跑（这是旧实现最误导的地方）。
    if (!t.localVisible) {
      stopped.push({
        pid: t.pid,
        kind: t.kind,
        result: 'unreachable',
        reason:
          '该实例健康存活，但不在当前进程的 PID 命名空间内（容器/沙箱/远端主机的正常现象）：' +
          '本地信号无法送达。请在启动它的宿主侧执行 kill 或 ki mcp stop。',
      });
      continue;
    }
    if (verifyPid(t.pid) === false) {
      stopped.push({
        pid: t.pid,
        kind: t.kind,
        result: 'skipped',
        reason: 'pid 已被其他进程复用，未发送信号（仅清理陈旧 lock）',
      });
      continue;
    }
    try {
      process.kill(t.pid, 'SIGTERM');
    } catch {
      /* 进程可能刚好退出，交给下面的存活判定 */
    }
    if (await waitPidExit(t.pid, gracefulTimeoutMs, isAlive)) {
      stopped.push({ pid: t.pid, kind: t.kind, result: 'terminated' });
      continue;
    }
    try {
      process.kill(t.pid, 'SIGKILL');
    } catch {
      /* 忽略 */
    }
    const gone = await waitPidExit(t.pid, 1000, isAlive);
    stopped.push({
      pid: t.pid,
      kind: t.kind,
      result: 'killed',
      // SIGKILL 后极端场景（如 D 状态）仍可能短暂存活，如实标注避免报告与锁状态矛盾
      ...(gone ? {} : { reason: '已发送 SIGKILL，但 1s 内未确认退出，lock 暂保留' }),
    });
  }

  // ─── 清理残留 lock（正常退出路径已自清；此处兜底 SIGKILL/陈旧/复用场景） ───
  const cleanedLocks: string[] = [];
  const preservedLocks: string[] = [];
  /** 本次确实停掉的 pid（terminated/killed）；停不掉的不能当陈旧锁删 */
  const reallyStopped = new Set(
    stopped.filter((s) => s.result === 'terminated' || s.result === 'killed').map((s) => s.pid),
  );
  // stdio：遍历所有实例 lock 文件；http：单文件
  const lockPaths = [...listStdioLockFiles(stdioLockDir), ...httpLockPaths];
  /**
   * 单次 healthz 只能证明「opts.host:opts.port 上那个实例」活着，不能代表其它 lock。
   * 早期实现拿这一个 livePid 裁决全部 lock：`ki mcp stop --port 19876` 时，7423 上仍在
   * 服务的实例因「pid 不等于 livePid 且本机不可见」被判成陈旧锁删掉，而下一次 status
   * 就失去了 host/port 回退依据。此处改为**逐 lock 用它自己记录的地址独立探活**。
   */
  const livePidsByAddr = new Map<string, number>();
  /** 该 lock 对应的实例是否仍健康；判断不出（无地址 / 探活失败）时返回 null */
  const probeLockInstance = async (lockPath: string): Promise<number | null> => {
    const addr = readLockAddr(lockPath);
    // lock 里没有 host/port（旧版本写入、或手写/损坏的 lock）：无法独立探活，
    // 回退到主探测结果——仅当 pid 与之相同才采信，不会把别的实例误判成活的。
    if (!addr) return livePid;
    const key = `${addr.host}:${addr.port}`;
    if (livePidsByAddr.has(key)) return livePidsByAddr.get(key)!;
    const info = await probeHealthz(addr.host, addr.port);
    const pid = info?.ok === true && info.name === SERVICE_NAME && typeof info.pid === 'number' ? info.pid : null;
    // 只缓存「探到了」：探不到可能是对方刚重启，逐个重探比缓存 null 更安全
    if (pid !== null) livePidsByAddr.set(key, pid);
    return pid;
  };
  for (const lockPath of lockPaths) {
    if (!fs.existsSync(lockPath)) continue;
    // stdio 从文件名取 pid（内容可能损坏），http 读内容
    const pid =
      stdioLockPidFromPath(lockPath) ?? readLockPid(lockPath);
    // 反向证据优先于存活判定：本机 pidAlive=false 不代表进程已死——跨命名空间时
    // 它只是「本机看不见」。该 lock 记录的地址上仍探到同一个 pid、且本次没能停掉它
    // → 保留 lock，否则 status 会失去 host/port 回退依据。
    const lockLivePid = await probeLockInstance(lockPath);
    if (pid !== null && lockLivePid === pid && !reallyStopped.has(pid)) {
      preservedLocks.push(lockPath);
      continue;
    }
    // pid 已死（含刚被杀掉的）或内容损坏 → 删；仍存活（如校验失败被跳过且真是 ki 进程）→ 保留
    if (pid === null || !isAlive(pid) || (index.has(pid) && verifyPid(pid) === false)) {
      try {
        fs.rmSync(lockPath, { force: true });
        cleanedLocks.push(lockPath);
      } catch {
        /* 忽略 */
      }
    }
  }

  return { stopped, cleanedLocks, preservedLocks };
}
