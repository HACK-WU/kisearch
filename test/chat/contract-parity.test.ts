/**
 * 契约对齐测试：**前后端两份契约的形状必须一致**
 *
 * 背景：`web/tsconfig.json` 的 `include` 只含 `web/src`，前端**无法 import** 后端类型
 * （两端是独立 package，强行跨包引用会耦合构建）→ 契约只能"各写一份"。
 *
 * 本测试是**那份副本的唯一机械保证**。它比对两份文件的**文本形状**（不 import 前端文件，
 * 避免测试运行时依赖前端构建配置）。
 *
 * ⚠️ **骨架期本文件应为【绿】**（它验的是骨架自身的质量，不是业务行为）。
 *   若它变红 → 说明两侧契约已漂移，**变绿前不得交付**。
 *
 * 运行：`npx jiti test/chat/contract-parity.test.ts`
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const BACK = path.resolve(import.meta.dirname, '../../src/lib/chat/chat-contract.ts');
const FRONT = path.resolve(import.meta.dirname, '../../web/src/api/chatContract.ts');
/**
 * `PromptConfig` 的**后端定义不在 `chat-contract.ts`**，而在 `prompt-config.ts`
 * （它是"用户可编辑配置"，不属于冻结的消息/事件契约）。前端那份副本写在 `chatContract.ts`，
 * 于是这条契约此前**没有任何机械保证** —— 2026-11-15 新增能力级提示词时补上比对。
 */
const BACK_PROMPT_CONFIG = path.resolve(import.meta.dirname, '../../src/lib/chat/prompt-config.ts');

function read(p: string): string {
  assert.ok(fs.existsSync(p), `契约文件缺失：${p}`);
  return fs.readFileSync(p, 'utf8');
}

/** 提取 `export const NAME = [ 'a', 'b', ... ] as const;` 中的字符串项 */
function extractStringArray(src: string, name: string): string[] {
  const m = src.match(new RegExp(`export const ${name}\\s*=\\s*\\[([\\s\\S]*?)\\]\\s*as const`));
  assert.ok(m, `未找到 ${name}`);
  return [...m![1]!.matchAll(/'([^']+)'/g)].map((x) => x[1]!);
}

/** 提取 `export interface NAME { ... }` 的顶层字段名 */
function extractInterfaceFields(src: string, name: string): string[] {
  const m = src.match(new RegExp(`export interface ${name}\\s*\\{([\\s\\S]*?)\\n\\}`));
  assert.ok(m, `未找到 interface ${name}`);
  return [...m![1]!.matchAll(/^\s{2}([A-Za-z_][A-Za-z0-9_]*)\??:/gm)].map((x) => x[1]!).sort();
}

/** 提取 `export type NAME = 'a' | 'b' ...` 的联合成员 */
function extractTypeUnion(src: string, name: string): string[] {
  const m = src.match(new RegExp(`export type ${name}\\s*=\\s*([^;]+);`));
  assert.ok(m, `未找到 type ${name}`);
  return [...m![1]!.matchAll(/'([^']+)'/g)].map((x) => x[1]!).sort();
}

/** 提取 `export const NAME = 123;` 的数值 */
function extractConstNumber(src: string, name: string): number {
  const m = src.match(new RegExp(`export const ${name}\\s*=\\s*(\\d+)`));
  assert.ok(m, `未找到常量 ${name}`);
  return Number(m![1]);
}

/** 提取 `export type NAME = ...;` 右侧原文（用于非联合类型的别名，`extractTypeUnion` 对它恒为空） */
function extractTypeAliasBody(src: string, name: string): string {
  const m = src.match(new RegExp(`export type ${name}\\s*=\\s*([^;]+);`));
  assert.ok(m, `未找到 type ${name}`);
  return m![1]!.replace(/\s+/g, ' ').trim();
}

describe('契约对齐 · SSE 事件协议', () => {
  it('meta 两侧都携带可选的已提交 userMessageId，失败/停止无需推算或重取 id', () => {
    for (const p of [BACK, FRONT]) assert.match(read(p), /type: 'meta';[^\n]+userMessageId\?: string/);
  });
  it('CHAT_EVENT_TYPES 两侧完全一致（13 类事件；`context` 为 REQ-20261013-001、`skill` 为 skill 按需加载新增）', () => {
    const b = extractStringArray(read(BACK), 'CHAT_EVENT_TYPES');
    const f = extractStringArray(read(FRONT), 'CHAT_EVENT_TYPES');
    assert.deepEqual(f, b);
    assert.equal(b.length, 13);
    assert.ok(b.includes('context'), '上下文用量事件必须在两侧都存在');
    assert.ok(b.includes('skill'), 'skill 加载事件必须在两侧都存在（AI 加载 skill 的可见性通道）');
  });

  it('DegradedReason 两侧一致（三类互斥原因）', () => {
    assert.deepEqual(extractTypeUnion(read(FRONT), 'DegradedReason'), extractTypeUnion(read(BACK), 'DegradedReason'));
  });

  it('RetrievalMode 两侧一致', () => {
    assert.deepEqual(extractTypeUnion(read(FRONT), 'RetrievalMode'), extractTypeUnion(read(BACK), 'RetrievalMode'));
  });
});

describe('契约对齐 · 数据模型', () => {
  for (const name of ['SourceRef', 'ChatRef', 'ChatEventRef', 'ChatToolResponse', 'ChatProgressStep', 'ChatMessage', 'ConversationFile', 'ConversationSummary', 'ChatConfigOk']) {
    it(`${name} 字段集合两侧一致`, () => {
      assert.deepEqual(extractInterfaceFields(read(FRONT), name), extractInterfaceFields(read(BACK), name));
    });
  }

  it('ChatMessage 两侧都【不含】reasoning 字段（D7 结构性隔离）', () => {
    for (const p of [BACK, FRONT]) {
      const fields = extractInterfaceFields(read(p), 'ChatMessage');
      assert.ok(!fields.includes('reasoning'), `${p} 的 ChatMessage 不应含 reasoning`);
    }
  });

  it('ChatConfigOk 两侧都含 4 个 v2 字段（D13）', () => {
    const need = ['ackRequired', 'maxToolRounds', 'retrievalEnabled', 'supportsTools'];
    for (const p of [BACK, FRONT]) {
      const fields = extractInterfaceFields(read(p), 'ChatConfigOk');
      for (const k of need) assert.ok(fields.includes(k), `${p} 缺少 ${k}`);
    }
  });

  it('ChatToolArgsDisplay 别名两侧一致（工具入参结构化摘要，2026-11-11）', () => {
    // 它是 `Record<...>` 而非字符串字面量联合 —— extractTypeUnion 对它恒返回空数组，
    // 比对等于没比，故用原文比对。
    assert.equal(
      extractTypeAliasBody(read(FRONT), 'ChatToolArgsDisplay'),
      extractTypeAliasBody(read(BACK), 'ChatToolArgsDisplay'),
    );
    assert.equal(extractTypeAliasBody(read(BACK), 'ChatToolArgsDisplay'), 'Record<string, string | number | boolean>');
  });

  it('PromptConfig / CapabilityPrompt 字段集合两侧一致（2026-11-15 新增能力级提示词）', () => {
    assert.deepEqual(
      extractInterfaceFields(read(FRONT), 'PromptConfig'),
      extractInterfaceFields(read(BACK_PROMPT_CONFIG), 'PromptConfig'),
      'PromptConfig 漂移：前端 chatContract.ts 与后端 prompt-config.ts 字段不一致',
    );
    assert.deepEqual(
      extractInterfaceFields(read(FRONT), 'CapabilityPrompt'),
      extractInterfaceFields(read(BACK_PROMPT_CONFIG), 'CapabilityPrompt'),
    );
    for (const extra of ['AnalysisConfig', 'AnalysisTargetConfig']) {
      assert.deepEqual(
        extractInterfaceFields(read(FRONT), extra),
        extractInterfaceFields(read(BACK_PROMPT_CONFIG), extra),
        `${extra} 两侧不一致`,
      );
    }
  });

  it('CHAT_REF_* / CHAT_EVENT_* 上限常量两侧一致（REQ-20261009-002 / REQ-20261217-003）', () => {
    for (const name of [
      'CHAT_REF_MAX_COUNT', 'CHAT_REF_TEXT_MAX', 'CHAT_REF_TOTAL_MAX',
      'CHAT_EVENT_REF_MAX_COUNT', 'CHAT_EVENT_SNAPSHOT_MAX_CHARS', 'CHAT_EVENT_SNAPSHOTS_TOTAL_MAX_CHARS',
    ]) {
      const b = extractConstNumber(read(BACK), name);
      const f = extractConstNumber(read(FRONT), name);
      assert.equal(f, b, `${name} 两侧不一致（front=${f} back=${b}）`);
    }
  });
});
