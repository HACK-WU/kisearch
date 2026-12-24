/**
 * AiResourcesPanel.tsx —— 「AI 资源」设置页（2026-12-14）
 *
 * 视觉真源：`demo/ai-resources/index.html`（已确认稿；实施期不就地改 demo，要改先回报）。
 * 数据来源（2026-12-14 起）：
 *   · 代码目录 / 关联资源目录：**真实配置**，草稿与落盘都由 `PromptConfigLayer` 持有，
 *     本组件只通过 props 回传动作（`onAdd` / `onRemove` / `onAddResource` …）；
 *   · KIAGENTS 描述：**真实读写** `/api/ai-resources/agents`（读本地文件优先，写知识库副本）；
 *   · 目录类型 / 同步状态 / 立即同步 / 同步计划：走 `/api/ai-resources/sync*`（切片 5），
 *     只快进（fetch + ff-only），**不导入知识库**；非 git 目录不给同步入口。
 */

import { useCallback, useEffect, useRef, useState, type JSX, type ReactElement } from 'react';

import { Icon } from '@/components/icons';
import { IconTip } from '@/components/IconTip';
import { LlmGateNotice } from '@/components/LlmGateNotice';
import { LLM_GATE_HINT } from '@/lib/aiSettingsUrl';
import { copyText } from '@/lib/clipboard';
import { toast as globalToast } from '@/components/Toast';
import { ScopeMultiPicker } from '@/components/ScopeMultiPicker';
import { ScheduleFormFields } from '@/components/ScheduleFormFields';
import {
  formatDateTime, formatShortTime, validateScheduleForm, type ScheduleFormState,
} from '@/lib/datasourceSchedule';
import type { ScopeInfo } from '@/api/mcpClient';
import {
  getDirAgents, getDirSync, runDirSync, saveDirAgents, saveDirSyncSchedule,
  switchDirSyncBranch,
  type DirSyncSchedule, type DirSyncStatus,
} from '@/api/aiResourcesApi';
import {
  clearDirAgentsDraft, clearDirAgentsTask, dirAgentsKey, pruneDirAgentsTasks,
  readDirAgentsTask, startDirAgentsGenerate, useDirAgentsTasks, type DirAgentsTask,
} from '@/lib/dirAgentsTasks';
import { MarkdownPreview } from '@/components/MarkdownPreview';
import '@/styles/ai-resources.css';

export interface AiResourceDirRow {
  scope: string;
  dir: string;
}

export interface AiResourcesPanelProps {
  readOnly: boolean;
  /** LLM 是否已配置（缺省 true）：false 时目录描述的「AI 生成 / AI 修改」禁用并提示（不影响手写与保存） */
  llmReady?: boolean;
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

/** 行上的同步元信息：来自 `/api/ai-resources/sync`（不 fetch，可随渲染刷新） */
interface DirMeta {
  /** false = 还没拿到后端状态（不要先渲染成"普通目录"再跳成 git） */
  loaded: boolean;
  type: 'git' | 'dir' | 'bad';
  syncing: boolean;
  /** 真实仓库根：用于判断"同一仓库被几行映射" */
  repoRoot: string | null;
  branch: string | null;
  upstream: string | null;
  behind: number;
  ahead: number;
  /** 服务端已脱敏；无 origin 为 null */
  remoteUrl: string | null;
  plan: DirSyncStatus['plan'];
  lastSync: DirSyncStatus['lastSync'];
  /** 后端错误码（非 git / 不可读 / 不存在），用于 tooltip 与"为什么不给同步按钮" */
  code?: string;
}

const EMPTY_META: DirMeta = {
  loaded: false, type: 'dir', syncing: false,
  repoRoot: null, branch: null, upstream: null, behind: 0, ahead: 0, remoteUrl: null,
  plan: null, lastSync: null,
};

type DescSource = 'local' | 'kb' | 'none' | 'err';

interface DescEntry {
  source: DescSource;
  content: string;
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

/** 目标 key：复用任务 store 的编码规则（scope / resource 含冒号时也不撞车） */
function descKey(kind: 'dir' | 'res', scope: string, resource?: string): string {
  return dirAgentsKey(kind, scope, resource);
}

/** 后端 schedule → 表单（弹窗初值） */
function formFromSchedule(schedule: DirSyncSchedule): ScheduleFormState {
  if (schedule.mode === 'interval') {
    return {
      ...DEFAULT_SCHEDULE_FORM,
      enabled: schedule.enabled,
      mode: 'interval',
      intervalValue: String(schedule.intervalValue ?? 30),
      intervalUnit: schedule.intervalUnit ?? 'minute',
      at: '',
      repeat: 'daily',
    };
  }
  return {
    ...DEFAULT_SCHEDULE_FORM,
    enabled: schedule.enabled,
    mode: 'at',
    at: schedule.at ?? '',
    repeat: schedule.repeat ?? 'daily',
  };
}

/** 后端 schedule → 行上的摘要（与数据源列表同一套人话） */
function summaryFromSchedule(schedule: DirSyncSchedule): string {
  if (!schedule.enabled) return '';
  if (schedule.mode === 'interval') {
    const unit = schedule.intervalUnit === 'hour' ? '小时' : schedule.intervalUnit === 'day' ? '天' : '分钟';
    return `每 ${schedule.intervalValue ?? '?'} ${unit}`;
  }
  const time = schedule.at ? schedule.at.slice(11, 16) : '--:--';
  return schedule.repeat === 'daily' ? `每天 ${time}` : `一次 ${time}`;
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
    readOnly, llmReady = true, rows, scopes, badge, onRemove, onAdd,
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
  /** 目录同步状态（key = `${kind}:${scope}[:name]`）；真实数据，失败也记下 code */
  const [syncMeta, setSyncMeta] = useState<Record<string, DirMeta>>({});

  const [drawer, setDrawer] = useState<{ kind: 'dir' | 'res'; scope: string; dir: string; resource?: string } | null>(null);
  /** 只读预览（与编辑抽屉分开：预览不加载编辑器、没有任何写入口） */
  const [preview, setPreview] = useState<{ kind: 'dir' | 'res'; scope: string; dir: string; resource?: string } | null>(null);
  const [previewEntry, setPreviewEntry] = useState<DescEntry>({ source: 'none', content: '' });
  const [previewLoading, setPreviewLoading] = useState(false);
  /** 抽屉内的渲染预览开关（不离开抽屉，编辑按钮仍在） */
  const [drawerPreviewing, setDrawerPreviewing] = useState(false);
  const [draft, setDraft] = useState('');
  const [drawerSource, setDrawerSource] = useState<DescSource>('none');
  const dirAgentsTasks = useDirAgentsTasks();
  const [reviseOpen, setReviseOpen] = useState(false);
  const [reviseText, setReviseText] = useState('');
  const [saving, setSaving] = useState(false);
  /** 行内的「立即同步」二次确认：值为该行 key（同一时刻只确认一行） */
  const [syncConfirm, setSyncConfirm] = useState<string | null>(null);
  const [plan, setPlan] = useState<{
    kind: 'dir' | 'res';
    scope: string;
    dir: string;
    resource?: string;
    /** 打开弹窗那一刻的分支快照（切换成功后本地同步更新） */
    branch: string | null;
    upstream: string | null;
    behind: number;
    remoteUrl: string | null;
    repoRoot: string | null;
  } | null>(null);
  /** 同步计划表单：与数据源行内编辑**同一套** ScheduleFormState（复用公共件 ScheduleFormFields） */
  const [planForm, setPlanForm] = useState<ScheduleFormState>(DEFAULT_SCHEDULE_FORM);
  /** 计划弹窗里的目标分支（可编辑；默认当前分支） */
  const [planBranch, setPlanBranch] = useState('');
  /** 计划弹窗页脚的「立即同步」二次确认 */
  const [planSyncConfirm, setPlanSyncConfirm] = useState(false);
  const [planSaving, setPlanSaving] = useState(false);
  const drawerRef = useRef<HTMLTextAreaElement>(null);
  /** 每次打开抽屉递增：旧 openDrawer 的 loadDesc 晚到时不得回写当前抽屉 */
  const openSeqRef = useRef(0);
  /** 确认态默认焦点落「取消」：Enter 不会把同步发出去（与数据源确认弹窗同口径） */
  const syncCancelRef = useRef<HTMLButtonElement>(null);
  const planSyncCancelRef = useRef<HTMLButtonElement>(null);

  const drawerTargetKey = drawer ? descKey(drawer.kind, drawer.scope, drawer.resource) : '';
  const drawerTask = drawerTargetKey ? dirAgentsTasks[drawerTargetKey] : undefined;
  const generating = drawerTask?.runToken != null;
  const drawerDraftRev = drawerTask?.draftRev ?? -1;
  const targetTask = (kind: 'dir' | 'res', scope: string, resource?: string): DirAgentsTask | undefined => (
    dirAgentsTasks[descKey(kind, scope, resource)]
  );

  /**
   * 统一提示：走全局 `Toast`（顶部居中、复用 notice 令牌）。
   * 别在面板里自建 fixed 底部条 —— 它会落在卡片下方、看起来像页面元素而不是提示，
   * 而且与其它页面的失败/成功提示样式不一致（用户实测反馈）。
   */
  const showToast = useCallback((text: string, err = false): void => {
    globalToast.push({ tone: err ? 'danger' : 'success', text, autoDismiss: true });
  }, []);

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
    const key = descKey(kind, scope, resource);
    const entry = descOf(kind, scope, resource);
    // 待保存草稿优先于已保存缓存；生成中保持 store 里的在途状态（不重置）
    const pendingDraft = readDirAgentsTask(key)?.draft ?? null;
    setDrawer({ kind, scope, dir, ...(resource ? { resource } : {}) });
    setDrawerSource(entry.source);
    setDraft(pendingDraft !== null ? pendingDraft : entry.content);
    setReviseOpen(false);
    setReviseText('');
    setSaving(false);
    setDrawerPreviewing(false);
    // 预览值先顶上，再拉一次真值（本地文件可能刚被改过）
    const seq = ++openSeqRef.current;
    setDescLoading(true);
    void loadDesc(kind, scope, resource).then((fresh) => {
      if (seq !== openSeqRef.current) return;
      setDrawerSource(fresh.source);
      // 有待保存草稿 / 生成中时，不被服务端已保存内容覆盖
      if (readDirAgentsTask(key)?.draft == null) setDraft(fresh.content);
      setDescLoading(false);
    });
  };
  const closeDrawer = (): void => { setDrawer(null); };

  /** 后台生成完成时把新草稿回填到打开中的抽屉；draftRev 只在结果落 store 时变化，不覆盖用户手改 */
  useEffect(() => {
    if (!drawer || !drawerTask || drawerTask.draft === null) return;
    setDraft(drawerTask.draft);
    setReviseOpen(false);
    setReviseText('');
  }, [drawer, drawerDraftRev]);

  /** 配置刷新导致目标不再存在（别处删了映射/资源）时清理其任务与草稿 */
  useEffect(() => {
    const active = new Set<string>();
    for (const r of rows) if (r.scope) active.add(descKey('dir', r.scope));
    for (const r of resources) active.add(descKey('res', r.scope, r.name));
    pruneDirAgentsTasks(active);
  }, [rows, resources]);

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
    if (!syncConfirm) return;
    syncCancelRef.current?.focus();
  }, [syncConfirm]);
  useEffect(() => {
    if (!planSyncConfirm) return;
    planSyncCancelRef.current?.focus();
  }, [planSyncConfirm]);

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

  /* ── 描述：AI 生成 / 修改（任务与草稿在模块级 store，关闭抽屉不打断；只产草稿，保存仍要手动点）── */
  const targetOfDrawer = (): { kind: 'dir' | 'res'; scope: string; resource?: string } | null => (
    drawer
      ? { kind: drawer.kind, scope: drawer.scope, ...(drawer.resource ? { resource: drawer.resource } : {}) }
      : null
  );

  const aiGenerate = (): void => {
    const target = targetOfDrawer();
    if (!target || readOnly) return;
    if (!llmReady) { showToast(LLM_GATE_HINT, true); return; }
    startDirAgentsGenerate(target, { mode: 'generate' });
  };

  const aiRevise = (): void => {
    const target = targetOfDrawer();
    if (!target || readOnly) return;
    if (!llmReady) { showToast(LLM_GATE_HINT, true); return; }
    const cmd = reviseText.trim();
    if (!cmd) { showToast('先写一句想改什么', true); return; }
    startDirAgentsGenerate(target, {
      mode: 'revise',
      instruction: cmd,
      ...(draft.trim() ? { current: draft } : {}),
    });
  };

  const saveDesc = (): void => {
    if (!drawer || readOnly) return;
    const d = drawer;
    const key = descKey(d.kind, d.scope, d.resource);
    const pendingDraftRev = drawerTask?.draft != null ? drawerTask.draftRev : undefined;
    setSaving(true);
    void saveDirAgents(d.scope, draft, d.resource)
      .then(() => {
        setDescs((prev) => ({
          ...prev,
          [key]: { source: 'kb', content: draft },
        }));
        if (pendingDraftRev !== undefined) clearDirAgentsDraft(key, pendingDraftRev);
        setSaving(false);
        setDrawer((cur) => (cur && descKey(cur.kind, cur.scope, cur.resource) === key ? null : cur));
        showToast('已写入知识库（含向量索引重建）');
      })
      .catch((err: Error) => {
        setSaving(false);
        showToast(err.message || '保存失败', true);
      });
  };

  /* ── 同步（真实：只 fetch + ff-only，不导入知识库）── */

  /** 读一行的同步状态（行目录 / 资源目录共用） */
  const loadSyncStatus = useCallback(async (kind: 'dir' | 'res', scope: string, dir: string, name?: string): Promise<DirMeta> => {
    const key = descKey(kind, scope, name);
    if (!dir.trim()) {
      setSyncMeta((prev) => ({ ...prev, [key]: EMPTY_META }));
      return EMPTY_META;
    }
    try {
      const r = await getDirSync(scope, dir);
      const meta: DirMeta = r.ok && r.value
        ? {
            loaded: true,
            type: 'git',
            syncing: r.value.syncing,
            repoRoot: r.value.repoRoot ?? null,
            branch: r.value.branch ?? null,
            upstream: r.value.upstream ?? null,
            behind: r.value.behind ?? 0,
            ahead: r.value.ahead ?? 0,
            remoteUrl: r.value.remoteUrl ?? null,
            plan: r.value.plan,
            lastSync: r.value.lastSync,
          }
        : {
            loaded: true,
            type: r.code === 'NOT_GIT' ? 'dir' : 'bad',
            syncing: false,
            repoRoot: null,
            branch: null,
            upstream: null,
            behind: 0,
            ahead: 0,
            remoteUrl: null,
            plan: null,
            lastSync: null,
            ...(r.code ? { code: r.code } : {}),
          };
      setSyncMeta((prev) => ({ ...prev, [key]: meta }));
      return meta;
    } catch (err) {
      const meta: DirMeta = {
        loaded: true, type: 'bad', syncing: false,
        repoRoot: null, branch: null, upstream: null, behind: 0, ahead: 0, remoteUrl: null,
        plan: null, lastSync: null,
        code: (err as { code?: string }).code ?? 'STATUS_FAILED',
      };
      setSyncMeta((prev) => ({ ...prev, [key]: meta }));
      return meta;
    }
  }, []);

  /** 行渲染用：从已加载的状态取，未加载时按"普通目录"（不给假同步入口） */
  const metaOf = (kind: 'dir' | 'res', scope: string, name?: string): DirMeta => (
    syncMeta[descKey(kind, scope, name)] ?? EMPTY_META
  );

  /** 同步按钮的补充说明（分支 / 上游 / 落后；口径 = 上次 fetch，不实时打远端） */
  const syncHintOf = (meta: DirMeta): string | undefined => {
    if (meta.type !== 'git') return undefined;
    if (meta.branch === null) return 'detached HEAD：不在任何分支上';
    const upstream = meta.upstream ? ` · 上游 ${meta.upstream}` : ' · 无上游';
    const behind = meta.behind > 0 ? ` · 落后 ${meta.behind} 个提交` : '';
    return `当前 ${meta.branch}${upstream}${behind}（上次 fetch 口径）`;
  };

  const syncBlockedReason = (meta: DirMeta, dir: string): string | undefined => {
    if (readOnly) return '当前库只读：不能触发同步';
    if (!dir.trim()) return '先填写目录';
    if (!meta.loaded) return '正在检测目录类型…';
    if (meta.type === 'bad') return '目录不可读，无法同步';
    if (meta.type !== 'git') return '普通目录没有同步（只对 git 目录生效）';
    if (meta.syncing) return '正在同步中…';
    return undefined;
  };

  const planBlockedReason = (meta: DirMeta, dir: string): string | undefined => {
    if (readOnly) return '当前库只读：不能修改同步计划';
    if (!dir.trim()) return '先填写目录';
    if (!meta.loaded) return '正在检测目录类型…';
    if (meta.type === 'bad') return '目录不可读，无法设置计划';
    if (meta.type !== 'git') return '普通目录没有同步计划（只对 git 目录生效）';
    return undefined;
  };

  /** 计划弹窗「分支」行的当前态说明（口径同状态接口：不 fetch） */
  const planBranchHint = (p: NonNullable<typeof plan>): string => {
    if (p.branch === null) {
      return p.remoteUrl
        ? '当前是 detached HEAD：先切到一个分支，定时同步才能快进。'
        : '当前是 detached HEAD，且没有 origin：先配置远端与分支。';
    }
    const upstream = p.upstream ? ` · 上游 ${p.upstream}` : ' · 无上游';
    const behind = p.behind > 0 ? ` · 落后 ${p.behind} 个提交` : '';
    return `当前 ${p.branch}${upstream}${behind}`;
  };

  /** 同一仓库被几行映射（切换分支会一起影响；确认文案要写明） */
  const repoRootCount = (repoRoot: string | null): number => {
    if (!repoRoot) return 0;
    let n = 0;
    for (const row of rows) {
      if (row.dir.trim() && metaOf('dir', row.scope).repoRoot === repoRoot) n += 1;
    }
    for (const res of resources) {
      if (metaOf('res', res.scope, res.name).repoRoot === repoRoot) n += 1;
    }
    return n;
  };

  /** 切分支后刷新同一仓库的所有行（否则别的行的"当前分支"会停在旧值） */
  const refreshRepoRows = (repoRoot: string | null): void => {
    if (!repoRoot) return;
    for (const row of rows) {
      if (row.dir.trim() && metaOf('dir', row.scope).repoRoot === repoRoot) {
        void loadSyncStatus('dir', row.scope, row.dir);
      }
    }
    for (const res of resources) {
      if (metaOf('res', res.scope, res.name).repoRoot === repoRoot) {
        void loadSyncStatus('res', res.scope, res.dir, res.name);
      }
    }
  };

  // 与描述状态同款防抖预取：面板打开 / 行集合变化时拉一轮（输入路径不触发请求风暴）
  useEffect(() => {
    const timer = window.setTimeout(() => {
      for (const row of rows) {
        if (row.dir.trim()) void loadSyncStatus('dir', row.scope, row.dir);
      }
      for (const res of resources) void loadSyncStatus('res', res.scope, res.dir, res.name);
    }, 400);
    return () => window.clearTimeout(timer);
  }, [rows, resources, loadSyncStatus]);

  const syncNow = (kind: 'dir' | 'res', scope: string, dir: string, name?: string): void => {
    if (readOnly) return;
    const key = descKey(kind, scope, name);
    setSyncMeta((prev) => ({ ...prev, [key]: { ...(prev[key] ?? EMPTY_META), syncing: true } }));
    void runDirSync(scope, dir)
      .then((r) => {
        if (!r.ok) {
          showToast(r.error ?? '同步失败', true);
        } else if (r.changed) {
          showToast(`已快进 ${r.advanced ?? 0} 个提交（未导入知识库）`);
        } else {
          showToast('已是最新（未导入知识库）');
        }
      })
      .catch((err: Error) => showToast(err.message || '同步失败', true))
      .finally(() => { void loadSyncStatus(kind, scope, dir, name); });
  };

  const openPlan = (kind: 'dir' | 'res', scope: string, dir: string, name?: string): void => {
    const meta = metaOf(kind, scope, name);
    setPlan({
      kind,
      scope,
      dir,
      ...(name ? { resource: name } : {}),
      branch: meta.branch,
      upstream: meta.upstream,
      behind: meta.behind,
      remoteUrl: meta.remoteUrl,
      repoRoot: meta.repoRoot,
    });
    setPlanBranch(meta.branch ?? '');
    setPlanSyncConfirm(false);
    setPlanSaving(false);
    const schedule = meta.plan?.schedule;
    setPlanForm(schedule ? formFromSchedule(schedule) : { ...DEFAULT_SCHEDULE_FORM, enabled: false });
  };

  const copyPlanRemoteUrl = (): void => {
    const url = plan?.remoteUrl;
    if (!url) return;
    void copyText(url)
      .then(() => showToast('已复制仓库地址（已脱敏，不含凭据）'))
      .catch(() => showToast('复制失败：请手动选中地址复制', true));
  };

  const savePlan = async (): Promise<void> => {
    if (!plan || planSaving) return;
    const check = validateScheduleForm(planForm);
    if (!check.ok) {
      showToast(check.message ?? '同步计划填写有误', true);
      return;
    }
    const t = plan;
    const target = planBranch.trim();
    if (!target) {
      showToast(t.branch ? `请填写分支名（当前分支：${t.branch}）` : '先切到一个分支再保存计划', true);
      return;
    }
    const schedule = {
      enabled: planForm.enabled,
      mode: planForm.mode,
      intervalValue: planForm.mode === 'interval' ? Number(planForm.intervalValue) : null,
      intervalUnit: planForm.mode === 'interval' ? planForm.intervalUnit : null,
      at: planForm.mode === 'at' ? planForm.at : null,
      repeat: planForm.mode === 'at' ? planForm.repeat : null,
    };
    const needSwitch = target !== (t.branch ?? '');
    setPlanSaving(true);
    try {
      // 两步提交：先切分支（成功才动计划），避免"计划说 main、实际在 dev"
      if (needSwitch) {
        const sw = await switchDirSyncBranch(t.scope, t.dir, target);
        if (!sw.ok) {
          showToast(sw.error ?? '切换分支失败', true);
          return;
        }
        setPlan((prev) => (prev ? { ...prev, branch: target } : prev));
      }
      const r = await saveDirSyncSchedule(t.scope, t.dir, schedule);
      if (!r.ok) {
        showToast(
          needSwitch
            ? `分支已切换至 ${target}，但计划未保存：${r.error ?? '请重试保存'}`
            : (r.error ?? '保存计划失败'),
          true,
        );
        return;
      }
      const summary = summaryFromSchedule({ ...schedule, revision: 0 } as DirSyncSchedule);
      showToast(planForm.enabled ? `已保存同步计划：${summary}` : '已关闭定时同步');
      setPlan(null);
    } catch (err) {
      showToast((err as Error).message || '保存计划失败', true);
    } finally {
      setPlanSaving(false);
      // 切换成功后弹窗可能还开着（计划保存失败）：用最新状态刷新"当前/上游/落后"，别留旧分支的值
      void loadSyncStatus(t.kind, t.scope, t.dir, t.resource).then((fresh) => {
        setPlan((prev) => (
          prev && prev.kind === t.kind && prev.scope === t.scope && prev.dir === t.dir && prev.resource === t.resource
            ? { ...prev, branch: fresh.branch, upstream: fresh.upstream, behind: fresh.behind, remoteUrl: fresh.remoteUrl }
            : prev
        ));
      });
      if (needSwitch) refreshRepoRows(t.repoRoot);
    }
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
    if (!meta.loaded) return <span className="ar-type ar-type--dir">检测中…</span>;
    if (meta.type === 'bad') return <span className="ar-type ar-type--bad">不可读</span>;
    if (meta.type === 'git') return <span className="ar-type ar-type--git">git</span>;
    return <span className="ar-type ar-type--dir">目录</span>;
  };

  const syncCell = (meta: DirMeta): JSX.Element => {
    if (!meta.loaded) {
      return <span className="ar-sync"><span className="ar-sync__dot ar-sync__dot--idle" /><span className="ar-sync__text">检测中…</span></span>;
    }
    if (meta.type !== 'git') {
      return <span className="ar-sync"><span className="ar-sync__dot ar-sync__dot--idle" /><span className="ar-sync__text">普通目录</span></span>;
    }
    const schedule = meta.plan?.schedule;
    const failed = meta.lastSync?.outcome === 'failed';
    const text = meta.syncing
      ? '同步中…'
      : failed
        ? '上次失败'
        : (schedule ? summaryFromSchedule(schedule) : '未开启');
    const dot = meta.syncing
      ? ' ar-sync__dot--busy'
      : (failed ? ' ar-sync__dot--warn' : (schedule?.enabled ? '' : ' ar-sync__dot--idle'));
    /**
     * 定时已开启时的副行：上次同步时间（REQ 2026-12-17，用户要求）。
     * 只在 enabled 时出现——未开启/手动同步不显示，避免给"没在自动跑"的行
     * 造成"它在同步"的错觉；从未同步过明说「尚未同步」，不留空白让人以为没加载。
     * 当天只给时分（与数据源页「下次同步」列同一口径），跨天带月-日。
     */
    const lastSyncSub = schedule?.enabled && !meta.syncing
      ? (meta.lastSync ? `上次 ${formatShortTime(meta.lastSync.at)}` : '尚未同步')
      : '';
    const titleParts: string[] = [];
    if (failed) titleParts.push(meta.lastSync?.error ?? '上次同步失败');
    if (lastSyncSub && meta.lastSync) titleParts.push(`上次同步 ${formatDateTime(meta.lastSync.at)}`);
    const title = titleParts.join('；') || undefined;
    return (
      <span className="ar-sync" title={title}>
        <span className="ar-sync__col">
          <span className="ar-sync__line">
            <span className={`ar-sync__dot${dot}`} />
            <span className="ar-sync__text">{text}</span>
          </span>
          {lastSyncSub ? <span className="ar-sync__sub">{lastSyncSub}</span> : null}
        </span>
      </span>
    );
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
   * 描述列的细胞：后台任务状态优先（AI 生成中… / 草稿待保存）；
   * 有内容 → 缩略文本（可点开只读预览）；没内容 / 读取失败 → 状态标签。
   */
  const descCell = (entry: DescEntry, onOpen: () => void, task?: DirAgentsTask): JSX.Element => {
    if (task?.runToken != null) {
      return (
        <span className="ar-desc__tag ar-desc__tag--busy">
          <span className="ar-spinner" />
          AI 生成中…
        </span>
      );
    }
    if (task?.draft != null) {
      return (
        <span className="ar-desc__tag ar-desc__tag--pending" title="AI 生成结果尚未保存：点铅笔按钮打开确认并保存">
          草稿待保存
        </span>
      );
    }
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
            const meta = metaOf('dir', row.scope);
            const err = meta.type === 'bad';
            const entry = descOf('dir', row.scope);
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
                <span role="cell">{syncCell(meta)}</span>
                <span role="cell" className="ar-desc">
                  {err
                    ? <span className="ar-desc__tag ar-desc__tag--err">读取失败</span>
                    : descCell(entry, () => openPreview('dir', row.scope, row.dir), targetTask('dir', row.scope))}
                </span>
                <span className="ar-ops" role="cell">
                  {syncConfirm === descKey('dir', row.scope) ? (
                    <span className="ar-confirm" role="group" aria-label="确认立即同步">
                      <span className="ar-confirm__text">确认同步？</span>
                      <button type="button" className="ar-btn ar-btn--primary ar-btn--mini" onClick={() => { setSyncConfirm(null); syncNow('dir', row.scope, row.dir); }}>确认</button>
                      <button ref={syncCancelRef} type="button" className="ar-btn ar-btn--ghost ar-btn--mini" onClick={() => setSyncConfirm(null)}>取消</button>
                    </span>
                  ) : confirming ? (
                    <>
                      <span style={{ fontSize: 'var(--ki-font-size-xs)', color: 'var(--ki-color-danger-ink)' }}>确认移除？</span>
                      <button type="button" className="ar-btn" style={{ minHeight: 24, padding: '0 8px' }} onClick={() => { setRemoving(null); clearDirAgentsTask(descKey('dir', row.scope)); onRemove(idx); }}>确认</button>
                      <button type="button" className="ar-btn ar-btn--ghost" style={{ minHeight: 24, padding: '0 8px' }} onClick={() => setRemoving(null)}>取消</button>
                    </>
                  ) : (
                    <>
                      <IconTip
                        label="预览描述"
                        detail={entry.content.trim() ? '只读预览 KIAGENTS.md（目录本地文件优先）' : '还没有描述可预览'}
                        disabled={!entry.content.trim()}
                        disabledReason="还没有描述：先编辑或让 AI 生成"
                      >
                        <button
                          type="button"
                          className="ar-iconbtn"
                          aria-label={`预览 ${row.scope || '该行'} 的描述`}
                          disabled={!entry.content.trim()}
                          onClick={() => openPreview('dir', row.scope, row.dir)}
                        >
                          <Icon name="file" />
                        </button>
                      </IconTip>
                      <IconTip
                        label="编辑目录描述"
                        detail="写入知识库副本，不改本地文件"
                        disabled={readOnly || err}
                        disabledReason={err ? '目录不可读，无法生成描述' : (readOnly ? '当前库只读' : undefined)}
                      >
                        <button
                          type="button"
                          className="ar-iconbtn"
                          aria-label={`编辑 ${row.scope || '该行'} 的描述`}
                          disabled={readOnly || err}
                          onClick={() => openDrawer('dir', row.scope, row.dir)}
                        >
                          <Icon name="edit" />
                        </button>
                      </IconTip>
                      <IconTip
                        label="立即同步"
                        detail="只快进到远端最新，不导入知识库"
                        hint={syncHintOf(meta)}
                        disabled={syncBlockedReason(meta, row.dir) !== undefined}
                        disabledReason={syncBlockedReason(meta, row.dir)}
                      >
                        <button
                          type="button"
                          className="ar-iconbtn"
                          aria-label="立即同步"
                          disabled={syncBlockedReason(meta, row.dir) !== undefined}
                          onClick={() => setSyncConfirm(descKey('dir', row.scope))}
                        >
                          <Icon name="refresh" />
                        </button>
                      </IconTip>
                      <IconTip
                        label="同步计划"
                        detail="设定定时快进；可查看并切换分支"
                        hint={meta.plan?.schedule.enabled ? `已开启：${summaryFromSchedule(meta.plan.schedule)}` : '未开启（手动同步仍可用）'}
                        disabled={planBlockedReason(meta, row.dir) !== undefined}
                        disabledReason={planBlockedReason(meta, row.dir)}
                      >
                        <button
                          type="button"
                          className="ar-iconbtn"
                          aria-label="同步计划"
                          disabled={planBlockedReason(meta, row.dir) !== undefined}
                          onClick={() => openPlan('dir', row.scope, row.dir)}
                        >
                          <Icon name="clock" />
                        </button>
                      </IconTip>
                      <IconTip
                        label="移除映射"
                        detail="只移除这条映射；知识库里的 KIAGENTS.md 保留，不动目录文件"
                        disabled={readOnly}
                        disabledReason={readOnly ? '当前库只读' : undefined}
                      >
                        <button
                          type="button"
                          className="ar-iconbtn ar-iconbtn--danger"
                          aria-label="移除映射"
                          disabled={readOnly}
                          onClick={() => setRemoving(row.scope)}
                        >
                          <Icon name="trash" />
                        </button>
                      </IconTip>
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
          <span className="ar-card__badge">描述 / AI 生成 / git 同步均已接入</span>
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
            const meta = metaOf('res', res.scope, res.name);
            const rowKey = `${res.scope}:${res.name}`;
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
                <span role="cell">{syncCell(meta)}</span>
                <span role="cell" className="ar-desc">
                  {descCell(entry, () => openPreview('res', res.scope, res.dir, res.name), targetTask('res', res.scope, res.name))}
                </span>
                <span className="ar-ops" role="cell">
                  {syncConfirm === descKey('res', res.scope, res.name) ? (
                    <span className="ar-confirm" role="group" aria-label="确认立即同步">
                      <span className="ar-confirm__text">确认同步？</span>
                      <button type="button" className="ar-btn ar-btn--primary ar-btn--mini" onClick={() => { setSyncConfirm(null); syncNow('res', res.scope, res.dir, res.name); }}>确认</button>
                      <button ref={syncCancelRef} type="button" className="ar-btn ar-btn--ghost ar-btn--mini" onClick={() => setSyncConfirm(null)}>取消</button>
                    </span>
                  ) : confirming ? (
                    <>
                      <span style={{ fontSize: 'var(--ki-font-size-xs)', color: 'var(--ki-color-danger-ink)' }}>确认移除？</span>
                      <button type="button" className="ar-btn" style={{ minHeight: 24, padding: '0 8px' }} onClick={() => { setResRemoving(null); clearDirAgentsTask(descKey('res', res.scope, res.name)); onRemoveResource(res.scope, res.name); showToast('已移除（知识库里的 KIAGENTS.md 保留）'); }}>确认</button>
                      <button type="button" className="ar-btn ar-btn--ghost" style={{ minHeight: 24, padding: '0 8px' }} onClick={() => setResRemoving(null)}>取消</button>
                    </>
                  ) : (
                    <>
                      <IconTip
                        label="预览描述"
                        detail={entry.content.trim() ? '只读预览 KIAGENTS.md（目录本地文件优先）' : '还没有描述可预览'}
                        disabled={!entry.content.trim()}
                        disabledReason="还没有描述：先编辑或让 AI 生成"
                      >
                        <button
                          type="button"
                          className="ar-iconbtn"
                          aria-label={`预览 ${res.name} 的描述`}
                          disabled={!entry.content.trim()}
                          onClick={() => openPreview('res', res.scope, res.dir, res.name)}
                        >
                          <Icon name="file" />
                        </button>
                      </IconTip>
                      <IconTip
                        label="编辑资源描述"
                        detail="写入知识库副本，不改本地文件"
                        disabled={readOnly}
                        disabledReason={readOnly ? '当前库只读' : undefined}
                      >
                        <button type="button" className="ar-iconbtn" aria-label={`编辑 ${res.name} 的描述`} disabled={readOnly} onClick={() => openDrawer('res', res.scope, res.dir, res.name)}>
                          <Icon name="edit" />
                        </button>
                      </IconTip>
                      <IconTip
                        label="立即同步"
                        detail="只快进到远端最新，不导入知识库"
                        hint={syncHintOf(meta)}
                        disabled={syncBlockedReason(meta, res.dir) !== undefined}
                        disabledReason={syncBlockedReason(meta, res.dir)}
                      >
                        <button
                          type="button"
                          className="ar-iconbtn"
                          aria-label="立即同步"
                          disabled={syncBlockedReason(meta, res.dir) !== undefined}
                          onClick={() => setSyncConfirm(descKey('res', res.scope, res.name))}
                        >
                          <Icon name="refresh" />
                        </button>
                      </IconTip>
                      <IconTip
                        label="同步计划"
                        detail="设定定时快进；可查看并切换分支"
                        hint={meta.plan?.schedule.enabled ? `已开启：${summaryFromSchedule(meta.plan.schedule)}` : '未开启（手动同步仍可用）'}
                        disabled={planBlockedReason(meta, res.dir) !== undefined}
                        disabledReason={planBlockedReason(meta, res.dir)}
                      >
                        <button type="button" className="ar-iconbtn" aria-label="同步计划" disabled={planBlockedReason(meta, res.dir) !== undefined} onClick={() => openPlan('res', res.scope, res.dir, res.name)}>
                          <Icon name="clock" />
                        </button>
                      </IconTip>
                      <IconTip
                        label="移除资源"
                        detail="只移除这条资源映射；知识库里的 KIAGENTS.md 保留，不动目录文件"
                        disabled={readOnly}
                        disabledReason={readOnly ? '当前库只读' : undefined}
                      >
                        <button type="button" className="ar-iconbtn ar-iconbtn--danger" aria-label="移除资源" disabled={readOnly} onClick={() => setResRemoving(rowKey)}>
                          <Icon name="trash" />
                        </button>
                      </IconTip>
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
              <IconTip label="关闭" detail={generating ? 'Esc 也可以收起；AI 生成会在后台继续' : 'Esc 也可以关闭；未保存的改动会丢弃'}>
                <button type="button" className="ar-iconbtn" aria-label="关闭" onClick={closeDrawer}>
                  <Icon name="x" />
                </button>
              </IconTip>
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
              {!generating && drawerTask?.draft != null && drawerTask.truncated && (
                <p className="ar-gen-note">目录树较长：本次生成只看了前 150 项，可按需手动补充。</p>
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
                  <button type="button" className="ar-btn" disabled={!llmReady} onClick={aiRevise}>开始修改</button>
                </div>
              )}
              <LlmGateNotice llmReady={llmReady} compact />
            </div>
            <div className="ar-drawer__foot">
              <button type="button" className="ar-btn" disabled={generating || descLoading} onClick={toggleDrawerPreview}>
                {drawerPreviewing ? '编辑' : '预览'}
              </button>
              <button type="button" className="ar-btn" disabled={readOnly || generating || saving || drawerIsLocal || !llmReady} title={!llmReady ? LLM_GATE_HINT : undefined} onClick={aiGenerate}>AI 生成</button>
              <button type="button" className="ar-btn" disabled={readOnly || generating || saving || drawerIsLocal || !llmReady} title={!llmReady ? LLM_GATE_HINT : undefined} onClick={() => setReviseOpen((v) => !v)}>AI 修改</button>
              {drawerIsLocal && (
                <button type="button" className="ar-btn ar-btn--ghost" disabled={readOnly} onClick={() => { setDrawerSource('kb'); showToast('已切换为可编辑：点「保存」即把本地内容写入知识库副本'); }}>以本地内容覆盖知识库</button>
              )}
              <span className="ar-drawer__count">{`${(draft.length / 1000).toFixed(1)}K / 4K`}</span>
              <button type="button" className="ar-btn ar-btn--ghost" onClick={closeDrawer}>{generating ? '收起' : '取消'}</button>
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
              <IconTip label="关闭预览" detail="只读预览；要改内容请用铅笔按钮">
                <button type="button" className="ar-iconbtn" aria-label="关闭预览" onClick={() => setPreview(null)}>
                  <Icon name="x" />
                </button>
              </IconTip>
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
              <IconTip label="关闭" detail="Esc 也可以关闭；未保存的改动会丢弃">
                <button type="button" className="ar-iconbtn" aria-label="关闭" onClick={() => setPlan(null)}>
                  <Icon name="x" />
                </button>
              </IconTip>
            </div>
            <div className="ar-modal__body">
              <p className="ar-field__hint">仅对 ki 托管的 git 目录生效；你自己的 git 工作仓库只读，不会自动 pull。</p>

              {/* 仓库与分支：地址由服务端脱敏后下发（不把凭据带到浏览器）；分支保存时切换 */}
              <div className="ar-plan-repo">
                <div className="ar-plan-repo__row">
                  <span className="ar-plan-repo__label">Git 地址</span>
                  <code className="ar-plan-repo__url" title={plan.remoteUrl ?? undefined}>
                    {plan.remoteUrl ?? '未配置 origin（只影响切远端分支）'}
                  </code>
                  {plan.remoteUrl ? (
                    <button type="button" className="ar-btn ar-btn--mini" onClick={copyPlanRemoteUrl}>复制</button>
                  ) : null}
                </div>
                <div className="ar-plan-repo__row">
                  <span className="ar-plan-repo__label">分支</span>
                  <input
                    className="ki-form-input ar-plan-repo__input"
                    value={planBranch}
                    aria-label="目标分支"
                    placeholder="例如 main"
                    disabled={readOnly || planSaving}
                    onChange={(event) => setPlanBranch(event.target.value)}
                  />
                </div>
                <p className={`ar-plan-repo__hint${plan.branch === null ? ' ar-plan-repo__hint--warn' : ''}`}>
                  {planBranchHint(plan)}
                </p>
                {repoRootCount(plan.repoRoot) > 1 ? (
                  <p className="ar-plan-repo__hint">
                    同一仓库被 {repoRootCount(plan.repoRoot)} 行映射：切换分支会一起影响。
                  </p>
                ) : null}
              </div>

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
            {planSyncConfirm ? (
              <div className="ar-confirm-strip" role="group" aria-label="确认立即同步">
                <span className="ar-confirm-strip__text">
                  将 fetch 并快进到 {plan.branch ?? '当前分支'}{plan.upstream ? ` · ${plan.upstream}` : ''}，不改知识库。
                </span>
                <button
                  type="button"
                  className="ar-btn ar-btn--primary ar-btn--mini"
                  onClick={() => { const t = plan; setPlan(null); syncNow(t.kind, t.scope, t.dir, t.resource); }}
                >确认同步</button>
                <button ref={planSyncCancelRef} type="button" className="ar-btn ar-btn--ghost ar-btn--mini" onClick={() => setPlanSyncConfirm(false)}>取消</button>
              </div>
            ) : null}
            <div className="ar-modal__foot">
              <button type="button" className="ar-btn" disabled={planSaving || planSyncConfirm} onClick={() => setPlanSyncConfirm(true)}>立即同步</button>
              <span className="ar-card__sp" />
              <button type="button" className="ar-btn ar-btn--ghost" disabled={planSaving} onClick={() => setPlan(null)}>取消</button>
              <button type="button" className="ar-btn ar-btn--primary" disabled={planSaving} onClick={() => { void savePlan(); }}>
                {planSaving ? '保存中…' : '保存'}
              </button>
            </div>
          </div>
        </>
      )}

    </div>
  );
}
