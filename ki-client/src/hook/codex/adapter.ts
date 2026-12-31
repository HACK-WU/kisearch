import { findGitRootDir } from '../core/paths.js';
import type { HookStage, HostHookAdapter } from '../core/types.js';

export const codexEvents = {
  start: 'SessionStart',
  prompt: 'UserPromptSubmit',
  'pre-compact': 'PreCompact',
} as const satisfies Record<HookStage, string>;

export const codexAdapter: HostHookAdapter = {
  id: 'codex',
  emptyOutputObj: () => ({}),
  contextOutputObj: (hookEventName, additionalContext) => ({
    hookSpecificOutput: { hookEventName, additionalContext },
  }),
  resolveStage(hint, payload) {
    const event = payload.hook_event_name;
    for (const [stage, name] of Object.entries(codexEvents)) {
      if (event !== undefined && event !== name) continue;
      if (hint === stage || (!hint && event === name)) return stage as HookStage;
    }
    return null;
  },
  outputEventName: stage => codexEvents[stage],
  classifyStartSource: ({ source }) => source === 'compact' || source === 'resume' ? 'defer' : 'startup',
  isInternalContinuation: payload => payload.is_internal_continuation === true,
  extractSessionId: payload => payload.session_id,
  resolveWorkspaceDir({ cwd }) {
    // Codex 的命令工作目录也是会话 cwd。只归一到当前工作树，不继承其他工作树绑定。
    return findGitRootDir(typeof cwd === 'string' && cwd.trim() ? cwd : process.cwd());
  },
  session: {
    host: 'codex',
    allowUnknownHosts: true,
    extraEvents: ['Stop', 'SessionEnd', 'Interrupt', 'PreToolUse'],
    participateStart: true,
    participatePreCompact: true,
    requireTranscriptPath: true,
    supportsPreTool: true,
    supportsStopContinue: true,
    isMainAgent: payload => !payload.agent_id,
    extractPromptText: payload => payload.prompt,
    extractReplyText: payload => payload.last_assistant_message,
    classifyReset: payload => {
      const s = payload.source;
      return s === 'compact' || s === 'clear' ? s : null;
    },
  },
};
