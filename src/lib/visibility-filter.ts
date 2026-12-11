/**
 * visibility-filter.ts —— 读面隐藏的共享判据（REQ-20261210-002 · S-02）
 *
 * 「屏蔽 = 不可见」在读取侧有三个消费面：`ki_group_list`（query-group）、
 * `/api/doc/list`（浏览/搜索/选择器）与分类页（治理列表）。三处若各写一套判定，
 * 必然出现「检索搜不到、列表还看得见」的裂缝（历史上 hidden 摘除就吃过这个亏）。
 *
 * 本模块只做**纯过滤**，判据仍走 `visibility-index.collectHiddenRelations`
 * （`visibilityOverride` > 事件阶段 > lifecycle 的唯一出口），不另行判断字段。
 *
 * ⚠️ 性能闸门：`collectHiddenRelations` 会读全部组缓存 + 事件/类型。绝大多数库没有
 *   事件文档、也没有 override，`mayHaveHiddenRelations` 先行短路，避免高频读面
 *   每次都付一遍全量判定成本。
 */

import type { Relation } from './scoring.js';
import { collectHiddenRelations } from './visibility-index.js';
import { readAllGroupCaches } from './group-cache.js';

/** group → relations 的最小形状（query-group / doc list 都满足） */
export interface RelationsGroupData {
  hot_relations: Relation[];
}

/**
 * 是否存在可能需要可见性判定的文档（事件文档或带 override 的文档）。
 *
 * 纯 wiki 且无 override 的库恒为 full —— 直接跳过全量判定。
 */
export function mayHaveHiddenRelations(groups: Record<string, RelationsGroupData>): boolean {
  for (const data of Object.values(groups)) {
    for (const rel of data.hot_relations ?? []) {
      if (rel.visibilityOverride !== undefined || rel.lifecycle === 'event') return true;
    }
  }
  return false;
}

/** 本 scope 的 hidden 文档键集合（`group\u0000relation`）；无候选时返回空集且不扫盘 */
export function hiddenKeysFor(scope: string, groups: Record<string, RelationsGroupData>): Set<string> {
  return mayHaveHiddenRelations(groups) ? collectHiddenRelations(scope) : new Set<string>();
}

/** 显式屏蔽（用户主动拉黑）的键集合；事件阶段导致的 hidden 不在此列 */
export function explicitBlockedKeys(groups: Record<string, RelationsGroupData>): Set<string> {
  const out = new Set<string>();
  for (const [group, data] of Object.entries(groups)) {
    for (const rel of data.hot_relations ?? []) {
      if (rel.blockedAt !== undefined) out.add(`${group}\u0000${rel.text}`);
    }
  }
  return out;
}

/**
 * 过滤掉 hidden 文档，返回新对象（**不修改入参**：调用方拿的是共享缓存）。
 */
export function filterHiddenRelations<T extends RelationsGroupData>(
  scope: string,
  groups: Record<string, T>,
): Record<string, T> {
  const hidden = hiddenKeysFor(scope, groups);
  if (hidden.size === 0) return groups;
  const out: Record<string, T> = {};
  for (const [path, data] of Object.entries(groups)) {
    out[path] = {
      ...data,
      hot_relations: data.hot_relations.filter((r) => !hidden.has(`${path}\u0000${r.text}`)),
    };
  }
  return out;
}

// ─────────────────────────────────────────────────────────────
// 文档列表出口过滤（/api/doc/list）
// ─────────────────────────────────────────────────────────────

function mayFromCaches(caches: Iterable<[string, RelationsGroupData]>): boolean {
  for (const [, data] of caches) {
    for (const rel of data.hot_relations ?? []) {
      if (rel.visibilityOverride !== undefined || rel.lifecycle === 'event') return true;
    }
  }
  return false;
}

/** 缓存 Map 版本的 hidden 键集合（懒判定，同 {@link hiddenKeysFor}） */
export function hiddenKeysFromCaches(
  scope: string,
  caches: Iterable<[string, RelationsGroupData]>,
): Set<string> {
  return mayFromCaches(caches) ? collectHiddenRelations(scope) : new Set<string>();
}

/** 缓存 Map 版本的显式屏蔽键集合 */
export function explicitBlockedKeysFromCaches(
  caches: Iterable<[string, RelationsGroupData]>,
): Set<string> {
  const out = new Set<string>();
  for (const [group, data] of caches) {
    for (const rel of data.hot_relations ?? []) {
      if (rel.blockedAt !== undefined) out.add(`${group}\u0000${rel.text}`);
    }
  }
  return out;
}

/**
 * `/api/doc/list` 的出口过滤。
 *
 *   · `visible`（缺省）：排除所有 hidden —— 屏蔽与事件阶段不可检索一律不出现；
 *   · `blocked`：只返回**显式屏蔽**（`blockedAt`），供分类页「已屏蔽」管理入口；
 *   · `all`：不过滤（内部兼容 / 排查用，不对外暴露为常规视图）。
 */
export function filterVisibleDocList<T extends { group: string; name: string }>(
  scope: string,
  docs: T[],
  visibility: 'all' | 'blocked' | 'visible' = 'visible',
): T[] {
  if (visibility === 'all' || docs.length === 0) return docs;
  const caches = readAllGroupCaches(scope);
  const hidden = hiddenKeysFromCaches(scope, caches);
  if (visibility === 'blocked') {
    const blocked = explicitBlockedKeysFromCaches(caches);
    return docs.filter((d) => {
      const key = `${d.group}\u0000${d.name}`;
      return blocked.has(key) && hidden.has(key);
    });
  }
  return docs.filter((d) => !hidden.has(`${d.group}\u0000${d.name}`));
}
