/**
 * rules/types.ts —— AI 规则的领域类型、常量与错误码（S-01 · 规则内核）。
 *
 * 设计锚点：`.requirements/ai-rules/AI_RULES_S01_KERNEL_DESIGN.md` §4 数据模型、§5.3 容量口径
 *
 * 全局约束：
 *   · 规则是 AI 行为配置，**不进 KB 向量、不随 KB 快照**；
 *   · 视图不落盘，只按物理 scope 存；
 *   · `source='ai'` 的 `expiresAt` 恒为 `null`（1 天是淘汰年龄，不是 TTL）；
 *   · 读路径只做内存过滤，写路径必须持锁。
 */

/** 规则来源：人写 / Agent 写 */
export type RuleSource = 'human' | 'ai';

/**
 * 一条规则的完整记录。
 * 设计锚点：§4.1 持久化结构
 */
export interface RuleRecord {
  /** `r_<8hex>`；导入时重新生成，避免跨库碰撞 */
  id: string;
  /** 物理 scope 名（目录名）；视图不落盘 */
  scope: string;
  /** 1~200 字符（中文按 1 字） */
  text: string;
  /** human = 人写；ai = Agent 写 */
  source: RuleSource;
  /** ISO 8601；仅 human 使用，null = 永久；ai 恒为 null */
  expiresAt: string | null;
  /** ISO 8601 */
  createdAt: string;
  /** ISO 8601 */
  updatedAt: string;
  /** `user:<id>` | `token:<id>` | `system` */
  createdBy: string;
  /** 展示名（仅内置条目使用；普通规则不落该字段） */
  name?: string;
  /**
   * 内置条目（随代码发布的全局规则，落 `__global__`）：
   * 不可删除、可禁用、可改内容（`edited` 标记）、可恢复默认；
   * 不占用户 2000 字全局配额，也不占 4000 字注入总预算。
   */
  builtin?: boolean;
  /** 内置条目的启停开关（默认 true；禁用只不参与注入，记录保留） */
  enabled?: boolean;
  /**
   * 内置条目是否被用户改过（与 `PromptSkill.edited` 同一语义）：
   * false = 跟随代码默认文案升级；true = 保留用户文案；undefined = 历史数据，读取时按内容判定。
   */
  edited?: boolean;
}

/** `{chatDir}/scope-rules.json` 的落盘形状 */
export interface RulesFile {
  version: 1;
  rules: RuleRecord[];
}

/** 读取并处理后的结果：按 scope 分组、已过滤/排序，未截断前统计 */
export interface LoadedRules {
  /** 已过滤、已排序；key 为物理 scope */
  byScope: Record<string, RuleRecord[]>;
  /** 截断前总条数 */
  total: number;
  /** 被 2000 字上限截掉的条数 */
  truncated: number;
  /** 实际注入字符数（只算规则正文） */
  chars: number;
}

/** 当前规则文件版本；不识别时读降级为空、写拒绝覆盖 */
export const RULES_FILE_VERSION = 1 as const;

/**
 * 全局规则的作用域哨兵值。
 *
 * 为什么复用 `__global__`：它已被两处保留——`scope.ts::validateScope` 的
 * `RESERVED_SCOPES` 拒绝把它当物理库名，`scope-view.ts::RESERVED_VIEW_NAMES`
 * 拒绝把它当视图名。因此物理库 / 视图都不会与之重名，取规则时不会串库。
 */
export const GLOBAL_RULE_SCOPE = '__global__' as const;

/** 规则段里 `__global__` 的显示名（不向模型暴露哨兵字面量） */
export const GLOBAL_RULE_SCOPE_LABEL = '全局规则（所有知识库）' as const;

/** 单条规则正文字数上限 */
export const MAX_RULE_CHARS = 200;

/**
 * 单个 scope 的人工规则正文字数上限（配额，写入时校验）。
 *
 * 与 `MAX_INJECT_CHARS` 分开：前者是「一个库最多能存多少」，后者是
 * 「一次注入最多带多少」。二者共用过一个常量时，调高注入预算会连带放宽写入配额。
 * 只统计非内置的人工规则（`builtin` 条目不占该配额）。
 */
export const MAX_SCOPE_HUMAN_CHARS = 2000;

/**
 * 单次调用注入的规则正文字数上限（跨 scope 总预算）。
 *
 * 4000 = 全局 2000 + 单库 2000：全局规则前插会先占预算，必须给库规则留出原额度。
 * 内置条目不推进该预算（`loadRulesForScopes` 的截断循环跳过它们）。
 */
export const MAX_INJECT_CHARS = 4000;

/** AI 规则每 scope 软上限（淘汰目标） */
export const AI_SOFT_CAP = 20;

/** AI 规则每 scope 硬上限（安全阀；淘汰后达到即拒绝新增） */
export const AI_RULES_HARD_CAP = 100;

/** GC 节流：同一 scope 5 分钟内最多触发一次 */
export const GC_THROTTLE_MS = 5 * 60 * 1000;

/** 内核错误码（对外由 S-03 / S-04 映射为 HTTP / MCP 错误） */
export type RulesErrorCode =
  | 'RULE_TEXT_INVALID'
  | 'RULE_EXPIRY_INVALID'
  | 'RULE_SCOPE_VIEW'
  | 'RULE_SCOPE_UNKNOWN'
  | 'RULE_SCOPE_GLOBAL_FORBIDDEN'
  | 'RULE_NOT_FOUND'
  | 'RULE_NOT_AI'
  | 'RULE_NOT_HUMAN'
  | 'RULE_AMBIGUOUS'
  | 'RULE_PATCH_EMPTY'
  | 'RULE_TARGET_INVALID'
  | 'RULE_SCOPE_QUOTA'
  | 'RULE_BUILTIN_LOCKED'
  | 'RULES_AI_HARD_CAP'
  | 'RULES_BUSY'
  | 'RULES_CORRUPT'
  | 'RULES_WRITE_FAILED'
  | 'RULES_IMPORT_INVALID'
  | 'RULES_IMPORT_TOO_LARGE'
  | 'RULES_IMPORT_QUOTA'
  | 'RULES_IMPORT_EMPTY'
  | 'RULES_EXPORT_TOO_LARGE';

/**
 * 规则内核统一错误。
 *
 * 设计锚点：§6 异常处理
 * 约束：`code` 必须取 `RulesErrorCode`；调用方按 code 映射，不解析 message。
 */
export class RulesError extends Error {
  readonly code: RulesErrorCode;

  constructor(code: RulesErrorCode, message: string) {
    super(message);
    this.name = 'RulesError';
    this.code = code;
  }
}
