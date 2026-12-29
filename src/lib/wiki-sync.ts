/**
 * wiki-sync.ts — sync_relation 写回外部 Wiki 文件
 *
 * Wiki 目录发现（见 {@link resolveWikiRootDir}）：
 *   **只认** config.json 中 scope 级 `wikiSync.sourceDir`；未配置（或 enabled=false）→ 不写回。
 *
 * ★ `group-index.json` 的 `source` 块**不再参与**写回定位（2026-11-12 用户裁定）：
 *   它是「导入源目录」，上传方式导入时指向 `/root/.ki/import-uploads/<uuid>` 的临时副本。
 *   此前它优先级更高，导致编辑保存 / 写回 / 删除全部落在副本上，用户在自己仓库里看不到
 *   任何变化，而 config 里显式配的 wikiSync.sourceDir 被静默忽略。
 *
 * 写回路径计算（rootName 概念已移除，group 即完整相对路径）：
 *   {wikiSync.sourceDir}/{group}/{relation}.md
 *
 * ★ 写回内容 = KB 正文**原文**（事件 #126）：不再生成任何 YAML frontmatter，也不剥离
 *   源文件自带的 frontmatter。此前回写会把 groupPath/relation/exportedAt 三行拼在正文前，
 *   而全仓没有任何代码读回它们；副作用却是覆盖用户手写的 frontmatter、或在未剥离的路径上
 *   产生双 YAML 块。`ki export` 属新建产物、不覆盖用户文件，仍保留头部（见 markdown-gen.ts）。
 */

import { writeEventMarker } from './events/pack.js';
import fs from 'fs';
import path from 'path';
import { getRelationsCachePath, getLocalKbDir, getKbDir } from './scope.js';
import { readAllGroupCaches, hasShardedLayout, getRelationsManifestPath } from './group-cache.js';
import { loadConfig, getScopeWikiSync } from './config.js';
import { groupToRelDir, isSafeGroupPath } from './import-path.js';
import { isMemoryGroup } from './memory/constants.js';
import { writeMemoryWikiSidecar, removeMemoryWikiSidecar } from './memory/wiki.js';
import {
  resolveWikiDocPath,
  resolveWikiGroupPath,
  resolveWikiRootDir,
  isUnsafeRelationName,
  noWikiRootReason,
  type WikiRootResult,
} from './wiki-doc-path.js';

// ─── 类型 ───

export interface WikiWritebackResult {
  synced: boolean;
  file?: string;
  reason?: string;
}

// ─── 核心函数 ───

/**
 * 根目录解析与名称校验的实现已下沉到 `wiki-doc-path.ts`（路径层）——
 * 两者互相需要，若留在这里会形成 `wiki-sync → wiki-doc-path → wiki-sync` 循环。
 * 此处 re-export 保持既有导入方（delete-relation / doc-move / scope / mcp-tools 等）零改动。
 */
export {
  type WikiRootResult,
  resolveWikiRootDir,
  isUnsafeRelationName,
  noWikiRootReason,
};

/**
 * 仅供 `wikiSync` 配置解析写回目标（不含 `source` 块）。
 *
 * `source` 块在单文件导入时指向**一个文件**，不能当目录用；group create / import
 * 的主动写回只认用户显式配置的 `wikiSync.sourceDir`。
 */
function resolveWikiSyncTarget(scope: string): string | null {
  const wikiSync = getScopeWikiSync(loadConfig(), scope);
  if (!wikiSync || wikiSync.enabled === false || !wikiSync.sourceDir) return null;
  return path.resolve(wikiSync.sourceDir);
}

function isPathInside(parent: string, child: string): boolean {
  const rel = path.relative(path.resolve(parent), path.resolve(child));
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

export type WikiGroupDirResult =
  | { ok: true; targetDir: string; dir: string }
  | { ok: false; reason: string };

/**
 * group create 时在 wikiSync.sourceDir 下同步创建同名目录。
 * 未配置 wikiSync / enabled=false → null（零副作用）。
 */
export function ensureWikiGroupDir(scope: string, group: string): WikiGroupDirResult | null {
  const targetDir = resolveWikiSyncTarget(scope);
  if (!targetDir) return null;
  // 与导入写回同一护栏：wiki 指向 KB 内部属配置错误，不在索引目录里建组目录
  const kbDir = path.resolve(getKbDir(scope));
  const relToKb = path.relative(kbDir, targetDir);
  if (!relToKb.startsWith('..') && !path.isAbsolute(relToKb)) {
    return { ok: false, reason: `wikiSync.sourceDir（${targetDir}）位于 KB 数据目录内，已跳过建目录` };
  }
  if (!isSafeGroupPath(group)) {
    return { ok: false, reason: `非法 Group 路径：${group}` };
  }
  // 根散文件（`__root__`）不建同名目录：它在 wiki 里就是 wiki 根目录本身
  const relDir = groupToRelDir(group);
  const dir = relDir ? path.join(targetDir, relDir) : targetDir;
  const rel = path.relative(targetDir, dir);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    return { ok: false, reason: `Group 路径越出 wiki 目录：${group}` };
  }
  try {
    fs.mkdirSync(dir, { recursive: true });
    return { ok: true, targetDir, dir };
  } catch (err) {
    return { ok: false, reason: `创建 wiki 目录失败：${(err as Error).message}` };
  }
}

export interface WikiImportWritebackItem {
  group: string;
  relation: string;
  content: string;
  /** 物理源文件绝对路径；已位于 wiki 目录内时跳过，避免把 wiki 自身再导一遍 */
  sourcePath?: string;
}

export interface WikiImportWritebackResult {
  targetDir: string;
  written: number;
  skipped: number;
  failed: { group: string; relation: string; reason: string }[];
  /** 失败明细超过 100 条时截断（完整条数见 failedCount） */
  failedTruncated?: boolean;
  failedCount?: number;
}

const MAX_WRITEBACK_FAILED_DETAIL = 100;

/**
 * 导入成功后将文档按 wiki 格式写回 `wikiSync.sourceDir`。
 *
 * 与 `sync_relation` 写回的区别：
 *  - 只认 `wikiSync`（不读 `source` 块——导入源可能是单个文件）；
 *  - **不覆盖已存在文件**（幂等：只补缺，不刷新手写 wiki）；
 *  - 不触发 autoBackfill（导入只同步本次成功导入的文档）。
 *
 * 未配置 wikiSync / enabled=false → null（零副作用）。
 */
export function writeImportedDocsToWiki(
  scope: string,
  items: WikiImportWritebackItem[],
): WikiImportWritebackResult | null {
  const targetDir = resolveWikiSyncTarget(scope);
  if (!targetDir || items.length === 0) return null;

  // 配置错误（wiki 指向 KB 内部）时拒绝写回，避免把 wiki 文档写进本地索引目录
  const kbDir = path.resolve(getKbDir(scope));
  const relToKb = path.relative(kbDir, targetDir);
  if (!relToKb.startsWith('..') && !path.isAbsolute(relToKb)) {
    process.stderr.write(`提示：wikiSync.sourceDir（${targetDir}）位于 KB 数据目录内，已跳过导入写回\n`);
    return null;
  }

  const result: WikiImportWritebackResult = { targetDir, written: 0, skipped: 0, failed: [] };
  for (const item of items) {
    if (!isSafeGroupPath(item.group) || isUnsafeRelationName(item.relation)) {
      result.skipped++;
      continue;
    }
    if (item.sourcePath && isPathInside(targetDir, item.sourcePath)) {
      result.skipped++;
      continue;
    }
    // 路径统一走 resolveWikiDocPath（REQ-20261204-001 · S-01）：
    // 根散文件（`__root__`）落到 wiki 根目录，不额外套一层 `__root__/`
    const docPath = resolveWikiDocPath(scope, item.group, item.relation);
    if (!docPath.root) {
      result.skipped++;
      continue;
    }
    const dest = docPath.file;
    // 越界兜底：resolveWikiDocPath 已用 isUnsafeRelationName 拦路径穿越，
    // 这里再确认一次落点确实在 targetDir 内（防御 group 含 `..` 等历史脏数据）
    const rel = path.relative(targetDir, dest);
    if (rel.startsWith('..') || path.isAbsolute(rel)) {
      result.skipped++;
      continue;
    }
    if (fs.existsSync(dest)) {
      result.skipped++;
      continue;
    }
    try {
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      // 写回内容 = KB 正文原文：不生成头部、不剥离用户头（事件 #126）
      fs.writeFileSync(dest, item.content, 'utf-8');
      if (isMemoryGroup(item.group)) writeMemoryWikiSidecar(scope, item.relation);
      result.written++;
    } catch (err) {
      result.failed.push({ group: item.group, relation: item.relation, reason: (err as Error).message });
    }
  }
  // 磁盘满等系统性故障会让 failed 与导入文件数同量级；明细截断，条数单独给
  if (result.failed.length > MAX_WRITEBACK_FAILED_DETAIL) {
    result.failedCount = result.failed.length;
    result.failed = result.failed.slice(0, MAX_WRITEBACK_FAILED_DETAIL);
    result.failedTruncated = true;
  }
  return result;
}

/**
 * 将 sync_relation 写入的 moduleInfo 同步写回到外部 Wiki 文件
 *
 * 失败不抛异常，仅返回 { synced: false, reason }
 */
export function writeBackToWiki(
  scope: string,
  group: string,
  relation: string,
  moduleInfo: string
): WikiWritebackResult {
  return writeBackToWikiInner(scope, group, relation, moduleInfo, true);
}

/**
 * 写回实现（内部）。
 * @param allowAutoBackfill 本次调用是否允许触发自动补齐——backfill 内部逐条写回
 *        时必须传 false，否则"目录为空 → backfill → 逐条写回 → 又检测目录为空"
 *        会无限递归；且 backfill 写入首条后目录即非空，递归也无必要。
 */
function writeBackToWikiInner(
  scope: string,
  group: string,
  relation: string,
  moduleInfo: string,
  allowAutoBackfill: boolean
): WikiWritebackResult {
  // 门禁：wikiSync.enabled 显式为 false 时禁用一切写回。
  // 此前该开关只对 fallback 路径生效——scope 导入过（source.dir 存在）时
  // enabled=false 也会继续写文件，与字段语义矛盾，此处统一拦截。
  // wikiSync 未配置（null）时维持原行为（enabled 缺省视为 true）。
  const wikiSync = getScopeWikiSync(loadConfig(), scope);
  if (wikiSync?.enabled === false) {
    return { synced: false, reason: 'wikiSync.enabled=false 已禁用 wiki 写回' };
  }

  const root = resolveWikiRootDir(scope);
  const sourceDir = root.dir;
  if (!sourceDir) {
    return { synced: false, reason: noWikiRootReason(root) };
  }

  // 自动补齐：目标目录不存在或为空 → 视为"wiki 尚未初始化"，
  // 先全量补齐历史关系再写本次条目（wikiSync.autoBackfill 显式 false 关闭）。
  // 仅在缺省幂等模式下跳过已存在文件，与手动 ki wiki-backfill 行为一致。
  if (allowAutoBackfill && wikiSync?.autoBackfill !== false) {
    let isEmpty = false;
    try {
      isEmpty = !fs.existsSync(sourceDir) || fs.readdirSync(sourceDir).length === 0;
    } catch { /* stat 失败按非空处理，走正常写回 */ }
    if (isEmpty) {
      const bf = backfillWiki(scope, { documentsOnly: true });
      if (bf.ok && bf.stats.written + bf.stats.existed > 0) {
        process.stderr.write(
          `提示：wiki 目录不存在或为空，已自动补齐 ${bf.stats.written} 个历史关系文件` +
          `（目标：${bf.targetDir}，可用 wikiSync.autoBackfill: false 关闭自动补齐）\n`
        );
      }
    }
  }

  // 防御性兜底：正常情况下 sync_relation 入口已用 isUnsafeRelationName 拒绝含
  // "/"、"\\"、".." 的非法 relation；此处再校验一次，避免其他调用方绕过入口校验。
  if (isUnsafeRelationName(relation)) {
    return { synced: false, reason: `relation 含非法路径字符：${relation}` };
  }

  // 路径计算统一走 resolveWikiDocPath（REQ-20261204-001 · S-01）：
  // 根组 `__root__` 经 groupToRelDir 归零，落在 wiki 根目录
  return writeFileAt(scope, group, relation, moduleInfo);
}

/**
 * 覆盖写：单篇文档正文 → wiki 文件（不存在则创建，存在则整文件覆盖）。
 *
 * **唯一写入口之一**（另一个是 {@link writeNew}）。REQ-20261204-001 · S-01：
 * 所有写回链路统一走这里，路径由 {@link resolveWikiDocPath} 计算，不再各自拼路径。
 *
 * ★ 与 `writeNew` 的区别（语义不同，不是参数开关）：
 *   - `write`：覆盖写。用于 sync_relation / 编辑发布——KB 正文变了，文件必须跟着变
 *   - `writeNew`：仅新建，已存在则跳过。用于导入 / backfill——避免覆盖用户手写内容
 */
export function write(
  scope: string,
  group: string,
  relation: string,
  moduleInfo: string,
): WikiWritebackResult {
  return writeBackToWiki(scope, group, relation, moduleInfo);
}

/**
 * 手动整篇覆盖写（浏览页「回写 Wiki」按钮，2026-12-07）。
 *
 * ★ 与 {@link write} 的**唯一**差别：**不触发 autoBackfill**。
 *   `write` 走 `writeBackToWikiInner(..., allowAutoBackfill=true)` —— wiki 目录不存在或为空时，
 *   它会先把**整个库的历史关系**补齐，再写本次这一篇。按钮的语义是「就刷这一篇」，一次点击
 *   凭空写出上百个文件完全违背用户预期（且耗时不可控、失败面更大），所以必须有这条不带补齐的入口。
 *
 * 其余判据全部与 `write` 同源（不新增第二套）：`enabled` 门禁、根目录解析、relation 名称合法性、
 * 路径计算（{@link resolveWikiDocPath}）、落盘方式（mkdir + writeFileSync）都复用同一批函数。
 */
export function overwrite(
  scope: string,
  group: string,
  relation: string,
  content: string,
): WikiWritebackResult {
  // 门禁与 writeBackToWikiInner 同口径：显式 enabled=false 一律拒绝
  if (getScopeWikiSync(loadConfig(), scope)?.enabled === false) {
    return { synced: false, reason: 'wikiSync.enabled=false 已禁用 wiki 写回' };
  }
  const root = resolveWikiRootDir(scope);
  if (!root.dir) return { synced: false, reason: noWikiRootReason(root) };
  if (isUnsafeRelationName(relation)) {
    return { synced: false, reason: `relation 含非法路径字符：${relation}` };
  }
  return writeFileAt(scope, group, relation, content);
}

/**
 * 仅新建：文档正文 → wiki 文件，**已存在则跳过**（幂等）。
 *
 * 用 `resolveWikiDocPath` 统一路径（REQ-20261204-001 · S-01）。
 * 与导入写回 `writeImportedDocsToWiki` 同语义，但单篇、不涉及批量统计。
 */
export function writeNew(
  scope: string,
  group: string,
  relation: string,
  content: string,
): WikiWritebackResult {
  if (isUnsafeRelationName(relation)) {
    return { synced: false, reason: `relation 含非法路径字符：${relation}` };
  }
  const docPath = resolveWikiDocPath(scope, group, relation);
  if (!docPath.root) {
    return {
      synced: false,
      reason: docPath.reason === 'not-configured'
        ? '无可用 wiki 写回目录：未配置 wikiSync.sourceDir（或 wikiSync.enabled=false）'
        : `relation 含非法路径字符：${relation}`,
    };
  }
  try {
    if (fs.existsSync(docPath.file)) return { synced: false, reason: '目标文件已存在（writeNew 不覆盖）' };
    fs.mkdirSync(path.dirname(docPath.file), { recursive: true });
    fs.writeFileSync(docPath.file, content, 'utf-8');
    if (isMemoryGroup(group)) writeMemoryWikiSidecar(scope, relation);
    return { synced: true, file: docPath.file };
  } catch (err) {
    return { synced: false, reason: `写回失败：${(err as Error).message}` };
  }
}

/**
 * 写文件到 `resolveWikiDocPath` 算出的位置（覆盖语义）。
 * 调用方须已完成 enabled / root / relation 校验。
 */
function writeFileAt(
  scope: string,
  group: string,
  relation: string,
  content: string,
): WikiWritebackResult {
  const docPath = resolveWikiDocPath(scope, group, relation);
  if (!docPath.root) {
    return {
      synced: false,
      reason: docPath.reason === 'unsafe-relation'
        ? `relation 含非法路径字符：${relation}`
        : '无可用 wiki 写回目录：未配置 wikiSync.sourceDir（或 wikiSync.enabled=false）',
    };
  }
  try {
    fs.mkdirSync(path.dirname(docPath.file), { recursive: true });
    // 写回内容 = KB 正文原文（事件 #126）：直接写 moduleInfo，不生成 frontmatter、不剥离、不拆块
    fs.writeFileSync(docPath.file, content, 'utf-8');
    // 记忆（REQ-20261224-004 · P-04）：写回 .md 时同步写同名 .json 与目录标记
    if (isMemoryGroup(group)) writeMemoryWikiSidecar(scope, relation);
    return { synced: true, file: docPath.file };
  } catch (err) {
    return { synced: false, reason: `写回失败：${(err as Error).message}` };
  }
}

// ─── 删除与预检（REQ-20261204-001 · S-01 接入点 4/5） ───

export type WikiSkipReason =
  | 'not-configured'
  | 'file-not-found'
  | 'outside-source-dir'
  | 'wiki-delete-disabled';

export type WikiInspectResult =
  | { exists: true; file: string }
  | { exists: false; reason: 'not-configured' | 'file-not-found' | 'outside-source-dir' };

/**
 * 预检：该文档的 wiki 文件是否存在且**可删**。
 *
 * ★ **必须与 {@link unlink} 结论一致**（R5）：预检与执行各算一次路径就会出现
 *   「弹窗显示勾选框、勾了却删不掉」——这正是本次要修的 bug 的镜像。
 *
 * ★ 因此这里不能只判 `existsSync`：符号链接逃逸的文件在磁盘上"存在"，
 *   但 `unlink` 会以 `outside-source-dir` 拒绝。预检必须提前给出同一结论，
 *   否则弹窗会承诺一个做不到的操作。
 */
export function inspect(scope: string, group: string, relation: string): WikiInspectResult {
  const docPath = resolveWikiDocPath(scope, group, relation);
  if (!docPath.root) return { exists: false, reason: 'not-configured' };
  if (!fs.existsSync(docPath.file)) return { exists: false, reason: 'file-not-found' };
  // 与 unlink 共用同一 containment 判定（不实际删除）
  return isWithinRoot(docPath.root, docPath.file)
    ? { exists: true, file: docPath.file }
    : { exists: false, reason: 'outside-source-dir' };
}

/**
 * realpath containment：目标必须落在 root 内（符号链接归一到真实路径后比较）。
 * `inspect` 与 `unlink` 共用，保证「能预告」与「能执行」同源。
 */
function isWithinRoot(root: string, filePath: string): boolean {
  try {
    const rootReal = fs.realpathSync(root);
    const fileReal = fs.realpathSync(filePath);
    return fileReal === rootReal || fileReal.startsWith(`${rootReal}${path.sep}`);
  } catch {
    // 解析失败（不存在 / 权限）→ 由调用方各自转成对应语义
    return false;
  }
}

export type WikiUnlinkResult =
  | { status: 'deleted'; file: string }
  | { status: 'file-not-found'; file: string }
  | { status: 'outside-source-dir'; file: string }
  | { status: 'not-configured' }
  | { status: 'io-error'; file: string; error: string };

/**
 * 删除单篇文档的 wiki 文件（硬删，无回收站——回收站由调用方在删之前入站）。
 *
 * ★ `realpath` containment 保留：目标必须落在 wiki 根内，防符号链接逃逸。
 *   这是去掉 `sourcePath` 归属校验后**唯一的安全边界**，不得削弱。
 *
 * ★ 路径由 {@link resolveWikiDocPath} 计算，与 {@link inspect} 同源。
 */
export function unlink(scope: string, group: string, relation: string): WikiUnlinkResult {
  const docPath = resolveWikiDocPath(scope, group, relation);
  if (!docPath.root) return { status: 'not-configured' };
  const result = unlinkWithinRoot(docPath.root, docPath.file);
  // 记忆（REQ-20261224-004）：仅在 .md 真被删除时同步移除同名 .json（否则会留下无 json 的孤立 md）
  if (isMemoryGroup(group) && result.status === 'deleted') removeMemoryWikiSidecar(scope, relation);
  return result;
}

/**
 * 在 root 内删除文件：containment 校验（与 inspect 共用 isWithinRoot），拒绝符号链接逃逸。
 *
 * ★ **不导出**（REQ-20261204-001 · S-01）：一旦外部可调，就能绕过
 *   `resolveWikiDocPath` 自行拼路径删除——而那正是本次要消除的「多处判据」。
 *   唯一合法调用方是 {@link unlink}。
 */
function unlinkWithinRoot(
  root: string,
  filePath: string,
): WikiUnlinkResult {
  if (!isWithinRoot(root, filePath)) {
    // 区分「不存在」与「逃逸」：前者是正常业务状态，后者必须明确拒绝
    return fs.existsSync(filePath)
      ? { status: 'outside-source-dir', file: filePath }
      : { status: 'file-not-found', file: filePath };
  }
  try {
    fs.unlinkSync(fs.realpathSync(filePath));
    return { status: 'deleted', file: filePath };
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return { status: 'file-not-found', file: filePath };
    }
    return { status: 'io-error', file: filePath, error: (err as Error).message };
  }
}

// ─── 整组删除（S-03） ───

export type WikiUnlinkDirResult =
  | { status: 'deleted'; dir: string; files: number }
  | { status: 'dir-not-found'; dir: string }
  | { status: 'root-group-rejected' }
  | { status: 'not-configured' }
  | { status: 'io-error'; dir: string; error: string };

/**
 * 删除整组的 wiki 目录（组级删除用，REQ-20261204-001 · S-03）。
 *
 * ★ **根组必须拒绝**：`groupToRelDir('__root__') === ''`，若照常计算，dir 就是
 *   wiki 根本身，`rmSync(recursive)` 会把**整个 wiki 仓库删光**
 *   （`k8s` 正是「根组 + wiki 根 = 学习仓库」这种配置）。
 *   用户裁定：根组整组删除直接拒绝，提示逐篇删除 —— 不是"跳过 wiki 删除"，
 *   而是**整组删除操作本身不可用**。
 */
export function unlinkDir(scope: string, group: string): WikiUnlinkDirResult {
  const groupPath = resolveWikiGroupPath(scope, group);
  if (!groupPath.root) return { status: 'not-configured' };
  if (groupPath.isRootGroup) return { status: 'root-group-rejected' };

  const dir = groupPath.dir;
  if (!fs.existsSync(dir)) return { status: 'dir-not-found', dir };
  try {
    // containment：dir 必须是 root 的真子路径（isRootGroup 已拦掉 root 本身，
    // 这里再防 `group` 里混入 `..` 之类的历史脏数据）
    const rootReal = fs.realpathSync(groupPath.root);
    const dirReal = fs.realpathSync(dir);
    if (dirReal === rootReal || !dirReal.startsWith(`${rootReal}${path.sep}`)) {
      return { status: 'root-group-rejected' };
    }
    const files = countMdFilesInDir(dirReal);
    fs.rmSync(dirReal, { recursive: true, force: true });
    return { status: 'deleted', dir, files };
  } catch (err) {
    return { status: 'io-error', dir, error: (err as Error).message };
  }
}

/** 统计目录下 .md 数量（预览用；失败返回 0，不影响删除） */
export function countMdFilesInDir(dir: string): number {
  let n = 0;
  const walk = (d: string): void => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.name.endsWith('.md')) n++;
    }
  };
  walk(dir);
  return n;
}

// ─── 历史补齐（backfill） ──────────────────────────────

export interface WikiBackfillResult {
  ok: boolean;
  action: 'wiki-backfill';
  scope: string;
  error?: string;
  /** 事件包导出失败时的非致命告警：文档补齐已完成，结果仍为 ok */
  eventExportWarning?: string;
  /** 实际写回的目标目录（成功时） */
  targetDir?: string;
  /** existed：已存在而跳过的文件数（缺省幂等模式；--force 时为 0）；failed：写盘/路径失败数 */
  stats: { total: number; written: number; skipped: number; empty: number; existed: number; failed?: number };
  skipped: Array<{ groupPath: string; relation: string; reason: string }>;
}

/** 读取 group 的 local KB index.json（relation → 内容映射） */
function readLocalKbIndex(scope: string, groupPath: string): Record<string, unknown> | null {
  const indexPath = getLocalKbDir(scope, groupPath);
  if (!fs.existsSync(indexPath)) return null;
  try {
    return JSON.parse(fs.readFileSync(indexPath, 'utf-8')) as Record<string, unknown>;
  } catch {
    return null;
  }
}

/**
 * 历史补齐：将 KB 中已有 Relations 全量写回 Wiki。
 *
 * 背景：writeBackToWiki 是事件驱动的（sync_relation 写入时逐条写回），
 * 开启 wikiSync 后不会自动补齐此前导入/写入的历史关系——本函数遍历
 * relations-cache 全部 group（平铺完整路径键），从 local KB 取每条
 * relation 的内容，逐条复用 writeBackToWiki 落盘。
 *
 * 幂等语义：缺省跳过已存在文件（只补缺、不刷新——不重写用户文件，避免
 * 覆盖手工维护的内容）；opts.force=true 时全量覆盖写（以 KB 正文覆盖目标文件）。
 *
 * 前置（fail-loud）：
 *   - wikiSync.enabled 显式 false → 拒绝（与单条写回同一门禁）
 *   - 无可用 wiki 目标目录（source 块与 wikiSync 均未配置）→ 拒绝
 */
export function backfillWiki(scope: string, opts: { documentsOnly?: boolean; force?: boolean; onProgress?: (done: number, total: number) => void } = {}): WikiBackfillResult {
  const stats: WikiBackfillResult['stats'] = { total: 0, written: 0, skipped: 0, empty: 0, existed: 0, failed: 0 };
  let done = 0;
  const bump = (): void => {
    done++;
    if (opts.onProgress && (done % 20 === 0 || done === stats.total)) opts.onProgress(done, stats.total);
  };
  const skipped: WikiBackfillResult['skipped'] = [];

  // 门禁与目标目录 fail-fast（与 writeBackToWiki 同语义，提前给出整体错误而非逐条 reason）
  if (getScopeWikiSync(loadConfig(), scope)?.enabled === false) {
    return {
      ok: false, action: 'wiki-backfill', scope,
      error: 'wikiSync.enabled=false 已禁用 wiki 写回，如需补齐请先开启（enabled: true）',
      stats, skipped,
    };
  }
  const root = resolveWikiRootDir(scope);
  const targetDir = root.dir;
  if (!targetDir) {
    return {
      ok: false, action: 'wiki-backfill', scope,
      error: `${noWikiRootReason(root)}，请先配置 wikiSync.sourceDir 或执行一次目录导入`,
      stats, skipped,
    };
  }

  // 批次 2（W8）：全量读双轨（backfill 天然全量；本函数只读 relations 不写元数据）
  const all = (() => {
    try {
      return readAllGroupCaches(scope);
    } catch (err) {
      return err as Error;
    }
  })();
  if (all instanceof Error) {
    return { ok: false, action: 'wiki-backfill', scope, error: `relations 元数据解析失败：${(all as Error).message}`, stats, skipped };
  }
  // 批次 2 审查 P2：判定必须布局感知，否则「已迁移但 0 组」的空 scope 会被误判为未初始化
  // （命令从"幂等成功、0 补齐"变成失败，且文案指向已不存在的旧文件）。
  if (all.size === 0 && !hasShardedLayout(scope) && !fs.existsSync(getRelationsCachePath(scope))) {
    return {
      ok: false, action: 'wiki-backfill', scope,
      error: `relations 元数据不存在（${getRelationsManifestPath(scope)} / ${getRelationsCachePath(scope)}）：scope 尚无数据可补齐`,
      stats, skipped,
    };
  }

  for (const [groupPath, groupData] of all) {
    const relations = groupData?.hot_relations ?? [];
    if (relations.length === 0) continue;
    const localKb = readLocalKbIndex(scope, groupPath);

    for (const rel of relations) {
      stats.total++;
      const relationName = rel.text;

      // 与 writeBackToWiki 同一安全判定：脏数据含路径分隔符时跳过（防路径穿越）
      if (isUnsafeRelationName(relationName)) {
        stats.skipped++;
        stats.failed = (stats.failed ?? 0) + 1;
        skipped.push({ groupPath, relation: relationName, reason: 'relation 含非法路径字符' });
        bump();
        continue;
      }

      const raw = localKb?.[relationName];
      const moduleInfo = typeof raw === 'string'
        ? raw
        : ((raw as { moduleInfo?: string; content?: string } | null)?.moduleInfo
          ?? (raw as { content?: string } | null)?.content
          ?? null);
      if (!moduleInfo) {
        stats.empty++;
        skipped.push({ groupPath, relation: relationName, reason: 'local KB 无内容（可能仅向量层写入）' });
        bump();
        continue;
      }

      // 幂等（Q1）：缺省跳过已存在文件——只补缺不覆盖，避免重写用户手工维护的内容。
      // ★ REQ-20261204-001 · S-01 接入点 3：路径必须走 resolveWikiDocPath。
      //   此前这里用 `groupPath` 原值拼 `<targetDir>/<groupPath>/x.md`，而写回侧
      //   走 groupToRelDir 把 `__root__` 归零 → 根组文件实际在 wiki 根、预检却在
      //   `<wiki>/__root__/` 找，必然判"不存在"→ 每次都当新文件重写一遍。
      if (!opts.force) {
        const destPath = resolveWikiDocPath(scope, groupPath, relationName).file;
        if (destPath && fs.existsSync(destPath)) {
          stats.existed++;
          bump();
          continue;
        }
      }

      const r = writeBackToWikiInner(scope, groupPath, relationName, moduleInfo, false);
      if (r.synced) {
        stats.written++;
      } else {
        stats.skipped++;
        stats.failed = (stats.failed ?? 0) + 1;
        skipped.push({ groupPath, relation: relationName, reason: r.reason ?? '写回失败' });
      }
      bump();
    }
  }

  // 单篇编辑触发的自动补齐不导出整库的事件历史。
  let eventExportWarning: string | undefined;
  if (!opts.documentsOnly) {
    try { writeEventMarker(scope, targetDir); }
    catch (err) {
      // 文档补齐已经完成：事件包失败只记告警（保留 targetDir 便于定位），不把整次补齐判成失败。
      eventExportWarning = '事件导出失败：' + (err as Error).message;
    }
  }
  return {
    ok: true,
    action: 'wiki-backfill',
    scope,
    targetDir,
    stats,
    skipped,
    ...(eventExportWarning ? { eventExportWarning } : {}),
  };
}
