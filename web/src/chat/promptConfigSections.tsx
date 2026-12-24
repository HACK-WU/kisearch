/**
 * AI 配置的共享卡片（2026-12-08）—— 对话 / 分析 / 查找三种能力共用。
 *
 * 为什么单独成文件：设置页里三条能力显示的是**同一批卡片**
 * （基础提示词、Skill、思考级别、工具与权限）。此前它们在 `PromptConfigLayer` 里
 * 按能力各写一遍（4 类卡片 × 3 份拷贝 = 12 个卡片位），代价已经兑现：
 * 只读闸门与 fail-loud 提示在三份拷贝里各不相同（只读账号在对话页能点动两个开关、
 * 分析 / 查找页缺「服务端未升级」提示）。收成一个组件后这类漂移不可能再发生。
 *
 * ★ 本文件只放**呈现**：不持有状态、不读 hook、不发请求、不 import 任何 api /
 *   草稿层。所有差异（草稿域、落盘函数、依赖工具表、确认文案、readOnly）都由调用方
 *   以 props / 回调传入 —— 这样它才能被 SSR 渲染测试直接验（见
 *   `web/test/prompt-config-sections.test.mjs`）。
 */

import type { MouseEvent as ReactMouseEvent, ReactElement, ReactNode } from 'react';

import { LLM_GATE_HINT } from '@/lib/aiSettingsUrl';
import type { EffortOption, EffortView } from '@/lib/reasoningEffort';

/** 条目类型图标（与 demo 同一套，纯装饰） */
const ITEM_IC: Record<'prompt' | 'skill', ReactElement> = {
  prompt: (
    <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" aria-hidden="true">
      <path d="M3.5 2.5h6l3 3v8h-9z" /><path d="M9.5 2.5v3h3" />
    </svg>
  ),
  skill: (
    <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" aria-hidden="true">
      <path d="M8 2.2l1.6 3.4 3.7.5-2.7 2.6.7 3.7L8 10.6l-3.3 1.8.7-3.7L2.7 6.1l3.7-.5z" />
    </svg>
  ),
};

/**
 * 分组外壳：一个 `ki-chat-cfg__field` = 设置页里的一张卡片
 * （页面作用域的 `.ai-set__panel .ki-chat-cfg__field` 负责白底 / 边框 / 圆角）。
 */
export function SectionShell(props: {
  label: ReactNode;
  /** 标题右侧的角标（计数 / 状态 / 自定义） */
  badge?: ReactNode;
  /** 角标的修饰类（` ki-chat-cfg__badge--ok` 等） */
  badgeClass?: string;
  /** 标题下的一段说明；不需要就省略（不传即不渲染空 `<p>`） */
  hint?: ReactNode;
  children: ReactNode;
}): JSX.Element {
  const { label, badge, badgeClass, hint, children } = props;
  return (
    <div className="ki-chat-cfg__field">
      <span className="ki-chat-cfg__label">
        {label}
        {badge !== undefined && badge !== null && badge !== ''
          ? <em className={`ki-chat-cfg__badge${badgeClass ?? ''}`}>{badge}</em>
          : null}
      </span>
      {hint !== undefined && hint !== null && hint !== '' ? <p className="ki-chat-cfg__hint">{hint}</p> : null}
      {children}
    </div>
  );
}

/**
 * 条目卡片（提示词 / skill 共用）。
 *
 * 三态 meta（`默认 / 已修改 / 内置已更新`）由 `isDefault` + `stale` 决定，
 * 两个都必须**显式**传入 —— 漏传一个就等于那条路径静默（2026-11-19 的原始缺陷）。
 */
export function ItemCard(props: {
  group: 'prompt' | 'skill';
  name: string;
  /** skill 描述（恒注入目录里给 AI 看的"何时用"）；基础提示词没有 */
  description?: string;
  content: string;
  isDefault: boolean;
  /** 内置内容已更新（历史配置未跟随代码升级）：meta 显示「内置已更新」而不是「已修改」 */
  stale: boolean;
  /** 条目本身处于停用态（skill 专用；只影响 meta 的弱化显示） */
  disabled?: boolean;
  /** 依赖提示（如「需先启用 ki_edit_relation 工具」）：有则渲染在名称下一行 */
  note?: string;
  /** 提供即渲染启用开关（skill 专用：基础提示词是恒定规则，不可停用）；带 event 供浮层锚点定位 */
  onToggleEnabled?: (e: ReactMouseEvent<HTMLButtonElement>) => void;
  /** 只读账号：开关不可点（逻辑层兜底；`commit` 与后端 PUT 仍是最终闸门） */
  toggleDisabled?: boolean;
  /**
   * 仅覆盖开关拨杆的展示状态（不传 = `!disabled`）。用于 LLM 未配置门禁「按关呈现」——
   * 不改动 `disabled`（它代表用户停用，同时驱动卡片 data-disabled 弱化与 meta），避免污染草稿语义。
   */
  switchOn?: boolean;
  /** 仅覆盖开关的提示原因（门禁态显示「LLM 未配置…」，不再显示「已停用」误导文案） */
  switchTitle?: string;
  /** note 的点击动作（依赖未满足时直接跳到目标工具行 —— 只写一句话不给路，等于没写） */
  onNoteClick?: () => void;
  /**
   * 点卡片进入编辑。
   *
   * 只读账号**仍然可点**（要能读到当前正文，只读 ≠ 打不开）：保存由编辑弹窗自己拦。
   * 不传即不可点 —— 不给一个点了没反应的入口。
   */
  onClick?: () => void;
}) {
  const {
    group, name, description, content, isDefault, stale,
    disabled, note, onToggleEnabled, toggleDisabled, switchOn, switchTitle, onNoteClick, onClick,
  } = props;
  const switchChecked = switchOn !== undefined ? switchOn : !disabled;
  const mod = !isDefault;
  const desc = (description ?? '').trim();
  return (
    // ★ 开关在**卡片内部**（用户裁决：不要单独漏在外面）—— 卡片本身是 div，
    //   内部两枚按钮并列（点击区 + 开关）；按钮不能嵌按钮，故不再让卡片整体是一个 button。
    //
    // ★★ 2026-11-12 修正：依赖提示 `note` **必须留在 `__item-main` 里**，不能再拆成卡片第二行的
    //   独立按钮。原因是它一拆就得靠新样式类 `.ki-chat-cfg__item-row` 撑布局，而线上出现
    //   "新 DOM + 旧样式表"的混搭 ⇒ 该 div 被当成普通弹性项压到最小内容宽度，
    //   中文逐字竖排（真机截图：一条 1 字宽的竖线）。现在改成 span[role=button]：
    //   既不嵌套 button（HTML 合法），又不依赖任何新结构类，旧样式表下也照常横排。
    <div className="ki-chat-cfg__item" data-disabled={disabled}>
      <button type="button" className="ki-chat-cfg__item-hit" onClick={onClick}>
        <span className={`ki-chat-cfg__item-ic ki-chat-cfg__item-ic--${group}`}>{ITEM_IC[group]}</span>
        <span className="ki-chat-cfg__item-main">
          <span className="ki-chat-cfg__item-name">{name}</span>
          {/* skill 的第二行显示**描述**（AI 的选择依据）而不是正文摘要：正文不进上下文，摘要无意义 */}
          <span className="ki-chat-cfg__item-prev">
            {group === 'skill'
              ? (desc || '未填写描述 —— AI 只能凭名称判断要不要加载它')
              : (content.slice(0, 42) || '（空）')}
          </span>
          {/* 前置依赖没满足时点明原因并**给出去处**：点一下直接滚到那行工具并高亮。
              用 span 而不是 button：它嵌在卡片点击区里，嵌套 button 是非法 HTML。
              ★ 箭头用字符 `→` 而不是 <svg>：SVG 没有 CSS 规则时默认 300×150，
              会把这个 span 挤成一条 1 字宽的竖线（2026-11-12 真机事故的直接原因之一）。 */}
          {note ? (
            <span
              className="ki-chat-cfg__item-note"
              role="button"
              tabIndex={0}
              // 卡片里放不下的完整说明（在哪个分组）放 title，不占布局
              title={`${note}（工具与权限 → 写入），点击前往`}
              onClick={(e) => { e.stopPropagation(); onNoteClick?.(); }}
              onKeyDown={(e) => {
                if (e.key !== 'Enter' && e.key !== ' ') return;
                e.preventDefault();
                e.stopPropagation();
                onNoteClick?.();
              }}
            >
              <span className="ki-chat-cfg__item-note-txt">{note}</span>
              <span className="ki-chat-cfg__item-note-arw" aria-hidden="true">→</span>
            </span>
          ) : null}
        </span>
        <span
          className={`ki-chat-cfg__item-meta${stale ? ' ki-chat-cfg__item-meta--stale' : mod ? ' ki-chat-cfg__item-meta--mod' : ''}`}
          title={stale ? '代码里的内置内容已更新，点开卡片可「恢复默认」跟上' : undefined}
        >
          {content.length} 字 · {stale ? '内置已更新' : mod ? '已修改' : '默认'}
        </span>
        <svg className="ki-chat-cfg__chev" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden="true">
          <path d="M6.5 4 10.5 8 6.5 12" />
        </svg>
      </button>
      {onToggleEnabled ? (
        <button
          type="button"
          role="switch"
          aria-checked={switchChecked}
          aria-label={switchTitle ? `${name}：${switchTitle}` : `${disabled ? '启用' : '停用'} skill ${name}`}
          disabled={toggleDisabled}
          title={switchTitle ?? (disabled ? '已停用：AI 的可用清单里没有它，也调不到' : '可被 AI 调用（清单里只有名称与描述，正文按需加载）')}
          // ★ 复用工具开关的既有类（`__sw`）：同一层里两个开关必须是同一种外观语言
          //   （auto-review 一致性问题，原先新造 `__switch` 会有两套样式）
          className="ki-chat-cfg__sw"
          onClick={onToggleEnabled}
        />
      ) : null}
    </div>
  );
}

/**
 * 能力级提示词卡（对话的「基础提示词」、分析的「代码定位提示词」、查找的「检索定位提示词」）。
 *
 * 三条能力各有一份正文、各自注入时机，所以 `name` / `hint` / `content` 都是入参；
 * 卡片本身（图标、meta 三态、点击进编辑）完全一致。
 */
export function PromptSection(props: {
  /** 卡片名（同时是编辑弹窗的标题来源） */
  name: string;
  content: string;
  isDefault: boolean;
  stale: boolean;
  hint: ReactNode;
  onEdit: () => void;
  /**
   * 区块标题 / 角标（可选）。
   * 对话的「基础提示词 · 恒定生效」是默认值；能力级提示词（如沉淀）有自己的语义，
   * 沿用默认会写成「基础提示词」而与卡片名冲突。
   */
  label?: string;
  badge?: string;
}): JSX.Element {
  const { name, content, isDefault, stale, hint, onEdit, label, badge } = props;
  return (
    <SectionShell label={label ?? '基础提示词'} badge={badge ?? '恒定生效'} hint={hint}>
      <div className="ki-chat-cfg__list">
        <ItemCard
          group="prompt"
          name={name}
          content={content}
          isDefault={isDefault}
          stale={stale}
          onClick={onEdit}
        />
      </div>
    </SectionShell>
  );
}

/** 一条 skill 在界面上的全部已判定结果（判定在调用方做，本组件不碰草稿） */
export interface SkillEntryView {
  id: string;
  name: string;
  description?: string;
  content: string;
  enabled: boolean;
  isDefault: boolean;
  /** **必填**：漏传一个入口就等于那条路径静默（见 ItemCard 的三态 meta） */
  stale: boolean;
  /**
   * 依赖工具没开时的短提示 + 指路目标。
   *
   * ★ 用**判别联合**而不是两个可选字段：写成 `note?: string; noteTool?: string` 时，
   *   只给 note 不给 noteTool 也能通过编译，结果是「提示看得见、点了没反应」——
   *   又回到 2026-11-12 被吐槽的「只写一句话不给路」。绑成一个字段就不可能出现半套。
   */
  note?: { text: string; tool: string };
}

/**
 * Skill 卡（三条能力各有一份独立清单，卡片完全一致）。
 *
 * 依赖工具表与守卫逻辑由调用方持有（`onToggle` 里做「去启用」指路 / 联动停用），
 * 这里只负责渲染与把点击锚点透出去。
 */
export function SkillSection(props: {
  skills: ReadonlyArray<SkillEntryView>;
  /** 标题角标，如 `2 / 20 可调用` */
  badge: ReactNode;
  hint: ReactNode;
  /** 还能不能新增（已达上限时为 false；只读另由 `readOnly` 拦） */
  canAdd: boolean;
  readOnly: boolean;
  /** 整块开关门禁禁用（如 LLM 未配置）：启停开关按关显示且不可点，不影响卡片编辑与原设置值 */
  disabled?: boolean;
  /** 门禁态开关提示原因 */
  disabledHint?: string;
  onToggle: (id: string, anchor: HTMLElement) => void;
  onEdit: (id: string) => void;
  onNoteClick: (tool: string) => void;
  /**
   * 新增入口；**不传即不渲染**「＋ 新增 skill」——
   * AI 查找的 skill 是服务端内置（不开放自建），传一个空函数会给出点了没反应的入口。
   */
  onAdd?: () => void;
}): JSX.Element {
  const { skills, badge, hint, canAdd, readOnly, disabled: sectionDisabled, disabledHint, onToggle, onEdit, onNoteClick, onAdd } = props;
  const gateTitle = disabledHint ?? `${LLM_GATE_HINT}（原启用设置已保留，配置模型后恢复）`;
  return (
    <SectionShell label="Skill" badge={badge} hint={hint}>
      <div className="ki-chat-cfg__list">
        {skills.map((s) => (
          <ItemCard
            key={s.id}
            group="skill"
            name={s.name}
            description={s.description}
            content={s.content}
            isDefault={s.isDefault}
            stale={s.stale}
            disabled={!s.enabled}
            {...(s.note !== undefined ? { note: s.note.text } : {})}
            {...(s.note !== undefined ? { onNoteClick: () => onNoteClick(s.note!.tool) } : {})}
            toggleDisabled={readOnly || sectionDisabled === true}
            {...(sectionDisabled ? { switchOn: false, switchTitle: gateTitle } : {})}
            onToggleEnabled={(e) => onToggle(s.id, e.currentTarget)}
            onClick={() => onEdit(s.id)}
          />
        ))}
      </div>
      {onAdd ? (
        <button
          type="button"
          className="ki-chat-cfg__add"
          // ★ 只读账号必须禁用（2026-12-08 修复：对话页此前只判上限，只读下仍可点）
          disabled={readOnly || !canAdd}
          onClick={onAdd}
        >
          ＋ 新增 skill
        </button>
      ) : null}
    </SectionShell>
  );
}

/** 一行开关（工具行 / 行为开关共用；只读或单行禁用一律 disabled，不靠 CSS 拦截点击） */
export function SwitchRow(props: {
  name: string;
  desc?: string;
  on: boolean;
  danger?: boolean;
  readOnly: boolean;
  /**
   * 单行禁用（与 `readOnly` 正交，2026-12-24）：如「AI 不可用」时只灰掉运行行为两行，
   * 不影响同能力下的提示词 / 工具开关；只控制这一行按钮的 disabled，不渲染额外反馈。
   */
  disabled?: boolean;
  /** 单行禁用原因（hover title 提示，如「LLM 未配置，AI 功能无法使用」） */
  disabledHint?: string;
  /** `anchor` 供危险确认浮层定位 */
  onToggle: (anchor: HTMLElement) => void;
  /** data-tool 锚点（skill 依赖跳转用）；不传则不写 */
  anchorName?: string;
}): JSX.Element {
  const { name, desc, on, danger, readOnly, disabled, disabledHint, onToggle, anchorName } = props;
  const locked = readOnly || disabled === true;
  return (
    <div className="ki-chat-cfg__tool" {...(anchorName ? { 'data-tool': anchorName } : {})}>
      <span className="ki-chat-cfg__tool-main">
        <span className="ki-chat-cfg__tool-name" title={name}>{name}</span>
        {desc ? <span className="ki-chat-cfg__tool-desc">{desc}</span> : null}
      </span>
      <span className="ki-chat-cfg__tool-sp" />
      <button
        type="button"
        role="switch"
        aria-checked={on}
        aria-label={name}
        disabled={locked}
        {...(disabled && disabledHint ? { title: disabledHint } : {})}
        className={`ki-chat-cfg__sw${danger ? ' ki-chat-cfg__sw--danger' : ''}`}
        onClick={(e) => onToggle(e.currentTarget)}
      />
    </div>
  );
}

/** 一条运行行为开关（AI 沉淀 / AI 查找共用） */
export interface BehaviorRow {
  name: string;
  desc?: string;
  on: boolean;
  danger?: boolean;
  /** 单行禁用（如 AI 不可用时置灰，值按关闭呈现） */
  disabled?: boolean;
  /** 单行禁用原因（hover title 提示，透传给 SwitchRow） */
  disabledHint?: string;
  anchorName?: string;
  onToggle: (anchor: HTMLElement) => void;
}

/**
 * 运行行为卡（2026-12-10）：AI 沉淀与 AI 查找共用同一套「标题 + 说明 + 多行开关」。
 * 只做组合，开关本身仍是 `SwitchRow`（样式与只读闸门只有一份）。
 */
export function BehaviorSection(props: {
  label: string;
  hint?: ReactNode;
  rows: ReadonlyArray<BehaviorRow>;
  readOnly: boolean;
}): JSX.Element {
  const { label, hint, rows, readOnly } = props;
  return (
    <SectionShell label={label} hint={hint}>
      {rows.map((r) => (
        <SwitchRow
          key={r.name}
          name={r.name}
          {...(r.desc ? { desc: r.desc } : {})}
          on={r.on}
          {...(r.danger !== undefined ? { danger: r.danger } : {})}
          {...(r.disabled !== undefined ? { disabled: r.disabled } : {})}
          {...(r.disabledHint !== undefined ? { disabledHint: r.disabledHint } : {})}
          readOnly={readOnly}
          onToggle={r.onToggle}
          {...(r.anchorName ? { anchorName: r.anchorName } : {})}
        />
      ))}
    </SectionShell>
  );
}

/** 一行工具开关的已判定状态 */
export interface ToolRowView {
  name: string;
  on: boolean;
  desc?: string;
}

/** 一个工具分组（顺序与 `danger` 都由服务端下发） */
export interface ToolGroupView {
  key: string;
  label: string;
  /** 危险组：独立配色、默认关、开启需二次确认 */
  danger: boolean;
  rows: ToolRowView[];
  /**
   * 整套开关（2026-12-11 · 事件 #143）：组内工具互为导航，拆开会出现半开状态。
   * `true` 时组标题只暴露一个开关，组内行收起为只读说明（不再逐行可关）。
   * 缺省 = 逐行开关（旧版 daemon 不下发该字段时按现状渲染）。
   */
  atomic?: boolean;
}

/**
 * 组开关（2026-12-11 · 事件 #143；对话 / 分析 / 沉淀三处共用）。
 *
 * **只负责呈现**：`state` 由调用方按自己能力的缺键口径算好
 * （对话 `off`、分析 `group`、沉淀 `!== false` 三套口径语义不同，不得在这里统一）。
 * `off` / `partial` 点击 = 写「全开」（partial 不提供"只关掉一部分"的入口）；
 * `on` 点击 = 写「全关」。**任何路径都不产出半开** —— 半开正是本次要消灭的状态。
 *
 * 无障碍：`role="switch"` 的 `aria-checked` 只接受二值（switch 不支持 mixed），
 * 因此「部分开启」用 `aria-label` 明说 n/total，避免读屏用户听到误导性的「关闭」。
 */
export function GroupSwitch(props: {
  label: string;
  state: 'on' | 'off' | 'partial';
  onCount: number;
  total: number;
  readOnly: boolean;
  /** 外部条件禁用（如 LLM 未配置）：按钮置灰不可点，state 由调用方传按关后的值 */
  disabled?: boolean;
  /** 禁用原因（拼进 aria-label 说明） */
  disabledHint?: string;
  /** `anchor` 供确认浮层定位（与 `SwitchRow` 同约定） */
  onChange: (anchor: HTMLElement) => void;
}): JSX.Element {
  const { label, state, onCount, total, readOnly, disabled, disabledHint, onChange } = props;
  const baseLabel = state === 'partial'
    ? `${label}，已开启 ${onCount}/${total}，点击开启全部`
    : (state === 'on' ? `${label}，已开启 ${onCount}/${total}` : `${label}，已关闭`);
  const ariaLabel = disabled ? `${label}，${disabledHint ?? LLM_GATE_HINT}` : baseLabel;
  return (
    <button
      type="button"
      role="switch"
      aria-checked={state === 'on'}
      aria-label={ariaLabel}
      data-partial={state === 'partial' ? 'true' : 'false'}
      disabled={readOnly || disabled === true}
      {...(disabled ? { title: disabledHint ?? LLM_GATE_HINT } : {})}
      className="ki-chat-cfg__sw ki-chat-cfg__group-sw"
      onClick={(e) => onChange(e.currentTarget)}
    />
  );
}

/**
 * 工具与权限卡（三条能力共用）。
 *
 * 开启 / 关闭的**后果**（危险确认、依赖联动）由调用方的 `onToggle` 决定 ——
 * 对话在对话里执行、分析在后台无人值守执行，文案与拦截强度本就不同。
 * 组开关（`atomic` 组）同理：`onToggleGroup` 的写入与联动由调用方负责，本组件只呈现三态。
 */
export function ToolsSection(props: {
  groups: ReadonlyArray<ToolGroupView>;
  /** 标题角标（查找页用它显示「N / M 已开」） */
  badge?: ReactNode;
  hint: ReactNode;
  readOnly: boolean;
  /** 整块工具开关门禁禁用（如 LLM 未配置）：组开关与行开关统一按关显示并置灰，不写草稿 */
  disabled?: boolean;
  /** 门禁态提示原因 */
  disabledHint?: string;
  onToggle: (name: string, next: boolean, group: ToolGroupView, anchor: HTMLElement) => void;
  /**
   * 组开关（`atomic` 组专用，2026-12-11 · 事件 #143）：`next` = 目标整组状态。
   *
   * 不传 → 即使组标了 `atomic` 也按逐行渲染（旧调用方 / 只读场景零变化）。
   * 三个能力的缺键语义不同，所以「组当前是开/关/部分」由调用方算好，本组件不判。
   */
  onToggleGroup?: (group: ToolGroupView, next: boolean, anchor: HTMLElement) => void;
  /** 分组标题后插入的只读清单（对话页的源码目录块） */
  afterGroupHeader?: (groupKey: string) => ReactNode;
}): JSX.Element {
  const { groups, badge, hint, readOnly, disabled: sectionDisabled, disabledHint, onToggle, onToggleGroup, afterGroupHeader } = props;
  const gateHint = disabledHint ?? LLM_GATE_HINT;
  return (
    <SectionShell label="工具与权限" badge={badge} hint={hint}>
      {groups.map((g) => {
        const total = g.rows.length;
        // 门禁态按关呈现（仅显示层，不触碰 rows[i].on 的磁盘原值）
        const onCount = sectionDisabled ? 0 : g.rows.filter((r) => r.on).length;
        // 组开关只对 `atomic` 组生效，且必须由调用方给出写入通道；任一缺失即保持逐行（零回归）。
        // `danger` 组即使被误标 atomic 也退回逐行：组开关只有一个 onChange，无法像 `SwitchRow`
        // 那样按行弹「后台无人值守写库」的危险确认，开组会静默绕过该确认。
        const groupHandler = g.atomic === true && g.danger !== true && total > 0 ? onToggleGroup : undefined;
        const state: 'on' | 'off' | 'partial' = onCount === 0 ? 'off' : (onCount === total ? 'on' : 'partial');
        return (
          <div key={g.key}>
            <p
              className={`ki-chat-cfg__group${g.danger ? ' ki-chat-cfg__group--danger' : ''}`}
              // 组内行收起时，skill「去启用」靠这个别名定位到组标题（见 revealTool）
              {...(groupHandler !== undefined ? { 'data-tool-alias': g.rows.map((r) => r.name).join(' ') } : {})}
            >
              <span className="ki-chat-cfg__group-dot" aria-hidden="true" />
              {g.label}
              <span className="ki-chat-cfg__group-n">
                {sectionDisabled
                  ? '已关闭（LLM 未配置）'
                  : (groupHandler !== undefined
                    ? (state === 'on'
                      ? `${total} / ${total} 已开`
                      : (state === 'partial' ? `部分开启 ${onCount}/${total}` : '已关闭'))
                    : `${total} 个${g.danger ? ' · 危险 · 默认关' : ' · 默认开'}`)}
              </span>
              {groupHandler !== undefined ? (
                <GroupSwitch
                  label={g.label}
                  state={state}
                  onCount={onCount}
                  total={total}
                  readOnly={readOnly}
                  disabled={sectionDisabled === true}
                  disabledHint={gateHint}
                  onChange={(anchor) => groupHandler(g, state !== 'on', anchor)}
                />
              ) : null}
            </p>
            {afterGroupHeader ? afterGroupHeader(g.key) : null}
            {groupHandler !== undefined ? (
              // 组内工具收起为只读说明：可展开看名字与用途，但**不承载开关**（REQ-01）
              <details className="ki-chat-cfg__group-more">
                <summary>查看具体工具（{g.rows.map((r) => r.name).join(' / ')}）</summary>
                {g.rows.map((r) => (
                  <p key={r.name} className="ki-chat-cfg__group-more-row">
                    <span className="ki-chat-cfg__group-more-name">{r.name}</span>
                    {r.desc ? <span className="ki-chat-cfg__tool-desc">{r.desc}</span> : null}
                  </p>
                ))}
              </details>
            ) : g.rows.map((r) => (
              // data-tool：依赖它的 skill 点「去启用」时，靠它 scrollIntoView + 高亮（见 revealTool）
              <SwitchRow
                key={r.name}
                name={r.name}
                {...(r.desc ? { desc: r.desc } : {})}
                on={sectionDisabled ? false : r.on}
                disabled={sectionDisabled === true}
                disabledHint={sectionDisabled ? gateHint : undefined}
                danger={g.danger}
                readOnly={readOnly}
                anchorName={r.name}
                onToggle={(anchor) => onToggle(r.name, !r.on, g, anchor)}
              />
            ))}
          </div>
        );
      })}
    </SectionShell>
  );
}

/**
 * 思考级别卡（三条能力共用）。
 *
 * 档位清单一律来自 `config.yaml`（`view` 由 `resolveEffortView` 派生，本组件不重算）。
 * `supported=false` 只表示**服务端没下发该域的 overridden 字段**（旧版 daemon）——
 * 此时必须 fail-loud：否则用户"选了档位、保存成功但值没变"。
 */
export function EffortSection(props: {
  /** 无障碍名（`AI 对话思考级别` / `AI 分析思考级别` / `AI 查找思考级别`） */
  ariaLabel: string;
  hint: ReactNode;
  view: EffortView;
  options: ReadonlyArray<EffortOption>;
  /** 是否用了用户覆盖值（决定「恢复默认」可用性） */
  overridden: boolean;
  readOnly: boolean;
  /** 服务端是否下发了本域的 `overridden` 字段；`false` = 旧版 daemon，需提示重启 */
  supported: boolean;
  onChange: (value: string) => void;
  onReset: () => void;
}): JSX.Element {
  const { ariaLabel, hint, view, options, overridden, readOnly, supported, onChange, onReset } = props;
  const current = options.find((o) => o.value === view.selectValue);
  return (
    <SectionShell label="思考级别" badge={view.badge} hint={hint}>
      <div className="ki-chat-cfg__ctxrow">
        <select
          className="ki-chat-cfg__select"
          aria-label={ariaLabel}
          // 收起态受列宽限制会省略（ellipsis）—— hover 显示完整名
          title={current?.label ?? ''}
          disabled={readOnly || !view.editable}
          value={view.selectValue}
          onChange={(e) => onChange(e.target.value)}
        >
          {options.map((o) => (
            <option key={o.value} value={o.value}>{o.label}</option>
          ))}
        </select>
        <span className="ki-chat-cfg__ctxsp" />
        <button
          type="button"
          className="ki-chat-btn ki-chat-btn--ghost"
          disabled={readOnly || !overridden}
          onClick={onReset}
        >
          恢复默认
        </button>
      </div>
      {view.warn !== null && <p className="ki-chat-cfg__warn">{view.warn}</p>}
      {!supported && (
        <p className="ki-chat-cfg__warn">
          服务端未返回思考级别的配置信息：通常是后端尚未重启，本项的保存可能不会生效。
        </p>
      )}
    </SectionShell>
  );
}

/**
 * 工具开关「缺键」时的默认值语义（两条口径并存，**不能统一**）：
 *  · `off`   —— 缺键即关（AI 对话：历史上以 `tools[n] === true` 判定）
 *  · `group` —— 缺键按所属组默认（AI 分析：只读组默认开、危险组默认关）
 *
 * 抽成纯函数是为了能被直接断言 —— 这条差异此前只写在注释里，
 * 一旦有人"顺手统一"，旧配置会整片渲染成全开或全关。
 */
export type ToolDefaultMode = 'off' | 'group';

export function resolveToolOn(
  tools: Readonly<Record<string, boolean>>,
  name: string,
  group: { danger?: boolean },
  mode: ToolDefaultMode,
): boolean {
  const explicit = tools[name];
  if (explicit === true) return true;
  if (explicit === false) return false;
  return mode === 'group' ? group.danger !== true : false;
}

/**
 * AI 分析侧「某工具当前是否启用」—— **渲染与 skill 依赖判断共用这一个**。
 *
 * 为什么要单独抽：skill↔工具依赖检查先前自己写了一份 `analysisCfg.tools[need] !== true`，
 * 与渲染侧的「缺键按组默认」不一致 ⇒ 缺键的只读工具被误判成关闭、误报「需先启用 fs_read」。
 * 现在两处都走这里，不可能再各说一套。
 */
export function analysisToolOn(
  tools: Readonly<Record<string, boolean>>,
  groups: ReadonlyArray<{ names: string[]; danger?: boolean }>,
  name: string,
): boolean {
  const group = groups.find((g) => g.names.includes(name)) ?? {};
  return resolveToolOn(tools, name, group, 'group');
}

/**
 * 工具分组（服务端契约形状）→ 卡片视图（`ToolGroupView`）。
 *
 * 放在这里而不是留在层里：它产出的就是本模块的 `ToolGroupView`，同一处定义才不会有第二套
 * 形状；而且纯函数能被直接断言（层里那些 memo 只负责喂数据）。
 *
 * `mode` 的两套口径**语义相反且不得统一**（见 `resolveToolOn` 注释）：
 * 对话 `'off'`（缺键=关）、分析 `'group'`（缺键按 danger 判定）。
 */
export function toToolGroupViews(
  list: ReadonlyArray<{
    key: string;
    label: string;
    names: string[];
    descs?: Record<string, string>;
    danger?: boolean;
    /** 整套开关（事件 #143）：服务端下发，前端只透传，不在这里判缺键 */
    atomic?: boolean;
  }>,
  tools: Readonly<Record<string, boolean>>,
  mode: ToolDefaultMode,
): ToolGroupView[] {
  return list.map((g) => ({
    key: g.key,
    label: g.label,
    danger: g.danger === true,
    ...(g.atomic === true ? { atomic: true } : {}),
    rows: g.names.map((n) => ({
      name: n,
      on: resolveToolOn(tools, n, g, mode),
      ...(g.descs?.[n] ? { desc: g.descs[n] } : {}),
    })),
  }));
}

/**
 * 危险工具开启前的确认文案（**单一出处**）。
 *
 * 两条能力的后果不同，所以文案必须分开 —— 但"有没有二次确认"这件事不能各写一份：
 * 对话是当场授权、分析是后台无人值守，漏掉后者的警示就等于 AI 静默写库。
 */
export function dangerToolConfirm(toolName: string, domain: 'chat' | 'analysis'): { title: string; text: string } {
  if (domain === 'analysis') {
    return {
      title: '开启危险工具',
      text: `${toolName} 会写入「事件所在知识库」（全局生效，对所有库的所有分析）。`
        + '分析在后台运行，AI 执行时不会有逐次确认，写入后也不提供回滚。',
    };
  }
  return {
    title: '开启危险工具',
    text: `${toolName} 会改动当前 scope 的知识库内容。开启后 AI 可在对话中直接执行该操作，请谨慎。`,
  };
}

/** 关闭被 skill 依赖的工具时的拦截文案（两条能力共用；差在"会不会一并停用"的解释略写） */
export function disableToolConfirm(toolName: string, dependents: ReadonlyArray<{ name: string }>): {
  title: string;
  text: string;
} {
  return {
    title: `关闭 ${toolName} 将同时停用 skill`,
    text: `${dependents.map((s) => s.name).join('、')} 依赖该工具；关闭后它会一并停用`
      + '（否则 AI 会看到一个调不到工具的 skill）。',
  };
}
