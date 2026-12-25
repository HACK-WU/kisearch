/**
 * Qoder（国际版 qodercli / CN 版 qoderclicn）运行时适配器。
 *
 * 协议依据：
 * - 官方 CLI 文档 docs.qoder.cn/cli/hooks-reference（SessionStart/UserPromptSubmit/PreCompact）
 * - 官方 IDE 文档 docs.qoder.cn/user-guide/hooks（SessionStart 输入用 type，不是 source；输出形状相同）
 * - OpenViking examples/agent-hook-plugin/hosts/qoder/DESIGN.md 的 CLI 实测记录
 */

import { findGitRootDir } from '../core/paths.js';
import type { HostHookAdapter, HookStage } from '../core/types.js';

const ARGV_STAGE_MAP: Record<string, HookStage> = {
  'session-start': 'start',
  'user-prompt-submit': 'prompt',
  'pre-compact': 'pre-compact',
  start: 'start',
  prompt: 'prompt',
};

const HOOK_EVENT_STAGE_MAP: Record<string, HookStage> = {
  SessionStart: 'start',
  UserPromptSubmit: 'prompt',
  PreCompact: 'pre-compact',
};

const STAGE_EVENT_NAME: Record<HookStage, string> = {
  start: 'SessionStart',
  prompt: 'UserPromptSubmit',
  'pre-compact': 'PreCompact',
};

/** 按 agent 标识生成 Qoder 适配器（qoder 与 qoder-cn 共享同一套协议，仅 id 不同） */
export function createQoderAdapter(id: string): HostHookAdapter {
  return {
    id,

    emptyOutputObj(): Record<string, unknown> {
      return {};
    },

    /**
     * Qoder 要求 hookSpecificOutput.hookEventName 必填；顶层 decision 只接受 allow/deny，
     * 注入只用 hookSpecificOutput（CLI 与 CN IDE 实测/文档一致）。
     */
    contextOutputObj(hookEventName: string, contextText: string): Record<string, unknown> {
      return {
        hookSpecificOutput: { hookEventName, additionalContext: contextText },
      };
    },

    resolveStage(argvHint: string, payload: Record<string, unknown>): HookStage | null {
      const hint = argvHint.trim();
      if (hint && ARGV_STAGE_MAP[hint]) return ARGV_STAGE_MAP[hint]!;
      const byEvent = typeof payload.hook_event_name === 'string' ? HOOK_EVENT_STAGE_MAP[payload.hook_event_name] : undefined;
      return byEvent ?? null;
    },

    outputEventName(stage: HookStage): string {
      return STAGE_EVENT_NAME[stage];
    },

    /** CLI 用 source，Qoder CN IDE 用 type；两者都读，compact/resume 只记欠账 */
    classifyStartSource(payload: Record<string, unknown>): 'startup' | 'defer' {
      const source = typeof payload.source === 'string' && payload.source.trim()
        ? payload.source.trim()
        : typeof payload.type === 'string'
          ? payload.type.trim()
          : '';
      return source === 'compact' || source === 'resume' ? 'defer' : 'startup';
    },

    /** Qoder 无 is_internal_continuation 字段；若宿主未来补上则按同样口径尊重 */
    isInternalContinuation(payload: Record<string, unknown>): boolean {
      return payload.is_internal_continuation === true;
    },

    extractSessionId(payload: Record<string, unknown>): unknown {
      return payload.session_id;
    },

    /** 目录候选：payload.cwd（两个入口都必有）→ QODER_PROJECT_DIR → QODER_CWD → process.cwd()，再向上找 .git 根 */
    resolveWorkspaceDir(payload: Record<string, unknown>): string {
      const fromPayload = typeof payload.cwd === 'string' ? payload.cwd.trim() : '';
      const fromEnv = process.env.QODER_PROJECT_DIR?.trim() ?? '';
      const fromIdeEnv = process.env.QODER_CWD?.trim() ?? '';
      return findGitRootDir(fromPayload || fromEnv || fromIdeEnv || process.cwd());
    },
  };
}

export const qoderAdapter: HostHookAdapter = createQoderAdapter('qoder');
