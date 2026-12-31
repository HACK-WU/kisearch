/**
 * 知识治理 HTTP 路由（REQ-20261113-004 · S-06）
 *
 * ═══ 设计意图：单一入口，挂载点极薄 ═══
 * `mcp-http-api.ts` 的 if 链只加一行：`if (await handleGovernanceRoutes(...)) return;`。
 * 该文件已 2400+ 行，逐条加分支会持续放大（与 chat-routes 同一处置）。
 *
 * ═══ 通用语义契约 ═══
 * · 响应外壳：`{ok:true,...}` / `{ok:false,code,error,details?}`
 * · 字段命名：camelCase；入参同时接受 snake_case（`ttl_days`）与 camelCase（`ttlDays`）
 * · 鉴权：scope 必须在 Token 的 scope 集合内，否则 403（不是 404，避免状态码探测）
 * · **路径里不放 group**（group 含 `/`，路径编码会引入双重解码问题）⇒ 一律走 query/body
 * · 未命中本模块的路径返回 false，由上层继续匹配（不影响既有路由）
 */

import type { IncomingMessage, ServerResponse } from 'http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { readJson } from './store.js';
import { GovernanceError, httpStatusFor } from './governance-errors.js';
// 大体积请求体（事件参考文档上传）走限长版本：本文件的 `readJsonBody` 无上限，
// 那是既有路由的历史现状（P3-B 决定不搭车改），新端点必须自己带闸。
import { readJsonBody as readApiJsonBody, MAX_API_BODY } from './http-body.js';
// 上传判据与 /api/import/upload 同源（见 import-upload-policy.ts 头注释）
import { validateUploadFile, type UploadFilePolicy } from './import-upload-policy.js';
import { ASSET_EXTENSIONS, DEFAULT_MAX_FILE_SIZE_BYTES, DEFAULT_MAX_ASSET_SIZE } from './import.js';
import { isUserAssignableGroup, deriveGroupPath, relationOfPath } from './import-path.js';
import { readRefs } from './events/refs-store.js';
import { deleteIssue } from './events/issues-store.js';
import { clearCommitRecords, deleteCommitRecord } from './events/commits-store.js';
import { applyEventPlan, getEventPlan, getEventPlanHistory, planActorFromOperator } from './events/plan-store.js';
import { removeEventWorkspace } from './events/workspace-service.js';
import {
  readGovernance, writeGovernance, validateTrashSettings, validatePresetKind, BUILTIN_PRESETS, TRASH_KEEP_DAYS,
  type GovernanceConfig, type LifecyclePreset,
} from './governance-store.js';
import { changeLifecycle } from './relation-lifecycle.js';import { resolveLifecycle } from './lifecycle.js';
import { resolveVisibilityOfRelation, applyVisibility, resolveVisibility } from './visibility-index.js';
import { readAllGroupCaches, loadGroupCache, writeGroupCache } from './group-cache.js';
import { isMemoryGroup, MEMORY_DIR_NAME, MEMORY_DIR_MARKER_FILE } from './memory/constants.js';
import { handleAnchorRoutes } from './memory/anchors-http.js';
import { getSharedOperationCoordinator } from './operation-coordinator.js';
import type { MemoryDraft } from './memory/model.js';
import {
  createMemory,
  updateMemory,
  deleteMemory,
  listMemories,
  listActivities,
  listWikiCandidates,
  searchMemories,
  recordMemoryUse,
  computeMemoryHeats,
  MemoryError,
} from './memory/service.js';
import { EVENT_MARKER, EventPackError, exportEventFiles, importEvents, parseEventPackage } from './events/pack.js';
import { readMemories } from './memory/store.js';
import { loadMemoryPackFromSource, importMemoryPack } from './memory/import-pack.js';
import {
  MAX_ARCHIVE_BYTES,
  MemoryArchiveError,
  buildMemoryPackEntries,
  createMemoryZip,
  resolveMemoryPackSource,
  unpackMemoryArchive,
} from './memory/pack-archive.js';
/*
 * 时间窗与「新增/变更」判定的唯一出处（REQ-20261204-002）。
 * 直接复用而不是在本文件内联：`since` 白名单、非法值抛错口径、60 秒分界都只有一份，
 * 改这里等于同时改浏览页与分类页，不会出现「两个页面判定不一致」。
 */
import { SINCE_WINDOWS, changeKindOf, matchChange, type ChangeKind, type SinceKey } from './doc-filters.js';
/*
 * 文档检索匹配口径的**唯一出处**（名称 → 逻辑路径，含 Group 与 sourcePath）。
 * 分类页此前只比 `rel.text`，占位文案却写「名称 / 路径」——同一关键词在浏览页能搜到、
 * 分类页搜不到（2026-12-09 统一）。改这里同时影响浏览 / 分类 / 事件弹窗，勿各写一份。
 */
import { matchDocQuery, normalizeSearchQuery } from './doc-path.js';
import { isAggregateTargets, resolveGovernanceTargets } from './governance-scope.js';
import {
  assertNotScopeView,
  assertOperationWritable,
  isScopeViewWriteError,
  isScopeReadonlyError,
  scopeReadonlyBody,
} from './scope-policy.js';
import { listTypes, createType, updateType, deleteType } from './events/type-service.js';
import {
  listEvents, createEventWithBinding, updateEvent, transitionEvent, deleteEvent, reopenEvent, setEventPinned, setEventMarked,
  terminateEvent, continueEvent, setEventArchived, EVENT_STATUSES,
  type CreateEventOutcome, type EventStatusFilter,
} from './events/event-service.js';
import {
  runEventBatch, previewEventBatchDelete, isEventBatchAction, EVENT_BATCH_ACTIONS,
  type EventBatchItem, type EventBatchAction,
} from './events/event-batch.js';
// 列表响应形状的唯一组装点（返回类型绑契约 DTO，见 event-view.ts 头注释）
import { toEventListView } from './events/event-view.js';
import { bindMembers, unbindMember, setMemberVisibility, type BindMembersOutcome, type MemberVisibilityChoice } from './events/members.js';
import { readLastFind, saveLastFind } from './events/refs-store.js';
import { listRefs, addRefs, removeRef, searchRefCandidates, searchDocsForAdd, REF_LIMIT } from './events/refs-service.js';
/** 管理员核对「已屏蔽」文档正文（REQ-20261210-002，仅 knowledge.write 的路由调用） */
import { executeGetModuleInfoLocal } from '../get-module-info.js';
import {
  cancelSinkRun,
  getSinkDoc,
  isSinkActive,
  listActiveSinkIds,
  listFinishedSinks,
  recoverSinkScope,
  startSinkRun,
} from './events/sink-service.js';
import { confirmSinkDispositions } from './events/sink-disposition.js';
import { isSinkAutoEnabled } from './events/sink-auto.js';
import { createSearchAdapter, type RefSearchFn } from './events/refs-search.js';
import { readAllEvents, findEventIn, isEventClosed, isEventArchived, mustFindEvent } from './events/store.js';
import { resolveFindTargets } from './events/find-targets.js';
import { defaultFindConfig, readPromptConfig } from './chat/prompt-config.js';
import { runDeepFindAsSearchResult, startEventFind, getFindView, cancelEventFind, findToolLabel, listActiveFindIds } from './events/find-service.js';
import { loadConfig, getScopeImportConfig, resolveImportExtensions } from './config.js';
import { ALL_SCOPES, isScopeAuthorized } from './mcp-token.js';
import { loadEventDetail } from './events/event-detail.js';
import {
  confirmDraftLocations,
  discardAnalysisDraft,
  removeConfirmedLocation,
  resetAnalysis,
  saveDraftEdits,
} from './events/analysis-store.js';
import {
  cancelEventAnalysis,
  forgetFinishedAnalysis,
  isAnalysisActive,
  listActiveAnalysisIds,
  readNormalizedAnalysisDoc,
  startEventAnalysis,
  listFinishedAnalysis,
} from './events/analysis-runner.js';
import { clearResume, hasResume } from './events/analysis-resume.js';
import {
  ASK_DOC_MAX_BYTES,
  ASK_DOC_MAX_TURNS,
  clearAskTurns,
  markAskProposalAccepted,
  readAskDoc,
  readAskRunning,
  removeAskFile,
} from './events/analysis-ask-store.js';
import {
  askEventAnalysis,
  cancelEventAsk,
  forgetFinishedAskForEvent,
  listActiveAskIds,
  listFinishedAsks,
  type AskTargetEvent,
} from './events/analysis-ask-runner.js';
import {
  listTrash, readTrashSettings, writeTrashSettings, removeTrashItem, readTrashItem, isSafeTrashDirName,
} from './trash-store.js';
import { restoreAnyFromTrash, purgeExpired } from './trash-service.js';
import { withScopeWriteLock } from './scope-write-lock.js';
import { pendingCount, listPending, scheduleConsume } from './visibility-queue.js';
import { failureFilePath, type FailureFile } from './visibility-index.js';

/**
 * 绑定结果的给人看的一句话：AI 与页面都用它解释"为什么搜不到 / 为什么被拒"。
 * `hidden` / `fts-only` 必须显式说明是**预期行为**，否则调用方会把正常行为当失败重试。
 */
function buildMemberHint(result: BindMembersOutcome): string {
  const parts: string[] = [];
  if (result.bound.length > 0) parts.push(`已挂上 ${result.bound.length} 篇`);
  if (result.skipped.length > 0) parts.push(`跳过 ${result.skipped.length} 篇（已在本事件或重复提交）`);
  if (result.failed.length > 0) parts.push(`${result.failed.length} 篇被拒（见 failed[]）`);
  if (result.visibilityFailed.length > 0) {
    parts.push(`⚠ ${result.visibilityFailed.length} 篇索引未能摘除，仍可能被检索到（已记录诊断）`);
  }
  if (result.visibility.mode === 'hidden') {
    parts.push('当前阶段不可检索：语义与全文都搜不到，这是阶段设计的预期行为');
  } else if (result.visibility.mode === 'fts-only') {
    parts.push('当前阶段仅全文可命中：语义检索不会召回，这是预期行为');
  } else {
    parts.push('当前阶段语义与全文都可检索');
  }
  if (result.pending.length > 0) parts.push(`索引补齐中（${result.pending.join(' / ')}），数秒后生效`);
  return parts.join('；');
}

/** 创建事件的绑定摘要 */
function buildBindingHint(outcome: CreateEventOutcome): string {
  const { docs, refs } = outcome.binding;
  const parts = [`事件已创建：关联 ${docs.bound.length} 篇、参考 ${refs.added} 篇`];
  if (docs.failed.length > 0) parts.push(`${docs.failed.length} 篇关联文档被拒（见 binding.docs.failed）`);
  if (refs.failed.length > 0) parts.push(`${refs.failed.length} 条参考文档失败（见 binding.refs.failed）`);
  if (docs.visibilityFailed.length > 0) {
    parts.push(`⚠ ${docs.visibilityFailed.length} 篇索引未能摘除，仍可能被检索到`);
  }
  if (outcome.visibility.mode === 'hidden') parts.push('当前阶段不可检索（预期行为）');
  else if (outcome.visibility.mode === 'fts-only') parts.push('当前阶段仅全文可命中（预期行为）');
  return parts.join('；');
}

/** 该事件此刻是否真有一个后台分析在跑（与 `readNormalizedAnalysisDoc` 的僵尸判定同一口径） */
function isAnalysisRunning(scope: string, eventId: string): boolean {
  return isAnalysisActive(scope, eventId)
    && readNormalizedAnalysisDoc(scope, eventId).draft?.status === 'running';
}

/**
 * 该事件此刻是否有任一 AI 后台链路占用工作区（分析 / 追问 / 沉淀）。
 *
 * 三者在工作区模式都可能持有事件工作树读源码；删除提交记录（尤其删到 0 条会
 * 清理工作区）必须先挡住，否则运行中的工具调用会读不到代码。
 * 与「重置分析」同口径：分析运行中返回 `ANALYSIS_ALREADY_RUNNING`。
 */
function isWorkspaceBusy(scope: string, eventId: string): boolean {
  if (isAnalysisRunning(scope, eventId)) return true;
  if (readAskRunning(scope, eventId) !== null) return true;
  if (isSinkActive(scope, eventId)) return true;
  return false;
}

/**
 * 提交记录删除后的工作区清理（口径 B）：仅当事件已无提交记录（回退 legacy）时触发。
 *
 * 必须放在 scope 写锁之外、失败只 warn —— 与 `deleteEvent` 一致（#158：
 * 工作区清理在写锁内等锁会阻塞同库其他写入，且清理失败不改变删除结果）。
 */
async function cleanupWorkspaceAfterCommitsEmpty(
  scope: string,
  eventId: string,
  reason: string,
): Promise<void> {
  try {
    const wsOut = await removeEventWorkspace(scope, eventId);
    if (wsOut.warning) console.warn(`[events] ${reason}后清理工作区失败 (${scope}/${eventId})：${wsOut.warning}`);
  } catch (err) {
    console.warn(`[events] ${reason}后清理工作区异常 (${scope}/${eventId})：${(err as Error).message}`);
  }
}

export interface GovernanceRouteContext {
  /** Token 授权范围；null = 免鉴权（本机 stdio / 回环） */
  authScopes: string[] | null;
  /** 服务端解析出的操作者快照（事件任务计划的变更记录用它盖章，拒绝请求体自报身份） */
  operator?: { type: string; label: string; userId?: string; tokenId?: string };
}

/**
 * 检索实现按需加载。
 *
 * `search.ts` 会连带 vector-client / commander 等一整套检索栈；静态 import 会让
 * `mcp-http-api` 的模块初始化多背一份（本项目对 jiti 启动耗时敏感，见项目架构记忆）。
 * 首次调用后由 ESM 模块缓存兜住，后续零额外成本。
 */
let searchModulePromise: Promise<typeof import('../search.js')> | null = null;
function getSearchModule(): Promise<typeof import('../search.js')> {
  searchModulePromise ??= import('../search.js');
  return searchModulePromise;
}

/**
 * 检索适配器：懒加载 `executeSearch` 后交给 `events/refs-search.ts` 做窄化与错误翻译。
 *
 * 适配器只建一次（首调用时），之后复用；`getSearchModule` 保证 `ki mcp` 启动不背检索栈。
 */
let adapterCache: RefSearchFn | null = null;
async function searchAdapter(args: { scope: string; query: string; topK: number }) {
  if (!adapterCache) {
    const { executeSearch } = await getSearchModule();
    adapterCache = createSearchAdapter(executeSearch);
  }
  return adapterCache(args);
}

/**
 * 发送 JSON 并返回 `true`：本模块所有分支都是「写完就 return 已处理」，
 * 让 sendJson 直接产出返回值，避免满屏 `return (sendJson(...), true)` 这种逗号运算符写法。
 */
function sendJson(res: ServerResponse, status: number, payload: unknown): true {
  const body = JSON.stringify(payload);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(body) });
  res.end(body);
  return true;
}

function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve) => {
    let raw = '';
    req.on('data', (chunk) => { raw += chunk; });
    req.on('end', () => {
      if (!raw.trim()) return resolve({});
      try {
        const parsed = JSON.parse(raw) as unknown;
        resolve(parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {});
      } catch {
        resolve({});
      }
    });
    req.on('error', () => resolve({}));
  });
}

function fail(res: ServerResponse, err: unknown): void {
  /*
   * **响应头已发出时不能再写 JSON**（流式 / SSE 分支）。
   *
   * 二次 `writeHead` 会抛 `ERR_HTTP_HEADERS_SENT`，而这里处于请求处理器的 `catch` 里，
   * 该异常没有上层捕获 → `unhandledRejection` → **整个 daemon 退出**（实测复现，
   * 见 `.debug/find-stream-error-20261120/`）。流式分支已自行以事件下发错误，这里只需收尾。
   */
  if (res.headersSent) {
    console.error(`[governance] 响应头已发出后仍走了统一错误出口：${(err as Error)?.message ?? String(err)}`);
    if (!res.writableEnded) res.end();
    return;
  }
  if (err instanceof GovernanceError) {
    sendJson(res, httpStatusFor(err.code), {
      ok: false,
      code: err.code,
      error: err.message,
      ...(err.details ? { details: err.details } : {}),
    });
    return;
  }
  if (err instanceof MemoryError) {
    // 状态码以登记表为准（与 GovernanceError 同一份 HTTP_STATUS，避免两处口径漂移）
    sendJson(res, httpStatusFor(err.code) ?? err.status, {
      ok: false,
      code: err.code,
      error: err.message,
      ...(err.details ? { details: err.details } : {}),
    });
    return;
  }
  /*
   * 视图不是知识库：写操作必须给 409 + 可执行提示，而不是 500。
   *
   * 之前这里只认 GovernanceError，写锁抛出的 `ScopeViewWriteError` 被打成 500，
   * 前端只能显示「服务器错误」，用户看不出要切到具体库。
   */
  if (isScopeViewWriteError(err)) {
    sendJson(res, 409, {
      ok: false,
      code: 'VIEW_NOT_WRITABLE',
      error: err.message,
      view: err.view,
      members: err.members,
      action: err.action,
    });
    return;
  }
  if (isScopeReadonlyError(err)) {
    sendJson(res, 409, scopeReadonlyBody(err));
    return;
  }
  /*
   * scope 写锁排队超时（并发写同一库）：不是服务端故障，应按并发冲突回 409，
   * 否则前端只能看到 500「服务器错误」，用户不知道可以稍后重试。
   */
  if ((err as { code?: string }).code === 'SCOPE_OPERATION_BUSY') {
    sendJson(res, 409, {
      ok: false,
      code: 'SCOPE_OPERATION_BUSY',
      error: (err as Error).message,
      hint: '该知识库正有其它写入在进行，请稍后重试',
    });
    return;
  }
  sendJson(res, 500, { ok: false, error: (err as Error).message });
}

/**
 * 按「相关时间」倒序排列文档条目（REQ-20261204-002）。
 *
 * 单库与视图**必须共用这一份**：
 *  · 单库调它给自己的 items 排；
 *  · 视图逐成员调用 `buildDocsPayload`（各自已排好库内序）后，拼接结果整体仍是无序的
 *    —— A 库 1 小时前那条会排在 B 库 5 分钟前那条前面，所以要再对自己合并后的数组调一次。
 * 两份实现必然漂移（改了一处忘了另一处，视图与单库顺序就不一致）。
 *
 * 时间取值口径：新增看 createdAt、变更看 updatedAt、仅限定时间窗（未指定 kind）看两者较晚者。
 * 无时间的条目排最后（`-Infinity`），且**两条都无时间时 diff 是 NaN** ——
 * 用 `Number.isFinite` 挡掉，回落到稳定排序，否则 sort 比较器返回 NaN 行为未定义。
 */
function sortItemsByDocTime(items: Record<string, unknown>[], change?: ChangeKind): void {
  const timeOf = (item: Record<string, unknown>): number => {
    const c = item.createdAt as number | undefined;
    const u = item.updatedAt as number | undefined;
    if (change === 'new') return c ?? Number.NEGATIVE_INFINITY;
    if (change === 'updated') return u ?? Number.NEGATIVE_INFINITY;
    if (typeof c === 'number' && typeof u === 'number') return Math.max(c, u);
    return c ?? u ?? Number.NEGATIVE_INFINITY;
  };
  items.sort((a, b) => {
    const diff = timeOf(b) - timeOf(a);
    if (diff !== 0 && Number.isFinite(diff)) return diff;
    // 同时间（含两条都无时间）：键要含 scope，否则视图下跨库同组同名会不稳定
    const ka = `${a.scope as string}\u0000${a.group as string}\u0000${a.name as string}`;
    const kb = `${b.scope as string}\u0000${b.group as string}\u0000${b.name as string}`;
    return ka.localeCompare(kb);
  });
}

/**
 * 单库的「文档 + 分类」列表（分类页数据源）。
 *
 * 视图模式下逐成员调用本函数再合并 —— 事件与阶段名是**库内**关系
 * （`rel.eventId` 只可能指向同库事件），所以每库各建一次索引即可，
 * 不存在「跨库合并事件」的问题。
 *
 * ═══ 三个数字的口径（REQ-20261204-002 之后**不再**是同一集合）═══
 * 早期只有 group / 关键字两个条件时 `lifecycleCounts` 与 `total` 同集合；
 * 加上 `since` / `change` 后必须区分三种：
 *   · `total`            = **过滤后**（group + 关键字 + 时间窗 + 新增/变更 + 分类）
 *   · `lifecycleCounts`  = group + 关键字，**不受时间窗 / 分类影响**
 *   · `changeCounts`     = group + 关键字 + 时间窗，但**不受 change 影响**（它正是两个 tab 的计数）
 * 分开的理由：`wiki/临时/事件` 三个 tab 是「新增/变更」的**替代视角**，它们描述整库，
 * 若也随时间窗收窄，用户点过去会落到一个和标签数字对不上的列表（显示 wiki 3、进去 1161）。
 * 反过来 `changeCounts` 若不受时间窗影响，切 1h→7d 时数字不动，用户会以为筛选没生效。
 *
 * ═══ `lifecycle` 过滤为什么必须在这里而不是前端 ═══
 * 分类页固定 `limit: 200`，前端只在取回的那 200 条里按 `lifecycle` 筛。而带 `since`
 * 时服务端会**按时间倒序排**再切片（`sortItemsByDocTime`），于是一个 1170 篇的库里
 * 「事件 7 篇」若时间戳比大量 wiki 更旧（或老数据没有时间戳而被排到末尾），
 * 它们**全部落在第 200 条之后** → 前端筛出 0 条、tab 却显示 7（2026-12-07 真机报障）。
 * 计数一直是整库口径（`lifecycleCounts` 不受 limit 影响），列表若仍只看前 200 条，
 * 两者永远没有一致性保证。故筛分类必须像 `change` 一样在服务端、在切片之前做。
 */
function buildDocsPayload(
  scope: string,
  groupFilter: string | undefined,
  keyword: string,
  now: number,
  timeFilter?: { since?: { key: SinceKey; fromMs: number }; change?: ChangeKind },
  /** 只看某个生命周期分类（wiki / temp / event）；缺省 = 全部分类 */
  lifecycleFilter?: 'wiki' | 'temp' | 'event',
  /**
   * 只看「已屏蔽」（REQ-20261210-002）：传 `blocked` 时**只返回显式屏蔽**的文档
   * （`blockedAt` 存在），供分类页管理入口；缺省时只排除人工屏蔽 ——
   * 「不可检索」文档照常出现在常规分类 tab（2026-12-14 用户口径）。
   * 屏蔽与生命周期正交，故不复用 `lifecycleFilter`（避免把 blocked 灌进 LifecycleKind）。
   */
  visibilityFilter?: 'blocked',
): {
  total: number;
  items: Record<string, unknown>[];
  lifecycleCounts: { all: number; wiki: number; temp: number; event: number; blocked: number };
  /** 当前时间窗内「新增 / 变更」各多少篇（不受 change 参数影响）；无 since 时为 undefined */
  changeCounts?: { new: number; updated: number };
  /** 本该命中、但因缺时间字段被时间窗排除的篇数（仅带 since 时统计） */
  undatedExcluded?: number;
  /**
   * 全库范围内「最近一篇新增」/「最近一篇变更」的时间戳（2026-12-07）。
   *
   * 与 `changeCounts` 的区别：后者**受时间窗约束**（1h/6h/24h/7d 内各几篇），
   * 这两个是**不受窗口约束的最大值**，专供侧栏「分类」红点与时间窗档位无关地判未读
   * —— 用户选 1h 还是 7d 不该影响"有没有新东西"这个是非判断。
   *
   * 口径与 `changeKindOf` 严格一致：新增看 `createdAt`、变更看 `updatedAt`，
   * 且**互斥归属**（刚创建未再改的算新增，不会再被算成变更）。
   * 空库 / 全库无时间记录时为 0。
   */
  docsMaxCreatedAt: number;
  docsMaxUpdatedAt: number;
} {
  // 事件与阶段名：列表要显示「#3 登录页白屏 · 排查中」，逐个查会变成 N+1
  const allEvents = readAllEvents(scope);
  const allTypes = listTypes(scope);
  const eventIndex = new Map(
    allEvents.map((e) => [e.id, e] as const),
  );
  const typeStageNames = new Map<string, string>();
  for (const type of allTypes) {
    for (const stage of type.stages) typeStageNames.set(`${type.id}\u0000${stage.key}`, stage.name);
  }

  // 循环外只建一次 lookups：逐篇调 resolveVisibilityOfRelation 会每篇都 buildLookups 全量重读事件文件
  const visLookups = {
    events: new Map(allEvents.map((e) => [e.id, { stageKey: e.stageKey, typeId: e.typeId }])),
    types: new Map(allTypes.map((t) => [t.id, { stages: t.stages.map((s) => ({ key: s.key, visibility: s.visibility })) }])),
  };
  const lookupEvent = (id: string) => visLookups.events.get(id) ?? null;
  const lookupType = (id: string) => visLookups.types.get(id) ?? null;

  const since = timeFilter?.since;
  const change = timeFilter?.change;
  const items: Record<string, unknown>[] = [];
  const lifecycleCounts: { all: number; wiki: number; temp: number; event: number; blocked: number } = {
    all: 0, wiki: 0, temp: 0, event: 0, blocked: 0,
  };
  let changeNew = 0;
  let changeUpdated = 0;
  let undatedExcluded = 0;
  /**
   * 全库范围的两个最大值（不受时间窗影响）：侧栏「分类」红点的判据。
   * 与 `changeCounts` 分开累计 —— 后者在 `if (since)` 内，有窗口才有值。
   */
  let docsMaxCreatedAt = 0;
  let docsMaxUpdatedAt = 0;
  // 检索词归一一次：分类页 / 浏览页 / 事件弹窗必须用同一比较口径（分隔符、大小写、前导 `/`）
  const normalizedKeyword = normalizeSearchQuery(keyword);
  for (const [group, doc] of readAllGroupCaches(scope)) {
    // 记忆（REQ-20261224-004 · REQ-09）：记忆文档不进入分类页列表/计数/新增变更/红点
    if (isMemoryGroup(group)) continue;
    if (groupFilter && group !== groupFilter) continue;
    for (const rel of doc.hot_relations) {
      if (normalizedKeyword) {
        const searchable = { name: rel.text, group, ...(rel.sourcePath ? { path: rel.sourcePath } : {}) };
        if (matchDocQuery(searchable, normalizedKeyword) === null) continue;
      }
      const lifecycle = resolveLifecycle(rel);
      const visibility = resolveVisibility({ relation: rel, lookupEvent, lookupType }).mode;
      /*
       * 计数口径（2026-12-14 用户口径）：与「列表可见集合」一致 ——
       *   · 人工屏蔽（blockedAt）不进 all/wiki/temp/event，只计 `blocked`（「已屏蔽」tab）；
       *   · 「不可检索」（阶段或档位 hidden）只压检索 / 知识树，页面列表照常可见，
       *     故照常计入分类计数与列表（此前把两者都排除，导致列表与计数都看不到它们）。
       */
      if (rel.blockedAt !== undefined) lifecycleCounts.blocked += 1;
      else {
        lifecycleCounts.all += 1;
        lifecycleCounts[lifecycle.kind as 'wiki' | 'temp' | 'event'] += 1;
      }

      /*
       * 时间窗过滤。`rel` 已是 Relation，字段形状满足 FilterableDoc 所需的最小集
       * （name/group 必有，createdAt/updatedAt 可选），故直接传入而不另造对象——
       * 另造对象会诱使把判定逻辑也抄一份到这里，那就有了第二套口径。
       */
      const filterable = { name: rel.text, group, createdAt: rel.createdAt, updatedAt: rel.updatedAt };
      /*
       * ═══ 时间窗与「新增/变更」的两件事必须分开 ═══
       *
       * 旧实现把两件事混在一个 `if (since)` 里，先累加 counts 再判是否命中列表，结果：
       * `changeCounts` **只按 kind 计数、完全不看时间窗** —— 切 1h→7d 数字不动，
       * 且「新增 8」与列表 3 行对不上（8 是全部时间的新增，3 是窗口内的）。
       *
       * 现在的分工：
       * · `since` 存在 → 只负责**统计**：窗口内新增/变更各多少、多少篇无时间记录被排除；
       * · `change` 存在 → 只负责**过滤列表**（kind + 时间窗）。
       * 于是「只传 since 不传 change」= 只要计数字、列表不按时间收窄（其他分类页正是这样取计数），
       * 与「传了 change 才筛列表」这条语义自洽，也省掉一个只传计数的专用参数。
       */
      if (since) {
        const kind = changeKindOf(filterable);
        if (kind === undefined) {
          // 无 updatedAt 的老文档：不可能命中任何时间窗，单独计数供 UI 提示「已排除 N 篇」
          undatedExcluded += 1;
        } else {
          // ★ 必须在窗内才计入：这正是「数字不随时间档位变化」那个 bug 的修复点
          const t = kind === 'new' ? rel.createdAt : rel.updatedAt;
          if (typeof t === 'number' && t >= since.fromMs) {
            if (kind === 'new') changeNew += 1; else changeUpdated += 1;
          }
        }
      }
      /*
       * 全库最大值（**不受 since 约束**，故写在 if (since) 之外）：侧栏红点判据。
       *
       * ★ 必须复用 `changeKindOf` 的**互斥归属**，不能各看各的字段：
       *   一篇"刚创建、没再改"的文档 `createdAt == updatedAt`，若两个 max 各扫各的字段，
       *   它会同时把「新增」和「变更」顶上去 —— 侧栏于是两个都亮，但它其实只属于新增。
       *   走同一个 kind 判定，才能保证「红点亮的那个 tab」和「点进去能看到的文档」一致。
       */
      const docKind = changeKindOf(filterable);
      if (docKind === 'new') {
        const c = rel.createdAt;
        if (typeof c === 'number' && c > docsMaxCreatedAt) docsMaxCreatedAt = c;
      } else if (docKind === 'updated') {
        const u = rel.updatedAt;
        if (typeof u === 'number' && u > docsMaxUpdatedAt) docsMaxUpdatedAt = u;
      }
      // 列表过滤只在真的选了「新增/变更」时生效（`change` 缺省 = 不过滤，只出计数）
      if (change && !matchChange(filterable, change, since)) continue;
      /*
       * 分类过滤：同样**只影响列表**，不影响 `lifecycleCounts`（那是整库口径，tab 上的数字）。
       * 放在 `lifecycleCounts` 累加之后 —— 移上去会让被选中的分类数字变成"当前页有几篇"。
       */
      if (lifecycleFilter && lifecycle.kind !== lifecycleFilter) continue;

      /*
       * 可见性过滤（2026-12-14 用户口径）：
       *   · `visibilityFilter='blocked'` → 只留**显式屏蔽**（管理入口）；
       *   · 缺省 → 只排除人工屏蔽；「不可检索」文档照常出现在分类页列表
       *     （它们仍按浏览可见、按名可读，打开后阅读器提示档位）。
       * 放在 counts 累加之后：`lifecycleCounts` 是整库口径，不能因当前视图收窄。
       */
      if (visibilityFilter === 'blocked') {
        if (rel.blockedAt === undefined) continue;
      } else if (rel.blockedAt !== undefined) {
        continue;
      }

      items.push({
        /**
         * 条目所属物理库。**单库也带**：前端键统一为 `scope\0group\0name`，
         * 双形态同一套代码，不必为「是不是视图」写两条渲染分支。
         */
        scope,
        group,
        name: rel.text,
        lifecycle: lifecycle.kind,
        ...(rel.blockedAt !== undefined ? { blockedAt: rel.blockedAt } : {}),
        ...(rel.blockedReason ? { blockedReason: rel.blockedReason } : {}),
        ...(lifecycle.expiresAt !== undefined ? { expiresAt: lifecycle.expiresAt } : {}),
        ...(rel.ttlDays !== undefined ? { ttlDays: rel.ttlDays } : {}),
        ...(rel.eventId ? { eventId: rel.eventId } : {}),
        ...(lifecycle.inconsistent ? { lifecycleWarning: lifecycle.reason } : {}),
        visibility,
        imported: rel.isImported === true,
        lastUsedTime: rel.lastUsedTime ?? null,
        // 时间字段缺省不写键（老数据不臆造时间；前端据此显示「—」并排除出时间筛选）
        ...(typeof rel.createdAt === 'number' ? { createdAt: rel.createdAt } : {}),
        ...(typeof rel.updatedAt === 'number' ? { updatedAt: rel.updatedAt } : {}),
        event: (() => {
          if (!rel.eventId) return null;
          const event = eventIndex.get(rel.eventId);
          if (!event) return { id: rel.eventId, shortId: null, title: '(事件已删除)', stageName: null };
          return {
            id: event.id,
            shortId: event.shortId,
            title: event.title,
            stageName: typeStageNames.get(`${event.typeId}\u0000${event.stageKey}`) ?? null,
            closed: event.closedAt !== null,
          };
        })(),
        remainDays: lifecycle.expiresAt !== undefined
          ? Math.max(0, Math.ceil((lifecycle.expiresAt - now) / 86_400_000))
          : null,
      });
    }
  }

  if (since || change) sortItemsByDocTime(items, change);

  return {
    total: items.length,
    items,
    lifecycleCounts,
    ...(since ? { changeCounts: { new: changeNew, updated: changeUpdated } } : {}),
    ...(since ? { undatedExcluded } : {}),
    docsMaxCreatedAt,
    docsMaxUpdatedAt,
  };
}

/** 入参兼容：`ttl_days` 与 `ttlDays` 都收（前端用 camel，脚本/MCP 风格用 snake） */

/** 读 body 字段是否显式存在（含 null）—— pick() 用 ?? 会把 null 吞成 undefined */
function hasBodyKey(body: Record<string, unknown>, camel: string, snake: string): boolean {
  return Object.prototype.hasOwnProperty.call(body, camel) || Object.prototype.hasOwnProperty.call(body, snake);
}

/**
 * 自动归档天数入参解析（create / patch 共用）：未传→省略；null→关闭；其余原样交给
 * `normalizeArchiveAfterDays` 校验（非法类型由它抛 `ARCHIVE_DAYS_INVALID`）。
 * 用 `unknown` 而不是 `number | null`：边界故意把原始值交给 service 的统一校验，不在 HTTP 层做第二份规则。
 */
function archiveDaysArg(b: Record<string, unknown>): { archiveAfterDays?: unknown } {
  if (!hasBodyKey(b, 'archiveAfterDays', 'archive_after_days')) return {};
  // 不能走 pick()：它用 ?? 合并，显式传 null（关闭）会被吞成 undefined
  const raw = Object.prototype.hasOwnProperty.call(b, 'archiveAfterDays') ? b.archiveAfterDays : b.archive_after_days;
  return { archiveAfterDays: raw };
}

function pick<T>(body: Record<string, unknown>, camel: string, snake: string): T | undefined {
  return (body[camel] ?? body[snake]) as T | undefined;
}

function str(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function num(value: unknown): number | undefined {
  const n = typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : NaN;
  return Number.isFinite(n) ? n : undefined;
}

/**
 * 一批事件里最近一次改动的时间戳；空集合返回 `0`（语义是「从来没有过事件动态」）。
 *
 * 供 `/api/governance/counts` 的 `eventsMaxUpdatedAt` 用：侧栏「事件」红点拿它和
 * 前端已读水位比较。**视图必须取 max 而不是 sum** —— 「有没有新动态」是聚合问题，
 * 求和得到的数无法与任何时间点比较。
 */
/** 事件三桶计数（单库与视图分支共用，避免两处手写漂移）：归档与关闭/未收口互斥 */
function countEventBuckets(events: ReadonlyArray<{ closedAt: number | null | undefined; archivedAt?: number | null }>): {
  eventsOpen: number;
  eventsClosed: number;
  eventsArchived: number;
} {
  let open = 0;
  let closed = 0;
  let archived = 0;
  for (const e of events) {
    const isArchived = e.archivedAt !== null && e.archivedAt !== undefined;
    const isClosed = e.closedAt !== null && e.closedAt !== undefined;
    if (isArchived) archived += 1;
    else if (isClosed) closed += 1;
    else open += 1;
  }
  return { eventsOpen: open, eventsClosed: closed, eventsArchived: archived };
}

function maxUpdatedAt(events: ReadonlyArray<{ updatedAt: number }>): number {
  let max = 0;
  for (const e of events) if (e.updatedAt > max) max = e.updatedAt;
  return max;
}

/**
 * 一个库的「文档数 + 最近新增 / 最近变更时间戳」，**单次遍历**。
 *
 * 供侧栏「分类」红点用（`/api/governance/counts`）。抽成函数而不是在调用处再写一遍
 * 遍历，是因为三件事必须同口径：`docs` 是计数、两个 max 是未读判据，任何一处
 * 用另一套 kind 判定都会出现「红点亮了但点进去找不到那篇」。
 *
 * ★ 归属复用 `changeKindOf`（新增 = 刚创建未再改；变更 = 创建后改过 ≥60s），
 *   两个 max **互斥**，一篇文档只会顶其中一个。
 * ★ `max` 不受时间窗影响：「有没有新东西」是是非判断，不该随用户选的 1h/7d 变化。
 * ★ 老数据（两个时间字段都缺）既不计入 max，也仍计入 `docs`（它确实是库里的文档）。
 */
export function summarizeDocsTime(scope: string): {
  docs: number;
  maxCreatedAt: number;
  maxUpdatedAt: number;
} {
  let docs = 0;
  let maxCreatedAt = 0;
  let maxUpdatedAt = 0;
  for (const [group, cache] of readAllGroupCaches(scope)) {
    // 记忆不进入分类页计数与红点（REQ-20261224-004）
    if (isMemoryGroup(group)) continue;
    for (const rel of cache.hot_relations) {
      docs += 1;
      const kind = changeKindOf({ name: rel.text, group, createdAt: rel.createdAt, updatedAt: rel.updatedAt });
      if (kind === 'new') {
        if (typeof rel.createdAt === 'number' && rel.createdAt > maxCreatedAt) maxCreatedAt = rel.createdAt;
      } else if (kind === 'updated') {
        if (typeof rel.updatedAt === 'number' && rel.updatedAt > maxUpdatedAt) maxUpdatedAt = rel.updatedAt;
      }
    }
  }
  return { docs, maxCreatedAt, maxUpdatedAt };
}

// ─── 参考文档上传（REQ-20261118-001）────────────────────

/** 单次上传文件数上限（需求 D5：选择即限制，不截断） */
const EVENT_REF_UPLOAD_MAX_FILES = 10;

/**
 * 缺省落点 Group：`事件参考/{短号}-{标题}`（需求 D1）。
 *
 * 为什么不能沿用导入的缺省（`__root__`）：参考文档行会显示 group 名，沉到「根」
 * 既看不出这批文档哪来，也会与根目录散落文件混在一起（截图中已有一条落在 `__root__`）。
 * 标题里的分隔符与控制字符必须剔掉，否则拼出来的 group 本身不合法。
 */
function defaultEventRefGroup(event: { shortId: number; title: string }): string {
  const title = event.title
    .replace(/[\\/\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 40);
  return title ? `事件参考/${event.shortId}-${title}` : `事件参考/${event.shortId}`;
}

/** 上传请求体：限长读取 + 解析失败转成可判别的治理错误 */
async function readEventRefUploadBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  try {
    const raw = await readApiJsonBody(req, MAX_API_BODY);
    return raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  } catch (err) {
    throw new GovernanceError(
      'REF_UPLOAD_BAD_REQUEST',
      `请求体无法解析（应为 JSON，且不超过 ${Math.round(MAX_API_BODY / 1024 / 1024)}MB）：${(err as Error).message}`,
    );
  }
}

/**
 * `POST /governance/events/:id/refs/upload` —— 上传文件并挂为该事件的参考文档。
 *
 * ★ 顺序是硬约束：**全部校验通过之前一个字节都不落盘** → 起导入 job → job 结束后建引用。
 *   先导入后校验会留下「文档已入库、却没进参考文档」的孤儿文档，用户无从发现（护栏 #1）。
 *
 * ★ 导入内核用 `await import()` 懒加载：`mcp-http-api.ts` 静态 import 本模块，
 *   这里再静态回引就成环（护栏 #2）。请求期动态 import 命中 ESM 缓存，后续零成本。
 */
async function uploadEventRefDocs(args: {
  res: ServerResponse;
  scope: string;
  eventRef: string;
  body: Record<string, unknown>;
  authScopes: string[] | null;
}): Promise<true> {
  const { res, scope, eventRef, body, authScopes } = args;

  /*
   * 只读门禁前置：上传入口会先建暂存目录 + 起导入 job，若等到后台 addRefs 才抛
   * SCOPE_READONLY，文件已落库却没人认领（与「先校验后落盘」硬约束同口径）。
   */
  assertOperationWritable(scope, 'event-update');

  const allEvents = readAllEvents(scope);
  const event = findEventIn(allEvents, eventRef);
  if (!event) {
    throw new GovernanceError('EVENT_NOT_FOUND', `事件「${eventRef}」不存在`, {
      available: allEvents.filter((e) => !isEventClosed(e)).slice(0, 5)
        .map((e) => ({ id: e.id, shortId: e.shortId, title: e.title })),
    });
  }
  /*
   * ★ 已收口事件不允许再上传参考文档（2026-12-08 用户拍板）。
   *
   * **必须在这里拦**（收流与起导入 job 之前）：本函数的硬约束是"全部校验通过之前
   * 一个字节都不落盘"。若留给下游 `addRefs` 抛，文件早已导入成库内文档、却没进
   * 参考文档 —— 用户看到「上传失败」，库里却多出几篇无人认领的孤儿。
   */
  if (isEventClosed(event)) {
    throw new GovernanceError(
      'EVENT_CLOSED',
      `事件「#${event.shortId} ${event.title}」已收口，不能再上传参考文档；如需继续请先「重新打开」`,
      { closedAt: event.closedAt },
    );
  }

  const rawFiles = Array.isArray(body.files) ? body.files : [];
  const files = rawFiles.map((f) => (f && typeof f === 'object' ? (f as { name?: string; content?: string }) : {}));
  if (files.length === 0) {
    throw new GovernanceError('REF_UPLOAD_NO_FILE', '请至少选择一个文件（body: { files: [{ name, content }] }）');
  }
  if (files.length > EVENT_REF_UPLOAD_MAX_FILES) {
    throw new GovernanceError(
      'REF_UPLOAD_TOO_MANY',
      `单次最多 ${EVENT_REF_UPLOAD_MAX_FILES} 个文件（本次 ${files.length} 个），请分批上传`,
      { limit: EVENT_REF_UPLOAD_MAX_FILES, received: files.length },
    );
  }

  const requestedGroup = str(body.group);
  if (requestedGroup !== undefined && !isUserAssignableGroup(requestedGroup)) {
    throw new GovernanceError(
      'REF_UPLOAD_GROUP_INVALID',
      `落点 Group「${requestedGroup}」非法：不能是绝对路径、不能含「..」、不能是保留根键`,
      { group: requestedGroup },
    );
  }
  const group = requestedGroup ?? defaultEventRefGroup(event);

  /**
   * 上传后的可见性（REQ-20261207-001）。
   *
   * 只有「上传文件」入口能给三选一 —— 这些文档是本事件产出的；「＋添加」引用的是
   * 库里已有文档，改它等于改别人的库（A13 红线）。
   *
   * 校验必须在**收流之前**：非法值若放行到导入内核，文件已经落库才发现参数错，
   * 就留下一篇无人认领的孤儿。
   */
  const visibilityRaw = str(body.visibility);
  if (visibilityRaw !== undefined && !['stage', 'searchable', 'hidden'].includes(visibilityRaw)) {
    throw new GovernanceError(
      'REF_UPLOAD_BAD_VISIBILITY',
      `visibility 只能是 stage（跟随阶段）/ searchable（可检索）/ hidden（不可检索），收到「${visibilityRaw}」`,
    );
  }
  const visibilityOverride: 'full' | 'hidden' | undefined = visibilityRaw === 'searchable'
    ? 'full'
    : visibilityRaw === 'hidden' ? 'hidden' : undefined;

  /**
   * 名额预检**必须在这里**（不是等 addRefs 抛）：`addRefs` 是整批校验全通过才写，
   * 那时文件早已入库 —— 用户会看到「上传失败」，库里却多出几篇没挂上事件的文档。
   */
  const existing = readRefs(scope, event.id);
  if (existing.length + files.length > REF_LIMIT) {
    throw new GovernanceError(
      'REF_LIMIT_EXCEEDED',
      `参考文档最多 ${REF_LIMIT} 篇（当前 ${existing.length} 篇，本次 ${files.length} 篇），请先清理或减少数量`,
      { limit: REF_LIMIT, current: existing.length, requested: files.length },
    );
  }

  const requestConfig = loadConfig();
  const importConfig = getScopeImportConfig(requestConfig, scope);
  const policy: UploadFilePolicy = {
    extensions: resolveImportExtensions(requestConfig, scope),
    assetExtensions: [...ASSET_EXTENSIONS],
    assetsEnabled: importConfig?.assets !== false,
    maxFileSizeBytes: importConfig?.maxFileSize ?? DEFAULT_MAX_FILE_SIZE_BYTES,
    maxAssetSizeBytes: importConfig?.maxAssetSize ?? DEFAULT_MAX_ASSET_SIZE,
    // 需求：不能上传目录 —— 名字里带 `/` 或 `\` 一律拒（前端只给文件选择器，接口得自己守住）
    allowSubdirs: false,
  };

  const seen = new Set<string>();
  const accepted: { name: string; buf: Buffer }[] = [];
  const rejected: { name: string; error: string }[] = [];
  for (const f of files) {
    try {
      const v = validateUploadFile({ name: f.name, content: f.content }, policy, seen);
      seen.add(v.name);
      // 图片附件不是可引用文档：传了也会在列表里查无此文，不如当场拒
      if (v.isAsset) throw new Error('参考文档只接受文档文件，图片等附件请走「知识写入 → 上传导入」');
      accepted.push({ name: v.name, buf: v.buf });
    } catch (err) {
      rejected.push({ name: f.name ?? '(未命名)', error: (err as Error).message });
    }
  }
  if (accepted.length === 0) {
    throw new GovernanceError('REF_UPLOAD_INVALID_FILE', '所有文件都未通过校验', { files: rejected });
  }

  const {
    getUploadsRoot, bindUploadScope, writeUploadSession, createJob, runImportJob,
  } = await import('./mcp-http-api.js');

  /**
   * 暂存目录复用 `~/.ki/import-uploads/<uploadId>`（与网页上传同根、同命名）：
   * 导入结束后它会被登记为 group 的 `source.dir`（后续编辑/同步仍要读原文），
   * 因此**不能在导入完成后删掉**；TTL 清理见到会话里的 `jobId` 会跳过，与既有上传一致。
   */
  const uploadId = crypto.randomUUID();
  const dir = path.join(getUploadsRoot(), uploadId);
  fs.mkdirSync(dir, { recursive: true });
  if (!bindUploadScope(dir, scope)) {
    fs.rmSync(dir, { recursive: true, force: true });
    throw new GovernanceError('REF_UPLOAD_INVALID_FILE', '上传暂存目录与当前 scope 不匹配');
  }
  for (const f of accepted) fs.writeFileSync(path.join(dir, f.name), f.buf);

  const job = createJob(scope, 'import', requestConfig, {
    operator: { type: 'user', label: `事件 #${event.shortId} 参考文档上传` },
  });
  writeUploadSession(dir, { scope, updatedAt: Date.now(), state: 'importing', jobId: job.id });

  const bindEventId = event.id;
  const expected = accepted.length;
  const targets = accepted.map((f) => ({
    name: f.name,
    group: deriveGroupPath(group, f.name),
    relation: relationOfPath(f.name),
  }));

  /**
   * 后台串行：导入 → 建引用 → 写 `job.refsBinding`。
   * `runImportJob` 自己吞异常并落 job 终态（done / failed / cancelled），故这里只需看 `job.state`。
   */
  void (async () => {
    try {
      await runImportJob(job, {
        scope,
        sourceDir: dir,
        group,
        // D4：同名默认不覆盖；被 skip 的文档若已在库中，仍然是可引用的目标（下方按库内实际存在判）
        conflictMode: 'skip',
        // ★ 镜像原则的**显式例外**（REQ-20261204-001 · S-02）：事件页上传是「补证据」，
        //   文档来自用户已有的文件；配了 wikiSync 的 scope 下该文件往往已在 wiki 里，
        //   再写一遍会造成自我复制（同类问题见事件 #125）。
        //   它不是「KB 新增」，而是对已有文件的引用 —— 故不适用镜像原则。
        wikiWriteback: false,
        /*
         * ★ 2026-12-08 补齐（REQ-20261207-001）：原先漏传本参数，导致上传的参考文档
         *   被当成**数据源文档**（`isImported: true`），连带三个后果：
         *   ① `lifecycle` / `visibilityOverride` 整段不生效（导入内核按
         *      `isDatasourceDocument === false` 才认这些参数）；
         *   ② 数据源文档拒绝改分类与可见性（Q6）→ 上传入口永远无法指定可见性；
         *   ③ 删除事件时走「数据源文档不搬回收站」的例外，本事件上传的文档永远清不掉。
         *   语义上它本来就不是数据源（没有持续同步源），与 `/open/v1/import/upload` 同口径。
         */
        isDatasourceDocument: false,
        ...(visibilityOverride !== undefined ? { visibilityOverride } : {}),
      }, requestConfig);
    } catch (err) {
      // runImportJob 内部已落 job 终态；这里兜住"连终态都没落下"的极端情况
      job.state = 'failed';
      job.error = (err as Error).message;
    }

    const addedSkipped: string[] = [];
    const failed: { name: string; error: string }[] = rejected.map((r) => ({ name: r.name, error: r.error }));
    /**
     * 同名未覆盖的清单（`conflictMode: 'skip'`）：这些文档保持库中旧内容，
     * 引用指向的是旧版本 —— 不告诉用户，就会变成「传了新版却没生效」的悬案。
     */
    const skippedConflicts = (() => {
      const conflicts = (job.result as { conflicts?: Array<{ relation?: string; action?: string; skipReason?: string }> } | undefined)?.conflicts;
      if (!Array.isArray(conflicts)) return [] as string[];
      return [...new Set(
        conflicts
          .filter((c) => c.action === 'skip' && c.skipReason === 'same-name')
          .map((c) => c.relation ?? '')
          .filter(Boolean),
      )];
    })();
    let added = 0;
    try {
      // 现读一次分片：导入刚写完元数据，不读缓存对象（避免拿到上一步的快照）
      const caches = readAllGroupCaches(scope);
      for (const t of targets) {
        const inLib = caches.get(t.group)?.hot_relations.some((r) => r.text === t.relation) === true;
        if (!inLib) {
          failed.push({
            name: t.name,
            error: job.state === 'done' ? '导入未完成，文档未落库' : (job.error ?? '导入失败'),
          });
          continue;
        }
        try {
          // 逐篇加入：一篇被拒（已关联 / 被已收口事件锁定）不该连累其余文件
          const r = await addRefs(scope, bindEventId, {
            docs: [{ group: t.group, name: t.relation }],
            addedBy: 'manual',
            /* 本事件上传产生的引用：删除事件时这类文档才可随事件清理（已有文档只解引用） */
            createdByEvent: true,
            ...(authScopes ? { tokenScopes: authScopes } : {}),
          });
          added += r.added;
          addedSkipped.push(...r.skipped);
        } catch (err) {
          failed.push({ name: t.name, error: (err as Error).message });
        }
      }
    } catch (err) {
      failed.push({ name: '(全部)', error: `建立引用失败：${(err as Error).message}` });
    }
    job.refsBinding = { added, skipped: addedSkipped, skippedConflicts, failed, expected };
  })();

  return sendJson(res, 202, {
    ok: true,
    scope,
    eventId: event.id,
    shortId: event.shortId,
    group,
    jobId: job.id,
    uploadId,
    refs: { limit: REF_LIMIT, current: existing.length },
    accepted: targets.map((t) => ({ name: t.name, group: t.group, relation: t.relation })),
    rejected,
    /* 回显实际落库的可见性：前端据此确认「服务端是否认得这个参数」（旧 daemon 会缺这一段） */
    visibility: {
      requested: visibilityRaw ?? 'stage',
      applied: visibilityOverride ?? 'stage',
    },
    hint: rejected.length > 0
      ? `${accepted.length} 个文件已开始导入，${rejected.length} 个未通过校验（见 rejected）；导入完成后自动加入参考文档`
      : `${accepted.length} 个文件已开始导入，完成后自动加入参考文档`
        + (visibilityOverride === 'hidden' ? '；这批文档不可检索，删除事件时普通文档进回收站、数据源托管等受限文档转屏蔽黑名单' : ''),
  });
}

export async function handleGovernanceRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  ctx: GovernanceRouteContext,
): Promise<boolean> {
  const path = url.pathname.replace(/^\/api/, '').replace(/\/+$/, '') || '/';
  if (path !== '/governance' && !path.startsWith('/governance/')) return false;

  const segs = path.slice('/governance'.length).replace(/^\/+/, '').split('/').filter(Boolean);
  const method = (req.method ?? 'GET').toUpperCase();
  const q = url.searchParams;

  /** scope 鉴权：查询串与 body 都可能是来源，先按查询串判，body 场景在下面补判 */
  const assertScope = (scope: string): void => {
    // 会话身份（登录用户）的授权集合是 `['all']`（web-auth.ts），裸 includes 会把
    // 「视图成员库」等具体库全判成越权 → 远程部署下管理员写操作恒 403。
    // 统一走 isScopeAuthorized（识别 `all`，null 表示不限）。
    if (!isScopeAuthorized(ctx.authScopes, scope)) {
      throw new GovernanceError('FORBIDDEN_SCOPE', `无权访问 scope「${scope}」`, { scope });
    }
  };

  const scopeFromQuery = (): string => {
    const scope = str(q.get('scope')) ?? 'default';
    assertScope(scope);
    return scope;
  };

  /**
   * **只读**端点的 scope 解析：视图展开 + 全有或全无鉴权。
   *
   * 写端点必须继续用 {@link scopeFromQuery} / {@link scopeFromBody} 拿原始库名 ——
   * 视图名交给写锁里的 `assertNotScopeView` 去拒（`VIEW_NOT_WRITABLE`）。
   * 若在写侧也展开，视图下的「改分类」会静默落到第一个成员库。
   */
  const readTargets = (raw: string | undefined, rawScopes?: string | undefined) =>
    resolveGovernanceTargets(loadConfig(), raw, { authScopes: ctx.authScopes, scopesParam: rawScopes });

  const body = (): Promise<Record<string, unknown>> => readJsonBody(req);
  /**
   * body 里的 scope 优先，其次 URL 的 `?scope=`，最后才 default。
   *
   * 只认 body 是危险的：前端把 scope 放 query、body 只放业务字段时，
   * 写操作会**静默落到 default 库**（页面显示成功、数据却写错库）。
   */
  const scopeFromBody = (b: Record<string, unknown>): string => {
    const scope = str(b.scope) ?? str(q.get('scope')) ?? 'default';
    assertScope(scope);
    return scope;
  };

  try {
    // ─── 记忆锚点（事件 #28 · T02）───────────────────────
    if (segs[0] === 'anchors') {
      const handled = await handleAnchorRoutes(req, res, url, ctx);
      if (handled) return true;
      throw new GovernanceError('ANCHOR_NOT_FOUND', `未找到锚点接口：${method} ${url.pathname}`);
    }

    // ─── 分类 ───────────────────────────────────────────
    if (segs[0] === 'lifecycle') {
      if (segs[1] === 'list' && method === 'GET') {
        const scope = scopeFromQuery();
        const config = readGovernance(scope);
        return sendJson(res, 200, {
          ok: true,
          scope,
          group: str(q.get('group')) ?? null,
          kinds: [
            { kind: 'wiki', label: '长期保留', ttlOptions: [] },
            { kind: 'temp', label: '临时', ttlOptions: [7, 30, 90], min: 1, max: 365 },
            { kind: 'event', label: '事件', ttlOptions: [] },
          ],
          presets: [...BUILTIN_PRESETS, ...config.lifecyclePresets],
          groupDefaults: config.groupDefaults,
        });
      }

      if (segs[1] === 'apply' && method === 'POST') {
        const b = await body();
        const scope = scopeFromBody(b);
        const result = await changeLifecycle({
          scope,
          group: String(b.group ?? ''),
          name: String(b.name ?? b.relation ?? ''),
          lifecycle: str(b.lifecycle),
          ttlDays: num(pick(b, 'ttlDays', 'ttl_days')),
          eventId: str(pick(b, 'eventId', 'event')),
        });
        if (!result.ok) {
          return sendJson(res, httpStatusFor(result.code), {
            ok: false,
            code: result.code,
            // 契约字段是 `error`：直接透出内部 `message` 会让前端拿到 undefined
            error: result.message,
            ...(result.details ? { details: result.details } : {}),
          });
        }
        if (result.summary.pending?.length) void scheduleConsume(scope);
        return sendJson(res, 200, { ok: true, scope, ...result.summary });
      }

      if (segs[1] === 'batch-apply' && method === 'POST') {
        const b = await body();
        const scope = scopeFromBody(b);
        const items = Array.isArray(b.items) ? (b.items as Record<string, unknown>[]) : [];
        const succeeded: unknown[] = [];
        const failed: unknown[] = [];
        // 批量里只要有一条产生了待补索引，循环结束后统一触发一次补齐
        // （单条 apply 是逐次触发；批量若漏了这句，改完分类的 pending 要等 daemon 重启才执行）
        let pendingAny = false;
        for (const item of items) {
          const result = await changeLifecycle({
            scope,
            group: String(item.group ?? ''),
            name: String(item.name ?? ''),
            lifecycle: str(item.lifecycle),
            ttlDays: num(pick(item, 'ttlDays', 'ttl_days')),
            eventId: str(pick(item, 'eventId', 'event')),
          }).catch((err: unknown) => ({ ok: false as const, code: (err as GovernanceError).code ?? 'UNKNOWN', message: (err as Error).message }));
          if (result.ok) {
            succeeded.push({ group: item.group, name: item.name, ...result.summary });
            if (result.summary.pending?.length) pendingAny = true;
          } else {
            failed.push({ group: item.group, name: item.name, code: result.code, error: result.message });
          }
        }
        if (pendingAny) void scheduleConsume(scope);
        return sendJson(res, 200, { ok: true, scope, succeeded: succeeded.length, failed, results: succeeded });
      }

      if (segs[1] === 'presets') {
        if (method === 'GET') {
          const scope = scopeFromQuery();
          const config = readGovernance(scope);
          return sendJson(res, 200, { ok: true, scope, presets: config.lifecyclePresets });
        }
        if (method === 'POST') {
          const b = await body();
          /**
           * scope 必须取**请求体**：页面把 scope 放 body 里，此前这里读 query
           * → 非 default 库新建的分类会静默写进 default 的 governance.json。
           */
          const scope = scopeFromBody(b);
          /*
           * 视图门禁：`writeGovernance` 走 `writeJson → walWrite`，后者会 `mkdirSync`，
           * 不拦就会在 `dataDir/<视图名>/` 建出幽灵库（视图本不落盘）。
           * 该端点不经 `withScopeWriteLock`，所以必须自己调。
           */
          assertNotScopeView(scope, 'governance-preset');
          const config = readGovernance(scope);
          // 档位只允许 wiki / temp：event 预设无法表达"绑哪个事件"，落盘即契约外数据
          const kindCheck = validatePresetKind(str(b.kind) ?? 'temp');
          if (!kindCheck.ok) {
            return sendJson(res, 400, { ok: false, code: 'PRESET_KIND_INVALID', error: kindCheck.message });
          }
          const preset: LifecyclePreset = {
            id: str(b.id) ?? `preset_${Date.now().toString(36)}`,
            name: String(b.name ?? '').trim(),
            kind: kindCheck.kind,
            ...(num(pick(b, 'ttlDays', 'ttl_days')) !== undefined ? { ttlDays: num(pick(b, 'ttlDays', 'ttl_days')) } : {}),
          };
          if (!preset.name) return sendJson(res, 400, { ok: false, code: 'PRESET_NAME_REQUIRED', error: '预设名不能为空' });
          const next: GovernanceConfig = {
            ...config,
            lifecyclePresets: [...config.lifecyclePresets.filter((p) => p.id !== preset.id), preset],
            updatedAt: new Date().toISOString(),
          };
          writeGovernance(scope, next);
          return sendJson(res, 200, { ok: true, scope, preset });
        }
        if (method === 'DELETE') {
          const scope = scopeFromQuery();
          // 同 POST：该端点不经写锁，视图名会直接落到 writeGovernance
          assertNotScopeView(scope, 'governance-preset');
          const config = readGovernance(scope);
          const id = str(segs[2]);
          const next: GovernanceConfig = {
            ...config,
            lifecyclePresets: config.lifecyclePresets.filter((p) => p.id !== id),
            updatedAt: new Date().toISOString(),
          };
          writeGovernance(scope, next);
          return sendJson(res, 200, { ok: true, scope, removed: id ?? null });
        }
      }
    }

    // ─── 事件类型 ───────────────────────────────────────
    if (segs[0] === 'event-types') {
      if (method === 'GET' && !segs[1]) {
        const targets = readTargets(str(q.get('scope')), str(q.get('scopes')));
        if (isAggregateTargets(targets)) {
          const buckets: Array<{ scope: string; total?: number; error?: string }> = [];
          const types: Array<Record<string, unknown>> = [];
          for (const member of targets.members) {
            try {
              const list = listTypes(member);
              buckets.push({ scope: member, total: list.length });
              /*
               * `et_1/et_2/et_3` 每个库都有（内置类型 id 固定）—— 裸 id 合并必撞车，
               * 故补 `typeKey = scope:typeId`；前端下拉与筛选都用它。
               */
              for (const t of list) {
                types.push({
                  ...t,
                  archiveAfterDays: t.archiveAfterDays ?? null,
                  scope: member,
                  typeKey: `${member}:${t.id}`,
                });
              }
            } catch (err) {
              buckets.push({ scope: member, error: (err as Error).message });
            }
          }
          return sendJson(res, 200, {
            ok: true,
            scope: targets.requested,
            ...(targets.view ? { view: targets.view } : {}),
            ...(targets.multi ? { multi: true } : {}),
            members: targets.members,
            types,
            buckets,
            ...(targets.skipped.length > 0 ? { skipped: targets.skipped } : {}),
            ...(targets.truncated ? { truncated: true } : {}),
          });
        }
        // 契约形状恒有 archiveAfterDays：正常由 listTypes 回填（默认开启），这里兜底 null 防旧记录缺键
        return sendJson(res, 200, {
          ok: true,
          scope: targets.requested,
          types: listTypes(targets.members[0]).map((t) => ({ ...t, archiveAfterDays: t.archiveAfterDays ?? null })),
        });
      }
      if (method === 'POST' && !segs[1]) {
        const b = await body();
        const scope = scopeFromBody(b);
        const type = await createType(scope, {
          name: String(b.name ?? ''),
          // hasOwnProperty 而非 str()：空串是合法输入（= 未描述），不能被当成「没传」
          ...(Object.prototype.hasOwnProperty.call(b, 'description') ? { description: b.description as string | null } : {}),
          ...(Array.isArray(b.stages) ? { stages: b.stages as Array<{ name: string; visibility: 'full' | 'fts-only' | 'hidden'; disabled?: boolean }> } : {}),
          ...(str(b.terminalAction) ? { terminalAction: str(b.terminalAction) as 'keep' | 'trash' } : {}),
          ...(pick(b, 'fallbackDays', 'fallback_days') !== undefined ? { fallbackDays: num(pick(b, 'fallbackDays', 'fallback_days')) ?? null } : {}),
          ...archiveDaysArg(b),
        });
        return sendJson(res, 201, { ok: true, scope, type });
      }
      if (segs[1] && method === 'PATCH') {
        const b = await body();
        const scope = scopeFromBody(b);
        const type = await updateType(scope, segs[1], {
          revision: num(b.revision) ?? -1,
          ...(str(b.name) ? { name: str(b.name)! } : {}),
          // 三态：未传=不改 / 传空串=清除 / 传值=写入（见 type-service.normalizeTypeDescription）
          ...(Object.prototype.hasOwnProperty.call(b, 'description') ? { description: b.description as string | null } : {}),
          ...(Array.isArray(b.stages) ? { stages: b.stages as Array<{ key?: string; name: string; visibility: 'full' | 'fts-only' | 'hidden'; disabled?: boolean }> } : {}),
          ...(str(b.terminalAction) ? { terminalAction: str(b.terminalAction) as 'keep' | 'trash' } : {}),
          ...(pick(b, 'fallbackDays', 'fallback_days') !== undefined ? { fallbackDays: num(pick(b, 'fallbackDays', 'fallback_days')) ?? null } : {}),
          ...archiveDaysArg(b),
        });
        return sendJson(res, 200, { ok: true, scope, type });
      }
      if (segs[1] && method === 'DELETE') {
        const scope = scopeFromQuery();
        await deleteType(scope, segs[1]);
        return sendJson(res, 200, { ok: true, scope, deleted: segs[1] });
      }
    }

    // ─── 事件 ───────────────────────────────────────────
    if (segs[0] === 'event-pack' && segs.length === 2) {
      if (method === 'GET' && segs[1] === 'export') {
        const scope = scopeFromQuery();
        assertNotScopeView(scope, 'event-export');
        const only = str(q.get('id'));
        let entries;
        try {
          entries = exportEventFiles(scope, only);
        } catch (err) {
          if (err instanceof EventPackError && err.code === 'EVENT_NOT_FOUND') {
            return sendJson(res, 404, { ok: false, code: err.code, error: err.message });
          }
          throw err;
        }
        // 先按未压缩条目总量快失败，避免超限包先整包序列化再判大小。
        if (entries.reduce((n, e) => n + e.content.length, 0) > MAX_ARCHIVE_BYTES) {
          return sendJson(res, 413, { ok: false, error: '事件包超过上限，请分事件导出' });
        }
        const zip = createMemoryZip(entries);
        if (zip.length > MAX_ARCHIVE_BYTES) return sendJson(res, 413, { ok: false, error: '事件包超过上限，请分事件导出' });
        res.writeHead(200, { 'Content-Type': 'application/zip', 'Content-Disposition': 'attachment; filename="events.zip"', 'Cache-Control': 'no-store' });
        res.end(zip);
        return true;
      }
      if (method === 'POST' && segs[1] === 'import') {
        let b: Record<string, unknown>;
        try {
          const raw = await readApiJsonBody(req, Math.ceil(MAX_ARCHIVE_BYTES * 4 / 3) + 256 * 1024);
          b = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
        } catch (err) {
          const tooLarge = /too large/i.test((err as Error).message ?? '');
          return sendJson(res, tooLarge ? 413 : 400, {
            ok: false,
            error: tooLarge
              ? `导入文件超过上限 ${(MAX_ARCHIVE_BYTES / 1024 / 1024).toFixed(0)} MB，请分事件导出`
              : '请求体无法解析（应为 JSON）',
          });
        }
        const scope = scopeFromBody(b);
        assertNotScopeView(scope, 'event-update');
        const fileName = typeof b.fileName === 'string' ? b.fileName.trim() : '';
        const contentBase64 = typeof b.contentBase64 === 'string' ? b.contentBase64 : '';
        if (!fileName || !contentBase64) {
          return sendJson(res, 400, { ok: false, error: '缺少导入文件（需要 fileName 与 contentBase64）' });
        }
        let pack;
        let parseErrors: Array<{ path: string; error: string }> = [];
        try {
          const compact = contentBase64.replace(/\s+/g, '');
          if (compact.length === 0 || compact.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(compact)) {
            throw Error('导入文件内容不是合法 base64');
          }
          const bytes = Buffer.from(compact, 'base64');
          if (bytes.length === 0) throw Error('导入文件为空');
          if (bytes.length > MAX_ARCHIVE_BYTES) throw Error('事件包超过上限');
          const entries = fileName.endsWith('.json') ? [{ path: EVENT_MARKER, bytes }] : unpackMemoryArchive(fileName, bytes);
          const parsed = parseEventPackage(entries);
          pack = parsed.pack;
          parseErrors = parsed.errors;
        } catch (err) {
          return sendJson(res, 400, { ok: false, error: '事件包无效：' + (err as Error).message });
        }
        const choices = b.choices && typeof b.choices === 'object' ? b.choices as Record<string, string> : {};
        const result = await withScopeWriteLock(scope, 'event-update', () => importEvents(scope, pack, choices));
        if (parseErrors.length) result.errors.unshift(...parseErrors);
        return sendJson(res, 200, { ok: true, ...result });
      }
    }
    if (segs[0] === 'events') {
      if (method === 'GET' && !segs[1]) {
        const targets = readTargets(str(q.get('scope')), str(q.get('scopes')));
        const statusRaw = str(q.get('status')) ?? 'open';
        if (!(EVENT_STATUSES as readonly string[]).includes(statusRaw)) {
          throw new GovernanceError(
            'EVENT_STATUS_INVALID',
            `status 只能是 ${EVENT_STATUSES.join(' / ')}，收到「${statusRaw}」`,
            { received: statusRaw, allowed: [...EVENT_STATUSES] },
          );
        }
        const status = statusRaw as EventStatusFilter;
        const limit = num(q.get('limit')) ?? 20;
        const offset = num(q.get('offset')) ?? 0;
        const docsPreviewLimit = num(q.get('docsPreviewLimit')) ?? 3;
        const keyword = str(q.get('q'));
        /*
         * 置顶免疫开关（2026-11-19）：只在显式传 `includePinned=1` 时生效。
         * 默认关 —— MCP / 脚本走同一函数，它们要的是精确集合，不能被列表偏好污染。
         */
        const includePinned = q.get('includePinned') === '1' || q.get('includePinned') === 'true';
        /**
         * 类型筛选：视图下是 `<scope>:<typeId>` —— `et_1/et_2/et_3` 每个库都有，
         * 裸 id 会同时命中最外层的多库。不带冒号时按裸 id 对每库生效（兼容旧调用）。
         */
        const typeRaw = str(q.get('type'));
        const typeSep = typeRaw ? typeRaw.indexOf(':') : -1;
        const typeScope = typeRaw && typeSep > 0 ? typeRaw.slice(0, typeSep) : null;
        const typeId = typeRaw ? (typeSep > 0 ? typeRaw.slice(typeSep + 1) : typeRaw) : null;
        /** 显式多库的跨库类型筛选：按类型名在各成员库内取同名 typeId */
        const typeName = str(q.get('typeName'));

        // 形状组装已抽到 events/event-view.ts（返回类型绑契约 DTO），这里不再本地拼

        if (targets.multi) {
          const buckets: Array<{ scope: string; total?: number; error?: string }> = [];
          const merged: Array<{ scope: string; item: ReturnType<typeof listEvents>['items'][number] }> = [];
          let total = 0;
          let hasMore = false;
          for (const member of targets.members) {
            try {
              let memberTypeId = typeId;
              if (typeName) {
                const matched = listTypes(member).find((t) => t.name === typeName);
                // 找不到同名类型时传一个必然不命中的 id：普通事件全部过滤，置顶仍按免疫语义保留
                memberTypeId = matched ? matched.id : '__none__';
              }
              const r = listEvents(member, {
                status,
                ...(memberTypeId ? { typeId: memberTypeId } : {}),
                ...(keyword ? { q: keyword } : {}),
                limit,
                offset: 0,
                docsPreviewLimit,
                includePinned,
              });
              buckets.push({ scope: member, total: r.total });
              total += r.total;
              if (r.total > r.items.length) hasMore = true;
              for (const item of r.items) merged.push({ scope: member, item });
            } catch (err) {
              // 单成员失败只污染自己的桶：一个库坏掉不该让整个事件页变空
              buckets.push({ scope: member, error: (err as Error).message });
            }
          }
          /*
           * 显式多库：**不做全局排序 / 全局截断** —— 页面按库分组展示，
           * 每库各取前 limit 条；否则热点库会把其他库挤出前 limit。
           * 顺序保持 targets.members（前端已把顶栏 scope 排首位）。
           */
          return sendJson(res, 200, {
            ok: true,
            scope: targets.requested,
            multi: true,
            members: targets.members,
            total,
            hasMore,
            events: merged.map(({ scope: member, item }) => toEventListView(item, member)),
            buckets,
            ...(targets.skipped.length > 0 ? { skipped: targets.skipped } : {}),
            ...(targets.truncated ? { truncated: true } : {}),
          });
        }

        if (targets.view) {
          const buckets: Array<{ scope: string; total?: number; error?: string }> = [];
          const merged: Array<{ scope: string; item: ReturnType<typeof listEvents>['items'][number] }> = [];
          let total = 0;
          /*
           * 类型筛选带库前缀时**只查那一个库**：否则其余库会带着「无类型筛选」的结果
           * 混进来，表现为「选了 A 库的类型，列表里却有 B 库的事件」。
           */
          const effectiveMembers = typeScope
            ? targets.members.filter((m) => m === typeScope)
            : targets.members;
          for (const member of effectiveMembers) {
            try {
              const r = listEvents(member, {
                status,
                ...(typeId ? { typeId } : {}),
                ...(keyword ? { q: keyword } : {}),
                limit,
                offset: 0,
                docsPreviewLimit,
                includePinned,
              });
              buckets.push({ scope: member, total: r.total });
              total += r.total;
              for (const item of r.items) merged.push({ scope: member, item });
            } catch (err) {
              // 单成员失败只污染自己的桶：一个库坏掉不该让整个事件页变空
              buckets.push({ scope: member, error: (err as Error).message });
            }
          }
          /*
           * 跨库重排：置顶区（pinnedAt 降序）在前、普通区按 updatedAt 降序 ——
           * 与单库 `listEvents` 同一套语义，否则合并后的顺序会与页面的
           * 「置顶分组 + 最近更新」两套排序打架。
           */
          merged.sort((a, b) => {
            const pa = a.item.event.pinnedAt ?? null;
            const pb = b.item.event.pinnedAt ?? null;
            if (pa !== null && pb !== null) return pb - pa;
            if (pa !== null) return -1;
            if (pb !== null) return 1;
            return b.item.event.updatedAt - a.item.event.updatedAt;
          });
          const page = merged.slice(offset, offset + limit);
          return sendJson(res, 200, {
            ok: true,
            scope: targets.requested,
            view: targets.view,
            members: targets.members,
            total,
            /*
             * 用**全量合计**判断，不用 merged.length：merged 只含各库前 `limit` 条，
             * 某库 total > limit 时会误报「没有更多」（47 条只加载 20 条却 hasMore=false）。
             */
            hasMore: offset + page.length < total,
            events: page.map(({ scope: member, item }) => toEventListView(item, member)),
            buckets,
            ...(targets.skipped.length > 0 ? { skipped: targets.skipped } : {}),
            ...(targets.truncated ? { truncated: true } : {}),
          });
        }

        const result = listEvents(targets.members[0], {
          status,
          ...(typeId ? { typeId } : {}),
          ...(keyword ? { q: keyword } : {}),
          limit,
          offset,
          docsPreviewLimit,
          includePinned,
        });
        return sendJson(res, 200, {
          ok: true,
          scope: targets.requested,
          total: result.total,
          hasMore: result.hasMore,
          events: result.items.map((item) => toEventListView(item, targets.members[0])),
        });
      }

      if (method === 'POST' && !segs[1]) {
        const b = await body();
        const scope = scopeFromBody(b);
        const outcome = await createEventWithBinding(scope, {
          title: String(b.title ?? ''),
          ...(typeof b.description === 'string' ? { description: b.description } : {}),
          ...(typeof b.expectedEffect === 'string' ? { expectedEffect: b.expectedEffect } : {}),
          typeId: String(b.typeId ?? b.type_id ?? ''),
          ...(str(pick(b, 'stageKey', 'stage_key')) ? { stageKey: str(pick(b, 'stageKey', 'stage_key'))! } : {}),
          ...(Array.isArray(b.docs) ? { docs: b.docs as Array<{ group: string; name: string }> } : {}),
          ...(Array.isArray(b.refs) ? { refs: b.refs as Array<{ group: string; name: string }> } : {}),
          by: 'user',
          // 创建后自动查找沿用本次请求的授权范围（页面可能是 local-admin 的 null）
          authScopes: ctx.authScopes,
        });
        // 索引补写是异步的：入队后立刻触发一次消费（失败由 attempts 保留重试）
        if (outcome.pending.length > 0) void scheduleConsume(scope);
        return sendJson(res, 201, {
          ok: true,
          scope,
          event: outcome.event,
          binding: outcome.binding,
          visibility: outcome.visibility,
          pending: outcome.pending,
          hint: buildBindingHint(outcome),
        });
      }

      /*
       * 正在跑分析的事件 id 清单（2026-11-19）：事件列表行上的「分析中」标记。
       * 只读进程内 activeRuns，无磁盘 I/O，可以秒级轮询。
       */
      if (method === 'GET' && segs[1] === 'running' && !segs[2]) {
        const targets = readTargets(str(q.get('scope')), str(q.get('scopes')));
        // 分析中的 id 是 `evt_…`（近似全局唯一），直接合并即可
        const ids = targets.members.flatMap((member) => listActiveAnalysisIds(member));
        /*
         * `finished`（2026-11-20）：最近结束的分析，供列表行显示「分析完成 / 分析失败」。
         * 与 `ids` 同源（进程内缓存，无磁盘 IO）—— 重启后为空，只是少一个提示，不会显示错状态。
         */
        const finished = targets.members.flatMap((member) => listFinishedAnalysis(member));
        /*
         * 追问的两类标记（2026-11-23）：与 `ids` / `finished` 同源（进程内 Map，无磁盘 IO）。
         * `asking` = 正在追问，`finishedAsks` = 刚结束（供「追问完成 / 追问失败」徽标）。
         */
        const asking = targets.members.flatMap((member) => listActiveAskIds(member));
        const finishedAsks = targets.members.flatMap((member) => listFinishedAsks(member));
        /*
         * AI 沉淀（2026-12-09）：活动态同样只读进程内 Map；终态从 `.sink.json` 预热，
         * 供列表行显示「沉淀中 / 已沉淀 / 沉淀失败」。自动开关关闭时无产物 → 天然为空。
         */
        const sinkIds = targets.members.flatMap((member) => listActiveSinkIds(member));
        const finishedSinks = targets.members.flatMap((member) => listFinishedSinks(member));
        /*
         * AI 查找（2026-12-10 · #140 G1）：新建事件自动触发后用户多半停在列表页，
         * 详情面板的「正在深度查找」看不到 —— 行上加「查找中」浮标补这一层。
         * 同源（进程内 Map，无磁盘 IO），重启后为空只少一个提示。
         */
        const findIds = targets.members.flatMap((member) => listActiveFindIds(member));
        return sendJson(res, 200, {
          ok: true,
          scope: targets.requested,
          ...(targets.view ? { view: targets.view } : {}),
          ...(targets.multi ? { multi: true } : {}),
          ids,
          finished,
          asking,
          finishedAsks,
          sinkIds,
          finishedSinks,
          findIds,
        });
      }

      /*
       * 批量操作（REQ-20261228-002）：必须排在 `const id = segs[1]` 单条路由之前，
       * 否则 `POST /events/batch` 会掉进 `POST /events/:id/...` 分支。
       */
      if (method === 'POST' && segs[1] === 'batch' && !segs[2]) {
        const b = await body();
        const actionRaw = str(b.action);
        if (!isEventBatchAction(actionRaw)) {
          throw new GovernanceError(
            'EVENT_BATCH_INVALID',
            `批量操作 action 只能是 ${EVENT_BATCH_ACTIONS.join(' / ')}，收到「${String(actionRaw ?? '')}」`,
            { allowed: [...EVENT_BATCH_ACTIONS] },
          );
        }
        const rawItems = Array.isArray(b.items) ? (b.items as unknown[]) : [];
        /* 先做形状校验：非对象项不要静默落成 {scope:'',id:''} 再报笼统错误 */
        for (const raw of rawItems) {
          if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
            throw new GovernanceError('EVENT_BATCH_INVALID', '批量操作 items 的每一项必须是对象 { scope, id }');
          }
        }
        const items: EventBatchItem[] = (rawItems as Array<Record<string, unknown>>).map((it) => {
          const planHash = str(it.planHash) ?? str(it.plan_hash);
          return {
            scope: String(it.scope ?? ''),
            id: String(it.id ?? ''),
            ...(planHash ? { planHash } : {}),
          };
        });
        /*
         * 每项必须显式带 scope（不回落 default）：`id` 支持 `#N` 且 shortId 按库独立分配，
         * 漏传 scope 的 `#N` 会命中 default 库里的同号事件 —— 对 delete 是不可逆的错库写。
         * 批量里强制 `evt_` id（`#N` 跨库有歧义，单条详情路由同样拒绝视图下的 #N）。
         */
        for (const it of items) {
          if (!it.scope.trim()) {
            throw new GovernanceError(
              'EVENT_BATCH_INVALID',
              '批量操作每项必须带 scope（事件所属库），不能省略回落 default',
              { id: it.id, hint: '每项传 { scope, id }，id 用 evt_… 事件 id' },
            );
          }
          if (!/^evt_/.test(it.id)) {
            throw new GovernanceError(
              'EVENT_BATCH_INVALID',
              `批量操作 id 必须使用事件 id（evt_…），收到「${it.id}」：#N 是各库独立编号，跨库有歧义`,
              { id: it.id, scope: it.scope },
            );
          }
          assertScope(it.scope);
        }
        const action = actionRaw;
        const wantsPreview = b.dryRun === true || b.dry_run === true;
        if (wantsPreview && action !== 'delete') {
          throw new GovernanceError(
            'EVENT_BATCH_INVALID',
            `dryRun 仅支持 action=delete，收到 action「${String(action)}」`,
            { action },
          );
        }
        if (action === 'delete' && wantsPreview) {
          const preview = await previewEventBatchDelete(items);
          return sendJson(res, 200, { ok: true, dryRun: true, ...preview });
        }
        const outcome = await runEventBatch(action, items, wantsPreview ? { dryRun: true } : undefined);
        /*
         * 批量删除后清掉进程内「已结束分析 / 追问」登记（与单条 DELETE 同口径）：
         * 事件删掉后列表行随之消失，不清会让侧栏红点永远算「有一份没看过的结论」。
         */
        if (action === 'delete') {
          for (const r of outcome.results) {
            if (!r.ok) continue;
            forgetFinishedAnalysis(r.scope, r.id);
            forgetFinishedAskForEvent(r.scope, r.id);
          }
        }
        return sendJson(res, 200, { ok: true, ...outcome });
      }

      const id = segs[1];
      if (id && method === 'GET' && !segs[2]) {
        const targets = readTargets(str(q.get('scope')), str(q.get('scopes')));
        let scope = targets.members[0];
        let found: { id: string } | null = null;
        if (isAggregateTargets(targets)) {
          /*
           * 视图下只接受 `evt_…`：`#N` 是各库独立的 shortId 计数（store.ts:81-84），
           * 跨库必然歧义 —— 猜库会把用户带到另一个库的另一个事件，属静默串数据。
           */
          if (!/^evt_/.test(id)) {
            // 路径段是 URL 编码的（`#1` → `%231`）：给人看的文案要解码，否则「%231」像乱码
            const shown = (() => { try { return decodeURIComponent(id); } catch { return id; } })();
            const aggLabel = targets.view ? '视图下' : '多库下';
            throw new GovernanceError(
              'EVENT_SCOPE_REQUIRED',
              `${aggLabel}打开事件详情请使用事件 id（evt_…）：「${shown}」是各库独立编号，跨库有歧义`,
              { ...(targets.view ? { view: targets.view } : { multi: true }), ref: shown },
            );
          }
          const hits: Array<{ scope: string; id: string }> = [];
          for (const member of targets.members) {
            const e = findEventIn(readAllEvents(member), id);
            if (e) hits.push({ scope: member, id: e.id });
          }
          if (hits.length === 0) {
            return sendJson(res, 404, { ok: false, code: 'EVENT_NOT_FOUND', error: `事件 ${id} 不存在` });
          }
          if (hits.length > 1) {
            // 同一 id 命中多个库 = 数据异常：明确拒绝，不静默取第一个
            throw new GovernanceError(
              'EVENT_SCOPE_REQUIRED',
              `事件 ${id} 在多个成员库中命中（${hits.map((h) => h.scope).join('、')}），请切到具体知识库查看`,
              { ...(targets.view ? { view: targets.view } : { multi: true }), scopes: hits.map((h) => h.scope) },
            );
          }
          scope = hits[0].scope;
          found = { id: hits[0].id };
        } else {
          // 404 判定保持不变（错误码/状态码不动），找到后再走共用读取
          const single = findEventIn(readAllEvents(scope), id);
          if (!single) return sendJson(res, 404, { ok: false, code: 'EVENT_NOT_FOUND', error: `事件 ${id} 不存在` });
          found = { id: single.id };
        }
        /**
         * 读取逻辑与 MCP `ki_event_get` 共用 `loadEventDetail`（单一真源）。
         * 展示仍按本接口的**旧 DTO**：`event` 保持原形、`analysis.draft` 保留 candidates/steps、
         * `logs` 保留 eventId —— 前端详情页依赖这些字段，不能换成 MCP 的裁剪版。
         *
         * 两个易错点：
         *   · `analysisActive` 必须传真实值：`ZOMBIE_TIMEOUT_MS` 只有 2 分钟，一次分析常跑几分钟，
         *     恒传 false 会让正在跑的分析被归一成 failed，详情页误报"分析已中断"；
         *   · 上面已查过一次事件，若两次之间被删，`loadEventDetail` 会抛 EVENT_NOT_FOUND ——
         *     这里兜回同一个 404，不退化成 500。
         */
        let detail: ReturnType<typeof loadEventDetail>;
        try {
          // includeRecords: true —— 只有 HTTP 详情透出提交记录 / Issue（REQ-20261215-003）；MCP ki_event_get 不传 → 不读盘
          detail = loadEventDetail(scope, found.id, {
            analysisActive: isAnalysisActive(scope, found.id),
            includeRecords: true,
            includeWorkspace: true,
          });
        } catch (err) {
          if (err instanceof GovernanceError && err.code === 'EVENT_NOT_FOUND') {
            return sendJson(res, 404, { ok: false, code: 'EVENT_NOT_FOUND', error: `事件 ${id} 不存在` });
          }
          throw err;
        }
        return sendJson(res, 200, {
          ok: true,
          /*
           * 视图下 `scope` 回填**事件所属库**而不是视图名：前端后续的 refs / analysis /
           * ask 请求都直接复用它，天然落到正确的库，不需要再判断"当前是不是视图"。
           */
          scope,
          ...(targets.view ? { view: targets.view, viewMembers: targets.members } : {}),
          ...(targets.multi ? { multi: true } : {}),
          event: detail.event,
          /*
           * 文档行的「最近更新」（2026-11-23）：详情页关联文档卡按行展示时间，
           * 数据取自 `Relation.updatedAt`（正文变更才刷新，元数据变更不刷）。
           * 老数据缺字段 → 不写键，前端据此不显示（不得兜底成 now）。
           *
           * 逐篇档位（REQ-20261207-001）：用户可对单篇指定「可检索 / 不可检索」，
           * 它与其他成员不同 —— 前端拿不到 override，必须由服务端给真值。
           */
          members: detail.members.map((m) => {
            const resolved = resolveVisibilityOfRelation(scope, m.relation);
            return {
              group: m.group,
              name: m.name,
              isImported: m.relation.isImported === true,
              visibility: resolved.mode,
              visibilitySource: resolved.source,
              ...(typeof m.relation.updatedAt === 'number' ? { updatedAt: m.relation.updatedAt } : {}),
              ...(typeof m.relation.createdAt === 'number' ? { createdAt: m.relation.createdAt } : {}),
            };
          }),
          logs: detail.logs,
          /*
           * 提交记录 / Issue 列表（REQ-20261215-003 · S-03）：始终返回两个键（空数组 / 空 origin）；
           * 可选字段归一为前端可直接渲染的固定形状（缺省 ''；rejectReason 仅 rejected 时写键）。
           */
          commits: {
            origin: detail.commits?.origin ?? '',
            branch: detail.commits?.branch ?? detail.commits?.commits?.[0]?.branch ?? '',
            items: (detail.commits?.commits ?? []).map((c) => ({
              id: c.id,
              branch: c.branch,
              ...(typeof c.hash === 'string' && c.hash ? { hash: c.hash } : {}),
              description: c.description,
              ...(typeof c.committedAt === 'number' ? { committedAt: c.committedAt } : {}),
              reportedAt: c.reportedAt,
            })),
          },
          issues: (detail.issues?.issues ?? []).map((it) => ({
            id: it.id,
            ...(it.file !== undefined ? { file: it.file } : {}),
            codeBlock: it.codeBlock ?? '',
            ...(it.codeLanguage !== undefined ? { codeLanguage: it.codeLanguage } : {}),
            description: it.description,
            ...(it.severity !== undefined ? { severity: it.severity } : {}),
            ...(typeof it.blocking === 'boolean' ? { blocking: it.blocking } : {}),
            consequence: it.consequence ?? '',
            fixSuggestion: it.fixSuggestion ?? '',
            status: it.status,
            ...(it.status === 'rejected' && it.rejectReason !== undefined ? { rejectReason: it.rejectReason } : {}),
            createdAt: it.createdAt,
            updatedAt: it.updatedAt,
          })),
          workspace: detail.workspace
            ? {
              path: detail.workspace.worktreePath,
              commitHash: detail.workspace.commitHash,
              commitTitle: detail.workspace.commitTitle,
            }
            : null,
          analysis: {
            draft: detail.analysis.draft,
            confirmed: detail.analysis.confirmed,
            /*
             * 是否还有可继续的断点（2026-11-20）：只 stat 一个文件，代价可忽略。
             * 前端据此把「重新分析」换成「继续分析」—— 不能靠 status 猜，断点可能已过期或被清理。
             */
            resumeAvailable: hasResume(scope, detail.event.id),
          },
        });
      }

      if (id && method === 'PATCH' && !segs[2]) {
        const b = await body();
        const scope = scopeFromBody(b);
        const event = await updateEvent(scope, id, {
          ...(typeof b.title === 'string' ? { title: b.title } : {}),
          ...(typeof b.description === 'string' ? { description: b.description } : {}),
          ...(typeof b.expectedEffect === 'string' ? { expectedEffect: b.expectedEffect } : {}),
          revision: num(b.revision) ?? -1,
        });
        return sendJson(res, 200, { ok: true, scope, event });
      }

      // ─── 事件源码分析（REQ-20261113-003 · S-03/S-04）───
      if (id && segs[2] === 'analyze' && method === 'POST' && !segs[3]) {
        const b = await body();
        const scope = scopeFromBody(b);
        const started = await startEventAnalysis(scope, id, {
          forceOverwrite: b.forceOverwrite === true,
          resume: b.resume === true,
          // 2026-11-25（批 3-C）：把本次请求的授权集交给只读工具，模型才能安全自选 scope。
          // 显式传（含 null = 本机不限权）才算开启；漏传 = 保持「只能查事件所在库」。
          authScopes: ctx.authScopes ?? null,
        });
        return sendJson(res, started.reused ? 200 : 202, {
          ok: true,
          scope,
          eventId: started.doc.eventId,
          reused: started.reused,
          analysis: { draft: started.doc.draft, confirmed: started.doc.confirmed },
        });
      }

      // ─── 手动停止分析（2026-11-16 用户要求弹窗里有「停止」）───
      // 幂等：没在跑也返回 200 + canceled:false（按钮可能被点两次，不该报错）。
      // 返回的 draft 可能仍是 running —— 后台任务收到 abort 后才落终态，前端继续轮询即可。
      if (id && segs[2] === 'analysis' && segs[3] === 'cancel' && method === 'POST' && !segs[4]) {
        const b = await body();
        const scope = scopeFromBody(b);
        const event = findEventIn(readAllEvents(scope), id);
        if (!event) return sendJson(res, 404, { ok: false, code: 'EVENT_NOT_FOUND', error: `事件 ${id} 不存在` });
        const canceled = cancelEventAnalysis(scope, event.id);
        const analysisDoc = readNormalizedAnalysisDoc(scope, event.id);
        return sendJson(res, 200, {
          ok: true,
          scope,
          eventId: event.id,
          canceled,
          analysis: { draft: analysisDoc.draft, confirmed: analysisDoc.confirmed },
        });
      }

      // ─── AI 沉淀（REQ-20261208-001 · S-01）───
      // 语义与「AI 分析」对齐：已有在跑/排队 → 200 reused；新建 → 202。
      if (id && segs[2] === 'sink' && !segs[3]) {
        if (method === 'POST') {
          const b = await body();
          const scope = scopeFromBody(b);
          const started = await startSinkRun(scope, id, {
            mode: 'manual',
            forceOverwrite: b.forceOverwrite === true,
            actor: 'user',
            ...(typeof b.extraPrompt === 'string' ? { extraPrompt: b.extraPrompt } : {}),
          });
          return sendJson(res, started.reused ? 200 : 202, {
            ok: true,
            scope,
            eventId: started.doc.eventId,
            reused: started.reused,
            sink: started.doc,
          });
        }
        if (method === 'GET') {
          const scope = scopeFromQuery();
          const event = findEventIn(readAllEvents(scope), id);
          if (!event) {
            return sendJson(res, 404, { ok: false, code: 'EVENT_NOT_FOUND', error: `事件 ${id} 不存在` });
          }
          // 首次访问顺手做启动恢复：僵尸 running / 残留 queued 在这里被治成 failed
          recoverSinkScope(scope);
          return sendJson(res, 200, {
            ok: true,
            scope,
            eventId: event.id,
            sink: getSinkDoc(scope, event.id),
          });
        }
      }

      /*
       * 确认删除（S-03）：token 由卡片带回，服务端重算比对；勾选项逐篇重校验。
       * 权限（knowledge.write / ops.write）在路由权限层（B8）统一判定；
       * 这里与其它治理写端点同口径，只校验 scope 授权。
       */
      if (id && segs[2] === 'sink' && segs[3] === 'deletions' && segs[4] === 'confirm' && method === 'POST' && !segs[5]) {
        const b = await body();
        const scope = scopeFromBody(b);
        const selectedRaw = Array.isArray(b.selected) ? b.selected as Array<Record<string, unknown>> : [];
        const res2 = await confirmSinkDispositions({
          scope,
          eventId: id,
          token: str(b.token) ?? '',
          selected: selectedRaw.map((item) => ({
            scope: str(item.scope) ?? scope,
            group: str(item.group) ?? '',
            name: str(item.name ?? item.relation) ?? '',
          })),
          by: 'user',
        });
        return sendJson(res, 200, {
          ok: true,
          scope,
          eventId: id,
          deleted: res2.report.deleted,
          failed: res2.report.failed,
          gone: res2.report.gone,
          remaining: res2.remaining,
        });
      }

      // 手动停止（幂等：没在跑返回 canceled:false，按钮点两次不该报错）
      if (id && segs[2] === 'sink' && segs[3] === 'cancel' && method === 'POST' && !segs[4]) {
        const b = await body();
        const scope = scopeFromBody(b);
        const canceled = await cancelSinkRun(scope, id);
        return sendJson(res, 200, { ok: true, scope, eventId: id, canceled });
      }

      /*
       * ─── AI 查找（2026-12-10 · 后台运行，生命周期对齐 AI 分析 / AI 沉淀）───
       *
       * 为什么不再用 `refs/search?stream=1` 作为主入口：那条链路的执行体绑在请求上，
       * 页面一卸载（切任意路由）客户端 abort → 服务端 `req close` 也 abort，一次
       * 25~35s 的深度查找直接白跑。新入口启动即返回 runId，进度与终态落 `.find.json`，
       * 前端轮询；切页 / 刷新 / 多标签都不再中断。
       *
       * `refs/search` 保留给旧前端与既有测试，行为不变。
       */
      if (id && segs[2] === 'find' && !segs[3]) {
        if (method === 'POST') {
          const b = await body();
          const scope = scopeFromBody(b);
          const kiCfg = loadConfig();
          /*
           * 检索范围与 `refs/search` 同一口径：起点恒为事件所在库，视图展开为成员库；
           * 前端不得传 targets（越权入口）。授权集用本次请求的 `ctx.authScopes`。
           */
          const { targets, skipped } = resolveFindTargets(scope, {
            tokenScopes: ctx.authScopes ?? [ALL_SCOPES],
            config: kiCfg,
          });
          const started = await startEventFind(scope, id, {
            targets,
            skippedTargets: skipped,
            authScopes: ctx.authScopes ?? null,
            deps: { kiConfig: kiCfg },
          });
          // 已有在跑 → 200 reused；新建 → 202（与 analyze / sink 同语义）
          return sendJson(res, started.reused ? 200 : 202, {
            ok: true,
            scope,
            eventId: started.eventId,
            reused: started.reused,
            find: started.view,
          });
        }
        if (method === 'GET') {
          const scope = scopeFromQuery();
          const event = mustFindEvent(scope, id);
          const view = getFindView(scope, event.id);
          /*
           * `meta=1`：事件页进页面只想知道「有没有在跑」，不需要整份候选与步骤。
           * 步骤里含工具响应（单条最多 2000 字），一次进事件就拉全量是纯浪费。
           */
          if (q.get('meta') === '1' && view) {
            const { result: _result, ...metaView } = view;
            void _result;
            return sendJson(res, 200, {
              ok: true,
              scope,
              eventId: event.id,
              find: { ...metaView, steps: [] },
            });
          }
          return sendJson(res, 200, {
            ok: true,
            scope,
            eventId: event.id,
            find: view,
          });
        }
      }

      // 手动停止查找（幂等：没在跑返回 canceled:false；终态由后台任务落盘）
      if (id && segs[2] === 'find' && segs[3] === 'cancel' && method === 'POST' && !segs[4]) {
        const b = await body();
        const scope = scopeFromBody(b);
        const event = mustFindEvent(scope, id);
        const canceled = cancelEventFind(scope, event.id);
        return sendJson(res, 200, {
          ok: true,
          scope,
          eventId: event.id,
          canceled,
          find: getFindView(scope, event.id),
        });
      }

      if (id && segs[2] === 'analysis') {
        /*
         * 追问（B2）：`/analysis/ask`
         * · POST 提问（knowledge.ask）；GET 读记录（knowledge.ask）；DELETE 清空（knowledge.write）
         * · 传了 runId 但与该事件当前草稿不符 → 409 REVISION_CONFLICT（避免"拿新结论回答老问题"）
         */
        /*
         * 追问流式通道（SSE）：`POST /analysis/ask/stream`
         * 与普通 POST 共用同一套闸门与落库，这里只把增量文本实时吐给前端。
         */
        if (method === 'POST' && segs[3] === 'ask' && segs[4] === 'stream' && !segs[5]) {
          const b = await body();
          const scope = scopeFromBody(b);
          const event = findEventIn(readAllEvents(scope), id);
          if (!event) return sendJson(res, 404, { ok: false, code: 'EVENT_NOT_FOUND', error: `事件 ${id} 不存在` });
          res.writeHead(200, {
            'Content-Type': 'text/event-stream; charset=utf-8',
            'Cache-Control': 'no-cache, no-transform',
            Connection: 'keep-alive',
            'X-Accel-Buffering': 'no',
          });
          // SSE 必须立刻把响应头刷出去：否则前端要等到第一段正文才拿到 200，体感像"卡住"
          res.flushHeaders?.();
          res.socket?.setNoDelay?.(true);
          const send = (payload: unknown): void => { res.write(`data: ${JSON.stringify(payload)}\n\n`); };
          try {
            const passedRunId = str(b.runId);
            const currentRunId = readNormalizedAnalysisDoc(scope, event.id).draft?.runId ?? null;
            if (passedRunId && passedRunId !== currentRunId) {
              throw new GovernanceError('REVISION_CONFLICT', '分析结果已更新，请刷新后重新提问');
            }
            const result = await askEventAnalysis(scope, event as unknown as AskTargetEvent, {
              question: str(b.question) ?? '',
              onDelta: (text) => send({ type: 'delta', text }),
              onEvent: (progress) => send(progress),
              // 与 startEventAnalysis 同口径：只读工具按本次请求授权集放开自选 scope
              authScopes: ctx.authScopes ?? null,
            });
            /*
             * 结论补丁（S03 §3.5）：`done` **之前**下发，且带 `turnId` ——
             * 用户点「确认覆盖」时要用它回写 `.ask.json` 的 `proposalAccepted`（R-23）。
             * 旧前端忽略未知 type，天然向后兼容。
             */
            if (result.proposal) send({ type: 'proposal', turnId: result.turn.id, ...result.proposal });
            send({ type: 'done', turn: result.turn });
          } catch (err) {
            const ge = err instanceof GovernanceError ? err : null;
            send({
              type: 'error',
              ...(ge ? { code: ge.code } : {}),
              message: (err as Error).message || '追问失败',
            });
          } finally {
            res.end();
          }
          return true;
        }
        /*
         * 手动停止追问（2026-11-24）：`POST /analysis/ask/cancel`
         *
         * 与分析停止同款语义：只发 abort + 置标记，**终态由 runner 收口**
         * （有内容 → 落库成正式记录；无内容 → `ANALYSIS_ASK_CANCELED`）。
         * 幂等：没在跑返回 200 + `canceled:false`，按钮点两次不该报错。
         */
        if (segs[3] === 'ask' && segs[4] === 'cancel' && method === 'POST' && !segs[5]) {
          const b = await body();
          const scope = scopeFromBody(b);
          const event = findEventIn(readAllEvents(scope), id);
          if (!event) return sendJson(res, 404, { ok: false, code: 'EVENT_NOT_FOUND', error: `事件 ${id} 不存在` });
          return sendJson(res, 200, {
            ok: true,
            scope,
            eventId: event.id,
            canceled: cancelEventAsk(scope, event.id),
          });
        }
        if (segs[3] === 'ask' && !segs[4]) {
          if (method === 'GET') {
            const scope = scopeFromQuery();
            const event = findEventIn(readAllEvents(scope), id);
            if (!event) return sendJson(res, 404, { ok: false, code: 'EVENT_NOT_FOUND', error: `事件 ${id} 不存在` });
            const doc = readAskDoc(scope, event.id);
            const onlyRun = str(q.get('runId'));
            const turns = onlyRun ? doc.turns.filter((t) => t.runId === onlyRun) : doc.turns;
            const activeRunId = readNormalizedAnalysisDoc(scope, event.id).draft?.runId ?? null;
            /*
             * 进行中的那一轮（2026-11-23 · #82）：追问是单次请求上的 SSE 流，
             * 切页 / 刷新会断开连接、前端内存态随之消失。把运行态一并下发，
             * 前端回来即可先展示「正在追答 + 半截答案」并轮询到落库。
             * 僵尸记录（进程被杀）由 readAskRunning 按过期处理并清掉。
             */
            const live = readAskRunning(scope, event.id);
            return sendJson(res, 200, {
              ok: true,
              scope,
              eventId: event.id,
              turns,
              total: turns.length,
              truncated: doc.turns.length > ASK_DOC_MAX_TURNS
                || Buffer.byteLength(JSON.stringify(doc.turns)) > ASK_DOC_MAX_BYTES,
              activeRunId,
              running: live
                ? {
                  question: live.question,
                  runId: live.runId,
                  startedAt: live.startedAt,
                  updatedAt: live.updatedAt,
                  answer: live.answer,
                  steps: live.steps,
                }
                : null,
            });
          }
          if (method === 'POST') {
            const b = await body();
            const scope = scopeFromBody(b);
            const event = findEventIn(readAllEvents(scope), id);
            if (!event) return sendJson(res, 404, { ok: false, code: 'EVENT_NOT_FOUND', error: `事件 ${id} 不存在` });
            const passedRunId = str(b.runId);
            const currentRunId = readNormalizedAnalysisDoc(scope, event.id).draft?.runId ?? null;
            if (passedRunId && passedRunId !== currentRunId) {
              throw new GovernanceError('REVISION_CONFLICT', '分析结果已更新，请刷新后重新提问');
            }
            const question = str(b.question) ?? '';
            const result = await askEventAnalysis(scope, event as unknown as AskTargetEvent, {
              question,
              authScopes: ctx.authScopes ?? null,
            });
            return sendJson(res, 200, { ok: true, scope, eventId: event.id, turn: result.turn });
          }
          if (method === 'DELETE') {
            const scope = scopeFromQuery();
            const event = findEventIn(readAllEvents(scope), id);
            if (!event) return sendJson(res, 404, { ok: false, code: 'EVENT_NOT_FOUND', error: `事件 ${id} 不存在` });
            const cleared = await clearAskTurns(scope, event.id);
            return sendJson(res, 200, { ok: true, scope, eventId: event.id, cleared });
          }
        }
        if (method === 'GET' && !segs[3]) {
          const scope = scopeFromQuery();
          const event = findEventIn(readAllEvents(scope), id);
          if (!event) return sendJson(res, 404, { ok: false, code: 'EVENT_NOT_FOUND', error: `事件 ${id} 不存在` });
          const analysisDoc = readNormalizedAnalysisDoc(scope, event.id);
          return sendJson(res, 200, {
            ok: true,
            scope,
            eventId: event.id,
            draft: analysisDoc.draft,
            confirmed: analysisDoc.confirmed,
          });
        }
        /*
         * 人工校正三块产物（2026-11-23 · REQ-20261123-001）：`PATCH /analysis` 整块提交。
         *
         * 三个刻意的取舍（设计 S01 §3.4 / D3）：
         *   · 字段**可省略**：只是"改一句位置理由"不必回传整条链（省略 = 不改该块）；
         *     前端仍按整块提交，因此正常情况下三块都带。
         *   · `conclusion: null` 与 `chain: []` 是**合法输入**（人工清空），
         *     不能当成"没传"——所以判据用 `hasOwnProperty` 而不是真值判断。
         *   · `expectedRunId: null` 表示"我期望此刻没有草稿"，与省略（不校验）不同。
         */
        if (method === 'PATCH' && !segs[3]) {
          const b = await body();
          const scope = scopeFromBody(b);
          const event = findEventIn(readAllEvents(scope), id);
          if (!event) return sendJson(res, 404, { ok: false, code: 'EVENT_NOT_FOUND', error: `事件 ${id} 不存在` });
          const has = (key: string): boolean => Object.prototype.hasOwnProperty.call(b, key);
          const confirmedRaw = b.confirmed;
          const confirmed = confirmedRaw && typeof confirmedRaw === 'object' && !Array.isArray(confirmedRaw)
            ? confirmedRaw as Record<string, unknown>
            : {};
          const doc = await saveDraftEdits(scope, event.id, {
            ...(has('expectedRunId')
              ? { expectedRunId: b.expectedRunId === null ? null : String(b.expectedRunId) }
              : {}),
            ...(has('conclusion') ? { conclusion: b.conclusion as string | null } : {}),
            ...(has('chain') ? { chain: b.chain } : {}),
            ...(has('unconfirmed') ? { unconfirmed: b.unconfirmed } : {}),
            /*
             * 数据链路（2026-11-24 · S03 §3.2）：接口**接受**该字段（补丁采纳靠它落盘），
             * 但编辑态 UI 不提供输入 —— 结论与链路都不可人工手改（H13）。
             * 用 `has` 判在场：省略 = 不动链路，`null` = 显式清空。
             */
            ...(has('dataFlow') ? { dataFlow: b.dataFlow as string | null } : {}),
            ...(confirmed.add !== undefined ? { confirmedAdd: confirmed.add } : {}),
            ...(confirmed.update !== undefined ? { confirmedUpdate: confirmed.update } : {}),
          });
          /*
           * 采纳审计（S03 R-23）：**只在写盘成功后**标记 —— 失败时用户并没有采纳。
           * 标记失败不回滚主流程：审计字段不该让一次成功的覆盖变成 500。
           */
          const acceptedTurnId = str(b.acceptedProposalTurnId);
          if (acceptedTurnId) {
            await markAskProposalAccepted(scope, event.id, acceptedTurnId).catch((err: unknown) => {
              console.warn(`[analysis] 补丁采纳标记写入失败（忽略）：${(err as Error).message}`);
            });
          }
          return sendJson(res, 200, {
            ok: true,
            scope,
            eventId: event.id,
            editedAt: doc.draft?.editedAt,
            draft: doc.draft,
            confirmed: doc.confirmed,
          });
        }
        if (method === 'POST' && segs[3] === 'confirm' && !segs[4]) {
          const b = await body();
          const scope = scopeFromBody(b);
          const event = findEventIn(readAllEvents(scope), id);
          if (!event) return sendJson(res, 404, { ok: false, code: 'EVENT_NOT_FOUND', error: `事件 ${id} 不存在` });
          /*
           * 运行中禁止确认/丢弃：进度写盘里的 `candidates` 还是空的（候选只在终态汇总），
           * 此时确认 = 0 条写入 + 草稿被丢，而后台收尾的 `updateDraftIfMatch` 又因 runId
           * 不匹配直接 no-op —— 用户会看到「已停止/已完成」却什么都没留下。
           */
          if (isAnalysisRunning(scope, event.id)) {
            return sendJson(res, 409, {
              ok: false,
              code: 'ANALYSIS_ALREADY_RUNNING',
              error: '分析仍在进行中：请先「停止」或等待完成，再确认/丢弃草稿',
            });
          }
          const candidateIds = Array.isArray(b.candidateIds) ? b.candidateIds.map((x) => String(x)) : [];
          const outcome = await confirmDraftLocations(scope, event.id, {
            candidateIds,
            ...(str(b.expectedRunId) ? { expectedRunId: str(b.expectedRunId)! } : {}),
            discardDraft: b.discardDraft === true,
          });
          return sendJson(res, 200, {
            ok: true,
            scope,
            eventId: event.id,
            added: outcome.added,
            draft: outcome.doc.draft,
            confirmed: outcome.doc.confirmed,
          });
        }
        if (method === 'DELETE' && segs[3] === 'draft' && !segs[4]) {
          const scope = scopeFromQuery();
          const event = findEventIn(readAllEvents(scope), id);
          if (!event) return sendJson(res, 404, { ok: false, code: 'EVENT_NOT_FOUND', error: `事件 ${id} 不存在` });
          if (isAnalysisRunning(scope, event.id)) {
            return sendJson(res, 409, {
              ok: false,
              code: 'ANALYSIS_ALREADY_RUNNING',
              error: '分析仍在进行中：请先「停止」或等待完成，再丢弃草稿',
            });
          }
          const doc = await discardAnalysisDraft(scope, event.id);
          return sendJson(res, 200, {
            ok: true,
            scope,
            eventId: event.id,
            draft: doc.draft,
            confirmed: doc.confirmed,
          });
        }
        /*
         * 整份重置（2026-11-23 · 用户要求「事件详情加一个重置 AI 分析的按钮」）：
         * 清空 `draft`（结论 / 因果链 / 未确认点 / 候选 / 过程）与 `confirmed[]`（已确认代码位置）。
         *
         * 与相邻的 `DELETE .../analysis/draft` 的区别：那个只丢草稿、**保留**已确认位置；
         * 这里两者都清，因此必须由前端给独立的第二次确认（不可恢复）。
         *
         * 除 `.analysis.json` 外还要收拾三处**附属产物**，否则会出现"清不干净"的表象：
         *   · `.analysis.resume.json`（断点）：中断态最长留 7 天 / 8MB；而且 draft 为空时
         *     resume 的 runId 守卫失效（`startEventAnalysis` 要求 `draft?.runId` 为真），
         *     后续带 `resume:true` 的请求可能续到一份过期上下文；
         *   · `.ask.json`（追问记录）：`AskBlock` 拉取不带 runId，不清会让下一轮分析把
         *     上一轮的问答与新结论同屏（问的是已经删掉的旧结论）；
         *   · 进程内 `finishedRuns`：列表行「分析失败」徽标不判已读，不清就常亮。
         *
         * 运行中一律拒（与 confirm / draft 同口径）：此时清掉 draft 会让后台收尾的
         * `updateDraftIfMatch` 因 runId 不匹配而 no-op —— 这一轮 LLM 白跑。
         */
        if (method === 'DELETE' && !segs[3]) {
          const scope = scopeFromQuery();
          const event = findEventIn(readAllEvents(scope), id);
          if (!event) return sendJson(res, 404, { ok: false, code: 'EVENT_NOT_FOUND', error: `事件 ${id} 不存在` });
          if (isAnalysisRunning(scope, event.id)) {
            return sendJson(res, 409, {
              ok: false,
              code: 'ANALYSIS_ALREADY_RUNNING',
              error: '分析仍在进行中：请先「停止」或等待完成，再重置分析',
            });
          }
          const doc = await resetAnalysis(scope, event.id);
          /*
           * 附属清理一律用**同步强删**（`clearResume` / `removeAskFile` 内部都吞掉 IO 异常）：
           * 主数据此时已经清完了，这里再抛（比如去抢写锁遇到 SCOPE_BUSY）只会让一次
           * 成功的重置表现为"失败"——用户看着报错、数据其实已经没了。
           * 与 `deleteEvent` 的清理口径一致（它也是 sync 强删 `.refs.json` / `.analysis.json`）。
           */
          clearResume(scope, event.id);
          removeAskFile(scope, event.id);
          forgetFinishedAnalysis(scope, event.id);
          return sendJson(res, 200, {
            ok: true,
            scope,
            eventId: event.id,
            draft: doc.draft,
            confirmed: doc.confirmed,
            resumeAvailable: false,
          });
        }
        if (method === 'DELETE' && segs[3] === 'confirmed' && segs[4] && !segs[5]) {
          const scope = scopeFromQuery();
          const event = findEventIn(readAllEvents(scope), id);
          if (!event) return sendJson(res, 404, { ok: false, code: 'EVENT_NOT_FOUND', error: `事件 ${id} 不存在` });
          const doc = await removeConfirmedLocation(scope, event.id, segs[4]);
          return sendJson(res, 200, {
            ok: true,
            scope,
            eventId: event.id,
            draft: doc.draft,
            confirmed: doc.confirmed,
          });
        }
      }

      if (id && method === 'DELETE' && !segs[2]) {
        const b = await body();
        const scope = scopeFromBody(b);
        /*
         * `docAction` 三值（2026-12-08 增 `auto`）：缺省 auto 由服务层补。
         *
         * ★ 必须运行时校验，不能只做类型断言：非法值（如笔误的 "tras"）会被服务层
         *   当作「非 auto」进入强制覆盖分支，而它又不等于 'trash' ⇒ 全部按 retain 处理。
         *   用户以为传了 trash、实际一篇都没删 —— 正是本项目最忌的「看起来成功但没生效」。
         */
        const docActionRaw = str(b.docAction);
        if (docActionRaw !== undefined && docActionRaw !== 'auto' && docActionRaw !== 'wiki' && docActionRaw !== 'trash') {
          throw new GovernanceError(
            'INVALID_DOC_ACTION',
            `docAction 只能是 auto / wiki / trash，收到「${docActionRaw}」`,
            { docAction: docActionRaw },
          );
        }
        const outcome = await deleteEvent(scope, {
          event: id,
          ...(docActionRaw ? { docAction: docActionRaw } : {}),
          /* 预览：只算不删（REQ-20261207-001 · Q5）；页面删除弹窗靠它列「保留 N / 删除 M」 */
          ...(b.dryRun === true || b.dry_run === true ? { dryRun: true } : {}),
          /* 计划指纹（#137）：预览返回后由页面回传，服务端重算比对 */
          ...((str(b.planHash) ?? str(b.plan_hash)) ? { planHash: str(b.planHash) ?? str(b.plan_hash) } : {}),
        });
        /*
         * ★ 预览时不清理进程内「已结束分析 / 追问」登记：事件还在，清了会让侧栏红点
         *   无端熄灭，用户以为事件已删。
         */
        if (outcome.dryRun === true) {
          return sendJson(res, 200, { ok: true, scope, ...outcome });
        }
        /*
         * 清掉进程内「已结束分析 / 追问」登记（2026-11-25 / 2026-11-30）：事件删掉后
         * 列表行随之消失，但侧栏「事件」红点读的正是这份缓存 —— 不清它，那条会一直算
         * 「有一份没看过的结论」，而事件已不存在、点不进任何地方，红点就再也灭不掉。
         * 与「重置分析」（`DELETE .../analysis`）分支同口径。
         */
        forgetFinishedAnalysis(scope, id);
        forgetFinishedAskForEvent(scope, id);
        return sendJson(res, 200, { ...outcome, ok: true, scope });
      }

      if (id && segs[2] === 'stage' && method === 'POST') {
        const b = await body();
        const scope = scopeFromBody(b);
        const outcome = await transitionEvent(scope, {
          event: id,
          stage: String(b.stage ?? ''),
          ...(str(b.note) ? { note: str(b.note)! } : {}),
          by: 'user',
        });
        return sendJson(res, 200, {
          ok: true,
          scope,
          ...outcome,
          /*
           * 收口后是否会自动沉淀：前端据此把流转成功提示写成
           * 「事件已关闭；AI 沉淀已自动触发」，而不是只报一句「已收口」。
           * 只读配置，不触发任何沉淀；真正的入队仍由 sink-auto 的关闭钩子负责。
           */
          ...(outcome.closed ? { sinkAutoEnabled: isSinkAutoEnabled() } : {}),
        });
      }

      /*
       * 归档 / 取消归档（REQ-20261228-002）：与「置顶」同级的列表状态开关，不要求 revision。
       * 占位说明放 `id && segs[2] === 'archive'`；`id` 为 'batch' 已在上面单独拦掉。
       */
      if (id && segs[2] === 'archive' && method === 'POST' && !segs[3]) {
        const b = await body();
        const scope = scopeFromBody(b);
        if (b.archived !== undefined && typeof b.archived !== 'boolean') {
          throw new GovernanceError(
            'EVENT_ARCHIVE_INVALID',
            `archived 必须是 boolean（true=归档 / false=取消归档；省略按 true 处理），收到「${String(b.archived)}」`,
            { archived: b.archived },
          );
        }
        const archived = b.archived !== false;
        const event = await setEventArchived(scope, id, archived);
        return sendJson(res, 200, {
          ok: true,
          scope,
          event,
          archived: isEventArchived(event),
          hint: archived
            ? `已归档事件 #${event.shortId}「${event.title}」；默认列表不再显示，可在「已归档」筛选里查看或取消归档`
            : `已取消归档事件 #${event.shortId}「${event.title}」`,
        });
      }

      if (id && segs[2] === 'reopen' && method === 'POST') {
        const b = await body();
        const scope = scopeFromBody(b);
        const outcome = await reopenEvent(scope, id);
        return sendJson(res, 200, { ok: true, scope, ...outcome });
      }

      if (id && segs[2] === 'terminate' && method === 'POST') {
        const b = await body();
        const scope = scopeFromBody(b);
        const outcome = await terminateEvent(scope, id);
        return sendJson(res, 200, { ok: true, scope, ...outcome });
      }

      if (id && segs[2] === 'continue' && method === 'POST') {
        const b = await body();
        const scope = scopeFromBody(b);
        const outcome = await continueEvent(scope, id);
        return sendJson(res, 200, { ok: true, scope, ...outcome });
      }

      /*
       * 置顶 / 取消置顶（2026-11-19）。幂等：已在目标态直接 200。
       * 缺省 `pinned=true`（POST 到 /pin 就是置顶），显式传 false 才取消 ——
       * 这样 curl 手敲一次不带 body 也能用。
       * 不要求 revision：置顶不是内容变更，不该被乐观锁挡（详见 setEventPinned 注释）。
       */
      if (id && segs[2] === 'pin' && method === 'POST' && !segs[3]) {
        const b = await body();
        const scope = scopeFromBody(b);
        const event = await setEventPinned(scope, id, b.pinned !== false);
        return sendJson(res, 200, {
          ok: true,
          scope,
          event,
          pinned: event.pinnedAt !== undefined,
          hint: event.pinnedAt !== undefined
            ? `已将事件 #${event.shortId}「${event.title}」置顶`
            : `已取消置顶事件 #${event.shortId}「${event.title}」`,
        });
      }

      /*
       * 标记 / 取消标记（2026-12-28）。镜像 /pin：幂等、不要求 revision、缺省 `marked=true`。
       * 与 /pin 分开而不是复用：两者语义不同（标记只是列表视觉标识，不参与排序与筛选免疫），
       * hint 文案也要分开说。
       */
      if (id && segs[2] === 'mark' && method === 'POST' && !segs[3]) {
        const b = await body();
        const scope = scopeFromBody(b);
        const event = await setEventMarked(scope, id, b.marked !== false);
        return sendJson(res, 200, {
          ok: true,
          scope,
          event,
          marked: event.markedAt !== undefined,
          hint: event.markedAt !== undefined
            ? `已标记事件 #${event.shortId}「${event.title}」`
            : `已取消标记事件 #${event.shortId}「${event.title}」`,
        });
      }

      // ─── Issue 删除（REQ-20261215-003 · S-03）───
      // 页面行内二次确认后的写操作：DELETE /governance/events/:id/issues/:issueId?scope=...
      if (id && segs[2] === 'issues' && segs[3] && !segs[4] && method === 'DELETE') {
        const scope = scopeFromQuery();
        const out = await deleteIssue(scope, id, segs[3]);
        return sendJson(res, 200, { ok: true, scope, deletedId: out.deletedId });
      }

      // ─── 提交记录删除（REQ-20261215-003 · v6）───
      // 单条：DELETE /governance/events/:id/commits/:commitId?scope=...
      if (id && segs[2] === 'commits' && segs[3] && !segs[4] && method === 'DELETE') {
        const scope = scopeFromQuery();
        /*
         * 删到最后一条会让事件回退 legacy，并触发锁外工作区清理（口径 B）；
         * AI 后台链路（分析 / 追问 / 沉淀）运行中仍持有该工作树，先删掉会让工具读不到代码。
         * 判定放进写锁内（guard）：锁外预检到写入之间的并发窗口不会绕过校验。
         */
        const out = await deleteCommitRecord(scope, id, segs[3], {
          guard: ({ eventId, willEmpty }) => {
            if (willEmpty && isWorkspaceBusy(scope, eventId)) {
              throw new GovernanceError(
                'ANALYSIS_ALREADY_RUNNING',
                'AI 链路（分析 / 追问 / 沉淀）仍在进行中：请先停止或等待完成，再删除该提交记录',
              );
            }
          },
        });
        if (out.remaining === 0) {
          await cleanupWorkspaceAfterCommitsEmpty(scope, out.event.id, '删除提交记录');
        }
        return sendJson(res, 200, { ok: true, scope, deletedId: out.deletedId, remaining: out.remaining });
      }

      // 清空全部：DELETE /governance/events/:id/commits?scope=...
      if (id && segs[2] === 'commits' && !segs[3] && method === 'DELETE') {
        const scope = scopeFromQuery();
        const out = await clearCommitRecords(scope, id, {
          guard: ({ eventId, willEmpty, currentCount }) => {
            if (willEmpty && currentCount > 0 && isWorkspaceBusy(scope, eventId)) {
              throw new GovernanceError(
                'ANALYSIS_ALREADY_RUNNING',
                'AI 链路（分析 / 追问 / 沉淀）仍在进行中：请先停止或等待完成，再清空提交记录',
              );
            }
          },
        });
        if (out.cleared > 0 && out.remaining === 0) {
          await cleanupWorkspaceAfterCommitsEmpty(scope, out.event.id, '清空提交记录');
        }
        return sendJson(res, 200, { ok: true, scope, cleared: out.cleared, remaining: out.remaining });
      }

      // ─── 任务计划（事件 #26）───
      // 计划是事件级 sidecar（`.events/{eventId}.plan.json`）：写路径不展开视图，
      // 视图名交给写锁里的 assertNotScopeView 拒绝；已收口由 plan-store 在锁内判。
      if (id && segs[2] === 'plan') {
        if (method === 'GET' && !segs[3]) {
          const scope = scopeFromQuery();
          const out = getEventPlan(scope, id);
          return sendJson(res, 200, { ok: true, scope, event: out.event, plan: out.plan });
        }
        if (method === 'GET' && segs[3] === 'history' && !segs[4]) {
          const scope = scopeFromQuery();
          const offsetRaw = Number(str(q.get('offset')) ?? '0');
          const limitRaw = Number(str(q.get('limit')) ?? '20');
          const out = getEventPlanHistory(scope, id, {
            offset: Number.isFinite(offsetRaw) ? Math.max(0, Math.floor(offsetRaw)) : 0,
            limit: Number.isFinite(limitRaw) ? Math.max(1, Math.floor(limitRaw)) : 20,
          });
          return sendJson(res, 200, { ok: true, scope, event: out.event, ...out.history });
        }
        if (method === 'PATCH' && !segs[3]) {
          const b = await body();
          const scope = scopeFromBody(b);
          const baseRevision = Number(b.baseRevision);
          const out = await applyEventPlan(
            scope,
            id,
            {
              baseRevision,
              ops: Array.isArray(b.ops) ? b.ops : [],
              reason: typeof b.reason === 'string' ? b.reason : undefined,
              requestId: typeof b.requestId === 'string' ? b.requestId : undefined,
            },
            planActorFromOperator(ctx.operator),
          );
          return sendJson(res, 200, {
            ok: true,
            scope,
            event: out.event,
            plan: out.plan,
            created: out.created,
            changedTaskIds: out.changedTaskIds,
            duplicate: out.duplicate,
          });
        }
      }

      // ─── 关联文档（事件成员）───
      if (id && segs[2] === 'members') {
        if (method === 'POST' && !segs[3]) {
          const b = await body();
          const scope = scopeFromBody(b);
          const result = await bindMembers(scope, id, {
            docs: Array.isArray(b.docs) ? (b.docs as Array<{ group: string; name: string }>) : [],
            by: 'user',
          });
          if (result.pending.length > 0) void scheduleConsume(scope);
          return sendJson(res, 200, {
            ok: true,
            scope,
            eventId: result.event.id,
            shortId: result.event.shortId,
            visibility: result.visibility,
            bound: result.bound,
            skipped: result.skipped,
            failed: result.failed,
            ...(result.visibilityFailed.length > 0 ? { visibilityFailed: result.visibilityFailed } : {}),
            pending: result.pending,
            hint: buildMemberHint(result),
          });
        }
        /*
         * 行内改档（REQ-20261207-001）：给**已有成员**改可见性指定。
         *
         * 为什么不复用「解绑再绑定」：解绑会把文档转成 wiki 并补索引、再绑定又摘一次
         * —— 两次档位切换且中间态可检索；还会破坏 `eventId` 的连续性，而解绑本身是
         * 用户可见的破坏性动作（可能被别处引用）。
         */
        if (method === 'PATCH' && !segs[3]) {
          const b = await body();
          const scope = scopeFromBody(b);
          const raw = str(b.visibility);
          if (raw !== 'stage' && raw !== 'searchable' && raw !== 'hidden') {
            throw new GovernanceError(
              'VISIBILITY_INVALID',
              `visibility 只能是 stage（跟随阶段）/ searchable（可检索）/ hidden（不可检索），收到「${raw ?? ''}」`,
            );
          }
          const result = await setMemberVisibility(
            scope,
            id,
            { group: str(b.group) ?? '', name: str(b.name) ?? '' },
            raw as MemberVisibilityChoice,
          );
          if (result.pending.length > 0) void scheduleConsume(scope);
          return sendJson(res, 200, {
            ok: true,
            scope,
            eventId: result.event.id,
            doc: result.doc,
            visibility: result.visibility,
            pending: result.pending,
            ...(result.visibilityFailed.length > 0 ? { visibilityFailed: result.visibilityFailed } : {}),
            hint: result.visibility.mode === 'hidden'
              ? '已设为不可检索：检索与列表不显示（按名仍可读）；删除事件时普通文档进回收站，数据源托管等受限文档转屏蔽黑名单'
              : result.visibility.mode === 'fts-only'
                ? '当前档位仅全文可命中（语义检索不召回）'
                : '已设为可检索：删除事件后这篇会保留在库里',
          });
        }
        if (method === 'DELETE' && !segs[3]) {
          const scope = scopeFromQuery();
          const result = await unbindMember(scope, id, str(q.get('group')) ?? '', str(q.get('name')) ?? '');
          if (result.pending.length > 0) void scheduleConsume(scope);
          return sendJson(res, 200, {
            ok: true,
            scope,
            eventId: result.event.id,
            removed: result.removed,
            lifecycle: result.lifecycle,
            visibility: result.visibility,
            pending: result.pending,
            hint: result.pending.length > 0
              ? '已解绑，文档恢复长期保留；索引补齐中（含组路径索引），数秒后可被语义检索'
              : '已解绑，文档恢复长期保留',
          });
        }
      }

      // ─── 参考文档 ───
      if (id && segs[2] === 'refs') {
        if (method === 'GET' && !segs[3]) {
          const scope = scopeFromQuery();
          return sendJson(res, 200, { ok: true, scope, ...listRefs(scope, id) });
        }
        /**
         * 「AI 查找」的结论（2026-11-19）：确认加入参考文档后落盘，刷新/换机仍可见。
         *
         * 为什么单独一个端点而不是塞进 refs 列表：它是**一次查找的注脚**，
         * 与 refs 数组的增删无关，读写时机也不同（确认时写、进页面时读）。
         *
         * 事件存在性**先校验再读写**（事件 #44）：否则任意 id 都能落一个孤儿
         * `events/<id>.refs.json`（事件列表里看不到它），读侧还会把「事件不存在」
         * 伪装成 `lastFind: null` —— 与同前缀 `GET /refs` 的 EVENT_NOT_FOUND 口径不一致。
         */
        if (segs[3] === 'find-summary') {
          if (method === 'GET') {
            const scope = scopeFromQuery();
            const event = mustFindEvent(scope, id);
            return sendJson(res, 200, { ok: true, scope, lastFind: readLastFind(scope, event.id) });
          }
          if (method === 'POST') {
            const b = await body();
            const scope = scopeFromBody(b);
            // 事件校验优先于参数校验：否则「id 打错」会被报成「summary 不能为空」
            const event = mustFindEvent(scope, id);
            const summary = (str(b.summary) ?? '').trim();
            if (!summary) {
              throw new GovernanceError('REF_UPLOAD_BAD_REQUEST', 'summary 不能为空');
            }
            const uncertainties = Array.isArray(b.uncertainties)
              ? b.uncertainties.filter((x): x is string => typeof x === 'string' && x.trim().length > 0).slice(0, 8)
              : [];
            // 落盘用规范 id（`evt_…`）：`id` 段是调用方给的，不能直接当文件名
            /*
             * 同一份结论的「固定」不得把 auto 洗成 manual（#140 症状 2）：
             * 自动触发的结论由服务端落盘（origin=auto），前端点确认只是把它标记为
             * 已固定、文本原样回传 —— 此时来源仍是自动。文本变了才是新一轮手动查找。
             */
            const prev = readLastFind(scope, event.id);
            const cut = summary.slice(0, 2000);
            const sameText = prev !== null && prev.summary === cut;
            await saveLastFind(scope, event.id, {
              summary: cut,
              ...(uncertainties.length > 0 ? { uncertainties } : {}),
              origin: sameText && prev.origin === 'auto' ? 'auto' : 'manual',
              at: Date.now(),
            });
            return sendJson(res, 200, { ok: true });
          }
        }
        if (method === 'POST' && segs[3] === 'search') {
          const b = await body();
          const scope = scopeFromBody(b);
          /**
           * **该路由只出 AI 候选**（S-05 §3.2 五步）。
           *
           * 2026-11-15 前这里按 `query` 有无分流：有 query 走按名子串搜索 —— 这正是
           * 「AI 查找」把事件标题当搜索词、永远 0 命中的根因。现已拆开：
           * 手动按名搜索走 `GET /governance/docs/search`。
           */
          if (str(b.query)) {
            throw new GovernanceError(
              'REF_SEARCH_QUERY_UNSUPPORTED',
              '该接口只返回 AI 候选，不再接受 query；按名搜索请用 GET /governance/docs/search?scope=&q=',
              { hint: '/governance/docs/search' },
            );
          }
          /*
           * **只有模型通道**（REQ-20261118-004）：确定性 fast 通道已下线。
           *
           * 理由：不调模型的"AI 查找"实际是「关键词 + 向量检索」，与用户点开"AI"的预期不符；
           *      调用方不如自己 ki_search。`mode` 入参保留但**忽略**（旧前端发 fast 不报错，
           *      避免发版瞬间整页 400）。
           */
          /**
           * 检索范围：起点恒为**事件所在库**（2026-11-25 批 3 删除了「额外库」白名单）；
           * 需要跨库时由模型在工具调用里自行指定（逐次鉴权）。
           * 前端不得传 targets —— 那等于把越权入口开放给浏览器（且它拿不到完整授权集）。
           */
          const kiCfg = loadConfig();
          // 查找域配置（提示词 / skill / 工具 / 次数）在下游 runDeepFindAsSearchResult 里读
          const promptCfg = readPromptConfig(kiCfg).config;
          const { targets, skipped } = resolveFindTargets(scope, {
            tokenScopes: ctx.authScopes ?? [ALL_SCOPES],
            config: kiCfg,
          });
          {
            /**
             * 前端关闭弹窗时中止上游请求（一次深度查找可能跑几十秒，白跑既费额度也占并发）。
             * `close` 在正常响应完成后也会触发，故用 `writableEnded` 区分「提前断开」。
             */
            const abortCtl = new AbortController();
            const deepStartedAt = Date.now();
            /*
             * 客户端在响应写完前断开 = 要么用户关了弹窗，要么**网关先把这条长请求掐了**。
             * 两者从服务端看一模一样，所以这里记一条日志（含已耗时）：真实部署里
             * "深度查找总在 N 秒后失败但服务端没有错误"时，先看这条。
             */
            const onClose = (): void => {
              if (res.writableEnded) return;
              const elapsed = Date.now() - deepStartedAt;
              // 1s 内的断开基本是用户点了取消（没有诊断价值），只在"跑了一会儿才断"时记，避免刷屏
              if (elapsed > 1_000) {
                console.error(
                  `[governance/find] 响应前断开（用户取消或网关超时）：scope=${scope} event=${id} elapsed=${elapsed}ms`,
                );
              }
              abortCtl.abort();
            };
            req.once('close', onClose);
            /*
             * 流式模式（REQ-20261118-004 · 2026-11-19）：`?stream=1` 时用 SSE 把**过程**实时吐出去。
             * 不加这个时前端只能等到最后一次性渲染 —— 深度查找要 25~35s，面板整段时间是空白，
             * 用户会以为卡死（实测反馈）。
             *
             * 非流式分支保持原样：其他客户端 / 旧前端不受影响。
             */
            const wantStream = String(req.url ?? '').includes('stream=1');
            let sseStep: ((payload: unknown) => void) | null = null;
            /**
             * 写一帧 SSE。两个护栏的依据不同（2026-11-20 实测）：
             * · `writableEnded`：已 `end()` 再写会以**异步 `error` 事件**抛
             *   `ERR_STREAM_WRITE_AFTER_END`，无监听器 → 进程退出；成功分支 `res.end()`
             *   之后若还有迟到的 progress 回调就会踩中，必须拦。
             * · `destroyed`：客户端断开后写只是被静默丢弃（不崩），这里提前拦掉省一次无意义写入。
             */
            const writeFrame = (frame: string): void => {
              if (res.destroyed || res.writableEnded) return;
              res.write(frame);
            };
            if (wantStream) {
              res.writeHead(200, {
                'Content-Type': 'text/event-stream; charset=utf-8',
                'Cache-Control': 'no-cache, no-transform',
                Connection: 'keep-alive',
                'X-Accel-Buffering': 'no',
              });
              // SSE 必须立刻刷头：否则前端要等到第一条事件才拿到 200
              res.flushHeaders?.();
              res.socket?.setNoDelay?.(true);
              sseStep = (payload) => { writeFrame(`event: step\ndata: ${JSON.stringify(payload)}\n\n`); };
            }
            try {
              const deepResult = await runDeepFindAsSearchResult(scope, id, {
                targets,
                config: promptCfg.find ?? defaultFindConfig(),
                kiConfig: kiCfg,
                // 2026-11-25：与 ki_recall 同口径 —— 传入授权集后模型可在工具调用里自选 scope
                tokenScopes: ctx.authScopes ?? null,
                signal: abortCtl.signal,
                ...(sseStep ? { onProgress: (call: { name: string; args: Record<string, unknown>; ms: number; ok: boolean; round: number }) => sseStep?.({ ...call, label: findToolLabel(call.name) }) } : {}),
              });
              const payload = {
                ok: true,
                scope,
                ...deepResult,
                ...(skipped.length > 0 ? { skippedTargets: skipped } : {}),
              };
              if (sseStep) {
                writeFrame(`event: result\ndata: ${JSON.stringify(payload)}\n\n`);
                res.end();
                // 该路由处理器返回 boolean（true = 已处理），`return;` 在这里类型不合法
                return true;
              }
              return sendJson(res, 200, payload);
            } catch (err) {
              /*
               * **流式分支没有 HTTP 状态码可用**：200 + text/event-stream 在跑查找之前就发出去了，
               * 门禁失败（FIND_LLM_UNAVAILABLE / FIND_TIMEOUT / FIND_BUSY …）只能以事件下发。
               *
               * 不加这段时的实测后果（2026-11-20 复现）：错误冒到下面的统一出口 → 二次 writeHead
               * → ERR_HTTP_HEADERS_SENT → 未捕获 → daemon 退出；客户端只看到连接被掐断，
               * 面板显示「流式响应未返回结果（连接可能被中断）」，真实原因（超时 / 模型不可用）全丢。
               */
              if (!sseStep) throw err;
              const ge = err instanceof GovernanceError ? err : null;
              writeFrame(`event: error\ndata: ${JSON.stringify({
                ok: false,
                code: ge?.code ?? 'FIND_FAILED',
                error: (err as Error)?.message ?? String(err),
                ...(ge?.details ? { details: ge.details } : {}),
              })}\n\n`);
              res.end();
              return true;
            } finally {
              req.removeListener('close', onClose);
            }
          }
          /*
           * 以下为**已下线**的确定性通道（REQ-20261118-004）。上面的模型通道恒 return，
           * 故这段不可达；保留一个版本便于回滚，下个版本连同 searchRefCandidates 一起删。
           */
          const result = await searchRefCandidates(
            scope,
            id,
            { search: searchAdapter },
            {
              targets,
              ...(num(b.topK) !== undefined ? { topK: num(b.topK) as number } : {}),
              ...(num(b.limit) !== undefined ? { limit: num(b.limit) as number } : {}),
              ...(num(b.threshold) !== undefined ? { threshold: num(b.threshold) as number } : {}),
            },
          );
          return sendJson(res, 200, {
            ok: true,
            scope,
            ...result,
            ...(skipped.length > 0 ? { skippedTargets: skipped } : {}),
          });
        }
        /**
         * 上传文件并挂为参考文档（REQ-20261118-001）。
         *
         * 必须排在通用 POST 之前分流：`refs/upload` 的 body 是 base64 文件（可达 13MB+），
         * 用本文件的无上限 `readJsonBody` 读它既慢也没有闸门。
         */
        if (method === 'POST' && segs[3] === 'upload') {
          const b = await readEventRefUploadBody(req);
          const scope = scopeFromBody(b);
          return await uploadEventRefDocs({ res, scope, eventRef: id, body: b, authScopes: ctx.authScopes });
        }
        if (method === 'POST' && !segs[3]) {
          const b = await body();
          const scope = scopeFromBody(b);
          /*
           * ★ 显式拒绝而不是静默忽略（REQ-20261207-001 · Q3）：
           * 这个入口引用的是**库里已有文档**，改它的可见性等于改别人的库（A13 红线），
           * 且同一篇可能被多个事件引用 —— 一个事件改档会影响其他事件的可见预期。
           * 静默忽略更糟：调用方以为设置生效了，实际文档档位没变。
           *
           * ★ 允许 `stage`（= 没指定）：三处 refs 入口（建事件 / MCP references / 本路由）
           *   必须同口径。前端若为了统一给每项带 `visibility: 'stage'`，拒掉会让人
           *   以为"参考文档不能加"，而实际只是多传了一个等价于缺省的字段。
           */
          if (b.visibility !== undefined && b.visibility !== 'stage') {
            throw new GovernanceError(
              'REF_VISIBILITY_NOT_ALLOWED',
              '「＋添加」引用的是库里已有文档，不能指定可见性（引用不改变被引文档）；'
                + '如需指定，请改用「上传文件」入口上传这篇文档',
            );
          }
          const docs = Array.isArray(b.docs)
            ? (b.docs as Array<{ sourceScope?: string; group: string; name: string; score?: number }>)
            : [{ group: String(b.group ?? ''), name: String(b.name ?? '') }];
          const result = await addRefs(scope, id, {
            docs,
            addedBy: (str(b.addedBy) as 'ai' | 'manual') ?? 'manual',
            // 跨库引用必须逐库鉴权（缺省不传 = 只允许事件库，由 addRefs 内部按 scope 归一）
            ...(ctx.authScopes ? { tokenScopes: ctx.authScopes } : {}),
          });
          return sendJson(res, 200, { ok: true, scope, ...result });
        }
        if (method === 'DELETE') {
          const scope = scopeFromQuery();
          const refOutcome = await removeRef(scope, id, {
            ...(str(q.get('sourceScope')) ? { sourceScope: str(q.get('sourceScope'))! } : {}),
            group: str(q.get('group')) ?? '',
            name: str(q.get('name')) ?? '',
          });
          return sendJson(res, 200, {
            ok: true,
            scope,
            removed: true,
            /* 本事件上传的文档被移除后，若成了孤立文档则释放可见性指定（回执必须说明） */
            ...(refOutcome.releasedVisibility
              ? { hint: '已移除引用；该文档恢复可检索（它由本事件上传，指定的可见性已释放）' }
              : {}),
          });
        }
      }
    }

    /**
     * GET /governance/docs —— 文档列表**带分类**（分类页列表与批量条的数据源）。
     *
     * 为什么不复用 `/api/doc/list`：那个接口只回 group/name，不含 lifecycle。
     * 前端拿它渲染列表就只能显示"未知分类"，再去逐篇查分类等于 N+1 次调用。
     * 这里直接读分片 + 现算档位，一次返回列表所需的全部字段。
     */
    if (segs[0] === 'docs' && method === 'GET' && !segs[1]) {
      const targets = readTargets(str(q.get('scope')));
      const groupFilter = str(q.get('group'));
      const keyword = (str(q.get('q')) ?? '').toLowerCase();
      const limit = Math.min(Math.max(num(q.get('limit')) ?? 50, 1), 200);
      const offset = Math.max(num(q.get('offset')) ?? 0, 0);
      const now = Date.now();

      /**
       * 时间窗与「新增 / 变更」（REQ-20261204-002）。
       *
       * 解析放这里（视图分支之前）而不是各分支内：视图模式是对每个成员库用**同一组**
       * 过滤条件各跑一次，参数解析必须只有一份，否则视图与单库会给出不同结果。
       *
       * ★ 非法值一律 400，不静默降级成"不过滤"——静默降级会让用户以为筛出了 3 篇，
       *   实际是全库 1161 篇（浏览页 `parseDocFilters` 同一口径）。错误码沿用
       *   `INVALID_SINCE`，`change` 用 `INVALID_CHANGE`（治理模块号段内）。
       */
      const sinceRaw = (str(q.get('since')) ?? '').trim();
      let timeFilter: { since?: { key: SinceKey; fromMs: number }; change?: ChangeKind } | undefined;
      if (sinceRaw) {
        if (!(sinceRaw in SINCE_WINDOWS)) {
          throw new GovernanceError(
            'INVALID_SINCE',
            `since 仅支持 ${Object.keys(SINCE_WINDOWS).join(' | ')}，收到 "${sinceRaw}"`,
          );
        }
        const key = sinceRaw as SinceKey;
        timeFilter = { since: { key, fromMs: now - SINCE_WINDOWS[key] } };
      }
      const changeRaw = (str(q.get('change')) ?? '').trim();
      if (changeRaw) {
        if (changeRaw !== 'new' && changeRaw !== 'updated') {
          throw new GovernanceError(
            'INVALID_CHANGE',
            `change 仅支持 new | updated，收到 "${changeRaw}"`,
          );
        }
        // 只给 change 不给 since 是合法用法（按全部时间筛选新增/变更），不强制成对
        timeFilter = { ...(timeFilter ?? {}), change: changeRaw };
      }
      /*
       * 分类过滤（2026-12-07）：分类页点 wiki/临时/事件 tab 时下发。
       *
       * ★ 必须在服务端做：前端只在取回的 200 条里筛，而带 `since` 时服务端按时间倒序
       *   再切片 —— 时间戳较旧的事件文档会被挤出前 200 条，造成「tab 显示事件 7、
       *   列表 0 条」（真机报障根因）。详见 `buildDocsPayload` 头注释。
       * ★ 与 `change` 互斥使用（前端两个 tab 组各自下发其一），同时给也只按 AND 生效。
       * ★ 非法值 400 而非静默忽略：忽略会让用户以为点的是事件、看到的却是整库。
       */
      const lifecycleRaw = (str(q.get('lifecycle')) ?? '').trim();
      let lifecycleFilter: 'wiki' | 'temp' | 'event' | undefined;
      if (lifecycleRaw) {
        if (lifecycleRaw !== 'wiki' && lifecycleRaw !== 'temp' && lifecycleRaw !== 'event') {
          throw new GovernanceError(
            'INVALID_LIFECYCLE',
            `lifecycle 仅支持 wiki | temp | event，收到 "${lifecycleRaw}"`,
          );
        }
        lifecycleFilter = lifecycleRaw;
      }

      /*
       * 已屏蔽视图（REQ-20261210-002）：`visibility=blocked` 只返回显式屏蔽文档，
       * 由分类页「已屏蔽」tab 使用。其它处调用本列表默认已排除全部 hidden。
       */
      const visibilityRaw = (str(q.get('visibility')) ?? '').trim();
      let visibilityFilter: 'blocked' | undefined;
      if (visibilityRaw) {
        if (visibilityRaw !== 'blocked') {
          throw new GovernanceError(
            'INVALID_VISIBILITY',
            `visibility 仅支持 blocked，收到 "${visibilityRaw}"`,
          );
        }
        visibilityFilter = 'blocked';
      }

      /**
       * 视图分支：逐成员读 → 合并 → 条目带 `scope`。
       *
       * 单成员失败只污染自己的桶（其余库照常返回）：一个库目录缺失
       * 不该让整页变成「加载失败」。
       */
      if (targets.view) {
        const buckets: Array<{ scope: string; total?: number; error?: string }> = [];
        const items: Record<string, unknown>[] = [];
        const lifecycleCounts = { all: 0, wiki: 0, temp: 0, event: 0, blocked: 0 };
        /*
         * 时间维度计数必须**逐成员累加**。只取第一个库的值是这类改动最典型的错：
         * 单库测试全绿，多库合并时数字只反映第一个库（甚至为 0）。
         */
        const changeCounts = { new: 0, updated: 0 };
        let undatedExcluded = 0;
        let total = 0;
        /*
         * 全库最大值逐成员取 max（**不是求和**）：与 `eventsMaxUpdatedAt` 同一条道理 ——
         * 「有没有新东西」是聚合问题，把时间戳相加得到的数无法与任何时间点比较。
         */
        let docsMaxCreatedAt = 0;
        let docsMaxUpdatedAt = 0;
        for (const member of targets.members) {
          try {
            const payload = buildDocsPayload(member, groupFilter, keyword, now, timeFilter, lifecycleFilter, visibilityFilter);
            buckets.push({ scope: member, total: payload.total });
            /*
             * 每库各取 `limit` 条后直接拼接，**不再按总条数二次截断**。
             *
             * 真机踩到的坑：第一库 211 篇 > limit 200 时，按总条数切片会让
             * 后面的成员库**一条都看不到** —— 而用户切视图恰恰是为了看各库。
             * 代价是响应最多 `members × limit` 条（12 × 200，已由 S-01 的成员上限兜住）。
             */
            items.push(...payload.items.slice(0, limit));
            total += payload.total;
            lifecycleCounts.all += payload.lifecycleCounts.all;
            lifecycleCounts.wiki += payload.lifecycleCounts.wiki;
            lifecycleCounts.temp += payload.lifecycleCounts.temp;
            lifecycleCounts.event += payload.lifecycleCounts.event;
            lifecycleCounts.blocked += payload.lifecycleCounts.blocked;
            if (payload.changeCounts) {
              changeCounts.new += payload.changeCounts.new;
              changeCounts.updated += payload.changeCounts.updated;
            }
            undatedExcluded += payload.undatedExcluded ?? 0;
            docsMaxCreatedAt = Math.max(docsMaxCreatedAt, payload.docsMaxCreatedAt);
            docsMaxUpdatedAt = Math.max(docsMaxUpdatedAt, payload.docsMaxUpdatedAt);
          } catch (err) {
            buckets.push({ scope: member, error: (err as Error).message });
          }
        }
        /*
         * 跨库重排（仅时间维度）：`buildDocsPayload` 只在单库内排好序，
         * 逐成员拼接后整体不再有序 —— 必须用与单库**同一个**函数再排一次。
         * 无时间窗时不排：既有视图顺序（成员库序 + 库内分片序）是有意的，不动它。
         */
        if (timeFilter?.since || timeFilter?.change) sortItemsByDocTime(items, timeFilter?.change);
        return sendJson(res, 200, {
          ok: true,
          scope: targets.requested,
          view: targets.view,
          members: targets.members,
          total,
          // 每库已各取 limit 条（见上面的注释）；视图下不支持跨库 offset 偏移
          items,
          lifecycleCounts,
          // 时间维度按成员累加（无 since 时不发该键，保持与旧 daemon 响应同形）
          ...(timeFilter?.since ? { changeCounts, undatedExcluded } : {}),
          /*
           * 全库最大值（逐成员取 max）。**无条件下发**（不像 changeCounts 只在带 since 时给）：
           * 侧栏红点不依赖时间窗参数，且页面首屏没带 since 时也该能判未读。
           * 旧 daemon 无这两个字段 → 前端按「无动态」处理（宁可少提示，不误亮）。
           */
          docsMaxCreatedAt,
          docsMaxUpdatedAt,
          buckets,
          ...(targets.skipped.length > 0 ? { skipped: targets.skipped } : {}),
          ...(targets.truncated ? { truncated: true } : {}),
        });
      }

      const payload = buildDocsPayload(targets.members[0], groupFilter, keyword, now, timeFilter, lifecycleFilter, visibilityFilter);
      return sendJson(res, 200, {
        ok: true,
        scope: targets.requested,
        total: payload.total,
        items: payload.items.slice(offset, offset + limit),
        lifecycleCounts: payload.lifecycleCounts,
        ...(payload.changeCounts ? { changeCounts: payload.changeCounts } : {}),
        ...(payload.undatedExcluded !== undefined ? { undatedExcluded: payload.undatedExcluded } : {}),
        // 与视图分支同口径：无条件下发（侧栏红点不依赖时间窗参数）
        docsMaxCreatedAt: payload.docsMaxCreatedAt,
        docsMaxUpdatedAt: payload.docsMaxUpdatedAt,
      });
    }

    // ─── 查看已屏蔽文档正文（管理员核对用，REQ-20261210-002）───
    if (segs[0] === 'docs' && segs[1] === 'content' && method === 'GET') {
      const scope = scopeFromQuery();
      const group = (str(q.get('group')) ?? '').trim();
      const name = (str(q.get('name')) ?? str(q.get('relation')) ?? '').trim();
      if (!group || !name) {
        throw new GovernanceError('INVALID_CHANGE', 'content 需要 group 与 name');
      }
      /*
       * 只给管理员（路由能力 = knowledge.write）：能解除的人才能看到被屏蔽内容。
       * 普通阅读（`/api/doc/get`、MCP `ki_get_module_info`）仍一律拒绝。
       */
      const r = await executeGetModuleInfoLocal(
        { scope, group, relation: name },
        { noVectorFallback: true, includeHidden: true },
      );
      if (!r.ok) {
        return sendJson(res, 404, { ok: false, error: r.error, ...(r.hint ? { hint: r.hint } : {}) });
      }
      return sendJson(res, 200, { ok: true, scope, group, name, content: r.content });
    }

    // ─── 解除文档屏蔽（REQ-20261210-002：只在页面侧提供，MCP 无此能力）───
    if (segs[0] === 'docs' && segs[1] === 'unblock' && method === 'POST') {
      const b = await body();
      const scope = scopeFromBody(b);
      const group = String(b.group ?? '').trim();
      const name = String(b.name ?? b.relation ?? '').trim();
      if (!group || !name) {
        throw new GovernanceError('INVALID_CHANGE', 'unblock 需要 group 与 name');
      }
      const outcome = await withScopeWriteLock(scope, 'doc-unblock', async () => {
        const doc = loadGroupCache(scope, group);
        const rel = doc?.hot_relations.find((r) => r.text === name);
        if (!doc || !rel) return { kind: 'notFound' as const };
        if (rel.blockedAt === undefined) return { kind: 'notBlocked' as const };
        // `from` 必须在清字段之前算：清完再算会变成 full → full 的空操作，索引一条都不补
        const from = resolveVisibilityOfRelation(scope, rel).mode;
        delete rel.visibilityOverride;
        delete rel.blockedAt;
        delete rel.blockedReason;
        writeGroupCache(scope, group, doc);
        const applied = await applyVisibility({
          scope,
          group,
          relation: name,
          to: 'full',
          from: from === 'hidden' ? 'hidden' : from,
        });
        return { kind: 'ok' as const, applied };
      });
      if (outcome.kind === 'notFound') {
        return sendJson(res, 404, { ok: false, code: 'DOC_NOT_FOUND', error: `文档不存在：${group}/${name}` });
      }
      if (outcome.kind === 'notBlocked') {
        return sendJson(res, 409, { ok: false, code: 'DOC_NOT_BLOCKED', error: `文档未被屏蔽：${group}/${name}` });
      }
      // 补索引要 embedding：走 pending 队列后台消费，不阻塞页面（失败留在诊断文件可重试）
      void scheduleConsume(scope).catch(() => {});
      return sendJson(res, 200, {
        ok: true,
        scope,
        group,
        name,
        applied: outcome.applied,
        hint: outcome.applied.pending.length > 0
          ? '已解除屏蔽，索引重建中（稍后恢复可检索）'
          : '已解除屏蔽，已恢复可检索',
      });
    }

    // ─── 文档搜索（手动添加参考文档）────────────────────
    if (segs[0] === 'docs' && segs[1] === 'search' && method === 'GET') {
      const targets = readTargets(str(q.get('scope')));
      const keyword = str(q.get('q')) ?? '';
      const limit = num(q.get('limit')) ?? 20;
      // 带 eventId 时排除「该事件已关联 / 已加入参考文档」（R31），排除放服务端而非前端
      const eventId = str(q.get('eventId'));
      /*
       * 事件归属库必须先解析一次：
       * 视图分支逐成员搜索时，若把 member 当事件库传给 `searchDocsForAdd`，
       * 非归属库会 `mustFindEvent(member, eventId)` 抛「事件不存在」→ 该成员桶整桶丢失
       * （2026-12-09 修复：视图 + eventId 搜不到跨库文档）。
       */
      let eventScope: string | undefined;
      if (eventId) {
        if (targets.view) {
          const owners = targets.members.filter((member) => findEventIn(readAllEvents(member), eventId));
          if (owners.length === 0) {
            throw new GovernanceError('EVENT_NOT_FOUND', `事件 ${eventId} 不存在`, { eventId });
          }
          if (owners.length > 1) {
            throw new GovernanceError(
              'EVENT_SCOPE_REQUIRED',
              `事件 ${eventId} 在多个成员库中命中（${owners.join('、')}），请切到具体知识库查看`,
              { eventId, scopes: owners },
            );
          }
          eventScope = owners[0];
        } else {
          eventScope = targets.members[0];
        }
      }
      const opts = {
        ...(eventId ? { eventId } : {}),
        ...(eventScope ? { eventScope } : {}),
      };

      if (targets.view) {
        const buckets: Array<{ scope: string; total?: number; error?: string }> = [];
        const hits: Array<Record<string, unknown>> = [];
        for (const member of targets.members) {
          try {
            const found = searchDocsForAdd(member, keyword, limit, opts);
            buckets.push({ scope: member, total: found.length });
            // 每条带来源库：同名文档在成员库里都可能存在，前端/脚本要能区分
            for (const h of found) hits.push({ ...h, scope: member } as unknown as Record<string, unknown>);
          } catch (err) {
            buckets.push({ scope: member, error: (err as Error).message });
          }
        }
        return sendJson(res, 200, {
          ok: true,
          scope: targets.requested,
          view: targets.view,
          members: targets.members,
          hits,
          buckets,
          ...(targets.skipped.length > 0 ? { skipped: targets.skipped } : {}),
          ...(targets.truncated ? { truncated: true } : {}),
        });
      }

      return sendJson(res, 200, {
        ok: true,
        scope: targets.requested,
        // 单库也补 scope：前端统一按「来源库 + group + name」去重 / 展示，不再靠猜
        hits: searchDocsForAdd(targets.members[0], keyword, limit, opts)
          .map((h) => ({ ...h, scope: targets.members[0] })),
      });
    }

    // ─── 记忆（REQ-20261224-004）────────────────────────────
    if (segs[0] === 'memories') {
      // 单条读取（深链 ?scope=&id= 用）：按 id 在物理库或视图成员库中定位
      if (
        method === 'GET' && segs[1] && !segs[2]
        && !['activities', 'wiki-candidates', 'export'].includes(segs[1])
      ) {
        const id = decodeURIComponent(segs[1]);
        const targets = readTargets(str(q.get('scope')));
        for (const member of targets.members) {
          try {
            const memory = listMemories(member).find((m) => m.id === id);
            if (memory) return sendJson(res, 200, { ok: true, scope: member, memory });
          } catch { /* 单成员失败继续 */ }
        }
        return sendJson(res, 404, { ok: false, code: 'MEMORY_NOT_FOUND', error: '记忆不存在或已被删除' });
      }
      /** 请求体 → 记忆草稿（POST/PATCH 共用，避免两处字段映射漂移） */
      const readMemoryDraft = (b: Record<string, unknown>): MemoryDraft => ({
        title: String(b.title ?? ''),
        anchor: String(b.anchor ?? ''),
        content: String(b.content ?? ''),
        keywords: Array.isArray(b.keywords) ? (b.keywords as string[]) : [],
        associations: Array.isArray(b.associations) ? (b.associations as MemoryDraft['associations']) : [],
      });
      /** 审计字段（actor/via）来自请求时做长度裁剪，避免超长字符串污染变动流水 */
      const auditFields = (src: Record<string, unknown>): { actor: string; via: string } => {
        const clamp = (v: unknown, fallback: string): string => {
          const s = typeof v === 'string' ? v.trim() : '';
          return s ? s.slice(0, 80) : fallback;
        };
        return { actor: clamp(src.actor, '管理员'), via: clamp(src.via, 'Web 记忆页') };
      };
      /** 单成员记忆查询（单库与视图分支共用，避免查询/过滤逻辑双份） */
      const queryMemberMemories = async (
        member: string,
        query: string,
        anchor: string | undefined,
      ): Promise<{ items: ReturnType<typeof listMemories>; mode: 'hybrid' | 'fulltext'; degradedReason?: string }> => {
        if (query) return searchMemories(member, query, anchor);
        const list = listMemories(member);
        return {
          items: anchor ? list.filter((m) => m.anchor === anchor) : list,
          mode: 'hybrid' as const,
        };
      };

      // 列表 / 检索：视图下只读聚合成员库记忆（P-07），物理库返回本库
      if (method === 'GET' && !segs[1]) {
        await getSharedOperationCoordinator().submit(
          { operation: 'memory-list-api', params: { scope: str(q.get('scope')) ?? 'default' } },
          async () => {
        const targets = readTargets(str(q.get('scope')));
        const query = str(q.get('q')) ?? '';
        const anchor = str(q.get('anchor'));
        // 轻量计数（侧栏徽标用）：只返回条数，不下发全量记忆/历史，避免轮询拉全表
        if (q.get('count') === '1') {
          const counted = await Promise.all(targets.members.map(async (member) => {
            try { return { member, total: (await queryMemberMemories(member, query, anchor)).items.length } as const; }
            catch (err) { return { member, error: (err as Error).message } as const; }
          }));
          let total = 0;
          const errors: Array<{ scope: string; error: string }> = [];
          for (const c of counted) {
            if ('error' in c && typeof c.error === 'string') errors.push({ scope: c.member, error: c.error });
            else if ('total' in c) total += c.total ?? 0;
          }
          return sendJson(res, 200, {
            ok: true,
            scope: targets.requested,
            total,
            ...(targets.view ? { view: targets.view, members: targets.members } : {}),
            ...(errors.length > 0 ? { buckets: errors } : {}),
            ...(targets.skipped.length > 0 ? { skipped: targets.skipped } : {}),
          });
        }
        if (targets.view) {
          // 各成员互相独立：并行查询并保持原始成员顺序（串行会让视图延迟 × 成员数）
          const settled = await Promise.all(targets.members.map(async (member) => {
            try {
              const result = await queryMemberMemories(member, query, anchor);
              return { member, result };
            } catch (err) {
              return { member, error: (err as Error).message };
            }
          }));
          const items: unknown[] = [];
          const buckets: Array<{ scope: string; total?: number; error?: string }> = [];
          const degradedReasons: string[] = [];
          let mode: 'hybrid' | 'fulltext' = 'hybrid';
          for (const entry of settled) {
            if ('error' in entry) {
              buckets.push({ scope: entry.member, error: entry.error });
              continue;
            }
            const result = entry.result;
            if (result.mode === 'fulltext') mode = 'fulltext';
            if ('degradedReason' in result && result.degradedReason) degradedReasons.push(`${entry.member}: ${result.degradedReason}`);
            const withScope = result.items.map((m) => ({ ...m, scope: entry.member }));
            items.push(...withScope);
            buckets.push({ scope: entry.member, total: withScope.length });
          }
          return sendJson(res, 200, {
            ok: true,
            scope: targets.requested,
            view: targets.view,
            members: targets.members,
            searchMode: mode,
            ...(degradedReasons.length > 0 ? { degradedReason: degradedReasons.join('；') } : {}),
            items,
            buckets,
            ...(targets.skipped.length > 0 ? { skipped: targets.skipped } : {}),
            ...(targets.truncated ? { truncated: true } : {}),
          });
        }
        const scope = targets.members[0];
        const result = await queryMemberMemories(scope, query, anchor);
        return sendJson(res, 200, {
          ok: true,
          scope: targets.requested,
          searchMode: result.mode,
          ...('degradedReason' in result && result.degradedReason ? { degradedReason: result.degradedReason } : {}),
          items: result.items,
        });
          },
          [str(q.get('scope')) ?? 'default'],
          'read',
        );
        return true;
      }

      // 导出记忆包（2026-12-25）：按 memories/ 契约打 zip（与 ki export 同一序列化）
      if (segs[1] === 'export' && method === 'GET') {
        const scope = scopeFromQuery();
        assertNotScopeView(scope, 'memory-export');
        try {
          const records = readMemories(scope);
          const entries = buildMemoryPackEntries(records);
          const zip = createMemoryZip(entries);
          const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..+$/, '').replace('T', '-');
          const fileName = `memories-${scope.replace(/[^a-zA-Z0-9_-]/g, '_') || 'scope'}-${stamp}.zip`;
          res.writeHead(200, {
            'Content-Type': 'application/zip',
            'Content-Length': String(zip.length),
            'Content-Disposition': `attachment; filename="${fileName}"`,
            'Cache-Control': 'no-store',
          });
          res.end(zip);
          return true;
        } catch (err) {
          if (err instanceof MemoryArchiveError) {
            throw new MemoryError(
              err.code === 'ARCHIVE_TOO_LARGE' ? 'MEMORY_ARCHIVE_TOO_LARGE' : 'MEMORY_WRITE_FAILED',
              err.message,
              err.code === 'ARCHIVE_TOO_LARGE' ? 413 : 500,
            );
          }
          throw err;
        }
      }

      // 导入记忆包（2026-12-25）：上传 zip / tar.gz（base64），按稳定 id 幂等合并（与 ki import 同一 importMemoryPack）
      if (segs[1] === 'import' && method === 'POST') {
        // 体积闸（新端点必须自带上限）：zip 16MB + base64 膨胀 4/3 + JSON 外壳余量
        let b: Record<string, unknown>;
        try {
          const raw = await readApiJsonBody(req, Math.ceil(MAX_ARCHIVE_BYTES * 4 / 3) + 256 * 1024);
          b = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
        } catch (err) {
          const code = (err as Error).message;
          if (/too large/i.test(code)) {
            throw new MemoryError(
              'MEMORY_ARCHIVE_TOO_LARGE',
              `导入文件超过上限 ${(MAX_ARCHIVE_BYTES / 1024 / 1024).toFixed(0)} MB`,
              413,
            );
          }
          throw new MemoryError('MEMORY_VALIDATION', '请求体无法解析（应为 JSON）', 400);
        }
        const scope = scopeFromBody(b);
        const via = typeof b.via === 'string' && b.via.trim() ? b.via.trim().slice(0, 80) : 'Web 记忆页导入';
        const actor = typeof b.actor === 'string' && b.actor.trim() ? b.actor.trim().slice(0, 80) : '管理员';
        const fileName = typeof b.fileName === 'string' ? b.fileName.trim() : '';
        const b64 = typeof b.contentBase64 === 'string' ? b.contentBase64 : '';
        if (!fileName || !b64) {
          throw new MemoryError('MEMORY_VALIDATION', '缺少导入文件（需要 fileName 与 contentBase64）', 400);
        }
        const compact = b64.replace(/\s+/g, '');
        if (compact.length === 0 || compact.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(compact)) {
          throw new MemoryError('MEMORY_VALIDATION', '导入文件内容不是合法 base64', 400);
        }
        const buf = Buffer.from(compact, 'base64');
        if (buf.length === 0) throw new MemoryError('MEMORY_VALIDATION', '导入文件为空', 400);
        if (buf.length > MAX_ARCHIVE_BYTES) {
          throw new MemoryError(
            'MEMORY_ARCHIVE_TOO_LARGE',
            `导入文件超过上限 ${(MAX_ARCHIVE_BYTES / 1024 / 1024).toFixed(0)} MB`,
            413,
          );
        }
        assertNotScopeView(scope, 'memory-import');
        let entries;
        try {
          entries = unpackMemoryArchive(fileName, buf);
        } catch (err) {
          if (err instanceof MemoryArchiveError) {
            if (err.code === 'ARCHIVE_TOO_LARGE') {
              throw new MemoryError('MEMORY_ARCHIVE_TOO_LARGE', err.message, 413);
            }
            throw new MemoryError('MEMORY_VALIDATION', err.message, 400);
          }
          throw err;
        }
        let resolved: ReturnType<typeof resolveMemoryPackSource>;
        try {
          resolved = resolveMemoryPackSource(entries);
        } catch (err) {
          if (err instanceof MemoryArchiveError) {
            throw new MemoryError('MEMORY_VALIDATION', err.message, 400);
          }
          throw err;
        }
        if (!resolved.markerOk) {
          throw new MemoryError(
            'MEMORY_VALIDATION',
            `压缩包内未找到有效的 ${MEMORY_DIR_NAME}/${MEMORY_DIR_MARKER_FILE} 标记文件（kind=ki-memory-directory）；请使用「导出记忆」生成的压缩包`,
            400,
          );
        }
        const pack = loadMemoryPackFromSource(resolved.source);
        const summary = await withScopeWriteLock(scope, 'memory-import', () =>
          importMemoryPack(scope, pack, { via, actor }),
        );
        return sendJson(res, 200, {
          ok: true,
          scope,
          created: summary.created,
          updated: summary.updated,
          unchanged: summary.unchanged,
          unresolvedAssociations: summary.unresolvedAssociations,
          errors: summary.errors,
        });
      }

      // 新建
      if (method === 'POST' && !segs[1]) {
        const b = await body();
        const scope = scopeFromBody(b);
        const memory = await createMemory(scope, readMemoryDraft(b), auditFields(b));
        return sendJson(res, 200, { ok: true, scope, memory });
      }

      // 记忆详情打开计数（REQ-20261225-003 · S-04）：POST /:id/use → recordMemoryUse（5 分钟防刷）
      // 视图只读聚合不计数（返回 counted:false，不报错）；只读 Token 允许（只写使用计数元数据）
      if (segs[1] && segs[2] === 'use' && method === 'POST') {
        const id = decodeURIComponent(segs[1]);
        const b = await body();
        const requested = String(b.scope ?? q.get('scope') ?? 'default').trim() || 'default';
        assertScope(requested);
        await getSharedOperationCoordinator().submit(
          { operation: 'memory-use-api', params: { scope: requested } },
          async () => {
            const targets = readTargets(requested);
            if (targets.view) {
              sendJson(res, 200, { ok: true, scope: targets.requested, view: targets.view, id, counted: false });
              return;
            }
            const scope = targets.members[0] ?? requested;
            const rec = readMemories(scope).find((m) => m.id === id);
            if (!rec) throw new MemoryError('MEMORY_NOT_FOUND', '记忆不存在或已被删除', 404);
            const key = rec.relationKey || id;
            recordMemoryUse(scope, [key]);
            const heat = computeMemoryHeats(scope, [rec]).get(key) ?? 'unused';
            sendJson(res, 200, { ok: true, scope, id, counted: true, heat });
          },
          [requested],
          'read',
        );
        return true;
      }

      // 编辑 / 删除（/:id）；子资源名不可当作记忆 id
      if (segs[1] && (method === 'PATCH' || method === 'PUT' || method === 'DELETE')) {
        const id = decodeURIComponent(segs[1]);
        if (id === 'activities' || id === 'wiki-candidates' || id === 'export' || id === 'import') return false;
        if (method === 'DELETE') {
          // 与 POST/PATCH 同口径：body 优先，其次 query，缺省 default（避免调用方把 scope 放 body 时误删 default 库）
          const b = await body();
          const scope = scopeFromBody(b);
          const memory = await deleteMemory(scope, id, {
            ...auditFields({ actor: b.actor ?? q.get('actor'), via: b.via ?? q.get('via') }),
          });
          return sendJson(res, 200, { ok: true, scope, memory });
        }
        const b = await body();
        const scope = scopeFromBody(b);
        const result = await updateMemory(scope, id, readMemoryDraft(b), auditFields(b));
        return sendJson(res, 200, { ok: true, scope, ...result });
      }

      // 变动记录（视图只读聚合）；读车道与列表接口同口径（导入/长任务期间不排队）
      if (segs[1] === 'activities' && method === 'GET') {
        await getSharedOperationCoordinator().submit(
          { operation: 'memory-activities-api', params: { scope: str(q.get('scope')) ?? 'default' } },
          async () => {
            const targets = readTargets(str(q.get('scope')));
            if (targets.view) {
              const items: unknown[] = [];
              for (const member of targets.members) {
                try { items.push(...listActivities(member)); } catch { /* 单成员失败跳过 */ }
              }
              items.sort((a, b) => ((b as { time: number }).time ?? 0) - ((a as { time: number }).time ?? 0));
              sendJson(res, 200, { ok: true, scope: targets.requested, view: targets.view, members: targets.members, items });
              return;
            }
            const scope = targets.members[0];
            sendJson(res, 200, { ok: true, scope: targets.requested, items: listActivities(scope) });
          },
          [str(q.get('scope')) ?? 'default'],
          'read',
        );
        return true;
      }

      // 关联 wiki 候选（排除记忆组，按名称/Group 匹配）；视图下聚合成员库候选
      if (segs[1] === 'wiki-candidates' && method === 'GET') {
        await getSharedOperationCoordinator().submit(
          { operation: 'memory-wiki-candidates-api', params: { scope: str(q.get('scope')) ?? 'default' } },
          async () => {
            const targets = readTargets(str(q.get('scope')));
            const keyword = str(q.get('q')) ?? '';
            const items: Array<{ group: string; relation: string; scope?: string }> = [];
            const seen = new Set<string>();
            for (const member of targets.members) {
              try {
                for (const c of listWikiCandidates(member, keyword)) {
                  const key = `${member}\u0000${c.group}\u0000${c.relation}`;
                  if (seen.has(key)) continue;
                  seen.add(key);
                  items.push(targets.view ? { ...c, scope: member } : c);
                  if (items.length >= 50) break;
                }
              } catch { /* 单成员失败跳过，其余成员照常返回 */ }
              if (items.length >= 50) break;
            }
            sendJson(res, 200, {
              ok: true,
              scope: targets.requested,
              ...(targets.view ? { view: targets.view, members: targets.members } : {}),
              items,
            });
          },
          [str(q.get('scope')) ?? 'default'],
          'read',
        );
        return true;
      }

      return false;
    }

    // ─── 回收站 ─────────────────────────────────────────
    if (segs[0] === 'trash') {
      if (method === 'GET' && !segs[1]) {
        const targets = readTargets(str(q.get('scope')));
        const reason = str(q.get('reason'));
        const limit = num(q.get('limit')) ?? 50;
        const offset = num(q.get('offset')) ?? 0;
        const query = {
          ...(reason ? { reason: reason as never } : {}),
          limit,
          offset,
        };

        /**
         * 视图分支：逐成员列回收站 → 合并。
         *
         * **不返回单一 `settings`**：各库保留天数可能不同，取哪个都是撒谎；
         * 视图下前端的设置入口本来就禁用（写请求 409）。
         */
        if (targets.view) {
          const buckets: Array<{ scope: string; total?: number; error?: string }> = [];
          const settingsByScope: Array<{ scope: string; settings: unknown }> = [];
          const items: Array<Record<string, unknown>> = [];
          let total = 0;
          for (const member of targets.members) {
            try {
              const result = listTrash(member, { ...query, offset: 0 });
              buckets.push({ scope: member, total: result.total });
              settingsByScope.push({ scope: member, settings: readTrashSettings(member) });
              // groupSnapshot 只在磁盘上有意义：下发前压成 docCount / groupCount（契约形状）
              items.push(...result.items.map(({ dir, groupSnapshot, ...rest }) => ({
                ...rest,
                ...(groupSnapshot
                  ? { docCount: groupSnapshot.docCount, groupCount: groupSnapshot.groups.length }
                  : {}),
              }) as unknown as Record<string, unknown>));
              total += result.total;
            } catch (err) {
              buckets.push({ scope: member, error: (err as Error).message });
            }
          }
          return sendJson(res, 200, {
            ok: true,
            scope: targets.requested,
            view: targets.view,
            members: targets.members,
            total,
            // 每库已各取 limit 条（与 /docs 同口径）；视图下不支持跨库 offset 偏移
            items,
            settingsByScope,
            buckets,
            ...(targets.skipped.length > 0 ? { skipped: targets.skipped } : {}),
            ...(targets.truncated ? { truncated: true } : {}),
          });
        }

        const scope = targets.members[0];
        const result = listTrash(scope, query);
        return sendJson(res, 200, {
          ok: true,
          scope: targets.requested,
          total: result.total,
          items: result.items.map(({ dir, groupSnapshot, ...rest }) => ({
            ...rest,
            ...(groupSnapshot
              ? { docCount: groupSnapshot.docCount, groupCount: groupSnapshot.groups.length }
              : {}),
          })),
          settings: readTrashSettings(scope),
        });
      }

      /*
       * 回收站条目正文（删除时的快照）。
       *
       * 为什么不能复用 `/api/doc/get`：文档进站时已从 KB 摘除（正文只剩 `.trash/…/content.md`），
       * doc/get 会直接 404「未匹配到有效路径」。这里读的是快照，不是知识库当前内容。
       *
       * `dirName` 必须过 `isSafeTrashDirName`：它是单段目录名，未校验时 `../` 会逃出
       * `.trash/`，把本端点变成「任意 content.md 读取」（事件 #80）。
       */
      if (segs[1] === 'content' && method === 'GET') {
        const scope = scopeFromQuery();
        const group = str(q.get('group')) ?? '';
        const dirName = str(q.get('dirName')) ?? str(q.get('dir_name')) ?? '';
        /*
         * group 自己也要判：`readTrashItem` 内部用 `safeGroupSegments` 兜底，
         * 但它是**抛错**（会被下面 catch 成 409「条目损坏」）—— 那是误报，
         * 非法 group 是请求错误（400），不是数据坏掉。
         *
         * ⚠ 这里**不能**用 `path.isAbsolute`：本函数顶部的 `const path = url.pathname…`
         * 把 `node:path` 模块遮蔽了（`path` 此刻是字符串）→ 调 `.isAbsolute` 直接 TypeError（500）。
         * 绝对路径用平台无关的字面判定（POSIX `/`、UNC `\\`、Windows 盘符）。
         */
        if (!group.trim()
          || /^[\\/]/.test(group)
          || /^[A-Za-z]:[\\/]/.test(group)
          || group.split(/[\\/]/).some((seg) => seg === '..' || seg === '.' || seg === '')) {
          return sendJson(res, 400, { ok: false, code: 'TRASH_BAD_GROUP', error: `非法的 Group 路径：${group}` });
        }
        if (!isSafeTrashDirName(dirName)) {
          return sendJson(res, 400, { ok: false, code: 'TRASH_BAD_DIRNAME', error: `非法的回收站条目名：${dirName}` });
        }
        let found: ReturnType<typeof readTrashItem>;
        try {
          found = readTrashItem(scope, group, dirName);
        } catch (err) {
          // meta.json 损坏：条目坏掉是既定事实，别报成 500（页面要能说清"这篇读不了"）
          return sendJson(res, 409, { ok: false, scope, code: 'TRASH_CORRUPTED', error: (err as Error).message });
        }
        if (!found) {
          return sendJson(res, 404, { ok: false, scope, code: 'TRASH_NOT_FOUND', error: '回收站条目不存在（可能已被恢复或彻底删除）' });
        }
        if (found.item.kind === 'group') {
          return sendJson(res, 400, {
            ok: false, scope, code: 'TRASH_GROUP_NO_CONTENT',
            error: '分组条目没有单篇正文，请先「恢复整组」再从知识库查看',
          });
        }
        return sendJson(res, 200, {
          ok: true,
          scope,
          group,
          dirName,
          name: found.item.name,
          content: found.content,
          // 空串不是错误：正文缺失的历史条目照样能点开，页面据 empty 给「快照里没有正文」的说明
          empty: found.content.length === 0,
          sizeBytes: found.item.sizeBytes,
          hasAssets: found.item.hasAssets,
          reason: found.item.reason,
          deletedAt: found.item.deletedAt,
          expiresAt: found.item.expiresAt,
          ttlDays: found.item.ttlDays,
        });
      }

      if (segs[1] === 'restore' && method === 'POST') {
        const b = await body();
        const scope = scopeFromBody(b);
        const group = String(b.group ?? '');
        const dirName = String(b.dirName ?? b.dir_name ?? '');
        /*
         * 纵深防御：视图下回收站列表恒为空，正常入口点不到「恢复」；
         * 但直接调 API 仍可能带视图名。视图不是库，一律拒。
         */
        assertNotScopeView(scope, 'trash-restore');
        // 目录名来自请求体，未校验时 `../` 会落到 `.trash/` 之外（事件 #80）
        if (!isSafeTrashDirName(dirName)) {
          return sendJson(res, 400, { ok: false, scope, code: 'TRASH_BAD_DIRNAME', error: `非法的回收站条目名：${dirName}` });
        }
        /*
         * 必须持 scope 写锁（REQ-20261123-005 · S04）：组恢复要写树 + N 篇 KB + N 份分片，
         * 与并发写入强冲突；文档恢复一并纳入（行为不变，只是并发时排队）。
         * 分派在 `restoreAnyFromTrash` 里按条目 kind 走，端点与坐标都不变。
         */
        const outcome = await withScopeWriteLock(scope, 'trash-restore', async () => restoreAnyFromTrash({
          scope,
          group,
          dirName,
          ...(str(b.targetLifecycle) ? { targetLifecycle: str(b.targetLifecycle) as 'wiki' | 'temp' } : {}),
        }));
        // 恢复后索引重建入 pending 队列，这里统一触发一次消费（否则恢复的记忆/文档只能等下次写入或重启）
        if (outcome.ok) void scheduleConsume(scope).catch(() => {});
        return outcome.ok
          ? sendJson(res, 200, { ...outcome, scope })
          : sendJson(res, httpStatusFor(outcome.code), { ok: false, scope, code: outcome.code, error: outcome.error });
      }

      if (segs[1] === 'purge' && method === 'POST') {
        const b = await body();
        const scope = scopeFromBody(b);
        assertNotScopeView(scope, 'trash-purge');
        const group = String(b.group ?? '');
        const dirName = String(b.dirName ?? b.dir_name ?? '');
        /*
         * ⚠ 这一处曾可删宿主机任意目录（事件 #80）：`removeTrashItem` 内部先 existsSync
         * 再 `rmSync(recursive)`，而 `path.join` 会把 `../../` 归一化掉。
         */
        if (!isSafeTrashDirName(dirName)) {
          return sendJson(res, 400, { ok: false, scope, code: 'TRASH_BAD_DIRNAME', error: `非法的回收站条目名：${dirName}` });
        }
        const removed = removeTrashItem(scope, group, dirName);
        return removed
          ? sendJson(res, 200, { ok: true, scope, purged: true })
          : sendJson(res, 404, { ok: false, code: 'TRASH_NOT_FOUND', error: '回收站条目不存在' });
      }

      if (segs[1] === 'sweep' && method === 'POST') {
        const b = await body();
        const scope = scopeFromBody(b);
        const result = purgeExpired({ scope, dryRun: b.dryRun === true || b.dry_run === true });
        return sendJson(res, 200, { ok: true, scope, ...result });
      }

      if (segs[1] === 'settings') {
        /**
         * ⚠ body 只能读一次：`readJsonBody` 是流消费，第二次调用时请求已 end，
         * 监听器永远不会触发 ⇒ Promise 悬住、连接挂死（PUT 之前就是这么写的）。
         */
        const b = await body();
        const scope = method === 'GET' ? scopeFromQuery() : scopeFromBody(b);
        if (method === 'GET') {
          return sendJson(res, 200, { ok: true, scope, settings: readTrashSettings(scope), options: TRASH_KEEP_DAYS });
        }
        if (method === 'PUT') {
          // 与 presets 同因：回收站设置也走 writeGovernance（walWrite 会建目录），不经写锁
          assertNotScopeView(scope, 'trash-settings');
          const validated = validateTrashSettings({
            ...(num(b.keepDays) !== undefined ? { keepDays: num(b.keepDays) as never } : {}),
            ...(str(b.expireAction) ? { expireAction: str(b.expireAction) as never } : {}),
          });
          if (!validated.ok) return sendJson(res, 400, { ok: false, code: 'TRASH_SETTINGS_INVALID', error: validated.message });
          return sendJson(res, 200, { ok: true, scope, settings: writeTrashSettings(scope, validated.value) });
        }
      }
    }

    // ─── 诊断与计数 ─────────────────────────────────────
    if (segs[0] === 'diagnostics' && method === 'GET') {
      const targets = readTargets(str(q.get('scope')));
      /** 诊断文件损坏时按空处理：诊断页不能因为一个坏文件打不开 */
      const readFailures = (s: string): FailureFile => {
        try {
          const raw = readJson<FailureFile>(failureFilePath(s));
          if (raw && Array.isArray(raw.items)) return raw;
        } catch { /* 损坏即空 */ }
        return { version: 1, items: [] };
      };

      if (targets.view) {
        const buckets: Array<Record<string, unknown>> = [];
        const pendingItems: Array<Record<string, unknown>> = [];
        const failureItems: Array<Record<string, unknown>> = [];
        const emptyContent: Array<Record<string, unknown>> = [];
        let pendingTotal = 0;
        let trashTotal = 0;
        let scanned = 0;
        for (const member of targets.members) {
          try {
            const failures = readFailures(member);
            // 只遍历一次回收站目录：total 与实际条目必须来自同一份快照
            const trash = listTrash(member, { limit: 200 });
            const pending = { count: pendingCount(member), items: listPending(member) };
            buckets.push({ scope: member, pending: pending.count, failures: failures.items.length, trash: trash.total });
            pendingTotal += pending.count;
            for (const i of pending.items) pendingItems.push({ ...i, scope: member } as unknown as Record<string, unknown>);
            for (const i of failures.items) failureItems.push({ ...i, scope: member } as unknown as Record<string, unknown>);
            trashTotal += trash.total;
            scanned += trash.items.length;
            // 只对 doc 条目判「正文缺失」：空组快照本来就没有正文，否则每次诊断都报假告警。
            // 判据用 hasContent（读 content.md），**不能**用 sizeBytes===0 —— 它是入站瞬间的
            // 目录字节快照，正文入站后丢失时该值仍是旧值 >0，会漏报（事件 #81）
            for (const item of trash.items.filter((i) => i.kind !== 'group' && i.hasContent === false)) {
              emptyContent.push({ scope: member, group: item.group, name: item.name, dirName: item.dirName, reason: item.reason });
            }
          } catch (err) {
            buckets.push({ scope: member, error: (err as Error).message });
          }
        }
        return sendJson(res, 200, {
          ok: true,
          scope: targets.requested,
          view: targets.view,
          members: targets.members,
          pending: { count: pendingTotal, items: pendingItems },
          failures: { version: 1, items: failureItems },
          trash: { total: trashTotal, emptyContent, scanned },
          buckets,
          ...(targets.skipped.length > 0 ? { skipped: targets.skipped } : {}),
          ...(targets.truncated ? { truncated: true } : {}),
        });
      }

      const scope = targets.members[0];
      // 只遍历一次回收站目录：total 与实际条目必须来自同一份快照，否则两次数值可能不一致
      const trash = listTrash(scope, { limit: 200 });
      return sendJson(res, 200, {
        ok: true,
        scope: targets.requested,
        pending: { count: pendingCount(scope), items: listPending(scope) },
        failures: readFailures(scope),
        trash: {
          total: trash.total,
          /**
           * 正文缺失的条目（challenger C1）：快照里没有正文时，恢复只会写进空串。
           * 判据是 `hasContent`（listTrash 现读 content.md 得出），**不是** `sizeBytes === 0`
           * —— 后者是入站瞬间的目录字节快照，入站后正文丢失的条目仍是旧值 >0（事件 #81）。
           */
          emptyContent: trash.items
            // 组条目排除在外：空组快照本来就没有正文，不该被当成「坏条目」
            .filter((item) => item.kind !== 'group' && item.hasContent === false)
            .map((item) => ({ group: item.group, name: item.name, dirName: item.dirName, reason: item.reason })),
          /** `emptyContent` 只扫最近 200 条（limit 上限），更老的条目可能未覆盖 */
          scanned: trash.items.length,
        },
      });
    }

    if (segs[0] === 'counts' && method === 'GET') {
      const targets = readTargets(str(q.get('scope')), str(q.get('scopes')));
      const sum = {
        docs: 0, eventsOpen: 0, eventsClosed: 0, eventsArchived: 0, trash: 0, pendingIndex: 0, eventsMaxUpdatedAt: 0,
        docsMaxCreatedAt: 0, docsMaxUpdatedAt: 0,
      };

      // 视图 / 显式多库分支：逐成员累加。侧栏 badge 与分类页头部同源，两处口径不能各算一套。
      if (isAggregateTargets(targets)) {
        const buckets: Array<Record<string, unknown>> = [];
        for (const member of targets.members) {
          try {
            /*
             * 文档数 + 两个时间戳一次遍历算出（`summarizeDocsTime`）。
             * ★ 与分类页列表共用同一个 `changeKindOf` 判定 —— 红点亮的 tab 与
             *   点进去能看到的文档必须是同一批，两套口径会立刻出现"亮了但找不到"。
             */
            const docStats = summarizeDocsTime(member);
            const events = readAllEvents(member);
            const row = {
              scope: member,
              docs: docStats.docs,
              ...countEventBuckets(events),
              /**
               * 最近一次事件改动的时间戳（2026-11-25）：侧栏「事件」红点的判据。
               * 与 `eventsOpen` 同一批 `readAllEvents` 结果上算，**零额外磁盘 I/O**；
               * 视图取各成员最大值 —— 「有没有新动态」是聚合问题，求和没有意义。
               */
              eventsMaxUpdatedAt: maxUpdatedAt(events),
              docsMaxCreatedAt: docStats.maxCreatedAt,
              docsMaxUpdatedAt: docStats.maxUpdatedAt,
              trash: listTrash(member).total,
              pendingIndex: pendingCount(member),
            };
            buckets.push(row);
            sum.docs += row.docs;
            sum.eventsOpen += row.eventsOpen;
            sum.eventsClosed += row.eventsClosed;
            sum.eventsArchived += row.eventsArchived;
            sum.eventsMaxUpdatedAt = Math.max(sum.eventsMaxUpdatedAt, row.eventsMaxUpdatedAt);
            sum.docsMaxCreatedAt = Math.max(sum.docsMaxCreatedAt, row.docsMaxCreatedAt);
            sum.docsMaxUpdatedAt = Math.max(sum.docsMaxUpdatedAt, row.docsMaxUpdatedAt);
            sum.trash += row.trash;
            sum.pendingIndex += row.pendingIndex;
          } catch (err) {
            // 单成员失败只降级自己：侧栏宁可少一个库的数字，也不要整块变 0
            buckets.push({ scope: member, error: (err as Error).message });
          }
        }
        return sendJson(res, 200, {
          ok: true,
          scope: targets.requested,
          ...(targets.view ? { view: targets.view } : {}),
          ...(targets.multi ? { multi: true } : {}),
          members: targets.members,
          ...sum,
          buckets,
          ...(targets.skipped.length > 0 ? { skipped: targets.skipped } : {}),
          ...(targets.truncated ? { truncated: true } : {}),
        });
      }

      const scope = targets.members[0];
      // 文档数 + 两个时间戳一次遍历（与视图分支同一个函数，口径不会分叉）
      const docStats = summarizeDocsTime(scope);
      const events = readAllEvents(scope);
      return sendJson(res, 200, {
        ok: true,
        scope: targets.requested,
        docs: docStats.docs,
        ...countEventBuckets(events),
        // 与视图分支同口径（见上方注释）：侧栏红点判据，业务上「最近改动」
        eventsMaxUpdatedAt: maxUpdatedAt(events),
        docsMaxCreatedAt: docStats.maxCreatedAt,
        docsMaxUpdatedAt: docStats.maxUpdatedAt,
        trash: listTrash(scope).total,
        pendingIndex: pendingCount(scope),
      });
    }

    return false;
  } catch (err) {
    fail(res, err);
    return true;
  }
}

/** 诊断文件路径（供外部测试与页面复用） */
export function governanceDiagnosticsPath(scope: string): string {
  return failureFilePath(scope);
}
