/**
 * context-bundle.ts —— 「scope 注入上下文」的唯一装配点（REQ-20261222-002 · S-01）
 *
 * ═══ 它解决什么 ═══
 * `ki-client context`（/open/v1/context）与 AI 资源页「上下文注入预览」都要拿到
 * 「某个物理库的注入上下文」。四处各自拼文本必然漂移 —— 本模块把首部 scope 声明 + 五块拼装收敛成一份：
 *   0. 当前知识库（恒非空首块）        buildScopeBlock
 *   1. 规则（含 `__global__`）        loadRulesForScopes → buildRulesBlock
 *   2. 关联知识库                      resolveScopeLinks → renderScopeLinksBlock
 *   3. 关联资源目录（仅名字 + 提示）    shared.resources[scope]
 *   4. 最近 24 小时更新的事件          readAllEvents + listTypes（仅 #号/标题/阶段，不含描述）
 *   5. 所属知识视图（成员 → 视图反查）  findViewsForScope
 *
 * ═══ 三条口径（改动前先读）═══
 * 1. **只接受物理库名**（不接受视图名）：调用方负责拒绝视图（`requireScopeAuthorized` /
 *    `rejectIfScopeView`），本模块不展开成员。
 * 2. **不注入 KIAGENTS 摘要**（2026-12-22 用户拍板）：资源目录块只列「资源名 + 可用
 *    ki_ask 查」提示；KIAGENTS.md 正文由 AI 需要时自行 `ki_ask` 取，不塞进启动上下文。
 * 3. **失败方向一律降级为空块**：某块解析异常只让该块为空串，绝不抛（五块都是增强项）。
 *
 * ═══ 空块约定 ═══
 * 空块整段不出现（不输出空标题）—— 与 `buildRulesBlock` / `renderScopeLinksBlock` 一致。
 */

import { loadRulesForScopes } from './rules/lifecycle.js';
import { buildRulesBlock } from './rules/block.js';
import { resolveScopeLinks, renderScopeLinksBlock } from './scope-links.js';
import { readAllEvents, isEventTerminated } from './events/store.js';
import { listTypes } from './events/type-service.js';
import type { EventRecord } from './events/types.js';
import { readViews } from './scope-view.js';
import { buildViews, type ViewInfo } from '../scope.js';
import type { KiConfig } from './config.js';
import {
  readPromptConfig,
  resolveSharedResources,
  type PromptConfig,
  type SharedResourceEntry,
} from './chat/prompt-config.js';
import { filterAuthorizedViews } from './mcp-tools/view-auth.js';

/** 最近事件块的时间窗（毫秒）：只看 24 小时内 `updatedAt` 的事件 */
export const CONTEXT_EVENTS_WINDOW_MS = 24 * 60 * 60 * 1000;

/** 最近事件块最多列几条（超出在块内说明「另有 N 条未列出」） */
export const CONTEXT_EVENTS_INJECT_MAX = 10;

export interface ContextBundleArgs {
  /** 物理库名（不接受视图名；调用方保证已校验） */
  scope: string;
  /** 授权 scope 集合；null = 本机不限权；用于视图反查过滤 */
  authScopes: string[] | null;
  /** 可选的配置快照（省一次读盘） */
  config?: KiConfig;
  /** 可选的 prompt-config 快照 */
  promptConfig?: PromptConfig;
  /** 测试注入：当前时间（毫秒），缺省 Date.now() */
  nowMs?: number;
}

export interface ViewRef {
  view: string;
  members: string[];
}

export interface ContextBundle {
  scope: string;
  /** 首部 scope 声明 + 五块拼接后的纯文本（空块不出现标题） */
  block: string;
  /** 当前 scope 所属视图（按授权过滤后） */
  views: ViewRef[];
  /** 分块原文，便于调用方排查与测试断言（`scope` 为恒非空首块） */
  sections: { scope: string; rules: string; links: string; resources: string; events: string; views: string };
}

/**
 * 「成员 → 所属视图」反查（`findViewsForScope`）。
 *
 * 授权口径复用 `filterAuthorizedViews`（**全有或全无**）：只要有一个成员未授权，
 * 整个视图不出现。遍历授权后的视图清单匹配 `members.includes(scope)`。
 * 失败方向：视图表损坏时返回 `[]`（`buildViews` 内部已降级）。
 */
export function findViewsForScope(args: {
  config: KiConfig;
  scope: string;
  authScopes: string[] | null;
}): ViewRef[] {
  const { config, scope, authScopes } = args;
  let all: ViewInfo[] | undefined;
  try {
    // kbScopes / vectorScopes 仅影响 memberMeta / 健康度，与「是否属于该视图」无关
    all = buildViews(config, new Set(), new Set()).views;
  } catch {
    return [];
  }
  const visible = filterAuthorizedViews(all, authScopes);
  if (visible === undefined) return [];
  return visible
    .filter((v) => v.members.includes(scope))
    .map((v) => ({ view: v.view, members: [...v.members] }))
    .sort((a, b) => a.view.localeCompare(b.view));
}

/**
 * 首部 scope 声明块（恒非空 —— 2026-12-25 用户要求）。
 *
 * 注入文本自身要能回答「当前项目对应的 ki 知识库是哪个」：Web 预览、复制注入文本、
 * `ki-client context --raw` 都不带 Hook 外层的 `<ki-context scope="…">` 标签，库名若只靠
 * 「本库有规则」或「属于某视图」偶然出现就会丢失。空库也注入本块（故 `block` 恒非空）。
 * 清洗：scope 折成单行并剔除控制字符 / 反引号，避免破坏 Markdown 标题与行内代码。
 */
export function buildScopeBlock(scope: string): string {
  const safe = String(scope)
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/`/g, "'")
    .replace(/\s+/g, ' ')
    .trim();
  const name = safe || 'unknown';
  return [
    '## 当前知识库',
    `当前项目对应的 ki 知识库：\`${name}\`（调用 ki_search、ki_recall、ki_ask 时 scope 传 \`${name}\`）`,
  ].join('\n');
}

/** 资源目录块（仅名字 + 提示；不注入 KIAGENTS 摘要 —— 2026-12-22 用户拍板） */
function buildResourcesBlock(args: {
  resources: readonly SharedResourceEntry[];
}): string {
  const { resources } = args;
  if (resources.length === 0) return '';
  const lines: string[] = ['## 关联资源目录', '以下资源目录本地可能没有，ki 上保存有说明，可用 ki_ask 查：'];
  for (const entry of resources) {
    lines.push(`- ${entry.name}：本地可能没有此目录，ki 上保存有说明，可用 ki_ask 查`);
  }
  return lines.join('\n');
}

/**
 * 最近 24 小时更新的事件块（只列 #号 + 标题 + 当前阶段，**不含事件描述**）。
 *
 * 口径（2026-12-23 用户要求）：
 *   · 时间窗按 `updatedAt` 落在 [now - 24h, now]；置顶不参与（与 `updatedAt` 口径一致，见 events/types.ts）；
 *   · 状态取当前阶段名（已收口事件即末位阶段名，如「已关闭」）；已终止事件追加「已终止」；
 *   · 不含 `description` / `expectedEffect`（用户明确不要）；
 *   · 超上限显式告知「另有 N 条未列出」，不静默截断（与 `renderScopeLinksBlock` 同约定）。
 * 失败方向：事件目录不存在 / 读不到 → 空串（不阻断注入）。
 */
export function buildEventsBlock(args: {
  events: readonly EventRecord[];
  typeStageNames: ReadonlyMap<string, string>;
  nowMs: number;
  max?: number;
}): string {
  const { events, typeStageNames, nowMs } = args;
  const max = Math.max(1, args.max ?? CONTEXT_EVENTS_INJECT_MAX);
  const since = nowMs - CONTEXT_EVENTS_WINDOW_MS;
  const recent = events
    .filter((e) => typeof e.updatedAt === 'number' && e.updatedAt >= since && e.updatedAt <= nowMs)
    .sort((a, b) => b.updatedAt - a.updatedAt);
  if (recent.length === 0) return '';

  const shown = recent.slice(0, max);
  const lines = shown.map((e) => {
    // 容错（2026-12-23 审查）：readAllEvents 只校验 id/stageKey，脏记录可能缺 title/shortId ——
    // 单条缺字段不得让整块抛错（外层 catch 会把整块降级为空串，其余正常事件也跟着消失）。
    const rawTitle = typeof e.title === 'string' ? e.title : '';
    const title = rawTitle.replace(/[\r\n]+/g, ' ').trim();
    const stageName = typeStageNames.get(`${e.typeId}\u0000${e.stageKey}`) ?? e.stageKey;
    const status = isEventTerminated(e) ? `${stageName}·已终止` : stageName;
    const head = typeof e.shortId === 'number' ? `#${e.shortId} ` : '';
    return `- ${head}${title} · ${status}`.trimEnd();
  });
  const out = ['## 最近 24 小时更新的事件', ...lines];
  if (recent.length > shown.length) {
    out.push(`（另有 ${recent.length - shown.length} 条未列出）`);
  }
  return out.join('\n');
}

/** 知识视图块（当前 scope 所属视图；无则空串） */
function buildViewsBlock(scope: string, views: readonly ViewRef[]): string {
  if (views.length === 0) return '';
  const lines = views.map(
    (v) => `- ${scope} 属于视图 ${v.view}（成员：${v.members.join('、')}）`,
  );
  lines.push('', '视图只读，不可作为 ki_ask 的 scope（--scope 传视图名会报错，请改传成员库名）。');
  return ['## 知识视图', ...lines].join('\n');
}

/**
 * 装配某个物理库的注入上下文（首部 scope 声明 + 五块 → 一段文本）。
 *
 * 只做拼装：各块内容来自既有解析器，口径不在本模块重写。
 */
export async function buildContextBundle(args: ContextBundleArgs): Promise<ContextBundle> {
  const { scope, authScopes } = args;
  if (!scope || typeof scope !== 'string') {
    throw new TypeError('buildContextBundle: scope 必须是非空字符串');
  }
  const config = args.config ?? (await import('./config.js')).loadConfig();
  let promptConfig = args.promptConfig;
  if (!promptConfig) {
    try {
      promptConfig = readPromptConfig(config).config;
    } catch {
      promptConfig = undefined;
    }
  }

  // 0. 首部 scope 声明（恒非空；不被任何块降级连带清空）
  const scopeBlock = buildScopeBlock(scope);

  // 1. 规则块（含 __global__）
  let rulesBlock = '';
  try {
    rulesBlock = buildRulesBlock(loadRulesForScopes(config, [scope]));
  } catch {
    rulesBlock = '';
  }

  // 2. 关联知识库块
  let linksBlock = '';
  try {
    linksBlock = renderScopeLinksBlock(
      resolveScopeLinks({ config, effectiveScopes: [scope], authScopes }),
    );
  } catch {
    linksBlock = '';
  }

  // 3. 关联资源目录块（仅名字 + 提示，不注入 KIAGENTS 摘要）
  let resourcesBlock = '';
  try {
    const resources = (resolveSharedResources(promptConfig)[scope] ?? []) as readonly SharedResourceEntry[];
    resourcesBlock = buildResourcesBlock({ resources });
  } catch {
    resourcesBlock = '';
  }

  // 4. 最近 24 小时更新的事件块（只列 #号 + 标题 + 阶段，不含描述）
  let eventsBlock = '';
  try {
    const typeStageNames = new Map<string, string>();
    for (const type of listTypes(scope)) {
      for (const stage of type.stages) typeStageNames.set(`${type.id}\u0000${stage.key}`, stage.name);
    }
    eventsBlock = buildEventsBlock({
      events: readAllEvents(scope),
      typeStageNames,
      nowMs: args.nowMs ?? Date.now(),
    });
  } catch {
    eventsBlock = '';
  }

  // 5. 知识视图块
  let views: ViewRef[] = [];
  try {
    views = findViewsForScope({ config, scope, authScopes });
  } catch {
    views = [];
  }
  const viewsBlock = buildViewsBlock(scope, views);

  const block = [scopeBlock, rulesBlock, linksBlock, resourcesBlock, eventsBlock, viewsBlock]
    .filter((s) => s.trim().length > 0)
    .join('\n\n');

  return {
    scope,
    block,
    views,
    sections: {
      scope: scopeBlock,
      rules: rulesBlock,
      links: linksBlock,
      resources: resourcesBlock,
      events: eventsBlock,
      views: viewsBlock,
    },
  };
}

// 供调用方（S-02/S-05）复用的类型再导出
export type { PromptConfig, SharedResourceEntry };

/** 读取视图表（供 `ContextBundle` 之外需要原始 ViewConfig 的调用方使用） */
export { readViews };
