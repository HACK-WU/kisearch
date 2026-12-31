/**
 * `ki-client hook ...` —— 通用 CLI 薄路由（按 <agent> 分发到各自独立模块）。
 *
 * - 各 agent 的模板/安装方式在 `src/hook/<agent>/`，本文件不写任何宿主专属事件名或配置键；
 * - `cli.ts` 不提前 `resolveRemote`，由子命令按需解析；
 * - `run` 调试入口恒 exit 0、stdout 单一 JSON。
 */

import path from 'node:path';
import process from 'node:process';

import type { ParsedArgs } from '../args.js';
import { readConfig } from '../config.js';
import { ClientError } from '../errors.js';
import { resolveRemote } from '../remote.js';
import { fetchContextPackage } from './context.js';
import { getAgentModule, listSupportedAgents } from '../hook/registry.js';
import { resolveAgentHome } from '../hook/core/paths.js';
import { buildContextWithMeta } from '../hook/core/format.js';
import { listRecentHookRuns } from '../hook/core/state.js';
import { readInstallConfig } from '../hook/core/runtime.js';
import type { AgentHookContext } from '../hook/core/types.js';
import { runHookForAgent } from '../hook/runtime-api.js';

export async function runHook(args: ParsedArgs, configPath: string): Promise<number> {
  const [sub, agentArg, ...rest] = args.positionals;

  if (sub === 'run') {
    try {
      const hint = rest[0] ?? '';
      if (!hint) {
        process.stdout.write('{}\n');
        return 0;
      }
      const raw = await readAllStdin();
      const out = await runHookForAgent(agentArg, hint, raw, { configPath });
      process.stdout.write(`${out}\n`);
      return 0;
    } catch {
      try { process.stdout.write('{}\n'); } catch { /* ignore */ }
      return 0;
    }
  }

  if (sub !== 'install' && sub !== 'install-settings' && sub !== 'uninstall' && sub !== 'status' && sub !== 'doctor') {
    throw new ClientError(
      'USAGE',
      sub ? `不认识的 hook 子命令：${sub}` : '缺 hook 子命令',
      `用法：ki-client hook <install|install-settings|uninstall|status|doctor|run> <agent>；支持：${listSupportedAgents().join(', ')}`,
    );
  }

  const mod = getAgentModule(agentArg);
  const agentHome = resolveAgentHome(mod.id);

  if (sub === 'install' || sub === 'install-settings') {
    const ctx: AgentHookContext = {
      agentHome,
      configPath,
      ...(args.string('remote') ? { remoteName: args.string('remote') } : {}),
      force: args.bool('force'),
    };
    const res = await mod.install(ctx, sub === 'install-settings' ? 'settings' : 'plugin');
    if (args.bool('json')) {
      console.log(JSON.stringify(res, null, 2));
    } else {
      console.log(`${res.mode === 'settings' ? (mod.id === 'kimi' ? '已通过 Kimi config.toml 托管块安装 Hook' : '已通过 settings 级 Hook 安装（settings.json）') : '已安装 Hook 插件'}（agent=${res.agent}，源=${res.remote}）`);
      for (const line of res.notes) console.log(`  - ${line}`);
      console.log('\n下一步（把项目目录绑定到库，只需一次）：');
      console.log(`  ki-client context --cwd <项目目录> --set-scope <库> --remote ${res.remote}`);
      console.log('自检当前目录会注入什么：');
      console.log(`  ki-client hook doctor ${mod.id}`);
    }
    return 0;
  }

  if (sub === 'uninstall') {
    const res = await mod.uninstall({ agentHome, configPath });
    if (args.bool('json')) {
      console.log(JSON.stringify({ agent: mod.id, ...res }, null, 2));
    } else {
      console.log(`已执行卸载（agent=${mod.id}）`);
      for (const line of res.notes) console.log(`  - ${line}`);
      console.log('提示：~/.ki-client/config.yaml、服务端目录映射与历史日志均保持不变。');
    }
    return 0;
  }

  const cfg = readInstallConfig(agentHome);
  const extra = await mod.statusExtra({ agentHome, configPath });

  if (sub === 'status') {
    const summary = {
      agent: mod.id,
      mode: cfg.mode ?? (Object.keys(cfg).length ? 'plugin' : '(未安装)'),
      remote: cfg.remote ?? '(未记录)',
      maxBytes: cfg.maxBytes ?? 9000,
      timeoutMs: cfg.timeoutMs ?? 3000,
      ...extra,
      recentRuns: listRecentHookRuns(path.join(agentHome, 'state')),
    };
    if (args.bool('json')) console.log(JSON.stringify(summary, null, 2));
    else {
      console.log(`agent:        ${summary.agent}`);
      console.log(`安装模式:     ${summary.mode}`);
      console.log(`使用源:       ${summary.remote}`);
      console.log(`预算 / 超时:  ${summary.maxBytes} 字节 / ${summary.timeoutMs} ms`);
      for (const [k, v] of Object.entries(extra)) console.log(`${k}: ${String(v)}`);
      console.log('最近执行记录:');
      if (summary.recentRuns.length === 0) console.log('  (暂无)');
      for (const r of summary.recentRuns) {
        console.log(`  ${r.at}  [${r.stage}] ${r.outcome}${r.scope ? ` scope=${r.scope}` : ''}${r.bytes ? ` ${r.bytes}B` : ''}${r.errorCode ? ` (${r.errorCode})` : ''}`);
      }
    }
    return 0;
  }

  // doctor：先检查安装时路径，不能用当前配置的预览冒充已安装脚本的结果。
  if (extra.doctorBlocked) {
    if (args.bool('json')) console.log(JSON.stringify({ agent: mod.id, ...extra }, null, 2));
    else console.error(extra.doctorBlocked);
    return 1;
  }
  const cwdArg = args.string('cwd')?.trim() ?? '';
  const resolvedDir = mod.adapter.resolveWorkspaceDir(cwdArg ? { cwd: cwdArg } : {});
  const remote = resolveRemote(readConfig(configPath), args.string('remote') || cfg.remote);
  const fetched = await fetchContextPackage(remote, { cwd: resolvedDir }, { timeoutMs: cfg.timeoutMs ?? 3000, precheck: false });

  if (fetched.kind === 'unmatched') {
    const report = { matched: false, resolvedDir, remote: remote.name, ...extra };
    if (args.bool('json')) console.log(JSON.stringify(report, null, 2));
    else {
      console.log(`目录归一结果: ${resolvedDir}`);
      console.log(`使用源:       ${remote.name}（HTTP 连接与 Token 鉴权正常）`);
      console.log('映射匹配:     未命中 targetDirs.byScope（不会回落 default，Hook 将静默跳过）');
      for (const [k, v] of Object.entries(extra)) console.log(`${k}: ${String(v)}`);
      console.log(`绑定命令（确认后执行，需可写 Token）: ki-client context --cwd "${resolvedDir}" --set-scope <库名> --remote ${remote.name}`);
    }
    return 0;
  }

  const { text: budgeted, trimmed } = buildContextWithMeta({ scope: fetched.scope, block: fetched.block, sections: fetched.sections, maxBytes: cfg.maxBytes ?? 9000 });
  const originalBytes = Buffer.byteLength(fetched.block, 'utf8');
  const finalBytes = Buffer.byteLength(budgeted, 'utf8');
  const report = {
    matched: true,
    scope: fetched.scope,
    resolvedDir,
    remote: remote.name,
    ...extra,
    originalBlockBytes: originalBytes,
    injectedBytes: finalBytes,
    truncated: trimmed,
    preview: budgeted,
  };
  if (args.bool('json')) console.log(JSON.stringify(report, null, 2));
  else {
    console.log(`目录归一结果:   ${resolvedDir}`);
    console.log(`命中 scope:     ${fetched.scope}`);
    console.log(`使用源:         ${remote.name}`);
    for (const [k, v] of Object.entries(extra)) console.log(`${k}: ${String(v)}`);
    console.log(`原始 / 注入字节: ${originalBytes} / ${finalBytes}${report.truncated ? '（已按优先级裁剪）' : ''}`);
    console.log('--- 注入预览 ---');
    console.log(budgeted || '(上下文内容为空，不会注入)');
  }
  return 0;
}

async function readAllStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString('utf-8');
}
