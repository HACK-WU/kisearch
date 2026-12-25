/**
 * Hook 通用本地路径与原子落盘工具（不含任何具体宿主名称或事件配置）。
 *
 * 目录隔离口径：每个 agent 的所有本地文件都在 `~/.ki-client/hook/<agent>/` 下：
 *   install.json / hook.mjs / marketplace/ / state/ / logs/
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

import { ClientError } from '../../errors.js';

export const AGENT_ID_RE = /^[a-z][a-z0-9-]*$/;

export function resolveHookRoot(explicitRoot?: string): string {
  return path.resolve(explicitRoot?.trim() || process.env.KI_HOOK_HOME?.trim() || path.join(os.homedir(), '.ki-client', 'hook'));
}

/** 某 agent 专属根目录：<hookRoot>/<agent>（校验 agent 格式防路径穿越） */
export function resolveAgentHome(agent: string, explicitRoot?: string): string {
  if (!AGENT_ID_RE.test(agent)) {
    throw new ClientError('USAGE', `非法 agent 标识：${agent}`, '仅允许小写字母开头的小写字母/数字/连字符');
  }
  const root = resolveHookRoot(explicitRoot);
  return assertPathInside(root, path.join(root, agent));
}

/** 从 startDir 向上找第一个含 .git 的目录；找不到返回解析后的 startDir */
export function findGitRootDir(startDir: string): string {
  const fallback = path.resolve(startDir);
  let current = fallback;
  for (;;) {
    try {
      if (fs.existsSync(path.join(current, '.git'))) return current;
    } catch {
      return fallback;
    }
    const parent = path.dirname(current);
    if (parent === current) return fallback;
    current = parent;
  }
}

export function ensurePrivateDir(dir: string): void {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    fs.chmodSync(dir, 0o700);
  } catch {
    // 非 POSIX 文件系统不支持 chmod 时忽略
  }
}

export function assertPathInside(baseDir: string, target: string): string {
  const base = path.resolve(baseDir);
  const resolved = path.resolve(target);
  const rel = path.relative(base, resolved);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new ClientError('CONFIG_INVALID', `路径越界：${resolved} 不在允许目录 ${base} 内`);
  }
  return resolved;
}

export function writeTextAtomic(filePath: string, content: string, mode = 0o600): void {
  ensurePrivateDir(path.dirname(filePath));
  const tmp = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString('hex').slice(0, 8)}.tmp`;
  fs.writeFileSync(tmp, content, { encoding: 'utf8', mode });
  try {
    fs.chmodSync(tmp, mode);
  } catch {
    // chmod 失败不阻塞主流程
  }
  fs.renameSync(tmp, filePath);
}

export function writeJsonAtomic(filePath: string, value: unknown): void {
  writeTextAtomic(filePath, `${JSON.stringify(value, null, 2)}\n`, 0o600);
}

export function readJsonFile<T>(filePath: string): T | undefined {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8')) as T;
  } catch {
    return undefined;
  }
}

/** session_id → 状态文件名：白名单字符原样用，其余非空串取 sha256 摘要；空/非字符串返回 null */
export function sessionStateFileName(sessionId: unknown): string | null {
  if (typeof sessionId !== 'string') return null;
  const s = sessionId.trim();
  if (!s) return null;
  if (/^[A-Za-z0-9_-]{1,128}$/.test(s)) return `${s}.json`;
  return `h-${crypto.createHash('sha256').update(s).digest('hex').slice(0, 32)}.json`;
}
