import { randomUUID } from 'node:crypto';
import { captureDebug, clearDebug } from './input-debug.js';
import { authorized, bind, candidates, catalog, clean, current, events, isSourceExcluded, memorySources, search } from './domain.js';
import {
  hash,
  storedThreadId,
  markSeen,
  request,
  deliveryRequest,
  thread,
  trace,
  transaction,
  type Actor,
  type DeliveryBatch,
  type Input,
  type Item,
  type Thread,
  type State,
  wipe,
} from './store.js';
import {
  applyReceipts,
  CLAIM_TTL_MS,
  clearReady,
  ensureReadyBatch,
  inFlightKeys,
  invalidateOpenBatches,
  pendingOf,
  pruneBatches,
  publishBatch,
  settleBatches,
  type ClaimEntry,
} from './batch.js';
import { navigationOnly, schedule, type Dependencies } from './worker.js';
export * from './domain.js';
export { consent } from './store.js';
export { assemble, promptView, savePrompt } from './prompts.js';

const trivial = /^(好[的吧]?|确认|按你的建议来|实施吧|可以)[。！!\s]*$/;
function receipt(t: Thread, input: Input, retain: boolean) {
  const r = input.receipt;
  if (!r || !retain) return;
  // 排除领取流程写入的 offered（带 batchId）：同请求号同时有 legacy items 与 claim 时不得错配
  const h = t.history.find((v) => v.kind === 'offered' && v.request === r.requestId && !v.batchId);
  if (!h || t.history.some((v) => v.kind === 'receipt' && v.request === r.requestId)) return;
  const keys = r.keys.filter((k) => h.keys?.includes(k));
  // 已送事实跨 epoch 保留（事件 #28）：旧代次的回执仍记已见，压缩 / 换代后不重复投递
  markSeen(t, keys);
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
  const { event, epoch, source, threadId, turnId, requestId, host } = input;
  const start = event === 'SessionStart',
    prompt = event === 'UserPromptSubmit',
    reset = (start && (source === 'compact' || source === 'clear')) || (event === 'PreCompact' && host !== 'codex');
  let t = thread(db, g, threadId, host);
  if (!t) {
    if (!start && !prompt) return;
    t = {
      owner: g.owner,
      grant: g.revision,
      host,
      threadId: g.retain ? storedThreadId(threadId, host) : hash(storedThreadId(threadId, host)),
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
      batches: [],
    };
    db.threads.push(t);
  }
  if (t.requests.includes(requestId)) return;
  const now = Date.now();
  // 回执确认先于任何早退分支（服务端回 2xx 即代表回执已处理，客户端据此清除本地回执）；
  // 逾期批次结算放到暂停/epoch 校验之后，避免对未处理事件的线程状态做推进。
  receipt(t, input, g.retain);
  applyReceipts(t, input, g.retain, now);
  if (t.retired.includes(epoch) || (epoch !== t.epoch && !reset)) return;
  t.updatedAt = now;
  if (t.paused) return;
  // 先按凭据确认回执，再结算：封存后缺回执的批次在下一次事件（PreToolUse 探测除外）记录 unknown
  settleBatches(t, { now, boundary: event !== 'PreToolUse', retain: g.retain });
  ensureReadyBatch(t);
  pruneBatches(t);
  // 幂等重复事件（重复 turnId / 已处理指纹）不推进状态，但回带当前待取提示（不误清客户端的 pending）
  const noop = {
    revision: t.revision,
    seq: t.seq,
    grant: g.revision,
    meaningful: false,
    deliver: false,
    work: false,
    claimEntry: undefined as ClaimEntry | undefined,
    pending: pendingOf(t),
  };
  if (prompt && t.turns.some((r) => r.id === turnId)) return noop;
  const fingerprint = hash(event, turnId, epoch, text);
  if ((prompt || event === 'Stop') && t.processed.includes(fingerprint)) return noop;
  t.requests = [...t.requests, requestId].slice(-512);
  if (prompt || event === 'Stop') t.processed = [...t.processed, fingerprint].slice(-2048);
  if (prompt && /^(这段不要记|暂停记忆|不要记录这段对话)[。！!\s]*$/.test(text)) {
    t.paused = true;
    wipe(t);
    return;
  }
  if (reset) {
    if (event === 'PreCompact' || source === 'compact') t.until = t.seq;
    else {
      wipe(t);
      delete t.task;
      t.links = [];
    }
    if (t.epoch !== epoch) t.retired = [...t.retired, t.epoch].slice(-128);
    t.epoch = epoch;
    // 事件 #28：压缩 / 清空换代不清空已交付记录（接收键跨 epoch 保留）
    clearReady(t, 'reset');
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
      clearReady(t, 'new-input');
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
    if (g.organize && r && !r.done && !r.interrupted) {
      // 首次 Stop 暂存回复；Stop 续跑之后的最终回复覆盖暂存值（仍是同一轮，只整理一次）
      if (!r.reply) r.reply = text;
      else if (r.continued && text && r.reply !== text) r.reply = text;
    }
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
      clearReady(t, 'interrupt');
      delete t.pendingScene;
    }
  }
  if (event === 'SessionEnd') {
    t.until = t.seq;
    t.ended = true;
    t.revision++;
    delete t.pendingScene;
    clearReady(t, 'session-end');
  }
  // 每次工具调用都记一条时间线会淹没历史：PreToolUse 只在命中领取时由 offered 记录
  if (g.retain && event !== 'PreToolUse')
    trace(t, event, { ...(prompt ? { summary: inputSummary(text) } : {}), reason: prompt && !meaningful ? 'filtered' : source });

  // v2 投递领取资格：PreToolUse / Stop（客户端允许续跑且主轮次可续跑）/ 简短输入 / 输入与恢复
  let claimEntry: ClaimEntry | undefined;
  if (input.delivery === 2) {
    if (event === 'PreToolUse') claimEntry = 'PreToolUse';
    else if (event === 'Stop' && input.canContinue === true) {
      const r = turnId ? t.turns.find((x) => x.id === turnId) : undefined;
      if (r && !r.done && !r.interrupted && !r.continued && r.seq === t.seq) claimEntry = 'Stop';
    } else if (prompt && !meaningful) claimEntry = 'UserPromptSubmit';
    else if (start && source !== 'clear') claimEntry = 'SessionStart';
  }
  return {
    revision: t.revision,
    seq: t.seq,
    grant: g.revision,
    meaningful,
    deliver: prompt || (start && source !== 'clear'),
    // 工具前只取已就绪结果：不触发后台场景判断/筛选/整理调度
    work: event === 'PreToolUse' ? false : g.model && !!(t.pendingScene || (g.organize && t.until)),
    claimEntry,
    pending: pendingOf(t),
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
export interface ClaimResult {
  batchId: string;
  credential: string;
  items: Item[];
}
export interface SessionResponse {
  ok: true;
  scope: string;
  requestId: string;
  items: Item[];
  claim?: ClaimResult;
  pending?: boolean;
}
export interface DeliveryResponse {
  ok: true;
  scope: string;
  requestId: string;
  sealed?: boolean;
  released?: boolean;
  pending?: boolean;
}
/** 其它批次已占用（领取/封存/未知）的在途键：本次领取不得再次返回 */
function otherInFlight(t: Thread, batch: DeliveryBatch): Set<string> {
  // 与 inFlightKeys 同一实现（Q18），仅排除当前批次自身
  return inFlightKeys(t, batch);
}

/** 按 key 查记忆的来源状态：用于领取 / 封存时区分「来源排除」与「已失效」原因码 */
function keySourceMeta(db: State, threadId: string): Map<string, { sourceExcluded: boolean; missingSource: boolean }> {
  const meta = new Map<string, { sourceExcluded: boolean; missingSource: boolean }>();
  for (const m of db.memories) {
    const sources = memorySources(m);
    meta.set(hash(m.id, m.version), {
      sourceExcluded: isSourceExcluded(m, threadId),
      missingSource: sources.length === 0,
    });
  }
  return meta;
}
function claimForEntry(
  db: State,
  a: Actor,
  input: Input,
  work: { grant: string; revision: number; seq: number },
  entry: ClaimEntry,
): { claim?: ClaimResult; pending: boolean } {
  const g = authorized(db, a);
  let t: Thread;
  try {
    t = current(db, a, input.threadId, input.host);
  } catch {
    return { pending: false };
  }
  // 接受与领取之间线程被其它请求推进过本轮状态：本次不领（留给后续入口）
  if (
    g.revision !== work.grant ||
    t.paused ||
    t.epoch !== input.epoch ||
    t.revision !== work.revision ||
    t.seq !== work.seq
  ) {
    return { pending: pendingOf(t) };
  }
  const now = Date.now();
  settleBatches(t, { now, boundary: false, retain: g.retain });
  ensureReadyBatch(t);
  pruneBatches(t);
  const batch = (t.batches ?? []).find((b) => b.state === 'pending');
  if (!batch) return { pending: pendingOf(t) };
  if (batch.epoch !== t.epoch) {
    batch.state = 'invalid';
    batch.reason = 'stale';
    return { pending: pendingOf(t) };
  }
  const all = catalog(a.scope, db, t.task, t.threadId);
  const busy = otherInFlight(t, batch);
  const meta = keySourceMeta(db, t.threadId);
  const items: Item[] = [];
  const skipped: { key: string; reason: string }[] = [];
  let budget = 8000;
  for (const key of batch.keys) {
    const v = all.get(key);
    const cost = v ? Buffer.byteLength(v.text) + 4 : 0;
    const src = meta.get(key);
    const reason = !v
      ? (src?.sourceExcluded || src?.missingSource ? 'source' : 'inactive')
      : t.seen.includes(key) || busy.has(key)
        ? 'duplicate'
        : v.expiresAt !== undefined && v.expiresAt <= now
          ? 'inactive'
          : items.length >= 3 || cost > budget
            ? 'budget'
            : '';
    if (reason) {
      skipped.push({ key, reason });
      continue;
    }
    items.push({ key, text: v!.text, ...(v!.expiresAt !== undefined ? { expiresAt: v!.expiresAt } : {}) });
    budget -= cost;
  }
  if (!items.length) {
    batch.state = 'invalid';
    batch.reason = skipped.some((x) => x.reason === 'source') ? 'source-excluded' : 'no-valid-items';
    delete batch.claim;
    t.ready = [];
    if (g.retain) {
      const grouped = new Map<string, string[]>();
      for (const item of skipped.slice(0, 20)) {
        const list = grouped.get(item.reason) ?? [];
        list.push(item.key);
        grouped.set(item.reason, list);
      }
      for (const [reason, keys] of grouped)
        trace(t, 'skipped', { request: input.requestId, reason, keys, batchId: batch.id });
    }
    return { pending: pendingOf(t) };
  }
  const credential = randomUUID();
  // ready 池的归属已转给批次：此后不再从 ready 重复发布同一批
  t.ready = [];
  batch.state = 'claimed';
  batch.claim = {
    credential,
    entry,
    requestId: input.requestId,
    ...(input.turnId ? { turnId: input.turnId } : {}),
    at: now,
    until: now + CLAIM_TTL_MS,
  };
  batch.reason = undefined;
  if (g.retain) {
    trace(t, 'offered', {
      request: input.requestId,
      epoch: t.epoch,
      seq: t.seq,
      keys: items.map((v) => v.key),
      items,
      refs: items.map((v) => {
        const r = all.get(v.key)?.ref;
        return r ? { key: v.key, id: r.id, title: r.title } : { key: v.key };
      }),
      batchId: batch.id,
      entry,
    });
  }
  return {
    claim: { batchId: batch.id, credential, items },
    pending: pendingOf(t),
  };
}
export async function receive(a: Actor, raw: unknown, deps: Dependencies) {
  const input = request.parse(raw);
  const { scope, threadId, requestId, event } = input;
  if (a.scope !== scope || a.cwd !== input.cwd || !deps.check()) throw Error('SESSION_DENIED');
  const text = clean(input.text),
    items: Item[] = [];
  const modern = input.delivery === 2;
  const response: SessionResponse = { ok: true, scope, requestId, items };
  const work = await transaction(scope, (db) => accept(db, a, input, text, deps), 75);
  if (!work) {
    // 早退（暂停/重复请求/epoch 不符等）：明确告知无待取批次，避免客户端保留过期 pending 反复探测
    if (modern) response.pending = false;
    return { response };
  }
  const job = { a: { ...a, host: input.host }, threadId: input.threadId, grant: work.grant };
  const background = work.work ? () => schedule(job, deps) : undefined;
  let searchOnlyDelivered: string[] = [];
  let pending = work.pending;
  if (work.deliver) {
    const { ranked, detail } = work.meaningful ? await lookup(text, scope, deps) : { ranked: [], detail: undefined };
    const result = await transaction(
      scope,
      (db) => {
        const t = current(db, a, threadId, input.host),
          g = authorized(db, a);
        if (
          !deps.check() ||
          g.revision !== work.grant ||
          t.paused ||
          t.revision !== work.revision ||
          t.seq !== work.seq ||
          t.epoch !== input.epoch
        )
          return undefined;
        const all = catalog(scope, db, t.task, t.threadId);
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
        // v2 客户端：就绪候选走统一领取（claim），不再随 items 下发；在途键（已领取/已封存/未知）不得重复返回。
        // 在途键（已领取/已封存/已确认/未知）不得再次下发；旧客户端仍可按 ready 池交付排队候选
        const inflight = inFlightKeys(t);
        const queued = modern ? [] : work.meaningful ? [] : t.ready;
        const hitKeys = hits.map((v) => v.key).filter((k) => !inflight.has(k));
        const keys = [...new Set([...queued, ...hitKeys])];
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
        // v2 就绪批次由领取流程另行记录 offered；此处仅在确实随本次响应下发片段时记录（避免同一请求号重复空记录）
        if (g.retain && (!modern || !work.claimEntry || items.length))
          trace(t, 'offered', {
            request: requestId,
            epoch: t.epoch,
            keys: items.map((v) => v.key),
            items,
            refs: items.map((v) => refOf(v.key)),
          });
        // 旧客户端按 ready 池投递后，使对应候选批次失效，避免 v2 入口再次投递同一批
        if (!modern && queued.length) invalidateOpenBatches(t, 'legacy-offered');
        // 只检索模式不落回执（receipt 被 retain 门禁跳过）：key 在最终授权复查通过后再记 seen，
        // 避免授权恰好变化时把未真正返回的候选永久标记为已推送。
        if (!g.retain && items.length) searchOnlyDelivered = items.map((v) => v.key);
        return pendingOf(t);
      },
      75,
    );
    if (result !== undefined) pending = result;
  }
  if (modern && work.claimEntry) {
    try {
      const claimed = await transaction(
        scope,
        (db) => claimForEntry(db, a, input, work, work.claimEntry!),
        75,
      );
      if (claimed.claim) response.claim = claimed.claim;
      pending = claimed.pending;
    } catch (err) {
      // 领取阶段写锁竞争：事件已受理，本次不领取但告知客户端仍有待取工作（下次入口/探测再试）
      if ((err as { code?: string })?.code !== 'SCOPE_OPERATION_BUSY') throw err;
      pending = true;
    }
  }
  if (modern) response.pending = pending;
  if (!deps.check()) throw Error('SESSION_DENIED');
  if (searchOnlyDelivered.length) {
    try {
      await transaction(
        scope,
        (db) => {
          if (!deps.check()) return;
          const t = current(db, a, threadId, input.host);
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

/** v2 投递的封存 / 释放（领取由事件请求本身完成；回执可随任一请求带上来幂等确认） */
export async function receiveDelivery(a: Actor, raw: unknown, deps: Dependencies): Promise<DeliveryResponse> {
  const input = deliveryRequest.parse(raw);
  if (a.scope !== input.scope || a.cwd !== input.cwd || !deps.check()) throw Error('SESSION_DENIED');
  return transaction(
    a.scope,
    (db) => {
      const g = authorized(db, a);
      if (!deps.check()) throw Error('SESSION_DENIED');
      const base = { ok: true as const, scope: input.scope, requestId: input.requestId };
      const now = Date.now();
      let t: Thread | undefined;
      try {
        t = current(db, a, input.threadId, input.host);
      } catch {
        t = undefined;
      }
      if (!t) return { ...base, sealed: false, released: false, pending: false };
      applyReceipts(t, input, g.retain, now);
      settleBatches(t, { now, boundary: false, retain: g.retain });
      pruneBatches(t);
      if (t.epoch !== input.epoch) return { ...base, sealed: false, released: false, pending: pendingOf(t) };
      const batch = (t.batches ?? []).find((b) => b.id === input.batchId);
      if (!batch) return { ...base, sealed: false, released: false, pending: pendingOf(t) };
      if (input.action === 'release') {
        if (batch.state === 'claimed' && batch.claim?.credential === input.credential) {
          if (input.reason === 'already-seen') {
            // 客户端所选键早已选入过（本地 hashes 记录）：关闭该批次并把这些键记已见，避免反复领取/重投
            const seenKeys = (input.keys ?? []).filter((k) => batch.keys.includes(k));
            if (g.retain && seenKeys.length && batch.epoch === t.epoch) markSeen(t, seenKeys);
            batch.state = 'invalid';
            batch.reason = 'client-seen';
            delete batch.claim;
            if (g.retain)
              trace(t, 'skipped', {
                request: input.requestId, reason: 'duplicate',
                keys: (seenKeys.length ? seenKeys : batch.keys).slice(0, 3), batchId: batch.id,
              });
            return { ...base, released: false, pending: pendingOf(t) };
          }
          batch.state = 'pending';
          batch.reason = 'released';
          delete batch.claim;
          return { ...base, released: true, pending: pendingOf(t) };
        }
        return { ...base, released: false, pending: pendingOf(t) };
      }
      // 同凭据重复封存幂等（响应丢失后的重试）：键集合一致时仍返回 sealed:true
      if (batch.state === 'sealed' && batch.sealed && batch.sealed.credential === input.credential) {
        const keys = [...new Set(input.keys ?? [])];
        const same = keys.length === batch.sealed.keys.length && keys.every((k) => batch.sealed!.keys.includes(k));
        return { ...base, sealed: same, pending: pendingOf(t) };
      }
      // seal：只认当前领取凭据；租约过期或已释放一律不给输出许可
      if (batch.state !== 'claimed' || !batch.claim || batch.claim.credential !== input.credential || batch.claim.until <= now) {
        return { ...base, sealed: false, pending: pendingOf(t) };
      }
      const requested = [...new Set(input.keys ?? [])];
      const all = catalog(a.scope, db, t.task, t.threadId);
      // 事件 #28：领取后接收方成为来源（如合并来源补入）→ 未封存批次直接失效，丢弃未封存项
      const meta = keySourceMeta(db, t.threadId);
      const sourceBlocked = requested.filter((k) => {
        const src = meta.get(k);
        return !!src && (src.sourceExcluded || src.missingSource);
      });
      if (sourceBlocked.length) {
        // Q46：只丢弃被来源拦截的键；同批其余可投键放回待领取，避免整批被连带丢弃
        const survivors = (batch.keys ?? []).filter((k) => !sourceBlocked.includes(k) && !t.seen.includes(k));
        batch.state = 'invalid';
        batch.reason = 'source-excluded';
        delete batch.claim;
        if (survivors.length) publishBatch(t, survivors, batch.seq);
        if (g.retain) trace(t, 'skipped', { request: input.requestId, reason: 'source', keys: sourceBlocked.slice(0, 3), batchId: batch.id });
        return { ...base, sealed: false, pending: pendingOf(t) };
      }
      const valid = requested.filter((k) => {
        if (!batch.keys.includes(k) || t!.seen.includes(k)) return false;
        const v = all.get(k);
        return !!v && (v.expiresAt === undefined || v.expiresAt > now);
      });
      if (!requested.length || valid.length !== requested.length) {
        return { ...base, sealed: false, pending: pendingOf(t) };
      }
      const entry = batch.claim.entry;
      if (entry === 'Stop' && batch.claim.turnId) {
        const r = t.turns.find((x) => x.id === batch.claim!.turnId);
        if (!r || r.done || r.interrupted || r.continued || r.seq !== t.seq) {
          // 轮次已不可续跑（如期间到达简短输入推进了 seq）：明确未输出 → 释放领取回待领取，供下一入口再试
          batch.state = 'pending';
          batch.reason = 'turn-unavailable';
          delete batch.claim;
          return { ...base, sealed: false, pending: pendingOf(t) };
        }
        r.continued = true;
        if (g.retain) trace(t, 'continued', { request: input.requestId, batchId: batch.id, entry, seq: r.seq, reason: 'stop-continue' });
      }
      batch.state = 'sealed';
      batch.sealed = {
        at: now,
        keys: valid,
        credential: input.credential,
        entry,
        requestId: batch.claim.requestId,
        ...(batch.claim.turnId ? { turnId: batch.claim.turnId } : {}),
      };
      batch.reason = undefined;
      if (g.retain) trace(t, 'sealed', { request: input.requestId, keys: valid, batchId: batch.id, entry, seq: batch.seq });
      const trimmed = batch.keys.filter((k) => !valid.includes(k));
      if (g.retain && trimmed.length) {
        const grouped = new Map<string, string[]>();
        for (const k of trimmed) {
          const v = all.get(k);
          const reason = !v || (v.expiresAt !== undefined && v.expiresAt <= now) ? 'inactive' : t.seen.includes(k) ? 'duplicate' : 'budget';
          const list = grouped.get(reason) ?? [];
          list.push(k);
          grouped.set(reason, list);
        }
        for (const [reason, keys] of grouped)
          trace(t, 'skipped', { request: input.requestId, reason, keys, batchId: batch.id, entry });
      }
      return { ...base, sealed: true, pending: pendingOf(t) };
    },
    75,
  );
}
