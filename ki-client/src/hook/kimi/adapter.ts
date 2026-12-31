import { randomUUID } from 'node:crypto';
import { findGitRootDir } from '../core/paths.js';
import type { HookStage, HostHookAdapter } from '../core/types.js';
import type { TurnPair as StateTurnPair } from '../core/state.js';

export const kimiEvents = {
  start: 'SessionStart',
  prompt: 'UserPromptSubmit',
  'pre-compact': 'PreCompact',
} as const satisfies Record<HookStage, string>;

function textFromPrompt(input: unknown): string {
  if (typeof input === 'string') return input;
  if (Array.isArray(input)) {
    return input.map((part) => (part && typeof part === 'object' && typeof (part as { text?: unknown }).text === 'string'
      ? String((part as { text: string }).text) : '')).join('');
  }
  return '';
}

function nativeTurnString(v: unknown): string | undefined {
  if (typeof v === 'number' && Number.isInteger(v) && v >= 0 && v < 1e12) return `k${v}`;
  if (typeof v === 'string' && /^[\w.:-]{1,160}$/.test(v)) return v;
  return undefined;
}

function pairKimiTurns(
  pairs: StateTurnPair[],
  ctx: { kind: 'prompt' | 'turn-start' | 'stop' | 'other'; payload: Record<string, unknown> },
): { turnId?: string; turnPairs: StateTurnPair[] } {
  const { kind, payload } = ctx;
  if (kind === 'prompt') {
    const text = textFromPrompt(payload.prompt).trim();
    if (!text || payload.is_steer === true) {
      // 插话边界未确认：不覆盖已有提问，保留为未决候选
      const id = 'u' + randomUUID().replace(/-/g, '').slice(0, 22);
      return { turnId: id, turnPairs: [...pairs, { turnId: id, steer: true, at: Date.now() }].slice(-16) };
    }
    const id = 'u' + randomUUID().replace(/-/g, '').slice(0, 22);
    return { turnId: id, turnPairs: [...pairs, { turnId: id, promptHash: String(text.length), at: Date.now() }].slice(-16) };
  }
  if (kind === 'turn-start') {
    const nat = nativeTurnString(payload.turn_id);
    if (!nat) return { turnPairs: pairs };
    const idx = pairs.findIndex((p) => !p.nativeId && !p.steer);
    const target = idx >= 0 ? pairs[idx] : undefined;
    if (!target) return { turnPairs: pairs };
    const next = pairs.slice();
    next[idx] = { ...target, nativeId: nat };
    return { turnPairs: next };
  }
  if (kind === 'stop') {
    const nat = nativeTurnString(payload.turn_id);
    let idx = nat ? pairs.findIndex((p) => p.nativeId === nat) : -1;
    if (idx < 0) {
      const openIdx = pairs.map((p, i) => ({ p, i })).filter((x) => !x.p.nativeId && !x.p.steer);
      const only = openIdx.length === 1 ? openIdx[0] : undefined;
      if (!only) return { turnPairs: pairs };
      idx = only.i;
    }
    const matched = pairs[idx];
    if (!matched) return { turnPairs: pairs };
    return { turnId: matched.turnId, turnPairs: pairs.filter((_, i) => i !== idx) };
  }
  return { turnPairs: pairs };
}

export const kimiAdapter: HostHookAdapter = {
  id: 'kimi',
  emptyOutputObj: () => ({}),
  contextOutputObj: (hookEventName, additionalContext) => ({
    hookSpecificOutput: { hookEventName, additionalContext },
  }),
  resolveStage(hint, payload) {
    const event = payload.hook_event_name;
    for (const [stage, name] of Object.entries(kimiEvents)) {
      if (event !== undefined && event !== name) continue;
      if (hint === stage || (!hint && event === name)) return stage as HookStage;
    }
    return null;
  },
  outputEventName: stage => kimiEvents[stage],
  classifyStartSource: ({ source }) => source === 'resume' || source === 'compact' ? 'defer' : 'startup',
  isInternalContinuation: payload => payload.is_internal_continuation === true || payload.is_steer === true,
  extractSessionId: payload => payload.session_id,
  resolveWorkspaceDir({ cwd }) {
    return findGitRootDir(typeof cwd === 'string' && cwd.trim() ? cwd : process.cwd());
  },
  session: {
    host: 'kimi',
    allowUnknownHosts: false,
    extraEvents: ['Stop', 'SessionEnd', 'Interrupt'],
    localOnlyEvents: ['TurnStarted'],
    participateStart: true,
    participatePreCompact: true,
    // Kimi 2.11.1 实测 UserPromptSubmit 不带 transcript_path，不能作硬过滤
    requireTranscriptPath: false,
    supportsPreTool: false,
    supportsStopContinue: false,
    isMainAgent: payload => payload.agent_id === undefined || payload.agent_id === 'main',
    extractPromptText: payload => textFromPrompt(payload.prompt),
    extractReplyText: payload => typeof payload.response_text === 'string' ? payload.response_text : undefined,
    updateTurnPairs: pairKimiTurns,
    classifyReset: payload => {
      const ev = payload.hook_event_name;
      if (ev === 'PreCompact' || (ev === 'SessionStart' && payload.source === 'compact')) return 'compact';
      if (ev === 'SessionStart' && payload.source === 'clear') return 'clear';
      return null;
    },
  },
};
