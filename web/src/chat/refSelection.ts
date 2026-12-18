/**
 * refSelection.ts —— 「选中文档内容 → AI 引用」的判定与守卫（**单一来源**）。
 *
 * 为什么抽出来：加入引用有两条入口 ——
 *   ① 面板「+ 加入引用」进入 armed 态后划选（mouseup）；
 *   ② 选中文档内容后按 Ctrl+L（2026-10-15 新增）。
 * 两条入口必须共用**同一套**上限 / 去重判定与提示文案，否则会出现"一条拦得住、另一条放行，
 * 直到发送时才被后端 400 打回"的漂移（后端 `CHAT_REF_TOTAL_MAX=6000` 是硬闸门，
 * 前端漏拦 = 操作看似合法但发送必失败）。
 */
import {
  CHAT_EVENT_REF_MAX_COUNT,
  CHAT_REF_MAX_COUNT,
  CHAT_REF_TEXT_MAX,
  CHAT_REF_TOTAL_MAX,
  type ChatEventRef,
  type ChatRef,
} from '@/api/chatContract';

/** 引用候选（尚未通过守卫） */
export interface RefCandidate {
  group: string;
  /** 文档名（= relation） */
  doc: string;
  /** 待引用正文（片段 = 选区原文，整篇 = 已截断的正文；可能超长，由 `checkRefAdd` 再截断） */
  text: string;
  /** `'doc'` = 整篇文档引用（缺省 = 划选片段） */
  kind?: 'doc';
  /** 整篇文档的原文总字数（用于成功提示与预览标注） */
  totalChars?: number;
}

/**
 * 守卫不通过的原因。
 * `empty` / `not-in-drawer` / `no-doc` 属**静默忽略**（选区不构成引用，不打扰用户）；
 * 其余三类必须给可见提示（`message` 非空）。
 */
export type RefGuardReason =
  | 'empty'
  | 'not-in-drawer'
  | 'no-doc'
  | 'max-count'
  | 'total-max'
  | 'duplicate';

export type RefAddResult =
  | { ok: true; ref: ChatRef; message: string }
  | { ok: false; reason: RefGuardReason; message: string };

/**
 * 整篇引用可用的**正文预算** = min(单条上限, 合计剩余)，`<= 0` 表示已无空间。
 *
 * 为什么必须抽成共享函数：整篇有两个入口（选择器底部按钮 / 面板「+ 整篇」），
 * 若只按单条 2000 截断、不看合计剩余，用户已有 5900 字引用时点整篇会直接被后端
 * `CHAT_REF_TOTAL_MAX` 打回（400），而不是"截断到剩下的 100 字"。
 */
export function refDocBudget(refs: readonly ChatRef[]): number {
  const used = refs.reduce((n, r) => n + r.text.length, 0);
  return Math.max(0, Math.min(CHAT_REF_TEXT_MAX, CHAT_REF_TOTAL_MAX - used));
}

/** 选区锚点 → 所在文档查看器（`.ki-drawer`）；选区不在查看器内时返回 null */
export function drawerOfSelection(selection: Selection | null): Element | null {
  const anchor = selection?.anchorNode ?? null;
  const el = anchor instanceof Element ? anchor : (anchor?.parentElement ?? null);
  return el?.closest('.ki-drawer') ?? null;
}

/** 由「选区文本 + 查看器元素」构造引用候选；空文本或缺文档身份时返回 null */
export function buildRefCandidate(raw: string, drawer: Element | null): RefCandidate | null {
  const text = raw.trim();
  if (!text || !drawer) return null;
  const doc = drawer.getAttribute('data-ki-doc-name') ?? '';
  if (!doc) return null;
  return { group: drawer.getAttribute('data-ki-doc-group') ?? '', doc, text };
}

/**
 * 守卫判定（纯数据，可单测）：条数 → 单条长度（截断）→ 合计长度 → 重复。
 *
 * 返回的 `message` 即用户可见提示（成功分支含"超长已截断"说明）——文案与口径只维护这一份。
 *
 * ★ 整篇引用（`kind='doc'`，2026-11-20）的两条差异：
 *   ① 去重按**文档身份**（group + doc），不按文本 —— 整篇的 `text` 会随剩余预算变化，
 *      用文本比对会让"同一篇加两次"绕过守卫；
 *   ② 文案说明"原文 M 字 / 截断至 N 字"，避免用户以为点一下就引用了全文。
 */
export function checkRefAdd(
  refs: readonly ChatRef[],
  candidate: RefCandidate,
  eventRefs: readonly ChatEventRef[] = [],
): RefAddResult {
  // 文档引用 + 事件引用共用 CHAT_REF_MAX_COUNT（REQ-20261217-003 · S-04）：只数 refs 会让
  // 2 个事件 + 5 条文档通过前端、发送时被后端 400 打回
  if (refs.length + eventRefs.length >= CHAT_REF_MAX_COUNT) {
    return {
      ok: false,
      reason: 'max-count',
      message: `一次提问最多引用 ${CHAT_REF_MAX_COUNT} 段内容，请先移除一条`,
    };
  }
  const isDoc = candidate.kind === 'doc';
  const text = candidate.text.length > CHAT_REF_TEXT_MAX
    ? candidate.text.slice(0, CHAT_REF_TEXT_MAX)
    : candidate.text;
  // 总量守卫：只限条数与单条长度时，5 × 2000 可合法凑出 10000 字，而后端
  // `CHAT_REF_TOTAL_MAX`（6000）会直接 400 —— 必须在前端拦住并说明原因
  const usedChars = refs.reduce((n, r) => n + r.text.length, 0);
  if (usedChars + text.length > CHAT_REF_TOTAL_MAX) {
    return {
      ok: false,
      reason: 'total-max',
      message: `引用内容合计不得超过 ${CHAT_REF_TOTAL_MAX} 字（当前 ${usedChars} 字），请先移除部分引用`,
    };
  }
  if (isDoc) {
    if (refs.some((r) => r.kind === 'doc' && r.group === candidate.group && r.doc === candidate.doc)) {
      return { ok: false, reason: 'duplicate', message: `该文档的整篇已在引用中：${candidate.doc}` };
    }
    const total = candidate.totalChars !== undefined && candidate.totalChars > text.length
      ? candidate.totalChars
      : undefined;
    const ref: ChatRef = {
      group: candidate.group,
      doc: candidate.doc,
      text,
      kind: 'doc',
      ...(total !== undefined ? { totalChars: total } : {}),
    };
    return {
      ok: true,
      ref,
      message: total !== undefined
        ? `已引用整篇：${candidate.doc}（原文 ${total} 字，截断至 ${text.length} 字）`
        : `已引用整篇：${candidate.doc}（${text.length} 字）`,
    };
  }
  if (refs.some((r) => r.group === candidate.group && r.doc === candidate.doc && r.text === text)) {
    return { ok: false, reason: 'duplicate', message: `这段内容已在引用中：${candidate.doc}` };
  }
  const ref: ChatRef = { group: candidate.group, doc: candidate.doc, text };
  return {
    ok: true,
    ref,
    message: candidate.text.length > CHAT_REF_TEXT_MAX
      ? `已加入引用（超长已截断至 ${CHAT_REF_TEXT_MAX} 字）：${candidate.doc}`
      : `已加入引用：${candidate.doc}（${text.length} 字）`,
  };
}

/**
 * 文档引用 + 事件引用的合计条数（REQ-20261217-003）：两者共用 `CHAT_REF_MAX_COUNT` 上限。
 */
export function refTotalCount(refs: readonly ChatRef[], eventRefs: readonly ChatEventRef[]): number {
  return refs.length + eventRefs.length;
}

export type EventRefGuardReason = 'max-count' | 'event-max' | 'duplicate';

export type EventRefAddResult =
  | { ok: true; ref: ChatEventRef; message: string }
  | { ok: false; reason: EventRefGuardReason; message: string };

function eventRefKey(r: Pick<ChatEventRef, 'scope' | 'eventId'>): string {
  return `${r.scope}\u0000${r.eventId}`;
}

/**
 * 事件引用守卫（与 `checkRefAdd` 同口径的判定 / 文案，单一来源）：
 *   条数（文档 + 事件合计 ≤ CHAT_REF_MAX_COUNT）→ 事件条数（≤ CHAT_EVENT_REF_MAX_COUNT）→ 去重（scope + eventId）。
 */
export function checkEventRefAdd(
  refs: readonly ChatRef[],
  eventRefs: readonly ChatEventRef[],
  candidate: ChatEventRef,
): EventRefAddResult {
  if (refTotalCount(refs, eventRefs) >= CHAT_REF_MAX_COUNT) {
    return {
      ok: false,
      reason: 'max-count',
      message: `一次提问最多引用 ${CHAT_REF_MAX_COUNT} 段内容，请先移除一条`,
    };
  }
  if (eventRefs.length >= CHAT_EVENT_REF_MAX_COUNT) {
    return {
      ok: false,
      reason: 'event-max',
      message: `一次提问最多引用 ${CHAT_EVENT_REF_MAX_COUNT} 个事件，请先移除一个`,
    };
  }
  const key = eventRefKey(candidate);
  if (eventRefs.some((r) => eventRefKey(r) === key)) {
    return { ok: false, reason: 'duplicate', message: `该事件已在引用中：${candidate.shortId ? `${candidate.shortId} ` : ''}${candidate.title ?? candidate.eventId}` };
  }
  const ref: ChatEventRef = {
    scope: candidate.scope,
    eventId: candidate.eventId,
    ...(candidate.shortId ? { shortId: candidate.shortId } : {}),
    ...(candidate.title ? { title: candidate.title } : {}),
  };
  return {
    ok: true,
    ref,
    message: `已加入事件引用：${ref.shortId ? `${ref.shortId} ` : ''}${ref.title ?? ref.eventId}`,
  };
}
