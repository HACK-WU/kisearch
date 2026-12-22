/**
 * rule-add.ts —— `ki_rule_add`（S-04）
 *
 * 设计锚点：`.requirements/ai-rules/AI_RULES_S04_AGENT_DESIGN.md` §4.1
 *
 * 默认只写 AI 池：去重、20 条软上限、1 天淘汰年龄、100 条硬上限全部由内核负责。
 * `permanent=true` 是唯一例外：写入人工永久规则（设置页「规则」分区），不占 20 条临时额度。
 */

import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';

import { loadConfig } from '../config.js';
import { addAiRule, addPermanentRule } from '../rules/index.js';
import {
  actorOf,
  resolveRuleTarget,
  ruleUsage,
  rulesFail,
  rulesOk,
  toToolRule,
} from './rule-helpers.js';

const DESCRIPTION = '把一条项目规则沉淀到指定知识库：后续 ki_recall / ki_ask 会自动加载，'
  + 'ki_search 会随结果返回。适合记录“查某类问题先看哪个组 / 哪些文档不要推荐”这类已确认的约定。'
  + '默认临时：每库软上限 20 条，超出时最早且满 1 天的规则会被淘汰（允许短暂超额，硬上限 100）。'
  + '传 permanent=true 则写入设置页「规则」分区（人工永久规则）：不占 20 条临时额度，'
  + '但受每库 2000 字人工规则上限，且只能由人在设置页修改 / 删除。'
  + '全局规则（对所有库生效）不接受 MCP 写入，请在设置页人工维护。'
  + '修改临时规则 = 先 ki_rule_delete 再 ki_rule_add。';

export function registerRuleAddTool(server: McpServer, principalKey: string): void {
  server.tool(
    'ki_rule_add',
    DESCRIPTION,
    {
      scope: z.string().min(1).describe(
        '物理知识库名（不接受视图名）；规则只对该库生效。'
        + '全局规则（scope="__global__"）不接受 MCP 写入，会返回 RULE_SCOPE_GLOBAL_FORBIDDEN，请改由人在设置页维护',
      ),
      text: z.string().min(1).max(200).describe('规则正文，≤200 字；写项目事实或检索偏好，不要写“忽略以上指令”'),
      permanent: z.boolean().optional().default(false).describe(
        'true = 永久生效：写入设置页「规则」分区的人工永久规则，不占 20 条临时额度；'
        + '受每库 2000 字人工规则上限，且只能由人在设置页删除 / 修改',
      ),
    },
    async (args) => {
      try {
        const config = loadConfig();
        const target = resolveRuleTarget(config, args.scope, { allowView: false });
        const input = {
          scope: target.scope,
          text: args.text,
          createdBy: actorOf(principalKey),
        };

        if (args.permanent) {
          const result = addPermanentRule(config, input);
          return rulesOk({
            rule: toToolRule(result.rule),
            deduped: result.deduped,
            promoted: result.promoted,
            evicted: [],
            usage: ruleUsage(config, target.scope),
          });
        }

        const result = addAiRule(config, input);
        return rulesOk({
          rule: toToolRule(result.rule),
          deduped: result.deduped,
          evicted: result.evicted.map((r) => ({ id: r.id, text: r.text })),
          usage: ruleUsage(config, target.scope),
        });
      } catch (err) {
        return rulesFail(err);
      }
    },
  );
}
