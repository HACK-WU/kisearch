/**
 * MemoryMappingPanel.tsx —— 记忆页「本地工作空间」分段（2026-12-25）。
 *
 * 展示与手动添加 `shared.targetDirs.byScope`（scope ↔ 本地工作目录，一库一目录）：
 *  · 数据源与 AI 资源页同一份配置：`GET /api/chat/prompt-config` → `shared.targetDirs.byScope`；
 *  · 写入走 `PUT /api/chat/prompt-config`（整份替换，需 `ops.write`；与 AI 资源页同一口径）；
 *  · 视图下只读展示全部映射；只读 / 无 ops.write 账号可查看不可添加；
 *  · 添加映射 = 弹窗选物理库 + 填绝对路径，校验与后端 `validateTargetDirString` 对齐（`planMappingWrite`）。
 */
import { useCallback, useEffect, useMemo, useState, type JSX } from 'react';
import { createPortal } from 'react-dom';
import { useQuery } from '@tanstack/react-query';

import { Notice } from '@/components/Notice';
import { Icon } from '@/components/icons';
import { DetailDrawer } from '@/components/DetailDrawer';
import { copyText } from '@/lib/clipboard';
import { toast } from '@/components/Toast';
import { getPromptConfig, savePromptConfig, ChatApiError } from '@/api/chatApi';
import { useScopeList } from '@/lib/hooks';
import { useAuth } from '@/lib/authContext';
import { planMappingWrite, sharedConfigOf } from '@/lib/sharedConfig';

export interface MemoryMappingPanelProps {
  /** 当前顶栏 scope（物理库名或视图名） */
  scope: string;
  /** 当前 scope 是否为知识视图 */
  isView: boolean;
  /** 当前库（或视图全部）映射条数回传（页签计数徽标用） */
  onCountChange?: (count: number) => void;
}

export function MemoryMappingPanel({ scope, isView, onCountChange }: MemoryMappingPanelProps): JSX.Element {
  const { can, status: authStatus } = useAuth();
  const canWriteConfig = can('ops.write') && authStatus !== 'loading';
  const canAdd = canWriteConfig && !isView;
  const { data: scopeListData } = useScopeList();


  const query = useQuery({
    queryKey: ['memoryMappingConfig'],
    queryFn: async () => {
      const ok = await getPromptConfig();
      const shared = sharedConfigOf(ok.config);
      return {
        byScope: shared.targetDirs.byScope ?? {},
        sources: shared.targetDirSources ?? {},
      };
    },
    staleTime: 15_000,
    retry: 1,
  });
  const byScope = query.data?.byScope ?? {};
  const sources = query.data?.sources ?? {};

  /** 可选物理库：scope 列表 ∪ 当前库（非视图）∪ 已有映射的库（旧数据兜底） */
  const physicalScopes = useMemo(() => {
    const names = new Set<string>();
    for (const s of scopeListData?.scopes ?? []) if (s.scope) names.add(s.scope);
    if (!isView && scope) names.add(scope);
    for (const s of Object.keys(byScope)) names.add(s);
    return [...names].sort((a, b) => a.localeCompare(b)).map((s) => ({ scope: s }));
  }, [scopeListData, isView, scope, byScope]);

  const [filter, setFilter] = useState<'current' | 'all'>('current');
  const [howOpen, setHowOpen] = useState(false);
  const [addOpen, setAddOpen] = useState(false);
  const [addScope, setAddScope] = useState('');
  const [addDir, setAddDir] = useState('');
  const [addErr, setAddErr] = useState('');
  const [saving, setSaving] = useState(false);

  const allRows = useMemo(
    () => Object.entries(byScope)
      .map(([s, dir]) => ({ scope: s, dir, source: sources[s] }))
      .sort((a, b) => a.scope.localeCompare(b.scope)),
    [byScope, sources],
  );
  const rows = filter === 'all' || isView ? allRows : allRows.filter((r) => r.scope === scope);
  const currentCount = allRows.filter((r) => r.scope === scope).length;
  const activeCount = isView ? allRows.length : (filter === 'all' ? allRows.length : currentCount);
  useEffect(() => {
    if (query.isSuccess) onCountChange?.(activeCount);
  }, [query.isSuccess, activeCount, onCountChange]);

  const openAdd = useCallback(() => {
    if (isView) { toast.push({ tone: 'info', text: '知识视图只能查看映射；请切换到物理库再添加', autoDismiss: true }); return; }
    if (!canWriteConfig) { toast.push({ tone: 'info', text: '当前账号没有全局配置写权限（ops.write），不能添加映射', autoDismiss: true }); return; }
    const firstFree = physicalScopes.find((s) => !byScope[s.scope]);
    setAddScope((firstFree ? firstFree.scope : (physicalScopes[0]?.scope ?? scope)));
    setAddDir('');
    setAddErr('');
    setAddOpen(true);
  }, [isView, canWriteConfig, physicalScopes, byScope, scope]);

  const submitAdd = useCallback(async () => {
    setAddErr('');
    setSaving(true);
    try {
      // 以最新磁盘配置为底（避免旧查询快照覆盖别人刚保存的映射）
      const fresh = await getPromptConfig();
      const freshCfg = fresh.config;
      const freshShared = sharedConfigOf(freshCfg);
      const plan = planMappingWrite(freshShared.targetDirs.byScope, addScope, addDir);
      if (!plan.ok) {
        setAddErr(plan.error ?? '校验失败');
        return;
      }
      const nextConfig = {
        ...freshCfg,
        shared: {
          ...freshShared,
          targetDirs: { byScope: plan.byScope },
          targetDirSources: { ...(freshShared.targetDirSources ?? {}), [addScope]: 'web' as const },
        },
      };
      await savePromptConfig(nextConfig);
      await query.refetch();
      setAddOpen(false);
      toast.push({
        tone: 'success',
        text: plan.overwritten
          ? `已更新「${addScope}」的本地目录为 ${addDir.trim()}（原目录：${plan.previous}）`
          : `已添加映射：${addScope} ↔ ${addDir.trim()}`,
        autoDismiss: true,
      });
    } catch (err) {
      const msg = err instanceof ChatApiError ? err.message : ((err as Error)?.message || '保存失败');
      setAddErr(msg);
    } finally {
      setSaving(false);
    }
  }, [addScope, addDir, query]);

  const copyDir = useCallback((dir: string) => {
    void copyText(dir)
      .then(() => toast.push({ tone: 'success', text: `已复制目录路径：${dir}`, autoDismiss: true }))
      .catch(() => toast.push({ tone: 'danger', text: '复制失败，请手动选择文本复制', autoDismiss: true }));
  }, []);

  /* ─── 渲染：映射行 ─── */
  const renderPath = (dir: string): JSX.Element => (
    <div className="mem-map__path" title={dir}>{dir}</div>
  );
  const renderSource = (source: 'web' | 'cli' | undefined): JSX.Element => (
    source === 'cli'
      ? <span className="mem-map__src mem-map__src--cli"><span className="mem-map__src-dot" />ki-client 远程写入</span>
      : source === 'web'
        ? <span className="mem-map__src mem-map__src--web"><span className="mem-map__src-dot" />Web 页面写入</span>
        : <span className="mem-map__src mem-map__src--unknown"><span className="mem-map__src-dot" />来源未记录</span>
  );

  return (
    <section className="ar-card mem-map-card" aria-labelledby="memMapTitle">
      <div className="ar-card__head">
        <span className="ar-card__title" id="memMapTitle">本地工作空间</span>
        <span className="ar-card__badge">
          {query.isLoading ? '读取中…' : query.isError ? '读取失败' : `${isView ? allRows.length : (filter === 'all' ? allRows.length : currentCount)} 个目录`}
        </span>
        <span className="ar-card__sp" />
        <button type="button" className="gov-btn gov-btn--sm" onClick={() => setHowOpen(true)}>如何远程绑定</button>
        <button
          type="button"
          className="gov-btn gov-btn--primary gov-btn--sm"
          onClick={openAdd}
          title={!canAdd ? (isView ? '知识视图只能查看映射，请切到物理库' : '需要全局配置写权限（ops.write）') : '添加知识库与本地目录的映射'}
        >
          ＋ 添加映射
        </button>
      </div>
      <p className="ar-card__hint">
        一库一目录：本地 Agent 在哪个目录启动 Hook，就注入该目录所绑库的上下文。映射由 <code>ki-client context --cwd &lt;路径&gt; --set-scope &lt;库&gt;</code> 或 AI 资源 ① 写入，两边共用同一份 <code>shared.targetDirs.byScope</code>。
      </p>

      {query.isError ? (
        <Notice tone="danger" title="映射读取失败">
          {(query.error as Error)?.message || '读取配置失败'}
          {' '}
          <button type="button" className="gov-btn gov-btn--sm gov-btn--primary" onClick={() => { void query.refetch(); }}>重试</button>
        </Notice>
      ) : null}

      {!query.isError && rows.length === 0 ? (
        <div className="mem-empty">
          <div className="mem-empty__icon"><Icon name="compass" /></div>
          <h3 className="mem-empty__title">当前库尚未绑定本地目录</h3>
          <p className="mem-empty__desc">在本地仓库根目录执行下面命令，把工作目录与当前库绑定；之后在该目录启动的 Agent 会话会自动注入本库的上下文。</p>
          <pre className="mem-empty__cmd">ki-client context --cwd &lt;仓库根目录&gt; --set-scope {isView ? '&lt;库&gt;' : scope}</pre>
          <div className="mem-empty__actions">
            <button type="button" className="gov-btn gov-btn--primary gov-btn--sm" onClick={openAdd} disabled={!canAdd}>＋ 添加映射</button>
            <button type="button" className="gov-btn gov-btn--sm" onClick={() => setHowOpen(true)}>查看远程绑定步骤</button>
          </div>
        </div>
      ) : null}

      {!query.isError && rows.length > 0 ? (
        <>
          {!isView ? (
            <div className="gov-seg mem-map-filter" role="group" aria-label="映射范围">
              <button type="button" aria-pressed={filter === 'current'} onClick={() => setFilter('current')}>只看当前库</button>
              <button type="button" aria-pressed={filter === 'all'} onClick={() => setFilter('all')}>全部库</button>
            </div>
          ) : null}

          <div className="mem-map" role="table" aria-label="本地工作空间映射">
            <div className="mem-map__row mem-map__row--head" role="row">
              <span role="columnheader">知识库</span>
              <span role="columnheader">本地工作目录</span>
              <span role="columnheader">写入方式</span>
              <span role="columnheader" style={{ textAlign: 'right' }}>操作</span>
            </div>
            {rows.map((r) => {
              const cur = r.scope === scope && !isView;
              return (
                <div className="mem-map__row" role="row" key={r.scope}>
                  <span className="mem-map__scope-cell">
                    <span className="mem-scope" title={r.scope}>{r.scope}</span>
                    {cur ? <span className="gov-badge gov-badge--kb">当前库</span> : null}
                  </span>
                  {renderPath(r.dir)}
                  {renderSource(r.source)}
                  <div className="mem-map__act">
                    <button type="button" className="gov-btn gov-btn--ghost gov-btn--sm" onClick={() => copyDir(r.dir)}>复制路径</button>
                  </div>
                </div>
              );
            })}
          </div>

          <div className="mem-map-cards">
            {rows.map((r) => {
              const cur = r.scope === scope && !isView;
              return (
                <article className="mem-map-card mem-map-card__card" key={r.scope}>
                  <div className="mem-map-card__top">
                    <span className="mem-scope" title={r.scope}>{r.scope}</span>
                    {cur ? <span className="gov-badge gov-badge--kb">当前库</span> : null}
                  </div>
                  <div className="mem-map-card__path">{r.dir}</div>
                  <div className="mem-map-card__foot">
                    {renderSource(r.source)}
                    <button type="button" className="gov-btn gov-btn--ghost gov-btn--sm" onClick={() => copyDir(r.dir)}>复制路径</button>
                  </div>
                </article>
              );
            })}
          </div>
        </>
      ) : null}

      <div className="mem-map-foot">
        <span className="gov-hint">一库一目录；同一路径被别的库占用时写入会被拒绝（400）；添加映射与 ki-client 远程写入共用同一份配置。</span>
        <span className="gov-hint">{canWriteConfig ? '具备写权限，可添加映射' : '只读账号可查看与复制'}</span>
      </div>

      {howOpen ? (
        <DetailDrawer
          ariaLabel="远程绑定本地工作空间"
          title="远程绑定本地工作空间"
          onClose={() => setHowOpen(false)}
        >
          <div className="mem-how">
            <p className="ar-card__hint">
              在本机仓库根目录执行以下命令，把目录写入服务端的 <code>shared.targetDirs.byScope</code>。写入需要可写 Token；写完后本页「本地工作空间」会立刻显示这一行（Web 与 ki-client 共用同一份数据）。
            </p>
            <div className="mem-how__field">
              <span className="mem-how__label">① 绑定已有库</span>
              <pre className="mem-empty__cmd">ki-client context --cwd /root/project --set-scope kisearch</pre>
              <span className="gov-hint">--cwd 缺省 = 当前目录；同一库再次绑定会覆盖旧目录（返回 previous）。</span>
            </div>
            <div className="mem-how__field">
              <span className="mem-how__label">② 新建库并绑定</span>
              <pre className="mem-empty__cmd">ki-client context --cwd /root/project --create-scope new-kb --set-scope new-kb</pre>
              <span className="gov-hint">先建库（POST /open/v1/context/scope）再写映射；已存在时 created:false。</span>
            </div>
            <div className="mem-how__field">
              <span className="mem-how__label">③ 验证注入</span>
              <pre className="mem-empty__cmd">ki-client context --cwd /root/project</pre>
              <span className="gov-hint">按目录精确匹配反查库并输出上下文；未命中返回 unmatched（退出码 1）。</span>
            </div>
            <div className="mem-how__field">
              <span className="mem-how__label">④ 解绑（当前不含界面入口）</span>
              <pre className="mem-empty__cmd">在 AI 设置 → AI 资源 ① 代码目录移除，或 POST /open/v1/context/mapping 覆盖为新路径</pre>
            </div>
            <div className="mem-how__field">
              <span className="mem-how__label">权限与边界</span>
              <span className="gov-hint">视图名不能写入映射（400）；同一路径分配给两个库会被拒绝；远程只登记「目录 ↔ 库」，不下发文件、不控制本机进程。</span>
            </div>
          </div>
        </DetailDrawer>
      ) : null}

      {addOpen ? createPortal(
        <div
          className="gov-modal-mask"
          onClick={(e) => { if (e.target === e.currentTarget && !saving) setAddOpen(false); }}
        >
          <div className="gov-modal mem-map-modal" role="dialog" aria-modal="true" aria-labelledby="memMapAddTitle">
            <div className="gov-modal__head">
              <span id="memMapAddTitle">添加映射</span>
              <button type="button" className="gov-btn gov-btn--ghost gov-btn--sm" aria-label="关闭" disabled={saving} onClick={() => setAddOpen(false)}>✕</button>
            </div>
            <div className="gov-modal__body">
              <div className="mem-map-form">
                <div className="mem-map-form__field">
                  <label className="mem-map-form__label" htmlFor="memMapAddScope">知识库</label>
                  <select
                    id="memMapAddScope"
                    className="gov-select mem-map-form__control"
                    aria-label="选择要绑定的知识库"
                    value={addScope}
                    disabled={saving}
                    onChange={(e) => { setAddScope(e.target.value); setAddErr(''); }}
                  >
                    {physicalScopes.map((s) => {
                      const bound = byScope[s.scope] !== undefined;
                      return (
                        <option key={s.scope} value={s.scope}>
                          {s.scope}{bound ? '（已绑定，保存将覆盖）' : ''}
                        </option>
                      );
                    })}
                  </select>
                  <span className="gov-hint">只能选择物理库（视图不可写入映射）。一个库只保留一个目录，再次保存会覆盖旧目录。</span>
                </div>
                <div className="mem-map-form__field">
                  <label className="mem-map-form__label" htmlFor="memMapAddDir">本地工作目录</label>
                  <input
                    id="memMapAddDir"
                    className="gov-input mem-map-form__control"
                    type="text"
                    spellCheck={false}
                    placeholder="绝对路径，例如 /root/knowledge-indexer"
                    aria-label="本地工作目录绝对路径"
                    value={addDir}
                    disabled={saving}
                    onChange={(e) => { setAddDir(e.target.value); setAddErr(''); }}
                    onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); void submitAdd(); } }}
                  />
                  <span className="gov-hint">必须是绝对路径；同一路径只能配给一个库。</span>
                </div>
                {addErr ? <p className="mem-map-form__err" role="alert">{addErr}</p> : null}
              </div>
            </div>
            <div className="gov-modal__foot">
              <button type="button" className="gov-btn" disabled={saving} onClick={() => setAddOpen(false)}>取消</button>
              <button
                type="button"
                className="gov-btn gov-btn--primary"
                disabled={saving || addDir.trim().length === 0}
                onClick={() => { void submitAdd(); }}
              >{saving ? '保存中…' : '保存映射'}</button>
            </div>
          </div>
        </div>,
        document.body,
      ) : null}
    </section>
  );
}
