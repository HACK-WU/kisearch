/**
 * pendingDeleteModel.ts —— AI 沉淀「待确认删除」的视图模型（REQ-20261208-001 · S-03）
 *
 * 只做两件纯逻辑：把扁平候选装成目录树、算勾选键。
 *
 * 树按 **scope → group → 文档** 三级：数据源待删候选天然单库，所以那套树只有两级；
 * 沉淀的候选可能跨库（事件库 + `{原库}-wiki`），少一层 scope 会让两个库的同名 group
 * 合并成一个目录 —— 用户看不出「这一勾会删两个库」。
 */
import type { DataSourcePendingTreeNode } from './dataSourceDetailModel';

/** 卡片侧的精简候选（后端 `SinkChange` 的子集 + 展示标记） */
export interface PendingDeleteItemView {
  scope: string;
  group: string;
  name: string;
  reason: string;
  /** 数据源文档：只读，不允许勾选 */
  readOnly?: boolean;
  /** 被其他事件引用：只解绑不删（D8）；正常不会出现在候选里，作为兜底展示 */
  referencedOnly?: boolean;
  /** wiki 源文件与知识库正文不一致（可能被手改）：仅标注，仍需人工确认 */
  handEdited?: boolean;
}

function countFiles(node: DataSourcePendingTreeNode): number {
  if (node.kind === 'file') return 1;
  return node.children.reduce((sum, child) => sum + countFiles(child), 0);
}

/**
 * 组装目录树。空候选返回空数组（调用方据此渲染空态）。
 *
 * 节点 `path` 用作折叠态的键，必须全局唯一 ⇒ 一律带 scope 前缀。
 */
export function buildPendingDeleteTree(items: readonly PendingDeleteItemView[]): DataSourcePendingTreeNode[] {
  const byScope = new Map<string, Map<string, PendingDeleteItemView[]>>();
  for (const item of items) {
    const groups = byScope.get(item.scope) ?? new Map<string, PendingDeleteItemView[]>();
    const list = groups.get(item.group) ?? [];
    list.push(item);
    groups.set(item.group, list);
    byScope.set(item.scope, groups);
  }

  const roots: DataSourcePendingTreeNode[] = [];
  for (const [scope, groups] of [...byScope.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
    const groupNodes: DataSourcePendingTreeNode[] = [];
    for (const [group, list] of [...groups.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
      const fileNodes: DataSourcePendingTreeNode[] = list
        .slice()
        .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
        .map((item) => ({
          kind: 'file' as const,
          name: item.name,
          path: `${scope}/${group}/${item.name}`,
          children: [],
          direct: 0,
          total: 1,
          item: { scope: item.scope, group: item.group, relation: item.name },
        }));
      groupNodes.push({
        kind: 'dir',
        name: group,
        path: `${scope}/${group}`,
        children: fileNodes,
        direct: fileNodes.length,
        total: fileNodes.length,
      });
    }
    const scopeNode: DataSourcePendingTreeNode = {
      kind: 'dir',
      name: scope,
      path: scope,
      children: groupNodes,
      direct: 0,
      total: 0,
    };
    scopeNode.total = countFiles(scopeNode);
    roots.push(scopeNode);
  }
  return roots;
}

/** 勾选键：与 `ReadOnlyPathTree.pathTreeDocKey` 同口径（scope + group + name） */
export function pendingDeleteKey(item: Pick<PendingDeleteItemView, 'scope' | 'group' | 'name'>): string {
  return `${item.scope}\u0000${item.group}\u0000${item.name}`;
}

/** 可勾选候选（数据源只读 / 仅解绑的不可选） */
export function selectablePendingItems(items: readonly PendingDeleteItemView[]): PendingDeleteItemView[] {
  return items.filter((item) => item.readOnly !== true && item.referencedOnly !== true);
}
