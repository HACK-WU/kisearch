/**
 * useLlmAvailability —— 全站共享的「LLM 是否已配置」查询 Hook（REQ-20261224-002）
 *
 * 数据源（唯一）：`GET /api/chat/config`（后端 `resolveLlmStatus().enabled`，底层 `resolveEffectiveLlm`：
 * 界面启用模型 → `config.yaml` 的 `llm` 段）。前端绝不自行拼 `models` / `activeModelId` 判配置。
 *
 * 复用口径：直接挂到 react-query 既有 `['chatConfig']` 缓存上（`ModuleDrawer` / `DocumentEditor` /
 * `ResourcesPage` 本就用这个 key）——同 key 自动去重与共享缓存，不另造 Context / 轮询 / store。
 *
 * 三条状态口径（与已确认预期一致）：
 *  1. `llmReady` 只反映「模型已配置」（`enabled`），**不含** `ackRequired`（未确认知识库外发沿用对话内确认引导）；
 *  2. **未知态 fail-open**：首次请求 pending、请求失败或未返回 `data` 时按可用（`llmReady=true`）处理，
 *     不因配置查询接口故障把全站开关误锁成关（后端运行时门禁仍会兜底拦截）；
 *  3. **缓存同步**：AI 设置页保存模型后只发 `CHAT_CONFIG_SAVED_EVENT`（原先只刷 `ChatPanel` 私有 state）。
 *     由 `subscribeLlmConfigSync(queryClient)` 在应用根部（`App.tsx`）**挂载一次**监听并
 *     `invalidateQueries(['chatConfig'])` —— 所有 Hook 消费方共享同一缓存同步刷新，顺带修复既有三处缓存陈旧，
 *     且避免多实例各挂 listener 导致保存一次发出 N 个重拉请求。跨标签页 / 外部改 config.yaml 由 `staleTime` +
 *     默认 `refetchOnMount` 在切页挂载时后台纠偏（不开启全局 `refetchOnWindowFocus`）。
 */

import { useQuery } from '@tanstack/react-query';
import type { QueryClient } from '@tanstack/react-query';

import { getChatConfig } from '@/api/chatApi';
import type { ChatConfigOk } from '@/api/chatContract';
import { onChatConfigSaved } from '@/lib/chatConfigEvents';
import { aiSettingsHref, isAiSettingsPath, resolveAiSettingsBack } from '@/lib/aiSettingsUrl';

export const CHAT_CONFIG_QUERY_KEY = ['chatConfig'] as const;

export interface LlmAvailability {
  /** 模型是否已配置（未知态 / 接口失败时 fail-open 为 true） */
  llmReady: boolean;
  /** 是否需先确认知识库内容外发（`ackRequired`；与 llmReady 正交） */
  ackRequired: boolean;
}

/** 「去配置模型」链接：落「AI 设置 → AI 资源」；设置页内切换分组时保留既有合法 from（防返回丢失来源），其余防 from 套 from 与开放重定向 */
export function llmConfigHref(pathname: string, search: string): string {
  if (isAiSettingsPath(pathname)) {
    const inherited = new URLSearchParams(search).get('from');
    return inherited && resolveAiSettingsBack(inherited) === inherited
      ? aiSettingsHref({ cap: 'shared', from: inherited })
      : aiSettingsHref({ cap: 'shared' });
  }
  if (!pathname.startsWith('/') || pathname.startsWith('//')) return aiSettingsHref({ cap: 'shared' });
  return aiSettingsHref({ cap: 'shared', from: `${pathname}${search}` });
}

export function computeLlmAvailability(data: ChatConfigOk | undefined): LlmAvailability {
  return {
    llmReady: data ? data.enabled !== false : true,
    ackRequired: data ? data.ackRequired === true : false,
  };
}

/** 在应用根部订阅一次「配置已保存」事件，失效 `['chatConfig']` 缓存；返回卸载清理函数 */
export function subscribeLlmConfigSync(queryClient: QueryClient): () => void {
  return onChatConfigSaved(() => {
    void queryClient.invalidateQueries({ queryKey: CHAT_CONFIG_QUERY_KEY });
  });
}

export function useLlmAvailability(): LlmAvailability {
  const query = useQuery({
    queryKey: CHAT_CONFIG_QUERY_KEY,
    queryFn: getChatConfig,
    retry: false,
    staleTime: 5_000,
  });

  return computeLlmAvailability(query.data);
}
