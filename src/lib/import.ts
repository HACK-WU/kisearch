/**
 * import.ts —— S-04：统一导入命令的核心实现（直导模式）
 *
 * 批次 3（REQ-04）删除 ai-results.json 输入契约后，本文件仅保留直导链路：
 *   Phase 2: bulkVectorize       → 调 vectorBulkStore 批量向量化
 *   Phase 3: ensureGroups        → 按 groupPath 建 Group 树
 *   Phase 4: writeRelations      → 写 relations-cache + local KB（含 memoryId/sourcePath）
 *   Phase 5: recordSource        → 写 group-index.source 块（含切分参数）
 *
 * 幂等追加语义承载增量更新：同 sourcePath 重导默认走幂等覆盖（`skip` 策略下改为跳过），
 * 同名不同 sourcePath 按所选策略处理（默认覆盖 / `skip` 跳过 / `suffix` 加后缀），新文件导入。
 */

import fs from 'fs';
import path from 'path';
import crypto from 'node:crypto';

import {
  getGroupIndexPath,
  getLocalKbDir,
  getAssetsDir,
  setSource,
  ensureGroupPathInTree,
  type GroupIndexSource,
  type GroupIndex,
} from './scope.js';
import { readJson, writeJson, ensureScopeDir, readGroupIndex } from './store.js';
import { parseContentTags, type PartitionConfig } from './constants.js';
import { assertNoReservedMemoryTags } from './memory/constants.js';
import { DEFAULT_EXTENSIONS, resolveImportExtensions } from './config.js';
import { loadCacheShape, persistCacheShape, migrateLegacyRelationsCache, hasNoRelationsData, type LegacyRelationsCacheShape } from './group-cache.js';
import { writeImportIncomplete, clearImportIncomplete, readImportIncompleteStatus, backupImportIncomplete } from './import-retry.js';
// S-01（REQ-20261009-003）：静态导入协调器 —— 回滚等**同步**路径需要同步版元数据提交窗口
import { getSharedOperationCoordinator } from './operation-coordinator.js';
// S-02：导入收尾**异步**入队一次索引整理（不等待 —— 「可用」不得被整理推迟）
import { scheduleIndexMaintenance } from './index-maintenance.js';
import type { Relation } from './scoring.js';
import {
  splitIntoChunks,
  MAX_CHUNKS_PER_FILE,
  DEFAULT_CHUNK_SIZE,
  DEFAULT_CHUNK_OVERLAP,
  validateChunkParams,
  type Chunk,
} from './chunker.js';
import {
  buildChunkEntries,
  deriveChunkRelation,
  deriveChunkSourcePath,
  deriveRelationText,
  toPosix,
} from './chunk-entries.js';

import type { ScanResultEntry } from './ai-results.js';
// 落点推导与重复判据共用同一实现（debug：group 吸收路径前缀时的疑似重复误判）
import { ROOT_GROUP_KEY, isUserAssignableGroup, resolveGroupForSource } from './import-path.js';
import { writeImportedDocsToWiki, type WikiImportWritebackResult } from './wiki-sync.js';
import {
  detectMemoryDir,
  isUnderMemoryDir,
  loadMemoryPack,
  importMemoryPack,
  type MemoryImportSummary,
} from './memory/import-pack.js';
// 分类（2026-11-16）：上传通道的文档不再算「数据源文档」，分类与阶段可见性由本模块落地。
// 只在上传通道（`isDatasourceDocument: false`）启用；数据源同步 / `ki import --source` 保持 R4 强制 wiki。
import { precheckLifecycle, applyLifecyclePlan, type LifecyclePlan } from './relation-lifecycle.js';
import { detectEvents, importEvents, type EventImportResult } from './events/pack.js';
import { readAllEvents } from './events/store.js';
import { recordEventChange, docContentEntry, type EventChangeEntry } from './events/change-store.js';
import { resolveVisibilityOfRelation, applyVisibility } from './visibility-index.js';

// 保持既有对外契约：这些工具原先定义在本模块，统一迁到 chunk-entries（与 rebuild 共用）后继续 re-export
export { deriveChunkRelation, deriveChunkSourcePath, deriveRelationText, toPosix };
import { bulkVectorize } from './batch-vectorize.js';
import { cleanMarkdownText, runCleanHooks, type CleanRules } from './clean.js';
import { buildChunkLineRanges, type FtsLocator } from './original-locator.js';
import { acquireImportLock, releaseImportLock, clearImportLock, writeInterruptMark } from './interrupt.js';
import { assertNoPendingVectorMigration, assertVectorDimensionCompatible, generateDocId, vectorBulkStore, vectorDelete } from './vector-client.js';
import { ftsBulkStore, ftsDeleteByIds, getFtsDocId } from './fts-client.js';
import { closeFtsEngine } from './fts-client.js';
import { classifyVectorizationStop, type VectorizationStopReason } from '../zvec-engine/errors.js';
import {
  resolveImportConflict,
  validateImportConflictMode,
  validateImportConflictSuffix,
  type ImportConflictAction,
  type ImportConflictMode,
} from './import-conflict.js';
import { resolveImportBudget, preflightImportBudget, budgetViolationMessage, IMPORT_BUDGET_EXCEEDED, type ImportBudget } from './import-budget.js';
// REQ-20261019-002：疑似重复判据的单一真相（本模块**不得**反向 import import-preflight.ts，会成环）
import { collectDuplicateHits, type DuplicateHit } from './duplicate-index.js';
// REQ-20261019-001：目录导入后的清理候选（纯计算，见 import-prune.ts 头注释的三条判定前提）
import { planImportPrune, type ImportPrunePlan } from './import-prune.js';
import {
  logPhaseStart,
  logPhaseDone,
  logProgress,
  logInfo,
  logWarn,
  logSummary,
} from './progress.js';

// ─── 类型 ───────────────────────────────────────────────

export interface GroupData {
  hot_relations: Relation[];
  keywords: string[];
}

export interface RelationsCache {
  version: number;
  scope: string;
  partition_config: PartitionConfig;
  groups: Record<string, GroupData>;
  updatedAt: string | null;
}

export interface ImportContext {
  scope: string;
  sourceDir: string;
  group: string;
  entries: ScanResultEntry[];
  /** path → memoryId（成功向量化的条目） */
  memoryMap: Map<string, string>;
  /** Phase 3 创建/确认的 Group 路径（含 group 前缀） */
  groups: Set<string>;
}

export interface ImportStats {
  total: number;
  vectorized: number;
  errors: number;
  /** 被跳过的文件数（过大 / chunk 超限），结构化输出可观测（体验修复） */
  skipped: number;
  /** 是否写入 dense 向量层（false = --no-vector FTS-only 模式） */
  vector: boolean;
  /** 已复制进 KB 的本地图片附件数（REQ-20260904-001；--no-assets 或配置关闭时为 0） */
  assets: number;
  /**
   * 冲突明细条数（= 结果里 `conflicts.length`）：不同 sourcePath 的真实同名冲突，
   * 以及 `skip` 策略下被跳过的同源文件（详见 {@link ImportConflict.skipReason}）。
   */
  conflicts: number;
  /** 写入 FTS-only Collection 的 chunk 文档数（--no-vector 模式）。 */
  fullTextIndexed: number;
  /**
   * R1（REQ-20261009-001）：文件级完成度。
   * 成功单元 = 文件（全部 chunk 向量化成功才算完成），是「完成 N / 未完成 M」
   * 的唯一口径（CLI 与 Web 同源）。
   */
  files: {
    /** 本次参与导入的文件数 */
    total: number;
    /** 文件级完成（已提交元数据与原文） */
    completed: number;
    /** 未完成（未提交元数据；已写入的部分向量按 D1 回滚删除） */
    incomplete: number;
    /** 本次扫描到的文件数（分母）：恒等式 `completed + incomplete + skipped = scanned` */
    scanned: number;
    /** 未进入最终处理的文件数（过大 / chunk 超限 / hook 失败 / 冲突跳过 / 同批覆盖替换） */
    skipped: number;
    /**
     * R3（REQ-20261010-001）：增量导入下「内容未变、跳过重算」的文件数。
     * 它是 completed 的**子集**（数据本就完整在位，无需重做），故不单独占一项，
     * 恒等式 `completed + incomplete + skipped = scanned` 仍然成立。
     */
    unchanged: number;
    /**
     * REQ-20261019-002：因「疑似重复」被跳过的文件数，是 `skipped` 的**子集**
     * （与 `unchanged` 之于 `completed` 同构）。恒等式不变。
     * 未传 `skipDuplicates` 时恒为 0。
     */
    duplicatesSkipped: number;
  };
}

/** REQ-20261019-002：跳过明细条目（结果区可展开核对用） */
export interface ImportDuplicateSkipItem {
  /** 本次待导入文件的相对路径（与 rel 同口径） */
  path: string;
  existingGroup: string;
  existingRelation: string;
}

/** REQ-20261019-002：跳过明细上限（超出截断，计数仍取完整值） */
export const MAX_DUPLICATE_DETAIL = 500;

/**
 * 本次**新建**文档明细的条数上限（按 group+relation 去重后）。
 * 与 {@link MAX_DUPLICATE_DETAIL} 同量级：任务台账单文件上限 32KB，超了会被判不可读。
 */
export const MAX_CREATED_DETAIL = 500;

/**
 * 本次**变更**（覆盖重写）文档明细的条数上限。
 * ★ 口径（用户 2026-11-04 定）：只记「哪个文档被覆盖重写」，**不采集内容、不做原文比对**。
 * 与 {@link MAX_CREATED_DETAIL} 同量级：任务台账单文件上限 32KB。
 */
export const MAX_MODIFIED_DETAIL = 500;

/**
 * 附件收集告警的条数上限（超出截断，完整条数看 {@link ImportResult.assetsMissing}）。
 * 一次整目录同步可产生上千条（每个 md 的每张缺图各一条），全塞进同步快照会撑爆
 * `datasource.json`，聚合到这一量级已足够定位问题。
 */
export const MAX_ASSET_WARNINGS = 50;

/** 一条「本次新建」的文档（= 知识库此前没有这个 relation） */
export interface ImportCreatedItem {
  /** 落点组（知识库侧路径） */
  group: string;
  /** 文档名（relation） */
  relation: string;
}

/** R1：未完成文件条目（文件级；已成功文件不出现在清单中） */
export interface ImportIncompleteItem {
  /** 相对源目录的文件路径 */
  path: string;
  group: string;
  relation: string;
  reason: string;
}

export interface ImportConflict {
  path: string;
  originalRelation: string;
  relation: string;
  action: ImportConflictAction;
  /**
   * R4（2026-10-10）：仅 `action === 'skip'` 时有意义——跳过成因为
   * `already-imported`（本文件此前已导入，同 sourcePath，跳过=不重算）、
   * `same-name`（同 Group 内同名但来源不同，真正的"同名冲突"）；
   * `blocked`（REQ-20261210-002：目标文档已被显式屏蔽，禁止同名覆盖——屏蔽仍占文件名，
   * 覆盖会静默继承 hidden；改名另写或到 Web「分类」页人工解除后再导）。
   * 供 CLI/Web 摘要区分，避免把"重导同一目录"的跳过写成「同名冲突」。
   */
  skipReason?: 'already-imported' | 'same-name' | 'blocked';
  /**
   * 实际结果补充（2026-10-19 debug）：该条冲突**最终没有执行**——增量导入判定「内容未变」后跳过。
   * ★ `action` 表达的是"按策略将如何处理"，不是"实际做了什么"：不区分时前端会把
   *   `overwrite` 渲染成「已覆盖」，而实际一个字节都没写（用户报的"报告说覆盖、原文没变"）。
   */
  unchanged?: boolean;
}

/**
 * 上传通道的分类应用汇总（`isDatasourceDocument: false` 且显式传了分类时出现）。
 *
 * 为什么不复用 `stats`：分类是**文档级**结果，与「文件/条目」两种计数口径都不对齐；
 * 放进 `stats` 会让既有的 `conflict + duplicate + other === skipped` 不变量变形。
 */
export interface ImportLifecycleSummary {
  /** 本次请求的分类（`ttlDays` / `event` 单独传时按推断值回显，与 `validateLifecycleInput` 同口径） */
  requested: 'wiki' | 'temp' | 'event';
  /** 实际写入分类的文档数 */
  applied: number;
  /** 目标文档已是数据源文档（`isImported` → 分类锁定）：这些文件被跳过，未导入 */
  lockedSkipped: { path: string; group: string; relation: string }[];
  /** 分类为 event 且当前阶段为 hidden：已摘除四类索引（上传成功但立刻搜不到） */
  hidden: { group: string; relation: string }[];
}

export interface ImportResult {
  ok: true;
  action: 'import';
  scope: string;
  stats: ImportStats;
  /**
   * R1（REQ-20261009-001）：部分成功——已提交文件级完成的部分，但仍有未完成文件。
   * 注意退出码语义（Q2）：partial 仍属**成功**（CLI 退出码 0 + 警告），
   * 不再是「全批回滚 + 抛错」。
   */
  partial: boolean;
  /** R1：未完成文件清单（供 CLI 打印与 Web「重试未完成 N 篇」） */
  incomplete: ImportIncompleteItem[];
  /** R1：系统性停止原因（若有）——与 partial 一起解释"为什么没导完" */
  stopReason?: { kind: string; code: string; phase: 'embedding' | 'persist'; reason: string };
  /** D2：本次收到取消请求（取消与系统停止同一条提交语义） */
  cancelled?: true;
  /**
   * R2：本次是「只重试未完成子集」时的过滤账目——
   * `requested` 清单条数 / `matched` 在源目录命中并实际处理的条数 / `missing` 已找不到的路径
   * （文件被删除或改名；这些条目会在未完成清单里保留，不会静默消失）。
   */
  retryFilter?: { requested: number; matched: number; missing: string[]; invalid?: string[] };
  errors: { path: string; error: string }[];
  conflicts: ImportConflict[];
  /**
   * REQ-20261019-002：本次因「疑似重复」被跳过的文件明细（按 path 升序，最多 {@link MAX_DUPLICATE_DETAIL} 条）。
   * 未传 `skipDuplicates` 时恒为 `[]`。
   */
  duplicatesSkipped: ImportDuplicateSkipItem[];
  /** 跳过明细被截断（完整条数见 `stats.files.duplicatesSkipped`） */
  duplicatesSkippedTruncated: boolean;
  /**
   * 本次**新建**的文档明细：`create`（新文件）与 `suffix`（同名冲突改名后新建）计入，
   * `overwrite`（覆盖已有）不计。同一批次内被后续覆盖的同名条目会被剔除。
   * 最多 {@link MAX_CREATED_DETAIL} 条，完整条数见 {@link createdTotal}。
   */
  created: ImportCreatedItem[];
  /** 本次新建文档总数（去重后，不受 {@link MAX_CREATED_DETAIL} 截断影响） */
  createdTotal: number;
  /** {@link created} 是否被截断 */
  createdTruncated: boolean;
  /**
   * 本次**被覆盖重写**的文档明细（`action === 'overwrite'`）。
   * ★ 只记文档标识（group + relation），**不采集内容、不存差异、不比对原文**。
   * 因此增量导入下「内容未变」的文件不算（它们在扫描阶段已被 `isContentUnchanged` 拦下
   * 并 `continue`，压根到不了记账点）；非增量策略下「覆盖即变更」，可能含内容未变的重写。
   * 同一批次内被后续覆盖的同名条目会被剔除；最多 {@link MAX_MODIFIED_DETAIL} 条。
   */
  modified: ImportCreatedItem[];
  /** 本次变更文档总数（去重后，不受 {@link MAX_MODIFIED_DETAIL} 截断影响） */
  modifiedTotal: number;
  /** {@link modified} 是否被截断 */
  modifiedTruncated: boolean;
  /**
   * REQ-20261019-001：目录导入后的「库中存在、本次目录已没有」候选（双闸门 + token）。
   * 仅 `pruneStale` 开启时存在；不开启时**不出现该字段**（既有消费方零影响）。
   */
  prune?: ImportPrunePlan;
  groups: string[];
  source: GroupIndexSource;
  /**
   * S-02（REQ-20261009-003）：索引整理入队结果。
   * **不等整理完成**——"可用"在元数据提交那一刻即成立；是否需要等待由调用方决定
   *（CLI 等待并打印阶段；HTTP job 保持 open 至整理落定）。
   * 可选：早退路径（无文件 / 全部未变）不产生整理，故不返回该字段。
   */
  indexMaintenance?: { scheduled: boolean; merged: boolean };
  /**
   * CLI 导入的可选 wiki 写回结果（仅 `wikiWriteback: true` 且 scope 配置了
   * wikiSync.enabled + sourceDir 时出现；未配置时不返回该字段）。
   */
  wikiWriteback?: WikiImportWritebackResult;
  /** 分类应用汇总（仅上传通道且显式传了分类时出现） */
  lifecycle?: ImportLifecycleSummary;
  /**
   * 附件收集告警（2026-12-03）：正文引用了本地图片、但源目录里没有该文件（或超限 / 越界 /
   * 后缀不在白名单等）而未复制进库时的原因明细。
   *
   * **为什么必须回传而不是只打日志**：附件缺失不会让文档不可用（正文照常入库），因此
   * 导入结果仍是成功；此前这些原因只进 `logWarn`，数据源同步因此显示「成功」而页面图片
   * 全是占位块，用户无从得知（monitor-memory 事件）。
   *
   * 空数组表示「没有告警」，而非「不适用」——**所有 `ok: true` 返回点都必须填**，
   * 否则消费方拿到的形状不一致（`lastSync` 里该字段缺失与本批无告警无法区分）。
   */
  assetWarnings: string[];
  /**
   * 本次因附件收集失败而**未入库**的引用数（完整计数，不受
   * {@link MAX_ASSET_WARNINGS} 截断影响）。与 `stats.assets`（成功复制数）互补。
   */
  assetsMissing: number;
  /**
   * 记忆目录导入汇总（REQ-20261224-004 · REQ-08）：仅当源目录识别到
   * `memories/` + `_memory-dir.json` 时出现；不留普通 wiki 组。
   */
  memoryImport?: MemoryImportSummary;
  eventImport?: EventImportResult;
}

export interface HandleDirectImportArgs {
  scope: string;
  /** 外部 Wiki 根目录或单个 Markdown 文件（绝对路径） */
  sourceDir: string;
  /** 目标 Group 落点（幂等追加；不存在时自动新建，含父路径）。可选：缺省时目录导入按顶层子目录名各建根节点，单文档导入用 scope name */
  group?: string;
  /** 切分参数：目标长度（字符），默认 1000 */
  chunkSize?: number;
  /** 切分参数：重叠字符数，默认 150 */
  chunkOverlap?: number;
  /** 单文件大小上限（字节），超限跳过并告警；默认 1MB（config `import.maxFileSize` 可配） */
  maxFileSizeBytes?: number;
  /** FTS-only 模式开关：false 时跳过 dense/embedding，写入独立全文 Collection；默认 true */
  vector?: boolean;
  /** 清洗总开关（false = --no-clean，关闭全部清洗含 hooks）；默认 true */
  cleanEnabled?: boolean;
  /** 内置清洗规则覆盖（--clean-rules 解析结果） */
  cleanRules?: Partial<import('./clean.js').CleanRules>;
  /**
   * R2（REQ-20261009-001）：**只重试这些文件**（相对源目录的路径清单）。
   * 未列出的文件本轮完全不处理（不读原文、不复制附件、不写 KB、不向量化），
   * 用于「重试未完成部分」——已完成文件不重传、不重算 embedding、不产生 `_1` 副本。
   * 缺省 = 处理全部扫描到的文件（既有行为）。
   */
  onlyRelPaths?: string[];
  /**
   * REQ-20261021-003：数据源 Git 增量。
   * `onlyRelPaths` 是变更子集，但 `files` 已完成全量扫描，候选计算可按全量差集进行。
   * 缺省/`false` ⇒ 保持现有「重试未完成」语义（`SUBSET_RETRY` 跳过候选）。
   */
  pruneSubsetFullScan?: boolean;
  /**
   * REQ-20261019-002：跳过「内容与库中已有文档一致、但 sourcePath 不同」的文件。
   *
   * 缺省 `false`：**不计算跳过集**，预算、进度、统计完全走既有口径（行为等价）。
   * `true`：在预算预检与进度分母**之前**算出跳过集并从待处理集剔除；
   * 剔除后为空 → 抛 `ALL_FILES_DUPLICATES`（fail-loud，不得静默成功 0 篇）。
   */
  skipDuplicates?: boolean;
  /**
   * REQ-20261019-001：本次上传的选择方式。`'dir'` 才会计算清理候选；
   * `'files'` / `'mixed'` 一律不产候选（路径口径与目录导入不一致）。
   *
   * ★ **仅 Web 路径使用**：CLI（`src/import.ts`）与 daemon RPC 都不传 `pickMode`/`pruneStale`，
   *   因而恒不产候选；缺省 `undefined` 同样落在 `NOT_DIR_MODE` 的 graceful 分支
   *   （不产候选、不报错），既有导入行为不变。
   */
  pickMode?: 'dir' | 'files' | 'mixed';
  /** REQ-20261019-001：是否计算清理候选（默认 false；缺省时 ImportResult 无 `prune` 字段） */
  pruneStale?: boolean;
  /**
   * 上传阶段失败的文件 rel：视为「本次有」，永不进候选（R11 体验路径）。
   *
   * ⚠️ 当前**无生产调用方**：Web 前端不收集失败清单，上传不完整时由 {@link uploadIncomplete}
   * 硬闸门整次关掉清理；本字段留给脚本/未来的「只排除失败文件、其余照常清理」路径。
   * 若某调用方给 run 传了它，`/api/import/prune` 必须传同一份，否则候选集偏大 → token 恒失配。
   */
  preserveRels?: string[];
  /** 上传会话存在失败批次/文件且无失败清单 —— 硬门槛，直接不产候选（R11 安全路径） */
  uploadIncomplete?: boolean;
  /** 文档级自定义标签（逗号分隔多个）。无论是否向量化均持久化到 relation.tags（供 rebuild-vector/restore 恢复）；向量化时额外为每个导入文件每个 tag 写一条内容向量 */
  tags?: string;
  /** 附件（本地图片）收集开关（REQ-20260904-001，默认 true；false = 不复制附件，前端对图片引用显示占位块） */
  assets?: boolean;
  /**
   * 同名文档处理策略，默认 `incremental`（见 {@link DEFAULT_IMPORT_CONFLICT_MODE}）。
   * 覆盖两类判定：同 sourcePath 重导（skip 跳过 / 其余幂等覆盖）与同 Group 同名不同
   * sourcePath（skip 跳过 / 默认与 overwrite 覆盖 / suffix 加后缀）。
   */
  conflictMode?: ImportConflictMode;
  /** 自动后缀模板，默认 _{n}。 */
  conflictSuffix?: string;
  /** 整批预算覆盖（S0-3，REQ-20260930-002）：显式参数 > scope 配置 import.batch > 默认值 */
  budget?: ImportBudget;
  /** daemon HTTP job 使用：报告可观测进度；不影响 CLI 输出。 */
  onProgress?: (progress: {
    phase: 'scan' | 'vectorize' | 'persist';
    done: number;
    total: number;
    persisted?: number;
    metadataPending?: number;
    failed?: number;
    cancelled?: number;
  }) => void;
  /**
   * 任务归属（2026-10-13）：本批导入对应的任务记录 ID（CLI daemonJobId / HTTP job.id /
   * daemon dispatch 注入的 context.jobId）。仅用于写进未完成清单的 `taskId`，
   * 供任务中心校验「这份清单是否属于该任务」；不传则不写该字段（旧调用不受影响）。
   */
  jobId?: string;
  /** daemon HTTP job 使用：在当前批次完成后安全中止，不强行打断 zvec/embedding 调用。 */
  abortSignal?: AbortSignal;
  /** 直连 CLI 在同步退出前落下取消任务终态。 */
  onInterrupt?: () => void;
  /**
   * 是否把本次 `dir/chunkSize/chunkOverlap` 写进 `group-index.json.source`（默认 true）。
   *
   * 数据源同步传 `false`（Q-C 裁决）：数据源与「一次性导入源」存储隔离，
   * 否则 `sync_relation` 的 wiki 写回会持续指向用户源文档目录。
   */
  writeSourceBlock?: boolean;
  /**
   * 导入成功后把本次完成的文档按 wiki 格式写回 `scopes.<scope>.wikiSync.sourceDir`
   * （已存在文件跳过）。
   *
   * 传 `true` 的入口：CLI `ki import`、Web 上传（`/api/import/run` 与分步 finalize）、
   * 对外上传接口（`/open/v1/import/upload`）——「上传即回写」，2026-11-13 用户拍板。
   * 数据源同步刻意不传（源目录就是用户自己的目录，写回会自我复制）。
   */
  /** 记忆导入记录到变动流水的来源/操作者（区分 CLI / Web 上传 / 数据源同步） */
  memoryImportVia?: string;
  memoryImportActor?: string;
  wikiWriteback?: boolean;
  /**
   * 文档身份（2026-11-16）：缺省 `true` = 数据源文档（`isImported: true`，分类固定 wiki）。
   *
   * `false` = **上传通道**（`/open/v1/import/upload`）：上传是一次性推送，没有持续同步源，
   * 不存在「标了临时、到期删掉、下次同步又拉回来」的死循环，因此不该按数据源锁定。
   * 开启后：新建文档 `isImported: false`；覆盖已有文档时**不改动原身份**（不把数据源文档降级）；
   * 显式分类生效；目标已是数据源文档时该文件被跳过（`lifecycle.lockedSkipped`）。
   */
  isDatasourceDocument?: boolean;
  /**
   * 文档分类（仅 `isDatasourceDocument: false` 时生效）。
   *
   * 与 `ki_sync_relation` 的差别只有一条：**未传时落 wiki，不读 group 默认**
   * （上传通道的口径，用户 2026-11-16 拍板）。覆盖已有文档且未传分类时保持原值。
   */
  lifecycle?: string;
  /** 仅 temp：期限天数（1~365） */
  ttlDays?: number;
  /** 仅 event：事件 id（`evt_…`）或 `#3` */
  eventId?: string;
  /**
   * 文档级可见性指定（REQ-20261207-001）。仅上传通道（`isDatasourceDocument: false`）生效。
   *
   * 为什么必须在**导入时**落库、而不是导入完再改一次：
   *   · 本函数末尾的 hidden 守卫（见本文件「阶段为 hidden，索引摘除」那段）按落盘后的
   *     实际档位判 —— 若此时字段还没写，守卫读到的仍是 full，刚写完的 dense/FTS
   *     一条都不会摘，用户看到的「不可检索」是假的；
   *   · 中间态可检索也违背「上传完立刻生效」的承诺。
   *
   * 覆盖已有文档时：**未传 = 保持原值**（与 `lifecycle` 同口径）。
   */
  visibilityOverride?: 'full' | 'hidden';
  /**
   * 候选所有权基线（数据源路径用）：只有这些相对路径能进入待删候选。
   * 缺省 = 现有 Web 导入行为（全 scope 差集）；**首次同步须传空数组**而非 undefined。
   */
  pruneEligibleRels?: string[];
  /** 候选超限时仍生成 token（数据源分批删除用；缺省 false） */
  pruneEmitTokenWhenOverLimit?: boolean;
  /**
   * 全量扫描完成后回调（与候选计算、导入处理共用同一份 `files`）。
   * 数据源用它写 `lastSync.seenRels`——自己再扫一遍会多一次 IO 且可能不一致。
   */
  onScannedFiles?: (files: string[]) => void;
}

// ─── 工具函数 ───────────────────────────────────────────
//
// relation/chunk 命名与 chunk 条目构造统一收敛在 chunk-entries.ts（import 与
// rebuild 共用同一实现，避免两条链路的向量粒度/文本漂移）；本模块只做 re-export。

/**
 * 落点推导已提取到 `import-path.ts`：`resolveGroupForSource` 与
 * `duplicate-index.ts` 的「是否同一篇文档」判据必须共用同一套规则，
 * 否则 group 吸收路径前缀时会把幂等更新误判成疑似重复（debug 2026-10-19）。
 *
 * 规则保持：显式 group ⇒ `group` 或 `group/<子目录>`；缺省 ⇒ 文件相对目录，
 * 根下文件归 scope 根；单文件（rel 无目录）缺省时归 scope 根。
 */

// ─── 直导（原文直导 + 切分）工具 ─────────────────────────
export const DEFAULT_MAX_FILE_SIZE_BYTES = 1024 * 1024;

/** 图片附件后缀白名单（REQ-20260904-001：仅本地相对路径引用会被复制进 KB） */
export const ASSET_EXTENSIONS = ['.png', '.jpg', '.jpeg', '.gif', '.svg', '.webp', '.ico', '.bmp', '.avif'];

/** 单附件默认大小上限：5MB（config scopes.<scope>.import.maxAssetSize 可覆盖） */
export const DEFAULT_MAX_ASSET_SIZE = 5 * 1024 * 1024;

/**
 * 递归收集 sourceDir 下白名单格式文件（相对路径，posix 风格）+ 非白名单跳过统计（REQ-08）
 * @param sourceDir 源目录
 * @param extensions 格式白名单（默认 [.md]）；传空数组时用默认
 * @returns files=白名单文件列表；skippedNonMd=非白名单文件相对路径列表（汇总提示用）
 */
export function collectMarkdownFiles(sourceDir: string, extensions: string[] = DEFAULT_EXTENSIONS): { files: string[]; skippedNonMd: string[] } {
  const out: string[] = [];
  const skippedNonMd: string[] = [];
  const exts = extensions.length > 0 ? extensions.map((e) => e.toLowerCase()) : DEFAULT_EXTENSIONS;
  const isAllowed = (name: string): boolean => exts.some((e) => name.toLowerCase().endsWith(e));

  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const abs = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        // 跳过隐藏目录与备份目录
        if (entry.name.startsWith('.') || entry.name === 'node_modules') continue;
        walk(abs);
      } else if (entry.isFile()) {
        if (isAllowed(entry.name)) {
          out.push(toPosix(path.relative(sourceDir, abs)));
        } else {
          // 非白名单文件：跳过并汇总（REQ-08；隐藏文件/临时文件不报）
          if (!entry.name.startsWith('.')) skippedNonMd.push(toPosix(path.relative(sourceDir, abs)));
        }
      }
    }
  };
  walk(sourceDir);
  return { files: out.sort(), skippedNonMd };
}

// ─── 附件（本地图片）收集（REQ-20260904-001）───────────────
// 引用抽取与「本地相对路径」判定的**唯一实现**在 `markdown-image-refs.ts`：
// 纯字符串处理，被导入内核 / asset-image / 删除治理侧（asset-orphan）三方共用。
// 这里 import 后 re-export，既有 `from './import.js'` 的调用方无需改动。

import { extractImageRefs, isCollectibleRelativeAsset } from './markdown-image-refs.js';

export { extractImageRefs, isCollectibleRelativeAsset };

export interface AssetCollectResult {
  /** 已复制的附件相对路径（相对 assets 目录，posix 风格） */
  copied: string[];
  /** 未复制原因（导入汇总告警用；外链/绝对路径不在此列，属不支持形态由前端占位提示） */
  warnings: string[];
  /**
   * 未复制的附件引用（相对 assets 目录的 posix 路径，按首次出现去重）。
   *
   * 与 {@link warnings} 一一对应但**已剔除重复**：同一篇 md 里同一张图引用两次只记一次。
   * 调用方据此跨文档去重计数（同一张图被多篇 md 引用时，用户关心的是「几张图没下来」，
   * 而不是「几条引用失败」）。`copied` 侧同口径（按落盘路径去重）。
   */
  missing: string[];
}

/**
 * 收集并复制 md 引用的本地图片附件到 group 级 assets 目录（REQ-20260904-001）
 *
 * 安全边界（两道）：
 *   1. 源侧：解析后必须落在 sourceDir 内——禁止借导入读取源目录之外的宿主机文件；
 *   2. 目标侧：复制目标必须落在 assetsDir 内——防 `../` 路径穿越写出。
 * 外链 / 绝对路径 / file:// 一律不复制（静默跳过，前端对这些形态显示占位提示）。
 * 保持相对 md 的目录结构（images/x.png → assets/images/x.png），使前端可直接用原 URL 寻址。
 */
export function collectAndCopyAssets(opts: {
  sourceDir: string;
  mdDir: string;
  mdLabel: string;
  assetsDir: string;
  urls: string[];
  maxAssetBytes: number;
}): AssetCollectResult {
  const copied: string[] = [];
  const warnings: string[] = [];
  const missing: string[] = [];
  const seen = new Set<string>();
  const srcRoot = path.resolve(opts.sourceDir);
  const dstRoot = path.resolve(opts.assetsDir);
  for (const raw of opts.urls) {
    if (!isCollectibleRelativeAsset(raw)) continue;
    let decoded = raw;
    try { decoded = decodeURIComponent(raw); } catch { /* 非法百分号编码按原样处理 */ }
    const rel = toPosix(decoded);
    if (seen.has(rel)) continue;
    seen.add(rel);
    const abs = path.resolve(opts.mdDir, decoded);
    if (abs !== srcRoot && !abs.startsWith(srcRoot + path.sep)) {
      warnings.push(`附件引用超出源目录已跳过（${rel}）：${opts.mdLabel}`);
      missing.push(rel);
      continue;
    }
    if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) {
      warnings.push(`附件引用未命中源目录文件已跳过（${rel}）：${opts.mdLabel}`);
      missing.push(rel);
      continue;
    }
    // 符号链接复检：stat/copyFileSync 跟随软链 → 源目录内后缀伪装的软链可越界读宿主机文件。
    // 用 realpath 复检解析后仍须在 sourceDir 内（允许指向源目录内部的软链）。
    let realAbs: string;
    try {
      realAbs = fs.realpathSync(abs);
    } catch {
      warnings.push(`附件读取失败已跳过（${rel}）：${opts.mdLabel}`);
      missing.push(rel);
      continue;
    }
    if (realAbs !== srcRoot && !realAbs.startsWith(srcRoot + path.sep)) {
      warnings.push(`附件符号链接指向源目录外已跳过（${rel}）：${opts.mdLabel}`);
      missing.push(rel);
      continue;
    }
    const ext = path.extname(abs).toLowerCase();
    if (!ASSET_EXTENSIONS.includes(ext)) {
      warnings.push(`附件后缀不在白名单已跳过（${rel}，白名单：${ASSET_EXTENSIONS.join(', ')}）：${opts.mdLabel}`);
      missing.push(rel);
      continue;
    }
    const size = fs.statSync(abs).size;
    if (size > opts.maxAssetBytes) {
      warnings.push(`附件过大已跳过（${size} bytes > ${opts.maxAssetBytes}）：${rel}（${opts.mdLabel}）`);
      missing.push(rel);
      continue;
    }
    const dst = path.resolve(dstRoot, rel);
    if (!dst.startsWith(dstRoot + path.sep)) {
      warnings.push(`附件目标路径越界已跳过（${rel}）：${opts.mdLabel}`);
      missing.push(rel);
      continue;
    }
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    // 幂等重导：同名覆盖。**原子化**（2026-10-13 修复，配合 /api/asset 改走 read 通道）：
    //   ① 先拷到同目录临时文件（同文件系统 rename 才原子）；
    //   ② rename 覆盖目标（POSIX 原子）。目标是只读文件/软链/目录等 rename 失败时，
    //      退回 REQ-20261010-001 的"先删后拷"——该分支存在极短的"目标缺失"窗口，
    //      读侧表现为 404（可接受的 fail-loud，且非重导常态）。
    // 为什么必须原子：附件读取自 2026-10-13 起以 `read` 入队（不再排在导入长任务之后），
    // 复制与读会并发 —— 半写文件会渲染成破图，而"旧图/404"都能随重试自愈。
    const tmp = `${dst}.ki-tmp-${crypto.randomUUID()}`;
    try {
      fs.copyFileSync(abs, tmp);
      try {
        fs.renameSync(tmp, dst);
      } catch {
        if (fs.existsSync(dst)) fs.rmSync(dst, { recursive: true, force: true });
        fs.renameSync(tmp, dst);
      }
    } finally {
      if (fs.existsSync(tmp)) fs.rmSync(tmp, { force: true });
    }
    copied.push(rel);
  }
  return { copied, warnings, missing };
}

/**
 * R3（REQ-20261010-001）：判定某文件「内容未变」——可安全跳过切分 / embedding / 写入。
 *
 * 判据（全部本地计算，不调用 embedding）：
 *   1. local KB 原文与本次读到的原文逐字符相同（local KB 存原文，原文一致才谈得上未变）；
 *   2. 由「本次清洗 + 切分结果」推导的 docId 集合与 `relation.memoryIds` **完全一致**——
 *      chunk 内容向量（标签存 `tags` 数组；FIX-4 起不再有内建 ki-search 与独立标签向量）。
 *      id 集合一致本身即蕴含"清洗与切分结果一致"，故切分参数/清洗规则变化会被自动识别为"变了"；
 *   3. FTS 侧不处于未完成态（`ftsIndexComplete === false` 时需重做以修复全文索引）；
 *      FTS **id 集合不参与比对**（`ftsIds` 只在 --no-vector 模式写入，见函数末尾说明）；
 *   4. 仅向量模式启用（`--no-vector` 的全文口径另行处理，暂不跳过）。
 *
 * 已知取舍（用户 2026-10-10 拍板）：不校验向量是否真的存在 —— `memoryIds` 一致即认为索引可用，
 * 向量丢失的场景由 `ki restore --rebuild-vector` 兜底。
 *
 * 降级行为：若上一次导入的**标签向量**写失败（memoryIds 缺 tag id），集合对不上 → 判定"变了"
 * → 本次重做全部（浪费一次，但不丢数据、可自愈）。
 */
function isContentUnchanged(args: {
  fileText: string;
  previousLocalText?: string;
  previousRelation?: Relation;
  entries: { text: string }[];
  /** 本次导入的自定义标签：标签变了集合就对不上 → 视为"变了"并重做 */
  tags: string[];
  scope: string;
}): boolean {
  const previous = args.previousRelation;
  if (!previous) return false;
  if (typeof args.previousLocalText !== 'string' || args.previousLocalText !== args.fileText) return false;
  if (previous.ftsIndexComplete === false) return false;
  const stored = new Set(relationMemoryIds(previous));
  if (stored.size === 0) return false;
  // FIX-4：docId 只由 text+scope 决定（tag 不参与），一份内容一条向量。
  // 原实现还会为每个 `--tags` 各加一个 docId —— 数组化后它们全部相同，
  // expected 集合会退化成「chunk 数」，与 stored（可能含旧多标签向量）对不上，
  // 导致增量判定恒失败（每次导入都重做）。
  const expected = new Set<string>();
  for (const entry of args.entries) expected.add(generateDocId(entry.text, args.scope));
  if (expected.size !== stored.size) return false;
  for (const id of expected) if (!stored.has(id)) return false;
  // 全文索引为何**不**纳入 id 集合比对（challenger 质疑 2026-10-10 的处置）：
  // `ftsIds` 只在 `--no-vector`（FTS-only）模式写入，向量模式下恒为空 —— 若把它纳入判据，
  // 判定永远不成立、增量导入整体失效（实测：二次导入 unchanged 由 2 变 0）。
  // 而 FTS-only 模式本就不启用跳过（本函数只在 `vector` 为真时被调用），所以不存在
  // "跳过导致全文索引长期不修"的路径；上一个 FTS-only 导入留下的 relation 因 memoryIds 为空
  // 必然判"变了" → 会正常重做并转成 dense。
  return true;
}

/** 读取文件内容并按参数切分；未超限返回单 chunk */
export function readFileToChunks(absPath: string, chunkSize: number, chunkOverlap: number): Chunk[] {
  const text = fs.readFileSync(absPath, 'utf-8');
  return splitIntoChunks(text, { chunkSize, overlap: chunkOverlap });
}

/** 直导入口：把 sourceDir 下的 Markdown 目录直接导入（无 AI 依赖，方案 D：local KB 文件原文 + memoryIds 多值；幂等追加） */
export async function handleDirectImport(
  args: HandleDirectImportArgs
): Promise<ImportResult> {
  // 切分参数范围校验必须在**拿写锁 / 扫描 / 向量化之前**（fail-fast）：超界值会让每个
  // chunk 都超出合理输入区间，等 embedding 阶段才失败既慢又难定位。
  // 这里是 `ki import`、`/api/import/run`、数据源同步三条链路的共同入口，校验一次即全覆盖。
  const chunkErr = validateChunkParams({ chunkSize: args.chunkSize, chunkOverlap: args.chunkOverlap });
  if (chunkErr) {
    throw Object.assign(new Error(chunkErr.message), {
      code: 'INVALID_CHUNK',
      field: chunkErr.field,
    });
  }
  const { withScopeWriteLock } = await import('./scope-write-lock.js');
  return withScopeWriteLock(args.scope, 'import', () => handleDirectImportUnlocked(args));
}

async function handleDirectImportUnlocked(
  args: HandleDirectImportArgs
): Promise<ImportResult> {
  const scope = args.scope;
  const sourceDir = path.resolve(args.sourceDir);
  // group 缺省时传空串，由 resolveGroupForSource 根据 source 类型（目录/单文件）推断
  const group = (args.group ?? '').trim();
  // 保留键对用户非法：根只能靠「Group 留空」到达——手写 `__root__` 会让这批文件与真正的
  // 根散文件共用键、互相覆盖（真机实测：`--group __root__` 曾静默覆盖已有根文档）。
  // 放在此函数而非各入口：`ki import` / `/api/import/run` / 数据源同步三条链路都经过这里。
  if (group && !isUserAssignableGroup(group)) {
    throw Object.assign(
      new Error(`非法 Group 路径：${group}（不可使用保留名 "${ROOT_GROUP_KEY}"；要写入根目录请留空 Group）`),
      { code: 'INVALID_GROUP', field: 'group' },
    );
  }
  const chunkSize = args.chunkSize ?? DEFAULT_CHUNK_SIZE;
  const chunkOverlap = args.chunkOverlap ?? DEFAULT_CHUNK_OVERLAP;
  const vector = args.vector !== false;
  const conflictMode = validateImportConflictMode(args.conflictMode);
  const conflictSuffix = validateImportConflictSuffix(args.conflictSuffix);
  // 清洗开关：--no-clean 关闭全部；--clean-rules 覆盖内置规则（批次 3 接入实际清洗）
  // 清洗开关与规则的**最终值**在读取 scope 配置后再定（见下方 cleanCfg 处）：
  // CLI 显式参数优先、配置补齐——rebuild 链路的清洗来源只有配置，两者必须同源。
  let cleanEnabled = args.cleanEnabled !== false;
  let cleanRules: CleanRules | undefined = args.cleanRules;
  // 文档级自定义标签：逗号分隔、去空、去重（FIX-4 起不再过滤任何"保留名"）
  const customTags = parseContentTags(args.tags);
  /*
   * 内置记忆标签（REQ-20261224-004 · P-02）：普通导入通道显式携带一律报错（不静默丢弃）。
   * 记忆专属标签由记忆目录导入/记忆服务内部写入自动附带，不允许通过 --tags 伪造。
   */
  assertNoReservedMemoryTags(customTags);
  // NEG：显式传入 --tags 但解析后为空（全为保留标签/空白）→ 提示，避免用户误以为打标生效
  if (args.tags && customTags.length === 0) {
    logWarn('--tags 解析后无有效标签（全是空白）；已忽略，本次不打标');
  }

  let processedFileCount = 0;
  /** R3（REQ-20261010-001）：增量导入跳过重算的文件数（内容未变；计入 completed，单列可观测） */
  let unchangedFileCount = 0;
  let totalFileCount = 0;
  let cleanedUp = false;
  let lockAcquired = false;
  let onInterrupt: ((signal: NodeJS.Signals) => void) | null = null;
  // handleDirectImport 既被独立 CLI 调用，也被 daemon owner 调用。后者不能
  // 注册会直接 process.exit 的进程级信号处理器，否则 `ki mcp stop` 在导入中
  // 会绕过 HTTP 优雅关闭，遗留 zvec worker/LOCK。daemon 任务使用 abortSignal
  // 取消；只有独立 CLI 保留 Ctrl+C/TERM 的旧语义。
  const installProcessSignalHandler = process.env.KI_DAEMON_OWNER !== '1';
  const cleanupCancelledImport = () => {
    if (cleanedUp) return;
    cleanedUp = true;
    try {
      if (lockAcquired) {
        writeInterruptMark(scope, { processedFiles: processedFileCount, totalFiles: totalFileCount, signal: 'CANCEL' });
        clearImportLock(scope);
        lockAcquired = false;
      }
      if (onInterrupt) {
        process.removeListener('SIGINT', onInterrupt);
        process.removeListener('SIGTERM', onInterrupt);
      }
    } catch { /* 取消反馈不应覆盖主错误 */ }
  };
  const checkCancelled = () => {
    if (!args.abortSignal?.aborted) return;
    cleanupCancelledImport();
    throw Object.assign(new Error(`导入已取消（已完成 ${processedFileCount}/${totalFileCount} 个文件；当前批次已结束）`), {
      code: 'IMPORT_CANCELLED',
    });
  };
  /**
   * 取消请求的**统一收口**（D2，REQ-20261009-001）：进入向量写入阶段之后再收到取消，
   * 不再抛错丢弃全批——改为记下取消标记，让已完成（文件级）的部分继续提交、未完成
   * 清单随结果返回。原因：原实现在此处抛错会留下「向量已写入、元数据未落盘」的
   * 第三种中间态（能搜到、看不到），与系统停止路径分叉成两套语义。
   * 前置阶段（扫描/切分/原文 flush 之前）仍保留 fail-fast 抛错——那时没有任何
   * 已完成文件可提交。
   */
  let cancelRequested = false;
  const noteCancel = () => {
    if (args.abortSignal?.aborted) cancelRequested = true;
  };
  checkCancelled();
  assertNoPendingVectorMigration(scope);
  // 上传后的本地 KB/缓存修改前一次性拒绝维度冲突，避免每个文件重复失败。
  if (vector) await assertVectorDimensionCompatible(scope);

  // 单文件导入支持：sourceDir 可为单个 .md 文件（缺省 group 时用 scope name）
  const sourceIsFile = fs.existsSync(sourceDir) && fs.statSync(sourceDir).isFile();
  if (!fs.existsSync(sourceDir) || (!sourceIsFile && !fs.statSync(sourceDir).isDirectory())) {
    throw new Error(`sourceDir 不存在或不是目录/文件：${sourceDir}`);
  }

  // 0) 准备 scope 目录 + 并发锁 + 信号捕获 + 预读索引（REQ-01/02，N4）
  //    REQ-08：格式白名单 + 大小上限从 config scopes.<scope>.import 读取（默认 .md / 1MB）
  ensureScopeDir(scope);
  // 并发导入锁（N4）：同 scope 并发导入拒绝；SIGKILL 残留锁自动清理
  if (!acquireImportLock(scope)) {
    throw new Error(`scope "${scope}" 已有导入进行中（import.lock 存在），请等待完成或清理锁文件后重试`);
  }
  lockAcquired = true;
  // REQ-01：SIGINT/SIGTERM 捕获 → 写中断标记 + 明确提示；SIGKILL 不可捕获由 probe 兜底（双路径）
  let interrupted = false;
  /** 中断时可读的进度状态（文件处理循环中更新；信号回调是同步的，无法读异步循环内变量） */
  if (installProcessSignalHandler) {
    onInterrupt = (signal: NodeJS.Signals) => {
      if (interrupted) return;
      interrupted = true;
      try {
        writeInterruptMark(scope, { processedFiles: processedFileCount, totalFiles: totalFileCount, signal });
        process.stderr.write(`\n⚠ 导入已中断（${signal}），已写中断标记（已完成 ${processedFileCount}/${totalFileCount} 个文件）。重新导入或执行 ki restore <scope> --rebuild-vector 恢复\n`);
        // 中断路径同步清锁（N4：避免 SIGTERM 后 import.lock 残留）；保留中断标记供引导（不清标记）
        clearImportLock(scope);
        lockAcquired = false;
        args.onInterrupt?.();
      } catch { /* 标记/锁清理失败不阻断退出 */ }
      process.exit(130);
    };
    process.once('SIGINT', onInterrupt);
    process.once('SIGTERM', onInterrupt);
  }

  try {
  const { loadConfig, getScopeImportConfig, getScopeCleanConfig } = await import('./config.js');
  const cfg = loadConfig();
  const importCfg = getScopeImportConfig(cfg, scope);
  const extensions = resolveImportExtensions(cfg, scope);
  const maxFileSizeBytes = args.maxFileSizeBytes ?? importCfg?.maxFileSize ?? DEFAULT_MAX_FILE_SIZE_BYTES; // 默认 1MB（REQ-08）
  // REQ-20260904-001：附件收集开关（--no-assets / config assets:false 关闭）与单附件上限（默认 5MB）
  const assetsEnabled = args.assets !== false && importCfg?.assets !== false;
  const maxAssetBytes = importCfg?.maxAssetSize ?? DEFAULT_MAX_ASSET_SIZE;
  // REQ-07：外部清洗 hook（config scopes.<scope>.clean.hooks；--no-clean 时全部关闭）
  // 清洗规则来源合并：CLI 显式参数 > 配置 clean.rules > 内置默认。
  // rebuild 只能读到配置，若此处不消费配置，两条链路的清洗结果仍会漂移。
  const cleanCfg = getScopeCleanConfig(cfg, scope);
  cleanEnabled = cleanEnabled && cleanCfg?.enabled !== false;
  cleanRules = cleanRules ?? cleanCfg?.rules;
  const cleanHooks = cleanEnabled ? (cleanCfg?.hooks ?? []) : [];
  // 单文件导入：sourceDir 指向单个文件时，files 只含该文件（相对路径 = basename）
  // 后缀仍需命中 extensions 白名单（REQ-08），未命中 fail-loud 报错而非静默导入
  if (sourceIsFile && !extensions.some((e) => sourceDir.toLowerCase().endsWith(e))) {
    throw new Error(`不支持的文件格式：${sourceDir}（格式白名单：${extensions.join(', ')}）`);
  }
  let { files, skippedNonMd } = sourceIsFile
    ? { files: [toPosix(path.basename(sourceDir))], skippedNonMd: [] as string[] }
    : collectMarkdownFiles(sourceDir, extensions);
  // 记忆目录分流（REQ-20261224-004 · REQ-08 / P-06=D1）：
  // 目录导入且未显式 --group 子目录时，识别 memories/ + _memory-dir.json；命中后把该目录子树
  // 从普通 Markdown 扫描与 skippedNonMd 统计中分流，后续按记忆导入（不落普通 Group）。
  // 事件包探测保持 fail-loud：损坏/多包时若静默按普通 Markdown 导入，
  // 事件关联的 hidden 文档会绕过可见性隔离被公开导入（见 pack.ts detectEvents 注释）。
  // 错误信息已带出 marker 路径（pack.ts）。
  const eventDir = sourceIsFile || group ? undefined : detectEvents(sourceDir);
  let eventImport: EventImportResult | undefined;
  if (eventDir) {
    files = files.filter(rel => !eventDir.skip.has(toPosix(rel)));
    skippedNonMd = skippedNonMd.filter(rel => !eventDir.skip.has(toPosix(rel)));
  }
  // ki export 的外层目录名是来源库，不能成为目标组前缀，否则同包的 refs 指向不存在的组。
  const importGroup = (rel: string) => {
    const prefix = eventDir?.prefix;
    const normalized = toPosix(rel);
    const inner = prefix && normalized.startsWith(prefix + '/') ? normalized.slice(prefix.length + 1) : rel;
    return resolveGroupForSource(group, inner, scope);
  };
  const memoryDirInfo = sourceIsFile ? null : detectMemoryDir(sourceDir, scope, group);
  const memoryPack = memoryDirInfo ? loadMemoryPack(memoryDirInfo.dir) : null;
  if (memoryDirInfo) {
    files = files.filter((rel) => !isUnderMemoryDir(toPosix(rel), memoryDirInfo.relPrefix));
    skippedNonMd = skippedNonMd.filter((rel) => !isUnderMemoryDir(toPosix(rel), memoryDirInfo.relPrefix));
  }
  const hasPackContent = !!eventDir || (memoryPack !== null && (memoryPack.items.length > 0 || memoryPack.errors.length > 0));
  const runMemoryImport = async (): Promise<MemoryImportSummary | undefined> => {
    if (!memoryPack) return undefined;
    return importMemoryPack(scope, memoryPack, {
      via: args.memoryImportVia ?? 'ki import',
      actor: args.memoryImportActor ?? 'CLI 导入',
    });
  };
  // 先完成普通 Wiki，恢复事件与受限文档后，记忆才能正确解析目标。
  // 记忆导入在「普通 wiki 导入完成后」统一执行一次（见下方 memoryImport 赋值点与早退分支的兜底调用）。
  let memoryImport: MemoryImportSummary | undefined;
  const ensurePackImport = async (): Promise<void> => {
    if (eventDir && !eventImport) {
      try {
        eventImport = await importEvents(scope, eventDir.pack, {}, vector);
        if (eventDir.errors.length) eventImport.errors.unshift(...eventDir.errors);
      } catch (err) {
        eventImport = { created: 0, updated: 0, unchanged: 0, conflicts: [], errors: [{ path: eventDir.prefix || 'events', error: (err as Error).message }] };
      }
      if (eventImport.conflicts.length > 0) {
        logWarn(
          `有 ${eventImport.conflicts.length} 个事件与本地冲突（已保留本地，未导入）：` +
          `${eventImport.conflicts.slice(0, 5).map((c) => c.title).join('、')}${eventImport.conflicts.length > 5 ? ' …' : ''}。` +
          '请在事件列表「导入事件」中选择保留或覆盖。',
        );
      }
    }
    if (memoryImport !== undefined) return;
    try {
      memoryImport = await runMemoryImport();
    } catch (err) {
      memoryImport = { created: 0, updated: 0, unchanged: 0, unresolvedAssociations: [], errors: [{ path: memoryDirInfo?.relPrefix ?? '', error: (err as Error).message }] };
    }
  };
  // 事件冲突是可解决的「保留本地」结果，不并入 errors（否则 stats.errors 把待确认冲突计成硬失败）；
  // 结构化冲突随 eventImport.conflicts 透出，冲突由事件列表「导入事件」弹窗处理。
  const packErrors = () => [
    ...(memoryImport?.errors ?? []), ...(eventImport?.errors ?? []),
  ];
  if (files.length === 0 && !hasPackContent) {
    throw new Error(`未发现 .md 文件（格式白名单：${extensions.join(', ')}）：${sourceDir}`);
  }
  // 仅含记忆或事件目录（无普通 md）→ 直接走记忆导入并返回最小结果（不创建 group-index.source）
  if (files.length === 0 && hasPackContent) {
    await ensurePackImport();
    releaseImportLock(scope);
    lockAcquired = false;
    // 信号监听由 finally 统一移除
    return {
      ok: true,
      action: 'import',
      scope,
      stats: {
        total: 0, vectorized: 0, errors: packErrors().length, skipped: 0, vector,
        assets: 0, conflicts: 0, fullTextIndexed: 0,
        files: { total: 0, completed: 0, incomplete: 0, scanned: 0, skipped: 0, unchanged: 0, duplicatesSkipped: 0 },
      },
      partial: false,
      incomplete: [],
      errors: packErrors(),
      conflicts: [],
      duplicatesSkipped: [],
      duplicatesSkippedTruncated: false,
      created: [],
      createdTotal: 0,
      createdTruncated: false,
      modified: [],
      modifiedTotal: 0,
      modifiedTruncated: false,
      groups: [],
      source: { dir: sourceDir, chunkSize, chunkOverlap },
      assetWarnings: [],
      assetsMissing: 0,
      ...(memoryImport ? { memoryImport } : {}), ...(eventImport ? { eventImport } : {}),
    };
  }
  // 记忆目录标记存在但没有任何有效记忆（如孤立 .md 全部报错）且无普通文件 → 上面已覆盖 hasPackContent（errors 也算）
  // 注意：files 里现在为空但 memoryPack 为 null（未识别记忆目录）时仍按原逻辑报「未发现 .md 文件」
  // 保留名目录防护（challenger 2026-11-02）：源目录里若真有名为 `__root__` 的子目录，
  // 缺省 group 时它算出的 group 恰好等于根的保留键（`dir === ROOT_GROUP_KEY`），
  // 于是与根散文件共用键 —— 重现「同名 relation 被判幂等重导、后一篇内容丢失」那个缺陷。
  // 概率极低但后果是静默丢文档（无日志无提示），因此直接 fail-loud 让用户改名。
  // 显式 group 时该目录会变成 `group/__root__`，与根键不同，故只在缺省 group 下检查。
  if (!group) {
    const reservedHit = files.find((rel) => toPosix(rel).split('/').includes(ROOT_GROUP_KEY));
    if (reservedHit) {
      throw Object.assign(
        new Error(
          `源目录含保留名目录「${ROOT_GROUP_KEY}」（如 ${reservedHit}），与「根」的存储键冲突；请重命名该目录后再导入`,
        ),
        { code: 'INVALID_GROUP', field: 'source' },
      );
    }
  }
  if (skippedNonMd.length > 0) {
    logWarn(`跳过 ${skippedNonMd.length} 个不支持格式的文件：${skippedNonMd.slice(0, 10).join(', ')}${skippedNonMd.length > 10 ? ` ...等 ${skippedNonMd.length} 个` : ''}`);
  }
  // 数据源同步：把**同一份**全量扫描结果交给编排层写 lastSync.seenRels
  //（必须与候选计算同源；编排层自己再扫会多一次 IO 且两次结果可能不一致）
  args.onScannedFiles?.(files);

  // REQ-20261019-001：清理候选（库中存在、本次目录已没有）。在**任何早退之前**算一次，
  // 三条 return 路径统一带出（早退①"整批未变"恰恰是最需要清理的场景）。
  // ★ 必须用 `files`（全量扫描）而不是 filesForImport / budgetFiles：skipDuplicates 剔除、
  //   预算剔除、增量未变的文件虽然没被写入，但仍"在本次目录里"，误用会把它们判成本地已删。
  const prune: ImportPrunePlan | undefined = args.pruneStale
    ? planImportPrune({
      scope,
      group,
      scannedRels: files,
      preserveRels: args.preserveRels,
      importedGroups: [...new Set(files.map((rel) => importGroup(rel)))],
      precheck: {
        pruneStale: true,
        pickMode: args.pickMode,
        subsetRetry: Array.isArray(args.onlyRelPaths) && args.onlyRelPaths.length > 0 && args.pruneSubsetFullScan !== true,
        uploadIncomplete: args.uploadIncomplete === true,
        scannedCount: files.length,
      },
      eligibleRels: args.pruneEligibleRels,
      emitTokenWhenOverLimit: args.pruneEmitTokenWhenOverLimit === true,
    })
    : undefined;

  // REQ-20261019-002：跳过疑似重复（内容一致但 sourcePath 不同）。
  // 判据只有一份（duplicate-index.ts），且必须**先于预算预检**剔除：
  // 否则"全量超限、剔除后在预算内"的批次会被误判 IMPORT_BUDGET_EXCEEDED。
  // 不传 skipDuplicates 时本段完全不执行（AC8：预算/进度/统计保持既有口径）。
  /**
   * 路径净化（R2 引入，P1 review：三端同一防护）——绝对路径 / 含 `..` / 空值 / 超长一律拒绝。
   * 定义上移是因为「跳过重复」需要在预算预检前解析白名单；下方 onlyRelPaths 解析段复用同一
   * 实现，避免两份口径漂移。
   */
  const sanitizeRelPath = (value: unknown): string | null => {
    if (typeof value !== 'string') return null;
    const rel = value.trim();
    if (!rel || rel.length > 4096) return null;
    if (path.isAbsolute(rel)) return null;
    if (rel.split(/[\\/]/).includes('..')) return null;
    return rel;
  };
  /** 白名单后、剔除重复前 —— `scanned` 的基准（见下方 scannedBaseCount） */
  let baseAfterOnly: string[] = files;
  let dupSkipMap: Map<string, DuplicateHit> | null = null;
  if (args.skipDuplicates) {
    const rawOnly = Array.isArray(args.onlyRelPaths) ? args.onlyRelPaths : null;
    const allowed = new Set<string>();
    for (const item of rawOnly ?? []) {
      const rel = sanitizeRelPath(item);
      if (rel) allowed.add(rel);
    }
    // 与既有解析段同口径：声明了清单但全部非法 → fail-loud（不静默退化为整批）
    if (rawOnly && rawOnly.length > 0 && allowed.size === 0) {
      throw new Error(
        `onlyRelPaths 的 ${rawOnly.length} 条路径全部非法（绝对路径 / 含 .. / 空值或超长），`
        + '已拒绝执行以免误处理整批文件；请检查重试清单或重新导入',
      );
    }
    baseAfterOnly = allowed.size > 0 ? files.filter((rel) => allowed.has(rel)) : files;
    const startedAt = Date.now();
    // ★ 传 group：判据要按「本次真实落点（group + rel）」与库中比较，
    //   否则 group 吸收了路径前缀时，幂等更新会被当成「来源不同」而误剔除（debug 2026-10-19）
    dupSkipMap = collectDuplicateHits({ scope, sourceDir, relPaths: baseAfterOnly, group });
    logInfo(`重复导入判定：${dupSkipMap.size} / ${baseAfterOnly.length} 篇为疑似重复，耗时 ${Date.now() - startedAt}ms`);
  }
  /** 真正待处理的文件（跳过集已剔除；未传跳过时等于 `files`） */
  const filesForImport = dupSkipMap && dupSkipMap.size > 0
    ? baseAfterOnly.filter((rel) => !dupSkipMap!.has(rel))
    : baseAfterOnly;
  /** 预算预检输入：跳过时用剔除后列表；否则沿用既有 `files`（AC8） */
  const budgetFiles = args.skipDuplicates ? filesForImport : files;

  // 批次 2（W1）：预读改双轨（loadCurrentLayoutCache 统一入口）——新布局从分片聚合
  // 重建内存结构；旧布局读旧单文件（随后写入时惰性迁移）。内存结构 RelationsCache
  // 形状不变，全流程（冲突检测/upsert/回填）无需改动。
  let relationsCache0: RelationsCache;
  try {
    // 双轨读统一入口（group-cache.loadCacheShape）：新布局分片聚合 / 旧布局旧单文件。
    // 第二轮审查 P1：原实现自带一份手抄双读，与公共兼容层构成第二套语义（易漂移）。
    relationsCache0 = loadCacheShape(scope) as unknown as RelationsCache;
  } catch (err) {
    // 兼容旧报错文案（scope 未初始化的既有提示）；「数据在但读失败（损坏）」原样透出
    if (hasNoRelationsData(scope)) {
      throw new Error(`scope 初始化异常：基础索引文件缺失，请删除 scope 目录后重新 import 或从 _template/ 复制`);
    }
    throw err;
  }

  // S0-3（REQ-20260930-002）：整批预算预检——读取任何文件内容/写入 KB 之前，
  // 仅凭文件清单 + stat 做三项检查（文件数/总字节/预计 chunk 数），超限 fail-loud。
  // 预估 chunk 用原始字节数上界近似（清洗只删不增），真实 chunk 数由扫描阶段产出。
  {
    // 先解析预算：bytes/chunks 两项均被显式关闭时跳过 stat 循环
    //（文件数检查仅用 files.length，大目录免白白付一轮 stat）
    const budget = resolveImportBudget(args.budget, importCfg?.batch);
    const needStat = budget.maxBatchBytes !== undefined || budget.maxBatchChunks !== undefined;
    let preflightBytes = 0;
    let preflightChunks = 0;
    if (needStat) {
      // REQ-20261019-002：跳过重复时按剔除后清单算预算（未跳过时 budgetFiles === files）
      for (const rel of budgetFiles) {
        const absPath = sourceIsFile ? sourceDir : path.resolve(sourceDir, rel);
        try {
          const size = fs.statSync(absPath).size;
          preflightBytes += size;
          preflightChunks += Math.ceil(size / chunkSize) + 1;
        } catch (err) {
          // collect 与 stat 之间的瞬态删除：不计入字节，扫描阶段会以既有口径
          //（单文件跳过/报错）处理——预检不为竞态窗口整批 fail
          if ((err as NodeJS.ErrnoException).code === 'ENOENT') continue;
          throw new Error(`文件不可读：${absPath}（${(err as Error).message}）`);
        }
      }
    }
    const preflight = preflightImportBudget({
      files: budgetFiles,
      totalBytes: preflightBytes,
      estimatedChunks: preflightChunks,
      budget,
    });
    if (!preflight.ok) {
      const err = new Error(budgetViolationMessage(preflight));
      (err as Error & { code?: string }).code = IMPORT_BUDGET_EXCEEDED;
      throw err;
    }
    if (needStat) {
      logInfo(`整批预算预检通过：files=${preflight.stats.fileCount} bytes=${preflight.stats.totalBytes} estChunks=${preflight.stats.estimatedChunks}`);
    }
  }

  // 仅在文件通过所有可跳过的前置处理、即将覆盖 local KB 时才失效旧状态；
  // 这样取消或跳过未触碰文件不会留下永久 incomplete。
  const ftsCompletionBeforeImport = new Map<string, boolean | undefined>();

  logInfo(`扫描到 ${files.length} 个文件（chunkSize=${chunkSize}, overlap=${chunkOverlap}）`);

  // 1) 方案 D 逐文件：前置检查 → 写 local KB 文件原文 → 清洗 → 切分 → 构造向量化条目
  //    文件级 relation 记录：{ groupPath, relation(文件级), sourcePath(文件路径), memoryIds(向量化后回填) }
  const fileRecords: {
    rel: string;
    groupPath: string;
    relation: string;
    previousRelation?: Relation;
    previousLocalText?: string;
    chunks: Chunk[];          // 清洗后切分结果（向量化输入）
    entries: ScanResultEntry[]; // 向量化条目（text=清洗后 chunk）
    /** 上传通道的分类决策（`undefined` = 本次不涉及分类，数据源通道恒为此） */
    lifecyclePlan?: LifecyclePlan;
  }[] = [];
  const skipped: string[] = [];
  const conflicts: ImportConflict[] = [];
  /**
   * 上传通道分类（2026-11-16）：显式传了任一分类字段才启用。
   *
   * 刻意**不**复用 `precheckLifecycle` 的「未传 → group 默认」分支：上传通道的约定是
   * 「未分类 = wiki」，不跟随目录默认（用户 2026-11-16 拍板，避免上传文档被目录默认静默变成临时）。
   */
  const lifecycleRequested = args.isDatasourceDocument === false
    && (args.lifecycle !== undefined || args.ttlDays !== undefined || args.eventId !== undefined);
  const eventsSnapshot = lifecycleRequested ? readAllEvents(scope) : [];
  /** 回显用的分类：`lifecycle` 缺省时按携带字段推断（与 `validateLifecycleInput` 同序：event 先于 temp） */
  const lifecycleRequestedKind: ImportLifecycleSummary['requested'] | undefined = !lifecycleRequested
    ? undefined
    : ((args.lifecycle as ImportLifecycleSummary['requested'] | undefined)
      ?? (args.eventId !== undefined ? 'event' : args.ttlDays !== undefined ? 'temp' : undefined));
  const lifecycleBlocked: ImportLifecycleSummary['lockedSkipped'] = [];
  const lifecycleHidden: ImportLifecycleSummary['hidden'] = [];
  const lifecycleErrors: { path: string; error: string }[] = [];
  /** 因分类校验被跳过的路径：`skipped` 里混着它们，但日志不能说成"过大或超限" */
  const lifecycleSkippedPaths = new Set<string>();
  let lifecycleAppliedCount = 0;
  /**
   * 本次新建的文档（group\u0000relation → 条目）。
   * 用 Map 而不是数组：同一批次内 `a.md` 新建后又被 `a.md`（另一 sourcePath）覆盖时，
   * 前者已从 fileRecords 剔除，不该再算作"新增"。
   */
  const createdMap = new Map<string, ImportCreatedItem>();
  /**
   * 本次**变更**的文档（group\u0000relation → 条目）：走了 `overwrite` 覆盖重写路径的文件。
   * ★ 只记标识，不读原文、不比内容。与 createdMap 一样用 Map，并在「同批被后者顶掉」时撤销
   *   —— 只有真正落库的那条才配出现在清单里。
   */
  const modifiedMap = new Map<string, ImportCreatedItem>();
  /**
   * 打标计划（REQ-20261120-001）：`group\u0000relation` → 本次是新建还是内容变更。
   *
   * 为什么在扫描阶段定、到 phase4 才用：判定「内容是否变化」要拿到切分后的 entries，
   * 而关系记录要到 phase4 才落盘。这里只记判定结果，**不影响任何跳过/重写决策**
   * （既有 `incremental` 跳写行为原样保留）。
   */
  const stampPlan = new Map<string, { isNew: boolean; contentChanged: boolean }>();
  /** D7：组级原文写缓冲（groupPath → relation → 原文）；扫描循环内只进缓冲，
   *  扫描结束后每组一次 loadLocalKb+合并+writeJson 落盘（O(文档数)→O(组数)）。
   *  键在循环前由 ensureGroupBuffer 预建，避免热路径重复判空。 */
  const pendingKbWrites = new Map<string, Map<string, string>>();
  const ensureGroupBuffer = (groupPath: string): Map<string, string> => {
    let buf = pendingKbWrites.get(groupPath);
    if (!buf) {
      buf = new Map<string, string>();
      pendingKbWrites.set(groupPath, buf);
    }
    return buf;
  };
  /** 当前批次已接受的文件级 relation；避免同一批上传内重名漏判。 */
  const plannedRelations = new Map<string, Relation[]>();
  /** 附件收集告警（未命中/超限/越界等，循环后汇总）与已落盘的唯一附件集合（REQ-20260904-001） */
  const assetWarnings: string[] = [];
  /**
   * 附件告警的**完整计数**（不受 {@link MAX_ASSET_WARNINGS} 截断影响）。
   * `assetWarnings` 会按上限截断，计数不能跟着截断——消费方要能说清「一共缺多少张」。
   *
   * 口径与 {@link assetCopied} 对称：**按「group::图片路径」去重**后计数。
   * 不去重会虚报——同一张图常被同组的 00-能力大纲 / 06-最终文档 同时引用
   *（monitor-memory 实测：25 条引用只对应 20 张不同的图），用户会以为丢了 25 张。
   */
  const assetsMissingKeys = new Set<string>();
  /** 用 Set 去重：同一附件被多篇 md 引用时仅计一次（复制为同名覆盖，计数语义 = 落盘文件数） */
  const assetCopied = new Set<string>();
  // R2（REQ-20261009-001）：只重试未完成子集——名单外的文件本轮完全不处理（不读原文、
  // 不复制附件、不写 KB、不向量化，也不计入 skipped/errors）。未命中的清单条目
  //（源文件已删除/改名）单独记账，不静默消失。
  // P1（review）：重试清单可能被手工编辑或外部污染 → 在**核心层**统一净化。
  // 净化实现见本函数上方 `sanitizeRelPath`（与「跳过重复」的白名单解析共用，单一实现）。
  const requestedRaw = Array.isArray(args.onlyRelPaths) ? args.onlyRelPaths : null;
  const invalidRelPaths: string[] = [];
  const requestedRels = new Set<string>();
  for (const raw of requestedRaw ?? []) {
    const rel = sanitizeRelPath(raw);
    if (rel) requestedRels.add(rel);
    else invalidRelPaths.push(String(raw));
  }
  if (requestedRaw && requestedRaw.length > 0 && requestedRels.size === 0) {
    throw new Error(
      `onlyRelPaths 的 ${requestedRaw.length} 条路径全部非法（绝对路径 / 含 .. / 空值或超长），`
      + '已拒绝执行以免误处理整批文件；请检查重试清单或重新导入',
    );
  }
  const onlySet = requestedRels.size > 0 ? requestedRels : null;
  const fileSet = new Set(files);
  const retryFilter = onlySet
    ? {
      requested: onlySet.size,
      matched: 0,
      missing: [...onlySet].filter((rel) => !fileSet.has(rel)),
      ...(invalidRelPaths.length > 0 ? { invalid: invalidRelPaths } : {}),
    }
    : undefined;
  if (retryFilter && retryFilter.missing.length > 0) {
    logWarn(`重试清单中有 ${retryFilter.missing.length} 个文件在当前源目录找不到（已删除或改名）：${retryFilter.missing.slice(0, 5).join('、')}${retryFilter.missing.length > 5 ? ' …' : ''}`);
  }
  if (invalidRelPaths.length > 0) {
    logWarn(`重试清单中有 ${invalidRelPaths.length} 条非法路径已忽略（绝对路径 / 含 .. / 空值或超长）：${invalidRelPaths.slice(0, 5).join('、')}${invalidRelPaths.length > 5 ? ' …' : ''}`);
  }
  if (onlySet && retryFilter && retryFilter.missing.length === onlySet.size) {
    throw new Error(
      `重试清单中的 ${onlySet.size} 个文件在当前源目录均不存在（已删除或改名）：${[...onlySet].slice(0, 5).join('、')}`
      + `；请确认 --source 指向原目录`,
    );
  }
  /** 本轮实际处理的文件（重试模式下 = 清单 ∩ 源目录，且已剔除跳过重复）——进度分母/中断标记
   * 分母都必须用它，否则子集重试会显示 done 3/100 永不达 100%（复审 P2），中断标记也记全量。 */
  const effectiveFiles = onlySet ? filesForImport.filter((rel) => onlySet.has(rel)) : filesForImport;
  // REQ-20261019-002：`matched` 语义 = 「清单 ∩ 源目录」**再减去跳过集**（跳过项不算本轮处理），
  // 与 `retryFilter.requested` 的差额可能大于 `missing`——差额里含被跳过的重复项。
  if (retryFilter) retryFilter.matched = effectiveFiles.length;

  // REQ-20261019-002：全部被剔除 → fail-loud。放在「重试清单全部不存在」之后，
  // 避免遮蔽既有错误码（清单全缺失时用户该看到的是"源文件没了"，不是"全部重复"）。
  if (args.skipDuplicates && effectiveFiles.length === 0) {
    const err = new Error(
      `本批 ${baseAfterOnly.length} 篇全部为疑似重复文档，跳过重复将不导入任何文件；`
      + '如需新建副本请改用「仍然导入」；如为重试，请检查重试清单',
    ) as Error & { code?: string };
    err.code = 'ALL_FILES_DUPLICATES';
    throw err;
  }

  /**
   * REQ-20261019-002：统计基准。
   * - 跳过时 = 白名单后、剔除前（含将被跳过的重复项）⇒ `skipped` 自动吸收跳过数；
   * - 未跳过时 = 既有 `effectiveFiles.length`（逐字保持原口径，AC8）。
   * ⚠️ `skipped` 必须用同一基准反算，**不得**再额外 `+ dupSkipCount`（会重复计数）。
   */
  const scannedBaseCount = args.skipDuplicates ? baseAfterOnly.length : effectiveFiles.length;
  const dupSkipCount = dupSkipMap?.size ?? 0;
  const dupSkipDetail: ImportDuplicateSkipItem[] = dupSkipMap
    ? [...dupSkipMap.entries()]
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .slice(0, MAX_DUPLICATE_DETAIL)
      .map(([rel, hit]) => ({ path: rel, existingGroup: hit.existingGroup, existingRelation: hit.existingRelation }))
    : [];
  // 计数与明细已固化：释放完整 Map（大库数万条时避免整批常驻内存到导入结束）
  dupSkipMap = null;

  totalFileCount = effectiveFiles.length; // 中断标记总文件数（REQ-01）
  args.onProgress?.({ phase: 'scan', done: 0, total: effectiveFiles.length });

  for (const rel of effectiveFiles) {
    checkCancelled();
    // 单文件导入：rel 是 basename，absPath 即 sourceDir 本身（避免 xxx.md/xxx.md 的 ENOTDIR）
    const absPath = sourceIsFile ? sourceDir : path.resolve(sourceDir, rel);
    const stat = fs.statSync(absPath);
    // 前置检查（先于写 local KB）：大小超限 / chunk 超限 / relation 冲突
    if (stat.size > maxFileSizeBytes) {
      skipped.push(rel);
      processedFileCount++;
      args.onProgress?.({ phase: 'scan', done: processedFileCount, total: effectiveFiles.length });
      logWarn(`文件过大已跳过（${stat.size} bytes > ${maxFileSizeBytes}）：${rel}，可手动切分后导入`);
      continue;
    }
    const fileText = fs.readFileSync(absPath, 'utf-8');
    const groupPath = importGroup(rel);
    const originalRelation = deriveRelationText(rel); // 文件级 relation（basename 去 .md）
    const groupData = relationsCache0.groups[groupPath];
    const currentBatchRelations = plannedRelations.get(groupPath) ?? [];
    // R2（REQ-20261010-001）：库中已有关系与本批已计划关系**分开传**——本批重复 rel 不再
    // 走「同 sourcePath 幂等覆盖」，而是当作撞名交给用户所选策略（否则 skip/suffix 失效）。
    const resolution = resolveImportConflict({
      relations: groupData?.hot_relations ?? [],
      batchRelations: currentBatchRelations,
      baseRelation: originalRelation,
      sourcePath: rel,
      mode: conflictMode,
      suffix: conflictSuffix,
    });
    if (resolution.action === 'skip') {
      const skipReason = resolution.existing?.sourcePath === rel ? 'already-imported' : 'same-name';
      conflicts.push({ path: rel, originalRelation, relation: resolution.relation, action: 'skip', skipReason });
      processedFileCount++;
      args.onProgress?.({ phase: 'scan', done: processedFileCount, total: effectiveFiles.length });
      // R4：「跳过同名文件」= 库中已有就什么都不做。两种成因要分开说清——
      // ① 同 sourcePath（本文件此前已导入）：跳过即"不重算"；② 同名不同来源（真撞名）。
      const reason = skipReason === 'already-imported'
        ? '本文件已导入过'
        : `同 group "${groupPath}" 下已有同名文档 "${resolution.existing?.text ?? originalRelation}"`;
      logInfo(`按「跳过同名文件」策略未处理（${reason}）：${rel}`);
      continue;
    }
    const relation = resolution.relation;
    const previousRelation = groupData?.hot_relations.find((item) => item.text === relation);
    /**
     * 文档屏蔽冲突（REQ-20261210-002）：目标已是**显式屏蔽**文档，且本次不是同一源文件的
     * 幂等更新（`sourcePath` 不同）→ 跳过并记 `blocked` 冲突。
     *
     * 为什么必须拦：屏蔽文档仍占 group + relation 名，Phase 4 的 `upsertRelation` 会复用旧
     * relation 对象 ⇒ 新内容写完仍带 hidden，用户以为"重写一篇就恢复了"，结果还是搜不到。
     * 同一 sourcePath 的覆盖（数据源同步 / 重导同一目录）放行：那是同一篇文档的内容更新，
     * 屏蔽状态应当保留。
     */
    if (
      previousRelation?.blockedAt !== undefined
      // 数据源同步：同一 sourcePath 是同一篇文档的内容更新，放行（屏蔽保留）；
      // 上传通道（isDatasourceDocument === false）：同名即视为"重写一篇"，一律拒绝——
      // 上传的 sourcePath 常常与原文相同（都叫 xxx.md），不能拿它当"同一篇"的判据。
      && (args.isDatasourceDocument !== false || previousRelation.sourcePath !== rel)
    ) {
      conflicts.push({ path: rel, originalRelation, relation, action: 'skip', skipReason: 'blocked' });
      skipped.push(rel);
      processedFileCount++;
      args.onProgress?.({ phase: 'scan', done: processedFileCount, total: effectiveFiles.length });
      logWarn(`目标文档已被屏蔽，已跳过：${groupPath}/${relation}（请改名另写，或由人工在 Web「分类」页解除后再导入）`);
      continue;
    }
    /**
     * 上传通道的分类决策（2026-11-16）：**写入任何数据之前**判定，失败只影响本条
     * （与批量写入「单条失败不影响其他条」同口径，不因一个文件毁掉整批）。
     *
     * `locked` 只认 `isImported`（与 relation-lifecycle 同口径）：目标已是数据源文档时
     * 拒绝改分类 —— 一次上传不得把数据源文档降级成普通文档。
     * 判定放在「同批去重剔除前一条 record」之前：被跳过的文件不该误删前一条已登记的记录。
     */
    let fileLifecyclePlan: LifecyclePlan | undefined;
    if (lifecycleRequested) {
      const check = precheckLifecycle({
        scope,
        group: groupPath,
        relation,
        existing: previousRelation,
        locked: previousRelation?.isImported === true,
        lifecycle: args.lifecycle,
        ttlDays: args.ttlDays,
        eventId: args.eventId,
        now: Date.now(),
        events: eventsSnapshot,
      });
      if (!check.ok) {
        if (check.code === 'DATASOURCE_LIFECYCLE_LOCKED') {
          lifecycleBlocked.push({ path: rel, group: groupPath, relation });
        } else {
          lifecycleErrors.push({ path: rel, error: `${check.code}: ${check.message}` });
        }
        // 计入 skipped：该文件既不导入也不产生半成品分类（分类必须与内容同时成立）
        skipped.push(rel);
        lifecycleSkippedPaths.add(rel);
        logWarn(`分类校验未通过，跳过该文件（${groupPath}/${relation}）：${check.message}`);
        processedFileCount++;
        args.onProgress?.({ phase: 'scan', done: processedFileCount, total: effectiveFiles.length });
        continue;
      }
      if (check.plan.action !== 'keep') fileLifecyclePlan = check.plan;
    }
    let previousLocalText = readLocalKb(scope, groupPath)[relation];
    // 同一批次内显式 overwrite 的两个不同 sourcePath 会解析到同一个逻辑 relation。
    // 后者应替换前者，不能让前者也进入向量化后变成无 relation 挂载的孤儿向量。
    const replacedBatchRecord = resolution.action === 'overwrite'
      ? fileRecords.find((item) => item.groupPath === groupPath && item.relation === relation)
      : undefined;
    if (replacedBatchRecord) {
      previousLocalText = replacedBatchRecord.previousLocalText;
      const replacedIndex = fileRecords.indexOf(replacedBatchRecord);
      if (replacedIndex >= 0) fileRecords.splice(replacedIndex, 1);
      // 被同批覆盖的那条若刚被记为"新建"，现在它不会落库 —— 撤销
      createdMap.delete(`${groupPath}\u0000${relation}`);
      // 同理：前者若被记为"变更"，它同样没落库 —— 撤销，否则变更清单会虚报一条
      modifiedMap.delete(`${groupPath}\u0000${relation}`);
    }
    if (resolution.conflicted) {
      conflicts.push({ path: rel, originalRelation, relation, action: resolution.action as ImportConflictAction });
    }
    // 新增口径 = 知识库此前没有这个 relation：create（新文件）+ suffix（冲突改名后仍新建）
    if (resolution.action === 'create' || resolution.action === 'suffix') {
      createdMap.set(`${groupPath}\u0000${relation}`, { group: groupPath, relation });
      stampPlan.set(`${groupPath}\u0000${relation}`, { isNew: true, contentChanged: true });
    }
    const previousRelationSnapshot = previousRelation ? cloneRelation(previousRelation) : undefined;
    const previousFtsKey = `${groupPath}\u0000${relation}`;
    if (previousRelationSnapshot && ftsCompletionBeforeImport.has(previousFtsKey)) {
      const previousCompletion = ftsCompletionBeforeImport.get(previousFtsKey);
      if (previousCompletion === undefined) delete previousRelationSnapshot.ftsIndexComplete;
      else previousRelationSnapshot.ftsIndexComplete = previousCompletion;
    }
    if (resolution.action === 'overwrite' && resolution.existing) {
      // 同 sourcePath 幂等重导或显式覆盖：允许重新写入 local KB + 向量化。
      logWarn(`文件已存在，幂等重导覆盖（${rel}）`);
    }
    // 清洗（方案 D：清洗只作用于向量化输入；local KB 存原文）
    // 执行顺序：内置规则 → 外部 hooks（REQ-07）；hook 全失败时保留旧 local KB。
    let textForVector = cleanEnabled ? cleanMarkdownText(fileText, cleanRules) : fileText;
    if (cleanEnabled && cleanHooks.length > 0) {
      const hookResult = await runCleanHooks(textForVector, cleanHooks);
      if (!hookResult.ok) {
        // P-7：所有 hooks 均失败 → 不写入向量，也不覆盖旧 local KB，文件计入 skipped。
        skipped.push(rel);
        // 被跳过的文件不会落库，不能留在「新建」明细里
        createdMap.delete(`${groupPath}\u0000${relation}`);
        logWarn(`清洗 hook 失败已跳过（${rel}）：${hookResult.failedHooks.join(', ')}，未覆盖旧 local KB`);
        processedFileCount++;
        args.onProgress?.({ phase: 'scan', done: processedFileCount, total: effectiveFiles.length });
        continue;
      }
      textForVector = hookResult.text;
    }

    // chunk 与条目构造统一走共享实现（chunk-entries）：rebuild 使用同一套命名/条目规则，
    // 保证两条链路产出相同的 chunkRelation 与 docId（此前 rebuild 各自内联，导致产物漂移）。
    const { chunks, entries } = buildChunkEntries({
      fileKey: rel,
      groupPath,
      text: textForVector,
      chunkSize,
      chunkOverlap,
      relationName: relation,
    });
    // FIX-4：把文档级自定义标签挂到该文件的每个 chunk 条目上。
    // 数组化后一份内容一条向量，标签存在 `tags` 数组里（不再为每个标签各写一条向量）。
    if (customTags.length > 0) {
      for (const entry of entries) entry.tags = customTags;
    }
    if (chunks.length > MAX_CHUNKS_PER_FILE) {
      skipped.push(rel);
      createdMap.delete(`${groupPath}\u0000${relation}`);
      logWarn(`文件切分 chunk 数超限已跳过（${chunks.length} > ${MAX_CHUNKS_PER_FILE}）：${rel}，可增大 --chunk-size 或手动拆分后导入`);
      // chunk 超限发生在覆盖之前，旧 local KB 与索引状态均保持不变。
      processedFileCount++;
      args.onProgress?.({ phase: 'scan', done: processedFileCount, total: effectiveFiles.length });
      continue;
    }
    // 文件已通过所有可跳过的前置处理，即将覆盖 local KB。旧 FTS relation 先持久化
    // incomplete，防止进程在原文变更后中断仍把旧索引展示为完整。
    if (previousRelationSnapshot?.ftsIds?.length) {
      if (!ftsCompletionBeforeImport.has(previousFtsKey)) {
        ftsCompletionBeforeImport.set(previousFtsKey, previousRelationSnapshot.ftsIndexComplete);
      }
      const cached = relationsCache0.groups[groupPath]?.hot_relations.find((item) => item.text === relation);
      if (cached) {
        cached.ftsIndexComplete = false;
        // 批次 2：incomplete 预标记立即落盘（中断安全语义保持；新布局=分片批写，
        // 旧布局=整文件回退），不并入批末。
        persistTouchedGroups(scope, relationsCache0, new Set([groupPath]));
      }
    }
    // 方案 D：文件级原文（未清洗）仅在检查通过后写入。
    // D7（批次 2）：写入组级内存缓冲——同组 N 篇聚合为每 KB index.json 一次落盘
    //（原逐篇读改写整个 index.json，111 篇的组 = 111 次读改写 4.5MB）。
    // 中断安全性：缓冲在 hook 失败/chunk 超限回滚点**之后**才并入，被跳过文件不进缓冲；
    // 进程中断时本批缓冲丢失 → local KB 保持导入前状态，与旧"逐篇写"的已写部分
    // 相比少了部分推进，但幂等重导语义不变（重跑全量覆盖）。
    // 附件收集（REQ-20260904-001）：置于两个回滚点（hook 失败 / chunk 超限）之后 → 被跳过文件不产生孤儿附件，无需回滚。
    // R3：置于「内容未变」判定**之前** —— 正文未变但引用的图片已改时，附件仍会替换（同名先删后写）。
    if (assetsEnabled) {
      const assetResult = collectAndCopyAssets({
        // 单文件导入时 sourceDir 是文件路径，源根应取其所在目录（否则同级图片全部判为越界）
        sourceDir: sourceIsFile ? path.dirname(absPath) : sourceDir,
        mdDir: path.dirname(absPath),
        mdLabel: rel,
        assetsDir: getAssetsDir(scope, groupPath),
        urls: extractImageRefs(fileText),
        maxAssetBytes,
      });
      for (const copiedRel of assetResult.copied) assetCopied.add(`${groupPath}::${copiedRel}`);
      /**
       * 未入库计数：与 `assetCopied` 同口径——按 `group::图片路径` 去重后再累加。
       * 不去重会把「同一张图被同组两篇 md 引用」算成两张（monitor-memory 实测 25 条引用
       * 只有 20 张不同的图），用户会以为丢的比实际更多。
       * 告警明细仍逐条保留（每条都指明是哪篇 md 的哪个引用），便于定位。
       */
      for (const missingRel of assetResult.missing) assetsMissingKeys.add(`${groupPath}::${missingRel}`);
      /**
       * 明细带 `groupPath/` 前缀：`AssetCollectResult.warnings` 内的 `mdLabel` 是**相对本条
       * mapping 的 subdir** 的路径，不含落点 group。多映射数据源里两条 mapping 若结构同构
       *（md 相对路径与缺失图完全相同），两条告警文案会逐字相同，被数据源的 `pushWarning`
       * 按 code+message 去重合并 → 计数静默缩水。带上 group 前缀后天然可区分，
       * 同时也让用户直接看出是哪个 group 缺图。
       */
      assetWarnings.push(...assetResult.warnings.map((text) => `${groupPath}｜${text}`));
    }
    /**
     * 内容未变判定（REQ-20261120-001 扩展）。
     *
     * 原先只在 `incremental` 模式下判一次、且结论用于**跳过重写**；现在覆盖分支**无条件**再判，
     * 结论只用于「要不要刷新 `updatedAt`」——**不参与任何跳过决策**（下面的 continue 条件原样保留），
     * 否则会改变 FTS-only 等场景的既有导入语义。
     *
     * ★ 调用点必须留在切分之后：`isContentUnchanged` 依赖 `entries`（分片结果），
     *   提前调用会因 `entries` 缺失而恒判"内容已变更"。
     */
    const contentUnchanged = resolution.action === 'overwrite'
      && isContentUnchanged({
        fileText,
        previousLocalText: typeof previousLocalText === 'string' ? previousLocalText : undefined,
        previousRelation: previousRelationSnapshot,
        entries,
        tags: customTags,
        scope,
      });
    // R3（REQ-20261010-001）：增量导入——内容未变则跳过切分 / embedding / 写入 / 原文重写
    // （附件已按上面照常复制）。计完成而非跳过：该文件的数据本就完整在位。
    // 显式指定了不同的 visibilityOverride 时不能走「未变零写入」跳过：否则 override 不落盘、守卫不执行，却回显已应用
    const visibilityOverrideChanged = args.isDatasourceDocument === false
      && args.visibilityOverride !== undefined
      && previousRelation?.visibilityOverride !== args.visibilityOverride;
    if (conflictMode === 'incremental' && vector && contentUnchanged && !visibilityOverrideChanged) {
      unchangedFileCount += 1;
      // 回写冲突明细的实际结果：判定为 overwrite 但被「内容未变」拦下，不得让报告说"已覆盖"
      // （不用 findLast：tsconfig 的 lib 不含 es2023）
      for (let index = conflicts.length - 1; index >= 0; index -= 1) {
        const item = conflicts[index];
        if (item.path === rel && item.action === 'overwrite') { item.unchanged = true; break; }
      }
      logInfo(`内容未变，增量跳过重算（${rel}）`);
      processedFileCount++;
      args.onProgress?.({ phase: 'scan', done: processedFileCount, total: effectiveFiles.length });
      continue;
    }
    // 变更口径 = 本次覆盖重写了知识库里已有的文档（`create`/`suffix` 是新建，不算）。
    // ★ 记账点选在「确定要写入」这一刻：上方三处 continue（跳过同名 / hook 失败 / chunk 超限）
    //   与「增量内容未变」的 continue 都已越过 → 天然只记真正落库的文件，无需回滚。
    // ★ 只在这里登记标识，不比对内容、不存正文（口径见 MAX_MODIFIED_DETAIL 注释）。
    if (resolution.action === 'overwrite') {
      modifiedMap.set(`${groupPath}\u0000${relation}`, { group: groupPath, relation });
      // 覆盖但内容未变 → 不刷新 updatedAt（否则一次全目录重导会刷亮全库）
      stampPlan.set(`${groupPath}\u0000${relation}`, { isNew: false, contentChanged: !contentUnchanged });
    }
    ensureGroupBuffer(groupPath).set(relation, fileText);
    fileRecords.push({
      rel,
      groupPath,
      relation,
      previousRelation: previousRelationSnapshot,
      previousLocalText: typeof previousLocalText === 'string' ? previousLocalText : undefined,
      chunks,
      entries,
      ...(fileLifecyclePlan ? { lifecyclePlan: fileLifecyclePlan } : {}),
    });
    const planned = plannedRelations.get(groupPath) ?? [];
    const plannedIndex = planned.findIndex((item) => item.text === relation);
    const plannedRelation: Relation = {
      id: `planned_${groupPath}_${relation}`,
      text: relation,
      score: 0,
      useCount: 0,
      lastUsedTime: null,
      // 上传通道的文档不是数据源文档（覆盖已有文档时沿用其原身份，不在这里改）
      isImported: args.isDatasourceDocument !== false,
      sourcePath: rel,
    };
    if (plannedIndex >= 0) planned[plannedIndex] = plannedRelation;
    else planned.push(plannedRelation);
    plannedRelations.set(groupPath, planned);
    processedFileCount++;
    // 进度 = 已处理文件数（O-01 文件数分母）。不传 detail（文件名）：避免 TTY \r 刷新时
    // 长路径残留叠加成乱码（bug-impact-analysis），进度条仅显示文件数 + 百分比。
    logProgress(fileRecords.length, effectiveFiles.length);
    args.onProgress?.({ phase: 'scan', done: processedFileCount, total: effectiveFiles.length });
  }
  // 分类跳过的文件已在上面逐条打过原因，不能再混进「过大或 chunk 超限」那句
  // （用户会去查文件大小，永远查不出原因）
  const oversizeSkipped = skipped.filter((item) => !lifecycleSkippedPaths.has(item));
  if (oversizeSkipped.length > 0) {
    logWarn(`跳过 ${oversizeSkipped.length} 个文件（过大或 chunk 超限）：${oversizeSkipped.join(', ')}`);
  }
  const skippedConflicts = conflicts.filter((item) => item.action === 'skip');
  if (skippedConflicts.length > 0) {
    // 列表截断：整目录重导（skip 策略）时命中数可达上千，逐条拼进一行会撑爆日志
    const preview = skippedConflicts.slice(0, 10).map((item) => item.path).join(', ');
    const rest = skippedConflicts.length > 10 ? ` ...等 ${skippedConflicts.length} 个` : '';
    logWarn(`按「跳过同名文件」策略未处理 ${skippedConflicts.length} 个文件（库中已存在，不重算）：${preview}${rest}`);
  }
  if (assetWarnings.length > 0) {
    logWarn(`附件收集告警 ${assetWarnings.length} 条：${assetWarnings.slice(0, 10).join('；')}${assetWarnings.length > 10 ? ` ...等 ${assetWarnings.length} 条` : ''}`);
  }
  if (unchangedFileCount > 0) {
    logInfo(`增量导入：${unchangedFileCount} 个文件内容未变，已跳过重算（不重切分 / 不重算 embedding / 不重写向量与原文）`);
  }
  // R3：整批都未变（且没有其他待处理文件）不是"无可导入文件"，而是增量导入的正常终态——必须成功返回。
  // 该分支**不做任何写入**（含不更新 group-index.source、不写 local KB/向量/元数据）——
  // 这正是增量导入"零重算"的含义；files.total 因此为 0，而 completed = 未变文件数。
  if (fileRecords.length === 0 && unchangedFileCount > 0) {
    await ensurePackImport();
    releaseImportLock(scope);
    lockAcquired = false;
    return {
      ok: true,
      action: 'import',
      scope,
      stats: {
        total: 0,
        vectorized: 0,
        errors: packErrors().length,
        skipped: skipped.length + conflicts.filter((item) => item.action === 'skip').length + dupSkipCount,
        vector,
        assets: assetCopied.size,
        conflicts: conflicts.length,
        // 整批未变时无任何写入，全文索引自然为 0
        fullTextIndexed: 0,
        files: {
          total: 0,
          completed: unchangedFileCount,
          incomplete: 0,
          scanned: scannedBaseCount,
          skipped: Math.max(0, scannedBaseCount - unchangedFileCount),
          unchanged: unchangedFileCount,
          duplicatesSkipped: dupSkipCount,
        },
      },
      partial: false,
      incomplete: [],
      errors: packErrors(),
      conflicts,
      duplicatesSkipped: dupSkipDetail,
      duplicatesSkippedTruncated: dupSkipCount > dupSkipDetail.length,
      // 早退分支没有任何写入，也就不可能新建文档
      created: [],
      createdTotal: 0,
      createdTruncated: false,
      // 早退分支同样没有任何覆盖重写
      modified: [],
      modifiedTotal: 0,
      modifiedTruncated: false,
      ...(prune ? { prune } : {}),
      groups: [],
      source: { dir: sourceDir, chunkSize, chunkOverlap },
      // 该分支在循环内已逐文件收集过附件告警（若无告警则为空数组，形状仍一致）
      assetWarnings: assetWarnings.slice(0, MAX_ASSET_WARNINGS),
      assetsMissing: assetsMissingKeys.size,
      ...(memoryImport ? { memoryImport } : {}), ...(eventImport ? { eventImport } : {}),
    };
  }
  if (fileRecords.length === 0) {
    const skippedConflictCount = conflicts.filter((item) => item.action === 'skip').length;
    // 纯 skip 冲突不是系统失败：返回结构化冲突明细，让 CLI/HTTP/Web 都能告诉用户
    // 哪些文件被跳过；其他“没有可导入文件”场景继续 fail-loud。
    if (skipped.length === 0 && skippedConflictCount > 0) {
      await ensurePackImport();
      releaseImportLock(scope);
      lockAcquired = false;
      return {
        ok: true,
        action: 'import',
        scope,
        stats: {
          total: 0,
          vectorized: 0,
          errors: packErrors().length,
          skipped: skippedConflictCount + dupSkipCount,
          vector,
          assets: 0,
          conflicts: conflicts.length,
          fullTextIndexed: 0,
          // R4：全部文件因策略被跳过时仍要如实报出扫描 / 跳过数——此前固定写 0，
          // 使「重导同一目录 + 跳过同名」在结果摘要里显示「扫描 0（跳过 0）」，
          // 与同屏的「已存在跳过 N 个」自相矛盾。
          files: {
            total: 0,
            completed: 0,
            incomplete: 0,
            scanned: scannedBaseCount,
            skipped: Math.max(0, scannedBaseCount - fileRecords.length - unchangedFileCount),
            unchanged: 0,
            duplicatesSkipped: dupSkipCount,
          },
        },
        partial: false,
        incomplete: [],
        errors: packErrors(),
        conflicts,
        duplicatesSkipped: dupSkipDetail,
        duplicatesSkippedTruncated: dupSkipCount > dupSkipDetail.length,
        // 全部被跳过时同样没有新建
        created: [],
        createdTotal: 0,
        createdTruncated: false,
        // 全部被跳过 ⇒ 没有任何文件被覆盖重写
        modified: [],
        modifiedTotal: 0,
        modifiedTruncated: false,
        ...(prune ? { prune } : {}),
        groups: [],
        source: { dir: sourceDir, chunkSize, chunkOverlap },
        // 全部文件被跳过时循环仍执行过附件收集，告警要如实回传（空数组也填，形状一致）
        assetWarnings: assetWarnings.slice(0, MAX_ASSET_WARNINGS),
        assetsMissing: assetsMissingKeys.size,
        ...(memoryImport ? { memoryImport } : {}), ...(eventImport ? { eventImport } : {}),
      };
    }
    // 分类锁定是**可判别的**失败：文案要点明"为什么没导进去"及出路，
    // 不能混进"过大/超限/冲突"那句（用户会去查文件大小，永远查不出原因）。
    if (lifecycleBlocked.length > 0 && skipped.length === lifecycleBlocked.length) {
      const sample = lifecycleBlocked.slice(0, 5).map((item) => `${item.group}/${item.relation}`).join('、');
      const rest = lifecycleBlocked.length > 5 ? ` ...等 ${lifecycleBlocked.length} 个` : '';
      throw Object.assign(
        new Error(
          `全部 ${lifecycleBlocked.length} 个文件的分类被锁定（目标文档由数据源同步维护，分类固定 wiki）：${sample}${rest}。`
          + '改为不带 lifecycle/ttlDays/event 重传（按数据源口径覆盖），或换一个文档名',
        ),
        { code: 'DATASOURCE_LIFECYCLE_LOCKED' },
      );
    }
    throw new Error(`无可导入文件（全部被跳过：过大/超限/冲突 ${skipped.length + skippedConflictCount} 个）`);
  }

  // 汇总全部向量化条目（chunk 粒度，供 bulkVectorize）
  const entries: ScanResultEntry[] = fileRecords.flatMap((r) => r.entries);
  logInfo(`切分完成：共 ${entries.length} 个 chunk（来自 ${fileRecords.length} 个文件，跳过 ${skipped.length + conflicts.filter((item) => item.action === 'skip').length}）`);

  // D7（批次 2）：flush 组级原文缓冲——每组一次 loadLocalKb+合并+writeJson
  //（替代逐篇读改写；O(文档数)→O(组数) 落盘）。回滚路径（hook 失败等）不走缓冲、
  // 已即时写回，此 flush 只含最终接受导入的文件。
  //
  // S-01（REQ-20261009-003）已知残留中间态：本 flush 不在「元数据提交窗口」内，
  // 因此从这一刻到 Phase 4 提交 relations 分片之间，**覆盖导入的文档可能出现
  // "正文已新、列表元数据仍旧"**（用户拍板选项 b 时接受的形态）。
  // 反向的"列表里有、点开 404"不会发生：正常路径不删 KB，删除只出现在回滚路径，
  // 且回滚会同步落盘分片（见 restoreLocalKb / persistTouchedGroups 调用点）。
  /*
   * REQ-20261230-004：事件成员文档正文修改 → 正文级 diff（不存旧正文）。
   * 事件归属取自 in-flight 决策：已有 relation 看 previousRelation.eventId，
   * 本次新建/改绑的看 lifecyclePlan（`relationsCache0` 是导入前预读，新 relation 还不在里面）。
   * 同一事件本批改多篇时聚合到一条记录（recordEventChange 是覆盖写，逐条调只剩最后一条）。
   */
  const eventIdByDoc = new Map<string, string>();
  for (const rec of fileRecords) {
    const evId = rec.previousRelation?.eventId
      ?? (rec.lifecyclePlan && rec.lifecyclePlan.action === 'event' ? rec.lifecyclePlan.eventId : undefined);
    if (evId) eventIdByDoc.set(`${rec.groupPath}\u0000${rec.relation}`, evId);
  }
  const pendingDocChanges = new Map<string, Map<string, EventChangeEntry>>();
  for (const [groupPath, relations] of pendingKbWrites) {
    if (relations.size === 0) continue;
    const localKbPath = getLocalKbDir(scope, groupPath);
    fs.mkdirSync(path.dirname(localKbPath), { recursive: true });
    const localKb = loadLocalKb(localKbPath);
    for (const [relationText, content] of relations) {
      const prevText = typeof localKb[relationText] === 'string' ? String(localKb[relationText]) : '';
      localKb[relationText] = content;
      const eventId = eventIdByDoc.get(`${groupPath}\u0000${relationText}`)
        ?? relationsCache0.groups[groupPath]?.hot_relations.find((item) => item.text === relationText)?.eventId;
      if (!eventId) continue;
      const entry = docContentEntry(groupPath, relationText, prevText, content);
      if (!entry) continue;
      let byPath = pendingDocChanges.get(eventId);
      if (!byPath) {
        byPath = new Map();
        pendingDocChanges.set(eventId, byPath);
      }
      byPath.set(entry.path, entry);
    }
    writeJson(localKbPath, localKb);
  }
  pendingKbWrites.clear();
  for (const [eventId, byPath] of pendingDocChanges) {
    recordEventChange(scope, eventId, { kind: 'doc-content', entries: [...byPath.values()] });
  }

  // 2) Phase 2~5
  const TOTAL = 5;
  const memoryMap = new Map<string, string>();
  checkCancelled();
  args.onProgress?.({ phase: 'vectorize', done: 0, total: Math.max(entries.length, 1) });

  // ── 预读 group-index（relations 元数据已在步骤 0 预读为 relationsCache0）──
  const groupIndexPath = getGroupIndexPath(scope);
  const groupIndex = readGroupIndex(scope);
  if (!groupIndex) {
    throw new Error(`scope 初始化异常：基础索引文件缺失，请删除 scope 目录后重新 import 或从 _template/ 复制`);
  }
  const relationsCache = relationsCache0;

  // ── Phase 2：先写新向量，成功后再清理受影响文档的旧向量 ──
  // 关键不变量：不再清空整个 Scope；新向量失败时旧 relation/local KB/向量仍可恢复。
  logPhaseStart(2, TOTAL, '向量化 ...');
  // --no-vector：跳过 dense/embedding，memoryIds 为空；正文索引在后续 FTS-only 阶段写入。
  const vectorizeResult = !vector
    ? { ok: new Map<string, string>(), errors: [] }
    : await bulkVectorize(entries, scope, {
        timeoutMs: 60_000 + entries.length * 10_000,
        abortSignal: args.abortSignal,
        onVectorProgress: (progress) => {
          args.onProgress?.({
            phase: 'vectorize',
            done: Math.min(entries.length, progress.done),
            total: entries.length,
            persisted: progress.persisted,
            metadataPending: progress.metadataPending,
            failed: progress.failed,
            cancelled: progress.cancelled,
          });
        },
      });
  noteCancel(); // D2：向量已开始写入 → 取消转为"提交已完成 + 未完成清单"
  args.onProgress?.({ phase: 'vectorize', done: Math.max(0, entries.length - (vectorizeResult.notProcessed ?? 0)), total: Math.max(entries.length, 1) });

  // ── 文档级自定义 tag 向量写入（可选）：为每个成功导入文件写一条 tag 内容向量 ──
  // 机制对齐 sync-relation：text=文件原文、tags=自定义 tag（每个 tag 各一条），
  // 使 `ki search -t <tag>` 能召回导入文件。tag 向量 docId 回填到文件级 relation 的 memoryIds。
  const tagErrors: { path: string; error: string }[] = [];
  const vectorCleanupErrors: { path: string; error: string }[] = [];
  const failedRecords = new Set<typeof fileRecords[number]>();
  let systemStopReason: VectorizationStopReason | undefined = vectorizeResult.stopReason;
  let systemStopStats: {
    scope: string;
    phase: 'embedding' | 'persist';
    total: number;
    succeeded: number;
    failed: number;
    notProcessed: number;
    partialCommitted: number;
  } | undefined;
  const partialCommittedIds = new Set<string>();
  if (systemStopReason) {
    const notProcessed = vectorizeResult.notProcessed ?? 0;
    systemStopStats = {
      scope,
      phase: vectorizeResult.stopReason?.phase ?? 'embedding',
      total: entries.length,
      succeeded: vectorizeResult.ok.size,
      failed: vectorizeResult.failed ?? Math.max(0, vectorizeResult.errors.length - notProcessed),
      notProcessed,
      partialCommitted: 0,
    };
  }
  // R1（REQ-20261009-001，用户拍板 Q1）：**文件级完成判定，不做全批连坐**——
  // 系统性向量故障时也只把「存在未成功 chunk」的文件算未完成，其余文件照常提交
  // （原实现在此把全批塞进 failedRecords，导致已成功的文件也被回滚删除）。
  // 零完成（activeFileRecords 为空）仍走下方既有失败分支，不会把"全失败"当成功。
  for (const rec of fileRecords) {
    if (vector && rec.entries.some((entry) => !vectorizeResult.ok.has(entry.path))) {
      failedRecords.add(rec);
    }
  }
  noteCancel(); // D2：取消不再丢弃已写入的向量
  // FIX-4（REQ-20261130-001）：**不再单独写"自定义标签向量"**。
  // 原实现为每个 `--tags` 各写一条内容向量（text = 文件原文，tag 不同 → docId 不同）。
  // 数组化后一份内容只有一条向量：标签随主内容向量写入（见 chunk 条目的 `tags` 字段），
  // 因此这里整段移除，memoryIds 即该文件的 chunk docId 列表。

  const allKnownVectorIds = new Set<string>();
  for (const [groupPath, groupData] of Object.entries(relationsCache0.groups)) {
    for (const relation of groupData.hot_relations) {
      for (const id of relationMemoryIds(relation)) allKnownVectorIds.add(id);
    }
  }
  // 同批次不同文件可能因内容/标签完全相同而共享确定性 docId；失败文件回滚时，
  // 不能把仍被本批次成功文件使用的新 ID 一并删掉。
  for (const rec of fileRecords) {
    if (failedRecords.has(rec)) continue;
    for (const entry of rec.entries) {
      const id = vectorizeResult.ok.get(entry.path);
      if (id) allKnownVectorIds.add(id);
    }
  }

  // 回滚本批次内未完成向量化的文件：只删除本次新写入且不属于其他已有/成功文件的 ID。
  for (const rec of failedRecords) {
    const oldIds = new Set(relationMemoryIds(rec.previousRelation));
    const newIds = rec.entries
      .map((entry) => vectorizeResult.ok.get(entry.path))
      .filter((id): id is string => !!id);
    const rollbackIds = newIds.filter((id) => !oldIds.has(id) && !allKnownVectorIds.has(id));
    restoreLocalKb(scope, rec.groupPath, rec.relation, rec.previousLocalText);
    for (const id of await deleteVectorIds(scope, rollbackIds, `回滚文档 ${rec.rel} 的新向量`, false, vectorCleanupErrors)) {
      partialCommittedIds.add(id);
    }
  }

  // 向量化失败的文件已恢复旧 local KB，且其旧 FTS ID 未被清理；恢复原完成标记。
  // 活跃文件仍保持 incomplete，直到 Phase 4 持久化本次最终 dense/FTS 状态。
  let ftsStatusRestored = false;
  const restoredGroups = new Set<string>();
  for (const rec of failedRecords) {
    const previous = rec.previousRelation;
    if (!previous?.ftsIds?.length) continue;
    const relation = relationsCache0.groups[rec.groupPath]?.hot_relations.find((item) => item.text === rec.relation);
    if (!relation) continue;
    if (previous.ftsIndexComplete === undefined) delete relation.ftsIndexComplete;
    else relation.ftsIndexComplete = previous.ftsIndexComplete;
    ftsStatusRestored = true;
    restoredGroups.add(rec.groupPath);
  }
  // 批次 2：中断安全回写改分片——只写被触达的组（旧布局则保持旧写整文件的回退语义）
  if (ftsStatusRestored) persistTouchedGroups(scope, relationsCache0, restoredGroups);

  // R1（REQ-20261009-001）：系统性停止**不再抛错回滚全批**——已完成（文件级）的部分
  // 继续走 Phase 3/4/5 提交并对外可用，未完成清单随结果返回（CLI 退出码 0 + 警告、
  // Web 任务 partial，与 Q2「CLI/Web 同口径」一致）。
  // 停止信息保留在结果里（stopReason + stats.files），供两端展示与"只重试未完成"使用。
  let stopReport: { kind: string; code: string; phase: 'embedding' | 'persist'; reason: string } | undefined;
  if (systemStopReason) {
    const stats = systemStopStats ?? {
      scope,
      phase: 'embedding' as const,
      total: entries.length,
      succeeded: vectorizeResult.ok.size,
      failed: vectorizeResult.failed ?? Math.max(0, vectorizeResult.errors.length - (vectorizeResult.notProcessed ?? 0)),
      notProcessed: vectorizeResult.notProcessed ?? 0,
      partialCommitted: 0,
    };
    stats.partialCommitted = partialCommittedIds.size;
    stopReport = {
      kind: systemStopReason.kind,
      code: systemStopReason.code,
      phase: stats.phase,
      reason: systemStopReason.reason,
    };
  }

  const activeFileRecords = fileRecords.filter((rec) => !failedRecords.has(rec));
  if (vector && activeFileRecords.length === 0) {
    const failureDetails = [...vectorizeResult.errors, ...tagErrors]
      .slice(0, 5)
      .map((item) => `${item.path}: ${item.error}`)
      .join('；');
    // 文案必须给两条出路（否则用户只能去猜）：修 embedding，或 --no-vector 走 FTS-only。
    // 后者不是降级妥协 —— 正文/全文索引照常写入，只是没有 dense 向量，
    // 修好 embedding 后 `ki restore --rebuild-vector` 可原样补齐。
    // ★ code 让调用方能区分「向量不可用」与「数据源/参数坏了」：定时同步据此把本次
    //   记为 skipped 而不是 failed（否则连续失败计数会被 embedding 故障污染），
    //   前端也能给出「向量不可用」而不是笼统的同步失败。
    const unavailable = new Error(
      `本次导入的 ${fileRecords.length} 个文件均未完成向量化；旧文档已保留，请修复 embedding 后重试`
      + '；或加 --no-vector 以 FTS-only 模式继续（不生成 dense 向量，正文仍可全文检索，'
      + `之后可用 ki restore ${args.scope} --rebuild-vector 补齐）` +
      (failureDetails ? `。失败详情：${failureDetails}` : ''),
    ) as Error & { code?: string };
    unavailable.code = 'VECTOR_UNAVAILABLE';
    throw unavailable;
  }
  const activeEntries = activeFileRecords.flatMap((rec) => rec.entries);
  const activeEntryPaths = new Set(activeEntries.map((entry) => entry.path));
  const activeMergedMap = new Map(
    [...vectorizeResult.ok].filter(([entryPath]) => activeEntryPaths.has(entryPath)),
  );

  // --no-vector 不再意味着“只写 KB”：清洗后的 chunk 写入独立 FTS-only
  // Collection。FTS ID 与 hybrid memoryId 分离，避免给 no-vector 文档伪造 dense 向量。
  const fullTextErrors: { path: string; error: string }[] = [];
  let fullTextIndexed = 0;
  const fullTextIdsByKey = new Map<string, string[]>();
  const fullTextLocatorsByKey = new Map<string, FtsLocator[]>();
  const fullTextCompleteByKey = new Map<string, boolean>();
  /**
   * 写独立 FTS-only Collection 并回填 `fullText*` 映射（供 Phase 4 落盘 ftsIds/ftsLocators/ftsIndexComplete）。
   *
   * 抽成共享函数有两个调用方：`--no-vector` 整批（`!vector`）与 `fts-only` 阶段事件文档
   * （守卫循环里按文档调用，`vector=true` 也只补 FTS、不写 dense）。两者口径必须一致 ——
   * 分叉会让「同一文档两种索引形态」里的 FTS ID / locator 漂移。
   */
  const writeFtsOnlyRecords = async (records: typeof activeFileRecords): Promise<void> => {
    if (records.length === 0) return;
    // 先按未完成处理；FTS 批次失败、或只写入了部分 entries 时不能沿用旧成功状态。
    // 对覆盖已有 Relation 的情况，先原子持久化 false：进程若在 FTS 写入后、Phase 4 前中断，
    // 页面也不会继续把可能已部分覆盖的旧索引显示为完整。新 Relation 尚未登记，无需预写。
    // 批次 2：persistedCache 改双轨读（新布局=分片聚合，旧布局=旧文件）；
    // 预写改分片单组写（persistTouchedGroups）。
    const persistedCache = loadCacheShape(scope) as unknown as RelationsCache;
    let completionInvalidated = false;
    const invalidatedGroups = new Set<string>();
    for (const rec of records) {
      fullTextCompleteByKey.set(`${rec.groupPath}\u0000${rec.relation}`, false);
      const cached = persistedCache.groups[rec.groupPath]?.hot_relations.find((item) => item.text === rec.relation);
      if (cached) {
        cached.ftsIndexComplete = false;
        completionInvalidated = true;
        invalidatedGroups.add(rec.groupPath);
      }
      const inMemory = relationsCache.groups[rec.groupPath]?.hot_relations.find((item) => item.text === rec.relation);
      if (inMemory) inMemory.ftsIndexComplete = false;
    }
    if (completionInvalidated) persistTouchedGroups(scope, persistedCache, invalidatedGroups);
    // FIX-4：一条 chunk 一条 FTS 文档，自定义标签存数组
    const ftsEntries = records.flatMap((rec) => rec.entries.map((entry) => ({
      text: entry.text, scope, group: rec.groupPath, relation: rec.relation, tags: customTags,
    })));
    try {
      const ftsResult = await ftsBulkStore(ftsEntries);
      const storedIds = new Set(ftsResult.ids);
      fullTextIndexed += ftsResult.ids.length;
      for (const rec of records) {
        const chunkRanges = buildChunkLineRanges(
          // local KB 保存的就是这份未清洗原文；这里读取 source 文件，避免把清洗文本误当原文。
          fs.readFileSync(sourceIsFile ? sourceDir : path.resolve(sourceDir, rec.rel), 'utf-8'),
          rec.chunks,
        );
        const expectedEntries = rec.entries.map((entry, entryIndex) => ({
          entryIndex,
          entry,
          fts: { text: entry.text, scope, group: rec.groupPath, relation: rec.relation, tags: customTags },
        }));
        const expected = expectedEntries.map(({ fts }) => getFtsDocId(fts));
        const newIds = expected.filter((id) => storedIds.has(id));
        const oldIds = rec.previousRelation?.ftsIds ?? [];
        let complete = newIds.length === expected.length;
        let trackedIds = complete ? [...newIds] : [...oldIds, ...newIds];
        const newLocators: FtsLocator[] = expectedEntries.flatMap(({ entryIndex }, index) => {
          const range = chunkRanges.get(rec.chunks[entryIndex].index);
          if (!range) return [];
          const id = expected[index];
          return [{ ftsId: id, sourcePath: rec.rel, chunkIndex: rec.chunks[entryIndex].index, ...range }];
        }).filter((locator) => storedIds.has(locator.ftsId));
        const oldLocators = rec.previousRelation?.ftsLocators ?? [];
        if (complete) {
          const staleIds = oldIds.filter((id) => !newIds.includes(id));
          if (staleIds.length > 0) {
            try {
              const deleted = await ftsDeleteByIds({ scope, ids: staleIds });
              if (deleted.failed > 0) {
                complete = false;
                trackedIds = [...newIds, ...deleted.failedIds];
                fullTextErrors.push({ path: rec.rel, error: `旧全文索引清理失败 ${deleted.failed} 条` });
              }
            } catch (err) {
              complete = false;
              trackedIds = [...newIds, ...staleIds];
              fullTextErrors.push({ path: rec.rel, error: `旧全文索引清理失败：${(err as Error).message}` });
            }
          }
        }
        if (newIds.length !== expected.length) {
          fullTextErrors.push({ path: rec.rel, error: `全文索引部分写入成功（${newIds.length}/${expected.length}）` });
        }
        fullTextCompleteByKey.set(`${rec.groupPath}\u0000${rec.relation}`, complete);
        const trackedIdSet = new Set(trackedIds);
        fullTextIdsByKey.set(`${rec.groupPath}\u0000${rec.relation}`, [...trackedIdSet]);
        const locatorMap = new Map<string, FtsLocator>();
        for (const locator of [...oldLocators, ...newLocators]) {
          if (trackedIdSet.has(locator.ftsId)) locatorMap.set(locator.ftsId, locator);
        }
        fullTextLocatorsByKey.set(`${rec.groupPath}\u0000${rec.relation}`, [...locatorMap.values()]);
      }
      if (ftsResult.failed > 0 && fullTextErrors.length === 0) {
        fullTextErrors.push({ path: '<batch>', error: `全文索引写入失败 ${ftsResult.failed} 条` });
      }
    } catch (err) {
      fullTextErrors.push({ path: '<fts>', error: `全文索引写入失败：${(err as Error).message}` });
    }
  };
  if (!vector && activeFileRecords.length > 0) {
    await writeFtsOnlyRecords(activeFileRecords);
  }
  // 关系/路径辅助向量也先写新值，再进入旧向量清理；若某个 relation 的新辅助向量
  // 写失败，则保留该 relation 的旧辅助向量，避免先删后写造成导航索引空洞。
  noteCancel(); // D2：取消不再丢弃已写入的向量
  // FIX-4（REQ-20261130-001）：`ki-relation` / `ki-path` 辅助向量已取消。
  // 原实现为每个 chunk 写一条关系名向量、为每个 Group 写一条路径向量，供
  // `path-search.ts` 做语义兜底；路径与关系名匹配已改为本地二元组匹配
  // （`path-match.ts`），这两类向量既不再写入也不再读取。

  if (vector && activeFileRecords.length > 0) {
    // 正文、标签和路径辅助向量均收束后，再清理旧 FTS-only 索引。
    for (const rec of activeFileRecords) {
      const oldIds = rec.previousRelation?.ftsIds ?? [];
      const oldLocators = rec.previousRelation?.ftsLocators ?? [];
      if (oldIds.length === 0) continue;
      try {
        const deleted = await ftsDeleteByIds({ scope, ids: oldIds });
        if (deleted.failed > 0) {
          const remainingIds = deleted.failedIds.length > 0 ? deleted.failedIds : oldIds;
          fullTextIdsByKey.set(`${rec.groupPath}\u0000${rec.relation}`, remainingIds);
          fullTextLocatorsByKey.set(`${rec.groupPath}\u0000${rec.relation}`, oldLocators.filter((locator) => remainingIds.includes(locator.ftsId)));
          fullTextErrors.push({ path: rec.rel, error: `切换到向量模式时旧全文索引清理失败 ${deleted.failed} 条` });
        } else {
          fullTextIdsByKey.set(`${rec.groupPath}\u0000${rec.relation}`, []);
          fullTextLocatorsByKey.set(`${rec.groupPath}\u0000${rec.relation}`, []);
        }
      } catch (err) {
        fullTextIdsByKey.set(`${rec.groupPath}\u0000${rec.relation}`, oldIds);
        fullTextLocatorsByKey.set(`${rec.groupPath}\u0000${rec.relation}`, oldLocators);
        fullTextErrors.push({ path: rec.rel, error: `切换到向量模式时旧全文索引清理失败：${(err as Error).message}` });
      }
    }
  }

  // 仅清理受影响 relation 的旧内容/标签/路径向量；FTS-only 覆盖只在新 FTS 完整后
  // 执行 dense 清理。被其他 relation 共享的确定性 docId 不删除。
  const denseIdsAfterCleanup = new Map<string, string[]>();
  for (const rec of activeFileRecords) {
    denseIdsAfterCleanup.set(`${rec.groupPath}\u0000${rec.relation}`, relationMemoryIds(rec.previousRelation));
  }
  {
    const cleanupRecords = activeFileRecords.filter((rec) =>
      vector || fullTextCompleteByKey.get(`${rec.groupPath}\u0000${rec.relation}`) === true,
    );
    const targetKeys = new Set(cleanupRecords.map((rec) => `${rec.groupPath}\u0000${rec.relation}`));
    const protectedVectorIds = new Set<string>();
    for (const [groupPath, groupData] of Object.entries(relationsCache0.groups)) {
      for (const relation of groupData.hot_relations) {
        const key = `${groupPath}\u0000${relation.text}`;
        if (targetKeys.has(key)) continue;
        for (const id of relationMemoryIds(relation)) protectedVectorIds.add(id);
      }
    }

    const staleIds = new Set<string>();
    for (const rec of cleanupRecords) {
      const oldIds = relationMemoryIds(rec.previousRelation);
      const newIds = vector
        ? new Set(rec.entries
            .map((entry) => activeMergedMap.get(entry.path))
            .filter((id): id is string => !!id))
        : new Set<string>();
      for (const id of oldIds) {
        if (!newIds.has(id) && !protectedVectorIds.has(id)) staleIds.add(id);
      }

    }
    // 旧向量清理是收尾动作：若底层只部分删除，仍要把新 relation/local KB
    // 一起落盘，避免出现“KB 已更新但 cache 仍指向旧 memoryIds”的更大不一致；
    // 未删除的旧 ID 会通过 errors 显式反馈，后续可重试清理。
    const failedVectorIds = new Set(await deleteVectorIds(scope, staleIds, '清理受影响文档旧向量', false, vectorCleanupErrors));
    if (!vector) {
      for (const rec of cleanupRecords) {
        const key = `${rec.groupPath}\u0000${rec.relation}`;
        const oldIds = relationMemoryIds(rec.previousRelation);
        // 仅保留未删除且不再被其他 relation 引用的 ID；共享 ID 从当前 relation 脱挂，
        // 但由其实际所有者继续追踪。FTS 不完整的文档不进入 cleanupRecords，保留全部旧 ID。
        denseIdsAfterCleanup.set(key, oldIds.filter((id) => failedVectorIds.has(id) && !protectedVectorIds.has(id)));
      }
    }
  }

  // 取消请求在向量化批次完成后生效（D2：只记标记，仍走提交——元数据写入是毫秒级，
  // 跳过它才是真正的数据不一致来源）。
  noteCancel();

  // ── Phase 3/4：Group 树 + relation-cache（串行，KB 写入近实时无并行损失）──
  noteCancel();
  args.onProgress?.({ phase: 'persist', done: 0, total: 1 });
  // groups 初始集：缺省 group 时为空（由 phase3EnsureGroups 从 entries 反推），显式 group 时含该根
  const ctx: ImportContext = {
    scope,
    sourceDir,
    group,
    entries: activeEntries,
    memoryMap,
    groups: new Set<string>(group ? [group] : []),
  };
  logPhaseStart(3, TOTAL, '构建 Group 树 ...');
  phase3EnsureGroups(ctx, groupIndex);
  logPhaseDone(3, TOTAL, `Group 树构建完成，涉及 ${ctx.groups.size} 个 Group`);

  logPhaseStart(4, TOTAL, `写入元数据（${ctx.entries.length} 条 relations）...`);
  phase4WriteRelations(ctx, relationsCache, args.isDatasourceDocument !== false, stampPlan);
  /**
   * 分类与可见性指定必须先于索引落盘（与内容同批），否则守卫按落盘后的实际档位判时
   * 读到的仍是 full（`resolveVisibilityOfRelation` 读的是落盘状态）。
   */
  for (const rec of activeFileRecords) {
    const rel = relationsCache.groups[rec.groupPath]?.hot_relations.find((item) => item.text === rec.relation);
    if (!rel) continue;
    /**
     * 上传通道的分类（2026-11-16）：与内容**同批落盘**（紧跟其后的元数据提交窗口），
     * 不做"先写内容、事后再分类"——那会留下「内容已是新的、分类还是旧的」中间态。
     */
    if (rec.lifecyclePlan) {
      applyLifecyclePlan(rel, rec.lifecyclePlan);
      lifecycleAppliedCount++;
      // 本次改分类退出事件上下文（转 wiki/temp 等）时清残留 override，避免非事件文档永久 hidden；
      // 参考文档上传不传 lifecycle（无 lifecyclePlan）不触发；本次显式 visibilityOverride 下一行仍会写入
      if ((rel.lifecycle !== 'event' || !rel.eventId) && rel.blockedAt === undefined) {
        delete rel.visibilityOverride;
      }
    }
    /**
     * 可见性指定（REQ-20261207-001）：与分类**同一批**落盘。
     *
     * ★ 必须在这里（而不是更晚）：本函数之后就是 hidden 守卫，它按落盘后的
     *   `resolveVisibilityOfRelation` 决定摘不摘索引。晚一步写，守卫就判成 full，
     *   刚写入的 dense/FTS 不会被摘 —— 用户设的「不可检索」形同虚设。
     * ★ 未传 = 保持原值（覆盖场景沿用旧指定，与 lifecycle 同口径）。
     */
    if (args.isDatasourceDocument === false && args.visibilityOverride !== undefined) {
      rel.visibilityOverride = args.visibilityOverride;
    }
  }
  /**
   * 阶段为 `fts-only` 的文档（向量模式下）：只写独立 FTS-only Collection、不保留 dense。
   * 与 `sync-relation` 同口径（那份守卫只让 full 写 dense）—— 必须写在元数据提交窗口**之前**，
   * 否则刚回填的 ftsIds 随分片落盘，而 FTS 集合里还没有对应条目，检索全空。
   */
  const ftsOnlyKeys = new Set<string>();
  const ftsOnlyRecords: typeof activeFileRecords = [];
  if (vector) {
    for (const rec of activeFileRecords) {
      const rel = relationsCache.groups[rec.groupPath]?.hot_relations.find((item) => item.text === rec.relation);
      if (!rel) continue;
      if (rel.lifecycle !== 'event' && rel.visibilityOverride === undefined) continue;
      if (resolveVisibilityOfRelation(scope, rel).mode !== 'fts-only') continue;
      ftsOnlyKeys.add(`${rec.groupPath}\u0000${rec.relation}`);
      ftsOnlyRecords.push(rec);
    }
    if (ftsOnlyRecords.length > 0) await writeFtsOnlyRecords(ftsOnlyRecords);
  }
  for (const rec of activeFileRecords) {
    const rel = relationsCache.groups[rec.groupPath]?.hot_relations.find((item) => item.text === rec.relation);
    if (!rel) continue;
    const key = `${rec.groupPath}\u0000${rec.relation}`;
    const ftsIds = fullTextIdsByKey.get(key);
    const ftsLocators = fullTextLocatorsByKey.get(key);
    if (ftsIds) rel.ftsIds = ftsIds;
    if (ftsLocators) rel.ftsLocators = ftsLocators;
    if (vector) {
      if (ftsOnlyKeys.has(key)) {
        // fts-only 文档的完整度来自本次 FTS-only 写入（不是「向量模式下 fts 陈旧」）
        rel.ftsIndexComplete = fullTextCompleteByKey.get(key) === true;
      } else if (rel.ftsIds?.length) rel.ftsIndexComplete = false;
      else delete rel.ftsIndexComplete;
    } else {
      rel.ftsIndexComplete = fullTextCompleteByKey.get(key) ?? false;
    }
    if (!vector) {
      const remainingDenseIds = denseIdsAfterCleanup.get(key) ?? [];
      rel.memoryIds = remainingDenseIds;
      if (remainingDenseIds.length > 0) rel.memoryId = remainingDenseIds[0];
      else delete rel.memoryId;
    }
  }
  // 方案 D 回填：按文件聚合全部 chunk memoryId → 写入文件级 relation 的 memoryIds 多值；
  // 自定义 tag 无论是否向量化都持久化到 relation.tags（与 sync-relation 一致，供后续重建恢复）
  const mergedMap = activeMergedMap;
  // `args.tags !== undefined` 覆盖「显式传空串 = 清空 tag」这条路径（R9）
  if (mergedMap.size > 0 || customTags.length > 0 || args.tags !== undefined) {
    for (const rec of activeFileRecords) {
      // 该文件全部 chunk 的 memoryId（按 sourcePath 文件#N 匹配）
      const ids = rec.entries
        .map((e) => mergedMap.get(e.path))
        .filter((id): id is string => !!id);
      const groupData = relationsCache.groups[rec.groupPath];
      const rel = groupData?.hot_relations.find((r) => r.text === rec.relation);
      if (rel) {
        // FIX-4：一份内容一条向量（标签在 tags 数组里），memoryIds 即该文件的 chunk docId 列表
        if (ids.length > 0) {
          rel.memoryIds = ids;
          rel.memoryId = ids[0]; // 兼容单值消费方
        }
        /**
         * 持久化自定义 tag 到 KB 层（relation.tags），供 rebuild-vector/restore 恢复 tag 向量。
         * REQ-20261116-006（R9）：只有**显式指定** `--tags` 才改 tag ——
         * `args.tags === undefined` 表示本次不管 tag（保留用户手工加的），
         * `args.tags === ''`（显式传空串）表示清空。
         */
        if (customTags.length > 0) rel.tags = customTags;
        else if (args.tags !== undefined) rel.tags = undefined;
      }
    }
  }
  // S-01（REQ-20261009-003）：**元数据提交窗口**——只在真实落盘这几行挡同 scope 的读任务；
  // 向量化长尾（Phase 2）与 Group 树构建（Phase 3）不挡读。目的：读不再等整段导入，
  // 同时避免"列表里在、点开 404"这类跨文件中间态（选项 b）。
  // S-04 I2（REQ-20261009-003）：Phase 5 的 source 块同属元数据，提前进窗原子写——
  // 否则它是"窗口外的第三处写"，并发读可看到半新半旧（group-index 与分片不同步）。
  const source: GroupIndexSource = { dir: sourceDir, chunkSize, chunkOverlap };
  await getSharedOperationCoordinator().runMetadataCommit(scope, () => {
    writeJson(groupIndexPath, groupIndex as unknown as Record<string, unknown>);
    // 批次 2（W1）：元数据落盘改 per-Group 分片——旧布局先惰性迁移，再批写全量组
    //（内存 relationsCache 为全量聚合，批写保证分片与内存一致）。批内共享一次 bump + 一次失效。
    migrateLegacyRelationsCache(scope);
    persistTouchedGroups(scope, relationsCache, new Set(Object.keys(relationsCache.groups)));
    // Q-C（2026-10-21）：数据源同步不写 source 块——该块只由一次性 `ki import` 维护，
    // 否则 wiki 写回会持续指向用户源目录（数据源把目录从"一次性"变成"长期"）。
    if (args.writeSourceBlock !== false) setSource(scope, source);
  });
  args.onProgress?.({ phase: 'persist', done: 1, total: 1 });
  logPhaseDone(4, TOTAL, '元数据写入完成');

  /**
   * 阶段可见性（S-03，2026-11-16 接入导入链路）：`event` 分类的文档受事件当前阶段控制，
   * `hidden` 阶段必须**不可检索**。导入内核此前完全不认可见性 —— 上传一篇绑到 hidden
   * 阶段事件的文章，它会照常写进 dense/FTS，事件阶段语义被静默推翻且没有任何测试会红。
   *
   * 顺序：必须在上面的元数据提交窗口之后 —— `applyVisibility` 按 ID 摘除索引，
   * 而这些 ID（memoryIds/ftsIds）正是随这次提交才落盘的。
   * 只处理 `event` 文档：其余分类恒为 full，跳过（`resolveVisibilityOfRelation` 亦如此判定）。
   */
  for (const rec of activeFileRecords) {
    const rel = relationsCache.groups[rec.groupPath]?.hot_relations.find((item) => item.text === rec.relation);
    if (!rel) continue;
    /**
     * ★ 判据必须是**落盘后的实际分类**，不能是"本次入参有没有传 event"。
     * 若只看入参，`keep` 路径（重复上传同一篇、这次不带分类）会整段跳过 —— 而上面的
     * Phase 4 已经把内容重新写进 dense/FTS，于是「排查中（hidden）」的文档被一次普通
     * 覆盖悄悄索引回来，阶段语义被静默推翻。这正是 `sync-relation` 里那条
     * 「hidden 文档不能被任何写入路径重新索引回去」的镜像，两处判据必须同构。
     *
     * ★ 2026-12-08 放宽（REQ-20261207-001）：上传的**参考文档**不是事件成员
     *   （`lifecycle` 仍是 wiki），靠 `visibilityOverride` 表达「不可检索」。
     *   只判 `'event'` 会让这类文档在导入后带着刚写好的 dense 索引直接可被召回 ——
     *   与需求完全相反且没有任何报错。因此门改为「事件文档 **或** 带可见性指定」。
     */
    if (rel.lifecycle !== 'event' && rel.visibilityOverride === undefined) continue;
    const visibility = resolveVisibilityOfRelation(scope, rel);
    if (visibility.mode !== 'hidden' && visibility.mode !== 'fts-only') continue;
    const key = `${rec.groupPath}\u0000${rec.relation}`;
    /**
     * `fts-only` 阶段（向量模式）：上文（Phase 4 前）已把该文档写入独立 FTS-only Collection；
     * 这里只摘 dense —— 不摘的话 `ki_search`（hybrid，语义路）仍能召回，阶段语义被静默推翻。
     * 口径与既有 hidden 守卫一致（显式 `from: 'full'`，刚写完的索引就是 full）。
     */
    if (visibility.mode === 'fts-only') {
      if (ftsOnlyKeys.has(key) && fullTextCompleteByKey.get(key) !== true) {
        // FTS 未完整写入：与 sync-relation 同口径保留 dense 兜底，但必须显式报错（不静默成功）
        lifecycleErrors.push({
          path: rec.rel,
          error: '阶段为 fts-only，但全文索引未完整写入，已保留 dense 索引兜底（该文档仍可被语义召回）',
        });
        continue;
      }
      if (!ftsOnlyKeys.has(key)) continue;
    }
    try {
      /**
       * ★ `from` 必须显式传 `'full'`：`applyVisibility` 缺省时按**当前语义**现算旧档位，
       * 而分类刚在 Phase 4 落盘，此刻语义上已经是 hidden / fts-only ⇒ 计划退化成
       * 「hidden → hidden」「fts-only → fts-only」的空操作，索引一条都不会摘（真机实测：
       * 接口回显 hidden、全文检索照常命中）。刚写完的索引就是 full，这是事实而不是推断 ——
       * 与 `sync-relation` 覆盖写同一口径。
       */
      const applied = await applyVisibility({
        scope,
        group: rec.groupPath,
        relation: rec.relation,
        to: visibility.mode,
        from: 'full',
      });
      if (visibility.mode === 'hidden') lifecycleHidden.push({ group: rec.groupPath, relation: rec.relation });
      if (applied.failed.length > 0) {
        lifecycleErrors.push({
          path: rec.rel,
          error: `阶段为 ${visibility.mode}，索引摘除未全部成功（${applied.failed.join('/')}），该文档可能仍可被${visibility.mode === 'hidden' ? '' : '语义'}检索`,
        });
      }
    } catch (err) {
      lifecycleErrors.push({
        path: rec.rel,
        error: `阶段为 ${visibility.mode}，索引摘除失败：${(err as Error).message}`,
      });
    }
  }
  const kbResult = ctx;

  // Phase 5: 记录 source（含切分参数持久化 H-18；不再依赖 git commit——增量由幂等追加承载）
  // ★ S-04 I2：实际写入已提前到 Phase 4 的「元数据提交窗口」内（见上），此处仅保留阶段日志。
  logPhaseStart(5, TOTAL, '记录 source ...');
  logPhaseDone(5, TOTAL, args.writeSourceBlock === false
    ? 'source 块已跳过（数据源同步不写 group-index.source）'
    : `source 已记录（dir=${sourceDir}）`);

  const importErrors = [...vectorizeResult.errors, ...tagErrors, ...vectorCleanupErrors, ...fullTextErrors, ...lifecycleErrors];
  // ★ created 在扫描阶段记录，后续向量化/元数据提交失败的文件并不会真正落库 ——
  //   必须剔除，否则失败会被报成「新增」。排序与待删候选同口径（group/relation 升序）。
  const failedKeys = new Set([...failedRecords].map((rec) => `${rec.groupPath}\u0000${rec.relation}`));
  const createdItems = [...createdMap.entries()]
    .filter(([key]) => !failedKeys.has(key))
    .map(([, item]) => item)
    .sort((a, b) => `${a.group}/${a.relation}`.localeCompare(`${b.group}/${b.relation}`));
  // 变更清单同口径剔除：失败的文件没有落库（旧内容仍在），不能报成「已变更」
  const modifiedItems = [...modifiedMap.entries()]
    .filter(([key]) => !failedKeys.has(key))
    .map(([, item]) => item)
    .sort((a, b) => `${a.group}/${a.relation}`.localeCompare(`${b.group}/${b.relation}`));

  logSummary(`直导完成：files=${files.length}  chunks=${entries.length}  vectorized=${mergedMap.size}  fulltext=${fullTextIndexed}  skipped=${skipped.length + failedRecords.size}  unchanged=${unchangedFileCount}  errors=${importErrors.length}  assets=${assetCopied.size}${vector ? '' : '  [FTS-only:不写dense]'}${assetsEnabled ? '' : '  [附件收集已关闭]'}`);

  // REQ-02 生命周期②：成功导入清除中断标记 + 释放导入锁（N4）
  releaseImportLock(scope);
  lockAcquired = false;
  if (onInterrupt) {
    process.removeListener('SIGINT', onInterrupt);
    process.removeListener('SIGTERM', onInterrupt);
  }

  // R1：未完成清单（文件级）——逐文件给出路径/组/relation 与原因，供 CLI 打印与
  // Web「重试未完成 N 篇」使用。已完成的文件不出现在此清单（守 #1/#4）。
  const vectorErrorByPath = new Map<string, string>();
  for (const item of vectorizeResult.errors) {
    if (item?.path && !vectorErrorByPath.has(item.path)) vectorErrorByPath.set(item.path, item.error);
  }
  const incompleteList = [...failedRecords].map((rec) => {
    const detail = rec.entries.map((entry) => vectorErrorByPath.get(entry.path)).find((value) => !!value);
    return {
      path: rec.rel,
      group: rec.groupPath,
      relation: rec.relation,
      reason: detail
        ?? (stopReport ? `向量化终止（${stopReport.kind}/${stopReport.code}）：${stopReport.reason}` : '存在未完成的 chunk'),
    };
  }).sort((a, b) => (a.path + a.relation).localeCompare(b.path + b.relation));

  // R2（REQ-20261009-001）：维护 scope 级「未完成清单」——部分成功则覆盖写入
  // （供 CLI `--retry-incomplete` / Web「重试未完成」跨会话使用），全量成功则删除。
  const retryParams = {
    group: group || undefined,
    chunkSize: source.chunkSize,
    chunkOverlap: source.chunkOverlap,
    vector,
    tags: args.tags,
    conflictMode: args.conflictMode,
    conflictSuffix: args.conflictSuffix,
  };
  // P1/P2（review）：清单是 scope 级单文件——覆盖/清除前先比对来源目录，跨源时先把旧清单
  // 备份为 `.ki-import-incomplete.prev.json` 并告警（不静默抹掉上一批的未完成项）；
  // 写入失败必须告警（否则用户以为还能 --retry-incomplete，实际没有清单）。
  const previousRetryStatus = readImportIncompleteStatus(scope);
  const previousRecord = previousRetryStatus.record;
  const crossSource = Boolean(previousRecord && previousRecord.sourceDir !== sourceDir);
  if (failedRecords.size > 0) {
    if (crossSource) {
      const prevPath = backupImportIncomplete(scope);
      logWarn(
        `上一批未完成清单来自另一源目录（${previousRecord!.sourceDir}，${previousRecord!.items.length} 项）：`
        + `已备份为 ${prevPath ?? '备份失败（已被本次覆盖）'}；如需先处理旧批次：ki import --source ${previousRecord!.sourceDir} --retry-incomplete`,
      );
    }
    const written = writeImportIncomplete(scope, {
      version: 1,
      scope,
      createdAt: new Date().toISOString(),
      sourceDir,
      params: retryParams,
      items: incompleteList,
      ...(stopReport ? { stopReason: stopReport } : {}),
      ...(cancelRequested ? { cancelled: true } : {}),
      // 归属任务（2026-10-13）：任务中心据此校验"这份清单是否属于该任务"
      ...(args.jobId ? { taskId: args.jobId } : {}),
    });
    if (!written) {
      logWarn('未完成清单未能落盘：本次未完成文件将无法通过 --retry-incomplete 找回，请检查 scope 目录权限与磁盘空间');
    }
  } else if (crossSource) {
    const prevPath = backupImportIncomplete(scope);
    logWarn(
      `本批全部成功，但上一批未完成清单来自另一源目录（${previousRecord!.sourceDir}，${previousRecord!.items.length} 项）：`
      + `已保留为 ${prevPath ?? '备份失败（主清单未清除）'}，未随本批结果一并丢弃`,
    );
  } else {
    clearImportIncomplete(scope);
  }

  // S-02 / R4（REQ-20261009-003）：元数据已提交 = **「可用」此刻成立**；索引整理**异步入队**，
  // 不在此等待（"可用"不得被整理推迟 = 护栏 2）。仅当本批确实写了 dense 向量时入队：
  // 全量 unchanged / 跳过 / FTS-only 的导入没有新增 dense 数据，整理是空转。
  // 是否等待由调用方决定（CLI 等；HTTP job 保持 open）。
  const indexMaintenance = (vector && mergedMap.size > 0)
    ? scheduleIndexMaintenance(scope, { reason: 'import' })
    : { accepted: false, merged: false };

  // 导入的可选 wiki 写回（wikiSync 未配置/关闭 → null，既有导入零变化）。
  // CLI / Web 上传 / 对外上传接口传 true（上传即回写），数据源同步不传。
  // 只写本次「文件级完成」的文档；已存在文件由 writeImportedDocsToWiki 跳过。
  let wikiWriteback: WikiImportWritebackResult | undefined;
  if (args.wikiWriteback === true && activeFileRecords.length > 0) {
    const kbByGroup = new Map<string, Record<string, unknown>>();
    const items = activeFileRecords.map((rec) => {
      let kb = kbByGroup.get(rec.groupPath);
      if (!kb) {
        kb = readLocalKb(scope, rec.groupPath);
        kbByGroup.set(rec.groupPath, kb);
      }
      const raw = kb[rec.relation];
      const content = typeof raw === 'string'
        ? raw
        : ((raw as { moduleInfo?: string; content?: string } | null)?.moduleInfo
          ?? (raw as { content?: string } | null)?.content
          ?? '');
      return {
        group: rec.groupPath,
        relation: rec.relation,
        content,
        sourcePath: sourceIsFile ? sourceDir : path.resolve(sourceDir, rec.rel),
      };
    });
    try {
      const written = writeImportedDocsToWiki(scope, items);
      if (written) {
        wikiWriteback = written;
        logInfo(`wiki 同步：写入 ${written.written} 篇，跳过 ${written.skipped} 篇（已存在/源在 wiki 内），失败 ${written.failed.length} 篇`);
        if (written.failed.length > 0) {
          const detail = written.failed.slice(0, 5)
            .map((item) => `${item.group}/${item.relation}: ${item.reason}`)
            .join('；');
          logWarn(`wiki 同步失败 ${written.failed.length} 篇（不影响导入结果）：${detail}${written.failed.length > 5 ? ' …' : ''}`);
        }
      }
    } catch (err) {
      logWarn(`wiki 同步异常（不影响导入结果）：${(err as Error).message}`);
    }
  }

  // 普通 Wiki 完成后恢复事件、记忆及关联。
  await ensurePackImport();
  // 记忆导入的逐条错误同时并入顶层 errors（客户端/CLI 既看 memoryImport.errors 也能统一看 errors）
  const allErrors = [...importErrors, ...packErrors()];

  return {
    ok: true,
    action: 'import',
    scope,
    stats: {
      total: entries.length,
      vectorized: mergedMap.size,
      errors: allErrors.length,
      // skipped 合并：过大/超限/hook 失败 + relation 冲突（REQ-06：冲突计入 skipped）
      skipped: skipped.length + conflicts.filter((item) => item.action === 'skip').length + failedRecords.size + dupSkipCount,
      vector,
      assets: assetCopied.size,
      conflicts: conflicts.length,
      fullTextIndexed,
      // R1：文件级完成度（CLI/Web 展示「完成 N / 未完成 M」的唯一口径）
      files: {
        total: fileRecords.length,
        // R3：增量跳过的文件数据本就完整在位 —— 计入 completed（否则会破坏 R1 的恒等式）
        completed: fileRecords.length - failedRecords.size + unchangedFileCount,
        incomplete: failedRecords.size,
        // P2（review）：补分母与跳过数，使「扫描 = 完成 + 未完成 + 跳过」可自洽核算
        // REQ-20261019-002：基准换成 scannedBaseCount（白名单后、剔除前）；
        // 跳过数被 scannedBaseCount - fileRecords - unchanged 自动吸收，**不得**再 + dupSkipCount。
        scanned: scannedBaseCount,
        skipped: Math.max(0, scannedBaseCount - fileRecords.length - unchangedFileCount),
        unchanged: unchangedFileCount,
        duplicatesSkipped: dupSkipCount,
      },
    },
    /** R1：部分成功（提交了已完成文件，但仍有未完成文件） */
    partial: failedRecords.size > 0,
    /** R1：未完成文件清单（文件级；已成功文件不在此列） */
    incomplete: incompleteList,
    /** R1：系统性停止原因（若有）——连同 partial 一起用于两端展示 */
    ...(stopReport ? { stopReason: stopReport } : {}),
    /** D2：本次是否收到取消请求（取消与系统停止走同一条提交语义） */
    ...(cancelRequested ? { cancelled: true } : {}),
    /** R2：只重试子集的过滤账目（缺省=处理全部） */
    ...(retryFilter ? { retryFilter } : {}),
    errors: allErrors,
    conflicts,
    duplicatesSkipped: dupSkipDetail,
    duplicatesSkippedTruncated: dupSkipCount > dupSkipDetail.length,
    created: createdItems.slice(0, MAX_CREATED_DETAIL),
    createdTotal: createdItems.length,
    createdTruncated: createdItems.length > MAX_CREATED_DETAIL,
    modified: modifiedItems.slice(0, MAX_MODIFIED_DETAIL),
    modifiedTotal: modifiedItems.length,
    modifiedTruncated: modifiedItems.length > MAX_MODIFIED_DETAIL,
    ...(prune ? { prune } : {}),
    groups: [...kbResult.groups].sort(),
    source,
    /** S-02：只报告"是否入队"，不等整理完成 */
    indexMaintenance: { scheduled: indexMaintenance.accepted, merged: indexMaintenance.merged },
    ...(wikiWriteback ? { wikiWriteback } : {}),
    // 附件告警（2026-12-03）：正文引用了本地图片但源目录无此文件时，复制被跳过。
    // 必须回传——数据源同步靠它把「图没进库」显示成告警，而不是静默成功。
    assetWarnings: assetWarnings.slice(0, MAX_ASSET_WARNINGS),
    assetsMissing: assetsMissingKeys.size,
    ...(memoryImport ? { memoryImport } : {}), ...(eventImport ? { eventImport } : {}),
    // 分类汇总（2026-11-16）：只在显式传了分类时出现，未传时既有消费方零影响
    ...(lifecycleRequested && lifecycleRequestedKind
      ? {
          lifecycle: {
            requested: lifecycleRequestedKind,
            applied: lifecycleAppliedCount,
            lockedSkipped: lifecycleBlocked,
            hidden: lifecycleHidden,
          } satisfies ImportLifecycleSummary,
        }
      : {}),
  };
  } finally {
    if (process.env.KI_DAEMON_OWNER !== '1') await closeFtsEngine(scope);
    // 任意失败（配置/扫描/向量化/元数据写入）都必须释放 import.lock，
    // 否则下一次导入会被误判为“仍有任务运行”。取消路径已提前清锁，
    // 这里通过 lockAcquired 保证幂等；成功路径 releaseImportLock 同样会置 false。
    if (lockAcquired) {
      clearImportLock(scope);
      lockAcquired = false;
    }
    if (onInterrupt) {
      process.removeListener('SIGINT', onInterrupt);
      process.removeListener('SIGTERM', onInterrupt);
    }
  }
}

// ─── Group 树构建 ───────────────────────────────────────

// ensureGroupPathInTree 已提取到 scope.ts 作为公共函数

// ─── relations-cache 操作 ───────────────────────────────

function ensureCacheGroup(cache: RelationsCache, groupPath: string): GroupData {
  if (!cache.groups[groupPath]) {
    cache.groups[groupPath] = {
      hot_relations: [],
      keywords: [],
    };
  }
  return cache.groups[groupPath];
}

function generateNextId(cache: RelationsCache): string {
  let maxNum = 0;
  for (const data of Object.values(cache.groups)) {
    for (const rel of data.hot_relations) {
      const m = rel.id.match(/^rel_(\d+)$/);
      if (m) {
        const n = parseInt(m[1], 10);
        if (n > maxNum) maxNum = n;
      }
    }
  }
  return `rel_${String(maxNum + 1).padStart(3, '0')}`;
}

/**
 * REQ-20261116-006（R1/R2/N4）：数据源同步覆盖已存在文档时，分类与事件绑定**原样保留**。
 *
 * 旧实现（REQ-20261113-004 R4）在这里连删 `lifecycle`/`expiresAt`/`eventId`/`ttlDays`，
 * 理由是防 `isImported=true` + `lifecycle=temp` 的矛盾态被回收站扫描当临时文档删掉。
 * 代价是用户设的「临时 30 天」与事件归属被一次普通同步静默抹掉——页面无提示、无法察觉。
 * 该风险改由扫描侧豁免数据源文档兜住（`findExpiredTemp`，R7），不必在覆盖时破坏用户设置。
 *
 * 保留的前提是**成组自洽**（与读侧 `resolveLifecycle` 的 `inconsistent` 判据同构）：
 * `temp` 必须有 `expiresAt`、`event` 必须有 `eventId`；不自洽就降级 wiki 并告警。
 * 静默修数据会让问题在别处以更难看的方式暴露，静默留坏数据又会让诊断一直亮红灯，两条都不取。
 */
function preserveLifecycleOnOverwrite(rel: Relation, where: string): void {
  const kind = rel.lifecycle;
  if (kind === 'temp' && typeof rel.expiresAt === 'number' && Number.isFinite(rel.expiresAt)) return;
  if (kind === 'event' && rel.eventId) return;
  if (kind === 'temp' || kind === 'event') {
    const missing = kind === 'temp' ? 'expiresAt' : 'eventId';
    logWarn(`同步保留了分类但字段不自洽（${kind} 缺少 ${missing}），已降级 wiki：${where}`);
  } else if (kind !== undefined && kind !== 'wiki') {
    logWarn(`文档分类值「${String(kind)}」无法识别，已降级 wiki：${where}`);
  }
  // wiki / 未设分类 / 上述不自洽：清掉可能残留的配套字段
  delete rel.lifecycle;
  delete rel.expiresAt;
  delete rel.eventId;
  delete rel.ttlDays;
}

/**
 * upsert：以 (groupPath + relationText) 为主键
 * REQ-05（批次 3）：不再写入 keywords / isFullText（旧数据字段只读兼容）
 * 方案 D（REQ-20260807-001）：文件级 relation 挂 memoryIds 多值
 */
function upsertRelation(
  cache: RelationsCache,
  groupPath: string,
  relationText: string,
  memoryIds: string[] | null | undefined,
  sourcePath: string | null | undefined,
  tags?: string[],
  identity?: { isDatasourceDocument?: boolean },
  /** 打标计划：缺省 = 不知道是否变更 → 两个时间字段一概不动（rebuild 等入口走这条） */
  stamp?: { isNew: boolean; contentChanged: boolean }
): void {
  const groupData = ensureCacheGroup(cache, groupPath);
  let rel = groupData.hot_relations.find((r) => r.text === relationText);
  /** 缺省 = 数据源文档（CLI / 数据源同步 / Web 上传，行为与改前完全一致） */
  const datasource = identity?.isDatasourceDocument !== false;
  const now = Date.now();

  if (!rel) {
    rel = {
      id: generateNextId(cache),
      text: relationText,
      score: 0,
      useCount: 0,
      lastUsedTime: null,
      // 上传通道的文档是普通文档（不是数据源同步来的），因此可带分类
      isImported: datasource,
      createdAt: now,
      updatedAt: now,
    };
    groupData.hot_relations.push(rel);
  } else if (datasource) {
    // 已存在：刷新为导入态，不做评分回退（与 import-kb 行为一致）
    rel.isImported = true;
    /**
     * REQ-20261116-006（R1/R2）：覆盖只更新内容与索引，**不动分类与事件绑定**。
     * 旧 R4「数据源文档强制 wiki」的四连 delete 已废止，判据与原因见上方 helper 注释。
     */
    preserveLifecycleOnOverwrite(rel, `${groupPath}/${relationText}`);
  }
  /**
   * 上传通道覆盖已有文档（`datasource === false`）时**什么都不改**：
   *   - 身份沿用原值：一次上传不得把数据源文档降级成普通文档（否则下次同步又变回来，来回跳）；
   *   - 分类沿用原值：用户上次设的「临时 30 天」不能被一次不带分类的重传静默抹掉。
   * 本次显式传的分类由调用方随后 `applyLifecyclePlan` 写入（与内容同批落盘）。
   */
  // 方案 D：持久化全部 chunk docId（文件级 relation 多值）
  // 向量化失败/--no-vector 时 memoryIds 为空数组（文件级 relation 记录仍存在，sourcePath 必写）
  if (Array.isArray(memoryIds)) {
    rel.memoryIds = memoryIds;
    if (memoryIds.length > 0) rel.memoryId = memoryIds[0]; // 兼容单值消费方（取第一个）
    else delete rel.memoryId;
  }
  if (sourcePath) rel.sourcePath = sourcePath;
  /**
   * 持久化自定义 tag 到 KB 层（relation.tags），供 rebuild-vector/restore 恢复 tag 向量。
   * REQ-20261116-006（R9）：`tags` 缺省 = 本次不改 tag —— 用户手工加的 tag 不能被一次裸同步清掉。
   * 显式清空由 `handleDirectImport` 按 `args.tags !== undefined` 单独处理。
   */
  if (tags && tags.length > 0) rel.tags = tags;
  /**
   * 打标（REQ-20261120-001）：覆盖分支只有「内容确实变了」才刷新 `updatedAt`；
   * 内容未变 / 无打标计划（rebuild 等）一概不动。
   *
   * ★ 刻意**不在 `createdAt` 缺失时补 now**：补了会让 created 与 updated 相等，
   *   而前端"新增 / 更新"的判据是 `updatedAt - createdAt < 60s` ⇒ 老文档首次变更会被
   *   显示成"新增"（与事实相反）。缺省就保持缺省（未知）。
   */
  if (stamp && !stamp.isNew && stamp.contentChanged) {
    rel.updatedAt = now;
  }
}

// ─── local KB 操作 ───────────────────────────────────────

function loadLocalKb(localKbPath: string): Record<string, unknown> {
  if (!fs.existsSync(localKbPath)) return {};
  return readJson<Record<string, unknown>>(localKbPath) || {};
}

function readLocalKb(scope: string, groupPath: string): Record<string, unknown> {
  return loadLocalKb(getLocalKbDir(scope, groupPath));
}

function cloneRelation(relation: Relation): Relation {
  return {
    ...relation,
    ...(relation.memoryIds ? { memoryIds: [...relation.memoryIds] } : {}),
    ...(relation.ftsIds ? { ftsIds: [...relation.ftsIds] } : {}),
    ...(relation.ftsLocators ? { ftsLocators: relation.ftsLocators.map((locator) => ({ ...locator })) } : {}),
    ...(relation.tags ? { tags: [...relation.tags] } : {}),
  };
}

function relationMemoryIds(relation: Relation | undefined): string[] {
  if (!relation) return [];
  const ids = Array.isArray(relation.memoryIds) ? [...relation.memoryIds] : [];
  if (ids.length === 0 && relation.memoryId) ids.push(relation.memoryId);
  return [...new Set(ids)];
}

function restoreLocalKb(
  scope: string,
  groupPath: string,
  relationText: string,
  previousText: string | undefined,
): void {
  // S-01（REQ-20261009-003）：回滚会**删除 KB 条目**，必须落在「元数据提交窗口」内——
  // 否则读（已可旁路导入长任务）可能与删除并发，出现"列表里在、点开 404"（challenger 质疑 C1）。
  getSharedOperationCoordinator().withMetadataCommitSync(scope, () => {
    if (previousText !== undefined) {
      writeLocalKb(scope, groupPath, relationText, previousText);
    } else {
      removeFromLocalKb(scope, groupPath, relationText);
    }
  });
}

function makeVectorizationStopError(
  stopReason: VectorizationStopReason,
  stats: { scope: string; phase: 'embedding' | 'persist'; total: number; succeeded: number; failed: number; notProcessed: number; partialCommitted: number },
): Error & { code: string; stopReason: VectorizationStopReason; stats: typeof stats } {
  const error = new Error(
    `scope "${stats.scope}" ${stats.phase} 阶段因系统性向量故障停止（${stopReason.kind}/${stopReason.code}）：${stopReason.reason}；`
    + `成功 ${stats.succeeded}，失败 ${stats.failed}，未处理 ${stats.notProcessed}，补偿未完成 ${stats.partialCommitted}`
  ) as Error & { code: string; stopReason: VectorizationStopReason; stats: typeof stats };
  error.code = 'VECTORIZATION_STOPPED';
  error.stopReason = stopReason;
  error.stats = stats;
  return error;
}

async function deleteVectorIds(
  scope: string,
  ids: Iterable<string>,
  label: string,
  strict = true,
  errors?: { path: string; error: string }[],
): Promise<string[]> {
  const uniqueIds = [...new Set(ids)].filter(Boolean);
  if (uniqueIds.length === 0) return [];
  let result: Awaited<ReturnType<typeof vectorDelete>>;
  try {
    result = await vectorDelete({ scope, ids: uniqueIds });
  } catch (err) {
    const message = `${label}失败：${(err as Error).message}`;
    errors?.push({ path: '<vector-cleanup>', error: message });
    if (strict) throw new Error(message);
    logWarn(message);
    return uniqueIds;
  }
  // vectorDelete 已把 NOT_FOUND 归一化为幂等成功，这里直接用 failedIds
  const failedErrors = result.errors;
  const failedIds = result.failedIds;
  if (failedIds.length > 0) {
    const message = `${label}失败：${failedErrors.map((item) => `${item.id}: ${item.reason}`).join('; ') || `${failedIds.length} 条未确认删除`}`;
    errors?.push({ path: '<vector-cleanup>', error: message });
    if (strict) throw new Error(message);
    logWarn(message);
  }
  return failedIds;
}

function writeLocalKb(scope: string, groupPath: string, relationText: string, moduleInfo: string): void {
  const localKbPath = getLocalKbDir(scope, groupPath);
  fs.mkdirSync(path.dirname(localKbPath), { recursive: true });
  const localKb = loadLocalKb(localKbPath);
  localKb[relationText] = moduleInfo;
  writeJson(localKbPath, localKb);
}

/**
 * 批次 2 helper：把内存 cache 中「被触达的组」落到当前布局（中断安全预写/回写专用）。
 *
 * 第二轮审查 P1 修复：原实现是本函数的手抄副本，且**未做 Map 键归一**——新布局下
 * 若触达组键与分片键写法不一致（历史 `项目根/` 前缀），`cache.groups[groupPath]`
 * 取不到值 → `continue` 静默跳过落盘，import 的三个中断安全点（FTS 预标记 / 失败回滚 /
 * 路径向量回滚）对该组全部失效。现统一委托 group-cache.persistCacheShape（单一实现）。
 */
function persistTouchedGroups(scope: string, cache: RelationsCache, touchedGroups: Set<string>): void {
  // S-01（REQ-20261009-003）：分片落盘必须落在「元数据提交窗口」内——
  // 覆盖两条路径：① 正常路径（Phase 4 已在外层开窗，此处靠重入计数）；② **失败回滚路径**
  //（此前未开窗，且读已可旁路 engine-only 长任务 → 可能与"重落分片/删 KB"并发，
  //  出现"列表里在、点开 404"；challenger 质疑 C1）。
  getSharedOperationCoordinator().withMetadataCommitSync(scope, () => {
    persistCacheShape(scope, cache as unknown as LegacyRelationsCacheShape, touchedGroups);
  });
}

/** 从 local KB 删除单条记录（P-7 hook 失败回滚用）；返回是否真的删了 */
function removeFromLocalKb(scope: string, groupPath: string, relationText: string): boolean {
  const localKbPath = getLocalKbDir(scope, groupPath);
  if (!fs.existsSync(localKbPath)) return false;
  const localKb = loadLocalKb(localKbPath);
  if (!(relationText in localKb)) return false;
  delete localKb[relationText];
  writeJson(localKbPath, localKb);
  return true;
}

// ─── Phase 实现 ─────────────────────────────────────────

/** Phase 3: ensure groups */
function phase3EnsureGroups(
  ctx: ImportContext,
  groupIndex: GroupIndex
): void {
  for (const e of ctx.entries) {
    ensureGroupPathInTree(groupIndex, e.groupPath);
    // 将完整路径及所有父级都加入 groups（如 'wiki/部署运维' → 'wiki' + 'wiki/部署运维'）
    const segments = e.groupPath.split('/').filter(Boolean);
    for (let i = 1; i <= segments.length; i++) {
      ctx.groups.add(segments.slice(0, i).join('/'));
    }
  }
}

/** Phase 4（方案 D）：只写 relations-cache 文件级 relation（local KB 已在导入第 1 步写入文件原文） */
function phase4WriteRelations(
  ctx: ImportContext,
  cache: RelationsCache,
  isDatasourceDocument: boolean,
  /**
   * 打标计划（REQ-20261120-001）：`group\u0000relation` → 本次是新建还是内容变更。
   * 缺项（如 rebuild 等不走扫描循环的入口）→ 沿用库里已有的时间字段，不做任何改写。
   */
  stamps?: Map<string, { isNew: boolean; contentChanged: boolean }>
): void {
  // 文件级 relation 聚合：同 group 下相同 relation 名（文件级，basename 去扩展名）→ 一条记录
  const fileRelMap = new Map<string, { groupPath: string; relation: string; sourcePath: string }>();
  for (const e of ctx.entries) {
    // 从 entry.path（`文件路径#chunk序号`）还原文件路径。
    // ★ REQ-20261204-001 · S-02（修 B-3）：必须剥**尾部**的 `#数字`，不能 `split('#')[0]`。
    //   原先按第一个 `#` 切，文件名本身含 `#` 时会被一起截掉 ——
    //   实测 `检索对不存在的库名静默返回空（#111 已修）.md#1` 被截成
    //   `检索对不存在的库名静默返回空（`，sourcePath 残缺。
    //   `entry.path` 恒由 `deriveChunkSourcePath(fileKey, index)` 构造，序号恒在末尾，
    //   故贪婪匹配最后一段是安全的（`方案#2.md#1` → `方案#2.md`）。
    const fileKey = /^(.*)#\d+$/.exec(e.path)?.[1] ?? e.path;
    // 文件级 relation 优先取 entry 携带的逻辑名称；自动后缀时它可能不同于
    // sourcePath 的 basename。旧/rebuild 条目没有该字段时回退到 basename。
    const fileRelation = e.fileRelation ?? deriveRelationText(fileKey);
    fileRelMap.set(fileKey, { groupPath: e.groupPath, relation: fileRelation, sourcePath: fileKey });
  }

  let i = 0;
  const total = fileRelMap.size;
  for (const { groupPath, relation, sourcePath } of fileRelMap.values()) {
    i++;
    // 不传 sourcePath detail：避免 TTY \r 刷新长路径残留叠加成乱码（与全量导入进度一致）
    logProgress(i, total);
    // 方案 D：文件级 relation 挂 memoryIds（向量化完成后由回填逻辑写入），此处先建空记录占位
    upsertRelation(cache, groupPath, relation, [], sourcePath, undefined, { isDatasourceDocument }, stamps?.get(`${groupPath}\u0000${relation}`));
  }
}
