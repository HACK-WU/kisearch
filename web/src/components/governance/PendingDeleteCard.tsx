/**
 * PendingDeleteCard —— AI 沉淀「待确认删除」卡片（REQ-20261208-001 · S-03）
 *
 * ═══ 交互要点（都对应用户拍板过的语义）═══
 * 1. **删除默认要确认**：卡片是唯一的删除入口；AI 只提议，勾选与确认都在这里。
 * 2. **二次确认就地展开**（`ki-ds-confirm`），不用全局弹窗 —— 用户刚看完候选，
 *    再弹一个遮罩层会丢失上下文。
 * 3. **常显「进回收站、7 天内可恢复」**：这是「不物理删除」的唯一用户可见承诺。
 * 4. **数据源文档不可勾选**：`readOnly` 行标注并禁用，避免用户以为能删。
 * 5. **跨库候选显示来源库**：同一 group 在两个库里都存在时，用户要能看出会删哪个库。
 *
 * `DocDispositionDialog` **不单独实现**：设计 S-03 §3.5 明确「卡片内就地展开」，
 * 再抽一个弹窗组件会多一套状态与焦点管理，且与「看完候选就地确认」冲突。
 */
import { useMemo, useState } from 'react';

import { GroupCheckbox } from '@/components/GroupCheckbox';
import { ReadOnlyPathTree } from '@/components/ReadOnlyPathTree';
import {
  buildPendingDeleteTree,
  pendingDeleteKey,
  selectablePendingItems,
  type PendingDeleteItemView,
} from '@/lib/pendingDeleteModel';

/** 二次确认文案（测试锁口径：进回收站 + 可恢复天数） */
export const PENDING_DELETE_CONFIRM_TEXT = '删除后进回收站，7 天内可恢复；不会物理删除。';

export interface PendingDeleteCardProps {
  items: readonly PendingDeleteItemView[];
  /** 计划侧警告（理由无内容证据 / token 抖过等） */
  warnings?: readonly string[];
  /** 计划要求强制确认（确认开关关闭时也可能为 true） */
  confirmRequired?: boolean;
  /** 是否有确认权限（`knowledge.write` 或 `ops.write`） */
  canConfirm: boolean;
  /** 提交中：按钮禁用 + 文案「删除中…」 */
  busy?: boolean;
  /** 失败文案（逐篇失败汇总由调用方拼好） */
  errorText?: string | null;
  onConfirm: (selected: PendingDeleteItemView[]) => void;
  /** 取消整个计划（候选保留，下次仍可确认） */
  onCancelPlan?: () => void;
  /** 载荷带 `scope`（2026-12-09）：跨库候选要按来源库打开，否则会打开事件库里的同名文档 */
  onOpenDoc?: (item: { group: string; relation: string; scope?: string }) => void;
}

export function PendingDeleteCard({
  items,
  warnings = [],
  confirmRequired = false,
  canConfirm,
  busy = false,
  errorText = null,
  onConfirm,
  onCancelPlan,
  onOpenDoc,
}: PendingDeleteCardProps): JSX.Element {
  const selectable = useMemo(() => selectablePendingItems(items), [items]);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [confirming, setConfirming] = useState(false);

  const tree = useMemo(() => buildPendingDeleteTree(items), [items]);
  /** 逐篇理由（含「数据源只读」「wiki 已手改」标记）：树只渲染名字，理由通过 docHint 带下去 */
  const hintByKey = useMemo(() => new Map(items.map((item) => {
    const tags: string[] = [];
    if (item.readOnly) tags.push('数据源');
    if (item.handEdited) tags.push('wiki 已手改');
    return [
      item.scope + '\u0000' + item.group + '\u0000' + item.name,
      tags.length > 0 ? `${tags.join(' · ')} · ${item.reason}` : item.reason,
    ];
  })), [items]);
  const selectedCount = selected.size;
  const total = items.length;

  const toggleDoc = (doc: { group: string; relation: string }): void => {
    const item = selectable.find((s) => s.group === doc.group && s.name === doc.relation);
    if (!item) return;
    const key = pendingDeleteKey(item);
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const toggleAll = (): void => {
    setSelected((prev) => (prev.size >= selectable.length
      ? new Set()
      : new Set(selectable.map((item) => pendingDeleteKey(item)))));
  };

  const pickSelected = (): PendingDeleteItemView[] =>
    selectable.filter((item) => selected.has(pendingDeleteKey(item)));

  if (total === 0) {
    return (
      <div className="ki-sink-pending" aria-label="待确认删除">
        <p className="ki-ds-pending__note">当前没有待删除的文档</p>
      </div>
    );
  }

  return (
    <section className="ki-sink-pending" aria-label="待确认删除">
      <div className="ki-ds-pending__head">
        <span className="ki-sink-pending__title">待确认删除 {total} 篇</span>
        {onCancelPlan ? (
          <button type="button" className="ki-ds-linkbtn" disabled={busy} onClick={onCancelPlan}>
            取消本次计划
          </button>
        ) : null}
      </div>

      {warnings.map((w) => (
        <p className="ki-ds-pending__note" key={w}>⚠ {w}</p>
      ))}
      {confirmRequired ? (
        <p className="ki-ds-pending__note">该计划要求人工确认（如未读正文、理由缺少内容证据或 wiki 已被手改），不会自动执行。</p>
      ) : null}
      {items.some((item) => item.handEdited) ? (
        <p className="ki-ds-pending__note">标注「wiki 已手改」的文档，wiki 源文件与知识库正文不一致，删除前请确认。</p>
      ) : null}
      {items.some((item) => item.readOnly) ? (
        <p className="ki-ds-pending__note">标注「数据源」的文档由外部数据源托管，不可删除，已禁用勾选。</p>
      ) : null}

      <div className="ki-ds-pending__head">
        <label className="ki-ds-pending__all">
          <GroupCheckbox
            checked={selectedCount > 0 && selectedCount >= selectable.length}
            indeterminate={selectedCount > 0 && selectedCount < selectable.length}
            disabled={!canConfirm || selectable.length === 0 || busy}
            onChange={toggleAll}
            label="全选待删除候选"
          />
          全选（{selectable.length}）
        </label>
        {canConfirm ? (
          <button
            type="button"
            className="ki-btn ki-btn--danger ki-btn--small"
            disabled={selectedCount === 0 || busy}
            onClick={() => setConfirming(true)}
          >
            删除所选 {selectedCount} 篇…
          </button>
        ) : (
          <p className="ki-ds-pending__note" style={{ margin: 0 }}>当前账号无权确认删除；请联系管理员。</p>
        )}
      </div>

      <div className="ki-ds-subcard">
        <ReadOnlyPathTree
          nodes={tree}
          label="待删除文档目录"
          selectable={canConfirm}
          selected={selected}
          onToggleDoc={toggleDoc}
          docHint={(doc) => hintByKey.get((doc.scope ?? '') + '\u0000' + doc.group + '\u0000' + doc.relation)}
          {...(onOpenDoc ? { onOpenDoc } : {})}
        />
      </div>

      {confirming ? (
        <div className="ki-ds-confirm" role="alertdialog" aria-label="确认删除">
          <span>
            将删除 {selectedCount} 篇 · {PENDING_DELETE_CONFIRM_TEXT}
          </span>
          <div className="ki-ds-confirm__acts">
            <button type="button" className="ki-btn ki-btn--small" disabled={busy} onClick={() => setConfirming(false)}>
              取消
            </button>
            <button
              type="button"
              className="ki-btn ki-btn--danger ki-btn--small"
              disabled={busy || selectedCount === 0}
              onClick={() => onConfirm(pickSelected())}
            >
              {busy ? '删除中…' : '确认删除'}
            </button>
          </div>
        </div>
      ) : null}

      {errorText ? <p className="ki-ds-pending__note" role="alert">{errorText}</p> : null}
      <p className="ki-ds-pending__note">{PENDING_DELETE_CONFIRM_TEXT}</p>
    </section>
  );
}
