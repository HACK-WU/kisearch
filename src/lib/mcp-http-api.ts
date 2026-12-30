/**
 * mcp-http-api.ts —— 方案 A：扩展 mcp-http 的 /api/* 路由
 *
 * 为可视化前端补齐 MCP 缺失能力（REQ-20260806-003，S-02/S-03）：
 *   GET  /api/health                ki doctor 健康报告（runHealthCheck）
 *   GET  /api/search-config          语义检索默认 timeout（仅非敏感配置）
 *   GET  /api/doc/list              Group 路径 + 文档列表（支持 q 名称 / 路径模糊搜索）
 *   POST /api/import/upload         上传文件落盘受控目录（~/.ki/import-uploads/<uploadId>/）
 *   POST /api/import/run            触发导入（幂等追加，异步 job）
 *   GET  /api/import/status         轮询导入进度/结果
 *   POST /api/import/cancel         请求在当前批次完成后取消导入
 *   POST /api/restore/run           提交 restore/rebuild-vector 长任务
 *   GET  /api/restore/status        轮询 restore/rebuild 进度/结果
 *   POST /api/restore/cancel        请求在当前 restore/rebuild 批次完成后取消
 *
 * 设计要点：
 *   - 延迟加载（mcp-http.ts 动态 import），避免初始化拉重依赖
 *   - 上传仅接受文件内容，不接受服务器路径（受控目录防路径注入）
 *   - 导入通过 daemon 进程内的 OperationCoordinator 调度后调 handleDirectImport
 *   - job 状态内存 Map，服务重启即清空（低频操作可接受）
 */

import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getKiDir, getScopeImportConfig, loadConfig, resolveScope, runWithConfigSnapshot, type KiConfig } from './config.js';
import { readDirAgents, writeDirAgents } from './dir-agents.js';
import { describeDirSync, runDirBranchSwitch, runDirSync } from './dir-sync-runner.js';
import {
  DirSyncError,
  removeDirSyncEntry,
  saveDirSyncEntry,
} from './dir-sync-registry.js';
import { refreshDirSyncScheduler } from './dir-sync-scheduler.js';
import {
  DIR_AGENTS_INSTRUCTION_MAX_CHARS,
  dirAgentsGenHttpStatus,
  generateDirAgents,
} from './dir-agents-generate.js';
import { readPromptConfig, resolveSharedResources, resolveSharedTargetDirs } from './chat/prompt-config.js';
import { checkModelConfig, resolveProbeApiKey } from './chat/model-check.js';
import {
  ALL_SCOPES,
  LOCAL_ADMIN_OWNER_ID,
  createOwnedToken,
  deleteToken,
  deleteTokensByOwner,
  listTokens,
  listTokensByOwner,
  resolveScopesArg,
  tokenCreator,
  tokenLabel,
  type TokenAuth,
  type TokenRecord,
} from './mcp-token.js';
import {
  authScopesForPrincipal,
  capabilitiesForPrincipal,
  checkLoginRateLimit,
  isAdminPrincipal,
  clearLoginFailures,
  clearSessionCookie,
  getSessionIdFromRequest,
  recordLoginFailure,
  resolveWebPrincipal,
  serializeSessionCookie,
  taskOperatorForPrincipal,
  type WebPrincipal,
} from './web-auth.js';
import type { TaskOperator, TaskRecord, TaskSource } from './task-registry.js';
import { createSession, deleteSession, deleteUserSessions } from './web-session-store.js';
import {
  UserStoreError,
  createUser,
  deleteUserById,
  findUserById,
  isUserActive,
  listUsers,
  resetUserPassword,
  updateUserById,
  verifyCredentials,
  verifyPassword,
  type UserView,
} from './user-store.js';
import {
  ALL_CAPABILITIES,
  WRITE_CAPABILITIES,
  permissionsForRole,
  withoutWriteCapabilities,
  type Capability,
} from './auth/capabilities.js';
import { matchRoute } from './auth/route-permissions.js';
// 只读 Token 的拒绝错误码（与 /mcp 同码）：唯一事实源在 mcp-tools/tool-access.ts
import { TOKEN_MODEL_FORBIDDEN, TOKEN_READONLY } from './mcp-tools/tool-access.js';
import { handleGovernanceRoutes } from './governance-http.js';
import { handleViewsApi } from './views-api.js';
import { handleSessionMemoryApi } from './session-memory/http.js';
import { readJsonBody as readApiJsonBody } from './http-body.js';
import { runHealthCheck, healthCheckWorstCaseMs } from './health-check.js';
import { getRelationsCachePath, getAssetsDir, getKbDir } from './scope.js';
// 附件寻址的回收站分支（2026-11-23）：回收站条目自带 group 级 assets 副本
import { getTrashRoot, isSafeTrashDirName } from './trash-store.js';
// 读正文 404 的「已删除」判据（2026-11-25）：路径写错与文档被删的原始文案无法区分
import { buildDocTrashHint, findDocInTrash, type DocTrashHit } from './doc-trash-hint.js';
import {
  ASSET_EXTENSIONS,
  DEFAULT_MAX_ASSET_SIZE,
  DEFAULT_MAX_FILE_SIZE_BYTES,
  handleDirectImport,
  collectMarkdownFiles,
  type HandleDirectImportArgs,
  type ImportResult,
} from './import.js';
import { resolveImportExtensions } from './config.js';
import { validateChunkParams } from './chunker.js';
import { preflightImportDuplicates, DEFAULT_PREFLIGHT_MAX_DETAIL } from './import-preflight.js';
// REQ-20261030-001：资源页「向量模型」只读摘要（纯读文件，不发 embedding / zvec 请求）
import { buildEmbeddingSummary } from './embedding-summary.js';
import {
  assertHttpChannelWritable,
  assertNotScopeView,
  isScopeReadonlyError,
  isScopeViewWriteError,
  scopeReadonlyBody,
} from './scope-policy.js';
// S-02/S-03：两级完成口径 —— 整理等待/状态 + A11 就绪判据
import {
  whenIndexMaintenanceIdle,
  getIndexMaintenanceState,
  readIndexReadiness,
  type IndexReadiness,
} from './index-maintenance.js';
import type { ImportConflictMode } from './import-conflict.js';
import { readImportIncompleteStatus, summarizeImportIncomplete, uploadIdFromSourceDir } from './import-retry.js';
// Group 路径校验：preflight 与 run 同口径（debug 2026-10-19 的 R1 行动项）
// isUserAssignableGroup = isSafeGroupPath + 拒收根保留名（用户只能靠"留空"落根）
import { isSafeGroupPath, isUserAssignableGroup, resolveGroupForSource } from './import-path.js';
// 映射归一 / 校验（REQ-20261104-002）：与 datasource 侧同一实现，避免 HTTP 与登记口径分叉
import { mappingsOf, normalizeMappingInput, validateMappings } from './datasource-mappings.js';
// REQ-20261019-001：清理候选（与 import.ts 同源计算，保证「看到的 = 删掉的」）
import { planImportPrune, verifyPruneToken } from './import-prune.js';
import { executeBatchDelete } from '../delete-relation.js';
import { executeDatasourcePrune } from './datasource-prune.js';
// upstream 侧新增「定时同步」（resetScheduleFailures / saveDataSourceSchedule），
// 本地侧新增「移除登记」（removeDataSource / countManagedRepoRefs / purgeManagedCloneDir）—— 两边都要
import { addRemoteDataSource, checkSourceReachable, countManagedRepoRefs, findReusableManagedClone, readDataSource, removeDataSource, resetScheduleFailures, saveDataSourceSchedule, scanDataSources, syncDataSource, toClientPending, updateDataSourceConfig, withManagedCloneLock, type DataSourceConfigPatch, type SyncDataSourceResult } from './datasource.js';
import { checkManagedSubdir, isSafeRelativeSubdir, purgeManagedCloneDir, validateBranchName, validateGitUrl } from './datasource-clone.js';
import { refreshManagedClone } from './datasource-git.js';
import type { DataSourceRecord } from './datasource-types.js';
import { pickActiveDatasourceSync, type DataSourceActiveSync } from './datasource-runtime.js';
import { computeSyncAvailability } from './datasource-policy.js';
import { toScheduleView } from './datasource-schedule.js';
import { datasourceSyncMode, datasourceSyncParams, toDatasourceSyncResultSnapshot } from './datasource-task.js';
import { isDataSourceSchedulerDisabled, refreshDataSourceScheduler } from './datasource-scheduler.js';
import { rebuildScopeVectors, type RebuildVectorOptions, type RebuildVectorResult } from './rebuild-vector.js';
import { restoreSnapshotLocal, type RestoreSnapshotResult } from './restore-snapshot.js';
import { executeTagList, type TagListResult } from '../tag.js';
import { getSharedOperationCoordinator } from './operation-coordinator.js';
// chat 模块（REQ-20260924-001）—— 单行挂载，见下方 if 链末尾
import { handleChatRoutes } from './chat/chat-routes.js';
import { vectorCollectionDimension, vectorCountScope, optimizeVectorIndex } from './vector-client.js';
import { DEFAULT_QUERY_EMBED_TIMEOUT_MS } from './query-timeout.js';
import { isFtsOnlyIndexedRelation } from './scoring.js';
import { getRelationsCacheIdentity, readAllGroupCaches, loadGroupCache, loadPartitionConfig, onScopeRelationsInvalidated } from './group-cache.js';
import { computeDocListHeats, type HeatLevel } from './relation-heat.js';
// 路径检索：检索词归一 + 逻辑路径（group 与 sourcePath 重叠合并）见 doc-path.ts
import { logicalDocPath, matchDocQuery } from './doc-path.js';
// 文档搜索命中附带的治理元数据（可见性 / 所属事件）：事件弹窗与浏览页共用同一份口径
import { resolveVisibilityBatch, resolveVisibilityOfRelation } from './visibility-index.js';
import type { Visibility } from './events/types.js';
import { filterVisibleDocList } from './visibility-filter.js';
import { getEventPath, isEventClosed, readAllEvents } from './events/store.js';
// 筛选（REQ-20261120-001）：解析 + 匹配纯函数（只读 URL ⇒ 视图逐成员生效）
import {
  BadFilterError,
  hasDocTime,
  matchEvent,
  matchHeat,
  matchSince,
  matchTags,
  parseDocFilters,
  sortByRecent,
  type DocFilters,
  type FilterableDoc,
} from './doc-filters.js';
import { DocumentEditError, readDocumentForEdit, saveDocumentEdit } from './document-editor.js';
// 文档移动（REQ-20261112-002）：预检 + 编排 + 回滚，复用 sync / delete 两条已测链路
import { moveDocument } from './doc-move.js';
// 文档删除（2026-11-13）：预检（源文件落点 / 草稿 / 数据源归属）+ 复用 batch-delete 执行
import { deleteDocument, precheckDocDelete } from './doc-delete.js';
// 回写 Wiki（2026-12-07）：把这一篇的 KB 正文覆盖到 wiki 仓库的同名文件（纯单向导出，不动索引）
import { precheckDocWikiWriteback, writebackDocToWiki } from './doc-wiki-writeback.js';
// AI 修复图表源码（2026-12-11）：纯转换端点，不读写 KB；应用仍走 ki_sync_relation（前端调用）
import { diagramFixHttpStatus, fixDiagramSource, normalizeDiagramFixInput } from './doc-fix-diagram.js';
// 正文响应里的 `wiki` 判定（按钮显隐）：纯路径函数，不产生 fs IO
import { resolveWikiDocPath } from './wiki-doc-path.js';
// 读详情（浏览页正文）：noVectorFallback 精确读，使 /api/doc/get 可安全走 read 通道
import { executeGetModuleInfoLocal } from '../get-module-info.js';
import { createTaskReporter, getTaskRecord, listTaskRecords, TASK_TTL_MS, type TaskParamSnapshot, type TaskReporter, type TaskResultSnapshot } from './task-registry.js';
// S-02：任务运行日志读取（与台账独立的 7 天保留期）
import { readTaskLog } from './task-log.js';
// REQ-20261019-004：任务台账的参数快照 / 结果摘要（与 CLI、daemon 同一实现）
import { MAX_SNAPSHOT_CREATED, toParamSnapshot, toResultSnapshot, toWikiExportParamSnapshot, toWikiExportResultSnapshot } from './task-snapshot.js';
import {
  assertWikiExportReady,
  enableWikiSyncForScope,
  previewWikiSyncEnable,
  runWikiExportForScope,
} from './wiki-sync-enable.js';
import { withScopeWriteLock } from './scope-write-lock.js';
import { executeDocBlock } from './mcp-tools/doc-block.js';
import { isViewRequest, resolveScopeTargets } from './scope-view.js';
import { isScopeAccessAllowed } from './scope-access.js';
import { readVectorDimensionSnapshot, refreshVectorDimensionSnapshot } from './vector-dimension-snapshot.js';
import { withTimeoutFallback } from './timeout.js';
// 上传逐条校验的单一实现（与事件参考文档上传共用；放独立模块避免 governance 反向依赖成环）
import { sanitizeFileName, validateUploadFile, type UploadFilePolicy } from './import-upload-policy.js';
// 图集（REQ-20261120-003）：HTTP 层只做鉴权与转发，校验/落盘全在 src/lib/atlas/ 内核
import { AtlasError, atlasCodeName, atlasHttpStatus, readEntry, readStatus, receiveChunk, removePackage, resolveAtlasMap, atlasScopeFor } from './atlas/index.js';
// 图集写接口要判「库存在」，与 CLI 同一判据（store 是底层模块，不会反向依赖本文件）
import { scopeDirExists, ensureScopeDir } from './store.js';

// ─── 常量 ─────────────────────────────────────────────

/** 请求体上限（对齐 mcp-http readJsonBody 的 16MB） */
const MAX_BODY = 16 * 1024 * 1024;
/** /api/doc/list 默认分页上限 */
const DOC_LIST_LIMIT = 500;
/**
 * /api/health 的 embedding 探测预算：单次 4s、不重试。
 * 该模型慢的形态是悬挂而非瞬时抖动，重试几乎不增加成功率，只会顶破请求 deadline。
 */
const HEALTH_PROBE = { timeoutMs: 4_000, retries: 0 };
/**
 * /api/health 整体 deadline：由探测预算推导最坏耗时再加本地检查余量。
 * 必须经 healthCheckWorstCaseMs 派生——写死数值曾让外层 10s < 内层 17s，
 * 一个慢子检查就能把整份健康报告换成一条 400。
 */
const HEALTH_TIMEOUT_MS = healthCheckWorstCaseMs(HEALTH_PROBE.timeoutMs, HEALTH_PROBE.retries) + 3_000;

/**
 * 辅助读超时上限（R8，REQ-20261009-003）：引擎繁忙时应尽快给出"未知/陈旧"，
 * 而不是让请求无限挂住 —— 现场二就是一个挂住的辅助请求把该 scope 的队列槽占死 >10 分钟。
 */
const VECTOR_STATUS_REFRESH_TIMEOUT_MS = 5_000;

/**
 * `/api/tags` 的超时上限（R8 二期，REQ-20261009-003）：tag 列表要打开/扫描 zvec
 * Collection，与 refresh 同属"可失败的辅助读" —— 同值但保持独立常量（口径可各自调整）。
 */
const TAG_LIST_TIMEOUT_MS = 5_000;

/**
 * `/api/tags` 在**视图**下的整体时间预算。
 *
 * 单库是一个 5s 上限；视图要逐成员查（每个成员一次引擎打开），
 * 逐成员各给 5s 时 12 个成员就是 60s —— tag 列表只是刷新筛选下拉的辅助读，
 * 挂这么久会让浏览器放弃、并长期占住该 scope 的队列槽。预算耗尽即停，剩余成员进 skipped。
 */
const VIEW_TAGS_BUDGET_MS = 5_000;

/** 上传根目录：<用户数据根>/import-uploads/（第三方通道复用同根，见 design S-02 D-05） */
export function getUploadsRoot(): string {
  return path.join(getKiDir(), 'import-uploads');
}

const UPLOAD_SCOPE_FILE = '.scope';
const UPLOAD_SESSION_FILE = '.upload-session.json';
const UPLOAD_IDLE_TTL_MS = 24 * 60 * 60 * 1000;
const UPLOAD_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
/**
 * 子集重试（`onlyRelPaths`）的条数上限 —— `/api/import/run` 与 `/api/import/retry-incomplete`
 * **共用同一真相**（2026-10-13 评审：两入口判据不得漂移）。超限 fail-loud：
 * 该数组会整批进入净化/去重，且 `retryFilter.missing` 会全量物化后随 job 结果回传。
 */
const MAX_ONLY_REL_PATHS = 50_000;

export interface UploadSession {
  scope: string;
  updatedAt: number;
  state: 'uploading' | 'importing' | 'done' | 'failed';
  batchCount?: number;
  completedBatches?: number[];
  jobId?: string;
  errors?: { name: string; error: string }[];
  /**
   * run 参数快照（仅存影响后续判定的最小集合）。
   *
   * - REQ-20261019-002：`skipDuplicates` 影响「同一 uploadId 能否幂等复用」；
   *   缺失时视为 `{ skipDuplicates: false }`（兼容升级前的旧 session）。
   * - REQ-20261019-001：`pickMode` / `group` 是 `/api/import/prune` 重算候选的**同源输入**。
   *   `group` 必须在 run 时落盘（设计 S02 N-2）：prune 若取前端表单实时值，用户导入后
   *   改过输入框就会让作用域漂移 → 重算候选偏离 → 恒 409。
   *   `group: ''` 是合法值（= 不带 group 前缀），与「快照里没有该键」语义不同。
   */
  params?: { skipDuplicates?: boolean; pickMode?: 'dir' | 'files' | 'mixed'; group?: string };
}

export function readUploadSession(dir: string): UploadSession | null {
  const file = path.join(dir, UPLOAD_SESSION_FILE);
  if (!fs.existsSync(file)) return null;
  if (!fs.lstatSync(file).isFile()) throw new Error('非法上传任务元数据');
  const value = JSON.parse(fs.readFileSync(file, 'utf8')) as UploadSession;
  if (!value || typeof value.scope !== 'string' || !Number.isFinite(value.updatedAt)) {
    throw new Error('上传任务元数据损坏');
  }
  return value;
}

export function writeUploadSession(dir: string, session: UploadSession): void {
  const file = path.join(dir, UPLOAD_SESSION_FILE);
  const temporary = `${file}.${crypto.randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temporary, JSON.stringify(session), 'utf8');
    fs.renameSync(temporary, file);
  } finally {
    if (fs.existsSync(temporary)) fs.rmSync(temporary, { force: true });
  }
}

const activeUploadRequests = new Map<string, number>();
let uploadCleanupRunning = false;

/** 新上传触发一次惰性清理；先原子移出受控目录，再异步删除，避免阻塞请求。 */
async function cleanupExpiredUploads(): Promise<void> {
  if (uploadCleanupRunning) return;
  uploadCleanupRunning = true;
  try {
    const root = getUploadsRoot();
    const entries = await fs.promises.readdir(root, { withFileTypes: true });
    const now = Date.now();
    for (const entry of entries) {
      if (entry.isDirectory() && /^\.expired-[0-9a-f-]{36}-[0-9a-f-]{36}$/i.test(entry.name)) {
        try { await fs.promises.rm(path.join(root, entry.name), { recursive: true, force: true }); } catch { /* retry later */ }
        continue;
      }
      if (!entry.isDirectory() || !UPLOAD_ID_RE.test(entry.name) || activeUploadRequests.has(entry.name)) continue;
      const dir = path.join(root, entry.name);
      try {
        const scopeFile = path.join(dir, UPLOAD_SCOPE_FILE);
        const scopeStat = fs.lstatSync(scopeFile);
        if (!scopeStat.isFile()) continue;
        const session = readUploadSession(dir);
        // 完成导入后，此目录会登记为 source.dir，后续编辑/同步仍需读取原文件。
        if (session?.jobId) continue;
        const updatedAt = session?.updatedAt ?? scopeStat.mtimeMs;
        if (now - updatedAt < UPLOAD_IDLE_TTL_MS) continue;
        // rename 与状态复核之间无 await；同一进程内的上传/导入无法插入。
        const quarantine = path.join(root, `.expired-${entry.name}-${crypto.randomUUID()}`);
        fs.renameSync(dir, quarantine);
        await fs.promises.rm(quarantine, { recursive: true, force: true });
      } catch {
        // 清理失败不阻断新上传；下次新上传再尝试。
      }
    }
  } catch {
    // 暂存根目录不存在或不可读时不影响上传接口的正常错误处理。
  } finally {
    uploadCleanupRunning = false;
  }
}

export function bindUploadScope(dir: string, scope: string): boolean {
  const scopeFile = path.join(dir, UPLOAD_SCOPE_FILE);
  if (fs.existsSync(scopeFile)) {
    if (!fs.lstatSync(scopeFile).isFile()) return false;
    return fs.readFileSync(scopeFile, 'utf8').trim() === scope;
  }
  fs.writeFileSync(scopeFile, scope, 'utf8');
  return true;
}

// ─── job 管理（内存 Map） ─────────────────────────────

export interface Job {
  id: string;
  scope: string;
  operation: 'import' | 'restore-snapshot' | 'rebuild-vector';
  state: 'running' | 'done' | 'failed' | 'cancelled';
  phase?: 'scan' | 'vectorize' | 'persist' | 'restore' | 'rebuild' | 'indexing' | 'optimized' | 'available';
  progress?: { done: number; total: number };
  result?: ImportResult | RestoreSnapshotResult | RebuildVectorResult | Record<string, unknown>;
  error?: string;
  /**
   * REQ-20261019-002：可判别错误码（如 `ALL_FILES_DUPLICATES` / `IMPORT_BUDGET_EXCEEDED`）。
   * 前端据此把"全部重复"渲染成可纠正提示，而不是失败红态（不得靠文案匹配）。
   */
  errorCode?: string;
  startedAt: number;
  finishedAt?: number;
  cancelRequested: boolean;
  abortController: AbortController;
  taskReporter: TaskReporter;
  /**
   * S-02/S-03（REQ-20261009-003）：两级完成口径（纯新增字段，既有契约不变）。
   *   - `usable`：元数据提交那一刻即 true —— **「可用」不被索引整理推迟**（护栏 2）；
   *   - `indexState`：`indexing` →（`optimized` | `available` | `skipped`），前端在
   *     `indexing` 期间**继续轮询**（`state` 仍在导入结果可用那一刻置 'done'，不改契约）；
   *   - `indexReadiness`：A11 交叉判据（索引实体 ∨ 引擎信号），整理落定后核对。
   */
  usable?: boolean;
  indexState?: 'indexing' | 'optimized' | 'available' | 'skipped';
  indexMaintenance?: { scheduled: boolean; merged: boolean };
  indexMaintenanceDegraded?: { degraded?: string; reason?: string };
  /**
   * 整理**结果未落定**（等待窗口结束时 `last` 属于其他 scope / 本 scope 尚未落定）。
   * ★ 与 `indexMaintenanceDegraded` 区分：后者是"确定失败/超时"，本字段是"不知道"。
   *   前端据此显示「结果未落定」而不是「整理未完成（error）」，也不引导重跑命令。
   */
  indexMaintenanceUnknown?: boolean;
  indexReadiness?: IndexReadiness;
  /**
   * 本 job 还在等 scope 写锁（尚未真正开始执行）。
   *
   * 为什么必须显式标记：`state` 在 createJob 时就是 'running'，排队中的 job 与执行中的
   * job 在响应里长得一模一样；第三方轮询方会把「排队」误判为「卡住」，进而取消或重复提交
   * （design S-02 §3.8 推演问题 3）。只有 `/open/v1/import/status` 读它，Web 端零影响。
   */
  waitingForScopeLock?: boolean;
  /**
   * 事件参考文档上传通道（REQ-20261118-001）：导入结束后自动建引用的结果。
   *
   * 只有 `POST /governance/events/:id/refs/upload` 起的 job 会写该字段（其余 job 恒缺省，
   * 既有消费方零影响）。`failed` 每一条都表示「文档已入库、但没进参考文档」——
   * 前端必须原样展示，静默吞掉会让「上传成功」变成一句假话。
   */
  refsBinding?: {
    added: number;
    /** 已在参考文档里、本次未重复加入的（`group/name` 形式，与 addRefs 的 skipped 同源） */
    skipped: string[];
    /**
     * 因「同 Group 同名已存在」被跳过覆盖的文档（`conflictMode: 'skip'` 的产物）。
     *
     * 这些文档**没有被覆盖**，引用会指向库中已有内容 —— 用户必须看得见，
     * 否则「我上传了新版本却没生效」会变成一个查不出来的谜（R9）。
     */
    skippedConflicts: string[];
    failed: { name: string; error: string }[];
    /**
     * **通过校验、已提交导入**的文件数。
     *
     * 未通过校验的文件不计入（它们同时出现在接口回执的 `rejected` 与本字段的 `failed` 里），
     * 因此 `failed` = 未通过校验 + 导入未落库 + 建引用被拒三种，**不能**用
     * `added + failed.length === expected` 断言；UI 只并列展示这几个数字。
     */
    expected: number;
  };
}

const jobs = new Map<string, Job>();
const MAX_JOBS = 50;
const JOB_TTL_MS = 60 * 60 * 1000; // 1h

/**
 * 按 id 取进程内 job —— **唯一**的任务状态入口。
 *
 * `/api/import/status`、`/open/v1/import/status`、任务台账三者必须看到同一个 job，
 * 所以第三方通道不得另建 Map，只能经此函数访问现有 `jobs`（design S-02 D-07）。
 * 取不到时调用方再按「台账 → 日志」逐级回落，不要在这里伪造终态。
 */
export function getJobById(id: string): Job | undefined {
  return jobs.get(id);
}

export function createJob(
  scope: string,
  operation: Job['operation'],
  config: KiConfig,
  extras: {
    operator: TaskOperator;
    /** REQ-20261019-004：重试血缘（`/api/import/retry-incomplete` 传入原任务 ID） */
    retryOf?: string;
    /**
     * 发起通道（默认 `web` = 前端页面）。第三方上传走 `open-api`：
     * 任务列表要据此显示「open api upload」，来源列也不能谎称「网页」。
     * ★ 加新值必须同步 `task-registry.ts` 读侧白名单，否则记录被判不可读 → 任务从列表消失。
     */
    source?: TaskSource;
  },
): Job {
  // 清理过期 job，防止 Map 无界增长
  const now = Date.now();
  for (const [id, j] of jobs) {
    if (j.finishedAt && now - j.finishedAt > JOB_TTL_MS) jobs.delete(id);
  }
  if (jobs.size >= MAX_JOBS) {
    // 优先淘汰最早完成的
    const oldest = [...jobs.values()].filter((j) => j.finishedAt).sort((a, b) => a.finishedAt! - b.finishedAt!)[0];
    if (oldest) jobs.delete(oldest.id);
  }
  const id = crypto.randomUUID();
  let taskReporter: TaskReporter;
  try {
    taskReporter = createTaskReporter(config, {
      id, source: extras.source ?? 'web', operator: extras.operator, operation, scope,
      ...(extras.retryOf ? { retryOf: extras.retryOf } : {}),
    });
  } catch {
    throw Object.assign(new Error('后台任务状态登记失败，任务未启动。请检查数据目录权限后重试。'), {
      code: 'TASK_REGISTRY_UNAVAILABLE', status: 503,
    });
  }
  const job: Job = {
    id,
    scope,
    operation,
    state: 'running',
    startedAt: now,
    cancelRequested: false,
    abortController: new AbortController(),
    taskReporter,
  };
  jobs.set(job.id, job);
  return job;
}

// ─── 工具 ─────────────────────────────────────────────

function sendJson(res: http.ServerResponse, status: number, payload: unknown): void {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(payload));
}

/**
 * 第一段只读门禁（REQ-20261029-001）：**Web 用户通道**的写接口在只读 scope 上直接 409。
 *
 * 为什么不能只靠 `withScopeWriteLock` 内的第二段：`import` op 被 CLI、Web、数据源同步
 * 三方共用（`lib/datasource.ts:1222` / `lib/mcp-http-api.ts:3046` / `src/import.ts:187`），
 * 第二段必须放行它以保住数据源同步；Web 侧只能在这里挡。
 *
 * 返回 true = 已响应（调用方直接 return）。
 */
function rejectIfScopeReadonly(res: http.ServerResponse, scope: string, action: string): boolean {
  try {
    assertHttpChannelWritable(scope, action);
    return false;
  } catch (err) {
    if (isScopeReadonlyError(err)) {
      sendJson(res, 409, scopeReadonlyBody(err));
      return true;
    }
    throw err;
  }
}

/**
 * 视图门禁（**读通道**专用）：`scope` 是视图名则 400 `VIEW_NOT_WRITABLE`。
 *
 * 为什么这两条读通道要单独挡：`GET /api/doc/edit` 与 `POST /api/doc/delete` 的 dryRun
 * 走 `read` 通道、**不经过 `withScopeWriteLock`**，视图名会一路带到
 * `loadGroupCache(dataDir/<视图名>)`，于是：
 *   - `doc/edit` 把「寻址方式错了」报成 **404「文档不存在」**（用户以为数据丢了）；
 *   - `doc/delete` 预检返回 **200 `exists:false`**（前端据此给「文档已不存在」的**假回执**，
 *     比直接报错严重：它既没删也没告诉用户该怎么删）。
 * 与写路径同一口径拒绝 —— 视图是只读聚合、不是知识库（`governance-scope.ts` 的既有决策：
 * 写操作绝不猜成员库，猜错库比报错严重）。前端应带文档真实所属库（`member`）再来。
 *
 * 返回 true = 已响应（调用方直接 return）。
 */
function rejectIfScopeView(
  res: http.ServerResponse,
  scope: string,
  operation: string,
  config?: KiConfig,
): boolean {
  try {
    assertNotScopeView(scope, operation, config);
    return false;
  } catch (err) {
    if (isScopeViewWriteError(err)) {
      sendJson(res, 400, {
        ok: false,
        code: err.code,
        error: err.message,
        view: err.view,
        members: err.members,
        hint: '请改用文档真实所属的知识库（前端 Member / member 参数）后重试',
      });
      return true;
    }
    throw err;
  }
}

/*
 * 读取 JSON 请求体：实现在 `http-body.ts`。
 * 抽出去是为了让 `views-api` 不必反向 import 本文件（会与分发器构成循环依赖），
 * 同时保证限长只在一处定义。
 */
const readJsonBody = (req: http.IncomingMessage): Promise<unknown> => readApiJsonBody(req, MAX_BODY);

/**
 * 判断 scope 是否在授权集合内（'all' 通配全部）。
 *
 * ★ 规则与 MCP `tools/call` 闸门**必须完全一致**（`scope-access.ts::isScopeAccessAllowed`）：
 *   名字被授权 **∧** 若它是视图则全部成员也被授权。
 *   早先这里只比对名字，于是 `ki mcp token generate --view team` 产生的 Token
 *   在 MCP 里全 403、在 REST 里却能读到 team 全部成员的正文 —— 同一份授权
 *   两条通道给出相反结论，且宽松的那条构成越权读取。
 */
function scopeAllowed(scopes: string[], scope: string): boolean {
  return isScopeAccessAllowed(scopes, scope);
}

/**
 * scope 越权拒绝：服务端记日志（含具体 scope 便于排查），响应体脱敏（不下发 scope 名，防枚举探测）。
 */
function rejectScopeViolation(res: http.ServerResponse, scope: string, via: string): void {
  process.stderr.write(
    `[kisearch] scope 越权拦截（/api${via}）：请求 scope "${scope}" 不在该 Token 授权范围内。\n`,
  );
  sendJson(res, 403, { ok: false, error: 'Forbidden: 无权访问该 scope' });
}

/**
 * `sanitizeFileName` 的实现已迁到 `import-upload-policy.ts`（事件上传要共用同一判据）。
 * 这里保留同名导出，`open-api/upload-stream.ts` 等既有消费方零改动。
 */
export { sanitizeFileName };

// ─── /api/doc/list 缓存 ───────────────────────────────

interface DocListCache {
  scope: string;
  /** vectorized：KB 层登记的向量 ID 是否非空（供前端区分已/未向量化文档） */
  docs: {
    name: string; group: string; path?: string; tags?: string[];
    vectorized: boolean; fullTextIndexed: boolean;
    /** 落点来源（REQ-20261021-001）：仅兜底写入时下发；缺省 = 用户显式指定 Group */
    groupSource?: 'scope-fallback';
    /** 首次进入本库（ms）；老数据缺省 = 未知（REQ-20261120-001） */
    createdAt?: number;
    /** 正文最近变更（ms）；元数据变更不刷新（REQ-20261120-001） */
    updatedAt?: number;
    /** 仅 lifecycle='event' 的成员文档才有 */
    eventId?: string;
  }[];
  mtimeMs: number;
  size: number;
  /** 批次 2（R7）：布局感知身份三元组的 revision 成员（新布局 manifest revision / 旧布局 -1） */
  revision: number;
  builtAt: number;
  /**
   * 文档的原始使用记录（`group\0name` → useCount/lastUsedTime）。
   *
   * ★ 不缓存「算好的冷热档位」：`calculateScore` 与新兴判定随 `now` 衰减，缓存档位会让
   *   几小时前刚用过的组永久停在「热」。档位由 `buildDocListPayload` 按当前 now 现算。
   */
  usage: Record<string, { useCount: number; lastUsedTime: number | null }>;
}

const docListCache = new Map<string, DocListCache>();

/** buildDocList 的返回值：文档列表 + 使用记录（给冷热计算用，不直接下发） */
interface DocListData {
  docs: DocListCache['docs'];
  usage: DocListCache['usage'];
}

// 批次 2（D3）写后主动失效：写路径落盘即丢弃本 scope 列表缓存（跨进程由身份三元组兜底）
onScopeRelationsInvalidated((scope) => {
  docListCache.delete(scope);
});

/**
 * 读取 relations-cache 并聚合文件级文档（Group 路径 + 文档名）。
 *
 * 前提：本列表只读 relations-cache，**不按 ID 去向量/FTS 索引取内容**，因此不需要复用
 * `hiddenEditIndexIds` 的编辑中间态过滤——草稿期间 KB 原文不变、cache 要么是发布前要么
 * 是发布后的自洽状态，这里展示的就是该 Relation 的已发布状态（也本就应当可见）。
 * 若将来这里要展示“索引内实际条目数”或按 ID 探活，必须同时接入隐藏集过滤。
 */
function buildDocList(scope: string): DocListData {
  // 批次 2（R7）：身份与数据均布局感知——旧实现锚定旧单文件，新布局下恒空（Browse
  // 列表静默丢失全部文档）。现身份 = 布局感知三元组（manifest/旧文件任一），数据 =
  // readAllGroupCaches 双轨聚合。
  const identity = getRelationsCacheIdentity(scope);
  if (!identity) return { docs: [], usage: {} };
  const cached = docListCache.get(scope);
  if (
    cached
    && cached.mtimeMs === identity.mtimeMs
    && cached.size === identity.size
    && cached.revision === identity.revision
  ) {
    return { docs: cached.docs, usage: cached.usage };
  }

  const groups = readAllGroupCaches(scope);
  const docs: DocListCache['docs'] = [];
  const usage: DocListCache['usage'] = {};
  const seen = new Set<string>();
  for (const [group, groupData] of groups) {
    for (const rel of groupData.hot_relations ?? []) {
      if (!rel.text) continue;
      const key = `${group}\u0000${rel.text}`;
      if (seen.has(key)) continue;
      seen.add(key);
      usage[key] = {
        useCount: Number.isFinite(rel.useCount) ? rel.useCount : 0,
        lastUsedTime: typeof rel.lastUsedTime === 'number' && Number.isFinite(rel.lastUsedTime)
          ? rel.lastUsedTime
          : null,
      };
      const ftsOnlyIndexed = isFtsOnlyIndexedRelation(rel);
      docs.push({
        name: rel.text,
        group,
        // 已向量化判据：KB 层登记的向量 ID 非空（文件级导入为多值 memoryIds，旧链路为单值 memoryId）。
        // 只读同一份 relations-cache，故不引入额外 I/O，缓存失效条件（mtime+size）也不变。
        // 显式 memoryIds 优先：空数组代表 FTS-only/无 dense，即使旧 memoryId 残留也不能误判。
        vectorized: Array.isArray(rel.memoryIds) ? rel.memoryIds.length > 0 : !!rel.memoryId,
        fullTextIndexed: ftsOnlyIndexed,
        ...(rel.sourcePath ? { path: rel.sourcePath } : {}),
        ...(rel.tags && rel.tags.length > 0 ? { tags: rel.tags } : {}),
        // 落点来源留痕（REQ-20261021-001）：只在兜底时下发，避免给绝大多数条目加字段
        ...(rel.groupSource ? { groupSource: rel.groupSource } : {}),
        // 时间与事件（REQ-20261120-001）：缺省不写键，与上面几个可选字段同口径
        ...(typeof rel.createdAt === 'number' ? { createdAt: rel.createdAt } : {}),
        ...(typeof rel.updatedAt === 'number' ? { updatedAt: rel.updatedAt } : {}),
        ...(rel.eventId ? { eventId: rel.eventId } : {}),
      });
    }
  }

  docListCache.set(scope, {
    scope, docs, usage, mtimeMs: identity.mtimeMs, size: identity.size,
    revision: identity.revision, builtAt: Date.now(),
  });
  return { docs, usage };
}

// ─── 路由分发 ─────────────────────────────────────────

export interface ApiRequestCtx {
  authEnabled: boolean;
  token?: string;
  /** 客户端来源地址（由 mcp-http.ts 按 resolveClientAddr 解析传入；缺省用 req.socket.remoteAddress） */
  clientAddr?: string;
  /** 按 Token 明文查询授权 scope（缺省走多 Token 存储；测试可注入覆盖） */
  resolveTokenScopes?: (token: string) => string[] | undefined;
  /** 按 Token 明文查询完整授权（scope + readOnly）；优先于 resolveTokenScopes */
  resolveTokenAuth?: (token: string) => TokenAuth | undefined;
  /** 本机回环免登录开关（缺省 true；false = 本机也必须登录） */
  localAdmin?: boolean;
  /** 测试注入；缺省 ~/.ki/users.json */
  usersPath?: string;
}

function sendUserStoreError(res: http.ServerResponse, error: unknown): boolean {
  if (!(error instanceof UserStoreError)) return false;
  let status = 400;
  if (error.code === 'USER_STORE_CORRUPT' || error.code === 'USER_STORE_LOCKED') status = 503;
  else if (
    error.code === 'USER_LAST_ADMIN'
    || error.code === 'USER_EXISTS'
    || error.code === 'USER_ADMIN_EXISTS'
    || error.code === 'USER_ADMIN_PROTECTED'
    || error.code === 'USER_SELF_PROTECTED'
  ) status = 409;
  else if (error.code === 'USER_NOT_FOUND') status = 404;
  sendJson(res, status, { ok: false, code: error.code, error: error.message });
  return true;
}

const TOKEN_LIMIT_USER = 10;

interface TokenOwner {
  id: string;
  username: string;
  role: UserView['role'];
  disabled: boolean;
  expiresAt: string | null;
}

function ownerFromView(user: UserView): TokenOwner {
  return {
    id: user.id,
    username: user.username,
    role: user.role,
    disabled: user.disabled,
    expiresAt: user.expiresAt,
  };
}

/** 当前 principal 的自助 Token owner；token principal 不允许走 /me/tokens */
function selfTokenOwner(principal: WebPrincipal, usersPath?: string): TokenOwner | null {
  if (principal.kind === 'local-admin') {
    // 有真实 admin 记录时，本机管理员使用同一 owner：CLI 创建的 Token 默认归该 admin，
    // 本机免登录进入个人中心也应能看到/管理它们。
    try {
      const admins = listUsers(usersPath).filter((user) => user.role === 'admin');
      const admin = admins.find((user) => isUserActive(user)) ?? admins[0];
      if (admin) return ownerFromView(admin);
    } catch {
      /* 账号文件损坏时退回 local-admin 虚拟 owner */
    }
    return {
      id: LOCAL_ADMIN_OWNER_ID,
      username: '本机管理员',
      role: 'admin',
      disabled: false,
      expiresAt: null,
    };
  }
  if (principal.kind !== 'session') return null;
  const user = findUserById(principal.userId, usersPath);
  return user ? ownerFromView(user) : null;
}

function tokenLimitForOwner(owner: TokenOwner): number {
  return owner.role === 'admin' ? Infinity : TOKEN_LIMIT_USER;
}

function tokenView(record: TokenRecord, owner: TokenOwner): Record<string, unknown> {
  const createdReadOnly = record.readOnly === true;
  return {
    id: record.id,
    label: tokenLabel(record),
    readOnly: createdReadOnly || owner.role === 'viewer',
    createdReadOnly,
    scopes: record.scopes,
    createdBy: tokenCreator(record),
    createdAt: record.createdAt,
    ...(record.ownerId ? { ownerId: record.ownerId } : {}),
  };
}

function ownerTokensView(owner: TokenOwner): Record<string, unknown>[] {
  return listTokensByOwner(owner.id)
    .slice()
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
    .map((record) => tokenView(record, owner));
}

function validateTokenLabel(value: unknown): { label: string } | { error: string } {
  if (typeof value !== 'string') return { error: 'Token 名称必须是字符串' };
  const label = value.trim();
  if (!label || label.length > 64) return { error: 'Token 名称长度需为 1-64 个字符' };
  return { label };
}

function scopesFromBody(value: unknown): { scopes: string[] } | { error: string } {
  if (!Array.isArray(value) || value.length === 0 || value.some((item) => typeof item !== 'string')) {
    return { error: '访问范围必须是非空字符串数组' };
  }
  try {
    return { scopes: resolveScopesArg(value.join(',')) };
  } catch (error) {
    return { error: (error as Error).message };
  }
}

function tokenError(
  res: http.ServerResponse,
  status: number,
  code: string,
  error: string,
): void {
  sendJson(res, status, { ok: false, code, error });
}

/** 在 Token 存储锁内完成「重名 + 上限 + 写入」，避免并发创建突破上限 */
function createTokenForOwner(
  res: http.ServerResponse,
  owner: TokenOwner,
  createdBy: 'self' | 'admin',
  label: string,
  scopes: string[],
  readOnly: boolean,
): TokenRecord | null {
  try {
    return createOwnedToken({
      scopes,
      label,
      ownerId: owner.id,
      createdBy,
      readOnly,
      maxTokens: tokenLimitForOwner(owner),
    });
  } catch (error) {
    const code = (error as { code?: string }).code;
    if (code === 'TOKEN_LABEL_EXISTS' || code === 'TOKEN_LIMIT_REACHED') {
      tokenError(res, 409, code, (error as Error).message);
      return null;
    }
    if (code === 'TOKEN_INVALID') {
      tokenError(res, 400, code, (error as Error).message);
      return null;
    }
    throw error;
  }
}

/** 无 datasource.read 的账号看任务时脱敏数据源字段（当前快照无路径字段，保留为未来防线） */
function taskViewForPrincipal(task: TaskRecord, principal: WebPrincipal): TaskRecord {
  const caps = capabilitiesForPrincipal(principal);
  if (caps.has('datasource.read') || !task.params) return task;
  const params = { ...task.params } as Record<string, unknown>;
  let changed = false;
  for (const key of ['source', 'remoteUrl', 'subdir', 'branch']) {
    if (key in params) {
      delete params[key];
      changed = true;
    }
  }
  return changed ? { ...task, params: params as TaskRecord['params'] } : task;
}

function denyCapability(
  res: http.ServerResponse,
  principal: WebPrincipal,
  capability: Capability,
): void {
  if (principal.kind === 'session' && principal.role === 'viewer'
    && WRITE_CAPABILITIES.has(capability)) {
    sendJson(res, 403, {
      ok: false,
      code: 'USER_READONLY',
      error: '当前账号为只读，不能执行写操作',
    });
    return;
  }
  if (capability.startsWith('datasource.')) {
    sendJson(res, 403, {
      ok: false,
      code: 'DATA_SOURCE_FORBIDDEN',
      error: '当前账号无权管理数据源',
    });
    return;
  }
  if (principal.kind === 'session'
    && (capability === 'ops.write' || capability === 'users.manage'
      || capability === 'tasks.cancel' || capability === 'tasks.delete')) {
    sendJson(res, 403, {
      ok: false,
      code: 'OPS_FORBIDDEN',
      error: '当前账号无权执行该管理操作',
    });
    return;
  }
  sendJson(res, 403, { ok: false, code: 'FORBIDDEN', error: '当前账号无此操作权限' });
}

/**
 * 只读 Token 调用 `/api` 写接口的统一拒绝（#96）。
 *
 * 错误码复用 `/mcp` 的 `TOKEN_READONLY`（`/open/v1` 是 `OPEN_API_TOKEN_READONLY`，
 * 三通道同语义不同前缀，调用方按通道识别）；文案必须给双出路，且不可与
 * `SCOPE_READONLY`（库级只读，出路是 `ki scope readonly <scope> --off`）混用 ——
 * 混用会让人顺手把整个库的写保护关掉。
 */
function denyReadonlyToken(res: http.ServerResponse, tokenId?: string): void {
  const idText = tokenId ? `（id: ${tokenId}）` : '';
  sendJson(res, 403, {
    ok: false,
    code: TOKEN_READONLY,
    error: `Forbidden: 该 Token${idText}为只读，不能调用写接口`,
    hint: '改用读写 Token，或由管理员执行 ki mcp token update <id> --read-write 切换为读写',
  });
}

/**
 * 只读 Token 调用**模型消耗型**接口的统一拒绝（#96 · 与 `/mcp` 对 `ki_ask` 同口径）。
 *
 * 必须与 `TOKEN_READONLY` 分开：这不是"权限不足不能写"，而是"只读 Token 不许触发上游模型调用"。
 * 混码会把调用方引去查写权限 —— 归因错误比不给原因更浪费时间（`/mcp` 侧同一取舍）。
 */
function denyReadonlyModel(res: http.ServerResponse, tokenId?: string): void {
  const idText = tokenId ? `（id: ${tokenId}）` : '';
  sendJson(res, 403, {
    ok: false,
    code: TOKEN_MODEL_FORBIDDEN,
    error: `Forbidden: 该 Token${idText}为只读，不能调用会消耗模型额度的接口`,
    hint: '改用读写 Token，或由管理员执行 ki mcp token update <id> --read-write 切换为读写；'
      + '只读 Token 仍可读取、检索与查看历史追问，只是不会触发上游模型调用',
  });
}

async function handleAuthLogin(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  ctx: ApiRequestCtx,
): Promise<void> {
  const body = (await readJsonBody(req)) as { username?: unknown; password?: unknown } | undefined;
  if (!body || typeof body.username !== 'string' || typeof body.password !== 'string'
    || !body.username.trim() || !body.password) {
    sendJson(res, 400, { ok: false, code: 'AUTH_INVALID', error: '缺少用户名或密码' });
    return;
  }
  const clientAddr = ctx.clientAddr ?? req.socket.remoteAddress ?? '';
  const username = body.username.trim();
  const rate = checkLoginRateLimit(clientAddr, username);
  if (!rate.allowed) {
    res.setHeader('Retry-After', String(Math.max(1, Math.ceil((rate.retryAfterMs ?? 0) / 1000))));
    sendJson(res, 429, {
      ok: false,
      code: 'AUTH_RATE_LIMITED',
      error: '尝试过于频繁，请稍后再试',
    });
    return;
  }

  let user;
  try {
    user = verifyCredentials(username, body.password, ctx.usersPath);
  } catch (error) {
    if (sendUserStoreError(res, error)) return;
    throw error;
  }
  if (!user) {
    recordLoginFailure(clientAddr, username);
    sendJson(res, 401, { ok: false, code: 'AUTH_INVALID', error: '用户名或密码不正确' });
    return;
  }

  clearLoginFailures(clientAddr, username);
  const session = createSession(user.id, user.passwordUpdatedAt);
  res.setHeader('Set-Cookie', serializeSessionCookie(session.id));
  sendJson(res, 200, {
    ok: true,
    user: { id: user.id, username: user.username, role: user.role },
    permissions: permissionsForRole(user.role),
  });
}

function handleAuthMe(
  res: http.ServerResponse,
  principal: WebPrincipal | null,
  requestConfig: KiConfig,
  localAdminOverride: boolean,
  usersPath?: string,
): void {
  const localAdminEnabled = localAdminOverride && ((requestConfig as {
    mcp?: { http?: { localAdmin?: boolean } };
  }).mcp?.http?.localAdmin) !== false;

  if (!principal) {
    sendJson(res, 200, {
      ok: true,
      authenticated: false,
      source: 'anonymous',
      localAdminEnabled,
      user: null,
      permissions: [],
    });
    return;
  }
  if (principal.kind === 'local-admin') {
    sendJson(res, 200, {
      ok: true,
      authenticated: true,
      source: 'local',
      localAdminEnabled,
      user: {
        id: null,
        username: '本机管理员',
        role: 'admin',
        expiresAt: null,
        disabled: false,
        createdAt: null,
        lastLoginAt: null,
      },
      permissions: [...ALL_CAPABILITIES],
    });
    return;
  }
  if (principal.kind === 'token') {
    sendJson(res, 200, {
      ok: true,
      authenticated: true,
      source: 'token',
      localAdminEnabled,
      user: null,
      permissions: [],
    });
    return;
  }
  const record = findUserById(principal.userId, usersPath);
  sendJson(res, 200, {
    ok: true,
    authenticated: true,
    source: 'session',
    localAdminEnabled,
    user: {
      id: principal.userId,
      username: principal.username,
      role: principal.role,
      expiresAt: record?.expiresAt ?? null,
      disabled: record?.disabled === true,
      createdAt: record?.createdAt ?? null,
      lastLoginAt: record?.lastLoginAt ?? null,
    },
    permissions: permissionsForRole(principal.role),
  });
}

function handleAuthLogout(req: http.IncomingMessage, res: http.ServerResponse): void {
  const sessionId = getSessionIdFromRequest(req);
  if (sessionId) deleteSession(sessionId);
  res.setHeader('Set-Cookie', clearSessionCookie());
  sendJson(res, 200, { ok: true });
}

async function handleAuthPassword(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  principal: WebPrincipal | null,
  usersPath?: string,
): Promise<void> {
  if (!principal || principal.kind !== 'session') {
    sendJson(res, 400, {
      ok: false,
      code: 'AUTH_PASSWORD_UNSUPPORTED',
      error: '本机管理员或 Token 无需修改密码',
    });
    return;
  }
  const body = (await readJsonBody(req)) as {
    oldPassword?: unknown;
    newPassword?: unknown;
  } | undefined;
  if (!body || typeof body.oldPassword !== 'string' || typeof body.newPassword !== 'string') {
    sendJson(res, 400, { ok: false, code: 'AUTH_INVALID', error: '缺少旧密码或新密码' });
    return;
  }

  let user;
  try {
    user = findUserById(principal.userId, usersPath);
  } catch (error) {
    if (sendUserStoreError(res, error)) return;
    throw error;
  }
  if (!user) {
    sendJson(res, 401, { ok: false, code: 'AUTH_REQUIRED', error: '账号不存在或会话已失效' });
    return;
  }
  if (!verifyPassword(body.oldPassword, user.passwordHash)) {
    sendJson(res, 400, { ok: false, code: 'AUTH_INVALID', error: '旧密码不正确' });
    return;
  }

  let updated;
  try {
    updated = resetUserPassword(user.username, body.newPassword, usersPath);
  } catch (error) {
    if (sendUserStoreError(res, error)) return;
    throw error;
  }

  deleteUserSessions(user.id, principal.sessionId);
  deleteSession(principal.sessionId);
  const session = createSession(user.id, updated.passwordUpdatedAt);
  res.setHeader('Set-Cookie', serializeSessionCookie(session.id));
  sendJson(res, 200, { ok: true });
}

/**
 * 处理 /api/* 请求（由 mcp-http.ts handleRequest 动态 import 调用）。
 * 注意：调用方已确保 pathname.startsWith('/api/')。
 */
export async function handleApiRequest(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  url: URL,
  ctx: ApiRequestCtx,
): Promise<void> {
  // 直接调用测试/嵌入方也要在入口捕获快照；生产 HTTP 调用由 mcp-http 外层
  // 再建立同一快照，避免队列出队后回到磁盘最新配置。
  const requestConfig = loadConfig();
  const p = url.pathname.replace(/^\/api/, '').replace(/\/+$/, '') || '/';
  const clientAddr = ctx.clientAddr ?? req.socket.remoteAddress ?? '';
  const authResult = resolveWebPrincipal(req, {
    authEnabled: ctx.authEnabled,
    ...(ctx.token ? { token: ctx.token } : {}),
    clientAddr,
    ...(ctx.localAdmin !== undefined ? { localAdmin: ctx.localAdmin } : {}),
    ...(ctx.usersPath ? { usersPath: ctx.usersPath } : {}),
    ...(ctx.resolveTokenAuth ? { resolveTokenAuth: ctx.resolveTokenAuth } : {}),
    ...(ctx.resolveTokenScopes ? { resolveTokenScopes: ctx.resolveTokenScopes } : {}),
  });
  const principal = authResult.principal;

  // 认证端点：登录/登出/me 公开；改密要求 session。
  if (p === '/auth/login' && req.method === 'POST') {
    await handleAuthLogin(req, res, { ...ctx, clientAddr });
    return;
  }
  if (p === '/auth/me' && req.method === 'GET') {
    handleAuthMe(res, principal, requestConfig, ctx.localAdmin !== false, ctx.usersPath);
    return;
  }
  if (p === '/auth/logout' && req.method === 'POST') {
    handleAuthLogout(req, res);
    return;
  }
  if (p === '/auth/password' && req.method === 'POST') {
    if (authResult.rejected) {
      sendJson(res, 401, {
        ok: false,
        code: 'AUTH_REQUIRED',
        error: 'Unauthorized: invalid or missing Bearer token',
      });
      return;
    }
    await handleAuthPassword(req, res, principal, ctx.usersPath);
    return;
  }

  if (authResult.rejected) {
    sendJson(res, 401, {
      ok: false,
      code: 'AUTH_REQUIRED',
      error: 'Unauthorized: invalid or missing Bearer token',
    });
    return;
  }
  if (!principal) {
    sendJson(res, 401, { ok: false, code: 'AUTH_REQUIRED', error: 'Unauthorized: 请先登录' });
    return;
  }
  const authScopes = authScopesForPrincipal(principal);
  const capabilities = capabilitiesForPrincipal(principal);
  const operator = taskOperatorForPrincipal(principal);

  // S-03：能力白名单 + 默认拒绝。未登记路径 404；能力不足 403（按角色映射错误码）。
  const route = matchRoute(req.method ?? 'GET', p);
  if (route.kind === 'unknown') {
    sendJson(res, 404, { ok: false, error: `Not Found: /api${p}` });
    return;
  }
  if (route.kind === 'permission' && route.capability) {
    if (!capabilities.has(route.capability)) {
      denyCapability(res, principal, route.capability);
      return;
    }
    /*
     * 只读 Token 不放行写能力（2026-11-25 · #96）。
     *
     * 第二道判定而不是靠能力集本身：`capabilitiesForPrincipal(token)` 返回固定的
     * `TOKEN_CAPABILITIES`（按设计**保留** knowledge.write 等既有能力，只防扩权），
     * 所以只读 Token 在这里天然"有能力"；真正的动作维度门禁 `readOnly` 此前只在
     * `/mcp`（rejectReadOnlyRequest）与 `/open/v1`（OPEN_API_TOKEN_READONLY）落地，
     * `/api` 全程没读过它 —— viewer 账号自助建的只读 Token 因此能直调写接口。
     *
     * ⚠️ 顺序必须排在能力判定**之后**：放前面会让 viewer 会话的 error code
     * 从 `USER_READONLY` 变成 `TOKEN_READONLY`（`test/web-auth-api.test.ts` 直接红），
     * 而两者的出路文案不同（账号权限 vs 换读写 Token）。
     */
    if (principal.kind === 'token' && principal.readOnly
      && WRITE_CAPABILITIES.has(route.capability)) {
      denyReadonlyToken(res, principal.tokenId);
      return;
    }
    /*
     * 模型消耗型路由同样拒绝只读 Token（#96 · 与 `/mcp` 的 `ki_ask` 同口径）。
     *
     * 维度与写入正交：发起 AI 追问不写数据，但会调上游模型并外发库内片段，
     * 而只读 Token 的语义是「不许烧模型额度、不许外发」。
     * 标记挂在路由上（`route.modelConsuming`）而不是能力上 —— `knowledge.ask`
     * 同时覆盖「发起 / 停止 / 读记录」，只有发起（含 SSE）消耗模型，按能力判会连
     * 停止追问和读记录一起拦掉，反而比 /mcp 更严且不合理。
     */
    if (principal.kind === 'token' && principal.readOnly && route.modelConsuming) {
      denyReadonlyModel(res, principal.tokenId);
      return;
    }
  }

  /*
   * 仅管理员本人（REQ-20261223-001）：挂在路由表 `adminOnly` 上。
   * 排在能力/只读 Token 判定**之后**：viewer 会话仍得到 USER_READONLY、只读 Token 仍得到
   * TOKEN_READONLY（既有错误码口径不串；`test/token-readonly-api.test.ts` 锁定），
   * 但 admin 会话/本机 local-admin 之外的身份（含所有 Token：读写 Token、admin 签发的 Token）
   * 在这道门禁上统一 403 ADMIN_ONLY —— 与 `ops.write` 能力正交（Token 能力表保留 ops.write
   * 且 token 身份不带 owner role，按能力判会放行）。
   */
  if (route.adminOnly && !isAdminPrincipal(principal)) {
    sendJson(res, 403, {
      ok: false,
      code: 'ADMIN_ONLY',
      error: '仅管理员账号或本机登录可执行此操作',
    });
    return;
  }

  // query scope 越权校验：对带 scope 参数的只读接口生效；
  // effective scope = query scope 或 'default'（与工具缺省值一致，防止缺省时绕过授权）
  /*
   * R-04（2026-12-11）：需要该校验的路径**从路由表派生**（`route.scopeInQuery`），
   * 不再维护第二份硬编码清单 —— 此前新增带 scope 的只读接口若忘了同步这里，
   * 该接口就静默不受越权拦截（fail-open）。现在只在 `auth/route-permissions.ts`
   * 用 `queryScoped(...)` 登记即可；漏登记由 `capability-coverage.test.ts` 拦住。
   */
  if (authScopes !== null && route.scopeInQuery) {
    const queryScope = url.searchParams.get('scope');
    const effectiveScope = queryScope && queryScope.trim() ? queryScope.trim() : 'default';
    if (!scopeAllowed(authScopes, effectiveScope)) {
      rejectScopeViolation(res, effectiveScope, p);
      return;
    }
  }

  try {
    // ── 知识视图（REQ-20261104-004）：canEdit 在服务端算，见 views-api.ts ──
    if (p === '/views' || p.startsWith('/views/')) {
      await handleViewsApi(req, res, url, p, principal, requestConfig, {
        ...(ctx.usersPath ? { usersPath: ctx.usersPath } : {}),
      });
      return;
    }

    // ── 会话记忆（REQ-20261228-001 · R1/R3/R7/R8/R10）：身份与权限在 session-memory/http.ts 内解析 ──
    if (p === '/session-memory' || p.startsWith('/session-memory/')) {
      await handleSessionMemoryApi(req, res, url, p, principal, requestConfig, {
        authScopes,
        ...(ctx.usersPath ? { usersPath: ctx.usersPath } : {}),
      });
      return;
    }

    // ── 自己的 MCP Token（REQ-20261104-001；所有登录角色可用）──
    if (p === '/me/tokens' || p.startsWith('/me/tokens/')) {
      const owner = selfTokenOwner(principal, ctx.usersPath);
      if (!owner) {
        tokenError(res, 403, 'TOKEN_FORBIDDEN', '当前身份不能管理自助 Token');
        return;
      }
      if (!isUserActive(owner)) {
        tokenError(res, 409, 'TOKEN_OWNER_INACTIVE', '账号已禁用或已过期，无法管理 Token');
        return;
      }
      if (p === '/me/tokens' && req.method === 'GET') {
        const tokens = ownerTokensView(owner);
        sendJson(res, 200, {
          ok: true,
          tokens,
          count: tokens.length,
          limit: owner.role === 'admin' ? null : TOKEN_LIMIT_USER,
          unlimited: owner.role === 'admin',
        });
        return;
      }
      if (p === '/me/tokens' && req.method === 'POST') {
        const body = (await readJsonBody(req)) as {
          label?: unknown;
          readOnly?: unknown;
          scopes?: unknown;
        } | undefined;
        if (!body) {
          tokenError(res, 400, 'TOKEN_INVALID', '缺少 Token 参数');
          return;
        }
        const labelResult = validateTokenLabel(body.label);
        if ('error' in labelResult) {
          tokenError(res, 400, 'TOKEN_INVALID', labelResult.error);
          return;
        }
        const scopeResult = scopesFromBody(body.scopes);
        if ('error' in scopeResult) {
          tokenError(res, 400, 'TOKEN_INVALID', scopeResult.error);
          return;
        }
        if (body.readOnly !== undefined && typeof body.readOnly !== 'boolean') {
          tokenError(res, 400, 'TOKEN_INVALID', 'readOnly 必须是布尔值');
          return;
        }
        const readOnly = owner.role === 'viewer' ? true : body.readOnly === true;
        const record = createTokenForOwner(res, owner, 'self', labelResult.label, scopeResult.scopes, readOnly);
        if (!record) return;
        sendJson(res, 201, { ok: true, token: record.token, item: tokenView(record, owner) });
        return;
      }
      if (p.startsWith('/me/tokens/') && req.method === 'DELETE') {
        let tokenId = '';
        try {
          tokenId = decodeURIComponent(p.slice('/me/tokens/'.length));
        } catch {
          tokenError(res, 400, 'TOKEN_INVALID', '非法 Token id');
          return;
        }
        const record = listTokensByOwner(owner.id).find((item) => item.id === tokenId);
        if (!record) {
          tokenError(res, 404, 'TOKEN_NOT_FOUND', 'Token 不存在或不属于当前账号');
          return;
        }
        deleteToken(record.id);
        sendJson(res, 200, { ok: true });
        return;
      }
      sendJson(res, 405, { ok: false, code: 'METHOD_NOT_ALLOWED', error: 'Method Not Allowed' });
      return;
    }

    // ── 管理员代管某账号的 MCP Token（/api/users/:id/tokens）──
    const tokenRoute = /^\/users\/([^/]+)\/tokens(?:\/([^/]+))?$/.exec(p);
    if (tokenRoute && (req.method === 'GET' || req.method === 'POST' || req.method === 'DELETE')) {
      let ownerId = '';
      let tokenId = '';
      try {
        ownerId = decodeURIComponent(tokenRoute[1]);
        tokenId = tokenRoute[2] ? decodeURIComponent(tokenRoute[2]) : '';
      } catch {
        tokenError(res, 400, 'TOKEN_INVALID', '非法用户或 Token id');
        return;
      }
      const target = findUserById(ownerId, ctx.usersPath);
      if (!target) {
        tokenError(res, 404, 'TOKEN_OWNER_NOT_FOUND', '账号不存在');
        return;
      }
      const owner = ownerFromView(target);
      if (req.method === 'GET' && !tokenId) {
        const tokens = ownerTokensView(owner);
        sendJson(res, 200, {
          ok: true,
          tokens,
          count: tokens.length,
          limit: owner.role === 'admin' ? null : TOKEN_LIMIT_USER,
          unlimited: owner.role === 'admin',
        });
        return;
      }
      if (req.method === 'POST' && !tokenId) {
        if (!isUserActive(owner)) {
          tokenError(res, 409, 'TOKEN_OWNER_INACTIVE', '账号已禁用或已过期，无法创建 Token');
          return;
        }
        const body = (await readJsonBody(req)) as {
          label?: unknown;
          readOnly?: unknown;
          scopes?: unknown;
        } | undefined;
        if (!body) {
          tokenError(res, 400, 'TOKEN_INVALID', '缺少 Token 参数');
          return;
        }
        const labelResult = validateTokenLabel(body.label);
        if ('error' in labelResult) {
          tokenError(res, 400, 'TOKEN_INVALID', labelResult.error);
          return;
        }
        const scopeResult = scopesFromBody(body.scopes);
        if ('error' in scopeResult) {
          tokenError(res, 400, 'TOKEN_INVALID', scopeResult.error);
          return;
        }
        if (body.readOnly !== undefined && typeof body.readOnly !== 'boolean') {
          tokenError(res, 400, 'TOKEN_INVALID', 'readOnly 必须是布尔值');
          return;
        }
        const readOnly = owner.role === 'viewer' ? true : body.readOnly === true;
        const record = createTokenForOwner(res, owner, 'admin', labelResult.label, scopeResult.scopes, readOnly);
        if (!record) return;
        sendJson(res, 201, { ok: true, token: record.token, item: tokenView(record, owner) });
        return;
      }
      if (req.method === 'DELETE' && tokenId) {
        const record = listTokensByOwner(owner.id).find((item) => item.id === tokenId);
        if (!record) {
          tokenError(res, 404, 'TOKEN_NOT_FOUND', 'Token 不存在或不属于该账号');
          return;
        }
        deleteToken(record.id);
        sendJson(res, 200, { ok: true });
        return;
      }
      tokenError(res, 400, 'TOKEN_INVALID', 'Token 路径不完整');
      return;
    }

    // ── 用户管理（REQ-20261103-001 · S-04；REQ-20261104-001 扩展）──
    if (p === '/users' && req.method === 'GET') {
      const counts = new Map<string, number>();
      for (const token of listTokens()) {
        if (!token.ownerId) continue;
        counts.set(token.ownerId, (counts.get(token.ownerId) ?? 0) + 1);
      }
      const users = listUsers(ctx.usersPath).map((user) => ({
        ...user,
        tokenCount: counts.get(user.id) ?? 0,
      }));
      sendJson(res, 200, { ok: true, users });
      return;
    }
    if (p === '/users' && req.method === 'POST') {
      const body = (await readJsonBody(req)) as {
        username?: unknown;
        password?: unknown;
        role?: unknown;
        expiresAt?: unknown;
      } | undefined;
      if (!body || typeof body.username !== 'string' || typeof body.password !== 'string'
        || typeof body.role !== 'string') {
        sendJson(res, 400, { ok: false, code: 'USER_INVALID', error: '缺少用户名、密码或角色' });
        return;
      }
      if (body.role === 'admin') {
        sendJson(res, 400, {
          ok: false,
          code: 'USER_ADMIN_CLI_ONLY',
          error: '管理员账号只能通过命令行创建：ki user create <用户名> --role admin',
        });
        return;
      }
      if (body.expiresAt !== undefined && body.expiresAt !== null && typeof body.expiresAt !== 'string') {
        sendJson(res, 400, { ok: false, code: 'USER_INVALID_EXPIRY', error: '有效期必须是 ISO 时间字符串或留空' });
        return;
      }
      try {
        const user = createUser(
          {
            username: body.username,
            password: body.password,
            role: body.role,
            ...(body.expiresAt !== undefined ? { expiresAt: body.expiresAt as string | null } : {}),
          },
          ctx.usersPath,
        );
        sendJson(res, 201, { ok: true, user });
      } catch (error) {
        if (sendUserStoreError(res, error)) return;
        throw error;
      }
      return;
    }
    if (p.startsWith('/users/') && (req.method === 'PATCH' || req.method === 'DELETE')) {
      let id = '';
      try {
        id = decodeURIComponent(p.slice('/users/'.length));
      } catch {
        sendJson(res, 400, { ok: false, code: 'USER_INVALID', error: '非法用户 id' });
        return;
      }
      if (!id || id.includes('/')) {
        sendJson(res, 400, { ok: false, code: 'USER_INVALID', error: '非法用户 id' });
        return;
      }
      if (req.method === 'DELETE') {
        if (principal.kind === 'session' && principal.userId === id) {
          sendJson(res, 409, { ok: false, code: 'USER_SELF_PROTECTED', error: '不能删除当前登录账号' });
          return;
        }
        try {
          const user = deleteUserById(id, ctx.usersPath);
          deleteUserSessions(id);
          let tokenCleanupWarning: string | undefined;
          try {
            deleteTokensByOwner(id);
          } catch (error) {
            tokenCleanupWarning = (error as Error).message;
          }
          sendJson(res, 200, { ok: true, user, ...(tokenCleanupWarning ? { tokenCleanupWarning } : {}) });
        } catch (error) {
          if (sendUserStoreError(res, error)) return;
          throw error;
        }
        return;
      }

      const body = (await readJsonBody(req)) as {
        role?: unknown;
        password?: unknown;
        disabled?: unknown;
        expiresAt?: unknown;
      } | undefined;
      if (!body || (body.role === undefined && body.password === undefined
        && body.disabled === undefined && body.expiresAt === undefined)) {
        sendJson(res, 400, { ok: false, code: 'USER_INVALID', error: '没有可修改的字段' });
        return;
      }
      if ((body.role !== undefined && typeof body.role !== 'string')
        || (body.password !== undefined && typeof body.password !== 'string')
        || (body.disabled !== undefined && typeof body.disabled !== 'boolean')
        || (body.expiresAt !== undefined && body.expiresAt !== null && typeof body.expiresAt !== 'string')) {
        sendJson(res, 400, { ok: false, code: 'USER_INVALID', error: '字段类型不合法' });
        return;
      }
      if (principal.kind === 'session' && principal.userId === id && body.disabled === true) {
        sendJson(res, 409, { ok: false, code: 'USER_SELF_PROTECTED', error: '不能禁用当前登录账号' });
        return;
      }
      try {
        const user = updateUserById(id, {
          ...(body.role !== undefined ? { role: body.role } : {}),
          ...(body.password !== undefined ? { password: body.password } : {}),
          ...(body.disabled !== undefined ? { disabled: body.disabled } : {}),
          ...(body.expiresAt !== undefined ? { expiresAt: body.expiresAt as string | null } : {}),
        }, ctx.usersPath);
        sendJson(res, 200, { ok: true, user });
      } catch (error) {
        if (sendUserStoreError(res, error)) return;
        throw error;
      }
      return;
    }

    if (p === '/tasks' && req.method === 'GET') {
      const requestedLimit = Number(url.searchParams.get('limit') ?? 50);
      const limit = Number.isFinite(requestedLimit) ? Math.max(1, Math.min(200, Math.floor(requestedLimit))) : 50;
      const visible = listTaskRecords(requestConfig)
        .filter((task) => authScopes === null || scopeAllowed(authScopes, task.scope))
        .map((task) => taskViewForPrincipal(task, principal));
      sendJson(res, 200, { ok: true, tasks: visible.slice(0, limit), total: visible.length, retainedForMs: TASK_TTL_MS });
      return;
    }
    /**
     * 任务运行日志（S-02）：与 `/tasks/:id` 的关键差异是**不依赖台账** ——
     * 台账与日志各自 7 天且清理机制不同（日志另受 50MB 上限挤压）；
     * 台账已清理时仍应可读，否则「事后能查」不成立。
     * ★ 必须放在 `/tasks/:id` **之前**：`/tasks/<id>/log` 会先命中下面的 `startsWith('/tasks/')`。
     */
    if (p.startsWith('/tasks/') && p.endsWith('/log') && req.method === 'GET') {
      const id = decodeURIComponent(p.slice('/tasks/'.length, -'/log'.length));
      if (!/^[A-Za-z0-9-]{1,128}$/.test(id)) {
        sendJson(res, 400, { ok: false, code: 'TASK_ID_INVALID', error: '任务 id 非法' });
        return;
      }
      const requestedTail = Number(url.searchParams.get('tail') ?? '100');
      const tail = Number.isFinite(requestedTail) ? Math.max(0, Math.min(1000, Math.floor(requestedTail))) : 100;
      const log = readTaskLog(requestConfig, id, tail);
      const task = getTaskRecord(requestConfig, id);
      if (!log && !task) {
        sendJson(res, 404, { ok: false, code: 'TASK_LOG_NOT_FOUND', error: 'task log not found（任务记录已过期且无运行日志）' });
        return;
      }
      // 鉴权依据：台账优先，其次日志头行（台账过期降级）
      const logScope = task?.scope ?? log?.head?.scope;
      if (!logScope) {
        // 日志在、但头行损坏 ⇒ 无法定 scope：保守 403（判 404 等于把已有日志判没）
        sendJson(res, 403, { ok: false, code: 'TASK_LOG_SCOPE_UNKNOWN', error: '日志元信息不可读，无法校验 scope；请在终端执行 ki log <id>' });
        return;
      }
      if (authScopes !== null && !scopeAllowed(authScopes, logScope)) {
        rejectScopeViolation(res, logScope, '/tasks/log');
        return;
      }
      sendJson(res, 200, {
        ok: true,
        taskId: id,
        expired: !task,
        // ★ 只回文件名：台账刻意把绝对路径替换为 [path]，且 HTTP 可能对外暴露
        logFile: log ? path.basename(log.path) : null,
        head: log?.head ?? null,
        lines: log?.lines ?? [],
        totalLines: log?.totalLines ?? 0,
        rotated: log?.rotated ?? false,
        bytes: log?.bytes ?? 0,
      });
      return;
    }
    if (p.startsWith('/tasks/') && req.method === 'GET') {
      const id = decodeURIComponent(p.slice('/tasks/'.length));
      const task = getTaskRecord(requestConfig, id);
      if (!task || (authScopes !== null && !scopeAllowed(authScopes, task.scope))) {
        sendJson(res, 404, { ok: false, code: 'TASK_NOT_FOUND', error: '任务不存在或已过期' });
        return;
      }
      sendJson(res, 200, { ok: true, task: taskViewForPrincipal(task, principal) });
      return;
    }
    if (p === '/vector/status' && req.method === 'GET') {
      const scope = resolveScope(requestConfig, url.searchParams.get('scope') ?? '');
      sendJson(res, 200, { ok: true, status: readVectorDimensionSnapshot(requestConfig, scope) });
      return;
    }
    // REQ-20261030-001：资源页「向量模型」只读摘要。
    // ★ 不带 scope 参数 ⇒ 不进上面的越权白名单；也刻意不碰 zvec / embedding 网络。
    if (p === '/embedding/summary' && req.method === 'GET') {
      sendJson(res, 200, { ok: true, ...buildEmbeddingSummary(requestConfig) });
      return;
    }
    if (p === '/vector/status/refresh' && req.method === 'POST') {
      const body = await readJsonBody(req) as { scope?: string } | undefined;
      const scope = resolveScope(requestConfig, body?.scope ?? '');
      if (authScopes !== null && !scopeAllowed(authScopes, scope)) {
        rejectScopeViolation(res, scope, p);
        return;
      }
      const result = await getSharedOperationCoordinator().submit(
        { operation: 'vector-status-refresh', params: { scope } },
        // ★ R8：超时必须在 **handler 内部** 完成 —— coordinator 的 release() 在 handler
        //   返回之后才执行；若只在 HTTP 响应层超时，submit 不会 resolve，该 scope 的
        //   队列槽仍被占死（现场二即此形态），元数据读会继续排队。
        () => runWithConfigSnapshot(requestConfig, async () => {
          const outcome = await withTimeoutFallback(
            refreshVectorDimensionSnapshot(requestConfig, scope),
            () => readVectorDimensionSnapshot(requestConfig, scope),
            VECTOR_STATUS_REFRESH_TIMEOUT_MS,
          );
          if (!outcome.timedOut) return { status: outcome.value };
          process.stderr.write(
            `[kisearch][api:/vector/status/refresh] 引擎未在 ${VECTOR_STATUS_REFRESH_TIMEOUT_MS / 1000}s 内响应`
            + `（等待 ${outcome.waitedMs}ms），已返回上次快照并放行该 scope 队列；底层探测仍在后台继续。\n`,
          );
          // ★ 降级必须"语义诚实"：把 state 置为 unknown —— 本次并未确认成功。
          //   若原样返回上次的 compatible，前端（只读 state）会把它当成"刚刚刷新成功"。
          //   其余字段（checkedAt / persisted / indexCompleteness）保留，表示"上次已知"。
          return {
            status: { ...outcome.value, state: 'unknown' as const },
            degraded: { reason: 'timeout' as const, waitedMs: outcome.waitedMs },
          };
        }),
        [scope],
      );
      const payload = result.result as { status: unknown; degraded?: { reason: string; waitedMs: number } };
      sendJson(res, 200, { ok: true, ...payload });
      return;
    }
    if (p === '/health' && req.method === 'GET') return void (await handleHealth(res));
    if (p === '/search-config' && req.method === 'GET') {
      return void handleSearchConfig(res, requestConfig);
    }
    if (p === '/tags' && req.method === 'GET') {
      // /api/tags 会打开/读取 zvec Collection，必须与同 scope 的写操作共用
      // coordinator；否则 API 读请求会绕过 daemon 的单写者调度。
      // 队列占用必须用**解析后**的 scope：前端不传时 query 为空串，直接入队会落
      // 'default'，而 handler 内部 resolveScope 在 strict 模式下可能解析为其他值或
      // fail-loud，两者不一致会让读请求排到错误队列、绕过同 scope 串行约束。
      const scopeRaw = url.searchParams.get('scope') ?? '';
      const effectiveScope = resolveScope(requestConfig, scopeRaw);
      await getSharedOperationCoordinator().submit(
        { operation: 'tag-list', params: { scope: effectiveScope } },
        () => runWithConfigSnapshot(requestConfig, () => handleTags(res, url)),
        [effectiveScope],
      );
      return;
    }
    // ── 图集（REQ-20261120-003）：一期只读两端点；写入口只有 `ki atlas upload` ──
    // 失败态一律回 JSON（设计 D6）：页面必须先查 status 再决定是否建 iframe，
    // 否则 iframe 会把 401/403/404 的 JSON 渲染成一屏文字。
    if ((p === '/atlas/status' || p === '/atlas/view') && req.method === 'GET') {
      const effectiveScope = resolveScope(requestConfig, url.searchParams.get('scope') ?? '');
      const isStatus = p === '/atlas/status';
      await getSharedOperationCoordinator().submit(
        { operation: isStatus ? 'atlas-status-api' : 'atlas-view-api', params: { scope: effectiveScope } },
        () => runWithConfigSnapshot(requestConfig, () => (isStatus ? handleAtlasStatus(res, effectiveScope) : handleAtlasView(res, effectiveScope))),
        [effectiveScope],
      );
      return;
    }
    // ── 图集写接口（S-06）：分片上传 + 卸载。scope 一律从 body/query 取后再判权，
    // 且必须套 scope 写锁（并发上传会互相覆盖 archive）。──
    if (p === '/atlas/package' && (req.method === 'POST' || req.method === 'DELETE')) {
      if (req.method === 'POST') await handleAtlasPackagePost(req, res, authScopes, requestConfig);
      else await handleAtlasPackageDelete(res, url, authScopes, requestConfig);
      return;
    }
    if (p === '/doc/list' && req.method === 'GET') {
      // 文档列表不打开 zvec，只读 relations-cache/local KB。
      // REQ-20261009-003 S-01：以 `read` 类型入队——只与「元数据提交窗口」互斥，
      // 不再被同 scope 的导入/向量化长任务拖住（现场：导入期间 25s 超时 → 恢复后 22ms）。
      const scopeRaw = url.searchParams.get('scope') ?? '';
      const effectiveScope = resolveScope(requestConfig, scopeRaw);
      await getSharedOperationCoordinator().submit(
        { operation: 'doc-list-api', params: { scope: effectiveScope } },
        () => runWithConfigSnapshot(requestConfig, () => handleDocList(res, url)),
        [effectiveScope],
        'read',
      );
      return;
    }
    if (p === '/doc/get' && req.method === 'GET') {
      // 浏览页阅读器专用正文读取（2026-10-13 缺陷修复）。
      // 此前浏览页走 MCP `ki_get_module_info`，而 MCP 请求按缺省 `write` 入队
      //（mcp-http.ts）⇒ 导入/向量化长任务期间同 scope 的正文读取被排到队尾
      //（隔离实测：`/api/doc/list` 3ms 时该请求等了 8745ms）。
      // 本接口与 /doc/list 同款：handler 只读 relations-cache 分片 + local KB 正文、
      // 不做向量模糊兜底（noVectorFallback）⇒ 不打开 zvec ⇒ 可安全走 `read` 通道，
      // 只与「元数据提交窗口」短互斥，导入期间照样秒回。
      const scope = resolveScope(requestConfig, url.searchParams.get('scope') ?? '');
      await getSharedOperationCoordinator().submit(
        { operation: 'doc-get-api', params: { scope } },
        () => runWithConfigSnapshot(requestConfig, () => handleDocGet(res, url)),
        [scope],
        'read',
      );
      return;
    }
    if (p === '/doc/edit' && req.method === 'GET') {
      // REQ-20261009-003 S-01：读取待编辑原文同样不打开 zvec，走 read 通道。
      const scope = resolveScope(requestConfig, url.searchParams.get('scope') ?? '');
      // 视图名不是库：放进去只会 404「文档不存在」（见 rejectIfScopeView 注释）
      if (rejectIfScopeView(res, scope, 'doc-edit-read', requestConfig)) return;
      const group = url.searchParams.get('group') ?? '';
      const relation = url.searchParams.get('relation') ?? '';
      await getSharedOperationCoordinator().submit(
        { operation: 'doc-edit-read', params: { scope } },
        () => runWithConfigSnapshot(requestConfig, () => {
          try {
            sendJson(res, 200, readDocumentForEdit({ scope, group, relation }));
          } catch (error) {
            sendDocEditError(res, error);
          }
        }),
        [scope],
        'read',
      );
      return;
    }
    if (p === '/doc/edit' && req.method === 'POST') {
      const body = await readJsonBody(req) as Record<string, unknown> | undefined;
      const scope = resolveScope(requestConfig, typeof body?.scope === 'string' ? body.scope : '');
      if (authScopes !== null && !scopeAllowed(authScopes, scope)) {
        rejectScopeViolation(res, scope, p);
        return;
      }
      // 只读门禁（REQ-20261029-001）：阅读页「编辑文档 / 添加链接」的保存入口
      if (rejectIfScopeReadonly(res, scope, 'http:/api/doc/edit')) return;
      await getSharedOperationCoordinator().submit(
        { operation: 'doc-edit-write', params: { scope } },
        () => runWithConfigSnapshot(requestConfig, async () => withScopeWriteLock(scope, 'doc-edit-write', async () => {
          try {
            if (typeof body?.group !== 'string' || typeof body.relation !== 'string'
              || typeof body.content !== 'string' || typeof body.expectedRevision !== 'string') {
              sendJson(res, 400, { ok: false, code: 'DOC_EDIT_INVALID', error: '缺少编辑参数' });
              return;
            }
            const result = await saveDocumentEdit({
              scope, group: body.group, relation: body.relation,
              content: body.content, expectedRevision: body.expectedRevision,
              expectedSourceRevision: typeof body.expectedSourceRevision === 'string' ? body.expectedSourceRevision : undefined,
              vectorize: body.vectorize === true,
              editId: typeof body.editId === 'string' ? body.editId : undefined,
              // 强制以 KB 覆盖源文件：只放宽源文件侧校验，KB 乐观锁与索引链路不变
              force: body.force === true,
            });
            docListCache.delete(scope);
            sendJson(res, 200, result);
          } catch (error) {
            docListCache.delete(scope);
            sendDocEditError(res, error);
          }
        })),
        [scope],
      );
      return;
    }
    /*
     * AI 资源 · 目录描述（KIAGENTS.md）—— 2026-12-14 · R2
     *
     * GET  ?scope=&resource= ：读描述。优先级 = 目录本地 KIAGENTS.md（只读）› 知识库副本 › 无。
     * POST {scope, resource?, content} ：写知识库副本（executeSyncRelation，默认写向量 + FTS）。
     *
     * `resource` 目前恒 400：关联资源目录属切片 3，先明确拒绝而不是静默当主目录处理。
     */
    if (p === '/ai-resources/agents' && req.method === 'GET') {
      const scope = resolveScope(requestConfig, url.searchParams.get('scope') ?? '');
      if (authScopes !== null && !scopeAllowed(authScopes, scope)) {
        rejectScopeViolation(res, scope, p);
        return;
      }
      if (rejectIfScopeView(res, scope, 'ai-resources-agents-read', requestConfig)) return;
      const resourceName = (url.searchParams.get('resource') ?? '').trim();
      await getSharedOperationCoordinator().submit(
        { operation: 'doc-get-api', params: { scope } },
        () => runWithConfigSnapshot(requestConfig, async () => {
          const promptCfg = readPromptConfig(requestConfig).config;
          const resourceDir = resourceName
            ? (resolveSharedResources(promptCfg)[scope] ?? []).find((r) => r.name === resourceName)?.dir ?? ''
            : '';
          const dir = resourceName
            ? resourceDir
            : resolveSharedTargetDirs(promptCfg)?.byScope?.[scope]?.trim() ?? '';
          if (resourceName && !dir) {
            sendJson(res, 404, {
              ok: false, code: 'AI_RESOURCE_NOT_FOUND',
              error: `该库没有名为「${resourceName}」的关联资源目录`,
            });
            return;
          }
          if (!dir) {
            // 未映射 = 没有可读目录（2026-12-14 起无默认目录兜底），不是错误
            sendJson(res, 200, {
              ok: true, source: 'none', content: '', truncated: false,
              group: '', relation: 'KIAGENTS', configured: false,
              note: '该库未配置代码目录：先在「AI 资源」里映射一个目录',
            });
            return;
          }
          try {
            const result = await readDirAgents({
              scope,
              dir,
              target: resourceName ? { kind: 'resource', resource: resourceName } : { kind: 'primary' },
            });
            sendJson(res, 200, { ok: true, ...result, configured: true });
          } catch (err) {
            sendJson(res, 500, { ok: false, code: 'AI_RESOURCES_READ_FAILED', error: (err as Error).message });
          }
        }),
        [scope],
        'read',
      );
      return;
    }
    /*
     * AI 资源 · 上下文注入预览（REQ-20261222-002 · S-05）
     *
     * GET ?scope=<库> → 与 `ki-client context` / `/open/v1/context` 同源的装配结果
     * （`buildContextBundle` 唯一装配点，不经过 `/open/v1`）。
     * 400（缺 scope / 非法字符 / 视图名）· 403（越权）· 404（库不存在）· 500。
     */
    if (p === '/ai-resources/context-preview' && req.method === 'GET') {
      const rawScope = (url.searchParams.get('scope') ?? '').trim();
      if (!rawScope) {
        sendJson(res, 400, { ok: false, code: 'AI_RESOURCES_SCOPE_INVALID', error: '缺少 scope 参数' });
        return;
      }
      // 与 /open/v1/context 同口径：非法库名字符集直接 400，不进入存在性判断
      const { validateScope } = await import('./scope.js');
      try {
        validateScope(rawScope);
      } catch {
        sendJson(res, 400, { ok: false, code: 'AI_RESOURCES_SCOPE_INVALID', error: 'scope 不合法：仅允许字母、数字、连字符(-)、下划线(_)' });
        return;
      }
      const scope = resolveScope(requestConfig, rawScope);
      if (authScopes !== null && !scopeAllowed(authScopes, scope)) {
        rejectScopeViolation(res, scope, p);
        return;
      }
      if (rejectIfScopeView(res, scope, 'ai-resources-context-preview', requestConfig)) return;
      // 存在性口径与 /open/v1/context（executeScopeListLocal 的 kb || vector）一致：
      // 向量层有数据、KB 目录未落盘也算存在（此前只查 scopeDirExists 会误报 404）。
      const exists = await (async () => {
        if (scopeDirExists(scope)) return true;
        try {
          const { executeScopeListLocal } = await import('../scope.js');
          const list = await executeScopeListLocal();
          return list.scopes.some((s) => s.scope === scope && (s.kb || s.vector));
        } catch {
          return false;
        }
      })();
      if (!exists) {
        sendJson(res, 404, { ok: false, code: 'AI_RESOURCES_SCOPE_NOT_FOUND', error: `知识库「${scope}」不存在` });
        return;
      }
      await getSharedOperationCoordinator().submit(
        { operation: 'doc-get-api', params: { scope } },
        () => runWithConfigSnapshot(requestConfig, async () => {
          try {
            const { buildContextBundle } = await import('./context-bundle.js');
            const pkg = await buildContextBundle({ scope, authScopes, config: requestConfig });
            sendJson(res, 200, {
              ok: true,
              scope,
              block: pkg.block,
              views: pkg.views,
              sections: pkg.sections,
            });
          } catch (err) {
            process.stderr.write(`[api] context-preview 失败：${(err as Error).message}\n`);
            sendJson(res, 500, { ok: false, code: 'AI_RESOURCES_PREVIEW_FAILED', error: '服务内部错误，请查看服务端日志' });
          }
        }),
        [scope],
        'read',
      );
      return;
    }
    if (p === '/ai-resources/agents' && req.method === 'POST') {
      const body = await readJsonBody(req) as Record<string, unknown> | undefined;
      const scope = resolveScope(requestConfig, typeof body?.scope === 'string' ? body.scope : '');
      if (authScopes !== null && !scopeAllowed(authScopes, scope)) {
        rejectScopeViolation(res, scope, p);
        return;
      }
      if (rejectIfScopeView(res, scope, 'ai-resources-agents-write', requestConfig)) return;
      if (rejectIfScopeReadonly(res, scope, 'http:/api/ai-resources/agents')) return;
      if (typeof body?.content !== 'string') {
        sendJson(res, 400, { ok: false, code: 'DIR_AGENTS_INVALID', error: '缺少 content' });
        return;
      }
      const resourceName = typeof body?.resource === 'string' ? body.resource.trim() : '';
      await getSharedOperationCoordinator().submit(
        { operation: 'doc-edit-write', params: { scope } },
        () => runWithConfigSnapshot(requestConfig, async () => {
          /*
           * 资源必须先在配置里登记：否则一次手写请求就能在知识库任意 group 里造出
           * `<随便什么>/KIAGENTS` —— 既是越权写落点，也让"资源 = 配置项"的对应关系失真。
           */
          if (resourceName) {
            const promptCfg = readPromptConfig(requestConfig).config;
            const exists = (resolveSharedResources(promptCfg)[scope] ?? []).some((r) => r.name === resourceName);
            if (!exists) {
              sendJson(res, 404, {
                ok: false, code: 'AI_RESOURCE_NOT_FOUND',
                error: `该库没有名为「${resourceName}」的关联资源目录`,
              });
              return;
            }
          }
          // executeSyncRelation 自带 scope 写锁，这里不再套一层（避免同异步链重复加锁）
          const result = await writeDirAgents({
            scope,
            target: resourceName ? { kind: 'resource', resource: resourceName } : { kind: 'primary' },
            content: body.content as string,
          });
          // 写的是知识库文档：列表 / 树缓存必须失效，否则设置页保存后左树还看不到
          docListCache.delete(scope);
          sendJson(res, result.ok ? 200 : 400, result);
        }),
        [scope],
      );
      return;
    }
    /*
     * AI 生成 / 修改目录描述（R2，2026-12-14）：**纯转换** —— 读目录结构 + 现有正文，
     * 返回草稿，不写 KB、不写索引。应用由前端点「保存」走 `/ai-resources/agents`，
     * 因此这里不取 scope 写锁（一次模型调用十几秒，不能把整库写操作串行住）。
     */
    if (p === '/ai-resources/agents/generate' && req.method === 'POST') {
      const body = await readJsonBody(req) as Record<string, unknown> | undefined;
      const scope = resolveScope(requestConfig, typeof body?.scope === 'string' ? body.scope : '');
      if (authScopes !== null && !scopeAllowed(authScopes, scope)) {
        rejectScopeViolation(res, scope, p);
        return;
      }
      if (rejectIfScopeView(res, scope, 'ai-resources-generate', requestConfig)) return;
      // AI 生成描述是纯转换（不写 KB、不写目录），与知识库只读无关（REQ-20261222-001 / REQ-09）
      const resource = typeof body?.resource === 'string' ? body.resource.trim() : '';
      const instruction = typeof body?.instruction === 'string' ? body.instruction.trim() : '';
      const current = typeof body?.current === 'string' ? body.current : '';
      if (instruction.length > DIR_AGENTS_INSTRUCTION_MAX_CHARS) {
        sendJson(res, 400, {
          ok: false, code: 'DIR_AGENTS_INSTRUCTION_TOO_LONG',
          error: `修改指令过长（${instruction.length} 字，上限 ${DIR_AGENTS_INSTRUCTION_MAX_CHARS}）`,
        });
        return;
      }
      const result = await generateDirAgents({
        config: requestConfig,
        scope,
        ...(resource ? { resource } : {}),
        ...(instruction ? { instruction } : {}),
        ...(current ? { current } : {}),
      }, {
        ...(requestConfig._configPath ? { configPath: requestConfig._configPath } : {}),
      });
      sendJson(res, result.ok ? 200 : dirAgentsGenHttpStatus(result.code), result);
      return;
    }
    /*
     * 「AI 资源」目录 git 同步（切片 5，2026-12-14）。
     *
     * 语义：**只把远端快进到本地**（fetch + merge --ff-only），不导入知识库、不覆盖本地改动。
     * 状态读取不 fetch（面板每次渲染都会调），真实落后数由「立即同步」的结果回答。
     */
    if (p === '/ai-resources/sync' && req.method === 'GET') {
      const scope = resolveScope(requestConfig, url.searchParams.get('scope') ?? '');
      if (authScopes !== null && !scopeAllowed(authScopes, scope)) {
        rejectScopeViolation(res, scope, p);
        return;
      }
      if (rejectIfScopeView(res, scope, 'ai-resources-sync-read', requestConfig)) return;
      const dir = url.searchParams.get('dir') ?? '';
      if (!dir.trim()) {
        sendJson(res, 400, { ok: false, code: 'DIR_REQUIRED', error: '缺少 dir 参数' });
        return;
      }
      const status = describeDirSync(scope, dir);
      sendJson(res, status.ok ? 200 : 400, status);
      return;
    }
    if (p === '/ai-resources/sync' && req.method === 'POST') {
      const body = await readJsonBody(req) as Record<string, unknown> | undefined;
      const scope = resolveScope(requestConfig, typeof body?.scope === 'string' ? body.scope : '');
      if (authScopes !== null && !scopeAllowed(authScopes, scope)) {
        rejectScopeViolation(res, scope, p);
        return;
      }
      if (rejectIfScopeView(res, scope, 'ai-resources-sync-run', requestConfig)) return;
      // 目录 git 同步只快进外部代码目录，与知识库只读无关（REQ-20261222-001 / REQ-09）
      const dir = typeof body?.dir === 'string' ? body.dir : '';
      if (!dir.trim()) {
        sendJson(res, 400, { ok: false, code: 'DIR_REQUIRED', error: '缺少目录' });
        return;
      }
      await getSharedOperationCoordinator().submit(
        { operation: 'dir-sync', params: { scope } },
        () => runWithConfigSnapshot(requestConfig, async () => {
          const result = await runDirSync({
            config: requestConfig,
            scope,
            dir,
            trigger: 'manual',
            operatorLabel: 'AI 资源 · 立即同步',
          });
          const conflict = result.ok ? 200
            : (result.code === 'DIVERGED' || result.code === 'DIRTY_BLOCKED' || result.code === 'BUSY' ? 409 : 400);
          sendJson(res, conflict, result);
        }),
        [scope],
      );
      return;
    }
    if (p === '/ai-resources/sync/branch' && req.method === 'POST') {
      const body = await readJsonBody(req) as Record<string, unknown> | undefined;
      const scope = resolveScope(requestConfig, typeof body?.scope === 'string' ? body.scope : '');
      if (authScopes !== null && !scopeAllowed(authScopes, scope)) {
        rejectScopeViolation(res, scope, p);
        return;
      }
      if (rejectIfScopeView(res, scope, 'ai-resources-sync-run', requestConfig)) return;
      // 切换分支同属代码目录操作，与知识库只读无关（REQ-20261222-001 / REQ-09）
      const dir = typeof body?.dir === 'string' ? body.dir : '';
      if (!dir.trim()) {
        sendJson(res, 400, { ok: false, code: 'DIR_REQUIRED', error: '缺少目录' });
        return;
      }
      const branch = typeof body?.branch === 'string' ? body.branch : '';
      await getSharedOperationCoordinator().submit(
        { operation: 'dir-sync', params: { scope } },
        () => runWithConfigSnapshot(requestConfig, async () => {
          const result = await runDirBranchSwitch({
            config: requestConfig,
            scope,
            dir,
            branch,
            operatorLabel: 'AI 资源 · 切换分支',
          });
          const conflict = result.ok ? 200
            : (result.code === 'DIVERGED' || result.code === 'DIRTY_BLOCKED' || result.code === 'BUSY' ? 409 : 400);
          sendJson(res, conflict, result);
        }),
        [scope],
      );
      return;
    }
    if (p === '/ai-resources/sync/schedule' && req.method === 'POST') {
      const body = await readJsonBody(req) as Record<string, unknown> | undefined;
      const scope = resolveScope(requestConfig, typeof body?.scope === 'string' ? body.scope : '');
      if (authScopes !== null && !scopeAllowed(authScopes, scope)) {
        rejectScopeViolation(res, scope, p);
        return;
      }
      if (rejectIfScopeView(res, scope, 'ai-resources-sync-schedule', requestConfig)) return;
      // 同步计划属于代码目录操作，与知识库只读无关（REQ-20261222-001 / REQ-09）
      const dir = typeof body?.dir === 'string' ? body.dir : '';
      if (!dir.trim()) {
        sendJson(res, 400, { ok: false, code: 'DIR_REQUIRED', error: '缺少目录' });
        return;
      }
      try {
        const entry = saveDirSyncEntry(requestConfig, {
          scope,
          dir,
          schedule: body?.schedule,
          ...(typeof body?.baseRevision === 'number' ? { baseRevision: body.baseRevision } : {}),
        });
        // 计划变了要让调度器重算 arm（否则新计划要等上一个 timer 到期才生效）
        refreshDirSyncScheduler();
        sendJson(res, 200, { ok: true, entry });
      } catch (err) {
        if (err instanceof DirSyncError) {
          sendJson(res, err.code === 'SCHEDULE_CONFLICT' ? 409 : 400, { ok: false, code: err.code, error: err.message });
          return;
        }
        sendJson(res, 400, { ok: false, code: 'SCHEDULE_SAVE_FAILED', error: (err as Error).message });
      }
      return;
    }
    if (p === '/ai-resources/sync/unschedule' && req.method === 'POST') {
      const body = await readJsonBody(req) as Record<string, unknown> | undefined;
      const scope = resolveScope(requestConfig, typeof body?.scope === 'string' ? body.scope : '');
      if (authScopes !== null && !scopeAllowed(authScopes, scope)) {
        rejectScopeViolation(res, scope, p);
        return;
      }
      if (rejectIfScopeView(res, scope, 'ai-resources-sync-unschedule', requestConfig)) return;
      // 取消同步计划属于代码目录操作，与知识库只读无关（REQ-20261222-001 / REQ-09）
      const dir = typeof body?.dir === 'string' ? body.dir : '';
      if (!dir.trim()) {
        sendJson(res, 400, { ok: false, code: 'DIR_REQUIRED', error: '缺少目录' });
        return;
      }
      const removed = removeDirSyncEntry(scope, dir);
      refreshDirSyncScheduler();
      sendJson(res, 200, { ok: true, removed });
      return;
    }
    /*
     * 模型配置保存前检查（2026-12-17 · REQ-20261217-001）：静态校验 + 一次最小连通性探测。
     * 不写任何配置；权限在 route-permissions 登记为 ops.write（modelRoute，消耗一次上游额度）。
     * 静态不通过 → 400 + fields；探测失败 → 200 `{ ok:true, data:{ ok:false, code, error } }`。
     */
    if (p === '/ai-resources/model/check' && req.method === 'POST') {
      const body = await readJsonBody(req);
      // 探测用的回落密钥必须是**该条目保存后实际会用的那把**（条目既有密钥 → config.yaml 密钥），
      // 不能用「启用中条目」的密钥：编辑非启用条目 / 新增条目时会拿错 key，探测结论与保存结果不符。
      const entryId = typeof (body as Record<string, unknown> | null)?.entryId === 'string'
        ? (body as Record<string, unknown>).entryId as string
        : '';
      const probeLlm = {
        ...(requestConfig.llm ?? { baseURL: '', model: '', apiKey: '' }),
        apiKey: resolveProbeApiKey(entryId, readPromptConfig(requestConfig).config.shared?.models, requestConfig.llm),
      };
      const result = await checkModelConfig(body, { effectiveLlm: probeLlm });
      if (!result.ok) {
        // 限流是"请求太频繁"，与配置非法（400）区分开，便于前端与运维判断
        const status = result.code === 'MODEL_CHECK_THROTTLED' ? 429 : 400;
        // 节流分支没有 fields（判别联合未收窄前直接取会编译不过）
        sendJson(res, status, {
          ok: false,
          code: result.code,
          error: result.error,
          ...('fields' in result ? { fields: result.fields } : {}),
        });
        return;
      }
      sendJson(res, 200, { ok: true, data: result.data });
      return;
    }
    if (p === '/doc/move' && req.method === 'POST') {
      // 文档移动到其他 Group（REQ-20261112-002）。写通道 + scope 写锁：
      // 内部会依次调用 sync-relation / delete-relation 两条链路，锁可重入（同一异步链）。
      const body = await readJsonBody(req) as Record<string, unknown> | undefined;
      const scope = resolveScope(requestConfig, typeof body?.scope === 'string' ? body.scope : '');
      if (authScopes !== null && !scopeAllowed(authScopes, scope)) {
        rejectScopeViolation(res, scope, p);
        return;
      }
      if (rejectIfScopeReadonly(res, scope, 'http:/api/doc/move')) return;
      await getSharedOperationCoordinator().submit(
        { operation: 'doc-move-write', params: { scope } },
        () => runWithConfigSnapshot(requestConfig, async () => withScopeWriteLock(scope, 'doc-move-write', async () => {
          try {
            if (typeof body?.group !== 'string' || typeof body.relation !== 'string'
              || typeof body.targetGroup !== 'string') {
              sendJson(res, 400, { ok: false, code: 'DOC_ID_INVALID', error: '缺少移动参数（group / relation / targetGroup）' });
              return;
            }
            const result = await moveDocument({
              scope,
              group: body.group,
              relation: body.relation,
              targetGroup: body.targetGroup,
              targetRelation: typeof body.targetRelation === 'string' ? body.targetRelation : undefined,
              expectedRevision: typeof body.expectedRevision === 'string' ? body.expectedRevision : undefined,
            });
            // 移动改变了文档归属：列表缓存必须失效，否则左树与列表还指着旧 Group
            docListCache.delete(scope);
            sendJson(res, 200, result);
          } catch (error) {
            docListCache.delete(scope);
            sendDocEditError(res, error);
          }
        })),
        [scope],
      );
      return;
    }
    if (p === '/doc/block' && req.method === 'POST') {
      /*
       * 屏蔽文档（REQ-20261210-002）：阅读器 ⋯ 菜单的入口。
       * 与删除同范式——视图名写操作一律拒绝（不猜成员库）、只读库放行（`doc-block` 已登记 EXEMPT）、
       * 写锁 + 元数据提交窗口内落盘；原因可选，写进 relation 供分类页展示。
       */
      const body = await readJsonBody(req) as Record<string, unknown> | undefined;
      const scope = resolveScope(requestConfig, typeof body?.scope === 'string' ? body.scope : '');
      if (authScopes !== null && !scopeAllowed(authScopes, scope)) {
        rejectScopeViolation(res, scope, p);
        return;
      }
      const group = typeof body?.group === 'string' ? body.group : '';
      const relation = typeof body?.relation === 'string' ? body.relation : '';
      if (!group || !relation) {
        sendJson(res, 400, { ok: false, code: 'DOC_ID_INVALID', error: '缺少屏蔽参数（group / relation）' });
        return;
      }
      if (rejectIfScopeView(res, scope, 'doc-block', requestConfig)) return;
      const rawReason = typeof body?.reason === 'string' ? body.reason.trim() : '';
      const reason = rawReason.length > 0 ? rawReason.slice(0, 500) : undefined;
      await getSharedOperationCoordinator().submit(
        { operation: 'doc-block', params: { scope } },
        () => runWithConfigSnapshot(requestConfig, () => withScopeWriteLock(scope, 'doc-block', async () => {
          try {
            const result = await executeDocBlock({ scope, docs: [{ group, name: relation, reason }] });
            docListCache.delete(scope);
            sendJson(res, result.summary.failed > 0 ? 500 : 200, result);
          } catch (error) {
            sendDocEditError(res, error);
          }
        })),
        [scope],
      );
      return;
    }

    if (p === '/doc/delete' && req.method === 'POST') {
      // 删除文档（2026-11-13）。两段式：
      //   ├─ `dryRun: true`（确认弹窗打开时）→ **read 通道**，回答「源文件会不会一起没 / 有没有未结束的草稿 /
      //   │   是不是数据源同步下来的」。走写锁会让「导入进行中」时弹窗一直转圈，而它只读、不写。
      //   └─ 真正删除 → 写通道 + scope 写锁；删除**没有回滚**，所以预检在模块内按当前状态重跑一遍，
      //       不信任前端传来的结论（两次判定之间档案可能已被别处删掉）。
      const body = await readJsonBody(req) as Record<string, unknown> | undefined;
      const scope = resolveScope(requestConfig, typeof body?.scope === 'string' ? body.scope : '');
      if (authScopes !== null && !scopeAllowed(authScopes, scope)) {
        rejectScopeViolation(res, scope, p);
        return;
      }
      if (typeof body?.group !== 'string' || typeof body.relation !== 'string') {
        sendJson(res, 400, { ok: false, code: 'DOC_ID_INVALID', error: '缺少删除参数（group / relation）' });
        return;
      }
      const target = { scope, group: body.group, relation: body.relation };
      if (body?.dryRun === true) {
        // 预检是读通道（不排队写锁），视图名必须在这里挡：否则返回 200「不存在」假回执
        if (rejectIfScopeView(res, scope, 'doc-delete-precheck', requestConfig)) return;
        await getSharedOperationCoordinator().submit(
          { operation: 'doc-delete-precheck', params: { scope } },
          () => runWithConfigSnapshot(requestConfig, () => {
            try {
              sendJson(res, 200, precheckDocDelete(target));
            } catch (error) {
              sendDocEditError(res, error);
            }
          }),
          [scope],
          'read',
        );
        return;
      }
      if (rejectIfScopeReadonly(res, scope, 'http:/api/doc/delete')) return;
      await getSharedOperationCoordinator().submit(
        { operation: 'doc-relation-delete', params: { scope } },
        () => runWithConfigSnapshot(requestConfig, () => withScopeWriteLock(scope, 'doc-relation-delete', async () => {
          try {
            const result = await deleteDocument({
              ...target,
              wikiDelete: body.wikiDelete !== false,
            });
            // 删掉的是一条文档记录：列表缓存与树计数必须失效，否则左树还挂着这篇
            docListCache.delete(scope);
            sendJson(res, 200, result);
          } catch (error) {
            docListCache.delete(scope);
            sendDocEditError(res, error);
          }
        })),
        [scope],
      );
      return;
    }
    if (p === '/doc/wiki-writeback' && req.method === 'GET') {
      // 预检（2026-12-07）：弹窗打开时回答「写到哪 / 现在一致不一致 / 有没有草稿挡着」。
      // 走 read 通道 —— 只读、不写盘，导入进行中也该秒回（与 doc/delete 的 dryRun 同口径）。
      const scope = resolveScope(requestConfig, url.searchParams.get('scope') ?? '');
      if (rejectIfScopeView(res, scope, 'doc-wiki-writeback-precheck', requestConfig)) return;
      const group = url.searchParams.get('group') ?? '';
      const relation = url.searchParams.get('relation') ?? '';
      await getSharedOperationCoordinator().submit(
        { operation: 'doc-wiki-writeback-read', params: { scope } },
        () => runWithConfigSnapshot(requestConfig, () => {
          try {
            sendJson(res, 200, precheckDocWikiWriteback({ scope, group, relation }));
          } catch (error) {
            sendDocEditError(res, error);
          }
        }),
        [scope],
        'read',
      );
      return;
    }
    if (p === '/doc/wiki-writeback' && req.method === 'POST') {
      // 执行（2026-12-07）：用 KB 正文覆盖这一篇的 wiki 文件。纯单向导出，
      // 不写索引、不动关系元数据 —— 写锁只为串行化同 scope 的文件写入。
      const body = await readJsonBody(req) as Record<string, unknown> | undefined;
      const scope = resolveScope(requestConfig, typeof body?.scope === 'string' ? body.scope : '');
      if (authScopes !== null && !scopeAllowed(authScopes, scope)) {
        rejectScopeViolation(res, scope, p);
        return;
      }
      if (rejectIfScopeView(res, scope, 'doc-wiki-writeback', requestConfig)) return;
      if (rejectIfScopeReadonly(res, scope, 'http:/api/doc/wiki-writeback')) return;
      await getSharedOperationCoordinator().submit(
        { operation: 'doc-wiki-writeback', params: { scope } },
        () => runWithConfigSnapshot(requestConfig, () => withScopeWriteLock(scope, 'doc-wiki-writeback', async () => {
          try {
            if (typeof body?.group !== 'string' || typeof body.relation !== 'string') {
              sendJson(res, 400, {
                ok: false, code: 'DOC_ID_INVALID', error: '缺少回写参数（group / relation）',
              });
              return;
            }
            sendJson(res, 200, writebackDocToWiki({ scope, group: body.group, relation: body.relation }));
          } catch (error) {
            sendDocEditError(res, error);
          }
        })),
        [scope],
      );
      return;
    }
    if (p === '/doc/fix-diagram' && req.method === 'POST') {
      /*
       * AI 修复图表源码（2026-12-11）：**纯转换**——不读 KB、不写 KB、不写索引、不留会话。
       * 应用（KB 正文 + 向量 + wiki）由前端在拿到修正源码并本地校验通过后走 `ki_sync_relation`，
       * 因此这里不取 scope 写锁（避免一次模型调用把整库写操作串行十几秒）。
       *
       * 仍按写能力 + 只读库/视图门禁：它会烧模型额度，且调用方紧接着就要落库。
       */
      const body = await readJsonBody(req) as Record<string, unknown> | undefined;
      const scope = resolveScope(requestConfig, typeof body?.scope === 'string' ? body.scope : '');
      if (authScopes !== null && !scopeAllowed(authScopes, scope)) {
        rejectScopeViolation(res, scope, p);
        return;
      }
      if (rejectIfScopeView(res, scope, 'doc-fix-diagram', requestConfig)) return;
      if (rejectIfScopeReadonly(res, scope, 'http:/api/doc/fix-diagram')) return;
      const normalized = normalizeDiagramFixInput(body);
      if (!normalized.ok) {
        sendJson(res, diagramFixHttpStatus(normalized.code), normalized);
        return;
      }
      const result = await fixDiagramSource(normalized.value, requestConfig, {
        ...(requestConfig._configPath ? { configPath: requestConfig._configPath } : {}),
      });
      sendJson(res, result.ok ? 200 : diagramFixHttpStatus(result.code), result);
      return;
    }
    if (p === '/asset' && req.method === 'GET') {
      // 附件读取改走 `read` 通道（2026-10-13）：导入的附件复制已原子化
      //（临时文件 + rename，见 import.ts::collectAndCopyAssets）⇒ 并发读要么见旧文件、
      // 要么见新文件，不会读到半写；目录被 scope/group 删除时读侧得 404（fail-loud 可接受）。
      // 此前按 write 入队 ⇒ 导入/向量化长任务期间浏览页图片同样排在队尾（同类缺陷一并修）。
      const scopeRaw = url.searchParams.get('scope') ?? '';
      const effectiveScope = resolveScope(requestConfig, scopeRaw);
      await getSharedOperationCoordinator().submit(
        { operation: 'asset-read-api', params: { scope: effectiveScope } },
        () => runWithConfigSnapshot(requestConfig, () => handleAsset(res, url)),
        [effectiveScope],
        'read',
      );
      return;
    }
    if (p === '/import/config' && req.method === 'GET') {
      const scope = resolveScope(requestConfig, url.searchParams.get('scope') ?? '');
      await getSharedOperationCoordinator().submit(
        { operation: 'import-config', params: { scope } },
        () => runWithConfigSnapshot(requestConfig, () => handleImportConfig(res, url, requestConfig)),
        [scope],
      );
      return;
    }
    if (p === '/import/upload' && req.method === 'POST') return void (await handleImportUpload(req, res, authScopes, operator));
    if (p === '/import/upload-status' && req.method === 'GET') return void handleImportUploadStatus(res, url, authScopes);
    if (p === '/import/run' && req.method === 'POST') return void (await handleImportRun(req, res, authScopes, operator));
    if (p === '/import/preflight' && req.method === 'POST') return void handleImportPreflight(req, res, authScopes);
    if (p === '/import/status' && req.method === 'GET') return void (await handleImportStatus(res, url, authScopes));
    if (p === '/import/cancel' && req.method === 'POST') return void (await handleImportCancel(req, res, authScopes));
    if (p === '/import/incomplete' && req.method === 'GET') {
      // 任务中心「重试未完成」入口的只读判据（2026-10-13）：只读清单文件 + 源目录存在性，
      // 不打开引擎、不写元数据 ⇒ 走 `read` 通道（导入/向量化期间不被排队，与 /doc/get 同口径）。
      const incompleteScope = resolveScope(requestConfig, url.searchParams.get('scope') ?? '');
      await getSharedOperationCoordinator().submit(
        { operation: 'import-incomplete-api', params: { scope: incompleteScope } },
        () => runWithConfigSnapshot(requestConfig, () => handleImportIncomplete(res, incompleteScope)),
        [incompleteScope],
        'read',
      );
      return;
    }
    if (p === '/import/retry-incomplete' && req.method === 'POST') return void (await handleImportRetryIncomplete(req, res, authScopes, requestConfig, operator));
    if (p === '/datasource/list' && req.method === 'GET') return void handleDatasourceList(res, url, requestConfig, authScopes);
    if (p === '/datasource/detail' && req.method === 'GET') return void handleDatasourceDetail(res, url, requestConfig, authScopes);
    if (p === '/datasource/sync' && req.method === 'POST') return void (await handleDatasourceSync(req, res, authScopes, requestConfig, operator));
    if (p === '/datasource/schedule' && req.method === 'POST') return void (await handleDatasourceSchedule(req, res, authScopes, requestConfig));
    if (p === '/datasource/add-remote' && req.method === 'POST') return void (await handleDatasourceAddRemote(req, res, authScopes, requestConfig, operator));
    if (p === '/datasource/update' && req.method === 'POST') return void (await handleDatasourceUpdate(req, res, authScopes, requestConfig));
    if (p === '/datasource/remove' && req.method === 'POST') return void (await handleDatasourceRemove(req, res, authScopes, requestConfig));
    if (p === '/import/prune' && req.method === 'POST') return void (await handleImportPrune(req, res, authScopes, requestConfig));
    if (p === '/datasource/prune' && req.method === 'POST') return void (await handleDatasourcePrune(req, res, authScopes, requestConfig));
    if (p === '/wiki-sync/preview' && req.method === 'GET') return void handleWikiSyncPreview(res, url, requestConfig);
    if (p === '/wiki-sync/enable' && req.method === 'POST') return void (await handleWikiSyncEnable(req, res, requestConfig, operator));
    if (p === '/wiki-sync/export' && req.method === 'POST') return void (await handleWikiSyncExport(req, res, requestConfig, operator));
    if (p === '/restore/run' && req.method === 'POST') return void (await handleRestoreRun(req, res, authScopes, requestConfig, operator));
    if (p === '/restore/status' && req.method === 'GET') return void (await handleJobStatus(res, url, authScopes));
    if (p === '/restore/cancel' && req.method === 'POST') return void (await handleJobCancel(req, res, authScopes));
    if (p === '/tasks' && req.method === 'GET') return void handleTaskList(res, url, requestConfig, authScopes);
    if (p.startsWith('/tasks/') && req.method === 'GET') return void handleTaskDetail(res, p.slice('/tasks/'.length), requestConfig, authScopes);
    if (p === '/vector/status' && req.method === 'GET') return void handleVectorStatus(res, url, requestConfig);
    if (p === '/vector/status/refresh' && req.method === 'POST') return void (await handleVectorStatusRefresh(req, res, requestConfig));
    if (p === '/vector/optimize' && req.method === 'POST') return void (await handleVectorOptimize(req, res, authScopes, requestConfig));
    // ════════ chat 模块（REQ-20260924-001 · SR-01 独占挂载点）════════
    // 单行挂载：/api/chat/* 全部路由由 chat-routes.ts 内部处理（本文件已 1065 行，不再逐条加分支）
    // 越权白名单：API-02/04/14（带 scope 参数的 GET）仍须登记在上方只读接口列表
    // ════════ 知识治理（REQ-20261113-004 · S-06 独占挂载点）════════
    // 单行挂载：/api/governance/* 全部由 governance-http.ts 内部处理；
    // 30 条路由必须同步登记在 auth/route-permissions.ts，否则 matchRoute 判 unknown → 404。
    if (await handleGovernanceRoutes(req, res, url, { authScopes, operator })) return;
    if (await handleChatRoutes(req, res, url, {
      authScopes,
      /*
       * 只读 Token 的对话通道同样收窄（2026-11-25 · #96）：chat 的工具面由
       * `chat/retrieval/tool-loop.ts` 用 `canUseTool(capabilities, name)` 过滤，
       * 而 token 身份的 `capabilities` 是固定的 `TOKEN_CAPABILITIES`（含 knowledge.write），
       * 不收窄的话只读 Token 仍能借对话驱动 `ki_store` 等写工具。
       * ⚠️ 不动 role：token 没有 userId，降级成 'viewer' 会让会话读取在
       *    `chat-routes.ts` 的归属校验处直接 403（会话列表 / 详情全不可用）。
       */
      capabilities: principal.kind === 'token' && principal.readOnly
        ? withoutWriteCapabilities(capabilities)
        : capabilities,
      userId: principal.kind === 'session' ? principal.userId : undefined,
      role: principal.kind === 'session' ? principal.role : 'admin',
      configSnapshot: requestConfig,
    })) return;
    sendJson(res, 404, { ok: false, error: `Not Found: /api${p}` });
  } catch (err) {
    /*
     * 响应头已发出（SSE / 流式分支出错）时**不能再写 JSON**：二次 `writeHead` 抛
     * ERR_HTTP_HEADERS_SENT，而这里已是最后一道 catch，异常逃出去就是 unhandledRejection
     * → 整个 daemon 退出（2026-11-20 实测复现，见 `.debug/find-stream-error-20261120/`）。
     * 错误正文由流式分支自己以事件下发，这里只收尾。
     */
    if (res.headersSent) {
      console.error(`[api] 响应头已发出后仍走了统一错误出口：${(err as Error)?.message ?? String(err)}`);
      if (!res.writableEnded) res.end();
      return;
    }
    // status 允许 handler 表达「服务在、但这个检查暂时给不出结果」（503），
    // 而不是一律压成 400 客户端错误。
    const e = err as Error & { code?: string; status?: number };
    sendJson(res, e.status ?? 400, { ok: false, error: e.message, code: e.code ?? 'API_ERROR' });
  }
}

// ─── Wiki 回写一键开启 / 首次全量导出（REQ-20261223-001） ─────────────

/** 管理端：某 scope 下的 wiki-export 任务闸门（防同 scope 重复起导出） */
const wikiExportGates = new Map<string, string>();

/**
 * GET /api/wiki-sync/preview?scope= —— 预检（只读，不写盘）。
 * 由路由表 `adminOnly` 管理员门禁 + `queryScoped` 越权校验兜住。
 */
function handleWikiSyncPreview(res: http.ServerResponse, url: URL, requestConfig: KiConfig): void {
  try {
    const scope = resolveScopeForWikiSync(url.searchParams.get('scope') ?? '', requestConfig);
    if (!scope) return;
    if (rejectIfScopeView(res, scope, 'wiki-sync-preview', requestConfig)) return;
    sendJson(res, 200, previewWikiSyncEnable(scope, requestConfig));
  } catch (error) {
    sendDocEditError(res, error);
  }
}

/** 解析请求里的 scope：非法/缺省统一 400 BAD_SCOPE（避免 resolveScope 抛裸错变 500） */
function resolveScopeForWikiSync(raw: unknown, config: KiConfig): string | null {
  const s = typeof raw === 'string' ? raw.trim() : '';
  try {
    return resolveScope(config, s);
  } catch (err) {
    throw new DocumentEditError(400, 'BAD_SCOPE', (err as Error).message);
  }
}

/**
 * 起一个 wiki-export 异步任务（开启成功后首次导出 / 失败后重试导出共用）。
 * 返回 `{ ok:true, taskId, state }` 或 `{ ok:false, status, code, error, taskId? }`，由调用方拼最终响应。
 */
function startWikiExportTask(
  scope: string,
  requestConfig: KiConfig,
  operator: TaskOperator,
):
  | { ok: true; taskId: string; state: 'queued' }
  | { ok: false; status: number; code: string; error: string; taskId?: string } {
  const gate = wikiExportGates.get(scope);
  if (gate) {
    return {
      ok: false, status: 409, code: 'WIKI_EXPORT_ALREADY_RUNNING',
      error: '该知识库已有 Wiki 导出任务在排队或执行中', taskId: gate,
    };
  }
  const taskId = crypto.randomUUID();
  wikiExportGates.set(scope, taskId);
  let task: TaskReporter;
  try {
    task = createTaskReporter(requestConfig, {
      id: taskId, source: 'web', operator, operation: 'wiki-export', scope,
    });
  } catch (err) {
    wikiExportGates.delete(scope);
    return {
      ok: false, status: 503, code: 'TASK_REGISTRY_UNAVAILABLE',
      error: `后台任务状态登记失败，任务未启动：${(err as Error).message}`,
    };
  }
  task.update({ params: toWikiExportParamSnapshot() });

  /*
   * 用 coordinator 同 scope 队列串行（与导入/写入互斥），但不套 `runWithConfigSnapshot`：
   * 开启动作刚写入 wikiSync 配置，任务必须读磁盘最新配置（见 runWikiExportForScope）。
   */
  void getSharedOperationCoordinator().submit(
    { operation: 'wiki-export', params: { scope } },
    async () => {
      task.update({ state: 'running', startedAt: Date.now(), phase: 'export' });
      try {
        const r = runWikiExportForScope(scope, (done, total) => task.progress({ phase: 'export', done, total }));
        if (!r.ok) {
          task.finish('failed', {
            errorCode: 'WIKI_EXPORT_FAILED',
            error: r.error ?? 'Wiki 导出失败',
            result: toWikiExportResultSnapshot(r.stats),
          });
          return;
        }
        const partial = r.stats.failed > 0;
        task.finish(partial ? 'partial' : 'succeeded', {
          result: toWikiExportResultSnapshot(r.stats),
        });
      } finally {
        wikiExportGates.delete(scope);
      }
    },
    scope,
  ).catch((err) => {
    wikiExportGates.delete(scope);
    try {
      task.finish('failed', { errorCode: 'WIKI_EXPORT_FAILED', error: (err as Error).message });
    } catch { /* 台账写失败只能放弃 */ }
  });

  return { ok: true, taskId, state: 'queued' };
}

/**
 * POST /api/wiki-sync/enable { scope } —— 开启 Wiki 回写并起首次全量导出任务。
 * 仅管理员本人（路由 `adminOnly`）可调；数据源冲突在写配置前拒绝（enableWikiSyncForScope 内）。
 */
async function handleWikiSyncEnable(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  requestConfig: KiConfig,
  operator: TaskOperator,
): Promise<void> {
  const body = await readJsonBody(req) as Record<string, unknown> | undefined;
  try {
    const scope = resolveScopeForWikiSync(body?.scope, requestConfig);
    if (!scope) return;
    if (rejectIfScopeView(res, scope, 'wiki-sync-enable', requestConfig)) return;
    const enabled = await enableWikiSyncForScope(scope);
    // 已开启（幂等命中）：不重复起导出任务，直接把当前状态返回
    if (!enabled.changed) {
      sendJson(res, 200, { ...enabled, taskId: null, alreadyEnabled: true });
      return;
    }
    const started = startWikiExportTask(scope, requestConfig, operator);
    if (!started.ok) {
      /*
       * 配置已写入成功：HTTP 返回 200 + 空 taskId + taskWarning（不能用 4xx —— 前端 req()
       * 会对非 2xx 抛错、弹窗显示"开启失败"，与实际已生效的开启状态矛盾）。
       * 另一在跑的导出任务 id 通过 taskId 回传占位，前端可提示等待。
       */
      sendJson(res, 200, {
        ...enabled,
        taskId: started.taskId ?? null,
        state: 'queued' as const,
        alreadyEnabled: false,
        taskWarning: started.error,
      });
      return;
    }
    sendJson(res, 200, {
      ...enabled, taskId: started.taskId, state: started.state, alreadyEnabled: false,
    });
  } catch (error) {
    sendDocEditError(res, error);
  }
}

/** POST /api/wiki-sync/export { scope } —— 重试全量导出（仅管理员本人） */
async function handleWikiSyncExport(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  requestConfig: KiConfig,
  operator: TaskOperator,
): Promise<void> {
  const body = await readJsonBody(req) as Record<string, unknown> | undefined;
  try {
    const scope = resolveScopeForWikiSync(body?.scope, requestConfig);
    if (!scope) return;
    if (rejectIfScopeView(res, scope, 'wiki-sync-export', requestConfig)) return;
    const ready = assertWikiExportReady(scope);
    const started = startWikiExportTask(scope, requestConfig, operator);
    if (!started.ok) {
      sendJson(res, started.status, {
        ok: false, code: started.code, error: started.error,
        ...(started.taskId ? { taskId: started.taskId } : {}),
      });
      return;
    }
    sendJson(res, 200, { ok: true, scope, taskId: started.taskId, state: started.state, wikiRoot: ready.wikiRoot });
  } catch (error) {
    sendDocEditError(res, error);
  }
}

function sendDocEditError(res: http.ServerResponse, error: unknown): void {
  if (error instanceof DocumentEditError) {
    sendJson(res, error.status, { ok: false, code: error.code, error: error.message,
      ...(error.details ? { details: error.details } : {}) });
    return;
  }
  sendJson(res, 500, { ok: false, code: 'DOC_EDIT_FAILED', error: (error as Error).message });
}

// ─── GET /api/import/config ──────────────────────────

async function handleImportConfig(res: http.ServerResponse, url: URL, requestConfig: KiConfig): Promise<void> {
  const scope = resolveScope(requestConfig, url.searchParams.get('scope') ?? '');
  const importConfig = getScopeImportConfig(requestConfig, scope);
  let vectorDimension: { configured: number; persisted?: number; compatible: boolean | null; error?: string };
  try {
    const snapshot = await refreshVectorDimensionSnapshot(requestConfig, scope);
    vectorDimension = {
      configured: snapshot.configured,
      ...(snapshot.persisted !== undefined ? { persisted: snapshot.persisted } : {}),
      compatible: snapshot.state === 'unknown' ? null : snapshot.state === 'compatible',
      ...(snapshot.error ? { error: snapshot.error } : {}),
    };
  } catch (error) {
    vectorDimension = { configured: requestConfig.embedding.dimension, compatible: null, error: (error as Error).message };
  }
  sendJson(res, 200, {
    ok: true,
    scope,
    extensions: resolveImportExtensions(requestConfig, scope),
    maxFileSize: importConfig?.maxFileSize ?? DEFAULT_MAX_FILE_SIZE_BYTES,
    assets: importConfig?.assets !== false,
    assetExtensions: ASSET_EXTENSIONS,
    maxAssetSize: importConfig?.maxAssetSize ?? DEFAULT_MAX_ASSET_SIZE,
    maxRequestBody: MAX_BODY,
    vectorDimension,
  });
}

// ─── GET /api/health ──────────────────────────────────

async function handleHealth(res: http.ServerResponse): Promise<void> {
  const config = loadConfig();
  let timer: NodeJS.Timeout | undefined;
  // 不复用 mcp-tools/util 的 withTimeout：它抛 ToolTimeoutError，文案面向 MCP 工具调用，
  // 原样进 API 响应会让前端显示「工具 … 执行超过 …」。定时器仍需显式清理，否则每次
  // 探活都会在 daemon 里留一个挂到 deadline 的句柄。
  const report = await Promise.race([
    // 高频轮询接口：批大小探测（一次真实批量 embedding 请求）与预算都不适合放在这里。
    runHealthCheck(config, { embeddingFailure: 'warn', embeddingProbe: HEALTH_PROBE, checkCollectionDimensions: false, checkEmbeddingBatchSize: false }),
    new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(Object.assign(
          new Error(`健康检查未在 ${HEALTH_TIMEOUT_MS / 1000}s 内完成`),
          { code: 'HEALTH_CHECK_TIMEOUT', status: 503 },
        )),
        HEALTH_TIMEOUT_MS,
      );
      timer.unref?.();
    }),
  ]).finally(() => clearTimeout(timer));
  sendJson(res, 200, { ok: true, report });
}

// ─── GET /api/tasks ───────────────────────────────────

/**
 * 任务记录列表（task-registry 落盘的任务文件）。
 * 前端顶栏任务徽标、任务页、总览健康项共用；按 scope 授权过滤。
 */
function handleTaskList(res: http.ServerResponse, url: URL, config: KiConfig, authScopes: string[] | null): void {
  const raw = Number(url.searchParams.get('limit') ?? '100');
  const limit = Number.isFinite(raw) ? Math.min(Math.max(1, Math.floor(raw)), 500) : 100;
  /**
   * ★ `total` 必须取**授权过滤后、分页前**的真实条数（2026-11-02）。
   *   旧实现把 `limit` 直接传给 `listTaskRecords`（内部先 slice）⇒ total 恒等于页大小，
   *   与内部 RPC 的口径（`:566` 传完整列表、total 取过滤后长度）不一致。
   *   保留期只有 1 小时时任务很少过百，这个失真基本看不见；改成 7 天后列表常超 100：
   *   页头「共 100 个任务」直接说谎，`TasksPage` 的截断判据（`total > tasks.length`）也恒为 false、
   *   截断提示永不出现。与 `/api/doc/list` 的 S0-2 修复同口径：total=真实匹配数，列表=当前页。
   *   `listTaskRecords` 不再有内部 2000 条显示上限（2026-12-28）：`total` 即真实有效条数。
   *   传 limit 与否不改变 IO——该函数本来就要遍历并解析全部任务文件。
   */
  let visible = listTaskRecords(config);
  if (authScopes !== null) visible = visible.filter((task) => scopeAllowed(authScopes, task.scope));
  const total = visible.length;
  /**
   * 列表只回计数，不回明细（code-review P1-3）：`AppShell` 每 3–15s 拉 200 条，
   * 每条最多 20+20 条明细（~4KB），而列表行只用 `result.files` 的计数。
   * 明细由 `/api/tasks/:id` 单独提供。
   */
  const summarized = visible.slice(0, limit).map((task) => {
    if (!task.result || (!task.result.duplicates && !task.result.conflicts)) return task;
    const { duplicates: _duplicates, conflicts: _conflicts, ...rest } = task.result;
    return { ...task, result: rest };
  });
  sendJson(res, 200, { ok: true, tasks: summarized, total, retainedForMs: TASK_TTL_MS });
}

/** 单个任务详情；记录已被 TTL 清理时返回 404，由前端提示重新发起。 */
function handleTaskDetail(res: http.ServerResponse, id: string, config: KiConfig, authScopes: string[] | null): void {
  if (!/^[A-Za-z0-9-]{1,128}$/.test(id)) {
    sendJson(res, 400, { ok: false, error: '任务 id 非法' });
    return;
  }
  const task = getTaskRecord(config, id);
  if (!task) {
    sendJson(res, 404, { ok: false, error: 'task not found（记录可能已过期清理）' });
    return;
  }
  if (authScopes !== null && !scopeAllowed(authScopes, task.scope)) {
    rejectScopeViolation(res, task.scope, '/tasks');
    return;
  }
  sendJson(res, 200, { ok: true, task });
}

// ─── POST /api/vector/optimize（S-01，REQ-20261009-003）──────────────────────

/**
 * 触发索引整理（optimize）= **重试入口**。
 *
 * 语义要点：
 *   - 在 **daemon 进程内**执行 ⇒ 不受"daemon 持锁导致 CLI 无法整理"的影响（与 `ki index-optimize` 互补）；
 *   - 经 coordinator 以 **`engine-only`** 入队（`kindForOperation('vector-optimize')` 已登记，
 *     且此处**显式传参**双保险）⇒ 与写任务互斥、**被 read 旁路**（不阻塞页面）；
 *   - 超时 = **中断**：由 `optimizeVectorIndex` 内部判定并返回 `degraded`，handler 照常 resolve
 *     ⇒ 队列槽不会被整理占死（R8 的教训：超时必须包在 handler 内的**同一 promise 链**上）；
 *   - 失败返回 `ok:false` + `degraded`（不判失败任务、不引导重建/清库）。
 */
async function handleVectorOptimize(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  authScopes: string[] | null,
  config: KiConfig,
): Promise<void> {
  const body = (await readJsonBody(req)) as
    | { scope?: string; concurrency?: number; timeoutMs?: number }
    | undefined;
  // scope 越权校验：鉴权模式下校验 body.scope（缺省 'default'，与工具缺省一致）
  if (authScopes !== null) {
    const rawScope = body?.scope;
    const effectiveScope = rawScope && rawScope.trim() ? rawScope.trim() : 'default';
    if (!scopeAllowed(authScopes, effectiveScope)) {
      rejectScopeViolation(res, effectiveScope, '/vector/optimize');
      return;
    }
  }
  const scope = resolveScope(config, typeof body?.scope === 'string' ? body.scope : '');
  const result = await getSharedOperationCoordinator().submit(
    { operation: 'vector-optimize', params: { scope } },
    () => runWithConfigSnapshot(config, () => optimizeVectorIndex(scope, {
      ...(typeof body?.concurrency === 'number' ? { concurrency: body.concurrency } : {}),
      ...(typeof body?.timeoutMs === 'number' ? { timeoutMs: body.timeoutMs } : {}),
    })),
    [scope],
    // ★ 显式传 kind：不依赖 `kindForOperation` 推导（评审 #1：新 operation 缺省落 write 会把读挡回去）
    'engine-only',
  );
  const outcome = result.result as Awaited<ReturnType<typeof optimizeVectorIndex>>;
  // outcome 自身含 ok（联合类型），勿再重复声明
  sendJson(res, 200, { action: 'vector-optimize', scope, ...outcome });
}

// ─── GET/POST /api/vector/status ──────────────────────

/** 只读最近一次确认的向量维度快照（不打开 zvec）；缺失/过期返回 unknown，由前端决定是否刷新。 */
function handleVectorStatus(res: http.ServerResponse, url: URL, config: KiConfig): void {
  const scope = resolveScope(config, url.searchParams.get('scope') ?? '');
  sendJson(res, 200, { ok: true, status: readVectorDimensionSnapshot(config, scope) });
}

/** 真实探测 zvec 集合维度并落盘快照（前端「重新检查」或快照过期时调用）。 */
async function handleVectorStatusRefresh(req: http.IncomingMessage, res: http.ServerResponse, config: KiConfig): Promise<void> {
  const body = (await readJsonBody(req)) as { scope?: string } | undefined;
  const scope = resolveScope(config, typeof body?.scope === 'string' ? body.scope : '');
  const status = await refreshVectorDimensionSnapshot(config, scope);
  sendJson(res, 200, { ok: true, status });
}

// ─── GET /api/search-config ──────────────────────────

/** 只暴露前端初始化语义检索控件所需的非敏感默认值。 */
function handleSearchConfig(res: http.ServerResponse, config: KiConfig): void {
  sendJson(res, 200, {
    ok: true,
    timeout: (config.embedding.queryTimeoutMs ?? DEFAULT_QUERY_EMBED_TIMEOUT_MS) / 1000,
  });
}

// ─── GET /api/tags ──────────────────────────────────────

async function handleTags(res: http.ServerResponse, url: URL): Promise<void> {
  const scopeRaw = url.searchParams.get('scope') ?? '';
  const requestConfig = loadConfig();
  // ★ R8 二期（REQ-20261009-003）：tag 列表要打开/扫描 zvec Collection，属"可失败的辅助读"——
  //   引擎被占（残留进程持 flock）时会长时间挂住，把该 scope 的队列槽占死。
  //   超时上界必须包在**本 handler 内部**：coordinator 的 release() 在 handler 返回后才执行，
  //   只在 HTTP 响应层超时的话 submit 不会 resolve，队列槽照旧占死（等于没修）。
  //
  //   ⚠️ 超时的**覆盖面**（勿夸大）：只覆盖"handler 开始执行后引擎不响应"。
  //   本任务按 `kindForOperation('tag-list') = 'write'` 入队（tags 要打开 zvec，不得与写并发），
  //   因此**导入/向量化长任务期间请求会排在队尾**——排队段不计入这 5s（那属 R9 的占比/kind 议题）。
  //
  //   ⚠️ 降级形态与 /vector/status/refresh **有意相反**（勿"统一"）：
  //   - refresh 有"上次快照"可给 → `ok:true` + 陈旧数据 + degraded 标记；
  //   - tags 没有可信快照（返回 `tags:[]` 会冒充"查询结果为空"）→ 必须 `ok:false`
  //     （与既有失败路径同形）。前端三处调用点（SearchPage / ImportPage / WritePage）
  //     均以 `if (res.ok)` 守卫：不 ok 时**保留现有标签、静默不刷新**——
  //     符合 N9（呈现为"未知"而非"故障"，不触发重建/清库引导）。
  //
  //   ⚠️ 两个 `degraded` 不同形状，勿混：响应体的 `degraded` 是 `{reason:'timeout',waitedMs}`
  //   （与 refresh 对齐）；`TagListResult.degraded` 是 **boolean**（"向量服务不可用"，见 tag.ts），
  //   **不得** `{...result}` 直接透传，否则前端按对象读 `degraded.reason` 会得到 undefined。
  const timeoutError = `引擎未在 ${TAG_LIST_TIMEOUT_MS / 1000}s 内响应，本次未取到 tag 列表（状态未知，非故障）`;

  /*
   * 视图：**合并各成员库的 tag 并累加计数**（与 MCP `ki_tag_list` 同口径）。
   *
   * 不补这一段的话，检索页顶栏选中视图后 `fetchTags(<视图名>)` 会走到
   * `vectorListTags(视图名)` —— 那个 Collection 不存在，返回 `tags: []`，
   * 于是「按 tag 过滤」的下拉在视图模式下永远是空的（而实际每个成员库都有 tag）。
   */
  let viewTargets;
  try {
    viewTargets = resolveScopeTargets(requestConfig, scopeRaw);
  } catch (err) {
    sendJson(res, 400, { ok: false, error: (err as Error).message, tags: [], scope: scopeRaw });
    return;
  }
  if (isViewRequest(viewTargets)) {
    const viewName = viewTargets.views[0];
    if (viewTargets.scopes.length === 0) {
      sendJson(res, 200, {
        ok: false,
        error: `视图 ${viewName} 没有可用的成员库`,
        tags: [],
        scope: viewName,
        skipped: viewTargets.skipped,
      });
      return;
    }
    const merged = new Map<string, { tag: string; count: number; scopes: string[] }>();
    const skipped: { scope: string; reason: string }[] = [...viewTargets.skipped];
    let succeeded = 0;
    /*
     * ★ **整体时间预算**（不是逐成员各自 5s）。
     *   逐成员给满 5s 时，12 个成员的视图最坏 = 60s，而 tag 列表只是"刷新下拉"的
     *   辅助读 —— 浏览器早就断开、队列槽被占死。预算耗尽即停止，剩余成员进 skipped，
     *   前端按 `ok:true` + 已有结果渲染（比挂 1 分钟好）。
     */
    const deadline = Date.now() + VIEW_TAGS_BUDGET_MS;
    for (const member of viewTargets.scopes) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        skipped.push({ scope: member, reason: `视图 tag 合并超出 ${VIEW_TAGS_BUDGET_MS}ms 预算，未查询该成员` });
        continue;
      }
      const outcome = await withTimeoutFallback(
        executeTagList({ scope: member }),
        (): TagListResult => ({ ok: false, error: timeoutError }),
        Math.min(TAG_LIST_TIMEOUT_MS, remaining),
      );
      if (outcome.timedOut) {
        skipped.push({ scope: member, reason: timeoutError });
        continue;
      }
      if (!outcome.value.ok) {
        skipped.push({ scope: member, reason: outcome.value.error });
        continue;
      }
      succeeded += 1;
      for (const t of outcome.value.tags) {
        const hit = merged.get(t.tag);
        if (hit) {
          hit.count += t.count;
          if (!hit.scopes.includes(member)) hit.scopes.push(member);
        } else {
          merged.set(t.tag, { tag: t.tag, count: t.count, scopes: [member] });
        }
      }
    }
    // 一个成员都没成功：保持「状态未知，非故障」语义（ok:false，前端保留现有标签）
    if (succeeded === 0) {
      sendJson(res, 200, {
        ok: false,
        error: `视图 ${viewName} 的成员库均未取到 tag 列表`,
        tags: [],
        scope: viewName,
        skipped,
      });
      return;
    }
    const tags = [...merged.values()].sort((a, b) => b.count - a.count || a.tag.localeCompare(b.tag));
    sendJson(res, 200, {
      ok: true,
      tags,
      scope: viewName,
      view: viewName,
      members: viewTargets.scopes,
      ...(skipped.length > 0 ? { skipped } : {}),
    });
    return;
  }

  const scope = resolveScope(requestConfig, scopeRaw);
  const outcome = await withTimeoutFallback(
    executeTagList({ scope }),
    // 超时时 value 一定来自本 fallback（哨兵以 race 实际结果为准）→ 下方 timedOut 分支据此必然 ok:false；
    // 这里不再返回 `degraded: true`：响应标记只由 timedOut 决定，避免与工具层 boolean 同名混淆。
    (): TagListResult => ({ ok: false, error: timeoutError }),
    TAG_LIST_TIMEOUT_MS,
  );
  if (outcome.timedOut) {
    process.stderr.write(
      `[kisearch][api:/tags] 引擎未在 ${TAG_LIST_TIMEOUT_MS / 1000}s 内响应（等待 ${outcome.waitedMs}ms），`
      + '已按"本次未取到"返回并放行该 scope 队列；底层扫描仍在后台继续。\n',
    );
    sendJson(res, 200, {
      ok: false,
      error: timeoutError,
      tags: [],
      scope,
      degraded: { reason: 'timeout' as const, waitedMs: outcome.waitedMs },
    });
    return;
  }
  const result = outcome.value;
  if (!result.ok) {
    // 既有失败路径（如"向量服务暂不可用"）：按原样返回，**不**透传 `result.degraded`（boolean）
    sendJson(res, 200, { ok: false, error: result.error, tags: [], scope });
    return;
  }
  // FIX-4：不再过滤任何"保留名"——三个内建 tag 已取消，用户手动打的同名标签应正常显示
  sendJson(res, 200, { ok: true, tags: result.tags, scope });
}

// ─── GET /api/atlas/* （REQ-20261120-003）─────────────

/** 统一错误出口：带 code/hint，便于页面与 agent 按码分支 */
function sendAtlasError(res: http.ServerResponse, err: unknown): void {
  if (err instanceof AtlasError) {
    sendJson(res, atlasHttpStatus(err.code), { ok: false, code: atlasCodeName(err.key), error: err.message, hint: err.hint });
    return;
  }
  sendJson(res, 500, { ok: false, error: (err as Error).message });
}

async function handleAtlasStatus(res: http.ServerResponse, scope: string): Promise<void> {
  try {
    const st = readStatus(scope);
    // 字段摊平：与 `ki atlas status --json` 同构（页面状态栏与 CLI 共用一套字段名）
    sendJson(res, 200, st.exists && st.meta ? { ok: true, exists: true, ...st.meta } : { ok: true, exists: false });
  } catch (err) {
    sendAtlasError(res, err);
  }
}

async function handleAtlasView(res: http.ServerResponse, scope: string): Promise<void> {
  try {
    const buf = readEntry(scope);
    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Length': buf.length,
      // 图集是可信内部产物，但仍按「同源可嵌」收紧，防止被外站 iframe 引用
      'X-Frame-Options': 'SAMEORIGIN',
      'Content-Security-Policy': "frame-ancestors 'self'",
      'Cache-Control': 'no-cache',
    });
    res.end(buf);
  } catch (err) {
    sendAtlasError(res, err);
  }
}

/**
 * POST /api/atlas/package —— 分片上传（S-06 §3.2）
 *
 * scope **必须**从 body 取：验证阶段实测过「从 query 取 scope」会让只读库的写请求
 * 用错作用域通过校验（demo-verify 报告 A1）。因此越权判定也放在读 body 之后。
 */
async function handleAtlasPackagePost(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  authScopes: string[] | null,
  requestConfig: ReturnType<typeof loadConfig>,
): Promise<void> {
  let body: { scope?: unknown; atlasScope?: unknown; uploadId?: unknown; batchIndex?: unknown; batchCount?: unknown; meta?: unknown; files?: unknown };
  try {
    body = (await readJsonBody(req)) ?? {};
  } catch {
    sendJson(res, 400, { ok: false, code: 'ATLAS_PACKAGE_INVALID', error: '请求体不是合法 JSON' });
    return;
  }

  const rawScope = typeof body.scope === 'string' && body.scope.trim() ? body.scope.trim() : 'default';
  if (authScopes !== null && !scopeAllowed(authScopes, rawScope)) {
    rejectScopeViolation(res, rawScope, '/atlas/package');
    return;
  }
  const mainScope = resolveScope(requestConfig, rawScope);
  // 主库必须已存在：否则 mkdirSync(recursive) 会为拼错的 scope 名凭空建出空壳。
  // 与 CLI `requireInstallTargets` 同一判据；图集库则允许自动创建（见下）。
  if (!scopeDirExists(mainScope)) {
    sendJson(res, 404, { ok: false, code: 'SCOPE_NOT_FOUND', error: `主库 ${mainScope} 不存在（尚未初始化）`, hint: '先建库，或用 ki scope list 核对库名' });
    return;
  }

  /*
   * 2026-11-27：落点是图集库（`<主库>-atlas`），不是主库本身。
   * 客户端可显式给 `atlasScope`，否则按配置映射推导；图集库不存在时自动初始化
   * （部署产物，不该要求先手工建库）。旧版页面不传该字段时同样走推导。
   */
  let atlasScope: string;
  try {
    atlasScope = typeof body.atlasScope === 'string' && body.atlasScope.trim()
      ? body.atlasScope.trim()
      : atlasScopeFor(mainScope, resolveAtlasMap(requestConfig));
  } catch (err) {
    sendJson(res, 400, { ok: false, code: 'ATLAS_MAP_INVALID', error: (err as Error).message });
    return;
  }
  if (authScopes !== null && !scopeAllowed(authScopes, atlasScope)) {
    rejectScopeViolation(res, atlasScope, '/atlas/package');
    return;
  }
  if (!scopeDirExists(atlasScope)) {
    try {
      ensureScopeDir(atlasScope);
    } catch (err) {
      sendJson(res, 500, { ok: false, code: 'SCOPE_CREATE_FAILED', error: `无法创建图集库 ${atlasScope}：${(err as Error).message}` });
      return;
    }
  }
  if (rejectIfScopeReadonly(res, atlasScope, 'http:/api/atlas/package')) return;

  try {
    const result = await withScopeWriteLock(atlasScope, 'atlas-upload', async () => receiveChunk({
      scope: atlasScope,
      uploadId: String(body.uploadId ?? ''),
      batchIndex: Number(body.batchIndex ?? 0),
      batchCount: Number(body.batchCount ?? 1),
      files: Array.isArray(body.files) ? (body.files as { name?: string; content: string }[]) : [],
    }, { uploadedBy: 'http:web', ...(body.meta && typeof body.meta === 'object' ? { meta: body.meta as Record<string, string> } : {}) }));

    if (!result.done || !result.install) {
      // 未收完（含中间片丢失）：202 + 已收片数，客户端继续发
      sendJson(res, 202, { ok: true, received: result.received, of: result.of });
      return;
    }
    sendJson(res, 200, { ok: true, exists: true, ...result.install.meta, archived: result.install.archived });
  } catch (err) {
    sendAtlasError(res, err);
  }
}

/** DELETE /api/atlas/package?scope= —— 卸载当前版本（archive/ 保留） */
async function handleAtlasPackageDelete(
  res: http.ServerResponse,
  url: URL,
  authScopes: string[] | null,
  requestConfig: ReturnType<typeof loadConfig>,
): Promise<void> {
  const rawScope = url.searchParams.get('scope') || 'default';
  if (authScopes !== null && !scopeAllowed(authScopes, rawScope)) {
    rejectScopeViolation(res, rawScope, '/atlas/package');
    return;
  }
  const scope = resolveScope(requestConfig, rawScope);
  if (rejectIfScopeReadonly(res, scope, 'http:/api/atlas/package')) return;
  try {
    const removed = await withScopeWriteLock(scope, 'atlas-remove', async () => removePackage(scope));
    sendJson(res, 200, { ok: true, removed });
  } catch (err) {
    sendAtlasError(res, err);
  }
}

// ─── GET /api/asset ──────────────────────────────────

/**
 * 附件 MIME 映射（REQ-20260904-001）。
 *
 * ★ 2026-11-24 收敛为单一来源 `asset-mime.ts`（REQ-20261124-002 前置层）：
 * 此前本文件与 `asset-image.ts` 各有一份完全相同的 9 项白名单，两份必然漂移。
 * 抽到无依赖的 `asset-mime.ts` 而不是直接 import `asset-image.js`，是为了避免
 * 把导入内核（`import.js`）与 SVG worker（`svg-raster.js`）拉进本模块图。
 */
import { ASSET_MIME } from './asset-mime.js';

/**
 * GET /api/asset?scope=&group=&path= —— 读取 group 级 assets 目录下的附件（REQ-20260904-001）
 *
 * 纯文件读取（不经过向量引擎），导入后无需重启即可生效（与 /api/doc/list 同模式）。
 * 安全：path 经 decodeURIComponent + normalize 后必须仍落在该 group 的 assets 目录内（防路径穿越）；
 * scope 越权由 handleApiRequest 统一校验（authScopes）。
 * 404 返回 JSON：/api/* 不走 SPA fallback，避免把缺失附件伪装成 200 + index.html（REQ 层 2 缺陷）。
 */
/** 附件根目录解析结果：失败时带 HTTP 状态与给人看的文案 */
export type AssetDirResolution =
  | { ok: true; dir: string }
  | { ok: false; status: 400 | 403; error: string };

/**
 * 解析 `/api/asset` 的附件根目录。
 *
 * 两条来源：
 *   - 常规：`{kbDir}/{scope}/{group}/assets`；
 *   - 回收站（`trash=<dirName>`）：`{kbDir}/{scope}/.trash/{group}/{dirName}/assets` ——
 *     `writeTrashItem` 入站时把 group 级 assets 整目录复制到了条目目录里，回收站阅读器
 *     只有走这条分支才看得到图（否则取的是文档删除后的原位置）。
 *
 * 安全三条（顺序不能乱）：
 *   ① group 必须是干净相对路径段序列 —— 否则会搬移下面两个锚点，搞出跨 scope 读取；
 *   ② `trash` 必须是单段目录名 —— 事件 #80：`../` 会被 `path.join` 归一化掉，
 *      `purge` 当时就是这么删到 KB 外的；
 *   ③ 结果必须落在该 scope 的 KB 根内（第一锚点），调用方再校验文件落在该目录内（第二锚点）。
 */
export function resolveAssetDir(scope: string, group: string, trashDir?: string): AssetDirResolution {
  if (!group || path.isAbsolute(group) || group.split(/[\\/]/).some((s) => s === '..' || s === '.' || s === '')) {
    return { ok: false, status: 400, error: 'Bad Request: invalid group' };
  }
  if (trashDir && !isSafeTrashDirName(trashDir)) {
    return { ok: false, status: 400, error: `Bad Request: invalid trash dirName ${trashDir}` };
  }
  const kbRoot = path.resolve(getKbDir(scope));
  const dir = trashDir
    ? path.resolve(path.join(getTrashRoot(scope), group, trashDir, 'assets'))
    : path.resolve(getAssetsDir(scope, group));
  if (dir !== kbRoot && !dir.startsWith(kbRoot + path.sep)) {
    return { ok: false, status: 403, error: 'Forbidden' };
  }
  return { ok: true, dir };
}

async function handleAsset(res: http.ServerResponse, url: URL): Promise<void> {
  const scopeRaw = url.searchParams.get('scope') ?? '';
  const scope = resolveScope(loadConfig(), scopeRaw);
  const group = (url.searchParams.get('group') ?? '').trim();
  const rawPath = url.searchParams.get('path') ?? '';
  if (!group || !rawPath.trim()) {
    sendJson(res, 400, { ok: false, error: 'Bad Request: group and path are required' });
    return;
  }
  /**
   * 回收站寻址（2026-11-23）：带 `trash=<dirName>` 时从条目目录里的 assets **副本**读。
   *
   * 不带该参数 = 原行为（`{group}/assets`），既有调用方零影响。
   * group / trash 的穿越校验与 KB 根锚点都在 `resolveAssetDir` 里（事件 #80 的同一口径）。
   */
  const trashDir = (url.searchParams.get('trash') ?? '').trim();
  const asset = resolveAssetDir(scope, group, trashDir || undefined);
  if (!asset.ok) {
    sendJson(res, asset.status, { ok: false, error: asset.error });
    return;
  }
  let decoded: string;
  try {
    decoded = decodeURIComponent(rawPath);
  } catch {
    // 与导入侧“解码失败按原样”对称：文件名含裸 % （如 50%.png）时不至永远 404
    decoded = rawPath;
  }
  // 双锚点的第一锚点已在 resolveAssetDir 判过；这里是第二锚点：resolved 必须落在 assetsDir 内（防穿越）
  const assetsDir = asset.dir;
  const resolved = path.normalize(path.join(assetsDir, decoded));
  if (resolved !== assetsDir && !resolved.startsWith(assetsDir + path.sep)) {
    sendJson(res, 403, { ok: false, error: 'Forbidden' });
    return;
  }
  // 后缀白名单（与导入侧 ASSET_EXTENSIONS 对齐）：assets 目录内非图片文件不予服务
  const ext = path.extname(resolved).toLowerCase();
  if (!ASSET_MIME[ext]) {
    sendJson(res, 404, { ok: false, error: `Not Found: 不支持的附件类型 ${ext || '(无后缀)'}` });
    return;
  }
  let content: Buffer;
  try {
    content = fs.readFileSync(resolved);
  } catch (err) {
    // 仅 ENOENT 映射为 404；EISDIR/EACCES/EMFILE 等真实故障向上抛（fail-loud，不伪装成“未导入”）
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    sendJson(res, 404, {
      ok: false,
      error: `Not Found: 附件 ${rawPath} 未随文档导入（导入时未开启附件收集、源文件缺失，或该引用为不支持的形态）`,
    });
    return;
  }
  res.writeHead(200, {
    'Content-Type': ASSET_MIME[ext],
    // 幂等重导会覆盖同名附件 → 不做强缓存，每次向服务器协商
    'Cache-Control': 'no-cache',
    'X-Content-Type-Options': 'nosniff',
    // SVG 可内嵌脚本：sandbox 使其成为独立 origin，防外部 wiki 的 SVG 在本应用同源执行
    ...(ext === '.svg' ? { 'Content-Security-Policy': 'sandbox' } : {}),
  });
  res.end(content);
}

// ─── GET /api/doc/get ─────────────────────────────────
/**
 * 读单篇文档正文（浏览页阅读器）。
 *
 * 与 MCP `ki_get_module_info` 的差异（有意为之）：
 *   - **不做** group 路径 / relation 名的向量语义兜底（`noVectorFallback`）——
 *     浏览页的 group/relation 来自 /api/doc/list 或深链接，本就精确；不打开 zvec
 *     才能以 `read` 入队（read 契约见 operation-coordinator.ts 的 TaskKind）。
 *   - 未命中时 fail-loud 返回 404 + hint（沿用读详情既有文案），不静默回退。
 * 评分回写（recordUse）与 MCP 路径同源：仍在 `withMetadataCommitSync` 窗口内。
 */
/**
 * 正文读取时顺带给出「这篇能不能回写 wiki」（浏览页「回写 Wiki」按钮的显隐判据）。
 *
 * ★ 为什么不复用 `scopeList.wikiSync`：视图下 `scope` 是视图名，而 `scopes[]` 是按 Token 授权
 *   过滤过的、成员库通常不在里面（`useViewMemberReadonly` 注释记录过同一坑）。正文响应天生长在
 *   **真实库**上（视图分支已回填 `member`），是唯一不会判错库的来源。
 *
 * ★ 纯路径计算（`resolveWikiDocPath` 是纯函数，不碰磁盘）：正文读取走 `read` 通道，
 *   这里不能再引入 fs IO，否则预检语义就变了。文件在不在由按钮的预检接口回答。
 */
function wikiWritebackHint(scope: string, group: string, relation: string): {
  configured: boolean;
  file?: string;
} {
  try {
    const docPath = resolveWikiDocPath(scope, group, relation);
    if (!docPath.root) return { configured: false };
    return { configured: true, file: docPath.file };
  } catch (err) {
    /*
     * 路径计算按设计是纯函数、不该抛（`resolveWikiDocPath` 内部只读配置 + 拼路径）。
     * 真抛了（典型：`loadConfig` 读配置失败）也**不能让读正文失败** —— 一个 wiki 配置问题
     * 不该让用户连文档都看不了，所以照旧降级成「按钮不显示」。
     *
     * ★ 但必须**留痕**：静默降级的后果是"按钮凭空消失、没有任何解释"，排障时无从下手
     *   （本仓明令禁止静默失败）。这里写 stderr，与 `ensureWikiGroupDir` 的越界告警同款。
     */
    process.stderr.write(
      `警告：计算 wiki 回写判定失败，本次按「未配置」处理（按钮不显示）：${scope}/${group}/${relation} — ${(err as Error).message}\n`,
    );
    return { configured: false };
  }
}

/**
 * 正文附带当前检索档位（2026-12-14）：阅读器据此提示「不可检索」。
 *
 * 「不可检索」只影响发现（`ki_search` / `ki_group_list`），知道 Group + 名称仍能读正文；
 * 页面必须在打开后明确告知用户这一点，否则会被读成"文档坏了"。
 * 解析失败降级为不下发（读正文是读路径，不能因为算不出档位就不给内容）。
 */
function docVisibilityField(scope: string, group: string, relation: string): { visibility?: Visibility } {
  try {
    // 只读目标组的分片（不扫全库）：正文读取是高频路径，别为一篇文档把整个库的组缓存翻一遍。
    // group 归一化与 executeGetModuleInfoLocal 同口径（首尾斜杠不影响落点）。
    const g = group.trim().replace(/^\/+|\/+$/g, '');
    const rel = loadGroupCache(scope, g)?.hot_relations.find((r) => r.text === relation.trim());
    return rel ? { visibility: resolveVisibilityOfRelation(scope, rel).mode } : {};
  } catch {
    return {};
  }
}

/**
 * 正文附带「当前已挂的关联文档事件」摘要（REQ-20261224-001）：阅读器「关联事件」弹窗据此提示防重复。
 *
 * 与 docVisibilityField 同口径：只读目标组的分片找 rel，**仅当 rel.eventId 存在**才读取事件文件，
 * 且按 getEventPath 单文件直读（O(1)，不全量 readAllEvents 扫整个事件目录）。
 * 事件已删除 / 路径非法 / 文件损坏 / 读取异常时返回 `{}` 省略字段，沿用「缺字段 ⇒ 前端不提示，不阻断正文」约定。
 */
function docEventBindingField(scope: string, group: string, relation: string): {
  event?: { id: string; shortId: number; title: string };
} {
  try {
    const g = group.trim().replace(/^\/+|\/+$/g, '');
    const rel = loadGroupCache(scope, g)?.hot_relations.find((r) => r.text === relation.trim());
    if (!rel?.eventId) return {};
    if (path.basename(rel.eventId) !== rel.eventId) return {};
    const raw = JSON.parse(fs.readFileSync(getEventPath(scope, rel.eventId), 'utf-8')) as Partial<{
      id: unknown; shortId: unknown; title: unknown;
    }>;
    if (!raw || raw.id !== rel.eventId || typeof raw.shortId !== 'number' || typeof raw.title !== 'string') return {};
    return { event: { id: rel.eventId, shortId: raw.shortId, title: raw.title } };
  } catch {
    return {};
  }
}

async function handleDocGet(res: http.ServerResponse, url: URL): Promise<void> {
  const scopeRaw = url.searchParams.get('scope') ?? '';
  const group = url.searchParams.get('group') ?? '';
  const relation = url.searchParams.get('relation') ?? '';
  if (!group.trim() || !relation.trim()) {
    sendJson(res, 400, { ok: false, error: '缺少 group/relation 参数' });
    return;
  }
  /**
   * 回收站判定用的键：必须用归一后的值。
   *
   * `url.searchParams` 里的 group/relation 可能带首尾空格，而 `.trash/**\/meta.json`
   * 里的 `group` / `name` 是写入时归一过的 —— 拿原始值比对会漏判（表现为"明明在回收站
   * 却仍报路径未匹配"）。只用于回收站匹配，不改 `executeGetModuleInfoLocal` 的入参。
   */
  const trashKey = { group: group.trim(), relation: relation.trim() };

  const config = loadConfig();
  let targets;
  try {
    targets = resolveScopeTargets(config, scopeRaw);
  } catch (err) {
    sendJson(res, 400, { ok: false, error: (err as Error).message });
    return;
  }

  /**
   * 视图（REQ-20261104-003 / 005）：`group + relation` 在成员库之间可能多命中，
   * 不能静默挑一个 —— 两份同名文档可能语义完全不同，事后无从发现选错了。
   * 唯一命中直接返回并**回填来源库**（前端据此展示与后续编辑）。
   *
   * ★ 判据是 `isViewRequest`（名字命中视图），不是「成员数 > 1」：
   *   单成员视图落到单库分支时会拿**视图名**当 scope 去读 KB → 404「文档不存在」。
   */
  if (isViewRequest(targets)) {
    if (targets.scopes.length === 0) {
      sendJson(res, 404, {
        ok: false,
        view: targets.views[0],
        error: `视图 ${targets.views[0]} 没有可用的成员库`,
        skipped: targets.skipped,
      });
      return;
    }
    const members = url.searchParams.get('member')?.trim();
    const candidates = members ? [members] : targets.scopes;
    if (members && !targets.scopes.includes(members)) {
      sendJson(res, 400, {
        ok: false,
        code: 'INVALID_VIEW_MEMBER',
        error: `member "${members}" 不是视图 ${targets.views[0]} 的成员`,
        members: targets.scopes,
      });
      return;
    }
    const hits: { scope: string; result: unknown }[] = [];
    for (const m of candidates) {
      const r = await executeGetModuleInfoLocal({ scope: m, group, relation }, { noVectorFallback: true });
      if (r.ok) hits.push({ scope: m, result: r });
    }
    if (hits.length === 1) {
      const only = hits[0];
      sendJson(res, 200, {
        ...(only.result as Record<string, unknown>),
        scope: only.scope,
        member: only.scope,
        // 回写判定必须落在**真实库**上（only.scope），视图名不算
        wiki: wikiWritebackHint(only.scope, group, relation),
        ...docVisibilityField(only.scope, group, relation),
        ...docEventBindingField(only.scope, group, relation),
      });
      return;
    }
    // 未命中 / 多命中都要带上 skipped：strict 下被跳过的成员不列出来，
    // 用户会以为"整个视图里没有这篇文档"（其实是没查）。
    const skippedFields = targets.skipped.length > 0 ? { skipped: targets.skipped } : {};
    if (hits.length === 0) {
      /*
       * 成员库都没命中 → 再问一次回收站：被删掉的文档同样"查不到"，
       * 但补救途径完全不同（去回收站恢复，而不是改路径 / 怀疑权限）。
       * 命中条目的 `scope` 即"它原来在哪个库"。
       *
       * 用循环而不是 `.map().find()`：`findDocInTrash` 内部要遍历整个 `.trash` 目录，
       * `.map()` 会先把**每个**成员库都扫一遍才让 `.find` 挑结果 —— 视图有 20 个成员
       * 就是 20 次目录遍历，哪怕第一个就命中。这里命中即停。
       */
      let trashHit: DocTrashHit | null = null;
      for (const member of candidates) {
        trashHit = findDocInTrash(member, trashKey.group, trashKey.relation);
        if (trashHit) break;
      }
      sendJson(res, 404, trashHit
        ? {
          ok: false,
          view: targets.views[0],
          ...buildDocTrashHint(trashHit),
          searched: candidates,
          ...skippedFields,
        }
        : {
          ok: false,
          view: targets.views[0],
          error: `在视图 ${targets.views[0]} 的 ${candidates.length} 个成员库中均未找到该文档`,
          searched: candidates,
          ...skippedFields,
        });
      return;
    }
    sendJson(res, 409, {
      ok: false,
      view: targets.views[0],
      code: 'AMBIGUOUS_VIEW_DOC',
      error: `该文档在视图 ${targets.views[0]} 的多个知识库中同时存在，请指定 member`,
      candidates: hits.map((h) => h.scope),
      ...skippedFields,
    });
    return;
  }

  const scope = resolveScope(config, scopeRaw);
  const result = await executeGetModuleInfoLocal({ scope, group, relation }, { noVectorFallback: true });
  if (result.ok) {
    // 单库模式：`scope` 自己就是真实库
    sendJson(res, 200, {
      ...result,
      wiki: wikiWritebackHint(scope, group, relation),
      ...docVisibilityField(scope, group, relation),
      ...docEventBindingField(scope, group, relation),
    });
    return;
  }
  /*
   * 未命中：先判「是不是已经进回收站了」。
   * 原文案（`Group "x" 未匹配到有效路径`）在「路径写错」与「文档被删」两种场景下完全一样，
   * 而后者只能靠恢复解决 —— 不点明会被读成视图/权限问题（实测后台任务详情就是这么被误读的）。
   * 判定只在失败路径执行，正常读正文不额外扫回收站目录。
   */
  const trashHit = findDocInTrash(scope, trashKey.group, trashKey.relation);
  sendJson(res, 404, trashHit ? { ...result, ...buildDocTrashHint(trashHit) } : result);
}

// ─── GET /api/doc/list ────────────────────────────────

/**
 * 组装单个知识库的 doc/list 响应体（**不写 res**）。
 *
 * 抽成纯函数是为了让视图模式能**逐成员复用同一份逻辑**：
 * 视图下按成员分桶返回，而不是让前端发 N 次请求（5 库 = 5 次 IO + 5 次 500 条截断 + 5 套独立失败处理）。
 */
function buildDocListPayload(url: URL, scope: string, filters: DocFilters): Record<string, unknown> {
  /**
   * 检索词 / group / tags / since / event / heat / sort 统一由 `parseDocFilters` 解析（**只读 URL**）。
   * 这样视图分支用同一份 filters 逐成员执行即自动生效 —— 新增过滤维度不必改视图代码。
   */
  const { q, group: groupRaw, since, event, heat: heatFilter, sort } = filters;
  const tagFilter = filters.tags;
  const limitRaw = url.searchParams.get('limit');
  const limit = limitRaw ? Math.min(Math.max(parseInt(limitRaw, 10) || 0, 1), DOC_LIST_LIMIT) : DOC_LIST_LIMIT;
  /*
   * 可选：给返回的文档补治理元数据（可见性 / 所属未收口事件）。
   * 事件弹窗（添加关联 / 参考文档）需要它来标「不可检索」「已属 #N」；
   * 浏览页 / 阅读器不传，避免为整页文档多做一次可见性解析。
   */
  const withVisibility = url.searchParams.get('withVisibility') === '1';
  // S0-2（REQ-20260930-002）：服务端分页 offset（与 limit 组合翻页；非法/负值按 0）
  const offsetRaw = url.searchParams.get('offset');
  const offset = Math.max(parseInt(offsetRaw ?? '0', 10) || 0, 0);

  /*
   * 可见性过滤（REQ-20261210-002，2026-12-14 收紧口径）：
   *   · 缺省 `visible` = 只排除人工屏蔽（`blockedAt`）—— 「不可检索」文档照常出现在
   *     页面列表（按浏览可见、人工可读），打开后由阅读器提示档位；
   *   · `blocked` = 只返回显式屏蔽（分类页「已屏蔽」管理入口）；
   *   · `all` = 不过滤（内部兼容，不作为常规视图暴露）。
   * 入口过滤一次，后续 groups / tags / 检索 / 分页全部基于过滤后的集合，
   * 避免计数与列表各算一套（历史「tab 说 3 条、列表 0 条」就是双口径造成的）。
   */
  const visibilityMode = url.searchParams.get('visibility');
  const listData = buildDocList(scope);
  const all = filterVisibleDocList(
    scope,
    listData.docs,
    visibilityMode === 'blocked' || visibilityMode === 'all' ? visibilityMode : 'visible',
  );
  // ── 冷热（目录染色 + ?heat= 过滤）──
  // 按当前 now 现算（不缓存档位：calculateScore / 新兴判定随时间衰减）；
  // 基于「列表实际展示的集合」计算，保证染色、计数与过滤三者自洽。
  const { groupHeat, docHeat } = computeDocListHeats(
    all,
    (key) => listData.usage[key],
    Date.now(),
    loadPartitionConfig(scope),
  );
  // 给文档附加 heat 字段（过滤链与下发共用同一份）
  const allWithHeat: Array<typeof all[number] & { heat: HeatLevel }> = all.map((d) => ({
    ...d,
    heat: docHeat.get(`${d.group}\u0000${d.name}`) ?? 'unused',
  }));
  // Group 树需要完整 group 集合 + 每组文档数量，不受 docs 分页 limit 影响
  // （否则后写入的独立 group 如 tag 若排在前 500 条 docs 之外，前端 Group 树会缺失该节点）
  const groupCounts = new Map<string, number>();
  const tagSet = new Set<string>();
  for (const d of allWithHeat) {
    groupCounts.set(d.group, (groupCounts.get(d.group) ?? 0) + 1);
    for (const t of d.tags ?? []) tagSet.add(t);
  }
  const groups = Array.from(groupCounts.entries())
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([name, count]) => ({ name, count, heat: groupHeat.get(name) ?? 'unused' as HeatLevel }));
  // 全部文档的自定义 tag 去重列表（供前端 tag 过滤下拉使用）
  const tags = Array.from(tagSet).sort();

  /**
   * 统一过滤链（REQ-20261120-001）：检索词 / 标签（OR）/ 时间窗口 / 事件成员，全部 AND。
   * ★ 时间缺失的老文档**一律不命中** `since`（不臆造时间），另计入 `undatedExcluded` 供 UI 提示。
   */
  const matchAll = (d: FilterableDoc): boolean =>
    (!q || matchDocQuery(d, q) !== null)
    && matchTags(d, tagFilter)
    && matchSince(d, since)
    && matchEvent(d, event)
    && matchHeat(d, heatFilter);
  /**
   * 「本该命中、但因没有时间字段被时间窗排除」的条数（仅带 since 时统计）。
   * 视图下按成员桶各自返回，前端累加显示"另有 N 篇历史文档无时间记录"。
   */
  const undatedExcluded = since
    ? allWithHeat.filter((d) => (!q || matchDocQuery(d, q) !== null)
      && (!groupRaw || d.group === groupRaw)
      && matchTags(d, tagFilter)
      && matchEvent(d, event)
      && matchHeat(d, heatFilter)
      && !hasDocTime(d)).length
    : undefined;
  /** 回显本次生效的过滤条件（排障 / 前端对账）；无任何条件时不加该键，保持响应向后兼容 */
  const filterEcho = {
    ...(since ? { since: since.key } : {}),
    ...(tagFilter.length > 0 ? { tags: tagFilter } : {}),
    ...(event ? { event } : {}),
    ...(heatFilter ? { heat: heatFilter } : {}),
    ...(sort !== 'default' ? { sort } : {}),
  };
  const extra = {
    ...(Object.keys(filterEcho).length > 0 ? { filters: filterEcho } : {}),
    ...(undatedExcluded !== undefined ? { undatedExcluded } : {}),
  };
  // 检索过滤：文档名 **或** 逻辑路径（含 Group 路径）命中即保留。
  // 旧实现只比 name + sourcePath，而 sourcePath 是"导入源目录相对路径"、与界面展示的
  // group/文件名不同源 ⇒ 照着页头路径搜恒为 0；无 sourcePath 的文档（MCP/CLI 写入）更无从命中。
  /**
   * 检索态给命中文档补两个展示字段（**非检索态不补**，不给既有消费方凭空加字段）：
   *   - `matchedBy`：命中来源 `name` / `path` —— 前端据此分「名称命中」「路径命中」两个分区；
   *   - `logicalPath`：Group 与 sourcePath 合并后的完整路径 —— 前端据此展示并高亮命中片段。
   * 路径只此一处拼装，避免各端各自拼出"看到的路径 ≠ 能搜到的路径"。
   */
  type ListedDoc = DocListCache['docs'][number] & {
    /** 冷热档位（未命中任何档位的按 unused；文档级 relation 冷热） */
    heat: HeatLevel;
    matchedBy?: 'name' | 'path';
    logicalPath?: string;
    /** 仅 `withVisibility=1` 时下发：文档自身当前检索档位 */
    visibility?: 'full' | 'fts-only' | 'hidden';
    /** 仅 `withVisibility=1` 时下发：已绑在另一个未收口事件上（事件弹窗据此禁用并标注） */
    event?: { id: string; shortId: number; title: string };
  };
  const withSearchMeta = (docs: typeof allWithHeat): ListedDoc[] =>
    q
      ? docs.map((d) => ({ ...d, matchedBy: matchDocQuery(d, q) ?? 'path', logicalPath: logicalDocPath(d) }))
      : docs;

  /**
   * 治理元数据是**可选附加**：解析失败或老数据缺字段时按 `full` 处理，
   * 不因为算不出档位就让整个搜索失败（搜索是读路径，宁可少标一个徽标）。
   */
  const annotateGovernance = (docs: ListedDoc[]): ListedDoc[] => {
    if (!withVisibility || docs.length === 0) return docs;
    const visibility = resolveVisibilityBatch(
      scope,
      docs.map((d) => ({ group: d.group, relation: d.name })),
    );
    const eventsById = new Map(readAllEvents(scope).map((e) => [e.id, e] as const));
    return docs.map((d) => {
      const owner = d.eventId ? eventsById.get(d.eventId) : undefined;
      return {
        ...d,
        visibility: visibility.get(`${d.group}\u0000${d.name}`) ?? 'full',
        ...(owner && !isEventClosed(owner)
          ? { event: { id: owner.id, shortId: owner.shortId, title: owner.title } }
          : {}),
      };
    });
  };
  const finalizeDocs = (docs: typeof allWithHeat): ListedDoc[] => annotateGovernance(withSearchMeta(docs)) as ListedDoc[];

  // 指定 group 时按 [offset, offset+limit) 分页返回该 group 文档（S0-2 修复：
  // 旧行为 slice 后以截断长度冒充 total 且恒 truncated:false，单 Group >500 篇静默丢失）
  if (groupRaw) {
    const groupMatched = allWithHeat.filter((d) => d.group === groupRaw && matchAll(d));
    // 排序必须在 slice 之前：分页前后顺序不一致会导致跨页重复/漏条
    const ordered = sort === 'recent' ? sortByRecent(groupMatched) : groupMatched;
    const docs = ordered.slice(offset, offset + limit);
    return {
      scope,
      docs: finalizeDocs(docs),
      offset,
      total: ordered.length,
      truncated: offset + docs.length < ordered.length,
      groups,
      tags,
      ...extra,
    };
  }

  // 不带 group 参数时：
  //   - 有搜索词(q)：返回跨组模糊匹配的文档（全局搜索场景，limit 放宽到 2000）
  //   - 无搜索词(q)：返回前 limit 条全部 docs（兼容既有 API 契约；BrowsePage 前端已改用 useGroupDocs 按组精确拉取）
  const SEARCH_LIMIT = 2000;
  const filtered = allWithHeat.filter(matchAll);
  const ordered = sort === 'recent' ? sortByRecent(filtered) : filtered;
  const searchLimit = q ? Math.min(SEARCH_LIMIT, ordered.length) : Math.min(limit, ordered.length);
  const docs = ordered.slice(offset, offset + searchLimit);
  return {
    scope,
    docs: finalizeDocs(docs),
    offset,
    total: ordered.length,
    truncated: offset + docs.length < ordered.length,
    groups,
    tags,
    ...extra,
  };
}

/**
 * `GET /api/doc/list`
 *
 * - **单库请求**（`scope` 不是视图）：响应结构逐字节不变（无 `view` / `buckets` 字段）
 * - **视图请求**（含**单成员**视图）：
 *   `{ ok, view, members, buckets: [{ scope, ...payload } | { scope, error }], tags }`
 *   - 每个成员独立组装，单个成员失败只污染自己的桶，不拖垮整个视图
 *   - 顶层 `tags` 合并去重（供前端 tag 下拉，它只能吃一个扁平列表）
 *   - ★ 单成员视图**也走这条分支**（返回 1 个桶）：判据是"名字命中视图"。
 *     用「成员数 > 1」判断会让单成员视图落到单库分支，拿视图名当 scope 读空目录，
 *     前端还看不出这是视图；结构一致比省一层分支更重要。
 */
async function handleDocList(res: http.ServerResponse, url: URL): Promise<void> {
  const scopeRaw = url.searchParams.get('scope') ?? '';
  const config = loadConfig();

  /**
   * 过滤参数在这里解析一次（**视图分支之前**）：非法 `since` / `sort` 只 400 一次，
   * 不会变成"每个成员桶各报一次错"。解析失败即结束，不降级为"不过滤"。
   */
  let filters: DocFilters;
  try {
    filters = parseDocFilters(url);
  } catch (err) {
    if (err instanceof BadFilterError) {
      sendJson(res, 400, { ok: false, error: err.code, hint: err.message });
      return;
    }
    throw err;
  }

  let targets;
  try {
    targets = resolveScopeTargets(config, scopeRaw);
  } catch (err) {
    sendJson(res, 400, { ok: false, error: (err as Error).message });
    return;
  }

  // 视图请求（含单成员）→ 分桶
  if (isViewRequest(targets)) {
    /*
     * 成员全被跳过（strict 未注册等）：显式 400，不能返回 ok:true + 空桶冒充"空视图"。
     * 用非 2xx 是为了让前端进入错误态并显示原因 —— 200 + ok:false 会被列表渲染吞掉。
     */
    if (targets.scopes.length === 0) {
      sendJson(res, 400, {
        ok: false,
        view: targets.views[0],
        members: [],
        buckets: [],
        error: `视图 ${targets.views[0]} 没有可用的成员库`,
        skipped: targets.skipped,
      });
      return;
    }
    const buckets: Record<string, unknown>[] = [];
    const tagSet = new Set<string>();
    for (const member of targets.scopes) {
      try {
        const payload = buildDocListPayload(url, member, filters);
        buckets.push(payload);
        for (const t of (payload.tags as string[]) ?? []) tagSet.add(t);
      } catch (err) {
        // 单成员失败隔离：该库自己的桶里报错，其余库照常
        buckets.push({ scope: member, error: (err as Error).message });
      }
    }
    sendJson(res, 200, {
      ok: true,
      view: targets.views[0],
      members: targets.scopes,
      buckets,
      tags: Array.from(tagSet).sort(),
      ...(targets.skipped.length > 0 ? { skipped: targets.skipped } : {}),
    });
    return;
  }

  const scope = resolveScope(config, scopeRaw);
  sendJson(res, 200, { ok: true, ...buildDocListPayload(url, scope, filters) });
}

// ─── POST /api/import/upload ──────────────────────────

async function handleImportUpload(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  authScopes: string[] | null,
  operator: TaskOperator,
): Promise<void> {
  const headerId = req.headers['x-ki-upload-id'];
  const activeId = typeof headerId === 'string' && UPLOAD_ID_RE.test(headerId) ? headerId : null;
  if (activeId) activeUploadRequests.set(activeId, (activeUploadRequests.get(activeId) ?? 0) + 1);
  try {
    await processImportUpload(req, res, authScopes, activeId, operator);
  } finally {
    if (activeId) {
      const remaining = (activeUploadRequests.get(activeId) ?? 1) - 1;
      if (remaining > 0) activeUploadRequests.set(activeId, remaining);
      else activeUploadRequests.delete(activeId);
    }
  }
}

async function processImportUpload(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  authScopes: string[] | null,
  headerId: string | null,
  operator: TaskOperator,
): Promise<void> {
  const body = (await readJsonBody(req)) as {
    scope?: string;
    uploadId?: string;
    batchIndex?: number;
    batchCount?: number;
    finalize?: Omit<RunImportArgs, 'scope' | 'sourceDir'>;
    files?: { name?: string; content?: string; size?: number }[];
  } | undefined;
  // scope 越权校验：鉴权模式下校验 body.scope（缺省 'default'，与工具缺省值一致）
  if (authScopes !== null) {
    const rawScope = body?.scope;
    const effectiveScope = rawScope && rawScope.trim() ? rawScope.trim() : 'default';
    if (!scopeAllowed(authScopes, effectiveScope)) {
      rejectScopeViolation(res, effectiveScope, '/import/upload');
      return;
    }
  }
  // 只读门禁（REQ-20261029-001）：上传暂存也拒——否则文件先落到 `~/.ki/import-uploads`，
  // 到 run 才被拒，留下无人清理的残留
  if (rejectIfScopeReadonly(res, resolveScope(loadConfig(), body?.scope), 'http:/api/import/upload')) return;
  if (!body || !Array.isArray(body.files) || body.files.length === 0) {
    sendJson(res, 400, { ok: false, error: '缺少 files 数组（{ scope, files: [{ name, content }] }）' });
    return;
  }
  const requestConfig = loadConfig();
  const scope = resolveScope(requestConfig, body.scope);
  const importConfig = getScopeImportConfig(requestConfig, scope);
  /** 校验口径交给 `import-upload-policy.ts`（与事件参考文档上传同源，勿在此另判一遍） */
  const uploadPolicy: UploadFilePolicy = {
    extensions: resolveImportExtensions(requestConfig, scope),
    assetExtensions: [...ASSET_EXTENSIONS],
    assetsEnabled: importConfig?.assets !== false,
    maxFileSizeBytes: importConfig?.maxFileSize ?? DEFAULT_MAX_FILE_SIZE_BYTES,
    maxAssetSizeBytes: importConfig?.maxAssetSize ?? DEFAULT_MAX_ASSET_SIZE,
  };

  const requestedUploadId = body.uploadId?.trim() ?? '';
  const uploadId = requestedUploadId || crypto.randomUUID();
  if ((requestedUploadId && !UPLOAD_ID_RE.test(requestedUploadId)) || (headerId && headerId !== uploadId)) {
    sendJson(res, 400, { ok: false, error: '非法 uploadId' });
    return;
  }
  const batched = body.batchIndex !== undefined || body.batchCount !== undefined || body.finalize !== undefined;
  if (batched && (!requestedUploadId || !Number.isSafeInteger(body.batchIndex)
    || !Number.isSafeInteger(body.batchCount) || body.batchCount! < 1 || body.batchCount! > 10_000
    || body.batchIndex! < 0 || body.batchIndex! >= body.batchCount!
    || (body.finalize !== undefined && (typeof body.finalize !== 'object' || body.finalize === null
      || body.batchIndex !== body.batchCount! - 1)))) {
    sendJson(res, 400, { ok: false, error: '非法上传批次或最终提交参数' });
    return;
  }
  const uploadsRoot = path.resolve(getUploadsRoot());
  const dir = path.resolve(uploadsRoot, uploadId);
  if (!dir.startsWith(uploadsRoot + path.sep)) {
    sendJson(res, 400, { ok: false, error: '非法 uploadId' });
    return;
  }
  const exists = fs.existsSync(dir);
  if (requestedUploadId && !batched && (!exists || !fs.statSync(dir).isDirectory())) {
    sendJson(res, 400, { ok: false, error: `uploadId 不存在（${uploadId}）` });
    return;
  }
  if (batched && !exists && body.batchIndex !== 0) {
    sendJson(res, 400, { ok: false, error: '上传任务不存在；请从第一批重新上传' });
    return;
  }
  fs.mkdirSync(dir, { recursive: true });
  if (!fs.lstatSync(dir).isDirectory()) {
    sendJson(res, 400, { ok: false, error: '非法 uploadId' });
    return;
  }
  if (!bindUploadScope(dir, scope)) {
    sendJson(res, 400, { ok: false, error: 'uploadId 与当前 scope 不匹配' });
    return;
  }
  if (!exists) void cleanupExpiredUploads();
  let session = readUploadSession(dir) ?? { scope, updatedAt: Date.now(), state: 'uploading' as const };
  if (session.scope !== scope || (session.batchCount !== undefined && session.batchCount !== body.batchCount)) {
    sendJson(res, 400, { ok: false, error: '上传任务参数与已有批次不一致' });
    return;
  }
  if (Date.now() - session.updatedAt >= UPLOAD_IDLE_TTL_MS && exists && session.state === 'uploading') {
    sendJson(res, 410, { ok: false, error: '上传任务已过期，请重新选择文件上传' });
    return;
  }
  if (session.jobId) {
    sendJson(res, 200, { ok: true, uploadId, scope, jobId: session.jobId, total: 0, errors: session.errors });
    return;
  }
  if (batched && session.batchCount === undefined) session.batchCount = body.batchCount;

  const saved: { name: string; path: string; size: number }[] = [];
  const errors: { name: string; error: string }[] = [];
  const requestPaths = new Set<string>();

  for (const f of body.files) {
    const name = f.name ?? '';
    try {
      // 判据（扩展名 / 大小 / 净化 / 重名）全在 policy 模块；这里只负责落盘
      const v = validateUploadFile({ name: f.name, content: f.content }, uploadPolicy, requestPaths);
      const abs = path.join(dir, v.name);
      if (!abs.startsWith(dir + path.sep)) {
        throw new Error('非法路径');
      }
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      if (fs.existsSync(abs)) {
        const existing = fs.readFileSync(abs);
        if (!requestedUploadId || !existing.equals(v.buf)) {
          throw new Error(`暂存文件已存在且内容不同：${v.name}；请使用新的 uploadId，或重试同一批次的相同内容`);
        }
        // 同一 uploadId 的相同内容重试是幂等操作，不重复覆盖已有文件。
      } else {
        fs.writeFileSync(abs, v.buf);
      }
      // 落盘成功后才登记：写失败的同名文件不应被后续条目判成「重复」
      requestPaths.add(v.name);
      saved.push({ name: v.name, path: abs, size: v.buf.length });
    } catch (err) {
      errors.push({ name: name || '(未命名)', error: (err as Error).message });
    }
  }

  // 全部失败则清理目录
  if (saved.length === 0) {
    if (!requestedUploadId) fs.rmSync(dir, { recursive: true, force: true });
    sendJson(res, 400, {
      ok: false,
      error: '所有文件均校验失败',
      uploadId: requestedUploadId ? uploadId : undefined,
      errors,
      scope,
    });
    return;
  }

  session.updatedAt = Date.now();
  if (errors.length > 0) {
    const known = new Set((session.errors ?? []).map((item) => `${item.name}\0${item.error}`));
    const unique = errors.filter((item) => {
      const key = `${item.name}\0${item.error}`;
      if (known.has(key)) return false;
      known.add(key);
      return true;
    });
    session.errors = [...(session.errors ?? []), ...unique];
  }
  if (batched) {
    session.completedBatches = [...new Set([...(session.completedBatches ?? []), body.batchIndex!])];
  }
  writeUploadSession(dir, session);

  let jobId: string | undefined;
  if (body.finalize) {
    if (session.completedBatches?.length !== session.batchCount) {
      sendJson(res, 409, { ok: false, error: '仍有批次未上传，不能启动导入', uploadId });
      return;
    }
    const job = createJob(scope, 'import', requestConfig, { operator });
    session = { ...session, state: 'importing', jobId: job.id, updatedAt: Date.now() };
    try { writeUploadSession(dir, session); } catch (error) {
      job.taskReporter.finish('failed', { error: '上传任务状态登记失败' });
      jobs.delete(job.id);
      throw error;
    }
    void runImportJob(job, {
      scope,
      sourceDir: dir,
      group: body.finalize.group,
      chunkSize: body.finalize.chunkSize,
      chunkOverlap: body.finalize.chunkOverlap,
      vector: body.finalize.vector,
      tags: body.finalize.tags,
      conflictMode: body.finalize.conflictMode,
      conflictSuffix: body.finalize.conflictSuffix,
      // 上传即回写（2026-11-13 用户拍板，见 RunImportArgs.wikiWriteback）
      wikiWriteback: true,
    }, requestConfig);
    jobId = job.id;
  }

  sendJson(res, 200, {
    ok: true,
    uploadId,
    scope,
    files: saved,
    total: saved.length,
    jobId,
    errors: errors.length > 0 ? errors : undefined,
  });
}

/** 仅供页面重开后找回已经由后端接受的导入任务；未完成上传不提供续传。 */
function handleImportUploadStatus(res: http.ServerResponse, url: URL, authScopes: string[] | null): void {
  const uploadId = url.searchParams.get('uploadId') ?? '';
  const scope = url.searchParams.get('scope') ?? '';
  if (!UPLOAD_ID_RE.test(uploadId) || !scope) {
    sendJson(res, 400, { ok: false, error: '缺少或非法 scope/uploadId' });
    return;
  }
  if (authScopes !== null && !scopeAllowed(authScopes, scope)) {
    rejectScopeViolation(res, scope, '/import/upload-status');
    return;
  }
  const dir = path.join(getUploadsRoot(), uploadId);
  const scopeFile = path.join(dir, UPLOAD_SCOPE_FILE);
  if (!fs.existsSync(dir) || !fs.lstatSync(dir).isDirectory() || !fs.existsSync(scopeFile)
    || !fs.lstatSync(scopeFile).isFile() || fs.readFileSync(scopeFile, 'utf8').trim() !== scope) {
    sendJson(res, 404, { ok: false, error: '上传任务不存在' });
    return;
  }
  const session = readUploadSession(dir);
  if (!session || session.scope !== scope) {
    sendJson(res, 404, { ok: false, error: '上传任务不存在' });
    return;
  }
  sendJson(res, 200, {
    ok: true, uploadId, scope, state: session.state,
    jobId: session.jobId, active: activeUploadRequests.has(uploadId), errors: session.errors ?? [],
  });
}

// ─── POST /api/import/run ─────────────────────────────

/**
 * 净化 `onlyRelPaths`（「只重试未完成」子集）：只接受相对源目录的常规路径。
 * `/api/import/run` 与 `/api/import/preflight` 共用同一实现，避免两端口径漂移。
 */
function sanitizeOnlyRelPaths(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter((value): value is string =>
    typeof value === 'string' && value.length > 0 && value.length <= 4096
    && !path.isAbsolute(value) && !value.split(/[\\/]/).includes('..'));
}

// ─── POST /api/import/preflight ─────────────────────
/**
 * 重复导入预检（REQ-20261010-001 R6 / A10）：只读，不产生任何写入。
 * 返回「本次 N 篇与库中已有文档内容一致、但 sourcePath 不同」的清单，供前端确认后再调
 * `/api/import/run`。前置校验与 run 完全一致（scope 越权 / uploadId / 暂存目录绑定）。
 */
function handleImportPreflight(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  authScopes: string[] | null,
): void {
  void (async () => {
    const body = (await readJsonBody(req)) as {
      scope?: string;
      uploadId?: string;
      onlyRelPaths?: string[];
      /** 本次导入的 Group（与 run 同参数）：判据需要按「group + rel」的落点比较，见 duplicate-index */
      group?: string;
    } | undefined;
    if (!body || !body.scope || !body.uploadId) {
      sendJson(res, 400, { ok: false, error: '缺少 scope/uploadId' });
      return;
    }
    const requestedGroup = typeof body.group === 'string' ? body.group.trim() : '';
    // 只读预检不接受可疑路径（`..` / 反斜杠 / 绝对路径）与保留名：避免拿它拼出奇怪落点参与比较
    if (!isUserAssignableGroup(requestedGroup)) {
      sendJson(res, 400, { ok: false, error: '非法 group（不可为绝对路径、含 .. / 反斜杠，或使用保留名 "__root__"）' });
      return;
    }
    const uploadId = body.uploadId.trim();
    if (!UPLOAD_ID_RE.test(uploadId)) {
      sendJson(res, 400, { ok: false, error: '非法 uploadId' });
      return;
    }
    if (authScopes !== null && !scopeAllowed(authScopes, body.scope)) {
      rejectScopeViolation(res, body.scope, '/import/preflight');
      return;
    }
    const scope = resolveScope(loadConfig(), body.scope);
    const sourceDir = path.join(getUploadsRoot(), uploadId);
    const root = path.normalize(getUploadsRoot());
    if (!fs.existsSync(sourceDir) || !fs.statSync(sourceDir).isDirectory()
      || !path.normalize(sourceDir).startsWith(root + path.sep)) {
      sendJson(res, 400, { ok: false, error: `uploadId 不存在（${uploadId}）` });
      return;
    }
    if (!bindUploadScope(sourceDir, scope)) {
      sendJson(res, 400, { ok: false, error: 'uploadId 与当前 scope 不匹配' });
      return;
    }
    const sanitizedOnly = sanitizeOnlyRelPaths(body.onlyRelPaths);
    const onlyRelPaths = Array.isArray(body.onlyRelPaths) ? sanitizedOnly : undefined;
    if (Array.isArray(body.onlyRelPaths) && body.onlyRelPaths.length > 0 && onlyRelPaths!.length === 0) {
      sendJson(res, 400, { ok: false, error: 'onlyRelPaths 非法（必须是相对源目录的路径，不可含 .. 或绝对路径）' });
      return;
    }
    try {
      sendJson(res, 200, preflightImportDuplicates({
        scope,
        sourceDir,
        onlyRelPaths,
        ...(requestedGroup ? { group: requestedGroup } : {}),
        maxDetail: DEFAULT_PREFLIGHT_MAX_DETAIL,
      }));
    } catch (err) {
      sendJson(res, 500, { ok: false, error: `预检失败：${(err as Error).message}` });
    }
  })();
}

async function handleImportRun(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  authScopes: string[] | null,
  operator: TaskOperator,
): Promise<void> {
  const requestConfig = loadConfig();
  const body = (await readJsonBody(req)) as {
    scope?: string;
    uploadId?: string;
    /** 目标 Group 落点（如 "wiki/我的文档"）；缺省用 scope */
    group?: string;
    chunkSize?: number;
    chunkOverlap?: number;
    vector?: boolean;
    /** 文档级自定义标签（逗号分隔多个），对本次导入全部文件生效 */
    tags?: string;
    conflictMode?: ImportConflictMode;
    conflictSuffix?: string;
    /**
     * R2（REQ-20261009-001）：只重试这些文件（相对源目录 = 暂存目录的路径）。
     * 前端「重试未完成 N 篇」用同一 `uploadId` 重跑，不必重新上传。
     */
    onlyRelPaths?: string[];
    /**
     * REQ-20261019-002：跳过「内容一致但 sourcePath 不同」的疑似重复文档。
     * 缺省 false（行为与改前一致）。真实判定在 `handleDirectImport` 内完成（此处只透传）。
     */
    skipDuplicates?: boolean;
  } | undefined;
  if (!body || !body.scope || !body.uploadId) {
    sendJson(res, 400, { ok: false, error: '缺少 scope/uploadId' });
    return;
  }
  const uploadId = body.uploadId.trim();
  if (!UPLOAD_ID_RE.test(uploadId)) {
    sendJson(res, 400, { ok: false, error: '非法 uploadId' });
    return;
  }
  // Group 合法性：与 `/api/import/preflight` 同口径（否则会出现"预检 400 而 run 放行"的分叉）
  const requestedGroup = typeof body.group === 'string' ? body.group.trim() : '';
  if (!isUserAssignableGroup(requestedGroup)) {
    sendJson(res, 400, { ok: false, error: '非法 group（不可为绝对路径、含 .. / 反斜杠，或使用保留名 "__root__"）' });
    return;
  }
  // 切分参数范围：与 `handleDirectImport` 内的校验同口径，但**提前到建 job 之前**——
  // 否则用户要等任务跑起来才看到 INVALID_CHUNK，任务台账里还白占一条失败记录。
  // 只校验本次显式传入的值；重试回落的历史参数由 handleDirectImport 兜底。
  const chunkErr = validateChunkParams({ chunkSize: body.chunkSize, chunkOverlap: body.chunkOverlap });
  if (chunkErr) {
    sendJson(res, 400, { ok: false, error: chunkErr.message, field: chunkErr.field });
    return;
  }
  // scope 越权校验（body.scope 必填）
  if (authScopes !== null && !scopeAllowed(authScopes, body.scope)) {
    rejectScopeViolation(res, body.scope, '/import/run');
    return;
  }
  const scope = resolveScope(requestConfig, body.scope);
  // 只读门禁（REQ-20261029-001）：在上传导入页发起导入前拒绝，**不创建 job**
  // （避免任务列表里出现一个必然失败的导入任务）
  if (rejectIfScopeReadonly(res, scope, 'http:/api/import/run')) return;
  const sourceDir = path.join(getUploadsRoot(), uploadId);
  if (!fs.existsSync(sourceDir) || !fs.statSync(sourceDir).isDirectory()) {
    sendJson(res, 400, { ok: false, error: `uploadId 不存在（${uploadId}）` });
    return;
  }
  // 安全：确认 sourceDir 在受控目录内
  const root = path.normalize(getUploadsRoot());
  if (!path.normalize(sourceDir).startsWith(root + path.sep)) {
    sendJson(res, 400, { ok: false, error: '非法 uploadId' });
    return;
  }
  if (!bindUploadScope(sourceDir, scope)) {
    sendJson(res, 400, { ok: false, error: 'uploadId 与当前 scope 不匹配' });
    return;
  }

  let session = readUploadSession(sourceDir) ?? { scope, updatedAt: Date.now(), state: 'uploading' as const };
  if (session.scope !== scope) {
    sendJson(res, 400, { ok: false, error: 'uploadId 与当前 scope 不匹配' });
    return;
  }
  // R2：只重试未完成子集时**不复用**上次 job（它已终态）——同一 uploadId 开新 job；
  // 常规路径保持原语义（幂等返回既有 jobId / 任务失效提示）
  // P2（review）：条数上限——避免超大数组进入过滤/去重与 JSON 响应
  // （常量已提升到模块级 `MAX_ONLY_REL_PATHS`，与 /import/retry-incomplete 共用同一真相）
  if (Array.isArray(body.onlyRelPaths) && body.onlyRelPaths.length > MAX_ONLY_REL_PATHS) {
    sendJson(res, 400, { ok: false, error: `onlyRelPaths 条数超限（${body.onlyRelPaths.length} > ${MAX_ONLY_REL_PATHS}）` });
    return;
  }
  const retryOnly = sanitizeOnlyRelPaths(body.onlyRelPaths);
  // 声明了 onlyRelPaths 但过滤后为空 = 调用方请求非法 → fail-loud；
  // 否则会静默落回「复用既有 job」分支，调用方以为重试已启动（复审 P2）
  if (Array.isArray(body.onlyRelPaths) && body.onlyRelPaths.length > 0 && retryOnly.length === 0) {
    sendJson(res, 400, { ok: false, error: 'onlyRelPaths 非法（必须是相对源目录的路径，不可含 .. 或绝对路径）' });
    return;
  }
  const isSubsetRetry = retryOnly.length > 0;
  // 并发闸门不在此处：统一放到 `createJob` 之前（幂等复用分支之后），
  // 让常规导入与子集重试走**同一判据**（评审 P2：此前只盖住子集重试，另两个入口存在缝）。
  // R2 复审 P1：子集重试时请求未显式给出的参数回落到该 scope 的未完成清单（上次导入的实际
  // 口径），避免「刷新页面后重试」用前端表单默认值改写 group/切分/标签/向量化口径
  // P2（review）：清单「损坏」与「没有清单」必须区分——损坏时 fail-loud，
  // 否则会静默退化成"用前端表单参数重试"，与上次口径不符且用户无感知。
  const retryStatus = isSubsetRetry ? readImportIncompleteStatus(scope) : null;
  if (retryStatus?.corrupted) {
    sendJson(res, 400, {
      ok: false,
      error: '未完成清单损坏（.ki-import-incomplete.json 无法解析）：请删除该文件后重新导入，或重新上传整批再导入',
    });
    return;
  }
  const retryParams = retryStatus?.record?.params;
  // REQ-20261019-002：同一 uploadId 的幂等复用必须尊重「跳过重复」决策——
  // 参数一致才复用；运行中且参数不同 → 409；已终态且参数不同 → 起新 job（用户被拦截后改选「仍然导入」）。
  if (body.skipDuplicates !== undefined && typeof body.skipDuplicates !== 'boolean') {
    sendJson(res, 400, { ok: false, error: 'skipDuplicates 必须是布尔值' });
    return;
  }
  const requestedSkipDuplicates = body.skipDuplicates === true;
  // ── REQ-20261019-001：清理候选参数 ────────────────────────────
  // body 的既有内联类型未声明这三个字段（避免为向后兼容大改），统一按 unknown 收窄。
  const bodyExtra = body as unknown as Record<string, unknown>;
  const rawPickMode = bodyExtra.pickMode;
  if (rawPickMode !== undefined && rawPickMode !== 'dir' && rawPickMode !== 'files' && rawPickMode !== 'mixed') {
    sendJson(res, 400, { ok: false, code: 'PRUNE_MISSING_PARAM', error: "pickMode 必须是 'dir' / 'files' / 'mixed'" });
    return;
  }
  // 缺省回落到上传时写入的参数快照（刷新恢复路径拿不到前端表单值）
  const requestedPickMode = (rawPickMode ?? session.params?.pickMode) as 'dir' | 'files' | 'mixed' | undefined;
  const requestedPruneStale = bodyExtra.pruneStale === true;
  if (requestedPruneStale && requestedPickMode !== 'dir') {
    sendJson(res, 400, {
      ok: false,
      code: 'PRUNE_NOT_DIR_MODE',
      error: '仅「选择目录」上传时可用清理功能（目录与文件混合选择也不支持）',
    });
    return;
  }
  // 路径型入参复用既有净化（拒绝绝对路径 / `..` / 超长），与 onlyRelPaths 同口径
  const requestedPreserveRels = sanitizeOnlyRelPaths(bodyExtra.preserveRels);
  // R11 硬门槛：上传会话有失败记录或批次不全 —— 说明「本次目录里的文件」不完整，
  // 此时任何差集都可能把"没传上来"误判成"本地已删"。
  const uploadIncomplete = (session.errors?.length ?? 0) > 0
    || (session.batchCount !== undefined && (session.completedBatches?.length ?? 0) < session.batchCount);
  if (session.jobId && !isSubsetRetry) {
    const previousJob = jobs.get(session.jobId);
    if (!previousJob) {
      sendJson(res, 409, { ok: false, error: '导入任务状态已失效，请重新上传' });
      return;
    }
    const previousSkipDuplicates = session.params?.skipDuplicates === true;
    if (previousSkipDuplicates === requestedSkipDuplicates) {
      sendJson(res, 202, { ok: true, jobId: session.jobId, scope });
      return;
    }
    if (previousJob.state === 'running') {
      sendJson(res, 409, {
        ok: false,
        code: 'IMPORT_JOB_PARAMS_MISMATCH',
        error: '该批次已在导入中（与本次「跳过重复」设置不同），请到任务中心查看或等待完成后再试',
      });
      return;
    }
    // 已终态 + 参数不同：落到下方新建 job（并覆盖 session 参数快照）
  }
  if (session.batchCount !== undefined && session.completedBatches?.length !== session.batchCount) {
    sendJson(res, 409, { ok: false, error: '仍有批次未上传，不能启动导入' });
    return;
  }
  if (Date.now() - session.updatedAt >= UPLOAD_IDLE_TTL_MS) {
    sendJson(res, 410, { ok: false, error: '上传任务已过期，请重新上传' });
    return;
  }

  // ── 并发闸门（2026-10-13 用户反馈：重复点重试各起一个 job）──────────────
  // ★ 位置在「同一 uploadId 幂等复用 jobId」分支之后：复用是幂等读，不该被拦。
  // 覆盖常规导入与子集重试两条路径（CLI 来源的在跑任务也计入，避免排队后撞 import.lock 白失败）。
  // ⚠️ 未覆盖 `/api/import/upload` 的 finalize 分支——前端已不再走该路径（上传一律不带 finalize，
  //    导入改由「预检 → 确认 → run」显式启动）；若将来恢复该用法需同样调用本闸门。
  if (rejectIfImportBusy(res, requestConfig, scope)) return;

  const job = createJob(scope, 'import', requestConfig, { operator });
  // 本次**实际生效**的 group（显式值 > 子集重试的上次快照 > 空）；只算一处，
  // 既用于 run 入参，也写进 session 快照供 `/api/import/prune` 同源重算（设计 S02 N-2）。
  const effectiveGroup = requestedGroup || retryParams?.group || '';
  // REQ-20261019-002：写入参数快照，供后续 run 判断"是否可幂等复用"；
  // REQ-20261019-001：`pickMode` / `group` 供 prune 重算候选时对齐口径。
  session = {
    ...session,
    state: 'importing',
    jobId: job.id,
    params: { skipDuplicates: requestedSkipDuplicates, pickMode: requestedPickMode, group: effectiveGroup },
    updatedAt: Date.now(),
  };
  try { writeUploadSession(sourceDir, session); } catch (error) {
    job.taskReporter.finish('failed', { error: '上传任务状态登记失败' });
    jobs.delete(job.id);
    throw error;
  }
  void runImportJob(job, {
    scope,
    sourceDir,
    skipDuplicates: requestedSkipDuplicates,
    // group 缺省 → undefined → handleDirectImport 按推断落点（与 CLI 语义一致，REQ-01）；
    // 不再用 scope 兜底（子目录会落 <scope>/<sub>，与 CLI 缺省落 <sub> 不一致）
    group: effectiveGroup || undefined,
    chunkSize: body.chunkSize ?? retryParams?.chunkSize,
    chunkOverlap: body.chunkOverlap ?? retryParams?.chunkOverlap,
    vector: body.vector ?? retryParams?.vector,
    tags: body.tags ?? retryParams?.tags,
    conflictMode: body.conflictMode ?? (retryParams?.conflictMode as ImportConflictMode | undefined),
    conflictSuffix: body.conflictSuffix ?? retryParams?.conflictSuffix,
    // R2：「重试未完成 N 篇」只处理名单内文件（已完成文件不重传/不重算 embedding）
    ...(isSubsetRetry ? { onlyRelPaths: retryOnly } : {}),
    // REQ-20261019-001：清理候选（子集重试场景由 import.ts 的 precheck 再拦一次）
    pickMode: requestedPickMode,
    pruneStale: requestedPruneStale && !isSubsetRetry,
    preserveRels: requestedPreserveRels.length > 0 ? requestedPreserveRels : undefined,
    uploadIncomplete,
    // S0-3：Web 端不提供预算覆盖（预算来自 scope 配置/默认值）；
    // 超限时 IMPORT_BUDGET_EXCEEDED 经 job 终态 error 透出
    budget: undefined,
    // 上传即回写（2026-11-13 用户拍板，见 RunImportArgs.wikiWriteback）
    wikiWriteback: true,
  }, requestConfig);

  sendJson(res, 202, { ok: true, jobId: job.id, scope });
}

// ─── POST /api/import/prune（REQ-20261019-001）──────────────────
/**
 * 删除「库中存在、本次目录已没有」的候选文档。
 *
 * 关键约束：
 *  - **服务端重算**：不信任前端清单。`uploadId` 优先（重扫同一暂存目录，与 run 完全同源），
 *    缺省回退到净化后的 `scannedRels`。两种来源都会重算 `pruneToken`，对不上即 409。
 *  - **`selected` 必填**：删除类接口不得用「缺省 = 全删」（fail-safe）。
 *  - **候选已空 → 200 allDone**：重复点击 / 上一次已删完不是错误。
 *  - `dryRun` 为查询语义：只重算并返回新清单与 token，不删除；闸门不通过也返回 200 + skipReason。
 *  - 删除复用 `executeBatchDelete`（自带 scope 写锁、草稿卫兵）；wiki 源文件按 `sourcePath`
 *    物理删除，**无回收站**。
 *
 * 与 run 必须同源的**三个输入**（任一不同源 → 候选集漂移 → token 恒失配，或误判「本地已删」）：
 *  1. `scannedRels`：run 用 scope 配置的 `import.extensions` 扫描，这里必须传同一白名单；
 *  2. `group`：取 run 时写入的 `session.params.group`（设计 S02 N-2），**不用前端表单实时值**
 *     —— 用户可能在导入后改过输入框，用表单值会让作用域漂移；
 *  3. `preserveRels`：上传失败的文件要并入有效集合。
 */
async function handleImportPrune(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  authScopes: string[] | null,
  requestConfig: KiConfig,
): Promise<void> {
  const body = (await readJsonBody(req)) as Record<string, unknown> | undefined;
  const scopeRaw = typeof body?.scope === 'string' ? body.scope : '';
  if (!scopeRaw) {
    sendJson(res, 400, { ok: false, code: 'PRUNE_MISSING_PARAM', error: '缺少 scope' });
    return;
  }
  // 越权判据与全站其余 handler 一致：`scopeAllowed` 含 `ALL_SCOPES` 通配
  //（全权 `--token` / `KI_MCP_TOKEN` 的授权集合就是 `['all']`）。直接 `includes(scope)`
  // 会把这类 Token 全判成越权 → 恒 403（code review Q1）。
  if (authScopes !== null && !scopeAllowed(authScopes, scopeRaw)) {
    rejectScopeViolation(res, scopeRaw, '/import/prune');
    return;
  }
  const scope = resolveScope(requestConfig, scopeRaw);
  const dryRun = body?.dryRun === true;
  // 只读门禁（REQ-20261029-001）：dryRun 是查询语义（只列候选、不删除）⇒ 放行；
  // 真正删除时拒绝（只读库不允许经 Web 删除文档）。
  if (!dryRun && rejectIfScopeReadonly(res, scope, 'http:/api/import/prune')) return;
  const token = typeof body?.token === 'string' ? body.token : '';
  const selectedRaw = body?.selected;
  if (!dryRun && !token) {
    sendJson(res, 400, { ok: false, code: 'PRUNE_MISSING_PARAM', error: '缺少 token' });
    return;
  }
  // `dryRun` 是查询语义，不需要勾选清单；真正删除时 `selected` 必填（fail-safe）
  if (!dryRun && !Array.isArray(selectedRaw)) {
    sendJson(res, 400, { ok: false, code: 'PRUNE_MISSING_PARAM', error: '缺少 selected（删除类接口不允许缺省为全部候选）' });
    return;
  }
  const selected: { group: string; relation: string }[] = [];
  const selectedSeen = new Set<string>();
  for (const item of Array.isArray(selectedRaw) ? selectedRaw : []) {
    const entry = item as { group?: unknown; relation?: unknown } | null;
    const group = typeof entry?.group === 'string' ? entry.group.trim() : '';
    const relation = typeof entry?.relation === 'string' ? entry.relation.trim() : '';
    if (!group || !relation) continue;
    const key = `${group}\u0000${relation}`;
    if (selectedSeen.has(key)) continue;
    selectedSeen.add(key);
    selected.push({ group, relation });
  }

  // ── 还原「本次目录有哪些文件」：uploadId 优先，其次净化后的 scannedRels ──
  const uploadId = typeof body?.uploadId === 'string' ? body.uploadId.trim() : '';
  let scannedRels: string[] = sanitizeOnlyRelPaths(body?.scannedRels);
  /** run 时写入的上传会话参数快照（`group` / `pickMode`）——与 body 同名字段并存时**以快照为准** */
  let sessionParams: UploadSession['params'];
  if (uploadId) {
    // 与 `/api/import/run` 同口径：UUID 先过格式校验，避免把任意子路径当 uploadId
    if (!UPLOAD_ID_RE.test(uploadId)) {
      sendJson(res, 400, { ok: false, code: 'PRUNE_MISSING_PARAM', error: '非法 uploadId' });
      return;
    }
    const dir = path.join(getUploadsRoot(), uploadId);
    const root = path.normalize(getUploadsRoot());
    if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory() || !path.normalize(dir).startsWith(root + path.sep)) {
      sendJson(res, 400, {
        ok: false,
        code: 'PRUNE_SOURCE_UNAVAILABLE',
        error: '上次导入的暂存目录已清理（或 uploadId 非法），请重新导入一次后重试',
      });
      return;
    }
    if (!bindUploadScope(dir, scope)) {
      sendJson(res, 400, { ok: false, error: 'uploadId 与当前 scope 不匹配' });
      return;
    }
    // 会话快照损坏（JSON 结构不对）不应让删除接口 500：降级为「无快照」，由 body 兜底
    try { sessionParams = readUploadSession(dir)?.params; } catch { sessionParams = undefined; }
    // ★ 与 run 同源：run 是 `collectMarkdownFiles(sourceDir, extensions)`，白名单来自
    //   `scopes.<scope>.import.extensions`。这里若用默认 `.md`，放宽过扩展名（如 `.mdx`）
    //   的 scope 会把**仍在本地**的那批文件全判成「已删除」（code review Q2）。
    const extensions = resolveImportExtensions(requestConfig, scope);
    scannedRels = collectMarkdownFiles(dir, extensions).files;
  }

  // group 口径（设计 S02 N-2）：优先 run 时的快照；仅快照缺失（升级前的旧会话 / 脚本调用）时回落 body。
  const bodyGroup = typeof body?.group === 'string' ? body.group.trim() : '';
  const group = typeof sessionParams?.group === 'string' ? sessionParams.group : bodyGroup;
  if (!isSafeGroupPath(group)) {
    sendJson(res, 400, { ok: false, code: 'PRUNE_MISSING_PARAM', error: '非法 group（不可为绝对路径或含 .. / 反斜杠）' });
    return;
  }

  if (scannedRels.length === 0) {
    sendJson(res, 400, {
      ok: false,
      code: 'PRUNE_SOURCE_UNAVAILABLE',
      error: '缺少本次扫描的文件集合（uploadId 已失效且未提供 scannedRels），请重新导入一次后重试',
    });
    return;
  }

  const importedGroups = [...new Set(scannedRels.map((rel) => resolveGroupForSource(group, rel, scope)))];
  // ★ 必须与 run 时同口径：run 用 preserveRels 把「上传失败的文件」并入有效集合，
  //   重算若漏掉它，候选集必然变大 → token 恒失配（code reviewed #1）。
  const preserveRels = sanitizeOnlyRelPaths(body?.preserveRels);

  try {
    const plan = planImportPrune({
      scope,
      group,
      scannedRels,
      preserveRels,
      importedGroups,
      precheck: { pruneStale: true, pickMode: 'dir', subsetRetry: false, uploadIncomplete: false, scannedCount: scannedRels.length },
    });

    if (dryRun) {
      sendJson(res, 200, { ok: true, scope, dryRun: true, plan });
      return;
    }
    if (plan.skipReason) {
      sendJson(res, 400, {
        ok: false,
        code: 'PRUNE_CHECK_DISABLED',
        error: plan.skipDetail ?? '清理条件不满足',
        skipReason: plan.skipReason,
        skipDetail: plan.skipDetail,
      });
      return;
    }
    if (plan.total === 0) {
      sendJson(res, 200, { ok: true, scope, allDone: true, requested: 0, selected: 0, deleted: 0, skipped: [], failed: [] });
      return;
    }
    if (plan.overLimit) {
      sendJson(res, 400, {
        ok: false,
        code: 'PRUNE_OVER_LIMIT',
        error: `候选 ${plan.total} 篇，超过单次上限：请用 CLI 清理，或先在本地恢复部分文件后重新导入`,
      });
      return;
    }
    if (!verifyPruneToken(plan, token)) {
      sendJson(res, 409, {
        ok: false,
        code: 'PRUNE_TOKEN_STALE',
        error: '库在这期间发生了变化，请刷新候选清单后重试',
      });
      return;
    }

    // 只删「重算后仍在候选集内」的项；其余归入 skipped（幂等，不报错）
    const candidateKeys = new Set(plan.items.map((item) => `${item.group}\u0000${item.relation}`));
    const toDelete: { group: string; relation: string }[] = [];
    const skipped: { group: string; relation: string; reason: string }[] = [];
    for (const item of selected) {
      if (candidateKeys.has(`${item.group}\u0000${item.relation}`)) toDelete.push(item);
      else skipped.push({ ...item, reason: 'not-in-candidates' });
    }
    if (toDelete.length === 0) {
      sendJson(res, 200, { ok: true, scope, requested: plan.total, selected: 0, deleted: 0, skipped, failed: [] });
      return;
    }

    // S-04：显式声明会删 wiki 镜像文件 —— 从"隐式默认 true"变"代码里看得见"。
    // 为什么删：镜像不删的话，下次 `ki import --source <wiki目录>` 会把文档原样导回来，
    // 清理等于白做。用户在任务详情卡片上看到的 warning 与这里一致。
    const batch = await executeBatchDelete(scope, toDelete, { wikiDelete: true });
    const failed = batch.results
      .filter((item) => !item.deleted)
      .map((item) => ({ group: item.group, relation: item.relation, reason: item.reason ?? '删除失败' }));
    sendJson(res, 200, {
      ok: true,
      scope,
      requested: plan.total,
      selected: toDelete.length,
      deleted: batch.results.filter((item) => item.deleted).length,
      skipped,
      failed,
    });
  } catch (err) {
    sendJson(res, 500, { ok: false, code: 'PRUNE_FAILED', error: `清理失败：${(err as Error).message}` });
  }
}

// ─── POST /api/datasource/prune（设计 S-03）──────────────

/**
 * 数据源待删候选的删除接口（唯一写接口）。
 *
 * 安全边界：
 *  - 鉴权与 `/import/prune` 同款（`scopeAllowed` 含 `all` 通配）
 *  - 服务端按**当前源目录**重算候选，不信任前端清单；token 失配 409
 *  - `selected` 必填且 ≤500；只删「可见 items ∩ selected」
 *  - 强制 `wikiDelete:false`：只删知识库记录，不动源目录文件
 */
async function handleDatasourcePrune(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  authScopes: string[] | null,
  requestConfig: KiConfig,
): Promise<void> {
  const body = (await readJsonBody(req)) as Record<string, unknown> | undefined;
  const scopeRaw = typeof body?.scope === 'string' ? body.scope.trim() : '';
  if (!scopeRaw) {
    sendJson(res, 400, { ok: false, code: 'PRUNE_MISSING_PARAM', error: '缺少 scope' });
    return;
  }
  if (authScopes !== null && !scopeAllowed(authScopes, scopeRaw)) {
    rejectScopeViolation(res, scopeRaw, '/datasource/prune');
    return;
  }
  const dryRun = body?.dryRun === true;
  const token = typeof body?.token === 'string' ? body.token : '';
  if (!dryRun && !token) {
    sendJson(res, 400, { ok: false, code: 'PRUNE_MISSING_PARAM', error: '缺少 token' });
    return;
  }
  const selectedRaw = Array.isArray(body?.selected) ? body.selected : [];
  const selected: { group: string; relation: string }[] = [];
  for (const item of selectedRaw) {
    const entry = item as { group?: unknown; relation?: unknown } | null;
    const group = typeof entry?.group === 'string' ? entry.group.trim() : '';
    const relation = typeof entry?.relation === 'string' ? entry.relation.trim() : '';
    if (group && relation) selected.push({ group, relation });
  }
  if (!dryRun && selected.length === 0) {
    sendJson(res, 400, {
      ok: false,
      code: 'PRUNE_EMPTY_SELECTION',
      error: 'selected 为空（删除类接口不允许缺省为全部候选）',
    });
    return;
  }

  let scope: string;
  try {
    scope = resolveScope(requestConfig, scopeRaw);
  } catch (err) {
    sendJson(res, 400, { ok: false, code: 'INVALID_SCOPE', error: (err as Error).message });
    return;
  }

  const result = await executeDatasourcePrune({ scope, token, selected, dryRun, config: requestConfig });
  if (result.ok) {
    if (result.dryRun) {
      // allCandidateSourcePaths 只在超限时存在，是服务端持久化用的内部字段（可达数万条），
      // 不下发给页面
      const { allCandidateSourcePaths, ...planForClient } = result.plan;
      sendJson(res, 200, { ok: true, scope, dryRun: true, plan: planForClient });
    } else {
      sendJson(res, 200, {
        ok: true,
        scope,
        deleted: result.deleted,
        failed: result.failed,
        results: result.results,
        skipped: result.skipped,
        // candidateSourcePaths 是服务端重算基线（超限时可达数万条），不下发
        pendingDelete: toClientPending(result.pendingDelete),
      });
    }
    return;
  }
  const status = result.code === 'PRUNE_TOKEN_STALE' || result.code === 'PRUNE_BLOCKED'
    ? 409
    : result.code === 'PRUNE_FAILED' ? 500 : 400;
  sendJson(res, status, {
    ok: false,
    scope,
    code: result.code,
    error: result.error,
    ...(result.plan?.skipDetail ? { skipDetail: result.plan.skipDetail } : {}),
  });
}

// ─── GET /api/datasource/list | detail（设计 S-04）────────

const DATASOURCE_STALE_MS = 24 * 60 * 60 * 1000;

/** 正在跑 datasource-sync 的 scope → 运行态（台账不可读时降级为空 Map：不能因它让列表 500） */
function activeDatasourceSyncByScope(config: KiConfig): Map<string, DataSourceActiveSync> {
  try {
    return pickActiveDatasourceSync(listTaskRecords(config));
  } catch {
    return new Map();
  }
}

/**
 * 列表（跨 scope）。
 * ★ 鉴权两段式：带 `?scope=` 时走 `scopeAllowed`；**省略 scope 时必须在 handler 内按
 *   `authScopes` 过滤**——只读白名单只约束"以 default 身份能否调用"，不限制返回范围。
 */
function handleDatasourceList(
  res: http.ServerResponse,
  url: URL,
  requestConfig: KiConfig,
  authScopes: string[] | null,
): void {
  const scopeFilter = (url.searchParams.get('scope') ?? '').trim();
  if (scopeFilter && authScopes !== null && !scopeAllowed(authScopes, scopeFilter)) {
    rejectScopeViolation(res, scopeFilter, '/datasource/list');
    return;
  }
  const visible = (scope: string): boolean => authScopes === null || scopeAllowed(authScopes, scope);
  const inFilter = (scope: string): boolean => !scopeFilter || scope === scopeFilter;
  const scan = scanDataSources(requestConfig);
  const activeSync = activeDatasourceSyncByScope(requestConfig);
  const now = Date.now();

  const sources = scan.registered
    .filter(({ scope }) => visible(scope) && inFilter(scope))
    .map(({ scope, record }) => {
      const active = activeSync.get(scope) ?? null;
      return {
        scope,
        type: record.type,
        git: record.git
          ? {
            repoRoot: record.git.repoRoot,
            relativeRoot: record.git.relativeRoot,
            branch: record.git.branch,
            managed: record.git.managed,
            shortCommit: record.lastSync?.git?.shortCommit ?? null,
            commitTime: record.lastSync?.git?.authorTime ?? null,
            untrackedMarkdown: record.lastSync?.git?.untrackedMarkdown ?? 0,
          }
          : null,
        dir: record.dir,
        group: record.group,
        // 映射（REQ-20261104-002）：页面唯一真相；`group` / `git.relativeRoot` 只是首条兼容位
        mappings: mappingsOf(record),
        conflictMode: record.conflictMode,
        vector: record.vector,
        registeredAt: record.createdAt,
        updatedAt: record.updatedAt,
        lastSync: record.lastSync
          ? {
            at: record.lastSync.at,
            durationMs: record.lastSync.durationMs,
            state: record.lastSync.state,
            files: record.lastSync.result.files,
            pendingDelete: {
              total: record.lastSync.pendingDelete.total,
              overLimit: record.lastSync.pendingDelete.overLimit,
              stale: record.lastSync.pendingDelete.stale,
              blocked: record.lastSync.pendingDelete.blocked,
            },
          }
          : null,
        // activeState 是状态的唯一精确口径；running 保留为派生值（activeState !== null）
        running: active !== null,
        activeState: active?.state ?? null,
        activeStartedAt: active?.startedAt ?? null,
        stale: record.lastSync ? now - record.lastSync.at > DATASOURCE_STALE_MS : true,
        schedule: toScheduleView(record.schedule, record.lastSync, now),
        syncAvailability: computeSyncAvailability({
          type: record.type,
          lastSync: record.lastSync,
          active: active !== null,
          now,
        }),
      };
    });

  res.setHeader('Cache-Control', 'no-store');
  sendJson(res, 200, {
    ok: true,
    total: sources.length,
    // 能力声明：旧 daemon 不返回 ⇒ 页面隐藏「编辑」与只读开关（而不是让用户填完再报错）
    capabilities: { datasourceUpdate: true, scopeReadonly: true },
    schedulerDisabled: isDataSourceSchedulerDisabled(),
    sources,
    missing: scan.missing
      .filter(({ scope }) => visible(scope) && inFilter(scope))
      .map(({ scope, reason }) => {
        const read = readDataSource(scope);
        return {
          scope,
          reason,
          ...(read.ok ? { schedule: toScheduleView(read.record.schedule, read.record.lastSync, now) } : {}),
        };
      }),
    corrupt: scan.corrupt.filter(({ scope }) => visible(scope) && inFilter(scope)),
  });
}

/** 详情（单 scope）：完整 datasource.json + running；内部重算基线不下发 */
function handleDatasourceDetail(
  res: http.ServerResponse,
  url: URL,
  requestConfig: KiConfig,
  authScopes: string[] | null,
): void {
  const scopeRaw = (url.searchParams.get('scope') ?? '').trim();
  if (!scopeRaw) {
    sendJson(res, 400, { ok: false, code: 'PRUNE_MISSING_PARAM', error: '缺少 scope' });
    return;
  }
  if (authScopes !== null && !scopeAllowed(authScopes, scopeRaw)) {
    rejectScopeViolation(res, scopeRaw, '/datasource/detail');
    return;
  }
  let scope: string;
  try {
    scope = resolveScope(requestConfig, scopeRaw);
  } catch (err) {
    sendJson(res, 400, { ok: false, code: 'INVALID_SCOPE', error: (err as Error).message });
    return;
  }
  const read = readDataSource(scope);
  if (!read.ok) {
    sendJson(res, read.code === 'NOT_FOUND' ? 404 : 400, {
      ok: false,
      code: read.code === 'NOT_FOUND' ? 'DATASOURCE_NOT_FOUND' : read.code,
      error: read.error,
    });
    return;
  }
  const active = activeDatasourceSyncByScope(requestConfig).get(scope) ?? null;
  const running = active !== null;
  let lastSync = read.record.lastSync;
  if (lastSync) {
    // 内部字段不下发：candidateSourcePaths（重算基线，可达数万条）与 seenRels（扫描清单，页面不消费）
    const { candidateSourcePaths: _base, ...pendingSafe } = lastSync.pendingDelete;
    const { seenRels: _seen, ...syncSafe } = lastSync;
    lastSync = { ...syncSafe, pendingDelete: pendingSafe } as unknown as typeof lastSync;
  }
  res.setHeader('Cache-Control', 'no-store');
  sendJson(res, 200, {
    ok: true,
    running,
    activeState: active?.state ?? null,
    activeStartedAt: active?.startedAt ?? null,
    syncAvailability: computeSyncAvailability({
      type: read.record.type,
      lastSync: read.record.lastSync,
      active: running,
    }),
    schedulerDisabled: isDataSourceSchedulerDisabled(),
    source: {
      ...read.record,
      lastSync,
      schedule: toScheduleView(read.record.schedule, read.record.lastSync),
    },
  });
}

// ─── POST /api/datasource/sync（S-03）────────────────────

/**
 * 页面同步闸门：单 daemon 进程内 per-scope Map。
 * 关闭「两个并发 POST 都读到无 active」的 check-then-create 竞态；
 * 任务 finish / submit 失败都必须释放。
 */
const pageSyncGates = new Map<string, string>();

/**
 * 同步任务执行体（页面 `POST /datasource/sync` 与 add-remote 首次同步共用）。
 * ★ 终态映射必须一致：ok→succeeded / partial→partial / cancelled→cancelled。
 */
async function runDatasourceSyncTask(
  task: TaskReporter,
  taskId: string,
  scope: string,
  full: boolean,
  config: KiConfig,
): Promise<void> {
  task.update({ state: 'running', startedAt: Date.now() });
  try {
    const result = await syncDataSource({
      scope,
      full,
      taskId,
      config,
      onProgress: (progress) => task.progress(progress),
      onPhase: (phase) => task.update({ phase }),
    });
    if (!result.ok) {
      task.finish('failed', { errorCode: result.code, error: result.error });
      return;
    }
    if (result.dryRun) {
      task.finish('failed', { errorCode: 'SYNC_UNEXPECTED_DRY_RUN', error: '页面同步不应返回 dry-run' });
      return;
    }
    const state = result.summary.state;
    task.finish(
      state === 'ok' ? 'succeeded' : state === 'partial' ? 'partial' : state === 'cancelled' ? 'cancelled' : 'failed',
      {
        result: toDatasourceSyncResultSnapshot(result),
        ...(state === 'partial'
          ? { error: '部分文件未完成', recoveryHint: '修复后重试同步；未完成文件会自动重试' }
          : {}),
      },
    );
    if (state === 'ok' || state === 'partial') await resetScheduleFailures(scope);
  } catch (err) {
    task.finish('failed', { errorCode: (err as { code?: string }).code ?? 'SYNC_FAILED', error: (err as Error).message });
  } finally {
    // 手动同步完成后 nextRunAt 以新的 lastSync.at 重算
    refreshDataSourceScheduler();
  }
}

// ─── POST /api/datasource/schedule（S-01）────────────────

async function handleDatasourceSchedule(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  authScopes: string[] | null,
  requestConfig: KiConfig,
): Promise<void> {
  let body: { scope?: unknown; schedule?: unknown } = {};
  try {
    body = await readJsonBody(req) as { scope?: unknown; schedule?: unknown };
  } catch {
    sendJson(res, 400, { ok: false, code: 'INVALID_JSON', error: '请求体不是合法 JSON' });
    return;
  }
  const scopeRaw = typeof body.scope === 'string' ? body.scope.trim() : '';
  if (!scopeRaw) {
    sendJson(res, 400, { ok: false, code: 'SCHEDULE_MISSING_SCOPE', error: '缺少 scope' });
    return;
  }
  if (authScopes !== null && !scopeAllowed(authScopes, scopeRaw)) {
    rejectScopeViolation(res, scopeRaw, '/datasource/schedule');
    return;
  }
  const result = await saveDataSourceSchedule({
    scope: scopeRaw,
    schedule: body.schedule,
    config: requestConfig,
  });
  if (!result.ok) {
    const status = result.code === 'INVALID_SCOPE'
      ? 400
      : result.code === 'NOT_FOUND' || result.code === 'NOT_REGISTERED'
        ? 404
        : result.code === 'SCHEDULE_STALE' || result.code === 'SCOPE_OPERATION_BUSY'
          ? 409
          : result.code === 'CORRUPT'
            ? 400
            : result.code.startsWith('SCHEDULE_') ? 400 : 500;
    sendJson(res, status, {
      ok: false,
      scope: result.scope,
      code: result.code === 'NOT_FOUND' ? 'DATASOURCE_NOT_FOUND' : result.code,
      error: result.error,
      ...(result.field ? { details: { field: result.field } } : {}),
      ...(result.current ? { current: result.current } : {}),
    });
    return;
  }
  refreshDataSourceScheduler();
  const now = Date.now();
  const view = toScheduleView(result.record.schedule, result.record.lastSync, now);
  sendJson(res, 200, {
    ok: true,
    scope: result.scope,
    schedule: view,
    nextRunAt: view.nextRunAt,
    warnings: result.warnings,
    schedulerDisabled: isDataSourceSchedulerDisabled(),
  });
}

async function handleDatasourceSync(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  authScopes: string[] | null,
  requestConfig: KiConfig,
  operator: TaskOperator,
): Promise<void> {
  let body: { scope?: unknown; full?: unknown } = {};
  try {
    body = await readJsonBody(req) as { scope?: unknown; full?: unknown };
  } catch {
    sendJson(res, 400, { ok: false, code: 'INVALID_JSON', error: '请求体不是合法 JSON' });
    return;
  }
  const scopeRaw = typeof body.scope === 'string' ? body.scope.trim() : '';
  if (!scopeRaw) {
    sendJson(res, 400, { ok: false, code: 'DATASOURCE_SYNC_MISSING_SCOPE', error: '缺少 scope' });
    return;
  }
  if (authScopes !== null && !scopeAllowed(authScopes, scopeRaw)) {
    rejectScopeViolation(res, scopeRaw, '/datasource/sync');
    return;
  }
  let scope: string;
  try {
    scope = resolveScope(requestConfig, scopeRaw);
  } catch (err) {
    sendJson(res, 400, { ok: false, code: 'INVALID_SCOPE', error: (err as Error).message });
    return;
  }
  const read = readDataSource(scope);
  if (!read.ok) {
    sendJson(res, read.code === 'NOT_FOUND' ? 404 : 400, {
      ok: false,
      code: read.code === 'NOT_FOUND' ? 'DATASOURCE_NOT_FOUND' : read.code,
      error: read.error,
    });
    return;
  }
  const record = read.record;
  const full = body.full === true;

  // 严格读台账：读失败必须 503，不能放行重复同步
  let tasks: ReturnType<typeof listTaskRecords>;
  try {
    tasks = listTaskRecords(requestConfig);
  } catch (err) {
    sendJson(res, 503, { ok: false, code: 'TASK_REGISTRY_UNAVAILABLE', error: `任务台账不可读，同步未启动：${(err as Error).message}` });
    return;
  }
  const activeTask = tasks.find((task) => task.scope === scope
    && task.operation === 'datasource-sync'
    && (task.state === 'queued' || task.state === 'running'));
  if (activeTask) {
    sendJson(res, 409, {
      ok: false,
      code: 'SYNC_ALREADY_RUNNING',
      error: '该数据源已有同步任务在排队或执行中',
      taskId: activeTask.id,
    });
    return;
  }
  const availability = computeSyncAvailability({ type: record.type, lastSync: record.lastSync, active: false });
  if (!availability.allowed) {
    sendJson(res, 429, {
      ok: false,
      code: 'SYNC_RATE_LIMITED',
      error: `普通目录数据源 30 分钟内只能同步一次。如需立即同步，请执行：ki datasource sync --scope ${scope}`,
      nextAvailableAt: availability.nextAvailableAt,
      retryAfterSec: availability.retryAfterSec,
    });
    return;
  }
  const reachable = checkSourceReachable(record.dir);
  if (!reachable.ok) {
    sendJson(res, 409, { ok: false, code: 'SOURCE_UNREACHABLE', error: reachable.reason });
    return;
  }
  if (pageSyncGates.has(scope)) {
    sendJson(res, 409, {
      ok: false,
      code: 'SYNC_ALREADY_RUNNING',
      error: '该数据源已有同步任务在排队或执行中',
      taskId: pageSyncGates.get(scope),
    });
    return;
  }
  const taskId = crypto.randomUUID();
  pageSyncGates.set(scope, taskId);

  // 占位后复核一次：防止在闸门外刚好完成/启动了别的同步
  const recheck = readDataSource(scope);
  const latest = recheck.ok ? recheck.record : record;
  const latestAvailability = computeSyncAvailability({ type: latest.type, lastSync: latest.lastSync, active: false });
  if (!latestAvailability.allowed) {
    pageSyncGates.delete(scope);
    sendJson(res, 429, {
      ok: false,
      code: 'SYNC_RATE_LIMITED',
      error: `普通目录数据源 30 分钟内只能同步一次。如需立即同步，请执行：ki datasource sync --scope ${scope}`,
      nextAvailableAt: latestAvailability.nextAvailableAt,
      retryAfterSec: latestAvailability.retryAfterSec,
    });
    return;
  }

  let task: TaskReporter;
  try {
    task = createTaskReporter(requestConfig, {
      id: taskId, source: 'web', operator, operation: 'datasource-sync', scope,
    });
  } catch (err) {
    pageSyncGates.delete(scope);
    sendJson(res, 503, { ok: false, code: 'TASK_REGISTRY_UNAVAILABLE', error: `后台任务状态登记失败，任务未启动：${(err as Error).message}` });
    return;
  }
  task.update({ params: datasourceSyncParams(latest, full) });

  const mode = datasourceSyncMode(latest, full);

  void getSharedOperationCoordinator().submit(
    { operation: 'datasource-sync', params: { scope, full } },
    () => runWithConfigSnapshot(requestConfig, async () => {
      try {
        await runDatasourceSyncTask(task, taskId, scope, full, requestConfig);
      } finally {
        pageSyncGates.delete(scope);
      }
    }),
    scope,
  ).catch((err) => {
    pageSyncGates.delete(scope);
    try {
      task.finish('failed', { errorCode: 'SYNC_FAILED', error: (err as Error).message });
    } catch { /* 台账写失败时只能放弃 */ }
  });

  sendJson(res, 200, { ok: true, scope, taskId, mode, state: 'queued' });
}

// ─── POST /api/datasource/add-remote（S-05）────────────────────

/**
 * add-remote 闸门：与 pageSyncGates 同源，防两个 POST 都读到「无 active」后各起一个任务。
 * 权威判据仍在 scope 锁内（登记存在性）；这里只是快速失败。
 */
const datasourceAddGates = new Map<string, string>();

/**
 * 登记成功后自动入队首次同步（必然是 full：没有 commit 水位）。
 * ★ 不 await submit：当前 add 任务还占着队列槽，await 会自死锁；
 *   submit 排在 add 之后，add 释放槽位即开始执行。
 */
function enqueueFirstDatasourceSync(
  scope: string,
  record: DataSourceRecord,
  config: KiConfig,
  operator: TaskOperator,
): string {
  const syncTaskId = crypto.randomUUID();
  const syncTask = createTaskReporter(config, {
    id: syncTaskId,
    source: 'web',
    operator,
    operation: 'datasource-sync',
    scope,
  });
  syncTask.update({ params: datasourceSyncParams(record, true) });
  void getSharedOperationCoordinator().submit(
    { operation: 'datasource-sync', params: { scope, full: true } },
    () => runWithConfigSnapshot(config, () => runDatasourceSyncTask(syncTask, syncTaskId, scope, true, config)),
    scope,
  ).catch((err) => {
    try {
      syncTask.finish('failed', { errorCode: 'SYNC_ENQUEUE_FAILED', error: (err as Error).message });
    } catch { /* 台账写失败时只能放弃 */ }
  });
  return syncTaskId;
}

async function handleDatasourceAddRemote(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  authScopes: string[] | null,
  requestConfig: KiConfig,
  operator: TaskOperator,
): Promise<void> {
  let body: {
    scope?: unknown; url?: unknown; branch?: unknown; subdir?: unknown; group?: unknown;
    /** 多映射（REQ-20261104-002）：`[{ subdir, group }]`，传了就以它为准 */
    mappings?: unknown;
    vector?: unknown; conflictMode?: unknown; conflictSuffix?: unknown;
    /** 兼容旧客户端：数据源 scope 现自动派生只读，该字段保留入参但不再处理 */
    readonly?: unknown;
  } = {};
  try {
    body = await readJsonBody(req) as typeof body;
  } catch {
    sendJson(res, 400, { ok: false, code: 'INVALID_JSON', error: '请求体不是合法 JSON' });
    return;
  }
  const scopeRaw = typeof body.scope === 'string' ? body.scope.trim() : '';
  if (!scopeRaw) {
    sendJson(res, 400, { ok: false, code: 'INVALID_SCOPE', error: '缺少 scope' });
    return;
  }
  if (authScopes !== null && !scopeAllowed(authScopes, scopeRaw)) {
    rejectScopeViolation(res, scopeRaw, '/datasource/add-remote');
    return;
  }
  let scope: string;
  try {
    scope = resolveScope(requestConfig, scopeRaw);
  } catch (err) {
    sendJson(res, 400, { ok: false, code: 'INVALID_SCOPE', error: (err as Error).message });
    return;
  }

  const url = typeof body.url === 'string' ? body.url.trim() : '';
  // file:// 默认拒绝（本地目录请走 --source）；`KI_DATASOURCE_ALLOW_FILE_URL=1` 仅供隔离测试
  const allowFileUrl = process.env.KI_DATASOURCE_ALLOW_FILE_URL === '1';
  const urlCheck = validateGitUrl(url, { allowFile: allowFileUrl });
  if (!urlCheck.ok) {
    sendJson(res, 400, { ok: false, code: urlCheck.code, error: urlCheck.error });
    return;
  }
  const subdir = typeof body.subdir === 'string' ? body.subdir.trim().replace(/^\/+|\/+$/g, '') : '';
  if (!isSafeRelativeSubdir(subdir)) {
    sendJson(res, 400, { ok: false, code: 'INVALID_SUBDIR', error: `非法子目录：${String(body.subdir)}` });
    return;
  }
  const branch = typeof body.branch === 'string' ? body.branch.trim() : '';
  if (branch) {
    const branchCheck = await validateBranchName(branch);
    if (!branchCheck.ok) {
      sendJson(res, 400, { ok: false, code: 'INVALID_BRANCH', error: branchCheck.error });
      return;
    }
  }
  const group = typeof body.group === 'string' ? body.group.trim() : '';
  if (group && !isUserAssignableGroup(group)) {
    sendJson(res, 400, { ok: false, code: 'INVALID_GROUP', error: `非法 Group 路径：${group}（不可为绝对路径、含 .. / 反斜杠，或使用保留名 "__root__"）` });
    return;
  }
  /**
   * 多映射（REQ-20261104-002）：`mappings` 为权威；未传时退回单值 subdir / group（CLI 与旧页面）。
   * 校验放在这里而不是等 clone 完成后 —— 校验失败不该让人等一次几分钟的 clone。
   */
  // ★ 传了 mappings 就必须严格归一：空数组 / 全脏项 → 由 validateMappings 报 MAPPING_EMPTY，
  //   不能退回"旧字段兜底"（那会把空数组静默当成一条根映射，用户以为改成功）。
  const mappingsInput = body.mappings !== undefined
    ? (normalizeMappingInput(body.mappings) ?? [])
    : undefined;
  if (mappingsInput) {
    const mappingIssue = validateMappings(mappingsInput);
    if (mappingIssue) {
      sendJson(res, 400, {
        ok: false,
        code: mappingIssue.code,
        error: mappingIssue.error,
        ...(mappingIssue.index !== undefined ? { mappingIndex: mappingIssue.index } : {}),
        ...(mappingIssue.conflictIndex !== undefined ? { conflictIndex: mappingIssue.conflictIndex } : {}),
      });
      return;
    }
  }

  const read = readDataSource(scope);
  if (read.ok) {
    sendJson(res, 409, {
      ok: false,
      code: 'DATASOURCE_EXISTS',
      error: `scope「${scope}」已登记数据源；请先取消登记（ki datasource remove --scope ${scope}${read.record.git?.managed ? ' --purge' : ''}）`,
    });
    return;
  }
  if (read.code !== 'NOT_FOUND') {
    sendJson(res, 400, { ok: false, code: read.code, error: read.error });
    return;
  }

  // 已有同 remote+branch 的托管 clone 时，子目录可立即校验（不 clone、不建任务）。
  // 复用前先 fetch 对齐远端：只 readdir 陈旧工作树会把远端新增的子目录判成「不存在」。
  const reusable = findReusableManagedClone(requestConfig, urlCheck.url, branch || null);
  if (reusable) {
    let invalid: { code: string; error: string; hint?: string; staleWarning?: string } | null = null;
    try {
      await withManagedCloneLock(reusable.repoRoot, 'datasource-add-preflight', async () => {
        const refreshed = await refreshManagedClone(reusable.repoRoot, reusable.remoteBranch);
        const checked = checkManagedSubdir(reusable.repoRoot, subdir, requestConfig, scope);
        if (!checked.ok) {
          invalid = {
            code: checked.code,
            error: checked.error,
            ...(checked.hint ? { hint: checked.hint } : {}),
            ...(refreshed.staleWarning ? { staleWarning: refreshed.staleWarning } : {}),
          };
        }
      });
    } catch (err) {
      // 正在同步时不做前置判断，交给任务内的复用校验（会返回 CLONE_BUSY 或校验结果）
      if ((err as NodeJS.ErrnoException).code !== 'SCOPE_OPERATION_BUSY') throw err;
    }
    if (invalid) {
      const detail = invalid as { code: string; error: string; hint?: string; staleWarning?: string };
      sendJson(res, 400, {
        ok: false,
        code: detail.code,
        error: `${detail.error}${detail.hint ? `；${detail.hint}` : ''}${detail.staleWarning ? `；${detail.staleWarning}` : ''}`,
      });
      return;
    }
  }

  let tasks: ReturnType<typeof listTaskRecords>;
  try {
    tasks = listTaskRecords(requestConfig);
  } catch (err) {
    sendJson(res, 503, { ok: false, code: 'TASK_REGISTRY_UNAVAILABLE', error: `任务台账不可读，添加未启动：${(err as Error).message}` });
    return;
  }
  const activeTask = tasks.find((task) => task.scope === scope
    && (task.operation === 'datasource-add-remote' || task.operation === 'datasource-sync')
    && (task.state === 'queued' || task.state === 'running'));
  if (activeTask) {
    sendJson(res, 409, {
      ok: false,
      code: 'SYNC_ALREADY_RUNNING',
      error: '该 scope 已有数据源添加/同步任务在排队或执行中',
      taskId: activeTask.id,
    });
    return;
  }
  if (datasourceAddGates.has(scope)) {
    sendJson(res, 409, {
      ok: false,
      code: 'SYNC_ALREADY_RUNNING',
      error: '该 scope 已有数据源添加/同步任务在排队或执行中',
      taskId: datasourceAddGates.get(scope),
    });
    return;
  }

  const taskId = crypto.randomUUID();
  datasourceAddGates.set(scope, taskId);
  let task: TaskReporter;
  try {
    task = createTaskReporter(requestConfig, {
      id: taskId, source: 'web', operator, operation: 'datasource-add-remote', scope,
    });
  } catch (err) {
    datasourceAddGates.delete(scope);
    sendJson(res, 503, { ok: false, code: 'TASK_REGISTRY_UNAVAILABLE', error: `后台任务状态登记失败，任务未启动：${(err as Error).message}` });
    return;
  }
  if (group) task.update({ params: { group } });

  void getSharedOperationCoordinator().submit(
    { operation: 'datasource-add-remote', params: { scope, url: urlCheck.url } },
    () => runWithConfigSnapshot(requestConfig, async () => {
      task.update({ state: 'running', startedAt: Date.now(), phase: 'clone' });
      try {
        const added = await addRemoteDataSource({
          scope,
          url: urlCheck.url,
          branch: branch || null,
          subdir: subdir || null,
          group: group || null,
          ...(mappingsInput ? { mappings: mappingsInput } : {}),
          ...(body.vector === false ? { vector: false } : {}),
          ...(typeof body.conflictMode === 'string' && body.conflictMode.trim() ? { conflictMode: body.conflictMode.trim() } : {}),
          ...(typeof body.conflictSuffix === 'string' && body.conflictSuffix.trim() ? { conflictSuffix: body.conflictSuffix.trim() } : {}),
          allowFileUrl,
          config: requestConfig,
          onProgress: (progress) => task.progress({ phase: 'clone', done: progress.done, total: progress.total }),
        });
        if (!added.ok) {
          const recoveryHint = [added.hint, added.cleanupWarning].filter(Boolean).join('；');
          task.finish('failed', {
            errorCode: added.code,
            error: added.error,
            ...(recoveryHint ? { recoveryHint } : {}),
          });
          return;
        }
        task.update({ phase: 'queued-sync' });
        /*
         * REQ-20261222-001：登记数据源的 scope **自动派生只读**（isScopeReadonly 判 datasource.json 存在），
         * 不再需要把 scope 写入 scopeReadonly 名单。`body.readonly` 保留入参兼容（旧客户端仍可传，不再处理）。
         */
        let syncTaskId: string | null = null;
        let syncWarning: string | undefined;
        try {
          syncTaskId = enqueueFirstDatasourceSync(scope, added.record, requestConfig, operator);
        } catch (err) {
          syncWarning = `登记成功，但首次同步入队失败：${(err as Error).message}`;
        }
        task.finish('succeeded', {
          result: { syncTaskId },
          ...(syncWarning ? { errorCode: 'SYNC_ENQUEUE_FAILED', recoveryHint: `请执行 ki datasource sync --scope ${scope}` } : {}),
        });
      } catch (err) {
        task.finish('failed', { errorCode: (err as { code?: string }).code ?? 'ADD_REMOTE_FAILED', error: (err as Error).message });
      } finally {
        datasourceAddGates.delete(scope);
      }
    }),
    scope,
  ).catch((err) => {
    datasourceAddGates.delete(scope);
    try {
      task.finish('failed', { errorCode: 'ADD_REMOTE_FAILED', error: (err as Error).message });
    } catch { /* 台账写失败时只能放弃 */ }
  });

  sendJson(res, 200, { ok: true, scope, taskId, state: 'queued' });
}

// ─── POST /api/datasource/update（2026-10-30 需求：编辑同步参数）───────

/**
 * 编辑数据源同步参数（仅配置，不触发任务）。
 * - 运行中同步 → 409（改一半会被任务覆盖；scope 写锁也会兜底拒绝）
 * - `baseRevision` 不符 → 409 DATASOURCE_STALE（多标签页）
 * - 身份字段（scope / 源目录 / Git URL / 分支 / 子目录 / 落点 Group）不可改
 */
async function handleDatasourceUpdate(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  authScopes: string[] | null,
  requestConfig: KiConfig,
): Promise<void> {
  let body: { scope?: unknown; baseRevision?: unknown; patch?: unknown } = {};
  try {
    body = await readJsonBody(req) as typeof body;
  } catch {
    sendJson(res, 400, { ok: false, code: 'INVALID_JSON', error: '请求体不是合法 JSON' });
    return;
  }
  const scopeRaw = typeof body.scope === 'string' ? body.scope.trim() : '';
  if (!scopeRaw) {
    sendJson(res, 400, { ok: false, code: 'INVALID_SCOPE', error: '缺少 scope' });
    return;
  }
  if (authScopes !== null && !scopeAllowed(authScopes, scopeRaw)) {
    rejectScopeViolation(res, scopeRaw, '/datasource/update');
    return;
  }
  let scope: string;
  try {
    scope = resolveScope(requestConfig, scopeRaw);
  } catch (err) {
    sendJson(res, 400, { ok: false, code: 'INVALID_SCOPE', error: (err as Error).message });
    return;
  }
  if (!body.patch || typeof body.patch !== 'object' || Array.isArray(body.patch)) {
    sendJson(res, 400, { ok: false, code: 'INVALID_PATCH', error: '缺少 patch（要修改的字段）' });
    return;
  }
  const active = activeDatasourceSyncByScope(requestConfig).get(scope) ?? null;
  if (active) {
    sendJson(res, 409, {
      ok: false,
      code: 'SYNC_IN_PROGRESS',
      error: '该知识库正在同步，完成后再修改同步参数',
    });
    return;
  }
  const baseRevision = typeof body.baseRevision === 'number' && Number.isFinite(body.baseRevision)
    ? body.baseRevision
    : undefined;
  const result = await updateDataSourceConfig({
    scope,
    baseRevision,
    patch: body.patch as DataSourceConfigPatch,
    config: requestConfig,
  });
  if (!result.ok) {
    const status = result.code === 'NOT_FOUND'
      ? 404
      : result.code === 'DATASOURCE_STALE' || result.code === 'SCOPE_OPERATION_BUSY'
        ? 409
        : 400;
    sendJson(res, status, {
      ok: false,
      code: result.code,
      error: result.error,
      ...(result.field ? { field: result.field } : {}),
      ...(result.current ? { current: result.current } : {}),
    });
    return;
  }
  res.setHeader('Cache-Control', 'no-store');
  sendJson(res, 200, {
    ok: true,
    scope,
    record: result.record,
    changed: result.changed,
    schedulerDisabled: isDataSourceSchedulerDisabled(),
  });
}

// ─── POST /api/datasource/remove（2026-10-29 用户需求）─────────────

/**
 * 取消数据源登记（等价 CLI `ki datasource remove`）：**只删 datasource.json，不删库内文档**。
 *
 * 安全边界：
 *  - 鉴权同 sync（`scopeAllowed`，含 `all` 通配）
 *  - 同步 / 添加任务排队或执行中 → 409（此时删登记会让任务写到一半的 `lastSync` 落空）
 *  - `purge` 只清**托管 clone** 目录，且带引用计数：其他 scope 仍在复用时保留并回报原因
 *  - 登记已不存在 → 404 `DATASOURCE_NOT_FOUND`（不是 500）；`removed:false` 只出现在
 *    "读到之后、unlink 之前被并发删掉"的竞态里，按成功处理
 *  - 不可解析登记（CORRUPT/INVALID）默认 400；带 `force:true` 才移除——坏文件无法解析，
 *    这是页面唯一的清理出口（CLI `remove` 同样拒绝解析）
 */
async function handleDatasourceRemove(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  authScopes: string[] | null,
  requestConfig: KiConfig,
): Promise<void> {
  let body: { scope?: unknown; purge?: unknown } = {};
  try {
    body = await readJsonBody(req) as typeof body;
  } catch {
    sendJson(res, 400, { ok: false, code: 'INVALID_JSON', error: '请求体不是合法 JSON' });
    return;
  }
  const scopeRaw = typeof body.scope === 'string' ? body.scope.trim() : '';
  if (!scopeRaw) {
    sendJson(res, 400, { ok: false, code: 'DATASOURCE_REMOVE_MISSING_SCOPE', error: '缺少 scope' });
    return;
  }
  if (authScopes !== null && !scopeAllowed(authScopes, scopeRaw)) {
    rejectScopeViolation(res, scopeRaw, '/datasource/remove');
    return;
  }
  let scope: string;
  try {
    scope = resolveScope(requestConfig, scopeRaw);
  } catch (err) {
    sendJson(res, 400, { ok: false, code: 'INVALID_SCOPE', error: (err as Error).message });
    return;
  }
  const read = readDataSource(scope);
  if (!read.ok) {
    // 不可解析的登记（CORRUPT = JSON 坏 / INVALID = 字段非法）是页面唯一能清理的出口
    // （CLI remove 同样拒绝解析坏登记）：必须 `force:true` 显式表态。removeDataSource
    // 只 unlink 不解析，故坏文件也能移除；其余错误码照常拒绝。
    const forced = (read.code === 'CORRUPT' || read.code === 'INVALID') && body.force === true;
    if (!forced) {
      sendJson(res, read.code === 'NOT_FOUND' ? 404 : 400, {
        ok: false,
        scope,
        code: read.code === 'NOT_FOUND' ? 'DATASOURCE_NOT_FOUND' : read.code,
        error: read.code === 'NOT_FOUND' ? `scope「${scope}」没有数据源登记` : read.error,
      });
      return;
    }
  }
  // 严格读台账：读失败必须 503，不能靠"看起来没任务"就删登记
  let tasks: ReturnType<typeof listTaskRecords>;
  try {
    tasks = listTaskRecords(requestConfig);
  } catch (err) {
    sendJson(res, 503, { ok: false, code: 'TASK_REGISTRY_UNAVAILABLE', error: `任务台账不可读，移除未执行：${(err as Error).message}` });
    return;
  }
  const activeTask = tasks.find((task) => task.scope === scope
    && (task.operation === 'datasource-sync' || task.operation === 'datasource-add-remote')
    && (task.state === 'queued' || task.state === 'running'));
  if (activeTask || pageSyncGates.has(scope) || datasourceAddGates.has(scope)) {
    sendJson(res, 409, {
      ok: false,
      scope,
      code: 'DATASOURCE_BUSY',
      error: '该数据源正在同步或添加，任务结束后再移除',
      taskId: activeTask?.id ?? pageSyncGates.get(scope) ?? datasourceAddGates.get(scope),
    });
    return;
  }

  const purge = body.purge === true;
  const result = await removeDataSource(scope, requestConfig);
  if (!result.ok) {
    const status = result.code === 'SCOPE_OPERATION_BUSY'
      ? 409
      : result.code === 'REMOVE_FAILED' ? 500 : 400;
    sendJson(res, status, { ok: false, scope, code: result.code, error: result.error });
    return;
  }

  const payload: Record<string, unknown> = {
    ok: true,
    scope,
    removed: result.removed,
    ...(result.lockPersisted !== undefined ? { lockPersisted: result.lockPersisted } : {}),
    ...(result.lockWarning ? { lockWarning: result.lockWarning } : {}),
  };
  // 托管 clone 只在 purge 且确属托管源时清理；引用计数 >0 一律保留（可能被其他 scope 复用）
  if (purge && result.managedCloneDir) {
    const managedDir = result.managedCloneDir;
    const repoRoot = path.join(managedDir, 'repo');
    payload.managedCloneDir = managedDir;
    try {
      const locked = await withManagedCloneLock(repoRoot, 'datasource-purge', async () => {
        const refs = countManagedRepoRefs(repoRoot, requestConfig, scope);
        if (refs > 0) return { refs, purge: null };
        return { refs, purge: await purgeManagedCloneDir(managedDir) };
      });
      if (locked.refs > 0) {
        payload.cloneRemoved = false;
        payload.cloneRemoveSkipped = true;
        payload.cloneRemoveReason = `其他 ${locked.refs} 个 scope 仍在使用该 clone，已保留 ${managedDir}`;
      } else if (locked.purge && locked.purge.removed) {
        payload.cloneRemoved = true;
      } else {
        payload.cloneRemoved = false;
        const reason = locked.purge && 'error' in locked.purge ? locked.purge.error : '未能清理托管目录';
        if (reason) payload.cloneRemoveError = reason;
      }
    } catch (err) {
      payload.cloneRemoved = false;
      payload.cloneRemoveError = (err as Error).message;
    }
  }
  sendJson(res, 200, payload);
}

// ─── 「重试未完成」的并发闸门（2026-10-13 用户反馈）─────────────//
// 现象：连点两次重试各起一个 job（第一次 running、第二次 queued）——重复处理同一批未完成文件。
// 根因是"能否重试"只看清单，而重试 job 结束前清单不会变（`taskId` 仍是旧任务）。
// 判据与任务中心列表同源（任务台账）；★ `unknown`（心跳过期）刻意**不计入**——它可能是死任务，
// 计入会让用户在任务台账 TTL（7 天）内彻底无法重试。

/**
 * 同 scope 正在跑的导入任务（`queued` / `running`）。
 * 入口共用：`/import/run`（子集重试与常规导入，统一在 `createJob` 之前判）与
 * `/import/retry-incomplete`（判据不得漂移）。
 * ★ 台账不可读时**抛错**（由 `rejectIfImportBusy` 转 503），不静默放行——否则闸门形同虚设。
 */
function activeImportTasks(config: KiConfig, scope: string): ReturnType<typeof listTaskRecords> {
  return listTaskRecords(config).filter((task) => task.scope === scope
    && task.operation === 'import'
    && (task.state === 'queued' || task.state === 'running'));
}

/** 409：已有导入在跑（入口共用错误码与文案，前端按 `code` 判定） */
function sendImportBusy(res: http.ServerResponse, active: ReturnType<typeof listTaskRecords>): void {
  sendJson(res, 409, {
    ok: false,
    code: 'INCOMPLETE_IMPORT_RUNNING',
    error: `该知识库已有导入任务在跑（${active.length} 个排队 / 进行中）：请等它完成后再继续`,
    activeTaskIds: active.map((task) => task.id),
  });
}

/**
 * 导入入口的统一并发闸门：**true = 已响应**（调用方直接 return）。
 * - 台账不可读 → 503 `TASK_REGISTRY_UNAVAILABLE`（与 `/api/tasks` 的 fail-loud 口径一致；
 *   静默放行会让闸门形同虚设，而这里防的正是"重复处理上千篇文件"）；
 * - 已有导入在跑 → 409（见 `sendImportBusy`）。
 */
function rejectIfImportBusy(res: http.ServerResponse, config: KiConfig, scope: string): boolean {
  let active: ReturnType<typeof listTaskRecords>;
  try {
    active = activeImportTasks(config, scope);
  } catch (error) {
    sendJson(res, 503, {
      ok: false,
      code: 'TASK_REGISTRY_UNAVAILABLE',
      error: `任务状态暂不可读，无法确认是否已有导入在跑：${(error as Error).message}`,
    });
    return true;
  }
  if (active.length === 0) return false;
  sendImportBusy(res, active);
  return true;
}

// ─── GET /api/import/incomplete（2026-10-13）─────────────

/**
 * 未完成清单摘要 —— 任务中心「重试未完成 N 篇」入口的**只读判据**。
 *
 * 为什么要它：重试此前只挂在导入页当前会话（浏览器凭据 uploadId + 内存 job 结果），
 * 任务中心对失败 / 取消 / 中断任务没有任何出路。本接口把服务端的 scope 级清单
 * （`.ki-import-incomplete.json`，跨进程 / 跨会话存活）暴露成前端可判定的状态。
 *
 * ★ 只读：不打开引擎、不写任何文件（调用方走 `read` 通道）。
 * ★ 不回显绝对路径：只给 `sourceKind` / `sourceExists` / 计数（沿用路径脱敏惯例）。
 */
function handleImportIncomplete(res: http.ServerResponse, scope: string): void {
  sendJson(res, 200, { ok: true, scope, ...summarizeImportIncomplete(scope, { uploadsRoot: getUploadsRoot() }) });
}

// ─── POST /api/import/retry-incomplete（2026-10-13）─────

/**
 * 按 scope 清单重试未完成文件（任务中心「重试未完成 N 篇」）。
 *
 * 与 `/api/import/run` 的差别：**前端无需提供 uploadId** —— 源目录由服务端按清单解析：
 *   - `upload` 来源（Web 上传暂存目录）：反解 uploadId 并校验与 scope 的绑定；
 *   - `external` 来源（CLI `--source` 的目录）：存在性校验后直接起 job，与 CLI
 *     `--retry-incomplete` 同语义。
 * 参数一律回落清单记录的原批次口径（切分 / 向量化 / 标签 / 冲突策略），
 * 不做前端表单默认值改写。
 *
 * ★ 归属校验：清单记录了写入它的任务 ID；请求带 `taskId` 且不一致 ⇒ 清单已被后续
 *   导入覆盖，**409 fail-loud**（不得静默重试错对象）。旧清单（无该字段）放行，
 *   响应 `legacy: true` 提示归属未知。
 * ★ 并发：复用 `runImportJob`（coordinator 串行 + `handleDirectImport` 内的 scope 写锁），
 *   不在此另造并发控制。
 */
async function handleImportRetryIncomplete(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  authScopes: string[] | null,
  requestConfig: KiConfig,
  operator: TaskOperator,
): Promise<void> {
  const body = (await readJsonBody(req)) as { scope?: string; taskId?: string } | undefined;
  if (!body?.scope) {
    sendJson(res, 400, { ok: false, error: '缺少 scope' });
    return;
  }
  // scope 越权校验（body.scope 必填，与 /import/run 同口径）
  if (authScopes !== null && !scopeAllowed(authScopes, body.scope)) {
    rejectScopeViolation(res, body.scope, '/import/retry-incomplete');
    return;
  }
  const scope = resolveScope(requestConfig, body.scope);
  // 只读门禁（REQ-20261029-001）：重试 = 继续一次写入。
  // 注意调用方不止上传导入页——后台任务页也提供重试，故 S04 在任务页同步置灰并给出 CLI 出路。
  if (rejectIfScopeReadonly(res, scope, 'http:/api/import/retry-incomplete')) return;
  const requestedTaskId = typeof body.taskId === 'string' && body.taskId.trim() ? body.taskId.trim() : undefined;

  const status = readImportIncompleteStatus(scope);
  if (status.corrupted) {
    sendJson(res, 400, {
      ok: false,
      code: 'INCOMPLETE_LIST_CORRUPTED',
      error: '未完成清单损坏（.ki-import-incomplete.json 无法解析）：请删除该文件后重新导入',
    });
    return;
  }
  const record = status.record;
  if (!record) {
    sendJson(res, 400, {
      ok: false,
      code: 'INCOMPLETE_LIST_MISSING',
      error: '没有待重试的未完成清单（可能已全部导入完成）：请重新导入整批',
    });
    return;
  }
  if (record.items.length === 0) {
    sendJson(res, 400, { ok: false, code: 'INCOMPLETE_LIST_EMPTY', error: '未完成清单为空，无需重试' });
    return;
  }
  if (record.taskId && requestedTaskId && record.taskId !== requestedTaskId) {
    sendJson(res, 409, {
      ok: false,
      code: 'INCOMPLETE_TASK_MISMATCH',
      error: '这份未完成清单已被后续导入覆盖（不属于该任务）：请到最新的导入任务重试，或重新导入整批',
      currentTaskId: record.taskId,
    });
    return;
  }
  const legacy = record.taskId === undefined;

  const sourceDir = path.resolve(record.sourceDir);
  const uploadId = uploadIdFromSourceDir(sourceDir, getUploadsRoot());
  if (!fs.existsSync(sourceDir)) {
    sendJson(res, 400, {
      ok: false,
      code: 'INCOMPLETE_SOURCE_MISSING',
      error: uploadId !== null
        ? '上次导入的暂存目录已不存在（可能已被清理）：请重新上传后导入'
        : '上次导入的源目录已不存在：请用当前源目录重新导入',
    });
    return;
  }
  // upload 来源：目录名必须是合法 uploadId，且与当前 scope 绑定一致（与 /import/run 同口径）
  if (uploadId !== null) {
    if (!UPLOAD_ID_RE.test(uploadId)) {
      sendJson(res, 400, { ok: false, code: 'INCOMPLETE_SOURCE_INVALID', error: '暂存目录名不是合法 uploadId，无法重试' });
      return;
    }
    if (!bindUploadScope(sourceDir, scope)) {
      sendJson(res, 400, { ok: false, error: '未完成清单的源目录与当前 scope 不匹配' });
      return;
    }
    // 批次完整性检查：与 /api/import/run 同口径（2026-10-13 评审 P2）——半上传目录不得起重试。
    // ★ 刻意**不**复制 `UPLOAD_IDLE_TTL_MS` 门禁：任务中心的事后重试正是要跨会话可用
    //  （清单本身是"还有哪些没导完"的权威来源），TTL 只用于约束"尚未开始导入的暂存目录"。
    let session: UploadSession | null = null;
    try {
      session = readUploadSession(sourceDir);
    } catch {
      sendJson(res, 400, { ok: false, code: 'INCOMPLETE_SOURCE_INVALID', error: '上传任务元数据损坏：请重新上传后导入' });
      return;
    }
    if (session?.batchCount !== undefined && (session.completedBatches?.length ?? 0) !== session.batchCount) {
      sendJson(res, 409, { ok: false, error: '仍有批次未上传，不能启动导入' });
      return;
    }
  }

  // ── 并发闸门（与 /import/run 共用同一实现、错误码与文案）──
  if (rejectIfImportBusy(res, requestConfig, scope)) return;

  // 条数上限与 /api/import/run 共用同一常量（两入口判据不得漂移）
  if (record.items.length > MAX_ONLY_REL_PATHS) {
    sendJson(res, 400, {
      ok: false,
      code: 'INCOMPLETE_LIST_TOO_LARGE',
      error: `未完成清单条数超限（${record.items.length} > ${MAX_ONLY_REL_PATHS}）：请重新导入整批`,
    });
    return;
  }

  const onlyRelPaths = record.items.map((item) => item.path).filter((item): item is string => Boolean(item));
  if (onlyRelPaths.length === 0) {
    sendJson(res, 400, { ok: false, code: 'INCOMPLETE_LIST_EMPTY', error: '未完成清单没有可用的文件路径' });
    return;
  }

  // REQ-20261019-004：血缘——本任务重试自哪个任务（清单归属，可能为 undefined 的 legacy 场景）
  const job = createJob(scope, 'import', requestConfig, { operator, retryOf: requestedTaskId });
  void runImportJob(job, {
    scope,
    sourceDir,
    // 参数回落清单（上次导入的实际口径），与 CLI --retry-incomplete 同语义
    group: record.params.group,
    chunkSize: record.params.chunkSize,
    chunkOverlap: record.params.chunkOverlap,
    vector: record.params.vector,
    tags: record.params.tags,
    conflictMode: record.params.conflictMode as ImportConflictMode | undefined,
    conflictSuffix: record.params.conflictSuffix,
    onlyRelPaths,
    budget: undefined,
    // 镜像原则（REQ-20261204-001 · S-02）：配了 wiki 回写的 scope，KB 新增了 wiki 也要新增。
    // 此前未传 → 缺省为假 → 重试补导的文档「KB 有、wiki 没有」，与其他导入通道行为不一致。
    wikiWriteback: true,
  }, requestConfig);

  sendJson(res, 202, {
    ok: true,
    jobId: job.id,
    scope,
    itemCount: onlyRelPaths.length,
    sourceKind: uploadId !== null ? 'upload' : 'external',
    ...(legacy ? { legacy: true } : {}),
  });
}

export interface RunImportArgs {
  scope: string;
  sourceDir: string;
  group?: string;
  chunkSize?: number;
  chunkOverlap?: number;
  vector?: boolean;
  tags?: string;
  conflictMode?: ImportConflictMode;
  conflictSuffix?: string;
  /** R2：只重试未完成子集（相对源目录路径） */
  onlyRelPaths?: string[];
  /** REQ-20261019-002：跳过疑似重复（真实判定在 `handleDirectImport` 内） */
  skipDuplicates?: boolean;
  /** REQ-20261019-001：本次选择方式（'dir' 才会计算清理候选） */
  pickMode?: 'dir' | 'files' | 'mixed';
  /** REQ-20261019-001：计算清理候选开关 */
  pruneStale?: boolean;
  /** REQ-20261019-001：上传失败的文件 rel（视为「本次有」） */
  preserveRels?: string[];
  /** REQ-20261019-001：上传不完整且无失败清单 —— 硬门槛 */
  uploadIncomplete?: boolean;
  /** S0-3：Web 端预算覆盖入口（当前不暴露给前端，预留保持 CLI/Web 同构） */
  budget?: HandleDirectImportArgs['budget'];
  /**
   * 导入成功后把本次完成的文档写回 `scopes.<scope>.wikiSync.sourceDir`。
   *
   * ★ 2026-11-13 用户拍板：**上传即回写**——Web 上传页（`/api/import/run`、分步 finalize）
   *   与对外上传接口（`/open/v1/import/upload`）都传 `true`，与 CLI `ki import` 同口径。
   *   此前只有 CLI 传，HTTP 链路全都不写回，而源码/文档只写了「CLI 会写回」，
   *   于是第三方调用方看着导入成功、wiki 目录却没有任何文件。
   *
   * 缺省（undefined）仍为不写回：数据源同步走 `handleDirectImport` 直连，不经本函数；
   * 「重试未完成」（`/api/import/retry-incomplete`）也刻意不传——用户裁定范围只到上传。
   */
  wikiWriteback?: boolean;
  /**
   * 文档身份（2026-11-16）：缺省 `true` = 数据源文档（`isImported`，分类固定 wiki）。
   *
   * **只有 `/open/v1/import/upload` 传 `false`**（用户 2026-11-16 拍板：Web 上传暂不动）。
   * 传 `false` 后上传的文档是普通文档，可带 `lifecycle` / `ttlDays` / `eventId`。
   */
  isDatasourceDocument?: boolean;
  /** 仅上传通道：分类（wiki / temp / event）；未传 = 新建 wiki / 覆盖保持原值 */
  lifecycle?: string;
  /** 仅 temp：期限天数（1~365） */
  ttlDays?: number;
  /** 仅 event：事件 id（`evt_…`）或 `#3` */
  eventId?: string;
  /** 仅上传通道（isDatasourceDocument:false）文档：可见性指定（'full' = 可检索 / 'hidden' = 不可检索）；未传 = 保持原指定（新建不写、覆盖沿用旧值） */
  visibilityOverride?: HandleDirectImportArgs['visibilityOverride'];
}

export async function runImportJob(job: Job, args: RunImportArgs, requestConfig: KiConfig): Promise<void> {
  // REQ-20261019-004（challenger 意见 2）：参数快照必须在**进入队列之前**写入——
  // 否则「排队中」的任务点开详情参数全为空，而那正是用户想确认策略的时刻。
  // `state/startedAt` 仍留在出队后（排队 ≠ 开始执行）。
  job.taskReporter.update({ params: toParamSnapshot('import', args, getUploadsRoot()) });
  // 入队前标记「在等锁」，拿到执行权（进入 coordinator 的 handler）时翻转。
  // 第三方轮询据此区分「排队」与「卡住」（其余消费方不读该字段）。
  job.waitingForScopeLock = true;
  try {
    const result = await getSharedOperationCoordinator().submit(
      { operation: 'import', params: { ...args, jobId: job.id } },
      () => runWithConfigSnapshot(requestConfig, async () => {
        job.waitingForScopeLock = false;
        job.taskReporter.update({ state: 'running', startedAt: Date.now() });
        try { await refreshVectorDimensionSnapshot(requestConfig, args.scope); } catch { /* 诊断失败不阻断导入 */ }
        try {
          return await handleDirectImport({
        scope: args.scope,
        sourceDir: args.sourceDir,
        group: args.group,
        chunkSize: args.chunkSize,
        chunkOverlap: args.chunkOverlap,
        vector: args.vector,
        tags: args.tags,
        conflictMode: args.conflictMode,
        conflictSuffix: args.conflictSuffix,
        onlyRelPaths: args.onlyRelPaths,
        // REQ-20261019-002：跳过疑似重复（缺省 undefined = 不计算跳过集，行为与改前一致）
        skipDuplicates: args.skipDuplicates,
        // 记忆导入来源区分 Web 上传通道（变动流水按真实渠道记录）
        memoryImportVia: 'Web 导入',
        memoryImportActor: 'Web 上传导入',
        // REQ-20261019-001：清理候选（缺省 undefined = 不计算，ImportResult 无 prune 字段）
        pickMode: args.pickMode,
        pruneStale: args.pruneStale,
        preserveRels: args.preserveRels,
        uploadIncomplete: args.uploadIncomplete,
        budget: args.budget,
        // 任务归属：写进未完成清单，供任务中心按任务校验重试归属（HTTP 路径）
        jobId: job.id,
        // 上传即回写（2026-11-13）：Web 上传页 / 对外上传接口都经本函数，口径见 RunImportArgs
        wikiWriteback: args.wikiWriteback,
        // 文档身份与分类（2026-11-16）：只有 /open/v1 上传传 isDatasourceDocument=false，
        // 其余调用点不传 → 缺省 true，行为与改前完全一致
        ...(args.isDatasourceDocument === false ? { isDatasourceDocument: false } : {}),
        ...(args.lifecycle !== undefined ? { lifecycle: args.lifecycle } : {}),
        ...(args.ttlDays !== undefined ? { ttlDays: args.ttlDays } : {}),
        ...(args.eventId !== undefined ? { eventId: args.eventId } : {}),
        // 可见性指定：与 lifecycle 同链路透传，漏传会静默回落为事件阶段档位
        ...(args.visibilityOverride !== undefined ? { visibilityOverride: args.visibilityOverride } : {}),
        onProgress: (progress) => {
          job.phase = progress.phase;
          job.progress = { done: progress.done, total: progress.total };
          job.taskReporter.progress({
            phase: progress.phase,
            done: progress.done,
            total: progress.total,
            persisted: progress.persisted,
            metadataPending: progress.metadataPending,
            failed: progress.failed,
            cancelled: progress.cancelled,
          });
        },
        abortSignal: job.abortController.signal,
          });
        } finally {
          try { await refreshVectorDimensionSnapshot(requestConfig, args.scope); } catch { /* keep the operation result authoritative */ }
        }
      }),
      args.scope,
      // S-01（REQ-20261009-003）：**不传 kind** —— 由 coordinator 的 `kindForOperation`
      // 按 operation 名推导为 `engine-only`（与 daemon 入口同源、单一真相）。
      // 本入口此前漏标，导致 Web 端导入期间 `/doc/list` 仍与导入串行（现场 25s 超时）。
    ).then((outcome) => outcome.result as ImportResult);
    job.state = 'done';
    job.result = result;
    job.phase = 'persist';
    // R1（REQ-20261009-001，Q2 同口径）：部分成功 → 任务态 partial（与 CLI 同源），
    // 但 `job.state` 保持 'done'（前端按 state 分支渲染完成态；不新增状态值以守契约）。
    // 未完成清单随 result.incomplete 下发，供前端展示与"重试未完成"使用。
    const partialState = result.partial || result.stats.errors > 0 ? 'partial' : 'succeeded';
    // ── S-02/S-03（REQ-20261009-003）：两级完成口径 ──
    // ①「可用」**此刻**成立：`usable=true` + 台账立刻写终态值 + phase 进入 `indexing`；
    // ② 索引整理已在 `handleDirectImport` 内**异步入队**，job **保持存活**至整理落定
    //    （`finishedAt` 在 finally 里赋值 ⇒ 反映"整件事"的结束时刻）；
    // ③ `state` 仍在"导入结果可用"那一刻置 'done' —— **不改既有契约**，前端只要在
    //    `indexState === 'indexing'` 时继续轮询即可，无需理解新的状态值。
    const maint = result.indexMaintenance;
    job.usable = true;
    job.indexMaintenance = maint;
    /**
     * ★ 未入队整理 ≠ 整理失败（2026-10-19）：`scheduled=false` 有三种正常原因——关闭向量、
     *   本批全部「内容未变」、全部重复被跳过。它们都只表示**没有产生需要整理的写入**，
     *   与「入队了但失败/超时」完全是两回事。此前把后者也置 `available`，前端据此渲染
     *   「索引整理未完成（可重试）」，让用户以为需要执行 `ki index-optimize`——
     *   而实际上什么都没有写，根本没有要整理的东西。
     *   `available` 从此只留给 1984 行的失败/降级分支。
     */
    job.indexState = maint?.scheduled ? 'indexing' : 'skipped';
    job.taskReporter.update({ state: partialState, phase: job.indexState });
    if (maint?.scheduled) {
      await whenIndexMaintenanceIdle(getIndexMaintenanceState().config.timeoutMs);
      const st = getIndexMaintenanceState();
      // 只认**本 scope** 的结果：`last` 可能属于并发整理的其他 scope（全局串行，非错误）
      const settled = st.last?.scope === args.scope ? st.last : undefined;
      if (settled?.ok === true) {
        job.indexState = 'optimized';
        job.taskReporter.update({ phase: 'optimized' });
      } else {
        // 失败/超时/未知一律降级为「可用」——**不判失败、不丢数据、不引导重建**（护栏 3）
        job.indexState = 'available';
        if (settled) {
          job.indexMaintenanceDegraded = { degraded: settled.degraded, reason: settled.reason };
        } else {
          /**
           * 等待窗口结束时 `last` 属于**其他 scope**（全局单飞队列里排在别的 scope 后面，
           * 或本 scope 的整理还没落定）⇒ 我们**不知道**结果，不是"失败"。
           * 此前这里不写 degraded，前端 fallback 成 'error'，把未知渲染成"整理未完成（error）"
           * 并引导用户执行 `ki index-optimize`——可能根本不需要重跑。
           */
          job.indexMaintenanceUnknown = true;
        }
        job.taskReporter.update({
          phase: 'available',
          ...(settled
            ? { recoveryHint: `索引整理未完成（${settled.degraded ?? 'error'}）；文档已可用，可执行 ki index-optimize -s ${args.scope} 重试` }
            : {}),
        });
      }
      // S-03 / A11：交叉判据（索引实体 ∨ 引擎信号）——整理落定后核对"索引是否真的建了"；
      // R6：同时写入任务台账（任务中心/详情可直接核对，不必开引擎诊断）
      job.indexReadiness = await readIndexReadiness(args.scope);
      job.taskReporter.update({ indexReadiness: job.indexReadiness });
    }
    const partialFiles = result.stats?.files;
    job.taskReporter.finish(partialState, {
      error: result.partial
        ? `完成 ${partialFiles?.completed ?? '?'} / 未完成 ${partialFiles?.incomplete ?? '?'} 个文件`
        : result.stats.errors > 0 ? result.errors[0]?.error ?? `${result.stats.errors} 项导入处理有错误` : undefined,
      recoveryHint: result.partial ? '未完成文件可在修复 embedding 后重试导入；已完成部分已可用。' : undefined,
      partialCommitted: result.stats.vectorized,
      // REQ-20261019-004：文件级结果摘要（任务中心回看口径）
      result: toResultSnapshot('import', result),
    });
  } catch (err) {
    const failure = err as Error & { code?: string; stats?: { partialCommitted?: number } };
    const code = failure.code;
    // REQ-20261019-002：错码独立下发，前端按码分流（不得靠文案匹配）
    job.errorCode = code;
    job.state = code === 'IMPORT_CANCELLED' ? 'cancelled' : 'failed';
    job.error = failure.message;
    const allDuplicates = code === 'ALL_FILES_DUPLICATES';
    job.taskReporter.finish(job.state === 'cancelled' ? 'cancelled' : 'failed', {
      // 全部重复不是系统故障：台账用引导性文案，并明确"未写入"
      error: allDuplicates
        ? '本批全部为疑似重复，未写入任何文件；如需建副本请改用「仍然导入」'
        : job.error,
      recoveryHint: allDuplicates
        ? '重新点击导入并选择「仍然导入」即可建副本；跳过本身不产生任何写入。'
        : code === 'VECTORIZATION_STOPPED'
          ? '检查 embedding 配置、鉴权与服务状态；确认后重试导入。'
          : undefined,
      partialCommitted: failure.stats?.partialCommitted,
      // REQ-20261019-004（challenger 意见 1）：失败/取消路径**通常没有** `stats.files`
      // （取消错误只有 message、全部重复只有 code、VECTORIZATION_STOPPED 是 chunk 级统计），
      // 故只落可判别错误码；文件级 N/M 由 error 文案承载，不虚构数字。
      errorCode: code,
      result: toResultSnapshot('import', failure),
    });
  } finally {
    job.finishedAt = Date.now();
    // 失败/取消路径也必须清掉「等锁」标记：否则排队期间就失败的 job 会被第三方
    // status 永远报成 queued（它靠这个标记判定排队，不读 state）。
    job.waitingForScopeLock = false;
    try {
      const session = readUploadSession(args.sourceDir);
      if (session?.jobId === job.id) {
        writeUploadSession(args.sourceDir, {
          ...session,
          state: job.state === 'done' ? 'done' : 'failed',
          updatedAt: Date.now(),
        });
      }
    } catch { /* job 的最终结果仍保留在内存 Map，元数据下次再处理 */ }
  }
}

// ─── POST /api/import/cancel ──────────────────────────

async function handleImportCancel(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  authScopes: string[] | null,
): Promise<void> {
  const body = (await readJsonBody(req)) as { jobId?: string } | undefined;
  const jobId = body?.jobId?.trim() ?? '';
  const job = jobId ? jobs.get(jobId) : undefined;
  if (!job) {
    sendJson(res, 404, { ok: false, error: 'job not found（服务可能已重启，请重新导入）' });
    return;
  }
  if (authScopes !== null && !scopeAllowed(authScopes, job.scope)) {
    rejectScopeViolation(res, job.scope, '/import/cancel');
    return;
  }
  if (job.state !== 'running') {
    sendJson(res, 409, { ok: false, error: `任务已结束：${job.state}`, jobId, state: job.state });
    return;
  }
  job.cancelRequested = true;
  job.abortController.abort();
  sendJson(res, 202, { ok: true, jobId, state: 'cancelling', message: '已请求取消；当前 embedding/zvec 批次完成后停止后续写入' });
}

// ─── GET /api/import/status ───────────────────────────

async function handleImportStatus(res: http.ServerResponse, url: URL, authScopes: string[] | null): Promise<void> {
  const jobId = url.searchParams.get('jobId') ?? '';
  const job = jobId ? jobs.get(jobId) : undefined;
  if (!job) {
    sendJson(res, 404, { ok: false, error: 'job not found（服务可能已重启，请重新导入）' });
    return;
  }
  if (authScopes !== null && !scopeAllowed(authScopes, job.scope)) {
    rejectScopeViolation(res, job.scope, '/import/status');
    return;
  }
  sendJson(res, 200, {
    ok: true,
    job: {
      id: job.id,
      scope: job.scope,
      state: job.state,
      phase: job.phase,
      progress: job.progress,
      cancelRequested: job.cancelRequested,
      result: job.result,
      error: job.error,
      // REQ-20261019-002：错码必须显式透传（本 handler 手工挑字段），否则前端拿不到
      errorCode: job.errorCode,
      startedAt: job.startedAt,
      finishedAt: job.finishedAt,
      /**
       * 事件参考文档上传（REQ-20261118-001）：绑定结果**晚于** `state='done'` 写入
       * （导入落定后才逐篇 addRefs）。前端见「done 但无该字段」应继续短轮询，
       * 不要立即判定"没挂上"。
       */
      ...(job.refsBinding ? { refsBinding: job.refsBinding } : {}),
      // ── S-02/S-03（REQ-20261009-003）：两级完成口径（纯新增字段，既有字段语义不变）──
      // 前端：`usable === true` 即渲染「已完成 · 可用」；`indexState === 'indexing'` 期间显示
      //「索引整理中…」并**继续轮询**；转为 `optimized` 显示「已优化」，`available` 显示重试引导。
      usable: job.usable,
      indexState: job.indexState,
      indexMaintenance: job.indexMaintenance,
      ...(job.indexMaintenanceDegraded ? { indexMaintenanceDegraded: job.indexMaintenanceDegraded } : {}),
      // 结果未落定（未知 ≠ 失败）：显式下发，前端据此不显示 "error" 与重跑引导
      ...(job.indexMaintenanceUnknown ? { indexMaintenanceUnknown: true } : {}),
      ...(job.indexReadiness ? { indexReadiness: job.indexReadiness } : {}),
    },
  });
}

// ─── restore/rebuild job ──────────────────────────────

interface RestoreJobArgs {
  scope: string;
  timestamp?: string;
  backupDir?: string;
  snapshotFile?: string;
  rebuildVector: boolean;
  rebuildOptions?: RebuildVectorOptions;
  yes: boolean;
  rebuildOnly: boolean;
}

async function handleRestoreRun(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  authScopes: string[] | null,
  requestConfig: KiConfig,
  operator: TaskOperator,
): Promise<void> {
  const body = await readJsonBody(req) as {
    scope?: string;
    timestamp?: string;
    backupDir?: string;
    snapshotFile?: string;
    rebuildVector?: boolean;
    rebuildOnly?: boolean;
    yes?: boolean;
  } | undefined;
  if (!body?.scope) {
    sendJson(res, 400, { ok: false, error: '缺少 scope' });
    return;
  }
  if (authScopes !== null && !scopeAllowed(authScopes, body.scope)) {
    rejectScopeViolation(res, body.scope, '/restore/run');
    return;
  }
  const scope = resolveScope(requestConfig, body.scope);
  const rebuildOnly = body.rebuildOnly === true;
  const rebuildVector = rebuildOnly || body.rebuildVector === true;
  const job = createJob(scope, rebuildOnly ? 'rebuild-vector' : 'restore-snapshot', requestConfig, { operator });
  const args: RestoreJobArgs = {
    scope,
    timestamp: body.timestamp,
    backupDir: body.backupDir ? path.resolve(body.backupDir) : undefined,
    snapshotFile: body.snapshotFile ? path.resolve(body.snapshotFile) : undefined,
    rebuildVector,
    rebuildOnly,
    yes: body.yes === true,
    rebuildOptions: { yes: body.yes === true },
  };
  void runRestoreJob(job, args, requestConfig);
  sendJson(res, 202, {
    ok: true,
    jobId: job.id,
    scope,
    operation: job.operation,
    message: '任务已提交；取消仅在当前 restore/rebuild 批次完成后生效',
  });
}

async function runRestoreJob(job: Job, args: RestoreJobArgs, requestConfig: KiConfig): Promise<void> {
  try {
    const result = await getSharedOperationCoordinator().submit(
      { operation: args.rebuildOnly ? 'rebuild-vector' : 'restore-snapshot', params: { ...args, jobId: job.id } },
      async () => runWithConfigSnapshot(requestConfig, async () => withScopeWriteLock(args.scope, 'restore-snapshot', async () => {
        job.taskReporter.update({ state: 'running', startedAt: Date.now() });
        if (args.rebuildVector) {
          try { await refreshVectorDimensionSnapshot(requestConfig, args.scope); } catch { /* diagnostic is advisory */ }
        }
        // 复合操作必须在覆盖 KB 前拒绝未确认的跨维度迁移。
        if (!args.rebuildOnly && args.rebuildVector && !args.yes) {
          const persisted = await vectorCollectionDimension(args.scope);
          if (persisted !== undefined && persisted !== requestConfig.embedding.dimension) {
            return { ok: false, error: `Collection 维度 ${persisted} 与配置 ${requestConfig.embedding.dimension} 不一致；跨维度还原需显式 yes: true，旧 KB 尚未覆盖` };
          }
        }
        let restored: RestoreSnapshotResult | undefined;
        if (!args.rebuildOnly) {
          job.phase = 'restore';
          job.progress = { done: 0, total: 1 };
          restored = await restoreSnapshotLocal(args.scope, {
            timestamp: args.timestamp,
            backupDir: args.backupDir,
            snapshotFile: args.snapshotFile,
            abortSignal: job.abortController.signal,
            onProgress: (progress) => {
              job.phase = progress.phase;
              job.progress = { done: progress.done, total: progress.total };
              job.taskReporter.progress({ phase: progress.phase, done: progress.done, total: progress.total });
            },
          });
          if (job.abortController.signal.aborted) {
            return { restore: restored, rebuildSkipped: true, cancelled: true };
          }
        }
        if (!args.rebuildVector) return restored;
        job.phase = 'rebuild';
        job.progress = { done: 0, total: 1 };
        const rebuilt = await rebuildScopeVectors(
          args.scope,
          { countScope: vectorCountScope },
          {
            ...(args.rebuildOptions ?? {}),
            abortSignal: job.abortController.signal,
            onProgress: (progress) => {
              job.phase = progress.phase;
              job.progress = { done: progress.done, total: progress.total };
              job.taskReporter.progress({ phase: progress.phase, done: progress.done, total: progress.total });
            },
          },
        );
        return restored ? { restore: restored, rebuildVector: rebuilt } : rebuilt;
      })),
      args.scope,
    );
    const value = result.result as any;
    job.result = value;
    const cancelled = value?.cancelled === true
      || value?.errors?.some((e: any) => e.type === 'cancelled');
    const failed = value?.ok === false
      || value?.rebuildVector?.ok === false;
    job.state = cancelled ? 'cancelled' : failed ? 'failed' : 'done';
    if (failed && !job.error) {
      job.error = value?.error
        ?? value?.errors?.[0]?.error
        ?? value?.rebuildVector?.errors?.[0]?.error
        ?? 'restore/rebuild 失败';
    }
    const partialCommitted = value?.partialCommitted ?? value?.rebuildVector?.partialCommitted
      ?? (!failed ? value?.stats?.succeeded ?? value?.rebuildVector?.stats?.succeeded : undefined);
    const hasPartial = !failed && (
      (value?.errors?.length ?? 0) > 0 || (value?.rebuildVector?.errors?.length ?? 0) > 0
    );
    // ── S-02 同口径（REQ-20261009-003）：**重建收尾的索引整理**（两级口径）──
    // 入队由 `rebuildScopeVectors` 完成（daemon 即引擎持有者，整理在服务端跑）；
    // 本 job **保持存活**至整理落定，与导入 job 完全同口径：
    // 「文档可用」早已成立（`usable`），`indexState` 表达整理阶段；失败/超时只降级、不判失败。
    const rebuiltResult = (value?.rebuildVector ?? value) as
      | { indexMaintenance?: { scheduled: boolean; merged: boolean } }
      | undefined;
    const maint = rebuiltResult?.indexMaintenance;
    job.usable = true;
    job.indexMaintenance = maint;
    if (maint?.scheduled && !cancelled && !failed) {
      const terminalState = hasPartial ? 'partial' : 'succeeded';
      job.indexState = 'indexing';
      job.taskReporter.update({ state: terminalState, phase: 'indexing' });
      await whenIndexMaintenanceIdle(getIndexMaintenanceState().config.timeoutMs);
      // ★ 先按 scope 过滤再判断（2026-10-19 自查）：`last` 可能属于并发整理的其他 scope，
      //   此时旧写法 `if (settled)` 会写入一个空的 degraded 对象，前端 `?? 'error'` 又把它
      //   渲染成「整理未完成（error）」——与导入路径同一类"未知说成失败"。
      const settled = getIndexMaintenanceState().last;
      const mine = settled?.scope === args.scope ? settled : undefined;
      if (mine?.ok) {
        job.indexState = 'optimized';
        job.taskReporter.update({ phase: 'optimized' });
      } else {
        job.indexState = 'available';
        if (mine) job.indexMaintenanceDegraded = { degraded: mine.degraded, reason: mine.reason };
        else job.indexMaintenanceUnknown = true;
        job.taskReporter.update({
          phase: 'available',
          ...(settled
            ? { recoveryHint: `索引整理未完成（${settled.degraded ?? 'error'}）；文档已可用，可执行 ki index-optimize -s ${args.scope} 重试` }
            : {}),
        });
      }
      job.indexReadiness = await readIndexReadiness(args.scope);
      job.taskReporter.update({ indexReadiness: job.indexReadiness });
    }
    job.taskReporter.finish(cancelled ? 'cancelled' : failed ? 'failed' : hasPartial ? 'partial' : 'succeeded', {
      error: failed ? job.error : hasPartial ? job.error ?? '部分条目处理失败' : undefined,
      recoveryHint: failed ? '检查任务详情中的失败阶段与恢复建议，修复问题后重新执行。' : undefined,
      partialCommitted,
    });
  } catch (err) {
    const code = (err as Error & { code?: string }).code;
    job.state = code === 'RESTORE_CANCELLED' || code === 'REBUILD_CANCELLED' ? 'cancelled' : 'failed';
    job.error = (err as Error).message;
    job.taskReporter.finish(job.state === 'cancelled' ? 'cancelled' : 'failed', {
      error: job.error,
      recoveryHint: code === 'VECTORIZATION_STOPPED' ? '检查 embedding 配置、鉴权与服务状态；确认后重试。' : undefined,
      partialCommitted: (err as Error & { stats?: { partialCommitted?: number } }).stats?.partialCommitted,
    });
  } finally {
    if (args.rebuildVector) {
      try { await refreshVectorDimensionSnapshot(requestConfig, args.scope); } catch { /* task result remains authoritative */ }
    }
    job.finishedAt = Date.now();
  }
}

async function handleJobCancel(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  authScopes: string[] | null,
): Promise<void> {
  const body = await readJsonBody(req) as { jobId?: string } | undefined;
  const jobId = body?.jobId?.trim() ?? '';
  const job = jobId ? jobs.get(jobId) : undefined;
  if (!job) {
    sendJson(res, 404, { ok: false, error: 'job not found（服务可能已重启，请重新提交）' });
    return;
  }
  if (authScopes !== null && !scopeAllowed(authScopes, job.scope)) {
    rejectScopeViolation(res, job.scope, '/restore/cancel');
    return;
  }
  if (job.state !== 'running') {
    sendJson(res, 409, { ok: false, error: `任务已结束：${job.state}`, jobId, state: job.state });
    return;
  }
  job.cancelRequested = true;
  job.abortController.abort();
  sendJson(res, 202, {
    ok: true,
    jobId,
    state: 'cancelling',
    message: '已请求取消；当前 restore/rebuild 批次完成后停止后续写入',
  });
}

async function handleJobStatus(res: http.ServerResponse, url: URL, authScopes: string[] | null): Promise<void> {
  const jobId = url.searchParams.get('jobId') ?? '';
  const job = jobId ? jobs.get(jobId) : undefined;
  if (!job) {
    sendJson(res, 404, { ok: false, error: 'job not found（服务可能已重启，请重新提交）' });
    return;
  }
  if (authScopes !== null && !scopeAllowed(authScopes, job.scope)) {
    rejectScopeViolation(res, job.scope, '/restore/status');
    return;
  }
  sendJson(res, 200, {
    ok: true,
    job: {
      id: job.id,
      scope: job.scope,
      operation: job.operation,
      state: job.state,
      phase: job.phase,
      progress: job.progress,
      cancelRequested: job.cancelRequested,
      result: job.result,
      error: job.error,
      startedAt: job.startedAt,
      finishedAt: job.finishedAt,
      // ── S-02/S-03（REQ-20261009-003）：两级完成口径（与 `/api/import/status` 同口径）──
      // 重建（`--rebuild-vector` / rebuildOnly）收尾同样会做索引整理：`usable` 立刻成立，
      // `indexState` 走 indexing → optimized | available，`indexReadiness` 为 A11 交叉判据。
      usable: job.usable,
      indexState: job.indexState,
      indexMaintenance: job.indexMaintenance,
      ...(job.indexMaintenanceDegraded ? { indexMaintenanceDegraded: job.indexMaintenanceDegraded } : {}),
      ...(job.indexMaintenanceUnknown ? { indexMaintenanceUnknown: true } : {}),
      ...(job.indexReadiness ? { indexReadiness: job.indexReadiness } : {}),
    },
  });
}
