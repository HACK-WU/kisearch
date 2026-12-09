/**
 * 只读路径树（「新增的文档」/ 任务详情里的「待删除」）。
 *
 * 复用数据源「待删除」卡的目录形态（`ki-tree-dir` / `ki-tree-group` / `ki-tree-doc` + 折叠 + 计数），
 * 去掉勾选；传 `onOpenDoc` 时**点文件名直接打开正文**（不另设按钮）。
 */
import { useState, type ReactNode } from 'react';
import { Icon } from '@/components/icons';
import type { DataSourcePendingTreeNode } from '@/lib/dataSourceDetailModel';

const FOLDER_ICON = (
  <svg
    className="ki-tree-icon"
    viewBox="0 0 16 16"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.3"
    strokeLinecap="round"
    strokeLinejoin="round"
    aria-hidden="true"
  >
    <path d="M1.6 3.7c0-.6.5-1.1 1.1-1.1h2.9l1.6 1.7h5.7c.6 0 1.1.5 1.1 1.1v6.9c0 .6-.5 1.1-1.1 1.1H2.7c-.6 0-1.1-.5-1.1-1.1V3.7z" />
  </svg>
);

/**
 * 勾选键：**带 scope 时**用三段键，避免两个库的同名同组文档互相勾选。
 *
 * 缺省（数据源待删）保持旧的两段键 —— 旧调用方的 `selected` 集合与行为逐字节不变。
 */
export function pathTreeDocKey(item: { scope?: string; group: string; relation: string }): string {
  return item.scope
    ? `${item.scope}\u0000${item.group}\u0000${item.relation}`
    : `${item.group}\u0000${item.relation}`;
}

export function ReadOnlyPathTree({
  nodes,
  label,
  onOpenDoc,
  selectable,
  selected,
  onToggleDoc,
  docHint,
  docBadge,
}: {
  nodes: DataSourcePendingTreeNode[];
  label: string;
  /**
   * 给了就点文件名打开正文（键盘 Enter/Space 同样可用）。
   *
   * 载荷带 `scope`（2026-12-09）：AI 沉淀的候选可能落在 `{原库}-wiki`，
   * 只传 group + relation 会让调用方按事件库去打开同名文档（打开错的或 404）。
   * 单库树（数据源待删）没有 scope，字段缺省即可 —— 旧调用方不受影响。
   */
  onOpenDoc?: (item: { group: string; relation: string; scope?: string }) => void;
  /**
   * REQ-20261204-001 · S-04：勾选模式。给了 `selected` + `onToggleDoc` 才生效。
   *
   * ★ 用参数复用而不是新建组件：本组件与数据源「待删除」卡的目录形态 90% 相同，
   *   另起一个组件意味着两套样式要各自维护，必然漂移（这正是本次需求要消除的问题）。
   */
  selectable?: boolean;
  /** 已勾选的键集合（带 scope 的候选用 {@link pathTreeDocKey}） */
  selected?: Set<string>;
  onToggleDoc?: (item: { group: string; relation: string }) => void;
  /**
   * 行内补充说明（AI 沉淀的「逐篇理由」）。返回 undefined 则不渲染。
   * 只加可选参数：旧调用方（数据源待删 / 任务详情）不传，结构不变。
   */
  docHint?: (item: { scope?: string; group: string; relation: string }) => string | undefined;
  /**
   * 文件名右侧的行内徽标（AI 沉淀「本次改动」的动作：新增 / 更新 / 解绑 / 待删除）。
   * 返回 undefined 则不渲染 —— 与 `docHint` 同一套可选扩展，不改旧调用方结构。
   */
  docBadge?: (item: { scope?: string; group: string; relation: string }) => ReactNode | undefined;
}): JSX.Element {
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  const toggle = (key: string): void => {
    setCollapsed((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };
  const canSelect = selectable === true && Boolean(selected) && Boolean(onToggleDoc);

  const renderNode = (node: DataSourcePendingTreeNode): JSX.Element => {
    if (node.kind === 'file') {
      const clickable = Boolean(onOpenDoc && node.item);
      const open = (): void => {
        if (onOpenDoc && node.item) {
          onOpenDoc({
            group: node.item.group,
            relation: node.item.relation,
            ...(node.item.scope ? { scope: node.item.scope } : {}),
          });
        }
      };
const isChecked = canSelect && node.item
      ? selected!.has(pathTreeDocKey(node.item))
      : false;
    return (
      <div
        key={node.path}
        className={`ki-tree-doc ki-tree-doc--readonly${clickable ? ' ki-tree-doc--clickable' : ''}`}
        role={clickable ? 'button' : undefined}
        tabIndex={clickable ? 0 : undefined}
        title={clickable ? '查看内容' : undefined}
        onClick={clickable ? open : undefined}
        onKeyDown={clickable ? (event) => {
          if (event.key !== 'Enter' && event.key !== ' ') return;
          event.preventDefault();
          open();
        } : undefined}
      >
        {/* 勾选框：阻止冒泡，否则点勾会同时触发「打开正文」 */}
        {canSelect && node.item ? (
          <input
            type="checkbox"
            className="ki-tree-doc__check"
            checked={isChecked}
            aria-label={`选择 ${node.name}`}
            onClick={(event) => event.stopPropagation()}
            onChange={() => onToggleDoc!({ group: node.item!.group, relation: node.item!.relation })}
          />
        ) : null}
        <span className="ki-tree-arrow" aria-hidden="true" />
        <Icon name="file" className="ki-icon ki-icon--sm" />
        <span className="ki-tree-doc__name">{node.name}</span>
        {(() => {
          const badge = docBadge && node.item ? docBadge(node.item) : undefined;
          return badge ?? null;
        })()}
        {(() => {
          const hint = docHint && node.item ? docHint(node.item) : undefined;
          return hint
            ? <span className="ki-tree-doc__hint" title={hint}>{hint}</span>
            : null;
        })()}
        {/* 跨库候选才有来源库标记；单库场景不显示，避免旧页面多出一列噪声 */}
        {node.item?.scope ? (
          <span className="ki-tree-doc__scope" title={`来源库：${node.item.scope}`}>{node.item.scope}</span>
        ) : null}
      </div>
    );
    }
    const open = !collapsed.has(node.path);
    return (
      <div key={node.path}>
        <div
          className={`ki-tree-dir${open ? ' ki-tree-dir--open' : ''}`}
          role="button"
          tabIndex={0}
          aria-expanded={open}
          aria-label={`${node.name}，共 ${node.total} 篇`}
          title={node.path}
          onClick={() => toggle(node.path)}
          onKeyDown={(event) => {
            if (event.target !== event.currentTarget) return;
            if (event.key !== 'Enter' && event.key !== ' ') return;
            event.preventDefault();
            toggle(node.path);
          }}
        >
          <button
            type="button"
            className="ki-tree-arrow"
            tabIndex={-1}
            aria-hidden="true"
            onClick={(event) => { event.stopPropagation(); toggle(node.path); }}
          >{open ? '▾' : '▸'}</button>
          {FOLDER_ICON}
          <span className="ki-tree-dir__label">{node.name}</span>
          <span className="ki-cell-sub">{node.total}</span>
        </div>
        {open ? <div className="ki-tree-group">{node.children.map(renderNode)}</div> : null}
      </div>
    );
  };

  return (
    // role=group：内部是「展开按钮 + 可点行」的混合结构，标成 tree 却放 button 属非法 ARIA
    <div className="ki-ds-tree ki-ds-tree--readonly" role="group" aria-label={label}>
      {nodes.map(renderNode)}
    </div>
  );
}
