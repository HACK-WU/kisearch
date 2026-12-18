/**
 * code-tools-types.ts —— 对话侧源码只读工具的类型契约（REQ-20261127-001 · S-01）
 *
 * 独立成文件的原因：`mcp-tool-registry.ts` 运行时 import `code-tools.ts`（并入工具面），
 * 而 `code-tools.ts` 只 type-import 注册表 —— 类型放这里，两边都只依赖类型，避免运行期环。
 */

import type { CodeRootSkipCode } from '../code-roots.js';

/** 一次对话可读的代码目录 */
export interface ChatCodeRoot {
  /** 默认 = 库名；多根时作为 `root` 入参 */
  readonly label: string;
  /** validateTargetRootDir 后的真实路径 */
  readonly realRoot: string;
  /** 同一 realRoot 的其它库名：仅展示，不作为 `root` 入参 */
  readonly aliases: readonly string[];
}

/**
 * 未参与读取的原因码（UI 按码映射文案）。
 *
 * 与解析器 `lib/code-roots.ts::CodeRootSkipCode` **用类型关联**而不是各写一份：
 * 两处一旦分叉，`forbidden` 之外的码会静默漏到前端（显示空白原因）。
 * `forbidden` 只由 `chat-routes` 的鉴权前置产生 —— 解析器有意**不产出**它，
 * 因为"无权访问的库名"本身属于敏感信息（见 `code-roots.ts` 头注释）。
 */
export type CodeRootSkipReason = CodeRootSkipCode | 'forbidden';

export interface ChatCodeRootsResult {
  readonly roots: readonly ChatCodeRoot[];
  readonly skipped: ReadonlyArray<{ label: string; reason: CodeRootSkipReason }>;
}

/**
 * 单次工具调用的运行期上下文。
 *
 * · `codeRoots`：tool-loop 每轮解析一次后传入，避免工具内部重复 stat；
 * · `signal`：会话级中止信号；工具内部再叠加 10s 超时。
 */
export interface ChatToolRunContext {
  readonly codeRoots?: readonly ChatCodeRoot[];
  readonly signal?: AbortSignal;
  /**
   * 当前 Token 的授权 scope 集合（`null` = 鉴权未启用，全放行）。
   *
   * 只有写工具消费（`member` 的授权校验，见 `chat/write-target.ts`）；
   * 源码只读工具忽略本字段。缺省 = 不校验，兼容直接调用 `entry.run()` 的单测。
   */
  readonly authScopes?: readonly string[] | null;
  /**
   * 模型自选 scope 的解析器（2026-12-02 · REQ-20261201-002）。
   *
   * **未注入 = 只允许默认 scope**（与 2026-11-25 之前一致）：旧调用 / 单测 /
   * `ki_ask` 通道不传，行为零变化。由 tool-loop 每轮建一次后传入（不是每个工具各建）。
   *
   * 为什么复用 `recall/tool-runner.ts::ScopeResolver` 而不是在 chat 侧另写：
   * 「存在性 + 授权 + 视图展开」的口径必须与 `ki_recall` 完全一致，另写必然漂移
   * （视图「全有或全无」与 `all` 通配是最容易漏的两条）。
   */
  readonly scopeResolver?: ChatScopeResolver;
  /**
   * 本轮引用事件的事件工具上下文（REQ-20261217-003 · S-02）。
   * 仅当本轮 `eventRefs` 非空时由 tool-loop 注入；缺省不注入（旧调用 / 单测行为不变）。
   */
  readonly eventContexts?: readonly import('./event-tools.js').EventToolContext[];
}

/** 与 `recall/tool-runner.ts::ScopeResolver` 同形（独立声明避免 chat→recall 的类型耦合） */
export interface ChatScopeResolver {
  /** 校验 + 展开成员库；失败回可行动错误（**不回落默认**） */
  resolveScope: (requested: string[]) => ChatScopeResolution | { error: string };
  /** 授权范围内的可用库 + 视图（错误文案用） */
  scopeCatalog: () => { scopes: string[]; views: Record<string, string[]> };
}

export interface ChatScopeResolution {
  /** 实际检索 / 读取的物理库（视图已展开成员） */
  physical: string[];
  /** 回显给模型与审计的名字（可能是视图名） */
  display: string[];
}
