/**
 * 对话配置层（提示词 / Skill / 工具开关）—— 对话配置层 · 批次 1
 *
 * 定位：**面板内层**（`position:absolute; inset:0` 覆盖对话面板），不是 app 级抽屉 ——
 * 常驻面板宽 380px，任何"比面板还宽"的抽屉都装不下（见 docs/ui-design §7-7）。
 * 编辑动作则**跳出面板**：走 `PromptConfigModal`（portal 到 body），与 demo 的最终口径一致。
 *
 * 数据流：`usePromptConfig` 拉配置 → 层内持有**草稿** → 底栏「保存」整体替换提交。
 * 因此「取消」= 直接关闭并丢弃草稿，天然是回滚（无需快照对比）。
 *
 * ⚠️ 工具开关**批次 2 起真实生效**：保存后下一次提问即按开关暴露工具给 AI；
 *   写入/删除组开启需二次确认（开启 = 授权 AI 直接执行该类操作）。
 */

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type ReactElement,
} from 'react';

import type { AnalysisConfig, CodeRootsDto, CodeRootSkipReason, FindConfig, PromptConfig, PromptSkill, SharedConfig, SharedModelEntry, SharedResource } from '@/api/chatContract';
import { checkModelConfig } from '@/api/aiResourcesApi';
import { SinkConfigPanel } from '@/components/governance/SinkConfigPanel';
import { Icon } from '@/components/icons';
import { AiResourcesPanel } from '@/chat/AiResourcesPanel';
import { ContextPreviewCard } from '@/chat/ContextPreviewCard';
import { PromptConfigModal, type PromptEditDraft } from '@/chat/PromptConfigModal';
import { ModelProbeDialog } from '@/chat/ModelProbeDialog';
import {
  MODEL_PROBE_DEFAULT_KEY,
  buildModelProbeOptions,
  defaultModelProbeKey,
  type ModelProbeSummary,
} from '@/chat/modelProbe';
import {
  BehaviorSection,
  EffortSection,
  PromptSection,
  SkillSection,
  ToolsSection,
  analysisToolOn as analysisToolOnOf,
  dangerToolConfirm,
  disableToolConfirm,
  toToolGroupViews,
  type SkillEntryView,
} from '@/chat/promptConfigSections';
import { clonePromptConfig } from '@/chat/promptConfigClone';
import { EMPTY_MODEL_FORM, buildModelForm, modelFormFromEntry, type ModelFormState } from '@/chat/modelConfigForm';
import { collectGroupDependents } from '@/chat/toolGroupDeps';
import { usePromptConfig } from '@/chat/usePromptConfig';
import { useLlmAvailability } from '@/lib/llmAvailability';
import { LLM_GATE_HINT } from '@/lib/aiSettingsUrl';
import { ScopeMultiPicker } from '@/components/ScopeMultiPicker';
import { useScopeList } from '@/lib/hooks';
import { useScopeValue } from '@/lib/scopeContext';
import {
  CONTEXT_LIMIT_K_MAX,
  DEFAULT_CONTEXT_CHARS,
  contextLimitHint,
  contextLimitToKText,
  formatKUnit,
  parseContextLimitK,
} from '@/lib/contextUsage';
import {
  budgetComboWarn,
  isHitsInputInvalid,
  isResponseCharsInputInvalid,
  parseKChars,
  parseStrictInt,
} from '@/lib/toolBudget';
import { EFFORT_FOLLOW_DEFAULT, buildEffortOptions, resolveEffortView } from '@/lib/reasoningEffort';

/**
 * 危险开关的二次确认。
 *
 * ★ 2026-11-11（用户拍板 A 方案）：**不再用遮罩 / 页面级模态** —— 它只是某一个开关的
 *   一次询问，没必要压暗整页。改为锚定被点开关所在那一行的**行内浮层**（无 scrim、不挤压后续行）。
 *   旧实现把遮罩就地渲染在 `.ki-chat-cfg`（`position:absolute; z-index:20`）里，被这个层叠
 *   上下文困住 ⇒ 全屏 / 浮动阅读器（`.ki-drawer` z-index:1000）把卡片整块盖住，
 *   用户只看到"整屏变黑、确认框不弹"（`.debug/chat-cfg-danger-confirm-blank-20261111`）。
 */
interface ConfirmState {
  title: string;
  text: string;
  onYes: () => void;
  /**
   * 触发它的开关按钮：浮层以它所在的 `.ki-chat-cfg__tool` 行为定位锚点，关闭时焦点也还给它。
   * 缺省（如「删除 skill」从编辑模态里发起、模态已关闭）⇒ 落在配置层头部下方。
   */
  anchor?: HTMLElement;
  /** 主按钮文案（缺省「确认」）。非破坏性指引用动词更好读，如「去启用」 */
  yesLabel?: string;
  /** 主按钮是否用危险色（缺省 true —— 既有调用都是危险动作） */
  yesDanger?: boolean;
}

/**
 * skill ↔ MCP 工具的前置依赖（2026-11-11）。
 *
 * ⚠️ 与后端 `prompt-config.ts::SKILL_REQUIRED_TOOLS` **手工同源**（服务端仍是最终闸门，400 兜底）；
 *   回归由 `web/test/skill-name-english.test.mjs` 守着。前端这份只负责「不让人白点」：
 *   工具没开时点 skill 开关 → 指路；关工具时 → 拦一次并把依赖它的 skill 一起停用。
 */
const SKILL_REQUIRED_TOOLS: Readonly<Record<string, string>> = {
  'builtin-doc-editing': 'ki_edit_relation',
};

/**
 * 确认浮层的落点，坐标相对 `.ki-chat-cfg`（它的定位父级）。
 *
 * ★ 刻意用 `absolute`（不是 `fixed`）+ 相对定位父级的坐标：窄屏浮层 `.ki-chat-panel--overlay`
 *   带 `animation ... both`，动画停下后 `transform: translateX(0)` **仍在**，会让 `fixed`
 *   的参照系变成那块面板、坐标全体错位。相对定位父级计算对 transform 免疫。
 */
interface ConfirmRect {
  left: number;
  width: number;
  /** 行下方空间足够时用 top；不足则翻到行上方，用 bottom */
  top?: number;
  bottom?: number;
}

/** 行下方至少留这么多高度才往下弹，否则翻到行上方（≈ 卡片高度 + 间距） */
const CONFIRM_SPACE_BELOW = 170;
/**
 * 确认卡最小宽度。
 *
 * ★ 硬兜底，别删（2026-11-12 真机事故）：宽度原先直接取「锚行宽度」，而 skill 的开关在
 *   `.ki-chat-cfg__item` 卡片里、不在 `.ki-chat-cfg__tool` 行里 ⇒ 锚行退化成了 36px 的开关
 *   按钮本身，卡片被算成 36px 宽、正文可用宽度只剩 2px，中文逐字竖排成 892px 高的长条。
 *   现在锚行已扩到卡片（见 placeConfirm），这条下限继续兜住"以后新增锚点又是窄元素"的情况。
 */
const CONFIRM_MIN_WIDTH = 240;

type ModalState =
  | { kind: 'prompt' }
  | { kind: 'new-skill' }
  | { kind: 'skill'; id: string }
  /** AI 分析独立配置域（REQ-20261113-003 · S-01） */
  | { kind: 'analysis' }
  | { kind: 'new-analysis-skill' }
  | { kind: 'analysis-skill'; id: string }
  | { kind: 'find' }
  /** AI 查找专属 skill 的正文编辑（二期补齐：一期只做了启停） */
  | { kind: 'find-skill'; id: string }
  /** AI 沉淀提示词（REQ-20261208-001）：与其它能力级提示词共用同一个编辑弹窗 */
  | { kind: 'sink' };

/** 条目类型图标已随 `ItemCard` 迁到 `promptConfigSections.tsx`（单一出处） */

// 白名单式深拷贝已抽到 `promptConfigClone.ts`（纯函数，有单测机械锁字段搬运）
const cloneConfig = clonePromptConfig;

/** 上游地址列只展示 host（完整地址挂 title），两行口径一致 */
function modelURLHost(raw: string | undefined): string {
  if (!raw) return '—';
  try {
    return new URL(raw).host || raw;
  } catch {
    return raw;
  }
}

/** 模型配置字段错误里的字段 → 界面可读名（2026-12-17 · REQ-20261217-001） */
const MODEL_FIELD_LABELS: Record<string, string> = {
  baseURL: '模型地址 baseURL',
  model: '模型ID',
  apiKey: 'API 密钥 apiKey',
  contextChars: '上下文刻度 contextChars',
  requestTimeoutMs: '单次超时 requestTimeoutMs',
  maxTokens: '最大输出 maxTokens',
  temperature: '温度 temperature',
  supportsTools: '工具调用 supportsTools',
  supportsImages: '图片输入 supportsImages',
  maxImagesPerMessage: '图片张数 maxImagesPerMessage',
  maxImageBytes: '单图大小 maxImageBytes',
};

/** 新增 skill 的 id：符合服务端 `SKILL_ID_RE`（小写字母/数字开头，允许连字符） */
const newSkillId = () => `skill-${Date.now().toString(36)}`;

/** AI 分析 skill ↔ 只读工具前置依赖（与后端 `ANALYSIS_SKILL_REQUIRED_TOOLS` 手工同源） */
const ANALYSIS_SKILL_REQUIRED_TOOLS: Readonly<Record<string, string>> = {
  'builtin-code-locate': 'fs_read',
};

const EMPTY_ANALYSIS_CONFIG: AnalysisConfig = {
  prompt: { content: '', at: '' },
  skills: [],
  tools: {},
  recall: { enabled: true, limit: 5 },
};

/**
 * 「AI 资源」共用域的**唯一读取口径**（2026-12-14）。
 *
 * 回落顺序：`shared` → 旧 `analysis.targetDirs` / `analysis.scopeLinks` → 空映射。
 * 为什么前端也要回落：设置页由 daemon 提供，回滚到旧版本后页面仍要能显示目录（fail-open）。
 * 写入一律进 `shared`（服务端再镜像到 `analysis`，供旧版本回滚读取）。
 */
function sharedConfigOf(cfg: PromptConfig | null | undefined): SharedConfig {
  if (cfg?.shared !== undefined) return cfg.shared;
  const legacy = cfg?.analysis;
  return {
    targetDirs: legacy?.targetDirs ?? { byScope: {} },
    ...(legacy?.scopeLinks !== undefined ? { scopeLinks: legacy.scopeLinks } : {}),
  };
}

/** `find` 缺失时的兜底（旧后端不返回 find 域时，界面不能崩） */
const EMPTY_FIND_CONFIG: FindConfig = {
  prompt: { content: '', at: '' },
  skills: [],
  tools: {},
};

/** 系统路径黑名单（与后端 `prompt-config.ts` 的 `FORBIDDEN_TARGET_ROOTS` 同口径） */
const FORBIDDEN_DIR_ROOTS = ['/proc', '/sys', '/dev'];

/**
 * 分析目标目录的本地校验：返回错误文案，`null` = 通过。
 *
 * 与后端 `validateTargetDirString` 对齐（绝对路径 / 空字符 / 系统路径），
 * 目的只是让用户点「保存」时当场看到原因（后端 400 的文案不落在这一行，
 * 用户很难对上号）；真正的强约束仍在后端。
 */
function dirPathIssue(raw: string): string | null {
  const v = raw.trim();
  if (!v) return '目录路径不能为空';
  if (v.includes('\0')) return '目录路径不能包含空字符';
  if (!v.startsWith('/')) return '目录路径必须是绝对路径（以 / 开头）';
  const norm = v.length > 1 ? v.replace(/\/+$/, '') : v;
  if (norm === '/' || FORBIDDEN_DIR_ROOTS.some((r) => norm === r || norm.startsWith(`${r}/`))) {
    return `不允许使用系统路径（${norm}）`;
  }
  return null;
}

/** 设置页的能力分组（与 `/settings/ai` 左栏一一对应） */
export type CapabilitySection = 'chat' | 'analysis' | 'find' | 'sink' | 'rules' | 'shared';

export interface PromptConfigLayerProps {
  onClose: () => void;
  /**
   * 保存成功后通知外层重拉 `GET /api/chat/config` —— 让上下文面板的分母 / 占比 / 预警档位
   * 立即跟着变（不刷新页面）。
   */
  onSaved: () => void;
  /**
   * 只渲染某一个能力区块（2026-11-15 设置页），缺省 `'chat'` = 对话配置（面板既有行为不变）。
   *
   * 为什么不是三份组件：三条能力的**存储、草稿、落盘队列、只读门禁完全同一份**，
   * 拆成三个组件等于把 `commit / drain / cloneConfig` 抄三遍 —— 抄一份就漂一份。
   */
  capability?: CapabilitySection;
  /** 隐藏自带头部（设置页已有 H1 + 返回，重复标题只会挤占高度） */
  hideHeader?: boolean;
  /** 只读账号：可查看全部配置，写控件禁用（后端 PUT 仍按 `knowledge.write` 403 兜底） */
  readOnly?: boolean;
}

const CODE_ROOT_SKIP_TEXT: Record<CodeRootSkipReason, string> = {
  unmapped: '未配置（不参与）',
  unreadable: '目录不可读',
  'strict-skipped': '未注册（strict 模式）',
  'view-empty': '视图无成员',
  'view-error': '视图定义读取失败',
  forbidden: '无权限查看目录',
  // 关联库专用（2026-12-02 · 事件 #121）：下一步是改「关联知识库」指向的库的目录，
  // 与成员库的 unmapped / unreadable 不是同一件事，文案必须分开。
  'linked-unmapped': '关联库未配置目录（不参与）',
  'linked-unreadable': '关联库目录不可读',
  // 2026-12-14：目录正在 git 快进（工作区半更新），本轮不读它
  syncing: '目录正在同步（稍后重试）',
};

/** 关联库专用跳过码（与成员库跳过分开，界面上归到「关联知识库」一组） */
function isLinkedSkip(reason: CodeRootSkipReason): boolean {
  return reason === 'linked-unmapped' || reason === 'linked-unreadable';
}

/**
 * 可读代码目录清单（REQ-20261127-001 · S-03；2026-12-02 · 事件 #121 补关联库）。
 *
 * 只读、不可编辑（映射在「AI 资源 → 代码目录」里编辑）。
 * · 视图会话：成员库根 + 关联库根，跳过原因按组展示；
 * · 单库会话：只在"一个根都没有"时给一行提示；有根 / 有跳过原因时也展示，
 *   否则「关联库配了却没生效」在单库会话里同样看不到（事件 #121 的一半现象在单库侧）。
 */
function CodeRootsBlock({ codeRoots }: { codeRoots?: CodeRootsDto }): JSX.Element | null {
  if (!codeRoots) return null;
  const isMemberSkip = (reason: CodeRootSkipReason): boolean => (
    reason === 'unmapped' || reason === 'unreadable' || reason === 'strict-skipped' || reason === 'syncing'
  );
  const memberSkips = codeRoots.skipped.filter((item) => isMemberSkip(item.reason));
  // 关联库跳过（事件 #121）：来源是「关联知识库」边，不是视图成员，单独成组展示
  const linkedSkips = codeRoots.skipped.filter((item) => isLinkedSkip(item.reason));
  // 整视图级原因（view-empty / view-error / forbidden）既不是成员也不是关联库
  const scopeIssues = codeRoots.skipped.filter(
    (item) => !isMemberSkip(item.reason) && !isLinkedSkip(item.reason),
  );
  /** 关联库根（事件 #121）：来源是关联边，与视图成员根分开呈现 */
  const linkedRoots = codeRoots.roots.filter((root) => root.source === 'linked');
  const ownRoots = codeRoots.roots.filter((root) => root.source !== 'linked');

  if (!codeRoots.isView) {
    // 单库：没有可读根且没有任何关联库线索时，才给"去配置"的提示
    if (codeRoots.roots.length === 0 && linkedSkips.length === 0) {
      return <p className="ki-chat-cfg__note">未配置代码目录：请在「AI 资源 → 代码目录」中为该 scope 指定路径。</p>;
    }
    return (
      <div>
        {ownRoots.map((root) => (
          <div className="ki-chat-cfg__tool" key={`root:${root.label}`}>
            <span className="ki-chat-cfg__tool-main">
              <span className="ki-chat-cfg__tool-name">{root.label}</span>
              <span className="ki-chat-cfg__tool-desc" title={root.dir}>{root.dir}</span>
            </span>
          </div>
        ))}
        {renderLinkedGroup(linkedRoots, linkedSkips)}
      </div>
    );
  }

  const memberNames = [
    ...ownRoots.map((root) => root.label),
    ...memberSkips.map((item) => item.label),
  ];
  const forbidden = scopeIssues.some((item) => item.reason === 'forbidden');
  return (
    <div>
      <p className="ki-chat-cfg__hint">
        视图「{codeRoots.scope ?? '当前视图'}」= {memberNames.length > 0 ? memberNames.join(' + ') : (forbidden ? '成员不可见' : '（无成员）')}。
        源码目录取成员库各自的映射，只读；要修改请切到具体知识库。
      </p>
      {ownRoots.map((root) => (
        <div className="ki-chat-cfg__tool" key={`root:${root.label}`}>
          <span className="ki-chat-cfg__tool-main">
            <span className="ki-chat-cfg__tool-name">{root.label}</span>
            <span className="ki-chat-cfg__tool-desc" title={root.dir}>{root.dir}</span>
          </span>
        </div>
      ))}
      {memberSkips.map((item) => (
        <div className="ki-chat-cfg__tool" key={`skip:${item.label}`}>
          <span className="ki-chat-cfg__tool-main">
            <span className="ki-chat-cfg__tool-name">{item.label}</span>
            <span className="ki-chat-cfg__tool-desc">{CODE_ROOT_SKIP_TEXT[item.reason]}</span>
          </span>
        </div>
      ))}
      {renderLinkedGroup(linkedRoots, linkedSkips)}
      {scopeIssues.map((item) => (
        <p className="ki-chat-cfg__note" key={`issue:${item.reason}:${item.label}`}>
          {CODE_ROOT_SKIP_TEXT[item.reason]}
        </p>
      ))}
      {codeRoots.roots.length === 0 && memberSkips.length === 0 && scopeIssues.length === 0
        ? <p className="ki-chat-cfg__note">全部成员库都未配置可读目录，源码只读暂不可用。</p>
        : null}
    </div>
  );
}

/**
 * 关联库一组（事件 #121）。
 *
 * 为什么单独成组：用户的下一步动作完全不同 —— 成员库要改「代码目录」的按 scope 映射，
 * 关联库要先确认「关联知识库」这条边该不该连，再去改目标库的映射。
 * 混在一张列表里，用户会以为「配了却不生效」是 bug。
 */
function renderLinkedGroup(
  roots: ReadonlyArray<{ label: string; dir: string; aliases: string[] }>,
  skips: ReadonlyArray<{ label: string; reason: CodeRootSkipReason }>,
): JSX.Element | null {
  if (roots.length === 0 && skips.length === 0) return null;
  return (
    <div>
      <span className="ki-chat-cfg__sublabel">关联知识库</span>
      {roots.map((root) => (
        <div className="ki-chat-cfg__tool" key={`linked-root:${root.label}`}>
          <span className="ki-chat-cfg__tool-main">
            <span className="ki-chat-cfg__tool-name">{root.label}</span>
            <span className="ki-chat-cfg__tool-desc" title={root.dir}>{root.dir}</span>
          </span>
        </div>
      ))}
      {skips.map((item) => (
        <div className="ki-chat-cfg__tool" key={`linked-skip:${item.label}`}>
          <span className="ki-chat-cfg__tool-main">
            <span className="ki-chat-cfg__tool-name">{item.label}</span>
            <span className="ki-chat-cfg__tool-desc">{CODE_ROOT_SKIP_TEXT[item.reason]}</span>
          </span>
        </div>
      ))}
    </div>
  );
}

export function PromptConfigLayer({ onClose, onSaved, capability = 'chat', hideHeader = false, readOnly = false }: PromptConfigLayerProps) {
  const scope = useScopeValue();
  const { loading, loadError, data, saving, saveError, fieldErrors, savedAt, reload, save } =
    usePromptConfig(true, scope);
  const { data: scopeListData } = useScopeList();

  const [draft, setDraft] = useState<PromptConfig | null>(null);
  const [modal, setModal] = useState<ModalState | null>(null);
  const [confirm, setConfirm] = useState<ConfirmState | null>(null);
  const [showSavedBar, setShowSavedBar] = useState(false);
  /** 确认浮层落点；null = 还没量到（首帧先藏起来，避免闪一下在左上角） */
  const [confirmRect, setConfirmRect] = useState<ConfirmRect | null>(null);
  const cfgRef = useRef<HTMLElement | null>(null);
  const confirmRef = useRef<HTMLDivElement | null>(null);
  const confirmCancelRef = useRef<HTMLButtonElement | null>(null);

  /**
   * ═══ 即时生效（2026-11-11 用户拍板 B 方案）═══
   * 底栏不再有「取消 / 保存」：工具开关、skill 增删改启停、上下文上限、工具预算、思考级别，
   * **改完即落盘**（用户原话「取消保存的按钮根本不需要，直接实施生效」）。
   * 为此维护一个"最新草稿 → 串行落盘"的小队列：
   *  · 串行：`PUT` 是整份替换，并发会让先发的旧快照盖掉后发的新改动
   *  · 合并：保存期间又改了几次，只补存最后一次（中间态对用户没有意义）
   *  · 文本输入走防抖（350ms）+ 失焦/关闭前 flush —— 边打字边发请求没有意义
   */
  const draftRef = useRef<PromptConfig | null>(null);
  const queuedRef = useRef<PromptConfig | null>(null);
  const inflightRef = useRef(false);
  const debounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const drainRef = useRef<() => void>(() => {});
  /**
   * 落盘结算回调（成功 / 失败）——「检查通过但保存失败」要能保表单并明示（审查 Q9）。
   * ★ 必须**随载荷走**：`queuedSettle` 在 `drain` 取走草稿的那一刻转进 `inflightSettle`。
   *   单槽 + 完成即消费会把「上一次在途保存」的结果结算给模型保存（误判成功后关抽屉）。
   */
  const queuedSettleRef = useRef<((ok: boolean) => void) | null>(null);
  const inflightSettleRef = useRef<((ok: boolean) => void) | null>(null);

  const drain = useCallback(async (): Promise<void> => {
    if (inflightRef.current) return;
    const next = queuedRef.current;
    if (!next) return;
    queuedRef.current = null;
    // 结算回调与载荷绑定：谁被发出去，谁的成败才结算给谁
    inflightSettleRef.current = queuedSettleRef.current;
    queuedSettleRef.current = null;
    inflightRef.current = true;
    let ok = false;
    try {
      ok = await save(next);
    } finally {
      // 即使 save 将来改成会抛，也不能把队列钉死在"在途"状态（否则后续改动永远不落盘）
      inflightRef.current = false;
    }
    if (ok) onSaved();
    const settle = inflightSettleRef.current;
    inflightSettleRef.current = null;
    settle?.(ok);
    // 保存期间又攒了新改动 → 接着存
    if (queuedRef.current) void drain();
  }, [save, onSaved]);
  useEffect(() => {
    drainRef.current = () => { void drain(); };
  }, [drain]);

  /**
   * 提交一次改动：改草稿 + 立刻排队落盘。
   *
   * ★ 只读门禁的**最后一道前端闸门**（2026-11-15）：无写权限时任何改动都不入队。
   *   界面上已禁用控件，这里再兜一次是为了覆盖键盘 / 程序化触发的路径；
   *   真正的强约束仍在后端（`PUT` 按 `knowledge.write` 403）。
   */
  const commit = useCallback((
    mutate: (d: PromptConfig) => PromptConfig,
    onSettled?: (ok: boolean) => void,
  ): boolean => {
    if (readOnly) return false;
    const cur = draftRef.current;
    if (!cur) return false;
    const next = mutate(cur);
    draftRef.current = next;
    setDraft(next);
    queuedRef.current = next;
    if (onSettled) queuedSettleRef.current = onSettled;
    drainRef.current();
    return true;
  }, [readOnly]);

  /** 文本类输入：草稿即时跟随（不打断打字），落盘防抖 350ms */
  const commitDebounced = useCallback((mutate: (d: PromptConfig) => PromptConfig): void => {
    const cur = draftRef.current;
    if (!cur) return;
    const next = mutate(cur);
    draftRef.current = next;
    setDraft(next);
    if (debounceRef.current) clearTimeout(debounceRef.current);
    debounceRef.current = setTimeout(() => {
      debounceRef.current = null;
      const latest = draftRef.current;
      if (!latest) return;
      queuedRef.current = latest;
      drainRef.current();
    }, 350);
  }, []);

  /** 把还在防抖窗口里的改动立刻写下去（失焦 / 关闭层之前） */
  const flushPending = useCallback((): void => {
    if (!debounceRef.current) return;
    clearTimeout(debounceRef.current);
    debounceRef.current = null;
    const latest = draftRef.current;
    if (!latest) return;
    queuedRef.current = latest;
    drainRef.current();
  }, []);

  /** 「分析目标目录」是否有未保存草稿（handleClose 与数据回填 effect 都要读，故走 ref） */
  const analysisDirtyRef = useRef(false);
  /**
   * 目录块的显式保存动作由下方 `saveAnalysisDirs` 定义后注入 —— 这里只存引用：
   * `handleClose` 的依赖数组会在**渲染期**求值，直接引用后声明的 const 会撞 TDZ。
   */
  const saveAnalysisDirsRef = useRef<() => boolean>(() => true);

  /**
   * 关闭配置层：先把防抖里的改动落地，否则「改完立刻关」会丢掉最后一次输入。
   *
   * ★ 「分析目标目录」是**显式保存**块，草稿不进 `draftRef` —— 它的未保存改动不在这里
   *   拦一下就静默蒸发了（同层的其它字段都是即时落盘，唯独它可能丢）。所以脏的时候先问。
   */
  const handleClose = useCallback((): void => {
    flushPending();
    if (analysisDirtyRef.current) {
      setConfirm({
        title: '代码目录有未保存的改动',
        text: '这些目录配置还没保存，直接关闭会丢失。',
        yesLabel: '保存并关闭',
        yesDanger: false,
        onYes: () => {
          // 校验不通过就留在页面上看逐行原因，不能"关掉就算存了"
          if (saveAnalysisDirsRef.current()) onClose();
        },
      });
      return;
    }
    onClose();
  }, [flushPending, onClose]);

  /**
   * 卸载兜底：不是所有退出都走 `handleClose`（关整个 AI 面板、切路由、切会话都会直接卸载），
   * 那条路径上防抖窗口里的输入不能丢 —— 卸载时补一次 flush。
   * （flush 里的 `save` 在卸载后仍会发出 PUT；hook 侧的 setState 有 aliveRef 兜着）
   */
  useEffect(() => () => {
    if (!debounceRef.current) return;
    clearTimeout(debounceRef.current);
    debounceRef.current = null;
    const latest = draftRef.current;
    if (!latest) return;
    queuedRef.current = latest;
    drainRef.current();
  }, []);

  // ── 上下文窗口（REQ-20261014-001）：与其余项同属一份配置、同一个落盘动作 ──
  //    用户裁决（2026-10-14）：`config.yaml` 的 `llm.contextChars` 只作**部署默认**，
  //    界面上改的值单独存在 `prompt-config.json` 的 `contextChars`（**缺省 = 未覆盖**）。
  //    因此它与 skill / 工具开关同文件同一次 PUT —— 不会出现"跨文件写入无法原子"的问题。
  //    ★ 2026-11-11 起没有底部「保存」按钮：合法输入防抖 350ms 后自动落盘（见上方 commit*）。
  //    输入单位是 **K**（与面板显示同口径），落盘前换算为字符数。
  const [ctxText, setCtxText] = useState('');
  // ── 工具预算（REQ-20261015-001）：与上下文窗口同层、同一份配置 ──
  //    输入单位：返回上限用 **K 字符**（与上面同口径）；条数用 **条**。
  const [toolRespText, setToolRespText] = useState('');
  const [hitsText, setHitsText] = useState('');
  // ── AI 查找 · 工具调用次数上限（2026-11-19）：恒有值，没有「不限制」档 ──
  const [findCallsText, setFindCallsText] = useState('');
  /** 用户是否清空过输入框；决定"空串"该不该判非法（见下方 findCallsInvalid 的注释） */
  const [findCallsTouched, setFindCallsTouched] = useState(false);
  // ── AI 查找 · 单次运行硬超时（2026-11-25，界面单位：秒）──
  const [findTimeoutText, setFindTimeoutText] = useState('');
  const [findTimeoutTouched, setFindTimeoutTouched] = useState(false);
  // ── AI 分析独立配置（REQ-20261113-003 · S-01）──
  const [analysisByScopeRows, setAnalysisByScopeRows] = useState<Array<{ scope: string; dir: string }>>([]);
  /** 「保存目录配置」被拦下的原因（逐行文案，空 = 无错） */
  const [analysisDirErrors, setAnalysisDirErrors] = useState<string[]>([]);
  // ── 知识库关联边表（2026-12-02 · REQ-20261201-002）──
  /** 新增行草稿（null = 未在新增）；已有行直接改 draft */
  const [linkDraft, setLinkDraft] = useState<{ from: string; to: string; description: string } | null>(null);
  /** 关联块的校验错误（描述为空 / 超长 / 自关联） */
  const [linkErrors, setLinkErrors] = useState<string[]>([]);
  /** 正在编辑的描述（`${from}\0${to}` → 文本），用于失焦保存、防抖合并 */
  const [linkDescEditing, setLinkDescEditing] = useState<Record<string, string>>({});
  /**
   * 刚被 Esc 取消的编辑行（`${from}\0${to}`）。
   * Esc 会卸载输入框，浏览器随即补一个 `blur` —— 若不拦，取消会变成"保存刚放弃的文本"。
   */
  const linkDescEscapedRef = useRef<string | null>(null);
  /**
   * 上一次基线里的 `targetDirs` 签名。
   * 目录块是显式保存，而本层**其他字段**仍是即时保存 —— 它们每次 PUT 成功都会回传新基线，
   * 若无条件把基线铺回输入框，用户填了一半的目录就会被冲掉。只有「基线里的目录真的变了」
   * （= 自己点了保存 / 别的端改了配置）才覆盖草稿。
   */
  const lastSavedTargetDirsRef = useRef<string>('');

  // ── 模型配置（2026-12-17 · REQ-20261217-001）：列表 + 抽屉表单（先检查后落盘）──
  /** 抽屉：null = 关闭；add = 添加模型；edit = 编辑某条（按 id） */
  const [modelDrawer, setModelDrawer] = useState<{ mode: 'add' } | { mode: 'edit'; id: string } | null>(null);
  const [modelForm, setModelForm] = useState<ModelFormState>(EMPTY_MODEL_FORM);
  const [modelSetActive, setModelSetActive] = useState(false);
  /** 已设置 apiKey 的条目 id（明文永不回传；GET 给 llmApiKeySetIds，保存后本地维护） */
  const [modelKeySetIds, setModelKeySetIds] = useState<string[]>([]);
  const [modelSaving, setModelSaving] = useState(false);
  const [modelFieldErrors, setModelFieldErrors] = useState<Record<string, string>>({});
  const [modelFormError, setModelFormError] = useState<string | null>(null);
  const [modelProbeFail, setModelProbeFail] = useState<{ code?: string; error: string } | null>(null);
  const [modelClearKey, setModelClearKey] = useState(false);
  const [modelConfirmDeleteId, setModelConfirmDeleteId] = useState<string | null>(null);
  /** 可用性检测弹窗：null = 关闭；initialKey 指定预选模型，autoStart = 打开即测（行内「检测」入口） */
  const [modelProbe, setModelProbe] = useState<{ initialKey: string; autoStart: boolean } | null>(null);
  /** 本次会话内各行最近一次检测结果（key = 条目 id 或 MODEL_PROBE_DEFAULT_KEY；不落盘、不跨会话保留） */
  const [modelProbeBadges, setModelProbeBadges] = useState<Record<string, { ok: boolean; text: string; title: string }>>({});

  /** 「恢复默认」的目标值 = 部署默认（config.yaml 的 llm.contextChars，缺省 1000K） */
  const ctxDefaultChars = data?.contextCharsDefault ?? DEFAULT_CONTEXT_CHARS;
  const ctxTextInvalid = ctxText.trim() !== '' && parseContextLimitK(ctxText) === null;
  /** 是否用了用户覆盖值（决定徽标显示"自定义"还是"默认"） */
  const ctxOverridden = draft?.contextChars !== undefined;
  /** 合法但会显著影响读数体验的值（过小 → 长期预警区；过大 → 预警失效）：只提示、不拦截（R6） */
  const ctxSizeHint = useMemo(() => {
    const parsed = parseContextLimitK(ctxText);
    return parsed === null ? null : contextLimitHint(parsed);
  }, [ctxText]);

  /** 输入 → 草稿：合法才写；**空串视为"未覆盖"**（与「恢复默认」等价，不报错） */
  const handleCtxInput = (v: string): void => {
    setCtxText(v);
    const parsed = parseContextLimitK(v);
    if (parsed !== null) {
      commitDebounced((d) => ({ ...d, contextChars: parsed }));
    } else if (v.trim() === '') {
      commitDebounced((d) => {
        const { contextChars: _drop, ...rest } = d;
        return rest;
      });
    }
    // 非法（如 "abc"）：不落盘，草稿保持上一次的合法值（输入框旁已有提示）
  };

  /** 恢复默认 = **删掉覆盖值**（回到部署默认），不是写死 1000K */
  const handleCtxReset = (): void => {
    setCtxText(contextLimitToKText(ctxDefaultChars));
    commit((d) => {
      const { contextChars: _drop, ...rest } = d;
      return rest;
    });
  };

  // ── 工具预算（REQ-20261015-001）的解析、校验与草稿写入 ──
  //    边界一律读服务端 limits（前端不硬编码数字）；旧 daemon 缺字段时逐项容忍（不拦保存）。
  const trMin = data?.limits.toolResponseCharsMin;
  const trMax = data?.limits.toolResponseCharsMax;
  const trDefault = data?.limits.toolResponseCharsDefault ?? 10000;
  const hitsMin = data?.limits.searchHitsMin ?? 1;
  const hitsMax = data?.limits.searchHitsMax ?? 50;
  const hitsDefault = data?.limits.searchHitsDefault ?? 5;

  /** K 字符文本 → 字符数；空串或非法返回 null（调用方再区分"空 = 未覆盖"） */
  const trParsed = parseKChars(toolRespText);
  const hitsParsed = parseStrictInt(hitsText);
  const trInvalid = isResponseCharsInputInvalid(toolRespText, trMin, trMax);
  const hitsInvalid = isHitsInputInvalid(hitsText, hitsMin, hitsMax);
  const trOverridden = draft?.toolResponseChars !== undefined;
  const hitsOverridden = draft?.searchHitsPerCall !== undefined;
  /** 组合提示（场景推演发现）：条数 × 典型单条 ≈1.2K 字符 > 返回上限 ⇒ 多数返回会被截断 */
  const comboWarn = budgetComboWarn(hitsParsed, trParsed);

  // ── AI 分析配置与思考级别（REQ-20261113-003 · S-01）──
  const analysisCfg: AnalysisConfig = draft?.analysis ?? data?.defaults.analysis ?? EMPTY_ANALYSIS_CONFIG;
  /**
   * 「AI 资源」共用配置（2026-12-14）：代码目录 + 关联知识库。
   *
   * 改这些字段一律写 `draft.shared`（`mutateShared`），**不再借道 `analysis`** ——
   * 借道正是"界面上看着像分析专属"的根源。旧 daemon 的回落由 `sharedConfigOf` 统一兜。
   */
  const sharedCfg: SharedConfig = sharedConfigOf(draft);
  const sharedTargetDirs = sharedCfg.targetDirs;
  const analysisDirsConfigured = Object.keys(sharedTargetDirs.byScope).length > 0;
  /**
   * 目录块是否有未保存改动。
   * 连「半截行」（scope 或路径为空、路径非法）也算脏 —— 否则用户正在打字时
   * 「保存」按钮一直是禁用态，看不出还有没落盘的东西。
   *
   * ★ 按 scope **排序后**比对，不按下标：删掉中间一行再补回来、或先保存再加行，
   *   行序与 `byScope` 的键序会不同 —— 按下标比会把"顺序不同"误判成"有改动"。
   */
  const analysisDirsDirty = useMemo(() => {
    const saved = Object.entries(sharedTargetDirs.byScope)
      .map(([scope, dir]) => `${scope}\u0000${dir}`)
      .sort();
    const local = analysisByScopeRows
      .filter((r) => r.scope.trim() && r.dir.trim())
      .map((r) => `${r.scope.trim()}\u0000${r.dir.trim()}`)
      .sort();
    if (saved.length !== local.length) return true;
    return saved.some((v, i) => v !== local[i]);
  }, [analysisByScopeRows, sharedTargetDirs]);
  /**
   * 把脏状态同步给 ref：数据回填 effect 只依赖 `[data]`，读不到最新的 `analysisDirsDirty`。
   * 本 effect 定义在回填 effect **之前**，同一渲染内先执行，后者读到的是新值。
   */
  useEffect(() => {
    analysisDirtyRef.current = analysisDirsDirty;
  }, [analysisDirsDirty]);
  /**
   * 目录块的角标。`saveError` 时显示「保存失败」—— 这一块是**乐观更新**（先改草稿再 PUT），
   * 落盘失败时 `analysisDirsDirty` 已是 false、按钮又被禁用，光看这一块会以为存上了。
   */
  const analysisDirsBadge = analysisDirsDirty
    ? { text: '有未保存改动', cls: '' }
    : saveError
      ? { text: '保存失败', cls: ' ki-chat-cfg__badge--err' }
      : analysisDirsConfigured
        ? { text: '已配置', cls: ' ki-chat-cfg__badge--ok' }
        : { text: '未配置', cls: '' };
  // 2026-11-18：轮次 / 文件数上限整体取消，相关派生值一并移除

  const analysisEffortOverridden = analysisCfg.reasoningEffort !== undefined;
  const analysisEffortCurrent = analysisCfg.reasoningEffort ?? data?.reasoningEffortDefault;
  const analysisEffortOptions = useMemo(
    () => buildEffortOptions(data?.reasoningEffortOptions, analysisEffortCurrent),
    [data?.reasoningEffortOptions, analysisEffortCurrent],
  );
  const analysisEffortView = resolveEffortView({
    options: data?.reasoningEffortOptions,
    def: data?.reasoningEffortDefault,
    current: analysisEffortCurrent,
    overridden: analysisEffortOverridden,
  });

  const mutateAnalysis = (mutate: (a: AnalysisConfig, root: PromptConfig) => AnalysisConfig, debounced = false): void => {
    const fn = debounced ? commitDebounced : commit;
    fn((d) => {
      const base = d.analysis ?? data?.defaults.analysis ?? EMPTY_ANALYSIS_CONFIG;
      const nextAnalysis = mutate(base, d);
      return {
        ...d,
        analysis: nextAnalysis,
        analysisPrompt: nextAnalysis.prompt,
      };
    });
  };

  /**
   * 写「AI 资源」共用域（代码目录 / 关联知识库）。
   *
   * 与 `mutateAnalysis` 分开：这两项对**所有** AI 能力生效，写进 `analysis` 会让界面与
   * 服务端的归属再次错位（服务端 2026-12-14 起唯一权威是 `shared`）。
   */
  const mutateShared = (mutate: (s: SharedConfig) => SharedConfig, debounced = false): void => {
    const fn = debounced ? commitDebounced : commit;
    fn((d) => ({ ...d, shared: mutate(sharedConfigOf(d)) }));
  };

  // ── 模型配置（2026-12-17 · REQ-20261217-001）──
  //    列表默认展示；点 [添加模型] / 点模型ID / 点行内 [编辑] → 打开抽屉表单。
  //    [是否启用] 开关：同一时刻至多一条（开新的自动关旧的）；缺省 = 部署默认（config.yaml llm 段）。
  //    抽屉 [检查并保存]：静态校验 + 连通性探测 → 通过才落盘；探测失败**不落盘**（无绕过入口）。
  const modelList = sharedCfg.models ?? [];
  const modelsMax = data?.modelsMax ?? 20;
  // 旧版本可能把 `activeModelId` 写成 null（= 未启用任何条目），与 undefined 同口径处理
  const activeModelId = sharedCfg.activeModelId ?? undefined;
  const activeModel = modelList.find((m) => m.id === activeModelId);
  const modelDefaultAvailable = !!data?.llmDefault
    && !!(data.llmDefault.baseURL || data.llmDefault.model || data.llmDefault.apiKeySet);
  const modelStatusText = activeModel
    ? `已启用：${activeModel.model}`
    : modelDefaultAvailable
      ? '部署默认'
      : '未配置';
  const modelBadge = modelList.length > 0 ? `${modelList.length} 个模型 · ${modelStatusText}` : modelStatusText;

  const newModelId = (): string => `m_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;

  const openModelAdd = (): void => {
    if (readOnly) return;
    setModelForm({ ...EMPTY_MODEL_FORM });
    setModelSetActive(modelList.length === 0 || !activeModel);
    setModelFieldErrors({});
    setModelFormError(null);
    setModelProbeFail(null);
    setModelClearKey(false);
    setModelDrawer({ mode: 'add' });
  };

  const openModelEdit = (entry: SharedModelEntry): void => {
    if (readOnly) return;
    setModelForm(modelFormFromEntry(entry));
    setModelSetActive(sharedCfg.activeModelId === entry.id);
    setModelFieldErrors({});
    setModelFormError(null);
    setModelProbeFail(null);
    setModelClearKey(false);
    setModelDrawer({ mode: 'edit', id: entry.id });
  };

  const closeModelDrawer = (): void => {
    if (modelSaving) return;
    setModelDrawer(null);
    setModelFieldErrors({});
    setModelFormError(null);
    setModelProbeFail(null);
    setModelClearKey(false);
  };

  const setModelEnabled = (entryId: string, enabled: boolean): void => {
    if (readOnly) return;
    setModelConfirmDeleteId(null);
    commit((d) => {
      const base = sharedConfigOf(d);
      const nextShared: SharedConfig = { ...base, targetDirs: base.targetDirs };
      if (enabled) nextShared.activeModelId = entryId;
      else if (nextShared.activeModelId === entryId) delete nextShared.activeModelId;
      return { ...d, shared: nextShared };
    });
  };

  const useDefaultModel = (): void => {
    if (readOnly) return;
    setModelConfirmDeleteId(null);
    commit((d) => {
      const base = sharedConfigOf(d);
      const nextShared: SharedConfig = { ...base, targetDirs: base.targetDirs };
      delete nextShared.activeModelId;
      return { ...d, shared: nextShared };
    });
  };

  // 可用性检测：复用「保存前检查」端点，密钥由服务端按 entryId / 部署配置读取，纯只读探测
  const modelProbeOptions = buildModelProbeOptions({
    models: modelList,
    activeModelId,
    llmDefault: data?.llmDefault,
    keySetIds: modelKeySetIds,
    defaultAvailable: modelDefaultAvailable,
  });
  const modelProbeDisabledTitle = readOnly
    ? '检测会调用上游模型，需要管理员写权限（ops.write）'
    : modelProbeOptions.length === 0
      ? '暂无可检测的模型，请先添加模型或在 config.yaml 配置 llm'
      : '';

  const openModelProbe = (key: string, autoStart: boolean): void => {
    if (readOnly || modelProbeOptions.length === 0) return;
    setModelConfirmDeleteId(null);
    setModelProbe({ initialKey: key, autoStart });
  };

  const handleModelProbed = (key: string, summary: ModelProbeSummary): void => {
    setModelProbeBadges((prev) => ({
      ...prev,
      [key]: { ok: summary.ok, text: summary.badgeText, title: summary.badgeTitle },
    }));
  };

  const deleteModelEntry = (entryId: string): void => {
    if (readOnly) return;
    setModelConfirmDeleteId(null);
    setModelKeySetIds((ids) => ids.filter((x) => x !== entryId));
    setModelProbeBadges((prev) => {
      if (!(entryId in prev)) return prev;
      const next = { ...prev };
      delete next[entryId];
      return next;
    });
    commit((d) => {
      const base = sharedConfigOf(d);
      const list = (base.models ?? []).filter((m) => m.id !== entryId);
      const nextShared: SharedConfig = { ...base, targetDirs: base.targetDirs };
      // 删到空也要显式提交 `models: []`：服务端把「键缺省」当作"本次不涉及"（旧标签页兼容），不显式清空就删不掉
      nextShared.models = list;
      if (nextShared.activeModelId === entryId) delete nextShared.activeModelId;
      return { ...d, shared: nextShared };
    });
  };

  /** 保存前必过检查（静态校验 + 连通性探测）；探测不通过一律不落盘 —— 无「仍然保存」绕过 */
  const runModelSave = async (): Promise<void> => {
    if (readOnly || modelSaving || !modelDrawer) return;
    setModelFieldErrors({});
    setModelFormError(null);
    setModelProbeFail(null);
    const built = buildModelForm(modelForm);
    if (Object.keys(built.fields).length > 0) {
      setModelFieldErrors(built.fields);
      return;
    }
    if (!built.entry) return;
    // 先定 id：编辑时把 entryId 一起送检查，服务端才能按**该条既有密钥**回落（否则会拿启用中条目的 key 探测）
    const editingId = modelDrawer.mode === 'edit' ? modelDrawer.id : null;
    const entryId = editingId ?? newModelId();
    setModelSaving(true);
    try {
      // 清除密钥时不带 entryId：该条保存后用的就是部署密钥，别拿即将作废的旧 key 去探
      const res = await checkModelConfig(
        editingId && !modelClearKey ? { ...built.checkPayload, entryId } : built.checkPayload,
      );
      if (!res.ok) {
        const map: Record<string, string> = {};
        for (const f of res.fields ?? []) map[f.field] = f.message;
        if (Object.keys(map).length === 0) setModelFormError(res.error ?? '模型配置校验未通过');
        setModelFieldErrors(map);
        return;
      }
      if (res.data && res.data.ok === false) {
        setModelProbeFail({ code: res.data.code, error: res.data.error ?? '连通性检查未通过' });
        return;
      }
    } catch (err) {
      setModelFormError(err instanceof Error ? err.message : '配置检查失败');
      return;
    } finally {
      setModelSaving(false);
    }
    const entry: SharedModelEntry = { id: entryId, ...built.entry };
    const enteredKey = built.entry.apiKey !== undefined;
    // 清除该条覆盖密钥：条目不落 apiKey，并显式提交 `apiKey: null`（服务端据此跳过按 id 继承）
    const clearingKey = editingId !== null && modelClearKey;
    const payloadEntry: SharedModelEntry = clearingKey ? { ...entry, apiKey: null } : entry;
    setModelSaving(true);
    const queued = commit((d) => {
      const base = sharedConfigOf(d);
      const list = [...(base.models ?? [])];
      const idx = list.findIndex((m) => m.id === entryId);
      if (idx >= 0) list[idx] = payloadEntry;
      else list.push(payloadEntry);
      const nextShared: SharedConfig = { ...base, targetDirs: base.targetDirs, models: list };
      if (modelSetActive) nextShared.activeModelId = entryId;
      else if (nextShared.activeModelId === entryId) delete nextShared.activeModelId;
      return { ...d, shared: nextShared };
    }, (ok) => {
      setModelSaving(false);
      if (!ok) {
        // 检查通过但落盘失败：保留表单与已填内容，别让用户以为存上了
        setModelFormError('检查已通过，但保存失败（权限不足或配置被其它窗口改写）——表单已保留，可重试');
        return;
      }
      setModelKeySetIds((ids) => {
        const rest = ids.filter((x) => x !== entryId);
        if (clearingKey) return rest;
        // 编辑时留空 apiKey = 沿用既有（服务端按 id 继承）；新增时留空 = 无该条密钥（回落部署默认）
        return enteredKey || (editingId !== null && ids.includes(entryId)) ? [...rest, entryId] : rest;
      });
      // 配置已改并落盘：旧的检测结果作废，避免新配置挂着旧「可用」标签
      setModelProbeBadges((prev) => {
        if (!(entryId in prev)) return prev;
        const next = { ...prev };
        delete next[entryId];
        return next;
      });
      setModelProbeFail(null);
      setModelClearKey(false);
      setModelDrawer(null);
    });
    if (!queued) {
      setModelSaving(false);
      setModelFormError('未能保存：当前为只读或配置尚未加载');
    }
  };

  /**
   * 关联资源目录（R3）：配置在 `shared.resources`，与目录映射同源落盘。
   *
   * 为什么写入立即落盘（不走显式保存）：资源行是"加/删/改一个"的离散动作，
   * 与目录映射同口径；整份草稿仍由 `commit` 队列串行 PUT。
   */
  const sharedResources = sharedConfigOf(draft).resources ?? {};
  const resourceRows = Object.entries(sharedResources).flatMap(([scope, list]) => (
    list.map((r) => ({ scope, name: r.name, dir: r.dir }))
  ));
  const saveResources = (next: Record<string, SharedResource[]>): void => {
    mutateShared((s) => ({ ...s, resources: next }));
  };
  /** @returns 错误文案（null = 已写入草稿并触发保存） */
  const addResource = (scope: string, name: string, dir: string): string | null => {
    const sc = scope.trim();
    const nm = name.trim();
    const d = dir.trim();
    if (!sc || !nm || !d) return '请选择所属库并填写资源名与目录';
    /*
     * 先在本地按后端同一套规则拦一次（`src/lib/resource-name.ts`）：
     * 放过去的话，非法值已经写进草稿 → PUT 400 后草稿仍是脏的，
     * 用户看到"保存失败"却不知道该改哪一行。
     */
    if (nm.length > 48 || /[\u0000-\u001f\s/\\]/.test(nm) || nm.startsWith('.') || nm.endsWith('.')
      || nm === '__root__' || nm === 'assets') {
      return '资源名非法：单段名称，不含路径分隔符 / 空白，不得用 __root__ 或 assets，≤48 字';
    }
    if (!d.startsWith('/')) return '目录必须是绝对路径';
    const base = sharedConfigOf(draftRef.current).resources ?? {};
    const list = base[sc] ?? [];
    if (list.length >= 10) return '一个库最多挂 10 个关联资源';
    if (list.some((r) => r.name === nm)) return `资源名「${nm}」已存在`;
    if (list.some((r) => r.dir === d)) return '该目录已挂为关联资源';
    saveResources({ ...base, [sc]: [...list, { name: nm, dir: d }] });
    return null;
  };
  const removeResource = (scope: string, name: string): void => {
    const base = sharedConfigOf(draftRef.current).resources ?? {};
    const next = { ...base };
    const list = (next[scope] ?? []).filter((r) => r.name !== name);
    if (list.length > 0) next[scope] = list;
    else delete next[scope];
    saveResources(next);
  };

  // ── AI 查找工具（REQ-20261116-005 · S-01）──
  // 2026-11-25（批 3）：范围白名单（find.ranges）已删除 —— 模型按问题自己换库，逐次鉴权
  const findCfg: FindConfig = draft?.find ?? data?.defaults.find ?? EMPTY_FIND_CONFIG;
  /**
   * LLM 是否已配置（REQ-20261224-002，公共 Hook `useLlmAvailability`：与运行时门禁 `resolveLlmStatus().enabled` 同源）。
   * 未配置时各能力的运行/预取开关、工具开关与 Skill 启停统一按关呈现并置灰；磁盘原值不改写，配好后自动恢复。
   * 未知态 / 接口失败 fail-open 为 true（不误锁）。
   */
  const { llmReady } = useLlmAvailability();
  /**
   * 工具调用次数上限的边界与默认值（2026-11-19）。
   *
   * **缺失 = 旧版 daemon 不认这个配置项**（提交会被它静默丢弃）：此时锁住输入并明说原因，
   * 而不是让用户改完以为生效了 —— 同层 capability 提示词上限用的就是这套口径。
   *
   * 这一项**没有"不限制"档**：生效值 = 配置值 ?? 服务端默认（10），界面永远显示一个具体次数。
   */
  const findCallsMin = data?.limits.findMinToolCalls;
  const findCallsMax = data?.limits.findMaxToolCalls;
  const findCallsDefault = data?.limits.findToolCallsDefault;
  const findCallsSupported = findCallsMin !== undefined && findCallsMax !== undefined;
  const findCallsEffective = findCfg.maxToolCalls ?? findCallsDefault;
  const findCallsParsed = parseStrictInt(findCallsText);
  const findCallsEmpty = findCallsText.trim() === '';
  /**
   * 空串只在**用户清空过**之后才算非法：首帧 `findCallsText` 还没被基线 effect 填上，
   * 直接判非法会先闪一下红字警告（同层的条数 / 上下文窗口用"空 = 未覆盖 → 不算非法"规避了这点，
   * 本项虽不允许空值，但提示时机应当一致）。
   */
  const findCallsInvalid = findCallsEmpty
    ? findCallsTouched
    : findCallsParsed === null
      || (findCallsMin !== undefined && findCallsParsed < findCallsMin)
      || (findCallsMax !== undefined && findCallsParsed > findCallsMax);
  const mutateFind = (mutate: (f: FindConfig, root: PromptConfig) => FindConfig, debounced = false): void => {
    const fn = debounced ? commitDebounced : commit;
    fn((d) => {
      const base = d.find ?? data?.defaults.find ?? EMPTY_FIND_CONFIG;
      const nextFind = mutate(base, d);
      return { ...d, find: nextFind, findPrompt: nextFind.prompt };
    });
  };

  /**
   * 工具调用次数上限：输入 → 草稿。
   *
   * 只在**合法整数且在范围内**时落盘（越界交给界面提示，不做静默钳制）。
   * 这一项**没有"不限制"**：留空属于非法输入，不落盘也不清空配置 ——
   * 失焦时输入框回填当前生效值，避免界面留着一个"空 = 不限"的错觉。
   */
  const handleFindCallsInput = (v: string): void => {
    setFindCallsText(v);
    setFindCallsTouched(true);
    const parsed = parseStrictInt(v);
    const inRange = parsed !== null
      && (findCallsMin === undefined || parsed >= findCallsMin)
      && (findCallsMax === undefined || parsed <= findCallsMax);
    if (inRange) {
      mutateFind((f) => ({ ...f, maxToolCalls: parsed }), true);
    }
  };
  /** 失焦：把非法（含留空）的输入回退成当前生效值，别让框里留一个不生效的数字/空值 */
  const handleFindCallsBlur = (): void => {
    flushPending();
    if (!findCallsInvalid) return;
    setFindCallsText(findCallsEffective !== undefined ? String(findCallsEffective) : '');
    setFindCallsTouched(false);
  };
  const handleFindCallsReset = (): void => {
    if (findCallsDefault === undefined) return;
    setFindCallsText(String(findCallsDefault));
    setFindCallsTouched(false);
    mutateFind((f) => ({ ...f, maxToolCalls: findCallsDefault }));
  };

  /**
   * 单次运行硬超时（2026-11-25 用户拍板，默认 60s）。
   *
   * 与服务端同口径：配置存**毫秒**，界面按**秒**填（用户填 60 就是 60 秒）。
   * 上下界与默认值一律读 `limits`（`findMinTimeoutMs` 等），前端不硬编码。
   */
  const findTimeoutMinMs = data?.limits.findMinTimeoutMs;
  const findTimeoutMaxMs = data?.limits.findMaxTimeoutMs;
  const findTimeoutDefaultMs = data?.limits.findTimeoutDefaultMs;
  const findTimeoutSupported = findTimeoutMinMs !== undefined && findTimeoutMaxMs !== undefined;
  const findTimeoutEffectiveMs = findCfg.timeoutMs ?? findTimeoutDefaultMs;
  const findTimeoutParsedSec = parseStrictInt(findTimeoutText);
  const findTimeoutSec = findTimeoutParsedSec === null ? null : findTimeoutParsedSec * 1000;
  const findTimeoutEmpty = findTimeoutText.trim() === '';
  const findTimeoutInvalid = findTimeoutEmpty
    ? findTimeoutTouched
    : findTimeoutSec === null
      || (findTimeoutMinMs !== undefined && findTimeoutSec < findTimeoutMinMs)
      || (findTimeoutMaxMs !== undefined && findTimeoutSec > findTimeoutMaxMs);

  const handleFindTimeoutInput = (v: string): void => {
    setFindTimeoutText(v);
    setFindTimeoutTouched(true);
    const parsed = parseStrictInt(v);
    const ms = parsed === null ? null : parsed * 1000;
    const inRange = ms !== null
      && (findTimeoutMinMs === undefined || ms >= findTimeoutMinMs)
      && (findTimeoutMaxMs === undefined || ms <= findTimeoutMaxMs);
    if (inRange) mutateFind((f) => ({ ...f, timeoutMs: ms }), true);
  };
  const handleFindTimeoutBlur = (): void => {
    flushPending();
    if (!findTimeoutInvalid) return;
    setFindTimeoutText(findTimeoutEffectiveMs !== undefined ? String(Math.round(findTimeoutEffectiveMs / 1000)) : '');
    setFindTimeoutTouched(false);
  };
  const handleFindTimeoutReset = (): void => {
    if (findTimeoutDefaultMs === undefined) return;
    setFindTimeoutText(String(Math.round(findTimeoutDefaultMs / 1000)));
    setFindTimeoutTouched(false);
    mutateFind((f) => ({ ...f, timeoutMs: findTimeoutDefaultMs }));
  };
  /**
   * 输入框基线同步（2026-11-25）。
   *
   * `data` 是异步到达的：不铺一次基线，首次进入会看到空框（次数框此前就是这个表现）。
   * `touched` 为真时不覆盖 —— 用户正在打字 / 刚清空，不能被远端基线冲掉。
   */
  useEffect(() => {
    if (findCallsTouched) return;
    setFindCallsText(findCallsEffective !== undefined ? String(findCallsEffective) : '');
  }, [findCallsEffective, findCallsTouched]);
  useEffect(() => {
    if (findTimeoutTouched) return;
    setFindTimeoutText(
      findTimeoutEffectiveMs !== undefined ? String(Math.round(findTimeoutEffectiveMs / 1000)) : '',
    );
  }, [findTimeoutEffectiveMs, findTimeoutTouched]);

  // ── AI 查找思考级别 ──（2026-11-18：轮次 / 候选数 / 超时上限整体取消，只留思考级别）
  const findEffortCurrent = findCfg.reasoningEffort ?? data?.reasoningEffortDefault;
  const findEffortOptions = useMemo(
    () => buildEffortOptions(data?.reasoningEffortOptions, findEffortCurrent),
    [data?.reasoningEffortOptions, findEffortCurrent],
  );
  const findEffortView = resolveEffortView({
    options: data?.reasoningEffortOptions,
    def: data?.reasoningEffortDefault,
    current: findEffortCurrent,
    overridden: findCfg.reasoningEffort !== undefined,
  });


  /**
   * 启停查找 skill：依赖工具没开时**不放行**，改为指路（与对话 / 分析同一守卫）。
   * 停用方向永远放行（关掉不需要任何前置条件）。
   */
  const toggleFindSkill = (id: string, anchor?: HTMLElement): void => {
    const target = findCfg.skills.find((s) => s.id === id);
    const need = data?.findSkillRequiredTools?.[id];
    if (target && !target.enabled && need && findCfg.tools[need] !== true) {
      setConfirm({
        title: `需先启用 ${need} 工具`,
        text: '请先开启这个只读工具，再回来启用该 skill。',
        yesLabel: '去启用',
        yesDanger: false,
        onYes: () => revealTool(need),
        ...(anchor ? { anchor } : {}),
      });
      return;
    }
    mutateFind((f) => ({
      ...f,
      skills: f.skills.map((s) => (s.id === id ? { ...s, enabled: !s.enabled } : s)),
    }));
  };

  const handleAnalysisEffortChange = (v: string): void => {
    mutateAnalysis((a) => {
      if (v === EFFORT_FOLLOW_DEFAULT) {
        const { reasoningEffort: _drop, ...rest } = a;
        return rest;
      }
      return { ...a, reasoningEffort: v };
    });
  };
  const handleAnalysisEffortReset = (): void => {
    mutateAnalysis((a) => {
      const { reasoningEffort: _drop, ...rest } = a;
      return rest;
    });
  };

  // ── 分析目标目录：**块级草稿 + 显式保存**（2026-11-16 用户拍板「输入框旁边要有保存按钮」）──
  //    不像本层其它字段那样即时落盘，原因有三个：
  //      1. 逐字符保存会把半截路径写成配置（路径很长，通常靠粘贴）；
  //      2. 编辑中途把某行清空会被"整份重建 byScope"当成删除，静默丢映射；
  //      3. 目录是否需要可读，只有触发分析时才知道 —— 保存动作给用户一个明确的确认点。
  //    未保存的草稿**不会被别的字段的保存回传基线冲掉**：见下方 lastSavedTargetDirsRef。
  const removeAnalysisRow = (idx: number): void => {
    const nextRows = analysisByScopeRows.filter((_, i) => i !== idx);
    setAnalysisByScopeRows(nextRows);
    setAnalysisDirErrors([]);
    // 删除同样是明确动作：立即落盘（否则用户点完 × 还以为删掉了）
    saveAnalysisDirs(nextRows);
  };
  /**
   * 「确认」= 加入映射并**立即落盘**（新增行不留在草稿里等全局保存）。
   *
   * 2026-12-14：新增行的 scope / 目录由 `AiResourcesPanel` 收集后传入（面板内做格式校验），
   * 这里只负责并入草稿 + 落盘 —— 校验口径仍以 `saveAnalysisDirs` 为准。
   */
  const addAnalysisRow = (scope: string, dir: string): void => {
    const sc = scope.trim();
    const d = dir.trim();
    if (!sc || !d) return;
    const nextRows = [...analysisByScopeRows.filter((r) => r.scope !== sc), { scope: sc, dir: d }];
    setAnalysisByScopeRows(nextRows);
    setAnalysisDirErrors([]);
    saveAnalysisDirs(nextRows);
  };
  /**
   * 保存整块（默认目录 + 全部映射）：先本地校验，全部通过才一次性写入草稿并立即落盘。
   * 校验口径与后端 `validateTargetDirString` 对齐（绝对路径 + 禁系统路径），
   * 避免"前端放行、后端 400"这种来回。
   *
   * @param overrideRows 刚算出来、还没进 state 的行（选 scope / 新增行时同步落盘用）——
   *   直接读 state 会拿到上一帧的旧值
   * @returns 是否通过校验并已提交（`handleClose` 的「保存并关闭」要据此决定关不关）
   */
  const saveAnalysisDirs = (overrideRows?: Array<{ scope: string; dir: string }>): boolean => {
    if (readOnly) return false;
    const rows = overrideRows ?? analysisByScopeRows;
    const errors: string[] = [];
    const byScope: Record<string, string> = {};
    const seen = new Set<string>();
    rows.forEach((row, i) => {
      const sc = row.scope.trim();
      const dir = row.dir.trim();
      const at = sc || `第 ${i + 1} 行`;
      if (!sc) {
        errors.push(`${at}：请选择 scope`);
        return;
      }
      if (seen.has(sc)) {
        errors.push(`${at}：scope 重复映射（同一 scope 只能有一条）`);
        return;
      }
      seen.add(sc);
      const issue = dirPathIssue(dir);
      if (issue) {
        errors.push(`${at}：${issue}`);
        return;
      }
      byScope[sc] = dir;
    });
    if (errors.length > 0) {
      setAnalysisDirErrors(errors);
      return false;
    }
    setAnalysisDirErrors([]);
    mutateShared((s) => ({ ...s, targetDirs: { byScope } }));
    return true;
  };
  // 注入给 `handleClose`（它声明在更上方，依赖数组不能直接引用这个后声明的 const）
  useEffect(() => {
    saveAnalysisDirsRef.current = saveAnalysisDirs;
  });

  // ── 知识库关联边表（2026-12-02 · REQ-20261201-002）──────────────────
  //
  // 保存策略：**单条即时保存**（与目录映射行同口径）。理由：边表行数少、每次只改一条，
  // 即时保存能让"改了关联 → 下一轮对话立即生效"成立（关联块是每轮现算的）。
  // 描述编辑额外做防抖合并：`PUT` 是整份替换，边打边存会放大写入并打断其它行的编辑态。

  /** 边表（草稿）：归「AI 资源」共用域，旧 daemon 回落 `analysis.scopeLinks` */
  const scopeLinks = sharedConfigOf(draft).scopeLinks ?? [];
  /** 关联区是否渲染：旧后端不返回 limits 字段 → 不渲染（否则配了也保存不了） */
  const linksSupported = data?.limits.scopeLinkDescMaxChars !== undefined;

  /** 写回边表（空数组时**删除该键**：未配置与"配了但清空"在语义上是同一件事） */
  /**
   * 写回边表。
   *
   * ★ 必须把"计算"放进 `mutate` 回调里（基于最新的 `a`），**不能**用 render 期的
   *   `scopeLinks` 快照算好再传进来：`draftRef` 是同步更新的，而 render 期变量是旧值，
   *   连续快速操作（如连点两次删除）会拿旧数组覆盖，导致第一条删除被撤销。
   *
   * 空数组时**删除该键**：未配置与"配了但清空"在语义上是同一件事。
   */
  const setScopeLinks = (
    mutate: (current: Array<{ from: string; to: string; description: string; at: string }>) => Array<{ from: string; to: string; description: string; at: string }>,
  ): void => {
    mutateShared((s) => {
      const { scopeLinks: current, ...rest } = s;
      const next = mutate(current ?? []);
      return next.length > 0 ? { ...rest, scopeLinks: next } : rest;
    });
  };

  /** 校验单条边；返回错误文案（空串 = 通过） */
  const validateLink = (l: { from: string; to: string; description: string }): string => {
    if (!l.from.trim()) return '请选择源库';
    if (!l.to.trim()) return '请选择关联库';
    if (l.from.trim() === l.to.trim()) return '不能关联自己';
    const desc = l.description.trim();
    if (!desc) return '描述不能为空（AI 靠它判断是否该查这个库）';
    const max = data?.limits.scopeLinkDescMaxChars ?? 120;
    if (desc.length > max) return `描述不超过 ${max} 字（当前 ${desc.length}）`;
    // 重复校验读 `draftRef`（最新草稿）而非 render 期快照：
    // 快照在"刚保存完、还没重渲染"的窗口里是旧值，会漏判重复。
    const currentLinks = sharedConfigOf(draftRef.current).scopeLinks ?? [];
    if (currentLinks.some((x) => x.from === l.from.trim() && x.to === l.to.trim())) return '该关联已存在';
    return '';
  };

  /** 新增一条边并即时保存 */
  const addScopeLink = (): void => {
    if (!linkDraft) return;
    const err = validateLink(linkDraft);
    if (err) {
      setLinkErrors([err]);
      return;
    }
    setLinkErrors([]);
    const { from, to, description } = linkDraft;
    setScopeLinks((current) => [
      ...current,
      { from: from.trim(), to: to.trim(), description: description.trim(), at: new Date().toISOString() },
    ]);
    setLinkDraft(null);
  };

  /** 删除一条边并即时保存 */
  const removeScopeLink = (from: string, to: string): void => {
    setScopeLinks((current) => current.filter((l) => !(l.from === from && l.to === to)));
  };

  /**
   * 改描述（失焦保存）。
   *
   * 空描述/超长 → 不写回（保留原值并提示），避免"改着改着把描述删没了"。
   */
  const commitLinkDesc = (from: string, to: string, next: string): void => {
    const key = `${from}\u0000${to}`;
    const desc = next.trim();
    const max = data?.limits.scopeLinkDescMaxChars ?? 120;
    // 点开编辑但没改就失焦：不算一次修改（不刷新 `at`、不置脏），只退出编辑态。
    // 描述从「常驻输入框」改成「点击才编辑」后，这条路径会变得很常见（点一下又点走）。
    const cur = (sharedConfigOf(draftRef.current).scopeLinks ?? []).find(
      (l) => l.from === from && l.to === to,
    );
    if (cur && cur.description.trim() === desc) {
      setLinkDescEditing((m) => {
        const { [key]: _drop, ...rest } = m;
        return rest;
      });
      return;
    }
    if (!desc || desc.length > max) {
      setLinkErrors([!desc ? '描述不能为空' : `描述不超过 ${max} 字`]);
      // 还原到磁盘值
      setLinkDescEditing((m) => {
        const { [key]: _drop, ...rest } = m;
        return rest;
      });
      return;
    }
    setLinkErrors([]);
    setScopeLinks((current) => current.map((l) => (
      l.from === from && l.to === to ? { ...l, description: desc, at: new Date().toISOString() } : l
    )));
    setLinkDescEditing((m) => {
      const { [key]: _drop, ...rest } = m;
      return rest;
    });
  };

  /** 目标库是否存在 / 是否视图（用于标灰；`useScopeList` 未就绪时一律按正常渲染，防误标） */
  const linkTargetState = (to: string): 'ok' | 'missing' | 'is-view' => {
    const views = scopeListData?.views ?? [];
    if (views.some((v) => v.view === to)) return 'is-view';
    const scopes = scopeListData?.scopes ?? [];
    if (scopes.length === 0) return 'ok'; // 清单未就绪 → 不误判
    return scopes.some((s) => s.scope === to) ? 'ok' : 'missing';
  };

  /** 目标库代码目录状态（仅提示，不阻断保存） */
  const linkTargetHasDir = (to: string): boolean => {
    const byScope = sharedConfigOf(draft).targetDirs.byScope ?? {};
    return Boolean(byScope[to]?.trim());
  };

  // ── 思考级别（REQ-20261016-001）：选项**一律来自 config.yaml 的清单**（本地不内置取值表）──
  //    「跟随配置默认（不覆盖）」= **删除覆盖值**（哨兵只存在内存里，不落盘、不下发）
  const effortOverridden = draft?.reasoningEffort !== undefined;
  /** 生效值 = 草稿覆盖值 ?? 部署默认档（与后端三级链同口径） */
  const effortCurrent = draft?.reasoningEffort ?? data?.reasoningEffortDefault;
  const effortOptions = useMemo(
    () => buildEffortOptions(data?.reasoningEffortOptions, effortCurrent),
    [data?.reasoningEffortOptions, effortCurrent],
  );
  const effortView = resolveEffortView({
    options: data?.reasoningEffortOptions,
    def: data?.reasoningEffortDefault,
    current: effortCurrent,
    overridden: effortOverridden,
  });

  /** 选择档位：选「跟随配置默认」= 删字段；其余原样写入草稿（合法性最终由服务端按清单强校验） */
  const handleEffortChange = (v: string): void => {
    commit((d) => {
      if (v === EFFORT_FOLLOW_DEFAULT) {
        const { reasoningEffort: _drop, ...rest } = d;
        return rest;
      }
      return { ...d, reasoningEffort: v };
    });
  };
  /** 恢复默认 = 删掉覆盖值（回到部署默认档；两者都无 ⇒ 不下发该参数） */
  const handleEffortReset = (): void => {
    commit((d) => {
      const { reasoningEffort: _drop, ...rest } = d;
      return rest;
    });
  };

  /** 工具返回上限：输入 → 草稿（合法才写；**空串 = 未覆盖**，与「恢复默认」等价） */
  const handleToolRespInput = (v: string): void => {
    setToolRespText(v);
    const parsed = parseKChars(v);
    const inRange = parsed !== null && (trMin === undefined || parsed >= trMin) && (trMax === undefined || parsed <= trMax);
    if (inRange) {
      commitDebounced((d) => ({ ...d, toolResponseChars: parsed }));
    } else if (v.trim() === '') {
      commitDebounced((d) => {
        const { toolResponseChars: _drop, ...rest } = d;
        return rest;
      });
    }
  };
  const handleToolRespReset = (): void => {
    setToolRespText(String(trDefault / 1000));
    commit((d) => {
      const { toolResponseChars: _drop, ...rest } = d;
      return rest;
    });
  };
  /** 检索条数默认值：输入 → 草稿 */
  const handleHitsInput = (v: string): void => {
    setHitsText(v);
    const parsed = parseStrictInt(v);
    if (parsed !== null && parsed >= hitsMin && parsed <= hitsMax) {
      commitDebounced((d) => ({ ...d, searchHitsPerCall: parsed }));
    } else if (v.trim() === '') {
      commitDebounced((d) => {
        const { searchHitsPerCall: _drop, ...rest } = d;
        return rest;
      });
    }
  };
  const handleHitsReset = (): void => {
    setHitsText(String(hitsDefault));
    commit((d) => {
      const { searchHitsPerCall: _drop, ...rest } = d;
      return rest;
    });
  };

  // 载入 / 保存成功后（服务端回传了新基线）都重置草稿，保证"内容 = 磁盘"；
  // 输入框文本只在此刻（基线变化）跟随，**不**随草稿逐字符同步 —— 否则用户输入
  // "5000" 的过程中会被归一化成 "500" 而打断输入。
  //
  // ⚠️ 即时生效改造（B 方案）后必须防「回写盖掉在途改动」：保存期间用户又改了东西，
  //    此时服务端回传的是**上一次**的快照，直接铺回本地会让那次改动凭空消失。
  //    · `queuedRef` 非空 = 还有更新的一版没落盘
  //    · `debounceRef` 非空 = 用户正在输入（防抖窗口内，草稿已新于基线）
  //    两者任一成立都跳过本次同步；否则会打断用户正在敲的输入框。
  useEffect(() => {
    if (!data || queuedRef.current || debounceRef.current) return;
    const next = cloneConfig(data.config);
    draftRef.current = next;
    setDraft(next);
    setCtxText(contextLimitToKText(next.contextChars ?? (data.contextCharsDefault ?? DEFAULT_CONTEXT_CHARS)));
    // 工具预算两个输入同样只在「基线变化」时同步（不随草稿逐字符刷新，避免打断输入）
    setToolRespText(String((next.toolResponseChars ?? (data.limits.toolResponseCharsDefault ?? 10000)) / 1000));
    setHitsText(String(next.searchHitsPerCall ?? data.limits.searchHitsDefault ?? 5));
    // 查找侧的工具调用上限同理：只在基线变化时铺回，避免打断正在敲的值
    // （没有"不限制"档 ⇒ 缺字段时铺服务端默认值，而不是留空）
    setFindCallsText(String(next.find?.maxToolCalls ?? data.limits.findToolCallsDefault ?? ''));
    setFindCallsTouched(false);
    // AI 分析独立配置域同步（目录块已归共用域，这里不再取 analysis.targetDirs）
    /*
     * 目录块是**显式保存**，其余字段仍是即时保存 —— 后者每次 PUT 成功都会回传新基线。
     * 无条件铺回输入框会把用户填了一半的目录冲掉，所以只在「磁盘上的 targetDirs 真的变了」
     * （= 自己点了保存，或别的端改了配置）时才覆盖草稿。
     *
     * 2026-12-14 起目录归「AI 资源」共用域（`shared.targetDirs`）：基线取共用域，
     * 旧 daemon 只给 `analysis.targetDirs` 时由 `sharedConfigOf` 回落。
     */
    const sharedBaseline = sharedConfigOf(next);
    const targetSig = JSON.stringify(Object.entries(sharedBaseline.targetDirs.byScope));
    if (targetSig !== lastSavedTargetDirsRef.current) {
      lastSavedTargetDirsRef.current = targetSig;
      /*
       * 本地还有未保存的目录改动时**不覆盖**：典型序列是「点保存 → PUT 在途 → 又改了下一行」，
       * 响应回来时若直接铺服务端值，刚改的东西会静默消失（目录行不进 draftRef，
       * queuedRef 拦不住这种情况）。
       */
      if (!analysisDirtyRef.current) {
        setAnalysisByScopeRows(Object.entries(sharedBaseline.targetDirs.byScope).map(([scope, dir]) => ({ scope, dir })));
        setAnalysisDirErrors([]);
      }
    }
  }, [data]);

  // 「哪些模型条目已设置 apiKey」以服务端下发（llmApiKeySetIds）为初值；保存后本地维护（PUT 响应不回传密钥）
  useEffect(() => {
    setModelKeySetIds(data?.llmApiKeySetIds ?? []);
  }, [data?.llmApiKeySetIds]);

  // "已保存"顶部细条：1.2s 自隐
  useEffect(() => {
    if (savedAt == null) return;
    setShowSavedBar(true);
    const t = setTimeout(() => setShowSavedBar(false), 1200);
    return () => clearTimeout(t);
  }, [savedAt]);

  // ── 危险开关确认浮层：关闭 / 定位 / 点外部收起 ──
  /** 关闭浮层（= 取消），焦点还给触发它的开关 */
  const closeConfirm = useCallback((): void => {
    const anchor = confirm?.anchor;
    setConfirm(null);
    setConfirmRect(null);
    if (anchor?.isConnected) anchor.focus({ preventScroll: true });
  }, [confirm]);

  /**
   * 现算落点：以「被点开关所在的那一行」为锚，优先落在行下方 6px；
   * 下方不足 `CONFIRM_SPACE_BELOW` 则翻到行上方。太靠边的行会做左右夹取，保证不出面板。
   */
  const placeConfirm = useCallback((): void => {
    const host = cfgRef.current;
    if (!confirm || !host) return;
    const h = host.getBoundingClientRect();
    const anchor = confirm.anchor;
    if (!anchor) {
      // 无锚点（删除 skill 这类从模态发起的确认）：落在层头部下方，横向撑满内容区
      const head = host.querySelector('.ki-chat-cfg__head');
      const top = head ? head.getBoundingClientRect().bottom - h.top + 8 : 56;
      setConfirmRect({ left: 12, width: Math.max(0, h.width - 24), top });
      return;
    }
    if (!anchor.isConnected) return;
    const body = host.querySelector('.ki-chat-cfg__body');
    // 锚行 = 开关所在的那一整行：工具走 `.ki-chat-cfg__tool`，skill 走 `.ki-chat-cfg__item`
    //   （卡片）。只认 `__tool` 时 skill 会退化成 36px 的开关按钮，卡片随之被压成一条竖线
    //   （2026-11-12 真机事故，见 CONFIRM_MIN_WIDTH）。
    const row =
      (anchor.closest('.ki-chat-cfg__tool, .ki-chat-cfg__item') as HTMLElement | null) ?? anchor;
    const a = row.getBoundingClientRect();
    const b = body?.getBoundingClientRect();
    // 锚行被滚出可视区（或面板已收起）⇒ 直接收起浮层，不让它悬在别的内容上
    if (a.width === 0 || (b && (a.bottom < b.top + 4 || a.top > b.bottom - 4))) {
      closeConfirm();
      return;
    }
    const width = Math.min(Math.max(a.width, CONFIRM_MIN_WIDTH), h.width - 8);
    const left = Math.max(4, Math.min(a.left - h.left, h.width - width - 4));
    setConfirmRect(
      h.bottom - a.bottom >= CONFIRM_SPACE_BELOW
        ? { left, width, top: a.bottom - h.top + 6 }
        : { left, width, bottom: h.bottom - a.top + 6 },
    );
  }, [confirm, closeConfirm]);

  // 首帧在 paint 前定位（不用 effect + 一次可见的重排），滚动 / 缩放跟随
  useLayoutEffect(() => {
    if (!confirm) return;
    placeConfirm();
    const onMove = (): void => placeConfirm();
    window.addEventListener('scroll', onMove, true);
    window.addEventListener('resize', onMove);
    return () => {
      window.removeEventListener('scroll', onMove, true);
      window.removeEventListener('resize', onMove);
    };
  }, [confirm, placeConfirm]);

  // 点浮层之外一律视为取消（点开关本身除外 —— 它自己的 click 会重新走一遍确认）
  useEffect(() => {
    if (!confirm) return;
    const onDown = (e: MouseEvent): void => {
      const t = e.target as Node;
      if (confirmRef.current?.contains(t)) return;
      if (confirm.anchor?.contains(t)) return;
      closeConfirm();
    };
    document.addEventListener('mousedown', onDown, true);
    return () => document.removeEventListener('mousedown', onDown, true);
  }, [confirm, closeConfirm]);

  /**
   * 打开即把焦点放到「取消」（Enter 不该误开危险工具）。
   *
   * ⚠️ 依赖 `placed`：首帧卡片还是 `visibility: hidden`（落点没量到），对隐藏元素
   *    focus() 是**静默无效**的 —— 实测焦点会留在开关上，这里等落点就位后补一次。
   */
  const placed = confirmRect !== null;
  useEffect(() => {
    if (!confirm || !placed) return;
    confirmCancelRef.current?.focus({ preventScroll: true });
  }, [confirm, placed]);

  // Esc 分层退出：确认卡 → 模态（模态自带未保存确认）→ 配置层
  // ⚠️ 真机走查修正：原实现遇到 confirm 直接 return 且**没人在关卡**，
  //    导致"危险确认卡打开时 Esc 完全无效"（demo 有分层，落地时漏了）
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      if (modal) return; // 模态框自己处理（它还有一层未保存确认）
      if (confirm) {
        closeConfirm();
        return;
      }
      /**
       * 页面模式（`hideHeader`）不把 Esc 绑成「退出本页」：
       * 设置页是文档流页面，Esc 是用户随手按的取消键，把它变成一次路由跳转很突兀
       * （「我只想取消一下，怎么被踢回事件页了」）。这层语义只属于面板覆盖层。
       */
      if (hideHeader) return;
      handleClose();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [modal, confirm, closeConfirm, handleClose, hideHeader]);

  const groups = data?.toolGroups ?? [];
  // 上移到此处（原在 `toggleAnalysisSkill` 之后）：skill 依赖提示要用它判断「该工具是否属于
  // 整组开关的组」，而在函数体内引用后声明的 const 会被 TS 判为 used before declaration。
  const analysisGroups = data?.analysisToolGroups ?? [];

  /**
   * skill 依赖提示文案（事件 #143）：`atomic` 组（源码只读）整组一个开关后，
   * 提示必须指向组，而不是让用户去找一个已经不出现在页面上的 `fs_*` 行。
   */
  const groupNeedText = (
    need: string,
    list: ReadonlyArray<{ label: string; names: string[]; atomic?: boolean }>,
  ): string => {
    const g = list.find((x) => x.names.includes(need));
    return g?.atomic === true ? `需先开启「${g.label}」` : `需先启用 ${need} 工具`;
  };

  /**
   * "默认 / 已修改"判定。
   *
   * ★ 2026-10-13：skill 的**描述也是配置的一部分** —— 只比 content 会让"改了描述"显示成"默认"，
   *   用户以为没保存上（描述现在决定 AI 要不要加载它，改它比改正文更常见）。
   */
  const isDefaultSkill = (s: PromptSkill): boolean => {
    const def = data?.defaults.skills.find((d) => d.id === s.id);
    if (!def) return false;
    return def.content === s.content && (def.description ?? '') === (s.description ?? '');
  };
  const isDefaultPrompt = (content: string): boolean => data?.defaults.prompt.content === content;

  /**
   * 「内置内容已更新」判定（2026-11-19）。
   *
   * 后端在读取时会把 `edited === false` 的内置条目刷成代码最新版；能走到这里的只剩两种：
   * 用户改过的（`edited === true`，不该提示）和历史配置（没有该字段 ⇒ 不知道改没改过）。
   * 后者内容又与当前默认不一致 ⇒ 标「内置已更新」，提示点开卡片恢复默认。
   */
  const isStaleBuiltin = (item: { content: string; edited?: boolean }, defContent: string | undefined): boolean => (
    defContent !== undefined && item.edited !== true && item.content !== defContent
  );

  /**
   * 「去启用」：把依赖工具那一行滚到视野中间并短暂高亮。
   *
   * 刻意**不代替用户打开工具** —— 用户明确要求「必须手动先启用 ki_edit_relation」，
   * 这里只负责让他一眼看到该点哪一行（危险工具本身还要走一次二次确认）。
   */
  const revealTool = (name: string): void => {
    // 事件 #143：组开关把行收起后 `[data-tool]` 已不存在 —— 回退到组标题的
    // `data-tool-alias`（`~=` 按空格分词匹配，由 `ToolsSection` 把组内工具名写进去），
    // 否则「去启用」会静默无反应（本函数找不到元素就 return）。
    const el = cfgRef.current?.querySelector(
      `[data-tool="${name}"], [data-tool-alias~="${name}"]`,
    ) as HTMLElement | null;
    if (!el) return;
    el.scrollIntoView({ block: 'center', behavior: 'smooth' });
    el.classList.add('ki-chat-cfg__tool--hint');
    setTimeout(() => el.classList.remove('ki-chat-cfg__tool--hint'), 1600);
  };

  /**
   * 启用/停用：即时生效（B 方案 —— 不再等底部「保存」）。
   *
   * ★ 前置依赖（2026-11-11）：skill 依赖的工具没开时**不放行启用**，改为指路浮层。
   *   停用方向永远放行（关掉不需要任何前置条件）。
   */
  const toggleSkill = (id: string, anchor?: HTMLElement): void => {
    const target = draft?.skills.find((s) => s.id === id);
    const need = SKILL_REQUIRED_TOOLS[id];
    if (target && !target.enabled && need && draft?.tools[need] !== true) {
      setConfirm({
        title: `需先启用 ${need} 工具`,
        // 文案刻意一句话：具体在哪个分组、开启后会不会再确认一次，都由「去启用」按钮
        // 直接跳到那一行呈现，不在这里铺开（用户 2026-11-12 反馈"提示内容太多"）。
        text: `请先开启这个 MCP 工具，再回来启用该 skill。`,
        yesLabel: '去启用',
        yesDanger: false,
        onYes: () => revealTool(need),
        ...(anchor ? { anchor } : {}),
      });
      return;
    }
    commit((d) => ({ ...d, skills: d.skills.map((s) => (s.id === id ? { ...s, enabled: !s.enabled } : s)) }));
  };

  const patchSkill = (id: string, patch: Partial<PromptSkill>): void => {
    commit((d) => ({ ...d, skills: d.skills.map((s) => (s.id === id ? { ...s, ...patch } : s)) }));
  };

  const isDefaultAnalysisSkill = (s: PromptSkill): boolean => {
    const def = data?.defaults.analysis?.skills.find((d) => d.id === s.id);
    if (!def) return false;
    return def.content === s.content && (def.description ?? '') === (s.description ?? '');
  };
  const isDefaultAnalysisPrompt = (content: string): boolean =>
    (data?.defaults.analysis?.prompt.content ?? data?.defaults.analysisPrompt?.content) === content;

  const toggleAnalysisSkill = (id: string, anchor?: HTMLElement): void => {
    const target = analysisCfg.skills.find((s) => s.id === id);
    const need = ANALYSIS_SKILL_REQUIRED_TOOLS[id];
    if (target && !target.enabled && need && !analysisToolOn(need)) {
      setConfirm({
        title: groupNeedText(need, analysisGroups),
        text: '请先开启这个只读工具组，再回来启用该 skill。',
        yesLabel: '去启用',
        yesDanger: false,
        onYes: () => revealTool(need),
        ...(anchor ? { anchor } : {}),
      });
      return;
    }
    mutateAnalysis((a) => ({
      ...a,
      skills: a.skills.map((s) => (s.id === id ? { ...s, enabled: !s.enabled } : s)),
    }));
  };

  /**
   * 某工具当前是否启用（**缺键按所属组默认**：危险组关、只读组开）。
   *
   * skill ↔ 工具依赖判断也走这里：旧写法 `analysisCfg.tools[need] !== true` 会把
   * 「缺键的只读工具」误判成关闭，从而误报「需先启用 fs_read」。
   * 判定本身在 `analysisToolOn`（共享纯函数）里 —— 渲染侧与依赖检查共用同一条口径。
   */
  const analysisToolOn = (name: string): boolean => analysisToolOnOf(analysisCfg.tools, analysisGroups, name);
  /**
   * 危险组默认关 —— **缺键时按所属组的 `danger` 判定**，不能一律视作开启。
   *
   * ⚠️ 与对话面板的 `draft?.tools[n] === true`（缺键=关）语义相反：分析侧历史上是
   * 「缺键=开」（只读组默认全开）。新增写入组若沿用旧写法，旧配置会渲染成全开。
   * 这条差异现在收在 `resolveToolOn(..., 'group')` 里（纯函数，有单测锁着）。
   */
  /**
   * scope 候选的右侧徽标：**只标注与「能不能读到代码」相关的信息**。
   * 「维度不一致 / 仅全文」是知识库检索状态，与目标代码目录无关，不在这里显示（视图页才有）。
   * 只标与「能不能读到代码」有关的信息（只读库）。数据源目录不在这里出现。
   */
  /**
   * 候选只标「只读」。
   *
   * ★ 不再标「Git 仓库 / 本地目录」，也**不**把数据源的目录填进来（2026-11-16 用户纠正）：
   *   数据源是"知识要到哪去取"，分析目标目录是"代码在哪"，两者是不同的概念 ——
   *   一旦允许一键填入，用户会误以为它们绑在一起。数据源登记信息仍由后端
   *   `datasourceDirs` 下发（设置页其它地方可能用），但这里不消费。
   */
  const analysisScopeMeta = (info: { scope: string; readonly?: boolean }): ReactElement => (
    <>{info.readonly ? <span className="sp-tag sp-tag--ro">只读</span> : null}</>
  );
  const analysisScopeOptionTitle = (info: { scope: string; readonly?: boolean }): string | undefined => (
    info.readonly ? '只读库：AI 分析只能读取它的文档' : undefined
  );

  /** 落盘失败后的「重试」：把当前草稿重新排进队列（不丢用户改动，也不静默吞错） */
  const retrySave = (): void => {
    const latest = draftRef.current;
    if (!latest) return;
    queuedRef.current = latest;
    drainRef.current();
  };

  const modalItem: PromptEditDraft | null = (() => {
    if (!modal || !draft) return null;
    if (modal.kind === 'prompt') {
      // 基础提示词没有描述（它不是"可被调用的能力"，而是恒定注入的规则）
      return { id: 'prompt', name: '基础提示词', description: '', content: draft.prompt.content, builtin: true };
    }
    if (modal.kind === 'new-skill') {
      return { id: newSkillId(), name: '', description: '', content: '', builtin: false };
    }
    if (modal.kind === 'analysis') {
      return {
        id: 'analysis-prompt',
        name: '代码定位提示词',
        description: '',
        content: analysisCfg.prompt.content || data?.defaults.analysis?.prompt.content || data?.defaults.analysisPrompt?.content || '',
        builtin: true,
      };
    }
    if (modal.kind === 'new-analysis-skill') {
      return { id: newSkillId(), name: '', description: '', content: '', builtin: false };
    }
    if (modal.kind === 'analysis-skill') {
      const s = analysisCfg.skills.find((x) => x.id === modal.id);
      return s ? { id: s.id, name: s.name, description: s.description, content: s.content, builtin: s.builtin } : null;
    }
    if (modal.kind === 'find') {
      // 2026-11-16 起唯一权威是 `find.prompt`；`findPrompt` 只是镜像（老配置读取兼容）
      return {
        id: 'find-prompt',
        name: '检索定位提示词',
        description: '',
        content: draft.find?.prompt.content ?? draft.findPrompt?.content ?? data?.defaults.find?.prompt.content ?? '',
        builtin: true,
      };
    }
    if (modal.kind === 'sink') {
      return {
        id: 'sink-prompt',
        name: '沉淀提示词',
        description: '',
        content: draft.sink?.prompt.content ?? data?.defaults.sink?.prompt.content ?? '',
        builtin: true,
      };
    }
    if (modal.kind === 'find-skill') {
      const s = findCfg.skills.find((x) => x.id === modal.id);
      return s ? { id: s.id, name: s.name, description: s.description, content: s.content, builtin: s.builtin } : null;
    }
    const s = draft.skills.find((x) => x.id === modal.id);
    return s ? { id: s.id, name: s.name, description: s.description, content: s.content, builtin: s.builtin } : null;
  })();

  /**
   * 三条能力的卡片入参（2026-12-08 抽公共 section）。
   *
   * 判定（默认值 / stale / 依赖提示）留在本层 —— 它要读草稿与服务端 limits；
   * `promptConfigSections.tsx` 是纯呈现、不碰状态。这里把判定结果摊平成
   * `SkillEntryView[]` / `ToolGroupView[]`，三个能力各一份，卡片组件只有一个。
   *
   * ★ 六个 `stale` 入口（对话/分析/查找 × 提示词 + skill）全在这里，提示词那两个
   *   走 PromptSection 的 `stale` prop。以前它们散在 12 个卡片位里，漏传一处就静默。
   */
  const chatSkillViews = useMemo<SkillEntryView[]>(() => (draft?.skills ?? []).map((s) => {
    const need = SKILL_REQUIRED_TOOLS[s.id];
    const notReady = need !== undefined && draft?.tools[need] !== true;
    return {
      id: s.id,
      name: s.name,
      description: s.description,
      content: s.content,
      enabled: s.enabled,
      isDefault: isDefaultSkill(s),
      stale: isStaleBuiltin(s, data?.defaults.skills.find((d) => d.id === s.id)?.content),
      ...(notReady ? { note: { text: `需先启用 ${need} 工具`, tool: need } } : {}),
    };
  }), [draft, data]);

  /**
   * 工具分组 → 卡片视图。展平逻辑在共享模块的 `toToolGroupViews`（纯函数，有单测）：
   * 对话 `off`（缺键=关）、分析 / 查找 `group`（缺键按 danger 判定）——
   * 两者**语义相反且不得统一**，纯函数里写着为什么。
   */
  const chatToolGroups = useMemo(
    () => toToolGroupViews(groups, draft?.tools ?? {}, 'off'),
    [groups, draft],
  );

  const analysisSkillViews = useMemo<SkillEntryView[]>(() => analysisCfg.skills.map((s) => {
    const need = ANALYSIS_SKILL_REQUIRED_TOOLS[s.id];
    const notReady = need !== undefined && !analysisToolOn(need);
    return {
      id: s.id,
      name: s.name,
      description: s.description,
      content: s.content,
      enabled: s.enabled,
      isDefault: isDefaultAnalysisSkill(s),
      stale: isStaleBuiltin(s, data?.defaults.analysis?.skills.find((d) => d.id === s.id)?.content),
      ...(notReady ? { note: { text: groupNeedText(need, analysisGroups), tool: need } } : {}),
    };
    // ★ 依赖必须带 `analysisCfg.tools`：开关工具时 `skills` 数组引用不变（`{...a, tools}` 只换
    //   tools），只依赖 skills 会让「需先启用 X 工具」的提示在开启后仍然挂着 —— 用户以为没生效。
  }), [analysisCfg.skills, analysisCfg.tools, data, analysisGroups]);

  const analysisToolGroupViews = useMemo(
    () => toToolGroupViews(analysisGroups, analysisCfg.tools, 'group'),
    [analysisGroups, analysisCfg.tools],
  );

  const findSkillViews = useMemo<SkillEntryView[]>(() => findCfg.skills.map((s) => {
    const need = data?.findSkillRequiredTools?.[s.id];
    const defContent = data?.defaults.find?.skills.find((d) => d.id === s.id)?.content ?? '';
    const notReady = need !== undefined && findCfg.tools[need] !== true;
    return {
      id: s.id,
      name: s.name,
      description: s.description,
      content: s.content,
      enabled: s.enabled,
      isDefault: s.content === defContent,
      stale: isStaleBuiltin(s, defContent),
      ...(notReady ? { note: { text: `需先启用 ${need} 工具`, tool: need } } : {}),
    };
  }), [findCfg.skills, findCfg.tools, data]);

  const findToolGroupViews = useMemo(
    // ★ 查找沿用「缺键 = 关」（`tools[n] === true`）—— 与对话同口径、与分析相反。
    //   默认值实际由服务端 `defaults.find.tools` 补齐，这里只负责如实映射草稿。
    () => toToolGroupViews(data?.findToolGroups ?? [], findCfg.tools, 'off'),
    [data?.findToolGroups, findCfg.tools],
  );

  return (
    <section
      ref={cfgRef}
      className="ki-chat-cfg"
      data-open="true"
      data-capability={capability}
      data-readonly={readOnly ? 'true' : 'false'}
      role={hideHeader ? 'region' : 'dialog'}
      aria-modal={hideHeader ? undefined : true}
      aria-label={capability === 'chat' ? '对话配置' : 'AI 能力配置'}
    >
      <div className="ki-chat-cfg__savedbar" data-open={showSavedBar} />

      {!hideHeader && (
        <header className="ki-chat-cfg__head">
          <span className="ki-chat-cfg__title">对话配置</span>
          <span className="ki-chat-cfg__spacer" />
          <button type="button" className="ki-chat-iconbtn" aria-label="关闭配置" onClick={handleClose}>
            <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true">
              <path d="M4.5 4.5l7 7M11.5 4.5l-7 7" />
            </svg>
          </button>
        </header>
      )}

      <div className="ki-chat-cfg__body">
        {loading && <p className="ki-chat-cfg__hint">读取配置…</p>}
        {loadError && (
          <p className="ki-chat-cfg__warn">
            {loadError}
            <button type="button" className="ki-chat-btn ki-chat-btn--ghost" onClick={reload}>重试</button>
          </p>
        )}
        {/* 配置源损坏已回退默认：必须可见（fail-loud），否则用户会以为"我的改动没保存上" */}
        {data?.issue && <p className="ki-chat-cfg__warn">配置文件有问题，已回退默认：{data.issue}</p>}

        {capability === 'chat' && draft && data && (
          <>
            <PromptSection
              name="基础提示词"
              content={draft.prompt.content}
              isDefault={isDefaultPrompt(draft.prompt.content)}
              stale={isStaleBuiltin(draft.prompt, data.defaults.prompt.content)}
              hint="新建会话时注入一次并成为该会话的固定规则；此后改这里只对之后新建的会话生效。"
              onEdit={() => setModal({ kind: 'prompt' })}
            />

            <SkillSection
              skills={chatSkillViews}
              badge={llmReady ? `${draft.skills.filter((s) => s.enabled).length} / ${data.limits.maxSkills} 可调用` : 'LLM 未配置'}
              hint="启用的 skill 只把「名称 + 描述」列给 AI（正文不常驻），由 AI 判断需要时加载；停用的不会出现在清单里，AI 也调不到。"
              canAdd={draft.skills.length < data.limits.maxSkills}
              readOnly={readOnly}
              disabled={!llmReady}
              onToggle={toggleSkill}
              onEdit={(id) => setModal({ kind: 'skill', id })}
              onNoteClick={revealTool}
              onAdd={() => setModal({ kind: 'new-skill' })}
            />

            {/* ── 上下文窗口（REQ-20261014-001）：与其余项同属对话配置，随下方「保存」提交 ──
                用户裁决：`config.yaml` 的 `llm.contextChars` 只作**部署默认**，界面改的值单独存
                （`prompt-config.json` 的 `contextChars`），**不写配置文件** */}
            <div className="ki-chat-cfg__field">
              <span className="ki-chat-cfg__label">
                上下文窗口
                <em className="ki-chat-cfg__badge">
                  {ctxOverridden ? '自定义' : `默认 ${formatKUnit(ctxDefaultChars)}`}
                </em>
              </span>
              <p className="ki-chat-cfg__hint">
                上下文占比与预警的字符口径上限（K = 1000 字符），不是模型 token 窗口 ——
                调整它只改变读数与预警时机，不改变 AI 实际能承载的内容量。
                配置文件（config.yaml）里的值是默认值，这里填的值单独保存、不修改该文件。
              </p>
              <div className="ki-chat-cfg__ctxrow">
                <input
                  type="text"
                  inputMode="decimal"
                  className="ki-chat-cfg__ctxinput"
                  aria-label="上下文上限（K）"
                  aria-invalid={ctxTextInvalid || undefined}
                  value={ctxText}
                  onChange={(e) => handleCtxInput(e.target.value)}
                  onBlur={flushPending}
                />
                <span className="ki-chat-cfg__ctxunit">K</span>
                <span className="ki-chat-cfg__ctxsp" />
                <button
                  type="button"
                  className="ki-chat-btn ki-chat-btn--ghost"
                  disabled={!ctxOverridden}
                  onClick={handleCtxReset}
                >
                  恢复默认
                </button>
              </div>
              <p className="ki-chat-cfg__hint">
                {ctxOverridden ? '当前：自定义 ' : '当前：默认 '}
                {formatKUnit(draft.contextChars ?? ctxDefaultChars)}
                （{(draft.contextChars ?? ctxDefaultChars).toLocaleString('en-US')} 字符）
                {ctxOverridden ? ` · 默认 ${formatKUnit(ctxDefaultChars)}` : ''}
                {/**
                 * 顶层未覆盖但「已启用模型条目」带了上下文刻度时，实际生效值来自条目而非部署默认 ——
                 * 不说这句，卡片会显示"默认 6.0K"而系统按条目值工作（`contextCharsDefault` 已按部署默认口径修正）。
                 */}
                {!ctxOverridden && activeModel?.contextChars !== undefined && (
                  <> · 实际生效跟随已启用模型「{activeModel.model}」：{formatKUnit(activeModel.contextChars)}</>
                )}
              </p>
              {/**
                * 降级 fail-loud：旧版服务端不认识 `contextChars`，会**静默丢弃**（仍返回 200），
                * 表现为"保存成功但值没变"。这里前置告知，而不是等用户困惑 ——
                * 判据是响应里有没有 `contextCharsDefault`（新版本必有）。
                */}
              {data.contextCharsDefault === undefined && (
                <p className="ki-chat-cfg__warn">
                  服务端未返回上限的默认值：通常是后端尚未重启，本项的保存可能不会生效。
                </p>
              )}
              {ctxTextInvalid && (
                <p className="ki-chat-cfg__warn">
                  请输入正数（K）：如 500、1000；上限 {CONTEXT_LIMIT_K_MAX}K。
                </p>
              )}
              {/* R6：极小 / 极大但**合法**的值 —— 不拦截保存，只把"会发生什么"说清楚 */}
              {ctxSizeHint === 'small' && (
                <p className="ki-chat-cfg__warn">
                  值偏小：系统提示与检索规则本身约占 3~4K 字符，过小会让占比长期落在预警区
                  —— 只影响读数与预警，不影响 AI 实际能力。
                </p>
              )}
              {ctxSizeHint === 'large' && (
                <p className="ki-chat-cfg__warn">
                  值偏大：占比会长期接近 0，预警将失去意义（硬上界 {CONTEXT_LIMIT_K_MAX}K）。
                </p>
              )}
            </div>

            {/* ── 工具预算（REQ-20261015-001）：与上下文窗口同层、同一「保存」提交；
                   两个旋钮在同一分组里天然会被一起调 ⇒ 组合不合理时给提示（场景推演发现） ── */}
            <div className="ki-chat-cfg__field">
              <span className="ki-chat-cfg__label">
                工具预算
                <em className="ki-chat-cfg__badge">
                  {trOverridden || hitsOverridden ? '自定义' : `默认 ${formatKUnit(trDefault)} / ${hitsDefault} 条`}
                </em>
              </span>
              <p className="ki-chat-cfg__hint">
                仅作用于 AI 对话内的工具调用：返回上限是单次工具返回被截断的阈值；
                条数默认值是 AI 未指定时一次检索取回的条数（AI 可在 1–{hitsMax} 内自主指定）。
                与上面的「上下文窗口」不同 —— 这两项是真实行为预算，会改变 AI 实际看到的内容量。
              </p>
              <div className="ki-chat-cfg__ctxrow">
                <input
                  type="text"
                  inputMode="decimal"
                  className="ki-chat-cfg__ctxinput"
                  aria-label="工具返回上限（K 字符）"
                  aria-invalid={trInvalid || undefined}
                  value={toolRespText}
                  onChange={(e) => handleToolRespInput(e.target.value)}
                  onBlur={flushPending}
                />
                <span className="ki-chat-cfg__ctxunit">K 字符</span>
                <span className="ki-chat-cfg__ctxsp" />
                <button
                  type="button"
                  className="ki-chat-btn ki-chat-btn--ghost"
                  disabled={!trOverridden}
                  onClick={handleToolRespReset}
                >
                  恢复默认
                </button>
              </div>
              <div className="ki-chat-cfg__ctxrow">
                <input
                  type="text"
                  inputMode="numeric"
                  className="ki-chat-cfg__ctxinput"
                  aria-label="检索条数默认值（条）"
                  aria-invalid={hitsInvalid || undefined}
                  value={hitsText}
                  onChange={(e) => handleHitsInput(e.target.value)}
                  onBlur={flushPending}
                />
                <span className="ki-chat-cfg__ctxunit">条</span>
                <span className="ki-chat-cfg__ctxsp" />
                <button
                  type="button"
                  className="ki-chat-btn ki-chat-btn--ghost"
                  disabled={!hitsOverridden}
                  onClick={handleHitsReset}
                >
                  恢复默认
                </button>
              </div>
              {trInvalid && (
                <p className="ki-chat-cfg__warn">
                  返回上限请输入 {trMin !== undefined ? trMin / 1000 : '?'}–{trMax !== undefined ? trMax / 1000 : '?'} K 之间的数字。
                </p>
              )}
              {hitsInvalid && (
                <p className="ki-chat-cfg__warn">
                  检索条数请输入 {hitsMin}–{hitsMax} 之间的整数。
                </p>
              )}
              {/* 组合提示（场景推演 🟡）：两个旋钮一起调时的坑 —— 条数调大反而答得更差 */}
              {comboWarn && !trInvalid && !hitsInvalid && (
                <p className="ki-chat-cfg__warn">
                  按当前组合（{hitsParsed} 条 × 每条约 1.2K 字符）多数检索返回会被截断 —— 建议同时调大返回上限。
                </p>
              )}
              {data.limits.toolResponseCharsMax === undefined && (
                <p className="ki-chat-cfg__warn">
                  服务端未返回工具预算的上限：通常是后端尚未重启，本项的保存可能不会生效。
                </p>
              )}
            </div>

            {/* ── 思考级别（REQ-20261016-001）：选项**只能**来自 config.yaml 的清单（本地不内置取值表）── */}
            <EffortSection
              ariaLabel="思考级别"
              hint="档位由 config.yaml 的 llm.reasoningEfforts 提供，仅作用于 AI 对话请求。「跟随默认」= 不使用覆盖值（回到部署默认档；都没有则不下发该参数）。档位是上游软约束：同一档位单次思考量波动很大（实测可达 10 倍），更高档通常更慢、更贵；多轮检索场景会叠加。"
              view={effortView}
              options={effortOptions}
              overridden={effortOverridden}
              readOnly={readOnly}
              supported={data.reasoningEffortOverridden !== undefined}
              onChange={handleEffortChange}
              onReset={handleEffortReset}
            />

            <ToolsSection
              groups={chatToolGroups}
              hint="开关即时生效（下一次提问即按新开关暴露工具）。默认只开只读工具；写入 / 删除开启即授权 AI 执行，请谨慎。源码只读（fs_*）整组一个开关：开即四个工具全开、关即全关；「AI 分析」与「AI 对话」两组各自独立；MCP 问答由 ki_ask 的 read_source 单次整体控制。"
              readOnly={readOnly}
              disabled={!llmReady}
              afterGroupHeader={(key) => (key === 'code' ? <CodeRootsBlock codeRoots={data.codeRoots} /> : null)}
              onToggleGroup={(g, next) => {
                // 事件 #143：组开关一次写四键；仍走 commit 串行队列，不新增并发写路径。
                // 对话侧 skill（doc-editing）依赖 ki_edit_relation，不在 fs 组内，故无需依赖联动；
                // 若将来给对话加「依赖 fs_*」的 skill，这里要像分析侧那样收集 dependents。
                const names = g.rows.map((r) => r.name);
                commit((d) => {
                  const tools = { ...d.tools };
                  for (const n of names) tools[n] = next;
                  return { ...d, tools };
                });
              }}
              onToggle={(name, next, g, anchor) => {
                // 即时生效（B 方案）：确认后立刻落盘，不再等底部「保存」
                const apply = (): void => {
                  commit((d) => ({ ...d, tools: { ...d.tools, [name]: next } }));
                };
                /**
                 * ★ 反向联动（2026-11-11）：关掉被 skill 依赖的工具时一并停用该 skill。
                 *   否则会出现"AI 看到 doc-editing 却调不到 ki_edit_relation"——比不让开更糟。
                 */
                const dependents = draft?.skills.filter((s) => s.enabled && SKILL_REQUIRED_TOOLS[s.id] === name) ?? [];
                if (!next && dependents.length > 0) {
                  setConfirm({
                    ...disableToolConfirm(name, dependents),
                    onYes: () => commit((d) => ({
                      ...d,
                      tools: { ...d.tools, [name]: false },
                      skills: d.skills.map((s) => (SKILL_REQUIRED_TOOLS[s.id] === name ? { ...s, enabled: false } : s)),
                    })),
                    anchor,
                  });
                  return;
                }
                if (next && g.danger) {
                  // anchor = 这个开关：确认浮层贴着它那一行弹出（无遮罩，见 ConfirmState 注释）
                  setConfirm({ ...dangerToolConfirm(name, 'chat'), onYes: apply, anchor });
                  return;
                }
                apply();
              }}
            />
          </>
        )}

        {(capability === 'analysis' || capability === 'shared') && draft && data && (
          <>
            {/* 后端未重启的 fail-loud：判据用 `analysisPromptMaxChars`（与 analysis 域同批下发）。
                2026-11-18 前这里判的是 `analysisMaxRoundsMax`，随预算取消失去了该字段。 */}
            {capability === 'analysis' && data.limits.analysisPromptMaxChars === undefined && (
              <p className="ki-chat-cfg__warn">
                服务端未返回 AI 分析扩展配置：通常是后端尚未重启，目录与工具配置保存可能不会生效。
              </p>
            )}

            {/* ── 「AI 资源」共用的两块（2026-12-14 从 AI 分析迁出）──
                为什么不再挂在「AI 分析」页：这两项对**所有** AI 能力生效（对话 / 分析 / 追问 /
                沉淀 / MCP `ki_ask` 的 read_source），放分析页会被读成"分析专属"。 */}
            {capability === 'shared' && (
              <>
            {/* 1. 代码目录 + 关联资源目录（2026-12-14 新版 UI）
                视觉真源 demo/ai-resources/index.html：表格化映射 + 描述（KIAGENTS.md）抽屉
                + 关联资源目录。目录行的增删改仍走本层的草稿与落盘队列；
                资源目录 / 描述 / 同步状态后端未接入，面板内用前端 mock 并明确标注。 */}
            <AiResourcesPanel
              readOnly={readOnly}
              llmReady={llmReady}
              rows={analysisByScopeRows}
              scopes={scopeListData?.scopes ?? []}
              badge={analysisDirsBadge}
              onRemove={(idx) => removeAnalysisRow(idx)}
              onAdd={(scope, dir) => addAnalysisRow(scope, dir)}
              scopeMeta={analysisScopeMeta}
              scopeOptionTitle={analysisScopeOptionTitle}
              errors={analysisDirErrors}
              resources={resourceRows}
              onAddResource={addResource}
              onRemoveResource={removeResource}
            />

            {/* 1.5 关联知识库（2026-12-02 · REQ-20261201-002）
                · 位置：紧跟「代码目录」（两者同属"库与目录的对应关系"）
                · 语义：**候选提示**，不改变默认检索范围 —— hint 里必须说清，
                  否则用户会以为"配了就一定会查"，与实测行为（AI 自主判断）不符 */}
            {linksSupported && (
              <section className="ar-card" aria-labelledby="arLinksTitle">
                <div className="ar-card__head">
                  <span className="ar-card__title" id="arLinksTitle">③ 关联知识库（跨库提示）</span>
                  <span className="ar-card__badge">
                    {scopeLinks.length} 条{scopeLinks.some((l) => linkTargetState(l.to) !== 'ok') ? ' · 有失效' : ''}
                  </span>
                </div>
                <p className="ar-card__hint">
                  AI 需要时才查，<b>不会自动并入</b>默认检索范围；所有 AI 能力（对话 / 分析 / 追问 / 沉淀 / MCP 问答）共用这份配置。
                  描述会原样交给 AI，请写清「什么场景该查它」——AI 靠它判断要不要跨库。
                </p>

                <div className="ki-chat-cfg__list">
                  {scopeLinks.map((link) => {
                    const key = `${link.from}\u0000${link.to}`;
                    const state = linkTargetState(link.to);
                    const editing = linkDescEditing[key];
                    // 空白串按"未填写"处理：否则 `link.description` 为真但整块看着是空的，
                    // 占位热点与空态样式都不会生效
                    const hasDesc = link.description.trim().length > 0;
                    return (
                      // 已保存行 = 只读文本（点击才进编辑）：2026-12-14 用户反馈
                      // 「描述用常驻输入框显示太难看」——旧实现复用聊天面板的
                      // `.ki-chat-cfg__dirinput`（flex 1 1 220px），宽页面会拉到 800px+。
                      <div key={key} className="ar-link">
                        <span className="ar-scope" title={link.from}>{link.from}</span>
                        <span className="ar-link__arrow" aria-hidden="true">→</span>
                        <span className="ar-link__to">
                          <span className="ar-scope" title={link.to}>{link.to}</span>
                          {state === 'missing' && <span className="ar-link__state ar-link__state--bad">已不存在</span>}
                          {state === 'is-view' && <span className="ar-link__state ar-link__state--bad">视图不可关联</span>}
                          {!linkTargetHasDir(link.to) && state === 'ok' && (
                            <span className="ar-link__state" title="该库未配代码目录：只参与知识库检索，不参与代码检索">
                              ⚠未配目录
                            </span>
                          )}
                        </span>
                        {editing !== undefined ? (
                          <input
                            type="text"
                            className="ar-input ar-link__input"
                            aria-label={`${link.from} → ${link.to} 的描述`}
                            aria-invalid={state !== 'ok' || undefined}
                            autoFocus
                            value={editing}
                            placeholder="例如：模块专家契约层，查接口职责时看"
                            onChange={(e) => setLinkDescEditing((m) => ({ ...m, [key]: e.target.value }))}
                            // 失焦保存：打字过程中不打扰；空/超长时不写回并提示
                            onBlur={(e) => {
                              // Esc 已取消 → 卸载输入框补发的 blur 不算保存
                              if (linkDescEscapedRef.current === key) {
                                linkDescEscapedRef.current = null;
                                return;
                              }
                              commitLinkDesc(link.from, link.to, e.target.value);
                            }}
                            onKeyDown={(e) => {
                              if (e.key === 'Enter') {
                                commitLinkDesc(link.from, link.to, (e.target as HTMLInputElement).value);
                              } else if (e.key === 'Escape') {
                                /*
                                 * 就地取消，且**不冒泡**：本层有文档级 Esc（面板模式下会关掉整个
                                 * 配置层，丢弃草稿）。不拦住的话「取消一处编辑」会连面板一起关。
                                 */
                                e.stopPropagation();
                                // 放弃本次修改，回到只读文本（并拦掉随后的 blur）
                                linkDescEscapedRef.current = key;
                                setLinkDescEditing((m) => {
                                  const { [key]: _drop, ...rest } = m;
                                  return rest;
                                });
                              }
                            }}
                          />
                        ) : readOnly ? (
                          <span
                            className={`ar-link__desc ar-link__desc--ro${hasDesc ? '' : ' ar-link__desc--empty'}`}
                            title={hasDesc ? link.description : undefined}
                          >
                            <span className="ar-link__desc-text">{hasDesc ? link.description : '未填写描述'}</span>
                          </span>
                        ) : (
                          // 空描述也要有可点热点，否则这一行只能删了重建
                          <button
                            type="button"
                            className={`ar-link__desc${hasDesc ? '' : ' ar-link__desc--empty'}`}
                            title={hasDesc ? link.description : '点击填写描述'}
                            aria-label={`编辑 ${link.from} → ${link.to} 的关联描述：${hasDesc ? link.description : '未填写'}`}
                            onClick={() => {
                              // 上一轮 Esc 的守卫若因浏览器没补 blur 而残留，会误吞本次失焦保存
                              linkDescEscapedRef.current = null;
                              setLinkDescEditing((m) => ({ ...m, [key]: link.description }));
                            }}
                          >
                            <span className="ar-link__desc-text">{hasDesc ? link.description : '＋ 填写描述'}</span>
                            <Icon name="edit" className="ar-link__desc-pen" />
                          </button>
                        )}
                        <div className="ar-ops">
                          <button
                            type="button"
                            className="ar-iconbtn ar-iconbtn--danger"
                            disabled={readOnly}
                            aria-label={`删除 ${link.from} → ${link.to} 的关联`}
                            title="删除关联"
                            onClick={() => removeScopeLink(link.from, link.to)}
                          >
                            <Icon name="trash" />
                          </button>
                        </div>
                      </div>
                    );
                  })}

                  {/* 新增行（填完点「确认」= 加入并立即落盘） */}
                  {linkDraft && (
                    <div className="ki-chat-cfg__dirrow">
                      <ScopeMultiPicker
                        single
                        scopes={scopeListData?.scopes ?? []}
                        value={linkDraft.from ? [linkDraft.from] : []}
                        onChange={(next) => setLinkDraft({ ...linkDraft, from: next[0] ?? '' })}
                        maxWidth={160}
                        placeholder="源库"
                        emptyHint="源库"
                      />
                      <span className="ki-chat-cfg__note">→</span>
                      <ScopeMultiPicker
                        single
                        scopes={(scopeListData?.scopes ?? []).filter((s) => s.scope !== linkDraft.from)}
                        value={linkDraft.to ? [linkDraft.to] : []}
                        onChange={(next) => setLinkDraft({ ...linkDraft, to: next[0] ?? '' })}
                        maxWidth={160}
                        placeholder="关联库"
                        emptyHint="关联库"
                      />
                      <input
                        type="text"
                        className="ki-chat-cfg__dirinput"
                        aria-label="关联描述"
                        placeholder="什么场景该查它（必填）"
                        value={linkDraft.description}
                        onChange={(e) => setLinkDraft({ ...linkDraft, description: e.target.value })}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') addScopeLink();
                        }}
                      />
                      <button
                        type="button"
                        className="ki-chat-btn ki-chat-btn--ghost"
                        disabled={readOnly}
                        onClick={addScopeLink}
                      >
                        确认
                      </button>
                      <button
                        type="button"
                        className="ki-chat-btn ki-chat-btn--ghost"
                        onClick={() => {
                          setLinkDraft(null);
                          setLinkErrors([]);
                        }}
                      >
                        取消
                      </button>
                    </div>
                  )}
                </div>

                <button
                  type="button"
                  className="ar-btn ar-btn--ghost"
                  disabled={readOnly || scopeLinks.length >= (data.limits.scopeLinksMax ?? 50)}
                  onClick={() => {
                    setLinkErrors([]);
                    setLinkDraft({ from: '', to: '', description: '' });
                  }}
                >
                  ＋ 添加关联
                </button>
                {linkErrors.length > 0 ? (
                  <ul className="ki-chat-cfg__warnlist">
                    {linkErrors.map((msg, i) => <li key={`${i}-${msg}`}>{msg}</li>)}
                  </ul>
                ) : null}
              </section>
            )}

            {/* ④ 上下文注入预览（REQ-20261222-002 · S-05）：切 scope 看该库的启动注入上下文
                · 放在 ③ 关联知识库之后、原 ④ 模型配置之前；原 ④ 顺延为 ⑤
                · 卡头不显示「与 SessionStart/PreCompact 同源」那一行（用户 2026-12-22 确认删除） */}
            <ContextPreviewCard scopes={scopeListData?.scopes ?? []} readOnly={readOnly} />

            {/* ⑤ 模型配置（2026-12-17 · REQ-20261217-001）：列表 + 抽屉表单
                · 默认显示模型列表；点 [添加模型] / 点模型ID / 点操作列 [编辑] 打开抽屉表单
                · [是否启用] 开关：同一时刻至多一条（开新的自动关旧的）；缺省 = 部署默认（config.yaml llm 段）
                · 抽屉 [检查并保存]：静态校验 + 连通性探测 → 通过才落盘（探测失败即阻止保存） */}
            <section className="ar-card" aria-labelledby="arModelTitle">
              <div className="ar-card__head">
                <span className="ar-card__title" id="arModelTitle">⑤ 模型配置</span>
                <span className={`ar-card__badge${activeModel ? ' ar-card__badge--ok' : ''}`}>{modelBadge}</span>
                <span className="ar-card__sp" />
                <button
                  type="button"
                  className="ar-btn ar-btn--ghost"
                  disabled={readOnly || modelProbeOptions.length === 0}
                  title={modelProbeDisabledTitle || '选择一个模型，检测地址、密钥与模型是否可用'}
                  onClick={() => openModelProbe(defaultModelProbeKey(modelProbeOptions, activeModelId), false)}
                >
                  检测
                </button>
                <button
                  type="button"
                  className="ar-btn ar-btn--ghost"
                  disabled={readOnly || modelList.length >= modelsMax}
                  title={modelList.length >= modelsMax ? `最多 ${modelsMax} 个模型，先删除一条` : ''}
                  onClick={openModelAdd}
                >
                  ＋ 添加模型
                </button>
              </div>
              <p className="ar-card__hint">
                AI 对话 / 分析 / 追问 / 沉淀 / MCP 问答 共用「已启用」的模型；界面改的值单独保存、不写 config.yaml。
                未启用任何模型时回落 config.yaml 的 llm 段部署默认。
              </p>

              {modelList.length === 0 && !modelDefaultAvailable ? (
                <div className="ar-empty">
                  <p>还没有配置模型</p>
                  <p style={{ color: 'var(--ki-color-text-subtle)' }}>
                    添加一个模型（模型ID / 模型地址 / API 密钥）即可在界面启停切换；不配置时沿用 config.yaml 的 llm 段部署默认。
                  </p>
                </div>
              ) : (
                <div className="ar-table ar-table--model" role="table" aria-label="模型配置列表">
                  <div className="ar-table__row ar-table__row--head" role="row">
                    <span role="columnheader">模型ID（点它进入编辑）</span>
                    <span role="columnheader">上游地址</span>
                    <span role="columnheader">是否启用</span>
                    <span role="columnheader" style={{ textAlign: 'right' }}>操作</span>
                  </div>
                  {modelList.map((m) => {
                    const enabled = activeModelId === m.id;
                    const host = modelURLHost(m.baseURL);
                    return (
                      <div className="ar-table__row" role="row" key={m.id}>
                        <span role="cell" className="ar-model__idcell">
                          <button
                            type="button"
                            className="ar-model__id"
                            disabled={readOnly}
                            title="点击编辑这个模型"
                            onClick={() => openModelEdit(m)}
                          >
                            {m.model}
                          </button>
                          {modelProbeBadges[m.id] ? (
                            <span
                              className={`ar-model__probe-tag ${modelProbeBadges[m.id].ok ? 'ar-model__probe-tag--ok' : 'ar-model__probe-tag--err'}`}
                              title={modelProbeBadges[m.id].title}
                            >
                              {modelProbeBadges[m.id].text}
                            </span>
                          ) : null}
                        </span>
                        <span role="cell" className="ar-model__host" title={m.baseURL}>{host}</span>
                        <span role="cell">
                          <button
                            type="button"
                            role="switch"
                            aria-checked={enabled}
                            aria-label={`是否启用 ${m.model}`}
                            className="ki-chat-cfg__sw"
                            disabled={readOnly}
                            onClick={() => setModelEnabled(m.id, !enabled)}
                          />
                        </span>
                        <span role="cell" className="ar-ops">
                          {modelConfirmDeleteId === m.id ? (
                            <span className="ar-confirm" role="group" aria-label="确认删除模型">
                              <span className="ar-confirm__text">确认删除？</span>
                              <button type="button" className="ar-btn ar-btn--mini" disabled={readOnly} onClick={() => deleteModelEntry(m.id)}>
                                确认
                              </button>
                              <button type="button" className="ar-btn ar-btn--mini ar-btn--ghost" onClick={() => setModelConfirmDeleteId(null)}>
                                取消
                              </button>
                            </span>
                          ) : (
                            <>
                              <button
                                type="button"
                                className="ar-btn ar-btn--mini ar-btn--ghost"
                                disabled={readOnly}
                                title={modelProbeDisabledTitle || '检测这个模型当前是否可用（不修改配置）'}
                                onClick={() => openModelProbe(m.id, true)}
                              >
                                检测
                              </button>
                              <button
                                type="button"
                                className="ar-btn ar-btn--mini ar-btn--ghost"
                                disabled={readOnly}
                                title="编辑这个模型的设置"
                                onClick={() => openModelEdit(m)}
                              >
                                编辑
                              </button>
                              <button
                                type="button"
                                className="ar-btn ar-btn--mini ar-btn--ghost"
                                disabled={readOnly}
                                onClick={() => setModelConfirmDeleteId(m.id)}
                              >
                                删除
                              </button>
                            </>
                          )}
                        </span>
                      </div>
                    );
                  })}
                  {modelDefaultAvailable && (
                    <div className="ar-table__row" role="row">
                      <span role="cell" className="ar-model__idcell">
                        <span
                          className="ar-model__id ar-model__id--default"
                          title={data.llmDefault?.model ? '来自 config.yaml 的 llm 段（只读）' : 'config.yaml 的 llm 段未配置 model'}
                        >
                          {data.llmDefault?.model || '未配置 model'}
                        </span>
                        <span className="ar-model__tag">部署默认 · 只读</span>
                        {modelProbeBadges[MODEL_PROBE_DEFAULT_KEY] ? (
                          <span
                            className={`ar-model__probe-tag ${modelProbeBadges[MODEL_PROBE_DEFAULT_KEY].ok ? 'ar-model__probe-tag--ok' : 'ar-model__probe-tag--err'}`}
                            title={modelProbeBadges[MODEL_PROBE_DEFAULT_KEY].title}
                          >
                            {modelProbeBadges[MODEL_PROBE_DEFAULT_KEY].text}
                          </span>
                        ) : null}
                      </span>
                      <span role="cell" className="ar-model__host" title={data.llmDefault?.baseURL ?? ''}>
                        {modelURLHost(data.llmDefault?.baseURL)}
                      </span>
                      <span role="cell">
                        <button
                          type="button"
                          role="switch"
                          aria-checked={activeModelId === undefined}
                          aria-label="是否启用部署默认模型"
                          className="ki-chat-cfg__sw"
                          disabled={readOnly || activeModelId === undefined}
                          onClick={useDefaultModel}
                        />
                      </span>
                      <span role="cell" className="ar-ops">
                        <button
                          type="button"
                          className="ar-btn ar-btn--mini ar-btn--ghost"
                          disabled={readOnly}
                          title={modelProbeDisabledTitle || '检测部署默认模型（config.yaml 的 llm 段）是否可用'}
                          onClick={() => openModelProbe(MODEL_PROBE_DEFAULT_KEY, true)}
                        >
                          检测
                        </button>
                      </span>
                    </div>
                  )}
                </div>
              )}
            </section>

            {/* 模型配置抽屉：添加 / 编辑（点模型ID 进入） */}
            {modelDrawer && (
              <>
                <div className="ar-scrim" onClick={closeModelDrawer} />
                <aside className="ar-drawer ar-drawer--model" role="dialog" aria-modal="true" aria-labelledby="arModelDrawerTitle">
                  <div className="ar-drawer__head">
                    <span className="ar-drawer__title" id="arModelDrawerTitle">
                      {modelDrawer.mode === 'add' ? '模型配置 · 添加模型' : '模型配置 · 编辑模型'}
                    </span>
                    <span className="ar-drawer__sp" />
                    <button type="button" className="ar-iconbtn" aria-label="关闭" onClick={closeModelDrawer}>
                      <Icon name="x" />
                    </button>
                  </div>
                  <div className="ar-drawer__body">
                    <label className="ar-model__row">
                      <span className="ar-model__label">模型ID</span>
                      <input
                        type="text"
                        className="ar-input ar-model__input"
                        aria-label="模型ID"
                        aria-invalid={modelFieldErrors.model ? true : undefined}
                        disabled={readOnly}
                        placeholder="必填，如 deepseek-chat"
                        value={modelForm.model}
                        onChange={(e) => setModelForm((f) => ({ ...f, model: e.target.value }))}
                      />
                    </label>
                    <label className="ar-model__row">
                      <span className="ar-model__label">模型地址 baseURL</span>
                      <input
                        type="text"
                        className="ar-input ar-model__input"
                        aria-label="模型地址 baseURL"
                        aria-invalid={modelFieldErrors.baseURL ? true : undefined}
                        disabled={readOnly}
                        placeholder="必填，如 https://your-host/v1"
                        value={modelForm.baseURL}
                        onChange={(e) => setModelForm((f) => ({ ...f, baseURL: e.target.value }))}
                      />
                    </label>
                    <p className="ar-card__hint ar-model__hint">
                      ! 仅支持 OpenAI 兼容协议：请求发往 <code>{'${baseURL}/chat/completions'}</code>（SSE 流式），不做任何厂商适配。
                    </p>
                    <label className="ar-model__row">
                      <span className="ar-model__label">API 密钥 apiKey</span>
                      <input
                        type="password"
                        autoComplete="off"
                        className="ar-input ar-model__input"
                        aria-label="API 密钥 apiKey"
                        aria-invalid={modelFieldErrors.apiKey ? true : undefined}
                        disabled={readOnly}
                        placeholder={
                          modelDrawer.mode === 'edit' && modelKeySetIds.includes(modelDrawer.id)
                            ? '已设置（留空表示不修改）'
                            : data.llmDefault?.apiKeySet
                              ? '留空沿用 config.yaml 的密钥'
                              : '未配置（必填；支持 ${ENV_VAR}）'
                        }
                        value={modelForm.apiKey}
                        onChange={(e) => setModelForm((f) => ({ ...f, apiKey: e.target.value }))}
                      />
                    </label>
                    {modelDrawer.mode === 'edit' && modelKeySetIds.includes(modelDrawer.id) && (
                      <label className="ar-model__check">
                        <input
                          type="checkbox"
                          checked={modelClearKey}
                          disabled={readOnly || modelSaving}
                          onChange={(e) => setModelClearKey(e.target.checked)}
                        />
                        清除该条密钥（改用 config.yaml 的部署密钥；本次探测也不再使用该条旧密钥）
                      </label>
                    )}

                    <p className="ar-model__section">可选（不写即用默认值）</p>

                    <label className="ar-model__row">
                      <span className="ar-model__label">上下文刻度 contextChars</span>
                      <input
                        type="text"
                        inputMode="decimal"
                        className="ar-input ar-model__input"
                        aria-label="上下文刻度 contextChars"
                        aria-invalid={modelFieldErrors.contextChars ? true : undefined}
                        disabled={readOnly}
                        placeholder={`默认 ${contextLimitToKText(ctxDefaultChars)}（${formatKUnit(ctxDefaultChars)}）`}
                        value={modelForm.contextChars}
                        onChange={(e) => setModelForm((f) => ({ ...f, contextChars: e.target.value }))}
                      />
                    </label>
                    <label className="ar-model__row">
                      <span className="ar-model__label">单次超时 requestTimeoutMs</span>
                      <input
                        type="text"
                        inputMode="numeric"
                        className="ar-input ar-model__input"
                        aria-label="单次超时 requestTimeoutMs"
                        aria-invalid={modelFieldErrors.requestTimeoutMs ? true : undefined}
                        disabled={readOnly}
                        placeholder="默认 300000（5 分钟）"
                        value={modelForm.requestTimeoutMs}
                        onChange={(e) => setModelForm((f) => ({ ...f, requestTimeoutMs: e.target.value }))}
                      />
                    </label>
                    <label className="ar-model__row">
                      <span className="ar-model__label">最大输出 maxTokens</span>
                      <input
                        type="text"
                        inputMode="numeric"
                        className="ar-input ar-model__input"
                        aria-label="最大输出 maxTokens"
                        aria-invalid={modelFieldErrors.maxTokens ? true : undefined}
                        disabled={readOnly}
                        placeholder="默认不传（设小会被截断）"
                        value={modelForm.maxTokens}
                        onChange={(e) => setModelForm((f) => ({ ...f, maxTokens: e.target.value }))}
                      />
                    </label>
                    <label className="ar-model__row">
                      <span className="ar-model__label">温度 temperature</span>
                      <input
                        type="text"
                        inputMode="decimal"
                        className="ar-input ar-model__input"
                        aria-label="温度 temperature"
                        aria-invalid={modelFieldErrors.temperature ? true : undefined}
                        disabled={readOnly}
                        placeholder="默认不传（原样透传上游）"
                        value={modelForm.temperature}
                        onChange={(e) => setModelForm((f) => ({ ...f, temperature: e.target.value }))}
                      />
                    </label>
                    <label className="ar-model__row">
                      <span className="ar-model__label">工具调用 supportsTools</span>
                      <select
                        className="ar-input ar-model__input"
                        aria-label="工具调用 supportsTools"
                        disabled={readOnly}
                        value={modelForm.supportsTools}
                        onChange={(e) => setModelForm((f) => ({ ...f, supportsTools: e.target.value as '' | 'true' | 'false' }))}
                      >
                        <option value="">跟随默认（{data.llmDefault?.supportsTools === false ? '关' : '开'}）</option>
                        <option value="true">开（模型支持 function calling）</option>
                        <option value="false">关（走预检索降级）</option>
                      </select>
                    </label>
                    <label className="ar-model__row">
                      <span className="ar-model__label">图片输入 supportsImages</span>
                      <select
                        className="ar-input ar-model__input"
                        aria-label="图片输入 supportsImages"
                        disabled={readOnly}
                        value={modelForm.supportsImages}
                        onChange={(e) => setModelForm((f) => ({ ...f, supportsImages: e.target.value as '' | 'true' | 'false' }))}
                      >
                        <option value="">跟随默认（{data.llmDefault?.supportsImages === true ? '开' : '关'}）</option>
                        <option value="true">开（模型支持图片输入）</option>
                        <option value="false">关（禁用「+ 图片」入口）</option>
                      </select>
                    </label>
                    <label className="ar-model__row">
                      <span className="ar-model__label">图片张数 maxImagesPerMessage</span>
                      <input
                        type="text"
                        inputMode="numeric"
                        className="ar-input ar-model__input"
                        aria-label="图片张数 maxImagesPerMessage"
                        aria-invalid={modelFieldErrors.maxImagesPerMessage ? true : undefined}
                        disabled={readOnly}
                        placeholder="默认 4"
                        value={modelForm.maxImagesPerMessage}
                        onChange={(e) => setModelForm((f) => ({ ...f, maxImagesPerMessage: e.target.value }))}
                      />
                    </label>
                    <label className="ar-model__row">
                      <span className="ar-model__label">单图大小 maxImageBytes</span>
                      <input
                        type="text"
                        inputMode="decimal"
                        className="ar-input ar-model__input"
                        aria-label="单图大小 maxImageBytes（MB）"
                        aria-invalid={modelFieldErrors.maxImageBytes ? true : undefined}
                        disabled={readOnly}
                        placeholder="默认 4（MB）"
                        value={modelForm.maxImageBytes}
                        onChange={(e) => setModelForm((f) => ({ ...f, maxImageBytes: e.target.value }))}
                      />
                    </label>

                    <label className="ar-model__check">
                      <input
                        type="checkbox"
                        disabled={readOnly}
                        checked={modelSetActive}
                        onChange={(e) => setModelSetActive(e.target.checked)}
                      />
                      <span>保存后设为启用</span>
                    </label>

                    {modelFormError ? <p className="ki-chat-cfg__warn">{modelFormError}</p> : null}
                    {Object.keys(modelFieldErrors).length > 0 ? (
                      <ul className="ki-chat-cfg__warnlist">
                        {Object.entries(modelFieldErrors).map(([field, msg]) => (
                          <li key={field}>{MODEL_FIELD_LABELS[field] ?? field}：{msg}</li>
                        ))}
                      </ul>
                    ) : null}
                    {modelProbeFail ? (
                      <div className="ar-model__fail" role="alert">
                        <span>连通性检查未通过，未保存：{modelProbeFail.error}</span>
                        <span className="ar-card__sp" />
                        <button type="button" className="ar-btn ar-btn--ghost" disabled={modelSaving} onClick={() => setModelProbeFail(null)}>
                          知道了
                        </button>
                      </div>
                    ) : null}
                  </div>
                  <div className="ar-drawer__foot">
                    <span className="ar-card__sp" />
                    <button type="button" className="ar-btn ar-btn--ghost" disabled={modelSaving} onClick={closeModelDrawer}>
                      取消
                    </button>
                    <button type="button" className="ar-btn ar-btn--primary" disabled={readOnly || modelSaving} onClick={() => { void runModelSave(); }}>
                      {modelSaving ? '检查中…' : '检查并保存'}
                    </button>
                  </div>
                </aside>
              </>
            )}
              </>
            )}

            {/* 模型可用性检测弹窗（Portal 挂到 body，避免被配置层 z-index:20 层叠上下文困住） */}
            {modelProbe && capability === 'shared' && modelProbeOptions.length > 0 ? (
              <ModelProbeDialog
                options={modelProbeOptions}
                initialKey={modelProbe.initialKey}
                autoStart={modelProbe.autoStart}
                onClose={() => setModelProbe(null)}
                onChecked={handleModelProbed}
              />
            ) : null}

            {/* ── 以下为「AI 分析」专属 ── */}
            {capability === 'analysis' && (
              <>
            {/* 2. 基础提示词 */}
            <PromptSection
              name="代码定位提示词"
              content={analysisCfg.prompt.content}
              isDefault={isDefaultAnalysisPrompt(analysisCfg.prompt.content)}
              stale={isStaleBuiltin(analysisCfg.prompt, data?.defaults.analysis?.prompt.content)}
              hint="触发「AI 分析」时注入（与事件标题、描述、阶段进度及文档路径清单组合下发；文档正文由 AI 按需调用只读工具读取）。"
              onEdit={() => setModal({ kind: 'analysis' })}
            />

            {/* 3. Skill（AI 分析专属） */}
            <SkillSection
              skills={analysisSkillViews}
              badge={llmReady ? `${analysisCfg.skills.filter((s) => s.enabled).length} / ${data.limits.maxSkills} 可调用` : 'LLM 未配置'}
              hint="仅作用于「AI 分析」，与「AI 对话」的 Skill 互相独立；启用的 skill 由 AI 按需加载正文。"
              canAdd={analysisCfg.skills.length < data.limits.maxSkills}
              readOnly={readOnly}
              disabled={!llmReady}
              onToggle={toggleAnalysisSkill}
              onEdit={(id) => setModal({ kind: 'analysis-skill', id })}
              onNoteClick={revealTool}
              onAdd={() => setModal({ kind: 'new-analysis-skill' })}
            />

            {/* 4. 思考级别 */}
            <EffortSection
              ariaLabel="AI 分析思考级别"
              hint="档位由 config.yaml 的 llm.reasoningEfforts 提供，仅作用于「AI 分析」请求。"
              view={analysisEffortView}
              options={analysisEffortOptions}
              overridden={analysisEffortOverridden}
              readOnly={readOnly}
              supported={data.analysisReasoningEffortOverridden !== undefined}
              onChange={handleAnalysisEffortChange}
              onReset={handleAnalysisEffortReset}
            />

            {/* 4.5 分析前预取：程序调一次 ki_recall，模型调不到（无递归风险） */}
            <div className="ki-chat-cfg__field">
              <span className="ki-chat-cfg__label">分析前预取</span>
              <p className="ki-chat-cfg__hint">
                开始分析前由<b>程序</b>调一次 <b>ki_recall</b>（沿用「AI 查找」的配置），把「建议先读哪几篇 + 整体结论」放进上下文；
                模型无法反复调用它。预取失败（未配模型 / 未确认外发 / 限流 / 超时）只记一条过程步骤，不影响分析。
              </p>
              <div className="ki-chat-cfg__tool" data-tool="recall">
                <span className="ki-chat-cfg__tool-main">
                  <span className="ki-chat-cfg__tool-name">ki_recall</span>
                  <span className="ki-chat-cfg__tool-desc">
                    每次分析调用一次 · 候选上限 {analysisCfg.recall?.limit ?? 5} 篇
                  </span>
                </span>
                <span className="ki-chat-cfg__tool-sp" />
                <button
                  type="button"
                  role="switch"
                  aria-checked={llmReady && (analysisCfg.recall?.enabled !== false)}
                  aria-label="分析前预取"
                  disabled={readOnly || !llmReady}
                  title={!llmReady ? LLM_GATE_HINT : undefined}
                  className="ki-chat-cfg__sw"
                  onClick={() => mutateAnalysis((a) => ({
                    ...a,
                    recall: { enabled: !(a.recall?.enabled !== false), limit: a.recall?.limit ?? 5 },
                  }))}
                />
              </div>
            </div>

            {/* 5. 工具与权限（只读默认开；写入为危险组，默认关且开启需确认） */}
            <ToolsSection
              groups={analysisToolGroupViews}
              hint={(
                <>
                  只读工具默认全开；写入为<b>危险工具</b>，默认关闭 —— 开启即授权 AI 在分析过程中直接改动
                  「事件所在知识库」（全局生效，对所有库的所有分析），且分析在后台运行、执行时不会有逐次确认。
                  源码只读（fs_*）整组一个开关；与「AI 对话」两组各自独立，互不影响。
                </>
              )}
              readOnly={readOnly}
              disabled={!llmReady}
              onToggle={(name, next, g, anchor) => {
                const dependents = analysisCfg.skills.filter(
                  (s) => s.enabled && ANALYSIS_SKILL_REQUIRED_TOOLS[s.id] === name,
                );
                if (!next && dependents.length > 0) {
                  setConfirm({
                    ...disableToolConfirm(name, dependents),
                    onYes: () => mutateAnalysis((a) => ({
                      ...a,
                      tools: { ...a.tools, [name]: false },
                      skills: a.skills.map((s) => (
                        ANALYSIS_SKILL_REQUIRED_TOOLS[s.id] === name ? { ...s, enabled: false } : s
                      )),
                    })),
                    anchor,
                  });
                  return;
                }
                // 危险组开启需确认（关闭不需）：分析在后台跑，开启后 AI 无人值守写库
                if (next && g.danger) {
                  setConfirm({
                    ...dangerToolConfirm(name, 'analysis'),
                    onYes: () => mutateAnalysis((a) => ({
                      ...a,
                      tools: { ...a.tools, [name]: true },
                    })),
                    anchor,
                  });
                  return;
                }
                mutateAnalysis((a) => ({ ...a, tools: { ...a.tools, [name]: next } }));
              }}
              onToggleGroup={(g, next, anchor) => {
                // 事件 #143：组内四键同真同假。依赖收集按「组内任一名」（`collectGroupDependents`）——
                // 只按单个 name 比较会漏掉依赖 fs_read 的 skill，留下调不到工具的 skill。
                const names = g.rows.map((r) => r.name);
                const dependents = collectGroupDependents(analysisCfg.skills, ANALYSIS_SKILL_REQUIRED_TOOLS, names);
                const apply = (on: boolean, dependentIds?: ReadonlySet<string>): void => {
                  mutateAnalysis((a) => {
                    const tools = { ...a.tools };
                    for (const n of names) tools[n] = on;
                    if (dependentIds === undefined) return { ...a, tools };
                    return {
                      ...a,
                      tools,
                      skills: a.skills.map((s) => (dependentIds.has(s.id) ? { ...s, enabled: false } : s)),
                    };
                  });
                };
                if (!next && dependents.length > 0) {
                  setConfirm({
                    ...disableToolConfirm(g.label, dependents),
                    onYes: () => apply(false, new Set(dependents.map((s) => s.id))),
                    anchor,
                  });
                  return;
                }
                apply(next);
              }}
            />
              </>
            )}
          </>
        )}

        {capability === 'sink' && draft && data && (
          <SinkConfigPanel
            config={draft.sink}
            defaultPromptContent={data.defaults.sink?.prompt.content ?? ''}
            readOnly={readOnly}
            llmReady={llmReady}
            onEditPrompt={() => setModal({ kind: 'sink' })}
            onPatch={(mutate) => commit((d) => (d.sink ? { ...d, sink: mutate(d.sink) } : d))}
          />
        )}

        {capability === 'find' && draft && data && (
          <>
            {/* 2. 基础提示词 */}
            <PromptSection
              name="检索定位提示词"
              content={findCfg.prompt.content}
              isDefault={findCfg.prompt.content === (data.defaults.find?.prompt.content ?? '')}
              stale={isStaleBuiltin(findCfg.prompt, data.defaults.find?.prompt.content)}
              hint="深度查找时注入（与事件标题、描述、阶段进度及文档路径清单组合下发；正文由 AI 按需读取）。"
              onEdit={() => setModal({ kind: 'find' })}
            />

            {/* 3. Skill（AI 查找专属） */}
            <SkillSection
              skills={findSkillViews}
              badge={llmReady ? `${findCfg.skills.filter((s) => s.enabled).length} / ${data.limits.maxSkills} 可调用` : 'LLM 未配置'}
              hint={(
                <>
                  作用于「AI 查找」<b>与 MCP 工具 ki_recall</b>（同一套配置、同一条链路，只是过程可见性不同：
                  页面渲染检索步骤，MCP 只回最终结论），与「AI 对话」「AI 分析」的 Skill 互相独立；
                  内置只剩一个（refs-locate，给页面挑参考文档），<b>MCP 预取不加载 skill</b>
                  —— 它的判断口径写在基础提示词里。正文由 AI 按需加载，点卡片可查看与编辑（内置条目可恢复默认）。
                </>
              )}
              // 查找侧的 skill 是服务端内置、不开放自建 —— 不传 onAdd 即不渲染新增按钮
              canAdd={false}
              readOnly={readOnly}
              disabled={!llmReady}
              onToggle={toggleFindSkill}
              onEdit={(id) => setModal({ kind: 'find-skill', id })}
              onNoteClick={revealTool}
            />

            {/* 4. 思考级别 */}
            <EffortSection
              ariaLabel="AI 查找思考级别"
              hint="档位由 config.yaml 的 llm.reasoningEfforts 提供，仅作用于「AI 查找」请求。"
              view={findEffortView}
              options={findEffortOptions}
              overridden={findCfg.reasoningEffort !== undefined}
              readOnly={readOnly}
              supported={data.findReasoningEffortOverridden !== undefined}
              onChange={(v) => mutateFind((f) => {
                const n = { ...f };
                // ★ 选「跟随默认」= 删字段（与 AI 分析 / AI 对话同口径）。
                //   2026-12-08 修复：此前只判 `if (v)`，而哨兵 `__follow_default__` 是非空字符串
                //   ⇒ 选中它会把哨兵写进配置、服务端 400「是内部保留值，不应提交」。
                if (v && v !== EFFORT_FOLLOW_DEFAULT) n.reasoningEffort = v;
                else delete n.reasoningEffort;
                return n;
              })}
              onReset={() => mutateFind((f) => {
                const n = { ...f };
                delete n.reasoningEffort;
                return n;
              })}
            />

            {/* 5. 工具调用上限（2026-11-19）：限流 + 同一份数写进系统提示词 */}
            <div className="ki-chat-cfg__field">
              <span className="ki-chat-cfg__label">
                工具调用上限
                <em className="ki-chat-cfg__badge">
                  {findCallsEffective !== undefined ? `${findCallsEffective} 次` : '—'}
                </em>
              </span>
              <p className="ki-chat-cfg__hint">
                单次查找最多让 AI 调用几次工具（检索 + 读正文合计）；<b>这是上限，不是必须用满</b>，够用就收口。
                这个次数会一并写进发给 AI 的提示词，让它先做规划；MCP 工具 <b>ki_recall</b>（开工前预取）用的是同一个值。
                {findCallsSupported ? `默认 ${findCallsDefault} 次，可填 ${findCallsMin}–${findCallsMax}；不能取消上限。` : ''}
              </p>
              <p className="ki-chat-cfg__hint">
                <b>内部预算（不可配）</b>：模型轮次、单次工具结果字符上限由程序固定，只作防死循环与单次返回体积保护，
                不占本页配置位。
              </p>
              <div className="ki-chat-cfg__ctxrow">
                <input
                  type="text"
                  inputMode="numeric"
                  className="ki-chat-cfg__ctxinput"
                  aria-label="AI 查找工具调用上限"
                  aria-invalid={findCallsSupported && findCallsInvalid || undefined}
                  disabled={readOnly || !findCallsSupported}
                  value={findCallsText}
                  onChange={(e) => handleFindCallsInput(e.target.value)}
                  onBlur={handleFindCallsBlur}
                />
                <span className="ki-chat-cfg__ctxunit">次</span>
                <span className="ki-chat-cfg__ctxsp" />
                <button
                  type="button"
                  className="ki-chat-btn ki-chat-btn--ghost"
                  disabled={readOnly || findCallsDefault === undefined || findCfg.maxToolCalls === findCallsDefault}
                  onClick={handleFindCallsReset}
                >
                  恢复默认
                </button>
              </div>
              {!findCallsSupported && (
                <p className="ki-chat-cfg__warn">
                  后端没有返回这一项的取值边界（可能是旧版本服务仍在运行）：改不了，重启服务后再试。
                </p>
              )}
              {findCallsInvalid && findCallsSupported && (
                <p className="ki-chat-cfg__warn">
                  要填 {findCallsMin}–{findCallsMax} 之间的整数，不能留空（这一项没有「不限制」）。
                </p>
              )}
            </div>

            {/* 5.5 单次运行硬超时（2026-11-25）：同一份值作用于 AI 查找与 MCP 预取 */}
            <div className="ki-chat-cfg__field">
              <span className="ki-chat-cfg__label">
                单次运行超时
                <em className="ki-chat-cfg__badge">
                  {findTimeoutEffectiveMs !== undefined ? `${Math.round(findTimeoutEffectiveMs / 1000)} 秒` : '—'}
                </em>
              </span>
              <p className="ki-chat-cfg__hint">
                一次「AI 查找」或一次 MCP 预取（<b>ki_recall</b>）从开始到收口的硬上限；超时即中断并如实回报，
                不会静默返回空结论。次数与超时是两把尺：次数管「调几次」，超时管「跑多久」。
                {findTimeoutSupported
                  ? `默认 ${Math.round((findTimeoutDefaultMs ?? 0) / 1000)} 秒，可填 `
                    + `${Math.round((findTimeoutMinMs ?? 0) / 1000)}–${Math.round((findTimeoutMaxMs ?? 0) / 1000)} 秒。`
                  : ''}
              </p>
              <div className="ki-chat-cfg__ctxrow">
                <input
                  type="text"
                  inputMode="numeric"
                  className="ki-chat-cfg__ctxinput"
                  aria-label="AI 查找单次运行超时（秒）"
                  aria-invalid={findTimeoutSupported && findTimeoutInvalid || undefined}
                  disabled={readOnly || !findTimeoutSupported}
                  value={findTimeoutText}
                  onChange={(e) => handleFindTimeoutInput(e.target.value)}
                  onBlur={handleFindTimeoutBlur}
                />
                <span className="ki-chat-cfg__ctxunit">秒</span>
                <span className="ki-chat-cfg__ctxsp" />
                <button
                  type="button"
                  className="ki-chat-btn ki-chat-btn--ghost"
                  disabled={readOnly || findTimeoutDefaultMs === undefined || findCfg.timeoutMs === findTimeoutDefaultMs}
                  onClick={handleFindTimeoutReset}
                >
                  恢复默认
                </button>
              </div>
              {!findTimeoutSupported && (
                <p className="ki-chat-cfg__warn">
                  后端没有返回这一项的取值边界（可能是旧版本服务仍在运行）：改不了，重启服务后再试。
                </p>
              )}
              {findTimeoutInvalid && findTimeoutSupported && (
                <p className="ki-chat-cfg__warn">
                  要填 {Math.round((findTimeoutMinMs ?? 0) / 1000)}–{Math.round((findTimeoutMaxMs ?? 0) / 1000)}
                  {' '}秒之间的整数，不能留空。
                </p>
              )}
            </div>

            {/* 6. 工具与权限 */}
            <ToolsSection
              groups={findToolGroupViews}
              badge={llmReady ? `${Object.values(findCfg.tools).filter(Boolean).length} / ${Object.keys(findCfg.tools).length} 已开` : 'LLM 未配置'}
              hint="全部为只读工具；文件工具（fs_*）仅在「AI 分析」「AI 对话」提供，查找不提供。"
              readOnly={readOnly}
              disabled={!llmReady}
              onToggle={(name, next) => {
                mutateFind((f) => ({ ...f, tools: { ...f.tools, [name]: next } }));
              }}
            />

            {/* 7. 运行行为（2026-12-10）：与 AI 沉淀共用同一块公共组件 */}
            <BehaviorSection
              label="运行行为"
              hint={llmReady
                ? '开关即时生效；关闭「自动触发」后新建事件不再自动查找，「等待查找结果」只控制 MCP ki_event_create 是否等返回。'
                : 'LLM 未配置，AI 查找不可用：以下开关已置灰并按关闭呈现（原设置保留，配置模型后恢复）。'}
              readOnly={readOnly}
              rows={[
                {
                  name: 'AI 查找自动触发',
                  desc: '新建事件后自动查找并加入参考文档',
                  on: llmReady && findCfg.autoRun !== false,
                  ...(llmReady ? {} : { disabled: true, disabledHint: LLM_GATE_HINT }),
                  onToggle: () => mutateFind((f) => ({ ...f, autoRun: f.autoRun === false })),
                },
                {
                  name: '创建事件后等待查找结果',
                  desc: 'MCP ki_event_create 等待本轮自动查找终态再返回；关闭则立即返回 find.status=pending',
                  on: llmReady && findCfg.waitOnCreate !== false,
                  ...(llmReady ? {} : { disabled: true, disabledHint: LLM_GATE_HINT }),
                  onToggle: () => mutateFind((f) => ({ ...f, waitOnCreate: f.waitOnCreate === false })),
                },
              ]}
            />
          </>
        )}
      </div>

      {/* 底栏只作状态说明（2026-11-11 用户拍板）：**没有「取消 / 保存」按钮** ——
          改动即时落盘，关掉层就等于"改完了"。保存失败必须可见（fail-loud）+ 可重试。 */}
      <footer className="ki-chat-cfg__bar">
        {/* 生效范围**分开说**（2026-10-13）：提示词/skill 随会话快照冻结，只影响新建会话；
            工具开关是即时读取的，下一次提问即生效 —— 混成一句会让"改了 skill 没反应"看起来像坏了 */}
        <span className="ki-chat-cfg__scope">作用域：全局 · 改动即时生效；提示词与 skill 对之后新建的会话生效</span>
        <span className="ki-chat-cfg__spacer" />
        {saveError ? (
          <>
            <span className="ki-chat-cfg__err">保存失败：{saveError}</span>
            <button type="button" className="ki-chat-btn ki-chat-btn--ghost" onClick={retrySave}>重试</button>
          </>
        ) : (
          // 打开时还没存过任何东西：说「改动即时保存」而不是「已自动保存」（后者是谎报状态）
          <span className="ki-chat-cfg__status" data-busy={saving}>
            {saving ? '保存中…' : savedAt != null ? '已自动保存' : '改动即时保存'}
          </span>
        )}
      </footer>

      {fieldErrors.length > 0 && (
        <div className="ki-chat-cfg__toast" data-open="true" role="status">
          {fieldErrors.map((f) => `${f.field}：${f.message}`).join('；')}
        </div>
      )}

      {modalItem && modal && (
        <PromptConfigModal
          mode={modal.kind === 'new-skill' || modal.kind === 'new-analysis-skill' ? 'new' : 'edit'}
          readOnly={readOnly}
          // 能力级提示词与「基础提示词」同档：不是可调用的 skill，没有描述字段
          group={
            modal.kind === 'skill' || modal.kind === 'new-skill' || modal.kind === 'analysis-skill'
              || modal.kind === 'new-analysis-skill' || modal.kind === 'find-skill'
              ? 'skill'
              : 'prompt'
          }
          item={modalItem}
          maxChars={
            modal.kind === 'analysis'
              ? data!.limits.analysisPromptMaxChars ?? 4000
              : modal.kind === 'find'
                ? data!.limits.findPromptMaxChars ?? 4000
                : modal.kind === 'prompt' || modal.kind === 'sink'
                  ? data!.limits.promptMaxChars
                  : data!.limits.skillMaxChars
          }
          nameMaxChars={data!.limits.skillNameMaxChars}
          descMaxChars={data!.limits.skillDescMaxChars}
          descSuggestedChars={data!.limits.skillDescSuggestedChars}
          // 内置条目不改名；能力级提示词同理（名称由界面固定，避免两处文案漂移）
          canRename={(modal.kind === 'skill' || modal.kind === 'analysis-skill' || modal.kind === 'new-analysis-skill' || modal.kind === 'find-skill' ) && !modalItem.builtin}
          canReset={modal.kind !== 'new-skill' && modal.kind !== 'new-analysis-skill' && modalItem.builtin}
          canDelete={(modal.kind === 'skill' || modal.kind === 'analysis-skill' ) && !modalItem.builtin}
          checkName={(name) => {
            const list = modal.kind === 'analysis-skill' || modal.kind === 'new-analysis-skill'
              ? analysisCfg.skills
              : modal.kind === 'find-skill'
                ? findCfg.skills
                : draft?.skills ?? [];
            // ★ 名称必须英文（2026-11-11 用户拍板）：与后端 `SKILL_NAME_RE` **手工同源**
            //   （服务端仍是最终闸门；这里只为省一次 400 往返，改动需两侧同步）
            return !/^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(name)
              ? '名称须为英文：以字母开头，只能含字母、数字、下划线、连字符（不能有空格），例：knowledge-retrieval'
              : list.some((s) => s.id !== modalItem.id && s.name.toLowerCase() === name.toLowerCase())
                ? '已有同名 skill，请换一个名字'
                : null;
          }}
          onCancel={() => setModal(null)}
          onSubmit={({ name, content, description }) => {
            if (!modal.kind.includes('analysis')) {
              commit((d) => {
                if (modal.kind === 'prompt') return { ...d, prompt: { ...d.prompt, content } };
                if (modal.kind === 'sink') {
                  // 沉淀提示词独立于对话/分析/查找；缺域时不动（旧 daemon 场景面板也不可写）
                  if (!d.sink) return d;
                  return { ...d, sink: { ...d.sink, prompt: { content, at: new Date().toISOString() } } };
                }
                if (modal.kind === 'find') {
                  /*
                   * 2026-11-25 修复：此前写的是 `d.findPrompt`（deprecated 镜像字段），
                   * 而保存链路只认 `find.prompt` —— 编辑「检索定位提示词」实际不生效
                   * （保存时被磁盘旧值覆盖）。改为走 `mutateFind`，镜像由它统一同步。
                   */
                  return {
                    ...d,
                    find: { ...(d.find ?? EMPTY_FIND_CONFIG), prompt: { content, at: new Date().toISOString() } },
                    findPrompt: { content, at: new Date().toISOString() },
                  };
                }
                if (modal.kind === 'find-skill') {
                  // 查找 skill 独立于对话 / 分析：只改 `find.skills`，不碰其它域的 skill 列表
                  const next = {
                    ...(d.find ?? data?.defaults.find ?? EMPTY_FIND_CONFIG),
                  };
                  return {
                    ...d,
                    find: {
                      ...next,
                      skills: next.skills.map((sk) => (
                        sk.id === modalItem.id ? { ...sk, name, content, description } : sk
                      )),
                    },
                  };
                }
                if (modal.kind === 'new-skill') {
                  return {
                    ...d,
                    skills: [...d.skills, { id: modalItem.id, name, description, content, builtin: false, enabled: true, at: new Date().toISOString() }],
                  };
                }
                return { ...d, skills: d.skills.map((s) => (s.id === modalItem.id ? { ...s, name, content, description } : s)) };
              });
              setModal(null);
              return;
            }
            if (modal.kind === 'analysis') {
              mutateAnalysis((a) => ({ ...a, prompt: { content, at: new Date().toISOString() } }));
            } else if (modal.kind === 'new-analysis-skill') {
              mutateAnalysis((a) => ({
                ...a,
                skills: [...a.skills, { id: modalItem.id, name, description, content, builtin: false, enabled: true, at: new Date().toISOString() }],
              }));
            } else if (modal.kind === 'analysis-skill') {
              mutateAnalysis((a) => ({
                ...a,
                skills: a.skills.map((s) => (s.id === modal.id ? { ...s, name, content, description } : s)),
              }));
            }
            setModal(null);
          }}
          onReset={() => {
            if (modal.kind === 'prompt') {
              commit((d) => ({ ...d, prompt: { ...d.prompt, content: data!.defaults.prompt.content } }));
              setModal(null);
              return;
            }
            if (modal.kind === 'analysis') {
              const def = data!.defaults.analysis?.prompt ?? data!.defaults.analysisPrompt;
              mutateAnalysis((a) => ({ ...a, prompt: { content: def?.content ?? '', at: new Date().toISOString() } }));
              setModal(null);
              return;
            }
            if (modal.kind === 'analysis-skill') {
              const def = data!.defaults.analysis?.skills.find((s) => s.id === modal.id);
              mutateAnalysis((a) => ({
                ...a,
                skills: a.skills.map((s) => (
                  s.id === modal.id ? { ...s, content: def?.content ?? '', description: def?.description ?? '' } : s
                )),
              }));
              setModal(null);
              return;
            }
            if (modal.kind === 'find') {
              /*
               * 2026-11-25 修复：恢复默认同样只写 `findPrompt`，`find.prompt` 保持不变
               * → 用户点完仍显示「已修改」。改为写 `find.prompt`（服务端据「内容 === 代码默认」
               * 自动把 edited 归 false，徽标才会回到「默认」）。
               */
              const def = data!.defaults.find?.prompt ?? data!.defaults.findPrompt;
              mutateFind((f) => ({ ...f, prompt: { content: def?.content ?? '', at: new Date().toISOString() } }));
              setModal(null);
              return;
            }
            if (modal.kind === 'find-skill') {
              // 与对话 / 分析的 skill 同口径：正文与描述一起恢复（描述决定 AI 选不选它）
              const def = data!.defaults.find?.skills.find((s) => s.id === modal.id);
              mutateFind((f) => ({
                ...f,
                skills: f.skills.map((s) => (
                  s.id === modal.id ? { ...s, content: def?.content ?? '', description: def?.description ?? '' } : s
                )),
              }));
              setModal(null);
              return;
            }
            if (modal.kind === 'skill') {
              // ★ 恢复默认必须**一并恢复描述**：只回正文会让"描述已改"与"正文是默认"混在一起，
              //   用户看不出到底恢复没恢复（描述是 AI 选不选它的唯一依据）。
              const def = data!.defaults.skills.find((s) => s.id === modal.id);
              patchSkill(modal.id, { content: def?.content ?? '', description: def?.description ?? '' });
              setModal(null);
            }
          }}
          onDelete={() => {
            if (modal.kind !== 'skill' && modal.kind !== 'analysis-skill') return;
            const id = modal.id;
            const isAnalysis = modal.kind === 'analysis-skill';
            setConfirm({
              title: '删除 skill',
              text: '该 skill 将被移除，确认后立即生效、不可撤销。',
              onYes: () => (!isAnalysis
                ? commit((d) => ({ ...d, skills: d.skills.filter((s) => s.id !== id) }))
                : mutateAnalysis((a) => ({ ...a, skills: a.skills.filter((s) => s.id !== id) }))),
            });
            setModal(null);
          }}
        />
      )}

      {/* 危险开关 / 删除 skill 的二次确认：**行内浮层、无遮罩**（2026-11-11 用户拍板 A 方案）。
          不再有 `.ki-chat-cfg__mask` —— 遮罩是被层叠上下文困住、全屏阅读器下整块看不见的元凶。
          定位在 useLayoutEffect 里现算（贴着触发它的那一行），未量到前先藏起来避免闪一下。 */}
      {confirm && (
        <div
          ref={confirmRef}
          className="ki-chat-cfg__card ki-chat-cfg__confirm"
          role="dialog"
          aria-label={confirm.title}
          style={confirmRect ? ({
            left: `${confirmRect.left}px`,
            width: `${confirmRect.width}px`,
            ...(confirmRect.top !== undefined ? { top: `${confirmRect.top}px` } : { bottom: `${confirmRect.bottom ?? 0}px` }),
          } as CSSProperties) : { visibility: 'hidden' }}
        >
          <h4>{confirm.title}</h4>
          <p>{confirm.text}</p>
          <div className="ki-chat-cfg__card-acts">
            <button ref={confirmCancelRef} type="button" className="ki-chat-btn ki-chat-btn--ghost" onClick={closeConfirm}>取消</button>
            <button
              type="button"
              // 破坏性动作（删除 / 开启危险工具）用危险色；「去启用」这类指路动作是普通按钮
              className={`ki-chat-btn${confirm.yesDanger === false ? '' : ' ki-chat-btn--danger'}`}
              onClick={() => { confirm.onYes(); closeConfirm(); }}
            >
              {confirm.yesLabel ?? '确认'}
            </button>
          </div>
        </div>
      )}
    </section>
  );
}
