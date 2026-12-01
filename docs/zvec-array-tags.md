# zvec 数组标签字段

> 面向：要改 `src/zvec-engine/` 或用 tag 做过滤的开发者
> 上游验证：`CodeWikiHub/kisearch/requirements/aux-vector-to-local-match/demo/verify/`（6 脚本 / 47 断言）
> 引擎版本：`@zvec/zvec@0.8.0` + `@zvec/bindings-linux-x64`（2026-12-01 复核）
> ⚠️ 动手前先读 [§4 迁移](#四迁移必须重建索引) —— 字段类型改不了，只能重建索引。

本文记录 zvec 数组标量字段（`ARRAY_STRING`）与包含式过滤的真实行为。**官方文档没有写过滤语法**（README 只有一句"structured filters"，`filter` 类型就是裸 `string`），以下语法均来自实测。

---

## 一、能做什么

把"一个标签"换成"一组标签"，存成同一个向量文档的数组字段：

```text
旧： content + tag='api'        → docId A
     content + tag='decision'   → docId B      （同内容两个 doc）
新： content + tags=['api','decision']          （一个 doc）
```

收益：同一内容多标签不再重复写向量，`ai-docs` 实测从 39464 条降到 21601 条（-45%，数据源见 `verify-report.md:161`）。

---

## 二、过滤语法（实测）

zvec 的 `filter` 是一个字符串，类型定义里只有 `filter?: string`，**没有任何语法说明**。真实语法是从原生库二进制逆出来的：

```bash
strings node_modules/@zvec/bindings-linux-x64/zvec_node_binding.node | grep -i contain
# → CONTAIN_ALL / CONTAIN_ANY
```

### 2.1 可用写法

```sql
tags CONTAIN_ANY ('api')                     -- 含 api
tags CONTAIN_ANY ('api','采集下发')           -- 含任一（OR 语义）
tags CONTAIN_ALL ('api','decision')          -- 同时含两者（AND 语义）
tags NOT CONTAIN_ANY ('aux')                 -- 不含 aux（★ 否定只能写后缀式）
tags NOT CONTAIN_ALL ('api','aux')           -- 不同时含两者
scope = 's1' AND tags CONTAIN_ANY ('api')    -- 与普通字段组合正常
(scope='s1' OR scope='s2') AND tags CONTAIN_ANY ('api','x')
```

补充实测：运算符**大小写不敏感**（`contain_any` / `Contain_Any` 均可）；值列表的括号**不能省**（`tags CONTAIN_ANY 'api'` 报 `missing ')'`）。

### 2.2 无效写法（都试过，全部报错）

| 写法 | 报错 |
|------|------|
| `tags ANY 'api'` | syntax error at `tagsANY` |
| `tags CONTAINS 'api'` | syntax error at `tagsCONTAINS` |
| `contains(tags,'api')` | syntax error，期望比较符 |
| `array_contains(tags,'api')` | 同上 |
| `'api' IN tags` | syntax error at `INtags` |
| `tags = 'api'` | `Contain_* rel expr only works with array data type` |
| `tags != ''` | 同上（`=` / `!=` 都走 contain 分支，然后抱怨类型不对） |
| `tags LIKE '%api%'` | `filter to data type is not supported` |
| `NOT tags CONTAIN_ANY(..)` | syntax error at `NOTtags` |
| `NOT (tags CONTAIN_ANY(..))` | syntax error，期望 `)` 或 `,` |
| `!(tags CONTAIN_ANY(..))` | lexer error at `!(` |
| `tags CONTAIN_ANY (1)` | `field type and value type not match`（值必须是字符串） |

**两条反直觉的地方**：

1. 数组字段不能用 `=` / `!=` 比较，连 `tags != ''` 都会报错
2. 否定不是前缀 `NOT`，而是**后缀** `tags NOT CONTAIN_ANY(...)`

---

## 三、必须遵守的两条约束

### 3.1 数组字段必须恒写，空值写 `[]`

> **前提**：以下"省略字段"一行只在字段声明了 `nullable: true` 时成立。`nullable` 默认为 `false`，此时**省略该字段的文档根本写不进去**（`field[tags] is required but not provided`）——不是漏召回，是数据进不了库。
>
> 项目 `schema/builder.ts:71` 对所有标量字段硬编码了 `nullable: true`，所以下表成立；按本文自建库时别忘了这一项。

| 写入 | 读回 | `CONTAIN_ANY` | `NOT CONTAIN_ANY` |
|------|------|--------------|------------------|
| `tags: []` | `[]`（Array） | 不命中 ✅ | **命中** ✅ |
| `tags: ['']` | `['']`（Array） | 不命中 ✅ | **命中** ✅ |
| 不写 `tags` 字段 | `undefined` | 不命中 ✅ | **不命中** ❌ |
| `tags: null` | **写入被拒**（`Expected scalar field[tags] to be an array`） | — | — |

实测（6 条文档：`['api','decision']` / `['api']` / `['aux']` / `[]` / `['']` / 省略字段）：`tags NOT CONTAIN_ANY ('aux')` 返回 **4 条**，只有省略字段那条被漏掉。

**后果**：任何"排除某些标签"的过滤，都会静默漏掉没有写数组字段的文档。

本项目里正好踩这个点：`delete-relation.ts:667` 和 `visibility-index.ts:305` 都依赖"按 tag 白名单反查内容向量"做删除兜底。漏召回会表现为"删除返回 N 条但无匹配"，向量删不干净。

**落法**：写入侧兜底，不要依赖调用方传对。

```ts
// vector-client.ts 的 vectorStore / vectorBulkStore
const tags = params.tags ?? [];        // ✅ 恒写空数组
// 不要写成：
// const tags = params.tags;           // ❌ undefined 会导致 NOT 过滤漏掉这行
```

`null` 必须在进入引擎前就转成 `[]`——引擎会在写入时直接抛错，不是静默忽略。

**`upsert` 尤其危险**：`nullable: true` 下 `upsert` 省略该字段**不报错，而是静默清空**（`insert` 同 id 会报 `ZVEC_ALREADY_EXISTS`，但 `upsert` 直接覆盖）：

| 操作 | 省略 `tags` 的结果 |
|------|---------------------|
| `insertSync` | `nullable:false` → 报错拒写；`nullable:true` → 新文档，读回 `undefined` |
| `upsertSync` | `nullable:false` → 报错；`nullable:true` → **tags 被清空**（实测 `['api']` → `[]`） |
| `updateSync` | 保持原值（未提供的字段不动） |

项目写路径走的是 `upsert`（`vector-client.ts:1295`），所以这里必须靠 `?? []` 兜底，否则一次漏传就把已有标签抹掉。

### 3.2 单次过滤值上限 32 个

```text
CONTAIN_ANY(32 个值)  → ✅
CONTAIN_ANY(33 个值)  → ❌ "Contain_* rel expr only support list size no more than 32"
```

`CONTAIN_ALL` 同样受限 32 个。

分批可行：

```sql
-- 40 个值拆 2 批，OR 连接
(tags CONTAIN_ANY ('t0',...,'t19')) OR (tags CONTAIN_ANY ('t20',...,'t39'))
```

实测长度（不是估算）：

| 场景 | 批数 | 表达式长度 | 结果 |
|------|------|-----------|------|
| 40 个标签（2 批 × 20） | 2 | 274 字符 | ✅ |
| 226 个标签（monitor-memory 实测值） | 8 | **2338 字符** | ✅ 正常返回 |

表达式长度本身不是瓶颈：单文档写 1000 个标签、单个标签值 4096 字符，均正常。

**落法**：分批逻辑放在 `filter/compiler.ts` 内部，对调用方透明。`buildScopeTagFilter` 只负责给出 `{ field, op: 'contain_any', values: string[] }`，切批由编译器做。

---

## 四、迁移必须重建索引

**这是最容易低估的一条**：zvec 的 schema 变更 API 对字符串类字段全部不可用，存量 `tag: STRING` 的库**无法原地改成** `ARRAY_STRING`。

实测（0.8.0）：

| 操作 | 结果 |
|------|------|
| `alterColumnSync` STRING → ARRAY_STRING | ❌ `this operation requires a numeric field; field[tag] has type STRING` |
| `dropColumnSync('tag')` | ❌ 同上 |
| `addColumnSync` 新增 ARRAY_STRING | ❌ 同上（新增 INT64 成功，STRING/ARRAY_STRING 失败） |
| `createIndexSync` 给已有 ARRAY_STRING 建 INVERT | ✅ 可用 |

只改代码、不重建的后果（用项目真实 hybrid schema 验证）：

```text
旧库(tag=STRING) + 新代码写入数组  → Expected scalar field[tag] to be a string
旧库(tag=STRING) + 新代码 CONTAIN_ANY → Contain_* rel expr only works with array data type
```

即**存量 scope 升级后既不能写也不能查**，不是"部分降级"。

**落法**：把迁移当作破坏性变更处理——删集合 + 重新导入（`ki scope clear` 后重跑导入，或走 `rebuild-vector`），并在发布说明里写明。旧库读回仍是字符串，无法自动兼容。

---

## 五、项目侧改造清单

zvec 原生支持，但项目自己的封装层不支持。以下 6 处必须一起改，否则编译期或运行期断链。

| 文件 | 现状 | 改动 |
|------|------|------|
| `src/zvec-engine/types.ts:19` | `ScalarValue = string \| number \| boolean` | 加 `string[]` |
| `src/zvec-engine/types.ts:25` | `dataType: 'STRING' \| 'BOOL' \| ...`（8 种） | 加 `'ARRAY_STRING'` |
| `src/zvec-engine/types.ts:95-99` | `Filter` 只有 `== != > < >= <=` | 加 `{ field, op: 'contain_any' \| 'contain_all', values: string[] }` |
| `src/zvec-engine/schema/builder.ts:27-36` | `SCALAR_DATA_TYPE_MAP` 8 项 | 加 `ARRAY_STRING: ZVecDataType.ARRAY_STRING` |
| `src/zvec-engine/filter/compiler.ts:76-77` | 一律编译成 `field <op> value` | 新增 contain 分支 + 32 值分批 |
| `src/zvec-engine/filter/compiler.ts:80-92` | `validateValue` 拒绝非标量 | 允许 `string[]`；拒绝 `null`/`undefined` 元素 |

配套：

- `src/zvec-engine/schema/validator.ts` 加数组类型校验（open 时的 `schemaAssert` 也会比 `dataType`，见 `validator.ts:165`，旧库此处会直接不匹配）
- `src/lib/vector-client.ts:633` 的 `COLLECTION_SCALAR_FIELDS` 把 `TAG_FIELD` 的 `dataType` 从 `STRING` 改成 `ARRAY_STRING`
- `src/lib/vector-client.ts:1586` 的 `buildScopeTagFilter` 从"单值等号 or 链"改成"一次 contain_any"
- `src/lib/vector-client.ts` 读路径的 `String(d.fields[TAG_FIELD])` 要改成数组处理（见 §6.2）

**风险**：`src/zvec-engine/` 有 130 个测试用例（`npm run test:zvec-engine`）。改 `ScalarValue` 会波及所有使用点（`types.ts:83` 的 `fields?: Record<string, ScalarValue>`），必须跑全量回归。

---

## 六、现存缺陷（改之前先知道）

以下三条都是**当前代码就有**的问题，不是数组改造引入的，但改造时会撞上。

### 6.1 `Filter` 的 `not` 分支是死代码

`compiler.ts:64` 把 `{ not: ... }` 编译成前缀式 `NOT (...)`，而引擎只认后缀式否定。实测：

```text
NOT (tag = 'A')                      → syntax error: extraneous input ')' expecting <EOF>
NOT (scope = 's2')                   → 同上（标量字段同样不支持前缀 NOT）
(scope = 's1') AND (NOT (tag='a'))   → 同上
```

`test/zvec-engine-filter.test.mjs:87` 只断定了字符串输出 `"NOT (tag = 'A')"`，从未在真实引擎上执行过。当前业务代码没有构造 `not`（全仓仅 `types.ts:99` 一处定义），所以尚未暴露——**但任何调用都必然抛错**。

改造时：要么删掉 `not` 分支，要么把它降级成 `field != value`（仅适用于单条件、且字段非数组）。

### 6.2 读路径把数组 `String()` 拼接

`vector-client.ts` 有 5 处按 `String(...)` 取 `TAG_FIELD`（1168 / 1244 / 1710 / 1797 / 1876），其中前 4 处是内联 `String(d.fields[TAG_FIELD])`，1876 处是 `const raw = d.fields[TAG_FIELD]` 后接 `String(raw)`。字段变成数组后：

```ts
String(['api'])            // → "api"          （单标签恰好正确）
String(['api','decision']) // → "api,decision" （多标签静默产出错误值）
```

后果是静默数据污染：`vectorListTags`（`vector-client.ts:1876`）会把 `"api,decision"` 当成一个独立标签计数、排序、展示。必须改成按数组逐个展开。

### 6.3 `renderValue` 的反斜杠转义与引擎不一致

`compiler.ts:97` 对所有值做 `replace(/\\/g, '\\\\')`，但引擎里**反斜杠不是转义字符**，只有 `\'` 有特殊含义：

```text
值 C:\path\doc  →  filter 'C:\path\doc'    ✅ 命中
                →  filter 'C:\\path\\doc'   ❌ 查不到（compiler 当前输出）
```

后果：任何含反斜杠的 tag / 标量值都查不到。

**落法**：`renderValue` 只转义 `'`、不要动反斜杠——实测这样能让含反斜杠的常规值（`C:\path\doc`）正常命中。

但**有两类值无论怎么写都表达不出来**，只能在写入侧拦截或规范化：

| 值形态 | 示例 | 结果 |
|--------|------|------|
| 反斜杠紧邻单引号 | `a\'b` | lexer error（转义后 `\'` 被当成引号转义，值本身的反斜杠丢失） |
| 以反斜杠结尾 | `x\` | `'x\'` lexer error；`'x\\'` 不命中 |

若 tag 可能来自外部输入，写入前应拒绝或替换这两类形态，否则会产生"写进去却查不出来"的孤儿数据。

---

## 七、验证代码

原型在 `CodeWikiHub/kisearch/requirements/aux-vector-to-local-match/demo/verify/`，逐轮递进：

| 脚本 | 目的 | 断言 |
|------|------|------|
| `probe.mjs` | 盲试 SQL 风格语法（从报错里挖到 `Contain_*` 线索） | 13 |
| `probe2.mjs` | 用 `CONTAIN_ANY/ALL` 确认核心能力 | 8 |
| `probe3.mjs` | NOT / 纯标量过滤 / `deleteByFilter` | 7 |
| `probe4.mjs` | 否定语法收尾 + 组合场景 | 7 |
| `probe5.mjs` | 32 值上限 + 分批 | 5 |
| `probe6.mjs` | 空值三态 | 7 |

完整结论见同目录 `verify-report.md`。

重跑任意一轮：

```bash
node CodeWikiHub/kisearch/requirements/aux-vector-to-local-match/demo/verify/probe2.mjs
```

这些脚本是需求期产物，依附于 `aux-vector-to-local-match` 需求目录，不要当临时文件删——§8 的升级复跑依赖它们。

---

## 八、升级注意

过滤语法是**逆出来的，不是官方契约**。升级 `@zvec/zvec` 时必须复跑原型：

```bash
D=CodeWikiHub/kisearch/requirements/aux-vector-to-local-match/demo/verify
node $D/probe2.mjs   # 语法是否还在
node $D/probe6.mjs   # 空值语义是否变
```

同时复核 §4 的 migration 限制是否仍存在（`alterColumnSync` 对字符串字段是否恢复支持）——若上游修了，重建索引这一步就能省掉。

如果上游改了语法，`compiler.ts` 是唯一需要改的地方（所有过滤都经过它编译）。