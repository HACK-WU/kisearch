import { clearDebug } from './input-debug.js';
import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { loadConfig, resolveScope, resolveDefaultChatDir } from '../config.js';
import { validateScope } from '../scope.js';
import { withScopeWriteLockRetry } from '../scope-write-lock.js';
import { isViewName } from '../scope-view.js';
import { scopeDirExists } from '../store.js';

import type { MemoryAssociation } from '../memory/model.js';
import { ID_RE } from './id.js';

export const DAY = 86400000;
export const SEEN_CAP = 2048;
export const hash = (...values: unknown[]) =>
  createHash('sha256').update(JSON.stringify(values)).digest('hex');
export const id = z.string().regex(ID_RE);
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
  /** 授权时的工作目录（展示用；旧授权缺省） */
  cwd?: string;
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

/** 库级会话记忆授权：Web 面按 scope 开关，不再绑定到具体 token（token 只是 ki-client 上报凭据） */
export interface ScopeConsent {
  directory: string;
  cwd: string;
  retain: boolean;
  model: boolean;
  organize: boolean;
  project?: string;
  revision: string;
}
export interface Item {
  key: string;
  text: string;
  expiresAt?: number;
  /** 内部引用（不随 Hook 响应外发）：key 对应的记忆 id 与标题，供时间线映射 */
  ref?: { id: string; title: string };
}
export interface Scene {
  goal: string;
  stage: string;
  anchors: string[];
  /** 已确认约束（R4：目标、阶段、约束和锚点） */
  constraints?: string[];
  evidence: string;
  eventIds: number[];
  review: boolean;
  eventReview?: boolean;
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
  /** 键 → 记忆 id / 标题 的映射（键是 hash，前端时间线据此关联到记忆行） */
  refs?: { key: string; id?: string; title?: string }[];
  reason?: string;
  /** 脱敏失败详情（超时阶段 / 错误类别 + 耗时），不含原始提示词与上游响应体 */
  detail?: string;
  batch?: { turns: number[]; trigger: 'manual'|'end'|'compact' };
  summary?: string;
  bytes?: number;
  remaining?: number;
  retry?: { failures: number; nextAt: number; turns: number[] };
  items?: Item[];
  request?: string;
  epoch?: string;
}
/** 按事件分组（event 为空串代表未绑事件）记录的整理退避游标，避免失败批次阻塞其它事件 */
export interface OrganizeBackoff {
  manualOnly?: boolean;
  failures: number;
  nextAt: number;
}
export interface Thread {
  debugKey?: string;
  sourceHash?: string;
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
  updatedAt?: number;
  until: number;
  pendingScene?: number;
  organizeBackoff?: Record<string, OrganizeBackoff>;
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
  keywords?: string[];
  associations?: MemoryAssociation[];
  version: number;
  created: number;
  updatedAt?: number;
  expiresAt: number;
  state: 'active' | 'review' | 'disabled' | 'superseded' | 'adopted';
  replaces?: string;
  permanentId?: string;
}
export interface State {
  format: 1;
  grants: Grant[];
  scopeConsent?: ScopeConsent;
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
      // 30 天无活动的会话线程按写入机会清理（避免状态文件与热路径读取无限增长）。
      // 必须先按未截断的 turns/history 计算最后活动时间；旧数据缺 updatedAt 时回写最后活动时间，
      // 否则截断后只剩 ≤7 天前的记录，30 天窗口会退化成 7 天。
      db.threads = db.threads.filter((t) => {
        const last = Math.max(t.updatedAt ?? 0, ...t.turns.map((r) => r.time), ...t.history.map((h) => h.time));
        if (last <= now - 30 * DAY) return false;
        if (t.updatedAt === undefined) t.updatedAt = last;
        return true;
      });
      for (const t of db.threads) {
        t.turns = t.turns.filter((r) => r.time > now - DAY);
        t.history = t.history.filter((r) => r.time > now - 7 * DAY).slice(-500);
        t.requests = t.requests.slice(-512);
        if (t.organizeBackoff) {
          const keys = Object.keys(t.organizeBackoff);
          if (keys.length > 32) keys.slice(0, keys.length - 32).forEach((k) => delete t.organizeBackoff![k]);
          for (const k of Object.keys(t.organizeBackoff)) {
            if (t.organizeBackoff[k].nextAt <= now - DAY) delete t.organizeBackoff[k];
          }
        }
        t.seen = t.seen.slice(-SEEN_CAP);
        t.processed = t.processed.slice(-SEEN_CAP);
      }
      // 到期 7 天后的自动记忆按写入机会物理清理（已采纳转正式记忆的条目保留）
      db.memories = db.memories.filter(
        (m) => m.state === 'adopted' || m.expiresAt > now - 7 * DAY,
      );
      const debugKeys = new Set(db.threads.map(t => t.debugKey));
      const result = await run(db);
      for (const t of db.threads) debugKeys.delete(t.debugKey);
      for (const key of debugKeys) if (key) clearDebug(key);
      persist(file(scope), db);
      return result;
    },
    { maxWaitMs },
  );
}
export const owner = (a: Actor) => hash('codex', a.scope, a.tokenId);
/** 库级授权使用的虚拟 owner（与任何 token 的 owner hash 不冲突） */
export const SCOPE_OWNER = 'scope';
export function permission(db: State, a: Actor): Grant | undefined {
  const directory = hash(path.resolve(a.cwd));
  // 库级授权存在时以它为唯一口径（避免历史 per-token 授权与 Web 开关双轨）
  const scoped = db.scopeConsent;
  if (scoped && scoped.directory === directory) {
    return {
      owner: SCOPE_OWNER,
      directory: scoped.directory,
      cwd: scoped.cwd,
      retain: scoped.retain,
      model: scoped.model,
      organize: scoped.organize,
      ...(scoped.project !== undefined ? { project: scoped.project } : {}),
      revision: scoped.revision,
    };
  }
  return db.grants.find((g) => g.owner === owner(a) && g.directory === directory);
}

/**
 * 库级授权（Web 面调用，不需要 token）：所有走该库映射目录的 Hook token 都按此授权。
 * 组合变更时重置库级会话线程；已生成的自动记忆单独管理（与 consent 同口径）。
 */
export async function consentScope(
  scope: string,
  cwd: string,
  policy: { retain: boolean; model: boolean; organize: boolean; project?: string } | null,
) {
  return transaction(scope, (db) => {
    const directory = hash(path.resolve(cwd));
    if (!policy) {
      db.threads = [];
      db.grants = [];
      delete db.scopeConsent;
      return;
    }
    if (
      typeof policy.retain !== 'boolean'
      || typeof policy.model !== 'boolean'
      || typeof policy.organize !== 'boolean'
      || (policy.project !== undefined && typeof policy.project !== 'string')
      || policy.project && policy.project.length > 700
    ) {
      throw Error('SESSION_CONSENT_INVALID');
    }
    if ((policy.model && !policy.retain) || (policy.organize && !policy.model)) {
      throw Error('SESSION_CONSENT_INVALID');
    }
    const prior = db.scopeConsent;
    if (
      prior
      && prior.directory === directory
      && prior.retain === policy.retain
      && prior.model === policy.model
      && prior.organize === policy.organize
    ) {
      prior.project = policy.project;
      prior.cwd = path.resolve(cwd);
      // 库级授权已成为唯一口径：清掉历史 per-token 授权与线程，防止双轨/越权残留
      db.grants = [];
      db.threads = db.threads.filter((t) => t.owner === SCOPE_OWNER);
      return;
    }
    db.threads = [];
    db.grants = [];
    db.scopeConsent = {
      directory,
      cwd: path.resolve(cwd),
      retain: policy.retain,
      model: policy.model,
      organize: policy.organize,
      ...(policy.project !== undefined ? { project: policy.project } : {}),
      revision: randomUUID(),
    };
  });
}
/**
 * 只读库撤销库级授权（清理性质，放行 op=`session-memory-revoke`）：
 * 只清 consent 与线程/授权记录，不动自动记忆（与关闭口径一致）。
 */
export async function clearScopeConsent(scope: string) {
  return withScopeWriteLockRetry(scope, 'session-memory-revoke', async () => {
    const db = snapshot(scope);
    for (const t of db.threads) if (t.debugKey) clearDebug(t.debugKey);
    db.threads = [];
    db.grants = [];
    delete db.scopeConsent;
    persist(file(scope), db);
  });
}

interface ReadCacheEntry {
  stamp: string;
  state: State;
}
const readCache = new Map<string, ReadCacheEntry>();

/**
 * 只读快照（带 mtime+size 缓存）：供 `ki_search` 热路径读取自动记忆，避免每次检索都同步重读并解析整份状态文件。
 * 返回对象只读使用（调用方不得修改）；文件不存在按空状态。
 */
export function snapshotReadonly(scope: string): State {
  const f = file(scope);
  let stamp = '';
  try {
    const st = fs.statSync(f);
    stamp = `${st.mtimeMs}:${st.size}:${st.ino}`;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
  }
  const hit = readCache.get(f);
  if (hit && hit.stamp === stamp) return hit.state;
  const state = load<State>(f, { format: 1, grants: [], threads: [], memories: [] });
  if (state.format !== 1) throw Error('SESSION_FORMAT');
  if (stamp) {
    try {
      const after = fs.statSync(f);
      if (`${after.mtimeMs}:${after.size}:${after.ino}` === stamp) {
        if (readCache.size > 64) readCache.clear();
        readCache.set(f, { stamp, state });
      }
    } catch { /* 文件刚被删/改：本次不缓存 */ }
  }
  return state;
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
/** 记录已推送片段 key（去重 + 截断到 SEEN_CAP；回执路径与只检索模式共用） */
export function markSeen(t: Thread, keys: string[]) {
  if (!keys.length) return;
  t.seen = [...new Set([...t.seen, ...keys])].slice(-SEEN_CAP);
}
export function wipe(t: Thread) {
  if (t.debugKey) clearDebug(t.debugKey);
  delete t.debugKey;
  delete t.sourceHash;
  t.turns = [];
  t.history = [];
  t.ready = [];
  delete t.scene;
  delete t.pendingScene;
  t.organizeBackoff = {};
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
    const key = owner(a);
    const directory = hash(path.resolve(a.cwd));
    const prior = db.grants.find((g) => g.owner === key && g.directory === directory);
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
      db.grants.push({ ...policy, owner: key, directory: hash(path.resolve(a.cwd)), cwd: path.resolve(a.cwd), revision: randomUUID() });
  });
}
