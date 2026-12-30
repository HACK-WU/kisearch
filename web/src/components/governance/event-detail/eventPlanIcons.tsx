/**
 * 事件任务计划用的图标：项目既有 `Icon` 覆盖不到的几个（清单 / 新建 / 复制 / 依赖链接 /
 * 四个状态圆点 / 右下箭头）在这里补齐，其余名字一律委托给 `components/icons.tsx`。
 *
 * 为什么不直接往 `icons.tsx` 里加：主区另一条线正在改那个文件，本树按基线工作，
 * 往共享文件追加会让合流时多一处冲突面；缺的这几个图标只服务本卡片，先局部收着。
 * 规格与既有表一致：24 视框、1.8px 描边、stroke 取 currentColor、尺寸由 `.ki-icon` 控制。
 */
import { Icon } from '@/components/icons';

const LOCAL_PATHS: Record<string, string> = {
  list: 'M9 5h12M9 12h12M9 19h12M2 5l1 1 3-3M2 12l1 1 3-3M2 19l1 1 3-3',
  plus: 'M5 12h14M12 5v14',
  copy: 'M9 8h11v13H9zM15 5V3H4v13h2',
  'chevron-right': 'M9 6l6 6-6 6',
  'chevron-down': 'M6 9l6 6 6-6',
  link: 'M10 14l4-4M8 10l-3 3a4 4 0 0 0 6 6l3-3M16 14l3-3a4 4 0 0 0-6-6l-3 3',
  'status-done': 'M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0M7 12l3 3 7-7',
  'status-doing': 'M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0M12 6a6 6 0 0 1 0 12Z',
  'status-blocked': 'M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0M12 7v6M12 17v.1',
  'status-todo': 'M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0',
};

export function PlanIcon({ name, className = 'ki-icon' }: { name: string; className?: string }): JSX.Element | null {
  const path = LOCAL_PATHS[name];
  if (!path) return <Icon name={name} className={className} />;
  return (
    <svg
      className={className}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.8}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d={path} />
    </svg>
  );
}
