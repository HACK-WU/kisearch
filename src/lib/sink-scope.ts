/**
 * sink-scope.ts —— AI 沉淀的落点库（sink scope）
 *
 * ═══ 职责 ═══
 * 1. {@link ensureScopeWithWikiSync}：给一个 scope 打开 wiki 回写（写 `config.scopes[x].wikiSync`
 *    + 建目录 + 初始化 scope 目录）。**P4 地基**，不产生任何业务行为。
 * 2. 后续（S-02）在此文件补齐 sink 目标判定 / registry / 视图 / 关联链接。
 *
 * ═══ 为什么需要「自动开 wiki 回写」 ═══
 * 写/删权限的设计边界是**只跟 `wikiSync.writableDir` 走**：没有可用 wiki 目录的库一律只读。
 * 事件库若没配回写，沉淀就无处可写 —— 于是自动建 `{原库}-wiki` 并给它开回写，
 * 而不是放宽「非 wiki 库也能写」这条边界（那会破坏既有安全模型）。
 *
 * ═══ 顺序不可调换 ═══
 * 先写配置注册、再 `ensureScopeDir`：`ensureScopeDir` 在 `strict` 模式下会校验
 * 「scope 是否已在 config 里注册」，先建目录会在 strict 环境直接失败。
 */

import fs from 'node:fs';
import path from 'node:path';

import { getScopeDataDir, getScopeWikiSync, loadConfig, resolveWikiSinkRootDir, setScopeWikiSyncInConfigFile, type KiConfig } from './config.js';
import { configLockKey, withConfigLock } from './config-lock.js';
import { GovernanceError } from './governance-errors.js';
import { listAllScopes, validateScope } from './scope.js';
import { createView, readViews, updateView } from './scope-view.js';
import { readPromptConfig, savePromptConfig, type ScopeLink } from './chat/prompt-config.js';
import { readSinkRegistry, upsertSinkRecord, type SinkScopeRecord } from './sink-registry.js';
import { resolveWikiRootDir } from './wiki-doc-path.js';
import { ensureScopeDir } from './store.js';

export interface EnsureScopeResult {
  /** 该 scope 此前**没有** wikiSync 段（本次新开） */
  created: boolean;
  /** 此前有 wikiSync 但不可用（`enabled:false` 或 `sourceDir` 指向别处），本次已纠正 */
  repaired: boolean;
  wikiRoot: string;
  configPath: string;
}

/**
 * `loadConfig` 在 `KI_CONFIG_PATH` 指向不存在文件时会**直接抛普通 Error**
 * （"配置文件不存在…请检查 --config 路径"）。这里统一映射成治理错误码，
 * 否则 HTTP 层会看到一个 500 通用错误，前端无法按 `SINK_SCOPE_CONFIG_FAILED` 给引导文案。
 */
function loadConfigOrFail(): KiConfig {
  try {
    return loadConfig();
  } catch (err) {
    throw new GovernanceError(
      'SINK_SCOPE_CONFIG_FAILED',
      `读取配置失败：${(err as Error).message}`,
      { hint: '请先执行 ki config init，或检查 KI_CONFIG_PATH' },
    );
  }
}

/**
 * 确保 `scope` 存在且开启了指向 `wikiRoot` 的 wiki 回写。幂等。
 *
 * 失败一律 fail-loud（不自动建配置文件、不静默当作已开）：
 * 静默成功会让调用方以为"能写了"，实际每次写回都 ENOTDIR，问题被推迟到用户点保存时。
 */
export async function ensureScopeWithWikiSync(scope: string, wikiRootRaw: string): Promise<EnsureScopeResult> {
  const name = (scope ?? '').trim();
  if (!name) {
    throw new GovernanceError('SINK_SCOPE_CONFIG_FAILED', 'sink scope 不能为空');
  }
  try {
    validateScope(name);
  } catch (err) {
    // 名字非法属于调用方参数问题，统一映射成配置失败，避免把 ScopeError 漏到 HTTP 层
    throw new GovernanceError('SINK_SCOPE_CONFIG_FAILED', `sink scope 名称非法：${(err as Error).message}`, { scope: name });
  }

  const raw = String(wikiRootRaw ?? '').trim();
  if (!raw || !path.isAbsolute(raw)) {
    throw new GovernanceError(
      'SINK_WIKI_ROOT_INVALID',
      `wiki 根目录必须是绝对路径：${raw || '(空)'}`,
      { wikiRoot: raw },
    );
  }
  const wikiRoot = path.resolve(raw);
  const cfg = loadConfigOrFail();

  /*
   * 目录隔离：wiki 根**不得**位于该 scope 的知识库目录内。
   * 混在一起会让 `ki backup` / 目录清理 / 导入扫描互相踩，且回写往返后
   * KB 里会出现自己写回的同名文件（污染检索）。
   */
  const kbDir = path.resolve(getScopeDataDir(cfg, name));
  const rel = path.relative(kbDir, wikiRoot);
  if (rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))) {
    throw new GovernanceError(
      'SINK_WIKI_ROOT_INVALID',
      `wiki 根目录不能位于知识库目录内：${wikiRoot}`,
      { wikiRoot, kbDir },
    );
  }

  const lockKey = configLockKey(cfg._configPath);

  return withConfigLock(lockKey, async () => {
    // 锁内重读：等锁期间用户可能刚改过配置（设置页保存 / 手工编辑）
    const current = loadConfigOrFail();
    if (!current._configPath || !fs.existsSync(current._configPath)) {
      throw new GovernanceError(
        'SINK_SCOPE_CONFIG_FAILED',
        '未找到配置文件，无法记录 wiki 回写配置；请先执行 ki config init',
      );
    }

    const before = getScopeWikiSync(current, name);
    const created = before === null;
    const repaired = before !== null && (before.enabled === false || before.sourceDir !== wikiRoot);

    /*
     * `autoBackfill:false` 是刻意选择：沉淀库的 wiki 目录由 AI 逐篇写入，
     * 打开自动补齐会在首次写入时把整个 KB 灌进 wiki 目录（TB 级误操作）。
     */
    const written = setScopeWikiSyncInConfigFile(name, {
      enabled: true,
      sourceDir: wikiRoot,
      autoBackfill: false,
    });
    if (!written.ok) {
      throw new GovernanceError(
        'SINK_SCOPE_CONFIG_FAILED',
        `写入 wiki 回写配置失败（${written.code}）：${written.error}`,
        { scope: name, configPath: current._configPath },
      );
    }

    try {
      fs.mkdirSync(wikiRoot, { recursive: true });
    } catch (err) {
      throw new GovernanceError(
        'SINK_WIKI_ROOT_INVALID',
        `创建 wiki 根目录失败：${(err as Error).message}`,
        { wikiRoot },
      );
    }

    // strict 模式下这里依赖上面已写入的 config 注册；顺序不可调换
    try {
      ensureScopeDir(name);
    } catch (err) {
      throw new GovernanceError(
        'SINK_SCOPE_CONFIG_FAILED',
        `初始化 scope 目录失败：${(err as Error).message}`,
        { scope: name },
      );
    }

    return { created, repaired, wikiRoot, configPath: written.configPath };
  });
}

// ─── S-02：sink 目标判定（三分支） ───

/** 事件库本身可写 */
export interface SinkTargetEventScope {
  kind: 'event-scope';
  eventScope: string;
  /** 实际写入的库（此处 = 事件库） */
  writeScope: string;
  wikiRoot: string;
  view: null;
  scopeLink: null;
}

/** 自动创建的 `{原库}-wiki` */
export interface SinkTargetSinkScope {
  kind: 'sink-scope';
  eventScope: string;
  writeScope: string;
  wikiRoot: string;
  /** 双库查询视图名；创建失败时 null（不阻塞沉淀，读侧仍有 authScopes 兜底） */
  view: string | null;
  /** AI 可读的关联说明；写入失败时 null */
  scopeLink: { from: string; to: string; description: string } | null;
}

export type SinkTarget = SinkTargetEventScope | SinkTargetSinkScope;

export interface ResolveSinkTargetResult {
  target: SinkTarget;
  created: { scope: boolean; view: boolean; link: boolean };
  /** 非阻塞失败（视图 / 关联链接）：沉淀照跑，卡片展示原因 */
  warnings: string[];
}

export function sinkScopeNameOf(eventScope: string): string {
  return `${eventScope}-wiki`;
}

export function sinkViewNameOf(eventScope: string): string {
  return `${eventScope}-wiki-view`;
}

export function sinkDescriptionOf(eventScope: string, sinkScope: string): string {
  return `AI 沉淀专用库：存放 ${eventScope} 的事件结论；查询时与 ${eventScope} 一起用（勿手动编辑）`;
}

/**
 * 解析沉淀落点（**唯一入口**）。
 *
 * 三分支（顺序不可调换）：
 *   ① 事件库已有可用 wiki 回写 → 直接写事件库（不建库、不建视图）；
 *   ② registry 里已有该事件库的 sink 库 → 复用（顺手修复被手改坏的 wikiSync）；
 *   ③ 都没有 → 自动建 `{原库}-wiki` + 开回写 + 登记 + 关联链接 + 视图。
 *
 * 同名库但**不在 registry** → `SINK_SCOPE_NAME_CONFLICT`（不劫持用户的库）。
 * `opts.create=false` 时分支 ③ 直接 `SINK_SCOPE_NOT_WRITABLE`（只读探测不产生副作用）。
 */
export async function resolveSinkTarget(
  config: KiConfig,
  eventScope: string,
  opts?: { create?: boolean; now?: number },
): Promise<ResolveSinkTargetResult> {
  const root = resolveWikiRootDir(eventScope);
  if (root.dir) {
    return {
      target: { kind: 'event-scope', eventScope, writeScope: eventScope, wikiRoot: root.dir, view: null, scopeLink: null },
      created: { scope: false, view: false, link: false },
      warnings: [],
    };
  }

  /*
   * R4：显式开了回写却解析不出目录 —— 配置坏了。
   * **不能**当成「未配置」去自动建 sink 库：那会把一个配置错误悄悄变成「另建一个库」，
   * 用户永远不知道事件库本该可写，也不知道为什么文档跑到别的库里去了。
   */
  const explicit = getScopeWikiSync(config, eventScope);
  if (explicit && explicit.enabled !== false) {
    throw new GovernanceError(
      'SINK_SCOPE_NOT_WRITABLE',
      `知识库「${eventScope}」的 wiki 回写已开启但解析不出可用目录（sourceDir 缺失或非法）；`
      + '请先修正配置，AI 沉淀不会自动另建库来掩盖它',
      { eventScope, wikiSync: explicit },
    );
  }

  if (opts?.create !== true) {
    throw new GovernanceError(
      'SINK_SCOPE_NOT_WRITABLE',
      `知识库「${eventScope}」未配置可用的 wiki 回写目录，且未允许自动建沉淀库`,
      { eventScope },
    );
  }

  const sinkScope = sinkScopeNameOf(eventScope);
  const registry = readSinkRegistry(config);
  const existing = registry[eventScope];
  const warnings: string[] = [];

  let wikiRoot: string;
  let scopeCreated = false;

  if (existing) {
    // ② 复用：配置可能被手改成 enabled:false / sourceDir 漂移，这里顺手治好
    wikiRoot = existing.wikiRoot || path.join(resolveWikiSinkRootDir(config), sinkScope);
    const ensured = await ensureScopeWithWikiSync(sinkScope, wikiRoot);
    scopeCreated = ensured.created || ensured.repaired;
  } else {
    // ③ 先判冲突再建库：`ensureScopeWithWikiSync` 会写 config，一旦写进去就"已被占用"了
    const taken = listAllScopes().includes(sinkScope)
      || Object.prototype.hasOwnProperty.call(config.scopes, sinkScope);
    if (taken) {
      throw new GovernanceError(
        'SINK_SCOPE_NAME_CONFLICT',
        `知识库「${sinkScope}」已存在但不在 AI 沉淀登记中；为避免劫持你的库，已中止。请改名或手动配置 wiki 回写`,
        { eventScope, sinkScope },
      );
    }
    wikiRoot = path.join(resolveWikiSinkRootDir(config), sinkScope);
    const ensured = await ensureScopeWithWikiSync(sinkScope, wikiRoot);
    scopeCreated = ensured.created || ensured.repaired;
  }

  const view = sinkViewNameOf(eventScope);
  const description = sinkDescriptionOf(eventScope, sinkScope);

  // 视图：失败不阻塞（读侧 authScopes 仍可双库查询）
  let viewCreated = false;
  try {
    const views = readViews(config);
    if (views[view] === undefined) {
      createView(config, view, [eventScope, sinkScope], { createdBy: 'ai-sink' });
      viewCreated = true;
    } else {
      updateView(config, view, (members) => {
        const next = [...members];
        if (!next.includes(eventScope)) next.push(eventScope);
        if (!next.includes(sinkScope)) next.push(sinkScope);
        return next.length === members.length ? null : next;
      }, { updatedBy: 'ai-sink' });
    }
  } catch (err) {
    warnings.push(`视图「${view}」创建/更新失败（不阻塞沉淀）：${(err as Error).message}`);
  }

  // 关联链接：AI 可读的「这两个库该一起查」；失败同样不阻塞
  let linkCreated = false;
  let scopeLink: { from: string; to: string; description: string } | null = null;
  try {
    const link = await ensureScopeLink({ eventScope, sinkScope, description });
    linkCreated = link.created;
    scopeLink = { from: link.from, to: link.to, description: link.description };
    if (link.warning) warnings.push(link.warning);
  } catch (err) {
    warnings.push(`写入关联链接失败（不阻塞沉淀）：${(err as Error).message}`);
  }

  const record = await upsertSinkRecord(
    { eventScope, sinkScope, view, wikiRoot, description },
    { config, now: opts?.now ?? Date.now() },
  );

  return {
    target: {
      kind: 'sink-scope',
      eventScope,
      writeScope: sinkScope,
      wikiRoot: record.wikiRoot,
      view: viewCreated || readViewsSafe(config)[view] !== undefined ? view : null,
      scopeLink,
    },
    created: { scope: scopeCreated, view: viewCreated, link: linkCreated },
    warnings,
  };
}

/** 读视图表（失败返回空表，仅用于判断视图是否真的存在） */
function readViewsSafe(config: KiConfig): Record<string, unknown> {
  try {
    return readViews(config) as unknown as Record<string, unknown>;
  } catch {
    return {};
  }
}

/**
 * 幂等写入 `analysis.scopeLinks` 的一条边。
 *
 * 与设置页保存**共用一把配置锁**：两边都是整份读写，不串行会互相覆盖
 * （表现为「刚保存的提示词被回滚」或「关联库凭空消失」）。
 * `analysis` 域缺失（老配置）时补一个空域 —— 与 `readPromptConfig` 的兜底口径一致。
 */
async function ensureScopeLink(args: {
  eventScope: string;
  sinkScope: string;
  description: string;
}): Promise<{ from: string; to: string; description: string; created: boolean; warning?: string }> {
  const cfg = loadConfig();
  return withConfigLock(configLockKey(cfg._configPath), async () => {
    const currentCfg = loadConfig();
    const prompt = readPromptConfig(currentCfg).config;
    const analysis = prompt.analysis;
    if (!analysis) {
      return {
        from: args.eventScope,
        to: args.sinkScope,
        description: args.description,
        created: false,
        warning: '提示词配置缺少 analysis 域，已跳过关联链接写入',
      };
    }
    const links: ScopeLink[] = analysis.scopeLinks ?? [];
    const idx = links.findIndex((l) => l.from === args.eventScope && l.to === args.sinkScope);
    const entry: ScopeLink = {
      from: args.eventScope,
      to: args.sinkScope,
      description: args.description,
      at: new Date().toISOString(),
    };
    if (idx >= 0 && links[idx]!.description === args.description) {
      return { ...entry, created: false };
    }
    const next = idx >= 0 ? links.map((l, i) => (i === idx ? entry : l)) : [...links, entry];
    savePromptConfig(currentCfg, { ...prompt, analysis: { ...analysis, scopeLinks: next } });
    return { ...entry, created: idx < 0 };
  });
}
