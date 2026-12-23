/**
 * scopeReadonly.ts —— 只读 scope 的前端文案与派生工具（REQ-20261029-001 / REQ-20261222-001）
 *
 * 文案集中在此，避免 6 处界面各写一份后漂移（尤其"导入与数据源同步仍可更新"这句
 * 最容易漏——漏了用户会认为功能坏了：只读库文档数居然还会涨）。
 *
 * 只读原因（`readonlyReason`，由后端 scope list 下发）：
 * - `'datasource'` → 配置了数据源自动锁定：数据源存在期间**禁止解除**，
 *   出路是「先移除数据源，再手动解除只读或配置 wiki 回写」；
 * - `'manual'` / 缺省（旧版 daemon） → 手工只读名单：给出 `ki scope readonly <scope> --off`。
 */

/** 只读原因（与后端 `scopeReadonlyReason` 同口径） */
export type ScopeReadonlyReason = 'datasource' | 'manual';

/** 解除方式（提示条与 title 共用）：按原因分流，数据源锁定不出 `--off` 命令 */
export function scopeReadonlyUnlockHint(scope: string, reason?: ScopeReadonlyReason): string {
  if (reason === 'datasource') {
    return `先移除数据源（ki datasource remove --scope ${scope} --yes）；移除后可手动解除只读，或配置 wiki 回写自动解除`;
  }
  if (reason === undefined) {
    return '请先确认该库是否配置了数据源：数据源锁定需先移除数据源；手工只读可执行解除命令';
  }
  return `ki scope readonly ${scope} --off`;
}

/** 徽标 / 图标 hover 说明 */
export function scopeReadonlyTitle(scope: string, reason: ScopeReadonlyReason = 'manual'): string {
  if (reason === 'datasource') {
    return `只读知识库（配置了数据源）：禁止人工与 AI 逐条写入；ki import 与数据源同步仍可更新。解除：${scopeReadonlyUnlockHint(scope, reason)}`;
  }
  return `只读知识库：禁止人工与 AI 逐条写入；ki import 与数据源同步仍可更新。解除：${scopeReadonlyUnlockHint(scope, reason)}`;
}

/** 页面顶部提示条正文（上传导入 / 知识写入共用） */
export function scopeReadonlyNotice(scope: string, reason?: ScopeReadonlyReason): string {
  if (reason === 'datasource') {
    return `该库配置了数据源，数据源存在期间为只读：禁止人工与 AI 写入。更新请走数据源同步或 ki import；解除：${scopeReadonlyUnlockHint(scope, reason)}`;
  }
  if (reason === undefined) {
    // 原因未知（旧版 daemon / 缓存未刷新）：不输出可能必然失败的 --off 命令
    return '该库为只读：禁止人工与 AI 写入。更新请走数据源同步或 ki import；如需解除只读，请先确认该库是否配置了数据源。';
  }
  return `该库为只读：禁止人工与 AI 写入。更新请走数据源同步或 ki import；解除：${scopeReadonlyUnlockHint(scope, reason)}`;
}

/** 进行中任务的补充说明（避免"只读了怎么还在变"的困惑） */
export const SCOPE_READONLY_INFLIGHT_HINT = '进行中的导入会继续完成，完成后不再接受新任务。';

/** 置灰按钮的 title（触屏无 hover，故页面提示条同时给出原因） */
export const SCOPE_READONLY_BLOCKED_HINT = '该知识库为只读，无法执行此操作';
