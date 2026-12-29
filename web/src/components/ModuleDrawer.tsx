/**
 * ModuleDrawer.tsx —— 原文查看抽屉（右侧滑出 + scrim + 复制）
 */

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type CompositionEvent as ReactCompositionEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
} from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { MemoMarkdownPreview, type DiagramFixOptions } from '@/components/MarkdownPreview';
import { useLlmAvailability } from '@/lib/llmAvailability';
import { LLM_GATE_HINT } from '@/lib/aiSettingsUrl';
import { getEditableDocument, requestDiagramFix, blockDocument } from '@/api/httpApi';
import { kiSyncRelation } from '@/api/mcpClient';
import { useAuth } from '@/lib/authContext';
import { useDocumentTheme } from '@/lib/theme';
import { validateDiagramSource } from '@/lib/diagramValidate';
import { runDiagramFix } from '@/lib/docDiagramFix';
import { ReaderLinkComposer, type ReaderLinkSelection } from '@/components/ReaderLinkComposer';
import { DocMoveDialog } from '@/components/DocMoveDialog';
import { DocDeleteDialog } from '@/components/DocDeleteDialog';
import { WikiWritebackDialog } from '@/components/WikiWritebackDialog';
import { EventLinkModal, type EventLinkSubmitPayload } from '@/components/governance/EventLinkModal';
import {
  buildMemberDocInput,
  buildRefDocInput,
  formatMemberLinkReceipt,
  formatRefLinkReceipt,
  type BoundEventSummary,
  type EventLinkResultInfo,
} from '@/lib/eventLinkRules';
import { addMembers, addRefs } from '@/api/governanceApi';
import type { BlockDocumentResponse, DeleteDocumentResponse, DocTrashHit, MoveDocumentResponse } from '@/api/httpApi';
import { anchorBlock, findAnchorBlocks } from '@/lib/kiLinks';
import { docDirectoryHref } from '@/lib/docLocation';
// 根散文件的 group 是内部保留键（`__root__`）：路径段位置整段省略（连分隔符一起）
import { groupPathSegment } from '@/lib/groupTree';
import { selectHighlightTerms } from '@/lib/searchText';
import { useDocumentEditor } from '@/lib/documentEditorContext';
import { toast } from '@/components/Toast';
import { useIsViewName, useScopeList, useScopeReadonly, useScopeReadonlyReason, useViewMemberReadonly, useViewMemberReadonlyReason } from '@/lib/hooks';
import { useScope, useScopeValue } from '@/lib/scopeContext';
import { scopeReadonlyTitle } from '@/lib/scopeReadonly';
import {
  DOC_FIND_DEBOUNCE_MS,
  DOC_FIND_MARK_LIMIT,
  DOC_FIND_OPEN_EVENT,
  DOC_FIND_QUERY_MAX,
  type DocFindOpenDetail,
  buildFindTerms,
  clampFindQuery,
  describeFindLimit,
  describeFindMiss,
  formatFindCount,
  pickFindSeed,
  stepFindIndex,
} from '@/lib/docFind';

/**
 * 回收站条目的可恢复截止日（本地时区）。
 *
 * 只到天：清理按天跑，写成「还有 6 天 3 小时」反而暗示了不存在的精度；
 * 时间戳异常时退化成「到期」，不抛错也不显示 `NaN`。
 */
function formatTrashDeadline(expiresAt: number): string {
  const date = new Date(expiresAt);
  if (Number.isNaN(date.getTime())) return '条目到期';
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${date.getFullYear()}-${month}-${day} 前可恢复`;
}

/** 头部导航箭头（描边 SVG，替代此前易显粗糙的文本箭头 → / ←） */
const ICON_DRAWER_COLLAPSE = (
  <svg className="ki-drawer__close-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M9.5 6.5 15 12l-5.5 5.5" />
  </svg>
);

const ICON_NAV_PREV = (
  <svg className="ki-drawer__nav-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M14.5 6.5 9 12l5.5 5.5" />
  </svg>
);

const ICON_NAV_NEXT = (
  <svg className="ki-drawer__nav-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M9.5 6.5 15 12l-5.5 5.5" />
  </svg>
);

/** 文档内查找入口（放大镜） */
const ICON_FIND = (
  <svg className="ki-drawer__find-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <circle cx="11" cy="11" r="6" />
    <path d="m20 20-3.7-3.7" />
  </svg>
);

/**
 * 「本文档内查找」模式的图标（文档 + 放大镜）。
 * 与「搜索全库文档」共用同一个输入框，图标是肉眼区分当前范围的三个信号之一
 * （另两个：placeholder 文案、右侧分段的选中态）。
 */
const ICON_SEARCH_DOC = (
  <svg className="ki-drawer__search-glyph" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z" />
    <path d="M14 3v5h5" />
    <circle cx="11.5" cy="14" r="2.6" />
    <path d="m13.6 16.1 1.9 1.9" />
  </svg>
);

/** 「搜索全库文档」模式的图标（纯放大镜，与外层图标同形） */
const ICON_SEARCH_GLOBAL = (
  <svg className="ki-drawer__search-glyph" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <circle cx="11" cy="11" r="6" />
    <path d="m20 20-3.7-3.7" />
  </svg>
);

/** 正文快速滚动按钮图标 */
const ICON_SCROLL_TOP = (
  <svg className="ki-scroll-nav__icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M6 14.5 12 8.5l6 6" />
  </svg>
);

const ICON_SCROLL_BOTTOM = (
  <svg className="ki-scroll-nav__icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M6 9.5 12 15.5l6-6" />
  </svg>
);

const ICON_OUTLINE = (
  <svg className="ki-document-outline__icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M8 6h12" />
    <path d="M8 12h12" />
    <path d="M8 18h12" />
    <path d="M3.5 6h.01" />
    <path d="M3.5 12h.01" />
    <path d="M3.5 18h.01" />
  </svg>
);

const ICON_OUTLINE_COLLAPSE = (
  <svg className="ki-document-outline__toggle-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="m15 6-6 6 6 6" />
  </svg>
);

const ICON_OUTLINE_EXPAND = (
  <svg className="ki-document-outline__toggle-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="m9 6 6 6-6 6" />
  </svg>
);

const DOC_HIGHLIGHT_CLASS = 'ki-doc-highlight';
/**
 * ★ 2026-12-09 退役：`SAVED_NOTICE_MS` / `SELECTION_WARNING_MS` 已随提示迁至统一提示出口
 *   而移除 —— 时长由 `lib/toastQueue.ts` 的档位统一给（success 2s，与原值一致；
 *   选区引导由「2s 消失」改为常驻，见 `showSelectionWarning`）。
 */
const DOC_HIGHLIGHT_ACTIVE_CLASS = 'ki-doc-highlight--active';

/**
 * 命中应用后的复扫时点（ms）。
 *
 * Markdown 里的 mermaid / 代码块是**异步渲染**的，会在首轮应用之后替换子树，
 * 把手动插入的 `mark` 一并丢掉 —— 表现为「计数 200、DOM 只剩 196」（既有偏差，2026-10-14 实测复现）。
 * 这两个时点各复扫一次：确实少了就重新应用（`applyDocumentHighlights` 幂等），
 * 仍少于统计值则把计数收敛到 DOM 实际值（R4：计数必须等于可导航命中数）。
 */
const DOC_HIGHLIGHT_RESCAN_DELAYS = [400, 1200];

function escapeHighlightRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * 正文高亮词表有两个来源，由调用方决定（都经本函数构造成一条 OR 正则）：
 *
 * - **外部 `highlightQuery`**（检索命中 / AI 引用片段）：用 `selectHighlightTerms`，即检索口径
 *   （中文 2~4 字滑窗 + 停用词 + 按全文频次剔除 2 字泛词）——保持既有行为不变；
 * - **用户主动查找**：用 `lib/docFind::buildFindTerms` 的**字面词表**（不做泛词剔除），
 *   对齐浏览器 Ctrl+F 的心智：输 `ku` 就要看到所有 `ku`（见 docFind.ts 顶部注释的实测缺陷说明）。
 */
function buildHighlightPattern(terms: string[]): RegExp | null {
  const escaped = terms
    .filter((term) => term.length > 0)
    .sort((a, b) => b.length - a.length)
    .map(escapeHighlightRegExp);
  return escaped.length > 0 ? new RegExp(`(${escaped.join('|')})`, 'gi') : null;
}

function clearDocumentHighlights(root: HTMLElement): void {
  const touched = new Set<Node>();
  for (const mark of Array.from(root.querySelectorAll<HTMLElement>(`mark.${DOC_HIGHLIGHT_CLASS}`))) {
    const parent = mark.parentNode;
    if (!parent) continue;
    touched.add(parent);
    while (mark.firstChild) parent.insertBefore(mark.firstChild, mark);
    mark.remove();
  }
  /*
   * 合并被高亮切碎的相邻文本节点。
   *
   * 匹配是**逐文本节点**做的（见 applyDocumentHighlights），若只把 mark 的子节点原样插回而不合并，
   * 先前的高亮会把词永久拆碎：搜过 `contex` 之后，正文里的 `context` 变成 `"contex"` + `"t"`
   * 两个相邻文本节点，再搜 `context` 两个碎片都匹配不到 ⇒ 计数 0、显示「未找到」，且**重新输入无法自愈**。
   * 用户逐字打字（c → co → con → …）会不断累积碎片，最终必然踩到。
   * normalize 只合并相邻文本节点、不改元素结构（实测 2026-10-14 复现与修复验证）。
   */
  for (const node of touched) node.normalize();
}

interface DocumentHighlightResult {
  /** 实际包裹的命中数（=== 此刻 DOM 中可导航的 mark 数） */
  count: number;
  /** 是否因命中上限提前停止（确认还有未显示的命中） */
  truncated: boolean;
}

interface DocumentHighlightOptions {
  /** 命中词表；缺省时按检索口径（selectHighlightTerms）从 query + 全文统计推导 */
  terms?: string[];
  /** 命中上限（默认 DOC_FIND_MARK_LIMIT） */
  limit?: number;
}

/**
 * 在已安全渲染的 Markdown 文本节点上包裹 mark，不拼接原始 HTML。
 *
 * 与历史实现的唯一差别是**上限**（R8）：单字查询在长文档里可命数千处，无上限时每次重算都要
 * 建/删同样数量的 mark 并触发整页重排。达到上限即停止包裹，并只多扫一跳用于确认「确实还有更多」。
 */
function applyDocumentHighlights(
  root: HTMLElement,
  query: string,
  options: DocumentHighlightOptions = {},
): DocumentHighlightResult {
  const { terms, limit = DOC_FIND_MARK_LIMIT } = options;
  clearDocumentHighlights(root);

  const textNodes: Text[] = [];
  const walker = root.ownerDocument.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  let node = walker.nextNode();
  while (node) {
    const text = node as Text;
    const parent = text.parentElement;
    // 页面生成的复制控件与查找栏本身不是原文，不能参与命中计数/自动定位；
    // 多语言代码块里**未显示**的语言同理——合成 TreeWalker 不看 CSS 可见性，不显式排除就会
    // 出现「命中数比看得见的多、点『下一条』跳到一片空白」（原型 temp/code-group-demo 实测 5 个文本节点）。
    if (text.nodeValue && parent
      && !parent.closest('script,style,svg,button,[aria-live],.ki-drawer__findbar,.ki-code-panel[hidden]')) textNodes.push(text);
    node = walker.nextNode();
  }

  // 未显式给出词表时按检索口径自适应（先收集文本再建 pattern：泛词剔除依赖整篇的出现频次）
  const pattern = buildHighlightPattern(
    terms ?? selectHighlightTerms(query, textNodes.map((text) => text.nodeValue ?? '').join('\n')),
  );
  if (!pattern) return { count: 0, truncated: false };

  let count = 0;
  let truncated = false;
  for (const textNode of textNodes) {
    if (truncated) break;
    const value = textNode.nodeValue ?? '';
    pattern.lastIndex = 0;
    let match: RegExpExecArray | null;
    let lastIndex = 0;
    let matched = false;
    const fragment = root.ownerDocument.createDocumentFragment();
    while ((match = pattern.exec(value)) !== null) {
      if (count >= limit) { truncated = true; break; }
      matched = true;
      if (match.index > lastIndex) fragment.appendChild(root.ownerDocument.createTextNode(value.slice(lastIndex, match.index)));
      const mark = root.ownerDocument.createElement('mark');
      mark.className = DOC_HIGHLIGHT_CLASS;
      mark.textContent = match[0];
      fragment.appendChild(mark);
      count += 1;
      lastIndex = match.index + match[0].length;
    }
    if (!matched) continue;
    if (lastIndex < value.length) fragment.appendChild(root.ownerDocument.createTextNode(value.slice(lastIndex)));
    textNode.replaceWith(fragment);
  }
  return { count, truncated };
}

/**
 * 定位第 index 个命中，并在 `scroll` 为真时滚动居中；**返回 DOM 中此刻实际存在的 mark 数**。
 *
 * 返回值供调用方校正计数：查找时统计到的命中数可能多于此刻 DOM 里的 mark
 * （React 重渲染某棵子树会把手动插入的 mark 一并丢掉）。若计数只认统计值，
 * 用户就会看到「5/200」却跳不动 —— 那是一条错误的用户可见事实（R4）。
 *
 * `scroll=false`：只切 active 标记、不移动视口（混合检索"高亮但不跳转"，REQ-20261014-003 Q8）。
 */
function focusDocumentHighlight(body: HTMLDivElement, index: number, behavior: ScrollBehavior, scroll = true): number {
  const marks = Array.from(body.querySelectorAll<HTMLElement>(`mark.${DOC_HIGHLIGHT_CLASS}`));
  marks.forEach((mark, markIndex) => mark.classList.toggle(DOC_HIGHLIGHT_ACTIVE_CLASS, markIndex === index));
  const target = marks[index];
  if (target && scroll) {
    const bodyRect = body.getBoundingClientRect();
    const targetRect = target.getBoundingClientRect();
    const top = body.scrollTop + targetRect.top - bodyRect.top - (body.clientHeight - targetRect.height) / 2;
    body.scrollTo({ top: Math.max(0, top), behavior });
  }
  return marks.length;
}

interface OutlineHeading {
  id: string;
  level: number;
  label: string;
}

interface DocumentOutlineProps {
  headings: OutlineHeading[];
  collapsed: boolean;
  onToggle: () => void;
  onNavigate: (id: string) => void;
}

function DocumentOutline({ headings, collapsed, onToggle, onNavigate }: DocumentOutlineProps): JSX.Element {
  return (
    <nav
      className={`ki-document-outline${collapsed ? ' ki-document-outline--collapsed' : ''}`}
      aria-label="文档大纲"
    >
      <button
        className="ki-document-outline__toggle"
        type="button"
        onClick={onToggle}
        aria-expanded={!collapsed}
        aria-label={collapsed ? '展开文档大纲' : '折叠文档大纲'}
        title={collapsed ? '展开文档大纲' : '折叠文档大纲'}
      >
        {ICON_OUTLINE}
        {!collapsed && <span className="ki-document-outline__title">大纲</span>}
        {collapsed ? ICON_OUTLINE_EXPAND : ICON_OUTLINE_COLLAPSE}
      </button>
      {!collapsed && (
        <ol className="ki-document-outline__list">
          {headings.map((heading) => (
            <li key={heading.id}>
              <button
                className="ki-document-outline__item"
                type="button"
                onClick={() => onNavigate(heading.id)}
                title={heading.label}
                style={{ paddingLeft: `${8 + Math.max(0, heading.level - 1) * 14}px` }}
              >
                {heading.label}
              </button>
            </li>
          ))}
        </ol>
      )}
    </nav>
  );
}

interface ModuleDrawerProps {
  scope: string;
  module: string;
  /** Group 路径（fetcher 需要时传入） */
  group?: string;
  initialContent?: string;
  /** 完整原文不可用时展示的搜索命中片段。 */
  fallbackContent?: string;
  /** 全文检索上下文；缺省时为普通阅读，不显示命中导航。 */
  highlightQuery?: string;
  /**
   * 打开文档时是否**自动滚动**到首个命中（缺省 `true` = 既有行为）。
   *
   * 混合检索（语义召回）传 `false`（REQ-20261014-003 Q8）：命中照常全部标记、工具条照常给
   * `1/N` 计数，但视口停在文档顶部不跳转；用户**主动**跳转（「下一个命中」/ 查找栏输入）后恢复滚动。
   * 全文检索与 AI 引用片段保持缺省 —— 那两条链路的语义就是"定位到命中"（J1 / J2），不得改变。
   */
  highlightAutoScroll?: boolean;
  targetAnchor?: string;
  editable?: boolean;
  onClose: () => void;
  /**
   * 正文读取函数。`scope` 回填**来源库**（`doc/get` 视图分支唯一命中时下发）——
   * 深链没带 `member` 时，写路径（编辑/移动/删除）靠它找回真实库。
   *
   * `wiki` 是「能不能回写 wiki」的判定（2026-12-07）：由后端按**真实库**算好，
   * 视图模式下不能拿视图名现算。旧 daemon 不返回 ⇒ 按钮不显示。
   */
  fetcher?: (scope: string, group: string, relation: string, member?: string) => Promise<{
    content?: string;
    scope?: string;
    error?: string;
    hint?: string;
    wiki?: { configured: boolean; file?: string };
    /** 当前检索档位（后端 doc/get 下发）：`hidden` = 不可检索，正文上方给常驻提示 */
    visibility?: 'full' | 'fts-only' | 'hidden';
    /** 当前已绑的关联文档事件摘要（/api/doc/get 增量可选字段）：旧 daemon 不下发则不提示 */
    event?: { id: string; shortId: number; title: string };
  }>;
  /**
   * 正文重载信号（浏览页「刷新」按钮递增）。值变化时重新拉取一次正文，用于刷新目录时同步刷新当前文档。
   * 用递增序号而非布尔量：连续刷新每次都要触发；不传则不启用，其它调用方行为不变。
   */
  reloadSignal?: number;
  /**
   * 来源库（视图模式必传）：`scope` 是视图名时，正文要从**哪个成员库**读。
   *
   * 视图下同一 `group + relation` 可能存在于多个成员库，后端返回 409
   * `AMBIGUOUS_VIEW_DOC` 而不是静默挑一个（两份同名文档可能语义完全不同）。
   * 单库模式不传，`scope` 自己就是真实库。
   */
  member?: string;
  /**
   * 视图成员库列表（浏览页内联态传入，供「关联事件」按顶栏视图逐成员取事件候选）。
   * 可选：缺省 `[]` 表示单库模式，其它 7 个调用方不传时行为完全不变。
   */
  memberScopes?: string[];
  /**
   * 关联事件绑定完成回调（REQ-20261224-001）：由 BrowsePage 刷新 docList 与组叶子缓存。
   * 可选：未传时不刷新页面缓存，不影响绑定本身。
   */
  onEventLinked?: (info: EventLinkResultInfo) => void;
  onLocalLink?: (href: string) => boolean;
  canGoBack?: boolean;
  onBack?: () => void;
  canGoForward?: boolean;
  onForward?: () => void;
  /** 受控全屏状态；传入后由外层 BrowsePage 保留状态，切换文档不会丢失。 */
  fullscreen?: boolean;
  onFullscreenChange?: (fullscreen: boolean) => void;
  /** 受控大纲折叠状态；传入后由外层页面保留同一全屏会话内的选择。 */
  outlineCollapsed?: boolean;
  onOutlineCollapsedChange?: (collapsed: boolean) => void;
  /** 全屏时显示在阅读正文左侧的导航工作区（Group 树）。 */
  fullscreenNavigation?: ReactNode;
  /** 全屏时显示在头部中央的工具区（如全库搜索框）。 */
  fullscreenToolbar?: ReactNode;
  /**
   * 全屏时显示在头部动作区最前的动作节点（如「AI 对话」开关）。
   *
   * REQ-20261009-002 需求 A：全屏层（z-index 1000）会盖住顶栏开关，面板未打开时
   * 用户在全屏中没有任何 AI 入口 → 由页面注入一个开关。
   * 本组件不依赖 chat 模块，节点由调用方提供（保持 components 与 chat 解耦）。
   */
  fullscreenActions?: ReactNode;
  /** 常驻模式（浏览页双栏的右栏）：不渲染遮罩与 dialog 语义，容器改为内联定位，隐藏关闭按钮。 */
  inline?: boolean;
  /**
   * 内联阅读态：头部常驻搜索框**左侧**的页级控件（浏览页的标签过滤器）。
   *
   * 2026-10-16 一行化：浏览页阅读态原为**两行**头部（页面的 `.ki-reader-toolbar` 55px +
   * 本组件的 `.ki-drawer__head` 71.5px = 126.5px，占阅读区 16% 且不随滚动消失）。
   * 传入 `inlineSearch` 时本组件接管整行：`[nav][inlineBar][搜索框+模式分段][inlineActions][动作]`，
   * 标题与 meta 不再占用头部（文档身份由左栏选中态与正文首块承担）。
   */
  inlineBar?: ReactNode;
  /**
   * 内联阅读态头部的**常驻搜索框**（「全库」侧受控）。
   *
   * 为什么由本组件渲染而不是页面插槽传入：同一个输入框要同时承担「文档内查找」，
   * 而后者依赖组件内部的高亮内核（`applyDocumentHighlights` / 计数 / ↑↓ 导航）；
   * 若由页面渲染、状态分居两处，模式与命中计数必然漂移。
   *
   * 传入后：
   * - 「全库」模式 = 本接口受控（值即浏览页检索词），输入交由页面驱动结果列表；
   * - 「本文」模式 = 复用既有查找内核（`findOpen`），输入即在正文高亮并可 ↑↓ 导航；
   * - 内联态的标题/meta 与动作区里的放大镜（就地展开查找栏）**不再渲染**（模式分段取代其入口）；
   * - Ctrl+F 判定链不变：查看器内一律进「本文」模式并聚焦本框（有选中文本则带入）。
   */
  inlineSearch?: {
    /** 「全库」模式的输入值（页面受控） */
    value: string;
    onChange: (value: string) => void;
    /** 「清空」按钮（常驻在「全库|本文」右侧）：清空检索词与标签筛选，由页面执行 */
    onClear?: () => void;
    placeholder?: string;
  };
  /** 内联阅读态动作区**最前**的页级动作（浏览页的「居中/铺满」正文宽度切换）。 */
  inlineActions?: ReactNode;
  /**
   * 用**页级内容**替换正文区（浏览页把「全库搜索结果列表」交给本组件承载）。
   *
   * 为什么不让页面"卸载查看器、换回自己的工具栏"：那会让头部整体换一套 DOM，
   * 用户看到的是「一开始全库搜索，头部样式就大变样」（2026-10-16 反馈）。
   * 保持挂载后头部**完全连续**，只是文档动作按钮因为"当前没有可操作的正文"而禁用。
   * ⚠️ 传入时：文档内查找（Ctrl+F / 「本文」）不响应 —— 正文此刻不是文档，搜它没有意义。
   */
  bodySlot?: ReactNode;
  /**
   * 文档被移动到其他 Group / 改名后的回调（REQ-20261112-002）。
   *
   * 由页面负责「跟着搬家」：URL、左侧目录选中、文档列表重取。查看器自己不写 URL、
   * 也不知道左树结构，所以只回传结果，不代页面做导航决定。
   */
  onMoved?: (result: MoveDocumentResponse) => void;
  /**
   * 文档被删除后的回调（2026-11-13）。
   *
   * 与 `onMoved` 同一约定：查看器不写 URL、不知道左树结构，只回传结果，由页面决定
   * 「关掉阅读区 / 重取列表 / 给回执」。没有该回调的调用方（如 AI 引用预览）不渲染删除入口 ——
   * 删除后没人负责后续导航，等于给用户一个"删完还停在原地"的半截体验。
   */
  onDeleted?: (result: DeleteDocumentResponse) => void;
  /**
   * 文档被屏蔽后的回调（REQ-20261210-002）：与 onDeleted 同口径 —— 屏蔽后本组件会关闭，
   * 调用方负责「关掉阅读区 / 重取列表 / 给回执」。没有该回调的调用方（AI 引用预览）不渲染屏蔽入口。
   */
  onBlocked?: (result: BlockDocumentResponse) => void;
  /**
   * 当前文档已被屏蔽（只由分类页「已屏蔽」的管理员阅读传入）：
   * 显示顶部状态条与「解除屏蔽」，菜单里不再出现「屏蔽」。
   */
  blocked?: { reason?: string };
  /** 解除屏蔽（与 blocked 成对出现）：调用方负责接口与后续刷新 */
  onUnblock?: () => void;
  /**
   * 挂载后显示一次的成功提示（3.5s 自动消失）。
   *
   * 为什么需要：「移动文档」会改变 group/relation，而本组件的 React `key` 含这两项 ⇒ 整块重挂载，
   * 组件内 `setSavedNotice` 写的那句会随旧实例一起丢掉（用户看不到任何成功反馈）。
   * 由页面持有文案、交给新实例消费一次；消费后页面应清空该 prop，否则下次重挂载会重复弹。
   */
  initialNotice?: string;
  /**
   * 正文上方的**常驻**提示（不自动消失）。
   *
   * 与 `initialNotice` 的分工：那个是一次性回执（3.5s 消失，见上面的说明），
   * 这个是状态说明 —— 例如回收站里看到的是「删除时的快照」，整个阅读期间都得在，
   * 否则用户会以为自己看的是知识库当前这一篇。
   *
   * ⚠️ 仅在**正文模式**渲染：传了 `bodySlot`（页级内容替换正文）时不显示 ——
   * 那种场景下"正文"不是本文档，状态说明会误导。
   */
  notice?: ReactNode;
  /**
   * 回收站条目目录名（可选）：图片附件改从条目目录的 assets 副本读。
   *
   * 只有回收站阅读器需要；其他调用方不传 = 从 `{group}/assets` 读（既有行为不变）。
   * 文档删除时 assets 被整目录复制进 `.trash/{group}/{dirName}/`，原位置未必还在。
   */
  assetTrashDir?: string;
  /**
   * 头部身份行是否渲染「在知识目录中定位」入口（缺省 `true`）。
   *
   * 唯一的关闭方是回收站阅读器：那里的正文来自 `.trash/` 快照，文档已从 KB 摘除，
   * 跳过去只能落到组里再报"读不到"。其余接入方的文档都在 KB 内，一律可定位。
   */
  showDirectoryLink?: boolean;
  /**
   * 顶栏 scope（视图模式 = 视图名）；缺省 = `scope`。
   *
   * 治理页 / 检索页的 `scope` 是**文档真实所属库**（正文从那里读），顶栏却可能是聚合视图。
   * 不传这一项，「在知识目录中定位」会把用户从视图切到单库；传了才能停在视图里定位
   * （视图树的 group 是 `${库}/${组}`，由 lib/docLocation.ts 统一补前缀）。
   */
  navigationScope?: string;
  /**
   * 抽屉宽度（CSS 长度，2026-12-29）。缺省 = `ki.css` 的 `clamp(520px, 70vw, 100vw)`。
   *
   * 用于「抽屉叠抽屉」的场景：记忆详情抽屉已是 70vw，从它里面再开阅读器若仍 70vw
   * 会把下层整个盖掉。传 `clamp(420px, 46vw, 100vw)` 之类即可让两层都留一截。
   * 内部再夹一层 `max-width: 100vw`，窄屏不会溢出；`fullscreen` / `inline` 态不生效。
   */
  width?: string;
}

/**
 * 「下载 .md」的文件名（2026-11-13）。
 *
 * 四道处理都有具体理由，不是防御性噪音：
 * - **净化平台非法字符**：Windows 拒收 `\ / : * ? " < > |`，控制字符（`\n` `\t`）在多数平台
 *   会被静默替换或直接保存失败；
 * - **去掉重复的 `.md`**：relation 偶尔自带扩展名（导入侧未剥净），拼出来会变成 `x.md.md`；
 * - **截断 120 字符**：Windows 单个文件名上限 255 **字节**，中文名约 85 字符就顶到上限，
 *   再叠浏览器追加的 `(1)` 与保存目录，超长会让保存直接失败 —— 截断比失败好；
 * - **片段态加后缀**：正文只载入搜索命中片段时，名字必须能看出来，否则会被当全文存档。
 */
export function downloadFileName(module: string, fallbackOnly: boolean): string {
  const cleaned = (module || 'document')
    .replace(/\.md$/i, '')
    .replace(/[\\/:*?"<>|]/g, '_')
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .trim()
    .slice(0, 120)
    .trim();
  return `${cleaned || 'document'}${fallbackOnly ? '-命中片段' : ''}.md`;
}

export function ModuleDrawer({
  scope,
  module,
  group,
  initialContent,
  fallbackContent,
  highlightQuery,
  highlightAutoScroll = true,
  targetAnchor,
  editable = false,
  onClose,
  fetcher,
  reloadSignal,
  member,
  memberScopes = [],
  onEventLinked,
  onLocalLink,
  canGoBack = false,
  onBack,
  canGoForward = false,
  onForward,
  fullscreen: controlledFullscreen,
  onFullscreenChange,
  outlineCollapsed: controlledOutlineCollapsed,
  onOutlineCollapsedChange,
  fullscreenNavigation,
  fullscreenToolbar,
  fullscreenActions,
  inline = false,
  inlineBar,
  inlineSearch,
  inlineActions,
  bodySlot,
  onMoved,
  onDeleted,
  onBlocked,
  blocked,
  onUnblock,
  initialNotice,
  notice,
  assetTrashDir,
  showDirectoryLink = true,
  navigationScope,
  width,
}: ModuleDrawerProps): JSX.Element {
  const [content, setContent] = useState<string | null>(initialContent ?? null);
  const [error, setError] = useState<string | null>(null);
  /**
   * 该文档当前检索档位（2026-12-14）：`hidden` = 「不可检索」。
   *
   * 「不可检索」只影响发现（`ki_search` / `ki_group_list`），正文照常可读 —— 打开后必须
   * 明确告知，否则用户会把它当成"文档坏了"（真机反馈：打开关联文档只看到加载失败）。
   * `null` = 旧 daemon 不返回 ⇒ 不提示（宁缺提示，不说错话）。
   */
  const [docVisibility, setDocVisibility] = useState<'full' | 'fts-only' | 'hidden' | null>(null);
  /**
   * 404 且命中央回收站时的落点（2026-11-25）。
   *
   * 原文案「Group "x" 未匹配到有效路径」把「路径写错」和「文档被删」说成同一句话，
   * 后者只能靠恢复解决 —— 有这份信息才能把标题、期限与出口（回收站）说清楚。
   * 后端只在 404 下发，其余错误恒为 null。
   */
  const [errorTrash, setErrorTrash] = useState<DocTrashHit | null>(null);
  /**
   * 读正文时后端回填的来源库（`doc/get` 视图分支唯一命中时下发）。
   *
   * `member` 优先（调用方解析出来的，跨库同名也准），其次是它，最后才是 `scope`。
   * 单库模式 `res.scope === scope`，不记录 → 三处写入口回落 `scope`，行为不变。
   */
  const [resolvedScope, setResolvedScope] = useState<string | null>(null);
  /**
   * 该文档能否回写 wiki（2026-12-07）：由正文接口按**真实库**算好下发。
   *
   * `null` = 还不知道（首屏 / 旧 daemon 不返回）⇒ 不渲染按钮。
   * 不做前端兜底推算：视图下拿视图名算出来的结论必然错（`scopes[]` 按 Token 授权过滤，
   * 成员库通常不在里面），宁可不显示也不要给一个点了就 404 的入口。
   */
  const [wikiHint, setWikiHint] = useState<{ configured: boolean; file?: string } | null>(null);
  /** 当前已绑的关联文档事件摘要（/api/doc/get 增量下发；旧 daemon 不返回则 null ⇒ 不提示） */
  const [docEvent, setDocEvent] = useState<BoundEventSummary | null>(null);
  /**
   * 写路径（编辑/移动/删除/添加链接）唯一认的真实库。
   *
   * ★ 用 `||` 而非 `??`：`member` 可能来自 URL（`&member=` 空值解析成 `''`），
   *   `??` 只挡 `null/undefined`，空串会一路短路下去 → 请求变成 `scope=`，
   *   后端 `resolveScope('')` 回落 `default` 库 → 又变回「文档不存在」/ 预检 `exists:false`。
   *   scope 名不可能为空（服务端校验），故空值一律视为「没给」继续回落。
   */
  const docScope = member || resolvedScope || scope;
  /**
   * 回收站页跟随全局 scope（`TrashPage` 用 `useScopeValue()`），
   * 所以跳转前先把 scope 落到文档原本所在的库，用户落地就在对的那个库上。
   */
  const { setScope: setGlobalScope } = useScope();
  const navigate = useNavigate();
  const showingFallback = content === null && error !== null && Boolean(fallbackContent);
  const displayedContent = content ?? (showingFallback ? fallbackContent ?? null : null);
  const [loading, setLoading] = useState(false);
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [copied, setCopied] = useState(false);
  /**
   * ★ 2026-12-09：原 `anchorWarning` / `copyFailed` / `downloadFailed` / `savedNotice` /
   *   `selectionWarning` 五个提示 state 全部迁至统一提示出口（`components/Toast`）。
   *   两个 id ref 记住「自己弹的那条」，用于精准关闭（不连带清掉同屏其它提示）：
   *     · `anchorToastId` —— 锚点定位失败告警（定位成功后关掉）
   *     · `selectionToastId` —— 选区操作引导（用户照做后关掉）
   */
  const anchorToastId = useRef<number | null>(null);
  const selectionToastId = useRef<number | null>(null);
  const [readerLinkSelection, setReaderLinkSelection] = useState<ReaderLinkSelection | null>(null);
  const [readerLinkComposerOpen, setReaderLinkComposerOpen] = useState(false);
  /** 「移动文档」弹窗（REQ-20261112-002）：改变归属是写操作，与「编辑文档」同一套只读门禁 */
  const [moveOpen, setMoveOpen] = useState(false);
  /** 「删除文档」确认弹窗（2026-11-13）：比移动更不可逆，同样与「编辑文档」共用写门禁 */
  const [deleteOpen, setDeleteOpen] = useState(false);
  /** 屏蔽确认弹窗（REQ-20261210-002）：原因可选，确认后才写 */
  const [blockOpen, setBlockOpen] = useState(false);
  const [blockReason, setBlockReason] = useState('');
  const [blockBusy, setBlockBusy] = useState(false);
  const [blockError, setBlockError] = useState<string | null>(null);
  /** 「回写 Wiki」确认弹窗（2026-12-07）：覆盖会丢弃 wiki 侧手写内容，必须先确认 */
  const [wikiWritebackOpen, setWikiWritebackOpen] = useState(false);
  /** 「添加链接」待选模式：点按钮后等待用户在正文中选中片段，选中即自动弹面板（用户要求的新顺序） */
  const [linkArmed, setLinkArmed] = useState(false);
  /**
   * 窄容器下的「⋯」更多动作菜单（把「添加链接 / 编辑文档 / 复制」收进浮层）。
   *
   * 为什么需要：这三个动作平铺时占约 200px，而手机宽度下容器可用宽只有 ~330px
   * ⇒ 一行头部会被折成 **3 行 135px**，反而高于改造前的 126.5px（实测，见 .plans 台账偏差 #4）。
   * 收起后 375px 回到 2 行 91px，窄窗（AI 面板打开，容器 557px）甚至回到 1 行。
   *
   * ⚠️ 这**不是**把功能藏起来：菜单就是它们的入口，功能仍可达（执行护栏 #4）。
   * 宽容器下 `⋯` 按钮自身 `display: none`（菜单不可达），动作照旧平铺 —— 模式切换纯由容器宽度决定。
   */
  const [overflowOpen, setOverflowOpen] = useState(false);
  const [eventLinkOpen, setEventLinkOpen] = useState(false);
  const overflowRef = useRef<HTMLDivElement>(null);
  const editor = useDocumentEditor();
  const [internalFullscreen, setInternalFullscreen] = useState(false);
  const fullscreen = controlledFullscreen ?? internalFullscreen;
  const [highlightEnabled, setHighlightEnabled] = useState(Boolean(highlightQuery?.trim()));
  const [highlightCount, setHighlightCount] = useState(0);
  const [highlightIndex, setHighlightIndex] = useState(0);
  /** 文档内查找栏是否展开（Ctrl+F / 工具条入口；移动端没有 Ctrl 键，必须有可见入口） */
  const [findOpen, setFindOpen] = useState(false);
  /** 输入框受控值：逐键更新（IME 组词期间的中间态也照常回显） */
  const [findDraft, setFindDraft] = useState('');
  /** 已生效的查找词：防抖结束 / compositionend 后才从 draft 同步 */
  const [findApplied, setFindApplied] = useState('');
  /** 查找栏即时提示（查询被截断） */
  const [findNotice, setFindNotice] = useState('');
  /** 命中是否被上限截断（计数文案补 `+` 并给提示） */
  const [findTruncated, setFindTruncated] = useState(false);
  const [outlineHeadings, setOutlineHeadings] = useState<OutlineHeading[]>([]);
  /** 非受控兜底：大纲默认折叠（与两个页面的受控初值一致），需要时手动展开 */
  const [internalOutlineCollapsed, setInternalOutlineCollapsed] = useState(true);
  /** 全屏正文宽度：默认铺满（用户 2026-10-02 要求）；切「居中」时收窄到 770px 阅读轴 */
  const [fullscreenWide, setFullscreenWide] = useState(true);

  const outlineCollapsed = controlledOutlineCollapsed ?? internalOutlineCollapsed;
  const highlightScrollBehavior = useRef<ScrollBehavior>('auto');
  /**
   * 是否允许"自动滚动到命中"。初值取 `highlightAutoScroll`（混合检索传 false = 打开时不跳转），
   * **只在挂载时取一次**：已打开的文档不因外部 prop 变化改变滚动行为（REQ-20261014-003 N3）。
   * 用户**主动**跳转（「下一个命中」/「上一个命中」/ 查找栏输入生效）后置 true ——
   * 主动行为必须滚动，否则会出现"点了下一个命中、视口纹丝不动"的死按钮。
   */
  const autoScrollRef = useRef(highlightAutoScroll);
  /** 正文滚动容器 */
  const bodyRef = useRef<HTMLDivElement>(null);
  /** 查找栏输入框（Ctrl+F / 工具条入口展开后聚焦） */
  const findInputRef = useRef<HTMLInputElement>(null);
  /** IME 组词中：期间不重算，待 compositionend 统一生效（N8） */
  const findComposingRef = useRef(false);
  const findDebounceRef = useRef<number | undefined>(undefined);
  /** 本次展开是否已预填过：避免输入过程中被 effect 反复聚焦 / 全选 */
  const findSeededRef = useRef(false);
  /** 查看器根节点：用于判断本实例是否可见（Ctrl+F 事件可能被多个实例同时收到） */
  const drawerRef = useRef<HTMLElement>(null);
  /** 全屏切换前记下的阅读位置（正文容器会换父节点被重建，切换后按此恢复） */
  const savedScrollRef = useRef<number | null>(null);

  /**
   * 保存成功提示（2026-12-09 迁至统一提示出口）。
   *
   * 原为抽屉内顶部的 `.ki-drawer__copy-failed--ok`，2s 自动消失（用户 2026-12-07 拍板，
   * 原 3.5s「太久了」）。迁到统一出口后时长按档位统一（success 2s，与原值一致）。
   */
  const showSavedNotice = useCallback((message: string): void => {
    toast.push({ tone: 'success', text: message, autoDismiss: true });
  }, []);

  const clearSelectionWarning = useCallback((): void => {
    // ★ 2026-12-09：提示已迁至统一出口，常驻档需按 id 精准关闭 ——
    // 用户已照做（选中成功 / 取消添加链接模式）后引导提示不该继续挂着。
    // 用 id 而非 `toast.clear()`：后者会连带清掉同屏其它提示（如保存失败原因）。
    if (selectionToastId.current !== null) {
      toast.dismiss(selectionToastId.current);
      selectionToastId.current = null;
    }
  }, []);

  /**
   * 选区提示（"请先选中文字" / "已进入添加链接模式"）—— 2026-12-09 迁至统一提示出口。
   *
   * ★ 由「2s 自动消失」改为**常驻**：它是**操作引导**（「请先选中正文中的文字，再点添加链接」），
   *   用户需要读完并照做；2s 消失等于引导被吞掉。用户照做后由 `clearSelectionWarning`
   *   精准关闭（选中成功 / 取消模式时调用）。
   */
  const showSelectionWarning = useCallback((message: string): void => {
    // 同一时刻只留一条引导：先关掉上一条，避免连点按钮堆叠多条重复引导
    if (selectionToastId.current !== null) toast.dismiss(selectionToastId.current);
    selectionToastId.current = toast.push({ tone: 'warn', text: message, autoDismiss: false });
  }, []);

  // 页面移交的「一次性回执」（移动文档后本组件会重挂载，见 initialNotice 注释）
  useEffect(() => {
    if (initialNotice) showSavedNotice(initialNotice);
  }, [initialNotice, showSavedNotice]);

  useEffect(() => () => {
    // ★ 2026-12-09：原两个提示 timer 已随提示迁至统一出口而移除；
    //   统一出口的 timer 由 ToastHost 卸载时统一清理，与组件生命周期解耦。
    window.clearTimeout(findDebounceRef.current);
  }, []);

  useEffect(() => {
    setHighlightEnabled(Boolean(highlightQuery?.trim()));
    setHighlightIndex(0);
    highlightScrollBehavior.current = 'auto';
  }, [highlightQuery]);

  /**
   * 选区种子的写入序号：每写入一次 +1，供下方「聚焦」effect 监听。
   *
   * 为什么不直接在写入时 rAF 聚焦：本写入发生在 **window 事件处理器**里，而 React 对
   * 非 React 事件的批处理更新不保证在同帧提交 —— 实测（2026-10-15 验证脚本 A4）
   * 处理器内注册的 rAF 会在输入框挂载**之前**执行，聚焦 / 全选静默失效。
   * 改走 effect（提交后执行）与既有「展开时预填」effect 同款时序。
   */
  const [findSeedSeq, setFindSeedSeq] = useState(0);

  /**
   * 把一段文本作为查找词写入并**立即生效**（Ctrl+F 带入选区，2026-10-15）。
   *
   * 与「展开时预填」effect 的分工：本函数置 `findSeededRef`，使那个 effect 不再用
   * `highlightQuery`（上次检索词）覆盖本次写入 —— 用户刚选中的文本优先于旧检索词。
   * 聚焦 + 全选交给下方按序号触发的 effect：查找栏**已展开**时那个预填 effect 不会重跑
   * （它只在展开那一刻跑一次），而"已展开状态下再选一段字按 Ctrl+F"是最常见的换词路径。
   */
  const applyFindSeed = useCallback((seed: string): void => {
    const value = clampFindQuery(seed).value;
    if (!value) return;
    findSeededRef.current = true;
    setFindDraft(value);
    setFindApplied(value);
    // 与预填同款要求：写入即代表「用户正在查找」，必须同时恢复高亮开关 ——
    // 否则此前点过「取消高亮」会让正文里明明有该词却显示「未找到」（同款缺陷已修过一次）
    setHighlightEnabled(true);
    setFindSeedSeq((n) => n + 1);
  }, []);

  /** 选区种子写入后聚焦 + 全选（放 effect 里 = 提交后执行，见 `findSeedSeq` 的说明） */
  useEffect(() => {
    if (findSeedSeq === 0) return;
    const frame = window.requestAnimationFrame(() => {
      const input = findInputRef.current;
      if (!input) return;
      input.focus();
      input.select();
    });
    return () => window.cancelAnimationFrame(frame);
  }, [findSeedSeq]);

  /** Ctrl+F 判定链①（AppShell 侧）派发事件 → 查看器展开查找栏；组件不依赖任何页面路由 */
  useEffect(() => {
    const handler = (event: Event): void => {
      // 多实例防护：页面可能同时挂载多个查看器（AI 引用预览 + 浏览页阅读区，前者窄屏时被
      // display:none 隐藏）。只有**可见**的那个响应，否则按一次 Ctrl+F 会弹出两个查找栏。
      const el = drawerRef.current;
      if (el && el.offsetWidth === 0 && el.offsetHeight === 0) return;
      // 正文被页级内容（全库搜索结果）替换时没有"文档"可搜 —— 让位给浏览器原生查找
      if (bodySlot) return;
      // 带选区种子（2026-10-15）：直接写入并立即查找；不带则维持「展开后预填 highlightQuery」
      const seed = (event as CustomEvent<DocFindOpenDetail>).detail?.query ?? '';
      setFindOpen(true);
      if (seed.trim()) applyFindSeed(seed);
    };
    window.addEventListener(DOC_FIND_OPEN_EVENT, handler);
    return () => window.removeEventListener(DOC_FIND_OPEN_EVENT, handler);
  }, [applyFindSeed, bodySlot]);

  /**
   * 查找栏展开时聚焦输入框，并在输入为空时**预填当前生效词**（外部高亮词可直接续用 / 清除）。
   * 用 findSeededRef 保证「每次展开只做一次」——否则输入过程中本 effect 会反复全选输入框。
   */
  useEffect(() => {
    if (!findOpen) {
      findSeededRef.current = false;
      return;
    }
    if (findSeededRef.current) return;
    findSeededRef.current = true;
    const frame = window.requestAnimationFrame(() => {
      const input = findInputRef.current;
      if (!input) return;
      const seeded = clampFindQuery(highlightQuery ?? '').value;
      if (seeded) {
        setFindDraft(seeded);
        setFindApplied(seeded);
        // 预填即代表「用户正在查找」：必须同时恢复高亮开关，否则「先点取消高亮、再打开查找框」
        // 会让核心 effect 走 else 分支把计数清零 ⇒ 正文里明明有该词却显示「未找到」（实测复现）
        setHighlightEnabled(true);
      }
      input.focus();
      input.select();
    });
    return () => window.cancelAnimationFrame(frame);
  }, [findOpen, highlightQuery]);

  /** 从实际渲染的标题生成当前文档大纲，普通抽屉也保留折叠入口。 */
  const collectOutlineHeadings = useCallback((): void => {
    // 命中片段只用于回源失败时保底阅读，不代表完整文档结构，不能据此生成大纲。
    if (content === null) {
      setOutlineHeadings([]);
      return;
    }
    const root = bodyRef.current?.querySelector<HTMLElement>('.ki-markdown--drawer');
    if (!root) {
      setOutlineHeadings([]);
      return;
    }
    const headings = Array.from(root.querySelectorAll<HTMLElement>('h1, h2, h3, h4, h5, h6'))
      .map((heading, index) => {
        const id = `ki-outline-${index}`;
        heading.dataset.kiOutlineTarget = id;
        return {
          id,
          level: Number(heading.tagName.slice(1)),
          label: heading.textContent?.trim() ?? '',
        };
      })
      .filter((heading) => heading.label.length > 0);
    setOutlineHeadings(headings);
  }, [content]);

  useEffect(() => {
    const frame = window.requestAnimationFrame(collectOutlineHeadings);
    return () => window.cancelAnimationFrame(frame);
  // 全屏切换会重建正文容器；重新为新 DOM 标记标题供大纲跳转使用。
  }, [collectOutlineHeadings, loading, fullscreen]);

  useEffect(() => {
    if (!targetAnchor || content === null || loading) return;
    const frame = window.requestAnimationFrame(() => {
      const body = bodyRef.current;
      const root = body?.querySelector<HTMLElement>('.ki-markdown--drawer');
      if (!body || !root) return;
      const blocks = findAnchorBlocks(root);
      const matches = blocks.filter((block) => block.anchor === targetAnchor);
      if (matches.length !== 1) {
        // ★ 常驻：失败原因需用户改操作（重新选位置 / 确认目标段落），不能被定时器吞掉。
        // 用 id 精准关闭上一条：同一 targetAnchor 变化时避免堆叠多条重复告警。
        if (anchorToastId.current !== null) toast.dismiss(anchorToastId.current);
        anchorToastId.current = toast.push({
          tone: 'danger',
          text: `${matches.length === 0 ? '目标段落已变化或不存在' : '目标段落不唯一，未自动定位'}。文档已打开，请重新选择位置。`,
          autoDismiss: false,
        });
        return;
      }
      // 定位成功：关掉上一条告警（若有）
      if (anchorToastId.current !== null) {
        toast.dismiss(anchorToastId.current);
        anchorToastId.current = null;
      }
      const element = matches[0].element;
      let details = element.closest('details');
      while (details) {
        details.open = true;
        details = details.parentElement?.closest('details') ?? null;
      }
      const top = body.scrollTop + element.getBoundingClientRect().top - body.getBoundingClientRect().top - 24;
      body.scrollTo({ top: Math.max(0, top), behavior: 'auto' });
      element.classList.add('ki-anchor-target');
      window.setTimeout(() => element.classList.remove('ki-anchor-target'), 2400);
    });
    return () => window.cancelAnimationFrame(frame);
  }, [targetAnchor, content, loading, fullscreen]);

  const updateOutlineCollapsed = useCallback((collapsed: boolean): void => {
    if (controlledOutlineCollapsed === undefined) setInternalOutlineCollapsed(collapsed);
    onOutlineCollapsedChange?.(collapsed);
  }, [controlledOutlineCollapsed, onOutlineCollapsedChange]);

  const scrollToOutlineHeading = useCallback((id: string): void => {
    const body = bodyRef.current;
    if (!body) return;
    const target = Array.from(body.querySelectorAll<HTMLElement>('[data-ki-outline-target]'))
      .find((heading) => heading.dataset.kiOutlineTarget === id);
    if (!target) return;
    const bodyRect = body.getBoundingClientRect();
    const targetRect = target.getBoundingClientRect();
    const top = body.scrollTop + targetRect.top - bodyRect.top - 20;
    body.scrollTo({ top: Math.max(0, top), behavior: 'smooth' });
  }, []);

  const updateFullscreen = useCallback((next: boolean): void => {
    // 必须在切换前记录：重建后 ref 已指向新节点，读不到旧位置
    savedScrollRef.current = bodyRef.current?.scrollTop ?? null;
    setReaderLinkSelection(null);
    setReaderLinkComposerOpen(false);
    setMoveOpen(false);
    setDeleteOpen(false);
    setWikiWritebackOpen(false);
    setEventLinkOpen(false);
    if (controlledFullscreen === undefined) setInternalFullscreen(next);
    updateOutlineCollapsed(!next);
    onFullscreenChange?.(next);
  }, [controlledFullscreen, onFullscreenChange, updateOutlineCollapsed]);

  useEffect(() => {
    if (content !== null || !fetcher) return;
    if (!group) {
      setError('无法定位完整文档');
      return;
    }
    setLoading(true);
    setError(null);
    setErrorTrash(null);
    fetcher(scope, group, module, member)
      .then((res) => {
        /*
         * 视图分支唯一命中时后端回填**来源库**：记下来给写路径用。
         * 深链/刷新恢复可能没带 `member`（URL 里就没有），此时若只把视图名传给
         * 编辑/移动/删除，后端一律按「视图不是库」拒绝 —— 而读这条链路其实已经
         * 告诉过我们这篇在哪个库，丢掉它等于让用户先切库再重开文档。
         */
        if (res.scope && res.scope !== scope) setResolvedScope(res.scope);
        // 回写判定随正文一起回来（后端按真实库算）；字段缺失 = 旧 daemon ⇒ 保持 null
        setWikiHint(res.wiki ?? null);
        setDocEvent(res.content ? (res.event ?? null) : null);
        // 档位也随正文回来：只在拿到正文时记录（失败态不提示档位，避免盖住真正的错误）
        if (res.content) setDocVisibility(res.visibility ?? null);
        if (res.content) setContent(res.content);
        else {
          const details = [res.error, res.hint]
            .filter((detail): detail is string => typeof detail === 'string' && detail.trim().length > 0)
            .join('；');
          setError(details || '未找到原文内容');
        }
      })
      /*
       * `body` 由 `getDocContent` 挂在 Error 上（其余 fetcher 可能没有）：
       * 有 `trash` 就说明这篇已进回收站，正文区要换成可恢复的提示而不是「重试」。
       */
      .catch((e: Error & { body?: { trash?: DocTrashHit } }) => {
        setError(e.message);
        setErrorTrash(e.body?.trash ?? null);
      })
      .finally(() => setLoading(false));
  }, [scope, module, group, member, content, fetcher, loadAttempt]);

  const retryLoad = useCallback((): void => {
    setContent(null);
    setError(null);
    setErrorTrash(null);
    setDocVisibility(null);
    setLoadAttempt((attempt) => attempt + 1);
  }, []);

  /**
   * 页面级刷新信号 → 重新拉取正文。ref 记住上一值以跳过首次挂载（挂载时取数 effect 已拉过）。
   * 不把信号直接塞进取数 effect 依赖：那条 effect 的闸门是 `content !== null`，
   * 必须先清空 content 才会重拉 —— 正好复用 retryLoad 的既有语义。
   */
  const lastReloadSignalRef = useRef(reloadSignal);
  useEffect(() => {
    if (reloadSignal === undefined || reloadSignal === lastReloadSignalRef.current) return;
    lastReloadSignalRef.current = reloadSignal;
    retryLoad();
  }, [reloadSignal, retryLoad]);

  /**
   * 跳到回收站（文档已被删除时唯一的出口）。
   *
   * 用路由跳转而不是 `location.assign`：`TrashPage` 读的是 `useScopeValue()`（context），
   * `setGlobalScope` 已经把它改成文档原本所在的库，SPA 内跳转即可落到正确的库；
   * 整页重载既丢当前页面状态，也把改造点变成了硬编码绝对路径
   * （部署带 base 前缀时会 404，且与本仓其余 6 个页面清一色用 `useNavigate` 不一致）。
   */
  const goTrash = useCallback((): void => {
    if (!errorTrash) return;
    setGlobalScope(errorTrash.scope);
    navigate('/governance/trash');
  }, [errorTrash, setGlobalScope, navigate]);

  /**
   * 生效查找词：用户输入优先（findApplied），否则回落到打开文档时带入的 highlightQuery
   * —— 外部链路（AI 引用片段 / 检索命中）的语义因此完全不变（J1/J2）。
   */
  const activeFindQuery = findApplied.trim() || highlightQuery?.trim() || '';

  /** 内容渲染后把生效查找词应用到 Markdown 文本节点，并自动定位首个命中。 */
  useEffect(() => {
    /** 复扫定时器（异步渲染可能丢掉 mark）：effect 重跑或卸载时一并清理 */
    const timers: number[] = [];
    const frame = window.requestAnimationFrame(() => {
      const body = bodyRef.current;
      const root = body?.querySelector<HTMLElement>('.ki-markdown--drawer');
      if (!body || !root) {
        setHighlightCount(0);
        setFindTruncated(false);
        return;
      }
      if (highlightEnabled && activeFindQuery) {
        // 用户主动查找用字面词表（对齐 Ctrl+F）；外部 highlightQuery 沿用检索口径（既有行为不变）
        const userTerms = findApplied.trim() ? buildFindTerms(findApplied) : undefined;
        const { count, truncated } = applyDocumentHighlights(root, activeFindQuery, { terms: userTerms });
        setHighlightCount(count);
        setFindTruncated(truncated);
        setHighlightIndex((current) => (count === 0 ? 0 : Math.min(current, count - 1)));
        if (count > 0) {
          window.requestAnimationFrame(() => {
            focusDocumentHighlight(body, Math.min(highlightIndex, count - 1), highlightScrollBehavior.current, autoScrollRef.current);
            highlightScrollBehavior.current = 'auto';
          });
        }
        for (const delay of DOC_HIGHLIGHT_RESCAN_DELAYS) {
          timers.push(window.setTimeout(() => {
            const liveBody = bodyRef.current;
            const liveRoot = liveBody?.querySelector<HTMLElement>('.ki-markdown--drawer');
            if (!liveBody || !liveRoot) return;
            if (liveBody.querySelectorAll(`mark.${DOC_HIGHLIGHT_CLASS}`).length >= count) return;
            const retry = applyDocumentHighlights(liveRoot, activeFindQuery, { terms: userTerms });
            setHighlightCount(retry.count);
            setFindTruncated(retry.truncated);
            setHighlightIndex((current) => (retry.count === 0 ? 0 : Math.min(current, retry.count - 1)));
            // 复扫会重建全部 mark（applyDocumentHighlights 先清后插），**连带丢掉 `--active` 标记** ——
            // 实测：打开文档 1.2s 后（第二次复扫）当前命中高亮消失且无人重标，用户只看到满篇同色 mark。
            // 这里补一次重标；`scroll=false` 保持"复扫不动视口"（用户可能已滚到别处阅读）。
            if (retry.count > 0) {
              focusDocumentHighlight(liveBody, Math.min(highlightIndex, retry.count - 1), 'auto', false);
            }
          }, delay));
        }
      } else {
        clearDocumentHighlights(root);
        setHighlightCount(0);
        setFindTruncated(false);
        setHighlightIndex(0);
      }
    });
    return () => {
      window.cancelAnimationFrame(frame);
      for (const timer of timers) window.clearTimeout(timer);
    };
  }, [displayedContent, loading, fullscreen, highlightEnabled, activeFindQuery]);

  /**
   * 当前命中变化时更新 active 状态并滚动到目标；顺带用 DOM 实数校正计数。
   * 校正方向只可能是「变小」：React 重渲染会丢掉手动插入的 mark（R4：计数必须等于可导航命中数）。
   */
  useEffect(() => {
    if (!highlightEnabled || highlightCount === 0) return;
    const frame = window.requestAnimationFrame(() => {
      const body = bodyRef.current;
      if (!body) return;
      const actual = focusDocumentHighlight(body, highlightIndex, highlightScrollBehavior.current, autoScrollRef.current);
      highlightScrollBehavior.current = 'auto';
      if (actual !== highlightCount) {
        setHighlightCount(actual);
        setHighlightIndex((current) => (actual === 0 ? 0 : Math.min(current, actual - 1)));
      }
    });
    return () => window.cancelAnimationFrame(frame);
  }, [highlightEnabled, highlightCount, highlightIndex, fullscreen]);

  const cancelHighlights = useCallback((): void => {
    highlightScrollBehavior.current = 'auto';
    setHighlightEnabled(false);
    setHighlightIndex(0);
    // 取消高亮同时清掉查找词：否则查找栏里还留着词、用户却看不到任何高亮
    setFindDraft('');
    setFindApplied('');
    setFindNotice('');
  }, []);

  const focusNextHighlight = useCallback((): void => {
    if (highlightCount === 0) return;
    autoScrollRef.current = true;
    highlightScrollBehavior.current = 'smooth';
    setHighlightIndex((current) => stepFindIndex(current, highlightCount, 1));
  }, [highlightCount]);

  /** 关闭查找栏：清空输入并回到「展开查找栏之前」的状态（外部词仍在则恢复外部高亮） */
  const closeFindBar = useCallback((): void => {
    window.clearTimeout(findDebounceRef.current);
    findDebounceRef.current = undefined;
    highlightScrollBehavior.current = 'auto';
    setFindOpen(false);
    setFindDraft('');
    setFindApplied('');
    setFindNotice('');
    /* 退出查找 = **清掉全部正文高亮**（原为 `setHighlightEnabled(Boolean(highlightQuery?.trim()))`）。
       原写法把开关回落成"打开文档时带的检索词"：若这篇文档是从检索结果点开的（带 highlightQuery），
       清空/退出后 `activeFindQuery` 又回落到那个词，高亮重新出现 —— 用户点「清空」发现高亮还在
       （2026-10-16 反馈）。清空与退出就应该是"全清"，不再区分高亮来自谁。 */
    setHighlightEnabled(false);
    setHighlightIndex(0);
  }, []);

  /**
   * 工具条放大镜**按下瞬间**抓到的选区种子。
   *
   * 为什么必须提前抓：点击按钮会让正文失焦，浏览器随即清除 DOM 选区 —— 若只在 click 里读
   * `window.getSelection()`，用户「选中文本 → 点放大镜」将永远拿不到内容（要么空栏、要么
   * 上一次的残留词）。capture 放在 onMouseDown，键盘触发（Enter/Space）走 click 兜底。
   */
  const pressedFindSeedRef = useRef('');

  const captureFindSelection = useCallback((): void => {
    pressedFindSeedRef.current = pickFindSeed(window.getSelection()?.toString() ?? '');
  }, []);

  const openFindBar = useCallback((event?: ReactMouseEvent<HTMLButtonElement>): void => {
    setFindOpen(true);
    // 2026-10-15 增量：与 Ctrl+F 同款 —— 有选中就把所选带入查找栏并立即查找；无选中只是展开
    //
    // ⚠️ 只用**鼠标触发**（clickCount ≥ 1）那次的捕获值：用户按下后把指针拖出按钮时 click 不
    // 触发、`pressedFindSeedRef` 会留下陈旧值；键盘（Enter/Space）触发时 clickCount 为 0，
    // 此时必须忽略残留、直接读当前选区 —— 否则会代入上一次的词（无选中时误填）。
    const fromPointer = (event?.detail ?? 0) > 0 ? pressedFindSeedRef.current : '';
    pressedFindSeedRef.current = '';
    const seed = fromPointer || pickFindSeed(window.getSelection()?.toString() ?? '');
    if (seed) applyFindSeed(seed);
  }, [applyFindSeed]);

  /** 查找词生效（防抖后统一落地）：逐键全量重算在大文档上明显迟滞（R8） */
  const commitFindQuery = useCallback((raw: string): void => {
    const { value, truncated } = clampFindQuery(raw);
    setFindNotice(truncated ? `查询最多 ${DOC_FIND_QUERY_MAX} 字符，已截断` : '');
    setFindApplied(value);
    // 用户主动查找：此后命中变化都该滚动（否则"搜了却停在原地"）
    if (value) autoScrollRef.current = true;
    highlightScrollBehavior.current = 'auto';
    if (value) setHighlightEnabled(true);
  }, []);

  const scheduleFind = useCallback((raw: string): void => {
    window.clearTimeout(findDebounceRef.current);
    findDebounceRef.current = window.setTimeout(() => {
      findDebounceRef.current = undefined;
      commitFindQuery(raw);
    }, DOC_FIND_DEBOUNCE_MS);
  }, [commitFindQuery]);

  const findPrev = useCallback((): void => {
    autoScrollRef.current = true;
    highlightScrollBehavior.current = 'smooth';
    setHighlightIndex((current) => stepFindIndex(current, highlightCount, -1));
  }, [highlightCount]);

  const findNext = useCallback((): void => {
    autoScrollRef.current = true;
    highlightScrollBehavior.current = 'smooth';
    setHighlightIndex((current) => stepFindIndex(current, highlightCount, 1));
  }, [highlightCount]);

  const handleFindChange = useCallback((event: ChangeEvent<HTMLInputElement>): void => {
    const raw = event.target.value;
    setFindDraft(raw);
    // IME 组词期间不重算：中文用户还在选词，此时搜索只会让命中数抖动（N8）
    if (findComposingRef.current) return;
    scheduleFind(raw);
  }, [scheduleFind]);

  const handleFindCompositionStart = useCallback((): void => {
    findComposingRef.current = true;
  }, []);

  const handleFindCompositionEnd = useCallback((event: ReactCompositionEvent<HTMLInputElement>): void => {
    findComposingRef.current = false;
    scheduleFind(event.currentTarget.value);
  }, [scheduleFind]);

  /**
   * 查找栏键盘闭环：Enter=下一个、Shift+Enter=上一个。
   *
   * **Esc 不在这里处理**：keydown 是 discrete 事件，React 会在本处理器内同步 flush 状态更新并
   * 重挂 window 监听器（新闭包里 findOpen 已是 false），事件随后冒泡到 window 时会走「关抽屉」分支
   * —— 表现为按一次 Esc 同时关掉查找栏与文档。统一交给 window 上的既有 ESC 处理器（单一入口）。
   */
  const handleFindKeyDown = useCallback((event: ReactKeyboardEvent<HTMLInputElement>): void => {
    if (event.key !== 'Enter') return;
    event.preventDefault();
    if (event.shiftKey) findPrev();
    else findNext();
  }, [findNext, findPrev]);

  const handleCopy = useCallback(async () => {
    if (!displayedContent) return;
    // 优先用 Clipboard API（需 HTTPS 或 localhost）；失败回退到 execCommand
    try {
      if (navigator.clipboard && window.isSecureContext) {
        await navigator.clipboard.writeText(displayedContent);
      } else {
        // fallback：旧版 textarea + execCommand（兼容非安全上下文）
        const ta = document.createElement('textarea');
        ta.value = displayedContent;
        ta.style.position = 'fixed';
        ta.style.opacity = '0';
        document.body.appendChild(ta);
        ta.select();
        document.execCommand('copy');
        document.body.removeChild(ta);
      }
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      // 失败：走统一提示出口（原为抽屉内独立提示条 2.5s 消失）。
      // ★ 常驻：失败原因需用户照做（手动选择文本后复制），2.5s 消失等于没告知。
      toast.push({
        tone: 'danger',
        text: '复制失败，请手动选择文本后复制',
        autoDismiss: false,
      });
    }
  }, [displayedContent]);

  /**
   * 下载当前正文为 `.md`（2026-11-13）。
   *
   * 三个刻意的取舍：
   * - **下载的就是屏幕上这份正文**（`displayedContent`），不重新向服务端要原文 ——
   *   与「复制」同源，避免"复制到的是片段、下载到的是全文"这种两套事实。
   * - **片段态在文件名上标注**：正文加载失败、只显示搜索命中片段时，名字带「-命中片段」，
   *   否则用户会把它当全文存档。
   * - **objectURL 必须释放**：不释放时每次下载都留一份 Blob 在内存里（大文档尤其明显）；
   *   但不能立刻释放 —— Safari 在 click 返回后还在读，延迟一拍更稳。
   */
  const handleDownload = useCallback((): void => {
    if (!displayedContent) return;
    const fileName = downloadFileName(module, showingFallback);
    let url = '';
    try {
      const blob = new Blob([displayedContent], { type: 'text/markdown;charset=utf-8' });
      url = URL.createObjectURL(blob);
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = fileName;
      anchor.rel = 'noopener';
      // 必须挂进文档再 click：Firefox 对游离节点的 `download` 不触发
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
    } catch {
      // ★ 常驻：失败原因给了替代方案（改用「复制」），用户需要读到并决定。
      toast.push({
        tone: 'danger',
        text: '下载失败：浏览器未能保存文件，请重试或改用「复制」',
        autoDismiss: false,
      });
    } finally {
      if (url) {
        const pending = url;
        window.setTimeout(() => URL.revokeObjectURL(pending), 1000);
      }
    }
  }, [displayedContent, module, showingFallback]);

  /** 暂存当前阅读页选区；只有点击“添加链接”后才打开跳转面板。 */
  const captureReaderSelection = useCallback((explicitAction = false): ReaderLinkSelection | null => {
    if (!editable || !group || content === null || editor.isOpen || readerLinkComposerOpen) return null;
    const root = bodyRef.current?.querySelector<HTMLElement>('.ki-markdown--drawer');
    const selected = window.getSelection();
    const text = selected?.toString().trim() ?? '';
    if (!root || !selected?.rangeCount || !text) {
      setReaderLinkSelection(null);
      if (explicitAction) showSelectionWarning('请先选中正文中的文字，再点击“添加链接”');
      return null;
    }
    const range = selected.getRangeAt(0);
    if (!root.contains(range.startContainer) || !root.contains(range.endContainer)) {
      setReaderLinkSelection(null);
      if (explicitAction) showSelectionWarning('请在正文中选中要添加链接的文字');
      return null;
    }
    const start = anchorBlock(range.startContainer);
    const end = anchorBlock(range.endContainer);
    if (!start || start !== end || !root.contains(start)) {
      setReaderLinkSelection(null);
      // 仅在「点击按钮校验」时报错；待选模式下用户拖选经过不合法区域属正常过程，静默等待
      if (explicitAction) showSelectionWarning('请只选中同一标题、段落、列表项或表格单元格中的文字');
      return null;
    }
    if (Array.from(start.querySelectorAll('a,code')).some((node) => range.intersectsNode(node))) {
      setReaderLinkSelection(null);
      if (explicitAction) showSelectionWarning('已有链接或代码中的文字，请使用“编辑文档”处理');
      return null;
    }
    const rect = range.getBoundingClientRect();
    const selection = { text, rect: { left: rect.left, top: rect.top, bottom: rect.bottom } };
    setReaderLinkSelection(selection);
    clearSelectionWarning();
    return selection;
  }, [clearSelectionWarning, content, editable, editor.isOpen, group, readerLinkComposerOpen, showSelectionWarning]);

  /**
   * 「添加链接」按钮（用户要求的新顺序：**先点按钮，再选片段**）：
   * ① 若已选好片段 → 直接打开设置面板（保留「先选后点」的顺手路径）；
   * ② 未选 → 进入待选模式（按钮高亮为「选择片段…」），随后在正文中选中片段即自动弹出面板；
   * ③ 待选模式下再点一次 → 取消。
   */
  /**
   * 只读判定（REQ-20261029-001 + REQ-20261104-003 / 005）。
   *
   * 内部按 scope 派生，5 个挂载点零改动（BrowsePage / SearchPage / DataSourcePage /
   * TasksPage / ChatPanel 各传一遍必漏）；与 `useScopeList` 共用 query key，
   * 全局 ScopeSelect 已预热 ⇒ 无额外请求。
   *
   * ★ 视图模式下 `scope` 是成员库名，而成员库通常**不在 `scopes[]` 里**
   *   （授权视图 ≠ 授权成员名），`useScopeReadonly` 查不到条目会回落 false
   *   → 只读库被显示成**可写**，用户能点编辑并提交，再由后端 409 打回。
   *   故必须补一条来自 `views[].memberMeta[].readonly` 的判定。
   *
   * 两个 hook 都必须**无条件调用**（不能写成 `a() || b()`，短路会让后一个 hook 时有时无）。
   */
  const topScope = useScopeValue();
  /*
   * ★ 两个 hook 的 scope 入参都必须是**真实库**（`docScope`）：
   *   - `useScopeReadonly` 拿 `data.scopes[].readonly`，视图名查不到 ⇒ 恒 false；
   *   - `useViewMemberReadonly(view, member)` 的第二个参数是**成员库**，
   *     早先这里传了导航 scope（视图模式下 = 视图名）⇒ 永远匹配不到 memberMeta。
   *   两处都错的效果是：视图里的只读成员被显示成可写，用户点进去提交才被 409 打回。
   *   单库模式 `docScope === scope`，与改造前完全等价。
   */
  const directReadonly = useScopeReadonly(docScope);
  const viewMemberReadonly = useViewMemberReadonly(topScope, docScope);
  const scopeReadonly = directReadonly || viewMemberReadonly;
  const directReadonlyReason = useScopeReadonlyReason(docScope);
  const viewMemberReadonlyReason = useViewMemberReadonlyReason(topScope, docScope);
  const scopeReadonlyReason = directReadonly ? directReadonlyReason : viewMemberReadonlyReason;
  const { isSuccess: scopeListReady } = useScopeList();
  const isScopeViewName = useIsViewName(scope);
  // 可安全用于写绑定的真实文档库：视图下 member / 正文回填 scope 优先；回退 scope 必须在 scopeList 就绪且确认非视图名后
  const resolvedDocScope = member || resolvedScope || (scopeListReady && !isScopeViewName ? scope : '');

  /*
   * 「AI 修复」入口（2026-12-11）：
   * - 只在文档正文提供（其它 MarkdownPreview 接入点不传这个 prop）；
   * - 写权限 + 非只读库 + 编辑器未打开时才给；未配置模型时按钮可见但禁用（fail-loud）；
   * - 修复流程 = 请求修正源码 → 三引擎本地校验（最多 3 轮）→ 重读正文比 revision →
   *   只替换目标块 → ki_sync_relation（沿用文档现有索引模式，原样回传 tags）。
   */
  const { can } = useAuth();
  const docTheme = useDocumentTheme();
  const { llmReady: aiReady, ackRequired } = useLlmAvailability();
  // 与对话面板同口径：未确认「知识库内容外发」时不允许把正文发给模型（后端也会 403 兜底）
  const aiDisclosureOk = !ackRequired;
  const diagramFix = useMemo<DiagramFixOptions | undefined>(() => {
    if (!editable || scopeReadonly || editor.isOpen || !can('knowledge.write') || !group) return undefined;
    return {
      enabled: aiReady && aiDisclosureOk,
      ...(aiReady && aiDisclosureOk ? {} : {
        disabledReason: aiReady
          ? '需先在 AI 对话面板确认「知识库内容外发」，才能用 AI 修复'
          : LLM_GATE_HINT,
      }),
      onFix: async ({ kind, source, error, onRound }) => {
        // 点击那一刻的正文作为基线：修复可能持续数秒，越晚取基线越能避免覆盖他人改动
        const base = await getEditableDocument(docScope, group, module);
        /*
         * tags 必须拿到才能写：ki_sync_relation 不传 tags 会清空文档标签。
         * 旧 daemon 的 `/api/doc/edit` 不返回该字段（undefined）——宁可中止，也不静默丢标签。
         */
        if (!Array.isArray(base.tags)) {
          return { ok: false, message: '当前服务端版本不支持回传文档标签，已取消写入（升级后重试）' };
        }
        const result = await runDiagramFix({
          kind,
          source,
          error,
          baseRevision: base.revision,
          tags: base.tags,
          requestFix: (request) => requestDiagramFix({
            scope: docScope,
            group,
            relation: module,
            ...request,
          }),
          validate: (candidate) => validateDiagramSource(kind, candidate, { dark: docTheme === 'dark' }),
          readDocument: () => getEditableDocument(docScope, group, module),
          apply: async ({ content, tags }) => {
            const applied = await kiSyncRelation({
              scope: docScope,
              // 根散文件的存储键是 `__root__`，但 MCP 写入口只认「Group 留空」——
              // 传保留键会被 executeSyncRelation 直接拒绝（"要写入根目录请留空 Group"）。
              group: group === '__root__' ? '' : group,
              relation: module,
              content,
              // 沿用文档现有索引模式：dense 文档写向量；fts-only（--no-vector 导入）不能被悄悄升级成 dense
              vector: base.indexMode !== 'fts',
              tags,
            });
            if (applied.ok === false) {
              throw new Error(String((applied as { error?: string }).error ?? '写入失败'));
            }
            return applied as Record<string, unknown>;
          },
          onRound,
        });
        if (!result.ok) return { ok: false, message: result.error };
        setContent(result.content);
        showSavedNotice(result.receipt);
        return { ok: true };
      },
    };
  }, [editable, scopeReadonly, editor.isOpen, can, group, module, docScope, docTheme, aiReady, aiDisclosureOk, setContent, showSavedNotice]);

  const openReaderLinkComposer = useCallback((): void => {
    // 只读库入口兜底（按钮已置灰；防键盘/程序触发）
    if (scopeReadonly) return;
    if (captureReaderSelection(true)) {
      setReaderLinkComposerOpen(true);
      setLinkArmed(false);
      return;
    }
    if (linkArmed) {
      setLinkArmed(false);
      clearSelectionWarning();
      return;
    }
    setLinkArmed(true);
    const cancelHint = inline && !fullscreen && Boolean(inlineSearch)
      ? '再点一次「⋯ → 添加链接」或按 Esc 可取消'
      : '再点一次按钮可取消';
    showSelectionWarning(`已进入「添加链接」模式：在正文中选中片段即自动弹出设置面板；${cancelHint}`);
  }, [captureReaderSelection, clearSelectionWarning, fullscreen, inline, inlineSearch, linkArmed, scopeReadonly, showSelectionWarning]);

  useEffect(() => {
    if (readerLinkComposerOpen || !editable || content === null || editor.isOpen) return;
    let timer: number | undefined;
    const handler = (): void => {
      window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        const captured = captureReaderSelection();
        // 待选模式：在正文中选中合法片段即自动打开设置面板（用户要求：不必再点一次按钮）
        if (captured && linkArmed) {
          setReaderLinkComposerOpen(true);
          setLinkArmed(false);
        }
      }, 100);
    };
    document.addEventListener('selectionchange', handler);
    return () => { window.clearTimeout(timer); document.removeEventListener('selectionchange', handler); };
  }, [captureReaderSelection, content, editable, editor.isOpen, linkArmed, readerLinkComposerOpen]);

  const openEditor = useCallback((): void => {
    // 只读库入口兜底（按钮已置灰；这里防键盘/程序触发、以及"面板已开时被设为只读"）
    if (scopeReadonly) return;
    setReaderLinkSelection(null);
    setReaderLinkComposerOpen(false);
    setLinkArmed(false);
    const selection = window.getSelection();
    const root = bodyRef.current?.querySelector('.ki-markdown--drawer');
    const selected = selection?.anchorNode && root?.contains(selection.anchorNode)
      ? selection.toString().trim() : '';
    if (!group) return;
    editor.open({
      /**
       * ★ `scope` 是导航值（视图模式下是视图名），编辑是写路径 —— `member` 必须是
       *   文档真实所属库（`docScope` = member → 读正文回填 → scope 逐级回落），
       *   否则后端读不到 `dataDir/<视图名>/` 只会回「加载失败：文档不存在」，
       *   保存更是直接 `VIEW_NOT_WRITABLE`。单库模式下三处回落都等于 `scope`，行为不变。
       */
      scope, member: docScope, group, relation: module, readerSelection: selected || undefined,
      onSaved: (next, result) => {
        setContent(next);
        const indexed = result.vectorStored ? '向量索引已更新'
          : result.fullTextUpdated ? '全文索引已更新' : '索引未变化';
        showSavedNotice(`文档已保存；${indexed}${result.warning ? `；${result.warning}` : ''}`);
      },
    });
  }, [docScope, editor, group, module, scope, scopeReadonly, showSavedNotice]);

  /** ESC 先退出全屏，再次按下才关闭文档；同时锁定底层页面滚动。 */
  useEffect(() => {
    const prev = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    const handler = (e: KeyboardEvent): void => {
      if (e.key !== 'Escape') return;
      if (eventLinkOpen || editor.isOpen || readerLinkComposerOpen || moveOpen || deleteOpen || blockOpen || wikiWritebackOpen) return;
      // 浮层最先关（⋯ 菜单排在查找栏之前）：否则一次 Esc 会连抽屉一起收掉
      if (overflowOpen) { setOverflowOpen(false); return; }
      // 查找栏优先：Esc 只关查找栏，再按一次才退全屏 / 关抽屉（Q3：三个 Esc 语义不能撞车）
      if (findOpen) { closeFindBar(); return; }
      // 待选模式优先退出，避免用户被留在「选择片段…」状态里
      if (linkArmed) { setLinkArmed(false); clearSelectionWarning(); return; }
      if (fullscreen) updateFullscreen(false);
      else onClose();
    };
    window.addEventListener('keydown', handler);
    return () => {
      document.body.style.overflow = prev;
      window.removeEventListener('keydown', handler);
    };
  }, [blockOpen, clearSelectionWarning, closeFindBar, deleteOpen, editor.isOpen, eventLinkOpen, findOpen, fullscreen, linkArmed, moveOpen, onClose, overflowOpen, readerLinkComposerOpen, updateFullscreen, wikiWritebackOpen]);

  /** 「⋯」菜单：点面板外关闭（与 ScopeSelect 同款做法；ESC 由上面的统一链处理） */
  useEffect(() => {
    if (!overflowOpen) return;
    const onDocumentClick = (event: MouseEvent): void => {
      if (overflowRef.current && !overflowRef.current.contains(event.target as Node)) setOverflowOpen(false);
    };
    document.addEventListener('click', onDocumentClick);
    return () => document.removeEventListener('click', onDocumentClick);
  }, [overflowOpen]);

  /** 正文滚动状态：驱动「回到顶部 / 滑到底部」按钮的可用态与显隐 */
  const [atTop, setAtTop] = useState(true);
  const [atBottom, setAtBottom] = useState(true);

  const syncScrollState = useCallback((): void => {
    const el = bodyRef.current;
    if (!el) return;
    const max = el.scrollHeight - el.clientHeight;
    setAtTop(el.scrollTop <= 2);
    // 内容不足一屏时 max<=0：视为同时处于顶与底，按钮组据此整体隐藏
    setAtBottom(max <= 2 || el.scrollTop >= max - 2);
  }, []);

  useEffect(() => {
    const el = bodyRef.current;
    if (!el) return;
    syncScrollState();
    el.addEventListener('scroll', syncScrollState, { passive: true });
    // 文档加载完成后（含图片 / Mermaid 撑高内容）与窗口尺寸变化时重新同步
    window.addEventListener('resize', syncScrollState);
    return () => {
      el.removeEventListener('scroll', syncScrollState);
      window.removeEventListener('resize', syncScrollState);
    };
    // fullscreen 切换会让正文容器换父节点并被重建，必须重新绑定到新元素
  }, [syncScrollState, displayedContent, loading, fullscreen]);

  /** 全屏切换后正文容器被重建，恢复到切换前的阅读位置（布局阶段同步执行，不闪回顶部） */
  useLayoutEffect(() => {
    const el = bodyRef.current;
    if (!el || savedScrollRef.current === null) return;
    el.scrollTop = savedScrollRef.current;
    savedScrollRef.current = null;
    syncScrollState();
  }, [fullscreen, syncScrollState]);

  const scrollToTop = useCallback((): void => {
    bodyRef.current?.scrollTo({ top: 0, behavior: 'smooth' });
  }, []);

  const scrollToBottom = useCallback((): void => {
    const el = bodyRef.current;
    if (el) el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
  }, []);

  /** 内容不足一屏时不渲染按钮，避免无意义的悬浮控件 */
  const scrollable = !(atTop && atBottom);

  /** 查找栏状态区：有词才显示；0 命中给「未找到 x」，否则给 `n/m`（R4：不允许静默） */
  const findStatusText = !activeFindQuery
    ? ''
    : highlightCount > 0
      ? formatFindCount(highlightIndex, highlightCount, findTruncated)
      : describeFindMiss(activeFindQuery);
  /** 查找提示：完整文案（进 title）与工具条内的短徽标（就地展开后空间有限） */
  const findNoticeText = findNotice || (findTruncated && highlightCount > 0 ? describeFindLimit(highlightCount) : '');
  const findNoticeBadge = findNotice
    ? `最多 ${DOC_FIND_QUERY_MAX} 字`
    : findTruncated && highlightCount > 0
      ? `仅前 ${highlightCount} 处`
      : '';

  /**
   * 文档导航（上一级 / 下一级），只在存在跳转历史时渲染。
   *
   * 两个位置共用同一份节点：**内联阅读态放在头部最左**（2026-10-16 一行化：占用原「文档内容」
   * 标签腾出的位置，符合"文档间移动在最外侧"的心智）；其余形态仍跟在标题右侧。
   */
  const hasNavHistory = Boolean((canGoBack && onBack) || (canGoForward && onForward));
  const navCluster = hasNavHistory ? (
    <div className="ki-drawer__nav">
      {canGoBack && onBack && (
        <button
          className="ki-drawer__back"
          onClick={onBack}
          title="返回上一级文档"
          type="button"
          aria-label="返回上一级文档"
        >
          {ICON_NAV_PREV}<span className="ki-drawer__back-label">上一级</span>
        </button>
      )}
      {canGoForward && onForward && (
        <button
          className="ki-drawer__forward"
          onClick={onForward}
          title="前进到下一级文档"
          type="button"
          aria-label="前进到下一级文档"
        >
          {ICON_NAV_NEXT}<span className="ki-drawer__forward-label">下一级</span>
        </button>
      )}
    </div>
  ) : null;

  /**
   * 内联一行头部（浏览页阅读区）是否启用 —— 由 `inlineSearch` 开启，见该 prop 注释。
   * 关掉时本组件头部与交互**完全保持改动前**：标题 + meta + 就地展开的查找栏。
   *
   * ⚠️ 必须排除全屏态：内联阅读**由同一个实例**进入全屏（`inline` 仍为 true），
   * 若只判 `inline`，全屏头部会被一并换成单行布局（标题消失、页级 Tag 与全库搜索框被带进全屏层）
   * —— 而全屏态的头部与动作条是既有形态，本次不改（执行护栏 #1）。
   */
  const inlineBarMode = inline && !fullscreen && Boolean(inlineSearch);
  /**
   * 搜索范围：`findOpen` 即「本文」（复用既有查找内核：高亮、计数、↑↓ 导航、Esc 退出），
   * 不另立状态机 —— 两套状态并存必然漂移。
   */
  const docSearchMode = inlineBarMode && findOpen;
  /**
   * 正文被页级内容（浏览页的全库搜索结果）替换时，一切依赖"当前文档"的动作都禁用：
   * 添加链接 / 编辑文档 / 复制原文 / 全屏阅读 / 正文宽度切换。
   *
   * 用户 2026-10-16 的方案：**头部保持不动、按钮变灰** —— 比"换一套页面工具栏"视觉连续得多，
   * 也诚实（此刻这些动作确实无处作用）。
   */
  const docActionsDisabled = Boolean(bodySlot);
  /**
   * 只读 scope 的**写类动作**禁用（REQ-20261029-001）。
   *
   * ⚠️ 不得把只读 OR 进 `docActionsDisabled`：后者还管「复制原文 / 全屏 / 居中铺满 /
   * 本文搜索」，复用会把"可读"一起关掉——只读 ≠ 不可读（验收 6）。
   * 作用范围仅「添加链接 / 编辑文档」（宽工具条 + 窄屏「⋯」菜单两版节点）。
   */
  const docWriteDisabled = docActionsDisabled || scopeReadonly;
  /**
   * 「回写 Wiki」按钮的可见性与可用性（2026-12-07）。
   *
   * - **可见**：该文档所属真实库配了 wiki 回写（`wiki.configured`，后端按真实库算）。
   *   未配置的库**根本不显示** —— 这不是权限问题，摆一个永远失败的按钮只会制造困惑。
   * - **禁用**：只读库 / 有草稿 / 结果态（正文不是这篇）—— 与「编辑文档」同一套 `docWriteDisabled`，
   *   另加 `editor.isOpen`（草稿未收口时 KB 正文不是用户眼前那份，回写会刷旧内容）。
   */
  const wikiWritebackAvailable = wikiHint?.configured === true;
  const wikiWritebackDisabled = docWriteDisabled || editor.isOpen;
  const wikiWritebackTitle = (): string => {
    if (scopeReadonly) return scopeReadonlyTitle(docScope, scopeReadonlyReason);
    if (docActionsDisabled) return '当前显示的是检索结果，没有可回写的正文';
    if (editor.isOpen) return '请先关闭编辑器再回写：编辑器里未保存的改动不会被写入 wiki';
    return '用知识库正文覆盖 wiki 里对应的 .md 文件（会丢弃 wiki 侧的手写内容）';
  };

  const canWriteKnowledge = can('knowledge.write');
  /** 「关联事件」入口门禁：写权限 + 单篇正文态 + 正文已加载 + 真实 group + 真实来源库已解析（弹窗内再按目标库判只读） */
  const eventLinkEntryDisabled =
    !canWriteKnowledge || docActionsDisabled || loading || content === null || !group || !resolvedDocScope;
  const eventLinkEntryTitle = ((): string => {
    if (!canWriteKnowledge) return '当前账号没有知识写权限（需要 knowledge.write）';
    if (docActionsDisabled) return '当前显示的是检索结果，请先打开一篇文档';
    if (loading || content === null) return '文档正文尚未加载完成';
    if (!group) return '无法确定文档所属 Group';
    if (!resolvedDocScope) return '正在确认文档所属库，请稍候';
    if (scopeReadonly) return '当前文档所在库只读：可跨库挂参考到未只读事件库（目标库只读时弹窗内会禁用确认）';
    return '将当前文档关联到事件（先选事件，再选参考文档或关联文档）';
  })();

  /**
   * 关联事件提交（在弹窗关闭后异步执行，回执走统一 Toast）：
   * - ref：addRefs 到事件所属真实库，跨库带 sourceScope，不改文档字段；
   * - member：addMembers 限同库（弹窗已禁跨库），成功后更新本地 docEvent 并回调 BrowsePage 刷新列表缓存。
   */
  const handleEventLinkSubmit = useCallback(async (payload: EventLinkSubmitPayload): Promise<void> => {
    try {
      if (payload.mode === 'ref') {
        const r = await addRefs(
          payload.eventScope,
          payload.eventId,
          [buildRefDocInput({ docScope: payload.docScope, eventScope: payload.eventScope, group: payload.group, name: payload.name })],
        );
        const spec = formatRefLinkReceipt(r);
        toast.push({ tone: spec.tone, text: spec.text, autoDismiss: spec.autoDismiss });
        return;
      }
      const r = await addMembers(
        payload.eventScope,
        payload.eventId,
        [buildMemberDocInput({ group: payload.group, name: payload.name })],
      );
      const spec = formatMemberLinkReceipt(r);
      toast.push({ tone: spec.tone, text: spec.text, autoDismiss: spec.autoDismiss });
      if (r.bound.length > 0) {
        setDocEvent({ id: payload.eventId, shortId: payload.eventShortId, title: payload.eventTitle });
        if (r.visibility?.mode) setDocVisibility(r.visibility.mode);
        onEventLinked?.({
          mode: 'member',
          eventScope: payload.eventScope,
          eventId: payload.eventId,
          eventShortId: payload.eventShortId,
          eventTitle: payload.eventTitle,
          boundCount: r.bound.length,
          group: payload.group,
          name: payload.name,
        });
      }
    } catch (err) {
      toast.push({
        tone: 'danger',
        text: `关联事件失败：${(err as Error).message || '请求未成功'}`,
        autoDismiss: false,
      });
    }
  }, [onEventLinked]);

  /*
   * 正文的资产基址必须**引用稳定**：它每次渲染新建对象会让 `MemoMarkdownPreview`
   * 的浅比较失效，等于没做隔离（点 ⋯ 依旧重渲染长正文）。
   */
  const markdownAssetBase = useMemo(
    () => (group ? { scope: docScope, group, ...(assetTrashDir ? { trashDir: assetTrashDir } : {}) } : undefined),
    [group, docScope, assetTrashDir],
  );

  const body = (
    <div
      className={`ki-drawer__body${fullscreen && !fullscreenWide ? ' ki-drawer__body--narrow' : ''}${bodySlot ? ' ki-drawer__body--slot' : ''}`}
      ref={bodyRef}
    >
      {/* bodySlot（页级内容，如全库搜索结果列表）优先：头部仍是本组件的形态，只有正文被替换 */}
      {bodySlot ?? (
        <>
      {/* 常驻状态说明（如「这是回收站快照」）：占文档流、不遮挡正文，也不随时间消失。
          ★ 与「临时反馈」的区别：这条说明的是「你正在看什么」，整个阅读期间都得在 ——
          属统一提示组件的**排除项**（不迁，迁了会被定时器吞掉）。 */}
      {notice ? <div className="ki-drawer__notice" role="note">{notice}</div> : null}
      {/* ★ 2026-12-09：原 5 条提示（savedNotice / selectionWarning / anchorWarning /
          copyFailed / downloadFailed）已迁至统一提示出口，`.ki-drawer__copy-failed` 随之退役。
          留档：原「回执与警告分色」是因成功回执套红色会被读成报错 —— 统一出口按 4 档
          语气色阶区分（success 绿 / danger 红），同一诉求已由新出口满足。 */}
      {loading ? (
        <div className="ki-drawer__status">
          <div className="ki-skeleton" style={{ width: '60%', height: 20, marginBottom: 10 }} />
          <div className="ki-skeleton" style={{ width: '100%', height: 14, marginBottom: 8 }} />
          <div className="ki-skeleton" style={{ width: '90%', height: 14, marginBottom: 8 }} />
          <div className="ki-skeleton" style={{ width: '75%', height: 14 }} />
        </div>
      ) : error && displayedContent === null ? (
        <div className="ki-drawer__status">
          <div className="ki-drawer__status-icon">⚠</div>
          {/* 已删除不是"加载失败"：改标题 + 给期限 + 给出口，用户才知道该做什么 */}
          <h3>{errorTrash ? '该文档已被删除' : '加载失败'}</h3>
          <p>{error}</p>
          {errorTrash && (
            <p className="ki-cell-sub">
              {errorTrash.scope}
              {errorTrash.group && errorTrash.group !== '__root__' ? ` · ${errorTrash.group}` : ''}
              {' · '}
              {formatTrashDeadline(errorTrash.expiresAt)}
            </p>
          )}
          <div style={{ display: 'flex', gap: 8, justifyContent: 'center', flexWrap: 'wrap' }}>
            {errorTrash && (
              <button className="ki-btn ki-btn--primary ki-btn--small" type="button" onClick={goTrash}>
                前往回收站
              </button>
            )}
            <button className="ki-btn ki-btn--secondary ki-btn--small" type="button" onClick={retryLoad}>
              重试
            </button>
          </div>
        </div>
      ) : displayedContent === null ? (
        <div className="ki-drawer__status">
          <div className="ki-drawer__status-icon">📄</div>
          <h3>无原文内容</h3>
          <p>该文档暂无可预览的原文</p>
        </div>
      ) : (
        <>
          {showingFallback && (
            <div className="ki-drawer__status" role="status" style={{ padding: '12px 16px' }}>
              <p>完整原文暂不可用（{error}），当前显示搜索命中片段。</p>
              {group && (
                <button className="ki-btn ki-btn--secondary ki-btn--small" type="button" onClick={retryLoad}>
                  重试加载全文
                </button>
              )}
            </div>
          )}
          <article className="ki-markdown ki-markdown--drawer" onMouseUp={() => { captureReaderSelection(); }} onKeyUp={() => { captureReaderSelection(); }}>
            <MemoMarkdownPreview
              text={displayedContent}
              /* 回收站：附件从条目目录的 assets 副本读（原位置可能已随组删除而不存在）。
                 scope 必须是**真实库**（`docScope`）：`/api/asset` 只认 `dataDir/<库名>`，
                 视图名会让正文里的图片全部 404（同族缺陷，与编辑/删除同一处来源）。 */
              assetBase={markdownAssetBase}
              onLocalLink={onLocalLink}
              diagramFix={showingFallback ? undefined : diagramFix}
            />
          </article>
        </>
      )}
        </>
      )}
    </div>
  );

  const foot = displayedContent ? (
    <footer className="ki-drawer__foot">
      <span className="ki-cell-sub">{(displayedContent.length / 1024).toFixed(1)} KB · Markdown</span>
    </footer>
  ) : null;

  /**
   * 身份行的 group 路径：可点时跳「知识目录」并定位本文档（REQ-20261211-001）。
   *
   * 根散文件（`__root__`）没有路径段、回收站又显式关闭 ⇒ 两者都退回纯文本，
   * 不额外写分支（`groupPathSegment` 已把根组归零，见 lib/rootGroup.ts）。
   * 视图上下文按 `navigationScope` 判（缺省 = scope），保证跳过去**仍是视图**：
   * 只给真实库会让顶栏悄悄切库（用户 2026-12-11 拍板：视图内跳转仍停在视图）。
   */
  const groupPath = groupPathSegment(group);
  const directoryHref = showDirectoryLink
    ? docDirectoryHref({ scope, module, group, member, navigationScope })
    : null;

  /**
   * 拖选守卫：在路径文字上按住拖动选字、松手落在链接上时，浏览器仍会触发一次 click，
   * 那一下会把用户从正文里拽走。选区起点在本链接内且非空 ⇒ 视为拖选，不导航。
   */
  const handleDirectoryClick = (event: ReactMouseEvent<HTMLAnchorElement>): void => {
    const selection = window.getSelection();
    if (!selection || selection.isCollapsed) return;
    const anchor = selection.anchorNode;
    if (anchor && event.currentTarget.contains(anchor)) event.preventDefault();
  };

  // ⋯ 菜单项节点（定义一次、按形态排顺序，避免两份 JSX 条件漂移）：非内联态保持原顺序；内联态按确认 ASCII 上段 link/wiki → 分隔线 → 管理动作，窄屏补位排最后不拆散上段
  const overflowLinkNode = editable && group && content !== null ? (
    <button
      type="button"
      role="menuitem"
      disabled={docWriteDisabled}
      aria-disabled={docWriteDisabled}
      className={`ki-drawer__overflow-item${inlineBarMode ? '' : ' ki-drawer__overflow-item--narrow'}${linkArmed ? ' ki-drawer__overflow-item--armed' : ''}`}
      onMouseDown={(event) => event.preventDefault()}
      onClick={() => { setOverflowOpen(false); openReaderLinkComposer(); }}
    >{linkArmed ? '选择片段…' : '添加链接'}</button>
  ) : null;
  const overflowWikiNode = wikiWritebackAvailable && group && content !== null ? (
    <button
      type="button"
      role="menuitem"
      disabled={wikiWritebackDisabled}
      aria-disabled={wikiWritebackDisabled}
      className={inlineBarMode ? 'ki-drawer__overflow-item' : 'ki-drawer__overflow-item ki-drawer__overflow-item--narrow'}
      title={wikiWritebackTitle()}
      onClick={() => { setOverflowOpen(false); setWikiWritebackOpen(true); }}
    >回写 Wiki</button>
  ) : null;
  const overflowEditNode = editable && group && content !== null ? (
    <button
      type="button"
      role="menuitem"
      disabled={docWriteDisabled}
      aria-disabled={docWriteDisabled}
      className="ki-drawer__overflow-item ki-drawer__overflow-item--narrow"
      onClick={() => { setOverflowOpen(false); openEditor(); }}
    >编辑文档</button>
  ) : null;
  const overflowCopyNode = displayedContent ? (
    <button
      type="button"
      role="menuitem"
      disabled={docActionsDisabled}
      className="ki-drawer__overflow-item ki-drawer__overflow-item--narrow"
      onClick={() => { setOverflowOpen(false); void handleCopy(); }}
    >{copied ? '已复制' : '复制'}</button>
  ) : null;
  const overflowDownloadNode = displayedContent ? (
    <button
      type="button"
      role="menuitem"
      disabled={docActionsDisabled}
      className="ki-drawer__overflow-item ki-drawer__overflow-item--narrow"
      onClick={() => { setOverflowOpen(false); handleDownload(); }}
    >下载</button>
  ) : null;
  const overflowManageNodes = (
    <>
      {editable && group && content !== null && onMoved && (
        <button
          type="button"
          role="menuitem"
          disabled={docWriteDisabled}
          aria-disabled={docWriteDisabled}
          className="ki-drawer__overflow-item"
          onClick={() => { setOverflowOpen(false); setMoveOpen(true); }}
        >移动</button>
      )}
      {editable && group && content !== null && onBlocked && !blocked && (
        <button
          type="button"
          role="menuitem"
          disabled={docActionsDisabled}
          aria-disabled={docActionsDisabled}
          className="ki-drawer__overflow-item"
          title="屏蔽这篇文档（不再出现在检索与列表；只读库同样可屏蔽本地黑名单元数据）"
          onClick={() => { setOverflowOpen(false); setBlockError(null); setBlockOpen(true); }}
        >屏蔽</button>
      )}
      {editable && group && content !== null && onDeleted && (
        <button
          type="button"
          role="menuitem"
          disabled={docWriteDisabled || editor.isOpen}
          aria-disabled={docWriteDisabled || editor.isOpen}
          className="ki-drawer__overflow-item ki-drawer__overflow-item--danger"
          onClick={() => { setOverflowOpen(false); setDeleteOpen(true); }}
        >删除</button>
      )}
    </>
  );

  /**
   * 「⋯」入口仅在菜单确实有内容时渲染：抽屉/全屏（非内联态）菜单里只有管理动作，
   * 调用方未传 editable / onMoved / onBlocked / onDeleted 时（如事件详情的只读抽屉）
   * 菜单恒为空 —— 留一个点了没东西的按钮只会让工具栏显得坏掉。
   * 内联态始终保留（固定收纳添加链接/回写 Wiki 与窄容器补位）。
   */
  const hasOverflowActions = inlineBarMode
    || (editable && group && content !== null && Boolean(onMoved || (onBlocked && !blocked) || onDeleted));

  return (
    <>
      {!inline && <div className="ki-drawer__scrim ki-drawer__scrim--show" onClick={onClose} />}
      <aside
        ref={drawerRef}
        className={`ki-drawer${fullscreen ? ' ki-drawer--fullscreen' : ''}${inline ? ' ki-drawer--inline' : ''}`}
        /* 调用方指定宽度时覆盖 70vw 默认值；夹 max-width 防止窄屏溢出（全屏 / 内联态不覆盖） */
        style={width && !fullscreen && !inline ? { width, maxWidth: '100vw' } : undefined}
        role={inline ? undefined : 'dialog'}
        aria-modal={inline ? undefined : true}
        aria-label="原文查看"
        /* 当前正文的文档身份：供「加入引用」在正文里划选时判定引用的是哪一篇
           （REQ-20261009-002 需求 B；消费方见 chat/ChatPanel.tsx 的划选监听） */
        data-ki-doc-group={group ?? ''}
        data-ki-doc-name={module}
      >
        {/* 头部 */}
        <header className={`ki-drawer__head${inlineBarMode ? ' ki-drawer__head--bar' : ''}`}>
          <button
            className="ki-drawer__close"
            onClick={onClose}
            title="收起 (ESC)"
            type="button"
            aria-label="收起"
          >
            {ICON_DRAWER_COLLAPSE}
          </button>
          {inlineBarMode ? (
            <>
              {/* ── 一行头部（浏览页阅读态，2026-10-16）─────────────────────────────
                  三段：**文档导航** │ 过滤 + 搜索 │ 文档动作。
                  文档身份标识（标题、scope、group 路径）**不在此渲染**：
                  - 头部因此从两行 126.5px（占阅读区 16%、且不随滚动消失）降为一行 55px；
                  - 身份改由**页头的路径行**（`${group} / ${module}`，见 BrowsePage 的 .ki-page-head）
                    与左栏目录选中态承担 —— 单行内放标题会把搜索框压到 ~80px 不可用
                    （用户 2026-10-16 先要求"最左显示标题"，实测拥挤后改为"取消标题、身份上移页头"）。 */}
              {navCluster}
              {inlineBar}
              {inlineSearch ? (
                <div
                  className={`ki-drawer__search${docSearchMode ? ' ki-drawer__search--doc' : ''}`}
                  role="search"
                  aria-label={docSearchMode ? '文档内查找' : '搜索全部文档'}
                >
                  {/* 输入框与其附属（absolute 的放大镜图标、同行的计数 / ↑↓）包一层**相对定位容器**：
                      图标必须相对**输入框**定位，而不是相对整个搜索组 ——
                      组里还有「全库|本文」与「清空」，相对组定位会把图标推出输入框
                      （2026-10-16 用户实测过同源的错位：✕ 叠到「清空」按钮上）。 */}
                  <div className="ki-drawer__search-field">
                  <span className="ki-drawer__search-icon" aria-hidden="true">
                    {docSearchMode ? ICON_SEARCH_DOC : ICON_SEARCH_GLOBAL}
                  </span>
                  {/* 同一个输入框承担两种范围：value/onChange/键盘行为随之切换，
                      不换 DOM —— 换 DOM 会在切换瞬间丢焦点。 */}
                  <input
                    ref={findInputRef}
                    className="ki-form-input ki-drawer__search-input"
                    type="text"
                    value={docSearchMode ? findDraft : inlineSearch.value}
                    onChange={docSearchMode ? handleFindChange : (event) => inlineSearch.onChange(event.target.value)}
                    onCompositionStart={docSearchMode ? handleFindCompositionStart : undefined}
                    onCompositionEnd={docSearchMode ? handleFindCompositionEnd : undefined}
                    onKeyDown={docSearchMode ? handleFindKeyDown : undefined}
                    placeholder={docSearchMode ? '本文档内查找…' : (inlineSearch.placeholder ?? '搜索全库文档…')}
                    aria-label={docSearchMode ? '在本文档内查找' : '搜索全部文档'}
                    autoComplete="off"
                    spellCheck={false}
                    /* 走查脚本据此判定当前范围；**不带** data-ki-drawer-find ——
                       AppShell 的 Ctrl+F 判定链靠它区分「直接聚焦」与「请查看器展开」，
                       本框要让 Ctrl+F 走后者（先切「本文」再聚焦），否则会在「全库」模式下被聚焦 */
                    data-ki-drawer-search={docSearchMode ? 'doc' : 'global'}
                  />
                  {docSearchMode ? (
                    <>
                      {findNoticeBadge && (
                        <span className="ki-drawer__find-notice" title={findNoticeText}>{findNoticeBadge}</span>
                      )}
                      <span className="ki-drawer__find-status" role="status" aria-live="polite">{findStatusText}</span>
                      <button
                        className="ki-drawer__find-btn"
                        type="button"
                        onClick={findPrev}
                        disabled={highlightCount === 0}
                        title="上一个命中（Shift+Enter）"
                        aria-label="上一个命中"
                      >↑</button>
                      <button
                        className="ki-drawer__find-btn"
                        type="button"
                        onClick={findNext}
                        disabled={highlightCount === 0}
                        title="下一个命中（Enter）"
                        aria-label="下一个命中"
                      >↓</button>
                      {/* 「本文」模式**不再渲染 ✕**（用户 2026-10-16）：退出由右侧「全库」分段或 Esc 完成，
                          同一处给两个出口反而让人犹豫点哪个 */}
                    </>
                  ) : null}
                  {/* 「全库」模式**不再渲染 ✕**（用户 2026-10-19）：与右侧常驻的「清空」按钮
                      职责重复（同一个动作两个出口），清空统一由「清空」承担 */}
                  </div>
                  {/* 范围分段：复用检索页「混合|全文」同款 .ki-segmented，不新造视觉语言。
                      「本文」= 既有文档内查找（含计数、↑↓、Esc 退出）；「全库」= 页面的结果列表。 */}
                  <div className="ki-segmented ki-drawer__search-mode" role="group" aria-label="搜索范围">
                    <button
                      type="button"
                      aria-pressed={!docSearchMode}
                      onClick={() => { if (findOpen) closeFindBar(); }}
                    >全库</button>
                    <button
                      type="button"
                      aria-pressed={docSearchMode}
                      /* 正文被页级内容替换时禁用：此刻没有"本文"可搜，能点开只会误导 */
                      disabled={docActionsDisabled}
                      /* 复用既有「放大镜」入口的全部行为：进入本文查找 + **带入正文所选**
                         （onMouseDown 抓选区 —— click 时正文已失焦、选区已被清除，2026-10-15 的既有口径） */
                      onMouseDown={captureFindSelection}
                      onClick={openFindBar}
                    >本文</button>
                  </div>
                  {/* 「清空」常驻在分段右侧（用户 2026-10-16：「永久增加，搜不搜索都显示」）。
                      **两个范围都清**：先退出文档内查找（连带清掉全部正文高亮），再清页面的检索词与标签。
                      为什么不再按模式二选一：本文模式的词在组件内、全库模式的词在页面，只清一边会留下
                      另一边的痕迹（先是"本文模式点了没反应"，后是"清空后高亮还在"，两次反馈同一根因）。 */}
                  {inlineSearch.onClear ? (
                    <button
                      className="ki-btn ki-btn--secondary ki-btn--small ki-drawer__search-clearall"
                      type="button"
                      onClick={() => {
                        closeFindBar();
                        inlineSearch.onClear?.();
                      }}
                      title="清空检索词、文档内查找与标签筛选"
                    >清空</button>
                  ) : null}
                </div>
              ) : null}
            </>
          ) : (
            <>
              <div className="ki-drawer__identity">
                <div className="ki-drawer__title-row">
                  <div className="ki-drawer__title" title={module}>{module}</div>
                  {navCluster}
                </div>
                <div className="ki-drawer__meta">
                  <span className="ki-badge ki-badge--kb" style={{ fontSize: 11 }}>{scope}</span>
                  {groupPath ? (
                    <>
                      <span className="ki-drawer__sep">·</span>
                      {/* 可点：回知识目录并定位本文档（REQ-20261211-001）。
                          用 <Link> 而不是 span+onClick：中键/右键"新标签页打开"等浏览器语义
                          由路由接管，深链接参数与浏览页读取侧同源（lib/docLocation.ts）。 */}
                      {directoryHref ? (
                        <Link
                          className="ki-drawer__path ki-drawer__path--link"
                          to={directoryHref}
                          title={`${groupPath} · 在知识目录中定位此文档`}
                          aria-label={`在知识目录中定位此文档：${groupPath} / ${module}`}
                          onClick={handleDirectoryClick}
                        >{groupPath}</Link>
                      ) : (
                        <span className="ki-drawer__path">{groupPath}</span>
                      )}
                    </>
                  ) : null}
                </div>
              </div>
              {fullscreen && fullscreenToolbar ? (
                <div className="ki-drawer__fs-toolbar">{fullscreenToolbar}</div>
              ) : null}
            </>
          )}
          <div className="ki-drawer__actions">
            {/* 全屏专属动作（如「AI 对话」开关）：REQ-20261009-002 —— 全屏层会盖住顶栏开关，
                面板未打开时用户在全屏中没有任何 AI 入口 */}
            {fullscreen ? fullscreenActions : null}
            {/* ── 内联一行头部（浏览页阅读态）：把页级动作（居中/铺满）排在动作区最前
                「文档内查找」的入口已交给搜索框右侧的「全库|本文」分段，这里不再渲染放大镜 /
                就地查找栏 —— 同一页出现两个查找入口会让「搜哪里」变得不可判定。 */}
            {inlineBarMode ? inlineActions : null}
            {/* 文档内查找：点放大镜**就地**展开为输入框（不新占一行，正文不被下推）；Ctrl+F 同样唤出。
                移动端没有 Ctrl 键，故保留这个可点入口。 */}
            {inlineBarMode ? null : findOpen ? (
              <div className="ki-drawer__findgroup" role="search" aria-label="文档内查找">
                <input
                  ref={findInputRef}
                  className="ki-drawer__find-input"
                  data-ki-drawer-find=""
                  type="text"
                  value={findDraft}
                  placeholder="本文档内查找…"
                  aria-label="在本文档内查找"
                  autoComplete="off"
                  spellCheck={false}
                  onChange={handleFindChange}
                  onCompositionStart={handleFindCompositionStart}
                  onCompositionEnd={handleFindCompositionEnd}
                  onKeyDown={handleFindKeyDown}
                />
                <span className="ki-drawer__find-status" role="status" aria-live="polite">{findStatusText}</span>
                {findNoticeBadge && (
                  <span className="ki-drawer__find-notice" title={findNoticeText}>{findNoticeBadge}</span>
                )}
                <button
                  className="ki-drawer__find-btn"
                  type="button"
                  onClick={findPrev}
                  disabled={highlightCount === 0}
                  title="上一个命中（Shift+Enter）"
                  aria-label="上一个命中"
                >↑</button>
                <button
                  className="ki-drawer__find-btn"
                  type="button"
                  onClick={findNext}
                  disabled={highlightCount === 0}
                  title="下一个命中（Enter）"
                  aria-label="下一个命中"
                >↓</button>
                <button
                  className="ki-drawer__find-btn ki-drawer__find-btn--close"
                  type="button"
                  onClick={closeFindBar}
                  title="关闭查找（Esc）"
                  aria-label="关闭查找"
                >✕</button>
              </div>
            ) : (
              <button
                className="ki-drawer__find-toggle"
                type="button"
                onMouseDown={captureFindSelection}
                onClick={openFindBar}
                title="在本文档内查找（选中文本会带入；Ctrl+F 同效）"
                aria-label="在本文档内查找"
              >
                {ICON_FIND}
              </button>
            )}
            {/* 全文命中导航：紧贴复制按钮左侧（用户反馈：原孤立在标题区右侧视觉割裂） */}
            {fullscreen && (
              <div className="ki-segmented ki-reader-width" role="group" aria-label="正文宽度">
                <button type="button" aria-pressed={!fullscreenWide} onClick={() => setFullscreenWide(false)}>
                  居中
                </button>
                <button type="button" aria-pressed={fullscreenWide} onClick={() => setFullscreenWide(true)}>
                  铺满
                </button>
              </div>
            )}
            {/* 查找栏展开时由查找栏承担同一套计数与导航，避免两条并排重复（REQ-20261014-002） */}
            {highlightEnabled && highlightCount > 0 && !findOpen && (
              <div className="ki-drawer__highlight" role="group" aria-label="全文命中导航">
                <span className="ki-drawer__highlight-count">{highlightIndex + 1}/{highlightCount}</span>
                <button
                  className="ki-drawer__highlight-btn"
                  type="button"
                  onClick={cancelHighlights}
                  title="取消正文高亮"
                >
                  取消高亮
                </button>
                <button
                  className="ki-drawer__highlight-btn"
                  type="button"
                  onClick={focusNextHighlight}
                  title="跳转到下一个命中"
                >
                  下一个命中
                </button>
              </div>
            )}
            {/* 这三个动作在**窄容器**下会收进右侧「⋯」菜单（同一批节点渲染两版，由容器宽度互斥显示）——
                它们各自带一个角色类名供 CSS 定位，状态类（--armed / --done）语义不变 */}
            {!inlineBarMode && editable && group && content !== null && (
              <button
                className={`ki-drawer__copy ki-drawer__copy--link${linkArmed ? ' ki-drawer__copy--armed' : ''}`}
                type="button"
                aria-pressed={linkArmed}
                disabled={docWriteDisabled}
                aria-disabled={docWriteDisabled}
                title={scopeReadonly ? scopeReadonlyTitle(docScope, scopeReadonlyReason) : (linkArmed ? '已进入添加链接模式：在正文中选中片段（再点一次取消）' : '点击后在正文中选中片段，自动弹出链接设置')}
                onMouseDown={(event) => event.preventDefault()}
                onClick={openReaderLinkComposer}
              >{linkArmed ? '选择片段…' : '添加链接'}</button>
            )}
            {editable && group && content !== null && (
              <button
                className="ki-drawer__copy ki-drawer__copy--edit"
                type="button"
                disabled={docWriteDisabled}
                aria-disabled={docWriteDisabled}
                title={scopeReadonly ? scopeReadonlyTitle(docScope, scopeReadonlyReason) : undefined}
                onClick={openEditor}
              >编辑文档</button>
            )}
            {/* 回写 Wiki（2026-12-07）：把这一篇的 KB 正文覆盖到 wiki 仓库的同名文件。
                ★ 只在**该库配了 wiki 回写**时渲染（未配置的库不该看到永远失败的按钮）；
                  与「编辑文档」共用写门禁，另加一条「编辑器开着时不许回写」——
                  那时 KB 正文 ≠ 用户眼前那份，写出去等于把旧内容刷进 wiki。 */}
            {!inlineBarMode && wikiWritebackAvailable && group && content !== null && (
              <button
                className="ki-drawer__copy ki-drawer__copy--wiki"
                type="button"
                disabled={wikiWritebackDisabled}
                aria-disabled={wikiWritebackDisabled}
                title={wikiWritebackTitle()}
                onClick={() => setWikiWritebackOpen(true)}
              >回写 Wiki</button>
            )}
            {displayedContent && (
              <button
                className={`ki-drawer__copy ki-drawer__copy--copy${copied ? ' ki-drawer__copy--done' : ''}`}
                disabled={docActionsDisabled}
                onClick={handleCopy}
                title="复制原文"
                type="button"
              >
                {copied ? '已复制' : '复制'}
              </button>
            )}
            {/* 下载正文为 .md（2026-11-13）：与「复制」同门禁（都是取内容，只读库也该能用），
                不与编辑/移动/删除共用写门禁。片段态在 title 与文件名上都说清楚。 */}
            {displayedContent && (
              <button
                className="ki-drawer__copy ki-drawer__copy--download"
                type="button"
                disabled={docActionsDisabled}
                /* title 不写具体文件名：实际名字经过净化与截断，写死一个可能对不上的名字
                   比不写更容易误导（如文档名含 `/` 时显示 `a/b.md`、实际存成 `a_b.md`）。 */
                title={docActionsDisabled
                  ? '当前显示的是检索结果，没有可下载的正文'
                  : showingFallback
                    ? '当前只载入了搜索命中片段，下载内容为片段（文件名会标注）'
                    : '下载为 Markdown（.md）'}
                onClick={handleDownload}
              >下载</button>
            )}
            {/* 内联一行头部专属「关联事件」入口（拍板 1A）：放在 ⋯ 左侧腾出的位置；抽屉/全屏不渲染 */}
            {inlineBarMode && (
              <button
                type="button"
                className="ki-drawer__copy ki-drawer__copy--event-link"
                disabled={eventLinkEntryDisabled}
                aria-disabled={eventLinkEntryDisabled}
                title={eventLinkEntryTitle}
                onClick={() => { setOverflowOpen(false); setEventLinkOpen(true); }}
              >关联事件</button>
            )}
            {/* 「⋯」更多动作入口：内联态常驻收纳添加链接/回写 Wiki，其余日常动作仍按窄容器互斥补位；
                非内联态仅当有管理动作时才渲染（无内容入口会变成空菜单） */}
            {hasOverflowActions && (
            <div className="ki-drawer__overflow" ref={overflowRef}>
              <button
                type="button"
                className="ki-drawer__copy ki-drawer__overflow-toggle"
                aria-haspopup="menu"
                aria-expanded={overflowOpen}
                onClick={() => setOverflowOpen((open) => !open)}
                title="更多文档动作"
                aria-label="更多文档动作"
              >⋯</button>
              {overflowOpen && (
                <div className="ki-drawer__overflow-menu" role="menu" aria-label="更多文档动作">
                  {inlineBarMode ? (
                    <>
                      {overflowLinkNode}
                      {overflowWikiNode}
                      {(overflowLinkNode || overflowWikiNode) && <div className="ki-drawer__overflow-sep" role="separator" />}
                      {overflowManageNodes}
                      <div className="ki-drawer__overflow-sep ki-drawer__overflow-item--narrow" role="separator" />
                      {overflowEditNode}
                      {overflowCopyNode}
                      {overflowDownloadNode}
                    </>
                  ) : (
                    <>
                      {overflowManageNodes}
                      <div className="ki-drawer__overflow-sep ki-drawer__overflow-item--narrow" role="separator" />
                      {overflowLinkNode}
                      {overflowEditNode}
                      {overflowWikiNode}
                      {overflowCopyNode}
                      {overflowDownloadNode}
                    </>
                  )}
                </div>
              )}
            </div>
            )}
            <button
              className="ki-drawer__fullscreen"
              disabled={docActionsDisabled}
              onClick={() => updateFullscreen(!fullscreen)}
              title={fullscreen ? '退出全屏' : '全屏查看'}
              type="button"
            >
              {fullscreen ? '⤢ 还原' : '⤢ 全屏'}
            </button>
          </div>
        </header>

        {/*
          已屏蔽状态条（REQ-20261210-002）：只由分类页「已屏蔽」的管理员阅读传入。
          屏蔽态必须一直可见，所以不给「关闭」；解除就地完成，不必回列表。
        */}
        {blocked ? (
          <div className="ki-drawer__blocked-bar" role="status">
            <span className="ki-drawer__blocked-icon" aria-hidden="true">⚠</span>
            <span className="ki-drawer__blocked-text">
              本篇已被屏蔽，不会出现在检索与列表中
              <span className="ki-drawer__blocked-reason">
                {' · 原因：'}{blocked.reason?.trim() ? blocked.reason : '未填写'}
              </span>
            </span>
            {onUnblock ? (
              <button
                type="button"
                className="ki-drawer__blocked-unblock"
                disabled={docActionsDisabled}
                title="解除屏蔽，恢复可检索（只读库同样可解除本地黑名单屏蔽）"
                onClick={() => onUnblock()}
              >解除屏蔽</button>
            ) : null}
          </div>
        ) : null}

        {/*
          「不可检索」提示条（2026-12-14）：只影响发现，不影响阅读 ——
          ki_search 搜不到、ki_group_list 列不出，但知道 Group + 名称仍能打开正文。
          必须常驻（不随滚动/时间消失）：用户要一直知道自己看到的是"搜不到但可读"的内容。
          与「已屏蔽」条共用结构、语气降一档（不是黑名单，别用警告色吓人）。
        */}
        {!blocked && docVisibility === 'hidden' ? (
          <div className="ki-drawer__blocked-bar ki-drawer__blocked-bar--unsearchable" role="status">
            <span className="ki-drawer__blocked-icon" aria-hidden="true">ℹ</span>
            <span className="ki-drawer__blocked-text">
              本篇为「不可检索」：<code>ki_search</code> / <code>ki_group_list</code> 取不到它；知道 Group 与名称仍可直接读取（页面查看不受影响）。
            </span>
          </div>
        ) : null}

        {outlineHeadings.length > 0 && (
          <DocumentOutline
            headings={outlineHeadings}
            collapsed={outlineCollapsed}
            onToggle={() => updateOutlineCollapsed(!outlineCollapsed)}
            onNavigate={scrollToOutlineHeading}
          />
        )}

        {fullscreen && fullscreenNavigation ? (
          <div className="ki-reader-workspace">
            {fullscreenNavigation}
            <div className="ki-reader-workspace__main">
              {body}
              {foot}
            </div>
          </div>
        ) : (
          <>
            {body}
            {foot}
          </>
        )}

        {/* 正文快速滚动：仅在正文超出一屏时出现，已在顶/底的一侧置灰 */}
        {displayedContent !== null && scrollable && (
          <div className="ki-scroll-nav" role="group" aria-label="正文快速滚动">
            <button
              type="button"
              className="ki-scroll-nav__btn"
              onClick={scrollToTop}
              disabled={atTop}
              title="回到顶部"
              aria-label="回到顶部"
            >
              {ICON_SCROLL_TOP}
            </button>
            <button
              type="button"
              className="ki-scroll-nav__btn"
              onClick={scrollToBottom}
              disabled={atBottom}
              title="滑到底部"
              aria-label="滑到底部"
            >
              {ICON_SCROLL_BOTTOM}
            </button>
          </div>
        )}
      </aside>
      {/* 两个 scope 分工：`scope` 走「搜目标文档」（视图下要**全视图**搜，收窄成成员库会漏），
          `docScope` 只给「加载/保存当前这篇」—— 视图模式下必须是成员库，否则读不到、存不了。 */}
      {readerLinkComposerOpen && readerLinkSelection && content !== null && group && (
        <ReaderLinkComposer
          scope={scope}
          docScope={docScope}
          group={group}
          relation={module}
          currentContent={content}
          selection={readerLinkSelection}
          onSaved={(next, result) => {
            setContent(next);
            setReaderLinkSelection(null);
            setReaderLinkComposerOpen(false);
            const indexed = result.vectorStored ? '向量索引已更新'
              : result.fullTextUpdated ? '全文索引已更新' : '索引未变化';
            showSavedNotice(`跳转链接已保存；${indexed}${result.warning ? `；${result.warning}` : ''}`);
          }}
          onPartialSaved={(next, warning) => { setContent(next); showSavedNotice(warning); }}
          onClose={() => { setReaderLinkSelection(null); setReaderLinkComposerOpen(false); window.getSelection()?.removeAllRanges(); }}
        />
      )}
      {/* 移动文档（REQ-20261112-002）：成功后由页面负责 URL / 目录 / 列表跟随。
          回执也由页面给（见 initialNotice）：本组件会因 group/relation 变化而重挂载，
          自己 setState 的那句会随旧实例一起丢掉。 */}
      {/* 移动是写路径：视图名会被后端拒（VIEW_NOT_WRITABLE），必须用文档真实所属库 */}
      {moveOpen && group && content !== null && onMoved && (
        <DocMoveDialog
          scope={docScope}
          group={group}
          relation={module}
          onClose={() => setMoveOpen(false)}
          onMoved={onMoved}
        />
      )}
      {/* 回写 Wiki（2026-12-07）：回执由本组件给（不重挂载，正文不变），
          文案点明写到哪 —— "成功"而不说落点的回执，用户没法自己核对。 */}
      {wikiWritebackOpen && group && content !== null && (
        <WikiWritebackDialog
          scope={docScope}
          group={group}
          relation={module}
          onClose={() => setWikiWritebackOpen(false)}
          /* 文案只说结果（用户要求）：完整落点已在确认弹窗里给出，
             回执再贴一遍长路径既啰嗦、又会把提示条撑到两行。
             `✓` 前缀与全站成功态一致（GroupPathSelect / TasksPage / ImportPage 同款）——
             淡绿底在白底上不抢眼，靠符号把语义从配色里解耦出来。 */
          onWritten={() => { showSavedNotice('✓ 回写成功'); }}
        />
      )}
      {/* 关联事件弹窗（仅浏览页内联阅读态；真实 group 与 resolvedDocScope 就绪后挂载） */}
      {inlineBarMode && eventLinkOpen && group && content !== null && resolvedDocScope && (
        <EventLinkModal
          navigationScope={topScope}
          memberScopes={memberScopes}
          docScope={resolvedDocScope}
          group={group}
          relation={module}
          currentEvent={docEvent}
          onClose={() => setEventLinkOpen(false)}
          onSubmit={(payload) => { void handleEventLinkSubmit(payload); }}
        />
      )}
      {/* 删除文档（2026-11-13）：成功与否都由页面接手 —— 删除成功会连这篇一起从列表消失，
          查看器不该自己猜"接下来显示什么"。 */}
      {/* 删除是写路径：视图名会被后端拒；用真实所属库，预检才拿得到 exists / 草稿状态 */}
      {blockOpen && group && content !== null && onBlocked && !blocked && (
        <div className="ki-overlay ki-overlay--show ki-overlay--front" role="presentation">
          <section
            className="ki-dialog ki-dialog--form"
            role="dialog"
            aria-modal="true"
            aria-labelledby="ki-doc-block-title"
            style={{ maxWidth: 440 }}
          >
            <header className="ki-dialog__head">
              <div>
                <h3 className="ki-dialog__title" id="ki-doc-block-title">屏蔽文档</h3>
                <p className="ki-dialog__sub">屏蔽后不会出现在检索与列表中，可在分类页「已屏蔽」解除</p>
              </div>
              <button
                type="button"
                className="ki-dialog__close"
                aria-label="关闭屏蔽弹窗"
                disabled={blockBusy}
                onClick={() => setBlockOpen(false)}
              >✕</button>
            </header>
            <div className="ki-dialog__body">
              <label className="ki-block-dialog__label" htmlFor="ki-doc-block-reason">屏蔽原因（可选）</label>
              <input
                id="ki-doc-block-reason"
                className="ki-form-input ki-block-dialog__input"
                type="text"
                value={blockReason}
                maxLength={200}
                disabled={blockBusy}
                placeholder="如：内容已过时 / 接口已迁移"
                onChange={(e) => setBlockReason(e.target.value)}
              />
              {blockError ? (
                <p className="ki-block-dialog__error" role="alert">{blockError}</p>
              ) : null}
            </div>
            <footer className="ki-dialog__foot">
              <button type="button" className="ki-btn ki-btn--secondary" disabled={blockBusy} onClick={() => setBlockOpen(false)}>取消</button>
              <button
                type="button"
                className="ki-btn ki-btn--danger"
                disabled={blockBusy}
                onClick={() => {
                  void (async () => {
                    setBlockBusy(true);
                    setBlockError(null);
                    try {
                      const trimmed = blockReason.trim();
                      const result = await blockDocument({
                        scope: docScope,
                        group,
                        relation: module,
                        ...(trimmed ? { reason: trimmed } : {}),
                      });
                      setBlockOpen(false);
                      setBlockReason('');
                      onBlocked?.(result);
                    } catch (err) {
                      const body = (err as { body?: { error?: string } }).body;
                      setBlockError(body?.error ?? (err as Error).message ?? '屏蔽失败');
                    } finally {
                      setBlockBusy(false);
                    }
                  })();
                }}
              >{blockBusy ? '屏蔽中…' : '确认屏蔽'}</button>
            </footer>
          </section>
        </div>
      )}

      {deleteOpen && group && content !== null && onDeleted && (
        <DocDeleteDialog
          scope={docScope}
          group={group}
          relation={module}
          onClose={() => setDeleteOpen(false)}
          onDeleted={onDeleted}
        />
      )}
    </>
  );
}
