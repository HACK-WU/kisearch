# E2E 测试报告：zvec-engine 数组字段改造后的真实链路验收

> requirement_ref: REQ-20261201-001
> 执行日期：2026-12-01
> 脚本：`tests/e2e/journey-zvec-engine-array-field.mjs`（17 用例）
> journey：`tests/e2e/journey-zvec-engine-array-field.md`

## 概览

- 通过步骤：**17 / 17**（teardown 不计入判定）
- 环境：本地 CLI + 真实 SiliconFlow embedding（`SILICONFLOW_API_KEY` 已配置），存量库 `ai-docs`（28587 条向量）
- 旅程状态：**✅ PASS**

## 明细

### A 组 · 回归链路（现有 CLI 在旧 schema 下行为不变）

| 步骤 | 类型 | 状态 | 关键 evidence |
|---|---|---|---|
| preflight | assert | ✅ | `dist/zvec-engine/filter/compiler.js` 含 `CONTAIN_ANY`（已重建） |
| A1 scope list | cli | ✅ | 退出码 0，列出存量 scope，含 `ai-docs` |
| A2 tag list | cli | ✅ | `{ok:true, count:3, scanned:28587}`；`ki-search` 15569 / `ki-relation` 12384 / `ki-path` 634；**每个 tag 均为字符串、不含逗号** |
| A3 doc list | cli | ✅ | 3 条文档；`tag="ki-search"`（字符串）、`scope="ai-docs"`（字符串）、`content` 非空 |
| A4 search | cli | ✅ | `{ok:true}`，results 非空，每条 `score` 为正数 |
| A5 store | cli | ✅ | 真实 embedding 写入成功，`docId` = `df369ca2…` 形态 |
| A6 tag list（临时 scope） | cli | ✅ | 逗号分隔多 tag 写入后，每个 tag 为独立字符串且可枚举 |
| A7 doc list（临时 scope） | cli | ✅ | 写入内容完整读回，`tag` 为字符串、`content` 含写入标记 |

### B 组 · 新能力链路（ARRAY_STRING + contain_*）

| 步骤 | 类型 | 状态 | 关键 evidence |
|---|---|---|---|
| B1 建表 | api | ✅ | `info()` 回读 `tags.dataType === 'ARRAY_STRING'`（`reverseDataType` 命中新分支） |
| B2 写入 + 读回 | api | ✅ | `upsert` 3 条成功；`fetch(['e1'])` → `tags: ['api','decision']` **未被丢弃** |
| B3 自检索 | api | ✅ | `hybridSearch` 召回 `e1`（多标签文档在检索结果中同样带出数组字段） |
| B4 字段完整 | api | ✅ | 检索与 fetch 两条路径字段一致 |
| B5 contain_any | api | ✅ | `['e1','e2']`（含 api 的两条） |
| B5b contain_all | api | ✅ | `['e1']`（同时含 api 与 decision） |
| B6 not_contain_any | api | ✅ | `['e3']`（`tags: []` 的文档命中，含 api 的不命中） |
| B7 删除 | api | ✅ | `listIds(contain_any)` + `delete` → ok=2，剩余 `['e3']` |
| B8 schemaAssert | api | ✅ | 同 schema 重开通过，无 `expected ARRAY_STRING, got STRING` 误报 |
| teardown | assert | ✅ | `kb/` 下无 `e2e-arr-*` 残留、配置无残留、`/tmp` 临时目录已删 |

## 反向验证（确认 e2e 真的抓得住回归）

为验证这套 e2e 不是"绿了就完事"，临时把代码改坏后重跑，确认能抓住：

| 故意引入的缺陷 | e2e 结果 | 结论 |
|---|---|---|
| `worker.ts` 两处守卫改回旧写法（只放行标量） | **B 组失败**（B2 数组读回为空） | ✅ 能抓住"数组被静默丢弃" |
| `compileContain` 的 `contain_any` 映射改坏为 `NOT CONTAIN_ANY` | **B 组 2 条失败**（B5/B5b） | ✅ 能抓住语义反转 |
| 恢复代码后重跑 | 17/17 PASS | ✅ 基线确认 |

两项改坏均已还原并重建 dist，`grep -c "isScalarValue(v)"` = 2、`NOT CONTAIN_ANY` 出现 2 次（`not_contain_any` 分支本身），与修复后一致。

## 副作用清单（供审计）

| 项 | 状态 |
|---|---|
| A 组读存量 `ai-docs` | 只读，无写入 |
| A5-A7 临时 scope `e2e-arr-w-<ts>` | 已由 `ki scope delete --yes` 清理 |
| B 组临时库（`/tmp/e2e-arr-*`） | 已 `rm -rf` |
| 手工复现 scope `manual-check-arr` | 已 `ki scope delete` 清理 |

核查结果：`kb/` 无 `e2e-arr-*` 残留、`~/.ki/config.json` 无残留、`/tmp` 无残留。

## 单测隔离验证

- `scripts/run-tests.mjs` 只收集 `test/*.test.ts` 与 `test/chat/*.test.ts`，`tests/e2e/` 下有 0 个 `.test.ts` 文件 → 新 e2e 不会被单测套件误跑。
- 新文件放在 `tests/e2e/`（既有 journey 约定目录），未混入 `test/`。

## 发现的两个非缺陷现象（既有产品行为，非本次引入）

**① `ki store` 不建 KB 目录，导致 `ki search` 对该 scope 不可用**

```text
ki store "..." -s <new-scope>   → ok:true, docId=...
ki search "..." -s <new-scope>  → {ok:false, error:"知识库尚未导入（KB 目录不存在）"}
```

`store` 是纯向量层写入，`search` 需要 KB 目录存在。这是既有设计（两者职责不同层），与本次改造无关。e2e 据此改用 `doc list` 验证写入落地。

**② `listIds` 静默截断（已在上一轮记录）**

本次 e2e 的 B7 用 `limit=1000`，命中数远小于上限故未触发。该缺陷仍属独立需求范围。

## 建议

1. **本次改造可交付**：回归链路无破坏、新能力端到端可用、真实 embedding 路径验证通过。
2. **下游接入前必做**：`vector-client.ts` 5 处 `String(fields[TAG_FIELD])` 需改为按数组展开（1168/1244/1710/1797/1876），否则多标签会被拼成 `"api,decision"` 当单标签计数。本次 e2e 的 A2/A3/A6 已在旧 schema 下证明当前行为正确，但**尚未覆盖真正切换到 `ARRAY_STRING` 之后的下游链路**——那属于需求一 FIX-4 的验收范围。
3. **建议把本 journey 纳入发版前检查**：`node --test tests/e2e/journey-zvec-engine-array-field.mjs` 可直接跑（有 key 时全跑，无 key 时 B 组与 A5-A7 自动跳过）。