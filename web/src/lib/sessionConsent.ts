/**
 * sessionConsent.ts —— 库级会话记忆开关（consent）的纯逻辑
 *
 * 后端真源：`src/lib/session-memory/http.ts` + `store.ts::consentScope`
 *   GET    /api/session-memory/consent?scope=   → { ok, scope, cwd, consent | null }
 *   PUT    /api/session-memory/consent          → { scope, retain, model, organize, project? }
 *   DELETE /api/session-memory/consent          → { scope }（consent: null）
 *   GET    /api/session-memory?scope=           → 概览（consent + counts）
 *
 * 合法组合**只有四档**（后端只校验 `model ⇒ retain`、`organize ⇒ model`，其余组合语义上
 * 不成立），所以 UI 只暴露单选，不给三个独立开关 —— 避免造出后端会拒的组合。
 *
 * 副作用口径（`store.ts::consentScope`）：**档位（三个布尔）变化或代码目录变化会清空该库
 * 当前全部会话记录**；只改项目简介不清空。关闭（DELETE）立即停止注入 / 记录 / 整理并清空
 * 会话记录。已生成的自动记忆两种情况都不删。
 */

/** 四档模式。`off` = 未配置（后端 `consent: null`，走 DELETE） */
export type ConsentMode = 'off' | 'retrieve' | 'scene' | 'full';

export interface ConsentFlags {
  retain: boolean;
  model: boolean;
  organize: boolean;
}

/** 后端返回 / 接收的 `consent` 形状（`project` 缺省视为 null） */
export interface ConsentGrant extends ConsentFlags {
  project?: string | null;
}

export interface ConsentModeMeta {
  key: ConsentMode;
  /** 单选行标题 */
  title: string;
  /** 一句行为说明 */
  desc: string;
  /** 该档落到后端的三个布尔；`null` = 未配置（DELETE） */
  flags: ConsentFlags | null;
}

/** 四档（顺序 = UI 展示顺序，也是「从最保守到最完整」的顺序） */
export const CONSENT_MODES: readonly ConsentModeMeta[] = [
  {
    key: 'off',
    title: '关闭',
    desc: '不声明会话记忆协议，对话完全走原启动注入；已有自动记忆保留。',
    flags: null,
  },
  {
    key: 'retrieve',
    title: '只检索',
    desc: '本轮提示文本会发到本机 KI 服务用于检索，但不留存会话记录、不调用模型、不整理。',
    flags: { retain: false, model: false, organize: false },
  },
  {
    key: 'scene',
    title: '检索 + 场景判断',
    desc: '留存会话记录，并用模型判断当前任务场景、匹配候选事件。',
    flags: { retain: true, model: true, organize: false },
  },
  {
    key: 'full',
    title: '完整',
    desc: '在场景判断之上，会话结束或压缩后自动整理出决定、待确认与更正。',
    flags: { retain: true, model: true, organize: true },
  },
];

export const MODE_ORDER: readonly ConsentMode[] = CONSENT_MODES.map((m) => m.key);

/** 项目简介上限：与后端 `policy.project.length > 700` 同一口径（UTF-16 长度） */
export const PROJECT_MAX = 700;

export function modeMeta(mode: ConsentMode): ConsentModeMeta {
  const meta = CONSENT_MODES.find((m) => m.key === mode);
  // CONSENT_MODES 覆盖全部 ConsentMode；这里只是把 find 的 undefined 收窄掉
  return meta ?? CONSENT_MODES[0]!;
}

/** 该档落到后端的三个布尔（`off` → null，表示 DELETE） */
export function flagsForMode(mode: ConsentMode): ConsentFlags | null {
  return modeMeta(mode).flags;
}

/**
 * 后端 `consent` → 四档之一。
 *
 * 合法组合逐档对应。后端**可存**但四档之外的只有 `{retain:true, model:false}`（后端只拒
 * `model ⇒ retain` 与 `organize ⇒ model`），它落到 `retrieve` —— 即「显示的档位比后端低一档」，
 * 用户不改动直接保存就会把它降级成 retain=false。Web UI 造不出这个状态（单选只有四档），
 * 只有其它写入方能造，故只在这里记下口径，不额外加告警态。
 */
export function modeOfConsent(consent: ConsentGrant | null | undefined): ConsentMode {
  if (!consent) return 'off';
  if (consent.organize) return 'full';
  if (consent.model) return 'scene';
  return 'retrieve';
}

/** 项目简介只在「场景判断」两档可编辑（它注入场景判断提示词） */
export function projectEditable(mode: ConsentMode): boolean {
  return flagsForMode(mode)?.model === true;
}

/**
 * 计数口径：与后端 `policy.project.length > 700` 一致用 UTF-16 长度。
 * 不用码点数 —— 表情等代理对按 2 计，前端放行、后端拒写，就是一次假成功。
 */
export function projectLength(text: string): number {
  return text.length;
}

/** 校验项目简介；返回空串表示通过 */
export function validateProject(text: string): string {
  const n = projectLength(text);
  if (n > PROJECT_MAX) return `项目简介超过 ${PROJECT_MAX} 字上限（当前 ${n} 字）`;
  return '';
}

/** 选中档位后的回显文案：让用户看得见「这一档到底往后端写了什么」 */
export function backendValueText(mode: ConsentMode): string {
  const flags = flagsForMode(mode);
  if (!flags) return '后端落值：consent = null（撤销授权，调用 DELETE）';
  const mark = (on: boolean): string => (on ? '✓' : '✗');
  return `后端落值：retain ${mark(flags.retain)} · model ${mark(flags.model)} · organize ${mark(flags.organize)}`;
}

export function modeLabel(mode: ConsentMode): string {
  switch (mode) {
    case 'off':
      return '未开启';
    case 'retrieve':
      return '只检索';
    case 'scene':
      return '场景判断';
    case 'full':
      return '完整';
  }
}

export interface SessionCounts {
  threads: number;
  memories: number;
  review: number;
  expiringSoon: number;
  unresolved: number;
}

/** 本库现状计数行（顺序固定，与概览接口字段一一对应） */
export const COUNT_ITEMS: ReadonlyArray<{ key: keyof SessionCounts; label: string; hint: string }> = [
  { key: 'threads', label: '会话', hint: '本库当前留存的会话记录（时间线）条数' },
  { key: 'memories', label: '自动记忆', hint: '会话记忆自动生成的记忆条数' },
  { key: 'review', label: '待确认', hint: '尚未确认的自动记忆条数' },
  { key: 'expiringSoon', label: '48h 内到期', hint: '仍在生效、但 48 小时内到期的自动记忆条数' },
  { key: 'unresolved', label: '关联待处理', hint: '自动记忆里尚未处理的关联项总数' },
];

// ── 状态机（草稿 vs 已保存）────────────────────────────────

export interface ConsentState {
  /** 草稿档位 */
  mode: ConsentMode;
  /** 草稿项目简介（切档不清空 —— 用户可能先写简介再选档） */
  project: string;
  /** 已保存档位（后端现值） */
  savedMode: ConsentMode;
  /** 已保存项目简介（后端现值） */
  savedProject: string;
}

export type ConsentAction =
  | { type: 'mode'; mode: ConsentMode }
  | { type: 'project'; text: string }
  /** 后端现值变了（初次加载 / 保存成功）：草稿与已保存一起对齐 */
  | { type: 'hydrate'; consent: ConsentGrant | null }
  /** 撤销修改：草稿回到已保存值 */
  | { type: 'reset' };

export function createConsentState(consent: ConsentGrant | null | undefined): ConsentState {
  const mode = modeOfConsent(consent);
  const project = typeof consent?.project === 'string' ? consent.project : '';
  return { mode, project, savedMode: mode, savedProject: project };
}

export function consentReducer(state: ConsentState, action: ConsentAction): ConsentState {
  switch (action.type) {
    case 'mode':
      // 只换档位：项目简介草稿原样保留（切档不得吞掉用户已写的文字）
      return { ...state, mode: action.mode };
    case 'project':
      return { ...state, project: action.text };
    case 'hydrate':
      // 草稿与已保存一起对齐（初次加载 / 保存成功后调用）
      return createConsentState(action.consent);
    case 'reset':
      return { ...state, mode: state.savedMode, project: state.savedProject };
  }
}

/**
 * 是否有未保存修改。
 * 项目简介只在可编辑档位参与比较：关闭 / 只检索档不发送 `project`，
 * 后端会把旧值清掉，比它没有意义（否则切到关闭档永远显示「未保存」）。
 */
export function isConsentDirty(state: ConsentState): boolean {
  if (state.mode !== state.savedMode) return true;
  if (!projectEditable(state.mode)) return false;
  return state.project !== state.savedProject;
}

/** 保存是否被拦下：返回原因文案（空串 = 可保存） */
export function consentSaveBlocker(state: ConsentState): string {
  if (!projectEditable(state.mode)) return '';
  return validateProject(state.project);
}

/**
 * 保存成功后对齐后端现值。
 *
 * 目标档位不可编辑简介（关闭 / 只检索）时前端**不发送** `project`，后端会把它清掉；
 * 若直接用响应重建状态，用户刚写的简介会从输入框里凭空消失（reducer 注释承诺「切档不清空」）。
 * 这里保留草稿：不可编辑档位下它不参与 dirty / 保存，切回可编辑档位后保存即恢复。
 */
export function applySavedConsent(prev: ConsentState, consent: ConsentGrant | null | undefined): ConsentState {
  const next = createConsentState(consent);
  return projectEditable(next.mode) ? next : { ...next, project: prev.project };
}

// ── 二次确认 ─────────────────────────────────────────────

export type ConfirmKind = 'switch' | 'off';

export const CONFIRM_SWITCH_TITLE = '切换会话记忆模式';
export const CONFIRM_SWITCH_TEXT =
  '切换模式会清空本库当前的会话记录（时间线）。已生成的自动记忆不会删除，可在记忆管理页单独停用或删除。';
export const CONFIRM_OFF_TITLE = '关闭会话记忆';
export const CONFIRM_OFF_TEXT = '立即停止注入、记录与整理，并清空会话记录；已有自动记忆保留。';

export function confirmCopy(
  kind: ConfirmKind,
  mode?: ConsentMode | null,
  project = '',
): { title: string; text: string; okLabel: string } {
  const target = mode ?? null;
  /** 目标档位不发送 `project` ⇒ 后端会把它清掉；用户写过简介就必须先说清楚 */
  const dropsProject = project.trim().length > 0 && target !== null && !projectEditable(target);
  const projectNote = dropsProject
    ? '切到该档位后，项目简介会从后端下线（草稿保留在本页，切回「检索 + 场景判断」或「完整」后保存即可恢复）。'
    : '';
  if (kind === 'off') {
    return { title: CONFIRM_OFF_TITLE, text: `${CONFIRM_OFF_TEXT}${projectNote}`, okLabel: '确认关闭' };
  }
  return {
    title: target ? `切换到「${modeLabel(target)}」` : CONFIRM_SWITCH_TITLE,
    text: `${CONFIRM_SWITCH_TEXT}${projectNote}`,
    okLabel: '确认切换',
  };
}

/**
 * 切换模式要不要二次确认（2026-12-29 用户要求：开关切换必须二次确认）。
 *
 * 只要档位**真的变了**就确认 —— 不再看「本库当前有没有会话记录」：切换本身会清空会话记录，
 * 而且用户要的是「切之前先问一句」。点回当前档位（无事可做）不弹。
 */
export function switchConfirmKind(state: ConsentState, next: ConsentMode): ConfirmKind | null {
  if (next === state.mode) return null;
  return next === 'off' ? 'off' : 'switch';
}
