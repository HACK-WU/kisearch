/**
 * LlmGateNotice —— 「LLM 未配置」统一提示组件（REQ-20261224-002）
 *
 * 文案统一为「LLM 未配置，AI 功能无法使用」，并提供「去配置模型」入口跳
 * 「AI 设置 → AI 资源」（`?cap=shared`），回来后能回到来源页（来源就是设置页自身时不带 `from`，
 * 避免 from 嵌套）。
 *
 * 订阅边界：`llmReady` 未传时才挂载自取状态的子组件去订阅 `useLlmAvailability`；传了 `llmReady`
 * 时直接走纯展示分支，不额外订阅查询/注册事件（已由父级统一取状态的场景零冗余订阅）。
 * 已配置时返回 null 不占高度。外部事件 → 缓存失效同步由 `App.tsx` 根部的 `subscribeLlmConfigSync` 统一负责。
 */

import { Link, useLocation } from 'react-router-dom';

import { useAuth } from '@/lib/authContext';
import { LLM_GATE_HINT } from '@/lib/aiSettingsUrl';
import { llmConfigHref, useLlmAvailability } from '@/lib/llmAvailability';

export interface LlmGateNoticeProps {
  /** 外部已判好的 llmReady；不传则内部自取 */
  llmReady?: boolean;
  /** 紧凑模式（用于卡片 / 抽屉内部，缩小上下间距） */
  compact?: boolean;
}

export function LlmGateNotice(props: LlmGateNoticeProps): JSX.Element {
  if (props.llmReady !== undefined) {
    return <LlmGateNoticeView llmReady={props.llmReady} compact={props.compact} />;
  }
  return <LlmGateNoticeWithQuery compact={props.compact} />;
}

function LlmGateNoticeWithQuery(props: { compact?: boolean }): JSX.Element {
  const { llmReady } = useLlmAvailability();
  return <LlmGateNoticeView llmReady={llmReady} compact={props.compact} />;
}

function LlmGateNoticeView(props: { llmReady: boolean; compact?: boolean }): JSX.Element | null {
  const { can } = useAuth();
  const location = useLocation();
  if (props.llmReady) return null;

  const canWrite = can('ops.write');
  const to = llmConfigHref(location.pathname, location.search);

  return (
    <div className={`ki-llm-gate${props.compact ? ' ki-llm-gate--compact' : ''}`} role="status">
      <span className="ki-llm-gate__text">
        <b>{LLM_GATE_HINT}</b>
        {!canWrite ? '（当前账号为只读，需管理员配置模型）' : ''}
      </span>
      {canWrite ? <Link className="ki-llm-gate__link" to={to}>去配置模型</Link> : null}
    </div>
  );
}
