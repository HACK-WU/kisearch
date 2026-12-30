/**
 * mcp-server-factory.ts —— MCP Server 装配（按会话授权注册哪些工具）。
 *
 * 从 `src/mcp-server.ts` 抽出的原因：该文件末尾有 `startMcpServer()` 入口副作用，
 * 任何 import 它的单测都会真的把服务跑起来；装配逻辑独立成模块后可直接白盒验证
 * 「只读会话到底注册了哪几个工具」。
 */

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';

import { registerGroupListTool } from './mcp-tools/group-list.js';
import { registerGetModuleInfoTool } from './mcp-tools/get-module-info.js';
import { registerSyncRelationTool } from './mcp-tools/sync-relation.js';
import { registerEditRelationTool } from './mcp-tools/edit-relation.js';
import { registerBulkSyncRelationTool } from './mcp-tools/bulk-sync-relation.js';
import { registerGroupTools } from './mcp-tools/group.js';
import { registerSearchTool } from './mcp-tools/search.js';
import { registerRuleListTool } from './mcp-tools/rule-list.js';
import { registerRuleAddTool } from './mcp-tools/rule-add.js';
import { registerRuleDeleteTool } from './mcp-tools/rule-delete.js';
import { registerStoreTool } from './mcp-tools/store.js';
import { registerBulkStoreTool } from './mcp-tools/bulk-store.js';
import { registerDeleteRelationTool } from './mcp-tools/delete-relation.js';
import { registerMemoryTool } from './mcp-tools/memory.js';
import { registerScopeListTool } from './mcp-tools/scope-list.js';
import { registerViewListTool } from './mcp-tools/view-list.js';
import { registerTagListTool } from './mcp-tools/tag-list.js';
import { registerLifecycleListTool } from './mcp-tools/lifecycle-list.js';
import { registerEventListTool } from './mcp-tools/event-list.js';
import { registerEventTypeListTool } from './mcp-tools/event-type-list.js';
import { registerEventGetTool } from './mcp-tools/event-get.js';
import { registerEventCreateTool } from './mcp-tools/event-create.js';
import { registerEventDeleteTool } from './mcp-tools/event-delete.js';
/** 事件编辑（2026-11-23 · REQ-20261123-009）：docs / refs / set_stage / 上传结论 / 改描述 合并为一个工具 */
import { registerEventEditTool } from './mcp-tools/event-edit.js';
/** 事件附属记录（REQ-20261215-003）：提交记录 / Issue 上报、修改、删除 */
import { registerEventRecordTool } from './mcp-tools/event-record.js';
import { registerDocBlockTool } from './mcp-tools/doc-block.js';
import { registerAskTool } from './mcp-tools/ask.js';
import { registerRecallTool } from './mcp-tools/recall.js';
import { READ_ONLY_INSTRUCTIONS } from './mcp-tools/tool-access.js';
import { readKiVersion } from './version-guard.js';
import { SERVICE_NAME } from './constants.js';
import type { TokenAuth } from './mcp-token.js';

/**
 * 构建一个 kisearch McpServer 并按会话授权注册工具。
 * stdio 与 HTTP 传输复用同一工厂：HTTP 模式下每个会话新建一个实例，
 * daemon 进程内按 scope 复用 Collection engine，并由 coordinator 统一调度。
 *
 * @param auth 会话授权（null = 免鉴权，如本机 stdio / 回环 HTTP）；只读会话只注册读工具，
 *   并通过 MCP `instructions` 告知客户端「当前为只读」，避免 AI 只能靠猜为什么没有写入工具。
 */
export function buildKiMcpServer(auth: TokenAuth | null = null): McpServer {
  const readOnly = auth?.readOnly === true;
  const authScopes = auth ? auth.scopes : null;
  const server = new McpServer(
    {
      name: SERVICE_NAME,
      version: readKiVersion(),
    },
    readOnly ? { instructions: READ_ONLY_INSTRUCTIONS } : undefined,
  );
  // ── 读工具（12 个）：只读会话同样注册 ──
  // ⚠️ 新增读工具时同步加入 mcp-tools/tool-access.ts::READ_ONLY_TOOL_NAMES，
  //    否则只读 Token 看不见它（方向安全，但功能缺失）。
  registerSearchTool(server, { readOnly });
  registerRuleListTool(server);
  registerGetModuleInfoTool(server);
  /*
   * `ki_get_image` 已**不在对外 MCP 面注册**（2026-11-25）：
   * 该通道 2026-11-24 起只回清单与取件链接（MCP 客户端不渲染 image content），
   * 取件由 `ki-client asset get` 承担，故整个工具从 `/mcp` 移除。
   * ⚠️ 内部对话面（`chat/mcp-tool-registry.ts`）与事件分析面
   * （`events/analysis-runner.ts`）的同名工具**仍然存在**且返回真图片 ——
   * 它们直接调 `asset-image.ts::executeGetImage`，不走本工厂，与本行无关。
   */
  registerGroupListTool(server);
  registerScopeListTool(server, authScopes);
  registerViewListTool(server, authScopes);
  registerTagListTool(server);
  registerLifecycleListTool(server);
  registerEventListTool(server);
  registerEventTypeListTool(server);
  /** `ki_event_get`（2026-11-18）：list 用来找、get 用来读；过程与候选正文不返回，见 event-detail.ts 文件头 */
  registerEventGetTool(server);
  /**
   * `ki_recall`（REQ-20261118-004）：任务前上下文预取。
   *
   * **放在只读块**：产出只有文档清单与判断、不写任何数据，产品判定「它本来就是只读」，
   * 故只读 Token 也能看见并调用（已从 `MODEL_CONSUMING_TOOL_NAMES` 移出）。
   * 虽然内部会跑模型，但代价（模型额度 + 内容外发）已由产品确认接受（S-02 D-02-3）。
   */
  registerRecallTool(server, auth?.id ?? 'local', { readOnly });
  // ── 写工具（14 个）：只读会话**不注册** ⇒ tools/list 不出现（用户诉求「不显示」）──
  // ⚠️ 新增写工具必须放在本块内，否则会暴露给只读 Token；
  //    tools/call 侧另有一道白名单拦截（mcp-http.ts::findReadOnlyViolation）兜住缓存/构造调用。
  if (!readOnly) {
    // 会话事件关联的公共入口：`auth === null`（本地 stdio/免鉴权）与「无 token id 的全权身份」
    // 走库级 consent 路径，其余按 token 身份；两者都必须先过 scope 授权（本地免鉴权不限）。
    const sessionScopeAllowed = (scope: string) => !auth || auth.scopes.includes('all') || auth.scopes.includes(scope);
    const linkSessionThreads = async (
      scope: string,
      eventId: string,
      threadIds: string[],
      role: 'task' | 'side' | 'reference',
      origin: boolean,
    ): Promise<boolean> => {
      if (!sessionScopeAllowed(scope)) return false;
      if (auth?.id) {
        const { linkThreads } = await import('./session-memory/domain.js');
        return await linkThreads(scope, auth.id, eventId, threadIds, role, origin);
      }
      const { linkThreadsScope } = await import('./session-memory/domain.js');
      return await linkThreadsScope(scope, eventId, threadIds, role, origin);
    };
    const unlinkSessionThreads = async (
      scope: string,
      eventId: string,
      threadIds?: string[],
    ): Promise<number | null> => {
      if (!sessionScopeAllowed(scope)) return null;
      if (auth?.id) {
        const { unlinkThreads } = await import('./session-memory/domain.js');
        return await unlinkThreads(scope, auth.id, eventId, threadIds);
      }
      const { unlinkThreadsScope } = await import('./session-memory/domain.js');
      return await unlinkThreadsScope(scope, eventId, threadIds);
    };
    // 事件 CRUD（REQ-20261116-004）
    registerEventCreateTool(server, authScopes, {
      linkOrigin: async ({ scope, eventId, origin, threadIds }) => (await linkSessionThreads(
        scope, eventId, threadIds ?? [origin.threadId], 'side', true,
      ) ? 'linked' : 'unmatched'),
    });
    registerEventDeleteTool(server);
    /*
     * 事件编辑（2026-11-23 · REQ-20261123-009）：原 `ki_event_docs` / `ki_event_refs` /
     * `ki_event_set_stage` 三工具已合并为 `ki_event_edit`（单值 action）。旧名不保留别名——
     * 双份维护会让模型在旧名与新名之间随机选，排查时更难定位。
     */
    registerEventEditTool(server, {
      // 会话关联（REQ-20261228-001 · R3）：用当前 token 身份追加 / 解除，与 ki_event_create 的 linkOrigin 同口径
      linkThreads: ({ scope, eventId, threadIds, role }) =>
        linkSessionThreads(scope, eventId, threadIds, role, false),
      unlinkThreads: ({ scope, eventId, threadIds }) =>
        unlinkSessionThreads(scope, eventId, threadIds),
      tokenId: auth?.id ?? null,
      hasAuth: auth !== null,
    });
    registerEventRecordTool(server);
    registerSyncRelationTool(server);
    registerEditRelationTool(server);
    registerBulkSyncRelationTool(server);
    /**
     * 文档屏蔽（REQ-20261210-002）：**只屏蔽**，不提供解除/已屏蔽列表——
     * 解除只在 Web「分类」页由人工完成（屏蔽后的文档对 Agent 不可见，工具无法再定位）。
     */
    registerDocBlockTool(server);
    registerGroupTools(server);
    registerStoreTool(server);
    registerBulkStoreTool(server);
    registerDeleteRelationTool(server);
    // 记忆增删改（REQ-20261225-003 · S-02）：写入成功返回记忆页深链
    registerMemoryTool(server);

    // AI 规则写工具（S-04）：只写 AI 池，人工规则只能走设置页
    registerRuleAddTool(server, auth?.id ?? 'local');
    registerRuleDeleteTool(server, auth?.id ?? 'local');

    // ── 模型消耗型工具（REQ-20261113-001）：只读会话**不注册** ──
    // ⚠️ 它**不是写工具**（对库只做只读检索），但会消耗上游 LLM 额度并外发知识库内容，
    //    所以按"只读 Token 不可用"处理 —— 与写工具同块，理由是准入相同而非语义相同。
    //    注意读白名单方向：`ki_ask` 不在 READ_ONLY_TOOL_NAMES，只读会话看不见它也调不动
    //    （tools/call 侧另有 mcp-http 的模型消耗型闸门兜住缓存/构造调用）。
    registerAskTool(server, auth?.id ?? 'local', authScopes);
  }
  return server;
}
