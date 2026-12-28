/**
 * TagSelect.tsx —— tag 筛选下拉（薄包装 SearchableSelect）
 *
 * 交互口径见 `SearchableSelect`：收起时显示当前筛选（未筛选显示「全部 tag」），
 * 展开时输入框转为关键字过滤；只能从已有 tag 中选择，输入内容不会写入筛选值。
 * 数据读取仍由本组件负责（`useDocList`），下拉交互统一走公共件。
 */

import { useDocList } from '@/lib/hooks';
import { SearchableSelect } from './SearchableSelect';

interface TagSelectProps {
  scope: string;
  value: string;
  onChange: (v: string) => void;
  /** 输入框宽度（筛选行布局约束；flex 布局下可被拉伸覆盖） */
  width?: number;
}

export function TagSelect({ scope, value, onChange, width = 140 }: TagSelectProps): JSX.Element {
  const { data } = useDocList(scope);
  const tags = data?.tags ?? [];
  const disabled = tags.length === 0;
  // 当前值不在列表中（如切换 scope 后该 tag 已不存在）时仍保留显示，避免筛选态静默丢失
  const options = value && !tags.includes(value) ? [value, ...tags] : tags;

  return (
    <SearchableSelect
      className="ki-combobox--tags"
      width={width}
      value={value}
      options={options.map((tag) => ({ value: tag, label: tag }))}
      onChange={onChange}
      allLabel="全部标签"
      searchPlaceholder="搜索 tag…"
      emptyText="没有匹配的 tag"
      disabled={disabled}
      disabledPlaceholder="暂无 tag"
      ariaLabel="按 tag 过滤文档"
      selectedTitle={(label) => `${label}（点击更换 tag）`}
      idleTitle={disabled ? '当前知识库暂无自定义 tag' : '按 tag 过滤文档（可输入关键字搜索）'}
    />
  );
}
