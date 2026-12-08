/**
 * doc-disposition.ts —— 通用「文档处置计划」的形状与指纹（REQ-20261208-001 · S-03）
 *
 * ═══ 为什么不复用既有三套 ═══
 * 导入清理（`import-prune.ts`，`items:[group,relation][]`）、数据源同步（`lastSync.pendingDelete`，
 * 带 stale/blocked/overLimit）、事件删除（`planEventDeletion`，members/refs + retain/trash/unlink）
 * 是三套不同形状。给「任意 scope 的任意文档」做确认删除，必须有一个带 **scope** 的通用项：
 * 前两套都隐含单 scope，直接拿来会删错库。
 *
 * ═══ token 的职责 ═══
 * 候选是**算出来的**：从 AI 提议到用户点确认之间，文档可能被改（正文变了，旧理由不再成立）。
 * token 把「这一批候选 + 它们当时的正文指纹」钉在一起；确认时重算，不一致就让前端刷新。
 * 只比 group/name 不够 —— 同名文档被整篇改写是常见情况，必须把 `contentHash` 纳入。
 *
 * ═══ 本文件只做纯逻辑 ═══
 * 读盘（文档是否存在 / 数据源标记 / 跨事件引用）与执行（回收站）在 S-03 的服务层，
 * 这里保持纯函数，便于单测直接钉指纹口径。
 */

import crypto from 'node:crypto';

/** 目前只有「删除」；保留联合类型是为了下一批（归档/改绑）不必改契约 */
export type DispositionAction = 'delete';

export interface DocDispositionItem {
  /** 物理库名（**必须**参与指纹：同名文档可能存在于多个库） */
  scope: string;
  group: string;
  name: string;
  action: DispositionAction;
  /** 逐篇理由（展示给用户确认用） */
  reason: string;
  /** 正文指纹：group cache 的 relation 摘要 / revision；确认时重算比对 */
  contentHash: string;
  /** 本次 run 是否真的读过该文档正文（工具调用轨迹回填） */
  readByRun: boolean;
  /** 有效档位（只用于展示/校验，不作为删除依据） */
  visibility: 'full' | 'hidden';
  /** 数据源文档（`isImported`）：永远不删 */
  isImported: boolean;
  /** 被其他事件引用：只解绑，不进入删除计划（D8） */
  referencedByOtherEvent: boolean;
  /** 非 ki 写回的 wiki 原稿（无 ki frontmatter）→ 确认关闭时也强制确认 */
  isHandWrittenWiki?: boolean;
}

export interface DocDispositionPlan {
  eventId: string;
  /** 计划指纹（见 {@link computeDispositionToken}） */
  token: string;
  computedAt: number;
  items: DocDispositionItem[];
  warnings: string[];
  /** 全局删除确认开关；`true` 时全部进待确认，AI 不直接删 */
  confirmRequired: boolean;
}

/**
 * 单次自动删除的安全上限（篇）。
 *
 * **不是成本预算**：AI 误判「这一整组都过时」时，一次性清空几十篇的代价远高于多问一次。
 * 超过即整批转待确认（不做「前 20 篇自动删、剩下确认」——那会制造两套口径）。
 */
export const AUTO_DELETE_MAX_ITEMS = 20;

/** 排序用的稳定键：同一篇文档在任意输入顺序下指纹一致 */
function tokenRow(item: Pick<DocDispositionItem, 'scope' | 'group' | 'name' | 'contentHash'>): string {
  return [item.scope, item.group, item.name, item.contentHash].join('\u0000');
}

/**
 * 计划指纹：对 `scope\0group\0name\0contentHash` **排序后**取 sha256 前 16 位。
 *
 * 与 `computePruneToken` 同风格，但形状不同 —— 后者只有 group/relation，
 * 跨库同名会得到同一个指纹（删错库也「校验通过」）。
 *
 * 排序保证「顺序变化不算漂移」；任何一项内容变化（含正文 hash）都会让指纹改变。
 */
export function computeDispositionToken(
  items: readonly Pick<DocDispositionItem, 'scope' | 'group' | 'name' | 'contentHash'>[],
): string {
  const rows = items.map(tokenRow).sort();
  return crypto.createHash('sha256').update(rows.join('\n')).digest('hex').slice(0, 16);
}

/** 确认时比对：指纹不同即「候选已漂移」，前端应刷新而不是按旧理由删 */
export function dispositionsMatchToken(
  items: readonly Pick<DocDispositionItem, 'scope' | 'group' | 'name' | 'contentHash'>[],
  token: string,
): boolean {
  return computeDispositionToken(items) === token;
}

/** 同一篇文档在计划内的唯一键（日志 / 去重 / 勾选集合都用它） */
export function dispositionItemKey(item: Pick<DocDispositionItem, 'scope' | 'group' | 'name'>): string {
  return [item.scope, item.group, item.name].join('\u0000');
}

/** 按库汇总（卡片分组展示 + 「会删哪个库」的显式提示） */
export function summarizeDispositions(items: readonly DocDispositionItem[]): {
  total: number;
  byScope: Array<{ scope: string; count: number }>;
} {
  const counts = new Map<string, number>();
  for (const item of items) counts.set(item.scope, (counts.get(item.scope) ?? 0) + 1);
  return {
    total: items.length,
    byScope: [...counts.entries()]
      .map(([scope, count]) => ({ scope, count }))
      .sort((a, b) => (a.scope < b.scope ? -1 : a.scope > b.scope ? 1 : 0)),
  };
}
