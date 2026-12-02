/**
 * tasks-nav-running.test.mjs —— 侧栏「后台任务」运行中标记的静态守卫（REQ-20261202-003）
 *
 * 背景：2026-12-02 用户反馈「顶部提示后台任务在运行，但侧边栏那，后台任务没有亮红点」。
 * 排查结论是**功能从未实现**（不是回归）：`renderNavItem` 当时只有「AI 对话生成中」一条
 * 标记路径，`NAV_OPS` 的 `/tasks` 没有任何 notice / badge 渲染。
 *
 * 本项目 web 侧没有组件测试环境，沿用 `sidebar-nav-groups.test.mjs` 的静态断言写法。
 * 锁四件事（判据写错、接错项、配错色，任一都会静默出错且很难被肉眼发现）：
 *   1) **判据口径**：只认 `activeTasks.length > 0`（= queued / running），且只挂在 `/tasks`；
 *   2) **不误亮**：`phase === 'indexing'` 与 failed / partial 不参与该标记（终态归顶栏徽标）；
 *   3) **配色语义**：用 primary 而非 danger —— danger 在侧栏已被「事件」红点占用；
 *   4) **降级与窄轨**：reduced-motion 下停动画、窄轨里 margin 归零。
 *
 * 运行：cd web && npm test
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const webRoot = fileURLToPath(new URL('..', import.meta.url));
const shellSrc = readFileSync(path.join(webRoot, 'src/layouts/AppShell.tsx'), 'utf8');
const cssSrc = readFileSync(path.join(webRoot, 'src/styles/ki.css'), 'utf8');

/** 切出 `renderNavItem` 函数体（到 `const [searchParams` 之前） */
function navItemBlock() {
  const start = shellSrc.indexOf('const renderNavItem = (item: NavItem): JSX.Element => {');
  assert.notEqual(start, -1, 'AppShell.tsx 缺少 renderNavItem');
  const end = shellSrc.indexOf('const [searchParams, setSearchParams] = useSearchParams();', start);
  assert.notEqual(end, -1, 'renderNavItem 之后找不到 searchParams 声明，切片边界失效');
  return shellSrc.slice(start, end);
}

/**
 * 取某类的**主规则块**（含 background 的那条）。
 * 不能直接取第一个匹配：`@media (prefers-reduced-motion)` 里的
 * `.ki-nav-item__running { animation: none; }` 在源码中排在前面。
 */
function mainRule(cls) {
  const blocks = [...cssSrc.matchAll(new RegExp(`\\.${cls} \\{[^}]*\\}`, 'g'))].map((m) => m[0]);
  const rule = blocks.find((b) => b.includes('background:'));
  assert.ok(rule, `ki.css 缺少 .${cls} 主规则（含 background）`);
  return rule;
}

describe('侧栏「后台任务」运行中标记（REQ-20261202-003）', () => {
  it('判据复用顶栏同一份 activeTasks，且只挂在 /tasks 项', () => {
    const block = navItemBlock();
    assert.ok(
      block.includes("item.to === '/tasks' && activeTasks.length > 0"),
      '标记必须由 activeTasks（queued / running）驱动并绑定 /tasks —— 不要另起一套判据或改查接口',
    );
  });

  it('运行中点无文字无数字，并有无障碍标签', () => {
    const block = navItemBlock();
    assert.ok(block.includes('ki-nav-item__running'), 'renderNavItem 未渲染 .ki-nav-item__running');
    assert.ok(block.includes('aria-label="有后台任务在运行"'), '红点必须有无障碍标签');
    // 点内不得输出文字 / 计数（{taskRunning ? ... : null} 之间只能是空 span）
    const el = block.slice(block.indexOf('ki-nav-item__running'), block.indexOf('</Link>'));
    assert.ok(!/\{activeTasks|activeTasks\.length\}/.test(el), '标记内不得输出任务数量');
  });

  it('索引整理中 / 终态不参与该标记（归顶栏徽标，避免同一异常两处红）', () => {
    const block = navItemBlock();
    const judging = block.slice(block.indexOf('const taskRunning'), block.indexOf('const active'));
    assert.ok(!/indexing/.test(judging), 'phase=indexing 时文档已可用，不得据此点亮侧栏');
    for (const state of ['failed', 'partial', 'cancelled', 'unknown']) {
      assert.ok(
        !new RegExp(`['"]${state}['"]`).test(judging),
        `${state} 属"要人处理"，由顶栏徽标承担，不得混入侧栏运行中标记`,
      );
    }
  });

  it('配色用 primary，不用 danger（danger 已被「事件」红点占用）', () => {
    const rule = mainRule('ki-nav-item__running');
    assert.match(rule, /background:\s*var\(--ki-color-primary\)/, '运行中标记必须是 primary 语义');
    assert.ok(!/--ki-color-danger/.test(rule), 'danger 是「事件」红点的语义（需要人处理），不得复用');

    const notice = mainRule('ki-nav-item__notice');
    assert.match(notice, /--ki-color-danger/, '「事件」红点应保持 danger —— 反向锁，防有人"统一配色"时改坏');
  });

  it('复用 busy 点的脉冲动画，且 reduced-motion 下静止', () => {
    const rule = mainRule('ki-nav-item__running');
    assert.match(rule, /animation:\s*ki-nav-busy/, '应复用既有 ki-nav-busy 节奏，不要另造一套 keyframes');
    const reduced = cssSrc.match(/@media \(prefers-reduced-motion: reduce\) \{ \.ki-nav-item__busy[^}]*\}/)?.[0] ?? '';
    assert.ok(
      reduced.includes('.ki-nav-item__running'),
      'prefers-reduced-motion 降级必须同时覆盖运行中点',
    );
  });

  it('窄轨（≤959px）下脱离 flex 流，不挤偏图标（实测过 3.5px 错位）', () => {
    const mediaAt = cssSrc.indexOf('@media (max-width: 959px)');
    assert.ok(mediaAt > 0, 'ki.css 缺少窄轨媒体查询');
    const narrow = cssSrc.slice(mediaAt);
    assert.match(
      narrow,
      /\.ki-nav-item__notice,\s*\.ki-nav-item__running \{[^}]*position: absolute/,
      '窄轨 gap:0 + center 下，行内点会把图标从 26.5 挤到 23（与其余项错位），必须绝对定位',
    );
    assert.ok(narrow.includes('.ki-nav-item { position: relative; }'), '绝对定位须有定位上下文');
  });
});