/**
 * MarkdownPreview.tsx —— Markdown 渲染（marked 完整语法 + mermaid/PlantUML 图表 + 本地图片附件）
 *
 * - marked 渲染标题/列表/表格/代码块/引用/链接等 GFM 语法
 * - 代码块语法高亮（highlight.js，同步）：见 `lib/codeHighlight.ts`；未知语言 / mermaid /
 *   超阈值一律退回转义纯文本，**DOM 形状不变**（`pre > code.language-X` 是下游契约）
 * - ```mermaid 代码块渲染为图表（mermaid 动态加载，仅当文档含 mermaid 时才拉取 chunk）；
 *   图表配色跟随当前主题（暗色用 mermaid `dark` 主题），切换主题时按 `data-copy-text` 取回原文重绘
 * - ```plantuml / puml / uml 代码块渲染为图表，**带「图表 / 代码」切换**（与 mermaid 有意不同：
 *   PlantUML 图常含长串耗时与 SQL 标注，缩到容器宽后字很小，需要能随时切回源码对照）。
 *   引擎是纯前端 `@plantuml/core`（无 Java、不出网），懒加载与守卫见 `lib/plantuml.ts`
 * - 安全（渲染的是**导入的外部不可信 wiki**，故按不可信输入处理）：
 *   ① 丢弃文档中内嵌的原始 HTML（避免样式注入/XSS），仅白名单放行 `<img>`（只取 src/alt/title，
 *      其余属性含 on* 事件一律丢弃）
 *   ② **URL scheme 白名单**：marked v18 默认不净化 href/src，`[x](javascript:...)` 会产出点击即
 *      执行的 `<a>`（浏览器实测），`data:text/html,<script>` 同理 → 对 link 与 image 都做 scheme
 *      白名单，拦下的降级为纯文本 + 可见标记（fail-loud，不静默吞掉）
 * - 本地图片附件（REQ-20260904-001）：提供 assetBase 时，相对路径 src 重写为 `/api/asset` 路由寻址
 *   group 级 assets 目录；加载失败的图片替换为可见占位块（fail-loud：明确告知"图片未导入 + 路径"，
 *   而非静默破图或空白）
 */

import { memo, useEffect, useMemo, useRef, useState } from 'react';
import { Marked, Renderer, type Token, type TokenizerAndRendererExtension } from 'marked';
import { highlightCodeHtml } from '@/lib/codeHighlight';
import { pickPreferredIndex, usePreferredLang } from '@/lib/codeLangPreference';
import {
  classifyPlantumlSvg,
  isPlantumlLanguage,
  isSafePlantumlSvg,
  loadPlantuml,
  plantumlErrorDetail,
  plantumlFallbackNotice,
  renderPlantuml,
} from '@/lib/plantuml';
import {
  echartsErrorDetail,
  echartsFallbackNotice,
  echartsOptionError,
  isBlankEchartsSvg,
  isEchartsLanguage,
  isSafeEchartsSvg,
  loadEcharts,
  renderEchartsSvg,
} from '@/lib/echarts';
import { useDocumentTheme } from '@/lib/theme';
import { isLocalDocumentHref } from '@/lib/documentLinks';
import { deepLink, parseKiLink } from '@/lib/kiLinks';

/** 附件寻址上下文：提供时相对路径图片重写为 /api/asset 路由；缺省时保持原 src（如写入页预览） */
export interface AssetBase {
  scope: string;
  group: string;
  /**
   * 回收站条目目录名（可选）。
   *
   * 给了就从 `.trash/{group}/{trashDir}/assets` 读：文档删除时 group 的 assets 被整目录
   * 复制进条目目录，原位置可能已随组删除而不存在（回收站阅读器必须带它才看得到图）。
   */
  trashDir?: string;
}

/** HTML 属性转义（防 alt/src/title 中的引号破坏属性边界） */
function escapeAttr(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/** 代码文本转义：代码高亮前先确保不可信内容只能作为文本节点显示。 */
function escapeHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

/**
 * 代码块内容：优先语法高亮，不可用时退回转义纯文本。
 *
 * 只替换 `<code>` 的**内容**，不动外层结构 —— `pre > code.language-<lang>` 是两条既有契约：
 * ① mermaid 靠 `pre > code.language-mermaid` 定位并替换（见下方 effect）；
 * ② 复制按钮靠 `pre code` 的 `textContent` 取原文（高亮只插入 span，不新增可见文本，
 *    实测 10/10 面板 textContent 与原文逐字节一致）。
 */
function codeInnerHtml(text: string, language?: string): string {
  return highlightCodeHtml(text, language) ?? escapeHtml(text);
}

/** 复制代码时移除末尾全部 CR/LF（包括作者保留的末尾空行），避免终端粘贴后立即提交命令。 */
export function normalizeCodeForCopy(source: string): string {
  return source.replace(/[\r\n]+$/, '');
}

/** 是否为外部或不可寻址 URL（scheme / 协议相对 / posix 绝对路径）：保持原样不重写 */
export function isExternalOrAbsoluteUrl(url: string): boolean {
  return /^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(url) || url.startsWith('/');
}

// ─── URL scheme 白名单（XSS 防线）────────────────────────────

/** 链接放行的 scheme；无 scheme（相对路径 / 锚点 / 查询）也放行 */
const SAFE_LINK_SCHEMES = new Set(['http', 'https', 'mailto']);
/** 图片放行的 scheme；`data:` 单独处理（只允许 image/* 子类型，内联图片是合法用法） */
const SAFE_IMAGE_SCHEMES = new Set(['http', 'https']);

/**
 * 归一化后再判 scheme：去控制字符（含 \t\n，防 `java\tscript:` 绕过）与首尾空白，
 * 并解码数字实体（防 `java&#115;cript:` 绕过——浏览器解析属性值时会先解码实体）。
 */
function normalizeUrlForCheck(url: string): string {
  return url
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/&#x([0-9a-f]+);?/gi, (_m, h: string) => safeFromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);?/gi, (_m, d: string) => safeFromCodePoint(parseInt(d, 10)))
    .trim();
}

/** String.fromCodePoint 对越界值会抛 RangeError；畸形实体不应让整个渲染失败 */
function safeFromCodePoint(n: number): string {
  try {
    return Number.isFinite(n) ? String.fromCodePoint(n) : '';
  } catch {
    return '';
  }
}

/** 取归一化后的 scheme（小写）；无 scheme 返回 null */
export function schemeOf(url: string): string | null {
  const m = /^([a-z][a-z0-9+.-]*):/i.exec(normalizeUrlForCheck(url));
  return m ? m[1].toLowerCase() : null;
}

/**
 * 链接 URL 是否可安全渲染为 `<a href>`。
 *
 * 为何必须自己判：marked v18 默认**不净化** href，而 `renderer.link` 此前从未被覆盖 →
 * `[x](javascript:alert(1))` 会原样产出可点击执行的 `<a>`（浏览器实测：大小写混淆
 * `JaVaScRiPt:`、前导空白、`data:text/html,<script>` 均透出）。渲染对象是导入的外部 wiki，
 * 同源下可进而调 `/api/*` 与 `/mcp` 写操作篡改 KB → 构成存储型 XSS。
 *
 * 放行：http(s) / mailto / 无 scheme（相对路径、锚点、查询、协议相对 `//`）。
 * 拦截：javascript: data: vbscript: blob: file: 等一切非白名单 scheme。
 */
export function isSafeLinkUrl(url: string): boolean {
  const u = normalizeUrlForCheck(url);
  if (!u) return false;
  const s = schemeOf(u);
  return s === null || SAFE_LINK_SCHEMES.has(s);
}

/** 图片 src 是否可安全渲染：http(s) / 相对路径 / `data:image/*`；拦 javascript: 与 data:text/html */
export function isSafeImageSrc(url: string): boolean {
  const u = normalizeUrlForCheck(url);
  if (!u) return false;
  const s = schemeOf(u);
  if (s === null) return true;
  if (SAFE_IMAGE_SCHEMES.has(s)) return true;
  return s === 'data' && /^data:image\//i.test(u);
}

/** 被拦下的链接：保留可读文本 + 一个带诊断信息的可见标记（fail-loud，不静默吞掉） */
function blockedLinkMark(url: string): string {
  const s = schemeOf(url) ?? '(未知)';
  return `<span class="ki-link-blocked" role="note" title="已拦截不安全的链接协议 ${escapeAttr(s)}:；原文 ${escapeAttr(url)}">⚠</span>`;
}

/** 被拦下的图片：沿用附件缺失占位块的视觉语义（同类：“这里本该有图，但它不可用”） */
function blockedImageNotice(url: string, alt: string): string {
  const s = schemeOf(url) ?? '(未知)';
  const altPart = alt ? `<span class="ki-asset-missing__alt">（${escapeAttr(alt)}）</span>` : '';
  return `<span class="ki-asset-missing" role="note">`
    + `<span class="ki-asset-missing__icon">⚠</span>`
    + `<span class="ki-asset-missing__text">已拦截不安全的图片协议 ${escapeAttr(s)}: · ${escapeAttr(url)}</span>`
    + altPart
    + `</span>`;
}

/** 相对路径图片 → /api/asset 路由；外链与绝对路径原样返回 */
export function rewriteAssetSrc(href: string, base?: AssetBase): string {
  if (!base || !href || isExternalOrAbsoluteUrl(href)) return href;
  const qs = new URLSearchParams({ scope: base.scope, group: base.group, path: href });
  // 回收站阅读器：附件在条目目录的副本里；不带 trash 会去已删除的原位置找（必然 404）
  if (base.trashDir) qs.set('trash', base.trashDir);
  return `/api/asset?${qs.toString()}`;
}

/**
 * 渲染前预处理：图片 URL 中的空格 percent-encode。
 * marked 不把含空格的 URL 解析为图片（会降为字面文本，REQ 形态 2），编码后即可正常解析；
 * 仅作用于渲染输入，不改动 local KB 原文。
 * 保护边界：代码围栏内不编码（示例不改写）；尖括号 destination 不编码（marked 原生支持含空格）；
 * title 部分原样拼回（marked 要求引用前为真实空白，%20 不被识别，否则 title 被并入 href → 404）。
 */
export function encodeImageSpaces(md: string): string {
  return outsideCodeFences(md, (seg) =>
    seg.replace(/!\[([^\]]*)\]\(([^)]+)\)/g, (_m, alt: string, body: string) => {
      if (body.trim().startsWith('<')) return `![${alt}](${body})`;
      const t = /\s+(?:"[^"]*"|'[^']*'|\([^)]*\))\s*$/.exec(body);
      const url = t ? body.slice(0, t.index) : body;
      return `![${alt}](${url.replace(/ /g, '%20')}${t ? t[0] : ''})`;
    })
  );
}

/** 按代码围栏（``` / ~~~）切分，仅对围栏外文本执行改写（与导入侧 outsideCodeFences 同逻辑） */
function outsideCodeFences(md: string, rewrite: (seg: string) => string): string {
  const lines = md.split('\n');
  let inFence = false;
  let buf: string[] = [];
  const out: string[] = [];
  const flush = (): void => {
    if (buf.length > 0) {
      out.push(rewrite(buf.join('\n')));
      buf = [];
    }
  };
  for (const line of lines) {
    if (/^\s*(```|~~~)/.test(line)) {
      flush();
      inFence = !inFence;
      out.push(line);
      continue;
    }
    if (inFence) {
      out.push(line);
      continue;
    }
    buf.push(line);
  }
  flush();
  return out.join('\n');
}

/** 从 `<img>` 标签属性串中提取白名单属性值（带引号优先；无引号取到空白/`>` 为止） */
function extractAttr(attrs: string, name: string): string {
  const quoted = new RegExp(`\\s${name}\\s*=\\s*"([^"]*)"`, 'i').exec(attrs)
    ?? new RegExp(`\\s${name}\\s*=\\s*'([^']*)'`, 'i').exec(attrs);
  if (quoted) return quoted[1];
  const bare = new RegExp(`\\s${name}\\s*=\\s*([^\\s>]+)`, 'i').exec(attrs);
  return bare ? bare[1] : '';
}

interface SafeDetailsToken {
  type: string;
  raw: string;
  open: boolean;
  summaryTokens: Token[];
  bodyTokens: Token[];
}

interface MarkdownLine {
  start: number;
  end: number;
  text: string;
}

/** 拆出带源码偏移的行，供 details tokenizer 精确消费原文。 */
function markdownLines(source: string): MarkdownLine[] {
  const lines: MarkdownLine[] = [];
  let start = 0;
  while (start < source.length) {
    const newline = source.indexOf('\n', start);
    const end = newline < 0 ? source.length : newline + 1;
    const contentEnd = newline < 0 ? end : newline;
    lines.push({ start, end, text: source.slice(start, contentEnd).replace(/\r$/, '') });
    start = end;
  }
  return lines;
}

function fenceMarker(line: string): { char: '`' | '~'; length: number } | null {
  const match = /^ {0,3}(`{3,}|~{3,})/.exec(line);
  if (!match) return null;
  return { char: match[1][0] as '`' | '~', length: match[1].length };
}

function isFenceClose(line: string, fence: { char: '`' | '~'; length: number }): boolean {
  const match = /^ {0,3}(`+|~+)[ \t]*$/.exec(line);
  return Boolean(match && match[1][0] === fence.char && match[1].length >= fence.length);
}

const DETAILS_CLOSE_LINE = /^ {0,3}<\/details\s*>[ \t]*$/i;

function parseDetailsOpening(line: string): { attributes: string; summary?: string } | null {
  const match = /^ {0,3}<details\b([^>]*)>(.*)$/i.exec(line);
  if (!match) return null;
  const remainder = match[2].trim();
  if (!remainder) return { attributes: match[1] };
  const summary = /^<summary\b[^>]*>([\s\S]*?)<\/summary>$/i.exec(remainder);
  return summary ? { attributes: match[1], summary: summary[1] } : null;
}

function hasOpenAttribute(attributes: string): boolean {
  const attribute = /(?:^|\s)([^\s=/>]+)(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+))?/g;
  for (const match of attributes.matchAll(attribute)) {
    if (match[1].toLowerCase() === 'open') return true;
  }
  return false;
}

/** 将 GitHub 常见的 details 块收敛为安全 token；不透传其原始 HTML 属性。 */
function safeDetailsExtension(): TokenizerAndRendererExtension {
  return {
    name: 'kiSafeDetails',
    level: 'block',
    tokenizer(source) {
      const firstNewline = source.indexOf('\n');
      const firstContentEnd = firstNewline < 0 ? source.length : firstNewline;
      const first: MarkdownLine = {
        start: 0,
        end: firstNewline < 0 ? source.length : firstNewline + 1,
        text: source.slice(0, firstContentEnd).replace(/\r$/, ''),
      };
      const opening = parseDetailsOpening(first.text);
      if (!opening) return undefined;

      const lines = markdownLines(source);
      let depth = 1;
      let fence: { char: '`' | '~'; length: number } | null = null;
      let closing: MarkdownLine | undefined;
      for (const line of lines.slice(1)) {
        if (fence) {
          if (isFenceClose(line.text, fence)) fence = null;
          continue;
        }
        const marker = fenceMarker(line.text);
        if (marker) {
          fence = marker;
          continue;
        }
        if (parseDetailsOpening(line.text)) depth += 1;
        else if (DETAILS_CLOSE_LINE.test(line.text) && --depth === 0) {
          closing = line;
          break;
        }
      }
      // 不完整标签不生成控件；后续原始 HTML 仍由现有白名单策略处理。
      if (!closing) return undefined;

      const bodyStart = first.end;
      const bodyEnd = closing.start;
      const bodySource = source.slice(bodyStart, bodyEnd);
      let summary = opening.summary;
      let contentSource = bodySource;
      if (summary === undefined) {
        const bodyLines = markdownLines(bodySource);
        const summaryLine = bodyLines.find((line) => line.text.trim().length > 0);
        const summaryMatch = summaryLine && /^\s*<summary\b[^>]*>([\s\S]*?)<\/summary>\s*$/i.exec(summaryLine.text);
        if (summaryMatch && summaryLine) {
          summary = summaryMatch[1];
          contentSource = bodySource.slice(0, summaryLine.start) + bodySource.slice(summaryLine.end);
        }
      }
      summary ??= 'Details';
      const raw = source.slice(0, closing.end);

      return {
        type: 'kiSafeDetails',
        raw,
        open: hasOpenAttribute(opening.attributes),
        summaryTokens: this.lexer.inlineTokens(summary),
        bodyTokens: this.lexer.blockTokens(contentSource),
      };
    },
    renderer(token) {
      const details = token as SafeDetailsToken;
      const open = details.open ? ' open' : '';
      const summary = this.parser.parseInline(details.summaryTokens);
      const body = this.parser.parse(details.bodyTokens);
      return `<details${open}><summary>${summary}</summary>\n${body}</details>\n`;
    },
  };
}

// ─── 多语言代码块（VitePress `::: code-group` 容器）────────────────

/** 组内一个语言变体：标签（省略时取语言名）与源码原文 */
interface CodeGroupItem {
  lang: string;
  label: string;
  text: string;
}

interface CodeGroupToken {
  type: string;
  raw: string;
  items: CodeGroupItem[];
}

const CODE_GROUP_OPEN_LINE = /^ {0,3}:{3,}[ \t]*code-group[ \t]*(?:\n+|$)/;
/** 结束行（**只用于单行文本**，故不带 m 标志） */
const CODE_GROUP_CLOSE_LINE = /^ {0,3}:{3,}[ \t]*$/;
/** 组内每个代码块的 info string 尾部可写 `[显示名]`（VitePress 同款），其余 meta 不参与解析 */
const CODE_GROUP_LABEL = /\[([^\]]*)\][ \t]*$/;

/**
 * 找容器的结束行：**按行扫描并跳过围栏内部**。
 *
 * 不能用「正则在剩余文本里找第一个 `:::`」——代码块**内容**里出现 `:::` 行完全合法
 * （如示例里讲 VitePress 语法本身），那样会把围栏内的那行当成容器结束，整个容器随即降级为
 * 普通块（实测复现：`0 !== 1`）。safeDetailsExtension 早就用同一手法规避了同类问题。
 */
function findCodeGroupClose(source: string): { index: number; end: number } | null {
  let fence: { char: '`' | '~'; length: number } | null = null;
  for (const line of markdownLines(source)) {
    if (fence) {
      if (isFenceClose(line.text, fence)) fence = null;
      continue;
    }
    const marker = fenceMarker(line.text);
    if (marker) {
      fence = marker;
      continue;
    }
    if (CODE_GROUP_CLOSE_LINE.test(line.text)) return { index: line.start, end: line.end };
  }
  return null;
}

/** 组件的 id 前缀：模块级自增，保证同一页面多次渲染也不出现重复 id */
let codeGroupSeq = 0;
/** 图表块（PlantUML / ECharts）的 id 前缀，与 code-group 分开计数便于排查 */
let diagramSeq = 0;

/** 走「图表 / 代码」双面板的围栏种类（2026-11-12 起 mermaid 也并入，三种图形态一致） */
export type DiagramKind = 'plantuml' | 'echarts' | 'mermaid';

const DIAGRAM_PENDING_LABEL: Record<DiagramKind, string> = {
  plantuml: 'PlantUML 图表加载中…',
  echarts: 'ECharts 图表加载中…',
  mermaid: '图表加载中…',
};

/** mermaid 实例的最小契约（组件只用 render，不把整个 mermaid 类型包拉进来） */
interface MermaidApi {
  render(id: string, code: string): Promise<{ svg: string }>;
}

/** 围栏语言 → 图表种类（只认这三种） */
function diagramKindOf(language: string | undefined): DiagramKind | null {
  const lang = (language ?? '').trim().toLowerCase();
  if (!lang) return null;
  if (lang === 'mermaid') return 'mermaid';
  if (isPlantumlLanguage(lang)) return 'plantuml';
  if (isEchartsLanguage(lang)) return 'echarts';
  return null;
}

/**
 * 图表块（PlantUML / ECharts 共用）：工具条左侧是「图表 / 代码」标签组，右侧仍是常驻复制按钮。
 *
 * 为什么复用 code-group 的 DOM 契约（`data-ki-code-group` / `[data-ki-code-tab]` /
 * `[data-ki-code-panel]`）而不是另造一套切换逻辑：那一套已经实现了点击、←/→/Home/End、
 * `aria-selected` 与 `tabindex` 同步，另造一份必然在键盘与读屏行为上走偏。
 *
 * 面板 0 = 图表面板（先放"加载中"，渲染成功后替换成 SVG）；面板 1 = 代码面板（源码原文）。
 * **复制取代码面板**：复制内容永远是源码原文，与当前显示哪个面板无关。
 */
function diagramBlockHtml(text: string, language: string, kind: DiagramKind): string {
  const id = `ki-diagram-${++diagramSeq}`;
  const languageClass = ` class="language-${escapeAttr(language)}"`;
  const tabs = [
    { index: 0, label: '图表' },
    { index: 1, label: '代码' },
  ].map((tab) => `<button class="ki-code-tab" type="button" role="tab" id="${id}-tab-${tab.index}"`
    + ` aria-controls="${id}-panel-${tab.index}" aria-selected="${tab.index === 0}"`
    + ` tabindex="${tab.index === 0 ? 0 : -1}" data-ki-code-tab="${tab.index}"`
    + ` title="${tab.label}">${tab.label}</button>`).join('');
  return `<div class="ki-code-block ki-code-group ki-diagram ki-diagram--${kind}" data-ki-code-group`
    + ` data-ki-diagram="${kind}">`
    + '<div class="ki-code-block__bar">'
    + `<div class="ki-code-tabs" role="tablist" aria-label="图表与源码" data-ki-diagram-tabs>${tabs}</div>`
    + '<button class="ki-code-copy" type="button" data-ki-copy-code aria-label="复制代码">复制</button>'
    + '</div>'
    + '<div class="ki-code-panels">'
    + `<div class="ki-code-panel ki-diagram__panel" role="tabpanel" id="${id}-panel-0"`
    + ` aria-labelledby="${id}-tab-0" data-ki-code-panel="0">`
    + `<span class="ki-diagram__pending" data-ki-diagram-pending>${DIAGRAM_PENDING_LABEL[kind]}</span></div>`
    + `<div class="ki-code-panel" role="tabpanel" id="${id}-panel-1"`
    + ` aria-labelledby="${id}-tab-1" data-ki-code-panel="1" hidden>`
    + `<pre><code${languageClass}>${escapeHtml(text)}</code></pre></div>`
    + '</div>'
    + '<span class="ki-code-copy-status" aria-live="polite"></span>'
    + '</div>\n';
}

function readCodeToken(token: Token): { lang: string; text: string } {
  const code = token as Token & { lang?: string; text?: string };
  return { lang: code.lang ?? '', text: code.text ?? '' };
}

/**
 * 多语言代码块：`::: code-group` 容器内一串围栏代码块，渲染为一组可切换的 tab（默认展示第一个）。
 *
 * 三条降级硬约束（都返回 undefined，交回默认解析，整段退化为「段落 + 独立代码块」）：
 * ① **未闭合不消费** —— 没写结束的 `:::` 时不接管。AI 流式输出到一半正是此形态；这也让
 *    renderMarkdownBlocks 的 `complete` 判定自动保持正确（不产 token 就不会被误判为完整）。
 * ② **组内只允许代码块与空行** —— 出现其他块级内容即降级，保证正文不被吞掉。
 * ③ **有效语言块少于 2 个** —— 没有可切换的对象，按普通代码块渲染（空块与普通块同口径丢弃）。
 *
 * 安全：容器只重排「已有的代码块 token」，不引入任何新的原始 HTML 通路；标签与语言名一律转义。
 *
 * `preferredLang` = 读者在设置里选的首选语言：命中的那一项默认展开，没有则仍是第一个（不提示）。
 */
function codeGroupExtension(preferredLang = ''): TokenizerAndRendererExtension {
  return {
    name: 'kiCodeGroup',
    level: 'block',
    start(source) {
      const index = /^ {0,3}:{3,}[ \t]*code-group\b/m.exec(source)?.index;
      return index === undefined || index < 0 ? undefined : index;
    },
    tokenizer(source) {
      const opening = CODE_GROUP_OPEN_LINE.exec(source);
      if (!opening) return undefined;
      const rest = source.slice(opening[0].length);
      const closing = findCodeGroupClose(rest);
      if (!closing) return undefined;
      const body = rest.slice(0, closing.index);
      const tokens = this.lexer.blockTokens(body.trim(), []);
      if (!tokens.every((token) => token.type === 'code' || token.type === 'space')) return undefined;
      const items = tokens
        .filter((token) => token.type === 'code')
        .map((token) => {
          const { lang, text } = readCodeToken(token);
          const tagged = CODE_GROUP_LABEL.exec(lang.trim());
          const language = (tagged ? lang.trim().slice(0, tagged.index) : lang).trim().split(/\s+/)[0] ?? '';
          const label = (tagged?.[1] ?? '').trim() || language || '代码';
          return { lang: language, label, text };
        })
        .filter((item) => item.text.trim().length > 0);
      if (items.length < 2) return undefined;
      return { type: 'kiCodeGroup', raw: source.slice(0, opening[0].length + closing.end), items };
    },
    renderer(token) {
      const group = token as unknown as CodeGroupToken;
      const groupId = `ki-code-group-${++codeGroupSeq}`;
      // 默认选中项：命中读者首选语言的那一项，否则第一个（匹配规则见 codeLangPreference）
      const activeIndex = pickPreferredIndex(group.items, preferredLang);
      const tabs = group.items.map((item, index) =>
        `<button class="ki-code-tab" type="button" role="tab" id="${groupId}-tab-${index}"`
        + ` aria-controls="${groupId}-panel-${index}" aria-selected="${index === activeIndex}"`
        + ` tabindex="${index === activeIndex ? 0 : -1}" data-ki-code-tab="${index}"`
        + ` title="${escapeAttr(item.lang || item.label)}">${escapeHtml(item.label)}</button>`).join('');
      const panels = group.items.map((item, index) => {
        const languageClass = item.lang ? ` class="language-${escapeAttr(item.lang)}"` : '';
        return `<div class="ki-code-panel" role="tabpanel" id="${groupId}-panel-${index}"`
          + ` aria-labelledby="${groupId}-tab-${index}" data-ki-code-panel="${index}"${index === activeIndex ? '' : ' hidden'}>`
          + `<pre><code${languageClass}>${codeInnerHtml(item.text, item.lang)}</code></pre></div>`;
      }).join('');
      return '<div class="ki-code-block ki-code-group" data-ki-code-group>'
        + '<div class="ki-code-block__bar">'
        + `<div class="ki-code-tabs" role="tablist" aria-label="代码语言">${tabs}</div>`
        + '<button class="ki-code-copy" type="button" data-ki-copy-code aria-label="复制代码">复制</button>'
        + '</div>'
        + `<div class="ki-code-panels">${panels}</div>`
        + '<span class="ki-code-copy-status" aria-live="polite"></span>'
        + '</div>\n';
    },
  };
}

/**
 * 标题 id 的 slug（对齐 GitHub）：去标签 / 去实体、转小写、只留字母数字与 `-` `_`、空格转 `-`。
 *
 * 为什么按 GitHub 口径：文档（尤其 AI 生成的 wiki）里的目录锚点就是照这个规则写的，
 * `## 附录：命令速查与示例` → `#附录命令速查与示例`。中文标点（`、` `：`）一律去掉。
 */
export function headingSlug(text: string): string {
  return text
    .replace(/<[^>]*>/g, '')
    .replace(/&[a-z][a-z0-9]*;|&#x?[0-9a-f]+;/gi, ' ')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\p{M}\-_\s]/gu, '')
    .trim()
    .replace(/\s+/g, '-');
}

/**
 * 锚点匹配用的归一键：只保留字母数字（连空格、连字符、标点全去掉）。
 *
 * 为什么需要兜底：作者常把标题原文（含 `、` `：`）直接写进锚点 —— `#一、执行摘要` 与标题
 * `一、执行摘要` 的 GitHub slug（`一执行摘要`）并不相等，只按 id 精确匹配会漏。
 */
export function normalizeAnchorKey(text: string): string {
  return text
    .replace(/<[^>]*>/g, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]/gu, '');
}

/**
 * 构造渲染器：image/link 做 scheme 白名单 + src 重写；html 仅白名单放行 `<img>`，其余原生 HTML 丢弃。
 *
 * `highlight: false` 用于**流式渲染中尚未闭合的围栏**：那段代码每个 chunk 都会变，
 * 逐个 chunk 对"已累积的全部行"重新做语法高亮是纯浪费（1000 行块约 25ms/次 × 数百 chunk），
 * 且用户看到的是半行代码，上色没有意义。闭合后的那一帧再着色。
 */
function buildRenderer(base?: AssetBase, options?: { highlight?: boolean }) {
  const renderer = new Renderer();
  const inner = (text: string, language?: string): string =>
    options?.highlight === false ? escapeHtml(text) : codeInnerHtml(text, language);
  // 同一篇文档内重名标题的 id 去重序号（`简介` / `简介-1`）；每次 parse 都新建 renderer，天然按文档计。
  const headingIds = new Map<string, number>();
  /**
   * 标题一律带 id —— 正文里手写/生成的「目录」是 `[条目](#锚点)`，没有 id 就点不动
   * （marked v5 起移除 headerIds，v18 默认只输出 `<h2>文本</h2>`；实测见
   * `.debug/md-heading-anchor-no-jump-20261112/`）。
   */
  renderer.heading = function ({ tokens, depth, text }) {
    const inner = this.parser?.parseInline(tokens) ?? escapeHtml(text ?? '');
    const base = headingSlug(inner) || 'section';
    const seen = headingIds.get(base) ?? 0;
    headingIds.set(base, seen + 1);
    const id = seen === 0 ? base : `${base}-${seen}`;
    return `<h${depth} id="${escapeAttr(id)}">${inner}</h${depth}>\n`;
  };
  renderer.code = ({ text, lang }) => {
    // 空内容块（``` 立即闭合、或只有空白字符）不产出容器：否则只会渲染出"灰底空框 + 一个复制按钮"
    // （真机走查 2026-10-09 实测：整块 195px 高、除按钮外零内容像素，点复制得到空串）。
    if (!text.trim()) return '';
    const language = lang?.trim().split(/\s+/, 1)[0];
    // 图表围栏（mermaid / PlantUML / ECharts）走「图表 / 代码」双面板结构（见 diagramBlockHtml）。
    // 放在这里而不是另开 marked 扩展：它们本质仍是代码块，只是 DOM 里多一个会异步填充的面板。
    const kind = diagramKindOf(language);
    if (kind) return diagramBlockHtml(text, language ?? kind, kind);
    const languageClass = language ? ` class="language-${escapeAttr(language)}"` : '';
    // 顶部工具条（左语言名 / 右常驻复制按钮）。按钮此前是绝对定位浮层，靠容器 `padding-right: 72px` 让位——
    // 那条内边距作用于**整列高度**，按钮下方同样被占用，内容区与横向滚动条被永久挤窄（走查 2026-10-09）。
    return '<div class="ki-code-block">'
      + '<div class="ki-code-block__bar">'
      + `<span class="ki-code-lang">${language ? escapeHtml(language) : '代码'}</span>`
      + '<button class="ki-code-copy" type="button" data-ki-copy-code aria-label="复制代码">复制</button>'
      + '</div>'
      + `<pre><code${languageClass}>${inner(text, language)}</code></pre>`
      + '<span class="ki-code-copy-status" aria-live="polite"></span>'
      + '</div>\n';
  };
  renderer.image = ({ href, title, text }) => {
    const raw = href ?? '';
    // scheme 白名单：javascript: 在 <img src> 中虽不执行（实测），但仍拦下以免留下误导性死图；
    // data:image/* 是合法内联图片用法，放行
    if (!isSafeImageSrc(raw)) return blockedImageNotice(raw, text ?? '');
    const src = rewriteAssetSrc(raw, base);
    const t = title ? ` title="${escapeAttr(title)}"` : '';
    return `<img src="${escapeAttr(src)}" alt="${escapeAttr(text ?? '')}"${t}>`;
  };
  // 用 function 而非箭头函数：需要 this.parser.parseInline 渲染链接内嵌套格式（`[`code`](url)` 等），
  // 只用 token.text 会把内部 markdown 当字面文本输出
  renderer.link = function ({ href, title, tokens, text }) {
    const url = href ?? '';
    const inner = this.parser?.parseInline(tokens) ?? escapeAttr(text ?? '');
    if (url.startsWith('ki-link:')) {
      const target = parseKiLink(url);
      if (!target) return `${inner}${blockedLinkMark(url)}`;
      const destination = target.type === 'external' ? target.url : deepLink(target);
      const t = title ? ` title="${escapeAttr(title)}"` : '';
      return `<a class="ki-jump-link" href="${escapeAttr(destination)}" target="_blank" rel="noopener noreferrer"${t}>${inner}</a>`;
    }
    if (!isSafeLinkUrl(url)) return `${inner}${blockedLinkMark(url)}`;
    const t = title ? ` title="${escapeAttr(title)}"` : '';
    // 外部链接开新页并断 opener（防 window.opener 反向操控来源页）；站内相对链接不加 target
    const ext = /^(?:https?:)?\/\//i.test(url.trim()) ? ' target="_blank" rel="noopener noreferrer"' : '';
    return `<a href="${escapeAttr(url)}"${t}${ext}>${inner}</a>`;
  };
  renderer.html = ({ text }) => {
    // 块级 html token 可含多个标签（吃到空行为止）：遍历全部 <img> 逐个净化重建，
    // 避免多标签 token 因“整串锚定”不匹配而被整体丢弃（图片连占位块都不留）
    let out = '';
    for (const m of text.matchAll(/<img\b([^>]*?)\/?>/gi)) {
      const src = extractAttr(m[1], 'src');
      if (!src) continue;
      const alt = extractAttr(m[1], 'alt');
      const title = extractAttr(m[1], 'title');
      if (!isSafeImageSrc(src)) {
        out += blockedImageNotice(src, alt);
        continue;
      }
      const t = title ? ` title="${escapeAttr(title)}"` : '';
      out += `<img src="${escapeAttr(rewriteAssetSrc(src, base))}" alt="${escapeAttr(alt)}"${t}>`;
    }
    // 注：原生 HTML 的 `<a>` 不在白名单内，故被丢弃——这是**安全的**：marked 把
    // `<a href="javascript:x">文字</a>` 拆为 html token + text token + html token，丢标签后中间文字仍保留；
    // 整块级 html token 的情况下则连同文字一起丢（过度丢弃，但不构成注入面）。
    // 切勿在此重建 `<a>`：正则只能匹配开标签、拿不到标签文字，反而会用 href 充当文本并凭空多出链接。
    return out;
  };
  return renderer;
}

/** 渲染 Markdown 为 HTML 字符串（GFM：表格/删除线/任务列表；breaks 单换行转 <br>） */
export function renderMarkdownHtml(md: string, base?: AssetBase, preferredLang = ''): string {
  const parser = new Marked({ renderer: buildRenderer(base), gfm: true, breaks: true });
  parser.use({ extensions: [safeDetailsExtension(), codeGroupExtension(preferredLang)] });
  return parser.parse(encodeImageSpaces(md), { async: false }) as string;
}

/** A complete top-level Markdown token. Inline links are resolved by the full-document lexer. */
export interface MarkdownBlock {
  key: string;
  start: number;
  end: number;
  raw: string;
  references: string;
  html: string;
  complete: boolean;
}

/** Parse the whole document before rendering individual blocks; never split Markdown source. */
/**
 * 流式分块渲染（AI 对话链路用）。
 *
 * ⚠️ 已完成块的 html 复用判据只有 `raw` 与 `references`，**不含 `preferredLang`** ——
 * 调用方传入的偏好发生变化时必须传空 `previous`，否则会复用按旧偏好生成的 html，
 * 已渲染的多语言组不会跟着换默认语言。
 */
export function renderMarkdownBlocks(
  md: string,
  previous: readonly MarkdownBlock[] = [],
  preferredLang = '',
): MarkdownBlock[] {
  const parser = new Marked({ renderer: buildRenderer(), gfm: true, breaks: true });
  parser.use({ extensions: [safeDetailsExtension(), codeGroupExtension(preferredLang)] });
  // 未闭合 token 专用（按需创建）：同样的扩展与渲染器，只是代码块不做语法高亮
  let plainParser: Marked | null = null;
  const plain = (): Marked => {
    plainParser ??= (() => {
      const p = new Marked({ renderer: buildRenderer(undefined, { highlight: false }), gfm: true, breaks: true });
      p.use({ extensions: [safeDetailsExtension(), codeGroupExtension(preferredLang)] });
      return p;
    })();
    return plainParser;
  };
  const input = encodeImageSpaces(md).replace(/\r\n?|\r/g, '\n');
  // Preprocessing only expands image-path spaces and normalizes newlines. Preserve raw SSE offsets.
  const offsets: number[] = [];
  let original = 0;
  for (let i = 0; i < input.length;) {
    offsets[i] = original;
    if (md[original] === ' ' && input.slice(i, i + 3) === '%20') {
      offsets[i + 1] = original; offsets[i + 2] = original;
      i += 3; original += 1;
    } else if (md[original] === '\r' && input[i] === '\n') {
      i += 1; original += md[original + 1] === '\n' ? 2 : 1;
    } else { i += 1; original += 1; }
  }
  offsets[input.length] = md.length;
  const tokens = parser.lexer(input);
  const references = JSON.stringify(tokens.links);
  const cache = new Map(previous.map((b) => [b.key, b]));
  let cursor = 0;
  return tokens.map((token) => {
    const found = input.indexOf(token.raw, cursor);
    const startAt = found >= 0 ? found : cursor;
    const start = offsets[startAt] ?? md.length;
    cursor = startAt + token.raw.length;
    const key = `${start}:${token.type}`;
    const old = cache.get(key);
    const fence = /^ {0,3}(`{3,}|~{3,})/.exec(token.raw);
    const lines = token.raw.trimEnd().split('\n');
    const closing = fence && new RegExp(`^ {0,3}${fence[1][0]}{${fence[1].length},}[ \t]*$`);
    const complete = !fence || (lines.length > 1 && Boolean(closing?.test(lines[lines.length - 1])));
    // Reuse completed HTML so Mermaid/details DOM survives unrelated subsequent chunks.
    // 未闭合的 token（流式输出到一半的围栏）走 plain：不做语法高亮，闭合一帧再着色。
    const html = old?.raw === token.raw && old.references === references
      ? old.html : (complete ? parser.parser([token]) : plain().parser([token]));
    return { key, start, end: offsets[cursor] ?? md.length, raw: token.raw, references, html, complete };
  });
}

let mermaidPromise: Promise<typeof import('mermaid')> | null = null;
function loadMermaid(): Promise<typeof import('mermaid')> {
  mermaidPromise ??= import('mermaid');
  return mermaidPromise;
}

/**
 * mermaid 初始化参数（纯函数，便于单测锁定两条不可退让的约束）。
 *
 * ① **securityLevel 必须为 'strict'**（mermaid 默认值），**不得改成 'loose'**：
 *    源码实证（mermaid 11.16.1）三处均以 loose 为开关——
 *    - `mermaid.core.mjs` `else if (!isLooseSecurityLevel) DOMPurify.sanitize(...)`：loose 时**完全跳过净化**，
 *      原始 SVG 直接进 innerHTML（可含 foreignObject/事件属性）；
 *    - `setClickFun` / `setClickFunc` 开头均 `if (securityLevel !== 'loose') return`：loose 时
 *      `click A call fn()` 会绑定为活动 JS 回调（比 javascript: 链接更危险）。
 *    本组件渲染的是**导入的外部不可信 wiki**，故取 strict。
 *    代价：图表内 HTML 标签会被转义为文本、`click` 交互失效——知识 wiki 的图表只用于展示，可接受。
 *    注：'loose' 是前端初始脚手架提交（c56d68b「对齐 demo」）带入的，无注释/无测试锁定，非故意围栏。
 * ② **theme 跟随当前文档主题**：此前写死 `'default'`，暗色页里图表是浅底白卡，与周围正文割裂
 *    （与代码块高亮同一个"主题一致性"缺口，2026-10-20 一并修）。
 */
export function mermaidInitOptions(theme: 'light' | 'dark'): {
  startOnLoad: false;
  theme: 'default' | 'dark';
  securityLevel: 'strict';
  suppressErrorRendering: true;
} {
  return {
    startOnLoad: false,
    theme: theme === 'dark' ? 'dark' : 'default',
    securityLevel: 'strict',
    // 避免 Mermaid 解析失败时将错误图插入 document.body。
    suppressErrorRendering: true,
  };
}

/**
 * mermaid 输出是否"只有外壳、没有图元"。
 *
 * 语法成立但没有任何节点的图（如仅 `graph TD`）不会抛错，`mermaid.render` 返回的 svg 里
 * 只有装饰容器（`<style>`/`<defs>`/`<marker>`）与空 `<g>`——直接替换 `pre` 会留下
 * "空白框 + 复制按钮"，源码被静默吞掉（真机走查 2026-10-09 的空白块即此类形态）。
 * 判定为空白时保留源码块并给出可见提示（见 markMermaidFallback）。
 *
 * **实现修正 2026-10-13（实测）**：必须先剥离装饰容器 `<defs>` / `<marker>`，再判有无图形元素。
 * 旧实现直接对整份 svg 做黑名单匹配，被装饰容器误伤——mermaid 11.16.1 的空 flowchart 会输出
 * `<marker>`（内含 `path`/`polygon`/`circle`，且**不在 `<defs>` 内**，只剥 defs 仍会误判），
 * 于是旧判定对空图恒为 false：源码被替换成 16×16 的空白画布，正是本函数当初要消除的形态。
 * 8 个实测样本（空/非空 flowchart、graph、stateDiagram、sequenceDiagram、pie）上，
 * 剥离装饰后判定与人工判断完全一致。
 *
 * 用标签名判定而非解析 DOM：纯字符串可单测，且 `post`/`text-align` 等样式文本不含尖括号形式，不会误命中。
 */
export function isBlankMermaidSvg(svg: string): boolean {
  const withoutDecor = svg
    .replace(/<defs\b[\s\S]*?<\/defs>/gi, '')
    .replace(/<marker\b[\s\S]*?<\/marker>/gi, '');
  return !/<(?:path|rect|circle|ellipse|line|polyline|polygon|text|foreignObject|image)\b/i.test(withoutDecor);
}

/** mermaid 兜底提示的三种成因：语法失败 / 无图元 / 渲染资源加载失败 */
export type MermaidFallbackKind = 'failed' | 'blank' | 'unavailable';

/**
 * 兜底提示文案（纯函数便于单测）：label 是工具条上的短标记，title 是悬浮说明。
 *
 * 为何必须提示（走查 2026-10-13）：渲染失败此前是 `catch {}` **全静默** —— 用户只看到"图没出来"，
 * 无法区分"我的源码语法错了"与"产品坏了"。真实案例：AI 生成的节点文本内层写了裸引号
 * `YOU["你：写 YAML（spec "）"]` → mermaid 报 `Parse error on line 2`，页面与 console 均无反馈。
 * 口径沿用既有 fail-loud 先例（图片缺失的 `.ki-asset-missing` 占位块、被拦链接的 `⚠` 标记）：
 * 保留源码块 + 明说原因，而不是静默降级。
 */
export interface MermaidFallbackNotice {
  /** 工具条上的短标记 */
  label: string;
  /** 悬浮 / 读屏用的完整说明（桌面端快速查看；触屏与键盘用户走展开面板） */
  title: string;
  /** 展开面板：出了什么问题 */
  reason: string;
  /** 展开面板：怎么办（给出去路，而不是止于一句"失败"） */
  hint: string;
}

export function mermaidFallbackNotice(kind: MermaidFallbackKind, detail?: string): MermaidFallbackNotice {
  const build = (label: string, reason: string, hint: string): MermaidFallbackNotice => ({
    label, reason, hint, title: `${reason}。${hint}`,
  });
  if (kind === 'blank') {
    return build(
      '⚠ 图表内容为空',
      '源码里没有可渲染的节点（例如只写了 graph / flowchart 声明）',
      '已保留源码块；补上节点后重新打开即可正常渲染',
    );
  }
  if (kind === 'unavailable') {
    return build(
      '⚠ 图表渲染不可用',
      '图表渲染资源加载失败（mermaid 模块未能加载）',
      '已保留源码块；刷新页面可重试',
    );
  }
  return build(
    '⚠ 图表渲染失败',
    `图表源码有语法错误，未能渲染成图${detail ? `：${detail}` : ''}`,
    '已保留源码块；修正源码后重新打开即可正常渲染',
  );
}

/** mermaid 报错摘要：取首个非空行并限长（报错原文是多行箭头图，塞进 title / 日志没有信息量） */
export function mermaidErrorDetail(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  const firstLine = raw.split('\n').map((line) => line.trim()).find((line) => line.length > 0) ?? '未知错误';
  return firstLine.length > 160 ? `${firstLine.slice(0, 157)}…` : firstLine;
}

/**
 * mermaid 源码容错修复：把**标签字符串内层**未转义的裸引号换成 mermaid 实体 `#quot;`。
 *
 * 为何需要（2026-10-13 实测根因）：AI 生成的图表常在节点文本里直接写引号，如
 * `YOU["你：写 YAML（spec "）"]` —— mermaid 词法器在字符串中途遇到第二个 `"` 即判定字符串
 * 结束（实测报 `Parse error on line 2 ... got 'STR'`），整块图不渲染。mermaid 语法要求
 * 字符串内部的引号写 `#quot;`，故按"首次失败后修一次再重试"使用（合法源码不经过本函数重试）。
 *
 * 规则（保守：只动标签字符串，其余字节一律不改）：
 *  · 起点 = `[` `(` `{` `|` 后紧跟的 `"`（mermaid 的全部标签/文本容器）
 *  · 终点 = 起点之后第一个「后面紧跟 `]` `)` `}` `|` 或行尾」的 `"`
 *  · 只替换起点与终点之间的裸 `"`；标签未闭合（找不到终点）时本行原样返回
 *  · `%%` 注释行不处理
 *
 * 实测（2026-10-13）：对 6 类合法源码（含 `#quot;`、边标签 `|"是"|`、`(("圆"))`/`{"菱形"}`/
 * `(["胶囊"])` 形状、单行多节点、`%%` 注释 + `style` 行）输出与输入**逐字节相同**；仅对非法样例生效。
 */
export function repairMermaidLabelQuotes(src: string): string {
  return src.split('\n').map((line) => {
    if (line.trim().startsWith('%%')) return line;
    let out = '';
    let i = 0;
    while (i < line.length) {
      const ch = line[i];
      if ((ch === '[' || ch === '(' || ch === '{' || ch === '|') && line[i + 1] === '"') {
        const open = i + 1;
        let close = -1;
        for (let j = open + 1; j < line.length; j += 1) {
          if (line[j] !== '"') continue;
          const next = line[j + 1];
          if (next === undefined || next === ']' || next === ')' || next === '}' || next === '|') {
            close = j;
            break;
          }
        }
        // 标签未闭合：本行原样保留，交由渲染失败分支给出可见提示
        if (close < 0) { out += line.slice(i); return out; }
        out += `${ch}"${line.slice(open + 1, close).replace(/"/g, '#quot;')}"`;
        i = close + 1;
        continue;
      }
      out += ch;
      i += 1;
    }
    return out;
  }).join('\n');
}

/**
 * 在代码块工具条上标注兜底原因（幂等：同一块只标一次）。
 *
 * 标记是 `<button>` 而非 `<span title>`：详情**不能只靠 hover** —— 触屏没有 hover、键盘用户
 * 也拿不到 title（走查 2026-10-13 的待办）。点击 / 回车展开面板，面板贴在工具条下方
 * （比源码块之后更贴近触发点）。复制按钮位置不动（标记插在它左侧）。
 * 三种图（mermaid / PlantUML / ECharts）共用本函数，文案由调用方给。
 */
function markBlockFallback(block: HTMLElement, notice: DiagramNotice): void {
  if (block.querySelector('.ki-code-warn')) return;
  const panelId = `ki-code-warn-${Math.random().toString(36).slice(2, 8)}`;

  const panel = document.createElement('p');
  panel.className = 'ki-code-warn-detail';
  panel.id = panelId;
  panel.hidden = true;
  const reason = document.createElement('span');
  reason.className = 'ki-code-warn-detail__reason';
  reason.textContent = notice.reason;
  const hint = document.createElement('span');
  hint.className = 'ki-code-warn-detail__hint';
  hint.textContent = notice.hint;
  panel.append(reason, hint);

  const warn = document.createElement('button');
  warn.type = 'button';
  warn.className = 'ki-code-warn';
  warn.textContent = notice.label;
  warn.title = notice.title; // 桌面端可 hover 速览；点击展开则触屏 / 键盘同样可见
  warn.setAttribute('aria-expanded', 'false');
  warn.setAttribute('aria-controls', panelId);
  warn.addEventListener('click', () => {
    const expand = panel.hidden;
    panel.hidden = !expand;
    warn.setAttribute('aria-expanded', String(expand));
  });

  const bar = block.querySelector<HTMLElement>('.ki-code-block__bar');
  const copy = bar?.querySelector<HTMLElement>('.ki-code-copy');
  if (bar) {
    if (copy) bar.insertBefore(warn, copy);
    else bar.appendChild(warn);
    bar.after(panel);
    return;
  }
  block.append(warn, panel);
}

/** 图表兜底提示（PlantUML / ECharts 的 notice 结构一致，统一走一个标记组件） */
interface DiagramNotice {
  label: string;
  title: string;
  reason: string;
  hint: string;
}

/**
 * 「AI 修复」入口（2026-12-11）：只有文档正文（ModuleDrawer）传入。
 *
 * 组件只负责按钮与三态展示，修复流程（请求 → 校验 → 应用）由调用方注入 ——
 * 这样对话回答 / 写页预览等没有 KB 归属的场景天然不会出现这个按钮。
 */
export interface DiagramFixOptions {
  /** false = 按钮可见但禁用（如未配置模型），title 说明原因 */
  enabled: boolean;
  disabledReason?: string;
  onFix: (request: {
    kind: DiagramKind;
    source: string;
    error: string;
    onRound: (round: number) => void;
  }) => Promise<{ ok: boolean; message?: string }>;
}

/** 只有"源码写错"类失败才值得让 AI 修：引擎不可用 / 输出被拦 / 空图不提供入口 */
function isFixableNotice(label: string): boolean {
  return label === '⚠ 图表渲染失败'
    || label === '⚠ PlantUML 渲染失败'
    || label === '⚠ PlantUML 语法错误'
    || label === '⚠ 配置不是合法 JSON';
}

/** 在失败块的工具条上挂「AI 修复」按钮（位于 ⚠ 标记与复制之间） */
function attachFixButton(block: HTMLElement, notice: DiagramNotice, fix: DiagramFixOptions): void {
  if (block.querySelector('.ki-code-fix')) return;
  const kind = (block.dataset.kiDiagram as DiagramKind | undefined) ?? 'plantuml';
  const source = block.querySelector<HTMLElement>('[data-ki-code-panel="1"] pre code')?.textContent ?? '';
  if (!source.trim()) return;

  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'ki-code-fix';
  button.textContent = 'AI 修复';
  if (!fix.enabled) {
    button.disabled = true;
    button.dataset.kiFixPending = '1';
    button.title = fix.disabledReason ?? '当前不可用';
  } else {
    button.title = '用 AI 修好这一块并写回文档（KB + wiki）';
  }

  button.addEventListener('click', () => {
    if (button.dataset.busy === '1' || !fix.enabled) return;
    button.dataset.busy = '1';
    button.disabled = true;
    button.textContent = 'AI 修复中…（1/3）';
    void fix.onFix({
      kind,
      source,
      error: notice.reason,
      onRound: (round) => { button.textContent = `AI 修复中…（${round}/3）`; },
    }).then((result) => {
      if (result.ok) {
        // 成功：父级会 setContent 换掉整段 html，按钮随 DOM 一起消失；这里只给终态文案兜底
        button.textContent = '已修复';
        return;
      }
      button.dataset.busy = '0';
      button.disabled = false;
      button.textContent = 'AI 修复';
      button.title = result.message ?? '修复失败，可重试';
    }).catch((error: unknown) => {
      // onFix 抛错（网络 / 写库失败）也必须把按钮恢复，否则会永远停在"修复中"
      button.dataset.busy = '0';
      button.disabled = false;
      button.textContent = 'AI 修复';
      button.title = (error as Error | undefined)?.message ?? '修复失败，可重试';
    });
  });

  const bar = block.querySelector<HTMLElement>('.ki-code-block__bar');
  const copy = bar?.querySelector<HTMLElement>('.ki-code-copy');
  if (bar) {
    if (copy) bar.insertBefore(button, copy);
    else bar.appendChild(button);
    return;
  }
  block.append(button);
}

/**
 * 图表渲染失败：按已确认的界面口径退回「纯代码块」形态（PlantUML / ECharts 共用）。
 *
 * 三步都要做，缺一用户就会看到一个空图表面板：
 * ① 标签组换回语言名（此时已没有可切换的两个面板）；
 * ② 图表面板隐藏、代码面板显示；
 * ③ 工具条挂「⚠ …」标记说明原因与去路。
 */
function failDiagramBlock(block: HTMLElement, notice: DiagramNotice, fix?: DiagramFixOptions): void {
  // 打上失败标记：标签组到此已被换成语言名（不可逆），再重试成功只会把图填进隐藏面板、
  // 标记还挂着 —— 反而更让人困惑。文案已给出「刷新页面可重试」，由刷新真正重来。
  block.dataset.kiDiagramFailed = '1';
  // 记录原因/标签：AI 可用性可能在失败之后才解析出来，届时由下方 effect 补挂按钮
  block.dataset.kiDiagramLabel = notice.label;
  block.dataset.kiDiagramReason = notice.reason;
  const tabs = block.querySelector<HTMLElement>('[data-ki-diagram-tabs]');
  if (tabs) {
    const language = /\blanguage-([\w+-]+)/.exec(
      block.querySelector<HTMLElement>('[data-ki-code-panel="1"] pre code')?.className ?? '',
    )?.[1] ?? 'diagram';
    const label = document.createElement('span');
    label.className = 'ki-code-lang';
    label.textContent = language;
    tabs.replaceWith(label);
  }
  const diagramPanel = block.querySelector<HTMLElement>('[data-ki-code-panel="0"]');
  const codePanel = block.querySelector<HTMLElement>('[data-ki-code-panel="1"]');
  if (diagramPanel) diagramPanel.hidden = true;
  if (codePanel) codePanel.hidden = false;
  // 标签组已没了，面板上的 tabpanel 角色会指向已删除的 tab id（悬空引用）→ 一并摘掉
  for (const panel of [diagramPanel, codePanel]) {
    panel?.removeAttribute('role');
    panel?.removeAttribute('aria-labelledby');
  }
  markBlockFallback(block, notice);
  // 只给"源码写错"类失败挂 AI 修复入口（引擎不可用 / 空图 / 输出被拦不挂）
  if (fix && isFixableNotice(notice.label)) attachFixButton(block, notice, fix);
}

/** 占位块展示用的原始路径：/api/asset 路由还原 path 参数，其余原样 */
function displaySrc(src: string): string {
  try {
    const u = new URL(src, window.location.origin);
    const p = u.searchParams.get('path');
    if (p) return p;
  } catch { /* 非 URL 形式原样返回 */ }
  return src;
}

/** 将加载失败的 img 替换为可见占位块（textContent 赋值，不引入注入面） */
function replaceWithPlaceholder(img: HTMLImageElement): void {
  if (img.dataset.kiAssetHandled) return;
  img.dataset.kiAssetHandled = '1';
  const src = img.getAttribute('src') ?? '';
  const wrap = document.createElement('div');
  wrap.className = 'ki-asset-missing';
  wrap.setAttribute('role', 'note');
  const icon = document.createElement('span');
  icon.className = 'ki-asset-missing__icon';
  icon.textContent = '🖼';
  const main = document.createElement('span');
  main.className = 'ki-asset-missing__text';
  main.textContent = `图片无法显示（未导入或加载失败） · ${displaySrc(src)}`;
  wrap.appendChild(icon);
  wrap.appendChild(main);
  const alt = img.getAttribute('alt');
  if (alt) {
    const altEl = document.createElement('span');
    altEl.className = 'ki-asset-missing__alt';
    altEl.textContent = `（${alt}）`;
    wrap.appendChild(altEl);
  }
  img.replaceWith(wrap);
}

async function copyText(text: string): Promise<void> {
  if (navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return;
    } catch { /* insecure context / permission denial: try the compatible fallback */ }
  }
  const textarea = document.createElement('textarea');
  textarea.value = text;
  textarea.setAttribute('readonly', '');
  textarea.style.position = 'fixed';
  textarea.style.opacity = '0';
  document.body.appendChild(textarea);
  let copied = false;
  try {
    textarea.select();
    copied = document.execCommand('copy');
  } finally {
    textarea.remove();
  }
  if (!copied) throw new Error('浏览器未能复制文本');
}

/** 锚点跳转后标题距容器顶部的留白（与阅读器左栏大纲的 20 一致） */
const ANCHOR_SCROLL_OFFSET = 20;

/**
 * 在**本块正文内**解析 `#anchor` 的目标元素：
 *   1. 精确 id（`<a id>` 或本组件生成的 heading id）；
 *   2. 归一化兜底：把正文所有标题的文字去标点后与锚点比较（`#一、执行摘要` → `一执行摘要`）。
 * 只在 root 内找而不查全文档：同一页可能有多篇 markdown（对话流里每条消息一个），
 * 跨块命中会把用户滚到别的消息里。
 */
export function resolveAnchorTarget(root: HTMLElement, rawAnchor: string): HTMLElement | null {
  let anchor = rawAnchor;
  try {
    anchor = decodeURIComponent(rawAnchor);
  } catch {
    // 非法百分号编码：按原文匹配
  }
  if (!anchor) return null;
  // 按 id 属性逐个比对，不用 `[id="…"]` 选择器：锚点是外部文本，含换行/引号时选择器会抛
  // SyntaxError（实测 `[id="a\nb"]` 直接抛，点击变成「控制台报错 + 不跳」）。
  const byId = Array.from(root.querySelectorAll<HTMLElement>('[id]')).find((el) => el.id === anchor);
  if (byId) return byId;
  const key = normalizeAnchorKey(anchor);
  if (!key) return null;
  const headings = Array.from(root.querySelectorAll<HTMLElement>('h1, h2, h3, h4, h5, h6'));
  return headings.find((heading) => normalizeAnchorKey(heading.textContent ?? '') === key) ?? null;
}

/** 把目标滚到最近可滚动祖先的顶部（阅读器 `.ki-drawer__body`；没有可滚动祖先时退回 scrollIntoView） */
export function scrollToAnchorTarget(root: HTMLElement, target: HTMLElement): void {
  // 折叠的 `<details>` 里目标没有布局盒（rect 全 0），直接算会往上跳一小段；先展开外层再滚
  // （与阅读器深链接定位同口径，见 ModuleDrawer 的 targetAnchor effect）。
  let details = target.closest('details');
  while (details) {
    details.open = true;
    details = details.parentElement?.closest('details') ?? null;
  }
  let scroller: HTMLElement | null = root.parentElement;
  while (scroller) {
    const style = window.getComputedStyle(scroller);
    const scrollable = /(auto|scroll)/.test(style.overflowY);
    if (scrollable && scroller.scrollHeight > scroller.clientHeight + 4) break;
    scroller = scroller.parentElement;
  }
  if (!scroller) {
    target.scrollIntoView({ block: 'start', behavior: 'smooth' });
    return;
  }
  const top = scroller.scrollTop + target.getBoundingClientRect().top - scroller.getBoundingClientRect().top - ANCHOR_SCROLL_OFFSET;
  scroller.scrollTo({ top: Math.max(0, top), behavior: 'smooth' });
}

/** Markdown 预览组件（dangerouslySetInnerHTML 渲染 + mermaid 图表挂载 + 附件占位块） */
export interface MarkdownPreviewProps {
  text: string;
  /** Already sanitized by renderMarkdownBlocks; only trusted callers supply this. */
  renderedHtml?: string;
  deferMermaid?: boolean;
  assetBase?: AssetBase;
  /** 返回 true 表示已在当前应用内处理该本地文档链接，应阻止浏览器默认跳转。 */
  onLocalLink?: (href: string) => boolean;
  /**
   * 「AI 修复」入口（2026-12-11）：只有文档正文传入；其余场景不传 = 完全不出现按钮。
   */
  diagramFix?: DiagramFixOptions;
}

export function MarkdownPreview({ text, assetBase, onLocalLink, renderedHtml, deferMermaid = false, diagramFix }: MarkdownPreviewProps): JSX.Element {
  const rootRef = useRef<HTMLDivElement>(null);
  // 入口用 ref 透传给 effect：对象每次渲染都是新引用，进依赖会让整批图重绘
  const diagramFixRef = useRef<DiagramFixOptions | undefined>(diagramFix);
  diagramFixRef.current = diagramFix;
  const [ready, setReady] = useState(false);
  // 读者首选语言：变化时重算 html，已打开的多语言组随之换成命中语言（见 codeLangPreference）
  const preferredLang = usePreferredLang();
  // 当前主题：mermaid 图必须按主题重绘（SVG 里是写死的配色，不随 CSS 变量走）
  const theme = useDocumentTheme();
  const html = useMemo(
    () => renderedHtml ?? renderMarkdownHtml(text, assetBase, preferredLang),
    [text, renderedHtml, assetBase?.scope, assetBase?.group, assetBase?.trashDir, preferredLang],
  );

  // Markdown 通过 dangerouslySetInnerHTML 注入，不能给每个链接绑定 React onClick；
  // 用事件代理接入页面导航状态，同时保留外链、锚点和未解析链接的浏览器行为。
  useEffect(() => {
    const root = rootRef.current;
    if (!root || !onLocalLink) return;
    const handleClick = (event: MouseEvent): void => {
      if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      const target = event.target;
      if (!(target instanceof Element)) return;
      const link = target.closest('a[href]') as HTMLAnchorElement | null;
      if (!link || !root.contains(link)) return;
      const href = link.getAttribute('href');
      if (!href || !isLocalDocumentHref(href)) return;
      if (onLocalLink(href)) event.preventDefault();
    };
    root.addEventListener('click', handleClick);
    return () => root.removeEventListener('click', handleClick);
  }, [onLocalLink]);

  // 正文内的页内锚点（`[一、执行摘要](#一、执行摘要)`）：浏览器原生 fragment 只在 id 精确命中时生效，
  // 而作者的锚点常带标点、与 GitHub slug 对不上 ⇒ 这里自己解析并滚动最近的可滚动祖先
  // （阅读器里是 `.ki-drawer__body`，不是 window；直接 scrollIntoView 会被外层容器吃掉）。
  useEffect(() => {
    const root = rootRef.current;
    if (!root) return;
    const handleClick = (event: MouseEvent): void => {
      if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      const target = event.target;
      if (!(target instanceof Element)) return;
      const link = target.closest('a[href]') as HTMLAnchorElement | null;
      if (!link || !root.contains(link)) return;
      const href = link.getAttribute('href') ?? '';
      if (!href.startsWith('#') || href.length < 2) return;
      const element = resolveAnchorTarget(root, href.slice(1));
      // 解析不到就交回浏览器默认行为（它同样不会滚动，但保持原有语义，例如外链带 hash）
      if (!element) return;
      event.preventDefault();
      scrollToAnchorTarget(root, element);
    };
    root.addEventListener('click', handleClick);
    return () => root.removeEventListener('click', handleClick);
  }, [html]);

  useEffect(() => {
    const root = rootRef.current;
    if (!root) return;
    const timers = new Set<number>();
    let disposed = false;
    const handleCopy = (event: MouseEvent): void => {
      const target = event.target;
      if (!(target instanceof Element)) return;
      const button = target.closest<HTMLButtonElement>('[data-ki-copy-code]');
      if (!button || !root.contains(button)) return;
      const codeBlock = button.closest<HTMLElement>('.ki-code-block');
      // 多语言块（`::: code-group`）内含多个面板，只取**当前显示**的那一个——否则会复制到
      // 隐藏语言（原型实测：按 DOM 顺序取第一个 `pre code` 会取到未选中的版本）。
      const scope = codeBlock?.querySelector<HTMLElement>('.ki-code-panel:not([hidden])') ?? codeBlock;
      // 图表块（PlantUML / ECharts）固定复制「代码面板」的原文：图表态下当前面板里只有 SVG，
      // 没有可复制的文本；且复制口径与显示哪个面板无关（拿到的永远是能改的那份源码）。
      const diagramSource = codeBlock?.matches('[data-ki-diagram]')
        ? codeBlock.querySelector<HTMLElement>('[data-ki-code-panel="1"] pre code')?.textContent
        : undefined;
      const source = diagramSource ?? scope?.querySelector('pre code')?.textContent;
      if (source === undefined) return;
      const status = codeBlock?.querySelector<HTMLElement>('.ki-code-copy-status');

      button.disabled = true;
      void copyText(normalizeCodeForCopy(source)).then(() => {
        button.textContent = '已复制';
        button.setAttribute('aria-label', '代码已复制');
        button.dataset.copyState = 'success';
        if (status) status.textContent = '代码已复制';
      }).catch(() => {
        button.textContent = '复制失败';
        button.setAttribute('aria-label', '复制失败，请手动选择文本');
        button.dataset.copyState = 'error';
        if (status) status.textContent = '复制失败，请手动选择文本';
      }).finally(() => {
        if (disposed) return;
        const timer = window.setTimeout(() => {
          timers.delete(timer);
          if (!button.isConnected) return;
          button.textContent = '复制';
          button.setAttribute('aria-label', '复制代码');
          delete button.dataset.copyState;
          button.disabled = false;
          if (status) status.textContent = '';
        }, 1800);
        timers.add(timer);
      });
    };
    root.addEventListener('click', handleCopy);
    return () => {
      disposed = true;
      root.removeEventListener('click', handleCopy);
      for (const timer of timers) window.clearTimeout(timer);
      timers.clear();
    };
  }, [html]);

  // 多语言代码块切换（VitePress `::: code-group`）：与复制按钮同款事件代理——直接改 DOM 属性，
  // 不走 React 状态（DOM 由 dangerouslySetInnerHTML 注入，且流式渲染下 html 每轮都可能重建）。
  useEffect(() => {
    const root = rootRef.current;
    if (!root || !html.includes('data-ki-code-group')) return;
    const activate = (group: HTMLElement, index: number): void => {
      const tabs = Array.from(group.querySelectorAll<HTMLButtonElement>('[data-ki-code-tab]'));
      const panels = Array.from(group.querySelectorAll<HTMLElement>('[data-ki-code-panel]'));
      tabs.forEach((tab, tabIndex) => {
        const active = tabIndex === index;
        tab.setAttribute('aria-selected', String(active));
        tab.tabIndex = active ? 0 : -1;
      });
      panels.forEach((panel, panelIndex) => { panel.hidden = panelIndex !== index; });
    };
    // 索引以 **DOM 顺序**为准（不解析 data-ki-code-tab，省掉一处"属性被改就切不动"的隐患）
    const groupOf = (node: Element): { group: HTMLElement; tabs: HTMLButtonElement[]; index: number } | null => {
      const tab = node.closest<HTMLButtonElement>('[data-ki-code-tab]');
      if (!tab || !root.contains(tab)) return null;
      const group = tab.closest<HTMLElement>('[data-ki-code-group]');
      if (!group) return null;
      const tabs = Array.from(group.querySelectorAll<HTMLButtonElement>('[data-ki-code-tab]'));
      return { group, tabs, index: tabs.indexOf(tab) };
    };
    const handleClick = (event: MouseEvent): void => {
      const target = event.target;
      if (!(target instanceof Element)) return;
      const found = groupOf(target);
      if (!found || found.index < 0) return;
      activate(found.group, found.index);
    };
    // ARIA tablist 的标准键盘交互：←/→ 循环移动并跟随激活，Home/End 跳首尾；
    // 焦点一并移动，键盘与读屏用户不会「切过去了但焦点还在原标签」。
    const handleKeydown = (event: KeyboardEvent): void => {
      const target = event.target;
      if (!(target instanceof Element)) return;
      const found = groupOf(target);
      if (!found || found.index < 0) return;
      const { tabs, index: current } = found;
      const last = tabs.length - 1;
      const next = event.key === 'ArrowRight' ? (current === last ? 0 : current + 1)
        : event.key === 'ArrowLeft' ? (current === 0 ? last : current - 1)
          : event.key === 'Home' ? 0
            : event.key === 'End' ? last
              : -1;
      if (next < 0) return;
      event.preventDefault();
      activate(found.group, next);
      tabs[next]?.focus();
    };
    root.addEventListener('click', handleClick);
    root.addEventListener('keydown', handleKeydown);
    return () => {
      root.removeEventListener('click', handleClick);
      root.removeEventListener('keydown', handleKeydown);
    };
  }, [html]);

  // 图表渲染（mermaid / PlantUML / ECharts 共用一条通道）。三种都是纯前端引擎，无服务端、不出网。
  // 块内两个面板：成功后只填图表面板（代码面板留着切回去看源码）；失败按已确认口径退回
  // 「纯代码块 + 工具条标记」，而不是留一个空图表面板。
  useEffect(() => {
    const root = rootRef.current;
    // deferMermaid：流式输出期间不渲染（每个 chunk 都重绘一次纯浪费），闭合后那一帧再画
    if (!root || deferMermaid || !/language-(?:mermaid|plantuml|puml|uml|echarts)\b/i.test(html)) return;
    const blocks = Array.from(root.querySelectorAll<HTMLElement>('[data-ki-diagram]'));
    if (blocks.length === 0) return;
    let cancelled = false;
    // mermaid 必须先 initialize(theme) 再 render，且主题不同要重新初始化 → 按本次 effect 复用实例
    let mermaidApi: MermaidApi | null = null;
    if (/language-mermaid\b/i.test(html)) setReady(false);

    /** 按块类型渲染出静态 SVG；失败直接抛（由调用方统一转成可见标记） */
    const renderBlock = async (kind: DiagramKind, source: string): Promise<{ svg: string; notice?: DiagramNotice }> => {
      if (kind === 'mermaid') {
        const api = mermaidApi;
        if (!api) throw new Error('mermaid 未初始化');
        /**
         * 首次失败时按容错规则修一次再重试（AI 生成的图表常在标签串内层写裸引号，见
         * repairMermaidLabelQuotes）；两次都失败则抛出，由调用方走 fail-loud 分支。
         */
        const renderMermaid = async (code: string): Promise<string> => {
          const id = `ki-mermaid-${Math.random().toString(36).slice(2, 10)}`;
          try {
            return (await api.render(id, code)).svg;
          } catch (error) {
            const repaired = repairMermaidLabelQuotes(code);
            if (repaired === code) throw error;
            return (await api.render(`${id}-r`, repaired)).svg;
          }
        };
        const svg = await renderMermaid(source);
        // 无图元的空白图不替换：否则只剩一个空框，源码被静默吞掉
        if (isBlankMermaidSvg(svg)) return { svg: '', notice: mermaidFallbackNotice('blank') };
        return { svg };
      }
      if (kind === 'echarts') {
        // JSON 错与渲染错要分开讲：前者是"写错了"，后者才是"产品/引擎问题"
        const jsonError = echartsOptionError(source);
        if (jsonError) return { svg: '', notice: echartsFallbackNotice('json', jsonError) };
        const svg = await renderEchartsSvg(source, { dark: theme === 'dark' });
        if (!isSafeEchartsSvg(svg)) return { svg: '', notice: echartsFallbackNotice('insecure') };
        if (isBlankEchartsSvg(svg)) return { svg: '', notice: echartsFallbackNotice('blank') };
        return { svg };
      }
      const svg = await renderPlantuml(source, { dark: theme === 'dark' });
      if (!isSafePlantumlSvg(svg)) return { svg: '', notice: plantumlFallbackNotice('insecure') };
      // 引擎把语法错误画成红字图并**正常返回**，不判就会当成渲染成功
      const verdict = classifyPlantumlSvg(svg);
      if (verdict !== 'ok') return { svg: '', notice: plantumlFallbackNotice(verdict) };
      return { svg };
    };

    const renderAll = async (): Promise<void> => {
      // 先按需加载各自引擎：加载失败与「源码有问题」是两回事，文案与去路不同（刷新可重试 vs 改源码）。
      // ⚠️ 某一类引擎挂了只标记该类块，**不能 return** —— 否则同页另一类图表会永远停在"加载中"。
      const kinds = new Set<DiagramKind>(blocks.map((block) => (block.dataset.kiDiagram as DiagramKind | undefined) ?? 'plantuml'));
      const failedKinds = new Set<DiagramKind>();
      /** 三类引擎的失败文案各有一套（原因不同，不能共用话术） */
      const unavailableNotice = (kind: DiagramKind): DiagramNotice => (kind === 'echarts'
        ? echartsFallbackNotice('unavailable')
        : kind === 'mermaid' ? mermaidFallbackNotice('unavailable') : plantumlFallbackNotice('unavailable'));
      for (const kind of kinds) {
        try {
          if (kind === 'echarts') await loadEcharts();
          else if (kind === 'mermaid') {
            const mod = await loadMermaid();
            if (cancelled) return;
            // 参数口径（strict 安全围栏 / 主题跟随）见 mermaidInitOptions 的文档注释
            mod.default.initialize(mermaidInitOptions(theme));
            mermaidApi = mod.default as unknown as MermaidApi;
          } else await loadPlantuml();
        } catch (error) {
          if (cancelled) return;
          failedKinds.add(kind);
          const detail = kind === 'echarts' ? echartsErrorDetail(error)
            : kind === 'mermaid' ? mermaidErrorDetail(error) : plantumlErrorDetail(error);
          console.warn(`[ki] ${kind} 渲染资源加载失败，图表未渲染：`, detail);
          for (const block of blocks) {
            if ((block.dataset.kiDiagram ?? 'plantuml') !== kind) continue;
            failDiagramBlock(block, unavailableNotice(kind));
          }
        }
      }
      for (const block of blocks) {
        if (cancelled) return;
        if (block.dataset.kiDiagramFailed === '1') continue; // 已判失败（见 failDiagramBlock）
        const kind = (block.dataset.kiDiagram as DiagramKind | undefined) ?? 'plantuml';
        if (failedKinds.has(kind)) continue; // 该类引擎加载失败，已在上面标记
        // 源码取「代码面板」：即使已经渲染过（主题切换重绘），那份源码也一直在，不依赖 data-copy-text
        const source = block.querySelector<HTMLElement>('[data-ki-code-panel="1"] pre code')?.textContent ?? '';
        if (!source.trim()) continue;
        try {
          const { svg, notice } = await renderBlock(kind, source);
          if (cancelled) return;
          if (notice) {
            console.warn(`[ki] ${kind} 图表未渲染，已保留源码块：`, notice.reason);
            failDiagramBlock(block, notice, diagramFixRef.current);
            continue;
          }
          const panel = block.querySelector<HTMLElement>('[data-ki-code-panel="0"]');
          if (!panel) continue;
          let figure = panel.querySelector<HTMLElement>('[data-ki-diagram-figure]');
          if (!figure) {
            // 首次成功：把「加载中」占位整个换掉（replaceChildren 而非 append，避免残留占位文字）
            panel.replaceChildren();
            figure = document.createElement('div');
            // mermaid 额外保留 `.ki-mermaid`：仓库里既有的走查脚本/选择器都按它定位图
            figure.className = kind === 'mermaid' ? 'ki-diagram__figure ki-mermaid' : 'ki-diagram__figure';
            figure.dataset.kiDiagramFigure = '1';
            panel.appendChild(figure);
          }
          figure.dataset.copyText = source; // 复制始终是原文，容错与重绘都不影响
          figure.innerHTML = svg;
        } catch (error) {
          if (cancelled) return;
          const detail = kind === 'echarts' ? echartsErrorDetail(error)
            : kind === 'mermaid' ? mermaidErrorDetail(error) : plantumlErrorDetail(error);
          console.warn(`[ki] ${kind} 图表渲染失败，已保留源码块：`, detail);
          failDiagramBlock(block, kind === 'echarts'
            ? echartsFallbackNotice('failed', detail)
            : kind === 'mermaid' ? mermaidFallbackNotice('failed', detail)
              : plantumlFallbackNotice('failed', detail), diagramFixRef.current);
        }
      }
      // data-mermaid="done" 供既有走查脚本判定"图都画完了"。
      // 只在文档确实含 mermaid 时置位：plantuml/echarts 文档不该被标成 mermaid 已完成（属性名就是 mermaid）。
      if (!cancelled && kinds.has('mermaid')) setReady(true);
    };
    void renderAll();
    return () => {
      cancelled = true;
    };
    // 主题进依赖：引擎把配色写进 svg（dark 选项），只有重绘才能跟随深浅切换
  }, [html, deferMermaid, theme]);

  /*
   * AI 可用性可能在图表失败之后才解析出来（例如 chat 配置查询慢于首屏）。
   * 失败块已把 label/reason 记在 dataset 上，这里在入口变化时补挂按钮，
   * 避免"图已经失败了、按钮却永远不出现"；原本因未配模型而禁用的按钮也会被替换成可用态。
   */
  useEffect(() => {
    const root = rootRef.current;
    if (!root || !diagramFix) return;
    for (const block of Array.from(root.querySelectorAll<HTMLElement>('[data-ki-diagram-failed="1"]'))) {
      const label = block.dataset.kiDiagramLabel ?? '';
      if (!isFixableNotice(label)) continue;
      const existing = block.querySelector<HTMLButtonElement>('.ki-code-fix');
      if (existing) {
        if (diagramFix.enabled && existing.dataset.kiFixPending === '1') existing.remove();
        else continue;
      }
      attachFixButton(block, {
        label,
        title: '',
        reason: block.dataset.kiDiagramReason ?? '',
        hint: '',
      }, diagramFix);
    }
  }, [diagramFix]);

  // 附件缺失 fail-loud：加载/解码失败的 img 替换为可见占位块（REQ-20260904-001）。
  // 以 decode() 结果判定而非 naturalWidth：Firefox 对无固有尺寸的 SVG 返回 naturalWidth=0 且 complete=true，
  // 尺寸判定会把加载成功的 SVG 误判为“未导入”。
  useEffect(() => {
    const root = rootRef.current;
    if (!root) return;
    for (const img of Array.from(root.querySelectorAll('img'))) {
      const fail = (): void => replaceWithPlaceholder(img);
      const checkDecoded = (): void => {
        if (typeof img.decode === 'function') img.decode().then(() => undefined).catch(fail);
        else if (img.naturalWidth === 0) fail();
      };
      if (img.complete) {
        checkDecoded();
      } else {
        img.addEventListener('error', fail, { once: true });
        img.addEventListener('load', checkDecoded, { once: true });
      }
    }
  }, [html]);

  // `ki-markdown`：Markdown 排版的样式钩子（`ki.css` §markdown，含列表缩进 / 代码块 / 引用 / 标题）。
  // 此前只有部分调用方在外层自行套了这个类（DocumentEditor / ModuleDrawer），**对话消息两处漏套** →
  // 列表 marker 的 padding-left 被全局 reset 清成 0、代码块与引用无样式（真机走查 #8）。
  // 由组件自身带上，避免以后再有调用方漏掉这一层。
  return (
    <div
      ref={rootRef}
      className="ki-markdown"
      dangerouslySetInnerHTML={{ __html: html }}
      data-mermaid={ready ? 'done' : undefined}
    />
  );
}

/**
 * 阅读抽屉专用包装：工具条状态（⋯ 菜单开合、提示条）变化会重渲染整棵抽屉 ——
 * 不隔离的话每次点开菜单都要把长正文重新 diff 一遍（实测可达数百毫秒）。
 * 原函数保持导出不变，其它调用方行为不受影响。
 */
export const MemoMarkdownPreview = memo(MarkdownPreview);
