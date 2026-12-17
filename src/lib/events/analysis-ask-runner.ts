/**
 * analysis-ask-runner.ts —— 事件「追问这次分析」执行器（B2 → 2026-11-19 带工具再调查）
 *
 * ═══ 定位（2026-11-19 升级）═══
 * 从「对定稿结果答疑、不给工具」升级为「带只读工具再调查」：
 *   · 工具面 = 源码只读 `fs_*` + 知识库只读 `ki_*` 四件套（与分析同源，不含编排层工具）；
 *   · 上下文 = 事件摘要 + 结论 + 候选前 5 + 已确认前 5 + 最近 2 轮 + 已挂文档清单；
 *   · 轮次上限 5，达上限移除 tools 强制作答；每轮开头复查 runId（分析被重跑则终止）；
 *   · **取消硬预算**：兜底只留单轮请求超时（300s）+ 首字节超时（30s）；
 *   · 限流独立（6 次/60s·scope、并发 2），不再与 `ki_ask` 共享（见 ask-limiter followupLimiter）。
 *
 * ═══ 取消（2026-11-24）═══
 * 能终止一轮追问的有两条，都走同一个 `AbortController`：
 *   · 用户点「停止」→ `cancelEventAsk`（路由 `POST /analysis/ask/cancel`）；
 *   · 单轮请求超时 / 首字节超时（由 `streamChat` 自己 abort）。
 * 两者收口不同：**有正文都落库**（同分析 partial 语义），无正文时按 `canceledByUser`
 * 分别抛 `ANALYSIS_ASK_CANCELED`（主动停）与 `ANALYSIS_ASK_TIMEOUT`（超时）——
 * 用同一个码会让「我自己停的」显示成「回答超时，请重试」。
 *
 * 闸门顺序：事件存在 → 草稿存在 → 归一后是否 running → 问题长度 → 模型可用/已确认外发
 * → 追问限流/并发 → 组装上下文 → 工具循环 → 落库。
 */

import crypto from 'node:crypto';
import { loadConfig, type KiConfig } from '../config.js';
import {
  streamChat,
  resolveLlmStatus,
  type ChatTurn,
  type ToolDef,
  type LlmStatus,
} from '../chat/llm-client.js';
import { createAskLimiter } from '../chat/ask/ask-limiter.js';
import { ASK_TOOL_MAX_ROUNDS, ASK_QUESTION_MAX_CHARS } from '../chat/ask/ask-contract.js';
import {
  ANALYSIS_WRITE_TOOL_NAMES,
  defaultPromptConfig,
  readPromptConfig,
  resolveEffectiveLlm,
  type AnalysisConfig,
  type PromptConfig,
} from '../chat/prompt-config.js';
import { resolveAiResources } from '../ai-resources.js';
import type { CodeRootsResolution } from '../code-roots.js';
import { runToolRounds } from '../agent-turn.js';
import { GovernanceError } from '../governance-errors.js';
import { inferAnalysisView, resolveKindLabel, viewProfile } from './analysis-view.js';
import { chainToLines } from './conclusion-chain.js';
import { DATA_FLOW_MAX_CHARS, DATA_FLOW_MAX_LINES } from './data-flow.js';
import { readCommitsDoc } from './commits-store.js';
import { readIssuesDoc } from './issues-store.js';
import { prepareEventWorkspace } from './workspace-service.js';
import { resolveEventRootContext } from './event-code-roots.js';
import { buildEventEvidenceContext, EVENT_EVIDENCE_DATA_GUARD } from './event-evidence-context.js';
import {
  isAnalysisActive,
  readNormalizedAnalysisDoc,
  buildKbReadToolEntries,
  buildKbWriteToolEntries,
  isAnalysisToolEnabled,
  ANALYSIS_TOOL_RESPONSE_CHARS,
  DSML_FORCE_ANSWER_SYSTEM,
} from './analysis-runner.js';
import {
  FS_READ_MAX_FILE_BYTES,
  createFsToolEntries,
  isSensitiveRelPath,
  type AnalysisToolEntry,
  type FsSandboxContext,
} from './analysis-fs-tools.js';
import { collectMembers } from './event-service.js';
import { readRefs } from './refs-store.js';
import { appendAskTurn, readAskDoc, startAskRunning, type AskRunningTracker } from './analysis-ask-store.js';
import { diffProposal, extractProposal, validateProposal, type ProposalDiff } from './analysis-ask-patch.js';
import type { AnalysisAskTurn, AskProposal, AskRunningStep, EventAnalysisAskDoc, EventWorkspaceRecord } from './types.js';

/** 单条回答上限（超长截断；模板已不再限制字数，硬上限即此值） */
export const ASK_ANSWER_MAX_CHARS = 4000;
/**
 * 追问上下文里结论区的**预算**。
 *
 * 2026-11-23 与 H10 同步提到 4000：结论本身可到 4000 字，若这里只喂 1200，
 * 模型看到的是被截断的结论 —— 而 S03 的"补丁覆盖结论"是在这个视图上生成的，
 * 一旦确认覆盖就会把没看到的尾巴删掉。宁可多喂几千字符（上下文上限 1000K）。
 */
const CONCLUSION_CHARS = 4000;
const CANDIDATES_USED = 5;
const CONFIRMED_USED = 5;
const HISTORY_TURNS = 2;
const HISTORY_Q_CHARS = 200;
const HISTORY_A_CHARS = 400;
const DESC_CHARS = 800;
/** 预期效果进追问 prompt 的截断长度：与描述同量级，长文截断不影响「往哪修」的判断 */
const EXPECTED_CHARS = 800;
const DOCS_MAX = 20;
const THINKING_EVENT_MAX = 500;
const ANALYSIS_REQUEST_TIMEOUT_MS = 300_000;

/**
 * 追问独立限流实例（2026-11-19 决策 B）：6 次/60s·scope、并发 2。
 * 与 `ki_ask` 的默认实例隔离 —— 带工具后单次重得多，共享会互相挤占。
 * 窗口计数不回滚、finally 必释放的语义由 createAskLimiter 保证。
 */
const followupLimiter = createAskLimiter({ rateMax: 6, concurrentMax: 2 });

// ─── 列表页标记用的进程内状态（2026-11-23 · 事件列表「追问中 / 追问完成」）───

/**
 * 正在追问的事件（内存 Map，**不碰磁盘**）。
 *
 * 与 `activeRuns`（分析）同构：`GET /governance/events/running` 4s 轮询读它，
 * 前端在列表行上打「追问中」浮标。之所以不扫磁盘的 `.ask.running.json`：
 * 那是给「切页回来接续」用的单事件快照，扫全库要 readdir + 逐文件读，
 * 而这里只需要一个 id 列表，内存即可、且与分析的标记同生命周期（重启即清）。
 *
 * 2026-11-24 起同时承载「停止」所需的 `controller` 与 `canceledByUser` 标记
 * —— 与分析侧 `activeRuns` 完全同构（见 `cancelEventAnalysis`）。在此之前
 * `controller` 只活在 `askEventAnalysis` 的局部作用域里，外部拿不到、停不下来。
 */
interface ActiveAsk {
  startedAt: number;
  controller: AbortController;
  /**
   * 用户点了「停止」。
   *
   * 与分析的差别：追问没有总时长预算，abort 的来源也只有这一个，
   * 所以它唯一的作用是**区分收口文案**（超时 vs 主动停止）与**不记「失败」徽标**。
   */
  canceledByUser?: boolean;
}

const activeAsks = new Map<string, ActiveAsk>();

/** 最近结束的追问（列表行「追问完成 / 追问失败」；上限裁剪，重启即清） */
export interface FinishedAsk {
  eventId: string;
  /** 成功时才有的那一轮 id —— 前端据此判断「是否已看过这条结果」 */
  turnId: string | null;
  status: 'ok' | 'failed';
  at: number;
}

const finishedAsks = new Map<string, FinishedAsk>();
const FINISHED_ASKS_MAX = 200;

function askKey(scope: string, eventId: string): string {
  return `${scope}\u0000${eventId}`;
}

/** 该 scope 下正在追问的事件 id 清单（供列表「追问中」标记） */
export function listActiveAskIds(scope: string): string[] {
  const prefix = `${scope}\u0000`;
  const ids: string[] = [];
  for (const key of activeAsks.keys()) {
    if (key.startsWith(prefix)) ids.push(key.slice(prefix.length));
  }
  return ids;
}

/**
 * 手动停止追问（2026-11-24）。
 *
 * 与 `cancelEventAnalysis` 同构：只置标记 + `abort()`，**不在这里写盘** ——
 * 终态（有内容落库 / 无内容抛 `ANALYSIS_ASK_CANCELED`）由 runner 的收口分支决定，
 * 避免与 finally 的清理、运行态删除打架。
 *
 * 幂等：没在跑就返回 false（按钮可能被点两次、或刚好在收口，不该报错）。
 * 返回 true 只代表「abort 已发出」，SSE 端真正结束还要等当前这一轮让出
 * （工具执行段若拿不到可中断的实现，最坏要等这一轮工具返回）。
 *
 * ⚠ 并发边界：`activeAsks` 每个 `(scope, event)` 只有一条记录，同事件并出两轮时
 * 后注册的覆盖前一条 —— 那时本函数只能停掉**后注册**的那一轮，另一轮自己跑完。
 * 并发上限来自限流（`concurrencyMax: 2`）；前端已用 `asking || remote` 挡住同页重发，
 * 跨标签页仍可能踩到。要根治得把 `activeAsks` 的值改成按轮 id 的集合（另案）。
 */
export function cancelEventAsk(scope: string, eventId: string): boolean {
  const run = activeAsks.get(askKey(scope, eventId));
  if (!run) return false;
  run.canceledByUser = true;
  run.controller.abort();
  return true;
}

/** 该 scope 下最近结束的追问（供列表「追问完成 / 追问失败」徽标） */
export function listFinishedAsks(scope: string): FinishedAsk[] {
  const prefix = `${scope}\u0000`;
  const out: FinishedAsk[] = [];
  for (const key of finishedAsks.keys()) {
    if (key.startsWith(prefix)) out.push(finishedAsks.get(key)!);
  }
  return out;
}

/** 记一条结束态；超上限丢最早插入的（Map 迭代顺序 = 插入顺序） */
function rememberFinishedAsk(key: string, ask: FinishedAsk): void {
  finishedAsks.set(key, ask);
  while (finishedAsks.size > FINISHED_ASKS_MAX) {
    const oldest = finishedAsks.keys().next().value;
    if (oldest === undefined) break;
    finishedAsks.delete(oldest);
  }
}

/** 新一轮开跑：上一轮的「完成」徽标立刻作废（列表该显示「追问中」） */
function forgetFinishedAsk(key: string): void {
  finishedAsks.delete(key);
}

/**
 * 删事件时清掉「已结束追问」登记（2026-11-30）。
 *
 * 与 `forgetFinishedAnalysis` 同因：事件删掉后列表行消失，而侧栏红点读的正是这份缓存 ——
 * 不清它，那条会一直算「有一份没看过的追问」，且点不进任何地方，红点再也灭不掉。
 */
export function forgetFinishedAskForEvent(scope: string, eventId: string): void {
  forgetFinishedAsk(askKey(scope, eventId));
}

/** 供治理层传进来的最小事件形状 */
export interface AskTargetEvent {
  id: string;
  shortId?: number;
  title: string;
  description?: string | null;
  /**
   * 预期效果（2026-11-24）。可选：旧调用方（测试 / 老事件）没有该字段，
   * 缺省按「（空）」处理，不让追问因为新字段缺失而失败。
   */
  expectedEffect?: string | null;
  /**
   * 事件类型 id（2026-11-20）：只用于把结论链的措辞对齐到本次分析的视角 ——
   * 卡面写「差距与成因」、喂给模型写「根本原因」会让模型顺着错词答。
   * 缺省（旧调用方 / 测试）按原模板 `fault` 处理。
   */
  typeId?: string;
}

/**
 * SSE 转发给前端的过程步骤事件（追加事件，旧前端忽略）。
 *
 * 2026-11-19 步骤流：每类步骤一个稳定 `id`，`text` 为该步骤的**累积全文**（不是增量），
 * 前端按 id upsert 成步骤列表 —— 像 AI 分析过程区那样逐步增长、实时滚动。
 * 保留 tool/thinking 两种原子事件供只需要单次提示的消费者（本前端已改用 step）。
 */
export type AskStep = {
  id: string;
  kind: 'thinking' | 'tool' | 'answer';
  /** 步骤标题，如「第 1 轮 · 核查证据」「读取 fs_read」 */
  label: string;
  /** 累积文本（thinking 的思考正文 / tool 的结果摘要 / answer 的正文） */
  text: string;
  at: number;
};

export type AskProgressEvent =
  | { type: 'step'; step: AskStep }
  | { type: 'tool'; name: string; label: string }
  | { type: 'thinking'; text: string };

export interface AskEventAnalysisArgs {
  question: string;
  /** 限流主体：HTTP 层无身份，固定 'local' */
  principalKey?: string;
  /**
   * 调用方授权范围（`null` = 本机不限权；2026-11-25 批 3-C）。
   * 与 AI 分析同口径：不传 = 只读工具保持锁定；传了才允许模型自选 scope。
   */
  authScopes?: string[] | null;
  /** 流式答案增量回调（只吐最终 answer 文本，不掺工具响应） */
  onDelta?: (text: string) => void;
  /** 进度事件回调（tool / thinking，只推不落盘） */
  onEvent?: (event: AskProgressEvent) => void;
  deps?: {
    loadConfigFn?: typeof loadConfig;
    resolveLlmStatusFn?: typeof resolveLlmStatus;
    streamChatFn?: typeof streamChat;
    nowFn?: () => number;
    /** 仅测试注入：模拟 KB 工具执行，不连真实向量库 */
    kbExecutor?: {
      getModuleInfo?: (args: { scope: string; group: string; relation: string; startLine?: number; startChar?: number; maxChars?: number }) => Promise<unknown>;
      search?: (args: { scope: string; query: string; mode: 'hybrid' | 'fulltext'; limit: number }) => Promise<unknown>;
    };
  };
}

function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

interface DocRef { group: string; name: string }

/** 把本次分析压成受字数上限约束的上下文（含已挂文档清单，不含正文/snippet） */
function buildContext(args: {
  event: AskTargetEvent;
  draft: NonNullable<ReturnType<typeof readNormalizedAnalysisDoc>['draft']>;
  confirmed: Array<{ file: string; line: number; why: string }>;
  history: AnalysisAskTurn[];
  attachedDocs: { members: DocRef[]; refs: DocRef[] };
  /** 工作区对齐证据块（仅 workspace 模式；legacy 不传） */
  evidenceBlock?: string;
}): {
  text: string;
  stats: {
    conclusionChars: number;
    candidatesUsed: number;
    confirmedUsed: number;
    historyUsed: number;
    attachedDocsUsed: { members: number; refs: number };
  };
} {
  const { event, draft, confirmed, history, attachedDocs } = args;
  /*
   * 结论区 = 一句话总结 + 因果链逐行（2026-11-19）。
   * 只喂 conclusion 会让追问丢掉全部细节 —— 分层后 conclusion 被收窄成一句总结，
   * 根因/影响/建议都在 chain 里，不带上的话模型答"为什么这么修"只能靠猜。
   * 二者共用 `conclusionChars` 预算（口径是"结论区总字数"）。
   */
  const conclusion = draft.conclusion ?? '';
  const chainLines = chainToLines(draft.chain ?? [], inferAnalysisView(event.typeId));
  const conclusionBody = [conclusion, ...chainLines].filter(Boolean).join('\n');
  const cands = draft.candidates.slice(0, CANDIDATES_USED);
  const locs = confirmed.slice(0, CONFIRMED_USED);
  const recent = history.slice(-HISTORY_TURNS);
  const members = attachedDocs.members.slice(0, DOCS_MAX);
  const refs = attachedDocs.refs.slice(0, DOCS_MAX);

  const lines: string[] = [
    `<event>`,
    `标题：${event.title}`,
    event.description?.trim() ? `描述：${clip(event.description.trim(), DESC_CHARS)}` : '描述：（空）',
    /*
     * 预期效果与描述并列（2026-11-24）：追问「怎么验证修好了」时这是唯一依据。
     * 标签里必须写「期望而非现状」—— 主分析 prompt 的块标题已自带这句定性，
     * 追问这条只写裸字段名的话，模型容易把它当已发生的事实复述（challenger 补漏）。
     */
    event.expectedEffect?.trim()
      ? `预期效果（期望而非现状，用于判断往哪修）：${clip(event.expectedEffect.trim(), EXPECTED_CHARS)}`
      : '预期效果（期望而非现状）：（空）',
    `</event>`,
  ];
  if (args.evidenceBlock) lines.push(args.evidenceBlock);
  lines.push('<attached_docs>');
  lines.push('关联文档（仅路径/名称，可用 ki_get_module_info 读正文）：');
  lines.push(...(members.length ? members.map((d) => `- group: ${d.group} | name: ${d.name}`) : ['（无）']));
  lines.push('参考文档（同上）：');
  lines.push(...(refs.length ? refs.map((d) => `- group: ${d.group} | name: ${d.name}`) : ['（无）']));
  lines.push('</attached_docs>');
  if (conclusionBody) {
    lines.push('<conclusion>', clip(conclusionBody, CONCLUSION_CHARS), '</conclusion>');
  }
  /*
   * 数据链路（2026-11-24 · S03 §3.1）：提示词要求模型「结论变了必须同时给新链路，
   * 链路没变就不要写该字段」—— 不把当前链路喂进来，模型根本没法判断"变没变"，
   * 只能每轮重写一遍（噪音）或干脆不给（漏改）。换行原样保留，别 `oneLine` 压平。
   */
  if (draft.dataFlow) {
    lines.push('<data_flow>', clip(draft.dataFlow, DATA_FLOW_MAX_CHARS), '</data_flow>');
  }
  if (cands.length) {
    lines.push('<candidates>');
    for (const c of cands) {
      lines.push(`- ${c.file}:${c.line}｜${clip(c.why, 200)}｜置信度 ${c.confidence}`);
    }
    lines.push('</candidates>');
  }
  if (locs.length) {
    lines.push('<confirmed>');
    for (const l of locs) lines.push(`- ${l.file}:${l.line}｜${clip(l.why, 200)}`);
    lines.push('</confirmed>');
  }
  if (recent.length) {
    lines.push('<history>');
    for (const t of recent) {
      lines.push(`问：${clip(t.question, HISTORY_Q_CHARS)}`);
      lines.push(`答：${clip(t.answer, HISTORY_A_CHARS)}`);
    }
    lines.push('</history>');
  }

  return {
    text: lines.join('\n'),
    stats: {
      conclusionChars: conclusionBody ? Math.min(conclusionBody.length, CONCLUSION_CHARS) : 0,
      candidatesUsed: cands.length,
      confirmedUsed: locs.length,
      historyUsed: recent.length,
      attachedDocsUsed: { members: members.length, refs: refs.length },
    },
  };
}

/**
 * 解析本次追问可用的只读工具条目（源码 fs_* + 知识库 ki_*，复用分析的工厂）。
 *
 * 2026-12-02（事件 #121）：由**单根**改为**多根**，解析口径与主分析 / 页面对话统一到
 * `lib/code-roots.ts`。改造前此处只认事件所属库的 `targetDir`，关联知识库的代码目录
 * 一律读不到（注释里写的「S-03 范围只覆盖主分析」）。现在关联库与视图成员都能进根，
 * 失败原因经 `codeRoots.skipped` 回传，供调用方展示。
 *
 * 安全口径不变：`denyPath` / `maxFileBytes` 照旧传入 —— 多根只扩大**可读范围**，
 * 不放松敏感文件与单文件大小限制。
 */
function buildAskToolEntries(
  scope: string,
  cfg: KiConfig,
  /**
   * 工具开关域（`analysis.tools`）与目录（`shared.targetDirs`）**分开传**：
   * 2026-12-14 起目录是共用配置，工具开关仍属各能力自己的域，混在一个参数里必然读错域。
   */
  analysisCfg: AnalysisConfig,
  promptCfg: PromptConfig,
  deps: AskEventAnalysisArgs['deps'],
  controller: AbortController,
  /** 授权范围；**有该键**才允许模型自选 scope（2026-11-25 批 3-C） */
  scopeOpts?: { authScopes?: string[] | null },
  /** 工作区记录（workspace 模式替换命中根；legacy 为 null） */
  workspace: EventWorkspaceRecord | null = null,
): {
  entries: readonly AnalysisToolEntry[];
  codeRoots: CodeRootsResolution;
} {
  const rootCtx = resolveEventRootContext({
    config: cfg,
    scope,
    promptConfig: promptCfg,
    authScopes: scopeOpts?.authScopes,
    workspace,
  });
  const codeRoots = rootCtx.resolved;
  let fsEntries: readonly AnalysisToolEntry[] = [];
  if (codeRoots.roots.length > 0) {
    const fsCtx: FsSandboxContext = {
      // 首根必是主根（`resolveCodeRoots` 保证主 scope 优先写入）；单根时不传 `roots`，
      // 走 `analysis-fs-tools` 的旧单根路径（行为与改造前一致）。
      rawRoot: codeRoots.roots[0]!.realRoot,
      realRoot: codeRoots.roots[0]!.realRoot,
      filesRead: new Set(),
      signal: controller.signal,
      ...(codeRoots.roots.length > 1
        ? {
            roots: codeRoots.roots.map((root) => ({
              label: root.label,
              realRoot: root.realRoot,
              primary: root.primary,
            })),
          }
        : {}),
      /**
       * 追问链路敏感文件拦截（2026-12-02 auto-review 修复，事件 #121 保留）。
       *
       * 主分析已按 Q2 拍板补了 `denyPath` / `maxFileBytes`，追问是**同一批工具、
       * 同一批文件**，漏了它等于「主分析读不到的 .env，追问一句就能读到」。
       */
      denyPath: isSensitiveRelPath,
      maxFileBytes: FS_READ_MAX_FILE_BYTES,
    };
    fsEntries = createFsToolEntries(fsCtx);
  }
  const kbEntries = buildKbReadToolEntries(
    scope,
    cfg,
    deps?.kbExecutor ? { kbExecutor: deps.kbExecutor } : undefined,
    scopeOpts,
  );
  // 写入组与分析共用同一份 `analysis.tools`（REQ-20261123-004 H4；与 REQ-20261123-002 REQ-06 一致）
  const writeEntries = buildKbWriteToolEntries(scope);
  const entries = [...fsEntries, ...kbEntries, ...writeEntries].filter(
    (e) => isAnalysisToolEnabled(analysisCfg, e.name),
  );
  return { entries, codeRoots };
}

/**
 * 本轮补丁的对外视图（S03 §3.5）。
 *
 * `valid:false` 也要下发：前端要能告诉用户"AI 想改但建议不合规、原因是什么"，
 * 而不是假装没有建议（N14）。`diff`/`patch` 仅 `valid:true` 时存在。
 */
export interface AskProposalView {
  valid: boolean;
  reason?: string;
  reasons?: string[];
  diff?: ProposalDiff;
  patch?: AskProposal;
}

export async function askEventAnalysis(
  scope: string,
  event: AskTargetEvent,
  args: AskEventAnalysisArgs,
): Promise<{ turn: AnalysisAskTurn; doc: EventAnalysisAskDoc; proposal?: AskProposalView }> {
  const deps = args.deps;
  const now = (deps?.nowFn ?? (() => Date.now()))();
  const question = args.question.trim();

  // ① 草稿必须存在（未分析就没有可追问的上下文）
  const analysis = readNormalizedAnalysisDoc(scope, event.id);
  if (!analysis.draft) {
    throw new GovernanceError('ANALYSIS_DRAFT_NOT_FOUND', '这次事件还没有分析结果，无法追问');
  }
  const draftRunId = analysis.draft.runId;
  // ② 运行中不追问（归一后的 running 才算，僵尸 draft 视为已失败）
  if (analysis.draft.status === 'running' && isAnalysisActive(scope, event.id)) {
    throw new GovernanceError('ANALYSIS_ALREADY_RUNNING', '分析仍在进行中，等完成后可追问');
  }
  // ③ 问题长度
  if (!question) {
    throw new GovernanceError('ANALYSIS_ASK_QUESTION_TOO_LONG', '问题不能为空');
  }
  if (question.length > ASK_QUESTION_MAX_CHARS) {
    throw new GovernanceError(
      'ANALYSIS_ASK_QUESTION_TOO_LONG',
      `问题过长（${question.length} 字），上限 ${ASK_QUESTION_MAX_CHARS} 字`,
      { limit: ASK_QUESTION_MAX_CHARS },
    );
  }

  // ④ 模型可用 + 已确认外发（与 AI 分析共用同一套闸门口径）
  const cfg = (deps?.loadConfigFn ?? loadConfig)();
  const llmStatus = (deps?.resolveLlmStatusFn ?? resolveLlmStatus)(cfg, cfg._configPath ?? '');
  if (llmStatus.ackRequired) {
    throw new GovernanceError('ANALYSIS_DISCLOSURE_REQUIRED', '尚未确认知识库内容外发给上游模型，请先完成隐私确认');
  }
  if (!llmStatus.enabled) {
    throw new GovernanceError('ANALYSIS_LLM_UNAVAILABLE', llmStatus.reason ?? '未配置 LLM 模型，无法追问');
  }

  // prompt-config 是可选文件（缺失即用默认值）；测试注入的最小 cfg 可能无 dataDir，
  // 此时路径解析会抛错 —— 按"从未配置过"回退默认值，与文件缺失同口径（fail-loud 只对非法内容）。
  let promptCfg: PromptConfig;
  try {
    promptCfg = readPromptConfig(cfg).config;
  } catch {
    promptCfg = defaultPromptConfig();
  }
  // 工具开关仍读 `analysis.tools`；目录是共用配置（下面单独解析）
  const analysisCfg: AnalysisConfig = promptCfg.analysis ?? defaultPromptConfig().analysis!;

  /*
   * 工作区门禁（S-06）：有提交记录时先复用 / 准备事件工作区；失败抛 EVENT_WORKSPACE_*，
   * 且在占用追问限流槽之前失败。无提交记录返回 legacy（行为不变）。
   */
  const workspacePrep = await prepareEventWorkspace(scope, event.id, {
    config: cfg,
    promptConfig: promptCfg,
    draftRunning: isAnalysisActive(scope, event.id),
    ...(Object.prototype.hasOwnProperty.call(args, 'authScopes') ? { authScopes: args.authScopes ?? null } : {}),
    ...(deps ? { deps } : {}),
  });
  const workspace = workspacePrep.mode === 'workspace' ? workspacePrep.workspace : null;

  // ⑤ 追问独立限流 + 并发（6 次/60s·scope、并发 2，不再与 ki_ask 共享）
  const principalKey = args.principalKey ?? 'local';
  const slot = followupLimiter.acquire(principalKey, scope);
  if (!slot.ok) {
    const rate = slot.code === 'ASK_RATE_LIMITED';
    throw new GovernanceError(
      rate ? 'ANALYSIS_FOLLOWUP_RATE_LIMITED' : 'ANALYSIS_FOLLOWUP_BUSY',
      rate
        ? `追问太频繁，请 ${slot.retryAfterSec}s 后再试`
        : `同时进行的追问过多，请 ${slot.retryAfterSec}s 后再试`,
      { retryAfterSec: slot.retryAfterSec },
    );
  }

  /*
   * 运行态（#82）：让「切页 / 刷新」回来的人还能看到这一轮在跑
   * （问题 + 已生成的半截 + 过程步骤）。首写同步、后续 800ms 节流；
   * 成功 / 失败 / 异常三条出口统一由 finally 删除。
   */
  let running: AskRunningTracker | null = null;
  const thisAskKey = askKey(scope, event.id);
  /** 本轮落库的 turn id（null = 没成功，finally 据此记「追问失败」） */
  let askTurnId: string | null = null;
  /*
   * abort 控制器（2026-11-24）：必须在注册 `activeAsks` **之前**创建，
   * 否则「刚开跑就点停止」时 Map 里还没有它，`cancelEventAsk` 会返回 false。
   * 它同时是上游流式与 fs 工具沙箱的中断信号（下游共用同一个 signal）。
   */
  const controller = new AbortController();
  try {
    running = startAskRunning(scope, event.id, { question, runId: draftRunId });
    // 列表标记：这一轮开始 → 显示「追问中」，上一轮的「完成」徽标作废
    activeAsks.set(thisAskKey, { startedAt: now, controller });
    forgetFinishedAsk(thisAskKey);
    const history = readAskDoc(scope, event.id).turns;
    const attachedDocs = {
      members: collectMembers(scope, event.id).map((m) => ({ group: m.group, name: m.name })),
      refs: readRefs(scope, event.id).map((r) => ({ group: r.group, name: r.name })),
    };
    const evidenceBlock = workspace
      ? buildEventEvidenceContext({
        workspace,
        commits: readCommitsDoc(scope, event.id),
        issues: readIssuesDoc(scope, event.id),
      })
      : '';
    const ctx = buildContext({
      event,
      draft: analysis.draft,
      confirmed: analysis.confirmed,
      history,
      attachedDocs,
      ...(evidenceBlock ? { evidenceBlock } : {}),
    });

    const { entries, codeRoots } = buildAskToolEntries(
      scope,
      cfg,
      analysisCfg,
      promptCfg,
      deps,
      controller,
      // 与 startEventAnalysis 同口径：显式传（含 null）才开启只读工具换库
      Object.prototype.hasOwnProperty.call(args, 'authScopes') ? { authScopes: args.authScopes ?? null } : undefined,
      workspace,
    );
    const toolDefs: ToolDef[] = entries.map((e) => e.def);
    const entryMap = new Map(entries.map((e) => [e.name, e] as const));

    /*
     * 补丁槽位必须**把可选值列给模型**：真机实测它会把 root 写成 `root_cause`，
     * 然后被模板校验整份拒掉（降级正确，但白跑一轮）。骨架按事件类型取，与校验同源。
     */
    const patchView = inferAnalysisView(event.typeId);
    const patchKinds = viewProfile(patchView).skeleton
      .map((k) => `${k}（${resolveKindLabel(patchView, k)}）`)
      .join(' / ');

    /*
     * 可读根说明（2026-12-02 · 事件 #121）。
     *
     * 只给**标签**不给绝对路径：这段文本随请求发往上游模型，绝对路径等于把用户名与
     * 服务器目录结构外发（与 `analysis-runner.ts::buildRuntimeEnv` 同口径）。
     * 多根时必须把标签列全，否则模型不知道 `root` 能填什么。
     */
    const targetDirLine = codeRoots.roots.length === 0
      ? '（当前未配置源码目录，只有知识库工具可用；请改用 ki_* 查证。）'
      : codeRoots.roots.length === 1
        ? `可读代码根：${codeRoots.roots[0]!.label}（单根，fs_* 可省略 root）`
        : `可读代码根（${codeRoots.roots.length} 个，fs_* 必填 root）：${codeRoots.roots.map((r) => r.label).join(' | ')}`;

    /*
     * 关联知识库块（2026-12-14）。
     *
     * 追问此前**不注入**关联提示：配置界面上写着"对所有 AI 能力生效"，实际追问读不到，
     * 属口径与实现不一致。现与对话 / 主分析 / 沉淀 / MCP 共用 `resolveAiResources`。
     * 失败方向：空串 → 不注入，绝不阻断追问。
     */
    // 代码根说明（R2/R4）：与主分析同口径，只有真装配了 fs_* 才注入
    const fsExposed = entries.some((e) => e.name.startsWith('fs_'));
    const aiResources = await resolveAiResources({
      config: cfg,
      scope,
      promptConfig: promptCfg,
      authScopes: args.authScopes ?? null,
      includeCodeRoots: fsExposed,
      ...(workspace ? { codeRootsOverride: codeRoots } : {}),
    });
    const scopeLinksBlock = aiResources.scopeLinksBlock;
    const codeRootsBlock = fsExposed ? aiResources.codeRootsBlock : '';

    const systemContent = [
      '你是这次事件分析结果的答疑助手，可调用只读工具重新取证：',
      '先基于给定上下文判断；用户质疑结论或信息不足时，用工具查证（fs_* 读源码、ki_* 读知识库）。',
      targetDirLine,
      attachedDocs.refs.length || attachedDocs.members.length
        ? '已挂文档清单里的 group/name 可用 ki_get_module_info 读取正文。'
        : '本事件未挂文档；如需背景可用 ki_search 检索知识库。',
      ' 引用路径/行号必须来自本次工具返回或给定上下文，不得臆造；查不到就说明查了哪些方向。',
      ` ${EVENT_EVIDENCE_DATA_GUARD}`,
      ' 查证后用中文简洁作答；**正文里不要出现代码块**（唯一的例外是下面的补丁块）；不改文件、不执行系统命令、不调用编排类工具。',
      /*
       * 结论补丁（S03）：让模型在"结论该变"时给结构化建议，由服务端校验 + diff，
       * 前端弹框由用户决定是否覆盖。不输出这块也不会错 —— 只是这轮没有可采纳的建议。
       */
      ' 若这轮回答意味着**分析结论本身应当修改**，请在正文之后另起一行，输出且仅输出一个围栏块：',
      '```ki-conclusion-patch',
      '{"conclusion":"一句话总结","chain":[{"kind":"symptom","text":"节点文本"}],"dataFlow":"步骤 A\\n    ▼\\n步骤 B","reason":"一句话说明改了什么"}',
      '```',
      ` 补丁的硬要求：chain 的 kind **只能**取这几个值：${patchKinds}（不要自造 root_cause / fix_suggestion 之类的名字）；`,
      ' 最多 5 个节点、每节点不超过 200 字（分支 branches 只能挂 root）；',
      'conclusion 不能为空（不要用补丁把结论清空）；结论没有变化时**不要**输出该块。',
      /*
       * 链路缺省语义（2026-11-24 · S03 §3.1）：**不写 = 保留旧链路**。
       * 必须说清这一点，否则模型会以为"不给我就等于要我删掉"，每轮都重写一遍树。
       */
      ` 若结论变了，**必须同时给出新的数据链路**（dataFlow：多行文本树，用 \\n 表示换行，≤${DATA_FLOW_MAX_LINES} 行 / ≤${DATA_FLOW_MAX_CHARS} 字，缩进用空格）；`
        + '数据链路没有变化时**不要**写 dataFlow 字段（不写 = 保留原来的链路）。',
      /*
       * 关联知识库块放**最后**：它与结论补丁协议无关，夹在规则中间会把"补丁块"的说明割裂；
       * 位置上与对话 / 主分析 / 沉淀一致（都在 system 尾部）。`join('')` 是既有拼法，
       * 故这里自带 `\n\n` 分隔，避免与上一句粘成一行。
       */
      scopeLinksBlock ? `\n\n${scopeLinksBlock}` : '',
      codeRootsBlock ? `\n\n${codeRootsBlock}` : '',
    ].join('');

    const messages: ChatTurn[] = [
      { role: 'system', content: systemContent },
      { role: 'user', content: `${ctx.text}\n\n<question>\n${question}\n</question>` },
    ];

    let answer = '';
    /** 本轮已生成正文（每轮开头清零；运行态与答案 flush 共用同一口径，见 syncRunning 注释） */
    let roundContent = '';
    let promptTokens = 0;
    let completionTokens = 0;
    const toolCallNames: string[] = [];
    const streamFn = deps?.streamChatFn ?? streamChat;

    /*
     * 步骤流（2026-11-19）：按 id upsert 累积文本后推给前端。
     * 关键：text 传**累积全文**而非增量 —— 前端用同 id 覆盖即可，无需自己拼接，
     * 也避免增量乱序/丢段导致步骤内容与最终答案对不上。
     */
    const stepText = new Map<string, string>();
    /** 运行态用的步骤快照：按 id upsert，Map 保留首次插入顺序（与前端渲染一致） */
    const stepMeta = new Map<string, AskRunningStep>();
    /**
     * 把「已落定的 answer + 本轮已生成正文」写进运行态。
     *
     * 口径必须**全处统一**：正文既可能在 content 增量里推进，也可能在轮末由 emitStep 推进；
     * 两处各写各的（一处带 roundContent、一处只写 answer）会互相清零 ——
     * 真机实测过：正文到 29 字后被同轮的 emitStep 覆盖成空。
     */
    const syncRunning = (): void => {
      running?.update({
        answer: (answer + roundContent).slice(0, ASK_ANSWER_MAX_CHARS),
        steps: [...stepMeta.values()],
      });
    };
    const emitStep = (id: string, kind: AskStep['kind'], label: string, delta: string): void => {
      const text = (stepText.get(id) ?? '') + delta;
      stepText.set(id, text);
      const step: AskStep = { id, kind, label, text, at: now };
      stepMeta.set(id, step);
      args.onEvent?.({ type: 'step', step });
      syncRunning();
    };

    /*
     * 轮次循环交给公共骨架（事件 #141 · L3 S-02）：
     * 轮次计数 / 工具分发 / 结果打包 / 强制作答撤 tools 由 agent-turn 统一；
     * 追问的领域语义（runId 复查、逐段运行态、过渡语步骤）走钩子。
     */
    // 复用上面已读的 promptCfg 快照（追问与沉淀/分析同一口径）
    const effectiveLlm = resolveEffectiveLlm(cfg, promptCfg);
    const loopResult = await runToolRounds({
      messages,
      tools: toolDefs,
      llm: {
        baseURL: effectiveLlm?.baseURL ?? '',
        apiKey: effectiveLlm?.apiKey ?? '',
        model: effectiveLlm?.model ?? '',
        temperature: effectiveLlm?.temperature,
        maxTokens: effectiveLlm?.maxTokens,
      },
      signal: controller.signal,
      timeouts: {
        requestTimeoutMs: effectiveLlm?.requestTimeoutMs ?? ANALYSIS_REQUEST_TIMEOUT_MS,
        firstByteTimeoutMs: effectiveLlm?.firstByteTimeoutMs ?? 30_000,
        idleTimeoutMs: effectiveLlm?.idleTimeoutMs ?? 60_000,
      },
      streamFn,
      resolveTool: (name) => entryMap.get(name),
      tagFor: (name) => name.startsWith('fs_')
        ? 'source_code'
        : ANALYSIS_WRITE_TOOL_NAMES.includes(name) ? 'kb_write_result' : 'kb_doc',
      maxChars: ANALYSIS_TOOL_RESPONSE_CHARS,
      maxRounds: ASK_TOOL_MAX_ROUNDS,
      forceAnswer: () => ({ role: 'system', content: DSML_FORCE_ANSWER_SYSTEM }),
      beforeRound: () => {
        // 每轮开头清零：中间轮的过渡语只属于本轮；同时复查 runId，避免用新代码回答老结论
        roundContent = '';
        const current = readNormalizedAnalysisDoc(scope, event.id);
        if (!current.draft || current.draft.runId !== draftRunId) {
          throw new GovernanceError('REVISION_CONFLICT', '分析已被重新运行，请基于新结果重新追问', { runId: draftRunId });
        }
      },
      /*
       * ★ 先只缓冲到本轮：中间轮的 content 常是"我先读一下…"这类过渡语，
       *   不是答案。只有终答轮才 flush 到 answer/delta。
       *   运行态必须**逐段**跟（#82）：正文在流式回调里产生，`answer` 只在轮末累加，
       *   不在这里补一手的话，切页回来只能看到「过程步骤」而看不到那半截答案。
       */
      onContent: (_chunk, accumulated) => {
        roundContent = accumulated;
        syncRunning();
      },
      // 思考步骤按轮 upsert、累积文本（前端步骤流实时增长，不再被单行进度覆盖）
      onThinking: (chunk, _acc, round) => {
        emitStep(`r${round}-think`, 'thinking', `第 ${round + 1} 轮 · 思考`, chunk.slice(0, THINKING_EVENT_MAX));
      },
      onTurnProduced: (round, turn) => {
        // 中间轮过渡语只进步骤流作说明，不进答案气泡；必须在本轮工具卡之前 emit（现状 :760-763）
        if (turn.content.trim()) {
          emitStep(`r${round}-note`, 'thinking', `第 ${round + 1} 轮 · 说明`, turn.content);
        }
      },
      afterTool: (e) => {
        // 未授权工具不在现状的 toolCalls 记录里（只在 entry 存在时记名 + 通知）
        if (entryMap.has(e.name)) {
          if (!toolCallNames.includes(e.name)) toolCallNames.push(e.name);
          args.onEvent?.({ type: 'tool', name: e.name, label: e.name });
        }
        const resultObj = (e.result ?? {}) as Record<string, unknown>;
        // 写入类工具的结果不是"读到的内容"：摘要与读取区分（R7，追问侧同口径）
        const resultSummary = typeof resultObj.error === 'string'
          ? `失败：${resultObj.error}`
          : resultObj.ok === false
            ? '失败：工具返回 ok:false'
            : e.name.startsWith('fs_')
              ? '已读取源码片段'
              : ANALYSIS_WRITE_TOOL_NAMES.includes(e.name)
                ? '已写入知识库'
                : '已读取知识库内容';
        emitStep(`r${e.round}-tool-${e.call.id}`, 'tool', `第 ${e.round} 轮 · ${e.name}`, resultSummary);
      },
      onTurnError: () => 'abort',
    });

    promptTokens += loopResult.promptTokens;
    completionTokens += loopResult.completionTokens;

    /*
     * 收口：终答轮与异常轮把本轮缓冲正文并入答案（对应现状 :730-744）。
     * aborted（用户停止 / 分发中晚返回中断）不 flush —— 与现状 loop 头 break 等价，
     * 过渡语不会被当成答案落库。
     */
    if (loopResult.stopReason !== 'aborted' && roundContent) {
      // 先并入 answer 再清零：运行态口径恒为「answer + roundContent」，不会瞬时写进双倍正文
      const produced = roundContent;
      roundContent = '';
      answer += produced;
      args.onDelta?.(produced);
      emitStep('answer', 'answer', '作答', produced);
    }

    /*
     * 用户是否点了「停止」（2026-11-24）。
     *
     * 在收口处读一次就定下来：`finally` 里 Map 条目会被删掉，之后再读永远是 false。
     * 有内容时不影响落库（半截答案保留，同分析的 partial 语义），只影响文案与徽标。
     */
    const canceledByUser = activeAsks.get(thisAskKey)?.canceledByUser === true;
    const text = answer.trim();
    if (!text) {
      /*
       * 两个出口文案必须分开：主动停止不是错误，抛 TIMEOUT 会让前端显示
       * 「回答超时…请重试」——用户自己停的，看到"超时"会以为出了问题。
       */
      throw canceledByUser
        ? new GovernanceError('ANALYSIS_ASK_CANCELED', '已停止本轮追问（尚未生成内容）')
        : new GovernanceError('ANALYSIS_ASK_TIMEOUT', '回答超时且未产生内容，请重试');
    }

    /*
     * 结论补丁（S03 §3.2~3.4）：剥块 → 模板校验 → 与当前草稿 diff。
     *
     * 三步里任何一步失败都只**降级**（记一条步骤说明），绝不让追问本身失败（N13）：
     * 用户问的是问题，补丁只是附带的建议。
     *
     * 主动停止时**整段跳过**：用户刚喊停，接着弹一个「要不要覆盖结论」的框
     * 是把他没看完的半截答案当真凭实据，产物不可信。
     */
    const extracted = canceledByUser ? { answer: text } : extractProposal(text);
    let proposalView: AskProposalView | undefined;
    if (extracted.patch) {
      // 与提示词同源：同一个视角算出来的骨架，避免"提示说能写、校验说不能"
      const reasons = validateProposal(extracted.patch, patchView);
      if (reasons.length > 0) {
        // N14/N20：整份判不合规并说明原因，不做"删掉不合规节点后照用"的静默裁剪
        emitStep('proposal', 'thinking', '结论补丁', `AI 建议不合规，已忽略：${reasons[0]}`);
        proposalView = { valid: false, reason: reasons[0]!, reasons };
      } else {
        const diff = diffProposal(
          {
            conclusion: analysis.draft?.conclusion ?? null,
            chain: analysis.draft?.chain ?? [],
            // 带上当前链路：否则补丁里没写 dataFlow 时无法判断"链路其实没变"，
            // 会出现一条只有结论差异的 diff（正确），以及无法识别"误写了一遍相同链路"
            ...(analysis.draft?.dataFlow ? { dataFlow: analysis.draft.dataFlow } : {}),
          },
          extracted.patch,
        );
        if (diff.changed) {
          proposalView = { valid: true, diff, patch: extracted.patch };
        } else {
          // N16：与当前一致就不打扰
          emitStep('proposal', 'thinking', '结论补丁', 'AI 的结论与当前一致，无需覆盖');
        }
      }
    } else if (extracted.error) {
      emitStep('proposal', 'thinking', '结论补丁', `未采用建议：${extracted.error}`);
    }

    const toolCalls = toolCallNames.map((name) => ({ name, at: now }));
    const turn: AnalysisAskTurn = {
      id: `ask_${now.toString(36)}_${crypto.randomBytes(3).toString('hex')}`,
      question,
      /*
       * 正文用**剥掉补丁块**的版本：用户不该看到一坨 JSON。
       * ⚠️ 不能写成 `extracted.answer || text` —— 若补丁是全文唯一内容，剥离后为空，
       * 那个 `||` 会把**含 JSON 的原文**塞回正文（真机踩过这个坑）。
       */
      answer: (
        ((extracted.patch || extracted.error) ? extracted.answer : text).slice(0, ASK_ANSWER_MAX_CHARS)
        || '（本轮只给出了结论建议，没有文字说明）'
      ),
      runId: draftRunId,
      at: now,
      usage: { promptTokens, completionTokens },
      toolCalls,
      context: ctx.stats,
      // 只落**有效且确有差异**的补丁；不合规/无差异的不进记录（避免回看时误以为"当时建议过"）
      ...(proposalView?.valid && proposalView.patch
        ? { proposal: { ...proposalView.patch, at: now } }
        : {}),
    };
    const saved = await appendAskTurn(scope, event.id, turn);
    askTurnId = turn.id;
    return { turn, doc: saved.doc, ...(proposalView ? { proposal: proposalView } : {}) };
  } finally {
    // 运行态必须删：留着会让「切页回来」的人永远看到「正在追问」（成功 / 失败 / 异常同待遇）
    running?.stop();
    /*
     * 列表标记收口：撤掉「追问中」，记一条结束态。
     * `askTurnId` 为空 = 这一轮没落库（超时 / 上游异常 / 闸门内报错）→ 记 failed，
     * 让列表行能提示「追问失败」，而不是静默消失。
     *
     * 主动停止**不记**（2026-11-24）：那是用户自己刚做的动作，列表不需要再提醒；
     * 记 failed 更糟 —— 会打「追问失败」徽标，把他引向"去看看出了什么错"，
     * 而这一轮什么都没配错（同分析侧不复用 failed 的理由）。
     * 标记必须在 `delete` 之前读：删掉之后就查不到了。
     */
    const canceled = activeAsks.get(thisAskKey)?.canceledByUser === true;
    activeAsks.delete(thisAskKey);
    if (!canceled) {
      rememberFinishedAsk(thisAskKey, {
        eventId: event.id,
        turnId: askTurnId,
        status: askTurnId ? 'ok' : 'failed',
        at: Date.now(),
      });
    }
    // 所有出口都必须释放追问限流的并发槽，否则计数泄漏、后续追问全被判 BUSY
    followupLimiter.release();
  }
}
