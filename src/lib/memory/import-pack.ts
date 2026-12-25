/**
 * 记忆目录包读取与导入（REQ-20261224-004 · REQ-08 / P-04 / P-06=D1 严格）
 *
 * 目录约定（与导出 `memories/` 一致）：
 *   <wiki根>/memories/
 *     ├─ _memory-dir.json        标记文件（必备；kind=ki-memory-directory）
 *     ├─ <key>.md                正文（buildMemoryMarkdown 模板产出）
 *     └─ <key>.json              结构化元数据（id/title/anchor/keywords/associations）
 *
 * 严格口径（P-06=D1）：
 * - 仅认「目录名 memories + `_memory-dir.json` 标记」；无标记的普通目录不按记忆处理；
 * - 目录内缺同名 `.json` 的孤立 `.md` → 记入 errors 列出，**不落 KB、不降级成普通 wiki 文档**；
 * - `.json` 损坏 / 缺 id / 字段超限 → 同样单条报错跳过，其余合法记忆照常导入；
 * - 按稳定 `id` 幂等合并：已存在则更新（含仅 JSON 变更）、新 id 新增；本地有而包内无保留不删。
 */

import fs from 'fs';
import path from 'path';
import {
  MEMORY_DIR_MARKER_FILE,
  MEMORY_DIR_MARKER_KIND,
  MEMORY_DIR_NAME,
  MEMORY_GROUP_KEY,
  MEMORY_TAG,
  anchorTag,
  isMemoryGroup,
} from './constants.js';
import {
  buildMemoryMarkdown,
  parseMemoryJson,
  safeMemoryStem,
  validateMemoryDraft,
  type MemoryRecord,
} from './model.js';
import { appendMemoryActivity, readMemories, writeMemories } from './store.js';
import { writeMemoryWikiSidecar } from './wiki.js';
import { readAllGroupCaches } from '../group-cache.js';

export interface MemoryDirInfo {
  /** 记忆目录绝对路径 */
  dir: string;
  /** 相对 sourceDir 的 posix 前缀（用于从普通扫描与 skippedNonMd 分流） */
  relPrefix: string;
}

/**
 * 识别源目录中的记忆目录。
 * - 单文件导入或显式 `--group <子目录>` 导入不触发（由调用方传 group 非空时跳过）；
 * - 先看 `<src>/memories/`（source 就是 wiki 根），再看 `<src>/<scope>/memories/`
 *   （source 是 `ki export` 外层父目录）；两者都必须带 `_memory-dir.json` 标记。
 */
export function detectMemoryDir(sourceDir: string, scope: string, group?: string): MemoryDirInfo | null {
  if (group && group.trim()) return null;
  let stat: fs.Stats;
  try { stat = fs.statSync(sourceDir); } catch { return null; }
  if (!stat.isDirectory()) return null;
  const hasMarker = (dir: string): boolean => fs.existsSync(path.join(dir, MEMORY_DIR_MARKER_FILE));
  const direct = path.join(sourceDir, MEMORY_DIR_NAME);
  if (hasMarker(direct)) return { dir: direct, relPrefix: MEMORY_DIR_NAME };
  // 兼容 `ki export` 全量产物的外层目录：源指向导出父目录时，其下是 <scope>/memories/。
  // 优先进口目标同名目录，其次任意一层子目录（导出到别处再搬家时包内 scope 可能不同）。
  const preferred = path.join(sourceDir, scope, MEMORY_DIR_NAME);
  if (hasMarker(preferred)) return { dir: preferred, relPrefix: `${scope}/${MEMORY_DIR_NAME}` };
  // 兼容「导出到别处再搬家」的包：只认唯一一个带标记的 <子目录>/memories，多候选一律不猜（避免随机命中）
  let children: fs.Dirent[] = [];
  try { children = fs.readdirSync(sourceDir, { withFileTypes: true }); } catch { return null; }
  const candidates: string[] = [];
  for (const child of children) {
    if (!child.isDirectory() || child.name.startsWith('.')) continue;
    const candidate = path.join(sourceDir, child.name, MEMORY_DIR_NAME);
    if (hasMarker(candidate)) candidates.push(child.name);
  }
  if (candidates.length === 1) {
    const childName = candidates[0]!;
    return { dir: path.join(sourceDir, childName, MEMORY_DIR_NAME), relPrefix: `${childName}/${MEMORY_DIR_NAME}` };
  }
  if (candidates.length > 1) {
    console.warn(`[import] 源目录下存在多个记忆目录候选（${candidates.map((c) => `${c}/${MEMORY_DIR_NAME}`).join('、')}），无法确定导入哪一个；已跳过记忆导入（可用源目录指向具体包目录后重试）`);
  }
  return null;
}

export function isUnderMemoryDir(relPosix: string, prefix: string): boolean {
  return relPosix === prefix || relPosix.startsWith(`${prefix}/`);
}

export interface MemoryPackItem {
  id: string;
  title: string;
  anchor: string;
  content: string;
  keywords: string[];
  associations: MemoryRecord['associations'];
  /** 原始 md / json 文件名（报错定位用） */
  mdPath?: string;
  jsonPath?: string;
}

export interface MemoryPack {
  items: MemoryPackItem[];
  errors: { path: string; error: string }[];
}

export interface MemoryPackSource {
  /** 目录内单层文件名列表 */
  names: string[];
  /** 按文件名读取 UTF-8 文本（读取失败应抛错） */
  readText(name: string): string;
}

/**
 * 从一组「记忆目录内的文件」解析记忆包（D1 严格）。
 *
 * 目录导入（`loadMemoryPack`）与 Web 压缩包导入（zip / tar.gz 解包后）共用本函数，
 * 保证两条链路的严格口径与错误文案完全一致；`.json` 为权威，正文 content 由 `.md` 模板反解。
 */
export function loadMemoryPackFromSource(src: MemoryPackSource): MemoryPack {
  const items: MemoryPackItem[] = [];
  const errors: { path: string; error: string }[] = [];
  const fileNames = src.names.filter((n) => !n.includes('/') && !n.includes('\\'));
  const mdFiles = fileNames.filter((n) => n.toLowerCase().endsWith('.md')).sort();
  // 反向严格：只有同名 .json 没有配套 .md（元数据在但正文丢了）→ 单条报错，不静默丢弃
  const mdStems = new Set(mdFiles.map((n) => n.replace(/\.md$/i, '')));
  for (const jsonName of fileNames.filter((n) => n.toLowerCase().endsWith('.json')).sort()) {
    if (jsonName === MEMORY_DIR_MARKER_FILE) continue;
    const stem = jsonName.replace(/\.json$/i, '');
    if (!mdStems.has(stem)) {
      errors.push({ path: jsonName, error: `缺少配套同名 Markdown（${stem}.md），按严格口径跳过；请补齐或从记忆中移除该文件` });
    }
  }
  for (const mdName of mdFiles) {
    const stem = mdName.replace(/\.md$/i, '');
    const jsonName = `${stem}.json`;
    if (!fileNames.includes(jsonName)) {
      errors.push({ path: mdName, error: `缺少配套同名 JSON（${stem}.json），按严格口径跳过；请补齐或从记忆中移除该文件` });
      continue;
    }
    let jsonRaw: string;
    let mdRaw: string;
    try {
      jsonRaw = src.readText(jsonName);
      mdRaw = src.readText(mdName);
    } catch (err) {
      errors.push({ path: mdName, error: `读取失败：${(err as Error).message}` });
      continue;
    }
    const meta = parseMemoryJson(jsonRaw);
    if (!meta.ok) {
      errors.push({ path: `${stem}.json`, error: `元数据无效：${meta.error}` });
      continue;
    }
    const content = extractMemoryContent(mdRaw, meta.value.anchor);
    const draft = {
      title: meta.value.title,
      anchor: meta.value.anchor,
      content,
      keywords: meta.value.keywords,
      associations: meta.value.associations,
    };
    const validated = validateMemoryDraft(draft);
    if (!validated.ok) {
      const first = validated.errors.title ?? validated.errors.anchor ?? validated.errors.content
        ?? validated.errors.keywords ?? validated.errors.associations ?? '校验失败';
      errors.push({ path: mdName, error: `字段校验失败：${first}` });
      continue;
    }
    items.push({
      id: meta.value.id,
      title: validated.normalized.title,
      anchor: validated.normalized.anchor,
      content: validated.normalized.content,
      keywords: validated.normalized.keywords,
      associations: validated.normalized.associations,
    });
  }
  return { items, errors };
}

/**
 * 从记忆目录读取全部成对 `.md` + 同名 `.json`（D1 严格）。
 * `.json` 为权威（id/title/anchor/keywords/associations）；正文 content 由 `.md` 模板反解。
 */
export function loadMemoryPack(dir: string): MemoryPack {
  let names: string[];
  try {
    names = fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.isFile()).map((e) => e.name);
  } catch (err) {
    return { items: [], errors: [{ path: dir, error: `读取记忆目录失败：${(err as Error).message}` }] };
  }
  return loadMemoryPackFromSource({
    names,
    readText: (name) => fs.readFileSync(path.join(dir, name), 'utf-8'),
  });
}

/**
 * 从 `buildMemoryMarkdown` 产出的正文模板反解用户正文：
 * 去掉首行 `# {title}`、锚点前缀 `【anchor】`、尾部 `关键词：…` 行与空行。
 */
export function extractMemoryContent(md: string, anchor: string): string {
  let text = md.replace(/\r\n/g, '\n').trim();
  // 首行标题
  if (/^#\s+/.test(text)) {
    const nl = text.indexOf('\n');
    text = nl === -1 ? '' : text.slice(nl + 1);
    text = text.replace(/^\s*\n/, '');
  }
  // 尾部关键词行
  text = text.replace(/\n\s*\n关键词：[^\n]*\s*$/, '').trim();
  // 锚点前缀（只剥一个）
  const a = anchor.trim();
  if (a && text.startsWith(`【${a}】`)) {
    text = text.slice(`【${a}】`.length).trim();
  }
  return text;
}

export interface MemoryImportSummary {
  created: number;
  updated: number;
  unchanged: number;
  /** 关联目标未解析（保留关联，回执列出） */
  unresolvedAssociations: Array<{ memoryId: string; title: string; group: string; relation: string }>;
  errors: { path: string; error: string }[];
}

function sameMemoryFields(a: MemoryRecord, b: Pick<MemoryRecord, 'title' | 'anchor' | 'content' | 'keywords' | 'associations'>): boolean {
  return a.title === b.title
    && a.anchor === b.anchor
    && a.content === b.content
    && JSON.stringify(a.keywords) === JSON.stringify(b.keywords)
    && JSON.stringify(a.associations) === JSON.stringify(b.associations);
}

/**
 * 把记忆包写入独立元数据存储与 KB（调用方必须已持 scope 写锁，通常为 import 锁）。
 * 顺序：① 读写元数据 → ② 写 KB 记忆组（内置标签 + 锚点标签 + lifecycle=wiki）→ ③ 解析关联。
 */
export async function importMemoryPack(
  scope: string,
  pack: MemoryPack,
  opts: { via?: string; actor?: string } = {},
): Promise<MemoryImportSummary> {
  const via = opts.via ?? 'ki import';
  const actor = opts.actor ?? '导入';
  const records = readMemories(scope);
  /** 按 id 存引用（不是数组下标）：unshift 会让下标整体后移，下标表会指向错误的记录 */
  const recordById = new Map<string, MemoryRecord>(records.map((r) => [r.id, r] as const));
  const takenKeys = new Set(records.map((r) => r.relationKey || safeMemoryStem(r)));
  /** 本轮实际新增/更新的记录（用于 sidecar 写回与未解析关联回执，避免波及本次未改的记忆） */
  const touchedIds = new Set<string>();
  const touchedRelationKeys: string[] = [];
  let created = 0;
  let updated = 0;
  let unchanged = 0;
  const errors: { path: string; error: string }[] = [...pack.errors];
  const { writeMemoryRelation } = await import('../../sync-relation.js');

  for (const item of pack.items) {
    const existing = recordById.get(item.id);
    if (existing && sameMemoryFields(existing, item)) {
      unchanged += 1;
      continue;
    }
    const now = Date.now();
    let relationKey: string;
    if (existing) {
      relationKey = existing.relationKey || safeMemoryStem(existing);
    } else {
      const base = safeMemoryStem({ id: item.id, title: item.title });
      relationKey = base;
      let n = 2;
      while (takenKeys.has(relationKey)) relationKey = `${base}-${n++}`;
      takenKeys.add(relationKey);
    }
    const body = buildMemoryMarkdown(item);
    const writeResult = await writeMemoryRelation({
      scope,
      group: MEMORY_GROUP_KEY,
      relation: relationKey,
      moduleInfo: body,
      tags: `${MEMORY_TAG},${anchorTag(item.anchor)}`,
    });
    if (!writeResult.ok) {
      errors.push({ path: item.mdPath ? path.basename(item.mdPath) : item.id, error: `写入知识库失败：${writeResult.error}` });
      continue;
    }
    if (existing) {
      const next: MemoryRecord = {
        ...existing,
        title: item.title,
        anchor: item.anchor,
        content: item.content,
        keywords: item.keywords,
        associations: item.associations,
        updatedAt: now,
        relationKey,
      };
      const idx = records.indexOf(existing);
      if (idx >= 0 && records[idx] === existing) records[idx] = next;
      else records.push(next);
      recordById.set(next.id, next);
      touchedIds.add(next.id);
      touchedRelationKeys.push(relationKey);
      appendMemoryActivity(scope, {
        id: `act_${now.toString(36)}_${Math.random().toString(36).slice(2, 8)}`,
        memoryId: next.id,
        title: next.title,
        anchor: next.anchor,
        kind: 'updated',
        text: 'ki import 覆盖更新记忆',
        time: now,
        actor,
        via,
        scope,
      });
      updated += 1;
    } else {
      const next: MemoryRecord = {
        id: item.id,
        title: item.title,
        anchor: item.anchor,
        content: item.content,
        keywords: item.keywords,
        associations: item.associations,
        createdAt: now,
        updatedAt: now,
        scope,
        source: via,
        relationKey,
        history: [],
      };
      records.unshift(next);
      recordById.set(next.id, next);
      takenKeys.add(relationKey);
      touchedIds.add(next.id);
      touchedRelationKeys.push(relationKey);
      appendMemoryActivity(scope, {
        id: `act_${now.toString(36)}_${Math.random().toString(36).slice(2, 8)}`,
        memoryId: next.id,
        title: next.title,
        anchor: next.anchor,
        kind: 'new',
        text: `ki import 新建记忆；锚点「${next.anchor}」，关键词 ${next.keywords.length} 个，关联 wiki ${next.associations.length} 篇`,
        time: now,
        actor,
        via,
        scope,
      });
      created += 1;
    }
  }
  writeMemories(scope, records);
  // 只为本轮新增/更新的记忆写同名 .json（未变的记忆不刷新 mtime，避免污染 wiki 仓库 diff）
  for (const key of new Set(touchedRelationKeys)) writeMemoryWikiSidecar(scope, key);

  // ③ 解析关联：目标 wiki（非记忆组）不存在时保留关联并列入回执（未解析不视为失败）
  const existingWiki = new Set<string>();
  for (const [group, cache] of readAllGroupCaches(scope)) {
    if (isMemoryGroup(group)) continue;
    for (const rel of cache.hot_relations ?? []) existingWiki.add(`${group}\u0000${rel.text}`);
  }
  const unresolvedAssociations: MemoryImportSummary['unresolvedAssociations'] = [];
  for (const rec of records) {
    if (!touchedIds.has(rec.id)) continue;
    for (const a of rec.associations ?? []) {
      const key = `${a.target?.group ?? ''}\u0000${a.target?.relation ?? ''}`;
      if (!existingWiki.has(key)) {
        unresolvedAssociations.push({
          memoryId: rec.id,
          title: rec.title,
          group: a.target?.group ?? '',
          relation: a.target?.relation ?? '',
        });
      }
    }
  }
  return { created, updated, unchanged, unresolvedAssociations, errors };
}

/** 断言导出标记格式（供测试/工具核对） */
export function isMemoryDirMarker(content: string): boolean {
  try {
    const data = JSON.parse(content) as { kind?: string };
    return data.kind === MEMORY_DIR_MARKER_KIND;
  } catch {
    return false;
  }
}

