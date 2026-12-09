/**
 * DocSearchList —— 文档搜索结果的**公共分区壳**（浏览页 / 事件弹窗共用）。
 *
 * 只负责四件事：
 *  1. 有检索词时按后端 `matchedBy` 拆「名称命中 / Group 路径命中」两个分区并计数；
 *  2. 空查询（弹窗打开列候选）或 `showSections=false` 时平铺；
 *  3. 统一加载 / 失败 / 空态文案（空态文案由宿主传入，避免把“关联文档限同库”写进公共层）；
 *  4. `limit` 总条数上限（分区之间共享，不会出现两个分区各 200 条）。
 *
 * 行由 `renderRow` 决定：浏览页要「页内打开」按钮、事件弹窗要复选框、阅读器要紧凑行，
 * 各宿主保留自己的视觉与交互，但**数据来源、分区口径、空态时序**只有这一份。
 */

import type { ReactNode } from 'react';
import type { DocItem } from '@/api/httpApi';
import { hasSearchTerm } from '@/lib/browseSearchGroups';
import type { DocSearchSections } from '@/lib/docSearch';

export interface DocSearchListProps {
  /** 原始检索词（用于判断是否展示分区标题与空态文案） */
  query: string;
  sections: DocSearchSections;
  isFetching?: boolean;
  /** 输入防抖未到点或首屏请求中：空结果时先显示「搜索中」 */
  pending?: boolean;
  error?: string | null;
  /**
   * 0 结果时的提示。传 `null` = 不渲染（宿主已有自己的空态）；
   * 不传 = 通用文案。
   */
  emptyHint?: ReactNode | null;
  /** 必填：宿主自己的行渲染；调用方负责 key（`docSearchKey(doc)`） */
  renderRow: (doc: DocItem) => ReactNode;
  /** 分区标题（默认「名称命中 / Group 路径命中」） */
  labels?: { name?: string; path?: string };
  /** 总条数上限（两个分区共享） */
  limit?: number;
  /** 是否展示两个分区（默认 true；无检索词时自动平铺） */
  showSections?: boolean;
  className?: string;
  sectionClassName?: string;
  headClassName?: string;
  hintClassName?: string;
}

const DEFAULT_HINT = '没有匹配的文档，换个关键词或只输 Group / 文件名片段试试。';

export function DocSearchList(props: DocSearchListProps): JSX.Element {
  const {
    query,
    sections,
    isFetching = false,
    pending = false,
    error = null,
    emptyHint,
    renderRow,
    labels,
    limit,
    showSections = true,
    className = '',
    sectionClassName = 'doc-search__group',
    headClassName = 'doc-search__group-head',
    hintClassName = 'doc-search__hint',
  } = props;

  const hasQuery = hasSearchTerm(query);
  const total = sections.nameHits.length + sections.pathHits.length;

  if (error) return <div className={hintClassName}>搜索失败：{error}</div>;
  if (pending && total === 0) return <div className={hintClassName}>搜索中…</div>;
  if (total === 0) {
    if (emptyHint === null) return <></>;
    return <div className={hintClassName}>{emptyHint ?? DEFAULT_HINT}</div>;
  }

  const cap = limit && limit > 0 ? limit : Number.POSITIVE_INFINITY;
  const nameHits = sections.nameHits.slice(0, cap);
  const pathHits = sections.pathHits.slice(0, Math.max(0, cap - nameHits.length));

  const countText = (totalN: number, shownN: number): string => {
    if (isFetching) return '搜索中…';
    return totalN > shownN ? `${shownN} / ${totalN} 条` : `${totalN} 条`;
  };
  const sectionHead = (label: string, totalN: number, shownN: number): JSX.Element => (
    <div className={headClassName}>
      {label}
      <span className="ki-card__sub">{countText(totalN, shownN)}</span>
    </div>
  );

  if (!hasQuery || !showSections) {
    return <div className={className}>{[...nameHits, ...pathHits].map(renderRow)}</div>;
  }

  return (
    <div className={className}>
      {nameHits.length > 0 ? (
        <section className={sectionClassName}>
          {sectionHead(labels?.name ?? '名称命中', sections.nameHits.length, nameHits.length)}
          {nameHits.map(renderRow)}
        </section>
      ) : null}
      {pathHits.length > 0 ? (
        <section className={sectionClassName}>
          {sectionHead(labels?.path ?? 'Group 路径命中', sections.pathHits.length, pathHits.length)}
          {pathHits.map(renderRow)}
        </section>
      ) : null}
    </div>
  );
}
