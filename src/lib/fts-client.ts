/**
 * fts-client.ts —— FTS-only Collection 适配层。
 *
 * 与 vector-client 的 hybrid Collection 完全分离：不声明 dense schema、
 * 不构造 embedding provider，只负责文本/标量写入和 FTS 查询。
 */

import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import {
  ZvecEngine,
  type Doc,
  type Filter,
  type Hit,
  type ZvecEngineConfig,
} from '../../dist/zvec-engine/index.js';
import { loadConfig, resolveScope } from './config.js';
import { parseContentTags } from './constants.js';
import { getScopeFtsCollectionPath } from './scope-collection.js';

const COLLECTION_NAME = 'kisearch_fts';
const CONTENT_FIELD = 'content';
const SCOPE_FIELD = 'scope';
const GROUP_FIELD = 'group';
const RELATION_FIELD = 'relation';
const TAG_FIELD = 'tag';

export interface FtsStoreEntry {
  text: string;
  scope: string;
  group: string;
  relation: string;
  /** 文档标签（FIX-4：数组字段；不传 = 无标签，写入空数组） */
  tags?: string[];
}

export interface FtsSearchResult {
  ftsId: string;
  content: string;
  score: number;
  scope?: string;
  group?: string;
  relation?: string;
  /** 文档标签数组；无标签时不输出该字段 */
  tags?: string[];
}

const engines = new Map<string, Promise<ZvecEngine>>();
let operationTail: Promise<void> = Promise.resolve();

function serializeFtsOp<T>(op: () => Promise<T>): Promise<T> {
  const run = operationTail.then(op, op);
  operationTail = run.then(() => undefined, () => undefined);
  return run;
}

function buildConfig(scope: string): ZvecEngineConfig {
  const config = loadConfig();
  return {
    dbPath: getScopeFtsCollectionPath(config, scope),
    collection: {
      name: COLLECTION_NAME,
      scalarFields: [
        { name: CONTENT_FIELD, dataType: 'STRING' },
        { name: SCOPE_FIELD, dataType: 'STRING', indexed: true },
        { name: GROUP_FIELD, dataType: 'STRING', indexed: true },
        { name: RELATION_FIELD, dataType: 'STRING', indexed: true },
        { name: TAG_FIELD, dataType: 'ARRAY_STRING', indexed: true },
      ],
      fts: { field: CONTENT_FIELD, tokenizer: 'jieba' },
    },
  };
}

/**
 * 打开已有 FTS 集合时的 schema 断言（FIX-4）。
 *
 * **为什么必须有**：旧 FTS 集合（`tag` 为 STRING）在 zvec 里 `open` 是**成功的**
 * ——它不校验 schema。于是症状变成"静默半坏"：
 *   写入数组 → `Expected scalar field[tag] to be a string`
 *   contain_any 查询 → `requires ARRAY_STRING field, got "tag": STRING`
 * 报错零散且都不指向"需要重建"，用户很难定位。加断言后打开即 fail-loud。
 *
 * 注意与 dense 的区别：dense 侧的 `schemaAssert` 会连自救路径一起挡住（P0），
 * 所以那边额外开了只读诊断通道；FTS 侧重建走 `deleteFtsCollection` + `create`，
 * **不经过 open**，因此这里可以直接严格。
 */
const FTS_SCHEMA_ASSERT = {
  scalarFields: [
    { name: CONTENT_FIELD, dataType: 'STRING' as const },
    { name: SCOPE_FIELD, dataType: 'STRING' as const, indexed: true },
    { name: GROUP_FIELD, dataType: 'STRING' as const, indexed: true },
    { name: RELATION_FIELD, dataType: 'STRING' as const, indexed: true },
    { name: TAG_FIELD, dataType: 'ARRAY_STRING' as const, indexed: true },
  ],
};

function collectionExists(scope: string): boolean {
  const path = getScopeFtsCollectionPath(loadConfig(), scope);
  try {
    return fs.statSync(path).isDirectory() && fs.readdirSync(path).length > 0;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw err;
  }
}

/**
 * FTS 文档 ID。
 *
 * FIX-4：**tag 不再参与**——一份内容一条 FTS 文档，多标签存 `tags` 数组。
 * 与原 `tag ?? ''` 段相比，存量 ftsId 全部作废，需 `deleteFtsCollection` +
 * `rebuildFtsOnlyScope` 重建（仅影响 `import --no-vector` 的文档）。
 */
function ftsId(entry: FtsStoreEntry): string {
  return createHash('sha256')
    .update(`fts\0${entry.scope}\0${entry.group}\0${entry.relation}\0${entry.text}`)
    .digest('hex')
    .slice(0, 32);
}

export function getFtsDocId(entry: FtsStoreEntry): string {
  return ftsId(entry);
}

/**
 * 旧 FTS 集合（`tag` 为 STRING）的就地迁移。
 *
 * **为什么需要**（P0）：zvec **没有**改列 API（`alterColumnSync` / `addColumnSync` /
 * `dropColumnSync` 全部不存在，只在 `create` 时固定 schema），所以旧库无法原地升级；
 * 而加了 `schemaAssert` 后又是"打开即失败"，连删旧文档都做不到——
 * 用户看到的就是 `fts-cleanup` 报 `expected ARRAY_STRING, got STRING`，重建也救不回来。
 *
 * **做法**：读出全部文档 → 删集合 → 按新 schema 重建 → 逐条写回。
 *   - `tag` 是标量 STRING，统一转成单元素数组（`'ki-search'` → `['ki-search']`），
 *     与读侧的 `readFtsTags` 兼容逻辑一致；
 *   - 不重算 ftsId（它已不含 tag 段），所以文档 ID 保持不变，`relations-cache.ftsIds`
 *     仍然对得上，无需回写元数据。
 *
 * **前提**：FTS 集合无 dense 字段（纯文本索引），迁移不涉及 embedding，代价只有读写一遍。
 *
 * ⚠️ `listIds` 无游标且上限 10000。若文档数达到上限，宁可**放弃迁移并回退**旧库，
 * 也不做"迁移一半"——半迁移的库既不是旧 schema 也不是新 schema，比现状更难收拾。
 */
async function migrateLegacyFtsCollection(scope: string): Promise<void> {
  const config = loadConfig();
  const dbPath = getScopeFtsCollectionPath(config, scope);
  const newCfg = buildConfig(scope);

  const legacy = await ZvecEngine.open({ dbPath, collectionName: COLLECTION_NAME });
  let docs: Doc[] = [];
  let truncated = false;
  try {
    const info = await legacy.info();
    const DOC_CAP = 10_000;
    truncated = info.docCount > DOC_CAP;
    if (!truncated && info.docCount > 0) {
      const ids = await legacy.listIds(undefined, DOC_CAP);
      truncated = ids.length >= DOC_CAP;
      if (!truncated) {
        docs = await legacy.fetch(ids, false);
      }
    }
  } finally {
    await legacy.close().catch(() => { /* 关闭失败不影响后续重建 */ });
  }

  if (truncated) {
    throw new Error(
      `旧全文索引集合文档数超过 ${10000} 条上限，无法安全迁移（listIds 无游标分页）。`
      + `请先执行 ki restore <scope> --rebuild-vector 重建全文索引，或减少数据量后重试`,
    );
  }

  // 写临时目录 → 原子切换（**不能**先删旧库再重建）。
  //
  // ⚠️ 顺序很关键：早期实现是「删旧目录 → create → 写回」，一旦进程在删库之后、
  // 写回之前中断（Ctrl+C / OOM / kill），FTS 集合就空了——只能靠
  // `ki restore --rebuild-vector` 从 local KB 重新切分恢复，期间该 scope 的
  // 全文检索完全不可用。改为「先写 staging，成功后再 rename 换位」：
  // 任一步失败，旧库仍完好，只是迁移没发生（下次调用会再试）。
  //
  // ⚠️ 也不能用 `deleteFtsCollection` 收尾：它内部 `closeFtsEngine` →
  // `await engines.get(scope)`，而本函数正在 `getEngine` 的 `serializeFtsOp` 里，
  // engines 里的 promise 就是自己 ⇒ 自等待挂死。这里直接操作目录。
  const target = getScopeFtsCollectionPath(config, scope);
  const staging = `${target}.migrating-${process.pid}`;
  const backup = `${target}.legacy-${process.pid}`;

  // 清掉同 PID 的历史残留（上一次异常中断留下的）
  for (const stale of [staging, backup]) {
    if (fs.existsSync(stale)) fs.rmSync(stale, { recursive: true, force: true });
  }

  fs.mkdirSync(path.dirname(staging), { recursive: true, mode: 0o700 });
  const fresh = await ZvecEngine.create({ ...newCfg, dbPath: staging });
  try {
    if (docs.length > 0) {
      await fresh.upsert(docs.map((doc) => {
        // tag: STRING → 单元素数组（与读侧 readFtsTags 的兼容口径一致）
        const fields = doc.fields ?? {};
        const tags = readFtsTags(fields[TAG_FIELD]) ?? [];
        return {
          id: doc.id,
          text: doc.text ?? '',
          fields: { ...fields, [TAG_FIELD]: tags },
        };
      }));
    }
  } catch (err) {
    await fresh.close().catch(() => { /* best effort */ });
    fs.rmSync(staging, { recursive: true, force: true });
    throw err;
  }
  await fresh.close().catch(() => { /* best effort */ });

  // 原子换位：旧库先挪开 → staging 就位 → 删备份。
  // 任一步失败都尝试把旧库挪回去，保证「要么旧、要么新」，不留半个库。
  try {
    if (fs.existsSync(target)) fs.renameSync(target, backup);
    fs.renameSync(staging, target);
    fs.rmSync(backup, { recursive: true, force: true });
  } catch (err) {
    // 回滚：target 若已被挪走且 staging 未就位，把旧库还原
    if (!fs.existsSync(target) && fs.existsSync(backup)) {
      try { fs.renameSync(backup, target); } catch { /* 还原也失败：保留 backup 供人工恢复 */ }
    }
    fs.rmSync(staging, { recursive: true, force: true });
    throw err;
  }
  console.log(`[fts] 旧索引集合已就地迁移（tag: STRING → ARRAY_STRING，${docs.length} 条文档）`);
}

async function getEngine(scope: string): Promise<ZvecEngine> {
  const existing = engines.get(scope);
  if (existing) return existing;
  let promise: Promise<ZvecEngine>;
  promise = serializeFtsOp(async () => {
    const current = engines.get(scope);
    // 当前 promise 已先登记到 map 供并发调用复用；不能把自己作为结果返回，
    // 否则 await promise 会形成自等待，短进程里表现为 pending promise。
    if (current && current !== promise) return current;
    const cfg = buildConfig(scope);
    fs.mkdirSync(path.dirname(cfg.dbPath), { recursive: true, mode: 0o700 });
    let engine: ZvecEngine;
    if (!collectionExists(scope)) {
      engine = await ZvecEngine.create(cfg);
    } else {
      try {
        engine = await ZvecEngine.open({ dbPath: cfg.dbPath, collectionName: COLLECTION_NAME, schemaAssert: FTS_SCHEMA_ASSERT });
      } catch (err) {
        // 旧 schema（tag=STRING）：先就地迁移，再用新 schema 打开。
        // 迁移失败则原样抛出，绝不在半迁移状态上继续写。
        if (!/(schemaAssert|dataType|ARRAY_STRING)/i.test(String((err as Error).message))) throw err;
        await migrateLegacyFtsCollection(scope);
        engine = await ZvecEngine.open({ dbPath: cfg.dbPath, collectionName: COLLECTION_NAME, schemaAssert: FTS_SCHEMA_ASSERT });
      }
    }
    engines.set(scope, Promise.resolve(engine));
    return engine;
  });
  engines.set(scope, promise);
  try {
    return await promise;
  } catch (err) {
    if (engines.get(scope) === promise) engines.delete(scope);
    throw err;
  }
}

async function withEngine<T>(scope: string, op: (engine: ZvecEngine) => Promise<T>): Promise<T> {
  const engine = await getEngine(scope);
  try {
    return await op(engine);
  } catch (err) {
    // 与 vector-client 的自愈策略一致：句柄损坏时下次调用重新打开。
    engines.delete(scope);
    try { await engine.close(); } catch { /* best effort */ }
    throw err;
  }
}

function filterForScope(
  scope: string,
  group?: string,
  relation?: string,
  tags?: string[],
  tagsAll?: string[],
  excludeTags?: string[],
): Filter {
  const clauses: Filter[] = [{ field: SCOPE_FIELD, op: '==', value: scope }];
  if (group !== undefined) clauses.push({ field: GROUP_FIELD, op: '==', value: group });
  if (relation !== undefined) clauses.push({ field: RELATION_FIELD, op: '==', value: relation });
  // FIX-4：tags 是数组字段，只能用包含式；不传则不过滤
  if (tags && tags.length > 0) clauses.push({ field: TAG_FIELD, op: 'contain_any', values: tags });
  // 记忆检索专用（REQ-20261224-004）：同时包含全部标签（内置记忆标签 + 锚点编码标签）
  // 与 vector-client.buildScopeTagFilter 同口径：trim + 小写 + 去空，避免大小写/空串导致 contain_all 静默零命中
  if (tagsAll && tagsAll.length > 0) {
    // 与 vector-client 同口径：归一化后为空时拒绝退化成不过滤查询（记忆隔离边界）
    const cleaned = parseContentTags(tagsAll.join(','));
    if (cleaned.length === 0) {
      throw new Error('tagsAll 不能为空：contain_all 标签集归一化后为空，拒绝退化为不过滤查询');
    }
    clauses.push({ field: TAG_FIELD, op: 'contain_all', values: cleaned });
  }
  // 来源隔离（REQ-20261225-003 · S-01）：排除含任一标签的文档（引擎 NOT CONTAIN_ANY）
  if (excludeTags && excludeTags.length > 0) {
    const cleanedExclude = parseContentTags(excludeTags.join(','));
    if (cleanedExclude.length > 0) {
      clauses.push({ field: TAG_FIELD, op: 'not_contain_any', values: [...new Set(cleanedExclude)] });
    }
  }
  return clauses.length === 1 ? clauses[0] : { and: clauses };
}

export async function ftsBulkStore(entries: FtsStoreEntry[]): Promise<{ ids: string[]; failed: number }> {
  if (entries.length === 0) return { ids: [], failed: 0 };
  const byScope = new Map<string, FtsStoreEntry[]>();
  for (const entry of entries) {
    const scope = resolveScope(loadConfig(), entry.scope);
    const list = byScope.get(scope) ?? [];
    list.push({ ...entry, scope });
    byScope.set(scope, list);
  }
  const ids: string[] = [];
  let failed = 0;
  for (const [scope, scoped] of byScope) {
    const result = await withEngine(scope, (engine) => engine.upsert(scoped.map((entry) => ({
      id: ftsId(entry),
      text: entry.text,
      fields: {
        [SCOPE_FIELD]: scope,
        [GROUP_FIELD]: entry.group,
        [RELATION_FIELD]: entry.relation,
        // 恒写数组（§4.3 E1）：省略或 null 会破坏 NOT CONTAIN_ANY 语义
        [TAG_FIELD]: entry.tags ?? [],
      },
    }))));
    ids.push(...scoped.filter((_, i) => !result.errors?.some((e) => e.id === ftsId(scoped[i]))).map(ftsId));
    failed += result.failed;
  }
  return { ids, failed };
}

/** 从 FTS 文档读回标签数组；无标签返回 undefined（不输出该字段） */
function readFtsTags(raw: unknown): string[] | undefined {
  const list = Array.isArray(raw)
    ? raw.filter((x): x is string => typeof x === 'string' && x.length > 0)
    : typeof raw === 'string' && raw.length > 0
      ? [raw]
      : [];
  return list.length > 0 ? list : undefined;
}

function toResult(hit: Hit): FtsSearchResult {
  return {
    ftsId: hit.id,
    content: hit.text ?? String(hit.fields[CONTENT_FIELD] ?? ''),
    score: hit.score,
    scope: hit.fields[SCOPE_FIELD] !== undefined ? String(hit.fields[SCOPE_FIELD]) : undefined,
    group: hit.fields[GROUP_FIELD] !== undefined ? String(hit.fields[GROUP_FIELD]) : undefined,
    relation: hit.fields[RELATION_FIELD] !== undefined ? String(hit.fields[RELATION_FIELD]) : undefined,
    tags: readFtsTags(hit.fields[TAG_FIELD]),
  };
}

export async function ftsSearch(params: {
  scope: string;
  query: string;
  limit?: number;
  group?: string;
  relation?: string;
  tags?: string[];
  /** 同时包含全部标签（contain_all）；缺省不启用 */
  tagsAll?: string[];
  /** 排除包含任一这些标签的文档（not_contain_any）；缺省不启用（REQ-20261225-003 · S-01） */
  excludeTags?: string[];
}): Promise<FtsSearchResult[]> {
  const scope = resolveScope(loadConfig(), params.scope);
  if (!collectionExists(scope)) return [];
  const hits = await withEngine(scope, (engine) => engine.ftsSearch({
    match: params.query,
    topk: params.limit ?? 10,
    filter: filterForScope(scope, params.group, params.relation, params.tags, params.tagsAll, params.excludeTags),
  }));
  return hits.map(toResult);
}

export async function ftsDeleteByFilter(params: {
  scope: string;
  group?: string;
  relation?: string;
  tags?: string[];
}): Promise<number> {
  const scope = resolveScope(loadConfig(), params.scope);
  if (!collectionExists(scope)) return 0;
  return withEngine(scope, async (engine) => {
    const ids = await engine.listIds(filterForScope(scope, params.group, params.relation, params.tags), 10_000);
    if (ids.length === 0) return 0;
    const result = await engine.delete(ids);
    return result.ok;
  });
}

/** 删除 FTS-only collection 中已登记的文档 ID；NOT_FOUND 视为幂等成功。 */
export async function ftsDeleteByIds(params: { scope: string; ids: string[] }): Promise<{ deleted: number; failed: number; failedIds: string[] }> {
  const scope = resolveScope(loadConfig(), params.scope);
  const ids = [...new Set(params.ids.filter(Boolean))];
  if (ids.length === 0 || !collectionExists(scope)) return { deleted: 0, failed: 0, failedIds: [] };
  return withEngine(scope, async (engine) => {
    const result = await engine.delete(ids);
    const reportedErrors = result.errors ?? [];
    const failedErrors = reportedErrors.filter((error) => error.code !== 'NOT_FOUND');
    // 如底层只报告失败总数而未给出逐 ID 错误，保守保留本次全部待删 ID，避免
    // 调用方丢失对潜在残留文档的追踪能力。
    const hasUnattributedFailures = result.failed > reportedErrors.length || failedErrors.some((error) => !error.id);
    const failedIds = hasUnattributedFailures
      ? ids
      : [...new Set(failedErrors.map((error) => error.id).filter(Boolean))];
    return {
      deleted: Math.max(0, result.ok),
      failed: hasUnattributedFailures ? result.failed : failedIds.length,
      failedIds,
    };
  });
}

/**
 * 删除某 scope 的 FTS-only collection 目录（scope delete / clear 用）。
 * 先关闭本进程内的 engine，再按 getScopeFtsCollectionPath 的路径守卫删除目录。
 */
export async function deleteFtsCollection(scopeInput: string): Promise<{ removed: boolean; path: string }> {
  const config = loadConfig();
  const scope = resolveScope(config, scopeInput);
  await closeFtsEngine(scope);
  const target = getScopeFtsCollectionPath(config, scope);
  if (!fs.existsSync(target)) return { removed: false, path: target };
  fs.rmSync(target, { recursive: true, force: true });
  return { removed: true, path: target };
}

export async function closeFtsEngine(scope?: string): Promise<void> {
  const targets = scope ? [[scope, engines.get(scope)] as const] : [...engines.entries()];
  for (const [key, promise] of targets) {
    if (!promise) continue;
    engines.delete(key);
    try { await (await promise).close(); } catch { /* best effort */ }
  }
}
