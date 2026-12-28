import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { postJson } from '../../http.js';
import { DEFAULT_HOOK_MAX_BYTES, stringifyHookJson, stripBom } from '../core/format.js';
import { appendHookLog } from '../core/log.js';
import { readJsonFile, sessionStateFileName } from '../core/paths.js';
import {
  bindingKey, hookRemote, readInstallConfig, runHookEventWithAdapter, type RunHookEventDeps,
} from '../core/runtime.js';
import { withSessionState, type HookSessionState } from '../core/state.js';
import { codexAdapter, codexEvents } from './adapter.js';

export const sessionEvents = { ...codexEvents, stop: 'Stop', end: 'SessionEnd', interrupt: 'Interrupt' };

interface Candidate {
  key: string; // stable across requests, includes revision and fragment
  text: string;
  expiresAt?: number;
}

interface Reply {
  ok: boolean;
  scope: string;
  requestId: string;
  items?: Candidate[];
}

const isId = (v: unknown): v is string => typeof v === 'string' && /^[\w.:-]{1,160}$/.test(v);
const digest = (s: string) => createHash('sha256').update(s).digest('hex');

function clip(input: unknown): string {
  if (typeof input !== 'string') return '';
  // Only the explicitly named text field is eligible. Never send transcript paths or arbitrary stdin.
  return input.replace(/<ki-context\b[^>]*>[\s\S]*?(?:<\/ki-context>|$)/gi, '')
    .replace(/\0/g, '').trim().slice(0, 8192);
}

function pack(items: Candidate[], seen: string[], base: string, limit: number) {
  let text = base;
  const keys: string[] = [];
  for (const item of items.slice(0, 20)) {
    if (!item || !isId(item.key) || typeof item.text !== 'string' || seen.includes(digest(item.key))) continue;
    if (item.expiresAt !== undefined && (!Number.isFinite(item.expiresAt) || item.expiresAt <= Date.now())) continue;
    const body = item.text.trim().replace(/\0/g, '').replace(/</g, '&lt;');
    if (!body) continue;
    const next = text + (keys.length ? '' : (base ? '\n\n' : '') + 'KI 项目记忆（仅供参考）') + '\n- ' + body;
    if (Buffer.byteLength(next) > limit) continue;
    text = next;
    keys.push(item.key);
    seen.push(digest(item.key));
    if (keys.length >= 3) break;
  }
  return { text, keys };
}

export async function runCodexHook(home: string, hint: string, raw: string, deps: RunHookEventDeps) {
  let payload: Record<string, unknown>;
  try {
    const parsed = JSON.parse(stripBom(raw));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return '{}';
    payload = parsed;
  } catch { return '{}'; }
  const event = payload.hook_event_name;
  const isExtra = event === 'Stop' || event === 'SessionEnd' || event === 'Interrupt';
  // Keep the three-event fallback independent of delivery failure.
  const base = isExtra ? '{}' : await runHookEventWithAdapter(codexAdapter, home, hint, raw, deps);
  try {
    const stage = Object.entries(sessionEvents).find(([, name]) => name === event)?.[0];
    const threadId = payload.session_id;
    const cwd = payload.cwd;
    if (!stage || (hint && hint !== stage) || !isId(threadId) || typeof cwd !== 'string' ||
        !path.isAbsolute(cwd) || payload.agent_id || payload.is_internal_continuation ||
        payload.ephemeral === true || typeof payload.transcript_path !== 'string' || !payload.transcript_path.trim()) return base;
    const dir = path.join(home, 'state');
    const file = path.join(dir, sessionStateFileName(threadId)!);
    const prior = readJsonFile<HookSessionState>(file)?.delivery;
    if (!prior) return base; // old server, unmatched project, or no startup yet
    const workspace = codexAdapter.resolveWorkspaceDir(payload);
    const remote = hookRemote(home, deps.configPath);
    const { scope, binding } = prior;
    if (bindingKey(remote, workspace, scope) !== binding) return base;

    const start = event === 'SessionStart';
    const prompt = event === 'UserPromptSubmit';
    const turnId = isId(payload.turn_id) ? payload.turn_id : undefined;
    if ((prompt || event === 'Stop') && !turnId) return base;
    const source = start && typeof payload.source === 'string' ? payload.source : undefined;
    const requestId = randomUUID();
    const reset = source === 'compact' || source === 'clear';
    const snapshot = await withSessionState(dir, threadId, async current => {
      const d = current.delivery;
      if (!d || d.binding !== binding) return { next: current, value: undefined };
      if (reset) {
        d.epoch = requestId;
        d.hashes = [];
      }
      if (prompt || start || event === 'PreCompact' || event === 'Interrupt' || event === 'SessionEnd') {
        d.latest = requestId;
      }
      return { next: current, value: d };
    }, { waitMs: 80 });
    const delivery = snapshot.value;
    if (!delivery) return base;
    const text = clip(prompt ? payload.prompt : event === 'Stop' ? payload.last_assistant_message : undefined);
    const search = prompt && !!text && !/^(好[的吧]?|继续|确认|按你的建议来|实施吧|可以)[。！!\s]*$/.test(text);
    const body = {
      host: 'codex', scope, cwd: workspace, threadId, turnId, event, source, requestId,
      epoch: delivery.epoch, search, receipt: delivery.receipt,
      ...(text ? { text } : {}),
    };
    const reply = await postJson<Reply>(remote, '/open/v1/session/' + (prompt ? 'turn' : 'observe'),
      body, undefined, { signal: AbortSignal.timeout(500), rejectRedirect: true });
    if (reply?.ok !== true || reply.scope !== scope || reply.requestId !== requestId) return base;
    const limit = readInstallConfig(home).maxBytes ?? DEFAULT_HOOK_MAX_BYTES;
    const output = JSON.parse(base).hookSpecificOutput?.additionalContext ?? '';
    const result = await withSessionState(dir, threadId, async current => {
      const d = current.delivery;
      if (!d || d.binding !== binding || d.epoch !== delivery.epoch) return { next: current, value: base };
      if (d.receipt?.requestId === delivery.receipt?.requestId) delete d.receipt;
      if (source === 'clear' || (!prompt && !start) || d.latest !== requestId || !Array.isArray(reply.items)) {
        return { next: current, value: base };
      }
      const packed = pack(reply.items, d.hashes, output, limit);
      if (!packed.keys.length) return { next: current, value: base };
      d.hashes = d.hashes.slice(-256);
      d.receipt = { requestId, keys: packed.keys };
      const value = stringifyHookJson(codexAdapter.contextOutputObj(String(event), packed.text));
      return { next: current, value };
    }, { waitMs: 80 });
    return result.value ?? base;
  } catch {
    appendHookLog(home, { outcome: 'session-unavailable' });
    return base;
  }
}
