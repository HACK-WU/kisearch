/**
 * `ki-client upload` / `upload-dir` —— 把本地文档与附件推到远端 ki。
 *
 * ═══ 两条上传通道，按「内容与体积」自动选（见 `chooseChannel`）═══
 * - **multipart**：Node 内置 `FormData`，一个 part 一个文件。**只用于根目录的纯 markdown**
 *   （最快、无解包开销）。
 * - **tar.gz**：纯 Node 打 ustar + gzip（`lib/tar.ts`）。触发条件：`--archive`、单批 >32MB、
 *   **或批次里出现子目录/非 md 文件**。
 *
 * ⚠️ 最后那条是历史避坑：早期服务端 **multipart 通道不落附件**（`{group}/assets/` 为空，
 * md 导入成功、`errors: 0`，图静默变死链）。该缺陷已于 2026-11-26 修复（multipart 也收
 * 附件），但客户端仍按「有子目录或非 md 就走 tar.gz」——tar 一次请求带完整层级、往返更少，
 * 不必回头赌对端版本。
 *
 * 两条通道都受服务端 `mcp.http.uploadMaxBytes`（默认 512MB）约束，所以**超大目录靠分批**，
 * 不是靠压缩：`--batch-bytes`（默认 64MB）把文件切成多批，每批一个请求。
 *
 * ═══ 增量与「断点续传」的真实粒度 ═══
 * HTTP 协议层没有分片，请求中断就是整批丢。所以续传粒度是**文件级**：
 * 每个文件传成功后立刻记进 `~/.ki-client/state/<key>.json`，下次只补没记过的（或内容变了的）。
 * `--force` 忽略状态全传，`--no-state` 不读也不写状态。
 *
 * ═══ 目录结构靠 multipart filename / tar 内路径保留 ═══
 * 服务端对 filename 做相对路径校验（拒绝绝对路径 / `..` / 空段）后按 `<contentDir>/<rel>`
 * 落盘 —— 所以客户端**必须**把相对路径塞进 filename / tar 路径，否则 `sub/a.md` 会拍平，
 * 导入后的 Group 结构全错。
 */

import fs from 'node:fs';
import path from 'node:path';

import { ClientError } from '../errors.js';
import { getJson, pingRemote, postBinary, postJson, postMultipart, type PingInfo } from '../http.js';
import { createTarGz } from '../lib/tar.js';
import { readState, sha256File, stateKey, writeState, type UploadState } from '../lib/state.js';
import type { ParsedArgs } from '../args.js';
import type { ResolvedRemote } from '../remote.js';

/**
 * 收集判据：正文只收 .md，附件只收白名单后缀（其余会在服务端被跳过）。
 *
 * ★ 附件**不按目录过滤**：服务端按「md 所在目录 + md 内的相对引用」去找文件，落点是
 *   `{group}/assets/<ref 原文>`，跟目录是否叫 `assets/` 无关。曾在此加过 `assets/`
 *   目录白名单，导致 `images/x.svg` 一张都进不了包（事件 #101）。
 */
const DOC_EXT = '.md';
const ASSET_EXT = new Set(['.png', '.jpg', '.jpeg', '.gif', '.svg', '.webp', '.ico', '.bmp', '.avif']);

/** 单批超过这个体积就走 tar.gz（压缩收益开始明显） */
const MULTIPART_MAX_BYTES = 32 * 1024 * 1024;
/** 默认分批阈值 */
const DEFAULT_BATCH_BYTES = 64 * 1024 * 1024;

interface PickedFile {
  /** 落盘相对路径（multipart 的 filename / tar 内的路径） */
  rel: string;
  abs: string;
  bytes: number;
  sha256: string;
}

interface BatchOutcome {
  index: number;
  files: number;
  bytes: number;
  channel: 'multipart' | 'tar.gz';
  taskId?: string;
  state?: string;
  error?: string;
}

interface UploadResponse {
  ok?: boolean;
  taskId?: string;
  accepted?: number;
  /** `saved` = 文档数、`assets` = 附件数、`skipped` = 真丢弃数（服务端 2026-11-26 起分开计） */
  files?: { saved?: number; assets?: number; skipped?: number; skippedSample?: unknown[] };
}

/** 单条待清理候选（服务端 `ImportPrunePlan.items` 的元素） */
interface PruneItem {
  group: string;
  relation: string;
  sourcePath: string;
  /** 所属 group 本次没有任何文件落入 */
  untouched: boolean;
}

/**
 * `POST /open/v1/import/prune` 的响应（**只读**：服务端已剥离 `token` 与内部大字段）。
 *
 * 字段语义与页面 `/api/import/prune` 的 `plan` 完全一致——同一份 `planImportPrune` 产出，
 * 客户端只负责展示，不重新判定（双闸门与上限只有一处真相）。
 */
interface PruneResponse {
  ok?: boolean;
  scope?: string;
  group?: string;
  scanned?: number;
  plan?: {
    scope: string;
    scopeGroups: number;
    libDocs: number;
    judicable: number;
    eligibleCount: number;
    scanned: number;
    overlap: number;
    coordRatio: number;
    deleteRatio: number;
    warn: boolean;
    overLimit: boolean;
    total: number;
    items: PruneItem[];
    truncated: boolean;
    unableCount: number;
    untouchedGroups: string[];
    skipReason?: string;
    skipDetail?: string;
  };
  deletable?: boolean;
  hint?: string;
  code?: string;
  error?: string;
}

/** `--prune` 的执行结果：失败只影响退出码与汇总，不影响已上传的批次 */
interface PruneOutcome {
  ok: boolean;
  error?: string;
  response?: PruneResponse;
}

/**
 * `/open/v1/import/status` 的真实结构（真机核对过，别按直觉改）：
 * `progress` 是 **0~1 的数字**（不是 `{percent}`）；`result` 用 `total / vectorized /
 * skipped / errors`（不是 `imported / failed`）。
 */
interface StatusResponse {
  ok?: boolean;
  state?: string;
  /** 处理阶段（如 persist） */
  phase?: string;
  /** 0 ~ 1 */
  progress?: number;
  error?: string;
  result?: {
    total?: number;
    vectorized?: number;
    skipped?: number;
    errors?: number;
    groups?: string[];
    groupsTotal?: number;
  };
}

export function isWanted(file: string): boolean {
  const ext = path.extname(file).toLowerCase();
  if (ext === DOC_EXT) return true;
  // 任意目录下的白名单图片都收：目录名不参与判定（见文件头注释 + 事件 #101）
  return ASSET_EXT.has(ext);
}

type CollectedFile = { rel: string; abs: string };

function collectFromDir(root: string): { picked: CollectedFile[]; skipped: string[] } {
  const picked: CollectedFile[] = [];
  const skipped: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const abs = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === '.git' || entry.name === 'node_modules') continue;
        walk(abs);
        continue;
      }
      if (!entry.isFile()) continue;
      const rel = path.relative(root, abs).split(path.sep).join('/');
      if (!isWanted(abs)) {
        // 只记账不失败：目录里混 .json/.txt 属常态。真正的失败是「md 引用了却不在包里」，
        // 那条由 missing 走 fail-loud（#101），这里不再静默（至少让调用方知道跳过了多少）。
        skipped.push(rel);
        continue;
      }
      picked.push({ rel, abs });
    }
  };
  walk(root);
  return { picked: picked.sort((a, b) => a.rel.localeCompare(b.rel)), skipped };
}

/**
 * 单文件模式的相对路径：能算成 cwd 相对就保留目录结构，否则退 basename。
 *
 * 必须保留结构：md 里的 `images/x.svg` 是相对 md 的，若把文件拍平成 basename，
 * `groupDocs` 的 ref 解析必然全部落空（#101 的第二个坑）。cwd 外的文件无从推断结构，
 * 只能退 basename。
 */
export function uploadedRelFor(abs: string): string {
  const rel = path.relative(process.cwd(), abs).split(path.sep).join('/');
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return path.basename(abs);
  return rel;
}

function collectFromPaths(paths: string[]): CollectedFile[] {
  const picked: CollectedFile[] = [];
  for (const raw of paths) {
    const abs = path.resolve(raw);
    if (!fs.existsSync(abs)) {
      throw new ClientError('USAGE', `文件不存在：${raw}`, '路径相对当前工作目录；目录用 upload-dir');
    }
    if (fs.statSync(abs).isDirectory()) {
      throw new ClientError('USAGE', `${raw} 是目录`, '传目录请用：ki-client upload-dir <目录>');
    }
    if (!isWanted(abs)) {
      throw new ClientError(
        'USAGE',
        `${raw} 不会被导入内核接收（只收 .md 与白名单后缀的图片）`,
        `可用后缀：${DOC_EXT} / ${[...ASSET_EXT].join(' ')}`,
      );
    }
    picked.push({ rel: uploadedRelFor(abs), abs });
  }
  return picked;
}

/**
 * 一个「文档单元」：一篇 md + 它正文里引用的附件。
 *
 * 为什么必须成组：导入内核按**文档的相对引用**去 `contentDir` 里找附件。附件若被切到
 * 另一批（或单独一批），那批要么被服务端判成「没有可导入的文件」整批拒收
 * （`OPEN_API_NO_VALID_FILE`），要么 md 导入成功但图全丢。真机验证踩过这个坑。
 */
export interface DocGroup {
  /** 组头文档；孤儿附件组没有 */
  doc?: PickedFile;
  assets: PickedFile[];
  /**
   * md 里引用了、但本次上传列表里没有对应文件的附件。
   *
   * 必须显式提示：服务端导入时找不到附件**不报错**（`errors: 0`），只是文档里的图变成死链，
   * 事后只能靠 `doc get` 的 `images[].supported=false` 才发现。
   */
  missing: string[];
  bytes: number;
}

const MD_REF_RE = /!\[[^\]]*\]\(\s*([^)\s]+)/g;
const HTML_IMG_RE = /<img[^>]+src=["']([^"']+)["']/gi;

/** 归一化 md 里的图片引用，使之能与「上传相对路径」对上 */
export function normalizeRef(raw: string): string {
  let text = raw.trim().split(/[?#]/)[0] ?? '';
  try {
    text = decodeURIComponent(text);
  } catch {
    // 含裸 % 的文件名：保持原样
  }
  while (text.startsWith('./')) text = text.slice(2);
  return text.replace(/\\/g, '/');
}

/**
 * 是否为「可随包上传的本地相对引用」：与服务端 `isCollectibleRelativeAsset` 对齐。
 *
 * 外链 / `data:` / 协议相对（`//host/x`）/ posix 与 windows 绝对路径一律排除。
 * 它们本就不在包里，若算进 missing 会让 fail-loud 变成满屏误报（#101）。
 */
export function isCollectibleRef(ref: string): boolean {
  if (!ref) return false;
  if (/^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(ref)) return false;
  if (ref.startsWith('/')) return false;
  if (/^[a-zA-Z]:[\\/]/.test(ref)) return false;
  if (ref.startsWith('#')) return false;
  return true;
}

/** 抽取一篇 markdown 引用的本地附件路径（外链 / 绝对路径跳过） */
export function extractImageRefs(markdown: string): string[] {
  const found = new Set<string>();
  for (const match of markdown.matchAll(MD_REF_RE)) {
    const ref = normalizeRef(match[1] ?? '');
    if (isCollectibleRef(ref)) found.add(ref);
  }
  for (const match of markdown.matchAll(HTML_IMG_RE)) {
    const ref = normalizeRef(match[1] ?? '');
    if (isCollectibleRef(ref)) found.add(ref);
  }
  return [...found];
}

/**
 * 把 md 内的引用解析成「相对上传根」的候选路径（顺序即优先级）。
 *
 * 为什么必须相对 md 目录解析：md 里的 `./images/x.svg` 相对**它自己**，而收集列表里的
 * `rel` 相对**上传根**。`01-总览/a.md` + `images/x.svg` 只有拼成 `01-总览/images/x.svg`
 * 才对得上；直接 `byPath.get(ref)` 永远命中不了（#101 的第二个坑）。
 *
 * 第二个候选是 ref 原样：兼容「目录已整理成引用即相对上传根」的历史形态，
 * 命中时与改动前行为一致，不会把原来能传的包改坏。
 */
export function refCandidates(docRel: string, ref: string): string[] {
  const docDir = path.posix.dirname(docRel.replace(/\\/g, '/'));
  const joined = docDir === '.' ? ref : path.posix.join(docDir, ref);
  return joined === ref ? [joined] : [joined, ref];
}

/**
 * 把文件列表按「文档单元」分组（md + 它引用的附件）。
 *
 * 未被任何 md 引用的附件（孤儿）并入第一组：单独发一批会被服务端整批拒收，
 * 而丢掉它们又会让用户在不知情的情况下少传文件。
 */
export function groupDocs(files: PickedFile[]): DocGroup[] {
  const byPath = new Map(files.map((item) => [item.rel, item]));
  const claimed = new Set<string>();
  const groups: DocGroup[] = [];

  for (const doc of files) {
    if (!doc.rel.toLowerCase().endsWith(DOC_EXT)) continue;
    const assets: PickedFile[] = [];
    const missing: string[] = [];
    let markdown = '';
    try {
      markdown = fs.readFileSync(doc.abs, 'utf-8');
    } catch {
      // 读不出来就当没有附件，正文照传（服务端会报读不到）
    }
    for (const ref of extractImageRefs(markdown)) {
      const hit = refCandidates(doc.rel, ref)
        .map((candidate) => byPath.get(candidate))
        .find((item): item is PickedFile => item !== undefined && item.rel !== doc.rel);
      if (!hit) {
        // 引用了但本次没带这个文件：服务端会静默丢图，这里记下来由调用方 fail-loud
        missing.push(ref);
        continue;
      }
      if (claimed.has(hit.rel)) continue;
      assets.push(hit);
      claimed.add(hit.rel);
    }
    groups.push({
      doc,
      assets,
      missing,
      bytes: doc.bytes + assets.reduce((sum, item) => sum + item.bytes, 0),
    });
  }

  const orphans = files.filter((item) => !item.rel.toLowerCase().endsWith(DOC_EXT) && !claimed.has(item.rel));
  if (orphans.length > 0) {
    const orphanBytes = orphans.reduce((sum, item) => sum + item.bytes, 0);
    if (groups.length === 0) {
      groups.push({ assets: orphans, missing: [], bytes: orphanBytes });
    } else {
      const first = groups[0]!;
      first.assets.push(...orphans);
      first.bytes += orphanBytes;
    }
  }
  return groups;
}

/**
 * 缺图清单（`<md 相对路径> → <ref>`）。
 *
 * 抽出来是为了让「全部文件都未变化」的空跑也能复算一遍：那种情况下 `picked` 为空、
 * 顺序上根本走不到正常路径的 missing 检查，而增量状态里已经记过「文件传成功」——
 * 结果就是「上次报缺图 → 用户原样重跑 → 静默返回 0」，fail-loud 只生效一次（#101）。
 */
export function missingRefLines(files: Array<{ rel: string; abs: string }>): string[] {
  const groups = groupDocs(files.map((item) => ({ ...item, bytes: 0, sha256: '' })));
  return groups.flatMap((group) =>
    group.missing.map((ref) => `${group.doc?.rel ?? '(附件)'} → ${ref}`));
}

/** 人类可读体积（400B 不该显示成 0.0MB） */
function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes}B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)}KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)}MB`;
}

/** 候选清单的终端展示上限（完整清单走 `--json` 的 `prune.plan.items`，服务端最多 500 条） */
const PRUNE_PRINT_LIMIT = 40;

/**
 * 打印清理候选（人读）。
 *
 * ★ 只打前 40 条：候选可达 500 条，全打会淹没上传摘要；完整清单走 `--json`。
 * ★ 删除出路必须点名「本通道没有删除权」：token 通道只读是既定边界（事件 #105 拍板），
 *   含糊其辞会让用户以为「再跑一次就能删」。
 */
function reportPrune(result: PruneResponse): void {
  const plan = result.plan;
  if (!plan) {
    console.log('清理候选：服务端未返回候选清单（plan 缺失），请核对服务端版本');
    return;
  }
  if (plan.skipReason) {
    console.log(`\n同步清理：已跳过（${plan.skipReason}）——${plan.skipDetail ?? ''}`);
    return;
  }
  console.log(`\n同步清理：本次目录 ${plan.scanned} 篇 / 库内可判定 ${plan.eligibleCount} 篇 / 候选 ${plan.total} 篇（占 ${Math.round(plan.deleteRatio * 100)}%）`);
  if (plan.unableCount > 0) {
    console.log(`  另有 ${plan.unableCount} 篇没有来源记录（sourcePath 为空），不参与判定`);
  }
  if (plan.total === 0) {
    console.log('  无差异：库内没有「本次目录已不存在」的文档');
    return;
  }
  if (plan.warn) console.log('  ⚠️  候选占比超过 20%：请逐条核对（也可能是选错了目录层级）');
  if (plan.overLimit) console.log('  候选超过单次上限：请缩小 --group 范围后重试');
  if (plan.untouchedGroups.length > 0) {
    const shown = plan.untouchedGroups.slice(0, 5).join(' / ');
    const more = plan.untouchedGroups.length > 5 ? ` 等 ${plan.untouchedGroups.length} 组` : '';
    console.log(`  整组本次无文件落入：${shown}${more}`);
  }

  const byGroup = new Map<string, PruneItem[]>();
  for (const item of plan.items) {
    const bucket = byGroup.get(item.group);
    if (bucket) bucket.push(item);
    else byGroup.set(item.group, [item]);
  }
  let printed = 0;
  for (const [group, items] of byGroup) {
    if (printed >= PRUNE_PRINT_LIMIT) break;
    // `__root__` 是服务端的存储保留键：面向人的输出统一显示「根」（与 Web 端同口径）
    console.log(`  ${group === '__root__' ? '根' : group || '根'}：${items.length} 篇`);
    for (const item of items) {
      if (printed >= PRUNE_PRINT_LIMIT) {
        console.log(`    …（已达 ${PRUNE_PRINT_LIMIT} 条展示上限，完整清单用 --json 查看 prune.plan.items）`);
        break;
      }
      console.log(`    · ${item.relation}  ← ${item.sourcePath}`);
      printed += 1;
    }
  }
  console.log('\n本通道只读（Token 无删除权限）。删除二选一：');
  console.log('  ① Web → 写入 → 同步清理 → 勾选后删除');
  console.log(`  ② 服务端主机执行：ki import --source <同一目录> --group ${result.group ?? '<组>'} --prune --yes`);
}

/** 本次目录全量的 markdown 相对路径（只交 `.md`：图片是 assets，不进服务端 `sourcePath`） */
function mdRelPaths(files: Array<{ rel: string }>): string[] {
  return files.filter((item) => item.rel.toLowerCase().endsWith(DOC_EXT)).map((item) => item.rel);
}

/**
 * 同步清理候选：把**本次目录全量** md 路径交给远端算差集（只读，不删）。
 *
 * 三条硬约束（对应服务端 `routes/prune.ts` 文件头）：
 *  1. 必须交全量：上传是增量的，服务端只看得到变化的文件；
 *  2. 只交 `.md`：图片不进 `sourcePath`，混入会稀释服务端闸门的分母；
 *  3. 只在**所有批次尝试之后**调用一次：某批失败时文件仍在本地，清单要含它。
 */
async function runPrunePreview(
  remote: ResolvedRemote,
  info: PingInfo,
  scope: string,
  group: string | undefined,
  mdRels: string[],
): Promise<PruneOutcome> {
  if (!info.capabilities.prune.query) {
    const outcome: PruneOutcome = { ok: false, error: `源 "${remote.name}" 不支持清理候选查询（缺少 POST /open/v1/import/prune）` };
    console.log(`\n清理候选查询失败：${outcome.error}`);
    console.log('出路：升级服务端，或在服务端主机执行 ki import --source <同一目录> --group <组> --prune 查看差异');
    return outcome;
  }
  try {
    const response = await postJson<PruneResponse>(
      remote,
      '/open/v1/import/prune',
      { scannedRels: mdRels, ...(group ? { group } : {}) },
      { scope },
    );
    reportPrune(response);
    return { ok: response.ok !== false, response };
  } catch (err) {
    const reason = err instanceof ClientError ? `${err.code}: ${err.message}` : String((err as Error).message);
    console.log(`\n清理候选查询失败：${reason}`);
    return { ok: false, error: reason };
  }
}

/**
 * 选上传通道。
 *
 * ═══ 为什么「有附件就优先 tar.gz」═══
 * 历史原因：对真服务端实测过 **multipart 通道下附件一律不落盘**（`{group}/assets/` 里没有
 * 文件），md 却导入成功 → 图变死链且服务端不报错（`errors: 0`）。该缺陷 2026-11-26 已修，
 * 但这里仍保留「出现子目录路径或非 md 文件就走 tar.gz」：一次请求带完整层级、少一轮往返。
 * 纯根目录 md 仍走 multipart（更快、无解包开销）。
 */
export function chooseChannel(
  files: Array<{ rel: string }>,
  batchBytes: number,
  forceArchive: boolean,
): 'multipart' | 'tar.gz' {
  if (forceArchive) return 'tar.gz';
  if (batchBytes > MULTIPART_MAX_BYTES) return 'tar.gz';
  if (files.some((file) => file.rel.includes('/'))) return 'tar.gz';
  if (files.some((file) => !file.rel.toLowerCase().endsWith(DOC_EXT))) return 'tar.gz';
  return 'multipart';
}

/** 按累计原始字节切批（单文件超阈值时独占一批，让服务端去报超限） */
export function planBatches<T extends { bytes: number }>(files: T[], maxBytes: number): T[][] {
  const batches: T[][] = [];
  let current: T[] = [];
  let size = 0;
  for (const file of files) {
    if (current.length > 0 && size + file.bytes > maxBytes) {
      batches.push(current);
      current = [];
      size = 0;
    }
    current.push(file);
    size += file.bytes;
  }
  if (current.length > 0) batches.push(current);
  return batches;
}

export async function runUpload(args: ParsedArgs, remote: ResolvedRemote): Promise<number> {
  const [sub, ...rest] = args.positionals;
  const isDirMode = sub === 'upload-dir';
  if (!isDirMode && sub !== 'upload') {
    throw new ClientError(
      'USAGE',
      '用法：ki-client upload <文件...> | upload-dir <目录>',
      '两者都支持 --scope / --group / --tags / --lifecycle / --archive / --batch-bytes',
    );
  }

  const scope = args.string('scope')?.trim();
  if (!scope) throw new ClientError('USAGE', '缺参数：scope', '用法：ki-client upload --scope <库> <文件...>');

  /*
   * 可见性指定（REQ-20261207-001）：
   *   · 只接受 stage / searchable / hidden；
   *   · **searchable / hidden 必须同时带 --event** —— 不在事件里的文档没有"关闭后是否保留"
   *     这回事，写成 hidden 会留下一篇永久搜不到的孤儿；stage 可单独传（落成"不写指定"）。
   * 在本地先拦而不是等服务端 400：能给"要带 --event"这种可执行的话。
   */
  const visibility = args.string('visibility')?.trim().toLowerCase();
  if (visibility !== undefined && !['stage', 'searchable', 'hidden'].includes(visibility)) {
    throw new ClientError(
      'USAGE',
      `--visibility 只能是 stage / searchable / hidden（收到「${visibility}」）`,
      'stage=跟随事件阶段 / searchable=可检索（删事件后保留）/ hidden=不可检索（删事件时进回收站）',
    );
  }
  if (visibility && visibility !== 'stage' && !args.string('event')) {
    throw new ClientError(
      'USAGE',
      `--visibility ${visibility} 必须同时带 --event`,
      '可见性指定只对挂在事件上的文档有意义：不在事件里的文档没有"关闭后去留"这回事',
    );
  }
  // 清理候选（--prune）依赖「本次目录全量」这个概念：单文件 upload 没有目录，算不出差集
  if (args.bool('prune') && !isDirMode) {
    throw new ClientError('USAGE', '--prune 只能用于 upload-dir', '单文件 upload 没有「本次目录全量」概念，无法与库内文档做差集');
  }
  if (rest.length === 0) {
    throw new ClientError(
      'USAGE',
      `缺${isDirMode ? '目录' : '文件'}参数`,
      isDirMode ? 'ki-client upload-dir --scope <库> <目录>' : 'ki-client upload --scope <库> a.md',
    );
  }

  const rootDir = isDirMode ? path.resolve(rest[0]!) : process.cwd();
  const collected = isDirMode
    ? collectFromDir(rootDir)
    : { picked: collectFromPaths(rest), skipped: [] as string[] };
  const raw = collected.picked;
  if (raw.length === 0) {
    throw new ClientError('USAGE', '没有可上传的文件（只收 .md 与白名单后缀的图片）', '确认目录里确实有 markdown');
  }
  if (collected.skipped.length > 0) {
    console.log(`跳过 ${collected.skipped.length} 个非文档/非图片文件（后缀不在白名单，例如 ${collected.skipped[0]}）`);
  }

  // 写操作必须先说清楚「发给谁」（多源下这是最重要的一行）
  console.log(`via remote=${remote.name} (${remote.url})`);

  const info = await pingRemote(remote, scope);
  if (info.raw.uploadApi === false) {
    throw new ClientError(
      'CONTRACT_TOO_OLD',
      `源 "${remote.name}" 关闭了上传接口`,
      '让运维用 ki mcp restart --upload-api 打开，或改配置 mcp.http.uploadApi: true',
    );
  }
  const serverMax = typeof info.raw.limits === 'object' && info.raw.limits !== null
    ? (info.raw.limits as { maxRequestBody?: unknown }).maxRequestBody
    : undefined;
  const serverCap = typeof serverMax === 'number' && serverMax > 0 ? serverMax : undefined;

  // 指纹 + 增量过滤
  const picked: PickedFile[] = [];
  let skipped = 0;
  let state: UploadState | undefined;
  let stateId: string | undefined;
  const useState = isDirMode && !args.bool('no-state');
  if (useState) {
    stateId = stateKey({ remote: remote.name, url: remote.url, scope, group: args.string('group'), dir: rootDir });
    state = readState(stateId);
  }

  for (const item of raw) {
    const digest = sha256File(item.abs);
    const record = state?.files[item.rel];
    if (!args.bool('force') && record?.sha256 === digest.sha256) {
      skipped += 1;
      continue;
    }
    picked.push({ rel: item.rel, abs: item.abs, bytes: digest.size, sha256: digest.sha256 });
  }

  if (skipped > 0) {
    console.log(`跳过 ${skipped} 个未变化的文件（内容指纹相同；--force 可强制重传）`);
  }
  /**
   * 缺图必须 fail-loud（#101）：服务端遇到找不到的附件**不报错**（`errors: 0`），
   * md 导入成功、图变死链，用户以为传完了。默认按失败返回，`--allow-missing-assets`
   * 才降级为警告 —— 给出路，不静默。
   */
  const allowMissingAssets = args.bool('allow-missing-assets') || args.bool('allowMissingAssets');
  if (picked.length === 0) {
    console.log('没有需要上传的文件（全部未变化）');
    // 空跑也要复算：否则「报过缺图 → 原样重跑」会静默返回 0（见 missingRefLines 注释）
    const dryRunMissing = missingRefLines(raw);
    if (dryRunMissing.length > 0) {
      console.log(`${allowMissingAssets ? '警告' : '错误'}：${dryRunMissing.length} 处图片引用在上传列表里找不到对应文件（本次无文件需重传）：`);
      for (const line of dryRunMissing.slice(0, 10)) console.log(`  - ${line}`);
      if (dryRunMissing.length > 10) console.log(`  ... 另有 ${dryRunMissing.length - 10} 处`);
      if (!allowMissingAssets) {
        console.log('确认无需这些图可加 --allow-missing-assets；补上图或改掉引用后重跑即可');
        return 1;
      }
    }
    /**
     * ★ 空跑**必须**也算候选：本地删了文件、又没有新增/变更时 `picked` 恒为空，
     *   而「删了文件要看远端差异」正是清理功能最主要的用法。早前这里直接 return 0，
     *   导致增量无变化时 `--prune` 静默不执行（真机踩到）。
     */
    if (args.bool('prune')) {
      const outcome = await runPrunePreview(remote, info, scope, args.string('group'), mdRelPaths(raw));
      if (args.bool('json')) {
        console.log(JSON.stringify({
          ok: outcome.ok,
          remote: remote.name,
          skipped,
          missing: dryRunMissing,
          batches: [],
          prune: outcome.response ?? { ok: false, error: outcome.error },
        }, null, 2));
      }
      return outcome.ok ? 0 : 1;
    }
    // 空跑在 `--json` 下同样必须有输出：否则脚本拿到空 stdout 会当成解析失败
    if (args.bool('json')) {
      console.log(JSON.stringify({ ok: true, remote: remote.name, skipped, missing: dryRunMissing, batches: [] }, null, 2));
    }
    return 0;
  }

  const batchLimit = Number(args.string('batch-bytes') ?? args.string('batchBytes') ?? '') || DEFAULT_BATCH_BYTES;
  if (!Number.isFinite(batchLimit) || batchLimit <= 0) {
    throw new ClientError('USAGE', '--batch-bytes 必须是正整数', '示例：--batch-bytes 33554432（32MB）');
  }
  if (serverCap !== undefined && batchLimit > serverCap) {
    console.log(`提示：--batch-bytes ${formatBytes(batchLimit)} 超过服务端单请求上限 ${formatBytes(serverCap)}，按服务端上限切批`);
  }
  const effectiveLimit = serverCap !== undefined ? Math.min(batchLimit, serverCap) : batchLimit;
  // 先按「md + 它引用的附件」成组，再按体积切批：附件与 md 被拆到不同批次会让附件全丢
  // （真机验证：纯附件批次被服务端判成 OPEN_API_NO_VALID_FILE，md 里的图成为死链）
  const groups = groupDocs(picked);
  const missingRefs = groups.flatMap((group) =>
    group.missing.map((ref) => `${group.doc?.rel ?? '(附件)'} → ${ref}`));
  if (missingRefs.length > 0) {
    console.log(`${allowMissingAssets ? '警告' : '错误'}：${missingRefs.length} 处图片引用在上传列表里找不到对应文件，服务端会静默丢这些图（md 导入成功、errors 0）：`);
    for (const line of missingRefs.slice(0, 10)) console.log(`  - ${line}`);
    if (missingRefs.length > 10) console.log(`  ... 另有 ${missingRefs.length - 10} 处`);
    if (!allowMissingAssets) {
      console.log('按 fail-loud 约定本次按失败返回（退出码 1）。三条出路：');
      console.log('  ① 这些图确实不需要 → 加 --allow-missing-assets 降级为警告');
      console.log('  ② 图在别的目录 → 把它们放进上传目录，或用 upload 逐个传');
      console.log('  ③ 引用写错了（路径层级 / 大小写 / 带了不存在的子目录）→ 改 md 里的引用');
    }
  }
  const batches = planBatches(groups, effectiveLimit);

  const query: Record<string, string | undefined> = {
    scope,
    group: args.string('group'),
    tags: args.string('tags'),
    lifecycle: args.string('lifecycle'),
    ttlDays: args.string('ttl-days') ?? args.string('ttlDays'),
    event: args.string('event'),
    visibility,
    chunkSize: args.string('chunk-size') ?? args.string('chunkSize'),
    chunkOverlap: args.string('chunk-overlap') ?? args.string('chunkOverlap'),
  };

  const outcomes: BatchOutcome[] = [];
  for (const [index, batch] of batches.entries()) {
    // 批内是「文档单元」，发送时展开成文件列表（md 在前、附件紧随）
    const files = batch.flatMap((group) => (group.doc ? [group.doc, ...group.assets] : group.assets));
    const batchBytes = batch.reduce((sum, group) => sum + group.bytes, 0);
    const channel = chooseChannel(files, batchBytes, args.bool('archive'));
    const useArchive = channel === 'tar.gz';
    const label = `第 ${index + 1}/${batches.length} 批：${batch.length} 组 / ${files.length} 个文件 ${formatBytes(batchBytes)} → ${channel}`;

    try {
      const response = useArchive
        ? await postBinary<UploadResponse>(
          remote,
          '/open/v1/import/upload',
          createTarGz(files.map((item) => ({ path: item.rel, content: fs.readFileSync(item.abs), mtime: fs.statSync(item.abs).mtimeMs }))),
          'application/gzip',
          query,
        )
        : await postMultipart<UploadResponse>(remote, '/open/v1/import/upload', buildForm(files), query);

      outcomes.push({ index, files: files.length, bytes: batchBytes, channel, ...(response.taskId ? { taskId: response.taskId } : {}) });
      console.log(`${label} ✓${response.taskId ? ` taskId=${response.taskId}` : ''}`);

      // 成功才落状态：失败的批次下次要重传
      if (state && stateId) {
        const at = new Date().toISOString();
        for (const item of files) state.files[item.rel] = { sha256: item.sha256, size: item.bytes, at };
        writeState(stateId, state);
      }

      if (args.bool('wait') && response.taskId) {
        const code = await waitForTask(remote, response.taskId, false);
        if (code !== 0) outcomeMarkFailed(outcomes, index, '导入失败');
      }
    } catch (err) {
      const reason = err instanceof ClientError ? `${err.code}: ${err.message}` : String((err as Error).message);
      outcomes.push({ index, files: batch.length, bytes: batchBytes, channel, error: reason });
      console.log(`${label} ✗ ${reason}`);
    }
  }

  // ── 同步清理候选（只读：本通道没有删除权）──
  // 必须在**所有批次尝试之后**调用一次：某批失败时那些文件仍在本地，全量清单要含它们，
  // 否则「本批失败」在清单里消失 → 被服务端算成「本地已删」。
  let prune: PruneOutcome | undefined;
  if (args.bool('prune')) {
    prune = await runPrunePreview(remote, info, scope, args.string('group'), mdRelPaths(raw));
  }

  const failed = outcomes.filter((item) => item.error);
  const missingFailed = !allowMissingAssets && missingRefs.length > 0;
  // 显式要了候选却没拿到 = 失败（上传成功不等于任务完成）；脚本可只看 ok / 退出码
  const pruneFailed = prune !== undefined && !prune.ok;
  const ok = failed.length === 0 && !missingFailed && !pruneFailed;
  if (args.bool('json')) {
    console.log(JSON.stringify({
      ok,
      remote: remote.name,
      skipped,
      missing: missingRefs,
      batches: outcomes,
      ...(prune ? { prune: prune.response ?? { ok: false, error: prune.error } } : {}),
    }, null, 2));
    return ok ? 0 : 1;
  }

  console.log(`\n上传结束：成功 ${outcomes.length - failed.length} 批 / 失败 ${failed.length} 批${skipped > 0 ? ` / 跳过 ${skipped} 个文件` : ''}`);
  if (failed.length > 0) {
    console.log('失败的批次未写入增量状态，重跑同一命令即可补齐');
    for (const item of failed) console.log(`  - 第 ${item.index + 1} 批：${item.error}`);
  }
  if (missingFailed) {
    console.log(`图片缺失 ${missingRefs.length} 处未解决，按失败返回（见上方列表；确认无需这些图可加 --allow-missing-assets）`);
  }
  if (pruneFailed) {
    console.log(`清理候选查询失败，按失败返回（上传本身${failed.length === 0 ? '成功' : '有失败批次'}）：核对 --scope 授权与服务端版本后重跑`);
  }
  return ok ? 0 : 1;
}

function buildForm(batch: PickedFile[]): FormData {
  const form = new FormData();
  for (const item of batch) {
    form.append('files', new Blob([fs.readFileSync(item.abs)]), item.rel);
  }
  return form;
}

function outcomeMarkFailed(outcomes: BatchOutcome[], index: number, reason: string): void {
  const target = outcomes.find((item) => item.index === index);
  if (target) target.error = reason;
}

/** 轮询导入进度；终态成功返回 0，失败/超时返回 1 */
export async function waitForTask(remote: ResolvedRemote, taskId: string, asJson: boolean): Promise<number> {
  const deadline = Date.now() + 10 * 60_000;
  let last = '';
  while (Date.now() < deadline) {
    const status = await getJson<StatusResponse>(remote, '/open/v1/import/status', { taskId });
    const state = status.state ?? 'unknown';
    const phase = status.phase ? ` [${status.phase}]` : '';
    const pct = typeof status.progress === 'number' ? ` ${Math.round(status.progress * 100)}%` : '';
    if (state !== last) {
      if (!asJson) console.log(`  状态：${state}${phase}${pct}`);
      last = state;
    }
    if (state === 'done' || state === 'completed' || state === 'success') {
      if (asJson) console.log(JSON.stringify({ ok: true, taskId, status }, null, 2));
      else {
        const r = status.result;
        console.log(r
          ? `  导入完成：共 ${r.total ?? 0} 篇 / 向量化 ${r.vectorized ?? 0} / 跳过 ${r.skipped ?? 0} / 失败 ${r.errors ?? 0}`
          : '  导入完成');
      }
      return 0;
    }
    if (state === 'failed' || state === 'error' || state === 'canceled') {
      if (asJson) console.log(JSON.stringify({ ok: false, taskId, status }, null, 2));
      else console.log(`  导入失败：${status.error ?? state}`);
      return 1;
    }
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  console.log('等待超时（10 分钟）；任务可能仍在跑，用 status 子命令继续查');
  return 1;
}
