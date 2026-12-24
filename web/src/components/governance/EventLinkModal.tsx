/**
 * 阅读器「关联事件」弹窗（REQ-20261224-001）
 *
 * 分层（按「公共组件抽取与复用判据」呈现与判定分开）：
 * - `EventLinkDialogView`：纯呈现组件，不碰 API / hook / 副作用，返回普通 JSX（便于 SSR 直测）；
 * - `EventLinkModal`：容器，持有搜索词、已选事件快照、关联方式状态与只读查询，通过 `createPortal` 挂到 body；
 * - 可选矩阵与回执文案全部来自纯函数 `@/lib/eventLinkRules`。
 *
 * 提交时序：确认按钮的同步处理器里先 `onClose()`（卸载弹窗与确认按钮，杜绝同次双击），再 `onSubmit` 发起异步绑定，
 * 结果由父组件推 `toast`（此时 z-index 1200 的遮罩已卸载，900 层级的 Toast 可见）。
 */
import { useEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import '@/styles/governance.css';
import { useEventOptions } from '@/lib/useEventOptions';
import { useDebouncedValue } from '@/lib/docSearch';
import { useIsViewName, useScopeList, useScopeReadonly, useViewMemberReadonly } from '@/lib/hooks';
import {
  getLinkModeMatrix,
  type BoundEventSummary,
  type LinkMode,
  type LinkModeMatrix,
} from '@/lib/eventLinkRules';

export interface EventLinkSubmitPayload {
  mode: LinkMode;
  eventScope: string;
  eventId: string;
  eventShortId: number;
  eventTitle: string;
  docScope: string;
  group: string;
  name: string;
}

export interface EventLinkViewOption {
  /** 跨库唯一键：`${eventScope}::${event.id}`（shortId 是库内编号，跨库会撞号） */
  key: string;
  id: string;
  shortId: number;
  title: string;
  stage: string;
  closed: boolean;
}

export interface EventLinkViewGroup {
  scope: string;
  error?: string;
  options: EventLinkViewOption[];
}

export interface SelectedLinkEvent {
  scope: string;
  id: string;
  shortId: number;
  title: string;
  closed: boolean;
}

export interface EventLinkDialogViewProps {
  group: string;
  docName: string;
  docScope: string;
  currentEvent: BoundEventSummary | null;
  keyword: string;
  includeClosed: boolean;
  isFetching: boolean;
  pending: boolean;
  listEnabled: boolean;
  queryError: string | null;
  groups: EventLinkViewGroup[];
  selected: SelectedLinkEvent | null;
  mode: LinkMode;
  matrix: LinkModeMatrix;
  canSubmit: boolean;
  listRef?: RefObject<HTMLDivElement>;
  onKeywordChange: (value: string) => void;
  onIncludeClosedChange: (checked: boolean) => void;
  onSelect: (option: EventLinkViewOption, scope: string) => void;
  onClearSelected: () => void;
  onModeChange: (mode: LinkMode) => void;
  onClose: () => void;
  onConfirm: () => void;
}

export function EventLinkDialogView(props: EventLinkDialogViewProps): JSX.Element {
  const groupLabel = props.group === '__root__' ? '根目录' : props.group;
  const hasAnyRow = props.groups.some((g) => g.options.length > 0);
  const groupErrors = props.groups.filter((g) => g.error).map((g) => `${g.scope}：${g.error}`);
  const selectedKey = props.selected ? `${props.selected.scope}::${props.selected.id}` : null;

  return (
    <div
      className="gov-modal-mask"
      onMouseDown={(event) => { if (event.target === event.currentTarget) props.onClose(); }}
    >
      <section
        className="gov-modal event-link-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="event-link-modal-title"
      >
        <header className="gov-modal__head gov-modal__head--stack">
          <div id="event-link-modal-title">关联事件</div>
          <div className="gov-hint">将当前文档挂到事件上：先选择事件，再选择参考文档或关联文档</div>
        </header>

        <div className="gov-modal__body">
          <div className="gov-hint">
            当前文档：{groupLabel} / {props.docName}（来源库：{props.docScope}）
          </div>
          {props.currentEvent ? (
            <div className="gov-hint event-link-current-bar" role="note">
              当前已关联到事件 #{props.currentEvent.shortId}「{props.currentEvent.title}」
            </div>
          ) : null}

          <div className="event-link-search-row">
            <input
              className="gov-input"
              type="search"
              autoFocus
              aria-label="搜索事件标题或编号"
              placeholder="搜索事件标题或 #编号…"
              value={props.keyword}
              onChange={(event) => props.onKeywordChange(event.target.value)}
            />
            <label className="event-link-closed-toggle">
              <input
                type="checkbox"
                checked={props.includeClosed}
                onChange={(event) => props.onIncludeClosedChange(event.target.checked)}
              />
              含已收口（不可选）
            </label>
          </div>

          <div className="gov-cand-list gov-cand-list--event-link" ref={props.listRef}>
            {props.queryError ? (
              <div className="event-link-empty" role="alert">事件列表加载失败：{props.queryError}</div>
            ) : !props.listEnabled ? (
              <div className="event-link-empty" role="status">正在确认事件所属范围（视图成员库加载中或文档库未就绪）…</div>
            ) : props.pending ? (
              <div className="event-link-empty" role="status">正在加载事件列表…</div>
            ) : hasAnyRow ? (
              <>
                {props.isFetching ? <div className="gov-hint">正在更新候选…</div> : null}
                {props.groups.map((g) => (
                  <div key={g.scope}>
                    <div className="event-link-scope-head">事件所属库：{g.scope}</div>
                    {g.error ? (
                      <div className="event-link-group-error" role="note">该库事件加载失败：{g.error}（不影响其它库选择）</div>
                    ) : null}
                    {g.options.map((opt) => (
                      <label
                        key={opt.key}
                        className="gov-cand"
                        data-added={opt.closed ? '' : undefined}
                      >
                        <input
                          type="radio"
                          name="event-link-event"
                          disabled={opt.closed}
                          checked={selectedKey === opt.key}
                          onChange={() => props.onSelect(opt, g.scope)}
                        />
                        <span>
                          <span className="gov-cand__name">#{opt.shortId} {opt.title}</span>
                          <span className="gov-cand__meta">
                            {g.scope} · {opt.stage || '未设阶段'}{opt.closed ? ' · 已收口（不可选）' : ''}
                          </span>
                        </span>
                      </label>
                    ))}
                  </div>
                ))}
              </>
            ) : groupErrors.length > 0 ? (
              <div className="event-link-empty" role="alert">事件列表加载失败：{groupErrors.join('；')}</div>
            ) : (
              <div className="event-link-empty">
                {props.includeClosed
                  ? '当前范围内没有匹配的事件，可换个关键字重试。'
                  : '当前范围内没有可关联的未收口事件；可输入关键字查找，或勾选「含已收口」查看（已收口不可选）。'}
              </div>
            )}
          </div>

          <div className="event-link-selected-bar">
            <span>
              已选事件：{props.selected
                ? `#${props.selected.shortId} ${props.selected.title}（库：${props.selected.scope}）`
                : '未选择'}
            </span>
            <button
              type="button"
              className="gov-btn gov-btn--sm"
              disabled={!props.selected}
              onClick={props.onClearSelected}
            >清除</button>
          </div>

          <div className="event-link-mode-box" role="radiogroup" aria-label="关联方式">
            <div className={`event-link-mode-option${props.selected && !props.matrix.ref.enabled ? ' event-link-mode-option--disabled' : ''}`}>
              <label>
                <input
                  type="radio"
                  name="event-link-mode"
                  checked={props.mode === 'ref'}
                  disabled={Boolean(props.selected) && !props.matrix.ref.enabled}
                  onChange={() => props.onModeChange('ref')}
                />
                <span>参考文档</span>
              </label>
              <div className="gov-hint">只建立引用，不改文档分类与可见性、支持跨库；在事件详情的参考文档可见，不计入浏览页按事件筛选。</div>
              {props.selected && props.matrix.ref.reason ? (
                <div className="gov-hint event-link-reason">{props.matrix.ref.reason}</div>
              ) : null}
            </div>

            <div className={`event-link-mode-option${props.selected && !props.matrix.member.enabled ? ' event-link-mode-option--disabled' : ''}`}>
              <label>
                <input
                  type="radio"
                  name="event-link-mode"
                  checked={props.mode === 'member'}
                  disabled={Boolean(props.selected) && !props.matrix.member.enabled}
                  onChange={() => props.onModeChange('member')}
                />
                <span>关联文档</span>
              </label>
              <div className="gov-hint">转为事件产物文档（仅限与事件同库）；可见性默认跟随事件阶段（隐藏档会从检索中摘除），会计入按事件筛选。</div>
              {props.selected && props.matrix.member.reason ? (
                <div className="gov-hint event-link-reason">{props.matrix.member.reason}</div>
              ) : null}
            </div>
          </div>
        </div>

        <footer className="gov-modal__foot">
          <button type="button" className="gov-btn gov-btn--sm" onClick={props.onClose}>取消</button>
          <button
            type="button"
            className="gov-btn gov-btn--sm gov-btn--primary"
            disabled={!props.canSubmit}
            onClick={props.onConfirm}
          >确认关联</button>
        </footer>
      </section>
    </div>
  );
}

export interface EventLinkModalProps {
  /** 顶栏当前 scope 或视图名（决定事件候选范围，拍板 2A） */
  navigationScope: string;
  /** 视图的成员库列表（BrowsePage 透传；单库模式为空数组） */
  memberScopes: string[];
  /** 当前文档真实来源库（resolvedDocScope） */
  docScope: string;
  /** 当前文档真实 Group（根散文件为 '__root__'） */
  group: string;
  /** 当前文档名（Relation） */
  relation: string;
  currentEvent: BoundEventSummary | null;
  onClose: () => void;
  onSubmit: (payload: EventLinkSubmitPayload) => void;
}

export function EventLinkModal(props: EventLinkModalProps): JSX.Element {
  const [keyword, setKeyword] = useState('');
  const trimmedKeyword = keyword.trim();
  const debouncedKeyword = useDebouncedValue(trimmedKeyword, trimmedKeyword ? 250 : 0);
  const [includeClosed, setIncludeClosed] = useState(false);
  const [selected, setSelected] = useState<SelectedLinkEvent | null>(null);
  const [mode, setMode] = useState<LinkMode>('ref');
  const listRef = useRef<HTMLDivElement>(null);

  const { isSuccess: scopeListReady } = useScopeList();
  const isNavView = useIsViewName(props.navigationScope);
  // 视图成员尚未从 docList 返回时不拿视图名去查 listEvents（治理读接口不展开视图，会返回假空列表）
  const listEnabled = Boolean(props.docScope) && (!isNavView || props.memberScopes.length > 0);
  const eventsQuery = useEventOptions(props.navigationScope, props.memberScopes, debouncedKeyword, {
    enabled: listEnabled,
    status: includeClosed ? 'all' : 'open',
    limit: 20,
  });

  const selectedEventScope = selected?.scope;
  const directTargetReadonly = useScopeReadonly(selectedEventScope);
  const viewTargetReadonly = useViewMemberReadonly(props.navigationScope, selectedEventScope);
  const targetReadonly = Boolean(selectedEventScope) && (directTargetReadonly || viewTargetReadonly);

  // 已选事件的最新收口状态优先取当前候选数据（防 selected 快照过期导致已收口仍显示可提交），未命中保留快照
  const effectiveClosed = useMemo(() => {
    if (!selected) return false;
    const key = `${selected.scope}::${selected.id}`;
    for (const g of eventsQuery.data ?? []) {
      const hit = g.options.find((o) => `${g.scope}::${o.id}` === key);
      if (hit) return hit.closed;
    }
    return selected.closed;
  }, [selected, eventsQuery.data]);

  const effectiveSelected = useMemo<SelectedLinkEvent | null>(
    () => (selected ? { ...selected, closed: effectiveClosed } : null),
    [selected, effectiveClosed],
  );

  const matrix = useMemo(() => getLinkModeMatrix({
    docScope: props.docScope,
    eventScope: effectiveSelected?.scope,
    eventId: effectiveSelected?.id,
    eventClosed: effectiveClosed,
    targetReadonly,
    targetReadonlyKnown: scopeListReady,
    currentBoundEventId: props.currentEvent?.id ?? null,
  }), [props.docScope, props.currentEvent?.id, effectiveClosed, effectiveSelected, scopeListReady, targetReadonly]);

  // Esc 在 window 捕获阶段接住并 stopPropagation（与 WikiWritebackDialog / DocDeleteDialog 同口径），阅读器守卫只 return 不连带关文档
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') return;
      event.stopPropagation();
      props.onClose();
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [props.onClose]);

  // 换一批关键字 / 切换含已收口时滚动位置归零，避免上一批滚动位置把首行裁掉
  useEffect(() => {
    if (listRef.current) listRef.current.scrollTop = 0;
  }, [debouncedKeyword, includeClosed]);

  const groups: EventLinkViewGroup[] = useMemo(() => (eventsQuery.data ?? []).map((g) => ({
    scope: g.scope,
    ...(g.error ? { error: g.error } : {}),
    options: g.options.map((o) => ({
      key: `${g.scope}::${o.id}`,
      id: o.id,
      shortId: o.shortId,
      title: o.title,
      stage: o.stage,
      closed: o.closed,
    })),
  })), [eventsQuery.data]);

  const canSubmit = Boolean(
    effectiveSelected
    && !effectiveClosed
    && listEnabled
    && scopeListReady
    && matrix[mode].enabled,
  );

  return createPortal(
    <EventLinkDialogView
      group={props.group}
      docName={props.relation}
      docScope={props.docScope}
      currentEvent={props.currentEvent}
      keyword={keyword}
      includeClosed={includeClosed}
      isFetching={eventsQuery.isFetching}
      pending={eventsQuery.isPending}
      queryError={eventsQuery.error ? (eventsQuery.error as Error).message : null}
      groups={groups}
      listEnabled={listEnabled}
      selected={effectiveSelected}
      mode={mode}
      matrix={matrix}
      canSubmit={canSubmit}
      listRef={listRef}
      onKeywordChange={setKeyword}
      onIncludeClosedChange={setIncludeClosed}
      onSelect={(opt, scope) => {
        setSelected({
          scope,
          id: opt.id,
          shortId: opt.shortId,
          title: opt.title,
          closed: opt.closed,
        });
        // 换事件时回到推荐默认「参考文档」，避免上一事件选的关联文档模式误挂到同库/跨库新事件
        setMode('ref');
      }}
      onClearSelected={() => setSelected(null)}
      onModeChange={setMode}
      onClose={props.onClose}
      onConfirm={() => {
        if (!canSubmit || !selected) return;
        const payload: EventLinkSubmitPayload = {
          mode,
          eventScope: selected.scope,
          eventId: selected.id,
          eventShortId: selected.shortId,
          eventTitle: selected.title,
          docScope: props.docScope,
          group: props.group,
          name: props.relation,
        };
        // 同步先关弹窗（卸载按钮与遮罩），再异步提交；回执由父组件推 toast
        props.onClose();
        props.onSubmit(payload);
      }}
    />,
    document.body,
  );
}
