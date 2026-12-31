/** ScopeSelect.tsx —— 全局 scope 选择器（支持键盘输入与模糊过滤，不支持新建） */

import { useEffect, useRef, useState } from 'react';
import { Icon } from './icons';
import { useScope } from '@/lib/scopeContext';
import { SCOPE_SWITCH_LOCKED_REASON } from '@/lib/scopeSwitchLock';
import { useScopeList, useIsViewName, type ScopeEntry } from '@/lib/hooks';
import { getLastView } from '@/lib/lastView';
import { useDismissOnOutside } from '@/lib/useDismissOnOutside';

export interface ScopeSelectProps {
  /** AI 对话生成中：禁止切换 scope（REQ-20261130-001），只影响交互，不改变当前值 */
  locked?: boolean;
  /**
   * 受控模式（REQ-20261224-003）：当前值。不传 = 绑定全局顶栏 scope（现状行为不变）。
   * 供 AI 对话侧边栏切换「对话 scope」——不写回全局 scopeContext（不联动顶栏）。
   */
  value?: string;
  /** 受控模式选择回调；不传则回落到全局 setScope */
  onChange?: (nextScope: string) => void;
  /** 底部「回到跟随」入口文案（如「跟随顶栏（default）」）；不传则不渲染该入口 */
  followLabel?: string;
  /** 点「回到跟随」回调 */
  onFollow?: () => void;
  /** 容器附加类名（尺寸/定位微调，如对话侧边栏的紧凑样式） */
  className?: string;
  showIcon?: boolean;
}

export function ScopeSelect({
  locked = false,
  value,
  onChange,
  followLabel,
  onFollow,
  className,
  showIcon = false,
}: ScopeSelectProps): JSX.Element {
  const { scope: globalScope, setScope: setGlobalScope } = useScope();
  const scope = value ?? globalScope;
  const controlled = value !== undefined || onChange !== undefined;
  const { data, isLoading } = useScopeList();
  const [open, setOpen] = useState(false);
  const [filter, setFilter] = useState('');
  const rootRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const scopes = data?.scopes ?? [];
  const views = data?.views ?? [];
  const degraded = data != null && data.vectorAvailable === false;

  /**
   * 两级：视图（只读聚合）在上，单个知识库在下。
   *
   * 无视图时（旧版 daemon / 尚未创建）退化成**改造前的平面列表**，一个像素都不变。
   * 当前值不在任何一组里时补一条占位到「单个知识库」，避免选择器显示空白。
   */
  /** 当前顶栏值是不是视图（决定徽标与配色） */
  const currentIsView = useIsViewName(scope);
  const isView = currentIsView;
  const options: ScopeEntry[] = scopes.some((item) => item.scope === scope) || isView
    ? scopes
    : [{ scope, kb: false, vector: false, registered: false, wikiCount: 0, ftsOnlyDocCount: 0 }, ...scopes];

  const normalizedFilter = filter.trim().toLowerCase();
  const match = (name: string): boolean => !normalizedFilter || name.toLowerCase().includes(normalizedFilter);
  const filteredViews = views.filter((v) => match(v.view));
  const filteredScopes = options.filter((item) => match(item.scope));
  /** 键盘 Enter 用：两组拉平后的顺序（视图在前，与视觉顺序一致） */
  const flatNames = [...filteredViews.map((v) => v.view), ...filteredScopes.map((s) => s.scope)];

  /** 展开后把焦点交给搜索框：收起态是展示层，点它不会自动聚焦到 input */
  useEffect(() => {
    if (open) inputRef.current?.focus();
  }, [open]);

  /**
   * 生成开始的那一刻若面板正展开，立即收起 —— 否则用户面对「展开着但点不动」
   * 的僵死态，也与「生成中不可切」的提示自相矛盾。
   */
  useEffect(() => {
    if (!locked) return;
    setOpen(false);
    setFilter('');
  }, [locked]);

  /**
   * 点击外部收起（含 `/atlas` 图集 iframe 内部的点击 —— 那条只有 window blur 能观测到）。
   * mousedown / 捕获阶段 / isConnected 兜底的原因见 `lib/useDismissOnOutside.ts` 文件头。
   */
  useDismissOnOutside(rootRef, open, () => setOpen(false));

  const pick = (nextScope: string): void => {
    // 锁定的双保险：面板理论上已收起，但异步态残留时也不能写入
    if (locked) return;
    if (onChange) onChange(nextScope);
    else setGlobalScope(nextScope);
    setFilter('');
    setOpen(false);
  };

  const openPicker = (): void => {
    if (isLoading || locked) return;
    setFilter('');
    setOpen(true);
  };

  const handleSearchKeyDown = (event: React.KeyboardEvent<HTMLInputElement>): void => {
    if (locked) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      setFilter('');
      setOpen(false);
    } else if (event.key === 'Enter' && flatNames.length === 1) {
      event.preventDefault();
      pick(flatNames[0]);
    }
  };

  return (
    /*
     * 宽度固定，不随库名长短变化 —— 否则切 scope 时顶栏右侧（服务健康 / 本机管理员）
     * 会跟着左右跳动，比留白更难接受。收起/展开同宽，也避免打开时抖一下。
     */
    <div
      className={`ki-scope-picker${open ? ' ki-scope-picker--open' : ''}${locked ? ' ki-scope-picker--locked' : ''}${className ? ` ${className}` : ''}`}
      ref={rootRef}
      data-controlled={controlled ? 'true' : undefined}
    >
      <div className="ki-scope-picker__input-wrap">
        {/*
          收起态不再用 <input>：名字后面的「· 视图」要**紧贴名字**，
          而 input 里无法混排不同样式的文本，用绝对定位只能钉死在右边、
          与名字之间留出很大空白（用户明确要求"近一点"）。
          改成等高的只读展示层，名字与后缀自然排在一行、间距 4px。
          展开搜索时仍切回真正的 input，过滤与键盘操作一字未改。
        */}
        {open ? (
          <input
            ref={inputRef}
            className="ki-scope-picker__input ki-form-input ki-scope-picker__input--open"
            value={filter}
            onChange={(event) => setFilter(event.target.value)}
            onKeyDown={handleSearchKeyDown}
            placeholder="搜索 Scope…"
            disabled={isLoading || locked}
            autoComplete="off"
            aria-label="搜索 Scope"
            aria-expanded
          />
        ) : (
          <div
            className="ki-scope-picker__input ki-form-input ki-scope-picker__display"
            role="button"
            tabIndex={locked ? -1 : 0}
            aria-label={locked
              ? `当前${currentIsView ? '视图' : '知识库'}：${scope}（${SCOPE_SWITCH_LOCKED_REASON}）`
              : `当前${currentIsView ? '视图' : '知识库'}：${scope}`}
            aria-disabled={locked || undefined}
            aria-expanded={false}
            onClick={locked ? undefined : openPicker}
            onKeyDown={(event) => {
              if (locked) return;
              if (event.key === 'Enter' || event.key === ' ') {
                event.preventDefault();
                openPicker();
              }
            }}
            title={locked
              ? SCOPE_SWITCH_LOCKED_REASON
              : degraded
                ? `向量层暂不可用，仅显示 KB 层 scope${data?.vectorReason ? `：${data.vectorReason}` : ''}`
                : `当前${currentIsView ? '视图（只读聚合）' : '知识库'}`}
          >
            {showIcon && <Icon name={currentIsView ? 'layers' : 'database'} />}
            <span className="ki-scope-picker__name">{scope}</span>
            {currentIsView && <span className="ki-scope-picker__kind">· 视图</span>}
          </div>
        )}
        <button
          type="button"
          className={`ki-scope-picker__toggle${open ? ' ki-scope-picker__toggle--open' : ''}`}
          onClick={() => (open ? setOpen(false) : openPicker())}
          disabled={isLoading || locked}
          aria-label={locked ? SCOPE_SWITCH_LOCKED_REASON : '展开 Scope 列表'}
        >
          {open ? '▴' : '▾'}
        </button>
      </div>
      {open && (
        <div className="ki-scope-picker__panel" role="listbox" aria-label="选择 Scope">
          <div className="ki-scope-picker__options">
            {flatNames.length === 0 && (
              <div className="ki-scope-picker__empty">没有匹配的 Scope 或视图</div>
            )}

            {filteredViews.length > 0 && (
              <>
                {views.length > 0 && scopes.length > 0 && (
                  <div className="ki-scope-picker__group">视图（只读聚合）</div>
                )}
                {filteredViews.map((v) => {
                  const hasReadonly = v.memberMeta.some((m) => m.readonly);
                  return (
                    <button
                      type="button"
                      role="option"
                      aria-selected={v.view === scope}
                      className={`ki-scope-picker__option${v.view === scope ? ' ki-scope-picker__option--active' : ''}`}
                      key={`view:${v.view}`}
                      onClick={() => pick(v.view)}
                    >
                      {/*
                        名称与元信息**纵向堆叠**：下拉面板很窄（约 200px），
                        横向并排会把 "demo-view" 挤成两行、"2 个库 · 含只读" 挤成碎片。
                        也刻意不加图标：emoji 在不同字体下渲染不一致（会变成彩色方块）。
                      */}
                      <span className="ki-scope-picker__label">
                        <span className="ki-scope-picker__name">{v.view}</span>
                        <span className="ki-scope-picker__meta">
                          {v.members.length} 个库{hasReadonly ? ' · 含只读' : ''}
                          {v.missing.length > 0 ? ` · ${v.missing.length} 缺失` : ''}
                        </span>
                      </span>
                      {v.view === scope && <span className="ki-scope-picker__check">✓</span>}
                    </button>
                  );
                })}
              </>
            )}

            {filteredScopes.length > 0 && (
              <>
                {views.length > 0 && scopes.length > 0 && (
                  <div className="ki-scope-picker__group">单个知识库</div>
                )}
                {filteredScopes.map((item) => (
                  <button
                    type="button"
                    role="option"
                    aria-selected={item.scope === scope}
                    className={`ki-scope-picker__option${item.scope === scope ? ' ki-scope-picker__option--active' : ''}`}
                    key={`scope:${item.scope}`}
                    onClick={() => pick(item.scope)}
                  >
                    <span>{item.scope}</span>
                    {item.aiSink && (
                      <span
                        className="ki-scope-picker__ai"
                        title={`AI 沉淀专用库（来源：${item.aiSink.eventScope}），勿手动编辑`}
                      >
                        AI 沉淀
                      </span>
                    )}
                    {item.readonly === true && <span className="ki-scope-picker__ro">只读</span>}
                    {item.scope === scope && <span className="ki-scope-picker__check">✓</span>}
                  </button>
                ))}
              </>
            )}
          </div>
          {/*
            「回到视图」软入口（REQ-20261104-003 / S-05）：
            库节点的「进入 ↗」会把顶栏持久化到单库，用户下次打开就找不到原视图。
            这里用 sessionStorage 记住的最近视图给一条回程票；视图已被删除时不显示。
          */}
          {(() => {
            const last = getLastView();
            if (!last || last === scope) return null;
            if (views.length > 0 && !isView && !views.some((v) => v.view === last)) return null;
            return (
              <button type="button" className="ki-scope-picker__back" onClick={() => pick(last)}>
                ↩ 回到视图 {last}
              </button>
            );
          })()}
          {followLabel && onFollow ? (
            <button
              type="button"
              className="ki-scope-picker__back"
              onClick={() => {
                onFollow();
                setFilter('');
                setOpen(false);
              }}
            >
              {followLabel}
            </button>
          ) : null}
        </div>
      )}
    </div>
  );
}
