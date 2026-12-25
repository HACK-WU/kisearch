#!/usr/bin/env node
/**
 * delete-relation.ts - 删除 Relation 及其关联数据
 *
 * 删除范围：
 *   1. relations-cache.json 中 groups[g].hot_relations[] 的对应条目
 *   2. 本地 KB index.json 中的对应 key
 *   3. wiki 目录下的 .md 文件
 *   4. 向量记忆（按 docId 删除，无 memoryId 时 vectorSearch 兜底严格匹配）
 *
 * 注意：不删除 group-index.json 的 Group 节点（Group 可能含其他 Relation）
 *
 * 用法:
 *   单条: npx jiti delete-relation.ts --scope <scope> --group <group> --relation <text>
 *   批量: npx jiti delete-relation.ts --scope <scope> --input <jsonFile>
 */

import { Command } from 'commander';
import fs from 'fs';
import path from 'path';
import { readJson, writeJson } from './lib/store.js';
import {
  getRelationsCachePath,
  getGroupIndexPath,
  getKbDir,
  getLocalKbDir,
  validateScope,
} from './lib/scope.js';
import { resolveGroupPath } from './lib/group-resolve.js';
import { loadCacheShape, persistCacheShape, migrateLegacyRelationsCache, hasShardedLayout, hasNoRelationsData, listGroupPaths, loadGroupCache, deleteGroupCache, buildGroupMatchContext, isRelationsRootPath, type LegacyRelationsCacheShape } from './lib/group-cache.js';
import { assertNoPendingVectorMigration, vectorSearch, vectorDelete, ensureVectorAvailable, closeEngine, generateDocId } from './lib/vector-client.js';
import {
  recomputeContentVectorIds,
  pickContentVectorHits,
  contentVectorTags,
  extractKbBody,
  CONTENT_FALLBACK_SEARCH_LIMIT,
} from './lib/content-vector-match.js';
import { callDaemon, shouldUseDaemonClient } from './lib/daemon-client.js';
// S-04（REQ-20261009-003）：元数据删除需与同进程读任务互斥（提交窗口）
import { getSharedOperationCoordinator } from './lib/operation-coordinator.js';
import { loadConfig, resolveScope } from './lib/config.js';
import { withScopeWriteLock } from './lib/scope-write-lock.js';
import { unlink, inspect, type WikiSkipReason } from './lib/wiki-sync.js';
import { isMemoryGroup } from './lib/memory/constants.js';
import { ftsDeleteByIds } from './lib/fts-client.js';
import { activeDrafts } from './lib/relation-edit-draft.js';
import { moveToTrash, purgeExpired } from './lib/trash-service.js';
// 附件引用统计（#102）：删除时算「哪些图只有这篇引用」并只备份这些图
import { collectGroupAssetRefs, listAssetFiles } from './lib/asset-orphan.js';
import { updateTrashItemMeta, type TrashReason } from './lib/trash-store.js';
import type { Relation } from './lib/scoring.js';

// ─── 类型 ───

interface GroupData {
  hot_relations: Array<{
    id: string;
    text: string;
    score: number;
    useCount: number;
    lastUsedTime: number | null;
    isImported: boolean;
    memoryId?: string;
    /** 文档内容向量的全部 docId（FIX-4 起一份内容一条，通常单元素；保留数组形态兼容旧 cache） */
    memoryIds?: string[];
    ftsIds?: string[];
    /** 文档级自定义标签：内容向量除 `ki-search` 外每个 tag 各一条，删前重算 docId 时要用 */
    tags?: string[];
    /** 原始文件相对 sourceDir 的 posix 路径（用于硬删前的归属校验） */
    sourcePath?: string;
  }>;
  keywords: string[];
}

interface RelationsCache {
  version: number;
  scope: string;
  partition_config: Record<string, unknown>;
  groups: Record<string, GroupData>;
  updatedAt: string | null;
}

export interface DeleteResult {
  relation: string;
  group: string;
  deleted: boolean;
  cacheRemoved: boolean;
  kbRemoved: boolean;
  wikiRemoved: boolean;
  /** 不删 wiki 的原因；取值来自 wiki-sync 的 WikiSkipReason（单一来源，避免两处枚举漂移） */
  wikiSkipReason?: WikiSkipReason;
  /** 恒为 'legacy-name'（归属按位置约定）；字段保留供既有消费方兼容 */
  wikiMatch?: 'sourcePath' | 'legacy-name';
  wikiError?: string;
  memRemoved: boolean;
  memMethod: 'memoryId' | 'search' | 'skip' | 'none';
  memMemoryId?: string;
  fullTextRemoved: boolean;
  /** 回收站回执（S-04）：进站成功才有；`_disabled` 时说明本次未进站 */
  trash?: {
    dirName: string;
    reason: TrashReason;
    expiresAt: number;
    ttlDays: number;
  };
  /**
   * 附件（#102）：删完会变成**孤儿**的图片 —— 只有本文档引用它们的那些。
   *
   * 只报告、不删除。清理走 `ki assets gc`（默认 dry-run，可审计）：
   * 删文件是不可逆操作，不该与「删文档」耦合进同一次点击。
   */
  assetsOrphan?: {
    count: number;
    bytes: number;
    /** 前几条相对路径（assets 目录下），便于一眼看出是哪张图 */
    sample: string[];
  };
  reason?: string;
}

// ─── 核心删除逻辑 ───

export interface DeleteRelationParams {
  scope?: string;
  group: string;
  relation: string;
  /**
   * 是否硬删源 `.md`（默认 true，既有 CLI/HTTP 行为不变）。
   * 数据源 prune 传 `false`（设计 S-03 D6）：候选的存在性判定不可靠时，
   * 删源文件是不可逆的数据丢失面，必须由用户显式确认才做——数据源路径暂不提供。
   */
  wikiDelete?: boolean;
  /**
   * 跳过「内容向量」删除。**移动文档专用**。
   *
   * 内容向量的 docId = `sha256(text + scope + tag)` —— **不含 group 与 relation**
   * （`vector-client.ts:594`）。移动一篇文档时内容一个字都没改，新位置写入的是**同一批 docId**；
   * 若这里照常按旧记录的 `memoryIds` 删除，就会把刚写好的向量删掉 ——
   * 而 cache 仍宣称「已向量化」，语义检索静默搜不到（比报错更难发现）。
   *
   * 同时要跳过 `deleteBySearch` 兜底：那条兜底按 relation 名前缀匹配内容，同样会误删。
   */
  skipDenseDelete?: boolean;
  /**
   * 回收站入站原因（S-04）。缺省 manual；事件收口传 event-closed、过期扫描传 temp-expired。
   * `trashEnabled=false` 时忽略本字段。
   */
  trashReason?: TrashReason;
  /**
   * 是否进回收站（默认 true）。仅用于观测期应急回滚：
   * 置 false 走旧行为（硬删，不可恢复）。**不要**长期关掉——那等于放弃「删除可逆」。
   */
  trashEnabled?: boolean;
  /** 仅记忆文档（REQ-20261224-004）：记忆元数据快照，随回收站条目保存并用于恢复 */
  memorySnapshot?: Record<string, unknown>;
  /** 内部受信删除（记忆服务专用）：仅此标志可删 `__memory__` 组文档；普通/RPC 通道不传 */
  internalMemoryDelete?: boolean;
}

export type DeleteRelationOutcome =
  | { ok: true; scope: string; result: DeleteResult }
  | { ok: false; error: string };

export async function executeDeleteRelationLocal(params: DeleteRelationParams): Promise<DeleteRelationOutcome> {
  /** S-03：入站时记录的 wiki 文件探测结果，删完用于回填 `removed` */
  let wikiProbe: ReturnType<typeof inspect> | undefined;
  try {
    const { group, relation } = params;
    // scope 护栏：default 模式下缺省回退 default，strict 模式下强制显式且须注册
    const scope = resolveScope(loadConfig(), params.scope);
    validateScope(scope);
    assertNoPendingVectorMigration(scope);

    // 批次 2（W3）：双轨读（loadCacheShape；resolveGroupPath 需完整键上下文，删除低频全量可接受）
    const cachePath = getRelationsCachePath(scope);
    let cache: RelationsCache;
    try {
      cache = loadCacheShape(scope) as unknown as RelationsCache;
    } catch (err) {
      // 第二轮审查 P2：只把「两布局皆无数据」报成未初始化；损坏必须原样透出
      return { ok: false, error: hasNoRelationsData(scope) ? 'relations-cache.json 不存在' : (err as Error).message };
    }

    // 解析 Group 路径（支持模糊补全）
    const groupIndex = readJson<Record<string, unknown>>(getGroupIndexPath(scope));
    const resolved = await resolveGroupPath(group, groupIndex as any, cache.groups, scope);
    if (!resolved.matched) {
      return { ok: false, error: `Group "${group}" 未匹配到任何节点` };
    }
    const resolvedGroup = resolved.resolvedPath;
    // 记忆（REQ-20261224-004）：记忆只能经记忆服务删除（带 memorySnapshot 写入回收站，
    // 恢复时同步还原元数据与关联）；通用删除/批量删除/数据源清理一律拒绝，避免产生
    // 「KB 删了、记忆元数据还在」或「回收站无快照、恢复丢锚点」的半态。
    if (isMemoryGroup(resolvedGroup) && params.internalMemoryDelete !== true) {
      return { ok: false, error: '记忆文档只能通过「知识治理 → 记忆」页删除（需随回收站保存元数据快照）；通用删除通道不适用' };
    }

    const groupData = cache.groups[resolvedGroup];
    // groupData 可能为空（cache 已清但 wiki/mem 残留），继续清理 wiki + mem

    // 查找 Relation（cache 中可能已被清空，但 wiki/mem 残留需清理）
    const relIdx = groupData ? groupData.hot_relations.findIndex(r => r.text === relation) : -1;
    const rel = relIdx >= 0 ? groupData.hot_relations[relIdx] : undefined;

    const result: DeleteResult = {
      relation,
      group: resolvedGroup,
      deleted: false,
      cacheRemoved: false,
      kbRemoved: false,
      wikiRemoved: false,
      memRemoved: false,
      memMethod: 'none',
      fullTextRemoved: true,
    };

    // 在途编辑草稿卫兵（fail-loud）：草稿的 baseRevision 绑定当前正文，Relation 一旦被删，
    // 草稿永远无法 finish（只能手工删文件），其登记的索引 ID 也会一直挂在搜索隐藏集里。
    const pendingDrafts = activeDrafts(scope)
      .filter((draft) => draft.group === resolvedGroup && draft.relation === relation);
    if (pendingDrafts.length > 0) {
      return { ok: false, error: `Relation 有 ${pendingDrafts.length} 条未结束的编辑草稿`
        + `（${pendingDrafts.map((draft) => `${draft.editId}:${draft.status}`).join(', ')}）`
        + '；请先用 ki_edit_relation 的 cancel 或 finish 收口后再删除' };
    }

    /**
     * 0.-1 整组正文读一次（附件引用 / 内容向量重算 / 检索兜底归属三处共用）。
     *
     * **必须在删除任何数据之前读**：删完就再也取不回来，向量重算只能退回脆弱兜底。
     */
    const groupKb = (() => {
      try {
        return readJson<Record<string, unknown>>(getLocalKbDir(scope, resolvedGroup)) ?? {};
      } catch {
        return {} as Record<string, unknown>;
      }
    })();

    /**
     * 0.-0 附件（#102）：本文档引用了哪些图、其中哪些删完会成孤儿。
     *
     * 复用同一份 `groupKb`（不额外读盘）：判据是「整组正文的引用差集」，
     * 不引入引用计数表 —— 理由见 `lib/asset-orphan.ts` 头注释（7 个维护点 vs 毫秒级扫描）。
     */
    const assetInfo = summarizeRelationAssets(scope, resolvedGroup, relation, groupKb);
    if (assetInfo.orphan) result.assetsOrphan = assetInfo.orphan;

    /**
     * 0. 回收站快照（REQ-20261113-004 · S-04 §3.1）
     *
     * **必须在删除任何数据之前成功**：快照失败即中止删除 —— 「删了但没备份」的窗口
     * 比「删不掉」严重得多（后者用户可重试，前者不可逆）。
     * 应急开关：KI_TRASH_DISABLED=1 时走旧行为（硬删），仅用于观测期回滚。
     */
    /**
     * 什么时候**不**进站（两个极易漏的调用方，漏了就是垃圾条目）：
     *   ① 移动文档（`skipDenseDelete=true`）：文档没消失，只是换了位置。进站会留下
     *      「移动即备份」的垃圾条目，且恢复时与移动后的文档同名冲突；
     *   ② 数据源 prune（`wikiDelete=false`）：删的是「源文件已不存在的副本」，
     *      进站只会堆垃圾，且恢复后下一轮同步又会删掉。
     */
    const trashEnabled = params.trashEnabled !== false
      && process.env.KI_TRASH_DISABLED !== '1'
      && params.skipDenseDelete !== true
      && params.wikiDelete !== false;
    if (trashEnabled) {
      /**
       * REQ-20261204-001 · S-03：入站时顺手记下 wiki 文件坐标（存在与否、路径）。
       * **只算坐标不删文件**——删除发生在后面「硬删源 .md」那步，顺序不能反：
       * 先入站再删，入站失败则整体中止。
       * 删除结果在下方用同一个 `wikiProbe` 回填 `removed`。
       */
      wikiProbe = inspect(scope, resolvedGroup, relation);
      const trashed = moveToTrash({
        scope,
        group: resolvedGroup,
        relation,
        reason: params.trashReason ?? 'manual',
        relationSnapshot: rel as unknown as Relation | undefined,
        /**
         * 只备份本文档引用的图（#102）。缺省传 `undefined` 会退回「整个 group 的 assets
         * cpSync」——删一篇就把同组几十 MB 图全复制一份，而恢复时其实只需要这一篇的图
         * （其余原图从未被删，仍在 assets 目录里）。
         */
        assetRels: assetInfo.assetRels,
        wikiSnapshot: {
          file: wikiProbe.exists ? wikiProbe.file : '',
          existed: wikiProbe.exists,
          deletedAt: Date.now(),
          removed: false,
        },
        ...(params.memorySnapshot ? { memorySnapshot: params.memorySnapshot } : {}),
      });
      if (!trashed.ok) {
        return { ok: false, error: `${trashed.code}: ${trashed.error}（未删除任何数据）` };
      }
      result.trash = {
        dirName: trashed.item.dirName,
        reason: trashed.item.reason,
        expiresAt: trashed.item.expiresAt,
        ttlDays: trashed.item.ttlDays,
      };
    }

    /**
     * 0.5 正文与兄弟正文（沿用 0.-1 读到的 `groupKb`，不再读盘）。
     *
     * 用途一：内容向量 docId = `sha256(正文 + scope + tag)`（见 vector-client::generateDocId），
     * **与 group / relation 无关** ⇒ 正文在手就能精确算回它的全部 docId，不必依赖
     * `cache.memoryIds`（可能因补写失败、tag 变更或形态切换而过期）也不必依赖语义检索。
     * 正文缺失（KB 已无该条，例如只剩 cache 残壳）时为 null。
     *
     * 用途二：检索兜底按「正文包含候选内容」判断归属时，公共段落（模板头 / 目录 / 引用整段
     * 他人原文）会同时被多篇包含 —— 那种命中无法唯一归属，必须放弃（误删他人向量不可逆，
     * 要重建索引）。所以这里要先备好兄弟正文。
     */
    const kbContent = extractKbBody(groupKb[relation]);
    const siblingBodies = Object.entries(groupKb)
      .filter(([key]) => key !== relation)
      .map(([, raw]) => extractKbBody(raw))
      .filter((body): body is string => Boolean(body));

    /** 元数据提交窗口是否失败：失败时磁盘上文档仍在，索引清理必须停手 */
    let metadataFailed = false;

    // 1. 从 relations-cache.json 删除（内存）
    if (relIdx >= 0 && groupData) {
      groupData.hot_relations.splice(relIdx, 1);
      result.cacheRemoved = true;
    }

    // 2. 元数据删除（S-04 I1/I2，REQ-20261009-003）：**分片先落（列表先消失）→ 紧邻删 KB（详情后消失）**，
    //    ★ 失败标记：元数据没落盘意味着磁盘上文档还在，后面任何索引清理都必须停手（4.6 会读这个标记）。
    //    两次写整段在「元数据提交窗口」内，**中间不夹引擎 I/O**（wiki 移动 / 向量删除 / FTS 删除全部移到窗后）。
    //    反序（KB 先删、分片后落）会让并发读稳定看到"列表里在、点开 404"——已用隔离 scope 实测复现
    //    （temp/verify-h2-delete-window.ts，见 design/design-review.md）。
    try {
      getSharedOperationCoordinator().withMetadataCommitSync(scope, () => {
        if (result.cacheRemoved) {
          migrateLegacyRelationsCache(scope);
          persistCacheShape(scope, cache as unknown as LegacyRelationsCacheShape, new Set([resolvedGroup]));
        }
        const localKbPath = getLocalKbDir(scope, resolvedGroup);
        if (fs.existsSync(localKbPath)) {
          const localKb = readJson<Record<string, string>>(localKbPath);
          if (localKb && relation in localKb) {
            delete localKb[relation];
            writeJson(localKbPath, localKb);
            result.kbRemoved = true;
          }
        }
      });
    } catch (err) {
      metadataFailed = true;
      result.reason = `元数据删除失败: ${(err as Error).message}`;
    }

    // 3. 硬删源 .md（D7）：realpath containment，不进回收站
    try {
      const wikiDeleteDisabled = params.wikiDelete === false;
      /**
       * REQ-20261204-001 · S-02：归属判据统一为「配置了 wiki 回写 + 路径命中」。
       *
       * 此前这里拿 `sourcePath`（语义是**相对导入源目录**）当「相对 wiki 根」解析，
       * 再与约定路径做 realpath 比对；上传通道的导入源恒为 `import-uploads/<uuid>`
       * 临时副本，必然不相等 → 一律 `source-mismatch` 拒删。
       *
       * 现在路径统一由 `resolveWikiDocPath` 推算（与预检 `doc-delete.ts` 的 inspect 同源），
       * `sourcePath` 退出 wiki 定位与归属判断（字段仍保留：datasourceManagedFile 与
       * duplicate-index 依赖它）。
       *
       * ★ 安全边界不削弱：目标越出 wiki 根（符号链接 / `..`）仍由 unlinkWithinRoot 的
       *   realpath containment 拦下，返回 outside-source-dir。
       * ★ 已确认接受的代价：位置命中的手写原稿（如 /root/learning/k8s 那批）也会被删。
       */
      if (wikiDeleteDisabled) {
        result.wikiSkipReason = 'wiki-delete-disabled';
      } else {
        result.wikiMatch = 'legacy-name';
        const outcome = unlink(scope, resolvedGroup, relation);
        if (outcome.status === 'deleted') {
          result.wikiRemoved = true;
        } else if (outcome.status === 'io-error') {
          result.wikiError = outcome.error;
        } else {
          result.wikiSkipReason = outcome.status;
        }
      }
    } catch (err) {
      result.wikiError = (err as Error).message;
    }

    /**
     * 3.5 回填 wiki 快照的删除结果（REQ-20261204-001 · S-03）。
     *
     * 入站时只记坐标（`removed: false`），真实删除发生在上一步。结果写回回收站条目，
     * 恢复时据此判断「这个文件当时是否真被删过」——没删过的不该在恢复时凭空创建。
     */
    if (trashEnabled && result.trash && wikiProbe) {
      try {
        updateTrashItemMeta(scope, resolvedGroup, result.trash.dirName, {
          wikiSnapshot: {
            file: wikiProbe.exists ? wikiProbe.file : '',
            existed: wikiProbe.exists,
            deletedAt: Date.now(),
            removed: result.wikiRemoved,
          },
        } as never);
      } catch {
        // 回填失败不影响删除本身：恢复时退化为「旧条目无快照」语义（不重写 wiki）
      }
    }

    // 4. 删除向量记忆（rel 可能为 undefined；按 memoryIds 精确删除内容向量，
    //    未命中再用「正文重算 docId」精确补删，最后才走 search 兜底）
    // 移动文档：内容向量 docId 不含 group/relation，新位置写的就是同一批 id —— 不能删
    // 元数据没落盘 ⇒ 磁盘上文档仍在（列表还能看到），此时摘索引会把用户带进
    // 「列表里有、点开 404 / 搜不到」的状态。索引清理必须整体停手，与 4.6 同一口径。
    const memOutcome = metadataFailed
      ? { removed: false, method: 'skip' as const, reason: '元数据删除失败：文档仍在，索引已保留' }
      : params.skipDenseDelete === true
        ? { removed: false, method: 'skip' as const, reason: '内容向量 docId 不含 group：同一篇文档移动后 id 不变，已保留（由新位置接续）' }
        : await deleteMemMemory(
          scope,
          relation,
          rel?.memoryIds ?? (rel?.memoryId ? [rel.memoryId] : undefined),
          { content: kbContent, tags: rel?.tags, siblingBodies },
        );
    result.memRemoved = memOutcome.removed;
    result.memMethod = memOutcome.method;
    if (memOutcome.memoryId) result.memMemoryId = memOutcome.memoryId;
    if (memOutcome.reason) {
      result.reason = `${result.reason || ''} ${memOutcome.reason}`.trim();
    }
    const ftsIds = rel?.ftsIds ?? [];
    if (metadataFailed) {
      // 同 4 的理由：文档还在，FTS 索引不能摘（否则全文检索直接搜不到一份仍然存在的文档）
      result.fullTextRemoved = true;
      result.reason = `${result.reason || ''} 元数据删除失败：FTS 索引已保留`.trim();
    } else {
      const ftsOutcome = await ftsDeleteByIds({ scope, ids: ftsIds });
      result.fullTextRemoved = ftsOutcome.failed === 0;
      if (ftsOutcome.failed > 0) {
        result.reason = `${result.reason || ''} FTS-only 索引删除失败：${ftsOutcome.failed} 条`.trim();
      }
    }

    // FIX-4：`ki-relation` / `ki-path` 辅助向量已全部取消（路径与关系名匹配改为本地
    // 二元组匹配），不再需要清理关系路径向量与组级路径向量。
    // 内容向量的删除仍按 memoryIds 精确执行（不依赖这两个辅助通道）。

    // 注：cache 分片落盘已上移到第 2 步的「元数据提交窗口」内（S-04 I1/I2：分片先落 → KB 后删）。
    result.deleted = result.cacheRemoved;
    // 惰性清理（S-04 §3.5）：删除是最自然的时机，不引入定时器
    try {
      purgeExpired({ scope });
    } catch (err) {
      console.warn(`[trash] 到期清理失败（不影响删除结果）：${(err as Error).message}`);
    }

    return { ok: true, scope, result };
  } catch (err) {
    return { ok: false, error: (err as Error).message };
  }
}

export async function executeDeleteRelation(params: DeleteRelationParams): Promise<DeleteRelationOutcome> {
  if (shouldUseDaemonClient()) return callDaemon<DeleteRelationOutcome>('delete-relation', params);
  try {
    return await withScopeWriteLock(resolveScope(loadConfig(), params.scope), 'delete-relation', () => executeDeleteRelationLocal(params));
  } catch (error) { return { ok: false, error: (error as Error).message }; }
}


// ─── 向量删除（memoryIds → 正文重算 → search 兜底） ───

interface ContentVectorHint {
  /** 删除前读到的 KB 正文（`null` = 取不到，只能用 memoryIds 与检索） */
  content?: string | null;
  /** 文档级自定义 tag（每个 tag 各一条内容向量） */
  tags?: string[];
  /** 同组其他文档正文：排除「公共段落」造成的归属误判 */
  siblingBodies?: string[];
}

async function deleteMemMemory(
  scope: string,
  relation: string,
  memoryIds?: string[],
  hint: ContentVectorHint = {},
): Promise<{ removed: boolean; method: 'memoryId' | 'search' | 'skip' | 'none'; memoryId?: string; reason?: string }> {
  const avail = await ensureVectorAvailable();
  if (!avail.available) {
    return { removed: false, method: 'skip', reason: `向量服务不可用: ${avail.reason}` };
  }

  const ids = (memoryIds ?? []).filter(Boolean);
  const notes: string[] = [];
  let deleted = 0;
  let deletedId: string | undefined;

  // 第一层：按 memoryIds(docId) 批量删除内容向量。正常路径零额外成本。
  if (ids.length > 0) {
    try {
      const res = await vectorDelete({ scope, ids });
      deleted += res.deleted;
      deletedId = ids[0];
      // ★ 只有「应删的都删到了且没有失败项」才算完全成功：
      //   `deleted > 0` 也可能是部分命中（剩下的漂移 docId 成为孤儿）；
      //   `errors` 已过滤 NOT_FOUND，非空即真失败 —— 两者都不能当成功放行。
      if (res.deleted >= ids.length && res.errors.length === 0) {
        return { removed: true, method: 'memoryId', memoryId: ids[0] };
      }
      if (res.errors.length > 0) {
        notes.push(`memoryIds 有 ${res.errors.length} 条删除失败（${res.errors[0].reason}）`);
      }
      if (res.deleted < ids.length) {
        notes.push(res.deleted > 0
          ? `memoryIds 部分命中（${res.deleted}/${ids.length}）`
          : `memoryIds(${ids.join(',')}) 未命中`);
      }
    } catch (err) {
      notes.push(`memoryIds(${ids.join(',')}) 删除失败: ${(err as Error).message}`);
    }
  }

  // 第二层：用正文重算 docId 补删（精确、无 embedding）。覆盖「ids 过期但仍能算回真实 docId」。
  // 口径必须与第一层一致：`extra` 全部删到且无失败项才算完成，否则把缺口带进 notes 往下走。
  if (hint.content) {
    const extra = recomputeContentVectorIds(scope, hint.content, hint.tags).filter((id) => !ids.includes(id));
    if (extra.length > 0) {
      try {
        const res = await vectorDelete({ scope, ids: extra });
        deleted += res.deleted;
        if (res.deleted >= extra.length && res.errors.length === 0) {
          return { removed: true, method: 'memoryId', memoryId: extra[0] };
        }
        if (res.errors.length > 0) {
          notes.push(`正文重算 docId 有 ${res.errors.length} 条删除失败（${res.errors[0].reason}）`);
        }
        if (res.deleted < extra.length) {
          notes.push(res.deleted > 0
            ? `正文重算 docId 部分命中（${res.deleted}/${extra.length}）`
            : `正文重算 docId(${extra.join(',')}) 未命中`);
        }
      } catch (err) {
        notes.push(`正文重算 docId 删除失败: ${(err as Error).message}`);
      }
    }
  }

  /**
   * 第三层：语义检索兜底（判据见 deleteBySearch，会调用一次 embedding）。
   *
   * 只在「一条都没删到」时执行：这是 cache 全过期的实锤。部分命中时剩余的多是不存在的
   * 陈旧 id，为它付 embedding 会让每次删除都变慢；改成在 reason 里显式报缺口（fail-loud），
   * 既不让用户以为删干净了，也不把成本摊到常规路径。
   */
  if (deleted === 0) {
    const searchResult = await deleteBySearch(scope, relation, hint);
    return {
      ...searchResult,
      reason: notes.length > 0
        ? `${notes.join('；')}，已尝试 search 兜底。${searchResult.reason || ''}`.trim()
        : searchResult.reason,
    };
  }

  return {
    removed: true,
    method: 'memoryId',
    memoryId: deletedId,
    reason: notes.length > 0 ? `已删除部分内容向量，仍有缺口：${notes.join('；')}` : undefined,
  };
}

/**
 * search 兜底删除：用 relation 名称做向量检索，确认归属后删除。
 *
 * 归属判据（两条，任一命中即认为属于待删文档；`ki-relation` / `ki-path` 一律排除，
 * 它们由各自专职函数清理）：
 *   ① **正文比对**（有正文时最可靠）：内容向量存的就是整篇正文，或它按 chunkSize
 *      切出来的片段 —— 因此 `content === 正文` 或 `正文包含 content` 即归属。
 *      同组其他文档的正文不会被本篇正文包含，不会误删。
 *   ② **标题前缀**（历史判据，无正文时的退路）：relation 名称以 `# ` / `### ` /
 *      行首形式出现。正文标题与 relation 名不一致时必然匹配不上，这正是
 *      「删除后仍能搜到」的直接原因，故降级为退路而不再是唯一判据。
 * 注：不用 \b（单词边界），因为 \b 对中文字符不生效
 */
async function deleteBySearch(
  scope: string,
  relation: string,
  hint: ContentVectorHint = {},
): Promise<{ removed: boolean; method: 'search'; memoryId?: string; reason?: string }> {
  try {
    // 不再按 tag 限白名单（FIX-4：内建 tag 取消，`contentVectorTags` 只返回自定义标签，
    // 为空时表示**完全不过滤**）。
    //
    // 防误删靠的是 `pickContentVectorHits` 的**内容判据**，不是 tag：
    //   1. `MIN_CONTENT_MATCH_LEN`（40 字符）—— `ki-relation` 向量的 content 只是
    //      关系名，长度不够，天然被跳过；
    //   2. 正文必须**完整包含**候选 text（或作为标题前缀命中）。
    // 跨组共享保护（`hasOtherHoldersIn`）已随辅助向量一起删除，这里只承担
    // 「按正文找回 docId」这一件事。
    const results = await vectorSearch({
      scope,
      query: relation,
      tags: contentVectorTags(hint.tags),
      limit: CONTENT_FALLBACK_SEARCH_LIMIT,
    });

    if (results.length === 0) {
      return { removed: false, method: 'search', reason: `search 无结果，mem 中可能无此记忆` };
    }

    const body = (hint.content ?? '').trim();
    // 判据与 visibility-index 同源（content-vector-match.ts）：正文比对优先，标题前缀退路
    const { hits: matched, bodyMatched, ambiguous } = pickContentVectorHits(results, {
      relation,
      body,
      siblingBodies: hint.siblingBodies,
    });

    if (matched.length === 0) {
      return {
        removed: false,
        method: 'search',
        reason: `search 返回 ${results.length} 条但无匹配（${body
          ? '正文与候选内容不一致，且 relation 名称未作为标题前缀出现'
          : 'relation 名称未作为标题前缀出现'}${ambiguous > 0 ? `；另有 ${ambiguous} 条同时命中其他文档正文，无法唯一归属已放弃` : ''}）`,
      };
    }

    // 删除所有匹配的内容 doc（多 tag 内容各有独立 doc，须全部清理，#M1）
    const ids = matched.map((r) => r.memoryId).filter(Boolean) as string[];
    const res = await vectorDelete({ scope, ids });
    if (res.deleted === 0) {
      return { removed: false, method: 'search', reason: `vectorDelete 未删除任何条目（ids=${ids.join(',')}）` };
    }
    if (res.deleted < ids.length) {
      return {
        removed: true,
        method: 'search',
        memoryId: ids[0],
        reason: `search 兜底部分命中（${res.deleted}/${ids.length}${bodyMatched > 0 ? '，正文比对命中' : ''}）`,
      };
    }
    return { removed: true, method: 'search', memoryId: ids[0] };
  } catch (err) {
    return { removed: false, method: 'search', reason: `search 兜底失败: ${(err as Error).message}` };
  }
}

// ─── wiki 文件定位 ───

// wiki 源目录统一由 wiki-sync.ts::resolveWikiRootDir 解析（source 块须是目录才算数）：
// 单文件导入时 source.dir 是文件路径，当目录用只会定位到 `file/<sourcePath>` 这种
// 必然不存在的路径（静默不删 wiki 文件）。

/**
 * 附件（#102）：为「删除单篇」算出两份信息。
 *
 * - `assetRels`：本文档引用了、且磁盘上确实存在的 assets 相对路径 → 回收站只备份这些；
 * - `orphan`：其中**只有本文档引用**的那些 → 删完即成孤儿，写进回执告知，但**不删文件**
 *   （清理走 `ki assets gc`：默认 dry-run，可审计）。
 *
 * 判据 = 整组正文的引用差集（`lib/asset-orphan.ts` 头注释解释了为什么不引入计数表）。
 * 任何异常都不阻断删除：附件治理是附属信息，正文与索引才是主数据。
 */
function summarizeRelationAssets(
  scope: string,
  group: string,
  relation: string,
  kb: Record<string, unknown>,
): { assetRels: string[]; orphan?: { count: number; bytes: number; sample: string[] } } {
  try {
    const refsByRel = collectGroupAssetRefs(kb);
    const bytesByRel = new Map(listAssetFiles(scope, group).map((file) => [file.rel, file.bytes]));
    const mine: string[] = [];
    for (const [rel, owners] of refsByRel) {
      if (owners.has(relation) && bytesByRel.has(rel)) mine.push(rel);
    }
    if (mine.length === 0) return { assetRels: [] };
    const orphanRels = mine.filter((rel) => (refsByRel.get(rel)?.size ?? 0) === 1);
    if (orphanRels.length === 0) return { assetRels: mine };
    return {
      assetRels: mine,
      orphan: {
        count: orphanRels.length,
        bytes: orphanRels.reduce((sum, rel) => sum + (bytesByRel.get(rel) ?? 0), 0),
        sample: orphanRels.slice(0, 5),
      },
    };
  } catch {
    return { assetRels: [] };
  }
}

/**
 * 定位与删除的实现已下沉到 `wiki-sync.unlink` / `wiki-sync.inspect`（REQ-20261204-001 · S-01）。
 * 原先这里的 `unlinkWithinSourceDir` 与 `findWikiFile` 是「删除侧自有的一套路径判据」，
 * 与写回侧、预检侧、移动侧各不相同 —— 这正是删不掉 wiki 文件的根因。
 */

// ─── 批量删除 ───

export interface BatchDeleteItem {
  group: string;
  relation: string;
}

export type BatchDeleteResult = {
  ok: boolean;
  scope?: string;
  results: DeleteResult[];
  total: number;
  failed: number;
};

async function executeBatchDeleteLocal(
  scope: string | undefined,
  items: BatchDeleteItem[],
  opts?: { wikiDelete?: boolean; op?: BatchDeleteOp },
): Promise<BatchDeleteResult> {
  const results: DeleteResult[] = [];
  let failed = 0;

  for (const item of items) {
    // 直接走本地核心：外层已按 op（batch-delete / datasource-prune）取锁并过门禁，
    // 再调 executeDeleteRelation 会因内层固定 op 'delete-relation' 被只读门禁拦下（datasource-prune 放行也失效）。
    const outcome = await executeDeleteRelationLocal({
      scope,
      group: item.group,
      relation: item.relation,
      ...(opts?.wikiDelete !== undefined ? { wikiDelete: opts.wikiDelete } : {}),
    });
    if (outcome.ok) {
      results.push(outcome.result);
      if (!outcome.result.deleted) failed++;
    } else {
      results.push({
        relation: item.relation,
        group: item.group,
        deleted: false,
        cacheRemoved: false,
        kbRemoved: false,
        wikiRemoved: false,
        fullTextRemoved: false,
        memRemoved: false,
        memMethod: 'none',
          reason: outcome.error,
      });
      failed++;
    }
  }

  return { ok: true, scope, results, total: items.length, failed };
}

/** 批量删除的写锁 op：数据源待删候选清理（`datasource-prune`）属数据源维护通道，只读库放行 */
export type BatchDeleteOp = 'batch-delete' | 'datasource-prune';

export async function executeBatchDelete(
  scope: string | undefined,
  items: BatchDeleteItem[],
  opts?: { wikiDelete?: boolean; op?: BatchDeleteOp },
): Promise<BatchDeleteResult> {
  const op: BatchDeleteOp = opts?.op ?? 'batch-delete';
  if (shouldUseDaemonClient()) {
    return callDaemon<BatchDeleteResult>('batch-delete', {
      scope,
      items,
      op,
      ...(opts?.wikiDelete !== undefined ? { wikiDelete: opts.wikiDelete } : {}),
    });
  }
  try {
    const lockedScope = resolveScope(loadConfig(), scope);
    return op === 'datasource-prune'
      ? await withScopeWriteLock(lockedScope, 'datasource-prune', () => executeBatchDeleteLocal(scope, items, opts))
      : await withScopeWriteLock(lockedScope, 'batch-delete', () => executeBatchDeleteLocal(scope, items, opts));
  } catch (error) {
    // BatchDeleteResult 无 error 字段（既有类型约束）：整体失败时按逐条失败落形，
    // 错误信息进每条 DeleteResult.reason —— 与上方单条失败分支同款形状
    const message = (error as Error).message;
    return {
      ok: false,
      results: items.map((item) => ({
        relation: item.relation,
        group: item.group,
        deleted: false,
        cacheRemoved: false,
        kbRemoved: false,
        wikiRemoved: false,
        fullTextRemoved: false,
        memRemoved: false,
        memMethod: 'none' as const,
          reason: message,
      })),
      total: items.length,
      failed: items.length,
    };
  }
}

// ─── CLI ───

const program = new Command();

program
  .name('delete-relation')
  .showHelpAfterError()
  .description('删除单个 Relation 及其关联数据（cache + KB + 源 .md + 向量/FTS）。删组请用 ki group delete')
  .option('-s, --scope <scope>', '项目隔离标识（default 模式可省略，默认 default；strict 模式必填）')
  .option('-g, --group <group>', 'Group 路径')
  .option('-r, --relation <relation>', 'Relation 名称（必填；删组请用 ki group delete）')
  .option('-i, --input <input>', 'JSON 输入文件路径（批量模式，格式 {"items":[{"group","relation"}]}）')
  .action(async (opts) => {
    try {
      if (opts.input) {
        const inputData = JSON.parse(fs.readFileSync(opts.input, 'utf-8'));
        const items: BatchDeleteItem[] = inputData.items;
        if (!Array.isArray(items)) {
          console.log(JSON.stringify({ ok: false, error: '输入文件格式错误：缺少 items 数组' }, null, 2));
          await closeEngine();
          process.exit(1);
        }
        const result = await executeBatchDelete(opts.scope, items);
        console.log(JSON.stringify(result, null, 2));
        await closeEngine();
        return;
      }

      if (!opts.group) {
        console.log(JSON.stringify({ ok: false, error: '需提供 --group（文档级删除需 --group + --relation）' }, null, 2));
        await closeEngine();
        process.exit(1);
      }

      // 只删 relation；删组一律走 ki group delete（D2）
      if (!opts.relation) {
        console.log(JSON.stringify({
          ok: false,
          error: 'delete-relation 只删除单个 Relation，需要 --relation',
          hint: `删组请用: ki group delete "${opts.group}" --yes`,
        }, null, 2));
        await closeEngine();
        process.exit(1);
      }

      const result = await executeDeleteRelation({
        scope: opts.scope,
        group: opts.group,
        relation: opts.relation,
      });
      console.log(JSON.stringify(result, null, 2));
      await closeEngine();
      if (!result.ok) process.exit(1);
    } catch (err) {
      console.log(JSON.stringify({ ok: false, error: (err as Error).message }, null, 2));
      await closeEngine();
      process.exit(1);
    }
  });

const _isMain = (() => {
  try {
    const entry = process.argv[1];
    if (!entry || !import.meta.url) return false;
    return import.meta.url.endsWith(entry.replace(/\\/g, '/'));
  } catch { return false; }
})();
if (_isMain) program.parse();
