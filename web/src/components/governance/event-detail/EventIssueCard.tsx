/**
 * [7] Issue 列表卡（REQ-20261215-003 · 只读展示 + 行内删除）
 *
 * 数据由外部仓库的 AI 通过 MCP 上报（EventsPage 从 detail.issues 透传，删除走 deleteEventIssue）。
 * - 无 Issue 时整卡不渲染；默认折叠（<details> 不带 open），点卡头展开；
 * - 每条 Issue 为独立小卡片（带浅色底，与外层大卡片区分）；卡头展示严重等级（P0–P3）、阻塞/非阻塞标签、状态与上报时间（服务端生成的 createdAt）；
 * - 默认按严重等级排序（P0 最前，P1…P3 依次，未分级排末尾）；同级保持后端返回顺序；
 * - 卡头常驻汇总「是否所有 Issue 都解决了」：未解决数 = 0 →「全部已解决」，否则「未全部解决 · N 条未解决」；
 * - 代码块：黑色底 + 行号列 + 头部栏（路径 / 语言 / 「复制路径」/ 展开收起）；
 *   未解决默认展开，已解决 / 已拒绝默认折叠（可手动展开 / 收起）；
 * - 「复制」复制的是代码**路径**（去掉末尾 `:行号` 后缀），不是代码正文；
 * - 行内「删除」仅可写账号显示，二次确认（点「删除」→「确认」→ 再点才删；失焦 / Esc 恢复；同一时刻仅一行确认态）。
 */
import { useState } from 'react';
import { highlightCodeHtml } from '@/lib/codeHighlight';
import { copyText } from '@/lib/clipboard';
import { formatDateTime } from '@/lib/datasourceSchedule';
import type { EventIssueCardProps, EventIssueSeverity, EventIssueStatus } from './types';

const STATUS_META: Record<EventIssueStatus, { text: string; className: string }> = {
  open: { text: '未解决', className: 'gov-issue-status gov-issue-status--open' },
  resolved: { text: '已解决', className: 'gov-issue-status gov-issue-status--resolved' },
  rejected: { text: '已拒绝', className: 'gov-issue-status gov-issue-status--rejected' },
};

/** 已解决 / 已拒绝默认折叠代码块；未解决默认展开 */
function collapsedByDefault(status: EventIssueStatus): boolean {
  return status !== 'open';
}

const SEVERITY_RANK: Record<EventIssueSeverity, number> = { P0: 0, P1: 1, P2: 2, P3: 3 };
const SEVERITY_CLASS: Record<EventIssueSeverity, string> = {
  P0: 'gov-issue-sev gov-issue-sev--p0',
  P1: 'gov-issue-sev gov-issue-sev--p1',
  P2: 'gov-issue-sev gov-issue-sev--p2',
  P3: 'gov-issue-sev gov-issue-sev--p3',
};
const UNGRADED_SEVERITY_CLASS = 'gov-issue-sev gov-issue-sev--none';

function severityRank(severity?: EventIssueSeverity): number {
  return severity ? (SEVERITY_RANK[severity] ?? 99) : 99;
}

function gutterOf(code: string): string {
  const lines = Math.max(1, code.split('\n').length);
  return Array.from({ length: lines }, (_, i) => i + 1).join('\n');
}

/** 复制路径时去掉行号后缀（`:12` / `:12-18`） */
function copyPathOf(file: string): string {
  return file.replace(/:\d+(?:-\d+)?$/, '');
}

export function EventIssueCard(props: EventIssueCardProps) {
  const { issues, canWrite, busy, onDelete } = props;
  const [confirmId, setConfirmId] = useState<string | null>(null);
  /** 用户手动展开 / 收起覆盖态（issueId → 目标态）；未记录的按状态默认 */
  const [codeOverride, setCodeOverride] = useState<Record<string, 'open' | 'collapsed'>>({});
  const [copiedId, setCopiedId] = useState<string | null>(null);
  if (issues.length === 0) return null;

  const openCount = issues.filter((it) => it.status === 'open').length;
  const resolvedCount = issues.filter((it) => it.status === 'resolved').length;
  const rejectedCount = issues.filter((it) => it.status === 'rejected').length;
  const sortedIssues = [...issues].sort((a, b) => severityRank(a.severity) - severityRank(b.severity));

  return (
    <details className="gov-dcard gov-dcard--issue">
      <summary className="gov-dcard__head gov-dcard__head--toggle" title="点击展开 / 收起">
        <span className="gov-dcard__icon" aria-hidden="true">!</span>
        <span className="gov-dcard__title">Issue 列表</span>
        <span className="gov-dcard__hint">MCP 上报 · 只读</span>
        <span className="gov-dcard__actions">
          <span
            className={`gov-issue-rollup ${openCount === 0 ? 'gov-issue-rollup--ok' : 'gov-issue-rollup--warn'}`}
            title={`未解决 ${openCount} · 已解决 ${resolvedCount} · 已拒绝 ${rejectedCount}`}
          >
            {openCount === 0 ? '全部已解决' : `未全部解决 · ${openCount} 条未解决`}
          </span>
          <span className="gov-dchip gov-dchip--idle">{issues.length} 条</span>
        </span>
        <span className="gov-collapse-chev" aria-hidden="true">▾</span>
      </summary>
      <div className="gov-dcard__body">
        <ol className="gov-issue-list" aria-label="Issue 列表">
          {sortedIssues.map((issue) => {
            const meta = STATUS_META[issue.status];
            const severityClass = issue.severity
              ? (SEVERITY_CLASS[issue.severity] ?? UNGRADED_SEVERITY_CLASS)
              : UNGRADED_SEVERITY_CLASS;
            const highlighted = highlightCodeHtml(issue.codeBlock, issue.codeLanguage);
            const confirming = confirmId === issue.id;
            const collapsed = (codeOverride[issue.id] ?? (collapsedByDefault(issue.status) ? 'collapsed' : 'open')) === 'collapsed';
            const filePath = issue.file?.trim() ?? '';
            const hasCode = Boolean(issue.codeBlock);
            return (
              <li key={issue.id} className="gov-issue-item">
                <div className="gov-issue-item__head">
                  <span className={severityClass} title={`严重等级：${issue.severity ?? '未分级'}`}>
                    {issue.severity ?? '未分级'}
                  </span>
                  {typeof issue.blocking === 'boolean' ? (
                    <span
                      className={`gov-issue-block gov-issue-block--${issue.blocking ? 'blocking' : 'nonblocking'}`}
                      title={issue.blocking ? '阻塞' : '非阻塞'}
                    >
                      {issue.blocking ? '阻塞' : '非阻塞'}
                    </span>
                  ) : null}
                  <span className={meta.className}>
                    <span className="gov-issue-status__dot" aria-hidden="true" />
                    <span>{meta.text}</span>
                  </span>
                  <time className="gov-issue-item__time" title="Issue 上报时间">
                    {formatDateTime(issue.createdAt)}
                  </time>
                  {issue.status === 'rejected' && issue.rejectReason ? (
                    <span className="gov-issue-item__reason">原因：{issue.rejectReason}</span>
                  ) : null}
                  {canWrite ? (
                    <button
                      type="button"
                      className={`gov-issue-del${confirming ? ' is-confirm' : ''}`}
                      title={confirming ? '再点一次确认删除' : '删除该 Issue（需二次确认）'}
                      disabled={Boolean(busy)}
                      onClick={() => {
                        if (confirming) {
                          setConfirmId(null);
                          onDelete(issue.id);
                          return;
                        }
                        setConfirmId(issue.id);
                      }}
                      onBlur={() => {
                        if (confirming) setConfirmId(null);
                      }}
                      onKeyDown={(e) => {
                        if (e.key === 'Escape') setConfirmId(null);
                      }}
                    >
                      {confirming ? '确认' : '删除'}
                    </button>
                  ) : null}
                </div>
                {hasCode ? (
                  <div className={`gov-issue-code${collapsed ? ' is-collapsed' : ''}`}>
                    <div className="gov-issue-code__head">
                      <button
                        type="button"
                        className="gov-issue-code__toggle"
                        aria-expanded={!collapsed}
                        onClick={() => setCodeOverride((prev) => ({
                          ...prev,
                          [issue.id]: collapsed ? 'open' : 'collapsed',
                        }))}
                      >
                        {filePath ? (
                          <span className="gov-issue-code__path">{filePath}</span>
                        ) : (
                          <span className="gov-issue-code__label">代码块</span>
                        )}
                        {issue.codeLanguage ? (
                          <span className="gov-issue-code__lang">{issue.codeLanguage}</span>
                        ) : null}
                        <span className="gov-issue-code__chev" aria-hidden="true">▾</span>
                      </button>
                      {filePath ? (
                        <button
                          type="button"
                          className={`gov-issue-code__copy${copiedId === issue.id ? ' is-copied' : ''}`}
                          title="复制路径"
                          aria-label="复制路径"
                          onClick={() => {
                            void copyText(copyPathOf(filePath)).then(() => {
                              setCopiedId(issue.id);
                              window.setTimeout(() => setCopiedId((cur) => (cur === issue.id ? null : cur)), 1200);
                            }).catch(() => { /* 复制失败不打断页面 */ });
                          }}
                        >
                          {copiedId === issue.id ? '已复制' : '复制'}
                        </button>
                      ) : null}
                    </div>
                    <div className="gov-issue-code__body">
                      <pre className="gov-issue-code__gutter" aria-hidden="true">{gutterOf(issue.codeBlock)}</pre>
                      <pre className="gov-issue-code__pre">
                        {/*
                          highlightCodeHtml 返回的 HTML 只含 <span class="hljs-*"> 与 hljs 自行转义后的文本
                          （见 web/src/lib/codeHighlight.ts 的安全说明），与 CodeLocRow / MarkdownPreview 同一来源。
                        */}
                        {highlighted ? (
                          <code dangerouslySetInnerHTML={{ __html: highlighted }} />
                        ) : (
                          <code>{issue.codeBlock}</code>
                        )}
                      </pre>
                    </div>
                  </div>
                ) : null}
                <dl className="gov-issue-fields">
                  <div className="gov-issue-field"><dt>描述</dt><dd>{issue.description}</dd></div>
                  {issue.consequence ? (
                    <div className="gov-issue-field"><dt>后果</dt><dd>{issue.consequence}</dd></div>
                  ) : null}
                  {issue.fixSuggestion ? (
                    <div className="gov-issue-field"><dt>修复建议</dt><dd>{issue.fixSuggestion}</dd></div>
                  ) : null}
                </dl>
              </li>
            );
          })}
        </ol>
      </div>
    </details>
  );
}
