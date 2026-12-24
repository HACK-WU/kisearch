/**
 * relation-heat.ts —— group / relation 冷热分档的唯一实现。
 *
 * 消费方：
 *   - `query-group.ts`（CLI / MCP `ki_group_list`）：Group 树与 Relations 的
 *     `[新兴热]` / `[热]` / `[常温]` / `[冷]` / `[无调用]` 标签
 *   - `mcp-http-api.ts` `/api/doc/list`：目录树文件夹染色与 `?heat=` 过滤
 *
 * 口径（改这里即同时改两处，禁止另抄一份）：
 *   1. 评分 `calculateScore(useCount, lastUsedTime, now, halfLifeHours)`（scoring.ts）。
 *   2. `score = 0`（无使用记录）→ `unused`（无调用）：**不参与**热/常温/冷分区，也不占席位
 *      （与 scope 侧 `scope-heat.ts` 的「unused 先剔除再分档」同款）。否则相对百分位会把
 *      0 分空组 / 从未被读过的文档标成「热」。
 *   3. 分区沿用 `partitionByScore`（hotPercent / warmPercent / minHotScore / reservedEmerging…）。
 *   4. 新兴判定：
 *      - group：组内近 `recentHours` 使用过的 relation 占比 ≥ `emergingMinRatio` 且 > 0；
 *      - relation / 文档：近 `recentHours` 内被使用过（`lastUsedTime` 非空且未超窗）。
 *   5. 档位优先级：emerging（实际占新兴席位）> hot > warm > cold > unused。
 *      `hot` 数组包含新兴席位（partitionByScore 的 hot = 新兴 + 历史热区）。
 */
import {
  calculateScore,
  normalizePartitionConfig,
  partitionByScore,
  type Relation,
} from './scoring.js';
import {
  DEFAULT_EMERGING_MIN_RATIO,
  type PartitionConfig,
} from './constants.js';

export type HeatLevel = 'emerging' | 'hot' | 'warm' | 'cold' | 'unused';

/** 档位文案（CLI 标签与前端图例共用同一份措辞） */
export const HEAT_LEVEL_TEXT: Record<HeatLevel, string> = {
  emerging: '新兴热',
  hot: '热',
  warm: '常温',
  cold: '冷',
  unused: '无调用',
};

/** 通用分区结果：值为原始条目，集合为 id 归属 */
export interface HeatPartition<T> {
  /** 热区 = 新兴席位 + 历史热区席位（两者预算独立） */
  hot: T[];
  warm: T[];
  cold: T[];
  /** 评分 = 0 的条目（无调用） */
  unused: T[];
  /** 实际占新兴席位的条目（≤ reservedEmerging） */
  emerging: T[];
  /** `emerging` 的 id 集合（判「是否新兴热」必须用本集合，不能用 emergingSet） */
  emergingSeatSet: Set<string>;
  /** 全体新兴候选 id（仅表达「是否新兴」，不代表分区归属） */
  emergingSet: Set<string>;
  hotSet: Set<string>;
  warmSet: Set<string>;
  coldSet: Set<string>;
  unusedSet: Set<string>;
}

export type GroupHeatPartition = HeatPartition<string>;
export type RelationHeatPartition = HeatPartition<Relation>;

/** 与 query-group 历史实现一致：NaN / 非有限数按 0 分处理 */
export function safeScore(score: number | undefined): number {
  return typeof score === 'number' && Number.isFinite(score) ? score : 0;
}

interface ScoredEntry<T> {
  id: string;
  value: T;
  score: number;
  /** 新兴席排序依据（缺省用 score） */
  emergingSort?: number;
}

/**
 * 通用分档：先抽出 0 分（unused），其余交给 `partitionByScore`。
 *
 * 0 分条目必须**先剔除**再算相对百分位，否则 ceil(N × hotPercent) 会把 0 分项也划进热区。
 * 被剔除的条目在 `unused` 里完整保留（分区守恒：hot + warm + cold + unused == entries）。
 */
function partitionEntries<T>(
  entries: ScoredEntry<T>[],
  emergingIds: Set<string>,
  config: PartitionConfig,
): HeatPartition<T> {
  const active = entries.filter((e) => e.score > 0);
  const inactive = entries.filter((e) => !(e.score > 0));

  // ★ 不在冷热分档里做 maxColdCount 截断：截断是「展示层保留多少条」的旋钮，
  //   在分档层做会把被截掉的、实际用过的冷区条目从所有集合中抹掉，被 heatLevelOf 兜底成
  //   unused（误标「无调用」）且破坏 hot+warm+cold+unused 守恒。分档层取全量冷区，
  //   需要截断的消费方（如 query-group 的展示）自行从 cold 数组截取。
  const result = partitionByScore(active, {
    getId: (e) => e.id,
    getScore: (e) => e.score,
    isEmerging: (e) => emergingIds.has(e.id),
    getEmergingSortScore: (e) => e.emergingSort ?? e.score,
  }, { ...config, maxColdCount: null });

  return {
    hot: result.hot.map((e) => e.value),
    warm: result.warm.map((e) => e.value),
    cold: result.cold.map((e) => e.value),
    unused: inactive.map((e) => e.value),
    emerging: result.emerging.map((e) => e.value),
    emergingSeatSet: new Set(result.emerging.map((e) => e.id)),
    emergingSet: result.emergingSet,
    hotSet: new Set(result.hot.map((e) => e.id)),
    warmSet: new Set(result.warm.map((e) => e.id)),
    coldSet: new Set(result.cold.map((e) => e.id)),
    unusedSet: new Set(inactive.map((e) => e.id)),
  };
}

/** 按 id 取档位；不在任何集合里的（输入违约）按无调用处理，避免误标热 */
export function heatLevelOf(
  id: string,
  partition: Pick<
    HeatPartition<unknown>,
    'emergingSeatSet' | 'hotSet' | 'warmSet' | 'coldSet' | 'unusedSet'
  >,
): HeatLevel {
  if (partition.emergingSeatSet.has(id)) return 'emerging';
  if (partition.hotSet.has(id)) return 'hot';
  if (partition.warmSet.has(id)) return 'warm';
  if (partition.unusedSet.has(id)) return 'unused';
  if (partition.coldSet.has(id)) return 'cold';
  return 'unused';
}

/** CLI 标签：`[新兴热]` / `[热]` / `[常温]` / `[冷]` / `[无调用]` */
export function heatLevelLabel(level: HeatLevel): string {
  return `[${HEAT_LEVEL_TEXT[level]}]`;
}

// ─── Group ───

export interface GroupHeatData {
  hot_relations: Relation[];
}

/**
 * Group 聚合评分：取组内 Relation 评分的**均值**（非求和）。
 * 求和会让「条目多但冷」的 Group 仅凭规模压过「条目少但活跃」的 Group。
 * 空 Group 记 0 分（避免 0/0 = NaN 污染排序）。
 */
export function getGroupAggregateScores(
  groups: Record<string, GroupHeatData>,
  now: number,
  halfLifeHours: number,
): Map<string, number> {
  const scores = new Map<string, number>();
  for (const [path, data] of Object.entries(groups)) {
    const relations = data.hot_relations;
    if (relations.length === 0) {
      scores.set(path, 0);
      continue;
    }
    const totalScore = relations.reduce((sum, rel) => {
      return sum + calculateScore(rel.useCount, rel.lastUsedTime, now, halfLifeHours);
    }, 0);
    scores.set(path, Number.isFinite(totalScore) ? totalScore / relations.length : 0);
  }
  return scores;
}

/**
 * Group 分区（路径集合来自 group-index 的完整树，含空组）。
 *
 * 空组 / 0 分组 → `unused`（不占热/常温/冷席位）。
 * 新兴组判定：组内近 `recentHours` 使用过的 relation 占比 ≥ `emergingMinRatio` 且 > 0。
 */
export function partitionGroups(
  allPaths: string[],
  groupScores: Map<string, number>,
  groupsData: Record<string, GroupHeatData>,
  now: number,
  config: PartitionConfig,
): GroupHeatPartition {
  const cfg = normalizePartitionConfig(config);
  const recentThreshold = cfg.recentHours * 60 * 60 * 1000;
  // 兜底：config 可能来自未归一的调用方（缺字段/NaN），不判 Number.isFinite 会让新兴静默全灭
  const minRatio = Number.isFinite(cfg.emergingMinRatio)
    ? cfg.emergingMinRatio!
    : DEFAULT_EMERGING_MIN_RATIO;

  const emergingIds = new Set<string>();
  for (const path of allPaths) {
    const data = groupsData[path];
    if (!data) continue;
    const total = data.hot_relations.length;
    if (total === 0) continue;
    const recentCount = data.hot_relations.filter(
      (r) => r.lastUsedTime !== null && Math.max(0, now - r.lastUsedTime) < recentThreshold,
    ).length;
    // recentCount > 0 前提：阈值配成 0 时语义是「有近期使用即算新兴」，不能退化成 0 >= 0 恒真
    if (recentCount > 0 && recentCount / total >= minRatio) emergingIds.add(path);
  }

  return partitionEntries(
    allPaths.map((p) => ({ id: p, value: p, score: safeScore(groupScores.get(p)) })),
    emergingIds,
    cfg,
  );
}

// ─── Relation ───

/**
 * Relation 分区（组内）。
 *
 * 新兴判定：近 `recentHours` 内被使用过（`lastUsedTime` 非空且未超窗，时间戳 clamp 下界）。
 * 评分 = 0 的条目 → `unused`。
 */
export function partitionRelations(
  relations: Relation[],
  now: number,
  config: PartitionConfig,
): RelationHeatPartition {
  const cfg = normalizePartitionConfig(config);
  const recentThreshold = cfg.recentHours * 60 * 60 * 1000;

  const emergingIds = new Set<string>();
  const entries = relations.map((rel) => {
    const score = calculateScore(rel.useCount, rel.lastUsedTime, now, cfg.halfLifeHours);
    const lastUsedTime =
      typeof rel.lastUsedTime === 'number' && Number.isFinite(rel.lastUsedTime)
        ? rel.lastUsedTime
        : null;
    if (lastUsedTime !== null && Math.max(0, now - lastUsedTime) < recentThreshold) {
      emergingIds.add(rel.id);
    }
    return {
      id: rel.id,
      // 与原实现一致：回写新 score，格式化输出用得到
      value: { ...rel, score },
      score,
      emergingSort: lastUsedTime ?? 0,
    };
  });

  return partitionEntries(entries, emergingIds, cfg);
}

// ─── 文档列表（/api/doc/list）───

export interface DocUseStat {
  useCount: number;
  lastUsedTime: number | null;
}

/**
 * 给文档列表计算**文档级**与**分组级**冷热（`/api/doc/list` 用）。
 *
 * 输入是「这篇文档的原始使用记录」而不是缓存好的档位 —— 热度的 `calculateScore` 与
 * 新兴判定随时间衰减，缓存档位会让一个几小时前刚用过的组永久停在「热」。
 * 调用方应每次都按当前 `now` 现算（O(n) 纯算术，不读盘）。
 *
 * 口径与 `query-group` 一致，唯一差异：这里按**列表实际展示的可见集合**计算
 * （`/api/doc/list` 默认只排除人工屏蔽的 blocked 文档），因此同一份数据上，
 * 含被屏蔽文档的分组其均值/占比可能与 CLI 输出略有偏差 —— 目的是让页面上的
 * 染色、计数与 `?heat=` 过滤三者自洽。
 *
 * @returns groupHeat：group 路径 → 档位；docHeat：`group\0name` → 档位
 */
export function computeDocListHeats(
  docs: ReadonlyArray<{ group: string; name: string }>,
  getUsage: (key: string) => DocUseStat | undefined,
  now: number,
  config: PartitionConfig,
): { groupHeat: Map<string, HeatLevel>; docHeat: Map<string, HeatLevel> } {
  const cfg = normalizePartitionConfig(config);
  const recentThreshold = cfg.recentHours * 60 * 60 * 1000;
  const minRatio = Number.isFinite(cfg.emergingMinRatio)
    ? cfg.emergingMinRatio!
    : DEFAULT_EMERGING_MIN_RATIO;

  const byGroup = new Map<string, Array<{ key: string; score: number; lastUsedTime: number | null }>>();
  for (const doc of docs) {
    const key = `${doc.group}\u0000${doc.name}`;
    const stat = getUsage(key);
    const useCount = stat?.useCount ?? 0;
    const lastUsedTime =
      typeof stat?.lastUsedTime === 'number' && Number.isFinite(stat.lastUsedTime)
        ? stat.lastUsedTime
        : null;
    const score = calculateScore(useCount, lastUsedTime, now, cfg.halfLifeHours);
    const entry = { key, score, lastUsedTime };
    const list = byGroup.get(doc.group);
    if (list) list.push(entry);
    else byGroup.set(doc.group, [entry]);
  }

  const docHeat = new Map<string, HeatLevel>();
  const groupScores = new Map<string, number>();
  const groupEmergingIds = new Set<string>();

  for (const [group, entries] of byGroup) {
    const recentUsed = (e: { lastUsedTime: number | null }): boolean =>
      e.lastUsedTime !== null && Math.max(0, now - e.lastUsedTime) < recentThreshold;

    // 文档级：relation 口径（近 recentHours 用过即新兴候选）
    const docEmergingIds = new Set<string>();
    for (const e of entries) {
      if (recentUsed(e)) docEmergingIds.add(e.key);
    }
    const docPartition = partitionEntries(
      entries.map((e) => ({
        id: e.key,
        value: e.key,
        score: e.score,
        emergingSort: e.lastUsedTime ?? 0,
      })),
      docEmergingIds,
      cfg,
    );
    for (const e of entries) docHeat.set(e.key, heatLevelOf(e.key, docPartition));

    // 分组级：均值聚合 + 近期活跃占比
    const total = entries.length;
    const sum = entries.reduce((acc, e) => acc + e.score, 0);
    groupScores.set(group, Number.isFinite(sum) && total > 0 ? sum / total : 0);
    const recentCount = entries.filter(recentUsed).length;
    if (recentCount > 0 && recentCount / total >= minRatio) groupEmergingIds.add(group);
  }

  const groupPartition = partitionEntries(
    [...byGroup.keys()].map((group) => ({
      id: group,
      value: group,
      score: safeScore(groupScores.get(group)),
    })),
    groupEmergingIds,
    cfg,
  );
  const groupHeat = new Map<string, HeatLevel>();
  for (const group of byGroup.keys()) groupHeat.set(group, heatLevelOf(group, groupPartition));

  return { groupHeat, docHeat };
}
