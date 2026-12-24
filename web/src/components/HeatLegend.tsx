/**
 * HeatLegend.tsx —— 目录底部冷热图例 + 范围切换（BrowsePage / GroupTreePanel 共用）。
 *
 * 全部集中在一处（底部一行，同一位置切换）：
 *   - 左侧范围：「分组 / 文档 / 全部」—— 控制冷热标记与过滤作用在分组还是文档上；
 *   - 右侧图例：「新兴热 / 热 / 常温 / 冷 / 默认」—— 点击过滤**目录树展示**
 *     （本地状态，不写 filters / 不触发后端 heat= 查询）；「默认」= 清除过滤（白点样式与档位一致）。
 */
import { HEAT_LEGEND, HEAT_SCOPE_OPTIONS, type HeatScope } from '@/lib/heatDisplay';
import type { HeatFilter } from '@/lib/browseFilters';

export interface HeatLegendProps {
  /** 当前生效的目录冷热过滤档位；undefined = 全部（不过滤） */
  activeHeat?: HeatFilter;
  /** 点击「默认」或再次点击当前档位 → undefined；点击其它档位 → 该档位 */
  onChangeHeat?: (next: HeatFilter | undefined) => void;
  /** 冷热标记 / 过滤作用范围（默认 group） */
  scope: HeatScope;
  onScopeChange: (next: HeatScope) => void;
}

export function HeatLegend({
  activeHeat,
  onChangeHeat,
  scope,
  onScopeChange,
}: HeatLegendProps): JSX.Element {
  const interactive = Boolean(onChangeHeat);
  const allActive = activeHeat === undefined;
  return (
    <div className="ki-tree-heat-legend" aria-label="目录冷热过滤">
      <HeatScopeSelect scope={scope} onScopeChange={onScopeChange} />
      <div className="ki-tree-heat-legend__items">
        {HEAT_LEGEND.map((item) => {
          const active = activeHeat === (item.key as HeatFilter);
          const label = `${item.label}${interactive ? (active ? '（点击取消过滤）' : '（点击只看该档位的目录）') : ''}`;
          const inner = (
            <>
              <span className="ki-tree-heat-legend__dot" aria-hidden="true" />
              {item.label}
            </>
          );
          if (!interactive) {
            return (
              <span key={item.key} className={`ki-tree-heat-legend__item ki-tree-heat-legend__item--${item.key}`}>
                {inner}
              </span>
            );
          }
          return (
            <button
              key={item.key}
              type="button"
              className={`ki-tree-heat-legend__item ki-tree-heat-legend__item--${item.key}${active ? ' is-active' : ''}`}
              aria-pressed={active}
              title={label}
              onClick={() => onChangeHeat?.(active ? undefined : (item.key as HeatFilter))}
            >
              {inner}
            </button>
          );
        })}
        {interactive ? (
          <button
            type="button"
            className={`ki-tree-heat-legend__item ki-tree-heat-legend__item--default${allActive ? ' is-active' : ''}`}
            aria-pressed={allActive}
            title={allActive ? '当前显示全部目录' : '清除冷热过滤，显示全部目录'}
            onClick={() => onChangeHeat?.(undefined)}
          >
            <span className="ki-tree-heat-legend__dot" aria-hidden="true" />
            默认
          </button>
        ) : null}
      </div>
    </div>
  );
}

/** 范围切换（与图例同一行，紧凑原生 select，258px 左栏不折行） */
export function HeatScopeSelect({
  scope,
  onScopeChange,
}: {
  scope: HeatScope;
  onScopeChange: (next: HeatScope) => void;
}): JSX.Element {
  return (
    <select
      className="ki-heat-scope-select"
      aria-label="冷热标记显示范围"
      title="冷热标记与过滤范围（分组 / 文档 / 全部）"
      value={scope}
      onChange={(event) => onScopeChange(event.target.value as HeatScope)}
    >
      {HEAT_SCOPE_OPTIONS.map((opt) => (
        <option key={opt.key} value={opt.key} title={opt.title}>{opt.label}</option>
      ))}
    </select>
  );
}
