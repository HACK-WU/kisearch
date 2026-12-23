/**
 * 知识索引 SKILL 全局常量（src 版）
 */

import { fileURLToPath } from 'url';
import path from 'path';
import { loadConfig } from './config.js';

// ─── 数据版本 ───
export const CURRENT_DATA_VERSION = 1;

// ─── 服务身份 ───
/**
 * MCP 服务身份标识（healthz `name` 契约 + McpServer name + 探活判断共用）。
 * 写入方与读取方必须引用同一常量，避免改名时手动同步遗漏导致单例复用失效。
 */
export const SERVICE_NAME = 'kisearch';

// ─── MCP HTTP 默认监听参数 ───
/**
 * 默认监听端口。
 *
 * ⚠️ 定义在此（轻量模块）而非 `mcp-http.ts`：`mcp-http.ts` 有 30 个 import（MCP SDK /
 * open-api / chat / trash / visibility-queue 等），单模块 jiti 转译实测 2.7~3.1s。
 * 此前 `atlas.ts` 为了读这一个数字而静态引入它，导致 `ki atlas -h` 要 3.2s——
 * 只为打印一段帮助就编译了整个 HTTP 服务栈。纯常量必须待在无重依赖的模块里。
 * `mcp-http.ts` 保留 re-export 以兼容既有调用方。
 */
export const DEFAULT_MCP_HTTP_PORT = 7423;

/**
 * 默认监听地址：回环地址，secure by default。
 * `ki mcp --http` 开箱即用（免鉴权、零网络暴露），覆盖本机多 IDE 共享；
 * 远程/跨机共享需显式 `--host 0.0.0.0 --token <t>` 主动开启。
 */
export const DEFAULT_MCP_HTTP_HOST = '127.0.0.1';

// ─── 评分相关 ───
export const MIN_RECORD_INTERVAL_MINUTES = 5;
export const MAX_USE_COUNT = 10;

// ─── 分区配置 ───
export interface PartitionConfig {
  hotPercent: number;
  warmPercent: number;
  reservedEmerging: number;
  recentHours: number;
  minHotCount: number;
  halfLifeHours: number;
  /**
   * 历史热区席位上限（仅展示口径，非存储上限；0 = 历史热区不展示，null/undefined = 不限制）。
   *
   * ★ 语义边界（REQ-20261223-001）：本项**只约束历史热区席位，不约束新兴席位**。
   *   两类预算相互独立（新兴由 `reservedEmerging` 单独约束），故 `hot` 的实际上限是
   *   `reservedEmerging + maxHotCount`。`maxHotCount = 0` 只表示「历史热区不展示」，
   *   新兴席位仍会占席 —— 要让整个热区（含新兴）都不展示，须同时设 `reservedEmerging: 0`。
   */
  maxHotCount: number | null;
  maxWarmCount: number | null;
  maxColdCount: number | null;
  maxKeywordCount: number;
  /**
   * **group 侧**新兴判定的「近期活跃占比」阈值（REQ-20261223-001，默认 0.2）：
   * 组内近 `recentHours` 使用过的 relation 占比 ≥ 本值，才判整组为新兴。
   *
   * ★ 为什么取代原 `some()`（任意一条刚用即整组新兴）：大组 200 条里 1 条刚用
   *   占比仅 0.5%，也会被贴上 `[新兴热]` 并白拿保底席位，把均值 2.59 的老热门挤开。
   * ★ 刻意**可选**：`partition_config` 持久化在各库 manifest.json，老库没有本字段。
   *   读取侧（`loadPartitionConfig`）按契约**不做字段级补全**，必须由
   *   `normalizePartitionConfig` 回退到 `DEFAULT_EMERGING_MIN_RATIO` —— 不做回退时
   *   `ratio >= undefined` 恒 false，新兴热区会**静默全灭**。
   * ★ 仅作用于 group 分区；relation 自身是单条知识、scope 侧 `reservedEmerging=0`，均不适用。
   */
  emergingMinRatio?: number;
  /**
   * **历史热区席位**的绝对分门槛（REQ-20261223-001）：候选 score 低于本值则**不占历史热区席位**
   * （落入候选池参与常温/冷区分配，分区仍守恒）。仅约束历史热区，新兴席位与 maxHotCount 一样不受它限制。
   *
   * ★ 为什么需要：分区比例 `hotPercent` 是相对分位——候选池里普遍低分时，前 30% 的低分组也会
   *   被标成 `[热]`（实测 17 组里 15 个组均分 0.29 分，热区席位照样被 6 个低分组填满）。
   *   加上绝对分门槛后，分数不达标的组宁可热区空着也不凑数。
   * ★ 刻度（0.5 的含义）：`score = useCount / (1 + hours/halfLife)`，0.5 恰是「`useCount=1`
   *   的知识在 24h（= 默认 halfLifeHours）前被用过一次」的分数。对 group 均值分而言，均值 ≥ 0.5
   *   大致表示「组内平均每个条目相当于过去 24h 被用过一次」。relation 与 group 的 score 同刻度。
   * ★ 取值：`null` = 不启用门槛（scope 侧显式设 `null`）；`0` = 门槛为 0（非负分都通过）。
   *   可选字段以兼容手写字面量；读取经 `normalizePartitionConfig` 归一（显式 `null` 保留不启用，
   *   缺字段/NaN/负数回退 `DEFAULT_PARTITION_CONFIG.minHotScore`）。
   */
  minHotScore?: number | null;
}

/** group 新兴占比阈值默认值（单一事实源：`DEFAULT_PARTITION_CONFIG` 与归一函数共用） */
export const DEFAULT_EMERGING_MIN_RATIO = 0.2;

export const DEFAULT_PARTITION_CONFIG: PartitionConfig = {
  hotPercent: 0.3,
  warmPercent: 0.5,
  reservedEmerging: 10,
  recentHours: 48,
  minHotCount: 1,
  halfLifeHours: 24,
  maxHotCount: 10,
  maxWarmCount: 50,
  maxColdCount: null,
  maxKeywordCount: 50,
  emergingMinRatio: DEFAULT_EMERGING_MIN_RATIO,
  minHotScore: 0.5,
};

// ─── scope 级用量统计（REQ-20261112-001 S-01）───
/**
 * flush 间隔。
 *
 * ★ 为什么不做同步写：同一 scope 的 `coordinator.submit()` 与引擎任务串行，导入收尾期
 *   队列本就会积压（历史事故：`/api/doc/list` 25s 挂死）。请求路径上多一次同步磁盘写
 *   会直接放大该积压。统计是「天级」指标，30s 的滞后无产品影响。
 */
export const USAGE_FLUSH_INTERVAL_MS = 30_000;
/** 累计事件到达该数量时提前 flush（避免短时爆发要等到下个周期） */
export const USAGE_FLUSH_THRESHOLD = 500;
/** 日桶保留天数；`firstSeen` / `lastUsedAt` 不随之裁剪 */
export const USAGE_RETENTION_DAYS = 90;
/**
 * 统计文件容纳的 scope 名上限。
 * 埋点取的是 `args.scope` 原始字面量（不走 resolveScope）且失败调用也计入，
 * 没有上限时拼错的名字会无界膨胀统计文件。
 */
export const MAX_USAGE_SCOPES = 2000;
/** 固定三档窗口（服务端一次算全，前端切换零请求） */
export const SCOPE_USAGE_WINDOWS = [7, 30, 90] as const;
/** scope / 视图名合法字符集（与 validateScope 对齐），非法名不建统计 key */
export const SCOPE_USAGE_NAME_RE = /^[A-Za-z0-9_-]{1,64}$/;

/**
 * scope 冷热分区配置：以默认值为基线，**刻意偏离四处**。
 *
 * - `reservedEmerging: 0`：group 给「新兴」留保底席位是为了新内容曝光；scope 的诉求是
 *   「谁在被用」，保底会让一个刚被调用 1 次的新库挤掉调用千次的老库。
 * - `maxWarmCount: null`：列表本就渲染全量 scope，截断会让第 61 个活跃库掉进「冷」区。
 * - `maxHotCount: null`（REQ-20261223-001）：**与 maxWarmCount 完全同理由**，此前漏改。
 *   继承默认 10 时，162 个活跃 scope 按 hotPercent=0.3 应得 49 个热，实际只有 10 个，
 *   39 个本该是「热」的活跃库被静默挤进常温区（实测 hot=10 / warm=76 / cold=76）。
 *   scope 列表是全量渲染的导航表，不存在「热区只展示前 10 个」的产品诉求。
 * - `minHotScore: null`：scope 的 score 是「窗口内调用量/(1+时间衰减)」，量级是几十到上千，
 *   与 group/relation 的「0~10 分刻度」不同刻度，0.5 的绝对门槛对它无意义，显式关闭。
 */
export const SCOPE_HEAT_CONFIG: PartitionConfig = {
  ...DEFAULT_PARTITION_CONFIG,
  reservedEmerging: 0,
  maxHotCount: null,
  maxWarmCount: null,
  minHotScore: null,
};

// ─── 默认根节点 ───
export const DEFAULT_ROOT_NAME = '项目根';

// ─── 标签解析 ───

/**
 * 解析自定义 tags：逗号分隔、去空、去重、小写化。
 *
 * ⚠️ REQ-20261130-001（FIX-4）：**不再有保留名过滤**。
 *
 * 原实现会静默丢弃 `ki-search` / `ki-relation` / `ki-path`——理由是这三个名字
 * 被系统占用了（内建 tag）。内建语义删除后，禁止用户使用它们的依据消失；
 * 保留一份黑名单等于凭空造出一条新禁令。这三个名字语义本身是合理的
 * （`ki-path` = 路径相关、`ki-relation` = 关系相关），用户完全可以当自己的标签用。
 *
 * 因此 `--tags ki-path` 现在会**正常写入**，并在 `ki tag list` 中正常出现。
 */
export function parseContentTags(tags?: string): string[] {
  if (!tags) return [];
  const seen = new Set<string>();
  for (const raw of tags.split(',')) {
    const t = raw.trim().toLowerCase();
    if (t.length === 0) continue;
    seen.add(t);
  }
  return [...seen];
}

// ─── 路径常量 ───
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

/** knowledge-index/ 根目录（从 src/lib/ 上溯 2 级） */
export const KI_ROOT = path.resolve(__dirname, '..', '..');

/**
 * kb/ 运行时数据目录（延迟初始化）。
 */
let _baseDir: string | null = null;

export function getKbBaseDir(): string {
  if (_baseDir === null) {
    _baseDir = loadConfig().dataDir;
  }
  return _baseDir;
}

/** _template/ 模板目录（始终为包内置） */
export const TEMPLATE_DIR = path.join(KI_ROOT, '_template');
