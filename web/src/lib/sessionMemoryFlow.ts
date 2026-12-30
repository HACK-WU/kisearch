/**
 * sessionMemoryFlow.ts —— 会话记忆「处理流程预览」的静态演示数据与纯函数
 *
 * 视觉与交互真源：《Codex 会话记忆流程预览与尽早投递界面设计》（REQ-20261230-001）
 * 与 demo/memory-routes/index.html（已确认原型）。
 *
 * 数据接入点：全部为演示用静态数据（mock），不来自任何接口、不发请求。
 * 档位标题一律取自 `sessionConsent.ts` 的 `CONSENT_MODES`；「当前」标签由调用方传入的
 * 已保存档位（`state.savedMode`）决定——预览态只在面板内生效，不写配置、不弹切换确认、不清空记录。
 */
import { CONSENT_MODES, MODE_ORDER, type ConsentMode } from './sessionConsent';

export interface FlowStep {
  icon: string;
  label: string;
  detail: string;
}

export type FlowTone = 'green' | 'blue' | 'purple';

export interface FlowRoute {
  tone: FlowTone;
  icon: string;
  name: string;
  cadence: string;
  end: string;
  outcome: string;
  steps: readonly FlowStep[];
}

export interface FlowScenario {
  action: string;
  input: string;
  before: string;
}

export interface FlowStory {
  process: readonly [string, string];
  result: readonly [string, string];
}

export interface FlowCompareRow {
  name: string;
  values: readonly [string, string, string, string];
}

/** 预览界面固定文案（与已确认原型一致） */
export const FLOW_PREVIEW = {
  title: '会话记忆处理流程',
  subtitle: '预览不同模式下，记忆何时进入 AI 的上下文。',
  compareAction: '对比四种模式',
  readonlyNote: '仅预览，不更改当前库设置',
  modeHeading: '选择预览模式',
  sampleTitle: '换个操作，看看记忆去哪了',
  sampleHint: 'Codex 主会话 · 模拟示例，不调用真实模型',
  storyLabels: ['触发动作', '系统处理', '记忆去向'] as const,
  compareTitle: '四种模式对比',
  compareLead: '点击模式名称查看对应流程。这里只切换预览，当前库的设置保持不变。',
  compareNote: '仅比较会话记忆增量能力。实际保存档位变更会清空该库会话记录，保留已生成的自动记忆。',
  currentTag: '当前',
  previewAction: '查看流程',
} as const;

/** 预览模式列表短说明（列表里的第二行，与正式档位说明互补） */
export const FLOW_MODE_META: Record<ConsentMode, { icon: string; note: string }> = {
  off: { icon: 'power', note: '保留基础注入' },
  retrieve: { icon: 'search', note: '即时查找已有记忆' },
  scene: { icon: 'spark', note: '后台筛选相关记忆' },
  full: { icon: 'layers', note: '额外整理新记忆' },
};

/** 预览模式的展示顺序与文案（标题复用 `CONSENT_MODES`，不另写一份档位定义） */
export function flowModes(): Array<{ key: ConsentMode; title: string; icon: string; note: string }> {
  return CONSENT_MODES.map((meta) => ({
    key: meta.key,
    title: meta.title,
    icon: FLOW_MODE_META[meta.key].icon,
    note: FLOW_MODE_META[meta.key].note,
  }));
}

/** 三条路线位置固定；是否启用由档位序号决定（后一档在前一档之上叠加） */
export const FLOW_ROUTES: readonly FlowRoute[] = [
  {
    tone: 'green',
    icon: 'bolt',
    name: '即时检索',
    cadence: '同步 · 本轮等待',
    end: '本轮注入',
    outcome: '命中且通过检查时',
    steps: [
      { icon: 'chat', label: '有效输入', detail: '提交具体问题时触发。简短确认语或纯导航指令可能跳过新检索。' },
      { icon: 'search', label: '查找记忆', detail: '检索当前库可用记忆，不查询代码和 Wiki。检索等待预算为 200 ms，不代表整轮响应耗时。' },
      { icon: 'send', label: '投递检查', detail: '检查权限、时效、去重和剩余空间。符合条件的内容随本次输入进入上下文，供 AI 回答使用。' },
    ],
  },
  {
    tone: 'blue',
    icon: 'clock',
    name: '场景判断',
    cadence: '有效输入后异步执行',
    end: '继续或恢复时复核',
    outcome: '通过后注入，不追加到本轮',
    steps: [
      { icon: 'spark', label: '理解任务', detail: '有效输入触发后台判断。模型识别任务场景并匹配事件，当前回答无需等它完成。' },
      { icon: 'filter', label: '筛选记忆', detail: '结合场景与事件筛选相关候选。场景未变时可跳过筛选，未关联事件也可查找记忆。' },
      { icon: 'clock', label: '等待触发', detail: '候选就绪后，等「继续」等简短输入或会话恢复时复核。新实质输入会清除旧候选，后台未完成时不会阻塞对话。' },
    ],
  },
  {
    tone: 'purple',
    icon: 'archive',
    name: '自动整理',
    cadence: '异步 · 稍后完成',
    end: '生效后可检索',
    outcome: '保存时不会直接推送',
    steps: [
      { icon: 'book', label: '压缩成功或结束', detail: '正常回答结束时记录最终回复。上下文压缩成功或会话结束后，才触发相应轮次的整理。' },
      { icon: 'layers', label: '提取与核对', detail: '后台处理尚未整理的有效问答，提取决定、待确认建议和更正，核对证据、重复与冲突。' },
      { icon: 'database', label: '保存记忆', detail: '通过校验并生效的自动记忆可供后续检索。待确认内容暂不召回。写入成功不会给正在进行的回答追加内容。' },
    ],
  },
];

/** 未启用路线的灰显说明（按路线序号固定） */
export const FLOW_ROUTE_OFF_NOTES = ['不做本轮检索', '不产生延后候选', '不生成新记忆'] as const;

export function flowRouteEnabled(mode: ConsentMode, routeIndex: number): boolean {
  return MODE_ORDER.indexOf(mode) > routeIndex;
}

export function flowPolicy(mode: ConsentMode): string {
  return MODE_ORDER.indexOf(mode) >= 2 ? '留存会话记录　·　调用生成模型' : '不留存会话记录　·　不调用生成模型';
}

export function flowTip(mode: ConsentMode): string {
  const rank = MODE_ORDER.indexOf(mode);
  if (rank === 0) return '保留原有启动与压缩后的基础注入，已有自动记忆不会被删除。';
  if (rank === 1) return '点击圆形节点查看详情。即时检索有等待上限，不调用生成模型。';
  return '后台筛选完成后等待触发。新的实质输入会清除旧候选。点击圆形节点查看详情。';
}

/** 七项模拟操作（顺序即按钮顺序，也是情境结果表的索引） */
export const FLOW_SCENARIOS: readonly FlowScenario[] = [
  { action: '发送问题', input: '“导出功能怎么做？”', before: '库中已有导出格式约定' },
  { action: '输入「继续」', input: '“继续”', before: '上一轮正在讨论导出格式' },
  { action: '后台未完成时继续', input: '“继续”', before: '上一轮刚讨论过导出格式' },
  { action: '换个问题', input: '“帮我调整登录页”', before: '上一轮正在讨论导出格式' },
  { action: '恢复会话', input: '恢复原来的对话', before: '上次讨论了导出格式' },
  { action: '压缩成功', input: '上下文已压缩', before: '本次已确认导出为 CSV' },
  { action: '结束会话', input: '用户结束了对话', before: '本次已确认导出为 CSV' },
];

/** 情境结果：按（档位, 所选操作）给出系统处理与记忆去向（与已确认原型逐字一致） */
export function flowStory(mode: ConsentMode, choice: number): FlowStory {
  const rank = MODE_ORDER.indexOf(mode);
  if (rank === 0) {
    return {
      process: ['会话记忆已关闭', '跳过增量检索、场景判断和整理。'],
      result: ['不追加会话记忆', '原有基础注入机制照常工作，已有记忆保留。'],
    };
  }
  if (choice === 0 || choice === 3) {
    return {
      process:
        choice === 3 && rank >= 2
          ? ['清除上轮候选', '新输入触发即时检索，后台重新判断任务。']
          : ['同步检索命中 1 条', rank >= 2 ? '本轮先用即时结果，场景判断在后台运行。' : '只等待即时检索，不调用生成模型。'],
      result:
        choice === 3
          ? ['旧候选不会补发', '假设登录页没有匹配记忆，本轮不注入增量内容。']
          : ['本轮可用「默认导出 CSV」', '通过检查后，记忆会在 AI 开始回答前注入。'],
    };
  }
  if (choice >= 5) {
    return rank === 3
      ? {
          process: ['后台整理有效问答', '提取格式决定，检查证据和重复内容。'],
          result: ['生效后可查到「默认导出 CSV」', '保存不会立即推送。以后相关问题命中时才可能注入。'],
        }
      : {
          process: ['未开启自动整理', '当前模式不会从本次问答中生成自动记忆。'],
          result: ['没有新增自动记忆', '已有记忆仍可在后续输入时检索。'],
        };
  }
  if (rank === 1) {
    return {
      process: ['没有后台筛选', choice === 4 ? '恢复时没有待投递的场景候选。' : '简短确认跳过即时检索。'],
      result: ['没有候选可补发', '只检索模式不准备后台候选。'],
    };
  }
  if (choice === 2) {
    return {
      process: ['后台仍在筛选', '这次「继续」早于筛选完成，不等待结果。'],
      result: ['本轮没有补发', '稍后完成也不会插入当前回答，需等待下一次合适的触发。'],
    };
  }
  return {
    process: ['上一轮候选已就绪', '“导出文件使用 UTF-8”正在等待投递。'],
    result: ['本次补充 1 条记忆', `示例中候选通过有效性、去重与预算检查，随本次${choice === 4 ? '恢复' : '输入'}注入。`],
  };
}

/** 四档对比表（行 × 四档，列顺序 = `CONSENT_MODES` 顺序） */
export const FLOW_COMPARE_ROWS: readonly FlowCompareRow[] = [
  { name: '提交有效问题', values: ['仅基础机制', '同步检索', '同步检索', '同步检索'] },
  { name: '本轮回答前', values: ['—', '命中可注入', '命中可注入', '命中可注入'] },
  { name: '后台场景判断', values: ['—', '—', '判断并筛选', '判断并筛选'] },
  { name: '继续或恢复会话', values: ['—', '—', '可补发候选', '可补发候选'] },
  { name: '压缩成功或结束', values: ['—', '—', '不自动整理', '异步整理'] },
  { name: '留存会话记录', values: ['否', '否', '是', '是'] },
  { name: '调用生成模型', values: ['否', '否', '是', '是'] },
  { name: '生成自动记忆', values: ['否', '否', '否', '是'] },
];
