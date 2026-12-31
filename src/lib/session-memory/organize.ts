/**
 * 自动整理结果落库（事件 #28 · T03）
 *
 * 职责：把模型输出（proposals schema）按服务端规则校验后落库：
 * - 证据校验（轮次归属 / 续接短句 / 复制注入内容 / 敏感内容）；
 * - 锚点归属（事件锚点 / 已注册普通锚点 / 无匹配 → 待归类或跳过）；
 * - AI 写入模式（direct / approve / forbid；永久无授权送审）；
 * - 同范围查重（规范化事实键幂等；duplicate 只补来源；不同条件并存）；
 * - 合并 / 冲突 / 停用只生成待批准建议（proposal），不直接改记忆。
 */

import { randomUUID } from 'node:crypto';
import { hash, type AutoMemory, type AutoProposal, type State, type Thread, type Turn } from './store.js';
import { clean } from './domain.js';
import {
  anchorNormNames,
  computeExpiresAt,
  EVENT_ANCHOR_PREFIX,
  eventAnchorId,
  factKeyOf,
  legacyAnchorId,
  normalizeAnchorName,
  normalizeFactText,
  policySnapshotOf,
  resolveAnchorId,
  resolveAnchorPolicy,
  resolvePolicyForMemory,
  type AnchorRecord,
  type AnchorStoreFile,
  type ResolvedPolicy,
} from '../memory/anchors.js';
import type { proposals } from './prompts.js';

export type OrganizeOutput = import('zod').infer<typeof proposals>;

export const UNCLASSIFIED_RETENTION_MS = 7 * 86_400_000;

export function navigationOnly(text: string) {
  return /^(?:请)?(?:继续|接着)(?:验收|测试|执行|处理|检查|实施)?[。！!\s]*$/.test(text.trim());
}

const WEAK_RE = /可能|建议|考虑|能否|是否|[?？]/;
const STRONG_RE = /确定|确认|决定|就用|明确/;
const AMBIGUOUS_RE = /^(?:继续|好|确认|可以|按方案.{1,3})[。！!\s]*$/;
const CORRECTION_RE = /纠正|改为|取消|推翻|暂缓|不再|更正/;
const DECISION_RE = /确认|决定|改为|不要|必须|采用|取消|新增|更正|纠正|推翻|暂缓/;

function sensitive(...vals: Array<string | undefined>): boolean {
  return vals.some((v) => typeof v === 'string' && (v.includes('[redacted]') || clean(v) !== v));
}

/** 证据里只复述了已有记忆 / 系统注入块，且没有新增用户决定 → 不能作为新增证据 */
function copiedInjection(evidence: Turn[], memories: AutoMemory[]): boolean {
  const raw = evidence.map((r) => r.prompt ?? '').join('\n');
  const stripped = raw.replace(/<ki-context\b[^>]*>[\s\S]*?(?:<\/ki-context>|$)/gi, '').trim();
  if (!stripped) return true;
  for (const m of memories) {
    if (m.state === 'disabled' || m.state === 'superseded') continue;
    const body = (m.body ?? '').trim();
    if (body.length < 6 || !stripped.includes(body)) continue;
    const rest = stripped.split(body).join('').trim();
    if (!DECISION_RE.test(rest)) return true;
  }
  return false;
}

function addSource(m: AutoMemory, threadId: string): void {
  const set = new Set([...(m.sourceThreads ?? [m.thread]), threadId]);
  m.sourceThreads = [...set];
}

interface AnchorResolution {
  anchorId?: string;
  anchorName: string;
  anchor?: AnchorRecord;
  mode: 'event' | 'normal' | 'legacy';
}

function resolveItemAnchor(
  item: { anchor?: string; anchorId?: string },
  event: string | undefined,
  eventTitle: string | undefined,
  store: AnchorStoreFile,
): AnchorResolution {
  if (event) {
    const name = (eventTitle ?? '').trim().slice(0, 50) || (item.anchor ?? '').trim().slice(0, 50) || '事件';
    return { anchorId: eventAnchorId(event), anchorName: name, mode: 'event' };
  }
  const byId = item.anchorId
    ? store.anchors.find((a) => a.id === item.anchorId && a.kind === 'normal')
    : undefined;
  const norm = item.anchor ? normalizeAnchorName(item.anchor) : '';
  const byName = norm
    ? store.anchors.find((a) => a.kind === 'normal' && anchorNormNames(a).has(norm))
    : undefined;
  const anchor = byId ?? byName;
  if (anchor) return { anchorId: anchor.id, anchorName: anchor.name, anchor, mode: 'normal' };
  return { anchorName: (item.anchor ?? '').trim(), mode: 'legacy' };
}

function policyFor(store: AnchorStoreFile, resolution: AnchorResolution): ResolvedPolicy {
  if (resolution.mode === 'event') {
    return resolvePolicyForMemory(store, { anchorId: resolution.anchorId }).policy;
  }
  return resolveAnchorPolicy(resolution.anchor, store.defaults);
}

function aiModeFor(store: AnchorStoreFile, resolution: AnchorResolution): 'direct' | 'approve' | 'forbid' {
  if (resolution.mode === 'event') {
    const rec = resolution.anchorId
      ? store.anchors.find((a) => a.id === resolution.anchorId && a.kind === 'event')
      : undefined;
    return rec?.aiMode ?? 'direct';
  }
  return resolution.mode === 'normal' ? resolution.anchor!.aiMode : 'approve';
}

function grantRecordFor(store: AnchorStoreFile, resolution: AnchorResolution): AnchorRecord | undefined {
  if (resolution.mode === 'event' && resolution.anchorId) {
    return store.anchors.find((a) => a.id === resolution.anchorId && a.kind === 'event');
  }
  return resolution.anchor;
}

export interface OrganizeCtx {
  db: State;
  live: Thread;
  event?: string;
  eventTitle?: string;
  batch: Turn[];
  now: number;
  store: AnchorStoreFile;
}

export interface OrganizeApplied {
  created: string[];
  proposalIds: string[];
  skipped: string[];
}

export function applyOrganizeOutput(ctx: OrganizeCtx, output: OrganizeOutput): OrganizeApplied {
  const { db, live, event, eventTitle, batch, now, store } = ctx;
  const created: string[] = [];
  const proposalIds: string[] = [];
  const skipped: string[] = [];
  const threadId = live.threadId;
  const scoped = db.memories.filter((m) => (event ? m.event === event : !m.event));
  const candidateById = new Map(
    scoped.filter((m) => m.state === 'active' || m.state === 'review').map((m) => [m.id, m]),
  );
  if (!db.proposals) db.proposals = [];

  const ensureProposal = (p: Omit<AutoProposal, 'id' | 'status' | 'created'>): void => {
    const dup = db.proposals!.find((x) => x.idempotencyKey === p.idempotencyKey && x.status === 'pending');
    if (dup) {
      skipped.push('duplicate-proposal');
      return;
    }
    const record: AutoProposal = { ...p, id: 'prop_' + randomUUID(), status: 'pending', created: now };
    db.proposals!.push(record);
    proposalIds.push(record.id);
  };

  const findFact = (factKey: string): AutoMemory | undefined =>
    db.memories.find(
      (m) => m.factKey === factKey && m.state !== 'disabled' && m.state !== 'superseded' && m.state !== 'archived',
    );

  for (const item of output.items) {
    const evidence = batch.filter((r) => item.turns.includes(r.seq));
    if (!evidence.length || item.turns.some((n) => !evidence.some((r) => r.seq === n))) {
      throw Error('INVALID_EVIDENCE');
    }
    if (evidence.every((r) => navigationOnly(r.prompt ?? ''))) {
      skipped.push('navigation');
      continue;
    }
    if (copiedInjection(evidence, scoped)) {
      skipped.push('injected-echo');
      continue;
    }
    const words = evidence.map((r) => r.prompt ?? '').join('\n');
    const uncertain = WEAK_RE.test(words) && !STRONG_RE.test(words);
    const ambiguous = AMBIGUOUS_RE.test(words.trim());
    const action = item.action === 'propose' ? 'new' : item.action;

    // ── 重复：只补独立来源，不新增版本 ─────────────────────
    if (action === 'duplicate') {
      const target = candidateById.get(item.targetId ?? '');
      if (!target) {
        skipped.push('unknown-target');
        continue;
      }
      addSource(target, threadId);
      skipped.push('duplicate');
      continue;
    }

    // ── 合并 / 冲突 / 停用：只生成待批准建议 ────────────────
    if (action === 'merge' || action === 'conflict' || action === 'disable') {
      const target = candidateById.get(item.targetId ?? '');
      if (!target || target.state !== 'active') {
        skipped.push('unknown-target');
        continue;
      }
      const anchorId = resolveAnchorId(store, target);
      const base = {
        owner: live.owner,
        thread: threadId,
        ...(event ? { event } : {}),
        anchorId,
        targetId: target.id,
        expectedVersion: target.version,
        turns: item.turns,
        sourceThreads: [threadId],
      };
      if (action === 'merge') {
        const mergedBody = clean(item.mergedBody ?? item.body ?? '');
        const mergedCondition = item.mergedCondition !== undefined ? clean(item.mergedCondition) : undefined;
        const title = item.title !== undefined ? clean(item.title) : undefined;
        if (!mergedBody || sensitive(item.mergedBody, item.mergedCondition, item.title)) {
          skipped.push(!mergedBody ? 'missing-fields' : 'sensitive');
          continue;
        }
        ensureProposal({
          ...base,
          action: 'merge',
          ...(title ? { title } : {}),
          ...(mergedCondition ? { condition: mergedCondition } : {}),
          mergedBody,
          reason: clean(item.reason ?? '') || '互补内容建议合并',
          idempotencyKey: hash(threadId, item.turns, 'merge', target.id, normalizeFactText(mergedBody)),
        });
        continue;
      }
      if (action === 'conflict') {
        const title = clean(item.title ?? '');
        const condition = clean(item.condition ?? '');
        const body = clean(item.body ?? '');
        if (!title || !condition || !body) {
          skipped.push('missing-fields');
          continue;
        }
        if (sensitive(item.title, item.condition, item.body)) {
          skipped.push('sensitive');
          continue;
        }
        ensureProposal({
          ...base,
          action: 'conflict',
          title,
          anchor: resolveAnchorNameFor(store, anchorId, eventTitle),
          condition,
          body,
          reason: clean(item.reason ?? '') || '与已有记忆矛盾，建议冲突复核',
          idempotencyKey: hash(threadId, item.turns, 'conflict', target.id, normalizeFactText(condition), normalizeFactText(body)),
        });
        continue;
      }
      ensureProposal({
        ...base,
        action: 'disable',
        reason: clean(item.reason ?? '') || '建议停用',
        idempotencyKey: hash(threadId, item.turns, 'disable', target.id),
      });
      continue;
    }

    // ── 新增 / 待确认 / 待归类 / 旧 replace ────────────────
    const title = clean(item.title ?? '');
    const condition = clean(item.condition ?? '');
    const body = clean(item.body ?? '');
    if (!title || !condition || !body) {
      skipped.push('missing-fields');
      continue;
    }
    if (sensitive(item.title, item.anchor, item.condition, item.body)) {
      skipped.push('sensitive');
      continue;
    }
    const resolution = resolveItemAnchor(item, event, eventTitle, store);

    if (action === 'replace') {
      const target = candidateById.get(item.targetId ?? '');
      const replaceOk =
        !!target &&
        target.state === 'active' &&
        target.owner === live.owner &&
        CORRECTION_RE.test(words) &&
        !uncertain;
      // Q60：replace 同样受 AI 写入模式与永久授权约束；未放行 / 未注册锚点时走下方统一 new 流程
      const aiMode = aiModeFor(store, resolution);
      const policy = policyFor(store, resolution);
      const govOk =
        resolution.mode !== 'legacy' &&
        aiMode === 'direct' &&
        !(policy.kind === 'permanent' && !grantRecordFor(store, resolution)?.permanentGrant);
      if (replaceOk && target && govOk && resolution.anchorId) {
        target.state = 'superseded';
        target.version += 1;
        target.updatedAt = now;
        const fk = factKeyOf(resolution.anchorId, condition, body);
        const dup = findFact(fk);
        if (dup) {
          addSource(dup, threadId);
          skipped.push('duplicate-fact');
          continue;
        }
        const id = randomUUID();
        db.memories.push({
          id,
          owner: live.owner,
          thread: threadId,
          turns: item.turns,
          ...(event ? { event } : {}),
          title,
          anchor: resolution.anchorName || '事件',
          body,
          condition,
          version: 1,
          created: now,
          updatedAt: now,
          anchorId: resolution.anchorId,
          firstEffectiveAt: now,
          policySnapshot: policySnapshotOf(policy, now, store.defaults.revision),
          expiresAt: computeExpiresAt(now, policy, null),
          state: 'active',
          sourceThreads: [threadId],
          factKey: fk,
          replaces: target.id,
        });
        created.push(id);
        continue;
      }
    }

    const wantReview = action === 'review' || uncertain || ambiguous || action === 'replace';

    // 模型显式待归类，或无事件且无已注册锚点 → 待归类（强证据）或跳过（弱证据）
    if (action === 'unclassified' || resolution.mode === 'legacy') {
      if (wantReview) {
        skipped.push('weak-no-event');
        continue;
      }
      const anchorName = (action === 'unclassified' ? item.anchor || resolution.anchorName : resolution.anchorName) || '待归类';
      const fk = factKeyOf(legacyAnchorId(anchorName), condition, body);
      const dup = findFact(fk);
      if (dup) {
        addSource(dup, threadId);
        skipped.push('duplicate-fact');
        continue;
      }
      // Q53：待归类期限与快照使用同一保留策略（7 天工作列表），避免快照与到期时间不一致
      const retention: ResolvedPolicy = {
        kind: 'days', days: 7, resolvedDays: 7, source: 'scope_default',
        policyRevision: store.defaults.revision, anchorRevision: null,
      };
      const id = randomUUID();
      db.memories.push({
        id,
        owner: live.owner,
        thread: threadId,
        turns: item.turns,
        title,
        anchor: anchorName,
        body,
        condition,
        ...(item.anchor && item.anchor !== anchorName ? { keywords: [item.anchor] } : {}),
        version: 1,
        created: now,
        updatedAt: now,
        firstEffectiveAt: now,
        policySnapshot: policySnapshotOf(retention, now, store.defaults.revision),
        expiresAt: computeExpiresAt(now, retention, null),
        state: 'unclassified',
        sourceThreads: [threadId],
        factKey: fk,
      });
      created.push(id);
      continue;
    }

    // 已归属：事件锚点或已注册普通锚点。只有事件锚点允许 review 状态，普通锚点弱证据一律转提案审批
    const aiMode = aiModeFor(store, resolution);
    if (aiMode === 'forbid') {
      skipped.push('forbidden');
      continue;
    }
    const policy = policyFor(store, resolution);
    const fk = factKeyOf(resolution.anchorId ?? '', condition, body);
    const dup = findFact(fk);
    if (dup) {
      addSource(dup, threadId);
      skipped.push('duplicate-fact');
      continue;
    }

    const eventReview = wantReview && resolution.mode === 'event' && Boolean(event);
    // 待批准：普通锚点弱证据 / AI 模式需批准 / 永久策略但无逐锚点直接写入授权
    const needsApproval =
      (wantReview && !eventReview) || (!eventReview && (aiMode === 'approve' || (policy.kind === 'permanent' && !grantRecordFor(store, resolution)?.permanentGrant)));
    if (needsApproval) {
      ensureProposal({
        owner: live.owner,
        thread: threadId,
        ...(event ? { event } : {}),
        anchorId: resolution.anchorId,
        action: 'new',
        title,
        anchor: resolution.anchorName,
        condition,
        body,
        reason: eventReview || !wantReview
          ? (aiMode === 'approve' ? '锚点需批准后写入' : '永久锚点无直接写入授权')
          : '普通锚点不支持待确认记忆，需人工批准后生效',
        turns: item.turns,
        sourceThreads: [threadId],
        idempotencyKey: hash(threadId, item.turns, 'new', resolution.anchorId ?? '', normalizeFactText(condition), normalizeFactText(body)),
      });
      continue;
    }

    const id = randomUUID();
    const snapshotPolicy = policySnapshotOf(policy, now, store.defaults.revision);
    db.memories.push({
      id,
      owner: live.owner,
      thread: threadId,
      turns: item.turns,
      ...(event ? { event } : {}),
      title,
      anchor: resolution.anchorName || '事件',
      body,
      condition,
      ...(item.anchor && item.anchor !== resolution.anchorName ? { keywords: [item.anchor] } : {}),
      version: 1,
      created: now,
      updatedAt: now,
      anchorId: resolution.anchorId,
      ...(eventReview ? {} : { firstEffectiveAt: now }),
      policySnapshot: snapshotPolicy,
      expiresAt: eventReview ? null : computeExpiresAt(now, policy, null),
      state: eventReview ? 'review' : 'active',
      sourceThreads: [threadId],
      factKey: fk,
      ...(eventReview && item.missingVerification ? { missingVerification: clean(item.missingVerification) } : {}),
    });
    created.push(id);
  }
  return { created, proposalIds, skipped };
}

function resolveAnchorNameFor(store: AnchorStoreFile, anchorId: string, eventTitle?: string): string {
  if (anchorId.startsWith(EVENT_ANCHOR_PREFIX)) return eventTitle || anchorId;
  return store.anchors.find((a) => a.id === anchorId)?.name ?? '';
}
