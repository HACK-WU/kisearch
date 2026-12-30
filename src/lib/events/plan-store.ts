/**
 * 事件任务计划 · 存储与并发（事件 #26 / REQ-20261229-001）
 *
 * 落点：`{dataDir}/{scope}/.events/{eventId}.plan.json`（事件级侧车，与 `.commits.json` /
 * `.issues.json` 同目录同命名规则）。硬约束：
 *   1. **不改 `EventRecord`** —— 不碰 `revision` / `updatedAt`（后者驱动侧栏红点、列表排序、
 *      24h AI 注入与事件包冲突判断），不改主 JSON 大小；`readAllEvents` 按 `stageKey` 过滤
 *      会自动跳过 `.plan.json`（`countOpenEvents` 已把它加入跳过黑名单避免无谓 parse）；
 *   2. 写路径一律 `withScopeWriteLockRetry(scope, 'event-update')` + `walWrite`（复用已登记
 *      的只读拦截 op；Retry 版把并发短写排队，避免直接收 `SCOPE_OPERATION_BUSY`）；
 *   3. 锁内顺序：`mustFindEvent`（规范化 id，**绝不拿入参 `#N` 拼文件名**）→ 已收口拒绝
 *      （`EVENT_CLOSED`）→ 幂等回执（同 `requestId` 同指纹直接返回、不递增版本）→
 *      `planRevision` 乐观锁（`EVENT_PLAN_REVISION_CONFLICT`）→ `applyPlanOps` 整批原子校验 →
 *      写盘。读损坏文件 fail-loud（`EVENT_PLAN_INVALID`），**不静默覆盖**用户计划；
 *   4. 历史分页按 `PageResult` 口径（items / total / hasMore，offset 定位，不静默截断）。
 */

import fs from 'node:fs';
import path from 'node:path';
import { getEventsDir, isEventClosed, mustFindEvent } from './store.js';
import { recordEventChange, CHANGE_LIMITS } from './change-store.js';
import { readJson } from '../store.js';
import { walWrite } from '../wal.js';
import { withScopeWriteLockRetry } from '../scope-write-lock.js';
import { GovernanceError } from '../governance-errors.js';
import type { EventPlanActorDto, EventPlanHistoryDto, EventPlanViewDto } from '../governance-contract.js';
import {
  PLAN_LIMITS,
  applyPlanOps,
  emptyPlanDoc,
  planRequestFingerprint,
  toPlanView,
  type ApplyPlanResult,
  type EventPlanDoc,
} from './plan-core.js';

export interface PlanEventRef {
  id: string;
  shortId: number;
}

export interface EventPlanReadResult {
  event: PlanEventRef;
  /** null = 尚未创建计划（前端呈轻量「创建计划」入口） */
  plan: EventPlanViewDto | null;
}

export interface PlanApplyInput {
  /** 客户端读取时的 planRevision（乐观锁基线）；首次创建传 0 */
  baseRevision: number;
  ops: unknown[];
  reason?: string;
  /** 幂等键：同一次用户提交重试（双击 / 网络重试）必须携带同一个值 */
  requestId?: string;
}

export interface PlanApplyResult {
  event: PlanEventRef;
  plan: EventPlanViewDto;
  created: ApplyPlanResult['created'];
  changedTaskIds: string[];
  /** true = 命中幂等回执，本次未写盘、未递增版本 */
  duplicate: boolean;
}

export function getPlanPath(scope: string, eventId: string): string {
  return path.join(getEventsDir(scope), `${eventId}.plan.json`);
}

/**
 * 读取计划侧车：无文件返回 null；**文件损坏 / 结构异常直接抛 `EVENT_PLAN_INVALID`**（保留原件，
 * 交给用户或备份处理，不静默按空计划覆盖）。
 */
export function readPlanDoc(scope: string, eventId: string): EventPlanDoc | null {
  const file = getPlanPath(scope, eventId);
  if (!fs.existsSync(file)) return null;
  let doc: EventPlanDoc | null;
  try {
    doc = readJson<EventPlanDoc>(file);
  } catch (err) {
    throw new GovernanceError(
      'EVENT_PLAN_INVALID',
      `任务计划文件损坏，已保留原文件未做修改（${eventId}）：${(err as Error).message}`,
    );
  }
  if (
    !doc
    || doc.version !== 1
    || !Number.isInteger(doc.planRevision) || doc.planRevision < 0
    || !Number.isFinite(doc.updatedAt)
    || !Number.isInteger(doc.nextNumber) || doc.nextNumber < 1
    || !Number.isInteger(doc.nextGroupSeq) || doc.nextGroupSeq < 1
    || !Array.isArray(doc.groups)
    || !Array.isArray(doc.tasks)
    || !Array.isArray(doc.changes)
    || !Array.isArray(doc.receipts)
  ) {
    throw new GovernanceError('EVENT_PLAN_INVALID', `任务计划文件结构无效（${eventId}），已保留原文件未做修改`);
  }
  return doc;
}

/** 读计划视图（只读，不取写锁）：事件不存在抛 `EVENT_NOT_FOUND` */
export function getEventPlan(scope: string, eventRef: string): EventPlanReadResult {
  const event = mustFindEvent(scope, eventRef);
  const doc = readPlanDoc(scope, event.id);
  return { event: { id: event.id, shortId: event.shortId }, plan: doc ? toPlanView(doc) : null };
}

/** 计划变更历史（新的在前，offset 分页；按 `PageResult` 口径给 total / hasMore） */
export function getEventPlanHistory(
  scope: string,
  eventRef: string,
  opts: { offset?: number; limit?: number } = {},
): { event: PlanEventRef; history: EventPlanHistoryDto } {
  const event = mustFindEvent(scope, eventRef);
  const doc = readPlanDoc(scope, event.id);
  const changes = doc?.changes ?? [];
  const rawOffset = Number.isInteger(opts.offset) && (opts.offset as number) >= 0 ? (opts.offset as number) : 0;
  const rawLimit = Number.isInteger(opts.limit) && (opts.limit as number) > 0 ? (opts.limit as number) : 20;
  const limit = Math.min(rawLimit, 100);
  const items = changes.slice(rawOffset, rawOffset + limit);
  return {
    event: { id: event.id, shortId: event.shortId },
    history: { items, total: changes.length, hasMore: rawOffset + limit < changes.length },
  };
}

/**
 * 应用一批计划操作（**原子**：全部校验通过才写盘）。
 *
 * 写锁内顺序见文件头。`actor` 必须由调用方从服务端上下文（HTTP principal / MCP TokenAuth）
 * 构造，**绝不读取请求体里的自报身份**。
 */
export async function applyEventPlan(
  scope: string,
  eventRef: string,
  input: PlanApplyInput,
  actor: EventPlanActorDto,
): Promise<PlanApplyResult> {
  if (!Number.isInteger(input.baseRevision) || input.baseRevision < 0) {
    throw new GovernanceError('EVENT_PLAN_INVALID', 'baseRevision 必填且为 ≥0 的整数');
  }
  const rawRequestId = typeof input.requestId === 'string' ? input.requestId.trim() : '';
  if (rawRequestId.length > 100) {
    throw new GovernanceError('EVENT_PLAN_INVALID', 'requestId 不得超过 100 字');
  }
  const requestId = rawRequestId || undefined;
  const fingerprint = planRequestFingerprint({
    baseRevision: input.baseRevision,
    ops: Array.isArray(input.ops) ? input.ops : [],
    reason: input.reason,
  });

  return withScopeWriteLockRetry(scope, 'event-update', async () => {
    const event = mustFindEvent(scope, eventRef);
    if (isEventClosed(event)) {
      throw new GovernanceError(
        'EVENT_CLOSED',
        `事件「#${event.shortId} ${event.title}」已收口（或已终止）：不能再修改任务计划；如需继续请先重新打开事件`,
        { closedAt: event.closedAt },
      );
    }
    const current = readPlanDoc(scope, event.id) ?? emptyPlanDoc(event.id);
    const eventRefOut: PlanEventRef = { id: event.id, shortId: event.shortId };

    // 幂等重放必须放在版本校验之前：重试时当前版本已经变成 baseRevision+1 了
    if (requestId) {
      const hit = current.receipts.find((r) => r.requestId === requestId);
      if (hit) {
        if (hit.fingerprint !== fingerprint) {
          throw new GovernanceError(
            'EVENT_PLAN_INVALID',
            `requestId「${requestId}」已用于内容不同的请求，请换一个新的 requestId`,
          );
        }
        return {
          event: eventRefOut,
          plan: toPlanView(current),
          created: { groups: [], tasks: [] },
          changedTaskIds: [],
          duplicate: true,
        };
      }
    }

    if (current.planRevision !== input.baseRevision) {
      throw new GovernanceError(
        'EVENT_PLAN_REVISION_CONFLICT',
        `任务计划已被其他操作更新（当前版本 ${current.planRevision}，本次提交基于版本 ${input.baseRevision}）：请重新读取计划并核对后再提交`,
        { currentPlanRevision: current.planRevision, baseRevision: input.baseRevision },
      );
    }

    const now = Date.now();
    const applied = applyPlanOps(current, input.ops, actor, { now, reason: input.reason });
    const doc = applied.doc;
    if (requestId) {
      doc.receipts = [{ requestId, fingerprint, at: now }, ...doc.receipts].slice(0, PLAN_LIMITS.receipts);
    }
    fs.mkdirSync(getEventsDir(scope), { recursive: true });
    walWrite(getPlanPath(scope, doc.eventId), doc as unknown as Record<string, unknown>);
    /* REQ-20261230-004：任务计划变更算一次变更（只留最近一条） */
    /* 本批的 changes 条目（revision === 新版本）按 taskId 各取一条（最新的在前），
       不能拿 changes[0] 的 summary 贴给所有任务 —— 那是最后一条 op 的 summary */
    const batchChanges = doc.changes.filter((c) => c.revision === doc.planRevision);
    const changeByTask = new Map<string, { summary: string; action: 'add' | 'remove' | 'update' }>();
    for (const c of batchChanges) {
      if (!c.taskId || changeByTask.has(c.taskId)) continue;
      const action = c.kind === 'task-create' ? 'add' : c.kind === 'task-remove' ? 'remove' : 'update';
      changeByTask.set(c.taskId, { summary: c.summary, action });
    }
    const planEntries = applied.changedTaskIds.length > 0
      ? applied.changedTaskIds.map((taskId) => {
        const hit = changeByTask.get(taskId);
        return {
          path: `plan:${taskId}`,
          action: (hit?.action ?? 'update') as 'add' | 'remove' | 'update',
          ...(hit?.summary ? { detail: hit.summary } : {}),
        };
      })
      : batchChanges.slice(0, CHANGE_LIMITS.entries).map((c) => ({
        path: c.taskId ? `plan:${c.taskId}` : c.groupId ? `plan-group:${c.groupId}` : 'plan',
        action: (c.kind === 'task-create' || c.kind === 'group-create'
          ? 'add'
          : c.kind === 'task-remove' || c.kind === 'group-delete'
            ? 'remove'
            : 'update') as 'add' | 'remove' | 'update',
        ...(c.summary ? { detail: c.summary } : {}),
      }));
    recordEventChange(scope, event.id, { kind: 'plan', entries: planEntries });
    return {
      event: eventRefOut,
      plan: toPlanView(doc),
      created: applied.created,
      changedTaskIds: applied.changedTaskIds,
      duplicate: false,
    };
  });
}

/** 删除事件时清理计划侧车（由 `deleteEvent` 在 scope 写锁内调用） */
export function removePlanFile(scope: string, eventId: string): void {
  try {
    fs.rmSync(getPlanPath(scope, eventId), { force: true });
  } catch (err) {
    console.warn(`[plan] 删除任务计划文件失败（${eventId}）：${(err as Error).message}`);
  }
}

/** 把服务端操作者快照转成计划变更记录里的 actor（缺省本机） */
export function planActorFromOperator(
  operator?: { type: string; label: string; userId?: string; tokenId?: string } | null,
): EventPlanActorDto {
  if (!operator) return { type: 'local', label: '本机' };
  return {
    type: operator.type,
    label: operator.label,
    ...(operator.userId ? { userId: operator.userId } : {}),
    ...(operator.tokenId ? { tokenId: operator.tokenId } : {}),
  };
}
