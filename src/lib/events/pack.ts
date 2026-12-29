import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { extractImageRefs } from '../markdown-image-refs.js';
import { normalizeImageRef, resolveAssetPath } from '../asset-path.js';
import { getLocalKbDir } from '../scope.js';
import { walWrite } from '../wal.js';
import { readJson } from '../store.js';
import { groupToRelDir, isSafeGroupPath } from '../import-path.js';
import { isUnsafeRelationName } from '../wiki-doc-path.js';
import { loadGroupCache, readAllGroupCaches } from '../group-cache.js';
import { isMemoryGroup, assertNoReservedMemoryTags } from '../memory/constants.js';
import { collectMembers, type MemberDoc } from './members.js';
import { readAskRunning } from './analysis-ask-store.js';
import { listTypes, validateStages } from './type-service.js';
import { readStageLogs } from './stage-log.js';
import {
  allocateShortId,
  getEventsDir,
  readAllEvents,
  readTypesDoc,
  writeEvent,
  writeTypesDoc,
} from './store.js';
import type { EventRecord, EventTypeRecord } from './types.js';

/**
 * 事件目录包（2026-12-28）。
 *
 * 磁盘 / 压缩包结构（一个事件一个 JSON 文件）：
 *   events/_event-dir.json     清单标记：{ kind, version: 2, scope, events: [{ id, file }] }
 *   events/<eventId>.json      单事件：event / type / logs / history / docs 元数据（不含正文与图片 base64）
 *   <group>/<name>.md          关联文档正文（与 `ki export` 的 Wiki 目录同构）
 *   <group>/<asset>            关联文档引用的图片附件
 *
 * 旧版 v1（单文件内联 `items[]`，含文档正文与图片 base64）仍可解析，保证旧 Wiki 包可导入。
 * 内存中的 `Pack` 保持旧形状（`version: 1` + `items`），`importEvents` 消费方无需感知文件拆分。
 */

export const EVENT_MARKER = 'events/_event-dir.json';

/** 事件包导出/导入的可判别错误：HTTP 层按 code 映射状态码，避免依赖中文文案。 */
export class EventPackError extends Error {
  readonly code: 'EVENT_NOT_FOUND' | 'EVENT_PACK_INVALID';
  constructor(code: 'EVENT_NOT_FOUND' | 'EVENT_PACK_INVALID', message: string) {
    super(message);
    this.name = 'EventPackError';
    this.code = code;
  }
}
const FRONTMATTER_RE = /^---\r?\ngroupPath: [^\n]*\nrelation: [^\n]*\nexportedAt: [^\n]*\n---\r?\n/;
const EVENT_FILE_RE = /^evt_[a-z0-9]+_[a-z0-9]+\.json$/;
const id = z.string().regex(/^evt_[a-z0-9]+_[a-z0-9]+$/);
const name = z
  .string()
  .trim()
  .min(1)
  .refine(
    (s) =>
      !isUnsafeRelationName(s) &&
      !s.includes('\0') &&
      !['.', '__proto__', 'constructor', 'prototype'].includes(s),
  );
const group = z
  .string()
  .trim()
  .min(1)
  .refine(
    (s) =>
      isSafeGroupPath(s) &&
      !isMemoryGroup(s) &&
      s.split('/').every((p) => !p.startsWith('.') && name.safeParse(p).success),
  );
const stage = z.object({
  key: z.string().regex(/^st_[0-9]+$/),
  name: z.string().min(1),
  visibility: z.enum(['full', 'fts-only', 'hidden']),
  disabled: z.boolean().optional(),
  originalName: z.string().optional(),
});
const eventType = z.object({
  name: z.string().min(1),
  description: z.string().optional(),
  stages: z.array(stage).min(2),
  terminalAction: z.enum(['keep', 'trash']),
  fallbackDays: z.number().nullable(),
});
const event = z.object({
  id,
  title: z.string().min(1),
  description: z.string().optional(),
  expectedEffect: z.string().optional(),
  stageKey: z.string(),
  closedAt: z.number().nullable(),
  terminatedAt: z.number().nullable().optional(),
  createdAt: z.number(),
  updatedAt: z.number(),
});
const docMeta = z.object({
  group,
  name,
  tags: z.array(z.string()).optional(),
  visibilityOverride: z.enum(['full', 'hidden']).optional(),
});
const doc = docMeta.extend({
  // 允许空正文：导出时缺 KB 正文的关联文档保留元数据占位，导入端对该事件逐条报错而不是让整包导出失败。
  content: z.string(),
  assets: z.array(z.object({ ref: z.string(), bytes: z.base64() })).optional(),
});
const sidecar = z.looseObject({ version: z.literal(1), eventId: id });
const history = z.object({
  refs: sidecar
    .extend({
      refs: z.array(z.looseObject({ group, name, scope: z.string(), sourceScope: z.string().optional() })),
    })
    .optional(),
  analysis: sidecar
    .extend({
      confirmed: z.array(z.object({}).passthrough()),
      draft: z.looseObject({ status: z.string() }).nullable(),
    })
    .optional(),
  ask: sidecar
    .extend({
      turns: z.array(
        z.looseObject({ id: z.string(), question: z.string(), answer: z.string(), at: z.number() }),
      ),
      updatedAt: z.number(),
    })
    .optional(),
  sink: sidecar.extend({ status: z.string() }).optional(),
  commits: sidecar.extend({ commits: z.array(z.looseObject({ id: z.string() })) }).optional(),
  issues: sidecar.extend({ issues: z.array(z.looseObject({ id: z.string() })) }).optional(),
  find: sidecar.extend({ draft: z.looseObject({ status: z.string() }).nullable() }).optional(),
});
const stageLog = z.object({
  eventId: id,
  fromKey: z.string().nullable(),
  toKey: z.string(),
  at: z.number(),
  by: z.enum(['user', 'ai']),
  note: z.string().optional(),
  status: z.enum(['committed', 'aborted']).optional(),
});
const item = z.object({
  event,
  type: eventType,
  docs: z.array(doc),
  logs: z.array(stageLog),
  history,
});
const legacySchema = z.object({
  kind: z.literal('ki-event-directory'),
  version: z.literal(1),
  scope: z.string().min(1),
  items: z.array(item),
});
const eventFileSchema = z.object({
  kind: z.literal('ki-event'),
  version: z.literal(1),
  eventId: id,
  event,
  type: eventType,
  docs: z.array(docMeta),
  logs: z.array(stageLog),
  history,
});
const markerSchema = z.object({
  kind: z.literal('ki-event-directory'),
  version: z.literal(2),
  scope: z.string().min(1),
  events: z.array(z.object({ id, file: z.string().regex(EVENT_FILE_RE) })),
});
type Item = z.infer<typeof item>;
type Pack = z.infer<typeof legacySchema>;
type History = Item['history'];
export interface EventPackItemError {
  path: string;
  error: string;
}
interface ParsedPackage {
  pack: Pack;
  skip: Set<string>;
  errors: EventPackItemError[];
}
const parts = Object.keys(history.shape) as (keyof History)[];
const hash = (data: unknown) => createHash('sha256').update(JSON.stringify(data)).digest('hex');
const file = (scope: string, key: string, suffix: string) => path.join(getEventsDir(scope), key + '.' + suffix);
const docPath = (d: { group: string; name: string }) => path.posix.join(groupToRelDir(d.group), d.name + '.md');
const stripFrontmatter = (text: string) => text.replace(FRONTMATTER_RE, '');
function snapshot(
  scope: string,
  record: EventRecord,
  members = collectMembers(scope, record.id),
  opts: {
    types?: Map<string, EventTypeRecord | null>;
    kbCache?: Map<string, Record<string, string | { moduleInfo?: string; content?: string }> | null>;
  } = {},
): Item {
  const types = opts.types ?? new Map<string, EventTypeRecord | null>();
  if (!types.has(record.typeId)) types.set(record.typeId, listTypes(scope).find((t) => t.id === record.typeId) ?? null);
  const type = types.get(record.typeId);
  const kbCache = opts.kbCache ?? new Map();
  const docs = members
    .map(({ group, name, relation }) => {
      if (!kbCache.has(group)) {
        kbCache.set(group, readJson<Record<string, string | { moduleInfo?: string; content?: string }>>(getLocalKbDir(scope, group)));
      }
      const entry = kbCache.get(group)?.[name];
      const content = typeof entry === 'string' ? entry : (entry?.moduleInfo ?? entry?.content);
      // 缺正文的关联文档不阻断整包：保留元数据与空正文占位，由导入端记录错误而不是在导出端 throw。
      if (content === undefined || !content.trim()) {
        return {
          group,
          name,
          content: '',
          assets: undefined,
          tags: relation.tags,
          visibilityOverride: relation.visibilityOverride,
        };
      }
      const assets = [];
      for (const ref of new Set(extractImageRefs(content))) {
        const asset = resolveAssetPath(scope, group, ref);
        if (asset.ok && fs.existsSync(asset.absPath) && fs.realpathSync(asset.absPath) === asset.absPath) {
          assets.push({ ref, bytes: fs.readFileSync(asset.absPath, 'base64') });
        }
      }
      return {
        group,
        name,
        content,
        assets: assets.length ? assets : undefined,
        tags: relation.tags,
        visibilityOverride: relation.visibilityOverride,
      };
    })
    .sort((a, b) => docPath(a).localeCompare(docPath(b)));
  const raw: Record<string, unknown> = {};
  for (const part of parts) {
    const p = file(scope, record.id, part + '.json');
    if (fs.existsSync(p)) raw[part] = readJson(p);
  }
  return item.parse({ event: record, type, docs, logs: readStageLogs(scope, record.id), history: raw });
}
function portable(h: History, source: string, target: string) {
  if (h.refs)
    for (const ref of h.refs.refs) {
      ref.scope = target;
      delete ref.createdByEvent;
      if (ref.sourceScope === source) ref.sourceScope = target;
    }
  if (h.analysis) {
    for (const loc of h.analysis.confirmed) loc.targetDir = '';
    if (h.analysis.draft) {
      h.analysis.draft.targetDir = '';
      delete h.analysis.draft.codeRootsSnapshot;
      delete h.analysis.draft.liveThinking;
      delete h.analysis.draft.bootId;
    }
  }
  if (h.sink) {
    h.sink.wikiRoot = '';
    h.sink.scope = target;
    if (h.sink.targetScope === source) h.sink.targetScope = target;
    h.sink.pendingDelete = null;
    delete h.sink.pendingDeletes;
    h.sink.bootId = '';
  }
  for (const run of [h.analysis?.draft, h.sink, h.find?.draft]) {
    if (run && ['running', 'queued'].includes(run.status)) run.status = 'cancelled';
  }
}
export function exportEvents(scope: string, only?: string): Pack {
  const records = readAllEvents(scope).filter((e) => !only || e.id === only);
  if (only && !records.length) throw new EventPackError('EVENT_NOT_FOUND', '事件不存在');
  // 全库只扫描一次关系分片，避免每个事件重复读整座库。
  const members = new Map<string, MemberDoc[]>();
  if (records.length)
    for (const [group, cache] of readAllGroupCaches(scope)) {
      for (const relation of cache.hot_relations) {
        if (!relation.eventId) continue;
        const docs = members.get(relation.eventId) ?? [];
        docs.push({ group, name: relation.text, relation });
        members.set(relation.eventId, docs);
      }
    }
  const types = new Map<string, EventTypeRecord | null>();
  const kbCache = new Map<string, Record<string, string | { moduleInfo?: string; content?: string }> | null>();
  const items = records.map((record) => snapshot(scope, record, members.get(record.id) ?? [], { types, kbCache }));
  for (const row of items) portable(row.history, scope, scope);
  return { kind: 'ki-event-directory', version: 1, scope, items };
}
function serializeEventFile(row: Item) {
  return {
    kind: 'ki-event' as const,
    version: 1 as const,
    eventId: row.event.id,
    event: row.event,
    type: row.type,
    docs: row.docs.map((d) => ({
      group: d.group,
      name: d.name,
      ...(d.tags !== undefined ? { tags: d.tags } : {}),
      ...(d.visibilityOverride !== undefined ? { visibilityOverride: d.visibilityOverride } : {}),
    })),
    logs: row.logs,
    history: row.history,
  };
}
function serializeMarker(pack: Pack) {
  return {
    kind: 'ki-event-directory' as const,
    version: 2 as const,
    scope: pack.scope,
    events: pack.items.map((row) => ({ id: row.event.id, file: row.event.id + '.json' })),
  };
}
/** 组装独立事件包（zip 用）：每个事件一个 JSON + 关联文档 md + 引用到的图片 */
export function exportEventFiles(scope: string, only?: string): Array<{ path: string; content: Buffer }> {
  const pack = exportEvents(scope, only);
  const files: Array<{ path: string; content: Buffer }> = [
    { path: EVENT_MARKER, content: Buffer.from(JSON.stringify(serializeMarker(pack), null, 2) + '\n') },
  ];
  const seen = new Set<string>([EVENT_MARKER]);
  for (const row of pack.items) {
    const eventPath = `events/${row.event.id}.json`;
    seen.add(eventPath);
    files.push({
      path: eventPath,
      content: Buffer.from(JSON.stringify(serializeEventFile(row), null, 2) + '\n'),
    });
    for (const d of row.docs) {
      const p = docPath(d);
      if (!seen.has(p)) {
        seen.add(p);
        files.push({ path: p, content: Buffer.from(d.content) });
      }
      for (const asset of d.assets ?? []) {
        const parsed = normalizeImageRef(asset.ref);
        if (!parsed.ok) continue;
        const rel = path.posix.join(groupToRelDir(d.group), parsed.rel);
        if (seen.has(rel)) continue;
        seen.add(rel);
        files.push({ path: rel, content: Buffer.from(asset.bytes, 'base64') });
      }
    }
  }
  return files;
}
export function writeEventMarker(scope: string, root: string) {
  const pack = exportEvents(scope);
  const dest = path.join(root, EVENT_MARKER);
  const dir = path.dirname(dest);
  if (fs.existsSync(dir) && fs.lstatSync(dir).isSymbolicLink()) throw Error('事件目录不能是软链接');
  if (fs.existsSync(dest)) {
    if (fs.lstatSync(dest).isSymbolicLink()) throw Error('事件目录标记不能是软链接');
    let existing: { kind?: string; scope?: string };
    try {
      existing = JSON.parse(fs.readFileSync(dest, 'utf8')) as { kind?: string; scope?: string };
    } catch {
      throw Error(`已有事件目录标记损坏，请先检查或移除 ${dest}`);
    }
    if (existing.kind !== pack.kind || existing.scope !== scope)
      throw Error('目标事件包不属于当前库，请选择其他目录');
  }
  if (!pack.items.length) {
    if (fs.existsSync(dest)) fs.unlinkSync(dest);
    if (fs.existsSync(dir)) {
      for (const name of fs.readdirSync(dir)) {
        if (EVENT_FILE_RE.test(name)) fs.rmSync(path.join(dir, name), { force: true });
      }
    }
    return;
  }
  fs.mkdirSync(dir, { recursive: true });
  const keep = new Set<string>();
  for (const row of pack.items) {
    const name = row.event.id + '.json';
    keep.add(name);
    walWrite(path.join(dir, name), serializeEventFile(row));
  }
  for (const name of fs.readdirSync(dir)) {
    if (EVENT_FILE_RE.test(name) && !keep.has(name)) fs.rmSync(path.join(dir, name), { force: true });
  }
  walWrite(dest, serializeMarker(pack));
}

function validateRow(row: Item, ids: Set<string>, paths: Set<string>): void {
  const key = row.event.id;
  validateStages(row.type.stages);
  if (new Set(row.type.stages.map((s) => s.key)).size !== row.type.stages.length)
    throw Error('重复的阶段标识 ' + key);
  if (ids.has(key) || !row.type.stages.some((s) => s.key === row.event.stageKey))
    throw Error('事件重复或阶段无效 ' + key);
  for (const d of row.docs) {
    assertNoReservedMemoryTags(d.tags);
    const p = docPath(d);
    if (paths.has(p)) throw Error('重复关联文档 ' + p);
  }
  for (const part of parts)
    if (row.history[part] && row.history[part]?.eventId !== key) throw Error('历史记录归属不符 ' + key);
}
function commitRow(row: Item, ids: Set<string>, paths: Set<string>): void {
  ids.add(row.event.id);
  for (const d of row.docs) paths.add(docPath(d));
}
/** 旧版单文件 v1 包解析（薄包装，校验逻辑统一走 parsePackage，避免两套校验漂移） */
export function parseEvents(raw: string): Pack {
  return parsePackage(raw, () => undefined).pack;
}
function parsePackage(raw: string, readFile: (rel: string) => Buffer | undefined): ParsedPackage {
  const data = JSON.parse(raw);
  if (data && data.version === 1) {
    const pack = legacySchema.parse(data);
    const ids = new Set<string>(),
      paths = new Set<string>();
    const skip = new Set<string>([EVENT_MARKER]);
    for (const row of pack.items) {
      validateRow(row, ids, paths);
      commitRow(row, ids, paths);
      for (const d of row.docs) {
        const p = docPath(d);
        skip.add(p);
        let buf: Buffer | undefined;
        try { buf = readFile(p); } catch { buf = undefined; }
        if (buf) {
          const text = stripFrontmatter(buf.toString('utf8'));
          if (text.trim()) d.content = text;
        }
      }
    }
    return { pack, skip, errors: [] };
  }
  const marker = markerSchema.parse(data);
  const items: Item[] = [];
  const errors: EventPackItemError[] = [];
  const skip = new Set<string>([EVENT_MARKER]);
  const ids = new Set<string>();
  const paths = new Set<string>();
  for (const entry of marker.events) {
    const relFile = path.posix.join('events', entry.file);
    skip.add(relFile);
    const rowSkip: string[] = [];
    let fileData: z.infer<typeof eventFileSchema> | null = null;
    try {
      if (entry.file !== entry.id + '.json') throw Error('事件文件名与事件标识不符');
      const buf = readFile(relFile);
      if (!buf) throw Error('缺少事件文件 ' + relFile);
      fileData = eventFileSchema.parse(JSON.parse(buf.toString('utf8')));
      if (fileData.eventId !== entry.id || fileData.event.id !== entry.id) throw Error('事件归属不符 ' + entry.id);
      // 文档正文文件先登记进 skip：即使本事件校验失败，也不能把它的关联文档当普通 Wiki 导入。
      for (const meta of fileData.docs) rowSkip.push(docPath(meta));
      const docs: Item['docs'] = [];
      const seenDocs = new Set<string>();
      for (const meta of fileData.docs) {
        const p = docPath(meta);
        if (seenDocs.has(p)) throw Error('重复关联文档 ' + p);
        seenDocs.add(p);
        const md = readFile(p);
        if (!md) throw Error('缺少关联文档正文 ' + p);
        const content = stripFrontmatter(md.toString('utf8'));
        if (!content.trim()) throw Error('关联文档正文为空 ' + p);
        const assets: NonNullable<Item['docs'][number]['assets']> = [];
        for (const ref of new Set(extractImageRefs(content))) {
          const parsed = normalizeImageRef(ref);
          if (!parsed.ok) continue;
          const rel = path.posix.join(groupToRelDir(meta.group), parsed.rel);
          const bytes = readFile(rel);
          if (bytes) {
            rowSkip.push(rel);
            assets.push({ ref, bytes: bytes.toString('base64') });
          }
        }
        docs.push({ ...meta, content, ...(assets.length ? { assets } : {}) });
      }
      const row = item.parse({
        event: fileData.event,
        type: fileData.type,
        docs,
        logs: fileData.logs,
        history: fileData.history,
      });
      validateRow(row, ids, paths);
      commitRow(row, ids, paths);
      for (const p of rowSkip) skip.add(p);
      items.push(row);
    } catch (err) {
      for (const p of rowSkip) skip.add(p);
      errors.push({ path: relFile, error: (err as Error).message });
    }
  }
  return {
    pack: { kind: 'ki-event-directory', version: 1, scope: marker.scope, items },
    skip,
    errors,
  };
}

/** 读取压缩包解开后的条目（HTTP 导入用）：支持 v2 分包与旧版内联单文件 */
export function parseEventPackage(entries: readonly { path: string; bytes: Buffer }[]): {
  pack: Pack;
  errors: EventPackItemError[];
} {
  const normalized = entries.map((e) => ({
    path: e.path.replace(/\\/g, '/').replace(/^\.\//, ''),
    bytes: e.bytes,
  }));
  const markers = normalized.filter(
    (e) => e.path === EVENT_MARKER || e.path.endsWith('/' + EVENT_MARKER),
  );
  if (markers.length !== 1) throw Error('请选择一个事件包或 Wiki 中的 events/_event-dir.json');
  const marker = markers[0];
  const prefix = marker.path.slice(0, marker.path.length - EVENT_MARKER.length);
  const map = new Map(normalized.map((e) => [e.path, e.bytes]));
  const readFile = (rel: string): Buffer | undefined => {
    if (!rel || rel.startsWith('/') || rel.split('/').includes('..')) return undefined;
    return map.get(prefix + rel);
  };
  const parsed = parsePackage(marker.bytes.toString('utf8'), readFile);
  return { pack: parsed.pack, errors: parsed.errors };
}

function fsReader(baseDir: string, rootDir: string): (rel: string) => Buffer | undefined {
  const realRoot = fs.realpathSync(rootDir);
  return (rel: string): Buffer | undefined => {
    if (!rel || rel.startsWith('/') || rel.split('/').includes('..')) return undefined;
    const abs = path.join(baseDir, ...rel.split('/'));
    if (!fs.existsSync(abs)) return undefined;
    const stat = fs.lstatSync(abs);
    if (stat.isDirectory()) return undefined;
    const real = fs.realpathSync(abs);
    if (real !== realRoot && !real.startsWith(realRoot + path.sep))
      throw Error('事件包路径超出导入目录');
    return fs.readFileSync(abs);
  };
}

// 只接受根目录或唯一一层导出目录。成员 Markdown 留给事件写入通道，避免先建立公开索引。
export function detectEvents(root: string) {
  const roots = [
    '',
    ...fs
      .readdirSync(root, { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => e.name),
  ].filter((prefix) => fs.existsSync(path.join(root, prefix, EVENT_MARKER)));
  if (!roots.length) return;
  if (roots.length > 1) {
    const list = roots.map((prefix) => path.posix.join(prefix, EVENT_MARKER)).join('、');
    throw Error(`检测到多个事件包（${list}），请分别导入`);
  }
  const prefix = roots[0];
  const marker = path.join(root, prefix, EVENT_MARKER);
  if (!fs.realpathSync(marker).startsWith(fs.realpathSync(root) + path.sep))
    throw Error('事件包路径超出导入目录');
  const packageRoot = path.join(root, prefix);
  let parsed: ParsedPackage;
  try {
    parsed = parsePackage(fs.readFileSync(marker, 'utf8'), fsReader(packageRoot, root));
  } catch (err) {
    // 带出 marker 文件路径，避免损坏时只抛裸 JSON 解析错误/ZodError
    throw Error(`事件包标记 ${path.posix.join(prefix, EVENT_MARKER)} 无效：${(err as Error).message}`);
  }
  if (parsed.errors.length > 0) {
    // 目录导入会把未被 skip 的 md 当普通 Wiki 文档导入；损坏事件文件对应的关联文档
    // 无法从 JSON 得知路径，可能绕过 hidden 可见性被公开导入，因此这里 fail-loud。
    const detail = parsed.errors.slice(0, 3).map((e) => `${e.path}：${e.error}`).join('；');
    throw Error(`事件包存在损坏条目（${detail}${parsed.errors.length > 3 ? ` …等 ${parsed.errors.length} 条` : ''}），请修复或移除对应事件文件后重试`);
  }
  const skip = new Set<string>();
  for (const rel of parsed.skip) skip.add(prefix ? path.posix.join(prefix, rel) : rel);
  return { pack: parsed.pack, skip, prefix, errors: parsed.errors };
}

function mapType(scope: string, row: Item): { type: EventTypeRecord; created: boolean } {
  const types = listTypes(scope);
  const existing = types.find((t) => t.name === row.type.name);
  if (existing) {
    const keys = new Map(
      row.type.stages.map((s) => {
        const match = existing.stages.find((t) => t.name === s.name);
        if (!match || match.visibility !== s.visibility)
          throw Error('同名类型阶段或可见性不同，请先对齐类型 ' + existing.name);
        return [s.key, match.key];
      }),
    );
    row.event.stageKey = keys.get(row.event.stageKey)!;
    for (const log of row.logs) {
      if (log.fromKey) log.fromKey = keys.get(log.fromKey) ?? log.fromKey;
      log.toKey = keys.get(log.toKey) ?? log.toKey;
    }
    row.type = eventType.parse(existing);
    return { type: existing, created: false };
  }
  let n = 1;
  while (types.some((t) => t.id === 'et_' + n)) n++;
  const type = {
    ...row.type,
    id: 'et_' + n,
    scope,
    builtin: false,
    revision: 1,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };
  writeTypesDoc(scope, {
    version: 1,
    revision: (readTypesDoc(scope)?.revision ?? 0) + 1,
    types: [...types, type],
  });
  return { type, created: true };
}

/** 事件导入失败时回滚本次新建的自定义类型，避免留下无事件的孤儿类型。 */
function rollbackCreatedType(scope: string, typeId: string): void {
  try {
    const types = listTypes(scope);
    if (!types.some((t) => t.id === typeId)) return;
    writeTypesDoc(scope, {
      version: 1,
      revision: (readTypesDoc(scope)?.revision ?? 0) + 1,
      types: types.filter((t) => t.id !== typeId),
    });
  } catch {
    /* 回滚失败不掩盖原始错误 */
  }
}

export interface EventImportResult {
  created: number;
  updated: number;
  unchanged: number;
  conflicts: {
    id: string;
    title: string;
    token: string;
    localTitle: string;
    differences: string[];
    local: number;
    incoming: number;
  }[];
  errors: { path: string; error: string }[];
}
type Baseline = { source: string; local: string };
function differences(local: Item, incoming: Item) {
  const parts = {
    event: '事件信息',
    type: '事件类型',
    docs: '关联文档',
    logs: '阶段历史',
    history: '参考文档或 AI 历史',
  };
  return (Object.keys(parts) as (keyof Item)[])
    .filter((k) => hash(local[k]) !== hash(incoming[k]))
    .map((k) => parts[k]);
}
function fingerprint(row: Item) {
  const { ask, ...rest } = row.history;
  return hash({ ...row, history: rest });
}
// 调用方持 scope 写锁。主体、关联文档与审计历史一起比较，追问按稳定轮次独立并集。
export async function importEvents(
  scope: string,
  pack: Pack,
  choices: Record<string, string> = {},
  vector = true,
) {
  const result: EventImportResult = { created: 0, updated: 0, unchanged: 0, conflicts: [], errors: [] };
  const records = new Map(readAllEvents(scope).map((r) => [r.id, r]));
  const resolving = Object.keys(choices).length > 0;
  const { writeEventDocumentLocked } = await import('../../sync-relation.js');
  // 全库关系分片 / KB 正文 / 类型只读一次，避免每个事件、每个文档重复全库扫描（大库导入 O(N×docs)）。
  const membersByEvent = new Map<string, MemberDoc[]>();
  for (const [group, cache] of readAllGroupCaches(scope)) {
    for (const relation of cache.hot_relations) {
      if (!relation.eventId) continue;
      const docs = membersByEvent.get(relation.eventId) ?? [];
      docs.push({ group, name: relation.text, relation });
      membersByEvent.set(relation.eventId, docs);
    }
  }
  const typesCache = new Map<string, EventTypeRecord | null>();
  const kbCache = new Map<string, Record<string, string | { moduleInfo?: string; content?: string }> | null>();
  const snapshotLocal = (record: EventRecord) =>
    snapshot(scope, record, membersByEvent.get(record.id) ?? [], { types: typesCache, kbCache });
  for (const original of pack.items) {
    // 冲突确认是第二次请求，只处理用户已选项，避免重放已成功的其他事件。
    if (resolving && !Object.hasOwn(choices, original.event.id)) continue;
    const row = structuredClone(original);
    const key = row.event.id;
    let createdTypeId: string | null = null;
    let mutated = false;
    try {
      const existing = records.get(key);
      const baselinePath = file(scope, key, 'import.json');
      const base = existing && fs.existsSync(baselinePath) ? readJson<Baseline>(baselinePath) : null;
      const current = existing ? snapshotLocal(existing) : null;
      if (
        current &&
        (readAskRunning(scope, key) ||
          [current.history.analysis?.draft, current.history.sink, current.history.find?.draft].some(
            (r) => r && ['running', 'queued'].includes(r.status),
          ))
      )
        throw Error('目标事件正在运行，请稍后重试');
      portable(row.history, pack.scope, scope);
      if (current) portable(current.history, scope, scope);
      const source = fingerprint(row);
      const local = current && fingerprint(current);
      if (current && current.type.name !== row.type.name) throw Error('事件所属类型不一致，请核对来源库');

      const turns = new Map(current?.history.ask?.turns.map((t) => [t.id, t]));
      let turnConflict = false;
      for (const t of row.history.ask?.turns ?? []) {
        const old = turns.get(t.id);
        if (old && hash(old) !== hash(t)) turnConflict = true;
        turns.set(t.id, t);
      }
      const added = turns.size > (current?.history.ask?.turns.length ?? 0);
      const same = source === local || source === base?.source;
      const conflict =
        existing &&
        (turnConflict ||
          (!same && (!base || local !== base.local || row.event.updatedAt < existing.updatedAt)));
      const token = conflict ? hash([row, current]) : '';
      if (conflict && choices[key] !== 'replace:' + token) {
        if (choices[key] === 'keep:' + token) result.unchanged++;
        else
          result.conflicts.push({
            id: key,
            title: row.event.title,
            token,
            localTitle: existing.title,
            differences: differences(current!, row),
            local: existing.updatedAt,
            incoming: row.event.updatedAt,
          });
        continue;
      }
      if (existing && same && !turnConflict && !added) {
        if (source === local && base?.source !== source) walWrite(baselinePath, { source, local });
        result.unchanged++;
        continue;
      }
      if (row.history.ask || current?.history.ask) {
        row.history.ask = {
          version: 1,
          eventId: key,
          turns: [...turns.values()].sort((a, b) => a.at - b.at),
          updatedAt: Math.max(row.history.ask?.updatedAt ?? 0, current?.history.ask?.updatedAt ?? 0),
        };
      }
      if (existing && same) {
        walWrite(file(scope, key, 'ask.json'), row.history.ask!);
        result.updated++;
        continue;
      }
      const images = new Map<string, Buffer>();
      for (const d of row.docs) {
        if (!d.content.trim()) throw Error('关联文档正文为空 ' + docPath(d));
        const refs = new Set(extractImageRefs(d.content));
        for (const image of d.assets ?? []) {
          if (!refs.has(image.ref)) continue;
          const asset = resolveAssetPath(scope, d.group, image.ref);
          if (!asset.ok) throw Error(asset.message);
          const dest = asset.absPath;
          let parent = dest;
          while (!fs.existsSync(parent)) parent = path.dirname(parent);
          if (fs.realpathSync(parent) !== parent) throw Error('附件路径包含软链接');
          const bytes = Buffer.from(image.bytes, 'base64');
          const prior = images.get(dest) ?? (fs.existsSync(dest) ? fs.readFileSync(dest) : undefined);
          if (prior && !prior.equals(bytes)) throw Error('同名附件内容冲突 ' + image.ref);
          if (!prior) images.set(dest, bytes);
        }
        const rel = loadGroupCache(scope, d.group)?.hot_relations.find((r) => r.text === d.name);
        if (rel && (rel.eventId !== key || rel.isImported)) throw Error('目标文档已占用 ' + docPath(d));
      }
      if (current?.docs.some((d) => !row.docs.some((r) => docPath(r) === docPath(d))))
        throw Error('来源已移除关联文档，请先核对本地绑定');
      const mapped = mapType(scope, row);
      const type = mapped.type;
      if (mapped.created) createdTypeId = type.id;
      typesCache.set(type.id, type);
      const record: EventRecord = {
        ...row.event,
        scope,
        typeId: type.id,
        stageIndex: type.stages.findIndex((s) => s.key === row.event.stageKey),
        shortId: existing?.shortId ?? allocateShortId(scope),
        revision: (existing?.revision ?? 0) + 1,
        pinnedAt: existing?.pinnedAt,
        markedAt: existing?.markedAt,
      };
      mutated = true;
      for (const [dest, bytes] of images) {
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.writeFileSync(dest, bytes, { flag: 'wx' });
      }
      writeEvent(scope, record);
      for (const d of row.docs) {
        const written = await writeEventDocumentLocked({
          scope,
          group: d.group,
          relation: d.name,
          moduleInfo: d.content,
          tags: d.tags,
          vector,
          // 事件包恢复不应改写用户 wiki 目录里的同名文件（写回为覆盖语义）。
          skipWikiWriteback: true,
          carryOver: { lifecycle: 'event', eventId: key, visibilityOverride: d.visibilityOverride },
        });
        if (!written.ok) throw Error(docPath(d) + ' ' + written.error);
      }
      for (const part of parts) {
        const data = row.history[part];
        const dest = file(scope, key, part + '.json');
        if (data) walWrite(dest, data);
        else if (current?.history[part]) fs.rmSync(dest, { force: true });
      }
      // 空日志不覆盖本地已有记录；写入走临时文件 + rename，避免崩溃留下半截日志。
      if (row.logs.length) {
        const logPath = file(scope, key, 'log.jsonl');
        const tmp = logPath + '.tmp';
        fs.writeFileSync(tmp, row.logs.map((l) => JSON.stringify({ ...l, eventId: key }) + '\n').join(''));
        fs.renameSync(tmp, logPath);
      }
      // baseline 需反映写入后的最新状态（文档正文已变化）：成员即 row.docs（已按 carryOver 绑定），
      // 直接用它们构造成员视图，避免每个事件再做一次全库 collectMembers 扫描。
      const writtenMembers = row.docs.map((d) => ({
        group: d.group,
        name: d.name,
        relation: { tags: d.tags, visibilityOverride: d.visibilityOverride } as MemberDoc['relation'],
      }));
      walWrite(baselinePath, {
        source,
        local: fingerprint(snapshot(scope, record, writtenMembers, { types: typesCache, kbCache })),
      });
      result[existing ? 'updated' : 'created']++;
    } catch (err) {
      if (createdTypeId) rollbackCreatedType(scope, createdTypeId);
      const message = (err as Error).message;
      result.errors.push({
        path: key,
        error: mutated ? `${message}（该事件已部分写入，请检查后重试导入）` : message,
      });
    }
  }
  return result;
}
