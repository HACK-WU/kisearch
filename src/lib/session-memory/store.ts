import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { loadConfig, resolveScope, resolveDefaultChatDir } from '../config.js';
import { validateScope } from '../scope.js';
import { withScopeWriteLockRetry } from '../scope-write-lock.js';
import { isViewName } from '../scope-view.js';
import { scopeDirExists } from '../store.js';

export const DAY = 86400000;
export const hash = (...values: unknown[]) =>
  createHash('sha256').update(JSON.stringify(values)).digest('hex');
export const id = z.string().regex(/^[\w.:-]{1,160}$/);
export const request = z
  .object({
    host: z.literal('codex'),
    scope: z.string().min(1).max(128),
    cwd: z.string().min(1).max(4096),
    threadId: id,
    turnId: id.optional(),
    epoch: id,
    requestId: id,
    event: z.enum(['SessionStart', 'UserPromptSubmit', 'Stop', 'PreCompact', 'SessionEnd', 'Interrupt']),
    source: z
      .string()
      .regex(/^[a-zA-Z_-]{1,64}$/)
      .optional(),
    text: z.string().max(8192).optional(),
    search: z.boolean().default(false),
    receipt: z.object({ requestId: id, keys: z.array(id).max(3) }).optional(),
  })
  .strict()
  .refine((x) => !['UserPromptSubmit', 'Stop'].includes(x.event) || !!x.turnId);
export type Input = z.infer<typeof request>;
export interface Grant {
  owner: string;
  directory: string;
  retain: boolean;
  model: boolean;
  organize: boolean;
  revision: string;
  project?: string;
}
export interface Actor {
  scope: string;
  tokenId: string;
  cwd: string;
}
export interface Item {
  key: string;
  text: string;
  expiresAt?: number;
}
export interface Scene {
  goal: string;
  stage: string;
  anchors: string[];
  evidence: string;
  eventIds: number[];
  review: boolean;
  change: string;
}
export interface Turn {
  id: string;
  seq: number;
  time: number;
  event?: string;
  prompt?: string;
  reply?: string;
  interrupted?: boolean;
  done?: boolean;
}
export interface Link {
  event: string;
  role: 'task' | 'side' | 'reference';
  via: 'manual' | 'model' | 'mcp';
  seq: number;
}
export interface Trace {
  time: number;
  kind: string;
  seq: number;
  event?: string;
  scene?: Scene;
  keys?: string[];
  reason?: string;
  items?: Item[];
  request?: string;
  epoch?: string;
}
export interface Thread {
  owner: string;
  threadId: string;
  grant: string;
  epoch: string;
  seq: number;
  revision: number;
  task?: string;
  links: Link[];
  blocked: string[];
  scene?: Scene;
  paused?: boolean;
  turns: Turn[];
  seen: string[];
  ready: string[];
  history: Trace[];
  retired: string[];
  processed: string[];
  requests: string[];
  ended?: boolean;
  until: number;
  pendingScene?: number;
}
export interface AutoMemory {
  id: string;
  owner: string;
  thread: string;
  turns: number[];
  event?: string;
  title: string;
  anchor: string;
  body: string;
  condition: string;
  version: number;
  created: number;
  expiresAt: number;
  state: 'active' | 'review' | 'disabled' | 'superseded' | 'adopted';
  replaces?: string;
  permanentId?: string;
}
export interface State {
  format: 1;
  grants: Grant[];
  threads: Thread[];
  memories: AutoMemory[];
}
export function privateFile(name: string) {
  const c = loadConfig();
  return path.join(c.chatDir ?? resolveDefaultChatDir(c.dataDir), 'session-memory', name + '.json');
}
export function load<T>(file: string, empty: T): T {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return empty;
    throw e;
  }
}
export function persist(file: string, data: unknown) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = file + '.' + randomUUID();
  try {
    fs.writeFileSync(tmp, JSON.stringify(data), { mode: 0o600, flag: 'wx' });
    fs.renameSync(tmp, file);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}
function file(scope: string) {
  validateScope(scope);
  const cfg = loadConfig();
  resolveScope(cfg, scope);
  if (isViewName(cfg, scope) || !scopeDirExists(scope)) throw Error('SESSION_SCOPE_MISSING');
  return privateFile(hash(loadConfig().dataDir, scope));
}
export function snapshot(scope: string): State {
  const db = load<State>(file(scope), { format: 1, grants: [], threads: [], memories: [] });
  if (db.format !== 1) throw Error('SESSION_FORMAT');
  return db;
}
export function transaction<T>(scope: string, run: (db: State) => T | Promise<T>, maxWaitMs = 3000) {
  validateScope(scope);
  return withScopeWriteLockRetry(
    scope,
    'session-memory',
    async () => {
      const db = snapshot(scope),
        now = Date.now();
      for (const t of db.threads) {
        t.turns = t.turns.filter((r) => r.time > now - DAY);
        t.history = t.history.filter((r) => r.time > now - 7 * DAY).slice(-500);
      }
      const result = await run(db);
      persist(file(scope), db);
      return result;
    },
    { maxWaitMs },
  );
}
export const owner = (a: Actor) => hash('codex', a.scope, a.tokenId);
export function permission(db: State, a: Actor) {
  return db.grants.find((g) => g.owner === owner(a) && g.directory === hash(path.resolve(a.cwd)));
}
export function thread(db: State, g: Grant, threadId: string) {
  return db.threads.find(
    (t) =>
      t.owner === g.owner && t.grant === g.revision && t.threadId === (g.retain ? threadId : hash(threadId)),
  );
}
export function trace(t: Thread, kind: string, extra: Partial<Trace> = {}) {
  t.history.push({ kind, time: Date.now(), seq: t.seq, event: t.task, ...extra });
}
export function wipe(t: Thread) {
  t.turns = [];
  t.history = [];
  t.ready = [];
  delete t.scene;
  delete t.pendingScene;
  t.until = 0;
  t.revision++;
}
// Called only by a trusted consent adapter, never by a Hook or a model.
export async function consent(
  a: Actor,
  policy: { retain: boolean; model: boolean; organize: boolean; project?: string } | null,
) {
  if (policy)
    policy = z
      .object({
        retain: z.boolean(),
        model: z.boolean(),
        organize: z.boolean(),
        project: z.string().max(700).optional(),
      })
      .strict()
      .parse(policy);
  if (
    !a.tokenId ||
    !path.isAbsolute(a.cwd) ||
    (policy?.model && !policy.retain) ||
    (policy?.organize && !policy.model)
  )
    throw Error('SESSION_CONSENT_INVALID');
  return transaction(a.scope, (db) => {
    const key = owner(a),
      prior = permission(db, a);
    if (
      prior &&
      policy &&
      prior.retain === policy.retain &&
      prior.model === policy.model &&
      prior.organize === policy.organize
    ) {
      prior.project = policy.project;
      return;
    }
    db.threads = db.threads.filter((t) => t.owner !== key);
    db.grants = db.grants.filter((g) => g.owner !== key);
    if (policy)
      db.grants.push({ ...policy, owner: key, directory: hash(path.resolve(a.cwd)), revision: randomUUID() });
  });
}
