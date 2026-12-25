/**
 * 通用上下文预算装填与 JSON 编码（不含任何宿主专属字段）。
 */

import type { ContextSections } from '../../commands/context.js';

export const DEFAULT_HOOK_MAX_BYTES = 9000;

export function stripBom(text: string): string {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

/** JSON.stringify + 所有非 ASCII（0x7f 及以上 UTF-16 code unit）转 \uXXXX */
export function stringifyHookJson(value: unknown): string {
  const json = JSON.stringify(value) ?? '{}';
  return json.replace(/[\u007f-￿]/g, (ch) => `\\u${ch.charCodeAt(0).toString(16).padStart(4, '0')}`);
}

function byteLen(text: string): number {
  return Buffer.byteLength(text, 'utf8');
}

function sanitizeInner(text: string): string {
  return text.replace(/\u0000/g, '').replace(/<\/\s*ki-context/gi, '&lt;/ki-context');
}

/** 在字节预算内按行边界截断文本（保留完整行，不动外层闭合标签） */
function truncateByBytes(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return '';
  if (byteLen(text) <= maxBytes) return text;
  const marker = '\n…[已截断]';
  const lines = text.split('\n');
  const out: string[] = [];
  let used = byteLen(marker);
  for (const line of lines) {
    const cost = byteLen(line) + (out.length > 0 ? 1 : 0);
    if (used + cost > maxBytes) break;
    out.push(line);
    used += cost;
  }
  if (out.length === 0) {
    let acc = '';
    for (const ch of text) {
      if (byteLen(acc + ch) + byteLen('…') > maxBytes) break;
      acc += ch;
    }
    return `${acc}…`;
  }
  return `${out.join('\n')}${marker}`;
}

function fitEventsSection(text: string, maxBytes: number): { text: string; trimmed: boolean } {
  if (maxBytes <= 0) return { text: '', trimmed: text.trim().length > 0 };
  if (byteLen(text) <= maxBytes) return { text, trimmed: false };
  const lines = text.split('\n').filter((line) => line.trim().length > 0);
  if (lines.length <= 1) return { text: '', trimmed: true };
  const header = lines[0]!;
  const items = lines.slice(1).filter((line) => !line.startsWith('（'));
  const kept: string[] = [];
  let used = byteLen(header);
  const reserveForNote = byteLen('\n（其余条目已省略）');
  for (const line of items) {
    if (used + byteLen(line) + 1 + reserveForNote > maxBytes) break;
    kept.push(line);
    used += byteLen(line) + 1;
  }
  if (kept.length === 0) return { text: '', trimmed: true };
  const omitted = items.length - kept.length;
  const note = omitted > 0 ? `\n（另有 ${omitted} 条已省略）` : '';
  const body = `${header}\n${kept.join('\n')}${note}`;
  if (byteLen(body) > maxBytes) return { text: truncateByBytes(text, maxBytes), trimmed: true };
  return { text: body, trimmed: true };
}

export interface ContextBudgetArgs {
  scope: string;
  block: string;
  sections: ContextSections;
  maxBytes?: number;
}

/** 装填并返回精确的裁剪标志（由算法分支直接给出，不靠搜索提示文案猜测） */
export function buildContextWithMeta(args: ContextBudgetArgs): { text: string; trimmed: boolean } {
  const maxBytes = args.maxBytes && args.maxBytes > 0 ? args.maxBytes : DEFAULT_HOOK_MAX_BYTES;
  const safeScopeAttr = args.scope.replace(/[^A-Za-z0-9_.-]/g, '_') || 'unknown';
  const openTag = `<ki-context scope="${safeScopeAttr}">`;
  const closeTag = '</ki-context>';
  const wrap = (body: string) => `${openTag}\n${body}\n${closeTag}`;

  // 未超预算：原样包裹原始 block（与 ki-client context 输出一致）
  const originalBlock = sanitizeInner(args.block || '').trim();
  if (originalBlock && byteLen(wrap(originalBlock)) <= maxBytes) {
    return { text: wrap(originalBlock), trimmed: false };
  }

  // 超预算：按优先级装填 sections，rules 优先，events 减条
  const trailer = `（内容超预算已按规则优先裁剪；完整上下文可用 ki-client context --scope ${args.scope} 查看）`;
  const trailerSuffix = `\n\n${trailer}`;
  const frameBytes = byteLen(`${openTag}\n\n${closeTag}`);
  const partsBudget = Math.max(0, maxBytes - frameBytes - byteLen(trailerSuffix));

  const usedByParts = (list: string[]) => (list.length === 0 ? 0 : byteLen(list.join('\n\n')));
  const remainForNext = (list: string[]) => partsBudget - usedByParts(list) - (list.length > 0 ? 2 : 0);

  const parts: string[] = [];
  let dropped = false;
  let stoppedOnOverflow = false;

  // 裁剪优先级：scope 声明最先保（恒非空首块），其次 rules → links → views → resources → events 减条
  const nonEventOrder: Array<'scope' | 'rules' | 'links' | 'views' | 'resources'> = ['scope', 'rules', 'links', 'views', 'resources'];
  for (const key of nonEventOrder) {
    const raw = typeof args.sections[key] === 'string' ? sanitizeInner(args.sections[key]).trim() : '';
    if (!raw) continue;
    const remain = Math.max(0, remainForNext(parts));
    if (byteLen(raw) <= remain) {
      parts.push(raw);
      continue;
    }
    dropped = true;
    if (key === 'scope' || key === 'rules') {
      // 用「本块可用的剩余预算」截断（不能用 partsBudget：首块 scope 已占用预算时
      // 再用整包预算截断会让 body 超限，末尾裁剪说明会被二次截掉）
      const fitted = truncateByBytes(raw, remain);
      if (fitted) parts.push(fitted);
      stoppedOnOverflow = true;
      break;
    }
  }

  const eventsRaw = typeof args.sections.events === 'string' ? sanitizeInner(args.sections.events).trim() : '';
  if (eventsRaw && !stoppedOnOverflow) {
    const fitted = fitEventsSection(eventsRaw, Math.max(0, remainForNext(parts)));
    if (fitted.text) parts.push(fitted.text);
    if (fitted.trimmed) dropped = true;
  }

  const bodyBudget = Math.max(0, maxBytes - frameBytes);
  if (parts.length === 0) {
    if (!originalBlock) return { text: '', trimmed: dropped };
    return { text: wrap(truncateByBytes(originalBlock, bodyBudget)), trimmed: dropped || byteLen(originalBlock) > bodyBudget };
  }
  let body = parts.join('\n\n');
  if (dropped) body = `${body}${trailerSuffix}`;
  const bodyOverflowed = byteLen(body) > bodyBudget;
  if (bodyOverflowed) {
    body = truncateByBytes(body, bodyBudget);
  }
  return { text: wrap(body), trimmed: dropped || bodyOverflowed };
}

export function buildContextForBudget(args: ContextBudgetArgs): string {
  return buildContextWithMeta(args).text;
}
