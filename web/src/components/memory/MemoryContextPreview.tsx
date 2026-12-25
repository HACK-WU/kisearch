/**
 * MemoryContextPreview.tsx —— 记忆页「上下文预览」分段（自 AI 资源 ④ 迁入，2026-12-25）。
 *
 * 与 `ki-client context` 同源（服务端 `buildContextBundle` 唯一装配点）。
 * 展示口径：
 *  · 跟随顶栏 scope（不再卡片内切库）；只列物理库上下文，视图下显示空态引导切库；
 *  · 渲染成 Markdown（复用 `MarkdownPreview`），不是源码；
 *  · 注入文本首块「当前知识库」恒非空（物理库空库也有），空态分支仅作防御（旧服务端）；
 *  · 失败显示错误 + 重试；只读账号可查看与复制（读操作）。
 */
import { useCallback, useEffect, useState, type JSX } from 'react';

import { copyText } from '@/lib/clipboard';
import { toast as globalToast } from '@/components/Toast';
import { Icon } from '@/components/icons';
import { MarkdownPreview } from '@/components/MarkdownPreview';
import { getContextPreview, type ContextPreviewResponse } from '@/api/aiResourcesApi';

export interface MemoryContextPreviewProps {
  /** 当前顶栏 scope（物理库或视图） */
  scope: string;
  /** 当前 scope 是否为知识视图（只读聚合，不是可注入对象） */
  isView: boolean;
  /** 只读账号：仅影响提示文案，查看与复制仍可用 */
  readOnly: boolean;
  /** 切换到物理库（视图空态引导） */
  onSwitchPhysical?: () => void;
}

export function MemoryContextPreview({ scope, isView, readOnly, onSwitchPhysical }: MemoryContextPreviewProps): JSX.Element {
  const [data, setData] = useState<ContextPreviewResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback((target: string) => {
    if (!target || isView) return undefined;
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
  }, [isView]);

  useEffect(() => {
    if (isView) {
      setData(null);
      setError(null);
      setLoading(false);
      return undefined;
    }
    return load(scope);
  }, [scope, isView, load]);

  const block = data?.block ?? '';
  const isEmpty = !loading && !error && data !== null && block.trim().length === 0;
  const charCount = block.length;

  return (
    <section className="ar-card mem-ctx-card" aria-labelledby="memCtxPreviewTitle">
      <div className="ar-card__head">
        <span className="ar-card__title" id="memCtxPreviewTitle">上下文预览</span>
        <span className="ar-card__badge">与 ki-client context 同源</span>
        {!isView && !loading && !error && data !== null && !isEmpty ? (
          <span className="ar-card__badge" title="注入上下文的总字数（按字符计）">
            共 {charCount.toLocaleString('en-US')} 字
          </span>
        ) : null}
        <span className="ar-card__sp" />
        <span className="ar-card__badge">{isView ? `视图 ${scope}` : scope}</span>
      </div>
      <p className="ar-card__hint">
        该库启动时注入给 Agent 的上下文（当前知识库 → 规则 → 关联知识库 → 关联资源目录 → 最近 24 小时更新的事件 → 知识视图）。
        {readOnly ? ' 只读账号可查看与复制。' : ''}
      </p>

      {isView ? (
        <div className="mem-empty">
          <div className="mem-empty__icon"><Icon name="layers" /></div>
          <h3 className="mem-empty__title">知识视图没有上下文预览</h3>
          <p className="mem-empty__desc">上下文按物理库装配（当前知识库 → 规则 → 关联知识库 → 关联资源目录 → 最近 24 小时事件 → 知识视图）。请切换到具体知识库查看。</p>
          {onSwitchPhysical ? (
            <div className="mem-empty__actions">
              <button type="button" className="gov-btn gov-btn--primary gov-btn--sm" onClick={onSwitchPhysical}>切换到物理库</button>
            </div>
          ) : null}
        </div>
      ) : error ? (
        <div className="ar-empty">
          <p>加载失败：{error}</p>
          <button type="button" className="ar-btn ar-btn--ghost" onClick={() => { load(scope); }}>重试</button>
        </div>
      ) : loading ? (
        <div className="ar-empty"><p>加载中…</p></div>
      ) : isEmpty ? (
        <div className="mem-empty">
          <div className="mem-empty__icon"><Icon name="info" /></div>
          <h3 className="mem-empty__title">当前库暂无可注入内容</h3>
          <p className="mem-empty__desc">该库还没有规则、关联知识库、关联资源目录、近 24 小时更新的事件或所属视图。补上任意一项后重新打开本页即可看到注入文本；正常情况下注入文本至少包含「当前知识库」声明。</p>
        </div>
      ) : (
        <>
          <div className="ar-preview__body mem-ctx-preview" aria-label="注入上下文预览文本" tabIndex={0}>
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
