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
  type Filter,
  type Hit,
  type ZvecEngineConfig,
} from '../../dist/zvec-engine/index.js';
import { loadConfig, resolveScope } from './config.js';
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
    const engine = collectionExists(scope)
      ? await ZvecEngine.open({ dbPath: cfg.dbPath, collectionName: COLLECTION_NAME, schemaAssert: FTS_SCHEMA_ASSERT })
      : await ZvecEngine.create(cfg);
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

function filterForScope(scope: string, group?: string, relation?: string, tags?: string[]): Filter {
  const clauses: Filter[] = [{ field: SCOPE_FIELD, op: '==', value: scope }];
  if (group !== undefined) clauses.push({ field: GROUP_FIELD, op: '==', value: group });
  if (relation !== undefined) clauses.push({ field: RELATION_FIELD, op: '==', value: relation });
  // FIX-4：tags 是数组字段，只能用包含式；不传则不过滤
  if (tags && tags.length > 0) clauses.push({ field: TAG_FIELD, op: 'contain_any', values: tags });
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
}): Promise<FtsSearchResult[]> {
  const scope = resolveScope(loadConfig(), params.scope);
  if (!collectionExists(scope)) return [];
  const hits = await withEngine(scope, (engine) => engine.ftsSearch({
    match: params.query,
    topk: params.limit ?? 10,
    filter: filterForScope(scope, params.group, params.relation, params.tags),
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
