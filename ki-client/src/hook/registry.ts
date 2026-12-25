/**
 * Hook Agent 模块注册表：只做注册与查找。
 *
 * 新增宿主（例如 qoder）时：
 *   1. 在 `src/hook/<agent>/` 新建该 agent 专属目录实现自己的 `AgentHookModule`；
 *   2. 在下方 `AGENT_MODULES` 加一行注册即可，`core/` 与 `codebuddy/` 都不用改。
 */

import { ClientError } from '../errors.js';
import { AGENT_ID_RE } from './core/paths.js';
import type { AgentHookModule } from './core/types.js';
import { codebuddyModule } from './codebuddy/index.js';

const AGENT_MODULES: Record<string, AgentHookModule> = {
  codebuddy: codebuddyModule,
};

export function listSupportedAgents(): string[] {
  return Object.keys(AGENT_MODULES).sort();
}

export function assertSupportedAgent(agent: unknown): asserts agent is string {
  const value = typeof agent === 'string' ? agent.trim() : '';
  if (!value || !AGENT_ID_RE.test(value) || !(value in AGENT_MODULES)) {
    throw new ClientError(
      'USAGE',
      `不支持的 agent：${typeof agent === 'string' && agent ? agent : '(空)'}`,
      `用法：ki-client hook <install|install-settings|uninstall|status|doctor> <agent>；当前支持：${listSupportedAgents().join(', ')}`,
    );
  }
}

export function getAgentModule(agent: unknown): AgentHookModule {
  assertSupportedAgent(agent);
  return AGENT_MODULES[agent]!;
}
