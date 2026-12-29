/**
 * `ki_event_create` —— 创建事件（可同时挂关联文档与参考文档）
 *
 * 为什么把 docs / refs 放进创建入参而不是让 AI 建完再调两次：
 * 一次事务能给出完整绑定报告（哪些挂上、哪些被拒为什么），也避免"事件建成、文档没挂上"
 * 的半成品状态需要第二次调用才发现。
 *
 * `type` / `stage` 同时接受 id/key 与名称：AI 直接说「bug 排查 / 排查中」即可，
 * 少一次 `ki_event_type_list` 往返，也避免它抄错 key；歧义时不猜，返回可选清单。
 *
 * 2026-12-22（REQ-20261222-003 · S-03）：创建后**等待本轮自动 AI 查找终态**并把
 * 结果放进响应 `find` 块（自动加入的参考文档清单 + 查找总结）。
 *   · 工具超时 = AI 查找生效超时（find.timeoutMs，默认 60s）+ 20s（默认 80s）；
 *   · 等待上限不超过该工具超时；到达上限仍未终态返回 `find.status='running'`，
 *     不取消查找、不重复触发，等待超时在内部捕获，绝不借 withTimeout 冒泡成 isError；
 *   · 自动查找未触发 / 启动失败 → 立即返回对应 `find`（skipped / failed），不等待；
 *   · 页面 / HTTP 创建不等待：等待只在 MCP 工具层发生。
 *
 * 2026-12-24：等待行为可控（与 `find.autoRun` 正交，互不影响）。
 *   · 全局开关 `find.waitOnCreate`（默认开，AI 设置 → AI 查找 → 运行行为）；
 *   · 本次入参 `waitFind`（默认 true）：false 时本次不等待、立即返回 `find.status='pending'`；
 *     只能把等待关掉，全局开关关闭时传 true 也不会重新打开；
 *   · 自动查找未启动 / 启动失败（含 LLM 未配置）时仍按原语义返回 skipped / failed。
 */

import { z } from 'zod';
import { ID_RE } from '../session-memory/id.js';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { loadConfig, type KiConfig } from '../config.js';
import {
  defaultFindConfig,
  readPromptConfig,
  type FindConfig,
} from '../chat/prompt-config.js';
import { DEFAULT_RECALL_CONFIG, resolveRecallConfig, type RecallRuntimeConfig } from '../recall/limits.js';
import { createEventWithBinding, type EventAutoFindTrigger } from '../events/event-service.js';
import { readLastFind } from '../events/refs-store.js';
import { listTypes } from '../events/type-service.js';
import { resolveEventCreateTimeoutMs } from '../events/find-timeout.js';
import {
  waitEventFindTerminal,
  type FindWaitOutcome,
  type WaitEventFindOptions,
} from '../events/find-service.js';
import type { FindRunViewDto } from '../governance-contract.js';
import { GovernanceError } from '../governance-errors.js';
import { scheduleConsume } from '../visibility-queue.js';
import { withTimeout, TOOL_TIMEOUT } from './util.js';

const DocRef = z.object({
  group: z.string().describe('Group 路径（如 wiki/登录）'),
  name: z.string().describe('文档名（Relation 名）'),
  /**
   * 该篇的可见性（REQ-20261207-001）。
   *   · `stage`（缺省）= 跟随事件阶段
   *   · `searchable` = 可检索（盖过阶段；删事件后保留）
   *   · `hidden` = 不可检索（盖过阶段；删事件时进回收站）
   *
   * `refs` 只接受 `stage`：引用不改变被引文档的可见性（A13 红线）。
   */
  visibility: z.enum(['stage', 'searchable', 'hidden']).optional(),
});

export interface FindAddedRef {
  scope: string;
  group: string;
  name: string;
}

/** `ki_event_create` 响应中的查找上下文（REQ-20261222-003 · S-03） */
export interface FindContext {
  status: 'ready' | 'running' | 'pending' | 'failed' | 'cancelled' | 'skipped';
  summary?: string;
  addedRefs?: FindAddedRef[];
  uncertainties?: string[];
  partial?: { reason: 'timeout' | 'budget'; usedRounds: number; usedCalls?: number };
  error?: { code?: string; message: string };
  reason?: 'disabled' | 'not-installed' | 'llm-not-ready';
  summarySaveError?: string;
}

/** 宿主上送的来源提示，不能作为授权或已注册会话的证明。 */
export interface CodexEventOrigin {
  threadId: string;
  sessionId?: string;
}

export function readCodexOrigin(meta: unknown): CodexEventOrigin | undefined {
  if (!meta || typeof meta !== 'object') return undefined;
  const { threadId, sessionId } = meta as Record<string, unknown>;
  const valid = (id: unknown): id is string => typeof id === 'string' && ID_RE.test(id);
  if (!valid(threadId)) return undefined;
  return { threadId, ...(valid(sessionId) ? { sessionId } : {}) };
}


export interface EventCreateToolDeps {
  /** 只在 KI 服务有经过授权的线程登记表时接入，回调仅作短操作。 */
  linkOrigin?: (input: { scope: string; eventId: string; origin: CodexEventOrigin; threadIds?: string[] }) => Promise<'linked' | 'unmatched'>;
  loadKiConfig?: () => KiConfig;
  findConfig?: FindConfig;
  cap?: Pick<RecallRuntimeConfig, 'hardTimeoutMs'>;
  waitEventFind?: (
    scope: string,
    eventId: string,
    opts: Pick<WaitEventFindOptions, 'timeoutMs' | 'runId' | 'signal'>,
  ) => Promise<FindWaitOutcome>;
  nowFn?: () => number;
}

export function registerEventCreateTool(
  server: McpServer,
  authScopes: string[] | null = null,
  deps?: EventCreateToolDeps,
): void {
  const nowFn = deps?.nowFn ?? (() => Date.now());
  const waitEventFind = deps?.waitEventFind ?? waitEventFindTerminal;

  server.tool(
    'ki_event_create',
    '创建事件；可同时挂关联文档（docs，分类变 event，每项可带 visibility 指定可检索性）'
      + '与参考文档（refs，只建引用，visibility 只接受 stage）。'
      + '若「AI 查找自动触发」已开启，默认会等待本轮自动查找结束并在响应 find 块返回自动加入的参考文档与查找总结'
      + '（工具超时 = 查找超时 + 20 秒；到达上限返回 find.status=running 且后台继续；'
      + '使用前请把 MCP 客户端单次调用超时调到 ≥ 查找超时 + 20 秒，默认 80 秒）。'
      + '入参 waitFind（默认 true）或「AI 设置 → AI 查找 → 运行行为 → 创建事件后等待查找结果」可关闭等待，'
      + '立即返回 find.status=pending（查找仍在后台继续）；'
      + '未配置 LLM 模型时不触发自动查找，立即返回 find.status=skipped（reason=llm-not-ready）；'
      + '创建的事件只需后续处理、当前任务不关心查找结果时建议传 waitFind=false',
    {
      scope: z.string().optional().default('default').describe('知识库名'),
      title: z.string().describe('事件标题（如「登录页白屏」）'),
      description: z.string().optional().describe('事件描述（可选，会注入 AI 分析上下文，≤4000 字；写现象与证据）'),
      expectedEffect: z.string().optional().describe(
        '预期效果（可选，会注入 AI 分析上下文，≤4000 字；写修好之后应当看到什么 / 怎么算收口）',
      ),
      type: z.string().describe('事件类型：id（et_1）或名称（如「bug 排查」）；可先调 ki_event_type_list'),
      stage: z.string().optional().describe('起始阶段：key（st_1）或名称（如「排查中」）；缺省首阶段'),
      docs: z.array(DocRef).max(50).optional().describe('初始关联文档（≤50 篇）'),
      refs: z.array(DocRef).max(50).optional().describe('初始参考文档（≤50 条）'),
      threadIds: z.array(z.string().regex(ID_RE)).min(1).max(50).optional()
        .describe('当前身份在本库已登记的 Codex 主会话 ID，只追加旁支关联，不切换主任务'),
      waitFind: z.boolean().optional().describe(
        '是否等待本轮自动查找结果再返回（默认 true）。false = 立即返回 find.status=pending，查找仍在后台继续；'
        + '事件需要后续处理、当前任务不关心查找结果时可传 false；只能关掉等待，全局开关关闭时传 true 也不生效',
      ),
    },
    async (args, extra) => {
      const startedAt = nowFn();
      try {
        const types = listTypes(args.scope);
        const wanted = args.type.trim();
        const byId = types.filter((t) => t.id === wanted);
        // 名称匹配允许多条命中（自定义类型可与内置同名）：此时**不猜**，报错让 AI 改传 id
        const byName = byId.length > 0 ? [] : types.filter((t) => t.name === wanted);
        if (byName.length > 1) {
          throw new GovernanceError('TYPE_NOT_FOUND', `类型名「${wanted}」对应 ${byName.length} 个类型，请改传 id`, {
            available: byName.map((t) => ({ id: t.id, name: t.name, builtin: t.builtin })),
          });
        }
        const type = byId[0] ?? byName[0];
        if (!type) {
          throw new GovernanceError('TYPE_NOT_FOUND', `事件类型「${args.type}」不存在`, {
            available: types.map((t) => ({ id: t.id, name: t.name, builtin: t.builtin })),
          });
        }

        // 工具总预算 = AI 查找生效超时 + 20s（默认 80s）；配置读取失败只回退超时预算。
        let findCfg: FindConfig = defaultFindConfig();
        let cap: Pick<RecallRuntimeConfig, 'hardTimeoutMs'> = DEFAULT_RECALL_CONFIG;
        try {
          const kiCfg = deps?.loadKiConfig?.() ?? loadConfig();
          const promptCfg = readPromptConfig(kiCfg).config;
          findCfg = deps?.findConfig ?? promptCfg.find ?? defaultFindConfig();
          cap = deps?.cap ?? resolveRecallConfig(kiCfg.recall);
        } catch {
          /* 超时预算回退默认 60s + 20s；事件创建链路内部自行 loadConfig，配置不可用时按既有语义报错 */
        }
        const toolTimeoutMs = resolveEventCreateTimeoutMs(findCfg, cap);

        const outcome = await withTimeout(
          createEventWithBinding(args.scope, {
            title: args.title,
            ...(args.description !== undefined ? { description: args.description } : {}),
            ...(args.expectedEffect !== undefined ? { expectedEffect: args.expectedEffect } : {}),
            typeId: type.id,
            ...(args.stage ? { stageKey: args.stage } : {}),
            ...(args.docs ? { docs: args.docs } : {}),
            ...(args.refs ? { refs: args.refs } : {}),
            by: 'ai',
            // 创建后自动查找沿用当前 MCP 会话授权（null = 本机不限权）
            authScopes,
          }),
          Math.min(TOOL_TIMEOUT.WRITE, toolTimeoutMs),
          'ki_event_create',
        );
        if (outcome.pending.length > 0) void scheduleConsume(args.scope);

        // extra.sessionId 是传输连接。仅使用当前 tools/call 的元数据。
        // 事件已落盘，关联异常必须独立报告，不能导致调用方重建事件。
        const origin = readCodexOrigin(extra?._meta) ?? (args.threadIds?.[0] ? { threadId: args.threadIds[0] } : undefined);
        let sessionLink: 'linked' | 'unmatched' | 'failed' | undefined;
        if (origin && deps?.linkOrigin) {
          try {
            sessionLink = await deps.linkOrigin({ scope: args.scope, eventId: outcome.event.id, origin,
              ...(args.threadIds ? { threadIds: args.threadIds } : {}) });
          } catch {
            sessionLink = 'failed';
          }
        }
        const find = await buildFindContext({
          scope: args.scope,
          eventId: outcome.event.id,
          trigger: outcome.autoFind,
          remainingMs: toolTimeoutMs - (nowFn() - startedAt),
          signal: extra?.signal,
          waitEventFind,
          // 全局开关为主：入参 false 或全局关都不等待；入参只能关掉、不能重新打开
          shouldWait: findCfg.waitOnCreate !== false && args.waitFind !== false,
        });

        const payload = {
          ok: true,
          scope: args.scope,
          event: {
            id: outcome.event.id,
            shortId: `#${outcome.event.shortId}`,
            title: outcome.event.title,
            type: { id: type.id, name: type.name },
            stage: {
              key: outcome.event.stageKey,
              name: type.stages.find((s) => s.key === outcome.event.stageKey)?.name ?? outcome.event.stageKey,
            },
            closed: false,
          },
          binding: outcome.binding,
          ...(sessionLink ? { sessionLink } : {}),
          visibility: outcome.visibility,
          ...(outcome.pending.length > 0 ? { indexPending: outcome.pending } : {}),
          find,
          hint: buildHint(outcome.visibility, outcome.binding, outcome.pending, find),
        };

        return { content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }] };
      } catch (err) {
        return toolError(err);
      }
    },
  );
}

/** 把 `result.autoAdded` 的键（`源库\0group\0name`）解码为三元组；非法键跳过。 */
export function decodeAutoAdded(keys: string[] | undefined): FindAddedRef[] {
  const out: FindAddedRef[] = [];
  for (const key of keys ?? []) {
    const parts = key.split('\u0000');
    if (parts.length < 3) continue;
    const scope = parts[0] ?? '';
    const group = parts[1] ?? '';
    const name = parts.slice(2).join('\u0000');
    if (!scope || !group || !name) continue;
    out.push({ scope, group, name });
  }
  return out;
}

interface BuildFindContextArgs {
  scope: string;
  eventId: string;
  trigger: EventAutoFindTrigger | undefined;
  remainingMs: number;
  signal?: AbortSignal;
  waitEventFind: NonNullable<EventCreateToolDeps['waitEventFind']>;
  /** 本次是否等待终端（全局开关 && 入参 waitFind；2026-12-24） */
  shouldWait: boolean;
}

/** 等待本轮自动查找并按契约映射为 `find` 块；内部异常全捕获，绝不影响事件载荷。 */
async function buildFindContext(args: BuildFindContextArgs): Promise<FindContext> {
  const { scope, eventId, trigger, remainingMs, signal, shouldWait } = args;
  if (!trigger) return { status: 'skipped', reason: 'not-installed' };
  if (trigger.status === 'skipped') return { status: 'skipped', reason: trigger.reason };
  if (trigger.status === 'failed') {
    const summary = safeLastFindSummary(scope, eventId);
    return {
      status: 'failed',
      error: { code: trigger.code, message: trigger.message },
      ...(summary ? { summary } : {}),
    };
  }
  // 以下为 started：已启动但本次不等待 → pending（后台查找继续，不取消、不重复触发）
  if (!shouldWait) return { status: 'pending' };
  // 预算已耗尽 → 直接返回 running（不等待）
  if (remainingMs <= 0) return { status: 'running' };

  let outcome: FindWaitOutcome;
  try {
    outcome = await args.waitEventFind(scope, eventId, {
      timeoutMs: remainingMs,
      ...(trigger.runId ? { runId: trigger.runId } : {}),
      ...(signal ? { signal } : {}),
    });
  } catch (err) {
    return {
      status: 'failed',
      error: { code: 'FIND_WAIT_FAILED', message: (err as Error)?.message ?? String(err) },
    };
  }

  if (outcome.kind === 'timeout') return { status: 'running' };
  if (outcome.kind === 'missing') {
    return {
      status: 'failed',
      error: {
        code: 'FIND_STATE_LOST',
        message: '查找状态文件已丢失或事件已被删除，无法读取本轮结果；请确认事件是否存在或稍后重试',
      },
    };
  }

  const view: FindRunViewDto = outcome.view;
  if (view.status === 'cancelled') {
    return {
      status: 'cancelled',
      error: {
        ...(view.error?.code ? { code: view.error.code } : {}),
        message: view.error?.message ?? '查找已被中止',
      },
    };
  }
  if (view.status === 'failed') {
    const summary = safeLastFindSummary(scope, eventId);
    return {
      status: 'failed',
      error: {
        ...(view.error?.code ? { code: view.error.code } : {}),
        message: view.error?.message ?? '自动查找失败',
      },
      ...(summary ? { summary } : {}),
    };
  }

  // ready：总结优先 result.summary（未截断），缺省回退 lastFind.summary
  const result = view.result;
  const summary = result?.summary ?? safeLastFindSummary(scope, eventId);
  const partialRaw = result?.partial;
  const partial = partialRaw && (partialRaw.reason === 'timeout' || partialRaw.reason === 'budget')
    ? { reason: partialRaw.reason, usedRounds: partialRaw.usedRounds, ...(partialRaw.usedCalls !== undefined ? { usedCalls: partialRaw.usedCalls } : {}) }
    : undefined;
  return {
    status: 'ready',
    ...(summary ? { summary } : {}),
    addedRefs: decodeAutoAdded(result?.autoAdded),
    ...(result?.uncertainties && result.uncertainties.length > 0 ? { uncertainties: result.uncertainties } : {}),
    ...(partial ? { partial } : {}),
    ...(view.summarySaveError ? { summarySaveError: view.summarySaveError } : {}),
  };
}

function safeLastFindSummary(scope: string, eventId: string): string | undefined {
  try {
    const last = readLastFind(scope, eventId);
    return last?.summary || undefined;
  } catch {
    return undefined;
  }
}

/** 启动门禁类失败码（自动查找未能启动，区别于执行期失败）。 */
const START_GATE_CODES = new Set([
  'FIND_LLM_UNAVAILABLE',
  'FIND_DISCLOSURE_REQUIRED',
  'FIND_TOOLS_UNSUPPORTED',
  'FIND_TOOLS_ALL_DISABLED',
  'FIND_AUTO_FAILED',
]);

/** 负向状态的固定 hint 追加句（与设计 §3.1 映射表一致）。 */
function findHint(find: FindContext): string {
  if (find.status === 'skipped') {
    if (find.reason === 'llm-not-ready') {
      return '未配置 LLM 模型，未触发自动查找（到「AI 设置 → AI 资源」配置模型后自动触发可恢复），本次只创建事件，未查找参考文档';
    }
    return find.reason === 'not-installed'
      ? '服务未启用自动查找（AI 查找自动触发未安装），本次只创建事件，未查找参考文档'
      : '自动查找已关闭（AI 设置 → AI 查找 → 运行行为），本次只创建事件，未查找参考文档';
  }
  if (find.status === 'running') {
    return '等待自动查找到达上限，查找仍在后台进行，稍后可通过 ki_event_get 查看参考文档';
  }
  if (find.status === 'pending') {
    return '自动查找已在后台进行，本次未等待结果（开关关闭或 waitFind=false），稍后可通过 ki_event_get 查看参考文档';
  }
  if (find.status === 'cancelled') return '自动查找已停止，事件已正常创建';
  if (find.status === 'failed') {
    if (find.error?.code === 'FIND_STATE_LOST') return '未能读取本轮自动查找结果（见 find.error）';
    if (find.error?.code === 'FIND_WAIT_FAILED') return '自动查找等待异常（见 find.error），事件已正常创建';
    if (find.error?.code && START_GATE_CODES.has(find.error.code)) {
      return '自动查找未能启动（见 find.error），事件已正常创建';
    }
    return '自动查找未完成（见 find.error），事件已正常创建';
  }
  return find.partial
    ? '自动查找已完成，参考文档与总结见 find 字段；结果为超时前的部分结果'
    : '自动查找已完成，参考文档与总结见 find 字段';
}

function buildHint(
  visibility: { mode: string },
  binding: {
    docs: { bound: unknown[]; failed: Array<{ error: string }>; visibilityFailed: unknown[] };
    refs: { added: number; failed: unknown[] };
  },
  pending: string[],
  find: FindContext,
): string {
  const parts: string[] = [];
  parts.push(`关联 ${binding.docs.bound.length} 篇、参考 ${binding.refs.added} 篇`);
  if (binding.docs.failed.length > 0) {
    parts.push(`${binding.docs.failed.length} 篇关联文档被拒：${binding.docs.failed[0].error}`);
  }
  if (binding.refs.failed.length > 0) parts.push(`${binding.refs.failed.length} 条参考文档失败`);
  if (binding.docs.visibilityFailed.length > 0) {
    parts.push(`⚠ ${binding.docs.visibilityFailed.length} 篇索引未能摘除，仍可能被检索到`);
  }
  if (visibility.mode === 'hidden') {
    parts.push('当前阶段不可检索：语义与全文都搜不到，这是阶段设计的预期行为；推进阶段用 ki_event_edit stage');
  } else if (visibility.mode === 'fts-only') {
    parts.push('当前阶段仅全文可命中：语义检索不会召回，这是预期行为');
  } else {
    parts.push('当前阶段语义与全文都可检索');
  }
  if (pending.length > 0) parts.push(`索引补齐中（${pending.join(' / ')}），数秒后生效`);
  parts.push(findHint(find));
  return parts.join('；');
}

export function toolError(err: unknown): { isError: true; content: Array<{ type: 'text'; text: string }> } {
  if (err instanceof GovernanceError) {
    return {
      isError: true,
      content: [{
        type: 'text',
        text: JSON.stringify({
          ok: false,
          code: err.code,
          error: err.message,
          ...(err.details ? { details: err.details } : {}),
        }, null, 2),
      }],
    };
  }
  return {
    isError: true,
    content: [{ type: 'text', text: JSON.stringify({ ok: false, error: (err as Error).message }, null, 2) }],
  };
}
