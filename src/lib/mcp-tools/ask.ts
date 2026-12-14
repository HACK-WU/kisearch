/**
 * ask.ts —— MCP 工具 `ki_ask`（REQ-20261113-001 · S-02）
 *
 * ═══ 它是什么 ═══
 * 让外部 AI 客户端**一次调用**拿到「ki 自己用知识库检索 + 合成」的答案与来源。
 * 每次调用都是**独立问答**：不建会话、不读历史、不落盘、不进 web 会话列表。
 * 若只要原始文档片段，应当用 `ki_search`（本工具的价值在"检索编排 + 合成"，不在"取片段"）。
 *
 * ═══ 准入顺序（顺序固定，见 S-02 §4a.3）═══
 * 入参 → scope 形态 → scope 存在性 → **隐私闸门** → 限流 → runAsk → 审计 → 释放 → 归一返回
 *
 * ═══ 三道安全约束 ═══
 * 1. **只读 Token 不可用**：本工具不在 `READ_ONLY_TOOL_NAMES`（fail-safe），
 *    且 `mcp-http` 侧用 `MODEL_CONSUMING_TOOL_NAMES` 给出专用错误码与文案。
 * 2. **隐私确认不可绕过**：内部检索会把知识库内容发给上游模型，与页面 `/api/chat/*`
 *    的 `DISCLOSURE_REQUIRED` 是同一件事，不得因为换了 MCP 通道就放行。
 * 3. **内层恒只读**：固定传 `READ_ONLY_CAPABILITIES`，与用户在对话配置里打开了
 *    哪些工具**无关**（否则一个"问答"工具会带写库副作用）。源码只读是
 *    `read_source=true` 的单次整体开关（默认关）：开启后四个 `fs_*` 一起装配，
 *    仍走同一只读沙箱，不与写工具混用。
 */

import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';

import { loadConfig } from '../config.js';
import { buildRulesBlock, loadRulesForScopes, maybeGcRules } from '../rules/index.js';
import { markToolsCalled, shouldReturnRules } from '../rules/return-policy.js';
import { buildRulesPayload, type RulesPayload } from './rules-payload.js';
import { executeScopeList } from '../../scope.js';
import { readViews } from '../scope-view.js';
import { listTokens, tokenLabel } from '../mcp-token.js';
import { resolveLlmStatus } from '../chat/llm-client.js';
import { runAsk } from '../chat/ask/ask-runner.js';
import { acquireAskSlot, releaseAskSlot } from '../chat/ask/ask-limiter.js';
import { ASK_LOG_EVENTS, askLog } from '../chat/ask/ask-log.js';
import { ASK_QUESTION_MAX_CHARS, type AskOrigin, type AskResult, type AskSourceCodeInfo } from '../chat/ask/ask-contract.js';
import { normalizeAskBackground } from '../chat/ask/ask-prompt.js';
import { resolveChatCodeRoots } from '../chat/code-tools.js';
import { readPromptConfig, resolveSharedResources, resolveSharedTargetDirs } from '../chat/prompt-config.js';
import { resolveAiResources } from '../ai-resources.js';
import type { ChatCodeRootsResult } from '../chat/code-tools-types.js';
import type { Capability } from '../auth/capabilities.js';
import { TOOL_TIMEOUT, ToolTimeoutError, withTimeout } from './util.js';

/**
 * 内层工具面的**能力上界**（S-01 §7「内层恒只读」）。
 *
 * `canUseTool` 只放行 `knowledge.read` 的工具 ⇒ 内层默认只剩 6 个只读检索工具；
 * `read_source=true` 时按整体追加 4 个源码只读工具（同样只读，仍受本上界约束）。
 * 这不是"调用方权限校验"，而是**给内层设上界**，因此不受 Token 能力集影响。
 */
const READ_ONLY_CAPABILITIES: ReadonlySet<Capability> = new Set<Capability>(['knowledge.read']);

/**
 * 构造来源标识（REQ-20261116-003 · S-01）。
 *
 * 只有本层同时握有 `principalKey` 与 Token 记录，所以 `origin` 在这里单点构造并下传；
 * `ask-runner` 保持纯执行器（不依赖 `mcp-token`）。
 *
 * 降级：`listTokens()` 读取失败 / 查不到记录时，仍给出 `{kind:'token', tokenId}` ——
 * 名称快照缺失只是少一个兜底展示名，不该阻断问答本身。
 */
function buildOrigin(principalKey: string): AskOrigin {
  if (principalKey === 'local') return { kind: 'local' };
  try {
    const rec = listTokens().find((t) => t.id === principalKey);
    return { kind: 'token', tokenId: principalKey, ...(rec ? { tokenLabel: tokenLabel(rec) } : {}) };
  } catch {
    return { kind: 'token', tokenId: principalKey };
  }
}

/** 对外失败形状：**展平** S-01 的嵌套 `error`（S-02 §4a.3 步骤 9） */
function failResult(
  code: string,
  message: string,
  retryable: boolean,
  extra?: Record<string, unknown>,
): { isError: true; content: Array<{ type: 'text'; text: string }> } {
  return {
    isError: true,
    content: [{
      type: 'text',
      text: JSON.stringify({ ok: false, code, message, retryable, ...(extra ?? {}) }, null, 2),
    }],
  };
}

/**
 * `read_source=true` 时的源码可用性（2026-12-10）。
 *
 * **整体判定**：四个 `fs_*` 要么全可用（roots > 0），要么全不可用。
 * 不可用时只返回提示，不阻断 KB 回答。
 */
export function buildAskSourceCodeInfo(codeRoots: ChatCodeRootsResult): AskSourceCodeInfo {
  if (codeRoots.roots.length > 0) {
    return {
      requested: true,
      available: true,
      roots: codeRoots.roots.map((root) => root.label),
    };
  }
  const raw = codeRoots.skipped[0]?.reason;
  const reason: AskSourceCodeInfo['reason'] = raw === 'unreadable' || raw === 'linked-unreadable'
    ? 'unreadable'
    : raw === 'view-error' || raw === 'view-empty'
      ? 'view-error'
      : raw === 'strict-skipped'
        ? 'strict-skipped'
        : 'unmapped';
  const message = reason === 'unreadable'
    ? '该知识库配置的源码目录不可读；本次只基于知识库作答。请检查目录是否存在、进程是否有读权限。'
    : reason === 'view-error'
      ? '该知识库的源码目录解析失败；本次只基于知识库作答。请在「AI 设置 → AI 资源 → 代码目录」检查配置。'
      : reason === 'strict-skipped'
        ? '该知识库的源码目录未通过当前授权 / 治理白名单；本次只基于知识库作答。'
        : '该知识库未配置可读的源码目录；本次只基于知识库作答。可在「AI 设置 → AI 资源 → 代码目录」为该库配置源码目录后重试。';
  return { requested: true, available: false, reason, message };
}

/** 成功形状：与其它工具一致（`content[0].text` 是 JSON 字符串） */
function okResult(
  result: AskResult,
  scope: string,
  rules?: RulesPayload,
  sourceCode?: AskSourceCodeInfo,
): { content: Array<{ type: 'text'; text: string }> } {
  const payload = {
    ok: true,
    scope,
    answer: result.answer,
    sources: result.sources,
    // 净化前的条数：调用方据此判断"来源是被截断了"还是"证据本来就只有这些"
    sourcesTotal: result.sourcesTotal,
    // 二期：下一次追问把它传回 context_id（不传则每次全新）
    contextId: result.contextId,
    expiresAt: result.expiresAt,
    resumed: result.resumed,
    rounds: result.rounds,
    elapsedMs: result.elapsedMs,
    truncated: result.truncated,
    ...(result.truncatedReason ? { truncatedReason: result.truncatedReason } : {}),
    ...(rules ? { rules } : {}),
    ...(result.degraded ? { degraded: result.degraded } : {}),
    // 只有显式 read_source=true 才出现；默认 false 时结果形状与旧版逐字段一致
    ...(sourceCode ? { sourceCode } : {}),
  };
  return { content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }] };
}

/**
 * 工具描述：外部 AI 决定"要不要用 / 怎么用"的唯一依据，四要素缺一不可
 * （是什么 / 何时用 / 怎么用 / 边界）。
 *
 * 2026-11-27 重写：原版只写"适合需要综合结论的问题"，没给出**场景分流**，外部 AI
 * 在"用户提问"时通常直接翻代码而不先问库，知识库里已有的结论用不上。现按
 * 「用户的问题 → ki_ask，你要做的任务 → ki_recall」明确分工，并把触发词写进描述
 * （为什么 / 怎么做 / 有没有做过…），因为客户端只拿这段文字判断，不会读 skill。
 */
const TOOL_DESCRIPTION = '用 ki 的知识库回答问题：多轮检索后合成答案与来源。'
  + '**用户提问时优先调用**（为什么 / 怎么做 / 是什么 / 有没有做过 / 上次怎么定）：先拿库里的既有结论与背景，再结合代码回答。'
  + '需要读该知识库映射的源码时把 `read_source` 设为 true（默认 false，把四个源码只读工具作为一个整体开启）；'
  + '只用于该知识库对应的源码——你当前工作区的项目源码请直接用你自己的文件工具读，不要通过本工具绕行。'
  + '分工：本工具面向「用户的问题」，`ki_recall` 面向「你要做的任务」（该读哪几篇文档）。'
  + '追问把上次返回的 `contextId` 作为 `context_id` 传回（10 分钟有效）；有前提用 `background` 传 2~3 句。'
  + '要原始片段（含整段日志 / 代码）用 `ki_search`。单次 5~30 秒，超 45 秒返回部分答案（truncated=true）。'
  + '默认不在返回里附带项目规则：若本会话还没拿到过该库规则，首次调用请把 `include_rules` 设为 true'
  + '（同一知识库静默超过 10 分钟后会自动返回一次）。';

/**
 * 注册 `ki_ask`。
 * @param principalKey 调用方键（`tokenId` / `'local'`），用于限流归属与审计
 * @param authScopes 调用方授权 scope 集（`null` = 本机不限权）；`read_source` 解析关联库根时用它剔除无权项
 */
export function registerAskTool(
  server: McpServer,
  principalKey = 'local',
  authScopes: readonly string[] | null = null,
): void {
  server.tool(
    'ki_ask',
    TOOL_DESCRIPTION,
    {
      scope: z.string().min(1).describe(
        '知识库名（必填）。必须是单个具体知识库，不接受视图名或逗号分隔多库；可用 ki_scope_list 查看',
      ),
      question: z.string().min(1).describe(
        '自然语言问题（建议一句话并带上必要限定条件）',
      ),
      background: z.string().optional().describe(
        '本次提问的简短背景（可选，≤2000 字符）：项目 / 版本 / 环境 / 约束 / 已试过的方案，2~3 句即可。'
        + '例："项目 kisearch 0.1.0，本机 macOS，启动 daemon 时报 worker not open，已试重启无效"。'
        + '只对本轮生效、不写入上下文（要跨轮沿用请每轮重传，或把前提写进首轮问题再用 context_id 续接）。'
        + '⚠️ 它是"前提"不是"材料"：整段日志 / 代码请改用 ki_search 取片段。',
      ),
      context_id: z.string().optional().describe(
        '续接上一次问答：传回它返回的 contextId。缺省（推荐）＝每次全新问答。'
        + '有效期 10 分钟（滑动：每次交互顺延）；过期/不存在/非本人会明确报错，不会静默新开。'
        + '⚠️ 只在真正追问时传 —— 无关问题传了会把两件事串成一轮对话。',
      ),
      include_rules: z.boolean().optional().default(false).describe(
        '是否在答案旁附带该库的项目规则文本（默认 false）。本会话首次调用 / 从未获取过规则时请设为 true；'
        + '同一知识库距上次调用超过 10 分钟时服务端会自动返回一次，无需手动开启',
      ),
      read_source: z.boolean().optional().default(false).describe(
        '是否允许本次问答读取该知识库映射的源码目录（默认 false）。'
        + '只有问题针对这个知识库对应的另一套代码库时才设为 true；'
        + '如果你要查的是自己当前工作区的项目源码，请直接用你自己的文件工具读，不要通过 ki_ask 绕行。'
        + '开启后四个源码只读工具（fs_read / fs_grep / fs_find / fs_ls）作为一个整体提供，不能只开其中一个。'
        + '该库未配置可读源码目录时会在 sourceCode 字段返回提示，不会报错；'
        + '若 sourceCode.available=false，请把 sourceCode.message 转述给用户。'
        + '每次调用独立：追问传 context_id 时也要重新传 read_source。',
      ),
    },
    async (args) => {
      const scope = args.scope.trim();
      const question = args.question.trim();

      // ① 入参：zod 的 min(1) 挡不住纯空白；长度上限防"把整段代码/日志当问题"（成本 + 延迟）
      if (question.length === 0) {
        return failResult('ASK_QUESTION_INVALID', '问题为空：请给出一个具体问题。', false);
      }
      if (question.length > ASK_QUESTION_MAX_CHARS) {
        return failResult(
          'ASK_QUESTION_INVALID',
          `问题过长（${question.length} 字符，上限 ${ASK_QUESTION_MAX_CHARS}）：请精简到一句话核心问题；`
          + '若要引用大段材料，请改用 ki_search 取片段后自行归纳（问答不负责"读长文"）。',
          false,
        );
      }

      // ①.5 背景（REQ-20261115-001）：可省略；空串 / 全空白等同未传，超上限 fail-loud
      const background = normalizeAskBackground(args.background);
      if (!background.ok) {
        return failResult(background.code, background.message, false);
      }

      // ② scope 形态：一期只支持单个具体知识库
      if (scope.includes(',')) {
        return failResult(
          'ASK_SCOPE_VIEW_UNSUPPORTED',
          'ki_ask 一期只支持单个知识库：请传一个具体的库名（用 ki_scope_list 查看），不要用逗号分隔多个库或视图名。',
          false,
        );
      }
      const config = loadConfig();
      try {
        const views = readViews(config);
        // 原型链防御：视图名表是普通对象，避免 `constructor` 之类被误判成视图
        if (Object.prototype.hasOwnProperty.call(views, scope)) {
          return failResult(
            'ASK_SCOPE_VIEW_UNSUPPORTED',
            `「${scope}」是视图（多库聚合），ki_ask 一期只支持单个知识库：请改传视图里某个具体库名。`,
            false,
          );
        }
      } catch {
        // 视图配置不可读不阻塞：继续按普通 scope 校验（存在性那步会兜住）
      }

      // ③ scope 存在性（KB 层或向量层任一存在即可）
      try {
        const list = await withTimeout(executeScopeList(), TOOL_TIMEOUT.READ, 'ki_ask.scope-check');
        const hit = list.scopes.find((entry) => entry.scope === scope);
        if (!hit || (!hit.kb && !hit.vector)) {
          return failResult(
            'ASK_SCOPE_NOT_FOUND',
            `知识库「${scope}」不存在（KB 与向量层都没有）：请用 ki_scope_list 确认库名后再试。`,
            false,
          );
        }
      } catch (err) {
        return failResult('ASK_INTERNAL', `知识库校验失败：${(err as Error).message}`, true);
      }

      // ④ 隐私闸门（合规，不可省）：内部检索会把知识库内容外发给上游模型
      //    ⚠️ `enabled === false` 交给 runAsk 判，避免两处重复实现同一判定
      const status = resolveLlmStatus(config, config._configPath ?? '');
      if (status.ackRequired) {
        return failResult(
          'ASK_DISCLOSURE_REQUIRED',
          '知识库内容外发未确认：问答会把知识库片段发送给上游模型。'
          + '请先在 ki 的「AI 对话」配置里完成隐私确认（写入 llm.kbDisclosureAck），或由管理员在 config.yaml 中设置。',
          false,
        );
      }

      // ⑤ 限流准入（频率 + 全局并发）
      const slot = acquireAskSlot(principalKey, scope);
      if (!slot.ok) {
        const code = slot.code;
        askLog(ASK_LOG_EVENTS.THROTTLED, {
          scope,
          principalKey,
          questionChars: question.length,
          backgroundChars: background.value.length,
          readSource: args.read_source === true,
          code,
          retryable: true,
        });
        return failResult(
          code,
          code === 'ASK_BUSY'
            ? '当前问答并发已达上限（全局 2 个在途）：请稍后重试。'
            : `调用过于频繁：每个知识库 60 秒内最多 10 次问答，请 ${slot.retryAfterSec} 秒后重试。`,
          true,
          { retryAfterSec: slot.retryAfterSec },
        );
      }

      // ⑥⑦⑧ 执行 → 审计 → 释放（释放必须在 finally）
      // 源码可用性提示要在失败路径也能透出，故声明在 try 外
      let sourceCode: AskSourceCodeInfo | undefined;
      let codeRoots: ChatCodeRootsResult | undefined;
      let allowCodeTools = false;
      try {
        const contextIdArg = typeof args.context_id === 'string' ? args.context_id.trim() : '';
        /*
         * S-02：ki_ask 只接受单个物理 scope，规则按该库加载。
         * 规则读取失败不阻塞问答；ki_ask 不是只读 Token 可调工具，故可直接触发 GC。
         */
        let rulesBlock = '';
        try {
          rulesBlock = buildRulesBlock(loadRulesForScopes(config, [scope]));
          maybeGcRules(config, [scope]);
        } catch {
          rulesBlock = '';
        }
        /*
         * 源码只读（2026-12-10）：read_source 是**单次整体开关**。
         * 只有显式 true 才解析该库可读根；四个 fs_* 要么全装、要么全不装。
         * 解析失败不阻断问答 —— 返回不可用提示，KB 照常回答。
         */
        if (args.read_source === true) {
          try {
            const promptConfig = readPromptConfig(config).config;
            // 代码目录是**共用配置**（`shared.targetDirs`，2026-12-14 从 analysis 迁出）
            codeRoots = resolveChatCodeRoots(
              scope,
              config,
              resolveSharedTargetDirs(promptConfig),
              authScopes,
              resolveSharedResources(promptConfig),
            );
            allowCodeTools = codeRoots.roots.length > 0;
            sourceCode = buildAskSourceCodeInfo(codeRoots);
          } catch (err) {
            process.stderr.write(`[ki_ask] 解析源码根失败：${(err as Error).message}\n`);
            sourceCode = {
              requested: true,
              available: false,
              reason: 'view-error',
              message: '该知识库的源码目录解析失败；本次只基于知识库作答。请在「AI 设置 → AI 资源 → 代码目录」检查配置。',
            };
          }
        }
        // 关联知识库块（2026-12-14）：「AI 资源」共用配置对 ki_ask 同样生效。
        // 在这里（而非 runAsk 内部）渲染，因为只有工具层握有 authScopes，无权库会被剔除而不外泄。
        // 代码根说明（R2/R4）：ki_ask 只在 read_source=true 且真解析到根时注入
        const fsExposed = args.read_source === true && (codeRoots?.roots.length ?? 0) > 0;
        const aiResources = await resolveAiResources({
          config,
          scope,
          authScopes,
          includeCodeRoots: fsExposed,
        });
        const scopeLinksBlock = aiResources.scopeLinksBlock;
        const codeRootsBlock = fsExposed ? aiResources.codeRootsBlock : '';
        const result = await withTimeout(
          runAsk({
            scope,
            question,
            ...(background.value.length > 0 ? { background: background.value } : {}),
            ...(rulesBlock ? { rulesBlock } : {}),
            ...(contextIdArg.length > 0 ? { contextId: contextIdArg } : {}),
            // 源码只读：工具层解析好的根 / 整体开关（缺省 = 不装配）
            ...(codeRoots ? { codeRoots } : {}),
            ...(allowCodeTools ? { allowCodeTools: true } : {}),
            // 关联知识库：共用配置（缺省 = 不注入）
            ...(scopeLinksBlock ? { scopeLinksBlock } : {}),
            ...(codeRootsBlock ? { codeRootsBlock } : {}),
            // 归属校验用：不同 Token 不能续接同一个 contextId（S-03 §4.3）
            principalKey,
            // 来源标识（REQ-20261116-003）：页面左栏按它分组，落盘留痕
            origin: buildOrigin(principalKey),
            capabilities: READ_ONLY_CAPABILITIES,
          }),
          TOOL_TIMEOUT.ASK,
          'ki_ask',
        );
        askLog(result.ok ? ASK_LOG_EVENTS.DONE : ASK_LOG_EVENTS.ERROR, {
          scope,
          principalKey,
          rounds: result.rounds,
          elapsedMs: result.elapsedMs,
          truncated: result.truncated,
          readSource: args.read_source === true,
          sourceRoots: codeRoots?.roots.length ?? 0,
          ...(result.truncatedReason ? { truncatedReason: result.truncatedReason } : {}),
          questionChars: question.length,
          backgroundChars: background.value.length,
          ...(result.usage?.promptTokens !== undefined ? { promptTokens: result.usage.promptTokens } : {}),
          ...(result.usage?.completionTokens !== undefined ? { completionTokens: result.usage.completionTokens } : {}),
          ...(result.error ? { code: result.error.code, retryable: result.error.retryable } : {}),
        });

        if (!result.ok) {
          const err = result.error ?? { code: 'ASK_INTERNAL', message: '问答失败（无错误详情）', retryable: true };
          return failResult(err.code, err.message, err.retryable, sourceCode ? { sourceCode } : undefined);
        }
        /*
         * S-02 / 2026-11-30：规则默认不返回；显式 include_rules 或静默 >10 分钟时补一次。
         * 判定先于计时刷新；只有成功问答才刷新（失败不压补发窗口）。
         */
        const include = shouldReturnRules([scope], args.include_rules === true);
        markToolsCalled([scope]);
        const rules = include ? buildRulesPayload(config, [scope]) : undefined;
        return okResult(result, scope, rules, sourceCode);
      } catch (err) {
        const timedOut = err instanceof ToolTimeoutError;
        const code = timedOut ? 'ASK_TIMEOUT' : 'ASK_INTERNAL';
        askLog(ASK_LOG_EVENTS.ERROR, {
          scope,
          principalKey,
          questionChars: question.length,
          backgroundChars: background.value.length,
          readSource: args.read_source === true,
          sourceRoots: codeRoots?.roots.length ?? 0,
          code,
          retryable: true,
        });
        return failResult(
          code,
          timedOut
            ? `问答超过 ${Math.round(TOOL_TIMEOUT.ASK / 1000)} 秒仍未返回：建议缩小问题范围后重试。`
            : `问答内部错误：${(err as Error).message}`,
          true,
          sourceCode ? { sourceCode } : undefined,
        );
      } finally {
        releaseAskSlot();
      }
    },
  );
}
