/**
 * TaskScopeFilter.tsx —— 后台任务页「知识库」列头下拉筛选（2026-12-03）
 *
 * 交互：列头文字即按钮（带 ▾），点开弹出气泡面板，列出「本次加载窗口内出现过的知识库 + 任务数」，
 * 首项是「全部知识库」（回退项）。单选，选中即收窄；再选其它项即切换。
 *
 * 🔴 浮层必须 **Portal 到 body + fixed 定位**：气泡挂在表头 `<th>` 里，而任务列表卡片是
 *    `.ki-card { overflow: hidden }`（ki.css:903）——就地绝对定位会被裁掉下沿，只剩一条边。
 *   位置按锚点矩形计算，视口内左右夹取；滚动 / resize 时重新测量而不是关闭
 *   （理由同 `CodeLangSelect`：页面内容滚动时表头并不一定离开视口）。
 *
 * ★ 判据与计数全部来自 `lib/taskQueryModel`（`buildTaskScopeOptions` / `matchesTaskScope`），
 *   组件只渲染，不自己算数——否则下拉里的数字会和筛选后的行数对不上。
 */
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { TaskScopeOption, TaskScopeRow } from '@/lib/taskQueryModel';
import { filterTaskScopeRows } from '@/lib/taskQueryModel';

/** 浮层与锚点的间距（px） */
const PANEL_GAP = 4;
/** 浮层宽度：与 ki.css 的 `.ki-task-scope-filter__panel` 保持一致，用于视口内左右夹取 */
const PANEL_WIDTH = 260;

export interface TaskScopeFilterProps {
  options: readonly TaskScopeOption[];
  /** 当前选中的知识库（`''` = 全部知识库） */
  value: string;
  /** 全部知识库的任务数（= 当前状态筛选下的条数，与卡片计数同口径） */
  totalCount: number;
  onChange(scope: string): void;
}

export function TaskScopeFilter({ options, value, totalCount, onChange }: TaskScopeFilterProps): JSX.Element {
  const [open, setOpen] = useState(false);
  /** 面板内搜索词（收起即清空，避免下次打开残留上次的过滤） */
  const [filter, setFilter] = useState('');
  const [anchor, setAnchor] = useState<{ left: number; top: number } | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);

  /**
   * 展开后把焦点交给搜索框：面板几十个选项，键盘用户不必再 Tab 一次。
   * ★ 依赖必须带 `anchor`：面板的渲染条件是 `open && anchor`，锚点由 useLayoutEffect 在
   *   open 之后才写入 —— 只依赖 open 时 searchRef 还是 null，focus 静默失效
   *   （2026-12-03 实测：open 变了但 activeElement 仍是触发器）。
   */
  useEffect(() => {
    if (open && anchor) searchRef.current?.focus();
  }, [open, anchor]);

  /**
   * 收起后把焦点还给触发器。
   *
   * 为什么必须有：面板是 Portal 到 body 的独立子树，关闭时 React 直接卸载它 ——
   * 若此刻焦点正在搜索框里（回车选中 / Esc 关闭），浏览器会把焦点兜底丢到 `BODY`，
   * 键盘与读屏用户就此脱离页面流（实测 2026-12-03：Esc 与选中两条路径都会落到 BODY）。
   * ★ 只在「关闭前焦点还在浮层内」时归还，避免抢走用户主动点到别处的焦点；
   *   已通过 `wasInsideRef` 在卸载前记录，不能在 effect 里查（那时 DOM 已移除）。
   */
  const wasInsideRef = useRef(false);
  useEffect(() => {
    if (open) {
      wasInsideRef.current = true;
      return;
    }
    if (!wasInsideRef.current) return;
    wasInsideRef.current = false;
    triggerRef.current?.focus();
  }, [open]);

  /** 收起时清空搜索词（重新展开应是完整列表，而不是上次的过滤结果） */
  useEffect(() => {
    if (!open) setFilter('');
  }, [open]);

  /** 测量锚点（视口右侧不够就左移，但不越过左边界）；锚点已完全滚出视口时返回 null */
  const measureAnchor = useCallback((): { left: number; top: number } | null => {
    const rect = rootRef.current?.getBoundingClientRect();
    if (!rect) return null;
    if (rect.bottom <= 0 || rect.top >= window.innerHeight) return null;
    return {
      left: Math.max(8, Math.min(rect.left, window.innerWidth - PANEL_WIDTH - 8)),
      top: rect.bottom + PANEL_GAP,
    };
  }, []);

  useLayoutEffect(() => {
    if (!open) return;
    const next = measureAnchor();
    if (!next) {
      setOpen(false);
      return;
    }
    setAnchor(next);
  }, [open, measureAnchor]);

  useEffect(() => {
    if (!open) return undefined;
    const onDocMouseDown = (event: MouseEvent): void => {
      const target = event.target as Node;
      // 浮层已 Portal 出去，不在 rootRef 子树里，必须单独判一次
      if (rootRef.current?.contains(target) || panelRef.current?.contains(target)) return;
      setOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent): void => {
      // Esc 交给面板自己处理（有搜索词时先清词，再按一次才关）
      if (event.key === 'Escape') {
        if (filter) {
          setFilter('');
          return;
        }
        setOpen(false);
      }
    };
    let frame: number | null = null;
    const sync = (): void => {
      frame = null;
      const next = measureAnchor();
      if (!next) {
        setOpen(false);
        return;
      }
      setAnchor((prev) => (prev && prev.left === next.left && prev.top === next.top ? prev : next));
    };
    const scheduleSync = (): void => {
      if (frame !== null) return;
      frame = window.requestAnimationFrame(sync);
    };
    const onScroll = (event: Event): void => {
      // 浮层自身内部滚动与定位无关
      if (panelRef.current && event.target instanceof Node && panelRef.current.contains(event.target)) return;
      scheduleSync();
    };
    document.addEventListener('mousedown', onDocMouseDown);
    document.addEventListener('keydown', onKeyDown);
    window.addEventListener('resize', scheduleSync);
    window.addEventListener('scroll', onScroll, true);
    return () => {
      if (frame !== null) window.cancelAnimationFrame(frame);
      document.removeEventListener('mousedown', onDocMouseDown);
      document.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('resize', scheduleSync);
      window.removeEventListener('scroll', onScroll, true);
    };
  }, [open, measureAnchor, filter]);

  const pick = (scope: string): void => {
    onChange(scope);
    setOpen(false);
    setFilter('');
  };

  const active = value !== '';
  const allRows: TaskScopeRow[] = [
    { key: '', label: '全部知识库', count: totalCount },
    // 已选项若因筛选变化跌出选项列表（如切到「失败」后该库没有失败任务），仍补一行，避免触发器显示无对应项的值
    ...(active && !options.some((option) => option.scope === value)
      ? [{ key: value, label: value, count: 0 }]
      : []),
    ...options.map((option) => ({ key: option.scope, label: option.scope, count: option.count })),
  ];
  /**
   * 过滤 + 空态判据全部在 `filterTaskScopeRows`（纯函数、有单测）：
   * 这段口径在实现里连错过两次（回退行被当成命中、以及搜「全部」时误报空态），
   * 不能继续散在 JSX 里靠肉眼守。
   */
  const { rows, empty: hasEmpty } = filterTaskScopeRows(allRows, filter);

  return (
    <div className="ki-task-scope-filter" ref={rootRef}>
      <button
        type="button"
        ref={triggerRef}
        className={`ki-task-scope-filter__trigger${active ? ' is-active' : ''}`}
        onClick={() => setOpen((prev) => !prev)}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={active ? `知识库筛选：${value}` : '知识库筛选：全部知识库'}
        title={active ? `知识库：${value}（点击切换）` : '点击按知识库筛选'}
      >
        <span className="ki-task-scope-filter__label" title={active ? value : '知识库'}>
          {active ? value : '知识库'}
        </span>
        <span className="ki-task-scope-filter__arrow" aria-hidden="true">{open ? '▴' : '▾'}</span>
      </button>
      {open && anchor
        ? createPortal(
          <div
            className="ki-task-scope-filter__panel"
            ref={panelRef}
            role="dialog"
            aria-label="按知识库筛选"
            style={{ left: anchor.left, top: anchor.top }}
          >
            <div className="ki-task-scope-filter__search">
              <span className="ki-task-scope-filter__search-icon" aria-hidden="true">⌕</span>
              <input
                ref={searchRef}
                type="search"
                value={filter}
                onChange={(event) => setFilter(event.target.value)}
                onKeyDown={(event) => {
                  // 回车直接选中第一条命中项（不含「全部知识库」），键盘用户少一次 Tab
                  if (event.key !== 'Enter') return;
                  const first = rows.find((row) => row.key !== '');
                  if (first) {
                    event.preventDefault();
                    pick(first.key);
                  }
                }}
                placeholder="搜索知识库…"
                aria-label="搜索知识库"
              />
            </div>
            <div className="ki-task-scope-filter__options">
              {/* ★ listbox 只能包 option：空态提示是普通文本，放进 listbox 会造成
                  「listbox 有非 option 子节点」（实测 listboxKids = [BUTTON, P]）。
                  故 role=listbox 挂在仅含选项的容器上；无命中时该容器不渲染（空列表对读屏无意义）。 */}
              {rows.length > 0 ? (
                <div role="listbox" aria-label="知识库列表">
                  {rows.map((row) => {
                    const selected = row.key === value;
                    return (
                      <button
                        type="button"
                        key={row.key || '__all__'}
                        role="option"
                        aria-selected={selected}
                        className={`ki-task-scope-filter__option${selected ? ' ki-task-scope-filter__option--active' : ''}`}
                        onClick={() => pick(row.key)}
                      >
                        <span className="ki-task-scope-filter__mark" aria-hidden="true">{selected ? '●' : '○'}</span>
                        <span className="ki-task-scope-filter__name" title={row.label}>{row.label}</span>
                        <span className="ki-task-scope-filter__count">{row.count}</span>
                      </button>
                    );
                  })}
                </div>
              ) : null}
              {hasEmpty ? <p className="ki-task-scope-filter__empty">没有匹配的知识库</p> : null}
            </div>
          </div>,
          document.body,
        )
        : null}
    </div>
  );
}