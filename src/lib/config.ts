/**
 * ki 配置文件加载模块（src 版）
 *
 * 配置文件查找优先级：
 *   1. --config <path> 命令行参数（按扩展名判定 YAML / JSON 解析器）
 *   2. $HOME/.ki/config.yaml → config.yml → config.json
 *   3. 内置默认值
 *
 * 路径展开规则：$HOME / ~ → os.homedir()，相对路径 → 相对于配置文件所在目录
 *
 * 【默认路径】数据/备份目录统一 ~/.ki 用户数据根（resolveDefaultDataPaths）
 *
 * 与旧版 lib/config.ts 的差异（S-01 向量配置独立化，最小增量）：
 *   - KiConfig 新增 vectorDir / embedding 字段（zvec 向量配置）
 *   - 新增 getVectorDir() / getEmbeddingConfig() 解析函数
 *   - 配置格式 YAML 优先（REQ-11），保留 JSON 读取兼容（读到 .json 时提示迁移）
 *
 * 字段级校验（2026-08-28）：语法解析成功后、宽容归一化之前，先由
 *   config-schema.ts 校验字段名/类型/取值，不合法则 fail-loud 抛
 *   CONFIG_FIELD_INVALID（一次性列出全部问题），不再静默落默认值/NaN。
 */

import fs from 'fs';
import os from 'os';
import path from 'path';
import YAML from 'yaml';
import { AsyncLocalStorage } from 'node:async_hooks';

import { validateConfigFields, checkWikiDatasourceMutexOnLoad, type ConfigIssue } from './config-schema.js';
import {
  DEFAULT_EMBEDDING_SCHEDULER,
  normalizeEmbeddingScheduler,
  type EmbeddingSchedulerConfig,
} from '../zvec-engine/embedding/batch-scheduler.js';
import { DEFAULT_QUERY_EMBED_TIMEOUT_MS } from './query-timeout.js';

// ─── 默认路径（方案 A：统一 ~/.ki/ 用户数据根，运行时数据不落源码仓库） ───

/**
 * 用户数据根目录（config.yaml / vector / mcp-tokens / lock / import-uploads 均落此）。
 *
 * ★ 唯一入口：所有需要 `~/.ki` 的模块都必须调本函数，**不要再各自 `path.join(os.homedir(), '.ki')`**。
 *   原先 13 处硬编码导致「数据根」没有单一开关：
 *   - 测试只隔离了 `KI_CONFIG_PATH`（配置），运行时状态（daemon lock / uploads / users.json /
 *     vector / datasource 克隆目录）仍读写真实 `~/.ki` —— 于是测试子进程发现**用户真实 daemon
 *     lock**、连到已在运行的实例上，表现为 integration / mcp-daemon / scope-isolation 等用例
 *     卡到超时（2026-12-02 实测：串行车道 15 个文件里 4 个各耗满 120s 超时）。
 *   - 用户也无法在同一台机器上跑两份独立实例（第二份会读到第一份的 lock）。
 *
 * `KI_HOME` 覆盖整个用户数据根（默认 `~/.ki` 保持原行为，零迁移）。
 * 与 `KI_CONFIG_PATH` 同族：后者只改配置文件位置，本变量改**全部**运行时状态位置。
 * 优先级高于默认，低于显式传参。
 */
export function getKiDir(): string {
  const override = process.env.KI_HOME?.trim();
  return override ? path.resolve(override) : path.join(os.homedir(), '.ki');
}

export interface ResolvedDefaultPaths {
  dataDir: string;
  backupDir: string;
}

/**
 * 解析 dataDir / backupDir 的默认值（未显式配置时的 fallback）。
 * lib 运行时（loadConfig）与 `ki config init` 模板共用，避免两处默认逻辑漂移。
 *
 * dataDir 默认 ~/.ki/kb；includeEnv=true 时（仅 `config init` 模板）允许
 * KI_DATA_DIR 显式覆盖——运行时不做环境变量回退（见 docs/cli.md「KI_DATA_DIR 不作运行时配置来源」）。
 * backupDir 默认 ~/.ki/backup。
 *
 * 原则：不做存量路径继承（旧默认 {项目根}/kb、~/.ki-data 不再自动沿用，
 * 用户需迁移数据或显式配置 dataDir），运行时数据恒落用户目录 ~/.ki/，不随安装位置漂移。
 */
export function resolveDefaultDataPaths(includeEnv = false): ResolvedDefaultPaths {
  const home = os.homedir();

  let dataDir = path.join(home, '.ki', 'kb');
  if (includeEnv) {
    const envDataDir = process.env.KI_DATA_DIR?.trim();
    if (envDataDir) {
      dataDir = path.resolve(envDataDir);
    }
  }

  return { dataDir, backupDir: path.join(home, '.ki', 'backup') };
}

/**
 * 会话存储根目录的默认值（REQ-20260924-001 · S02 §3.1）。
 *
 * ★ **基准派生自 `dataDir`**（与 `dataDir` 平级，即其父目录下），**不得硬编码 `~/.ki`**。
 * 理由（注意：`vectorDir` 也硬编码了 homedir，**不是**同源先例 —— 此处不重复既有债务）：
 * 1. **修真实用户问题**：硬编码会绕过 config 链路 → 用户配置 `dataDir` 后
 *    chat 数据**不跟随**，会话落在与该实例无关的目录里。
 *    （默认 `dataDir` = `~/.ki/kb` → `chatDir` = `~/.ki/chat`，这只是同源推导的**结果**）
 * 2. **让测试可隔离**：基准走 `loadConfig()` 链路后，测试只需用 `KI_CONFIG_PATH`
 *    指向含 `chatDir:` 的临时配置即可隔离，无需污染真实 `~/.ki/chat/`。
 *
 * 与 `dataDir` **同口径**：**运行时不做 env 回退**（见 `resolveDefaultDataPaths` 注释
 * 与 docs/cli.md），故此处不引入 `KI_CHAT_DIR`，避免造出不对称语义。
 */
export function resolveDefaultChatDir(dataDir: string): string {
  return path.join(path.dirname(dataDir), DEFAULT_CHAT_DIR_NAME);
}

// ─── 类型 ───

export interface WikiSyncConfig {
  enabled: boolean;
  sourceDir?: string;
  /** 写回时检测 wiki 目标目录不存在/为空则自动全量补齐（默认 true；显式 false 关闭） */
  autoBackfill?: boolean;
}

/** AI 沉淀专用（REQ-20261208-001）：sink 库的 wiki 根目录 */
export interface WikiSinkConfig {
  /** 绝对路径；缺省 `{dataDir}/../ki-wiki`（见 `resolveWikiSinkRootDir`） */
  rootDir?: string;
}

/** scopes.<scope>.clean：数据清洗配置（REQ-06/07/08） */export interface CleanConfig {
  enabled: boolean;                       // 总开关（false 等效 --no-clean，连 hooks 一起关闭）
  rules?: {
    bom?: boolean;
    frontmatter?: boolean;
    htmlComment?: boolean;
    mermaid?: boolean;
    codePath?: boolean;
    codeBlock?: boolean;
    emptyChunk?: boolean;
    keepShortSamples?: boolean;
  };
  hooks?: string[];                       // 外部清洗钩子（stdin→stdout 管道，按序执行）
}

/** scopes.<scope>.import：导入配置（REQ-08） */
export interface ImportConfig {
  extensions?: string[];                  // 格式白名单（默认 [.md]）
  maxFileSize?: number;                   // 单文件大小上限（字节，默认 1MB）
  /** 整批预算（S0-3，REQ-20260930-002）：文件数/总字节/预计 chunk 数，超限在写入前拒绝 */
  batch?: {
    maxBatchFiles?: number;
    maxBatchBytes?: number;
    maxBatchChunks?: number;
  };
  /** 附件（本地图片）收集开关（REQ-20260904-001，默认 true；false = 不复制附件，前端显示占位块） */
  assets?: boolean;
  /** 单附件大小上限（字节，REQ-20260904-001，默认 5MB；超限跳过该附件并告警，不阻断导入） */
  maxAssetSize?: number;
}

export interface ScopeConfig {
  kbDir?: string;
  wikiSync?: WikiSyncConfig;
  clean?: CleanConfig;                    // 【新增】数据清洗配置（REQ-06/07）
  import?: ImportConfig;                  // 【新增】导入配置（REQ-08）
}

/** MCP HTTP 传输默认值（token 只走 CLI/env，绝不入配置文件） */
export interface McpHttpConfig {
  host?: string;          // 监听地址，缺省 127.0.0.1（回环，免鉴权；对外监听改 0.0.0.0）
  port?: number;          // 监听端口，缺省 DEFAULT_MCP_HTTP_PORT
  allowedHosts?: string[]; // DNS rebinding 保护允许的 Host 头（可选）
  /** 本机回环免登录自动管理员（默认 true；false = 本机也必须登录） */
  localAdmin?: boolean;
  /** 第三方上传 API 开关（默认 true；false = 关闭 /open/v1/import/*，其余一切不变） */
  uploadApi?: boolean;
  /** 只读取件开关（缺省 true）：false 时 `/open/v1/asset|doc` 404（REQ-20261124-002） */
  downloadApi?: boolean;
  /** 第三方上传单次请求体上限（字节，默认 512MB；见 open-api/constants.ts） */
  uploadMaxBytes?: number;
  /**
   * 对外可访问的站点根（REQ-20261123-003）：如 `https://ki.example.com/ki`。
   *
   * 配了就**整段以它为准**（含子路径）——用于反代 / 容器端口映射 / 子路径部署，
   * 这些场景下请求 Host 头要么是后端地址、要么缺前缀。不配则按启动 host 推导。
   */
  publicUrl?: string;
  /**
   * `--host` 为域名时，Host 不匹配的拒绝形态（REQ-20261214-001，缺省 `forbid`）：
   * - `forbid`：403 + `{ok:false,error:"Forbidden"}`，不解释原因（细节只进 stderr）；
   * - `drop`：直接断连，对外表现为「无响应」，连服务存在都不暴露。
   */
  hostReject?: 'forbid' | 'drop';
}

export interface McpConfig {
  http?: McpHttpConfig;
}

export interface VectorResourceConfig {
  /** daemon 进程最多同时保留的 Collection handle；未配置时使用保守默认值。 */
  maxOpenCollections?: number;
  /** 索引整理（S-01，REQ-20261009-003）：导入收尾异步触发 optimize 的口径 */
  optimize?: {
    enabled?: boolean;
    /** 整理线程数；未配置 = 引擎自动（实验 1：1 ≈ 1.0 核） */
    concurrency?: number;
    /** 等待上限；超时按"中断"处理（默认 600000） */
    timeoutMs?: number;
  };
}

/**
 * 模型配置段（REQ-20260924-001 · S01 §3 + §9.1）。
 *
 * ⚠️ **无内置默认模型**（D8）：用户必须自填 baseURL / model / apiKey；
 * 缺任一项即由 `resolveLlmStatus` 判为未就绪（`enabled:false` + `CHAT_DISABLED`），
 * 不落任何默认模型（否则会把第三方服务与计费绑定到项目上）。
 */
export interface LlmConfig {
  /** 必填，OpenAI 兼容地址（如 https://host/compatible-mode/v1） */
  baseURL: string;
  /** 必填，用户自填，不预置默认（D8） */
  model: string;
  /** 必填，**已解析**（支持 ${ENV_VAR} 引用，与 embedding.apiKey 同款解析） */
  apiKey: string;
  /** 默认不传（不下发 max_tokens）：该上游 reasoning token 与 max_tokens 关系不确定，设小值有截断答案风险 */
  maxTokens?: number;
  /** 默认 0.7 */
  temperature?: number;
  /** 默认 300000（D13 后重估，见 S01 §9.2）；旧配置 180000 写法仍可加载 */
  requestTimeoutMs?: number;
  /** 默认 30000，仅约束"建立连接并收到首个 chunk" */
  firstByteTimeoutMs?: number;
  /**
   * 默认 60000：**流内静默**超时（2026-11-20）。收到过数据之后，超过这么久没有任何 chunk
   * 就主动中断该轮 —— 上游「连接不断但也不出字」时，首块与整体超时都拦不住。
   */
  idleTimeoutMs?: number;
  /** 可选，新建会话的初始提示词 */
  defaultSystemPrompt?: string;
  /** 默认 false：模型是否支持图片输入（用户手填，不自动探测 —— D11，本期不实现，字段保留） */
  supportsImages?: boolean;
  /** 默认 4：单条消息最多携带图片数（本期不实现，字段保留） */
  maxImagesPerMessage?: number;
  /** 默认 4MB：单图原始大小上限（本期不实现，字段保留） */
  maxImageBytes?: number;
  // ── v2（D13）────────────────────────────────
  /** 默认 true：模型是否支持 function calling（T10）。false → 走预检索降级（S07 §3.7） */
  supportsTools?: boolean;
  /** 默认 false：用户是否已确认"知识库内容外发"（T12）。false → 面板阻塞发送（S07 §3.8） */
  kbDisclosureAck?: boolean;
  // ── v3（REQ-20261013-001）──────────────────────────
  /**
   * 上下文上限（**字符数**，默认 1000000 = 1000K）。仅用于面板占比与阈值预警的**分母**，
   * 不是模型的真实窗口（模型按 token 计；字符口径偏保守，见需求 REQ-20261013-001 §4）。
   */
  contextChars?: number;
  // ── v4（REQ-20261016-001）──────────────────────────
  /**
   * 思考级别：**可选档位清单**（面板选项来源 + 合法性白名单）。
   *
   * 按 **OpenAI 通用协议纯透传**，本地**不校验具体取值**（D5：不做厂商适配）；
   * 只校验：元素为 1–64 字符非空字符串、≤20 个、不重复、不得等于保留字 `__follow_default__`。
   */
  reasoningEfforts?: string[];
  /**
   * 思考级别：**部署默认档**（运维级）。若存在必须 ∈ `reasoningEfforts`（跨字段校验见 config-schema）。
   *
   * 与对话配置层的用户覆盖值构成三级链：**覆盖值 → 本值 → 不下发**。
   */
  reasoningEffort?: string;
  // ── v5（REQ-20261113-001）───────────────────────────
  /**
   * `ki_ask` 单次问答的**内层工具轮次上限**（1~12，缺省 6）。
   *
   * 与 `CHAT_BUDGET.maxToolRounds`（对话链路，恒 `Infinity`）**互不影响**：
   * 后者是"页面聊多久都行"的产品决定，前者是"一次工具调用必须在客户端 60s 内返回"的硬约束。
   */
  askMaxRounds?: number;
  /**
   * 短会话**续接** TTL（毫秒，60000~3600000，缺省 600000 = 10 分钟）—— 二期 S-03。
   *
   * 以最后一次交互起算，只决定 `context_id` 还能不能续接。
   * ⚠️ REQ-20261116-003 起它**不再删文件**：文件何时消失由 `askSessionRetainDays` 决定。
   */
  askSessionTtlMs?: number;
  /**
   * 短会话**保留天数**（1~365，缺省 7）—— REQ-20261116-003 · S-01。
   *
   * 按 `createdAt` 起算（不滑动），到期后 GC 删文件。页面「AI 对话」左栏的
   * agent 问答分组只能回看这段时间内的记录。
   */
  askSessionRetainDays?: number;
  // 2026-11-18：`analysisDailyLimit`（AI 分析 / 深度查找每日额度）已取消，字段删除。
  // 存量 config.yaml 残留该键时由 `config-schema` 的 deprecated 名单告警并忽略。
}

/** 会话存储目录默认值（S02 §3.1：独立于 kb/ 与 vectorDir，见 D4） */
export const DEFAULT_CHAT_DIR_NAME = 'chat';

export interface EmbeddingConfig {
  provider: string;      // "dashscope" | "siliconflow" | "openai-compatible"（OpenAI 兼容客户端，实际提供商由 baseURL 决定）
  baseURL: string;       // API 端点（决定实际对接的提供商）
  model: string;         // 模型名称
  dimension: number;     // 向量维度：必须与集合 dimension、上游模型输出维度三者一致
                         // （随配置，不固定；改维度需重建集合 —— schema 无 alter API）
  apiKey?: string;       // API 密钥：支持明文（sk-xxx）或环境变量引用（${VAR_NAME}）；
                         // 缺省则不解析（KI 层 fail-loud），不做任何隐式 env 回退
  /** 查询 embedding 超时（ms）；CLI/MCP/Web 的 timeout 参数按秒覆盖本值。 */
  queryTimeoutMs: number;
  scheduler?: EmbeddingSchedulerConfig;
}

/**
 * `ki_recall` 的运行期预算（REQ-20261118-003 · S-02）。
 *
 * ⚠️ 刻意**不含检索范围**：范围只由调用方的 `scope` 决定，服务端不设默认库、不做隐式兜底 ——
 *    否则「这次查了哪个库」无法从入参复盘（2026-11-18 拍板，见设计 D-02-1）。
 * ⚠️ 也不含提示词：一期确定性通道不读提示词，加一个"改了没反应"的配置项比不加更糟。
 */
export interface RecallConfig {
  /** 每个调用方每分钟上限（1~120），默认 20 —— 唯一的护栏 */
  throttlePerMinute?: number;
  /** 部署级硬超时上限（毫秒，10000~600000），默认 300000；与 `find.timeoutMs`（默认 60s）取 min 后生效 */
  hardTimeoutMs?: number;
}

/**
 * 图集库映射配置（2026-11-27）。
 *
 * `mappings` 显式登记主库 → 图集库；未登记的走 `suffix` 兜底（`<主库>-atlas`）。
 * 解析逻辑唯一实现在 `src/lib/atlas/scope-map.ts`，这里只承载原始值。
 */
export interface AtlasConfig {
  suffix?: string;
  mappings?: Record<string, string>;
}

export interface KiConfig {
  dataDir: string;                       // KB 源数据目录
  backupDir: string;                     // 备份目录
  vectorDir: string;                     // 【新增】zvec collection 目录
  embedding: EmbeddingConfig;            // 【新增】embedding 配置
  scopeMode: 'default' | 'strict';       // 【新增】scope 护栏模式（默认 'default'）；见 S-01 §3.5
  scopes: Record<string, ScopeConfig>;   // 保留（KB 目录映射；strict 模式下 key 兼作 scope 白名单）
  /**
   * 只读 scope 名单（REQ-20261029-001）。
   *
   * 语义：列出的 scope **禁止逐条写入**（Web / MCP / CLI 单条），但批量更新
   * （`ki import`、数据源同步）与运维通道不受限，读侧完全不受影响。
   *
   * ⚠️ 刻意放**顶层**而非 `scopes.<name>.readonly`：后者会让 `registered` 变 true，
   * strict 模式下 `resolveScope` 以 scopes 存在性做白名单 ⇒ 锁一个库等于给它开检索权限。
   */
  scopeReadonly: string[];
  atlas?: AtlasConfig;                   // 图集库映射（主库 → 图集库；缺省走 -atlas 后缀）
  vector?: VectorResourceConfig;         // Collection handle/worker 资源治理
  mcp?: McpConfig;                       // 【新增】MCP 传输配置（仅 http 默认值；token 不入配置）
  llm?: LlmConfig;                       // 【新增】模型配置段（REQ-20260924-001）；缺失 = 未配置（fail-loud）
  chatDir?: string;                      // 【新增】会话存储根目录（默认 ~/.ki/chat，独立于 kb/）
  recall?: RecallConfig;                 // 【新增】ki_recall 运行期预算（REQ-20261118-003）
  /**
   * AI 沉淀的 wiki 根目录（REQ-20261208-001 · S-02）。
   * 缺省 = `{dataDir}/../ki-wiki`；显式配置必须是绝对路径（相对路径按配置文件目录展开）。
   */
  wikiSink?: WikiSinkConfig;
  /** 字段校验告警（废弃字段 / null scope 条目等）：不阻断加载，由 ki doctor 报告 */
  _fieldWarnings?: ConfigIssue[];
  _configPath?: string;                  // 配置文件路径（内部）
}

// ─── 内置向量默认值 ───

const DEFAULT_EMBEDDING: EmbeddingConfig = {
  provider: 'dashscope',
  baseURL: 'https://maas.qianwenaiapi.com/compatible-mode/v1',
  model: 'qwen3.7-text-embedding-flash',
  dimension: 1024,
  queryTimeoutMs: DEFAULT_QUERY_EMBED_TIMEOUT_MS,
  scheduler: { ...DEFAULT_EMBEDDING_SCHEDULER },
};

const DEFAULT_VECTOR_RESOURCES: VectorResourceConfig = {
  maxOpenCollections: 8,
  // S-01：默认自动整理。**concurrency 默认 1**（设计 D5：实验 1 实测 1 ≈ 1.0 核；
  // 不传（引擎自动）峰值可达 4.3 核，与"整理不得打满 CPU"的诉求相悖）
  optimize: { enabled: true, concurrency: 1, timeoutMs: 600_000 },
};

/** 请求级配置快照，贯穿 daemon/HTTP 请求的排队与执行链。 */
const configSnapshotStorage = new AsyncLocalStorage<KiConfig>();

export function runWithConfigSnapshot<T>(config: KiConfig, fn: () => T): T {
  return configSnapshotStorage.run(config, fn);
}

export function getConfigSnapshot(): KiConfig | undefined {
  return configSnapshotStorage.getStore();
}

/**
 * 脱离请求级配置快照执行 `fn`：期间 `loadConfig()` 一律读磁盘最新配置。
 *
 * 用于「请求内写配置、随后起异步任务」的链路（如 wiki 回写一键开启后的首次导出）：
 * `/api/*` 整请求被 `runWithConfigSnapshot(requestConfig, ...)` 包住，而快照是写配置
 * **之前**取的；任务体里调 `loadConfig()`/`resolveWikiRootDir()` 会命中旧快照，把刚写入的
 * `wikiSync` 判成未配置。只用 `exit` 不接受替代配置：读的仍是同一配置路径，只是不命中快照。
 */
export function withoutConfigSnapshot<T>(fn: () => T): T {
  return configSnapshotStorage.exit(fn);
}

// ─── 进程内缓存 ───

let _cached: KiConfig | null = null;
/** 缓存来源文件的绝对路径（null = 未找到配置文件、当前用的是默认值） */
let _cachedFile: string | null = null;
/** 缓存来源文件的 mtimeMs 与 size；两者任一变化即视为配置已更新。 */
let _cachedMtimeMs = 0;
let _cachedSize = -1;
/** 缓存对应的 explicitPath：不同 --config 不得共用同一份缓存。 */
let _cachedExplicitPath: string | undefined;
/** 配置源不可用告警只打一次（恢复后重置），避免热路径上每次调用都刷屏。 */
let _configUnavailableWarned = false;
/**
 * 当前配置源的已知问题（文件不可用或内容解析失败），已沿用 last-known-good。
 * 沿用意味着 loadConfig 不抛错，调用方无从得知“现在用的不是磁盘上的配置”，
 * 故把原因存在这里供 /healthz 上报（否则故障静默、运维无从诊断）。
 */
let _configLoadIssue: string | null = null;
let _hintPrinted = false;

function statFingerprint(file: string): { mtimeMs: number; size: number } | null {
  try {
    const st = fs.statSync(file);
    // mtime 在部分文件系统上只有秒级精度，同秒内的改写会漏检；叠加 size 降低漏检率。
    return { mtimeMs: st.mtimeMs, size: st.size };
  } catch {
    return null;
  }
}

/**
 * 加载配置文件（进程内缓存 + mtime/size 失效）
 *
 * daemon 是常驻进程，缓存若永不失效就会永久持有启动那一刻的配置快照：
 *  - 用户改配置后 CLI 算出的指纹与 daemon 不同 → 全线报“配置指纹不匹配”，
 *    而旧文案把原因指向用户的 --config，排查方向被带偏；
 *  - 更严重：从配置里移除某个 scope（撤销授权）后 daemon 的白名单仍是旧的 →
 *    HTTP MCP 继续为已撤权 scope 提供服务，属 fail-open。
 * 因此每次调用用一次同步 statSync 校验来源文件（约 0.05ms；相对于配置漂移
 * 造成的授权与一致性风险，该开销可接受）。
 *
 * 注意：热失效只适用于授权/scope/token 类变更。vectorDir/dataDir 变更会使
 * daemon 内存中的 engine 与已打开句柄指向旧路径，由 assertDaemonIdentityCurrent
 * 单独 fail-loud（见 lib/scope-collection.ts），不得静默热生效。
 *
 * @param explicitPath --config 指定的路径
 */
export function loadConfig(explicitPath?: string): KiConfig {
  const snapshot = configSnapshotStorage.getStore();
  if (snapshot && (explicitPath === undefined || path.resolve(explicitPath) === snapshot._configPath)) {
    return snapshot;
  }
  const requestedPath = explicitPath ?? process.env.KI_CONFIG_PATH ?? undefined;
  if (_cached && _cachedExplicitPath === explicitPath) {
    if (_cachedFile === null) {
      // 当前用的是默认值（启动时未找到配置文件）：配置文件可能在进程启动后
      // 才被创建（ki config init），所以仍需重新查找一次。
      if (!findConfigFile(requestedPath)) return _cached;
    } else {
      const st = statFingerprint(_cachedFile);
      // _configLoadIssue 非 null 说明上一份缓存来自 last-known-good（磁盘当时不可用或
      // 内容损坏）。此时即使 stat 指纹一致也必须重读：文件可能是被 rename 回来的
      //（rename 不改 mtime，指纹与缓存完全相同），不重读会让故障状态永久残留、
      // /healthz 一直报已经不存在的配置问题。
      if (st && _configLoadIssue === null && st.mtimeMs === _cachedMtimeMs && st.size === _cachedSize) {
        return _cached;
      }
      // 已变更，或存在未解除的配置问题 → 落到下方重新加载
    }
  }

  const explicit = requestedPath !== undefined;
  let file: string | null;
  try {
    file = findConfigFile(requestedPath);
  } catch (err) {
    // 显式路径（--config / KI_CONFIG_PATH）失效：对一次性 CLI 进程应 fail-loud；
    // 但对已用该配置成功启动的常驻 daemon，运行中路径消失不应让所有请求都报错，
    // 故有 last-known-good 时沿用并告警，没有则原样抛出。
    if (canReuseLastKnownGood(explicitPath)) {
      warnConfigUnavailable(`${(err as Error).message}`);
      return _cached!;
    }
    throw err;
  }

  if (file) {
    // TOCTOU 防护：读前采一次指纹、读完再采一次，两者一致才允许入缓存。
    // 缓存指纹若在解析之后才采集，而写者恰好落在 readFileSync 与 statSync 之间，
    // 就会把「旧内容 + 新指纹」一起写进缓存 → 此后 mtime/size 恒等、热失效永远
    // 命中缓存，该次变更在本进程生命周期内**永久不可见**（实测可复现），
    // 直接抵消撤权实时生效的目标。窗口不是纳秒级：它覆盖整个 YAML.parse +
    // 字段校验 + 路径展开。不稳定时本次结果仍返回，但不入缓存（下次重读）。
    const before = statFingerprint(file);
    let parsed: KiConfig;
    try {
      parsed = parseAndExpand(file);
    } catch (err) {
      // 配置内容损坏（YAML 语法错、字段非法）：沿用 last-known-good，而不是让
      // daemon 全面不可用 —— daemon 是共享故障域（需求 §5：崩溃会同时影响 CLI 与
      // MCP），且授权口径不应因读取问题而降级或中断。问题经 stderr 告警 +
      // getConfigLoadIssue()（由 /healthz 上报）暴露，仍属 fail-loud + 给出路。
      if (canReuseLastKnownGood(explicitPath)) {
        warnConfigUnavailable(`内容解析失败：${(err as Error).message}`);
        return _cached!;
      }
      throw err;
    }
    const after = statFingerprint(file);
    const stable = before !== null && after !== null
      && before.mtimeMs === after.mtimeMs && before.size === after.size;
    _cached = parsed;
    _cachedFile = stable ? file : null;
    _cachedMtimeMs = stable ? after!.mtimeMs : 0;
    _cachedSize = stable ? after!.size : -1;
    _cachedExplicitPath = explicitPath;
    _configUnavailableWarned = false;
    _configLoadIssue = null;
    if (!stable) {
      process.stderr.write(
        `提示：配置文件 ${file} 在读取期间发生变更，本次结果不入缓存，下次调用将重新读取。\n`
      );
    }
    // 旧格式迁移提示：非显式路径下读到 config.json 时，提示一次
    if (!explicit && file.toLowerCase().endsWith('.json') && !_hintPrinted) {
      _hintPrinted = true;
      process.stderr.write(
        '提示：检测到旧版 JSON 配置，建议执行 ki config init 生成 YAML 配置\n'
      );
    }
    return _cached;
  }

  // 配置源不可用（被删/改名/全部候选缺失）。**绝对不能降级为 buildDefaults()**：
  // 那会把 scopeMode 从 strict 静默变成 default、scopes 清空 → resolveScope 从白名单
  // 校验退化为任意放行（越权 fail-open）；且 getScopeDataDir 丢掉 scope 级 kbDir →
  // KB 写入目录静默迁移、新数据与存量分裂。而身份指纹只含 vectorDir/dataDir，
  // **检测不到这类降级**，守卫会直接放行。旧实现（永久缓存）对此免疫，是热失效
  // 把它暴露了出来，因此必须保留 last-known-good。
  if (canReuseLastKnownGood(explicitPath)) {
    warnConfigUnavailable(_cachedFile ?? requestedPath ?? '默认候选路径');
    return _cached!;
  }

  _cached = buildDefaults();
  _cachedFile = null;
  _cachedMtimeMs = 0;
  _cachedSize = -1;
  _cachedExplicitPath = explicitPath;
  if (!_hintPrinted) {
    _hintPrinted = true;
    process.stderr.write(
      '提示：未找到配置文件，使用默认路径。执行 ki config init 创建配置文件\n'
    );
  }

  return _cached;
}

/** 是否具备可沿用的 last-known-good：必须是同一 explicitPath 且曾从真实文件加载过。 */
function canReuseLastKnownGood(explicitPath?: string): boolean {
  return _cached !== null && _cachedExplicitPath === explicitPath && _cachedFile !== null;
}

function warnConfigUnavailable(detail: string): void {
  _configLoadIssue = detail;
  if (_configUnavailableWarned) return;
  _configUnavailableWarned = true;
  process.stderr.write(
    `警告：配置文件不可用（${detail}），已沿用上次成功加载的配置。`
    + '授权与路径口径**不降级**；请恢复该文件，或 ki mcp stop && ki mcp --http --daemon 以新配置重启。\n'
  );
}

/**
 * 当前配置源是否有已知问题（已沿用 last-known-good）；无问题返回 null。
 * 供 /healthz 上报：沿用意味着 loadConfig 不抛错，不主动暴露就会静默。
 */
export function getConfigLoadIssue(): string | null {
  return _configLoadIssue;
}

/**
 * 仅失效缓存的「新鲜度标记」，**保留 last-known-good 内容**（区别于 resetConfigCache 的全清）。
 *
 * 供 SIGHUP 使用：下一次 loadConfig 必然重读文件（绕过 statSync 无法检测的
 * “同字节数 + 同毫秒”边界）；若重读失败，loadConfig 的 last-known-good 分支会沿用
 * 旧配置并告警。若改用「先 resetConfigCache 再 loadConfig」，则坏配置下会先销毁
 * 可用状态、再加载失败，信号回调内抛异常又无 uncaughtException 兜底 → daemon 当场崩溃。
 */
export function invalidateConfigFreshness(): void {
  _cachedMtimeMs = -1;
  _cachedSize = -1;
}

/** 测试用：清除进程内缓存 */
export function resetConfigCache(): void {
  _cached = null;
  _cachedFile = null;
  _cachedMtimeMs = 0;
  _cachedSize = -1;
  _cachedExplicitPath = undefined;
  _configUnavailableWarned = false;
  _configLoadIssue = null;
  _hintPrinted = false;
}

// ─── 配置文件查找 ───

function findConfigFile(explicitPath?: string): string | null {
  if (explicitPath) {
    const resolved = path.resolve(explicitPath);
    if (!fs.existsSync(resolved)) {
      throw new Error(`配置文件不存在：${resolved}，请检查 --config 路径`);
    }
    return resolved;
  }

  const kiDir = getKiDir();
  const candidates = [
    path.join(kiDir, 'config.yaml'),
    path.join(kiDir, 'config.yml'),
    path.join(kiDir, 'config.json'),
  ];

  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

// ─── 路径展开 ───

function expandPath(input: string, baseDir: string): string {
  const home = os.homedir();
  let result = input;
  const homeMatch = result.match(/^(\$HOME|~)(?=$|[\\/])/);
  if (homeMatch) {
    // `$HOME/foo` 与 `$HOME\foo` 都要拼成原生分隔符，否则 Windows 会得到 `C:\Users\x/foo`
    const rest = result.slice(homeMatch[0].length).replace(/^[\\/]+/, '');
    result = rest ? path.join(home, rest) : home;
  }
  if (!path.isAbsolute(result)) {
    result = path.resolve(baseDir, result);
  }
  return result;
}

// ─── apiKey 解析（明文 / ${ENV_VAR} 引用） ───

/**
 * 解析 embedding.apiKey 配置值，支持两种写法：
 *   - 明文密钥：`apiKey: sk-xxxx` → 原样返回
 *   - 环境变量引用：`apiKey: ${MY_API_KEY}` → 从 process.env.MY_API_KEY 读取（变量名自定义）
 * 返回 undefined 的情形（由 KI 层 fail-loud，不做隐式 env 回退）：
 *   - 未配置 / 空字符串
 *   - `${VAR}` 引用但对应环境变量未设置
 */
export function resolveApiKey(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const m = /^\$\{([A-Za-z_][A-Za-z0-9_]*)\}$/.exec(trimmed);
  if (m) {
    const envVal = process.env[m[1]];
    return envVal && envVal.trim() ? envVal : undefined;
  }
  return trimmed;
}

// ─── 解析 + 展开 ───

function parseAndExpand(configFile: string): KiConfig {
  const ext = path.extname(configFile).toLowerCase();
  let raw: Record<string, unknown>;
  try {
    const text = fs.readFileSync(configFile, 'utf-8');
    const parsed = (ext === '.yaml' || ext === '.yml')
      ? YAML.parse(text)
      : JSON.parse(text);
    raw = (parsed && typeof parsed === 'object') ? parsed as Record<string, unknown> : {};
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new Error(`配置文件解析失败：${configFile}\n${detail}`);
  }

  // 字段级校验：语法正确 ≠ 内容合法。字段名拼错/类型错/非法枚举值一律 fail-loud，
  // 避免过去「静默落默认值 / NaN」导致的隐性错配（null 的 scope 条目等仅告警不阻断）。
  const { errors: fieldErrors, warns: fieldWarns } = validateConfigFields(raw);
  if (fieldErrors.length > 0) {
    const MAX_SHOW = 10;
    const lines = fieldErrors.slice(0, MAX_SHOW).map((e) => `  - ${e.path}：${e.message}`);
    if (fieldErrors.length > MAX_SHOW) {
      lines.push(`  ...（另有 ${fieldErrors.length - MAX_SHOW} 处，修正以上问题后继续检查）`);
    }
    throw new Error(
      `CONFIG_FIELD_INVALID: 配置文件字段校验失败：${configFile}（共 ${fieldErrors.length} 处）\n${lines.join('\n')}`
    );
  }

  const configDir = path.dirname(configFile);

  // 未显式配置时使用统一默认路径（~/.ki/kb、~/.ki/backup，见 resolveDefaultDataPaths）
  const { dataDir: defaultDataDir, backupDir: defaultBackupDir } = resolveDefaultDataPaths();

  const dataDir = raw.dataDir
    ? expandPath(String(raw.dataDir), configDir)
    : defaultDataDir;

  const backupDir = raw.backupDir
    ? expandPath(String(raw.backupDir), configDir)
    : defaultBackupDir;

  // 【新增】vectorDir：默认 <用户数据根>/vector（zvec collection 目录）
  const vectorDir = raw.vectorDir
    ? expandPath(String(raw.vectorDir), configDir)
    : path.join(getKiDir(), 'vector');

  // 【新增】chatDir：会话存储根目录（REQ-20260924-001 · S02 §3.1）。
  // 独立于 kb/ 与 vectorDir：快照恢复/删除 Group 只操作 kb/，会话因此天然免疫（D4）。
  // ★ 默认值派生自 `dataDir`（见 resolveDefaultChatDir），不硬编码 `~/.ki`。
  const chatDir = raw.chatDir
    ? expandPath(String(raw.chatDir), configDir)
    : resolveDefaultChatDir(dataDir);

  // 【新增】llm：模型配置段（REQ-20260924-001 · S01 §3 + §9.1）。
  // ⚠️ 不给默认模型（D8）：缺失时留 undefined，由 resolveLlmStatus 判「未就绪」返回
  // enabled:false + CHAT_DISABLED（GET /api/chat/config 仍返回 200 + ok:true）。
  // apiKey 复用 resolveApiKey 预解析（与 embedding.apiKey 同款）：支持 ${ENV} 且集中一处解析规则。
  let llm: LlmConfig | undefined;
  if (raw.llm && typeof raw.llm === 'object' && !Array.isArray(raw.llm)) {
    const rl = raw.llm as Record<string, unknown>;
    llm = {
      baseURL: rl.baseURL ? String(rl.baseURL) : '',
      model: rl.model ? String(rl.model) : '',
      apiKey: resolveApiKey(rl.apiKey) ?? '',
      maxTokens: rl.maxTokens !== undefined ? Number(rl.maxTokens) : undefined,
      temperature: rl.temperature !== undefined ? Number(rl.temperature) : undefined,
      requestTimeoutMs: rl.requestTimeoutMs !== undefined ? Number(rl.requestTimeoutMs) : undefined,
      firstByteTimeoutMs: rl.firstByteTimeoutMs !== undefined ? Number(rl.firstByteTimeoutMs) : undefined,
      idleTimeoutMs: rl.idleTimeoutMs !== undefined ? Number(rl.idleTimeoutMs) : undefined,
      defaultSystemPrompt: rl.defaultSystemPrompt !== undefined ? String(rl.defaultSystemPrompt) : undefined,
      supportsImages: rl.supportsImages !== undefined ? Boolean(rl.supportsImages) : undefined,
      maxImagesPerMessage: rl.maxImagesPerMessage !== undefined ? Number(rl.maxImagesPerMessage) : undefined,
      maxImageBytes: rl.maxImageBytes !== undefined ? Number(rl.maxImageBytes) : undefined,
      supportsTools: rl.supportsTools !== undefined ? Boolean(rl.supportsTools) : undefined,
      kbDisclosureAck: rl.kbDisclosureAck !== undefined ? Boolean(rl.kbDisclosureAck) : undefined,
      contextChars: rl.contextChars !== undefined ? Number(rl.contextChars) : undefined,
      // REQ-20261016-001：思考级别（字段校验见 config-schema；此处只做形状归一化）
      reasoningEfforts: Array.isArray(rl.reasoningEfforts) ? rl.reasoningEfforts.map((v) => String(v)) : undefined,
      reasoningEffort: rl.reasoningEffort !== undefined ? String(rl.reasoningEffort) : undefined,
      // REQ-20261113-001：ki_ask 内层工具轮次上限（1~12；缺省由 ask-contract 提供）
      // ⚠️ 本段是**逐字段白名单拷贝**：新增 llm 字段必须同时加在这里，否则类型上有、
      //    运行时永远 undefined（2026-11-13 实测踩过：配置写了 askMaxRounds 却没生效）。
      askMaxRounds: rl.askMaxRounds !== undefined ? Number(rl.askMaxRounds) : undefined,
      // REQ-20261113-001 二期：短会话滑动 TTL（同上，**必须**加在这段白名单拷贝里）
      askSessionTtlMs: rl.askSessionTtlMs !== undefined ? Number(rl.askSessionTtlMs) : undefined,
      // REQ-20261116-003 S-01：短会话保留天数（同上白名单；漏了会"配置写了不生效"）
      askSessionRetainDays: rl.askSessionRetainDays !== undefined ? Number(rl.askSessionRetainDays) : undefined,
      // 2026-11-18：analysisDailyLimit 已取消，不再从配置读取（残留键由 schema 告警忽略）
    };
  }

  // 【新增】embedding：与默认合并，允许部分覆盖
  const rawEmbedding = (raw.embedding && typeof raw.embedding === 'object')
    ? raw.embedding as Record<string, unknown>
    : {};
  // scheduler 关系约束失败时必须能定位到文件：报错带上配置文件路径，
  // 否则用户只看到"某字段不能大于某字段"，不知道该改哪个文件（甚至不知道是配置问题）。
  let scheduler: EmbeddingSchedulerConfig;
  try {
    scheduler = normalizeEmbeddingScheduler(
      rawEmbedding.scheduler && typeof rawEmbedding.scheduler === 'object'
        ? rawEmbedding.scheduler as Partial<EmbeddingSchedulerConfig>
        : undefined,
    );
  } catch (err) {
    throw new Error(`配置文件 ${configFile} 的 embedding.scheduler 非法：${(err as Error).message}`);
  }
  const embedding: EmbeddingConfig = {
    provider: rawEmbedding.provider ? String(rawEmbedding.provider) : DEFAULT_EMBEDDING.provider,
    baseURL: rawEmbedding.baseURL ? String(rawEmbedding.baseURL) : DEFAULT_EMBEDDING.baseURL,
    model: rawEmbedding.model ? String(rawEmbedding.model) : DEFAULT_EMBEDDING.model,
    dimension: rawEmbedding.dimension !== undefined ? Number(rawEmbedding.dimension) : DEFAULT_EMBEDDING.dimension,
    apiKey: resolveApiKey(rawEmbedding.apiKey),
    queryTimeoutMs: rawEmbedding.queryTimeoutMs !== undefined
      ? Number(rawEmbedding.queryTimeoutMs)
      : DEFAULT_EMBEDDING.queryTimeoutMs,
    scheduler,
  };

  const rawVector = raw.vector && typeof raw.vector === 'object'
    ? raw.vector as Record<string, unknown>
    : {};
  const rawOptimize = rawVector.optimize && typeof rawVector.optimize === 'object'
    ? rawVector.optimize as Record<string, unknown>
    : {};
  const vector: VectorResourceConfig = {
    maxOpenCollections: rawVector.maxOpenCollections !== undefined
      ? Number(rawVector.maxOpenCollections)
      : DEFAULT_VECTOR_RESOURCES.maxOpenCollections,
    // S-01（REQ-20261009-003）：索引整理口径（缺省沿用 DEFAULT_VECTOR_RESOURCES.optimize）
    optimize: {
      enabled: rawOptimize.enabled !== undefined ? rawOptimize.enabled !== false : true,
      ...(rawOptimize.concurrency !== undefined ? { concurrency: Number(rawOptimize.concurrency) } : {}),
      timeoutMs: rawOptimize.timeoutMs !== undefined
        ? Number(rawOptimize.timeoutMs)
        : DEFAULT_VECTOR_RESOURCES.optimize?.timeoutMs,
    },
  };

  // 【新增】scopeMode：仅接受 'strict'，其余（含缺省/非法值）一律归为 'default'
  const scopeMode: 'default' | 'strict' = raw.scopeMode === 'strict' ? 'strict' : 'default';

  // mcp.http：监听地址/端口/allowedHosts + 开关类字段（token 不从配置读取）
  //
  // ★ 每个新字段都必须在这里**显式赋值**。历史坑：`localAdmin` 在 schema 有定义、
  //   类型有字段、消费端（mcp-server）有读取，唯独本解析块从未赋值 → 写进 YAML 静默无效，
  //   只有命令行 `--no-local-admin` 生效，而 docs 却声称配置可关。
  //   布尔值只在「确实是布尔」时采信：字符串 "false" 已由 schema 校验拦下，此处不做宽松转换，
  //   避免把非法值悄悄当成 true/false。
  let mcp: McpConfig | undefined;
  if (raw.mcp && typeof raw.mcp === 'object') {
    const rawMcp = raw.mcp as Record<string, unknown>;
    if (rawMcp.http && typeof rawMcp.http === 'object') {
      const h = rawMcp.http as Record<string, unknown>;
      mcp = {
        http: {
          host: h.host ? String(h.host) : undefined,
          port: h.port !== undefined ? Number(h.port) : undefined,
          allowedHosts: Array.isArray(h.allowedHosts)
            ? (h.allowedHosts as unknown[]).map(String)
            : undefined,
          localAdmin: typeof h.localAdmin === 'boolean' ? h.localAdmin : undefined,
          uploadApi: typeof h.uploadApi === 'boolean' ? h.uploadApi : undefined,
          // 同一条纪律：schema 加了字段必须在这里同步赋值，否则「配置写了、校验过了、消费端永远 undefined」
          downloadApi: typeof h.downloadApi === 'boolean' ? h.downloadApi : undefined,
          uploadMaxBytes: h.uploadMaxBytes !== undefined ? Number(h.uploadMaxBytes) : undefined,
          // ⚠️ schema 加了字段必须在这里同步赋值，否则「配置写了、校验过了、消费端永远 undefined」
          //（`localAdmin` 曾长期静默失效就是这个成因，见 config-schema.ts 同处注释）
          publicUrl: h.publicUrl ? String(h.publicUrl) : undefined,
          // 非法值按「未配置」处理（回落 forbid）：与 publicUrl 的「配置写错不拖垮服务」同风格
          hostReject: h.hostReject === 'drop' ? 'drop' : h.hostReject === 'forbid' ? 'forbid' : undefined,
        },
      };
    }
  }

  const scopes: Record<string, ScopeConfig> = {};
  if (raw.scopes && typeof raw.scopes === 'object') {
    for (const [name, sc] of Object.entries(raw.scopes as Record<string, unknown>)) {
      if (sc && typeof sc === 'object') {
        const s = sc as Record<string, unknown>;
        const ws = s.wikiSync as Record<string, unknown> | undefined;
        // 【新增】clean 配置（REQ-06/07）
        let clean: CleanConfig | undefined;
        if (s.clean && typeof s.clean === 'object') {
          const c = s.clean as Record<string, unknown>;
          const cRules = c.rules && typeof c.rules === 'object' ? c.rules as Record<string, unknown> : undefined;
          clean = {
            enabled: c.enabled !== false,  // 默认 true
            rules: cRules ? {
              bom: cRules.bom !== false,
              frontmatter: cRules.frontmatter !== false,
              htmlComment: cRules.htmlComment !== false,
              mermaid: cRules.mermaid !== false,
              codePath: cRules.codePath !== false,
              codeBlock: cRules.codeBlock !== false,
              emptyChunk: cRules.emptyChunk !== false,
              keepShortSamples: cRules.keepShortSamples !== false,
            } : undefined,
            hooks: Array.isArray(c.hooks) ? (c.hooks as unknown[]).map(String) : undefined,
          };
        }
        // 【新增】import 配置（REQ-08；batch 为 S0-3 增补）
        let imp: ImportConfig | undefined;
        if (s.import && typeof s.import === 'object') {
          const im = s.import as Record<string, unknown>;
          // batch 数值防御：NaN/Infinity/非法字符串/空串一律视为未配置（回落默认预算），
          // 不得进入 resolveImportBudget 的 ≤0=显式关闭分支（否则笔误会静默拆掉护栏；
          // 显式关闭仍用数值 0 / 负数表达）
          const batchNum = (v: unknown): number | undefined => {
            if (v === undefined || v === null) return undefined;
            if (typeof v === 'string' && v.trim() === '') return undefined;
            const n = Number(v);
            return Number.isFinite(n) ? n : undefined;
          };
          imp = {
            extensions: Array.isArray(im.extensions) ? (im.extensions as unknown[]).map(String) : undefined,
            maxFileSize: im.maxFileSize !== undefined ? Number(im.maxFileSize) : undefined,
            ...(im.batch && typeof im.batch === 'object' ? {
              batch: {
                maxBatchFiles: batchNum((im.batch as Record<string, unknown>).maxBatchFiles),
                maxBatchBytes: batchNum((im.batch as Record<string, unknown>).maxBatchBytes),
                maxBatchChunks: batchNum((im.batch as Record<string, unknown>).maxBatchChunks),
              },
            } : {}),
          };
        }
        scopes[name] = {
          kbDir: s.kbDir ? expandPath(String(s.kbDir), configDir) : undefined,
          wikiSync: ws ? {
            enabled: ws.enabled !== false,  // 默认 true
            // 相对路径已由 config-schema 的 absolutePath 在校验阶段拒绝（CONFIG_FIELD_INVALID），
            // 这里只剩「绝对路径」与「~ / $HOME 前缀」两种形态，expandPath 只做前缀展开。
            // 纯空白按「未配置」处理：schema 的 string 分支已告警「将按未配置处理」，若这里用
            // truthy 判断，空白串会被 path.resolve 拼成一个带空格的目录，与告警文案不符。
            sourceDir: ws.sourceDir && String(ws.sourceDir).trim()
              ? expandPath(String(ws.sourceDir), configDir)
              : undefined,
            autoBackfill: ws.autoBackfill !== false,  // 默认 true
          } : undefined,
          clean,
          import: imp,
        };
      }
    }
  }

  // REQ-20261029-001：只读名单归一化（顶层节点；非法项丢弃并告警，不阻断加载）
  const scopeReadonly = normalizeScopeReadonly(raw.scopeReadonly);

  /*
   * 2026-11-27：图集库映射段。
   * ★ 与 `localAdmin` / `recall` 同一条纪律：schema 有字段、这里不赋值 = 运行时永远 undefined。
   *   本块只搬运原始值，合法性（scope 名 / 环）由 `scope-map.ts::resolveAtlasMap` 判定。
   */
  const rawAtlas = (raw.atlas && typeof raw.atlas === 'object' && !Array.isArray(raw.atlas))
    ? raw.atlas as Record<string, unknown>
    : undefined;
  const atlas: AtlasConfig | undefined = rawAtlas
    ? {
        suffix: rawAtlas.suffix !== undefined ? String(rawAtlas.suffix) : undefined,
        mappings: (rawAtlas.mappings && typeof rawAtlas.mappings === 'object' && !Array.isArray(rawAtlas.mappings))
          ? Object.fromEntries(
              Object.entries(rawAtlas.mappings as Record<string, unknown>)
                .filter(([, v]) => typeof v === 'string'),
            ) as Record<string, string>
          : undefined,
      }
    : undefined;

  /*
   * REQ-20261118-003：`ki_recall` 预算段。
   * ⚠️ 与 `llm` 段同样易踩的坑：这里必须**逐字段白名单拷贝**，类型上有而这里漏了 = 运行时永远 undefined
   *    （2026-11-13 在 `askMaxRounds` 上实测踩过一次）。
   */
  const rawRecall = (raw.recall && typeof raw.recall === 'object' && !Array.isArray(raw.recall))
    ? raw.recall as Record<string, unknown>
    : undefined;
  const recall: RecallConfig | undefined = rawRecall
    ? {
        throttlePerMinute: rawRecall.throttlePerMinute !== undefined ? Number(rawRecall.throttlePerMinute) : undefined,
        hardTimeoutMs: rawRecall.hardTimeoutMs !== undefined ? Number(rawRecall.hardTimeoutMs) : undefined,
      }
    : undefined;

  /*
   * REQ-20261208-001 · S-02：AI 沉淀的 wiki 根目录。
   * 与 `scopes[x].wikiSync.sourceDir` 一样按「配置文件所在目录」展开相对路径 ——
   * 但语义不同：这里是**所有** sink 库的父目录，落点再拼一个 `{原库}-wiki`。
   */
  const rawWikiSink = (raw.wikiSink && typeof raw.wikiSink === 'object' && !Array.isArray(raw.wikiSink))
    ? raw.wikiSink as Record<string, unknown>
    : undefined;
  const wikiSink: WikiSinkConfig | undefined = rawWikiSink
    ? {
        rootDir: typeof rawWikiSink.rootDir === 'string' && rawWikiSink.rootDir.trim()
          ? expandPath(rawWikiSink.rootDir.trim(), path.dirname(configFile))
          : undefined,
      }
    : undefined;

  /**
   * REQ-20261204-001 · S-05：wiki 回写与数据源双向互斥（先有数据源 → 后配 wikiSync）。
   *
   * ★ 必须放在 `dataDir` 展开**之后**：`validateConfigFields(raw)` 拿到的 dataDir 是
   *   未展开的原始值（可能缺失 / 含 `~` / 相对路径），在那里推算数据目录会静默失效。
   *   此处 `dataDir` 已是绝对路径，`scopes` 也已完成归一化。
   */
  {
    const mutexErrors: ConfigIssue[] = [];
    checkWikiDatasourceMutexOnLoad(
      { dataDir, scopes: scopes as Record<string, { kbDir?: string; wikiSync?: { enabled?: boolean; sourceDir?: string } } | null | undefined> },
      (p, message) => mutexErrors.push({ path: p, message }),
    );
    if (mutexErrors.length > 0) {
      const lines = mutexErrors.map((e) => `  - ${e.path}：${e.message}`);
      throw new Error(
        `CONFIG_FIELD_INVALID: 配置文件字段校验失败：${configFile}（共 ${mutexErrors.length} 处）\n${lines.join('\n')}`,
      );
    }
  }

  return {
    dataDir, backupDir, vectorDir, embedding, scopeMode, scopes, scopeReadonly, atlas, vector, mcp, llm, chatDir, recall, wikiSink,
    _fieldWarnings: fieldWarns,
    _configPath: configFile,
  };
}

// ─── 内置默认值 ───

function buildDefaults(): KiConfig {
  const { dataDir, backupDir } = resolveDefaultDataPaths();
  return {
    dataDir,
    backupDir,
    vectorDir: path.join(getKiDir(), 'vector'),
    embedding: { ...DEFAULT_EMBEDDING, scheduler: { ...DEFAULT_EMBEDDING_SCHEDULER } },
    vector: { ...DEFAULT_VECTOR_RESOURCES },
    scopeMode: 'default',
    scopes: {},
    scopeReadonly: [],
    // llm 刻意不给默认值（D8）：无配置即"未配置"，由 resolveLlmStatus 判 CHAT_DISABLED。
    // chatDir 给默认值（会话目录是纯本地路径，无需用户配置即可工作），★ 基准派生自 dataDir。
    chatDir: resolveDefaultChatDir(dataDir),
  };
}

// ─── 辅助函数 ───

/**
 * 获取指定 scope 的数据目录
 * 优先使用 scope 级 kbDir（自动拼接 kb/{scope} 子目录，避免污染源码目录），
 * fallback 到全局 dataDir/{scope}
 */
export function getScopeDataDir(config: KiConfig, scope: string): string {
  const sc = config.scopes[scope];
  if (sc?.kbDir) return path.join(sc.kbDir, 'kb', scope);
  return path.join(config.dataDir, scope);
}

/**
 * 获取备份根目录
 */
export function getBackupDir(config: KiConfig): string {
  return config.backupDir;
}

/**
 * 获取指定 scope 的 wikiSync 配置
 */
export function getScopeWikiSync(config: KiConfig, scope: string): WikiSyncConfig | null {
  return config.scopes[scope]?.wikiSync ?? null;
}

/**
 * AI 沉淀的 wiki 根目录（**唯一解析入口**）。
 *
 * 缺省刻意放在 `dataDir` **同级**（`{dataDir}/../ki-wiki`）而不是 `dataDir` 内：
 * `ki backup` 会打包 `dataDir`，而沉淀 wiki 是「永久 wiki」，体积大且用户应自行 git/外部备份
 * （设计 R13）。放进 dataDir 会让备份无故膨胀，也让「备份恢复」把 wiki 一起回滚。
 */
export function resolveWikiSinkRootDir(config: KiConfig): string {
  if (config.wikiSink?.rootDir) return path.resolve(config.wikiSink.rootDir);
  return path.resolve(config.dataDir, '..', 'ki-wiki');
}

/**
 * 【新增】获取指定 scope 的 clean 配置（无配置返回 null，调用方用默认值）
 */
export function getScopeCleanConfig(config: KiConfig, scope: string): CleanConfig | null {
  return config.scopes[scope]?.clean ?? null;
}

/**
 * 【新增】获取指定 scope 的 import 配置（无配置返回 null，调用方用默认值）
 */
export function getScopeImportConfig(config: KiConfig, scope: string): ImportConfig | null {
  return config.scopes[scope]?.import ?? null;
}

// ─── 只读 scope 名单（REQ-20261029-001） ───

/**
 * 归一化只读名单：trim + 去重（保序）+ 丢弃非字符串/空项。
 *
 * 丢弃非法项而不是抛错：配置手改出错不应让整个 daemon 起不来
 * （与 parseAndExpand 其余字段"告警不阻断"的口径一致）。
 */
function normalizeScopeReadonly(input: unknown): string[] {
  if (input === undefined || input === null) return [];
  if (!Array.isArray(input)) {
    process.stderr.write('警告：配置 scopeReadonly 不是数组，已按空名单处理（"只读"保护不会生效）\n');
    return [];
  }
  const out: string[] = [];
  const seen = new Set<string>();
  let dropped = 0;
  for (const item of input) {
    if (typeof item !== 'string') { dropped += 1; continue; }
    const name = item.trim();
    if (!name) { dropped += 1; continue; }
    if (seen.has(name)) continue;
    seen.add(name);
    out.push(name);
  }
  if (dropped > 0) {
    process.stderr.write(`警告：配置 scopeReadonly 有 ${dropped} 个非法/空项已被忽略\n`);
  }
  return out;
}

/**
 * 只读原因：
 * - `datasource`：存在 `datasource.json`（登记了数据源，自动锁定）
 * - `manual`：在 `config.scopeReadonly` 手工名单中
 */
export type ScopeReadonlyReason = 'datasource' | 'manual';

const DATASOURCE_RECORD_FILE = 'datasource.json';

/**
 * 该 scope 是否配置了**可用**的 wiki 回写。
 *
 * 口径与 `wiki-mutex.ts::hasUsableWikiSync` 一致（`enabled !== false` 且 `sourceDir` 非空），
 * 此处内联是为了避免 `config.ts ↔ wiki-mutex.ts` 的循环依赖（后者 import 本文件的 getScopeWikiSync）。
 */
export function hasUsableWikiSyncConfig(config: KiConfig, scope: string): boolean {
  const ws = config.scopes?.[scope]?.wikiSync;
  if (!ws || ws.enabled === false) return false;
  return typeof ws.sourceDir === 'string' && ws.sourceDir.trim() !== '';
}

/**
 * 该 scope 是否存在数据源登记（只判 `<数据目录>/datasource.json` 文件存在，不解析内容）。
 * 与 `wiki-mutex.ts::hasDatasource` 同口径；容错返回 false（scope 名非法由调用链自行校验）。
 */
export function hasDatasourceRecord(config: KiConfig, scope: string): boolean {
  // 与 validateScope 同口径：非法 scope 名（含路径分隔符 / ..）直接按「无数据源」处理，
  // 避免把检查落到数据目录之外（与 wiki-mutex.hasDatasource 的容错语义一致）。
  if (!/^[a-zA-Z0-9_-]+$/.test(scope)) return false;
  try {
    return fs.existsSync(path.join(getScopeDataDir(config, scope), DATASOURCE_RECORD_FILE));
  } catch {
    return false;
  }
}

/**
 * 只读原因（单一判定实现）。返回值：
 * - `null` = 可写
 * - `'datasource'` = 有数据源，自动锁定（存在可用 wiki 回写时否决为可写）
 * - `'manual'` = 手工名单（`config.scopeReadonly`）
 *
 * 规则（REQ-20261222-001）：
 * 1. 存在 `datasource.json` → 只读（原因 datasource；数据源存在期间禁止解除）；
 * 2. 存在可用 wiki 回写（`wikiSync.enabled !== false && sourceDir` 非空）→ 否决手工只读（自动解除）；
 * 3. 命中 `scopeReadonly` 名单 → 只读（原因 manual）；
 * 4. 其余 → 可写。
 *
 * 手工修改 config.yaml 删名单无法绕过：只要 `datasource.json` 存在即派生只读。
 */
export function scopeReadonlyReason(config: KiConfig, scope: string): ScopeReadonlyReason | null {
  if (!scope) return null;
  // 1. 数据源优先：只要存在 datasource.json 即派生只读（wiki 回写与数据源互斥由加载期/写入期校验保证）
  if (hasDatasourceRecord(config, scope)) return 'datasource';
  // 2. 存在可用 wiki 回写 → 否决手工只读与数据源解锁（移除数据源后配置 wiki 自动解除）
  if (hasUsableWikiSyncConfig(config, scope)) return null;
  // 3. 手工只读名单（手工构造的 config 可能没有该字段：缺省 = 无只读库）
  return (config.scopeReadonly ?? []).includes(scope) ? 'manual' : null;
}

/**
 * 该 scope 是否只读 —— **唯一判定入口**（门禁、scope list、前端展示都走这里）。
 *
 * scope 为空串一律 false；大小写敏感（与 `validateScope` 一致，不做模糊匹配）。
 * ⚠️ 调用方若需要"读配置失败时的安全语义"，注意 `loadConfig` 会沿用 last-known-good，
 * 其 `scopeReadonly` 仍是上次成功解析的名单 ⇒ 保护不会因配置损坏而自动放开。
 */
export function isScopeReadonly(config: KiConfig, scope: string): boolean {
  return scopeReadonlyReason(config, scope) !== null;
}

/** 只读名单副本（供 `ki scope list` / 前端展示，避免调用方直接改内部数组） */
export function getScopeReadonlyScopes(config: KiConfig): string[] {
  return [...config.scopeReadonly];
}

/** 默认格式白名单：.md（REQ-08，可通过 `scopes.<scope>.import.extensions` 扩展） */
export const DEFAULT_EXTENSIONS = ['.md'];

/**
 * scope 的导入扩展名白名单 —— **唯一解析入口**。
 *
 * 导入扫描（run）、候选重算（prune）、数据源 add 校验、上传校验必须共用：
 * 各自写一份会让两次扫描的文件集合不同 ⇒ 候选漂移 + token 恒失配。
 * 先例：`/api/import/prune` 曾用默认 `.md`，放宽过 `.mdx` 的 scope 会把仍在本地
 * 的大批文件判成「已删除」（2026-10-20 code review Q2，P0）。
 */
export function resolveImportExtensions(config: KiConfig, scope: string): string[] {
  return getScopeImportConfig(config, scope)?.extensions ?? DEFAULT_EXTENSIONS;
}

/**
 * 【新增】获取 zvec collection 目录
 */
export function getVectorDir(config: KiConfig): string {
  return config.vectorDir;
}

/**
 * 【新增】获取 embedding 配置
 */
export function getEmbeddingConfig(config: KiConfig): EmbeddingConfig {
  return config.embedding;
}

/**
 * 【新增】获取 scope 护栏模式（默认 'default'）
 */
export function getScopeMode(config: KiConfig): 'default' | 'strict' {
  return config.scopeMode;
}

/**
 * 【新增】scope 护栏解析（S-01 §3.5 / S-06 §3.5 N19）
 *   - default 档：scope 缺省/空 → 'default'，任意值放行（zvec 自动建）
 *   - strict 档：必须显式传非空 scope，且必须在 config.scopes 白名单内，否则抛错（fail-loud）
 * 注：字符集合法性由 scope.ts::validateScope 负责，本函数只管模式策略，不做字符校验。
 * @throws Error strict 档下未传或未注册 scope 时
 */
export function resolveScope(config: KiConfig, scope?: string): string {
  const trimmed = scope?.trim();
  if (getScopeMode(config) === 'strict') {
    if (!trimmed) {
      throw new Error('scopeMode=strict：必须显式传入 scope 参数');
    }
    if (!Object.prototype.hasOwnProperty.call(config.scopes, trimmed)) {
      const known = Object.keys(config.scopes);
      throw new Error(
        `unknown scope: "${trimmed}"（scopeMode=strict）。已注册 scope：${known.length ? known.join(', ') : '（无，请先在配置 scopes 中注册）'}`
      );
    }
    return trimmed;
  }
  return trimmed || 'default';
}

// ─── 配置写回（scope delete 用：移除 scopes 条目） ───

export interface RemoveScopeResult {
  removed: boolean;
  configPath?: string;
  reason?: string;
}

/**
 * 从配置文件的 scopes 中移除指定 scope 条目（尽力而为）。
 * - 无配置文件 / scope 不在 scopes 中 → removed:false（非错误，default 档下 scopes 常为空）
 * - YAML：用 Document API 保留注释与格式
 * - JSON：解析后删除并写回
 * 写回后清除配置缓存（resetConfigCache）。
 */
export function removeScopeFromConfigFile(scope: string): RemoveScopeResult {
  const config = loadConfig();
  const configPath = config._configPath;
  if (!configPath || !fs.existsSync(configPath)) {
    return { removed: false, reason: '未找到配置文件，无 scopes 条目可移除' };
  }
  const ext = path.extname(configPath).toLowerCase();
  const text = fs.readFileSync(configPath, 'utf-8');

  if (ext === '.yaml' || ext === '.yml') {
    const doc = YAML.parseDocument(text);
    if (!doc.hasIn(['scopes', scope])) {
      return { removed: false, configPath, reason: `配置 scopes 中无 "${scope}"` };
    }
    doc.deleteIn(['scopes', scope]);
    atomicWriteConfig(configPath, doc.toString());
    resetConfigCache();
    return { removed: true, configPath };
  }

  // JSON
  const parsed = JSON.parse(text) as Record<string, unknown>;
  const scopes = (parsed.scopes && typeof parsed.scopes === 'object')
    ? parsed.scopes as Record<string, unknown>
    : null;
  if (!scopes || !(scope in scopes)) {
    return { removed: false, configPath, reason: `配置 scopes 中无 "${scope}"` };
  }
  delete scopes[scope];
  atomicWriteConfig(configPath, JSON.stringify(parsed, null, 2) + '\n');
  resetConfigCache();
  return { removed: true, configPath };
}

// ─── 配置写回（scope readonly 用：增删只读名单） ───

export type SetScopeReadonlyResult =
  | { ok: true; scope: string; readonly: boolean; changed: boolean; configPath: string }
  | { ok: false; error: string; code: 'NO_CONFIG_FILE' | 'WRITE_FAILED' | 'BAD_SCOPE' };

/**
 * 写后抬 mtime（D9 兜底）。
 *
 * `loadConfig` 以 `mtimeMs + size` 判缓存新鲜度：`[a-docs]`→`[b-docs]` 是**等长改写**，
 * size 不变，若落在同一毫秒内就会命中旧指纹 ⇒ 只读静默失效。mtime 刻意设为 1 秒后，
 * 保证指纹必然变化；后续任何 rename 写入都会覆盖该时间戳，无持久副作用。
 */
function bumpConfigMtime(configPath: string): void {
  try {
    const now = new Date();
    fs.utimesSync(configPath, now, new Date(now.getTime() + 1000));
  } catch {
    /* 抬时间戳失败不影响正确性：daemon 侧由 op 内 resetConfigCache 保证 */
  }
}

function nextScopeReadonlyList(list: string[], scope: string, readonly: boolean): string[] {
  const set = new Set(list);
  if (readonly) set.add(scope);
  else set.delete(scope);
  return [...set];
}

/**
 * 设置 / 解除某 scope 的只读状态（写配置文件 + 失效缓存）。
 *
 * 与 `removeScopeFromConfigFile` 同范式：YAML 走 Document API 保留注释、JSON 走解析写回，
 * 均通过 `atomicWriteConfig`（临时文件 + rename + 保留原 mode）。
 *
 * ⚠️ 无配置文件时 **fail-loud**（返回 `NO_CONFIG_FILE`），不静默成功、不自动建文件：
 * 否则用户会以为"设上了"，重启后又消失。
 */
export function setScopeReadonlyInConfigFile(scope: string, readonly: boolean): SetScopeReadonlyResult {
  const name = scope?.trim();
  if (!name) return { ok: false, code: 'BAD_SCOPE', error: 'scope 不能为空' };

  const config = loadConfig();
  const configPath = config._configPath;
  if (!configPath || !fs.existsSync(configPath)) {
    return {
      ok: false,
      code: 'NO_CONFIG_FILE',
      error: '未找到配置文件，无处记录只读状态；请先执行 ki config init',
    };
  }

  // changed 语义 = 「只读状态是否真的变化」（与既有契约一致；派生只读库写 --on 状态未变）
  const wasReadonly = isScopeReadonly(config, name);
  const ext = path.extname(configPath).toLowerCase();
  try {
    const text = fs.readFileSync(configPath, 'utf-8');

    if (ext === '.yaml' || ext === '.yml') {
      const doc = YAML.parseDocument(text);
      const current = (doc.toJS() as Record<string, unknown> | null)?.scopeReadonly;
      const list = Array.isArray(current) ? current.filter((v): v is string => typeof v === 'string') : [];
      const next = nextScopeReadonlyList(list, name, readonly);
      // 名单清空时删节点，避免留下 `scopeReadonly: []` 噪声
      if (next.length === 0) doc.delete('scopeReadonly');
      else doc.set('scopeReadonly', next);
      atomicWriteConfig(configPath, doc.toString());
    } else {
      const parsed = JSON.parse(text) as Record<string, unknown>;
      const current = parsed.scopeReadonly;
      const list = Array.isArray(current) ? current.filter((v): v is string => typeof v === 'string') : [];
      const next = nextScopeReadonlyList(list, name, readonly);
      if (next.length === 0) delete parsed.scopeReadonly;
      else parsed.scopeReadonly = next;
      atomicWriteConfig(configPath, JSON.stringify(parsed, null, 2) + '\n');
    }

    resetConfigCache();
    bumpConfigMtime(configPath);
    return { ok: true, scope: name, readonly, changed: wasReadonly !== readonly, configPath };
  } catch (err) {
    return { ok: false, code: 'WRITE_FAILED', error: (err as Error).message };
  }
}

/**
 * 原子写配置文件（临时文件 + rename），并保留原文件权限。
 *
 * 两个理由：
 *  1. 直接 writeFileSync 会让并发的 daemon（loadConfig 现在每次 statSync + 按需重读）
 *     有机会读到**半截文件** → YAML 解析失败 → 沿用 last-known-good 并告警，
 *     看起来像“配置坏了”，实际只是写入未完成。同目录 rename 是原子的，消除该窗口。
 *  2. rename 会用临时文件的权限覆盖目标，而配置可能含 apiKey 明文；
 *     原本 0600 的文件被改成默认 0644 就是密钥泄露，故必须显式沿用原 mode。
 */
export function atomicWriteConfig(configPath: string, content: string): void {
  const tmp = `${configPath}.tmp-${process.pid}`;
  let mode: number | undefined;
  try {
    mode = fs.statSync(configPath).mode & 0o777;
  } catch {
    /* 目标不存在（首次创建）：用 writeFileSync 默认权限 */
  }
  try {
    fs.writeFileSync(tmp, content, mode !== undefined ? { encoding: 'utf-8', mode } : 'utf-8');
    fs.renameSync(tmp, configPath);
  } catch (err) {
    try { fs.rmSync(tmp, { force: true }); } catch { /* 临时文件残留无害 */ }
    throw err;
  }
}

// ─── 配置写回（AI 沉淀用：给 scope 开 wikiSync） ───

export type SetScopeWikiSyncResult =
  | { ok: true; scope: string; changed: boolean; configPath: string; unlockedReadonly?: boolean }
  | { ok: false; error: string; code: 'NO_CONFIG_FILE' | 'WRITE_FAILED' | 'BAD_SCOPE' | 'ADD_DATASOURCE_CONFLICT' };

/**
 * 给 scope 写入 / 覆盖 `wikiSync` 段（AI 沉淀自动建 `{原库}-wiki` 时用）。
 *
 * 与 `setScopeReadonlyInConfigFile` 同范式：YAML 走 Document API **保留注释**、
 * JSON 走解析写回，均经 `atomicWriteConfig`（临时文件 + rename + 沿用 mode）。
 *
 * 三条硬约束（缺一条就会在真机上表现为「配置看起来改了，但写回仍失败」）：
 *   1. **无配置文件 → fail-loud**（`NO_CONFIG_FILE`）：不自动建文件，不静默成功；
 *   2. 写后必须 `resetConfigCache()` + `bumpConfigMtime()`：前者让本进程立刻看到新值，
 *      后者防「等长改写落在同一毫秒」时别的进程按 mtime+size 命中旧缓存；
 *   3. 只写 `enabled` / `sourceDir` / `autoBackfill` 三个键，不把整个 `scopes[scope]`
 *      覆盖掉（那里还有 import/clean/kbDir 等用户配置）。
 */
export function setScopeWikiSyncInConfigFile(scope: string, wikiSync: WikiSyncConfig): SetScopeWikiSyncResult {
  const name = scope?.trim();
  if (!name) return { ok: false, code: 'BAD_SCOPE', error: 'scope 不能为空' };

  const config = loadConfig();
  const configPath = config._configPath;
  if (!configPath || !fs.existsSync(configPath)) {
    return {
      ok: false,
      code: 'NO_CONFIG_FILE',
      error: '未找到配置文件，无处记录 wiki 回写配置；请先执行 ki config init',
    };
  }

  // 只保留契约内的三个键：调用方多传字段不应被写进用户的 config.yaml
  const normalized: WikiSyncConfig = {
    enabled: wikiSync.enabled !== false,
    ...(wikiSync.sourceDir !== undefined ? { sourceDir: wikiSync.sourceDir } : {}),
    ...(wikiSync.autoBackfill !== undefined ? { autoBackfill: wikiSync.autoBackfill } : {}),
  };
  const before = getScopeWikiSync(config, name);
  // REQ-20261222-001：写入**可用** wiki 回写即解除该 scope 的只读锁定（移除 scopeReadonly 名单条目）。
  // 不可用（enabled:false / 空 sourceDir）不解除 —— 与 isScopeReadonly 的否决口径一致。
  const unlocksReadonly = normalized.enabled !== false
    && typeof normalized.sourceDir === 'string' && normalized.sourceDir.trim() !== '';
  // 写前互斥校验：数据源仍存在时拒绝写入可用 wikiSync（否则「两者并存」会让加载期互斥校验报错、配置回退）
  if (unlocksReadonly && hasDatasourceRecord(config, name)) {
    return {
      ok: false,
      code: 'ADD_DATASOURCE_CONFLICT',
      error: `scope "${name}" 已配置数据源，不能同时配置 wiki 回写；请先移除数据源（ki datasource remove --scope ${name} --yes）`,
    };
  }
  const wasInReadonlyList = (config.scopeReadonly ?? []).includes(name);
  const removedFromReadonlyList = unlocksReadonly && wasInReadonlyList;
  const changed = JSON.stringify(before) !== JSON.stringify(normalized) || removedFromReadonlyList;

  const ext = path.extname(configPath).toLowerCase();
  try {
    const text = fs.readFileSync(configPath, 'utf-8');

    if (ext === '.yaml' || ext === '.yml') {
      const doc = YAML.parseDocument(text);
      // `setIn` 会自动补齐缺失的中间层级（scopes / scopes[name]），不会覆盖兄弟键
      doc.setIn(['scopes', name, 'wikiSync'], normalized);
      if (unlocksReadonly) {
        const current = (doc.toJS() as Record<string, unknown> | null)?.scopeReadonly;
        const list = Array.isArray(current) ? current.filter((v): v is string => typeof v === 'string') : [];
        const next = nextScopeReadonlyList(list, name, false);
        if (next.length === 0) doc.delete('scopeReadonly');
        else doc.set('scopeReadonly', next);
      }
      atomicWriteConfig(configPath, doc.toString());
    } else {
      const parsed = JSON.parse(text) as Record<string, unknown>;
      const scopes = (parsed.scopes && typeof parsed.scopes === 'object' && !Array.isArray(parsed.scopes))
        ? parsed.scopes as Record<string, unknown>
        : (parsed.scopes = {} as Record<string, unknown>);
      const entry = (scopes[name] && typeof scopes[name] === 'object' && !Array.isArray(scopes[name]))
        ? scopes[name] as Record<string, unknown>
        : (scopes[name] = {} as Record<string, unknown>);
      entry.wikiSync = normalized;
      if (unlocksReadonly) {
        const current = parsed.scopeReadonly;
        const list = Array.isArray(current) ? current.filter((v): v is string => typeof v === 'string') : [];
        const next = nextScopeReadonlyList(list, name, false);
        if (next.length === 0) delete parsed.scopeReadonly;
        else parsed.scopeReadonly = next;
      }
      atomicWriteConfig(configPath, JSON.stringify(parsed, null, 2) + '\n');
    }

    resetConfigCache();
    bumpConfigMtime(configPath);
    return { ok: true, scope: name, changed, configPath, ...(removedFromReadonlyList ? { unlockedReadonly: true } : {}) };
  } catch (err) {
    return { ok: false, code: 'WRITE_FAILED', error: (err as Error).message };
  }
}
