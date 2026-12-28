/**
 * prompt-config.ts —— 「提示词 / Skill / 工具开关」配置（对话配置层 · 批次 1）
 *
 * 定位：这是**用户可编辑的对话配置**，与 `chat-contract.ts`（冻结契约，只管消息与事件形状）无关。
 *   落盘：`{chatDir}/prompt-config.json`（chatDir 派生自 dataDir，与 `kb/` 分离
 *   → 快照恢复 / 删除 Group 都不会碰到它；测试可用 `KI_CONFIG_PATH` 指向临时 chatDir 隔离）。
 *
 * ★═══ 默认值与兼容性 ═══★
 *   页面默认/恢复默认与模型注入共用检索 skill + 基础规则两份内容。
 *   配置文件不存在时采用新版默认；已经保存的用户内容、空值及禁用状态仍按文件读取，
 *   不因升级覆盖用户配置。回归由 test/chat/prompt-config.test.ts 守着。
 *
 * ★═══ 批次边界 ═══★
 *   · 工具开关自批次 2（2026-10-08）起**真实生效**：`tool-loop.ts` 每次提问读一次本配置，
 *     以 `tools` 过滤注册表（`mcp-tool-registry.ts`）—— 保存后**下一次提问**即生效。
 *   · **2026-10-13（skill 按需加载）** 起，注入模型变为**会话快照**：
 *     `promptSnapshotBlocks()` 只在**新建会话的首轮**被固化进 `ConversationFile.injected`，
 *     后续轮次从快照拼装、**不再读本配置**；skill 正文不再常驻 system，由 AI 用
 *     `use_skill` 按需加载。⇒ 配置改动的生效范围由「下一次提问」变为「**下一个新建会话**」。
 *   · 用户已保存的 `prompt-config.json` **不会被默认值变更覆盖**（含旧版 skill 文案）：
 *     「恢复默认」与新建时的默认值才用内置最新文案。
 *   · **唯一的例外（2026-11-11）**：内置 skill 的**名称**由服务端常量强制（`BUILTIN_SKILL_NAMES`），
 *     读旧配置时历史名称（`知识库检索`，或首版的 `ki_search`）会被就地迁移成 `knowledge-retrieval`。原因是内置条目在界面上
 *     不可改名，若不强制用户永远改不掉；名称只影响展示与 AI 目录，不影响 `use_skill` 的调用键（id）。
 */

import fs from 'fs';
import path from 'path';

import { atomicWriteConfig, resolveApiKey, resolveDefaultChatDir, type KiConfig, type LlmConfig } from '../config.js';
import { REASONING_EFFORT_MAX_CHARS, REASONING_EFFORT_RESERVED } from '../config-schema.js';
// validateScope：库名字符集校验（`../lib/scope.ts`）。关联边的 from/to 必须是合法库名，
// 否则会进 system 提示并被模型当作 scope 传下去 → 直接吃"不存在"错误。
import { validateScope } from '../scope.js';
import { resourceGroupName } from '../resource-name.js';
import {
  DOC_EDITING_SKILL_DESCRIPTION,
  DOC_EDITING_SKILL_PROMPT,
  DOC_EDITING_SKILL_ID,
  DOC_EDITING_REQUIRED_TOOL,
} from './retrieval/doc-editing-skill.js';
import {
  DEFAULT_CHAT_PROMPT,
  HARD_RULES_BLOCK,
  RETRIEVAL_SKILL_DESCRIPTION,
  RETRIEVAL_SKILL_PROMPT,
  renderSkillCatalog,
} from './retrieval/retrieval-skill.js';
import {
  CODE_LOCATE_SKILL_ID,
  CODE_LOCATE_SKILL_DESCRIPTION,
  CODE_LOCATE_REQUIRED_TOOL,
  CODE_LOCATE_SKILL_PROMPT,
} from './retrieval/code-locate-skill.js';
import {
  REFS_LOCATE_SKILL_ID,
  REFS_LOCATE_SKILL_DESCRIPTION,
  REFS_LOCATE_REQUIRED_TOOL,
  REFS_LOCATE_SKILL_PROMPT,
} from './retrieval/refs-locate-skill.js';
import { CHAT_BUDGET, type PromptInjectionSnapshot } from './chat-contract.js';

// ─── 上限（服务端强制；前端字数提示只是辅助）─────────────────

export const PROMPT_MAX_CHARS = 4000;
/**
 * 能力级提示词上限（AI 分析 / AI 查找，2026-11-15）。
 *
 * 与基础提示词同额度：两者都只占一个「指令位」，要写长内容应做成 skill（按需加载），
 * 而不是把长文塞进一个每次调用都要带上的提示词。
 */
export const CAPABILITY_PROMPT_MAX_CHARS = 4000;
export const SKILL_MAX_CHARS = 8000;
export const SKILL_NAME_MAX_CHARS = 64;
/**
 * skill 描述上限（服务端强制）。
 *
 * 依据 SKILL.md 规范：description 承担"选不选它"，且在清单里**会被截断展示**，
 * 因此要求 1-2 句、建议 ≤`SKILL_DESC_SUGGESTED_CHARS`；**超过本上限即视为不合格**。
 */
export const SKILL_DESC_MAX_CHARS = 200;
/** 描述的建议长度（仅前端字数提示，不是硬闸门） */
export const SKILL_DESC_SUGGESTED_CHARS = 120;
export const MAX_SKILLS = 20;

/**
 * 关联边描述上限（2026-12-02 · REQ-20261201-002）。
 *
 * 实测依据（`review/p1-verification.md`）：40 字左右即可让模型准确判断"该不该查这个库"，
 * 120 留了充足余量；再长只会挤占 system 提示预算，而描述的价值在「场景」不在篇幅。
 * ⚠️ 与 `scope-links.ts` 的同名常量必须一致（那边是 SSOT，这边为了 `limits` 下发而复用）。
 */
export const SCOPE_LINKS_DESC_MAX_CHARS = 120;
/** 关联边条数的配置级硬上限（单实例） */
export const SCOPE_LINKS_LIMIT = 50;
/** skill id：小写字母/数字开头，允许连字符（与 scope 命名风格一致，便于后续按 id 引用） */
export const SKILL_ID_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
/**
 * skill **名称**：必须是英文（2026-11-11 用户拍板）。
 *
 * · 名称会进 AI 的恒注入目录（`renderSkillCatalog`），与 SKILL.md 生态的英文命名保持一致；
 * · **不允许空格**（同一裁决）：名称与 id 在目录同一行展示，空格会让两者边界含糊；
 * · 长度上限已由 `SKILL_NAME_MAX_CHARS` 承担（正则只做保守封顶）。
 *
 * ⚠️ **不得与 MCP 工具名重叠**（同日并罚）：目录里 `- xxx：…` 与工具列表同名时，模型会把
 *   「工具」和「skill」当成一回事（最初取 `ki_search` 就撞了只读工具名）。内置名由
 *   `BUILTIN_SKILL_NAMES` 定、回归由 `web/test/skill-name-english.test.mjs` 守着。
 *
 * ⚠️ 前端 `PromptConfigLayer.tsx::checkName` 手工同源于此（与 `CONTEXT_CHARS_MAX` 同一约定），改动需两侧同步。
 */
export const SKILL_NAME_RE = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;
/** 名称中不允许出现的字符集合（错误文案里给人看的说明，避免只说"不合法"） */
export const SKILL_NAME_RULE_HINT = '以英文字母开头，只能含英文字母、数字、下划线、连字符（不允许空格）';

/**
 * 上下文上限的硬上界（字符数，REQ-20261014-001）。
 *
 * 1 亿字符 ≈ 3000 万 token，远超任何真实模型 —— 只为挡掉荒谬值：分母过大时占比恒为
 * `0.0%`，**预警静默失效**（宁可拒绝也不静默）。与前端 `contextUsage.ts::CONTEXT_CHARS_MAX`
 * **手工同源**，改动需两侧同步。
 */
export const CONTEXT_CHARS_MAX = 100_000_000;

// ─── 工具白名单（★ 取自 src/lib/mcp-tools/ 的真实注册名 + 对话侧源码只读，共 18 个）───

export interface McpToolGroup {
  key: 'read' | 'code' | 'write' | 'delete';
  label: string;
  /** 危险组：默认关闭，开启需二次确认 */
  danger: boolean;
  /**
   * 整套开关（2026-12-11 · 事件 #143）：组内工具互为导航（read / grep / find / ls），
   * 单独关掉任一都会出现「已开启但缺一条腿」的半开态，模型行为与 skill 依赖判断都无法解释。
   * 为 `true` 时页面只暴露一个组开关：开 = 组内全部为真，关 = 全部为假。
   */
  atomic?: boolean;
  names: readonly string[];
  /**
   * 工具短描述（走查 #7：配置层工具行要能看出这个工具干什么）。
   * 文案是**给人看的 UI 摘要**（非 AI 侧注册说明），SSOT 在此、随 toolGroups 下发，
   * 前端不复制一份（与决策 #10 同理）。
   */
  descs: Readonly<Record<string, string>>;
}

/**
 * 对话工具的配置分组（AI 对话面板的开关来源）。
 *
 * 🔴 **禁止把 `ki_ask` 加进来**（REQ-20261113-001 · S-02 §3.2 决策）：
 *   本清单 ∩ `CHAT_MCP_TOOLS` = **内层工具面**。一旦 `ki_ask` 出现在内层工具面，
 *   模型可以在问答内部再调 `ki_ask`，形成递归；而 `maxToolRounds` 只在最外层计数，
 *   内层每次自调都会重新计数，上限**挡不住**。
 *   若日后确实需要"对话里也能让 ki 自己问答"，必须先设计递归深度限制。
 */
export const MCP_TOOL_GROUPS: readonly McpToolGroup[] = [
  {
    key: 'read',
    label: '只读',
    danger: false,
    names: ['ki_search', 'ki_group_list', 'ki_get_module_info', 'ki_get_image', 'ki_tag_list', 'ki_scope_list'],
    descs: {
      ki_search: '混合 / 字面检索知识库',
      ki_group_list: '查看 Group 树结构',
      ki_get_module_info: '读取指定文档原文',
      // 2026-11-23（REQ-20261123-008）：读文档后按 images[].ref 取图，让模型真正看到图里的内容
      ki_get_image: '查看文档中图片的实际内容（按 images 清单取图）',
      ki_tag_list: '列出标签',
      ki_scope_list: '列出 scope 清单（含顶层组与只读标记）',
    },
  },
  {
    // REQ-20261127-001：对话侧源码只读。与分析侧 `ANALYSIS_TOOL_GROUPS.code-read`
    // 各自独立开关；未配置代码目录时工具面自动不装配（见 code-tools.ts）。
    key: 'code',
    label: '源码只读（需已配代码目录）',
    danger: false,
    // 事件 #143：四个 fs_* 是一套能力，页面只给一个组开关（见 `McpToolGroup.atomic`）
    atomic: true,
    names: ['fs_read', 'fs_grep', 'fs_find', 'fs_ls'],
    descs: {
      fs_read: '读取代码片段（≤200 行 / 64 KB）',
      fs_grep: '按关键词检索源码（≤60 条）',
      fs_find: '按文件名 / 路径模式查找文件（≤80 条）',
      fs_ls: '列出目录结构（≤200 项）',
    },
  },
  {
    key: 'write',
    label: '写入',
    danger: true,
    names: ['ki_store', 'ki_bulk_store', 'ki_sync_relation', 'ki_bulk_sync_relation', 'ki_edit_relation', 'ki_group_create', 'ki_memory'],
    descs: {
      ki_store: '写入向量',
      ki_bulk_store: '批量写入向量',
      ki_sync_relation: '写入 / 更新关系与 KB 内容',
      ki_bulk_sync_relation: '批量写入关系',
      ki_edit_relation: '编辑既有关系（覆盖原内容）',
      ki_group_create: '在 Group 树中新建节点',
      ki_memory: '记忆增删改（create/update/delete，写入成功返回记忆页链接）',
    },
  },
  {
    key: 'delete',
    label: '删除',
    danger: true,
    names: ['ki_delete_relation', 'ki_group_delete_empty'],
    descs: {
      ki_delete_relation: '删除关系及其关联数据',
      ki_group_delete_empty: '删除空 Group 节点（非空请用 CLI ki group delete）',
    },
  },
];

/** 全部合法工具名（校验用；顺序按分组展开） */
export const MCP_TOOL_NAMES: readonly string[] = MCP_TOOL_GROUPS.flatMap((g) => [...g.names]);

// ─── AI 分析专属工具分组（REQ-20261113-003 · S-01）────────
//
// 2026-11-18：轮次 / 文件数预算整体取消（用户拍板"直接取消"），
// 仅保留 `analysis-runner` 内硬编码的 90s 总超时作为防挂死兜底 —— 不可配、不进设置页。

export interface AnalysisToolGroup {
  key: 'code-read' | 'kb-read' | 'kb-write';
  label: string;
  names: readonly string[];
  /**
   * 整套开关（2026-12-11 · 事件 #143）：与 `McpToolGroup.atomic` 同义 ——
   * `code-read` 的四个 `fs_*` 互为导航，页面只暴露一个组开关，不允许半开。
   */
  atomic?: boolean;
  descs: Readonly<Record<string, string>>;
  /**
   * 危险组：**默认关闭**，开启需在设置页二次确认（REQ-20261123-004）。
   *
   * 缺省（undefined）= 只读组，默认开启。与对话侧 `MCP_TOOL_GROUPS.danger` 同义，
   * 前端据此渲染危险色与「危险 · 默认关」。
   */
  danger?: boolean;
}

/**
 * 「AI 分析」专属工具分组。
 *
 * ⚠️ `fs_*` 在「AI 分析」与「AI 对话」**各自独立开关**（REQ-20261127-001）：
 *    分析侧在本清单的 `code-read` 组；对话侧在 `MCP_TOOL_GROUPS` 的 `code` 组。
 *    两侧共用同一条目实现（`chat/code-tools.ts`），但开关互不影响；`/mcp` 仍不注册。
 *
 * ⚠️ `kb-write` 是**危险组**（REQ-20261123-004，2026-11-23 拍板）：默认关闭、开启需确认。
 *    默认值由 `danger` 决定（见 `analysisToolDefaultOn`），前端与两个 runner 都按
 *    「缺键 ⇒ 组默认」判定 —— **改任何一处都会让存量配置静默获得/丢失写权限**。
 *    刻意**不登记** `ki_delete_relation` / `ki_group_delete_empty`（分析任务无删除闭环）、
 *    `ki_bulk_store`（入参为任意本地路径，需先加白名单）、`ki_edit_relation`
 *    （finish 异步需轮询，易改坏长文档），理由见 REQ-20261123-004 §4。
 */
export const ANALYSIS_TOOL_GROUPS: readonly AnalysisToolGroup[] = [
  {
    key: 'code-read',
    label: '源码只读（分析）',
    names: ['fs_read', 'fs_grep', 'fs_find', 'fs_ls'],
    // 事件 #143：与分析侧其它只读组不同，这四个工具是一套能力，页面只给一个组开关
    atomic: true,
    descs: {
      fs_read: '读取目标目录下代码片段（≤200 行 / 64 KB）',
      fs_grep: '按正则关键词检索目标目录源码（≤60 条）',
      fs_find: '按文件名 / 路径模式查找文件（≤80 条）',
      fs_ls: '列出目录结构（≤200 项）',
    },
  },
  {
    key: 'kb-read',
    label: '知识库只读（按需读取上下文关联 / 参考文档）',
    names: ['ki_get_module_info', 'ki_get_image', 'ki_search', 'ki_group_list', 'ki_tag_list'],
    descs: {
      ki_get_module_info: '按 group 与文档名读取知识库正文',
      // 2026-11-23（REQ-20261123-008）：读文档后按 images[].ref 取图，让分析也能看到图里的内容
      ki_get_image: '查看文档中图片的实际内容（按 images 清单取图）',
      ki_search: '混合 / 全文检索知识库补充上下文',
      ki_group_list: '查看 Group 树结构与文档清单',
      ki_tag_list: '查看知识库标签',
    },
  },
  {
    key: 'kb-write',
    label: '写入（改动事件所在知识库）',
    danger: true,
    names: ['ki_store', 'ki_sync_relation', 'ki_bulk_sync_relation', 'ki_group_create'],
    descs: {
      ki_store: '写入向量索引（仅索引，不生成文档）',
      ki_sync_relation: '写入 / 更新文档与索引',
      ki_bulk_sync_relation: '批量写入多条文档',
      ki_group_create: '在 Group 树中新建节点',
    },
  },
];

export const ANALYSIS_TOOL_NAMES: readonly string[] = ANALYSIS_TOOL_GROUPS.flatMap((g) => [...g.names]);

/** 分析域的危险（写入）工具名 —— 执行层据此打步骤标记，前端据此渲染危险组 */
export const ANALYSIS_WRITE_TOOL_NAMES: readonly string[] = (
  ANALYSIS_TOOL_GROUPS.find((g) => g.key === 'kb-write')?.names ?? []
);

/**
 * 某工具在分析域的**默认开关**：危险组默认关，其余默认开。
 *
 * ★ 这是「缺键」语义的唯一来源：`normalizeAnalysisSection` 用它做基线，执行层在
 *   `tools` 缺键时也按它判定。历史上这里是「遍历全部工具名置 true」，新增写工具时
 *   会让**存量配置在升级后静默获得写权限** —— 改这里等于改所有旧配置的默认行为，
 *   必须配 `test/chat/prompt-config.test.ts` 的「旧配置升级后写工具为关」用例。
 */
export function analysisToolDefaultOn(name: string): boolean {
  const group = ANALYSIS_TOOL_GROUPS.find((g) => g.names.includes(name));
  return group ? group.danger !== true : false;
}

function defaultAnalysisTools(): Record<string, boolean> {
  const out: Record<string, boolean> = {};
  for (const name of ANALYSIS_TOOL_NAMES) out[name] = analysisToolDefaultOn(name);
  return out;
}



// ─── AI 查找专属工具分组（REQ-20261116-005）──────────────
//
// 2026-11-18：轮次 / 候选数预算整体取消；
// 2026-12-22：事件「AI 查找」与 `ki_recall` 共用 `find.timeoutMs`（默认 60s，与部署级 cap 取 min）。

/**
 * 「AI 查找」专属工具分组：知识库只读五件套。
 *
 * 🔴 刻意**不含** `fs_*`：文件工具属「AI 分析」专属，2026-11-16 需求明确本期不做。
 *    把 `fs_*` 放进查找面 = 给"检索候选文档"这个场景开一个读任意目录的口子。
 *
 * 2026-11-25（Q2 拍板）：补上 `ki_scope_list` —— 此前只有 `ki_recall` 侧固定多启它，
 * 页面只显示 4 个，用户看到的与实际被调用的不一致。放进本域后两条链路共用同一份工具开关，
 * 该工具也成为「模型自选 scope」时唯一能查有哪些库可用的入口。
 */
export const FIND_TOOL_GROUPS: readonly AnalysisToolGroup[] = [
  {
    key: 'kb-read',
    label: '知识库只读',
    names: ['ki_search', 'ki_get_module_info', 'ki_group_list', 'ki_scope_list', 'ki_tag_list'],
    descs: {
      ki_search: '混合 / 全文检索知识库',
      ki_get_module_info: '按 group 与文档名读取正文',
      ki_group_list: '查看 Group 树结构与文档清单',
      ki_scope_list: '列出可用知识库（换库前确认有哪些）',
      ki_tag_list: '查看知识库标签',
    },
  },
];

export const FIND_TOOL_NAMES: readonly string[] = FIND_TOOL_GROUPS.flatMap((g) => [...g.names]);

function defaultFindTools(): Record<string, boolean> {
  const out: Record<string, boolean> = {};
  for (const name of FIND_TOOL_NAMES) out[name] = true;
  return out;
}

// ─── AI 预取内核预算（非用户配置项）──────────────

/*
 * 2026-11-25（用户拍板）：
 *   · A 方案 —— 此处原先的独立「AI 预取配置域」（含 `RECALL_TOOL_GROUPS` / `RECALL_LOCKED_TOOL_NAMES`
 *     与轮次、字符上下界）已删除；页面「AI 查找」与 MCP `ki_recall` 共用 `find` 域，
 *     工具集取 `FIND_TOOL_GROUPS`。
 *   · Q1 —— 工具调用次数**替代**轮次成为唯一预算；轮次不再可配，降级为防死循环的安全阀
 *     （模型不调工具时会自然结束，真正收口靠次数上限）。
 *   · G3 —— 轮次与单次工具结果字符保持内核内部值，**不纳入** find 域；界面写明「内部预算，不可配」。
 */

/**
 * 预取的轮次安全阀（**不是预算**）。
 *
 * 唯一预算是工具调用次数（find.maxToolCalls，默认 15）：模型调满次数后内核即收口；
 * 模型不再发起工具调用时也会自然结束。这个值只用于防「模型反复空转」的死循环兜底。
 */
export const RECALL_ROUNDS_SAFETY_CAP = 30;
/** 单次工具结果字符上限（内部值，≈ 一篇常规正文；预取侧 8000、查找侧 10000，未共享的理由见上） */
export const RECALL_DEFAULT_TOOL_CHARS = 8000;

/** 默认开关：只读全开，写入/删除全关（危险工具默认不可见） */
function defaultTools(): Record<string, boolean> {
  const out: Record<string, boolean> = {};
  for (const g of MCP_TOOL_GROUPS) for (const n of g.names) out[n] = !g.danger;
  return out;
}

// ─── 类型 ─────────────────────────────────────────────

export interface PromptSkill {
  id: string;
  name: string;
  /**
   * 规范描述（SKILL.md 的 description）：AI 判断"要不要加载这个 skill"的**唯一依据**，
   * 也是目录（恒注入）里展示的内容。
   *
   * · 上限 `SKILL_DESC_MAX_CHARS`；建议 ≤`SKILL_DESC_SUGGESTED_CHARS`
   * · **旧配置缺该字段 → 空串**（不报错）：目录回退「正文摘要」，兼容护栏 #2/#6
   */
  description: string;
  content: string;
  /** 内置条目：**不可删除**（可禁用、可改内容、可恢复默认内容） */
  builtin: boolean;
  enabled: boolean;
  /** 内置条目是否被改过；语义同 `CapabilityPrompt.edited`（2026-11-19） */
  edited?: boolean;
  /** 最后修改时间（ISO）；未改过时等于内置默认时间戳 */
  at: string;
}

export interface PromptConfig {
  version: 1;
  prompt: { content: string; at: string };
  skills: PromptSkill[];
  /** 工具名 → 是否暴露给 AI（批次 2 生效；本批只存） */
  tools: Record<string, boolean>;
  /**
   * **用户覆盖的上下文上限**（字符数，REQ-20261014-001）。
   *
   * ⚠️ 语义是"覆盖"而非"配置本体"，三级优先链的**第一级**：
   *   本字段 → `~/.ki/config.yaml` 的 `llm.contextChars`（**部署默认**）→ 内置 1000K。
   *
   * · **缺省（undefined）= 未覆盖** ⇒ 前端「恢复默认」= **删掉本字段**（回到部署默认），
   *   而不是写死 1000K —— 运维把默认设成 500K 时，"恢复默认"就该回到 500K。
   * · 为什么单独存这里、不写 `config.yaml`：`config.yaml` 是**运维级**配置（含 apiKey / 模型 /
   *   scope，且是 yaml 整文件重写、会丢手写注释），对话配置是**产品级**配置；两者的
   *   责任人与变更频率都不同，混在一起会让"界面上的一次点击"写出运维级文件的 diff。
   *
   * ⚠️ 本字段同样受 `readPromptConfig` 的「**任一字段非法 → 整体回退默认**」语义约束：
   *   手工把 JSON 里的它改成非整数，会让**整个**对话配置（含提示词与 skill）在界面上显示为默认
   *   （磁盘内容仍在，仅读取时回退，`issue` 会透出）。该事实由
   *   `test/chat/context-limit-config.test.ts` ⑨ 钉住 —— 改这条语义前先看那组用例。
   */
  contextChars?: number;
  /**
   * **用户覆盖的工具返回字符上限**（REQ-20261015-001）。
   *
   * ⚠️ 与 `contextChars` 同语义：本字段是**用户覆盖值**，缺省 = 未覆盖 → 内置
   * `CHAT_BUDGET.maxToolResponseChars`（10000）；界面改的值**只存本文件**、不写 `config.yaml`（D1 裁决）。
   */
  toolResponseChars?: number;
  /**
   * **用户覆盖的检索条数默认值**（REQ-20261015-001）。
   *
   * 语义边界：它是「AI 未传 `limit` 时使用的条数」，**不是上限** ——
   * 上限是代码常量 `CHAT_BUDGET.maxHitsPerCallHardMax`（50，AI 可在 1–50 内自主传值）。
   * 缺省 = 未覆盖 → 内置 `CHAT_BUDGET.maxHitsPerCall`（5）。
   */
  searchHitsPerCall?: number;
  /**
   * **用户覆盖的思考级别**（REQ-20261016-001 · OpenAI 通用协议纯透传）。
   *
   * 三级链第一级：本值 → `config.yaml` 的 `llm.reasoningEffort`（部署默认档）→ **不下发**。
   * 缺省 = 未覆盖（**不是空串**）；面板的「跟随模型默认」等价于**删除本字段**（设计 §5 决策 3）。
   *
   * ⚠️ **读取宽松 / 保存严格**（设计 §5 决策 7）：本字段非法时（读取路径）**只忽略它**并透出 `issue`，
   *    **不触发**"任一字段非法 → 整份回退默认" —— 避免一个可选增强字段的笔误把提示词 / skill /
   *    工具开关一起显示成默认值（磁盘内容其实未变）。
   */
  reasoningEffort?: string;
  /**
   * **能力级提示词 · AI 分析**（2026-11-15）。
   *
   * ⚠️ **当前没有任何消费方**：事件页的「AI 分析」仍是方案说明弹窗（无后端调用）。
   *    本字段只为"提前设计"存在，改了**不产生行为** —— 界面必须如实标注「未接入」，
   *    不得显示成已生效（检查点 F1）。
   * 缺省 = 未覆盖 → 用 `DEFAULT_ANALYSIS_PROMPT`（`defaultPromptConfig()` 已填入，故读取后恒有值）。
   */
  analysisPrompt?: CapabilityPrompt;
  /**
   * **能力级提示词 · AI 查找**（2026-11-15）。
   *
   * @deprecated 2026-11-16（REQ-20261116-005）起由 `find.prompt` 取代。
   *   保留仅为**读取兼容**：老配置只有本字段时，读取路径把它迁移为 `find.prompt` 并写 `softNotes`；
   *   写入路径不再产出本字段（统一写 `find`），避免双写漂移。
   */
  findPrompt?: CapabilityPrompt;
  /**
   * **AI 分析独立配置域**（REQ-20261113-003 · S-01）。
   *
   * 与「AI 对话」物理隔离：各自拥有独立的提示词、Skill、预算、思考级别与只读工具开关，
   * 以及全局兜底 / 按 scope 映射的目标代码目录配置。
   */
  analysis?: AnalysisConfig;
  /**
   * **AI 查找独立配置域**（REQ-20261116-005）。
   *
   * 缺失时的口径：读取路径从 `defaultPromptConfig()` 出发归一化（`normalizePromptConfig`
   * 的 `out` 初值即默认配置），因此 **GET 恒有本字段** —— 磁盘没有该域时它就是
   * `defaultFindConfig()` 的内容，**不报 issue**（报 issue 会触发「任一字段非法 → 整份
   * 回退默认」，把对话提示词 / skill / 工具一起显示成默认值）。
   *
   * 域**内**字段非法时同理：只忽略该项并写 `softNotes`（`findSoft`），其余照常读取。
   * 老字段 `findPrompt` 存在时承接为 `find.prompt`，优先级低于 `find`。
   */
  find?: FindConfig;
  /** **AI 沉淀独立配置域**（REQ-20261208-001）；缺失时读取按 `defaultSinkConfig()` 补齐 */
  sink?: SinkConfig;
  /**
   * **「AI 资源」共用配置域**（2026-12-14）：代码目录 + 关联知识库。
   *
   * 缺失时的口径：读取路径从 `defaultPromptConfig()` 出发归一化，并在 `shared` 缺省且
   * `analysis` 带旧字段时**抬升迁移**（见 `normalizePromptConfig`），因此 GET 恒有本字段。
   * 所有消费方（对话 / 分析 / 追问 / 沉淀 / MCP）一律读这里，不读 `analysis.*`。
   */
  shared?: SharedConfig;
}

/**
 * 按 scope 的代码目录映射。
 *
 * ⚠️ 2026-12-14 起**没有"默认目录"兜底**（用户拍板）：未映射的 scope 就是没有可读根，
 * 读取方拿到 null 后按各自口径报「未配置」——不再有"所有库都指向同一个仓库"的隐式行为。
 * 旧配置里的 `defaultDir` 读取时静默忽略（不报 issue），保存时不再写出。
 */
export interface AnalysisTargetConfig {
  byScope: Record<string, string>;
}

/**
 * 一条知识库关联边（单向），2026-12-02（REQ-20261201-002）。
 *
 * ⚠️ 语义是**候选提示**：只进系统提示让 AI 自己判断要不要跨库，
 *    **绝不并入默认检索范围**（那是 2026-11-25 删掉的 `find.ranges` 的做法）。
 * `from` / `to` 均为物理库名，不得是视图名；`(from, to)` 唯一。
 */
export interface ScopeLink {
  /** 源库（出边所属） */
  from: string;
  /** 目标库（被关联方）；不得等于 `from`，不得是视图 */
  to: string;
  /** 人类填写的「什么场景该查它」，原样交给 AI；必填，建议 ≤ 120 字 */
  description: string;
  /** 最后修改时间（ISO 8601） */
  at: string;
}

/** 分析前预取的配置：`limit` 是交给 `ki_recall` 的候选条数上限 */
export interface AnalysisRecallConfig {
  enabled: boolean;
  limit: number;
}

export const ANALYSIS_RECALL_DEFAULT_LIMIT = 5;

/**
 * 「目录描述」生成的默认提示词（2026-12-14 · R2）。
 *
 * 约束都来自实测教训：
 * · 只让模型看**目录结构摘要**（不给全仓正文），否则它会开始"讲代码"而不是"讲目录"；
 * · 明确禁止编造不存在的目录 / 文件（摘要里没有的一律不许写）；
 * · 输出必须是无围栏的 markdown 正文 —— 保存进知识库的是正文本身，带 ``` 会污染渲染。
 */
export const DEFAULT_DIR_AGENTS_PROMPT = `你是一个代码仓库的"目录说明书"编写者。根据给定的目录结构摘要（以及可选的人工指令），写一份给 AI 助手看的 KIAGENTS.md。

写作要求：
- 用简体中文，纯 markdown 正文，**不要**用 \`\`\` 围栏包裹整篇；
- 依次写：这个目录是什么、目录结构（只列摘要里真实出现的路径）、各部分职责、改动时先看哪里、明显的地雷或约定；
- 只写摘要里**真实存在**的路径，绝不编造文件或目录；信息不足的地方写"未确认"，不要猜；
- 不要复制大段源码，不要写安装步骤，不要写与本目录无关的通用建议；
- 总长控制在 800 字以内（上限 1500 字），用短句与列表。`;

export interface AnalysisConfig {
  /**
   * @deprecated 2026-12-14 起**唯一权威是 `SharedConfig.targetDirs`**。
   *   本字段只作为**保存时的镜像**存在（见 `savePromptConfig` 的双写），用途只有一个：
   *   回滚到旧版本时它仍能读到目录配置，不至于"降级即丢配置"。
   *   读取方一律走 `resolveSharedTargetDirs()` / `resolveAiResources()`，不要再直接读本字段。
   */
  targetDirs?: AnalysisTargetConfig;
  prompt: CapabilityPrompt;
  skills: PromptSkill[];
  tools: Record<string, boolean>;
  /**
   * 分析前知识库预取（2026-11-19）。
   *
   * 由**程序**在开始分析前调一次 `ki_recall`，把它返回的「建议先读哪几篇 + 整体结论」
   * 塞进上下文；模型看不到也调不到这个工具（不是工具面成员），所以没有递归风险。
   * 预取失败（模型不可用 / 未确认外发 / 超时）不阻塞分析，只记一条过程步骤。
   *
   * 缺省 `{ enabled: true, limit: 5 }`；旧配置缺该键时按缺省处理。
   */
  recall: AnalysisRecallConfig;
  /**
   * 思考级别。
   *
   * ⚠️ 2026-11-18：原 `maxRounds` / `maxFiles` 两项预算已**整体取消**，
   *    旧配置里的这两个键读取时静默忽略（轮次与文件数不再设限，超时由内部 90s 兜底）。
   */
  reasoningEffort?: string;
  /**
   * 知识库关联边表（2026-12-02 · REQ-20261201-002）。
   *
   * @deprecated 2026-12-14 起**唯一权威是 `SharedConfig.scopeLinks`**；本字段只是保存时的
   *   **镜像**（双写），供旧版本回滚读取。读取方走 `resolveSharedScopeLinks()`。
   *
   * ⚠️ 读取走**软通道**：任一条非法只忽略该条并写 `softNotes`，**不触发整份回退默认**
   *    （否则一条手改坏的边会把提示词 / skill / 工具开关一起打回默认值）。
   * ⚠️ **读取兼容 ≠ 保存保留**：旧版本能读新文件不报错，但它保存时是整份重写且以自身
   *    白名单为准，`shared` 会被丢弃 —— 这就是本镜像存在的理由。回滚前仍建议备份
   *    `prompt-config.json`（镜像只能保住这两项，保不住新版本写入的其它新字段）。
   */
  scopeLinks?: ScopeLink[];
}

/** 关联资源目录的单项配置 */
export interface SharedResourceEntry {
  /** 资源名：同时是知识库 group 名与 fs_* 的 root 标签 */
  name: string;
  /** 目录绝对路径 */
  dir: string;
}

/** 单个库的关联资源数量上限（再多就该拆库或收敛映射） */
export const SHARED_RESOURCES_PER_SCOPE_MAX = 10;

/**
 * **「AI 资源」共用配置域**（2026-12-14）。
 *
 * ═══ 为什么独立成域 ═══
 * 这两项对**所有** AI 能力都生效（对话 / 分析 / 追问 / 沉淀 / MCP `ki_ask` 的 `read_source`），
 * 不是某个能力的专属配置。历史上它们寄居在 `analysis` 域（`analysis.targetDirs` /
 * `analysis.scopeLinks`）—— 那是"分析先做、其它能力后来复用"的产物，导致界面上被误读成
 * 「AI 分析 → 代码目录」。搬家后：配置写入 `shared`，`analysis.*` 保留同名镜像。
 *
 * ═══ 回滚兼容（改动前必读）═══
 * 旧版本**不认识** `shared` 键：读取时静默忽略（不报 issue、不整份回退），但保存时整份重写，
 * 会把 `shared` 丢掉。因此 `savePromptConfig` **双写** `analysis.targetDirs` / `analysis.scopeLinks`
 * 作为镜像，让旧版本回滚后仍能读到同一份值。镜像不是第二事实源 —— 它由 `shared` 单向派生。
 */
/**
 * 「AI 资源」模型配置条目（`shared.models[]`，2026-12-17 · REQ-20261217-001）。
 *
 * **只覆盖模型本体字段**：思考级别（`reasoningEffort` / `reasoningEfforts`）**不进本条目** ——
 * 它由「AI 资源」域按能力单独配置，且三条后台链路的取源已统一到 `resolveEffectiveLlm`；
 * 一旦往本条目加该字段，必须同步改全部装配点（有锚点测试挡着，见 model-config-override）。
 *
 * 列表可多条，由 `shared.activeModelId` 指定「启用中」的那条（同一时刻至多一条生效）；
 * 未指定 → 回落 `config.yaml` 的 `llm` 段（部署默认）→ 内置默认。
 * `apiKey` 支持 `${ENV_VAR}`；GET 响应永远脱敏（不回传明文）。
 */
export interface SharedModelEntry {
  /** 稳定主键（前端生成；「启用中」指向它、编辑后按它沿用既有 apiKey） */
  id: string;
  /** 模型ID（API 的 `model` 字段；也是列表显示名 —— 名称默认与模型ID一致） */
  model: string;
  /** 模型地址（OpenAI 兼容） */
  baseURL: string;
  /** API 密钥（缺省 = 沿用部署默认的密钥 / 该条既有密钥） */
  apiKey?: string;
  contextChars?: number;
  requestTimeoutMs?: number;
  maxTokens?: number;
  temperature?: number;
  supportsTools?: boolean;
  supportsImages?: boolean;
  maxImagesPerMessage?: number;
  maxImageBytes?: number;
}

/** 模型列表条数上限（与关联资源同量级：够用即可，防止配置膨胀） */
export const SHARED_MODELS_MAX = 20;

export interface SharedConfig {
  /** 可读代码目录（按 scope 映射）；语义与旧 `analysis.targetDirs` 完全一致 */
  targetDirs: AnalysisTargetConfig;
  /**
   * 目录映射来源（2026-12-25）：`scope → 'web' | 'cli'`。
   * 仅用于展示「写入方式」（Web 页面写入 / ki-client 远程写入）；缺省 = 来源未记录（旧数据）。
   */
  targetDirSources?: Record<string, 'web' | 'cli'>;
  /** 模型配置列表（2026-12-17 · REQ-20261217-001）；缺省 = 没有界面模型 */
  models?: SharedModelEntry[];
  /** 启用中的模型条目 id（缺省 = 回落 config.yaml 的 llm 段） */
  activeModelId?: string;
  /**
   * **关联资源目录**（2026-12-14 · R3）：一个库除主目录外可再挂多个「参考目录」，
   * 每个带一个资源名（= 知识库 group 名，描述落 `<资源名>/KIAGENTS.md`）。
   *
   * 与 `targetDirs.byScope` 的关系：主目录仍是"这个库自己在哪"，资源是"这个库还要参考哪些目录"；
   * 两者都进可读根，共享 `MAX_CODE_ROOTS` 额度。
   */
  resources?: Record<string, SharedResourceEntry[]>;
  /**
   * **目录描述生成提示词**（R2 的 AI 生成/修改，2026-12-14）。
   *
   * **缺省 = 不落盘**：生成时才回退 `DEFAULT_DIR_AGENTS_PROMPT`。
   * 为什么默认不下发：本能力暂无编辑入口，默认值一旦随配置写盘，后续改进默认文案
   * 就再也落不到老安装上（表现为"内置提示词永远停在上个版本"）。
   * 与其它能力提示词同口径：上限 `CAPABILITY_PROMPT_MAX_CHARS`，只影响生成，不影响已保存的描述。
   */
  prompt?: CapabilityPrompt;
  /** 知识库关联边表；缺省 = 没有关联 */
  scopeLinks?: ScopeLink[];
}

/**
 * **AI 沉淀独立配置域**（REQ-20261208-001 · S-05）。
 *
 * 与 `analysis` / `find` 同级、物理独立：沉淀有自己的提示词、工具分组、自动开关与删除确认开关。
 * 缺省（磁盘没有该域）由 `defaultSinkConfig()` 补齐，**不报 issue** —— 报 issue 会触发
 * 「任一字段非法 → 整份回退默认」，把对话/分析/查找的配置一起打回内置值。
 */
export interface SinkConfig {
  /** 用户可改的提示词；输出协议由代码追加，改提示词改不坏协议 */
  prompt: CapabilityPrompt;
  /**
   * 工具开关（**工具名 → 是否可用**，默认全开）。
   *
   * ★ 2026-12-08 返工：配置粒度与「AI 对话 / AI 分析 / AI 查找」对齐为**单个工具** ——
   *   分组（`SINK_TOOL_GROUPS`）只用于界面分组标题，不再承载开关状态。
   *   旧配置的 `toolGroups` 仍然**可读**（按组 false 展开成组内工具 false），
   *   但保存时只写 `tools`，避免双写漂移。
   */
  tools: Record<string, boolean>;
  /** 事件关闭后自动沉淀（全局唯一开关，默认开） */
  autoRun: boolean;
  /** 删除是否要人工确认（默认开；关闭也只对护栏全过的候选生效） */
  confirmDelete: boolean;
}

export const SINK_TOOL_GROUP_KEYS = ['fs', 'kb-read', 'wiki-write', 'event-edit', 'delete'] as const;
export type SinkToolGroupKey = (typeof SINK_TOOL_GROUP_KEYS)[number];

/** 五组工具：`tools` 是该组包含的工具名（与实现里的工具名一一对应） */
export const SINK_TOOL_GROUPS: Record<SinkToolGroupKey, { label: string; description: string; tools: readonly string[]; atomic?: boolean }> = {
  fs: {
    label: '源码只读',
    description: '读事件相关源码（可选：未配置代码目录时不生效）',
    tools: ['fs_read', 'fs_grep', 'fs_find', 'fs_ls'],
    // 事件 #143：与对话 / 分析同口径 —— 四个 fs_* 一套能力，只给一个组开关
    atomic: true,
  },
  'kb-read': {
    label: '知识库检索',
    description: '检索与读取知识库文档（沉淀的证据来源）',
    tools: ['ki_search', 'ki_get_module_info', 'ki_group_list', 'ki_tag_list', 'ki_get_image'],
  },
  'wiki-write': {
    label: '写入沉淀 wiki',
    description: '写沉淀 wiki、原地修正过期旧文档与新建分组',
    tools: ['ki_sync_relation', 'ki_group_create'],
  },
  'event-edit': {
    label: '事件绑定编辑',
    description: '增删本事件的关联/参考文档（关闭后经旁路）',
    tools: ['ki_event_edit'],
  },
  delete: {
    label: '提出删除',
    description: '只提议删除，进待确认列表；不会物理删除',
    tools: ['ki_sink_delete'],
  },
};

/** 各工具的界面说明（与对话/分析的「一行工具」观感对齐；SSOT 在此，前端只读） */
export const SINK_TOOL_DESCRIPTIONS: Record<string, string> = {
  fs_read: '读取目标目录下代码片段（≤200 行 / 64 KB）',
  fs_grep: '按正则关键词检索源码（≤60 条）',
  fs_find: '按文件名 / 路径模式查找文件（≤80 条）',
  fs_ls: '列出目录结构（≤200 项）',
  ki_search: '混合 / 全文检索知识库补充上下文',
  ki_get_module_info: '按 group 与文档名读取知识库正文',
  ki_group_list: '查看 Group 树结构与文档清单',
  ki_tag_list: '查看知识库标签',
  ki_get_image: '查看文档内图片的实际内容',
  ki_sync_relation: '写入 / 更新目标库文档：新建沉淀 wiki，或原地修正过期旧文档',
  ki_group_create: '在沉淀库内新建分组',
  ki_event_edit: '增删本事件的关联 / 参考文档（关闭后经旁路）',
  ki_sink_delete: '提出删除（进待确认列表；不会物理删除）',
};

/** 全部沉淀工具的扁平清单（默认全开；分组见 `SINK_TOOL_GROUPS`） */
export const SINK_ALL_TOOL_NAMES: readonly string[] = SINK_TOOL_GROUP_KEYS.flatMap(
  (key) => SINK_TOOL_GROUPS[key].tools,
);

/**
 * 旧版内置沉淀提示词（2026-12-24 前的内置默认）。
 *
 * 用途仅限 `applyBuiltinRefresh` 识别「历史配置无 `edited` 字段、但正文从未被用户改过」的内置快照
 * 并自动升级到新默认：本版旧文案「1. 只写 1 篇独立 wiki」与「4. 删除或改写…」字面冲突，
 * 导致模型面对部分过期的旧文档时只另起一篇写「以本条为准」，既不原地改写也不调 `ki_sink_delete`
 * （事件 #4 真机实证，跟踪事件 #9）。用户自定义过的正文不在此列表中，不会被覆盖。
 */
export const LEGACY_DEFAULT_SINK_PROMPT_V1 = [
  '你是知识库的事件沉淀助手。事件已收口，请判断它的结论是否值得写进**永久 wiki**，并整理相关文档。',
  '',
  '判断门槛：值得沉淀 = 有可复用的结论（根因 / 方案 / 决策 / 踩坑），且对未来检索有价值。',
  '纯配置变更、一次性操作、没有明确结论的事件可以 skip，并在 reason 里说清理由。',
  '',
  '写入要求：',
  '1. 只写 1 篇独立 wiki：首段是事件摘要，随后结论、证据链、关键代码位置、来源文档、时间。',
  '2. 不粘贴大段代码；引用文档用 group/name。',
  '3. 证据只能来自本轮读到的内容，不得编造路径、结论或文档名。',
  '4. hidden（阶段不可检索）≠ 过时；删除或改写必须有内容证据，不能只写「搜不到」。',
  '5. 被其他事件引用的文档只解绑、不删除；数据源文档只读。',
].join('\n');

/** 已知的历史内置沉淀提示词清单（仅供未标 `edited` 的快照识别升级，绝不覆盖用户自定义文案） */
export const LEGACY_DEFAULT_SINK_PROMPTS: readonly string[] = [LEGACY_DEFAULT_SINK_PROMPT_V1];

/** 内置沉淀提示词（用户可在设置页覆盖） */
export const DEFAULT_SINK_PROMPT = [
  '你是知识库的事件沉淀助手。事件已收口，请把可复用结论写进永久 wiki，并把因本次结论而过期或错误的已有文档一并改掉。',
  '',
  '判断门槛：值得沉淀 = 有可复用的结论（根因 / 方案 / 决策 / 踩坑），且对未来检索有价值。',
  '纯配置变更、一次性操作、没有明确结论的事件可以 skip，并在 reason 里说清理由。',
  '',
  '写入与维护要求：',
  '1. 新建沉淀 wiki 限 1 篇（写到沉淀落点的独立 wiki：首段事件摘要，随后结论、证据链、关键代码位置、来源文档、时间）。「只新建 1 篇」只限制新建沉淀 wiki 的数量，不限制你原地改写库里已有的旧文档。',
  '2. 发现已有文档的结论被本次结果推翻或部分过期时，必须先用工具直接处置旧文档，而不是只在新 wiki 里写一句「以本条为准」：',
  '   - 部分过期（只有个别结论失效，其余内容仍有效）**且该旧文档就在本次落点库内**：先用 `ki_get_module_info` 读全文，再用 `ki_sync_relation` 把改写后的完整正文写回原 group 和原 relation（保留仍有效的段落、更新失效结论）。',
  '   - 整篇失效或重复、没有保留价值：调用 `ki_sink_delete` 提议删除（scope 填旧文档实际所在库名，reason 写清被哪条结论取代的内容证据）。默认只进「待确认删除」列表由用户勾选确认，不会当场删掉。',
  '3. 只有旧文档确实不能直接原地改写时，才在新 wiki 里注明旧结论已失效，并在 reason 里说明原因：① 旧文档不在本次落点库内（`ki_sync_relation` 只能写落点库，跨库旧文档不要对它写同名副本）；② 数据源托管 `isImported`、目标库只读或无 wiki 回写目录（写/删工具会直接拒绝）。',
  '4. 不粘贴大段代码；引用文档用 group/name。证据只能来自本轮读到的内容，不得编造路径、结论或文档名。',
  '5. hidden（阶段不可检索）≠ 过时；删除或改写必须有内容证据，不能只写「搜不到」。',
  '6. 「被其他事件引用的文档只解绑、不删除」只限制删除动作：被其他事件引用的普通记忆文档不要整篇删（调 `ki_sink_delete` 也只会解绑本事件引用），但其中过期的正文仍可用 `ki_sync_relation` 原地修正；数据源托管文档（`isImported`）才既不能删也不能改。',
].join('\n');

/**
 * **AI 查找独立配置域**（REQ-20261116-005），与 `analysis` 同级、物理独立。
 *
 * ⚠️ 2026-11-25（批 3）：原 `ranges`（检索范围静态白名单）已**删除** ——
 *    模型现在可以按问题自己换库 / 换视图（逐次鉴权），静态白名单既多余又容易与授权漂移。
 *    查找的起点恒为「事件所在库」，实际用过哪些库见过程面板的 steps。
 */
export interface FindConfig {
  /** 检索定位提示词（深度通道注入；快速通道不读） */
  prompt: CapabilityPrompt;
  /** AI 查找专属 skill（与对话 / 分析的 skill 互相独立） */
  skills: PromptSkill[];
  /** 工具名 → 是否暴露；键必须是 `FIND_TOOL_GROUPS` 展开后的名字 */
  tools: Record<string, boolean>;
  /**
   * 思考级别（三级链同 analysis）。
   *
   * ⚠️ 2026-11-18：原 `maxRounds` / `maxCandidates` 两项预算已取消，旧键读取时静默忽略。
   */
  reasoningEffort?: string;
  /**
   * **单次查找允许 AI 调用工具的次数上限**（2026-11-19）。
   *
   * 语义：一次查找请求内**实际执行**的工具调用总数（检索 / 读正文 / 列树 / 列标签合计），
   *     计数口径与过程面板的 `metrics.calls` 同源（内核 `toolTrace.length`）；
   *     **不是轮次**（轮次仍由 `deep-find-core` 内部固定），**不是跨请求频率额度**。
   *
   * **恒有上限，没有"不限制"**（2026-11-19 用户拍板）：缺省按 `FIND_DEFAULT_TOOL_CALLS`（15）算 ——
   * 读取路径补齐缺字段，运行期内核再兜一次（手改坏配置也不会退化成无限调用）。
   * 同一份数会写进系统提示词，让模型提前规划调用顺序。
   */
  maxToolCalls?: number;
  /**
   * **单次运行硬超时（毫秒）**（2026-11-25 用户拍板，默认 60s）。
   *
   * 语义：一次「AI 查找」或一次 MCP `ki_recall` 从开始到收口的硬上限 ——
   * 超时即中断并如实回报（`RECALL_TIMEOUT` / 查找侧 partial），**不会静默返回空结论**。
   *
   * 为什么放进 find 域：两个入口本就是同一份配置；此前超时只在 `config.yaml` 的
   * `recall.hardTimeoutMs`（1000~45000 硬顶）里，用户既看不到也调不动，而唯一的预算是
   * 工具调用次数（默认 15 次），两者天生顶牛 → 真机出现过 `RECALL_TIMEOUT`。
   *
   * 与 `config.recall.hardTimeoutMs` 的关系：后者降级为**部署级上限（cap）**，
   * 实际生效 = `min(find.timeoutMs, cap)` —— 运维仍可一刀压住，用户在小范围内自调。
   */
  timeoutMs?: number;
  /**
   * **新建事件后自动查找并自动加入参考文档**（2026-12-10，默认开）。
   *
   * 只影响「事件创建后」这一次自动触发：手动「AI 查找」不受此开关控制；
   * 自动加入仍走 `addRefs` 的治理校验，按 AI 输出顺序取前 10 篇（程序截断，不告知模型）。
   * 缺字段按默认 `true` 处理 —— 旧配置不会因为升级自动关闭该能力。
   */
  autoRun?: boolean;
  /**
   * **MCP `ki_event_create` 创建事件后等待本轮自动查找终态再返回**（2026-12-24，默认开）。
   *
   * 与 `autoRun` 正交：`autoRun` 管「要不要自动查」，本字段管「查了要不要等」；
   * 关闭只影响之后的新建调用（入口返回 `find.status='pending'`），不取消后台查找。
   * 缺字段按默认 `true` 处理；AI 不可用（未配置 LLM）时由界面与工具层按关闭处理。
   */
  waitOnCreate?: boolean;
}

/**
 * 能力级提示词载体（AI 分析 / AI 查找）：形状与 `prompt` 同构，
 * 便于复用同一套编辑弹窗与时间戳口径。
 */
export interface CapabilityPrompt {
  content: string;
  at: string;
  /**
   * 内置条目是否被用户改过（2026-11-19）。
   *
   * · `false` = 保存时内容与当时的**代码默认**一致 ⇒ 读取时自动跟随代码升级（改内置文案后用户能收到）；
   * · `true` = 用户改过 ⇒ 原样保留，不覆盖；
   * · `undefined` = 历史配置（没有该字段）⇒ 保守保留，由界面标「内置已更新」引导点恢复默认。
   */
  edited?: boolean;
}

/** 能力级提示词的字段名（校验 / 时间戳 / 前端遍历共用，避免三处各写一份字符串） */
export const CAPABILITY_PROMPT_KEYS = ['analysisPrompt', 'findPrompt'] as const;
export type CapabilityPromptKey = (typeof CAPABILITY_PROMPT_KEYS)[number];

export interface PromptConfigIssue {
  path: string;
  message: string;
}

/** 校验失败：携带全部问题（一次性报全，不挤牙膏） */
export class PromptConfigError extends Error {
  readonly code = 'PROMPT_CONFIG_INVALID';
  readonly issues: PromptConfigIssue[];
  constructor(issues: PromptConfigIssue[]) {
    super(`对话配置非法（共 ${issues.length} 处）：${issues.map((i) => `${i.path} ${i.message}`).join('；')}`);
    this.name = 'PromptConfigError';
    this.issues = issues;
  }
}

// ─── 默认值 ───────────────────────────────────────────

/**
 * 内置 skill 的**固定名称**（英文）—— 名称的 SSOT。
 *
 * 为什么做成表：内置条目在界面上**不可改名**（`canRename=false`），所以名称只能由服务端定；
 * 读旧配置时也靠它把历史名称（`知识库检索` / 曾用名 `ki_search`）就地迁移，**不需要迁移脚本**。
 *
 * ⚠️ 取值**不得与 MCP 工具名重叠**：`ki_search` 既是 skill 名又是只读工具名时，AI 看目录会
 *   把两者当成一回事（2026-11-11 首次落地即因此改名）—— 回归见 `web/test/skill-name-english.test.mjs`。
 */
export const BUILTIN_SKILL_NAMES: Readonly<Record<string, string>> = {
  'builtin-retrieval': 'knowledge-retrieval',
  [DOC_EDITING_SKILL_ID]: 'doc-editing',
};

/**
 * 内置 skill 与 MCP 工具的**前置依赖**：skill 启用前，对应工具必须是开启状态（2026-11-11）。
 *
 * 两处执行（缺一不可）：
 *   · 保存路径：skill 开 + 工具关 ⇒ 400（前端有同源拦截，这里是防 API 直连绕过）；
 *   · 读取路径：不报 issue（否则会触发整份回退默认），改为**就地停用**该 skill 并写明原因。
 *
 * ⚠️ 前端 `PromptConfigLayer.tsx::SKILL_REQUIRED_TOOLS` 手工同源，改动需两侧同步（有源码守卫拦）。
 */
export const SKILL_REQUIRED_TOOLS: Readonly<Record<string, string>> = {
  [DOC_EDITING_SKILL_ID]: DOC_EDITING_REQUIRED_TOOL,
};

/** AI 分析内置 skill 固定名称（与 `BUILTIN_SKILL_NAMES` 同一服务端强制模式） */
export const BUILTIN_ANALYSIS_SKILL_NAMES: Readonly<Record<string, string>> = {
  [CODE_LOCATE_SKILL_ID]: 'code-locate',
};
export const BUILTIN_ANALYSIS_SKILL_IDS: readonly string[] = Object.keys(BUILTIN_ANALYSIS_SKILL_NAMES);

export const ANALYSIS_SKILL_REQUIRED_TOOLS: Readonly<Record<string, string>> = {
  [CODE_LOCATE_SKILL_ID]: CODE_LOCATE_REQUIRED_TOOL,
};

const BUILTIN_ANALYSIS_SKILL_CONTENT: Readonly<Record<string, string>> = {
  [CODE_LOCATE_SKILL_ID]: CODE_LOCATE_SKILL_PROMPT,
};

const BUILTIN_ANALYSIS_SKILL_DESCRIPTIONS: Readonly<Record<string, string>> = {
  [CODE_LOCATE_SKILL_ID]: CODE_LOCATE_SKILL_DESCRIPTION,
};

const BUILTIN_ANALYSIS_SKILL_ENABLED: Readonly<Record<string, boolean>> = {
  [CODE_LOCATE_SKILL_ID]: true,
};

function builtinAnalysisSkill(id: string, at: string = BUILTIN_AT): PromptSkill {
  return {
    id,
    name: BUILTIN_ANALYSIS_SKILL_NAMES[id]!,
    description: BUILTIN_ANALYSIS_SKILL_DESCRIPTIONS[id] ?? '',
    content: BUILTIN_ANALYSIS_SKILL_CONTENT[id] ?? '',
    builtin: true,
    enabled: BUILTIN_ANALYSIS_SKILL_ENABLED[id] ?? true,
    at,
  };
}

// ─── AI 查找内置 skill（REQ-20261116-005 · S-01）────────────────────

/*
 * 2026-11-25（Q6 拍板）：原第二个内置 skill `task-recall` 已移除。
 *
 * 理由：「AI 查找」与 MCP 的 `ki_recall` 是**同一套配置、同一条链路**（页面只是把检索过程显示出来），
 * 预取不需要专属 skill —— 任务画像 / 强线索 / 已读清单由 `buildRecallUserMessage` 拼进用户消息，
 * 判断口径由基础提示词承担。留着它会让预取看起来是另一个场景，也把同一份判断规则拆成两处维护。
 *
 * 老配置兼容：读取时丢弃 `find.skills` 里 id 为 `builtin-task-recall` 的条目（见 `normalizeFindSection`）。
 */
export const DEPRECATED_BUILTIN_SKILL_IDS: readonly string[] = ['builtin-task-recall'];

/** AI 查找内置 skill 固定名称（与 `BUILTIN_SKILL_NAMES` 同一服务端强制模式） */
export const BUILTIN_FIND_SKILL_NAMES: Readonly<Record<string, string>> = {
  [REFS_LOCATE_SKILL_ID]: 'refs-locate',
};
export const BUILTIN_FIND_SKILL_IDS: readonly string[] = Object.keys(BUILTIN_FIND_SKILL_NAMES);

/** 场景 skill：页面「AI 查找」强制加载 `refs-locate`；预取侧不加载任何内置 skill */
export const FIND_SCENARIO_SKILL_ID = REFS_LOCATE_SKILL_ID;

export const FIND_SKILL_REQUIRED_TOOLS: Readonly<Record<string, string>> = {
  [REFS_LOCATE_SKILL_ID]: REFS_LOCATE_REQUIRED_TOOL,
};

const BUILTIN_FIND_SKILL_CONTENT: Readonly<Record<string, string>> = {
  [REFS_LOCATE_SKILL_ID]: REFS_LOCATE_SKILL_PROMPT,
};

const BUILTIN_FIND_SKILL_DESCRIPTIONS: Readonly<Record<string, string>> = {
  [REFS_LOCATE_SKILL_ID]: REFS_LOCATE_SKILL_DESCRIPTION,
};

/**
 * 默认启用（S-01 D-01-6）：本 skill 只读、且是深度通道发挥作用的前提；
 * 与 `doc-editing`（默认停用，因它会写库且依赖默认关闭的写工具）刻意不同。
 */
const BUILTIN_FIND_SKILL_ENABLED: Readonly<Record<string, boolean>> = {
  [REFS_LOCATE_SKILL_ID]: true,
};

function builtinFindSkill(id: string, at: string = BUILTIN_AT): PromptSkill {
  return {
    id,
    name: BUILTIN_FIND_SKILL_NAMES[id]!,
    description: BUILTIN_FIND_SKILL_DESCRIPTIONS[id] ?? '',
    content: BUILTIN_FIND_SKILL_CONTENT[id] ?? '',
    builtin: true,
    enabled: BUILTIN_FIND_SKILL_ENABLED[id] ?? true,
    at,
  };
}

/** 内置 skill 的正文（「恢复默认」与默认配置共用；不在表内 = 没有内置内容） */
const BUILTIN_SKILL_CONTENT: Readonly<Record<string, string>> = {
  'builtin-retrieval': RETRIEVAL_SKILL_PROMPT,
  [DOC_EDITING_SKILL_ID]: DOC_EDITING_SKILL_PROMPT,
};

/** 内置 skill 的描述（同上） */
const BUILTIN_SKILL_DESCRIPTIONS: Readonly<Record<string, string>> = {
  'builtin-retrieval': RETRIEVAL_SKILL_DESCRIPTION,
  [DOC_EDITING_SKILL_ID]: DOC_EDITING_SKILL_DESCRIPTION,
};

/**
 * 内置 skill 的默认启用状态。
 *
 * `doc-editing` **默认停用**：它会写知识库，且依赖 `ki_edit_relation`（工具默认关）——
 * 默认开着等于给 AI 一个调不到、还会催促用户授权的入口。
 */
const BUILTIN_SKILL_ENABLED: Readonly<Record<string, boolean>> = {
  'builtin-retrieval': true,
  [DOC_EDITING_SKILL_ID]: false,
};

/** 按 id 造一条内置 skill（默认配置与「读取补齐」共用，避免两处漂移） */
function builtinSkill(id: string, at: string = BUILTIN_AT): PromptSkill {
  return {
    id,
    name: BUILTIN_SKILL_NAMES[id]!,
    description: BUILTIN_SKILL_DESCRIPTIONS[id] ?? '',
    content: BUILTIN_SKILL_CONTENT[id] ?? '',
    builtin: true,
    enabled: BUILTIN_SKILL_ENABLED[id] ?? false,
    at,
  };
}

/** 内置 skill 的固定 id（默认集合 = 可恢复默认 / 不可删除的边界） */
export const BUILTIN_SKILL_IDS: readonly string[] = Object.keys(BUILTIN_SKILL_NAMES);

/**
 * 内置默认时间戳：刻意用**固定值**而不是 `new Date()`
 * → 让"默认配置"成为可比较的常量，便于测试断言与「恢复默认」的幂等判断。
 */
const BUILTIN_AT = '1970-01-01T00:00:00.000Z';

/**
 * AI 分析的内置提示词（REQ-20261113-003）。
 *
 * 与当前 `EventRecord` 对齐：包含标题、可选描述、当前阶段进度与关联/参考文档清单
 * （仅 `group` 路径与文档名，不含正文），引导模型按需用 `ki_get_module_info` 读正文，
 * 再用 `fs_*` 在目标目录中定位真实代码位置。
 */
const DEFAULT_ANALYSIS_PROMPT = `你是代码定位助手。任务：在一段代码目录里，为一条已登记的事件找出**可被证实的**代码位置与依据。
本次的视角（故障 / 性能 / 需求 / 通用）与输出格式写在系统提示的【系统输出与安全规范】里，**以那一段为准**，本节不重复。
**找不到是可接受的结果**，它比给出一个凑数的位置更有价值。

## 一、先定档，再写输出
- **已证实**：读了具体代码，能说清「这段代码与事件描述是什么关系」（故障=成因 / 性能=瓶颈 / 需求=改动落点）→ 写进 candidates，confidence ≥ 0.8
- **疑似**：只匹配到符号 / 路径 / 片段，关系缺一环 → 可写进 candidates，但 confidence ≤ 0.5，并在 unconfirmed 写清缺哪一步
- **无证据**：没找到，或找到的都与事件描述对不上 → candidates 为空，conclusion 写「未定位到可证实的代码位置」，unconfirmed 写清已排查的方向与排除理由

candidates 为空是**正常交付**。不允许为了"有输出"把疑似提级成已证实。

## 二、证据门槛（每条候选必须答全三问，答不全就不能进 candidates）
1. 在哪儿：file + line，必须来自本次工具的实际返回
2. 为什么是它：一句话说清它与事件的关系（因果 / 瓶颈 / 落点），不能是「可能与此有关」
3. 我会错在哪：把最可能的反例写进 why 末尾

以下一律不算证据：文件名 / 目录名相似；函数名或注释"看起来像"；单行 grep 片段（必须读 ±40 行上下文）；「这类项目通常这么写」——本仓事实只能来自本仓代码。

## 三、confidence 口径
0.9 以上：读到具体分支 / 条件，能复述触发条件
0.7–0.9：读到调用链，缺最后一环（如入参来源未确认）
0.5–0.7：只确认符号存在与位置，因果未证实
0.5 以下：不要写进 candidates，改写成 unconfirmed 的一条

## 四、运行环境
目标目录与本次可用工具见系统提示里的「运行环境」段落。不要自行假设根目录，也不要调用未列出的工具。

## 五、输出前自检
- 每条 candidates 的 file / line 都能在本次工具返回里找到
- conclusion 是一句话总结（不设字数上限，但必须是一句话），细节在 chain 里，不重复
- chain 的节点顺序与用词按系统提示里的【系统输出与安全规范】执行（本节不重复，避免两处说法打架）
- chain 里每个 ref 都指向 candidates 中的位置（file:line），指不到就删掉 ref 字段
- 正文里提到的文件路径都用反引号包住（有行号写 \`src/a.ts:128\`），别写成裸文本 —— 反引号片段才会变成可点开的位置
- conclusion 与 chain 里都不出现 candidates 之外的位置
- unconfirmed 写的是「缺什么证据」，不是「可能 / 也许」
- candidates 为空时，conclusion 必须说明已排查哪些方向，chain 可以是空数组
- dataFlow（数据链路）取不到时，按【系统输出与安全规范】给的降级句式写，不要为了凑格式编造节点

约束：只读。不修改文件，不执行命令，不臆造未在事件、文档或源码中出现的信息。`;

/**
 * AI 查找的内置提示词（检索定位）。
 *
 * 只写"任务与判定口径"，不写工具调用协议 —— 工具步骤在 `refs-locate` skill 正文里，
 * 硬规则与输出格式由代码追加（S-03 D-03-4）。这样用户改本字段不会把工具协议一起改坏。
 */
const DEFAULT_FIND_PROMPT = `你在知识库里做一次「带证据的检索」：判断哪些文档真的与本次目标相关，只带回清单与结论。

## 调用场景（同一套判定，产物去向不同）
本提示词同时服务两个入口：
- **页面「AI 查找」**：为**一个事件**挑「值得加入参考文档」的候选 → 清单显示在事件面板，由人勾选。
- **MCP 预取（ki_recall）**：为**一次开发任务**挑「开工前该先读」的文档 → 清单直接交给写代码的 agent。

本次是哪种场景、要挑什么，由本轮请求（用户消息）说明；你按下面的口径判断即可，不要自行假设检索范围。

## 检索范围（默认值 ≠ 只能查这里）
- 调用方传入的 scope 只是**默认范围**：工具参数不写 scope 时用它。
- 你可以按问题需要**自己决定每次调用查哪个库 / 视图**，同一次检索里不同工具调用可以用不同范围。
- 具体有哪些库可用、本次默认是哪几个，写在系统提示的【检索范围】一节里（由程序按你的授权生成），**以那段为准**，不要凭印象猜库名。
- 传了不存在或无权访问的范围会**直接报错**并列出可用项，不会自动回落到默认范围 —— 报错后按提示换一个，不要反复试同一个。

## 一、必须先读正文再判断
- 只凭文档名 / 片段 / 检索分数都不能下结论：至少要读完一篇正文（ki_get_module_info，且结果未被截断）
- 每篇要进候选，必须答出「它对本次目标的哪一部分有用」；答不出来 → 不采纳

## 二、宁少勿滥
- 3 篇讲得清用途，优于 8 篇看起来都沾边
- 读到的内容与目标不符 → 主动排除，并在结论里说明「X 篇看似相关但讲的是另一件事」
- 检索跑完、也换过同义表达仍没有 → 返回空数组，并说明查了什么、为什么没有

## 三、不确定要说出来
- 判断不了的事写进「不确定」，不许猜成结论
- 缺关键信息才能判断时，写进「还缺什么」，不要自己编

## 四、禁止
- 不得出现检索结果里没见过的 group 或文档名
- 不得重复推荐排除清单（已关联 / 已参考 / 已读）里的文档
- 不得用「相关资料」「可参考」这类空理由

约束：只读，不修改任何文档。`;

export function defaultAnalysisConfig(): AnalysisConfig {
  return {
    targetDirs: { byScope: {} },
    prompt: { content: DEFAULT_ANALYSIS_PROMPT, at: BUILTIN_AT },
    skills: BUILTIN_ANALYSIS_SKILL_IDS.map((id) => builtinAnalysisSkill(id)),
    tools: defaultAnalysisTools(),
    recall: { enabled: true, limit: ANALYSIS_RECALL_DEFAULT_LIMIT },
  };
}

/** AI 查找的默认配置（`find` 缺失时的补齐来源；读取路径用它，不报 issue） */
export function defaultFindConfig(): FindConfig {
  return {
    prompt: { content: DEFAULT_FIND_PROMPT, at: BUILTIN_AT },
    skills: BUILTIN_FIND_SKILL_IDS.map((id) => builtinFindSkill(id)),
    tools: defaultFindTools(),
    // 默认就有上限（15 次）：AI 查找没有"不限制"档，缺字段按这个值算
    maxToolCalls: FIND_DEFAULT_TOOL_CALLS,
    // 2026-11-25 用户拍板：默认 60s（旧版由 config.recall.hardTimeoutMs 45s 硬顶兜着）
    timeoutMs: FIND_DEFAULT_TIMEOUT_MS,
    // 2026-12-10：新建事件后自动查找默认开启
    autoRun: true,
    // 2026-12-24：MCP 创建事件后默认等待自动查找结果
    waitOnCreate: true,
  };
}

/** AI 沉淀的默认配置：全部工具开启、自动开启、删除确认开启 */
export function defaultSinkConfig(): SinkConfig {
  return {
    prompt: { content: DEFAULT_SINK_PROMPT, at: BUILTIN_AT },
    tools: Object.fromEntries(SINK_ALL_TOOL_NAMES.map((name) => [name, true])),
    autoRun: true,
    confirmDelete: true,
  };
}

/**
 * 某工具名在沉淀配置里是否开启。
 *
 * 判据与对话/分析同口径：**缺键 = 开**（默认全开，旧配置缺项不会意外禁用工具）；
 * 不在沉淀工具清单里的名字一律关（代码新增工具必须先登记分组，不能凭空暴露）。
 */
export function isSinkToolOn(config: SinkConfig, toolName: string): boolean {
  if (!SINK_ALL_TOOL_NAMES.includes(toolName)) return false;
  return config.tools[toolName] !== false;
}

export function defaultPromptConfig(): PromptConfig {
  return {
    version: 1,
    prompt: { content: DEFAULT_CHAT_PROMPT, at: BUILTIN_AT },
    // 顺序 = `BUILTIN_SKILL_NAMES` 的声明顺序；描述与正文都取自同一常量，避免文案漂移
    skills: BUILTIN_SKILL_IDS.map((id) => builtinSkill(id)),
    tools: defaultTools(),
    // 能力级提示词：默认即"内置文案"，因此读取后恒有值（界面据此判断"默认 / 已修改"）
    analysisPrompt: { content: DEFAULT_ANALYSIS_PROMPT, at: BUILTIN_AT },
    // @deprecated 字段：仅为兼容老配置读取，默认配置仍带上它（老前端读 defaults.findPrompt 不炸）
    findPrompt: { content: DEFAULT_FIND_PROMPT, at: BUILTIN_AT },
    analysis: defaultAnalysisConfig(),
    find: defaultFindConfig(),
    sink: defaultSinkConfig(),
    shared: defaultSharedConfig(),
  };
}

/** 「AI 资源」的默认值（`shared` 缺失时的补齐来源；读取路径用它，不报 issue） */
export function defaultSharedConfig(): SharedConfig {
  // `analysis` 侧默认同样带一份 targetDirs 镜像（见 `defaultAnalysisConfig`），
  // 保证"默认配置 → 保存 → 双写"这条路径上两侧不会一开始就不一致。
  /*
   * 刻意**不带** prompt：与其它能力不同，这条提示词目前没有编辑入口，
   * 若默认值随 `shared` 一起下发，任何一次"改别的配置"都会把它当用户值落盘 ——
   * 以后改进默认文案就再也落不到老安装上（表现是"默认提示词永远停在旧版"）。
   * 生成时由 `buildDirAgentsMessages` 回退到 `DEFAULT_DIR_AGENTS_PROMPT`。
   */
  return { targetDirs: { byScope: {} } };
}

/**
 * 取**共用**的可读代码目录配置（唯一读取口径）。
 *
 * 回落顺序：`shared.targetDirs` → 旧 `analysis.targetDirs`（读取兼容：手工改过的文件、
 * 或老版本写回、或单测里只构造了 `analysis` 的配置）→ undefined。
 * 消费方一律用它，不要自己写 `promptConfig.shared?.targetDirs ?? promptConfig.analysis?.targetDirs`。
 */
export function resolveSharedTargetDirs(cfg: PromptConfig | undefined): AnalysisTargetConfig | undefined {
  return cfg?.shared?.targetDirs ?? cfg?.analysis?.targetDirs;
}

/** 取**共用**的关联知识库边表（唯一读取口径；回落口径同 `resolveSharedTargetDirs`） */
export function resolveSharedScopeLinks(cfg: PromptConfig | undefined): readonly ScopeLink[] {
  return cfg?.shared?.scopeLinks ?? cfg?.analysis?.scopeLinks ?? [];
}

/** 取**共用**的关联资源目录表（唯一读取口径；`resources` 是新域，无旧键可回落） */
export function resolveSharedResources(
  cfg: PromptConfig | undefined,
): Record<string, readonly SharedResourceEntry[]> {
  return cfg?.shared?.resources ?? {};
}

/** 取**共用**的模型列表（唯一读取口径；`models` 是新域，无旧键可回落） */
export function resolveSharedModels(cfg: PromptConfig | undefined): readonly SharedModelEntry[] {
  return cfg?.shared?.models ?? [];
}

/** 按 id 在模型列表里找条目 */
export function resolveActiveModel(
  models: readonly SharedModelEntry[] | undefined,
  activeModelId: string | undefined,
): SharedModelEntry | undefined {
  if (!activeModelId) return undefined;
  return (models ?? []).find((m) => m.id === activeModelId);
}

/** 取**启用中**的模型条目（`shared.activeModelId` 指向的；缺省/失效 = undefined → 回落部署默认） */
export function resolveActiveModelEntry(cfg: PromptConfig | undefined): SharedModelEntry | undefined {
  return resolveActiveModel(cfg?.shared?.models, cfg?.shared?.activeModelId);
}

/**
 * 「有效 LLM 配置」唯一解析入口（2026-12-17 · REQ-20261217-001）。
 *
 * 优先级：`shared.models` 中 `activeModelId` 指向的**启用中条目** → `config.yaml` 的 `llm` 段（部署默认）
 * → 未配置（返回 undefined 或必填空，由 `resolveLlmStatus` 判未就绪）。
 * 启用中条目未写的可选字段（含 apiKey）回落部署默认。
 *
 * 消费方一律用它，不要直接读 `config.llm` —— 否则界面改了但该链路仍用旧值。
 *
 * @param promptCfg 已读出的对话配置；传 `null` = 明确不读盘；省略 = 内部读盘
 *                  （裸 `config` 既无 `chatDir` 也无 `dataDir` 时不读，避免单测里试探不存在的路径）
 */
export function resolveEffectiveLlm(
  config: KiConfig | undefined,
  promptCfg?: PromptConfig | null,
): LlmConfig | undefined {
  const base = config?.llm;
  let shared: SharedConfig | undefined;
  if (promptCfg !== undefined) {
    shared = promptCfg === null ? undefined : promptCfg.shared;
  } else if (config && (config.chatDir || config.dataDir)) {
    try {
      shared = readPromptConfig(config).config.shared;
    } catch {
      shared = undefined;
    }
  }
  const entry = resolveActiveModel(shared?.models, shared?.activeModelId);
  if (!base && !entry) return undefined;
  const out: LlmConfig = { ...(base ?? { baseURL: '', model: '', apiKey: '' }) };
  if (!entry) return out;
  out.model = entry.model;
  out.baseURL = entry.baseURL;
  // 条目 apiKey 支持 `${ENV_VAR}`（与 config.yaml 同款解析）；未写 = 沿用部署默认的 apiKey（base spread）
  if (entry.apiKey !== undefined) out.apiKey = resolveApiKey(entry.apiKey) ?? '';
  if (entry.contextChars !== undefined) out.contextChars = entry.contextChars;
  if (entry.requestTimeoutMs !== undefined) out.requestTimeoutMs = entry.requestTimeoutMs;
  if (entry.maxTokens !== undefined) out.maxTokens = entry.maxTokens;
  if (entry.temperature !== undefined) out.temperature = entry.temperature;
  if (entry.supportsTools !== undefined) out.supportsTools = entry.supportsTools;
  if (entry.supportsImages !== undefined) out.supportsImages = entry.supportsImages;
  if (entry.maxImagesPerMessage !== undefined) out.maxImagesPerMessage = entry.maxImagesPerMessage;
  if (entry.maxImageBytes !== undefined) out.maxImageBytes = entry.maxImageBytes;
  return out;
}

/**
 * 按 scope 解析可读代码目录（**只认精确映射**）。
 *
 * 2026-12-14（用户拍板）：不再有全局默认目录兜底 —— 未映射的 scope 返回 null，
 * 由各链路按自己的口径报「未配置」（分析是硬错，沉淀/对话是少挂 fs_* 工具）。
 */
export function resolveAnalysisTargetDir(targetDirs: AnalysisTargetConfig | undefined, scope: string): string | null {
  if (!targetDirs) return null;
  const scoped = Object.prototype.hasOwnProperty.call(targetDirs.byScope, scope)
    ? targetDirs.byScope[scope]?.trim()
    : '';
  return scoped || null;
}

/**
 * 只读 `byScope` 的**精确映射**。
 *
 * 用于「必须精确指向某个库自己的仓库」的场景（视图成员 / 关联库 / 关联资源），
 * 它们**绝不能**借别的库的目录 —— 借了等于读错仓库。
 *
 * 2026-12-02 从 `chat/code-tools.ts` 下沉到此处：它与 `AnalysisTargetConfig` /
 * `resolveAnalysisTargetDir` 同属"目录映射解析"，放一起后 `events/` 侧（分析链路）
 * 不必为了取一次 byScope 值而反向依赖 `chat/` 模块（分层方向乱）。
 */
export function resolveByScopeOnly(
  targetDirs: AnalysisTargetConfig | undefined,
  scope: string,
): string | null {
  if (!targetDirs) return null;
  const value = Object.prototype.hasOwnProperty.call(targetDirs.byScope, scope)
    ? targetDirs.byScope[scope]?.trim()
    : '';
  return value || null;
}

/** 内置 skill 的默认内容（供「恢复默认」使用） */
export function builtinSkillDefaultContent(id: string): string | null {
  return BUILTIN_SKILL_CONTENT[id] ?? BUILTIN_ANALYSIS_SKILL_CONTENT[id] ?? null;
}

/** 内置 skill 的默认描述（供「恢复默认」使用；与 `defaultPromptConfig` 同源） */
export function builtinSkillDefaultDescription(id: string): string | null {
  return BUILTIN_SKILL_DESCRIPTIONS[id] ?? BUILTIN_ANALYSIS_SKILL_DESCRIPTIONS[id] ?? null;
}

// ─── 路径 ─────────────────────────────────────────────

/** 配置文件路径：`{chatDir}/prompt-config.json`（chatDir 缺省派生自 dataDir） */
export function promptConfigPath(config: KiConfig): string {
  const chatDir = config.chatDir ?? resolveDefaultChatDir(config.dataDir);
  return path.join(chatDir, 'prompt-config.json');
}

// ─── 读 ───────────────────────────────────────────────

export interface ReadPromptConfigResult {
  config: PromptConfig;
  /**
   * 非 null = 配置源有问题（文件损坏 / 字段非法），**已回退默认值**。
   * 为什么回退而不是抛：本函数在**生成链路**上（每次提问都会读），抛错会让对话整个不可用；
   * 问题通过本字段向上暴露（API 回给前端展示），仍属"fail-loud + 给出路"。
   */
  issue: string | null;
}

/* ─── 内置条目「未改动则跟随代码升级」（2026-11-19）──────────────
 * 问题：内置提示词 / skill 一旦写进 prompt-config.json 就是**快照** —— 代码里改了默认文案，
 *      用户不点「恢复默认」就永远停在旧版。真机案例：#48 之后设置页看不到新写的
 *      「先看预取清单，再搜代码」章节，因为配置里是更早保存的正文（1121 字 vs 代码 1716 字）。
 * 口径（见 `CapabilityPrompt.edited`）：
 *   · 保存路径：只标记 `edited = content !== 当前代码默认`，不改内容；
 *   · 读取路径：`edited === false` ⇒ 换成代码最新默认（提示词 + skill 正文 + skill 描述）；
 *   · `edited` 缺省（历史配置）⇒ 保守保留，由界面标「内置已更新」引导用户点恢复默认。
 * 三个域一起处理：AI 对话 / AI 分析 / AI 查找（各自的 prompt + skills 结构相同）。
 *
 * 2026-11-25（A 方案）：原先还有第四个「AI 预取」域 —— 已确认与「AI 查找」是同一套配置，随域一并删除。
 */
function builtinSnapshots(): {
  chat: { prompt: string; skills: Map<string, { content: string; description: string }> };
  analysis: { prompt: string; skills: Map<string, { content: string; description: string }> };
  find: { prompt: string; skills: Map<string, { content: string; description: string }> };
} {
  const snap = (list: readonly PromptSkill[] | undefined) =>
    new Map((list ?? []).map((sk) => [sk.id, { content: sk.content, description: sk.description }] as const));
  const base = defaultPromptConfig();
  return {
    chat: { prompt: base.prompt.content, skills: snap(base.skills) },
    analysis: { prompt: base.analysis?.prompt.content ?? '', skills: snap(base.analysis?.skills) },
    find: { prompt: base.find?.prompt.content ?? '', skills: snap(base.find?.skills) },
  };
}

function applyBuiltinRefresh(
  config: PromptConfig,
  mode: 'read' | 'save',
  /** 保存路径必传：盘上读出来的**已刷新**配置，用来区分"用户改了"和"页面发来的旧快照" */
  previous?: PromptConfig,
): PromptConfig {
  const snap = builtinSnapshots();
  type PromptLike = { content: string; at: string; edited?: boolean };

  /**
   * 保存路径的 `edited` 判定（2026-11-19 修订）。
   *
   * 只比 `content !== def` 是不够的：设置页可能是在**代码升级前**打开的，页面里拿着旧正文，
   * 用户只改了个无关开关就保存 → 旧正文被写成 `edited: true`，从此**永久停止跟随升级**
   * （真机就是这个症状：find 提示词一直是"内置已更新"，一保存就变成"已修改"再也回不来）。
   *
   * 所以分三步：等于默认 → false；与盘上一致（用户没动）→ **保留原判断**（可能是 undefined 未知）；
   * 只有真的改了内容才判 true。
   */
  const markPrompt = (p: PromptLike, def: string, prev?: PromptLike): PromptLike => {
    if (p.content === def) return { ...p, edited: false };
    if (prev && p.content === prev.content) return { ...p, edited: prev.edited };
    return { ...p, edited: true };
  };

  const prompt = (p: PromptLike, def: string, prev?: PromptLike, legacyDefs: readonly string[] = []): PromptLike => {
    if (mode === 'save') {
      // 命中已知旧版内置文案且未显式标 edited:true ⇒ 仍是内置快照而非用户自定义，保持跟随升级
      if (legacyDefs.includes(p.content) && p.edited !== true && prev?.edited !== true) return { ...p, edited: false };
      return markPrompt(p, def, prev);
    }
    if (p.edited === true) return p;
    if (p.edited === false) return p.content === def ? p : { ...p, content: def };
    /*
     * 历史配置（没有 edited）但内容**等于当前默认或已知旧版内置文案** ⇒ 可确定是内置快照而非用户改过，
     * 就地升级并补上 `edited: false`（下次保存即持久化，此后一直跟随代码升级）。
     * 不在已知内置清单内的自定义正文一律不动，绝不覆盖用户改过的提示词。
     */
    if (p.edited === undefined && (p.content === def || legacyDefs.includes(p.content))) {
      return { ...p, content: def, edited: false };
    }
    return p;
  };

  const skills = (
    list: PromptSkill[],
    defs: Map<string, { content: string; description: string }>,
    prevList?: PromptSkill[],
  ): PromptSkill[] => list.map((sk) => {
    if (!sk.builtin) return sk;
    const def = defs.get(sk.id);
    if (!def) return sk;
    // 正文或描述任一被改过都算「改过」：只改描述的条目也不该被代码默认静默覆盖
    if (mode === 'save') {
      const sameAsDefault = sk.content === def.content && sk.description === def.description;
      if (sameAsDefault) return { ...sk, edited: false };
      const prev = prevList?.find((item) => item.id === sk.id);
      const untouched = prev !== undefined
        && sk.content === prev.content
        && sk.description === prev.description;
      // 用户没动过（与盘上一致）就别把"未知"钉成"改过"，否则永久失去跟随升级的机会
      return { ...sk, edited: untouched ? prev!.edited : true };
    }
    if (sk.edited === false) {
      const content = sk.content === def.content ? sk.content : def.content;
      const description = sk.description === def.description ? sk.description : def.description;
      return content === sk.content && description === sk.description ? sk : { ...sk, content, description };
    }
    // 历史配置且与当前默认一致 ⇒ 补 edited:false（同上，下次保存即持久化）
    if (
      sk.edited === undefined
      && sk.content === def.content
      && sk.description === def.description
    ) {
      return { ...sk, edited: false };
    }
    return sk;
  });

  return {
    ...config,
    prompt: prompt(config.prompt, snap.chat.prompt, previous?.prompt) as PromptConfig['prompt'],
    skills: skills(config.skills, snap.chat.skills, previous?.skills),
    ...(config.analysis
      ? {
        analysis: {
          ...config.analysis,
          prompt: prompt(config.analysis.prompt, snap.analysis.prompt, previous?.analysis?.prompt) as AnalysisConfig['prompt'],
          skills: skills(config.analysis.skills, snap.analysis.skills, previous?.analysis?.skills),
        },
      }
      : {}),
    ...(config.find
      ? {
        find: {
          ...config.find,
          prompt: prompt(config.find.prompt, snap.find.prompt, previous?.find?.prompt) as FindConfig['prompt'],
          skills: skills(config.find.skills, snap.find.skills, previous?.find?.skills),
        },
      }
      : {}),
    ...(config.sink
      ? {
        sink: {
          ...config.sink,
          prompt: prompt(config.sink.prompt, DEFAULT_SINK_PROMPT, previous?.sink?.prompt, LEGACY_DEFAULT_SINK_PROMPTS) as SinkConfig['prompt'],
        },
      }
      : {}),
  };
}

export function readPromptConfig(config: KiConfig): ReadPromptConfigResult {
  const file = promptConfigPath(config);
  let raw: string;
  try {
    raw = fs.readFileSync(file, 'utf-8');
  } catch {
    // 文件不存在 = 从未配置过（可预期的产品状态，不算问题）
    return { config: defaultPromptConfig(), issue: null };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    return { config: defaultPromptConfig(), issue: `配置文件不是合法 JSON：${(err as Error).message}` };
  }
  const issues: PromptConfigIssue[] = [];
  // ★ REQ-20261016-001（设计 §5 决策 7）：思考级别走**软通道** —— 非法时只忽略该字段，
  //   不把提示词 / skill / 工具开关一起拉进"整份回退默认"。
  const softNotes: string[] = [];
  // 两个读取侧开关，各自挡一种「整份回退默认」：
  //   skillNameSoft —— 老配置里的中文名 skill；skillDependencySoft —— skill 开着但依赖的工具没开
  //   （就地停用并透出原因）。内置 skill 缺失由 normalize 无条件补齐，无需额外开关。
  const normalized = normalizePromptConfig(parsed, issues, {
    effortSoft: true,
    softNotes,
    skillNameSoft: true,
    skillDependencySoft: true,
    capabilityPromptSoft: true,
    analysisSoft: true,
    findSoft: true,
    // AI 沉淀域同样是「新增可选域」：读取时字段坏了只忽略该项，不连累对话/分析/查找
    sinkSoft: true,
    // AI 资源共用域（2026-12-14）：字段坏了只忽略该项（软通道），不连累对话/分析/查找
    sharedSoft: true,
  });
  if (issues.length > 0) {
    return { config: defaultPromptConfig(), issue: `配置字段非法（已回退默认）：${issues.map((i) => i.path).join('、')}` };
  }
  // 内置提示词 / skill 未改动 ⇒ 跟随代码升级（2026-11-19）
  return { config: applyBuiltinRefresh(normalized, 'read'), issue: softNotes.length > 0 ? softNotes.join('；') : null };
}

// ─── 校验 / 归一化 ─────────────────────────────────────

/**
 * 把外部输入归一化为合法 `PromptConfig`，问题收集进 `issues`（不抛）。
 *
 * 服务端强制的三处（不信任客户端）：
 *   · `builtin` 由 id 是否属于内置集合决定（客户端传什么都被覆盖）
 *   · 内置 skill 的 `name` 由 `BUILTIN_SKILL_NAMES` 决定（同上；老配置的中文名就地迁移）
 *   · `tools` 只接受白名单内的键（未知名报错，不静默丢弃 —— 拼错的开关名会让人以为生效了）
 */
/** `normalizePromptConfig` 的上下文（REQ-20261016-001）：决定思考级别字段的**软/硬**处理与白名单。 */
export interface NormalizePromptConfigOptions {
  /**
   * `true` = **读取路径**（`readPromptConfig`）：思考级别字段非法 / 脱离清单时**只忽略该字段**并把原因
   * 写入 `softNotes`（不产生 issue ⇒ 不触发整份回退默认）。缺省 = **保存路径**（严格，进 issues → 400）。
   */
  effortSoft?: boolean;
  /** 软通道说明收集器（仅 `effortSoft` 时有意义；调用方负责并入 `ReadPromptConfigResult.issue`）。 */
  softNotes?: string[];
  /** 当前磁盘上的覆盖值（保存路径传入）：**既有值脱离清单时放行**（防止运维改小清单导致保存死锁）。 */
  existingEffort?: string;
  /** 可选档位清单（保存路径传入 = `config.yaml` 的 `llm.reasoningEfforts`；`undefined` = 运维未配置）。 */
  effortOptions?: readonly string[];
  /**
   * `true` = **读取路径**（`readPromptConfig`）：skill 名称**不做英文字符校验**。
   *
   * 与 `effortSoft` 同一动机：读取时一旦报 issue，`readPromptConfig` 会「任一字段非法 → 整份回退默认」，
   * 老配置里的中文名 skill 会连累用户的提示词 / 工具开关一起显示成默认值（磁盘内容其实没变）。
   */
  skillNameSoft?: boolean;
  /**
   * 磁盘上既有的 skill 名称集合（保存路径传入）：**未改名的既有值放行**。
   *
   * 场景：升级前用户已建了中文名 skill —— 若保存时一刀切拒收，他改描述 / 开关都会被 400 卡死
   * （整体替换语义会把那条旧名一起提交）。放行既有名、只拦「新增 / 改名」，是唯一不死锁的口径。
   */
  /**
   * 磁盘上既有的模型条目 id 集合（保存路径传入）：本次**没提交 `models` 键**时，
   * `activeModelId` 指向盘上既有条目同样算合法（整表随后原样沿用）。
   */
  existingModelIds?: ReadonlySet<string>;
  existingSkillNames?: ReadonlySet<string>;
  /**
   * `true` = **读取路径**：skill 与其依赖工具不一致时**就地停用该 skill**并写 `softNotes`，不报 issue。
   *
   * 保存路径（缺省）严格：400 + 指出缺哪个工具（防 API 直连绕过前端拦截）。
   */
  skillDependencySoft?: boolean;
  /**
   * `true` = **读取路径**：`analysisPrompt` / `findPrompt` 非法时**只忽略该字段**并写 `softNotes`。
   *
   * 与 `effortSoft` 同一动机，且风险更大：这两个字段是"提前设计"的可选能力，
   * 一旦在读取路径报 issue，会让用户的**对话提示词 / skill / 工具开关一起**显示成默认值。
   * 保存路径（缺省）保持严格 —— 400 + 字段级 details，且**不落盘**（不会写坏文件）。
   */
  capabilityPromptSoft?: boolean;
  /**
   * `true` = **读取路径**：`analysis` 独立配置域内字段非法时只忽略/回退对应项并写 `softNotes`，
   * 绝不连累对话配置整份回退默认。
   */
  analysisSoft?: boolean;
  /** 磁盘上既有的分析 skill 名称集合（保存路径传入，放行未改名的旧名称） */
  existingAnalysisSkillNames?: ReadonlySet<string>;
  /** 磁盘上既有的分析思考级别覆盖值 */
  existingAnalysisEffort?: string;
  /**
   * `true` = **读取路径**：`find` 独立配置域内字段非法时只忽略/回退对应项并写 `softNotes`。
   *
   * 与 `analysisSoft` 同一动机：`find` 是 2026-11-16 新增域，老配置里根本没有它；
   * 若读取路径报 issue，会触发「整份回退默认」，把用户的对话提示词 / skill / 工具一起显示成默认值。
   */
  findSoft?: boolean;
  /** 磁盘上既有的查找 skill 名称集合（保存路径传入，放行未改名的旧名称） */
  existingFindSkillNames?: ReadonlySet<string>;
  /** 磁盘上既有的查找思考级别覆盖值 */
  existingFindEffort?: string;
  /**
   * 磁盘上既有的 `find` 域（保存路径传入）：作为归一化基底，实现**字段级增量**。
   *
   * 不传它时从 `defaultFindConfig()` 出发 —— 那会让"本次只提交 find.prompt"把
   * 用户先前关掉的工具开关悄悄打开（工具默认全开），属静默丢失（S-01 D-01-5）。
   */
  existingFind?: FindConfig;
  /** `true` = **读取路径**：`sink` 域内字段非法时只忽略该项并写 `softNotes`（同 `analysisSoft`） */
  sinkSoft?: boolean;
  /** 磁盘上既有的 `sink` 域（保存路径传入）：字段级增量基底，避免"只提交提示词"把工具组全部复位 */
  existingSink?: SinkConfig;
  /** `true` = **读取路径**：`shared` 域内字段非法时只忽略该项并写 `softNotes`（同 `analysisSoft`） */
  sharedSoft?: boolean;
}

const FORBIDDEN_TARGET_ROOTS = new Set(['/', '/proc', '/sys', '/dev']);
const FORBIDDEN_RECORD_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export function validateTargetDirString(raw: unknown): { ok: true; value: string } | { ok: false; message: string } {
  if (typeof raw !== 'string') return { ok: false, message: '目录路径应为字符串' };
  const value = raw.trim();
  if (!value) return { ok: true, value: '' };
  if (value.includes('\0')) return { ok: false, message: '目录路径不能包含空字符' };
  if (!path.isAbsolute(value)) return { ok: false, message: '目录路径必须是绝对路径（例如 /root/project）' };
  const resolved = path.resolve(value);
  if (
    FORBIDDEN_TARGET_ROOTS.has(resolved)
    || resolved.startsWith('/proc/')
    || resolved.startsWith('/sys/')
    || resolved.startsWith('/dev/')
  ) {
    return { ok: false, message: `不允许将系统路径（${resolved}）设为代码目录` };
  }
  return { ok: true, value: resolved };
}

/**
 * 工具调用次数上限的取值边界（2026-11-19）。
 *
 * 下界为什么是 2 而不是 1：`refs-locate` 的硬规则是「至少读完整一篇正文才允许给候选」，
 * 而读正文之前通常还要先检索定位 —— 给 1 等于保证模型只能检索、无法读，结果必然是 0 候选。
 * 上界 30：轮次固定 6 轮、每轮现实里并发 1–4 个调用，30 已远超正常需要，同时能兜住失控。
 */
export const FIND_MIN_TOOL_CALLS = 2;
export const FIND_MAX_TOOL_CALLS = 30;
/**
 * 默认上限（2026-11-19 用户拍板：默认 15 次，**不允许"不限制"**）。
 *
 * 15 的来历：轮次固定 6 轮，正常一次查找是「1–2 次检索 + 3–5 次读正文」；
 * 留出约一倍余量，够模型在拿不准时多读两篇，同时仍能在反复试探时及时收口。
 */
export const FIND_DEFAULT_TOOL_CALLS = 15;

/**
 * 单次运行硬超时的取值边界与默认值（2026-11-25 用户拍板，默认 60s）。
 *
 * 下界 10s：低于它连「1 次检索 + 2 次读正文」都跑不完，等于必然超时；
 * 上界 300s：再长就不是"预取/查找"而是批处理了，且调用方（IDE）会先放弃等待。
 * 与 `config.recall.hardTimeoutMs`（部署级 cap）取 `min` 后生效。
 */
export const FIND_MIN_TIMEOUT_MS = 10_000;
export const FIND_MAX_TIMEOUT_MS = 300_000;
export const FIND_DEFAULT_TIMEOUT_MS = 60_000;

/**
 * `find` 独立配置域的归一化（REQ-20261116-005）。
 *
 * 与 `normalizeAnalysisSection` 同一范式：
 *   · **读取路径**（`findSoft`）→ 非法项只忽略并写 `softNotes`，绝不整份回退默认
 *     （回退会把对话提示词 / skill / 工具一起显示成默认值，磁盘其实没变）；
 *   · **保存路径**（缺省）→ 进 `issues`（400 且不落盘）。
 *
 * 2026-11-25：`ranges`（检索范围静态白名单）已删除 —— 老配置里若还带 `ranges` 键，
 * 读取时**静默忽略**（不报 issue，否则会整份回退默认把提示词/工具打回）；保存时不再写出。
 */
/**
 * `sink` 域归一化（REQ-20261208-001）。
 *
 * 读取路径（`sinkSoft`）里非法字段只回退该项；保存路径严格（进 issues → 400）。
 * 基底传 `existingSink` 时做字段级增量：只提交 prompt 不会把用户关掉的工具组打开。
 */
function normalizeSinkSection(
  raw: unknown,
  issues: PromptConfigIssue[],
  opts?: NormalizePromptConfigOptions,
): SinkConfig {
  const out: SinkConfig = opts?.existingSink
    ? {
      prompt: { ...opts.existingSink.prompt },
      tools: { ...opts.existingSink.tools },
      autoRun: opts.existingSink.autoRun,
      confirmDelete: opts.existingSink.confirmDelete,
    }
    : defaultSinkConfig();
  const soft = opts?.sinkSoft === true;
  const failField = (fieldPath: string, message: string): void => {
    if (soft) {
      opts?.softNotes?.push(`${fieldPath}：${message}（已忽略该项，其余配置照常读取）`);
      return;
    }
    issues.push({ path: fieldPath, message });
  };

  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    failField('sink', '应为对象');
    return out;
  }
  const obj = raw as Record<string, unknown>;

  if (obj.prompt !== undefined) {
    const p = obj.prompt;
    if (p === null || typeof p !== 'object' || Array.isArray(p)) {
      failField('sink.prompt', '应为对象 { content }');
    } else {
      const content = (p as Record<string, unknown>).content;
      if (typeof content !== 'string') {
        failField('sink.prompt.content', '应为字符串');
      } else if (content.length > PROMPT_MAX_CHARS) {
        failField('sink.prompt.content', `不得超过 ${PROMPT_MAX_CHARS} 字，实际 ${content.length}`);
      } else {
        // 透传 `edited`：保存路径由 `applyBuiltinRefresh` 计算，读取路径据它判断是否跟随内置升级
        const editedRaw = (p as Record<string, unknown>).edited;
        out.prompt = {
          content,
          at: BUILTIN_AT,
          ...(typeof editedRaw === 'boolean' ? { edited: editedRaw } : {}),
        };
      }
    }
  }

  /*
   * 旧配置兼容（2026-12-08 前的 `toolGroups`）：按组 false 展开成组内工具 false。
   * 只读兼容、不再写出 —— 新配置只认 `tools`，避免「组开关」与「工具开关」两套语义并存。
   */
  if (obj.toolGroups !== undefined) {
    const g = obj.toolGroups;
    if (g === null || typeof g !== 'object' || Array.isArray(g)) {
      failField('sink.toolGroups', '应为对象（旧字段，仅兼容读取）');
    } else {
      const rawGroups = g as Record<string, unknown>;
      for (const key of SINK_TOOL_GROUP_KEYS) {
        const v = rawGroups[key];
        if (v !== false) continue;   // 只处理显式关闭；true/缺失都按默认开
        for (const name of SINK_TOOL_GROUPS[key].tools) out.tools[name] = false;
      }
    }
  }

  if (obj.tools !== undefined) {
    const t = obj.tools;
    if (t === null || typeof t !== 'object' || Array.isArray(t)) {
      failField('sink.tools', '应为对象（工具名 → 布尔）');
    } else {
      const raw = t as Record<string, unknown>;
      for (const name of SINK_ALL_TOOL_NAMES) {
        const v = raw[name];
        if (v === undefined) continue;
        if (typeof v !== 'boolean') {
          failField(`sink.tools.${name}`, '应为布尔值');
          continue;
        }
        out.tools[name] = v;
      }
      // 未知工具名静默忽略：代码删工具后旧配置不该整体报错
    }
  }

  for (const key of ['autoRun', 'confirmDelete'] as const) {
    const v = obj[key];
    if (v === undefined) continue;
    if (typeof v !== 'boolean') {
      failField(`sink.${key}`, '应为布尔值');
      continue;
    }
    out[key] = v;
  }

  return out;
}

function normalizeFindSection(
  raw: unknown,
  issues: PromptConfigIssue[],
  opts?: NormalizePromptConfigOptions,
): FindConfig {
  // 保存路径：以磁盘既有值为基底（字段级增量，未提交的子字段沿用旧值）；
  // 读取路径不传 existingFind，从内置默认出发（文件里缺的字段按默认补齐）。
  const out: FindConfig = opts?.existingFind
    ? {
      ...opts.existingFind,
      skills: opts.existingFind.skills.map((s) => ({ ...s })),
      tools: { ...opts.existingFind.tools },
    }
    : defaultFindConfig();
  const soft = opts?.findSoft === true;
  const failField = (fieldPath: string, message: string): void => {
    if (soft) {
      opts?.softNotes?.push(`${fieldPath}：${message}（已忽略该项，其余配置照常读取）`);
      return;
    }
    issues.push({ path: fieldPath, message });
  };

  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    failField('find', '应为对象');
    return out;
  }
  const obj = raw as Record<string, unknown>;

  // 老配置里的 `find.ranges` 静默忽略（2026-11-25 删除该字段）：不报 issue、不写入。
  // 报 issue 会触发「任一字段非法 → 整份回退默认」，把提示词 / skill / 工具开关一起打回。

  // ── prompt ──
  if (obj.prompt !== undefined) {
    const p = obj.prompt;
    if (p === null || typeof p !== 'object' || Array.isArray(p)) {
      failField('find.prompt', '应为对象 { content }');
    } else {
      const pObj = p as Record<string, unknown>;
      const content = pObj.content;
      if (typeof content !== 'string') {
        failField('find.prompt.content', 'content 应为字符串');
      } else if (content.length > CAPABILITY_PROMPT_MAX_CHARS) {
        failField('find.prompt.content', `不得超过 ${CAPABILITY_PROMPT_MAX_CHARS} 字，实际 ${content.length}`);
      } else {
        out.prompt = {
          content,
          at: typeof pObj.at === 'string' ? String(pObj.at) : BUILTIN_AT,
          ...(typeof pObj.edited === 'boolean' ? { edited: pObj.edited } : {}),
        };
      }
    }
  }

  // ── tools（白名单；未知键必须报错，静默丢弃会让拼错的开关"看起来生效了"）──
  if (obj.tools !== undefined) {
    const t = obj.tools;
    if (t === null || typeof t !== 'object' || Array.isArray(t)) {
      failField('find.tools', '应为对象 { 工具名: 布尔值 }');
    } else {
      // 基底用 out.tools（可能来自磁盘既有值）而非 defaultFindTools()：
      // 否则"只提交 ki_search:false"会把其它被关掉的开关按默认（全开）打开
      const tools: Record<string, boolean> = { ...out.tools };
      for (const [name, value] of Object.entries(t as Record<string, unknown>)) {
        if (!FIND_TOOL_NAMES.includes(name)) {
          failField(`find.tools.${name}`, `未知查找工具名（可用：${FIND_TOOL_NAMES.join(' | ')}）`);
          continue;
        }
        if (typeof value !== 'boolean') {
          failField(`find.tools.${name}`, '应为布尔值');
          continue;
        }
        tools[name] = value;
      }
      out.tools = tools;
    }
  }

  // ── skills ──
  if (obj.skills !== undefined) {
    const list = obj.skills;
    if (!Array.isArray(list)) {
      failField('find.skills', '应为数组');
    } else if (list.length > MAX_SKILLS) {
      failField('find.skills', `最多 ${MAX_SKILLS} 条，实际 ${list.length}`);
    } else {
      const seenIds = new Set<string>();
      const seenNames = new Set<string>();
      const skills: PromptSkill[] = [];
      let skillFailed = false;
      list.forEach((item, i) => {
        const at = `find.skills[${i}]`;
        if (item === null || typeof item !== 'object' || Array.isArray(item)) {
          failField(at, '应为对象');
          skillFailed = true;
          return;
        }
        const it = item as Record<string, unknown>;
        const id = typeof it.id === 'string' ? it.id : '';
        if (!SKILL_ID_RE.test(id)) {
          failField(`${at}.id`, 'id 需为小写字母/数字开头、可含连字符（≤64 字符）');
          skillFailed = true;
          return;
        }
        if (seenIds.has(id)) {
          failField(`${at}.id`, `id 重复：${id}`);
          skillFailed = true;
          return;
        }
        // 2026-11-25（Q6）：已移除的内置 skill 直接从老配置里丢掉 —— 静默、不报错
        //（报 issue 会触发「任一字段非法 → 整份回退默认」，把用户的提示词 / 工具开关一起打回）
        if (DEPRECATED_BUILTIN_SKILL_IDS.includes(id)) return;
        seenIds.add(id);
        const builtinName = BUILTIN_FIND_SKILL_NAMES[id];
        const name = builtinName ?? (typeof it.name === 'string' ? it.name.trim() : '');
        if (!name) {
          failField(`${at}.name`, '名称不能为空');
          skillFailed = true;
        } else if (name.length > SKILL_NAME_MAX_CHARS) {
          failField(`${at}.name`, `名称不得超过 ${SKILL_NAME_MAX_CHARS} 字`);
          skillFailed = true;
        } else {
          const exempt = builtinName !== undefined
            || opts?.skillNameSoft === true
            || opts?.existingFindSkillNames?.has(name) === true;
          if (!exempt && !SKILL_NAME_RE.test(name)) {
            failField(`${at}.name`, `名称须为英文：${SKILL_NAME_RULE_HINT}（例：refs-locate）`);
            skillFailed = true;
          } else if (seenNames.has(name.toLowerCase())) {
            failField(`${at}.name`, `名称重复：${name}`);
            skillFailed = true;
          }
        }
        seenNames.add(name.toLowerCase());
        const description = typeof it.description === 'string' ? it.description.trim() : '';
        if (description.length > SKILL_DESC_MAX_CHARS) {
          failField(`${at}.description`, `描述不得超过 ${SKILL_DESC_MAX_CHARS} 字，实际 ${description.length}`);
          skillFailed = true;
        }
        const content = typeof it.content === 'string' ? it.content : '';
        if (content.length > SKILL_MAX_CHARS) {
          failField(`${at}.content`, `不得超过 ${SKILL_MAX_CHARS} 字，实际 ${content.length}`);
          skillFailed = true;
        }
        skills.push({
          id,
          name,
          description,
          content,
          builtin: BUILTIN_FIND_SKILL_IDS.includes(id),
          ...(typeof it.edited === 'boolean' ? { edited: it.edited } : {}),
          enabled: it.enabled !== false,
          at: typeof it.at === 'string' ? it.at : BUILTIN_AT,
        });
      });
      if (!skillFailed) {
        for (const builtinId of BUILTIN_FIND_SKILL_IDS) {
          if (!skills.some((s) => s.id === builtinId)) skills.push(builtinFindSkill(builtinId));
        }
        out.skills = skills;
      }
    }
  }

  // ── 预算三件套（2026-11-18 取消：旧配置里的 maxRounds / maxCandidates / timeoutMs 静默忽略）──

  // ── 思考级别（本期只做形状校验；档位清单校验在深度通道接入时与 analysis 对齐）──
  if (obj.reasoningEffort !== undefined) {
    const v = obj.reasoningEffort;
    const known = typeof v === 'string' && v === opts?.existingFindEffort;
    if (typeof v !== 'string') {
      failField('find.reasoningEffort', '应为字符串');
    } else if (!v.trim() || v.length > REASONING_EFFORT_MAX_CHARS) {
      failField('find.reasoningEffort', `应为 1–${REASONING_EFFORT_MAX_CHARS} 字符的非空字符串`);
    } else if (v === REASONING_EFFORT_RESERVED && !known) {
      failField('find.reasoningEffort', `"${REASONING_EFFORT_RESERVED}" 是内部保留值，不应提交`);
    } else {
      out.reasoningEffort = v;
    }
  }

  // ── 工具调用次数上限（2026-11-19）：越界 fail-loud，不静默钳制 ──
  // 静默把 1 钳到 2、把 99 钳到 30，界面会显示"你设的是 99"而实际跑 30 —— 属于说谎。
  // 缺字段 = 沿用基底（读取路径的基底是默认值 10，因此**读出来恒有上限**）。
  if (obj.maxToolCalls !== undefined) {
    const v = obj.maxToolCalls;
    if (typeof v !== 'number' || !Number.isInteger(v) || v < FIND_MIN_TOOL_CALLS || v > FIND_MAX_TOOL_CALLS) {
      failField(
        'find.maxToolCalls',
        `应为 ${FIND_MIN_TOOL_CALLS}~${FIND_MAX_TOOL_CALLS} 之间的整数（没有"不限制"），实际=${String(v)}`,
      );
    } else {
      out.maxToolCalls = v;
    }
  }

  // ── 硬超时（2026-11-25）：越界 fail-loud，不静默钳制 ──
  // 静默把 5s 提到 10s、把 999s 压到 300s，界面会显示"你设的值"而实际跑另一个 —— 属于说谎。
  if (obj.timeoutMs !== undefined) {
    const v = obj.timeoutMs;
    if (typeof v !== 'number' || !Number.isInteger(v) || v < FIND_MIN_TIMEOUT_MS || v > FIND_MAX_TIMEOUT_MS) {
      failField(
        'find.timeoutMs',
        `应为 ${FIND_MIN_TIMEOUT_MS}~${FIND_MAX_TIMEOUT_MS} 之间的整数毫秒，实际=${String(v)}`,
      );
    } else {
      out.timeoutMs = v;
    }
  }

  // ── 新建事件后自动触发（2026-12-10）：缺字段沿用基底（默认 true），非法值 fail-loud ──
  if (obj.autoRun !== undefined) {
    if (typeof obj.autoRun !== 'boolean') {
      failField('find.autoRun', '应为布尔值');
    } else {
      out.autoRun = obj.autoRun;
    }
  }

  // ── MCP 创建事件后等待自动查找（2026-12-24）：缺字段沿用基底（默认 true），非法值 fail-loud ──
  if (obj.waitOnCreate !== undefined) {
    if (typeof obj.waitOnCreate !== 'boolean') {
      failField('find.waitOnCreate', '应为布尔值');
    } else {
      out.waitOnCreate = obj.waitOnCreate;
    }
  }

  // ── skill ↔ tool 依赖（看归一化后的 tools）──
  const blocked = out.skills.filter((s) => {
    const need = FIND_SKILL_REQUIRED_TOOLS[s.id];
    return need !== undefined && s.enabled && out.tools[need] !== true;
  });
  for (const s of blocked) {
    const need = FIND_SKILL_REQUIRED_TOOLS[s.id]!;
    if (opts?.skillDependencySoft === true) {
      s.enabled = false;
      opts.softNotes?.push(`查找 skill「${s.name}」依赖的工具 ${need} 未启用，已自动停用该 skill（其余配置照常读取）`);
    } else {
      issues.push({
        path: 'find.skills',
        message: `查找 skill「${s.name}」需要先启用工具 ${need}，否则它无法工作`,
      });
    }
  }

  return out;
}

/** `shared` / `analysis` 两域共用的字段解析结果（缺键 = 该键不参与，区别于"显式空值"） */
interface SharedFieldsParse {
  targetDirs?: AnalysisTargetConfig;
  targetDirSources?: Record<string, 'web' | 'cli'>;
  scopeLinks?: ScopeLink[];
  resources?: Record<string, SharedResourceEntry[]>;
  /**
   * **目录描述生成提示词**（R2 的 AI 生成/修改，2026-12-14）。
   *
   * **缺省 = 不落盘**：生成时才回退 `DEFAULT_DIR_AGENTS_PROMPT`。
   * 为什么默认不下发：本能力暂无编辑入口，默认值一旦随配置写盘，后续改进默认文案
   * 就再也落不到老安装上（表现为"内置提示词永远停在上个版本"）。
   * 与其它能力提示词同口径：上限 `CAPABILITY_PROMPT_MAX_CHARS`，只影响生成，不影响已保存的描述。
   */
  prompt?: CapabilityPrompt;
  /** 模型配置列表（仅 `shared` 域，2026-12-17） */
  models?: SharedModelEntry[];
  /** 启用中的模型条目 id（仅 `shared` 域） */
  activeModelId?: string;
}

/**
 * 解析「代码目录 + 关联知识库」这一组字段（`shared` 与旧 `analysis` 共用）。
 *
 * 抽出原因：这两项现在既是**共用配置**（`shared`），又要继续被旧 `analysis` 域解析（迁移 + 回滚）。
 * 两处各写一套的话，加一条校验规则时必然漏一侧，而漏的那侧只会静默少校验。
 *
 * @param at 字段路径前缀（`analysis` / `shared`）—— 400 回应里的报错路径必须指回用户实际写的键
 * @param failField 非法字段的上报（软通道 = 只忽略该项；严格 = 进 issues → 400）
 * @param noteField 只提示、不丢弃（截断 / 去重覆盖）
 */
function parseSharedFields(
  obj: Record<string, unknown>,
  at: 'analysis' | 'shared',
  failField: (fieldPath: string, message: string) => void,
  noteField: (fieldPath: string, message: string) => void,
  existingModelIds?: ReadonlySet<string>,
): SharedFieldsParse {
  const out: SharedFieldsParse = {};

  // targetDirs
  if (obj.targetDirs !== undefined) {
    const td = obj.targetDirs;
    if (td === null || typeof td !== 'object' || Array.isArray(td)) {
      failField(`${at}.targetDirs`, '应为对象 { byScope }');
    } else {
      const tdObj = td as Record<string, unknown>;
      const nextTarget: AnalysisTargetConfig = { byScope: {} };
      // 2026-12-14（用户拍板）：`defaultDir` 已废弃，读取时**静默忽略**、保存不写出。
      // 不报 issue 是刻意的 —— 老配置升级后弹"字段非法"只会让人以为配置坏了。
      // 同路径多库的唯一性不在此处一刀切：历史配置与 code-roots 的 aliases 合并依赖它，
      // 只在保存路径对「本次新引入的冲突」拦截（见 savePromptConfig）。
      if (tdObj.byScope !== undefined) {
        if (tdObj.byScope === null || typeof tdObj.byScope !== 'object' || Array.isArray(tdObj.byScope)) {
          failField(`${at}.targetDirs.byScope`, '应为对象 { scope: 目录路径 }');
        } else {
          for (const [scopeKey, dirVal] of Object.entries(tdObj.byScope as Record<string, unknown>)) {
            const key = scopeKey.trim();
            if (!key || FORBIDDEN_RECORD_KEYS.has(key)) {
              failField(`${at}.targetDirs.byScope.${scopeKey}`, 'scope 名称非法');
              continue;
            }
            const checked = validateTargetDirString(dirVal);
            if (!checked.ok) {
              failField(`${at}.targetDirs.byScope.${key}`, checked.message);
              continue;
            }
            if (checked.value) nextTarget.byScope[key] = checked.value;
          }
        }
      }
      out.targetDirs = nextTarget;
      // 映射来源（仅 shared 域；旧 analysis 不输出）：key 必须存在于 byScope，值只认 web / cli
      if (at === 'shared' && obj.targetDirSources !== undefined) {
        const rawSources = obj.targetDirSources;
        if (rawSources === null || typeof rawSources !== 'object' || Array.isArray(rawSources)) {
          failField('shared.targetDirSources', '应为对象 { scope: "web" | "cli" }');
        } else {
          const sources: Record<string, 'web' | 'cli'> = {};
          for (const [scopeKey, value] of Object.entries(rawSources as Record<string, unknown>)) {
            const key = scopeKey.trim();
            if (!key || !(key in nextTarget.byScope)) continue;
            if (value !== 'web' && value !== 'cli') {
              failField(`shared.targetDirSources.${key}`, '来源只能是 "web" 或 "cli"');
              continue;
            }
            sources[key] = value;
          }
          if (Object.keys(sources).length > 0) out.targetDirSources = sources;
        }
      }
    }
  }

  // scopeLinks（知识库关联边表，2026-12-02 · REQ-20261201-002）
  //
  // ★ 全部走 failField（soft 通道）：单条非法只跳过该条，**不触发整份回退默认**。
  //   为什么这么严：一条手改坏的边不该把提示词 / skill / 工具开关一起打回默认值。
  if (obj.scopeLinks !== undefined) {
    const rawLinks = obj.scopeLinks;
    if (!Array.isArray(rawLinks)) {
      // 非数组（含手改成 {} 的）→ 忽略整段，视为"没有关联"
      failField(`${at}.scopeLinks`, '应为数组 [{ from, to, description, at }]');
    } else {
      const outLinks: ScopeLink[] = [];
      /** (from,to) → 在 outLinks 里的下标（重复时后者覆盖前者） */
      const index = new Map<string, number>();

      for (let i = 0; i < rawLinks.length; i += 1) {
        const fieldPath = `${at}.scopeLinks[${i}]`;
        const item = rawLinks[i];
        if (item === null || typeof item !== 'object' || Array.isArray(item)) {
          failField(fieldPath, '应为对象 { from, to, description, at }');
          continue;
        }
        const rec = item as Record<string, unknown>;

        // from / to：非空字符串 + 字符集合法 + 命中保留键黑名单
        const from = typeof rec.from === 'string' ? rec.from.trim() : '';
        const to = typeof rec.to === 'string' ? rec.to.trim() : '';
        if (!from || !to) {
          failField(fieldPath, 'from 与 to 都必须是非空字符串');
          continue;
        }
        if (FORBIDDEN_RECORD_KEYS.has(from) || FORBIDDEN_RECORD_KEYS.has(to)) {
          failField(fieldPath, `from/to 不能是保留键（${from} → ${to}）`);
          continue;
        }
        try {
          validateScope(from);
          validateScope(to);
        } catch (err) {
          failField(fieldPath, `from/to 不是合法库名：${(err as Error).message}`);
          continue;
        }
        if (from === to) {
          failField(fieldPath, '不能关联自己（from === to）');
          continue;
        }

        // description：必填；超长**截断**而非丢弃（用户本意是保留这条关联）
        const rawDesc = typeof rec.description === 'string' ? rec.description : '';
        const desc = rawDesc.replace(/\s+/g, ' ').trim();
        if (!desc) {
          failField(fieldPath, '描述不能为空（AI 靠它判断是否跨库）');
          continue;
        }
        let description = desc;
        if (desc.length > SCOPE_LINKS_DESC_MAX_CHARS) {
          description = `${desc.slice(0, SCOPE_LINKS_DESC_MAX_CHARS)}…`;
          // 只提示不丢弃：这条关联仍然生效，只是描述被截短
          noteField(`${fieldPath}.description`, `超过 ${SCOPE_LINKS_DESC_MAX_CHARS} 字，已截断（关联本身保留）`);
        }

        // at：非法则补当前时间（不阻断 —— 它只是展示用的元数据）
        const rawAt = typeof rec.at === 'string' ? rec.at : '';
        const atIso = Number.isFinite(Date.parse(rawAt)) ? new Date(rawAt).toISOString() : new Date().toISOString();

        const link: ScopeLink = { from, to, description, at: atIso };
        const key = `${from}\u0000${to}`;
        const prev = index.get(key);
        if (prev !== undefined) {
          // 重复 (from,to)：**后者覆盖前者**（用户"删了再加"应看到新描述）
          outLinks[prev] = link;
          noteField(fieldPath, '与前面的关联重复，已用较新的一条覆盖（关联仍生效）');
        } else if (outLinks.length >= SCOPE_LINKS_LIMIT) {
          // 达到配置级硬上限后不再收（一次提示，不逐条刷屏）
          failField(fieldPath, `关联总数超过上限 ${SCOPE_LINKS_LIMIT}，本条已忽略`);
        } else {
          index.set(key, outLinks.length);
          outLinks.push(link);
        }
      }

      out.scopeLinks = outLinks;
    }
  }

  /*
   * resources（R3，仅 `shared` 域有）：`{ scope: [{name, dir}] }`。
   *
   * 校验口径与主目录一致（绝对路径 / 禁系统路径 / scope 名合法），额外三条：
   * · 资源名必须过 `resourceGroupName`（它是 group 名，带 `/` 会写出 KB 目录之外）；
   * · 同一 scope 内名字唯一（描述落点就是 group，重名等于互相覆盖）；
   * · 同一 scope 内目录唯一（同一仓库挂两次只会白白占根额度）。
   */
  if (at === 'shared' && obj.resources !== undefined) {
    const raw = obj.resources;
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
      failField('shared.resources', '应为对象 { scope: [{ name, dir }] }');
    } else {
      const next: Record<string, SharedResourceEntry[]> = {};
      for (const [scopeKey, listVal] of Object.entries(raw as Record<string, unknown>)) {
        const scope = scopeKey.trim();
        if (!scope || FORBIDDEN_RECORD_KEYS.has(scope)) {
          failField(`shared.resources.${scopeKey}`, 'scope 名称非法');
          continue;
        }
        if (!Array.isArray(listVal)) {
          failField(`shared.resources.${scope}`, '应为数组 [{ name, dir }]');
          continue;
        }
        if (listVal.length > SHARED_RESOURCES_PER_SCOPE_MAX) {
          failField(
            `shared.resources.${scope}`,
            `关联资源最多 ${SHARED_RESOURCES_PER_SCOPE_MAX} 个，实际 ${listVal.length}`,
          );
          continue;
        }
        const entries: SharedResourceEntry[] = [];
        const seenNames = new Set<string>();
        const seenDirs = new Set<string>();
        for (let i = 0; i < listVal.length; i += 1) {
          const item = listVal[i];
          const fieldPath = `shared.resources.${scope}[${i}]`;
          if (item === null || typeof item !== 'object' || Array.isArray(item)) {
            failField(fieldPath, '应为对象 { name, dir }');
            continue;
          }
          const rec = item as Record<string, unknown>;
          const name = resourceGroupName(typeof rec.name === 'string' ? rec.name : '');
          if (name === null) {
            failField(`${fieldPath}.name`, '资源名非法（单段名称、不含路径分隔符与空白、不得用 __root__ / assets）');
            continue;
          }
          if (seenNames.has(name)) {
            failField(`${fieldPath}.name`, `资源名重复：${name}`);
            continue;
          }
          const checked = validateTargetDirString(rec.dir);
          if (!checked.ok) {
            failField(`${fieldPath}.dir`, checked.message);
            continue;
          }
          if (!checked.value) {
            failField(`${fieldPath}.dir`, '目录不能为空');
            continue;
          }
          if (seenDirs.has(checked.value)) {
            failField(`${fieldPath}.dir`, '同一库下该目录已挂为资源');
            continue;
          }
          seenNames.add(name);
          seenDirs.add(checked.value);
          entries.push({ name, dir: checked.value });
        }
        // 空数组不落盘（"没有资源"与"配了 0 个"是同一件事）
        if (entries.length > 0) next[scope] = entries;
      }
      out.resources = next;
    }
  }

  // prompt（仅 `shared` 域：目录描述生成的提示词）
  if (at === 'shared' && obj.prompt !== undefined) {
    const p = obj.prompt;
    if (p === null || typeof p !== 'object' || Array.isArray(p)) {
      failField('shared.prompt', '应为对象 { content }');
    } else {
      const content = (p as Record<string, unknown>).content;
      if (typeof content !== 'string') {
        failField('shared.prompt.content', '应为字符串');
      } else if (content.length > CAPABILITY_PROMPT_MAX_CHARS) {
        failField('shared.prompt.content', `不得超过 ${CAPABILITY_PROMPT_MAX_CHARS} 字，实际 ${content.length}`);
      } else {
        out.prompt = {
          content,
          at: typeof (p as Record<string, unknown>).at === 'string' ? String((p as Record<string, unknown>).at) : BUILTIN_AT,
          ...(typeof (p as Record<string, unknown>).edited === 'boolean'
            ? { edited: (p as Record<string, unknown>).edited as boolean }
            : {}),
        };
      }
    }
  }

  // models / activeModelId（仅 `shared` 域：模型配置列表，2026-12-17 · REQ-20261217-001）
  //
  // 条目 = { id, model（模型ID）, baseURL, apiKey?, 可选 8 项 }；
  // 「启用中」= activeModelId 指向条目的 id；缺省/失效 → 回落 config.yaml 的 llm 段。
  if (at === 'shared' && obj.models !== undefined) {
    const rawModels = obj.models;
    if (!Array.isArray(rawModels)) {
      failField('shared.models', '应为数组 [{ id, model, baseURL, apiKey?, … }]');
    } else if (rawModels.length > SHARED_MODELS_MAX) {
      failField('shared.models', `模型最多 ${SHARED_MODELS_MAX} 个，实际 ${rawModels.length}`);
    } else {
      const INT_KEYS = ['contextChars', 'requestTimeoutMs', 'maxTokens', 'maxImagesPerMessage', 'maxImageBytes'] as const;
      const BOOL_KEYS = ['supportsTools', 'supportsImages'] as const;
      const KNOWN_KEYS = new Set<string>([
        'id', 'model', 'baseURL', 'apiKey', 'temperature',
        ...INT_KEYS, ...BOOL_KEYS,
      ]);
      const entries: SharedModelEntry[] = [];
      const seenIds = new Set<string>();
      for (let i = 0; i < rawModels.length; i += 1) {
        const item = rawModels[i];
        const fp = `shared.models[${i}]`;
        if (item === null || typeof item !== 'object' || Array.isArray(item)) {
          failField(fp, '应为对象 { id, model, baseURL, apiKey?, … }');
          continue;
        }
        const rec = item as Record<string, unknown>;
        for (const key of Object.keys(rec)) {
          if (!KNOWN_KEYS.has(key)) {
            failField(`${fp}.${key}`, '未知字段（支持 id / model / baseURL / apiKey / contextChars / requestTimeoutMs / maxTokens / temperature / supportsTools / supportsImages / maxImagesPerMessage / maxImageBytes）');
          }
        }
        const id = typeof rec.id === 'string' ? rec.id.trim() : '';
        if (!id) { failField(`${fp}.id`, '应为非空字符串'); continue; }
        if (seenIds.has(id)) { failField(`${fp}.id`, `模型 id 重复：${id}`); continue; }
        const model = typeof rec.model === 'string' ? rec.model.trim() : '';
        const baseURL = typeof rec.baseURL === 'string' ? rec.baseURL.trim() : '';
        if (!model) failField(`${fp}.model`, '模型ID不能为空');
        if (!baseURL) failField(`${fp}.baseURL`, '模型地址不能为空');
        if (!model || !baseURL) continue;
        const entry: SharedModelEntry = { id, model, baseURL };
        if (rec.apiKey === null) {
          // 显式清除该条覆盖密钥（与 `activeModelId` 的 null 归一口径一致）：条目不落 apiKey，
          // 并由 `savePromptConfig` 跳过「按 id 继承」，否则盘上旧密钥会被补回来。
        } else if (rec.apiKey !== undefined) {
          const apiKey = typeof rec.apiKey === 'string' ? rec.apiKey.trim() : '';
          if (!apiKey) failField(`${fp}.apiKey`, '应为非空字符串；不填该键 = 沿用该条既有密钥，要清除请显式传 null');
          else entry.apiKey = apiKey;
        }
        if (rec.temperature !== undefined) {
          const v = rec.temperature;
          if (typeof v !== 'number' || !Number.isFinite(v)) failField(`${fp}.temperature`, '应为数字');
          else entry.temperature = v;
        }
        for (const key of INT_KEYS) {
          if (rec[key] === undefined) continue;
          const v = rec[key];
          if (typeof v !== 'number' || !Number.isInteger(v) || v <= 0) failField(`${fp}.${key}`, '应为正整数');
          // 界面模型的 contextChars 与对话域共用同一硬上界，否则条目能绕过护栏把占比分母撑爆
          else if (key === 'contextChars' && v > CONTEXT_CHARS_MAX) {
            failField(`${fp}.${key}`, `不得超过 ${CONTEXT_CHARS_MAX}（与对话上下文上限同源，分母过大会让占比与预警失去意义）`);
          } else entry[key] = v;
        }
        for (const key of BOOL_KEYS) {
          if (rec[key] === undefined) continue;
          const v = rec[key];
          if (typeof v !== 'boolean') failField(`${fp}.${key}`, '应为布尔值（true / false）');
          else entry[key] = v;
        }
        seenIds.add(id);
        entries.push(entry);
      }
      out.models = entries;
    }
  }
  if (at === 'shared' && obj.activeModelId !== undefined) {
    const rawActive = obj.activeModelId;
    if (rawActive !== null) {
      if (typeof rawActive !== 'string') {
        failField('shared.activeModelId', '应为字符串（模型 id）');
      } else {
        const id = rawActive.trim();
        if (id) out.activeModelId = id;
      }
    }
  }
  if (out.activeModelId !== undefined
    && !(out.models ?? []).some((m) => m.id === out.activeModelId)
    // 本次没提交 `models` 时，盘上既有条目同样是合法目标（保存路径随后会整表沿用磁盘现值）——
    // 否则「只切启用项」的写法会被自己报「指向不存在的模型」，与"键缺省 = 不涉及"自相矛盾。
    && !(out.models === undefined && existingModelIds?.has(out.activeModelId))) {
    // 指向不存在的模型：严格通道报 400；软通道忽略（= 回落部署默认）
    failField('shared.activeModelId', `指向不存在的模型：${out.activeModelId}`);
    delete out.activeModelId;
  }

  return out;
}

/**
 * 解析 `shared` 域（AI 资源共用配置）。
 *
 * 软通道口径与 `analysis` 一致（`sharedSoft`）：读取路径里任一项非法**只忽略该项并写 softNotes**，
 * 绝不进 issues —— 否则一个笔误会把提示词 / skill / 工具开关一起打成默认值。
 */
function normalizeSharedSection(
  raw: unknown,
  issues: PromptConfigIssue[],
  opts?: NormalizePromptConfigOptions,
): SharedConfig {
  const out = defaultSharedConfig();
  const soft = opts?.sharedSoft === true;
  const failField = (fieldPath: string, message: string): void => {
    if (soft) {
      opts?.softNotes?.push(`${fieldPath}：${message}（已忽略该项，其余配置照常读取）`);
      return;
    }
    issues.push({ path: fieldPath, message });
  };
  const noteField = (fieldPath: string, message: string): void => {
    if (soft) opts?.softNotes?.push(`${fieldPath}：${message}`);
  };

  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    failField('shared', '应为对象 { targetDirs, scopeLinks? }');
    return out;
  }
  const parsed = parseSharedFields(raw as Record<string, unknown>, 'shared', failField, noteField, opts?.existingModelIds);
  if (parsed.targetDirs) out.targetDirs = parsed.targetDirs;
  if (parsed.targetDirSources) out.targetDirSources = parsed.targetDirSources;
  if (parsed.scopeLinks) out.scopeLinks = parsed.scopeLinks;
  if (parsed.resources) out.resources = parsed.resources;
  if (parsed.prompt) out.prompt = parsed.prompt;
  if (parsed.models !== undefined && parsed.models.length > 0) out.models = parsed.models;
  if (parsed.activeModelId !== undefined) out.activeModelId = parsed.activeModelId;
  return out;
}

function normalizeAnalysisSection(
  raw: unknown,
  issues: PromptConfigIssue[],
  opts?: NormalizePromptConfigOptions,
): AnalysisConfig {
  const out = defaultAnalysisConfig();
  const soft = opts?.analysisSoft === true;
  const failField = (fieldPath: string, message: string): void => {
    if (soft) {
      opts?.softNotes?.push(`${fieldPath}：${message}（已忽略该项，其余配置照常读取）`);
      return;
    }
    issues.push({ path: fieldPath, message });
  };
  /**
   * 只提示、**不丢弃**（如"超长已截断""重复已用新的覆盖"）。
   *
   * 与 `failField` 的区别：那些情形该项仍然生效（只是被修正），说"已忽略该项"是错的，
   * 会让用户以为配置丢了。非软通道下这类提示不进 `issues`（进 issues 会触发整份回退）。
   */
  const noteField = (fieldPath: string, message: string): void => {
    if (soft) opts?.softNotes?.push(`${fieldPath}：${message}`);
  };

  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    failField('analysis', '应为对象');
    return out;
  }
  const obj = raw as Record<string, unknown>;

  // targetDirs / scopeLinks：与 `shared` 域**共用同一份解析**（见 `parseSharedFields`）。
  //   两处各写一套的话，加一条校验规则时必然漏一侧 —— 而漏的那侧只会静默少校验。
  const sharedFields = parseSharedFields(obj, 'analysis', failField, noteField);
  if (sharedFields.targetDirs) out.targetDirs = sharedFields.targetDirs;
  if (sharedFields.scopeLinks) out.scopeLinks = sharedFields.scopeLinks;



  // prompt
  if (obj.prompt !== undefined) {
    const p = obj.prompt;
    if (p === null || typeof p !== 'object' || Array.isArray(p)) {
      failField('analysis.prompt', '应为对象 { content }');
    } else {
      const content = (p as Record<string, unknown>).content;
      if (typeof content !== 'string') {
        failField('analysis.prompt.content', '应为字符串');
      } else if (content.length > CAPABILITY_PROMPT_MAX_CHARS) {
        failField('analysis.prompt.content', `不得超过 ${CAPABILITY_PROMPT_MAX_CHARS} 字，实际 ${content.length}`);
      } else {
        out.prompt = {
          content,
          at: typeof (p as Record<string, unknown>).at === 'string' ? String((p as Record<string, unknown>).at) : BUILTIN_AT,
          ...(typeof (p as Record<string, unknown>).edited === 'boolean'
            ? { edited: (p as Record<string, unknown>).edited as boolean }
            : {}),
        };
      }
    }
  }

  // tools（放在 skills 之前，方便后置校验 skill ↔ tool 依赖）
  if (obj.tools !== undefined) {
    const t = obj.tools;
    if (t === null || typeof t !== 'object' || Array.isArray(t)) {
      failField('analysis.tools', '应为对象 { 工具名: 布尔值 }');
    } else {
      const tools: Record<string, boolean> = defaultAnalysisTools();
      for (const [name, value] of Object.entries(t as Record<string, unknown>)) {
        if (!ANALYSIS_TOOL_NAMES.includes(name)) {
          failField(`analysis.tools.${name}`, `未知分析工具名（可用：${ANALYSIS_TOOL_NAMES.join(' | ')}）`);
          continue;
        }
        if (typeof value !== 'boolean') {
          failField(`analysis.tools.${name}`, '应为布尔值');
          continue;
        }
        tools[name] = value;
      }
      out.tools = tools;
    }
  }

  // recall（分析前预取）
  if (obj.recall !== undefined) {
    const rc = obj.recall;
    if (rc === null || typeof rc !== 'object' || Array.isArray(rc)) {
      failField('analysis.recall', '应为对象 { enabled, limit }');
    } else {
      const rcObj = rc as Record<string, unknown>;
      const next: AnalysisRecallConfig = { ...out.recall };
      if (rcObj.enabled !== undefined) {
        if (typeof rcObj.enabled !== 'boolean') {
          failField('analysis.recall.enabled', '应为布尔值');
        } else {
          next.enabled = rcObj.enabled;
        }
      }
      if (rcObj.limit !== undefined) {
        if (typeof rcObj.limit !== 'number' || !Number.isInteger(rcObj.limit) || rcObj.limit < 1 || rcObj.limit > 10) {
          failField('analysis.recall.limit', '应为 1–10 的整数');
        } else {
          next.limit = rcObj.limit;
        }
      }
      out.recall = next;
    }
  }

  // skills
  if (obj.skills !== undefined) {
    const list = obj.skills;
    if (!Array.isArray(list)) {
      failField('analysis.skills', '应为数组');
    } else if (list.length > MAX_SKILLS) {
      failField('analysis.skills', `最多 ${MAX_SKILLS} 条，实际 ${list.length}`);
    } else {
      const seenIds = new Set<string>();
      const seenNames = new Set<string>();
      const skills: PromptSkill[] = [];
      let skillFailed = false;
      list.forEach((item, i) => {
        const at = `analysis.skills[${i}]`;
        if (item === null || typeof item !== 'object' || Array.isArray(item)) {
          failField(at, '应为对象');
          skillFailed = true;
          return;
        }
        const it = item as Record<string, unknown>;
        const id = typeof it.id === 'string' ? it.id : '';
        if (!SKILL_ID_RE.test(id)) {
          failField(`${at}.id`, 'id 需为小写字母/数字开头、可含连字符（≤64 字符）');
          skillFailed = true;
          return;
        }
        if (seenIds.has(id)) {
          failField(`${at}.id`, `id 重复：${id}`);
          skillFailed = true;
          return;
        }
        seenIds.add(id);
        const builtinName = BUILTIN_ANALYSIS_SKILL_NAMES[id];
        const name = builtinName ?? (typeof it.name === 'string' ? it.name.trim() : '');
        if (!name) {
          failField(`${at}.name`, '名称不能为空');
          skillFailed = true;
        } else if (name.length > SKILL_NAME_MAX_CHARS) {
          failField(`${at}.name`, `名称不得超过 ${SKILL_NAME_MAX_CHARS} 字`);
          skillFailed = true;
        } else {
          const exempt = builtinName !== undefined
            || opts?.skillNameSoft === true
            || opts?.existingAnalysisSkillNames?.has(name) === true;
          if (!exempt && !SKILL_NAME_RE.test(name)) {
            failField(`${at}.name`, `名称须为英文：${SKILL_NAME_RULE_HINT}（例：code-locate）`);
            skillFailed = true;
          } else if (seenNames.has(name.toLowerCase())) {
            failField(`${at}.name`, `名称重复：${name}`);
            skillFailed = true;
          }
        }
        seenNames.add(name.toLowerCase());
        const description = typeof it.description === 'string' ? it.description.trim() : '';
        if (description.length > SKILL_DESC_MAX_CHARS) {
          failField(`${at}.description`, `描述不得超过 ${SKILL_DESC_MAX_CHARS} 字，实际 ${description.length}`);
          skillFailed = true;
        }
        const content = typeof it.content === 'string' ? it.content : '';
        if (content.length > SKILL_MAX_CHARS) {
          failField(`${at}.content`, `不得超过 ${SKILL_MAX_CHARS} 字，实际 ${content.length}`);
          skillFailed = true;
        }
        skills.push({
          id,
          name,
          description,
          content,
          builtin: BUILTIN_ANALYSIS_SKILL_IDS.includes(id),
          ...(typeof it.edited === 'boolean' ? { edited: it.edited } : {}),
          enabled: it.enabled !== false,
          at: typeof it.at === 'string' ? it.at : BUILTIN_AT,
        });
      });
      if (!skillFailed) {
        for (const builtinId of BUILTIN_ANALYSIS_SKILL_IDS) {
          if (!skills.some((s) => s.id === builtinId)) skills.push(builtinAnalysisSkill(builtinId));
        }
        out.skills = skills;
      }
    }
  }

  // maxRounds / maxFiles（2026-11-18 取消：旧配置里的这两个键静默忽略）

  // reasoningEffort
  if (obj.reasoningEffort !== undefined) {
    const v = obj.reasoningEffort;
    const effortSoft = opts?.effortSoft === true;
    const rejectEffort = (msg: string, dropField: boolean): void => {
      if (!effortSoft && !soft) {
        issues.push({ path: 'analysis.reasoningEffort', message: msg });
        return;
      }
      opts?.softNotes?.push(
        `AI 分析思考级别：${msg}（${dropField ? '已忽略该字段' : '仍会按此值发送，可在设置页点「恢复默认」'}，其余配置照常读取）`,
      );
      if (!dropField && typeof v === 'string' && v.trim() !== '') out.reasoningEffort = v;
    };
    const options = opts?.effortOptions;
    const known = typeof v === 'string' && v === opts?.existingAnalysisEffort;
    if (typeof v !== 'string') {
      rejectEffort('应为字符串', true);
    } else if (!v.trim() || v.length > REASONING_EFFORT_MAX_CHARS) {
      rejectEffort(`应为 1–${REASONING_EFFORT_MAX_CHARS} 字符的非空字符串`, true);
    } else if (v === REASONING_EFFORT_RESERVED) {
      rejectEffort(`"${REASONING_EFFORT_RESERVED}" 是内部保留值，不应提交`, true);
    } else if (!known && options === undefined) {
      rejectEffort('未配置可选档位清单（config.yaml 的 llm.reasoningEfforts）', false);
    } else if (!known && !(options as readonly string[]).includes(v)) {
      rejectEffort(`不在可选档位清单内（可用：${(options as readonly string[]).join(' | ') || '（清单为空）'}）`, false);
    } else {
      out.reasoningEffort = v;
    }
  }

  // skill ↔ tool 前置依赖
  const blocked = out.skills.filter((s) => {
    const need = ANALYSIS_SKILL_REQUIRED_TOOLS[s.id];
    return need !== undefined && s.enabled && out.tools[need] !== true;
  });
  if (blocked.length > 0) {
    if (opts?.skillDependencySoft === true) {
      for (const s of blocked) s.enabled = false;
      for (const s of blocked) {
        const need = ANALYSIS_SKILL_REQUIRED_TOOLS[s.id]!;
        opts.softNotes?.push(`AI 分析 skill「${s.name}」依赖的工具 ${need} 未启用，已自动停用该 skill`);
      }
    } else {
      for (const s of blocked) {
        issues.push({
          path: 'analysis.skills',
          message: `AI 分析 skill「${s.name}」需要先启用工具 ${ANALYSIS_SKILL_REQUIRED_TOOLS[s.id]}，否则它无法工作`,
        });
      }
    }
  }

  return out;
}

export function normalizePromptConfig(
  input: unknown,
  issues: PromptConfigIssue[],
  opts?: NormalizePromptConfigOptions,
): PromptConfig {
  const out = defaultPromptConfig();
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    issues.push({ path: '(root)', message: '应为对象' });
    return out;
  }
  const obj = input as Record<string, unknown>;

  // prompt
  if (obj.prompt !== undefined) {
    const p = obj.prompt;
    if (p === null || typeof p !== 'object' || Array.isArray(p)) {
      issues.push({ path: 'prompt', message: '应为对象 { content }' });
    } else {
      const content = (p as Record<string, unknown>).content;
      if (typeof content !== 'string') {
        issues.push({ path: 'prompt.content', message: '应为字符串' });
      } else if (content.length > PROMPT_MAX_CHARS) {
        issues.push({ path: 'prompt.content', message: `不得超过 ${PROMPT_MAX_CHARS} 字，实际 ${content.length}` });
      } else {
        out.prompt = {
          content,
          at: typeof (p as Record<string, unknown>).at === 'string' ? String((p as Record<string, unknown>).at) : BUILTIN_AT,
          ...(typeof (p as Record<string, unknown>).edited === 'boolean'
            ? { edited: (p as Record<string, unknown>).edited as boolean }
            : {}),
        };
      }
    }
  }

  // 能力级提示词（AI 分析 / AI 查找，2026-11-15）—— **读取宽松 / 保存严格**
  //   读取路径（capabilityPromptSoft）非法时只忽略该字段并写 softNotes：
  //   这两个字段是"提前设计"的可选能力，若报 issue 会触发整份回退默认，
  //   把用户的对话提示词 / skill / 工具开关一起打回内置值（磁盘内容其实没变）。
  for (const key of CAPABILITY_PROMPT_KEYS) {
    const raw = obj[key];
    if (raw === undefined) continue;
    /** 非法：软通道 → 忽略该字段 + 说明；严格（保存）→ 进 issues（400 且不落盘） */
    const reject = (message: string): void => {
      if (opts?.capabilityPromptSoft === true) {
        opts.softNotes?.push(`${key}：${message}（已忽略该字段，其余配置照常读取）`);
        return;
      }
      issues.push({ path: key, message });
    };
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
      reject('应为对象 { content }');
      continue;
    }
    const item = raw as Record<string, unknown>;
    const content = item.content;
    if (typeof content !== 'string') {
      reject('content 应为字符串');
      continue;
    }
    if (content.length > CAPABILITY_PROMPT_MAX_CHARS) {
      reject(`content 不得超过 ${CAPABILITY_PROMPT_MAX_CHARS} 字，实际 ${content.length}`);
      continue;
    }
    out[key] = {
      content,
      at: typeof item.at === 'string' ? item.at : BUILTIN_AT,
    };
  }

  // skills
  if (obj.skills !== undefined) {
    const list = obj.skills;
    if (!Array.isArray(list)) {
      issues.push({ path: 'skills', message: '应为数组' });
    } else if (list.length > MAX_SKILLS) {
      issues.push({ path: 'skills', message: `最多 ${MAX_SKILLS} 条，实际 ${list.length}` });
    } else {
      const seenIds = new Set<string>();
      const seenNames = new Set<string>();
      const skills: PromptSkill[] = [];
      list.forEach((item, i) => {
        const at = `skills[${i}]`;
        if (item === null || typeof item !== 'object' || Array.isArray(item)) {
          issues.push({ path: at, message: '应为对象' });
          return;
        }
        const it = item as Record<string, unknown>;
        const id = typeof it.id === 'string' ? it.id : '';
        if (!SKILL_ID_RE.test(id)) {
          issues.push({ path: `${at}.id`, message: 'id 需为小写字母/数字开头、可含连字符（≤64 字符）' });
          return;
        }
        if (seenIds.has(id)) {
          issues.push({ path: `${at}.id`, message: `id 重复：${id}` });
          return;
        }
        seenIds.add(id);
        // ★ 内置 skill 的名称**由服务端强制**（与 `builtin` 字段同一模式，不看客户端传值）：
        //   内置条目在界面上不可改名，名称只能由 `BUILTIN_SKILL_NAMES` 决定 —— 顺带让老配置里的
        //   历史中文名（`知识库检索`）在**读取时**即完成迁移，无需单独的迁移脚本。
        const builtinName = BUILTIN_SKILL_NAMES[id];
        const name = builtinName ?? (typeof it.name === 'string' ? it.name.trim() : '');
        if (!name) {
          issues.push({ path: `${at}.name`, message: '名称不能为空' });
        } else if (name.length > SKILL_NAME_MAX_CHARS) {
          issues.push({ path: `${at}.name`, message: `名称不得超过 ${SKILL_NAME_MAX_CHARS} 字` });
        } else {
          /**
           * 英文口径（2026-11-11 用户拍板）—— 三处豁免，各自对应一种不能炸的场景：
           *   ① 内置名：常量自己定的，恒合法；
           *   ② 读取路径（`skillNameSoft`）：报 issue 会导致整份回退默认，老配置会"凭空丢失"；
           *   ③ 保存路径下与磁盘同名的既有值：老配置里的中文名不能让用户连开关都改不了。
           * 查重按**小写**比对：目录里 `Foo` 与 `foo` 对 AI 是不可分辨的两条，放过去等于埋歧义。
           */
          const exempt = builtinName !== undefined
            || opts?.skillNameSoft === true
            || opts?.existingSkillNames?.has(name) === true;
          if (!exempt && !SKILL_NAME_RE.test(name)) {
            issues.push({ path: `${at}.name`, message: `名称须为英文：${SKILL_NAME_RULE_HINT}（例：knowledge-retrieval）` });
          } else if (seenNames.has(name.toLowerCase())) {
            issues.push({ path: `${at}.name`, message: `名称重复：${name}` });
          }
        }
        seenNames.add(name.toLowerCase());
        // 描述：**允许缺失**（旧配置没有该字段）→ 空串；超上限即不合格（SKILL.md 规范）。
        const description = typeof it.description === 'string' ? it.description.trim() : '';
        if (description.length > SKILL_DESC_MAX_CHARS) {
          issues.push({ path: `${at}.description`, message: `描述不得超过 ${SKILL_DESC_MAX_CHARS} 字，实际 ${description.length}` });
        }
        const content = typeof it.content === 'string' ? it.content : '';
        if (content.length > SKILL_MAX_CHARS) {
          issues.push({ path: `${at}.content`, message: `不得超过 ${SKILL_MAX_CHARS} 字，实际 ${content.length}` });
        }
        skills.push({
          id,
          name,
          description,
          content,
          // ★ 服务端强制：内置与否由 id 决定，不看客户端传的 builtin
          builtin: BUILTIN_SKILL_IDS.includes(id),
          ...(typeof it.edited === 'boolean' ? { edited: it.edited } : {}),
          enabled: it.enabled !== false,
          at: typeof it.at === 'string' ? it.at : BUILTIN_AT,
        });
      });
      if (issues.length === 0) {
        /**
         * 内置 skill「不可删除」的落地口径（2026-11-11 调整）：**缺了就补回默认条目**（追加到末尾），
         * 不再报错。两个原因：
         *   · 读取路径若报 issue，会触发「任一字段非法 → 整份回退默认」—— 新增第二个内置 skill 后，
         *     所有老配置都缺它，用户提示词 / 正文 / 工具开关会一起消失（最贵的翻车）；
         *   · 保存路径同理：客户端不认识某条内置 skill 时，补回默认比 400 更有用，且与 `builtin`
         *     字段的服务端强制语义一致（内置内容由服务端说了算，客户端传什么都覆盖不了）。
         * 补齐沿用**默认启用状态**：`doc-editing` 默认停用，补齐不会凭空获得写库能力。
         */
        for (const builtinId of BUILTIN_SKILL_IDS) {
          if (!skills.some((s) => s.id === builtinId)) skills.push(builtinSkill(builtinId));
        }
        out.skills = skills;
      }
    }
  }

  // tools
  if (obj.tools !== undefined) {
    const t = obj.tools;
    if (t === null || typeof t !== 'object' || Array.isArray(t)) {
      issues.push({ path: 'tools', message: '应为对象 { 工具名: 布尔值 }' });
    } else {
      const tools: Record<string, boolean> = defaultTools();
      for (const [name, value] of Object.entries(t as Record<string, unknown>)) {
        if (!MCP_TOOL_NAMES.includes(name)) {
          issues.push({ path: `tools.${name}`, message: `未知工具名（可用：${MCP_TOOL_NAMES.join(' | ')}）` });
          continue;
        }
        if (typeof value !== 'boolean') {
          issues.push({ path: `tools.${name}`, message: '应为布尔值' });
          continue;
        }
        tools[name] = value;
      }
      out.tools = tools;
    }
  }

  // contextChars（**用户覆盖值**；缺省 = 不覆盖，不是 0）
  if (obj.contextChars !== undefined) {
    const v = obj.contextChars;
    if (typeof v !== 'number' || !Number.isInteger(v) || v <= 0) {
      issues.push({ path: 'contextChars', message: '应为正整数（字符数；1000K = 1000000）' });
    } else if (v > CONTEXT_CHARS_MAX) {
      issues.push({
        path: 'contextChars',
        message: `不得超过 ${CONTEXT_CHARS_MAX}（分母过大会让占比与预警失去意义）`,
      });
    } else {
      out.contextChars = v;
    }
  }

  // toolResponseChars（**用户覆盖值**；缺省 = 不覆盖 → 内置 10000）
  if (obj.toolResponseChars !== undefined) {
    const v = obj.toolResponseChars;
    if (typeof v !== 'number' || !Number.isInteger(v) || v < CHAT_BUDGET.toolResponseCharsMin) {
      issues.push({
        path: 'toolResponseChars',
        message: `应为 ${CHAT_BUDGET.toolResponseCharsMin}–${CHAT_BUDGET.toolResponseCharsMax} 的整数（字符数）`,
      });
    } else if (v > CHAT_BUDGET.toolResponseCharsMax) {
      issues.push({
        path: 'toolResponseChars',
        message: `不得超过 ${CHAT_BUDGET.toolResponseCharsMax}（再大没有实际意义，且会挤爆上下文）`,
      });
    } else {
      out.toolResponseChars = v;
    }
  }

  // searchHitsPerCall（**用户覆盖值**；缺省 = 不覆盖 → 内置 5）
  if (obj.searchHitsPerCall !== undefined) {
    const v = obj.searchHitsPerCall;
    if (typeof v !== 'number' || !Number.isInteger(v) || v < 1) {
      issues.push({ path: 'searchHitsPerCall', message: `应为 1–${CHAT_BUDGET.maxHitsPerCallHardMax} 的整数（条）` });
    } else if (v > CHAT_BUDGET.maxHitsPerCallHardMax) {
      issues.push({
        path: 'searchHitsPerCall',
        message: `不得超过 ${CHAT_BUDGET.maxHitsPerCallHardMax}（须与 AI 可自主传值的硬上界一致）`,
      });
    } else {
      out.searchHitsPerCall = v;
    }
  }

  // reasoningEffort（REQ-20261016-001 · 设计 §4.3 / §8.2「两段校验 + 读取宽松」）
  //
  //   ① 值 === 既有已存值 ⇒ **放行**（运维改小清单时，用户仍能保存其它字段 —— 防保存死锁）
  //   ② 值 ∈ 清单 ⇒ 放行
  //   ③ 新提交且 ∉ 清单 / 清单未配置 / 类型非法 / 保留字 ⇒ 严格模式报错（400）、宽松模式忽略该字段
  if (obj.reasoningEffort !== undefined) {
    const v = obj.reasoningEffort;
    const soft = opts?.effortSoft === true;
    /**
     * 统一出口。两类问题的处理**不同**（设计 §4.3 vs §11）：
     *   · `dropField = true`（形状非法：非字符串 / 空串 / 超长 / 保留字）⇒ 读取时**忽略该字段**；
     *   · `dropField = false`（清单相关：脱离清单 / 清单未配置）⇒ **保留该值**（设计 §11 明确"照发"，
     *     面板负责明示"不在可选清单内"）—— 若这里也忽略，保存路径会读不到既有值 ⇒ 保存死锁复现。
     */
    const reject = (msg: string, dropField: boolean): void => {
      if (!soft) {
        issues.push({ path: 'reasoningEffort', message: msg });
        return;
      }
      opts?.softNotes?.push(
        `思考级别 reasoningEffort：${msg}（${dropField ? '已忽略该字段' : '仍会按此值发送，可在面板点「恢复默认」'}，其余配置照常读取）`,
      );
      if (!dropField && typeof v === 'string' && v.trim() !== '') out.reasoningEffort = v;
    };
    const options = opts?.effortOptions;
    const known = typeof v === 'string' && v === opts?.existingEffort;
    if (typeof v !== 'string') {
      reject('应为字符串', true);
    } else if (!v.trim() || v.length > REASONING_EFFORT_MAX_CHARS) {
      reject(`应为 1–${REASONING_EFFORT_MAX_CHARS} 字符的非空字符串`, true);
    } else if (v === REASONING_EFFORT_RESERVED) {
      reject(`"${REASONING_EFFORT_RESERVED}" 是内部保留值，不应提交（"跟随模型默认" = 删除本字段）`, true);
    } else if (!known && options === undefined) {
      reject('未配置可选档位清单（config.yaml 的 llm.reasoningEfforts）', false);
    } else if (!known && !(options as readonly string[]).includes(v)) {
      reject(`不在可选档位清单内（可用：${(options as readonly string[]).join(' | ') || '（清单为空）'}）`, false);
    } else {
      out.reasoningEffort = v;
    }
  }

  // skill ↔ tool 前置依赖（2026-11-11）：放在最后，因为要看**归一化后**的 tools
  //   （客户端可能只传 skills 不传 tools，那时 out.tools 是默认值 —— 危险工具默认关）
  const blocked = out.skills.filter((s) => {
    const need = SKILL_REQUIRED_TOOLS[s.id];
    return need !== undefined && s.enabled && out.tools[need] !== true;
  });
  if (blocked.length > 0) {
    if (opts?.skillDependencySoft === true) {
      // 读取路径：就地停用（保持"工具没开就用不了"的语义），并把原因透给界面，绝不整份回退默认
      for (const s of blocked) s.enabled = false;
      for (const s of blocked) {
        const need = SKILL_REQUIRED_TOOLS[s.id]!;
        opts.softNotes?.push(`skill「${s.name}」依赖的工具 ${need} 未启用，已自动停用该 skill（其余配置照常读取）`);
      }
    } else {
      for (const s of blocked) {
        issues.push({
          path: 'skills',
          message: `skill「${s.name}」需要先启用工具 ${SKILL_REQUIRED_TOOLS[s.id]}（工具 → 写入 → ${SKILL_REQUIRED_TOOLS[s.id]}），否则它无法工作`,
        });
      }
    }
  }

  // analysis 独立配置域（REQ-20261113-003 · S-01）
  if (obj.analysis !== undefined) {
    out.analysis = normalizeAnalysisSection(obj.analysis, issues, opts);
  } else if (obj.analysisPrompt !== undefined && out.analysisPrompt) {
    // 老配置仅有顶层 analysisPrompt：平滑承接为 analysis.prompt
    out.analysis = { ...defaultAnalysisConfig(), prompt: { ...out.analysisPrompt } };
  }

  /**
   * 「AI 资源」共用域（2026-12-14）：代码目录 + 关联知识库。
   *
   * 三种输入都要能读：
   *   ① 磁盘已有 `shared`（新配置）→ 以它为准；
   *   ② 磁盘只有 `analysis.targetDirs` / `analysis.scopeLinks`（老配置）→ **抬升迁移**到 `shared`；
   *   ③ 两者都缺（全新安装）→ 用 `defaultSharedConfig()` 的默认值，不报 issue。
   *
   * ★ 迁移只发生在**读取**：`normalize` 不改盘（读操作不写文件）。
   *   `savePromptConfig` 写盘时按 `shared` 单向派生 `analysis.*` 镜像，见那边的注释。
   */
  if (obj.shared !== undefined) {
    out.shared = normalizeSharedSection(obj.shared, issues, opts);
  } else {
    // ② 抬升：只有 `analysis` 真的写了这两个键才算迁移源（否则会把默认值当用户配置）
    const legacy = obj.analysis !== undefined && obj.analysis !== null && typeof obj.analysis === 'object'
      && !Array.isArray(obj.analysis)
      ? (obj.analysis as Record<string, unknown>)
      : undefined;
    const hasLegacyDirs = legacy?.targetDirs !== undefined;
    const hasLegacyLinks = legacy?.scopeLinks !== undefined;
    if (hasLegacyDirs || hasLegacyLinks) {
      out.shared = {
        targetDirs: out.analysis?.targetDirs ?? out.shared?.targetDirs ?? { byScope: {} },
        ...(out.analysis?.scopeLinks !== undefined ? { scopeLinks: out.analysis.scopeLinks } : {}),
      };
      // ★ 迁移**不写 softNotes**：`issue` 非 null 会让设置页弹出"配置文件有问题，已回退默认"
      //   的红字横幅 —— 而这里一切正常，只是老键换了位置。下次保存即统一写入 `shared`。
    }
  }

  // find 独立配置域（REQ-20261116-005）
  if (obj.find !== undefined) {
    out.find = normalizeFindSection(obj.find, issues, opts);
  } else if (obj.findPrompt !== undefined && out.findPrompt) {
    // 老配置只有顶层 findPrompt（2026-11-15 预埋、无生效点）：平滑承接为 find.prompt。
    // 读取路径**不写盘**（读操作不改文件）；保存路径会在写回时统一写成 find.prompt。
    out.find = { ...defaultFindConfig(), prompt: { ...out.findPrompt } };
    if (opts?.findSoft === true) {
      opts.softNotes?.push('findPrompt 已迁移为 find.prompt（下次保存后统一写入 find）');
    }
  }

  // AI 沉淀域（2026-12-08）：缺省时保留 defaultPromptConfig() 给的默认，不报 issue
  if (obj.sink !== undefined) {
    out.sink = normalizeSinkSection(obj.sink, issues, opts);
  }

  return out;
}

// ─── 写 ───────────────────────────────────────────────

/**
 * 校验并保存（原子写 + 保留原文件权限）。
 * @throws {PromptConfigError} 校验失败（不会落盘）
 */
export function savePromptConfig(config: KiConfig, input: unknown): PromptConfig {
  const issues: PromptConfigIssue[] = [];
  // ★ REQ-20261016-001（设计 §5 决策 6/7）：保存路径**严格**，但**既有值脱离清单时放行** ——
  //   否则运维改小清单后，用户连 skill 都改不动（整体替换语义会把旧档位值一并提交）。
  const existing = readPromptConfig(config).config;
  const next = normalizePromptConfig(input, issues, {
    existingEffort: existing.reasoningEffort,
    // 同理（2026-11-11 名称英文口径）：升级前建的中文名 skill 是既有值，如实提交（未改名）时放行
    existingSkillNames: new Set(existing.skills.map((s) => s.name)),
    existingAnalysisSkillNames: new Set((existing.analysis?.skills ?? []).map((s) => s.name)),
    existingAnalysisEffort: existing.analysis?.reasoningEffort,
    existingFindSkillNames: new Set((existing.find?.skills ?? []).map((s) => s.name)),
    existingModelIds: new Set((existing.shared?.models ?? []).map((m) => m.id)),
    existingFindEffort: existing.find?.reasoningEffort,
    ...(existing.find ? { existingFind: existing.find } : {}),
    ...(existing.sink ? { existingSink: existing.sink } : {}),
    effortOptions: config.llm?.reasoningEfforts,
  });
  // 同路径多库校验（2026-12-25）：只拦「本次新引入」的冲突——
  // 历史配置 / code-roots 的别名合并可能已有多库同目录，整份 PUT 保存别的字段时不得因此一律 400。
  {
    const prevDirs = existing.shared?.targetDirs?.byScope ?? existing.analysis?.targetDirs?.byScope ?? {};
    const nextDirs = next.shared?.targetDirs?.byScope ?? next.analysis?.targetDirs?.byScope ?? {};
    const ownersByDir = new Map<string, string[]>();
    for (const [scope, dir] of Object.entries(nextDirs)) {
      const list = ownersByDir.get(dir) ?? [];
      list.push(scope);
      ownersByDir.set(dir, list);
    }
    for (const [dir, scopes] of ownersByDir) {
      if (scopes.length < 2) continue;
      const allPreExisting = scopes.every((scope) => prevDirs[scope] === dir);
      if (allPreExisting) continue;
      const conflict = scopes.find((scope) => prevDirs[scope] !== dir) ?? scopes[scopes.length - 1]!;
      const owner = scopes.find((scope) => scope !== conflict) ?? conflict;
      issues.push({
        path: `shared.targetDirs.byScope.${conflict}`,
        message: `该目录已被其它库占用：${owner}（同一路径只能配给一个库）`,
      });
    }
  }
  if (issues.length > 0) throw new PromptConfigError(issues);
  /**
   * ★ 旧前端兼容（2026-11-15）：`PUT` 是**整份替换**，而旧版前端不认识能力级提示词 ——
   *   请求体里没有这两个键，`normalize` 会从 `defaultPromptConfig()` 取内置默认，
   *   于是「在一个没刷新的旧标签页里改一下工具开关」就会把用户写好的分析提示词
   *   **重置为默认**（保存成功、无任何提示，是最难排查的一类丢失）。
   *
   *   处理：入参**缺该键** ⇒ 视为「本次不涉及」，沿用磁盘现值；显式传 `{content}` 才是覆盖。
   *   （注意与可选覆盖值不同：`contextChars` 缺省 = 未覆盖，天然不会写坏。）
   */
  const rawInput = (input !== null && typeof input === 'object' && !Array.isArray(input))
    ? (input as Record<string, unknown>)
    : {};
  if (rawInput.analysisPrompt === undefined && existing.analysisPrompt) {
    next.analysisPrompt = existing.analysisPrompt;
  }
  if (rawInput.findPrompt === undefined && existing.findPrompt) {
    next.findPrompt = existing.findPrompt;
  }
  if (rawInput.analysis === undefined && existing.analysis) {
    next.analysis = {
      ...existing.analysis,
      ...(rawInput.analysisPrompt !== undefined && next.analysisPrompt ? { prompt: { ...next.analysisPrompt } } : {}),
    };
  }
  // 旧前端不认识 sink：未提交该键时沿用磁盘既有域（否则整份替换会把用户开关复位）
  if (rawInput.sink === undefined && existing.sink) {
    next.sink = existing.sink;
  }
  if (rawInput.find === undefined && existing.find) {
    // 未提交 find 时沿用既有域；若本次只改了老字段 findPrompt，则把提示词承接到 find.prompt
    next.find = {
      ...existing.find,
      ...(rawInput.findPrompt !== undefined && next.findPrompt ? { prompt: { ...next.findPrompt } } : {}),
    };
  }
  /**
   * 「AI 资源」共用域（2026-12-14）的两条收尾：
   * ① **旧前端兼容**：不认识 `shared` 的客户端整份 PUT 时不带该键 —— 若直接沿用归一化的默认值，
   *    用户"改一下工具开关"就会把代码目录 / 关联库清零（与 analysisPrompt 同一类静默丢失）。
   *    判据：本次既没提交 `shared`、也没在 `analysis` 里提交这两个旧键 ⇒ 视为"不涉及"，沿用磁盘现值。
   * ② **双写镜像**：`analysis.*` 由 `shared` **单向派生**，供旧版本回滚读取。
   *    镜像不是第二事实源 —— 任何读方都只认 `shared`（见 `resolveSharedTargetDirs`）。
   */
  const rawAnalysis = (rawInput.analysis !== null && typeof rawInput.analysis === 'object' && !Array.isArray(rawInput.analysis))
    ? (rawInput.analysis as Record<string, unknown>)
    : undefined;
  const legacySubmitted = rawAnalysis !== undefined
    && (rawAnalysis.targetDirs !== undefined || rawAnalysis.scopeLinks !== undefined);
  if (rawInput.shared === undefined && !legacySubmitted && existing.shared) {
    next.shared = existing.shared;
  }
  /**
   * 模型列表的同源兼容（2026-12-17）：不认识 `shared.models` 的旧标签页整份 PUT 时**不带该键**，
   * 直接按归一化结果落盘会把用户配好的模型静默清空（与上面 `analysisPrompt` 同一类丢失）。
   * 判据：**本次没提交 `models` 键** = 不涉及 ⇒ 沿用磁盘现值；显式 `models: []` 才是清空（前端删到空列表走这条）。
   * 注意要覆盖两条门：① 提交 `shared` 但不带 `models`；② 完全不提交 `shared`、只提交旧 `analysis.targetDirs`
   * （上面 :3070 那条 `rawInput.shared === undefined && !legacySubmitted` 挡不住 ② —— 旧前端正是这么写的）。
   */
  const rawShared = (rawInput.shared !== null && typeof rawInput.shared === 'object' && !Array.isArray(rawInput.shared))
    ? (rawInput.shared as Record<string, unknown>)
    : undefined;
  const existingModels = existing.shared?.models ?? [];
  if (rawShared?.models === undefined && existingModels.length > 0) {
    const inherited: SharedConfig = {
      ...next.shared,
      targetDirs: next.shared?.targetDirs ?? { byScope: {} },
      models: existingModels,
    };
    const existingActive = existing.shared?.activeModelId;
    if (rawShared?.activeModelId === undefined && existingActive !== undefined
      && existingModels.some((m) => m.id === existingActive)) {
      inherited.activeModelId = existingActive;
    }
    next.shared = inherited;
  }
  // 条目显式 `apiKey: null` = 清除该条覆盖密钥（解析端已不落该字段）：下面按 id 继承时必须跳过，
  // 否则盘上旧密钥会被原样补回 —— 表现为「清除密钥」点了没效果。
  const clearedKeyIds = new Set<string>(
    (Array.isArray(rawShared?.models) ? (rawShared.models as unknown[]) : [])
      .filter((m): m is Record<string, unknown> => m !== null && typeof m === 'object'
        && (m as Record<string, unknown>).apiKey === null)
      .map((m) => (typeof m.id === 'string' ? m.id.trim() : ''))
      .filter((id) => id.length > 0),
  );
  // 模型列表的 apiKey 永不回传（GET 已脱敏）→ 前端回传的条目不含 apiKey：
  // 按条目 id 沿用该条既有覆盖密钥（改别的字段不会把密钥清掉）；删除条目 / 换新 id 即不再继承。
  if (next.shared?.models?.length) {
    const prevById = new Map((existing.shared?.models ?? []).map((m) => [m.id, m]));
    let changed = false;
    const merged = next.shared.models.map((m) => {
      if (m.apiKey !== undefined || clearedKeyIds.has(m.id)) return m;
      const prevKey = prevById.get(m.id)?.apiKey;
      if (prevKey === undefined) return m;
      changed = true;
      return { ...m, apiKey: prevKey };
    });
    if (changed) next.shared = { ...next.shared, models: merged };
  }
  if (next.shared) {
    // 目录来源（2026-12-25）：显式提交的优先（如 CLI 映射写 'cli'）；本次新增/改值的条目记 'web'；
    // 未改动的条目沿用磁盘旧来源；被删除的条目一并丢弃。
    const prevByScope = existing.shared?.targetDirs?.byScope ?? {};
    const prevSources = existing.shared?.targetDirSources ?? {};
    const nextByScope = next.shared.targetDirs.byScope;
    const submittedSources = (
      rawShared?.targetDirSources !== null && typeof rawShared?.targetDirSources === 'object' && !Array.isArray(rawShared?.targetDirSources)
    ) ? (rawShared!.targetDirSources as Record<string, unknown>) : {};
    const mergedSources: Record<string, 'web' | 'cli'> = {};
    for (const [scope, dir] of Object.entries(nextByScope)) {
      const submitted = submittedSources[scope];
      if (submitted === 'web' || submitted === 'cli') {
        mergedSources[scope] = submitted;
      } else if (prevByScope[scope] === dir && prevSources[scope]) {
        mergedSources[scope] = prevSources[scope]!;
      } else {
        mergedSources[scope] = 'web';
      }
    }
    if (Object.keys(mergedSources).length > 0) next.shared = { ...next.shared, targetDirSources: mergedSources };
    else delete next.shared.targetDirSources;
  }
  if (next.shared && next.analysis) {
    // 镜像要**完整对齐**（含"用户清空了全部关联"这种情况）：只覆盖不删除会留下陈旧边，
    // 回滚到旧版本时那些边会凭空复活。
    const mirrored: AnalysisConfig = { ...next.analysis, targetDirs: next.shared.targetDirs };
    if (next.shared.scopeLinks !== undefined) mirrored.scopeLinks = next.shared.scopeLinks;
    else delete mirrored.scopeLinks;
    next.analysis = mirrored;
  }
  const now = new Date().toISOString();
  // 时间戳由服务端打（客户端时间不可信）
  next.prompt.at = now;
  next.skills = next.skills.map((s) => ({ ...s, at: now }));
  // 能力级提示词（2026-11-15）：与 prompt / skills 同口径，时间戳由服务端覆盖
  for (const key of CAPABILITY_PROMPT_KEYS) {
    const p = next[key];
    if (p) p.at = now;
  }
  if (next.analysis) {
    next.analysis.prompt = { ...next.analysis.prompt, at: now };
    next.analysis.skills = next.analysis.skills.map((s) => ({ ...s, at: now }));
    // 新版 analysis 提交而未单独提交 analysisPrompt 时，双写同步旧字段便于旧消费方兼容
    if (rawInput.analysis !== undefined && rawInput.analysisPrompt === undefined) {
      next.analysisPrompt = { ...next.analysis.prompt };
    }
  }
  if (next.find) {
    // 同 analysis 口径：提交 find 而未单独提交 findPrompt 时镜像到旧字段。
    // 与 S-01 D-01-2「写入统一进 find」并不冲突 —— 旧字段这里只是**镜像**（值同源），
    // 保证老前端读 defaults.findPrompt 不炸；唯一权威仍是 find.prompt。
    if (rawInput.find !== undefined && rawInput.findPrompt === undefined) {
      next.findPrompt = { ...next.find.prompt };
    }
  }
  const file = promptConfigPath(config);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  // 写盘前标记「内置条目是否被改过」：读取路径据此决定要不要跟随代码升级（2026-11-19）
  const marked = applyBuiltinRefresh(next, 'save', existing);
  atomicWriteConfig(file, JSON.stringify(marked, null, 2) + '\n');
  return marked;
}

// ─── 注入（供 tool-loop 使用）──────────────────────────

/**
 * 按序产出**恒定注入**的 system 文本块（2026-10-13 起为会话快照的内容）：
 *   `[skill 目录] → [基础提示词] → [硬性规则]`
 *
 * 三条不可动摇的约定（改动前先读护栏 #1）：
 *   · **skill 正文不进这里** —— 正文由 AI 通过 `use_skill` 按需加载（加载后由 tool-loop 追加）；
 *   · **硬性规则必须在** —— N17 依赖它，且它不能随 skill 一起"按需"，否则未加载时出现约束空窗；
 *   · 空块不发（调用方据此不留空 system 消息 —— 与既有契约测试口径一致）。
 *
 * @param cfg 当前对话配置（**只在新建会话的首轮**被读取，之后走会话快照）
 */
export function promptSnapshotBlocks(cfg: PromptConfig): string[] {
  const blocks: string[] = [];
  const push = (text: string | null): void => {
    if (text && text.trim().length > 0) blocks.push(text);
  };
  push(renderSkillCatalog(cfg.skills));
  push(cfg.prompt.content);
  push(HARD_RULES_BLOCK);
  return blocks;
}

/** 快照里冻结的"可被 `use_skill` 调用"的 skill 清单（启用项，顺序 = 配置顺序） */
export function enabledSkillIds(cfg: PromptConfig): string[] {
  return cfg.skills.filter((s) => s.enabled).map((s) => s.id);
}

/**
 * 构造注入快照（纯函数，SSOT）。
 *
 * ★ 生成链路与"建快照"必须共用本函数：换个算法就会与首轮实际注入的字节漂移（护栏 #3 同源）。
 * ★ 快照**只含目录/提示词/硬规则 + 可调用 id 列表，绝不含 skill 正文**（护栏 #4：20×8000=16 万字）。
 */
export function buildInjectionSnapshot(cfg: PromptConfig, at: string = new Date().toISOString()): PromptInjectionSnapshot {
  return { version: 1, at, blocks: promptSnapshotBlocks(cfg), skillIds: enabledSkillIds(cfg) };
}

/** 按 id 取启用中的 skill（`use_skill` 用）；禁用或不存在 → `null`（调用方须回可见错误） */
export function findEnabledSkill(cfg: PromptConfig, id: string): PromptSkill | null {
  return cfg.skills.find((s) => s.id === id && s.enabled) ?? null;
}
