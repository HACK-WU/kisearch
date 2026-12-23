/**
 * wikiSyncColumn.ts —— 总览主表「Wiki 回写」列（第 8 列）的纯渲染模型（REQ-20261223-001）
 *
 * 为什么抽纯函数：
 *   1) 状态口径必须与 `describeWikiSync` 同源（`tone` 只认它），这里不重新判「能不能回写」；
 *   2) 单元格显示（已开启 → 路径缩略；未开启 → 「未开启」；旧 daemon → `—`）与
 *      hover/按钮态（是否可点「一键开启」、置灰原因）要能被单测锁死。
 *
 * ★ 权限只认「管理员本人」：`isAdmin` 由 authContext 按 `source === 'local'` 或
 *   `user.role === 'admin'` 算出；**不看 `can('ops.write')`** —— Token 身份不该看到入口。
 */
import { describeWikiSync, type WikiSyncLike } from './resourcesPage';

export type WikiColumnTone = 'ok' | 'warn' | 'muted';

export interface WikiColumnModel {
  tone: WikiColumnTone;
  /** 单元格可见文案：路径（缩略由 CSS 省略） / 未开启 / `—` / ⚠ 无可用目录 */
  label: string;
  /** 单元格 title（hover 给完整路径 / 来源 / 原因） */
  title: string;
  /** 是否为「已开启且可用」的路径展示态（样式复用路径缩略） */
  showPath: boolean;
  /** 是否显示行内「一键开启」按钮 */
  showEnableButton: boolean;
  /** 按钮是否禁用（有数据源 / 只读数据源 / 非管理员等不可点） */
  enableDisabled: boolean;
  /** 按钮禁用时的 hover 原因 */
  enableDisabledReason?: string;
  /** 不需要按钮但需要说明时（如非管理员）给 title 用 */
  note?: string;
}

export interface WikiColumnInput {
  ws: WikiSyncLike | null | undefined;
  /** 当前身份是否管理员本人（local-admin 或 admin 会话） */
  isAdmin: boolean;
  /** 该 scope 是否已登记数据源（与 wiki 回写互斥） */
  hasDatasource: boolean;
}

/**
 * 第 8 列渲染模型。
 *
 * 状态四态沿用 `describeWikiSync`（与第二张表 / 资源页同一口径），只在「未开启」时
 * 叠加管理员一键开启入口：
 *   - 非管理员：只有状态，无按钮（note 说明仅管理员可操作）
 *   - 管理员 + 有数据源：按钮置灰 + 原因（互斥）
 *   - 管理员 + 无数据源：可点「一键开启」
 */
export function wikiColumnModelOf(input: WikiColumnInput): WikiColumnModel {
  const { ws, isAdmin, hasDatasource } = input;
  const copy = describeWikiSync(ws);

  // 旧 daemon 无 wikiSync 字段：沿用 describeWikiSync 的 `—`，不误显示「未开启」
  if (!ws) {
    return {
      tone: copy.tone,
      label: '—',
      title: copy.title,
      showPath: false,
      showEnableButton: false,
      enableDisabled: false,
    };
  }

  // ① 已显式配置 wikiSync.sourceDir：显示路径缩略，hover 完整路径
  if (ws.writableFrom === 'wiki-sync' && ws.writableDir) {
    return {
      tone: copy.tone,
      label: ws.writableDir,
      title: `可回写（来源：wikiSync.sourceDir）→ ${ws.writableDir}`,
      showPath: true,
      showEnableButton: false,
      enableDisabled: false,
    };
  }

  // ② 开关开着但落点来自导入源：仍显示路径，hover 说明来源差异（沿用 describeWikiSync）
  if (ws.writableDir && ws.enabled) {
    return {
      tone: copy.tone,
      label: ws.writableDir,
      title: `可回写（落点来自导入源）：${ws.writableDir}`,
      showPath: true,
      showEnableButton: false,
      enableDisabled: false,
    };
  }

  // ③ 开关开着但无可用目录
  if (ws.enabled) {
    return {
      tone: copy.tone,
      label: '⚠ 无可用目录',
      title: copy.title,
      showPath: false,
      showEnableButton: false,
      enableDisabled: false,
    };
  }

  // ④ 未开启：管理员可一键开启；有数据源互斥置灰；非管理员不显示入口
  if (!isAdmin) {
    return {
      tone: copy.tone,
      label: '未开启',
      title: copy.title,
      showPath: false,
      showEnableButton: false,
      enableDisabled: false,
      note: '仅管理员账号或本机登录可开启',
    };
  }
  if (hasDatasource) {
    return {
      tone: copy.tone,
      label: '未开启',
      title: copy.title,
      showPath: false,
      showEnableButton: true,
      enableDisabled: true,
      enableDisabledReason: '该知识库已配置数据源，与 Wiki 回写互斥：请先删除数据源后再开启',
    };
  }
  return {
    tone: copy.tone,
    label: '未开启',
    title: copy.title,
    showPath: false,
    showEnableButton: true,
    enableDisabled: false,
  };
}
