/**
 * sink-runner.ts —— AI 沉淀的执行器（REQ-20261208-001 · S-01）
 *
 * ═══ 与 analysis-runner 的关系 ═══
 * 骨架**独立**（分析主循环与草稿 CAS/候选校验交织 400+ 行，硬抽会在最热路径加一层间接），
 * 但协议层共用 `lib/agent-turn.ts` 的原语：`runToolRounds`（轮次骨架）、`streamTurn`
 * （单轮流式，格式纠错轮仍在用）与 `packToolResult`（工具结果打包，骨架内统一调用）。
 * 这样不会再出现「一处忘了抽 base64 / 截断口径不一致」。
 *
 * ═══ 本文件只做三件事 ═══
 *   1. 组装上下文（事件 + 分析结论 + 文档名 + 可写库 + 关联块 + 输出协议）；
 *   2. 跑工具循环（fs 可选、KB 只读、写入受限到 sink 目标库）；
 *   3. 校验并返回决策（`decision/reason/summary/wiki/changes`），由 `sink-service` 落盘。
 * `changes` 按本轮真实执行成功的写/删工具轨迹归集（模型 JSON 里的 reason 仅作说明补充），
 * 防止「只在新 wiki 里写提醒、实际没改旧文档」或「改了但 JSON 漏报」导致卡片失真。
 * 待删除计划（`pendingDelete`）只由 `ki_sink_delete` 工具经 `planSinkDispositions` 护栏写入。
 */

import { loadConfig, type KiConfig } from '../config.js';
import { resolveLlmStatus, streamChat, type ChatTurn, type LlmStatus, type ToolDef } from '../chat/llm-client.js';
import {
  defaultPromptConfig,
  defaultSinkConfig,
  isSinkToolOn,
  readPromptConfig,
  resolveAnalysisTargetDir,
  resolveEffectiveLlm,
  resolveSharedTargetDirs,
  type AnalysisConfig,
  type SinkConfig,
} from '../chat/prompt-config.js';
import { streamTurn, runToolRounds } from '../agent-turn.js';
import { GovernanceError } from '../governance-errors.js';
import type { CodeRootsResolution } from '../code-roots.js';
import { resolveWikiRootDir } from '../wiki-doc-path.js';
import { resolveAiResources } from '../ai-resources.js';
import { expandViewScopes } from '../scope-view.js';
import {
  createFsToolEntries,
  isSensitiveRelPath,
  validateTargetRootDir,
  FS_READ_MAX_FILE_BYTES,
  type AnalysisCodeRoot,
  type AnalysisToolEntry,
  type FsSandboxContext,
} from './analysis-fs-tools.js';
import { buildKbReadToolEntries, buildKbWriteToolEntries, buildLightEventContext, isAnalysisActive, readNormalizedAnalysisDoc } from './analysis-runner.js';
import { readCommitsDoc } from './commits-store.js';
import { readIssuesDoc } from './issues-store.js';
import { prepareEventWorkspace, workspaceStepTitle } from './workspace-service.js';
import { resolveEventRootContext } from './event-code-roots.js';
import { buildEventEvidenceContext, EVENT_EVIDENCE_DATA_GUARD } from './event-evidence-context.js';
import { buildSinkDeleteToolEntry, guardWritableEntries, resolveTargetGroupKey, type SinkToolContext } from '../chat/sink-tools.js';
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
const SINK_WRAP_UP_HINT = '工具轮次即将到上限。请优先完成必要的 wiki 写入与过期旧文档处置（原地改写或 ki_sink_delete），随后直接输出最终 JSON；不要再做新的探索。';
const SINK_FORCE_OUTPUT_MESSAGE = '已到收口轮次，请立即基于现有证据输出最终 JSON；不要再调用任何工具，禁止输出工具调用、函数调用或任何自定义标记。';
/** 单轮请求超时（与 analysis 同口径：只限单轮，不限整次） */
const SINK_REQUEST_TIMEOUT_MS = 300_000;
/** 工具响应序列化上限（与对话/分析一致） */
const SINK_TOOL_RESPONSE_CHARS = 10_000;

/** 补充提示词上限（与 PROMPT_MAX_CHARS / 输入框 maxLength 同口径） */
export const SINK_EXTRA_PROMPT_MAX_CHARS = 4000;

/**
 * 把用户补充提示词规范化：去首尾空白并截断到上限；非字符串/空串返回 ''。
 * 按**码点**截断（`Array.from`）而不是 UTF-16 码元，避免把 emoji / 生僻字的代理对切成半个字符。
 */
export function normalizeSinkExtraPrompt(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const text = raw.trim();
  const chars = Array.from(text);
  return chars.length > SINK_EXTRA_PROMPT_MAX_CHARS ? chars.slice(0, SINK_EXTRA_PROMPT_MAX_CHARS).join('') : text;
}

/**
 * 本次补充要求块（用户手动启动时填写）。
 * 追加在配置提示词之后、输出协议之前：与系统提示词**叠加**，不替换、不互斥。
 */
function buildExtraPromptBlock(extraPrompt: string): string {
  if (!extraPrompt) return '';
  return [
    '## 本次补充要求（用户填写，与以上系统提示词叠加生效）',
    extraPrompt,
    '以上补充要求不替换以上系统提示词；如与「输出协议」冲突，以输出协议为准。',
  ].join('\n');
}

/**
 * 输出协议（由代码追加，用户改提示词改不坏）。
 *
 * 示例里的 scope 必须填本次**真实落点**（`target.writeScope`）：写死不存在的库名
 * （原示例 `kisearch-wiki`）时，模型会照抄进 `changes[].scope`，卡片按该 scope 建树，
 * 点文档就报「知识库尚未导入」。
 */
export function buildSinkOutputTail(writeScope: string): string {
  // scope 只允许字母/数字/连字符/下划线（与 validateScope 同口径）；异常字符回退占位符，避免示例 JSON 破形
  const trimmed = writeScope.trim();
  const scopeExample = /^[a-zA-Z0-9_-]+$/.test(trimmed) ? trimmed : '<本次写入库>';
  return [
    '## 输出协议（必须遵守）',
    '最后只输出一个 JSON 对象，不要 Markdown 围栏、不要解释文字。字段：',
    '```json',
    '{',
    '  "decision": "sink | skip",',
    '  "confidence": 0.0,',
    '  "reason": "一句话说明为什么值得/不值得沉淀",',
    '  "summary": "事件结论摘要（供卡片与 wiki 首段）",',
    '  "wiki": { "group": "事件沉淀/故障", "name": "登录超时", "written": true },',
    `  "changes": [{ "scope": "${scopeExample}", "group": "事件沉淀/故障", "name": "登录超时", "action": "create", "reason": "事件结论" }]`,
    '}',
    '```',
    `\`scope\` 必须填真实库名：本次沉淀写入库是 \`${scopeExample}\`，create/update 的 scope 一律填它，禁止照抄示例或编造库名。`,
    'decision=sink 时 `wiki.written` 必须为 true（确实写成功）；decision=skip 时 changes 不得含 create/update。',
    '删除或解绑必须在过程中调用 `ki_sink_delete` 工具：本协议没有 pendingDeletions 字段，在 JSON 里自报删除不会执行任何删除。程序会按真实工具调用轨迹核对并合并 changes，只写文字说明未实际动手不会出现在改动清单里。',
  ].join('\n');
}

/** 输出协议解析结果（未校验的原始形状） */
export interface SinkOutput {
  decision: 'sink' | 'skip';
  confidence?: number;
  reason: string;
  summary: string;
  wiki: { group: string; name: string; written: boolean } | null;
  changes: SinkChange[];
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
    '- 修改旧文档用 `ki_sync_relation` 写回原 group/relation（限本次落点库内非数据源文档）；删除旧文档用 `ki_sink_delete`（进回收站，不是物理删除；被其他事件引用的文档只解绑、不删除）。',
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
 *
 * scope 归一（传入 `writeScope` 时）：写工具固定绑定 sink 目标库，create/update 的
 * `changes[].scope` 一律归到 `writeScope`；delete/unlink 可能跨库，保留模型给出的真实库名，
 * 但若给了 `allowedScopes` 且该库名不在其中（模型编造的假库），同样归到 `writeScope`
 * （假库名会导致卡片按假库建树、点文档报「知识库尚未导入」）。空 scope 的 delete/unlink
 * 保留空串，不猜落点（真实删除工具要求显式给出 scope）。
 */
export function validateSinkOutput(
  raw: unknown,
  opts?: { writeScope?: string; allowedScopes?: readonly string[] },
): SinkOutput {
  if (!raw || typeof raw !== 'object') {
    throw new GovernanceError('SINK_OUTPUT_INVALID', '输出不是对象');
  }
  const o = raw as Record<string, unknown>;
  const decision = asString(o.decision);
  if (decision !== 'sink' && decision !== 'skip') {
    throw new GovernanceError('SINK_OUTPUT_INVALID', `decision 只能是 sink / skip，实际：${decision || '(空)'}`);
  }
  const writeScope = asString(opts?.writeScope);
  const allowed = opts?.allowedScopes && opts.allowedScopes.length > 0 ? new Set(opts.allowedScopes) : null;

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
      const rawScope = asString(c.scope);
      const actionTyped = action as SinkChange['action'];
      const isWriteAction = actionTyped === 'create' || actionTyped === 'update';
      let scope = rawScope;
      if (writeScope) {
        if (isWriteAction) scope = writeScope;
        else if (rawScope && allowed && !allowed.has(rawScope)) scope = writeScope;
      }
      out.push({
        scope,
        group: asString(c.group),
        name: asString(c.name),
        action: actionTyped,
        reason: asString(c.reason),
      });
    }
    return out;
  };

  const changes = toChanges(o.changes);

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
  };
}

/** 一轮沉淀里真实执行成功的处置工具事实（`changes` 的唯一事实来源） */
export type SinkToolFact =
  | { kind: 'write'; scope: string; group: string; name: string; preExists: boolean }
  | { kind: 'delete-queued' | 'delete-done' | 'unlink'; scope: string; group: string; name: string; reason: string };

/**
 * 把真实工具轨迹归约成卡片「本次改动」清单（纯函数，便于单测）。
 *
 * 规则：
 * · 只列真实执行成功的写/删/解绑动作；模型 JSON 里没调工具自报的 create/update/delete 一律剔除；
 * · 同一文档多次操作合并为一行（与前端 `SinkChangesList` 按文档去重、取首行的口径一致）：
 *   首次新建后多次改写仍为 `create`，首次覆盖已有文档多次改写仍为 `update`；后发生的删除/解绑覆盖先前写入；
 * · 模型自报的 `reason` 用来补充写入说明；删除/解绑优先用 `ki_sink_delete` 的 `reason`（它就是处置理由原文）。
 */
export function buildSinkChangesFromTools(
  facts: readonly SinkToolFact[],
  reported: readonly SinkChange[],
): SinkChange[] {
  const reportedReason = new Map<string, string>();
  for (const r of reported) {
    if (!r.group || !r.name || !r.reason) continue;
    const key = `${r.scope}\u0000${r.group}\u0000${r.name}`;
    if (!reportedReason.has(key)) reportedReason.set(key, r.reason);
  }
  const merged = new Map<string, SinkChange>();
  for (const fact of facts) {
    const key = `${fact.scope}\u0000${fact.group}\u0000${fact.name}`;
    const prev = merged.get(key);
    if (fact.kind === 'write') {
      const action: SinkChange['action'] = prev && (prev.action === 'create' || prev.action === 'update')
        ? prev.action
        : (fact.preExists ? 'update' : 'create');
      merged.set(key, {
        scope: fact.scope,
        group: fact.group,
        name: fact.name,
        action,
        reason: reportedReason.get(key) || (action === 'create' ? '本轮通过工具写入新文档' : '本轮通过工具原地更新已有文档'),
      });
      continue;
    }
    if (fact.kind === 'unlink') {
      merged.set(key, {
        scope: fact.scope,
        group: fact.group,
        name: fact.name,
        action: 'unlink',
        reason: fact.reason || reportedReason.get(key) || '解绑本事件的引用（文档本体保留）',
      });
      continue;
    }
    merged.set(key, {
      scope: fact.scope,
      group: fact.group,
      name: fact.name,
      action: 'delete',
      reason: fact.kind === 'delete-done'
        ? `已移入回收站：${fact.reason}`
        : (fact.reason || reportedReason.get(key) || '提议删除（以「待确认删除」区为准）'),
    });
  }
  return [...merged.values()];
}

/**
 * 沉淀专用写/删工具包装（不改共享 `mcp-tool-registry.ts` 的工具定义，避免波及对话/分析）：
 * ① 给 `ki_sync_relation` 换成沉淀语境的 description，明确可用来原地修正目标库旧文档；
 * ② 在 `run` 外层记录真实执行成功的事实（写前是否已存在用于区分 create/update；被闸门拒绝/抛错的不计）。
 */
function wrapSinkWriteAndDispositionTools(
  entries: readonly AnalysisToolEntry[],
  writeScope: string,
  facts: SinkToolFact[],
): AnalysisToolEntry[] {
  return entries.map((entry) => {
    if (entry.name !== 'ki_sync_relation' && entry.name !== 'ki_sink_delete') return entry;
    const base = entry.name === 'ki_sync_relation'
      ? {
        ...entry,
        def: {
          ...entry.def,
          function: {
            ...entry.def.function,
            description:
              `写入/更新知识库「${writeScope}」的一篇文档完整正文（按 group + relation 覆盖写；目标库固定为本库，不可跨库指定）。`
              + '既可写本次沉淀的新 wiki，也可用于原地修正本库内已过期或被本次结论推翻的旧文档（保留仍有效的段落）。'
              + `注意：旧文档若在其他知识库（不在「${writeScope}」），本工具改不到它，不要在落点库写同名副本。`
              + '数据源托管文档（isImported）会被拒绝。',
          },
        },
      }
      : entry;
    return {
      ...base,
      async run(args: Record<string, unknown>) {
        if (entry.name === 'ki_sync_relation') {
          const targetGroup = resolveTargetGroupKey(args.group);
          const rawName = args.relation ?? args.name;
          const targetName = typeof rawName === 'string' ? rawName : '';
          const preExists = targetName !== ''
            ? (loadGroupCache(writeScope, targetGroup)?.hot_relations.some((r) => r.text === targetName) === true)
            : false;
          const res = await entry.run(args);
          if (targetName !== '' && !(res && typeof res === 'object' && (res as Record<string, unknown>).ok === false)) {
            const r = (res && typeof res === 'object' ? res : {}) as Record<string, unknown>;
            // group / relation 优先取工具返回的真实落点（防模型传了带斜杠的 group 导致卡片定位不到文档）
            facts.push({
              kind: 'write',
              scope: writeScope,
              group: asString(r.group) || targetGroup,
              name: typeof r.relation === 'string' && r.relation !== '' ? r.relation : targetName,
              preExists,
            });
          }
          return res;
        }
        const res = await entry.run(args);
        if (res && typeof res === 'object' && (res as Record<string, unknown>).ok === true) {
          const r = res as Record<string, unknown>;
          const scope = asString(args.scope);
          const group = asString(args.group);
          const name = asString(args.name ?? args.relation);
          const reason = asString(args.reason);
          const mode = asString(r.mode);
          if (scope && group && name) {
            if (mode === 'queued') facts.push({ kind: 'delete-queued', scope, group, name, reason });
            else if (mode === 'deleted') facts.push({ kind: 'delete-done', scope, group, name, reason });
            else if (mode === 'unlinked' && (!Array.isArray(r.unlinked) || r.unlinked.length > 0)) {
              // 仅真解绑了本事件引用才记 unlink；本事件未引用（skipped）属无操作，不伪造改动
              facts.push({ kind: 'unlink', scope, group, name, reason });
            }
          }
        }
        return res;
      },
    };
  });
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
  /** 用户本次填写的补充提示词（可选；空串/缺省 = 不追加块） */
  extraPrompt?: string;
}

export interface RunSinkResult {
  status: 'ready' | 'skipped' | 'failed' | 'cancelled';
  decision: 'sink' | 'skip' | null;
  reason: string | null;
  summary: string | null;
  wiki: SinkDoc['wiki'];
  changes: SinkChange[];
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
      status: 'failed', decision: null, reason: null, summary: null, wiki: null, changes: [],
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

  /*
   * 工作区门禁（S-06）：有提交记录时先准备 / 复用事件工作区；失败抛 EVENT_WORKSPACE_*，
   * 由 sink-service.executeBackground 写入 failed 文档。无提交记录走 legacy。
   */
  const workspacePrep = await prepareEventWorkspace(input.scope, event.id, {
    config: cfg,
    promptConfig: promptCfg,
    draftRunning: isAnalysisActive(input.scope, event.id),
    ...(deps ? { deps } : {}),
  });
  const workspace = workspacePrep.mode === 'workspace' ? workspacePrep.workspace : null;
  const workspaceAction = workspacePrep.mode === 'workspace' ? workspacePrep.action : null;

  // ── 工具面 ──
  const members = collectMembers(input.scope, event.id).map((m) => ({ group: m.group, name: m.name }));
  const refs = readRefs(input.scope, event.id).map((r) => ({ group: r.group, name: r.name }));
  const logs = readStageLogs(input.scope, event.id);
  const eventType = getType(input.scope, event.typeId);

  /*
   * fs 工具**可选**（与 analysis 不同）：事件可能没有代码目录，沉淀仍然可跑。
   * 只有配置了可用目录才挂 fs_*，否则模型看不到这些工具（而不是调用时逐个报错）。
   * 工作区模式：使用与主分析 / 追问一致的有效根集合（legacy 保持原单根）。
   */
  let fsCtx: FsSandboxContext | null = null;
  let effectiveRootResolution: CodeRootsResolution | undefined;
  const allowFs = input.allowFs !== false;
  if (allowFs) {
    if (workspace) {
      const rootCtx = resolveEventRootContext({
        config: cfg,
        scope: input.scope,
        promptConfig: promptCfg,
        workspace,
      });
      effectiveRootResolution = rootCtx.resolved;
      if (rootCtx.fsRoots.length > 0) {
        const primaryRoot = rootCtx.primaryRealRoot || rootCtx.fsRoots[0]!.realRoot;
        fsCtx = {
          rawRoot: primaryRoot,
          realRoot: primaryRoot,
          filesRead: new Set<string>(),
          signal: input.controller.signal,
          ...(rootCtx.fsRoots.length > 1 ? { roots: rootCtx.fsRoots } : {}),
          denyPath: isSensitiveRelPath,
          maxFileBytes: FS_READ_MAX_FILE_BYTES,
        };
      }
    } else {
      // 代码目录是**共用配置**（`shared.targetDirs`，2026-12-14 从 analysis 迁出）
      const rawTargetDir = resolveAnalysisTargetDir(resolveSharedTargetDirs(promptCfg), input.scope);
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

  const toolFacts: SinkToolFact[] = [];
  /** 中断 / 失败收口时也如实带出已执行成功的改动（写工具已落盘的副作用不回滚，审计不能清空） */
  const partialChanges = (reported: readonly SinkChange[] = []): SinkChange[] => buildSinkChangesFromTools(toolFacts, reported);
  const allEntries = wrapSinkWriteAndDispositionTools([
    ...(fsCtx ? createFsToolEntries(fsCtx) : []),
    ...buildKbReadToolEntries(input.scope, cfg, undefined, { authScopes: readScopes }),
    // 写入**只**发生在 sink 目标库：不做「多可写库自由选」，避免模型改错库
    ...guardWritableEntries(buildKbWriteToolEntries(input.target.writeScope), input.target.writeScope),
    // 删除只经此工具：提议 → 待确认（或护栏全过时直接进回收站）
    buildSinkDeleteToolEntry(sinkCtx),
  ], input.target.writeScope, toolFacts);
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

  // 关联知识库块：装配统一走 `resolveAiResources`（与对话 / 分析 / 追问 / MCP 同一份实现）
  // 代码根说明（R2/R4）：沉淀的 fs 工具是**可选**的，只有真挂了 fsCtx 才注入
  const fsExposed = fsCtx !== null && enabledEntries.some((e) => e.name.startsWith('fs_'));
  const aiResources = await resolveAiResources({
    config: cfg,
    scope: input.scope,
    promptConfig: promptCfg,
    authScopes: null,
    includeCodeRoots: fsExposed,
    ...(workspace && effectiveRootResolution ? { codeRootsOverride: effectiveRootResolution } : {}),
  });
  const scopeLinksBlock = aiResources.scopeLinksBlock;
  const codeRootsBlock = fsExposed ? aiResources.codeRootsBlock : '';

  const evidenceBlock = workspace
    ? buildEventEvidenceContext({
      workspace,
      commits: readCommitsDoc(input.scope, event.id),
      issues: readIssuesDoc(input.scope, event.id),
    })
    : '';

  const extraPromptBlock = buildExtraPromptBlock(normalizeSinkExtraPrompt(input.extraPrompt));
  const systemParts = [
    sinkCfg.prompt.content,
    extraPromptBlock,
    buildSinkRuntimeEnv({
      writeScope: input.target.writeScope,
      wikiRoot: input.target.wikiRoot,
      writable: listWritableScopes(cfg),
      toolNames: enabledEntries.map((e) => e.name),
      scopeLinksBlock,
    }),
    evidenceBlock ? EVENT_EVIDENCE_DATA_GUARD : '',
    // 目录说明（R2）：只有真挂了 fsCtx 才有内容
    codeRootsBlock,
    buildSinkOutputTail(input.target.writeScope),
  ].filter(Boolean);

  const userBlocks = [
    buildLightEventContext({ event, type: eventType, members, refs, logs }),
    ...(evidenceBlock ? [evidenceBlock] : []),
    renderAnalysisSummary(input.scope, event.id),
  ].filter(Boolean);

  const messages: ChatTurn[] = [
    { role: 'system', content: systemParts.filter(Boolean).join('\n\n') },
    { role: 'user', content: userBlocks.join('\n\n') },
  ];

  // 复用上面已读的 promptCfg 快照（不传会再读盘 + 全量归一化一次）
  const effectiveLlm = resolveEffectiveLlm(cfg, promptCfg);
  const llmOpts = {
    baseURL: effectiveLlm?.baseURL ?? '',
    apiKey: effectiveLlm?.apiKey ?? '',
    model: effectiveLlm?.model ?? '',
    temperature: effectiveLlm?.temperature,
    maxTokens: effectiveLlm?.maxTokens,
    reasoningEffort: analysisCfg.reasoningEffort ?? effectiveLlm?.reasoningEffort,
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
  const workspaceStep: AnalysisStepRecord | null = workspaceAction
    ? {
      name: 'workspace',
      title: workspaceStepTitle(workspaceAction),
      ms: nowFn() - startedAt,
      metrics: { mode: workspaceAction },
    }
    : null;
  const steps: AnalysisStepRecord[] = [
    ...(workspaceStep ? [workspaceStep] : []),
    {
      name: 'context',
      title: `组装事件上下文：${members.length} 篇关联 · ${refs.length} 篇参考`,
      ms: nowFn() - startedAt,
      metrics: {
        members: members.length,
        refs: refs.length,
        targetScope: input.target.writeScope,
        hasAnalysis: readNormalizedAnalysisDoc(input.scope, event.id).draft ? 'yes' : 'no',
      },
    },
  ];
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
    /*
     * 轮次循环交给公共骨架（事件 #141 · L3 S-02）：
     * 轮次计数 / 工具分发 / 结果打包 / 强制作答撤 tools 由 agent-turn 统一；
     * 领域语义（收口提示、provenance、步骤落盘）走钩子。
     */
    const result = await runToolRounds({
      messages,
      tools: toolDefs,
      llm: llmOpts,
      signal: input.controller.signal,
      timeouts: {
        requestTimeoutMs: effectiveLlm?.requestTimeoutMs ?? SINK_REQUEST_TIMEOUT_MS,
        firstByteTimeoutMs: effectiveLlm?.firstByteTimeoutMs ?? 30_000,
        idleTimeoutMs: effectiveLlm?.idleTimeoutMs ?? 60_000,
      },
      streamFn,
      resolveTool: (name) => entryMap.get(name),
      tagFor: (name, kind) => kind === 'reject'
        ? 'sink_tool_error'
        : name.startsWith('fs_') ? 'source_code' : 'sink_tool_result',
      maxChars: SINK_TOOL_RESPONSE_CHARS,
      maxRounds: SINK_FORCE_OUTPUT_ROUND,
      forceAnswer: () => ({ role: 'user', content: SINK_FORCE_OUTPUT_MESSAGE }),
      beforeRound: (round) => {
        if (round >= SINK_WRAP_UP_HINT_ROUND && !wrapUpHintSent) {
          messages.push({ role: 'user', content: SINK_WRAP_UP_HINT });
          wrapUpHintSent = true;
        }
      },
      afterTool: (e) => {
        toolCalls += 1;
        // 读过正文才允许「这篇过时了」的删除判断（provenance 护栏的事实来源）
        if (e.name === 'ki_get_module_info' && !e.error) {
          const readScope = typeof e.args.scope === 'string' && e.args.scope.trim() ? e.args.scope.trim() : input.scope;
          const group = typeof e.args.group === 'string' ? e.args.group.trim() : '';
          const relation = typeof e.args.relation === 'string' ? e.args.relation.trim() : '';
          if (group && relation) readByRun.add(`${readScope}\u0000${group}\u0000${relation}`);
        }
      },
      afterRound: async ({ round, turn, events, ms }) => {
        tokens += turn.promptTokens + turn.completionTokens;
        const stepCalls: AnalysisStepCall[] = events.map((e) => {
          const desc = (() => {
            try {
              const entry = entryMap.get(e.name);
              return entry?.describe ? entry.describe(e.args) : { label: e.name, summary: '' };
            } catch { return { label: e.name, summary: '' }; }
          })();
          const label = e.error === '未授权工具' ? '未授权工具'
            : e.error === '参数解析失败' ? '参数解析失败'
              : e.error === '执行前拦截' ? '执行前拦截'
                : `${desc.label}：${desc.summary}`;
          const note = e.error === '未授权工具' ? '未启用'
            : e.error === '参数解析失败' ? 'JSON 非法'
              : e.error ? e.error.slice(0, 80) : undefined;
          return {
            kind: 'tool' as const,
            name: e.name,
            label,
            ms: e.ms,
            ...(note ? { note } : {}),
            args: (e.call.arguments || '').slice(0, 300),
            response: e.packed?.text.slice(0, 2000) ?? '',
            responseChars: e.packed?.chars ?? 0,
          };
        });
        steps.push({
          name: `round-${round}`,
          title: `第 ${round} 轮探索：${stepCalls.map((c) => c.name).join('、') || '(无工具)'}`,
          ms,
          ...(turn.thinking.trim()
            ? { thinking: turn.thinking.trim().slice(0, 20_000), thinkingChars: turn.thinking.trim().length }
            : {}),
          metrics: { calls: stepCalls.length, filesRead: fsCtx?.filesRead.size ?? 0 },
          calls: stepCalls,
        });
        await persistSteps();
      },
    });

    rounds = result.rounds;
    finalText = result.finalText;
    tokens = result.promptTokens + result.completionTokens;
    if (result.stopReason !== 'final') {
      return {
        status: 'cancelled', decision: null, reason: null, summary: null, wiki: null, changes: partialChanges(),
        metrics: { ms: nowFn() - startedAt, toolCalls, tokens },
      };
    }

    // ── 解析 + 纠错（格式 2 次 / 语义 1 次）──
    let output: SinkOutput | null = null;
    let lastErr: Error | null = null;
    let failedText = finalText;
    let formatAttempts = 0;
    let semanticAttempts = 0;

    const parseOutput = (text: string): { ok: true; output: SinkOutput } | { ok: false; error: Error } => {
      try {
        return {
          ok: true,
          output: validateSinkOutput(extractSinkJson(text), {
            writeScope: input.target.writeScope,
            allowedScopes: readScopes,
          }),
        };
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
              json: '{"decision":"skip","confidence":0,"reason":"<一句话>","summary":"<一句话>","wiki":null,"changes":[]}',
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
          status: 'cancelled', decision: null, reason: null, summary: null, wiki: null, changes: partialChanges(),
          metrics: { ms: nowFn() - startedAt, toolCalls, ...(tokens > 0 ? { tokens } : {}) },
        };
      }
      const retryStarted = nowFn();
      const retry = await streamTurn({
        messages, tools: [], llm: llmOpts, signal: input.controller.signal,
        timeouts: { requestTimeoutMs: effectiveLlm?.requestTimeoutMs ?? SINK_REQUEST_TIMEOUT_MS },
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
        status: 'failed', decision: null, reason: null, summary: null, wiki: null, changes: partialChanges(),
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
    const wikiGroup = out.wiki ? resolveTargetGroupKey(out.wiki.group) : '';
    if (out.decision === 'sink' && out.wiki) {
      const cache = loadGroupCache(input.target.writeScope, wikiGroup);
      const exists = cache?.hot_relations.some((r) => r.text === out.wiki!.name) === true;
      if (!exists) {
        return {
          status: 'failed', decision: null, reason: out.reason || null, summary: out.summary || null,
          wiki: null, changes: partialChanges(out.changes),
          metrics: { ms: nowFn() - startedAt, toolCalls, ...(tokens > 0 ? { tokens } : {}) },
          errorCode: 'SINK_WIKI_MISSING',
          errorMessage: `模型声称写了 wiki，但目标库「${input.target.writeScope}」里找不到「${out.wiki.group}/${out.wiki.name}」`,
        };
      }
    }

    const finalChanges = buildSinkChangesFromTools(toolFacts, out.changes);
    if (out.decision === 'skip' && finalChanges.some((c) => c.action === 'create' || c.action === 'update')) {
      const writtenList = finalChanges
        .filter((c) => c.action === 'create' || c.action === 'update')
        .map((c) => `${c.group}/${c.name}`)
        .slice(0, 5)
        .join('、');
      return {
        status: 'failed', decision: null, reason: out.reason || null, summary: out.summary || null,
        wiki: null, changes: finalChanges,
        metrics: { ms: nowFn() - startedAt, toolCalls, ...(tokens > 0 ? { tokens } : {}) },
        errorCode: 'SINK_DECISION_MISMATCH',
        errorMessage: `模型声称跳过沉淀，但过程中实际写入/更新了文档（${writtenList}），产物标记失败；写入已发生，请人工核对`,
      };
    }

    return {
      status: out.decision === 'sink' ? 'ready' : 'skipped',
      decision: out.decision,
      reason: out.reason || null,
      summary: out.summary || null,
      wiki: out.wiki
        ? { group: wikiGroup, name: out.wiki.name, path: '', lifecycle: 'wiki' as const }
        : null,
      changes: finalChanges,
      metrics: { ms: nowFn() - startedAt, toolCalls, ...(tokens > 0 ? { tokens } : {}) },
    };
  } catch (err) {
    if (input.controller.signal.aborted) {
      return {
        status: 'cancelled', decision: null, reason: null, summary: null, wiki: null, changes: partialChanges(),
        metrics: { ms: nowFn() - startedAt, toolCalls, ...(tokens > 0 ? { tokens } : {}) },
      };
    }
    const code = err instanceof GovernanceError ? err.code : 'SINK_OUTPUT_INVALID';
    return {
      status: 'failed', decision: null, reason: null, summary: null, wiki: null, changes: partialChanges(),
      metrics: { ms: nowFn() - startedAt, toolCalls, ...(tokens > 0 ? { tokens } : {}) },
      errorCode: code,
      errorMessage: (err as Error).message,
    };
  }
}
