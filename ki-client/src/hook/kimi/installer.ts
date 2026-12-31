import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fetchContextPackage } from '../../commands/context.js';
import { readConfig, resolveConfigPath } from '../../config.js';
import { ClientError } from '../../errors.js';
import { resolveRemote } from '../../remote.js';
import { DEFAULT_HOOK_MAX_BYTES } from '../core/format.js';
import {
  assertShellSafePath, defaultRuntimeApiPath, renderThinHookMjs,
} from '../core/install-utils.js';
import { ensurePrivateDir, readJsonFile, writeJsonAtomic } from '../core/paths.js';
import type { AgentHookContext, AgentHookModule, AgentStatusExtra } from '../core/types.js';
import { createSessionMemoryRunner } from '../core/session-memory.js';
import { kimiAdapter } from './adapter.js';
import {
  KIMI_HOOKS_BEGIN, KIMI_HOOKS_END,
  assertTomlLooksSane, atomicWriteKimiConfig, removeManagedHooks, renderHooksBlock, upsertManagedHooks,
  type KimiHookRule,
} from './toml-hooks.js';

const SESSION_EVENT_ARGS = [
  { event: 'SessionStart', hint: 'start', timeout: 15 },
  { event: 'UserPromptSubmit', hint: 'prompt', timeout: 15 },
  { event: 'PreCompact', hint: 'pre-compact', timeout: 10 },
  { event: 'TurnStarted', hint: 'turn-start', timeout: 5 },
  { event: 'Stop', hint: 'stop', timeout: 8 },
  { event: 'SessionEnd', hint: 'end', timeout: 3 },
  { event: 'Interrupt', hint: 'interrupt', timeout: 3 },
] as const;

export function kimiConfigRoot(): string {
  return path.resolve(process.env.KIMI_CODE_HOME?.trim() || path.join(os.homedir(), '.kimi-code'));
}

export function kimiConfigTomlPath(): string {
  return path.join(kimiConfigRoot(), 'config.toml');
}

function buildRules(hookMjsPath: string, nodeBin = process.execPath): KimiHookRule[] {
  const node = assertShellSafePath(nodeBin);
  const script = assertShellSafePath(hookMjsPath);
  return SESSION_EVENT_ARGS.map((s) => ({
    event: s.event,
    command: `"${node}" "${script}" ${s.hint}`,
    timeout: s.timeout,
  }));
}

interface InstallRecord {
  mode?: string;
  remote?: string;
  maxBytes?: number;
  timeoutMs?: number;
  configRoot?: string;
  configPath?: string;
  hookHome?: string;
  tomlPath?: string;
  managedHash?: string;
}

function readInstallRecord(agentHome: string): InstallRecord | undefined {
  return readJsonFile<InstallRecord>(path.join(agentHome, 'install.json'));
}

function writeInstallRecord(agentHome: string, record: InstallRecord): void {
  writeJsonAtomic(path.join(agentHome, 'install.json'), record);
}

function compareConfigRoot(agentHome: string): Pick<AgentStatusExtra, 'doctorBlocked'> & { configRoot?: string } {
  const root = kimiConfigRoot();
  const saved = readInstallRecord(agentHome);
  if (!saved?.configRoot) return { configRoot: root };
  if (path.resolve(saved.configRoot) !== root) {
    return {
      configRoot: root,
      doctorBlocked: `KIMI_CODE_HOME 不一致（安装时 ${saved.configRoot}，当前 ${root}）。请先恢复原 KIMI_CODE_HOME 执行 uninstall 再重新安装`,
    };
  }
  return { configRoot: root };
}

export const kimiModule: AgentHookModule = {
  id: 'kimi',
  adapter: kimiAdapter,
  runHook: createSessionMemoryRunner(kimiAdapter, kimiAdapter.session!),
  async install(ctx: AgentHookContext, via) {
    if (via !== 'plugin') {
      throw new ClientError('USAGE', 'Kimi Code 使用 config.toml 托管配置安装，不支持 install-settings',
        '请使用 ki-client hook install kimi --remote <源>');
    }
    const configPath = path.resolve(resolveConfigPath(ctx.configPath));
    const remote = resolveRemote(readConfig(configPath), ctx.remoteName);
    if (!ctx.force) {
      await fetchContextPackage(remote, { cwd: process.cwd() }, { timeoutMs: 5000, precheck: false });
    }
    ensurePrivateDir(ctx.agentHome);
    const scriptPath = path.join(ctx.agentHome, 'hook.mjs');
    const script = renderThinHookMjs(ctx.runtimeAbsPath ?? defaultRuntimeApiPath(), 'kimi', {
      configPath, homeDir: path.dirname(ctx.agentHome),
    });
    fs.writeFileSync(scriptPath, script, { mode: 0o755 });

    const tomlPath = kimiConfigTomlPath();
    const priorToml = fs.existsSync(tomlPath) ? fs.readFileSync(tomlPath, 'utf8') : '';
    assertTomlLooksSane(priorToml, tomlPath);
    const rules = buildRules(scriptPath);
    const block = renderHooksBlock(rules);
    const nextToml = upsertManagedHooks(priorToml, block);
    assertTomlLooksSane(nextToml, tomlPath);
    atomicWriteKimiConfig(tomlPath, nextToml, ctx.agentHome);

    const root = kimiConfigRoot();
    writeInstallRecord(ctx.agentHome, {
      mode: 'settings',
      remote: remote.name, maxBytes: DEFAULT_HOOK_MAX_BYTES, timeoutMs: 3000,
      configRoot: root,
      configPath,
      hookHome: path.dirname(ctx.agentHome),
      tomlPath,
      managedHash: block,
    });
    return {
      agent: 'kimi', mode: 'settings', remote: remote.name,
      notes: [
        `已写入 ${tomlPath} 的托管标记块（KIMI_CODE_HOME=${root}）`,
        '文件监听开启时当前会话自动生效；若关闭了文件监听（KIMI_CODE_WATCH=false），请执行 /reload 或新开会话',
      ],
    };
  },
  async uninstall(ctx) {
    const tomlPath = kimiConfigTomlPath();
    if (fs.existsSync(tomlPath)) {
      const current = fs.readFileSync(tomlPath, 'utf8');
      const cleaned = removeManagedHooks(current);
      if (cleaned !== current) atomicWriteKimiConfig(tomlPath, cleaned, ctx.agentHome);
    }
    fs.rmSync(path.join(ctx.agentHome, 'hook.mjs'), { force: true });
    fs.rmSync(path.join(ctx.agentHome, 'install.json'), { force: true });
    return { notes: [`已从 ${tomlPath} 移除托管标记块并清理 hook.mjs`] };
  },
  async statusExtra({ agentHome }): Promise<AgentStatusExtra> {
    const rootCmp = compareConfigRoot(agentHome);
    const tomlPath = kimiConfigTomlPath();
    const saved = readInstallRecord(agentHome);
    let managedBlockPresent = false;
    if (fs.existsSync(tomlPath)) {
      const text = fs.readFileSync(tomlPath, 'utf8');
      managedBlockPresent = text.includes(KIMI_HOOKS_BEGIN) && text.includes(KIMI_HOOKS_END);
    }
    const scriptPresent = fs.existsSync(path.join(agentHome, 'hook.mjs'));
    const extra: AgentStatusExtra = {
      ...rootCmp,
      kimiCodeHome: rootCmp.configRoot,
      configToml: tomlPath,
      managedBlockPresent,
      hookScriptPresent: scriptPresent,
      capabilities: {
        contextInjection: managedBlockPresent ? 'supported' : 'not-installed',
        sessionMemory: 'supported（需服务端 sessionHosts 声明包含 kimi）',
        preToolDelivery: 'unsupported（Kimi PreToolUse 不支持 additionalContext）',
        stopContinue: 'not-enabled（未验证续跑防循环）',
      },
    };
    if (!rootCmp.doctorBlocked && saved && (!managedBlockPresent || !scriptPresent)) {
      extra.diagnostic = '托管标记块或 hook.mjs 缺失（可能被手动修改或未安装完整），请重跑 ki-client hook install kimi --remote <源>';
    }
    return extra;
  },
};
