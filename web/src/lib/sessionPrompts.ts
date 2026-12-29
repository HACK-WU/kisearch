/**
 * sessionPrompts.ts —— 「AI 设置 → 会话记忆」提示词面板的纯函数层
 *
 * 面板的每个"会出错"的判断都放在这里，便于 SSR 单测直接断言（不依赖 DOM）：
 *   · 模板校验（口径与后端 `src/lib/session-memory/prompts.ts::validate` 一致：
 *     非空 / ≤12000 字符 / 每个变量都在 / 不允许未知花括号变量）；
 *   · 与内置默认的行级差异对比；
 *   · 变量插入、字数统计、JSON 美化与着色；
 *   · 样例取值装配（按 `vars` 顺序产出预览入参）；
 *   · 面板 UI 状态机（当前步骤 / 每步草稿 / 每步所选样例）。
 *
 * ⚠️ 校验口径必须与后端同步：前端先拦下无效模板是为了「无效模板不得覆盖生效版本」（R10），
 *    后端 PUT 仍会再校验一次；两边不一致只会让用户看到"前端放行、后端 400"。
 */

/** 三个可编辑步骤（顺序即 UI 展示顺序，也是后端 `templates` 的键） */
export type StepKey = 'scene' | 'select' | 'organize';

export const STEP_ORDER: readonly StepKey[] = ['scene', 'select', 'organize'];

export interface PromptHistoryEntry {
  /** 被替换掉的那一版 revision（后端保存时把旧版压入 history） */
  revision: number;
  text: string;
  at: number;
}

/** `GET /api/session-memory/prompts` 里每一步的形状（后端 `promptView`） */
export interface PromptView {
  vars: string[];
  /** 内置默认模板 */
  prompt: string;
  schema: string;
  revision: number;
  /** null = 跟随内置默认 */
  custom: string | null;
  history: PromptHistoryEntry[];
  /** 当前生效文本 = custom ?? prompt */
  text: string;
}

export type PromptViews = Record<StepKey, PromptView>;

export interface StepMeta {
  key: StepKey;
  title: string;
  desc: string;
  icon: string;
  /** 编辑器顶部的一行触发说明 */
  trigger: string;
  /** 步骤卡图标的语气色（只影响未选中态的图标底色） */
  tone: 'green' | 'blue' | 'purple';
}

export const STEP_META: Readonly<Record<StepKey, StepMeta>> = {
  scene: {
    key: 'scene',
    title: '场景判断',
    desc: '识别目标、锚点与关联事件',
    icon: 'scan-text',
    trigger: '收到有效输入后，结合上次判断异步分析。',
    tone: 'green',
  },
  select: {
    key: 'select',
    title: '记忆筛选',
    desc: '选择相关片段与接续内容',
    icon: 'list-filter',
    trigger: '场景变化或接续已有事件时，从授权候选中选择记忆。',
    tone: 'blue',
  },
  organize: {
    key: 'organize',
    title: '自动整理',
    desc: '提炼决定、识别冲突与重复',
    icon: 'notebook-pen',
    trigger: '压缩成功或会话结束时，只整理尚未处理的轮次。',
    tone: 'purple',
  },
};

/** 后端 `validate` 的长度上限（按 UTF-16 长度计，与后端 `text.length` 同口径） */
export const MAX_TEMPLATE_CHARS = 12000;

const VAR_TOKEN = /\{\{([^{}]*)\}\}/g;

/**
 * 模板校验：返回空串表示通过，否则返回给用户看的原因。
 *
 * 判定顺序与 demo 一致：空正文 → 超长 → 花括号/未知变量 → 缺必填变量。
 * 「未知变量」与「花括号写错」分开报，避免只说"请检查"却不知道错在哪。
 */
export function validateTemplate(text: string, vars: readonly string[]): string {
  if (!text.trim()) return '提示词不能为空';
  if (text.length > MAX_TEMPLATE_CHARS) {
    return `提示词超过 ${MAX_TEMPLATE_CHARS} 字上限（当前 ${text.length} 字）`;
  }
  const unknown: string[] = [];
  const rest = text.replace(VAR_TOKEN, (all: string, name: string) => {
    if (vars.includes(name)) return '';
    unknown.push(name);
    return all;
  });
  if (/[{}]/.test(rest)) {
    return unknown.length
      ? `存在未知变量：${unknown.map((n) => `{{${n}}}`).join('、')}`
      : '请检查变量名及双花括号';
  }
  const missing = vars.filter((v) => !text.includes(`{{${v}}}`));
  return missing.length ? `缺少变量：${missing.join('、')}` : '';
}

/** 字数统计按码点计（与后端长度上限的 UTF-16 口径只在含生僻字时有差异） */
export function countChars(text: string): number {
  return Array.from(text).length;
}

export type DiffKind = 'same' | 'add' | 'del';

export interface DiffLine {
  kind: DiffKind;
  text: string;
}

/**
 * 行级差异：`base` 里独有的行标为移除，`cur` 里的行保留（新增 / 未变）。
 * 刻意不做 LCS：提示词改动通常是整段替换，逐行"存在性"对比更接近人读 diff 的直觉。
 */
export function diffLines(base: string, cur: string): DiffLine[] {
  const oldLines = base.split('\n');
  const curLines = cur.split('\n');
  const out: DiffLine[] = [];
  for (const line of oldLines) {
    if (!curLines.includes(line)) out.push({ kind: 'del', text: line });
  }
  for (const line of curLines) {
    out.push({ kind: oldLines.includes(line) ? 'same' : 'add', text: line });
  }
  return out;
}

/** 在 [start, end) 处插入 `{{变量}}`，返回新文本与插入后的光标位置 */
export function insertVariable(
  text: string,
  start: number,
  end: number,
  name: string,
): { text: string; caret: number } {
  const token = `{{${name}}}`;
  const from = Math.max(0, Math.min(start, text.length));
  const to = Math.max(from, Math.min(end, text.length));
  return { text: text.slice(0, from) + token + text.slice(to), caret: from + token.length };
}

/** 保存时该发什么：草稿与内置默认逐字相同 ⇒ 发 null（跟随内置版本） */
export function changeForSave(view: PromptView, draft: string): string | null {
  return draft === view.prompt ? null : draft;
}

/** 预览时是否需要带草稿：与生效版本相同就不带（少一次校验与传输） */
export function draftForPreview(view: PromptView, draft: string): string | undefined {
  return draft === view.text ? undefined : draft;
}

function isPrimitive(v: unknown): boolean {
  return v === null || typeof v !== 'object';
}

/** JSON 美化：标量数组压成一行（样例输出里的编号列表不该占掉半个面板） */
export function prettyJson(value: unknown, depth = 0): string {
  const pad = '  '.repeat(depth);
  const padIn = '  '.repeat(depth + 1);
  if (Array.isArray(value)) {
    if (value.length === 0) return '[]';
    if (value.every(isPrimitive)) return `[${value.map((v) => JSON.stringify(v)).join(', ')}]`;
    return `[\n${value.map((v) => padIn + prettyJson(v, depth + 1)).join(',\n')}\n${pad}]`;
  }
  if (value && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>);
    if (entries.length === 0) return '{}';
    return `{\n${entries
      .map(([k, v]) => `${padIn}${JSON.stringify(k)}: ${prettyJson(v, depth + 1)}`)
      .join(',\n')}\n${pad}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

export type JsonTokenKind = 'plain' | 'key' | 'val';

export interface JsonToken {
  kind: JsonTokenKind;
  text: string;
}

/** 把美化后的 JSON 切成 键 / 值 / 其余 三类片段，供着色渲染（纯展示，不改语义） */
export function jsonTokens(json: string): JsonToken[] {
  const out: JsonToken[] = [];
  const re = /("(?:[^"\\]|\\.)*")(\s*:)?/g;
  let last = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(json)) !== null) {
    if (m.index > last) out.push({ kind: 'plain', text: json.slice(last, m.index) });
    out.push({ kind: m[2] ? 'key' : 'val', text: m[1]! });
    if (m[2]) out.push({ kind: 'plain', text: m[2] });
    last = m.index + m[0].length;
  }
  if (last < json.length) out.push({ kind: 'plain', text: json.slice(last) });
  return out;
}

/* ── 样例取值装配 ─────────────────────────────────────────────── */

/** 每一步在示例区展示的"主输入"下标（其余变量折叠成一行备注） */
const LEAD_INDEX: Readonly<Record<StepKey, number>> = { scene: 1, select: 0, organize: 0 };
const REMARK_INDEX: Readonly<Record<StepKey, number>> = { scene: 2, select: 1, organize: 1 };
const REMARK_LABEL: Readonly<Record<StepKey, string>> = {
  scene: '上次场景',
  select: '检索锚点',
  organize: '当前场景',
};

export function sampleLead(step: StepKey, values: readonly string[]): string {
  return values[LEAD_INDEX[step]] ?? '';
}

export function sampleRemark(step: StepKey, values: readonly string[]): { label: string; value: string } {
  return { label: REMARK_LABEL[step], value: values[REMARK_INDEX[step]] ?? '' };
}

/** 按 `vars` 顺序装配预览入参（后端要求数组长度与顺序都等于 vars） */
export function toPreviewValues(vars: readonly string[], inputs: readonly string[]): unknown[] {
  return vars.map((_, i) => {
    const text = inputs[i] ?? '';
    if (/^\s*(?:\[|\{|null\s*$)/.test(text)) {
      try { return JSON.parse(text); } catch { /* incomplete text while editing */ }
    }
    return text;
  });
}

/** 历史版本的时间展示（本地时区；后端给的是毫秒时间戳） */
export function formatHistoryTime(at: number): string {
  if (!Number.isFinite(at)) return '—';
  return new Date(at).toLocaleString('zh-CN', { hour12: false });
}

/* ── 面板 UI 状态机 ───────────────────────────────────────────── */

export interface PromptsState {
  /** 当前步骤 */
  active: StepKey;
  /** 每步一份草稿（切步骤不丢） */
  drafts: Record<StepKey, string>;
  /** 每步选中的样例下标 */
  chosen: Record<StepKey, number>;
}

export type PromptsAction =
  | { type: 'select'; step: StepKey }
  | { type: 'draft'; step: StepKey; text: string }
  | { type: 'loadDraft'; step: StepKey; text: string }
  | { type: 'choose'; step: StepKey; index: number }
  | { type: 'hydrate'; views: PromptViews };

export function createPromptsState(views: PromptViews): PromptsState {
  return {
    active: 'scene',
    drafts: { scene: views.scene.text, select: views.select.text, organize: views.organize.text },
    chosen: { scene: 0, select: 0, organize: 0 },
  };
}

/**
 * 状态迁移只做三件事：换步骤 / 写草稿 / 选样例。
 * ★ `select` **不碰** drafts —— 「切换步骤必须保留未保存草稿」是 R10 的验收项，
 *   任何"顺手把草稿重置成生效版本"的实现都会让用户丢掉刚写的模板。
 */
export function promptsReducer(state: PromptsState, action: PromptsAction): PromptsState {
  switch (action.type) {
    case 'select':
      return action.step === state.active ? state : { ...state, active: action.step };
    case 'draft':
      return { ...state, drafts: { ...state.drafts, [action.step]: action.text } };
    case 'loadDraft':
      return { ...state, drafts: { ...state.drafts, [action.step]: action.text } };
    case 'choose':
      return { ...state, chosen: { ...state.chosen, [action.step]: action.index } };
    case 'hydrate':
      return {
        ...state,
        drafts: {
          scene: action.views.scene.text,
          select: action.views.select.text,
          organize: action.views.organize.text,
        },
      };
    default:
      return state;
  }
}

export function isStepDirty(state: PromptsState, views: PromptViews, step: StepKey): boolean {
  return state.drafts[step] !== views[step].text;
}

/** 预览弹窗的状态（由容器持有：预览要走 `POST …/preview`，视图只负责渲染） */
export interface PreviewState {
  step: StepKey;
  /** 用户可在弹窗里临时改的输入（按 vars 顺序） */
  inputs: string[];
  loading: boolean;
  error: string | null;
  system: string;
  user: string;
  revision: number | null;
}
