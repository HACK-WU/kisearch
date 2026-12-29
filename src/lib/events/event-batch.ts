/**
 * 事件批量操作编排（REQ-20261228-002）
 *
 * 四个动作：归档 / 取消归档 / 关闭 / 删除。三条硬约束（阶段 0 已确认）：
 *   1. **逐条执行、逐条回报**：单条失败不中断整批，响应带每项 `{ok, code?, error?}`；
 *   2. **每项携带事件所属库**（视图/多库聚合下按库写，不落到视图名目录）；
 *   3. **复用单条语义**：关闭走 `transitionEvent` 到各自类型末位「已关闭」；删除走
 *      `deleteEvent`（未收口拒删 + 已关闭项按逐篇可见性计划，dryRun / planHash 两段式）。
 *
 * 不做跨事件事务：现有事件写路径各有独立 scope 写锁与幂等语义，逐条执行失败项保留原态
 * 并原样回报，用户可重试失败项。
 *
 * 批量关闭的自动沉淀：`transitionEvent` 会逐条触发 `sink-auto` 关闭钩子；批量上下文里
 * 钩子把任务投入串行队列（见 `sink-auto.ts::enqueueAutoSinkSerial`），响应回传
 * `sinkQueued` 供前端提示「N 条 AI 沉淀排队中」。
 */

import { GovernanceError } from '../governance-errors.js';
import { findEventIn, readAllEvents, isEventClosed, isEventTerminated, isEventArchived } from './store.js';
import { getType } from './type-service.js';
import {
  transitionEvent,
  deleteEvent,
  setEventArchived,
  type DeleteEventOutcome,
} from './event-service.js';
import { getSinkDoc } from './sink-service.js';
import { isSinkAutoEnabled } from './sink-auto.js';

export type EventBatchAction = 'archive' | 'unarchive' | 'close' | 'delete';

export interface EventBatchItem {
  scope: string;
  /** 事件 id（evt_…）或 #shortId */
  id: string;
  /** 仅 action=delete：预览返回的 planHash，逐条回传供服务端比对 */
  planHash?: string;
}

export interface EventBatchItemResult {
  scope: string;
  id: string;
  shortId?: number;
  title?: string;
  ok: boolean;
  /** 幂等跳过（如已关闭、已归档）时给说明，仍算成功 */
  skipped?: string;
  /** 仅 action=delete 成功时回传的处置计数 */
  affected?: DeleteEventOutcome['affected'];
  code?: string;
  error?: string;
}

export interface EventBatchOutcome {
  action: EventBatchAction;
  results: EventBatchItemResult[];
  succeeded: number;
  failed: number;
  /** 批量关闭触发的排队自动沉淀数（仅 action=close 可能非 0） */
  sinkQueued?: number;
}

export const EVENT_BATCH_ACTIONS: readonly EventBatchAction[] = ['archive', 'unarchive', 'close', 'delete'] as const;

/** 每批条数上限：防一次请求放大成无限循环 */
export const EVENT_BATCH_MAX_ITEMS = 100;

export function isEventBatchAction(value: unknown): value is EventBatchAction {
  return typeof value === 'string' && (EVENT_BATCH_ACTIONS as readonly string[]).includes(value);
}

/**
 * 执行一批事件操作。
 *
 * 请求级校验（action 合法 / items 非空数组 / 条数上限）在入口抛
 * `EVENT_BATCH_INVALID`；进入循环后每条独立 try/catch，失败写进 `results` 不抛。
 */
export async function runEventBatch(
  action: EventBatchAction,
  items: readonly EventBatchItem[],
  opts?: { dryRun?: boolean },
): Promise<EventBatchOutcome> {
  if (opts?.dryRun === true && action !== 'delete') {
    throw new GovernanceError(
      'EVENT_BATCH_INVALID',
      `dryRun 仅支持 action=delete，收到 action「${String(action)}」`,
      { action },
    );
  }
  if (!isEventBatchAction(action)) {
    throw new GovernanceError(
      'EVENT_BATCH_INVALID',
      `批量操作 action 只能是 ${EVENT_BATCH_ACTIONS.join(' / ')}，收到「${String(action)}」`,
      { allowed: [...EVENT_BATCH_ACTIONS] },
    );
  }
  if (!Array.isArray(items) || items.length === 0) {
    throw new GovernanceError('EVENT_BATCH_INVALID', '批量操作 items 不能为空');
  }
  if (items.length > EVENT_BATCH_MAX_ITEMS) {
    throw new GovernanceError(
      'EVENT_BATCH_INVALID',
      `单次批量操作最多 ${EVENT_BATCH_MAX_ITEMS} 条，收到 ${items.length} 条`,
      { max: EVENT_BATCH_MAX_ITEMS },
    );
  }

  const results: EventBatchItemResult[] = [];
  let sinkQueued = 0;

  for (const raw of items) {
    const scope = String(raw?.scope ?? '').trim();
    const id = String(raw?.id ?? '').trim();
    if (!scope || !id) {
      results.push({ scope, id, ok: false, code: 'EVENT_BATCH_INVALID', error: '每项必须带 scope 与 id' });
      continue;
    }
    try {
      const { result, closedAt } = await runOne(action, scope, id, raw.planHash);
      results.push(result);
      if (action === 'close' && result.ok && result.skipped === undefined && willAutoSink(scope, result.id, closedAt ?? null)) {
        sinkQueued += 1;
      }
    } catch (err) {
      const code = err instanceof GovernanceError ? err.code : 'UNKNOWN';
      results.push({ scope, id, ok: false, code, error: (err as Error).message });
    }
  }

  const succeeded = results.filter((r) => r.ok).length;
  return {
    action,
    results,
    succeeded,
    failed: results.length - succeeded,
    ...(action === 'close' ? { sinkQueued } : {}),
  };
}

/**
 * 本次关闭是否会触发自动沉淀入队（供响应 `sinkQueued` 提示，不改变钩子行为）。
 *
 * 判定与 `sink-auto` 关闭钩子同口径：自动沉淀已启用；该事件同一 `closedAt` 尚未有
 * ready / skipped 产物（钩子会自动复用而不入队）。
 */
function willAutoSink(scope: string, eventId: string, closedAt: number | null): boolean {
  if (!isSinkAutoEnabled()) return false;
  if (closedAt === null) return false;
  const doc = getSinkDoc(scope, eventId);
  if (doc && doc.closedAt === closedAt && (doc.status === 'ready' || doc.status === 'skipped')) {
    return false;
  }
  return true;
}

async function runOne(
  action: EventBatchAction,
  scope: string,
  id: string,
  planHash?: string,
): Promise<{ result: EventBatchItemResult; closedAt?: number | null }> {
  const event = findEventIn(readAllEvents(scope), id);
  if (!event) {
    return { result: { scope, id, ok: false, code: 'EVENT_NOT_FOUND', error: `事件「${id}」不存在` } };
  }
  const base = { scope, id: event.id, shortId: event.shortId, title: event.title };

  if (action === 'archive' || action === 'unarchive') {
    const wantArchived = action === 'archive';
    if (isEventArchived(event) === wantArchived) {
      return { result: { ...base, ok: true, skipped: wantArchived ? '已归档' : '未归档' } };
    }
    const next = await setEventArchived(scope, event.id, wantArchived);
    return { result: { ...base, ok: true, shortId: next.shortId } };
  }

  if (action === 'close') {
    if (isEventClosed(event)) {
      return {
        result: {
          ...base,
          ok: true,
          skipped: isEventTerminated(event) ? '已终止，无需重复关闭' : '已关闭，无需重复关闭',
        },
      };
    }
    const type = getType(scope, event.typeId);
    if (!type) {
      throw new GovernanceError('TYPE_NOT_FOUND', `事件所属类型「${event.typeId}」已不存在`, {
        hint: '类型被删除后事件无法流转，请先在页面恢复类型或把文档改绑其他事件',
      });
    }
    const last = type.stages[type.stages.length - 1];
    if (!last) {
      throw new GovernanceError(
        'EVENT_BATCH_INVALID',
        `事件类型「${type.name}」没有阶段定义（配置损坏），请到「事件类型」页检查该类型`,
        { typeId: type.id, hint: '到「事件 → 事件类型」页补一个「已关闭」末位阶段' },
      );
    }
    const outcome = await transitionEvent(scope, { event: event.id, stage: last.key, by: 'user', batchClose: true });
    return {
      result: { ...base, ok: true, shortId: outcome.event.shortId, title: outcome.event.title },
      closedAt: outcome.event.closedAt,
    };
  }

  // delete：先判未收口（与单条 deleteEvent 同口径，未收口直接 EVENT_NOT_CLOSED），
  // 再强制要求 planHash（两段式保护，不允许绕过 #137）
  if (!isEventClosed(event)) {
    throw new GovernanceError(
      'EVENT_NOT_CLOSED',
      `事件「#${event.shortId} ${event.title}」尚未收口，不能删除；请先关闭或终止事件`,
      { stageKey: event.stageKey, title: event.title, shortId: `#${event.shortId}` },
    );
  }
  if (typeof planHash !== 'string' || !planHash) {
    throw new GovernanceError(
      'EVENT_BATCH_INVALID',
      '批量删除必须传该项的 planHash（先调 previewEventBatchDelete 取删除计划），不允许绕过计划校验',
      { scope, id, hint: '先 POST /governance/events/batch {action:"delete", dryRun:true} 取 planHash' },
    );
  }
  const outcome = await deleteEvent(scope, { event: event.id, planHash });
  return { result: { ...base, ok: true, affected: outcome.affected } };
}

// ─── 批量删除的预览（dryRun 汇总）───────────────────────────

export interface EventBatchDeletePreviewItem {
  scope: string;
  id: string;
  shortId?: number;
  title?: string;
  /** 该项能否删除；false 时 `reason` 说明（如未收口） */
  deletable: boolean;
  reason?: string;
  /** 可删项的删除计划（dryRun 同源） */
  plan?: DeleteEventOutcome['plan'];
  code?: string;
}

export interface EventBatchDeletePreview {
  items: EventBatchDeletePreviewItem[];
  /** 可删项汇总（保留 / 回收站 / 转屏蔽 / 仅解除引用 / 失败） */
  summary: { retain: number; trash: number; unlink: number; block: number; failed: number };
  deletable: number;
  skipped: number;
}

/**
 * 批量删除预览（只读，不删任何数据）：逐条对未收口项标 `deletable=false`，
 * 对已关闭项取 `planEventDeletion`（与真删同源）。前端据此弹确认框。
 */
export async function previewEventBatchDelete(
  items: readonly EventBatchItem[],
): Promise<EventBatchDeletePreview> {
  if (!Array.isArray(items) || items.length === 0) {
    throw new GovernanceError('EVENT_BATCH_INVALID', '批量删除预览 items 不能为空');
  }
  if (items.length > EVENT_BATCH_MAX_ITEMS) {
    throw new GovernanceError(
      'EVENT_BATCH_INVALID',
      `单次批量删除最多 ${EVENT_BATCH_MAX_ITEMS} 条，收到 ${items.length} 条`,
      { max: EVENT_BATCH_MAX_ITEMS },
    );
  }
  const out: EventBatchDeletePreviewItem[] = [];
  const summary = { retain: 0, trash: 0, unlink: 0, block: 0, failed: 0 };
  let deletable = 0;
  for (const raw of items) {
    const scope = String(raw?.scope ?? '').trim();
    const id = String(raw?.id ?? '').trim();
    const event = scope && id ? findEventIn(readAllEvents(scope), id) : null;
    if (!event) {
      out.push({ scope, id, deletable: false, code: 'EVENT_NOT_FOUND', reason: '事件不存在' });
      continue;
    }
    const base = { scope, id: event.id, shortId: event.shortId, title: event.title };
    if (!isEventClosed(event)) {
      out.push({ ...base, deletable: false, code: 'EVENT_NOT_CLOSED', reason: '尚未收口，请先关闭或终止事件' });
      continue;
    }
    try {
      const outcome = await deleteEvent(scope, { event: event.id, dryRun: true });
      const plan = outcome.plan;
      for (const item of [...plan.members, ...plan.refs]) {
        if (item.action === 'retain') summary.retain += 1;
        else if (item.action === 'trash') summary.trash += 1;
        else if (item.action === 'unlink') summary.unlink += 1;
        else if (item.action === 'block') summary.block += 1;
      }
      deletable += 1;
      out.push({ ...base, deletable: true, plan });
    } catch (err) {
      const code = err instanceof GovernanceError ? err.code : 'UNKNOWN';
      const reason = (err as Error).message;
      out.push({ ...base, deletable: false, code, reason });
      summary.failed += 1;
    }
  }
  return { items: out, summary, deletable, skipped: out.length - deletable };
}

