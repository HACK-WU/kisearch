/**
 * wiki-mutex.ts —— wiki 回写与数据源同步的**互斥校验**（REQ-20261204-001 · S-05）
 *
 * 背景：同一个 scope 的 wiki 目录，两个功能对它的处置**相反**——
 *   · 目录同步清理（`import --prune`）：删 wiki 镜像文件（不删会被下次导入导回来）
 *   · 数据源 prune（`datasource-prune`）：强制不删（真相源在仓库外）
 * 同时配置会让同一批文件在不同流程里被两种规则处理，产生「删了又被建回来」或
 * 「该删的没删」的隐式冲突。
 *
 * 因此二者**双向互斥**，且两向都 fail-loud：
 *   · 先有数据源 → 后配 wikiSync   → 启动失败 CONFIG_FIELD_INVALID
 *   · 先有 wikiSync → 后配数据源   → ADD_DATASOURCE_CONFLICT
 *
 * ★ 为什么不做运行时择一（静默降级）：2026-11-12 那个 bug 的形态就是静默忽略配置——
 *   用户在 config 里配了 wikiSync.sourceDir，实际被 `source` 块覆盖，界面显示保存成功、
 *   自己仓库里毫无变化。互斥必须在**写入那一刻**失败，不能等运行时才发现。
 */

import fs from 'fs';
import path from 'path';
import type { KiConfig } from './config.js';
import { getScopeWikiSync } from './config.js';
import { getKbDir } from './scope.js';

/**
 * 数据源登记文件名。**不 import `datasource.js`**：那里经 `import.js` 拖入整条导入链路，
 * 而本模块会被 `datasource.js` 反向依赖（`writeDataSource` 里校验），
 * 直接引用会形成 `datasource → wiki-mutex → datasource` 循环。
 * 该常量是稳定契约（`datasource.ts` 的 `DATASOURCE_FILE` 同值），此处内联并注明来源。
 */
const DATASOURCE_FILE = 'datasource.json';

export interface WikiMutexConflict {
  code: string;
  message: string;
  /** 冲突对方：wikiSync / datasource */
  conflictWith: 'wikiSync' | 'datasource';
  /** wiki 回写目录（conflictWith=wikiSync 时给出，便于用户定位要移除哪段配置） */
  wikiSourceDir?: string;
}

/**
 * 该 scope 的 wikiSync 是否「可用」——与 `resolveWikiRootDir` 同口径：
 * `enabled !== false` 且 `sourceDir` 非空。
 *
 * 注意：`enabled: false` 但有 `sourceDir` **不算**可用（用户已显式关闭）；
 * 有 `wikiSync` 但 `sourceDir` 为空同样不算（写回不会发生）。
 */
export function hasUsableWikiSync(scope: string, config: KiConfig): boolean {
  const wikiSync = getScopeWikiSync(config, scope);
  return wikiSync?.enabled !== false && Boolean(wikiSync?.sourceDir?.trim());
}

/**
 * 该 scope 是否已登记数据源（只判文件是否存在，不解析内容）。
 *
 * 取不到数据目录（scope 名非法 / 配置不可读）时返回 `false`——**宁可漏拦一次，
 * 也不冤枉一个正常 scope**：scope 名非法会由调用链自己的校验报错，
 * 这里重复报一条「配置冲突」只会误导用户去删数据源。
 */
export function hasDatasource(scope: string): boolean {
  try {
    return fs.existsSync(path.join(getKbDir(scope), DATASOURCE_FILE));
  } catch {
    return false;
  }
}

/**
 * 双向互斥校验。
 *
 * @param direction
 *   `'datasource-first'`：要写 wikiSync，检查是否已有数据源（配置加载期用）
 *   `'wiki-first'`：要写数据源，检查是否已有可用 wikiSync（写数据源时用）
 * @returns null = 无冲突
 */
export function checkWikiDatasourceMutex(
  scope: string,
  config: KiConfig,
  direction: 'wiki-first' | 'datasource-first',
): WikiMutexConflict | null {
  if (direction === 'wiki-first') {
    // 要写数据源：已有可用的 wiki 回写 → 拒
    if (!hasUsableWikiSync(scope, config)) return null;
    const sourceDir = getScopeWikiSync(config, scope)?.sourceDir ?? '';
    return {
      code: 'ADD_DATASOURCE_CONFLICT',
      conflictWith: 'wikiSync',
      wikiSourceDir: sourceDir,
      message: `该知识库已开启 wiki 回写（sourceDir: ${sourceDir}），不能再配置数据源同步。`
        + `请先关闭 wiki 回写（移除 scopes.${scope}.wikiSync）后重试。`,
    };
  }
  // 要写 wikiSync：已有数据源 → 拒
  if (!hasDatasource(scope)) return null;
  return {
    code: 'WIKI_SYNC_DATASOURCE_CONFLICT',
    conflictWith: 'datasource',
    message: '与数据源同步不能同时配置：该知识库已配置数据源。'
      + '请先删除数据源配置后再开启 wiki 回写。',
  };
}