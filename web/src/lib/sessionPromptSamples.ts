/**
 * sessionPromptSamples.ts —— 会话记忆提示词面板的**固定样例**（模拟数据）
 *
 * ⚠️ 全部为演示用假数据：样例输入与「参考输出」都不来自真实会话，也不调用模型。
 *    面板上必须始终带「模拟数据」徽标 —— 用户看到的是"长什么样"，不是"模型会怎么答"。
 *
 * `values` 的顺序必须与后端 `templates[step].vars` 一致（预览按 vars 顺序装配入参）。
 */

import type { StepKey } from '@/lib/sessionPrompts';

export interface SampleCase {
  name: string;
  /** 按 vars 顺序的示例输入 */
  values: string[];
  /** 固定参考输出（不调用模型） */
  output: unknown;
}

export const SAMPLES: Readonly<Record<StepKey, readonly SampleCase[]>> = {
  scene: [
    {
      name: '从设计转入实施',
      values: [
        'KI 管理项目记忆与事件。',
        '按 #23 的方案开始实现会话去重，先处理压缩后的补投。',
        '会话记忆 · 方案设计',
        ' #23 会话记忆与接续；#20 Codex Hook 适配',
      ],
      output: {
        change: 'changed',
        goal: '实现会话去重',
        stage: '功能实施',
        anchors: ['记忆去重', '压缩补投'],
        eventIds: [23],
        review: false,
        evidence: '明确提及 #23 并要求开始实现',
      },
    },
    {
      name: '场景保持不变',
      values: [
        'KI 记忆管理',
        '沿用当前的去重条件，继续跑剩余用例。',
        '会话去重 · 测试验证',
        '#23 会话记忆与接续',
      ],
      output: {
        change: 'unchanged',
        goal: '验证会话去重',
        stage: '测试验证',
        anchors: ['会话去重'],
        eventIds: [23],
        review: false,
        evidence: '目标及阶段均未变化',
      },
    },
    {
      name: '事件归属不明确',
      values: ['KI 项目工具', '看看上次的启动问题。', '无', '#20 Hook 适配；#21 工作空间绑定'],
      output: {
        change: 'uncertain',
        goal: '排查启动问题',
        stage: '排查',
        anchors: ['启动'],
        eventIds: [],
        review: true,
        evidence: '多个事件均可能相关',
      },
    },
  ],
  select: [
    {
      name: '接续已有事件',
      values: [
        '实现压缩后的记忆补投',
        '压缩补投、会话去重',
        'M1 压缩成功后重评去重；M2 导出包含附件；M3 失败时保留旧记录',
        '#23 已确认按会话分别去重',
      ],
      output: { selected: ['M1', 'M3'], review: [], reason: '覆盖压缩成功与失败两条分支' },
    },
    {
      name: '没有相关记忆',
      values: ['编写回收站恢复用例', '回收站', 'M1 工作空间绑定', '无'],
      output: { selected: [], review: [], reason: '候选不适用于回收站' },
    },
    {
      name: '结论相互冲突',
      values: ['调整保留时间', '有效期', 'M4 默认三天；M5 默认七天，均无明确时间', '尚无最终决定'],
      output: { selected: [], review: ['M4', 'M5'], reason: '无可靠依据确定最新结论' },
    },
  ],
  organize: [
    {
      name: '用户明确确认',
      values: [
        '第 8 轮：建议默认七天。第 9 轮：确定，默认就用七天。',
        '设计自动记忆有效期',
        '无',
        '#23 会话记忆',
      ],
      output: {
        items: [
          {
            action: 'propose',
            title: '默认保留七天',
            anchor: '有效期',
            condition: '自动整理的有效决定',
            body: '默认保留七天。',
            turns: [8, 9],
          },
        ],
        skipped: [],
      },
    },
    {
      name: '讨论尚未定案',
      values: ['第 6 轮：是否可以考虑保留一个月？', '有效期设计', 'M8 当前默认七天', '#23 会话记忆'],
      output: {
        items: [
          {
            action: 'review',
            title: '延长保留时间的提议',
            anchor: '有效期',
            condition: '尚未确认',
            body: '考虑改为一个月。',
            turns: [6],
          },
        ],
        skipped: [],
      },
    },
    {
      name: '重复确认',
      values: ['第 12 轮：默认还是七天。', '有效期设计', 'M8 默认保留七天', '#23 会话记忆'],
      output: { items: [], skipped: ['与 M8 等价'] },
    },
    {
      name: '用户推翻旧决定',
      values: ['第 14 轮：纠正之前的说法，确定只保留七天。', '有效期设计', 'M8 保留三十天', '#23 会话记忆'],
      output: {
        items: [
          {
            action: 'replace',
            targetId: 'M8',
            title: '默认保留七天',
            anchor: '有效期',
            condition: '自动记忆',
            body: '将三十天改为七天。',
            turns: [14],
          },
        ],
        skipped: [],
      },
    },
  ],
};

// 模拟输入使用与 worker 相同的结构，简短文案仅供卡片展示。
export function structuredSample(step: StepKey, index: number): unknown[] {
  const [a, b, c, d] = SAMPLES[step][index]!.values;
  const scene = (goal: string, stage: string, anchors: string[]) => ({
    goal,
    stage,
    anchors,
    constraints: [],
    change: 'new',
    eventIds: [23],
    review: false,
    evidence: '已确认',
  });
  if (step === 'scene')
    return [
      a,
      [{ seq: 1, prompt: b }],
      index === 2
        ? null
        : scene(index ? '验证会话去重' : '设计会话记忆', index ? '测试验证' : '方案设计', ['会话去重']),
      [...d!.matchAll(/#(\d+) ([^；]+)/g)].map((m) => ({ number: Number(m[1]), title: m[2] })),
    ];
  if (step === 'select') {
    const anchors = b!.split('、');
    return [
      scene(a!, '实施', anchors),
      anchors,
      c!
        .split('；')
        .map((s) => ({
          id: s.split(' ')[0],
          text: s.slice(s.indexOf(' ') + 1),
          source: 'manual',
          currentEvent: false,
        })),
      index === 1 ? '' : '会话记忆与接续',
    ];
  }
  const rows = [
    [
      { seq: 8, prompt: '默认保留多久？', reply: '建议默认七天。' },
      { seq: 9, prompt: '确定，默认就用七天。', reply: '已确认。' },
    ],
    [{ seq: 6, prompt: '是否可以考虑保留一个月？', reply: '还未确定。' }],
    [{ seq: 12, prompt: '默认还是七天。', reply: '收到。' }],
    [{ seq: 14, prompt: '纠正之前的说法，确定只保留七天。', reply: '已确认。' }],
  ];
  return [
    rows[index],
    scene(b!, '设计', ['有效期']),
    index ? [{ id: 'M8', condition: '自动记忆', body: c!.slice(3) }] : [],
    '会话记忆',
  ];
}
