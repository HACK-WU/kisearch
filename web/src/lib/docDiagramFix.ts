/**
 * docDiagramFix.ts —— 文档正文「AI 修复」的三轮循环与应用（2026-12-11）
 *
 * 链路：请求修正源码 → 前端引擎校验 → 重读正文比对 revision → 只替换目标块 → 走
 * `ki_sync_relation`（vector=true，原样回传 tags）落库。
 *
 * 本文件只做编排与纯函数，网络与渲染通过参数注入，便于单测覆盖（不启动浏览器引擎）。
 */

import type { EditableDocument } from '@/api/httpApi';
import type { DiagramFixKind } from './diagramValidate';

/** 首修 + 2 次重试 */
export const DIAGRAM_FIX_MAX_ATTEMPTS = 3;

export interface DiagramFixRequest {
  kind: DiagramFixKind;
  source: string;
  error: string;
  attempt: number;
}

export interface DiagramFixResponse {
  ok: boolean;
  source?: string;
  code?: string;
  error?: string;
  retryable?: boolean;
}

export interface RunDiagramFixInput {
  kind: DiagramFixKind;
  /** 失败块的原始源码（不含围栏） */
  source: string;
  /** 首次请求时带给模型的引擎报错 */
  error: string;
  /** 打开文档时拿到的 revision：应用前必须重新核对 */
  baseRevision: string;
  /** 文档现有标签：必须原样回传，否则 ki_sync_relation 会清空标签 */
  tags: string[];
  requestFix: (request: DiagramFixRequest) => Promise<DiagramFixResponse>;
  validate: (source: string) => Promise<{ ok: boolean; error?: string }>;
  readDocument: () => Promise<EditableDocument>;
  /** 走 ki_sync_relation（vector=true）；返回值用于拼回执 */
  apply: (args: { content: string; tags: string[] }) => Promise<Record<string, unknown>>;
  onRound?: (round: number) => void;
  maxAttempts?: number;
}

export type RunDiagramFixResult =
  | { ok: true; content: string; receipt: string }
  | { ok: false; error: string };

const FENCE_OPEN = /^\s*```([A-Za-z0-9_+-]*)\s*$/;
const FENCE_CLOSE = /^\s*```\s*$/;

function langMatches(lang: string, kind: DiagramFixKind): boolean {
  const normalized = lang.toLowerCase();
  if (kind === 'plantuml') return normalized === 'plantuml' || normalized === 'puml' || normalized === 'uml';
  if (kind === 'echarts') return normalized === 'echarts' || normalized === 'json';
  return normalized === 'mermaid';
}

interface FencedBlock {
  /** 开围栏行下标 */
  openLine: number;
  /** 闭围栏行下标 */
  closeLine: number;
  body: string;
}

function listFencedBlocks(content: string, kind: DiagramFixKind): FencedBlock[] {
  const lines = content.split('\n');
  const blocks: FencedBlock[] = [];
  let openLine = -1;
  let lang = '';
  let body: string[] = [];

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (openLine < 0) {
      const open = FENCE_OPEN.exec(line);
      if (open) {
        openLine = i;
        lang = open[1] ?? '';
        body = [];
      }
      continue;
    }
    if (FENCE_CLOSE.test(line)) {
      if (langMatches(lang, kind)) blocks.push({ openLine, closeLine: i, body: body.join('\n') });
      openLine = -1;
      lang = '';
      body = [];
      continue;
    }
    body.push(line);
  }
  return blocks;
}

/**
 * 只替换目标代码块，其余字节原样保留。
 *
 * 为什么要求"原文唯一匹配"：整篇会被写回 KB，匹配到 0 块或多块都可能替换错地方；
 * 宁可不写，也不猜。
 */
export function replaceDiagramBlock(
  content: string,
  kind: DiagramFixKind,
  original: string,
  fixed: string,
): { ok: true; content: string } | { ok: false; error: string } {
  const target = original.replace(/\r\n/g, '\n').trim();
  const blocks = listFencedBlocks(content, kind);
  const hits = blocks.filter((block) => block.body.trim() === target);
  if (hits.length === 0) {
    return { ok: false, error: '正文里找不到与该块完全一致的源码（文档可能已被修改），已取消写入' };
  }
  if (hits.length > 1) {
    return { ok: false, error: '正文里有多个完全相同的图表块，无法确定要改哪一个，已取消写入' };
  }
  const hit = hits[0];
  const lines = content.split('\n');
  const fixedLines = fixed.replace(/\r\n/g, '\n').split('\n');
  const next = [
    ...lines.slice(0, hit.openLine + 1),
    ...fixedLines,
    ...lines.slice(hit.closeLine),
  ];
  return { ok: true, content: next.join('\n') };
}

/** 回执：正文 / 索引 / wiki 三态必须分开说，不能只报"成功" */
export function diagramFixReceipt(result: Record<string, unknown>): string {
  const parts = ['KB 已更新'];
  if (result.vectorStored === true) parts.push('向量已更新');
  else if (result.fullTextStored === true) parts.push('全文索引已更新');
  else if (typeof result.vectorReason === 'string' && result.vectorReason) parts.push(`向量未写入（${result.vectorReason}）`);

  if (result.wikiSynced === true) parts.push('wiki 已同步');
  else if (typeof result.wikiReason === 'string' && result.wikiReason) parts.push(`wiki 未同步（${result.wikiReason}）`);
  else if (result.wikiSynced === false) parts.push('wiki 未同步');

  return `已修复并保存：${parts.join(' · ')}`;
}

export interface RequestFixedDiagramInput {
  kind: DiagramFixKind;
  source: string;
  error: string;
  requestFix: (request: DiagramFixRequest) => Promise<DiagramFixResponse>;
  validate: (source: string) => Promise<{ ok: boolean; error?: string }>;
  onRound?: (round: number) => void;
  maxAttempts?: number;
}

/**
 * 只跑「请求修正源码 + 校验」的 3 轮循环，不落库。
 *
 * 编辑器预览需要它：修好之后写进**草稿**（由用户点保存再走既有保存链路），
 * 而不是像阅读态那样直接写 KB / wiki。
 */
export async function requestFixedDiagram(
  input: RequestFixedDiagramInput,
): Promise<{ ok: true; source: string } | { ok: false; error: string }> {
  const maxAttempts = input.maxAttempts ?? DIAGRAM_FIX_MAX_ATTEMPTS;
  let lastError = input.error;

  for (let round = 1; round <= maxAttempts; round += 1) {
    input.onRound?.(round);
    const response = await input.requestFix({
      kind: input.kind,
      source: input.source,
      error: lastError,
      attempt: round,
    });

    if (!response.ok || !response.source) {
      const message = response.error ?? 'AI 修复失败';
      /*
       * 只有「模型输出不合规」值得立刻重问（同一块源码 + 更明确的报错可能修好）。
       * 超时 / 上游错误 / 未配模型重试只会重复等待或重复失败 —— 立即停止，
       * 与 runDiagramFix 的文档注释保持同一口径。
       */
      if (response.code === 'AI_FIX_BAD_OUTPUT') {
        lastError = message;
        continue;
      }
      return { ok: false, error: message };
    }

    const validated = await input.validate(response.source);
    if (!validated.ok) {
      lastError = validated.error ?? '校验未通过';
      continue;
    }
    return { ok: true, source: response.source };
  }

  return { ok: false, error: `AI 修复 ${maxAttempts} 轮未通过：${lastError}` };
}

/**
 * 首修 + 2 次重试；每次候选源码先校验，通过后才应用。
 *
 * 终止规则：
 * - 模型输出不合规（AI_FIX_BAD_OUTPUT）→ 带上轮报错重试
 * - AI 不可用 / 超时 / 上游错误 → 立即停止（继续重试只会重复等待或重复失败）
 * - 校验不过 → 带上校验报错重试
 * - 应用前 revision 变了 / 块匹配不唯一 → 立即停止，不写
 */
export async function runDiagramFix(input: RunDiagramFixInput): Promise<RunDiagramFixResult> {
  const fixed = await requestFixedDiagram(input);
  if (!fixed.ok) return { ok: false, error: fixed.error };

  const current = await input.readDocument();
  if (current.revision !== input.baseRevision) {
    return { ok: false, error: '文档已更新，请刷新后重试（本次修复未写入）' };
  }

  const replaced = replaceDiagramBlock(current.content, input.kind, input.source, fixed.source);
  if (!replaced.ok) return { ok: false, error: replaced.error };

  const applied = await input.apply({ content: replaced.content, tags: input.tags });
  return { ok: true, content: replaced.content, receipt: diagramFixReceipt(applied) };
}
