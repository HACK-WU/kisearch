/**
 * sink-service.ts —— AI 沉淀的生命周期服务（REQ-20261208-001 · S-01）
 *
 * ═══ 状态机 ═══
 *   queued → running → ready | skipped | failed | cancelled
 *   · `queued` 是**持久队列**（落在 `.sink.json`，不另开队列文件）：进程重启后能看见残留；
 *   · 单飞键 `sink:{scope}:{eventId}`：内存 `activeRuns` + 磁盘 `status` 双保险；
 *   · 僵尸（bootId 不同 / running 超 120s）在**读侧**顺手治成 failed，避免按钮永远「运行中」。
 *
 * ═══ 与 HTTP 的边界 ═══
 * 服务层只管「能不能跑 / 跑完什么状态」，不做权限判定（由路由层 `requireGlobalConfigWrite`
 * 与 S-03 的确认端点各自把关）。
 */

import { GovernanceError } from '../governance-errors.js';
import { loadConfig, type KiConfig } from '../config.js';
import { resolveLlmStatus, type LlmStatus } from '../chat/llm-client.js';
import { findEventIn, readAllEvents } from './store.js';
import { readNormalizedAnalysisDoc } from './analysis-runner.js';
import {
  CURRENT_BOOT_ID,
  isZombie,
  listSinkDocs,
  patchSinkDoc,
  readSinkDoc,
  withSinkLock,
  writeSinkDocUnlocked,
  type SinkChange,
  type SinkDoc,
  type SinkStatus,
} from './sink-store.js';
import { resolveSinkTarget } from '../sink-scope.js';
import { registerActiveSinkRun, unregisterActiveSinkRun } from './sink-run-registry.js';
import { normalizeSinkExtraPrompt, runSink, type SinkRunnerDeps, type SinkRunTarget } from './sink-runner.js';

interface ActiveSink {
  runId: string;
  startedAt: number;
  controller: AbortController;
  canceledByUser: boolean;
}

const activeSinks = new Map<string, ActiveSink>();
/** 已完成启动恢复的 scope（每进程一次） */
const recoveredScopes = new Set<string>();

function sinkKey(scope: string, eventId: string): string {
  return `sink:${scope}:${eventId}`;
}

export function isSinkActive(scope: string, eventId: string): boolean {
  return activeSinks.has(sinkKey(scope, eventId));
}

export function listActiveSinkIds(scope: string): string[] {
  const prefix = `sink:${scope}:`;
  return [...activeSinks.keys()].filter((k) => k.startsWith(prefix)).map((k) => k.slice(prefix.length));
}

/**
 * 最近结束的沉淀（列表行「已沉淀 / 沉淀失败」）。
 *
 * 与分析的 `finishedRuns` 同款：进程内 Map 快速命中，首次查询按 scope 从磁盘
 * `.sink.json` 预热一次 —— 否则 daemon 重启后「跑完但没看」的提示会全部消失。
 *
 * 只存终态（ready / skipped / failed）；cancelled 不提示，queued/running 由
 * `listActiveSinkIds` 负责。
 */
export interface FinishedSinkView {
  eventId: string;
  status: 'ready' | 'skipped' | 'failed';
  runId: string;
  mode: 'manual' | 'auto';
  closedAt: number | null;
  finishedAt: number;
}

const FINISHED_SINK_STATUSES = new Set<SinkStatus>(['ready', 'skipped', 'failed']);
const finishedSinks = new Map<string, FinishedSinkView>();
const FINISHED_SINKS_MAX = 200;
const primedFinishedSinkScopes = new Set<string>();

function finishedSinkKey(scope: string, eventId: string): string {
  return `${scope}\u0000${eventId}`;
}

/** 该 sink 产物是否属于事件**当前**的收口周期 / 手动未收口运行 */
function isCurrentSinkCycle(
  doc: Pick<SinkDoc, 'closedAt'>,
  event: { closedAt: number | null } | undefined,
): boolean {
  if (!event) return false;
  // 重开后事件 closedAt=null，旧产物的非空 closedAt 属历史，不该在列表亮终态
  if (doc.closedAt === null) return event.closedAt === null;
  return event.closedAt === doc.closedAt;
}

function rememberFinishedSink(
  scope: string,
  doc: SinkDoc,
  events?: Map<string, { closedAt: number | null }>,
): void {
  if (!FINISHED_SINK_STATUSES.has(doc.status)) return;
  /*
   * 只在**当前收口周期**记入：重开后旧产物（closedAt 非空、事件 closedAt=null）
   * 或跨周期旧 ready 不该占列表终态。`events` 由磁盘预热一次传入，避免逐条读盘。
   */
  const eventMap = events ?? new Map(readAllEvents(scope).map((e) => [e.id, e] as const));
  if (!isCurrentSinkCycle(doc, eventMap.get(doc.eventId))) return;
  const key = finishedSinkKey(scope, doc.eventId);
  finishedSinks.delete(key);
  finishedSinks.set(key, {
    eventId: doc.eventId,
    status: doc.status as FinishedSinkView['status'],
    runId: doc.runId,
    mode: doc.mode,
    closedAt: doc.closedAt,
    finishedAt: doc.finishedAt ?? doc.startedAt,
  });
  while (finishedSinks.size > FINISHED_SINKS_MAX) {
    const oldest = finishedSinks.keys().next().value;
    if (!oldest) break;
    finishedSinks.delete(oldest);
  }
}

/** 新一轮开跑 / 重开 / 删除时清掉旧终态，避免列表残留「已沉淀」 */
export function forgetFinishedSink(scope: string, eventId: string): void {
  finishedSinks.delete(finishedSinkKey(scope, eventId));
}

function primeFinishedSinksFromDisk(scope: string): void {
  if (primedFinishedSinkScopes.has(scope)) return;
  primedFinishedSinkScopes.add(scope);
  const events = new Map<string, { closedAt: number | null }>(
    readAllEvents(scope).map((e) => [e.id, { closedAt: e.closedAt }] as const),
  );
  for (const doc of listSinkDocs(scope)) {
    if (!FINISHED_SINK_STATUSES.has(doc.status)) continue;
    rememberFinishedSink(scope, doc, events);
  }
}

/** 列表行「已沉淀 / 沉淀失败」的数据源（进程内缓存；首次查盘一次） */
export function listFinishedSinks(scope: string): FinishedSinkView[] {
  // 先把启动遗留的 queued/running 僵尸治成 failed（写盘 + 记入终态），否则列表永远缺这条
  recoverSinkScope(scope);
  primeFinishedSinksFromDisk(scope);
  const prefix = `${scope}\u0000`;
  const out: FinishedSinkView[] = [];
  for (const [key, item] of finishedSinks) {
    if (!key.startsWith(prefix)) continue;
    out.push(item);
  }
  return out.sort((a, b) => b.finishedAt - a.finishedAt).slice(0, FINISHED_SINKS_MAX);
}

/**
 * 自动触发在**写产物之前**失败（LLM 未配置 / 目标不可写 / 入队异常）时补一条 failed 产物。
 *
 * `startSinkRun` 的门禁顺序决定了这类错误发生在 `.sink.json` 之前；不补的话
 * 列表和详情都以为“从没触发过”。只在事件仍是同一收口周期时补，重开后不写历史。
 */
export async function recordSinkAutoFailure(
  scope: string,
  event: { id: string; closedAt: number | null },
  err: unknown,
): Promise<void> {
  if (event.closedAt === null) return;
  const current = findEventIn(readAllEvents(scope), event.id);
  if (!current || current.closedAt === null || current.closedAt !== event.closedAt) return;

  const code = err instanceof GovernanceError ? err.code : 'SINK_FAILED';
  const message = err instanceof Error ? err.message : String(err);
  const now = Date.now();
  const doc: SinkDoc = {
    version: 1,
    eventId: event.id,
    scope,
    runId: `sink_failed_${now.toString(36)}`,
    bootId: CURRENT_BOOT_ID,
    mode: 'auto',
    status: 'failed',
    closedAt: event.closedAt,
    startedAt: now,
    finishedAt: now,
    decision: null,
    reason: null,
    summary: null,
    targetScope: scope,
    wikiRoot: '',
    wiki: null,
    view: null,
    scopeLink: null,
    changes: [],
    pendingDelete: null,
    actor: 'auto',
    errorCode: code,
    errorMessage: message,
  };

  const created = await withSinkLock(scope, event.id, 'sink-auto-fail', async () => {
    const existing = readSinkDoc(scope, event.id);
    /*
     * 已有在跑 / 已收尾的产物一律不覆盖（哪怕属于上一收口周期）：
     * 旧 ready 是有效产物，自动路径没拿到覆盖确认时不能把它改成 failed；
     * 真实冲突（旧 ready 需 forceOverwrite）由 startSinkRun 抛 409 / 钩子日志暴露。
     */
    if (existing && (existing.status === 'queued' || existing.status === 'running'
      || existing.status === 'ready' || existing.status === 'skipped')) {
      return null;
    }
    writeSinkDocUnlocked(scope, event.id, doc);
    return doc;
  }).catch(() => null);
  if (created) rememberFinishedSink(scope, created);
}

function deps(d?: SinkRunnerDeps): SinkRunnerDeps {
  return d ?? {};
}

/**
 * 启动一次沉淀。`reused=true` 表示已有在跑/在排队的运行，调用方应直接展示现状而非报错。
 *
 * 覆盖保护：已有 `ready` 产物且未显式 `forceOverwrite` → 409 `SINK_FORCE_CONFIRM_REQUIRED`，
 * `details.sink` 带现有产物供前端展示「会覆盖上一版 wiki」。
 */
export async function startSinkRun(
  scope: string,
  eventId: string,
  opts?: {
    mode?: 'manual' | 'auto';
    forceOverwrite?: boolean;
    actor?: 'user' | 'auto';
    /** 用户本次填写的补充提示词（可选；不传 = 不追加块） */
    extraPrompt?: string;
    deps?: SinkRunnerDeps;
  },
): Promise<{ doc: SinkDoc; reused: boolean }> {
  const mode = opts?.mode ?? 'manual';
  const actor = opts?.actor ?? (mode === 'auto' ? 'auto' : 'user');
  const extraPrompt = normalizeSinkExtraPrompt(opts?.extraPrompt);
  const runnerDeps = deps(opts?.deps);

  const cfg = (runnerDeps.loadConfigFn ?? loadConfig)();
  const event = findEventIn(readAllEvents(scope), eventId);
  if (!event) {
    throw new GovernanceError('EVENT_NOT_FOUND', `事件「${eventId}」不存在`, { eventId });
  }

  // 读侧顺手治僵尸：否则下面的 reused 分支会把死掉的运行当成"在跑"
  const healed = healZombie(scope, event.id);
  const existing = healed ?? readSinkDoc(scope, event.id);
  // 已收尾的产物顺手记入列表终态缓存（重启预热 / 幂等复用都走这里）
  if (healed) rememberFinishedSink(scope, healed);
  else if (existing && FINISHED_SINK_STATUSES.has(existing.status)) rememberFinishedSink(scope, existing);

  const key = sinkKey(scope, event.id);
  if (activeSinks.has(key) || existing?.status === 'queued' || existing?.status === 'running') {
    return { doc: existing ?? mustRead(scope, event.id), reused: true };
  }

  /*
   * 自动触发的幂等（S-01 §3.1）：同一 `closedAt` 已经有结论（ready/skipped）就复用，
   * 不等同于手动重跑的「覆盖保护」—— 自动路径不应把 409 抛给关闭流程。
   * `closedAt` 不同（重开再关闭 = 新周期）才允许新跑。
   */
  if (mode === 'auto') {
    if (event.closedAt === null) {
      throw new GovernanceError('EVENT_NOT_CLOSED', '事件尚未收口，不能自动沉淀', { eventId: event.id });
    }
    if (existing && existing.closedAt === event.closedAt
      && (existing.status === 'ready' || existing.status === 'skipped')) {
      return { doc: existing, reused: true };
    }
  }

  if (existing?.status === 'ready' && opts?.forceOverwrite !== true) {
    throw new GovernanceError(
      'SINK_FORCE_CONFIRM_REQUIRED',
      '该事件已有沉淀产物，重新沉淀会覆盖上一版 wiki；请确认后重试',
      { sink: existing },
    );
  }

  // ── 前置门禁：LLM 可用 → 目标可写 ──
  // 顺序不可调换：目标解析会**自动建库**（写 config + 建目录），
  // 若 LLM 没配也先建库，每个关闭的事件都会留下一个永远不会被使用的 `-wiki` 库。
  assertLlmReady(cfg, runnerDeps);
  const resolved = await resolveSinkTarget(cfg, scope, { create: true });
  const target = resolved.target;
  if (resolved.warnings.length > 0) {
    for (const w of resolved.warnings) console.warn(`[sink] ${scope}/${event.id}：${w}`);
  }

  const now = (runnerDeps.nowFn ?? (() => Date.now()))();
  const runId = `sink_${now.toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
  /** 记录是哪一次分析结论被沉淀（排查「沉淀内容与分析不一致」时的一级线索） */
  const analysisRunId = readNormalizedAnalysisDoc(scope, event.id).draft?.runId ?? null;

  // 新一轮开始：旧的终态提示先作废，列表应显示「沉淀中」而不是上一轮的「已沉淀」
  forgetFinishedSink(scope, event.id);

  const doc: SinkDoc = {
    version: 1,
    eventId: event.id,
    scope,
    runId,
    bootId: CURRENT_BOOT_ID,
    mode,
    status: 'queued',
    closedAt: event.closedAt ?? null,
    startedAt: now,
    decision: null,
    reason: null,
    summary: null,
    targetScope: target.writeScope,
    wikiRoot: target.wikiRoot,
    wiki: null,
    view: target.view,
    scopeLink: target.scopeLink,
    changes: [],
    pendingDelete: null,
    actor,
    ...(analysisRunId ? { analysisRunId } : {}),
  };

  // 锁内再判一次：两个请求同时进来时，只有一个能写初始产物
  const created = await withSinkLock(scope, event.id, 'sink-enqueue', async () => {
    const current = readSinkDoc(scope, event.id);
    if (current?.status === 'queued' || current?.status === 'running') return current;
    writeSinkDocUnlocked(scope, event.id, doc);
    return doc;
  });
  if (created.runId !== runId) {
    if (FINISHED_SINK_STATUSES.has(created.status)) rememberFinishedSink(scope, created);
    return { doc: created, reused: true };
  }

  const controller = new AbortController();
  activeSinks.set(key, { runId, startedAt: now, controller, canceledByUser: false });
  // 供 members / refs 的「已收口」守卫判定旁路是否成立（双条件：事件 + 活跃 runId）
  registerActiveSinkRun(scope, event.id, runId);

  // 异步执行：调用方（HTTP / 关闭钩子）不等它
  setImmediate(() => {
    void executeBackground({ scope, eventId: event.id, runId, target, closedAt: event.closedAt ?? null, controller, ...(extraPrompt ? { extraPrompt } : {}), deps: runnerDeps })
      .catch((err: unknown) => {
        console.error(`[sink] 后台任务未捕获异常 (${scope}/${event.id}):`, err);
      });
  });

  return { doc, reused: false };
}

async function executeBackground(input: {
  scope: string;
  eventId: string;
  runId: string;
  target: SinkRunTarget;
  closedAt: number | null;
  controller: AbortController;
  /** 用户本次填写的补充提示词（可选；不传 = 不追加块） */
  extraPrompt?: string;
  deps: SinkRunnerDeps;
}): Promise<void> {
  const { scope, eventId, runId } = input;
  const key = sinkKey(scope, eventId);

  await patchSinkDoc(scope, eventId, 'sink-start', (cur) => (
    cur.runId === runId && cur.status === 'queued' ? { ...cur, status: 'running' } : null
  )).catch(() => null);

  let result;
  try {
    result = await runSink({
      scope,
      eventId,
      runId,
      target: input.target,
      closedAt: input.closedAt,
      controller: input.controller,
      ...(input.extraPrompt ? { extraPrompt: input.extraPrompt } : {}),
      deps: input.deps,
    });
  } catch (err) {
    // 前置门禁（LLM / 工具 / 目标）在 runner 里抛治理错误：落到 failed，错误码透出给卡片
    const code = err instanceof GovernanceError ? err.code : 'SINK_OUTPUT_INVALID';
    const failed = await patchSinkDoc(scope, eventId, 'sink-fail', (cur) => (
      cur.runId === runId
        ? {
            ...cur,
            status: 'failed',
            finishedAt: Date.now(),
            errorCode: code,
            errorMessage: (err as Error).message,
          }
        : null
    )).catch(() => null);
    if (failed) rememberFinishedSink(scope, failed);
    activeSinks.delete(key);
    unregisterActiveSinkRun(scope, eventId, runId);
    return;
  }

  const finishedAt = input.deps.nowFn ? input.deps.nowFn() : Date.now();
  const finishedDoc = await patchSinkDoc(scope, eventId, 'sink-finish', (cur) => {
    if (cur.runId !== runId) return null;
    return {
      ...cur,
      status: result.status,
      finishedAt,
      decision: result.decision,
      ...(result.reason ? { reason: result.reason } : {}),
      ...(result.summary ? { summary: result.summary } : {}),
      wiki: result.wiki,
      // result.changes 已按真实工具轨迹归集；cur.changes 里工具侧直接写入的审计（如 unlink）不丢
      changes: mergeSinkAuditChanges(cur.changes, result.changes),
      metrics: result.metrics,
      // 待删除计划只由运行中的 ki_sink_delete 工具经护栏写入（cur.pendingDelete），收尾不丢弃
      pendingDelete: cur.pendingDelete,
      ...(result.errorCode ? { errorCode: result.errorCode } : {}),
      ...(result.errorMessage ? { errorMessage: result.errorMessage } : {}),
    };
  }).catch(() => null);

  if (finishedDoc) rememberFinishedSink(scope, finishedDoc);
  activeSinks.delete(key);
  unregisterActiveSinkRun(scope, eventId, runId);
}

/**
 * 合入运行中工具直接写进 `cur.changes` 的审计记录（典型：`ki_sink_delete` 的 unlink 审计）。
 * `computed`（按工具轨迹归集的清单）优先；同一文档已有行时不重复追加，避免前端「按文档取首行」展示错位。
 */
export function mergeSinkAuditChanges(existing: readonly SinkChange[], computed: readonly SinkChange[]): SinkChange[] {
  const out = [...computed];
  const docKeys = new Set(out.map((c) => `${c.scope}\u0000${c.group}\u0000${c.name}`));
  for (const item of existing) {
    const docKey = `${item.scope}\u0000${item.group}\u0000${item.name}`;
    if (docKeys.has(docKey)) continue;
    docKeys.add(docKey);
    out.push(item);
  }
  return out;
}

function mustRead(scope: string, eventId: string): SinkDoc {
  const doc = readSinkDoc(scope, eventId);
  if (!doc) throw new GovernanceError('SINK_RUN_NOT_ACTIVE', '沉淀产物不存在', { eventId });
  return doc;
}

function assertLlmReady(cfg: KiConfig, d: SinkRunnerDeps): LlmStatus {
  const status = (d.resolveLlmStatusFn ?? resolveLlmStatus)(cfg, cfg._configPath ?? '');
  if (status.ackRequired) {
    throw new GovernanceError('SINK_DISCLOSURE_REQUIRED', '尚未确认知识库内容外发给上游模型，请先完成隐私确认');
  }
  if (!status.enabled) {
    throw new GovernanceError('SINK_LLM_UNAVAILABLE', status.reason ?? '未配置 LLM 模型，无法执行 AI 沉淀');
  }
  if (!status.supportsTools) {
    throw new GovernanceError('SINK_TOOLS_UNSUPPORTED', '当前模型未启用工具调用，无法执行 AI 沉淀');
  }
  return status;
}

/** 僵尸 → failed(INTERRUPTED)；返回治好的文档（非僵尸返回 null） */
export function healZombie(scope: string, eventId: string): SinkDoc | null {
  /*
   * 本进程里**正在跑**的运行永远不是僵尸。
   * 只看 `now - startedAt > 120s` 会把长任务（多轮工具 / 慢模型）在读状态时误判失败：
   * 卡片瞬间显示「失败」，而 runner 稍后又写回 ready —— 用户看到状态来回跳。
   * 跨进程重启由 `bootId` 判定，仍然有效。
   */
  if (isSinkActive(scope, eventId)) return null;
  const doc = readSinkDoc(scope, eventId);
  if (!doc || !isZombie(doc)) return null;
  const next: SinkDoc = {
    ...doc,
    status: 'failed',
    finishedAt: Date.now(),
    errorCode: 'SINK_INTERRUPTED',
    errorMessage: '上次运行未正常结束（进程重启或卡死），可重试',
  };
  try {
    writeSinkDocUnlocked(scope, eventId, next);
  } catch {
    return next;
  }
  return next;
}

/** 读状态（含僵尸自愈）；不存在返回 null */
export function getSinkDoc(scope: string, eventId: string): SinkDoc | null {
  return healZombie(scope, eventId) ?? readSinkDoc(scope, eventId);
}

/** 取消：幂等（没在跑返回 false，不报错） */
export async function cancelSinkRun(scope: string, eventId: string): Promise<boolean> {
  const key = sinkKey(scope, eventId);
  const active = activeSinks.get(key);
  if (active) {
    forgetFinishedSink(scope, eventId);
    active.canceledByUser = true;
    active.controller.abort();
    return true;
  }
  const doc = getSinkDoc(scope, eventId);
  if (doc?.status === 'queued') {
    forgetFinishedSink(scope, eventId);
    await patchSinkDoc(scope, eventId, 'sink-cancel', (cur) => (
      cur.status === 'queued' ? { ...cur, status: 'cancelled', finishedAt: Date.now() } : null
    )).catch(() => null);
    return true;
  }
  return false;
}

/**
 * 启动恢复（每个 scope 懒执行一次，首次访问时触发）。
 *
 * 处理两种残留：
 *   · `running` 僵尸 → failed(INTERRUPTED)；
 *   · `queued` 残留 → failed(INTERRUPTED)（**保守**：自动重跑需要「自动沉淀开关」，
 *     B6/B7 接入开关后再改为重新入队；静默重跑会在用户关掉开关后仍烧模型）。
 */
export function recoverSinkScope(scope: string): void {
  if (recoveredScopes.has(scope)) return;
  recoveredScopes.add(scope);
  let docs: SinkDoc[];
  try {
    docs = listSinkDocs(scope);
  } catch {
    return;
  }
  for (const doc of docs) {
    if (isSinkActive(scope, doc.eventId)) continue;
    const healed = healZombie(scope, doc.eventId);
    if (healed) {
      rememberFinishedSink(scope, healed);
      continue;
    }
    if (doc.status === 'queued') {
      try {
        const failed: SinkDoc = {
          ...doc,
          status: 'failed',
          finishedAt: Date.now(),
          errorCode: 'SINK_INTERRUPTED',
          errorMessage: '排队时进程重启，已标记中断；请重试',
        };
        writeSinkDocUnlocked(scope, doc.eventId, failed);
        rememberFinishedSink(scope, failed);
      } catch { /* 单条失败不影响其他条目 */ }
    }
  }
}
