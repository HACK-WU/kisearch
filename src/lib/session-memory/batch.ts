/**
 * 会话记忆候选批次（v2 投递）：发布 / 领取租约 / 封存 / 回执确认 / 失效的纯状态操作。
 *
 * 口径（事件 #29 总体方案）：
 * - 批次不可变：keys 在发布时确定；领取只返回仍有效的片段（≤3 条、8000 字节预算）；
 * - 只有 pending 批次可领取；领取带唯一凭据与短租约，超时只回收未封存的凭据；
 * - 首个封存成功的入口获得输出许可（封存记录实际选入键）；回执按凭据幂等确认，实际输出键记已见；
 * - 封存后缺回执（下一个事件未带该凭据 / 超时）记录 unknown，宁可少投不重发；
 * - 封存后被裁剪的候选键不算送达，后续独立检索仍可再次返回。
 */

import { randomUUID } from 'node:crypto';
import {
  BATCH_CAP,
  markSeen,
  trace,
  type DeliveryBatch,
  type Input,
  type Thread,
} from './store.js';

/** 领取租约：客户端必须在租约内封存或释放，过期后任何迟到凭据失效 */
export const CLAIM_TTL_MS = 5000;
/** 封存后迟迟没有回执时记录 unknown 的兜底时限（正常由下一个事件缺回执触发） */
export const RECEIPT_GRACE_MS = 30 * 60 * 1000;

export type ClaimEntry = NonNullable<DeliveryBatch['claim']>['entry'];

export function batchesOf(t: Thread): DeliveryBatch[] {
  if (!t.batches) t.batches = [];
  return t.batches;
}

/**
 * 批次保留上限：先淘汰终态（invalid / confirmed），仍超限才淘汰最老的 unknown；
 * 不淘汰 sealed（等待迟到回执）与 pending/claimed（在途），避免在途键与回执映射随淘汰丢失。
 */
export function pruneBatches(t: Thread): void {
  const all = t.batches ?? [];
  if (all.length <= BATCH_CAP) return;
  const keep = new Set(['pending', 'claimed', 'sealed', 'unknown']);
  let excess = all.length - BATCH_CAP;
  for (let i = 0; i < all.length && excess > 0; ) {
    if (!keep.has(all[i]!.state)) {
      all.splice(i, 1);
      excess--;
    } else i++;
  }
  for (let i = 0; i < all.length && excess > 0; ) {
    if (all[i]!.state === 'unknown') {
      // 淘汰 unknown 批次前把其已封存键记已见：保持「输出未知 → 防重不补发」
      const dropped = all[i]!;
      if (dropped.sealed?.keys.length) markSeen(t, dropped.sealed.keys);
      all.splice(i, 1);
      excess--;
    } else i++;
  }
  t.batches = all;
}

export function pendingOf(t: Thread): boolean {
  // claimed（租约内）也算「有待取工作」：封存结果不明时客户端保留 pending，下次探测不会在租约内被误清
  return !!(t.pendingScene || (t.batches ?? []).some((b) => b.state === 'pending' || b.state === 'claimed'));
}

/** 已领取/已封存/已确认/未知批次的「在途键」：其它入口与新一轮筛选不得再次投递 */
export function inFlightKeys(t: Thread, excludeBatch?: DeliveryBatch): Set<string> {
  const keys = new Set<string>();
  for (const b of t.batches ?? []) {
    if (excludeBatch && b === excludeBatch) continue;
    if (b.state === 'pending' || b.state === 'claimed') {
      // 旧 epoch 的未封存批次已失效（reset 时 clearReady 置 invalid）；这里只认当前代次
      if (b.epoch !== t.epoch) continue;
      for (const k of b.keys) keys.add(k);
    } else if ((b.state === 'sealed' || b.state === 'confirmed' || b.state === 'unknown') && b.sealed) {
      // 事件 #28：已送 / 未知事实跨 epoch 保留（压缩 / 清空换代不清空已交付记录）
      for (const k of b.sealed.keys) keys.add(k);
    }
  }
  return keys;
}

/** 使当前未封存的批次失效（已封存/未知的批次保留等待回执或审计） */
export function invalidateOpenBatches(t: Thread, reason: string): void {
  for (const b of t.batches ?? []) {
    if (b.state === 'pending' || b.state === 'claimed') {
      b.state = 'invalid';
      b.reason = reason;
      delete b.claim;
    }
  }
}

/** 清空就绪候选并使旧批失效（新实质输入、压缩换代、中断、结束、任务变更等） */
export function clearReady(t: Thread, reason: string): void {
  t.ready = [];
  invalidateOpenBatches(t, reason);
}

/** 发布一次不可变候选批次（替代旧的 ready 池；旧未封存批次随之失效） */
export function publishBatch(t: Thread, keys: string[], seq?: number): DeliveryBatch | undefined {
  invalidateOpenBatches(t, 'superseded');
  t.ready = [...keys];
  if (!keys.length) return undefined;
  const batch: DeliveryBatch = {
    id: randomBatchId(),
    created: Date.now(),
    epoch: t.epoch,
    revision: t.revision,
    seq: seq ?? t.seq,
    ...(t.task ? { task: t.task } : {}),
    keys: [...keys],
    state: 'pending',
  };
  t.batches = [...(t.batches ?? []), batch];
  pruneBatches(t);
  return batch;
}

/** 升级兼容：旧数据里只有 ready 没有对应批次时，按当前 ready 补发一个 pending 批次（已发布过同批不重复） */
export function ensureReadyBatch(t: Thread): DeliveryBatch | undefined {
  const open = (t.batches ?? []).find((b) => b.state === 'pending' || b.state === 'claimed');
  if (open) {
    // v2 领取会清空 ready 池：待领取批次在旧协议路径（legacy queued）仍应可见
    if (open.state === 'pending' && !t.ready.length) t.ready = [...open.keys];
    return open;
  }
  if (!t.ready.length) return undefined;
  const ready = [...t.ready].sort().join(',');
  if ((t.batches ?? []).some((b) => [...b.keys].sort().join(',') === ready)) return undefined;
  return publishBatch(t, t.ready.slice());
}

/**
 * 租约回收与未知记录：
 * - claimed 且租约过期 → 回到 pending（迟到凭据必须重新领取验证）；
 * - sealed 且缺回执，遇到后续事件边界（boundary=true）或超过兜底时限 → unknown。
 */
export function settleBatches(t: Thread, opts: { now?: number; boundary?: boolean; retain?: boolean } = {}): void {
  const now = opts.now ?? Date.now();
  for (const b of t.batches ?? []) {
    if (b.state === 'claimed' && b.claim && b.claim.until <= now) {
      b.state = 'pending';
      delete b.claim;
      b.reason = 'lease-expired';
    }
    if (
      b.state === 'sealed' &&
      b.sealed &&
      !b.receipt &&
      (opts.boundary || now - b.sealed.at > RECEIPT_GRACE_MS)
    ) {
      b.state = 'unknown';
      b.reason = 'missing-receipt';
      if (opts.retain) trace(t, 'unknown', { batchId: b.id, reason: 'missing-receipt', entry: b.sealed.entry, seq: b.seq });
    }
  }
}

/** 按凭据幂等确认回执：只记实际选入输出的键，不覆盖其他批次回执 */
export function applyReceipts(
  t: Thread,
  input: Pick<Input, 'receipts' | 'requestId'>,
  retain: boolean,
  now = Date.now(),
): void {
  for (const r of input.receipts ?? []) {
    const batch = (t.batches ?? []).find(
      (b) => b.claim?.credential === r.credential || b.sealed?.credential === r.credential,
    );
    if (!batch) continue;
    if (batch.state === 'confirmed') continue;
    // 迟到回执（批次已被记为 unknown）仍可确认：回执是凭据背书的事实记录，幂等转 confirmed 并记已见
    if (batch.state !== 'sealed' && batch.state !== 'unknown') continue;
    if (!batch.sealed) continue;
    if (batch.state === 'unknown' && batch.sealed.credential !== r.credential) continue;
    const allowed = new Set(batch.sealed.keys);
    const keys = [...new Set(r.keys.filter((k) => allowed.has(k)))];
    // 已送事实跨 epoch 保留（压缩 / 清空换代后仍记已见）
    if (retain) markSeen(t, keys);
    batch.state = 'confirmed';
    batch.receipt = { at: now, requestId: input.requestId, keys };
    batch.reason = 'confirmed';
    if (retain) {
      trace(t, 'receipt', {
        request: batch.sealed.requestId,
        epoch: batch.epoch,
        seq: batch.seq,
        keys,
        batchId: batch.id,
        entry: batch.sealed.entry,
      });
    }
  }
}

function randomBatchId(): string {
  return `b_${randomUUID()}`;
}
