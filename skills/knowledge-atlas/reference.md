# knowledge-atlas 参考细则

## 1. 四种常用图的 IR 骨架

只给形状与关键约束，字段全表以 archify 的 `schemas/*.schema.json` 为准。

### 1.1 architecture（组件与边界）

```json
{
  "schema_version": 1,
  "diagram_type": "architecture",
  "meta": { "title": "…", "locale": "zh-CN", "output": "x.html", "quality_profile": "showcase" },
  "components": [
    { "id": "daemon", "type": "backend", "label": "daemon", "sublabel": "HTTP :7423",
      "pos": [300, 300], "size": [130, 60], "tag": "routing only" }
  ],
  "connections": [
    { "id": "c1", "from": "agent", "to": "daemon", "label": "MCP", "variant": "emphasis" }
  ],
  "cards": [
    { "dot": "emerald", "title": "…", "items": ["…", "…"] }
  ]
}
```

- `type` 可选：`frontend` / `backend` / `database` / `cloud` / `security` / `messagebus` / `external`
- `variant` 可选：`default` / `emphasis`（主路径）/ `security` / `dashed`（次要）
- **布局速查**：列间距 260–320，行间距 160，节点 `[130, 60]`；整体走 4 列 × 2–3 行的宽扁构图
- 连接标签只在**两端看不出来**时加；sublabel 已经写明协议就别重复

### 1.2 sequence（调用链）

```json
{
  "schema_version": 1,
  "diagram_type": "sequence",
  "meta": { "title": "…", "locale": "zh-CN", "output": "x.html",
            "viewBox": [1080, 680], "column_fit": "spread", "quality_profile": "showcase" },
  "participants": [
    { "id": "client", "type": "external", "label": "调用方", "sublabel": "Agent / CLI" }
  ],
  "segments": [ { "from": 150, "to": 268, "label": "查询理解" } ],
  "messages": [
    { "id": "m1", "from": "client", "to": "daemon", "y": 160, "label": "ki_search(...)", "variant": "emphasis" }
  ],
  "activations": [ { "participant": "daemon", "from": 156, "to": 510, "type": "backend" } ],
  "cards": []
}
```

- `y` 逐条递增 26–30，`from`/`to` 是 participant id
- 返回消息用 `variant: "return"`
- **`viewBox[0]` 不要超过 1085**，否则文字投影不足 6px 被拒；参与者多时靠 `column_fit: "spread"` 撑开
- `viewBox[1]` 要留出图例空间（内容底部 + 约 100）

### 1.3 workflow（有角色分工的流程）

```json
{
  "schema_version": 1,
  "diagram_type": "workflow",
  "meta": { "title": "…", "locale": "zh-CN", "output": "x.html", "quality_profile": "showcase" },
  "lanes": [ { "id": "scheduler", "label": "调度" },
             { "id": "exceptions", "label": "异常", "variant": "exception" } ],
  "phases": [ { "id": "acquire", "label": "获取", "fromCol": 0, "toCol": 2 } ],
  "mainPath": ["trigger", "fetch", "scan"],
  "nodes": [ { "id": "trigger", "lane": "scheduler", "col": 0, "type": "backend",
               "label": "定时触发", "sublabel": "schedule.enabled" } ],
  "edges": [ { "from": "trigger", "to": "fetch" },
             { "from": "scan", "to": "fail", "variant": "security", "role": "error",
               "route": "drop", "fromSide": "bottom", "toSide": "top" } ],
  "cards": []
}
```

- **列上限 6（0–5）**，超了必须合并节点
- **同泳道不要放相邻列的节点**——v1 固定布局下列中心距约 80px，节点宽 90+ 必重叠。最省事的解法是**每个环节给独立泳道**
- 跨行连接用 `route: "drop"` + `fromSide/toSide`，否则容易横穿中间节点
- 异常/回滚节点放 `variant: "exception"` 的泳道

### 1.4 tree（层级拆解）

```json
{
  "schema_version": 1,
  "diagram_type": "tree",
  "meta": { "title": "…", "locale": "zh-CN", "output": "x.html", "quality_profile": "showcase" },
  "layout": { "direction": "down" },
  "nodes": [
    { "id": "root", "label": "config.json", "sublabel": "唯一配置入口" },
    { "id": "llm", "label": "llm", "parent": "root", "sublabel": "对话与分析所用模型" }
  ]
}
```

- 只有单父层级；多父依赖图改用 `architecture`
- 深层分支用 `collapsed: true` 先折叠
- 子节点 ≤12 个，超了就是没归纳

---

## 2. 校验回执怎么处理

### 2.1 处理顺序（不可打乱）

```
读 code → 找 subject（哪个对象出错）→ 只改这一处 → 重跑校验
```

**一次只改一处。** 同时改三处，下次通过也不知道是哪处修对的；下次失败也不知道是哪处修坏的。

### 2.2 常见 code 与对应动作

| code | 含义 | 动作 |
|---|---|---|
| `layout/constraint` | 标签压组件 / 组件重叠 | 按提示调 `labelDx`/`labelDy` 或挪 `pos` |
| `composition/label-route-clearance` | 标签压在别的连线上 | 平移标签；平移会压组件时同时避让两者 |
| `layout/boundary-encloses-non-member` | 边界框里混进非成员 | 把非成员挪出框，或删 boundary |
| `workflow/column-capacity` | 同泳道相邻列节点重叠 | 换泳道，或减列 |
| `composition/desktop-readability` | 文字投影过小 | 压窄 `viewBox` 宽，不要缩字号 |
| `schema/maximum` | 字段超限（如 col > 5） | 改结构，不是改数值 |
| `delivery/lock-stale` | 上次失败留下锁 | 清 `.archify-delivery-lock.json` 与 `*.delivery-pending.json` |

### 2.3 止损线

**连续两轮错误数没有下降 → 停下**，把未解的诊断如实报给用户，并给出建议（砍内容 / 换图类型 / 降为 standard）。

不要：改字号、加 `overflow:hidden`、删掉真实语义标签来"通过"校验。这些是作弊，图会变得不可信。

---

## 3. 分类设计细则

### 3.1 三个测试

1. **名词测试**：分类名必须是名词短语（"核心链路"✓，"处理各种请求"✗）
2. **提问测试**：能补全「我想知道____」，且这是读者真会问的（"我想知道后台在跑什么"✓）
3. **穷举测试**：新出现一张图，能一眼决定它归哪类（决定不了说明分类有重叠）

### 3.2 常见分类病

| 病 | 症状 | 改法 |
|---|---|---|
| 目录病 | 分类名是 `src` / `lib` / `api` | 按读者的问题重分 |
| 大杂烩 | 有一类叫"其他"或"杂项" | 拆或并，别留垃圾桶 |
| 过细 | 8 个以上分类，每类 1 张 | 合并到 3–5 类 |
| 重叠 | "核心链路"和"业务流程"并存 | 按"一次操作 vs 一个角色"切 |

### 3.3 与知识库 Group 的关系

知识库的 Group 树是**文档的组织方式**，本 skill 的分类是**认知的组织方式**，两者**不要求一致**。默认独立维护；只有当两者天然一致（例如库本身就是按认知分层建的）时才复用。

---

## 4. 文字三件套写法

### 4.1 摘要

模板：`<这张图讲什么> —— <结论>`。60–120 字。

```
✅ 三种入口都汇到同一个 daemon，再由它分发给领域服务；真正的数据只有 kb/ 里的
   Markdown，向量和全文索引都是可以重建的派生物。

❌ 本图展示了系统的整体架构，包含多个核心组件及其相互关系，体现了清晰的分层设计。
```

差别：前者给了**结论**（什么是原始数据），后者只是描述"我画了张图"。

### 4.2 逐条解读

每条 = **一个论断**（加粗）+ **一句支撑**（为什么/有什么用）。

```
✅ **索引不是原始数据**　删掉 zvec 与 FTS 都能从 kb/ 重建，kb/ 才是不能丢的。
✅ **唯一的出网点**　只有查询向量化会调用外部 embedding，检索与融合全在本机。
❌ **有 6 个组件**　分别是 daemon、领域服务、zvec、FTS、kb、外部数据源。
```

三个来源优先级：反直觉的 > 故障定位的 > 设计取舍的。

### 4.3 代码位置

写**读者能直接打开**的路径，一条对应一个论断：

```
src/lib/mcp-http-api.ts    ← daemon 的路由与鉴权
src/lib/import.ts          ← 导入管线
src/lib/doc-delete.ts      ← 三层删除
```

线上环境若读不到某文件，标「未确认」，不要凭印象写路径。

---

## 5. 条目数据结构（本地与线上一致）

```jsonc
{
  "id": "search-path",
  "category": "核心链路",
  "title": "一次搜索是怎么算出结果的",
  "type": "sequence",
  "spec": "diagrams/search.sequence.json",   // 或内联 IR 对象
  "rendered": "diagrams/search.sequence.html",
  "summary": "……60–120 字……",
  "points": [
    { "claim": "先向量化问题", "detail": "整条链路唯一调用外部服务的一步" }
  ],
  "refs": ["src/search.ts", "src/lib/fts-client.ts"],
  "generated": { "at": "2026-11-18", "by": "local | online", "commit": "<sha>" }
}
```

`generated.commit` 不是装饰：代码一变图就可能失真，有 commit 才能判断该不该重画。
