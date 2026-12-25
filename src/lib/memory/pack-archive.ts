/**
 * 记忆包压缩归档（memories/ 目录的 zip 打包与 zip/tar.gz 解包）
 *
 * 用途：Web「记忆」页「导出记忆 / 导入记忆」以及 HTTP 治理接口共用：
 *   · 导出：按 `memories/` + `_memory-dir.json` + 每条 `<relationKey>.md` / `.json` 契约打 zip（STORE，不压缩）；
 *   · 导入：解 zip（STORE / DEFLATE）或 tar.gz（/tgz）后交给 `loadMemoryPackFromSource` 走 D1 严格解析。
 *
 * 零依赖：zip 用 Node `zlib`（CRC + inflateRaw），tar.gz 用 `zlib.gunzipSync` + 基础 ustar/GNU 长名解析。
 * 安全：条目数 ≤ 20000、解压总量 ≤ 64MB、单条目 ≤ 16MB；路径拒绝绝对路径与 `..` 段。
 */

import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

import {
  MEMORY_DIR_MARKER_FILE,
  MEMORY_DIR_MARKER_KIND,
  MEMORY_DIR_NAME,
  MEMORY_GROUP_KEY,
  MEMORY_TAG,
} from './constants.js';
import { buildMemoryJson, buildMemoryMarkdown, safeMemoryStem, type MemoryRecord } from './model.js';
import type { MemoryPackSource } from './import-pack.js';

export const MAX_ARCHIVE_BYTES = 16 * 1024 * 1024;
export const MAX_ARCHIVE_ENTRIES = 20_000;
export const MAX_ARCHIVE_UNZIPPED = 64 * 1024 * 1024;
export const MAX_ARCHIVE_ENTRY_BYTES = 16 * 1024 * 1024;

export class MemoryArchiveError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = 'MemoryArchiveError';
    this.code = code;
  }
}

/* ══════════════════ 导出：zip 写入 ══════════════════ */

export interface MemoryPackFile {
  /** 包内路径（`memories/...`） */
  path: string;
  content: Buffer;
}

/** 生成 `memories/` 下的全部文件：标记 + 每条 `<relationKey>.md` / `.json` */
export function buildMemoryPackEntries(records: readonly MemoryRecord[]): MemoryPackFile[] {
  const marker = JSON.stringify({
    kind: MEMORY_DIR_MARKER_KIND,
    version: 1,
    group: MEMORY_GROUP_KEY,
    tag: MEMORY_TAG,
    count: records.length,
  }, null, 2);
  const files: MemoryPackFile[] = [
    { path: `${MEMORY_DIR_NAME}/${MEMORY_DIR_MARKER_FILE}`, content: Buffer.from(`${marker}\n`, 'utf8') },
  ];
  for (const rec of records) {
    const stem = rec.relationKey || safeMemoryStem(rec);
    files.push({ path: `${MEMORY_DIR_NAME}/${stem}.md`, content: Buffer.from(buildMemoryMarkdown(rec), 'utf8') });
    files.push({ path: `${MEMORY_DIR_NAME}/${stem}.json`, content: Buffer.from(buildMemoryJson(rec), 'utf8') });
  }
  return files;
}

function crc32(buf: Buffer): number {
  const maybe = (zlib as unknown as { crc32?: (b: Buffer) => number }).crc32;
  if (typeof maybe === 'function') return maybe(buf) >>> 0;
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c ^= buf[i]!;
    for (let k = 0; k < 8; k += 1) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
  }
  return (c ^ 0xffffffff) >>> 0;
}

/** 把一组文件打成 zip（STORE 不压缩，UTF-8 文件名） */
export function createMemoryZip(entries: readonly MemoryPackFile[]): Buffer {
  if (entries.length > MAX_ARCHIVE_ENTRIES) {
    throw new MemoryArchiveError('ARCHIVE_TOO_LARGE', `包内条目数 ${entries.length} 超过上限 ${MAX_ARCHIVE_ENTRIES}`);
  }
  const chunks: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  const now = new Date();
  const dosTime = ((now.getHours() & 0x1f) << 11) | ((now.getMinutes() & 0x3f) << 5) | ((now.getSeconds() >> 1) & 0x1f);
  const dosDate = (((now.getFullYear() - 1980) & 0x7f) << 9) | (((now.getMonth() + 1) & 0x0f) << 5) | (now.getDate() & 0x1f);

  for (const entry of entries) {
    const name = Buffer.from(entry.path, 'utf8');
    const crc = crc32(entry.content);
    const local = Buffer.alloc(30 + name.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(0, 8);
    local.writeUInt16LE(dosTime, 10);
    local.writeUInt16LE(dosDate, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(entry.content.length, 18);
    local.writeUInt32LE(entry.content.length, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28);
    name.copy(local, 30);
    chunks.push(local, entry.content);

    const cd = Buffer.alloc(46 + name.length);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(20, 4);
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(0x0800, 8);
    cd.writeUInt16LE(0, 10);
    cd.writeUInt16LE(dosTime, 12);
    cd.writeUInt16LE(dosDate, 14);
    cd.writeUInt32LE(crc, 16);
    cd.writeUInt32LE(entry.content.length, 20);
    cd.writeUInt32LE(entry.content.length, 24);
    cd.writeUInt16LE(name.length, 28);
    cd.writeUInt16LE(0, 30);
    cd.writeUInt16LE(0, 32);
    cd.writeUInt16LE(0, 34);
    cd.writeUInt16LE(0, 36);
    cd.writeUInt32LE(0, 38);
    cd.writeUInt32LE(offset, 42);
    name.copy(cd, 46);
    central.push(cd);
    offset += local.length + entry.content.length;
  }

  const centralBuf = Buffer.concat(central);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);
  return Buffer.concat([...chunks, centralBuf, eocd]);
}

/* ══════════════════ 导入：zip / tar.gz 解包 ══════════════════ */

export interface ArchiveEntry {
  path: string;
  bytes: Buffer;
}

function assertSafeArchivePath(raw: string, archive: string): void {
  const p = raw.replace(/\\/g, '/');
  if (p.startsWith('/') || /^[a-zA-Z]:/.test(p) || p.split('/').includes('..') || p.includes('\0')) {
    throw new MemoryArchiveError('ARCHIVE_UNSAFE_PATH', `${archive} 含非法条目路径：${raw}`);
  }
}

export function readMemoryZip(buf: Buffer): ArchiveEntry[] {
  if (buf.length < 22) throw new MemoryArchiveError('ARCHIVE_INVALID', '不是有效的 zip 文件（过小）');
  let eocd = -1;
  const start = Math.max(0, buf.length - 22 - 0xffff);
  for (let i = buf.length - 22; i >= start; i -= 1) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new MemoryArchiveError('ARCHIVE_INVALID', '不是有效的 zip 文件（找不到目录结尾标记）');
  const total = buf.readUInt16LE(eocd + 10);
  if (total > MAX_ARCHIVE_ENTRIES) throw new MemoryArchiveError('ARCHIVE_TOO_LARGE', `zip 条目数 ${total} 超过上限 ${MAX_ARCHIVE_ENTRIES}`);
  let ptr = buf.readUInt32LE(eocd + 16);
  const entries: ArchiveEntry[] = [];
  let totalUnzipped = 0;
  for (let i = 0; i < total; i += 1) {
    if (ptr + 46 > buf.length || buf.readUInt32LE(ptr) !== 0x02014b50) {
      throw new MemoryArchiveError('ARCHIVE_INVALID', 'zip 中央目录损坏');
    }
    const method = buf.readUInt16LE(ptr + 10);
    const compSize = buf.readUInt32LE(ptr + 20);
    const uncompSize = buf.readUInt32LE(ptr + 24);
    const nameLen = buf.readUInt16LE(ptr + 28);
    const extraLen = buf.readUInt16LE(ptr + 30);
    const commentLen = buf.readUInt16LE(ptr + 32);
    const localOff = buf.readUInt32LE(ptr + 42);
    if (ptr + 46 + nameLen + extraLen + commentLen > buf.length) {
      throw new MemoryArchiveError('ARCHIVE_INVALID', 'zip 中央目录越界');
    }
    const name = buf.toString('utf8', ptr + 46, ptr + 46 + nameLen);
    ptr += 46 + nameLen + extraLen + commentLen;
    if (name.endsWith('/')) continue;
    assertSafeArchivePath(name, 'zip');
    if (localOff + 30 > buf.length || buf.readUInt32LE(localOff) !== 0x04034b50) {
      throw new MemoryArchiveError('ARCHIVE_INVALID', `zip 文件头损坏：${name}`);
    }
    const lNameLen = buf.readUInt16LE(localOff + 26);
    const lExtraLen = buf.readUInt16LE(localOff + 28);
    const dataStart = localOff + 30 + lNameLen + lExtraLen;
    if (dataStart > buf.length || dataStart + compSize > buf.length) {
      throw new MemoryArchiveError('ARCHIVE_INVALID', `zip 条目数据越界：${name}`);
    }
    const raw = buf.subarray(dataStart, dataStart + compSize);
    let data: Buffer;
    if (method === 0) {
      data = Buffer.from(raw);
    } else if (method === 8) {
      try {
        data = zlib.inflateRawSync(raw, { maxOutputLength: MAX_ARCHIVE_ENTRY_BYTES });
      } catch (err) {
        throw new MemoryArchiveError('ARCHIVE_INVALID', `zip 条目解压失败：${name}（${(err as Error).message}）`);
      }
    } else {
      throw new MemoryArchiveError('ARCHIVE_UNSUPPORTED', `zip 条目「${name}」使用了不支持的压缩方式（${method}）`);
    }
    if (uncompSize > 0 && data.length !== uncompSize) {
      throw new MemoryArchiveError('ARCHIVE_INVALID', `zip 条目大小与目录不符：${name}`);
    }
    if (data.length > MAX_ARCHIVE_ENTRY_BYTES) {
      throw new MemoryArchiveError('ARCHIVE_TOO_LARGE', `zip 条目过大：${name}`);
    }
    totalUnzipped += data.length;
    if (totalUnzipped > MAX_ARCHIVE_UNZIPPED) {
      throw new MemoryArchiveError('ARCHIVE_TOO_LARGE', 'zip 解压总量超过上限');
    }
    entries.push({ path: name.replace(/^\.\//, ''), bytes: data });
  }
  return entries;
}

/** 解析 tar（ustar prefix + GNU LongName / PAX 基础支持） */
export function readMemoryTar(buf: Buffer): ArchiveEntry[] {
  const entries: ArchiveEntry[] = [];
  let offset = 0;
  let pendingLong: string | null = null;
  let totalUnzipped = 0;
  const str = (start: number, len: number): string => {
    let end = start;
    while (end < start + len && buf[end] !== 0) end += 1;
    return buf.toString('utf8', start, end).trim();
  };
  while (offset + 512 <= buf.length) {
    const name = str(offset, 100);
    const sizeStr = str(offset + 124, 12).replace(/[^\d]/g, '');
    const size = sizeStr ? parseInt(sizeStr, 8) : 0;
    const type = String.fromCharCode(buf[offset + 156] || 0);
    const prefix = str(offset + 345, 155);
    if (!name && !prefix && type === '\0' && size === 0) break;
    const dataStart = offset + 512;
    if (!Number.isFinite(size) || size < 0 || dataStart + size > buf.length) {
      throw new MemoryArchiveError('ARCHIVE_INVALID', 'tar 条目数据越界');
    }
    const data = buf.subarray(dataStart, dataStart + size);
    offset = dataStart + Math.ceil(size / 512) * 512;
    if (type === 'L') {
      pendingLong = data.toString('utf8').replace(/\0+$/, '');
      continue;
    }
    if (type === 'x' || type === 'g' || type === 'K') {
      if (type === 'x') {
        // PAX extended header: "<len> path=<value>\n"
        const pax = data.toString('utf8');
        for (const line of pax.split('\n')) {
          const idx = line.indexOf(' ');
          if (idx <= 0) continue;
          const rec = line.slice(idx + 1);
          if (rec.startsWith('path=')) pendingLong = rec.slice('path='.length);
        }
      }
      continue;
    }
    if (type === '5') continue;
    const fullName = pendingLong ?? (prefix ? `${prefix}/${name}` : name);
    pendingLong = null;
    if (!fullName) continue;
    const norm = fullName.replace(/\\/g, '/').replace(/^\.\//, '');
    assertSafeArchivePath(norm, 'tar');
    if (data.length > MAX_ARCHIVE_ENTRY_BYTES) throw new MemoryArchiveError('ARCHIVE_TOO_LARGE', `tar 条目过大：${norm}`);
    totalUnzipped += data.length;
    if (totalUnzipped > MAX_ARCHIVE_UNZIPPED) throw new MemoryArchiveError('ARCHIVE_TOO_LARGE', 'tar 解压总量超过上限');
    entries.push({ path: norm, bytes: Buffer.from(data) });
    if (entries.length > MAX_ARCHIVE_ENTRIES) throw new MemoryArchiveError('ARCHIVE_TOO_LARGE', 'tar 条目数超过上限');
  }
  return entries;
}

/** 按文件名解包（.zip / .tar.gz / .tgz / .tar）；不支持的格式明确报错 */
export function unpackMemoryArchive(fileName: string, buf: Buffer): ArchiveEntry[] {
  if (buf.length > MAX_ARCHIVE_BYTES) {
    throw new MemoryArchiveError('ARCHIVE_TOO_LARGE', `压缩包超过上限 ${(MAX_ARCHIVE_BYTES / 1024 / 1024).toFixed(0)} MB`);
  }
  const lower = fileName.toLowerCase();
  if (lower.endsWith('.zip')) return readMemoryZip(buf);
  if (lower.endsWith('.tar.gz') || lower.endsWith('.tgz')) {
    let raw: Buffer;
    try {
      raw = zlib.gunzipSync(buf, { maxOutputLength: MAX_ARCHIVE_UNZIPPED });
    } catch (err) {
      throw new MemoryArchiveError('ARCHIVE_INVALID', `gzip 解压失败：${(err as Error).message}`);
    }
    return readMemoryTar(raw);
  }
  if (lower.endsWith('.tar')) return readMemoryTar(buf);
  throw new MemoryArchiveError('ARCHIVE_UNSUPPORTED', '仅支持 .zip / .tar.gz / .tgz / .tar 压缩包');
}

/**
 * 从解包后的条目定位唯一记忆目录并交给严格解析：
 *   · 必须含 `memories/_memory-dir.json`（或 `<prefix>/memories/_memory-dir.json`）且 `kind=ki-memory-directory`；
 *   · 多候选 / 无标记 / 标记无效一律 fail-loud；
 *   · 返回 MemoryPackSource 供 `loadMemoryPackFromSource` 使用（与目录导入同一严格口径）。
 */
export function resolveMemoryPackSource(entries: readonly ArchiveEntry[]): {
  dirPrefix: string;
  markerOk: boolean;
  source: MemoryPackSource;
} {
  const markerSuffix = `${MEMORY_DIR_NAME}/${MEMORY_DIR_MARKER_FILE}`;
  const markerPaths = entries
    .map((e) => e.path.replace(/\\/g, '/'))
    .filter((p) => p === markerSuffix || p.endsWith(`/${markerSuffix}`));
  const dirs = [...new Set(markerPaths.map((p) => p.slice(0, p.length - markerSuffix.length).replace(/\/$/, '')))];
  if (dirs.length === 0) {
    return { dirPrefix: '', markerOk: false, source: { names: [], readText: () => '' } };
  }
  if (dirs.length > 1) {
    throw new MemoryArchiveError('ARCHIVE_AMBIGUOUS', `压缩包内存在多个记忆目录候选（${dirs.join('、')}），无法确定导入哪一个`);
  }
  const dirPrefix = dirs[0]!;
  const base = dirPrefix ? `${dirPrefix}/${MEMORY_DIR_NAME}/` : `${MEMORY_DIR_NAME}/`;
  const files = new Map<string, Buffer>();
  for (const e of entries) {
    const norm = e.path.replace(/\\/g, '/').replace(/^\.\//, '');
    if (!norm.startsWith(base)) continue;
    const rel = norm.slice(base.length);
    if (!rel || rel.includes('/')) continue;
    files.set(rel, e.bytes);
  }
  const markerFile = files.get(MEMORY_DIR_MARKER_FILE);
  let markerOk = false;
  if (markerFile) {
    try {
      markerOk = (JSON.parse(markerFile.toString('utf8')) as { kind?: string }).kind === MEMORY_DIR_MARKER_KIND;
    } catch {
      markerOk = false;
    }
  }
  const names = [...files.keys()].filter((n) => n !== MEMORY_DIR_MARKER_FILE);
  return {
    dirPrefix,
    markerOk,
    source: {
      names,
      readText: (name: string) => {
        const b = files.get(name);
        if (!b) throw new Error(`条目不存在：${name}`);
        return b.toString('utf8');
      },
    },
  };
}

/** 校验 zip/tar.gz 文件魔数（与扩展名双重判定，避免把别的文件误当压缩包） */
export function looksLikeArchive(buf: Buffer): boolean {
  if (buf.length < 4) return false;
  const pk = buf[0] === 0x50 && buf[1] === 0x4b && (buf[2] === 0x03 || buf[2] === 0x05);
  const gz = buf[0] === 0x1f && buf[1] === 0x8b;
  return pk || gz;
}

/** 探针：文件系统目录也被视作已有实现的一部分（导出给测试调用，无副作用） */
export function archiveFileExists(p: string): boolean {
  return fs.existsSync(path.resolve(p));
}
