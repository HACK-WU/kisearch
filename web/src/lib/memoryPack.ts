/**
 * memoryPack.ts —— 记忆导入 / 导出包（`memories/` 目录 + `_memory-dir.json` 标记）的读写（纯前端）。
 *
 * 用途：记忆页「导出记忆」把当前库记忆按后端导出契约（`src/lib/memory/wiki.ts`）打成 zip；
 * 「导入记忆」在前端解包（zip / tar.gz）并把每条记忆映射为 `MemoryDraft`，再走既有记忆 CRUD 接口写入。
 *
 * 目录约定（与后端 D1 严格口径一致）：
 *   memories/
 *     ├─ _memory-dir.json        标记文件（必备；kind=ki-memory-directory）
 *     ├─ <安全文件键>.md          正文（buildMemoryMarkdown 模板）
 *     └─ <安全文件键>.json        元数据（id/title/anchor/keywords/associations）
 *
 * 零依赖：zip 的 store/deflate 与 tar.gz 解压用 Web 标准 `DecompressionStream`（不支持时给出明确错误）。
 */
import {
  buildMemoryJson,
  buildMemoryMarkdown,
  MEMORY_DIR_NAME,
  MEMORY_GROUP_KEY,
  MEMORY_TAG,
  safeMemoryStem,
  validateMemoryDraft,
  type MemoryAssociation,
  type MemoryDraft,
  type MemoryListView,
} from '@/lib/memoryModel';

export const MEMORY_DIR_MARKER_FILE = '_memory-dir.json';
export const MEMORY_DIR_MARKER_KIND = 'ki-memory-directory';

export interface PackEntry {
  /** 包内路径（posix 分隔符） */
  path: string;
  bytes: Uint8Array;
}

export interface MemoryPackItem {
  id: string;
  draft: MemoryDraft;
}

export interface ParsedMemoryPack {
  /** 识别到的 memories 目录前缀（空串 = 包根即 memories/） */
  dirPrefix: string;
  items: MemoryPackItem[];
  errors: { path: string; error: string }[];
}

const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8');

/* ══════════════════ 导出：memories/ 文件清单 + zip ══════════════════ */

/** 生成 `memories/` 下的全部文件（绝对路径以 `memories/` 开头） */
export function buildMemoryPackFiles(memories: readonly MemoryListView[]): PackEntry[] {
  const marker = {
    kind: MEMORY_DIR_MARKER_KIND,
    version: 1,
    group: MEMORY_GROUP_KEY,
    tag: MEMORY_TAG,
    count: memories.length,
  };
  const entries: PackEntry[] = [
    { path: `${MEMORY_DIR_NAME}/${MEMORY_DIR_MARKER_FILE}`, bytes: encoder.encode(`${JSON.stringify(marker, null, 2)}\n`) },
  ];
  for (const m of memories) {
    const stem = safeMemoryStem(m);
    entries.push({ path: `${MEMORY_DIR_NAME}/${stem}.md`, bytes: encoder.encode(buildMemoryMarkdown(m)) });
    entries.push({ path: `${MEMORY_DIR_NAME}/${stem}.json`, bytes: encoder.encode(buildMemoryJson(m)) });
  }
  return entries;
}

/** CRC32 查表（zip 必需） */
const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i += 1) c = CRC_TABLE[(c ^ bytes[i]!) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/** 把一组文件打成 zip（store 不压缩，UTF-8 文件名 flag 0x0800） */
export function createZip(entries: readonly PackEntry[]): Uint8Array {
  const chunks: Uint8Array[] = [];
  const central: Uint8Array[] = [];
  let offset = 0;
  const now = new Date();
  const dosTime = ((now.getHours() & 0x1f) << 11) | ((now.getMinutes() & 0x3f) << 5) | ((now.getSeconds() >> 1) & 0x1f);
  const dosDate = (((now.getFullYear() - 1980) & 0x7f) << 9) | (((now.getMonth() + 1) & 0x0f) << 5) | (now.getDate() & 0x1f);

  for (const e of entries) {
    const name = encoder.encode(e.path);
    const crc = crc32(e.bytes);
    const local = new Uint8Array(30 + name.length);
    const lv = new DataView(local.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true);
    lv.setUint16(6, 0x0800, true);
    lv.setUint16(8, 0, true);
    lv.setUint16(10, dosTime, true);
    lv.setUint16(12, dosDate, true);
    lv.setUint32(14, crc, true);
    lv.setUint32(18, e.bytes.length, true);
    lv.setUint32(22, e.bytes.length, true);
    lv.setUint16(26, name.length, true);
    lv.setUint16(28, 0, true);
    local.set(name, 30);
    chunks.push(local, e.bytes);

    const cd = new Uint8Array(46 + name.length);
    const cv = new DataView(cd.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, 20, true);
    cv.setUint16(6, 20, true);
    cv.setUint16(8, 0x0800, true);
    cv.setUint16(10, 0, true);
    cv.setUint16(12, dosTime, true);
    cv.setUint16(14, dosDate, true);
    cv.setUint32(16, crc, true);
    cv.setUint32(20, e.bytes.length, true);
    cv.setUint32(24, e.bytes.length, true);
    cv.setUint16(28, name.length, true);
    cv.setUint16(30, 0, true);
    cv.setUint16(32, 0, true);
    cv.setUint16(34, 0, true);
    cv.setUint16(36, 0, true);
    cv.setUint32(38, 0, true);
    cv.setUint32(42, offset, true);
    cd.set(name, 46);
    central.push(cd);
    offset += local.length + e.bytes.length;
  }

  const centralSize = central.reduce((s, c) => s + c.length, 0);
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(4, 0, true);
  ev.setUint16(6, 0, true);
  ev.setUint16(8, entries.length, true);
  ev.setUint16(10, entries.length, true);
  ev.setUint32(12, centralSize, true);
  ev.setUint32(16, offset, true);
  ev.setUint16(20, 0, true);

  const total = offset + centralSize + eocd.length;
  const out = new Uint8Array(total);
  let pos = 0;
  for (const c of [...chunks, ...central, eocd]) {
    out.set(c, pos);
    pos += c.length;
  }
  return out;
}

/* ══════════════════ 导入：zip / tar.gz 解包 ══════════════════ */

async function decompressBytes(bytes: Uint8Array, format: 'deflate-raw' | 'gzip'): Promise<Uint8Array> {
  const DS = (globalThis as unknown as { DecompressionStream?: new (f: string) => TransformStream<Uint8Array, Uint8Array> }).DecompressionStream;
  if (!DS) throw new Error('当前浏览器不支持 DecompressionStream，无法解压该压缩包；请改用 .zip（不压缩）或升级浏览器');
  const stream = new Blob([bytes as BlobPart]).stream().pipeThrough(new DS(format));
  const buf = await new Response(stream).arrayBuffer();
  return new Uint8Array(buf);
}

/** 解析 zip（支持 store 与 deflate） */
export async function readZip(bytes: Uint8Array): Promise<PackEntry[]> {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let eocd = -1;
  for (let i = bytes.length - 22; i >= Math.max(0, bytes.length - 22 - 65535); i -= 1) {
    if (view.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('不是有效的 zip 文件（找不到目录结尾标记）');
  const count = view.getUint16(eocd + 10, true);
  let ptr = view.getUint32(eocd + 16, true);
  const entries: PackEntry[] = [];
  const pending: Array<{ path: string; bytes: Uint8Array }> = [];
  for (let i = 0; i < count; i += 1) {
    if (view.getUint32(ptr, true) !== 0x02014b50) throw new Error('zip 中央目录损坏');
    const method = view.getUint16(ptr + 10, true);
    const compSize = view.getUint32(ptr + 20, true);
    const nameLen = view.getUint16(ptr + 28, true);
    const extraLen = view.getUint16(ptr + 30, true);
    const commentLen = view.getUint16(ptr + 32, true);
    const localOff = view.getUint32(ptr + 42, true);
    const name = decoder.decode(bytes.subarray(ptr + 46, ptr + 46 + nameLen));
    ptr += 46 + nameLen + extraLen + commentLen;
    if (name.endsWith('/')) continue;
    if (view.getUint32(localOff, true) !== 0x04034b50) throw new Error(`zip 文件头损坏：${name}`);
    const lNameLen = view.getUint16(localOff + 26, true);
    const lExtraLen = view.getUint16(localOff + 28, true);
    const dataStart = localOff + 30 + lNameLen + lExtraLen;
    const raw = bytes.subarray(dataStart, dataStart + compSize);
    if (method === 0) {
      pending.push({ path: name, bytes: raw.slice() });
    } else if (method === 8) {
      pending.push({ path: name, bytes: await decompressBytes(raw, 'deflate-raw') });
    } else {
      throw new Error(`zip 条目「${name}」使用了不支持的压缩方式（${method}）`);
    }
  }
  for (const p of pending) entries.push(p);
  return entries;
}

/** 解析 tar（ustar / gnu 长名等常见格式的基础支持） */
export function readTar(bytes: Uint8Array): PackEntry[] {
  const entries: PackEntry[] = [];
  let offset = 0;
  const str = (start: number, len: number): string => {
    let end = start;
    while (end < start + len && bytes[end] !== 0) end += 1;
    return decoder.decode(bytes.subarray(start, end)).trim();
  };
  let pendingLongName: string | null = null;
  while (offset + 512 <= bytes.length) {
    const name = str(offset, 100);
    if (!name && str(offset + 257, 100) === '' && str(offset, 512) === '') break;
    const sizeStr = str(offset + 124, 12).replace(/[^\d]/g, '');
    const size = sizeStr ? parseInt(sizeStr, 8) : 0;
    const type = String.fromCharCode(bytes[offset + 156] || 0);
    const prefix = str(offset + 345, 155);
    const dataStart = offset + 512;
    const data = bytes.subarray(dataStart, dataStart + size);
    const padded = Math.ceil(size / 512) * 512;
    offset = dataStart + padded;
    if (type === 'L') { pendingLongName = decoder.decode(data).replace(/\0+$/, ''); continue; }
    if (type === 'x' || type === 'g' || type === 'K') continue;
    if (type === '5') continue;
    const fullName = pendingLongName ?? (prefix ? `${prefix}/${name}` : name);
    pendingLongName = null;
    if (fullName) entries.push({ path: fullName.replace(/^\.\//, ''), bytes: data.slice() });
  }
  return entries;
}

/** 按文件名解包（.zip / .tar.gz / .tgz / .tar） */
export async function unpackMemoryArchive(fileName: string, bytes: Uint8Array): Promise<PackEntry[]> {
  const lower = fileName.toLowerCase();
  if (lower.endsWith('.zip')) return readZip(bytes);
  if (lower.endsWith('.tar.gz') || lower.endsWith('.tgz')) {
    const raw = await decompressBytes(bytes, 'gzip');
    return readTar(raw);
  }
  if (lower.endsWith('.tar')) return readTar(bytes);
  throw new Error('仅支持 .zip / .tar.gz / .tgz / .tar 压缩包');
}

/* ══════════════════ 记忆包解析（D1 严格，口径同后端 import-pack） ══════════════════ */

/** 从 buildMemoryMarkdown 产出的正文反解用户正文（同后端 extractMemoryContent） */
export function extractMemoryContent(md: string, anchor: string): string {
  let text = md.replace(/\r\n/g, '\n').trim();
  if (/^#\s+/.test(text)) {
    const nl = text.indexOf('\n');
    text = nl === -1 ? '' : text.slice(nl + 1);
    text = text.replace(/^\s*\n/, '');
  }
  text = text.replace(/\n\s*\n关键词：[^\n]*\s*$/, '').trim();
  const a = anchor.trim();
  if (a && text.startsWith(`【${a}】`)) text = text.slice(`【${a}】`.length).trim();
  return text;
}

interface RawMemoryJson {
  id?: unknown;
  title?: unknown;
  anchor?: unknown;
  keywords?: unknown;
  associations?: unknown;
}

function parseJsonMeta(raw: string): { ok: true; value: { id: string; title: string; anchor: string; keywords: string[]; associations: MemoryAssociation[] } } | { ok: false; error: string } {
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch (err) {
    return { ok: false, error: `JSON 解析失败：${(err as Error).message}` };
  }
  if (!data || typeof data !== 'object') return { ok: false, error: 'JSON 顶层不是对象' };
  const obj = data as RawMemoryJson;
  const id = typeof obj.id === 'string' ? obj.id.trim() : '';
  if (!id) return { ok: false, error: '缺少 id 字段' };
  if (id.includes('/') || id.includes('\\') || id.includes('..')) return { ok: false, error: `id 含非法字符：${id}` };
  const title = typeof obj.title === 'string' ? obj.title : '';
  const anchor = typeof obj.anchor === 'string' ? obj.anchor : '';
  const keywords = Array.isArray(obj.keywords) ? obj.keywords.filter((k): k is string => typeof k === 'string') : [];
  const associations: MemoryAssociation[] = [];
  if (Array.isArray(obj.associations)) {
    for (const item of obj.associations) {
      if (!item || typeof item !== 'object') continue;
      const a = item as Record<string, unknown>;
      if (a.type !== 'wiki') continue;
      const target = (a.target ?? {}) as Record<string, unknown>;
      const group = typeof target.group === 'string' ? target.group.trim() : '';
      const relation = typeof target.relation === 'string' ? target.relation.trim() : '';
      if (!group || !relation) continue;
      if (group.includes('..') || relation.includes('..') || group.startsWith('/') || relation.startsWith('/')) {
        return { ok: false, error: `关联坐标非法：${group}/${relation}` };
      }
      associations.push({
        type: 'wiki',
        target: {
          ...(typeof target.scope === 'string' && target.scope.trim() ? { scope: target.scope.trim() } : {}),
          group,
          relation,
        },
      });
    }
  }
  return { ok: true, value: { id, title, anchor, keywords, associations } };
}

function isMarkerContent(raw: string): boolean {
  try {
    return (JSON.parse(raw) as { kind?: string }).kind === MEMORY_DIR_MARKER_KIND;
  } catch {
    return false;
  }
}

/**
 * 从解包后的文件列表识别并解析记忆包（D1 严格）：
 * ① 必须存在 `memories/_memory-dir.json`（标记 kind=ki-memory-directory）；
 * ② 每条 `.md` 必须有同名 `.json`（孤立 `.md` / 孤立 `.json` 逐条报错，不降级普通文档）；
 * ③ `.json` 字段校验走 `validateMemoryDraft`（提交态全量校验）。
 */
export function parseMemoryPack(entries: readonly PackEntry[]): ParsedMemoryPack {
  const normPath = (p: string): string => p.replace(/\\/g, '/').replace(/^\.\//, '');
  const markerSuffix = `${MEMORY_DIR_NAME}/${MEMORY_DIR_MARKER_FILE}`;
  const markerPaths = entries
    .map((e) => normPath(e.path))
    .filter((p) => p === markerSuffix || p.endsWith(`/${markerSuffix}`));
  const markerDirs = [...new Set(markerPaths.map((p) => p.slice(0, p.length - markerSuffix.length).replace(/\/$/, '')))];
  if (markerDirs.length === 0) {
    return { dirPrefix: '', items: [], errors: [{ path: MEMORY_DIR_MARKER_FILE, error: `压缩包内未找到 ${MEMORY_DIR_NAME}/${MEMORY_DIR_MARKER_FILE} 标记文件；请使用「导出记忆」生成的压缩包` }] };
  }
  if (markerDirs.length > 1) {
    return { dirPrefix: '', items: [], errors: [{ path: MEMORY_DIR_NAME, error: `压缩包内存在多个记忆目录候选（${markerDirs.join('、')}），无法确定导入哪一个` }] };
  }
  const dirPrefix = markerDirs[0]!;
  const base = dirPrefix ? `${dirPrefix}/${MEMORY_DIR_NAME}/` : `${MEMORY_DIR_NAME}/`;
  const markerEntry = entries.find((e) => normPath(e.path) === `${base}${MEMORY_DIR_MARKER_FILE}`);
  if (!markerEntry || !isMarkerContent(decoder.decode(markerEntry.bytes))) {
    return { dirPrefix, items: [], errors: [{ path: `${base}${MEMORY_DIR_MARKER_FILE}`, error: '标记文件内容无效（缺少 kind=ki-memory-directory）' }] };
  }

  const files = new Map<string, Uint8Array>();
  for (const e of entries) {
    const norm = normPath(e.path);
    if (!norm.startsWith(base)) continue;
    const rel = norm.slice(base.length);
    if (!rel || rel.endsWith('/')) continue;
    files.set(rel, e.bytes);
  }
  const items: MemoryPackItem[] = [];
  const errors: { path: string; error: string }[] = [];
  const names = [...files.keys()].sort();
  const mdNames = names.filter((n) => n.toLowerCase().endsWith('.md'));
  const jsonNames = names.filter((n) => n.toLowerCase().endsWith('.json') && n !== MEMORY_DIR_MARKER_FILE);
  const mdStems = new Set(mdNames.map((n) => n.replace(/\.md$/i, '')));
  for (const j of jsonNames) {
    const stem = j.replace(/\.json$/i, '');
    if (!mdStems.has(stem)) errors.push({ path: j, error: `缺少配套同名 Markdown（${stem}.md），按严格口径跳过` });
  }
  for (const mdName of mdNames) {
    const stem = mdName.replace(/\.md$/i, '');
    const jsonBytes = files.get(`${stem}.json`);
    if (!jsonBytes) {
      errors.push({ path: mdName, error: `缺少配套同名 JSON（${stem}.json），按严格口径跳过` });
      continue;
    }
    const meta = parseJsonMeta(decoder.decode(jsonBytes));
    if (!meta.ok) {
      errors.push({ path: `${stem}.json`, error: `元数据无效：${meta.error}` });
      continue;
    }
    const content = extractMemoryContent(decoder.decode(files.get(mdName)!), meta.value.anchor);
    const draft: MemoryDraft = {
      title: meta.value.title,
      anchor: meta.value.anchor,
      content,
      keywords: meta.value.keywords,
      associations: meta.value.associations,
    };
    const validated = validateMemoryDraft(draft, { submitTried: true });
    const firstErr = validated.title ?? validated.anchor ?? validated.content ?? validated.keywords ?? validated.associations;
    if (firstErr) {
      errors.push({ path: mdName, error: `字段校验失败：${firstErr}` });
      continue;
    }
    items.push({ id: meta.value.id, draft });
  }
  return { dirPrefix, items, errors };
}

/** 导出文件名：`memories-<scope>-<YYYYMMDD-HHmm>.zip`（只保留安全字符） */
export function memoryPackFileName(scope: string, now = new Date()): string {
  const safeScope = scope.replace(/[^a-zA-Z0-9_-]/g, '_') || 'scope';
  const pad = (n: number): string => String(n).padStart(2, '0');
  const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}`;
  return `memories-${safeScope}-${stamp}.zip`;
}


/** 导出预览文件清单（仅 UI 展示用；真实导出由后端 `GET /api/governance/memories/export` 产出 zip） */
export function buildMemoryPackPreview(memories: readonly MemoryListView[]): Array<{ name: string; content: string; kind: 'marker' | 'md' | 'json' }> {
  const marker = {
    kind: MEMORY_DIR_MARKER_KIND,
    version: 1,
    group: MEMORY_GROUP_KEY,
    tag: MEMORY_TAG,
    count: memories.length,
  };
  const out: Array<{ name: string; content: string; kind: 'marker' | 'md' | 'json' }> = [
    { name: MEMORY_DIR_MARKER_FILE, content: `${JSON.stringify(marker, null, 2)}\n`, kind: 'marker' },
  ];
  for (const m of memories) {
    const stem = safeMemoryStem(m);
    out.push({ name: `${stem}.md`, content: buildMemoryMarkdown(m), kind: 'md' });
    out.push({ name: `${stem}.json`, content: buildMemoryJson(m), kind: 'json' });
  }
  return out;
}

/** 解包并严格解析一份压缩包（供导入弹窗选文件后预览「识别条数 / 新增覆盖预计」） */
export async function inspectMemoryArchive(fileName: string, bytes: Uint8Array): Promise<{
  itemCount: number;
  ids: string[];
  drafts: MemoryDraft[];
  errors: { path: string; error: string }[];
}> {
  const entries = await unpackMemoryArchive(fileName, bytes);
  const parsed = parseMemoryPack(entries);
  return { itemCount: parsed.items.length, ids: parsed.items.map((i) => i.id), drafts: parsed.items.map((i) => i.draft), errors: parsed.errors };
}
