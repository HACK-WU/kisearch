/**
 * SearchableSelect.tsx —— 单值可搜索下拉（combobox + 平铺选项 + 键盘导航）
 *
 * 交互口径与仓库既有筛选下拉一致（TagSelect / GroupPathSelect selectOnly）：
 * 收起时显示当前值（未选显示「全部」文案）；展开后输入框转为关键字过滤（纯前端），
 * 只能从已有选项中选择，输入内容不会写入值；选中即收起并回传 value。
 *
 * 键盘：↑↓ 移动高亮、Enter 选中、Esc 收起（阻止冒泡，避免连带关闭外层抽屉）、
 * Tab 离开即收起；候选项不进 Tab 序，靠 aria-activedescendant 补偿。
 * 数据由调用方传入，组件不发请求。
 */
import { useEffect, useId, useMemo, useRef, useState } from 'react';

export interface SearchableSelectOption {
  value: string;
  label: string;
  /** 右侧附加信息（如数量），不参与关键字过滤、不进入收起态显示 */
  meta?: string;
}

export interface SearchableSelectProps {
  id?: string;
  value: string;
  options: readonly SearchableSelectOption[];
  onChange: (value: string) => void;
  /** value='' 的「全部」选项文案（如「全部锚点」） */
  allLabel: string;
  /** 展开态输入框的占位（搜索提示） */
  searchPlaceholder: string;
  /** 有搜索词但无匹配项时的提示 */
  emptyText: string;
  /** 无障碍名称 */
  ariaLabel: string;
  width?: number | string;
  disabled?: boolean;
  /** 禁用时收起态的占位文案 */
  disabledPlaceholder?: string;
  /** 有搜索词时是否仍保留顶部「全部」选项（默认 false，与 TagSelect 既有行为一致） */
  keepAllOption?: boolean;
  /** 收起且已选值时悬停提示 */
  selectedTitle?: (label: string) => string;
  /** 收起且未选值（或禁用）时悬停提示 */
  idleTitle?: string;
  /** 传给外层容器的样式类（如 ki-combobox--tags / mem-anchor-select） */
  className?: string;
}

interface Candidate {
  value: string;
  label: string;
  meta?: string;
  isAll?: boolean;
}

export function SearchableSelect({
  id,
  value,
  options,
  onChange,
  allLabel,
  searchPlaceholder,
  emptyText,
  ariaLabel,
  width,
  disabled = false,
  disabledPlaceholder,
  keepAllOption = false,
  selectedTitle,
  idleTitle,
  className,
}: SearchableSelectProps): JSX.Element {
  const [open, setOpen] = useState(false);
  /** 展开时的搜索词：关闭后清空，输入框回到当前筛选值 */
  const [filter, setFilter] = useState('');
  const [activeIndex, setActiveIndex] = useState(0);
  const rootRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const baseId = useId();
  const listboxId = `${baseId}-listbox`;
  const optionId = (index: number): string => `${baseId}-opt-${index}`;

  const selected = options.find((o) => o.value === value);
  const displayValue = value ? (selected?.label ?? value) : allLabel;
  const keyword = filter.trim().toLowerCase();

  const filtered = useMemo(
    () => (keyword
      ? options.filter((o) => o.label.toLowerCase().includes(keyword) || o.value.toLowerCase().includes(keyword))
      : [...options]),
    [options, keyword],
  );

  const showAll = !keyword || keepAllOption;
  const candidates = useMemo<Candidate[]>(() => {
    const all: Candidate[] = showAll ? [{ value: '', label: allLabel, isAll: true }] : [];
    return [...all, ...filtered.map((o) => ({ ...o }))];
  }, [showAll, allLabel, filtered]);

  // 候选项中当前高亮项（搜索过滤后索引可能越界，取末项兜底）
  const safeActiveIndex = candidates.length === 0 ? 0 : Math.min(activeIndex, candidates.length - 1);
  const activeOptionId = open && candidates.length > 0 ? optionId(safeActiveIndex) : undefined;

  const openPicker = (): void => {
    if (disabled) return;
    setFilter('');
    setOpen(true);
    // 展开时高亮落在当前已选项（未选则落在「全部」），而不是永远第一项
    const idx = value ? options.findIndex((o) => o.value === value) : -1;
    setActiveIndex(idx >= 0 ? idx + 1 : 0);
  };
  const closePicker = (): void => {
    setFilter('');
    setOpen(false);
    setActiveIndex(0);
  };
  const pick = (next: string): void => {
    onChange(next);
    closePicker();
  };

  // 点外部关闭：pointerdown 记录 inside、click 才决定收起（同 ScopeMultiPicker，避免吃掉后续点击）
  useEffect(() => {
    let inside = true;
    const onDown = (e: PointerEvent): void => {
      inside = Boolean(rootRef.current?.contains(e.target as Node));
    };
    const onClick = (): void => {
      if (!inside) {
        setFilter('');
        setOpen(false);
        setActiveIndex(0);
      }
    };
    document.addEventListener('pointerdown', onDown, true);
    document.addEventListener('click', onClick, true);
    return () => {
      document.removeEventListener('pointerdown', onDown, true);
      document.removeEventListener('click', onClick, true);
    };
  }, []);

  // 展开时把高亮项滚入可视区
  useEffect(() => {
    if (!open || candidates.length === 0) return;
    const el = document.getElementById(optionId(safeActiveIndex));
    el?.scrollIntoView({ block: 'nearest' });
  }, [open, safeActiveIndex, candidates.length]);

  const moveActive = (delta: number): void => {
    if (candidates.length === 0) return;
    setActiveIndex((i) => {
      const cur = Math.min(i, candidates.length - 1);
      return (cur + delta + candidates.length) % candidates.length;
    });
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLInputElement>): void => {
    if (e.key === 'Escape') {
      if (open) {
        e.preventDefault();
        e.stopPropagation();
        closePicker();
      }
      return;
    }
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      if (!open) {
        openPicker();
        return;
      }
      moveActive(e.key === 'ArrowDown' ? 1 : -1);
      return;
    }
    if (e.key === 'Tab') {
      if (open) closePicker();
      return;
    }
    if (e.key !== 'Enter') return;
    e.preventDefault();
    if (!open) {
      openPicker();
      return;
    }
    // 输入了关键字但没有命中项：回车只收起，不误选顶部「全部」把筛选清掉
    if (keyword && filtered.length === 0) {
      closePicker();
      return;
    }
    const target = candidates[safeActiveIndex] ?? candidates[0];
    if (target) pick(target.value);
    else closePicker();
  };

  const closed = !open;
  const title = closed && value
    ? (selectedTitle ? selectedTitle(displayValue) : `${displayValue}（点击更换）`)
    : (idleTitle ?? '点击展开并输入关键字搜索');

  return (
    <div
      className={`ki-combobox${className ? ` ${className}` : ''}`}
      ref={rootRef}
      style={width !== undefined ? { width } : undefined}
    >
      <div className="ki-combobox__input-wrap">
        <input
          ref={inputRef}
          id={id}
          className="ki-form-input"
          role="combobox"
          aria-label={ariaLabel}
          aria-expanded={open}
          aria-controls={listboxId}
          aria-autocomplete="list"
          aria-activedescendant={activeOptionId}
          placeholder={
            disabled
              ? (disabledPlaceholder ?? allLabel)
              : open ? searchPlaceholder : ''
          }
          value={open ? filter : (disabled && !value ? '' : displayValue)}
          disabled={disabled}
          onChange={(e) => {
            // 收起态直接打字（Esc 收起后焦点仍在输入框）：首字符应重新展开并作为搜索词。
            // 此时输入框原内容为收起态显示值，需剥掉前缀只留新输入，避免把显示值当搜索词。
            const raw = e.target.value;
            const next = !open
              ? (displayValue && raw.startsWith(displayValue) ? raw.slice(displayValue.length) : raw)
              : raw;
            if (!open) setOpen(true);
            setFilter(next);
            // 有搜索词且保留「全部」在首项时，默认高亮跳过它，回车直接选中第一个匹配锚点/选项
            setActiveIndex(next.trim() && keepAllOption ? 1 : 0);
          }}
          onFocus={() => { if (!open) openPicker(); }}
          onKeyDown={handleKeyDown}
          autoComplete="off"
          title={title}
        />
        <button
          type="button"
          className={`ki-combobox__toggle${open ? ' ki-combobox__toggle--open' : ''}`}
          tabIndex={-1}
          disabled={disabled}
          aria-label={open ? '收起候选' : '展开候选'}
          onClick={(e) => {
            e.stopPropagation();
            if (open) closePicker();
            else openPicker();
          }}
        >
          {open ? '▴' : '▾'}
        </button>
      </div>
      <div className={`ki-combobox__panel${open ? ' ki-combobox__panel--open' : ''}`}>
        <div className="ki-combobox__options" role="listbox" id={listboxId} aria-label={ariaLabel}>
          {candidates.map((opt, i) => {
            const selectedOpt = opt.isAll ? !value : opt.value === value;
            return (
              <button
                key={opt.isAll ? '__all__' : opt.value}
                id={optionId(i)}
                type="button"
                role="option"
                aria-selected={i === safeActiveIndex}
                tabIndex={-1}
                className={
                  `ki-combobox__option${selectedOpt ? ' ki-combobox__option--active' : ''}`
                  + `${i === safeActiveIndex ? ' ki-combobox__option--cursor' : ''}`
                }
                title={opt.meta ? `${opt.label} ${opt.meta}` : opt.label}
                onMouseEnter={() => setActiveIndex(i)}
                onClick={() => pick(opt.value)}
              >
                <span className="ki-combobox__option-label">{opt.label}</span>
                {opt.meta ? <span className="ki-combobox__option-meta">{opt.meta}</span> : null}
                {selectedOpt ? <span className="ki-combobox__option-check">✓</span> : null}
              </button>
            );
          })}
          {keyword && filtered.length === 0 ? (
            <div className="ki-combobox__empty">{emptyText}</div>
          ) : null}
        </div>
      </div>
    </div>
  );
}
