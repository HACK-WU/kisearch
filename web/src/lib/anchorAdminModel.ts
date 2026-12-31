/**
 * anchorAdminModel.ts —— 锚点管理页的视图模型与纯函数（事件 #28 · T06）
 *
 * 只含类型与纯函数（无请求、无假数据），与后端 `src/lib/memory/anchors.ts` 口径对齐：
 *  - 有效期 / 状态 / AI 模式 / 记忆状态文案；
 *  - 列表筛选（名称 / 别名 / 描述 / 事件短号，有效期，状态）；
 *  - 注册 / 编辑表单校验（名称、适用范围、别名解析）；
 *  - 预演摘要（立即过期 / 继续有效 / 跳过）与合并冲突文案。
 */

import type {
  AnchorAiModeApi,
  AnchorMemoryItemApi,
  AnchorPreviewResult,
  AnchorViewApi,
} from '@/api/anchorAdminApi';

export type AnchorSubTab = 0 | 1 | 2;
export const ANCHOR_SUBTABS = ['普通锚点', '事件锚点', '待归类'] as const;

export const AI_MODE_LABELS: Record<AnchorAiModeApi, string> = {
  direct: '直接生效',
  approve: '需人工批准',
  forbid: '禁止写入',
};

export const ANCHOR_STATE_LABELS: Record<string, string> = {
  active: '生效中',
  review: '待确认',
  unclassified: '待归类',
  disabled: '已停用',
  expired: '已过期',
  permanent: '永久',
  archived: '已归档',
};

function isFollowEvent(a: Pick<AnchorViewApi, 'kind' | 'policy'>): boolean {
  return a.policy.kind === 'follow_event' || (a.kind === 'event' && a.policy.kind === 'inherit' && a.policy.source === 'event');
}

/** 有效期限展示：永久 / 跟随事件 / N 天 / 继承 · N 天 */
export function anchorPolicyLabel(a: Pick<AnchorViewApi, 'kind' | 'policy'>): string {
  if (isFollowEvent(a)) return '跟随事件';
  if (a.policy.kind === 'permanent') return '永久';
  if (a.policy.kind === 'days') return `${a.policy.days ?? a.policy.resolvedDays ?? 7} 天`;
  const resolved = a.policy.resolvedDays;
  return resolved === null ? '继承 · 永久' : `继承 · ${resolved} 天`;
}

/** 列表有效期徽标：固定值与继承区分（继承显示实际解析值） */
export function anchorPolicyBadge(a: Pick<AnchorViewApi, 'kind' | 'policy'>): string {
  if (isFollowEvent(a)) return '跟随事件';
  if (a.policy.kind === 'permanent') return '永久';
  if (a.policy.kind === 'days') return `${a.policy.days} 天`;
  return a.policy.resolvedDays === null ? '永久' : `${a.policy.resolvedDays} 天`;
}

export function anchorStatusLabel(a: Pick<AnchorViewApi, 'kind' | 'status'>): string {
  if (a.status === 'merged') return '已合并';
  if (a.status === 'disabled') return a.kind === 'event' ? '已归档' : '已停用';
  return a.kind === 'event' ? '进行中' : '已启用';
}

export function anchorSubtitle(a: Pick<AnchorViewApi, 'kind' | 'description' | 'eventShortId' | 'eventState'>): string {
  if (a.kind === 'event') {
    const no = a.eventShortId !== null ? `#${a.eventShortId}` : '';
    const state = a.eventState === 'archived' ? '已归档' : '进行中';
    return [no, state].filter(Boolean).join(' · ');
  }
  return a.description || '—';
}

export function memoryStateLabel(state: string): string {
  return ANCHOR_STATE_LABELS[state] ?? state;
}

/** 列表筛选：q 匹配名称 / 别名 / 描述 / 事件短号；period 匹配有效期限；state 匹配启停（'recent' = 不按状态过滤、按最近使用倒序） */
export function filterAnchors(
  items: AnchorViewApi[],
  opts: { q?: string; period?: string; state?: string },
): AnchorViewApi[] {
  const q = (opts.q ?? '').trim().toLowerCase();
  const byRecent = opts.state === 'recent';
  const filtered = items.filter((a) => {
    if (q) {
      const hay = [a.name, ...(a.aliases ?? []), a.description ?? '', a.eventShortId !== null ? `#${a.eventShortId}` : '']
        .join(' ').toLowerCase();
      if (!hay.includes(q)) return false;
    }
    if (opts.period) {
      const key = isFollowEvent(a)
        ? 'follow_event'
        : a.policy.kind === 'permanent' || a.policy.resolvedDays === null
          ? 'permanent'
          : `days:${a.policy.resolvedDays}`;
      if (key !== opts.period) return false;
    }
    if (opts.state && !byRecent) {
      if (opts.state === 'merged') return a.status === 'merged';
      if (a.status !== opts.state) return false;
    }
    return true;
  });
  if (byRecent) {
    return filtered.sort((x, y) => {
      const diff = (y.lastUsedAt ?? -1) - (x.lastUsedAt ?? -1);
      return diff !== 0 ? diff : x.name.localeCompare(y.name, 'zh-CN');
    });
  }
  return filtered;
}

/** 有效期下拉选项（事件锚点多一个「跟随事件」） */
export function periodOptions(kind: 0 | 1): Array<{ value: string; label: string }> {
  const base = [
    { value: '', label: '全部有效期' },
    { value: 'days:7', label: '7 天' },
    { value: 'days:30', label: '30 天' },
    { value: 'days:90', label: '90 天' },
    { value: 'permanent', label: '永久' },
  ];
  if (kind === 1) base.push({ value: 'follow_event', label: '跟随事件' });
  return base;
}

/** 别名输入解析：按顿号 / 逗号 / 分号分隔，去空去重（大小写不敏感） */
export function parseAliases(raw: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const piece of String(raw ?? '').split(/[、,，;；]/)) {
    const v = piece.trim();
    if (!v) continue;
    const k = v.toLowerCase();
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(v);
  }
  return out;
}

export interface AnchorFormInput {
  name: string;
  description: string;
  aliases: string;
  policyKind: 'inherit' | 'days' | 'permanent' | 'follow_event';
  policyDays: number;
  aiMode: AnchorAiModeApi;
  permanentGrant: boolean;
}

export function validateAnchorForm(form: Pick<AnchorFormInput, 'name' | 'description'>): string | null {
  if (!form.name.trim()) return '请填写锚点名称';
  if (form.name.trim().length > 50) return '锚点名称不能超过 50 字';
  if (!form.description.trim()) return '请填写适用范围（描述）';
  if (form.description.trim().length > 500) return '适用范围不能超过 500 字';
  return null;
}

export function buildPolicyInput(form: Pick<AnchorFormInput, 'policyKind' | 'policyDays'>): { kind: string; days?: number } {
  if (form.policyKind === 'days') return { kind: 'days', days: form.policyDays };
  return { kind: form.policyKind };
}

/** 预演摘要文案 */
export function previewSummary(p: AnchorPreviewResult): { lines: string[]; confirmRequired: boolean } {
  const lines: string[] = [];
  if (p.operation === 'merge') {
    lines.push(`合并涉及 ${p.total} 条记忆`);
  } else if (p.operation === 'classify') {
    lines.push(`将归类 ${p.total} 条记忆`);
  } else {
    lines.push(`共 ${p.total} 条记忆`);
    lines.push(`立即过期 ${p.expireNow} 条`);
    lines.push(`继续有效 ${p.remainActive} 条`);
  }
  for (const [reason, n] of Object.entries(p.skipped ?? {})) {
    if (!n) continue;
    lines.push(`跳过（${skippedReasonLabel(reason)}）${n} 条`);
  }
  return { lines, confirmRequired: p.expireNow > 0 };
}

export function skippedReasonLabel(reason: string): string {
  switch (reason) {
    case 'locked': return '人工锁定';
    case 'disabled': return '已停用';
    case 'archived': return '已归档';
    case 'expired': return '已过期';
    case 'not_effective': return '未生效';
    case 'aliasConflict': return '别名冲突';
    default: return reason;
  }
}

export function conflictsText(conflicts: Array<{ name: string; anchorName: string }> | undefined): string {
  if (!conflicts?.length) return '';
  return `别名冲突：${conflicts.map((c) => `「${c.name}」已被「${c.anchorName}」占用`).join('；')}`;
}

/** 关联记忆的筛选（全部 / 生效 / 待确认 / 已过期 / 待归类） */
export function filterAnchorMemories(
  items: AnchorMemoryItemApi[],
  filter: 'all' | 'active' | 'review' | 'expired' | 'unclassified',
): AnchorMemoryItemApi[] {
  if (filter === 'all') return items;
  if (filter === 'active') return items.filter((m) => m.state === 'active' || m.state === 'permanent');
  return items.filter((m) => m.state === filter);
}

/** 待归类等记忆的剩余期限短文案（用于列表期限列） */
export function memoryRemainingLabel(m: Pick<AnchorMemoryItemApi, 'expiresAt' | 'state'>, now: number = Date.now()): string {
  if (m.expiresAt === null || m.expiresAt === undefined) return m.state === 'permanent' ? '永久' : '无固定期限';
  const ms = m.expiresAt - now;
  if (ms <= 0) return '已过期';
  const days = Math.ceil(ms / 86_400_000);
  return ms < 86_400_000 ? '今天到期' : `剩 ${days} 天`;
}

/** 记忆在锚点详情里的状态副标题 */
export function memorySubLabel(m: AnchorMemoryItemApi): string {
  if (m.state === 'review') return `待确认 · 仅限本事件${m.missingVerification ? ` · ${m.missingVerification}` : ''}`;
  if (m.state === 'unclassified') return '待归类 · 7 天工作列表';
  if (m.state === 'archived') return '已归档';
  if (m.state === 'disabled') return '已停用';
  if (m.state === 'expired') return '已过期';
  if (m.state === 'permanent') return '永久';
  if (m.expiresAt === null) return '长期有效';
  return `剩余 ${Math.max(0, Math.ceil((m.expiresAt - Date.now()) / 86_400_000))} 天`;
}

/** 时间展示（相对时间；SSR 可传 now） */
export function relTime(ts: number | null | undefined, now: number = Date.now()): string {
  if (!ts) return '尚未使用';
  const diff = Math.max(0, now - ts);
  if (diff < 60_000) return '刚刚';
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} 分钟前`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)} 小时前`;
  if (diff < 30 * 86_400_000) return `${Math.floor(diff / 86_400_000)} 天前`;
  const d = new Date(ts);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

export function changeOperationLabel(op: string): string {
  switch (op) {
    case 'policy': return '改期';
    case 'disable': return '停用';
    case 'merge': return '合并锚点';
    case 'classify': return '归类记忆';
    case 'edit': return '编辑锚点';
    case 'undo': return '撤销';
    default: return op;
  }
}
