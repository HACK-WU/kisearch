/**
 * Hook 本地诊断日志（按 agentHome 隔离；只写文件，不污染 stdout/stderr；不记 token）。
 */

import fs from 'node:fs';
import path from 'node:path';

import { ensurePrivateDir } from './paths.js';

const MAX_LOG_BYTES = 1024 * 1024;

export function appendHookLog(agentHome: string, entry: Record<string, unknown>): void {
  try {
    const dir = path.join(agentHome, 'logs');
    ensurePrivateDir(dir);
    const file = path.join(dir, 'hook.log');
    let needRotate = false;
    try {
      if (fs.statSync(file).size > MAX_LOG_BYTES) needRotate = true;
    } catch {
      // 文件不存在则直接追加
    }
    const line = `${JSON.stringify({ ts: new Date().toISOString(), ...entry })}\n`;
    if (needRotate) fs.writeFileSync(file, line, { encoding: 'utf8', mode: 0o600 });
    else fs.appendFileSync(file, line, { encoding: 'utf8', mode: 0o600 });
  } catch {
    // 日志失败绝不影响 Hook 回调
  }
}
