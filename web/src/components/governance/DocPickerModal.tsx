/**
 * 文档选择弹窗（关联文档 / 参考文档共用）
 *
 * 从 `EventsPage.AddRefModal` 抽出后参数化，两种模式只差文案与禁用口径：
 *   · `member`：挂到事件链路上，可见性随阶段变化（改 `lifecycle=event`），**只能选事件所属库**
 *   · `ref`：只建立引用，不改变文档分类与可见性，**可跨库**（带 `sourceScope`）
 *
 * 搜索统一走 `useDocSearchResult` + `DocSearchList`（与知识库浏览页同一数据源、同一匹配口径），
 * 因此视图（多库）下能看到其它成员库的文档；来源库来自 `normalizeDocData` 注入的 `scope`。
 *
 * 三条行为口径（走查踩过的坑，勿回退）：
 *   1. **空查询也发一次请求**：打开弹窗就列出可加入的前 N 篇，否则一片空白且无提示；
 *   2. **换一批结果 scrollTop 归零**：否则上一批的滚动位置会把首行裁半截；
 *   3. **已关联 / 已加入 / 已属其它未收口事件 / 跨库关联的候选禁用并标注**：后端仍兜底拒绝。
 */

import { useEffect, useMemo, useRef, useState } from 'react';
import { useDocSearchResult, docSearchKey } from '@/lib/docSearch';
import { DocSearchList } from '@/components/DocSearchList';
import { DocVisibilityChoice } from './DocVisibilityChoice';
import type { DocVisibilityChoiceDto, VisibilityDto } from '../../api/governanceContract';
import type { DocItem } from '@/api/httpApi';
import type { Visibility } from '../../api/governanceApi';
import { docDisplayPath } from '@/lib/browseSearchGroups';
import { highlightMatch } from '@/lib/searchText';

const VIS_TEXT: Record<Visibility, string> = {
  full: '语义+全文',
  'fts-only': '仅全文',
  hidden: '不可检索',
};

export type DocPickerMode = 'member' | 'ref';

export interface DocPickerRef {
  /** 文档实际所在库；缺省 = 事件所在库（member / 老数据） */
  scope?: string;
  /** 参考文档接口的字段名（与 scope 二选一，兼容 RefItem 原样传入） */
  sourceScope?: string;
  group: string;
  name: string;
}

export function DocPickerModal(args: {
  /** 事件所属库：member 的加入目标 + 默认搜索库；ref 的加入目标 */
  scope: string;
  /**
   * 参考文档的搜索范围（通常是顶部 scope：库或视图）。
   * member 模式忽略此参数（关联文档必须同库）。
   */
  searchScope?: string;
  mode: DocPickerMode;
  /** 该事件已有的（member → 关联文档；ref → 参考文档）；新建事件时传已选清单 */
  existing: DocPickerRef[];
  /** 已有事件时传：后端排除「已关联 + 已加入」 */
  eventId?: string;
  /** 另一侧已选的文档（前端剪枝：同一篇不能既是关联又是参考） */
  alsoPicked?: DocPickerRef[];
  /** 当前阶段的档位（`member` 模式必传） */
  stageVisibility?: VisibilityDto;
  /** 当前阶段名（可选，只用于预览文案） */
  stageName?: string;
  busy?: boolean;
  onClose: () => void;
  /**
   * @param visibility 三选一的选择。`ref` 模式恒为 `'stage'`（引用不改变被引文档可见性，Q3）
   */
  onAdd: (docs: DocPickerRef[], visibility: DocVisibilityChoiceDto) => void;
}): JSX.Element {
  const [q, setQ] = useState('');
  const [choice, setChoice] = useState<DocVisibilityChoiceDto>('stage');
  const [picked, setPicked] = useState<string[]>([]);
  const listRef = useRef<HTMLDivElement | null>(null);

  const isMember = args.mode === 'member';
  const searchScope = isMember ? args.scope : (args.searchScope ?? args.scope);
  const title = isMember ? '添加关联文档' : '添加参考文档';
  const subtitle = isMember
    ? '按文档名或 Group 路径搜索事件所属库；关联文档不能跨库'
    : '按文档名或 Group 路径搜索知识库；跨库文档会记下来源库';

  /**
   * 统一搜索：数据源与浏览页相同（`/api/doc/list?q=`），视图会自动展开成员库；
   * `withVisibility` 让每行能标「不可检索 / 已属 #N」，与旧弹窗的治理元数据对齐。
   */
  const search = useDocSearchResult(searchScope, q, {
    enabled: true,
    limit: 50,
    withVisibility: true,
    debounceMs: q.trim() ? 250 : 0,
  });
  /** 跨库 / 跨字段取来源库：RefItem 用 sourceScope，命中条目用 normalizeDocData 注入的 scope */
  const scopeOf = (doc: DocPickerRef): string => doc.scope ?? doc.sourceScope ?? args.scope;
  const keyOf = (doc: {
    scope?: string;
    rawGroup?: string;
    group?: string;
    name: string;
  }): string => docSearchKey({
    scope: doc.scope ?? searchScope,
    rawGroup: doc.rawGroup,
    group: doc.group,
    name: doc.name,
  });

  /**
   * 已关联 / 已加入 / 已属其它事件的文档**不进候选列表**（与旧服务端排除口径一致）。
   * 只靠禁用态会让"打开弹窗列表"被已占用行占满，用户看不到真正可加的文档。
   */
  const takenKeys = useMemo(
    () => new Set([
      ...args.existing.map((d) => docSearchKey({ scope: scopeOf(d), group: d.group, name: d.name })),
      ...(args.alsoPicked ?? []).map((d) => docSearchKey({ scope: scopeOf(d), group: d.group, name: d.name })),
    ]),
    [args.existing, args.alsoPicked, args.scope],
  );
  const visibleSections = useMemo(() => ({
    nameHits: search.sections.nameHits.filter((d) => !takenKeys.has(keyOf(d))),
    pathHits: search.sections.pathHits.filter((d) => !takenKeys.has(keyOf(d))),
  }), [search.sections, takenKeys]);

  /**
   * 列表展示上限（与 `DocSearchList limit` 同一口径：名称分区优先，路径分区拿剩余额度）。
   * `picked` 必须按**展示出来的**行剪枝，否则视图下命中 600 条时，用户选中的第 51 条
   * 会被 `search.sections` 保留、却不渲染 —— 底部按钮说「加入 1 篇」而列表里找不到。
   */
  const DISPLAY_LIMIT = 50;
  const visibleDocs = useMemo(() => {
    const nameHits = visibleSections.nameHits.slice(0, DISPLAY_LIMIT);
    return [
      ...nameHits,
      ...visibleSections.pathHits.slice(0, Math.max(0, DISPLAY_LIMIT - nameHits.length)),
    ];
  }, [visibleSections]);

  useEffect(() => {
    listRef.current?.scrollTo({ top: 0 });
  }, [visibleDocs]);

  // 结果换了一批就剪掉「看不见的选中」，避免按钮说「加入 1 篇」却在列表里找不到
  useEffect(() => {
    setPicked((prev) => {
      const visible = new Set(visibleDocs.map(keyOf));
      const next = prev.filter((k) => visible.has(k));
      return next.length === prev.length ? prev : next;
    });
  }, [visibleDocs]);

  const toggle = (key: string): void => setPicked((prev) => (
    prev.includes(key) ? prev.filter((k) => k !== key) : [...prev, key]
  ));
  const pickedDocs: DocPickerRef[] = visibleDocs
    .filter((h) => picked.includes(keyOf(h)))
    .map((h) => ({
      scope: h.scope ?? searchScope,
      group: h.rawGroup ?? h.group,
      name: h.name,
    }));

  const renderRow = (doc: DocItem): JSX.Element => {
    const key = keyOf(doc);
    const already = takenKeys.has(key);
    const boundElsewhere = doc.event !== undefined && doc.event.id !== args.eventId;
    /** 关联文档必须落在事件库：视图下其它成员库的命中可见但不可选 */
    const crossLibrary = isMember && doc.scope !== undefined && doc.scope !== args.scope;
    const disabled = already || boundElsewhere || crossLibrary;
    const visibility = doc.visibility;
    return (
      <label key={key} className="gov-cand" data-added={disabled ? '' : undefined}>
        <input
          type="checkbox"
          disabled={disabled}
          checked={already || picked.includes(key)}
          onChange={() => toggle(key)}
        />
        <span>
          <span className="gov-cand__name">{highlightMatch(doc.name, q)}</span>
          <span className="gov-cand__meta">
            {doc.scope ? `${doc.scope} · ` : ''}
            {docDisplayPath({ group: doc.rawGroup ?? doc.group, ...(doc.path ? { path: doc.path } : {}), ...(doc.logicalPath ? { logicalPath: doc.logicalPath } : {}) })}
            {visibility ? ` · ${VIS_TEXT[visibility]}` : ''}
            {already ? (isMember ? ' · 已关联' : ' · 已加入') : ''}
            {!already && boundElsewhere && doc.event ? ` · 已属 #${doc.event.shortId}「${doc.event.title}」` : ''}
            {!already && !boundElsewhere && crossLibrary ? ' · 关联文档只能在事件所属库选择' : ''}
          </span>
        </span>
      </label>
    );
  };

  const emptyHint = q.trim()
    ? (isMember
      ? `事件所属库「${args.scope}」里没有可加入的文档（已排除已关联的文档）。关联文档只能选事件所属库；跨库请改用「添加参考文档」。`
      : `「${searchScope}」里没有可加入的文档（已排除已关联 / 已加入的文档）。参考文档支持跨库；若仍没有，确认文档名 / Group 路径。`)
    : `scope「${searchScope}」里没有可加入的文档：可能库里没有文档，或都已在当前事件里；可输入关键词继续查找。`;

  return (
    <div className="gov-modal-mask" onClick={(e) => { if (e.target === e.currentTarget) args.onClose(); }}>
      <div className="gov-modal">
        <div className="gov-modal__head gov-modal__head--stack">
          <div>{title}</div>
          <div className="gov-hint">{subtitle}</div>
        </div>
        <div className="gov-modal__body">
          <input
            className="gov-input"
            type="search"
            autoFocus
            placeholder="搜索文档名 / Group 路径…"
            value={q}
            onChange={(e) => setQ(e.target.value)}
          />
          <div className="gov-cand-list gov-cand-list--doc-picker" ref={listRef}>
            <DocSearchList
              query={q}
              sections={visibleSections}
              isFetching={search.isFetching}
              pending={search.pending}
              error={search.error instanceof Error ? search.error.message : search.error ? String(search.error) : null}
              emptyHint={emptyHint}
              renderRow={renderRow}
              limit={DISPLAY_LIMIT}
              labels={{ name: '名称命中', path: 'Group 路径命中' }}
            />
          </div>
          {/*
           * 可见性三选一（REQ-20261207-001）：
           *   · member → 可选三种（跟随阶段 / 可检索 / 不可检索）
           *   · ref    → 禁用态 + 说明（Q3：引用不改变被引文档可见性）
           * 只画一次（不随候选列表滚动），避免多选时每行各一套造成误以为是逐篇设置。
           */}
          {isMember ? (
            <DocVisibilityChoice
              value={choice}
              onChange={setChoice}
              stageVisibility={args.stageVisibility}
              {...(args.stageName ? { stageName: args.stageName } : {})}
            />
          ) : (
            <DocVisibilityChoice
              value="stage"
              onChange={() => { /* 禁用态不会触发 */ }}
              disabled
              disabledHint="「＋添加」引用的是库里已有文档，引用不会改变它的可见性。如需指定，请改用「上传文件」入口上传这篇文档。"
            />
          )}
          <span className="gov-hint">
            {isMember
              ? '加入后文档分类变为「事件」；移除即解绑（文档回到长期保留，不会被删除）。'
              : '只建立引用，不修改文档本身的分类与可见性；跨库引用会记下来源库。'}
          </span>
        </div>
        <div className="gov-modal__foot">
          <button className="gov-btn gov-btn--sm" onClick={args.onClose}>取消</button>
          <button
            className="gov-btn gov-btn--sm gov-btn--primary"
            disabled={args.busy || pickedDocs.length === 0}
            onClick={() => {
              args.onClose();
              /* ref 模式恒传 stage：服务端本就只接受 stage，这里显式传值避免调用方各自猜 */
              args.onAdd(pickedDocs, isMember ? choice : 'stage');
            }}
          >
            {pickedDocs.length === 0 ? '未选择' : `加入所选 ${pickedDocs.length} 篇`}
          </button>
        </div>
      </div>
    </div>
  );
}
