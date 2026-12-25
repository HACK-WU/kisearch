/**
 * 安装器通用工具：外部 CLI 执行器、薄 hook 入口脚本生成（参数化 agentId，零宿主专属字符串）。
 */

import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { ClientError } from '../../errors.js';
import type { CliRunner } from './types.js';

export function createSpawnCliRunner(defaultBin: string, envBinKey?: string): CliRunner {
  return (args: string[]) => new Promise((resolve) => {
    const bin = (envBinKey ? process.env[envBinKey]?.trim() : '') || defaultBin;
    let child;
    try {
      child = spawn(bin, args, { shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (err) {
      resolve({ code: 127, stdout: '', stderr: (err as Error).message });
      return;
    }
    let stdout = '';
    let stderr = '';
    let settled = false;
    const finish = (code: number) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    };
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
      finish(124);
    }, 30_000);
    child.stdout?.on('data', (c) => { stdout += String(c); });
    child.stderr?.on('data', (c) => { stderr += String(c); });
    child.on('error', (err) => {
      stderr += String(err?.message ?? err);
      finish(127);
    });
    child.on('close', (code) => finish(code ?? 1));
  });
}

export function defaultRuntimeApiPath(): string {
  // 编译后本文件位于 dist/hook/core/install-utils.js，runtime-api.js 位于 dist/hook/runtime-api.js
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'runtime-api.js');
}

/** 生成薄入口 .mjs：按 agentId 调 runtime-api 的 runHookForAgent；写完 stdout 立即退出 */
export function renderThinHookMjs(apiAbsPath: string, agentId: string): string {
  const apiHref = pathToFileURL(apiAbsPath).href;
  return `#!/usr/bin/env node
// 由 ki-client hook install 生成，请勿手改（重跑 install 会覆盖）
const hint = process.argv[2] || '';
const chunks = [];
process.stdin.on('data', (c) => chunks.push(Buffer.from(c)));
process.stdin.on('error', () => {});
process.stdin.on('end', () => {
  void (async () => {
    let out = '{}';
    try {
      const raw = Buffer.concat(chunks).toString('utf8');
      const mod = await import(${JSON.stringify(apiHref)});
      const r = await mod.runHookForAgent(${JSON.stringify(agentId)}, hint, raw);
      if (typeof r === 'string' && r.trim()) out = r;
    } catch {
      out = '{}';
    }
    const guard = setTimeout(() => process.exit(0), 500);
    guard.unref();
    process.stdout.write(out + '\\n', () => { clearTimeout(guard); process.exit(0); });
  })();
});
`;
}

export function assertShellSafePath(p: string): string {
  if (/["`$“”]/.test(p)) {
    throw new ClientError(
      'USAGE',
      `路径含有会被 hook shell 改写的字符（" \` $ 中文引号）：${p}`,
      '请更换安装目录（或使用 KI_HOOK_HOME 指定不含特殊字符的目录）后重试',
    );
  }
  return p;
}

export function looksLikeAlreadyExists(text: string): boolean {
  return /already\s+exists|already\s+installed|已存在|已经安装/i.test(text);
}
