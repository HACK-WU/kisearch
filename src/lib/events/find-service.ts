/**
 * find-service.ts —— 「AI 查找」深度通道的服务层（REQ-20261116-005 二期 · S-03）
 *
 * 只做两件事，把「执行」与「对外形状」隔开：
 *   1. 调 `runDeepFindCore`（共享内核）并承担门禁 / 并发槽 / 硬超时；
 *   2. 把它的产物补成 `RefSearchResult` —— 库统计、`reason`、`excluded` 与快速通道同口径，
 *      前端才能用同一套渲染（`origin` 字段决定默认勾选策略，不需要两套响应）。
 *
 * 2026-12-10（对齐 AI 分析）：新增**后台运行**入口 `startEventFind` / `getFindView` /
 * `cancelEventFind`。查找不再绑在页面的 SSE 上 —— 启动即返回 runId，进度与终态写
 * `.find.json`，前端轮询。切页 / 刷新 / 多标签都不再打断（此前切任意路由都会 abort）。
 *
 * 为什么库统计不放进 runner：runner 只认「候选与校验」，库统计是面板文案口径，
 * 跟快速通道共用 `countDocsByTargets` 才不会出现两种「共 N 篇」。
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import { loadConfig, type KiConfig } from '../config.js';
import { resolveLlmStatus } from '../chat/llm-client.js';
import { GovernanceError } from '../governance-errors.js';
import { readAllGroupCaches } from '../group-cache.js';
import { readViews } from '../scope-view.js';
import { countDocsByTargets } from './find-targets.js';
import {
  acquireFindSlot,
  releaseFindSlot,
  setFindLimitsForTest,
  type DeepFindDeps,
  type DeepFindResult,
  type UnconfirmedCandidate,
} from './find-runner.js';
import { resolveFindHardTimeoutMs } from './find-timeout.js';
import { resolveRecallConfig } from '../recall/limits.js';
import { runDeepFindCore } from './deep-find-core.js';
import {
  defaultFindConfig,
  FIND_DEFAULT_TOOL_CALLS,
  readPromptConfig,
  resolveEffectiveLlm,
  type FindConfig,
} from '../chat/prompt-config.js';
import { findEnabledSkill } from '../chat/prompt-config.js';
import { collectMembers } from './members.js';
import { readRefs, saveLastFind } from './refs-store.js';
import { findEventIn, getEventPath, readAllEvents } from './store.js';
import { addRefs, type RefSearchCall, type RefSearchResult, type RefSearchStep } from './refs-service.js';
import type { FindRunViewDto, RefSearchResultDto } from '../governance-contract.js';
import {
  normalizeFindDocForRead,
  readFindDocRaw,
  toFindView,
  updateFindIfMatch,
  writeFindStart,
  type FindDraft,
} from './find-store.js';

export interface DeepFindSearchResult extends RefSearchResult {
  /** 模型给出但未通过校验的项数（契约里的 `unconfirmedCount`） */
  unconfirmedCount: number;
  /** 明细（前端折叠展示，供排障） */
  unconfirmed: UnconfirmedCandidate[];
  /** `false` = 模型输出不是可解析的候选数组（前端据此区分"模型没给出结果"与"确实没有"） */
  parsed: boolean;
  /** 模型写的整体结论（已含记忆段；REQ-20261225-003 · S-03） */
  summary?: string;
  /** 本次命中的记忆（只进总结，不进参考候选；REQ-20261225-003 · S-03） */
  memories?: Array<{ scope: string; relationKey: string; title: string; anchor: string; reason: string }>;
  /** 模型判断不了的点 */
  uncertainties?: string[];
  /** 模型提到但未通过校验（没读全 / 重复）被剔除的条数 */
  droppedCount?: number;
}

/** 工具面缺省（配置缺字段时按全开兜住，老客户端不因此变空） */
const DEFAULT_FIND_TOOLS = {
  ki_search: true,
  ki_get_module_info: true,
  ki_group_list: true,
  ki_tag_list: true,
} as const;

/**
 * 查找门禁（与 AI 分析同源，错误码换 `FIND_` 前缀）。
 *
 * 抽成独立函数是 2026-12-10 后台化的需要：启动接口必须在**返回 202 之前**给出
 * 可操作的失败原因（模型未配置 / 未确认外发 / 工具全关），否则用户只能等到轮询
 * 才发现「一开始就不可能跑」。后台执行路径同样再调一次 —— 两道闸门幂等。
 */
function assertFindReady(
  cfg: KiConfig,
  findCfg: FindConfig,
  deps?: Pick<DeepFindDeps, 'llm'>,
): void {
  const llmStatus = deps?.llm?.status(cfg) ?? resolveLlmStatus(cfg, cfg._configPath ?? '');
  if (llmStatus.ackRequired) {
    throw new GovernanceError('FIND_DISCLOSURE_REQUIRED', '尚未确认知识库内容外发给上游模型，请先完成隐私确认');
  }
  if (!llmStatus.enabled) {
    throw new GovernanceError('FIND_LLM_UNAVAILABLE', llmStatus.reason ?? '未配置 LLM 模型，无法执行深度查找');
  }
  if (!llmStatus.supportsTools) {
    throw new GovernanceError('FIND_TOOLS_UNSUPPORTED', '当前模型未启用工具调用（llm.supportsTools=false），深度查找不可用；可改用快速查找');
  }
  // 工具面按配置下发（旧实现读同一份；漏传时按全开兜住，老客户端不因此变空）
  const tools = findCfg.tools ?? DEFAULT_FIND_TOOLS;
  if (!Object.values(tools).some((on) => on === true)) {
    throw new GovernanceError(
      'FIND_TOOLS_ALL_DISABLED',
      '已关闭全部查找工具，请先在「AI 设置 → AI 查找 → 工具与权限」中至少启用一个',
    );
  }
}

/**
 * 共享内核版「AI 查找」（2026-11-19 合并）：与 `ki_recall` 同一个 `runGroundedRecall`。
 *
 * 这里做**装配**（事件 → 用户消息所需的一切）、**门禁**、**并发槽**与**硬超时**，
 * 循环 / 工具 / 解析都在内核里。
 *
 * 2026-11-19：旧执行器 `runDeepFind` 删除时，门禁与硬超时一并搬到这里 ——
 * 它们是对外错误码契约（`FIND_LLM_UNAVAILABLE` / `FIND_TIMEOUT` …），不能跟着旧函数消失。
 * 2026-12-22：硬超时改为读取 `find.timeoutMs` 与部署 cap 取 min（见 find-timeout.ts）。
 */
async function runDeepFindSharedCore(
  scope: string,
  eventRef: string,
  deps: DeepFindDeps,
  onProgress?: (call: { name: string; args: Record<string, unknown>; ms: number; ok: boolean; round: number }) => void,
): Promise<{ result: DeepFindResult; queuedMs: number }> {
  const cfg = deps.kiConfig ?? loadConfig();
  const promptCfg = readPromptConfig(cfg).config;
  const findCfg = deps.config ?? promptCfg.find ?? defaultFindConfig();

  // ── ① 门禁（与 AI 分析同源，错误码换 FIND_ 前缀）──
  assertFindReady(cfg, findCfg, deps);
  // 工具面在门禁后取同一份缺省：下游 `runDeepFindCore` 要用它下发工具
  const tools = findCfg.tools ?? DEFAULT_FIND_TOOLS;

  const event = findEventIn(readAllEvents(scope), eventRef);
  if (!event) throw new GovernanceError('EVENT_NOT_FOUND', `事件「${eventRef}」不存在`);

  const members = collectMembers(scope, event.id).map((m) => ({ group: m.group, name: m.name }));
  const refs = readRefs(scope, event.id).map((r) => ({
    group: r.group,
    name: r.name,
    sourceScope: r.sourceScope ?? r.scope,
  }));
  // 已关联 / 已参考：不进候选（与旧实现同一口径）
  const usedKeys = new Set<string>([
    ...members.map((m) => `${scope}\u0000${m.group}\u0000${m.name}`),
    ...refs.map((r) => `${r.sourceScope ?? scope}\u0000${r.group}\u0000${r.name}`),
  ]);

  let viewsLazy: Record<string, { members: string[] }> | null = null;
  const viewOf = (name: string): string[] | null => {
    if (deps.viewMembers) return deps.viewMembers(name);
    if (viewsLazy === null) {
      try {
        viewsLazy = readViews(cfg);
      } catch {
        viewsLazy = {};
      }
    }
    const v = viewsLazy[name];
    return v && Array.isArray(v.members) ? v.members : null;
  };

  // 本场景的 skill（`refs-locate`）：与 `ki_recall` 共用同一个配置域，只取自己那个
  const scenarioSkill = findEnabledSkill(promptCfg, 'builtin-refs-locate');
  const skills = scenarioSkill ? [{ name: scenarioSkill.name, content: scenarioSkill.content, enabled: true }] : [];

  const queueKey = `${scope}\u0000${eventRef}`;
  if (deps.limits) setFindLimitsForTest(deps.limits);
  const queuedMs = await acquireFindSlot(queueKey, deps.signal);

  /*
   * 硬超时：读取页面「AI 查找 → 单次运行超时」`find.timeoutMs`（默认 60s）并与部署级
   * cap `config.recall.hardTimeoutMs` 取 min（REQ-20261222-003 · 与 ki_recall 同口径）。
   * 与前端断开的 signal 合成一路，靠 `timedOut` 区分终态：
   * 前者 → FIND_TIMEOUT（504）；后者 → FIND_CANCELED（499）。
   */
  const controller = new AbortController();
  let timedOut = false;
  const outerSignal = deps.signal;
  const onOuterAbort = (): void => controller.abort();
  if (outerSignal) {
    if (outerSignal.aborted) controller.abort();
    else outerSignal.addEventListener('abort', onOuterAbort, { once: true });
  }
  const hardTimeoutMs = deps.hardTimeoutMs ?? resolveFindHardTimeoutMs(findCfg, resolveRecallConfig(cfg.recall));
  // 复用本函数开头已读的 promptCfg 快照，避免同一次查找重复读盘
  const effectiveLlm = resolveEffectiveLlm(cfg, promptCfg);
  const hardTimer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, hardTimeoutMs);
  hardTimer.unref?.();

  try {
    const result = await runDeepFindCore({
      event: event as never,
      eventType: null,
      members,
      refs,
      targets: [...new Set(deps.targets)],
      viewOf,
      prompt: findCfg.prompt.content,
      skills,
      usedKeys,
      tools,
      // 查找没有"不限制"档：配置缺字段按默认 15 次（内核同源再兜一次）
      maxToolCalls: findCfg.maxToolCalls ?? FIND_DEFAULT_TOOL_CALLS,
      /*
       * 2026-11-25：与 `ki_recall` 同口径 —— 只有调用方显式传了 `tokenScopes`（含 null）
       * 才开启模型自选 scope；不传 = 保持「只能查本次 targets」。
       */
      ...(deps.tokenScopes !== undefined ? { tokenScopes: deps.tokenScopes } : {}),
      kiConfig: cfg,
      llm: {
        baseURL: effectiveLlm?.baseURL ?? '',
        apiKey: effectiveLlm?.apiKey ?? '',
        model: effectiveLlm?.model ?? '',
        temperature: effectiveLlm?.temperature,
        maxTokens: effectiveLlm?.maxTokens,
        // 与 sink / analysis 同一取源：有效 llm（不是 cfg.llm），避免三处各读各的
        ...(findCfg.reasoningEffort ?? effectiveLlm?.reasoningEffort
          ? { reasoningEffort: findCfg.reasoningEffort ?? effectiveLlm?.reasoningEffort }
          : {}),
      },
      ...(deps.llm?.stream ? { stream: deps.llm.stream as never } : {}),
      ...(deps.runTool ? { runTool: deps.runTool } : {}),
      ...(deps.nowFn ? { now: deps.nowFn } : {}),
      signal: controller.signal,
      ...(onProgress ? { onProgress } : {}),
    });

    // 超时有候选 → 保留结果并标 partial；无候选 → 不返回空成功
    if (timedOut && result.candidates.length === 0) {
      throw new GovernanceError('FIND_TIMEOUT', '深度查找超时且没有产出候选，建议缩短检索范围或改用快速查找');
    }
    if (outerSignal?.aborted && !timedOut) {
      throw new GovernanceError('FIND_CANCELED', '查找已被中止');
    }
    return { result, queuedMs };
  } finally {
    clearTimeout(hardTimer);
    outerSignal?.removeEventListener('abort', onOuterAbort);
    releaseFindSlot(queueKey);
  }
}

export async function runDeepFindAsSearchResult(
  scope: string,
  eventRef: string,
  deps: DeepFindDeps,
): Promise<DeepFindSearchResult> {
  const started = Date.now();
  const { result, queuedMs } = await runDeepFindSharedCore(scope, eventRef, deps, deps.onProgress);

  const event = findEventIn(readAllEvents(scope), eventRef);
  if (!event) throw new GovernanceError('EVENT_NOT_FOUND', `事件「${eventRef}」不存在`);

  // 库统计：与快速通道同一函数、同一口径（视图按成员库求和）
  const cfgForViews = deps.kiConfig ?? loadConfig();
  let viewsLazy: Record<string, { members: string[] }> | null = null;
  const viewMembersOf = (name: string): string[] | null => {
    if (deps.viewMembers) return deps.viewMembers(name);
    if (viewsLazy === null) {
      try {
        viewsLazy = readViews(cfgForViews);
      } catch {
        viewsLazy = {};
      }
    }
    const v = viewsLazy[name];
    return v && Array.isArray(v.members) ? v.members : null;
  };
  const caches = new Map<string, Map<string, { hot_relations: unknown[] }>>();
  const cachesOf = (s: string): Map<string, { hot_relations: unknown[] }> => {
    let c = caches.get(s);
    if (!c) {
      c = readAllGroupCaches(s) as unknown as Map<string, { hot_relations: unknown[] }>;
      caches.set(s, c);
    }
    return c;
  };
  // 去重后再统计：重复 target 会把同一库算两遍，`total` 随之偏大（HTTP 层已去重，这里兜底）
  const { rows: totalByScope, total } = countDocsByTargets([...new Set(deps.targets)], {
    viewMembers: viewMembersOf,
    cachesOf,
  });

  // `excluded` 对外只暴露**文档名**（与快速通道同口径，前端拿它做"已排除"提示）
  const members = collectMembers(scope, event.id).map((m) => m.name);
  const added = readRefs(scope, event.id).map((r) => r.name);

  return {
    candidates: result.candidates,
    ...(result.memories && result.memories.length > 0 ? { memories: result.memories } : {}),
    /*
     * 排队耗时挂在首个步骤上：面板据此说"排队等了 N 秒"，而不是把等待算进检索耗时。
     * 没有步骤（模型一次工具都没调）时无处可挂，直接省略。
     */
    steps: queuedMs > 0 && result.steps.length > 0
      ? result.steps.map((s, i) => (i === 0 ? { ...s, metrics: { ...s.metrics, queuedMs } } : s))
      : result.steps,
    excluded: { associated: members, added },
    total,
    totalByScope,
    targets: [...new Set(deps.targets)],
    // 2026-11-25：入参 targets 只是默认范围，这里给「实际查过哪些库」（模型可能换库）
    scopesUsed: result.scopesUsed,
    durationMs: Date.now() - started,
    query: result.query,
    // 由 runner 按轮次聚合：全部轮次都走全文才算 fulltext（面板据此如实显示"仅全文"）
    mode: result.mode,
    // 无候选一律 next-best：模型没给出可解析结果时靠 `parsed:false` 区分，不冒充"没有相关文档"
    ...(result.candidates.length === 0 ? { reason: 'no-hits' as const } : {}),
    ...(result.partial ? { partial: result.partial } : {}),
    unconfirmedCount: result.unconfirmedCount,
    unconfirmed: result.unconfirmed,
    parsed: result.parsed,
    // 与 `ki_recall` 同源的结论字段：模型本来就要写「最该先读什么 + 为什么」，
    // 面板不该把它丢掉（2026-11-19 用户反馈）
    ...(result.summary ? { summary: result.summary } : {}),
    ...(result.droppedCount ? { droppedCount: result.droppedCount } : {}),
    ...(result.uncertainties && result.uncertainties.length > 0
      ? { uncertainties: result.uncertainties }
      : {}),
  };
}

/* ═══════════════════════════════════════════════════════════════════════════
 * 后台运行（2026-12-10 · 对齐 AI 分析）
 *
 * 与 AI 分析同一套生命周期：
 *   startEventFind → 校验 + 写 running + 注册 activeRuns + fire-and-forget
 *   getFindView    → 读盘归一（僵尸 running → failed）
 *   cancelEventFind→ 置标记 + abort，终态由后台任务自己落盘（避免抢写）
 *
 * 关键差异：查找的产物是「候选 + 总结」，总结在终态由**服务端**写 `.refs.json`，
 * 不依赖前端还开着 —— 这正是切页后"查了却什么都没留下"的根治点。
 * ═══════════════════════════════════════════════════════════════════════════ */

interface ActiveFindRun {
  runId: string;
  startedAt: number;
  controller: AbortController;
}

const activeRuns = new Map<string, ActiveFindRun>();
/**
 * 查找终态完成通知（REQ-20261222-003 · S-02）。
 *
 * `waitEventFindTerminal` 等待同一 `(scope, eventId)` 的后台查找收尾；后台任务在
 * `executeFindBackground` 的 finally 里（`updateFindIfMatch` 终态已落盘、`activeRuns`
 * 已清之后）触发，避免等待方靠纯轮询读盘。监听器异常一律吞掉，不能影响收尾。
 */
const finishListeners = new Map<string, Set<() => void>>();

function notifyFindFinished(scope: string, eventId: string): void {
  const set = finishListeners.get(runKey(scope, eventId));
  if (!set) return;
  for (const fn of [...set]) {
    try { fn(); } catch (err) {
      console.warn(`[find] 完成通知回调失败（${eventId}）：${(err as Error)?.message ?? err}`);
    }
  }
}
/**
 * 正在「启动中」的 key（2026-12-10）。
 *
 * `startEventFind` 从「检查是否在跑」到 `writeFindStart` 落盘之间有一个 await 窗口：
 * 两个标签页同时点「AI 查找」会双双通过检查，各自跑一次模型。这里把「检查 + 占位」
 * 做成同步操作，第二个调用直接按 reused 返回，等第一个落盘后轮询即可。
 */
const startingRuns = new Set<string>();

function runKey(scope: string, eventId: string): string {
  return `${scope}\u0000${eventId}`;
}

export function isFindActive(scope: string, eventId: string): boolean {
  return activeRuns.has(runKey(scope, eventId));
}

/**
 * 某库正在跑 AI 查找的事件 id（2026-12-10 · #140 G1）。
 *
 * 与 `listActiveSinkIds` 同款：只读进程内 Map（无磁盘 I/O），供 `/events/running`
 * 聚合后在列表行显示「查找中」浮标。daemon 重启后为空属预期（僵尸 running 由
 * 读侧 bootId 归一处理，不靠这里补）。
 */
export function listActiveFindIds(scope: string): string[] {
  const prefix = `${scope}\u0000`;
  return [...activeRuns.keys()].filter((k) => k.startsWith(prefix)).map((k) => k.slice(prefix.length));
}

/** 手动停止：只置标记 + abort；终态由后台任务落盘（与 `cancelEventAnalysis` 同口径） */
export function cancelEventFind(scope: string, eventId: string): boolean {
  const run = activeRuns.get(runKey(scope, eventId));
  if (!run) return false;
  run.controller.abort();
  return true;
}

export function readNormalizedFindDoc(scope: string, eventId: string): ReturnType<typeof readFindDocRaw> {
  return normalizeFindDocForRead(readFindDocRaw(scope, eventId), isFindActive(scope, eventId));
}

/** 对外视图：无草稿返回 null；`result` 已把 `steps` 合并回去 */
export function getFindView(scope: string, eventId: string): FindRunViewDto | null {
  return toFindView(readNormalizedFindDoc(scope, eventId));
}

export interface WaitEventFindOptions {
  /** 等待上限（毫秒，必填；由调用方按自身预算传入） */
  timeoutMs: number;
  /** 只认这一轮查找的终态（自动查找启动时拿到的 runId）；缺省时首次读到非空视图即锁定 */
  runId?: string;
  /** 前台调用方中止（客户端断开）：按 timeout 收口并清理监听器，不取消后台查找 */
  signal?: AbortSignal;
  /** 兜底轮询间隔（默认 200ms；覆盖事件删除 / 漏通知） */
  pollIntervalMs?: number;
  nowFn?: () => number;
}

export type FindWaitOutcome =
  | { kind: 'terminal'; view: FindRunViewDto }
  | { kind: 'timeout'; view: FindRunViewDto | null }
  | { kind: 'missing' };

/**
 * 等待事件当前查找进入终态（REQ-20261222-003 · S-02）。
 *
 * 判定顺序固定（见设计 §3.1）：
 *   ① 事件文件不存在 → missing
 *   ② 事件存在但 `.find.json` 无有效 draft（view===null）→ missing
 *   ③ runId 不匹配 / 被新一轮覆盖 → missing
 *   ④ view.status !== 'running' → terminal
 *   ⑤ running → 注册完成通知 + 200ms 兜底轮询；到 timeoutMs 或 signal 中止 → timeout（不取消查找）
 *
 * 读取只用 `getFindView` 与 `getEventPath` 单文件 `existsSync`，不扫全量事件目录。
 */
export function waitEventFindTerminal(
  scope: string,
  eventId: string,
  opts: WaitEventFindOptions,
): Promise<FindWaitOutcome> {
  const nowFn = opts.nowFn ?? (() => Date.now());
  const deadline = nowFn() + Math.max(0, Math.trunc(opts.timeoutMs));
  const pollMs = Math.max(10, Math.trunc(opts.pollIntervalMs ?? 200));
  const key = runKey(scope, eventId);
  let lockedRunId: string | undefined = opts.runId;

  return new Promise<FindWaitOutcome>((resolve) => {
    let settled = false;
    let timer: ReturnType<typeof setInterval> | undefined;
    let listener: (() => void) | undefined;
    let abortListener: (() => void) | undefined;

    const cleanup = (): void => {
      if (timer !== undefined) { clearInterval(timer); timer = undefined; }
      if (listener) {
        const set = finishListeners.get(key);
        if (set) {
          set.delete(listener);
          if (set.size === 0) finishListeners.delete(key);
        }
        listener = undefined;
      }
      if (abortListener && opts.signal) opts.signal.removeEventListener('abort', abortListener);
    };
    const settle = (outcome: FindWaitOutcome): void => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(outcome);
    };

    /** 返回 true 表示已收口（settled）。 */
    const check = (): boolean => {
      if (settled) return true;
      try {
        // ① 事件文件不存在
        if (!fs.existsSync(getEventPath(scope, eventId))) {
          settle({ kind: 'missing' });
          return true;
        }
        // ② 无有效 draft（文件丢失 / 损坏）
        const view = getFindView(scope, eventId);
        if (!view) {
          settle({ kind: 'missing' });
          return true;
        }
        // ③ runId 锁定：传入的或首次读到的
        if (lockedRunId === undefined) lockedRunId = view.runId;
        else if (view.runId !== lockedRunId) {
          settle({ kind: 'missing' });
          return true;
        }
        // ④ 非 running 即终态
        if (view.status !== 'running') {
          settle({ kind: 'terminal', view });
          return true;
        }
        // ⑤ running：调用方中止 / 超时
        if (opts.signal?.aborted || nowFn() >= deadline) {
          settle({ kind: 'timeout', view });
          return true;
        }
        return false;
      } catch {
        // 瞬时读盘异常：不提前判 missing，等下一轮轮询 / 超时兜底
        return false;
      }
    };

    if (check()) return;

    listener = (): void => {
      if (settled) return;
      check();
    };
    let set = finishListeners.get(key);
    if (!set) { set = new Set(); finishListeners.set(key, set); }
    set.add(listener);

    abortListener = (): void => { settle({ kind: 'timeout', view: getFindView(scope, eventId) }); };
    opts.signal?.addEventListener('abort', abortListener, { once: true });

    /*
     * 兜底轮询定时器**不能 unref**：等待期间若进程只剩这个定时器（如 CLI / 单测），
     * unref 会让事件循环提前结束、超时永不触发。所有收口路径都经 cleanup 清掉它，
     * 不存在句柄泄漏。
     */
    timer = setInterval(() => {
      if (check()) return;
    }, pollMs);
  });
}

/** 仅测试：收窄并发 / 队列（与 `DeepFindDeps.limits` 同源，不引入第二套开关） */
export interface FindServiceDeps {
  config?: FindConfig;
  kiConfig?: KiConfig;
  llm?: DeepFindDeps['llm'];
  runTool?: DeepFindDeps['runTool'];
  viewMembers?: DeepFindDeps['viewMembers'];
  hardTimeoutMs?: number;
  limits?: DeepFindDeps['limits'];
  nowFn?: () => number;
}

export interface StartFindOptions {
  /** 检索范围（HTTP 层用 `resolveFindTargets` 解析后传入，授权判定不在这层） */
  targets: string[];
  /** 配置里存在但本次被剔除的项（无权限 / 已不存在 / 视图无成员） */
  skippedTargets?: Array<{ name: string; reason: 'forbidden' | 'missing' | 'view-members-changed' }>;
  /** 调用方授权集（`null` = 本机不限权）；传给模型工具，允许自选 scope */
  authScopes?: string[] | null;
  /**
   * 新建事件后自动触发时传：终态把候选前 `max` 篇逐篇加入参考文档。
   * 手动查找不传，保持「只出候选、由人确认」的现有语义。
   */
  autoAdd?: { max: number };
  /** 总结来源；自动触发传 `auto`，缺省 `manual` */
  origin?: 'auto' | 'manual';
  deps?: FindServiceDeps;
}

export interface StartFindResult {
  ok: true;
  eventId: string;
  reused: boolean;
  view: FindRunViewDto | null;
}

/**
 * 启动一次后台查找。
 *
 * · 已有活跃 run 或磁盘 `running`（且未被归一为僵尸）→ 复用，不重复烧模型；
 * · 门禁在返回 202 之前跑完 —— 配置类失败必须让用户当场看到，而不是轮询半天；
 * · `void executeFindBackground(...)`：不阻塞响应，daemon 进程活着它就跑完。
 */
export async function startEventFind(
  scope: string,
  eventRef: string,
  opts: StartFindOptions,
): Promise<StartFindResult> {
  const deps = opts.deps;
  const nowFn = deps?.nowFn ?? (() => Date.now());
  const event = findEventIn(readAllEvents(scope), eventRef);
  if (!event) throw new GovernanceError('EVENT_NOT_FOUND', `事件「${eventRef}」不存在`);

  const key = runKey(scope, event.id);
  const current = readNormalizedFindDoc(scope, event.id);
  if (activeRuns.has(key) || current.draft?.status === 'running') {
    return { ok: true, eventId: event.id, reused: true, view: toFindView(current) };
  }
  if (startingRuns.has(key)) {
    /*
     * 第一个调用还没落盘：此时磁盘上可能还是上一轮的 ready 结果，直接返回它会
     * 让面板闪一下旧结果。给 null，前端开始轮询，等 running 落盘后自然接上。
     */
    return { ok: true, eventId: event.id, reused: true, view: null };
  }

  /*
   * 同步占位（在第一个 await 之前）：挡住「两个标签页同时点」的双跑窗口。
   * 占位期间第二个调用返回 reused，前端轮询会看到第一个调用落盘的 running。
   */
  startingRuns.add(key);
  try {
    const cfg = deps?.kiConfig ?? loadConfig();
    const promptCfg = readPromptConfig(cfg).config;
    const findCfg = deps?.config ?? promptCfg.find ?? defaultFindConfig();
    assertFindReady(cfg, findCfg, deps);

    const startedAt = nowFn();
    const runId = `find_${startedAt.toString(36)}_${crypto.randomBytes(3).toString('hex')}`;
    const draft: FindDraft = {
      runId,
      // bootId 由 writeFindStart 统一覆盖为当前进程值，这里给占位
      bootId: '',
      status: 'running',
      startedAt,
      updatedAt: startedAt,
      steps: [],
    };
    const doc = await writeFindStart(scope, event.id, draft);
    const controller = new AbortController();
    activeRuns.set(key, { runId, startedAt, controller });

    void executeFindBackground({
      scope,
      eventId: event.id,
      runId,
      targets: opts.targets,
      skippedTargets: opts.skippedTargets ?? [],
      authScopes: opts.authScopes,
      ...(opts.autoAdd ? { autoAdd: opts.autoAdd } : {}),
      origin: opts.origin ?? 'manual',
      deps,
      controller,
      nowFn,
    });

    return { ok: true, eventId: event.id, reused: false, view: toFindView(doc) };
  } finally {
    startingRuns.delete(key);
  }
}

/** 过程区展示的工具名（与 deep-find-core 的映射保持一致；HTTP 层也复用它） */
export function findToolLabel(name: string): string {
  switch (name) {
    case 'ki_search': return '检索知识库';
    case 'ki_get_module_info': return '读取文档正文';
    case 'ki_group_list': return '查看知识树';
    case 'ki_tag_list': return '查看标签';
    default: return name;
  }
}

/** 自动加入失败原因 → 汇总里给人看的一句话 */
const AUTO_ADD_REASON_TEXT: Record<string, string> = {
  REF_ALREADY_ASSOCIATED: '已关联',
  REF_DOC_NOT_SEARCHABLE: '已屏蔽',
  FIND_TARGET_NOT_AUTHORIZED: '无权限',
  REF_DOC_NOT_FOUND: '不存在',
  REF_LIMIT_EXCEEDED: '超出上限',
  EVENT_CLOSED: '事件已关闭',
  duplicate: '已存在',
};

interface AutoAddOutcome {
  /** 成功加入篇数 */
  added: number;
  /** 成功加入中当前为「不可检索」的篇数（检索搜不到，但按名仍可读 —— 只提示，不影响可用性） */
  hiddenAdded: number;
  /** 实际尝试篇数（候选截断后） */
  attempted: number;
  /**
   * 成功加入的候选键（`scope\0group\0name`，与前端 `keyOf` 同构）。
   * 终态回写进 payload（`autoAdded`），面板据此把这几条标成「已加入」而不是
   * 待确认候选——自动加入发生在结果落盘之后，不回写的话用户会看到
   * 「5 篇待勾选」而它们其实已经进了参考文档（#140 实测症状 2）。
   */
  addedKeys: string[];
  /** 失败原因 → 篇数 */
  rejected: Map<string, number>;
  eventClosed: boolean;
  eventDeleted: boolean;
}

/**
 * 自动加入候选（前 N 篇，逐篇容错）。
 *
 * 为什么逐篇调 `addRefs` 而不是一次批量：`addRefs` 遇到第一篇不合格就整批抛错，
 * 一篇已关联会导致 10 篇全不进 —— 与「能加的先加、失败的汇总」语义相反。
 * 每篇仍走同一套治理校验（已关联 / 不可检索 / 权限 / 上限），不绕过任何红线。
 */
async function autoAddCandidates(
  scope: string,
  eventId: string,
  candidates: DeepFindSearchResult['candidates'],
  authScopes: string[] | null | undefined,
  max: number,
): Promise<AutoAddOutcome> {
  const outcome: AutoAddOutcome = {
    added: 0,
    hiddenAdded: 0,
    attempted: 0,
    addedKeys: [],
    rejected: new Map(),
    eventClosed: false,
    eventDeleted: false,
  };
  const fail = (code: string): void => {
    outcome.rejected.set(code, (outcome.rejected.get(code) ?? 0) + 1);
  };

  for (const c of candidates.slice(0, Math.max(0, max))) {
    outcome.attempted += 1;
    try {
      const r = await addRefs(scope, eventId, {
        docs: [{
          ...(c.scope && c.scope !== scope ? { sourceScope: c.scope } : {}),
          group: c.group,
          name: c.name,
          score: c.score,
        }],
        addedBy: 'ai',
        // null = 本机不限权；不传 tokenScopes 会跳过跨库鉴权，不能这么干
        ...(authScopes ? { tokenScopes: authScopes } : {}),
      });
      outcome.added += r.added;
      // 键与前端 keyOf 同构（源库\0group\0name）：跨库同名不能共用标记
      if (r.added > 0) outcome.addedKeys.push(`${c.scope ?? scope}\u0000${c.group}\u0000${c.name}`);
      if (r.added > 0 && c.visibility === 'hidden') outcome.hiddenAdded += 1;
      if (r.skipped.length > 0) fail('duplicate');
    } catch (err) {
      const code = err instanceof GovernanceError ? err.code : 'ADD_FAILED';
      fail(code);
      // 事件已关闭 / 已删除：后续必然同样失败，停止尝试。
      // 「到上限」不 break：逐篇计入未加入，汇总里的数量才与候选对得上。
      if (code === 'EVENT_CLOSED') {
        outcome.eventClosed = true;
        break;
      }
      if (code === 'EVENT_NOT_FOUND') {
        outcome.eventDeleted = true;
        break;
      }
    }
  }
  return outcome;
}

/** 自动查找的一条汇总（模型总结附在后，便于回看“为什么加”） */
function composeAutoSummary(
  outcome: AutoAddOutcome,
  candidateCount: number,
  modelSummary?: string,
  memories?: Array<{ scope: string; relationKey: string; title: string; anchor: string; reason: string }>,
): string {
  /** 短路分支补记忆段（唯一追加点在 deep-find-core，modelSummary 缺失时这里补回） */
  const withMemory = (head: string): string => {
    if (!memories || memories.length === 0) return head;
    if (head.includes('相关记忆（')) return head;
    const lines = memories.slice(0, 5).map((m) => {
      const anchor = m.anchor ? `【${m.anchor}】` : '';
      const reason = (m.reason || '').trim().slice(0, 120);
      return `- ${anchor}${m.title}${reason ? `：${reason}` : ''}`;
    });
    return `${head}\n相关记忆（${Math.min(memories.length, 5)} 条）：\n${lines.join('\n')}`;
  };
  if (outcome.eventDeleted) return '';
  if (outcome.eventClosed) {
    // 当前单进程下 addRefs 同步成串、加入中途被关闭无法交错（added 恒为 0）；
    // 带计数是防御口径——addRefs 一旦变异步或多进程写入，汇总仍与 refs 实际一致。
    return withMemory(outcome.added > 0
      ? `自动查找完成：事件已关闭，已加入 ${outcome.added} 篇，其余未加入`
      : '自动查找完成：事件已关闭，未加入参考文档');
  }
  if (candidateCount === 0) {
    return withMemory(modelSummary
      ? `自动查找完成：没有找到可加入的文档；${modelSummary}`
      : '自动查找完成：没有找到可加入的文档');
  }
  const notAdded = outcome.attempted - outcome.added;
  const reasons = [...outcome.rejected.entries()]
    .map(([code, n]) => `${AUTO_ADD_REASON_TEXT[code] ?? '校验失败'} ${n}`)
    .join('、');
  const head = notAdded > 0
    ? `自动查找完成：加入 ${outcome.added} 篇；${notAdded} 篇未加入${reasons ? `（${reasons}）` : ''}`
    : `自动查找完成：加入 ${outcome.added} 篇`;
  const hiddenNote = outcome.hiddenAdded > 0
    ? `；其中 ${outcome.hiddenAdded} 篇当前不可检索（检索搜不到，按名仍可读）`
    : '';
  return modelSummary ? `${head}${hiddenNote}；${modelSummary}` : `${head}${hiddenNote}`;
}

interface ExecuteFindArgs {
  scope: string;
  eventId: string;
  runId: string;
  targets: string[];
  skippedTargets: NonNullable<StartFindOptions['skippedTargets']>;
  authScopes?: string[] | null;
  autoAdd?: { max: number };
  origin: 'auto' | 'manual';
  deps?: FindServiceDeps;
  controller: AbortController;
  nowFn: () => number;
}

async function executeFindBackground(args: ExecuteFindArgs): Promise<void> {
  const { scope, eventId, runId, targets, skippedTargets, authScopes, deps, controller, nowFn } = args;
  const key = runKey(scope, eventId);

  /**
   * 进度写盘串行化：`onProgress` 在模型每轮工具调用后触发，若并发写会乱序
   * （后到的旧快照覆盖新快照）。这里排成一条链，单次失败只告警不中断查找。
   */
  let writeChain: Promise<unknown> = Promise.resolve();
  const enqueue = (fn: () => Promise<unknown>): Promise<unknown> => {
    writeChain = writeChain.then(fn).catch((err: unknown) => {
      console.warn(`[find] 进度落盘失败（${eventId}/${runId}）：${(err as Error).message}`);
    });
    return writeChain;
  };

  let liveCalls: RefSearchCall[] = [];
  try {
    const result = await runDeepFindAsSearchResult(scope, eventId, {
      targets,
      ...(deps?.config ? { config: deps.config } : {}),
      ...(deps?.kiConfig ? { kiConfig: deps.kiConfig } : {}),
      ...(deps?.llm ? { llm: deps.llm } : {}),
      ...(deps?.runTool ? { runTool: deps.runTool } : {}),
      ...(deps?.viewMembers ? { viewMembers: deps.viewMembers } : {}),
      // undefined = 未知（保持范围锁定）；null = 本机不限权
      ...(authScopes !== undefined ? { tokenScopes: authScopes } : {}),
      signal: controller.signal,
      ...(deps?.hardTimeoutMs !== undefined ? { hardTimeoutMs: deps.hardTimeoutMs } : {}),
      ...(deps?.limits ? { limits: deps.limits } : {}),
      ...(deps?.nowFn ? { nowFn: deps.nowFn } : {}),
      onProgress: (call) => {
        liveCalls = [...liveCalls, {
          kind: 'tool',
          name: call.name,
          label: findToolLabel(call.name),
          ms: call.ms,
          args: JSON.stringify(call.args).slice(0, 300),
          ...(call.ok ? {} : { note: '调用返回错误' }),
        }];
        const steps: RefSearchStep[] = [{
          name: 'tools',
          ms: 0,
          metrics: { calls: liveCalls.length, ok: liveCalls.filter((c) => !c.note).length },
          calls: liveCalls,
        }];
        void enqueue(() => updateFindIfMatch(scope, eventId, runId, (d) => ({
          ...d,
          steps,
          updatedAt: nowFn(),
        })));
      },
    });

    const finishedAt = nowFn();
    /*
     * 总结先落 `.refs.json`，再翻终态：轮询看到 ready 时总结一定已经可读，
     * 不会出现「候选已出、总结还没到」的闪烁。
     *
     * 自动触发（autoAdd）必须在这里先加引用、再写总结：轮询看到 ready 时，
     * 「加入 N 篇 / 未加入 M 篇」已经包含在同一条 lastFind 里。
     */
    let summarySavedAt: number | undefined;
    let summarySaveError: string | undefined;
    let summaryText = result.summary;
    let autoAddedKeys: string[] | undefined;
    if (args.autoAdd) {
      const outcome = await autoAddCandidates(
        scope,
        eventId,
        result.candidates,
        authScopes,
        args.autoAdd.max,
      );
      // 记忆段已在 deep-find-core 的 summary 里追加过一次；这里传 memories 仅供短路分支补回
      summaryText = composeAutoSummary(outcome, result.candidates.length, result.summary, result.memories) || undefined;
      if (outcome.addedKeys.length > 0) autoAddedKeys = outcome.addedKeys;
    }
    /*
     * 事件可能已被删除（删除与后台收尾是并发的）：此时不能再写 `.refs.json`，
     * 否则会在事件目录里留下一个没有事件主体的孤儿引用文件。
     */
    if (summaryText && findEventIn(readAllEvents(scope), eventId)) {
      try {
        await saveLastFind(scope, eventId, {
          summary: summaryText.slice(0, 2000),
          ...(result.uncertainties && result.uncertainties.length > 0
            ? { uncertainties: result.uncertainties.slice(0, 8) }
            : {}),
          origin: args.origin,
          at: finishedAt,
        });
        summarySavedAt = finishedAt;
      } catch (err) {
        summarySaveError = (err as Error).message;
      }
    }

    // steps 只存一份：result 里留空，`getFindView` 读的时候再合并
    const { steps: _steps, ...rest } = result;
    void _steps;
    const payload: Omit<RefSearchResultDto, 'steps'> = {
      ...rest,
      // 自动触发的「加入 N 篇 / 未加入 M 篇」要随候选一起可回看（面板收起态也读它）
      ...(summaryText ? { summary: summaryText } : {}),
      // 自动加入成功的候选键：面板据此标「已加入」，不再当成待勾选候选（#140 症状 2）
      ...(autoAddedKeys ? { autoAdded: autoAddedKeys } : {}),
      ...(skippedTargets.length > 0 ? { skippedTargets } : {}),
    };
    await enqueue(() => updateFindIfMatch(scope, eventId, runId, (d) => ({
      ...d,
      status: 'ready',
      steps: result.steps,
      result: payload,
      updatedAt: finishedAt,
      ...(summarySavedAt !== undefined ? { summarySavedAt } : {}),
      ...(summarySaveError !== undefined ? { summarySaveError } : {}),
    })));
  } catch (err) {
    const ge = err instanceof GovernanceError ? err : null;
    /*
     * `FIND_CANCELED` 是**用户主动停止**（`cancelEventFind`）或进程关停，
     * 与真正的失败分开：前端据此显示「已停止 + 重新查找」，不弹红色错误。
     */
    const canceled = ge?.code === 'FIND_CANCELED';
    const finishedAt = nowFn();
    const message = (err as Error)?.message ?? String(err);
    /*
     * 自动触发失败也要留一条可回看的汇总（事件创建本身不受影响）。
     * 用户主动取消不写“失败”，避免把人的决定说成故障。
     */
    if (args.autoAdd && !canceled) {
      try {
        if (findEventIn(readAllEvents(scope), eventId)) {
          await saveLastFind(scope, eventId, {
            summary: `自动查找失败：${message}；事件已正常创建`,
            origin: 'auto',
            at: finishedAt,
          });
        }
      } catch {
        /* 汇总写入失败不掩盖原始错误 */
      }
    }
    await enqueue(() => updateFindIfMatch(scope, eventId, runId, (d) => ({
      ...d,
      status: canceled ? 'cancelled' : 'failed',
      error: {
        ...(ge?.code ? { code: ge.code } : {}),
        message,
      },
      updatedAt: finishedAt,
    })));
  } finally {
    // 先通知等待者、再移除 activeRuns：唤醒后立刻查 listActiveFindIds / isFindActive 不会看到"终态已落盘但仍在跑"的残留
    notifyFindFinished(scope, eventId);
    const cur = activeRuns.get(key);
    if (cur?.runId === runId) activeRuns.delete(key);
  }
}
