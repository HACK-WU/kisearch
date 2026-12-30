/**
 * `ki_event_edit` —— 事件编辑的**唯一**写工具（2026-11-23 · REQ-20261123-009 · S-02）
 *
 * 合并了原先三个工具（它们已删除，见 git 历史）：
 *   · 关联文档增删 → `action='members'`（add=绑定 / remove=**解绑不删除**）
 *   · 参考文档增删 → `action='references'`（只建引用，不动被引文档的分类与可见性）
 *   · 阶段流转 → `action='stage'`（到末位只改检索档位，不搬文档；去留由删除事件判定）
 *   · 单篇改档 → `action='memberVisibility'`（改某篇成员文档的可检索性）
 * 并新增两类：
 *   · `description` 改事件描述（内部取 `revision`，冲突自动重试 1 次）
 *   · `analysis` 上传外部结论（走 `saveExternalAnalysis`，见 S-01）
 *
 * ═══ 为什么单值 action、禁止一次混做 ═══
 * description 写 `{eventId}.json`、analysis 写 `{eventId}.analysis.json`：两个文件、
 * 两把锁、两套乐观锁，**跨文件没有事务**。混做只能"部分成功且不回滚"，AI 拿到半成品
 * 结果后无法判断该重试还是该放弃。所以 schema 上就是单值枚举，字段不匹配即报错。
 *
 * ═══ 三条既有语义一条都不能丢（都是踩过坑的） ═══
 * 1. `members` 的 `remove` 是**解绑**：文档回 wiki、仍可检索，不删除、不进回收站；
 * 2. `references.add` 与「关联文档」冲突时是**整批抛错**，因此逐条调用；
 * 3. `stage` 到终态会按类型设定处理成员文档，`trash` 会把文档移入回收站（不可自动撤销），
 *    且必须回显 `visibility`——否则 AI 会把"搜不到"当成写入失败反复重试。
 */

import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { bindMembers, unbindMember, setMemberVisibility, type MemberVisibilityChoice } from '../events/members.js';
import { addRefs, removeRef } from '../events/refs-service.js';
import { transitionEvent, updateEvent } from '../events/event-service.js';
import { getEventDetail } from '../events/event-detail.js';
import { saveExternalAnalysis } from '../events/analysis-store.js';
import { markExternalConclusionReady } from '../events/analysis-runner.js';
import { scheduleConsume } from '../visibility-queue.js';
import { GovernanceError } from '../governance-errors.js';
import { applyEventPlan } from '../events/plan-store.js';
import { withTimeout, TOOL_TIMEOUT } from './util.js';
import { toolError } from './event-create.js';
import { ID_RE } from '../session-memory/id.js';

const DocRef = z.object({
  group: z.string().describe('Group 路径'),
  name: z.string().describe('文档名（Relation 名）'),
  /**
   * 该篇的可见性（REQ-20261207-001）。
   *   · `stage`（缺省）= 跟随事件阶段
   *   · `searchable` = 可检索（盖过阶段；删事件后保留）
   *   · `hidden` = 不可检索（盖过阶段；删事件时进回收站）
   *
   * `action=references` 时只接受 `stage`：引用不改变被引文档的可见性（A13 红线）。
   */
  visibility: z.enum(['stage', 'searchable', 'hidden']).optional(),
});

const ChainNodeInput = z.object({
  kind: z.enum(['symptom', 'cause', 'root', 'impact', 'fix']).describe('节点类型（数组顺序即阅读顺序）'),
  text: z.string().describe('一句话（≤200 字，不含换行）'),
  ref: z.string().optional().describe('「路径:行号」；必须能在 candidates 内命中，否则点不开'),
  branches: z.array(z.string()).optional().describe('仅 root 可挂：触发条件 / 反例（≤3 条，每条 ≤120 字）'),
});

const CandidateInput = z.object({
  file: z.string().describe('相对分析根目录的路径'),
  line: z.number().int().min(1).describe('起始行号（1 基）'),
  endLine: z.number().int().optional().describe('结束行号（≥ 起始行号）'),
  why: z.string().describe('这处代码为什么是证据（≤200 字）'),
  confidence: z.number().min(0).max(1).optional().describe('0~1；缺省 0.5'),
});

/**
 * 单值 action（2026-11-24 增 `expectedEffect`）。
 *
 * `expectedEffect` 与 `description` 是两个**独立的 action** 而不是合成一个「写正文类」：
 * 两者都想改时调两次，符合本工具「一次只做一类、字段不匹配即报错」的既有纪律 ——
 * 合并会让「只想改预期效果」的调用意外把描述清掉的风险出现（反之亦然）。
 */
type Action = 'description' | 'expectedEffect' | 'analysis' | 'members' | 'references' | 'stage' | 'memberVisibility' | 'sessions' | 'plan';

/** 每个 action 允许出现的字段（其余字段传了即报错，防"看起来都对但其实没生效"） */
const ALLOWED_FIELDS: Record<Action, readonly string[]> = {
  description: ['description'],
  expectedEffect: ['expectedEffect'],
  analysis: ['conclusion', 'chain', 'candidates', 'unconfirmed', 'dataFlow', 'targetDir', 'overwrite', 'skipInvalidCandidates', 'expectedRunId'],
  members: ['docRefs', 'docAction'],
  references: ['docRefs', 'docAction'],
  stage: ['stage', 'note'],
  /* 单篇改档：只需要一个文档 + 一个目标值 */
  memberVisibility: ['docRefs', 'visibility'],
  /* 会话关联（REQ-20261228-001 · R3）：追加 / 解除 / 改角色 */
  sessions: ['threadIds', 'sessionAction', 'sessionRole'],
  /* 任务计划（事件 #26）：按 baseRevision 批量提交 ops，整批原子 */
  plan: ['baseRevision', 'ops', 'reason', 'requestId'],
};

/** ⚠ 白名单：不登记在这里的字段，调用时会被 `assertActionShape` 直接判成调用方式错误 */
const KNOWN_FIELDS = [
  'description', 'expectedEffect', 'conclusion', 'chain', 'candidates', 'unconfirmed', 'dataFlow', 'targetDir',
  'overwrite', 'skipInvalidCandidates', 'expectedRunId', 'docRefs', 'docAction', 'stage', 'note', 'visibility',
  'threadIds', 'sessionAction', 'sessionRole',
  'baseRevision', 'ops', 'reason', 'requestId',
] as const;


/** 会话记忆回调：由 mcp-server-factory 用当前 token 身份装配（MCP 工具本身拿不到 tokenId） */
export interface EventEditSessionDeps {
  linkThreads?: (input: {
    scope: string;
    eventId: string;
    threadIds: string[];
    role: 'task' | 'side' | 'reference';
  }) => Promise<boolean>;
  /** 返回解绑数量；null 表示当前身份无权解绑/库未开启会话记忆（与「无匹配关联」的 0 区分） */
  unlinkThreads?: (input: { scope: string; eventId: string; threadIds: string[] }) => Promise<number | null>;
}

type EditArgs = {
  scope: string;
  event: string;
  action: Action;
  description?: string;
  /** 「预期效果」正文（action=expectedEffect 必填，≤4000 字） */
  expectedEffect?: string;
  conclusion?: string;
  chain?: unknown[];
  candidates?: unknown[];
  unconfirmed?: string[];
  /** 数据链路（多行文本树）：不传 = 这份结论没有链路（覆盖时清空原值） */
  dataFlow?: string;
  targetDir?: string;
  overwrite?: boolean;
  skipInvalidCandidates?: boolean;
  expectedRunId?: string | null;
  docRefs?: Array<{ group: string; name: string; visibility?: 'stage' | 'searchable' | 'hidden' }>;
  docAction?: 'add' | 'remove';
  /** 仅 `action=memberVisibility`：目标可见性（REQ-20261207-001） */
  visibility?: 'stage' | 'searchable' | 'hidden';
  stage?: string;
  note?: string;
  /** 仅 `action=sessions`：本 token 已登记的 Codex 主会话 ID */
  threadIds?: string[];
  sessionAction?: 'add' | 'remove';
  sessionRole?: 'task' | 'side' | 'reference';
  /** 仅 `action=plan`：提交基于的计划版本（乐观锁基线；首次创建传 0） */
  baseRevision?: number;
  /** 仅 `action=plan`：批量操作数组（见计划 ops 说明，整批原子） */
  ops?: unknown[];
  /** 仅 `action=plan`（或其它带原因的 action）：变更原因 / 返工原因 */
  reason?: string;
  /** 仅 `action=plan`：幂等键（同一次提交重试必须带同一个值） */
  requestId?: string;
};

function ok(payload: Record<string, unknown>) {
  return { content: [{ type: 'text' as const, text: JSON.stringify(payload, null, 2) }] };
}

function badArgs(message: string): never {
  throw new Error(message);
}

/**
 * action 与字段的互斥校验。
 *
 * 用普通 `Error`（不是 `GovernanceError`）：这属于**调用方式错误**，不是治理域业务错误，
 * 不该占用错误码号段；`toolError` 会把它转成 `{ok:false, error}` 供 AI 自我纠正。
 */
function assertActionShape(args: EditArgs): void {
  const allowed = ALLOWED_FIELDS[args.action];
  const extra = KNOWN_FIELDS.filter((k) => !allowed.includes(k) && (args as Record<string, unknown>)[k] !== undefined);
  if (extra.length > 0) {
    badArgs(`action=${args.action} 不接受这些字段：${extra.join(', ')}。一次只做一类，请拆成多次调用`);
  }
  switch (args.action) {
    case 'description':
      if (!args.description || !args.description.trim()) badArgs('action=description 需要非空 description');
      return;
    case 'expectedEffect':
      /*
       * 与 description 同规矩：只收非空文本（清空走 Web 端，MCP 侧不提供「清空」语义 ——
       * 空串在 HTTP 是「清除」，在工具调用里更像「我忘了填」，报错让调用方自己纠正）。
       */
      if (!args.expectedEffect || !args.expectedEffect.trim()) {
        badArgs('action=expectedEffect 需要非空 expectedEffect');
      }
      return;
    case 'analysis': {
      if (!Array.isArray(args.candidates) || args.candidates.length === 0) {
        badArgs('action=analysis 必须带 candidates（至少 1 条代码位置）：没有位置的结论无法确认');
      }
      if (args.conclusion === undefined && args.chain === undefined) {
        badArgs('action=analysis 至少需要 conclusion 或 chain 之一');
      }
      return;
    }
    case 'members':
      if (!Array.isArray(args.docRefs) || args.docRefs.length === 0) badArgs(`action=${args.action} 需要 docRefs（1~50 条）`);
      if (!args.docAction) badArgs(`action=${args.action} 需要 docAction（add / remove）`);
      /*
       * add 时 visibility 应用于**本批全部**（与前端批量添加同口径）；remove 忽略它
       * —— 解绑必然恢复可检索，此时再指定档位没有意义。
       */
      if (args.docAction === 'remove' && args.docRefs.some((d) => d.visibility !== undefined)) {
        badArgs('docAction=remove 不接受 visibility：解绑后文档必然恢复可检索');
      }
      return;
    case 'references':
      if (!Array.isArray(args.docRefs) || args.docRefs.length === 0) badArgs(`action=${args.action} 需要 docRefs（1~50 条）`);
      if (!args.docAction) badArgs(`action=${args.action} 需要 docAction（add / remove）`);
      /*
       * 引用不改变被引文档的可见性（A13 红线）：传任何非 stage 值都必须拒绝，
       * 不能静默忽略 —— 静默忽略会让调用方以为设置生效了。
       */
      if (args.docRefs.some((d) => d.visibility !== undefined && d.visibility !== 'stage')) {
        badArgs(
          'action=references 的 docRefs 不接受 visibility 的 searchable / hidden：'
          + '引用不改变被引文档的可见性；如需指定请改用 action=members（挂成关联文档）',
        );
      }
      return;
    case 'memberVisibility':
      if (!Array.isArray(args.docRefs) || args.docRefs.length !== 1) {
        badArgs('action=memberVisibility 需要恰好 1 条 docRefs（一次改一篇，失败可精确定位）');
      }
      if (!args.visibility) badArgs('action=memberVisibility 需要 visibility（stage / searchable / hidden）');
      return;
    case 'stage':
      if (!args.stage) badArgs('action=stage 需要 stage（阶段 key 或名称）');
      return;
    case 'sessions': {
      if (
        !Array.isArray(args.threadIds)
        || args.threadIds.length < 1
        || args.threadIds.length > 50
        || args.threadIds.some((v) => typeof v !== 'string' || !ID_RE.test(v))
      ) {
        badArgs('action=sessions 需要 threadIds（1~50 个会话 ID，字符限字母数字与 _.:-）');
      }
      if (args.sessionAction === 'remove' && args.sessionRole !== undefined) {
        badArgs('sessionAction=remove 不接受 sessionRole');
      }
      return;
    }
    case 'plan':
      if (typeof args.baseRevision !== 'number' || !Number.isInteger(args.baseRevision) || args.baseRevision < 0) {
        badArgs('action=plan 需要 baseRevision（≥0 的整数）：取上次 planRevision；首次创建计划传 0');
      }
      if (!Array.isArray(args.ops) || args.ops.length === 0) {
        badArgs('action=plan 需要 ops（至少 1 条操作，最多 50 条；整批原子，任一失败全部不生效）');
      }
      if (args.ops.length > 50) badArgs('action=plan 单次最多 50 条 ops');
      return;
    default:
      badArgs(`未知 action：${String(args.action)}`);
  }
}

export type EventEditDeps = EventEditSessionDeps & {
  /** 服务端验真后的 Token 短 ID（不可伪造）；缺省 = 无 Token（本机 stdio）或登录会话无 id */
  tokenId?: string | null;
  /** 是否存在已认证会话（Web 登录会话的 TokenAuth 不带 id，不能据此认成本机） */
  hasAuth?: boolean;
};

/**
 * 任务计划写入（事件 #26）：按 baseRevision 批量提交 ops，整批原子。
 *
 * · 不做「版本冲突自动重试」—— 方案要求冲突必须回到调用方由人/模型核对后重新提交；
 * · 操作者身份只取服务端上下文（deps.tokenId），**不接受 args 里自报的身份**；
 * · 非 GovernanceError 但带 code 的错误（只读 / 视图 / 写锁忙）在工具层补上 code 返回，
 *   否则模型只能看到错误文本、无法分支处理。
 */
async function handlePlan(args: EditArgs, deps?: EventEditDeps) {
  const tokenId = deps?.tokenId ?? null;
  const actor = tokenId
    ? { type: 'token', label: `Token ${tokenId}`, tokenId }
    : deps?.hasAuth
      ? { type: 'user', label: '登录会话' }
      : { type: 'local', label: '本机 MCP' };
  try {
    const out = await applyEventPlan(
      args.scope,
      args.event,
      {
        baseRevision: args.baseRevision as number,
        ops: Array.isArray(args.ops) ? args.ops : [],
        reason: args.reason,
        requestId: args.requestId,
      },
      actor,
    );
    return ok({
      ok: true,
      scope: args.scope,
      event: { id: out.event.id, shortId: `#${out.event.shortId}` },
      action: 'plan',
      planRevision: out.plan.planRevision,
      created: out.created,
      changedTaskIds: out.changedTaskIds,
      duplicate: out.duplicate,
      counts: out.plan.counts,
      activeTaskCount: out.plan.activeTaskCount,
      ...(out.plan.counts.blocked > 0 ? { blocked: out.plan.counts.blocked } : {}),
      hint: out.duplicate
        ? '该 requestId 已成功处理过（幂等重放），本次未再写盘'
        : `任务计划已保存（版本 ${out.plan.planRevision}；完成 ${out.plan.counts.done}/${out.plan.activeTaskCount}，阻塞 ${out.plan.counts.blocked}）`,
    });
  } catch (err) {
    if (err instanceof GovernanceError) throw err;
    const code = (err as { code?: string }).code;
    if (code) {
      return {
        isError: true as const,
        content: [{ type: 'text' as const, text: JSON.stringify({ ok: false, code, error: (err as Error).message }, null, 2) }],
      };
    }
    throw err;
  }
}

/** 改描述：内部取 revision；冲突时重读一次再试一次（两次都冲突才报错） */
async function handleDescription(args: EditArgs) {
  const write = async (retried: boolean) => {
    const detail = getEventDetail(args.scope, { ref: args.event });
    const rec = await withTimeout(
      updateEvent(args.scope, args.event, { description: args.description!, revision: detail.event.revision }),
      TOOL_TIMEOUT.WRITE,
      'ki_event_edit',
    );
    return { rec, retried };
  };
  let result: { rec: Awaited<ReturnType<typeof updateEvent>>; retried: boolean };
  try {
    result = await write(false);
  } catch (err) {
    if (!(err instanceof GovernanceError) || err.code !== 'REVISION_CONFLICT') throw err;
    result = await write(true);
  }
  return ok({
    ok: true,
    scope: args.scope,
    event: { id: result.rec.id, shortId: `#${result.rec.shortId}` },
    action: 'description',
    revision: result.rec.revision,
    chars: args.description!.trim().length,
    retried: result.retried,
    hint: `描述已更新（${args.description!.trim().length} 字）`,
  });
}

/**
 * 改「预期效果」（2026-11-24）：与 `handleDescription` 逐行同构 —— 内部取 revision，
 * 冲突时重读重试一次。刻意不抽公共函数：两者只差字段名与提示语，抽出去要传四个参数，
 * 而这段代码要跟 `updateEvent` 的三态语义对齐，保持"一眼能和上面比"更有价值。
 */
async function handleExpectedEffect(args: EditArgs) {
  const write = async (retried: boolean) => {
    const detail = getEventDetail(args.scope, { ref: args.event });
    const rec = await withTimeout(
      updateEvent(args.scope, args.event, { expectedEffect: args.expectedEffect!, revision: detail.event.revision }),
      TOOL_TIMEOUT.WRITE,
      'ki_event_edit',
    );
    return { rec, retried };
  };
  let result: { rec: Awaited<ReturnType<typeof updateEvent>>; retried: boolean };
  try {
    result = await write(false);
  } catch (err) {
    if (!(err instanceof GovernanceError) || err.code !== 'REVISION_CONFLICT') throw err;
    result = await write(true);
  }
  return ok({
    ok: true,
    scope: args.scope,
    event: { id: result.rec.id, shortId: `#${result.rec.shortId}` },
    action: 'expectedEffect',
    revision: result.rec.revision,
    chars: args.expectedEffect!.trim().length,
    retried: result.retried,
    hint: `预期效果已更新（${args.expectedEffect!.trim().length} 字）`,
  });
}

/** 上传外部结论：全部校验/验真/锁在 `saveExternalAnalysis` 里，这里只做转译 */
async function handleAnalysis(args: EditArgs) {
  const detail = getEventDetail(args.scope, { ref: args.event });
  const outcome = await withTimeout(
    /*
     * ★ 必须用**解析后的** `detail.event.id`，不能传 `args.event`。
     * 存储层拿 eventId 当**文件名**（`{eventId}.analysis.json`），而 `args.event` 可能是
     * `#5` 这种引用串 —— 结果写出 `#5.analysis.json`，前端按 `evt_…` 读永远读不到
     * （2026-11-23 真机：#5 连传三次全部落在 `#5.analysis.json`，页面上一条结论都看不到）。
     * 服务层的事件存在性校验能过（`findEventIn` 支持 `#N`），所以这条错误不会被它拦下。
     */
    saveExternalAnalysis(args.scope, detail.event.id, {
      ...(args.conclusion !== undefined ? { conclusion: args.conclusion } : {}),
      ...(args.chain !== undefined ? { chain: args.chain } : {}),
      candidates: args.candidates,
      ...(args.unconfirmed !== undefined ? { unconfirmed: args.unconfirmed } : {}),
      ...(args.dataFlow !== undefined ? { dataFlow: args.dataFlow } : {}),
      ...(args.targetDir !== undefined ? { targetDir: args.targetDir } : {}),
      ...(args.overwrite !== undefined ? { overwrite: args.overwrite } : {}),
      ...(args.skipInvalidCandidates !== undefined ? { skipInvalidCandidates: args.skipInvalidCandidates } : {}),
      ...(args.expectedRunId !== undefined ? { expectedRunId: args.expectedRunId } : {}),
      sourceClient: 'mcp',
    }),
    TOOL_TIMEOUT.WRITE,
    'ki_event_edit',
  );
  const draft = outcome.doc.draft!;
  /*
   * 列表可见性（走查 #2）：外部上传不经过分析器，不补这条标记的话事件列表永远
   * 看不出「有新结论」。写失败不该影响上传结果 —— 它只是列表提示，故单独 try/catch。
   */
  try {
    markExternalConclusionReady(args.scope, detail.event.id, draft.runId, draft.importedAt ?? Date.now());
  } catch {
    // 列表提示失败不影响结论已落盘
  }
  const parts = [
    `结论已上传（${draft.chain.length} 节点）`,
    `${outcome.autoConfirmed} 处代码位置已直接生效（无需人工确认）`,
    `累计已确认位置 ${outcome.doc.confirmed.length} 处`,
  ];
  if (outcome.overwritten) parts.push('已覆盖上一份结论（不可恢复）');
  if (outcome.dropped.length > 0) parts.push(`剔除 ${outcome.dropped.length} 条验真失败的位置`);
  return ok({
    ok: true,
    scope: args.scope,
    /*
     * `detail.event.shortId` 已经是**展示串**（`#5`），再拼一次会得到 `##5`
     * （2026-11-23 真机踩到：回执里出现双井号，AI 会以为编号错了）。
     * 服务层 `EventRecord.shortId` 才是 number，两处不能混用。
     */
    event: {
      id: detail.event.id,
      shortId: String(detail.event.shortId).startsWith('#')
        ? String(detail.event.shortId)
        : `#${detail.event.shortId}`,
    },
    action: 'analysis',
    runId: draft.runId,
    source: 'external',
    importedAt: draft.importedAt,
    overwritten: outcome.overwritten,
    nodes: draft.chain.length,
    autoConfirmed: outcome.autoConfirmed,
    dropped: outcome.dropped,
    unconfirmed: draft.unconfirmed.length,
    confirmedKept: outcome.doc.confirmed.length,
    // 候选已直接生效（autoConfirmed），不再提示「页面确认新候选位置」—— 没有候选可确认了
    hint: parts.join('；'),
  });
}

/** 关联文档：add 走批量（服务层给 skipped/failed 报告），remove 逐条（一条失败不影响其他） */
async function handleMembers(args: EditArgs) {
  const docs = args.docRefs!;
  if (args.docAction === 'add') {
    const result = await withTimeout(
      bindMembers(args.scope, args.event, { docs, by: 'ai' }),
      TOOL_TIMEOUT.WRITE,
      'ki_event_edit',
    );
    if (result.pending.length > 0) void scheduleConsume(args.scope);
    const parts = [`已挂上 ${result.bound.length} 篇`];
    if (result.skipped.length > 0) parts.push(`跳过 ${result.skipped.length} 篇（已在本事件或重复提交）`);
    if (result.failed.length > 0) parts.push(`${result.failed.length} 篇被拒：${result.failed[0]!.error}`);
    if (result.visibilityFailed.length > 0) parts.push(`⚠ ${result.visibilityFailed.length} 篇索引未能摘除，仍可能被检索到`);
    if (result.visibility.mode === 'hidden') parts.push('当前阶段不可检索：语义与全文都搜不到，这是阶段设计的预期行为（不是写入失败）');
    else if (result.visibility.mode === 'fts-only') parts.push('当前阶段仅全文可命中：语义检索不会召回，这是预期行为');
    else parts.push('当前阶段语义与全文都可检索');
    return ok({
      ok: true,
      scope: args.scope,
      event: { id: result.event.id, shortId: `#${result.event.shortId}` },
      action: 'members',
      docAction: 'add',
      bound: result.bound,
      skipped: result.skipped,
      failed: result.failed,
      ...(result.visibilityFailed.length > 0 ? { visibilityFailed: result.visibilityFailed } : {}),
      visibility: result.visibility,
      ...(result.pending.length > 0 ? { indexPending: result.pending } : {}),
      hint: parts.join('；'),
    });
  }

  const removed: Array<{ group: string; name: string }> = [];
  const failed: Array<{ group: string; name: string; code: string; error: string }> = [];
  let pending: string[] = [];
  let lastEvent: { id: string; shortId: number } | null = null;
  for (const doc of docs) {
    try {
      const res = await withTimeout(
        unbindMember(args.scope, args.event, doc.group, doc.name),
        TOOL_TIMEOUT.WRITE,
        'ki_event_edit',
      );
      removed.push(res.removed);
      // 逐条累加（只留最后一次会漏报前面的索引补齐项）
      if (res.pending.length > 0) pending = [...new Set([...pending, ...res.pending])];
      lastEvent = { id: res.event.id, shortId: res.event.shortId };
    } catch (err) {
      const code = (err as { code?: string }).code ?? 'UNBIND_FAILED';
      failed.push({ ...doc, code, error: (err as Error).message });
      const parsed = (err as { details?: { event?: { id?: string; shortId?: number } } }).details?.event;
      if (!lastEvent && parsed?.id && typeof parsed.shortId === 'number') {
        lastEvent = { id: parsed.id, shortId: parsed.shortId };
      }
    }
  }
  if (pending.length > 0) void scheduleConsume(args.scope);
  return ok({
    ok: true,
    scope: args.scope,
    event: lastEvent ? { id: lastEvent.id, shortId: `#${lastEvent.shortId}` } : { ref: args.event },
    action: 'members',
    docAction: 'remove',
    removed,
    failed,
    ...(pending.length > 0 ? { indexPending: pending } : {}),
    hint: `已解绑 ${removed.length} 篇（文档回长期保留，仍可被检索）`
      + (failed.length > 0 ? `；${failed.length} 篇失败：${failed[0]!.error}` : '')
      + (pending.length > 0 ? `；索引补齐中，数秒后生效` : ''),
  });
}

/**
 * 单篇改档（REQ-20261207-001）：给**已有成员**改可见性指定。
 *
 * 与 `members` 的 add/remove 分开放（不复用 `docAction`）：那是「关系增删」，
 * 这是「属性修改」，混在一个字段里会让 `docAction` 承载三义，与该工具
 * 「单值 action、一次只做一类」的既有纪律冲突。
 *
 * 限 1 条 docRefs：失败时能精确定位是哪一篇；批量改档的收益远低于定位成本。
 */
async function handleMemberVisibility(args: EditArgs) {
  const doc = args.docRefs![0]!;
  const result = await withTimeout(
    setMemberVisibility(args.scope, args.event, doc, args.visibility as MemberVisibilityChoice),
    TOOL_TIMEOUT.WRITE,
    'ki_event_edit',
  );
  if (result.pending.length > 0) void scheduleConsume(args.scope);

  const parts = [`已将「${doc.name}」设为${result.visibility.mode === 'hidden' ? '不可检索' : result.visibility.mode === 'fts-only' ? '仅全文可命中' : '可检索'}`];
  if (result.visibility.source === 'override') parts.push('（已指定，不再跟随阶段）');
  else parts.push('（跟随事件阶段）');
  if (result.visibility.mode === 'hidden') {
    parts.push('：语义与全文都搜不到，删除事件时这篇会一并进回收站');
  } else if (result.visibility.mode === 'fts-only') {
    parts.push('：语义检索不会召回，这是阶段档位');
  }
  if (result.visibilityFailed.length > 0) {
    parts.push(`⚠ ${result.visibilityFailed.length} 项索引未能摘除，仍可能被检索到（已记录诊断）`);
  }
  if (result.pending.length > 0) parts.push('；索引补齐中，数秒后生效');

  return ok({
    ok: true,
    scope: args.scope,
    event: { id: result.event.id, shortId: `#${result.event.shortId}` },
    action: 'memberVisibility',
    doc: result.doc,
    visibility: result.visibility,
    pending: result.pending,
    ...(result.visibilityFailed.length > 0 ? { visibilityFailed: result.visibilityFailed } : {}),
    hint: parts.join(''),
  });
}

/** 参考文档：逐条调用（整批会在一条冲突时带走全部） */
async function handleReferences(args: EditArgs) {
  const docs = args.docRefs!;
  if (args.docAction === 'add') {
    const added: Array<{ group: string; name: string }> = [];
    const skipped: Array<{ group: string; name: string; reason: 'duplicate' | 'already-associated' }> = [];
    const failed: Array<{ group: string; name: string; code: string; error: string }> = [];
    for (const doc of docs) {
      try {
        const res = await withTimeout(
          addRefs(args.scope, args.event, { docs: [doc], addedBy: 'ai' }),
          TOOL_TIMEOUT.WRITE,
          'ki_event_edit',
        );
        if (res.added > 0) added.push(doc);
        for (const _dup of res.skipped) skipped.push({ group: doc.group, name: doc.name, reason: 'duplicate' });
      } catch (err) {
        const code = (err as { code?: string }).code ?? 'REF_ADD_FAILED';
        if (code === 'REF_ALREADY_ADDED') skipped.push({ group: doc.group, name: doc.name, reason: 'duplicate' });
        else if (code === 'REF_ALREADY_ASSOCIATED') skipped.push({ group: doc.group, name: doc.name, reason: 'already-associated' });
        else failed.push({ ...doc, code, error: (err as Error).message });
      }
    }
    return ok({
      ok: true,
      scope: args.scope,
      event: { ref: args.event },
      action: 'references',
      docAction: 'add',
      added: added.length,
      addedList: added,
      skipped,
      failed,
      hint: `已加入 ${added.length} 条参考文档`
        + (skipped.length > 0 ? `；跳过 ${skipped.length} 条（重复或已作为关联文档）` : '')
        + (failed.length > 0 ? `；${failed.length} 条失败：${failed[0]!.error}` : '')
        + '；被引文档的分类与可见性未做任何改动',
    });
  }

  const removed: Array<{ group: string; name: string }> = [];
  const failed: Array<{ group: string; name: string; code: string; error: string }> = [];
  /** 因移除引用而恢复可检索的文档（本事件上传的孤立文档）—— 必须告诉调用方 */
  const releasedVisibility: Array<{ group: string; name: string }> = [];
  for (const doc of docs) {
    try {
      const outcome = await withTimeout(
        removeRef(args.scope, args.event, { group: doc.group, name: doc.name }),
        TOOL_TIMEOUT.WRITE,
        'ki_event_edit',
      );
      if (outcome.releasedVisibility) releasedVisibility.push(doc);
      removed.push(doc);
    } catch (err) {
      const code = (err as { code?: string }).code ?? 'REF_REMOVE_FAILED';
      failed.push({ ...doc, code, error: (err as Error).message });
    }
  }
  return ok({
    ok: true,
    scope: args.scope,
    event: { ref: args.event },
    action: 'references',
    docAction: 'remove',
    removed,
    failed,
    ...(releasedVisibility.length > 0 ? { releasedVisibility } : {}),
    hint: `已移除 ${removed.length} 条参考文档`
      + (failed.length > 0 ? `；${failed.length} 条失败：${failed[0]!.error}` : '')
      + (releasedVisibility.length > 0
        ? `；${releasedVisibility.length} 篇由本事件上传的文档恢复可检索（指定的可见性已释放）`
        : '；已有文档的正文与可见性未做改动'),
  });
}

/** 阶段流转：收口**不**再按 `terminalAction` 搬文档（Q4）；回显 visibility 与去向说明 */
async function handleStage(args: EditArgs) {
  const outcome = await withTimeout(
    transitionEvent(args.scope, {
      event: args.event,
      stage: args.stage!,
      ...(args.note ? { note: args.note } : {}),
      by: 'ai',
    }),
    TOOL_TIMEOUT.WRITE,
    'ki_event_edit',
  );
  /*
   * `from` / `to` 是 `{key,name,index}`、`affected` 是 `{docs,failed}`（`event-service.ts:476-484`）。
   * 直接插值对象会得到 `[object Object]`（2026-11-23 真机踩到：hint 显示
   * 「已流转：[object Object] → [object Object]」），必须取 `.name` / `.docs`。
   */
  const docsMoved = outcome.affected.docs;
  const parts = [`已流转：${outcome.from.name} → ${outcome.to.name}`];
  if (outcome.closed) {
    /*
     * ★ 2026-12-08（REQ-20261207-001 · Q4）：收口**不再搬文档**，`affected.docs` 恒为 0。
     * 原文案按 `terminalAction` 说「已移入回收站 / 回到长期保留」—— 行为已作废，
     * 继续这么写会让 AI 直接对用户撒谎。
     */
    parts.push('事件已关闭；关联文档仍留在事件上（收口只改检索档位，去留在删除事件时按逐篇可见性判定）');
  } else if (docsMoved > 0) {
    parts.push(`可见性已按新阶段调整（${docsMoved} 篇）`);
  }
  if (outcome.skippedOverridden !== undefined) {
    parts.push(`${outcome.skippedOverridden} 篇带可见性指定，未随阶段调整`);
  }
  if (outcome.visibilityFailed && outcome.visibilityFailed.length > 0) {
    parts.push(`⚠ ${outcome.visibilityFailed.length} 篇索引未能切换，仍可能被检索到`);
  }
  if (outcome.visibility.mode === 'hidden') parts.push('当前阶段不可检索：语义与全文都搜不到，这是阶段设计的预期行为（不是写入失败）');
  else if (outcome.visibility.mode === 'fts-only') parts.push('当前阶段仅全文可命中：语义检索不会召回，这是预期行为');
  if (outcome.pending.length > 0) parts.push('索引调整补齐中，数秒后生效');
  return ok({
    ok: true,
    scope: args.scope,
    event: { id: outcome.event.id, shortId: `#${outcome.event.shortId}`, title: outcome.event.title },
    action: 'stage',
    from: outcome.from,
    to: outcome.to,
    closed: outcome.closed,
    ...(outcome.terminalAction ? { terminalAction: outcome.terminalAction } : {}),
    affected: outcome.affected,
    visibility: outcome.visibility,
    ...(outcome.pending.length > 0 ? { indexPending: outcome.pending } : {}),
    ...(outcome.logWarning ? { logWarning: outcome.logWarning } : {}),
    hint: parts.join('；'),
  });
}

/** 会话关联（REQ-20261228-001 · R3）：追加 / 解除 / 改角色；须由服务端注入当前 token 的回调 */
async function handleSessions(args: EditArgs, deps?: EventEditSessionDeps) {
  if (!deps?.linkThreads || !deps?.unlinkThreads) {
    throw new Error('当前服务未接入会话记忆（需要服务端提供 action=sessions 支持）');
  }
  const detail = getEventDetail(args.scope, { ref: args.event });
  const event = detail.event;
  const threadIds = args.threadIds!;
  const shortId = String(event.shortId).startsWith('#') ? String(event.shortId) : `#${event.shortId}`;
  const base = {
    ok: true,
    scope: args.scope,
    action: 'sessions' as const,
    event: { id: event.id, shortId, title: event.title },
    threadIds,
  };
  if (args.sessionAction === 'remove') {
    const unlinked = await withTimeout(
      deps.unlinkThreads({ scope: args.scope, eventId: event.id, threadIds }),
      TOOL_TIMEOUT.WRITE,
      'ki_event_edit',
    );
    if (unlinked === null) {
      throw new Error('会话解绑未执行：该 Token 未授权此 scope，或该库尚未开启会话记忆（retain）');
    }
    return ok({
      ...base,
      sessionAction: 'remove',
      unlinked,
      hint: unlinked > 0
        ? `已解除 ${unlinked} 个会话关联（解绑后相同线索不自动回绑）`
        : '没有找到与指定会话的关联（未做变更）',
    });
  }
  const role = args.sessionRole ?? 'side';
  const linked = await withTimeout(
    deps.linkThreads({ scope: args.scope, eventId: event.id, threadIds, role }),
    TOOL_TIMEOUT.WRITE,
    'ki_event_edit',
  );
  if (!linked) {
    throw new Error(
      '会话关联未建立：该 Token 未授权此 scope、事件不存在或已收口、会话未登记或已暂停，'
      + '或该库尚未开启会话记忆（retain）；批量中任一会话不满足会整批失败',
    );
  }
  return ok({
    ...base,
    sessionAction: 'add',
    role,
    linked: true,
    hint: SESSION_ROLE_HINT[role],
  });
}
/** 追加/改角色提示：已是当前任务的事件会保持 task 角色（不切换主任务），文案如实说明 */
const SESSION_ROLE_HINT: Record<'task' | 'side' | 'reference', string> = {
  task: '已设为这些会话的当前任务',
  side: '已追加/保持旁支关联（不切换主任务；已是当前任务的事件保持 task）',
  reference: '已追加/保持参考关联（不改变当前任务；已是当前任务的事件保持 task）',
};

export function registerEventEditTool(server: McpServer, deps?: EventEditDeps): void {
  // 未注入会话回调时不暴露 sessions 动作与字段；plan 不需要会话回调，始终可用
  const hasSessions = Boolean(deps?.linkThreads && deps?.unlinkThreads);
  const baseActions = ['description', 'expectedEffect', 'analysis', 'members', 'references', 'stage', 'memberVisibility', 'plan'];
  const actionValues = (hasSessions ? [...baseActions, 'sessions'] : baseActions) as [string, ...string[]];
  const inputShape: Record<string, z.ZodType> = {
    scope: z.string().optional().default('default').describe('知识库名'),
    event: z.string().describe('事件 id（evt_…）或 #shortId（如 #3）'),
    action: z.enum(actionValues).describe(`要做的唯一一类操作：${actionValues.join(' / ')}`),
    description: z.string().optional().describe('[description] 事件描述，≤4000 字'),
    expectedEffect: z.string().optional().describe(
      '[expectedEffect] 预期效果（修好之后应当看到什么 / 怎么算收口），≤4000 字，会注入 AI 分析上下文',
    ),
    conclusion: z.string().optional().describe('[analysis] 一句话结论（≤4000 字）'),
    chain: z.array(ChainNodeInput).optional().describe('[analysis] 因果链（≤5 节点，顺序即阅读顺序）'),
    candidates: z.array(CandidateInput).optional().describe('[analysis] 代码位置（必填，≥1；服务端逐条验真）'),
    unconfirmed: z.array(z.string()).optional().describe('[analysis] 未确认点（≤20 条 × ≤300 字）'),
    dataFlow: z.string().optional().describe(
      '[analysis] 数据链路（多行文本树，≤40 行 / ≤3000 字）；不传表示这份结论没有链路',
    ),
    targetDir: z.string().optional().describe('[analysis] 可省略；传入时必须等于当前分析有效根目录（工作区模式下为工作树映射目录）'),
    overwrite: z.boolean().optional().describe('[analysis] 覆盖已有 AI 结论必须传 true（不可恢复）'),
    skipInvalidCandidates: z.boolean().optional().describe('[analysis] 剔除验真失败的位置（默认 false=整批失败）'),
    expectedRunId: z.string().nullable().optional().describe('[analysis] 并发闸门：期望的当前 runId；null=期望没有草稿'),
    docRefs: z.array(DocRef).min(1).max(50).optional().describe('[members/references] 文档清单（≤50）'),
    docAction: z.enum(['add', 'remove']).optional().describe('[members/references] add / remove'),
    visibility: z.enum(['stage', 'searchable', 'hidden']).optional().describe(
      '[memberVisibility] 目标可见性：stage=跟随事件阶段 / searchable=可检索（删事件后保留）/ hidden=不可检索（删事件时进回收站）',
    ),
    stage: z.string().optional().describe('[stage] 目标阶段：key（st_3）或名称（如「已定位」）'),
    note: z.string().optional().describe('[stage] 可选备注，落流转日志'),
    baseRevision: z.number().int().min(0).optional().describe('[plan] 提交基于的计划版本（乐观锁）；首次创建传 0；冲突会返回 EVENT_PLAN_REVISION_CONFLICT 与 currentPlanRevision'),
    ops: z.array(z.unknown()).max(50).optional().describe(
      '[plan] 批量操作（1~50 条，整批原子）：createGroup{ref?,name} / renameGroup{groupId,name} / moveGroup{groupId,direction} / deleteGroup{groupId} / '
      + 'addTask{ref?,groupId,title,assignee?,dependsOn?,status?,blocker?,nextStep?,evidence?} / '
      + 'updateTask{taskId,patch{title?|groupId?|assignee?|dependsOn?|status?|blocker?|nextStep?|evidence?},reason?} / '
      + 'moveTask{taskId,direction} / removeTask{taskId,reason} / confirmReview{taskId}',
    ),
    reason: z.string().optional().describe('[plan] 可选：整批变更原因（记入变更记录）'),
    requestId: z.string().optional().describe('[plan] 可选幂等键：同一次提交重试必须带同一个值（内容不同会报错）'),
  };
  if (hasSessions) {
    inputShape.threadIds = z.array(z.string().regex(ID_RE)).min(1).max(50).optional().describe(
      '[sessions] 本 Token 已登记的 Codex 主会话 ID（1~50 个）',
    );
    inputShape.sessionAction = z.enum(['add', 'remove']).optional().describe(
      '[sessions] add=追加/改角色（默认） / remove=解除关联（解绑后相同线索不自动回绑）',
    );
    inputShape.sessionRole = z.enum(['task', 'side', 'reference']).optional().describe(
      '[sessions] 关联角色：task=当前任务 / side=旁支（默认，不切换主任务）/ reference=参考',
    );
  }
  server.tool(
    'ki_event_edit',
    '编辑事件：description=改描述 / expectedEffect=改预期效果（修好之后应当看到什么） / analysis=上传结论与数据链路 / members=挂或解绑关联文档 / memberVisibility=改某篇成员文档的可见性 / references=增删参考文档 / stage=流转阶段'
      + (hasSessions ? ' / sessions=追加、解除或改角色关联 Codex 主会话' : '')
      + ' / plan=任务计划批量操作（baseRevision + ops，整批原子；不做冲突自动重试）。'
      + '一次只做一类（单值 action，字段不匹配即报错）；analysis 必须带 candidates。'
      + '注意：members 的 remove 只是解绑（文档仍可检索、不删除）；stage 到末位「已关闭」只改检索档位、**不搬文档**，文档去留在删除事件时按逐篇可见性判定。'
      + '已关闭的事件不能再增删文档（需先重新打开）。',
    inputShape,
    async (args) => {
      try {
        assertActionShape(args as EditArgs);
        const a = args as EditArgs;
        switch (a.action) {
          case 'description':
            return await handleDescription(a);
          case 'expectedEffect':
            return await handleExpectedEffect(a);
          case 'analysis':
            return await handleAnalysis(a);
          case 'members':
            return await handleMembers(a);
          case 'memberVisibility':
            return await handleMemberVisibility(a);
          case 'references':
            return await handleReferences(a);
          case 'stage':
            return await handleStage(a);
          case 'sessions':
            return await handleSessions(a, deps);
          case 'plan':
            return await handlePlan(a, deps);
          default:
            return badArgs(`未知 action：${String(a.action)}`);
        }
      } catch (err) {
        return toolError(err);
      }
    },
  );
}
