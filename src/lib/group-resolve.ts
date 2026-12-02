/**
 * Group 路径解析公共模块
 *
 * 提供 Group 路径自动补全、树遍历等能力，供 query-group / get-module-info / sync-relation 等命令复用。
 */

import type { GroupIndex } from './scope.js';
import { matchPathOne } from './path-match.js';

// ─── 类型定义 ───

export interface ResolveResult {
  /** 解析后的实际 Group 路径（可能经过补全） */
  resolvedPath: string;
  /** 补全提示信息（空字符串表示直接匹配，无需提示） */
  hint: string;
  /** 是否匹配成功（路径存在，即使无 Relations 也算成功） */
  matched: boolean;
  /** 当有多个候选时的候选列表 */
  candidates?: string[];
  /** 是否来自向量近似匹配 */
  fuzzyMatched?: boolean;
  /** 向量匹配分数 */
  fuzzyScore?: number;
}

// ─── 树遍历工具函数 ───

/**
 * 检查路径是否在 group-index 树中存在
 */
export function pathExistsInTree(
  groups: Record<string, Record<string, unknown>>,
  groupPath: string
): boolean {
  const segments = groupPath.split('/').filter(Boolean);
  if (segments.length === 0) return false;

  let current: unknown = groups[segments[0]];
  if (current === undefined) return false;

  for (let i = 1; i < segments.length; i++) {
    if (typeof current !== 'object' || current === null) return false;
    current = (current as Record<string, unknown>)[segments[i]];
    if (current === undefined) return false;
  }
  return true;
}

/**
 * 在 group-index 树中找到路径的最长存在前缀
 * @returns 最长存在的路径段，如 "BK-Monitor-Wiki/告警系统设计"；若第一段就不存在返回 null
 */
export function findLongestExistingPrefix(
  groups: Record<string, Record<string, unknown>>,
  groupPath: string
): string | null {
  const segments = groupPath.split('/').filter(Boolean);
  if (segments.length === 0) return null;

  if (groups[segments[0]] === undefined) return null;

  let lastValidPath = segments[0];
  let current: unknown = groups[segments[0]];

  for (let i = 1; i < segments.length; i++) {
    if (typeof current !== 'object' || current === null) break;
    if ((current as Record<string, unknown>)[segments[i]] === undefined) break;
    lastValidPath = `${lastValidPath}/${segments[i]}`;
    current = (current as Record<string, unknown>)[segments[i]];
  }

  return lastValidPath;
}

/**
 * 获取树中某节点下的直接子节点名列表
 */
export function getDirectChildren(
  groups: Record<string, Record<string, unknown>>,
  groupPath: string
): string[] {
  const segments = groupPath.split('/').filter(Boolean);
  let current: unknown = groups;

  for (const seg of segments) {
    if (typeof current !== 'object' || current === null) return [];
    current = (current as Record<string, unknown>)[seg];
    if (current === undefined) return [];
  }

  if (typeof current !== 'object' || current === null) return [];
  return Object.keys(current as Record<string, unknown>);
}

// ─── Group 路径自动补全 ───

/**
 * 解析 Group 路径：直接匹配失败时，自动尝试在顶层 Group 下补全路径
 *
 * 匹配策略（四层查找 + 本地模糊兜底）：
 * 1. 直接匹配：groupsData 精确匹配 或 group-index 树精确匹配
 * 2. 整段补全：拼接顶层 Group 前缀后匹配
 *    - 唯一命中 → 自动补全
 *    - 多个命中 → 提示候选列表
 * 3. 部分匹配：找到最长存在前缀，记录提示但不立即返回
 * 4. 本地模糊兜底：二元组匹配（`path-match.ts`，纯内存、零 embedding）
 *    - 分数 ≥ 0.5 → 返回近似匹配结果
 *    - 未匹配 → 回退到部分匹配提示（**不再硬给 top-1**）
 * 5. 完全无匹配 → 提示可用顶层 Group
 *
 * @param userInput 用户输入的 Group 路径
 * @param groupIndex group-index.json 数据
 * @param groupsData relations-cache 中的 groups 数据（用于直接匹配有 Relation 数据的 Group）
 * @param scope 可选，传入 scope 以启用本地模糊匹配（不传则跳过第 4 步）
 */
export async function resolveGroupPath(
  userInput: string,
  groupIndex: GroupIndex,
  groupsData: Record<string, unknown>,
  scope?: string
): Promise<ResolveResult> {
  // 1. 直接匹配 groupsData
  if (groupsData[userInput]) {
    return { resolvedPath: userInput, hint: '', matched: true };
  }

  // 2. 在 group-index 树中直接查找（路径完整但 relations-cache 无数据的情况）
  if (pathExistsInTree(groupIndex.groups, userInput)) {
    return { resolvedPath: userInput, hint: '', matched: true };
  }

  // 3. 尝试在每个顶层 Group 下整段补全
  const topGroups = Object.keys(groupIndex.groups);
  const candidates: string[] = [];

  for (const top of topGroups) {
    const candidate = `${top}/${userInput}`;
    if (groupsData[candidate] || pathExistsInTree(groupIndex.groups, candidate)) {
      candidates.push(candidate);
    }
  }

  // 4. 唯一命中 → 自动补全
  if (candidates.length === 1) {
    return {
      resolvedPath: candidates[0],
      hint: `💡 路径已自动补全："${userInput}" → "${candidates[0]}"`,
      matched: true,
    };
  }

  // 5. 多个命中 → 提示候选
  if (candidates.length > 1) {
    return {
      resolvedPath: userInput,
      hint: `⚠️ 路径 "${userInput}" 匹配到多个顶层 Group 下的节点，请指定完整路径：\n${candidates.map((c) => `  - ${c}`).join('\n')}`,
      matched: false,
      candidates,
    };
  }

  // 6. 整段补全失败 → 尝试部分匹配，收集提示信息（不立即返回，留给向量兜底一次机会）
  //
  // ★ 只有「在某个顶层组下真的匹配到 top 之外的前缀」才是有效线索：`top` 本身必然
  //   存在于树中，故 longestPrefix 至少等于 top；若把 longestPrefix === top 也当成命中，
  //   任何未匹配的路径都会得到一句「补全为 <第一个顶层组>/<输入>」——凭空捏造一个
  //   挂在别人下面的落点（2026-10-27 实测：全新分组被说成补全到某个无关顶层组）。
  //   多个顶层组都有前缀时取最长的一个，不再 break 后直接用第一个。
  let partialMatchHint: string | null = null;
  let bestPrefix = '';

  for (const top of topGroups) {
    const fullCandidate = `${top}/${userInput}`;
    const longestPrefix = findLongestExistingPrefix(groupIndex.groups, fullCandidate);

    if (!longestPrefix || longestPrefix === top || longestPrefix === fullCandidate) continue;
    if (longestPrefix.length <= bestPrefix.length) continue;

    const failedPart = fullCandidate.slice(longestPrefix.length + 1);
    const children = getDirectChildren(groupIndex.groups, longestPrefix);
    const childHint = children.length > 0
      ? `"${longestPrefix}" 下的子节点：${children.join(', ')}`
      : `"${longestPrefix}" 下无子节点`;

    bestPrefix = longestPrefix;
    partialMatchHint = `⚠️ 路径 "${userInput}" 未匹配到任何 Group；相近的是 "${longestPrefix}"，但它下面没有 "${failedPart}"。\n${childHint}`;
  }

  // 7. 本地路径模糊匹配（仅当 scope 提供时启用）
  //
  // 原实现走 `searchPath(userInput,'ki-path',scope)`：向量检索 + embedding 请求，
  // 阈值 0 表示"永远接受 top-1"，再由下方做存在性校验——但校验只问"路径存在吗"，
  // 不问"像不像"，于是任何输入都会得到一个看似合理的答案（实测 `完全不存在的分组XYZ`
  // 返回 `系统配置与异常`，score 0.02）。
  //
  // 改为本地二元组匹配后，`matchPathOne` 在分数低于 0.5 时返回 null，
  // 未匹配就走第 8/9 步给提示——这既省掉一次 embedding 网络请求（93–156ms → 0.09ms），
  // 也修掉了"凭空编造答案"这个质量门失效问题。
  if (scope) {
    const localMatch = matchPathOne(userInput, scope);
    if (localMatch) {
      const candidatePath = localMatch.path;
      // 二次校验：本地索引来自 group-index 树，仍防御性确认它真的可达
      if (pathExistsInTree(groupIndex.groups, candidatePath) || groupsData[candidatePath]) {
        return {
          resolvedPath: candidatePath,
          hint: `💡 近似匹配："${userInput}" → "${candidatePath}"（score: ${localMatch.score.toFixed(2)}）`,
          matched: true,
          fuzzyMatched: true,
          fuzzyScore: localMatch.score,
        };
      }
      // 索引与调用方数据不同步时（树被改写但缓存未失效），跳过这条候选
    }
  }

  // 8. 向量兜底也失败 → 使用部分匹配的提示（如有）
  if (partialMatchHint) {
    return {
      resolvedPath: userInput,
      hint: partialMatchHint,
      matched: false,
    };
  }

  // 9. 完全无匹配 → 提示可用顶层 Group
  const topGroupHint = topGroups.length > 0
    ? `可用的顶层 Group：${topGroups.join(', ')}`
    : '该 scope 下暂无 Group';
  return {
    resolvedPath: userInput,
    hint: `⚠️ 路径 "${userInput}" 未匹配到任何 Group。${topGroupHint}`,
    matched: false,
  };
}

// ─── 文本构造（原 path-vectorize.ts 的纯函数部分，随辅助向量删除保留） ───

/**
 * 构建组路径的检索文本：整条路径用空格分隔。
 *
 * 原用于 `ki-path` 向量的 content；该向量已取消（FIX-4），但这段文本仍被
 * 文档 / 错误信息 / 旧数据兼容逻辑复用，故保留为纯函数。
 */
export function buildGroupPathContent(groupPath: string): string {
  return groupPath.split('/').filter(Boolean).join(' ');
}

/**
 * 构建关系名的检索文本。
 *
 * 历史上这里会拼 Group 信息；`ki-relation` 向量的 content 只存 relation 名本身，
 * 故目前是恒等函数。保留函数名是为了让调用方语义清晰（"取用于检索的关系文本"）。
 */
export function buildRelationContent(relationText: string, _groupPath?: string): string {
  return relationText;
}
