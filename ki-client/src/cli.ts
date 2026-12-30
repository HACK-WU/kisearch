#!/usr/bin/env node
/**
 * ki-client 入口。
 *
 * 只做三件事：解析全局参数 → 选命令 → 统一错误出口（`code + message + hint`）。
 * 业务逻辑一律在 `commands/` 下，本文件不碰 HTTP、不碰配置细节。
 */

import fs from 'node:fs';

import { parseArgs } from './args.js';
import { readConfig, resolveConfigPath } from './config.js';
import { resolveRemote } from './remote.js';
import { ClientError, formatError } from './errors.js';
import { runPing } from './commands/ping.js';
import { runRemote } from './commands/remote.js';
import { runAsset } from './commands/asset.js';
import { runDoc } from './commands/doc.js';
import { runEvents } from './commands/events.js';
import { runCommit } from './commands/commit.js';
import { runUpload } from './commands/upload.js';
import { runAtlas } from './commands/atlas.js';
import { runContext } from './commands/context.js';
import { listSupportedAgents } from './hook/registry.js';
import { runHook } from './commands/hook.js';
import { getJson } from './http.js';

const HELP = `ki-client —— ki 的远端取件客户端（多源，类比 git remote）

用法：
  ki-client <命令> [参数] [--remote <源名>] [--json]

命令：
  remote add <名字> <地址> [--token <t> | --token-stdin]
                           新增/更新一个源（同名换地址会清空旧 token）
  remote list              列出所有源
  remote show <名字>       看单个源的详情
  remote remove <名字>     删除一个源
  ping [--scope <库>]      连通性 / 鉴权 / 契约版本 / 取件能力自检
                           只授权了部分库时必须带 --scope：不带则按 default 库判权 → 403
  asset get --scope <库> --group <组> --refs <ref[,ref]> --out <目录>
                           把附件（图片）落到本地，输出绝对路径 + sha256
  doc get --scope <库> --group <组> --relation <文档> --out <目录>
                           把正文还原成 .md 并取回文中附件（--no-assets 只取正文）
  upload --scope <库> [--group <组>] <文件...>
  upload-dir --scope <库> [--group <组>] <目录> [--prune]
                           上传 markdown 与图片（任意目录，后缀白名单），保留目录结构
                           （--wait 等导入完成；缺图默认按失败返回，
                           确认不需要时加 --allow-missing-assets）
                           --prune 上传完成后算「库中存在、本次目录已没有」的候选并打印；
                           **本通道只读**：删除请到 Web「同步清理」勾选，
                           或在服务端主机执行 ki import --prune --yes
                           --visibility stage|searchable|hidden（searchable / hidden 须带 --event）：
                             可检索性；stage = 跟随事件阶段（可单独传），searchable = 可检索、
                             删事件后保留，hidden = 不可检索、删事件时进回收站；
                             不传 = 保留原值（覆盖已有事件文档时旧的指定原样留着）
  atlas upload --scope <库> --file <zip> [--title <标题>] [--force]
                           把打包好的图集装进远端库（同包重传默认跳过，--force 强制）
  atlas status --scope <库>
                           核对已部署图集的基线 / 体积 / 包指纹
  atlas get --scope <库> [--out <目录>] [--force]
                           把知识地图 md+图片拉到 <项目根>/.ki-atlas/<库>/
                           （mdDigest 一致则跳过；--force 强制重下）
  context --scope <库> | --cwd <路径> [--raw]
                           取该库的启动注入上下文（默认输出 JSON；--raw 只输出注入文本）
                           --scope 显式优先；--cwd 缺省 = 当前目录（服务端按映射精确反查）
                           --cwd <路径> --set-scope <库>   把路径写入映射（需可写 Token）
                           --create-scope <新库>           显式新建 scope（需可写 Token）
  hook install <agent> [--remote <源>] [--force]
                           安装会话启动上下文 Hook（<agent> 必填：${listSupportedAgents().join(' | ')}）
                           优先走本地插件市场 + 宿主 CLI 安装，不改用户 settings.json
                           codex 用 Codex CLI 安装，CLI 和 Desktop 共用同一 CODEX_HOME，安装后需审阅 Hook
                           codex 不支持 install-settings；切换配置文件请重装，迁移 KI_HOOK_HOME 前先用原目录卸载
                           qoder 用 qodercli（~/.qoder），qoder-cn 用 qoderclicn 或 qodercli --config-dir（~/.qoder-cn）
  hook install-settings <agent> [--remote <源>] [--force]
                           settings 级 Hook 安装：幂等合并写入对应宿主 settings.json（Qoder IDE 通道 / Qoder 回退）
  hook uninstall <agent>   卸载插件（或摘除 settings.json 中本工具的 hook 条目），保留凭据与目录映射
  hook status <agent> [--json]
                           查看安装模式、所用源、预算参数与最近执行结果
  hook doctor <agent> [--cwd <路径>] [--json]
                           用真实目录取一遍上下文：显示归一目录、命中库、裁剪前后字节与预览
  status --task <id>       查看一次导入进度
  events --scope <库> --event <#N|evt_…>
                           查单个事件：存在 / 是否收口 / 阶段可见性 / 终态动作（收口不搬文档）
                           upload --lifecycle event 之前先查它，别等整包传完被拒
  events --scope <库> [--status open|closed|all] [--q <关键词>] [--limit 1~50]
                           列事件（默认只列未收口），用于「该挂哪个」
  commit add --scope <库> --event <#N|evt_…> [--repo <目录>]
             [--range <from..to> | --since <时间>] [--description <说明>]
                           从本地 git 仓库读取提交信息并上报到事件（默认只报 HEAD；
                           需补报时显式给 --range / --since；--description 仅单条覆盖；
                           SSH origin 自动归一为 HTTPS；同事件同 hash 幂等）
                           需要可写 Token，且服务端支持 POST /open/v1/events/commit

全局参数：
  --remote <名字>          指定用哪个源（配置多个源时必须给）
  --config <路径>          指定配置文件（默认 ~/.ki-client/config.yaml）
  --json                   机器可读输出
  -h / --help              查看帮助（-v / --version 看版本号；无参数时也打印帮助）

环境变量：
  CODEX_BIN                Codex CLI 路径（默认 codex）
  CODEX_HOME               Codex 配置目录（默认 ~/.codex）
  KI_HOOK_HOME             Hook 数据目录（默认 ~/.ki-client/hook）
  KI_HOOK_STOP_CONTINUE    设为 0 关闭会话记忆 Stop 受控续跑（仍保留回复采集）
  KI_CLIENT_CONFIG         配置文件路径（低于 --config）
  KI_REMOTE                默认源名（低于 --remote）
  KI_TOKEN_<源名>          该源的 token（覆盖配置里的 token；源名转大写，非字母数字转下划线）
  KI_URL / KI_TOKEN        没有任何配置源时的隐式源（兼容 CI 一次性调用）

示例：
  ki-client remote add prod http://127.0.0.1:7423 --token-stdin
  ki-client remote add test http://10.0.0.7:233 --token-stdin
  ki-client ping --remote prod --scope kb
  ki-client asset get --remote prod --scope img-demo --group demo \\
      --refs shots/composer.png --out ./tmp

退出码：0 成功 / 1 失败（错误码与出路见输出）
`;

function readVersion(): string {
  try {
    const pkg = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf-8')) as { version?: string };
    return pkg.version ?? '0.0.0';
  } catch {
    return '0.0.0';
  }
}

async function main(argv: string[]): Promise<number> {
  const args = parseArgs(argv);

  if (args.bool('version')) {
    console.log(readVersion());
    return 0;
  }
  if (args.bool('help') || args.positionals.length === 0) {
    console.log(HELP);
    return args.positionals.length === 0 && !args.bool('help') ? 1 : 0;
  }

  const configPath = resolveConfigPath(args.string('config'));
  const [command] = args.positionals;
  // 命令名本身已消费掉：子命令与位置参数从第 2 项开始（否则 `remote add` 会把
  // 'remote' 当成子命令名，报「不认识的子命令 remote remote」）
  const subArgs = { ...args, positionals: args.positionals.slice(1) };

  switch (command) {
    case 'remote':
      return runRemote(subArgs, configPath);

    case 'ping': {
      const remote = resolveRemote(readConfig(configPath), args.string('remote'));
      return runPing(subArgs, remote);
    }

    case 'asset': {
      const remote = resolveRemote(readConfig(configPath), args.string('remote'));
      return runAsset(subArgs, remote);
    }

    case 'doc': {
      const remote = resolveRemote(readConfig(configPath), args.string('remote'));
      return runDoc(subArgs, remote);
    }

    case 'events': {
      const remote = resolveRemote(readConfig(configPath), args.string('remote'));
      return runEvents(subArgs, remote);
    }

    case 'commit': {
      const remote = resolveRemote(readConfig(configPath), args.string('remote'));
      return runCommit(subArgs, remote);
    }

    case 'upload':
    case 'upload-dir': {
      const remote = resolveRemote(readConfig(configPath), args.string('remote'));
      // 这两个命令的「命令名」本身就是子命令（与 remote/asset/doc 不同），
      // subArgs 已把命令名切掉 → 塞回首位，让 runUpload 统一按 [sub, ...rest] 解析
      return runUpload({ ...subArgs, positionals: [command, ...subArgs.positionals] }, remote);
    }

    case 'atlas': {
      const remote = resolveRemote(readConfig(configPath), args.string('remote'));
      // 与 upload 同一范式：命令名本身就是子命令（upload / status），塞回首位交给 runAtlas 解析
      return runAtlas({ ...subArgs, positionals: [command, ...subArgs.positionals] }, remote);
    }

    case 'context': {
      const remote = resolveRemote(readConfig(configPath), args.string('remote'));
      return runContext(subArgs, remote);
    }

    case 'hook':
      // 不在这里提前 resolveRemote：uninstall 等离线子命令不应因源配置问题失败
      return runHook(subArgs, configPath);

    case 'status': {
      const taskId = args.string('task')?.trim();
      if (!taskId) throw new ClientError('USAGE', '缺参数：--task', '上传响应的 taskId 即为它');
      const remote = resolveRemote(readConfig(configPath), args.string('remote'));
      const status = await getJson(remote, '/open/v1/import/status', { taskId });
      console.log(JSON.stringify({ remote: remote.name, taskId, status }, null, 2));
      return 0;
    }

    default:
      throw new ClientError('USAGE', `不认识的命令：${command}`, '用 ki-client --help 看命令清单');
  }
}

main(process.argv.slice(2))
  .then((code) => process.exit(code))
  .catch((err: unknown) => {
    console.error(formatError(err));
    process.exit(1);
  });
