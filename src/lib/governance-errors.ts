/**
 * 知识治理 · 错误码登记表（B0 冻结，之后只增不改）
 *
 * 设计来源：design/S06 §3.5（按子需求分段，防撞码）。
 * 对外契约用**语义字符串**（可 grep、可读）；数值仅作分配与撞码检测用，
 * 不出现在响应体里（见 S06 建议 N1 的取舍）。
 *
 * 新增错误码规则：
 *   1. 先在本表登记，号段必须落在对应子需求的区间内；
 *   2. 不得复用已存在的号；
 *   3. `test/governance-contract.test.ts` 会断言号唯一且区间正确。
 */

export const GOVERNANCE_CODE_NUMBERS = {
  // ── S-01 分类（1000-1099）──
  LIFECYCLE_INVALID: 1001,
  TTL_INVALID: 1002,
  TTL_REQUIRED: 1003,
  EVENT_REQUIRED: 1004,
  LIFECYCLE_ARG_CONFLICT: 1005,
  DATASOURCE_LIFECYCLE_LOCKED: 1006,
  PRESET_NAME_TAKEN: 1007,
  PRESET_BUILTIN: 1008,
  GROUP_DEFAULT_EVENT_UNSUPPORTED: 1009,
  LIFECYCLE_STATE_INVALID: 1010,
  /** 预设档位越界：`LifecyclePreset.kind` 只允许 wiki / temp（event 必须落到具体事件，预设表达不了） */
  PRESET_KIND_INVALID: 1011,
  /**
   * 分类页文档列表的时间窗参数非法（REQ-20261204-002）。
   *
   * 只支持 1h / 6h / 24h / 7d，**不认识就报错**而不是忽略：忽略会让用户以为筛出了
   * 「最近 24 小时的 3 篇」，实际拿到整库 1161 篇 —— 与 `/api/doc/list` 的
   * `BadFilterError('INVALID_SINCE')` 同一口径（那边抛自定义错，这边走治理错误码）。
   */
  INVALID_SINCE: 1012,
  /** 分类页文档列表的「新增/变更」参数非法：只认 new / updated，其余一律 400 */
  INVALID_CHANGE: 1013,
  /**
   * 分类页文档列表的「分类」参数非法：只认 wiki / temp / event，其余一律 400。
   *
   * 与 `INVALID_CHANGE` 同为「不静默降级」：把非法值当"不过滤"会让用户以为点的是事件
   * 却看到整库列表，比直接报错更难察觉。
   */
  INVALID_LIFECYCLE: 1014,
  /** 分类页 `visibility` 参数非法（目前仅支持 `blocked`）：不静默当"不过滤" */
  INVALID_VISIBILITY: 1015,
  /**
   * 删除事件的 `docAction` 非法（REQ-20261207-001）：只认 auto / wiki / trash。
   *
   * 为什么不静默降级成 auto：服务层的强制覆盖分支是 `requested !== 'auto'`，
   * 笔误的 "tras" 会进去、又不等于 'trash' ⇒ 全部按 retain 处理。
   * 用户以为传了 trash、实际一篇都没删，且回执说成功。
   *
   * 原登记 1015 与 `INVALID_VISIBILITY` 撞号（2026-12-15 修正为 1016）。
   */
  INVALID_DOC_ACTION: 1016,

  // ── S-02 事件（1100-1199）──
  EVENT_NOT_FOUND: 1101,
  EVENT_CLOSED: 1102,
  EVENT_NOT_CLOSED: 1103,
  STAGE_NOT_FOUND: 1104,
  STAGE_DISABLED: 1105,
  STAGE_UNCHANGED: 1106,
  STAGE_DELETE_FORBIDDEN: 1107,
  TERMINAL_STAGE_CANNOT_DISABLE: 1108,
  TYPE_NOT_FOUND: 1109,
  TYPE_BUILTIN: 1110,
  TYPE_IN_USE: 1111,
  TYPE_STAGES_TOO_FEW: 1112,
  TYPE_STAGES_TOO_MANY: 1113,
  REVISION_CONFLICT: 1114,
  DOC_ACTION_REQUIRED: 1115,
  EVENT_STAGE_ORPHANED: 1116,
  /** 文档已绑在另一个**未收口**事件上：禁止静默改绑 */
  DOC_BOUND_TO_OTHER_EVENT: 1117,
  /** 单事件关联文档数超上限（MEMBER_LIMIT） */
  EVENT_MEMBER_LIMIT_EXCEEDED: 1118,
  /** `docs` 参数非法（缺失/非数组/元素缺字段）；空数组不算错 */
  EVENT_DOCS_INVALID: 1119,
  /*
   * 1120 / 1121 / 1122 曾用于 `ki_event_delete` 的 `force` + `confirm_title` 后门
   * （强制删除未收口事件）。2026-12-08 用户拍板移除该后门：未收口事件一律不允许删除，
   * 删除判定的语义基础是「关闭后的状态 = 末位阶段的档位」。
   * 码位**不复用**，留给历史日志/错误码字典对齐，避免旧记录被解释成别的含义。
   */
  /**
   * 末位阶段不是「已关闭」（2026-11-26）：阶段链的收口入口被统一，末位固定为该名字。
   * 触发面两条：① 提交的阶段数组末位是别的名字（改名 / 后移）；
   * ② 存量类型尚未迁移却要写阶段链 —— 文案带 `ki event-types migrate` 的出路。
   */
  TERMINAL_STAGE_REQUIRED: 1123,
  /** 删除事件的强制覆盖会推翻用户显式可见性指定（REQ-20261207-001 · #138） */
  EVENT_DELETE_FORCE_CONFLICT: 1124,
  /** 删除预览与执行之间计划已变化（REQ-20261207-001 · #137） */
  EVENT_DELETE_PLAN_STALE: 1125,
  /** 提交记录 origin 与事件已有 origin 不一致（REQ-20261215-003） */
  EVENT_COMMIT_ORIGIN_MISMATCH: 1126,
  /** 提交记录 branch 与事件已有唯一分支不一致（REQ-20261215-003） */
  EVENT_COMMIT_BRANCH_MISMATCH: 1132,
  /** 单事件提交记录数超上限（EVENT_RECORD_LIMITS.COMMIT_MAX_COUNT） */
  EVENT_COMMIT_LIMIT_EXCEEDED: 1127,
  /** 单事件 Issue 数超上限（EVENT_RECORD_LIMITS.ISSUE_MAX_COUNT） */
  EVENT_ISSUE_LIMIT_EXCEEDED: 1128,
  /** Issue 不存在 / 已删除 */
  EVENT_ISSUE_NOT_FOUND: 1129,
  /** Issue 置为已拒绝时缺少非空 rejectReason */
  EVENT_ISSUE_REJECT_REASON_REQUIRED: 1130,
  /** 提交记录 / Issue 入参非法（必填缺失、超长、字段组合非法等，REQ-20261215-003） */
  EVENT_RECORD_INVALID: 1131,
  /** 事件有提交记录但锚点提交缺 hash / hash 非法（工作区扩展，REQ-20261215-003） */
  EVENT_WORKSPACE_COMMIT_MISSING: 1133,
  /** 无可用配置代码根 / 无 remote 匹配事件 origin（工作区扩展） */
  EVENT_WORKSPACE_REPO_NOT_FOUND: 1134,
  /** 事件分支非法或本地 / 远端均不存在（工作区扩展） */
  EVENT_WORKSPACE_BRANCH_NOT_FOUND: 1135,
  /** 锚点 commit 不存在或不在事件分支历史上（工作区扩展） */
  EVENT_WORKSPACE_COMMIT_NOT_FOUND: 1136,
  /** 工作区 fetch 远端失败（工作区扩展） */
  EVENT_WORKSPACE_FETCH_FAILED: 1137,
  /** 工作树创建 / 子目录映射校验失败（工作区扩展） */
  EVENT_WORKSPACE_CREATE_FAILED: 1138,
  /** 工作区准备锁被占用（工作区扩展） */
  EVENT_WORKSPACE_BUSY: 1139,
  /** git 不可执行（工作区扩展） */
  EVENT_WORKSPACE_GIT_UNAVAILABLE: 1140,
  /** 已有工作区切换到新提交失败且原地重建仍失败（工作区扩展） */
  EVENT_WORKSPACE_UPDATE_FAILED: 1141,
  /** 提交记录不存在 / 已删除（REQ-20261215-003 · v6 提交记录可删除） */
  EVENT_COMMIT_NOT_FOUND: 1142,
  /** 事件已收口（含已终止），不能再终止（REQ-20261217-004） */
  EVENT_NOT_TERMINATABLE: 1143,
  /** 事件未处于「已终止」状态，不能执行继续事件（REQ-20261217-004） */
  EVENT_NOT_TERMINATED: 1144,
  /** 事件已终止：不能走「重新打开」（会回退到首阶段），请用「继续事件」（REQ-20261217-004） */
  EVENT_TERMINATED: 1145,
  /** 事件作用域工具入参 eventId 未命中本轮引用事件 / 多事件缺 eventId（REQ-20261217-003） */
  EVENT_CHAT_SCOPE_INVALID: 1146,
  /** 批量操作 action 非法或 items 形状非法（REQ-20261228-002） */
  EVENT_BATCH_INVALID: 1147,
  /** 事件类型 archiveAfterDays 非法（须为 1~365 整数或 null，REQ-20261228-002） */
  ARCHIVE_DAYS_INVALID: 1148,
  /** 事件列表 status 筛选参数非法（REQ-20261228-002） */
  EVENT_STATUS_INVALID: 1149,
  /** 事件归档参数非法（archived 必须为 boolean，REQ-20261228-002） */
  EVENT_ARCHIVE_INVALID: 1150,
  /** 事件任务计划：参数 / 结构 / 规则校验失败（事件 #26） */
  EVENT_PLAN_INVALID: 1151,
  /** 事件任务计划：baseRevision 与当前 planRevision 不符（事件 #26） */
  EVENT_PLAN_REVISION_CONFLICT: 1152,
  /** 事件变更记录文件损坏 / 结构无效（REQ-20261230-004） */
  EVENT_CHANGE_INVALID: 1153,

  // ── S-03 可见性（1200-1299）──
  VISIBILITY_INVALID: 1201,
  VISIBILITY_PARTIAL: 1202,
  /**
   * 文档已被显式屏蔽（REQ-20261210-002）：禁止同名覆盖写入。
   * 屏蔽文档仍占 group + relation 名，直接覆盖会静默继承 hidden；
   * 解除只在 Web「分类」页由人工执行。
   */
  DOC_BLOCKED: 1203,

  // ── S-04 回收站（1300-1399）──
  TRASH_WRITE_FAILED: 1301,
  TRASH_NOT_FOUND: 1302,
  RESTORE_NAME_CONFLICT: 1303,
  RESTORE_REBUILD_FAILED: 1304,
  EMPTY_SELECTION: 1305,
  PURGE_CONFIRM_MISMATCH: 1306,
  TRASH_SETTINGS_INVALID: 1307,
  /** 快照拿不到正文：进站会得到空文档，必须中止删除（fail-closed） */
  TRASH_CONTENT_MISSING: 1308,
  /** `dirName` 不是单段目录名（含 `/`、`\`、`..`）：可把路径搬出 `.trash/`（事件 #80） */
  TRASH_BAD_DIRNAME: 1309,
  /** `group` 路径非法（绝对路径 / 含 `.` `..` / 空段）：请求错误，与"条目损坏"区分 */
  TRASH_BAD_GROUP: 1310,
  /** 组条目没有单篇正文：读正文接口只服务文档条目 */
  TRASH_GROUP_NO_CONTENT: 1311,
  /**
   * 条目快照坏掉：正文缺失时恢复只会写出空文档，故 fail-closed（事件 #81）。
   * 与 1302 TRASH_NOT_FOUND 区分：条目还在，只是救不回来，用户该做的是彻底删除。
   */
  TRASH_CORRUPTED: 1312,

  // ── S-05 参考文档（1400-1499）──
  REF_ALREADY_ASSOCIATED: 1401,
  REF_ALREADY_ADDED: 1402,
  REF_NOT_FOUND: 1403,
  SEARCH_UNAVAILABLE: 1404,
  /** 参考文档条数超上限：此前误用 `REF_ALREADY_ADDED` 表达，语义错（不是"重复加入"） */
  REF_LIMIT_EXCEEDED: 1405,
  /** refs/search 收到 query：该路由已收窄为「只出 AI 候选」，手动按名搜索改走 /governance/docs/search */
  REF_SEARCH_QUERY_UNSUPPORTED: 1406,
  /** 跨库引用的范围校验（REQ-20261116-005）：运行期剔除走响应字段，保存配置时才用它报错 */
  FIND_TARGET_NOT_AUTHORIZED: 1407,
  /** 引用的目标文档在源库不存在（防伪造路径写进 refs.json 变成永远解析不到的脏引用） */
  REF_DOC_NOT_FOUND: 1408,
  /** 目标文档被**已收口**事件锁在不可检索阶段：加入后 AI 也永远读不到（未收口则放行） */
  REF_DOC_NOT_SEARCHABLE: 1409,
  /**
   * @deprecated 二期（find-runner）上线后不再返回；保留码位只为老前端 / 老日志能识别。
   * 语义：一期只有 fast 时，收到 `mode:'deep'` 显式拒绝而不是静默按 fast 跑。
   */
  FIND_DEEP_NOT_READY: 1410,
  /** 未知查找模式（不是 fast / deep） */
  FIND_MODE_INVALID: 1411,

  // ── 参考文档上传（REQ-20261118-001，1412-1416）──
  /** 请求里没有文件（`files` 为空或缺失） */
  REF_UPLOAD_NO_FILE: 1412,
  /** 单次文件数超上限（10）：显式拒绝而不是截断（截断会让人以为全传了） */
  REF_UPLOAD_TOO_MANY: 1413,
  /** 逐个文件校验失败（扩展名 / 大小 / 带路径 / 重名 / 图片附件）；`details.files` 给逐条原因 */
  REF_UPLOAD_INVALID_FILE: 1414,
  /** 落点 Group 非法（绝对路径 / `..` / 保留根键 `__root__`） */
  REF_UPLOAD_GROUP_INVALID: 1415,
  /** 请求体无法解析或超过 16MB 上限 */
  REF_UPLOAD_BAD_REQUEST: 1416,
  /** 上传参考文档时的 `visibility` 非法（只认 stage / searchable / hidden） */
  REF_UPLOAD_BAD_VISIBILITY: 1417,
  /** 「＋添加」已有文档时传了 `visibility`：引用不改变被引文档的可见性（A13 红线） */
  REF_VISIBILITY_NOT_ALLOWED: 1418,

  // ── S-03 深度查找门禁与预算（REQ-20261116-005 二期）──
  /** 未配置模型 / 模型不可用 */
  FIND_LLM_UNAVAILABLE: 1420,
  /** 未确认知识库内容外发 */
  FIND_DISCLOSURE_REQUIRED: 1421,
  /** 模型不支持工具调用 */
  FIND_TOOLS_UNSUPPORTED: 1422,
  /** `find.tools` 全关（不空转） */
  FIND_TOOLS_ALL_DISABLED: 1423,
  /** 同一事件已有深度查找在跑（**直接拒绝不复用**：查找是一次性交互） */
  FIND_BUSY: 1424,
  /** 日配额用尽 —— @deprecated 2026-11-18 每日额度取消，本码**不再抛出**（保留仅为码表稳定） */
  FIND_QUOTA_EXCEEDED: 1425,
  /** 硬超时且无候选（有候选时走 200 + `partial`） */
  FIND_TIMEOUT: 1426,
  /** 用户中止（前端已关闭，仅用于把 abort 与超时区分开） */
  FIND_CANCELED: 1427,
  /** 排队等待超过上限（同事件串行；不无限等） */
  FIND_QUEUE_TIMEOUT: 1428,
  /**
   * 查找失败但没有更具体的码（上游模型传输错误、内部异常）。
   *
   * 存在的理由：流式（SSE）分支必须把错误当事件下发，此时 HTTP 状态码已发出（恒 200），
   * 前端只能靠这个字段区分失败类型；把非 `GovernanceError` 的异常原样抛给上层会二次
   * `writeHead`（ERR_HTTP_HEADERS_SENT），实测会让整个 daemon 退出。
   */
  FIND_FAILED: 1429,

  /** 通用 / 传输层（1500-1599）── */
  /** Token 无权访问该 scope（HTTP 层 403；**不复用** DATASOURCE_LIFECYCLE_LOCKED，
   *  否则前端会弹「数据源文档锁」的错误文案） */
  FORBIDDEN_SCOPE: 1501,
  /** 文档不存在（分类变更 / 恢复等按文档定位的操作） */
  DOC_NOT_FOUND: 1502,

  // ── 事件源码分析（REQ-20261113-003 · S-03，1600-1699）──
  ANALYSIS_ALREADY_RUNNING: 1601,
  ANALYSIS_TARGET_NOT_CONFIGURED: 1602,
  ANALYSIS_TARGET_UNREADABLE: 1603,
  ANALYSIS_TOOLS_ALL_DISABLED: 1604,
  ANALYSIS_DISCLOSURE_REQUIRED: 1605,
  ANALYSIS_LLM_UNAVAILABLE: 1606,
  ANALYSIS_TOOLS_UNSUPPORTED: 1607,
  /** 用户主动停止（不是错误，但要能被前端按 code 区分文案） */
  ANALYSIS_CANCELED: 1614,
  /** 追问（B2）：问题为空或超长（4000 字） */
  ANALYSIS_ASK_QUESTION_TOO_LONG: 1615,
  /** 追问：60s 内超过 10 次（与 `ki_ask` 共用窗口） */
  ANALYSIS_ASK_RATE_LIMITED: 1616,
  /** 追问：进程级并发闸已满（与 `ki_ask` 共享，最多 2 个在途） */
  ANALYSIS_ASK_BUSY: 1617,
  /** 追问：硬超时（45s）且未产出任何内容 */
  ANALYSIS_ASK_TIMEOUT: 1618,
  /** 续跑：没有可继续的断点（已过期 / 已完成 / 与当前草稿不是同一次） */
  ANALYSIS_RESUME_UNAVAILABLE: 1621,
  /** 追问（带工具再调查，2026-11-19）：独立限流 6 次/60s·scope 超限 */
  ANALYSIS_FOLLOWUP_RATE_LIMITED: 1619,
  /** 追问：独立并发闸（2）已满 */
  ANALYSIS_FOLLOWUP_BUSY: 1620,
  /** @deprecated 2026-11-18 每日额度取消，本码**不再抛出**（保留仅为码表稳定） */
  ANALYSIS_RATE_LIMITED: 1608,
  ANALYSIS_TARGET_SYNCING: 1609,
  ANALYSIS_DRAFT_NOT_FOUND: 1610,
  ANALYSIS_LOCATION_NOT_FOUND: 1611,
  EVENT_DESCRIPTION_TOO_LONG: 1612,
  ANALYSIS_INTERRUPTED: 1613,
  /** 人工校正保存：任一字段校验失败（结论超长 / 节点超限 / 非法 kind / 非法 ref / 未确认点超限） */
  ANALYSIS_EDIT_INVALID: 1622,
  /** 人工新增的代码位置验真失败（路径不存在 / 行号越界 / 二进制 / 不可读） */
  ANALYSIS_LOCATION_VERIFY_FAILED: 1623,
  /** 外部上传（MCP）传入的 targetDir 与配置解析出的分析根目录不一致：两个基准会让 ref 解析漂移 */
  ANALYSIS_TARGET_OUT_OF_ROOT: 1624,
  /** 外部上传允许剔除无效候选时，剔除后一条有效位置都不剩（无位置的结论无法确认） */
  ANALYSIS_CANDIDATE_ALL_DROPPED: 1625,
  /** 覆盖已有 AI 结论必须显式 `overwrite: true`（防外部上传静默吃掉站内跑批结果） */
  ANALYSIS_DRAFT_EXISTS: 1626,
  /**
   * 追问被用户主动停止（2026-11-24，与 `FIND_CANCELED` 同口径）。
   *
   * 「不是错误，但要能被前端按 code 区分文案」：实际文案由前端给（灰字提示），
   * 这里只保证它不被当成 `ANALYSIS_ASK_TIMEOUT` 显示成"回答超时，请重试"。
   */
  ANALYSIS_ASK_CANCELED: 1627,
  /**
   * 事件「预期效果」超长（2026-11-24）。
   *
   * 不与 `EVENT_DESCRIPTION_TOO_LONG`(1612) 共用：报错文案会把字段名写进去
   * （「事件描述不得超过 4000 字」），共用会让用户在他填的是预期效果时看到「事件描述」，
   * 以为系统记错了字段。
   */
  EVENT_EXPECTED_EFFECT_TOO_LONG: 1628,

  // ── 治理读路径视图聚合（REQ-20261120-001，1700-1799）──
  // ⚠ 不得塞进 1500-1599：契约测试断言「15xx 只放传输层错误」，
  //   往该段加业务码会让 `governance-contract` 直接红。
  /** 治理端点只接受单个 scope：`a,b` 多段没有对应 UI 语义，展开规则也不确定 */
  SCOPE_MULTI_UNSUPPORTED: 1701,
  /** 视图展开后没有任何可用成员（全部被 strict 白名单跳过） */
  VIEW_NO_USABLE_MEMBER: 1702,
  /** 视图没有成员（与 scope-view 的 VIEW_EMPTY 同名，便于前端按 code 分支） */
  VIEW_EMPTY: 1703,
  /** views.json 损坏：读不出视图定义，不能当成「不是视图」继续读 */
  VIEWS_CORRUPT: 1704,
  /** 视图下事件定位需要 `evt_…`：`#N` 是各库独立计数，跨库有歧义 */
  EVENT_SCOPE_REQUIRED: 1705,
  /** 读接口同时传了 scope 与 scopes（语义冲突，不静默取其一） */
  SCOPE_PARAM_CONFLICT: 1706,
  /** scopes 参数为空 / 含非法名 / 含视图名（只接受具体物理库） */
  SCOPE_SELECTION_INVALID: 1707,

  // ── AI 沉淀（REQ-20261208-001，1630-1649；与事件分析同段：都属「事件域 AI 执行」）──
  // ⚠️ 不得塞进 1500-1599（契约测试断言该段只放传输层错误）。
  /** 已有 ready 产物、未显式 `forceOverwrite`：覆盖会整份重写上一版 wiki */
  SINK_FORCE_CONFIRM_REQUIRED: 1630,
  /** 建 sink 库要写 config.yaml：无配置文件 / 只读 / 写失败（fail-loud，不静默） */
  SINK_SCOPE_CONFIG_FAILED: 1631,
  /** `wikiSync.enabled=true` 但解析不出可写目录：配置坏了，不能当「未配置」处理 */
  SINK_SCOPE_NOT_WRITABLE: 1632,
  /** `{原库}-wiki` 已被用户占用且不在 registry：不劫持 */
  SINK_SCOPE_NAME_CONFLICT: 1633,
  /** sink 视图名与已有视图/scope 冲突 */
  SINK_VIEW_CONFLICT: 1634,
  /** `wikiSink.rootDir` 非法（非绝对路径 / 位于 KB 内 / 不可写） */
  SINK_WIKI_ROOT_INVALID: 1635,
  /** 沉淀 wiki 目标名已被其他事件占用：AI 应改名重试 */
  SINK_TARGET_EXISTS: 1636,
  /** 沉淀工具全关：至少要有 1 个可用工具 */
  SINK_TOOLS_ALL_DISABLED: 1637,
  /** 模型未启用工具调用：沉淀必须能读写知识库 */
  SINK_TOOLS_UNSUPPORTED: 1638,
  /** 最终输出 JSON 无法解析（格式重试后仍失败） */
  SINK_OUTPUT_INVALID: 1639,
  /** 决定沉淀但 wiki 没写成功（`wiki.written !== true` 或目标不存在） */
  SINK_WIKI_MISSING: 1640,
  /** 决定跳过却产生了写操作：不静默写库 */
  SINK_DECISION_MISMATCH: 1641,
  /** 僵尸运行（bootId 不同 / 超 120s 仍 running）已标记失败，可重试 */
  SINK_INTERRUPTED: 1642,
  /** 删除请求未带勾选，或计划要求确认 */
  SINK_CONFIRM_REQUIRED: 1643,
  /** 待删除 token 失配：候选已变化，需刷新 */
  SINK_TOKEN_STALE: 1644,
  /** 确认删除时 selected 为空 */
  SINK_SELECTION_EMPTY: 1645,
  /** 无 `knowledge.write` / `ops.write`：不能确认删除 */
  SINK_PERMISSION_DENIED: 1646,
  /** 数据源文档（`isImported`）只读：更新/删除/解绑一律拒绝 */
  SINK_DATA_SOURCE_READONLY: 1647,
  /** 删除执行异常（逐项结果仍返回） */
  SINK_DELETE_FAILED: 1648,
  /** `by=ai-sink` 但 runId 不活跃：关闭后的绑定旁路不成立 */
  SINK_BYPASS_DENIED: 1649,
  /** 写入时 run 已结束（取消/失败后仍有迟到写入） */
  SINK_RUN_NOT_ACTIVE: 1650,
  /** 未配置模型 / 模型不可用 */
  SINK_LLM_UNAVAILABLE: 1651,
  /** 尚未确认知识库内容外发 */
  SINK_DISCLOSURE_REQUIRED: 1652,
  /** 聊天事件工具新建沉淀 wiki 时目标已有同名文档或该事件已有沉淀 wiki（REQ-20261217-003） */
  SINK_WIKI_EXISTS: 1653,
  /** 聊天事件工具自主删除被 provenance 护栏拦截（未读正文 / 手写 wiki / 理由缺证据 / 超量）（REQ-20261217-003） */
  SINK_DELETE_REQUIRES_EVIDENCE: 1654,
  // ── 知识治理 · 记忆（REQ-20261224-004，1400-1499 业务分段）──
  /** 记忆字段校验失败（超限 / 锚点非法 / 关键词超限 / 关联坐标非法） */
  MEMORY_VALIDATION: 1430,
  /** 记忆不存在（或已被删除） */
  MEMORY_NOT_FOUND: 1431,
  /** 普通写入通道携带内置记忆专属标签（P-02） */
  RESERVED_TAG_FORBIDDEN: 1432,
  /** 普通写入通道试图写内置记忆保留组 `__memory__` */
  MEMORY_GROUP_RESERVED: 1433,
  /** 记忆写入或删除失败（底层 KB / 存储写失败） */
  MEMORY_WRITE_FAILED: 1434,
  /** 记忆不可通过通用治理入口改分类 / 删除等（生命周期锁定 wiki） */
  MEMORY_IMMUTABLE: 1435,
  // 记忆删除写入回收站失败（REQ-20261224-004）
  MEMORY_DELETE_FAILED: 1436,
  // 记忆导入压缩包超过体积 / 条目 / 解压上限（2026-12-25）
  MEMORY_ARCHIVE_TOO_LARGE: 1437,
  // ── 知识治理 · 记忆锚点（事件 #28 · T02）──
  /** 锚点名称 / 别名 / 描述 / AI 模式等入参非法 */
  ANCHOR_INVALID: 1438,
  /** 锚点名称或别名在库内已被占用（含改名后保留的旧名别名） */
  NAME_TAKEN: 1439,
  /** 锚点不存在 */
  ANCHOR_NOT_FOUND: 1440,
  /** 策略非法（普通锚点只允许 inherit / 7|30|90 天 / permanent；库默认不可继承） */
  INVALID_POLICY: 1441,
  /** 预演已过期，或预演绑定的对象 / 版本已变化 */
  PREVIEW_STALE: 1442,
  /** 撤销冲突（已撤销 / 已被后续修改 / 不可撤销） */
  UNDO_CONFLICT: 1443,
  /** 去重比对服务不可用（预留码位；当前去重探测失败降级待确认，未抛出） */
  DEDUP_UNAVAILABLE: 1444,
  /** 锚点接口路径存在但 HTTP 方法不支持 */
  ANCHOR_METHOD_NOT_ALLOWED: 1445,
  /** 锚点接口请求体超过大小上限 */
  PAYLOAD_TOO_LARGE: 1446,
} as const;

export type GovernanceErrorCode = keyof typeof GOVERNANCE_CODE_NUMBERS;

/** 该类错误默认的 HTTP 状态码（4xx 一律可对外暴露；5xx 需上层决定是否脱敏） */
/**
 * 错误码 → HTTP 状态（**唯一一张表**）。
 *
 * 历史坑（2026-11-17 真机发现）：`governance-http` 曾另有一份本地 `STATUS_BY_CODE`，
 * 新增错误码时只改这边，接口实际仍返回 400（契约写 409）。两表合并后，
 * 新增码只需改这里。
 */
const HTTP_STATUS: Partial<Record<GovernanceErrorCode, number>> = {
  FORBIDDEN_SCOPE: 403,
  DOC_NOT_FOUND: 404,
  EVENT_NOT_FOUND: 404,
  EVENT_ISSUE_NOT_FOUND: 404,
  EVENT_COMMIT_NOT_FOUND: 404,
  EVENT_WORKSPACE_COMMIT_MISSING: 409,
  EVENT_WORKSPACE_REPO_NOT_FOUND: 409,
  EVENT_WORKSPACE_BRANCH_NOT_FOUND: 409,
  EVENT_WORKSPACE_COMMIT_NOT_FOUND: 409,
  EVENT_WORKSPACE_FETCH_FAILED: 502,
  EVENT_WORKSPACE_CREATE_FAILED: 500,
  EVENT_WORKSPACE_BUSY: 409,
  EVENT_WORKSPACE_GIT_UNAVAILABLE: 500,
  EVENT_WORKSPACE_UPDATE_FAILED: 500,
  TYPE_NOT_FOUND: 404,
  TRASH_NOT_FOUND: 404,
  // 回收站请求参数非法（2026-11-23）：与 404「条目不存在」区分开，前端可据此给"改参数"而非"刷新"
  TRASH_BAD_DIRNAME: 400,
  TRASH_BAD_GROUP: 400,
  TRASH_GROUP_NO_CONTENT: 400,
  /**
   * 409 而非默认 400：请求本身合法（条目存在、参数对），是**数据状态**冲突
   * —— 与 RESTORE_NAME_CONFLICT 同类。未登记时 `httpStatusFor` 会给 400，
   * 前端会把「这条救不回来」误读成「我参数传错了」。
   */
  TRASH_CORRUPTED: 409,
  /**
   * 事件变更记录损坏 / 结构无效（REQ-20261230-004）：请求合法，是**数据状态**问题
   * （文件已保留原件）→ 409，与 TRASH_CORRUPTED 同口径。
   */
  EVENT_CHANGE_INVALID: 409,
  REF_NOT_FOUND: 404,
  FIND_TARGET_NOT_AUTHORIZED: 403,
  REF_DOC_NOT_FOUND: 404,
  REF_DOC_NOT_SEARCHABLE: 409,
  REF_UPLOAD_BAD_VISIBILITY: 400,
  REF_VISIBILITY_NOT_ALLOWED: 400,
  FIND_DEEP_NOT_READY: 400,
  FIND_MODE_INVALID: 400,
  FIND_LLM_UNAVAILABLE: 503,
  FIND_DISCLOSURE_REQUIRED: 409,
  FIND_TOOLS_UNSUPPORTED: 409,
  FIND_TOOLS_ALL_DISABLED: 400,
  FIND_BUSY: 409,
  FIND_QUOTA_EXCEEDED: 429,
  FIND_TIMEOUT: 504,
  FIND_CANCELED: 499,
  FIND_QUEUE_TIMEOUT: 429,
  FIND_FAILED: 500,
  // ── 治理域历史码（原先只在 governance-http 的本地表里，2026-11-17 合并至此单表）──
  RESTORE_NAME_CONFLICT: 409,
  REVISION_CONFLICT: 409,
  TYPE_IN_USE: 409,
  TYPE_BUILTIN: 409,
  EVENT_CLOSED: 409,
  EVENT_NOT_CLOSED: 409,
  EVENT_NOT_TERMINATABLE: 409,
  EVENT_NOT_TERMINATED: 409,
  EVENT_TERMINATED: 409,
  EVENT_BATCH_INVALID: 400,
  ARCHIVE_DAYS_INVALID: 400,
  EVENT_STATUS_INVALID: 400,
  EVENT_ARCHIVE_INVALID: 400,
  EVENT_PLAN_REVISION_CONFLICT: 409,
  DATASOURCE_LIFECYCLE_LOCKED: 403,
  ANALYSIS_ALREADY_RUNNING: 409,
  ANALYSIS_TARGET_SYNCING: 409,
  ANALYSIS_DISCLOSURE_REQUIRED: 403,
  ANALYSIS_DRAFT_NOT_FOUND: 404,
  ANALYSIS_LOCATION_NOT_FOUND: 404,
  ANALYSIS_RATE_LIMITED: 429,
  ANALYSIS_ASK_QUESTION_TOO_LONG: 400,
  ANALYSIS_ASK_RATE_LIMITED: 429,
  ANALYSIS_ASK_BUSY: 429,
  ANALYSIS_ASK_TIMEOUT: 504,
  /**
   * 499 而非 504：主动停止不是服务端超时。前端在 SSE 分支只读 `code`，
   * 但普通 POST 回退路径（非流式）会看 HTTP 状态 —— 504 会让人以为上游挂了。
   */
  ANALYSIS_ASK_CANCELED: 499,
  ANALYSIS_FOLLOWUP_RATE_LIMITED: 429,
  ANALYSIS_FOLLOWUP_BUSY: 429,
  ANALYSIS_LLM_UNAVAILABLE: 503,
  ANALYSIS_RESUME_UNAVAILABLE: 409,
  ANALYSIS_EDIT_INVALID: 400,
  ANALYSIS_LOCATION_VERIFY_FAILED: 400,
  ANALYSIS_TARGET_OUT_OF_ROOT: 400,
  ANALYSIS_CANDIDATE_ALL_DROPPED: 409,
  ANALYSIS_DRAFT_EXISTS: 409,
  REF_LIMIT_EXCEEDED: 409,
  DOC_BOUND_TO_OTHER_EVENT: 409,
  /** 屏蔽文档拒绝同名覆盖写入（REQ-20261210-002）：状态冲突，解除后可重试 */
  DOC_BLOCKED: 409,
  EVENT_MEMBER_LIMIT_EXCEEDED: 409,
  EVENT_DELETE_FORCE_CONFLICT: 409,
  EVENT_DELETE_PLAN_STALE: 409,
  SEARCH_UNAVAILABLE: 503,
  TRASH_WRITE_FAILED: 500,
  /** 视图定义损坏：服务端数据问题，不能按 400「契约错误」处理 */
  VIEWS_CORRUPT: 500,
  // ── AI 沉淀（REQ-20261208-001）──
  // 409 用于「状态冲突、重试能变」；500 只给「服务端执行失败 / 产物不成立」。
  SINK_FORCE_CONFIRM_REQUIRED: 409,
  SINK_SCOPE_CONFIG_FAILED: 500,
  SINK_SCOPE_NOT_WRITABLE: 400,
  SINK_SCOPE_NAME_CONFLICT: 409,
  SINK_VIEW_CONFLICT: 409,
  SINK_WIKI_ROOT_INVALID: 400,
  SINK_TARGET_EXISTS: 409,
  SINK_TOOLS_ALL_DISABLED: 400,
  SINK_TOOLS_UNSUPPORTED: 409,
  SINK_OUTPUT_INVALID: 500,
  SINK_WIKI_MISSING: 500,
  SINK_DECISION_MISMATCH: 500,
  SINK_INTERRUPTED: 409,
  SINK_CONFIRM_REQUIRED: 400,
  SINK_TOKEN_STALE: 409,
  SINK_SELECTION_EMPTY: 400,
  SINK_PERMISSION_DENIED: 403,
  SINK_DATA_SOURCE_READONLY: 400,
  SINK_DELETE_FAILED: 500,
  SINK_BYPASS_DENIED: 403,
  SINK_RUN_NOT_ACTIVE: 409,
  SINK_LLM_UNAVAILABLE: 503,
  SINK_DISCLOSURE_REQUIRED: 403,
  SINK_WIKI_EXISTS: 409,
  SINK_DELETE_REQUIRES_EVIDENCE: 400,
  // ── 知识治理 · 记忆锚点（事件 #28 · T02）──
  ANCHOR_INVALID: 400,
  NAME_TAKEN: 409,
  ANCHOR_NOT_FOUND: 404,
  INVALID_POLICY: 400,
  PREVIEW_STALE: 409,
  UNDO_CONFLICT: 409,
  DEDUP_UNAVAILABLE: 503,
  ANCHOR_METHOD_NOT_ALLOWED: 405,
  PAYLOAD_TOO_LARGE: 413,
  // ── 知识治理 · 记忆（REQ-20261224-004）──
  MEMORY_NOT_FOUND: 404,
  MEMORY_VALIDATION: 400,
  RESERVED_TAG_FORBIDDEN: 400,
  MEMORY_GROUP_RESERVED: 400,
  MEMORY_WRITE_FAILED: 500,
  MEMORY_IMMUTABLE: 409,
  MEMORY_DELETE_FAILED: 500,
  MEMORY_ARCHIVE_TOO_LARGE: 413,
};

/**
 * 治理域统一错误。
 *
 * `message` 必须自解释（MCP 客户端只看到这段文本），`details` 放可机器消费的引导，
 * 例如 `EVENT_NOT_FOUND` 附 `available: [{id, shortId, title}]`，让 AI 能自我纠正而不是重试。
 */
/** 取某错误码对应的 HTTP 状态（未列入的按 400 契约错误） */
export function httpStatusFor(code: string): number {
  return (HTTP_STATUS as Record<string, number | undefined>)[code] ?? 400;
}

export class GovernanceError extends Error {
  readonly code: GovernanceErrorCode;
  readonly status: number;
  readonly details?: Record<string, unknown>;

  constructor(code: GovernanceErrorCode, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = 'GovernanceError';
    this.code = code;
    this.status = HTTP_STATUS[code] ?? 400;
    if (details) this.details = details;
  }

  toResponse(): { ok: false; code: GovernanceErrorCode; message: string; [k: string]: unknown } {
    return { ok: false, code: this.code, message: this.message, ...(this.details ?? {}) };
  }
}

/** 判断任意 error 是否治理域错误（HTTP 分发与 MCP 工具共用） */
export function isGovernanceError(err: unknown): err is GovernanceError {
  return err instanceof GovernanceError;
}
