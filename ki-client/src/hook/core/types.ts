/**
 * Hook 跨 agent 通用契约类型（core 只依赖这里的抽象，不认识任何具体宿主）。
 *
 * 每个 agent 在自己的目录 `src/hook/<agent>/` 中实现一个 `AgentHookModule`：
 *   - `adapter`：运行时事件输入/输出的宿主差异适配；
 *   - `install` / `uninstall` / `status`：该宿主自己的打包模板、配置键与安装方式。
 */

export type HookStage = 'start' | 'prompt' | 'pre-compact';

export interface HostHookAdapter {
  readonly id: string;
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
