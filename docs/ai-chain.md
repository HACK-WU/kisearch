# AI 链路总览

> 读者：要改 AI 功能、排查 AI 行为、或评审新增 AI 入口的开发者 / Agent。
> 目标：一张图看清「一次 AI 调用从入口到落盘」经过哪些层、哪层该复用、哪层是领域私有。
> 新增功能请配合 [ai-feature-reuse.md](./ai-feature-reuse.md) 使用。

## 1. 一张图

```mermaid
flowchart TB
    subgraph 入口
      C1["AI 对话 /api/chat/*"]
      C2["MCP ki_ask"]
      C3["AI 分析（事件 analyze）"]
      C4["分析追问（事件 ask）"]
      C5["AI 沉淀（事件 sink）"]
      C6["AI 查找（事件 find）"]
      C7["MCP ki_recall"]
    end
    subgraph 循环层
      L1["runToolLoop<br/>chat/retrieval/tool-loop.ts"]
      L2["runToolRounds<br/>agent-turn.ts"]
      L3["runGroundedRecall<br/>recall/run-recall.ts"]
    end
    subgraph 原语层
      P1["streamTurn / packToolResult<br/>agent-turn.ts"]
      P2["streamChat<br/>chat/llm-client.ts"]
    end
    subgraph 工具层
      T1["CHAT_MCP_TOOLS + code-tools<br/>chat/mcp-tool-registry.ts"]
      T2["createFsToolEntries<br/>events/analysis-fs-tools.ts"]
      T3["makeRecallToolRunner<br/>recall/tool-runner.ts"]
    end
    C1 --> L1
    C2 --> L1
    C3 --> L2
    C4 --> L2
    C5 --> L2
    C6 --> L3
    C7 --> L3
    L1 --> P1
    L2 --> P1
    L3 --> P2
    P1 --> P2
    L1 --> T1
    L2 --> T1
    L2 --> T2
    L3 --> T3
```

## 2. 入口清单

| 入口 | 代码位置 | 循环 | 落盘 |
|---|---|---|---|
| AI 对话 | `src/lib/chat/chat-routes.ts` → `runToolLoop` | `runToolLoop` | `chat/chat-store.ts` |
| MCP `ki_ask` | `src/lib/mcp-tools/ask.ts` → `chat/ask/ask-runner.ts` → `runToolLoop` | `runToolLoop` | 无（一次问答） |
| AI 分析 | `src/lib/events/analysis-runner.ts::startEventAnalysis` | `runToolRounds` | `.events/{id}.analysis.json` + resume |
| 分析追问 | `src/lib/events/analysis-ask-runner.ts::askEventAnalysis` | `runToolRounds` | `.events/{id}.ask.json` |
| AI 沉淀 | `src/lib/events/sink-service.ts::startSinkRun` → `sink-runner.ts` | `runToolRounds` | `.events/{id}.sink.json` + wiki |
| AI 查找 | `src/lib/events/find-service.ts` → `deep-find-core.ts` | `runGroundedRecall` | `.events/{id}.find.json` |
| MCP `ki_recall` | `src/lib/mcp-tools/recall.ts` | `runGroundedRecall` | 无（回 JSON） |

## 3. 分层职责

| 层 | 公共件 | 负责 | 不负责 |
|---|---|---|---|
| L0 传输 | `chat/llm-client.ts::streamChat` | OpenAI 兼容流式请求、超时、usage | 工具、提示词、状态 |
| L1 单轮原语 | `agent-turn.ts::streamTurn` / `packToolResult` | 单轮累加、工具结果打包（图片先抽 base64 再截断） | 循环、重试策略、存储 |
| L2 循环 | `runToolRounds` / `runToolLoop` / `runGroundedRecall` | 轮次、工具分发、终止条件 | 领域协议（见各钩子） |
| L3 工具 | registry / fs-tools / recall-tool-runner | 工具 schema + 执行 | 提示词、状态机 |
| L4 领域 | 各 runner | 提示词、CAS、步骤、续跑、权限、落盘 | 流式/打包/轮次骨架 |

**判据**：L0–L3 是公共件，改动要走影响评估；L4 是功能私有，可自由演进。

## 4. 三个循环怎么选

| 循环 | 适用 | 契约特征 | 代表 |
|---|---|---|---|
| `runToolRounds` | 事件族（分析/追问/沉淀） | 钩子注入领域语义；`stopReason: final/aborted/turnError`；零 IO | 新增「事件类 AI」首选 |
| `runToolLoop` | 对话面 | `AsyncGenerator<ChatEvent>`（SSE）、压缩、skill、多工具面 | 对话 / `ki_ask` |
| `runGroundedRecall` | 查找/预取 | 工具白名单 + JSON 候选契约 + `toolTrace` | AI 查找 / `ki_recall` |

> 编排层与内层分离是 2026-11-19 拍板决策：`ki_recall` / `ki_ask` **不得**放进事件族内层工具面（会绕过轮次上限、递归自调）。

## 5. 四条链路时序

### 5.1 AI 分析

```text
startEventAnalysis
  ├─ 前置门禁（LLM / 目标目录 / 隐私确认）
  ├─ 程序级预取 executeRecall（不暴露给模型）
  ├─ runToolRounds
  │    ├─ beforeRound（无）
  │    ├─ streamTurn → onThinking（liveThinking 节流落盘）
  │    ├─ 工具：onSpecialTool(use_skill) / beforeTool(取图额度) / afterTool(图片计数)
  │    └─ afterRound（steps + 草稿 CAS + writeResume）
  ├─ 格式纠错（最多 2 次，不带工具）
  ├─ 候选二次校验（file:line 真机核验）
  └─ 落盘 draft（ready/partial/failed/cancelled）
```

### 5.2 追问

```text
askEventAnalysis
  ├─ 读 draft（无则 ANALYSIS_DRAFT_NOT_FOUND）
  ├─ runToolRounds
  │    ├─ beforeRound：runId CAS 复查（不一致抛 REVISION_CONFLICT）
  │    ├─ onContent：逐段刷新运行态（#82）
  │    ├─ onTurnProduced：中间轮过渡语步骤（先于 assistant push）
  │    └─ maxRounds=ASK_TOOL_MAX_ROUNDS + forceAnswer(DSML system)
  └─ 落盘 .ask.json（含补丁 proposal）
```

### 5.3 AI 沉淀

```text
startSinkRun
  ├─ 目标解析（无 wiki 则建 {scope}-wiki）
  ├─ runToolRounds
  │    ├─ beforeRound：22 轮收口提示
  │    ├─ afterTool：ki_get_module_info 读过的文档进 readByRun（provenance）
  │    ├─ maxRounds=22 + forceAnswer(user 收口指令)
  │    └─ afterRound：步骤落盘
  ├─ 输出纠错（格式 2 次 / 语义 1 次）
  └─ 落盘 .sink.json + wiki 写入
```

### 5.4 AI 查找 / ki_recall

```text
find-service / ki_recall
  └─ runGroundedRecall（stream + runTool 注入）
       ├─ 工具白名单：ki_search / ki_get_module_info / ki_group_list / ki_scope_list / ki_tag_list
       ├─ 每轮 toolTrace 记录
       ├─ 轮次上限 → 收口轮
       └─ 输出 JSON：summary / candidates / uncertainties / needMore
```

## 6. 关键不变量（改 AI 必看）

1. **鉴权**：`authScopes` 必须由入口透传；`null` = 本机不限权，不传 = 锁定事件库。
2. **预算**：`CHAT_BUDGET`（图片数/上下文）与各 runner 的 `maxChars` 是硬口径，别另起一套。
3. **图片**：只能走 `packToolResult`（先抽 base64 再序列化截断）；禁止先 `serializeToolResponse`。
4. **abort**：骨架在轮首、工具分发前、工具晚返回后三处检查；晚返回结果不打包。
5. **resume**：`writeResume` 的 messages 形状是 `assistant(tool_calls)` + `role:'tool'`；末条允许 tool。
6. **事件可见性**：文档 `visibility` 与事件阶段绑定；AI 写入必须遵守（见 event-report 规则）。
7. **提示词**：用户可编辑的放 `chat/prompt-config.ts`，不要硬编码在 runner。
8. **工具 schema**：单一来源 `chat/mcp-tool-registry.ts`（查找面用 `recallDef`），禁止再声明第二份。

## 7. 文件索引

```text
src/lib/
├── agent-turn.ts                 # streamTurn / packToolResult / runToolRounds
├── chat/
│   ├── llm-client.ts             # streamChat（唯一上游出口）
│   ├── retrieval/tool-loop.ts    # runToolLoop（对话 / ki_ask）
│   ├── mcp-tool-registry.ts      # CHAT_MCP_TOOLS（KB 工具唯一来源）
│   ├── code-tools.ts             # 对话 / ki_ask(read_source) fs_*（包装 analysis-fs-tools）
│   ├── prompt-config.ts          # 提示词 / skill / targetDirs
│   └── ask/ask-runner.ts         # ki_ask
├── recall/
│   ├── run-recall.ts             # runGroundedRecall
│   └── tool-runner.ts            # makeRecallToolRunner
└── events/
    ├── analysis-runner.ts        # AI 分析（runToolRounds + 钩子）
    ├── analysis-ask-runner.ts    # 追问
    ├── sink-runner.ts            # 沉淀
    ├── sink-service.ts           # 沉淀入口 / 状态
    ├── find-service.ts           # AI 查找
    ├── deep-find-core.ts         # 查找内核
    └── analysis-fs-tools.ts      # fs_read/grep/find/ls 沙箱
```

相关：新增功能指南见 [ai-feature-reuse.md](./ai-feature-reuse.md)；是否引入框架的评估见 [archive/assessment-langchain-adoption.md](./archive/assessment-langchain-adoption.md)。
