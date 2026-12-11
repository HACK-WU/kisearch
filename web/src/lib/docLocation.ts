/**
 * docLocation.ts —— 「在知识目录中定位此文档」的入口契约（纯逻辑，零组件依赖）
 *
 * 抽屉头部的 group 路径点一下就回浏览页并定位到当前文档：目标 URL 与浏览页深链接
 * 是**同一份契约**（`lib/browseUrl.ts::browseSearch`，读取侧见 `BrowsePage` 的
 * `directTarget` effect）。本模块只补两件浏览页不知道的事：
 *   1) 这一步到底该不该给入口 —— 根散文件没有路径段，空 group 没有可定位节点；
 *   2) 把 scope / group / module / member 组装成可直接交给路由的 href。
 *
 * 不新建路由、不新建跳转机制：左树展开、组选中、页内打开都归 BrowsePage。
 */
import { browseSearch } from './browseUrl';
import { groupPathSegment, isRootGroup } from './rootGroup';

export interface DocLocationTarget {
  scope: string;
  /** 文档名（= Relation） */
  module: string;
  /** Group 原始键（根散文件是 `__root__`，不是展示名） */
  group?: string;
  /** 来源库（视图模式下必传）：缺了会在同名多库时 409，不能静默挑一个 */
  member?: string;
}

/**
 * 能否在知识目录里定位到这篇文档。
 *
 * 三个条件都是硬性的：缺 `scope` / `module` 就不构成文档目标（`browseSearch` 同口径）；
 * group 路径段为空时目录里没有落点（根散文件与空 group 都在此归零）。
 */
export function canLocateDoc(target: DocLocationTarget | null | undefined): boolean {
  if (!target) return false;
  if (!target.scope || !target.module) return false;
  return Boolean(groupPathSegment(target.group));
}

/**
 * 抽屉头部「定位」入口的 href；不能定位时返回 `null`，调用方据此退回纯文本。
 *
 * 复用 `browseSearch` 而不是手拼查询串：参数名与读取侧同源，也顺带拿到 `member`
 * 的写出（视图模式一次读对正文，不必等 409 再猜）。
 */
export function docLocationHref(target: DocLocationTarget | null | undefined): string | null {
  if (!target || !canLocateDoc(target)) return null;
  const search = browseSearch(
    { scope: target.scope, group: target.group as string, module: target.module, member: target.member },
    false,
  );
  return search ? `/browse?${search}` : null;
}

export interface DocDirectoryTarget extends DocLocationTarget {
  /**
   * 当前顶栏 scope（视图模式下是视图名）；缺省 = `scope`。
   *
   * 为什么需要它：治理页 / 检索页传进来的 `scope` 是**文档真实所属库**（正文要从那里读），
   * 而顶栏可能是聚合视图。只按 `scope` 排链接，会在视图上下文里悄悄把用户切到单库。
   */
  navigationScope?: string;
}

/**
 * 抽屉头部「回知识目录」的 href（视图感知）。
 *
 * 两种调用形态都要支持，否则视图上下文会被切库：
 * - 浏览页 / 对话：`scope` 已是导航值（视图名），`member` 是来源库；
 * - 治理页 / 检索页：`scope` 是真实库，`navigationScope` 才是顶栏值。
 * 统一判据「导航值 ≠ 真实库 ⇒ 视图」；视图下 group 必须补成树路径 `${库}/${组}`
 * （`lib/viewBuckets.ts::decodeGroupPath` 的反向口径），否则浏览页定位不到该组。
 * 根散文件在视图树里就是**裸库名节点**，因此补成 `member` 而不是 `${member}/__root__`。
 */
export function docDirectoryHref(target: DocDirectoryTarget | null | undefined): string | null {
  if (!target) return null;
  const navigationScope = target.navigationScope || target.scope;
  const readingScope = target.member ?? target.scope;
  const inView = Boolean(navigationScope) && Boolean(readingScope) && navigationScope !== readingScope;
  const group = !target.group
    ? target.group
    : !inView
      ? target.group
      : isRootGroup(target.group)
        ? readingScope
        // 幂等：个别调用方（检索页老数据）的 group 可能已是树路径，重复前缀会拼出 `库/库/组`
        : target.group.startsWith(`${readingScope}/`)
          ? target.group
          : `${readingScope}/${target.group}`;
  return docLocationHref({
    scope: navigationScope,
    module: target.module,
    group,
    member: inView ? readingScope : undefined,
  });
}
