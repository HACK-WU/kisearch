/**
 * ConversationList —— 会话切换器浮层（popover）+ 独立对话页常驻会话栏（inline）
 *
 * inline（`/chat` 左栏）结构：顶部「新建会话 + 折叠」→ 搜索 → 「最近会话」（可折叠）+
 * `bodyExtra`（agent 问答「本地连接 / Token」分组，与最近会话并列）+ 底部「已归档」切换与刷新。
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
import { useDismissOnOutside } from '@/lib/useDismissOnOutside';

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
  /**
   * inline 变体专用（2026-12-30 独立对话页新布局）：顶部「新建会话」右侧的折叠按钮回调。
   * 不传则不渲染该按钮（popover 变体不传）。
   */
  onCollapse?: () => void;
  /** 折叠按钮的无障碍名称（宽屏「折叠会话列表」/ 窄屏「收起会话列表」） */
  collapseLabel?: string;
  /** inline 变体：切到「已归档」视图或刷新归档时通知上层拉取（可返回 Promise 供调用方维持加载态） */
  onShowArchived?: () => Promise<void> | void;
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
/** inline 会话行：会话气泡图标（对齐布局 demo 的行首图标） */
const IconChat = () => (
  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M6 4h12q3 0 3 3v8q0 3-3 3H9l-6 3V7q0-3 3-3Z" />
  </svg>
);
const IconCaret = () => (
  <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true">
    <path d="m4 6 4 4 4-4" />
  </svg>
);

export function ConversationList(props: ConversationListProps): JSX.Element | null {
  const {
    open, items, activeId, loading, error, variant = 'popover', bodyExtra, hasExtra = false, streamingIds,
    onCollapse, collapseLabel, onShowArchived,
  } = props;
  const inline = variant === 'inline';
  const [keyword, setKeyword] = useState('');
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [confirmingId, setConfirmingId] = useState<string | null>(null);
  /** inline：行内「•••」更多菜单当前展开的会话（null = 全收起） */
  const [menuId, setMenuId] = useState<string | null>(null);
  /** inline：行内菜单的视口坐标（position: fixed 锚定触发钮，避开列表滚动容器的 overflow 裁切） */
  const [menuPos, setMenuPos] = useState<{ top: number; left: number } | null>(null);
  /** inline：底部「已归档」视图开关（false = 最近会话，true = 归档会话） */
  const [archiveView, setArchiveView] = useState(false);
  /** inline：「最近会话」分组折叠态（对齐布局 demo 的可折叠分组头） */
  const [recentCollapsed, setRecentCollapsed] = useState(false);
  /** inline：归档列表加载中（与主列表 convLoading 独立，避免切到归档先闪「暂无」再蹦数据） */
  const [archiveLoading, setArchiveLoading] = useState(false);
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
    if (open) { setRenamingId(null); setConfirmingId(null); setMenuId(null); }
  }, [open]);

  // 行内更多菜单：点列表外部（含其它页面区域）收起
  useDismissOnOutside(rootRef, menuId !== null, () => setMenuId(null));
  useEffect(() => {
    if (menuId === null) return undefined;
    const close = (): void => setMenuId(null);
    window.addEventListener('resize', close);
    return () => window.removeEventListener('resize', close);
  }, [menuId]);

  /** inline：切到 / 刷新归档视图（维持本地加载态） */
  const loadArchiveView = (): void => {
    if (!onShowArchived) return;
    setArchiveLoading(true);
    void Promise.resolve(onShowArchived()).finally(() => setArchiveLoading(false));
  };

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
              e.stopPropagation();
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

  /** inline 会话行（2026-12-30 布局改版）：气泡图标 + 标题 + 时间；悬停/选中/聚焦出现「•••」更多菜单 */
  const renderInlineRow = (c: ConversationSummary): JSX.Element => {
    const active = c.id === activeId;
    const title = itemTitle(c);
    const streaming = streamingIds?.has(c.id) === true;
    const menuOpen = menuId === c.id;
    return (
      <div
        key={c.id}
        className={`ki-chat-conv ki-chat-conv--inline${confirmingId === c.id ? ' ki-chat-conv--row' : ''}`}
        role="menuitem"
        tabIndex={0}
        aria-current={active ? 'true' : undefined}
        /* 不给整行挂 aria-disabled：会把行内「删除」按钮一并暴露成禁用；不可打开由 onClick/onKeyDown 拦截 + 文案说明 */
        aria-label={`${title}，${c.messageCount} 条${c.corrupted ? '（文件损坏，不可打开）' : ''}${c.archived ? '，已归档' : ''}${streaming ? '，正在生成' : ''}`}
        title={c.corrupted ? '该会话文件已损坏，无法打开' : streaming ? `${title}（正在生成回答）` : title}
        onClick={() => {
          setMenuId(null);
          if (c.corrupted || renamingId === c.id || confirmingId === c.id) return;
          props.onSelect(c.id);
        }}
        onKeyDown={(e) => {
          // 只承接行自身按键：内部 input / 按钮 / 菜单项的 Enter 与空格不得冒泡成「选中会话」
          if (e.target !== e.currentTarget || c.corrupted || renamingId === c.id || confirmingId === c.id) return;
          if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); props.onSelect(c.id); }
        }}
      >
        {streaming ? <span className="ki-chat-conv__busy" aria-hidden="true" /> : null}
        <span className="ki-chat-conv__ic" aria-hidden="true"><IconChat /></span>
        {renamingId === c.id ? (
          <input
            className="ki-chat-conv__input"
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
              e.stopPropagation();
              if (e.key === 'Enter') { e.currentTarget.blur(); }
              else if (e.key === 'Escape') { e.currentTarget.value = c.title; e.currentTarget.blur(); }
            }}
          />
        ) : (
          <span className="ki-chat-conv__main">
            <span className="ki-chat-conv__name">{title}</span>
          </span>
        )}
        <span className="ki-chat-conv__time">
          {c.corrupted ? '文件损坏' : formatConvTime(c.updatedAt)}
        </span>
        {c.corrupted ? (
          /* 契约「损坏 → 不可打开，只给删除入口」：直接给可点的删除入口（不进更多菜单） */
          <button
            type="button"
            className="ki-chat-conv__more ki-chat-conv__more--del"
            aria-label="删除损坏会话"
            title="删除损坏会话"
            onClick={(e) => { e.stopPropagation(); setConfirmingId(c.id); }}
          >删除</button>
        ) : (
          <button
            type="button"
            className="ki-chat-conv__more"
            aria-label="会话操作"
            aria-haspopup="menu"
            aria-expanded={menuOpen}
            onClick={(e) => {
              e.stopPropagation();
              if (menuOpen) { setMenuId(null); return; }
              // 按按钮在视口中的位置 fixed 定位：下方空间不够才向上翻，避免被滚动容器裁切
              const rect = e.currentTarget.getBoundingClientRect();
              const menuH = 108;
              const below = rect.bottom + 4 + menuH <= window.innerHeight - 8;
              setMenuPos({
                left: Math.max(8, rect.right - 120),
                top: below ? rect.bottom + 4 : Math.max(8, rect.top - menuH - 4),
              });
              setMenuId(c.id);
            }}
          >•••</button>
        )}
        {menuOpen ? (
          <div
            className="ki-chat-conv__menu"
            role="menu"
            style={menuPos ? { top: menuPos.top, left: menuPos.left } : undefined}
            onClick={(e) => e.stopPropagation()}
          >
            <button type="button" role="menuitem" onClick={() => { setMenuId(null); setRenamingId(c.id); }}>重命名</button>
            <button type="button" role="menuitem" onClick={() => { setMenuId(null); props.onArchive(c.id, !c.archived); }}>
              {c.archived ? '恢复会话' : '归档会话'}
            </button>
            <button type="button" role="menuitem" className="ki-chat-conv__menu-del" onClick={() => { setMenuId(null); setConfirmingId(c.id); }}>删除</button>
          </div>
        ) : null}
        {confirmingId === c.id ? (
          <span className="ki-chat-conv__confirm">
            <span className="ki-chat-conv__confirm-msg">
              <span className="ki-chat-conv__confirm-tip">删除后不可恢复</span>
              <b>{title}</b>
            </span>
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
  };

  return (
    <div
      ref={rootRef}
      className={`ki-chat-convpop${inline ? ' ki-chat-convpop--inline' : ''}`}
      role="dialog"
      aria-label="会话列表"
      onClick={() => { if (menuId !== null) setMenuId(null); }}
      onKeyDown={(e) => {
        if (e.key === 'Escape') {
          // inline：先关行内菜单 / 二次确认，不动整个侧栏；popover 才触发关闭
          if (menuId !== null) { setMenuId(null); return; }
          if (confirmingId !== null) { setConfirmingId(null); return; }
          if (!inline) props.onClose();
          return;
        }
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
      {inline ? (
        <div className="ki-chat-convpop__top ki-card__head">
          <strong className="ki-card__title">会话目录</strong>
          <button
            type="button"
            className="ki-chat-convpop__new"
            aria-label="新建会话"
            onClick={() => { setArchiveView(false); setMenuId(null); props.onCreate(); }}
          >
            <IconPlus />
            <span>新建</span>
          </button>
          {onCollapse ? (
            <button
              type="button"
              className="ki-chat-convpop__collapse"
              onClick={onCollapse}
              aria-label={collapseLabel ?? '收起会话列表'}
              title={collapseLabel ?? '收起会话列表'}
            >
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="M3 4h18v16H3ZM9 4v16" />
              </svg>
            </button>
          ) : null}
        </div>
      ) : null}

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
        {inline ? null : (
          <button
            type="button"
            className="ki-chat-convpop__newicon"
            onClick={props.onCreate}
            aria-label="新建会话"
            title="新建会话"
          ><IconPlus /></button>
        )}
      </div>

      <div className="ki-chat-convpop__body" role="menu" onScroll={() => { if (menuId !== null) setMenuId(null); }}>
        {error ? <p className="ki-chat-convpop__err">{error}</p> : null}

        {loading || (inline && archiveView && archiveLoading) ? (
          <div className="ki-chat-convpop__skel"><i /><i /><i /></div>
        ) : inline ? (
          archiveView ? (
            <>
              {archived.length > 0 ? (
                <p className="ki-chat-convpop__group">已归档<span className="ki-chat-convpop__group-count">{archived.length}</span></p>
              ) : null}
              {archived.map(renderInlineRow)}
              {archived.length === 0 && !error ? (
                <p className="ki-chat-convpop__empty">{keyword ? '没有匹配的会话' : '暂无已归档会话'}</p>
              ) : null}
            </>
          ) : (
            <>
              <button
                type="button"
                className="ki-chat-convpop__group ki-chat-convpop__groupbtn"
                aria-expanded={!recentCollapsed}
                onClick={() => setRecentCollapsed((v) => !v)}
              >
                <span>最近会话</span>
                <span className="ki-chat-convpop__groupcaret" aria-hidden="true"><IconCaret /></span>
              </button>
              {recentCollapsed ? null : recent.map(renderInlineRow)}
              {recent.length === 0 && !hasExtra ? (
                <p className="ki-chat-convpop__empty">
                  {keyword ? '没有匹配的会话' : '还没有会话，发送第一条消息即可开始'}
                </p>
              ) : null}
              {/* agent 问答（本地连接 / Token）与「最近会话」并列，不随它一起折叠 */}
              {bodyExtra}
            </>
          )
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
          agent 问答分区（REQ-20261116-003）：popover 变体挂在人工列表末尾（共用搜索框与滚动容器）；
          inline 变体已在上方「最近会话」之后并列渲染（「已归档」视图下不显示）。
        */}
        {inline ? null : bodyExtra}
      </div>

      <div className="ki-chat-convpop__foot">
        {inline ? (
          <>
            <button
              type="button"
              className="ki-chat-convpop__footbtn"
              aria-pressed={archiveView}
              onClick={() => {
                const next = !archiveView;
                setArchiveView(next);
                setMenuId(null);
                setConfirmingId(null);
                if (next) loadArchiveView();
              }}
            >
              {archiveView ? <IconUnarchive /> : <IconArchive />}
              <span>{archiveView ? '返回最近会话' : '已归档'}</span>
            </button>
            <span className="ki-chat-convpop__footsp" />
            <button
              type="button"
              className="ki-chat-convpop__refresh"
              onClick={() => { if (archiveView) loadArchiveView(); else props.onRefresh(); }}
              disabled={loading || archiveLoading}
              aria-label="刷新会话列表"
              title="刷新会话列表"
            ><IconRefresh /></button>
          </>
        ) : (
          <>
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
          </>
        )}
      </div>
    </div>
  );
}
