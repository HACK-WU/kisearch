# 新增 AI 功能：复用指南

> 读者：接到「加一个 AI 功能」任务的 Agent / 开发者。
> 目标：**先复用，再新增**；不要复制一份循环或工具 schema。
> 配套：链路全貌见 [ai-chain.md](./ai-chain.md)。

## 0. 先回答三个问题

```text
① 是不是「模型 → 工具 → 再模型」的多轮循环？
   ├─ 否（一次分类 / 摘要 / 改写）→ 用 streamTurn（单轮）或 streamChat，不要引入循环
   └─ 是 ↓
② 属于哪一族？
   ├─ 事件族（有事件、有步骤、可能要续跑/沉淀）→ runToolRounds
   ├─ 对话族（SSE、压缩、skill、会话）→ runToolLoop
   └─ 查找族（候选 JSON、toolTrace、预取）→ runGroundedRecall
③ 需要哪些工具与上下文？
   ├─ 知识库读写 → CHAT_MCP_TOOLS（不要另写 schema）
   ├─ 源码读取 → createFsToolEntries（analysis-fs-tools）
   ├─ 提示词 → prompt-config（用户可编辑）
   └─ 存储 → 复用现有 event store，不要自建目录
```

## 1. 选循环（唯一决策表）

| 场景 | 用什么 | 入口参考 |
|---|---|---|
| 事件页新增 AI 动作（分析/追问/沉淀同类） | `runToolRounds`（`agent-turn.ts`） | `events/analysis-runner.ts` |
| 对话页 / MCP 单库问答 | `runToolLoop`（`chat/retrieval/tool-loop.ts`） | `chat/chat-routes.ts`、`chat/ask/ask-runner.ts` |
| 找参考文档 / 预取候选 | `runGroundedRecall`（`recall/run-recall.ts`） | `events/deep-find-core.ts`、`mcp-tools/recall.ts` |
| 单轮生成（无工具） | `streamTurn` 或 `streamChat` | `chat/compaction.ts` |

> **不要**把三个循环合并成一个，也不要把 `ki_recall` / `ki_ask` 放进事件族内层工具面（2026-11-19 决策：编排层与内层分离）。

## 2. 复用工具层

### 2.1 知识库工具（唯一来源）

- 定义与执行：`src/lib/chat/mcp-tool-registry.ts::CHAT_MCP_TOOLS`
- 取单个：`getChatTool(name)`
- 查找面变体：同一 entry 的 `recallDef`（参数更窄、描述面向多轮试探）

**新增一个 KB 工具时逐项改**：

```text
☐ CHAT_MCP_TOOLS 增加 entry（name/def/run/parse/specs/readOnly/producesSources）
☐ prompt-config.ts 的 MCP_TOOL_GROUPS / ANALYSIS_TOOL_GROUPS 登记
☐ auth/tool-permissions.ts 登记权限位
☐ 若查找面也要用：entry.recallDef + recall/run-recall.ts 的 RECALL_TOOL_NAMES
☐ 测试：registry 单测 + 权限单测 + 至少一个 runner 用例
```

### 2.2 源码读取工具（沙箱唯一）

- 实现：`src/lib/events/analysis-fs-tools.ts::createFsToolEntries`（fs_read/grep/find/ls）
- 对话侧只包装、不复制：`src/lib/chat/code-tools.ts`
- 新增读取能力 → 改 `analysis-fs-tools.ts` 一处，两侧自动获得

### 2.3 查找/预取工具

- 执行器：`src/lib/recall/tool-runner.ts::makeRecallToolRunner`
- 只读五件套：`ki_search` / `ki_get_module_info` / `ki_group_list` / `ki_scope_list` / `ki_tag_list`
- scope 自选必须逐次经 `resolveScope` 鉴权，失败回可行动错误，**不静默回落**

## 3. 上下文与提示词

| 内容 | 放哪 | 备注 |
|---|---|---|
| 用户可编辑提示词 | `chat/prompt-config.ts`（analysis/find/sink/chat 段） | 不要在 runner 里硬编码 |
| 规则块 | `rules/index.ts::buildRulesBlock(loadRulesForScopes(...))` | 与 ask/recall/find/chat 同口径 |
| 库关联提示 | `scope-links.ts::resolveScopeLinks` / `renderScopeLinksBlock` | 只作候选提示，不并入默认范围 |
| 预算 | `chat/chat-contract.ts::CHAT_BUDGET` | 图片数/上下文上限 |
| 超时 | `config.llm.requestTimeoutMs / firstByteTimeoutMs / idleTimeoutMs` | 由 streamTurn 透传 |
| 代码根 | `code-roots.ts::resolveCodeRoots`（`prompt-config.analysis.targetDirs`） | 单库回落 defaultDir，视图/关联库不回落 |

## 4. 用 `runToolRounds` 的最小骨架

```ts
import { runToolRounds } from '../agent-turn.js';

const result = await runToolRounds({
  messages,
  tools: toolDefs,                 // 由 entry 的 def 装配
  llm: llmOpts,
  signal: controller.signal,
  timeouts: { requestTimeoutMs, firstByteTimeoutMs, idleTimeoutMs },
  streamFn,

  resolveTool: (name) => entryMap.get(name),
  tagFor: (name, kind) => kind === 'reject' ? 'tool_error' : 'kb_doc',
  maxChars: ANALYSIS_TOOL_RESPONSE_CHARS,
  maxRounds: 8,                    // 有硬上限时给
  forceAnswer: () => ({ role: 'user', content: '请给结论' }),

  beforeRound: async (round) => { /* CAS 复查 / 收口提示 */ },
  onTurnProduced: async (round, turn) => { /* 过渡语步骤 */ },
  onSpecialTool: async (call) => 'fallthrough',   // 特判工具
  beforeTool: (call, args) => null,               // 额度/权限拦截
  afterTool: async (e) => { /* 图片计数 / provenance / 步骤 */ },
  afterRound: async ({ round, turn, events }) => { /* 落盘 */ },
  onTurnError: (err) => 'throw',                  // retry / abort / throw
  onThinking: async (_c, acc) => { /* 节流落盘 */ },
  onContent: (_c, acc) => { /* 运行态 */ },
});

// result.stopReason: 'final' | 'aborted' | 'turnError'
```

**骨架负责**：轮次、工具分发、结果打包、强制作答撤 tools、abort 检查。
**你负责**：提示词、工具装配、CAS/续跑、步骤、存储、权限。

## 5. 状态与落盘

- 事件族沿用 `.events/{id}.{analysis|ask|sink|find}.json`；不要新建旁路目录。
- 草稿更新用 `updateDraftIfMatch(scope, eventId, runId, fn)`（CAS），不要整篇覆盖。
- 续跑用 `writeResume` / `readResume`；messages 形状必须保持 `assistant(tool_calls)` + `role:'tool'`。
- 收尾顺序：**先落产物，再推事件阶段**（已收口事件不能再挂 docs）。

## 6. 前端契约

- 步骤形状：`AnalysisStepRecord`（`name/title/ms/thinking/calls/metrics`）；事件页直接复用 `AnalysisStepsList`。
- 流式：对话用 `ChatEvent`（SSE）；事件族用 `onEvent({type:'step'|'tool'|'thinking'})` + 运行态轮询。
- 停止：`cancel*` 设置 `canceledByUser` + abort；终态文案区分「用户停止」与「超时/失败」。

## 7. 反模式（出现即回退）

```text
❌ 从 analysis-runner 复制一段 while 循环
❌ 在 runner 里再声明一份 ki_* 工具 schema
❌ 手写 serializeToolResponse + base64（绕过 packToolResult）
❌ 把 ki_recall / ki_ask 加进内层工具面
❌ 新增 AI 入口不透传 authScopes（默认锁定事件库）
❌ 在骨架外自己维护轮次/abort（两套口径）
❌ 把用户可调提示词写死在代码里
❌ 改公共件不出影响面（谁在调用 runToolRounds / streamTurn）
```

## 8. 验收清单

```text
☐ 复用了正确的循环（没有新写 while）
☐ 工具来自 registry / fs-tools，没有第二份 schema
☐ 图片路径走 packToolResult（含图片结果用例）
☐ abort / 超时 / 重试语义与所选循环一致
☐ 鉴权：authScopes 透传，受限 token 不越权
☐ 落盘：CAS / resume / 事件阶段顺序正确
☐ 测试：骨架单测 + runner 用例 + 路由用例
☐ npx tsc -p tsconfig.src.json --noEmit 0 错；npm run build 通过
☐ 真机冒烟：真实模型跑一次主路径 + 一次停止
```

## 9. 参考

- 链路全貌：[ai-chain.md](./ai-chain.md)
- 框架评估（为何不引 LangChain）：[archive/assessment-langchain-adoption.md](./archive/assessment-langchain-adoption.md)
- 事件 #141（L1/L2/L3 封装）与 `REQ-20261210-001` 设计文档
