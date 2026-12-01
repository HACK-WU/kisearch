# E2E Journey：zvec-engine 数组字段改造后的真实链路验收

> requirement_ref: REQ-20261201-001（`CodeWikiHub/kisearch/requirements/zvec-engine-array-field/`）
> 环境：本地 CLI（真实向量引擎 + 真实 SiliconFlow embedding，`SILICONFLOW_API_KEY` 已配置）
> 凭证：无（本地 CLI，无 token）；embedding key 由 env 注入，源码零秘钥
> 前置：`npm run build:zvec-engine` 已执行（下游从 `dist/` 导入）

## 验收目标（两条独立链路）

本改造只动 `src/zvec-engine/`，但有**两类**真实消费方必须分别验证：

| 链路 | 内容 | 为什么必须走 e2e |
|---|---|---|
| **A. 回归链路** | 现有 `ki` CLI（`tag list` / `doc list` / `search` / `store`）在**旧 schema（`tag: STRING` + `==` 过滤）** 下行为不变 | 单测只覆盖引擎 API；`vector-client.ts` 的真实调用链（`buildScopeTagFilter` / `String(fields[TAG_FIELD])`）没被任何单测覆盖。类型宽化后若这层坏了，单测全绿也发现不了 |
| **B. 新能力链路** | `ARRAY_STRING` + `contain_any` 在**真实 embedding 库**上端到端可用（建库 → 写入 → 读回 → 过滤 → 删除） | 单测用 mock embedding；真实 provider 的写入/回读路径（含 worker 线程序列化）需真跑一次 |

## Steps

| id | type | name | depends_on | produces | assert 要点 |
|----|------|------|------------|----------|-------------|
| preflight | cli | 确认 dist 已重建且含新能力 | - | dist_ok | `dist/zvec-engine/filter/compiler.js` 含 `CONTAIN_ANY` |
| A1_scope_list | cli | `ki scope list` 读取现有 scope 清单 | preflight | scope_count | 命令退出码 0、输出含 228 个 scope 表头 |
| A2_tag_list | cli | `ki tag list -s ai-docs` 真实库 tag 枚举 | A1_scope_list | tags_aidocs | 退出码 0、返回 tag 数组、含 `ki-search` 且计数 > 0 |
| A3_doc_list | cli | `ki doc list -s ai-docs` 向量文档列举 | A2_tag_list | doc_sample | 退出码 0、返回文档、每条含 `tag` 字段且为**字符串**（未被宽化成数组影响） |
| A4_search | cli | `ki search "知识库" -s ai-docs` 真实语义检索 | A3_doc_list | hit_count | 退出码 0、返回命中、`score` 为数字、`tag` 为字符串 |
| B1_create | cli | 建临时 scope `e2e-arr-<ts>`（真实引擎建库） | preflight | test_scope | 建库成功，collection schema 可读 |
| B2_store | cli | `ki store` 写入真实内容（触发真实 embedding） | B1_create | doc_id | 写入 ok、docCount=1 |
| B3_search_self | cli | 自检索刚写入的内容 | B2_store | - | 命中自己、score ≈ 1 |
| B4_doc_list | cli | `ki doc list` 读回字段 | B3_search_self | - | 字段完整（tag/scope/group/content 未丢失） |
| B5_contain_any | api | 直接用 dist 引擎在**同一真实库**上跑 `contain_any` | B2_store | - | 命中、数组字段读回 `['a','b']` |
| B6_not_contain | api | `not_contain_any` 反向过滤 | B5_contain_any | - | `tags: []` 文档命中，含目标标签的不命中 |
| B7_delete | api | `listIds(contain_any)` + `delete` 两步删除 | B6_not_contain | - | 删除后枚举为空（A9 口径） |
| teardown | teardown | `ki scope delete -s e2e-arr-<ts>` 清理 | - | - | 目录与向量集合均移除；对称清理 |

> A 组是**只读**回归（不修改 `ai-docs`）；B 组在**独立临时 scope** 内产生副作用，由 teardown 对称清理。

## 判定口径

- A 组任何一步失败 → **回归破坏**，改造不可交付（优先级高于 B）。
- B 组失败 → 新能力不可用，同样不可交付。
- teardown 不计入通过率，但必须确认清理成功。