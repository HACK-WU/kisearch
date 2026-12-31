/**
 * 内部语义检索（事件 #28 · T04）—— **服务端内部入口**，不暴露 HTTP / 公开接口。
 *
 * 读取矩阵（《锚点管理与会话记忆详细设计》§5.2）：
 * - 普通有效：可参与；
 * - 事件有效：仅当显式传入同库、开放、有权的事件 ID 且记忆关联该事件；
 * - 事件待确认：仅当显式传入匹配事件 ID（同一条件），返回带 state 与 missingVerification；
 * - 旧普通待确认 / 待归类 / 过期 / 停用 / 归档：不参与。
 *
 * 调用链决定 purpose（服务端内部传入）；外部接口不可传参升级为内部用途。
 * 先限定范围（库 / 权限 / 有效期 / 事件）再排名；只读，不续期、不写使用计数。
 */

import { readAllEvents, isEventClosed, isEventTerminated } from '../events/store.js';
import type { EventRecord } from '../events/types.js';
import { snapshotReadonly } from './store.js';
import { autoScore, autoTerms } from './domain.js';

export interface InternalRecallEvent {
  id: string;
  shortId: number;
  title: string;
}

export interface InternalRecallInput {
  scope: string;
  query: string;
  /** 必须显式传同库开放事件 id（evt_…）；缺失 / 短号 / 无效 / 越权 → 不返回事件内容与待确认 */
  eventId?: string;
  /** 服务端调用链用途（organize / memory-search / scene-select …），必填 */
  purpose: string;
  limit?: number;
  /** 调用者是否有权访问该事件（越权 → 不返回事件内容与待确认） */
  authorize?: (event: InternalRecallEvent) => boolean;
}

export interface InternalRecallItem {
  id: string;
  title: string;
  anchor: string;
  anchorId: string | null;
  condition: string;
  body: string;
  state: 'active' | 'review';
  eventId: string | null;
  missingVerification?: string;
  expiresAt: number | null;
  updatedAt: number;
  score: number;
}

export interface InternalRecallResult {
  ok: true;
  scope: string;
  /** 服务端调用链传入的用途（透传供审计核对；过滤仍由显式 eventId / authorize 决定） */
  purpose: string;
  eventId: string | null;
  total: number;
  items: InternalRecallItem[];
}

export function internalRecall(input: InternalRecallInput): InternalRecallResult {
  const scope = input.scope;
  const purpose = typeof input.purpose === 'string' ? input.purpose.trim() : '';
  if (!purpose) throw Object.assign(new Error('INTERNAL_RECALL_PURPOSE_REQUIRED'), { code: 'INTERNAL_RECALL_PURPOSE_REQUIRED' });
  const terms = autoTerms(String(input.query ?? '').trim());
  const limit = Math.max(1, Math.min(50, Math.floor(input.limit ?? 10)));
  // Q48：空查询词（或无法切出词的短输入）直接返回空集，不退化为「最新 N 条」
  if (!terms.length) return { ok: true, scope, purpose, eventId: null, total: 0, items: [] };
  const events = readAllEvents(scope).filter((e) => e.scope === scope && !isEventClosed(e) && !isEventTerminated(e));
  let matched: EventRecord | undefined;
  if (typeof input.eventId === 'string' && /^evt_/.test(input.eventId)) {
    const ev = events.find((e) => e.id === input.eventId);
    if (ev && (!input.authorize || input.authorize({ id: ev.id, shortId: ev.shortId, title: ev.title }))) {
      matched = ev;
    }
  }
  const db = snapshotReadonly(scope);
  const now = Date.now();
  const scored: InternalRecallItem[] = [];
  for (const m of db.memories) {
    if (m.state !== 'active' && m.state !== 'review') continue;
    if (m.expiresAt !== null && m.expiresAt <= now) continue;
    if (m.event) {
      // 事件内容：必须有显式、同库、开放且有权的事件 ID；待确认只在匹配事件内出现
      if (!matched || m.event !== matched.id) continue;
    } else if (m.state === 'review') {
      // 旧普通待确认不参与内部检索（只可按锚点列举）
      continue;
    }
    const text = `${m.anchor} ${m.title} ${m.condition} ${m.body} ${(m.keywords ?? []).join(' ')}`.toLowerCase();
    const score = terms.length ? autoScore(terms, text) : 0;
    if (terms.length && score <= 0) continue;
    scored.push({
      id: m.id,
      title: m.title,
      anchor: m.anchor,
      anchorId: m.anchorId ?? null,
      condition: m.condition,
      body: m.body,
      state: m.state,
      eventId: m.event ?? null,
      ...(m.missingVerification ? { missingVerification: m.missingVerification } : {}),
      expiresAt: m.expiresAt,
      updatedAt: m.updatedAt ?? m.created,
      score,
    });
  }
  scored.sort((a, b) => b.score - a.score || b.updatedAt - a.updatedAt || a.title.localeCompare(b.title, 'zh-CN'));
  return { ok: true, scope, purpose, eventId: matched?.id ?? null, total: scored.length, items: scored.slice(0, limit) };
}
