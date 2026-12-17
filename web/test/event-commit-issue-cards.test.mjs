/**
 * event-commit-issue-cards.test.mjs —— 事件详情页 [6] 提交记录 / [7] Issue 列表（2026-12-15 · REQ-20261215-003）
 *
 * 数据链路：EventsPage 从 `detail.commits` / `detail.issues` 取数，删除走 `deleteEventIssue` → `run()` 成功后 `loadDetail`。
 * 无 jsdom，沿用仓库既有做法做源码契约断言，锁住这些容易回退的约定：
 *   1) 卡片位置：[1] 事件概要 → [6] 提交记录 → [7] Issue 列表 → [2] AI 分析；
 *   2) 无数据整卡不渲染，两卡默认折叠；
 *   3) 提交记录：地址 + 唯一分支 chip（分支可复制/新窗口打开，兼容 GitHub/GitLab）；按天分组、最新在上；
 *      每条 title 置顶（hover 蓝色下划线、点击展开完整信息）；下方相对时间 + hash 前 6 位（可复制）+ commit 跳转；
 *   4) Issue 列表：独立小卡片（带浅底）、卡头展示上报时间（createdAt）、卡头汇总；代码块黑色底 + 行号列 + 头部栏（路径 / 语言 / 复制路径 / 展开收起）；
 *      未解决默认展开，已解决 / 已拒绝默认折叠；复制的是去掉行号后缀的路径；
 *   5) 行内删除仅可写账号可见、二次确认（失焦 / Esc 恢复）、busy 禁用；
 *   6) 样式走 token / 作用域变量，不引入散落硬编码。
 *
 * 运行：cd web && npm run test
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const webRoot = fileURLToPath(new URL('..', import.meta.url));
const read = (rel) => fs.readFileSync(path.join(webRoot, rel), 'utf-8');

const commitCard = read('src/components/governance/event-detail/EventCommitCard.tsx');
const issueCard = read('src/components/governance/event-detail/EventIssueCard.tsx');
const types = read('src/components/governance/event-detail/types.ts');
const api = read('src/api/governanceApi.ts');
const page = read('src/pages/EventsPage.tsx');
const css = read('src/styles/governance.css');

describe('① 卡片位置与真实数据接线', () => {
  it('EventsPage 引入两张卡并排在 事件概要 之后、AI 分析 之前', () => {
    const summaryAt = page.indexOf('<EventSummaryCard');
    const commitAt = page.indexOf('<EventCommitCard');
    const issueAt = page.indexOf('<EventIssueCard');
    const analysisAt = page.indexOf('<EventAnalysisCard');
    assert.ok(summaryAt > 0 && commitAt > 0 && issueAt > 0 && analysisAt > 0, '四张卡都应出现在 EventsPage');
    assert.ok(summaryAt < commitAt, '提交记录卡在事件概要之后');
    assert.ok(commitAt < issueAt, 'Issue 列表在提交记录之后');
    assert.ok(issueAt < analysisAt, 'Issue 列表在 AI 分析之前');
  });

  it('EventsPage 从 detail 取数（带 detail.event.id === active.id 守卫），删除走 deleteEventIssue', () => {
    assert.match(page, /const activeCommits = detail\?\.event\.id === active\?\.id \? detail\?\.commits : undefined;/);
    assert.match(page, /const activeIssues = detail\?\.event\.id === active\?\.id \? detail\?\.issues : undefined;/);
    assert.match(page, /origin=\{activeCommits\?\.origin \?\? ''\}/);
    assert.match(page, /branch=\{activeCommits\?\.branch \?\? activeCommits\?\.items\?\.\[0\]\?\.branch \?\? ''\}/);
    assert.match(page, /commits=\{activeCommits\?\.items \?\? \[\]\}/);
    assert.match(page, /issues=\{activeIssues \?\? \[\]\}/);
    assert.match(page, /await deleteEventIssue\(eventScope, active\.id, issueId\)/);
    assert.match(page, /busy=\{busy\}/);
    assert.doesNotMatch(page, /eventReportMock/, '不得再引用假数据文件');
    assert.doesNotMatch(page, /mockIssues/, '不得残留 mockIssues 本地状态');
  });
});

describe('② 无数据整卡不渲染 + 默认折叠', () => {
  it('两张卡在没有数据时都 return null', () => {
    assert.match(commitCard, /if \(commits\.length === 0\) return null;/);
    assert.match(issueCard, /if \(issues\.length === 0\) return null;/);
  });

  it('两张卡都用 <details> 且不带 open（默认折叠）', () => {
    assert.match(commitCard, /<details className="gov-dcard gov-dcard--commit">/);
    assert.match(issueCard, /<details className="gov-dcard gov-dcard--issue">/);
    assert.doesNotMatch(commitCard, /<details[^>]*\bopen\b/);
    assert.doesNotMatch(issueCard, /<details[^>]*\bopen\b/);
  });

  it('卡头是 summary 折叠触发器（可点展开）', () => {
    assert.match(commitCard, /<summary className="gov-dcard__head gov-dcard__head--toggle"/);
    assert.match(issueCard, /<summary className="gov-dcard__head gov-dcard__head--toggle"/);
    assert.match(commitCard, /gov-collapse-chev/);
    assert.match(issueCard, /gov-collapse-chev/);
  });
});

describe('③ 提交记录：地址 + 唯一分支 chip、按天分组、title 置顶与 hash/跳转', () => {
  it('头部 chip：origin 只展示一次、分支唯一且可复制 + 新标签打开仓库分支页', () => {
    assert.match(commitCard, /className="gov-commit-meta__origin">\{origin\}<\/code>/);
    assert.match(commitCard, /className="gov-commit-meta__branch"/);
    assert.match(commitCard, /const branchLabel = branch\.trim\(\);/);
    assert.match(commitCard, /className="gov-commit-meta__branch-link"[\s\S]{0,120}href=\{branchUrl\}[\s\S]{0,120}target="_blank"[\s\S]{0,120}rel="noopener noreferrer"/);
    assert.match(commitCard, /className=\{`gov-commit-meta__branch-copy\$\{copiedKey === branchCopyKey \? ' is-copied' : ''\}`\}/);
    assert.match(commitCard, /onClick=\{\(\) => handleCopy\(branchCopyKey, branchLabel\)\}/);
    assert.match(commitCard, /import \{ copyText \} from '@\/lib\/clipboard';/);
    assert.equal(commitCard.split('gov-commit-meta__branch"').length - 1, 1, '分支只应在头部出现一次');
    assert.doesNotMatch(commitCard, /commit\.branch/, '提交行内不得再逐条展示 branch');
    assert.match(css, /\.gov-commit-meta__origin \{[^}]*background: var\(--ki-color-bg-secondary\);/);
    assert.match(css, /\.gov-commit-meta__branch \{[^}]*background: color-mix\(/);
  });

  it('跳转链接兼容 GitHub / GitLab：/tree|/commit 与 /-/tree|/-/commit，均新标签打开', () => {
    assert.match(commitCard, /github\/i\.test\(origin\) \? `\$\{base\}\/tree\/\$\{path\}` : `\$\{base\}\/-\/tree\/\$\{path\}`/);
    assert.match(commitCard, /\/github\/i\.test\(origin\) \? '\/commit\/' : '\/-\/commit\/'/);
    assert.match(commitCard, /href=\{commitUrl\}/);
    assert.match(commitCard, /href=\{commitUrl\}[\s\S]{0,160}target="_blank"[\s\S]{0,120}rel="noopener noreferrer"/);
    assert.ok(commitCard.includes("replace(/\\/+$/, '')"), '去掉 origin 末尾斜杠');
    assert.ok(commitCard.includes("replace(/\\.git$/i, '')"), '去掉 origin 的 .git 后缀');
    assert.match(commitCard, /const ssh = raw\.match\(\/\^git@/);
  });

  it('按天分组且最新在前：groupCommits 按时间降序分组，组头日期 + 条数（无分隔线）', () => {
    assert.match(commitCard, /function groupCommits\(commits: readonly EventCommitRow\[\]\): Array<\{ day: string; items: EventCommitRow\[\] \}> \{/);
    assert.match(commitCard, /const sorted = \[\.\.\.commits\]\.sort\(\(a, b\) => commitTimestamp\(b\) - commitTimestamp\(a\)\);/);
    assert.match(commitCard, /const day = dayKeyOf\(commitTimestamp\(c\)\);/);
    assert.match(commitCard, /className="gov-commit-group"/);
    assert.match(commitCard, /className="gov-commit-group__day"/);
    assert.match(commitCard, /className="gov-commit-group__count">\{group\.items\.length\} 条<\/span>/);
    assert.match(css, /\.gov-commit-group__count \{ margin-left: auto;/);
    assert.doesNotMatch(css, /\.gov-commit-group__line/);
    assert.doesNotMatch(commitCard, /gov-commit-group__line/);
  });

  it('title 置顶：首行作为按钮 title，hover 蓝色下划线，点击展开完整提交信息（无原生 title 气泡）', () => {
    assert.match(commitCard, /function titleOf\(description: string\): string \{/);
    assert.match(commitCard, /description\.split\(\/\\r\?\\n\/, 1\)\[0\]/);
    assert.match(commitCard, /className="gov-commit-row__title"[\s\S]{0,120}aria-expanded=\{isExpanded\}/);
    assert.match(commitCard, /onClick=\{\(\) => setExpanded\(\(prev\) => \(\{ \.\.\.prev, \[commit\.id\]: !prev\[commit\.id\] \}\)\)\}/);
    assert.match(commitCard, /className="gov-commit-row__full">\{commit\.description\}<\/div>/);
    assert.match(commitCard, /commit\.description && isExpanded \? \(/);
    assert.match(commitCard, /（无提交说明）/);
    assert.doesNotMatch(commitCard, /title=\{commit\.description\}/, '不用原生 title 提示');
    const titleBlock = css.slice(css.indexOf('.gov-commit-row__title {'));
    assert.match(titleBlock.slice(0, 500), /white-space:\s*nowrap/);
    assert.match(titleBlock.slice(0, 500), /text-overflow:\s*ellipsis/);
    assert.match(titleBlock.slice(0, 500), /overflow:\s*hidden/);
    assert.match(css, /\.gov-commit-row__title:hover \{ color: var\(--ki-color-info\); text-decoration: underline; \}/);
  });

  it('meta 行：相对时间 + hash 前 6 位可复制 + 代码图标跳 commit 页', () => {
    assert.match(commitCard, /function relativeCommitTime\(ms: number, now = Date\.now\(\)\): string \{/);
    assert.match(commitCard, /className="gov-commit-row__when" title=\{time \? `提交时间 \$\{formatDateTime\(time\)\}` : '提交时间未知'\}/);
    assert.match(commitCard, /\{relativeCommitTime\(time\)\}/);
    assert.match(commitCard, /const shortHash = fullHash\.slice\(0, 6\);/);
    assert.match(commitCard, /className="gov-commit-row__hash">\{shortHash\}<\/code>/);
    assert.match(commitCard, /className=\{`gov-commit-icon-btn gov-commit-copy-hash\$\{copiedKey === hashCopyKey \? ' is-copied' : ''\}`\}/);
    assert.match(commitCard, /onClick=\{\(\) => handleCopy\(hashCopyKey, shortHash\)\}/);
    assert.match(commitCard, /className="gov-commit-icon-btn gov-commit-row__code-link"/);
    assert.match(commitCard, /title="查看提交代码"/);
    assert.match(css, /\.gov-commit-icon-btn \{/);
    assert.match(css, /\.gov-commit-row__full \{[^}]*white-space: pre-wrap;/);
  });
});

describe('④ Issue 列表：独立卡片 + 代码块头部/行号/折叠/复制路径 + 二次确认删除', () => {
  it('Issue 时间：展示服务端生成的上报时间 createdAt', () => {
    assert.match(issueCard, /import \{ formatDateTime \} from '@\/lib\/datasourceSchedule';/);
    assert.match(issueCard, /className="gov-issue-item__time"/);
    assert.match(issueCard, /formatDateTime\(issue\.createdAt\)/);
    assert.match(css, /\.gov-issue-item__time \{[^}]*font-variant-numeric: tabular-nums;/);
  });

  it('严重等级：展示 P0–P3 / 未分级徽标；默认按严重等级排序（P0 最前，未分级置后）', () => {
    assert.match(issueCard, /const SEVERITY_RANK: Record<EventIssueSeverity, number> = \{ P0: 0, P1: 1, P2: 2, P3: 3 \};/);
    assert.match(issueCard, /const SEVERITY_CLASS: Record<EventIssueSeverity, string> = \{/);
    assert.match(issueCard, /function severityRank\(severity\?: EventIssueSeverity\): number \{\s*return severity \? \(SEVERITY_RANK\[severity\] \?\? 99\) : 99;\s*\}/);
    assert.match(issueCard, /const sortedIssues = \[\.\.\.issues\]\.sort\(\(a, b\) => severityRank\(a\.severity\) - severityRank\(b\.severity\)\);/);
    assert.match(issueCard, /sortedIssues\.map\(\(issue\) => \{/);
    assert.match(issueCard, /className=\{severityClass\} title=\{`严重等级：\$\{issue\.severity \?\? '未分级'\}`\}/);
    assert.match(issueCard, /\{issue\.severity \?\? '未分级'\}/);
    assert.match(issueCard, /title=\{`严重等级：/);
    for (const cls of ['p0', 'p1', 'p2', 'p3', 'none']) {
      assert.match(css, new RegExp(`\\.gov-issue-sev--${cls} \\{`));
    }
  });

  it('阻塞 / 非阻塞标签：紧跟严重等级之后、位于状态徽标之前；老数据缺省不渲染', () => {
    assert.match(issueCard, /typeof issue\.blocking === 'boolean'/);
    assert.match(issueCard, /className=\{`gov-issue-block gov-issue-block--\$\{issue\.blocking \? 'blocking' : 'nonblocking'\}`\}/);
    assert.match(issueCard, /title=\{issue\.blocking \? '阻塞' : '非阻塞'\}/);
    assert.match(issueCard, /\{issue\.blocking \? '阻塞' : '非阻塞'\}/);
    assert.match(css, /\.gov-issue-block--blocking \{[^}]*var\(--ki-color-danger-ink\)/);
    assert.match(css, /\.gov-issue-block--nonblocking \{[^}]*var\(--ki-color-text-muted\)/);
    const headStart = issueCard.indexOf('<div className="gov-issue-item__head">');
    const head = issueCard.slice(headStart, headStart + 1200);
    const sevAt = head.indexOf('severityClass');
    const blockAt = head.indexOf('gov-issue-block');
    const statusAt = head.indexOf('meta.className');
    assert.ok(sevAt >= 0 && blockAt > sevAt, '阻塞标签在严重等级之后');
    assert.ok(statusAt > blockAt, '状态徽标在阻塞标签之后');
  });

  it('卡头汇总「是否所有 Issue 都解决了」', () => {
    assert.match(issueCard, /全部已解决/);
    assert.match(issueCard, /未全部解决 · \$\{openCount\} 条未解决/);
    assert.match(issueCard, /gov-issue-rollup--ok/);
    assert.match(issueCard, /gov-issue-rollup--warn/);
  });

  it('代码块复用公共高亮 highlightCodeHtml；未命中退回纯文本', () => {
    assert.match(issueCard, /import \{ highlightCodeHtml \} from '@\/lib\/codeHighlight';/);
    assert.match(issueCard, /highlightCodeHtml\(issue\.codeBlock, issue\.codeLanguage\)/);
    assert.match(issueCard, /dangerouslySetInnerHTML=\{\{ __html: highlighted \}\}/);
    assert.match(issueCard, /<code>\{issue\.codeBlock\}<\/code>/, '高亮失败要退回纯文本');
  });

  it('代码块头部：路径 / 语言 / 收起箭头 / 展开收起；无路径回退「代码块」标签', () => {
    assert.match(issueCard, /gov-issue-code__head/);
    assert.match(issueCard, /gov-issue-code__toggle/);
    assert.match(issueCard, /aria-expanded=\{!collapsed\}/);
    assert.match(issueCard, /className="gov-issue-code__path">\{filePath\}<\/span>/);
    assert.match(issueCard, /className="gov-issue-code__label">代码块<\/span>/);
    assert.match(issueCard, /className="gov-issue-code__lang">\{issue\.codeLanguage\}<\/span>/);
    assert.match(issueCard, /const filePath = issue\.file\?\.trim\(\) \?\? '';/);
  });

  it('折叠策略：未解决默认展开，已解决 / 已拒绝默认折叠；可手动覆盖', () => {
    assert.match(issueCard, /function collapsedByDefault\(status: EventIssueStatus\): boolean \{\s*return status !== 'open';\s*\}/);
    assert.match(issueCard, /const collapsed = \(codeOverride\[issue\.id\] \?\? \(collapsedByDefault\(issue\.status\) \? 'collapsed' : 'open'\)\) === 'collapsed';/);
    assert.match(issueCard, /className=\{`gov-issue-code\$\{collapsed \? ' is-collapsed' : ''\}`\}/);
    assert.match(issueCard, /\[issue\.id\]: collapsed \? 'open' : 'collapsed'/);
  });

  it('行号列 + 高亮正文 + CSS 黑色代码块', () => {
    assert.match(issueCard, /function gutterOf\(code: string\): string \{\s*const lines = Math\.max\(1, code\.split\('\\n'\)\.length\);/);
    assert.match(issueCard, /<pre className="gov-issue-code__gutter" aria-hidden="true">\{gutterOf\(issue\.codeBlock\)\}<\/pre>/);
    assert.match(issueCard, /<pre className="gov-issue-code__pre">/);
    assert.match(css, /--code-bg: #0d1117;/);
    assert.match(css, /--code-head-bg: #161b22;/);
    assert.match(css, /\.gov-issue-code\.is-collapsed \.gov-issue-code__body \{ display: none; \}/);
    assert.match(css, /\.gov-issue-code__gutter \{/);
    assert.match(css, /user-select: none/);
    const hljsBlock = css.slice(css.indexOf('.gov-issue-code .hljs-keyword'));
    assert.match(hljsBlock.slice(0, 1200), /var\(--ki-code-keyword\)/);
    assert.match(hljsBlock.slice(0, 1200), /var\(--ki-code-string\)/);
  });

  it('复制按钮复制「路径」（去掉 :行号 后缀），不是代码正文', () => {
    assert.match(issueCard, /function copyPathOf\(file: string\): string \{\s*return file\.replace\(\/:\\d\+\(\?:-\\d\+\)\?\$\/, ''\);\s*\}/);
    assert.match(issueCard, /className=\{`gov-issue-code__copy\$\{copiedId === issue\.id \? ' is-copied' : ''\}`\}/);
    assert.match(issueCard, /title="复制路径"/);
    assert.match(issueCard, /import \{ copyText \} from '@\/lib\/clipboard';/);
    assert.match(issueCard, /copyText\(copyPathOf\(filePath\)\)/);
    assert.doesNotMatch(issueCard, /function copyToClipboard\(/, '不再重复实现剪贴板回退');
    assert.match(issueCard, /\{copiedId === issue\.id \? '已复制' : '复制'\}/);
    assert.doesNotMatch(issueCard, /querySelector\('\.gov-issue-code__pre code'\)/, '不得复制代码正文');
  });

  it('Issue 独立小卡片：浅色底 + 边框圆角 + 卡间 8px（CSS）', () => {
    assert.match(css, /\.gov-issue-list \{[^}]*gap: 8px;/);
    assert.match(css, /\.gov-issue-item \{[\s\S]{0,260}background: var\(--ki-color-surface-muted\);/);
    assert.doesNotMatch(css, /\.gov-issue-item \+ \.gov-issue-item \{ border-top:/, '旧的 1px 分隔线已移除');
  });

  it('三个状态齐备，已拒绝展示原因', () => {
    for (const s of ['open', 'resolved', 'rejected']) assert.match(issueCard, new RegExp(`\\b${s}\\b`));
    assert.match(issueCard, /未解决/);
    assert.match(issueCard, /已解决/);
    assert.match(issueCard, /已拒绝/);
    assert.match(issueCard, /原因：\{issue\.rejectReason\}/);
  });

  it('字段：描述恒有；后果 / 修复建议为空串不渲染；代码块为空不渲染', () => {
    assert.match(issueCard, /<dt>描述<\/dt>/);
    assert.match(issueCard, /\{hasCode \? \(/, '空代码块不渲染代码块容器');
    assert.match(issueCard, /\{issue\.consequence \? \(/);
    assert.match(issueCard, /\{issue\.fixSuggestion \? \(/);
    assert.match(issueCard, /<dt>后果<\/dt>/);
    assert.match(issueCard, /<dt>修复建议<\/dt>/);
  });

  it('行内删除：仅可写账号可见 + 二次确认 + 失焦 / Esc 恢复 + busy 禁用', () => {
    assert.match(issueCard, /\{canWrite \? \(/);
    assert.match(issueCard, /className=\{`gov-issue-del\$\{confirming \? ' is-confirm' : ''\}`\}/);
    assert.match(issueCard, /disabled=\{Boolean\(busy\)\}/);
    assert.match(issueCard, /\{confirming \? '确认' : '删除'\}/);
    assert.match(issueCard, /if \(confirming\) \{\s*setConfirmId\(null\);\s*onDelete\(issue\.id\);\s*return;/);
    assert.match(issueCard, /onBlur=\{\(\) => \{\s*if \(confirming\) setConfirmId\(null\);/);
    assert.match(issueCard, /if \(e\.key === 'Escape'\) setConfirmId\(null\)/);
  });

  it('删除失败路径：确认态先复位；run() catch 只提示不重拉详情', () => {
    const runAt = page.indexOf('const run = async');
    assert.ok(runAt > 0, 'EventsPage 应有 run() 统一错误出口');
    const block = page.slice(runAt, runAt + 2200);
    assert.match(block, /catch \(err\) \{[\s\S]*?setMessage\(\{ tone: 'err'/);
    const catchBlock = block.slice(block.indexOf('catch (err)'));
    assert.doesNotMatch(catchBlock.slice(0, 300), /loadDetail/, '失败时不得重拉详情（条目保留）');
  });
});

describe('⑤ 样式与类型基线', () => {
  it('展示类型从 API 类型派生，不重复定义；Issue 带可选 file 路径；时间字段透传', () => {
    assert.match(types, /export type EventCommitRow = Pick<EventCommitItem, 'id' \| 'branch' \| 'hash' \| 'description' \| 'committedAt' \| 'reportedAt'>;/);
    assert.match(types, /export interface EventCommitCardProps \{[\s\S]{0,260}branch: string;/);
    assert.match(types, /export type EventIssueStatus = EventIssueItem\['status'\];/);
    assert.match(types, /export type EventIssueRow = Omit<EventIssueItem, 'updatedAt'>;/);
    assert.match(types, /export type EventIssueSeverity = NonNullable<EventIssueItem\['severity'\]>;/);
    assert.match(types, /busy\?: boolean;/);
    assert.match(api, /export type EventIssueSeverity = 'P0' \| 'P1' \| 'P2' \| 'P3';/);
    assert.match(api, /export interface EventIssueItem \{[\s\S]{0,180}file\?: string;/);
    assert.match(api, /export interface EventIssueItem \{[\s\S]{0,420}severity\?: EventIssueSeverity;/);
    assert.match(api, /export interface EventIssueItem \{[\s\S]{0,560}blocking\?: boolean;/);
    assert.match(api, /export interface EventCommitItem \{[\s\S]{0,420}hash\?: string;/);
    assert.match(api, /export interface EventCommitItem \{[\s\S]{0,220}committedAt\?: number;/);
    assert.match(api, /commits\?: \{ origin: string; branch\?: string; items: EventCommitItem\[\] \};/);
  });

  it('卡片 tone / 折叠 / 汇总 / 删除样式已定义', () => {
    assert.match(css, /\.gov-dcard--commit \{ --gov-tone: var\(--ki-color-info\); \}/);
    assert.match(css, /\.gov-dcard--issue {2}\{? --gov-tone: var\(--ki-color-warning\); \}/);
    assert.match(css, /details\.gov-dcard:not\(\[open\]\) > \.gov-dcard__head--toggle/);
    assert.match(css, /\.gov-issue-del\.is-confirm/);
  });
});

describe('⑥ 提交记录删除（REQ-20261215-003 · v6：单条 + 清空全部）', () => {
  it('API 新增 deleteEventCommit / clearEventCommits，走对应 DELETE 路径', () => {
    assert.match(api, /export function deleteEventCommit\(/);
    assert.match(api, /\/api\/governance\/events\/\$\{encodeURIComponent\(eventId\)\}\/commits\/\$\{encodeURIComponent\(commitId\)\}/);
    assert.match(api, /export function clearEventCommits\(/);
    assert.match(api, /\/api\/governance\/events\/\$\{encodeURIComponent\(eventId\)\}\/commits\?\$\{new URLSearchParams/);
  });

  it('EventsPage 接线：canWrite / busy / onDelete / onClear，删除与清空走 run()', () => {
    assert.match(page, /await deleteEventCommit\(eventScope, active\.id, commitId\)/);
    assert.match(page, /await clearEventCommits\(eventScope, active\.id\)/);
    assert.match(page, /canWrite=\{canWrite\}[\s\S]{0,200}onDelete=\{\(commitId\)/);
    assert.match(page, /onClear=\{\(\) => void run\(/);
  });

  it('类型扩展：EventCommitCardProps 带 canWrite / busy / onDelete / onClear；branch 仍在前（测试正则窗口）', () => {
    assert.match(types, /export interface EventCommitCardProps \{[\s\S]{0,260}branch: string;[\s\S]{0,600}canWrite: boolean;/);
    assert.match(types, /busy\?: boolean;/);
    assert.match(types, /onDelete: \(commitId: string\) => void;/);
    assert.match(types, /onClear: \(\) => void;/);
  });

  it('卡头「清空全部」：仅 canWrite、防折叠冒泡、弹框二次确认（Esc / 遮罩取消）', () => {
    assert.match(commitCard, /\{canWrite \? \(\s*<button[\s\S]{0,400}清空全部/);
    assert.match(commitCard, /e\.preventDefault\(\); e\.stopPropagation\(\); setClearConfirm\(true\)/);
    assert.match(commitCard, /className="gov-btn gov-btn--sm gov-btn--danger-ghost"/);
    assert.match(commitCard, /disabled=\{Boolean\(busy\)\}/);
    assert.match(commitCard, /将清空该事件的全部 \{commits\.length\} 条提交记录，且不可恢复/);
    assert.match(commitCard, /if \(e\.key === 'Escape'\) setClearConfirm\(false\)/);
    assert.match(commitCard, /setClearConfirm\(false\);\s*onClear\(\);/);
  });

  it('行内「删除」：仅 canWrite、两段确认（删除 → 确认）、失焦 / Esc 恢复、busy 禁用', () => {
    assert.match(commitCard, /className=\{`gov-issue-del gov-commit-del\$\{confirmId === commit\.id \? ' is-confirm' : ''\}`\}/);
    assert.match(commitCard, /if \(confirmId === commit\.id\) \{\s*setConfirmId\(null\);\s*onDelete\(commit\.id\);/);
    assert.match(commitCard, /\{confirmId === commit\.id \? '确认' : '删除'\}/);
    assert.match(commitCard, /onBlur=\{\(\) => \{\s*if \(confirmId === commit\.id\) setConfirmId\(null\);/);
    assert.match(commitCard, /if \(e\.key === 'Escape'\) setConfirmId\(null\)/);
  });

  it('清空确认弹框在 <details> 之外（折叠态点「清空全部」也能看到），带 dialog 语义', () => {
    const detailsEnd = commitCard.indexOf('</details>');
    // 必须匹配真实的 JSX 节点（不能只找类名字符串 —— 注释里也有 gov-modal-mask，会误判通过）
    const modalNode = commitCard.match(/<div className="gov-modal-mask"/);
    assert.ok(detailsEnd > 0, '应有 </details> 闭合');
    assert.ok(modalNode, '应有 <div className="gov-modal-mask"> 弹框节点');
    assert.ok(modalNode.index > detailsEnd, '弹框必须渲染在 </details> 之后（details 折叠时内部节点不渲染）');
    assert.match(commitCard, /role="dialog" aria-modal="true" aria-label="清空提交记录"/);
  });

  it('卡头文案去掉「只读」；删空后整卡消失沿用既有逻辑', () => {
    assert.match(commitCard, /<span className="gov-dcard__hint">MCP 上报<\/span>/);
    assert.doesNotMatch(commitCard, /MCP 上报 · 只读/);
    assert.match(commitCard, /if \(commits\.length === 0\) return null;/);
  });
});
