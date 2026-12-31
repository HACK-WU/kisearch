import { createSessionMemoryRunner } from '../core/session-memory.js';
import { codexAdapter } from './adapter.js';

export const sessionEvents = {
  start: 'SessionStart',
  prompt: 'UserPromptSubmit',
  'pre-compact': 'PreCompact',
  stop: 'Stop',
  end: 'SessionEnd',
  interrupt: 'Interrupt',
  'pre-tool': 'PreToolUse',
};

export const runCodexHook = createSessionMemoryRunner(codexAdapter, codexAdapter.session!);
