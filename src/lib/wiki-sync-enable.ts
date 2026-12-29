/**
 * wiki-sync-enable.ts — Wiki 回写「一键开启」与首次全量导出（REQ-20261223-001）
 *
 * 职责：
 *   ├─ 预检 `previewWikiSyncEnable`：算默认目标路径、数据源冲突、只读状态（只读，不产生副作用）
 *   ├─ 开启 `enableWikiSyncForScope`：预检 → withConfigLock 写 `wikiSync` → 建目录（失败 fail-loud）
 *   └─ 导出 `runWikiExportForScope`：脱离请求级配置快照调 `backfillWiki`（幂等，不覆盖已存在文件）
 *
 * ★ 顺序约束：数据源互斥必须在**写配置之前**判 —— `config.ts::parseAndExpand` 加载期会因
 *   「有 datasource.json 且有可用 wikiSync」抛 `CONFIG_FIELD_INVALID` 导致整个配置不可用。
 * ★ 配置写回只认 `setScopeWikiSyncInConfigFile`（保注释 + 原子写 + 刷新缓存 + 自动解只读），
 *   不另写一套 YAML/JSON 写回。
 * ★ 导出必须脱离 `runWithConfigSnapshot` 旧快照：`/api/*` 整请求被快照包住，写入后的
 *   `wikiSync` 在旧快照里看不到；`backfillWiki` 内部的 `loadConfig()` 会误判未配置。
 */
import fs from 'node:fs';
import path from 'node:path';

import {
  getScopeDataDir,
  getScopeWikiSync,
  hasDatasourceRecord,
  loadConfig,
  resolveWikiSinkRootDir,
  scopeReadonlyReason,
  setScopeWikiSyncInConfigFile,
  withoutConfigSnapshot,
  type KiConfig,
} from './config.js';
import { configLockKey, withConfigLock } from './config-lock.js';
import { reject } from './doc-identity.js';
import { DocumentEditError } from './document-editor.js';
import { validateScope } from './scope.js';
import { isViewName } from './scope-view.js';
import { backfillWiki, resolveWikiRootDir } from './wiki-sync.js';
import { checkWikiDatasourceMutex } from './wiki-mutex.js';

export interface WikiSyncEnablePreview {
  ok: true;
  scope: string;
  /** 自动生成的目标目录：`{wikiSink.rootDir 或 dataDir/../ki-wiki}/{scope}` */
  wikiRoot: string;
  /** 是否已显式开启（wikiSync.sourceDir 可用） */
  alreadyEnabled: boolean;
  /** 当前实际可用写回目录（含导入源来源时也会给出） */
  writableDir: string | null;
  writableFrom: 'source' | 'wiki-sync' | null;
  /** 该 scope 是否已登记数据源（与 wiki 回写互斥） */
  hasDatasource: boolean;
  /** 当前只读状态与原因（开启会移除 scopeReadonly 名单条目） */
  readonly: boolean;
  readonlyReason: 'datasource' | 'manual' | null;
  /** 前端是否应展示可点的一键开启入口（未开启且无数据源冲突） */
  canEnable: boolean;
  /** 不可开启的原因（canEnable=false 时给 hover 文案用） */
  reason?: string;
}

/** 默认目标目录：`{resolveWikiSinkRootDir(config)}/{scope}`（绝对路径） */
export function defaultWikiRootForScope(config: KiConfig, scope: string): string {
  return path.resolve(resolveWikiSinkRootDir(config), scope);
}

/** 目录是否落在 scope 的 KB 数据目录内（与 sink-scope 同一护栏：不能把 wiki 写进 KB 目录） */
function isInsideKbDir(config: KiConfig, scope: string, dir: string): boolean {
  const kbDir = path.resolve(getScopeDataDir(config, scope));
  const rel = path.relative(kbDir, path.resolve(dir));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function normalizeScopeInput(raw: unknown): string {
  const scope = String(raw ?? '').trim();
  if (!scope) reject(400, 'BAD_SCOPE', '缺少 scope');
  try {
    validateScope(scope);
  } catch (err) {
    reject(400, 'BAD_SCOPE', (err as Error).message);
  }
  return scope;
}

/**
 * 预检（只读）：给弹窗/入口用的全部事实。
 * 不检查视图名（由 HTTP 层 `rejectIfScopeView` 统一给 400 VIEW_NOT_WRITABLE）。
 */
export function previewWikiSyncEnable(scopeRaw: unknown, config?: KiConfig): WikiSyncEnablePreview {
  const scope = normalizeScopeInput(scopeRaw);
  const cfg = config ?? loadConfig();
  if (isViewName(cfg, scope)) {
    reject(400, 'VIEW_NOT_WRITABLE', `「${scope}」是一个视图，不是知识库：请切换到单个知识库后再开启 Wiki 回写`);
  }
  const wikiRoot = defaultWikiRootForScope(cfg, scope);
  // 绕开请求级快照：开启后任务/重试场景需要读到磁盘最新配置（与 enable/export 同口径）
  const root = withoutConfigSnapshot(() => resolveWikiRootDir(scope));
  const wikiSync = getScopeWikiSync(cfg, scope);
  const alreadyEnabled = wikiSync?.enabled !== false && Boolean(wikiSync?.sourceDir) && root.from === 'wiki-sync';
  const hasDatasource = hasDatasourceRecord(cfg, scope);
  const readonlyReason = scopeReadonlyReason(cfg, scope);
  const mutex = checkWikiDatasourceMutex(scope, cfg, 'datasource-first');
  const insideKb = isInsideKbDir(cfg, scope, wikiRoot);

  let canEnable = true;
  let reason: string | undefined;
  if (alreadyEnabled) {
    canEnable = false;
    reason = '已开启 Wiki 回写';
  } else if (hasDatasource || mutex) {
    canEnable = false;
    reason = mutex?.message ?? '该知识库已配置数据源，与 Wiki 回写互斥：请先删除数据源后再开启';
  } else if (insideKb) {
    canEnable = false;
    reason = `默认目标目录位于知识库数据目录内（${wikiRoot}）：请调整 wikiSink.rootDir 后再开启`;
  }

  return {
    ok: true,
    scope,
    wikiRoot,
    alreadyEnabled,
    writableDir: root.dir,
    writableFrom: root.from,
    hasDatasource,
    readonly: readonlyReason !== null,
    readonlyReason,
    canEnable,
    ...(reason ? { reason } : {}),
  };
}

export interface WikiSyncEnableResult {
  ok: true;
  scope: string;
  wikiRoot: string;
  configPath: string;
  /** false = 此前已开启（幂等，未改配置） */
  changed: boolean;
  readonlyUnlocked: boolean;
}

/**
 * 开启 Wiki 回写：预检 → 配置锁内重读最新配置并再预检 → 建目标目录 → 写 `scopes.<scope>.wikiSync`。
 *
 * 顺序刻意是「先建目录、后写配置」：建目录失败时配置保持未开启（可重试），避免出现
 * 「配置已写入并解除只读、但目录不存在，再点一键开启又被 alreadyEnabled 短路」的半成品状态。
 * 幂等：已开启（可用 wikiSync）时直接返回 changed:false，不改配置。
 * 失败一律抛 `DocumentEditError`（HTTP 层按 status/code 透传）。
 */
export async function enableWikiSyncForScope(scopeRaw: unknown): Promise<WikiSyncEnableResult> {
  const scope = normalizeScopeInput(scopeRaw);
  const beforeConfig = withoutConfigSnapshot(() => loadConfig());
  const preview = previewWikiSyncEnable(scope, beforeConfig);
  if (preview.alreadyEnabled) {
    return {
      ok: true,
      scope,
      wikiRoot: preview.writableDir ?? preview.wikiRoot,
      configPath: beforeConfig._configPath ?? '',
      changed: false,
      readonlyUnlocked: false,
    };
  }
  if (preview.hasDatasource) {
    reject(409, 'WIKI_SYNC_DATASOURCE_CONFLICT',
      '该知识库已配置数据源，与 Wiki 回写互斥：请先删除数据源后再开启');
  }
  if (!preview.canEnable) {
    reject(409, 'WIKI_SYNC_CANNOT_ENABLE', preview.reason ?? '当前不可开启 Wiki 回写');
  }

  return withConfigLock(configLockKey(beforeConfig._configPath), async () => {
    /*
     * 锁内用磁盘最新配置重跑一次预检（等锁期间可能刚登记数据源 / 改了 wikiSink.rootDir）：
     * 不能沿用锁外快照，否则会写出一个与最新配置冲突的 wikiSync。
     */
    const fresh = withoutConfigSnapshot(() => loadConfig());
    const freshPreview = withoutConfigSnapshot(() => previewWikiSyncEnable(scope, fresh));
    if (freshPreview.alreadyEnabled) {
      return {
        ok: true,
        scope,
        wikiRoot: freshPreview.writableDir ?? freshPreview.wikiRoot,
        configPath: fresh._configPath ?? '',
        changed: false,
        readonlyUnlocked: false,
      };
    }
    if (freshPreview.hasDatasource) {
      reject(409, 'WIKI_SYNC_DATASOURCE_CONFLICT',
        '该知识库已配置数据源，与 Wiki 回写互斥：请先删除数据源后再开启');
    }
    if (!freshPreview.canEnable) {
      reject(409, 'WIKI_SYNC_CANNOT_ENABLE', freshPreview.reason ?? '当前不可开启 Wiki 回写');
    }
    const targetRoot = freshPreview.wikiRoot;

    /*
     * 先建目录、后写配置：建目录失败时配置保持未开启（可重试），避免「配置已写入并解除只读、
     * 但目录不存在，再点一键开启又被 alreadyEnabled 短路」的半成品状态。
     * 目录已存在的空目录无害；写配置失败最多留一个空目录。
     */
    try {
      fs.mkdirSync(targetRoot, { recursive: true });
    } catch (err) {
      reject(500, 'WIKI_ROOT_CREATE_FAILED', `创建 wiki 目标目录失败：${(err as Error).message}`);
    }
    const result = withoutConfigSnapshot(() => setScopeWikiSyncInConfigFile(scope, {
      enabled: true,
      sourceDir: targetRoot,
      autoBackfill: true,
    }));
    if (!result.ok) {
      if (result.code === 'ADD_DATASOURCE_CONFLICT') {
        reject(409, 'WIKI_SYNC_DATASOURCE_CONFLICT', result.error);
      }
      reject(
        result.code === 'NO_CONFIG_FILE' ? 409 : 500,
        result.code === 'NO_CONFIG_FILE' ? 'NO_CONFIG_FILE' : 'WIKI_SYNC_WRITE_FAILED',
        result.error,
      );
    }
    return {
      ok: true,
      scope,
      wikiRoot: targetRoot,
      configPath: result.configPath,
      changed: result.changed,
      readonlyUnlocked: result.unlockedReadonly === true,
    };
  });
}

/** 校验可导出：必须已开启可用 wikiSync（供重试导出入口用） */
export function assertWikiExportReady(scopeRaw: unknown): { scope: string; wikiRoot: string } {
  const scope = normalizeScopeInput(scopeRaw);
  const cfg = withoutConfigSnapshot(() => loadConfig());
  if (isViewName(cfg, scope)) {
    reject(400, 'VIEW_NOT_WRITABLE', `「${scope}」是一个视图，不是知识库：无法导出 Wiki 回写`);
  }
  const root = withoutConfigSnapshot(() => resolveWikiRootDir(scope));
  if (!root.dir) {
    reject(409, 'WIKI_NOT_CONFIGURED',
      '该知识库未开启 wiki 回写（未配置 wikiSync.sourceDir，或 wikiSync.enabled=false）：请先一键开启');
  }
  return { scope, wikiRoot: root.dir };
}

export interface WikiExportStats {
  total: number;
  written: number;
  /** 目标已存在而跳过（幂等：不覆盖） */
  existed: number;
  /** 无 local KB 正文 */
  empty: number;
  /** 非法 relation / 写盘失败 */
  skipped: number;
  failed: number;
  /** 事件包导出失败时的非致命告警（文档导出已完成） */
  eventExportWarning?: string;
}

/**
 * 首次/重试全量导出：复用 `backfillWiki` 幂等语义（已存在文件不覆盖，不使用 force）。
 * 用 `withoutConfigSnapshot` 包住，确保读的是写入后的最新 wikiSync 配置。
 */
export function runWikiExportForScope(
  scope: string,
  onProgress?: (done: number, total: number) => void,
): { ok: boolean; stats: WikiExportStats; error?: string; targetDir?: string } {
  return withoutConfigSnapshot(() => {
    const r = backfillWiki(scope, {
      ...(onProgress ? { onProgress } : {}),
    });
    const stats: WikiExportStats = {
      total: r.stats.total,
      written: r.stats.written,
      existed: r.stats.existed,
      empty: r.stats.empty,
      skipped: r.stats.skipped,
      failed: r.stats.failed ?? 0,
      ...(r.eventExportWarning ? { eventExportWarning: r.eventExportWarning } : {}),
    };
    if (!r.ok) return { ok: false, stats, error: r.error };
    return { ok: true, stats, ...(r.targetDir ? { targetDir: r.targetDir } : {}) };
  });
}

/** 把 DocumentEditError 归一给 HTTP 层复用（这里导出类型方便 handler 判断） */
export { DocumentEditError };
