/**
 * event-refs.ts —— 对话「引用事件」的解析、授权与事件代码根（REQ-20261217-003 · S-01）
 *
 * 三条职责：
 *   1. `parseEventRefs`：请求体 `eventRefs` 的形状 / 条数 / 去重校验（纯函数，可直测）；
 *   2. `resolveEventRefs`：以会话 scope 为界（会话本身或视图成员）校验事件存在与授权，
 *      补齐标题 / 类型 / 阶段 / 收口状态（`ResolvedEventRef`）供快照与工具面共用；
 *   3. `resolveEventTurnCodeRoots`：本轮引用事件的源码可读根——复用事件分析同一套
 *      `prepareEventWorkspace` + `resolveEventRootContext`（「AI 分析用哪个根就用哪个」）。
 *
 * ⚠️ 与文档引用（`refs`）并行、互不嵌套：`ChatEventRef` 只有事件身份，没有正文。
 */

import type { ChatEventRef } from './chat-contract.js';
import { CHAT_EVENT_REF_MAX_COUNT } from './chat-contract.js';
import type { ChatCodeRoot, ChatCodeRootsResult } from './code-tools-types.js';
import type { KiConfig } from '../config.js';
import { loadConfig } from '../config.js';
import { isScopeAccessAllowed } from '../scope-access.js';
import { readViews } from '../scope-view.js';
import { findEventIn, readAllEvents } from '../events/store.js';
import { getType } from '../events/type-service.js';
import { prepareEventWorkspace } from '../events/workspace-service.js';
/**
 * 分析活跃查询（延迟导入，避免 tool-loop → event-refs → analysis-runner → tool-loop 的初始化循环）。
 * 分析进行中时不允许聊天轮次切换事件工作区的提交（与追问 / 沉淀调用方同口径）。
 */
let analysisActiveLookup: ((scope: string, eventId: string) => boolean) | null | undefined;
async function isAnalysisActiveSafe(scope: string, eventId: string): Promise<boolean> {
  if (analysisActiveLookup === undefined) {
    try {
      const mod = await import('../events/analysis-runner.js');
      analysisActiveLookup = mod.isAnalysisActive;
    } catch {
      analysisActiveLookup = null;
    }
  }
  return analysisActiveLookup ? analysisActiveLookup(scope, eventId) : false;
}
import { resolveEventRootContext } from '../events/event-code-roots.js';
import type { PromptConfig } from './prompt-config.js';

export interface ResolveEventRefsOptions {
  /**
   * 会话 scope（可为视图名）。引用事件的 `scope` 必须等于它，或为它的视图成员；
   * 缺省 = 调用方传的第一个参数 `scope`。
   */
  sessionScope?: string;
  /** 当前 Token 的授权 scope 集合（`null` = 鉴权未启用，全放行；`undefined` = 不校验，兼容测试） */
  authScopes?: readonly string[] | null;
  config?: KiConfig;
}

/** 解析并补齐后的事件引用（快照与工具面共用） */
export interface ResolvedEventRef {
  scope: string;
  eventId: string;
  /** 展示短号，如 `#12` */
  shortId: string;
  title: string;
  typeName: string;
  stageName: string;
  closed: boolean;
  closedAt: number | null;
}

/** 校验错误：统一以 `ChatApiError`-like 形状抛出（由 chat-routes 映射成 400 MESSAGE_INVALID） */
export class EventRefInvalidError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'EventRefInvalidError';
  }
}

/**
 * 解析并校验请求体的 `eventRefs`（纯函数）。
 *
 * 口径：
 *   · 缺省 / null / 空数组 → `undefined`（视为未引用，不报错）
 *   · 非数组 / 超过 `CHAT_EVENT_REF_MAX_COUNT` 条 / 条目缺 `scope` 或 `eventId` / 字段超 255 字 → 抛 `EventRefInvalidError`
 *   · 按 `(scope, eventId)` 去重保序（同一条事件引用两次没有额外语义）
 *   · `shortId` / `title` 仅保留非空字符串（展示用，可由服务端补齐）
 */
export function parseEventRefs(body: { eventRefs?: unknown }): ChatEventRef[] | undefined {
  const raw = body?.eventRefs;
  if (raw === undefined || raw === null) return undefined;
  if (!Array.isArray(raw)) {
    throw new EventRefInvalidError('eventRefs 必须是数组');
  }
  if (raw.length === 0) return undefined;
  if (raw.length > CHAT_EVENT_REF_MAX_COUNT) {
    throw new EventRefInvalidError(`一次提问最多引用 ${CHAT_EVENT_REF_MAX_COUNT} 个事件`);
  }
  const out: ChatEventRef[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    const r = item as Partial<ChatEventRef> | null;
    if (!r || typeof r.scope !== 'string' || typeof r.eventId !== 'string') {
      throw new EventRefInvalidError('eventRefs 每项必须含 scope 与 eventId 两个字符串字段');
    }
    const scope = r.scope.trim();
    const eventId = r.eventId.trim();
    if (!scope || !eventId) {
      throw new EventRefInvalidError('事件引用必须指明 scope 与 eventId');
    }
    if (scope.length > 255 || eventId.length > 255) {
      throw new EventRefInvalidError('事件引用的 scope / eventId 过长（各 ≤255 字符）');
    }
    const shortId = typeof r.shortId === 'string' && r.shortId.trim() ? r.shortId.trim().slice(0, 32) : undefined;
    const title = typeof r.title === 'string' && r.title.trim() ? r.title.trim().slice(0, 200) : undefined;
    const key = `${scope}\u0000${eventId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      scope,
      eventId,
      ...(shortId !== undefined ? { shortId } : {}),
      ...(title !== undefined ? { title } : {}),
    });
  }
  return out.length > 0 ? out : undefined;
}

/** 引用事件是否在会话允许的库范围内（会话 scope 本身，或其视图成员） */
function allowedEventScopes(cfg: KiConfig, sessionScope: string): string[] {
  let views: Record<string, { members: string[] }> = {};
  try { views = readViews(cfg); } catch { views = {}; }
  const view = views[sessionScope];
  if (view && view.members.length > 0) {
    // 视图：事件按成员库存放，只允许引用成员库（未授权的成员由下层 isScopeAccessAllowed 判）
    return [...view.members];
  }
  return [sessionScope];
}

/**
 * 解析事件引用：存在性 + 范围 + 授权 + 补齐展示字段。
 *
 * 失败一律抛 `EventRefInvalidError`（由路由层映射 400 `MESSAGE_INVALID`，不泄露库内细节）。
 * 引用按 `(scope, eventId)` 去重；同一事件若已在前面解析过则复用。
 */
export function resolveEventRefs(
  scope: string,
  refs: readonly ChatEventRef[] | undefined,
  opts?: ResolveEventRefsOptions,
): ResolvedEventRef[] {
  if (!refs || refs.length === 0) return [];
  const config = opts?.config ?? loadConfig();
  const sessionScope = opts?.sessionScope ?? scope;
  const allowed = allowedEventScopes(config, sessionScope);
  const allowedSet = new Set(allowed);
  const authScopes = opts?.authScopes ?? null;
  const out: ResolvedEventRef[] = [];
  const seen = new Set<string>();
  // 读盘一次（同一库多个引用共享）
  const eventsCache = new Map<string, ReturnType<typeof readAllEvents>>();
  // 视图展开参数（scope-access 的视图成员查找）
  let views: ReturnType<typeof readViews> | null = null;
  const viewMembers = (name: string): string[] | null => {
    if (views === null) {
      try { views = readViews(config); } catch { views = {}; }
    }
    const v = views[name];
    return v ? [...v.members] : null;
  };
  for (const ref of refs) {
    const key = `${ref.scope}\u0000${ref.eventId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    if (!allowedSet.has(ref.scope)) {
      throw new EventRefInvalidError(
        `引用的事件 ${ref.eventId} 不在当前会话范围（${sessionScope}）内；只能引用当前库或视图内的事件`,
      );
    }
    if (authScopes !== null && !isScopeAccessAllowed([...authScopes], ref.scope, { viewMembers, config })) {
      throw new EventRefInvalidError(`无权引用知识库「${ref.scope}」中的事件 ${ref.eventId}`);
    }
    let events = eventsCache.get(ref.scope);
    if (!events) {
      events = readAllEvents(ref.scope);
      eventsCache.set(ref.scope, events);
    }
    const event = findEventIn(events, ref.eventId);
    if (!event) {
      throw new EventRefInvalidError(`引用的事件 ${ref.eventId} 不存在（可能已被删除）`);
    }
    const type = getType(ref.scope, event.typeId);
    const stage = type?.stages.find((s) => s.key === event.stageKey);
    out.push({
      scope: ref.scope,
      eventId: event.id,
      shortId: `#${event.shortId}`,
      title: event.title,
      typeName: type?.name ?? event.typeId,
      stageName: stage?.name ?? event.stageKey,
      closed: event.closedAt !== null && event.closedAt !== undefined,
      closedAt: event.closedAt ?? null,
    });
  }
  return out;
}


/**
 * 解析本轮引用事件的源码可读根（复用事件分析同一套根 / 工作区）。
 *
 * · 无事件引用 → `undefined`（调用方不注入，行为与会话根逐字节一致）；
 * · 有事件引用 → 逐事件 `prepareEventWorkspace` + `resolveEventRootContext`，合并去重；
 *   `roots` 为空时 `undefined`（无可用根）；
 * · 单个事件工作区对齐失败（`EVENT_WORKSPACE_*` 等）→ 不抛，降级为该事件的非工作区根
 *   （`workspace: null`），并在 `notes` 中带出降级说明（由快照渲染写入「代码根说明」）。
 */
export async function resolveEventTurnCodeRoots(
  refs: readonly ResolvedEventRef[] | undefined,
  runtime: {
    config: KiConfig;
    promptConfig: PromptConfig;
    authScopes?: readonly string[] | null;
  },
): Promise<{ codeRoots: ChatCodeRootsResult; notes: Map<string, string> } | undefined> {
  if (!refs || refs.length === 0) return undefined;
  const notes = new Map<string, string>();
  const merged: ChatCodeRoot[] = [];
  const skipped: Array<{ label: string; reason: string }> = [];
  const seenRoot = new Set<string>();
  for (const ref of refs) {
    let workspace = null as Awaited<ReturnType<typeof prepareEventWorkspace>>['workspace'];
    try {
      const prep = await prepareEventWorkspace(ref.scope, ref.eventId, {
        config: runtime.config,
        promptConfig: runtime.promptConfig,
        authScopes: runtime.authScopes ?? null,
        // 分析进行中禁止切换共享工作区提交（否则在途分析读到的代码版本漂移）
        draftRunning: await isAnalysisActiveSafe(ref.scope, ref.eventId),
      });
      if (prep.mode === 'workspace') workspace = prep.workspace;
    } catch (err) {
      // 工作区对齐失败（缺 commit / 无匹配仓库 / fetch 失败等）：降级为事件库非工作区根
      const msg = err instanceof Error ? err.message : String(err);
      notes.set(`${ref.scope}\u0000${ref.eventId}`, `事件工作区不可用，已降级为事件库代码根（${msg}）`);
      workspace = null;
    }
    try {
      const ctx = resolveEventRootContext({
        config: runtime.config,
        scope: ref.scope,
        promptConfig: runtime.promptConfig,
        authScopes: runtime.authScopes ?? null,
        workspace,
      });
      for (const root of ctx.resolved.roots) {
        if (seenRoot.has(root.realRoot)) continue;
        seenRoot.add(root.realRoot);
        merged.push({ label: root.label, realRoot: root.realRoot, aliases: [...root.aliases] });
      }
      for (const s of ctx.resolved.skipped) {
        skipped.push({ label: s.label, reason: String(s.reason) });
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      notes.set(`${ref.scope}\u0000${ref.eventId}`, `事件代码根解析失败，已回退会话默认代码根（${msg}）`);
    }
  }
  if (merged.length === 0) {
    return { codeRoots: { roots: [], skipped: skipped as ChatCodeRootsResult['skipped'] }, notes };
  }
  return { codeRoots: { roots: merged, skipped: skipped as ChatCodeRootsResult['skipped'] }, notes };
}



