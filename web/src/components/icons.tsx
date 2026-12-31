/**
 * icons.tsx —— 内联 SVG 图标表（对齐 v2 demo symbol 表：24 视框、1.8px 描边、
 * stroke 取 currentColor，尺寸由 CSS `.ki-icon` / `.ki-icon--sm` 控制）。
 *
 * 用法：<Icon name="grid" />（导航）；<Icon name="x" className="ki-icon ki-icon--sm" />
 */
import type { JSX } from 'react';

const PATHS: Record<string, JSX.Element> = {
  image: (
    <>
      <rect x="3" y="3" width="18" height="18" rx="2" />
      <path d="m4 18 5-5 3 3 5-6 4 4" />
      <circle cx="8.5" cy="8" r="1.5" />
    </>
  ),
  sidebar: (
    <>
      <rect x="3" y="4" width="18" height="16" rx="3" />
      <path d="M9 4v16m7-11-3 3 3 3" />
    </>
  ),
  grid: (
    <>
      <rect x="3" y="3" width="7" height="7" rx="1" />
      <rect x="14" y="3" width="7" height="7" rx="1" />
      <rect x="3" y="14" width="7" height="7" rx="1" />
      <rect x="14" y="14" width="7" height="7" rx="1" />
    </>
  ),
  book: (
    <>
      <path d="M4 4.8A2.8 2.8 0 0 1 6.8 2H20v17H6.8A2.8 2.8 0 0 0 4 21.8z" />
      <path d="M4 19.5A2.8 2.8 0 0 1 6.8 17H20" />
      <path d="M8 7h8M8 11h6" />
    </>
  ),
  search: (
    <>
      <circle cx="10.8" cy="10.8" r="6.8" />
      <path d="m16 16 4.5 4.5" />
    </>
  ),
  // 开工前预取（REQ-20261118-004）：剪贴板 + 勾 = 「该读哪几篇」的清单，刻意不用放大镜
  // （放大镜已属「AI 查找」，两个能力并排时图标重复会让人以为是同一功能的入口）
  clipboard: (
    <>
      <path d="M9 4.5h6v3H9z" />
      <path d="M15 6h3a1.5 1.5 0 0 1 1.5 1.5V19A1.5 1.5 0 0 1 18 20.5H6A1.5 1.5 0 0 1 4.5 19V7.5A1.5 1.5 0 0 1 6 6h3" />
      <path d="m8.6 13.6 2.2 2.2 4.6-4.6" />
    </>
  ),
  upload: <path d="M12 16V3m0 0L7.5 7.5M12 3l4.5 4.5M4 16v3a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-3" />,
  edit: <path d="m4 20 4.5-1 10.8-10.8-3.5-3.5L5 15.5zM14.8 5.8l3.5 3.5" />,
  clock: (
    <>
      <circle cx="12" cy="12" r="9" />
      <path d="M12 7v5l3 2" />
    </>
  ),
  // REQ-20261020-001：数据源（库/数据盘意象）
  database: (
    <>
      <ellipse cx="12" cy="5.5" rx="8" ry="3" />
      <path d="M4 5.5v13c0 1.7 3.6 3 8 3s8-1.3 8-3v-13" />
      <path d="M4 12c0 1.7 3.6 3 8 3s8-1.3 8-3" />
    </>
  ),
  // 资源（MCP 接入 / Skill 安装）：指南针意象
  compass: (
    <>
      <circle cx="12" cy="12" r="9" />
      <path d="m15.5 8.5-2 5-5 2 2-5z" />
    </>
  ),
  menu: <path d="M4 6h16M4 12h16M4 18h16" />,
  check: <path d="m5 13 4.5 4.5L19 7" />,
  // 提示信息卡片语义图标（Notice 组件用）
  info: (
    <>
      <circle cx="12" cy="12" r="9" />
      <path d="M12 11v6" />
      <circle cx="12" cy="7.6" r="1" fill="currentColor" stroke="none" />
    </>
  ),
  'check-circle': (
    <>
      <circle cx="12" cy="12" r="9" />
      <path d="m8 12.4 2.7 2.7 4.9-5.6" />
    </>
  ),
  'x-circle': (
    <>
      <circle cx="12" cy="12" r="9" />
      <path d="m9.2 9.2 5.6 5.6M14.8 9.2l-5.6 5.6" />
    </>
  ),
  warn: (
    <>
      <path d="M12 4 2.5 20h19z" />
      <path d="M12 10v4M12 17.5v.5" />
    </>
  ),
  'chevron-left': <path d="m14 6-6 6 6 6" />,
  collapse: <path d="m6 17 6-6 6 6M6 11l6-6 6 6" />,
  expand: <path d="m6 7 6 6 6-6m-12 6 6 6 6-6" />,
  x: <path d="M5 5 19 19M19 5 5 19" />,
  dash: <path d="M6 12h12" />,
  arrow: <path d="M5 12h14m-6-6 6 6-6 6" />,
  refresh: <path d="M20 11a8 8 0 1 0-2.2 6.7M20 4v7h-7" />,
  // 表头排序指示（REQ-20261112-001）：未激活双向、激活单向。
  // 用图标而非 ↓/⇅ 文字符号 —— 文字符号在 mono + letter-spacing 的表头里会歪。
  sort: (
    <>
      <path d="M12 4v16" />
      <path d="m8 8 4-4 4 4" />
      <path d="m8 16 4 4 4-4" />
    </>
  ),
  'sort-asc': (
    <>
      <path d="M12 20V4" />
      <path d="m6 10 6-6 6 6" />
    </>
  ),
  'sort-desc': (
    <>
      <path d="M12 4v16" />
      <path d="m6 14 6 6 6-6" />
    </>
  ),
  folder: (
    <path d="M3 6.5a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2V18a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" />
  ),
  /*
   * 知识视图（REQ-20261104-004）：三层叠片 = 多个库叠成一个入口。
   * ⚠ 不要用 folder —— 视图不是目录，文件夹会暗示"点开是目录树"。
   */
  // 知识地图（REQ-20261120-003）：与 layers（知识视图）区分开，避免两个入口图标一样
  map: (
    <path d="M9 4 3 7v13l6-3 6 3 6-3V4l-6 3-6-3zm0 0v13m6-10v13" />
  ),
  layers: (
    <>
      <path d="M12 3 3 7.5 12 12l9-4.5z" />
      <path d="m3 12 9 4.5 9-4.5" />
      <path d="m3 16.5 9 4.5 9-4.5" />
    </>
  ),
  file: (
    <>
      <path d="M13 3H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2V11z" />
      <path d="M13 3v8h8M7.5 15h9M7.5 18h6" />
    </>
  ),
  /** 「在页内打开」：左侧文档 + 右侧展开箭头（区别于全屏 / 外部链接） */
  'open-inline': (
    <>
      <path d="M4 4.5h8.5v15H4z" />
      <path d="M13.5 12h7m-3.2-3.2L20.5 12l-3.2 3.2" />
    </>
  ),
  sun: (
    <>
      <circle cx="12" cy="12" r="4" />
      <path d="M12 3v2M12 19v2M3 12h2M19 12h2M5.6 5.6 7 7M17 17l1.4 1.4M18.4 5.6 17 7M7 17l-1.4 1.4" />
    </>
  ),
  moon: <path d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8z" />,
  code: <path d="m9 18-6-6 6-6m6-2-4 16m10-8-6 6-6-6" />,
  chat: (
    <>
      <path d="M20 11.5a8 8 0 0 1-8 8H5l-3 3V11.5a9 9 0 0 1 18 0Z" />
      <path d="M7 11h.01M11 11h.01M15 11h.01" strokeWidth="3" />
    </>
  ),
  /** AI 设置（2026-11-15）：两根滑杆 + 两个旋钮，与面板里「配置」按钮同语义 */
  sliders: (
    <>
      <path d="M3 7h11M18 7h3M3 17h3M10 17h11" />
      <circle cx="16" cy="7" r="2" />
      <circle cx="8" cy="17" r="2" />
    </>
  ),
  /** AI 分析（2026-11-15）：四角星，与事件页「AI 分析」按钮同一形状 */
  spark: (
    <>
      <path d="M9.6 2.8c.4 3.8 2.7 6.1 6.5 6.5-3.8.4-6.1 2.7-6.5 6.5-.4-3.8-2.7-6.1-6.5-6.5 3.8-.4 6.1-2.7 6.5-6.5Z" />
      <path d="M17.6 14.8c.18 1.5 1.1 2.42 2.6 2.6-1.5.18-2.42 1.1-2.6 2.6-.18-1.5-1.1-2.42-2.6-2.6 1.5-.18 2.42-1.1 2.6-2.6Z" />
    </>
  ),
  /**
   * 回收站（2026-11-25 用户拍板）：垃圾桶 = 唯一无歧义的「已删待恢复」意象。
   * ⚠ 不要退回 database（与「数据源」同形），也不要用 x-circle（那是「失败/错误」语义）。
   */
  trash: (
    <>
      <path d="M4 6.5h16" />
      <path d="M9.5 6.5V4.2h5v2.3" />
      <path d="M6.6 6.5l.75 12.6a2 2 0 0 0 2 1.9h5.3a2 2 0 0 0 2-1.9l.75-12.6" />
      <path d="M10.4 10.5v6.6M13.6 10.5v6.6" />
    </>
  ),
  /*
   * ── 记忆管理 V2 影子页（2026-12-29）追加 ──
   * 只增不改：既有图标名与路径一律不动。追加项与 demo 的 symbol 表同语义，
   * 统一 24 视框 + currentColor 描边，尺寸仍由 `.ki-icon` / `.ki-icon--sm` 控制。
   */
  history: (
    <>
      <path d="M3 12a9 9 0 1 0 3-6.7" />
      <path d="M3 4v5h5" />
      <path d="M12 7v5l3 2" />
    </>
  ),
  link: (
    <>
      <path d="M10 13a5 5 0 0 0 7 0l3-3a5 5 0 0 0-7-7l-1 1" />
      <path d="M14 11a5 5 0 0 0-7 0l-3 3a5 5 0 0 0 7 7l1-1" />
    </>
  ),
  pause: <path d="M8 5v14M16 5v14" />,
  play: <path d="M7 4.5v15l12-7.5z" />,
  plus: <path d="M12 5v14M5 12h14" />,
  download: <path d="M12 3v12m0 0 4.5-4.5M12 15l-4.5-4.5M4 17v2a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-2" />,
  copy: (
    <>
      <rect x="9" y="9" width="11" height="11" rx="2" />
      <path d="M5 15V5a2 2 0 0 1 2-2h8" />
    </>
  ),
  hash: <path d="M4 9h16M4 15h16M10 3 8 21M16 3l-2 18" />,
  fingerprint: (
    <>
      <path d="M4 13v-1a8 8 0 0 1 16 0v2" />
      <path d="M6.5 12a5.5 5.5 0 0 1 11 0v4" />
      <path d="M9 12a3 3 0 0 1 6 0v5" />
      <path d="M12 12v6" />
    </>
  ),
  ellipsis: <path d="M6 12h.01M12 12h.01M18 12h.01" strokeWidth="3" />,
  'circle-help': (
    <>
      <circle cx="12" cy="12" r="9" />
      <path d="M9.6 9.4a2.5 2.5 0 1 1 3.6 2.2c-.7.4-1.2 1-1.2 1.9" />
      <path d="M12 17h.01" />
    </>
  ),
  brain: (
    <>
      <path d="M9.5 4.5A3 3 0 0 0 6.5 7.5v1a3 3 0 0 0 0 6v1a3 3 0 0 0 3 3h1.5v-14z" />
      <path d="M14.5 4.5a3 3 0 0 1 3 3v1a3 3 0 0 1 0 6v1a3 3 0 0 1-3 3H12v-14z" />
    </>
  ),
  'chevron-down': <path d="m6 9 6 6 6-6" />,
  'chevron-right': <path d="m9 6 6 6-6 6" />,
  'list-filter': <path d="M3 5h18M6 12h12M9 19h6" />,
  'notebook-pen': (
    <>
      <path d="M13 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-7" />
      <path d="M3 7h3M3 11h3M3 15h3" />
      <path d="m20.4 4.6-6 6-.9 2.9 2.9-.9 6-6z" />
    </>
  ),
  globe: (
    <>
      <circle cx="12" cy="12" r="9" />
      <path d="M12 3a14 14 0 0 0 0 18 14 14 0 0 0 0-18" />
      <path d="M3 12h18" />
    </>
  ),
  workflow: (
    <>
      <rect x="3" y="3" width="8" height="8" rx="2" />
      <path d="M7 11v4a2 2 0 0 0 2 2h4" />
      <rect x="13" y="13" width="8" height="8" rx="2" />
    </>
  ),
  'git-compare': (
    <>
      <circle cx="18" cy="18" r="3" />
      <circle cx="6" cy="6" r="3" />
      <path d="M13 6h3a2 2 0 0 1 2 2v7" />
      <path d="M11 18H8a2 2 0 0 1-2-2V9" />
    </>
  ),
  flask: (
    <>
      <path d="M14 3v6a2 2 0 0 0 .4 1.2l4.8 8.4A2 2 0 0 1 17.4 21H6.6A2 2 0 0 1 4.8 18.6l4.8-8.4A2 2 0 0 0 10 9V3" />
      <path d="M8.5 3h7" />
      <path d="M7 15h10" />
    </>
  ),
  lock: (
    <>
      <rect x="4" y="10" width="16" height="11" rx="2" />
      <path d="M8 10V7a4 4 0 0 1 8 0v3" />
    </>
  ),
  eye: (
    <>
      <path d="M2.5 12S6 5.5 12 5.5 21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12Z" />
      <circle cx="12" cy="12" r="3" />
    </>
  ),
  'shield-check': (
    <>
      <path d="M12 3l7 3v5c0 5-3.4 8.3-7 9.5C8.4 19.3 5 16 5 11V6z" />
      <path d="m9 12 2 2 4-4" />
    </>
  ),
  // 会话记忆流程预览（REQ-20261230-001）：沿用已确认原型的图标语义
  power: <path d="M12 2v10M6 5a9 9 0 1 0 12 0" />,
  bolt: <path d="M14 2 4 14h7l-1 8L20 10h-7z" />,
  send: <path d="M22 2 2 10l8 4 4 8zM10 14 22 2" />,
  filter: <path d="M3 4h18l-7 9v6l-4 2v-8z" />,
  compare: <path d="M4 7h16l-4-4M20 17H4l4 4" />,
  archive: <path d="M3 4h18v5H3zM5 9v11h14V9m-9 5h4" />,
  tag: (
    <>
      <path d="M3 3h9l10 10-9 9L3 12z" />
      <circle cx="8" cy="8" r="1" />
    </>
  ),
};

export type IconName = keyof typeof PATHS;

export function Icon({ name, className = 'ki-icon' }: { name: string; className?: string }): JSX.Element | null {
  const path = PATHS[name];
  if (!path) return null;
  return (
    <svg className={className} viewBox="0 0 24 24" aria-hidden="true">
      {path}
    </svg>
  );
}
