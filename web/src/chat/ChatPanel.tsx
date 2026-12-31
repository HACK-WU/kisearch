/**
 * ChatPanel —— 右侧常驻对话面板（**视图**）
 *
 * ═══ ★ 两条硬约束（D15）═══
 * 1. **关闭 = 隐藏，不卸载、不中止生成**：本组件在 `open === false` 时返回 `null`
 *    （组件仍在树中，**未卸载**），且状态全在 `chatStore`（AppShell 级）→ 不丢内容
 * 2. **本组件不持有业务状态**：所有业务态从 `store` 读；组件只是视图
 *
 * ⚠️ 因此本文件**不得**出现累积型 `useState`（如 `content` / `reasoning` / 工具步骤）。
 *    一旦把累积态放进组件，关闭面板即丢内容并可能连带 abort —— 正是 D15 要防的。
 *    下列 `useState` 只承载**纯瞬时 UI 态**（输入框文本、浮层开合、编辑草稿、用户展开意图），
 *    它们不随流式推进而累积。
 *
 * ═══ 布局契约（S03 + 2026-10-13 修订）═══
 * · 落位：`ki-shell`（flex 容器）的新 flex 子项，插在 `ki-main` **之后**
 * · 宽度：**用户可拖拽调整**（左边缘手柄 / 方向键 / 双击复位），范围
 *   `320 ~ min(720, 视口一半)`，缺省 380px，偏好持久化在 localStorage
 *   （lib/chatPanelPrefs）；实际宽度写到 CSS 变量 `--ki-chat-dock-w`，
 *   与全屏阅读器的让位宽度**同源**（见 ki.css「E. 全屏阅读器与 AI 面板共存」段）
 * · 窄屏（<1400px）降级为浮层抽屉：宽度不参与布局，故**不渲染拖拽手柄**
 * · `ki-main` 已是 `flex:1; min-width:0` → 不会破坏现有页面
 * · 全屏阅读器（`ki-drawer--fullscreen`）打开时**不再自动收起**：改为并排让位
 *   （REQ-20261009-002 需求 A 拍板；早期"自动收起"行为已移除，见下方同款注释）
 *
 * ═══ 本版界面结构调整（2026-09-28 重设计）═══
 * 走查结论「折叠感重、不像聊天应用」→ 三处 `<details>` 全部换成对话产品构件：
 * · 会话列表 → 头部**会话胶囊 + 切换器浮层**（搜索 / 分组 / 重命名 / 归档 / 删除）
 * · 来源引用 → **编号 chip + 悬停摘要预览**
 * · 思考块与工具进度 → **生成期时间线**（每一步一个节点，进行中带脉冲）
 * 另补：消息级操作条（复制 / 重新生成 / 编辑重发）、空态提问引导、回到底部、提示分级。
 *
 * @see design/S03_前端对话面板与流式对话_DESIGN.md
 * @see demo/chat-panel-redesign/index.html（视觉基准 demo，token 与状态以此为准）
 */

import { Fragment, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { createPortal } from 'react-dom';
import { useLocation, useNavigate, useParams } from 'react-router-dom';
import {
  ackDisclosure,
  archiveConversation,
  compactConversation,
  createConversation,
  deleteConversation,
  getAgentAsk,
  getChatConfig,
  getConversation,
  listAgentAsks,
  getPromptConfig,
  listConversations,
  patchConversation,
  undoCompactConversation,
  ChatApiError,
  // 会话图片（REQ-20261123-006）：上传 / 删除 / 渲染地址
  uploadConversationImage,
  conversationImageUrl,
} from '@/api/chatApi';
import { CHAT_EVENT_REF_MAX_COUNT, CHAT_REF_MAX_COUNT, CHAT_REF_TOTAL_MAX, type ChatConfigOk, type ChatEventRef, type ChatImageRef, type ChatMessage, type ChatProgressStep, type ChatRef, type ChatToolArgsDisplay, type ContextCharsParts, type ConversationSummary, type PromptSkill, type SourceRef } from '@/api/chatContract';
import { ComposerMirror } from './ComposerMirror';
import { SkillSlashMenu } from './SkillSlashMenu';
import { applySkillToken, filterSkills, hasSlashToken, parseSkillTokenIds, slashTriggerAt, splitSkillSegments } from './skillSlash';
import { buildRefCandidate, checkEventRefAdd, checkRefAdd, drawerOfSelection, refDocBudget, refTotalCount, type RefAddResult, type EventRefAddResult } from './refSelection';
import { EventPickerModal } from './EventPickerModal';
// 根散文件的 group 是保留键（`__root__`）：路径段位置整段省略，不留空槽
import { groupPathSegment } from '../lib/rootGroup';
import {
  CONTEXT_MEASURE_NOTE,
  CONTEXT_PART_ROWS,
  canCompactMessages,
  clearContextWarnDismiss,
  contextLevel,
  contextPercentLabel,
  contextRatio,
  contextUsageLabel,
  contextWarnText,
  dismissContextWarn,
  formatKUnit,
  liveContextChars,
  ringProgress,
  shouldShowContextWarn,
} from '@/lib/contextUsage';
import { useScopeValue } from '@/lib/scopeContext';
import { useDismissOnOutside } from '@/lib/useDismissOnOutside';
import { useScopeList } from '@/lib/hooks';
import { SCOPE_SWITCH_LOCKED_REASON, canSwitchScope } from '@/lib/scopeSwitchLock';
import { ScopeSelect } from '@/components/ScopeSelect';
import {
  CHAT_PANEL_DEFAULT_WIDTH,
  CHAT_PANEL_MIN_WIDTH,
  chatPanelWidthUpperBound,
  clampChatPanelWidth,
  readChatPanelWidth,
  writeChatPanelWidth,
} from '@/lib/chatPanelPrefs';
import {
  readChatContentWidth,
  readChatpageSideCollapsed,
  writeChatContentWidth,
  writeChatpageSideCollapsed,
  type ChatContentWidth,
} from '@/lib/chatLayoutPrefs';
import { kiGetModuleInfo } from '@/api/mcpClient';
import { ModuleDrawer } from '@/components/ModuleDrawer';
import { ChatToggleButton } from './ChatToggleButton';
import { ReaderLinkComposer } from '@/components/ReaderLinkComposer';
import { MarkdownPreview, renderMarkdownBlocks, type MarkdownBlock } from '@/components/MarkdownPreview';
import type { ChatStore, DegradedMark, ProgressStep, ReasoningSegment } from './chatStore';
import { INITIAL_STREAMING_STATE, hasAnyStreaming, messageSideKey, streamingConvIds, streamingOf } from './chatStore';
import { buildTimeline, mergeInterleaveItems, layoutAnswerFlow, type TimelineNode } from './answerFlow';
import { SourcesList } from './SourcesList';
import { clearStreamError, getStreamError, skillStep, toolEndStep, toolStartStep, useChatStream } from './useChatStream';
import { ConversationList } from './ConversationList';
import { AgentAskGroups } from './AgentAskGroups';
import { AgentAskDetail } from './AgentAskDetail';
import type { AgentAskDetail as AgentAskDetailData, AgentAskGroup } from '@/api/chatContract';
import { aiSettingsHref } from '@/lib/aiSettingsUrl';
import { onChatConfigSaved } from '@/lib/chatConfigEvents';
import { Icon } from '@/components/icons';

/**
 * agent 问答详情的失败文案（REQ-20261116-003 · S-03 §4）。
 * 三个码分别对应"记录没了 / 过期了 / 文件坏了"，用户能据此决定是重开问答还是放弃。
 */
function agentAskFailText(code?: string): string {
  if (code === 'AGENT_ASK_PAST_RETENTION') return '该问答已超过保留期';
  if (code === 'AGENT_ASK_CORRUPTED') return '该问答文件已损坏';
  if (code === 'AGENT_ASK_NOT_FOUND') return '该问答已不存在';
  return '无法打开该问答';
}

export interface ChatPanelProps {
  store: ChatStore;
  /** 由 AppShell 控制（对应顶部开关按钮，D15） */
  open: boolean;
  /** 仅隐藏面板，保留当前对话、草稿与进行中的生成。 */
  onClose: () => void;
  /**
   * 呈现变体（REQ-20261008-001）：
   * · `dock`（默认）：右侧 380px 常驻面板（窄屏转浮层），头部含标题/会话胶囊/关闭钮
   * · `page`：独立对话页（/chat）——保留工作台侧栏；页面自带 64px 全局栏（在 AppShell），
   *   内部双栏（左：常驻会话列表 268px；右：导航条 + 对话区限宽 880px 居中），配置入口在导航条；
   *   会话深链 /chat/:convId 由本组件同步
   */
  variant?: 'dock' | 'page';
}

/**
 * 窄屏降级阈值（初值）。
 *
 * ⚠️ **待校准**：前置门②（真实页面布局基线 1280/1440/1600）未清，
 * 此处取保守初值 1400px —— **不得据此声称已达成 R3 的窄屏降级验收**。
 * 真实 `/browse` 基线测定后回填（见 `design/S03` §3.2 的算式）。
 */
const CHAT_DOCK_MIN_VIEWPORT = 1400;

/**
 * 独立对话页左栏「常驻 / 抽屉」的断点（REQ-20261016-004；2026-12-30 布局改版对齐 demo：1024 → 960）。
 *
 * ⚠️ **必须与 ki.css 的 `@media (min-width: 960px)` / `(max-width: 959px)` 一致**：
 * ≥ 此宽度左栏常驻在 grid 里，折叠按钮收起/展开；< 此宽度左栏转 fixed 抽屉，按钮只打开抽屉
 * （**不回写折叠偏好** —— 把窗口缩小不该静默丢掉桌面上的选择）。
 */
const CHAT_PAGE_SIDE_MIN_VIEWPORT = 960;

const MAX_SEND_CHARS = 20000;

/** 空态快捷提问（2026-12-30 布局 demo .quick）：点击只把问题填入草稿，不自动发送 */
const CHAT_QUICK_PROMPTS: ReadonlyArray<{ icon: string; text: string }> = [
  { icon: 'hash', text: '总结最近的事件' },
  { icon: 'search', text: '查找相关文档' },
  { icon: 'file', text: '梳理技术方案' },
];

/**
 * 单条消息最多几张图片（REQ-20261123-006）。
 *
 * 与后端 `llm.maxImagesPerMessage` 的**默认值**保持一致；真正的闸门在服务端
 * （超限 400 `IMAGE_COUNT_EXCEEDED`），这里只为不让用户白传。
 */
const MAX_PENDING_IMAGES_FALLBACK = 4;

/** 本地文件 → dataURL（上传接口吃这个形态；服务端照样按魔数校验，不信前缀） */
function readFileAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result ?? ''));
    reader.onerror = () => reject(new Error(`读取本地文件失败：${file.name || '未命名'}`));
    reader.readAsDataURL(file);
  });
}

/**
 * `/` 过滤词的长度上限（字符）。
 *
 * 超过即视为"用户已经不在选 skill（而是在写正文）" → 收起浮层，别挡住输入。
 * 取值依据：最长的 skill 名称约 20 字符，中文描述搜索通常 2~6 字；40 足够宽容。
 */
const SLASH_QUERY_MAX = 40;

/** 环形指示几何：viewBox 20×20、半径 8 → 周长用于 `stroke-dasharray/offset` */
const RING_RADIUS = 8;
const RING_CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS;

/**
 * 深链被拒的提示时长。
 *
 * 这类提示只解释"为什么没打开那条链接"，用户读完即失去意义；而它渲染在会话列表槽里，
 * 回落 /chat 后若一直挂着，看起来像列表本身坏了（用户报的"红字不会消失"）。
 * 与列表读取失败区分：后者常驻到下次成功刷新。
 */
const CONV_REJECT_NOTICE_MS = 6000;

export function ChatPanel({ store, open, onClose, variant = 'dock' }: ChatPanelProps): JSX.Element | null {
  const isPage = variant === 'page';
  /** 顶栏 scope（全局）；只有对话 scope 处于跟随态时才生效（REQ-20261224-003） */
  const topScope = useScopeValue();
  /**
   * scope 列表（顶栏 `ScopeSelect` 常驻预热、`staleTime` 30s → 这里通常命中缓存，不额外发请求）。
   *
   * ★ 只用于把提示文案里的名字标成「视图」/「知识库」：视图与知识库共用同一套 scope
   *   命名空间，写死「知识库」会把视图名说错（用户报的文案 Bug）。
   */
  const scopeList = useScopeList();
  const stream = useChatStream(store);
  // ── 会话深链（page 专属，URL 契约见 REQ-20261008-001 design/ui-design.md §2.4）──
  // agent 问答详情走独立路由 `/chat/ask/:askId`（不复用 `/chat/:convId`：
  // 后者会触发 `GET /conversations/:id` 的 404 噪声与"会话已删除"兜底）
  const { convId: urlConvId, askId: urlAskId } = useParams<{ convId?: string; askId?: string }>();
  const navigate = useNavigate();
  /** 当前路由路径：图片预览状态要随路由离开清掉（dock 常驻不卸载，只靠 open/conv/scope 不够） */
  const routePathname = useLocation().pathname;

  // ── 订阅常驻 store（订阅式而非快照：流式推进需要组件重渲染）──
  const state = useSyncExternalStoreCompat(store);
  /**
   * 生效的对话 scope（REQ-20261224-003）：`convScope` 为 null = 跟随顶栏；
   * 手动切换后保持独立（顶栏再变也不跟随）。全链（会话列表 / 新建 / 发送 / 引用 / 深链守卫）
   * 一律读这份派生值，不各自读顶栏。
   */
  const scope = state.convScope ?? topScope;
  const streamingAny = hasAnyStreaming(state);

  const [config, setConfig] = useState<ChatConfigOk | null>(null);
  const [configError, setConfigError] = useState<string | null>(null);
  const [draft, setDraft] = useState('');
  /** 按消息 id + 思考段 key 独立保存展开态，不因新 chunk 强制收起（S05 §3.1）。 */
  const [reasoningExpanded, setReasoningExpanded] = useState<Record<string, Record<string, boolean>>>({});
  /** 来源引用点击后打开的原文（R20） */
  const [viewing, setViewing] = useState<{
    module: string;
    group: string;
    /** 命中片段 → 复用 ModuleDrawer 既有的 `highlightQuery`（不新建高亮机制） */
    query: string;
    /** 该文档真实所属库（来源引用带 `scope` 时才有；视图下取图/编辑要用它） */
    member?: string;
  } | null>(null);
  const listRef = useRef<HTMLDivElement>(null);

  // ── 会话列表与当前会话（P0-3：历史会话管理）──
  const [convs, setConvs] = useState<ConversationSummary[]>([]);
  /** 已归档会话：默认列表接口不含，打开浮层时按需拉（见 loadArchived） */
  const [archivedConvs, setArchivedConvs] = useState<ConversationSummary[]>([]);
  const [convLoading, setConvLoading] = useState(true);
  /** 会话区错误（列表读取 / 切换 / 新建 / 删除失败）——渲染在浮层内，不再与发送失败混用 */
  const [convError, setConvError] = useState<string | null>(null);
  /**
   * 会话区错误的两个"生命周期"（见 `showConvError`）：
   * - **常驻**：列表读取 / 重命名 / 删除等失败 —— 留到下次成功刷新，否则用户不知道列表是坏的；
   * - **短时**：深链被拒这类"一次性说明" —— 到点自动收起，避免回落成功后红字长期占据列表槽。
   */
  const convErrorTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  /** 清空 + 取消待执行的自动收起（有新错误时也必须取消，否则旧定时器会清掉新错误） */
  const clearConvError = useCallback((): void => {
    if (convErrorTimerRef.current !== null) {
      clearTimeout(convErrorTimerRef.current);
      convErrorTimerRef.current = null;
    }
    setConvError(null);
  }, []);
  /**
   * @param autoClearMs 传了就是短时提示（到时自动收起），不传为常驻
   */
  const showConvError = useCallback((message: string, autoClearMs?: number): void => {
    clearConvError();
    setConvError(message);
    if (autoClearMs !== undefined) {
      convErrorTimerRef.current = setTimeout(() => {
        convErrorTimerRef.current = null;
        setConvError(null);
      }, autoClearMs);
    }
  }, [clearConvError]);
  // page 变体每次进路由都会卸载：不留悬挂定时器（dock 不卸载，此清理等于空转）
  useEffect(() => () => {
    if (convErrorTimerRef.current !== null) clearTimeout(convErrorTimerRef.current);
  }, []);
  /** 发送 / 生成失败的错误提示（N4）：与 convError 分开，避免串到会话列表槽 */
  const [sendError, setSendError] = useState<string | null>(null);
  /**
   * 待发图片（REQ-20261123-006）：**组件本地状态**，不进 chatStore ——
   * 它是"这一问要带什么"，既不是会话数据也不同步到多面板；刷新即清空符合直觉。
   */
  const [pendingImages, setPendingImages] = useState<ChatImageRef[]>([]);
  const [imageUploading, setImageUploading] = useState(false);
  const imageInputRef = useRef<HTMLInputElement | null>(null);
  /**
   * 用户消息图片的页内放大预览（REQ-20261215-001）——**纯瞬时 UI 态**（不进 chatStore）。
   * 只记录当前放大的图片地址；关闭即清空，刷新 / 切会话不保留。
   * ⚠️ 状态 / ref / effect 必须在 `if (!open) return null` 早退**之前**（Rules of Hooks）。
   */
  const [previewImage, setPreviewImage] = useState<{ url: string } | null>(null);
  /** 打开预览的缩略图入口：关闭后把焦点还回去（Esc 与点遮罩共用同一出口） */
  const previewTriggerRef = useRef<HTMLElement | null>(null);
  /** 打开预览（记录触发元素，供关闭后还原焦点） */
  const openImagePreview = useCallback((url: string, trigger: HTMLElement): void => {
    previewTriggerRef.current = trigger;
    setPreviewImage({ url });
  }, []);
  /** 关闭预览：清空遮罩并异步把焦点还给原缩略图（等遮罩卸载后再聚焦） */
  const closeImagePreview = useCallback((): void => {
    setPreviewImage(null);
    const trigger = previewTriggerRef.current;
    previewTriggerRef.current = null;
    if (trigger && trigger.isConnected) {
      window.setTimeout(() => {
        if (trigger.isConnected) trigger.focus();
      }, 0);
    }
  }, []);
  /**
   * 面板隐藏 / 切 scope / 切会话 / 路由离开时清掉预览（不还原焦点 —— 入口已隐藏或换掉，不能把焦点拉回去）。
   * 依赖 state.activeConvId 而不是每次渲染：流式更新不会关闭预览；含 routePathname：
   * dock 宿主不随路由卸载，浏览器前进/后退时不能把遮罩留在新页面上。
   */
  useEffect(() => {
    previewTriggerRef.current = null;
    setPreviewImage(null);
  }, [open, scope, state.activeConvId, routePathname]);
  /** Esc 关闭预览：捕获阶段接住，避免同一次 Esc 又触发其它返回逻辑（同 DocDeleteDialog 口径） */
  useEffect(() => {
    if (!previewImage) return undefined;
    const onKey = (e: KeyboardEvent): void => {
      if (e.key !== 'Escape') return;
      e.stopPropagation();
      closeImagePreview();
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [previewImage, closeImagePreview]);
  /**
   * 张数上限的**生效值**：以服务端配置为准（`llm.maxImagesPerMessage`），
   * 缺省才回落到内置默认。前后端同一口径 —— 否则"前端允许 4 张、后端按 2 拒绝"
   * 会让用户白传两张再收到一句 400。
   */
  const maxPendingImages = config?.maxImagesPerMessage ?? MAX_PENDING_IMAGES_FALLBACK;
  /** 入口是否可用：必须模型声明支持读图（旧 daemon 不返回该字段 → 视为不支持） */
  const imageInputEnabled = config?.supportsImages === true;
  /** 会话切换器浮层开合（瞬时 UI 态，不进 store） */
  const [convPopOpen, setConvPopOpen] = useState(false);
  /**
   * 对话配置层开合。
   *
   * ⚠️ 2026-11-15 起**面板不再就地渲染配置层**：AI 配置统一由 `/settings/ai` 承载
   *   （`openAiSettings`）。两处各持一份草稿、保存又是整份 PUT ⇒ 后写覆盖先写且无版本号，
   *   所以这里只保留状态位（仍被 skill 缓存失效的 effect 引用），不再置 true。
   */
  const [cfgOpen, setCfgOpen] = useState(false);
  /** 引用选择器开合（纯瞬时 UI 态，REQ-20261009-002 需求 B） */
  const [refPickerOpen, setRefPickerOpen] = useState(false);
  /** 事件选择器（REQ-20261217-003）：与文档引用选择器并列，关文件选择器时互不影响 */
  const [eventPickerOpen, setEventPickerOpen] = useState(false);
  /** page 窄屏（<640）合并后的「添加引用」菜单开关（2026-12-30 布局：引用入口合并） */
  const [addRefMenuOpen, setAddRefMenuOpen] = useState(false);
  const addRefMenuRef = useRef<HTMLDivElement | null>(null);
  useDismissOnOutside(addRefMenuRef, addRefMenuOpen, () => setAddRefMenuOpen(false));
  useEffect(() => {
    if (!addRefMenuOpen) return undefined;
    const onKey = (e: KeyboardEvent): void => { if (e.key === 'Escape') setAddRefMenuOpen(false); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [addRefMenuOpen]);
  /** 「+ 整篇」读取正文中（纯瞬时 UI 态；读取失败要能在原地看到原因，不静默） */
  const [docRefBusy, setDocRefBusy] = useState(false);
  /**
   * `/` 斜杠点名 skill（2026-11-12）—— 全部是**纯瞬时 UI 态**（不累积、不跨挂载）。
   *
   * ★ 业务事实只有一处：草稿文本里的 `/名称`。发送时用 `parseSkillTokenIds` 现解析，
   *   所以「手删 token」天然等于取消点名，不存在"看不见却仍生效"的隐藏状态。
   * ★ `slash.start/caret` 记录触发时的文本坐标：插入时按它们做替换，
   *   不能用「当前光标」—— 从按下 `/` 到回车选中之间用户可能已经移动过光标。
   */
  const [slash, setSlash] = useState<{ start: number; query: string; caret: number } | null>(null);
  const [slashActive, setSlashActive] = useState(0);
  /** 输入框元素（浮层定位与点外判定的锚点；`taRef` 不触发重渲染，故另存一份 state） */
  const [composerEl, setComposerEl] = useState<HTMLTextAreaElement | null>(null);
  /** 选中候选后要把光标放回的位置（提交后由 effect 设置，见下方 pendingCaret effect） */
  const [pendingCaret, setPendingCaret] = useState<number | null>(null);
  /** 已启用 skill（null = 还没拉过；配置层关闭后失效重拉） */
  const [skillList, setSkillList] = useState<PromptSkill[] | null>(null);
  const [skillLoading, setSkillLoading] = useState(false);
  const [skillError, setSkillError] = useState<string | null>(null);
  const skillCacheRef = useRef<PromptSkill[] | null>(null);
  const skillPromiseRef = useRef<Promise<PromptSkill[]> | null>(null);
  const slashMenuId = useId();
  /** 上下文用量明细面板开合（纯瞬时 UI 态，REQ-20261013-001） */
  const [ctxPanelOpen, setCtxPanelOpen] = useState(false);
  /**
   * 明细面板是否被**点击**固定（hover 打开是临时的：移开即收；点开后移开不收）。
   * 触屏与键盘没有 hover：靠点击/聚焦打开（见 `ctxRingProps`）。
   */
  const [ctxPanelPinned, setCtxPanelPinned] = useState(false);
  /** hover 关闭的延时句柄（环与面板之间有输入框，鼠标穿行会先 leave —— 留缓冲避免闪） */
  const ctxCloseTimer = useRef<number | null>(null);
  /** 明细面板的 DOM id（`useId`：dock 与 /chat page 两个实例并发挂载时不得撞 id） */
  const ctxPopId = useId();
  /** 压缩进行中（防重复点击；同时用于按钮禁用与文案） */
  const [compactBusy, setCompactBusy] = useState(false);
  /** 压缩的**二次确认**（不可逆操作：第一次点只变成确认态，不直接执行） */
  const [compactConfirm, setCompactConfirm] = useState(false);
  /** 压缩 / 撤销的结果反馈（成功降幅 或 失败原因） */
  const [compactMsg, setCompactMsg] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null);
  /** 本会话已「忽略」的阈值提示（`{convId}:{level}`）；持久部分在 localStorage */
  const [ctxWarnMuted, setCtxWarnMuted] = useState<string | null>(null);
  /**
   * 「加入引用」待选模式（用户走查修正：**不再弹模态框**，直接在正在读的正文里划选）。
   *
   * 范式与文档编辑器「添加链接」一致：先点按钮 → 再选内容 → 自动加入。
   * ⚠️ 本状态与下方 effect 都必须在 `if (!open) return null` **早退之前**（Rules of Hooks）。
   */
  const [refArmed, setRefArmed] = useState(false);

  /**
   * 引用相关轻提示（**3s 自动消失**）。
   *
   * 为什么不复用 store 的 `notice`：那是"需要用户处置"的**常驻**提示（`done.warning` 的
   * 「本轮回答可能不完整」也走它），自动消失会让用户错过；而「已加入引用」只是即时反馈
   * —— 用户走查反馈：该提示不会自动消失，一直挡在输入框上方。
   */
  const [refToast, setRefToast] = useState('');
  useEffect(() => {
    if (!refToast) return;
    const t = window.setTimeout(() => setRefToast(''), 3000);
    return () => window.clearTimeout(t);
  }, [refToast]);

  /** 当前是否在独立对话页（/chat）—— 多实例门控用（见下方 Ctrl+L effect） */
  const isChatRoute = routePathname.startsWith('/chat');

  /**
   * 把**当前选区**加入引用（两条入口共用：划选 mouseup / Ctrl+L 快捷键）。
   *
   * 判定与守卫全部来自 `chat/refSelection.ts`（**单一来源**，防两条入口漂移成
   * "一条拦得住、另一条放到发送时才 400"）；本函数只做「读 store → 派发 → 给反馈」。
   * 返回结果供调用方决定后续（是否退出 armed 等）；`message` 为空表示静默忽略。
   *
   * ⚠️ 必须是 hook 区内的 useCallback（在 `if (!open) return null` 早退之前）：
   * 下方 mouseup effect 与 Ctrl+L effect 都要用它，而 effect 是钩子。
   */
  const addRefFromSelection = useCallback((selection: Selection | null): RefAddResult => {
    const raw = selection?.toString() ?? '';
    if (!raw.trim()) return { ok: false, reason: 'empty', message: '' };
    const drawer = drawerOfSelection(selection);
    const candidate = buildRefCandidate(raw, drawer);
    if (!candidate) return { ok: false, reason: drawer ? 'no-doc' : 'not-in-drawer', message: '' };
    const cur = store.getState().pendingRefs;
    const result = checkRefAdd(cur, candidate, store.getState().pendingEventRefs);
    if (!result.ok) {
      if (result.message) setRefToast(result.message);
      return result;
    }
    store.dispatch({ type: 'setRefs', refs: [...cur, result.ref] });
    setRefToast(result.message);
    return result;
  }, [store]);

  useEffect(() => {
    if (!refArmed) return;
    const onUp = (): void => {
      const selection = window.getSelection();
      const result = addRefFromSelection(selection);
      // 选区不构成引用（空 / 不在查看器内 / 无文档名）→ 静默忽略（既有行为）
      if (!result.ok) return;
      setRefArmed(false);
      // 加入后清掉选区：避免用户误以为"同一段还能再划一次"（既有行为，勿删）
      selection?.removeAllRanges();
    };
    document.addEventListener('mouseup', onUp);
    return () => document.removeEventListener('mouseup', onUp);
  }, [refArmed, addRefFromSelection]);

  /**
   * `Ctrl+L`：把**选中的文档内容**加入引用（2026-10-15 需求 ②）。
   *
   * 三条硬约束（需求分析定稿）：
   *   ① **条件式拦截** —— 只有"选区落 `.ki-drawer` 且有文档名"时才 `preventDefault`；
   *      其余一律放行浏览器默认行为（Ctrl+L 聚焦地址栏是用户的既有习惯，不可无条件劫持）。
   *   ② **面板未开时自动打开**（开合真相是 `store.open`，URL `chat=1` 由 AppShell 镜像）：
   *      面板关闭 = `return null` 隐藏但**未卸载**，本监听器仍然有效。
   *   ③ 复用 `addRefFromSelection`（与划选路径同一套守卫与文案）。
   *
   * 多实例门控：`/chat` 页同时挂载 page 实例（可见）与 dock 实例（被路由派生收起），
   * 二者共享同一 store ⇒ 只让当前可见的那个响应（否则会重复加入并弹出第二个面板）。
   * 与 mouseup 路径的差异：加入后**不清选区** —— 用户可能接着按 Ctrl+F 用同一段文本查找。
   */
  useEffect(() => {
    if (!isPage && isChatRoute) return;
    const handler = (event: KeyboardEvent): void => {
      if (event.repeat || event.shiftKey || event.altKey) return;
      if (!(event.ctrlKey || event.metaKey) || (event.key !== 'l' && event.key !== 'L')) return;
      const selection = window.getSelection();
      // 条件式拦截：先确认"这次按键能构成一次引用"，不能构成就什么都不做（放行地址栏）
      if (!buildRefCandidate(selection?.toString() ?? '', drawerOfSelection(selection))) return;
      event.preventDefault();
      if (!open) store.dispatch({ type: 'setOpen', open: true });
      const result = addRefFromSelection(selection);
      if (result.ok) setRefArmed(false);
    };
    window.addEventListener('keydown', handler);
    return () => window.removeEventListener('keydown', handler);
  }, [isPage, isChatRoute, open, store, addRefFromSelection]);
  /** 左栏会话抽屉开合（page 窄屏 <960px 专用，瞬时 UI 态） */
  const [sideOpen, setSideOpen] = useState(false);
  const chipRef = useRef<HTMLDivElement>(null);
  /** T12 确认请求进行中（防重复点击） */
  const [ackBusy, setAckBusy] = useState(false);
  /** 编辑重发（R24）：正在编辑的 user 消息 id 与草稿 */
  const [editing, setEditing] = useState<{ msgId: string; text: string } | null>(null);
  /** 复制反馈（消息 id → 已复制） */
  const [copiedId, setCopiedId] = useState<string | null>(null);
  /** 用户是否已滚离底部（决定「回到底部」浮标是否出现） */
  const [atBottom, setAtBottom] = useState(true);
  /**
   * 发送 / 建会话的并发闸门。
   *
   * ★ 为什么需要发送锁：`blocked` 是**渲染期快照**，而该会话的 `active` 要到
   *   `streamStart`（在 `await createNewConversation()` **之后**）才变 true ——
   *   中间这段"网络往返窗口"内连点两次发送，会各自建出一条会话（首屏无会话时尤其明显）。
   * ★ `creatingRef` 存**在途 promise**（而非布尔）：并发调用直接复用同一次创建，天然去重。
   * ★ 2026-12-02（REQ-20261202-004）改为**按会话**记录：原先是全局布尔，A 的 send
   *   在 await 期间会把 B 的发送一起挡掉（"生成中不可发"从全局收窄到会话级之后，
   *   这把锁也必须跟着收窄，否则多会话并发形同虚设 —— 浏览器实测 C1 用例即此缺陷）。
   */
  const sendLocksRef = useRef<Set<string>>(new Set());
  /** 会话 id 未定时（首屏惰性建会话）的临时锁键 */
  const NO_CONV_LOCK = '__new__';
  const creatingRef = useRef<Promise<string> | null>(null);
  const creatingScopeRef = useRef<string | null>(null);
  const selectionSeqRef = useRef(0);
  const operationSeqRef = useRef(0);
  const [readyScope, setReadyScope] = useState<string | null>(null);
  const [openingConv, setOpeningConv] = useState(false);
  /**
   * 当前 scope 的镜像 ref —— 用于丢弃"上一个 scope 的迟到响应"。
   *
   * ★ 为什么需要：切 scope 后旧请求仍在飞行，回来后 `setConvs` 会把旧 scope 的列表
   *   覆盖到新 scope 上，用户就能从浮层点开别的 scope 的会话（后端按 id 跨 scope 解析）。
   */
  const scopeRef = useRef(scope);
  scopeRef.current = scope;
  /**
   * 地址栏会话 id 的实时值（渲染期同步，与上方 `scopeRef` 同一写法）。
   *
   * ★ 为什么需要：切 scope 的 layout effect 要判断"此刻地址栏指向哪个会话"，而 URL 参数
   *   不在它的依赖里（列进去会让每次会话切换都重跑重置块），只能靠 ref 拿实时值。
   */
  const urlConvIdRef = useRef<string | null>(urlConvId ?? null);
  urlConvIdRef.current = urlConvId ?? null;
  /**
   * 切 scope 时被判定为**过期**的地址栏会话 id（它属于上一个 scope）。
   *
   * ★ 为什么需要：在 `/chat/:convId` 页面上直接切 scope 时，地址栏仍挂着旧会话；
   *   若照旧把它当深链，会走 `openConversationGuarded` 并被 scope 守卫拒绝 ——
   *   于是**每次切 scope** 都往会话列表落一条"已拒绝打开"红字（用户报的 Bug）。
   *   跨 scope 门禁本身是对的（防把旧 scope 的会话打开并写入），错的是"切 scope 后
   *   把上一 scope 遗留的地址当外部深链"。
   * ★ 为什么记"过期 id"而不是一个一次性布尔标记：dev 的 StrictMode 会重跑 effect，
   *   "消费即清零"的写法第二次执行时会把旧 URL 又当深链，问题照旧。
   */
  const staleUrlConvRef = useRef<string | null>(null);
  /**
   * 深链跨库打开时标记「本次 scope 变化由该深链主动发起」（REQ-20261224-003）：
   * 让切 scope 副作用不要把地址栏会话判成过期，否则新 scope 初始选中会先落到其它会话再跳回。
   */
  const keepUrlConvRef = useRef(false);
  /** scope 列表的实时值（同上，供守卫在异步回调里判「视图 / 知识库」） */
  const scopeListRef = useRef(scopeList.data);
  scopeListRef.current = scopeList.data;
  /**
   * 名字 → 「视图 x」/「知识库 x」/「x」。
   *
   * 视图与知识库共用 scope 命名空间，提示里不能一概写成"知识库"；列表未就绪、
   * 或名字不在列表里（已删除 / 旧版 daemon）时不猜类型，只给名字。
   */
  const scopeLabel = useCallback((name: string): string => {
    const data = scopeListRef.current;
    if (data) {
      if ((data.views ?? []).some((v) => v.view === name)) return `视图「${name}」`;
      if (data.scopes.some((s) => s.scope === name)) return `知识库「${name}」`;
    }
    return `「${name}」`;
  }, []);
  /**
   * 「scope 是否变化」的判定锚点（`null` = 本实例尚未挂载过）。
   *
   * ★ 为什么必须是「变化」而不能是「挂载」：本组件有两个挂载点 —— AppShell 的常驻
   *   dock（一次挂载后长期在树）与 `/chat` 独立页（`page` 变体，**每次从其它 tab
   *   进入该路由都会重新挂载**）。而下方的重置块含 `stream.abort()`，它掐断的是
   *   **全局**进行中的流（`useChatStream` 的 ctrl 是模块级）—— 一旦"挂载"也执行，
   *   用户在别的页面点开「AI 对话」就会把正在生成的回答杀掉，与
   *   `useChatStream` 的「组件卸载不中止流」/ N2「切路由不断流」口径**直接相反**。
   *
   *   实测（2026-10-14，隔离实例 + mock 慢速上游）：在 /search 的 dock 生成中点
   *   「AI 对话」→ 1.5s 内流被 abort（mock 收到 client-abort），回答停在半截并标
   *   「已中止」；从 /chat 切到 /search 期间流则照常推进（切走不断、切回才被这段杀掉）。
   *
   * ★ 2026-12-02（REQ-20261202-004）起 `stream.abort()` 会停**全部会话**的流：
   *   分桶后切 scope 仍必须停全部（跨库续流会把内容写进错误 scope 的会话文件）。
   */
  const scopeInitRef = useRef<string | null>(null);
  useLayoutEffect(() => {
    const isFirstMount = scopeInitRef.current === null;
    const scopeChanged = !isFirstMount && scopeInitRef.current !== scope;
    scopeInitRef.current = scope;
    selectionSeqRef.current += 1;
    operationSeqRef.current += 1;
    sendLocksRef.current.clear();
    creatingRef.current = null;
    creatingScopeRef.current = null;
    // ★ 只有「切 scope」才中止**全部**流并清空当前会话。
    //   跨库不续流：切 scope 后检索/落盘都按新 scope 执行，旧 scope 的在途回答继续跑
    //   只会把结果写进新 scope 的会话（数据错位），所以这里是唯一"必须一刀切"的时机。
    //   首次挂载保留全局态：用户从别的页面进入 /chat 要能接着看正在生成的回答。
    if (scopeChanged) {
      // 地址栏里的会话属于即将离开的 scope：不再是有效深链（见 staleUrlConvRef 注释）。
      // 例外：深链主动触发的切 scope 要保留它，好让新 scope 的初始选中直接打开该会话。
      staleUrlConvRef.current = keepUrlConvRef.current ? null : urlConvIdRef.current;
      keepUrlConvRef.current = false;
      // 切 scope 不是由讨论请求发起的（用户手动切了）→ 丢弃悬空请求，避免随后被拉回目标库
      const pendingDiscuss = store.getState().discussRequest;
      if (pendingDiscuss && pendingDiscuss.targetScope !== scope) {
        store.dispatch({ type: 'setDiscussRequest', request: null });
      }
      // abort() 不传参 = 停全部会话的流（分桶后语义），跨库不续流
      stream.abort();
      // ★ 清掉所有会话的流式桶（REQ-20261202-004）：这些桶属于即将离开的 scope，
      //   留着它们的唯一效果是让「生成中」的导航点/呼吸点在切库后仍然亮着，
      //   而实际上早已 abort。`streamDrop` 纯丢弃、不产生消息。
      //   旁挂 map（degraded / progress / reasoningSegs）同样按会话前缀清理 ——
      //   否则切库后这些条目永久留存（`setActiveConv` 只重置"当前会话视角"的那几张表，
      //   按 `${convId}:` 存的条目不在其中）。
      const leavingConvIds = new Set<string>(Object.keys(store.getState().streamingByConv));
      const st = store.getState();
      for (const k of Object.keys(st.degradedByMessage)) leavingConvIds.add(k.slice(0, k.lastIndexOf(':')));
      for (const k of Object.keys(st.progressByMessage)) leavingConvIds.add(k.slice(0, k.lastIndexOf(':')));
      for (const k of Object.keys(st.reasoningSegsByMessage)) leavingConvIds.add(k.slice(0, k.lastIndexOf(':')));
      for (const prevId of leavingConvIds) {
        if (prevId) store.dispatch({ type: 'streamDrop', convId: prevId });
      }
      store.dispatch({ type: 'setActiveConv', convId: null });
      // 事件引用只在**切 scope** 清空（REQ-20261217-003）：首次挂载不清 —— 从事件页
      // 「在对话中讨论」预置的 pendingEventRefs 需在 /chat 新挂载的 page 实例上存活；
      // 同 scope 下 dock 与 page 共享同一 store，也不应被挂载清空。
      store.dispatch({ type: 'setEventRefs', eventRefs: [] });
    }
    setReadyScope(null);
    setOpeningConv(false);
    setConvs([]);
    setArchivedConvs([]);
    setEditing(null);
    setViewing(null);
    setDraft('');
    // `/` 候选浮层随 scope 收起（草稿已清空，浮层再挂着就是幽灵）
    setSlash(null);
    // 引用随 scope 清空（REQ-20261009-002 R10：绝不把 A scope 的文档名带入 B scope）
    store.dispatch({ type: 'setRefs', refs: [] });
    setSendError(null);
    clearConvError();
    setAtBottom(true);
  }, [scope, store, stream, clearConvError]);

  /** 列表 + 已归档合并（浮层分组与当前会话名都从这份取） */
  const allConvs = useMemo(() => [...convs, ...archivedConvs], [convs, archivedConvs]);
  /** 当前会话的展示名（胶囊上显示）：优先列表里的标题，回落到预览或占位 */
  const activeConv = useMemo(
    () => allConvs.find((c) => c.id === state.activeConvId) ?? null,
    [allConvs, state.activeConvId]
  );
  /**
   * 「重新生成」只对**最后一条 assistant** 开放。
   *
   * ★ API-11 的语义是"定位最后一条 user 重新作答并替换其后的 assistant"（R23，
   *   `messageCount` 不变）。挂在历史气泡上会让用户以为重跑的是那一条，
   *   实际悄悄重跑了最新一轮 —— 语义错配比没有入口更糟。
   */
  const lastAssistantId = useMemo(() => {
    for (let i = state.messages.length - 1; i >= 0; i--) {
      if (state.messages[i]!.role === 'assistant') return state.messages[i]!.id;
    }
    return null;
  }, [state.messages]);
  const activeConvTitle = activeConv
    ? (activeConv.title.trim() || activeConv.lastMessagePreview.trim() || '（空会话）')
    : state.activeConvId ? '当前会话' : '未选择会话';

  /**
   * 切换会话：**不中止任何流**（REQ-20261202-004，2026-12-02 用户拍板）。
   *
   * ★ 原实现在这里 `stream.abort()` —— 那是"单流模型"下的必然：切走后新会话的
   *   chunk 会写进当前 `messages`。分桶后不再需要：每条流写自己的桶，切走只是
   *   换"正在看哪个桶"，后台流照常推进（用户诉求原文：「不然我切过去时为了啥」）。
   */
  const openConversation = useCallback(
    async (id: string): Promise<void> => {
      const reqScope = scopeRef.current;
      const selection = ++selectionSeqRef.current;
      const s = store.getState();
      if (s.activeConvId === id && s.messages.length > 0 && !s.messages.some((m) => m.id.startsWith('local-user-'))) return;
      store.dispatch({ type: 'setActiveConv', convId: id });
      // 用户主动切会话 → 引用清空（需求 R10：引用属当前对话框）。
      // 与「首次发送惰性建会话」区分：后者不清（见 chatStore.setActiveConv 处的说明）
      store.dispatch({ type: 'setRefs', refs: [] });
      store.dispatch({ type: 'setEventRefs', eventRefs: [] });
      setEventPickerOpen(false);
      // `/` 候选浮层随会话切换收起（草稿不清，但浮层挂在新会话上是幽灵）
      setSlash(null);
      setOpeningConv(true);
      try {
        const d = await getConversation(id);
        // A late history response cannot replace a new stream or a different selection.
        // ★ 不再要求「该会话没在生成」（REQ-20261202-004 的 R1 路线）：
        //   切回一个**正在后台生成**的会话时，历史必须照常载入（否则用户只能看到
        //   一个没有上文的回答）。在途内容不在 `messages` 里 —— 它由渲染层从
        //   `streamingByConv[id]` 单独取（见 `bubbles` 的虚拟消息），两者不冲突；
        //   若服务端已落盘同 id 消息，`bubbles` 的 filter 会让位给实时气泡。
        if (scopeRef.current === reqScope && selectionSeqRef.current === selection && store.getState().activeConvId === id) {
          store.dispatch({ type: 'setMessages', messages: withLocalPending(d.conv.messages, store.getState().messages) });
          // 压缩记录随会话详情一起同步（REQ-20261013-001 R8）
          store.dispatch({ type: 'setCompaction', compaction: d.conv.compaction ?? null });
          clearStreamError(id);
        }
      } finally {
        if (scopeRef.current === reqScope && selectionSeqRef.current === selection) setOpeningConv(false);
      }
    },
    [store, stream]
  );

  /**
   * page 深链守卫（challenger 质疑修复，REQ-20261008-001）：会话必须属于**当前 scope**。
   * 深链 /chat/:convId 绕过了"从当前 scope 列表选"的天然约束，直接按 id 打开会把
   * 其他 scope 的会话载入——随后提问写进旧 scope 的会话文件、检索也按旧 scope 执行
   * （S03 §5 明确要防的事故）。守卫失败抛错，由调用方落短时提示并回落到列表态
   * （提示到点自动收起：回落成功后列表已经正常，红字常驻会让人以为列表坏了）。
   * （多一次 getConversation：深链是低频路径，换取判定准确性）
   */
  const openConversationGuarded = useCallback(
    async (id: string): Promise<void> => {
      const d = await getConversation(id);
      if (d.conv.scope !== scopeRef.current) {
        // REQ-20261224-003：深链跨库 → 以服务端会话 scope 为准切换「对话 scope」后再打开（方案 A）。
        // 生成中不得切 scope（会 abort 在途流）→ 拒绝并提示。
        if (hasAnyStreaming(store.getState())) throw new Error(SCOPE_SWITCH_LOCKED_REASON);
        keepUrlConvRef.current = true;
        store.dispatch({ type: 'setConvScope', scope: d.conv.scope });
        // scope 变化后列表 effect 会按新 scope 重新加载并按地址栏深链打开该会话
        return;
      }
      await openConversation(id);
    },
    [openConversation, store]
  );

  /** 新建会话并切过去（首次发送时若当前无会话会调用）。**并发调用复用同一次创建**。 */
  const createNewConversation = useCallback((): Promise<string> => {
    if (creatingRef.current && creatingScopeRef.current === scope) return creatingRef.current;
    const reqScope = scope;
    const selection = ++selectionSeqRef.current;
    creatingScopeRef.current = reqScope;
    // ★ 不中止任何流（REQ-20261202-004）：新建会话只是"再开一条"，其它会话的
    //   在途回答应继续（用户可能在 A 生成时新开 B 提另一个问题）。
    store.dispatch({ type: 'setActiveConv', convId: null });
    setOpeningConv(true);

    const pending = (async (): Promise<string> => {
      const r = await createConversation(scope, {});
      const id = r.conv.id;
      if (scopeRef.current !== reqScope || selectionSeqRef.current !== selection) throw new Error('已切换会话，请重新发送');
      // ★ 不中止任何流（REQ-20261202-004），理由同上方第一处
      store.dispatch({ type: 'setActiveConv', convId: id });
      setReadyScope(reqScope);
      setConvs((prev) => [
        {
          id,
          scope,
          title: r.conv.title,
          archived: false,
          updatedAt: r.conv.updatedAt,
          messageCount: 0,
          lastMessagePreview: '',
          corrupted: false,
        },
        ...prev,
      ]);
      return id;
    })().finally(() => {
      if (creatingRef.current === pending) creatingRef.current = null;
      if (scopeRef.current === reqScope && selectionSeqRef.current === selection) setOpeningConv(false);
    });

    creatingRef.current = pending;
    return pending;
  }, [scope, store, stream]);

  /** 仅重取列表（发送完成后刷新标题/预览，不改变选中） */
  const refreshConversations = useCallback(async (): Promise<void> => {
    const reqScope = scope;
    setConvLoading(true);
    try {
      const r = await listConversations(reqScope, { limit: 50 });
      if (scopeRef.current !== reqScope) return;   // 迟到响应属于旧 scope，丢弃
      setConvs(r.items);
      clearConvError();
    } catch (err) {
      if (scopeRef.current !== reqScope) return;
      showConvError(err instanceof Error ? err.message : '会话列表读取失败');
    } finally {
      if (scopeRef.current === reqScope) setConvLoading(false);
    }
  }, [scope, clearConvError, showConvError]);

  /**
   * dock 重新打开时刷新会话列表（challenger 质疑#3 修复，REQ-20261008-001）：
   * 独立页（page 实例）里的重命名/归档/删除/新建只更新了 page 自己的列表 state，
   * dock 这份会陈旧——双实例各自组件 state 的固有代价（store 只共享会话内容，
   * 列表是组件级）。跳过挂载首次（初始 effect 已拉取，避免重复请求）。
   */
  const dockReopenRef = useRef(false);
  useEffect(() => {
    if (isPage) return;
    if (!dockReopenRef.current) { dockReopenRef.current = true; return; }
    if (open) void refreshConversations();
  }, [isPage, open, refreshConversations]);

  /**
   * 拉取已归档会话（API-02 `archived=1`）。
   *
   * ★ 只在**打开浮层时**按需拉：默认列表接口只返回未归档会话，
   *   不单独取就会出现"已归档分组永远为空"；而每轮发送都取两遍又会把
   *   列表接口的全目录扫描翻倍（daemon 主线程同步读盘）。
   */
  const loadArchived = useCallback(async (): Promise<void> => {
    const reqScope = scope;
    try {
      const r = await listConversations(reqScope, { archived: true, limit: 50 });
      if (scopeRef.current !== reqScope) return;
      setArchivedConvs(r.items);
    } catch (err) {
      // fail-loud：归档视图会把这个错误显示在左栏（而不是假报「暂无已归档会话」）
      if (scopeRef.current !== reqScope) return;
      const msg = err instanceof Error ? err.message : '未知错误';
      showConvError(`已归档会话读取失败：${msg}`, 6000);
    }
  }, [scope, showConvError]);

  /**
   * 生成结束后**以服务端落盘为准**重取当前会话。
   *
   * 作用有二：① 把乐观 user 消息的临时 id（`local-user-*`）换成服务端真实 id，
   * 否则后续「编辑重发 / 重新生成」无法定位该消息；② 中止场景对齐尾部若干 chunk。
   * 重取失败时**保留本地内容**（S03 §5：不因重取失败丢内容）。
   */
  const reloadActive = useCallback(
    async (convId: string): Promise<void> => {
      try {
        const snapshot = store.getState().messages;
        const d = await getConversation(convId);
        // ★ 判据只看**该会话自己**是否在生成（REQ-20261202-004）：
        //   原先看全局 `streaming.active`，多会话并发时"别的会话在生成"会让本会话
        //   白白跳过重取（服务端已有新内容，界面却停在旧快照）。
        if (store.getState().activeConvId !== convId || store.getState().streamingByConv[convId]?.active || store.getState().messages !== snapshot) return;
        store.dispatch({ type: 'setMessages', messages: withLocalPending(d.conv.messages, store.getState().messages) });
        store.dispatch({ type: 'setCompaction', compaction: d.conv.compaction ?? null });
      } catch {
        /* 保留本地内容 */
      }
    },
    [store]
  );

  // ── 上下文用量与手动压缩（REQ-20261013-001）──────────────────
  //   口径：**字符数**（后端按该轮真实 messages 计算；前端只做"基数 + 正在生成的正文"加法）
  //   · 基数来自 SSE `context` 事件（每轮请求前发出，可多次 → 取最后一次）
  //   · 未生成时取最后一条落盘 assistant 的 `contextChars`（刷新/回看同一口径）
  const ctxLimit = config?.contextChars ?? null;
  const persistedCtxMsg = lastContextMessage(state.messages);
  /**
   * 压缩记录里的"下一次请求规模"仅在**它比上一条回答更新**时采用：
   * 刚压缩完 → 用压缩后的投影值（否则会继续显示压缩前的旧值，用户以为没生效）；
   * 之后再问一轮 → 新的 assistant 消息自带更新的 `contextChars` → 自动切回实测值。
   */
  const compactionCtxChars = state.compaction
    && typeof state.compaction.contextChars === 'number'
    && (!persistedCtxMsg || state.compaction.at > persistedCtxMsg.at)
    ? state.compaction.contextChars
    : null;
  // ★ 一律取**当前会话**的桶（REQ-20261202-004）：后台会话的上下文用量不该显示在当前会话上
  const activeStreaming = streamingOf(state, state.activeConvId);
  const activeStreamingActive = activeStreaming?.active === true;
  /**
   * 正在生成的会话 id 集合（会话列表呼吸点，REQ-20261202-004）。
   *
   * ★ 用**以内容为键的签名**做 memo：`streamingConvIds()` 每次返回新数组，
   *   直接进依赖会让 `ConversationList` 在每个 chunk 都重渲染（列表项多时肉眼可见卡顿）。
   *   签名不变 → 复用同一个 Set 实例 → 子组件 `props` 恒等 → 不重渲染。
   */
  const streamingIdSig = streamingConvIds(state).sort().join(',');
  const streamingIdSet = useMemo(
    () => new Set(streamingIdSig ? streamingIdSig.split(',') : []),
    [streamingIdSig],
  );
  const ctxChars = activeStreamingActive
    ? liveContextChars(activeStreaming.context?.chars ?? null, activeStreaming.content.length)
    : (compactionCtxChars ?? persistedCtxMsg?.contextChars ?? null);
  const ctxParts: ContextCharsParts | null =
    (activeStreamingActive ? activeStreaming.context?.parts : null)
    ?? persistedCtxMsg?.contextParts
    ?? null;
  const ctxLevel = contextLevel(ctxChars, ctxLimit);
  const ctxWarnKey = state.activeConvId && (ctxLevel === 'warn' || ctxLevel === 'danger')
    ? `${state.activeConvId}:${ctxLevel}`
    : null;
  const showCtxWarn = ctxWarnKey !== null
    && ctxWarnKey !== ctxWarnMuted
    && shouldShowContextWarn(state.activeConvId, ctxLevel);
  /** 能否压缩：有会话、未在生成中、消息数够（后端会二次判定并给出人话原因） */
  const ctxCanCompact = Boolean(state.activeConvId)
    && !activeStreamingActive
    && canCompactMessages(state.messages.length);
  /** 环形进度（0..1；无数据 = 空环，不画成"已满"） */
  const ctxRingRatio = ringProgress(contextRatio(ctxChars, ctxLimit));

  /** ── 环形指示的开合：hover 临时展开 / 点击固定（触屏与键盘靠点击·聚焦） ── */
  const cancelCtxClose = useCallback((): void => {
    if (ctxCloseTimer.current !== null) {
      window.clearTimeout(ctxCloseTimer.current);
      ctxCloseTimer.current = null;
    }
  }, []);
  const openCtxPanel = useCallback((): void => {
    cancelCtxClose();
    setCtxPanelOpen(true);
  }, [cancelCtxClose]);
  const closeCtxPanelSoon = useCallback((): void => {
    cancelCtxClose();
    // 已点击固定 → 移开不收起（用户是特意看明细/压缩，不是路过）
    if (ctxPanelPinned) return;
    ctxCloseTimer.current = window.setTimeout(() => {
      ctxCloseTimer.current = null;
      setCtxPanelOpen(false);
    }, 160);
  }, [cancelCtxClose, ctxPanelPinned]);
  useEffect(() => () => cancelCtxClose(), [cancelCtxClose]);
  /**
   * **失焦即收**：面板被点击固定后，点/聚焦到别处（输入框、消息区、页面任何地方）都应收起 ——
   * 否则它会一直盖在消息区上，成为"忘了关"的常驻浮层。
   * 判定用「事件目标是否落在环或面板内」，故在环上再点一次、或在面板内操作都不会误关。
   */
  useEffect(() => {
    if (!ctxPanelOpen || !ctxPanelPinned) return;
    const isInside = (el: EventTarget | null): boolean => {
      const node = el as (Element | null);
      return typeof node?.closest === 'function' && node.closest('.ki-chat-ctxwrap, .ki-chat-ctxpop') !== null;
    };
    const onDocPointerDown = (e: Event): void => {
      if (isInside(e.target)) return;
      setCtxPanelPinned(false);
      setCtxPanelOpen(false);
    };
    document.addEventListener('pointerdown', onDocPointerDown, true);
    return () => document.removeEventListener('pointerdown', onDocPointerDown, true);
  }, [ctxPanelOpen, ctxPanelPinned]);

  const handleCompact = useCallback(
    async (mode: 'auto' | 'truncate' = 'auto'): Promise<void> => {
      const convId = store.getState().activeConvId;
      if (!convId) return;
      setCompactBusy(true);
      setCompactMsg(null);
      try {
        const r = await compactConversation(convId, { mode });
        setCompactMsg({
          kind: 'ok',
          text: `已压缩 ${r.coveredCount} 条早期消息：消息部分 ${formatKUnit(r.charsBefore)} → ${formatKUnit(r.charsAfter)}`
            + `${r.contextChars !== null ? `，上下文降为 ${formatKUnit(r.contextChars)}` : ''}`
            + `${r.warning ? `（${r.warning}）` : ''}`,
        });
        // 会话状态已变 → 阈值提示的"已忽略"记录作废（否则压缩完仍看不到任何提示）
        clearContextWarnDismiss(convId);
        setCtxWarnMuted(null);
        await reloadActive(convId);
      } catch (err) {
        // fail-loud：压缩失败时**会话未被修改**（后端保证），这里只如实报出原因
        setCompactMsg({ kind: 'err', text: err instanceof Error ? err.message : '压缩失败' });
      } finally {
        setCompactBusy(false);
        setCompactConfirm(false);
      }
    },
    [reloadActive, store]
  );

  const handleUndoCompact = useCallback(async (): Promise<void> => {
    const convId = store.getState().activeConvId;
    if (!convId) return;
    setCompactBusy(true);
    setCompactMsg(null);
    try {
      const r = await undoCompactConversation(convId);
      setCompactMsg({ kind: 'ok', text: `已撤销压缩，恢复 ${r.restored} 条消息` });
      clearContextWarnDismiss(convId);
      setCtxWarnMuted(null);
      await reloadActive(convId);
    } catch (err) {
      setCompactMsg({ kind: 'err', text: err instanceof Error ? err.message : '撤销失败' });
    } finally {
      setCompactBusy(false);
    }
  }, [reloadActive, store]);

  // ── 配置：面板可用性 / 模型名 / 是否需要隐私确认（T12）──
  /**
   * 重拉 `GET /api/chat/config`。
   *
   * 抽出来是因为有两个触发点：T12 隐私确认后（`handleAck`）与对话配置层的上下文上限应用后 ——
   * 两处都需要"改完立刻生效"，而挂载期那一次拉取不会重来（只靠它就会出现"改了看不到变化"）。
   */
  const refreshConfig = useCallback(async (): Promise<void> => {
    try {
      const cfg = await getChatConfig();
      setConfig(cfg);
      setConfigError(null);
    } catch (err: unknown) {
      setConfigError(err instanceof Error ? err.message : '配置读取失败');
    }
  }, []);

  /**
   * 订阅「配置已保存」通知（2026-11-15）：保存动作搬到了 `/settings/ai`，而本面板
   * 常驻不卸载（D15），挂载期那一次 GET 不会重来 —— 不重拉的话，
   * 在设置页改完「上下文窗口」，面板的占比分母（`config.contextChars`）会一直是旧值。
   */
  useEffect(() => onChatConfigSaved(() => { void refreshConfig(); }), [refreshConfig]);

  /**
   * 打开 AI 设置页（2026-11-15）。
   *
   * 面板头 / 上下文条的「配置」由"就地展开配置层"改为"跳转设置页"：
   * 一份配置只能有一个编辑入口，否则两个入口各自持有草稿、整份 PUT 互相覆盖。
   * `from` 记录来源地址，设置页的返回按钮据它原路返回（白名单校验站内路径）。
   */
  const openAiSettings = useCallback((): void => {
    setCfgOpen(false);
    // 路径与 `from` 口径统一在 lib/aiSettingsUrl（顶栏 toggle / 事件页深链共用同一份）
    navigate(aiSettingsHref({ from: `${window.location.pathname}${window.location.search}` }));
  }, [navigate]);

  useEffect(() => {
    let alive = true;
    getChatConfig()
      .then((cfg) => {
        if (alive) {
          setConfig(cfg);
          setConfigError(null);
        }
      })
      .catch((err: unknown) => {
        if (!alive) return;
        setConfigError(err instanceof Error ? err.message : '配置读取失败');
      });
    return () => {
      alive = false;
    };
  }, []);

  // ── 首次进入 / 切 scope：拉会话列表并自动选中最近一条 ──
  //   ★ **不自动新建**：否则每次进页面都会产生一个空会话（列表很快被空会话淹没）。
  //     新建改为「首次发送时惰性创建」（见 handleSend），空会话不落盘。
  //   ★ **必须无条件对齐 activeConvId**（含"新 scope 一条会话都没有"的情况）：
  //     只在有会话时切、无会话时什么都不做，会让 activeConvId 停留在**上一个 scope** 的会话，
  //     下一次提问就被写进旧 scope 的会话、检索也按旧 scope 的知识库执行（界面却显示新 scope）。
  //     设计口径见 S03 §5「切 scope → 关闭当前面板会话」。
  useEffect(() => {
    let alive = true;
    setConvLoading(true);
    let selection = selectionSeqRef.current;
    // 切 scope：两个列表都属于旧 scope，先清空再取 —— 否则浮层里能点开旧 scope 的会话
    setConvs([]);
    setArchivedConvs([]);
    void (async () => {
      try {
        const r = await listConversations(scope, { limit: 50 });
        if (!alive || scopeRef.current !== scope || selectionSeqRef.current !== selection) return;
        setReadyScope(scope);
        setConvs(r.items);
        clearConvError();
        const pick = r.items.find((c) => !c.corrupted) ?? null;
        if (isPage) {
          // page（/chat）选中口径：**URL 深链 > 现状保留 > 最近一条**（URL 契约 §2.4）。
          // 不得套用 dock 的"强制对齐最近一条"——否则深链进入 /chat/:convId 会被改写成别的会话。
          // 例外：切 scope 遗留在地址栏的会话（staleUrlConvRef）不属于本 scope，不参与选中 ——
          // 否则会被守卫拒绝并留下"已拒绝打开"红字；此时按"现状保留 > 最近一条"走，地址栏由
          // 下方 store→URL 同步归位到 /chat（或新选中的会话）。
          const current = store.getState().activeConvId;
          const liveUrlConvId = urlConvId && urlConvId !== staleUrlConvRef.current ? urlConvId : null;
          const target = liveUrlConvId ?? current ?? pick?.id ?? null;
          if (target && target !== current) {
            selection = selectionSeqRef.current + 1;
            try {
              // 深链入口必须过 scope 守卫（质疑#2：防把其他 scope 会话打开并写入）
              await openConversationGuarded(target);
            } catch (openErr) {
              // 深链 id 无效（已删除/跨 scope）：回落列表态并提示（契约：无效 id 回落 /chat）
              if (urlConvId) navigate('/chat', { replace: true });
              // ★ 必须在此就地落错误：守卫在 openConversation 之前 throw 时 selectionSeqRef
              //   未递增，外层 catch 的序号校验会把 setConvError 丢弃（用户看不到拒绝原因）
              // ★ 短时提示：回落 /chat 后列表已经正常，红字常驻会让人以为列表坏了
              if (scopeRef.current === scope) {
                showConvError(openErr instanceof Error ? openErr.message : '打开会话失败', CONV_REJECT_NOTICE_MS);
              }
              return;
            }
          } else if (!target) {
            store.dispatch({ type: 'setActiveConv', convId: null });
          }
        } else {
          // ★ 不中止流（REQ-20261202-004）：这是"初始选中切换"，与用户手动切会话同理。
          if (store.getState().activeConvId !== pick?.id) {
            store.dispatch({ type: 'setActiveConv', convId: pick?.id ?? null });
          }
          if (pick) {
            selection = selectionSeqRef.current + 1;
            await openConversation(pick.id);
          }
        }
      } catch (err) {
        if (!alive || scopeRef.current !== scope || selectionSeqRef.current !== selection) return;
        setReadyScope(scope);
        showConvError(err instanceof Error ? err.message : '会话列表读取失败');
        // ★ 拉取失败同样必须归零 activeConvId：否则它停留在**上一个 scope** 的会话上，
        //   下一次提问被写进旧 scope 的会话文件（落盘不可逆），检索也按旧 scope 执行。
        // ★ 这里保留 abort：列表都读不出来说明 scope 状态异常，继续往旧会话写风险更高。
        stream.abort();
        store.dispatch({ type: 'setActiveConv', convId: null });
      } finally {
        if (alive) setConvLoading(false);
      }
    })();
    return () => {
      alive = false;
    };
    // stream 只在 abort 时使用（引用稳定），列入依赖以避免闭包过期。
    // urlConvId 故意不列依赖：本 effect 只在挂载/切 scope 时按"当时的 URL"做初始选中，
    // URL 后续变化由下方「URL → store」专用 effect 承接（防双重打开）。
    // ★ navigate 也故意不列依赖：react-router v7 的 navigate 引用**随导航变化**（实测），
    //   列入会死循环——「选中会话 → store→URL 导航 → navigate 变 → 本 effect 重跑 →
    //   setConvs([]) 清空列表 → 异步完成时序号已变被丢弃 → 列表永远为空」。
    //   本 effect 的 navigate 调用以执行期闭包为准即可。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scope, openConversation, openConversationGuarded, store, stream, isPage, clearConvError, showConvError]);

  // Keep the user's sticky-bottom intent separate from programmatic growth/scroll events.
  const stickyBottomRef = useRef(true);
  useEffect(() => {
    stickyBottomRef.current = atBottom;
    if (!open || !atBottom) return;
    const el = listRef.current;
    if (!el) return;
    let frame = 0;
    const follow = () => {
      if (!stickyBottomRef.current) return;
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        if (stickyBottomRef.current) el.scrollTop = el.scrollHeight;
      });
    };
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(follow);
    if (el.firstElementChild) observer?.observe(el.firstElementChild);
    follow();
    return () => { observer?.disconnect(); cancelAnimationFrame(frame); };
  }, [open, atBottom, state.activeConvId]);

  // ── 浮层：点击外部 / Esc 关闭 ──
  //   ★ Esc 必须挂在 document：点完胶囊后焦点仍留在按钮上，而浮层的 onKeyDown 只覆盖
  //     它自己子树，挂在浮层上的 Esc 实际永远不会触发（onClose 成了死路径）。
  useEffect(() => {
    if (!convPopOpen) return;
    const onDown = (e: MouseEvent): void => {
      const t = e.target as Node;
      if (chipRef.current?.contains(t)) return;
      if ((t as HTMLElement).closest?.('.ki-chat-convpop')) return;
      setConvPopOpen(false);
    };
    const onKey = (e: KeyboardEvent): void => { if (e.key === 'Escape') setConvPopOpen(false); };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [convPopOpen]);

  // ── page 窄屏抽屉：Esc 关闭（点击遮罩关闭在 JSX onClick 上）──
  useEffect(() => {
    if (!sideOpen) return;
    const onKey = (e: KeyboardEvent): void => { if (e.key === 'Escape') setSideOpen(false); };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [sideOpen]);

  // ── 会话深链同步（page 专属；dock 无任何 URL 语义，现有行为零变化）──
  // ⚠️ 必须位于下方 `if (!open) return null` 早退**之前**：open 切换时 hooks 数量
  //   必须恒定（Rules of Hooks），守卫写在回调内部而不是不写 hook。
  // store → URL：当前会话变化即写回地址栏。用 replace：会话切换是"状态定位"而非"页面跳转"，
  //   每次切换都 push 会让后退键变成"逐条回放任一会话"。
  useEffect(() => {
    if (!isPage) return;
    // agent 问答详情有独立 URL 语义：此时地址栏由 `urlAskId` 决定，
    // 若仍按 activeConvId 回写，会把用户刚打开的详情冲掉
    if (urlAskId) return;
    const active = state.activeConvId;
    if (active === (urlConvId ?? null)) return;
    navigate(active ? `/chat/${active}` : '/chat', { replace: true });
  }, [isPage, state.activeConvId, urlConvId, urlAskId, navigate]);

  // ── agent 问答分组：打开对话页 / 切 scope 时拉取（REQ-20261116-003 · S-02）──
  // 与主会话列表**并行**：agent 区失败不阻塞人工会话（fail-loud 但局部化）
  const refreshAgentAsks = useCallback(async (): Promise<void> => {
    // 用 `scopeRef` 而不是闭包里的 `scope`：切 scope 后旧请求仍在飞行，
    // 迟到的旧 scope 响应会把分组覆盖到新 scope 上（与主列表同一竞态，见 scopeRef 注释）
    const reqScope = scopeRef.current;
    setAgentLoading(true);
    setAgentError(null);
    try {
      const res = await listAgentAsks(reqScope);
      if (scopeRef.current !== reqScope) return;
      setAgentGroups(res.groups);
    } catch (err) {
      if (scopeRef.current !== reqScope) return;
      setAgentError(err instanceof Error ? err.message : 'Agent 问答加载失败');
    } finally {
      if (scopeRef.current === reqScope) setAgentLoading(false);
    }
  }, []);

  /**
   * 「还有 N 条…」：只把该组扩到 50 条并就地替换，不重拉其他组。
   * 失败静默（用户再点一次即可），因为局部失败不该把整块分区打成错误态。
   */
  const loadMoreAgentGroup = useCallback(async (groupId: string, cursor: string): Promise<void> => {
    const reqScope = scopeRef.current;
    try {
      const res = await listAgentAsks(reqScope, { group: groupId, limit: 50, cursor });
      if (scopeRef.current !== reqScope) return;
      const next = res.groups.find((g) => g.id === groupId);
      if (!next) return;
      // 追加而不是替换：`count` 用后端返回的组内总数，游标与 hasMore 用新一页的
      setAgentGroups((prev) => prev.map((g) => (g.id === groupId
        ? { ...next, items: [...g.items, ...next.items] }
        : g)));
    } catch (err) {
      // 局部失败：不打成整块错误态（其他组还能用），但必须可观测 —— 静默的"点了没反应"最差
      console.warn('[agent-asks] 加载更多失败：', err);
    }
  }, []);

  useEffect(() => {
    if (!isPage) return;
    // ★ 不挂 `readyScope` 守卫：它由"主会话列表已就绪"驱动，scope 切换后的闭包时序会让
    //   条件长期不成立（实测：只发出首帧那次 `default` 查询）。重复作用域的那次空请求由
    //   `scopeRef` 竞态保护兜住，代价是一次可忽略的空查询。
    void refreshAgentAsks();
  }, [isPage, scope, refreshAgentAsks]);

  // ── agent 问答详情：URL → state（REQ-20261116-003 · S-03）──
  // `cancelled` 防竞态：快速连点不同条目时，先返回的旧请求不得覆盖新的
  useEffect(() => {
    if (!isPage) return;
    if (!urlAskId) {
      setAgentAsk(null);
      setAgentAskId(null);
      setAgentAskError(null);
      return;
    }
    setAgentAskId(urlAskId);
    setAgentAsk(null);
    setAgentAskError(null);
    let cancelled = false;
    void getAgentAsk(scope, urlAskId)
      .then((detail) => { if (!cancelled) setAgentAsk(detail); })
      .catch((err: unknown) => {
        if (cancelled) return;
        const code = err instanceof ChatApiError ? err.code : undefined;
        setAgentAskError({
          ...(code ? { code } : {}),
          message: err instanceof Error ? err.message : '加载失败',
        });
      });
    return () => { cancelled = true; };
  }, [isPage, urlAskId, scope]);

  // URL → store：用户改地址栏 / 前进后退 / 外部深链进入。
  // 列表未就绪（readyScope !== scope）时跳过——初始 effect 已按"当时的 URL"做选中，避免双重打开。
  useEffect(() => {
    if (!isPage || !urlConvId) return;
    if (readyScope !== scope) return;
    if (urlConvId === store.getState().activeConvId) return;
    // 深链入口必须过 scope 守卫（质疑#2）；守卫拒绝（跨 scope/已删除）→ 提示并回落列表态，
    // store→URL effect 随后会把地址栏归位到当前真实会话。
    // 短时提示：与初始选中同一口径，回落成功后红字不再常驻。
    void openConversationGuarded(urlConvId).catch((err: unknown) => {
      showConvError(err instanceof Error ? err.message : '切换会话失败', CONV_REJECT_NOTICE_MS);
      navigate('/chat', { replace: true });
    });
    // openConversationGuarded 是同文件回调（执行期解析，闭包无 TDZ）；此处只对 urlConvId 就绪态响应
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isPage, urlConvId, readyScope, scope, showConvError]);

  // ── 发送可用性：enabled / 隐私确认 / 生成中 / 空白输入 ──
  const blocked = useMemo(() => {
    if (configError) return '服务未就绪';
    if (!config) return '正在读取配置…';
    if (!config.enabled) return '未配置模型';
    // T12：ackRequired 时**阻塞发送**并给出确认入口（不静默降级为"不检索"）
    if (config.ackRequired) return '需先确认内容外发';
    if (readyScope !== scope) return '正在切换知识库…';
    if (openingConv) return '正在准备会话…';
    // ★ 只看**当前会话**是否在生成（REQ-20261202-004）：原先是全局判定，
    //   多会话并发后会变成"A 在跑，B 就发不出去" —— 与用户诉求相反。
    if (activeStreamingActive) return '生成中…';
    // 图片还在上传时不能发：此时 pendingImages 里还没有这些图，一旦发出就是"图没带上"，
    // 而图随后又出现在待发区（用户以为已发送）—— REQ-20261123-006 的静默丢输入
    if (imageUploading) return '图片上传中…';
    // 整篇正文还在读时同理（2026-12-01）：`+ 整篇` 的 `kiGetModuleInfo` 未回来就发出去，
    // 正文到位后 `handleAddRef` 会把引用补进**已发送并清空**的待发区 —— 用户看到
    // "发完凭空冒出一条引用"，下一问还会莫名带上它。判据与 imageUploading 完全同构。
    if (docRefBusy) return '引用整篇读取中…';
    if (state.messages.some((m) => m.id.startsWith('local-user-'))) return '提问保存状态待确认，请重新打开会话';
    if (!draft.trim()) return '请输入内容';
    return null;
  }, [config, configError, draft, readyScope, scope, openingConv, imageUploading, docRefBusy, activeStreamingActive, state.messages]);

  // 走查 #5：空草稿的「请输入内容」已由 placeholder 承担；提示行若重复显示，
  // 视觉上就成了"两个输入框"错觉（用户截图）。提示行只在**真阻塞**时让位给原因。
  const hint = !blocked || blocked === '请输入内容' ? 'Enter 发送 · Shift+Enter 换行' : blocked;

  /** 切首页以外的窄屏 → 浮层态（阈值初值 1400，待基线校准） */
  const [narrow, setNarrow] = useState(false);
  /**
   * 视口宽度：拖拽上限（`min(720, 视口×50%)`）与「偏好宽度 → 实际宽度」的收敛都依赖它，
   * 必须随窗口变化重算 —— 与 narrow 共用同一个 resize 监听，不额外挂钩子。
   */
  const [viewportW, setViewportW] = useState(() => window.innerWidth);
  useEffect(() => {
    const onResize = (): void => {
      setViewportW(window.innerWidth);
      setNarrow(window.innerWidth < CHAT_DOCK_MIN_VIEWPORT);
    };
    onResize();
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);

  /**
   * 对话页布局偏好（REQ-20261016-004）：内容宽度模式 + 左栏折叠态。
   *
   * 三层口径与面板宽度同款（偏好 → 实际 → 下发）：
   * · `contentWidth` / `sideCollapsed` 是用户偏好，持久化在 localStorage（lib/chatLayoutPrefs）；
   * · 下发给 `.ki-chat-panel--page` 的 `data-width` / `data-side-collapsed`，**样式只认属性**；
   * · 窄屏（< 960）由 CSS 关掉它们，JS 也**不回写偏好**（见 CHAT_PAGE_SIDE_MIN_VIEWPORT）。
   */
  const [contentWidth, setContentWidth] = useState<ChatContentWidth>(() => readChatContentWidth());
  const [sideCollapsed, setSideCollapsed] = useState<boolean>(() => readChatpageSideCollapsed());

  /**
   * agent 问答来源分组（REQ-20261116-003 · B0）。
   *
   * · 数据来自 `GET /api/chat/agent-asks`（REQ-20261116-003 · S-02），与主会话列表**并行**加载；
   * · `sideKeyword` 与人工会话共用同一个搜索词（由 `ConversationList` 的搜索框回传）。
   */
  const [agentGroups, setAgentGroups] = useState<AgentAskGroup[]>([]);
  const [agentLoading, setAgentLoading] = useState(false);
  const [agentError, setAgentError] = useState<string | null>(null);
  const [agentAskId, setAgentAskId] = useState<string | null>(null);
  /** 当前打开的 agent 问答详情 */
  const [agentAsk, setAgentAsk] = useState<AgentAskDetailData | null>(null);
  const [agentAskError, setAgentAskError] = useState<{ code?: string; message: string } | null>(null);
  const [sideKeyword, setSideKeyword] = useState('');

  const chooseContentWidth = useCallback((next: ChatContentWidth): void => {
    setContentWidth(next);
    writeChatContentWidth(next);
  }, []);

  /**
   * `☰` 一个按钮、两种语义（按当前视口自适应，不引入第二处真相）：
   * · 桌面（≥960）：切换左栏折叠 —— 左栏顶部折叠钮收起、窄栏上方按钮展开；
   * · 窄屏（<960）：只打开抽屉，**不写折叠偏好**（负向 #5：缩窗口不改写用户选择）。
   */
  const handleSideToggle = useCallback((): void => {
    if (window.innerWidth >= CHAT_PAGE_SIDE_MIN_VIEWPORT) {
      setSideCollapsed((prev) => {
        const next = !prev;
        writeChatpageSideCollapsed(next);
        return next;
      });
      return;
    }
    setSideOpen(true);
  }, []);

  /** 会话列表开关的语义随视口分流：宽屏是「折叠 / 展开左栏」，窄屏是「打开抽屉」 */
  const isWideSide = viewportW >= CHAT_PAGE_SIDE_MIN_VIEWPORT;
  const sideToggleLabel = isWideSide
    ? sideCollapsed
      ? '展开会话列表'
      : '折叠会话列表'
    : '打开会话列表';

  /**
   * 面板宽度可拖拽（2026-10-13 用户需求：「希望可以拖拽，自动调整它的宽度」）。
   *
   * 三层口径（关键：窗口变窄只**压缩显示**，不偷偷改掉用户偏好）：
   * · `panelWidthPref`：用户偏好，持久化在 localStorage（lib/chatPanelPrefs）；
   * · `panelDisplayWidth`：实际生效宽度 = 偏好按当前视口收敛（上限 `min(720, 视口×50%)`）；
   * · CSS 变量 `--ki-chat-dock-w`（写到最近的 `.ki-shell`）：**面板宽度与全屏阅读器让位宽度
   *   的唯一真相** —— 原先 380px 在 ki.css 两处硬编码，改一处漏一处就会重叠/留白。
   */
  const [panelWidthPref, setPanelWidthPref] = useState(() => readChatPanelWidth());
  const panelDisplayWidth = clampChatPanelWidth(panelWidthPref, viewportW);
  const panelRef = useRef<HTMLElement | null>(null);
  const resizeRef = useRef<{ startX: number; startWidth: number } | null>(null);
  const [resizing, setResizing] = useState(false);

  // 偏好变化 → 落地持久化（拖拽中每帧只改 state，写盘由这一处统一承担，不在手势里散写）
  useEffect(() => {
    writeChatPanelWidth(panelWidthPref);
  }, [panelWidthPref]);

  // 实际宽度 → CSS 变量（面板与全屏阅读器让位同源）；open 变化时重跑，保证重新打开也补写到位
  useEffect(() => {
    const shell = panelRef.current?.closest<HTMLElement>('.ki-shell');
    if (!shell) return;
    shell.style.setProperty('--ki-chat-dock-w', `${panelDisplayWidth}px`);
  }, [panelDisplayWidth, open]);

  // 拖拽期间全局反馈：光标变「列宽调整」、禁止选中文本（否则会顺手选中文档或消息文字）
  useEffect(() => {
    if (!resizing) return;
    document.body.classList.add('ki-resizing');
    return () => document.body.classList.remove('ki-resizing');
  }, [resizing]);

  /**
   * 拖拽中途「手柄消失」时强制收尾（auto-review 2026-10-13 补）。
   *
   * 手柄在两种情况下会被**卸载**：① 面板被关闭（`open → false`，例如拖拽时发生路由跳转，
   * /chat 的自动收起把面板关了）；② 窗口跨过窄屏断点（`narrow → true`，浮层态不渲染手柄）。
   * 元素卸载后 `pointerup` / `pointercancel` 都不会再到达该元素 → `resizing` 卡在 true，
   * body 上的 `.ki-resizing`（全局 col-resize + 禁选文本）就永久残留到刷新为止。
   */
  useEffect(() => {
    if (open && !narrow) return;
    resizeRef.current = null;
    setResizing(false);
  }, [open, narrow]);

  /** 面板在右侧：指针左移（dx < 0）→ 面板变宽 */
  const handleResizePointerDown = (e: React.PointerEvent<HTMLDivElement>): void => {
    if (e.button !== 0) return;
    e.preventDefault();
    // 指针捕获：拖到面板外甚至窗口外也不丢事件（否则快速拖动会「断手」）
    e.currentTarget.setPointerCapture(e.pointerId);
    resizeRef.current = { startX: e.clientX, startWidth: panelDisplayWidth };
    setResizing(true);
  };
  const handleResizePointerMove = (e: React.PointerEvent<HTMLDivElement>): void => {
    const info = resizeRef.current;
    if (!info) return;
    setPanelWidthPref(clampChatPanelWidth(info.startWidth - (e.clientX - info.startX), viewportW));
  };
  /** 结束拖拽（松手 / 被系统取消）：清状态并释放捕获 */
  const endResize = (e: React.PointerEvent<HTMLDivElement>): void => {
    if (!resizeRef.current) return;
    resizeRef.current = null;
    setResizing(false);
    if (e.currentTarget.hasPointerCapture(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId);
  };
  /** 键盘可达：← 变宽 / → 变窄（Shift 加速），与拖拽共用同一套钳制 */
  const handleResizeKeyDown = (e: React.KeyboardEvent<HTMLDivElement>): void => {
    if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
    e.preventDefault();
    const step = e.shiftKey ? 48 : 16;
    const delta = e.key === 'ArrowLeft' ? step : -step;
    setPanelWidthPref(clampChatPanelWidth(panelDisplayWidth + delta, viewportW));
  };
  /** 双击复位到默认宽度（拖歪了不必一点点拖回来） */
  const resetPanelWidth = (): void => setPanelWidthPref(CHAT_PANEL_DEFAULT_WIDTH);

  /**
   * REQ-20261009-002（需求 A）：此处原先会轮询检测 `.ki-drawer--fullscreen` 并把整个面板
   * 藏起来（理由"避免空间与层级冲突"）。该行为已按用户拍板**移除**：
   * 全屏阅读器改为让出面板宽度、两者并排（见 ki.css「E. 全屏阅读器与 AI 面板共存」段），
   * 面板开合完全由用户意图决定。轮询随之删除——它还会带来最多 500ms 的"开了又自己关"抖动。
   */

  /**
   * 输入区随内容自动增高（用户反馈：多行草稿时高度不涨，最新一行把顶部内容滚出可视区）。
   *
   * · 先归零再按 `scrollHeight` 设高：高度随内容**可增可减**（不归零则删行后收不回去）；
   *   上下限仍由 ki.css 的 `min-height: 46px / max-height: 176px` 钳制，超限后转为内部滚动。
   *   ⚠️ 上限只认 ki.css（此处不硬编码）；demo/chat-tools-config/index.html 的 `syncComposer`
   *   把 176 写死在 JS 里，改 ki.css 的 max-height 时须同步该 demo，否则两处高度上限漂移。
   * · 挂载即校准：`open` 重开 / 全屏阅读器收起时 textarea 会重新挂到 DOM，此刻 draft 可能
   *   已有多行 → 用 ref 回调在挂载瞬间补一次（否则要等下一次输入才撑开）。
   * · 宽度变化（dock ↔ 窄屏浮层、page 变体、窗口缩放）会改变折行数 → ResizeObserver 兜底；
   *   回调里只比较宽度：改高度同样会触发回调，不比宽度会自激循环。
   */
  const taRef = useRef<HTMLTextAreaElement | null>(null);
  const taRoRef = useRef<ResizeObserver | null>(null);
  const syncComposerHeight = useCallback(() => {
    const ta = taRef.current;
    if (!ta) return;
    ta.style.height = 'auto';
    ta.style.height = `${ta.scrollHeight}px`;
  }, []);
  const bindComposer = useCallback((el: HTMLTextAreaElement | null) => {
    // 重挂载/卸载：先断旧观察器，避免观察已移除的节点
    taRoRef.current?.disconnect();
    taRoRef.current = null;
    taRef.current = el;
    // 浮层定位 / 点外判定要读这个元素（ref 本身不触发重渲染，故同步一份 state）
    setComposerEl(el);
    if (!el) return;
    syncComposerHeight();
    if (typeof ResizeObserver === 'undefined') return;
    let lastWidth = el.clientWidth;
    const ro = new ResizeObserver(() => {
      if (el.clientWidth === lastWidth) return;
      lastWidth = el.clientWidth;
      syncComposerHeight();
    });
    ro.observe(el);
    taRoRef.current = ro;
  }, [syncComposerHeight]);
  // 内容驱动（含程序化改草稿：发送后清空、发送失败回填、切 scope 重置）
  useLayoutEffect(() => {
    syncComposerHeight();
  }, [draft, syncComposerHeight]);

  // ── `/` 斜杠点名 skill（2026-11-12）──
  //    ⚠️ 全部 hook 必须写在本函数上方 `if (!open) return null` 之前（既有文件结构如此）。

  /**
   * 拉取**已启用** skill（懒加载 + 并发去重 + 失败可重试）。
   *
   * 为什么不用 `config`：`GET /api/chat/config` 只回答"能否对话"，skills 在 prompt-config 里。
   * 该接口低频，且只在用户真的打 `/`（或发送含 token 的草稿）时才拉，故不做全局缓存。
   */
  const ensureSkills = useCallback(async (): Promise<PromptSkill[]> => {
    if (skillCacheRef.current) return skillCacheRef.current;
    const inflight = skillPromiseRef.current;
    if (inflight) return inflight;
    setSkillLoading(true);
    setSkillError(null);
    const task = (async (): Promise<PromptSkill[]> => {
      try {
        const ok = await getPromptConfig();
        const enabled = ok.config.skills.filter((s) => s.enabled);
        skillCacheRef.current = enabled;
        setSkillList(enabled);
        return enabled;
      } catch (err) {
        setSkillError(err instanceof Error ? err.message : 'skill 列表读取失败');
        return [];
      } finally {
        setSkillLoading(false);
        skillPromiseRef.current = null;
      }
    })();
    skillPromiseRef.current = task;
    return task;
  }, []);

  /** 配置层关掉后 skill 可能已被启用 / 停用 / 改名 → 丢弃缓存，下一次 `/` 重新拉 */
  useEffect(() => {
    if (cfgOpen) return;
    skillCacheRef.current = null;
    skillPromiseRef.current = null;
    setSkillList(null);
  }, [cfgOpen]);

  /** 按「新文本 + 光标」决定浮层开合（输入事件里调用） */
  const syncSlash = useCallback((text: string, caret: number): void => {
    /**
     * ★ 面板已开时**不再重新判定触发**：过滤词允许含中文等任意非空白字符。
     *
     * 为什么：skill 的 `name` 是英文、`description` 是中文，按中文描述搜是主场景；
     * 若每次输入都重跑 `slashTriggerAt`（字符集只认 `[A-Za-z0-9_-]`），用户打完 `/`
     * 再敲一个中文字，就会被判成"不是触发态" → 面板当场消失，观感是"我刚打 / 就没了"。
     * 退出条件写死三条：删掉了 `/`、光标越过空白/换行、过滤词过长。
     */
    if (slash !== null
      && caret > slash.start
      && text[slash.start] === '/'
      && !/\s/.test(text.slice(slash.start + 1, caret))
      && caret - slash.start <= SLASH_QUERY_MAX) {
      setSlash({ start: slash.start, query: text.slice(slash.start + 1, caret), caret });
      setSlashActive(0);
      return;
    }
    const trig = slashTriggerAt(text, caret);
    if (!trig) {
      setSlash(null);
      return;
    }
    setSlash({ start: trig.start, query: trig.query, caret });
    setSlashActive(0);
    void ensureSkills();
  }, [ensureSkills, slash]);

  /** 选中候选：把触发中的 `/过滤词` 换成 `/名称 `，并把光标放回名称之后 */
  const pickSkill = useCallback((skill: PromptSkill): void => {
    if (!slash) return;
    const next = applySkillToken(draft, { start: slash.start, query: slash.query }, slash.caret, skill.name);
    setDraft(next.text);
    setSlash(null);
    setPendingCaret(next.caret);
  }, [draft, slash]);

  /**
   * 插入后恢复焦点与光标。
   *
   * ★ 必须在 effect 里做（不能在原生事件处理器里就地 `rAF`）：本项目踩过
   *   「原生事件里 rAF 在 React 提交前执行 → ref 还是旧节点、聚焦静默失效」的坑。
   */
  useEffect(() => {
    if (pendingCaret === null) return;
    setPendingCaret(null);
    const ta = taRef.current;
    if (!ta) return;
    ta.focus();
    ta.setSelectionRange(pendingCaret, pendingCaret);
  }, [pendingCaret]);

  /**
   * 发送 / 编辑重发前：把草稿里的 `/名称` 解析成 skill id。
   *
   * 返回 `undefined` 与 `[]` **语义不同**（编辑重发会用到这个区别）：
   *   · `[]` = 解析成功但没有点名（用户把 `/名称` 删了 → 后端应清空该消息的点名）；
   *   · `undefined` = **列表没拉到**（先别下结论）→ 后端保留原值。
   *     否则一次网络抖动就会把用户此前点名的 skill 静默清掉。
   */
  const resolveSkillIds = useCallback(async (text: string): Promise<string[] | undefined> => {
    if (!hasSlashToken(text)) return [];
    const list = await ensureSkills();
    if (skillCacheRef.current === null) return undefined;
    return parseSkillTokenIds(text, list);
  }, [ensureSkills]);

  /** 过滤后的候选（浮层与键盘导航共用同一份） */
  const slashRows = useMemo(
    () => (slash ? filterSkills(skillList ?? [], slash.query) : []),
    [skillList, slash],
  );

  /**
   * 草稿分段（普通文本 / skill token）—— 高亮层与「有没有 token」共用这一个来源。
   * 无 token 时 `tokenized=false`，输入框完全走原生渲染（零回归面）。
   */
  const composerSegments = useMemo(
    () => splitSkillSegments(draft, skillList ?? []),
    [draft, skillList],
  );
  const tokenized = composerSegments.some((s) => s.kind === 'skill');

  /**
   * 面板一打开就预热 skill 列表。
   *
   * 为什么不等用到才拉：手打 `/名称` 时若列表还没到，高亮要等一次往返才亮（先纯文本、后跳成块）；
   * 候选面板也是同理（第一次打 `/` 会先看到「正在读取」）。预热把这两处都变成"即开即用"。
   * 失败不提示（`skillError` 只在用户真的打开候选面板时才展示，不打扰正常输入）。
   */
  useEffect(() => {
    if (!open) return;
    void ensureSkills();
  }, [open, ensureSkills]);

  /**
   * 兜底：配置层关掉后缓存被清空（skill 可能已启用/停用），此时若草稿里已有 token，
   * 重新拉一次让高亮恢复。`ensureSkills` 自带缓存与并发去重，重复触发不会重复请求。
   */
  useEffect(() => {
    if (skillList !== null || !hasSlashToken(draft)) return;
    void ensureSkills();
  }, [draft, skillList, ensureSkills]);

  /**
   * 消费事件页下发的一次性讨论请求（REQ-20261224-003）。
   *
   * 只由常驻 dock 实例处理（page 忽略，dock 关闭时仍挂载在树中）。
   * 时序硬约束：异 scope 时先切对话 scope 并等新 scope 列表就绪（readyScope === target），
   * 再新建会话并预置事件引用 —— 早一步会被 scopeChanged 的清理抹掉，晚于列表就绪
   * 会被旧列表的「最近一条」回写抢走 activeConvId。
   */
  const discussRunningRef = useRef(false);
  useEffect(() => {
    if (isPage) return;
    const req = state.discussRequest;
    if (!req) return;
    if (scope !== req.targetScope) {
      if (!canSwitchScope()) {
        store.dispatch({ type: 'setDiscussRequest', request: null });
        return;
      }
      store.dispatch({ type: 'setConvScope', scope: req.targetScope });
      return;
    }
    if (readyScope !== req.targetScope) return;
    if (!open) return;
    // 每次只跑一份（deps 变化 / StrictMode 重跑时用 ref 挡住重复创建）
    if (discussRunningRef.current) return;
    discussRunningRef.current = true;
    void (async () => {
      try {
        await createNewConversation();
        if (scopeRef.current !== req.targetScope) return;
        store.dispatch({ type: 'setEventRefs', eventRefs: [req.ref] });
        store.dispatch({ type: 'setDiscussRequest', request: null });
      } catch (err) {
        if (scopeRef.current === req.targetScope) {
          store.dispatch({ type: 'setDiscussRequest', request: null });
          showConvError(err instanceof Error ? err.message : '新建会话失败');
        }
      } finally {
        discussRunningRef.current = false;
      }
    })();
  }, [isPage, state.discussRequest, scope, readyScope, open, store, createNewConversation, showConvError]);

  // ★ 硬约束：隐藏而非卸载（返回 null 不触发组件卸载，store 状态与进行中的流均保留）
  if (!open) return null;

  /** 本轮生成失败的错误态（N4 / S03 §5「连接中断 + 重试入口」）：按 convId 索引的模块级错误槽 */
  const streamError = getStreamError(state.activeConvId);

  /**
   * 加入一条引用（选择器回调）：同 group/doc/text 视为重复，不重复加入。
   *
   * ⚠️ 必须是**普通函数而非 useCallback**：本组件在 `if (!open) return null` 早退之后
   * 不允许再出现 hook（Rules of Hooks）—— 这两处曾误包 useCallback，导致
   * 「点开面板的瞬间整页崩」（React #310：Rendered more hooks than during the previous render），
   * 因为 open=false 时早退不执行它们、open=true 时执行，hook 数量前后不一致。
   */
  const handleAddRef = (ref: ChatRef): void => {
    // 守卫复用同一实现（chat/refSelection.ts）：三条入口（划选 / Ctrl+L / 选择器）口径一致
    const cur = store.getState().pendingRefs;
    const curEventRefs = store.getState().pendingEventRefs;
    // 整篇引用（kind='doc'）必须把类型透传给守卫：去重按文档身份、文案按「原文 N 字」——
    // 丢掉这两个字段会被当成普通片段处理（重复加同一篇会绕过去重）。
    const result = checkRefAdd(cur, {
      group: ref.group,
      doc: ref.doc,
      text: ref.text,
      ...(ref.kind === 'doc' ? { kind: 'doc' as const } : {}),
      ...(ref.totalChars !== undefined ? { totalChars: ref.totalChars } : {}),
    }, curEventRefs);
    if (!result.ok) {
      // 保持选择器路径的**既有行为**：条数达上限与重复时静默（按钮已禁用 / 已去重），
      // 只有"合计超限"给提示 —— 改成两类都提示会让同一次操作出现两种反馈口径。
      if (result.reason === 'total-max') setRefToast(result.message);
      return;
    }
    store.dispatch({ type: 'setRefs', refs: [...cur, result.ref] });
    // 成功反馈与「正文划选」路径保持一致（否则两条入口一个提示一个静默）
    setRefToast(result.message);
  };

  /**
   * 「+ 整篇」（2026-11-20）：把**当前打开的文档**整篇加入引用。
   *
   * 为什么需要这个入口：`+ 加入引用` 在有文档打开时只进入「划选模式」，根本到不了选择器，
   * 而「引用整篇」按钮在选择器底部 —— 不加本入口，最常见的场景（正在读文档时想引用整篇）
   * 会变成不可达。
   *
   * 口径与选择器里的「引用整篇」完全一致（同走 `handleAddRef` → `checkRefAdd`）：
   * 正文超预算由守卫截断，提示里如实说明「原文 M 字 / 截断至 N 字」。
   * 没有打开的文档时退回选择器（那里可以选文档，也有整篇按钮）。
   */
  const addWholeDoc = (): void => {
    if (docRefBusy || !(config?.enabled ?? false)) return;
    const cur = store.getState().pendingRefs;
    const drawer = document.querySelector<HTMLElement>('.ki-drawer[data-ki-doc-name]');
    const doc = drawer?.getAttribute('data-ki-doc-name') ?? '';
    if (!doc) {
      setRefPickerOpen(true);
      return;
    }
    const group = drawer?.getAttribute('data-ki-doc-group') ?? '';
    // 上限 / 重复先在本地拦掉，省一次正文请求（文案与守卫同一份口径；文档 + 事件合计）
    if (refTotalCount(cur, store.getState().pendingEventRefs) >= CHAT_REF_MAX_COUNT) {
      setRefToast(`一次提问最多引用 ${CHAT_REF_MAX_COUNT} 段内容，请先移除一条`);
      return;
    }
    if (cur.some((r) => r.kind === 'doc' && r.group === group && r.doc === doc)) {
      setRefToast(`该文档的整篇已在引用中：${doc}`);
      return;
    }
    const budget = refDocBudget(cur);
    if (budget <= 0) {
      setRefToast(`引用内容合计已达 ${CHAT_REF_TOTAL_MAX} 字，请先移除部分引用`);
      return;
    }
    setDocRefBusy(true);
    // ★ 异步回填必须带令牌（2026-12-01 引用清空改造的配套）：等待期间用户可能已经
    //   把这一问发出去（`blocked` 只是渲染期快照，挡不住同一事件循环内的竞态）。
    //   不守令牌的话，正文回来后 `handleAddRef` 会把引用写进**已清空的待发区** ——
    //   用户看到"发完凭空冒出一条引用"，下一问还会莫名带上它。
    //   两个令牌各管一类失效，缺一不可：
    //   · `operationSeqRef`：被 handleSend / regenerate / editResend 递增 → 覆盖「这一问已发出」
    //   · `selectionSeqRef`：被 openConversation / 切 scope 递增 → 覆盖「已切走」（切会话
    //     会清空 pendingRefs，此时再 handleAddRef 等于把旧会话的引用塞进新会话）
    //   ⚠️ 别只守 operationSeqRef：切会话不递增它（只递增 selectionSeqRef），会漏。
    const operation = operationSeqRef.current;
    const selection = selectionSeqRef.current;
    const stale = (): boolean => operationSeqRef.current !== operation || selectionSeqRef.current !== selection;
    void kiGetModuleInfo(scope, group, doc)
      .then((result) => {
        if (stale()) return;
        if (!result.content) throw new Error(result.error || result.hint || '无法读取文档正文');
        // 按剩余预算截断（与选择器里的「引用整篇」同一函数）：只看单条 2000 会在已有引用时撞后端合计上限
        const text = result.content.slice(0, budget);
        if (!text) throw new Error('文档正文为空');
        handleAddRef({ group, doc, text, kind: 'doc', totalChars: result.content.length });
      })
      .catch((error: Error) => {
        // 已失效的请求不再报错：它会以一条"读取失败"提示挂在已经翻篇的界面上
        if (stale()) return;
        setRefToast(`读取文档失败：${error.message}`);
      })
      .finally(() => setDocRefBusy(false));
  };

  /** 移除一条待发送引用（需求 B：已加入的引用必须可单独删除） */
  const handleRemoveRef = (index: number): void => {
    store.dispatch({ type: 'setRefs', refs: store.getState().pendingRefs.filter((_, i) => i !== index) });
  };

  /** 加入一批事件引用（REQ-20261217-003）：逐个走 `checkEventRefAdd` 守卫（总数 / 事件数 / 去重） */
  const handleAddEventRefs = (incoming: readonly ChatEventRef[]): void => {
    const curRefs = store.getState().pendingRefs;
    let curEvents = [...store.getState().pendingEventRefs];
    let lastMsg = '';
    let rejected = false;
    for (const candidate of incoming) {
      const result: EventRefAddResult = checkEventRefAdd(curRefs, curEvents, candidate);
      if (result.ok) {
        curEvents = [...curEvents, result.ref];
        lastMsg = result.message;
      } else {
        rejected = true;
        lastMsg = result.message;
      }
    }
    if (curEvents.length !== store.getState().pendingEventRefs.length) {
      store.dispatch({ type: 'setEventRefs', eventRefs: curEvents });
    }
    if (lastMsg) {
      setRefToast(lastMsg);
      window.setTimeout(() => setRefToast(''), 3000);
    }
    void rejected;
  };

  /** 移除一条待发送事件引用 */
  const handleRemoveEventRef = (index: number): void => {
    store.dispatch({ type: 'setEventRefs', eventRefs: store.getState().pendingEventRefs.filter((_, i) => i !== index) });
  };

  /**
   * 上传一批本地图片（按钮选文件 / 粘贴 / 拖拽都走这里）。
   *
   * 超上限**不静默丢**：提示"已忽略 N 张"，与需求 §3.2 的负向口径一致。
   * 上传前先确保会话存在（惰性建会话与 handleSend 一致）—— 图片挂在会话目录下。
   *
   * ⚠️ 必须是普通函数：本组件在 `if (!open) return null` 早退之后不得出现 hook（同 handleAddRef
   *    处注释）。包成 useCallback 会让「点开面板」的瞬间 React #310 整页白屏（2026-11-24 复发过）。
   */
  const addImages = async (files: readonly File[]): Promise<void> => {
    if (files.length === 0) return;
    const room = maxPendingImages - pendingImages.length;
    if (room <= 0) {
      setSendError(`最多 ${maxPendingImages} 张图片，请先移除一张再添加`);
      return;
    }
    const take = files.slice(0, room);
    if (files.length > room) {
      setSendError(`最多 ${maxPendingImages} 张图片，已忽略 ${files.length - room} 张`);
    }
    setImageUploading(true);
    try {
      const convId = store.getState().activeConvId ?? (await createNewConversation());
      for (const file of take) {
        const dataUrl = await readFileAsDataUrl(file);
        const image = await uploadConversationImage(convId, dataUrl);
        setPendingImages((cur) => [...cur, image]);
      }
    } catch (err) {
      // 后端已给出可读文案（模型未开读图 / 不是位图 / 超 4MB），原样透出
      setSendError(err instanceof Error ? err.message : '图片上传失败');
    } finally {
      setImageUploading(false);
    }
  };

  /**
   * 移除待发图：**只从待发区摘掉，不删服务端文件**。
   *
   * ⚠️ 曾经在这里顺手 `DELETE /images/:id`，但那会踩到一个真实的坏路径：
   *   进入「编辑」时会**回填原图**到待发区（Q-A 复用原图）——
   *   用户在待发区点 ✕ 再点「取消」，服务端文件已被删，而已发送消息里的 `images`
   *   元数据还在 → 缩略图 404、重新生成时那张图也读不到了。
   *   代价对比：留一个孤儿文件（≤4MB，删会话 / 清空时由既有级联清理，N15）
   *   远小于「让用户取消一次编辑就毁掉已发送内容」。
   *
   * ⚠️ 同 addImages：早退之后不得出现 hook，只能写普通函数。
   */
  const removePendingImage = (imageId: string): void => {
    setPendingImages((cur) => cur.filter((i) => i.id !== imageId));
  };

  const handleSend = (): void => {
    const text = draft.trim();
    // ★ 发送锁**按会话**：这里还不知道最终会话 id（首屏惰性建会话），
    //   先用当前 activeConvId（没有则用 `__new__`）作为键，建出会话后再迁移。
    //   全局布尔会导致"B 会话被 A 的 in-flight 挡住"（REQ-20261202-004 实测缺陷）。
    const lockKey = store.getState().activeConvId ?? NO_CONV_LOCK;
    // `sendLocksRef` 覆盖"await 期间连点"的窗口（`blocked` 只是渲染期快照）
    if (!text || blocked || sendLocksRef.current.has(lockKey)) return;
    sendLocksRef.current.add(lockKey);
    const operation = ++operationSeqRef.current;
    const reqScope = scope;
    // 引用快照：本轮用「点发送那一刻」的引用（异步等待期间用户可能仍在增删）
    const reqRefs = store.getState().pendingRefs;
    const reqEventRefs = store.getState().pendingEventRefs;
    // 图片同样快照（发送期间用户可能仍在增删）；发送成功后清空待发区
    const reqImages = pendingImages;
    setSendError(null);
    setDraft(''); // 清空输入框（失败时可按错误块重试，见 N4）
    if (reqImages.length > 0) setPendingImages([]);
    // ★ 引用**发送即清空**（2026-12-01 用户拍板，推翻 2026-10-09 需求 B 的 Q3「会话级持续携带」）：
    //   理由 = 这些片段已随本轮 user 消息进上下文，再携带一遍就是重复注入。
    //   与 `draft` / `pendingImages` 同一时序（都在快照之后、请求之前），三样东西行为一致。
    //   回填只在「消息没落盘」时发生（见下方本函数的失败分支）：落盘后上游失败 / 中止
    //   都不回填 —— 消息已带 refs 落盘，重试走「重新生成」即可由后端从落盘消息读回
    //   （`chat-routes` 的 regenerate 分支），回填反而会造出重复携带。
    if (reqRefs.length > 0) store.dispatch({ type: 'setRefs', refs: [] });
    if (reqEventRefs.length > 0) store.dispatch({ type: 'setEventRefs', eventRefs: [] });
    // 划选态一并退出：否则清空后鼠标在正文里划一下（`mouseup` 监听常驻）又会加回一条，
    // 用户看到的就是"引用清不干净"。轻提示同样清掉，免得挂在空引用区上方。
    setRefArmed(false);
    setRefToast('');
    // 选择器若开着也收起：它头部显示「已引用 N/5 段」（`currentRefs={state.pendingRefs}`），
    // 清空后数字突变而用户刚加的 chip 却没了，容易被当成"加失败"。与 refArmed 同源处理。
    setRefPickerOpen(false);
    setEventPickerOpen(false);
    setAtBottom(true); // 新提问必须把视图带回底部（用户此前往上翻过历史时也要跟随）
    /**
     * 回填引用：**只给"消息未落盘"的两条失败分支用**（被拒 / 抛错）。
     *
     * 口径与图片一致（`setPendingImages((cur) => (cur.length > 0 ? cur : reqImages))`）：
     * 用户在等待期间又加了引用就优先保留用户的，不整包覆盖 —— 否则会吞掉刚加的那条。
     * 用 `cur.length > 0` 早退而不是 dispatch 后再判断，顺带省掉一次无谓的重渲染。
     */
    const restoreRefs = (): void => {
      if (reqRefs.length === 0) return;
      if (store.getState().pendingRefs.length > 0) return;
      store.dispatch({ type: 'setRefs', refs: reqRefs });
    };
    /** 事件引用回填：与 restoreRefs 同口径（用户新加了事件引用则保留用户的） */
    const restoreEventRefs = (): void => {
      if (reqEventRefs.length === 0) return;
      if (store.getState().pendingEventRefs.length > 0) return;
      store.dispatch({ type: 'setEventRefs', eventRefs: reqEventRefs });
    };
    void (async () => {
      try {
        // ★ 惰性建会话：当前无会话时先建一条。
        //   原先直接用 `state.activeConvId ?? ''` → 打到 /conversations//messages（必然失败）。
        const convId = store.getState().activeConvId ?? (await createNewConversation());
        if (scopeRef.current !== reqScope || operationSeqRef.current !== operation) return;
        // ★ 会话 id 定了 → 把发送锁从临时键迁到真实会话键（REQ-20261202-004：
        //   否则"首屏新建会话"这条路径的锁永远留在 `__new__` 上，后续发送被误挡）。
        if (lockKey !== convId) {
          sendLocksRef.current.delete(lockKey);
          sendLocksRef.current.add(convId);
        }
        // ★ `/` 点名（2026-11-12）：从草稿文本**现解析**（文本即凭证 —— 删掉 `/名称` 就不再点名）。
        //   首次使用且草稿含 token 时会补一次 prompt-config 请求（约几十毫秒）。
        const skillIds = await resolveSkillIds(text);
        if (scopeRef.current !== reqScope || operationSeqRef.current !== operation) return;
        // ★ 引用**已在上方随草稿一起清空**（2026-12-01 拍板，见该处注释）：本轮用 `reqRefs`
        //   快照发送，待发区不再保留 —— 携带是逐轮的，不是会话级的。
        const persisted = await stream.send(
          convId,
          text,
          reqRefs,
          skillIds,
          reqImages.length > 0 ? reqImages : undefined,
          reqEventRefs.length > 0 ? reqEventRefs : undefined,
        );
        // ★ 只有收到 `done`（服务端确已落盘）才"以服务端为准"重取：
        //   error / aborted / 中断路径下服务端可能没有新内容 → 重取会把刚渲染的回答**覆盖成旧的**
        //   （用户看到回答凭空消失且无提示）。失败路径改由错误槽 + 重试入口承担。
        if (persisted) await reloadActive(convId);
        else if (getStreamError(convId)?.accepted === false && scopeRef.current === reqScope && operationSeqRef.current === operation) {
          setDraft((cur) => cur || text);
          // ★ 引用只在**消息没落盘**时回填（`accepted === false` = 请求被拒 / 服务端未接受）：
          //   此时待发区是唯一的载体，不回填就真丢了。落盘后被中止 / 上游失败**不回填** ——
          //   消息已带 refs 落盘，重试走「重新生成」由后端读回，回填会重复携带。
          restoreRefs();
          restoreEventRefs();
        }
        void refreshConversations();
      } catch (err) {
        if (scopeRef.current === reqScope && operationSeqRef.current === operation) {
          setSendError(err instanceof Error ? err.message : '发送失败');
          setDraft((cur) => cur || text);
          // 图已上传到服务端（元数据仍有效），失败时还给用户，不必重传
          if (reqImages.length > 0) setPendingImages((cur) => (cur.length > 0 ? cur : reqImages));
          // 引用同口径：抛错 = 消息**未落盘**（fetch 未成 / 连接失败），必须还给用户
          restoreRefs();
          restoreEventRefs();
        }
      } finally {
        if (operationSeqRef.current === operation) {
          // 两个键都清：迁移后可能只剩真实会话键，迁移前只有临时键
          sendLocksRef.current.delete(lockKey);
          sendLocksRef.current.delete(store.getState().activeConvId ?? NO_CONV_LOCK);
        }
      }
    })();
  };

  /** 停止生成：只停**当前会话**（REQ-20261202-004：后台会话不受影响），本地保留已生成部分并标记「已中止」 */
  const handleStop = (): void => {
    const convId = store.getState().activeConvId;
    if (!convId) return;
    stream.abort(convId);
  };

  /**
   * 重试 / 重新生成本轮回答（N4 / R23）。
   *
   * 用 `regenerate` 而非重发文本：用户消息在**上游调用前**就已落盘（route 的锁内前置写），
   * 故重新生成 = 对最后一条 user 重新作答，不会重复插入 user 消息。
   * ★ 必须过 `sendLocksRef` 闸门（按会话）：错误块在下一轮生成期间仍可能挂着，
   *   不闸门就会 `streamStart` 清掉在跑的累积态并撞上后端 409。
   */
  const handleRegenerate = (): void => {
    const convId = store.getState().activeConvId;
    if (!convId || streamingOf(store.getState(), convId)?.active || sendLocksRef.current.has(convId)) return;
    clearStreamError(convId);
    setSendError(null);
    sendLocksRef.current.add(convId);
    const operation = ++operationSeqRef.current;
    void (async () => {
      try {
        const persisted = await stream.regenerate(convId);
        if (persisted) await reloadActive(convId);
      } catch (err) {
        if (operationSeqRef.current === operation) setSendError(err instanceof Error ? err.message : '重新生成失败');
      } finally {
        if (operationSeqRef.current === operation) sendLocksRef.current.delete(convId);
      }
    })();
  };

  /**
   * 编辑并重发（R24 / API-12）：服务端在**同一把会话锁内原子截断**该消息之后的全部消息。
   *
   * ★ 提交前必须明示"将丢弃其后 N 条"（R24 验收标准原文），不做静默截断。
   */
  const handleEditResend = (msgId: string, text: string): void => {
    const convId = store.getState().activeConvId;
    const idx = state.messages.findIndex((m) => m.id === msgId);
    if (!convId || idx < 0 || !text.trim() || sendLocksRef.current.has(convId)) return;
    setEditing(null);
    sendLocksRef.current.add(convId);
    const operation = ++operationSeqRef.current;
    void (async () => {
      try {
        const trimmed = text.trim();
        // 编辑重发同样现解析：`[]` = 用户把 `/名称` 删掉了 → 后端显式清空该消息的点名
        const skillIds = await resolveSkillIds(trimmed);
        if (operationSeqRef.current !== operation) return;
        // 传数组（含空）：编辑语义是"重设这一问"，空数组表示用户把图删光了
        const persisted = await stream.editAndResend(convId, msgId, trimmed, skillIds, pendingImages);
        if (persisted) await reloadActive(convId);
        void refreshConversations();
      } catch (err) {
        if (operationSeqRef.current === operation) setSendError(err instanceof Error ? err.message : '编辑重发失败');
      } finally {
        if (operationSeqRef.current === operation) sendLocksRef.current.delete(convId);
      }
    })();
  };

  const handleCopy = (msg: ChatMessage): void => {
    if (!navigator.clipboard) { setCopiedId('unsupported'); return; }
    void navigator.clipboard.writeText(msg.content).then(() => {
      setCopiedId(msg.id);
      window.setTimeout(() => setCopiedId((cur) => (cur === msg.id ? null : cur)), 1200);
    }).catch(() => setCopiedId('failed'));
    window.setTimeout(() => setCopiedId((cur) => (cur === 'failed' || cur === 'unsupported' ? null : cur)), 1500);
  };

  /** 会话管理：重命名（API-05）/ 归档与恢复（API-06）/ 删除（API-07） */
  const handleRename = (id: string, title: string): void => {
    void patchConversation(id, { title })
      // 归档项存在于 archivedConvs，只改 convs 会让归档会话的改名毫无反应
      .then(() => setConvs((prev) => prev.map((c) => (c.id === id ? { ...c, title } : c))))
      .then(() => { if (archivedConvs.some((c) => c.id === id)) void loadArchived(); })
      .catch((err: unknown) => showConvError(err instanceof Error ? err.message : '重命名失败'));
  };
  const handleArchive = (id: string, archived: boolean): void => {
    // ★ 归档正在生成的会话：必须先停流（REQ-20261202-004 审查补）。
    //   后端 archive 路由不判 generating（`handleConversationArchive` 只做归属校验），
    //   与删除同款竞态：不停流就会在归档完成后继续往这条会话落 assistant 尾写。
    //   分桶后这也不再限于当前会话 —— 后台会话被归档同样要停。
    if (archived) {
      stream.abort(id);
      store.dispatch({ type: 'streamDrop', convId: id });
    }
    void archiveConversation(id, archived)
      .then(async () => {
        // 归档**当前**会话 → 必须切走，否则下一次提问继续写进一条已归档的会话
        if (archived && store.getState().activeConvId === id) {
          const r = await listConversations(scope, { limit: 50 });
          if (scopeRef.current !== scope) return;
          setConvs(r.items);
          const next = r.items.find((c) => c.id !== id && !c.corrupted) ?? null;
          if (next) await openConversation(next.id);
          else store.dispatch({ type: 'setActiveConv', convId: null });
        } else {
          // 归档会在主列表与归档列表之间移动条目 → 两边都重取
          void refreshConversations();
          void loadArchived();
        }
      })
      .catch((err: unknown) => showConvError(err instanceof Error ? err.message : '归档操作失败'));
  };
  const handleDelete = (id: string): void => {
    // ★ 先 abort 再删：后端删除路由不判 generating，生成中删除会与"落 assistant 尾写"竞态。
    //   REQ-20261202-004 起这**不再限定当前会话**：在 A 生成时删掉后台的 B，
    //   同样要停 B 的流，否则会往已删除的会话文件里写。
    stream.abort(id);
    store.dispatch({ type: 'streamDrop', convId: id });
    void deleteConversation(id)
      .then(async () => {
        // 删的是当前会话 → 必须切到下一条或归零，否则下一次提问打到已不存在的 id
        if (store.getState().activeConvId === id) {
          const rest = allConvs.filter((c) => c.id !== id && !c.archived && !c.corrupted);
          if (rest[0]) await openConversation(rest[0].id);
          else store.dispatch({ type: 'setActiveConv', convId: null });
        }
        await refreshConversations();
        void loadArchived();
      })
      .catch((err: unknown) => showConvError(err instanceof Error ? err.message : '删除会话失败'));
  };

  const handleSelectConversation = (id: string): void => {
    setConvPopOpen(false);
    clearConvError();
    const reqScope = scope;
    const pending = openConversation(id);
    const selection = selectionSeqRef.current;
    void pending.catch((err: unknown) => {
      if (scopeRef.current === reqScope && selectionSeqRef.current === selection) showConvError(err instanceof Error ? err.message : '切换会话失败');
    });
  };

  const handleCreateConversation = (): void => {
    setConvPopOpen(false);
    clearConvError();
    const reqScope = scope;
    const pending = createNewConversation();
    const selection = selectionSeqRef.current;
    void pending.catch((err: unknown) => {
      if (scopeRef.current === reqScope && selectionSeqRef.current === selection) showConvError(err instanceof Error ? err.message : '新建会话失败');
    });
  };

  /**
   * T12 隐私确认：调用 API-13 落盘 `llm.kbDisclosureAck: true` → 刷新配置解除阻塞。
   * 契约：该接口幂等；错误码透传（`ChatApiError.code`），失败时保留阻塞并提示。
   */
  const handleAck = (): void => {
    if (ackBusy) return;
    setAckBusy(true);
    void (async () => {
      try {
        await ackDisclosure();
        // 复用统一重拉（与上下文上限应用后同一路径）；失败时它自己写 configError，仍保持阻塞
        await refreshConfig();
      } catch (err) {
        setConfigError(err instanceof Error ? err.message : '确认失败，请重试');
      } finally {
        setAckBusy(false);
      }
    })();
  };

  const handleOpenSource = (ref: SourceRef): void => {
    // 复用既有 ModuleDrawer 的高亮定位能力（R20 要求"不新建高亮机制"）：
    // 把引用摘要作为 `highlightQuery` 传入 → 打开原文即定位/高亮命中片段。
    setViewing({ module: ref.doc, group: ref.group, query: ref.snippet, member: ref.scope });
  };

  const draftChars = Array.from(draft).length;

  /**
   * 统一渲染路径（2026-09-30 用户裁决："生成中看到的东西，完成后位置、样式什么都不要变"）。
   *
   * 流式气泡不再是独立组件 + 独立 JSX 槽位，而是以**虚拟消息**追加进同一消息数组：
   * 同组件、同列表位置、同 key —— `streamEnd` 时只是数据源从 `streaming` 切到
   * 落盘消息与内存留存（progress/reasoningSegs/degraded，内容逐字相同），
   * React 原地复用 DOM：零重挂载、零元素增减。
   */
  const st = streamingOf(state, state.activeConvId) ?? INITIAL_STREAMING_STATE;
  const bubbles: Array<{ message: ChatMessage; live: boolean; idx: number }> = state.messages
    .map((m, idx) => ({ message: m, live: false, idx }))
    // 重新生成 / 编辑重发：同 id 旧消息让位给虚拟气泡（收尾时 finalizeStream 原位替换）
    .filter((b) => !(st.active && (b.message.id === st.messageId || b.message.id === st.replacingId)));
  if (st.active) {
    bubbles.push({
      message: {
        id: st.messageId ?? '__pending__',
        role: 'assistant',
        content: st.content,
        at: st.startedAt,
        aborted: st.aborted,
        ...(st.sources.length > 0 ? { sources: st.sources } : {}),
      },
      live: true,
      idx: state.messages.length,
    });
  }

  /* ── dock 头部：标题 + 会话胶囊（切换器触发）+ 新建/配置/关闭（page 不渲染：页面 H1 与左栏已承担） ── */
  const dockHeader = (
    <header className="ki-chat-panel__head">
          <span className="ki-chat-panel__title">AI 对话</span>
          <div className="ki-chat-chipwrap" ref={chipRef}>
            <button
              type="button"
              className="ki-chat-chip"
              aria-expanded={convPopOpen}
              aria-haspopup="dialog"
              onClick={() => {
                const next = !convPopOpen;
                setConvPopOpen(next);
                if (next) void loadArchived();
              }}
            >
              <svg className="ki-chat-chip__ic" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" aria-hidden="true">
                <path d="M2.5 4.5h11M2.5 8h11M2.5 11.5h7" />
              </svg>
              <span className="ki-chat-chip__name">{activeConvTitle}</span>
              {activeConv ? <span className="ki-chat-chip__count">{activeConv.messageCount}</span> : null}
              <svg className="ki-chat-chip__caret" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true">
                <path d="M4 6.5 8 10.5 12 6.5" />
              </svg>
            </button>
            <ConversationList
              open={convPopOpen}
              items={allConvs}
              activeId={state.activeConvId}
              streamingIds={streamingIdSet}
              loading={convLoading}
              error={convError}
              onClose={() => setConvPopOpen(false)}
              onSelect={handleSelectConversation}
              onCreate={handleCreateConversation}
              onRefresh={() => void refreshConversations()}
              onRename={handleRename}
              onArchive={handleArchive}
              onDelete={handleDelete}
            />
          </div>
          <span className="ki-chat-panel__tools">
            <button
              type="button"
              className="ki-chat-iconbtn"
              title="新建会话"
              aria-label="新建会话"
              onClick={handleCreateConversation}
            >
              <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true"><path d="M8 3v10M3 8h10" /></svg>
            </button>
            {/* 对话配置入口（.ki-chat-cfg__entry 由配置层样式提供；面板头空间紧，样式类已禁压缩折行） */}
            <button
              type="button"
              className="ki-chat-cfg__entry"
              title="AI 设置（提示词 / Skill / 工具）"
              aria-expanded={cfgOpen}
              onClick={openAiSettings}
            >
              <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" aria-hidden="true">
                <path d="M2.6 5.4h10.8M2.6 10.6h10.8" />
                <circle cx="6.2" cy="5.4" r="1.7" />
                <circle cx="9.8" cy="10.6" r="1.7" />
              </svg>
              <span>配置</span>
            </button>
            <button
              type="button"
              className="ki-chat-iconbtn"
              title="关闭 AI 对话"
              aria-label="关闭 AI 对话"
              onClick={() => {
                setConvPopOpen(false);
                setCfgOpen(false);
                onClose();
              }}
            >
              <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" aria-hidden="true">
                <path d="m4 4 8 8M12 4l-8 8" />
              </svg>
            </button>
          </span>
    </header>
  );

  /**
   * 展开会话列表按钮由桌面窄栏和移动端卡头共用。
   * · 宽屏折叠态：点它展开左栏（`»` 图标）；展开态的收起按钮在左栏「新建会话」右侧；
   * · 窄屏：汉堡图标「打开会话列表」。
   */
  const convBtnNode = isPage ? (
    <button
      type="button"
      className="ki-chat-iconbtn ki-chatpage__convbtn"
      title={sideToggleLabel}
      aria-label={sideToggleLabel}
      aria-expanded={isWideSide ? !sideCollapsed : sideOpen}
      onClick={handleSideToggle}
    >
      {isWideSide ? (
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          {sideCollapsed
            ? <><path d="m6 17 5-5-5-5" /><path d="m13 17 5-5-5-5" /></>
            : <><path d="m11 17-5-5 5-5" /><path d="m18 17-5-5 5-5" /></>}
        </svg>
      ) : (
        <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" aria-hidden="true"><path d="M2.5 4.5h11M2.5 8h11M2.5 11.5h7" /></svg>
      )}
    </button>
  ) : null;

  /* ════════ 独立对话页（/chat）新布局（2026-12-30，demo/ai-chat-layout）════════
     引用 / 整篇 / 事件 / 图片四个入口：dock 与引用 chip 同行（输入框上方，保持原样）；
     page 放在输入框下方工具行（demo .tools）。同一份节点按 `isPage` 放到两处。 */
  /** 「引用」按钮点击：armed 取消 / 有打开的文档则进入划选 / 否则打开选择器（dock 与 page 共用） */
  const toggleRefArmed = (): void => {
    if (refArmed) {
      setRefArmed(false);
      return;
    }
    // 有打开的文档 → 直接在正文里划选（用户口径）；没有可划选的内容时才回退到选择器弹层
    if (document.querySelector('.ki-drawer')) {
      setRefArmed(true);
      setRefToast('在正文中划选要引用的内容（再点按钮取消）；也可选中后按 Ctrl+L 直接加入');
    } else {
      setRefPickerOpen(true);
    }
  };
  const refAddDocNodes = (
    <>
      {/* hover 说明卡：与「来源文档」chip 的预览卡同款（用户口径：原生 title 不够精致）。
          hover 挂在**包装元素**上 —— 按钮 disabled 时不派发鼠标事件，挂在按钮上会连说明一起消失 */}
      <span className="ki-chat-refbar__addwrap">
        <button
          type="button"
          className={`ki-chat-refbar__add${refArmed ? ' ki-chat-refbar__add--armed' : ''}`}
          onClick={toggleRefArmed}
          disabled={!(config?.enabled ?? false) || refTotalCount(state.pendingRefs, state.pendingEventRefs) >= CHAT_REF_MAX_COUNT}
          aria-label={
            refTotalCount(state.pendingRefs, state.pendingEventRefs) >= CHAT_REF_MAX_COUNT
              ? `加入引用（已达上限 ${CHAT_REF_MAX_COUNT} 条，请先移除一条）`
              : refArmed
                ? '退出引用模式'
                : '加入引用（也可选中文档内容后按 Ctrl+L）'
          }
        >{isPage ? (
          <><Icon name="link" /><span>{refArmed ? '划选中…' : '引用'}</span></>
        ) : (refArmed ? '在正文中划选…' : '+ 加入引用')}</button>
        <span className="ki-chat-refbar__pop" role="tooltip" aria-hidden="true">
          <b>加入引用{refArmed ? '（进行中）' : ''}</b>
          <em>选中文档正文 → 按 Ctrl+L 一步加入</em>
          {/* 说明用普通描述而非 <q>：`<q>` 自带引号（来源卡片的 <q> 是"摘要原文"，
              语义是引用；本卡这句是操作说明，加引号既不语义也不够干净）。
              达上限分支不可省：按钮 disabled 时用户只能靠卡片知道"为什么点不了"
              （旧的原生 title 有该分支，卡片化时若丢掉就是信息回归） */}
          <span className="ki-chat-refbar__pop-note">
            {refTotalCount(state.pendingRefs, state.pendingEventRefs) >= CHAT_REF_MAX_COUNT
              ? '已达引用上限，请先移除一条再继续。'
              : refArmed
                ? '回到文档正文里划选要引用的内容；再点一次按钮即退出引用模式。'
                : '点击本按钮后，在打开的文档正文里划选要引用的内容；要引用整篇文档请点右侧「+ 整篇」。'}
          </span>
          <u>一次提问最多 {CHAT_REF_MAX_COUNT} 段，合计不超过 {CHAT_REF_TOTAL_MAX} 字</u>
        </span>
      </span>
      {/* 整篇入口（2026-11-20）：有打开的文档时一步引用整篇；没有时打开选择器（那里也能整篇） */}
      <button
        type="button"
        className="ki-chat-refbar__add"
        onClick={addWholeDoc}
        disabled={!(config?.enabled ?? false) || docRefBusy || refTotalCount(state.pendingRefs, state.pendingEventRefs) >= CHAT_REF_MAX_COUNT}
        aria-label="引用整篇文档（当前打开的文档；超长会按预算截断）"
        title="把当前打开的文档整篇加入引用；没有打开的文档时会打开选择器"
      >{isPage ? (
        <><Icon name="file" /><span>{docRefBusy ? '读取中…' : '整篇'}</span></>
      ) : (docRefBusy ? '读取中…' : '+ 整篇')}</button>
    </>
  );
  const refAddEventNodes = (
    <>
      {/* 事件入口：选择当前库（视图含成员库）的事件加入引用 */}
      <button
        type="button"
        className="ki-chat-refbar__add"
        onClick={() => setEventPickerOpen(true)}
        disabled={!(config?.enabled ?? false) || refTotalCount(state.pendingRefs, state.pendingEventRefs) >= CHAT_REF_MAX_COUNT || state.pendingEventRefs.length >= CHAT_EVENT_REF_MAX_COUNT}
        aria-label={
          refTotalCount(state.pendingRefs, state.pendingEventRefs) >= CHAT_REF_MAX_COUNT
            ? `加入事件引用（引用已达上限 ${CHAT_REF_MAX_COUNT} 条，请先移除一条）`
            : state.pendingEventRefs.length >= CHAT_EVENT_REF_MAX_COUNT
              ? `加入事件引用（事件引用已达上限 ${CHAT_EVENT_REF_MAX_COUNT} 个）`
              : '加入事件引用（选择当前库的事件）'
        }
        title="引用当前库（视图含成员库）的事件，让 AI 了解事件上下文并操作其关联/参考/沉淀文档"
      >{isPage ? (<><Icon name="hash" /><span>事件</span></>) : '+ 事件'}</button>
      {/* 图片入口（REQ-20261123-006）：也可以直接 Ctrl+V 粘贴截图 */}
      <button
        type="button"
        className="ki-chat-refbar__add"
        onClick={() => imageInputRef.current?.click()}
        disabled={
          !(config?.enabled ?? false)
          || !imageInputEnabled
          || imageUploading
          || pendingImages.length >= maxPendingImages
        }
        aria-label={
          pendingImages.length >= maxPendingImages
            ? `图片已达上限 ${maxPendingImages} 张，请先移除一张`
            : '添加图片（PNG / JPEG / WebP，单张 ≤4MB；也可 Ctrl+V 粘贴）'
        }
        title="添加图片；截图可直接 Ctrl+V 粘贴"
      >{isPage ? (
        <><Icon name="image" /><span>{imageUploading ? '上传中…' : '图片'}</span></>
      ) : (imageUploading ? '上传中…' : '+ 图片')}</button>
      <input
        ref={imageInputRef}
        type="file"
        accept="image/png,image/jpeg,image/webp"
        multiple
        hidden
        onChange={(e) => {
          const files = [...(e.target.files ?? [])];
          // 清空 value：否则连续选同一个文件不会再触发 onChange
          e.target.value = '';
          void addImages(files);
        }}
      />
    </>
  );

  /* ── 主列：页面导航条（page）/ 上下文条（dock）+ 横幅 + 工作区 + 输入区 ── */
  /**
   * page 会话空态（无消息且未在生成，**且不是 agent 问答只读详情**）：
   * 决定 `data-empty`（由欢迎区替代消息流）、hero 与快捷问题。
   * ⚠️ 必须排除 `agentAskId`：agent 详情复用 `.ki-chat-panel__body` 容器，空会话下点进详情
   *   若 `data-empty="true"` 会把详情正文一起隐藏成白屏。
   */
  const isEmptyChat = !agentAskId && state.messages.length === 0 && !activeStreamingActive;
  /** page 导航条标题：agent 问答 / 当前会话 / 新会话（2026-12-30 布局：会话标题上提到导航条） */
  const pageHeading = agentAskId
    ? (agentGroups.flatMap((g) => g.items).find((i) => i.id === agentAskId)?.title ?? 'Agent 问答')
    : state.activeConvId ? activeConvTitle : '新会话';
  /** 模型 / 状态 / 宽度 / 配置（page 导航条与 dock 上下文条共用节点，仅排列顺序不同） */
  const modelNode = <span className="ki-chat-ctx__model">{config?.model ?? '未配置模型'}</span>;
  const statusNode = (
    <span className={`ki-chat-ctx__status${activeStreamingActive ? ' ki-chat-ctx__status--live' : ''}${!config || !config.enabled ? ' ki-chat-ctx__status--off' : config.ackRequired ? ' ki-chat-ctx__status--warn' : ''}`}>
      <span className={`ki-chat-ctx__dot${!config || !config.enabled ? ' ki-chat-ctx__dot--off' : config.ackRequired ? ' ki-chat-ctx__dot--warn' : ''}`} />
      {config && config.enabled ? (
        <span className="ki-chat-ctx__statusText">
          {activeStreamingActive ? '生成中' : config.ackRequired ? '外发未确认' : config.supportsTools ? '工具检索就绪' : '预检索模式'}
        </span>
      ) : null}
    </span>
  );
  const widthSegNode = (
    /* 内容宽度：居中 / 铺满（REQ-20261016-004）。
       窄屏由 CSS 隐藏 —— 该区间两种模式等价（可用宽度 < 880），不存在可切换的差异。 */
    <div className="ki-chatpage__widthseg" role="group" aria-label="对话内容宽度">
      <button
        type="button"
        className="ki-chatpage__widthsegb"
        aria-pressed={contentWidth === 'center'}
        title="内容居中（880px）：长文阅读更舒适"
        onClick={() => chooseContentWidth('center')}
      >
        居中
      </button>
      <button
        type="button"
        className="ki-chatpage__widthsegb"
        aria-pressed={contentWidth === 'full'}
        title="内容铺满可用宽度：正文、代码块与表格都用满整行"
        onClick={() => chooseContentWidth('full')}
      >
        铺满
      </button>
    </div>
  );
  const cfgEntryNode = (
    <button
      type="button"
      className="ki-chat-cfg__entry"
      title="AI 设置（提示词 / Skill / 工具）"
      aria-expanded={cfgOpen}
      onClick={openAiSettings}
    >
      <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" aria-hidden="true">
        <path d="M2.6 5.4h10.8M2.6 10.6h10.8" />
        <circle cx="6.2" cy="5.4" r="1.7" />
        <circle cx="9.8" cy="10.6" r="1.7" />
      </svg>
      <span>配置</span>
    </button>
  );
  const mainColumn = (
    <>
      {isPage ? (
        /* ── 页面导航条（2026-12-30 布局）：[展开] 会话标题 …… 状态 · 模型 · 宽度 · 配置 ── */
        <div className="ki-chatpage__nav ki-card__head">
          {!isWideSide ? convBtnNode : null}
          <strong className="ki-chatpage__heading ki-card__title" title={pageHeading}>{pageHeading}</strong>
          <span className="ki-chatpage__nav-spacer" />
          {statusNode}
          {modelNode}
          {widthSegNode}
          {cfgEntryNode}
        </div>
      ) : (
      /* ── 上下文条：模型 / 状态（dock）── */
      <div className="ki-chat-ctx">
        {modelNode}
        {statusNode}
        {/* 对话 scope 切换（REQ-20261224-003，仅 dock）：复用公共 ScopeSelect 的受控模式，
            不写回全局顶栏；生成中由 locked 与 canSwitchScope 双重拦截 */}
        <ScopeSelect
          className="ki-chat-ctx__scope"
          value={scope}
          locked={streamingAny}
          onChange={(next) => {
            if (!canSwitchScope()) return;
            store.dispatch({ type: 'setConvScope', scope: next });
          }}
          followLabel={state.convScope === null ? undefined : `↩ 跟随顶栏（${topScope}）`}
          onFollow={() => {
            if (!canSwitchScope()) return;
            store.dispatch({ type: 'setConvScope', scope: null });
          }}
        />
      </div>
      )}

        {/* 未配置模型 → fail-loud（R12/N3：不静默失败、不伪装成"模型没答"） */}
        {config && !config.enabled ? (
          <div className="ki-chat-panel__banner" role="status">
            未配置模型
            <span className="ki-chat-panel__path">{config.configPath}</span>
            {config.reason ? <span className="ki-chat-panel__reason">{config.reason}</span> : null}
          </div>
        ) : null}

        {configError ? (
          <div className="ki-chat-panel__banner ki-chat-panel__banner--err" role="alert">
            服务未就绪：{configError}
          </div>
        ) : null}

        {agentAskId ? (
          /* ── agent 问答详情（REQ-20261116-003）：只读，无 composer / 无操作条 ── */
          <>
            <div className="ki-chat-panel__body">
              <div className="ki-chat-panel__content">
                {agentAsk ? (
                  <AgentAskDetail detail={agentAsk} onOpenSource={handleOpenSource} />
                ) : agentAskError ? (
                  <div className="ki-ask-fail" role="alert">
                    <p className="ki-ask-fail__t">{agentAskFailText(agentAskError.code)}</p>
                    <p className="ki-ask-fail__d">{agentAskError.message}</p>
                    <div className="ki-ask-fail__acts">
                      <button
                        type="button"
                        className="ki-chat-btn"
                        onClick={() => navigate('/chat', { replace: true })}
                      >返回会话列表</button>
                    </div>
                  </div>
                ) : (
                  /* 加载中：形状与真实消息一致（不用转圈） */
                  <div className="ki-chat-convpop__skel"><i /><i /><i /></div>
                )}
              </div>
            </div>
            <div className="ki-chat-panel__foot">
              {agentAsk ? (<div className="ki-ask-ro">
                <span className="ki-ask-ro__ic" aria-hidden="true">
                  <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4">
                    <rect x="3.2" y="7" width="9.6" height="6.4" rx="1.4" />
                    <path d="M5.6 7V5.2a2.4 2.4 0 0 1 4.8 0V7" />
                  </svg>
                </span>
                <div className="ki-ask-ro__main">
                  <p className="ki-ask-ro__t">该问答由 {agentAsk.origin.label} 通过 MCP 调用产生，仅供回看</p>
                  <p className="ki-ask-ro__d">要继续追问，请在 MCP 客户端重开一轮问答。</p>
                </div>
              </div>) : null}
            </div>
          </>
        ) : (
        <>
        {/* 空态占用消息流的空间，短窗口可独立滚动，输入栏沿用会话中的底部位置。 */}
        {isPage && isEmptyChat ? (
          <div className="ki-chatpage__welcome">
            <div className="ki-chatpage__hero">
              <svg className="ki-chatpage__heroart" viewBox="-46 -42 92 78" aria-hidden="true">
                <defs>
                  <linearGradient id="ki-chatpage-hero-jade" x2="1" y2="1">
                    <stop stopColor="#51b798" />
                    <stop offset="1" stopColor="#15563f" />
                  </linearGradient>
                </defs>
                <path fill="#b9e3cd" d="M-37-14Q-15-13 0 3Q15-13 37-14V17Q18 16 0 26Q-18 16-37 17Z" />
                <path fill="url(#ki-chatpage-hero-jade)" d="M-31-23Q-13-22-2-9V21Q-12 10-31 9ZM2-5Q12-16 29-17V10Q14 11 2 21Z" />
                <path fill="#e3aa44" d="M16-38Q17-28 27-27Q17-26 16-16Q15-26 5-27Q15-28 16-38" />
              </svg>
              <h2 className="ki-chatpage__herot">想从知识库了解什么？</h2>
            </div>
            <div className="ki-chatpage__quick">
              {CHAT_QUICK_PROMPTS.map((p) => (
                <button
                  key={p.text}
                  type="button"
                  className="ki-chatpage__quickbtn"
                  onClick={() => {
                    setDraft(p.text);
                    composerEl?.focus();
                  }}
                >
                  <Icon name={p.icon} />
                  <span>{p.text}</span>
                </button>
              ))}
            </div>
          </div>
        ) : null}
        {/* ── 消息流 ── */}
        <div
          className="ki-chat-panel__body"
          ref={listRef}
          onScroll={(e) => {
            const el = e.currentTarget;
            // Content growth is observed separately; only an actual scroll changes sticky intent.
            const next = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
            stickyBottomRef.current = next;
            setAtBottom(next);
          }}
        >
          <div className="ki-chat-panel__content">
          {!isPage && state.messages.length === 0 && !activeStreamingActive ? (
            <div className="ki-chat-empty">
              <span className="ki-chat-empty__ic" aria-hidden="true">
                <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4"><path d="M8 3.2c-1.2-.9-2.7-1.3-4.6-1.3-.4 0-.7.3-.7.7v8.2c0 .4.3.7.7.7 1.9 0 3.4.4 4.6 1.3 1.2-.9 2.7-1.3 4.6-1.3.4 0 .7-.3.7-.7V2.6c0-.4-.3-.7-.7-.7-1.9 0-3.4.4-4.6 1.3Z" /><path d="M8 3.2v9.6" /></svg>
              </span>
              <p className="ki-chat-empty__t">有什么可以帮你？</p>
              <p className="ki-chat-empty__d">我会先检索当前知识库，再给出带来源的回答。</p>
            </div>
          ) : null}

          {bubbles.map(({ message: m, live, idx }) => (
            <MessageBubble
              key={m.id}
              message={m}
              convId={state.activeConvId ?? ''}
              onPreviewImage={openImagePreview}
              page={isPage}
              live={live}
              // 兜底：meta/done 校正真实 id 引发重挂载时不播入场动画（防"闪一下"）
              instant={state.lastStreamedIds.includes(m.id)}
              // N17：降级标记随消息留存（不进冻结的 ChatMessage，见 chatStore.degradedByMessage）；
              // 生成中直读 streaming.degraded，收尾后同一数据经 degradedByMessage 留存 → 显示无缝
              // ★ 旁挂 map 的键带 convId（REQ-20261202-004）：m{seq} 跨会话重名，不带会让 A 的标记显示在 B
              degraded={live ? st.degraded : state.degradedByMessage[messageSideKey(state.activeConvId, m.id)] ?? null}
              // 检索痕迹留存（2026-09-30 二次修正）：生成中直读 streaming，刚结束走内存态，
              // 刷新/切会话走落盘的 message.progress；渲染在正文原位（interleave），收尾不跳位、不消失
              progress={live ? st.progress : state.progressByMessage[messageSideKey(state.activeConvId, m.id)] ?? chatProgressToSteps(m.progress)}
              // 思考分段（统一渲染路径）：生成中直读 streaming，收尾后走内存留存；
              // 思考不落盘（D7），刷新后历史消息无此数据 → 只剩工具行（口径不变）
              reasoningSegs={live ? st.reasoningSegs : state.reasoningSegsByMessage[messageSideKey(state.activeConvId, m.id)]}
              // R24：编辑重发会原子截断该消息之后的全部消息 → 明示条数
              discardCount={state.messages.length - idx - 1}
              onOpenSource={handleOpenSource}
              onCopy={() => handleCopy(m)}
              copyState={
                copiedId === m.id ? 'copied'
                  : copiedId === 'failed' ? 'failed'
                  : copiedId === 'unsupported' ? 'unsupported'
                  : 'idle'
              }
              onRegenerate={handleRegenerate}
              canRegenerate={!activeStreamingActive && Boolean(state.activeConvId) && m.id === lastAssistantId}
              canEdit={!activeStreamingActive && Boolean(state.activeConvId)}
              editing={editing?.msgId === m.id ? editing.text : null}
              onEditStart={() => {
                setEditing({ msgId: m.id, text: m.content });
                // Q-A：编辑重发**复用原图**——把该消息的图回填到待发区（可逐张删）
                setPendingImages(m.images ?? []);
              }}
              onEditChange={(text) => setEditing((e) => (e ? { ...e, text } : e))}
              onEditSubmit={(text) => handleEditResend(m.id, text)}
              onEditCancel={() => setEditing(null)}
              reasoningExpanded={reasoningExpanded[m.id] ?? {}}
              onToggleReasoning={(segmentKey, next) =>
                setReasoningExpanded((prev) => ({
                  ...prev,
                  [m.id]: { ...prev[m.id], [segmentKey]: next },
                }))
              }
            />
          ))}
          </div>
        </div>

        {/* ── 输入区：分级提示 + composer 卡片 ── */}
        <footer className="ki-chat-panel__foot">
          {atBottom ? null : (
            <button
              type="button"
              className="ki-chat-jump"
              aria-label="回到底部"
              title="回到底部"
              onClick={() => {
                const el = listRef.current;
                if (el) el.scrollTop = el.scrollHeight;
                setAtBottom(true);
              }}
            >
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="M12 5v14m-6-6 6 6 6-6" />
              </svg>
            </button>
          )}

          {/* 本轮生成失败（N4 / S03 §5）：保留已生成内容并给出重试入口，不静默 */}
          {streamError || sendError ? (
            <div className="ki-chat-alert ki-chat-alert--err" role="alert">
              <span className="ki-chat-alert__body">
                <b>{streamError ? '生成中断' : '操作失败'}</b>
                <span>{streamError?.message ?? sendError}</span>
              </span>
              <span className="ki-chat-alert__acts">
                <button
                  type="button"
                  className="ki-chat-btn ki-chat-btn--ghost"
                  onClick={() => {
                    clearStreamError(state.activeConvId);
                    setSendError(null);
                  }}
                >忽略</button>
                {/* 「重试」只对**生成失败**成立：sendError 可能来自重命名/删除/编辑重发，
                    拿它去走 regenerate 做的不是用户以为的那件事 */}
                {streamError && streamError.retryable !== false ? (
                  <button type="button" className="ki-chat-btn" onClick={handleRegenerate} disabled={activeStreamingActive}>
                    重试
                  </button>
                ) : null}
              </span>
            </div>
          ) : null}

          {/* 上下文阈值预警（REQ-20261013-001 R4）：**给出路**（压缩 / 新建会话），
              只报数字不给出口 = 用户看到 90% 也不知道该怎么办 */}
          {showCtxWarn && ctxChars !== null && ctxLimit !== null ? (
            <div className={`ki-chat-alert ki-chat-alert--ctx ki-chat-alert--ctx-${ctxLevel}`} role="status">
              <span className="ki-chat-alert__body">
                <span>{contextWarnText(ctxChars, ctxLimit, ctxLevel)}</span>
                {state.compaction ? (
                  <span className="ki-chat-ctxpop__dim">
                    已压缩 {state.compaction.coveredCount} 条早期消息（{state.compaction.mode === 'summary' ? '摘要式' : '截断式'}）
                  </span>
                ) : null}
              </span>
              <span className="ki-chat-alert__acts">
                <button
                  type="button"
                  className="ki-chat-btn ki-chat-btn--ghost"
                  onClick={() => {
                    const convId = state.activeConvId;
                    if (convId) dismissContextWarn(convId, ctxLevel);
                    setCtxWarnMuted(ctxWarnKey);
                  }}
                >忽略</button>
                <button
                  type="button"
                  className="ki-btn ki-btn--primary ki-btn--small"
                  disabled={!ctxCanCompact || compactBusy}
                  title={ctxCanCompact ? '把早期对话压缩掉，释放上下文' : '消息过少，暂不需要压缩'}
                  onClick={() => {
                    // 与面板内「立即压缩」等价：开面板 + 进入二次确认（跳出确认容易误操作）
                    openCtxPanel();
                    setCompactConfirm(true);
                  }}
                >{compactBusy ? '压缩中…' : '压缩上下文'}</button>
              </span>
            </div>
          ) : null}

          {/* `done.warning` 落地（S03 §5：会话过长 / 检索轮次耗尽 —— 原先前端零消费） */}
          {state.notice ? (
            <div className="ki-chat-alert ki-chat-alert--notice" role="status">
              <span>{state.notice}</span>
              <button
                type="button"
                className="ki-chat-alert__x"
                aria-label="关闭提示"
                onClick={() => store.dispatch({ type: 'notice', text: null })}
              >×</button>
            </div>
          ) : null}

          {/* T12：既阻塞也**给出解除入口** —— 只阻塞不给出口会让面板在 ackRequired 下永久不可用 */}
          {config?.ackRequired ? (
            <div className="ki-chat-alert ki-chat-alert--ack" role="alert">
              <span className="ki-chat-alert__body">
                <b>内容将发送至外部模型服务</b>
                <span>
                  提问内容与检索到的知识库片段都会发往 <code>{config.baseURLHost ?? '外部服务'}</code>，确认后方可发送。
                </span>
              </span>
              <span className="ki-chat-alert__acts">
                <button
                  type="button"
                  className="ki-chat-btn"
                  onClick={handleAck}
                  disabled={ackBusy}
                >{ackBusy ? '确认中…' : '我已知悉'}</button>
              </span>
            </div>
          ) : null}

          <div className="ki-chat-composer">
            {/* 引用区（REQ-20261009-002 需求 B）：入口常驻可见，已加入的以标签呈现、点标签即移除。
                交互范式对齐文档编辑器「添加链接」：先点按钮 → **在当前打开的文档正文里划选** → 自动加入。
                （用户走查修正：不再先弹模态框；仅当没有打开的文档时才回退到选择器弹层） */}
            {/* 轻提示：3s 自动消失（用户走查反馈：原提示不会自动消失，一直挡在输入框上方） */}
            {refToast ? (
              <div className="ki-chat-refbar__toast" role="status">{refToast}</div>
            ) : null}
            {/* 待发送引用区（chips）。入口按钮：dock 同行渲染（原样）；page 在下方工具行渲染（2026-12-30 布局） */}
            <div className="ki-chat-refbar">
              {state.pendingRefs.map((r, i) => (
                <button
                  key={`${r.group}/${r.doc}/${i}`}
                  type="button"
                  className="ki-chat-refbar__chip"
                  onClick={() => handleRemoveRef(i)}
                  // 悬停预览改由卡片承担（2026-11-11 用户要求与「来源」卡同款），
                  // 原生 title 会与卡片叠成两套提示，故移除；可访问名称留在 aria-label。
                  aria-label={`移除引用 ${i + 1}：${r.doc}`}
                >
                  <span className="ki-chat-refbar__no">{i + 1}</span>
                  <span className="ki-chat-refbar__doc">{r.doc}</span>
                  {/* 整篇引用与片段必须一眼可辨：两者可共存于同一文档，只显示文档名会混淆 */}
                  {r.kind === 'doc' ? <span className="ki-chat-refbar__kind">整篇</span> : null}
                  <span className="ki-chat-refbar__x" aria-hidden="true">✕</span>
                  <RefPreview item={r} hint="点击移除该引用" />
                </button>
              ))}
              {isPage ? null : refAddDocNodes}
              {/* 事件引用（REQ-20261217-003）：chip 与文档 chip 同行；点击移除；不用 RefPreview（避免与文档引用的 2 处断言冲突） */}
              {state.pendingEventRefs.map((r, i) => (
                <button
                  key={`${r.scope}/${r.eventId}/${i}`}
                  type="button"
                  className="ki-chat-refbar__chip ki-chat-refbar__chip--event"
                  onClick={() => handleRemoveEventRef(i)}
                  title={`${r.scope} → ${r.shortId ?? ''} ${r.title ?? r.eventId}`}
                  aria-label={`移除事件引用 ${i + 1}：${r.shortId ?? ''} ${r.title ?? r.eventId}`}
                >
                  <span className="ki-chat-refbar__no">{i + 1}</span>
                  <span className="ki-chat-refbar__doc">事件 · {r.shortId ?? r.eventId} {r.title ?? ''}</span>
                  <span className="ki-chat-refbar__x" aria-hidden="true">✕</span>
                </button>
              ))}
              {isPage ? null : refAddEventNodes}
            </div>
            {pendingImages.length > 0 ? (
              <div className="ki-chat-imgbar" aria-label={`待发送 ${pendingImages.length} 张图片`}>
                {pendingImages.map((img) => (
                  <span key={img.id} className="ki-chat-imgbar__item">
                    <img src={conversationImageUrl(state.activeConvId ?? '', img.id)} alt="" />
                    <button
                      type="button"
                      onClick={() => removePendingImage(img.id)}
                      aria-label="移除这张图片"
                      title="移除"
                    >✕</button>
                  </span>
                ))}
                <span className="ki-chat-imgbar__count">{pendingImages.length}/{maxPendingImages} 张</span>
              </div>
            ) : null}
            {/* 高亮镜像层与 textarea 必须同处一个定位容器：镜像层 `absolute` 贴合它的
                client box，排版属性全部从 textarea 现取（见 ComposerMirror 头注释）。
                `data-tokenized` 只在**真有生效 token** 时出现 —— 否则不渲染镜像、不改 textarea 颜色。 */}
            <div className="ki-chat-composer__taWrap" data-tokenized={tokenized ? 'true' : undefined}>
            {/* `composerEl` 必须一并判断：textarea 重挂载（dock 面板重开、切 scope）时
                `bindComposer` 会先收到 null，这一帧 anchor 为空 —— 镜像层拿不到 textarea 的
                排版就会用继承样式画在流内顶部，与文字重影闪一下。 */}
            {tokenized && composerEl ? <ComposerMirror anchor={composerEl} segments={composerSegments} /> : null}
            <textarea
              className="ki-chat-composer__ta"
              ref={bindComposer}
              value={draft}
              maxLength={MAX_SEND_CHARS}
              placeholder={
                isPage
                  // 2026-12-30 布局 demo：空态「输入问题，或添加引用作为上下文…」/ 对话中「继续追问…」
                  ? (blocked && blocked !== '请输入内容'
                    ? blocked
                    : isEmptyChat ? '输入问题，或添加引用作为上下文…' : '继续追问…')
                  : blocked ?? '请输入内容…'
              }
              disabled={Boolean(config && !config.enabled)}
              /* `/` 候选浮层：高亮项由这里指认（候选本身 `tabIndex={-1}`，不进 Tab 序） */
              aria-expanded={slash !== null}
              aria-controls={slash !== null ? `${slashMenuId}-list` : undefined}
              aria-activedescendant={
                slash !== null && slashRows.length > 0
                  ? `${slashMenuId}-${Math.min(slashActive, slashRows.length - 1)}`
                  : undefined
              }
              /* ⚠️ 不标记 data-ki-search-input：否则 AppShell 的 Ctrl+F 会聚焦到这里而非页面搜索框 */
              onChange={(e) => {
                const next = e.target.value;
                setDraft(next);
                // 触发判定必须基于「新文本 + 新光标」，不能用旧的 draft / 旧 selection
                syncSlash(next, e.target.selectionStart ?? next.length);
              }}
              onPaste={(e) => {
                /*
                 * 粘贴截图（REQ-20261123-006）。三条注意：
                 * · 只认 `kind === 'file'` 且 mime 是图片的项 —— 普通文本粘贴必须原样放行；
                 * · 剪贴板**同时含文本与图**时两者都收（不 preventDefault 会丢图，反之会丢文本）；
                 * · 拿不到 items（部分浏览器/受保护剪贴板）时静默放行，不阻断正常输入。
                 */
                const files = [...(e.clipboardData?.items ?? [])]
                  .filter((it) => it.kind === 'file' && it.type.startsWith('image/'))
                  .map((it) => it.getAsFile())
                  .filter((f): f is File => f !== null);
                if (files.length === 0) return;
                if (!e.clipboardData?.getData('text/plain')) e.preventDefault();
                void addImages(files);
              }}
              onKeyDown={(e) => {
                // 输入法组合态一律放行（Enter 用于上屏，不是"选择候选 / 发送"）
                const composing = e.nativeEvent.isComposing || e.keyCode === 229;
                if (slash !== null && !composing) {
                  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
                    e.preventDefault();
                    if (slashRows.length > 0) {
                      setSlashActive((i) => (e.key === 'ArrowDown'
                        ? (i + 1) % slashRows.length
                        : (i - 1 + slashRows.length) % slashRows.length));
                    }
                    return;
                  }
                  if (e.key === 'Escape') {
                    e.preventDefault();
                    setSlash(null);
                    return;
                  }
                  // ★ 必须排除 shiftKey：Shift+Enter 是**换行**，不能被候选吞掉
                  //   （用户想在新的一行继续写，结果被插进一个 skill —— 且是静默的）
                  if ((e.key === 'Enter' || e.key === 'Tab') && !e.shiftKey && slashRows.length > 0) {
                    e.preventDefault();
                    pickSkill(slashRows[Math.min(slashActive, slashRows.length - 1)]!);
                    return;
                  }
                  // 无匹配时 Enter 仍走"发送"，但要先把浮层收掉（否则发完还挂着旧列表）
                  if (e.key === 'Enter' && !e.shiftKey) setSlash(null);
                }
                if (e.key === 'Enter' && !e.shiftKey && !composing) {
                  e.preventDefault();
                  handleSend();
                }
              }}
            />
            </div>
            {slash !== null ? (
              <SkillSlashMenu
                idPrefix={slashMenuId}
                skills={skillList ?? []}
                rows={slashRows}
                loading={skillLoading}
                error={skillError}
                active={slashActive}
                anchor={composerEl}
                query={slash.query}
                onPick={pickSkill}
                onHover={setSlashActive}
                onClose={() => setSlash(null)}
              />
            ) : null}
            <div className="ki-chat-composer__bar">
              {isPage ? (
                /* page（2026-12-30 布局）：输入框下方工具行 = 引用 / 整篇 / 事件 / 图片（demo .tools）。
                   <640px 时四个入口合并为「添加引用」菜单（demo：.tools .attach 隐藏 + 添加引用）。 */
                <div className="ki-chat-refbar ki-chat-refbar--tools" ref={addRefMenuRef}>
                  <span className="ki-chatpage__toolsdesktop">
                    {refAddDocNodes}
                    {refAddEventNodes}
                  </span>
                  <button
                    type="button"
                    className="ki-chatpage__toolsmobile"
                    aria-haspopup="menu"
                    aria-expanded={addRefMenuOpen}
                    onClick={() => setAddRefMenuOpen((v) => !v)}
                  >
                    <Icon name="link" />
                    <span>添加引用</span>
                  </button>
                  {addRefMenuOpen ? (
                    <div
                      className="ki-chatpage__toolsmenu"
                      role="menu"
                      onKeyDown={(e) => { if (e.key === 'Escape') { e.stopPropagation(); setAddRefMenuOpen(false); } }}
                    >
                      {/* disabled 条件与上方桌面按钮逐项一致：菜单项少了守卫会绕过模型不支持读图 / 引用上限 */}
                      <button
                        type="button" role="menuitem"
                        disabled={!(config?.enabled ?? false) || refTotalCount(state.pendingRefs, state.pendingEventRefs) >= CHAT_REF_MAX_COUNT}
                        onClick={() => { setAddRefMenuOpen(false); toggleRefArmed(); }}
                      >引用</button>
                      <button
                        type="button" role="menuitem"
                        disabled={!(config?.enabled ?? false) || docRefBusy || refTotalCount(state.pendingRefs, state.pendingEventRefs) >= CHAT_REF_MAX_COUNT}
                        onClick={() => { setAddRefMenuOpen(false); addWholeDoc(); }}
                      >整篇</button>
                      <button
                        type="button" role="menuitem"
                        disabled={!(config?.enabled ?? false) || refTotalCount(state.pendingRefs, state.pendingEventRefs) >= CHAT_REF_MAX_COUNT || state.pendingEventRefs.length >= CHAT_EVENT_REF_MAX_COUNT}
                        onClick={() => { setAddRefMenuOpen(false); setEventPickerOpen(true); }}
                      >事件</button>
                      <button
                        type="button" role="menuitem"
                        disabled={!(config?.enabled ?? false) || !imageInputEnabled || imageUploading || pendingImages.length >= maxPendingImages}
                        onClick={() => { setAddRefMenuOpen(false); imageInputRef.current?.click(); }}
                      >图片</button>
                    </div>
                  ) : null}
                </div>
              ) : slash !== null ? (
                // 浮层打开期间临时替换底栏提示：此刻 Enter 是"选候选"而不是"发送"
                <span className="ki-chat-composer__hint ki-chat-composer__hint--keys">
                  <kbd>Enter</kbd><span>选择</span><kbd>↑</kbd><kbd>↓</kbd><span>切换</span><kbd>Esc</kbd><span>关闭</span>
                </span>
              ) : hint === 'Enter 发送 · Shift+Enter 换行' ? (
                <span className="ki-chat-composer__hint ki-chat-composer__hint--keys">
                  <kbd>Enter</kbd><span>发送</span><kbd>Shift</kbd><span>+</span><kbd>Enter</kbd><span>换行</span>
                </span>
              ) : (
                <span className="ki-chat-composer__hint">{hint}</span>
              )}
              {/* 上下文用量（REQ-20261013-001）：字符口径、流式期间逐字上涨。
                  形态 = **环形进度**（占用比例一眼可见）+ **悬停**显示用量与明细（点击固定，键盘/触屏可达）；
                  无数据画空环（**不猜**分母，见 lib/contextUsage）。 */}
              <div
                className="ki-chat-ctxwrap"
                onMouseEnter={openCtxPanel}
                onMouseLeave={closeCtxPanelSoon}
              >
                <button
                  type="button"
                  className={`ki-chat-ctxring ki-chat-ctxring--${ctxLevel}`}
                  aria-expanded={ctxPanelOpen}
                  aria-controls={ctxPopId}
                  aria-label={`上下文已用 ${contextUsageLabel(ctxChars, ctxLimit)}（K 字符）`}
                  onClick={() => {
                    cancelCtxClose();
                    setCtxPanelPinned((pinned) => {
                      const next = !pinned;
                      setCtxPanelOpen(next);
                      return next;
                    });
                  }}
                  onFocus={openCtxPanel}
                  onBlur={(e) => {
                    // 键盘 Tab 走开（焦点移出环与面板）也收起，与"点别处收起"同语义
                    const next = e.relatedTarget as Element | null;
                    if (typeof next?.closest === 'function' && next.closest('.ki-chat-ctxwrap, .ki-chat-ctxpop') !== null) return;
                    setCtxPanelPinned(false);
                    setCtxPanelOpen(false);
                  }}
                  onKeyDown={(e) => {
                    if (e.key === 'Escape') { setCtxPanelPinned(false); setCtxPanelOpen(false); }
                  }}
                >
                  <svg viewBox="0 0 20 20" width="18" height="18" aria-hidden="true" focusable="false">
                    <circle className="ki-chat-ctxring__track" cx="10" cy="10" r="8" />
                    <circle
                      className="ki-chat-ctxring__arc"
                      cx="10" cy="10" r="8"
                      strokeDasharray={RING_CIRCUMFERENCE}
                      strokeDashoffset={RING_CIRCUMFERENCE * (1 - ctxRingRatio)}
                      transform="rotate(-90 10 10)"
                      style={ctxLevel === 'unknown' ? { display: 'none' } : undefined}
                    />
                  </svg>
                </button>
              </div>
              {/* 草稿字数：**常显**（用户 2026-10-13 走查拍板：不要"输入后才出现"——位置稳定比少一行更值）
                  ⚠️ 曾一度改为有草稿才显示（避免与用量环并排两个数字），用户否决，勿再改 */}
              <span className={`ki-chat-composer__count${draftChars > MAX_SEND_CHARS * 0.9 ? ' ki-chat-composer__count--over' : ''}`}>
                {draftChars}/{MAX_SEND_CHARS}
              </span>
              {activeStreamingActive ? (
                <button
                  type="button"
                  className="ki-chat-btn ki-chat-btn--stop ki-chat-send ki-chat-send--stop"
                  onClick={handleStop}
                  aria-label="停止生成"
                  title="停止生成"
                >
                  <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"><rect x="4.5" y="4.5" width="7" height="7" rx="1.4" fill="currentColor" /></svg>
                </button>
              ) : (
                <button
                  type="button"
                  className="ki-chat-btn ki-chat-send"
                  onClick={handleSend}
                  disabled={Boolean(blocked)}
                  aria-label="发送"
                  title="发送"
                >
                  <svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M8 13V3M4.2 6.8 8 3l3.8 3.8" /></svg>
                </button>
              )}
              {/* ── 上下文窗口面板（结构对齐参考图：大百分比 + 组成条 + 分布表 + 底部主操作；hover 展开、点击固定）── */}
              {ctxPanelOpen ? (
                <div
                  className="ki-chat-ctxpop"
                  id={ctxPopId}
                  role="dialog"
                  aria-label="上下文窗口"
                  onMouseEnter={cancelCtxClose}
                  onMouseLeave={closeCtxPanelSoon}
                  onKeyDown={(e) => {
                    if (e.key === 'Escape') { setCtxPanelPinned(false); setCtxPanelOpen(false); }
                  }}
                >
                  <div className="ki-chat-ctxpop__head">
                    <svg className="ki-chat-ctxpop__icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" aria-hidden="true">
                      <ellipse cx="8" cy="3.6" rx="5.4" ry="2.1" />
                      <path d="M2.6 3.6v8.8c0 1.2 2.4 2.1 5.4 2.1s5.4-.9 5.4-2.1V3.6" />
                      <path d="M2.6 8c0 1.2 2.4 2.1 5.4 2.1S13.4 9.2 13.4 8" />
                    </svg>
                    <span>上下文窗口</span>
                    <button
                      type="button"
                      className="ki-chat-alert__x"
                      aria-label="关闭"
                      onClick={() => { setCtxPanelPinned(false); setCtxPanelOpen(false); }}
                    >×</button>
                  </div>

                  {/* 大百分比 + 右侧「已用 / 上限」（参考图的 hero 区） */}
                  <div className="ki-chat-ctxpop__hero">
                    <div className={`ki-chat-ctxpop__pct ki-chat-ctxpop__pct--${ctxLevel}`}>
                      {contextPercentLabel(ctxChars, ctxLimit)}
                      <span className="ki-chat-ctxpop__pctnote">
                        {ctxLevel === 'unknown' ? '暂无数据' : '已用'}
                      </span>
                    </div>
                    <div className="ki-chat-ctxpop__amount">
                      <span title={CONTEXT_MEASURE_NOTE}>{formatKUnit(ctxChars)}</span>
                      {ctxLimit === null ? null : (
                        <>
                          <span className="ki-chat-ctxpop__slash"> / </span>
                          <b title={CONTEXT_MEASURE_NOTE}>{formatKUnit(ctxLimit)}</b>
                        </>
                      )}
                    </div>
                  </div>

                  {/* 组成条：各分量按**上限**取宽（余量为底槽）—— 一眼看出「占了多少 + 被什么占的」 */}
                  <div
                    className="ki-chat-ctxpop__bar"
                    role="img"
                    aria-label={`组成：${ctxParts && ctxLimit
                      ? CONTEXT_PART_ROWS.map((r) => `${r.label} ${formatKUnit(ctxParts[r.key])}`).join('，')
                      : '暂无分量数据'}`}
                  >
                    {ctxParts && ctxLimit
                      ? CONTEXT_PART_ROWS.map((row) => {
                        const w = (ctxParts[row.key] / ctxLimit) * 100;
                        return w > 0
                          ? <span key={row.key} className={`ki-chat-ctxpop__seg ki-chat-ctxpop__seg--${row.key}`} style={{ width: `${w}%` }} />
                          : null;
                      })
                      : (ctxChars !== null && ctxLimit
                        ? <span className="ki-chat-ctxpop__seg ki-chat-ctxpop__seg--total" style={{ width: `${ctxRingRatio * 100}%` }} />
                        : null)}
                  </div>

                  {/* 用量分布（字 / 窗口占比） */}
                  {ctxParts && ctxLimit ? (
                    <div className="ki-chat-ctxpop__table">
                      <div className="ki-chat-ctxpop__row ki-chat-ctxpop__row--head">
                        <span>用量分布</span><span>K</span><span>窗口占比</span>
                      </div>
                      {CONTEXT_PART_ROWS.map((row) => (
                        <div className="ki-chat-ctxpop__row" key={row.key} title={row.hint}>
                          <span className="ki-chat-ctxpop__label">
                            <i className={`ki-chat-ctxpop__dot ki-chat-ctxpop__dot--${row.key}`} aria-hidden="true" />
                            {row.label}
                          </span>
                          <span className="ki-chat-ctxpop__num">{formatKUnit(ctxParts[row.key])}</span>
                          <span className="ki-chat-ctxpop__num">{contextPercentLabel(ctxParts[row.key], ctxLimit)}</span>
                        </div>
                      ))}
                    </div>
                  ) : null}
                  {ctxParts && ctxParts.refs > 0 ? (
                    <div className="ki-chat-ctxpop__dim">其中引用片段 {formatKUnit(ctxParts.refs)}（已含在「提问」内）</div>
                  ) : null}
                  {!ctxParts ? (
                    <div className="ki-chat-ctxpop__dim">
                      {ctxLevel === 'unknown' ? '还没有可统计的用量：问一句后即出现。' : '本次只有总量（无分量数据）：下次提问后更新。'}
                    </div>
                  ) : null}

                  {/* 底部：口径说明 + 主操作（参考图的 footer） */}
                  <div className="ki-chat-ctxpop__foot">
                    <div className="ki-chat-ctxpop__note" title={CONTEXT_MEASURE_NOTE}>
                      {state.compaction
                        ? `已压缩 ${state.compaction.coveredCount} 条早期对话（${state.compaction.mode === 'summary' ? '摘要式' : '截断式'}）`
                        : '可压缩早期对话释放空间'}
                    </div>
                    {state.compaction ? (
                      <button
                        type="button"
                        className="ki-btn ki-btn--secondary ki-btn--small"
                        disabled={compactBusy}
                        title="从压缩前的备份恢复被移出的消息"
                        onClick={() => void handleUndoCompact()}
                      >{compactBusy ? '处理中…' : '撤销压缩'}</button>
                    ) : compactConfirm ? (
                      <>
                        <button
                          type="button"
                          className="ki-btn ki-btn--secondary ki-btn--small"
                          disabled={compactBusy}
                          onClick={() => setCompactConfirm(false)}
                        >取消</button>
                        <button
                          type="button"
                          className="ki-btn ki-btn--primary ki-btn--small"
                          disabled={compactBusy}
                          title="原对话会先备份，可撤销"
                          onClick={() => void handleCompact('auto')}
                        >{compactBusy ? '压缩中…' : '确认压缩'}</button>
                      </>
                    ) : (
                      <button
                        type="button"
                        className="ki-btn ki-btn--primary ki-btn--small"
                        disabled={!ctxCanCompact}
                        title={ctxCanCompact ? '把早期对话压缩掉，释放上下文（原对话会先备份，可撤销）' : '消息过少，暂不需要压缩'}
                        onClick={() => setCompactConfirm(true)}
                      >立即压缩</button>
                    )}
                  </div>
                  {compactConfirm ? (
                    <div className="ki-chat-ctxpop__warn">
                      将把最早的 {Math.max(0, state.messages.length - 4)} 条消息
                      {config?.enabled ? '压成摘要' : '直接移出（未配置模型）'}，原对话会先备份、可撤销。
                    </div>
                  ) : null}

                  {compactMsg ? (
                    <div className={`ki-chat-ctxpop__msg ki-chat-ctxpop__msg--${compactMsg.kind}`} role="status">
                      <span>{compactMsg.text}</span>
                      {/* 摘要失败（上游报错 / 摘要为空）时给出**替代出路**：不生成摘要、直接移出早期对话。
                          没有这条出路时用户只能反复重试同一个注定失败的动作（fail-loud 必须配给出路） */}
                      {compactMsg.kind === 'err' && !state.compaction ? (
                        <button
                          type="button"
                          className="ki-btn ki-btn--secondary ki-btn--small"
                          disabled={compactBusy || !ctxCanCompact}
                          title="不生成摘要，直接把早期对话移出（原对话仍会先备份，可撤销）"
                          onClick={() => void handleCompact('truncate')}
                        >改用截断式压缩</button>
                      ) : null}
                    </div>
                  ) : null}
                </div>
              ) : null}
            </div>


          </div>

          {/* 输入区下方提示行 + 快捷问题（2026-12-30 布局，page 专用） */}
          {isPage ? (
            <div className="ki-chatpage__hintrow">
              <span className="ki-chatpage__hintscope">
                <Icon name="database" />
                <span>检索 {scopeLabel(scope)}，回答附来源</span>
              </span>
              <span className="ki-chatpage__hintkeys">
                {hint === 'Enter 发送 · Shift+Enter 换行' ? 'Enter 发送　Shift + Enter 换行' : hint}
              </span>
            </div>
          ) : null}
      </footer>
        </>
        )}
    </>
  );

  /* ── page 左栏：常驻会话列表（inline 变体；搜索/重命名/归档/删除二次确认全部复用浮层版能力） ── */
  const sideList = (
    <ConversationList
      variant="inline"
      open
      items={allConvs}
      /* 打开 agent 详情时人工会话不再高亮，避免"两处同时选中" */
      activeId={agentAskId ? null : state.activeConvId}
      streamingIds={streamingIdSet}
      loading={convLoading}
      error={convError}
      onClose={() => undefined}
      onSelect={(id) => {
        setAgentAskId(null);
        setAgentAsk(null);
        // ★ 必须显式回写 URL：store→URL 的 effect 在 ask 路由下被 `urlAskId` 守卫跳过，
        //   否则点人工会话后地址栏仍停在 `/chat/ask/…`，刷新会回到那条只读详情
        navigate(`/chat/${id}`, { replace: true });
        handleSelectConversation(id);
        setSideOpen(false);
      }}
      onCreate={() => { handleCreateConversation(); setSideOpen(false); }}
      onRefresh={() => void refreshConversations()}
      onRename={handleRename}
      onArchive={handleArchive}
      onDelete={handleDelete}
      /* 2026-12-30 布局：顶部「新建会话」右侧的折叠入口 + 底部「已归档」切换按需拉归档列表 */
      onCollapse={() => {
        if (isWideSide) handleSideToggle();
        else setSideOpen(false);
      }}
      collapseLabel={isWideSide ? sideToggleLabel : '收起会话列表'}
      onShowArchived={() => loadArchived()}
      /* ── agent 问答来源分组（REQ-20261116-003）：挂在列表体末尾，
            与人工会话共用顶部搜索框（同一个 keyword）与同一个滚动容器 ── */
      hasExtra={agentGroups.length > 0}
      onKeywordChange={setSideKeyword}
      bodyExtra={(
        <AgentAskGroups
          groups={agentGroups}
          keyword={sideKeyword}
          activeId={agentAskId}
          loading={agentLoading}
          error={agentError}
          onRetry={() => void refreshAgentAsks()}
          onShowMore={(groupId, cursor) => void loadMoreAgentGroup(groupId, cursor)}
          onSelect={(id) => {
            setAgentAskId(id);
            setSideOpen(false);
            // replace：详情切换是"状态定位"而非页面跳转，与主会话深链同一口径
            navigate(`/chat/ask/${id}`, { replace: true });
          }}
        />
      )}
    />
  );

  return (
    <>
      {isPage ? (
        <aside
          className="ki-chat-panel ki-chat-panel--page"
          aria-label="AI 对话页面"
          data-width={contentWidth}
          data-side-collapsed={sideCollapsed ? 'true' : 'false'}
          data-empty={isEmptyChat ? 'true' : 'false'}
        >
          <div className="ki-chatpage__side ki-card" data-open={sideOpen ? 'true' : 'false'}>
            {/* 保持列表挂载，折叠后再展开时保留搜索与分组状态。 */}
            {sideList}
            {isWideSide && sideCollapsed ? (
              <div className="ki-chatpage__rail">
                {convBtnNode}
                <button type="button" className="ki-icon-button" onClick={handleCreateConversation} aria-label="新建会话" title="新建会话">
                  <Icon name="plus" />
                </button>
                <span className="ki-tree-collapsed__label">会话目录</span>
              </div>
            ) : null}
          </div>
          <div
            className="ki-chatpage__mask"
            data-open={sideOpen ? 'true' : 'false'}
            onClick={() => setSideOpen(false)}
            aria-hidden="true"
          />
          <section className="ki-chatpage__main ki-card">
            {mainColumn}
          </section>
        </aside>
      ) : (
        <aside
          ref={panelRef}
          className={`ki-chat-panel${narrow ? ' ki-chat-panel--overlay' : ''}`}
          aria-label="AI 对话面板"
          data-narrow={narrow ? 'true' : 'false'}
          data-resizing={resizing ? 'true' : 'false'}
        >
          {/**
            * 拖拽手柄（2026-10-13）：面板左边缘的 6px 命中区。
            * · 只在常驻态渲染 —— 窄屏浮层是覆盖式、宽度不参与布局，拖拽语义不同；
            * · `role=separator` + 左右方向键 = 键盘可达；双击复位默认宽度；
            * · pointer capture 在 handleResizePointerDown 里，移出面板仍可继续拖动。
            */}
          {!narrow && (
            <div
              className="ki-chat-panel__resize"
              role="separator"
              aria-orientation="vertical"
              aria-label="拖动调整 AI 对话面板宽度（双击复位，方向键微调）"
              aria-valuenow={panelDisplayWidth}
              aria-valuemin={CHAT_PANEL_MIN_WIDTH}
              aria-valuemax={chatPanelWidthUpperBound(viewportW)}
              tabIndex={0}
              onPointerDown={handleResizePointerDown}
              onPointerMove={handleResizePointerMove}
              onPointerUp={endResize}
              onPointerCancel={endResize}
              onDoubleClick={resetPanelWidth}
              onKeyDown={handleResizeKeyDown}
            />
          )}
          {dockHeader}
          {mainColumn}
        </aside>
      )}

      {/* 引用选择器（需求 B）：**复用「添加链接」的文档选择模态（ReaderLinkComposer mode="ref"）**
          ——用户拍板不另起炉灶；portal 到 body，双栏选择器放不进 380px 面板。
          initialDoc 取当前正在读的原文，用户不必再从树里找一遍 */}
      {eventPickerOpen ? createPortal(
        <EventPickerModal
          scope={scope}
          currentRefs={state.pendingRefs}
          currentEventRefs={state.pendingEventRefs}
          onAdd={handleAddEventRefs}
          onClose={() => setEventPickerOpen(false)}
        />,
        document.body,
      ) : null}

      {refPickerOpen ? (
        <ReaderLinkComposer
          mode="ref"
          scope={scope}
          currentRefs={state.pendingRefs}
          initialDoc={viewing ? { group: viewing.group, doc: viewing.module } : undefined}
          onAddRef={handleAddRef}
          onClose={() => setRefPickerOpen(false)}
        />
      ) : null}

      {/* 来源引用点击 → 打开原文并高亮（复用既有 ModuleDrawer） */}
      {viewing ? (
        <ModuleDrawer
          // key 含 query/member：不同引用片段或不同成员库的同名文档都要重新挂载
          key={`${scope}:${viewing.member ?? ''}:${viewing.group}:${viewing.module}:${viewing.query}`}
          scope={scope}
          /* 聊天 scope 在视图模式下是视图名：正文图片 `/api/asset` 只认 `dataDir/<库名>`，
             落到视图名会让整篇图 404。来源引用带 `scope` 时按真实库取；
             老会话没有该字段 → undefined，ModuleDrawer 内部回落到 `scope`。 */
          member={viewing.member}
          module={viewing.module}
          group={viewing.group}
          highlightQuery={viewing.query}
          fullscreenActions={<ChatToggleButton />}
          onClose={() => setViewing(null)}
          fetcher={kiGetModuleInfo}
        />
      ) : null}

      {/* 用户消息图片页内放大预览（REQ-20261215-001）：portal 到 body，层级高于现有全部模态 */}
      {previewImage ? (
        <ImageLightbox key={previewImage.url} url={previewImage.url} onClose={closeImagePreview} />
      ) : null}
    </>
  );
}

/**
 * 图片放大预览层（REQ-20261215-001）：全屏遮罩 + 等比适配视口的放大图。
 *
 * - **portal 到 body**：消息流在 `.ki-chat-panel__body`（overflow-y:auto）里，就地渲染的
 *   `position:fixed` 仍可能被祖先层叠上下文/裁剪影响；挂 body 是既有模态的通行做法。
 * - **点遮罩空白关闭、点图片本身不关闭**：判 `e.target === e.currentTarget`；
 *   点图不关闭是用户确认的基线，避免查看细节时轻点误关。
 * - 打开后焦点进入遮罩；Esc 由 ChatPanel 的捕获监听统一关闭（避免同一次 Esc 触发其它返回）。
 * - 加载失败给可读提示（而非空遮罩卡死），提示不拦截点击 → 仍可点空白 / Esc 关闭。
 */
function ImageLightbox({ url, onClose }: { url: string; onClose: () => void }): JSX.Element {
  const rootRef = useRef<HTMLDivElement | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    rootRef.current?.focus();
  }, []);
  return createPortal(
    <div
      ref={rootRef}
      className="ki-image-lightbox"
      role="dialog"
      aria-modal="true"
      aria-label="图片预览"
      tabIndex={-1}
      onClick={(e) => {
        e.stopPropagation();
        if (e.target === e.currentTarget) onClose();
      }}
      onKeyDown={(e) => {
        // 放大层只有遮罩本体可聚焦（无额外按钮）：截住 Tab，避免焦点跑到遮罩后方的对话控件
        if (e.key !== 'Tab') return;
        e.preventDefault();
        rootRef.current?.focus();
      }}
    >
      {failed ? (
        <p className="ki-image-lightbox__error">图片加载失败，点击空白处关闭</p>
      ) : (
        <img
          className="ki-image-lightbox__img"
          src={url}
          alt=""
          draggable={false}
          onError={() => setFailed(true)}
        />
      )}
    </div>,
    document.body,
  );
}

/** 单条已落盘消息（user / assistant 分支 + 消息级操作条） */
function MessageBubble({
  message,
  convId,
  page = false,
  live,
  degraded,
  progress,
  reasoningSegs,
  discardCount,
  reasoningExpanded,
  onToggleReasoning,
  onOpenSource,
  onCopy,
  copyState,
  onRegenerate,
  canRegenerate,
  canEdit,
  editing,
  onEditStart,
  onEditChange,
  onEditSubmit,
  onEditCancel,
  onPreviewImage,
  instant,
}: {
  message: ChatMessage;
  /** 所属会话 id：用户图片的字节地址要它（`/conversations/:id/images/:imgId`） */
  convId: string;
  /** 独立对话页（page 变体，2026-12-30 布局）：角色显示「AI 助手」+ 书页徽标（dock 保持原样） */
  page?: boolean;
  /** 生成中的虚拟消息（store.streaming 直读）：与完成态共用本组件，收尾仅换数据源 */
  live?: boolean;
  /** N17：本条的降级标记（来自 store.degradedByMessage；生成结束后仍保留，回看历史可见） */
  degraded?: DegradedMark | null;
  /** 本条的检索过程（原位渲染在正文流中；生成结束后不消失，与流式期间同一位置） */
  progress?: ProgressStep[];
  /** 本条的思考分段（live 直读 streaming；收尾后走 reasoningSegsByMessage 内存留存） */
  reasoningSegs?: ReasoningSegment[];
  /** R24：编辑重发将截断其后的消息条数（0 表示无截断） */
  discardCount: number;
  reasoningExpanded: Record<string, boolean>;
  onToggleReasoning: (segmentKey: string, next: boolean) => void;
  onOpenSource: (ref: SourceRef) => void;
  onCopy: () => void;
  /** 复制反馈态（非安全上下文下 clipboard 不可用，也要给出原因，不能点了没反应） */
  copyState: 'idle' | 'copied' | 'failed' | 'unsupported';
  onRegenerate: () => void;
  /** 仅最后一条 assistant 为 true（API-11 只重跑最新一轮，见 lastAssistantId） */
  canRegenerate: boolean;
  /** 编辑重发（API-12 按 msgId 定位，任意一条 user 都可编辑，只要不在生成中） */
  canEdit: boolean;
  /** 非 null 表示该 user 消息正处于编辑态，值即草稿 */
  editing: string | null;
  onEditStart: () => void;
  onEditChange: (text: string) => void;
  onEditSubmit: (text: string) => void;
  onEditCancel: () => void;
  /** 页内放大预览（REQ-20261215-001）：传图片地址 + 触发元素（关闭后还原焦点） */
  onPreviewImage: (url: string, trigger: HTMLElement) => void;
  /** 刚从流式收尾重挂载的消息：跳过入场动画（防"完成后闪一下"，见 chatStore.lastStreamedId） */
  instant?: boolean;
}): JSX.Element {
  const isUser = message.role === 'user';
  return (
    <div className={`ki-chat-msg ki-chat-msg--${message.role}${live ? ' ki-chat-msg--streaming' : ''}${instant ? ' ki-chat-msg--instant' : ''}`}>
      {/* 元信息行：角色 / 时间 / 状态徽标（原先只有气泡，看不出谁说的、什么时候、是否完整） */}
      <div className="ki-chat-msg__meta">
        {!isUser ? <span className={`ki-chat-avatar${page ? ' ki-chat-avatar--page' : ''}`} aria-hidden="true">{page ? <Icon name="book" /> : 'k'}</span> : null}
        {!isUser ? <span className="ki-chat-msg__role">{page ? 'AI 助手' : 'kisearch'}</span> : null}
        {/* startedAt 未注入（如纯 reducer 场景）时兜底"刚刚"；落盘消息恒为真实时间 */}
        <span className="ki-chat-msg__at">{formatMsgTime(message.at) || '刚刚'}</span>
        {message.id.startsWith('local-assistant-') ? <span className="ki-chat-msg__badge ki-chat-msg__badge--abort">未保存的部分回答</span> : null}
        {isUser && message.id.startsWith('local-user-') && canEdit ? <span className="ki-chat-msg__badge ki-chat-msg__badge--abort">保存状态待确认</span> : null}
        {message.aborted ? <span className="ki-chat-msg__badge ki-chat-msg__badge--abort">已中止</span> : null}
        {!isUser && degraded ? (
          <span className="ki-chat-msg__badge ki-chat-msg__badge--degrade">{degraded.label}</span>
        ) : null}
      </div>

      {/* N17：降级标记必须可见，不得静默 */}
      {!isUser && degraded ? (
        <div className="ki-chat-msg__degraded" role="status">{degraded.label}</div>
      ) : null}

      {isUser && editing !== null ? (
        <div className="ki-chat-edit">
          <textarea
            className="ki-chat-edit__ta"
            value={editing}
            rows={3}
            autoFocus
            onChange={(e) => onEditChange(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Escape') onEditCancel();
              if (e.key === 'Enter' && !e.nativeEvent.isComposing && e.keyCode !== 229 && (e.metaKey || e.ctrlKey)) onEditSubmit(e.currentTarget.value);
            }}
          />
          {/* R24 验收：截断前明示"将丢弃其后 N 条"，不做静默截断 */}
          <p className="ki-chat-edit__warn">
            {discardCount > 0 ? `重发将丢弃其后 ${discardCount} 条消息` : '重发后该回答会被替换'}
          </p>
          <div className="ki-chat-edit__acts">
            <button type="button" className="ki-chat-btn ki-chat-btn--ghost" onClick={onEditCancel}>取消</button>
            <button
              type="button"
              className="ki-chat-btn"
              disabled={!editing.trim()}
              onClick={() => onEditSubmit(editing)}
            >保存并重发</button>
          </div>
        </div>
      ) : isUser ? (
        <div className="ki-chat-msg__body">
          {/* 本轮上传的图片（REQ-20261123-006）：点击在本页放大预览（REQ-20261215-001），不再新开标签页；刷新 / 切回会话后仍在 */}
          {message.images && message.images.length > 0 ? (
            <div className="ki-chat-msg__imgs">
              {message.images.map((img) => (
                <button
                  key={img.id}
                  type="button"
                  aria-label="放大查看图片"
                  title="点击放大查看"
                  onClick={(e) => onPreviewImage(conversationImageUrl(convId, img.id), e.currentTarget)}
                >
                  <img src={conversationImageUrl(convId, img.id)} alt="" loading="lazy" />
                </button>
              ))}
            </div>
          ) : null}
          {/* 用户输入是纯文本：不渲染 Markdown（避免把用户输入的 markdown 当富文本执行） */}
          <p className="ki-chat-msg__text">{message.content}</p>
          {/* 本轮提问引用的文档片段（REQ-20261009-002 R11）：刷新 / 切回会话后仍可见 */}
          {message.refs && message.refs.length > 0 ? (
            <ul className="ki-chat-refs" aria-label={`本轮引用了 ${message.refs.length} 段内容`}>
              {message.refs.map((r, i) => (
                // `tabIndex=0`：这一段原文片段只存在于悬停浮层里，不给焦点位的话键盘 / 读屏用户
                // 拿不到 —— 与「来源」chip（button，可 focus）保持同一可达性，故可聚焦。
                <li key={`${r.group}/${r.doc}/${i}`} className="ki-chat-refs__item" tabIndex={0}>
                  <span className="ki-chat-refs__no">{i + 1}</span>
                  <span className="ki-chat-refs__doc">{r.doc}</span>
                  {r.kind === 'doc' ? <span className="ki-chat-refs__kind">整篇</span> : null}
                  {groupPathSegment(r.group) ? (
                    <span className="ki-chat-refs__group">{groupPathSegment(r.group)}</span>
                  ) : null}
                  {/* 已发送的引用是只读回显：卡片不带底部动作提示（没有可点的动作） */}
                  <RefPreview item={r} />
                </li>
              ))}
            </ul>
          ) : null}
          {/* 本轮提问引用的事件（REQ-20261217-003）：只读回显；与文档引用并排展示 */}
          {message.eventRefs && message.eventRefs.length > 0 ? (
            <ul className="ki-chat-refs" aria-label={`本轮引用了 ${message.eventRefs.length} 个事件`}>
              {message.eventRefs.map((r, i) => (
                <li key={`${r.scope}/${r.eventId}/${i}`} className="ki-chat-refs__item" tabIndex={0}>
                  <span className="ki-chat-refs__no">{i + 1}</span>
                  <span className="ki-chat-refs__doc">事件 · {r.shortId ?? r.eventId} {r.title ?? ''}</span>
                  <span className="ki-chat-refs__group">{r.scope}</span>
                </li>
              ))}
            </ul>
          ) : null}
        </div>
      ) : (
        /* 统一渲染路径（2026-09-30 四次修正，用户裁决："完成后什么都不要变"）：
           生成中与完成态走同一个 AnswerFlow——正文段、思考块、检索行按 afterChars
           锚点交错；收尾仅数据源从 streaming 换为留存（内容逐字相同），DOM 原地复用 */
        <AnswerFlow
          content={message.content}
          steps={progress ?? []}
          segs={reasoningSegs ?? []}
          live={Boolean(live)}
          reasoningExpanded={reasoningExpanded}
          onToggleReasoning={onToggleReasoning}
        />
      )}

      {/* 来源引用（R20）：空数组时 SourcesList 自身渲染 null */}
      {!isUser ? <SourcesList sources={message.sources ?? []} onOpen={onOpenSource} /> : null}

      {/* 消息级操作条：最后一条常驻可见，其余 hover / 键盘聚焦时出现；
          生成中的回答不出现（2026-09-30 用户裁决），收尾后随完成态一并显示 */}
      {live && !isUser ? null : (
      <div className="ki-chat-msg__acts">
        <button type="button" className="ki-chat-act" onClick={onCopy}>
          {copyState === 'copied' ? '已复制'
            : copyState === 'failed' ? '复制失败'
            : copyState === 'unsupported' ? '需 HTTPS 或 localhost'
            : '复制'}
        </button>
        {isUser ? (
          <button
            type="button"
            className="ki-chat-act"
            // 乐观 user 消息的临时 id（local-user-*）服务端不存在，
            // 直接发起 API-12 必然 404；meta 确认真实 id 或重取历史后才可编辑。
            disabled={!canEdit || message.id.startsWith('local-user-')}
            title={
              message.id.startsWith('local-user-') ? (canEdit ? '保存状态待确认，请重新打开会话' : '提问确认后可编辑重发')
                : !canEdit ? '生成中不可编辑'
                : '编辑后重发（会丢弃其后消息）'
            }
            onClick={onEditStart}
          >编辑重发</button>
        ) : canRegenerate ? (
          <button
            type="button"
            className="ki-chat-act"
            title="对上一个提问重新作答（不新增提问）"
            onClick={onRegenerate}
          >重新生成</button>
        ) : null}
      </div>
      )}
    </div>
  );
}

/** `at`（ISO 8601）→ 消息时间戳；跨年补年份 */
/**
 * 最后一条带上下文用量的 assistant 消息（REQ-20261013-001）。
 *
 * 旧会话（改动前落盘）没有 `contextChars` → 返回 null ⇒ UI 走"无数据"分支
 * （显示 `—` 而不是 0：0 会被读成"没有用量"）。
 */
function lastContextMessage(messages: readonly ChatMessage[]): ChatMessage | null {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const m = messages[i]!;
    if (m.role === 'assistant' && typeof m.contextChars === 'number') return m;
  }
  return null;
}

function formatMsgTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const now = new Date();
  const hm = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  if (d.toDateString() === now.toDateString()) return hm;
  const md = `${d.getMonth() + 1}-${d.getDate()}`;
  return d.getFullYear() === now.getFullYear() ? md : `${d.getFullYear()}-${md}`;
}

/**
 * `ProgressStep` → 时间线节点。
 *
 * 三分支联合不能直接取 `.label` —— 只有 tool 分支带 label，另两支按 kind 给固定文案；
 * tool 的 `start` 阶段算「进行中」，`end` 与其余分支按已完成/进行中呈现。
 */
/** 落盘的步骤摘要 → 时间线步骤（刷新 / 切会话后仍能在原位回看检索过程） */
function chatProgressToSteps(steps: readonly ChatProgressStep[] | undefined): ProgressStep[] | undefined {
  if (!steps || steps.length === 0) return undefined;
  // 复用 useChatStream 的同一套文案函数 → "生成中看到的"与"刷新后回看的"措辞一致；
  // 摘要字段（name/mode/query/args/hits/durationMs/error）一并透传，供时间线行与卡片渲染。
  // ★ query/args 自 2026-11-11 起随 progress 落盘 → 入参在刷新/切会话后不再消失。
  return steps.map((s) => {
    // skill 加载步骤（2026-10-13）：单事件、无 start/end 配对，走 skillStep 的同一套文案
    if (s.kind === 'skill') {
      return {
        ...skillStep({
          type: 'skill',
          id: s.skillId ?? '',
          name: s.name ?? '',
          description: s.skillDescription ?? '',
          chars: s.chars ?? 0,
          ...(s.alreadyLoaded === true ? { alreadyLoaded: true as const } : {}),
          ...(s.error !== undefined ? { error: s.error } : {}),
        }),
        afterChars: s.afterChars,
      };
    }
    return s.phase === 'end'
      ? { ...toolEndStep(s.hits ?? 0, s.error, { name: s.name, mode: s.mode, durationMs: s.durationMs, response: s.response }), afterChars: s.afterChars }
      : { ...toolStartStep(s.mode, s.name, s.query, s.args), afterChars: s.afterChars };
  });
}

/**
 * assistant 回答主体 —— **生成中与完成态的唯一渲染路径**（统一渲染路径重构）。
 *
 * 正文段、思考块、检索痕迹按 afterChars 锚点交错（用户裁决：在哪句话之后发生，
 * 就显示在哪句话下面）。live（生成中）与完成态**结构完全一致**，仅两处语义差：
 * · aria 标记（role=status 播报只属于进行中的反馈）
 * · 无任何内容时的占位行（N10 不得出现无反馈空白，只在 live 出现）
 * 收尾时数据源从 streaming 换为内存留存（内容逐字相同）→ DOM 原地复用，零增减。
 */
function AnswerFlow({
  content,
  steps,
  segs,
  live,
  reasoningExpanded,
  onToggleReasoning,
}: {
  content: string;
  steps: ProgressStep[];
  segs: ReasoningSegment[];
  live: boolean;
  reasoningExpanded: Record<string, boolean>;
  onToggleReasoning: (segmentKey: string, next: boolean) => void;
}): JSX.Element {
  const previousBlocks = useRef<MarkdownBlock[]>([]);
  const blocks = useMemo(() => {
    const next = renderMarkdownBlocks(content, previousBlocks.current);
    previousBlocks.current = next;
    return next;
  }, [content]);
  const items = mergeInterleaveItems(buildTimeline(steps), segs);
  if (live && !content && items.length === 0) return (
    <div className="ki-chat-tl" role="status" aria-live="polite">
      <div className="ki-chat-tl__node ki-chat-tl__node--run"><span className="ki-chat-tl__label">正在连接模型…</span></div>
    </div>
  );
  const liveAttrs: { role?: 'status'; 'aria-live'?: 'polite' } =
    live ? { role: 'status', 'aria-live': 'polite' } : {};
  return (
    <>
      {layoutAnswerFlow(blocks, items).map((seg) => (
        seg.kind === 'markdown'
          ? (
            <div key={seg.block.key} className="ki-chat-msg__body">
              <MarkdownPreview text={seg.block.raw} renderedHtml={seg.block.html} deferMermaid={live && !seg.block.complete} />
            </div>
          )
          : (
            <Fragment key={seg.key}>
              {seg.items.map((it) => (
                it.kind === 'reason'
                  ? (
                    <ReasoningBlock
                      key={it.key}
                      text={it.text}
                      streaming={!it.closed}
                      open={Boolean(reasoningExpanded[it.key])}
                      onToggle={(next) => onToggleReasoning(it.key, next)}
                    />
                  )
                  : (
                    <div key={it.key} className="ki-chat-tl" {...liveAttrs}>
                      {it.kind === 'tool'
                        ? <ToolRow n={it} />
                        : it.kind === 'skill'
                          ? <SkillRow n={it} />
                          : (
                            <div className={`ki-chat-tl__node ki-chat-tl__node--${it.kind}${it.running ? ' ki-chat-tl__node--run' : ''}`}>
                              <span className="ki-chat-tl__label">{it.label}</span>
                            </div>
                          )}
                    </div>
                  )
              ))}
            </Fragment>
          )
      ))}
    </>
  );
}

/**
 * 时间线工具行（demo D9）：动作名 + 工具胶囊 + 状态 + 展开卡；无摘要字段时退化为纯文本行。
 *
 * ★ 检索类判定 = `mode !== undefined`（只有 `ki_search` 的 describe 给 mode）。
 *   「N 命中」是检索独有的语义：其余工具的 `hits` 恒为 0（tool-loop 只给 producesSources 赋值），
 *   照搬显示等于在每一行都印一个假的「0 命中」（2026-11-11 用户指出）。
 */
/** 源码只读工具的动作名（REQ-20261127-001）；其余工具保持「检索知识库」 */
const CODE_TOOL_ACTIONS: Record<string, string> = {
  fs_read: '读取文件',
  fs_grep: '检索源码',
  fs_find: '查找文件',
  fs_ls: '浏览目录',
};

function ToolRow({ n }: { n: TimelineNode }): JSX.Element {
  const [open, setOpen] = useState(false);
  const isSearch = n.mode !== undefined;
  const hasDetail = Boolean(n.name || n.mode || n.query || n.args || n.hits !== undefined || n.error || n.response);
  if (!hasDetail) {
    // 退化行（无摘要字段的旧数据）：不带 --tool 类 —— 否则 D9 的 cursor:pointer + hover
    // 会暗示可点击，而它其实没有展开内容
    return (
      <div className={`ki-chat-tl__node${n.running ? ' ki-chat-tl__node--run' : ''}`}>
        <span className="ki-chat-tl__label">{n.label}</span>
      </div>
    );
  }
  const modePrefix = n.mode !== undefined ? `${n.mode} · ` : '';
  const stat = n.error
    ? '失败'
    : n.running
      ? (isSearch ? `${modePrefix}检索中…` : '调用中…')
      : isSearch && n.hits !== undefined
        ? `${modePrefix}${n.hits} 命中${n.durationMs !== undefined ? ` · ${n.durationMs}ms` : ''}`
        // 非检索工具只留耗时：它是唯一有信息量的读数（`ki_edit_relation` 偶尔几十秒，
        // 用户需要看见），而「0 命中」是恒定值、纯噪音
        : n.durationMs !== undefined
          ? `${n.durationMs}ms`
          : n.label;
  const toggle = (): void => setOpen((v) => !v);
  return (
    <>
      <div
        className={`ki-chat-tl__node ki-chat-tl__node--tool${n.running ? ' ki-chat-tl__node--run' : ''}${n.error ? ' ki-chat-tl__node--tool-fail' : ''}`}
        role="button"
        tabIndex={0}
        aria-expanded={open}
        title={open ? '收起调用详情' : '展开调用详情'}
        onClick={toggle}
        onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggle(); } }}
      >
        <span className="ki-chat-tl__label ki-chat-tl__act">
          {n.name && CODE_TOOL_ACTIONS[n.name] ? CODE_TOOL_ACTIONS[n.name] : '检索知识库'}
        </span>
        {n.name ? <span className="ki-chat-tl__tool">{n.name}</span> : null}
        <span className="ki-chat-tl__stat">{stat}</span>
        <svg className="ki-chat-tl__chev" viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden="true">
          <path d="M6.5 4 10.5 8 6.5 12" />
        </svg>
      </div>
      {open ? <ToolCard n={n} /> : null}
    </>
  );
}

/**
 * 时间线 skill 行（2026-10-13）。
 *
 * 用户口径：「像 mcp 调用那样显示，**样式不一样**」—— 结构同构（动作名 + 名称胶囊 + 状态 + 展开卡），
 * 但类名前缀与配色独立（`--skill` 用紫色系，工具行是绿/警示），措辞也不同（"加载 skill" ≠ "检索知识库"）。
 * · 无详情字段的退化行不带 `--skill`：不暗示可点击（同 ToolRow 的既有约定）
 */
function SkillRow({ n }: { n: TimelineNode }): JSX.Element {
  const [open, setOpen] = useState(false);
  const hasDetail = Boolean(n.skillDescription || n.chars !== undefined || n.error || n.skillId);
  if (!hasDetail) {
    return (
      <div className="ki-chat-tl__node">
        <span className="ki-chat-tl__label">{n.label}</span>
      </div>
    );
  }
  const stat = n.error
    ? '失败'
    : n.alreadyLoaded === true
      ? '已在会话中'
      : n.chars !== undefined
        ? `${n.chars} 字`
        : '';
  const toggle = (): void => setOpen((v) => !v);
  return (
    <>
      <div
        className={`ki-chat-tl__node ki-chat-tl__node--skill${n.error ? ' ki-chat-tl__node--skill-fail' : ''}`}
        role="button"
        tabIndex={0}
        aria-expanded={open}
        title={open ? '收起 skill 详情' : '展开 skill 详情'}
        onClick={toggle}
        onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggle(); } }}
      >
        <span className="ki-chat-tl__label ki-chat-tl__act">加载 skill</span>
        {n.name ? <span className="ki-chat-tl__skill">{n.name}</span> : null}
        <span className="ki-chat-tl__stat">{stat}</span>
        <svg className="ki-chat-tl__chev" viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden="true">
          <path d="M6.5 4 10.5 8 6.5 12" />
        </svg>
      </div>
      {open ? <SkillCard n={n} /> : null}
    </>
  );
}

/**
 * skill 展开卡片：描述（**AI 就是按它决定加载的**）+ 加载结果 + id。
 *
 * ★ 刻意**不展示正文**：正文随时可在配置里查看/编辑，落盘口径也不含它（会话文件体积，护栏 #4）；
 *   这里要回答的是"AI 加载了什么、为什么加载、有没有生效"，不是"规则正文长什么样"。
 */
function SkillCard({ n }: { n: TimelineNode }): JSX.Element {
  return (
    <div className="ki-chat-tool ki-chat-tool--skill">
      <section className="ki-chat-tool__sec">
        <div className="ki-chat-tool__label">描述<em>AI 据此判断是否加载</em></div>
        <p className="ki-chat-tool__note">{n.skillDescription?.trim() || '（该 skill 未填写描述，AI 只能凭名称判断）'}</p>
      </section>
      <section className="ki-chat-tool__sec">
        <div className="ki-chat-tool__label">加载结果</div>
        {n.error ? (
          <pre className="ki-chat-tool__err">{n.error}</pre>
        ) : n.alreadyLoaded === true ? (
          <p className="ki-chat-tool__note">本会话此前已加载，本轮未重复注入（规则仍在生效）。</p>
        ) : (
          <p className="ki-chat-tool__note">已将正文 {n.chars ?? 0} 字注入本轮上下文，并在本会话后续轮次继续生效。</p>
        )}
      </section>
      {n.skillId ? (
        <section className="ki-chat-tool__sec">
          <div className="ki-chat-tool__label">id</div>
          <pre className="ki-chat-tool__code">{n.skillId}</pre>
        </section>
      ) : null}
    </div>
  );
}

/**
 * 展开卡片：原样展示后端统一限长的实际返回文本；旧记录明确标记正文缺失。
 */
function ToolCard({ n }: { n: TimelineNode }): JSX.Element {
  const isSearch = n.mode !== undefined;
  /**
   * 入参统一收成一个扁平对象再渲染（2026-11-11）。
   *
   * 原来只有检索类的 query/mode 走 JSON，其余工具的 `args` 是 `k=v` 拼接串、走 `<pre>` 横排 ——
   * 同一张卡片两种形态，用户看不出 `ki_get_module_info` / `ki_edit_relation` 到底传了什么。
   * 现在后端 `describe` 直接产对象，这里合并后一律 JSON。
   */
  const argObj: ChatToolArgsDisplay = {
    ...(n.query !== undefined ? { query: n.query } : {}),
    ...(n.mode !== undefined ? { mode: n.mode } : {}),
    // `n.args` 里也可能有 mode（如 ki_group_list 的展示分区 hot|full）—— 与顶层的检索模式
    // 是两回事：顶层 mode 只有 ki_search 会带，且它不进 args，故两者不会互相覆盖。
    ...(n.args ?? {}),
  };
  const hasArgs = Object.keys(argObj).length > 0;
  return (
    <div className="ki-chat-tool">
      {hasArgs ? (
        <section className="ki-chat-tool__sec">
          {/* mode 已经进了下面的 JSON 主体，标题右侧不再重复标注 */}
          <div className="ki-chat-tool__label">入参</div>
          <JsonCode obj={argObj} />
        </section>
      ) : null}
      {n.response ? (
        <section className="ki-chat-tool__sec">
          <div className="ki-chat-tool__label">响应<em>{resultsStat(n)}</em></div>
          {n.response.truncated ? <p className="ki-chat-tool__note ki-chat-tool__note--warn">原返回 {n.response.originalChars} 字符，{n.response.limit !== undefined ? `超过 ${n.response.limit} 字符已截断` : '已截断'}。AI 收到相同内容。</p> : null}
          <pre className="ki-chat-tool__code ki-chat-tool__code--response">{n.response.text}</pre>
        </section>
      ) : n.hits !== undefined && !n.error ? (
        <section className="ki-chat-tool__sec">
          <div className="ki-chat-tool__label">响应摘要</div>
          <p className="ki-chat-tool__note">{isSearch ? `命中 ${n.hits} 条。` : ''}旧记录未保存工具返回正文。</p>
        </section>
      ) : null}
      {n.error ? (
        <section className="ki-chat-tool__sec">
          <div className="ki-chat-tool__label">错误{isSearch ? <em>未产生检索结果</em> : null}</div>
          <pre className="ki-chat-tool__err">{n.error}</pre>
          <p className="ki-chat-tool__note ki-chat-tool__note--warn">
            {isSearch ? '这一步没有检索结果，回答未引用其内容。' : '这一步调用失败，AI 已收到该错误并可能改道。'}
          </p>
        </section>
      ) : null}
      {n.running ? <p className="ki-chat-tool__note">本步骤进行中，完成后回写{isSearch ? '命中与' : '结果与'}耗时。</p> : null}
    </div>
  );
}

/**
 * 响应头右侧的读数：`N 命中 · Nms`（检索类） / `Nms`（其余工具）。
 *
 * 分开的理由同行内 stat：「命中」只对 `ki_search` 有语义，其余工具的 hits 恒为 0。
 */
function resultsStat(n: TimelineNode): string {
  const parts: string[] = [];
  if (n.mode !== undefined && n.hits !== undefined) parts.push(`${n.hits} 命中`);
  if (n.durationMs !== undefined) parts.push(`${n.durationMs}ms`);
  return parts.join(' · ');
}

/**
 * 引用 chip 的悬停预览卡（2026-11-11 用户要求：与「来源」chip 的 `.ki-chat-src__pop` 同款）。
 *
 * · 结构照抄来源卡：文档名 → 路径 → 片段原文 → 底部动作提示
 *   （动作行只有草稿态有 —— 已发送的引用是只读回显，没有可点的动作）；
 * · `aria-hidden`：纯装饰，chip 的可访问名称由自身文本 / `aria-label` 承担（同 `SourcesList` 口径）；
 * · 定位锚在**整行**（`.ki-chat-refs` 与 composer），沿用来源卡的既有结论 ——
 *   chip 换行到右侧时，以 chip 为基准的 300px 浮层会溢出面板被 overflow 裁掉。
 */
function RefPreview({ item, hint }: { item: ChatRef; hint?: string }): JSX.Element {
  const path = groupPathSegment(item.group);
  const snippet = clipRefSnippet(item.text);
  return (
    <span className="ki-chat-ref-pop" role="tooltip" aria-hidden="true">
      <b>{item.doc}</b>
      {path ? <em>{path}</em> : null}
      {/* 整篇引用：如实交代"原文多大 / 实际提供了多少"，别让用户以为整篇都进上下文了 */}
      {item.kind === 'doc' ? (
        <u>
          整篇文档
          {item.totalChars !== undefined && item.totalChars > item.text.length
            ? ` · 原文 ${item.totalChars} 字，此处提供前 ${item.text.length} 字`
            : ` · ${item.text.length} 字`}
        </u>
      ) : null}
      {snippet ? <q>{snippet}</q> : null}
      {hint ? <u>{hint}</u> : null}
    </span>
  );
}

/**
 * 预览卡里片段原文的最大字符数。
 *
 * 取 200 是为了与「来源」卡的 `snippet`（后端同为 ≤200 字）同宽同高；`ChatRef.text`
 * 上限是 2000 字符（`CHAT_REF_TEXT_MAX`），整段塞进浮层会把卡片撑成一面墙。
 */
const REF_POP_SNIPPET_MAX = 200;

/** 片段原文按 `REF_POP_SNIPPET_MAX` 截断（超长补省略号，不静默截断） */
function clipRefSnippet(text: string): string {
  const trimmed = text.trim();
  return trimmed.length > REF_POP_SNIPPET_MAX ? `${trimmed.slice(0, REF_POP_SNIPPET_MAX)}…` : trimmed;
}

/** 扁平 JSON 着色渲染（demo ki-chat-tool__code 的 .k/.s/.n 同款） */
function JsonCode({ obj }: { obj: Record<string, string | number | boolean> }): JSX.Element {
  const entries = Object.entries(obj);
  return (
    <pre className="ki-chat-tool__code">
      {'{\n'}
      {entries.map(([k, v], i) => (
        <span key={k}>
          {'  '}<span className="k">&quot;{k}&quot;</span>:{' '}
          {typeof v === 'number' || typeof v === 'boolean'
            ? <span className="n">{String(v)}</span>
            : <span className="s">&quot;{v}&quot;</span>}
          {i < entries.length - 1 ? ',' : ''}{'\n'}
        </span>
      ))}
      {'}'}
    </pre>
  );
}

/**
 * 思考块（S05）—— 受控展开，默认收起，正文纯文本等宽（不做 Markdown 渲染）。
 *
 * ★ 不再用 `<details>`：面板里已经有会话列表与来源两处折叠条，再加一条就是"三层折叠"，
 *   走查结论是"不像聊天应用"。这里用 button + 条件渲染，展开态由父层持有（`onToggle`），
 *   因此流式推进时**不会强制收起**用户已展开的块（S05 §3.1 语义不变）。
 */
/**
 * 把「本地还没落盘的乐观 user 消息」补回服务端历史里（R1 路线的关键一步）。
 *
 * 为什么必须有（REQ-20261202-004）：切回一个**正在后台生成**的会话时，服务端
 * `getConversation` 返回的历史里可能还没有这一轮的 user 消息（它在上游调用**前**
 * 才落盘，或落盘了但重取发生在 meta 之前）。若直接用返回结果覆盖 `messages`，
 * 用户会看到"我刚问的那句话消失了"。
 *
 * 判据只看 `local-user-` 前缀：这是 `useChatStream.send` 里临时 id 的约定，
 * 落盘后会被 `meta` 事件的真实 id 替换，届时自然不再命中。
 *
 * ⚠️ **不能按 `content` 去重**：用户完全可能连着问两遍同一句话（"再试一次"），
 *   按文本比对会把这一轮新问的那句吞掉。判据只看"历史上是否已有同内容的 user 消息
 *   且条数不少于本地待确认的条数"——用**计数**兜住"重复提问"与"已落盘"两种情况：
 *   · 历史里已有 1 条 "X"，本地还有 1 条待确认的 "X" → 说明这条已落盘，不补
 *   · 历史里已有 1 条 "X"，本地有 2 条待确认的 "X" → 补 1 条（第二轮还没落盘）
 */
function withLocalPending(history: ChatMessage[], local: ChatMessage[]): ChatMessage[] {
  const pending = local.filter((m) => m.id.startsWith('local-user-'));
  if (pending.length === 0) return history;
  const historyCount = new Map<string, number>();
  for (const m of history) {
    if (m.role !== 'user') continue;
    historyCount.set(m.content, (historyCount.get(m.content) ?? 0) + 1);
  }
  const out = [...history];
  // 按出现顺序消耗历史里的同名条数，多出来的才是真正"还没落盘"的
  const consumed = new Map<string, number>();
  for (const m of pending) {
    const already = (historyCount.get(m.content) ?? 0) > (consumed.get(m.content) ?? 0);
    if (already) {
      consumed.set(m.content, (consumed.get(m.content) ?? 0) + 1);
      continue;
    }
    out.push(m);
  }
  return out;
}

function ReasoningBlock({
  text,
  streaming,
  open,
  onToggle,
}: {
  text: string;
  streaming: boolean;
  open: boolean;
  onToggle: (next: boolean) => void;
}): JSX.Element {
  const TRUNCATE_AT = 20000;
  const truncated = text.length > TRUNCATE_AT;
  const shown = truncated ? text.slice(0, TRUNCATE_AT) : text;

  return (
    <div className="ki-chat-reason">
      <button
        type="button"
        className="ki-chat-reason__toggle"
        aria-expanded={open}
        title="思考内容仅本次会话可见，留存于页面内存，不写入记录"
        onClick={() => onToggle(!open)}
      >
        {/* 不显示字数（2026-09-30 用户裁决）：生成中只挂加载动画，完成后标题保持干净 */}
        {open ? '收起' : '展开'}{streaming ? '思考中' : '思考过程'}
        {streaming ? <span className="ki-chat-reason__spin" aria-hidden="true" /> : null}
      </button>
      {open ? (
        <div className="ki-chat-reason__body">
          {shown}
          {truncated ? <p className="ki-chat-reason__truncated">思考内容过长，已截断显示</p> : null}
        </div>
      ) : null}
    </div>
  );
}

/**
 * `useSyncExternalStore` 的本地封装。
 *
 * 为什么不用 `store.getState()` 直接读：它是**快照**，流式推进时组件不会重渲染，
 * 面板会一直停在发送那一刻的内容（R11a 直接失效）。
 * 这里只订阅、不引入外部状态库（避免为单个 store 增加依赖）。
 */
function useSyncExternalStoreCompat(store: ChatStore) {
  const subscribe = useCallback((listener: () => void) => {
    let frame = 0;
    const unsubscribe = store.subscribe(() => {
      if (frame) return;
      frame = requestAnimationFrame(() => { frame = 0; listener(); });
    });
    return () => { unsubscribe(); cancelAnimationFrame(frame); };
  }, [store]);
  return useSyncExternalStore(subscribe, store.getState, store.getState);
}
