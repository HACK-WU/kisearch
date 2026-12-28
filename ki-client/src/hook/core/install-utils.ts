/**
 * 安装器通用工具：外部 CLI 执行器、薄 hook 入口脚本生成、市场目录/归属匹配小工具（零宿主专属字符串）。
 */

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { ClientError } from '../../errors.js';
import { ensurePrivateDir } from './paths.js';
import type { CliRunner } from './types.js';

export function createSpawnCliRunner(defaultBin: string, envBinKey?: string, extraEnv?: Record<string, string>): CliRunner {
  return (args: string[]) => new Promise((resolve) => {
    const bin = (envBinKey ? process.env[envBinKey]?.trim() : '') || defaultBin;
    let child;
    try {
      child = spawn(bin, args, {
        shell: false,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: extraEnv ? { ...process.env, ...extraEnv } : process.env,
      });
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

type HookDeps = NonNullable<Parameters<typeof import('../runtime-api.js').runHookForAgent>[3]>;

/** 可选路径快照供 Desktop 使用，优先于启动时的 KI_CLIENT_CONFIG 和 KI_HOOK_HOME。 */
export function renderThinHookMjs(
  apiAbsPath: string,
  agentId: string,
  deps?: Required<Pick<HookDeps, 'configPath' | 'homeDir'>>,
): string {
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
      const r = await mod.runHookForAgent(${JSON.stringify(agentId)}, hint, raw${deps ? `, ${JSON.stringify(deps)}` : ''});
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

/** 目录原子替换（失败回滚），用于彻底丢弃旧版本市场副本 */
export function swapDirectory(stagedDir: string, targetDir: string): void {
  ensurePrivateDir(path.dirname(targetDir));
  const backup = `${targetDir}.old-${process.pid}`;
  fs.rmSync(backup, { recursive: true, force: true });
  if (fs.existsSync(targetDir)) fs.renameSync(targetDir, backup);
  try {
    fs.renameSync(stagedDir, targetDir);
  } catch (err) {
    if (fs.existsSync(backup)) fs.renameSync(backup, targetDir);
    throw err;
  }
  fs.rmSync(backup, { recursive: true, force: true });
}

/** 判断一条 hook command 是否精确指向给定脚本（完整路径 token 边界，不误伤 .bak 等相邻脚本） */
export function ownedCommandPredicate(canonicalScriptAbs: string): (command: string) => boolean {
  const target = canonicalScriptAbs.replace(/\\/g, '/');
  const escaped = target.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`(?:^|["'\\s])${escaped}(?=$|["'\\s])`);
  return (command: string) => re.test(command.replace(/\\/g, '/'));
}

export function normalizeMarketPathKey(p: string): string {
  const normalized = path.resolve(p).replace(/\\/g, '/').replace(/\/+$/, '');
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

export function marketItemSourcePaths(item: Record<string, unknown>): string[] {
  const out: string[] = [];
  if (typeof item.description === 'string') {
    const m = /Marketplace from\s+(.+?)\s*$/i.exec(item.description);
    if (m?.[1]) out.push(m[1]);
  }
  for (const key of ['path', 'source'] as const) {
    const v = item[key];
    if (typeof v === 'string' && v.trim()) out.push(v.trim());
    else if (v && typeof v === 'object') {
      // 部分宿主 `plugins marketplace list --json` 的 source 是对象：{ source: "directory", path: "/..." }
      const sp = (v as Record<string, unknown>).path;
      if (typeof sp === 'string' && sp.trim()) out.push(sp.trim());
    }
  }
  return out;
}

export function escapeRegExpText(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function nonJsonLineHasOwnMarket(line: string, marketplaceDir: string, marketName: string): boolean {
  // 市场名必须是独立 token（不能是 /tmp/ki-hook-* 之类路径的子串）
  const tokens = line.split(/[\s,;"'[\]()=:]+/).filter(Boolean);
  if (!tokens.includes(marketName)) return false;
  // 路径后面不允许紧贴目录名字符（排除 marketplace2 / marketplace.bak 等相邻目录）
  const normDir = marketplaceDir.replace(/\\/g, '/');
  const dirRe = new RegExp(`${escapeRegExpText(normDir)}(?![A-Za-z0-9_.-])`, process.platform === 'win32' ? 'i' : '');
  return dirRe.test(line.replace(/\\/g, '/'));
}
