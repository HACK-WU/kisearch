/**
 * 批量删除事件的确认弹窗（REQ-20261228-002）
 *
 * 数据只来自服务端 `dryRun` 汇总（`previewEventBatchDelete`），与真删同源：
 *   · 未收口 / 不存在项标为「跳过」并给原因（不参与删除，也不阻断其余项）；
 *   · 可删项汇总「保留 / 进回收站 / 转屏蔽 / 仅解除引用」计数；
 *   · 确认后由页面逐条带 planHash 调 `POST /governance/events/batch`（单条失败不中断）。
 *
 * 与单条 `DeleteEventPlanDialog` 的分工：单条弹窗展开逐篇清单，批量只展示汇总与
 * 跳过原因（条数多时逐篇清单不可读）。
 */

import type { EventBatchDeletePreview } from '@/api/governanceApi';

export interface BatchDeletePlanDialogProps {
  preview: EventBatchDeletePreview;
  busy: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}

/** 渲染一条删除计划的非零文档去向桶（与单条 DeleteEventPlanDialog 同口径，避免只显示保留/回收站） */
function planSummaryText(plan: NonNullable<EventBatchDeletePreview['items'][number]['plan']>): string {
  const s = plan.summary;
  const parts: string[] = [];
  if (s.retain > 0) parts.push(`保留 ${s.retain}`);
  if (s.trash > 0) parts.push(`回收站 ${s.trash}`);
  if (s.block > 0) parts.push(`转屏蔽 ${s.block}`);
  if (s.unlink > 0) parts.push(`仅解除引用 ${s.unlink}`);
  return parts.length > 0 ? parts.join(' · ') : '无关联文档';
}

export function BatchDeletePlanDialog(props: BatchDeletePlanDialogProps): JSX.Element {
  const { preview, busy, onCancel, onConfirm } = props;
  const { summary } = preview;
  const skips = preview.items.filter((it) => !it.deletable);
  const deletableItems = preview.items.filter((it) => it.deletable);
  const total = summary.retain + summary.trash + summary.unlink + summary.block;
  /** 跨事件引用等安全告警（与单条删除弹窗同一信息，不可逆删除前必须看到） */
  const warnings = deletableItems.flatMap((it) => (it.plan?.warnings ?? []).map((w) => `#${it.shortId ?? ''} ${w}`));
  const failedCount = summary.failed;

  return (
    <div className="gov-modal-mask" onClick={(e) => { if (e.target === e.currentTarget) onCancel(); }}>
      <div className="gov-modal gov-modal--delplan">
        <div className="gov-modal__head gov-modal__head--stack">
          <div>批量删除 {preview.deletable} 条事件</div>
          <div className="gov-hint">
            已关闭事件删除后不可恢复。未收口项会被跳过；已关闭项按逐篇可见性处理文档：
          </div>
        </div>
        <div className="gov-modal__body">
          {deletableItems.length === 0 ? (
            <div className="gov-empty">没有可删除的事件（选中项都未收口或不存在）。</div>
          ) : (
            <div className="gov-delplan__group">
              <div className="gov-delplan__group-head">
                将删除 {deletableItems.length} 条已关闭事件
                <span className="gov-delplan__count">关联文档共 {total} 篇</span>
              </div>
              <div className="gov-hint">
                保留 {summary.retain} · 进回收站 {summary.trash}
                {summary.block > 0 ? ` · 转屏蔽 ${summary.block}` : ''}
                {summary.unlink > 0 ? ` · 仅解除引用 ${summary.unlink}` : ''}
              </div>
              <ul className="gov-delplan__list">
                {deletableItems.map((it) => (
                  <li key={`${it.scope}\u0000${it.id}`} className="gov-delplan__item">
                    <span className="gov-delplan__name" title={it.title}>
                      #{it.shortId} {it.title}
                    </span>
                    <span className="gov-delplan__reason">
                      {it.plan ? planSummaryText(it.plan) : ''}
                    </span>
                  </li>
                ))}
              </ul>
            </div>
          )}
          {warnings.length > 0 ? (
            <div className="gov-delplan__warn">
              <div>注意（涉及其他事件引用）：</div>
              {warnings.map((w, i) => (
                /* eslint-disable-next-line react/no-array-index-key -- 告警纯文本无稳定 id */
                <div key={i}>⚠ {w}</div>
              ))}
            </div>
          ) : null}
          {failedCount > 0 ? (
            <div className="gov-delplan__warn">
              <div>有 {failedCount} 条删除计划生成失败（未计入可删项），请到单条事件详情确认后再删。</div>
            </div>
          ) : null}
          {skips.length > 0 ? (
            <div className="gov-delplan__warn">
              <div>以下 {skips.length} 条将被跳过：</div>
              {skips.map((it) => (
                <div key={`${it.scope}\u0000${it.id}`}>
                  #{it.shortId ?? ''} {it.title ?? it.id}：{it.reason ?? it.code ?? '不可删除'}
                </div>
              ))}
            </div>
          ) : null}
        </div>
        <div className="gov-modal__foot">
          <span className="gov-hint gov-delplan__sum">
            跳过 {preview.skipped} 条 · 删除 {preview.deletable} 条
          </span>
          <button className="gov-btn gov-btn--sm" disabled={busy} onClick={onCancel}>取消</button>
          <button
            className="gov-btn gov-btn--sm gov-btn--danger"
            disabled={busy || preview.deletable === 0}
            onClick={onConfirm}
          >
            {busy ? '删除中…' : `确认删除 ${preview.deletable} 条`}
          </button>
        </div>
      </div>
    </div>
  );
}
