/**
 * sink-tools.ts —— AI 沉淀专用工具（REQ-20261208-001 · S-03）
 *
 * ═══ 为什么不直接给模型 chat 版 `ki_delete_relation` ═══
 * 那个工具是**立即删除**、无确认、无计划、无 token。沉淀需要的是「提议 → 人工确认」，
 * 直接暴露等于把删除权交给模型且绕过确认开关。这里只暴露 `ki_sink_delete`，
 * 它内部走 `planSinkDispositions`（护栏）+ 待确认列表（默认）。
 *
 * ═══ 写入工具的数据源闸门 ═══
 * `ki_sync_relation` 等写工具本身不认识 `isImported`（数据源托管正文，改了下次同步会被覆盖）。
 * 沉淀侧统一包一层：凡是带 `group + relation` 的写调用，先查缓存里的 `isImported`，命中即拒。
 * 批量形状（`ki_event_edit` 的 members/refs 数组）不在此列 —— 由事件服务自身的校验兜底，
 * 这里不为猜测参数形状做过度解析。
 */

import { GovernanceError } from '../governance-errors.js';
import { loadGroupCache } from '../group-cache.js';
import { resolveWikiRootDir } from '../wiki-sync.js';
import type { AnalysisToolEntry } from '../events/analysis-fs-tools.js';
import {
  dispositionKeyOf,
  executeSinkDispositions,
  mergePendingDelete,
  planSinkDispositions,
  unlinkSinkCandidates,
} from '../events/sink-disposition.js';
import { patchSinkDoc } from '../events/sink-store.js';

export interface SinkToolContext {
  /** 事件所属库（读取 + 事件操作） */
  scope: string;
  eventId: string;
  runId: string;
  /** 全局「删除确认」开关：true 时删除只入待确认 */
  confirmDelete: boolean;
  /**
   * 本次 run 允许触碰的库（事件库 + sink 库 + 视图成员 + 关联库）。
   * 删除候选必须落在这个集合里：模型幻觉出的其它可写库路径不能进入处置流程。
   */
  allowedScopes: readonly string[];
  /** 本次 run 真正读过正文的文档键（工具轨迹回填） */
  readByRun: Set<string>;
}

function asString(v: unknown): string {
  return typeof v === 'string' ? v.trim() : '';
}

/** 工具入参归一：三个必填字段，缺一直接让模型看到明确错误 */
function readDeleteArgs(args: Record<string, unknown>): { scope: string; group: string; name: string; reason: string } {
  const scope = asString(args.scope);
  const group = asString(args.group);
  const name = asString(args.name ?? args.relation);
  const reason = asString(args.reason);
  if (!scope || !group || !name) {
    throw new GovernanceError('SINK_OUTPUT_INVALID', 'ki_sink_delete 需要 scope / group / name');
  }
  if (!reason) {
    throw new GovernanceError('SINK_OUTPUT_INVALID', 'ki_sink_delete 必须给出删除理由（reason），不能静默删');
  }
  return { scope, group, name, reason };
}

/** `ki_sink_delete`：提议删除（默认只入待确认；确认关闭且护栏全过才直接删） */
export function buildSinkDeleteToolEntry(ctx: SinkToolContext): AnalysisToolEntry {
  return {
    name: 'ki_sink_delete',
    def: {
      type: 'function',
      function: {
        name: 'ki_sink_delete',
        description:
          '提出删除一篇文档（进回收站，不是物理删除）。默认只加入待确认列表，由用户勾选并确认后才执行；'
          + '数据源托管文档（isImported）会被拒绝；被其他事件引用的文档只会解绑本事件引用、不删除。'
          + '必须给出删除理由（reason），且理由要有内容证据（不能只写「搜不到」）。',
        parameters: {
          type: 'object',
          properties: {
            scope: { type: 'string', description: '文档所属知识库（物理库名）' },
            group: { type: 'string', description: '文档所在 Group' },
            name: { type: 'string', description: '文档名（relation）' },
            reason: { type: 'string', description: '删除理由：被谁取代 / 与什么冲突 / 重复于哪篇' },
          },
          required: ['scope', 'group', 'name', 'reason'],
        },
      },
    },
    describe(args) {
      const a = args as Record<string, unknown>;
      return { label: '提出删除', summary: `${asString(a.group)}/${asString(a.name ?? a.relation)}` };
    },
    async run(args) {
      const candidate = readDeleteArgs(args);

      // 先判范围：只允许本次读到的库（防止模型跨到无关库删文档）
      if (!ctx.allowedScopes.includes(candidate.scope)) {
        throw new GovernanceError(
          'SINK_PERMISSION_DENIED',
          `知识库「${candidate.scope}」不在本次沉淀的可用范围内，不能处置其中的文档`,
          { scope: candidate.scope, allowed: [...ctx.allowedScopes] },
        );
      }

      // 目标库必须可写（与写工具同口径：只跟 wikiSync 走）
      if (!resolveWikiRootDir(candidate.scope).dir) {
        throw new GovernanceError(
          'SINK_SCOPE_NOT_WRITABLE',
          `知识库「${candidate.scope}」没有可用的 wiki 回写目录，不能删除其中的文档`,
          { scope: candidate.scope },
        );
      }

      const planned = planSinkDispositions({
        eventScope: ctx.scope,
        eventId: ctx.eventId,
        candidates: [candidate],
        confirmDelete: ctx.confirmDelete,
        readByRun: ctx.readByRun,
      });

      const rejected = planned.rejected[0];
      if (rejected) {
        throw new GovernanceError(rejected.code as never, rejected.message);
      }

      // 跨事件引用：只解绑，不删（D8）
      if (planned.unlinkables.length > 0) {
        const res = await unlinkSinkCandidates({
          eventScope: ctx.scope,
          eventId: ctx.eventId,
          runId: ctx.runId,
          candidates: planned.unlinkables,
        });
        const failure = res.failed[0];
        if (failure) {
          throw new GovernanceError('SINK_DELETE_FAILED', `解绑失败：${failure.message}`);
        }
        // 审计：解绑也要留痕（卡片能看到「本事件动过它」），否则事后无法解释引用为何消失
        await patchSinkDoc(ctx.scope, ctx.eventId, 'sink-unlink-audit', (cur) => ({
          ...cur,
          changes: [
            ...cur.changes,
            { scope: candidate.scope, group: candidate.group, name: candidate.name, action: 'unlink' as const, reason: candidate.reason },
          ],
        })).catch(() => null);
        return {
          ok: true,
          mode: 'unlinked',
          eventId: ctx.eventId,
          unlinked: res.unlinked.map((k) => k.split('\u0000')[2] ?? candidate.name),
          ...(res.skipped.length > 0
            ? { note: '该文档被其他事件引用；本事件未引用它，无需解绑，文档与其它事件引用均保留' }
            : { note: '该文档被其他事件引用：已移除本事件的引用，文档本体保留' }),
        };
      }

      if (!planned.plan) {
        return { ok: true, mode: 'queued', pendingCount: 0, note: '没有可删除的候选' };
      }

      const merged = await mergePendingDelete({ scope: ctx.scope, eventId: ctx.eventId, plan: planned.plan });

      // 计划要求确认 → 只入待确认；否则直接执行（回收站）
      if (merged.confirmRequired) {
        return { ok: true, mode: 'queued', pendingCount: merged.items.length, token: merged.token };
      }

      const report = await executeSinkDispositions({
        eventId: ctx.eventId,
        plan: merged,
        selection: { keys: new Set(merged.items.map((item) => dispositionKeyOf(item))) },
      });
      const failure = report.failed[0];
      if (failure) {
        return {
          ok: false,
          mode: 'failed',
          error: failure.message,
          deleted: report.deleted,
          failed: report.failed,
        };
      }
      await patchSinkDoc(ctx.scope, ctx.eventId, 'sink-auto-delete', (cur) => ({
        ...cur,
        pendingDelete: cur.pendingDelete
          ? { ...cur.pendingDelete, executed: true, executedAt: Date.now(), items: [] }
          : null,
      })).catch(() => null);

      return { ok: true, mode: 'deleted', deleted: report.deleted, gone: report.gone.length, trash: '回收站（7 天内可恢复）' };
    },
  };
}

/**
 * 数据源只读闸门：包住「单文档写入」形态的工具（带 `group` + `relation/name`）。
 * 其余工具原样返回。只包 `run`，`describe` / `def` 不动 ⇒ 模型看到的契约不变。
 */
export function guardWritableEntries(
  entries: readonly AnalysisToolEntry[],
  /** 事件所属库：写工具**不接受** scope 入参（由程序注入），必须用调用方给的库查缓存 */
  scope: string,
): AnalysisToolEntry[] {
  return entries.map((entry) => ({
    ...entry,
    async run(args: Record<string, unknown>) {
      const group = asString(args.group);
      const name = asString(args.relation ?? args.name);
      if (group && name) {
        const cache = (() => {
          try {
            return loadGroupCache(asString(args.scope) || scope, group);
          } catch {
            // 查不到缓存不是拒绝理由：真正的写通道会 fail-loud（这里只做数据源闸门）
            return null;
          }
        })();
        const rel = cache?.hot_relations.find((r) => r.text === name);
        if (rel?.isImported === true) {
          throw new GovernanceError(
            'SINK_DATA_SOURCE_READONLY',
            `「${name}」是数据源托管文档，正文由外部同步，不能改也不能删`,
            { group, name },
          );
        }
      }
      return entry.run(args);
    },
  }));
}
