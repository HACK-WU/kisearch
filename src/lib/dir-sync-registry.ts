/**
 * dir-sync-registry.ts —— 「AI 资源」目录同步台账（2026-12-14 · 切片 5 · 决策 D1）
 *
 * ═══ 为什么不是 datasource ═══
 * `datasource.json` 是「**一个库 = 一个仓库**，同步 = 拉取**并导入知识库**」。
 * 切片 5 要的是「多个目录、只快进、不导入」，两个语义装不进同一份记录；
 * 硬改会把现有定时导入（含映射、conflictMode、seenRels）一起拖下水。
 *
 * 所以这张台账只存**计划与结果**：
 *   `{ dataDir }/dir-sync.json` → `scope → realRoot → { dir, schedule, lastSync }`
 * 不含正文、不含知识库索引，删掉它只是"忘了定时设置"，不会损坏知识库。
 *
 * ═══ 复用（不重造）═══
 * · 计划形状与校验：`DataSourceSchedule` + `validateScheduleInput`（同一个弹窗、同一套错误码）；
 * · 到期计算：`computeNextRun`（周期锚点、once/daily 口径与数据源完全一致）；
 * · 快进：`git-sync.ts`（只 fetch + ff-only）。
 *
 * ═══ 失败方向 ═══
 * 台账文件损坏 → **当作空台账并给 warning**（定时任务不该因一个坏文件整体停摆），
 * 但不得静默覆盖：写入前先备份坏文件为 `dir-sync.json.corrupt-{ts}`。
 */

import fs from 'node:fs';
import path from 'node:path';

import { getKiDir } from './config.js';
import {
  computeNextRun,
  normalizeDataSourceSchedule,
  validateScheduleInput,
  type NextRunResult,
} from './datasource-schedule.js';
import type { DataSourceSchedule } from './datasource-types.js';
import type { KiConfig } from './config.js';
import { isGitDir } from './git-sync.js';

export const DIR_SYNC_REGISTRY_FILE = 'dir-sync.json';

/** 单个 scope 的同步目录上限（再多应拆库；也防台账无限膨胀） */
export const DIR_SYNC_MAX_ENTRIES_PER_SCOPE = 20;

export interface DirSyncLastResult {
  at: number;
  outcome: 'succeeded' | 'failed' | 'skipped';
  before?: string | null;
  after?: string | null;
  advanced?: number;
  code?: string;
  error?: string;
}

export interface DirSyncEntry {
  scope: string;
  /** 用户配置的目录（可能是仓库子目录） */
  dir: string;
  /** 真实仓库根（去重 / 拉取目标） */
  realRoot: string;
  schedule: DataSourceSchedule;
  lastSync?: DirSyncLastResult;
}

interface StoredEntry {
  dir: string;
  schedule: DataSourceSchedule;
  lastSync?: DirSyncLastResult;
}

interface StoredRegistry {
  version: 1;
  entries: Record<string, Record<string, StoredEntry>>;
}

export interface ReadDirSyncRegistryResult {
  entries: DirSyncEntry[];
  /** 非 null = 文件损坏并已回退空台账（已备份原文件） */
  warning: string | null;
}

export class DirSyncError extends Error {
  constructor(public readonly code: string, message: string) {
    super(message);
    this.name = 'DirSyncError';
  }
}

function registryPath(kiDir: string): string {
  return path.join(kiDir, DIR_SYNC_REGISTRY_FILE);
}

function emptyRegistry(): StoredRegistry {
  return { version: 1, entries: {} };
}

function normalizeStored(raw: unknown): StoredRegistry {
  const out = emptyRegistry();
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return out;
  const entries = (raw as { entries?: unknown }).entries;
  if (entries === null || typeof entries !== 'object' || Array.isArray(entries)) return out;
  for (const [scope, byRoot] of Object.entries(entries as Record<string, unknown>)) {
    if (!scope.trim() || byRoot === null || typeof byRoot !== 'object' || Array.isArray(byRoot)) continue;
    for (const [realRoot, value] of Object.entries(byRoot as Record<string, unknown>)) {
      if (!realRoot || value === null || typeof value !== 'object' || Array.isArray(value)) continue;
      const rec = value as Record<string, unknown>;
      if (typeof rec.dir !== 'string' || !rec.dir.trim()) continue;
      out.entries[scope] ??= {};
      // lastSync 来自磁盘：只认带数字 `at` 的对象（手改坏的值会让到期计算拿到字符串）
      const last = rec.lastSync as Record<string, unknown> | null | undefined;
      const lastSync = last && typeof last === 'object' && typeof last.at === 'number'
        ? (last as unknown as DirSyncLastResult)
        : undefined;
      out.entries[scope]![realRoot] = {
        dir: rec.dir,
        schedule: normalizeDataSourceSchedule(rec.schedule),
        ...(lastSync ? { lastSync } : {}),
      };
    }
  }
  return out;
}

function readStored(kiDir: string): { registry: StoredRegistry; warning: string | null } {
  const file = registryPath(kiDir);
  if (!fs.existsSync(file)) return { registry: emptyRegistry(), warning: null };
  try {
    return { registry: normalizeStored(JSON.parse(fs.readFileSync(file, 'utf-8'))), warning: null };
  } catch (err) {
    // 备份坏文件再回空：直接覆盖会让用户彻底失去"曾经配过什么"的线索
    try {
      fs.copyFileSync(file, `${file}.corrupt-${Date.now()}`);
    } catch { /* 备份失败也不阻断 */ }
    return {
      registry: emptyRegistry(),
      warning: `${DIR_SYNC_REGISTRY_FILE} 损坏（${(err as Error).message}），已按空台账处理并备份原文件`,
    };
  }
}

function writeStored(kiDir: string, registry: StoredRegistry): void {
  fs.mkdirSync(kiDir, { recursive: true });
  const file = registryPath(kiDir);
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmp, JSON.stringify(registry, null, 2), { encoding: 'utf-8', mode: 0o600 });
  fs.renameSync(tmp, file);
}

function flatten(registry: StoredRegistry): DirSyncEntry[] {
  const out: DirSyncEntry[] = [];
  for (const [scope, byRoot] of Object.entries(registry.entries)) {
    for (const [realRoot, rec] of Object.entries(byRoot)) {
      out.push({
        scope,
        dir: rec.dir,
        realRoot,
        schedule: rec.schedule,
        ...(rec.lastSync ? { lastSync: rec.lastSync } : {}),
      });
    }
  }
  return out;
}

/** 读全量台账（供列表 / 调度候选） */
export function readDirSyncRegistry(opts?: { kiDir?: string }): ReadDirSyncRegistryResult {
  const { registry, warning } = readStored(opts?.kiDir ?? getKiDir());
  return { entries: flatten(registry), warning };
}

/** 单个目录的条目（按真实仓库根匹配：同一仓库的子目录共用一条计划） */
export function findDirSyncEntry(
  scope: string,
  dir: string,
  opts?: { kiDir?: string },
): DirSyncEntry | null {
  let realRoot: string;
  try {
    realRoot = fs.realpathSync(dir);
  } catch {
    realRoot = path.resolve(dir);
  }
  const { entries } = readDirSyncRegistry(opts);
  return entries.find((e) => e.scope === scope && e.realRoot === realRoot) ?? null;
}

export interface SaveDirSyncInput {
  scope: string;
  dir: string;
  /** 与数据源弹窗同一形状（`validateScheduleInput` 校验） */
  schedule: unknown;
  /** 乐观锁：缺省不校验（兼容首存） */
  baseRevision?: number;
}

/**
 * 保存/更新一个目录的同步计划。
 *
 * 只接受 **git 目录**：普通目录连入口都不显示，后端再拦一次（护栏 #4）——
 * 别让"计划保存成功但永远不会触发"成为可观测的假承诺。
 */
export function saveDirSyncEntry(
  config: KiConfig,
  input: SaveDirSyncInput,
  opts?: { kiDir?: string; now?: number },
): DirSyncEntry {
  const scope = input.scope.trim();
  const dir = input.dir.trim();
  if (!scope) throw new DirSyncError('SCOPE_REQUIRED', '缺少 scope');
  if (!dir) throw new DirSyncError('DIR_REQUIRED', '缺少目录');
  if (!path.isAbsolute(dir)) throw new DirSyncError('DIR_NOT_ABSOLUTE', '目录必须是绝对路径');
  if (!fs.existsSync(dir)) throw new DirSyncError('DIR_UNREADABLE', `目录不存在：${dir}`);
  if (!isGitDir(dir)) {
    throw new DirSyncError('NOT_GIT', '只有 git 目录支持定时同步（普通目录不显示同步入口）');
  }

  const realRoot = fs.realpathSync(dir);
  const validated = validateScheduleInput(input.schedule);
  if (!validated.ok) {
    throw new DirSyncError(validated.code, validated.message);
  }

  const kiDir = opts?.kiDir ?? getKiDir();
  const { registry } = readStored(kiDir);
  const scopeEntries = registry.entries[scope] ?? {};
  const prev = scopeEntries[realRoot];
  if (input.baseRevision !== undefined && prev && prev.schedule.revision !== input.baseRevision) {
    throw new DirSyncError('SCHEDULE_CONFLICT', '同步计划已被其他页面修改，请刷新后重试');
  }
  if (!prev && Object.keys(scopeEntries).length >= DIR_SYNC_MAX_ENTRIES_PER_SCOPE) {
    throw new DirSyncError(
      'DIR_SYNC_LIMIT',
      `每个库最多 ${DIR_SYNC_MAX_ENTRIES_PER_SCOPE} 个定时同步目录`,
    );
  }

  const schedule = normalizeDataSourceSchedule({
    ...validated.value,
    revision: (prev?.schedule.revision ?? 0) + 1,
  });
  // 关闭 → 开启时写启用锚点（与数据源同一口径：周期模式没有锚点会立即到期）
  const enabledAt = schedule.enabled
    ? (prev?.schedule.enabled === false || !prev ? (opts?.now ?? Date.now()) : prev.schedule.enabledAt)
    : null;
  schedule.enabledAt = enabledAt;

  scopeEntries[realRoot] = {
    dir,
    schedule,
    ...(prev?.lastSync ? { lastSync: prev.lastSync } : {}),
  };
  registry.entries[scope] = scopeEntries;
  writeStored(kiDir, registry);

  return {
    scope,
    dir,
    realRoot,
    schedule,
    ...(prev?.lastSync ? { lastSync: prev.lastSync } : {}),
  };
}

/** 删掉一个目录的同步计划（不影响目录本身，也不影响知识库） */
export function removeDirSyncEntry(
  scope: string,
  dir: string,
  opts?: { kiDir?: string },
): boolean {
  const realRoot = (() => {
    try {
      return fs.realpathSync(dir);
    } catch {
      return path.resolve(dir);
    }
  })();
  const kiDir = opts?.kiDir ?? getKiDir();
  const { registry } = readStored(kiDir);
  const scopeEntries = registry.entries[scope];
  if (!scopeEntries || !scopeEntries[realRoot]) return false;
  delete scopeEntries[realRoot];
  if (Object.keys(scopeEntries).length === 0) delete registry.entries[scope];
  writeStored(kiDir, registry);
  return true;
}

/** 记录一次同步结果（调度器 / 手动同步都写这一处，列表据此显示"上次同步"） */
export function recordDirSyncResult(
  scope: string,
  dir: string,
  result: DirSyncLastResult,
  opts?: { kiDir?: string },
): void {
  const realRoot = (() => {
    try {
      return fs.realpathSync(dir);
    } catch {
      return path.resolve(dir);
    }
  })();
  const kiDir = opts?.kiDir ?? getKiDir();
  const { registry } = readStored(kiDir);
  const entry = registry.entries[scope]?.[realRoot];
  if (!entry) return; // 计划已被删除：结果无处可挂，直接丢弃（不复活条目）
  entry.lastSync = result;
  writeStored(kiDir, registry);
}

/**
 * 列出"现在该跑"的计划（调度器每 tick 用）。
 *
 * `computeNextRun` 的口径与数据源一致：周期模式以 `lastSync.at || enabledAt` 为锚点，
 * 指定时间模式按 `at` + repeat 推导。跳过（skipped）也记 lastSync.at，避免每 tick 重复触发。
 */
export function listDueDirSync(
  opts?: { kiDir?: string; now?: number },
): Array<{ entry: DirSyncEntry; next: NextRunResult }> {
  const now = opts?.now ?? Date.now();
  const { entries } = readDirSyncRegistry(opts);
  const due: Array<{ entry: DirSyncEntry; next: NextRunResult }> = [];
  for (const entry of entries) {
    const next = computeNextRun({ schedule: entry.schedule, lastSyncAt: entry.lastSync?.at ?? null, now });
    if (next.due) due.push({ entry, next });
  }
  return due;
}

/** 下一次到期（调度器 arm 用；无计划 → null） */
export function nextDirSyncRun(opts?: { kiDir?: string; now?: number }): { entry: DirSyncEntry; at: number } | null {
  const now = opts?.now ?? Date.now();
  const { entries } = readDirSyncRegistry(opts);
  let best: { entry: DirSyncEntry; at: number } | null = null;
  for (const entry of entries) {
    const next = computeNextRun({ schedule: entry.schedule, lastSyncAt: entry.lastSync?.at ?? null, now });
    if (next.nextRunAt === null) continue;
    if (best === null || next.nextRunAt < best.at) best = { entry, at: next.nextRunAt };
  }
  return best;
}
