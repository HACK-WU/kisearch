import fs from 'node:fs';
import path from 'node:path';
import { ClientError } from '../../errors.js';
import { writeTextAtomic } from '../core/paths.js';

export const KIMI_HOOKS_BEGIN = '# >>> ki-client kimi hooks (managed; do not edit between markers) >>>';
export const KIMI_HOOKS_END = '# <<< ki-client kimi hooks <<<';

export interface KimiHookRule {
  event: string;
  command: string;
  timeout: number;
  matcher?: string;
}

function tomlBasicString(value: string): string {
  if (value.includes('\n') || value.includes('\r')) {
    throw new ClientError('USAGE', 'hook command 不能包含换行', '检查安装路径与 node 路径');
  }
  return JSON.stringify(value);
}

export function renderHooksBlock(rules: readonly KimiHookRule[]): string {
  const lines: string[] = [KIMI_HOOKS_BEGIN];
  for (const r of rules) {
    lines.push('[[hooks]]');
    lines.push(`event = ${tomlBasicString(r.event)}`);
    if (r.matcher !== undefined) lines.push(`matcher = ${tomlBasicString(r.matcher)}`);
    lines.push(`command = ${tomlBasicString(r.command)}`);
    lines.push(`timeout = ${r.timeout}`);
    lines.push('');
  }
  lines[lines.length - 1] = KIMI_HOOKS_END;
  return lines.join('\n');
}

/** 扫描标记块：出现 0 或 1 次；重复/残缺/多标记嵌套一律 fail-loud 拒绝修改 */
export function findManagedSpan(content: string): { start: number; end: number } | null {
  const begins: number[] = [];
  const ends: number[] = [];
  for (const line of content.split(/\r?\n/)) {
    const t = line.trim();
    if (t.startsWith('# >>> ki-client')) begins.push(1);
    if (t.startsWith('# <<< ki-client')) ends.push(1);
  }
  if (begins.length === 0 && ends.length === 0) return null;
  if (begins.length !== 1 || ends.length !== 1) {
    throw new ClientError('CONFIG_INVALID', 'config.toml 中存在残缺或重复的 ki-client 标记注释',
      '请手工检查并修复标记行后重试（或先恢复原备份）');
  }
  const startIdx = content.indexOf(KIMI_HOOKS_BEGIN);
  const endIdx = content.indexOf(KIMI_HOOKS_END);
  if (startIdx < 0 || endIdx < startIdx) {
    throw new ClientError('CONFIG_INVALID', 'config.toml 中 ki-client 标记块不完整或顺序颠倒',
      '请检查标记行是否被改动后重试');
  }
  const lineEnd = content.indexOf('\n', endIdx);
  const spanEnd = lineEnd < 0 ? content.length : lineEnd + 1;
  return { start: startIdx, end: spanEnd };
}

/**
 * 把标记块替换/追加到 TOML 内容末尾，返回更新后的全文（块外字符逐字不变）。
 * 采用「拼接在文件末尾」避免改动用户任何现有 [[hooks]] 表或子表的位置关系。
 */
export function upsertManagedHooks(content: string, block: string): string {
  const span = findManagedSpan(content);
  if (span) {
    const before = content.slice(0, span.start);
    const after = content.slice(span.end);
    return before + block + (after.startsWith('\n') ? '\n' + after.slice(1) : after || '\n');
  }
  const sep = content.length === 0 ? '' : content.endsWith('\n') ? '\n' : '\n\n';
  return content + sep + block + '\n';
}

/** 移除标记块；块外字符逐字不变 */
export function removeManagedHooks(content: string): string {
  const span = findManagedSpan(content);
  if (!span) return content;
  let before = content.slice(0, span.start);
  const after = content.slice(span.end);
  // 去掉追加标记块时补入的前导空行（最多回退一个空行 + 换行），保持块外原文
  if (before.endsWith('\n\n')) before = before.slice(0, -1);
  return before + after;
}

/** 轻量结构检查：拒绝未闭合的多行/单行字符串、半截表头（只做块级保护所需的粗检） */
export function assertTomlLooksSane(content: string, filePath: string): void {
  let inTriple = false;
  for (const line of content.split(/\r?\n/)) {
    const t = line.trim();
    if (!inTriple && (t.startsWith('"""') || t.startsWith("'''"))) {
      if (t.length === 3 || t.indexOf(t.slice(0, 3), 3) < 0) inTriple = true;
      continue;
    }
    if (inTriple) {
      if (t.endsWith('"""') || t.endsWith("'''")) inTriple = false;
      continue;
    }
    if (t.startsWith('[') && !t.includes(']')) {
      throw new ClientError('CONFIG_INVALID', `config.toml 含未闭合表头行：${t.slice(0, 80)}`,
        `配置文件可能已损坏，请先手工修复 ${filePath} 后重试`);
    }
  }
  if (inTriple) {
    throw new ClientError('CONFIG_INVALID', 'config.toml 含未闭合多行字符串',
      `配置文件可能已损坏，请先手工修复 ${filePath} 后重试`);
  }
}

export function atomicWriteKimiConfig(filePath: string, next: string, agentHome: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  if (fs.existsSync(filePath)) {
    const prev = fs.readFileSync(filePath, 'utf8');
    writeTextAtomic(path.join(agentHome, 'config.toml.bak'), prev, 0o600);
  }
  writeTextAtomic(filePath, next, 0o600);
  const written = fs.readFileSync(filePath, 'utf8');
  if (written !== next) {
    if (fs.existsSync(path.join(agentHome, 'config.toml.bak'))) {
      fs.copyFileSync(path.join(agentHome, 'config.toml.bak'), filePath);
    }
    throw new ClientError('CONFIG_INVALID', `写回 ${filePath} 后校验不一致，已尝试从备份回滚`, '请检查磁盘状态');
  }
}
