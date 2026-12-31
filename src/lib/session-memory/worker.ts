import { assemble, infer, proposals, sceneSchema, selection, type Model, type Step } from './prompts.js';
import { applyOrganizeOutput, navigationOnly, type OrganizeOutput } from './organize.js';
import { eventAnchorId, readAnchorStore, resolveAnchorId, type AnchorStoreFile } from '../memory/anchors.js';
import {
  type Actor, SCOPE_OWNER,
  DAY,
  hash,
  snapshot,
  trace,
  transaction,
  type Thread,
  type Turn,
  type State,
} from './store.js';
import { bind, candidates, catalog, clean, current, events, search, authorized } from './domain.js';
import { clearReady, inFlightKeys, publishBatch } from './batch.js';

export const DEDUP_PROBE_TIMEOUT_MS = 1000;

export interface Dependencies {
  check: () => boolean;
  model?: Model;
  lookup?: typeof search;
  project?: string;
}
export interface Job {
  a: Actor | { scope: string; web: true };
  threadId: string;
  grant: string;
}
function jobConsent(db: State, j: Job) {
  if (!('web' in j.a)) return authorized(db, j.a);
  if (!db.scopeConsent) throw Error('SESSION_NOT_AUTHORIZED');
  return db.scopeConsent;
}
function valid(db: State, j: Job, deps: Dependencies) {
  const g = jobConsent(db,j);
  const t = 'web' in j.a ? db.threads.find(x => x.owner === SCOPE_OWNER && x.threadId === j.threadId && x.grant === j.grant)
    : current(db, j.a, j.threadId, j.a.host);
  if (!t) throw Error('UNKNOWN_THREAD');
  if (!deps.check() || g.revision !== j.grant || !g.model || t.paused) throw Error('SESSION_STALE');
  return t;
}
function excerpt(t: Turn) {
  return { seq: t.seq, prompt: t.prompt?.slice(0, 2500), reply: t.reply?.slice(0, 1800) };
}
async function invoke(j: Job, deps: Dependencies, step: Step, values: unknown[]) {
  const input = assemble(step, values);
  valid(snapshot(j.a.scope), j, deps);
  const output = await (deps.model ?? infer)(step, input);
  return { output, version: String(input.revision) };
}
async function predict(j: Job, deps: Dependencies, t: Thread, phase: { step: 'scene' | 'select'; start: number }) {
  const scope = j.a.scope,
    version = t.revision,
    seq = t.pendingScene;
  const recent = t.turns
    .filter((r) => !r.interrupted && r.time > Date.now() - DAY && r.seq <= seq!)
    .slice(-4);
  if (!recent.length) {
    // 空轮次没有可判断的内容：清掉待判标记，避免每次后续事件都空跑重试
    await transaction(scope, (db) => {
      const live = valid(db, j, deps);
      if (live.pendingScene === seq) {
        delete live.pendingScene;
        trace(live, 'skipped', { reason: 'no-turns', seq });
      }
    });
    return;
  }
  const open = events(scope).filter((e) => !t.blocked.includes(e.id));
  const options = open.sort((a, b) => Number(b.id === t.task) - Number(a.id === t.task)).slice(0, 12);
  const project = deps.project || jobConsent(snapshot(scope), j).project || scope;
  const result = await invoke(j, deps, 'scene', [
    clean(project).slice(0, 700),
    recent.map(excerpt),
    t.scene ?? null,
    options.map((e) => ({ number: e.shortId, title: clean(e.title) })),
  ]);
  let scene: ReturnType<typeof sceneSchema.parse>;
  try {
    scene = sceneSchema.parse(result.output);
    if ([scene.goal, scene.stage, scene.evidence, ...scene.anchors, ...scene.constraints].some((v) => clean(v) !== v))
      throw Error('SENSITIVE_OUTPUT');
  } catch (err) {
    // 场景输出校验失败属终态：清掉待判标记，避免后续每个事件都重复调用同一轮模型
    const reason = (err as Error).message === 'SENSITIVE_OUTPUT' ? 'SENSITIVE_OUTPUT' : 'INVALID_SCENE';
    await transaction(scope, (db) => {
      const live = valid(db, j, deps);
      if (live.pendingScene === seq) {
        delete live.pendingScene;
        trace(live, 'failed', { reason, seq, detail: `${reason === 'INVALID_SCENE' ? '场景输出格式校验失败' : '输出包含敏感信息'} · ${Date.now() - phase.start}ms` });
      }
    }).catch(() => { /* 撤权/线程消失时不再写历史 */ });
    return;
  }
  const match = options.find((e) => e.shortId === scene.eventIds[0]);
  if (scene.eventIds.length > 1 || (scene.eventIds.length && !match)) scene.eventReview = true;
  const next = await transaction(scope, (db) => {
    const live = valid(db, j, deps);
    if (live.revision !== version || live.pendingScene !== seq) return;
    if (
      scene.change !== 'unchanged' &&
      scene.change !== 'uncertain' &&
      !scene.review &&
      !scene.eventReview &&
      match &&
      (!live.task || live.links.find((l) => l.event === live.task)?.via === 'model') &&
      events(scope).some((e) => e.id === match.id)
    ) {
      bind(live, match.id, 'task', 'model');
      const turn = live.turns.find((r) => r.seq === seq);
      if (turn) turn.event = match.id;
    }
    trace(live, 'scene', { scene, reason: result.version, seq });
    if (scene.change === 'unchanged' || scene.change === 'uncertain' || scene.review) {
      delete live.pendingScene;
      return;
    }
    live.scene = scene;
    clearReady(live, 'scene-change');
    return { revision: live.revision, task: live.task };
  });
  if (!next) return;
  phase.step = 'select';
  phase.start = Date.now();
  return selectForScene(j,deps,scene,next,seq!,options);
}
async function selectForScene(j:Job,deps:Dependencies,scene:NonNullable<Thread['scene']>,
  next:{revision:number;task?:string},seq:number, options:ReturnType<typeof events>) {
  const scope = j.a.scope;
  const q = scene.anchors.join(' ') || scene.goal;
  const ranked = await (deps.lookup ?? search)(scope, q);
  const db = snapshot(scope),
    fresh = valid(db, j, deps);
  if (fresh.revision !== next.revision) return;
  const inflight = inFlightKeys(fresh);
  const hits = candidates(catalog(scope, db, next.task, fresh.threadId), q, ranked, true).filter(
    (v) => !fresh.seen.includes(v.key) && !inflight.has(v.key),
  );
  const chosen = hits.length
    ? selection.parse(
        (
          await invoke(j, deps, 'select', [
            scene,
            scene.anchors,
            hits.slice(0, 10).map(({ key, text, event, updatedAt, source }) => ({
              id: key, text: text.slice(0, 600), currentEvent: !!event && event === next.task, updatedAt, source,
            })),
            clean(options.find((e) => e.id === next.task)?.title),
          ])
        ).output,
      )
    : { selected: [], review: [], reason: 'no-match' };
  await transaction(scope, (d) => {
    const live = valid(d, j, deps);
    if (live.revision !== next.revision || live.pendingScene !== seq) return;
    const keys = [...new Set(chosen.selected)].filter(
      (k) => hits.slice(0, 10).some((v) => v.key === k) && !chosen.review.includes(k),
    );
    publishBatch(live, keys, seq);
    delete live.pendingScene;
    trace(live, 'prepared', { keys, reason: clean(chosen.reason), seq });
  });
}
export { navigationOnly };
function pending(t: Thread) {
  return t.turns.filter(
    (r) => !r.done && !r.interrupted && r.seq <= t.until && r.time > Date.now() - DAY && r.prompt && r.reply,
  );
}
type OrganizeOutcome =
  | { status: 'done' }
  | { status: 'none' }
  | { status: 'stale' }
  | { status: 'busy' }
  | { status: 'failed'; group: string }
  | { status: 'dedup'; group: string };

/** 按「事件归属（未绑事件为 ''）」分组退避：首次失败 1 分钟，其后 2/4/8/16 分钟递增，封顶 30 分钟 */
function backoffMinutes(failures: number): number {
  return Math.min(30, 2 ** Math.min(Math.max(0, failures - 1), 5));
}

/** 脱敏失败摘要：只含错误类别、超时阶段、耗时与 Schema 字段路径，绝不写原始对话或上游响应体 */
export function describeOrganizeError(err: unknown, elapsedMs?: number, label = '整理'): string {
  const e = err as { code?: string; phase?: string; name?: string; message?: string; issues?: Array<{ path?: unknown[]; code?: string }> } | undefined;
  const suffix = elapsedMs === undefined ? '' : ` · ${Math.max(0, Math.round(elapsedMs))}ms`;
  const code = e?.code || '';
  if (e?.name === 'LlmTimeoutError' || code === 'LLM_TIMEOUT') {
    const phase = e?.phase || 'overall';
    const label = phase === 'first-byte' ? '首字节超时' : phase === 'idle' ? '流内静默超时' : '整体超时';
    return `${label}(${phase})${suffix}`;
  }
  if (e?.name === 'ZodError' || Array.isArray(e?.issues)) {
    const first = e?.issues?.[0];
    const path = Array.isArray(first?.path) ? first.path.map((p) => String(p)).join('.') : '';
    return `输出格式校验失败${path ? `(${path}${first?.code ? ' ' + first.code : ''})` : ''}${suffix}`;
  }
  if (code === 'LLM_INVALID_JSON') return `模型未返回合法 JSON${suffix}`;
  if (code === 'LLM_UPSTREAM' || e?.name === 'LlmUpstreamError') return `模型上游请求失败${suffix}`;
  if (code === 'RESPONSE_TOO_LONG' || e?.message === 'RESPONSE_TOO_LONG') return `模型输出超长${suffix}`;
  if (e?.message === 'INVALID_EVIDENCE') return `证据轮次校验未通过${suffix}`;
  if (code === 'SETTINGS_CONFIG_CORRUPT' || e?.message === 'SETTINGS_CONFIG_CORRUPT') return '运行参数文件损坏(SETTINGS_CONFIG_CORRUPT)';
  if (code === 'PROMPT_CONFIG_CORRUPT' || e?.message === 'PROMPT_CONFIG_CORRUPT') return '提示词配置损坏(PROMPT_CONFIG_CORRUPT)';
  if (e?.message === 'TOOLS_DISABLED') return '模型尝试调用工具已拒绝(TOOLS_DISABLED)';
  if (e?.message === 'MODEL_UNAVAILABLE') return `模型未配置(MODEL_UNAVAILABLE)`;
  return `${label}异常(${e?.name && e.name !== 'Error' ? e.name : 'Error'})${suffix}`;
}

async function organize(
  j: Job,
  deps: Dependencies,
  t: Thread,
  excluded: ReadonlySet<string>,
  manual?: number[],
): Promise<OrganizeOutcome> {
  const scope = j.a.scope,
    version = t.revision;
  const nowMs = Date.now();
  const rows = pending(t).filter((r) => !excluded.has(r.event ?? '') && (!manual || manual.includes(r.seq)));
  if (!rows.length) return { status: 'none' };
  // 从未被本轮排除、且不在退避期的事件分组里挑最早的轮次作为批次起点：
  // 同一事件内部始终按 seq 顺序取最多 6 轮，失败组在退避期让位给其它事件，不再堵死队头。
  const anchor = rows.find((r) => {
    const cursor = t.organizeBackoff?.[r.event ?? ''];
    return manual || !cursor || (!cursor.manualOnly && cursor.nextAt <= nowMs);
  });
  if (!anchor) return { status: 'none' };
  const event = anchor.event;
  const group = event ?? '';
  const batch = rows.filter((r) => (r.event ?? '') === group).slice(0, 6);
  const summary = events(scope).find((e) => e.id === event);
  if (event && !summary) {
    const ok = await transaction(scope, (d) => {
      const live = valid(d, j, deps);
      if (live.revision !== version) return false;
      for (const r of live.turns)
        if (batch.some((b) => b.seq === r.seq)) {
          r.done = true;
          delete r.prompt;
          delete r.reply;
        }
      if (live.organizeBackoff) delete live.organizeBackoff[group];
      trace(live, 'skipped', { reason: 'closed-event', event });
      return true;
    });
    return ok ? { status: 'done' } : { status: 'stale' };
  }
  const startedAt = Date.now();
  // 比对 / 候选检索服务存活探测（Q37：结果不参与候选合并，失败/超时 → 本批暂缓并清 timer）
  const probeTimeoutMs = DEDUP_PROBE_TIMEOUT_MS;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let probeFailed = false;
  try {
    const query = batch.map((r) => r.prompt ?? '').join('\n').slice(0, 2000);
    probeFailed = (await Promise.race([
      (deps.lookup ?? search)(scope, query).then(() => false, () => true),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(true), probeTimeoutMs);
      }),
    ])) as boolean;
  } catch {
    probeFailed = true;
  } finally {
    if (timer) clearTimeout(timer);
  }
  if (probeFailed) {
    let backoffSaved = false;
    try {
      backoffSaved = await transaction(scope, (db) => {
        const live = valid(db, j, deps);
        if (live.revision !== version) return false;
        live.organizeBackoff = live.organizeBackoff || {};
        const failures = (live.organizeBackoff[group]?.failures ?? 0) + 1;
        const nextAt = Date.now() + backoffMinutes(failures) * 60_000;
        live.organizeBackoff[group] = { failures, nextAt };
        trace(live, 'failed', {
          reason: 'dedup',
          detail: '比对服务不可用（延后重试）',
          event: event || undefined,
          seq: batch[0]?.seq ?? anchor.seq,
          retry: { failures, nextAt, turns: batch.map((r) => r.seq) },
        });
        return true;
      });
    } catch (txErr) {
      if ((txErr as { code?: string })?.code === 'SCOPE_OPERATION_BUSY') return { status: 'busy' };
    }
    return backoffSaved ? { status: 'dedup', group } : { status: 'stale' };
  }
  try {
    const store: AnchorStoreFile = readAnchorStore(scope);
    const stateSnap = snapshot(scope);
    // 候选：事件内 active + review；无事件（未绑事件）只取普通 active（旧普通待确认不参与内部整理）
    const scopedCandidates = stateSnap.memories
      .filter((m) => (event ? m.event === event : !m.event)
        && (m.state === 'active' || (!!event && m.state === 'review')))
      .slice(-20);
    const previous = scopedCandidates.map((m) => ({
      id: m.id,
      title: m.title,
      anchor: m.anchor,
      anchorId: resolveAnchorId(store, m),
      condition: m.condition,
      body: m.body,
      state: m.state,
      sourceThreads: m.sourceThreads ?? [m.thread],
      updatedAt: m.updatedAt ?? m.created,
    }));
    // Q37 / Q55：提示词内只给归属所需字段（不带期限/权限配置），事件标题统一过 clean
    const cleanEventTitle = summary ? clean(summary.title) : undefined;
    const anchorsView = [
      ...store.anchors
        .filter((a) => a.kind === 'normal' && a.status === 'active')
        .map((a) => ({ id: a.id, kind: 'normal', name: a.name, aliases: a.aliases })),
      ...(event && summary
        ? [{ id: eventAnchorId(event), kind: 'event', name: cleanEventTitle ?? '', aliases: [] as string[] }]
        : []),
    ];
    const result = await invoke(j, deps, 'organize', [
      batch.map(excerpt),
      t.task === event ? (t.scene ?? null) : null,
      previous,
      cleanEventTitle,
      anchorsView,
    ]);
    const output: OrganizeOutput = proposals.parse(result.output);
    const ok = await transaction(scope, (db) => {
      const live = valid(db, j, deps);
      if (
        live.revision !== version ||
        !jobConsent(db,j).organize ||
        (event && !events(scope).some((e) => e.id === event))
      )
        return false;
      const due = pending(live);
      if (
        batch.some(
          (b) =>
            !due.some(
              (r) => r.seq === b.seq && r.event === event && r.reply === b.reply && r.prompt === b.prompt,
            ),
        )
      )
        return false;
      const now = Date.now();
      const applied = applyOrganizeOutput(
        {
          db,
          live,
          ...(event ? { event } : {}),
          ...(cleanEventTitle ? { eventTitle: cleanEventTitle } : {}),
          batch,
          now,
          store,
        },
        output,
      );
      const autoTrigger = t.ended ? 'end' : 'compact';
      trace(live, 'organized', {
        seq: anchor.seq, event, keys: applied.created, reason: result.version,
        ...(applied.proposalIds.length ? { proposalIds: applied.proposalIds } : {}),
        ...(applied.skipped.length ? { skippedReasons: applied.skipped } : {}),
        batch: { turns: batch.map(r => r.seq), trigger: manual ? 'manual' : autoTrigger },
      });
      for (const r of due)
        if (batch.some((b) => b.seq === r.seq)) {
          r.done = true;
          delete r.prompt;
          delete r.reply;
        }
      if (live.organizeBackoff) delete live.organizeBackoff[group];
      return true;
    });
    return ok ? { status: 'done' } : { status: 'stale' };
  } catch (err) {
    const code = (err as { code?: string })?.code || '';
    const message = (err as Error)?.message || '';
    if (code === 'SCOPE_OPERATION_BUSY') {
      return { status: 'busy' };
    }
    if (message === 'SESSION_STALE' || message === 'SESSION_NOT_AUTHORIZED' || message === 'UNKNOWN_THREAD') {
      return { status: 'stale' };
    }
    const detail = describeOrganizeError(err, Date.now() - startedAt);
    let backoffSaved = false;
    try {
      backoffSaved = await transaction(scope, (db) => {
        const live = valid(db, j, deps);
        if (live.revision !== version) return false;
        live.organizeBackoff = live.organizeBackoff || {};
        const failures = (live.organizeBackoff[group]?.failures ?? 0) + 1;
        const manualOnly = (err as { retryable?: boolean } | null)?.retryable === false;
        const nextAt = Date.now() + (manualOnly ? 0 : backoffMinutes(failures) * 60_000);
        live.organizeBackoff[group] = { failures, nextAt, manualOnly };
        trace(live, 'failed', {
          reason: 'organize', detail, event: event || undefined, seq: batch[0]?.seq ?? anchor.seq,
          retry: { failures, nextAt, turns: batch.map(r => r.seq) },
        });
        return true;
      });
    } catch (txErr) {
      if ((txErr as { code?: string })?.code === 'SCOPE_OPERATION_BUSY') return { status: 'busy' };
      /* 撤权/线程消失时不再写历史 */
    }
    return backoffSaved ? { status: 'failed', group } : { status: 'stale' };
  }
}
// Single consumer per thread. Persistent cursors let a later callback retry failed work.
const running = new Map<string, Promise<void>>();
export function schedule(j: Job, deps: Dependencies) {
  const key = hash(j.a.scope, j.grant, j.threadId);
  const prior = running.get(key) ?? Promise.resolve();
  const run = prior
    .then(async () => {
      const phase: { step: 'scene' | 'select'; start: number } = { step: 'scene', start: Date.now() };
      try {
        const db = snapshot(j.a.scope),
          t = valid(db, j, deps);
        if (t.pendingScene) await predict(j, deps, t, phase);
      } catch (err) {
        await failed(j, deps, phase.step, err, Date.now() - phase.start);
      }
      try {
        // 本次调度内失败的事件组立即加入 excluded：既不阻塞后续其它事件，也不会在同一轮里死循环重试
        const excluded = new Set<string>();
        let staleCount = 0;
        // 给排队的后续 Hook 留出执行机会。已发出的请求仍按各自超时完成。
        const deadline = Date.now() + 10 * 60_000;
        for (let i = 0; i < 60 && Date.now() < deadline; i++) {
          const db = snapshot(j.a.scope),
            t = valid(db, j, deps);
          if (!jobConsent(db,j).organize || !pending(t).length) break;
          const outcome = await organize(j, deps, t, excluded);
          if (outcome.status === 'done') {
            staleCount = 0;
            continue;
          }
          if (outcome.status === 'busy') break;
          if (outcome.status === 'failed' || outcome.status === 'dedup') {
            excluded.add(outcome.group);
            continue;
          }
          if (outcome.status === 'stale' && staleCount++ < 5) {
            // 模型调用期间来了新输入导致 revision 前进：重读最新快照继续，而不是放弃本次调度剩余批次
            continue;
          }
          break;
        }
      } catch (err) {
        const code = (err as { code?: string })?.code || '';
        const message = (err as Error)?.message || '';
        if (
          code !== 'SCOPE_OPERATION_BUSY'
          && message !== 'SESSION_STALE' && message !== 'SESSION_NOT_AUTHORIZED' && message !== 'UNKNOWN_THREAD'
        ) {
          await failed(j, deps, 'organize', err);
        }
      }
    })
    .finally(() => {
      if (running.get(key) === run) running.delete(key);
    });
  running.set(key, run);
  return run;
}
async function failed(j: Job, deps: Dependencies, step: Step, err?: unknown, elapsed?: number) {
  try {
    const detail = err !== undefined ? describeOrganizeError(err, elapsed, '处理') : undefined;
    await transaction(j.a.scope, (db) => {
      const t = valid(db, j, deps);
      trace(t, 'failed', { reason: step, ...(detail ? { detail } : {}) });
    });
  } catch {
    /* Revocation also prohibits further history writes. */
  }
}

// Explicit Web action. Use the same per-thread queue, but never drain unrelated pending work.
export async function retryFailure(
  scope: string,
  grant: string,
  threadId: string,
  time: number,
  seq: number,
  reason: string,
  deps: Dependencies,
) {
  const j: Job = { a: { scope, web: true }, grant, threadId };
  const key = hash(scope, grant, threadId);
  if (running.has(key)) return 'busy';
  const execute = async () => {
    const db = snapshot(scope),
      t = valid(db, j, deps);
    const h = t.history.find(
      (x) => x.kind === 'failed' && x.time === time && x.seq === seq && x.reason === reason,
    );
    if (!h || time < Date.now() - 7 * DAY) return 'stale';
    if (reason === 'organize') {
      const retry = h.retry;
      if (
        !retry ||
        !jobConsent(db, j).organize ||
        t.organizeBackoff?.[h.event ?? '']?.nextAt !== retry.nextAt ||
        t.organizeBackoff[h.event ?? '']?.failures !== retry.failures ||
        !retry.turns.every((n) => pending(t).some((r) => r.seq === n && r.event === h.event))
      )
        return 'stale';
      return (await organize(j, deps, t, new Set(), retry.turns)).status;
    }
    const turn = t.turns.find((r) => r.seq === seq && !r.interrupted && r.time > Date.now() - DAY);
    if (
      !turn?.prompt ||
      (reason !== 'lookup' && (seq !== t.seq || t.ended)) ||
      !['lookup', 'scene', 'select', 'INVALID_SCENE', 'SENSITIVE_OUTPUT'].includes(reason)
    )
      return 'stale';
    const phase: { step: 'scene' | 'select'; start: number } = {
      step: reason === 'select' ? 'select' : 'scene',
      start: Date.now(),
    };
    if (reason === 'lookup') {
      // A past Hook cannot receive another response. Show the new candidate count only.
      try {
        const ranked = await (deps.lookup ?? search)(scope, turn.prompt);
        return transaction(scope, (d) => {
          const live = valid(d, j, deps);
          if (
            live.revision !== t.revision ||
            !live.turns.some((r) => r.seq === seq && r.prompt === turn.prompt)
          )
            return 'stale';
          // 失败记录的归属在写入时冻结，turn.event 可能已被模型重新关联。
          const hits = candidates(catalog(scope, d, h.event, live.threadId), turn.prompt!, ranked, /#\d+/.test(turn.prompt!));
          trace(live, 'lookup-retry', { keys: hits.map((v) => v.key), seq, event: h.event });
          return 'done';
        });
      } catch {
        await transaction(scope, (d) =>
          trace(valid(d, j, deps), 'failed', { seq, reason, event: h.event, detail: '重新检索失败' }),
        );
        return 'failed';
      }
    }
    if (reason === 'select' && !t.scene) return 'stale';
    const claimed = await transaction(scope, (d) => {
      const live = valid(d, j, deps);
      if (
        live.seq !== seq ||
        live.revision !== t.revision ||
        live.history
          .slice(
            live.history.findIndex(
              (x) => x.time === time && x.kind === 'failed' && x.seq === seq && x.reason === reason,
            ) + 1,
          )
          .some((x) => ['correct', 'prepared', 'linked', 'unlink', 'scene', 'failed'].includes(x.kind))
      )
        return false;
      live.pendingScene = seq;
      return true;
    });
    if (!claimed) return 'stale';
    try {
      if (reason === 'select') await selectForScene(j, deps, t.scene!, t, seq, events(scope));
      else await predict(j, deps, { ...t, pendingScene: seq }, phase);
      const last = valid(snapshot(scope), j, deps)
        .history.filter((x) => x.seq === seq && ['failed', 'scene', 'prepared'].includes(x.kind))
        .at(-1);
      if (last?.kind === 'failed') return 'failed';
      if (last?.kind === 'prepared' || last?.kind === 'scene') return 'done';
      return 'stale';
    } catch (err) {
      await failed(j, deps, phase.step, err, Date.now() - phase.start);
      return 'failed';
    }
  };
  const result = Promise.resolve()
    .then(execute)
    .catch((err) => {
      if (['SESSION_STALE', 'UNKNOWN_THREAD', 'SESSION_NOT_AUTHORIZED'].includes((err as Error).message))
        return 'stale';
      throw err;
    });
  const gate = result
    .then(
      () => {},
      () => {},
    )
    .finally(() => {
      if (running.get(key) === gate) running.delete(key);
    });
  running.set(key, gate);
  return result;
}
