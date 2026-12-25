/**
 * CodeBuddy 宿主运行时适配器（依据 2026-12-24 本机 IDE 5.1.1 与 CLI 2.160.0 探针实测）。
 */

import fs from 'node:fs';
import path from 'node:path';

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

export function findGitRootDir(startDir: string): string {
  const fallback = path.resolve(startDir);
  let current = fallback;
  for (;;) {
    try {
      if (fs.existsSync(path.join(current, '.git'))) return current;
    } catch {
      return fallback;
    }
    const parent = path.dirname(current);
    if (parent === current) return fallback;
    current = parent;
  }
}

export const codebuddyAdapter: HostHookAdapter = {
  id: 'codebuddy',

  emptyOutputObj(): Record<string, unknown> {
    return {};
  },

  contextOutputObj(hookEventName: string, contextText: string): Record<string, unknown> {
    return {
      continue: true,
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

  classifyStartSource(payload: Record<string, unknown>): 'startup' | 'defer' {
    const source = typeof payload.source === 'string' ? payload.source : '';
    return source === 'compact' || source === 'resume' ? 'defer' : 'startup';
  },

  isInternalContinuation(payload: Record<string, unknown>): boolean {
    return payload.is_internal_continuation === true;
  },

  extractSessionId(payload: Record<string, unknown>): unknown {
    return payload.session_id;
  },

  resolveWorkspaceDir(payload: Record<string, unknown>): string {
    const fromPayload = typeof payload.cwd === 'string' ? payload.cwd.trim() : '';
    const fromEnv = process.env.CODEBUDDY_PROJECT_DIR?.trim() ?? '';
    return findGitRootDir(fromPayload || fromEnv || process.cwd());
  },
};
