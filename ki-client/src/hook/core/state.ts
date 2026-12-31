/**
 * 通用会话状态、欠账标记文件与文件锁（按传入的 stateDir 隔离；由上层按 agent 分目录传入）。
 *
 * 并发安全设计：
 * - 欠账唯一真源是原子落盘的 `<state>.debt` 标记文件（内含唯一 token），**写入不依赖拿到文件锁**；
 *   因此即使其它进程持锁，PreCompact 也不会因等锁超时而丢欠账。
 * - 文件锁仅在极短的本地文件读写临界区持有（调用方严禁在锁内做网络 I/O）；
 * - 锁文件含属主 token，释放前比对 token，绝不删除他人重建的锁；
 * - LRU 清理绝不删除仍带未消费欠账标记（`.json.debt`）的会话记录。
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

import {
  assertPathInside,
  ensurePrivateDir,
  readJsonFile,
  sessionStateFileName,
  writeJsonAtomic,
  writeTextAtomic,
} from './paths.js';

export interface HookLastRunInfo {
  at: string;
  stage: string;
  outcome: string;
  scope?: string;
  bytes?: number;
  durationMs?: number;
  errorCode?: string;
  detail?: string;
}

/** 未配对提问候选（无原生提问 ID 的宿主用） */
export interface TurnPair {
  turnId: string;
  nativeId?: string;
  promptHash?: string;
  steer?: boolean;
  at: number;
}

export interface HookSessionState {
  profileStale: boolean;
  lastStartupAt: number;
  /** 在途 startup 拉取的开始时间戳（跨进程去重占位；完成后由属主清除，超时由 inflightStaleMs 兜底过期） */
  startupInflightAt?: number;
  lastRun?: HookLastRunInfo;
  delivery?: {
    scope: string;
    binding: string;
    epoch: string;
    hashes: string[];
    latest?: string;
    receipt?: { requestId: string; keys: string[] };
    /** 已协商 v2 投递（服务端 /open/v1/context 声明 sessionDelivery=2） */
    version?: 2;
    /** 服务端 /open/v1/context 声明支持的会话记忆宿主列表（独立协商字段） */
    hosts?: string[];
    /** 封存后待确认回执：凭据 + 实际选入键（随下一次任意请求带上幂等确认） */
    receipts?: { credential: string; keys: string[] }[];
    /** 服务端提示：存在未结场景判断或可领取就绪批次（PreToolUse 本地短路依据） */
    pending?: boolean;
    /** 已发起过 Stop 续跑的主轮次（同一轮不再续跑） */
    continued?: { turnId: string; at: number }[];
    /** Stop 续跑合成提示：不算用户输入，不触发新场景/检索/整理 */
    continuation?: { turnId?: string; textHash: string; at: number };
    /** 用户最近中断的轮次（不参与 Stop 续跑） */
    interrupted?: { turnId?: string; at: number };
  };
  /** 宿主自管未配对回合候选（公共引擎锁内维护） */
  turnPairs?: TurnPair[];
}

const MAX_STATE_FILES = 200;
const LOCK_STALE_MS = 15_000;
const DEBT_MARKER_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function acquireLock(lockPath: string, waitMs: number): Promise<string | null> {
  const token = `${process.pid}-${crypto.randomBytes(6).toString('hex')}`;
  const deadline = Date.now() + Math.max(0, waitMs);
  for (;;) {
    try {
      fs.writeFileSync(lockPath, token, { flag: 'wx', mode: 0o600 });
      return token;
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'EEXIST') return null;
      try {
        const st = fs.statSync(lockPath);
        if (Date.now() - st.mtimeMs > LOCK_STALE_MS) {
          fs.unlinkSync(lockPath);
          continue;
        }
      } catch {
        // 竞争失败则重试
      }
      if (Date.now() >= deadline) return null;
      await sleep(25);
    }
  }
}

function releaseLock(lockPath: string, token: string): void {
  try {
    if (fs.readFileSync(lockPath, 'utf8') === token) fs.unlinkSync(lockPath);
  } catch {
    // 锁已不存在或已被替换，不删他人锁
  }
}

function pruneOldStateFiles(stateDir: string): void {
  try {
    const entries = fs.readdirSync(stateDir);
    const nowMs = Date.now();

    // 1) 清理超龄孤儿欠账标记（>30 天未重写；每次写欠账都会原子刷新 mtime，绝不删近期活跃欠账）
    for (const name of entries.filter((n) => n.endsWith('.json.debt'))) {
      const full = path.join(stateDir, name);
      try {
        if (nowMs - fs.statSync(full).mtimeMs > DEBT_MARKER_MAX_AGE_MS) fs.unlinkSync(full);
      } catch {
        // 忽略单个清理失败
      }
    }

    // 2) 展示 JSON 按 mtime LRU 保留 200 条：带未消费欠账标记的会话跳过不删，绝不连带删除欠账标记
    const files = entries
      .filter((name) => name.endsWith('.json') && !name.endsWith('.tmp'))
      .map((name) => {
        const full = path.join(stateDir, name);
        try {
          return { full, mtime: fs.statSync(full).mtimeMs };
        } catch {
          return { full: '', mtime: 0 };
        }
      })
      .filter((item) => item.full)
      .sort((a, b) => b.mtime - a.mtime);
    for (const item of files.slice(MAX_STATE_FILES)) {
      try {
        if (fs.existsSync(`${item.full}.debt`)) continue;
        fs.unlinkSync(item.full);
      } catch {
        // 忽略单个清理失败
      }
    }
  } catch {
    // 清理失败不影响主流程
  }
}

function stateFilePath(stateDir: string, sessionId: unknown): string | null {
  const fileName = sessionStateFileName(sessionId);
  if (!fileName) return null;
  return assertPathInside(stateDir, path.join(stateDir, fileName));
}

function debtMarkerPath(stateDir: string, sessionId: unknown): string | null {
  const p = stateFilePath(stateDir, sessionId);
  return p ? `${p}.debt` : null;
}

export function readDebtToken(stateDir: string, sessionId: unknown): string | null {
  const marker = debtMarkerPath(stateDir, sessionId);
  if (!marker) return null;
  try {
    const text = fs.readFileSync(marker, 'utf8').trim();
    return text || 'legacy';
  } catch {
    return null;
  }
}

export function writeDebtMarkerToken(stateDir: string, sessionId: unknown, token: string): boolean {
  const marker = debtMarkerPath(stateDir, sessionId);
  if (!marker) return false;
  try {
    writeTextAtomic(marker, token, 0o600);
    return true;
  } catch {
    return false;
  }
}

export function removeDebtMarker(stateDir: string, sessionId: unknown): void {
  const marker = debtMarkerPath(stateDir, sessionId);
  if (!marker) return;
  try {
    fs.unlinkSync(marker);
  } catch {
    // 已不存在则忽略
  }
}

export function peekSessionDebt(stateDir: string, sessionId: unknown): boolean | null {
  const fileName = sessionStateFileName(sessionId);
  if (!fileName) return null;
  return readDebtToken(stateDir, sessionId) !== null;
}

/**
 * 写入欠账标记：优先在短锁内同步更新展示用 JSON，拿不到锁时直接原子写标记文件兜底——
 * 无论如何欠账标记一定落盘，绝不因锁超时丢弃（PreCompact 场景安全）。
 */
export async function markSessionDebt(
  stateDir: string,
  sessionId: unknown,
  lastRun: HookLastRunInfo,
  options?: { nowMs?: number },
): Promise<boolean> {
  const nowMs = options?.nowMs ?? Date.now();
  const token = `${nowMs}-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
  const directFallback = () => writeDebtMarkerToken(stateDir, sessionId, token);
  if (sessionStateFileName(sessionId) === null) return directFallback();

  try {
    const res = await withSessionState(stateDir, sessionId, async (current) => {
      writeDebtMarkerToken(stateDir, sessionId, token);
      return {
        next: { ...current, profileStale: true, lastRun },
        value: true,
      };
    }, { waitMs: 600 });
    if (res.locked) return true;
  } catch {
    // 落到无锁原子兜底
  }
  return directFallback();
}

export interface SessionLockOutcome<T> {
  locked: boolean;
  value?: T;
}

export async function withSessionState<T>(
  stateDir: string,
  sessionId: unknown,
  fn: (current: HookSessionState) => Promise<{ next: HookSessionState; value: T }>,
  options?: { waitMs?: number },
): Promise<SessionLockOutcome<T>> {
  const statePath = stateFilePath(stateDir, sessionId);
  if (!statePath) return { locked: false };
  ensurePrivateDir(stateDir);
  const lockPath = `${statePath}.lock`;
  const token = await acquireLock(lockPath, options?.waitMs ?? 800);
  if (!token) return { locked: false };

  try {
    const stored = readJsonFile<Partial<HookSessionState>>(statePath);
    const current: HookSessionState = {
      profileStale: readDebtToken(stateDir, sessionId) !== null,
      lastStartupAt: typeof stored?.lastStartupAt === 'number' ? stored.lastStartupAt : 0,
      ...(typeof stored?.startupInflightAt === 'number' ? { startupInflightAt: stored.startupInflightAt } : {}),
      ...(stored?.delivery ? { delivery: stored.delivery } : {}),
      ...(stored?.lastRun && typeof stored.lastRun === 'object' ? { lastRun: stored.lastRun } : {}),
      ...(Array.isArray(stored?.turnPairs) ? { turnPairs: stored.turnPairs } : {}),
    };
    const { next, value } = await fn(current);
    writeJsonAtomic(statePath, next);
    pruneOldStateFiles(stateDir);
    return { locked: true, value };
  } finally {
    releaseLock(lockPath, token);
  }
}

export function listRecentHookRuns(stateDir: string): Array<HookLastRunInfo & { sessionKey: string }> {
  try {
    const files = fs.readdirSync(stateDir).filter((f) => f.endsWith('.json') && !f.endsWith('.tmp'));
    const items: Array<HookLastRunInfo & { sessionKey: string }> = [];
    for (const f of files) {
      const data = readJsonFile<HookSessionState>(path.join(stateDir, f));
      if (data?.lastRun) items.push({ ...data.lastRun, sessionKey: f.replace(/\.json$/, '') });
    }
    return items.sort((a, b) => (b.at || '').localeCompare(a.at || '')).slice(0, 10);
  } catch {
    return [];
  }
}
