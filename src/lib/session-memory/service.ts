import { randomUUID } from 'node:crypto';
import { captureDebug, clearDebug } from './input-debug.js';
import { authorized, bind, candidates, catalog, clean, current, events, search } from './domain.js';
import {
  hash,
  markSeen,
  request,
  thread,
  trace,
  transaction,
  type Actor,
  type Input,
  type Item,
  type Thread,
  type State,
  wipe,
} from './store.js';
import { navigationOnly, schedule, type Dependencies } from './worker.js';
export * from './domain.js';
export { consent } from './store.js';
export { assemble, promptView, savePrompt } from './prompts.js';

const trivial = /^(好[的吧]?|确认|按你的建议来|实施吧|可以)[。！!\s]*$/;
function receipt(t: Thread, input: Input, retain: boolean) {
  const r = input.receipt;
  if (!r || !retain) return;
  const h = t.history.find((v) => v.kind === 'offered' && v.request === r.requestId);
  if (!h || t.history.some((v) => v.kind === 'receipt' && v.request === r.requestId)) return;
  const keys = r.keys.filter((k) => h.keys?.includes(k));
  if (h.epoch === t.epoch) markSeen(t, keys);
  trace(t, 'receipt', { request: r.requestId, epoch: h.epoch, event: h.event, seq: h.seq, keys });
}
// Only a controlled intent label and length are shared. No prefix of the original input.
function inputSummary(text: string) {
  const labels: [RegExp, string][] = [
    [/验收|测试|验证/, '测试与验收'], [/提交|commit/i, '提交变更'], [/修复|排查|错误/, '问题排查与修复'],
    [/设计|方案/, '方案设计'], [/实现|实施|开发/, '功能实施'], [/确认|同意|可以/, '确认与反馈'],
  ];
  const intent = navigationOnly(text) ? '继续当前任务' : labels.find(([re]) => re.test(text))?.[1] ?? '用户输入';
  return intent + ' · ' + Array.from(text).length + ' 字';
}
function accept(db: State, a: Actor, input: Input, text: string, deps: Dependencies) {
  const g = authorized(db, a);
  if (!deps.check()) throw Error('SESSION_DENIED');
  const { event, epoch, source, threadId, turnId, requestId } = input;
  const start = event === 'SessionStart',
    prompt = event === 'UserPromptSubmit',
    reset = start && (source === 'compact' || source === 'clear');
  let t = thread(db, g, threadId);
  if (!t) {
    if (!start && !prompt) return;
    t = {
      owner: g.owner,
      grant: g.revision,
      threadId: g.retain ? threadId : hash(threadId),
      retired: [],
      epoch,
      seq: 0,
      revision: 0,
      links: [],
      blocked: [],
      turns: [],
      seen: [],
      ready: [],
      history: [],
      processed: [],
      requests: [],
      until: 0,
    };
    db.threads.push(t);
  }
  if (t.paused || t.requests.includes(requestId)) return;
  if (t.retired.includes(epoch) || (epoch !== t.epoch && !reset)) return;
  t.updatedAt = Date.now();
  receipt(t, input, g.retain);
  if (prompt && t.turns.some((r) => r.id === turnId)) return;
  const fingerprint = hash(event, turnId, epoch, text);
  if ((prompt || event === 'Stop') && t.processed.includes(fingerprint)) return;
  t.requests = [...t.requests, requestId].slice(-512);
  if (prompt || event === 'Stop') t.processed = [...t.processed, fingerprint].slice(-2048);
  if (prompt && /^(这段不要记|暂停记忆|不要记录这段对话)[。！!\s]*$/.test(text)) {
    t.paused = true;
    wipe(t);
    return;
  }
  if (reset) {
    if (source === 'compact') t.until = t.seq;
    else {
      wipe(t);
      delete t.task;
      t.links = [];
    }
    if (t.epoch !== epoch) t.retired = [...t.retired, t.epoch].slice(-128);
    t.epoch = epoch;
    t.seen = [];
    t.ready = [];
    delete t.pendingScene;
  }
  if (start || prompt) t.ended = false;
  if (start) t.revision++;
  const meaningful = prompt && !!text && input.search && !trivial.test(text) && !navigationOnly(text);
  if (prompt) {
    t.seq++;
    if (g.retain && g.model && text) {
      const sourceHash = hash(a.scope, a.tokenId);
      if (t.sourceHash !== sourceHash || !t.debugKey) {
        if (t.debugKey) clearDebug(t.debugKey);
        t.debugKey = randomUUID();
        t.sourceHash = sourceHash;
      }
      captureDebug(t.debugKey, sourceHash, t.seq, text);
    }
    if (meaningful) {
      t.revision++;
      t.ready = [];
      const refs = [...text.matchAll(/#(\d+)\b/g)];
      const ref = refs.length === 1 && events(a.scope).find((e) => e.shortId === Number(refs[0][1]));
      if (
        g.retain &&
        ref &&
        !/旁支|顺便|上报|参考|不要|解除|解绑|背景|举例|别切换|不绑定/.test(text) &&
        (!t.blocked.includes(ref.id) || /(?:继续|接手|绑定|切换到)\s*(?:事件)?\s*#/.test(text))
      )
        bind(t, ref.id, 'task', 'manual');
      if (g.model) t.pendingScene = t.seq;
    }
    if (g.retain)
      t.turns.push({
        id: turnId!,
        seq: t.seq,
        time: Date.now(),
        event: t.task,
        ...(g.model ? { prompt: text } : {}),
      });
  }
  if (event === 'Stop') {
    const r = t.turns.find((r) => r.id === turnId);
    if (g.organize && r && !r.done && !r.interrupted && !r.reply) r.reply = text;
  }
  if (event === 'Interrupt') {
    const r = t.turns.find((r) => (turnId ? r.id === turnId : r.seq === t.seq));
    if (r && !r.done) {
      r.interrupted = true;
      delete r.prompt;
      delete r.reply;
    }
    if (!turnId || r?.seq === t.seq) {
      t.revision++;
      t.ready = [];
      delete t.pendingScene;
    }
  }
  if (event === 'SessionEnd') {
    t.until = t.seq;
    t.ended = true;
    t.revision++;
    delete t.pendingScene;
    t.ready = [];
  }
  if (g.retain) trace(t, event, { ...(prompt ? { summary: inputSummary(text) } : {}), reason: prompt && !meaningful ? 'filtered' : source });
  return {
    revision: t.revision,
    seq: t.seq,
    grant: g.revision,
    meaningful,
    deliver: prompt || (start && source !== 'clear'),
    work: g.model && !!(t.pendingScene || (g.organize && t.until)),
  };
}
async function lookup(q: string, scope: string, deps: Dependencies) {
  const start = Date.now();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const result = await Promise.race([
      (deps.lookup ?? search)(scope, q),
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), 200);
      }),
    ]);
    return { ranked: result, detail: result ? undefined : `检索超时 · ${Date.now() - start}ms` };
  } catch {
    return { ranked: null, detail: `检索服务异常 · ${Date.now() - start}ms` };
  } finally {
    clearTimeout(timer);
  }
}
export async function receive(a: Actor, raw: unknown, deps: Dependencies) {
  const input = request.parse(raw);
  const { scope, threadId, requestId, event } = input;
  if (a.scope !== scope || a.cwd !== input.cwd || !deps.check()) throw Error('SESSION_DENIED');
  const text = clean(input.text),
    items: Item[] = [];
  const response = { ok: true, scope, requestId, items };
  const work = await transaction(scope, (db) => accept(db, a, input, text, deps), 75);
  if (!work) return { response };
  const job = { a, threadId, grant: work.grant };
  const background = work.work ? () => schedule(job, deps) : undefined;
  let searchOnlyDelivered: string[] = [];
  if (work.deliver) {
    const { ranked, detail } = work.meaningful ? await lookup(text, scope, deps) : { ranked: [], detail: undefined };
    await transaction(
      scope,
      (db) => {
        const t = current(db, a, threadId),
          g = authorized(db, a);
        if (
          !deps.check() ||
          g.revision !== work.grant ||
          t.paused ||
          t.revision !== work.revision ||
          t.seq !== work.seq ||
          t.epoch !== input.epoch
        )
          return;
        const all = catalog(scope, db, t.task);
        const hits = candidates(
          all,
          work.meaningful ? text : '',
          ranked ?? [],
          event === 'SessionStart' || (work.meaningful && /#\d+/.test(text)),
        );
        const refOf = (key: string) => {
          const v = all.get(key);
          return v?.ref ? { key, id: v.ref.id, title: v.ref.title } : { key };
        };
        if (g.retain && hits.length)
          trace(t, 'candidates', { request: requestId, keys: hits.map((h) => h.key), refs: hits.map((h) => refOf(h.key)) });
        if (!ranked && g.retain) trace(t, 'failed', { reason: 'lookup', request: requestId, detail });
        // A fresh task must not consume a queued result from the previous topic.
        const queued = work.meaningful ? [] : t.ready;
        const keys = [...new Set([...queued, ...hits.map((v) => v.key)])];
        let budget = 8000;
        for (const key of keys) {
          const v = all.get(key),
            cost = v ? Buffer.byteLength(v.text) + 4 : 0;
          const reason = !v
            ? 'inactive'
            : t.seen.includes(key)
              ? 'duplicate'
              : items.length >= 3 || cost > budget
                ? 'budget'
                : '';
          if (!v || reason) {
            if (g.retain) trace(t, 'skipped', { request: requestId, reason, bytes: cost, remaining: budget, keys: [key], refs: [refOf(key)] });
            continue;
          }
          items.push({ key, text: v.text, expiresAt: v.expiresAt });
          budget -= cost;
        }
        if (g.retain)
          trace(t, 'offered', {
            request: requestId,
            epoch: t.epoch,
            keys: items.map((v) => v.key),
            items,
            refs: items.map((v) => refOf(v.key)),
          });
        // 只检索模式不落回执（receipt 被 retain 门禁跳过）：key 在最终授权复查通过后再记 seen，
        // 避免授权恰好变化时把未真正返回的候选永久标记为已推送。
        if (!g.retain && items.length) searchOnlyDelivered = items.map((v) => v.key);
      },
      75,
    );
  }
  if (!deps.check()) throw Error('SESSION_DENIED');
  if (searchOnlyDelivered.length) {
    try {
      await transaction(
        scope,
        (db) => {
          if (!deps.check()) return;
          const t = current(db, a, threadId);
          if (authorized(db, a).retain) return;
          markSeen(t, searchOnlyDelivered);
        },
        75,
      );
    } catch {
      /* 记录去重失败不阻断本次交付：最坏下一轮重发同批候选 */
    }
  }
  return { response, background };
}
