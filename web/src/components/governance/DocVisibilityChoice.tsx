/**
 * 文档可见性三选一（REQ-20261207-001 · S-05 §3.2）
 *
 * 三个入口共用同一个控件：关联文档添加、参考文档上传、行内改档的下拉。
 *
 * 三条刻意的取舍：
 *   1. **只放呈现，不碰状态** —— 受控组件（value + onChange），自身不维护选中值。
 *      这样它能在 SSR / 单测里直接渲染断言，不必包一层状态容器。
 *   2. **`stageVisibility` 必传而不是内部去读** —— "跟随阶段"这一行要显示
 *      「当前：排查中 → 不可检索」的预览，而阶段可能在**别的组件**里选（新建事件弹窗）。
 *      做成必传 prop，调用方明确告诉它"按哪个阶段算"，避免两处读同一状态却读到不同值。
 *   3. **不做"仅全文"档** —— 那是阶段才有的中间态，用户界面不提供（Q1）。
 *      所以入参只有三种意图：跟随阶段 / 可检索 / 不可检索。
 *
 * 禁用态（参考文档「＋ 添加」）：Q3 拍板引用不改变被引文档可见性，
 * 此时不隐藏控件、而是置灰并说明原因 —— 隐藏会让人以为功能漏做。
 */

import type { VisibilityDto, DocVisibilityChoiceDto } from '../../api/governanceContract';

/** 三档的中文说明（与阶段档位的文案区分：这里说的是"能不能被搜到"） */
const STAGE_RESULT_TEXT: Record<VisibilityDto, string> = {
  full: '可检索',
  'fts-only': '仅全文可搜到',
  hidden: '不可检索',
};

export interface DocVisibilityChoiceProps {
  value: DocVisibilityChoiceDto;
  onChange: (next: DocVisibilityChoiceDto) => void;
  /**
   * 「跟随阶段」时实际会落到的档位。
   *
   * 调用方必须传**这个上下文里真正生效的**阶段（新建事件弹窗传所选阶段，
   * 已存在事件传当前阶段）。**没传就不编一个值** —— 宁可显示「阶段未确定」，
   * 也不要让用户拿一个可能是错的预览去做决定。
   */
  stageVisibility?: VisibilityDto;
  /** 当前阶段名（可选）：给了就显示「排查中 → 不可检索」，没给只显示档位 */
  stageName?: string;
  /** 控件标题；默认「加入后的可见性」，上传入口传「上传后的可见性」 */
  label?: string;
  disabled?: boolean;
  /** 禁用原因（显示在控件下方，说清"为什么不能选"而不是只变灰） */
  disabledHint?: string;
}

export function DocVisibilityChoice(props: DocVisibilityChoiceProps): JSX.Element {
  const { value, onChange, stageVisibility, stageName, label, disabled, disabledHint } = props;

  /* 禁用态：不隐藏控件，而是换成一行说明 + 置灰的占位 —— 让用户看见"这里本来有选择" */
  if (disabled) {
    return (
      <div className="gov-vischoice" data-disabled="">
        <div className="gov-vischoice__label">{label ?? '加入后的可见性'}</div>
        <div className="gov-vischoice__locked">保留（不改原文）</div>
        {disabledHint ? <div className="gov-vischoice__hint">{disabledHint}</div> : null}
      </div>
    );
  }

  const stageText = stageVisibility
    ? (stageName ? `${stageName} → ${STAGE_RESULT_TEXT[stageVisibility]}` : STAGE_RESULT_TEXT[stageVisibility])
    : '阶段未确定';

  const options: Array<{ v: DocVisibilityChoiceDto; label: string; desc: string }> = [
    { v: 'stage', label: '跟随阶段', desc: `当前：${stageText}` },
    { v: 'searchable', label: '可检索', desc: '语义+全文可搜；删除事件后保留' },
    { v: 'hidden', label: '不可检索', desc: '检索与列表不显示；删除事件时普通文档进回收站、受限文档转屏蔽' },
  ];

  return (
    <div className="gov-vischoice">
      <div className="gov-vischoice__label">{label ?? '加入后的可见性'}</div>
      {options.map((o) => (
        <label key={o.v} className="gov-vischoice__row" data-checked={value === o.v ? '' : undefined}>
          <input
            type="radio"
            name="doc-visibility"
            checked={value === o.v}
            onChange={() => onChange(o.v)}
          />
          <span className="gov-vischoice__name">{o.label}</span>
          <span className="gov-vischoice__desc">{o.desc}</span>
        </label>
      ))}
    </div>
  );
}

/**
 * 把落库的 override 反解成三选一（行内改档回显用）。
 *
 * `undefined` → `stage`（没指定 = 跟随阶段）。
 * 与服务端 `members.ts::fromVisibilityOverride` 同口径 —— 两侧都只有这一条映射，
 * 任何一侧新增档位都必须同步改另一侧。
 */
export function choiceFromOverride(override: 'full' | 'hidden' | undefined): DocVisibilityChoiceDto {
  if (override === 'full') return 'searchable';
  if (override === 'hidden') return 'hidden';
  return 'stage';
}

/**
 * 徽标文案（行内展示用）：`跟随阶段 · 不可检索` / `已指定 · 可检索`。
 *
 * 来源用 `visibilitySource === 'override'` 判定，而不是看档位值 ——
 * 「跟随阶段」和「已指定」可能落到同一个档位（比如阶段本来就是 full、
 * 用户也指定了 searchable），只有来源能区分。
 */
export function visBadgeText(mode: VisibilityDto, source: string | undefined): string {
  const result = STAGE_RESULT_TEXT[mode];
  if (source === 'override') return `已指定 · ${result}`;
  if (source === 'event-stage') return `跟随阶段 · ${result}`;
  /* lifecycle / fallback / 未知：不加来源后缀，避免编一个说不清的标签 */
  return result;
}
