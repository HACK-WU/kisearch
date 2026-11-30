/**
 * 图集「知识地图」group 的 md 副本打包（2026-11-30 · 知识地图本地闭环）。
 *
 * ═══ 为什么单独成模块 ═══
 * `GET /open/v1/atlas/md` 要做三件事且必须**同一份实现**：列举允许的文件、算内容指纹、
 * 打成 tar.gz。三者分开写，指纹与实际打包内容就容易漂移（客户端据此判断「已是最新」，
 * 漂移等于让客户端永远拿旧副本）。
 *
 * ═══ 三条硬约束 ═══
 * 1. **只收正文与图片**：正文来自 group 的 `index.json`（relation→markdown），图片只收白名单
 *    后缀；`.atlas/` 下的 atlas.html / package.zip / meta.json 不在本目录，自然不会进包
 *    （用户明确要求不含 html）。
 * 2. **不跟随符号链接**：递归用 `lstatSync`，链接一律跳过。打包侧不拒绝的话，客户端解包侧
 *    即便拒绝也只是「传输成功、解包失败」，排查成本更高。
 * 3. **纯 Node 打包**：不依赖系统 `tar`（Windows 兼容、无外部命令注入面），客户端解包实现
 *    与本文件对称（ustar header + gzip）。
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

import { getKbDir } from '../scope.js';

/** 图集 md 在库内的固定 group 名（与 atlas-deploy §3.2 一致） */
export const KNOWLEDGE_MAP_GROUP = '知识地图';

/** 单次下载的 md+图片总量上限（默认 64MB；本项目实测约 1.4MB） */
export const MAX_MD_BYTES = 64 * 1024 * 1024;

/** 允许进入下载包的图片后缀（md 由 group 的 `index.json` 还原，不依赖磁盘 .md 文件） */
const IMAGE_EXT = new Set(['.svg', '.png', '.jpg', '.jpeg', '.webp', '.gif']);

/**
 * group 索引里的元数据键：`index.json` 同时存 `version` / `updatedAt` 等字段，
 * 它们不是 relation，不能生成 `<key>.md`（真机首跑就多出一个 `updatedAt.md`）。
 */
const INDEX_META_KEYS = new Set(['version', 'updatedAt', 'createdAt', 'id', 'schema', 'revision']);

const BLOCK = 512;

export interface MdFileEntry {
  /** 相对知识地图目录的路径（POSIX 分隔符，UTF-8） */
  path: string;
  size: number;
  sha256: string;
}

export interface MdBundle {
  bytes: Buffer;
  /** 目录内容指纹：客户端跳过判定与服务端回显共用这一个值 */
  digest: string;
  files: MdFileEntry[];
  totalBytes: number;
}

/** `<kb>/<scope>/知识地图` 绝对路径 */
export function knowledgeMapDir(scope: string): string {
  return path.join(getKbDir(scope), KNOWLEDGE_MAP_GROUP);
}

function sha256(buf: Buffer): string {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

/**
 * 内容指纹：按相对路径排序后拼 `path\0sha256\n` 再取 sha256。
 *
 * 为什么不用文件 mtime：`ki import` 重导会把 mtime 刷成导入时间，内容没变也会变指纹，
 * 客户端就会反复下载。内容指纹只随正文/图片内容变化。
 */
export function computeMdDigest(files: MdFileEntry[]): string {
  const lines = [...files]
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
    .map((f) => `${f.path}\0${f.sha256}\n`)
    .join('');
  return sha256(Buffer.from(lines, 'utf8'));
}

/**
 * 遍历知识地图 group（内部唯一实现）。
 *
 * ═══ 为什么不能直接找 `.md` 文件 ═══
 * ki 的 KB 正文存在 group 目录的 `index.json`（`{ relation名: 正文 }`），磁盘上**没有**
 * `.md` 文件（wiki-sync 才落 md）。只扫 `.md` 会得到「只有图片、没有正文」的包 ——
 * 2026-11-30 真机验证时正是这个结果，所以这里以 `index.json` 为正文来源。
 *
 * 产出：`<分类>/<relation>.md` + `<分类>/images/**` 图片（KB 的 `assets` 段在落包时去掉，
 * 对齐正文里的 `./images/...` 引用）；一次读盘同时供指纹与 tar 使用。
 */
function walkKnowledgeMap(root: string, onFile: (rel: string, content: Buffer, mtimeMs: number) => void): void {
  const visit = (dir: string, rel: string): void => {
    // ① 正文：group 的 index.json（relation 名 → markdown 正文）
    const indexPath = path.join(dir, 'index.json');
    try {
      const indexStat = fs.lstatSync(indexPath);
      if (indexStat.isFile() && !indexStat.isSymbolicLink()) {
        const data = JSON.parse(fs.readFileSync(indexPath, 'utf8')) as unknown;
        if (data && typeof data === 'object' && !Array.isArray(data)) {
          for (const [name, content] of Object.entries(data as Record<string, unknown>)) {
            if (INDEX_META_KEYS.has(name)) continue;
            if (typeof content !== 'string' || content.trim() === '') continue;
            const safe = name.trim().replace(/[\\/]/g, '_');
            if (!safe || safe.startsWith('.')) continue;
            onFile(rel ? `${rel}/${safe}.md` : `${safe}.md`, Buffer.from(content, 'utf8'), indexStat.mtimeMs);
          }
        }
      }
    } catch {
      // 目录没有 index.json（如 assets 子目录）：正常，继续收集图片
    }

    // ② 图片：assets/** 下的白名单后缀
    let names: string[];
    try {
      names = fs.readdirSync(dir);
    } catch {
      return;
    }
    for (const name of names.sort()) {
      if (name === 'index.json') continue;
      const abs = path.join(dir, name);
      let st: fs.Stats;
      try {
        st = fs.lstatSync(abs);
      } catch {
        continue;
      }
      if (st.isSymbolicLink()) continue;
      if (st.isDirectory()) {
        visit(abs, rel ? `${rel}/${name}` : name);
        continue;
      }
      if (!st.isFile() || !IMAGE_EXT.has(path.extname(name).toLowerCase())) continue;
      // KB 的图片在 `<group>/assets/images/x.svg`，而正文引用是 `./images/x.svg`
      // （ata-deploy 的导出产物也是 `<分类>/images/`）。落本地时去掉 `assets` 段，
      // 否则副本里的图片引用全部裂链。
      const relPath = rel ? `${rel}/${name}` : name;
      const flattened = relPath.split('/').filter((seg) => seg !== 'assets').join('/');
      onFile(flattened, fs.readFileSync(abs), st.mtimeMs);
    }
  };
  try {
    const rootStat = fs.lstatSync(root);
    if (rootStat.isDirectory() && !rootStat.isSymbolicLink()) visit(root, '');
  } catch {
    // 目录不存在：按空包处理，调用方据此回 MD_NOT_SYNCED
  }
}

/** 写 ustar header；name ≤100 字节直接用，超长按 `/` 拆到 prefix 字段 */
function buildHeader(name: string, size: number, mtime: number): Buffer {
  const header = Buffer.alloc(BLOCK, 0);
  let base = name;
  let prefix = '';
  if (Buffer.byteLength(name, 'utf8') > 100) {
    let idx = -1;
    for (let i = name.length - 1; i >= 0; i -= 1) {
      if (name[i] === '/' && Buffer.byteLength(name.slice(0, i), 'utf8') <= 155) {
        idx = i;
        break;
      }
    }
    if (idx <= 0 || Buffer.byteLength(name.slice(idx + 1), 'utf8') > 100) {
      throw new Error(`路径过长，无法写入 ustar 头：${name}`);
    }
    prefix = name.slice(0, idx);
    base = name.slice(idx + 1);
  }
  header.write(base, 0, 100, 'utf8');
  header.write('0000644\0', 100, 8, 'ascii');
  header.write('0000000\0', 108, 8, 'ascii');
  header.write('0000000\0', 116, 8, 'ascii');
  header.write(`${size.toString(8).padStart(11, '0')}\0`, 124, 12, 'ascii');
  header.write(`${Math.max(0, Math.floor(mtime)).toString(8).padStart(11, '0')}\0`, 136, 12, 'ascii');
  // chksum 先按空格算，再回写
  header.write('        ', 148, 8, 'ascii');
  header.write('0', 156, 1, 'ascii');
  header.write('ustar\0', 257, 6, 'ascii');
  header.write('00', 263, 2, 'ascii');
  let sum = 0;
  for (const byte of header) sum += byte;
  header.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'ascii');
  header.write(prefix, 345, 155, 'utf8');
  return header;
}

/**
 * 打包知识地图目录为 tar.gz，并返回内容指纹。
 *
 * 同时算指纹与打包，保证「回显给客户端的 digest」与「实际发出去的字节」同源 ——
 * 分两次读盘会在中间被并发导入写入，出现「指纹是 A、包是 B」。
 */
export function packKnowledgeMap(scope: string): MdBundle {
  const parts: Buffer[] = [];
  const files: MdFileEntry[] = [];
  let totalBytes = 0;

  walkKnowledgeMap(knowledgeMapDir(scope), (relPath, content, mtimeMs) => {
    files.push({ path: relPath, size: content.length, sha256: sha256(content) });
    parts.push(buildHeader(relPath, content.length, mtimeMs / 1000));
    parts.push(content);
    const pad = content.length % BLOCK;
    if (pad !== 0) parts.push(Buffer.alloc(BLOCK - pad, 0));
    totalBytes += content.length;
  });
  parts.push(Buffer.alloc(BLOCK * 2, 0));

  return {
    bytes: zlib.gzipSync(Buffer.concat(parts), { level: 6 }),
    digest: computeMdDigest(files),
    files,
    totalBytes,
  };
}
