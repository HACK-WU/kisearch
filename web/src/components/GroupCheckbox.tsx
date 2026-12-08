/**
 * GroupCheckbox —— 「全选 / 半选」三态复选框（REQ-20261208-001 · P2 抽取）
 *
 * 从 `DataSourcePage` 的局部函数抽出来：AI 沉淀的待删除卡片需要**同一套**三态勾选
 * （否则两处各写一遍，indeterminate 的实现细节迟早漂移）。
 *
 * 为什么不用原生 indeterminate 属性直接写 JSX：React 不把它当受控属性，
 * 只能通过 ref 赋值；漏了这一步就会表现为「半选了但框是空的」。
 */
import { useEffect, useRef } from 'react';

export function GroupCheckbox({
  checked,
  indeterminate,
  disabled,
  onChange,
  label,
  title,
  className,
}: {
  checked: boolean;
  indeterminate: boolean;
  disabled?: boolean;
  onChange: () => void;
  label: string;
  title?: string;
  className?: string;
}): JSX.Element {
  const ref = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (ref.current) ref.current.indeterminate = indeterminate;
  }, [indeterminate]);
  return (
    <input
      ref={ref}
      type="checkbox"
      checked={checked}
      disabled={disabled}
      onChange={onChange}
      aria-label={label}
      {...(title ? { title } : {})}
      {...(className ? { className } : {})}
    />
  );
}
