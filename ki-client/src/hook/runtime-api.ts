/**
 * 供插件入口脚本 hook.mjs 与 CLI 共用的对外调用入口。
 */

import { getAgentModule } from './registry.js';
import { resolveAgentHome } from './core/paths.js';
import { runHookEventWithAdapter, type RunHookEventDeps } from './core/runtime.js';
import { stringifyHookJson } from './core/format.js';

export async function runHookForAgent(
  agentId: unknown,
  argvHint: string,
  rawStdin: string,
  deps?: RunHookEventDeps & { homeDir?: string },
): Promise<string> {
  try {
    const mod = getAgentModule(agentId);
    const agentHome = resolveAgentHome(mod.id, deps?.homeDir);
    const mergedDeps: RunHookEventDeps = {
      ...(deps?.configPath ? { configPath: deps.configPath } : {}),
      ...(deps?.now ? { now: deps.now } : {}),
    };
    if (mod.runHook) return await mod.runHook(agentHome, argvHint, rawStdin, mergedDeps);
    return await runHookEventWithAdapter(mod.adapter, agentHome, argvHint, rawStdin, mergedDeps);
  } catch {
    return stringifyHookJson({});
  }
}
