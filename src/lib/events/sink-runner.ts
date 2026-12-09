/**
 * sink-runner.ts —— AI 沉淀的执行器（REQ-20261208-001 · S-01）
 *
 * ═══ 与 analysis-runner 的关系 ═══
 * 骨架**独立**（分析主循环与草稿 CAS/候选校验交织 400+ 行，硬抽会在最热路径加一层间接），
 * 但协议层共用 `lib/agent-turn.ts` 的两个原语：`streamTurn`（单轮流式）与
 * `packToolResult`（工具结果打包）。这样不会再出现「一处忘了抽 base64 / 截断口径不一致」。
 *
 * ═══ 本文件只做三件事 ═══
 *   1. 组装上下文（事件 + 分析结论 + 文档名 + 可写库 + 关联块 + 输出协议）；
 *   2. 跑工具循环（fs 可选、KB 只读、写入受限到 sink 目标库）；
 *   3. 校验并落盘决策（`decision/reason/summary/wiki/changes`）。
 * 文档处置（待删除 / 跨事件解绑）不在这里执行 —— S-03 的 `DocDispositionService` 负责。
 */

import { loadConfig, type KiConfig } from '../config.js';
import { resolveLlmStatus, streamChat, type ChatTurn, type LlmStatus, type ToolDef } from '../chat/llm-client.js';
import {
  defaultPromptConfig,
  defaultSinkConfig,
  isSinkToolOn,
  readPromptConfig,
  resolveAnalysisTargetDir,
  type AnalysisConfig,
  type SinkConfig,
} from '../chat/prompt-config.js';
import { streamTurn, packToolResult } from '../agent-turn.js';
import { GovernanceError } from '../governance-errors.js';
import { resolveWikiRootDir } from '../wiki-doc-path.js';
import { resolveScopeLinks, renderScopeLinksBlock } from '../scope-links.js';
import { expandViewScopes } from '../scope-view.js';
import {
  createFsToolEntries,
  isSensitiveRelPath,
  validateTargetRootDir,
  FS_READ_MAX_FILE_BYTES,
  type AnalysisCodeRoot,
  type FsSandboxContext,
} from './analysis-fs-tools.js';
import { buildKbReadToolEntries, buildKbWriteToolEntries, buildLightEventContext, readNormalizedAnalysisDoc } from './analysis-runner.js';
import { buildSinkDeleteToolEntry, guardWritableEntries, type SinkToolContext } from '../chat/sink-tools.js';
import { collectMembers } from './event-service.js';
import { readRefs } from './refs-store.js';
import { readStageLogs } from './stage-log.js';
import { getType } from './type-service.js';
import { loadGroupCache } from '../group-cache.js';
import { findEventIn, readAllEvents } from './store.js';
import { patchSinkDoc, type SinkChange, type SinkDoc, type SinkMetrics } from './sink-store.js';
import { buildFormatRetryInstruction } from './format-retry.js';
import type { AnalysisStepCall, AnalysisStepRecord } from './types.js';

/** 工具轮次预算（含最后 1 轮预留输出）；实际工具轮次 = SINK_FORCE_OUTPUT_ROUND */
const SINK_MAX_TOOL_ROUNDS = 24;
/**
 * 预留 1 轮给最终输出：第 22 轮工具后提示收口、第 23 轮工具后无工具作答。
 * 2026-12-09：真机失败记录（evt_mxe68t0t_b5huby）跑到 24 轮上限后才仓促收口，
 * 输出 JSON 两次不合法；把「准备收口」和「纯输出」各提前一轮。
 */
const SINK_FORCE_OUTPUT_ROUND = SINK_MAX_TOOL_ROUNDS - 1;
const SINK_WRAP_UP_HINT_ROUND = SINK_FORCE_OUTPUT_ROUND - 1;
/** 格式错误最多纠错次数（JSON 解析 / decision 非法等） */
const SINK_FORMAT_RETRY_MAX = 2;
/** 协议硬规则冲突最多修正次数（wiki 未写成功 / skip 却有 create） */
const SINK_SEMANTIC_RETRY_MAX = 1;
const SINK_WRAP_UP_HINT = '工具轮次即将到上限。请优先完成必要的 wiki 写入，随后直接输出最终 JSON；不要再做新的探索。';
const SINK_FORCE_OUTPUT_MESSAGE = '已到收口轮次，请立即基于现有证据输出最终 JSON；不要再调用任何工具，禁止输出工具调用、函数调用或任何自定义标记。';
/** 单轮请求超时（与 analysis 同口径：只限单轮，不限整次） */
const SINK_REQUEST_TIMEOUT_MS = 300_000;
/** 工具响应序列化上限（与对话/分析一致） */
const SINK_TOOL_RESPONSE_CHARS = 10_000;

/** 输出协议（由代码追加，用户改提示词改不坏） */
const SINK_OUTPUT_TAIL = [
  '## 输出协议（必须遵守）',
  '最后只输出一个 JSON 对象，不要 Markdown 围栏、不要解释文字。字段：',
  '```json',
  '{',
  '  "decision": "sink | skip",',
  '  "confidence": 0.0,',
  '  "reason": "一句话说明为什么值得/不值得沉淀",',
  '  "summary": "事件结论摘要（供卡片与 wiki 首段）",',
  '  "wiki": { "group": "事件沉淀/故障", "name": "登录超时", "written": true },',
  '  "changes": [{ "scope": "kisearch-wiki", "group": "事件沉淀/故障", "name": "登录超时", "action": "create", "reason": "事件结论" }],',
  '  "pendingDeletions": [{ "scope": "kisearch", "group": "部署运维", "name": "旧版手册", "reason": "已被新结论取代" }]',
  '}',
  '```',
  'decision=sink 时 `wiki.written` 必须为 true（确实写成功）；decision=skip 时 changes 不得含 create/update。',
].join('\n');

/** 输出协议解析结果（未校验的原始形状） */
export interface SinkOutput {
  decision: 'sink' | 'skip';
  confidence?: number;
  reason: string;
  summary: string;
  wiki: { group: string; name: string; written: boolean } | null;
  changes: SinkChange[];
  pendingDeletions: SinkChange[];
}

export interface SinkRunnerDeps {
  loadConfigFn?: () => KiConfig;
  resolveLlmStatusFn?: (cfg: KiConfig, configPath: string) => LlmStatus;
  streamChatFn?: typeof streamChat;
  nowFn?: () => number;
}

/** sink 目标（由 S-02 的 `resolveSinkTarget` 解析；此处只取执行需要的三项） */
export interface SinkRunTarget {
  eventScope: string;
  writeScope: string;
  wikiRoot: string;
}

/** 可写库清单（写进上下文，模型据此决定改哪个库的文档） */
function listWritableScopes(cfg: KiConfig): Array<{ scope: string; wikiRoot: string }> {
  const out: Array<{ scope: string; wikiRoot: string }> = [];
  for (const scope of Object.keys(cfg.scopes)) {
    try {
      const root = resolveWikiRootDir(scope);
      if (root.dir) out.push({ scope, wikiRoot: root.dir });
    } catch { /* 单个库解析失败不影响其他库 */ }
  }
  return out;
}

/** 分析结论摘要（没有分析产物时返回空串，不阻断沉淀） */
function renderAnalysisSummary(scope: string, eventId: string): string {
  try {
    const doc = readNormalizedAnalysisDoc(scope, eventId);
    const draft = doc.draft;
    const parts: string[] = [];
    if (draft?.conclusion?.trim()) parts.push(`结论：${draft.conclusion.trim()}`);
    const confirmed = doc.confirmed ?? [];
    if (confirmed.length > 0) {
      parts.push('已确认的代码位置：');
      for (const c of confirmed.slice(0, 10)) {
        parts.push(`- ${c.file}${c.startLine ? `:${c.startLine}` : ''}${c.summary ? ` —— ${c.summary}` : ''}`);
      }
    }
    if (draft?.unconfirmed?.length) {
      parts.push(`未确认点 ${draft.unconfirmed.length} 条（不要当成结论）`);
    }
    if (parts.length === 0) return '';
    return `<analysis_conclusion>\n${parts.join('\n')}\n</analysis_conclusion>`;
  } catch {
    return '';
  }
}

function buildSinkRuntimeEnv(args: {
  writeScope: string;
  wikiRoot: string;
  writable: Array<{ scope: string; wikiRoot: string }>;
  toolNames: string[];
  scopeLinksBlock: string;
}): string {
  const lines = [
    '## 运行环境',
    `- 事件所属库：见 <event> 块；本次沉淀落点：${args.writeScope}`,
    `- 沉淀 wiki 根目录：${args.wikiRoot}`,
    `- 可写库（只有这些库允许写入/删除）：${args.writable.map((w) => w.scope).join('、') || '(无)'}`,
    `- 已启用工具：${args.toolNames.join('、')}`,
    '- 删除一律进回收站，不是物理删除；被其他事件引用的文档只解绑、不删除。',
  ];
  if (args.scopeLinksBlock) lines.push('', args.scopeLinksBlock);
  return lines.join('\n');
}

/** 解析模型输出的 JSON（容忍 ```json 围栏与前后说明文字） */
export function extractSinkJson(text: string): unknown {
  const trimmed = text.trim();
  const fence = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidates = [fence?.[1], trimmed].filter((v): v is string => Boolean(v));
  let parseError = '';
  for (const raw of candidates) {
    try {
      return JSON.parse(raw);
    } catch (err) {
      parseError = (err as Error).message;
    }
  }
  const start = trimmed.indexOf('{');
  const end = trimmed.lastIndexOf('}');
  if (start >= 0 && end > start) {
    try {
      return JSON.parse(trimmed.slice(start, end + 1));
    } catch (err) {
      parseError = (err as Error).message;
    }
  }
  throw new GovernanceError(
    'SINK_OUTPUT_INVALID',
    `模型输出不是合法 JSON${parseError ? `（${parseError}）` : ''}`,
    { excerpt: trimmed.slice(0, 400) },
  );
}

function asString(v: unknown): string {
  return typeof v === 'string' ? v.trim() : '';
}

/** 格式错误（JSON 解析 / decision 非法）才走“格式问题”文案；语义冲突单独修正 */
function isFormatOutputError(err: unknown): boolean {
  return err instanceof GovernanceError && err.code === 'SINK_OUTPUT_INVALID';
}

/** 语义纠错：JSON 可解析，但违反协议硬规则（wiki 未写成功 / skip 却有 create） */
function buildSinkSemanticRetryInstruction(attempt: number, reason: string): string {
  return [
    `你上一条输出可以解析为 JSON，但违反了输出协议的硬规则（第 ${attempt} 次要求修正）。`,
    `具体原因：${reason}`,
    '请**只输出一个 JSON 对象**：不要任何解释文字、不要前后缀、不要 ``` 代码围栏。',
    '不要重新查证或调用工具；按你已有的结论修正：',
    '- 如果决定沉淀（decision=sink），必须真的写成功 wiki：wiki.written=true 且 group / name 非空；',
    '- 如果决定跳过（decision=skip），changes 不得包含 create / update。',
  ].join('\n');
}

/**
 * 校验输出协议（S-01 §3.5）。
 *
 * 两条硬规则**不静默修正**：
 *   · `decision=sink` 但没写成功 → 产物不成立，直接失败（否则卡片说「已沉淀」而 wiki 是空的）；
 *   · `decision=skip` 却发生了 create/update → 说明模型自相矛盾，写库不可信。
 */
export function validateSinkOutput(raw: unknown): SinkOutput {
  if (!raw || typeof raw !== 'object') {
    throw new GovernanceError('SINK_OUTPUT_INVALID', '输出不是对象');
  }
  const o = raw as Record<string, unknown>;
  const decision = asString(o.decision);
  if (decision !== 'sink' && decision !== 'skip') {
    throw new GovernanceError('SINK_OUTPUT_INVALID', `decision 只能是 sink / skip，实际：${decision || '(空)'}`);
  }

  const wikiRaw = o.wiki && typeof o.wiki === 'object' ? o.wiki as Record<string, unknown> : null;
  const wiki = wikiRaw
    ? {
        group: asString(wikiRaw.group),
        name: asString(wikiRaw.name),
        written: wikiRaw.written === true,
      }
    : null;

  const toChanges = (value: unknown): SinkChange[] => {
    if (!Array.isArray(value)) return [];
    const out: SinkChange[] = [];
    for (const item of value) {
      if (!item || typeof item !== 'object') continue;
      const c = item as Record<string, unknown>;
      const action = asString(c.action);
      if (!['create', 'update', 'unlink', 'delete'].includes(action)) continue;
      out.push({
        scope: asString(c.scope),
        group: asString(c.group),
        name: asString(c.name),
        action: action as SinkChange['action'],
        reason: asString(c.reason),
      });
    }
    return out;
  };

  const changes = toChanges(o.changes);
  const pendingDeletions = toChanges(o.pendingDeletions);

  if (decision === 'sink') {
    if (!wiki || !wiki.written || !wiki.group || !wiki.name) {
      throw new GovernanceError(
        'SINK_WIKI_MISSING',
        '决定沉淀但没有成功写出 wiki（wiki.written 必须为 true 且带 group / name）',
      );
    }
  }
  if (decision === 'skip' && changes.some((c) => c.action === 'create' || c.action === 'update')) {
    throw new GovernanceError('SINK_DECISION_MISMATCH', '决定跳过却产生了创建/更新动作，已中止（不静默写库）');
  }

  const confidenceRaw = o.confidence;
  const confidence = typeof confidenceRaw === 'number' && Number.isFinite(confidenceRaw)
    ? Math.min(1, Math.max(0, confidenceRaw))
    : undefined;

  return {
    decision,
    ...(confidence !== undefined ? { confidence } : {}),
    reason: asString(o.reason),
    summary: asString(o.summary),
    wiki,
    changes,
    pendingDeletions,
  };
}

export interface RunSinkInput {
  scope: string;
  eventId: string;
  runId: string;
  target: SinkRunTarget;
  closedAt: number | null;
  controller: AbortController;
  deps?: SinkRunnerDeps;
  /** 是否允许读源码（默认 true；无可用代码目录时自动降级为 false） */
  allowFs?: boolean;
}

export interface RunSinkResult {
  status: 'ready' | 'skipped' | 'failed' | 'cancelled';
  decision: 'sink' | 'skip' | null;
  reason: string | null;
  summary: string | null;
  wiki: SinkDoc['wiki'];
  changes: SinkChange[];
  pendingDeletions: SinkChange[];
  metrics: SinkMetrics;
  errorCode?: string;
  errorMessage?: string;
}

/** 线程内可见的取消标记（与 analysis 同模式，不额外穿参数） */
export function runSink(input: RunSinkInput): Promise<RunSinkResult> {
  return executeSink(input);
}

async function executeSink(input: RunSinkInput): Promise<RunSinkResult> {
  const deps = input.deps;
  const nowFn = deps?.nowFn ?? (() => Date.now());
  const startedAt = nowFn();
  const cfg = (deps?.loadConfigFn ?? loadConfig)();

  const event = findEventIn(readAllEvents(input.scope), input.eventId);
  if (!event) {
    return {
      status: 'failed', decision: null, reason: null, summary: null, wiki: null, changes: [], pendingDeletions: [],
      metrics: { ms: 0, toolCalls: 0 },
      errorCode: 'EVENT_NOT_FOUND', errorMessage: `事件 ${input.eventId} 不存在`,
    };
  }

  // ── 前置门禁（LLM / 工具）──
  const llmStatus = (deps?.resolveLlmStatusFn ?? resolveLlmStatus)(cfg, cfg._configPath ?? '');
  if (llmStatus.ackRequired) {
    throw new GovernanceError('SINK_DISCLOSURE_REQUIRED', '尚未确认知识库内容外发给上游模型，请先完成隐私确认');
  }
  if (!llmStatus.enabled) {
    throw new GovernanceError('SINK_LLM_UNAVAILABLE', llmStatus.reason ?? '未配置 LLM 模型，无法执行 AI 沉淀');
  }
  if (!llmStatus.supportsTools) {
    throw new GovernanceError('SINK_TOOLS_UNSUPPORTED', '当前模型未启用工具调用，无法执行 AI 沉淀');
  }

  const promptCfg = readPromptConfig(cfg).config;
  const analysisCfg: AnalysisConfig = promptCfg.analysis ?? defaultPromptConfig().analysis!;
  /** 沉淀配置域（缺省 = 内置默认：五组全开 / 自动开 / 删除需确认） */
  const sinkCfg: SinkConfig = promptCfg.sink ?? defaultSinkConfig();

  // ── 工具面 ──
  const members = collectMembers(input.scope, event.id).map((m) => ({ group: m.group, name: m.name }));
  const refs = readRefs(input.scope, event.id).map((r) => ({ group: r.group, name: r.name }));
  const logs = readStageLogs(input.scope, event.id);
  const eventType = getType(input.scope, event.typeId);

  /*
   * fs 工具**可选**（与 analysis 不同）：事件可能没有代码目录，沉淀仍然可跑。
   * 只有配置了可用目录才挂 fs_*，否则模型看不到这些工具（而不是调用时逐个报错）。
   */
  let fsCtx: FsSandboxContext | null = null;
  const allowFs = input.allowFs !== false;
  if (allowFs) {
    const rawTargetDir = resolveAnalysisTargetDir(analysisCfg.targetDirs, input.scope);
    if (rawTargetDir) {
      const check = validateTargetRootDir(rawTargetDir);
      if (check.ok) {
        const codeRoots: AnalysisCodeRoot[] = [{ label: input.scope, realRoot: check.realRoot, primary: true }];
        fsCtx = {
          rawRoot: check.realRoot,
          realRoot: check.realRoot,
          filesRead: new Set<string>(),
          signal: input.controller.signal,
          denyPath: isSensitiveRelPath,
          maxFileBytes: FS_READ_MAX_FILE_BYTES,
          ...(codeRoots.length > 1 ? { roots: codeRoots } : {}),
        };
      }
    }
  }

  /*
   * 只读工具的可查范围（S-02 §3.6）：事件库 + sink 写入库 + 视图成员 + 关联库。
   * 必须显式放开到 sink 库 —— 否则模型读不到自己刚写的 wiki，也看不到 B5 要改/删的文档，
   * 「先读证据再动手」会退化成盲写。`authScopes` 只开检索面，写工具仍锁 sink 目标库。
   */
  const readScopes = Array.from(new Set([
    input.scope,
    input.target.writeScope,
    ...expandViewScopes(cfg, [input.scope]),
  ]));

  /**
   * 本次 run 真正读过正文的文档键（`scope\0group\0relation`）。
   * 只认 `ki_get_module_info`：`ki_search` 只给摘要，不足以支撑「这篇过时了」的判断。
   */
  const readByRun = new Set<string>();

  /*
   * 删除确认开关：读 `prompt-config.sink.confirmDelete`（默认 true）。
   * 关闭也只是「不必人工确认」，provenance 护栏仍会把没读过的 / 手写的 / 超 20 篇的转人工。
   */
  const sinkCtx: SinkToolContext = {
    scope: input.scope,
    eventId: input.eventId,
    runId: input.runId,
    confirmDelete: sinkCfg.confirmDelete,
    allowedScopes: readScopes,
    readByRun,
  };

  const allEntries = [
    ...(fsCtx ? createFsToolEntries(fsCtx) : []),
    ...buildKbReadToolEntries(input.scope, cfg, undefined, { authScopes: readScopes }),
    // 写入**只**发生在 sink 目标库：不做「多可写库自由选」，避免模型改错库
    ...guardWritableEntries(buildKbWriteToolEntries(input.target.writeScope), input.scope),
    // 删除只经此工具：提议 → 待确认（或护栏全过时直接进回收站）
    buildSinkDeleteToolEntry(sinkCtx),
  ];
  if (allEntries.length === 0) {
    throw new GovernanceError('SINK_TOOLS_ALL_DISABLED', '沉淀工具全部不可用，请检查配置');
  }
  /*
   * 五组工具开关（S-05）：按组过滤而不是「逐工具开关」——
   * 未知工具默认关（`isSinkToolOn` 返回 false），避免代码新增工具时绕过配置直接暴露。
   */
  const enabledEntries = allEntries.filter((e) => isSinkToolOn(sinkCfg, e.name));
  if (enabledEntries.length === 0) {
    throw new GovernanceError(
      'SINK_TOOLS_ALL_DISABLED',
      'AI 沉淀的工具分组已全部关闭，请在「AI 设置 → AI 沉淀」至少开启一组',
    );
  }
  const entryMap = new Map(enabledEntries.map((e) => [e.name, e] as const));
  const toolDefs: ToolDef[] = enabledEntries.map((e) => e.def);

  const scopeLinksBlock = (() => {
    try {
      return renderScopeLinksBlock(resolveScopeLinks({
        config: cfg,
        effectiveScopes: expandViewScopes(cfg, [input.scope]),
        authScopes: null,
      }));
    } catch {
      return '';
    }
  })();

  const systemParts = [
    sinkCfg.prompt.content,
    buildSinkRuntimeEnv({
      writeScope: input.target.writeScope,
      wikiRoot: input.target.wikiRoot,
      writable: listWritableScopes(cfg),
      toolNames: enabledEntries.map((e) => e.name),
      scopeLinksBlock,
    }),
    SINK_OUTPUT_TAIL,
  ];

  const userBlocks = [
    buildLightEventContext({ event, type: eventType, members, refs, logs }),
    renderAnalysisSummary(input.scope, event.id),
  ].filter(Boolean);

  const messages: ChatTurn[] = [
    { role: 'system', content: systemParts.filter(Boolean).join('\n\n') },
    { role: 'user', content: userBlocks.join('\n\n') },
  ];

  const llmOpts = {
    baseURL: cfg.llm?.baseURL ?? '',
    apiKey: cfg.llm?.apiKey ?? '',
    model: cfg.llm?.model ?? '',
    temperature: cfg.llm?.temperature,
    maxTokens: cfg.llm?.maxTokens,
    reasoningEffort: analysisCfg.reasoningEffort ?? cfg.llm?.reasoningEffort,
  };

  let tokens = 0;
  let toolCalls = 0;
  let finalText = '';
  let rounds = 0;
  const streamFn = deps?.streamChatFn ?? streamChat;

  /*
   * 执行过程（与分析同一套步骤形状）：前端 `AnalysisStepsList` 直接渲染。
   * 运行中每完成一步就落盘，卡片轮询即可看到进度 —— 这与分析的过程区是同一体验。
   */
  const steps: AnalysisStepRecord[] = [{
    name: 'context',
    title: `组装事件上下文：${members.length} 篇关联 · ${refs.length} 篇参考`,
    ms: nowFn() - startedAt,
    metrics: {
      members: members.length,
      refs: refs.length,
      targetScope: input.target.writeScope,
      hasAnalysis: readNormalizedAnalysisDoc(input.scope, event.id).draft ? 'yes' : 'no',
    },
  }];
  const persistSteps = async (): Promise<void> => {
    await patchSinkDoc(input.scope, input.eventId, 'sink-steps', (doc) => (
      doc.runId === input.runId
        ? {
            ...doc,
            steps: [...steps],
            metrics: { ms: nowFn() - startedAt, toolCalls, ...(tokens > 0 ? { tokens } : {}) },
          }
        : null
    )).catch(() => null);
  };
  await persistSteps();

  let wrapUpHintSent = false;
  try {
    while (true) {
      if (input.controller.signal.aborted) {
        return {
          status: 'cancelled', decision: null, reason: null, summary: null, wiki: null, changes: [], pendingDeletions: [],
          metrics: { ms: nowFn() - startedAt, toolCalls, tokens },
        };
      }
      if (rounds >= SINK_FORCE_OUTPUT_ROUND) {
        // 预留 1 轮：到 23 轮移除工具，要求立刻给结论（不再等到 24 轮）
        messages.push({ role: 'user', content: SINK_FORCE_OUTPUT_MESSAGE });
        const last = await streamTurn({
          messages, tools: [], llm: llmOpts, signal: input.controller.signal,
          timeouts: { requestTimeoutMs: cfg.llm?.requestTimeoutMs ?? SINK_REQUEST_TIMEOUT_MS },
          streamFn,
        });
        tokens += last.promptTokens + last.completionTokens;
        finalText = last.content;
        break;
      }
      if (rounds >= SINK_WRAP_UP_HINT_ROUND && !wrapUpHintSent) {
        messages.push({ role: 'user', content: SINK_WRAP_UP_HINT });
        wrapUpHintSent = true;
      }

      const turn = await streamTurn({
        messages,
        tools: toolDefs,
        llm: llmOpts,
        signal: input.controller.signal,
        timeouts: {
          requestTimeoutMs: cfg.llm?.requestTimeoutMs ?? SINK_REQUEST_TIMEOUT_MS,
          firstByteTimeoutMs: cfg.llm?.firstByteTimeoutMs ?? 30_000,
          idleTimeoutMs: cfg.llm?.idleTimeoutMs ?? 60_000,
        },
        streamFn,
      });
      tokens += turn.promptTokens + turn.completionTokens;

      if (turn.calls.length === 0) {
        finalText = turn.content;
        break;
      }

      rounds += 1;
      const roundStarted = nowFn();
      const stepCalls: AnalysisStepCall[] = [];
      messages.push({
        role: 'assistant',
        content: turn.content,
        tool_calls: turn.calls.map((c) => ({
          id: c.id,
          type: 'function' as const,
          function: { name: c.name, arguments: c.arguments },
        })),
      });

      for (const call of turn.calls) {
        if (input.controller.signal.aborted) break;
        const t0 = nowFn();
        toolCalls += 1;
        const entry = entryMap.get(call.name);
        if (!entry) {
          const packedError = packToolResult({
            messages,
            toolCallId: call.id,
            result: { error: `工具 ${call.name} 不在本次可用工具清单内` },
            tag: 'sink_tool_error',
            maxChars: SINK_TOOL_RESPONSE_CHARS,
          });
          stepCalls.push({
            kind: 'tool', name: call.name, label: '未授权工具', ms: nowFn() - t0,
            note: '未启用', args: (call.arguments || '').slice(0, 300),
            response: packedError.text.slice(0, 2000), responseChars: packedError.chars,
          });
          continue;
        }
        let args: Record<string, unknown> = {};
        try {
          args = call.arguments ? JSON.parse(call.arguments) as Record<string, unknown> : {};
        } catch {
          const packedError = packToolResult({
            messages,
            toolCallId: call.id,
            result: { error: '工具参数不是合法 JSON' },
            tag: 'sink_tool_error',
            maxChars: SINK_TOOL_RESPONSE_CHARS,
          });
          stepCalls.push({
            kind: 'tool', name: entry.name, label: '参数解析失败', ms: nowFn() - t0,
            note: 'JSON 非法', args: (call.arguments || '').slice(0, 300),
            response: packedError.text.slice(0, 2000), responseChars: packedError.chars,
          });
          continue;
        }
        let result: unknown;
        try {
          result = await entry.run(args);
        } catch (err) {
          result = { error: (err as Error).message };
        }
        // 读过正文才允许「这篇过时了」的删除判断（provenance 护栏的事实来源）
        if (entry.name === 'ki_get_module_info' && !(result as Record<string, unknown>)?.error) {
          const readScope = typeof args.scope === 'string' && args.scope.trim() ? args.scope.trim() : input.scope;
          const group = typeof args.group === 'string' ? args.group.trim() : '';
          const relation = typeof args.relation === 'string' ? args.relation.trim() : '';
          if (group && relation) readByRun.add(`${readScope}\u0000${group}\u0000${relation}`);
        }
        const tag = entry.name.startsWith('fs_') ? 'source_code' : 'sink_tool_result';
        const packed = packToolResult({
          messages,
          toolCallId: call.id,
          result,
          tag,
          maxChars: SINK_TOOL_RESPONSE_CHARS,
        });
        const desc = (() => {
          try { return entry.describe(args); } catch { return { label: entry.name, summary: '' }; }
        })();
        const callErr = (result as Record<string, unknown>)?.error;
        stepCalls.push({
          kind: 'tool',
          name: entry.name,
          label: `${desc.label}：${desc.summary}`,
          ms: Math.max(0, nowFn() - t0),
          ...(typeof callErr === 'string' ? { note: callErr.slice(0, 80) } : {}),
          args: (call.arguments || '').slice(0, 300),
          response: packed.text.slice(0, 2000),
          responseChars: packed.chars,
        });
      }

      steps.push({
        name: `round-${rounds}`,
        title: `第 ${rounds} 轮探索：${stepCalls.map((c) => c.name).join('、') || '(无工具)'}`,
        ms: Math.max(0, nowFn() - roundStarted),
        ...(turn.thinking.trim()
          ? { thinking: turn.thinking.trim().slice(0, 20_000), thinkingChars: turn.thinking.trim().length }
          : {}),
        metrics: { calls: stepCalls.length, filesRead: fsCtx?.filesRead.size ?? 0 },
        calls: stepCalls,
      });
      await persistSteps();
      if (input.controller.signal.aborted) {
        return {
          status: 'cancelled', decision: null, reason: null, summary: null, wiki: null, changes: [], pendingDeletions: [],
          metrics: { ms: nowFn() - startedAt, toolCalls, tokens },
        };
      }
    }

    // ── 解析 + 纠错（格式 2 次 / 语义 1 次）──
    let output: SinkOutput | null = null;
    let lastErr: Error | null = null;
    let failedText = finalText;
    let formatAttempts = 0;
    let semanticAttempts = 0;

    const parseOutput = (text: string): { ok: true; output: SinkOutput } | { ok: false; error: Error } => {
      try {
        return { ok: true, output: validateSinkOutput(extractSinkJson(text)) };
      } catch (err) {
        return { ok: false, error: err as Error };
      }
    };

    let parsed = parseOutput(failedText);
    if (parsed.ok) output = parsed.output;
    while (!parsed.ok) {
      lastErr = parsed.error;
      const formatError = isFormatOutputError(lastErr);
      const used = formatError ? formatAttempts : semanticAttempts;
      const max = formatError ? SINK_FORMAT_RETRY_MAX : SINK_SEMANTIC_RETRY_MAX;
      if (used >= max) break;
      if (formatError) formatAttempts += 1;
      else semanticAttempts += 1;
      const attempt = formatError ? formatAttempts : semanticAttempts;
      const action = formatError ? '纠错' : '修正';
      const instruction = formatError
        ? buildFormatRetryInstruction({
            attempt,
            error: lastErr.message,
            excerpt: failedText.slice(0, 600),
            protocolHint: '「输出协议」',
            keepDecision: true,
            minimalExample: {
              hint: '如果本次确实不需要沉淀，输出这个最小合法结构（不要为了通过校验把 sink 改成 skip）：',
              json: '{"decision":"skip","confidence":0,"reason":"<一句话>","summary":"<一句话>","wiki":null,"changes":[],"pendingDeletions":[]}',
            },
          })
        : buildSinkSemanticRetryInstruction(attempt, lastErr.message);
      messages.push({ role: 'assistant', content: failedText || '(空)' });
      messages.push({ role: 'user', content: instruction });
      steps.push({
        name: 'format-retry',
        title: formatError
          ? `输出格式不合规，第 ${attempt} 次纠错`
          : `输出违反协议硬规则，第 ${attempt} 次修正`,
        ms: 0,
        metrics: { attempt, reason: lastErr.message.slice(0, 200) },
        detail: { excerpt: failedText.slice(0, 2000), excerptChars: failedText.length },
      });
      await persistSteps();
      if (input.controller.signal.aborted) {
        return {
          status: 'cancelled', decision: null, reason: null, summary: null, wiki: null, changes: [], pendingDeletions: [],
          metrics: { ms: nowFn() - startedAt, toolCalls, ...(tokens > 0 ? { tokens } : {}) },
        };
      }
      const retryStarted = nowFn();
      const retry = await streamTurn({
        messages, tools: [], llm: llmOpts, signal: input.controller.signal,
        timeouts: { requestTimeoutMs: cfg.llm?.requestTimeoutMs ?? SINK_REQUEST_TIMEOUT_MS },
        streamFn,
      });
      tokens += retry.promptTokens + retry.completionTokens;
      const retryText = retry.content;
      const retryParsed = parseOutput(retryText);
      if (retryParsed.ok) {
        output = retryParsed.output;
        steps.push({
          name: 'format-retry-result',
          title: `第 ${attempt} 次${action}成功`,
          ms: Math.max(0, nowFn() - retryStarted),
          metrics: { attempt, chars: retryText.length },
        });
        await persistSteps();
        break;
      }
      steps.push({
        name: 'format-retry-result',
        title: `第 ${attempt} 次${action}后仍不合法`,
        ms: Math.max(0, nowFn() - retryStarted),
        metrics: { attempt, chars: retryText.length },
        detail: {
          excerpt: retryText.slice(0, 2000),
          excerptChars: retryText.length,
          reason: retryParsed.error.message.slice(0, 200),
        },
      });
      await persistSteps();
      failedText = retryText;
      parsed = retryParsed;
    }
    if (!output) {
      const err = lastErr ?? new GovernanceError('SINK_OUTPUT_INVALID', '模型输出不是合法 JSON');
      const code = err instanceof GovernanceError ? err.code : 'SINK_OUTPUT_INVALID';
      const attempts = formatAttempts + semanticAttempts;
      return {
        status: 'failed', decision: null, reason: null, summary: null, wiki: null, changes: [], pendingDeletions: [],
        metrics: { ms: nowFn() - startedAt, toolCalls, ...(tokens > 0 ? { tokens } : {}) },
        errorCode: code,
        errorMessage: `${err.message}${attempts > 0 ? `（已纠错 ${attempts} 次）` : ''}`,
      };
    }

    /*
     * ★ 声称写成功 ≠ 真写了（E2E 实测：mock 直接返回 written=true 而未调用任何工具）。
     * 只信 `written` 会让卡片显示「已写入永久 wiki」而库/文件里什么都没有 ——
     * 「可检索」这一核心目标静默落空。这里回查目标库缓存，缺文档即 SINK_WIKI_MISSING。
     */
    const out = output;
    if (out.decision === 'sink' && out.wiki) {
      const cache = loadGroupCache(input.target.writeScope, out.wiki.group);
      const exists = cache?.hot_relations.some((r) => r.text === out.wiki!.name) === true;
      if (!exists) {
        return {
          status: 'failed', decision: null, reason: out.reason || null, summary: out.summary || null,
          wiki: null, changes: [], pendingDeletions: [],
          metrics: { ms: nowFn() - startedAt, toolCalls, ...(tokens > 0 ? { tokens } : {}) },
          errorCode: 'SINK_WIKI_MISSING',
          errorMessage: `模型声称写了 wiki，但目标库「${input.target.writeScope}」里找不到「${out.wiki.group}/${out.wiki.name}」`,
        };
      }
    }

    return {
      status: out.decision === 'sink' ? 'ready' : 'skipped',
      decision: out.decision,
      reason: out.reason || null,
      summary: out.summary || null,
      wiki: out.wiki
        ? { group: out.wiki.group, name: out.wiki.name, path: '', lifecycle: 'wiki' as const }
        : null,
      changes: out.changes,
      pendingDeletions: out.pendingDeletions,
      metrics: { ms: nowFn() - startedAt, toolCalls, ...(tokens > 0 ? { tokens } : {}) },
    };
  } catch (err) {
    if (input.controller.signal.aborted) {
      return {
        status: 'cancelled', decision: null, reason: null, summary: null, wiki: null, changes: [], pendingDeletions: [],
        metrics: { ms: nowFn() - startedAt, toolCalls, ...(tokens > 0 ? { tokens } : {}) },
      };
    }
    const code = err instanceof GovernanceError ? err.code : 'SINK_OUTPUT_INVALID';
    return {
      status: 'failed', decision: null, reason: null, summary: null, wiki: null, changes: [], pendingDeletions: [],
      metrics: { ms: nowFn() - startedAt, toolCalls, ...(tokens > 0 ? { tokens } : {}) },
      errorCode: code,
      errorMessage: (err as Error).message,
    };
  }
}
