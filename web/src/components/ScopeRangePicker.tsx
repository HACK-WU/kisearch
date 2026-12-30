/**
 * ScopeRangePicker.tsx —— 事件页「展示范围」选择器（顶部筛选栏触发）
 *
 * 三种范围：
 *   · 当前 scope（跟随顶栏）—— 默认；
 *   · 全部知识库 —— 所有可访问的具体库；
 *   · 自定义多选 —— 搜索 + 复选，至少保留 1 个库。
 *
 * 浮层使用 fixed 定位（与 ScopeMultiPicker 同款约定）：事件页/后续容器可能带
 * overflow: hidden，absolute 会被裁掉；点外部收起走 pointerdown 记录 + click 判定，
 * 避免候选按钮重渲染后 target 脱离文档导致误收 / 漏收。
 */
import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type JSX,
} from 'react';
import type { ScopeInfo } from '@/api/mcpClient';
import type { EventsScopeRange } from '@/lib/eventsRange';

export interface ScopeRangePickerProps {
  /** 可访问的具体库（来自 useScopeList().data.scopes；不含视图） */
  scopes: ScopeInfo[];
  range: EventsScopeRange;
  topScope: string;
  topIsView: boolean;
  /** 当前范围摘要（显示在触发按钮上，如 default / 3 个库 / 全部 113 个库） */
  summary: string;
  /** 本次读取失败的库（来自列表/计数响应的 failed 成员） */
  failedScopes?: ReadonlySet<string>;
  onChange: (next: EventsScopeRange) => void;
  disabled?: boolean;
  /** 紧凑模式（事件 #30 左栏工具区）：触发按钮只显示范围摘要，前缀「展示范围：」退到 aria-label / title */
  compact?: boolean;
}

export function ScopeRangePicker({
  scopes,
  range,
  topScope,
  topIsView,
  summary,
  failedScopes,
  onChange,
  disabled = false,
  compact = false,
}: ScopeRangePickerProps): JSX.Element {
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState('');
  const [guard, setGuard] = useState(false);
  const [pos, setPos] = useState<{ top: number; left: number; width: number; maxHeight: number } | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const downInsideRef = useRef(false);
  const guardTimer = useRef<number | null>(null);
  const panelId = useId();
  const searchId = useId();

  const names = useMemo(() => scopes.map((s) => s.scope), [scopes]);

  const selected = useMemo<string[]>(() => {
    if (range.mode === 'follow') return topIsView ? [] : [topScope];
    if (range.mode === 'all') return names;
    return range.scopes;
  }, [range, names, topScope, topIsView]);
  const selectedSet = useMemo(() => new Set(selected), [selected]);

  const flashGuard = useCallback((): void => {
    setGuard(true);
    if (guardTimer.current) window.clearTimeout(guardTimer.current);
    guardTimer.current = window.setTimeout(() => setGuard(false), 1800);
  }, []);

  useEffect(() => () => {
    if (guardTimer.current) window.clearTimeout(guardTimer.current);
  }, []);

  const pick = useCallback((next: EventsScopeRange): void => {
    setGuard(false);
    setOpen(false);
    onChange(next);
  }, [onChange]);

  const toggle = useCallback((name: string): void => {
    const cur = new Set(selected);
    if (cur.has(name) && cur.size === 1) {
      flashGuard();
      return;
    }
    if (cur.has(name)) cur.delete(name);
    else cur.add(name);
    // 统一按可选列表顺序输出（顶栏 scope 的置顶由 EventsPage 派生目标时处理）
    const ordered = names.filter((n) => cur.has(n));
    for (const n of cur) if (!names.includes(n)) ordered.push(n);
    setGuard(false);
    onChange({ mode: 'custom', scopes: ordered });
  }, [selected, names, onChange, flashGuard]);

  const reposition = useCallback((): void => {
    const el = triggerRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const width = Math.min(304, window.innerWidth - 16);
    const left = Math.max(8, Math.min(rect.left, window.innerWidth - width - 8));
    const top = rect.bottom + 6;
    const maxHeight = Math.min(420, Math.max(200, window.innerHeight - top - 12));
    setPos({ top, left, width, maxHeight });
  }, []);

  useLayoutEffect(() => {
    if (!open) return undefined;
    reposition();
    window.addEventListener('resize', reposition);
    window.addEventListener('scroll', reposition, true);
    return () => {
      window.removeEventListener('resize', reposition);
      window.removeEventListener('scroll', reposition, true);
    };
  }, [open, reposition]);

  useEffect(() => {
    if (!open) return undefined;
    const onPointerDown = (e: PointerEvent): void => {
      const target = e.target as Node | null;
      downInsideRef.current = Boolean(
        target && (rootRef.current?.contains(target) || panelRef.current?.contains(target)),
      );
    };
    const onClick = (e: MouseEvent): void => {
      const target = e.target as Node | null;
      /*
       * 两种「点在内部」：pointerdown 时面板已展开（候选按钮可能因重渲染脱离文档，
       * 只能靠 pointerdown 记录）；以及本次点击就是展开触发器的那个 click ——
       * 此时 pointerdown 发生时面板还没挂监听、记录是 false，必须靠 root 包含判断兜住。
       */
      const insideNow = Boolean(
        target && (rootRef.current?.contains(target) || panelRef.current?.contains(target)),
      );
      if (!downInsideRef.current && !insideNow) setOpen(false);
    };
    const onKeyDown = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') setOpen(false);
    };
    document.addEventListener('pointerdown', onPointerDown, true);
    document.addEventListener('click', onClick);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true);
      document.removeEventListener('click', onClick);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [open]);

  const keyword = search.trim().toLowerCase();
  const visibleScopes = keyword
    ? scopes.filter((s) => s.scope.toLowerCase().includes(keyword))
    : scopes;

  return (
    <div className="gov-range-dd" ref={rootRef}>
      <button
        type="button"
        className="gov-btn gov-btn--sm gov-range-trigger"
        ref={triggerRef}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={open ? panelId : undefined}
        aria-label={compact ? `展示范围：${summary}` : undefined}
        title={`展示范围：${summary}`}
        disabled={disabled}
        onClick={() => {
          if (disabled) return;
          setGuard(false);
          setOpen((v) => !v);
        }}
      >
        {compact ? (
          <span className="gov-range-trigger__text" title={`展示范围：${summary}`}>{summary}</span>
        ) : (
          <span className="gov-range-trigger__text">展示范围：{summary}</span>
        )}
        <span className="gov-range-trigger__caret" aria-hidden="true">▾</span>
      </button>
      {open ? (
        <div
          className="gov-range-panel"
          id={panelId}
          ref={panelRef}
          role="dialog"
          aria-label="选择展示范围"
          style={pos
            ? { top: pos.top, left: pos.left, width: pos.width, maxHeight: pos.maxHeight }
            : { visibility: 'hidden' }}
        >
          <button
            type="button"
            className="gov-range-quick"
            role="radio"
            aria-checked={range.mode === 'follow'}
            onClick={() => pick({ mode: 'follow' })}
          >
            <span className="gov-range-radio" aria-hidden="true" />
            <span>当前 scope（跟随顶栏）</span>
            <span className="gov-range-quick__meta">{topScope}</span>
          </button>
          <button
            type="button"
            className="gov-range-quick"
            role="radio"
            aria-checked={range.mode === 'all'}
            disabled={names.length === 0}
            onClick={() => pick({ mode: 'all' })}
          >
            <span className="gov-range-radio" aria-hidden="true" />
            <span>全部知识库</span>
            <span className="gov-range-quick__meta">{names.length} 个库</span>
          </button>
          <div className="gov-range-sep" role="separator" />
          <div className="gov-range-caption">
            <strong>自定义多选</strong>
            <span className="gov-range-caption__count">已选 {selected.length} 个库</span>
          </div>
          <div className="gov-range-search">
            <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true">
              <circle cx="7" cy="7" r="4.2" />
              <path d="M10.2 10.2 13.5 13.5" strokeLinecap="round" />
            </svg>
            <input
              id={searchId}
              type="text"
              value={search}
              placeholder="搜索知识库…"
              autoComplete="off"
              aria-label="搜索知识库"
              onChange={(e) => setSearch(e.target.value)}
            />
          </div>
          <div className="gov-range-list" role="group" aria-label="知识库列表">
            {visibleScopes.length === 0 ? (
              <div className="gov-range-empty">没有匹配的知识库</div>
            ) : visibleScopes.map((s) => {
              const checked = selectedSet.has(s.scope);
              const failed = failedScopes?.has(s.scope) === true;
              const isTop = !topIsView && s.scope === topScope;
              const openCount = typeof s.openEvents === 'number' ? s.openEvents : null;
              return (
                <button
                  key={s.scope}
                  type="button"
                  className="gov-range-opt"
                  data-scope={s.scope}
                  role="checkbox"
                  aria-checked={checked}
                  onClick={() => toggle(s.scope)}
                >
                  <span className="gov-range-check" aria-hidden="true">
                    <svg viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
                      <path d="M2 6.2 4.8 9 10 3.4" />
                    </svg>
                  </span>
                  <span className="gov-range-opt__name" title={s.scope}>{s.scope}</span>
                  <span className="gov-range-opt__meta">
                    {isTop ? <span className="gov-range-tag">当前</span> : null}
                    {failed ? <span className="gov-range-tag gov-range-tag--err">读取失败</span> : null}
                    {!failed && openCount !== null ? <span>未收口 {openCount}</span> : null}
                  </span>
                </button>
              );
            })}
          </div>
          <div className={`gov-range-foot${guard ? ' gov-range-foot--warn' : ''}`}>
            {guard ? '至少保留 1 个知识库' : '勾选任意知识库即切换为自定义多选'}
          </div>
        </div>
      ) : null}
    </div>
  );
}
