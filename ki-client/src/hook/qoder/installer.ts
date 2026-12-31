/**
 * Qoder 家族（qoder / qoder-cn）Hook 市场打包与 CLI 安装器。
 *
 * 两个 agent 共享本实现，只是「宿主参数」不同：
 * - qoder    ：qodercli  + ~/.qoder（QODER_CONFIG_DIR 覆盖），插件市场安装 → 会话启动注入（CLI 主通道）
 * - qoder-cn ：qoderclicn（缺失回退 qodercli --config-dir）+ ~/.qoder-cn（QODERCN_CONFIG_DIR 覆盖）
 *
 * 宿主约束（来自官方文档与本机 qodercli 1.2.5 实测）：
 * - 本地市场：`.qoder-plugin/marketplace.json`（name / owner / plugins[]，source 必须以 ./ 开头）
 * - 插件清单：`.qoder-plugin/plugin.json`，hook 配置在 `hooks/hooks.json`（保留外层 hooks 键）
 * - 命令用 `node "${QODER_PLUGIN_ROOT}/hook.mjs" <event>`，QODER_PLUGIN_ROOT 由 shell 展开、必须双引号；显式 timeout（秒）
 * - 安装：`plugins marketplace add <dir>`（已存在按已注册继续）→ `plugins marketplace update ki` →
 *   `plugins install ki-context@ki -s user --json`（已装则 `plugins update`）→ `plugins enable`
 * - 卸载：`plugins uninstall ki-context@ki -s user` → 仅当市场来源路径精确等于本 agent marketplaceDir 时
 *   `plugins marketplace remove ki` → 清宿主 cache/ki 与 agentHome 内自有文件
 * - 缓存拷贝会丢符号链接与 node_modules：市场目录只放真实文件，薄入口用绝对 file:// 引 runtime-api
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

import { ClientError } from '../../errors.js';
import { fetchContextPackage } from '../../commands/context.js';
import { readConfig, resolveConfigPath } from '../../config.js';
import { resolveRemote } from '../../remote.js';
import {
  assertShellSafePath,
  createSpawnCliRunner,
  defaultRuntimeApiPath,
  looksLikeAlreadyExists,
  marketItemSourcePaths,
  nonJsonLineHasOwnMarket,
  normalizeMarketPathKey,
  ownedCommandPredicate,
  renderThinHookMjs,
  swapDirectory,
} from '../core/install-utils.js';
import {
  assertPathInside,
  ensurePrivateDir,
  readJsonFile,
  writeJsonAtomic,
  writeTextAtomic,
} from '../core/paths.js';
import { mergeAgentSettingsHooks, type HookEventSpec } from '../core/settings-merge.js';
import type {
  AgentHookContext,
  AgentHookModule,
  AgentInstallResult,
  AgentUninstallResult,
  CliRunner,
  HostHookAdapter,
} from '../core/types.js';
import { qoderAdapter } from './adapter.js';
import { createSessionMemoryRunner } from '../core/session-memory.js';

export const QODER_PLUGIN_NAME = 'ki-context';
export const QODER_MARKET_NAME = 'ki';
export const QODER_PLUGIN_ID = `${QODER_PLUGIN_NAME}@${QODER_MARKET_NAME}`;

/** Qoder hooks.json 事件规格（SessionStart / PreCompact 不写 matcher，全收所有触发来源） */
export const QODER_HOOK_SPECS: readonly HookEventSpec[] = [
  { key: 'SessionStart', timeout: 10 },
  { key: 'UserPromptSubmit', timeout: 8 },
  { key: 'PreCompact', timeout: 5 },
  { key: 'Stop', timeout: 8 },
  { key: 'SessionEnd', timeout: 5 },
];

const SPEC_ARG: Record<string, string> = {
  SessionStart: 'session-start',
  UserPromptSubmit: 'user-prompt-submit',
  PreCompact: 'pre-compact',
  Stop: 'stop',
  SessionEnd: 'end',
};

/** Windows 下 exec form（command + args）需 Qoder CLI ≥ 1.1.88；更旧版本走 shell 形式 */
const QODER_EXEC_ARGS_FLOOR = '1.1.88';

export interface QoderHostProfile {
  /** agent 标识：qoder / qoder-cn */
  id: string;
  /** 默认 CLI 名：qodercli / qoderclicn */
  defaultBin: string;
  /** CLI 路径覆盖环境变量：QODER_BIN / QODERCN_BIN */
  envBinKey: string;
  /** 配置根环境变量：QODER_CONFIG_DIR / QODERCN_CONFIG_DIR */
  configEnvKey: string;
  /** 默认配置根目录名：.qoder / .qoder-cn */
  homeDirName: string;
  /** 当本机找不到专属 CLI 时，回退使用的 CLI 与需附加的 --config-dir */
  fallbackBin?: string;
  /** 回退时传给 CLI 的配置根环境变量（qoder-cn 回退 qodercli 时强制用 QODER_CONFIG_DIR，因为 qodercli 不识别 QODERCN_CONFIG_DIR） */
  fallbackConfigEnvKey?: string;
  /** statusExtra 中判断插件是否已登记的字段名 */
  pluginListedKey: string;
}

export const QODER_PROFILE: QoderHostProfile = {
  id: 'qoder',
  defaultBin: 'qodercli',
  envBinKey: 'QODER_BIN',
  configEnvKey: 'QODER_CONFIG_DIR',
  homeDirName: '.qoder',
  pluginListedKey: 'pluginListedInQoder',
};

export const QODER_CN_PROFILE: QoderHostProfile = {
  id: 'qoder-cn',
  defaultBin: 'qoderclicn',
  envBinKey: 'QODERCN_BIN',
  configEnvKey: 'QODERCN_CONFIG_DIR',
  homeDirName: '.qoder-cn',
  fallbackBin: 'qodercli',
  fallbackConfigEnvKey: 'QODER_CONFIG_DIR',
  pluginListedKey: 'pluginListedInQoderCn',
};

/** 某 agent 对应的 Qoder 配置根（环境变量优先，默认 ~/.qoder 或 ~/.qoder-cn） */
export function resolveQoderConfigRoot(profile: QoderHostProfile, explicit?: string): string {
  return path.resolve(
    explicit?.trim()
    || process.env[profile.configEnvKey]?.trim()
    || path.join(os.homedir(), profile.homeDirName),
  );
}

/** 该 agent 的 settings.json 路径（IDE 与 CLI 共用；支持 KI_SETTINGS_PATH 显式覆盖） */
export function resolveQoderSettingsPath(profile: QoderHostProfile, explicit?: string, configRoot?: string): string {
  return path.resolve(
    explicit?.trim()
    || process.env.KI_SETTINGS_PATH?.trim()
    || path.join(configRoot ?? resolveQoderConfigRoot(profile), 'settings.json'),
  );
}

/** CLI 调用参数：统一带 --config-dir <root>（qodercli 不识别 QODERCN_CONFIG_DIR，显式传入最稳） */
export function qoderCliBaseArgs(configRoot: string): string[] {
  return ['--config-dir', configRoot];
}

function qoderCliEnv(profile: QoderHostProfile): Record<string, string> {
  const root = resolveQoderConfigRoot(profile);
  return {
    [profile.configEnvKey]: root,
    ...(profile.fallbackConfigEnvKey ? { [profile.fallbackConfigEnvKey]: root } : {}),
  };
}

/** 构造该 agent 的 CLI runner：专属 CLI 不在 PATH 时回退 qodercli（并靠 --config-dir 指定 CN 根） */
export function createQoderCliRunner(profile: QoderHostProfile): CliRunner {
  const primary = createSpawnCliRunner(profile.defaultBin, profile.envBinKey, qoderCliEnv(profile));
  if (!profile.fallbackBin) return primary;
  const envBin = process.env[profile.envBinKey]?.trim();
  if (envBin) return primary;
  const fallback = createSpawnCliRunner(profile.fallbackBin, undefined, qoderCliEnv(profile));
  return async (args: string[]) => {
    const first = await primary(args);
    // 仅当主 CLI 不存在/不可执行（spawn 失败映射为 127；覆盖 POSIX ENOENT/EACCES 与 Windows cmd shim 的 not recognized）才回退
    if (first.code === 127 && /ENOENT|EACCES|not found|not recognized|不是内部或外部命令/i.test(first.stderr)) return fallback(args);
    return first;
  };
}

function readBaseVersion(): string {
  try {
    const pkg = JSON.parse(fs.readFileSync(new URL('../../../package.json', import.meta.url), 'utf8')) as { version?: string };
    return pkg.version && /^\d+\.\d+\.\d+$/.test(pkg.version) ? pkg.version : '1.0.0';
  } catch {
    return '1.0.0';
  }
}

function parseVersion(text: string): [number, number, number] | null {
  const m = /(\d+)\.(\d+)\.(\d+)/.exec(text);
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

/** 比较版本：a >= b */
export function versionAtLeast(a: string, b: string): boolean {
  const pa = parseVersion(a);
  const pb = parseVersion(b);
  if (!pa || !pb) return true; // 取不到版本按支持处理，避免误降级
  for (let i = 0; i < 3; i += 1) {
    if (pa[i]! > pb[i]!) return true;
    if (pa[i]! < pb[i]!) return false;
  }
  return true;
}

export interface QoderCommandOptions {
  /** 真实脚本绝对路径（settings 级 Hook 用；无 ${QODER_PLUGIN_ROOT} 可用；优先级高于 execForm） */
  absoluteScript?: string;
  /** Windows 是否使用 exec form（command + args，不需 Git Bash）；由 CLI 版本决定 */
  execForm?: boolean;
}

/** 单条 hook 命令对象（POSIX：node "${QODER_PLUGIN_ROOT}/hook.mjs" <event>；win32 新版本：command+args；win32 旧版本/显式绝对路径：shell 字符串） */
export function qoderHookCommand(
  eventArg: string,
  options: QoderCommandOptions,
  platform: NodeJS.Platform = process.platform,
): Record<string, unknown> {
  if (!/^[A-Za-z0-9][A-Za-z0-9-]*$/.test(eventArg)) {
    throw new ClientError('USAGE', `非法 hook 事件参数：${eventArg}`, '只允许字母/数字/连字符');
  }
  const script = options.absoluteScript
    ? assertShellSafePath(platform === 'win32' ? options.absoluteScript.replace(/\\/g, '/') : options.absoluteScript)
    : null;
  if (script) {
    return { type: 'command', command: `node "${script}" ${eventArg}` };
  }
  const rootVar = '${QODER_PLUGIN_ROOT}';
  if (options.execForm && platform === 'win32') {
    return { type: 'command', command: 'node', args: [`${rootVar}/hook.mjs`, eventArg] };
  }
  return { type: 'command', command: `node "${rootVar}/hook.mjs" ${eventArg}` };
}

/** 生成 hooks/hooks.json 内容（外层 hooks 键保留） */
export function buildQoderHooksJson(
  eventArgOverrides: Record<string, string> = SPEC_ARG,
  options: QoderCommandOptions = {},
  platform: NodeJS.Platform = process.platform,
): Record<string, unknown> {
  const hooks: Record<string, unknown> = {};
  const argsMap = eventArgOverrides && Object.keys(eventArgOverrides).length > 0 ? { ...SPEC_ARG, ...eventArgOverrides } : SPEC_ARG;
  for (const spec of QODER_HOOK_SPECS) {
    const eventArg = argsMap[spec.key]!;
    const cmd = qoderHookCommand(eventArg, options, platform);
    const hookObj: Record<string, unknown> = { ...cmd, timeout: spec.timeout };
    const group: Record<string, unknown> = { hooks: [hookObj] };
    hooks[spec.key] = [group];
  }
  return { hooks };
}

/** 生成 settings 级 Hook 命令（无 ${QODER_PLUGIN_ROOT}，必须绝对路径） */
export function qoderSettingsCommandFor(scriptAbsPath: string, eventArg: string, platform: NodeJS.Platform = process.platform): string {
  if (!/^[A-Za-z0-9][A-Za-z0-9-]*$/.test(eventArg)) {
    throw new ClientError('USAGE', `非法 hook 事件参数：${eventArg}`, '只允许字母/数字/连字符');
  }
  const safe = assertShellSafePath(platform === 'win32' ? scriptAbsPath.replace(/\\/g, '/') : scriptAbsPath);
  return `node "${safe}" ${eventArg}`;
}

export function mergeQoderSettingsHooks(
  profile: QoderHostProfile,
  existingText: string,
  scriptAbsPath: string,
  removeOnly = false,
  platform: NodeJS.Platform = process.platform,
): { text: string; changed: boolean } {
  const commands: Record<string, string> = {};
  if (!removeOnly) {
    for (const spec of QODER_HOOK_SPECS) {
      commands[spec.key] = qoderSettingsCommandFor(scriptAbsPath, SPEC_ARG[spec.key]!, platform);
    }
  }
  return mergeAgentSettingsHooks(existingText, QODER_HOOK_SPECS, commands, ownedCommandPredicate(scriptAbsPath));
}

/** 组装本地市场文件（真实文件，不含符号链接；版本号带模板内容哈希） */
export function buildQoderMarketplaceFiles(
  profile: QoderHostProfile,
  runtimeApiAbs: string,
  options: QoderCommandOptions & { platform?: NodeJS.Platform } = {},
): Map<string, string> {
  const hooksJson = JSON.stringify(buildQoderHooksJson(SPEC_ARG, options, options.platform ?? process.platform), null, 2) + '\n';
  const mjs = renderThinHookMjs(runtimeApiAbs, profile.id);
  const version = `${readBaseVersion()}+${crypto.createHash('sha256').update(hooksJson + mjs).digest('hex').slice(0, 8)}`;
  const description = 'Inject ki scope startup context via ki-client context';
  const marketplaceJson = JSON.stringify({
    name: QODER_MARKET_NAME,
    owner: { name: 'ki-client' },
    plugins: [{ name: QODER_PLUGIN_NAME, source: `./plugins/${QODER_PLUGIN_NAME}`, version, description }],
  }, null, 2) + '\n';
  const pluginJson = JSON.stringify({ name: QODER_PLUGIN_NAME, version, description }, null, 2) + '\n';
  return new Map<string, string>([
    ['.qoder-plugin/marketplace.json', marketplaceJson],
    [`plugins/${QODER_PLUGIN_NAME}/.qoder-plugin/plugin.json`, pluginJson],
    [`plugins/${QODER_PLUGIN_NAME}/hooks/hooks.json`, hooksJson],
    [`plugins/${QODER_PLUGIN_NAME}/hook.mjs`, mjs],
  ]);
}

function manualHint(profile: QoderHostProfile, marketplaceDir: string, configRoot: string): string {
  const cli = profile.fallbackBin ? `${profile.defaultBin}（或 ${profile.fallbackBin} --config-dir "${configRoot}"）` : profile.defaultBin;
  return `手动安装：${cli} ${qoderCliBaseArgs(configRoot).join(' ')} plugins marketplace add "${marketplaceDir}" && ${profile.defaultBin} ${qoderCliBaseArgs(configRoot).join(' ')} plugins install ${QODER_PLUGIN_ID} -s user`;
}

async function queryCliVersion(cli: CliRunner): Promise<string> {
  const res = await cli(['--version']);
  return res.code === 0 ? res.stdout.trim() : '';
}

async function installQoder(profile: QoderHostProfile, ctx: AgentHookContext, via: 'plugin' | 'settings'): Promise<AgentInstallResult> {
  const agentHome = ctx.agentHome;
  ensurePrivateDir(agentHome);
  const configRoot = resolveQoderConfigRoot(profile);
  const runCli = ctx.runCli ?? createQoderCliRunner(profile);

  const remote = resolveRemote(readConfig(resolveConfigPath(ctx.configPath)), ctx.remoteName);
  const notes: string[] = [];
  if (!ctx.force) {
    try {
      await fetchContextPackage(remote, { cwd: process.cwd() }, { timeoutMs: 5000, precheck: false });
      notes.push('远端 context.read 预检通过');
    } catch (err) {
      const code = err instanceof ClientError ? err.code : 'SERVER_ERROR';
      const msg = (err as Error)?.message ?? String(err);
      throw new ClientError(code, `远端预检未通过（${code}）：${msg}`, '请确认 Token 有 context.read 权限且服务端开启 downloadApi；确认无误可加 --force 跳过预检强制安装');
    }
  } else {
    notes.push('已通过 --force 跳过远端预检');
  }

  const runtimeApiAbs = ctx.runtimeAbsPath ?? defaultRuntimeApiPath();
  const canonicalHookPath = path.join(agentHome, 'hook.mjs');
  const platform = ctx.platform ?? process.platform;
  writeTextAtomic(canonicalHookPath, renderThinHookMjs(runtimeApiAbs, profile.id), 0o755);

  const installFile = path.join(agentHome, 'install.json');
  const maxBytes = 9000;
  const timeoutMs = 3000;

  if (via === 'settings') {
    const settingsPath = resolveQoderSettingsPath(profile, ctx.settingsPath, configRoot);
    const existingText = fs.existsSync(settingsPath) ? fs.readFileSync(settingsPath, 'utf8') : '';
    if (existingText) {
      const backup = path.join(agentHome, `settings.backup-${Date.now()}.json`);
      writeTextAtomic(backup, existingText, 0o600);
      notes.push(`已备份原 settings.json 到 ${backup}`);
    }
    const commands: Record<string, string> = {};
    for (const spec of QODER_HOOK_SPECS) {
      commands[spec.key] = qoderSettingsCommandFor(canonicalHookPath, SPEC_ARG[spec.key]!, platform);
    }
    const merged = mergeAgentSettingsHooks(existingText, QODER_HOOK_SPECS, commands, ownedCommandPredicate(canonicalHookPath));
    writeTextAtomic(settingsPath, merged.text, 0o600);
    writeJsonAtomic(installFile, {
      remote: remote.name,
      maxBytes,
      timeoutMs,
      mode: 'settings',
      hookScript: canonicalHookPath,
      settingsPath,
      configRoot,
      installedAt: new Date().toISOString(),
    });
    notes.push('已按 settings 模式幂等写入 Qoder settings.json（IDE 与 CLI 共用；卸载时只摘除指向本 hook.mjs 的条目）');
    return { mode: 'settings', agent: profile.id, remote: remote.name, notes, details: { installFile, settingsPath, configRoot } };
  }

  const marketplaceDir = path.join(agentHome, 'marketplace');
  const stagedDir = path.join(agentHome, `marketplace.staged-${process.pid}`);
  fs.rmSync(stagedDir, { recursive: true, force: true });
  ensurePrivateDir(stagedDir);
  const useExecForm = platform === 'win32' && versionAtLeast(await queryCliVersion(runCli), QODER_EXEC_ARGS_FLOOR);
  const files = buildQoderMarketplaceFiles(profile, runtimeApiAbs, { execForm: useExecForm, platform });
  for (const [rel, content] of files.entries()) {
    const target = path.join(stagedDir, rel);
    fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
    fs.writeFileSync(target, content, { encoding: 'utf8', mode: rel.endsWith('.mjs') ? 0o755 : 0o600 });
  }
  swapDirectory(stagedDir, marketplaceDir);

  const base = qoderCliBaseArgs(configRoot);
  const addRes = await runCli([...base, 'plugins', 'marketplace', 'add', marketplaceDir]);
  if (addRes.code !== 0 && !looksLikeAlreadyExists(`${addRes.stdout}\n${addRes.stderr}`) && !/已注册|already\s+registered|declared in/i.test(`${addRes.stdout}\n${addRes.stderr}`)) {
    throw new ClientError(
      'SERVER_ERROR',
      `${profile.defaultBin} plugins marketplace add 失败（exit ${addRes.code}）：${(addRes.stderr || addRes.stdout).trim().slice(0, 300)}`,
      `${manualHint(profile, marketplaceDir, configRoot)}；若 PATH 无 ${profile.defaultBin} 可用 ${profile.envBinKey} 指定路径`,
    );
  }

  const updateMarket = await runCli([...base, 'plugins', 'marketplace', 'update', QODER_MARKET_NAME]);
  if (updateMarket.code !== 0) notes.push(`提示：marketplace update 返回 ${updateMarket.code}（继续安装）`);

  const installRes = await runCli([...base, 'plugins', 'install', QODER_PLUGIN_ID, '-s', 'user', '--json']);
  if (installRes.code !== 0 && looksLikeAlreadyExists(`${installRes.stdout}\n${installRes.stderr}`)) {
    const updateRes = await runCli([...base, 'plugins', 'update', QODER_PLUGIN_ID, '-s', 'user']);
    if (updateRes.code !== 0) notes.push(`提示：已安装过，plugins update 返回 ${updateRes.code}（新版 hook 未变则忽略）`);
  } else if (installRes.code !== 0) {
    throw new ClientError(
      'SERVER_ERROR',
      `${profile.defaultBin} plugins install 失败（exit ${installRes.code}）：${(installRes.stderr || installRes.stdout).trim().slice(0, 300)}`,
      manualHint(profile, marketplaceDir, configRoot),
    );
  }

  const enableRes = await runCli([...base, 'plugins', 'enable', QODER_PLUGIN_ID, '-s', 'user']);
  if (enableRes.code !== 0) notes.push(`提示：plugins enable 返回非 0（${enableRes.code}），如未启用请手动 ${profile.defaultBin} plugins enable ${QODER_PLUGIN_ID} -s user`);

  writeJsonAtomic(installFile, {
    remote: remote.name,
    maxBytes,
    timeoutMs,
    mode: 'plugin',
    hookScript: canonicalHookPath,
    marketplaceDir,
    configRoot,
    installedAt: new Date().toISOString(),
  });
  notes.push(`Qoder 专属本地市场已注册（配置根 ${configRoot}）：${marketplaceDir}`);
  notes.push('新建 Qoder 会话生效（已打开会话可执行 /plugins reload 或重开会话）');
  return { mode: 'plugin', agent: profile.id, remote: remote.name, notes, details: { installFile, marketplaceDir, configRoot } };
}

async function uninstallQoder(profile: QoderHostProfile, ctx: AgentHookContext): Promise<AgentUninstallResult> {
  const agentHome = ctx.agentHome;
  const installFile = path.join(agentHome, 'install.json');
  const installRaw = readJsonFile<Record<string, unknown>>(installFile) ?? {};
  const hookScript = typeof installRaw.hookScript === 'string' && installRaw.hookScript
    ? installRaw.hookScript
    : path.join(agentHome, 'hook.mjs');
  const configRoot = resolveQoderConfigRoot(profile, typeof installRaw.configRoot === 'string' && installRaw.configRoot ? installRaw.configRoot : undefined);
  const base = qoderCliBaseArgs(configRoot);
  const runCli = ctx.runCli ?? createQoderCliRunner(profile);
  const notes: string[] = [];
  const details: Record<string, unknown> = {};

  const unRes = await runCli([...base, 'plugins', 'uninstall', QODER_PLUGIN_ID, '-s', 'user']);
  if (unRes.code === 0 && !/not installed/i.test(`${unRes.stdout}\n${unRes.stderr}`)) {
    details.removedPlugin = true;
    notes.push(`已卸载插件 ${QODER_PLUGIN_ID}`);
  } else {
    details.removedPlugin = false;
    notes.push(`插件卸载命令返回 ${unRes.code}（可能本未安装）：${(unRes.stderr || unRes.stdout).trim().slice(0, 160)}`);
  }

  // hookScript 仅在本 agentHome 内才可信
  let safeHookScript: string | null = null;
  try {
    safeHookScript = assertPathInside(agentHome, hookScript);
  } catch {
    notes.push('install.json 记录的 hookScript 不在本 agent 目录内，已跳过 settings 匹配与该路径删除');
  }

  if (safeHookScript) {
    // 仅当本 agent 是 settings 通道（或 install.json 记录了 settingsPath）时才扫描默认 settings.json，
    // 避免插件模式卸载时误读/重写用户 settings.json（例如用户手工加过同路径 hook 的情形）
    const recordedSettingsPath = typeof installRaw.settingsPath === 'string' && installRaw.settingsPath ? installRaw.settingsPath : '';
    const settingsChannel = recordedSettingsPath !== '' || installRaw.mode === 'settings';
    const settingsCandidates = new Set<string>([
      ...(settingsChannel ? [resolveQoderSettingsPath(profile, undefined, configRoot)] : []),
      ...(recordedSettingsPath ? [resolveQoderSettingsPath(profile, recordedSettingsPath, configRoot)] : []),
      ...(ctx.settingsPath ? [resolveQoderSettingsPath(profile, ctx.settingsPath, configRoot)] : []),
    ]);
    for (const sp of settingsCandidates) {
      try {
        if (!fs.existsSync(sp)) continue;
        const text = fs.readFileSync(sp, 'utf8');
        const parsed = JSON.parse(text) as unknown;
        const hooksMap = parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>).hooks : undefined;
        const pred = ownedCommandPredicate(safeHookScript);
        let hasOwned = false;
        if (hooksMap && typeof hooksMap === 'object' && !Array.isArray(hooksMap)) {
          for (const list of Object.values(hooksMap)) {
            if (!Array.isArray(list)) continue;
            for (const g of list) {
              const hs = g && typeof g === 'object' ? (g as Record<string, unknown>).hooks : undefined;
              if (!Array.isArray(hs)) continue;
              for (const h of hs) {
                const cmd = h && typeof h === 'object' ? (h as Record<string, unknown>).command : undefined;
                if (typeof cmd === 'string' && pred(cmd)) hasOwned = true;
              }
            }
          }
        }
        if (!hasOwned) continue;
        const cleaned = mergeQoderSettingsHooks(profile, text, safeHookScript, true);
        if (cleaned.changed) {
          writeTextAtomic(sp, cleaned.text, 0o600);
          details.cleanedSettings = true;
          notes.push(`已从 ${sp} 精准摘除本 Hook 的 settings 条目`);
        }
      } catch (err) {
        const msg = String((err as Error)?.message ?? err ?? '').slice(0, 160);
        notes.push(`跳过 ${sp} 清理（${msg}），请手动移除指向本 hook.mjs 的条目`);
      }
    }
  }

  // 仅注销来源路径精确等于本 marketplaceDir 的自有 ki 市场
  const marketplaceDir = path.join(agentHome, 'marketplace');
  const targetMarketKey = normalizeMarketPathKey(marketplaceDir);
  let oursRegistered = false;
  const listRes = await runCli([...base, 'plugins', 'marketplace', 'list', '--json']);
  if (listRes.code === 0) {
    const hasOwn = (item: unknown): boolean => {
      if (!item || typeof item !== 'object' || (item as Record<string, unknown>).name !== QODER_MARKET_NAME) return false;
      return marketItemSourcePaths(item as Record<string, unknown>).some((p) => normalizeMarketPathKey(p) === targetMarketKey);
    };
    try {
      const parsedList = JSON.parse(listRes.stdout) as unknown;
      if (Array.isArray(parsedList)) {
        oursRegistered = parsedList.some(hasOwn);
      } else if (parsedList && typeof parsedList === 'object') {
        // 兼容对象包裹格式（如 { marketplaces: [...] }）
        const inner = Object.values(parsedList as Record<string, unknown>).find((v) => Array.isArray(v));
        if (Array.isArray(inner)) oursRegistered = inner.some(hasOwn);
      }
    } catch {
      oursRegistered = listRes.stdout.split(/\r?\n/).some((line) => nonJsonLineHasOwnMarket(line, marketplaceDir, QODER_MARKET_NAME));
    }
    if (oursRegistered) {
      const rmRes = await runCli([...base, 'plugins', 'marketplace', 'remove', QODER_MARKET_NAME]);
      if (rmRes.code === 0) notes.push(`已注销本地市场 ${QODER_MARKET_NAME}`);
      else notes.push(`注销市场返回 ${rmRes.code}：${(rmRes.stderr || rmRes.stdout).trim().slice(0, 120)}`);
    }
  }

  // Qoder 卸载/移除市场后宿主缓存会留下 .orphaned_at；仅当确认 ki 市场是本 agent 自有时才清 cache/ki，避免误删外部同名市场缓存
  const ownCache = path.join(configRoot, 'plugins', 'cache', QODER_MARKET_NAME);
  try {
    if (oursRegistered && fs.existsSync(ownCache)) fs.rmSync(ownCache, { recursive: true, force: true });
  } catch {
    // 缓存清理失败不阻塞主流程
  }

  if (fs.existsSync(marketplaceDir)) {
    fs.rmSync(assertPathInside(agentHome, marketplaceDir), { recursive: true, force: true });
  }
  fs.rmSync(installFile, { force: true });
  fs.rmSync(assertPathInside(agentHome, path.join(agentHome, 'hook.mjs')), { force: true });
  try {
    if (fs.existsSync(agentHome) && fs.readdirSync(agentHome).length === 0) fs.rmdirSync(agentHome);
  } catch {
    // 非空（保留 state/logs 时）属正常
  }
  return { notes, details };
}

export function createQoderModule(profile: QoderHostProfile, adapter: HostHookAdapter): AgentHookModule {
  return {
    id: profile.id,
    adapter,
    runHook: adapter.session ? createSessionMemoryRunner(adapter, adapter.session) : undefined,
    install: (ctx, via) => installQoder(profile, ctx, via),
    uninstall: (ctx) => uninstallQoder(profile, ctx),
    async statusExtra({ runCli }) {
      const cli = runCli ?? createQoderCliRunner(profile);
      const configRoot = resolveQoderConfigRoot(profile);
      const res = await cli([...qoderCliBaseArgs(configRoot), 'plugins', 'list', '--json']);
      let listed = false;
      if (res.code === 0) {
        try {
          const parsed = JSON.parse(res.stdout) as unknown;
          listed = Array.isArray(parsed) && parsed.some((item) => {
            if (!item || typeof item !== 'object') return false;
            const id = (item as Record<string, unknown>).id;
            const name = (item as Record<string, unknown>).name;
            return id === QODER_PLUGIN_ID || name === QODER_PLUGIN_NAME;
          });
        } catch {
          // 非 JSON 文本输出兜底：必须同时出现完整插件 id 才算已登记
          listed = res.stdout.includes(QODER_PLUGIN_ID);
        }
      }
      return {
        [profile.pluginListedKey]: listed,
        configRoot,
        capabilities: {
          contextInjection: 'supported',
          sessionMemory: 'supported（需重装插件/重跑 install-settings 使 Stop、SessionEnd 生效，且服务端 sessionHosts 声明包含本宿主）',
          preToolDelivery: 'not-enabled（三期：未验证回执与打断）',
          stopContinue: 'not-enabled（三期：未验证续跑防循环）',
        },
      };
    },
  };
}

export const qoderModule: AgentHookModule = createQoderModule(QODER_PROFILE, qoderAdapter);
