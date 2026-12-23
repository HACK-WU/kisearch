/**
 * ContextPreviewCard.tsx —— 「④ 上下文注入预览」卡（REQ-20261222-002 · S-05）
 *
 * 放在「AI 资源」分区 ③ 关联知识库之后（原 ④ 模型配置顺延为 ⑤）。
 * 用途：切换 scope，直观看到该库的「启动注入上下文」——与 `ki-client context` 同源
 * （服务端 `buildContextBundle` 唯一装配点）。
 * 展示形态：**渲染成 Markdown**（`MarkdownPreview`，自带 `ki-markdown` 样式钩子）—— 原文 2026-12-22 用户指出显示成源码是错的。
 *
 * 设计口径：
 * · 作用域选择器用 `ScopeMultiPicker`（single，受控）而非 `ScopeSelect`：后者绑定全局
 *   `useScope().setScope`，会把卡片选择变成全局切库；
 * · 只列物理库（`scopes`），不含视图（视图不是可注入对象）；
 * · 卡头**不显示**旧版的「同源」说明行（用户 2026-12-22 确认删除，不再恢复）；
 * · 只读账号仍可用（预览是读操作，`knowledge.read`）；
 * · 空块显示「当前 scope 无可注入内容」；失败显示错误 + 重试；
 * · 默认作用域跟随顶栏 `useScopeValue()`；手动切换后以本组件选择为准。
 */

import { useCallback, useEffect, useState, type JSX } from 'react';

import { copyText } from '@/lib/clipboard';
import { toast as globalToast } from '@/components/Toast';
import { ScopeMultiPicker } from '@/components/ScopeMultiPicker';
import { MarkdownPreview } from '@/components/MarkdownPreview';
import { useScopeValue } from '@/lib/scopeContext';
import { getContextPreview, type ContextPreviewResponse } from '@/api/aiResourcesApi';
import type { ScopeInfo } from '@/api/mcpClient';

export interface ContextPreviewCardProps {
  /** 全部可选库（`ki_scope_list` 的清单）；只取物理库 */
  scopes: ScopeInfo[];
  /** 只读账号：仅影响提示文案，选择器与复制仍可用（读操作） */
  readOnly: boolean;
}

export function ContextPreviewCard({ scopes, readOnly }: ContextPreviewCardProps): JSX.Element {
  const globalScope = useScopeValue();
  const [scope, setScope] = useState<string>(globalScope);
  const [data, setData] = useState<ContextPreviewResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // 顶栏切库 → 卡片跟随（用户手动选过也跟随顶栏，保持「同一 scope」直觉）
  useEffect(() => {
    setScope(globalScope);
  }, [globalScope]);

  const load = useCallback((target: string) => {
    if (!target) return;
    let cancelled = false;
    setLoading(true);
    setError(null);
    getContextPreview(target)
      .then((res) => {
        if (cancelled) return;
        setData(res);
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        setData(null);
        setError((err as Error)?.message ?? '加载失败');
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => { cancelled = true; };
  }, []);

  useEffect(() => {
    if (!scope) return;
    const cancel = load(scope);
    return cancel;
  }, [scope, load]);

  const block = data?.block ?? '';
  const isEmpty = !loading && !error && data !== null && block.trim().length === 0;
  const charCount = block.length;

  return (
    <section className="ar-card" aria-labelledby="arContextPreviewTitle">
      <div className="ar-card__head">
        <span className="ar-card__title" id="arContextPreviewTitle">④ 上下文注入预览</span>
        <span className="ar-card__badge">与 ki-client context 同源</span>
        {!loading && !error && data !== null && !isEmpty ? (
          <span className="ar-card__badge" title="注入上下文的总字数（按字符计）">
            共 {charCount.toLocaleString('en-US')} 字
          </span>
        ) : null}
        <span className="ar-card__sp" />
        <ScopeMultiPicker
          single
          scopes={scopes}
          value={scope ? [scope] : []}
          onChange={(next) => setScope(next[0] ?? '')}
          maxWidth={220}
          placeholder="选择 scope…"
          emptyHint="未选择 scope"
          showShortcutHint={false}
        />
      </div>
      <p className="ar-card__hint">
        该 scope 启动时注入给 Agent 的上下文（规则 → 关联知识库 → 关联资源目录 → 最近 24 小时更新的事件 → 知识视图）。
        {readOnly ? ' 只读账号可查看与复制。' : ''}
      </p>

      {loading ? (
        <div className="ar-empty"><p>加载中…</p></div>
      ) : error ? (
        <div className="ar-empty">
          <p>加载失败：{error}</p>
          <button type="button" className="ar-btn ar-btn--ghost" onClick={() => { if (scope) load(scope); }}>
            重试
          </button>
        </div>
      ) : isEmpty ? (
        <div className="ar-empty"><p>当前 scope 无可注入内容</p></div>
      ) : (
        <>
          {/* 渲染成 Markdown（标题 / 列表 / 代码块），不是源码：复用项目 `MarkdownPreview`
              （自带 `ki-markdown` 样式钩子 + 代码高亮 + mermaid + 安全过滤） */}
          <div
            className="ar-preview__body ar-context-preview__block"
            aria-label="注入上下文预览文本"
            style={{ maxHeight: 360 }}
          >
            <MarkdownPreview text={block} />
          </div>
          <div style={{ display: 'flex', justifyContent: 'flex-end', marginTop: 8 }}>
            <button
              type="button"
              className="ar-btn ar-btn--ghost"
              onClick={() => {
                void copyText(block)
                  .then(() => globalToast.push({ tone: 'success', text: '已复制注入文本', autoDismiss: true }))
                  .catch(() => globalToast.push({ tone: 'danger', text: '复制失败，请手动选择文本复制', autoDismiss: true }));
              }}
            >
              复制注入文本
            </button>
          </div>
        </>
      )}
    </section>
  );
}
