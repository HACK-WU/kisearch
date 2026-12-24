/**
 * SinkConfigPanel —— 「AI 设置 → AI 沉淀」配置卡（REQ-20261208-001 · S-05）
 *
 * ═══ 复用口径（2026-12-08 返工）═══
 * 与同页「对话 / 分析 / 查找」保持同一套卡片语言，不再手写裸控件：
 *   · 提示词 → `PromptSection`（点卡片进入现有编辑弹窗，与其它能力级提示词一致）；
 *   · 工具分组 → `ToolsSection`（「源码只读」是原子组、只给一个组开关；其余组逐行，
 *     与「工具与权限」同一套行/开关/只读禁用）；
 *   · 两个行为开关 → `SectionShell` + `SwitchRow`（从 ToolsSection 抽出的同一行实现）。
 * 分组语义仍由服务端 `SINK_TOOL_GROUPS` 单一定义，这里只把 `label/description` 映射成行。
 */
import {
  SINK_TOOL_DESCRIPTIONS,
  SINK_TOOL_GROUPS,
  SINK_TOOL_GROUP_KEYS,
  type SinkConfig,
} from '@/api/chatContract';
import { BehaviorSection, PromptSection, ToolsSection, type ToolGroupView } from '@/chat/promptConfigSections';
import { LLM_GATE_HINT } from '@/lib/aiSettingsUrl';
export interface SinkConfigPanelProps {
  /** 旧版 daemon 不下发 `sink` 域 → 传 undefined，面板只给说明，不渲染可写控件 */
  config?: SinkConfig;
  /** 内置提示词正文（来自 `defaults.sink.prompt.content`），用于「默认 / 已修改」判定 */
  defaultPromptContent?: string;
  readOnly: boolean;
  /**
   * LLM 是否已配置（REQ-20261224-002）：缺省 true 兼容旧调用/测试。
   * false 时「事件关闭后自动沉淀」与工具开关按关置灰（不改磁盘值），「删除需人工确认」保持不动。
   */
  llmReady?: boolean;
  /** 第二个参数为 true 表示文本输入（防抖落盘）；这里只用于开关（即时落盘） */
  onPatch: (mutate: (current: SinkConfig) => SinkConfig) => void;
  /** 打开提示词编辑弹窗（由 PromptConfigLayer 提供，与其它能力共用同一个 Modal） */
  onEditPrompt: () => void;
}

export function SinkConfigPanel({
  config,
  defaultPromptContent = '',
  readOnly,
  llmReady = true,
  onPatch,
  onEditPrompt,
}: SinkConfigPanelProps): JSX.Element {
  if (!config) {
    return (
      <section className="ki-chat-cfg__sec" aria-label="AI 沉淀配置">
        <p className="ki-sink-card__hint">当前服务端版本未下发「AI 沉淀」配置；升级后此处可调整。</p>
      </section>
    );
  }

  /*
   * 与「AI 分析 / AI 查找」同构：组标题说明能力边界，行是具体工具名 + 一行说明 + 开关。
   * （2026-12-08 返工：此前把「组」当行，界面上看到的是「源码只读」，而不是 fs_read。）
   * 2026-12-11（事件 #143）：「源码只读」四个 fs_* 收成一个组开关 —— 它们是一套能力，
   * 半开会让 AI 缺腿；其余组仍逐行（可独立取舍）。组开关的呈现与写入在 `ToolsSection`。
   */
  const toolGroups: ToolGroupView[] = SINK_TOOL_GROUP_KEYS.map((key) => ({
    key,
    label: SINK_TOOL_GROUPS[key].label,
    danger: false,
    ...(SINK_TOOL_GROUPS[key].atomic === true ? { atomic: true } : {}),
    rows: SINK_TOOL_GROUPS[key].tools.map((name) => ({
      name,
      desc: SINK_TOOL_DESCRIPTIONS[name],
      on: config.tools[name] !== false,
    })),
  }));
  const allNames = SINK_TOOL_GROUP_KEYS.flatMap((key) => SINK_TOOL_GROUPS[key].tools);
  const onCount = allNames.filter((name) => config.tools[name] !== false).length;

  return (
    <>
      <PromptSection
        name="沉淀提示词"
        content={config.prompt.content}
        isDefault={defaultPromptContent !== '' && config.prompt.content === defaultPromptContent}
        stale={false}
        hint={
          <>
            事件收口后注入。输出协议（decision / wiki / changes 的 JSON）由服务端追加，
            <b>改提示词不会改坏协议</b>；点卡片可查看与编辑。
          </>
        }
        onEdit={onEditPrompt}
        label="沉淀提示词"
        badge="事件收口后注入"
      />

      <ToolsSection
        groups={toolGroups}
        badge={llmReady ? `${onCount} / ${allNames.length} 已开` : 'LLM 未配置'}
        hint="全部为沉淀可用的工具；关闭后该工具不会出现在本次沉淀的可用工具里。"
        readOnly={readOnly}
        disabled={!llmReady}
        onToggle={(name, next) => {
          onPatch((cur) => ({ ...cur, tools: { ...cur.tools, [name]: next } }));
        }}
        onToggleGroup={(g, next) => {
          // 事件 #143：组开关一次写四键。沉淀侧缺键语义是「开」（`!== false`），
          // 所以行状态由本面板的 `on` 计算，`ToolsSection` 不参与判定。
          const names = g.rows.map((r) => r.name);
          onPatch((cur) => {
            const tools = { ...cur.tools };
            for (const n of names) tools[n] = next;
            return { ...cur, tools };
          });
        }}
      />

      <BehaviorSection
        label="运行行为"
        hint={llmReady
          ? '两个开关即时生效；删除仍受 provenance 护栏约束。'
          : `${LLM_GATE_HINT}：「事件关闭后自动沉淀」已按关闭置灰（原设置保留，配置模型后恢复）；「删除需人工确认」不受影响。`}
        readOnly={readOnly}
        rows={[
          {
            name: '事件关闭后自动沉淀',
            desc: '关闭后只能在事件详情里手动触发',
            on: llmReady && config.autoRun !== false,
            disabled: !llmReady,
            ...(llmReady ? {} : { disabledHint: LLM_GATE_HINT }),
            onToggle: () => onPatch((cur) => ({ ...cur, autoRun: cur.autoRun === false })),
          },
          {
            name: '删除需人工确认',
            desc: '关闭也只对「本次读过正文 + 非手写 + 未超 20 篇」的候选直接生效，其余仍转人工',
            on: config.confirmDelete !== false,
            onToggle: () => onPatch((cur) => ({ ...cur, confirmDelete: cur.confirmDelete === false })),
          },
        ]}
      />
    </>
  );
}
