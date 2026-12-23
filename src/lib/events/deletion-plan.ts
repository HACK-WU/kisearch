/**
 * 事件删除的逐篇处置计划（REQ-20261207-001 · S-03）
 *
 * 为什么单独成文件且做成纯函数：
 *   1. **`dry_run` 与真实执行必须给同一份清单** —— 预览说"保留 2 篇"、执行删了 3 篇
 *      是数据事故，两份实现必然漂移；
 *   2. 纯函数可被单测穷举（数据源例外、跨事件引用、本事件新建与否）。
 *
 * ★ 判定规则（用户 2026-12-07 拍板，2026-12-08 Q1~Q7 细化）：
 *
 *   ┌ 关联文档
 *   │   ├ 有效档位可检索（!== 'hidden'） → retain（解绑成 wiki，正文保留）
 *   │   ├ 显式不可检索（override=hidden）且（数据源文档或已屏蔽） → block（转屏蔽黑名单，不搬正文）
 *   │   ├ 不可检索 + 数据源文档（阶段型）   → retain（源文件仍在，搬走后下次同步会复活）
 *   │   └ 不可检索 + 普通文档              → trash
 *   └ 参考文档
 *       ├ 非本事件上传（createdByEvent!==true） → unlink（只移引用，正文一律保留）
 *       ├ 本事件上传 + 显式不可检索且（数据源或已屏蔽） → block（转屏蔽）
 *       ├ 本事件上传 + 不可检索（其余）          → trash（阶段型 isImported 仍 retain）
 *       └ 本事件上传 + 可检索                  → retain（清 override 转普通 wiki）
 *
 * ⚠️ 本函数**只读**，不改任何数据；写动作由 `deleteEvent` 按计划执行。
 */

import { createHash } from 'node:crypto';
import { collectMembers } from './members.js';
import { readRefs } from './refs-store.js';
import { isReferencedByOtherEvent } from './doc-references.js';
import { mustFindEvent, isEventClosed } from './store.js';
import { resolveVisibilityBatch, resolveVisibilityOfRelation, isSearchable } from '../visibility-index.js';
import { loadGroupCache } from '../group-cache.js';
import type { EventRecord, Visibility } from './types.js';

export type DeletionAction = 'retain' | 'trash' | 'unlink' | 'block';

export interface DeletionPlanItem {
  /** 文档实际所在库（参考文档可能跨库） */
  scope: string;
  group: string;
  name: string;
  /** 有效档位（override 优先，否则阶段） */
  visibility: Visibility;
  /** 档位来源，界面据此显示「已指定 / 跟随阶段」 */
  visibilitySource: 'override' | 'event-stage' | 'lifecycle' | 'fallback';
  /** 计划动作（恒为用户确认的计划快照，不随运行期结果改写，保证与 `planHash` 一致） */
  action: DeletionAction;
  /** 真删运行期实际执行落点（仅在运行期与计划 `action` 不一致时填写） */
  executedAction?: DeletionAction;
  /** 为什么是这个动作（给页面与 AI 看的短句） */
  reason: string;
  /** 数据源文档标记（不搬回收站） */
  isImported?: boolean;
  /** 由本次事件上传产生的参考文档 */
  createdByEvent?: boolean;
}

export interface DeletionPlan {
  event: { id: string; shortId: number; title: string };
  closed: boolean;
  members: DeletionPlanItem[];
  refs: DeletionPlanItem[];
  summary: { retain: number; trash: number; unlink: number; block: number; failed: number };
  /**
   * 计划指纹（#137）：对「每篇 scope+group+name+action」稳定排序后取 sha256 前 16 位。
   * `dryRun` 返回、真删时回传比对；不一致即拒绝，防止预览与执行之间计划漂移。
   */
  planHash?: string;
  /**
   * 计划生成时发现的、需要用户知情但**不阻断**的情况。
   * 目前只有一类：文档还被其他事件引用（删除会让那些引用失效）。
   */
  warnings: string[];
}

/**
 * 计算删除计划指纹（#137）。
 *
 * 只纳入「身份 + 动作」，不纳入 reason / visibilitySource 等展示文案：
 * 文案变化不应阻断删除，但任何一篇的去向变化都必须阻断。
 * 与 `import-prune.ts::computePruneToken` 同口径：稳定排序 + sha256 前 16 位。
 */
export function computeDeletionPlanHash(plan: DeletionPlan): string {
  const lines = [...plan.members, ...plan.refs]
    .sort((a, b) => {
      const ka = `${a.scope}\u0000${a.group}\u0000${a.name}`;
      const kb = `${b.scope}\u0000${b.group}\u0000${b.name}`;
      return ka.localeCompare(kb);
    })
    .map((item) => `${item.scope}\u0000${item.group}\u0000${item.name}\u0000${item.action}`)
    .join('\n');
  return createHash('sha256').update(lines).digest('hex').slice(0, 16);
}

/**
 * 生成删除计划（只读）。
 *
 * @param eventRef 事件 id / `#3` / `3`
 */
export function planEventDeletion(scope: string, eventRef: string): DeletionPlan {
  const event = mustFindEvent(scope, eventRef);
  const closed = isEventClosed(event);

  // ── 关联文档 ────────────────────────────────────────────
  const members = collectMembers(scope, event.id);
  const memberVis = resolveVisibilityBatch(
    scope,
    members.map((m) => ({ group: m.group, relation: m.name })),
  );

  const memberItems: DeletionPlanItem[] = members.map((m) => {
    const key = `${m.group}\u0000${m.name}`;
    const mode = memberVis.get(key) ?? 'full';
    const source = resolveVisibilityOfRelation(scope, m.relation).source;
    const base = {
      scope,
      group: m.group,
      name: m.name,
      visibility: mode,
      visibilitySource: source,
      ...(m.relation.isImported === true ? { isImported: true as const } : {}),
    };
    if (isSearchable(mode)) {
      return { ...base, action: 'retain', reason: source === 'override' ? '已指定为可检索' : '当前阶段可检索' };
    }
    /*
     * 显式标记为不可检索（override='hidden'）且落入受限保留（数据源托管不搬回收站，或已处于屏蔽）：
     * 转黑名单屏蔽而不是 retain 解绑清 override 补回 full（那会把它重新暴露成可检索）。
     * 仅显式 override 触发；阶段型 hidden 不自动转黑名单（REQ-20261223-001，拍板 1=C、3=A）。
     */
    if (mode === 'hidden' && source === 'override' && (m.relation.isImported === true || m.relation.blockedAt !== undefined)) {
      const alreadyBlocked = m.relation.blockedAt !== undefined;
      return {
        ...base,
        action: 'block',
        reason: alreadyBlocked
          ? '已处于屏蔽，保持屏蔽（黑名单，仅人工在 Web「已屏蔽」解除）'
          : '已指定为不可检索且数据源托管不搬回收站，转屏蔽黑名单',
      };
    }
    if (m.relation.isImported === true) {
      /*
       * 数据源文档不搬回收站（沿用 REQ-20261116-006 的 R8 口径）：
       * 正文由源侧文件托管，搬走后源文件还在、下次同步会重新导入，
       * 形成「回收站有条目 + 检索又能命中」并存的更糟状态。
       */
      return { ...base, action: 'retain', reason: '数据源文档不搬回收站（正文由源侧托管）' };
    }
    return { ...base, action: 'trash', reason: source === 'override' ? '已指定为不可检索' : '当前阶段不可检索' };
  });

  // ── 参考文档 ────────────────────────────────────────────
  const refs = readRefs(scope, event.id);
  const refItems: DeletionPlanItem[] = refs.map((r) => {
    const src = r.sourceScope ?? scope;
    const base = {
      scope: src,
      group: r.group,
      name: r.name,
      ...(r.createdByEvent === true ? { createdByEvent: true as const } : {}),
    };
    if (r.createdByEvent !== true) {
      /*
       * 从库里挑来的已有文档：**只解除引用，正文一律保留**。
       * 这是参考文档「加入/移除不改被引文档」红线的延续（D3）。
       */
      return {
        ...base,
        visibility: 'full' as Visibility,
        visibilitySource: 'lifecycle' as const,
        action: 'unlink',
        reason: '已有参考文档，正文保留',
      };
    }
    const rel = loadGroupCache(src, r.group)?.hot_relations.find((x) => x.text === r.name);
    const resolved = resolveVisibilityOfRelation(src, rel);
    if (isSearchable(resolved.mode)) {
      return {
        ...base,
        visibility: resolved.mode,
        visibilitySource: resolved.source,
        action: 'retain',
        reason: '本事件上传、可检索，保留为普通文档',
      };
    }
    // 本事件上传 + 显式不可检索（override='hidden'）且（数据源托管或已屏蔽）→ 转屏蔽黑名单
    if (resolved.mode === 'hidden' && resolved.source === 'override' && (rel?.isImported === true || rel?.blockedAt !== undefined)) {
      const alreadyBlocked = rel?.blockedAt !== undefined;
      return {
        ...base,
        visibility: resolved.mode,
        visibilitySource: resolved.source,
        action: 'block',
        reason: alreadyBlocked
          ? '已处于屏蔽，保持屏蔽（黑名单，仅人工在 Web「已屏蔽」解除）'
          : '本事件上传且已指定不可检索，受限不搬回收站，转屏蔽黑名单',
        ...(rel?.isImported === true ? { isImported: true as const } : {}),
      };
    }
    // 本事件上传 + 不可检索（阶段型）+ 数据源托管 → retain 不搬回收站
    if (rel?.isImported === true) {
      return {
        ...base,
        visibility: resolved.mode,
        visibilitySource: resolved.source,
        action: 'retain',
        reason: '数据源文档不搬回收站（正文由源侧托管）',
        isImported: true,
      };
    }
    return {
      ...base,
      visibility: resolved.mode,
      visibilitySource: resolved.source,
      action: 'trash',
      reason: '本事件上传且不可检索',
    };
  });

  // ── 跨事件引用告警（不阻断，但用户必须知情）──────────────
  const warnings = buildCrossEventWarnings([...memberItems, ...refItems], event.id, scope);

  const count = (list: DeletionPlanItem[], a: DeletionAction): number => list.filter((i) => i.action === a).length;

  return {
    event: { id: event.id, shortId: event.shortId, title: event.title },
    closed,
    members: memberItems,
    refs: refItems,
    summary: {
      retain: count(memberItems, 'retain') + count(refItems, 'retain'),
      trash: count(memberItems, 'trash') + count(refItems, 'trash'),
      unlink: count(refItems, 'unlink'),
      block: count(memberItems, 'block') + count(refItems, 'block'),
      failed: 0,
    },
    warnings,
  };
}

/**
 * 按给定逐篇动作生成跨事件引用告警（单一事实源）。
 *
 * `planEventDeletion`（原生计划）与 `deleteEvent`（`docAction='wiki'|'trash'` 覆盖改写后）
 * 必须调用同一个函数——否则强制改写把 trash 改成 block 后会残留 trash 告警、漏掉 block 告警。
 */
export function buildCrossEventWarnings(
  items: readonly DeletionPlanItem[],
  eventId: string,
  eventScope: string,
): string[] {
  const warnings: string[] = [];
  const doomed = items.filter((i) => i.action === 'trash');
  if (doomed.length > 0) {
    const externallyUsed = doomed.filter((i) => isReferencedByOtherEvent(i.scope, i.group, i.name, {
      eventId,
      eventScope,
    }));
    if (externallyUsed.length > 0) {
      warnings.push(
        `${externallyUsed.length} 篇文档还被其他事件引用，删除后那些引用会显示为「文档已不存在」`,
      );
    }
  }
  const toBlockWarn = items.filter((i) => i.action === 'block');
  if (toBlockWarn.length > 0) {
    const blockExternallyUsed = toBlockWarn.filter((i) => isReferencedByOtherEvent(i.scope, i.group, i.name, {
      eventId,
      eventScope,
    }));
    if (blockExternallyUsed.length > 0) {
      warnings.push(
        `${blockExternallyUsed.length} 篇转屏蔽文档仍被其他事件引用，转为屏蔽黑名单后其他事件按名读取也会被拒绝`,
      );
    }
  }
  return warnings;
}
