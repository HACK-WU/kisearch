/**
 * heatDisplay.ts —— 目录树冷热标记的展示文案与样式辅助（BrowsePage / GroupTreePanel 共用）。
 *
 * 档位与颜色：
 *   emerging 新兴热 → 橙（--ki-heat-emerging）+ 图标角标小圆点
 *   hot      热     → 红（--ki-heat-hot）
 *   warm     常温   → 黄（--ki-heat-warm）
 *   cold     冷     → 淡蓝（--ki-heat-cold）
 *   unused   无调用 → 不染色（保持默认文件夹绿）
 *   undefined（旧 daemon 无 heat 字段）→ 同无调用，不染色
 */
import type { HeatLevel } from '@/api/httpApi';
import type { HeatFilter } from '@/lib/browseFilters';

/** 树节点的 `title` 文案（含档位文字，颜色不是唯一区分手段） */
export function heatTitle(heat: HeatLevel | undefined): string {
  switch (heat) {
    case 'emerging':
      return '新兴热：近期（默认 48h）内被使用';
    case 'hot':
      return '热：高频使用（不含新兴热）';
    case 'warm':
      return '常温：偶尔使用';
    case 'cold':
      return '冷：很少使用';
    case 'unused':
      return '无调用：暂无使用记录';
    default:
      return '';
  }
}

/** 树节点 `aria-label` 的档位片段（无字段/无调用不追加噪声） */
export function heatAriaSuffix(heat: HeatLevel | undefined): string {
  if (!heat || heat === 'unused') return '';
  return `，${heatTitle(heat).split('：')[0]}`;
}

/** 树头图例项（顺序：新兴热 → 热 → 常温 → 冷） */
export const HEAT_LEGEND: Array<{ key: HeatLevel; label: string }> = [
  { key: 'emerging', label: '新兴热' },
  { key: 'hot', label: '热' },
  { key: 'warm', label: '常温' },
  { key: 'cold', label: '冷' },
];

/** 档位是否需要在目录/文档上染色（无调用/缺字段不染色） */
export function isHeatMarked(heat: HeatLevel | undefined): boolean {
  return heat === 'emerging' || heat === 'hot' || heat === 'warm' || heat === 'cold';
}

/**
 * 冷热标记的展示范围：
 * - group：只给分组文件夹染色（默认）
 * - doc：只给文档叶子/结果行染色
 * - all：分组与文档都染色
 */
export type HeatScope = 'group' | 'doc' | 'all';

export const HEAT_SCOPE_OPTIONS: Array<{ key: HeatScope; label: string; title: string }> = [
  { key: 'group', label: '分组', title: '只在分组文件夹上显示冷热标记' },
  { key: 'doc', label: '文档', title: '只在文档上显示冷热标记' },
  { key: 'all', label: '全部', title: '分组与文档都显示冷热标记' },
];

export function showGroupHeat(scope: HeatScope): boolean {
  return scope === 'group' || scope === 'all';
}

export function showDocHeat(scope: HeatScope): boolean {
  return scope === 'doc' || scope === 'all';
}

/** 文档叶子图标类名（与分组图标同色 token，但用文档图标的类名钩子） */
export function docHeatIconClass(heat: HeatLevel | undefined, scope: HeatScope): string {
  if (!showDocHeat(scope) || !isHeatMarked(heat)) return 'ki-icon ki-icon--sm';
  return `ki-icon ki-icon--sm ki-doc-heat ki-heat-${heat}`;
}

/** 分组文件夹图标类名：只在 group/all 范围染色 */
export function groupHeatIconClass(heat: HeatLevel | undefined, scope: HeatScope): string {
  if (!showGroupHeat(scope) || !isHeatMarked(heat)) return 'ki-tree-icon';
  return `ki-tree-icon ki-heat-${heat}`;
}

// ─── 目录冷热过滤（只作用于目录树展示，与顶部搜索条件 / filters 完全分离）───

/** 目录档位精确匹配（点「新兴热」只留新兴热；点「热」只留热，不含新兴热） */
export function matchesDirHeat(heat: HeatLevel | undefined, filter: HeatFilter): boolean {
  return (heat ?? 'unused') === filter;
}

/** 文档叶子 / 根散文件按档位过滤 */
export function filterDocsByHeat<T extends { heat?: HeatLevel }>(docs: T[], filter: HeatFilter): T[] {
  return docs.filter((doc) => matchesDirHeat(doc.heat, filter));
}

/**
 * 按分组级冷热过滤目录树（保留祖先链：自身命中或任一子节点命中则保留）。
 * 合成父节点（heat 缺省）自身不算命中，仅因后代命中而保留。
 */
export function filterTreeByHeat<T extends { heat?: HeatLevel; children: T[] }>(
  nodes: T[],
  filter: HeatFilter,
): T[] {
  const out: T[] = [];
  for (const node of nodes) {
    const children = filterTreeByHeat(node.children, filter);
    const selfMatch = node.heat !== undefined && matchesDirHeat(node.heat, filter);
    if (selfMatch || children.length > 0) {
      out.push({ ...node, children });
    }
  }
  return out;
}
