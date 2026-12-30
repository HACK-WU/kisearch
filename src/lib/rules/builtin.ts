/**
 * rules/builtin.ts —— 内置规则（全局规则，随代码发布）的唯一内容源。
 *
 * 设计锚点：REQ-20261222-001（AGENTS 约定内置为全局规则）。
 *
 * 口径：
 *   · 内置条目落 `__global__` scope（对所有知识库生效），`source='human'` + `builtin:true`
 *     —— 不新增 `source` 枚举值，兼容既有校验与过滤；
 *   · 内容从 `skills/agents-md-init/AGENTS-template.md` 的四原则 + 安全底线提炼，条数见
 *     `BUILTIN_RULES`（原文 7548 字符压到千余字），细项仍由 skill 承载；
 *   · **单条留足余量**：`MAX_RULE_CHARS = 200` 是硬闸门，`isRuleRecord`（store.ts:64）会把超长记录
 *     **整条丢弃**，随后 `mergeBuiltinRules` 按默认重新追加 —— 用户对该条的禁用 / 改文案会被
 *     静默重置。故新增或改文案一律压到 190 字以内，`test/rules/store.test.ts` 有断言守着；
 *   · 内置条目**不可删除**，可禁用、可改内容、可恢复默认（`edited` 语义照搬内置 skill）；
 *   · 内置条目**不占**用户 2000 字全局配额，也不占 4000 字注入总预算；
 *   · 文案写成条件式（「能调 ki_recall 时」「若当前会话提供事件工具」）—— 页面对话的
 *     工具面不含 `ki_recall` / `ki_ask` / 事件工具，直接点名会指导模型调用不存在的工具。
 */

import { GLOBAL_RULE_SCOPE, type RuleRecord } from './types.js';

/** 内置条目的固定时间戳（与 prompt-config 的 BUILTIN_AT 同口径） */
export const BUILTIN_RULE_AT = '1970-01-01T00:00:00.000Z';

export interface BuiltinRuleDef {
  /** 稳定 id（落盘主键，不随文案变化） */
  readonly id: string;
  /** 展示名（UI 标题，不参与注入文案） */
  readonly name: string;
  /** 默认正文（≤200 字，单行） */
  readonly text: string;
}

/**
 * 内置规则表（顺序 = **新建文件**的展示/排序顺序）。
 *
 * 已有文件里盘上没有的内置条目由 `mergeBuiltinRules` **追加到末尾**，老用户看到的顺序
 * 因此可能与本表不一致（补齐不插队，避免打乱用户自己排好的顺序）。
 *
 * ⚠️ 改 text 后：`edited=false` 的条目会在读取时自动跟随新文案；`edited=true` 的保留
 * 用户文案（与内置 skill 的 `applyBuiltinRefresh` 同口径）。
 */
export const BUILTIN_RULES: readonly BuiltinRuleDef[] = [
  {
    id: 'builtin-search-first',
    name: '先查后做',
    text: '接到任务、需求或故障排查，先查知识库既有文档再动手或下结论：能调 ki_recall 时先写任务画像预取，用户提问先用 ki_ask，其余按关键词 ki_search；按清单读至少一篇正文。检索不到不等于不存在；文档与代码冲突时以代码为准。',
  },
  {
    id: 'builtin-recall-detail',
    name: '预取细则',
    text: 'ki_recall 每次必填 scope，不会替你挑库；任务画像写清目标、涉及、现象、期望，强线索放 hints；拿到候选按 nextActions 读至少一篇正文再动手。工具不可见（只读 Token 等）时跳过预取，改用 ki_search 并在回复里如实说明「本次未预取」。',
  },
  {
    id: 'builtin-sediment',
    name: '主动沉淀',
    text: '开发、设计、排查中产生的可复用结论（决策、架构、接口、数据流、排错解法、模块用法）当场写入对应知识库分组，不等用户说「记一下」，不攒到收尾补记；一次性试错、中间状态、敏感信息不写。',
  },
  {
    id: 'builtin-dedupe-focus',
    name: '查重与集中',
    text: '写知识前先读同主题既有条目：同主题并入原条（整篇覆盖，无追加语义），不同主题才新建；同一组件或功能链路只留一条主记忆，条目标题不带日期、批次或版本号。',
  },
  {
    id: 'builtin-event-first',
    name: '事件先行',
    text: '症状、过程、根因、修复、验收等任务过程记录：若当前会话提供事件工具，先建事件，再以 docs 绑定并显式指定可见性（过程归 hidden，结论归 searchable）；通用可复用知识走普通记忆，不绑事件。',
  },
  {
    id: 'builtin-event-plan',
    name: '任务计划',
    text: '多轮分工或跨 Agent 交接时，事件支持可选任务计划（简单任务不建）：若会话提供事件工具，先用 ki_event_get 的 plan=summary 读进度与可接手项，再用 ki_event_edit 的 action=plan 按 baseRevision 批量提交 ops；完成写依据，重开已完成或解除阻塞写原因；冲突先重读最新计划再提交；任务状态独立于事件阶段。',
  },
  {
    id: 'builtin-long-doc',
    name: '长文外置',
    text: '单条正文超 4000 字、含多章节或需放图片时，写成本地文档并上传到含「文档」段的分组；主记忆只留一行「库名 → 组路径 → 文档名」三要素引用加一句结论，不拆成多条 relation。',
  },
  {
    id: 'builtin-diagram',
    name: '配图配文',
    text: '调用链、数据流、状态机、分层依赖配 mermaid 图或文字树，对照用表格；图只服务阅读、不承载检索，图旁必须用文字写出结论。',
  },
  {
    id: 'builtin-stale-fix',
    name: '过时修正',
    text: '发现过时或描述错误的文档主动修正或删除：能改就改，确认无用才删；删前先读全文，不删被推翻的旧判断，删除原因写进收尾；不确定时先问用户。',
  },
  {
    id: 'builtin-wrap-up',
    name: '收尾汇报',
    text: '交付时用四行说清：① 状态变更（事件阶段、关键文件、测试结果）② 沉淀落点（库、组、条目）③ 剩余边界 ④ 待你决定；写工具返回 url 时在末尾附 [文档名](url) 链接。',
  },
  {
    id: 'builtin-security',
    name: '安全底线',
    text: '禁止写入密钥、私有域名、真实 IP、账号口令、个人信息与未脱敏业务数据，一律用占位符（如 <API_KEY>、192.0.2.10）；测试样例用明显伪造值（如 sk-test-0000）。',
  },
];

/** id → 定义（内置条目查找用） */
const BUILTIN_BY_ID: ReadonlyMap<string, BuiltinRuleDef> = new Map(
  BUILTIN_RULES.map((def) => [def.id, def]),
);

export function builtinRuleById(id: string): BuiltinRuleDef | undefined {
  return BUILTIN_BY_ID.get(id);
}

/** 单条内置规则的默认落盘记录 */
export function builtinRuleRecord(def: BuiltinRuleDef): RuleRecord {
  return {
    id: def.id,
    scope: GLOBAL_RULE_SCOPE,
    text: def.text,
    name: def.name,
    source: 'human',
    expiresAt: null,
    builtin: true,
    enabled: true,
    edited: false,
    createdAt: BUILTIN_RULE_AT,
    updatedAt: BUILTIN_RULE_AT,
    createdBy: 'system',
  };
}

/**
 * 读路径补齐：缺失即补、未改过的跟随代码最新文案。
 *
 * 口径（与 `prompt-config.ts::applyBuiltinRefresh` 的 read 分支一致）：
 *   · 盘上没有该 id → 追加默认记录（默认启用）；
 *   · 有且 `edited === false` → 正文/名称跟随代码默认（代码升级即生效）；
 *   · 有且 `edited === undefined` 且正文恰等于默认 → 就地标 `edited: false`；
 *   · 有且 `edited === true`（或 undefined 且正文不同）→ 保守保留用户内容；
 *   · `enabled` 非布尔（含缺失）→ 归一为 true。
 * 纯内存操作，不写盘（读取路径不落盘，写操作时才随整份文件写出）。
 */
export function mergeBuiltinRules(rules: readonly RuleRecord[]): RuleRecord[] {
  const builtinIds = new Set(BUILTIN_RULES.map((d) => d.id));
  const seenBuiltin = new Set<string>();
  const out: RuleRecord[] = [];

  for (const r of rules) {
    if (!builtinIds.has(r.id)) {
      // 非内置记录一律剥掉内置字段（防手改文件把普通规则伪造成「不可删」）
      const { builtin: _b, enabled: _e, edited: _ed, name: _n, ...rest } = r;
      void _b; void _e; void _ed; void _n;
      out.push(rest as RuleRecord);
      continue;
    }
    // 同 id 重复只保留首条：写路径按 findIndex 只命中第一条，留着第二条会被重复注入
    if (seenBuiltin.has(r.id)) continue;
    seenBuiltin.add(r.id);
    out.push({ ...r });
  }

  const indexById = new Map<string, number>();
  out.forEach((r, i) => {
    if (!indexById.has(r.id)) indexById.set(r.id, i);
  });

  for (const def of BUILTIN_RULES) {
    const idx = indexById.get(def.id);
    if (idx === undefined) {
      out.push(builtinRuleRecord(def));
      indexById.set(def.id, out.length - 1);
      continue;
    }
    const cur = out[idx]!;
    // 坏值归一：非布尔 edited 视为「未知」（必须删掉原值，否则前端按 !== true 判成「默认」
    // 且恢复默认按钮永久禁用）；非布尔 enabled 视为启用
    const edited = typeof cur.edited === 'boolean' ? cur.edited : undefined;
    const next: RuleRecord = {
      ...cur,
      // 内置身份的三个不变量由服务端强制，不看盘上值：
      //   · scope 必须 __global__（否则会被注入到某个物理库，且 deleteRule 的库判定失准）
      //   · source 必须 human（source='ai' 会让 deleteAiRule 删掉「不可删除」的内置条目）
      //   · expiresAt 必须 null（内置永久有效，否则会被 isExpired 静默过滤掉）
      scope: GLOBAL_RULE_SCOPE,
      source: 'human',
      expiresAt: null,
      builtin: true,
    };
    if (edited === undefined) delete next.edited;
    else next.edited = edited;

    if (edited === false) {
      if (next.text !== def.text) next.text = def.text;
      if (next.name !== def.name) next.name = def.name;
    } else if (edited === undefined) {
      if (next.text === def.text) next.edited = false;
      if (next.name === undefined) next.name = def.name;
    }
    if (typeof next.enabled !== 'boolean') next.enabled = true;
    out[idx] = next;
  }
  return out;
}
