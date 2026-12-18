/**
 * sink-disposition.ts —— AI 沉淀的文档处置服务（REQ-20261208-001 · S-03）
 *
 * ═══ 职责 ═══
 * 把「AI 提议删除的文档」变成**可审计的计划**（token + 逐篇理由 + 护栏），
 * 并在确认后逐篇执行（进回收站）。所有破坏性动作只从这里出去。
 *
 * ═══ 三道护栏（任一不满足就转人工确认，绝不自动删）═══
 *   1. **数据源文档不删**（`isImported`）：正文由外部托管，删了下次同步又回来；
 *   2. **被其他事件引用的不删**（D8）：只解绑本事件引用，其他事件的定义保留；
 *   3. **provenance**：本次 run 没读过正文 / wiki 文件被手改（与 KB 正文不一致）/ 一次超过 20 篇
 *      —— 即使全局关了「删除确认」也强制人工确认。
 *
 * ═══ 为什么执行前要重算 ═══
 * 从 AI 提议到用户点确认，中间可能过了几分钟：文档被改（旧理由失效）、被别的库引用、
 * wiki 文件被手改、被删。执行前逐篇重算 `contentHash`、手写状态与引用状态，变了就不按旧理由删
 * （`SINK_TOKEN_STALE`）。
 */

import fs from 'node:fs';

import { GovernanceError } from '../governance-errors.js';
import { withScopeWriteLock } from '../scope-write-lock.js';
import { loadGroupCache } from '../group-cache.js';
import { getLocalKbDir } from '../scope.js';
import { readJson } from '../store.js';
import { contentRevision } from '../relation-edit-draft.js';
import { resolveVisibilityOfRelation } from '../visibility-index.js';
import { resolveWikiDocPath } from '../wiki-doc-path.js';
import { resolveWikiRootDir } from '../wiki-sync.js';
import { deleteDocument } from '../doc-delete.js';
import { readRefs } from './refs-store.js';
import { removeRef } from './refs-service.js';
import { unbindMember } from './members.js';
import { isReferencedByOtherEvent } from './doc-references.js';
import { runWithSinkBypass } from './sink-run-registry.js';
import {
  AUTO_DELETE_MAX_ITEMS,
  computeDispositionToken,
  type DocDispositionItem,
  type DocDispositionPlan,
} from '../doc-disposition.js';
import { patchSinkDoc, readSinkDoc, type SinkDoc } from './sink-store.js';

/** AI 提议的一条删除候选（工具入参） */
export interface DispositionCandidate {
  scope: string;
  group: string;
  name: string;
  reason: string;
}

export interface PlanSinkDispositionsArgs {
  eventScope: string;
  eventId: string;
  candidates: readonly DispositionCandidate[];
  /** 全局「删除确认」开关（默认 true；关闭才可能直接删） */
  confirmDelete: boolean;
  /** 本次 run 真正读过正文的文档键（`scope\0group\0name`） */
  readByRun: ReadonlySet<string>;
  now?: number;
}

export interface RejectedCandidate {
  candidate: DispositionCandidate;
  code: string;
  message: string;
}

export interface PlanSinkDispositionsResult {
  /** 剩余可进删除计划的项；全被拒时为 null */
  plan: DocDispositionPlan | null;
  /** 被其他事件引用：只解绑、不进计划（D8） */
  unlinkables: DispositionCandidate[];
  /** 数据源文档 / 文档不存在 / 目标库不可写 */
  rejected: RejectedCandidate[];
}

/** 当前文档快照（存在性 + 指纹 + 护栏所需事实） */
interface DocSnapshot {
  exists: boolean;
  isImported: boolean;
  contentHash: string;
  visibility: 'full' | 'hidden';
  isHandWrittenWiki: boolean;
}

export function dispositionKeyOf(candidate: Pick<DispositionCandidate, 'scope' | 'group' | 'name'>): string {
  return `${candidate.scope}\u0000${candidate.group}\u0000${candidate.name}`;
}

/**
 * 旧版写回头部的形状（#126 之前 `generateMarkdown` 生成的三行 + 更早的 keywords）。
 * 只在「剥掉该头部后正文与 KB 完全一致」时才视作 ki 写回，不凭头部本身下结论。
 */
const LEGACY_WIKI_HEADER = /^---\r?\n(?:groupPath: .*\r?\n)(?:relation: .*\r?\n)(?:exportedAt: .*\r?\n)(?:keywords: .*\r?\n)?---\r?\n/;

/**
 * 「手写 wiki 原稿」判定：wiki 文件内容与 KB 正文不一致。
 *
 * 判据不依赖 frontmatter（#126 起写回不再生成，且 2026-12-04 已否决用 front-matter 自述归属）：
 * ki 写回的文件 == KB 正文原文；用户手改过则不一致 → 按手写处理。兼容 #126 之前
 * 带 `groupPath/relation/exportedAt` 头部的存量文件（剥头后正文一致即算 ki 写回）。
 *
 * 判定不了（未配置 wiki 根 / 文件不可读 / 文档不存在）一律按**手写**处理 ——
 * 误判成「ki 管理」会直接删掉用户手写的文档，方向不可逆。
 */
function detectHandWrittenWiki(scope: string, group: string, name: string): boolean {
  const target = resolveWikiDocPath(scope, group, name);
  if (!target.root || !target.file) return true;
  try {
    const file = fs.readFileSync(target.file, 'utf-8');
    const kb = readJson<Record<string, string>>(getLocalKbDir(scope, group))?.[name];
    if (typeof kb !== 'string') return true;
    if (file === kb) return false;
    const legacy = LEGACY_WIKI_HEADER.exec(file);
    if (legacy && file.slice(legacy[0].length) === kb) return false;
    return true;
  } catch {
    return true;
  }
}

function snapshotDoc(scope: string, group: string, name: string): DocSnapshot {
  const cache = loadGroupCache(scope, group);
  const rel = cache?.hot_relations.find((r) => r.text === name);
  if (!cache || !rel) {
    return { exists: false, isImported: false, contentHash: '', visibility: 'full', isHandWrittenWiki: false };
  }
  let contentHash = '';
  try {
    const content = readJson<Record<string, string>>(getLocalKbDir(scope, group))?.[name];
    if (typeof content === 'string') contentHash = contentRevision(content);
  } catch { /* 读不到正文：指纹为空，确认时必然失配 → 转人工 */ }
  const vis = resolveVisibilityOfRelation(scope, rel as never);
  return {
    exists: true,
    isImported: rel.isImported === true,
    contentHash,
    visibility: vis.mode === 'hidden' ? 'hidden' : 'full',
    isHandWrittenWiki: detectHandWrittenWiki(scope, group, name),
  };
}

/** 「理由只有搜不到/不可检索」的启发式：命中即软警告 + 强制确认 */
function reasonLacksEvidence(reason: string, visibility: 'full' | 'hidden'): boolean {
  if (visibility !== 'hidden') return false;
  return /搜不到|不可检索|无法检索|检索不到/.test(reason);
}

/**
 * 生成处置计划（不产生副作用）。
 *
 * `confirmRequired` 的口径见文件头三道护栏；**只要有一条护栏不满足就整体转人工**，
 * 不做「前 20 篇自动删、其余确认」的双口径。
 */
export function planSinkDispositions(args: PlanSinkDispositionsArgs): PlanSinkDispositionsResult {
  const now = args.now ?? Date.now();
  const items: DocDispositionItem[] = [];
  const unlinkables: DispositionCandidate[] = [];
  const rejected: RejectedCandidate[] = [];
  const warnings: string[] = [];

  for (const candidate of args.candidates) {
    const snap = snapshotDoc(candidate.scope, candidate.group, candidate.name);
    if (!snap.exists) {
      rejected.push({ candidate, code: 'DOC_NOT_FOUND', message: `文档不存在：${candidate.scope}/${candidate.group}/${candidate.name}` });
      continue;
    }
    if (snap.isImported) {
      rejected.push({
        candidate,
        code: 'SINK_DATA_SOURCE_READONLY',
        message: `「${candidate.name}」是数据源托管文档，只能改不能删（删除会在下次同步后复活）`,
      });
      continue;
    }
    if (isReferencedByOtherEvent(candidate.scope, candidate.group, candidate.name, {
      eventId: args.eventId,
      eventScope: args.eventScope,
    })) {
      unlinkables.push(candidate);
      continue;
    }
    const root = resolveWikiRootDir(candidate.scope);
    if (!root.dir) {
      rejected.push({
        candidate,
        code: 'SINK_SCOPE_NOT_WRITABLE',
        message: `知识库「${candidate.scope}」没有可用的 wiki 回写目录，不能删除其中的文档`,
      });
      continue;
    }

    const readByRun = args.readByRun.has(dispositionKeyOf(candidate));
    if (!readByRun) {
      warnings.push(`「${candidate.name}」本次没有读过正文，删除理由缺少证据`);
    }
    if (reasonLacksEvidence(candidate.reason, snap.visibility)) {
      warnings.push(`「${candidate.name}」的理由只有「搜不到/不可检索」，hidden 不等于过时`);
    }
    if (snap.isHandWrittenWiki) {
      warnings.push(`「${candidate.name}」的 wiki 文件与知识库正文不一致（可能已被手改），需人工确认`);
    }
    items.push({
      scope: candidate.scope,
      group: candidate.group,
      name: candidate.name,
      action: 'delete',
      reason: candidate.reason,
      contentHash: snap.contentHash,
      readByRun,
      visibility: snap.visibility,
      isImported: false,
      referencedByOtherEvent: false,
      isHandWrittenWiki: snap.isHandWrittenWiki,
    });
  }

  // 人工确认口径（与 S-03 §3.2 矩阵一致）
  const needConfirm =
    args.confirmDelete
    || items.some((i) => !i.readByRun)
    || items.some((i) => i.isHandWrittenWiki === true)
    || items.some((i) => reasonLacksEvidence(i.reason, i.visibility))
    || items.length > AUTO_DELETE_MAX_ITEMS;

  const plan: DocDispositionPlan | null = items.length === 0
    ? null
    : {
        eventId: args.eventId,
        token: computeDispositionToken(items),
        computedAt: now,
        items,
        warnings,
        confirmRequired: needConfirm,
      };

  return { plan, unlinkables, rejected };
}

export interface ExecuteSelection {
  /** 勾选的文档键（`scope\0group\0name`） */
  keys: ReadonlySet<string>;
}

export interface ExecuteReport {
  deleted: number;
  failed: Array<{ key: string; code: string; message: string }>;
  /** 执行时文档已不存在：不算失败，提示即可 */
  gone: string[];
}

/**
 * 执行计划中的勾选项（逐篇重校验 + 逐篇结果，不整批回滚）。
 *
 * 调用方负责先校验 token 与权限；这里只保证「执行时的事实仍支持删除」。
 */
export async function executeSinkDispositions(args: {
  eventId: string;
  plan: DocDispositionPlan;
  selection: ExecuteSelection;
}): Promise<ExecuteReport> {
  const report: ExecuteReport = { deleted: 0, failed: [], gone: [] };

  for (const item of args.plan.items) {
    const key = dispositionKeyOf(item);
    if (!args.selection.keys.has(key)) continue;

    const snap = snapshotDoc(item.scope, item.group, item.name);
    if (!snap.exists) {
      report.gone.push(key);
      continue;
    }
    if (snap.contentHash !== item.contentHash) {
      report.failed.push({ key, code: 'SINK_TOKEN_STALE', message: '文档正文已变化，候选过期；请刷新后重新确认' });
      continue;
    }
    if (snap.isImported) {
      report.failed.push({ key, code: 'SINK_DATA_SOURCE_READONLY', message: '已变成数据源文档，拒绝删除' });
      continue;
    }
    if (item.isHandWrittenWiki !== true && snap.isHandWrittenWiki) {
      report.failed.push({ key, code: 'SINK_TOKEN_STALE', message: 'wiki 源文件已被手改（与知识库正文不一致），请刷新后重新确认' });
      continue;
    }
    if (isReferencedByOtherEvent(item.scope, item.group, item.name, { eventId: args.eventId })) {
      report.failed.push({ key, code: 'SINK_CROSS_EVENT_UNLINK_ONLY', message: '新增了其他事件的引用，已跳过（应只解绑）' });
      continue;
    }

    try {
      await withScopeWriteLock(item.scope, 'sink-disposition-delete', async () => {
        await deleteDocument({ scope: item.scope, group: item.group, relation: item.name });
      });
      report.deleted += 1;
    } catch (err) {
      const code = err instanceof GovernanceError ? err.code : 'SINK_DELETE_FAILED';
      report.failed.push({ key, code, message: (err as Error).message });
    }
  }

  return report;
}

/** 解绑结果（跨事件引用专用：文档本体保留，只移除本事件的引用/成员关系） */
export async function unlinkSinkCandidates(args: {
  eventScope: string;
  eventId: string;
  runId: string;
  candidates: readonly DispositionCandidate[];
}): Promise<{ unlinked: string[]; skipped: string[]; failed: Array<{ key: string; message: string }> }> {
  const unlinked: string[] = [];
  const skipped: string[] = [];
  const failed: Array<{ key: string; message: string }> = [];

  for (const candidate of args.candidates) {
    const key = dispositionKeyOf(candidate);
    try {
      const outcome = await runWithSinkBypass(
        { scope: args.eventScope, eventId: args.eventId, runId: args.runId },
        async (): Promise<'unlinked' | 'skipped'> => {
          const refs = readRefs(args.eventScope, args.eventId);
          const isRef = refs.some((r) => r.group === candidate.group && r.name === candidate.name);
          if (isRef) {
            await removeRef(args.eventScope, args.eventId, { group: candidate.group, name: candidate.name });
            return 'unlinked';
          }
          /*
           * 本事件既没引用它、也没把它当成员 ⇒ 没有"解绑"这件事可做。
           * 这时**不能**报错：AI 提议删除一篇与事件无关、但被别的事件引用的文档，
           * 正确结果是"什么都不动"，而不是让模型以为失败后重试。
           */
          const cache = loadGroupCache(candidate.scope, candidate.group);
          const rel = cache?.hot_relations.find((r) => r.text === candidate.name);
          if (rel?.eventId !== args.eventId) return 'skipped';
          await unbindMember(args.eventScope, args.eventId, candidate.group, candidate.name);
          return 'unlinked';
        },
      );
      if (outcome === 'unlinked') unlinked.push(key);
      else skipped.push(key);
    } catch (err) {
      failed.push({ key, message: (err as Error).message });
    }
  }

  return { unlinked, skipped, failed };
}

/** 把计划写入 `.sink.json` 的 `pendingDelete`（与已有候选按文档键合并） */
export async function mergePendingDelete(args: {
  scope: string;
  eventId: string;
  plan: DocDispositionPlan;
  /** 追加到既有待确认列表（同一文档以新理由/新指纹为准） */
  merge?: boolean;
}): Promise<DocDispositionPlan> {
  const merged = await patchSinkDoc(args.scope, args.eventId, 'sink-pending', (doc) => {
    const prev = doc.pendingDelete;
    const items = new Map<string, DocDispositionItem>();
    if (args.merge !== false && prev) {
      for (const item of prev.items) items.set(dispositionKeyOf(item), item);
    }
    for (const item of args.plan.items) items.set(dispositionKeyOf(item), item);
    const list = [...items.values()];
    return {
      ...doc,
      pendingDelete: {
        token: computeDispositionToken(list),
        computedAt: Date.now(),
        items: list,
        warnings: [...new Set([...(prev?.warnings ?? []), ...args.plan.warnings])],
        confirmRequired: (prev?.confirmRequired === true) || args.plan.confirmRequired,
        executed: false,
      },
    };
  }).catch(() => null);
  const doc = merged as SinkDoc | null;
  if (doc?.pendingDelete) {
    return {
      eventId: args.eventId,
      token: doc.pendingDelete.token,
      computedAt: doc.pendingDelete.computedAt,
      items: doc.pendingDelete.items,
      warnings: doc.pendingDelete.warnings,
      confirmRequired: doc.pendingDelete.confirmRequired,
    };
  }
  return args.plan;
}

/**
 * 确认删除：token 校验 → 逐篇执行 → 回填 `.sink.json`。
 *
 * 三种拒绝都与 S-03 契约一致：
 *   · 没有待确认计划 → `SINK_CONFIRM_REQUIRED`
 *   · token 失配（候选被重算过）→ `SINK_TOKEN_STALE`
 *   · 勾选为空 → `SINK_SELECTION_EMPTY`
 */
export async function confirmSinkDispositions(args: {
  scope: string;
  eventId: string;
  token: string;
  selected: ReadonlyArray<{ scope: string; group: string; name: string }>;
  by: 'user' | 'ai-sink';
}): Promise<{ report: ExecuteReport; remaining: number }> {
  const doc = readSinkDoc(args.scope, args.eventId);
  const pending = doc?.pendingDelete;
  if (!pending || pending.executed === true) {
    throw new GovernanceError('SINK_CONFIRM_REQUIRED', '当前没有待确认的删除计划');
  }
  if (pending.token !== args.token) {
    throw new GovernanceError('SINK_TOKEN_STALE', '待删除候选已变化，请刷新后重新确认', { token: pending.token });
  }
  if (args.selected.length === 0) {
    throw new GovernanceError('SINK_SELECTION_EMPTY', '请至少勾选一篇文档');
  }

  const known = new Set(pending.items.map((item) => dispositionKeyOf(item)));
  const keys = new Set<string>();
  for (const item of args.selected) {
    const key = dispositionKeyOf(item);
    if (!known.has(key)) {
      throw new GovernanceError('SINK_TOKEN_STALE', `候选里没有这篇文档：${item.scope}/${item.group}/${item.name}`);
    }
    keys.add(key);
  }

  const plan: DocDispositionPlan = {
    eventId: args.eventId,
    token: pending.token,
    computedAt: pending.computedAt,
    items: pending.items,
    warnings: pending.warnings,
    confirmRequired: pending.confirmRequired,
  };
  const report = await executeSinkDispositions({ eventId: args.eventId, plan, selection: { keys } });

  // 已删/已不存在的项从候选里移除；失败项保留，用户可重试（token 不变）
  const executedKeys = new Set([
    ...report.gone,
    ...pending.items
      .map((item) => dispositionKeyOf(item))
      .filter((key) => keys.has(key) && !report.failed.some((f) => f.key === key)),
  ]);
  const remainingItems = pending.items.filter((item) => !executedKeys.has(dispositionKeyOf(item)));
  await patchSinkDoc(args.scope, args.eventId, 'sink-confirm', (cur) => ({
    ...cur,
    pendingDelete: cur.pendingDelete
      ? {
          ...cur.pendingDelete,
          items: remainingItems,
          token: computeDispositionToken(remainingItems),
          executed: remainingItems.length === 0,
          ...(remainingItems.length === 0 ? { executedAt: Date.now() } : {}),
        }
      : null,
  })).catch(() => null);

  return { report, remaining: remainingItems.length };
}
