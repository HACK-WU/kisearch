/**
 * CodeBuddy Hook 打包、插件市场安装与 A1 settings.json 回退安装（全部 CodeBuddy 规则集中在本目录）。
 *
 * 本地目录隔离：所有文件都在 `ctx.agentHome`（默认 `~/.ki-client/hook/codebuddy/`）内：
 *   install.json / hook.mjs / marketplace/ / state/ / logs/
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

import { ClientError } from '../../errors.js';
import { fetchContextPackage } from '../../commands/context.js';
import { readConfig, resolveConfigPath } from '../../config.js';
import { resolveRemote } from '../../remote.js';
import { assertShellSafePath, createSpawnCliRunner, defaultRuntimeApiPath, looksLikeAlreadyExists, renderThinHookMjs } from '../core/install-utils.js';
import {
  assertPathInside,
  ensurePrivateDir,
  readJsonFile,
  writeJsonAtomic,
  writeTextAtomic,
} from '../core/paths.js';
import { mergeAgentSettingsHooks, type HookEventSpec } from '../core/settings-merge.js';
import type { AgentHookContext, AgentHookModule, AgentInstallResult, AgentUninstallResult } from '../core/types.js';
import { codebuddyAdapter } from './adapter.js';

const PLUGIN_NAME = 'ki-context';
const MARKET_NAME = 'ki';
const PLUGIN_ID = `${PLUGIN_NAME}@${MARKET_NAME}`;

/** CodeBuddy hooks.json 的事件键 / 参数 / 超时 / matcher 规格（SessionStart 必须 matcher '' 全收） */
export const CODEBUDDY_HOOK_SPECS: readonly HookEventSpec[] = [
  { key: 'SessionStart', timeout: 10, matcher: '' },
  { key: 'UserPromptSubmit', timeout: 8 },
  { key: 'PreCompact', timeout: 5 },
];

const SPEC_ARG: Record<string, string> = {
  SessionStart: 'session-start',
  UserPromptSubmit: 'user-prompt-submit',
  PreCompact: 'pre-compact',
};

function commandFor(scriptPath: string, eventArg: string, platform: NodeJS.Platform): string {
  const safe = assertShellSafePath(platform === 'win32' ? scriptPath.replace(/\\/g, '/') : scriptPath);
  return `ELECTRON_RUN_AS_NODE=1 "\${CODEBUDDY_NODE_BIN:-node}" "${safe}" ${eventArg}`;
}

export function buildCodebuddyHooksJson(canonicalScriptAbs: string, usePluginRootToken: boolean, platform: NodeJS.Platform = process.platform): Record<string, unknown> {
  const hooks: Record<string, unknown> = {};
  for (const spec of CODEBUDDY_HOOK_SPECS) {
    const eventArg = SPEC_ARG[spec.key]!;
    const command = usePluginRootToken && platform !== 'win32'
      ? `ELECTRON_RUN_AS_NODE=1 "\${CODEBUDDY_NODE_BIN:-node}" "\${CODEBUDDY_PLUGIN_ROOT}/hook.mjs" ${eventArg}`
      : commandFor(canonicalScriptAbs, eventArg, platform);
    const hookObj: Record<string, unknown> = { type: 'command', command, timeout: spec.timeout };
    const group: Record<string, unknown> = { hooks: [hookObj] };
    if (spec.matcher !== undefined) group.matcher = spec.matcher;
    hooks[spec.key] = [group];
  }
  return { hooks };
}

function readBaseVersion(): string {
  try {
    const pkg = JSON.parse(fs.readFileSync(new URL('../../../package.json', import.meta.url), 'utf8')) as { version?: string };
    return pkg.version && /^\d+\.\d+\.\d+$/.test(pkg.version) ? pkg.version : '1.0.0';
  } catch {
    return '1.0.0';
  }
}

export function buildCodebuddyMarketplaceFiles(runtimeApiAbs: string, canonicalScriptAbs: string, platform: NodeJS.Platform = process.platform): Map<string, string> {
  const hooksJson = JSON.stringify(buildCodebuddyHooksJson(canonicalScriptAbs, true, platform), null, 2) + '\n';
  const mjs = renderThinHookMjs(runtimeApiAbs, 'codebuddy');
  // 内容哈希进入版本号：模板或入口变化时版本目录随之变化，宿主缓存必定刷新（审查 Q2）
  const version = `${readBaseVersion()}+${crypto.createHash('sha256').update(hooksJson + mjs).digest('hex').slice(0, 8)}`;
  const description = 'Inject ki scope startup context via ki-client context';
  const marketplaceJson = JSON.stringify({
    name: MARKET_NAME,
    plugins: [{ name: PLUGIN_NAME, source: `./plugins/${PLUGIN_NAME}`, version, description }],
  }, null, 2) + '\n';
  const pluginJson = JSON.stringify({ name: PLUGIN_NAME, version, description }, null, 2) + '\n';
  return new Map<string, string>([
    ['.codebuddy-plugin/marketplace.json', marketplaceJson],
    [`plugins/${PLUGIN_NAME}/.codebuddy-plugin/plugin.json`, pluginJson],
    [`plugins/${PLUGIN_NAME}/hooks/hooks.json`, hooksJson],
    [`plugins/${PLUGIN_NAME}/hook.mjs`, mjs],
  ]);
}

function ownedCommandPredicate(canonicalScriptAbs: string): (command: string) => boolean {
  const target = canonicalScriptAbs.replace(/\\/g, '/');
  const escaped = target.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  // 完整路径 token 边界匹配（两侧为引号/空白/起止）：不误伤 hook.mjs.bak 等同前缀脚本
  const re = new RegExp(`(?:^|["'\\s])${escaped}(?=$|["'\\s])`);
  return (command: string) => re.test(command.replace(/\\/g, '/'));
}

export function mergeCodebuddySettingsHooks(existingText: string, scriptAbsPath: string, removeOnly = false): { text: string; changed: boolean } {
  const commands: Record<string, string> = {};
  if (!removeOnly) {
    for (const spec of CODEBUDDY_HOOK_SPECS) {
      commands[spec.key] = commandFor(scriptAbsPath, SPEC_ARG[spec.key]!, process.platform);
    }
  }
  return mergeAgentSettingsHooks(existingText, CODEBUDDY_HOOK_SPECS, commands, ownedCommandPredicate(scriptAbsPath));
}

function defaultSettingsPath(explicit?: string): string {
  return path.resolve(explicit?.trim() || process.env.KI_SETTINGS_PATH?.trim() || path.join(os.homedir(), '.codebuddy', 'settings.json'));
}

function swapDirectory(stagedDir: string, targetDir: string): void {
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

function manualHint(marketplaceDir: string): string {
  return `手动安装：codebuddy plugin marketplace add "${marketplaceDir}" -n ${MARKET_NAME} && codebuddy plugin install ${PLUGIN_ID} -s user`;
}

async function installCodebuddy(ctx: AgentHookContext, via: 'plugin' | 'settings'): Promise<AgentInstallResult> {
  const agentHome = ctx.agentHome;
  ensurePrivateDir(agentHome);
  const runCli = ctx.runCli ?? createSpawnCliRunner('codebuddy', 'CODEBUDDY_BIN');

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
  writeTextAtomic(canonicalHookPath, renderThinHookMjs(runtimeApiAbs, 'codebuddy'), 0o755);

  const installFile = path.join(agentHome, 'install.json');
  const maxBytes = 9000;
  const timeoutMs = 3000;

  if (via === 'settings') {
    const settingsPath = defaultSettingsPath(ctx.settingsPath);
    const existingText = fs.existsSync(settingsPath) ? fs.readFileSync(settingsPath, 'utf8') : '';
    if (existingText) {
      const backup = path.join(agentHome, `settings.backup-${Date.now()}.json`);
      writeTextAtomic(backup, existingText, 0o600);
      notes.push(`已备份原 settings.json 到 ${backup}`);
    }
    const commands: Record<string, string> = {};
    for (const spec of CODEBUDDY_HOOK_SPECS) {
      commands[spec.key] = commandFor(canonicalHookPath, SPEC_ARG[spec.key]!, platform);
    }
    const merged = mergeAgentSettingsHooks(existingText, CODEBUDDY_HOOK_SPECS, commands, ownedCommandPredicate(canonicalHookPath));
    writeTextAtomic(settingsPath, merged.text, 0o600);
    writeJsonAtomic(installFile, {
      remote: remote.name, maxBytes, timeoutMs, mode: 'settings', hookScript: canonicalHookPath, settingsPath, installedAt: new Date().toISOString(),
    });
    notes.push('已按 A1 回退模式幂等写入 settings.json（卸载时只摘除指向本 hook.mjs 的条目）');
    return { mode: 'settings', agent: 'codebuddy', remote: remote.name, notes, details: { installFile, settingsPath } };
  }

  const marketplaceDir = path.join(agentHome, 'marketplace');
  const stagedDir = path.join(agentHome, `marketplace.staged-${process.pid}`);
  fs.rmSync(stagedDir, { recursive: true, force: true });
  ensurePrivateDir(stagedDir);
  const files = buildCodebuddyMarketplaceFiles(runtimeApiAbs, canonicalHookPath, platform);
  for (const [rel, content] of files.entries()) {
    const target = path.join(stagedDir, rel);
    fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
    fs.writeFileSync(target, content, { encoding: 'utf8', mode: rel.endsWith('.mjs') ? 0o755 : 0o600 });
  }
  swapDirectory(stagedDir, marketplaceDir);

  const addRes = await runCli(['plugin', 'marketplace', 'add', marketplaceDir, '-n', MARKET_NAME]);
  if (addRes.code !== 0 && !looksLikeAlreadyExists(`${addRes.stdout}\n${addRes.stderr}`)) {
    throw new ClientError(
      'SERVER_ERROR',
      `codebuddy plugin marketplace add 失败（exit ${addRes.code}）：${(addRes.stderr || addRes.stdout).trim().slice(0, 300)}`,
      `${manualHint(marketplaceDir)}；若 PATH 无 codebuddy 可用 CODEBUDDY_BIN 指定路径`,
    );
  }

  const updateMarket = await runCli(['plugin', 'marketplace', 'update', MARKET_NAME]);
  if (updateMarket.code !== 0) notes.push(`提示：marketplace update 返回 ${updateMarket.code}（继续安装）`);

  const installRes = await runCli(['plugin', 'install', PLUGIN_ID, '-s', 'user']);
  if (installRes.code !== 0 && looksLikeAlreadyExists(`${installRes.stdout}\n${installRes.stderr}`)) {
    // 已安装过：显式触发 plugin update 刷新宿主缓存（审查 Q2）
    const updateRes = await runCli(['plugin', 'update', PLUGIN_ID]);
    if (updateRes.code !== 0) notes.push(`提示：已安装过，plugin update 返回 ${updateRes.code}（新版 hook 未变则忽略）`);
  } else if (installRes.code !== 0) {
    throw new ClientError(
      'SERVER_ERROR',
      `codebuddy plugin install 失败（exit ${installRes.code}）：${(installRes.stderr || installRes.stdout).trim().slice(0, 300)}`,
      manualHint(marketplaceDir),
    );
  }

  const enableRes = await runCli(['plugin', 'enable', PLUGIN_ID]);
  if (enableRes.code !== 0) notes.push(`提示：plugin enable 返回非 0（${enableRes.code}），如未启用请手动 codebuddy plugin enable ${PLUGIN_ID}`);

  writeJsonAtomic(installFile, {
    remote: remote.name, maxBytes, timeoutMs, mode: 'plugin', hookScript: canonicalHookPath, marketplaceDir, installedAt: new Date().toISOString(),
  });
  notes.push(`CodeBuddy 专属本地市场已注册：${marketplaceDir}`);
  notes.push('新建对话窗会话生效（已打开会话可执行 /reload-plugins）');
  return { mode: 'plugin', agent: 'codebuddy', remote: remote.name, notes, details: { installFile, marketplaceDir } };
}

function normalizeMarketPathKey(p: string): string {
  const normalized = path.resolve(p).replace(/\\/g, '/').replace(/\/+$/, '');
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

function marketItemSourcePaths(item: Record<string, unknown>): string[] {
  const out: string[] = [];
  if (typeof item.description === 'string') {
    const m = /Marketplace from\s+(.+?)\s*$/i.exec(item.description);
    if (m?.[1]) out.push(m[1]);
  }
  for (const key of ['path', 'source'] as const) {
    const v = item[key];
    if (typeof v === 'string' && v.trim()) out.push(v.trim());
  }
  return out;
}

function escapeRegExpText(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function nonJsonLineHasOwnMarket(line: string, marketplaceDir: string, marketName: string): boolean {
  // 市场名必须是独立 token（不能是 /tmp/ki-hook-* 之类路径的子串）
  const tokens = line.split(/[\s,;"'[\]()=:]+/).filter(Boolean);
  if (!tokens.includes(marketName)) return false;
  // 路径后面不允许紧贴目录名字符（排除 marketplace2 / marketplace.bak 等相邻目录）
  const normDir = marketplaceDir.replace(/\\/g, '/');
  const dirRe = new RegExp(`${escapeRegExpText(normDir)}(?![A-Za-z0-9_.-])`, process.platform === 'win32' ? 'i' : '');
  return dirRe.test(line.replace(/\\/g, '/'));
}

async function uninstallCodebuddy(ctx: AgentHookContext): Promise<AgentUninstallResult> {
  const agentHome = ctx.agentHome;
  const installFile = path.join(agentHome, 'install.json');
  const installRaw = readJsonFile<Record<string, unknown>>(installFile) ?? {};
  const hookScript = typeof installRaw.hookScript === 'string' && installRaw.hookScript
    ? installRaw.hookScript
    : path.join(agentHome, 'hook.mjs');

  const runCli = ctx.runCli ?? createSpawnCliRunner('codebuddy', 'CODEBUDDY_BIN');
  const notes: string[] = [];
  const details: Record<string, unknown> = {};

  const unRes = await runCli(['plugin', 'uninstall', PLUGIN_ID, '-s', 'user', '-y']);
  if (unRes.code === 0) {
    details.removedPlugin = true;
    notes.push(`已卸载插件 ${PLUGIN_ID}`);
  } else {
    details.removedPlugin = false;
    notes.push(`插件卸载命令返回 ${unRes.code}（可能本未安装）：${(unRes.stderr || unRes.stdout).trim().slice(0, 160)}`);
  }

  // hookScript 仅在本 agentHome 内才可信：越界路径既不删文件，也不拿去匹配清理 settings.json（审查 Q6）
  let safeHookScript: string | null = null;
  try {
    safeHookScript = assertPathInside(agentHome, hookScript);
  } catch {
    notes.push('install.json 记录的 hookScript 不在本 agent 目录内，已跳过 settings 匹配与该路径删除');
  }

  // settings.json 清理：逐文件独立 try/catch——非法 JSON 绝不强改，也不中断后续市场注销与文件清理
  if (safeHookScript) {
    const settingsCandidates = new Set<string>([
      defaultSettingsPath(),
      defaultSettingsPath(typeof installRaw.settingsPath === 'string' ? installRaw.settingsPath : ctx.settingsPath),
    ]);
    for (const sp of settingsCandidates) {
      try {
        if (!fs.existsSync(sp)) continue;
        const text = fs.readFileSync(sp, 'utf8');
        const parsed = JSON.parse(text) as unknown; // 非法 JSON 抛给外层 catch 记提示，绝不改写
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
        const cleaned = mergeCodebuddySettingsHooks(text, safeHookScript, true);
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

  // 官方 plugin uninstall 不会注销本地市场；仅注销市场来源路径精确等于本 marketplaceDir 的注册项
  const marketplaceDir = path.join(agentHome, 'marketplace');
  const targetMarketKey = normalizeMarketPathKey(marketplaceDir);
  const listRes = await runCli(['plugin', 'marketplace', 'list']);
  if (listRes.code === 0) {
    let oursRegistered = false;
    try {
      const parsed = JSON.parse(listRes.stdout) as unknown;
      if (Array.isArray(parsed)) {
        oursRegistered = parsed.some((item) => {
          if (!item || typeof item !== 'object' || (item as Record<string, unknown>).name !== MARKET_NAME) return false;
          return marketItemSourcePaths(item as Record<string, unknown>).some((p) => normalizeMarketPathKey(p) === targetMarketKey);
        });
      }
    } catch {
      // 非 JSON 输出：按行匹配完整 marketplaceDir（避免 A 行有名字、B 行有路径的跨行误配与相邻前缀误配）
      oursRegistered = listRes.stdout.split(/\r?\n/).some((line) => nonJsonLineHasOwnMarket(line, marketplaceDir, MARKET_NAME));
    }
    if (oursRegistered) {
      const rmRes = await runCli(['plugin', 'marketplace', 'remove', MARKET_NAME]);
      if (rmRes.code === 0) notes.push(`已注销本地市场 ${MARKET_NAME}`);
      else notes.push(`注销市场返回 ${rmRes.code}：${(rmRes.stderr || rmRes.stdout).trim().slice(0, 120)}`);
    }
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

export const codebuddyModule: AgentHookModule = {
  id: 'codebuddy',
  adapter: codebuddyAdapter,
  install: installCodebuddy,
  uninstall: uninstallCodebuddy,
  async statusExtra({ runCli }) {
    const cli = runCli ?? createSpawnCliRunner('codebuddy', 'CODEBUDDY_BIN');
    const res = await cli(['plugin', 'list']);
    return {
      pluginListedInCodebuddy: res.code === 0 && res.stdout.includes(PLUGIN_NAME),
    };
  },
};

export { mergeCodebuddySettingsHooks as mergeCodebuddySettingsForTest };
