/**
 * AiResourcesPanel.tsx —— 「AI 资源」设置页（2026-12-14）
 *
 * 视觉真源：`demo/ai-resources/index.html`（已确认稿；实施期不就地改 demo，要改先回报）。
 * 数据来源（2026-12-14 起）：
 *   · 代码目录 / 关联资源目录：**真实配置**，草稿与落盘都由 `PromptConfigLayer` 持有，
 *     本组件只通过 props 回传动作（`onAdd` / `onRemove` / `onAddResource` …）；
 *   · KIAGENTS 描述：**真实读写** `/api/ai-resources/agents`（读本地文件优先，写知识库副本）；
 *   · 目录类型 / 同步状态 / AI 生成：仍是**前端预览**（切片 4/5 接后端），界面已标注。
 */

import { useCallback, useEffect, useRef, useState, type JSX, type ReactElement } from 'react';

import { Icon } from '@/components/icons';
import { ScopeMultiPicker } from '@/components/ScopeMultiPicker';
import { ScheduleFormFields } from '@/components/ScheduleFormFields';
import { validateScheduleForm, type ScheduleFormState } from '@/lib/datasourceSchedule';
import type { ScopeInfo } from '@/api/mcpClient';
import { generateDirAgents, getDirAgents, saveDirAgents } from '@/api/aiResourcesApi';
import { MarkdownPreview } from '@/components/MarkdownPreview';
import '@/styles/ai-resources.css';

export interface AiResourceDirRow {
  scope: string;
  dir: string;
}

export interface AiResourcesPanelProps {
  readOnly: boolean;
  /** 按 scope 的目录映射（来自 `shared.targetDirs.byScope`，由外层维护草稿） */
  rows: AiResourceDirRow[];
  /** 全部可选库（`ki_scope_list` 的清单） */
  scopes: ScopeInfo[];
  /** 目录块的角标（有未保存改动 / 保存失败 / 已配置） */
  badge: { text: string; cls: string };
  onRemove: (idx: number) => void;
  /** 新增一行（外层负责校验与立即落盘） */
  onAdd: (scope: string, dir: string) => void;
  scopeMeta?: (info: ScopeInfo) => ReactElement;
  scopeOptionTitle?: (info: ScopeInfo) => string | undefined;
  /** 目录块的行级错误（来自外层保存校验，如"目录路径不能为空"） */
  errors?: string[];
  /** 关联资源目录（来自 `shared.resources`） */
  resources: AiResourceRow[];
  /** 新增资源；返回错误文案（null = 已保存） */
  onAddResource: (scope: string, name: string, dir: string) => string | null;
  /** 移除资源（知识库里的 KIAGENTS.md 保留） */
  onRemoveResource: (scope: string, name: string) => void;
}

/** 关联资源目录（真数据，来自 `shared.resources`；`scope` 是它挂在哪个库下） */
export interface AiResourceRow {
  scope: string;
  name: string;
  dir: string;
}

interface DirMeta {
  type: 'git' | 'dir' | 'bad';
  managed: boolean;
  sync: string;
}

type DescSource = 'local' | 'kb' | 'none' | 'err';

interface DescEntry {
  source: DescSource;
  content: string;
}

interface SyncState {
  busy?: boolean;
  text?: string;
}

/** 目录类型 / 同步状态的 mock（后端接入后由 `/api/ai-resources` 返回真实值） */
function mockMeta(dir: string): DirMeta {
  if (!dir.trim()) return { type: 'dir', managed: false, sync: '' };
  if (dir.includes('legacy')) return { type: 'bad', managed: false, sync: '' };
  if (dir.includes('knowledge-indexer') || dir.includes('api-docs')) {
    return { type: 'git', managed: true, sync: '每 30 分钟' };
  }
  return { type: 'dir', managed: false, sync: '' };
}

/** 同步计划表单的默认值（与数据源编辑同一套结构） */
const DEFAULT_SCHEDULE_FORM: ScheduleFormState = {
  enabled: true,
  mode: 'interval',
  intervalValue: '30',
  intervalUnit: 'minute',
  at: '',
  repeat: 'daily',
};

/** 今天的 `HH:mm` → `YYYY-MM-DDTHH:mm`（DateTimePicker 的 value 格式） */
function todayAt(hhmm: string): string {
  const d = new Date();
  const p2 = (n: number): string => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}T${hhmm}`;
}

/** 行上的同步摘要（mock）→ 表单初始值；认不出的按「每 30 分钟」 */
function formFromSummary(summary: string): ScheduleFormState {
  const text = summary.trim();
  if (!text) return { ...DEFAULT_SCHEDULE_FORM, enabled: false };
  const every = /^每\s*(\d+)\s*(分钟|小时|天)/.exec(text);
  if (every) {
    return {
      ...DEFAULT_SCHEDULE_FORM,
      intervalValue: every[1]!,
      intervalUnit: every[2] === '小时' ? 'hour' : every[2] === '天' ? 'day' : 'minute',
    };
  }
  const daily = /^(每天|一次)\s*(\d{2}:\d{2})/.exec(text);
  if (daily) {
    return {
      ...DEFAULT_SCHEDULE_FORM,
      mode: 'at',
      at: todayAt(daily[2]!),
      repeat: daily[1] === '每天' ? 'daily' : 'once',
    };
  }
  return DEFAULT_SCHEDULE_FORM;
}

/** 表单 → 行上的同步摘要（mock；后端接入后由服务端回执代替） */
function summaryFromForm(form: ScheduleFormState): string {
  if (form.mode === 'interval') {
    const unit = form.intervalUnit === 'hour' ? '小时' : form.intervalUnit === 'day' ? '天' : '分钟';
    return `每 ${form.intervalValue || '?'} ${unit}`;
  }
  const time = form.at ? form.at.slice(11, 16) : '--:--';
  return form.repeat === 'daily' ? `每天 ${time}` : `一次 ${time}`;
}

function LockIcon(): JSX.Element {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" aria-hidden="true">
      <rect x="5" y="11" width="14" height="9" rx="2" />
      <path d="M8 11V8a4 4 0 0 1 8 0v3" />
    </svg>
  );
}

export function AiResourcesPanel(props: AiResourcesPanelProps): JSX.Element {
  const {
    readOnly, rows, scopes, badge, onRemove, onAdd,
    scopeMeta, scopeOptionTitle, errors = [],
    resources, onAddResource, onRemoveResource,
  } = props;

  const [newScope, setNewScope] = useState('');
  const [newDir, setNewDir] = useState('');
  const [addErr, setAddErr] = useState('');
  const [removing, setRemoving] = useState<string | null>(null);

  const [resScope, setResScope] = useState('');
  const [resName, setResName] = useState('');
  const [resDir, setResDir] = useState('');
  const [resErr, setResErr] = useState('');
  const [resRemoving, setResRemoving] = useState<string | null>(null);

  /** 描述（KIAGENTS.md）：真实数据，key = `kind:scope[:resource]` */
  const [descs, setDescs] = useState<Record<string, DescEntry>>({});
  const [descLoading, setDescLoading] = useState(false);
  const [syncStates, setSyncStates] = useState<Record<string, SyncState>>({});

  const [drawer, setDrawer] = useState<{ kind: 'dir' | 'res'; scope: string; dir: string; resource?: string } | null>(null);
  /** 只读预览（与编辑抽屉分开：预览不加载编辑器、没有任何写入口） */
  const [preview, setPreview] = useState<{ kind: 'dir' | 'res'; scope: string; dir: string; resource?: string } | null>(null);
  const [previewEntry, setPreviewEntry] = useState<DescEntry>({ source: 'none', content: '' });
  const [previewLoading, setPreviewLoading] = useState(false);
  /** 抽屉内的渲染预览开关（不离开抽屉，编辑按钮仍在） */
  const [drawerPreviewing, setDrawerPreviewing] = useState(false);
  const [draft, setDraft] = useState('');
  const [drawerSource, setDrawerSource] = useState<DescSource>('none');
  const [generating, setGenerating] = useState(false);
  const [reviseOpen, setReviseOpen] = useState(false);
  const [reviseText, setReviseText] = useState('');
  const [saving, setSaving] = useState(false);
  const [plan, setPlan] = useState<{ kind: 'dir' | 'res'; scope: string; resource?: string } | null>(null);
  /** 同步计划表单：与数据源行内编辑**同一套** ScheduleFormState（复用公共件 ScheduleFormFields） */
  const [planForm, setPlanForm] = useState<ScheduleFormState>(DEFAULT_SCHEDULE_FORM);
  const [toast, setToast] = useState<{ text: string; err?: boolean } | null>(null);
  const toastTimer = useRef<number | null>(null);
  const drawerRef = useRef<HTMLTextAreaElement>(null);

  const descKey = (kind: 'dir' | 'res', scope: string, resource?: string): string => (
    resource ? `${kind}:${scope}:${resource}` : `${kind}:${scope}`
  );

  const showToast = useCallback((text: string, err = false): void => {
    setToast({ text, err });
    if (toastTimer.current) window.clearTimeout(toastTimer.current);
    toastTimer.current = window.setTimeout(() => setToast(null), 3000);
  }, []);

  useEffect(() => () => { if (toastTimer.current) window.clearTimeout(toastTimer.current); }, []);

  const descOf = (kind: 'dir' | 'res', scope: string, resource?: string): DescEntry => (
    descs[descKey(kind, scope, resource)] ?? { source: 'none', content: '' }
  );

  /** 读一个目标的描述（打开抽屉 / 预取共用） */
  const loadDesc = useCallback(async (kind: 'dir' | 'res', scope: string, resource?: string): Promise<DescEntry> => {
    const key = descKey(kind, scope, resource);
    try {
      const r = await getDirAgents(scope, resource);
      const entry: DescEntry = { source: r.source, content: r.content };
      setDescs((prev) => ({ ...prev, [key]: entry }));
      return entry;
    } catch {
      const entry: DescEntry = { source: 'err', content: '' };
      setDescs((prev) => ({ ...prev, [key]: entry }));
      return entry;
    }
  }, []);

  /** 预取可见行的描述状态（不做批量接口：行数很少，避免为它加一个新端点） */
  useEffect(() => {
    /*
     * 防抖 400ms：`rows` 每敲一个字符都会换引用，不防抖等于"输入 /root/x 打 8 轮请求"。
     * 缺口是"打字中状态短暂陈旧"—— 打开抽屉时会再拉一次最新值，可接受。
     */
    const timer = window.setTimeout(() => {
      const targets: Array<{ kind: 'dir' | 'res'; scope: string; resource?: string }> = [
        ...rows.filter((r) => r.dir.trim()).map((r) => ({ kind: 'dir' as const, scope: r.scope })),
        ...resources.map((r) => ({ kind: 'res' as const, scope: r.scope, resource: r.name })),
      ];
      for (const t of targets) void loadDesc(t.kind, t.scope, t.resource);
    }, 400);
    return () => window.clearTimeout(timer);
  }, [rows, resources, loadDesc]);

  /* ── 抽屉 ── */
  const openDrawer = (kind: 'dir' | 'res', scope: string, dir: string, resource?: string): void => {
    const entry = descOf(kind, scope, resource);
    setDrawer({ kind, scope, dir, ...(resource ? { resource } : {}) });
    setDrawerSource(entry.source);
    setDraft(entry.content);
    setReviseOpen(false);
    setReviseText('');
    setGenerating(false);
    setSaving(false);
    setDrawerPreviewing(false);
    // 预览值先顶上，再拉一次真值（本地文件可能刚被改过）
    setDescLoading(true);
    void loadDesc(kind, scope, resource).then((fresh) => {
      setDrawerSource(fresh.source);
      setDraft(fresh.content);
      setDescLoading(false);
    });
  };
  const closeDrawer = (): void => { setDrawer(null); };

  /** 打开只读预览：先铺缓存值，再拉一次最新的（内容可能刚被别处改过） */
  const openPreview = (kind: 'dir' | 'res', scope: string, dir: string, resource?: string): void => {
    setPreview({ kind, scope, dir, ...(resource ? { resource } : {}) });
    setPreviewEntry(descOf(kind, scope, resource));
    setPreviewLoading(true);
    void loadDesc(kind, scope, resource).then((fresh) => {
      setPreviewEntry(fresh);
      setPreviewLoading(false);
    });
  };

  /**
   * 抽屉内切换「渲染预览」：**不关抽屉、不换弹框**，底栏的 AI 生成/修改/保存都还在。
   *
   * 为什么不复用只读弹框：从抽屉跳到弹框会把编辑按钮挡住（用户实测反馈"编辑按钮没了"）。
   * 行内的只读弹框仍保留（列表里点缩略/预览图标时用），两者职责分开。
   */
  const toggleDrawerPreview = (): void => { setDrawerPreviewing((v) => !v); };

  useEffect(() => {
    // ★ 预览弹框可从**行内**打开（此时 drawer 为 null）：早退条件必须把它算进来，
    //   否则 Esc 关不掉它（用户以为"弹框卡住了"）。
    if (!drawer && !preview && !plan) return;
    const t = window.setTimeout(() => drawerRef.current?.focus(), 30);
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') {
        if (preview) setPreview(null);
        else if (plan) setPlan(null);
        else setDrawer(null);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => { window.clearTimeout(t); window.removeEventListener('keydown', onKey); };
  }, [drawer, plan, preview]);

  /* ── 描述：AI 生成 / 修改（真实调用；只产草稿，保存仍要手动点）── */
  const aiGenerate = (): void => {
    if (!drawer || readOnly) return;
    setGenerating(true);
    // ★ 不清空草稿：调用失败时 textarea 会重新出现，清空等于把用户没保存的内容弄丢
    void generateDirAgents(drawer.scope, { ...(drawer.resource ? { resource: drawer.resource } : {}) })
      .then((r) => {
        if (!r.ok) { showToast(r.error ?? '生成失败', true); return; }
        setDraft(r.content ?? '');
        showToast(r.truncated ? '已生成草稿（目录树较长，只看了前 150 项）：确认后保存' : '已生成草稿：确认后保存');
      })
      .catch((err: Error) => showToast(err.message || '生成失败', true))
      .finally(() => setGenerating(false));
  };

  const aiRevise = (): void => {
    if (!drawer || readOnly) return;
    const cmd = reviseText.trim();
    if (!cmd) { showToast('先写一句想改什么', true); return; }
    setGenerating(true);
    void generateDirAgents(drawer.scope, {
      ...(drawer.resource ? { resource: drawer.resource } : {}),
      instruction: cmd,
      ...(draft.trim() ? { current: draft } : {}),
    })
      .then((r) => {
        if (!r.ok) { showToast(r.error ?? '修改失败', true); return; }
        setDraft(r.content ?? '');
        setReviseOpen(false);
        setReviseText('');
        showToast('已按指令更新草稿：确认后保存');
      })
      .catch((err: Error) => showToast(err.message || '修改失败', true))
      .finally(() => setGenerating(false));
  };

  const saveDesc = (): void => {
    if (!drawer || readOnly) return;
    const d = drawer;
    setSaving(true);
    void saveDirAgents(d.scope, draft, d.resource)
      .then(() => {
        setDescs((prev) => ({
          ...prev,
          [descKey(d.kind, d.scope, d.resource)]: { source: 'kb', content: draft },
        }));
        setSaving(false);
        setDrawer(null);
        showToast('已写入知识库（含向量索引重建）');
      })
      .catch((err: Error) => {
        setSaving(false);
        showToast(err.message || '保存失败', true);
      });
  };

  /* ── 同步（mock）── */
  const syncNow = (kind: 'dir' | 'res', scope: string, name?: string): void => {
    const key = descKey(kind, scope, name);
    setSyncStates((prev) => ({ ...prev, [key]: { ...prev[key], busy: true } }));
    window.setTimeout(() => {
      setSyncStates((prev) => ({ ...prev, [key]: { busy: false, text: '已同步 · 刚刚' } }));
      showToast('已拉取最新（mock：不会导入知识库）');
    }, 1400);
  };

  const openPlan = (kind: 'dir' | 'res', scope: string, dir: string, name?: string): void => {
    const meta = mockMeta(dir);
    setPlan({ kind, scope, ...(name ? { resource: name } : {}) });
    // 已有计划摘要 → 表单初值；没有就按默认「每 30 分钟」且关闭
    setPlanForm(formFromSummary(syncStates[descKey(kind, scope, name)]?.text ?? meta.sync));
  };

  const savePlan = (): void => {
    if (!plan) return;
    const check = validateScheduleForm(planForm);
    if (!check.ok) {
      showToast(check.message ?? '同步计划填写有误', true);
      return;
    }
    const key = descKey(plan.kind, plan.scope, plan.resource);
    if (!planForm.enabled) {
      setSyncStates((prev) => ({ ...prev, [key]: { busy: false, text: '' } }));
      showToast('已关闭定时同步（前端 mock）');
      setPlan(null);
      return;
    }
    const summary = summaryFromForm(planForm);
    setSyncStates((prev) => ({ ...prev, [key]: { busy: false, text: summary } }));
    showToast(`已保存同步计划：${summary}（前端 mock）`);
    setPlan(null);
  };

  /* ── 新增 / 移除 ── */
  const addDir = (): void => {
    const scope = newScope.trim();
    const dir = newDir.trim();
    if (!scope || !dir) { setAddErr('请选择 scope 并填写绝对路径。'); return; }
    if (!dir.startsWith('/')) { setAddErr('目录必须是绝对路径（以 / 开头）。'); return; }
    if (rows.some((r) => r.scope === scope)) { setAddErr(`scope「${scope}」已有映射，先移除再加。`); return; }
    setAddErr('');
    setNewScope('');
    setNewDir('');
    onAdd(scope, dir);
    showToast('已添加映射：点描述列的编辑按钮生成 KIAGENTS.md');
  };

  const addResource = (): void => {
    const scope = resScope.trim();
    const name = resName.trim();
    const dir = resDir.trim();
    if (!scope) { setResErr('先选择这个资源属于哪个库。'); return; }
    if (!name || !dir) { setResErr('请填写资源名与目录。'); return; }
    if (!dir.startsWith('/')) { setResErr('目录必须是绝对路径。'); return; }
    const err = onAddResource(scope, name, dir);
    if (err) { setResErr(err); return; }
    setResErr('');
    setResScope('');
    setResName('');
    setResDir('');
    showToast('已添加资源目录');
  };

  /* ── 渲染小件 ── */
  const typeBadge = (meta: DirMeta): JSX.Element => {
    if (meta.type === 'bad') return <span className="ar-type ar-type--bad">不可读</span>;
    if (meta.type === 'git') return <span className="ar-type ar-type--git">git</span>;
    return <span className="ar-type ar-type--dir">目录</span>;
  };

  const syncCell = (key: string, meta: DirMeta): JSX.Element => {
    const st = syncStates[key] ?? {};
    if (meta.type !== 'git') {
      return <span className="ar-sync"><span className="ar-sync__dot ar-sync__dot--idle" /><span className="ar-sync__text">普通目录</span></span>;
    }
    const busy = st.busy === true;
    const text = busy ? '同步中…' : (st.text ?? meta.sync ?? '未开启');
    const dot = busy ? ' ar-sync__dot--busy' : (st.text || meta.sync ? '' : ' ar-sync__dot--idle');
    return <span className="ar-sync"><span className={`ar-sync__dot${dot}`} /><span className="ar-sync__text">{text}</span></span>;
  };

  /** 描述缩略：去掉 markdown 记号，压成一行前 28 字（点开看全文） */
  const descSnippet = (content: string): string => {
    const flat = content
      .replace(/^#{1,6}\s*/gm, '')
      .replace(/```[\s\S]*?```/g, ' ')
      .replace(/[*_`>~]/g, '')
      .replace(/\s+/g, ' ')
      .trim();
    return flat.length > 28 ? `${flat.slice(0, 28)}…` : flat;
  };

  /**
   * 描述列的细胞：有内容 → 缩略文本（可点开只读预览）；
   * 没内容 / 读取失败 → 状态标签（不可点，避免点开一个空框）。
   */
  const descCell = (entry: DescEntry, onOpen: () => void): JSX.Element => {
    if (entry.source === 'err') return <span className="ar-desc__tag ar-desc__tag--err">读取失败</span>;
    const text = entry.content.trim();
    if (!text) return <span className="ar-desc__tag ar-desc__tag--none">未生成</span>;
    return (
      <button
        type="button"
        className={`ar-desc__snippet${entry.source === 'local' ? ' ar-desc__snippet--local' : ''}`}
        title={`点击预览描述（只读）${entry.source === 'local' ? ' · 目录本地文件优先' : ''}`}
        onClick={onOpen}
      >
        {entry.source === 'local' ? <LockIcon /> : null}
        {descSnippet(text)}
      </button>
    );
  };

  const dirsConfigured = rows.filter((r) => r.dir.trim()).length;

  const drawerIsLocal = drawerSource === 'local';

  return (
    <div className="ar-panel">
      {/* ① 代码目录 */}
      <section className="ar-card" aria-labelledby="arDirs">
        <div className="ar-card__head">
          <span className="ar-card__title" id="arDirs">① 代码目录（按 scope 映射）</span>
          <span className="ar-card__badge">{dirsConfigured} 个库已配置</span>
          <span className="ar-card__sp" />
          {/* 只在"有未保存改动 / 保存失败"时露出来：demo 的常态是没有任何状态徽标 */}
          {badge.text.includes('未保存') || badge.cls.includes('--err') ? (
            <span className={`ar-card__badge${badge.cls.includes('--err') ? ' ar-card__badge--err' : ''}`}>{badge.text}</span>
          ) : null}
        </div>
        <p className="ar-card__hint">
          配置「对话 / 分析 / 追问 / 沉淀 / MCP」可只读访问的本地目录；
          <b>只按 scope 映射生效</b>（未映射的库没有可读目录），视图会话按成员库各自的映射读取。
        </p>

        <div className="ar-table" role="table" aria-label="代码目录映射">
          <div className="ar-table__row ar-table__row--head" role="row">
            <span role="columnheader">scope</span>
            <span role="columnheader">目录</span>
            <span role="columnheader">类型</span>
            <span role="columnheader">同步</span>
            <span role="columnheader">描述</span>
            <span role="columnheader" style={{ textAlign: 'right' }}>操作</span>
          </div>

          {rows.length === 0 && (
            <div className="ar-empty">
              <p>还没有配置任何代码目录</p>
              <p style={{ color: 'var(--ki-color-text-subtle)' }}>未映射的库不会兜底读取；先加一个 scope → 目录。</p>
            </div>
          )}

          {rows.map((row, idx) => {
            const meta = mockMeta(row.dir);
            const err = meta.type === 'bad';
            const entry = descOf('dir', row.scope);
            const key = `dir:${row.scope}`;
            const confirming = removing === row.scope;
            return (
              <div
                className={`ar-table__row${err ? ' ar-table__row--err' : ''}`}
                role="row"
                key={`${row.scope}-${idx}`}
              >
                <span role="cell">
                  <span className="ar-scope" title={row.scope}>{row.scope || '未命名'}</span>
                </span>
                <span className="ar-dir" role="cell" title={row.dir}>{row.dir || '（未填写）'}</span>
                <span role="cell">{typeBadge(meta)}</span>
                <span role="cell">{syncCell(key, meta)}</span>
                <span role="cell" className="ar-desc">
                  {err
                    ? <span className="ar-desc__tag ar-desc__tag--err">读取失败</span>
                    : descCell(entry, () => openPreview('dir', row.scope, row.dir))}
                </span>
                <span className="ar-ops" role="cell">
                  {confirming ? (
                    <>
                      <span style={{ fontSize: 'var(--ki-font-size-xs)', color: 'var(--ki-color-danger-ink)' }}>确认移除？</span>
                      <button type="button" className="ar-btn" style={{ minHeight: 24, padding: '0 8px' }} onClick={() => { setRemoving(null); onRemove(idx); }}>确认</button>
                      <button type="button" className="ar-btn ar-btn--ghost" style={{ minHeight: 24, padding: '0 8px' }} onClick={() => setRemoving(null)}>取消</button>
                    </>
                  ) : (
                    <>
                      <button
                        type="button"
                        className="ar-iconbtn"
                        aria-label={`预览 ${row.scope || '该行'} 的描述`}
                        title={entry.content.trim() ? '预览描述（只读）' : '还没有描述可预览'}
                        disabled={!entry.content.trim()}
                        onClick={() => openPreview('dir', row.scope, row.dir)}
                      >
                        <Icon name="file" />
                      </button>
                      <button
                        type="button"
                        className="ar-iconbtn"
                        aria-label={`编辑 ${row.scope || '该行'} 的描述`}
                        title={err ? '目录不可读，无法生成描述' : '编辑描述'}
                        disabled={readOnly || err}
                        onClick={() => openDrawer('dir', row.scope, row.dir)}
                      >
                        <Icon name="edit" />
                      </button>
                      <button
                        type="button"
                        className="ar-iconbtn"
                        aria-label="立即同步"
                        title={meta.type !== 'git' ? '普通目录无同步' : (meta.managed ? '立即同步' : '非托管目录，不支持自动同步')}
                        disabled={readOnly || meta.type !== 'git' || !meta.managed || syncStates[key]?.busy === true}
                        onClick={() => syncNow('dir', row.scope)}
                      >
                        <Icon name="refresh" />
                      </button>
                      <button
                        type="button"
                        className="ar-iconbtn"
                        aria-label="同步计划"
                        title="同步计划"
                        disabled={readOnly || meta.type !== 'git' || !meta.managed}
                        onClick={() => openPlan('dir', row.scope, row.dir)}
                      >
                        <Icon name="clock" />
                      </button>
                      <button
                        type="button"
                        className="ar-iconbtn ar-iconbtn--danger"
                        aria-label="移除映射"
                        disabled={readOnly}
                        onClick={() => setRemoving(row.scope)}
                      >
                        <Icon name="trash" />
                      </button>
                    </>
                  )}
                </span>
              </div>
            );
          })}
        </div>

        {!readOnly && (
          <div className="ar-add">
            <div style={{ width: 190 }}>
              <ScopeMultiPicker
                single
                scopes={scopes.filter((s) => !rows.some((r) => r.scope === s.scope))}
                value={newScope ? [newScope] : []}
                onChange={(next) => { setAddErr(''); setNewScope(next[0] ?? ''); }}
                maxWidth="100%"
                placeholder="选择 scope…"
                emptyHint="未选择 scope"
                showShortcutHint={false}
                {...(scopeMeta ? { optionMeta: scopeMeta } : {})}
                {...(scopeOptionTitle ? { optionTitle: scopeOptionTitle } : {})}
              />
            </div>
            <input
              className="ar-input ar-input--dir"
              placeholder="例如 /root/knowledge-indexer（绝对路径）"
              aria-label="新增映射目录"
              value={newDir}
              onChange={(e) => { setAddErr(''); setNewDir(e.target.value); }}
              onKeyDown={(e) => { if (e.key === 'Enter') addDir(); }}
            />
            <button type="button" className="ar-btn ar-btn--primary" onClick={addDir}>＋ 添加映射</button>
          </div>
        )}
        {addErr && <p className="ar-add__err">{addErr}</p>}
        {errors.length > 0 && (
          <ul className="ar-add__err" style={{ paddingLeft: 18, margin: 0 }}>
            {errors.map((msg, i) => <li key={`${i}-${msg}`}>{msg}</li>)}
          </ul>
        )}
      </section>

      {/* ② 关联资源目录 */}
      <section className="ar-card" aria-labelledby="arRes">
        <div className="ar-card__head">
          <span className="ar-card__title" id="arRes">② 关联资源目录</span>
          <span className="ar-card__badge">{resources.length} 个资源</span>
          <span className="ar-card__sp" />
          <span className="ar-card__badge">描述 / AI 生成已接入 · 同步为预览</span>
        </div>
        <p className="ar-card__hint">
          一个库可挂多个参考目录；描述落在知识库 <code>&lt;资源名&gt;/KIAGENTS.md</code>，AI 只在需要时读取。
        </p>

        <div className="ar-table" role="table" aria-label="关联资源目录">
          <div className="ar-table__row ar-table__row--head" role="row">
            <span role="columnheader">所属库 / 资源名</span>
            <span role="columnheader">目录</span>
            <span role="columnheader">类型</span>
            <span role="columnheader">同步</span>
            <span role="columnheader">描述</span>
            <span role="columnheader" style={{ textAlign: 'right' }}>操作</span>
          </div>

          {resources.length === 0 && (
            <div className="ar-empty">
              <p>还没有关联资源目录</p>
              <p style={{ color: 'var(--ki-color-text-subtle)' }}>给这个库挂上参考仓库（如接口文档、SDK 示例），AI 需要时才读。</p>
            </div>
          )}

          {resources.map((res) => {
            const meta = mockMeta(res.dir);
            const rowKey = `${res.scope}:${res.name}`;
            const key = descKey('res', res.scope, res.name);
            const entry = descOf('res', res.scope, res.name);
            const confirming = resRemoving === rowKey;
            return (
              <div className="ar-table__row" role="row" key={rowKey}>
                <span role="cell" title={`所属库：${res.scope}`}>
                  <span className="ar-res-scope">{res.scope}</span>
                  <span className="ar-scope">{res.name}</span>
                </span>
                <span className="ar-dir" role="cell" title={res.dir}>{res.dir}</span>
                <span role="cell">{typeBadge(meta)}</span>
                <span role="cell">{syncCell(key, meta)}</span>
                <span role="cell" className="ar-desc">
                  {descCell(entry, () => openPreview('res', res.scope, res.dir, res.name))}
                </span>
                <span className="ar-ops" role="cell">
                  {confirming ? (
                    <>
                      <span style={{ fontSize: 'var(--ki-font-size-xs)', color: 'var(--ki-color-danger-ink)' }}>确认移除？</span>
                      <button type="button" className="ar-btn" style={{ minHeight: 24, padding: '0 8px' }} onClick={() => { setResRemoving(null); onRemoveResource(res.scope, res.name); showToast('已移除（知识库里的 KIAGENTS.md 保留）'); }}>确认</button>
                      <button type="button" className="ar-btn ar-btn--ghost" style={{ minHeight: 24, padding: '0 8px' }} onClick={() => setResRemoving(null)}>取消</button>
                    </>
                  ) : (
                    <>
                      <button
                        type="button"
                        className="ar-iconbtn"
                        aria-label={`预览 ${res.name} 的描述`}
                        title={entry.content.trim() ? '预览描述（只读）' : '还没有描述可预览'}
                        disabled={!entry.content.trim()}
                        onClick={() => openPreview('res', res.scope, res.dir, res.name)}
                      >
                        <Icon name="file" />
                      </button>
                      <button type="button" className="ar-iconbtn" aria-label={`编辑 ${res.name} 的描述`} title="编辑描述" disabled={readOnly} onClick={() => openDrawer('res', res.scope, res.dir, res.name)}>
                        <Icon name="edit" />
                      </button>
                      <button type="button" className="ar-iconbtn" aria-label="立即同步" title={meta.managed ? '立即同步' : '非托管目录，不支持自动同步'} disabled={readOnly || meta.type !== 'git' || !meta.managed} onClick={() => syncNow('res', res.scope, res.name)}>
                        <Icon name="refresh" />
                      </button>
                      <button type="button" className="ar-iconbtn" aria-label="同步计划" title="同步计划" disabled={readOnly || meta.type !== 'git' || !meta.managed} onClick={() => openPlan('res', res.scope, res.dir, res.name)}>
                        <Icon name="clock" />
                      </button>
                      <button type="button" className="ar-iconbtn ar-iconbtn--danger" aria-label="移除资源" disabled={readOnly} onClick={() => setResRemoving(rowKey)}>
                        <Icon name="trash" />
                      </button>
                    </>
                  )}
                </span>
              </div>
            );
          })}
        </div>

        {!readOnly && (
          <div className="ar-add">
            <ScopeMultiPicker
              single
              scopes={scopes.filter((s) => !resources.some((r) => r.scope === s.scope && r.dir === ''))}
              value={resScope ? [resScope] : []}
              onChange={(next) => { setResErr(''); setResScope(next[0] ?? ''); }}
              maxWidth={180}
              placeholder="所属库…"
              emptyHint="选库"
              {...(scopeMeta ? { optionMeta: scopeMeta } : {})}
              {...(scopeOptionTitle ? { optionTitle: scopeOptionTitle } : {})}
            />
            <input className="ar-input ar-input--name" placeholder="资源名（如 api-docs）" aria-label="资源名" value={resName} onChange={(e) => { setResErr(''); setResName(e.target.value); }} />
            <input className="ar-input ar-input--dir" placeholder="例如 /root/api-docs（绝对路径）" aria-label="资源目录" value={resDir} onChange={(e) => { setResErr(''); setResDir(e.target.value); }} onKeyDown={(e) => { if (e.key === 'Enter') addResource(); }} />
            <button type="button" className="ar-btn" onClick={addResource}>＋ 添加资源</button>
          </div>
        )}
        {resErr && <p className="ar-add__err">{resErr}</p>}
      </section>

      {/* 描述抽屉 */}
      {drawer && (
        <>
          <div className="ar-scrim" onClick={closeDrawer} />
          <aside className="ar-drawer" role="dialog" aria-modal="true" aria-labelledby="arDrawerTitle">
            <div className="ar-drawer__head">
              <span className="ar-drawer__title" id="arDrawerTitle">目录描述 · KIAGENTS.md</span>
              <span className="ar-drawer__sp" />
              <button type="button" className="ar-iconbtn" aria-label="关闭" onClick={closeDrawer}>
                <Icon name="x" />
              </button>
            </div>
            <div className="ar-drawer__meta">
              <span className="ar-scope">{drawer.scope || '（未命名）'}</span>
              <span className="ar-drawer__path">{drawer.dir}</span>
              <span>
                {drawerIsLocal
                  ? <span className="ar-desc__tag ar-desc__tag--local"><LockIcon />本地文件优先（只读）</span>
                  : <span className="ar-desc__tag ar-desc__tag--ok">● 知识库副本（可编辑）</span>}
                <span style={{ marginLeft: 8, fontSize: 'var(--ki-font-size-xs)', color: 'var(--ki-color-text-subtle)' }}>
                  {descLoading
                    ? '读取中…'
                    : drawerIsLocal
                      ? '目录本地文件存在时以它为准；改这里只影响知识库副本'
                      : '保存后写入知识库并重建向量索引'}
                </span>
              </span>
            </div>
            <div className="ar-drawer__body">
              {generating && (
                <>
                  <div className="ar-skeleton"><span /><span /><span /><span /></div>
                  <p className="ar-gen-note"><span className="ar-spinner" />正在读取目录结构（忽略 .git / node_modules）…</p>
                </>
              )}
              {!generating && drawerPreviewing && (
                <div className="ar-preview__body ki-markdown">
                  {draft.trim()
                    ? (
                      <MarkdownPreview
                        text={draft}
                        assetBase={{ scope: drawer.scope, group: drawer.resource ?? '' }}
                      />
                    )
                    : <p className="ar-gen-note">还没有内容：切回「编辑」写点什么，或用「AI 生成」。</p>}
                </div>
              )}
              {!generating && !drawerPreviewing && (
                <textarea
                  ref={drawerRef}
                  value={draft}
                  disabled={readOnly || drawerIsLocal}
                  placeholder="还没有描述。可以点「AI 生成」，或直接写这个目录是干什么的、结构怎么分。"
                  aria-label="KIAGENTS.md 内容"
                  onChange={(e) => setDraft(e.target.value)}
                />
              )}
              {reviseOpen && !generating && (
                <div className="ar-add">
                  <input
                    className="ar-input ar-input--dir"
                    placeholder="想改什么？例如：补上模块职责和常见改动点"
                    aria-label="AI 修改指令"
                    value={reviseText}
                    onChange={(e) => setReviseText(e.target.value)}
                    onKeyDown={(e) => { if (e.key === 'Enter') aiRevise(); }}
                  />
                  <button type="button" className="ar-btn" onClick={aiRevise}>开始修改</button>
                </div>
              )}
            </div>
            <div className="ar-drawer__foot">
              <button type="button" className="ar-btn" disabled={generating || descLoading} onClick={toggleDrawerPreview}>
                {drawerPreviewing ? '编辑' : '预览'}
              </button>
              <button type="button" className="ar-btn" disabled={readOnly || generating || drawerIsLocal} onClick={aiGenerate}>AI 生成</button>
              <button type="button" className="ar-btn" disabled={readOnly || generating || drawerIsLocal} onClick={() => setReviseOpen((v) => !v)}>AI 修改</button>
              {drawerIsLocal && (
                <button type="button" className="ar-btn ar-btn--ghost" disabled={readOnly} onClick={() => { setDrawerSource('kb'); showToast('已切换为可编辑：点「保存」即把本地内容写入知识库副本'); }}>以本地内容覆盖知识库</button>
              )}
              <span className="ar-drawer__count">{`${(draft.length / 1000).toFixed(1)}K / 4K`}</span>
              <button type="button" className="ar-btn ar-btn--ghost" onClick={closeDrawer}>取消</button>
              <button type="button" className="ar-btn ar-btn--primary" disabled={readOnly || generating || saving || drawerIsLocal || descLoading} onClick={saveDesc}>{saving ? '保存中…' : '保存'}</button>
            </div>
          </aside>
        </>
      )}

      {/* 描述预览（只读弹框）：只有"看"，没有输入框与保存 */}
      {preview && (
        <>
          <div className="ar-scrim" onClick={() => setPreview(null)} />
          <aside className="ar-drawer ar-drawer--preview" role="dialog" aria-modal="true" aria-labelledby="arPreviewTitle">
            <div className="ar-drawer__head">
              <span className="ar-drawer__title" id="arPreviewTitle">目录描述 · 预览</span>
              <span className="ar-drawer__sp" />
              <button type="button" className="ar-iconbtn" aria-label="关闭预览" onClick={() => setPreview(null)}>
                <Icon name="x" />
              </button>
            </div>
            <div className="ar-drawer__meta">
              <span className="ar-scope">{preview.resource ? `${preview.scope} / ${preview.resource}` : (preview.scope || '（未命名）')}</span>
              <span className="ar-drawer__path">{preview.dir}</span>
              <span>
                {previewEntry.source === 'local'
                  ? <span className="ar-desc__tag ar-desc__tag--local"><LockIcon />本地文件优先（只读）</span>
                  : previewEntry.source === 'kb'
                    ? <span className="ar-desc__tag ar-desc__tag--ok">● 知识库副本</span>
                    : null}
                <span style={{ marginLeft: 8, fontSize: 'var(--ki-font-size-xs)', color: 'var(--ki-color-text-subtle)' }}>
                  {previewLoading ? '读取中…' : '只读预览 · 需要修改请用铅笔按钮'}
                </span>
              </span>
            </div>
            <div className="ar-drawer__body">
              {previewLoading && <div className="ar-skeleton"><span /><span /><span /><span /></div>}
              {!previewLoading && (
                previewEntry.content.trim()
                  ? (
                    <div className="ar-preview__body ki-markdown">
                      <MarkdownPreview
                        text={previewEntry.content}
                        assetBase={{ scope: preview.scope, group: preview.resource ?? '' }}
                      />
                    </div>
                  )
                  : <p className="ar-gen-note">还没有描述：可以点铅笔按钮手写，或用「AI 生成」。</p>
              )}
            </div>
            <div className="ar-drawer__foot">
              <span className="ar-drawer__sp" />
              <button type="button" className="ar-btn ar-btn--primary" onClick={() => setPreview(null)}>关闭</button>
            </div>
          </aside>
        </>
      )}

      {/* 同步计划弹窗 */}
      {plan && (
        <>
          <div className="ar-scrim" onClick={() => setPlan(null)} />
          <div className="ar-modal" role="dialog" aria-modal="true" aria-labelledby="arPlanTitle">
            <div className="ar-modal__head">
              <span className="ar-modal__title" id="arPlanTitle">同步计划 · {plan.scope}</span>
              <span className="ar-drawer__sp" />
              <button type="button" className="ar-iconbtn" aria-label="关闭" onClick={() => setPlan(null)}>
                <Icon name="x" />
              </button>
            </div>
            <div className="ar-modal__body">
              <p className="ar-field__hint">仅对 ki 托管的 git 目录生效；你自己的 git 工作仓库只读，不会自动 pull。</p>
              {/*
                * 复用数据源行内编辑的定时表单（2026-12-14 抽成公共件 `ScheduleFormFields`）：
                * 同一套「启用开关 + 周期/指定时间 + 日历面板 + 重复 + 校验提示」，
                * 避免两处各写一套导致 DateTimePicker 接入方式与文案漂移。
                */}
              <ScheduleFormFields
                form={planForm}
                onChange={(patch) => setPlanForm((prev) => ({ ...prev, ...patch }))}
                switchLabel="启用定时同步"
                offNote="关闭后不再自动 pull；手动「立即同步」仍可用。"
              />
            </div>
            <div className="ar-modal__foot">
              <button type="button" className="ar-btn" onClick={() => { const t = plan; setPlan(null); syncNow(t.kind, t.scope); }}>立即同步</button>
              <span className="ar-card__sp" />
              <button type="button" className="ar-btn ar-btn--ghost" onClick={() => setPlan(null)}>取消</button>
              <button type="button" className="ar-btn ar-btn--primary" onClick={savePlan}>保存</button>
            </div>
          </div>
        </>
      )}

      {toast && <div className={`ar-toast${toast.err ? ' ar-toast--err' : ''}`} role="status">{toast.text}</div>}
    </div>
  );
}
