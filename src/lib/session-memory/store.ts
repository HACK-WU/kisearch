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
export const BATCH_CAP = 8;
export const hash = (...values: unknown[]) =>
  createHash('sha256').update(JSON.stringify(values)).digest('hex');
export const id = z.string().regex(ID_RE);
/** 会话记忆支持的来源宿主（ki-client 各 Hook 宿主；与投递协议版本独立） */
export const SESSION_HOSTS = ['codex', 'kimi', 'qoder', 'qoder-cn'] as const;
export type SessionHost = (typeof SESSION_HOSTS)[number];
export const sessionHostSchema = z.enum(SESSION_HOSTS);
/** 存储键：Codex 保持裸 threadId（存量数据零迁移），其它宿主加 `host:` 前缀防跨端同号相撞 */
export function storedThreadId(threadId: string, host: SessionHost = 'codex'): string {
  return host === 'codex' ? threadId : `${host}:${threadId}`;
}
/** v2 投递协议的确认回执：按批次凭据幂等确认（不覆盖其他批次回执） */
const receipts = z.array(z.object({ credential: id, keys: z.array(id).max(3) })).max(8);
export const request = z
  .object({
    host: sessionHostSchema,
    scope: z.string().min(1).max(128),
    cwd: z.string().min(1).max(4096),
    threadId: id,
    turnId: id.optional(),
    epoch: id,
    requestId: id,
    event: z.enum(['SessionStart', 'UserPromptSubmit', 'Stop', 'PreCompact', 'SessionEnd', 'Interrupt', 'PreToolUse']),
    source: z
      .string()
      .regex(/^[a-zA-Z_-]{1,64}$/)
      .optional(),
    text: z.string().max(8192).optional(),
    search: z.boolean().default(false),
    receipt: z.object({ requestId: id, keys: z.array(id).max(3) }).optional(),
    /** =2 表示客户端支持批次领取/封存（仅协商到 sessionDelivery=2 的客户端才会发送） */
    delivery: z.literal(2).optional(),
    receipts: receipts.optional(),
    /** Stop：客户端允许为有效候选发起一次续跑复核 */
    canContinue: z.boolean().optional(),
  })
  .strict()
  .refine((x) => !['UserPromptSubmit', 'Stop'].includes(x.event) || !!x.turnId);
export type Input = z.infer<typeof request>;
/** 封存 / 释放领取（领取由事件请求本身完成；封存前客户端可复核本地条件） */
export const deliveryRequest = z
  .object({
    host: sessionHostSchema,
    scope: z.string().min(1).max(128),
    cwd: z.string().min(1).max(4096),
    threadId: id,
    epoch: id,
    requestId: id,
    delivery: z.literal(2),
    action: z.enum(['seal', 'release']),
    batchId: id,
    credential: id,
    /** seal：客户端实际选入输出的键（1~3 个，必须属于该批次） */
    keys: z.array(id).max(3).optional(),
    /** release 可选原因：already-seen = 所选键客户端已选入过，关闭该批次避免反复领取 */
    reason: z.enum(['no-output', 'already-seen']).optional(),
    receipts: receipts.optional(),
  })
  .strict()
  .refine((x) => x.action !== 'seal' || (Array.isArray(x.keys) && x.keys.length > 0), {
    message: 'seal 需要 1~3 个选入键',
  });
export type DeliveryInput = z.infer<typeof deliveryRequest>;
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
  host?: SessionHost;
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
  /** Stop 续跑：本主轮次已被续跑一次（仅允许一次；续跑后的最终回复覆盖暂存回复） */
  continued?: boolean;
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
  /** v2 投递：所属批次标识与领取入口（PreToolUse / Stop / UserPromptSubmit / SessionStart） */
  batchId?: string;
  entry?: string;
  /** 本次整理产生的待批准建议 id（事件 #28 · T03） */
  proposalIds?: string[];
  /** 本次整理逐项跳过原因码（事件 #28 review 修复 Q8） */
  skippedReasons?: string[];
}
/** 按事件分组（event 为空串代表未绑事件）记录的整理退避游标，避免失败批次阻塞其它事件 */
export interface OrganizeBackoff {
  manualOnly?: boolean;
  failures: number;
  nextAt: number;
}
/**
 * 候选批次（v2 投递）：后台筛选完成后发布的一次不可变候选；所有入口（PreToolUse / Stop /
 * 输入与恢复）共用同一份领取与封存，首个封存成功的入口完成该批投递。
 *
 * pending → claimed（凭据 + 租约，仅未封存可过期回收）→ sealed（获得输出许可）
 *   → confirmed（收到回执，实际输出键记已见）/ unknown（缺回执，防重不补发）
 * pending/claimed → invalid（新实质输入、压缩换代、中断、结束、任务变更、撤权等使旧批失效）
 */
export interface DeliveryBatch {
  id: string;
  created: number;
  epoch: string;
  revision: number;
  seq: number;
  task?: string;
  keys: string[];
  state: 'pending' | 'claimed' | 'sealed' | 'confirmed' | 'unknown' | 'invalid';
  claim?: {
    credential: string;
    entry: 'PreToolUse' | 'Stop' | 'UserPromptSubmit' | 'SessionStart';
    requestId: string;
    turnId?: string;
    at: number;
    until: number;
  };
  sealed?: {
    at: number;
    keys: string[];
    credential: string;
    entry: string;
    requestId: string;
    turnId?: string;
  };
  receipt?: { at: number; requestId: string; keys: string[] };
  reason?: string;
}
export interface Thread {
  /** 来源宿主；旧记录缺省视为 codex（threadId 对非 codex 为带前缀的存储键） */
  host?: SessionHost;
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
  /** 最近的候选批次（v2 投递；最多保留 BATCH_CAP 个） */
  batches?: DeliveryBatch[];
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
  /** null = 无固定日期（永久 / 事件跟随 / 待确认未确认） */
  expiresAt: number | null;
  state: 'active' | 'review' | 'unclassified' | 'disabled' | 'superseded' | 'adopted' | 'archived';
  replaces?: string;
  permanentId?: string;
  /** 锚点注册表 id（事件锚点 event:<eventId>；旧数据缺省按 anchor 名解析） */
  anchorId?: string;
  /** 首次生效时间（期限计算的原始起点） */
  firstEffectiveAt?: number;
  /** 首次生效 / 改期时的策略快照 */
  policySnapshot?: import('../memory/anchors.js').PolicySnapshot;
  /** 明确业务截止时间（早于策略到期时优先） */
  hardDeadline?: number | null;
  /** 人工锁定：改期预演跳过该条 */
  locked?: boolean;
  /** 事件关闭归档前的状态（重开不自动恢复；确认 / 驳回按来源状态判定） */
  archivedFrom?: 'active' | 'review';
  /** 来源会话集合（事件 #28：同源永不回推；重复 / 合并时补并集；旧数据缺省按 thread 推导） */
  sourceThreads?: string[];
  /** 规范化事实键（同范围同条件同正文的幂等 / 并发去重） */
  factKey?: string;
  /** 冲突提案批准后生成的待确认条目指向的原事实 */
  conflictsWith?: string;
  /** 待确认缺失的验证说明（事件 #28：待确认记录缺什么） */
  missingVerification?: string;
  /** 合并历史（保留旧版本、来源与时间） */
  mergedHistory?: Array<{
    at: number;
    proposalId?: string;
    before: { title: string; body: string; condition: string };
    sources: string[];
  }>;
}

/** 模型建议（待批准）：未批准前不产生可搜索记忆（事件 #28 · T03） */
export interface AutoProposal {
  id: string;
  owner: string;
  thread: string;
  event?: string;
  anchorId?: string;
  action: 'new' | 'merge' | 'conflict' | 'disable';
  targetId?: string;
  expectedVersion?: number;
  title?: string;
  anchor?: string;
  condition?: string;
  body?: string;
  mergedBody?: string;
  reason: string;
  turns: number[];
  sourceThreads: string[];
  status: 'pending' | 'approved' | 'rejected';
  idempotencyKey: string;
  missingVerification?: string;
  created: number;
  updatedAt?: number;
  reviewedAt?: number;
  reviewedBy?: string;
}
export interface State {
  format: 1;
  grants: Grant[];
  scopeConsent?: ScopeConsent;
  threads: Thread[];
  memories: AutoMemory[];
  proposals?: AutoProposal[];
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
  const db = load<State>(file(scope), { format: 1, grants: [], threads: [], memories: [], proposals: [] });
  if (!Array.isArray(db.proposals)) db.proposals = [];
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
      // 自动记忆不再按到期时间物理清理（事件 #28：过期 / 停用 / 被替代项保留供管理历史与撤销）；
      // 仅清理长期停用 / 被替代的旧条目，避免状态文件无限增长。
      // 保留上限（事件 #28 review 修复 Q41）：停用/替代与过期 active >90 天才清（避免误删仍可撤销 / 人工恢复的条目）；过期未归类与久未动的归档清理；
      // 已处理的提案只保留 7 天（未处理的不清），避免状态文件无界增长。
      db.memories = db.memories.filter((m) => {
        const last = m.updatedAt ?? m.created;
        if (m.state === 'disabled' || m.state === 'superseded') return last > now - 90 * DAY;
        if (m.state === 'unclassified') return m.expiresAt === null || m.expiresAt > now;
        if (m.state === 'archived') return last > now - 30 * DAY;
        if (m.state === 'active' && m.expiresAt !== null && m.expiresAt <= now - 90 * DAY) return false;
        return true;
      });
      db.proposals = (db.proposals ?? [])
        .filter((p) => p.status === 'pending' || (p.reviewedAt ?? p.updatedAt ?? p.created) > now - 7 * DAY)
        .slice(-200);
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
  const state = load<State>(f, { format: 1, grants: [], threads: [], memories: [], proposals: [] });
  if (!Array.isArray(state.proposals)) state.proposals = [];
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

/** storedOrRaw 传存储键（非 codex 为 `host:rawId`） */
export function threadByStoredId(db: State, g: Grant, storedId: string) {
  return db.threads.find(
    (t) =>
      t.owner === g.owner && t.grant === g.revision && t.threadId === (g.retain ? storedId : hash(storedId)),
  );
}
export function thread(db: State, g: Grant, threadId: string, host: SessionHost = 'codex') {
  return threadByStoredId(db, g, storedThreadId(threadId, host));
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
  // 事件 #28（Q64）：清空批次前把已封存 / 未知批次的键并入 seen，避免 clear / pause 后同版本重投
  const sealedKeys: string[] = [];
  for (const b of t.batches ?? []) {
    if ((b.state === 'sealed' || b.state === 'unknown' || b.state === 'confirmed') && b.sealed) sealedKeys.push(...b.sealed.keys);
  }
  if (sealedKeys.length) t.seen = [...new Set([...t.seen, ...sealedKeys])].slice(-SEEN_CAP);
  t.turns = [];
  t.history = [];
  t.ready = [];
  t.batches = [];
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
