/**
 * Hook 跨 agent 通用契约类型（core 只依赖这里的抽象，不认识任何具体宿主）。
 *
 * 每个 agent 在自己的目录 `src/hook/<agent>/` 中实现一个 `AgentHookModule`：
 *   - `adapter`：运行时事件输入/输出的宿主差异适配；
 *   - `install` / `uninstall` / `status`：该宿主自己的打包模板、配置键与安装方式。
 */

export type HookStage = 'start' | 'prompt' | 'pre-compact';

/** 会话记忆轮次上报的宿主差异化描述（公共引擎 core/session-memory.ts 消费） */
export interface SessionMemorySpec {
  readonly host: string;
  /** 为 true 时兼容未下发 sessionHosts 字段的旧服务端（默认 false = 必须显式声明） */
  readonly allowUnknownHosts?: boolean;
  /** Hook 事件名列表（不含基础三阶段，例如 Stop/SessionEnd/Interrupt/TurnStarted/PreToolUse） */
  readonly extraEvents: readonly string[];
  /** 宿主导出的 argv hint 到内部 hint（start/prompt/stop/end 等）的映射 */
  readonly hints?: Readonly<Record<string, string>>;
  /** 三阶段中是否参与轮次上报 */
  readonly participateStart?: boolean;
  readonly participatePreCompact?: boolean;
  readonly requireTranscriptPath?: boolean;
  readonly supportsPreTool?: boolean;
  readonly supportsStopContinue?: boolean;
  isMainAgent(payload: Record<string, unknown>): boolean;
  extractPromptText(payload: Record<string, unknown>): unknown;
  extractReplyText(payload: Record<string, unknown>): unknown;
  /** 返回稳定字符串回合 ID（同步解析原生 ID）；解析失败返回 undefined */
  resolveTurnId?(kind: 'prompt' | 'stop' | 'other', payload: Record<string, unknown>): string | undefined;
  /** 仅本地更新配对状态、不请求服务端的事件（例如先于 Stop 到达的回合开始信号） */
  readonly localOnlyEvents?: readonly string[];
  /** 在会话状态文件锁内维护未配对候选，返回本次事件配对到的 turnId 与最新候选列表（不支持配对应返回 turnId: undefined） */
  updateTurnPairs?(turnPairs: import('./state.js').TurnPair[], ctx: {
    kind: 'prompt' | 'turn-start' | 'stop' | 'other';
    payload: Record<string, unknown>;
  }): { turnId?: string; turnPairs: import('./state.js').TurnPair[] };
  classifyReset(payload: Record<string, unknown>): 'compact' | 'clear' | null;
}

export interface HostHookAdapter {
  readonly id: string;
  readonly session?: SessionMemorySpec;
  emptyOutputObj(): Record<string, unknown>;
  contextOutputObj(hookEventName: string, contextText: string): Record<string, unknown>;
  resolveStage(argvHint: string, payload: Record<string, unknown>): HookStage | null;
  outputEventName(stage: HookStage): string;
  /** start 来源分类：startup 可直注；defer（如压缩/恢复后）只记欠账不注入 */
  classifyStartSource(payload: Record<string, unknown>): 'startup' | 'defer';
  isInternalContinuation(payload: Record<string, unknown>): boolean;
  extractSessionId(payload: Record<string, unknown>): unknown;
  /** 目录候选链 + 项目根归一，返回绝对路径 */
  resolveWorkspaceDir(payload: Record<string, unknown>): string;
}

export type CliRunner = (args: string[]) => Promise<{ code: number; stdout: string; stderr: string }>;

export interface AgentHookContext {
  /** 当前 agent 专属根目录（已按 agent 隔离，如 <hookRoot>/<agent>） */
  agentHome: string;
  configPath: string;
  remoteName?: string;
  force?: boolean;
  settingsPath?: string;
  runtimeAbsPath?: string;
  runCli?: CliRunner;
  platform?: NodeJS.Platform;
}

export interface AgentInstallResult {
  mode: 'plugin' | 'settings';
  agent: string;
  remote: string;
  notes: string[];
  details?: Record<string, unknown>;
}

export interface AgentUninstallResult {
  notes: string[];
  details?: Record<string, unknown>;
}

export interface AgentStatusExtra {
  /** 无法确认预览与安装配置一致时，给出原因并阻止 doctor 请求。 */
  doctorBlocked?: string;
  [key: string]: unknown;
}

export interface AgentHookModule {
  readonly id: string;
  readonly adapter: HostHookAdapter;
  runHook?(home: string, hint: string, raw: string, deps: import('./runtime.js').RunHookEventDeps): Promise<string>;
  install(ctx: AgentHookContext, via: 'plugin' | 'settings'): Promise<AgentInstallResult>;
  uninstall(ctx: AgentHookContext): Promise<AgentUninstallResult>;
  /** 该 agent 自己的插件/配置在宿主侧是否已登记（用于 status/doctor 展示） */
  statusExtra(ctx: { agentHome: string; configPath?: string; runCli?: CliRunner }): Promise<AgentStatusExtra>;
}
