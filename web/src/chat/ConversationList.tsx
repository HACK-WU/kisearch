/**
 * ConversationList —— 会话切换器浮层（最近 / 已归档）
 *
 * ═══ 为什么是浮层而不是折叠条 ═══
 * 上一版把会话列表做成面板头部的 `<details>` 折叠栏，与来源引用、思考块叠在一起，
 * 走查结论是「折叠感重、不像聊天应用」。现改为**受控浮层**：
 * 触发器（当前会话胶囊）由 `ChatPanel` 的头部渲染并持有开合态，本组件只负责浮层内容。
 *
 * ═══ 契约 ═══
 * · 纯视图：列表数据与选中态由 `ChatPanel` 持有；所有变更走回调（内部只有瞬时 UI 态）
 * · 空值：无会话 → 只留「新建会话」；读取中 → 骨架行（形状与真实行一致）
 * · `corrupted: true`：仍列出，但**不可打开**，且只给删除入口（S03 §5「损坏 → 可删除」）
 * · 重命名 / 归档 / 删除分别对应 API-05 / API-06 / API-07，由上层发起请求
 * · 删除必须**就地二次确认**（误删即丢整段会话），不用 `window.confirm`
 *
 * ⚠️ 行元素**不能用 `<button>`**：行内含操作按钮，`<button>` 嵌 `<button>` 是非法嵌套，
 *    HTML 解析器会把内层按钮拆到行外（React 侧同样会产出无效 DOM）。故用
 *    `div[role="menuitem"] + tabIndex`，并以 Enter/Space 承接选中。
 *
 * @see design/S03_前端对话面板与流式对话_DESIGN.md §9 · api/conversations.md
 */

import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type { ConversationSummary } from '@/api/chatContract';
// 时间口径与 agent 问答分组共用一份实现（2026-11-16 提出；本文件行为不变）
import { formatConvTime } from './format';

export interface ConversationListProps {
  open: boolean;
  items: ConversationSummary[];
  activeId: string | null;
  loading: boolean;
  error: string | null;
  /**
   * 呈现变体：`popover`（默认，面板头部浮层）/ `inline`（独立对话页左栏常驻，REQ-20261008-001）。
   * inline 时 `open` 视为恒 true（调用方不再控制开合），Esc/点击外部关闭逻辑不生效。
   */
  variant?: 'popover' | 'inline';
  /**
   * 正在生成的会话 id 集合（REQ-20261202-004）—— 命中的行首显示呼吸点。
   *
   * 为什么由上层传入而不是本组件自己订阅 store：本组件是**纯视图**（文件头契约），
   * 列表数据与选中态都由 `ChatPanel` 持有；自己订阅会让它同时依赖 store 形状，
   * 也让"呼吸点是否显示"这件事出现两个判定源。
   */
  streamingIds?: ReadonlySet<string>;
  /** 切换会话（上层负责「先 abort 进行中的流，再切」） */
  onSelect: (id: string) => void;
  /** 新建会话并切换过去 */
  onCreate: () => void;
  /** 重新拉取列表 */
  onRefresh: () => void;
  /** 重命名（API-05） */
  onRename: (id: string, title: string) => void;
  /** 归档 / 恢复（API-06） */
  onArchive: (id: string, archived: boolean) => void;
  /** 删除（API-07，级联删本地图片） */
  onDelete: (id: string) => void;
  /** 关闭浮层（Esc / 点击外部由上层处理，此处只发事件） */
  onClose: () => void;
  /**
   * 追加在列表体**末尾**的内容（REQ-20261116-003：agent 问答来源分组）。
   *
   * 为什么挂在内部而不是并列在外面：搜索框在本组件顶部，放进来才能让**同一个关键词**
   * 同时过滤人工会话与 agent 分组，且两者共用一个滚动容器。
   */
  bodyExtra?: ReactNode;
  /** 关键词变化回调（供 `bodyExtra` 里的组件做同样的过滤） */
  onKeywordChange?: (keyword: string) => void;
  /**
   * `bodyExtra` 是否有内容。
   * 用于空态判定：人工会话为空但 agent 分组非空时，不该显示「还没有会话」。
   */
  hasExtra?: boolean;
}

/** 列表项标题：标题为空时用末条预览兜底 */
function itemTitle(c: ConversationSummary): string {
  if (c.title && c.title.trim()) return c.title;
  if (c.lastMessagePreview && c.lastMessagePreview.trim()) return c.lastMessagePreview;
  return '（空会话）';
}

const IconRename = () => (
  <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" aria-hidden="true">
    <path d="M11.2 2.8 13.2 4.8 5.4 12.6H3.4v-2z" />
  </svg>
);
const IconArchive = () => (
  <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" aria-hidden="true">
    <rect x="2.4" y="3.4" width="11.2" height="3" rx="1" />
    <path d="M3.6 6.6v5a1.2 1.2 0 0 0 1.2 1.2h6.4a1.2 1.2 0 0 0 1.2-1.2v-5M6.4 9.4h3.2" />
  </svg>
);
const IconUnarchive = () => (
  <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" aria-hidden="true">
    <rect x="2.4" y="3.4" width="11.2" height="3" rx="1" />
    <path d="M3.6 6.6v5a1.2 1.2 0 0 0 1.2 1.2h6.4a1.2 1.2 0 0 0 1.2-1.2v-5M8 12V8.6M6.4 10.2 8 8.6l1.6 1.6" />
  </svg>
);
const IconTrash = () => (
  <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" aria-hidden="true">
    <path d="M3.4 5h9.2M6.4 5V3.6h3.2V5M4.6 5l.7 8h5.4l.7-8" />
  </svg>
);
const IconSearch = () => (
  <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true">
    <circle cx="7" cy="7" r="4.2" />
    <path d="m10.2 10.2 3 3" />
  </svg>
);
const IconPlus = () => (
  <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true">
    <path d="M8 3.2v9.6M3.2 8h9.6" />
  </svg>
);
const IconRefresh = () => (
  <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true">
    <path d="M13 8a5 5 0 1 1-1.5-3.5" />
    <path d="M13 2.8v3.4H9.6" />
  </svg>
);

export function ConversationList(props: ConversationListProps): JSX.Element | null {
  const { open, items, activeId, loading, error, variant = 'popover', bodyExtra, hasExtra = false, streamingIds } = props;
  const inline = variant === 'inline';
  const [keyword, setKeyword] = useState('');
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [confirmingId, setConfirmingId] = useState<string | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);

  const { recent, archived } = useMemo(() => {
    const kw = keyword.trim().toLowerCase();
    const hit = (c: ConversationSummary) => !kw || itemTitle(c).toLowerCase().includes(kw);
    return {
      recent: items.filter((c) => !c.archived && hit(c)),
      archived: items.filter((c) => c.archived && hit(c)),
    };
  }, [items, keyword]);

  // 每次重新打开都回到「未编辑 / 未确认」态，避免上次的瞬时态残留
  useEffect(() => {
    if (open) { setRenamingId(null); setConfirmingId(null); }
  }, [open]);

  if (!open && !inline) return null;

  const rowsOf = (list: ConversationSummary[]) => list.map((c) => {
    const active = c.id === activeId;
    const title = itemTitle(c);
    /** 该会话是否正在生成（呼吸点开关，REQ-20261202-004） */
    const streaming = streamingIds?.has(c.id) === true;
    return (
      <div
        key={c.id}
        className={`ki-chat-conv${confirmingId === c.id ? ' ki-chat-conv--row' : ''}`}
        role="menuitem"
        tabIndex={0}
        aria-current={active ? 'true' : undefined}
        aria-disabled={c.corrupted ? 'true' : undefined}
        aria-label={`${title}，${c.messageCount} 条${c.archived ? '，已归档' : ''}${streaming ? '，正在生成' : ''}`}
        title={c.corrupted ? '该会话文件已损坏，无法打开' : streaming ? `${title}（正在生成回答）` : title}
        onClick={() => {
          if (c.corrupted || renamingId === c.id || confirmingId === c.id) return;
          props.onSelect(c.id);
        }}
        onKeyDown={(e) => {
          if (c.corrupted) return;
          if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); props.onSelect(c.id); }
        }}
      >
        {/* 生成中呼吸点（REQ-20261202-004）：**行首**、7px、复用 ki-nav-busy 节奏。
            放在行内容之前而不是 name 内部 —— name 是 ellipsis 容器（overflow:hidden），
            内联点会被裁掉。重命名态也保留：它表达的是"这条会话的流在跑"，与编辑态无关。 */}
        {streaming ? <span className="ki-chat-conv__busy" aria-hidden="true" /> : null}
        {renamingId === c.id ? (
          <input
            className="ki-chat-conv__input"
            // ★ 用真实 title 而非"标题或预览"兜底值：否则改名会把末条预览写成标题，
            //   且预览可能长于 TITLE_MAX_LEN(48) → API-05 直接 400
            defaultValue={c.title}
            maxLength={48}
            aria-label="会话名称"
            autoFocus
            onClick={(e) => e.stopPropagation()}
            onBlur={(e) => {
              const next = e.target.value.trim();
              setRenamingId(null);
              if (next && next !== c.title) props.onRename(c.id, next);
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter') { e.currentTarget.blur(); }
              else if (e.key === 'Escape') { e.currentTarget.value = c.title; e.currentTarget.blur(); }
            }}
          />
        ) : (
          <span className="ki-chat-conv__main">
            <span className="ki-chat-conv__name">{title}</span>
            <span className="ki-chat-conv__time">
              {c.corrupted ? '文件损坏' : formatConvTime(c.updatedAt)}
            </span>
          </span>
        )}

        <span className="ki-chat-conv__count">{c.messageCount} 条</span>

        <span className="ki-chat-conv__acts" onClick={(e) => e.stopPropagation()}>
          {c.corrupted ? null : (
            <>
              <button
                type="button"
                className="ki-chat-conv__act"
                title="重命名"
                aria-label="重命名会话"
                onClick={() => setRenamingId(c.id)}
              ><IconRename /></button>
              <button
                type="button"
                className="ki-chat-conv__act"
                title={c.archived ? '恢复会话' : '归档会话'}
                aria-label={c.archived ? '恢复会话' : '归档会话'}
                onClick={() => props.onArchive(c.id, !c.archived)}
              >{c.archived ? <IconUnarchive /> : <IconArchive />}</button>
            </>
          )}
          <button
            type="button"
            className="ki-chat-conv__act ki-chat-conv__act--del"
            title="删除会话"
            aria-label="删除会话"
            onClick={() => setConfirmingId(c.id)}
          ><IconTrash /></button>
        </span>

        {confirmingId === c.id ? (
          <span className="ki-chat-conv__confirm">
            {/* 文案 + 会话名成块、按钮成块：两者在窄栏（/chat 左栏 260px）里换行，
                而不是让 flex 把按钮压扁（2026-10-13 用户反馈「确认删除按钮太大、取消被挤成椭圆」） */}
            <span className="ki-chat-conv__confirm-msg">
              <span className="ki-chat-conv__confirm-tip">删除后不可恢复</span>
              <b>{title}</b>
            </span>
            {/* 破坏性操作的主按钮放右侧（取消在左），符合平台惯例；靠右由 CSS 的 margin-left: auto 保证 */}
            <span className="ki-chat-conv__confirm-acts">
              <button
                type="button"
                className="ki-chat-btn ki-chat-btn--ghost"
                onClick={() => setConfirmingId(null)}
              >取消</button>
              <button
                type="button"
                className="ki-chat-btn ki-chat-btn--danger"
                onClick={() => { setConfirmingId(null); props.onDelete(c.id); }}
              >确认删除</button>
            </span>
          </span>
        ) : null}
      </div>
    );
  });

  return (
    <div
      ref={rootRef}
      className={`ki-chat-convpop${inline ? ' ki-chat-convpop--inline' : ''}`}
      role="dialog"
      aria-label="会话列表"
      onKeyDown={(e) => {
        if (e.key === 'Escape') { if (!inline) props.onClose(); return; }
        // 重命名进行中不抢焦点：方向键会让输入框 blur，从而静默提交一次改名
        if (renamingId) return;
        if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
        const rows = Array.from(
          rootRef.current?.querySelectorAll<HTMLElement>('.ki-chat-conv:not([aria-disabled="true"])') ?? []
        );
        if (rows.length === 0) return;
        e.preventDefault();
        const at = rows.indexOf(document.activeElement as HTMLElement);
        const next = e.key === 'ArrowDown' ? rows[at + 1] ?? rows[0] : rows[at - 1] ?? rows[rows.length - 1];
        next.focus();
      }}
    >
      <div className="ki-chat-convpop__search">
        <div className="ki-chat-convpop__searchbox">
          <span className="ki-chat-convpop__searchic" aria-hidden="true"><IconSearch /></span>
          <input
            type="search"
            placeholder="搜索会话"
            aria-label="搜索会话"
            value={keyword}
            onChange={(e) => { setKeyword(e.target.value); props.onKeywordChange?.(e.target.value); }}
          />
        </div>
        {inline ? (
          <button
            type="button"
            className="ki-chat-convpop__newicon"
            onClick={props.onCreate}
            aria-label="新建会话"
            title="新建会话"
          ><IconPlus /></button>
        ) : null}
      </div>

      <div className="ki-chat-convpop__body" role="menu">
        {error ? <p className="ki-chat-convpop__err">{error}</p> : null}

        {loading ? (
          <div className="ki-chat-convpop__skel"><i /><i /><i /></div>
        ) : (
          <>
            {recent.length > 0 ? (
              <p className="ki-chat-convpop__group">最近<span className="ki-chat-convpop__group-count">{recent.length}</span></p>
            ) : null}
            {rowsOf(recent)}
            {archived.length > 0 ? (
              <p className="ki-chat-convpop__group">已归档<span className="ki-chat-convpop__group-count">{archived.length}</span></p>
            ) : null}
            {rowsOf(archived)}
            {recent.length + archived.length === 0 && !hasExtra ? (
              <p className="ki-chat-convpop__empty">
                {keyword ? '没有匹配的会话' : '还没有会话，发送第一条消息即可开始'}
              </p>
            ) : null}
          </>
        )}
        {/*
          agent 问答分区（REQ-20261116-003）**不放在 loading 三元里**：
          它有自己的请求与加载态，挂在人工列表的骨架分支下会导致
          「主列表还在转圈时 agent 分区凭空消失」，切 scope 时尤其明显。
        */}
        {bodyExtra}
      </div>

      <div className="ki-chat-convpop__foot">
        <button type="button" className="ki-chat-btn ki-chat-convpop__new" onClick={props.onCreate}>
          <IconPlus />
          <span>新建会话</span>
        </button>
        <button
          type="button"
          className="ki-chat-btn ki-chat-btn--ghost ki-chat-convpop__refresh"
          onClick={props.onRefresh}
          disabled={loading}
          aria-label="刷新会话列表"
          title="刷新会话列表"
        ><IconRefresh /></button>
        <span className="ki-chat-convpop__hint">按 (updatedAt, id) 倒序</span>
      </div>
    </div>
  );
}
