/**
 * Chat MCP 工具注册表（批次 2 · REQ-20260930-001）
 *
 * 定位：把本服务真实注册的 14 个 MCP 工具**进程内**暴露给 AI 对话模型，
 * 并追加 4 个对话侧源码只读工具（`fs_*`，仅页面对话可见，不注册 `/mcp`）。
 *   · `def`：OpenAI function-calling 格式的工具定义（**剥离 scope 参数**，N23/§5.1：
 *     scope 由 daemon 从会话注入，模型不可指定；schema 不暴露 + 解析白名单双重保证）
 *   · `run`：进程内直调底层 `executeXxx`（与 MCP 工具同一批函数，S07 已否决 MCP 自连接）
 *   · 只读与写/删一律经 `OperationCoordinator`（scope 维度）排队 —— 与 `chat-kb-search`
 *     先例同款：生成期间的 zvec / local KB 读写必须与同 scope 写操作互斥；
 *     无 scope 参数的枚举工具（ki_scope_list）直接执行
 *     （与 MCP HTTP 层"只读不排队"口径一致）。
 *
 * ★ 与 `src/lib/mcp-tools/*` 的关系：参数语义、默认值、超时档位（READ/WRITE/BULK）
 *   均按各 registerXxxTool 的 zod schema 逐一对齐（改 MCP 工具参数时须同步此处）；
 *   但**暴露面刻意收窄**（如 ki_search 的 limit 上限压到 CHAT_BUDGET.maxHitsPerCall，
 *   不暴露 threshold / tags / timeout / include_original —— 模型无需调参，暴露即增加失控面）。
 *
 * ═══ 本批边界 ═══
 *   · 工具开关由 `PromptConfig.tools` 过滤（tool-loop 调 `enabledChatToolEntries`）；
 *   · 默认只读 6 个开启，写 6 / 删 2 需用户在配置层显式开启（2026-10-08 拍板）；
 *   · 写/删工具执行层**不再逐次确认** —— 配置层显式开启即授权（拍板 D6）；
 *   · `ki_search` 的结果由 tool-loop 投影为 `SourceRef[]`（`producesSources`，R7 不退化）。
 *
 * @see .plans/2026-10-08-chat-mcp-tools-batch2/plan.md（决策 D1~D6）
 */

import { CHAT_BUDGET, type ChatToolArgsDisplay, type RetrievalMode } from './chat-contract.js';
import type { ToolDef } from './llm-client.js';
import { getSharedOperationCoordinator } from '../operation-coordinator.js';
import { runWithConfigSnapshot, loadConfig } from '../config.js';
import { withTimeout, TOOL_TIMEOUT } from '../mcp-tools/util.js';
import { executeSearch } from '../../search.js';
import { queryGroupByScope, VIEW_TOTAL_TIMEOUT } from '../group-list-view.js';
import { PAGE_MIN_CHARS, PAGE_MAX_CHARS } from '../../get-module-info.js';
import { getModuleInfoByScope } from '../get-module-info-view.js';
import { tagListByScope } from '../tag-list-view.js';
import { isViewRequest, resolveScopeTargets } from '../scope-view.js';
import {
  resolveChatWriteTarget,
  writeTargetRejection,
  withWriteTarget,
  type ChatWriteTarget,
} from './write-target.js';
import { hasDraft } from '../relation-edit-draft.js';
import { executeScopeList } from '../../scope.js';
import { pageScopes, projectViews, type ScopeSortKey, type ScopeWindowDays, type ViewsMode } from '../scope-list-page.js';
import { executeGroupCreate } from '../group-create.js';
import { executeGroupDelete } from '../group-delete.js';
import { executeMemoryTool, type MemoryToolArgs } from '../mcp-tools/memory.js';
import { executeStore } from '../../store.js';
import { executeBulkStore } from '../../bulk-store.js';
import { executeSyncRelation, executeBulkSyncRelation } from '../../sync-relation.js';
import { executeEditRelation } from '../../edit-relation.js';
import { executeDeleteRelation } from '../../delete-relation.js';
// 取图（REQ-20261123-008 B2）：返回 { kind:'images' } 判别形状，由 tool-loop 分流
import { executeGetImage, MAX_IMAGES_PER_CALL } from '../asset-image.js';
// 源码只读（REQ-20261127-001）：条目静态定义、根在运行时由 tool-loop 注入
import { createChatCodeToolEntries, isCodeTool } from './code-tools.js';
import type { ChatToolRunContext } from './code-tools-types.js';

/** 模型给的原始参数（JSON 解析 + 白名单取键 + 钳制后的结果） */
export type ChatToolArgs = Record<string, unknown>;

/** tool_start 事件的展示摘要：检索类给 query/mode，其余给结构化 args */
export interface ChatToolDescribe {
  query?: string;
  mode?: RetrievalMode;
  /**
   * 结构化入参摘要（**不是**模型给的原始 `call.arguments`）：
   * · 大字段（`module_info` / `edits` / `text` / `items`）一律不进摘要 —— 体积与隐私；
   * · 字符串值截断 ≤60 字符，number / boolean 原样保留。
   *
   * 2026-11-11：原为 `k=v` 拼接串，前端只能当纯文本横排展示（与 `ki_search` 的 JSON 形态不一致）；
   * 改为对象后所有工具入参统一走 JSON 渲染，且能原样落盘（生成中与刷新后形态一致）。
   */
  args?: ChatToolArgsDisplay;
}

export interface ChatMcpToolEntry {
  readonly name: string;
  /**
   * 暴露给模型的工具定义。
   * `scope` 只允许出现在**只读**工具上（2026-11-25 起支持模型自选范围）；
   * 写入类工具的 `scope` 必须缺省——写入永远作用于会话/事件所在库。
   */
  readonly def: ToolDef;
  /**
   * 「AI 查找 / 预取内核」（`recall/run-recall.ts`）使用的同义定义变体。
   *
   * 为什么同条 entry 里放两份：查找面**刻意只暴露更窄的参数**（无分页 / 批量 / 子树），
   * 描述也面向多轮试探；若两份 schema 分居两个文件，描述与参数会静默漂移
   * （事件 #141 实证 `ki_search` 描述已两样）。同处声明后，改一面时另一面就在眼前，
   * `run-recall.ts` 不再自己声明 schema。
   */
  readonly recallDef?: ToolDef;
  /** 只读（决定前端时间线措辞；排队上一律入队，见文件头） */
  readonly readOnly: boolean;
  /** 结果是 SearchResult → tool-loop 据此投影 sources（仅 ki_search） */
  readonly producesSources?: boolean;
  /** 解析模型 arguments JSON（白名单 + 钳制 + 必填校验）；失败抛 Error（不静默） */
  parse(raw: string): ChatToolArgs;
  /** 进程内执行（scope 由 daemon 注入；含排队 + 配置快照 + 超时） */
  run(scope: string, args: ChatToolArgs, ctx?: ChatToolRunContext): Promise<unknown>;
  /** 从解析后参数提取展示摘要（大字段如 module_info / edits 不进摘要） */
  describe(args: ChatToolArgs): ChatToolDescribe;
}

// ─── 参数解析（白名单 + 宽松钳制，与 kb-search-tool 的既有哲学一致）──────────

interface ArgSpec {
  key: string;
  type: 'string' | 'int' | 'boolean' | 'enum' | 'stringArray' | 'objectArray';
  required?: boolean;
  /** 缺省时的默认值（与 MCP zod schema 的 default 对齐） */
  default?: unknown;
  min?: number;
  max?: number;
  /** enum：合法值 */
  values?: readonly string[];
  /** stringArray：条数上限 */
  maxItems?: number;
  /** objectArray：条目保留键 / 必填键 */
  itemKeys?: readonly string[];
  itemRequired?: readonly string[];
}

function asInt(v: unknown, spec: ArgSpec): number | undefined {
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN;
  if (!Number.isFinite(n)) return undefined;
  let i = Math.floor(n);
  if (spec.min !== undefined) i = Math.max(i, spec.min);
  if (spec.max !== undefined) i = Math.min(i, spec.max);
  return i;
}

/**
 * 解析模型 arguments JSON 字符串。
 *
 * · 非法 JSON / 非对象 / 缺必填 → 抛 Error（tool-loop 转 tool_end.error，模型可见并自行修正）
 * · 类型不符 → 尽量钳制（数字串→int、'true'→true）；钳不动时用默认值或忽略（不报错：
 *   报错会让模型陷入"参数错了→改参数→再试"循环，N19 要求收敛）
 * · 越界参数（如模型幻觉出的 `scope`）→ **静默丢弃**（白名单取键，N23 双重保证之一）
 */
export function parseToolArgs(raw: string, toolName: string, specs: readonly ArgSpec[]): ChatToolArgs {
  if (typeof raw !== 'string' || raw.trim().length === 0) {
    throw new Error(`${toolName} 参数为空：期望 JSON 对象`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(`${toolName} 参数不是合法 JSON：${(err as Error).message}`);
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`${toolName} 参数应为 JSON 对象`);
  }
  const obj = parsed as Record<string, unknown>;
  const out: ChatToolArgs = {};

  for (const spec of specs) {
    const has = Object.prototype.hasOwnProperty.call(obj, spec.key) && obj[spec.key] !== undefined && obj[spec.key] !== null;
    const v = has ? obj[spec.key] : spec.default;

    if (v === undefined) {
      if (spec.required) throw new Error(`${toolName} 缺少必填参数 ${spec.key}`);
      continue;
    }

    switch (spec.type) {
      case 'string': {
        const s = typeof v === 'string' ? v : typeof v === 'number' || typeof v === 'boolean' ? String(v) : undefined;
        if (s === undefined) {
          if (spec.required) throw new Error(`${toolName} 参数 ${spec.key} 应为字符串`);
          continue;
        }
        if (spec.required && s.trim().length === 0) throw new Error(`${toolName} 参数 ${spec.key} 不能为空`);
        out[spec.key] = s;
        break;
      }
      case 'int': {
        const n = asInt(v, spec);
        if (n === undefined) {
          if (spec.required) throw new Error(`${toolName} 参数 ${spec.key} 应为整数`);
          continue;
        }
        out[spec.key] = n;
        break;
      }
      case 'boolean': {
        const b = typeof v === 'boolean' ? v : v === 'true' ? true : v === 'false' ? false : undefined;
        if (b === undefined) continue;
        out[spec.key] = b;
        break;
      }
      case 'enum': {
        const s = typeof v === 'string' ? v : undefined;
        if (s !== undefined && spec.values?.includes(s)) {
          out[spec.key] = s;
        } else if (spec.default !== undefined) {
          // 非法枚举值 → 回落默认（与 kb-search-tool 旧哲学一致：不报错，模型无需懂合法值）
          out[spec.key] = spec.default;
        } else if (spec.required) {
          // ★ 必填枚举且无默认（如 ki_edit_relation.action）：非法值不得静默丢键 ——
          //   否则 undefined 直达底层 execute，行为不可预期。抛错让模型自我修正。
          throw new Error(`${toolName} 参数 ${spec.key} 应为以下值之一：${spec.values?.join(' | ')}`);
        }
        break;
      }
      case 'stringArray': {
        const arr = Array.isArray(v) ? v : typeof v === 'string' ? [v] : undefined;
        if (arr === undefined) {
          if (spec.required) throw new Error(`${toolName} 参数 ${spec.key} 应为字符串数组`);
          continue;
        }
        const strs = arr.map((x) => (typeof x === 'string' ? x : String(x))).filter((s) => s.trim().length > 0);
        if (strs.length === 0) {
          if (spec.required) throw new Error(`${toolName} 参数 ${spec.key} 至少包含一个名称`);
          continue;
        }
        if (spec.maxItems !== undefined && strs.length > spec.maxItems) {
          throw new Error(`${toolName} 参数 ${spec.key} 最多 ${spec.maxItems} 条（收到 ${strs.length}）`);
        }
        out[spec.key] = strs;
        break;
      }
      case 'objectArray': {
        const arr = Array.isArray(v) ? v : undefined;
        if (arr === undefined) {
          if (spec.required) throw new Error(`${toolName} 参数 ${spec.key} 应为数组`);
          continue;
        }
        if (spec.maxItems !== undefined && arr.length > spec.maxItems) {
          throw new Error(`${toolName} 参数 ${spec.key} 最多 ${spec.maxItems} 条（收到 ${arr.length}）`);
        }
        const items: Record<string, unknown>[] = [];
        for (const item of arr) {
          if (item === null || typeof item !== 'object' || Array.isArray(item)) {
            throw new Error(`${toolName} 参数 ${spec.key} 的条目应为对象`);
          }
          const src = item as Record<string, unknown>;
          const keep: Record<string, unknown> = {};
          for (const k of spec.itemKeys ?? []) {
            if (src[k] !== undefined && src[k] !== null) keep[k] = src[k];
          }
          for (const k of spec.itemRequired ?? []) {
            const val = keep[k];
            if (val === undefined || (typeof val === 'string' && val.trim().length === 0)) {
              throw new Error(`${toolName} 参数 ${spec.key} 条目缺少 ${k}`);
            }
          }
          items.push(keep);
        }
        if (items.length === 0) {
          if (spec.required) throw new Error(`${toolName} 参数 ${spec.key} 至少包含一条`);
          continue;
        }
        out[spec.key] = items;
        break;
      }
    }
  }
  return out;
}

// ─── 执行底座：排队 + 配置快照 + 超时（对齐 kb-search-tool / MCP 双口径）──────

/**
 * 带 scope 的工具执行：入 OperationCoordinator（scope 维度）。
 * 配置快照语义与 runKbSearch 一致（队列出队后用入队时的配置，不用磁盘最新）。
 *
 * ★ 2026-12-02（REQ-20261201-002）：`scope` 支持数组。
 *   模型自选 scope 后可一次涉及多个物理库（视图展开 / 逗号多值），互斥判定必须覆盖
 *   **全部**生效库 —— 只锁首个库会与其它写操作并行，读到半截。
 *
 *   `params.scope` 仍写**逗号串**：它只用于日志与过程面板的可读展示（`OperationRequest.params`
 *   是 `Record<string, unknown>`，但那几处按字符串渲染）。真正的互斥与用量记账靠第三参
 *   `scopes` 数组（`OperationCoordinator.submit` 已支持 `string | string[]`）。
 */
async function submitScoped<T>(
  toolName: string,
  scope: string | readonly string[],
  fn: () => Promise<T>,
): Promise<T> {
  const scopes = Array.isArray(scope) ? [...scope] : [scope as string];
  const config = loadConfig();
  const outcome = await getSharedOperationCoordinator().submit(
    { operation: `chat-mcp-${toolName}`, params: { scope: scopes.join(',') } },
    () => runWithConfigSnapshot(config, fn),
    scopes,
  );
  return outcome.result as T;
}

/** 无 scope 参数的枚举工具：直接执行（不排队，与 MCP HTTP 层只读口径一致） */
async function runDirect<T>(fn: () => Promise<T>): Promise<T> {
  return fn();
}

// ─── 模型自选 scope（2026-12-02 · REQ-20261201-002）──────────────────

/**
 * 只读工具共用的 `scope` 参数描述（5 个工具同文，避免措辞漂移）。
 *
 * 措辞依据：实测（`review/p1-verification.md`）模型能读懂"缺省用默认、传错会报错"，
 * 且**不需要**知道内部解析细节；多说反而增加误解（如以为可以传通配符）。
 */
const SCOPE_PARAM_DESC =
  '库名或视图名（多个用逗号）。缺省查本会话默认范围。'
  + '不确定有哪些可用时先调 ki_scope_list。传不存在 / 无权的会直接报错，不会回落。';

/** `scope` 参数规格（5 个只读工具共用） */
const SCOPE_ARG_SPEC = { key: 'scope', type: 'string' } as const;

/**
 * 解析模型传入的 `scope` 为实际要查的物理库。
 *
 * · 未传 → 默认范围（会话 scope），`display` 也用它；
 * · 传了但**没有注入 resolver** → 明确报"不允许改变检索范围"（不在旧调用上偷偷放开）；
 * · 传了且 resolver 通过 → 用解析结果（视图已展开）。
 *
 * ★ 失败**不回落默认**：回落会造成"以为查 A、实际查 B"的静默错位，
 *   宁可让模型看到可行动错误后自行修正（与 `ki_recall` 同口径）。
 */
function resolveToolScopes(
  defaultScope: string,
  raw: unknown,
  resolver: ChatToolRunContext['scopeResolver'],
): { ok: true; physical: string[]; display: string[] } | { ok: false; error: string } {
  // 字符串（可逗号多值）或数组 → 统一成名字列表
  const asked = ((): string[] => {
    if (typeof raw === 'string') return raw.split(',').map((s) => s.trim()).filter(Boolean);
    if (Array.isArray(raw)) {
      return raw.filter((s): s is string => typeof s === 'string').flatMap((v) => v.split(',').map((s) => s.trim()).filter(Boolean));
    }
    return [];
  })();

  if (asked.length === 0) return { ok: true, physical: [defaultScope], display: [defaultScope] };

  if (!resolver) {
    return {
      ok: false,
      error: `本次不允许改变检索范围；默认范围：${defaultScope}`,
    };
  }
  const r = resolver.resolveScope(asked);
  if ('error' in r) return { ok: false, error: r.error };
  if (r.physical.length === 0) {
    return { ok: false, error: `这些 scope 都不可用；默认范围：${defaultScope}` };
  }
  return { ok: true, physical: r.physical, display: r.display };
}

/**
 * 单库工具（`ki_get_module_info` / `ki_get_image`）的"逐个试，命中即止"。
 *
 * 为什么不是"一次查多库"：这两个工具是**定位一篇**语义（按 group + relation 读全文/取图），
 * 多库并查会返回多份同名文档，模型无法判断该用哪份。所以按顺序试、首个成功即止
 * （与 `analysis-runner.ts` 的 `tryEachScope` 同口径）。
 */
async function tryEachPhysical<T>(
  physical: readonly string[],
  fn: (scope: string) => Promise<{ ok: boolean; value?: T; error?: string }>,
): Promise<{ ok: true; scope: string; value: T } | { ok: false; error: string }> {
  let lastError = '';
  for (const s of physical.slice(0, MAX_SCOPE_ATTEMPTS)) {
    const r = await fn(s);
    if (r.ok) return { ok: true, scope: s, value: r.value as T };
    lastError = r.error ?? lastError;
  }
  return { ok: false, error: lastError || `未在 ${physical.join('、')} 中找到` };
}

/** 单次工具调用最多试几个物理库（视图可能展开出多个；防一次调用打满 IO） */
const MAX_SCOPE_ATTEMPTS = 5;

/**
 * `ki_get_module_info` 的非成功分支 → 可行动错误文案（多库逐个试时只需字符串）。
 *
 * 与单库分支返回的结构化体不同：多库场景下"哪一类失败"对模型意义不大
 * （它只关心"这个库里没有，换下一个"），故收敛成一句话，避免把原始结构塞进重试循环。
 */
function describeModuleInfoFailure(outcome: {
  kind: string;
  view?: string;
  member?: string;
  members?: readonly string[];
  candidates?: unknown;
  searched?: readonly string[];
  failures?: readonly unknown[];
}): string {
  switch (outcome.kind) {
    case 'view-empty':
      return `视图 ${outcome.view ?? ''} 没有可用的成员库`;
    case 'bad-member':
      return `member "${outcome.member ?? ''}" 不是视图 ${outcome.view ?? ''} 的成员`;
    case 'batch-needs-member':
      return '视图模式下批量查询必须指定 member（同一 Group 下逐库调用，或先指定来源库）';
    case 'ambiguous':
      return `该文档在视图 ${outcome.view ?? ''} 的多个知识库中同时存在，请用 member 指定来源库`;
    case 'not-found':
      return `在视图 ${outcome.view ?? ''} 的 ${outcome.searched?.length ?? 0} 个成员库中均未找到该文档`;
    default:
      return '未找到该文档';
  }
}

/**
 * 写工具入口：先把「视图 → 真实知识库」解析掉，再排队执行。
 *
 * ═══ 为什么必须在这里解析（不能交给底层）═══
 * 会话 scope 由 daemon 注入，用户可以把顶栏切到**视图**；而写锁内的
 * `assertNotScopeView` 会直接抛 `VIEW_NOT_WRITABLE`（`scope-policy.ts:306`）。
 * 模型又拿不到 `scope` 参数（N23 结构性剥离），旧代码在视图会话里必然失败，
 * 且错误文案是给 CLI 的（`ki sync-relation --scope <库>`），对话模型无从执行。
 *
 * ═══ 语义（详见 `write-target.ts`）═══
 * · 非视图：`scope` 原样透传，行为与改造前**逐字节一致**（含排队 key）；
 * · 视图 + member：校验成员后落到该库，结果补 `view` / `member` 回显；
 * · 视图 + 单成员：自动采用（无歧义）；
 * · 视图 + 多成员 + 未指定：返回候选清单（含只读标记），不猜、不静默选一个。
 *
 * ★ 排队 key 用**解析后的真实库**：视图会话的两次写入若落到不同成员库，
 *   本就不该互相串行；用视图名会让它们错误地排队同一把锁，
 *   而各成员库自身的并发正确性由 `withScopeWriteLock` 保证。
 *
 * @param probeDraft 仅 `ki_edit_relation` 的 view/finish/cancel 用：按草稿文件
 *   反查真实库，避免模型忘记在后续轮次重复 `member`。
 * @param ctx 运行期上下文：`authScopes` 用于校验 `member` 是否被授权
 *   （会话 scope 是视图时，模型能指定成员库 —— 不校验就是一条写入越权通道）。
 */
async function submitWriteTool<T>(
  toolName: string,
  scope: string,
  member: string | undefined,
  fn: (target: string) => Promise<T>,
  probeDraft?: (member: string) => boolean,
  ctx?: ChatToolRunContext,
): Promise<T | Record<string, unknown>> {
  const target: ChatWriteTarget = resolveChatWriteTarget(
    scope,
    member,
    {
      ...(probeDraft ? { probeDraft } : {}),
      ...(ctx?.authScopes !== undefined ? { authScopes: ctx.authScopes } : {}),
    },
  );
  if (target.kind !== 'single') {
    // 不排队：没有真实库可写，排队只会白等一把锁
    return writeTargetRejection(target);
  }
  const result = await submitScoped(toolName, target.scope, () => fn(target.scope));
  return withWriteTarget(result, target);
}

// ─── 展示摘要（大字段不进摘要）────────────────────────────────────────

/**
 * 不进展示摘要的大字段（体积 + 隐私双约束）：
 * 这几个键装的可能是整篇正文（`module_info`）或整批条目（`edits` / `items`），
 * 一旦进摘要就会随会话文件成倍放大，且把知识库正文写进聊天记录。
 *
 * ★ 落盘侧不另有一份排除表 —— 它原样存储 `describe()` 的产物，因此天然继承本表；
 *   要加排除键只改这里，`chat-routes` 不必跟着改。
 */
const EXCLUDED_ARG_KEYS: ReadonlySet<string> = new Set(['module_info', 'edits', 'text', 'items']);

/** 入参 → 展示用扁平对象：过滤空值，字符串截断 ≤60，number/boolean 原样 */
function summarizeArgs(entries: Array<[string, unknown]>): ChatToolArgsDisplay {
  const out: ChatToolArgsDisplay = {};
  for (const [k, v] of entries) {
    if (v === undefined || v === null || v === '') continue;
    out[k] = typeof v === 'number' || typeof v === 'boolean' ? v : shorten(String(v));
  }
  return out;
}

function shorten(s: string, max = 60): string {
  return s.length > max ? `${s.slice(0, max)}…` : s;
}

// ─── 预算补全（REQ-20261015-001）──────────────────────────────────────

/**
 * 仅 `ki_search` 且**未显式传 limit** 时补运行时配置的默认值；其余工具与显式传值原样透传。
 *
 * ★ 必须在**执行必经点**调用（`tool-loop.ts` 的 `entry.parse()` 之后）：
 *   执行路径走 `getChatTool(call.name)`（注册表原始 entry），而 `runtime.toolEntries`
 *   只用于 `toolDefs`（喂 schema）—— 包装 `run` 不会被调用 ⇒ 配置**静默失效**
 *   （challenger 意见 1 的根因，见 design/S01 §3.3）。
 */
export function applyBudgetDefault(name: string, args: ChatToolArgs, hitsDefault: number): ChatToolArgs {
  if (name !== 'ki_search' || args.limit !== undefined) return args;
  return { ...args, limit: hitsDefault };
}

/**
 * 读窗口补全（长文档分页）：`ki_get_module_info` 未显式传 `max_chars` 时，
 * 按本轮「工具返回预算」推导一个分段窗口。
 *
 * ★ 与 `applyBudgetDefault` 同一条铁律：必须在 `tool-loop.ts` 的**执行必经点**
 *   （`entry.parse()` 之后）调用 —— 执行走 `getChatTool()` 的原始 entry，
 *   包装 `enabledChatToolEntries` 返回值里的 `run` 永远不会被调用（配置会静默失效）。
 *
 * 为什么只取预算的 75%：工具结果是 `JSON.stringify(value, null, 2)`，正文里的换行会被
 * 转义成 `\n`（每行 +1 字符），再加固定包装与缩进通常 +2%~5%。留 25% 余量后，
 * 即使整篇都是短行也不会溢出 —— 从而彻底避开序列化层的「按码点硬切」（那会把 JSON 切坏）。
 */
export function applyReadWindowDefault(name: string, args: ChatToolArgs, responseChars: number): ChatToolArgs {
  if (name !== 'ki_get_module_info' || args.max_chars !== undefined) return args;
  return { ...args, max_chars: Math.max(PAGE_MIN_CHARS, Math.floor(responseChars * 0.75)) };
}

// ─── 18 个工具注册（14 ki + 4 fs）─────────────────────────────────────

/** 工具入口工厂（specs → parse/describe 的公共装配） */
function makeEntry(config: {
  name: string;
  def: ToolDef;
  recallDef?: ToolDef;
  readOnly: boolean;
  producesSources?: boolean;
  specs: readonly ArgSpec[];
  /** 覆盖默认展示摘要（默认：小字段收成扁平对象；module_info/edits/text/items 等大字段排除） */
  describe?: (args: ChatToolArgs) => ChatToolDescribe;
  run: (scope: string, args: ChatToolArgs, ctx?: ChatToolRunContext) => Promise<unknown>;
}): ChatMcpToolEntry {
  const defaultDescribe = (args: ChatToolArgs): ChatToolDescribe => {
    const keys = config.specs
      .map((s) => s.key)
      .filter((k) => !EXCLUDED_ARG_KEYS.has(k) && args[k] !== undefined);
    const summarized = summarizeArgs(keys.map((k) => [k, args[k]]));
    // 空对象不下发：`tool_start` 无 `args` 字段 → 前端入参区不渲染（旧行为不变）
    return Object.keys(summarized).length > 0 ? { args: summarized } : {};
  };
  return {
    name: config.name,
    def: config.def,
    ...(config.recallDef ? { recallDef: config.recallDef } : {}),
    readOnly: config.readOnly,
    ...(config.producesSources ? { producesSources: config.producesSources } : {}),
    parse: (raw: string) => parseToolArgs(raw, config.name, config.specs),
    run: config.run,
    describe: config.describe ?? defaultDescribe,
  };
}

/**
 * `ki_search` 的工具描述。
 *
 * ★ 2026-12-02（REQ-20261201-002）：首句从"scope 由系统注入，不可指定"改为
 *   "默认查本会话的库；确有需要时可传 scope 换库或视图"。
 *   为什么必须改：旧文案**明确禁止**模型传 scope，是新能力最大的拦路虎 ——
 *   实测（`review/p1-verification.md`）模型会严格服从这类禁令。
 *   新措辞同时保留"默认优先"的暗示，避免模型为了"更确定"而盲扫关联库。
 */
const SEARCH_DESC = [
  '检索知识库（默认查本会话的库；确有需要时可传 scope 换库或视图），返回带 group/文档/行号的命中片段。',
  '当提问包含【确切字面片段】（引号内文字 / 报错信息 / 函数名 / 配置键 / 文件路径）时用 mode=fulltext（不调用 embedding，快且精确）；其余概念性问题用 mode=hybrid（语义+全文）。',
  '无需检索的闲聊不调用；证据足够后停止，勿重复相同查询。',
  '若未命中，必须如实说明"知识库中未找到"，不得用自身知识冒充知识库结论。',
].join(' ');

/**
 * AI 对话可调用的工具注册表（= 内层工具面的来源）。
 *
 * 🔴 **禁止把 `ki_ask` 加进来**（REQ-20261113-001 · S-02 §3.2 决策）：
 *   `ki_ask` 内部会驱动本模块的工具循环，把自己登记进来等于允许**递归自调**。
 *   当前"不登记"是递归防护的**唯一结构保证**（`test/mcp-ask-tool.test.ts` 有守卫断言）。
 *
 * ⚠️ 新增条目时还要同步 `prompt-config.ts::MCP_TOOL_GROUPS`，
 *   否则配置层没有开关、AI 也调不到（两处口径必须一致）。
 */
export const CHAT_MCP_TOOLS: readonly ChatMcpToolEntry[] = [
  // ── 只读 6 ─────────────────────────────────────────────
  makeEntry({
    name: 'ki_search',
    readOnly: true,
    producesSources: true,
    def: {
      type: 'function',
      function: {
        name: 'ki_search',
        description: SEARCH_DESC,
        parameters: {
          type: 'object',
          properties: {
            query: { type: 'string', description: '检索文本；fulltext 模式建议直接给字面片段' },
            mode: {
              type: 'string',
              enum: ['fulltext', 'hybrid'],
              description: 'fulltext=仅全文（快，不调 embedding）；hybrid=语义+全文（默认）',
            },
            limit: { type: 'integer', minimum: 1, maximum: CHAT_BUDGET.maxHitsPerCallHardMax, description: `返回条数上限（1–${CHAT_BUDGET.maxHitsPerCallHardMax}，整次检索最多返回的文档数）；不传时使用系统默认条数；引擎单次候选上限 1000，超出时部分 tag 召回可能减少` },
            scope: { type: 'string', description: SCOPE_PARAM_DESC },
          },
          required: ['query'],
        },
      },
    },
    recallDef: {
      type: 'function',
      function: {
        name: 'ki_search',
        description: '在知识库里做语义 + 全文混合检索，返回最相关的片段。用同义表达多试几次比一次广撒网更有效。',
        parameters: {
          type: 'object',
          properties: {
            query: { type: 'string', description: '检索词（短句或关键词组合，不要整段任务描述）' },
            mode: { type: 'string', enum: ['hybrid', 'fulltext'], description: '缺省 hybrid' },
            limit: { type: 'number', description: '返回条数 1~20，缺省 8' },
            scope: {
              type: 'string',
              description: '检索范围：库名或视图名（多个用逗号）。**缺省用本次默认范围**；'
                + '确实需要换库/换视图时才传，先调 ki_scope_list 看有哪些可用。传不存在的会被报错，不会自动回落。',
            },
          },
          required: ['query'],
        },
      },
    },
    specs: [
      { key: 'query', type: 'string', required: true },
      { key: 'mode', type: 'enum', values: ['fulltext', 'hybrid'], default: 'hybrid' },
      // default 刻意不设：AI 未传时由 tool-loop 在**执行必经点**补运行时配置值（设死会与配置漂移）
      { key: 'limit', type: 'int', min: 1, max: CHAT_BUDGET.maxHitsPerCallHardMax },
      SCOPE_ARG_SPEC,
    ],
    describe: (args: ChatToolArgs): ChatToolDescribe => ({
      query: args.query as string | undefined,
      mode: args.mode as RetrievalMode | undefined,
    }),
    run: (defaultScope, a, ctx) => {
      const picked = resolveToolScopes(defaultScope, a.scope, ctx?.scopeResolver);
      if (!picked.ok) return Promise.resolve({ ok: false, error: picked.error });
      // 多库一次查（executeSearch 原生支持逗号串 / 视图名）
      const scopeArg = picked.physical.join(',');
      return submitScoped('ki_search', picked.physical, () =>
        withTimeout(
          executeSearch({
            scope: scopeArg,
            query: a.query as string,
            mode: a.mode as RetrievalMode | undefined ?? 'hybrid',
            limit: a.limit as number | undefined ?? CHAT_BUDGET.maxHitsPerCall,
          }),
          TOOL_TIMEOUT.WRITE,
          'ki_search',
        ));
    },
  }),
  makeEntry({
    name: 'ki_group_list',
    readOnly: true,
    def: {
      type: 'function',
      function: {
        name: 'ki_group_list',
        description: '查询当前会话知识库的 Group 树结构与 Relations（支持按分区 hot/warm/cold/emerging/unused/full 展示、按 Group 路径或子树过滤）。先看结构再精确检索时使用。',
        parameters: {
          type: 'object',
          properties: {
            groups: { type: 'string', description: '逗号分隔的 Group 路径（支持模糊匹配），展示这些 Group 的 Relations' },
            subtree: { type: 'string', description: '以指定 Group 路径为根输出子树结构（与 groups 互斥）' },
            mode: { type: 'string', description: '展示分区：hot|warm|cold|emerging|unused|full（逗号分隔），默认 hot' },
            depth: { type: 'integer', minimum: 1, maximum: 10, description: '索引层级深度，默认 4' },
            scope: { type: 'string', description: SCOPE_PARAM_DESC },
          },
        },
      },
    },
    recallDef: {
      type: 'function',
      function: {
        name: 'ki_group_list',
        description: '列出某库的 Group 树与其中的文档名，用于发现同主题的其他文档。'
          + 'scope 传视图或逗号多库时按成员库分桶（buckets，不会漏成员）；首个成员给完整树，'
          + '其余成员只列顶层 Group（标 degraded）—— 要看某个成员的完整树，把 scope 换成那个库名再调一次。',
        parameters: {
          type: 'object',
          properties: {
            scope: {
              type: 'string',
              description: '检索范围：库名或视图名（多个用逗号）。**缺省用本次默认范围**；'
                + '确实需要换库/换视图时才传，先调 ki_scope_list 看有哪些可用。传不存在的会被报错，不会自动回落。',
            },
            groups: { type: 'string', description: '只看某个组（可选）' },
            depth: { type: 'number', description: '展开层级，缺省 2' },
          },
        },
      },
    },
    specs: [
      { key: 'groups', type: 'string' },
      { key: 'subtree', type: 'string' },
      { key: 'mode', type: 'string', default: 'hot' },
      { key: 'depth', type: 'int', min: 1, max: 10, default: 4 },
      SCOPE_ARG_SPEC,
    ],
    /**
     * 视图展开必须走 `queryGroupByScope`：会话 scope 由前端选定，用户完全可以把**视图**选成
     * 会话 scope；直接调 `executeQueryGroup` 会拿视图名当物理库名，报「知识库尚未导入」（#110）。
     */
    run: (defaultScope, a, ctx) => {
      const picked = resolveToolScopes(defaultScope, a.scope, ctx?.scopeResolver);
      if (!picked.ok) return Promise.resolve({ ok: false, error: picked.error });
      /**
       * ★ 多库/视图走 `queryGroupByScope`（其 `groupsParam` 支持逗号多值 → 逐成员分桶）；
       *   单一物理库仍走原路径以保持返回形状零变化。
       *   注意传进去的是**模型给的原名**（可能是视图名）时才走分桶分支 ——
       *   `resolveToolScopes` 已展开，这里用 `physical.length > 1 || display 与原 scope 不同` 判定。
       */
      const useMultiBranch = picked.physical.length > 1 || picked.display[0] !== defaultScope;
      const scopeName = useMultiBranch ? picked.physical.join(',') : defaultScope;
      return submitScoped('ki_group_list', picked.physical, async () => {
        const outcome = await queryGroupByScope(scopeName, {
          groupsParam: a.groups as string | undefined,
          subtreeParam: a.subtree as string | undefined,
          hotCount: 5,
          depth: a.depth as number | undefined ?? 4,
          modes: String(a.mode ?? 'hot').split(',').map((m) => m.trim()).filter(Boolean),
          autoFallback: true,
          // 单成员 30s + 视图整体 90s：视图是串行查成员，只设单成员上限会让 N 成员最坏 N×30s
          timeout: { ms: TOOL_TIMEOUT.READ, label: 'ki_group_list', totalMs: VIEW_TOTAL_TIMEOUT.CHAT },
        });
        // 单库：保持既有返回形状（{ok,scope,output} / {ok:false,error,hint}）零变化
        if (outcome.kind === 'single') return outcome.result;
        if (outcome.kind === 'view-empty') {
          return {
            ok: false,
            view: outcome.view,
            error: `视图 ${outcome.view} 没有可用的成员库`,
            skipped: outcome.skipped,
          };
        }
        // 视图 / 多库：与 CLI / MCP 同形（view + members + memberTotal + buckets），单成员失败只在桶内呈现
        return {
          ok: true,
          view: outcome.view,
          members: outcome.members,
          // 标量、先于数组保留：buckets 被序列化层截断时，用它对比才发现少了成员
          memberTotal: outcome.memberTotal,
          buckets: outcome.buckets,
          ...(outcome.skipped.length > 0 ? { skipped: outcome.skipped } : {}),
        };
      });
    },
  }),
  makeEntry({
    name: 'ki_get_module_info',
    readOnly: true,
    def: {
      type: 'function',
      function: {
        name: 'ki_get_module_info',
        description: '读取当前会话知识库中指定 Group 下某个/多个 Relation（文档）的本地 KB Markdown 正文（批量 ≤10 条，须同 Group）。检索只拿到片段、需要完整原文时使用。长文档会自动分段：返回 truncated:true 时按 nextStart 带上 start_line 继续读取，直到 truncated:false 才算读完。',
        parameters: {
          type: 'object',
          properties: {
            group: { type: 'string', description: 'Group 路径（支持向量语义兜底）' },
            relation: { type: 'string', description: 'Relation（文档）名称，精确匹配。单条查询用；与 relations 二选一' },
            relations: { type: 'array', items: { type: 'string' }, maxItems: 10, description: '同 Group 下批量查询（≤10 条）。与 relation 二选一；批量不支持 start_line / start_char' },
            member: { type: 'string', description: '视图会话里指定来源库：同一 group+relation 在多个成员库都存在时必须指定（批量查询同样要指定）' },
            start_line: { type: 'integer', minimum: 1, description: '分段读取：起始行（1-based）。上次返回 nextStart 时用它续读；不传从第 1 行开始' },
            start_char: { type: 'integer', minimum: 0, description: '分段读取：起始行内字符偏移。仅当上次返回的 nextStart.char > 0 时才需要带上' },
            max_chars: { type: 'integer', minimum: PAGE_MIN_CHARS, maximum: PAGE_MAX_CHARS, description: `分段读取：本次正文的字符上限（${PAGE_MIN_CHARS}–${PAGE_MAX_CHARS}）。不传时按本轮工具返回预算自动取值` },
            scope: { type: 'string', description: SCOPE_PARAM_DESC },
          },
          required: ['group'],
        },
      },
    },
    recallDef: {
      type: 'function',
      function: {
        name: 'ki_get_module_info',
        description: '按 group 与文档名读取整篇正文。**判断一篇文档是否相关，必须调它把正文读完**。',
        parameters: {
          type: 'object',
          properties: {
            group: { type: 'string', description: '组路径' },
            relation: { type: 'string', description: '文档名（不含 .md）' },
            scope: { type: 'string', description: '库名或视图名；缺省在默认范围内逐个找（视图会展开成员）' },
          },
          required: ['group', 'relation'],
        },
      },
    },
    specs: [
      { key: 'group', type: 'string', required: true },
      { key: 'relation', type: 'string' },
      { key: 'relations', type: 'stringArray', maxItems: 10 },
      { key: 'member', type: 'string' },
      { key: 'start_line', type: 'int', min: 1 },
      { key: 'start_char', type: 'int', min: 0 },
      { key: 'max_chars', type: 'int', min: PAGE_MIN_CHARS, max: PAGE_MAX_CHARS },
      SCOPE_ARG_SPEC,
    ],
    /**
     * 视图展开必须走 `getModuleInfoByScope`：会话 scope 可以被用户选成视图，
     * 直接调 `executeGetModuleInfo` 会把视图名当物理库名报「尚未导入」（#110 同根因）。
     *
     * ★ 2026-12-02：模型传 `scope` 时**逐个物理库试，命中即止**（定位一篇的语义，
     *   多库并查会返回多份同名文档，模型无从选择）。
     */
    run: (defaultScope, a, ctx) => {
      const picked = resolveToolScopes(defaultScope, a.scope, ctx?.scopeResolver);
      if (!picked.ok) return Promise.resolve({ ok: false, error: picked.error });
      // 分段参数：只在模型（或预算注入）真的给了才下传，缺省仍走全文语义
      const page = {
        ...(a.start_line !== undefined ? { startLine: a.start_line as number } : {}),
        ...(a.start_char !== undefined ? { startChar: a.start_char as number } : {}),
        ...(a.max_chars !== undefined ? { maxChars: a.max_chars as number } : {}),
      };
      /** 单库执行体（原逻辑，参数化为 target 以便多库时复用） */
      const runOne = async (target: string) => {
        const outcome = await getModuleInfoByScope({
          scope: target,
          group: a.group as string,
          relation: a.relation as string | undefined,
          relations: a.relations as string[] | undefined,
          member: a.member as string | undefined,
          page,
          timeout: { ms: TOOL_TIMEOUT.READ, label: 'ki_get_module_info' },
          totalMs: VIEW_TOTAL_TIMEOUT.CHAT,
        });
        // 命中（单库或视图唯一命中）→ ok；其余分支都按失败处理，交由 tryEachPhysical 试下一个库
        if (outcome.kind === 'single') {
          const payload = outcome.member
            ? { ...(outcome.result as Record<string, unknown>), member: outcome.member }
            : (outcome.result as Record<string, unknown>);
          return { ok: true, value: payload };
        }
        return { ok: false, error: describeModuleInfoFailure(outcome) };
      };

      return submitScoped('ki_get_module_info', picked.physical, async () => {
        // 只有 1 个物理库（绝大多数情形）→ 原路径，返回形状与错误分支完全不变
        if (picked.physical.length === 1) {
          const only = picked.physical[0]!;
          const outcome = await getModuleInfoByScope({
            scope: only,
            group: a.group as string,
            relation: a.relation as string | undefined,
            relations: a.relations as string[] | undefined,
            member: a.member as string | undefined,
            page,
            timeout: { ms: TOOL_TIMEOUT.READ, label: 'ki_get_module_info' },
            totalMs: VIEW_TOTAL_TIMEOUT.CHAT,
          });
          switch (outcome.kind) {
            case 'single':
              return outcome.member
                ? { ...(outcome.result as Record<string, unknown>), member: outcome.member }
                : outcome.result;
            case 'view-empty':
              return { ok: false, view: outcome.view, error: `视图 ${outcome.view} 没有可用的成员库`, skipped: outcome.skipped };
            case 'bad-member':
              return {
                ok: false,
                view: outcome.view,
                error: `member "${outcome.member}" 不是视图 ${outcome.view} 的成员`,
                members: outcome.members,
              };
            case 'batch-needs-member':
              return {
                ok: false,
                view: outcome.view,
                error: '视图模式下批量查询必须指定 member（同一 Group 下逐库调用，或先指定来源库）',
                candidates: outcome.candidates,
              };
            default:
              return { ok: false, error: describeModuleInfoFailure(outcome) };
          }
        }
        // 多库（模型传了逗号多值 / 视图展开成多成员）→ 逐个试，命中即止
        const got = await tryEachPhysical(picked.physical, runOne);
        if (!got.ok) return { ok: false, error: got.error };
        return { ...(got.value as Record<string, unknown>), scope: got.scope };
      });
    },
  }),
  /**
   * `ki_get_image`（REQ-20261123-008 B2）：按读文档返回的 `images[].ref` 取图。
   *
   * ★ schema **刻意不含 scope** —— scope 由 daemon 注入（`run(scope, args)` 首参），
   *   否则模型可传任意 scope 取图，绕过 N23「禁止跨 scope 检索」。
   * ★ 返回判别形状 `{ kind:'images', text, images[] }`，由 `tool-loop` 在
   *   **序列化之前**分流：字节转 `image_url` parts，`tool_end.response` 只留摘要
   *   （见 `retrieval/tool-image.ts` 与 DESIGN §6.3）。
   */
  makeEntry({
    name: 'ki_get_image',
    readOnly: true,
    def: {
      type: 'function',
      function: {
        name: 'ki_get_image',
        description: '查看知识库文档里图片的**实际内容**（像素）。参数 refs 直接用 ki_get_module_info 返回的 images[].ref（一次 1~3 张，优先取 supported:true 的）。取不到时摘要会逐条说明原因（格式不支持 / 文件缺失 / 超限）。',
        parameters: {
          type: 'object',
          properties: {
            group: { type: 'string', description: '文档所属 Group（与读该文档时用的 group 一致）' },
            refs: {
              type: 'array',
              items: { type: 'string' },
              minItems: 1,
              maxItems: MAX_IMAGES_PER_CALL,
              description: `images[].ref 原样传回，1~${MAX_IMAGES_PER_CALL} 张`,
            },
            member: { type: 'string', description: '视图会话里指定图片来源库（必须是当前视图的成员库）；单成员视图可省略，多成员视图必填' },
            scope: { type: 'string', description: SCOPE_PARAM_DESC },
          },
          required: ['group', 'refs'],
        },
      },
    },
    specs: [
      { key: 'group', type: 'string', required: true },
      { key: 'refs', type: 'stringArray', required: true, maxItems: MAX_IMAGES_PER_CALL },
      { key: 'member', type: 'string' },
      SCOPE_ARG_SPEC,
    ],
    /**
     * 图片按 `dataDir/<scope>/…/assets` 取，**视图名不是物理目录**：
     * 会话 scope 是视图时必须落到成员库，否则取图必然"文件缺失"。
     * member 只允许视图成员库（或会话自身），防止借 member 越权读别的库。
     *
     * ★ 2026-12-02：模型传 `scope` 时，允许范围扩为「该 scope 展开后的物理库」——
     *   与 `member` 的授权口径保持一致（member 仍必须落在允许范围内）。
     */
    run: (defaultScope, a, ctx) => {
      const picked = resolveToolScopes(defaultScope, a.scope, ctx?.scopeResolver);
      if (!picked.ok) return Promise.resolve({ ok: false, error: picked.error });
      return submitScoped('ki_get_image', picked.physical, async () => {
        // 允许的取图库 = 解析后的物理库 ∪ 每个物理库作为视图时展开的成员
        const allowed: string[] = [];
        for (const s of picked.physical) {
          const targets = resolveScopeTargets(loadConfig(), s);
          if (isViewRequest(targets)) allowed.push(...targets.scopes);
          else allowed.push(s);
        }
        const uniqAllowed = [...new Set(allowed)];
        const asked = a.member as string | undefined;
        if (asked !== undefined && !uniqAllowed.includes(asked)) {
          return {
            ok: false,
            error: `member "${asked}" 不在本次允许的范围内（可用：${uniqAllowed.join('、')}）`,
          };
        }
        const target = asked ?? (uniqAllowed.length === 1 ? uniqAllowed[0] : undefined);
        if (target === undefined) {
          return {
            ok: false,
            error: `本次涉及多个知识库，取图需指定 member（成员库：${uniqAllowed.join('、')}）`,
          };
        }
        return withTimeout(
          // allowSvg：SVG 走 worker 栅格化（D9）；READ 档 30s 覆盖"3 张 × 单张 10s"最坏情况
          executeGetImage({ scope: target, group: a.group as string, refs: a.refs as string[], allowSvg: true }),
          TOOL_TIMEOUT.READ,
          'ki_get_image',
        );
      });
    },
  }),
  makeEntry({
    name: 'ki_tag_list',
    readOnly: true,
    def: {
      type: 'function',
      function: {
        name: 'ki_tag_list',
        description: '列出知识库下使用过的 tag（含文档数，按数量降序）。用于发现可用的过滤标签。',
        parameters: {
          type: 'object',
          properties: { scope: { type: 'string', description: SCOPE_PARAM_DESC } },
        },
      },
    },
    recallDef: {
      type: 'function',
      function: {
        name: 'ki_tag_list',
        description: '列出知识库里出现过的标签。scope 传视图或逗号多库时合并各成员库的标签并累加计数（每条带 scopes 标明来源库）。',
        parameters: {
          type: 'object',
          properties: {
            scope: {
              type: 'string',
              description: '检索范围：库名或视图名（多个用逗号）。**缺省用本次默认范围**；'
                + '确实需要换库/换视图时才传，先调 ki_scope_list 看有哪些可用。传不存在的会被报错，不会自动回落。',
            },
          },
        },
      },
    },
    specs: [SCOPE_ARG_SPEC],
    /** 视图合并各成员库 tag 并累加计数；直连核心会拿视图名查出空列表（静默冒充「没有 tag」） */
    run: (defaultScope, a, ctx) => {
      const picked = resolveToolScopes(defaultScope, a.scope, ctx?.scopeResolver);
      if (!picked.ok) return Promise.resolve({ ok: false, error: picked.error });
      // tag 是**聚合语义**（全貌），多库必须逐成员合并而非命中即止
      const scopeArg = picked.physical.join(',');
      return submitScoped('ki_tag_list', picked.physical, async () => {
        const outcome = await tagListByScope(scopeArg, {
          timeout: { ms: TOOL_TIMEOUT.READ, label: 'ki_tag_list' },
          totalMs: VIEW_TOTAL_TIMEOUT.CHAT,
        });
        if (outcome.kind === 'view-empty') {
          return {
            ok: false,
            view: outcome.view,
            error: `视图 ${outcome.view} 没有可用的成员库`,
            skipped: outcome.skipped,
          };
        }
        if (outcome.kind === 'view') {
          return {
            ok: true,
            view: outcome.view,
            members: outcome.members,
            count: outcome.tags.length,
            tags: outcome.tags,
            ...(outcome.skipped.length > 0 ? { skipped: outcome.skipped } : {}),
          };
        }
        return outcome.result;
      });
    },
  }),
  makeEntry({
    name: 'ki_scope_list',
    readOnly: true,
    def: {
      type: 'function',
      function: {
        name: 'ki_scope_list',
        description: '列出知识库 scope（KB 目录层 + 向量语义层并集，标注存在层与注册状态）。'
          + '默认按热度降序返回前 10 个，每条顶层带 heat / read / write；翻页用 offset（响应带 total / hasMore / nextOffset），'
          + 'limit=0 取全量；views 默认只回摘要，要成员只读态/文档数传 views="full"；要原始三档统计传 verbose=true。'
          + '注意：对话工具固定作用于当前会话 scope，本工具仅用于了解 scope 全貌。',
        parameters: {
          type: 'object',
          properties: {
            window: { type: 'integer', enum: [7, 30, 90], description: '热度统计窗口（天），默认 7' },
            limit: { type: 'integer', minimum: 0, maximum: 100, description: '每页条数：默认 10，上限 100，0 = 全量' },
            offset: { type: 'integer', minimum: 0, description: '偏移量，默认 0；翻页用上一页的 nextOffset' },
            sort: { type: 'string', enum: ['heat', 'name', 'docs'], description: '排序：heat=热度降序（默认）/ name=名字升序 / docs=文档数降序' },
            verbose: { type: 'boolean', description: '是否随每条下发 usage 三档（d7/d30/d90），默认 false' },
            views: { type: 'string', enum: ['summary', 'full', 'none'], description: '视图块详细度：summary（默认，省 memberMeta）/ full / none' },
          },
        },
      },
    },
    recallDef: {
      type: 'function',
      function: {
        name: 'ki_scope_list',
        description: '列出你**有权访问**的知识库与视图（换库 / 换视图前先看这个）：默认按热度降序前 10 个，可用 offset 翻页。',
        parameters: {
          type: 'object',
          properties: {
            /*
             * 不暴露 `events`（每库未收口事件数）：该参数是 Web 总览表的取数开关，
             * 对话侧 `pageScopes` 不消费它，暴露给模型只会拿到「要了但没有」的空字段。
             * 其余参数与 `mcp-tools/scope-list.ts` 保持同语义。
             */
            window: { type: 'integer', enum: [7, 30, 90], description: '热度统计窗口（天），默认 7' },
            limit: { type: 'integer', minimum: 0, maximum: 100, description: '每页条数：默认 10，0 = 全量' },
            offset: { type: 'integer', minimum: 0, description: '偏移量，默认 0' },
            sort: { type: 'string', enum: ['heat', 'name', 'docs'], description: '排序主键，默认 heat' },
            views: { type: 'string', enum: ['summary', 'full', 'none'], description: '视图块详细度，默认 summary' },
          },
        },
      },
    },
    specs: [
      // 用 int 而不是 enum：JSON schema 里 window 的合法值是**数字** 7/30/90，
      // 而 `parseToolArgs` 的 enum 分支只认字符串 —— 模型按 schema 发 30 会落回默认 '7'。
      // int + 下方归一化（非 30/90 一律 7）既拿到真值，也保持「钳制不报错」的既有哲学。
      { key: 'window', type: 'int', default: 7, min: 7, max: 90 },
      { key: 'limit', type: 'int', default: 10, min: 0, max: 100 },
      { key: 'offset', type: 'int', default: 0, min: 0 },
      { key: 'sort', type: 'enum', default: 'heat', values: ['heat', 'name', 'docs'] },
      { key: 'verbose', type: 'boolean', default: false },
      { key: 'views', type: 'enum', default: 'summary', values: ['summary', 'full', 'none'] },
    ],
    run: (_scope, a) => runDirect(async () => {
      const result = await withTimeout(executeScopeList(), TOOL_TIMEOUT.READ, 'ki_scope_list');
      // 分页口径与应用内 MCP 工具同源（`lib/scope-list-page.ts`），避免同一工具名两套「前 10」
      const windowDays = Number(a.window);
      const page = pageScopes(result.scopes, {
        window: (windowDays === 30 ? 30 : windowDays === 90 ? 90 : 7) as ScopeWindowDays,
        limit: typeof a.limit === 'number' ? a.limit : undefined,
        offset: typeof a.offset === 'number' ? a.offset : undefined,
        sort: (a.sort === 'name' || a.sort === 'docs' ? a.sort : 'heat') as ScopeSortKey,
        verbose: a.verbose === true,
      });
      // 视图块同样默认瘦身（对话侧没有"本地切窗口"的需求，memberMeta 纯占额度）
      const projectedViews = projectViews(
        result.views,
        (a.views === 'full' || a.views === 'none' ? a.views : 'summary') as ViewsMode,
      );
      return {
        ...result,
        count: page.total,
        scopes: page.scopes,
        total: page.total,
        returned: page.returned,
        hasMore: page.hasMore,
        nextOffset: page.nextOffset,
        window: page.window,
        sort: page.sort,
        ...(page.statsUnavailable ? { statsUnavailable: true } : {}),
        ...(page.statsSince === undefined ? {} : { statsSince: page.statsSince }),
        ...(page.statsUpdatedAt === undefined ? {} : { statsUpdatedAt: page.statsUpdatedAt }),
        ...(projectedViews === undefined ? { views: undefined } : { views: projectedViews }),
      };
    }),
  }),

  // ── 写入 6（默认关闭；配置层显式开启后才暴露给模型）────────────
  makeEntry({
    name: 'ki_store',
    readOnly: false,
    def: {
      type: 'function',
      function: {
        name: 'ki_store',
        description: '存储一段文本到当前会话知识库的向量索引（用户要求记录某条知识/笔记时使用）。'
          + '当前是视图时需用 member 指定目标知识库。',
        parameters: {
          type: 'object',
          properties: {
            text: { type: 'string', description: '待存储的文本内容' },
            tags: { type: 'string', description: '逗号分隔的标签（不传则无标签）' },
            member: { type: 'string', description: '视图会话里指定目标知识库（必须是当前视图的成员）；单成员视图可省略，多成员视图必填' },
          },
          required: ['text'],
        },
      },
    },
    specs: [
      { key: 'text', type: 'string', required: true },
      { key: 'tags', type: 'string' },
      { key: 'member', type: 'string' },
    ],
    run: (scope, a, ctx) => submitWriteTool('ki_store', scope, a.member as string | undefined, (target) =>
      withTimeout(
        executeStore({ scope: target, text: a.text as string, tags: a.tags as string | undefined }),
        TOOL_TIMEOUT.WRITE,
        'ki_store',
      ), undefined, ctx),
  }),
  makeEntry({
    name: 'ki_bulk_store',
    readOnly: false,
    def: {
      type: 'function',
      function: {
        name: 'ki_bulk_store',
        description: '从本地 JSON 文件批量导入文本到向量索引（仅在用户明确给出文件路径时使用）。'
          + '当前是视图时需用 member 指定目标知识库。',
        parameters: {
          type: 'object',
          properties: {
            input: { type: 'string', description: '批量数据 JSON 文件路径' },
            member: { type: 'string', description: '视图会话里指定目标知识库（必须是当前视图的成员）；单成员视图可省略，多成员视图必填' },
          },
          required: ['input'],
        },
      },
    },
    specs: [
      { key: 'input', type: 'string', required: true },
      { key: 'member', type: 'string' },
    ],
    run: (scope, a, ctx) => submitWriteTool('ki_bulk_store', scope, a.member as string | undefined, (target) =>
      withTimeout(
        executeBulkStore({ scope: target, inputFile: a.input as string }),
        TOOL_TIMEOUT.BULK,
        'ki_bulk_store',
      ), undefined, ctx),
  }),
  makeEntry({
    name: 'ki_sync_relation',
    readOnly: false,
    def: {
      type: 'function',
      function: {
        name: 'ki_sync_relation',
        description: '写入/更新一条 Relation（文档）及其本地 KB Markdown 内容到当前会话知识库（自动补建 Group 树）。小文档直接用本工具提交完整正文。'
          + '当前是视图时需用 member 指定成员库（成员清单见错误提示或 ki_scope_list）。',
        parameters: {
          type: 'object',
          properties: {
            group: { type: 'string', description: 'Group 路径（支持 / 层级嵌套）' },
            relation: { type: 'string', description: 'Relation（文档）名称' },
            module_info: { type: 'string', description: '该文档的完整 Markdown 内容' },
            vector: { type: 'boolean', description: '是否写入语义向量层（默认 true；false=仅全文索引，不调 embedding）' },
            tags: { type: 'string', description: '自定义标签（逗号分隔，叠加在默认之上）' },
            member: { type: 'string', description: '视图会话里指定目标知识库（必须是当前视图的成员）；单成员视图可省略，多成员视图必填' },
          },
          required: ['group', 'relation', 'module_info'],
        },
      },
    },
    specs: [
      { key: 'group', type: 'string', required: true },
      { key: 'relation', type: 'string', required: true },
      { key: 'module_info', type: 'string', required: true },
      { key: 'vector', type: 'boolean', default: true },
      { key: 'tags', type: 'string' },
      { key: 'member', type: 'string' },
    ],
    run: (scope, a, ctx) => submitWriteTool('ki_sync_relation', scope, a.member as string | undefined, (target) =>
      withTimeout(
        executeSyncRelation({
          scope: target,
          group: a.group as string,
          relation: a.relation as string,
          moduleInfo: a.module_info as string,
          vector: a.vector as boolean | undefined ?? true,
          tags: a.tags as string | undefined,
        }),
        TOOL_TIMEOUT.WRITE,
        'ki_sync_relation',
      ), undefined, ctx),
  }),
  makeEntry({
    name: 'ki_bulk_sync_relation',
    readOnly: false,
    def: {
      type: 'function',
      function: {
        name: 'ki_bulk_sync_relation',
        description: '批量写入/更新多条 Relation + 本地 KB（单次 ≤50 条，一次 embedding，比逐条 ki_sync_relation 快）。同时写入多条文档时优先使用。'
          + '当前是视图时需用 member 指定目标成员库（一批只能写同一个库）。',
        parameters: {
          type: 'object',
          properties: {
            items: {
              type: 'array',
              maxItems: 50,
              description: '批量写入条目',
              items: {
                type: 'object',
                properties: {
                  group: { type: 'string', description: 'Group 路径' },
                  relation: { type: 'string', description: 'Relation 名称' },
                  module_info: { type: 'string', description: 'Markdown 内容' },
                  tags: { type: 'string', description: '自定义标签（可选）' },
                },
                required: ['group', 'relation', 'module_info'],
              },
            },
            vector: { type: 'boolean', description: '是否写入语义向量层（默认 true）' },
            member: { type: 'string', description: '视图会话里指定目标知识库（必须是当前视图的成员）；单成员视图可省略，多成员视图必填' },
          },
          required: ['items'],
        },
      },
    },
    specs: [
      {
        key: 'items',
        type: 'objectArray',
        required: true,
        maxItems: 50,
        itemKeys: ['group', 'relation', 'module_info', 'tags'],
        itemRequired: ['group', 'relation', 'module_info'],
      },
      { key: 'vector', type: 'boolean', default: true },
      { key: 'member', type: 'string' },
    ],
    describe: (args: ChatToolArgs): ChatToolDescribe => {
      // 批量条目只给**条数**，正文逐条不进摘要（`items` 在 EXCLUDED_ARG_KEYS 里）
      const count = Array.isArray(args.items) ? (args.items as unknown[]).length : 0;
      return { args: { items: count, ...(args.vector !== undefined ? { vector: args.vector as boolean } : {}) } };
    },
    run: (scope, a, ctx) => submitWriteTool('ki_bulk_sync_relation', scope, a.member as string | undefined, (target) =>
      withTimeout(
        executeBulkSyncRelation({
          scope: target,
          // BulkSyncItem 用 snake 键（与 MCP zod schema 对齐）
          items: (a.items as Array<Record<string, string>>).map((it) => ({
            group: it.group,
            relation: it.relation,
            module_info: it.module_info,
            ...(it.tags !== undefined ? { tags: it.tags } : {}),
          })),
          vector: a.vector as boolean | undefined ?? true,
        }),
        TOOL_TIMEOUT.BULK,
        'ki_bulk_sync_relation',
      ), undefined, ctx),
  }),
  makeEntry({
    name: 'ki_edit_relation',
    readOnly: false,
    def: {
      type: 'function',
      function: {
        name: 'ki_edit_relation',
        description: [
          '局部修改已有的大 Relation：edit 可多轮、每轮同时修改多个不重叠行区间（行号从 1 开始且包含 end_line）；view 查看草稿/发布状态；finish 提交终稿并更新索引；cancel 放弃草稿。',
          '注意：finish 是异步的——返回 queued 后必须用 view 轮询到 published/failed；finish 会覆盖写回该 Relation 的源文件。',
          '小 Relation 建议直接用 ki_sync_relation 提交完整正文。',
          '当前是视图时首次 edit 需用 member 指定成员库；后续 view/finish/cancel 会按草稿自动定位，忘了传也能继续。',
        ].join(' '),
        parameters: {
          type: 'object',
          properties: {
            action: { type: 'string', enum: ['edit', 'view', 'finish', 'cancel'], description: 'edit 修改草稿；view 查询状态；finish 提交；cancel 放弃' },
            group: { type: 'string', description: '精确 Group 路径；首次 edit 必填' },
            relation: { type: 'string', description: '精确 Relation 名称；首次 edit 必填' },
            edit_id: { type: 'string', description: '草稿 ID；后续 edit/view/finish/cancel 必填' },
            expected_revision: { type: 'string', description: '首次 edit 用 ki_get_module_info 返回的 revision；后续用草稿返回的 revision' },
            edits: {
              type: 'array',
              description: '同批修改的多个不重叠区域（按草稿当前行号）',
              items: {
                type: 'object',
                properties: {
                  start_line: { type: 'integer', description: '起始行，1-based' },
                  end_line: { type: 'integer', description: '结束行（含）' },
                  new_text: { type: 'string', description: '替换后的新正文；空字符串删除该区间' },
                },
                required: ['start_line', 'end_line', 'new_text'],
              },
            },
            request_id: { type: 'string', description: 'finish 必填：幂等请求 ID，重试沿用' },
            start_line: { type: 'integer', description: 'view 可选：查看草稿起始行' },
            end_line: { type: 'integer', description: 'view 可选：查看草稿结束行（含）' },
            member: { type: 'string', description: '视图会话里指定文档所在的知识库（必须是当前视图的成员）；多成员视图首次 edit 必填，其余动作可留空' },
          },
          required: ['action'],
        },
      },
    },
    specs: [
      { key: 'action', type: 'enum', values: ['edit', 'view', 'finish', 'cancel'], required: true },
      { key: 'group', type: 'string' },
      { key: 'relation', type: 'string' },
      { key: 'edit_id', type: 'string' },
      { key: 'expected_revision', type: 'string' },
      {
        key: 'edits',
        type: 'objectArray',
        itemKeys: ['start_line', 'end_line', 'new_text'],
        itemRequired: ['start_line', 'end_line', 'new_text'],
      },
      { key: 'request_id', type: 'string' },
      { key: 'start_line', type: 'int', min: 1 },
      { key: 'end_line', type: 'int', min: 1 },
      { key: 'member', type: 'string' },
    ],
    run: (scope, a, ctx) => {
      const editId = a.edit_id as string | undefined;
      /*
       * view / finish / cancel 只带 edit_id：草稿落在**成员库**的 `.relation-edits/` 下，
       * 按成员逐个试读即可反查真实库 —— 纯只读探测，不创建任何东西。
       * ★ 必须用 `hasDraft` 而不是只 stat 活动路径：发布完成/取消后草稿归档到
       *   `.relation-edits/archive/`，只看活动路径会把「已发布」判成「草稿不存在」，
       *   导致 finish 之后的轮询（最常见的就是这条）直接失败。
       * `edit` 不探测：它要么带 edit_id（沿用上面），要么按 group+relation 新建草稿，
       * 而「探测文档在哪个库」会误判（多库同名文档无法区分），必须由 member 显式指定。
       */
      const probeDraft = a.action !== 'edit' && editId
        ? (m: string): boolean => hasDraft(m, editId)
        : undefined;
      return submitWriteTool(
        'ki_edit_relation',
        scope,
        a.member as string | undefined,
        (target) => withTimeout(
          executeEditRelation({
            action: a.action as 'edit' | 'view' | 'finish' | 'cancel',
            scope: target,
            group: a.group as string | undefined,
            relation: a.relation as string | undefined,
            editId,
            expectedRevision: a.expected_revision as string | undefined,
            edits: a.edits !== undefined
              ? (a.edits as Array<Record<string, unknown>>).map((e) => ({
                  start_line: Number(e.start_line),
                  end_line: Number(e.end_line),
                  new_text: String(e.new_text ?? ''),
                }))
              : undefined,
            requestId: a.request_id as string | undefined,
            startLine: a.start_line as number | undefined,
            endLine: a.end_line as number | undefined,
          }),
          a.action === 'cancel' ? TOOL_TIMEOUT.BULK : TOOL_TIMEOUT.WRITE,
          'ki_edit_relation',
        ),
        probeDraft,
        ctx,
      );
    },
  }),
  makeEntry({
    name: 'ki_group_create',
    readOnly: false,
    def: {
      type: 'function',
      function: {
        name: 'ki_group_create',
        description: '在当前会话知识库的 Group 树中创建单个节点（父级必须已存在；scope 不存在则自动创建并返回 createdScope）。'
          + '当前是视图时需用 member 指定目标知识库。',
        parameters: {
          type: 'object',
          properties: {
            path: { type: 'string', description: '组路径，如 "工具库/Redis"' },
            member: { type: 'string', description: '视图会话里指定目标知识库（必须是当前视图的成员）；单成员视图可省略，多成员视图必填' },
          },
          required: ['path'],
        },
      },
    },
    specs: [
      { key: 'path', type: 'string', required: true },
      { key: 'member', type: 'string' },
    ],
    run: (scope, a, ctx) => submitWriteTool('ki_group_create', scope, a.member as string | undefined, (target) =>
      withTimeout(
        executeGroupCreate({ scope: target, path: a.path as string }),
        TOOL_TIMEOUT.WRITE,
        'ki_group_create',
      ), undefined, ctx),
  }),

  // ── 删除 2（默认关闭；配置层显式开启后才暴露给模型）────────────
  makeEntry({
    name: 'ki_delete_relation',
    readOnly: false,
    def: {
      type: 'function',
      function: {
        name: 'ki_delete_relation',
        description: '删除当前会话知识库中的一条 Relation 及其关联数据（relations-cache + 本地 KB + wiki 文件 + 向量）。仅当用户明确要求删除时使用。'
          + '当前是视图时需用 member 指定文档所在的知识库。',
        parameters: {
          type: 'object',
          properties: {
            group: { type: 'string', description: 'Group 路径（支持模糊匹配）' },
            relation: { type: 'string', description: 'Relation 名称（精确匹配）' },
            member: { type: 'string', description: '视图会话里指定文档所在的知识库（必须是当前视图的成员）；单成员视图可省略，多成员视图必填' },
          },
          required: ['group', 'relation'],
        },
      },
    },
    specs: [
      { key: 'group', type: 'string', required: true },
      { key: 'relation', type: 'string', required: true },
      { key: 'member', type: 'string' },
    ],
    run: (scope, a, ctx) => submitWriteTool('ki_delete_relation', scope, a.member as string | undefined, (target) =>
      withTimeout(
        executeDeleteRelation({ scope: target, group: a.group as string, relation: a.relation as string }),
        TOOL_TIMEOUT.WRITE,
        'ki_delete_relation',
      ), undefined, ctx),
  }),
  makeEntry({
    name: 'ki_group_delete_empty',
    readOnly: false,
    def: {
      type: 'function',
      function: {
        name: 'ki_group_delete_empty',
        description: '删除 Group 树中的**空**节点（仅限无子组、无 relation、无本地 KB 的节点；非空会被拒绝并提示用 CLI `ki group delete <path> --yes`）。仅当用户明确要求删除时使用。'
          + '当前是视图时需用 member 指定目标知识库。',
        parameters: {
          type: 'object',
          properties: {
            path: { type: 'string', description: '组路径，如 "工具库/Redis"' },
            member: { type: 'string', description: '视图会话里指定目标知识库（必须是当前视图的成员）；单成员视图可省略，多成员视图必填' },
          },
          required: ['path'],
        },
      },
    },
    specs: [
      { key: 'path', type: 'string', required: true },
      { key: 'member', type: 'string' },
    ],
    run: (scope, a, ctx) => submitWriteTool('ki_group_delete_empty', scope, a.member as string | undefined, (target) =>
      withTimeout(
        executeGroupDelete({ scope: target, path: a.path as string, requireEmpty: true }),
        TOOL_TIMEOUT.WRITE,
        'ki_group_delete_empty',
      ), undefined, ctx),
  }),
  makeEntry({
    name: 'ki_memory',
    readOnly: false,
    def: {
      type: 'function',
      function: {
        name: 'ki_memory',
        description: '记忆（知识治理 → 记忆页）增删改：单值 action=create/update/delete。create/update 为整篇草稿语义（title/anchor/content 必填；keywords/associations 可选缺省空），缺必填或超限返回字段级 MEMORY_VALIDATION；delete 移入回收站（可恢复）。仅 create/update 成功时返回记忆页深链 url。当前是视图时需用 member 指定目标知识库。',
        parameters: {
          type: 'object',
          properties: {
            action: { type: 'string', enum: ['create', 'update', 'delete'], description: '要做的唯一一类操作' },
            id: { type: 'string', description: '[update/delete] 记忆稳定 id（m_…）；create 不允许传' },
            title: { type: 'string', description: '[create/update] 标题（必填，≤100 字）' },
            anchor: { type: 'string', description: '[create/update] 单值记忆锚点（必填，≤50 字，禁「】」与换行）' },
            content: { type: 'string', description: '[create/update] 正文（必填，≤2000 字）' },
            keywords: { type: 'array', items: { type: 'string' }, description: '[create/update] 关键词（可选，0~10 个）' },
            associations: {
              type: 'array',
              description: '[create/update] 关联 wiki 文档（可选，≤50 篇）',
              items: {
                type: 'object',
                properties: {
                  type: { type: 'string', enum: ['wiki'], description: '固定 wiki' },
                  target: {
                    type: 'object',
                    properties: {
                      group: { type: 'string', description: 'Group 路径' },
                      relation: { type: 'string', description: '文档名' },
                    },
                    required: ['group', 'relation'],
                  },
                },
                required: ['type', 'target'],
              },
            },
            member: { type: 'string', description: '视图会话里指定目标知识库（必须是当前视图的成员）；单成员视图可省略，多成员视图必填' },
          },
          required: ['action'],
        },
      },
    },
    specs: [
      { key: 'action', type: 'enum', values: ['create', 'update', 'delete'], required: true },
      { key: 'id', type: 'string' },
      { key: 'title', type: 'string' },
      { key: 'anchor', type: 'string' },
      { key: 'content', type: 'string' },
      { key: 'keywords', type: 'stringArray', maxItems: 10 },
      {
        key: 'associations',
        type: 'objectArray',
        maxItems: 50,
        itemKeys: ['type', 'target'],
        itemRequired: ['type', 'target'],
      },
      { key: 'member', type: 'string' },
    ],
    describe: (args: ChatToolArgs): ChatToolDescribe => {
      const out: ChatToolArgsDisplay = {};
      for (const k of ['action', 'id', 'title', 'anchor'] as const) {
        const v = args[k];
        if (typeof v === 'string' && v !== '') out[k] = v;
      }
      return { args: out };
    },
    run: (scope, a, ctx) => submitWriteTool('ki_memory', scope, a.member as string | undefined, (target) =>
      withTimeout(
        executeMemoryTool({
          scope: target,
          action: a.action as MemoryToolArgs['action'],
          ...(a.id !== undefined ? { id: a.id as string } : {}),
          ...(a.title !== undefined ? { title: a.title as string } : {}),
          ...(a.anchor !== undefined ? { anchor: a.anchor as string } : {}),
          ...(a.content !== undefined ? { content: a.content as string } : {}),
          ...(a.keywords !== undefined ? { keywords: a.keywords as string[] } : {}),
          ...(a.associations !== undefined ? { associations: a.associations as MemoryToolArgs['associations'] } : {}),
        }),
        TOOL_TIMEOUT.WRITE,
        'ki_memory',
      ), undefined, ctx),
  }),
  // ── 源码只读 4（REQ-20261127-001）：静态定义，根由 tool-loop 按会话 scope 注入 ──
  ...createChatCodeToolEntries(),
];

// ── 查询接口 ────────────────────────────────────────────────────────

/** 按名查工具（分析侧装配写工具用；对话执行已改走过滤后的工具面 Map） */
export function getChatTool(name: string): ChatMcpToolEntry | undefined {
  return CHAT_MCP_TOOLS.find((t) => t.name === name);
}

/** 取「AI 查找 / 预取内核」面的工具定义（`recallDef`）；未声明 = 该面不提供此工具 */
export function getRecallTool(name: string): ToolDef | undefined {
  return getChatTool(name)?.recallDef;
}

/**
 * 工具开关过滤：注册表 ∩ `PromptConfig.tools`（值为 true 才暴露）。
 * 开关里未登记的名字一律视为关闭（保守侧）。
 *
 * `forceCodeTools`（2026-12-10）：`ki_ask` 的 `read_source=true` 是一条**单次整体开关**，
 * 不读页面那 4 个逐项开关；本次调用需要把四个 `fs_*` 一起强制放进工具面。
 * 页面对话永不传它，行为不变。
 */
export function enabledChatToolEntries(
  tools: Record<string, boolean>,
  opts?: { forceCodeTools?: boolean },
): ChatMcpToolEntry[] {
  return CHAT_MCP_TOOLS.filter((t) => tools[t.name] === true
    || (opts?.forceCodeTools === true && isCodeTool(t.name)));
}
