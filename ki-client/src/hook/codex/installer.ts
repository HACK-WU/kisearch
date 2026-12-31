import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fetchContextPackage } from '../../commands/context.js';
import { readConfig, resolveConfigPath } from '../../config.js';
import { ClientError } from '../../errors.js';
import { resolveRemote } from '../../remote.js';
import { DEFAULT_HOOK_MAX_BYTES } from '../core/format.js';
import {
  assertShellSafePath, createSpawnCliRunner, defaultRuntimeApiPath,
  normalizeMarketPathKey, renderThinHookMjs, swapDirectory,
} from '../core/install-utils.js';
import { ensurePrivateDir, readJsonFile, writeJsonAtomic, writeTextAtomic } from '../core/paths.js';
import type { AgentHookContext, AgentHookModule, AgentStatusExtra, CliRunner } from '../core/types.js';
import { sessionEvents, runCodexHook } from './session.js';
import { codexAdapter } from './adapter.js';

const MARKET = 'ki-client';
const NAME = 'ki-context';
const ID = `${NAME}@${MARKET}`;
const REVIEW = '信任状态未知，请在 CLI 的 /hooks 或 Desktop 设置 → Hooks 审阅，开启新会话后用 status 查看执行记录';
function installStopContinueStatus(_state: { installed: boolean; enabled: boolean }): string {
  return process.env.KI_HOOK_STOP_CONTINUE === '0' ? 'disabled（KI_HOOK_STOP_CONTINUE=0）' : 'supported（默认开启，可设 KI_HOOK_STOP_CONTINUE=0 关闭）';
}
const cli = createSpawnCliRunner('codex', 'CODEX_BIN');

async function run(call: CliRunner, ...args: string[]) {
  const result = await call(['plugin', ...args]);
  if (result.code !== 0) {
    throw new ClientError('CONFIG_INVALID',
      `codex plugin ${args.join(' ')} 失败（${result.code}）：${result.stderr || result.stdout}`,
      '检查 CODEX_HOME 及 codex plugin --help，安装支持本地市场的 Codex CLI 或通过 CODEX_BIN 指定路径后重试');
  }
  return result.stdout;
}

async function list(call: CliRunner, key: 'marketplaces' | 'installed') {
  const args = key === 'marketplaces' ? ['marketplace', 'list'] : ['list', '--marketplace', MARKET];
  const output = await run(call, ...args, '--json');
  try {
    const rows = JSON.parse(output)?.[key];
    if (Array.isArray(rows) && rows.every(r => r && typeof r === 'object')) {
      return rows as Record<string, unknown>[];
    }
  } catch { /* 不把未知格式当作未安装 */ }
  throw new ClientError('CONFIG_INVALID', `Codex 未返回有效的 ${key} 列表`, '请检查 Codex CLI 版本及 --json 输出');
}

function configRoot() {
  return path.resolve(process.env.CODEX_HOME?.trim() || path.join(os.homedir(), '.codex'));
}

async function inspect(call: CliRunner, agentHome: string) {
  const root = configRoot();
  const file = path.join(agentHome, 'install.json');
  const previous = readJsonFile<{ configRoot?: string }>(file);
  if (fs.existsSync(file) && previous?.configRoot !== root) {
    throw new ClientError('CONFIG_INVALID', '安装记录与当前 CODEX_HOME 不一致', '请使用原 CODEX_HOME 卸载，或为另一环境指定独立 KI_HOOK_HOME');
  }
  const dir = path.join(agentHome, 'marketplace');
  // 即使宿主登记已被手工删除，也不能把未知目录当作可覆盖、可递归删除的市场。
  if (fs.existsSync(dir)) {
    const manifest = readJsonFile<{ name: string; plugins: { name: string }[] }>(
      path.join(dir, '.agents/plugins/marketplace.json'),
    );
    if (fs.lstatSync(dir).isSymbolicLink() || manifest?.name !== MARKET
      || !Array.isArray(manifest.plugins) || manifest.plugins.length !== 1 || manifest.plugins[0]?.name !== NAME) {
      throw new ClientError('CONFIG_INVALID', `无法确认本地市场归属：${dir}`, '请先备份并检查该目录，或使用独立 KI_HOOK_HOME');
    }
  }
  const entries = (await list(call, 'marketplaces')).filter(row => row.name === MARKET);
  const market = entries[0];
  if (market && (entries.length !== 1 || typeof market.root !== 'string'
    || normalizeMarketPathKey(market.root) !== normalizeMarketPathKey(dir))) {
    throw new ClientError('CONFIG_INVALID', `Codex 存在非本工具管理的同名市场 ${MARKET}`, '请检查 codex plugin marketplace list --json 和 KI_HOOK_HOME，迁移前需用原目录卸载');
  }
  const plugins = await list(call, 'installed');
  if (plugins.some(row => row.pluginId !== ID)) {
    throw new ClientError('CONFIG_INVALID', '专属市场含有其他插件', '请检查 codex plugin list --marketplace ki-client --json');
  }
  const installed = plugins[0];
  if (installed && !market) {
    throw new ClientError('CONFIG_INVALID', `无法确认 ${ID} 来源`, '请先检查 Codex 的市场配置和插件列表');
  }
  return { dir, file, root, registered: !!market, installed: !!installed, enabled: installed?.enabled === true };
}

function buildMarket(ctx: AgentHookContext, dir: string, configPath: string) {
  const node = assertShellSafePath(process.execPath);
  ensurePrivateDir(ctx.agentHome);
  const stage = fs.mkdtempSync(path.join(ctx.agentHome, 'market-'));
  try {
    const plugin = path.join(stage, 'plugins', NAME);
    writeJsonAtomic(path.join(stage, '.agents/plugins/marketplace.json'), {
      name: MARKET, plugins: [{
        name: NAME, source: { source: 'local', path: `./plugins/${NAME}` },
        policy: { installation: 'AVAILABLE', authentication: 'ON_INSTALL' },
      }],
    });
    writeJsonAtomic(path.join(plugin, '.codex-plugin/plugin.json'), {
      name: NAME, version: '1.2.0', description: '按当前项目目录注入 KI 启动上下文',
    });
    // Desktop 不一定继承终端的 PATH、KI_CLIENT_CONFIG 和 KI_HOOK_HOME。插件只保存路径，不复制凭据。
    const script = renderThinHookMjs(ctx.runtimeAbsPath ?? defaultRuntimeApiPath(), codexAdapter.id, {
      configPath, homeDir: path.dirname(ctx.agentHome),
    });
    writeTextAtomic(path.join(plugin, 'hook.mjs'), script, 0o755);
    const hooks = Object.fromEntries(Object.entries(sessionEvents).map(([hint, name]) => [
      name, [{ hooks: [{
        type: 'command', command: `"${node}" "\${PLUGIN_ROOT}/hook.mjs" ${hint}`,
        timeout: name === 'SessionEnd' || name === 'Interrupt' ? 2 : name === 'PreToolUse' ? 5 : 10,
        // 仅向允许注入的事件声明上限（PreToolUse 只返回 additionalContext，不拦截/改写工具调用）。
        ...(hint === 'start' || hint === 'prompt' || hint === 'pre-tool' ? { additionalContextLimit: DEFAULT_HOOK_MAX_BYTES } : {}),
      }] }],
    ]));
    writeJsonAtomic(path.join(plugin, 'hooks/hooks.json'), { hooks });
    swapDirectory(stage, dir);
  } finally {
    fs.rmSync(stage, { recursive: true, force: true });
  }
}

interface InstallPaths {
  configPath: string;
  homeDir: string;
}

function comparePaths(agentHome: string, configPath?: string): AgentStatusExtra {
  const file = path.join(agentHome, 'install.json');
  if (!fs.existsSync(file)) return {};
  const saved = readJsonFile<InstallPaths>(file);
  const currentConfig = resolveConfigPath(configPath);
  const currentHome = path.dirname(agentHome);
  if (typeof saved?.configPath !== 'string' || !path.isAbsolute(saved.configPath)
    || typeof saved.homeDir !== 'string' || !path.isAbsolute(saved.homeDir)) {
    return { doctorBlocked: '缺少安装时路径记录，请确认配置后重跑 ki-client hook install codex --remote <源>' };
  }
  const paths = { installedConfig: saved.configPath, currentConfig, installedHookHome: saved.homeDir, currentHookHome: currentHome };
  if (saved.homeDir !== currentHome) {
    return { ...paths, doctorBlocked: `KI_HOOK_HOME 不一致（安装时 ${saved.homeDir}，当前 ${currentHome}）。请恢复原目录卸载后再安装` };
  }
  if (saved.configPath !== currentConfig) {
    return { ...paths, doctorBlocked: `Codex Hook 仍使用 ${saved.configPath}，当前配置为 ${currentConfig}。请用 --config 指定原配置，或重跑 ki-client hook install codex --remote <源>` };
  }
  return paths;
}

export const codexModule: AgentHookModule = {
  id: 'codex',
  adapter: codexAdapter,
  runHook: runCodexHook,
  async install(ctx, via) {
    if (via !== 'plugin') {
      throw new ClientError('USAGE', 'Codex 不支持 install-settings', '请使用 ki-client hook install codex');
    }
    const configPath = path.resolve(resolveConfigPath(ctx.configPath));
    const remote = resolveRemote(readConfig(configPath), ctx.remoteName);
    if (!ctx.force) {
      await fetchContextPackage(remote, { cwd: process.cwd() }, { timeoutMs: 5000, precheck: false });
    }
    assertShellSafePath(configRoot());
    const call = ctx.runCli ?? cli;
    const before = await inspect(call, ctx.agentHome);
    const previousInstall = readJsonFile<{ stopContinue?: boolean }>(before.file);
    buildMarket(ctx, before.dir, configPath);
    if (!before.registered) await run(call, 'marketplace', 'add', before.dir);
    try {
      await run(call, 'add', ID);
    } catch (err) {
      // CLI 可能已完成安装才报错。只撤销本轮新建且确认仍为空的市场。
      if (!before.registered) {
        try {
          const current = await inspect(call, ctx.agentHome);
          if (current.registered && !current.installed) await run(call, 'marketplace', 'remove', MARKET);
        } catch (cleanupError) {
          throw new ClientError('CONFIG_INVALID', `${err}；市场清理失败：${cleanupError}`, '检查 codex plugin marketplace list --json 后重新安装');
        }
      }
      throw err;
    }
    writeJsonAtomic(before.file, {
      mode: 'plugin', remote: remote.name, configRoot: before.root,
      configPath, homeDir: path.dirname(ctx.agentHome),
      maxBytes: DEFAULT_HOOK_MAX_BYTES, timeoutMs: 3000,
      // 重装/升级保留用户手工设置的开关（如 stopContinue:false）
      ...(typeof previousInstall?.stopContinue === 'boolean' ? { stopContinue: previousInstall.stopContinue } : {}),
    });
    return {
      agent: 'codex', mode: 'plugin', remote: remote.name,
      notes: [ctx.force ? '已跳过远端预检' : '远端预检通过', `CODEX_HOME: ${before.root}`, REVIEW],
    };
  },
  async uninstall({ agentHome, runCli = cli }) {
    const state = await inspect(runCli, agentHome);
    if (state.installed) await run(runCli, 'remove', ID);
    if (state.registered) await run(runCli, 'marketplace', 'remove', MARKET);
    fs.rmSync(state.dir, { recursive: true, force: true });
    fs.rmSync(state.file, { force: true });
    return { notes: [`已清理 ${ID} 和专属市场`] };
  },
  async statusExtra({ agentHome, configPath, runCli = cli }) {
    const paths = comparePaths(agentHome, configPath);
    try {
      const state = await inspect(runCli, agentHome);
      return {
        ...paths,
        ...(state.installed && !fs.existsSync(state.file)
          ? { doctorBlocked: '已安装插件但找不到安装记录，请检查 KI_HOOK_HOME 或重新安装' } : {}),
        configRoot: state.root, pluginListedInCodex: state.installed,
        pluginEnabled: state.enabled, hookReview: state.enabled ? REVIEW : '请先安装并启用插件',
        capabilities: {
          contextInjection: 'supported',
          sessionMemory: 'supported（需服务端授权与 sessionHosts 声明）',
          preToolDelivery: 'supported（协商到 sessionDelivery=2 时启用）',
          stopContinue: installStopContinueStatus(state),
        },
      };
    } catch (err) {
      const hint = (err as ClientError).hint;
      return {
        ...paths, configRoot: configRoot(), pluginListedInCodex: null, diagnostic: String(err), hint,
        doctorBlocked: paths.doctorBlocked ?? `无法核对 Codex 安装状态：${String(err)}。${hint ?? ''}`,
      };
    }
  },
};
