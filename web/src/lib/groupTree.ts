/**
 * groupTree.ts —— 浏览/选择场景共用的 Group 树构建与展开态操作
 *
 * 数据源：/api/doc/list 的 groups（完整 Group 路径 + 本组文档数，不受 docs 分页截断影响）。
 * 约定：
 * - 节点 open（展开态）保存在节点上；所有操作都是纯函数，返回新树而不改写入参。
 * - 未命中任何变更时返回**原数组引用**，便于 React 直接跳过重渲染。
 */

import type { DocGroup, HeatLevel } from '@/api/httpApi';
// 根散文件的落点键与展示名：唯一定义在零依赖模块里（`chat/format.ts` 走 jiti 时也能复用）
export { ROOT_GROUP_KEY, ROOT_GROUP_LABEL, ROOT_GROUP_FIELD_LABEL, groupDisplayName, groupPathSegment, isRootGroup } from './rootGroup';
import { isRootGroup } from './rootGroup';

/**
 * 把 groups 列表拆成「根组」与「普通组」。
 *
 * 根组不进入目录树（`buildGroupTree` 也会跳过它，双保险：任何调用方只过滤一处都不会把
 * `根` 渲染成一个名叫「__root__」的文件夹）。
 */
export function splitRootGroup(groups: DocGroup[]): { rootCount: number; rest: DocGroup[] } {
  let rootCount = 0;
  const rest: DocGroup[] = [];
  for (const group of groups) {
    if (isRootGroup(group.name)) rootCount += group.count;
    else rest.push(group);
  }
  return { rootCount, rest };
}

export interface GroupTreeNode {
  name: string;
  path: string;
  /** 仅此 Group 的文档数，不含子 Group。 */
  count: number;
  /** 冷热档位（分组级；旧 daemon 不下发 / 合成父节点缺省 = 无调用，不染色） */
  heat?: HeatLevel;
  children: GroupTreeNode[];
  open: boolean;
}

/** 从 groups 列表（完整 group 路径 + count）构建递归树（内含隐含父节点，唯一纯目录根上提一层） */
export function buildGroupTree(groups: DocGroup[]): GroupTreeNode[] {
  const roots: GroupTreeNode[] = [];
  const map = new Map<string, GroupTreeNode>();
  const getNode = (path: string): GroupTreeNode => {
    let node = map.get(path);
    if (!node) {
      node = { name: path.split('/').pop() || path, path, count: 0, children: [], open: false };
      map.set(path, node);
    }
    return node;
  };

  for (const group of groups) {
    // 根散文件不是目录：跳过后由调用方裸挂在树顶（见 splitRootGroup）
    if (isRootGroup(group.name)) continue;
    const segments = group.name.split('/').filter(Boolean);
    let parent: GroupTreeNode | null = null;
    for (let i = 0; i < segments.length; i++) {
      const node = getNode(segments.slice(0, i + 1).join('/'));
      if (parent) {
        if (!parent.children.some((child) => child.path === node.path)) parent.children.push(node);
      } else if (!roots.some((root) => root.path === node.path)) {
        roots.push(node);
      }
      parent = node;
    }
    if (parent) {
      parent.count = group.count;
      parent.heat = group.heat;
    }
  }

  // 只有纯目录节点才能上提；有自身文档的根 Group 必须留在树中供选择。
  if (roots.length === 1 && roots[0].count === 0 && roots[0].children.length > 0) return roots[0].children;
  return roots;
}

/** 优先展示第一个有自身文档的 Group，返回其路径（全树都没有自身文档时返回空串） */
export function firstGroupWithDocuments(nodes: GroupTreeNode[]): string {
  for (const node of nodes) {
    if (node.count > 0) return node.path;
    const child = firstGroupWithDocuments(node.children);
    if (child) return child;
  }
  return '';
}

/** 浏览场景中，有自身文档的父 Group 与叶子 Group 都可选；写入场景仍允许任意父 Group。 */
export function isGroupSelectable(node: GroupTreeNode, allowParentPick = false): boolean {
  return allowParentPick || node.count > 0 || node.children.length === 0;
}

/** 子树文档总数（本组 + 各子组） */
export function countDocs(node: GroupTreeNode): number {
  return node.count + node.children.reduce((sum, child) => sum + countDocs(child), 0);
}

/** 按完整路径查找节点（未找到返回 null） */
export function findGroupNode(nodes: GroupTreeNode[], path: string): GroupTreeNode | null {
  for (const node of nodes) {
    if (node.path === path) return node;
    const found = findGroupNode(node.children, path);
    if (found) return found;
  }
  return null;
}

/** 默认展开一级，子级折叠（新树） */
export function withDefaultOpen(nodes: GroupTreeNode[], depth = 0): GroupTreeNode[] {
  return nodes.map((node) => ({
    ...node,
    open: depth === 0,
    children: withDefaultOpen(node.children, depth + 1),
  }));
}

/**
 * 自底向上重写树：mapper 收到（原节点，可能已更新的子节点），返回 null 表示该节点无需变更。
 * 任一层都没有变更时逐层返回原引用，调用方可用引用比较跳过渲染。
 */
function rewriteTree(
  nodes: GroupTreeNode[],
  mapper: (node: GroupTreeNode, children: GroupTreeNode[]) => GroupTreeNode | null,
): GroupTreeNode[] {
  let changed = false;
  const next = nodes.map((node) => {
    const children = node.children.length > 0 ? rewriteTree(node.children, mapper) : node.children;
    const updated = mapper(node, children);
    if (!updated || updated === node) return node;
    changed = true;
    return updated;
  });
  return changed ? next : nodes;
}

/** 切换指定路径的展开态（新树；路径不存在或状态未变时返回原引用） */
export function toggleNodeOpen(nodes: GroupTreeNode[], path: string): GroupTreeNode[] {
  return rewriteTree(nodes, (node, children) => {
    if (node.path === path) return { ...node, open: !node.open, children };
    return children === node.children ? null : { ...node, children };
  });
}

/**
 * 全部展开/折叠（新树；状态未变时返回原引用）。
 * 作用于**所有节点**（含只有文档的叶子 Group）：叶子折叠后其文档列表隐藏，
 * 与单目录点击、demo「折叠全部目录」的行为保持一致。
 * 此前跳过叶子节点（`children.length === 0` 直接 return null），
 * 导致树里全是叶子目录时点「折叠全部」毫无反应。
 */
export function withAllOpen(nodes: GroupTreeNode[], open: boolean): GroupTreeNode[] {
  return rewriteTree(nodes, (node, children) => {
    if (node.open === open && children === node.children) return null;
    return { ...node, open, children };
  });
}

/**
 * 展开目标 Group 的祖先链，使其在树中可见（新树）。
 * 只处理严格祖先，不改动目标自身与无关分支；已可见时返回原引用。
 */
export function revealGroupPath(nodes: GroupTreeNode[], path: string): GroupTreeNode[] {
  return rewriteTree(nodes, (node, children) => {
    const isAncestor = node.children.length > 0 && path.startsWith(`${node.path}/`);
    if (!isAncestor) return null;
    if (node.open && children === node.children) return null;
    return { ...node, open: true, children };
  });
}

/**
 * 展开目标 Group 的祖先链**并展开目标自身**（新树），用于「把目录定位到某个组」。
 *
 * 与 `revealGroupPath` 的差别：那个只保证目标**可见**（祖先展开、自身不动），本函数连自身一起展开，
 * 便于一眼看到组内文档。目标不在树中（数据未到 / 链接里的组已不存在）时返回原引用，
 * 调用方可据此判断「还轮不到我处理」。
 */
export function openGroupPath(nodes: GroupTreeNode[], path: string): GroupTreeNode[] {
  const revealed = revealGroupPath(nodes, path);
  const target = findGroupNode(revealed, path);
  return target && !target.open ? toggleNodeOpen(revealed, path) : revealed;
}

/** 收集树中所有「已展开」节点的路径（先根后子，同层保持树序）—— 供目录展开态持久化。 */
export function collectOpenPaths(nodes: GroupTreeNode[]): string[] {
  const paths: string[] = [];
  const walk = (list: GroupTreeNode[]): void => {
    for (const node of list) {
      if (node.open) paths.push(node.path);
      walk(node.children);
    }
  };
  walk(nodes);
  return paths;
}

/**
 * 按路径集合设置展开态（新树）：集合内的节点展开，其余一律折叠。
 * 与其余操作一致——无任何变更时返回原引用，调用方可用引用比较跳过渲染。
 */
export function applyOpenPaths(nodes: GroupTreeNode[], paths: readonly string[]): GroupTreeNode[] {
  const wanted = new Set(paths);
  return rewriteTree(nodes, (node, children) => {
    const open = wanted.has(node.path);
    if (node.open === open && children === node.children) return null;
    return { ...node, open, children };
  });
}
