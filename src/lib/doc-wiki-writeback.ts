/**
 * doc-wiki-writeback.ts —— 浏览页「回写 Wiki」按钮（2026-12-07）
 *
 * 用户要的能力：阅读某篇文档时，一键把**这一篇**的 KB 正文覆盖到它在 wiki 仓库里的对应文件，
 * 不必先打开编辑器、也不必跑整库的 `ki wiki-backfill --force`。
 *
 * 为什么单独成模块而不是在 HTTP 层直接调 `overwrite`（三件事必须由同一处回答）：
 *   ├─ **预检**：弹窗要在用户按下「覆盖」之前说清「写到哪个文件」「现在一致不一致」，
 *   │   这两个判据若由前端各算一次，必然与执行侧漂移（同 `doc-delete` 的既有教训）。
 *   ├─ **草稿闸门**：编辑器里有未收口的草稿时，KB 正文 ≠ 用户屏幕上那份 —— 此时回写
 *   │   会把「旧的」刷进 wiki，用户却以为刷的是自己刚改的。必须与删除链路同口径阻断。
 *   └─ **不碰索引**：这是纯单向导出（KB → 文件），不写向量、不写 FTS、不动关系元数据，
 *       因此不需要 `withScopeWriteLock` 之外任何索引侧协作，也不该产生索引副作用。
 *
 * ★ 落盘语义 = 覆盖（不存在则创建）。这是功能目的本身，不是缺陷：
 *   用户点「回写 Wiki」就是要把 KB 当成唯一真相源。wiki 侧手写、KB 里没有的内容会被丢弃 ——
 *   由确认弹窗文案披露（`wiki-writeback` 前端的不可撤销提示）。
 */
import fs from 'node:fs';

import { getLocalKbDir } from './scope.js';
import { loadGroupCache } from './group-cache.js';
import { readJson } from './store.js';
import { activeDrafts } from './relation-edit-draft.js';
import { resolveWikiDocPath } from './wiki-doc-path.js';
import { overwrite } from './wiki-sync.js';
import { normalizeGroup, normalizeRelation, reject } from './doc-identity.js';

export interface DocWikiWritebackInput {
  scope: string;
  group: string;
  relation: string;
}

/** 预检结果（`GET /api/doc/wiki-writeback`）：只读，不产生任何写入 */
export interface DocWikiWritebackPrecheck {
  ok: true;
  scope: string;
  group: string;
  relation: string;
  /** 目标文件的绝对路径（前端直接展示给用户，让他知道会写到哪） */
  file: string;
  /** 目标文件当前是否已存在（false = 本次会新建） */
  exists: boolean;
  /**
   * 目标文件与 KB 正文是否不同。
   *
   * ★ **三态**：`null` = 比对不了（文件存在但读不动：权限 / 竞态删除）。
   *   不能把「读失败」折叠成 `false` —— 那会让弹窗落进「与 KB 已一致，本次不会改变内容」
   *   分支，是对用户的**假承诺**（实际可能整篇分叉、覆盖后丢内容）。前端必须为 null 单列一支文案。
   */
  diverged: boolean | null;
  /** KB 正文体积（字节，用于回执展示） */
  kbBytes: number;
  /** 目标文件体积（仅 exists 且读得到时给） */
  fileBytes?: number;
  /** 未结束的编辑草稿数：> 0 时执行会被 409 拒绝（前端据此置灰确认键） */
  pendingDrafts: number;
}

export interface DocWikiWritebackResult {
  ok: true;
  scope: string;
  group: string;
  relation: string;
  /** 是否真的写了（预检后文件已与 KB 一致时仍会重写，恒为 true；保留字段供前端做幂等提示） */
  written: boolean;
  /** 实际写入的绝对路径 */
  file: string;
}

/** 预检与执行共用的「目标解析」：参数归一 + 正文 + 路径 + 草稿数 */
interface ResolvedWikiTarget {
  scope: string;
  group: string;
  relation: string;
  content: string;
  file: string;
  exists: boolean;
  pendingDrafts: number;
}

function resolveTarget(input: DocWikiWritebackInput): ResolvedWikiTarget {
  const scope = String(input.scope ?? '').trim();
  if (!scope) reject(400, 'DOC_ID_INVALID', '缺少 scope');
  // 根保留键放行：根散文件在 wiki 里就是 wiki 根目录下的一个文件（groupToRelDir 归零）
  const group = normalizeGroup(input.group, 'Group', true, '回写 Wiki');
  const relation = normalizeRelation(input.relation, '文档名称');

  /*
   * 路径**必须先算**，且只走 `resolveWikiDocPath`（全仓唯一口径）。
   * 未配置 wiki 回写时它返回 root=null —— 与「relation 非法」是两个完全不同的处境：
   * 前者要用户去配 sourceDir，后者要用户改文档名。用同一个 409 会让人找错方向。
   */
  const docPath = resolveWikiDocPath(scope, group, relation);
  if (!docPath.root) {
    reject(409, 'WIKI_NOT_CONFIGURED',
      '该知识库未开启 wiki 回写（未配置 wikiSync.sourceDir，或 wikiSync.enabled=false）：请先到「资源 › Wiki 回写」配置目录');
  }

  const record = loadGroupCache(scope, group)?.hot_relations.find((item) => item.text === relation);
  const kbContent = readJson<Record<string, string>>(getLocalKbDir(scope, group))?.[relation];
  /*
   * 存在性判定与删除链路同口径（`record || typeof content === 'string'`）：
   * 只有元数据没正文（或反之）的半残记录也算「这篇在」，让用户拿到能照着做的错误，
   * 而不是被报告成「wiki 写失败」。
   */
  if (!record && typeof kbContent !== 'string') {
    reject(404, 'DOC_NOT_FOUND', `文档不存在：${group} / ${relation}`);
  }
  if (typeof kbContent !== 'string') {
    reject(404, 'DOC_NOT_FOUND', `文档原文不存在：${group} / ${relation}（可能仅元数据存在，请重新导入）`);
  }

  return {
    scope,
    group,
    relation,
    content: kbContent,
    file: docPath.file,
    exists: fs.existsSync(docPath.file),
    pendingDrafts: activeDrafts(scope)
      .filter((draft) => draft.group === group && draft.relation === relation).length,
  };
}

/**
 * 只预检：回答「写到哪 / 现在一致不一致 / 有没有草稿挡着」，**不产生任何副作用**。
 *
 * 走 HTTP 的 read 通道（不排队写锁）：弹窗打开时导入可能正在跑，
 * 写锁会让它干等（同 `/api/doc/delete` 的 dryRun 既有取舍）。
 */
export function precheckDocWikiWriteback(input: DocWikiWritebackInput): DocWikiWritebackPrecheck {
  const target = resolveTarget(input);
  let fileBytes: number | undefined;
  // null = 文件存在但读不动（比对不了）；前端必须单列一支文案，不得当成"已一致"
  let diverged: boolean | null = false;
  if (target.exists) {
    try {
      const raw = fs.readFileSync(target.file);
      fileBytes = raw.byteLength;
      diverged = raw.toString('utf-8') !== target.content;
    } catch {
      diverged = null;
    }
  }
  return {
    ok: true,
    scope: target.scope,
    group: target.group,
    relation: target.relation,
    file: target.file,
    exists: target.exists,
    diverged,
    kbBytes: Buffer.byteLength(target.content, 'utf-8'),
    ...(fileBytes !== undefined ? { fileBytes } : {}),
    pendingDrafts: target.pendingDrafts,
  };
}

/**
 * 执行：用 KB 正文覆盖该文档的 wiki 文件（不存在则创建）。
 *
 * 调用方负责持有 scope 写锁（HTTP 层传 `doc-wiki-writeback`）。没有回滚 ——
 * 这是一次单向导出，失败时磁盘状态只可能「没变」或「写成新内容」，不存在半成品
 * （`writeFileSync` 单文件写入）。
 */
export function writebackDocToWiki(input: DocWikiWritebackInput): DocWikiWritebackResult {
  const target = resolveTarget(input);
  /*
   * 草稿闸门与删除链路同口径（`DOC_EDIT_IN_PROGRESS`）：草稿未收口时 KB 正文不是
   * 用户眼前那份，此刻回写等于"把旧内容刷进 wiki，还告诉用户已同步"。
   */
  if (target.pendingDrafts > 0) {
    reject(409, 'DOC_EDIT_IN_PROGRESS',
      `该文档有 ${target.pendingDrafts} 条未结束的编辑草稿，请先在编辑器里保存或取消后再回写`);
  }

  const result = overwrite(target.scope, target.group, target.relation, target.content);
  if (!result.synced) {
    /*
     * 到这里**只可能是真实 IO 失败**（权限 / 磁盘 / mkdir）—— 配置类问题已在
     * {@link resolveTarget} 阶段被拒成 409 `WIKI_NOT_CONFIGURED`（`resolveWikiDocPath`
     * 算不出根目录时即返回 root:null），非法 relation 也被 `normalizeRelation` 拦成 400。
     *
     * ★ 因此**不得**再按 `result.reason` 的中文文案分流（曾写过 `startsWith('wikiSync')`）：
     *   `noWikiRootReason()` 的文案是「无可用 wiki 写回目录…」，压根不以 `wikiSync` 开头，
     *   一旦真走到那条分支就会被误判成 500；更根本的是本仓已记录过「靠文案匹配=违约」
     *   的反模式（文案一改分支就静默走错）。
     */
    reject(500, 'WIKI_WRITE_FAILED', result.reason ?? '回写 wiki 失败');
  }

  return {
    ok: true,
    scope: target.scope,
    group: target.group,
    relation: target.relation,
    written: true,
    file: result.file ?? target.file,
  };
}
