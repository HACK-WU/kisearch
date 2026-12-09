/**
 * AnalysisStepsList —— AI 执行过程步骤列表（分析 / 沉淀共用）
 *
 * 从 `AiAnalyzePanel` 抽出的过程区主体：折叠头以下的「步骤 → 工具调用 → 思考 → 指标」。
 * 为什么抽：AI 沉淀同样需要展示「第 N 轮探索 / 调了哪些工具 / 返回什么」，
 * 复制一份会让两处的步骤渲染（截断口径、思考截断、指标合并）迟早漂移。
 *
 * 本组件只负责**渲染**（折叠态内部自持）；轮询、liveThinking、结论区仍由调用方决定。
 */
import { useState } from 'react';

import { ThinkingBlock, ToolCallRow, type ToolCallLike } from '../ToolCallRow';
import { StepMetrics } from '../StepMetrics';
import { formatDurationMs } from '@/lib/duration';

/** 与后端 `AnalysisStepRecord` 对齐的最小形状（分析 / 沉淀共用） */
export interface AnalysisStepLike {
  name: string;
  title: string;
  ms: number;
  metrics?: Record<string, unknown>;
  thinking?: string;
  thinkingChars?: number;
  calls?: ToolCallLike[];
  detail?: {
    scopes?: unknown;
    docs?: unknown;
    summary?: unknown;
    /** 工具原始输出（已截断）与原始长度；沉淀/分析过程下钻用 */
    excerpt?: string;
    excerptChars?: number;
  };
}

export function AnalysisStepsList({
  steps,
  emptyHint = '正在读取事件上下文…',
}: {
  steps: readonly AnalysisStepLike[];
  /** 还没有任何步骤时的占位文案 */
  emptyHint?: string;
}): JSX.Element {
  const [openStep, setOpenStep] = useState<number | null>(null);

  if (steps.length === 0) {
    return <p className="gov-hint" style={{ padding: '10px 12px' }}>{emptyHint}</p>;
  }

  return (
    <ol className="gov-ai-proc__steps">
      {steps.map((step, i) => {
        const expandable = step.detail !== undefined || Object.keys(step.metrics ?? {}).length > 0;
        const expanded = openStep === i;
        const excerpt = typeof step.detail?.excerpt === 'string' ? step.detail.excerpt : '';
        const excerptChars = typeof step.detail?.excerptChars === 'number' ? step.detail.excerptChars : 0;
        return (
          <li key={`${step.name}-${i}`} className="gov-ai-step is-done">
            <span className="gov-ai-step__mark">✓</span>
            <div className="gov-ai-step__body">
              <button
                type="button"
                className="gov-ai-step__head"
                aria-expanded={expanded}
                disabled={!expandable}
                onClick={() => setOpenStep(expanded ? null : i)}
              >
                <span className="gov-ai-step__text">
                  <b>{step.title}</b>
                  <span className="gov-ai-step__ms">{formatDurationMs(step.ms)}</span>
                </span>
                {expandable ? <span className="gov-ai-step__chev" aria-hidden="true">▾</span> : null}
              </button>

              {step.calls && step.calls.length > 0 ? (
                <div className="gov-ai-calls">
                  {step.calls.map((call, ci) => (
                    <ToolCallRow key={`${step.name}-${call.name}-${ci}`} call={call} />
                  ))}
                </div>
              ) : null}

              {step.thinking ? (
                <ThinkingBlock text={step.thinking} truncated={step.thinkingChars} />
              ) : null}

              {expandable && expanded ? (
                <div className="gov-ai-step__detail">
                  <StepMetrics
                    data={{
                      ...(step.metrics ?? {}),
                      ...(Array.isArray(step.detail?.scopes) ? { scopes: step.detail.scopes } : {}),
                    }}
                  />
                  {Array.isArray(step.detail?.docs) && step.detail.docs.length > 0 ? (
                    <div className="gov-step-docs">
                      <span className="gov-step-docs__label">建议先读</span>
                      <ul className="gov-step-docs__list">
                        {(step.detail.docs as unknown[]).map((doc, di) => (
                          <li key={di}>{String(doc)}</li>
                        ))}
                      </ul>
                    </div>
                  ) : null}
                  {typeof step.detail?.summary === 'string' && step.detail.summary ? (
                    <p className="gov-step-docs__sum">{step.detail.summary}</p>
                  ) : null}
                  {excerpt ? (
                    <div className="gov-step-docs">
                      <span className="gov-step-docs__label">原始输出（已截断）</span>
                      <pre className="gov-trace__pre">{excerpt}</pre>
                      {excerptChars > excerpt.length ? (
                        <div className="gov-trace__cut">已截断（原文约 {excerptChars} 字）</div>
                      ) : null}
                    </div>
                  ) : null}
                </div>
              ) : null}
            </div>
          </li>
        );
      })}
    </ol>
  );
}
