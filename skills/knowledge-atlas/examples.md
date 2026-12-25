# knowledge-atlas 完整示例

以下用真实项目（kisearch 知识索引器）走一遍，展示三个关键环节的实际输出。

---

## 示例 1：确认闸门的实际形态

勘察完一份 Node 项目的代码后，**先停在这里**，不要开始写 IR：

```markdown
## 拟画清单（确认后我开始画）

| # | 分类 | 标题 | 这张图回答什么问题 | 图类型 | 覆盖范围 |
|---|------|------|------------------|--------|---------|
| 1 | 架构总览 | 运行时架构总览 | 谁在调用、谁在处理、数据落在哪 | architecture | 3 个入口 + daemon + 领域服务 + 3 个存储 |
| 2 | 核心链路 | 一次搜索怎么算出结果 | 双通道召回与融合排序 | sequence | 从请求到返回 |
| 3 | 核心链路 | 数据源同步与导入管线 | 从定时触发到可检索经过哪几步 | workflow | 5 个环节 + 失败回滚 |
| 4 | 核心链路 | 为什么删了文档还能搜到 | 三层删除与实删校验 | workflow | 文档/索引/向量三层 |
| 5 | 后台进程 | 后台进程与它们读写的资源 | 没人操作时什么东西在跑 | architecture | 3 个后台进程 |
| 6 | 配置与环境 | 配置项地图 | 想改行为该动哪一段 | tree | 顶层 7 段 + scope 级 4 段 |

**需要你确认三件事**：
1. 分类是否合你的认知习惯（现在四类：架构总览 / 核心链路 / 后台进程 / 配置与环境）
2. 有没有该画但没列的——比如「数据与存储」这类我没有独立成图
3. 有没有可以砍的——6 张里 2、3、4 都是链路，可以只留最关键的 2 张
```

用户回「可以，就这样」→ 才开始阶段 2。用户回「砍掉第 4 张，加一张部署图」→ 更新清单再确认一轮。

---

## 示例 2：一个完整条目

### 图示（architecture，10 节点，主路径一条）

主路径：`Web 控制台 / AI Agent / ki CLI → daemon → 领域服务 → zvec / FTS / kb`，
侧路：`领域服务 ↔ LLM 服务`、`外部数据源 → 领域服务`。

### IR 要点（省略重复字段）

```jsonc
{
  "schema_version": 1,
  "diagram_type": "architecture",
  "meta": { "title": "运行时架构总览", "locale": "zh-CN",
            "output": "overview.architecture.html", "quality_profile": "showcase" },
  "components": [
    { "id": "web",     "type": "frontend", "label": "Web 控制台", "sublabel": "React + Vite",      "pos": [40, 140],  "size": [130, 60] },
    { "id": "agent",   "type": "external", "label": "AI Agent",  "sublabel": "IDE / MCP 客户端",  "pos": [40, 300],  "size": [130, 60] },
    { "id": "cli",     "type": "frontend", "label": "ki CLI",    "sublabel": "bin/ki.mjs",        "pos": [40, 460],  "size": [130, 60] },
    { "id": "daemon",  "type": "backend",  "label": "daemon",    "sublabel": "HTTP :7423",        "pos": [300, 300], "size": [130, 60], "tag": "routing only" },
    { "id": "domain",  "type": "backend",  "label": "领域服务",   "sublabel": "import · query",    "pos": [560, 300], "size": [130, 60] },
    { "id": "zvec",    "type": "database", "label": "zvec 向量库", "sublabel": "dense 检索",       "pos": [880, 140], "size": [130, 60] },
    { "id": "fts",     "type": "database", "label": "FTS 索引",  "sublabel": "全文",              "pos": [880, 300], "size": [130, 60] },
    { "id": "kb",      "type": "database", "label": "kb/ 文件库", "sublabel": "Markdown 源文档",   "pos": [880, 460], "size": [130, 60] }
  ],
  "connections": [
    { "id": "c1", "from": "agent", "to": "daemon", "variant": "emphasis" },
    { "id": "c2", "from": "web",   "to": "daemon", "label": "REST", "labelDx": -58 },
    { "id": "c3", "from": "cli",   "to": "daemon", "label": "RPC" },
    { "id": "c4", "from": "daemon", "to": "domain", "label": "分发" },
    { "id": "c5", "from": "domain", "to": "zvec",  "label": "向量读写" },
    { "id": "c6", "from": "domain", "to": "fts",   "label": "全文索引", "labelDx": 62 },
    { "id": "c7", "from": "domain", "to": "kb",    "label": "落盘" }
  ]
}
```

注意两处细节：`c1` **故意不加标签**（`agent` 的 sublabel 已写明 MCP 客户端，再标"mcp"是冗余）；`c2`/`c6` 的 `labelDx` 是校验回执指出的碰撞修出来的，不是设计时预设的。

### 摘要（96 字）

> 三种入口（Agent、Web、CLI）都汇到同一个 daemon，再由它分发给领域服务；真正的数据只有 kb/ 里的 Markdown，向量和全文索引都是可以重建的派生物。

### 逐条解读

| 论断 | 支撑 |
|---|---|
| **daemon 只做路由** | 鉴权、并发、锁在这里，业务逻辑不在，所以改业务不用动它 |
| **领域服务才是本体** | import / query / relation 都在这里，对应 `src/lib` 下的模块 |
| **两个外部依赖** | LLM 服务与外部数据源是仅有的出网口，其余全在本机 |
| **索引不是原始数据** | zvec 与 FTS 删掉都能从 kb/ 重建，kb/ 才是不能丢的 |

### 代码位置

```
src/lib/mcp-http-api.ts   daemon 的路由与鉴权
src/lib/import.ts         导入管线
src/lib/scope.ts          kb/ 的目录解析
```

---

## 示例 3：校验回执怎么改（真实两轮）

**第一轮报错**

```
composition/label-route-clearance: label "REST" on connections[1] is 0px from
connections[0] segment 1 [245,130] -> [245,316]
```

**错误改法**：把 `REST` 往上挪 20px —— 它仍然压在走廊上，第二轮报同样的错。

**正确改法**：看清走廊在哪一列（x=245），把标签横向挪开（`labelDx: -58`），一次只动这一处。

**第二轮报错**

```
composition/desktop-readability: viewBox 1180 → 7px 文字投影成 5.5px < 6px
```

**错误改法**：把字号调小或删掉部分参与者（信息就丢了）。

**正确改法**：`viewBox[0]` 压到 1080，让 `column_fit: "spread"` 自己重新分配列距。

---

## 示例 4：一条不合格的解读（对照）

```markdown
❌ 这张图展示了系统架构，我们可以看到多个组件之间的调用关系，
   daemon 连接了 Web、Agent 和 CLI，领域服务连接了向量库、全文索引和文件库。
```

问题：全是**图面的朗读**，读者看完图已经知道；没有一条是"看完才知道为什么"的信息。

改成：

```markdown
✅ daemon 只做路由（改业务不用动它）；索引是派生物，删掉能从 kb/ 重建；
   出网口只有 LLM 与外部数据源两个。
```
