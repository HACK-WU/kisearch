/**
 * dist-freshness.ts —— 检测 dist/zvec-engine 是否陈旧于 src/zvec-engine
 *
 * 为什么需要（真实踩坑 2026-12-02）：
 *   `src/lib/vector-client.ts` / `fts-client.ts` / `health-check.ts` 三处都从
 *   **dist/zvec-engine** 导入引擎（worker_threads 只能加载编译后的 worker.js）。
 *   而 `dist/` 在 `.gitignore` 内，`git pull` 不会更新它。于是出现：
 *
 *     commit 已更新、git diff 干净 → 但运行时仍在跑**旧引擎代码**
 *
 *   表现为"修复了却不生效"，且**没有任何报错**：dist 缺失会抛
 *   `Cannot find module`（立刻暴露），dist 陈旧却一切正常。比前者难查得多。
 *
 * 本模块只做**只读探测**（stat + 目录遍历），不加载引擎、不碰配置，因此可以安全地
 * 在 doctor、MCP 启动、CLI 早期任意调用。
 *
 * 判定口径：src/zvec-engine 下任一 `.ts` 的 mtime 晚于**产物目录内最新的** `.js` 即视为陈旧
 * （基准取最新而非单入口，原因见 newestMtimeMs）。
 * 这是启发式（mtime 可被 touch 伪造、git checkout 不改 mtime），但足以覆盖
 * "改了源码没重建"这一真实场景，且零依赖、零成本。
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** engine 源码根（相对仓库根） */
const SRC_ENGINE_REL = 'src/zvec-engine';
/** 引擎产物目录（相对仓库根） */
const DIST_DIR_REL = 'dist/zvec-engine';
/** 引擎产物入口（存在即代表曾构建过） */
const DIST_ENTRY_REL = 'dist/zvec-engine/index.js';

export interface DistFreshnessResult {
  /** 'fresh' 正常 / 'stale' 陈旧 / 'missing' 产物缺失 / 'unknown' 无法判定 */
  state: 'fresh' | 'stale' | 'missing' | 'unknown';
  /** 人类可读的一句话结论 */
  detail: string;
  /** 比产物新的源码文件（相对路径，最多若干条，供定位用） */
  staleFiles?: string[];
  /** 产物入口绝对路径（存在时） */
  distEntry?: string;
}

/**
 * 定位仓库根。
 *
 * 本文件可能以两种形态存在：
 *   - 源码运行（jiti）：src/lib/dist-freshness.ts → 上两级是仓库根
 *   - 打包安装后：同样保留 src/ 目录（package.json files 含 src/**），结构一致
 * 因此统一按 `__dirname/../..` 解析，不依赖 cwd（CLI 的 cwd 是用户当前目录）。
 */
function repoRoot(): string {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
}

/** 递归收集指定目录下的 .js 文件（跳过 node_modules / 内层 dist） */
function collectFiles(dir: string, ext: string, out: string[] = []): string[] {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    if (entry.name === 'node_modules' || entry.name === 'dist') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) collectFiles(full, ext, out);
    else if (entry.name.endsWith(ext)) out.push(full);
  }
  return out;
}

/**
 * 取产物目录中**最新的** mtime 作为基准。
 *
 * 为什么不用单个入口文件（如 index.js）：tsc 是**逐文件写入**的，实测同一轮构建内
 * index.js 比 worker.js 早 12ms。若基准取 index.js，恰好落在这一段窗口内的源码
 * mtime 会被误判为「比产物新」而**假报陈旧** —— 而假阳性会让"重建后仍然报警"，
 * 比漏报更损害可信度。取 max 可保证：只要构建完整跑过一轮，所有产物 mtime 都 ≥ 基准。
 */
function newestMtimeMs(files: string[]): number {
  let newest = 0;
  for (const file of files) {
    try {
      const m = fs.statSync(file).mtimeMs;
      if (m > newest) newest = m;
    } catch {
      /* 单文件 stat 失败忽略 */
    }
  }
  return newest;
}

/**
 * 检测引擎产物是否落后于源码。
 *
 * @param root 仓库根（默认自动解析；测试可注入）
 */
export function checkDistFreshness(root = repoRoot()): DistFreshnessResult {
  const srcDir = path.join(root, SRC_ENGINE_REL);
  const distDir = path.join(root, DIST_DIR_REL);
  const distEntry = path.join(root, DIST_ENTRY_REL);

  // 产物入口缺失 = 从未构建（或构建失败）。调用方会直接抛 Cannot find module，这里给指引。
  let distEntryStat: fs.Stats;
  try {
    distEntryStat = fs.statSync(distEntry);
  } catch {
    return {
      state: 'missing',
      detail: `引擎产物缺失（${DIST_ENTRY_REL} 不存在），请执行 npm run build:zvec-engine`,
      distEntry,
    };
  }

  let srcStat: fs.Stats;
  try {
    srcStat = fs.statSync(srcDir);
  } catch {
    // 源码目录不在（典型是只装了产物、没有 src 的精简分发）：无从比较，不算故障
    return {
      state: 'unknown',
      detail: '未找到 src/zvec-engine，跳过产物新鲜度检查',
      distEntry,
    };
  }
  if (!srcStat.isDirectory()) {
    return { state: 'unknown', detail: `${SRC_ENGINE_REL} 不是目录，跳过检查`, distEntry };
  }

  // 基准取产物目录内最新 mtime（见 newestMtimeMs 注释）；目录遍历失败则退回入口文件。
  const newestDist = newestMtimeMs(collectFiles(distDir, '.js'));
  const baseline = newestDist > 0 ? newestDist : distEntryStat.mtimeMs;

  const stale: string[] = [];
  for (const file of collectFiles(srcDir, '.ts')) {
    try {
      if (fs.statSync(file).mtimeMs > baseline) {
        stale.push(path.relative(root, file));
      }
    } catch {
      /* 单文件 stat 失败（并发删除等）忽略，不影响整体判定 */
    }
  }

  if (stale.length === 0) {
    return { state: 'fresh', detail: '引擎产物与源码同步', distEntry };
  }

  // 排序只为输出稳定（不是按严重度），并截断避免刷屏
  stale.sort();
  const shown = stale.slice(0, 5);
  return {
    state: 'stale',
    detail: `引擎产物陈旧：${stale.length} 个源码文件比 ${DIST_DIR_REL} 下的产物新`
      + `（如 ${shown.join('、')}${stale.length > shown.length ? ' 等' : ''}）；`
      + '当前运行的仍是上次构建的旧引擎，请执行 npm run build:zvec-engine 并重启 daemon',
    staleFiles: stale,
    distEntry,
  };
}

/**
 * 补充说明：为什么这里用 mtime 而不用内容哈希 / 构建戳
 *
 * - **内容哈希**：要读遍 src 与 dist 全部文件，且需从 .js 反推 .ts 内容，成本与复杂度都不划算。
 * - **构建戳**（build:zvec-engine 写 .build.json 记录 commit）：判定最准，但需要改构建脚本与
 *   发布流程；且 `git pull` 后 commit 变化即可检出，是更好的长期方向（见
 *   `.solutions/debugging/zvec-engine-dist-stale/` 的「根治方向」）。
 *
 * mtime 的已知盲区：
 * 1. **假阴性**：`git checkout/pull` 不改 mtime —— 若源码是被 checkout 换掉的，可能漏检。
 * 2. **npm 打包会把所有文件 mtime 归一化为固定值（1985-10-26）**。影响分两种情形：
 *    - 包内 src 与 dist 都被归一化（实际发布产物就是这样）→ 全部相等 → 判 fresh，
 *      是**假阴性**，但无害：发布包由 `scripts/release.sh` 在打包前校验过
 *      "产物不旧于源码"，安装端本就不存在陈旧场景；
 *    - 若出现"产物被归一化、源码未归一化"的混合状态 → 会**假阳性**（误报陈旧）。
 *      真实链路不会产生该状态：归一化只发生在 `npm pack` 之内，产出的包里两者同步归一。
 *      因此该风险仅存在于手工拼装的目录，且误报方向只是"多提示一次重建"，代价可控。
 *
 * 综上：本检测面向「源码目录 + 手工构建」的开发/多机部署形态；
 * 发布安装形态由 release.sh 的闸门保证，不依赖本检测。
 */