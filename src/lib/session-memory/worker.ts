import { randomUUID } from 'node:crypto';
import { assemble, infer, proposals, sceneSchema, selection, type Model, type Step } from './prompts.js';
import {
  type Actor,
  DAY,
  hash,
  snapshot,
  trace,
  transaction,
  type Thread,
  type Turn,
  type State,
} from './store.js';
import { bind, candidates, catalog, clean, current, events, search, usable, authorized } from './domain.js';

export interface Dependencies {
  check: () => boolean;
  model?: Model;
  lookup?: typeof search;
  project?: string;
}
export interface Job {
  a: Actor;
  threadId: string;
  grant: string;
}
function valid(db: State, j: Job, deps: Dependencies) {
  const g = authorized(db, j.a),
    t = current(db, j.a, j.threadId);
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
async function predict(j: Job, deps: Dependencies, t: Thread) {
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
  const project = deps.project || authorized(snapshot(scope), j.a).project || scope;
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
        trace(live, 'failed', { reason, seq });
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
    live.ready = [];
    return { revision: live.revision, task: live.task };
  });
  if (!next) return;
  const q = scene.anchors.join(' ') || scene.goal;
  const ranked = await (deps.lookup ?? search)(scope, q);
  const db = snapshot(scope),
    fresh = valid(db, j, deps);
  if (fresh.revision !== next.revision) return;
  const hits = candidates(catalog(scope, db, next.task), q, ranked, true).filter(
    (v) => !fresh.seen.includes(v.key),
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
    live.ready = [...new Set(chosen.selected)].filter(
      (k) => hits.slice(0, 10).some((v) => v.key === k) && !chosen.review.includes(k),
    );
    delete live.pendingScene;
    trace(live, 'prepared', { keys: live.ready, reason: clean(chosen.reason), seq });
  });
}
export function navigationOnly(text: string) {
  return /^(?:请)?(?:继续|接着)(?:验收|测试|执行|处理|检查|实施)?[。！!\s]*$/.test(text.trim());
}
function pending(t: Thread) {
  return t.turns.filter(
    (r) => !r.done && !r.interrupted && r.seq <= t.until && r.time > Date.now() - DAY && r.prompt && r.reply,
  );
}
async function organize(j: Job, deps: Dependencies, t: Thread) {
  const scope = j.a.scope,
    version = t.revision;
  const rows = pending(t);
  if (!rows.length) return;
  const event = rows[0].event;
  const batch = rows.filter((r) => r.event === event).slice(0, 6);
  const summary = events(scope).find((e) => e.id === event);
  if (event && !summary) {
    return transaction(scope, (d) => {
      const live = valid(d, j, deps);
      if (live.revision !== version) return false;
      for (const r of live.turns)
        if (batch.some((b) => b.seq === r.seq)) {
          r.done = true;
          delete r.prompt;
          delete r.reply;
        }
      trace(live, 'skipped', { reason: 'closed-event', event });
      return true;
    });
  }
  const previous = snapshot(scope)
    .memories.filter((m) => m.event === event && usable(m, event))
    .slice(-20);
  const result = await invoke(j, deps, 'organize', [
    batch.map(excerpt),
    t.task === event ? (t.scene ?? null) : null,
    previous.map((m) => ({ id: m.id, body: m.body, condition: m.condition })),
    clean(summary?.title),
  ]);
  const output = proposals.parse(result.output);
  return transaction(scope, (db) => {
    const live = valid(db, j, deps);
    if (
      live.revision !== version ||
      !authorized(db, j.a).organize ||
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
    for (const item of output.items) {
      const evidence = batch.filter((r) => item.turns.includes(r.seq));
      if (!evidence.length || item.turns.some((n) => !evidence.some((r) => r.seq === n)))
        throw Error('INVALID_EVIDENCE');
      const body = clean(item.body),
        condition = clean(item.condition);
      if (
        !body ||
        !condition ||
        [item.title, item.anchor, item.body, item.condition].some(
          (v) => v.includes('[redacted]') || clean(v) !== v,
        )
      )
        continue;
      if (
        db.memories.some(
          (m) => m.event === event && m.body === body && m.condition === condition && m.state !== 'disabled',
        )
      )
        continue;
      const prior = previous.find((m) => m.id === item.targetId);
      const target =
        prior &&
        db.memories.find((m) => m.id === prior.id && m.version === prior.version && usable(m, event));
      const words = evidence.map((r) => r.prompt).join('\n');
      // A plan invented by the assistant cannot turn a navigation command into a decision.
      if (evidence.every(r => navigationOnly(r.prompt ?? ''))) continue;
      const uncertain =
        /可能|建议|考虑|能否|是否|[?？]/.test(words) && !/确定|确认|决定|就用|明确/.test(words);
      const replace =
        item.action === 'replace' &&
        target &&
        target.owner === live.owner &&
        /纠正|改为|取消|推翻|暂缓|不再|更正/.test(words) &&
        !uncertain;
      const ambiguous = /^(?:继续|好|确认|可以|按方案.{1,3})[。！!\s]*$/.test(words.trim());
      const review =
        item.action === 'review' || uncertain || ambiguous || (item.action === 'replace' && !replace);
      if (replace && target && !review) {
        target.state = 'superseded';
        target.version++;
      }
      const id = randomUUID();
      db.memories.push({
        id,
        owner: live.owner,
        thread: live.threadId,
        turns: item.turns,
        event,
        title: item.title,
        anchor: item.anchor,
        body,
        condition,
        version: 1,
        created: now,
        expiresAt: now + 7 * DAY,
        state: review ? 'review' : 'active',
        replaces: replace ? target?.id : undefined,
      });
      trace(live, 'organized', { seq: evidence[0].seq, event, keys: [id], reason: result.version });
    }
    for (const r of due)
      if (batch.some((b) => b.seq === r.seq)) {
        r.done = true;
        delete r.prompt;
        delete r.reply;
      }
    return true;
  });
}
// Single consumer per thread. Persistent cursors let a later callback retry failed work.
const running = new Map<string, Promise<void>>();
export function schedule(j: Job, deps: Dependencies) {
  const key = hash(j.a.scope, j.grant, j.threadId);
  const prior = running.get(key) ?? Promise.resolve();
  const run = prior
    .then(async () => {
      try {
        const db = snapshot(j.a.scope),
          t = valid(db, j, deps);
        if (t.pendingScene) await predict(j, deps, t);
      } catch {
        await failed(j, deps, 'scene');
      }
      try {
        for (;;) {
          const db = snapshot(j.a.scope),
            t = valid(db, j, deps);
          if (!authorized(db, j.a).organize || !pending(t).length || !(await organize(j, deps, t))) break;
        }
      } catch {
        await failed(j, deps, 'organize');
      }
    })
    .finally(() => {
      if (running.get(key) === run) running.delete(key);
    });
  running.set(key, run);
  return run;
}
async function failed(j: Job, deps: Dependencies, step: Step) {
  try {
    await transaction(j.a.scope, (db) => {
      const t = valid(db, j, deps);
      trace(t, 'failed', { reason: step });
    });
  } catch {
    /* Revocation also prohibits further history writes. */
  }
}
