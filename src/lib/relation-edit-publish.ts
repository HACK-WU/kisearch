import { getSharedOperationCoordinator } from './operation-coordinator.js';
import { loadConfig, getScopeCleanConfig } from './config.js';
import { getSource, getLocalKbDir, getRelationsCachePath } from './scope.js';
import { readAllGroupCaches, hasShardedLayout, loadGroupCache, writeGroupCache } from './group-cache.js';
import { readJson, writeJson } from './store.js';
import type { Relation } from './scoring.js';
import { buildChunkEntries } from './chunk-entries.js';
import { MAX_CHUNKS_PER_FILE, DEFAULT_CHUNK_SIZE, DEFAULT_CHUNK_OVERLAP } from './chunker.js';
import { cleanMarkdownText, runCleanHooks } from './clean.js';
import { buildChunkLineRanges, type FtsLocator } from './original-locator.js';
import { assertNoPendingVectorMigration, assertVectorDimensionCompatible, generateDocId, vectorBulkStore, vectorDelete, vectorFetchDocs } from './vector-client.js';
import { ftsBulkStore, ftsDeleteByIds, getFtsDocId } from './fts-client.js';
import { writeBackToWiki } from './wiki-sync.js';
import { beginPublishLease, contentRevision, endPublishLease, metadataRevision, loadDraft, saveDraft,
  type RelationEditDraft } from './relation-edit-draft.js';
import { readLiveRelation, relationIndexMode } from './relation-edit-live.js';
import { resolveVisibilityOfRelation, applyVisibility } from './visibility-index.js';
import { isMemoryGroup } from './memory/constants.js';
import { recordDocContentChange } from './events/change-store.js';

type IndexEntry = { text: string; tags: string[]; group?: string };
type FtsEntry = { text: string; scope: string; group: string; relation: string; tags?: string[] };

interface IndexPlan {
  mode: 'dense' | 'fts';
  denseEntries: IndexEntry[];
  denseContentIds: string[];
  denseIds: string[];
  ftsEntries: FtsEntry[];
  ftsIds: string[];
  ftsLocators: FtsLocator[];
  oldDenseIds: string[];
  oldFtsIds: string[];
  chunkCount: number;
}

const activeJobs = new Map<string, Promise<void>>();

export function isRelationEditJobActive(editId: string): boolean {
  return activeJobs.has(editId);
}

/**
 * 确定性失败：重试必然再次失败（校验不通过、配置错误、超限）。
 * 与瞬时 I/O 失败区分，避免调用方按工具说明无限重试同一 request_id。
 */
export class NonRetryableEditError extends Error {
  readonly retryable = false;
  constructor(message: string) { super(message); this.name = 'NonRetryableEditError'; }
}

function nonRetryable(message: string): never {
  throw new NonRetryableEditError(message);
}

/**
 * 向量集合 schema / 维度不兼容的可执行提示（事件 #131 · 2026-12-07）。
 *
 * **为什么必须单独识别**：`open` 阶段的 `schemaAssert` 失败抛的是
 * `SchemaMismatchError`（继承 `ZvecEngineError`），不在 `NonRetryableEditError` 名单里，
 * 于是被 `retryable = !(err instanceof NonRetryableEditError)` 判成「可重试」——
 * 而它比任何校验都更确定性：集合 schema 不变，重跑必然同一断言。调用方按提示沿用它
 * 同一 `request_id` 只会空转（真机：同一 request_id 重试两次，错误逐字相同）。
 *
 * **判据用错误形态而不是类型名单**：`SchemaMismatchError` 可能从 worker 跨线程
 * 反序列化回来（`name` 保留、`instanceof` 不一定可靠），且 `assertNoPendingVectorMigration`
 * / `assertVectorDimensionCompatible` 各自抛不同的 code。这里统一按 `code` + 文案识别。
 *
 * @returns 可执行的处理建议；不是 schema 类失败则返回 undefined（调用方按原逻辑判可重试）
 */
export function classifyCollectionSchemaFailure(err: unknown): string | undefined {
  const e = err as { name?: string; code?: string; message?: string } | null;
  if (!e) return undefined;
  const name = String(e.name ?? '');
  const code = String(e.code ?? '');
  const message = String(e.message ?? '');
  const isSchemaFailure = name === 'SchemaMismatchError'
    || code === 'VECTOR_DIMENSION_MISMATCH'
    || code === 'VECTOR_MIGRATION_INTERRUPTED'
    || code === 'VECTOR_MIGRATION_PENDING'
    // worker 跨线程重建后 name 可能退化为 Error，保留文案兜底（措辞由 validator 固定）
    || /schemaAssert\.|expected ARRAY_STRING, got STRING/i.test(message);
  if (!isSchemaFailure) return undefined;
  const scopeHint = /scope "?([^"\s；;]+)"?/.exec(message)?.[1];
  const rebuild = scopeHint
    ? `ki restore ${scopeHint} --rebuild-vector --yes`
    : 'ki restore <scope> --rebuild-vector --yes';
  return `向量集合与当前 schema 不兼容，局部编辑无法发布（重跑必然同一失败，不要沿用 request_id 重试）：`
    + `${message}。\n`
    + `处置方式：先执行 \`${rebuild}\` 把该 scope 的向量集合重建为新 schema，`
    + `再重新创建草稿（本次草稿的基线已失效，不能继续使用）。`;
}

/**
 * 文件系统权限/只读类错误 —— 重跑必然同一失败，属于确定性失败。
 *
 * **为什么要单独判**（真机验证发现）：把向量集合父目录设为只读后，`finish` 失败于
 * `EACCES: permission denied, open '…/layout.json'`，却被标成 `retryable: true`。
 * 磁盘满（`ENOSPC`）同理：不腾空间重跑一万次也一样。这类必须 fail-loud 给出
 * 可执行提示，而不是诱导重试。
 *
 * 注意刻意**不含** `EBUSY` / `ETXTBSY` / `EAGAIN`（可能瞬时）；
 * 也不含 `ENOENT`（草稿/Relation 被删属另一条分支，文案不同）。
 */
const PERMANENT_FS_ERROR_CODES = new Set([
  'EACCES', 'EPERM', 'EROFS', 'ENOSPC', 'EDQUOT', 'ENOTDIR', 'EISDIR', 'ENAMETOOLONG',
]);

/**
 * 把「确定性失败」归一成可执行提示；不是确定性失败返回 undefined（保持可重试）。
 *
 * 与 schema 类分开导出，便于调用方分别识别；`runFinish` 里两者都归 `retryable: false`。
 */
export function describePermanentEditFailure(err: unknown): string | undefined {
  const schemaFailure = classifyCollectionSchemaFailure(err);
  if (schemaFailure) return schemaFailure;
  const e = err as { code?: string; syscall?: string; path?: string; message?: string } | null;
  if (!e) return undefined;
  const code = String(e.code ?? '');
  if (!PERMANENT_FS_ERROR_CODES.has(code)) return undefined;
  const target = e.path ? `（${e.path}）` : '';
  const hint = code === 'ENOSPC' || code === 'EDQUOT'
    ? '磁盘空间或配额不足，请清理后重试'
    : '文件系统权限/只读限制，请修正权限后重试';
  return `${hint}：${code}${target}。这是确定性失败，沿用同一 request_id 重试不会有不同结果。`
    + `\n处置方式：${hint}，再重新创建草稿（本次草稿的基线可能已失效）。`
    + `\n原始错误：${e.message ?? code}`;
}

function relationDenseIds(relation: Relation): string[] {
  return [...new Set(relation.memoryIds?.length ? relation.memoryIds : relation.memoryId ? [relation.memoryId] : [])];
}

function sameIds(actual: string[], expected: string[]): boolean {
  const left = [...new Set(actual)].sort();
  const right = [...new Set(expected)].sort();
  return left.length === right.length && left.every((id, index) => id === right[index]);
}

function cacheHasPublishedIds(draft: RelationEditDraft, relation: Relation): boolean {
  if (draft.newDenseContentIds?.length) return sameIds(relationDenseIds(relation), draft.newDenseContentIds);
  if (draft.newFtsIds?.length) return sameIds(relation.ftsIds ?? [], draft.newFtsIds);
  return false;
}

async function buildIndexPlan(draft: RelationEditDraft, relation: Relation): Promise<IndexPlan> {
  const config = loadConfig();
  const tags = relation.tags ?? [];
  const source = getSource(draft.scope);
  const cleanCfg = getScopeCleanConfig(config, draft.scope);
  const imported = !!relation.sourcePath;
  const chunked = imported || draft.content.length > 5_000 || (relation.editChunkCount ?? 0) > 1;
  const mode = draft.targetMode ?? relationIndexMode(relation);
  let indexedText = draft.content;
  if (chunked && cleanCfg?.enabled !== false) {
    indexedText = cleanMarkdownText(indexedText, cleanCfg?.rules);
    if (cleanCfg?.hooks?.length) {
      const hooked = await runCleanHooks(indexedText, cleanCfg.hooks);
      // 外部命令（hook）可能因超时/资源瞬时失败，保留 retryable=true 让调用方沿用
      // request_id 重试；真正的确定性失败（超限、无可索引内容）见下方 nonRetryable。
      if (!hooked.ok) throw new Error(`清洗 hook 失败：${hooked.failedHooks.join(', ')}`);
      indexedText = hooked.text;
    }
  }
  const chunks = chunked
    ? buildChunkEntries({ fileKey: relation.sourcePath ?? `${draft.relation}.md`, groupPath: draft.group,
      text: indexedText,
      chunkSize: source?.chunkSize ?? DEFAULT_CHUNK_SIZE,
      chunkOverlap: source?.chunkOverlap ?? DEFAULT_CHUNK_OVERLAP,
      relationName: draft.relation })
    : { chunks: [{ index: 1, text: indexedText }], entries: [{ text: indexedText, chunkRelation: draft.relation }] };
  // 超限、空正文对同一份草稿是确定性失败（重跑必然再次失败），标为非可重试，
  // 避免调用方按「沿用 request_id 重试」空转。
  if (chunks.chunks.length > MAX_CHUNKS_PER_FILE) nonRetryable(`编辑后 chunk 数超过 ${MAX_CHUNKS_PER_FILE}，请拆分文档`);
  if (chunks.chunks.length === 0) nonRetryable('编辑后无可索引内容');

  // FIX-4：一份内容一条向量，多标签存数组；内建 `ki-search` / `ki-relation` 不再写入。
  const denseEntries: IndexEntry[] = [];
  const denseContentIds: string[] = [];
  const ftsEntries: FtsEntry[] = [];
  for (const entry of chunks.entries) {
    denseEntries.push({ text: entry.text, tags });
    denseContentIds.push(generateDocId(entry.text, draft.scope));
    ftsEntries.push({ text: entry.text, scope: draft.scope, group: draft.group, relation: draft.relation, tags });
  }
  // 导入的 dense 文档沿用文件级标签（与 ki import 一致）
  if (mode === 'dense' && imported) {
    denseEntries.push({ text: draft.content, tags });
    denseContentIds.push(generateDocId(draft.content, draft.scope));
  }
  const denseIds = [...new Set(denseEntries.map((entry) => generateDocId(entry.text, draft.scope)))];
  const uniqueFtsEntries = [...new Map(ftsEntries.map((entry) => [getFtsDocId(entry), entry])).values()];
  const ftsIds = uniqueFtsEntries.map((entry) => getFtsDocId(entry));
  const lineRanges = buildChunkLineRanges(draft.content, chunks.chunks);
  const ftsLocators: FtsLocator[] = [];
  for (let i = 0; i < chunks.entries.length; i++) {
    const entry = chunks.entries[i];
    const chunkIndex = chunks.chunks[i].index;
    const range = lineRanges.get(chunkIndex);
    if (!range) continue;
    // FIX-4：一条 chunk 一条 FTS 文档（标签在数组字段里），不再按 tag 逐个建 locator
    const id = getFtsDocId({ text: entry.text, scope: draft.scope, group: draft.group, relation: draft.relation, tags });
    ftsLocators.push({ ftsId: id, sourcePath: relation.sourcePath ?? `${draft.relation}.md`, chunkIndex, ...range });
  }
  // FIX-4：`ki-relation` 辅助向量已取消，不再需要探测并清理旧路径向量。
  const oldDenseIds = relationDenseIds(relation);
  return { mode, denseEntries, denseContentIds: [...new Set(denseContentIds)], denseIds,
    ftsEntries: uniqueFtsEntries, ftsIds, ftsLocators, oldDenseIds: [...new Set(oldDenseIds)],
    oldFtsIds: [...new Set(relation.ftsIds ?? [])], chunkCount: chunks.chunks.length };
}

function otherReferences(scope: string, targetGroup?: string, targetRelation?: string): Set<string> {
  // 批次 2（W5）：全量读双轨（本函数真正需要全量——枚举除目标外全部 relation 的 ID 引用）
  const ids = new Set<string>();
  for (const [group, data] of readAllGroupCaches(scope)) {
    for (const relation of data.hot_relations) {
      if (targetGroup !== undefined && group === targetGroup && relation.text === targetRelation) continue;
      for (const id of relationDenseIds(relation)) ids.add(id);
      for (const id of relation.ftsIds ?? []) ids.add(id);
    }
  }
  return ids;
}

/** 放弃未发布草稿时只清理由本次新建、且没有正式归属的索引 ID。 */
export async function discardUnpublishedIndex(draft: RelationEditDraft): Promise<void> {
  if (draft.publishedRevision) throw new Error('正文已经发布；请重试 finish 清理旧索引');
  const active = otherReferences(draft.scope);
  const previous = new Set([...(draft.oldDenseIds ?? []), ...(draft.oldFtsIds ?? []),
    ...(draft.preexistingDenseIds ?? [])]);
  const dense = (draft.newDenseIds ?? []).filter((id) => !previous.has(id) && !active.has(id));
  const fts = (draft.newFtsIds ?? []).filter((id) => !previous.has(id) && !active.has(id));
  if (dense.length > 0) {
    const result = await vectorDelete({ scope: draft.scope, ids: dense });
    if (result.failedIds.length) throw new Error(`草稿向量清理失败：${result.failedIds.join(',')}`);
  }
  if (fts.length > 0) {
    const result = await ftsDeleteByIds({ scope: draft.scope, ids: fts });
    if (result.failed > 0) throw new Error(`草稿全文索引清理失败：${result.failedIds.join(',')}`);
  }
}

function publishLocalKbAndCache(draft: RelationEditDraft, plan: IndexPlan): void {
  const kbPath = getLocalKbDir(draft.scope, draft.group);
  const kb = readJson<Record<string, string>>(kbPath);
  // 批次 2（W5）：单组读双轨——新布局只读目标组分片（发布临界区语义不变：
  // KB 写→分片写，均为 WAL 单文件原子；写失败补偿回滚 KB 同旧）
  const sharded = hasShardedLayout(draft.scope);
  const cachePath = getRelationsCachePath(draft.scope);
  const legacyCache = sharded ? null : readJson<{ groups?: Record<string, { hot_relations?: Relation[] }> }>(cachePath);
  const groupDoc = sharded ? loadGroupCache(draft.scope, draft.group) : null;
  const relation = sharded
    ? groupDoc?.hot_relations.find((item) => item.text === draft.relation)
    : legacyCache?.groups?.[draft.group]?.hot_relations?.find((item) => item.text === draft.relation);
  if (!kb || !relation || (sharded ? !groupDoc : !legacyCache)) throw new Error('发布前 Relation 已不存在');
  const currentRevision = contentRevision(kb[draft.relation] ?? '');
  if (currentRevision !== draft.baseRevision) {
    throw new Error('正式正文在编辑期间已变化，拒绝覆盖；请重新创建草稿');
  }
  if (metadataRevision({ tags: relation.tags, sourcePath: relation.sourcePath,
    indexMode: relationIndexMode(relation) }) !== draft.baseMetadataRevision) {
    throw new Error('发布前 Relation 标签、来源或索引模式已变化，拒绝覆盖；请重新创建草稿');
  }
  // 进入跨进程发布临界区：置位心跳租约，让另一进程的 view 中断恢复不会把这一瞬
  // （KB 已换、cache 未换）误判成崩溃残留、把刚写上的正文回滚掉。租约只被恢复判据读取，
  // 从不阻塞发布（写失败也照常发布，代价是退回单 owner 假设）。
  beginPublishLease(draft.scope, draft.editId);
  try {
    const priorContent = kb[draft.relation];
    kb[draft.relation] = draft.content;
    writeJson(kbPath, kb);
    /**
     * 编辑发布 = 正文内容变更（REQ-20261120-001）：刷 `updatedAt`；
     * `createdAt` 保持原值（老文档缺省就保持缺省，不补锚点）。
     */
    relation.updatedAt = Date.now();
    if (plan.mode === 'dense') {
      relation.memoryIds = plan.denseContentIds;
      relation.memoryId = plan.denseContentIds[0];
      delete relation.ftsIds;
      delete relation.ftsLocators;
      delete relation.ftsIndexComplete;
    } else {
      relation.ftsIds = plan.ftsIds;
      relation.ftsLocators = plan.ftsLocators;
      relation.ftsIndexComplete = true;
      delete relation.memoryIds;
      delete relation.memoryId;
    }
    relation.editChunkCount = plan.chunkCount;
    try {
      // S-04 I2 补口（2026-10-10）：缓存/分片落盘必须入「元数据提交窗口」—— 自 I4 起读与写
      // 任务**并行**，窗外写会让读看到"KB 已新、列表仍旧"的**跨文件**不一致。
      // 本路径顺序本就正确（① KB 写 → ② 分片写 ⇒ I1 安全，中间态 = 已接受形态），
      // 这里补的是 I2；窗口只包住本组缓存写（毫秒级），对读的影响是极短排队。
      getSharedOperationCoordinator().withMetadataCommitSync(draft.scope, () => {
        if (sharded) {
          writeGroupCache(draft.scope, draft.group, {
            version: 1,
            scope: draft.scope,
            hot_relations: groupDoc!.hot_relations,
            keywords: groupDoc!.keywords ?? [],
            updatedAt: null,
          });
        } else {
          writeJson(cachePath, legacyCache as unknown as Record<string, unknown>);
        }
      });
    } catch (err) {
      // 正常异常立即补偿；进程被强杀的窗口由 recoverInterruptedPublication 处理。
      kb[draft.relation] = priorContent;
      writeJson(kbPath, kb);
      throw err;
    }
    /* REQ-20261230-004：成员文档正文修改 → 记录正文级 diff（不存旧正文） */
    if (relation.eventId) {
      recordDocContentChange(draft.scope, relation.eventId, draft.group, draft.relation, priorContent ?? '', draft.content);
    }
    draft.publishedRevision = draft.revision;
    saveDraft(draft);
  } finally {
    endPublishLease(draft.scope, draft.editId);
  }
}

/**
 * 重启后发现“KB 已换、cache 仍是旧 ID”时，先恢复旧正文再重试发布。
 *
 * 本函数只做判据判定，**自身不含互斥**；跨进程误判由调用方把关：
 * - 同进程：调用方 view 先查 `activeJobs`，发布任务在跑时不会走到这里；
 * - 跨进程：调用方 view 先查 `isPublishLeaseActive`（发布方在 [KB 写, cache 写] 临界区
 *   内置位的心跳，见 relation-edit-draft.beginPublishLease），未过期即视为发布者存活、
 *   跳过恢复。缺了这道把关，另一进程会把“KB 已写、cache 未写”这一瞬误判成中断并回滚 KB，
 *   而发布方之后只再写 cache → 终态 KB 旧、cache/索引新，草稿被标 published 掩盖中间态。
 * - 发布方自己的重试路径（`runFinish`）**不需要**这道把关：它本来就是来接管上次崩溃现场的。
 */
export function recoverInterruptedPublication(draft: RelationEditDraft): boolean {
  if (draft.publishedRevision || !(draft.newDenseIds?.length || draft.newFtsIds?.length)) return false;
  const kbPath = getLocalKbDir(draft.scope, draft.group);
  const kb = readJson<Record<string, string>>(kbPath);
  if (!kb || contentRevision(kb[draft.relation] ?? '') !== draft.revision) return false;
  // 批次 2（W5）：单组读双轨（判据用）
  const relation = loadGroupCache(draft.scope, draft.group)
    ?.hot_relations.find((item) => item.text === draft.relation);
  if (!relation || cacheHasPublishedIds(draft, relation)) return false;
  kb[draft.relation] = draft.baseContent;
  writeJson(kbPath, kb);
  return true;
}

/** 草稿确认写入前中断时，以已发布的正文和 cache ID 恢复提交标记。 */
export function recognizePublishedDraft(draft: RelationEditDraft): boolean {
  if (draft.publishedRevision || !(draft.newDenseIds?.length || draft.newFtsIds?.length)) return false;
  let live;
  try { live = readLiveRelation(draft.scope, draft.group, draft.relation); }
  catch (err) {
    if (String((err as Error).message).includes('Relation 不存在')) return false;
    throw err;
  }
  if (live.revision !== draft.revision || !cacheHasPublishedIds(draft, live.relation)) return false;
  draft.publishedRevision = draft.revision;
  saveDraft(draft);
  return true;
}

async function cleanupOldIds(draft: RelationEditDraft): Promise<void> {
  // 已发布草稿可能在清理失败后的重试前被 sync/import 再次覆盖；目标 Relation
  // 此时也可能重新引用旧 ID，因此与其他 Relation 一样必须受保护。
  const protectedIds = otherReferences(draft.scope);
  const newDense = new Set(draft.newDenseIds ?? []);
  const newFts = new Set(draft.newFtsIds ?? []);
  const oldDense = (draft.oldDenseIds ?? []).filter((id) => !newDense.has(id) && !protectedIds.has(id));
  const oldFts = (draft.oldFtsIds ?? []).filter((id) => !newFts.has(id) && !protectedIds.has(id));
  const errors: string[] = [];
  if (oldDense.length > 0) {
    const deleted = await vectorDelete({ scope: draft.scope, ids: oldDense });
    errors.push(...deleted.errors.map((item) => `${item.id}: ${item.reason}`));
  }
  if (oldFts.length > 0) {
    const deleted = await ftsDeleteByIds({ scope: draft.scope, ids: oldFts });
    if (deleted.failed > 0) errors.push(`旧全文索引清理失败：${deleted.failedIds.join(',')}`);
  }
  if (errors.length > 0) throw new Error(errors.join('；'));
}

async function runFinish(editId: string, scope: string): Promise<void> {
  assertNoPendingVectorMigration(scope);
  const draft = loadDraft(scope, editId);
  draft.status = 'running';
  saveDraft(draft);
  try {
    // 记忆文档（REQ-20261224-004）：纵深防御 —— 即使在途草稿也不能经发布链路改写记忆正文
    // 放在 try 内才能走下方 catch 的失败态落盘（status=failed/retryable=false）
    if (isMemoryGroup(draft.group)) {
      nonRetryable('记忆文档不支持通用编辑发布；请到「知识治理 → 记忆」页编辑');
    }
    if (draft.publishedRevision) {
      // 发布后 Relation 被其他入口删除，也要允许清掉本草稿遗留的旧索引。
      try {
        const current = readLiveRelation(scope, draft.group, draft.relation);
        if (current.revision !== draft.publishedRevision) {
          // 新一轮正式写入已经接管目标；只能清理无引用的旧 ID，不能用旧草稿重写 Wiki。
          await cleanupOldIds(draft);

    /**
     * 档位复核（S-03 §3.5）：hidden 文档编辑完成后不得留下新索引。
     * 发布路径按 `plan.mode` 直接重写 dense/fts，不认阶段 —— 少这一句，
     * 「排查中」的文档被编辑一次就重新变成可检索，而所有断言仍然通过。
     */
    try {
      const latest = loadGroupCache(draft.scope, draft.group)
        ?.hot_relations.find((item) => item.text === draft.relation);
      const visibility = resolveVisibilityOfRelation(draft.scope, latest);
      if (visibility.mode !== 'full') {
        await applyVisibility({
          scope: draft.scope,
          group: draft.group,
          relation: draft.relation,
          to: visibility.mode,
          from: 'full',
        });
      }
    } catch (err) {
      console.warn(`[edit-publish] 档位复核失败（发布已成功，索引可能多留）：${(err as Error).message}`);
    }
          draft.status = 'published';
          delete draft.error;
          saveDraft(draft);
          return;
        }
      }
      catch (err) {
        if (!String((err as Error).message).includes('Relation 不存在')) throw err;
        await cleanupOldIds(draft);
        draft.status = 'published';
        delete draft.error;
        saveDraft(draft);
        return;
      }
    }
    recoverInterruptedPublication(draft);
    const live = readLiveRelation(scope, draft.group, draft.relation);
    // 进程若在 cache 发布后、草稿写回前中断，依据已持久化的新 ID 识别已发布终态。
    // 此时绝不能按新 cache 再规划旧 ID，否则旧向量清理清单会丢失。
    if (!draft.publishedRevision) recognizePublishedDraft(draft);
    if (!draft.publishedRevision) {
      if (live.revision !== draft.baseRevision) {
        nonRetryable('正式正文在编辑期间已变化，拒绝覆盖；请重新创建草稿'
          + '（常见原因：期间有其他写入接管了该文档，例如 ki_sync_relation 整篇覆盖或 Web 端保存）');
      }
      if (live.metadataRevision !== draft.baseMetadataRevision) {
        nonRetryable('Relation 标签、来源或索引模式已变化，拒绝覆盖；请重新创建草稿');
      }
      const plan = await buildIndexPlan(draft, live.relation);
      if (plan.mode === 'dense') await assertVectorDimensionCompatible(scope);
      // docId 按正文、scope、tag 生成，可能已被 ki_store 等非 Relation 写入口占用。
      // 仅首次提交前记录既存 ID；重试时重新扫描会把本草稿的部分写入误认成外部数据。
      if (plan.mode === 'dense' && draft.preexistingDenseIds === undefined) {
        // ★ 必须限定当前 scope：denseIds 由 generateDocId(text, scope) 生成，只可能属于
        //   本草稿；不限定会遍历其它库，任一旧 schema / 迁移中断的库都会阻断本次发布。
        const existing = await vectorFetchDocs(plan.denseIds, { scope });
        draft.preexistingDenseIds = existing.map((doc) => doc.docId);
      }
      draft.newDenseIds = plan.mode === 'dense' ? plan.denseIds : [];
      draft.newDenseContentIds = plan.mode === 'dense' ? plan.denseContentIds : [];
      draft.newFtsIds = plan.mode === 'fts' ? plan.ftsIds : [];
      draft.newFtsLocators = plan.mode === 'fts' ? plan.ftsLocators : [];
      draft.oldDenseIds = plan.oldDenseIds;
      draft.oldFtsIds = plan.oldFtsIds;
      saveDraft(draft); // 先登记待隐藏 ID，之后才允许 zvec 写入
      if (plan.mode === 'dense') {
        const preexisting = new Set(draft.preexistingDenseIds ?? []);
        const pending = plan.denseEntries.filter((entry) => !preexisting.has(generateDocId(entry.text, scope)));
        if (pending.length > 0) {
          const written = await vectorBulkStore({ scope, entries: pending });
          if (written.results.some((item) => !item.success)) {
            throw new Error(`新内容向量写入不完整（${written.succeeded}/${written.totalItems}）`);
          }
        }
      } else {
        const written = await ftsBulkStore(plan.ftsEntries);
        if (written.failed > 0 || written.ids.length !== plan.ftsEntries.length) {
          throw new Error(`新全文索引写入不完整（${written.ids.length}/${plan.ftsEntries.length}）`);
        }
      }
      const afterIndex = readLiveRelation(scope, draft.group, draft.relation);
      if (afterIndex.revision !== draft.baseRevision) {
        nonRetryable('索引写入期间正式正文发生变化，拒绝发布');
      }
      if (afterIndex.metadataRevision !== draft.baseMetadataRevision) {
        nonRetryable('索引写入期间 Relation 标签、来源或索引模式发生变化，拒绝发布');
      }
      publishLocalKbAndCache(draft, plan);
    }
    if (!draft.skipWikiWriteback) {
      const wiki = writeBackToWiki(scope, draft.group, draft.relation, draft.content);
      draft.wikiSynced = wiki.synced;
      if (!wiki.synced) draft.wikiReason = wiki.reason;
      else delete draft.wikiReason;
    }
    await cleanupOldIds(draft);
    draft.status = 'published';
    delete draft.error;
    saveDraft(draft);
  } catch (err) {
    // 记录失败态本身也可能失败（磁盘满/权限/目录被删），不能让异常从 catch 逃逸：
    // 一旦逃逸，任务会停在开头写入的 running 状态，view/finish 的状态判断随之失真。
    try {
      draft.status = 'failed';
      /**
       * 确定性失败必须 `retryable: false`（事件 #131）：能走到这里的结构性失败有三类 ——
       * 显式 `nonRetryable()`；向量集合 schema/维度不兼容（`SchemaMismatchError` 等）；
       * 文件系统权限/只读/磁盘满（`EACCES`/`EROFS`/`ENOSPC`…）。
       * 后两类历史上都落进 `retryable: true` 分支，让调用方以为可以沿用 request_id
       * 重试，实际每次都是同一失败（真机：同一 request_id 重试两次，错误逐字相同）。
       */
      const permanentFailure = describePermanentEditFailure(err);
      draft.error = permanentFailure ?? (err as Error).message;
      draft.retryable = !(err instanceof NonRetryableEditError) && permanentFailure === undefined;
      saveDraft(draft);
    } catch { /* 尽力而为：无法持久化失败态时保持运行中状态，由 view 的中断恢复兜底 */ }
  }
}

/** 已在同 scope OperationCoordinator 内的 HTTP 编辑请求直接发布，避免重复入队自等待。 */
export async function finishRelationEditNow(draft: RelationEditDraft): Promise<RelationEditDraft> {
  if (activeJobs.has(draft.editId)) throw new Error('编辑发布已在进行中');
  const task = runFinish(draft.editId, draft.scope);
  activeJobs.set(draft.editId, task);
  try {
    await task;
  } finally {
    activeJobs.delete(draft.editId);
  }
  return loadDraft(draft.scope, draft.editId);
}

/** 排进同 scope 队列，工具调用立即返回；任务结果通过 view 查询。 */
export function queueRelationEditFinish(draft: RelationEditDraft): void {
  if (activeJobs.has(draft.editId)) return;
  const task = getSharedOperationCoordinator().submit(
    { operation: 'edit-relation-finish', params: { scope: draft.scope, editId: draft.editId } },
    () => runFinish(draft.editId, draft.scope), draft.scope,
  ).then(() => undefined);
  activeJobs.set(draft.editId, task);
  void task.then(() => activeJobs.delete(draft.editId), () => activeJobs.delete(draft.editId));
}
