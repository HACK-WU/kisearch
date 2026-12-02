/**
 * analysis-fs-tools.ts —— AI 分析专属只读文件沙箱工具（REQ-20261113-003 · S-02）
 *
 * ═══ 三条硬约束 ═══
 * 1. **物理隔离**：本模块的工具仅暴露给 `analysis-runner.ts`，**严禁**登记进
 *    `CHAT_MCP_TOOLS`（`chat/mcp-tool-registry.ts`）或 `/mcp`（`mcp-server-factory.ts`）。
 * 2. **全链路异步 IO**：遍历与读文件一律使用 `fs.promises` 并定期让出事件循环，
 *    绝不用 `readdirSync`/`readFileSync` 扫描大仓卡死 Node 单线程 HTTP/MCP 服务。
 * 3. **realpath 沙箱**：拒绝绝对路径、`..`、`\0` 与根外符号链接（含指向根外的悬空链接），
 *    一律返回 `OUT_OF_ROOT` 且不回传越界路径是否存在或内容。
 */

import fs from 'node:fs';
import path from 'node:path';
import type { ToolDef } from '../chat/llm-client.js';

export const FS_READ_MAX_LINES = 200;
export const FS_READ_DEFAULT_LINES = 120;
export const FS_READ_MAX_BYTES = 64 * 1024;
/**
 * `fs_read` 允许读取的单文件上限（REQ-20261127-001）。
 *
 * 旧实现直接 `readFile` 整个文件再切行：对话侧面向普通用户后，一个 GB 级日志
 * 就能把进程内存打满（超时也救不了，因为读文件是异步但整块缓冲）。
 * 8MB 足够覆盖正常源码文件；更大的文件应改用 `fs_grep` 定位后按行读取。
 */
export const FS_READ_MAX_FILE_BYTES = 8 * 1024 * 1024;
export const FS_GREP_MAX_HITS = 60;
export const FS_GREP_MAX_LINE_DISPLAY = 200;
export const FS_GREP_MAX_FILE_BYTES = 2 * 1024 * 1024;
export const FS_GREP_MAX_RAW_LINE_BYTES = 16 * 1024;
export const FS_FIND_MAX_RESULTS = 80;
export const FS_LS_MAX_ENTRIES = 200;
const BINARY_SNIFF_BYTES = 8 * 1024;
const YIELD_EVERY_FILES = 80;

const IGNORED_DIRS = new Set([
  '.git',
  'node_modules',
  'dist',
  'build',
  '.next',
  '.nuxt',
  'vendor',
  '.venv',
  '__pycache__',
  'coverage',
  '.cache',
]);

const FORBIDDEN_SYSTEM_ROOTS = new Set(['/', '/proc', '/sys', '/dev']);

// ─── 敏感路径拒绝（2026-12-02：从 chat/code-tools.ts 下沉到此处）──────────
//
// 为什么下沉：`code-tools.ts` 已经**值导入**本模块（`FS_READ_MAX_FILE_BYTES` / `runFs*`），
// 若反过来由本模块 import `code-tools` 的 `isSensitiveRelPath`，会构成值级循环依赖 ——
// ESM 下不必然报错，但模块求值顺序不确定时顶层常量可能为 `undefined`，属难查的隐患。
// 放在这里还有一个好处：敏感名单与 `FS_READ_MAX_FILE_BYTES` 同属"沙箱安全策略"，天然内聚。

const SENSITIVE_DIRS: ReadonlySet<string> = new Set(['.ssh', '.aws', '.gnupg', '.kube', '.docker']);

const SENSITIVE_BASENAMES: readonly RegExp[] = [
  /^\.env(\..*)?$/i,
  /^\.npmrc$/i,
  /^\.netrc$/i,
  /^\.git-credentials$/i,
  /^id_(rsa|dsa|ecdsa|ed25519)(\.pub)?$/i,
  /^credentials(\..*)?$/i,
  /^secrets?(\..*)?$/i,
  /\.(pem|key|p12|pfx|jks|keystore)$/i,
];

/**
 * 敏感路径判定：凭据目录 / 私钥 / `.env` 一律不读、不搜、不列。
 *
 * 例外：`.pub` 公钥与 `.env.example|sample|template|dist` 模板不拦（它们不是秘密）。
 *
 * 两侧共用：对话侧（`code-tools`）一直用它；分析侧自 2026-12-02 起也传（多根后
 * AI 可读关联库整个仓库，没有拦截是明确的安全缺陷）。
 */
export function isSensitiveRelPath(relPath: string): boolean {
  const segments = relPath.split('/').filter((s) => s.length > 0);
  if (segments.some((s) => SENSITIVE_DIRS.has(s.toLowerCase()))) return true;
  const base = segments[segments.length - 1] ?? '';
  if (/\.pub$/i.test(base)) return false;
  if (/^\.env\.(example|sample|template|dist)$/i.test(base)) return false;
  return SENSITIVE_BASENAMES.some((re) => re.test(base));
}

// ─── 多根（2026-12-02 · REQ-20261201-002 · S-03）────────────────────────

/**
 * 分析侧一个可读代码根。
 *
 * 与对话侧 `ChatCodeRoot` 的差别：分析侧有「主根必需」语义 —— 主根是事件所属库的目录，
 * 缺它整次分析不启动；关联根只是可选补充。所以单独一个类型，不复用。
 */
export interface AnalysisCodeRoot {
  /** 根标签（默认取库名），作为 `fs_*` 的 `root` 入参 */
  readonly label: string;
  /** validateTargetRootDir 后的真实路径 */
  readonly realRoot: string;
  /** true = 主根（事件所属库）；false = 关联库 */
  readonly primary: boolean;
}

/** 分析侧可读根集合解析结果 */
export interface AnalysisCodeRootsResult {
  /** 主根恒在首位 */
  readonly roots: readonly AnalysisCodeRoot[];
  /** 未参与的关联库及原因（主根问题会抛错，不走这里） */
  readonly skipped: ReadonlyArray<{ label: string; reason: 'unmapped' | 'unreadable' }>;
}

export interface FsSandboxContext {
  rawRoot: string;
  realRoot: string;
  /** 已读文件集合：去重计数用（2026-11-18 起不再作为上限闸门） */
  filesRead: Set<string>;
  signal?: AbortSignal;
  /**
   * 全部可读根（多根；2026-12-02）。
   *
   * **不传 = 退化为 `[realRoot]` 单根**（旧调用 / 单测 / `ask-runner` 行为逐字节不变）。
   * 传了则 `fs_*` 工具要求模型用 `root` 指定根（多于一个时）。
   */
  roots?: readonly AnalysisCodeRoot[];
  /**
   * 可选：敏感路径拒绝谓词（REQ-20261127-001）。
   * 传 relPath（相对根、POSIX），返回 true = 拒绝读取 / 跳过命中 / 不列出。
   * 分析侧不传（行为不变）；对话侧传敏感文件名单。
   */
  denyPath?: (relPath: string) => boolean;
  /**
   * 可选：单文件读取上限（字节）。不传 = 不限制（分析侧保持原行为）；
   * 对话侧传 `FS_READ_MAX_FILE_BYTES`，避免普通用户让模型整读 GB 级文件。
   */
  maxFileBytes?: number;
}

export type FsToolErrorCode =
  | 'OUT_OF_ROOT'
  | 'NOT_FOUND'
  | 'NOT_A_FILE'
  | 'NOT_A_DIR'
  | 'INVALID_ARG'
  | 'FORBIDDEN_PATH'
  | 'ABORTED';

export type FsToolResult =
  | { ok: true; data: Record<string, unknown> }
  | { ok: false; code: FsToolErrorCode; error: string };

export interface AnalysisToolEntry {
  readonly name: string;
  readonly def: ToolDef;
  run(args: Record<string, unknown>): Promise<Record<string, unknown>>;
  describe(args: Record<string, unknown>): { label: string; summary: string };
}

function isInside(realRoot: string, realTarget: string): boolean {
  const rel = path.relative(realRoot, realTarget);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function toPosixRel(realRoot: string, realTarget: string): string {
  const rel = path.relative(realRoot, realTarget);
  return rel === '' ? '.' : rel.split(path.sep).join('/');
}

/** 启动分析前校验配置的目标目录 */
export function validateTargetRootDir(
  rawDir: string,
): { ok: true; realRoot: string } | { ok: false; code: 'ANALYSIS_TARGET_UNREADABLE'; error: string } {
  const trimmed = rawDir.trim();
  if (!trimmed || trimmed.includes('\0') || !path.isAbsolute(trimmed)) {
    return { ok: false, code: 'ANALYSIS_TARGET_UNREADABLE', error: `目标目录必须是合法绝对路径：${rawDir}` };
  }
  const resolved = path.resolve(trimmed);
  if (
    FORBIDDEN_SYSTEM_ROOTS.has(resolved)
    || resolved.startsWith('/proc/')
    || resolved.startsWith('/sys/')
    || resolved.startsWith('/dev/')
  ) {
    return { ok: false, code: 'ANALYSIS_TARGET_UNREADABLE', error: `不允许分析系统目录：${resolved}` };
  }
  try {
    const lstat = fs.lstatSync(resolved);
    if (lstat.isSymbolicLink()) {
      const real = fs.realpathSync(resolved);
      if (FORBIDDEN_SYSTEM_ROOTS.has(real) || real.startsWith('/proc/') || real.startsWith('/sys/') || real.startsWith('/dev/')) {
        return { ok: false, code: 'ANALYSIS_TARGET_UNREADABLE', error: `目标目录指向系统受限路径：${real}` };
      }
    }
    const realRoot = fs.realpathSync(resolved);
    const stat = fs.statSync(realRoot);
    if (!stat.isDirectory()) {
      return { ok: false, code: 'ANALYSIS_TARGET_UNREADABLE', error: `目标路径不是目录：${rawDir}` };
    }
    fs.accessSync(realRoot, fs.constants.R_OK);
    return { ok: true, realRoot };
  } catch (err) {
    return { ok: false, code: 'ANALYSIS_TARGET_UNREADABLE', error: `目标目录不可读（${rawDir}）：${(err as Error).message}` };
  }
}

// ─── 选根（多根；2026-12-02 · REQ-20261201-002 · S-03）──────────────────

/** 单次调用最多几个可读根（`grep` 全量扫多根会打满 IO 与超时预算） */
export const ANALYSIS_MAX_CODE_ROOTS = 5;

export type AnalysisRootPick =
  | { ok: true; root: AnalysisCodeRoot }
  | { ok: false; code: 'NO_ROOT' | 'ROOT_REQUIRED' | 'UNKNOWN_ROOT'; error: string };

/**
 * 从上下文选本次要读的根。
 *
 * 规则（与对话侧 `pickRoot` 同形，但语义按分析域"主根必需"调整）：
 * · `ctx.roots` 不传 → 退化为单根 `ctx.realRoot`（**旧行为逐字节不变**）；
 * · 只有一个根 → `root` 可省略；传了必须匹配其 label；
 * · 多个根 → `root` 必填；未知 label → 列出可用项。
 */
export function pickAnalysisRoot(ctx: FsSandboxContext, raw: unknown): AnalysisRootPick {
  const roots: readonly AnalysisCodeRoot[] = ctx.roots && ctx.roots.length > 0
    ? ctx.roots
    : [{ label: path.basename(ctx.realRoot) || ctx.realRoot, realRoot: ctx.realRoot, primary: true }];

  if (roots.length === 0) {
    return { ok: false, code: 'NO_ROOT', error: '本次没有可读的代码根' };
  }

  const wanted = typeof raw === 'string' ? raw.trim() : '';
  if (wanted) {
    const hit = roots.find((r) => r.label === wanted);
    if (!hit) {
      return {
        ok: false,
        code: 'UNKNOWN_ROOT',
        error: `未知的可读根「${wanted}」；可用：${roots.map((r) => r.label).join(' | ')}`,
      };
    }
    return { ok: true, root: hit };
  }

  if (roots.length === 1) return { ok: true, root: roots[0]! };

  return {
    ok: false,
    code: 'ROOT_REQUIRED',
    error: `本次有 ${roots.length} 个可读根，请指定 root：${roots.map((r) => r.label).join(' | ')}`,
  };
}

/**
 * 沙箱路径解析：
 * · 拒绝绝对路径、反斜杠、`..`、`\0`；
 * · 对路径或最近存在的祖先目录做 `realpath`，确保哪怕中间目录是根外 symlink（包括指向不存在文件）也报 `OUT_OF_ROOT`。
 */
export async function resolveSafePath(
  realRoot: string,
  relInput: string,
): Promise<
  | { ok: true; realPath: string; relPath: string }
  | { ok: false; code: 'OUT_OF_ROOT' | 'NOT_FOUND'; error: string }
> {
  if (typeof relInput !== 'string') {
    return { ok: false, code: 'OUT_OF_ROOT', error: '路径参数非法' };
  }
  const raw = relInput.trim();
  if (raw.includes('\0')) {
    return { ok: false, code: 'OUT_OF_ROOT', error: '路径越出允许目录范围' };
  }
  if (raw === '' || raw === '.') {
    return { ok: true, realPath: realRoot, relPath: '.' };
  }
  if (path.isAbsolute(raw) || raw.startsWith('/') || raw.startsWith('\\')) {
    return { ok: false, code: 'OUT_OF_ROOT', error: '路径越出允许目录范围' };
  }
  const segments = raw.split(/[\\/]+/).filter((s) => s.length > 0 && s !== '.');
  if (segments.some((s) => s === '..')) {
    return { ok: false, code: 'OUT_OF_ROOT', error: '路径越出允许目录范围' };
  }

  const candidate = path.resolve(realRoot, ...segments);
  if (!isInside(realRoot, candidate)) {
    return { ok: false, code: 'OUT_OF_ROOT', error: '路径越出允许目录范围' };
  }

  try {
    const resolved = await fs.promises.realpath(candidate);
    if (!isInside(realRoot, resolved)) {
      return { ok: false, code: 'OUT_OF_ROOT', error: '路径越出允许目录范围' };
    }
    return { ok: true, realPath: resolved, relPath: toPosixRel(realRoot, resolved) };
  } catch (err) {
    // 若 candidate 本身不存在或为指向根外的悬空链接：检查最近存在的祖先是否越界
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') {
      // 检查是否由指向根外的 symlink 引起
      let cur = candidate;
      while (cur !== realRoot && cur.length > realRoot.length) {
        try {
          const lstat = await fs.promises.lstat(cur);
          if (lstat.isSymbolicLink()) {
            const linkTarget = await fs.promises.readlink(cur);
            const absTarget = path.resolve(path.dirname(cur), linkTarget);
            if (!isInside(realRoot, absTarget)) {
              return { ok: false, code: 'OUT_OF_ROOT', error: '路径越出允许目录范围' };
            }
          }
          const parentReal = await fs.promises.realpath(cur);
          if (!isInside(realRoot, parentReal)) {
            return { ok: false, code: 'OUT_OF_ROOT', error: '路径越出允许目录范围' };
          }
          break;
        } catch {
          const parent = path.dirname(cur);
          if (parent === cur) break;
          cur = parent;
        }
      }
      return { ok: false, code: 'NOT_FOUND', error: `路径不存在：${raw}` };
    }
    return { ok: false, code: 'NOT_FOUND', error: `无法访问路径：${raw}` };
  }
}

async function isBinaryFile(filePath: string): Promise<boolean> {
  const fh = await fs.promises.open(filePath, 'r');
  try {
    const buf = Buffer.allocUnsafe(BINARY_SNIFF_BYTES);
    const { bytesRead } = await fh.read(buf, 0, BINARY_SNIFF_BYTES, 0);
    for (let i = 0; i < bytesRead; i++) {
      if (buf[i] === 0) return true;
    }
    return false;
  } finally {
    await fh.close();
  }
}

function globToRegex(glob: string): RegExp {
  const normalized = glob.trim().replace(/\\/g, '/');
  let re = '^';
  for (let i = 0; i < normalized.length; i++) {
    const ch = normalized[i]!;
    if (ch === '*') {
      if (normalized[i + 1] === '*') {
        re += '.*';
        i++;
      } else {
        re += '[^/]*';
      }
    } else if (ch === '?') {
      re += '[^/]';
    } else if ('.+^${}()|[]\\'.includes(ch)) {
      re += `\\${ch}`;
    } else {
      re += ch;
    }
  }
  re += '$';
  return new RegExp(re, 'i');
}

function compileSearchMatcher(pattern: string): { match: (line: string) => boolean; mode: 'regex' | 'literal' } {
  const trimmed = pattern.slice(0, 200);
  // 简单 ReDoS 防护：存在嵌套量词（如 (a+)+ / (.*)* ）时降级为字面匹配
  const redosSuspect = /\([^)]*[+*][^)]*\)[+*{]/.test(trimmed);
  if (!redosSuspect) {
    try {
      const re = new RegExp(trimmed, 'i');
      return { match: (line: string) => re.test(line), mode: 'regex' };
    } catch {
      // 非法正则自动退回字面匹配
    }
  }
  const lower = trimmed.toLowerCase();
  return { match: (line: string) => line.toLowerCase().includes(lower), mode: 'literal' };
}

function yieldEventLoop(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

function checkAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw new Error('ABORTED');
}

export async function runFsLs(ctx: FsSandboxContext, rawPath = '.'): Promise<FsToolResult> {
  if (ctx.signal?.aborted) return { ok: false, code: 'ABORTED', error: '分析已中止' };
  const resolved = await resolveSafePath(ctx.realRoot, rawPath);
  if (!resolved.ok) return resolved;

  try {
    const stat = await fs.promises.stat(resolved.realPath);
    if (!stat.isDirectory()) return { ok: false, code: 'NOT_A_DIR', error: `不是目录：${resolved.relPath}` };
    const dirents = await fs.promises.readdir(resolved.realPath, { withFileTypes: true });
    const baseRel = resolved.relPath === '.' ? '' : `${resolved.relPath}/`;
    const filtered = dirents
      .filter((d) => !IGNORED_DIRS.has(d.name) && !ctx.denyPath?.(`${baseRel}${d.name}`))
      .map((d) => ({
        name: d.name,
        type: d.isDirectory() ? 'dir' : d.isFile() ? 'file' : 'other',
      }))
      .sort((a, b) => (a.type === b.type ? a.name.localeCompare(b.name) : a.type === 'dir' ? -1 : 1));
    const truncated = filtered.length > FS_LS_MAX_ENTRIES;
    return {
      ok: true,
      data: {
        path: resolved.relPath,
        total: filtered.length,
        truncated,
        entries: filtered.slice(0, FS_LS_MAX_ENTRIES),
      },
    };
  } catch (err) {
    return { ok: false, code: 'NOT_FOUND', error: `读取目录失败：${(err as Error).message}` };
  }
}

export async function runFsFind(
  ctx: FsSandboxContext,
  namePattern: string,
  rawPath = '.',
): Promise<FsToolResult> {
  if (ctx.signal?.aborted) return { ok: false, code: 'ABORTED', error: '分析已中止' };
  const needle = typeof namePattern === 'string' ? namePattern.trim() : '';
  if (!needle) return { ok: false, code: 'INVALID_ARG', error: 'name 不能为空' };

  const resolved = await resolveSafePath(ctx.realRoot, rawPath);
  if (!resolved.ok) return resolved;

  try {
    const stat = await fs.promises.stat(resolved.realPath);
    if (!stat.isDirectory()) return { ok: false, code: 'NOT_A_DIR', error: `不是目录：${resolved.relPath}` };
  } catch {
    return { ok: false, code: 'NOT_FOUND', error: `目录不存在：${resolved.relPath}` };
  }

  const hasGlobChars = /[*?]/.test(needle);
  const matcher = hasGlobChars
    ? globToRegex(needle.includes('/') ? needle : `**/${needle}`)
    : null;
  const lowerNeedle = needle.toLowerCase();

  const matches: string[] = [];
  let truncated = false;
  let visited = 0;
  const queue: string[] = [resolved.realPath];

  try {
    while (queue.length > 0) {
      checkAborted(ctx.signal);
      const dir = queue.shift()!;
      const dirents = await fs.promises.readdir(dir, { withFileTypes: true });
      dirents.sort((a, b) => a.name.localeCompare(b.name));
      for (const d of dirents) {
        if (d.isSymbolicLink() || IGNORED_DIRS.has(d.name)) continue;
        const full = path.join(dir, d.name);
        if (d.isDirectory()) {
          queue.push(full);
        } else if (d.isFile()) {
          visited++;
          if (visited % YIELD_EVERY_FILES === 0) await yieldEventLoop();
          const rel = toPosixRel(ctx.realRoot, full);
          if (ctx.denyPath?.(rel)) continue;
          const hit = matcher ? matcher.test(rel) : rel.toLowerCase().includes(lowerNeedle);
          if (hit) {
            if (matches.length >= FS_FIND_MAX_RESULTS) {
              truncated = true;
              break;
            }
            matches.push(rel);
          }
        }
      }
      if (truncated) break;
    }
  } catch (err) {
    if ((err as Error).message === 'ABORTED') return { ok: false, code: 'ABORTED', error: '分析已中止' };
    return { ok: false, code: 'NOT_FOUND', error: `查找失败：${(err as Error).message}` };
  }

  return {
    ok: true,
    data: {
      pattern: needle,
      path: resolved.relPath,
      count: matches.length,
      truncated,
      paths: matches,
    },
  };
}

export async function runFsGrep(
  ctx: FsSandboxContext,
  pattern: string,
  opts?: { path?: string; glob?: string },
): Promise<FsToolResult> {
  if (ctx.signal?.aborted) return { ok: false, code: 'ABORTED', error: '分析已中止' };
  const needle = typeof pattern === 'string' ? pattern.trim() : '';
  if (!needle) return { ok: false, code: 'INVALID_ARG', error: 'pattern 不能为空' };

  const resolved = await resolveSafePath(ctx.realRoot, opts?.path ?? '.');
  if (!resolved.ok) return resolved;

  const { match, mode } = compileSearchMatcher(needle);
  const globRe = opts?.glob?.trim()
    ? globToRegex(opts.glob.includes('/') ? opts.glob.trim() : `**/${opts.glob.trim()}`)
    : null;

  const hits: Array<{ file: string; line: number; text: string }> = [];
  let truncated = false;
  let skippedBinary = 0;
  let scannedFiles = 0;

  const scanOneFile = async (realFile: string): Promise<void> => {
    const rel = toPosixRel(ctx.realRoot, realFile);
    if (ctx.denyPath?.(rel)) return;
    if (globRe && !globRe.test(rel)) return;
    const st = await fs.promises.stat(realFile);
    if (!st.isFile() || st.size > FS_GREP_MAX_FILE_BYTES) return;
    scannedFiles++;
    if (scannedFiles % YIELD_EVERY_FILES === 0) await yieldEventLoop();
    if (await isBinaryFile(realFile)) {
      skippedBinary++;
      return;
    }
    const content = await fs.promises.readFile(realFile, 'utf8');
    const lines = content.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const lineText = lines[i]!;
      if (lineText.length > FS_GREP_MAX_RAW_LINE_BYTES) continue;
      if (match(lineText)) {
        if (hits.length >= FS_GREP_MAX_HITS) {
          truncated = true;
          return;
        }
        const trimmed = lineText.trim();
        hits.push({
          file: rel,
          line: i + 1,
          text: trimmed.length > FS_GREP_MAX_LINE_DISPLAY
            ? `${trimmed.slice(0, FS_GREP_MAX_LINE_DISPLAY)}…`
            : trimmed,
        });
      }
    }
  };

  try {
    const targetStat = await fs.promises.stat(resolved.realPath);
    if (targetStat.isFile()) {
      await scanOneFile(resolved.realPath);
    } else if (targetStat.isDirectory()) {
      const queue: string[] = [resolved.realPath];
      while (queue.length > 0 && !truncated) {
        checkAborted(ctx.signal);
        const dir = queue.shift()!;
        const dirents = await fs.promises.readdir(dir, { withFileTypes: true });
        dirents.sort((a, b) => a.name.localeCompare(b.name));
        for (const d of dirents) {
          if (d.isSymbolicLink() || IGNORED_DIRS.has(d.name)) continue;
          const full = path.join(dir, d.name);
          if (d.isDirectory()) {
            queue.push(full);
          } else if (d.isFile()) {
            await scanOneFile(full);
            if (truncated) break;
          }
        }
      }
    }
  } catch (err) {
    if ((err as Error).message === 'ABORTED') return { ok: false, code: 'ABORTED', error: '分析已中止' };
    return { ok: false, code: 'NOT_FOUND', error: `检索失败：${(err as Error).message}` };
  }

  return {
    ok: true,
    data: {
      pattern: needle,
      matchMode: mode,
      count: hits.length,
      truncated,
      skippedBinary,
      scannedFiles,
      ...(truncated ? { hint: '命中结果过多已截断（上限 60 条），建议细化关键词或指定 path/glob' } : {}),
      hits,
    },
  };
}

export async function runFsRead(
  ctx: FsSandboxContext,
  rawPath: string,
  opts?: { offset?: number; limit?: number },
): Promise<FsToolResult> {
  if (ctx.signal?.aborted) return { ok: false, code: 'ABORTED', error: '分析已中止' };
  const relArg = typeof rawPath === 'string' ? rawPath.trim() : '';
  if (!relArg) return { ok: false, code: 'INVALID_ARG', error: 'path 不能为空' };

  const resolved = await resolveSafePath(ctx.realRoot, relArg);
  if (!resolved.ok) return resolved;
  if (ctx.denyPath?.(resolved.relPath)) {
    return { ok: false, code: 'FORBIDDEN_PATH', error: '该路径被安全策略禁止读取' };
  }

  try {
    const stat = await fs.promises.stat(resolved.realPath);
    if (!stat.isFile()) return { ok: false, code: 'NOT_A_FILE', error: `不是文件：${resolved.relPath}` };
    if (ctx.maxFileBytes !== undefined && stat.size > ctx.maxFileBytes) {
      return {
        ok: false,
        code: 'INVALID_ARG',
        error: `文件过大（${stat.size} 字节，上限 ${ctx.maxFileBytes}）：请用 fs_grep 定位片段后按行读取`,
      };
    }
    // 2026-11-18：文件数上限取消，不再因读得多而拒绝（总超时也取消，能终止的只有用户「停止」与单轮请求超时）
    if (await isBinaryFile(resolved.realPath)) {
      return { ok: false, code: 'INVALID_ARG', error: `目标为二进制文件，跳过读取：${resolved.relPath}` };
    }

    ctx.filesRead.add(resolved.relPath);
    const text = await fs.promises.readFile(resolved.realPath, 'utf8');
    const lines = text.split(/\r?\n/);
    const totalLines = lines.length;
    const offset = Math.max(1, Math.floor(opts?.offset ?? 1));
    const limit = Math.min(FS_READ_MAX_LINES, Math.max(1, Math.floor(opts?.limit ?? FS_READ_DEFAULT_LINES)));
    if (offset > totalLines) {
      return {
        ok: true,
        data: {
          path: resolved.relPath,
          startLine: offset,
          endLine: offset - 1,
          totalLines,
          truncated: false,
          content: '',
        },
      };
    }

    const selected: string[] = [];
    let byteCount = 0;
    let truncatedByBytes = false;
    const maxEnd = Math.min(totalLines, offset + limit - 1);
    for (let lineNo = offset; lineNo <= maxEnd; lineNo++) {
      const lineStr = `${lineNo}|${lines[lineNo - 1] ?? ''}`;
      const addBytes = Buffer.byteLength(lineStr, 'utf8') + (selected.length > 0 ? 1 : 0);
      if (byteCount + addBytes > FS_READ_MAX_BYTES) {
        if (selected.length === 0) {
          // 单行超 64KB：截断该行保底返回
          selected.push(`${lineNo}|${Buffer.from(lines[lineNo - 1] ?? '', 'utf8').subarray(0, FS_READ_MAX_BYTES - 32).toString('utf8')}…[truncated]`);
        }
        truncatedByBytes = true;
        break;
      }
      selected.push(lineStr);
      byteCount += addBytes;
    }

    const endLine = offset + selected.length - 1;
    const truncated = truncatedByBytes || endLine < totalLines;
    return {
      ok: true,
      data: {
        path: resolved.relPath,
        startLine: offset,
        endLine,
        totalLines,
        truncated,
        content: selected.join('\n'),
      },
    };
  } catch (err) {
    return { ok: false, code: 'NOT_FOUND', error: `读取文件失败：${(err as Error).message}` };
  }
}

/**
 * 多根候选校验（2026-12-02 · REQ-20261201-002 · S-03）。
 *
 * **按顺序试全部根**，首个成功即返回并带回 `root` 标签。
 *
 * 为什么不要求模型输出 `root:file:line`：模型收尾时不一定记得自己读的是哪个根，
 * 格式变复杂会显著降低成功率。N ≤ 5 时逐根 stat 的成本可接受。
 */
export async function verifyCandidateLocationInRoots(
  roots: readonly AnalysisCodeRoot[],
  rawFile: string,
  line: number,
  endLine?: number,
): Promise<
  | { ok: true; root: string; file: string; line: number; endLine?: number; realSnippet: string }
  | { ok: false; reason: string }
> {
  const tried: string[] = [];
  for (const root of roots) {
    const r = await verifyCandidateLocation(root.realRoot, rawFile, line, endLine);
    if (r.ok) {
      return {
        ok: true,
        root: root.label,
        file: r.file,
        line: r.line,
        ...(r.endLine !== undefined ? { endLine: r.endLine } : {}),
        realSnippet: r.realSnippet,
      };
    }
    tried.push(root.label);
  }
  return {
    ok: false,
    reason: `在所有可读根（${tried.join(' | ')}）中都找不到 ${rawFile}:${line}`,
  };
}

/**
 * 汇总后二次校验候选代码位置（REQ-20261113-003 · S-04 防幻觉）：
 * 确认文件真实落在 `realRoot` 内、非二进制且 `line` 未超出总行数。
 */
export async function verifyCandidateLocation(
  realRoot: string,
  rawFile: string,
  line: number,
  endLine?: number,
): Promise<
  | { ok: true; file: string; line: number; endLine?: number; realSnippet: string }
  | { ok: false; reason: string }
> {
  const resolved = await resolveSafePath(realRoot, rawFile);
  if (!resolved.ok) return { ok: false, reason: `${rawFile}（路径越界或不存在）` };
  try {
    const stat = await fs.promises.stat(resolved.realPath);
    if (!stat.isFile()) return { ok: false, reason: `${resolved.relPath}（不是文件）` };
    if (await isBinaryFile(resolved.realPath)) return { ok: false, reason: `${resolved.relPath}（二进制文件）` };
    const text = await fs.promises.readFile(resolved.realPath, 'utf8');
    const lines = text.split(/\r?\n/);
    if (!Number.isInteger(line) || line < 1 || line > lines.length) {
      return { ok: false, reason: `${resolved.relPath}:${line}（行号越界，文件共 ${lines.length} 行）` };
    }
    const clampedEnd = endLine !== undefined && Number.isInteger(endLine) && endLine >= line
      ? Math.min(endLine, lines.length, line + 12)
      : undefined;
    const from = Math.max(1, line - 1);
    const to = Math.min(lines.length, clampedEnd ?? line + 2);
    const snippet = lines.slice(from - 1, to).join('\n').slice(0, 500);
    return {
      ok: true,
      file: resolved.relPath,
      line,
      ...(clampedEnd !== undefined && clampedEnd > line ? { endLine: clampedEnd } : {}),
      realSnippet: snippet,
    };
  } catch {
    return { ok: false, reason: `${rawFile}（不可读）` };
  }
}

/**
 * 归一化路径参数：剥掉模型回传的 `{label}:` 前缀，并据此推断根。
 *
 * ★ 2026-12-02（auto-review 修复 · P0）：
 *   多根时工具返回 `main:src/x.ts`，模型很自然会把**这个返回值原样**传给下一次调用。
 *   若不剥前缀，`resolveSafePath` 会把它当成文件名，报「路径不存在：main:src/x.ts」——
 *   实测复现（`path` 回传即失败），且模型很可能反复重试同一写法。
 *   对话侧早有等价实现（`code-tools.ts::normalizePathArg`），分析侧此前漏了。
 *
 * 规则（与对话侧同语义）：
 * · `path` 以某个已知根的 `{label}:` 开头 → 剥掉，并把根定为该 label；
 * · 与显式传的 `root` 不一致时**以前缀为准**（前缀是工具自己产生的，更可信）；
 * · 无前缀 → 原样返回，由 `pickAnalysisRoot` 按 `root` 决定。
 *
 * ⚠️ **前提：label 不含 `:`**。这条由 `validateScope`（`scope.ts`，只放行
 *    `[a-zA-Z0-9_-]`）保证 —— 若将来放宽库名字符集允许冒号，`"a:b:path"` 会被
 *    误剥成 label=`a`、path=`b:path`。放宽时须同步改这里的匹配方式（如要求前缀后
 *    紧跟非冒号字符，或改用结构化字段传根）。
 */
export function normalizeRootedPath(
  roots: readonly AnalysisCodeRoot[],
  rawRoot: unknown,
  rawPath: unknown,
): { root: unknown; path: unknown } {
  const p = typeof rawPath === 'string' ? rawPath : '';
  // ★ 必须扫**全部**已知根，不能只扫显式 `root` 对应的那个：
  //   模型可能传 `root=main` 却回传 `linked:src/x.ts`（上一步查的是 linked）——
  //   此时应以路径前缀为准，否则会去 main 下找 `linked:src/x.ts` 并报 NOT_FOUND。
  for (const root of roots) {
    const prefix = `${root.label}:`;
    if (!p.startsWith(prefix)) continue;
    const rest = p.slice(prefix.length);
    return { root: root.label, path: rest.length > 0 ? rest : '.' };
  }
  return { root: rawRoot, path: rawPath };
}

/**
 * 构造仅供 `analysis-runner` / `analysis-ask-runner` 使用的 4 个专属只读文件工具。
 *
 * ★ 2026-12-02（REQ-20261201-002 · S-03）：支持多根。
 * · `ctx.roots` 不传 → 单根（行为与改造前逐字节一致）；
 * · 多根时每个工具多一个 `root` 参数（必填），返回体的 path/hits 加 `{label}:` 前缀，
 *   避免不同仓库的同名文件在模型眼里"串台"。
 */
export function createFsToolEntries(ctx: FsSandboxContext): readonly AnalysisToolEntry[] {
  /** 本次可读根数（>1 时才暴露 `root` 参数，保持单根场景的 schema 零变化） */
  const rootsCount = ctx.roots && ctx.roots.length > 0 ? ctx.roots.length : 1;
  /** 已知根（用于剥前缀；单根时也给出，便于模型回传 `label:path`） */
  const knownRoots: readonly AnalysisCodeRoot[] = ctx.roots && ctx.roots.length > 0
    ? ctx.roots
    : [{ label: path.basename(ctx.realRoot) || ctx.realRoot, realRoot: ctx.realRoot, primary: true }];

  /** 有多个根时才追加 `root` 参数定义 */
  const rootProp = rootsCount > 1
    ? {
        root: {
          type: 'string',
          description: `可读根（必填）：${(ctx.roots ?? []).map((r) => r.label).join(' | ')}`,
        },
      }
    : {};

  /**
   * 统一执行：先选根，再用该根构造临时 ctx 调底层 `runFs*`。
   *
   * 为什么不改 `runFs*` 签名：它们是对话侧也在复用的共享实现（`code-tools.ts` 直接 import），
   * 加 `root` 参数会波及对话侧与既有单测。**选根只在这一层做**，底层仍收单根 ctx。
   */
  const runWithRoot = async (
    rawRoot: unknown,
    rawPath: unknown,
    fn: (rootCtx: FsSandboxContext, relPath: unknown) => Promise<FsToolResult>,
  ): Promise<Record<string, unknown>> => {
    // 先剥 `label:` 前缀并据此推断根（模型常把上一步的返回值原样回传）
    const norm = normalizeRootedPath(knownRoots, rawRoot, rawPath);
    const pick = pickAnalysisRoot(ctx, norm.root);
    if (!pick.ok) return { error: pick.error, code: pick.code };
    const rootCtx: FsSandboxContext = {
      ...ctx,
      rawRoot: pick.root.realRoot,
      realRoot: pick.root.realRoot,
    };
    const r = await fn(rootCtx, norm.path);
    if (!r.ok) return { error: r.error, code: r.code };
    // 多根时给路径类字段加 `{label}:` 前缀（单根不加，保持旧形状）
    if (rootsCount <= 1) return r.data;
    return prefixRootLabel(r.data, pick.root.label);
  };

  return [
    {
      name: 'fs_read',
      def: {
        type: 'function',
        function: {
          name: 'fs_read',
          description: `读取目标代码目录中指定文件的带行号文本片段（只读；单次最多 ${FS_READ_MAX_LINES} 行 / 64 KB）。用于精读上下文确认因果与真实行号。`,
          parameters: {
            type: 'object',
            properties: {
              path: { type: 'string', description: '相对所选根的文件路径，如 "src/auth/guard.ts"' },
              offset: { type: 'integer', minimum: 1, description: '起始行号（1-based），默认 1' },
              limit: { type: 'integer', minimum: 1, maximum: FS_READ_MAX_LINES, description: `读取行数，默认 ${FS_READ_DEFAULT_LINES}，上限 ${FS_READ_MAX_LINES}` },
              ...rootProp,
            },
            required: ['path'],
          },
        },
      },
      describe: (args) => ({
        label: '读取文件',
        summary: `${typeof args.root === 'string' ? `${args.root}:` : ''}${String(args.path ?? '')}${args.offset ? `:${args.offset}` : ''}`,
      }),
      run: async (args) => runWithRoot(args.root, args.path, (c, relPath) =>
        runFsRead(c, String(relPath ?? ''), {
          ...(typeof args.offset === 'number' ? { offset: args.offset } : {}),
          ...(typeof args.limit === 'number' ? { limit: args.limit } : {}),
        })),
    },
    {
      name: 'fs_grep',
      def: {
        type: 'function',
        function: {
          name: 'fs_grep',
          description: `在目标代码目录中按正则或字面关键词检索源码行（只读；跳过二进制与依赖目录；最多返回 ${FS_GREP_MAX_HITS} 条 file:line）。`,
          parameters: {
            type: 'object',
            properties: {
              pattern: { type: 'string', description: '检索正则或关键词（如报错文本、函数名、错误码）' },
              path: { type: 'string', description: '限定子目录或单文件（相对路径），默认整个所选根' },
              glob: { type: 'string', description: '文件名 glob 过滤（如 "*.ts"、"src/**/*.tsx"）' },
              ...rootProp,
            },
            required: ['pattern'],
          },
        },
      },
      describe: (args) => ({
        label: '检索源码',
        summary: `${typeof args.root === 'string' ? `[${args.root}] ` : ''}${String(args.pattern ?? '').slice(0, 60)}`,
      }),
      run: async (args) => runWithRoot(args.root, args.path, (c, relPath) =>
        runFsGrep(c, String(args.pattern ?? ''), {
          ...(typeof relPath === 'string' ? { path: relPath } : {}),
          ...(typeof args.glob === 'string' ? { glob: args.glob } : {}),
        })),
    },
    {
      name: 'fs_find',
      def: {
        type: 'function',
        function: {
          name: 'fs_find',
          description: `按文件名或路径模式在目标代码目录查找文件（只读；跳过 .git/node_modules；最多返回 ${FS_FIND_MAX_RESULTS} 条路径）。`,
          parameters: {
            type: 'object',
            properties: {
              name: { type: 'string', description: '文件名子串或 glob（如 "guard.ts"、"*.tsx"）' },
              path: { type: 'string', description: '限定起始子目录（相对路径），默认 "."' },
              ...rootProp,
            },
            required: ['name'],
          },
        },
      },
      describe: (args) => ({
        label: '查找文件',
        summary: `${typeof args.root === 'string' ? `[${args.root}] ` : ''}${String(args.name ?? '').slice(0, 60)}`,
      }),
      run: async (args) => runWithRoot(args.root, args.path, (c, relPath) =>
        runFsFind(c, String(args.name ?? ''), typeof relPath === 'string' ? relPath : '.')),
    },
    {
      name: 'fs_ls',
      def: {
        type: 'function',
        function: {
          name: 'fs_ls',
          description: `列出目标代码目录下一层子目录与文件（只读；最多返回 ${FS_LS_MAX_ENTRIES} 项）。`,
          parameters: {
            type: 'object',
            properties: {
              path: { type: 'string', description: '相对子目录路径，默认 "."' },
              ...rootProp,
            },
          },
        },
      },
      describe: (args) => ({
        label: '浏览目录',
        summary: `${typeof args.root === 'string' ? `[${args.root}] ` : ''}${String(args.path ?? '.')}`,
      }),
      run: async (args) => runWithRoot(args.root, args.path, (c, relPath) =>
        runFsLs(c, typeof relPath === 'string' ? relPath : '.')),
    },
  ];
}

/**
 * 给结果里的路径类字段加 `{label}:` 前缀（多根场景）。
 *
 * 覆盖三个形状：`path`（read/ls）、`hits[].file`（grep）、`paths[]`（find）。
 * 只加前缀不做别的变换 —— 加前缀是为了让模型能区分"两个仓库的同名文件"，
 * 而不是改变返回语义（行号、内容都原样保留）。
 */
function prefixRootLabel(data: Record<string, unknown>, label: string): Record<string, unknown> {
  const prefix = (p: unknown): unknown => (typeof p === 'string' && p.length > 0 && !p.startsWith(`${label}:`) ? `${label}:${p}` : p);
  const out: Record<string, unknown> = { ...data, root: label };
  if (typeof data.path === 'string') out.path = prefix(data.path);
  if (Array.isArray(data.hits)) {
    out.hits = data.hits.map((hit) => (
      hit !== null && typeof hit === 'object' && typeof (hit as { file?: unknown }).file === 'string'
        ? { ...(hit as Record<string, unknown>), file: prefix((hit as { file: string }).file) }
        : hit
    ));
  }
  if (Array.isArray(data.paths)) out.paths = data.paths.map(prefix);
  return out;
}
