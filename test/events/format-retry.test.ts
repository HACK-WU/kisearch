/**
 * format-retry.test.ts —— 共享格式纠错指令的文案契约
 *
 * 锁两件事：
 *   · 分析侧抽取到 `format-retry.ts` 后，指令文案与抽取前逐行等价（防回归）；
 *   · 沉淀侧能带具体错误、原输出片段与“不要改 decision”约束。
 *
 * 运行：env -u NODE_OPTIONS -u BASH_ENV npx jiti test/events/format-retry.test.ts
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { buildFormatRetryInstruction } from '../../src/lib/events/format-retry.js';

describe('buildFormatRetryInstruction', () => {
  it('分析侧文案与抽取前逐行等价', () => {
    const text = buildFormatRetryInstruction({
      attempt: 1,
      protocolHint: '【系统输出与安全规范】；节点总数与顺序也按那份规范',
      minimalExample: {
        hint: '如果确实没有可证实的代码位置，就输出这个最小合法结构（不要留空、不要省略字段）：',
        json: '{"conclusion":"未定位到可证实的代码位置：<已排查的方向>","chain":[],"candidates":[],"unconfirmed":["<缺什么证据>"]}',
      },
    });
    assert.equal(text, [
      '你上一条回复不是合法 JSON，系统无法解析（第 1 次要求重发；这是**格式问题**，不是结论问题）。',
      '请**只输出一个 JSON 对象**：不要任何解释文字、不要前后缀、不要 ``` 代码围栏。',
      '字段与取值规则见系统提示里的【系统输出与安全规范】；节点总数与顺序也按那份规范。',
      '如果确实没有可证实的代码位置，就输出这个最小合法结构（不要留空、不要省略字段）：',
      '{"conclusion":"未定位到可证实的代码位置：<已排查的方向>","chain":[],"candidates":[],"unconfirmed":["<缺什么证据>"]}',
    ].join('\n'));
  });

  it('沉淀侧带具体错误、原输出与 keepDecision', () => {
    const text = buildFormatRetryInstruction({
      attempt: 2,
      error: '模型输出不是合法 JSON（Unexpected end of JSON input）',
      excerpt: '{"decision":"sink"',
      protocolHint: '「输出协议」',
      keepDecision: true,
      minimalExample: { hint: '最小结构：', json: '{"decision":"skip"}' },
    });
    assert.match(text, /第 2 次要求重发/);
    assert.match(text, /具体原因：模型输出不是合法 JSON/);
    assert.match(text, /你刚才的输出（截断）：/);
    assert.match(text, /不要为了通过校验改变 decision/);
    assert.match(text, /最小结构：/);
  });
});
