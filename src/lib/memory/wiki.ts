/**
 * 记忆文件在 wiki 目录的伴随产物（REQ-20261224-004 · P-04）
 *
 * `memories/` 下每条记忆 = 一篇 `.md`（正文，由 wiki-sync / export 写出）
 * + 同名 `.json`（稳定 id / title / anchor / keywords / associations）
 * + 目录级标记 `_memory-dir.json`（ki import 识别依据，D1 严格）。
 *
 * 本模块只负责「读记忆元数据 → 写/删同名 .json 与标记文件」，
 * 由 wiki-sync（写回/删除）与 export（全量导出）共同调用，保证两路产物一致。
 */

import fs from 'fs';
import path from 'path';
import { loadConfig, getScopeWikiSync } from '../config.js';
import { MEMORY_DIR_MARKER_FILE, MEMORY_DIR_MARKER_KIND, MEMORY_DIR_NAME, MEMORY_GROUP_KEY, MEMORY_TAG } from './constants.js';
import { buildMemoryJson, type MemoryRecord } from './model.js';
import { readMemories } from './store.js';

/** wiki 根目录下的 `memories/` 目录（未配置 wikiSync 时返回 null） */
export function resolveMemoryWikiDir(scope: string): string | null {
  const wikiSync = getScopeWikiSync(loadConfig(), scope);
  if (wikiSync?.enabled === false || !wikiSync?.sourceDir) return null;
  return path.join(path.resolve(wikiSync.sourceDir), MEMORY_DIR_NAME);
}

function markerContent(scope: string, count?: number): string {
  const body: Record<string, unknown> = {
    kind: MEMORY_DIR_MARKER_KIND,
    version: 1,
    group: MEMORY_GROUP_KEY,
    tag: MEMORY_TAG,
  };
  if (typeof count === 'number') body.count = count;
  return `${JSON.stringify(body, null, 2)}\n`;
}

/** 按 relationKey 找到记忆记录（找不到返回 null） */
export function findMemoryByRelationKey(scope: string, relationKey: string): MemoryRecord | null {
  return readMemories(scope).find((r) => r.relationKey === relationKey) ?? null;
}

/**
 * 写回/导出时写同名 `.json` 与目录标记（幂等覆盖）。
 * 返回写入的 json 文件路径；未找到记录或未配置 wiki 时返回 null。
 */
export function writeMemoryWikiSidecar(scope: string, relationKey: string): string | null {
  const dir = resolveMemoryWikiDir(scope);
  if (!dir) return null;
  const rec = findMemoryByRelationKey(scope, relationKey);
  if (!rec) return null;
  try {
    fs.mkdirSync(dir, { recursive: true });
    const marker = path.join(dir, MEMORY_DIR_MARKER_FILE);
    // 每次写 sidecar 刷新 count（避免首次创建后 count 永久陈旧，与 export 的 marker 不一致）
    fs.writeFileSync(marker, markerContent(scope, readMemories(scope).length), 'utf-8');
    const jsonPath = path.join(dir, `${relationKey}.json`);
    fs.writeFileSync(jsonPath, buildMemoryJson(rec), 'utf-8');
    return jsonPath;
  } catch (err) {
    // 写失败不能让用户无感：wiki 镜像缺同名 .json 会让后续导入报「孤立 md」并丢元数据
    console.warn(`[memory] 写入 wiki 伴随 .json 失败（${dir}/${relationKey}.json）：${(err as Error).message}`);
    return null;
  }
}

/** 删除记忆时移除同名 `.json`（marker 保留；目录为空时保留 marker 无害） */
export function removeMemoryWikiSidecar(scope: string, relationKey: string): void {
  const dir = resolveMemoryWikiDir(scope);
  if (!dir) return;
  try {
    const jsonPath = path.join(dir, `${relationKey}.json`);
    if (fs.existsSync(jsonPath)) fs.unlinkSync(jsonPath);
  } catch { /* 删除失败不阻断主流程（wiki 侧是镜像） */ }
}

/** 全量导出时确保 marker 存在并返回其内容（export 写文件用） */
export function ensureMemoryDirMarker(scope: string, count: number): { fileName: string; content: string } {
  return { fileName: MEMORY_DIR_MARKER_FILE, content: markerContent(scope, count) };
}
