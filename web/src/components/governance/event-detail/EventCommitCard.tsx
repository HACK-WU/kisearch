/**
 * [6] 提交记录卡（REQ-20261215-003 · 只读）
 *
 * 数据由外部仓库的 AI 通过 MCP 上报（EventsPage 从 detail.commits 透传）。
 * - 无提交记录时整卡不渲染（对齐 AI 分析 / AI 沉淀「无产物不渲染」）；
 * - 默认折叠（<details> 不带 open）；点卡头展开 / 收起；
 * - 顶部 chip：origin 地址 + 唯一分支名（分支可复制、可点击新标签打开仓库分支页，兼容 GitHub / GitLab）；
 * - 提交按天分组（本地日期），最新日期组与最新提交排在最上面；
 * - 每条以 commit title（首行）置顶，悬停蓝色下划线，点击展开完整提交信息；
 * - title 下方：相对时间 + hash 前 6 位（可复制）+ 代码图标（新标签打开 commit 页）；
 * - 卡内没有任何写入入口。
 */
import { useState } from 'react';
import { copyText } from '@/lib/clipboard';
import { formatDateTime } from '@/lib/datasourceSchedule';
import type { EventCommitCardProps, EventCommitRow } from './types';

const ICON_BRANCH = (
  <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" aria-hidden="true">
    <circle cx="4" cy="3.5" r="1.4" />
    <circle cx="4" cy="12.5" r="1.4" />
    <circle cx="11.5" cy="6" r="1.4" />
    <path d="M4 5v6M4 12.5c0-3.2 7.5-1.2 7.5-5" />
  </svg>
);

const ICON_COMMIT_DAY = (
  <svg className="gov-commit-group__icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" aria-hidden="true">
    <circle cx="8" cy="8" r="2.2" />
    <path d="M8 1.5v4.3M8 10.2v4.3" />
  </svg>
);

const ICON_COPY = (
  <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <rect x="5.5" y="5.5" width="8" height="8" rx="1.4" />
    <path d="M10.5 5.5V4a1.5 1.5 0 0 0-1.5-1.5H4A1.5 1.5 0 0 0 2.5 4v5A1.5 1.5 0 0 0 4 10.5h1.5" />
  </svg>
);

const ICON_CODE = (
  <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M5.5 4.5 2 8l3.5 3.5M10.5 4.5 14 8l-3.5 3.5M9.2 3.2 6.8 12.8" />
  </svg>
);

function commitTimestamp(commit: EventCommitRow): number {
  const t = commit.committedAt ?? commit.reportedAt;
  return typeof t === 'number' && Number.isFinite(t) ? t : 0;
}

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

function dayKeyOf(ms: number): string {
  if (!ms) return '未知日期';
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

function relativeCommitTime(ms: number, now = Date.now()): string {
  if (!ms) return '';
  const diff = Math.max(0, now - ms);
  const minute = Math.floor(diff / 60_000);
  if (minute < 1) return '刚刚提交';
  if (minute < 60) return `${minute} 分钟前提交`;
  const hour = Math.floor(minute / 60);
  if (hour < 24) return `${hour} 小时前提交`;
  const day = Math.floor(hour / 24);
  if (day < 30) return `${day} 天前提交`;
  const month = Math.floor(day / 30);
  if (month < 12) return `${month} 个月前提交`;
  return `${Math.floor(day / 365)} 年前提交`;
}

function groupCommits(commits: readonly EventCommitRow[]): Array<{ day: string; items: EventCommitRow[] }> {
  const sorted = [...commits].sort((a, b) => commitTimestamp(b) - commitTimestamp(a));
  const groups: Array<{ day: string; items: EventCommitRow[] }> = [];
  for (const c of sorted) {
    const day = dayKeyOf(commitTimestamp(c));
    const last = groups[groups.length - 1];
    if (last && last.day === day) last.items.push(c);
    else groups.push({ day, items: [c] });
  }
  return groups;
}

function titleOf(description: string): string {
  const first = description.split(/\r?\n/, 1)[0]?.trim() ?? '';
  return first || description.trim();
}

function repoBaseUrl(origin: string): string {
  const raw = origin.trim().replace(/\/+$/, '').replace(/\.git$/i, '');
  const ssh = raw.match(/^git@([^:\s]+):(.+)$/);
  if (ssh) return `https://${ssh[1]}/${ssh[2].replace(/^\/+/, '')}`;
  const sshUrl = raw.match(/^ssh:\/\/git@([^/\s]+)\/(.+)$/);
  if (sshUrl) return `https://${sshUrl[1]}/${sshUrl[2]}`;
  return /^https?:\/\//i.test(raw) ? raw : '';
}

/** GitHub：/tree/<branch>；其余（GitLab）：/-/tree/<branch> */
function buildBranchUrl(origin: string, branch: string): string {
  const base = repoBaseUrl(origin);
  if (!base || !branch) return '';
  const path = branch.split('/').map(encodeURIComponent).join('/');
  return /github/i.test(origin) ? `${base}/tree/${path}` : `${base}/-/tree/${path}`;
}

/** GitHub：/commit/<hash>；其余（GitLab）：/-/commit/<hash> */
function buildCommitUrl(origin: string, hash: string): string {
  const base = repoBaseUrl(origin);
  if (!base || !hash) return '';
  return `${base}${/github/i.test(origin) ? '/commit/' : '/-/commit/'}${encodeURIComponent(hash)}`;
}

export function EventCommitCard(props: EventCommitCardProps) {
  const { origin, branch, commits } = props;
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  if (commits.length === 0) return null;

  const branchLabel = branch.trim();
  const branchUrl = branchLabel ? buildBranchUrl(origin, branchLabel) : '';
  const branchCopyKey = `branch:${branchLabel}`;
  const groups = groupCommits(commits);

  const handleCopy = (key: string, text: string): void => {
    if (!text) return;
    void copyText(text).then(() => {
      setCopiedKey(key);
      window.setTimeout(() => setCopiedKey((cur) => (cur === key ? null : cur)), 1200);
    }).catch(() => { /* 复制失败不打断页面 */ });
  };

  return (
    <details className="gov-dcard gov-dcard--commit">
      <summary className="gov-dcard__head gov-dcard__head--toggle" title="点击展开 / 收起">
        <span className="gov-dcard__icon" aria-hidden="true">{ICON_BRANCH}</span>
        <span className="gov-dcard__title">提交记录</span>
        <span className="gov-dcard__hint">MCP 上报 · 只读</span>
        <span className="gov-dcard__actions">
          <span className="gov-dchip gov-dchip--idle">{commits.length} 条</span>
        </span>
        <span className="gov-collapse-chev" aria-hidden="true">▾</span>
      </summary>
      <div className="gov-dcard__body">
        <div className="gov-commit-meta">
          {origin ? <code className="gov-commit-meta__origin">{origin}</code> : null}
          {branchLabel ? (
            <span className="gov-commit-meta__branch">
              {ICON_BRANCH}
              {branchUrl ? (
                <a
                  className="gov-commit-meta__branch-link"
                  href={branchUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  title={branchLabel}
                >
                  {branchLabel}
                </a>
              ) : (
                <span className="gov-commit-meta__branch-link" title={branchLabel}>{branchLabel}</span>
              )}
              <button
                type="button"
                className={`gov-commit-meta__branch-copy${copiedKey === branchCopyKey ? ' is-copied' : ''}`}
                title={copiedKey === branchCopyKey ? '已复制' : '复制分支名'}
                aria-label={copiedKey === branchCopyKey ? '已复制' : '复制分支名'}
                onClick={() => handleCopy(branchCopyKey, branchLabel)}
              >
                {ICON_COPY}
              </button>
            </span>
          ) : null}
        </div>

        {groups.map((group) => (
          <section key={group.day} className="gov-commit-group" aria-label={`${group.day} 的提交`}>
            <div className="gov-commit-group__day">
              {ICON_COMMIT_DAY}
              <span>{group.day}</span>
              <span className="gov-commit-group__count">{group.items.length} 条</span>
            </div>
            <ul className="gov-commit-list" aria-label={`${group.day} 提交记录`}>
              {group.items.map((commit) => {
                const time = commitTimestamp(commit);
                const fullHash = commit.hash?.trim() ?? '';
                const shortHash = fullHash.slice(0, 6);
                const commitUrl = fullHash ? buildCommitUrl(origin, fullHash) : '';
                const hashCopyKey = `hash:${commit.id}`;
                const isExpanded = expanded[commit.id] === true;
                return (
                  <li key={commit.id} className="gov-commit-row">
                    <div className="gov-commit-row__main">
                      {commit.description ? (
                        <button
                          type="button"
                          className="gov-commit-row__title"
                          aria-expanded={isExpanded}
                          onClick={() => setExpanded((prev) => ({ ...prev, [commit.id]: !prev[commit.id] }))}
                        >
                          {titleOf(commit.description)}
                        </button>
                      ) : (
                        <span className="gov-commit-row__title gov-commit-row__title--empty">（无提交说明）</span>
                      )}
                    </div>
                    <div className="gov-commit-row__meta">
                      <time className="gov-commit-row__when" title={time ? `提交时间 ${formatDateTime(time)}` : '提交时间未知'}>
                        {relativeCommitTime(time)}
                      </time>
                      {shortHash || commitUrl ? (
                        <span className="gov-commit-row__meta-right">
                          {shortHash ? <code className="gov-commit-row__hash">{shortHash}</code> : null}
                          {shortHash ? (
                            <button
                              type="button"
                              className={`gov-commit-icon-btn gov-commit-copy-hash${copiedKey === hashCopyKey ? ' is-copied' : ''}`}
                              title={copiedKey === hashCopyKey ? '已复制' : '复制 commit hash'}
                              aria-label={copiedKey === hashCopyKey ? '已复制' : '复制 commit hash'}
                              onClick={() => handleCopy(hashCopyKey, shortHash)}
                            >
                              {ICON_COPY}
                            </button>
                          ) : null}
                          {commitUrl ? (
                            <a
                              className="gov-commit-icon-btn gov-commit-row__code-link"
                              href={commitUrl}
                              target="_blank"
                              rel="noopener noreferrer"
                              title="查看提交代码"
                              aria-label="查看提交代码"
                            >
                              {ICON_CODE}
                            </a>
                          ) : null}
                        </span>
                      ) : null}
                    </div>
                    {commit.description && isExpanded ? (
                      <div className="gov-commit-row__full">{commit.description}</div>
                    ) : null}
                  </li>
                );
              })}
            </ul>
          </section>
        ))}
      </div>
    </details>
  );
}
