/**
 * governance-events-toolbar.test.mjs —— 事件页工具条布局 / 列表排序 / 已收口样式
 *
 * web 单测不渲染 React（无 jsdom），沿用仓库既有做法做**源码契约断言**。
 * 2026-12-30（事件 #30）起布局口径：页头只剩页级入口（左视图切换 / 右导入导出+新建），
 * 范围 / 计数 / 搜索 / 筛选 / 批量 / 刷新收进左栏 `.gov-pane__filters`；
 * 列表行按 demo 对齐（#编号 / 类型 / 阶段 / 时间，2 行标题，收口只降文字不铺灰底）。
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const webRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(webRoot, rel), 'utf-8');

const page = read('src/pages/EventsPage.tsx');
const css = read('src/styles/governance.css');

/** 页头（事件 #30）：only 两组页级入口 —— 左视图切换、右导入导出 + 新建 */
const headerStart = page.indexOf('<header className="gov-head gov-head--events">');
const headerEnd = page.indexOf('</header>', headerStart);
const header = page.slice(headerStart, headerEnd);
/**
 * 左栏工具区（事件 #30）：范围 / 计数 / 搜索 / 类型 / 状态 / 排序 / 批量 / 刷新
 * 全部收进左侧列表顶部（`.gov-pane__filters`），范围止于未读提示带之前。
 */
const filtersStart = page.indexOf('<div className="gov-pane__filters">');
const filtersSection = page.slice(filtersStart, page.indexOf('gov-pane__unread', filtersStart));

describe('① 页头：左侧视图切换、右侧导入导出与新建（事件 #30）', () => {
  it('「事件列表 / 事件类型」在页头内、排在导入导出与新建事件之前', () => {
    assert.match(header, /事件列表/);
    assert.match(header, /事件类型/);
    assert.ok(header.indexOf('事件列表') < header.indexOf('EventPackActions'), '视图切换应在导入导出左侧');
    assert.ok(header.indexOf('事件列表') < header.indexOf('＋ 新建事件'), '视图切换应在新建事件左侧');
  });

  it('页头只剩页级入口：不再放过滤 / 搜索 / 范围 / 计数', () => {
    assert.doesNotMatch(header, /gov-head__filters/);
    assert.doesNotMatch(header, /gov-head__search/);
    assert.doesNotMatch(header, /ScopeRangePicker/);
    assert.doesNotMatch(header, /counts\.open/);
  });

  it('视图切换带分组语义（role=group + aria-label）', () => {
    assert.match(header, /role="group"[\s\S]{0,40}aria-label="视图"/);
  });

  it('导入 / 导出是页级入口：两种视图下都渲染（不再只挂 tab === list）', () => {
    assert.match(header, /<EventPackActions /);
    assert.doesNotMatch(header, /tab === ["']list["']\s*&&\s*<EventPackActions/);
  });
});

describe('② 左栏工具区：范围 / 计数 / 搜索 / 类型 / 状态 / 排序 / 批量 / 刷新（事件 #30）', () => {
  it('工具区落在左栏列表内（.gov-pane__filters），范围选择器在其中', () => {
    assert.match(page, /className="gov-pane__filters"/);
    assert.match(filtersSection, /<ScopeRangePicker/);
    assert.match(filtersSection, /compact/);
  });

  it('计数 / 搜索 / 批量 / 刷新都在左栏工具区', () => {
    assert.match(filtersSection, /className="gov-pane__stats"/);
    assert.match(filtersSection, /className="gov-pane__search"/);
    assert.match(filtersSection, /gov-pane__batch-toggle/);
    assert.match(filtersSection, /gov-pane__refresh/);
  });

  it('三个过滤器都在工具区内：类型 / 状态 / 排序', () => {
    const ddCount = (filtersSection.match(/<DropdownFilter/g) ?? []).length;
    assert.equal(ddCount, 3, `工具区应有 3 个下拉，实际 ${ddCount} 个`);
  });

  it('工具区只在事件列表分支内（事件类型页不渲染筛选）', () => {
    const typesAt = page.indexOf("tab === 'types' ? (");
    const filtersAt = page.indexOf('<div className="gov-pane__filters">');
    assert.ok(typesAt > 0 && filtersAt > typesAt, '工具区应在 types 分支之后的列表分支内');
  });
});

describe('③ 排序：默认降序，三种口径', () => {
  it('默认排序为「最近更新」降序（升级前后默认视图不变）', () => {
    assert.match(page, /useState<SortKey>\('updated-desc'\)/);
  });

  it('三个排序选项齐全且默认项排第一', () => {
    for (const label of ['最近更新', '最新创建', '最早创建']) {
      assert.match(page, new RegExp(`label: '${label}'`));
    }
    assert.match(page, /'updated-desc': '最近更新'/);
  });

  it('排序在已取回的当前页内重排，不改请求参数', () => {
    /*
     * 原意图：排序若进入 loadList 的依赖数组，会触发重新请求（后端无 sort 参数，纯浪费）。
     * 断言方式从"硬编码整个依赖数组"改成"提取数组再看是否含 sort"——
     * 硬编码会在每次新增合法依赖（如深链的 matchDeepLink）时误报。
     */
    const m = page.match(/const loadList = useCallback\(async \(\) => \{[\s\S]*?\}, \[([^\]]*)\]\);/);
    assert.ok(m, '未能定位 loadList 的依赖数组');
    const deps = m[1].split(',').map((s) => s.trim()).filter(Boolean);
    assert.ok(!deps.includes('sort'), `loadList 依赖不应包含 sort，实际=${deps.join(',')}`);
  });

  it('createdAt 缺失时回退到 updatedAt（老事件文件不整批沉底）', () => {
    assert.match(page, /e\.createdAt \?\? e\.updatedAt \?\? 0/);
  });

  it('第二行时间标签随排序键切换', () => {
    assert.match(page, /创建 \$\{relTime\(e\.createdAt \?\? e\.updatedAt\)\}/);
  });
});

describe('④ 已收口事件：只降文字、不铺灰底、不禁用（事件 #30 对齐 demo）', () => {
  it('列表行按 closedAt 打上 gov-ev--closed', () => {
    assert.match(page, /isClosed \? ' gov-ev--closed' : ''/);
    assert.match(page, /closedAt !== null && event\.closedAt !== undefined/);
  });

  it('收口行不再铺整块灰底（用户原话「关闭的要变暗，咋这么突出」；demo 只用 muted 文字）', () => {
    assert.doesNotMatch(css, /\.gov-ev--closed \{/);
    assert.match(css, /\.gov-ev--closed \.gov-ev__name \{[^}]*font-weight: 400/);
    assert.match(css, /\.gov-ev--closed \.gov-ev__name \{[^}]*--gov-closed-fg/);
  });

  it('选中的已收口行仍按选中态显示（标题主色；竖条由选中规则提供，不另写 box-shadow）', () => {
    assert.doesNotMatch(css, /\.gov-ev--closed\.gov-ev--active \{[^}]*box-shadow/);
    assert.match(css, /\.gov-ev--closed\.gov-ev--active \.gov-ev__name \{[^}]*--ki-color-primary/);
  });
});

describe('⑤ 下拉浮层：左侧按钮上的菜单向右展开', () => {
  it('.gov-dd__menu 左对齐（改用 right:0 会溢出视口左边界）', () => {
    assert.match(css, /\.gov-dd__menu \{[^}]*left: 0;/);
  });
});

describe('⑥ 默认「全部」+ 选中态写回 URL（2026-11-19）', () => {
  it('状态筛选默认「全部」：页头写着「已收口 N」却一条看不到会被当成事件丢了', () => {
    // 仍以「全部」为默认；唯一例外是总览「未收口」列带来的 `?status=open` 深链
    assert.match(page, /useState<Status>\(\(\) => \(searchParams\.get\('status'\) === 'open' \? 'open' : 'all'\)\)/);
  });

  it('左栏点选走统一的 selectEvent，把 id 写回 ?event=', () => {
    assert.match(page, /onClick=\{\(\) => selectEvent\(event\.id\)\}/);
    assert.match(page, /next\.set\('event', id\)/);
    // 点十次事件不该在浏览器历史里留十个台阶
    assert.match(page, /\}, \{ replace: true \}\);\s*\n\s*\}, \[setSearchParams\]\)/);
  });

  it('深链兜底只认进入页面时的参数，点选写回不再触发「可能已被删除」误报', () => {
    assert.match(page, /const entryDeepLink = useRef\(searchParams\.get\('event'\)\)\.current/);
    // 响应式读取会让「点选 → 写 URL → 兜底 effect 重跑」串成误报链
    assert.doesNotMatch(page, /deepLinkEvent/);
  });
});

describe('⑦ 列表行显示当前阶段（2026-11-19）', () => {
  it('类型徽标旁渲染阶段文字，已收口行挂 --closed 修饰', () => {
    assert.match(page, /gov-badge gov-ev__stage\$\{isClosed \? ' gov-ev__stage--closed' : ''\}/);
  });

  it('阶段名优先取接口下发的 stage，缺失时按 stageKey 从类型定义反查', () => {
    assert.match(page, /event\.stage\?\.name \?\? stageOfType\?\.name \?\? null/);
    assert.match(page, /t\?\.stages\.find\(\(s\) => s\.key === event\.stageKey\)/);
  });

  it('后端占位「(未知阶段)」不进列表（只会制造噪音）', () => {
    assert.match(page, /rawStageName !== '\(未知阶段\)'/);
  });

  it('阶段做成 demo 的浅绿胶囊（无描边：软底 + 圆点，不是带框按钮）', () => {
    const m = css.match(/\.gov-ev__stage \{([^}]*)\}/);
    assert.ok(m, '未能定位 .gov-ev__stage 规则');
    assert.doesNotMatch(m[1], /border:\s*1px/);
    assert.match(m[1], /padding: 2px 7px/);
    assert.match(m[1], /background: var\(--ki-color-primary-soft\)/);
    assert.match(m[1], /border-radius: 5px/);
  });

  it('已收口行的阶段退回弱色 + 浅底（不浮出一块主色）', () => {
    assert.match(css, /\.gov-ev__stage--closed \{ color: var\(--ki-color-text-muted\); background: var\(--ki-color-bg\); \}/);
  });
});

describe('⑧ 换库清理选中态（2026-11-19）', () => {
  it('scope 变化时清掉选中与 ?event=，并压掉深链告警', () => {
    assert.match(page, /lastRequestKey\.current === requestKey/);
    assert.match(page, /deepLinkWarned\.current = true;\s*\n\s*selectEvent\(null\);/);
  });

  it('深链找不到时区分「已删除」与「不在当前库」（别让人以为数据丢了）', () => {
    assert.match(page, /它可能已被删除，或不在当前知识库「\$\{cacheScope \?\? topScope\}」中/);
  });
});

describe('⑨ 深链兜底只判一次（2026-11-19 误报修复）', () => {
  /*
   * 真机 Bug：带 `?event=<已收口事件>` 进页面后切「未收口」，先把用户筛选弹回「全部」，
   * 再在「筛选刚切、列表还是旧的一份」的中间态上重判 → 误报「事件可能已被删除」。
   * 修法：判定做完就置 `deepLinkWarned`（找到也置），且不再自动放宽筛选。
   * 复现与证据见 `.debug/events-filter-deeplink-20261119/`。
   */
  /*
   * 取「判定入口 → 依赖数组」这整段，而不是固定长度切片：切片越界会把后面 effect 的
   * `setStatus(` 一起算进来，让「不改筛选」这条断言假红。
   */
  const effectStart = page.indexOf('if (!entryDeepLink || deepLinkWarned.current || events.length === 0) return;');
  const effectMatch = effectStart < 0
    ? null
    : page.slice(effectStart).match(/^[\s\S]*?\n\s*\}, \[([^\]]*)\]\);/);
  const effectBlock = effectMatch?.[0] ?? '';
  const effectDeps = (effectMatch?.[1] ?? '').split(',').map((s) => s.trim()).filter(Boolean);

  it('能定位深链兜底 effect', () => {
    assert.ok(effectStart >= 0, '未能定位深链兜底 effect 的判定入口');
    assert.ok(effectMatch, '未能从判定入口切到依赖数组结尾');
  });

  it('找到即终结：置位在「命中」判断之前，不只在报警时置位', () => {
    // 2026-11-20 起 matchDeepLink 多一个 isViewScope 入参（视图下 shortId 跨库撞号，只认 evt_ id）
    assert.match(
      effectBlock,
      /deepLinkWarned\.current = true;\s*\n\s*if \(matchDeepLink\(events, isViewScope \|\| isGrouped\)\) return;/,
    );
  });

  it('兜底不再改动筛选（旧实现在这里 setStatus 放宽到「全部」，会弹回用户刚选的那一档）', () => {
    assert.doesNotMatch(effectBlock, /setStatus\(/);
  });

  it('不随状态筛选重判（依赖数组不含 status）', () => {
    assert.ok(effectDeps.length > 0, '未能解析深链兜底 effect 的依赖数组');
    assert.ok(!effectDeps.includes('status'), `深链兜底依赖不应包含 status，实际=${effectDeps.join(',')}`);
  });
});

describe('⑩ 列表行改版：缩略 / 编号 / 刷新 / 撑满视口（2026-11-19，2026-12-30 对齐 demo）', () => {
  it('标题缩略 1 行（2026-12-30 用户反馈），完整标题走 title 属性', () => {
    assert.match(css, /\.gov-ev__name \{[^}]*-webkit-line-clamp: 1;/);
    assert.match(page, /className="gov-ev__name" title=\{event\.title\}/);
  });

  it('编号在 meta 行、正文显示 `#编号`（对齐 demo）；完整「事件 #N」留在 title / aria-label', () => {
    const metaStart = page.indexOf('className="gov-ev__meta"');
    assert.ok(metaStart > 0, '未能定位 gov-ev__meta');
    const metaBlock = page.slice(metaStart, page.indexOf('</div>', metaStart));
    assert.match(metaBlock, /className="gov-ev__id"/);
    assert.match(metaBlock, /#\{event\.shortId\}/);
    // 2026-11-20 起 title 追加「 · 库名」（视图下 shortId 各库独立计数，不加就无法区分）
    assert.match(page, /title=\{[^}]*`事件 #\$\{event\.shortId\}[^`]*`/);
    assert.match(page, /aria-label=\{`事件 #\$\{event\.shortId\}`\}/);
  });

  it('meta 行按 demo 顺序：#编号 → 类型 → 阶段 → 更新时间（时间推到行尾）', () => {
    const metaStart = page.indexOf('className="gov-ev__meta"');
    const metaBlock = page.slice(metaStart, page.indexOf('</div>', metaStart));
    const idAt = metaBlock.indexOf('gov-ev__id');
    const typeAt = metaBlock.indexOf('typeBadgeClass');
    const stageAt = metaBlock.indexOf('gov-ev__stage');
    const timeAt = metaBlock.indexOf('gov-ev__time');
    assert.ok(idAt >= 0, '缺 gov-ev__id');
    assert.ok(typeAt > idAt, '类型应在编号之后');
    assert.ok(stageAt > typeAt, '阶段应在类型之后');
    assert.ok(timeAt > stageAt, '更新时间应在最后');
    assert.match(css, /\.gov-ev__time \{[^}]*margin-left: auto/);
  });

  it('meta 项用 flex gap 分隔，不再插分隔点节点', () => {
    assert.doesNotMatch(page, /gov-ev__sep/, '列表行不再插分隔点（改 flex gap）');
    assert.doesNotMatch(css, /\.gov-ev__sep/, '分隔点样式同步删除');
    assert.match(css, /\.gov-ev__meta \{[^}]*gap: var\(--ki-space-2\)/);
  });

  it('图钉 / 星标 / 未读点不带额外右外边距（间距统一交给 meta 的 gap）', () => {
    assert.match(css, /\.gov-ev__pin \{ display: inline-flex; align-items: center; \}/);
    assert.match(css, /\.gov-ev__mark \{[^}]*align-items: center; color: var\(--gov-mark\)/);
  });

  it('刷新按钮同时刷列表与详情、在途禁用；请求序号丢弃过期响应（搜索与刷新并发不互相覆盖）', () => {
    assert.match(page, /gov-pane__refresh/);
    // 2026-11-20 起按钮 onClick 收敛成 refreshList（内部仍是「刷列表 → 有选中再刷详情」）
    assert.match(page, /onClick=\{refreshList\}/);
    assert.match(page, /const refreshList = useCallback\(\(\): void => \{/);
    // 只刷列表会让人以为「刷了还是旧的」：列表标题变了、右栏还停在旧阶段
    assert.match(page, /if \(activeId\) await loadDetail\(activeId\);/);
    assert.match(page, /disabled=\{listLoading \|\| refreshing\}/);
    assert.match(page, /const seq = \+\+listSeq\.current;/);
    assert.match(page, /if \(seq !== listSeq\.current\) return;/);
    assert.match(page, /if \(seq === listSeq\.current\) setListLoading\(false\)/);
  });

  it('刷新也重读「任务计划」（2026-12-30）：detailReload 传进 EventPlanSection，按信号重拉', () => {
    const planSection = read('src/components/governance/event-detail/EventPlanSection.tsx');
    assert.match(page, /<EventPlanSection[\s\S]*?reloadSignal=\{detailReload\}[\s\S]*?\/>/);
    assert.match(planSection, /reloadSignal\?: number;/);
    assert.match(planSection, /const reloadSigRef = useRef\(reloadSignal\);/);
    assert.match(planSection, /if \(reloadSignal === reloadSigRef\.current\) return;/);
    assert.match(planSection, /reloadSigRef\.current = reloadSignal;\s*\n\s*void load\(\);/);
  });

  it('列表撑满视口靠 noscroll + flex 高度链，不再拿固定值估页头高度', () => {
    assert.match(page, /ki-content--noscroll/);
    assert.match(page, /gov-page--fill/);
    assert.match(css, /\.ki-content--noscroll \.gov-page--fill \{[^}]*flex: 1 1 auto/);
    assert.match(css, /\.ki-content--noscroll \.gov-page--fill \.gov-pane--list \{ height: 100%; \}/);
    // 三代固定预留（560 / min(760,100vh-220) / 100vh-200）都不得回到生效规则里
    assert.doesNotMatch(css, /max-height: min\(760px, calc\(100vh - 220px\)\)/);
    assert.doesNotMatch(css, /max-height: calc\(100vh - 200px\)/);
    assert.doesNotMatch(css, /\.gov-pane--list \{ position: sticky/);
  });

  it('切换事件列表 / 事件类型时下方卡片顶边对齐（同 6px 容器间距 + 页头到卡片 8px）', () => {
    assert.match(page, /gov-page gov-page--events/);
    assert.match(css, /\.ki-content-inner:has\(> \.gov-page--events\) \{ gap: 6px; \}/);
    assert.match(css, /\.gov-head--events \+ \.gov-card,[\s\S]*?margin-top: calc\(var\(--ki-space-2\) \* -1\)/);
  });

  it('「事件类型」视图与单列断点必须摘掉 noscroll（否则页面滚不动、下半页看不到）', () => {
    assert.match(page, /tab !== 'list' \|\| narrowLayout/);
    assert.match(page, /matchMedia\('\(max-width: 1080px\)'\)/);
  });

  it('右栏自己接管滚动，切事件后回顶（否则停在上一条位置像「点了没反应」）', () => {
    assert.match(css, /\.ki-content--noscroll \.gov-page--fill \.gov-pane--flat \{[^}]*overflow-y: auto/);
    assert.match(page, /el\.scrollTop = 0;/);
  });

  it('列表底部留白 16px（demo）、行间用 border-bottom 分隔、无置顶分组时首行也不留圆角', () => {
    assert.match(css, /\.gov-pane__list \{[^}]*padding: 0 var\(--ki-space-2\) var\(--ki-space-4\)/);
    assert.match(css, /\.gov-ev \{[^}]*border-bottom: 1px solid var\(--gov-line\)/);
    assert.doesNotMatch(css, /\.gov-ev \+ \.gov-ev \{ border-top/);
    assert.match(page, /gov-evgroup__count/);
  });
});
