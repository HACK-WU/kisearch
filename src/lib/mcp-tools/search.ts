import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { executeSearch } from '../../search.js';
import { withTimeout, TOOL_TIMEOUT } from './util.js';
import { timeoutSecondsToMs } from '../query-timeout.js';
import { loadConfig } from '../config.js';
import { maybeGcRules } from '../rules/index.js';
import { buildRulesPayload, scopesFromSearchResult } from './rules-payload.js';
import { markToolsCalled, shouldReturnRules } from '../rules/return-policy.js';

export function registerSearchTool(server: McpServer, opts?: { readOnly?: boolean }): void {
  server.tool(
    'ki_search',
    '语义检索知识库内容（按意思找相似片段，适合不知落在哪一篇时）；'
    + '默认同时检索 wiki 文档与记忆（结果分区：results=wiki，memories=记忆，各含 title/锚点/正文），'
    + '可用 source 只搜其一；'
    + '默认不随结果返回项目规则：若本会话还没拿到过该库规则，首次调用请把 include_rules 设为 true'
    + '（同一知识库静默超过 10 分钟后，服务端会自动返回一次，无需手动开启）；'
    + '已知确切 Group / Relation 名、要读完整原文时改用 ki_group_list + ki_get_module_info；'
    + '若还不知道该搜什么词、需要先确定「该读哪些文档」，改用 ki_recall',
    {
      scope: z.string().optional().default('default').describe('知识库名或视图名（多个用逗号分隔聚合检索，视图会自动展开为成员库；结果统一排序并按来源库标注；省略则用 default；strict 模式下必须传且须在白名单内）。库名不存在（尚未导入）时会直接报错（单库）或写入 skipped（多库），不会静默返回空结果'),
      query: z.string().describe('自然语言查询文本'),
      limit: z.number().int().positive().optional().default(10).describe('返回条数上限（整次检索最多返回的文档数；未传 tags 时内部按 tag 取候选，最终仍按该值截断；引擎单次候选上限 1000）'),
      threshold: z.number().min(0).max(1).optional().describe(
        '分数下限：低于该值的结果直接丢弃（0 或省略 = 不过滤，只过滤不排序）。'
        + '单库建议 0.02~0.03，多库 / 视图建议 0.6~0.8（两者量级不同，勿混用）；'
        + '全文模式与降级检索下不生效。',
      ),
      tags: z.string().optional().describe('过滤标签（不传则不过滤，搜索全部文档；多个用逗号分隔，OR 组合）。用 ki_tag_list 查看可用 tag'),
      timeout: z.number().positive().max(60).optional().describe('查询 embedding 超时（秒，最大 60；未传则使用配置值）'),
      include_original: z.boolean().optional().default(false).describe('是否返回 local KB 文件级完整原文（默认 false）；fulltext 模式即使关闭也会返回最多 3 个原文命中片段、行号区间、matchCount、matchCountComplete 和 totalLines。chunk fallback 无法可靠映射，或候选池饱和且仍可能有额外 fallback 区域时，matchCount 是已确认下界，matchCountComplete=false'),
      include_rules: z.boolean().optional().default(false).describe('是否随结果返回当前 scope 的项目规则（默认 false）。本会话首次调用 / 从未获取过规则时请设为 true；同一知识库距上次调用超过 10 分钟时服务端会自动返回一次，无需手动开启'),
      mode: z.enum(['hybrid', 'fulltext']).optional().default('hybrid').describe('检索模式：hybrid=语义+全文（默认，可能调用 embedding）；fulltext=仅全文，不调用 embedding'),
      semantic_bonus: z.number().min(0).max(1).optional().describe('语义补充系数（仅 calibrated-semantic 生效，默认 0.1）。越大语义越主导'),
      ranking: z.enum(['semantic-similarity', 'semantic-fts-dominant', 'semantic-fts-boost', 'weighted', 'dynamic-ratio', 'semantic-first', 'calibrated-semantic', 'calibrated-adaptive']).optional().describe('多库（视图）排序算法，默认 semantic-similarity（绝对相似度 + 字面加成）。semantic-fts-dominant=字面线性主导、semantic-fts-boost=字面强命中跳级，均为对比用，验证后会收敛为一个'),
      source: z.enum(['all', 'wiki', 'memory']).optional().default('all').describe('检索来源：all=wiki+记忆（默认，结果分区返回）、wiki=只搜 wiki 文档、memory=只搜记忆。source=wiki 时 memories 不返回；source=memory 时 results 为空数组'),
      memory_limit: z.number().int().min(1).max(20).optional().describe('记忆分区返回条数上限（1~20，默认 5）；仅 source=all/memory 生效；与 limit（wiki 分区上限）互不占用'),
    },
    async (args) => {
      /**
       * 计时起点（REQ-20261202-002 R3）：`withTimeout` 抛出的超时、以及进 `executeSearch`
       * 之前就失败的情况都不带 `durationMs` —— 前端只能改用自己计时，并在文案里标「含网络」。
       * 这里兜一层，让「工具超时」也带一个真实的服务端侧耗时。
       */
      const startedAt = performance.now();
      try {
        const result = await withTimeout(
          executeSearch({
            scope: args.scope,
            query: args.query,
            limit: args.limit,
            threshold: args.threshold,
            tags: args.tags,
            timeoutMs: args.timeout === undefined ? undefined : timeoutSecondsToMs(args.timeout),
            includeOriginal: args.include_original,
            mode: args.mode,
            ranking: args.ranking,
            semanticBonus: args.semantic_bonus,
            source: args.source,
            memoryLimit: args.memory_limit,
          }),
          TOOL_TIMEOUT.WRITE,
          'ki_search'
        );
        if (!result.ok) {
          return {
            isError: true,
            content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
          };
        }

        /*
         * S-02 / 2026-11-30：规则默认不返回（include_rules 默认 false）。
         * 兜底：同一 scope 距上次任一工具成功调用 > 10 分钟（或从无记录）→ 自动返回。
         * 计时必须在判定之后刷新，否则本次就被自己刷成「新鲜」。
         * 只读 Token 只做过滤、不触发 GC；规则加载失败不影响检索结果。
         */
        const scopes = scopesFromSearchResult(result as { scopes?: unknown; scope?: unknown });
        const include = shouldReturnRules(scopes, args.include_rules === true);
        if (scopes.length > 0) markToolsCalled(scopes);

        let payload: unknown = result;
        try {
          const config = loadConfig();
          if (opts?.readOnly !== true && scopes.length > 0) maybeGcRules(config, scopes);
          if (include) {
            const rules = buildRulesPayload(config, scopes);
            if (rules) payload = { ...result, rules };
          }
        } catch {
          /* 规则加载失败不影响检索结果 */
        }

        return {
          content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
        };
      } catch (err) {
        return searchToolFailurePayload(err as Error & { code?: string }, startedAt);
      }
    }
  );
}

/**
 * 组装 `ki_search` 异常出口的返回体（REQ-20261202-002 B1）。
 *
 * 抽成独立函数是为了能直测：zod 参数校验失败会在**进入 handler 之前**被 SDK 拒绝
 * （`MCP error -32602`），根本走不到 catch —— 想验证"catch 回 JSON"只能直接调它。
 *
 * ★ 必须回 JSON：Web 端 `callOnce` 只尝试 `JSON.parse`，解析失败就把字符串原样当结果，
 *   于是 `res.results` 是 undefined，页面显示「未找到相关内容 / 0 条结果」。
 *   **工具超时会被伪装成「库里没有内容」**，用户只会反复换关键词重试。
 * ★ `durationMs` 也带上：超时到 60s 才失败，这个数字是用户唯一的诊断依据。
 */
export function searchToolFailurePayload(
  err: Error & { code?: string },
  startedAt: number,
): { isError: true; content: { type: 'text'; text: string }[] } {
  const payload = {
    ok: false,
    error: err.message,
    ...(err.code ? { code: err.code } : {}),
    durationMs: Math.max(1, Math.round(performance.now() - startedAt)),
  };
  return {
    isError: true,
    content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
  };
}
