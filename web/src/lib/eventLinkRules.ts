/**
 * 事件关联（阅读器「关联事件」入口）的纯判定与载荷/回执构造（REQ-20261224-001）。
 *
 * 按「公共组件抽取与复用判据」把判定从弹窗呈现与容器副作用里抽出来：
 * 这里零 React / 零 API 依赖，可直接用 node:test + Vite SSR loader 做单测与变异验证。
 *
 * 术语映射：UI 文案只用「参考文档 / 关联文档」；代码里 `ref` = refs（参考文档），`member` = members/docs（关联文档）。
 */

export type LinkMode = 'ref' | 'member';

export interface BoundEventSummary {
  id: string;
  shortId: number;
  title: string;
}

export interface LinkModeGateInput {
  /** 文档真实来源库（resolvedDocScope；空串表示尚未解析到真实库） */
  docScope: string;
  /** 选中事件的 `event.id`（未选事件为 undefined） */
  eventId?: string;
  /** 选中事件所属成员库（真实物理库名，非视图名） */
  eventScope?: string;
  eventClosed?: boolean;
  /** 目标事件所属库是否只读 */
  targetReadonly: boolean;
  /** 目标库只读状态是否已确认（scopeList 查询 isSuccess） */
  targetReadonlyKnown: boolean;
  /** 当前文档已绑定的关联文档事件 id（用于提示与防重复提交） */
  currentBoundEventId?: string | null;
}

export interface LinkModeOption {
  enabled: boolean;
  reason: string | null;
}

export interface LinkModeMatrix {
  ref: LinkModeOption;
  member: LinkModeOption;
}

/**
 * 关联方式可选矩阵（纯函数）：
 * - 参考文档（ref）：支持跨库（传 sourceScope）、不改文档字段；要求目标事件未收口、目标事件库非只读且只读状态已就绪；
 *   若当前文档已是该事件的关联文档（member），再加参考会被后端 `REF_ALREADY_ASSOCIATED` 拒绝，故同样禁选并说明。
 * - 关联文档（member）：额外要求「事件与文档同库」（后端单 scope 同时查事件与 group cache，跨库不支持）。
 */
export function getLinkModeMatrix(input: LinkModeGateInput): LinkModeMatrix {
  if (!input.eventScope || !input.eventId) {
    const reason = '请先选择一个事件';
    return { ref: { enabled: false, reason }, member: { enabled: false, reason } };
  }
  const commonBlock = ((): string | null => {
    if (input.eventClosed) return '目标事件已收口，不能新增关联（如需调整请先在事件页重新打开）';
    if (!input.docScope) return '正在确认文档所属库，请稍候';
    if (!input.targetReadonlyKnown) return '正在确认目标事件所属库的只读状态，请稍候';
    if (input.targetReadonly) return '目标事件所属库为只读库，不能写入关联（请选择未设为只读库的事件）';
    return null;
  })();

  const alreadyMemberOfThisEvent =
    input.currentBoundEventId != null
    && input.currentBoundEventId === input.eventId
    && input.eventScope === input.docScope;

  if (commonBlock) {
    return { ref: { enabled: false, reason: commonBlock }, member: { enabled: false, reason: commonBlock } };
  }

  if (alreadyMemberOfThisEvent) {
    const reason = '该文档已是此事件的关联文档，无需重复关联';
    return { ref: { enabled: false, reason }, member: { enabled: false, reason } };
  }

  return {
    ref: { enabled: true, reason: null },
    member: input.eventScope === input.docScope
      ? { enabled: true, reason: null }
      : { enabled: false, reason: '关联文档仅限事件同库文档（跨库请使用参考文档）' },
  };
}

/** 构造 `addRefs` 的单篇载荷：跨库才带 sourceScope；绝不传 visibility（后端对非 stage 可见性直接抛 REF_VISIBILITY_NOT_ALLOWED） */
export function buildRefDocInput(args: {
  docScope: string;
  eventScope: string;
  group: string;
  name: string;
}): { sourceScope?: string; group: string; name: string } {
  return {
    ...(args.docScope !== args.eventScope ? { sourceScope: args.docScope } : {}),
    group: args.group,
    name: args.name,
  };
}

/** 构造 `addMembers` 的单篇载荷：不传 visibility ⇒ 缺省 'stage'（跟随事件阶段）；group 原样透传（根散文件保持 '__root__'） */
export function buildMemberDocInput(args: {
  group: string;
  name: string;
}): { group: string; name: string } {
  return { group: args.group, name: args.name };
}

export interface ActionToastSpec {
  tone: 'success' | 'info' | 'warn' | 'danger';
  text: string;
  autoDismiss: boolean;
}

/** refs 回执：HTTP 200 也可能 added=0（skipped 幂等），必须区分「新加入」与「已存在跳过」，不能谎报新增 */
export function formatRefLinkReceipt(r: { added: number; skipped: string[] }): ActionToastSpec {
  if (r.added > 0) {
    const extra = r.skipped.length > 0 ? `（${r.skipped.length} 篇已存在，已跳过）` : '';
    return { tone: 'success', text: `已加入事件的参考文档${extra}`, autoDismiss: true };
  }
  if (r.skipped.length > 0) {
    return { tone: 'info', text: '该文档已在此事件的参考文档中，未重复添加', autoDismiss: true };
  }
  return {
    tone: 'warn',
    text: '参考文档未发生变化：服务端未加入也未给出跳过原因',
    autoDismiss: false,
  };
}

/** docs 回执：200 也可能 failed[] 非空（部分/全部拒绝），且 visibilityFailed 非空代表索引未摘除仍在召回 */
export function formatMemberLinkReceipt(r: {
  bound: Array<{ group: string; name: string }>;
  skipped: Array<unknown>;
  failed: Array<{ error: string }>;
  visibilityFailed?: Array<unknown>;
}): ActionToastSpec {
  const failedCount = r.failed.length;
  const visFailedCount = r.visibilityFailed?.length ?? 0;

  if (r.bound.length > 0) {
    const suffixes: string[] = [];
    if (failedCount > 0) suffixes.push(`${failedCount} 篇被拒：${r.failed[0].error}`);
    if (visFailedCount > 0) suffixes.push(`其中 ${visFailedCount} 篇索引未能摘除，仍可能被检索到`);
    if (suffixes.length > 0) {
      return {
        tone: 'warn',
        text: `已绑定 ${r.bound.length} 篇为关联文档；${suffixes.join('；')}`,
        autoDismiss: false,
      };
    }
    return {
      tone: 'success',
      text: '已挂为事件的关联文档（文档分类已转为事件产物，可见性跟随事件阶段）',
      autoDismiss: true,
    };
  }

  if (failedCount > 0) {
    return {
      tone: 'danger',
      text: `关联文档未绑定：${r.failed[0].error}`,
      autoDismiss: false,
    };
  }
  if (r.skipped.length > 0) {
    return { tone: 'info', text: '该文档已关联到此事件，未重复绑定', autoDismiss: true };
  }
  return {
    tone: 'warn',
    text: '关联文档未绑定：服务端返回空结果（未绑定也未给出原因）',
    autoDismiss: false,
  };
}

/** 传给页面回调的结果摘要：BrowsePage 据此决定是否失效 docList 与组叶子缓存 */
export interface EventLinkResultInfo {
  mode: LinkMode;
  eventScope: string;
  eventId: string;
  eventShortId: number;
  eventTitle: string;
  boundCount: number;
  group: string;
  name: string;
}
