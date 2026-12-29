import fs from 'node:fs';
import { load, persist, privateFile } from './store.js';
import { withScopeWriteLockRetry } from '../scope-write-lock.js';

export const ORGANIZE_TIMEOUT_DEFAULT_MS = 120_000;
export const ORGANIZE_TIMEOUT_MIN_MS = 30_000;
export const ORGANIZE_TIMEOUT_MAX_MS = 600_000;
export const SCENE_REQUEST_TIMEOUT_MS = 60_000;
export const SELECT_REQUEST_TIMEOUT_MS = 60_000;
export const FIRST_BYTE_TIMEOUT_MS = 30_000;

export interface SessionSettings {
  revision: number;
  organizeTimeoutMs: number;
}

export const SETTINGS_LIMITS = {
  organizeTimeoutMinMs: ORGANIZE_TIMEOUT_MIN_MS,
  organizeTimeoutMaxMs: ORGANIZE_TIMEOUT_MAX_MS,
  organizeTimeoutDefaultMs: ORGANIZE_TIMEOUT_DEFAULT_MS,
} as const;

export function settingsView() {
  try {
    return { ...readSessionSettings(), limits: SETTINGS_LIMITS, corrupt: false };
  } catch (err) {
    if ((err as Error).message !== 'SETTINGS_CONFIG_CORRUPT') throw err;
    // 保留原文件，只有管理员主动修复才写盘。
    return { revision: 0, organizeTimeoutMs: ORGANIZE_TIMEOUT_DEFAULT_MS, limits: SETTINGS_LIMITS, corrupt: true };
  }
}

export function readSessionSettings(): SessionSettings {
  let saved: SessionSettings;
  try {
    saved = load<SessionSettings>(privateFile('settings'), {
      revision: 0,
      organizeTimeoutMs: ORGANIZE_TIMEOUT_DEFAULT_MS,
    });
  } catch (err) {
    if (!(err instanceof SyntaxError)) throw err;
    throw Error('SETTINGS_CONFIG_CORRUPT');
  }
  if (
    !saved
    || typeof saved !== 'object'
    || !Number.isSafeInteger(saved.revision)
    || saved.revision < 0
    || !Number.isInteger(saved.organizeTimeoutMs)
    || saved.organizeTimeoutMs < ORGANIZE_TIMEOUT_MIN_MS
    || saved.organizeTimeoutMs > ORGANIZE_TIMEOUT_MAX_MS
  ) {
    throw Error('SETTINGS_CONFIG_CORRUPT');
  }
  return { revision: saved.revision, organizeTimeoutMs: saved.organizeTimeoutMs };
}

export async function saveSessionSettings(
  revision: number,
  organizeTimeoutMs: unknown,
  canWrite: boolean,
  repair = false,
): Promise<ReturnType<typeof settingsView>> {
  if (canWrite !== true) throw Error('OPS_WRITE_REQUIRED');
  if (!Number.isInteger(revision) || revision < 0) throw Error('INVALID_ARGUMENT');
  if (
    typeof organizeTimeoutMs !== 'number'
    || !Number.isInteger(organizeTimeoutMs)
    || organizeTimeoutMs < ORGANIZE_TIMEOUT_MIN_MS
    || organizeTimeoutMs > ORGANIZE_TIMEOUT_MAX_MS
  ) {
    throw Error('INVALID_TIMEOUT');
  }
  return withScopeWriteLockRetry('session-settings:global', 'session-memory', async () => {
    const old = settingsView();
    if (old.revision !== revision || old.corrupt !== repair) throw Error('SETTINGS_CONFLICT');
    if (repair) {
      const file = privateFile('settings');
      fs.writeFileSync(file + '.' + Date.now() + '.bak', fs.readFileSync(file), { mode: 0o600, flag: 'wx' });
    }
    persist(privateFile('settings'), { revision: revision + 1, organizeTimeoutMs });
    return settingsView();
  });
}

export function timeoutForStep(step: 'scene' | 'select' | 'organize'): {
  requestTimeoutMs: number;
  firstByteTimeoutMs: number;
} {
  const fixed = { scene: SCENE_REQUEST_TIMEOUT_MS, select: SELECT_REQUEST_TIMEOUT_MS };
  const requestTimeoutMs = step === 'organize' ? settingsView().organizeTimeoutMs : fixed[step];
  return { requestTimeoutMs, firstByteTimeoutMs: Math.min(FIRST_BYTE_TIMEOUT_MS, requestTimeoutMs) };
}
