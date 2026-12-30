#!/usr/bin/env node
/**
 * sync-relation.ts - 关系回写
 *
 * 接收 AI 提供的 relation + 模块信息，校验后写入缓存 + 本地 KB。
 * 支持单条模式和批量模式。
 *
 * 批次 3（REQ-05/09）：keywords 机制与 isFullText 字段已删除。
 *
 * 用法:
 *   单条: npx jiti sync-relation.ts --scope <scope> --group <group> --relation <text>
 *         --module-info <markdown>
 *   批量: npx jiti sync-relation.ts --scope <scope> --input <jsonFile>
 */

import { Command } from 'commander';
import fs from 'fs';
import path from 'path';
import { readJson, writeJson, ensureScopeDir, readGroupIndex } from './lib/store.js';
import {
  getLocalKbDir,
  getGroupIndexPath,
  validateScope,
} from './lib/scope.js';
import type { GroupIndex } from './lib/scope.js';
import { calculateScore, recordUse } from './lib/scoring.js';
import { recordEventChange, recordDocContentChange, docContentEntry, type EventChangeEntry } from './lib/events/change-store.js';
import type { Relation } from './lib/scoring.js';
import type { PartitionConfig } from './lib/constants.js';
import { DEFAULT_PARTITION_CONFIG, parseContentTags } from './lib/constants.js';

/** 标签入参兼容：数组（不拆逗号，标签本身可含逗号）或逗号分隔字符串 */
function parseTagsParam(tags?: string | string[]): string[] {
  if (Array.isArray(tags)) {
    const out = new Set<string>();
    for (const raw of tags) {
      const t = String(raw ?? '').trim().toLowerCase();
      if (t.length > 0) out.add(t);
    }
    return [...out];
  }
  return parseContentTags(tags);
}
import { resolveGroupPath } from './lib/group-resolve.js';
import { loadCacheShape, persistCacheShape, migrateLegacyRelationsCache, hasShardedLayout, hasNoRelationsData, type LegacyRelationsCacheShape } from './lib/group-cache.js';
// 根保留键（Group 留空 → 根）：用户不能手写，系统内部使用
import { ROOT_GROUP_KEY, isRootGroup } from './lib/import-path.js';
import { precheckLifecycle, applyLifecyclePlan, type LifecycleSummary } from './lib/relation-lifecycle.js';
import { readAllEvents, findEventIn, isEventClosed } from './lib/events/store.js';
import { isChatEventBypassActive } from './lib/events/event-chat-bypass.js';
import { listTypes } from './lib/events/type-service.js';
import type { Visibility } from './lib/events/types.js';
import { readGovernance } from './lib/governance-store.js';
import { purgeExpired } from './lib/trash-service.js';
import { resolveVisibility, resolveVisibilityOfRelation, applyVisibility } from './lib/visibility-index.js';
import { assertNoPendingVectorMigration, assertVectorDimensionCompatible, vectorBulkStore, vectorDelete, generateDocId, ensureVectorAvailable, closeEngine } from './lib/vector-client.js';
import type { VectorizationStopReason } from './zvec-engine/errors.js';
import { callDaemon, shouldUseDaemonClient } from './lib/daemon-client.js';
import { withScopeWriteLock } from './lib/scope-write-lock.js';
import { writeBackToWiki, isUnsafeRelationName } from './lib/wiki-sync.js';
import { loadConfig, resolveScope } from './lib/config.js';
import { assertNoReservedMemoryTags, isMemoryGroup, MEMORY_ERR_GROUP_RESERVED, MEMORY_TAG } from './lib/memory/constants.js';
import { closeFtsEngine, ftsBulkStore, ftsDeleteByIds, getFtsDocId } from './lib/fts-client.js';
// S-04 I2 补口（2026-10-10）：分片落盘必须入「元数据提交窗口」
import { getSharedOperationCoordinator } from './lib/operation-coordinator.js';

// 向后兼容 re-export：parseContentTags 已统一提取到 lib/constants.js，
// 保留本模块导出供既有测试/外部依赖引用。
export { parseContentTags };

// ─── 类型定义 ───

interface GroupData {
  hot_relations: Relation[];
  keywords: string[];
}

interface RelationsCache {
  version: number;
  scope: string;
  partition_config: PartitionConfig;
  groups: Record<string, GroupData>;
  updatedAt: string | null;
}

interface SyncResult {
  relation: string;
  /** @deprecated 兼容保留字段，恒为 null（存储层已取消逐出上限，2026-09-01） */
  evicted: string | null;
  wikiSynced?: boolean;
  wikiFile?: string;
}

interface BatchItem {
  group: string;
  relation: string;
  module_info: string;
}

// ─── 辅助函数 ───

function output(result: Record<string, unknown>): void {
  console.log(JSON.stringify(result, null, 2));
}

/**
 * 生成下一个 Relation ID
 * 格式：rel_{自增序号}，基于全局已有 ID 的最大值
 */
function generateNextId(cache: RelationsCache): string {
  let maxNum = 0;
  for (const data of Object.values(cache.groups)) {
    for (const rel of data.hot_relations) {
      const match = rel.id.match(/^rel_(\d+)$/);
      if (match) {
        const num = parseInt(match[1], 10);
        if (num > maxNum) maxNum = num;
      }
    }
  }
  return `rel_${String(maxNum + 1).padStart(3, '0')}`;
}

function relationDenseIds(relation: Relation | undefined): string[] {
  if (!relation) return [];
  const ids = Array.isArray(relation.memoryIds) ? [...relation.memoryIds] : relation.memoryId ? [relation.memoryId] : [];
  return [...new Set(ids.filter(Boolean))];
}

function setRelationDenseIds(relation: Relation, ids: string[]): void {
  relation.memoryIds = [...new Set(ids.filter(Boolean))];
  if (relation.memoryIds.length > 0) relation.memoryId = relation.memoryIds[0];
  else delete relation.memoryId;
}

function referencedDenseIds(cache: RelationsCache, excludedKeys: Set<string>): Set<string> {
  const ids = new Set<string>();
  for (const [group, groupData] of Object.entries(cache.groups ?? {})) {
    for (const relation of groupData.hot_relations ?? []) {
      if (excludedKeys.has(`${group}\u0000${relation.text}`)) continue;
      for (const id of relationDenseIds(relation)) ids.add(id);
    }
  }
  return ids;
}

// ─── Group 树自动补建 ───

/**
 * 写入侧组键归一（护栏 #7 的**布局感知**版本）：
 * - 新布局：剥 `项目根/` 历史前缀，对齐迁移后已清洗的分片键（不剥就会写出
 *   `.relations/项目根/X/` 与 `.relations/X/` 两份，同组双份）；
 * - 旧布局：**保持原样**。旧文件里的键本来就是带前缀的，单侧剥离会让"更新已有
 *   Relation"找不到原键 → 新建一条同 text 的条目、旧条目与旧索引 ID 永久残留
 *   （批次 2 回归审查实测：sync-relation-bulk-vector 4 例失败即此因）。
 *   与 R2「兼容读必须与旧行为逐字节一致」同一条原则——前缀清洗的时机只有迁移
 *   （migrateLegacyRelationsCache → sanitizeLegacyGroups）。
 */
/**
 * 写入侧组键归一（第二轮审查 P0 后为**恒等**，保留函数作为单点说明）。
 *
 * 曾经按布局剥 `项目根/` 前缀，起因是迁移侧剥了前缀而写入侧不剥 → 同组双份；
 * 现在两侧都不剥（键原样，见 group-cache.ts 的键不变量）：分片键必须与
 * group-index 树路径、local-kb 目录一致，否则 export/query-group/delete-* 会静默失真。
 * 前缀剥离只发生在 `store.ts` 的 roots→groups 迁移（那里树与分片一起改名）。
 */
function normalizeGroupKeyForWrite(_shardedLayout: boolean, group: string): string {
  return group;
}

/**
 * 确保 Group 路径在 group-index.json 的 groups 树中完整存在
 * 如果路径中的某些节点尚未创建，自动补建
 *
 * @example "配置/API" → 自动创建 "配置" 和 "API" 节点
 * @example "BK-Monitor-Wiki/部署运维" → 自动创建 "BK-Monitor-Wiki" 和 "部署运维"
 */
function ensureGroupPath(scope: string, groupPath: string): void {
  const indexPath = getGroupIndexPath(scope);
  const data = readGroupIndex(scope);
  if (!data) return;

  const segments = groupPath.split('/').filter(Boolean);
  if (segments.length === 0) return;

  let modified = false;
  let parent: Record<string, unknown> = data.groups as Record<string, unknown>;

  for (const seg of segments) {
    if (!(seg in parent)) {
      parent[seg] = {};
      modified = true;
    }
    parent = parent[seg] as Record<string, unknown>;
  }

  if (modified) {
    writeJson(indexPath, data as unknown as Record<string, unknown>);
  }
}

// ─── 核心同步逻辑 ───

function syncSingleRelation(
  cache: RelationsCache,
  scope: string,
  group: string,
  relationText: string,
  moduleInfo: string
): SyncResult {
  const config = cache.partition_config || DEFAULT_PARTITION_CONFIG;

  // 1. 确保 Group 路径在 group-index.json 树中完整存在（自动补建缺失节点）
  ensureGroupPath(scope, group);

  // 2. 确保 group 数据在 relations-cache 中存在
  if (!cache.groups[group]) {
    cache.groups[group] = {
      hot_relations: [],
      keywords: [],
    };
  }
  const groupData = cache.groups[group];

  // 3. 查找或创建 Relation
  let existingRel = groupData.hot_relations.find((r) => r.text === relationText);
  const now = Date.now();

  if (existingRel) {
    // 将重复同步记为一次使用（受 5min 防刷限制），
    // 以保证 lastUsedTime 能反映最近一次同步，供后续 query-group 计入新兴热区。
    const updated = recordUse(existingRel, now);
    existingRel.useCount = updated.useCount;
    existingRel.lastUsedTime = updated.lastUsedTime;
    existingRel.score = calculateScore(
      existingRel.useCount,
      existingRel.lastUsedTime,
      now,
      config.halfLifeHours
    );
    // 重新按 score 降序
    groupData.hot_relations.sort((a, b) => b.score - a.score);
  } else {
    // 创建新 Relation
    const newRel: Relation = {
      id: generateNextId(cache),
      text: relationText,
      score: calculateScore(0, null, now, config.halfLifeHours),
      useCount: 0,
      lastUsedTime: null,
      isImported: false,
      // 首次进入本库（REQ-20261120-001）：两个时间都从这里起算
      createdAt: now,
      updatedAt: now,
    };

    // 4. 直接追加（存储层不设上限）：
    //    maxHotCount 仅是 query-group 展示侧的分区口径（partitionByScore），
    //    不再作为存储上限做逐出——历史行为是静默 splice 最低分条目导致数据零和丢失（bug 已修）。
    //    按用户决策保留热区展示上限 10，由展示侧负责截断。
    groupData.hot_relations.push(newRel);

    // 按 score 降序排列
    groupData.hot_relations.sort((a, b) => b.score - a.score);
  }

  // 6. 写入本地 KB
  const localKbPath = getLocalKbDir(scope, group);
  const localKbDir = path.dirname(localKbPath);
  fs.mkdirSync(localKbDir, { recursive: true });

  let localKb: Record<string, string> = {};
  if (fs.existsSync(localKbPath)) {
    const existing = readJson<Record<string, string>>(localKbPath);
    if (existing) localKb = existing;
  }
  /**
   * 覆盖既有文档时：**只有正文真的变了**才刷新 `updatedAt`（REQ-20261120-001）。
   * 否则同一篇反复 `ki_sync_relation`（幂等重放 / 脚本重跑）会被顶成"最近更新"。
   */
  if (existingRel && localKb[relationText] !== moduleInfo) {
    existingRel.updatedAt = now;
  }
  localKb[relationText] = moduleInfo;
  writeJson(localKbPath, localKb);

  return {
    relation: relationText,
    // 兼容保留：存储层已取消逐出，恒为 null
    evicted: null,
  };
}

// ─── 批量模式 ───

/**
 * 读取批量输入文件并解析为 BulkSyncItem[]。
 * 支持两种格式：
 *   1. { items: [...] }（与现有 syncBatch 输入格式一致）
 *   2. [...]（直接数组）
 */
function readBulkInput(inputFile: string): BulkSyncItem[] {
  if (!fs.existsSync(inputFile)) {
    output({ ok: false, error: `输入文件不存在：${inputFile}` });
    process.exit(1);
  }
  const raw = JSON.parse(fs.readFileSync(inputFile, 'utf-8'));
  const items: BulkSyncItem[] = Array.isArray(raw) ? raw : raw?.items;
  if (!Array.isArray(items)) {
    output({ ok: false, error: '输入文件格式错误：缺少 items 数组或本身不是数组' });
    process.exit(1);
  }
  return items;
}

function syncBatch(
  scope: string,
  inputFile: string,
  vector = true
): void {
  if (!fs.existsSync(inputFile)) {
    output({ ok: false, error: `输入文件不存在：${inputFile}` });
    process.exit(1);
  }

  const inputData = JSON.parse(fs.readFileSync(inputFile, 'utf-8'));
  const items: BatchItem[] = inputData.items;

  if (!Array.isArray(items)) {
    output({ ok: false, error: '输入文件格式错误：缺少 items 数组' });
    process.exit(1);
  }

  // 批次 2（W2）：双轨读（新布局分片聚合 / 旧布局旧文件）；内存形状不变
  let cache: RelationsCache;
  try {
    cache = loadCacheShape(scope) as RelationsCache;
  } catch (err) {
    // 第二轮审查 P2：只把「两布局皆无数据」报成未初始化；数据在但读失败（分片/manifest
    // 损坏）必须原样透出——吞掉会把 fail-loud 降级成误导文案
    output({ ok: false, error: hasNoRelationsData(scope) ? 'relations-cache.json 不存在' : (err as Error).message });
    process.exit(1);
  }
  const touchedGroups = new Set<string>();
  const touch = (g: string): void => { touchedGroups.add(g); };

  const results: SyncResult[] = [];
  let failed = 0;

  for (const item of items) {
    try {
      // 检查空 module-info
      if (!item.module_info || !item.module_info.trim()) {
        console.warn(`警告：Relation "${item.relation}" 的模块信息不能为空，已跳过`);
        results.push({
          relation: item.relation || '(空)',
          evicted: null,
        });
        failed++;
        continue;
      }

      // relation 名含 "/"、"\\"、".." 会破坏 wiki 文件路径，与空 module-info 同等处理：跳过并计入 failed
      if (isUnsafeRelationName(item.relation || '')) {
        console.warn(`警告：Relation "${item.relation}" 含非法路径字符（不能包含 "/"、"\\" 或 ".."），已跳过`);
        results.push({
          relation: item.relation || '(空)',
          evicted: null,
        });
        failed++;
        continue;
      }

      const result = syncSingleRelation(
        cache,
        scope,
        item.group,
        item.relation,
        item.module_info
      );
      touch(item.group);

      // Wiki 写回（容错）
      try {
        const wikiResult = writeBackToWiki(
          scope, item.group, item.relation, item.module_info
        );
        result.wikiSynced = wikiResult.synced;
        if (wikiResult.synced) result.wikiFile = wikiResult.file;
      } catch {
        result.wikiSynced = false;
      }

      results.push(result);
    } catch (err) {
      results.push({
        relation: item.relation,
        evicted: null,
      });
      failed++;
    }
  }

  // 统一 WAL 持久化（批次 2：惰性迁移 + 触达组批写，一次 bump+失效）
  migrateLegacyRelationsCache(scope);
  getSharedOperationCoordinator().withMetadataCommitSync(scope, () => persistCacheShape(scope, cache as unknown as LegacyRelationsCacheShape, touchedGroups));

  output({
    ok: true,
    scope,
    results,
    total: items.length,
    failed,
    // --no-vector 改写 FTS-only Collection，不调用 embedding；仍保留 vector=false 供旧调用方识别。
    ...(vector === false ? { vector: false, vectorNote: 'FTS-only 模式（--no-vector），不写 dense 向量，支持全文检索' } : {}),
  });
}

// ─── MCP / CLI 共享纯函数 ───

/**
 * 关系正文的建议上限（字符）。
 *
 * 2026-11-26 由 1000 上调：原阈值下一条「图 + 文字结论」的结构化记忆轻松触顶，
 * 实际效果是逼着写入方只写纯文字（图没地方放）。4000 字符约容纳一张 25 节点左右的
 * mermaid 图 + 800 字说明，与 `ki import` 的 chunkSize 上限同一量级（embedding 舒适区）。
 */
export const RELATION_MODULE_INFO_WARN_CHARS = 4000;

/**
 * 正文超长提示（单数字符串，不含通道前缀；未超限返回 undefined）。
 *
 * CLI 与 MCP 共用同一份文案：CLI 打 stderr（人读）、MCP 放进返回体 `warning` 字段（agent 读）。
 * 两处各写一份必然漂移 —— 实测过「判断已改、文案还留在旧阈值」的隐患。
 * 未超限返回 undefined，调用方据此决定字段是否出现（不写空串，避免消费方误判"有提示"）。
 */
export function moduleInfoOverLimitNotice(length: number): string | undefined {
  if (length <= RELATION_MODULE_INFO_WARN_CHARS) return undefined;
  return `正文 ${length} 字符，超过建议上限 ${RELATION_MODULE_INFO_WARN_CHARS}。`
    + '超长内容会让单条向量语义被稀释、检索命中变粗：建议把细节外置成详细文档'
    + '（ki import --source <dir> / ki-client upload），本条只留结论与指向；'
    + '仅当内容确实分属不同主题时才拆成多条 Relation（同一主题不要拆，拆了会变成两份互不相认的记忆）。';
}

export interface SyncRelationParams {
  scope?: string;
  group: string;
  relation: string;
  moduleInfo: string;
  /** 是否写入向量层（内容向量）。false = 不写 dense，改写入 FTS-only Collection。 */
  vector?: boolean;
  /** 文档内容的自定义标签（逗号分隔字符串，或数组直传——数组元素可含逗号）。FIX-4：一份内容一条向量，标签存数组，无内置默认标签 */
  tags?: string | string[];
  /**
   * 导入源相对路径（`relation.sourcePath`）。
   *
   * 只有「移动文档」会传：普通写入不写该字段（缺省 = 无来源），而移动必须把
   * 新路径登记进去，否则后续编辑定位不到 wiki 回写目标（`resolveSource` 会报
   * SOURCE_MISMATCH），用户改正文却写不回仓库文件。
   */
  sourcePath?: string;
  /**
   * 跳过 wiki 写回（移动文档专用）。
   *
   * `writeBackToWiki` 会以 KB 正文**整文件覆盖** wiki 回写目标，而移动的语义是
   * 「文件原样搬家」。所以移动先自己 `rename` 源文件，再让这里静默跳过，
   * 否则会把用户文件重写一遍。
   */
  skipWikiWriteback?: boolean;
  /**
   * 允许 `group` 直接传根保留键（`__root__`）。**只有移动文档会开**。
   *
   * 普通写入必须留空 Group 才落根（`isUserAssignableGroup` 的口径），因为用户手填保留键
   * 会以为建了个普通目录。但移动是一个"从已有位置 A 到已有位置 B"的动作，B 就是根时
   * 前端选择器给不出"留空"这种表示法，必须显式传键。开此开关**不会**打 `groupSource`
   * 兜底标记 —— 这是用户显式选择，不是缺省兜底。
   */
  allowRootGroup?: boolean;
  /**
   * 文档分类（REQ-20261113-004）：缺省时**新建**落 wiki / group 默认，**覆盖**保持原值。
   * 显式 `temp` 必须同时给 `ttlDays`（不猜期限）。
   */
  lifecycle?: string;
  /** 仅 temp：期限天数（1~365） */
  ttlDays?: number;
  /** 仅 event：事件 id（`evt_…`）或 `#3`；可用 ki_event_list 查、ki_event_create 新建 */
  eventId?: string;
  /**
   * 内部受信写入（记忆服务专用）：允许写 `__memory__` 组并携带内置记忆标签。
   * 普通入口（MCP / CLI / Web 编辑）一律不传，走保留名与标签拦截。
   */
  internalMemoryWrite?: boolean;
  /**
   * 该篇的可见性指定（REQ-20261207-001）：
   *   · `stage`（缺省语义）= 清除指定、跟随事件阶段
   *   · `searchable` = 可检索（落 `visibilityOverride='full'`，所有阶段都盖过阶段档位）
   *   · `hidden` = 不可检索（落 `'hidden'`，删除事件时进回收站）
   *
   * 仅当本次写入后文档属于事件（`lifecycle=event` 且 `eventId` 有效）时允许；
   * 不传 = 保持原值（新建事件文档则跟随阶段）。不适用于参考文档 / 非事件文档。
   */
  visibility?: 'stage' | 'searchable' | 'hidden';
  /**
   * 移动文档专用的生命周期/可见性携带（REQ-20261207-001 · #133）。
   *
   * 为什么不在 doc-move 里写后复制：那会先按「无生命周期」写一遍索引，再把字段
   * 复制回去，中间存在短暂可检索窗口，还得再摘一次。这里在 lifecycle plan 应用后、
   * 档位守卫之前落到 relRec，守卫就能按真实档位决定 dense/FTS 是否写入。
   *
   * 只允许 `doc-move` 使用；普通写入路径不传。
   */
  carryOver?: {
    lifecycle?: 'event' | 'temp';
    eventId?: string;
    visibilityOverride?: 'full' | 'hidden';
    /** 显式屏蔽标记（REQ-20261210-002）：移动屏蔽文档时必须一并携带，否则移动即解除屏蔽 */
    blockedAt?: number;
    blockedReason?: string;
    expiresAt?: number;
    ttlDays?: number;
  };
}

// ─── 批量同步（MCP / CLI 共享纯函数） ───

export interface BulkSyncItem {
  group: string;
  relation: string;
  module_info: string;
  /** 文档内容的自定义标签（逗号分隔多个；无内置默认标签） */
  tags?: string;
  /**
   * 分类（可选）：与单条 `lifecycle/ttlDays/eventId` 语义一致。
   * 字段名沿用本结构体的 snake_case（与 `module_info` 同源，直接来自 MCP 参数）。
   */
  lifecycle?: string;
  ttl_days?: number;
  event?: string;
}

export interface BulkSyncResultItem {
  group: string;
  relation: string;
  /** @deprecated 兼容保留字段，恒为 null（存储层已取消逐出上限，2026-09-01） */
  evicted: string | null;
  vectorStored?: boolean;
  vectorReason?: string;
  fullTextStored?: boolean;
  fullTextReason?: string;
  /** FTS-only → dense 切换时该条清掉的旧全文索引条数（无切换则不出现） */
  ftsRemoved?: number;
  /** 旧全文索引清理失败条数（ID 已保留等待重试；不出现 = 全成功） */
  ftsCleanupFailed?: number;
  /** 清理失败原因 */
  ftsCleanupReason?: string;
  wikiSynced?: boolean;
  wikiFile?: string;
  wikiReason?: string;
  /** 透出实际写入的内容标签（向量化时为自定义 tags；非向量化时为空数组） */
  contentTags?: string[];
  skipped?: boolean;
  skipReason?: string;
  /** 分类结果回显（成功条目才有） */
  lifecycle?: string;
  expiresAt?: number;
  ttlDays?: number;
  eventId?: string;
  lifecycleSource?: string;
  /** 该条的有效检索档位（REQ-20261207-001）：full / fts-only / hidden */
  visibility?: Visibility;
  /** 因不可检索而未写索引（dense + FTS 都跳过）；不是失败 */
  visibilitySkipped?: boolean;
  /** 跳过原因（visibilitySkipped 时出现） */
  visibilityReason?: string;
  /** 正文超过建议上限（`RELATION_MODULE_INFO_WARN_CHARS`）时的提示；不拦截写入，未超限不出现 */
  warning?: string;
}

export type BulkSyncRelationResult =
  | {
      ok: true;
      scope: string;
      total: number;
      succeeded: number;
      failed: number;
      skipped: number;
      /** 因不可检索而跳过索引写入的条数（不计入 failed） */
      visibilitySkipped?: number;
      results: BulkSyncResultItem[];
      vectorStored: boolean;
      stopReason?: VectorizationStopReason;
      fullTextStored?: boolean;
      /** Group 路径解析提示（自动补全 / 多候选歧义 / 未匹配），按出现顺序收集 */
      hints?: string[];
    }
  | { ok: false; error: string; code?: string; scope?: string; total?: number; succeeded?: number; failed?: number; skipped?: number; results?: BulkSyncResultItem[]; vectorStored?: boolean; stopReason?: VectorizationStopReason };

/**
 * 写入独立 FTS-only Collection。该路径不创建 embedding provider，也不触碰
 * hybrid collection；只有整条内容完整写入后才清理旧 FTS ID。
 */
export async function fullTextWriteBack(params: {
  scope: string;
  group: string;
  relation: string;
  moduleInfo: string;
  /** 自定义标签：字符串（逗号分隔）或数组（标签值本身可含逗号，不走 split） */
  tags?: string | string[];
  previousIds?: string[];
}): Promise<{ stored: boolean; ids: string[]; reason?: string }> {
  const customTags = parseTagsParam(params.tags);
  // FIX-4：一条内容一条 FTS 文档，自定义标签存数组
  const entries = [
    { text: params.moduleInfo, scope: params.scope, group: params.group, relation: params.relation, tags: customTags },
  ];
  try {
    const result = await ftsBulkStore(entries);
    const stored = new Set(result.ids);
    const newIds = entries.map((entry) => getFtsDocId(entry)).filter((id) => stored.has(id));
    const complete = newIds.length === entries.length;
    let trackedIds = [...new Set(complete ? newIds : [...(params.previousIds ?? []), ...newIds])];
    if (complete) {
      const staleIds = (params.previousIds ?? []).filter((id) => !newIds.includes(id));
      if (staleIds.length > 0) {
        try {
          const deleted = await ftsDeleteByIds({ scope: params.scope, ids: staleIds });
          if (deleted.failed > 0) {
            return {
              stored: false,
              ids: [...new Set([...newIds, ...deleted.failedIds])],
              reason: `旧全文索引清理失败 ${deleted.failed} 条`,
            };
          }
        } catch (err) {
          return {
            stored: false,
            ids: [...new Set([...newIds, ...staleIds])],
            reason: `旧全文索引清理失败：${(err as Error).message}`,
          };
        }
      }
    }
    if (!complete) return { stored: false, ids: trackedIds, reason: `全文索引部分写入成功（${newIds.length}/${entries.length}）` };
    return { stored: true, ids: trackedIds };
  } catch (err) {
    return { stored: false, ids: [...(params.previousIds ?? [])], reason: `全文索引写入失败：${(err as Error).message}` };
  }
}

/**
 * 从 FTS-only 切到 dense 后清理旧全文索引（REQ-20261113-002）。
 *
 * 为什么必须清：`fts` 记录里存的是**旧版本正文**，而 local KB 已被新内容覆盖。不清理时
 * `--mode fulltext`（以及降级到全文的默认检索）会一直命中并返回一份「当前 KB 里已不存在」
 * 的文本——结果看起来正常、实际是错的，与本项目 fail-loud 红线同源。
 *
 * 顺序硬约束（**由调用方保证**，本函数不做判断）：只有 dense 已写入成功才能调用。否则内容
 * 在新旧两套索引里同时不存在，等于把文档从检索里彻底抹掉——这与 `fullTextWriteBack` 分支
 * 「新 FTS 未完整写入就保留旧 dense」是同一原则的镜像。
 *
 * 契约：
 * - `ftsDeleteByIds` 的 NOT_FOUND 属幂等成功（既有语义），本函数不区分「本来就没有」与
 *   「刚删掉」，两处都计为已清理；
 * - 部分失败只清掉成功的 ID、保留失败 ID 并把 `ftsIndexComplete` 置 false（宁可留 ID 被
 *   再次清理，也不要丢掉定位）；
 * - 只改传入的 `rel` 对象，**不落盘**：单条 / 批量两条链路各自的事务窗口不同（前者 `vec`
 *   之后还要重读盘，后者统一在阶段 4 落盘），落盘由调用方负责。
 */
async function cleanupStaleFtsIds(params: {
  scope: string;
  rel: Relation;
  staleIds: string[];
}): Promise<{ removed: number; failed: number; reason?: string }> {
  const staleIds = [...new Set(params.staleIds.filter(Boolean))];
  if (staleIds.length === 0) return { removed: 0, failed: 0 };
  const { scope, rel } = params;
  let failedIds: string[];
  try {
    const deleted = await ftsDeleteByIds({ scope, ids: staleIds });
    // failedIds 为空但 failed>0 = 底层只报总数未归因，保守按「全部可能残留」处理
    failedIds = deleted.failedIds.length > 0
      ? deleted.failedIds
      : deleted.failed > 0 ? staleIds : [];
  } catch (err) {
    return { removed: 0, failed: staleIds.length, reason: `旧全文索引清理失败：${(err as Error).message}` };
  }
  if (failedIds.length === 0) {
    delete rel.ftsIds;
    delete rel.ftsLocators;
    delete rel.ftsIndexComplete;
    return { removed: staleIds.length, failed: 0 };
  }
  const remaining = new Set(failedIds);
  rel.ftsIds = staleIds.filter((id) => remaining.has(id));
  const locators = (rel.ftsLocators ?? []).filter((locator) => remaining.has(locator.ftsId));
  if (locators.length > 0) rel.ftsLocators = locators;
  else delete rel.ftsLocators;
  rel.ftsIndexComplete = false;
  return {
    removed: staleIds.length - rel.ftsIds.length,
    failed: rel.ftsIds.length,
    reason: `旧全文索引清理失败 ${rel.ftsIds.length} 条`,
  };
}

/**
 * 批量同步 Relation（向量化模式）：一次 embedding HTTP + 一次 worker upsert，
 * 取代多次单条 sync_relation 并发时的 N 次独立 HTTP 往返 + N 次串行 worker 写入。
 *
 * 链路：
 *   1. 循环 syncSingleRelation 改 cache（内存中）+ 收集向量 entries（ki-relation + ki-search + 自定义 tags）
 *   2. 一次 vectorBulkStore 批量 embed + 批量 upsert（worker 单次调用）
 *   3. 按切片拆分结果 → 回写 memoryId/memoryIds 到 cache
 *   4. 一次 writeJson 落盘 cache
 *   5. 各自 wiki 写回（文件路径不同，天然无冲突）
 *
 * FTS-only 模式（vector=false）：跳过 embedding，步骤 2-3 改写独立全文 Collection。
 */
async function executeBulkSyncRelationLocal(params: {
  scope?: string;
  items: BulkSyncItem[];
  vector?: boolean;
}): Promise<BulkSyncRelationResult> {
  try {
    const scope = resolveScope(loadConfig(), params.scope);
    const items = params.items;
    const vector = params.vector !== false;

    if (!Array.isArray(items) || items.length === 0) {
      return { ok: false, error: 'items 不能为空' };
    }
    // 内置记忆标签（P-02）：普通批量写入显式携带一律报错（不静默丢弃）
    for (const it of items) {
      if (!it || typeof it !== 'object') return { ok: false, error: 'items 含非法条目（应为对象）' };
      try { assertNoReservedMemoryTags(parseContentTags(it.tags)); }
      catch (err) { return { ok: false, error: (err as Error).message, code: (err as { code?: string }).code }; }
      if (isMemoryGroup(String(it.group ?? ''))) {
        return { ok: false, error: `group 不能使用记忆保留组「${String(it.group)}」；记忆内容请通过记忆页维护`, code: MEMORY_ERR_GROUP_RESERVED };
      }
    }

    validateScope(scope);
    assertNoPendingVectorMigration(scope);
    if (vector) await assertVectorDimensionCompatible(scope);
    ensureScopeDir(scope);

    // 批次 2（W2）：双轨读
    let cache: RelationsCache;
    try {
      cache = loadCacheShape(scope) as RelationsCache;
    } catch (err) {
      return { ok: false, error: hasNoRelationsData(scope) ? 'relations-cache.json 不存在' : (err as Error).message };
    }

    // ─── 阶段 1：循环 syncSingleRelation 改 cache + 收集 entries ───
    const results: BulkSyncResultItem[] = [];
    const hints: string[] = [];
    /** group 留空兜底的提示只推一次（同一批多条留空时避免复读） */
    let groupFallbackHintPushed = false;
    let failed = 0;
    /** 批次 2：触达组采集（阶段 4 只批写这些组） */
    const bulkTouchedGroups = new Set<string>();
    /**
     * hidden 条目补摘清单（事件 #135）：批量通道此前只「不写新索引」，不摘**旧索引** ——
     * 一篇已带索引的文档被批量覆盖写后档位变 hidden，旧 dense/FTS 没人删，
     * 而 `ki_search` 无读侧过滤 ⇒ 用户的「不可检索」静默失效。
     * 落盘后（阶段 4）按改字段前的档位补一次 `applyVisibility`。
     */
    const hiddenToPrune: Array<{ group: string; relation: string; from: Visibility }> = [];

    // Group 路径自动补全：读取一次 groupIndex 供所有 item 复用
    // （对齐单条模式 executeSyncRelation:809-819 的 resolveGroupPath 逻辑）
    const groupIndex = readGroupIndex(scope);

    // 分类预读：事件列表与治理配置各读一次，避免 50 条 × 每次读盘
    const eventsSnapshot = readAllEvents(scope);
    const governanceSnapshot = readGovernance(scope);
    /*
     * 可见性预读（REQ-20261207-001）：事件与类型各建一次 Map，供逐条
     * `resolveVisibility` 复用。**不能用 `resolveVisibilityBatch`** —— 它会
     * `readAllGroupCaches` 重新读盘，而本函数的 cache 要到阶段 4 才落盘，
     * 读到的会是写入前的旧 Relation（档位判断会整体失效）。
     */
    const eventsById = new Map(eventsSnapshot.map((e) => [e.id, e]));
    const typesById = new Map(listTypes(scope).map((t) => [t.id, t]));
    /** 每条 item 写入后的有效档位；下标与 items 对齐 */
    const itemVisibility: Visibility[] = new Array(items.length).fill('full');

    // syncSingleRelation 会逐条覆盖 local KB。先一次性持久化目标旧 FTS
    // relation 的失效状态，避免批量同步中途失败时旧索引仍显示为完整。
    let ftsStatusInvalidated = false;
    const ftsInvalidatedGroups = new Set<string>();
    // 布局在**函数入口**一次性判定：预失效阶段会触发惰性迁移（旧 → 新），中途重判会让
    // 同一条 item 在前后两轮落到不同组键（旧键预失效 + 新键新建）→ 同组双份 + 断言/数据错位。
    const shardedAtEntry = hasShardedLayout(scope);
    for (const item of items) {
      const relation = String(item.relation || '');
      // 与单条模式同口径：item.group 留空 → 落到根（`__root__` 保留键）
      const rawItemGroup = String(item.group || '').replace(/^\/+|\/+$/g, '');
      let group = normalizeGroupKeyForWrite(shardedAtEntry, rawItemGroup.trim() === '' ? ROOT_GROUP_KEY : rawItemGroup);
      if (!String(item.module_info || '').trim() || !relation || !group || isUnsafeRelationName(relation)) continue;
      if (groupIndex && !isRootGroup(group)) {
        try {
          const resolved = await resolveGroupPath(group, groupIndex, cache.groups || {});
          if (resolved.matched) group = resolved.resolvedPath;
        } catch {
          // 正式写入路径负责返回解析错误；预失效阶段只处理可确定的现有 relation。
          continue;
        }
      }
      const existing = cache.groups[group]?.hot_relations.find((entry) => entry.text === relation);
      if (existing?.ftsIds?.length) {
        existing.ftsIndexComplete = false;
        ftsStatusInvalidated = true;
        ftsInvalidatedGroups.add(group);
      }
    }
    if (ftsStatusInvalidated) {
      // 批次 2：预失效改触达组批写（含惰性迁移）
      migrateLegacyRelationsCache(scope);
      getSharedOperationCoordinator().withMetadataCommitSync(scope, () => persistCacheShape(scope, cache as unknown as LegacyRelationsCacheShape, ftsInvalidatedGroups));
    }

    // 向量 entries 收集：FIX-4 起每条 item 只产出 1 个 entry（一份内容一条向量）
    interface EntryMeta {
      itemIdx: number;       // 对应 items 的下标
      relation: string;      // 对应的 relation text
      group: string;         // 对应的 group
    }
    const allEntries: { text: string; tags?: string[]; group?: string }[] = [];
    const entryMetas: EntryMeta[] = [];

    // 记录每条 item 的 customTags（用于回写 relRec.tags 和透出 contentTags）
    const itemCustomTags: string[][] = [];
    const itemPriorFtsIds: string[][] = [];
    const itemPriorDenseIds: string[][] = [];

    /* REQ-20261230-004：批量里按组缓存旧正文（避免每条整组读盘）与按事件聚合正文变更条目
       （循环内只收集，循环后一次记账 —— recordEventChange 是覆盖写，逐条调只剩最后一条） */
    const priorKbCache = new Map<string, Record<string, string> | null>();
    const pendingDocChanges = new Map<string, Map<string, EventChangeEntry>>();

    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      // 与单条模式同口径：item.group 留空 → 落到根（`__root__` 保留键，见 import-path.ts）
      const rawItemGroup = String(item.group || '').replace(/^\/+|\/+$/g, '');
      const itemGroupFellBack = rawItemGroup.trim() === '';
      const group = normalizeGroupKeyForWrite(shardedAtEntry, itemGroupFellBack ? ROOT_GROUP_KEY : rawItemGroup);
      const relation = item.relation || '';
      const moduleInfo = item.module_info || '';

      // 校验（与单条模式一致）
      if (!group || !relation || !moduleInfo) {
        results.push({
          group: item.group || '',
          relation: relation || '(空)',
          evicted: null,
          skipped: true,
          skipReason: '缺少 group/relation/module_info 参数',
        });
        failed++;
        itemCustomTags.push([]);
        continue;
      }
      if (!String(moduleInfo).trim()) {
        results.push({
          group,
          relation,
          evicted: null,
          skipped: true,
          skipReason: 'module_info 内容不能为空',
        });
        failed++;
        itemCustomTags.push([]);
        continue;
      }
      if (!String(group).trim() || !String(relation).trim()) {
        results.push({
          group,
          relation,
          evicted: null,
          skipped: true,
          skipReason: 'group / relation 不能为空',
        });
        failed++;
        itemCustomTags.push([]);
        continue;
      }
      if (isUnsafeRelationName(relation)) {
        results.push({
          group,
          relation,
          evicted: null,
          skipped: true,
          skipReason: `relation 含非法路径字符，不能包含 "/"、"\\\\" 或 ".."`,
        });
        failed++;
        itemCustomTags.push([]);
        continue;
      }

      try {
        // Group 路径自动补全（对齐单条模式 executeSyncRelation:809-819）
        // ★ 根保留键由系统生成，不参与补全：否则首写时会得到"未匹配任何现有 Group"的噪音提示
        let resolvedGroup = group;
        if (groupIndex && !isRootGroup(group)) {
          const resolved = await resolveGroupPath(group, groupIndex, cache.groups || {});
          if (resolved.matched) {
            resolvedGroup = resolved.resolvedPath;
          }
          // 透出路径解析提示（自动补全 / 多候选歧义 / 部分匹配 / 未匹配），供调用方感知路径是否精确命中
          if (resolved.hint) hints.push(resolved.hint);
        }
        // 留空兜底必须可见（否则文档"悄悄"落进用户没指定的组）；整批只提示一次
        if (itemGroupFellBack && !groupFallbackHintPushed) {
          hints.push('💡 Group 为空，已落到根目录');
          groupFallbackHintPushed = true;
        }

        const relBefore = cache.groups[resolvedGroup]?.hot_relations.find((r) => r.text === relation);
        itemPriorFtsIds[i] = [...(relBefore?.ftsIds ?? [])];
        itemPriorDenseIds[i] = relationDenseIds(relBefore);

        /*
         * 屏蔽文档拒绝同名覆盖写入（REQ-20261210-002）：批量通道此前会复用旧 relation 对象，
         * 新内容写完仍继承 hidden —— 用户以为"重写一篇"，实际还是搜不到。与单条同口径。
         */
        if (relBefore?.visibilityOverride === 'hidden' && relBefore.blockedAt !== undefined) {
          results.push({
            group: resolvedGroup,
            relation,
            evicted: null,
            skipped: true,
            skipReason: 'DOC_BLOCKED: 文档已被屏蔽，不能同名覆盖写入（请改名另写，或由人工在 Web「分类」页解除）',
          });
          failed++;
          itemCustomTags.push([]);
          continue;
        }

        // 分类校验与单条同口径：失败只影响本条（S-01 §5.2）
        const lifecycleCheck = precheckLifecycle({
          scope,
          group: resolvedGroup,
          relation,
          existing: relBefore,
          locked: relBefore?.isImported === true,
          lifecycle: item.lifecycle,
          ttlDays: item.ttl_days,
          eventId: item.event,
          now: Date.now(),
          events: eventsSnapshot,
          governance: governanceSnapshot,
        });
        if (!lifecycleCheck.ok) {
          results.push({
            group: resolvedGroup,
            relation,
            evicted: null,
            skipped: true,
            skipReason: `${lifecycleCheck.code}: ${lifecycleCheck.message}`,
          });
          failed++;
          itemCustomTags.push([]);
          continue;
        }

        /** 改字段前的档位（hidden 条目补摘旧索引用它，写死 full 会让 fts-only→hidden 漏摘） */
        const previousVisibilityForItem: Visibility = relBefore
          ? resolveVisibility({
              relation: relBefore,
              lookupEvent: (id) => eventsById.get(id) ?? null,
              lookupType: (id) => typesById.get(id) ?? null,
            }).mode
          : 'full';

        /* REQ-20261230-004：正文 diff 需要写前的旧正文（按组缓存，不落盘、用完即弃）。
           null = 旧正文读不到（不能当成「新文档」记 add）；'' = 确实没有旧正文 */
        let priorKb = priorKbCache.get(resolvedGroup);
        if (priorKb === undefined) {
          try {
            priorKb = readJson<Record<string, string>>(getLocalKbDir(scope, resolvedGroup)) ?? {};
          } catch {
            priorKb = null;
          }
          priorKbCache.set(resolvedGroup, priorKb);
        }
        const previousContent: string | null = priorKb === null
          ? null
          : (typeof priorKb[relation] === 'string' ? priorKb[relation]! : '');
        const result = syncSingleRelation(cache, scope, resolvedGroup, relation, moduleInfo);
        if (priorKb) priorKb[relation] = moduleInfo; // 同批重复同名文档：后者以已写内容为旧文
        bulkTouchedGroups.add(resolvedGroup);
        const moduleInfoWarning = moduleInfoOverLimitNotice(moduleInfo.length);
        /* 成员文档正文修改 → 收集正文级 diff（不存旧正文），循环后按事件一次记账 */
        if (lifecycleCheck.summary.lifecycle === 'event' && lifecycleCheck.summary.eventId) {
          const entry = previousContent === null
            ? null
            : docContentEntry(resolvedGroup, relation, previousContent, moduleInfo);
          if (previousContent === null) {
            console.warn(`[events] 旧正文读取失败，跳过正文变更记录（${resolvedGroup}/${relation}）`);
          } else if (entry) {
            const eventId = lifecycleCheck.summary.eventId;
            let byPath = pendingDocChanges.get(eventId);
            if (!byPath) {
              byPath = new Map();
              pendingDocChanges.set(eventId, byPath);
            }
            byPath.set(entry.path, entry);
          }
        }

        // 文档级自定义 tag 持久化到 KB 层（与单条模式一致）
        const customTags = parseContentTags(item.tags);
        itemCustomTags.push(customTags);
        const groupData = cache.groups[resolvedGroup];
        const relRec = groupData?.hot_relations.find((r) => r.text === relation);
        if (relRec) {
          applyLifecyclePlan(relRec, lifecycleCheck.plan);
          /*
           * 文档不再是事件文档（改成 wiki / temp / 解绑）必须清残留 override，
           * 与单条路径 `executeSyncRelation` 同口径；否则批量转换会留下悬空 hidden，
           * 文档看起来是普通 wiki，实际永久搜不到。
           */
          const isEventDoc = lifecycleCheck.summary.lifecycle === 'event'
            && Boolean(lifecycleCheck.summary.eventId);
          if (!isEventDoc) delete relRec.visibilityOverride;
          if (customTags.length > 0) relRec.tags = customTags;
          else delete relRec.tags;
          // 落点来源留痕（REQ-20261021-001）：逐 item 判定，缺省即 explicit
          if (itemGroupFellBack) relRec.groupSource = 'scope-fallback';
          else delete relRec.groupSource;

          /*
           * 有效档位必须在 lifecycle 落定、override 清理之后算：它决定本条
           * 到底写 dense / 只写 FTS / 两边都不写。cache 尚未落盘，因此这里
           * 用内存 relRec + 一次性 lookups，而不是会重新读盘的批量 API。
           */
          itemVisibility[i] = resolveVisibility({
            relation: relRec,
            lookupEvent: (id) => eventsById.get(id) ?? null,
            lookupType: (id) => typesById.get(id) ?? null,
          }).mode;
        } else {
          itemVisibility[i] = 'full';
        }

        // 收集 dense entries：只有 full 且 vector=true 才写；hidden / fts-only 跳过 dense
        //
        // FIX-4：一份内容一条向量，自定义标签存 `tags` 数组；内建 `ki-search` 与
        // `ki-relation` 都不再写入（后者随路径本地匹配一起取消）。
        if (vector && itemVisibility[i] === 'full') {
          allEntries.push({ text: moduleInfo, tags: customTags });
          entryMetas.push({ itemIdx: i, relation, group: resolvedGroup });
        }
        // hidden：新索引不写，但**旧索引必须摘**（#135；实际摘除在阶段 4 落盘后）
        if (itemVisibility[i] === 'hidden') {
          hiddenToPrune.push({ group: resolvedGroup, relation, from: previousVisibilityForItem });
        }

        results.push({
          group: resolvedGroup,
          relation,
          evicted: result.evicted,
          contentTags: customTags,
          lifecycle: lifecycleCheck.summary.lifecycle,
          lifecycleSource: lifecycleCheck.summary.source,
          ...(lifecycleCheck.summary.expiresAt !== undefined ? { expiresAt: lifecycleCheck.summary.expiresAt } : {}),
          ...(lifecycleCheck.summary.ttlDays !== undefined ? { ttlDays: lifecycleCheck.summary.ttlDays } : {}),
          ...(lifecycleCheck.summary.eventId ? { eventId: lifecycleCheck.summary.eventId } : {}),
          visibility: itemVisibility[i],
          ...(itemVisibility[i] === 'hidden'
            ? { visibilitySkipped: true, visibilityReason: '不可检索（跟随阶段或用户指定），跳过 dense/FTS 写入' }
            : {}),
          ...(moduleInfoWarning ? { warning: moduleInfoWarning } : {}),
        });
      } catch (err) {
        // 单条 syncSingleRelation 异常不中断整个批量（对齐 syncBatch 的容错策略）
        results.push({
          group,
          relation,
          evicted: null,
          skipped: true,
          skipReason: `写入异常：${(err as Error).message}`,
        });
        failed++;
        itemCustomTags.push([]);
      }
    }

    /* 循环后按事件一次记账：本批改同一事件的多篇成员文档都保留在一条记录里 */
    for (const [eventId, byPath] of pendingDocChanges) {
      recordEventChange(scope, eventId, { kind: 'doc-content', entries: [...byPath.values()] });
    }

    // ─── 阶段 1.5：同批重复 (group, relation) 去重 ───
    // 同批出现同 group+relation（module_info 可能不同）时，后一条覆盖前一条
    // （对齐单条「重复 sync = 更新」语义）。前一条的向量 entries 剔除，避免：
    //   1) 两次写入产生两个不同 docId 的孤儿向量；
    //   2) 后一条 stale 清理按自己的 newContentIds 误删前一条刚写入的向量（M1）。
    let filteredEntries = allEntries;
    let filteredMetas = entryMetas;
    // 被去重覆盖的条目下标集合：独立于 vectorReason 跟踪，供顶层 vectorStored 计算区分
    // 「去重覆盖」（非失败）与「部分/全部失败」（失败）——避免二者混用导致顶层误判。
    const dedupCovered = new Set<number>();
    if (vector) {
      const lastIdxByRel = new Map<string, number>();
      for (let i = 0; i < results.length; i++) {
        if (results[i].skipped) continue;
        lastIdxByRel.set(`${results[i].group}\u0000${results[i].relation}`, i);
      }
      const keep = new Array<boolean>(entryMetas.length).fill(true);
      for (let i = 0; i < entryMetas.length; i++) {
        const m = entryMetas[i];
        if (results[m.itemIdx]?.skipped) continue;
        if (lastIdxByRel.get(`${m.group}\u0000${m.relation}`) !== m.itemIdx) {
          keep[i] = false;
          dedupCovered.add(m.itemIdx);
        }
      }
      if (dedupCovered.size > 0) {
        filteredEntries = allEntries.filter((_, i) => keep[i]);
        filteredMetas = entryMetas.filter((_, i) => keep[i]);
        // 被覆盖的条目标记未独立写向量（内容向量由批次内后一条覆盖写入）
        for (const i of dedupCovered) {
          if (results[i] && !results[i].skipped) {
            results[i].vectorStored = false;
            results[i].vectorReason = '批次内存在同 group/relation 的后续条目，内容向量由后续条目覆盖写入';
          }
        }
      }
    }

    // ─── 阶段 2：批量向量写入（一次 embedding HTTP + 一次 worker upsert） ───
    let vectorStored = false;
    let vectorizationStopReason: VectorizationStopReason | undefined;
    if (vector && filteredEntries.length > 0) {
      try {
        const avail = await ensureVectorAvailable();
        if (!avail.available) {
          vectorizationStopReason = {
            kind: 'provider-unavailable',
            code: 'VECTOR_UNAVAILABLE',
            phase: 'embedding',
            reason: avail.reason || '向量服务不可用',
          };
          // 向量服务不可用：所有需要 dense 的 item 标记未写入，但不阻塞 KB 层
          for (let i = 0; i < results.length; i++) {
            if (results[i].skipped || results[i].visibilitySkipped) continue;
            // fts-only 本来就不写 dense，不应被当成向量失败
            if (results[i].visibility === 'fts-only') continue;
            if (results[i].vectorReason) continue; // 已被去重标记，不再覆盖
            results[i].vectorStored = false;
            results[i].vectorReason = avail.reason || '向量服务不可用';
          }
        } else {
          const bulkResult = await vectorBulkStore({ scope, entries: filteredEntries });
          vectorizationStopReason = bulkResult.stopReason;

          // ─── 阶段 3：拆分结果 + 回写 memoryId/memoryIds ───
          // FIX-4：一份内容只有一条向量，memoryId 即该条 docId；memoryIds 保留为单元素
          // 数组（兼容只读 memoryIds 的旧消费方）。
          const itemContentIds: Map<number, { searchId?: string; allIds: string[] }> = new Map();
          const itemContentAllOk: Map<number, boolean> = new Map();

          for (let j = 0; j < bulkResult.results.length; j++) {
            const r = bulkResult.results[j];
            const meta = filteredMetas[j];
            if (!meta) continue;

            const entry = itemContentIds.get(meta.itemIdx) ?? { allIds: [] };
            if (r.success && r.memoryId) {
              entry.allIds.push(r.memoryId);
              entry.searchId = r.memoryId;
            }
            itemContentIds.set(meta.itemIdx, entry);
            itemContentAllOk.set(meta.itemIdx, (itemContentAllOk.get(meta.itemIdx) ?? true) && r.success);
          }

          // 收集待删除的 stale docId（聚合一次 vectorDelete，避免 N 次串行删除稀释批量性能收益）
          const staleIdsToDelete: string[] = [];

          // 回写到 cache
          for (const [itemIdx, ids] of itemContentIds) {
            // 使用 results[itemIdx].group（已经过 resolveGroupPath 补全，非原始 item.group）
            const group = results[itemIdx].group;
            const relation = results[itemIdx].relation;
            const groupData = cache.groups[group];
            const rel = groupData?.hot_relations.find((r) => r.text === relation);
            if (rel) {
              // 保留旧 FTS ID 时显式维持 incomplete；只有旧 ID 已清空才移除状态。
              if (rel.ftsIds?.length) rel.ftsIndexComplete = false;
              else delete rel.ftsIndexComplete;
              const allOk = itemContentAllOk.get(itemIdx) ?? true;
              if (allOk) {
                // 本次内容向量全部写入成功，才清理旧 tag 向量（对齐单条模式 #M1 数据守恒）。
                // 部分失败时保留旧向量，避免「删旧丢新」：新 tag 未写成功却把旧 tag 向量删了。
                // FIX-4：一份内容一个 docId（tag 已不参与），旧的多 tag 向量会被清掉
                const newContentIds = new Set([generateDocId(items[itemIdx].module_info, scope)]);
                const priorIds = rel.memoryIds ?? [];
                staleIdsToDelete.push(...priorIds.filter((id) => id && !newContentIds.has(id)));
              }

              if (ids.allIds.length > 0) {
                rel.memoryIds = ids.allIds;
              }
              if (ids.searchId) {
                rel.memoryId = ids.searchId;
              }
            }
            // 透出向量写入状态：有内容 entry 即视为已写入（对齐单条 vectorWriteBack「非全部失败即 stored」语义）
            if (results[itemIdx] && !results[itemIdx].skipped && !results[itemIdx].vectorReason) {
              results[itemIdx].vectorStored = ids.allIds.length > 0;
              if (ids.allIds.length === 0) {
                results[itemIdx].vectorReason = '向量内容写入全部失败';
              } else if (itemContentAllOk.get(itemIdx) === false) {
                // 有成功但存在失败 entry（ki-search 或自定义 tag 有缺失）：
                // 主内容仍可召回，但部分 tag 向量缺失；已保留旧向量，标记 reason 供调用方感知
                results[itemIdx].vectorReason = `部分内容向量写入失败，已保留旧向量（ki restore ${scope} --rebuild-vector 可恢复）`;
              }
            }
          }

          // 聚合一次删除 stale 向量（先写后删，写失败不删旧，保持数据守恒）
          if (staleIdsToDelete.length > 0) {
            try {
              await vectorDelete({ scope, ids: staleIdsToDelete });
            } catch {
              // 旧 tag 清理失败不影响主流程（仅可能残留孤儿向量，delete 时 search 兜底可清）
            }
          }

          // ★ 从 FTS-only 切到 dense：逐条清理旧全文索引（REQ-20261113-002，单条路径同口径）。
          // 条件用 vectorStored：该条内容向量确实写入成功；dense 没写成的条目保留旧 FTS，
          // 避免内容在新旧两套索引里同时不存在。单条失败不中断整批（逐条记入结果）。
          for (let i = 0; i < results.length; i++) {
            if (results[i].skipped || results[i].vectorStored !== true) continue;
            const priorFtsIds = itemPriorFtsIds[i] ?? [];
            if (priorFtsIds.length === 0) continue;
            const rel = cache.groups[results[i].group]?.hot_relations.find((r) => r.text === results[i].relation);
            if (!rel) continue;
            const cleaned = await cleanupStaleFtsIds({ scope, rel, staleIds: priorFtsIds });
            if (cleaned.removed > 0) results[i].ftsRemoved = cleaned.removed;
            if (cleaned.failed > 0) {
              results[i].ftsCleanupFailed = cleaned.failed;
              results[i].ftsCleanupReason = cleaned.reason;
            }
          }

          // 检查是否有 item 的向量全部失败（无任何成功 entry）
          const failedItems = new Set<number>();
          for (let j = 0; j < bulkResult.results.length; j++) {
            if (!bulkResult.results[j].success) {
              const meta = filteredMetas[j];
              if (meta) failedItems.add(meta.itemIdx);
            }
          }
          // 标记全部失败的 item（该 item 的所有 entry 都失败）
          for (const itemIdx of failedItems) {
            const contentIds = itemContentIds.get(itemIdx);
            if (!contentIds || contentIds.allIds.length === 0) {
              if (results[itemIdx] && !results[itemIdx].skipped && !results[itemIdx].vectorReason) {
                results[itemIdx].vectorStored = false;
                results[itemIdx].vectorReason = '向量写入全部失败';
              }
            }
          }

          // 顶层 vectorStored：排除 skipped 与去重覆盖条目后，
          // 所有条目都必须「完全成功」（vectorStored=true 且无失败 reason）才为 true。
          // 任一「部分失败」（vectorStored=true 但带 vectorReason）或「全部失败」→ false。
          const activeItems = results.filter((r, i) => (
            !r.skipped && !dedupCovered.has(i) && r.visibility === 'full'
          ));
          vectorStored =
            activeItems.length > 0 &&
            activeItems.every((r) => r.vectorStored === true && !r.vectorReason);
        }
      } catch (err) {
        // 向量批量写入异常：不阻塞 KB 层，标记所有未跳过 item
        const reason = (err as Error).message;
        vectorizationStopReason = {
          kind: 'unknown',
          code: (err as Error & { code?: string }).code ?? (err as Error).name ?? 'UNKNOWN',
          phase: 'embedding',
          reason,
        };
        for (let i = 0; i < results.length; i++) {
          if (results[i].skipped || results[i].visibilitySkipped) continue;
          if (results[i].visibility === 'fts-only') continue;
          if (results[i].vectorReason) continue; // 已被去重标记，不再覆盖
          results[i].vectorStored = false;
          results[i].vectorReason = reason;
        }
      }
    }

    let fullTextStored = false;
    /**
     * 写入 FTS-only 条目：`vector=false` 时是所有非 hidden 条目；`vector=true`
     * 时只有有效档位为 fts-only 的条目。按既有数据守恒口径，FTS 写成功后才清旧 dense。
     */
    const writeFtsItems = async (indices: number[]): Promise<void> => {
      const denseCleanupItems: { index: number; key: string; ids: string[] }[] = [];
      for (const i of indices) {
        if (results[i].skipped || results[i].visibilitySkipped) continue;
        const fullText = await fullTextWriteBack({
          scope,
          group: results[i].group,
          relation: results[i].relation,
          moduleInfo: items[i].module_info,
          tags: items[i].tags,
          previousIds: itemPriorFtsIds[i],
        });
        const rel = cache.groups[results[i].group]?.hot_relations.find((r) => r.text === results[i].relation);
        if (rel) {
          rel.ftsIds = fullText.ids;
          rel.ftsIndexComplete = fullText.stored;
          if (fullText.stored) {
            denseCleanupItems.push({
              index: i,
              key: `${results[i].group}\u0000${results[i].relation}`,
              ids: itemPriorDenseIds[i] ?? [],
            });
          }
        }
        results[i].fullTextStored = fullText.stored;
        if (fullText.reason) results[i].fullTextReason = fullText.reason;
      }
      const cleanupKeys = new Set(denseCleanupItems.map((item) => item.key));
      const protectedIds = referencedDenseIds(cache, cleanupKeys);
      const candidates = [...new Set(denseCleanupItems.flatMap((item) => item.ids).filter((id) => !protectedIds.has(id)))];
      let failedDenseIds = new Set<string>();
      if (candidates.length > 0) {
        try {
          const deleted = await vectorDelete({ scope, ids: candidates });
          // vectorDelete 已把 NOT_FOUND 视为幂等成功，并只在无法逐条归因时保守返回全部 id
          failedDenseIds = new Set(deleted.failedIds);
        } catch {
          failedDenseIds = new Set(candidates);
        }
      }
      for (const item of denseCleanupItems) {
        const rel = cache.groups[results[item.index].group]?.hot_relations.find((entry) => entry.text === results[item.index].relation);
        if (!rel) continue;
        const remaining = item.ids.filter((id) => failedDenseIds.has(id) && !protectedIds.has(id));
        setRelationDenseIds(rel, remaining);
        if (remaining.length > 0) {
          const reason = `旧 dense 索引清理失败 ${remaining.length} 条`;
          results[item.index].fullTextReason = [results[item.index].fullTextReason, reason].filter(Boolean).join('；');
        }
      }
      for (const i of indices) {
        if (results[i].skipped || results[i].visibilitySkipped) continue;
        if (denseCleanupItems.some((item) => item.index === i)) continue;
        const rel = cache.groups[results[i].group]?.hot_relations.find((entry) => entry.text === results[i].relation);
        if (rel) setRelationDenseIds(rel, itemPriorDenseIds[i] ?? []);
      }
    };

    if (!vector) {
      const ftsIndices = results
        .map((r, i) => ({ r, i }))
        .filter(({ r }) => !r.skipped && !r.visibilitySkipped)
        .map(({ i }) => i);
      await writeFtsItems(ftsIndices);
      const active = results.filter((r) => !r.skipped && !r.visibilitySkipped);
      fullTextStored = active.length > 0 && active.every((r) => r.fullTextStored === true);
    } else {
      // 混合批次：full 走 dense，fts-only 只写 FTS，hidden 两边都不写
      const ftsIndices = results
        .map((r, i) => ({ r, i }))
        .filter(({ r }) => !r.skipped && !r.visibilitySkipped && r.visibility === 'fts-only')
        .map(({ i }) => i);
      if (ftsIndices.length > 0) await writeFtsItems(ftsIndices);
    }

    // ─── 阶段 4：落盘 cache（批次 2：惰性迁移 + 触达组批写）───
    migrateLegacyRelationsCache(scope);
    getSharedOperationCoordinator().withMetadataCommitSync(scope, () => persistCacheShape(scope, cache as unknown as LegacyRelationsCacheShape, bulkTouchedGroups));

    /*
     * hidden 条目补摘旧索引（事件 #135）：必须在落盘之后 —— `applyVisibility` 会重新读盘，
     * 早于落盘读到的是旧 Relation（新写下的 memoryIds/ftsIds 还不在盘上，摘不掉）。
     * 失败不中断整批：applyVisibility 已把明细写进 `.visibility-failures.json`，可重试。
     */
    for (const h of hiddenToPrune) {
      try {
        const applied = await applyVisibility({ scope, group: h.group, relation: h.relation, to: 'hidden', from: h.from });
        if (applied.failed.length > 0) {
          hints.push(`⚠ ${h.group}/${h.relation} 的旧索引未能完全摘除（${applied.failed.join(',')}），可能仍被检索到`);
        }
      } catch (err) {
        hints.push(`⚠ ${h.group}/${h.relation} 旧索引摘除失败：${(err as Error).message}`);
      }
    }

    // ─── 阶段 5：各自 wiki 写回（文件路径不同，无冲突） ───
    for (let i = 0; i < items.length; i++) {
      if (results[i].skipped) continue;
      // 使用 results[i].group（已经过 resolveGroupPath 补全，非原始 item.group）
      const group = results[i].group;
      const relation = results[i].relation;
      const moduleInfo = items[i].module_info;
      try {
        const wikiResult = writeBackToWiki(scope, group, relation, moduleInfo);
        results[i].wikiSynced = wikiResult.synced;
        if (wikiResult.synced) {
          results[i].wikiFile = wikiResult.file;
        } else {
          results[i].wikiReason = wikiResult.reason;
        }
      } catch {
        results[i].wikiSynced = false;
      }
    }

    const skippedCount = results.filter((r) => r.skipped).length;
    const succeeded = results.length - skippedCount;
    const visibilitySkipped = results.filter((r) => r.visibilitySkipped === true).length;

    if (process.env.KI_DAEMON_OWNER !== '1') await closeFtsEngine(scope);
    const response = {
      scope,
      total: items.length,
      succeeded,
      failed,
      skipped: skippedCount,
      ...(visibilitySkipped > 0 ? { visibilitySkipped } : {}),
      results,
      vectorStored,
      ...(vector ? {} : { fullTextStored }),
      ...(hints.length > 0 ? { hints } : {}),
    };
    if (vectorizationStopReason) {
      return {
        ok: false,
        error: `批量向量化已停止（${vectorizationStopReason.code}）：${vectorizationStopReason.reason}`,
        ...response,
        stopReason: vectorizationStopReason,
      };
    }
    return { ok: true, ...response };
  } catch (err) {
    return { ok: false, error: (err as Error).message };
  }
}

export async function executeBulkSyncRelation(params: {
  scope?: string;
  items: BulkSyncItem[];
  vector?: boolean;
}): Promise<BulkSyncRelationResult> {
  // timeoutMs=0：批量回写逐条向量化，条目多时远超固定客户端超时。
  if (shouldUseDaemonClient()) return callDaemon<BulkSyncRelationResult>('bulk-sync-relation', params, 0);
  try {
    return await withScopeWriteLock(resolveScope(loadConfig(), params.scope), 'bulk-sync-relation', () => executeBulkSyncRelationLocal(params));
  } catch (error) {
    return { ok: false, error: (error as Error).message };
  }
}

export type SyncRelationResult =
  | { ok: true; scope: string;
  /**
   * 实际落盘的 Group 路径（REQ-20261123-003）。
   *
   * 与入参的区别：入参留空会落到根保留键 `__root__`，首尾斜杠会被剥掉。
   * MCP 工具层据此拼「打开该文档」的链接 —— 用入参会生成打不开的地址。
   */
  group: string;
  relation: string; /** @deprecated 兼容保留，恒为 null（存储层已取消逐出） */ evicted: string | null; hint?: string; vectorPending?: boolean; vectorStored?: boolean; contentTags?: string[]; vectorReason?: string; fullTextStored?: boolean; fullTextReason?: string; /** FTS-only → dense 切换时清掉的旧全文索引条数（无切换则不出现） */ ftsRemoved?: number; /** 旧全文索引清理失败条数（ID 已保留等待重试；不出现 = 全成功） */ ftsCleanupFailed?: number; /** 清理失败原因 / 未清理原因（如 dense 写入未成功） */ ftsCleanupReason?: string; wikiSynced?: boolean; wikiFile?: string; wikiReason?: string;
  /** 分类回显：AI 必须能知道自己写进去的是什么分类（否则写完自己也解释不了） */
  lifecycle?: string; expiresAt?: number; ttlDays?: number; eventId?: string; lifecycleSource?: string;
  /**
   * 本次写入后的有效档位（仅事件文档回显，REQ-20261207-001）。
   * AI 必须能核对「我指定的档位是否生效」以及「是 override 还是跟随阶段」。
   */
  visibility?: { mode: 'full' | 'fts-only' | 'hidden'; source: 'override' | 'event-stage' | 'lifecycle' | 'fallback' };
  /**
   * 档位切换时索引未能摘除的类别（hidden 专用）。
   *
   * **不能只打日志就返回成功**：索引还在 = 声明 hidden 却仍可能被检索到。
   * 与 `ki_event_edit memberVisibility` 的 `visibilityFailed` 同口径，调用方可据此提示重试。
   */
  visibilityFailed?: Array<{ kind: string; error: string }>;
  /** 正文超过建议上限（`RELATION_MODULE_INFO_WARN_CHARS`）时的提示；不拦截写入，未超限不出现 */
  warning?: string;
  /** 绑定事件时回显（AI 引用时用得到） */
  event?: { id: string; shortId: number; title: string } }
  | { ok: false; error: string; code?: string; details?: Record<string, unknown> };

// ─── 向量写入（一次批量 embed，await 完成后返回） ───

/**
 * 向量写入：一次 vectorBulkStore 批量写 ki-relation 路径向量 + ki-search 语义向量，
 * 并把 ki-search 条（index 1）的 docId 回写到 cache（供后续 delete 定位）。
 * 失败仅记日志，不抛，不阻塞主流程；返回 { stored, reason? } 供上层透出
 * 部分写入状态（cache/wiki 成功但向量未写时，调用方需要感知）。
 */
export async function vectorWriteBack(params: {
  relation: string;
  group: string;
  moduleInfo: string;
  scope: string;
  /** 文档内容自定义标签（无内置默认标签）；数组直传不拆逗号 */
  tags?: string | string[];
}): Promise<{ stored: boolean; reason?: string }> {
  const { relation, group, moduleInfo, scope, tags } = params;

  try {
    const avail = await ensureVectorAvailable();
    if (!avail.available) {
      console.warn(`[sync-relation] 向量服务不可用，跳过向量写入: ${avail.reason || ''}`);
      return { stored: false, reason: avail.reason || '向量服务不可用' };
    }

    const customTags = parseTagsParam(tags);
    // FIX-4：一份内容一条向量，自定义标签存数组（内建 ki-search / ki-relation 均不再写）
    const contentEntries = [{ text: moduleInfo, tags: customTags }];

    // 顺序：先写新向量，成功后再清旧向量，避免「先删后写」在写失败时丢内容向量（M2）
    const result = await vectorBulkStore({ scope, entries: contentEntries });

    // 写失败：不删任何旧向量，保持数据守恒（仅残留旧 tag 向量，delete 时 search 兜底可清）
    const failed = result.results.filter((r) => !r.success);
    if (failed.length === result.results.length) {
      return { stored: false, reason: failed[0]?.error || '向量写入全部失败' };
    }

    // 新向量写入成功（至少部分成功）后，清理旧自定义 tag 内容：
    // 删除「旧 memoryIds 中不在本次新 tag 集合」的 docId，避免修改 tags 后旧标签内容向量残留（#M1 数据守恒）
    // FIX-4：一份内容一个 docId（tag 不参与）→ 旧的多 tag 向量会被清掉
    const newContentIds = new Set([generateDocId(moduleInfo, scope)]);
    try {
      const priorCache = loadCacheShape(scope) as RelationsCache;
      const priorIds = priorCache?.groups?.[group]?.hot_relations?.find((r) => r.text === relation)?.memoryIds ?? [];
      const staleIds = priorIds.filter((id) => id && !newContentIds.has(id));
      if (staleIds.length > 0) {
        await vectorDelete({ scope, ids: staleIds });
      }
    } catch {
      // 旧 tag 清理失败不影响主流程（仅可能残留孤儿向量，delete 时 search 兜底可清）
    }

    // 内容向量的 docId 回写 cache：FIX-4 起一份内容只有一条向量，
    // memoryId 与 memoryIds 都指向它（memoryIds 保留数组形态兼容旧消费方）。
    const contentItems = result.results.filter((r) => r.success);
    const searchItem = result.results.find((r) => r.success);
    if (contentItems.length > 0 || searchItem) {
      try {
        const latestCache = loadCacheShape(scope) as RelationsCache;
        {
          const groupData = latestCache.groups[group];
          const rel = groupData?.hot_relations.find(r => r.text === relation);
          if (rel) {
            const allIds = contentItems.map((r) => r.memoryId).filter(Boolean) as string[];
            if (allIds.length > 0) {
              rel.memoryIds = allIds;
            }
            if (searchItem?.memoryId) {
              rel.memoryId = searchItem.memoryId;
            }
            migrateLegacyRelationsCache(scope);
            getSharedOperationCoordinator().withMetadataCommitSync(scope, () => persistCacheShape(scope, latestCache as unknown as LegacyRelationsCacheShape, new Set([group])));
          }
        }
      } catch {
        // memoryId 回写失败不影响主流程，delete 时用 search 兜底
      }
    }

    return { stored: true };
  } catch (err) {
    console.warn(`[sync-relation] 向量写入失败: ${(err as Error).message}`);
    return { stored: false, reason: (err as Error).message };
  }
}

async function executeSyncRelationLocal(params: SyncRelationParams): Promise<SyncRelationResult> {
  try {
    const { moduleInfo } = params;
    // scope 护栏：default 模式下缺省回退 default，strict 模式下强制显式且须注册
    const scope = resolveScope(loadConfig(), params.scope);
    /**
     * Group 留空 → 落到**根**（`ROOT_GROUP_KEY` 保留键，与 `ki import` 的根目录口径一致，
     * 见 lib/import-path.ts resolveGroupForSource：根下散文件归根）。
     * 前端写入页、MCP 工具、CLI 三处因此同口径：都不再因 group 为空而报错。
     * ⚠️ 不引入"空 group 键"：分片路径 `''.split('/')` 会被判非法抛错、
     * persistCacheShape 会静默丢空组、分片枚举收不到（写进去读不到）、
     * 路径向量撞同一 docId、/api/doc/list 的 `group=` 空值已被"全部文档"占用。
     */
    const rawGroup = String(params.group ?? '').replace(/^\/+|\/+$/g, '');
    const groupFellBack = rawGroup.trim() === '';
    // 用户不能自己写保留键：根只能由"Group 留空"到达，否则会以为建了个普通目录
    if (!groupFellBack && isRootGroup(rawGroup.trim()) && params.allowRootGroup !== true) {
      return { ok: false, error: `--group 不能使用保留名「${ROOT_GROUP_KEY}」；要写入根目录请留空 Group` };
    }
    // 记忆（REQ-20261224-004）：内置记忆分组只能经记忆服务写入，普通通道拒绝（内部通道传 internalMemoryWrite）
    if (isMemoryGroup(rawGroup) && params.internalMemoryWrite !== true) {
      return {
        ok: false,
        error: `--group 不能使用记忆保留组「${rawGroup}」；记忆内容请通过「知识治理 → 记忆」页或记忆目录导入维护`,
        code: MEMORY_ERR_GROUP_RESERVED,
      };
    }
    // 内置记忆标签（P-02）：普通写入显式携带一律报错，不静默丢弃
    if (params.internalMemoryWrite !== true) {
      try { assertNoReservedMemoryTags(parseTagsParam(params.tags)); }
      catch (err) { return { ok: false, error: (err as Error).message, code: (err as { code?: string }).code }; }
    }
    // 批次 2（护栏 #7）：组键归一（布局感知，见 normalizeGroupKeyForWrite；入口一次性判定）
    let group = normalizeGroupKeyForWrite(hasShardedLayout(scope), groupFellBack ? ROOT_GROUP_KEY : rawGroup);
    const relation = params.relation;

    if (!group || !relation || !moduleInfo) {
      return { ok: false, error: '单条模式需要 group/relation/module-info 参数' };
    }
    if (!String(moduleInfo).trim()) {
      return { ok: false, error: '--module-info 内容不能为空' };
    }
    if (!String(group).trim() || !String(relation).trim()) {
      return { ok: false, error: '--group / --relation 不能为空' };
    }
    // relation 名会直接作为 wiki 文件名，含 "/"、"\\"、".." 会破坏路径结构。
    // 在写入任何数据（cache / 向量 / wiki）之前直接拒绝，避免产生“cache/向量已写、
    // wiki 却静默跳过”的半成品状态。
    if (isUnsafeRelationName(relation)) {
      return { ok: false, error: `--relation 含非法路径字符，不能包含 "/"、"\\" 或 ".."：${relation}` };
    }

    validateScope(scope);
    assertNoPendingVectorMigration(scope);
    if (params.vector !== false) await assertVectorDimensionCompatible(scope);
    ensureScopeDir(scope);

    // 批次 2（W2）：双轨读
    let cache: RelationsCache;
    try {
      cache = loadCacheShape(scope) as RelationsCache;
    } catch (err) {
      return { ok: false, error: hasNoRelationsData(scope) ? 'relations-cache.json 不存在' : (err as Error).message };
    }

    // Group 路径提示：留空兜底必须始终可见（否则文档"悄悄"落进用户没指定的组），
    // 与自动补全/未匹配提示同一条 hint 通道，多条时用「；」拼接而不互相覆盖。
    let pathHint: string | undefined = groupFellBack
      ? '💡 Group 为空，已落到根目录'
      : undefined;
    const appendHint = (hint: string): void => {
      pathHint = pathHint ? `${pathHint}；${hint}` : hint;
    };
    const groupIndex = readGroupIndex(scope);
    // 根保留键由系统生成，不参与路径补全（否则会得到"未匹配任何现有 Group"的噪音提示）
    if (groupIndex && !isRootGroup(group)) {
      const resolved = await resolveGroupPath(group, groupIndex, cache.groups || {});
      if (resolved.matched && resolved.resolvedPath !== group) {
        appendHint(`💡 Group 路径已自动补全："${group}" → "${resolved.resolvedPath}"`);
      } else if (!resolved.matched && resolved.hint) {
        appendHint(resolved.hint);
      }
    }

    const existingRelation = cache.groups[group]?.hot_relations.find((r) => r.text === relation);

    /**
     * 分类校验必须在写任何数据之前（fail-fast）：否则校验失败会留下
     * 「local KB 已写、分类没落」的半成品，与 `--no-vector` 半成品状态同类。
     */
    const lifecycleCheck = precheckLifecycle({
      scope,
      group,
      relation,
      existing: existingRelation,
      locked: existingRelation?.isImported === true,
      lifecycle: params.lifecycle,
      ttlDays: params.ttlDays,
      eventId: params.eventId,
      now: Date.now(),
    });
    if (!lifecycleCheck.ok) {
      return {
        ok: false,
        error: lifecycleCheck.message,
        code: lifecycleCheck.code,
        ...(lifecycleCheck.details ? { details: lifecycleCheck.details } : {}),
      };
    }
    const lifecycleSummary: LifecycleSummary = lifecycleCheck.summary;

    /**
     * 文档屏蔽冲突（REQ-20261210-002）：屏蔽文档仍占 group + relation 名，
     * `syncSingleRelation` 会复用旧 relation 对象 —— 同名新内容写入后会**静默继承 hidden**，
     * 用户以为"重写一篇就恢复了"，实际仍是搜不到。必须在写任何数据之前拒绝。
     *
     * 豁免 `carryOver`（doc-move）：移动的是同一篇文档，不是"同名新文档"。
     * 解除屏蔽只在 Web「分类」页，本通道没有解除口子。
     */
    if (
      !params.carryOver
      && existingRelation?.visibilityOverride === 'hidden'
      && existingRelation.blockedAt !== undefined
    ) {
      return {
        ok: false,
        code: 'DOC_BLOCKED',
        error: `文档「${group}/${relation}」已被屏蔽（内容错误/过时），不能同名覆盖写入：`
          + '请改用新名称另写一篇，或由人工在 Web「分类」页解除屏蔽后再写入',
        details: {
          group,
          relation,
          blockedAt: existingRelation.blockedAt,
          ...(existingRelation.blockedReason ? { reason: existingRelation.blockedReason } : {}),
        },
      };
    }

    /*
     * `visibility` 只对事件文档有意义（绑定/覆盖到事件后才会落 override）。
     * 必须在写任何数据之前判定：否则先写正文再报错，会留下「正文已写、档位没落」的半成品。
     * daemon / 旧客户端可能传任意字符串，运行时也要校验（类型只在编译期有效）。
     */
    if (params.visibility !== undefined) {
      if (!['stage', 'searchable', 'hidden'].includes(params.visibility)) {
        return {
          ok: false,
          code: 'VISIBILITY_INVALID',
          error: `visibility 只能是 stage / searchable / hidden，收到「${String(params.visibility)}」`,
        };
      }
      if (lifecycleSummary.lifecycle !== 'event' || !lifecycleSummary.eventId) {
        return {
          ok: false,
          code: 'VISIBILITY_REQUIRES_EVENT',
          error: 'visibility 仅适用于事件文档：请同时传 lifecycle=event 与 event（或覆盖一个已绑定事件的文档）',
        };
      }
      /*
       * 已收口事件是定格记录：与 `setMemberVisibility` / 前端下拉同口径拒绝改档。
       * 覆盖已绑定文档时 lifecycle/event 可省略，precheck 的「keep」分支不会校验关闭状态，
       * 这里必须补一刀，否则「只改正文顺手改档」会绕过收口冻结。
       */
      const boundEvent = findEventIn(readAllEvents(scope), lifecycleSummary.eventId);
      if (!boundEvent) {
        return {
          ok: false,
          code: 'EVENT_NOT_FOUND',
          error: `事件 ${lifecycleSummary.eventId} 不存在（悬空引用），不能指定可见性；请重新绑定事件或改回 wiki`,
          details: { eventId: lifecycleSummary.eventId },
        };
      }
      if (isEventClosed(boundEvent) && !isChatEventBypassActive(scope, boundEvent.id)) {
        return {
          ok: false,
          code: 'EVENT_CLOSED',
          error: `事件「#${boundEvent.shortId} ${boundEvent.title}」已收口，不能再改可见性；如需修改请先「重新打开」`,
          details: { event: { id: boundEvent.id, shortId: boundEvent.shortId, title: boundEvent.title } },
        };
      }
    }

    const previousFtsIds = [...(existingRelation?.ftsIds ?? [])];
    const previousDenseIds = relationDenseIds(existingRelation);
    if (existingRelation && previousFtsIds.length > 0) {
      // syncSingleRelation 会先覆盖 local KB。先持久化失效状态，避免进程在 dense
      // 写入失败/中断后，让旧 FTS ID 因 legacy fallback 继续被误报为完整。
      existingRelation.ftsIndexComplete = false;
      migrateLegacyRelationsCache(scope);
      getSharedOperationCoordinator().withMetadataCommitSync(scope, () => persistCacheShape(scope, cache as unknown as LegacyRelationsCacheShape, new Set([group])));
    }
    /* REQ-20261230-004：正文 diff 需要写前的旧正文（不落盘、用完即弃）。
       null = 旧正文读不到（不能当成「新文档」记 add）；'' = 确实没有旧正文 */
    let previousContent: string | null = '';
    try {
      const kbBefore = readJson<Record<string, string>>(getLocalKbDir(scope, group));
      if (kbBefore && typeof kbBefore[relation] === 'string') previousContent = kbBefore[relation]!;
    } catch {
      previousContent = null;
    }
    const result = syncSingleRelation(cache, scope, group, relation, moduleInfo);

    // 文档级自定义 tag 持久化到 KB 层（relation.tags）：
    // 无论是否向量化都记录，供 rebuild-vector/restore 恢复 tag 向量、以及 /api/doc/list tag 过滤。
    // （向量化时 memoryIds 由 vectorWriteBack 回填；tags 在此统一写，避免两处不一致。）
    const customTags = parseTagsParam(params.tags);
    const groupData = cache.groups[group];
    const relRec = groupData?.hot_relations.find((r) => r.text === relation);
    /* 改字段前的有效档位：hidden 摘除要以它为 `from`（不能写死 full，fts-only 也要能摘） */
    const previousVisibility = relRec ? resolveVisibilityOfRelation(scope, relRec) : undefined;
    if (relRec) {
      applyLifecyclePlan(relRec, lifecycleCheck.plan);
      /*
       * 可见性指定（REQ-20261207-001）：显式传才改；`stage` = 清除指定。
       * · 文档不再是事件文档（改成 wiki / temp / 解绑）→ 必须清残留 override，
       *   否则判据仍返回原档位，留下一篇「界面是普通 wiki、实际永久搜不到」的孤儿（N2 同类）。
       * · 仍是事件文档且本次没传 → 保持原值（覆盖正文不应重置用户指定）。
       */
      const isEventDoc = lifecycleSummary.lifecycle === 'event' && Boolean(lifecycleSummary.eventId);
      if (!isEventDoc) {
        delete relRec.visibilityOverride;
      } else if (params.visibility !== undefined) {
        const override = params.visibility === 'searchable'
          ? 'full' as const
          : params.visibility === 'hidden' ? 'hidden' as const : undefined;
        if (override) relRec.visibilityOverride = override;
        else delete relRec.visibilityOverride;
      }
      if (customTags.length > 0) relRec.tags = customTags;
      else delete relRec.tags; // 无 tag 时移除字段（避免残留）
      // 落点来源留痕（REQ-20261021-001）：缺省即 explicit，只有兜底才落字段。
      if (groupFellBack) relRec.groupSource = 'scope-fallback';
      else delete relRec.groupSource;
      // 移动文档：把新相对路径登记进来（普通写入不传 ⇒ 保持「无来源」语义）
      if (params.sourcePath) relRec.sourcePath = params.sourcePath;

      /*
       * 移动文档的生命周期/可见性携带（#133）：必须在档位守卫之前落字段，
       * 否则 hidden 文档会先按 wiki 写 dense/FTS 再被「复制回去」，索引就脏了。
       * 这里不再走 precheckLifecycle 的校验 —— 调用方（doc-move）已在全只读预检中
       * 校验过事件存在/未收口；普通写入路径不会传 carryOver。
       */
      if (params.carryOver) {
        const c = params.carryOver;
        if (c.lifecycle) relRec.lifecycle = c.lifecycle; else delete relRec.lifecycle;
        if (c.eventId) relRec.eventId = c.eventId; else delete relRec.eventId;
        if (c.visibilityOverride) relRec.visibilityOverride = c.visibilityOverride;
        else delete relRec.visibilityOverride;
        if (c.blockedAt !== undefined) relRec.blockedAt = c.blockedAt; else delete relRec.blockedAt;
        if (c.blockedReason) relRec.blockedReason = c.blockedReason; else delete relRec.blockedReason;
        if (c.expiresAt !== undefined) relRec.expiresAt = c.expiresAt; else delete relRec.expiresAt;
        if (c.ttlDays !== undefined) relRec.ttlDays = c.ttlDays; else delete relRec.ttlDays;
      }
    }

    /**
     * ★ 档位守卫（S-03 §3.5）：hidden / fts-only 文档不能被写入路径重新索引回去。
     * hidden 写 dense 或 FTS 都会让「不可检索」失效；fts-only 写 dense 会让「仅全文」
     * 变成语义可召回（阶段语义被静默推翻，且没有任何测试会红）。
     */
    const visibility = resolveVisibilityOfRelation(scope, relRec);
    const hiddenByStage = visibility.mode === 'hidden';
    const ftsOnlyByStage = visibility.mode === 'fts-only';
    const writeFtsOnly = params.vector === false || ftsOnlyByStage;

    const fts = (writeFtsOnly && !hiddenByStage)
      ? await fullTextWriteBack({
          scope,
          group,
          relation,
          moduleInfo,
          tags: params.tags,
          previousIds: previousFtsIds,
        })
      : undefined;
    if (fts && relRec) {
      relRec.ftsIds = fts.ids;
      relRec.ftsIndexComplete = fts.stored;
      if (fts.stored) {
        const key = `${group}\u0000${relation}`;
        const protectedIds = referencedDenseIds(cache, new Set([key]));
        const candidates = previousDenseIds.filter((id) => !protectedIds.has(id));
        let failedIds = new Set<string>();
        if (candidates.length > 0) {
          try {
            const deleted = await vectorDelete({ scope, ids: candidates });
            // 同上：NOT_FOUND 属幂等成功，不再误判为"清理失败"而保留陈旧 memoryId
            failedIds = new Set(deleted.failedIds);
          } catch {
            failedIds = new Set(candidates);
          }
        }
        const remainingIds = candidates.filter((id) => failedIds.has(id));
        setRelationDenseIds(relRec, remainingIds);
        if (remainingIds.length > 0) {
          fts.reason = [fts.reason, `旧 dense 索引清理失败 ${remainingIds.length} 条`].filter(Boolean).join('；');
        }
      } else {
        // 新 FTS 未完整写入时保留旧 dense 数据，保证原内容仍可检索并可重试清理。
        setRelationDenseIds(relRec, previousDenseIds);
      }
    } else if (relRec && !relRec.ftsIds?.length) {
      // 没有 FTS ID 时清除无效的完整状态；若旧 FTS ID 尚存，保留前置写入的 false。
      delete relRec.ftsIndexComplete;
    }

    // WAL 持久化：FTS-only ID 与 relation 元数据同批落盘（批次 2：惰性迁移+触达组批写）。
    migrateLegacyRelationsCache(scope);
    getSharedOperationCoordinator().withMetadataCommitSync(scope, () => persistCacheShape(scope, cache as unknown as LegacyRelationsCacheShape, new Set([group])));

    // 向量写入（await 完成后再返回）：一次批量 embed 写 ki-relation + ki-search，
    // 并回写 ki-search 的 docId 到 cache 供 delete 定位。失败仅记日志，不阻塞主流程，
    // 但把写入结果透出到返回值（vectorStored/vectorReason），避免部分写入被静默吞掉。
    // 非向量化模式（vector=false）：FTS ID 已由 fullTextWriteBack 回写；此处只跳过
    // dense embedding 与 memoryId 回写，不应再描述为“仅写 KB 层”。
    let vec: { stored: boolean; reason?: string };
    if (writeFtsOnly || hiddenByStage) {
      vec = {
        stored: false,
        reason: hiddenByStage
          ? `阶段不可见（hidden），跳过索引写入${visibility.warning ? `；${visibility.warning}` : ''}`
          : ftsOnlyByStage
            ? '当前档位为 fts-only（仅全文），跳过 dense 向量写入'
            : '非向量化模式（--no-vector），不写 dense 向量',
      };
    } else {
      vec = await vectorWriteBack({ relation, group, moduleInfo, scope, tags: params.tags });
      /*
       * 向量（embedding）不可用自动降级全文检索（REQ-20261224-004 · P-10）：
       * 记忆页/普通写入在 AI 不可用时写入仍成功，但必须同时写 FTS-only 索引，
       * 否则「AI 不可用 → 降级全文」也搜不到刚写入的记忆。
       * 只在 dense 未写入成功且当时没有 FTS 索引时补写；后续 dense 成功会按既有逻辑清理旧 FTS。
       */
      if (!vec.stored && !relRec?.ftsIds?.length) {
        const fallbackFts = await fullTextWriteBack({
          scope,
          group,
          relation,
          moduleInfo,
          tags: params.tags,
          previousIds: previousFtsIds,
        });
        if (fallbackFts.stored && relRec) {
          relRec.ftsIds = fallbackFts.ids;
          relRec.ftsIndexComplete = true;
          // WAL 落盘：FTS ID 与 relation 元数据同批持久化（上面的持久化发生在本分支之前）
          migrateLegacyRelationsCache(scope);
          getSharedOperationCoordinator().withMetadataCommitSync(scope, () => persistCacheShape(scope, cache as unknown as LegacyRelationsCacheShape, new Set([group])));
        }
        const fallbackNote = fallbackFts.stored
          ? '已降级写入全文索引'
          : `全文索引降级失败（${fallbackFts.reason ?? '未知原因'}）`;
        vec = {
          stored: false,
          reason: vec.reason ? `${vec.reason}；${fallbackNote}` : fallbackNote,
        };
      }
    }

    // 覆盖写可能把旧索引带回来（之前是 full / 摘除曾失败）：补一次同步摘除。
    // `from` 用改字段前的有效档位：写死 full 会让 fts-only → hidden 的 FTS 摘除被跳过。
    let visibilityFailed: Array<{ kind: string; error: string }> | undefined;
    if (hiddenByStage && relRec) {
      try {
        const applied = await applyVisibility({ scope, group, relation, to: 'hidden', from: previousVisibility?.mode ?? 'full' });
        if (applied.failed.length > 0) {
          const details = applied.failedDetails.length > 0
            ? applied.failedDetails
            : applied.failed.map((kind) => ({ kind, error: '未提供失败原因' }));
          visibilityFailed = details.map((d) => ({ kind: String(d.kind), error: d.error }));
        }
      } catch (err) {
        // 兜底：`applyVisibility` 一般按类别吞错并返回 failedDetails；走到这里说明整段失败，
        // 无法细分是 dense 还是 fts，按一项未知类别上报（宁可多报，不能让"以为 hidden"过关）。
        visibilityFailed = [{ kind: 'unknown', error: (err as Error).message }];
      }
      if (visibilityFailed && visibilityFailed.length > 0) {
        appendHint(`⚠ ${visibilityFailed.length} 项索引未能摘除，声明不可检索但可能仍被搜到（已记录诊断，可在诊断页重试）`);
      }
    }

    // ★ 从 FTS-only 切到 dense：旧全文索引必须在 dense **写入成功之后**清理
    // （REQ-20261113-002）。上面只把 `ftsIndexComplete` 置 false 是不够的——检索链路不读
    // 该字段，记录仍在索引里，`--mode fulltext` 会继续返回旧版本正文。
    let ftsRemoved: number | undefined;
    let ftsCleanupFailed: number | undefined;
    let ftsCleanupReason: string | undefined;
    // fts-only 档位本身就走全文写入（旧 FTS 由 fullTextWriteBack 清理），不能按「dense 未写成」误报。
    if (params.vector !== false && !ftsOnlyByStage && previousFtsIds.length > 0) {
      if (!vec.stored) {
        // 顺序硬约束：dense 没写成就不清旧 FTS，否则内容在新旧两套索引里同时不存在。
        ftsCleanupReason = `dense 写入未成功（${vec.reason ?? '原因未知'}），已保留旧全文索引待下次写入清理`;
      } else {
        // ★ 必须用「重新读盘」的副本落盘：`vectorWriteBack` 自己 loadCacheShape → 回写
        // memoryIds → persist，函数开头那份 in-memory cache 已经落后于磁盘；拿它落盘会把
        // 刚写好的 memoryIds 冲掉（向量变孤儿、文档无法再按 ID 删除）。
        let latestCache: RelationsCache | undefined;
        try {
          latestCache = loadCacheShape(scope) as RelationsCache;
        } catch (err) {
          ftsRemoved = 0;
          ftsCleanupFailed = previousFtsIds.length;
          ftsCleanupReason = `旧全文索引清理失败（读取元数据失败）：${(err as Error).message}`;
        }
        const latestRel = latestCache?.groups?.[group]?.hot_relations.find((r) => r.text === relation);
        if (latestCache && latestRel) {
          const cleaned = await cleanupStaleFtsIds({ scope, rel: latestRel, staleIds: previousFtsIds });
          ftsRemoved = cleaned.removed;
          if (cleaned.failed > 0) {
            ftsCleanupFailed = cleaned.failed;
            ftsCleanupReason = cleaned.reason;
          }
          // 引擎里已删的 ID 必须同步落盘：只留内存会让重启后统计偏高，并让下次写入
          // 重复尝试删除一批不存在的 ID（幂等但产生噪音）。
          if (cleaned.removed > 0 || cleaned.failed > 0) {
            try {
              migrateLegacyRelationsCache(scope);
              getSharedOperationCoordinator().withMetadataCommitSync(scope, () => persistCacheShape(scope, latestCache as unknown as LegacyRelationsCacheShape, new Set([group])));
            } catch (err) {
              // 引擎侧已删、磁盘仍留着旧 ID：如实说明「删了但没记住」，不要谎报成一条都没清掉
              // （下次写入会再删一次，NOT_FOUND 幂等，可自愈）。
              ftsCleanupReason = [
                ftsCleanupReason,
                `旧全文索引已清理 ${cleaned.removed} 条，但元数据落盘失败：${(err as Error).message}`,
              ].filter(Boolean).join('；');
            }
          }
        }
      }
    }

    // Wiki 写回（容错，失败不阻塞）。移动文档跳过：文件已由调用方 rename 到位，
    // 这里再走写回链路会把用户文件用 KB 正文覆盖一遍（见 skipWikiWriteback 注释）。
    let wikiSynced: boolean | undefined;
    let wikiFile: string | undefined;
    let wikiReason: string | undefined;
    if (params.skipWikiWriteback) {
      wikiSynced = false;
      wikiReason = 'skipWikiWriteback：移动文档不重写源文件';
    } else {
      try {
        const wikiResult = writeBackToWiki(scope, group, relation, moduleInfo);
        wikiSynced = wikiResult.synced;
        if (wikiResult.synced) {
          wikiFile = wikiResult.file;
        } else {
          wikiReason = wikiResult.reason;
        }
      } catch {
        wikiSynced = false;
      }
    }

    // 透出实际写入的内容标签：只有用户自定义标签（内建 ki-search/ki-relation 已随
    // 797b56c 取消，一份内容一条向量，标签仅作 tags 数组存储，不再单独成条目）。
    const contentTags = customTags;
    const moduleInfoWarning = moduleInfoOverLimitNotice(moduleInfo.length);

    if (process.env.KI_DAEMON_OWNER !== '1') await closeFtsEngine(scope);

    // 惰性清理（S-04 §3.5）：写入收尾顺带清到期条目；失败不影响写入结果
    try {
      purgeExpired({ scope });
    } catch (err) {
      console.warn(`[trash] 到期清理失败（不影响写入结果）：${(err as Error).message}`);
    }

    /*
     * REQ-20261230-004：成员文档正文修改 → 记录正文级 diff（不存旧正文）。
     * carryOver（doc-move / 事件包恢复）是同一篇搬移或整包还原，不算正文修改。
     */
    if (
      !params.carryOver
      && lifecycleSummary.lifecycle === 'event'
      && lifecycleSummary.eventId
    ) {
      if (previousContent === null) {
        console.warn(`[events] 旧正文读取失败，跳过正文变更记录（${group}/${relation}）`);
      } else {
        recordDocContentChange(scope, lifecycleSummary.eventId, group, relation, previousContent, moduleInfo);
      }
    }

    return {
      ok: true,
      scope,
      // 落盘用的 group（已归一，留空落根时是 '__root__'）。MCP 工具层要用它拼文档链接，
      // **不要**改用 resolveGroupPath 的 resolvedPath —— 那只是提示，不改落点（见上方 hint 逻辑）。
      group,
      ...result,
      ...(pathHint ? { hint: pathHint } : {}),
      vectorPending: false,
      vectorStored: vec.stored,
      contentTags,
      ...(vec.reason ? { vectorReason: vec.reason } : {}),
      ...(fts ? { fullTextStored: fts.stored, ...(fts.reason ? { fullTextReason: fts.reason } : {}) } : {}),
      // FTS-only → dense 切换的清理结果（REQ-20261113-002 R8）：让人看得出「这次清掉了几条」，
      // 避免再次出现「看起来成功、实际留了一地旧索引」。
      ...(ftsRemoved !== undefined ? { ftsRemoved } : {}),
      ...(ftsCleanupFailed !== undefined ? { ftsCleanupFailed } : {}),
      ...(ftsCleanupReason ? { ftsCleanupReason } : {}),
      ...(wikiSynced !== undefined ? { wikiSynced } : {}),
      ...(wikiFile ? { wikiFile } : {}),
      ...(wikiReason ? { wikiReason } : {}),
      // 分类回显（S-01 §3.8）：AI 必须能解释「我没传分类，为什么它是临时」
      lifecycle: lifecycleSummary.lifecycle,
      lifecycleSource: lifecycleSummary.source,
      ...(lifecycleSummary.expiresAt !== undefined ? { expiresAt: lifecycleSummary.expiresAt } : {}),
      ...(lifecycleSummary.ttlDays !== undefined ? { ttlDays: lifecycleSummary.ttlDays } : {}),
      ...(lifecycleSummary.eventId ? { eventId: lifecycleSummary.eventId } : {}),
      ...(lifecycleSummary.event ? { event: lifecycleSummary.event } : {}),
      // 有效档位（REQ-20261207-001）：只对事件文档回显，AI 据此核对 override 是否生效
      ...(relRec && lifecycleSummary.lifecycle === 'event'
        ? { visibility: { mode: visibility.mode, source: visibility.source } }
        : {}),
      ...(visibilityFailed && visibilityFailed.length > 0 ? { visibilityFailed } : {}),
      // 超长提示（2026-11-26）：CLI 走 stderr、MCP 走本字段。不拦截写入，只让写入方感知
      // 「这条已经不适合再做单条关系」——批量通道同理（见 BulkSyncResultItem.warning）。
      ...(moduleInfoWarning ? { warning: moduleInfoWarning } : {}),
    };
  } catch (err) {
    return { ok: false, error: (err as Error).message };
  }
}

/**
 * 事件包恢复专用：**仅限已持 scope 写锁的内部调用方**（importEvents）；
 * 本函数不加锁，外部误用会绕过 scope 写锁与只读门禁。归属及可见性须在索引前携带，含已关闭事件。
 */
export function writeEventDocumentLocked(params: Pick<SyncRelationParams, "scope"|"group"|"relation"|"moduleInfo"|"tags"|"vector"|"carryOver"|"skipWikiWriteback">) {
  return executeSyncRelationLocal(params);
}

export async function executeSyncRelation(params: SyncRelationParams): Promise<SyncRelationResult> {
  if (shouldUseDaemonClient()) return callDaemon<SyncRelationResult>('sync-relation', params);
  try {
    return await withScopeWriteLock(resolveScope(loadConfig(), params.scope), 'sync-relation', () => executeSyncRelationLocal(params));
  } catch (error) {
    return { ok: false, error: (error as Error).message };
  }
}

/**
 * 记忆服务专用写入原语（REQ-20261224-004）：受信写入 `__memory__` 组并携带内置记忆标签。
 *
 * - 必须先经记忆服务校验与序列化再调用；普通入口不会走到这里（普通通道对
 *   `__memory__` 组与 `ki-mem-internal-v1` 标签均做硬拦截）；
 * - 固定 lifecycle=wiki 长期保留；跳过 daemon 路由（由记忆服务自身持写锁）。
 */
export async function writeMemoryRelation(params: {
  scope: string;
  group: string;
  relation: string;
  moduleInfo: string;
  /** 数组直传（记忆标签值含编码字符与逗号风险，禁止 join/split 往返） */
  tags: string | string[];
}): Promise<SyncRelationResult> {
  if (!isMemoryGroup(params.group) || !parseTagsParam(params.tags).includes(MEMORY_TAG)) {
    throw new Error('writeMemoryRelation 仅限记忆保留组与内置记忆标签（内部受信通道）');
  }
  const scope = resolveScope(loadConfig(), params.scope);
  return executeSyncRelationLocal({
    scope,
    group: params.group,
    relation: params.relation,
    moduleInfo: params.moduleInfo,
    tags: Array.isArray(params.tags) ? params.tags.join(',') : params.tags,
    lifecycle: 'wiki',
    internalMemoryWrite: true,
  });
}

// ─── CLI ───

const program = new Command();

program
  .name('sync-relation')
  .showHelpAfterError()
  .description('关系回写：写入缓存 + 本地 KB')
  .option('-s, --scope <scope>', '项目隔离标识（default 模式可省略，默认 default；strict 模式必填）')
  .option('-g, --group <group>', 'Group 路径（单条模式）；留空则写入「根」目录（对齐 ki import 的根目录口径）')
  .option('-r, --relation <relation>', 'Relation 描述文本（单条模式）')
  .option('--module-info <moduleInfo>', '模块信息 Markdown（单条模式）')
  .option('-i, --input <input>', 'JSON 输入文件路径（批量模式）')
  .option('--tags <tags>', '文档内容自定义标签（逗号分隔多个，如 api,auth）；不再有内置默认标签')
  .option('--no-vector', 'FTS-only 模式：不调用 embedding，不写 dense 向量；写入独立全文 Collection，可被 fulltext 检索')
  .action(async (opts) => {
    // REQ-10：超长 module-info 输出警告，不自动切分（保持单条关系语义）。
    // 文案与 MCP 返回体的 `warning` 字段共用 `moduleInfoOverLimitNotice`——CLI 与 MCP 各写一份
    // 必然漂移（阈值 2026-11-26 由 1000 上调至 4000，口径见该常量注释）。
    const moduleInfoNotice = opts.moduleInfo ? moduleInfoOverLimitNotice(opts.moduleInfo.length) : undefined;
    if (moduleInfoNotice) console.error(`警告: --module-info ${moduleInfoNotice}`);
    // 非向量化模式（--no-vector → opts.vector=false）
    const vector = opts.vector !== false;
    // 批量模式
    if (opts.input) {
      try {
        if (vector) {
          // 向量化批量模式：走 executeBulkSyncRelation（一次 embed + 一次 worker upsert）
          const items = readBulkInput(opts.input);
          const result = await executeBulkSyncRelation({ scope: opts.scope, items, vector: true });
          output(result as unknown as Record<string, unknown>);
          await closeEngine();
          if (!result.ok) process.exit(1);
        } else {
          // 非向量化模式也必须走 executeBulkSyncRelation：虽然不打开 zvec，
          // 仍会读改写 relations-cache / local KB / wiki，不能在客户端绕过
          // daemon 的 scope 队列与其他 import/sync 并发执行。
          const items = readBulkInput(opts.input);
          const result = await executeBulkSyncRelation({ scope: opts.scope, items, vector: false });
          output(result as unknown as Record<string, unknown>);
          if (!result.ok) process.exit(1);
        }
      } catch (err) {
        output({ ok: false, error: (err as Error).message });
        process.exit(1);
      }
      return;
    }

    // 单条模式：调用 executeSyncRelation
    const result = await executeSyncRelation({
      scope: opts.scope,
      group: opts.group || '',
      relation: opts.relation || '',
      moduleInfo: opts.moduleInfo || '',
      vector,
      tags: opts.tags,
    });

    if (result.ok) {
      if (result.hint) console.error(result.hint);
      output(result as unknown as Record<string, unknown>);
    } else {
      output({ ok: false, error: result.error });
    }
    // CLI per-call：关闭 engine（terminate worker + 释放 LOCK）
    await closeEngine();
    if (!result.ok) process.exit(1);
  });

// 仅在直接运行时解析参数（被 import 时不执行）
const _isMain = (() => {
  try {
    const entry = process.argv[1];
    if (!entry || !import.meta.url) return false;
    return import.meta.url.endsWith(entry.replace(/\\/g, '/'));
  } catch { return false; }
})();
if (_isMain) program.parse();
