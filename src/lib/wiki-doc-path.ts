/**
 * wiki-doc-path.ts — wiki 文档路径的**唯一计算入口**
 *
 * 为什么单独成文件（REQ-20261204-001 · S-01）：
 *   「这篇文档在 wiki 的哪个文件」此前被独立实现了四套判据（写回侧走 `groupToRelDir`、
 *   删除侧走 `group` 原值、移动侧把 `sourcePath` 当相对 wiki 根、编辑侧还要 owner 唯一），
 *   根组 `__root__` 在 5/7 处被拼成 `<wiki>/__root__/x.md` 而实际文件在 `<wiki>/x.md`。
 *   本文件把「路径怎么算」收敛成一处，其余模块只调它，不再各自拼路径。
 *
 * ★ 纯函数：不读文件系统、不抛业务异常。
 *   路径层与 I/O 层分开后，路径规则可以脱离磁盘单测（不需造临时目录），
 *   也让「哪些地方会碰磁盘」收敛为 wiki-sync.ts 的少数几个函数。
 *
 * 路径规则（唯一口径）：
 *   file = <root>/<groupToRelDir(group)>/<relation>.md
 *   其中根组 `__root__` 经 groupToRelDir 归零为 ''，即落在 wiki 根目录下。
 */

import path from 'path';
import { resolveWikiRootDir, isUnsafeRelationName } from './wiki-sync.js';
import { groupToRelDir } from './import-path.js';

/** 路径不可用的原因 */
export type WikiDocPathReason =
  /** 该 scope 未配置 wiki 回写（或 enabled=false） */
  | 'not-configured'
  /** relation 含路径分隔符或 `..`，会破坏目录结构 */
  | 'unsafe-relation';

export type WikiDocPath =
  | {
    root: string;
    /** group 对应的相对目录；根组为 '' */
    relDir: string;
    /** 文档的绝对路径 */
    file: string;
    reason?: undefined;
  }
  | {
    root: null;
    relDir: null;
    file: null;
    reason: WikiDocPathReason;
  };

/**
 * 计算文档在 wiki 目录中的绝对路径——**全部 wiki 文件操作的唯一入口**。
 *
 * @param scope 知识库名
 * @param group Group 路径（可为保留键 `__root__`）
 * @param relation 文档名（不含 .md 后缀）
 *
 * ★ 返回 `root: null` 只代表「未配置 wiki 回写」，**不代表文件不存在**；
 *   文件是否存在由调用方或 I/O 层判断（见 wiki-sync.ts 的 inspect/unlink）。
 */
export function resolveWikiDocPath(
  scope: string,
  group: string,
  relation: string,
): WikiDocPath {
  const root = resolveWikiRootDir(scope).dir;
  if (!root) return { root: null, relDir: null, file: null, reason: 'not-configured' };
  if (isUnsafeRelationName(relation)) {
    return { root: null, relDir: null, file: null, reason: 'unsafe-relation' };
  }
  // 根组归零：`__root__` → ''，文件落在 wiki 根目录，不额外套一层 `__root__/`
  const relDir = groupToRelDir(group);
  const fileName = `${relation}.md`;
  const file = relDir ? path.join(root, relDir, fileName) : path.join(root, fileName);
  return { root, relDir, file };
}

/**
 * 整组删除时的目录路径（组级删除用）。
 *
 * ★ 与 {@link resolveWikiDocPath} 分开返回是因为语义不同：
 *   文档路径是「一个文件」，组路径是「一个目录」，且必须能识别「根组」这种
 *   会把整组指到 wiki 根本身的情况（调用方据此拒绝，见 S-03 R2）。
 */
export type WikiGroupPath =
  | { root: string; relDir: string; dir: string; isRootGroup: false }
  | { root: string; relDir: ''; dir: string; isRootGroup: true }
  | { root: null; relDir: null; dir: null; reason: 'not-configured' };

export function resolveWikiGroupPath(scope: string, group: string): WikiGroupPath {
  const root = resolveWikiRootDir(scope).dir;
  if (!root) return { root: null, relDir: null, dir: null, reason: 'not-configured' };
  const relDir = groupToRelDir(group);
  if (relDir === '') {
    // 根组：dir 就是 wiki 根本身，删它等于清空整个仓库 —— 调用方必须拒绝
    return { root, relDir: '', dir: root, isRootGroup: true };
  }
  return { root, relDir, dir: path.join(root, relDir), isRootGroup: false };
}