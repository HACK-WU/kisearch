/**
 * 评分引擎
 * 
 * - calculateScore: 简化使用密度评分
 * - recordUse: 防刷分使用记录
 * - partitionByScore: 泛型冷热分区（供 query-group 等模块复用）
 *
 * 分区不变量：hot + warm + cold 与输入条目守恒。上限截断只改变条目所属分区
 * （热区溢出回流到常温/冷区），不会让条目凭空消失；唯一例外是显式配置
 * maxColdCount 时对冷区末端的截断（冷区是最后一层，无处回流）。
 */

import {
  DEFAULT_PARTITION_CONFIG,
  MIN_RECORD_INTERVAL_MINUTES,
  MAX_USE_COUNT,
  type PartitionConfig,
} from './constants.js';
import type { FtsLocator } from './original-locator.js';

// ─── 类型定义 ───

export interface Relation {
  id: string;
  text: string;
  score: number;
  useCount: number;
  lastUsedTime: number | null;
  isImported: boolean;
  /**
   * 首次进入本库的毫秒时间戳（REQ-20261120-001）。
   *
   * 老数据缺省 = **未知**：读取侧不得兜底成 0 / now，`since` 过滤时一律不命中
   * （宁可少显示，也不能把 208 篇历史文档假装成"刚刚新增"）。
   */
  createdAt?: number;
  /**
   * 正文内容最近一次变更的毫秒时间戳。
   *
   * ★ **元数据变更不刷新**（分类 / 期限 / 可见性 / 事件绑定 / 置顶 / 回收站恢复）：
   *   否则用户点一次治理操作就把文档顶成"最近更新"，噪音压掉真实变更。
   * ★ 覆盖导入但内容未变时**也不刷新**（判据见 `import.ts` 的 `isContentUnchanged`），
   *   否则一次全目录重导会把全库刷成"刚刚更新"，筛选功能直接自废。
   */
  updatedAt?: number;
  /** S-04+ 新增：关联到 memory store 的 ID，用于增量 diff/delete */
  memoryId?: string;
  /** S-04+ 新增：原始文件相对路径（meta.sourceDir 的相对 posix 路径），用于 diff 关联 memoryId */
  sourcePath?: string;
  /** 方案 D（REQ-20260807-001）新增：文件级 relation 的全部 chunk memoryId（多值）；
   *  导入链路使用多值；sync-relation 等旧链路仍用单值 memoryId */
  memoryIds?: string[];
  /** ki_edit_relation 最近一次发布时的内容 chunk 数，用于后续清理旧路径向量。 */
  editChunkCount?: number;
  /** FTS-only Collection 中对应的文档 ID；仅 --no-vector / fulltext 写入链路使用。 */
  ftsIds?: string[];
  /** 新写入的 FTS-only 索引是否覆盖了该文档的全部预期 FTS entries；undefined 表示旧数据。 */
  ftsIndexComplete?: boolean;
  /** FTS ID 到 local KB 原文行范围的定位元数据；历史关系可能缺失。 */
  ftsLocators?: FtsLocator[];
  /** 文档级自定义标签（如 ['api', 'auth']）。持久化到 KB 层，供 rebuild-vector/restore 恢复 tag 向量。
   *  缺省 undefined 或 [] 表示无自定义 tag（仅有默认的 ki-search）。 */
  tags?: string[];
  /**
   * 落点来源留痕（REQ-20261021-001）：`scope-fallback` = 写入时 Group 留空、
   * 由「Group 留空 → 根（`__root__`）」兜底落进来。**缺省即 explicit**（用户显式指定了 Group），
   * 因此显式写入时会删除该字段，避免给绝大多数文档加冗余字段。
   * 该字段只进元数据，**不得**参与向量文本 / docId 计算。
   */
  groupSource?: 'scope-fallback';
  /**
   * 文档分类（REQ-20261113-004 S-01）。缺省 = wiki，**存储层不做缺省填充**，
   * 读取统一走 `lib/lifecycle.ts::resolveLifecycle()`（禁止各处写 `rel.lifecycle ?? 'wiki'`）。
   * 显式改成 wiki 时会**删除**该字段（与"从未设置"等价，避免冗余）。
   */
  lifecycle?: 'wiki' | 'temp' | 'event';
  /** 仅 temp：毫秒时间戳；由 `ttlDays` 换算，不直接暴露给 AI */
  expiresAt?: number;
  /** 仅 event：指向 `EventRecord.id` */
  eventId?: string;
  /**
   * 仅 temp：写入时记录的**原始期限天数**（1~365）。
   * 为什么必须存：仅凭 `expiresAt` 无法反推期限（文档是在过期后才进回收站的，
   * 那一刻 `expiresAt - now <= 0`），恢复续期需要它。见 S-04 §3.4。
   */
  ttlDays?: number;
  /**
   * 文档级可见性指定（REQ-20261207-001）。缺省 = 跟随事件阶段。
   *
   * 取值刻意只有两档：
   *   · 'full'   = 用户选「可检索」
   *   · 'hidden' = 用户选「不可检索」
   * **不含 'fts-only'** —— 那是阶段才有的中间态，用户界面不提供（Q1）。
   *
   * ★ 不变量：允许存在于两类文档 —— ① 事件上下文（事件成员 `lifecycle === 'event'`；
   *   由事件「上传文件」入口产出的参考文档，`lifecycle` 仍是 wiki；② **显式屏蔽的任意文档**
   *   （REQ-20261210-002，此时必带 `blockedAt`）。
   *   退出事件上下文（解绑 / 改分类 / 删除事件 / 移除 createdByEvent 引用）时，仍须清除
   *   **事件来源**的指定；但带 `blockedAt` 的显式屏蔽不受影响 —— 屏蔽是文档级事实，
   *   只有页面上的「解除屏蔽」才能清除，禁止各路径按"孤儿文档"规则顺手删掉本字段。
   * ★ 读取唯一入口：`visibility-index.ts` 的 `resolveVisibility*`，禁止各消费方自行判断。
   */
  visibilityOverride?: 'full' | 'hidden';
  /**
   * 显式屏蔽时间（ms，REQ-20261210-002）。存在即表示这是**用户主动屏蔽**。
   *
   * 用作「屏蔽」与「事件阶段导致的 hidden」「事件成员显式 hidden」的区分判据：
   * 后两者没有本字段，分类页「已屏蔽」只收录本字段存在的文档。
   */
  blockedAt?: number;
  /** 屏蔽原因（可选；仅 `blockedAt` 存在时有意义，分类页展示用） */
  blockedReason?: string;
  /**
   * 恢复次数（S-04 §3.4）：仅诊断用，不进对外契约。
   * 用途：同一文档反复过期时给「建议改为长期保留」的提示。
   */
  restoreCount?: number;
}

/**
 * 判断 relation 是否可作为完整的 FTS-only 文档展示。
 * 旧版关系没有 ftsIndexComplete，保持兼容：非空 ftsIds 视为已登记索引。
 *
 * 与写路径口径 `relation-edit-live.relationIndexMode` 的差异见那里的注释：混合态
 * （同时有 memoryIds 与完整 FTS 索引）下本函数返回 false（展示为已向量化），
 * 写路径判 'fts'。两侧都非缺陷，改任一侧前先读那处说明。
 */
export function isFtsOnlyIndexedRelation(
  relation: Partial<Pick<Relation, 'memoryId' | 'memoryIds' | 'ftsIds' | 'ftsIndexComplete'>>,
): boolean {
  const vectorized = Array.isArray(relation.memoryIds)
    ? relation.memoryIds.length > 0
    : !!relation.memoryId;
  if (vectorized || (relation.ftsIds?.length ?? 0) === 0) return false;
  return relation.ftsIndexComplete === undefined || relation.ftsIndexComplete === true;
}

// ─── 评分计算 ───

/**
 * 计算评分
 * score = useCount / (1 + hoursSinceLastUse / halfLifeHours)
 *
 * 缓存被外部改坏时 useCount / lastUsedTime 可能是 undefined 或 NaN。这里按「无使用记录」
 * 处理而不是让 NaN 外溢——NaN 会一路污染 Group 聚合分，再被读取侧的兜底吞成 0 分。
 */
export function calculateScore(
  useCount: number,
  lastUsedTime: number | null,
  now: number,
  halfLifeHours: number = 24
): number {
  const count = Number.isFinite(useCount) && useCount > 0 ? useCount : 0;
  if (count === 0) return 0;

  const hoursSinceLastUse =
    typeof lastUsedTime === 'number' && Number.isFinite(lastUsedTime)
      ? (now - lastUsedTime) / (60 * 60 * 1000)
      : 0;

  const halfLife = Number.isFinite(halfLifeHours) && halfLifeHours > 0 ? halfLifeHours : 24;

  return count / (1 + hoursSinceLastUse / halfLife);
}

// ─── 使用记录 ───

/**
 * 记录一次使用（5分钟防刷 + maxUseCount 上限）
 * 返回新对象，不修改输入
 */
export function recordUse(relation: Relation, now: number): Relation {
  // 防刷：与上次使用间隔小于 5 分钟，忽略
  if (
    relation.lastUsedTime &&
    now - relation.lastUsedTime < MIN_RECORD_INTERVAL_MINUTES * 60 * 1000
  ) {
    return relation;
  }

  return {
    ...relation,
    useCount: Math.min(relation.useCount + 1, MAX_USE_COUNT),
    lastUsedTime: now,
  };
}

// ─── 冷热分区 ───

export interface PartitionResult<T> {
  hot: T[];
  warm: T[];
  cold: T[];
  emergingSet: Set<string>;
}

/**
 * 归一化分区参数。partition_config 在读取侧只做整体 `?? DEFAULT` 回退、没有字段级校验，
 * 手改缓存或迁移中断可能留下负数上限 / NaN 百分比：
 * - 负数上限会让 `hot.length = -1` 直接抛 RangeError（报错不含 scope，难以定位）
 * - NaN 百分比会让席位计算全为 NaN，条目全部落进热区（分层静默失效）
 *
 * 归一口径：上限 null / 非有限数 → 不限制，负数 → 0（该区不展示）；百分比非有限数 → 默认值、
 * 越界夹到 [0, 1]；席位数非有限数 → 默认值、负数 → 0。
 */
function normalizePartitionConfig(config: PartitionConfig): PartitionConfig {
  const ratio = (value: number, fallback: number): number =>
    Number.isFinite(value) ? Math.min(Math.max(value, 0), 1) : fallback;
  const count = (value: number, fallback: number): number =>
    Number.isFinite(value) ? Math.max(0, Math.trunc(value)) : fallback;
  const cap = (value: number | null | undefined): number | null =>
    value == null || !Number.isFinite(value) ? null : Math.max(0, Math.trunc(value));

  return {
    ...config,
    hotPercent: ratio(config.hotPercent, DEFAULT_PARTITION_CONFIG.hotPercent),
    warmPercent: ratio(config.warmPercent, DEFAULT_PARTITION_CONFIG.warmPercent),
    reservedEmerging: count(config.reservedEmerging, DEFAULT_PARTITION_CONFIG.reservedEmerging),
    minHotCount: count(config.minHotCount, DEFAULT_PARTITION_CONFIG.minHotCount),
    maxHotCount: cap(config.maxHotCount),
    maxWarmCount: cap(config.maxWarmCount),
    maxColdCount: cap(config.maxColdCount),
  };
}

/**
 * 泛型冷热分区算法
 *
 * 将新兴识别、评分排序、热/温/冷分配、上限截断统一为一个函数，
 * 通过 accessor 回调适配不同 item 类型（Group 路径、Relation 等）。
 *
 * 截断策略：优先保留新兴席位，再保留历史热门；被上限挤出的条目回流到候选池
 * 重新参与常温/冷区分配（保证分区守恒，条目不会因截断而在任何分区都查不到）。
 *
 * 守恒前提：`getId` 返回的 id 在 items 内唯一（真实调用方均满足：Group 路径唯一、
 * Relation 为 rel_NNN）。违约传入重复 id 时**不保证守恒**，具体表现分两种：
 * ① 重复项中有一个进了热区 → 其余同 id 项在热区填充时被 hotIdSet 跳过，又因该 id
 *    已在候选池排除集里而被过滤，最终彻底不出现（hot + warm + cold < items.length）；
 * ② 重复项全部落在热区之外 → 候选池只按「已入热区的 id」过滤、不对池内重复二次去重，
 *    故全部保留（三区之和 == items.length），但同一 id 会分散到不同分区，展示时
 *    分区标签按 hot > warm > cold 优先级只取其一。
 * 两种均属输入违约下的兜底表现、非契约（情形②选择「保留全部」而非「静默丢弃」）；
 * 回归锁见 test/lib.test.ts「重复 id 全部落在热区外时不丢条目」。
 */
export function partitionByScore<T>(
  items: T[],
  accessors: {
    getId: (item: T) => string;
    getScore: (item: T) => number;
    isEmerging: (item: T) => boolean;
    /** 新兴项排序依据（默认用 getScore），如 Relation 按 lastUsedTime 降序 */
    getEmergingSortScore?: (item: T) => number;
  },
  config: PartitionConfig
): PartitionResult<T> {
  const {
    hotPercent, warmPercent, reservedEmerging, minHotCount,
    maxHotCount, maxWarmCount, maxColdCount,
  } = normalizePartitionConfig(config);

  const scored = items.map((item) => ({ item, score: accessors.getScore(item) }));
  scored.sort((a, b) => b.score - a.score);

  const emergingItems = items.filter(accessors.isEmerging);
  const emergingIdSet = new Set(emergingItems.map(accessors.getId));

  // 新兴热区：按 getEmergingSortScore（或 getScore）降序
  const hot: T[] = [];
  const hotIdSet = new Set<string>();
  const emergingSortFn = accessors.getEmergingSortScore ?? accessors.getScore;

  const emergingSorted = [...emergingItems].sort(
    (a, b) => emergingSortFn(b) - emergingSortFn(a)
  );
  const emergingSeats = Math.min(reservedEmerging, emergingSorted.length);
  for (let i = 0; i < emergingSeats; i++) {
    const id = accessors.getId(emergingSorted[i]);
    if (!hotIdSet.has(id)) {
      hot.push(emergingSorted[i]);
      hotIdSet.add(id);
    }
  }

  // 历史热区：按评分填充
  const totalHotSeats = Math.max(minHotCount, Math.ceil(scored.length * hotPercent));
  for (const { item } of scored) {
    if (hot.length >= totalHotSeats) break;
    const id = accessors.getId(item);
    if (!hotIdSet.has(id)) {
      hot.push(item);
      hotIdSet.add(id);
    }
  }

  // 上限截断：砍尾即可。新兴项恒位于 hot 前部（先按 recency 填新兴席位，再按 score 填历史），
  // 故砍尾天然保留新兴席位。此处刻意不写 if/else 分支做「防御」：填充顺序一旦改变，
  // 「hot 前部的新兴项数」这个量本身也不再成立，两个分支会一起失效——真正的护栏是
  // test/lib.test.ts「新兴数超过 maxHotCount 而触发截断」的顺序断言（改坏即刻红）。
  // 用 != null 判断而非 falsy：maxHotCount = 0 表示「热区不展示」，不能被当成「不限制」
  if (maxHotCount != null && hot.length > maxHotCount) {
    hot.length = maxHotCount;
  }

  // 候选池 = 未入热区的全部条目。scored 已含全量，过滤掉最终热区 id 即可；
  // 被上限挤出的项本就不在 hot 中，天然被这里接住 → 分区守恒（hot + warm + cold == items）。
  // 同分顺序 = items 输入顺序（sort 稳定），刻意不引入隐式 tie-break：原先单独前置 overflow
  // 会使「曾被挤出热区的同分项」排到其他同分项之前，实测（3000 轮随机差分）仅影响 score
  // 相同的条目、分区归属零差异，属实现副产物而非契约，故移除以让顺序可解释、可复现。
  const seen = new Set(hot.map(accessors.getId));
  const pool = scored.filter(({ item }) => !seen.has(accessors.getId(item)));
  // 降序不变量显式化。实测（mutation test：删掉本行后 lib 37/37 仍全绿）表明它**当前冗余**：
  // scored 已降序、filter 保序，故 pool 天然有序。保留是有意权衡：成本仅 O(N)（TimSort
  // 对已排序输入接近线性），收益是将来有人改动 scored 的排序方向或 pool 的构建方式时，
  // 不会静默产出乱序分区（warm/cold 的切分直接依赖 pool 有序，乱了会分错层且不报错）。
  pool.sort((a, b) => b.score - a.score);

  // 常温 + 冷区：warmPercent 以「热区之外的候选池」为基准，
  // 使常温/冷区配比与热区规模解耦（原实现以全量为基准，热区越大冷区被挤占越多）
  const warmCount = Math.ceil(pool.length * warmPercent);
  let warm = pool.slice(0, warmCount).map(({ item }) => item);
  let cold = pool.slice(warmCount).map(({ item }) => item);

  // 常温区截断：溢出项回流冷区（同样不得丢弃）
  if (maxWarmCount != null && warm.length > maxWarmCount) {
    cold = [...warm.slice(maxWarmCount), ...cold];
    warm = warm.slice(0, maxWarmCount);
  }
  // 冷区截断：唯一的展示丢弃点（冷区已是最后一层，无处回流；默认 null 不截断）
  if (maxColdCount != null && cold.length > maxColdCount) {
    cold = cold.slice(0, maxColdCount);
  }

  return { hot, warm, cold, emergingSet: emergingIdSet };
}
