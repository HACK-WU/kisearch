/**
 * GroupTreePanel.tsx —— 自包含的知识目录树面板。
 * 供搜索页等场景的全屏导航复用：自行拉取 scope 文档、本地管理展开态，
 * 点击文档叶子回调 onOpenDoc；样式复用浏览页树的全部类名（对齐 demo .tree-panel）。
 */

import { Fragment, useEffect, useMemo, useRef, useState, type MutableRefObject } from 'react';
import type { DocItem } from '@/api/httpApi';
import { useDocList, useGroupDocs } from '@/lib/hooks';
import { normalizeDocData } from '@/lib/viewBuckets';
import { revealTreeRow } from '@/lib/treeReveal';
import {
  ROOT_GROUP_KEY,
  buildGroupTree,
  countDocs,
  findGroupNode,
  groupPathSegment,
  revealGroupPath,
  toggleNodeOpen,
  withAllOpen,
  withDefaultOpen,
  type GroupTreeNode,
} from '@/lib/groupTree';
import { Icon } from './icons';
import { HoverTip } from './HoverTip';
import {
  heatAriaSuffix,
  groupHeatIconClass,
  docHeatIconClass,
  heatTitle,
  showDocHeat,
  showGroupHeat,
  filterDocsByHeat,
  filterTreeByHeat,
  type HeatScope,
} from '@/lib/heatDisplay';
import { HeatLegend } from './HeatLegend';
import type { HeatLevel } from '@/api/httpApi';
import type { HeatFilter } from '@/lib/browseFilters';

/** 树内所有 Group 是否都已展开（决定折叠按钮当前动作与图标，demo 为单按钮切换） */
function isAllOpen(nodes: GroupTreeNode[]): boolean {
  return nodes.every((node) => node.open && isAllOpen(node.children));
}

/** 文件夹图标（带冷热类名）；新兴热额外在右上角画一个圆点（颜色不是唯一区分手段） */
function FolderIcon({ heat, scope }: { heat?: HeatLevel; scope: HeatScope }): JSX.Element {
  const marked = showGroupHeat(scope) && heat && heat !== 'unused';
  return (
    <span className={`ki-tree-folder${marked ? ` ki-tree-folder--${heat}` : ''}`}>
      <svg
        className={groupHeatIconClass(heat, scope)}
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
      {showGroupHeat(scope) && heat === 'emerging' && <span className="ki-tree-folder__dot" aria-hidden="true" />}
    </span>
  );
}

export interface DirectoryScrollPosition {
  scope: string;
  group: string;
  left: number;
}

export interface GroupTreePanelProps {
  scope: string;
  /** 当前阅读的 Group（行高亮） */
  activeGroup?: string;
  /** 当前阅读的文档名（叶子高亮） */
  activeDocName?: string;
  /** Reader remounts when its document changes; keep horizontal context for same-group navigation. */
  scrollPositionRef?: MutableRefObject<DirectoryScrollPosition | null>;
  /**
   * 点击文档叶子。
   *
   * 视图模式（多库）下必须一并交出 `scope`（成员库）与 `rawGroup`（真实 group）：
   * 树里的 `group` 带「库名/」前缀只供展示，拿去读正文会报「未匹配到有效路径」。
   * 单库模式下这两个字段为 `undefined`，消费方回退到自身 scope / group 即可。
   */
  onOpenDoc: (doc: { group: string; name: string; path?: string; scope?: string; rawGroup?: string }) => void;
}

export function GroupTreePanel({
  scope,
  activeGroup,
  activeDocName,
  scrollPositionRef,
  onOpenDoc,
}: GroupTreePanelProps): JSX.Element {
  const { data: rawDocList, isLoading } = useDocList(scope);
  /**
   * 视图模式下 `/api/doc/list` 返回的是 buckets，`docs`/`groups` 都在桶里。
   * 不归一的话全屏阅读器的导航树是**空的**（不报错，只是没内容）。
   * 单库模式原样返回。
   */
  /**
   * ⚠️ 必须 `useMemo`（2026-11-20 修复「目录点不开」）。
   *
   * 视图 scope（多库）下 `normalizeDocData` 每次调用都新建对象；若在渲染期裸调，
   * `data.groups` 每次渲染都是**新引用** ⇒ 下方同步 effect 的 `groupsChanged` 恒为 true
   * ⇒ 每次重渲染都把树重置成 `withDefaultOpen`（根开、子目录关）⇒ **用户点目录一律无效**
   * （点开即被弹回，表现为「目录点不开」）。单库模式因归一直接返回原引用而不受影响，
   * 所以问题只在视图 scope 下暴露。
   */
  const data = useMemo(() => normalizeDocData(rawDocList), [rawDocList]);
  const activeGroupDocs = useGroupDocs(scope, activeGroup || null);
  const docs = data?.docs ?? [];
  /** 展开态保存在本地树：首次由 groups 构建，之后文档刷新不重置用户的展开选择 */
  const [userTree, setUserTree] = useState<GroupTreeNode[] | null>(null);
  const [heatScope, setHeatScope] = useState<HeatScope>('group');
  /** 目录冷热过滤（只过滤目录展示，与全局筛选/搜索无关；undefined = 全部） */
  const [dirHeat, setDirHeat] = useState<HeatFilter | undefined>(undefined);
  const treeScope = useRef(scope);
  const treeGroups = useRef(data?.groups);
  const bodyRef = useRef<HTMLDivElement>(null);
  const revealedTarget = useRef('');
  const startingScrollPosition = useRef(scrollPositionRef?.current);

  useEffect(() => {
    const scopeChanged = treeScope.current !== scope;
    const groupsChanged = treeGroups.current !== data?.groups;
    treeScope.current = scope;
    treeGroups.current = data?.groups;
    if (scopeChanged) {
      setHeatScope('group');
      setDirHeat(undefined);
    }
    setUserTree((previous) => {
      const base = scopeChanged || groupsChanged || !previous
        ? withDefaultOpen(buildGroupTree(data?.groups ?? [])) : previous;
      if (!activeGroup) return base;
      const revealed = revealGroupPath(base, activeGroup);
      const target = findGroupNode(revealed, activeGroup);
      return activeDocName && target && !target.open
        ? toggleNodeOpen(revealed, activeGroup) : revealed;
    });
    revealedTarget.current = '';
  }, [scope, activeGroup, activeDocName, data?.groups]);

  const tree = useMemo(() => {
    if (userTree) return userTree;
    return withDefaultOpen(buildGroupTree(data?.groups ?? []));
  }, [userTree, data]);

  /** 按分组级冷热过滤目录树（范围含分组时生效） */
  const visibleTree = useMemo(
    () => (showGroupHeat(heatScope) && dirHeat ? filterTreeByHeat(tree, dirHeat) : tree),
    [tree, heatScope, dirHeat],
  );

  const docsByGroup = useMemo(() => {
    const map = new Map<string, DocItem[]>();
    for (const doc of docs) {
      const list = map.get(doc.group) ?? [];
      list.push(doc);
      map.set(doc.group, list);
    }
    if (activeGroup && activeGroupDocs.data?.scope === scope) {
      map.set(activeGroup, activeGroupDocs.data.docs);
    }
    // The reader supplies the current document's identity. Keep its navigation leaf
    // even when the list API caps the group; this does not change counts or stored data.
    const current = activeGroup && activeDocName ? { group: activeGroup, name: activeDocName } : undefined;
    if (current) {
      const groupDocs = map.get(current.group) ?? [];
      if (!groupDocs.some((doc) => doc.name === current.name)) map.set(current.group, [...groupDocs, current]);
    }
    return map;
  }, [docs, scope, activeGroup, activeDocName, activeGroupDocs.data]);

  useEffect(() => {
    // Wait until the group settles: its documents can move the fallback leaf down.
    if (!activeGroup || activeGroupDocs.isFetching) return;
    const key = JSON.stringify([scope, activeGroup, activeDocName]);
    if (revealedTarget.current === key) return;
    const frame = requestAnimationFrame(() => {
      const container = bodyRef.current;
      if (!container) return;
      const rows = Array.from(container.querySelectorAll<HTMLElement>('[data-ki-group]'));
      const row = rows.find((item) => item.dataset.kiGroup === activeGroup
        && (activeDocName ? item.dataset.kiDocument === activeDocName : !item.dataset.kiDocument));
      if (!row) return;
      const saved = startingScrollPosition.current;
      const preserveHorizontal = saved?.scope === scope && saved.group === activeGroup;
      if (preserveHorizontal) container.scrollLeft = saved.left;
      revealTreeRow(container, row, preserveHorizontal);
      if (scrollPositionRef) scrollPositionRef.current = { scope, group: activeGroup, left: container.scrollLeft };
      revealedTarget.current = key;
    });
    return () => cancelAnimationFrame(frame);
  }, [scope, activeGroup, activeDocName, activeGroupDocs.isFetching, tree, docsByGroup, scrollPositionRef]);

  const toggleOpen = (path: string): void => setUserTree(toggleNodeOpen(tree, path));
  const allExpanded = tree.length > 0 && isAllOpen(tree);
  /** 根散文件不是目录：裸挂在树顶（与浏览页口径一致，见 lib/groupTree.ROOT_GROUP_KEY） */
  const rootDocsRaw = docsByGroup.get(ROOT_GROUP_KEY) ?? [];
  const rootDocs = showDocHeat(heatScope) && dirHeat ? filterDocsByHeat(rootDocsRaw, dirHeat) : rootDocsRaw;
  const totalDocs = tree.reduce((sum, node) => sum + countDocs(node), 0) + rootDocsRaw.length;

  /** hideSelf=true 时跳过本行、只渲染其内容（展平单根目录用） */
  const renderNode = (node: GroupTreeNode, hideSelf = false): JSX.Element => {
    const nodeDocsRaw = node.open ? (docsByGroup.get(node.path) ?? []) : [];
    const nodeDocs = showDocHeat(heatScope) && dirHeat ? filterDocsByHeat(nodeDocsRaw, dirHeat) : nodeDocsRaw;
    const isActive = node.path === activeGroup;
    const total = countDocs(node);
    const heatText = showGroupHeat(heatScope) ? heatTitle(node.heat) : '';
    const dirRow = (
        <div
          className={`ki-tree-dir${node.open ? ' ki-tree-dir--open' : ''}${isActive ? ' ki-tree-dir--active' : ''}`}
          role="treeitem"
          data-ki-group={node.path}
          tabIndex={0}
          aria-expanded={node.open}
          aria-label={`${node.name}，共 ${total} 篇${showGroupHeat(heatScope) ? heatAriaSuffix(node.heat) : ''}`}
          onClick={() => toggleOpen(node.path)}
          onKeyDown={(e) => {
            if (e.target !== e.currentTarget) return;
            if (e.key !== 'Enter' && e.key !== ' ') return;
            e.preventDefault();
            toggleOpen(node.path);
          }}
        >
          <button
            className="ki-tree-arrow"
            type="button"
            tabIndex={-1}
            aria-hidden="true"
            onClick={(e) => { e.stopPropagation(); toggleOpen(node.path); }}
          >
            {node.open ? '▾' : '▸'}
          </button>
          <FolderIcon heat={node.heat} scope={heatScope} />
          <span className="ki-tree-dir__label">{node.name}</span>
          <span className="ki-cell-sub">{total}</span>
        </div>
    );
    return (
      <Fragment key={node.path}>
        {!hideSelf && (heatText
          ? <HoverTip title={heatText} detail={`本组共 ${total} 篇`}>{dirRow}</HoverTip>
          : <HoverTip title={`本组共 ${total} 篇`}>{dirRow}</HoverTip>)}
        {node.open && (node.children.length > 0 || nodeDocs.length > 0) && (
          <div className="ki-tree-group">
            {nodeDocs.map((doc) => {
              const heatText = showDocHeat(heatScope) ? heatTitle(doc.heat) : '';
              const pathLabel = doc.path ?? [groupPathSegment(doc.group), doc.name].filter(Boolean).join(' / ');
              const btn = (
                <button
                  key={`${doc.group}\u0000${doc.name}`}
                  type="button"
                  className={`ki-tree-doc${activeGroup === doc.group && activeDocName === doc.name ? ' ki-tree-doc--active' : ''}`}
                  data-ki-group={doc.group}
                  data-ki-document={doc.name}
                  aria-label={`${doc.name}${showDocHeat(heatScope) ? heatAriaSuffix(doc.heat) : ''}`}
                  title={heatText ? undefined : pathLabel}
                  onClick={() => onOpenDoc({ group: doc.group, name: doc.name, path: doc.path, scope: doc.scope, rawGroup: doc.rawGroup })}
                >
                  {showDocHeat(heatScope) && doc.heat === 'emerging' && (
                    <span className="ki-doc-heat-dot ki-heat-emerging" aria-hidden="true" />
                  )}
                  <Icon name="file" className={docHeatIconClass(doc.heat, heatScope)} />
                  <span className="ki-tree-doc__name">{doc.name}</span>
                </button>
              );
              return heatText
                ? <HoverTip key={`ht:${doc.group}\u0000${doc.name}`} title={heatText} detail={pathLabel}>{btn}</HoverTip>
                : btn;
            })}
            {node.children.map((child) => renderNode(child))}
          </div>
        )}
      </Fragment>
    );
  };

  return (
    <div className="ki-reader-nav ki-reader-nav--group">
      <div className="ki-reader-nav__head">
        <div>
          <div className="ki-card__title">知识目录</div>
          <div className="ki-card__sub" role="status" aria-live="polite">
            {isLoading ? '加载中…' : `${totalDocs} 篇`}
          </div>
        </div>
        <div className="ki-reader-nav__actions">
          <button
            className="ki-icon-button ki-icon-button--sm"
            data-action={allExpanded ? 'collapse' : 'expand'}
            onClick={() => setUserTree(withAllOpen(tree, !allExpanded))}
            title={allExpanded ? '折叠全部目录' : '展开全部目录'}
            aria-label={allExpanded ? '折叠全部目录' : '展开全部目录'}
            type="button"
          >
            <Icon name={allExpanded ? 'collapse' : 'expand'} />
          </button>
        </div>
      </div>
      <div
        ref={bodyRef}
        className="ki-reader-nav__body ki-reader-nav__body--tree"
        style={{ padding: 12 }}
        onScroll={(event) => {
          if (scrollPositionRef && activeGroup) {
            scrollPositionRef.current = { scope, group: activeGroup, left: event.currentTarget.scrollLeft };
          }
        }}
      >
        {/* 根散文件裸挂在树顶：它们没有目录层级，不该占一层壳 */}
        {rootDocs.map((doc) => {
          const heatText = showDocHeat(heatScope) ? heatTitle(doc.heat) : '';
          const pathLabel = doc.path ?? doc.name;
          const btn = (
            <button
              key={`${doc.group}\u0000${doc.name}`}
              type="button"
              className={`ki-tree-doc${activeGroup === doc.group && activeDocName === doc.name ? ' ki-tree-doc--active' : ''}`}
              data-ki-group={doc.group}
              data-ki-document={doc.name}
              aria-label={`${doc.name}${showDocHeat(heatScope) ? heatAriaSuffix(doc.heat) : ''}`}
              title={heatText ? undefined : pathLabel}
              onClick={() => onOpenDoc({ group: doc.group, name: doc.name, path: doc.path, scope: doc.scope, rawGroup: doc.rawGroup })}
            >
              {showDocHeat(heatScope) && doc.heat === 'emerging' && (
                <span className="ki-doc-heat-dot ki-heat-emerging" aria-hidden="true" />
              )}
              <Icon name="file" className={docHeatIconClass(doc.heat, heatScope)} />
              <span className="ki-tree-doc__name">{doc.name}</span>
            </button>
          );
          return heatText
            ? <HoverTip key={`ht:${doc.group}\u0000${doc.name}`} title={heatText} detail={pathLabel}>{btn}</HoverTip>
            : btn;
        })}
        {/* 单根目录（如 consul）展平：scope 已确定，根行只是冗余壳（用户要求） */}
        {visibleTree.length === 0 && rootDocs.length === 0 && dirHeat ? (
          <div className="ki-empty" style={{ padding: 16 }}>
            <div>
              <h3>当前没有该档位的目录</h3>
              <p>点击底部「默认」可清除冷热过滤。</p>
            </div>
          </div>
        ) : visibleTree.length === 1
          ? renderNode({ ...visibleTree[0], open: true }, true)
          : visibleTree.map((node) => renderNode(node))}
      </div>
      <HeatLegend
        activeHeat={dirHeat}
        onChangeHeat={setDirHeat}
        scope={heatScope}
        onScopeChange={setHeatScope}
      />
    </div>
  );
}
