/**
 * resourcesPage.ts —— 「资源」页的纯逻辑
 *
 * 为什么集中在这里：
 *   1) MCP 地址与端口必须跟随当前页面（用户明确要求，不得硬编码 7423）；
 *   2) Skill / CLI 安装与用法命令容易随上游 CLI 变化 —— 集中一处便于单测与发版前核对；
 *   3) 页面组件只负责呈现，不自己拼 JSON / 命令 / 目录。
 *
 * 权威源：`docs/cli.md`（命令语法）与 `docs/agent-integration.md`（Skill 清单）。
 * 本文件只摘录**常用**项，完整用法一律外链 docs/cli.md，不在此重复全文。
 */

export type McpTab = 'local' | 'remote' | 'stdio';

export interface SkillTool {
  id: string;
  label: string;
  /** `npx skills add ... -a <agent>` 的 agent 标识 */
  agent: string;
}

/** 常见工具直出；其余收在「更多工具」折叠 */
export const SKILL_TOOLS: SkillTool[] = [
  { id: 'claude-code', label: 'Claude Code', agent: 'claude-code' },
  { id: 'codex', label: 'Codex', agent: 'codex' },
  { id: 'opencode', label: 'OpenCode', agent: 'opencode' },
  // CodeBuddy 与其它三家同一档：`skills` 原生支持（agent 标识 codebuddy，
  // 落到 .codebuddy/skills/ 或 ~/.codebuddy/skills/）——本页就跑在它里面，不该藏进「更多工具」
  { id: 'codebuddy', label: 'CodeBuddy', agent: 'codebuddy' },
  { id: 'cursor', label: 'Cursor', agent: 'cursor' },
  { id: 'qoder', label: 'Qoder', agent: 'qoder' },
  { id: 'qoder-cn', label: 'Qoder CN', agent: 'qoder-cn' },
  // 字节 Trae：国际版 trae / 国内版 trae-cn（项目路径同为 .trae/skills/，全局路径不同）
  { id: 'trae', label: 'Trae', agent: 'trae' },
  { id: 'trae-cn', label: 'Trae CN', agent: 'trae-cn' },
];

/** `npx skills` 当前支持的 agent 数量（`docs/agents.md` 的表格口径，用于页面提示不要以为只有列出的几家） */
export const SKILL_AGENT_COUNT_HINT = 'npx skills 目前支持 70+ 种 agent（-a \'*\' 可一次装到全部）';

export const PRIMARY_SKILL_TOOLS = SKILL_TOOLS.slice(0, 4);
export const MORE_SKILL_TOOLS = SKILL_TOOLS.slice(4);

export const TOKEN_COMMAND = 'ki mcp token generate --scope all';
export const STATUS_COMMAND = 'ki mcp status';
export const SKILLS_LIST_COMMAND = 'npx skills list';
export const NODE_REQUIREMENT = 'Node ≥ 22.20';

export const GENERIC_INSTALL_COMMAND =
  'curl -fsSL https://raw.githubusercontent.com/HACK-WU/skills/master/scripts/skill-install.sh | \\\n'
  + '  bash -s -- --repo HACK-WU/kisearch -t /path/to/your-project';

/**
 * Skill 的触发话术（用户必须知道这句，否则 AI 不会动手）。
 *
 * 提到模块顶层而不是挨着 `SKILL_ITEMS`：`RESOURCE_TOPICS` 里的「配套 Skill」说明要引用它们，
 * 而 `const` 有 TDZ —— 声明在后面的会被判 ReferenceError。
 */
export const AGENTS_MD_TRIGGER = '初始化 AGENTS.md';
/** `ki-client` 的触发话术（同上：不说这句，AI 不会主动上传 / 取件） */
export const KI_CLIENT_TRIGGER = '传到远端 ki';

// ─── 文档外链（页面内**唯一**允许的 GitHub 链接，见设计稿 §1） ───────────────

export const REPO_DOCS_BASE = 'https://github.com/HACK-WU/kisearch/blob/master/docs';

/** `docs/cli.md` 的某个章节（anchor 不带 `#`） */
export function cliDocUrl(anchor?: string): string {
  return anchor ? `${REPO_DOCS_BASE}/cli.md#${anchor}` : `${REPO_DOCS_BASE}/cli.md`;
}

/** `docs/configuration.md` 的某个章节（配置项说明；与 CLI 命令文档分开） */
export function configDocUrl(anchor?: string): string {
  return anchor ? `${REPO_DOCS_BASE}/configuration.md#${anchor}` : `${REPO_DOCS_BASE}/configuration.md`;
}

/** `docs/mcp-tools.md`（MCP 工具全表；与 CLI 文档分开） */
export function mcpToolsDocUrl(): string {
  return `${REPO_DOCS_BASE}/mcp-tools.md`;
}

/** `docs/open-api.md`（第三方上传接口 `/open/v1`；不属 CLI 命令，故不带锚点） */
export function openApiDocUrl(): string {
  return `${REPO_DOCS_BASE}/open-api.md`;
}

/** `docs/ki-client.md`（取件客户端用户手册；与「取件客户端」页同一份口径） */
export function kiClientDocUrl(): string {
  return `${REPO_DOCS_BASE}/ki-client.md`;
}

// ─── MCP 工具清单（接入后能用什么） ────────────────────────────────────────

export interface McpToolItem {
  /** 工具名（与 `src/lib/mcp-tools/` 注册名一致） */
  name: string;
  /** 一句话作用（摘 docs/mcp-tools.md，不复制参数表） */
  purpose: string;
}

export interface McpToolGroup {
  label: string;
  /** 语义色调：读=安全 / 写=变更 / 删除=危险（页面用它给组标题上色，不是纯装饰） */
  tone: 'read' | 'write' | 'danger';
  items: McpToolItem[];
}

/**
 * `ki mcp` 暴露的全部 23 个工具，按「读 / 写 / 组织与删除」分组。
 *
 * 权威源：`docs/mcp-tools.md`（工具定义以 `src/lib/mcp-server-factory.ts` 的注册块为准）。
 * 页面只给"叫什么、干什么"，参数细节走文档外链 —— 否则就是第二份会漂移的参数表。
 *
 * ⚠️ 新增工具时**两处一起改**（页面 + docs）：`web/test/resources-page.test.mjs`
 *    会逐条比对两边的工具名集合，只改一边测试立刻红。
 * ⚠️ `ki_ask` 放在「读」组（对库只读），但它是**模型消耗型**：会消耗上游 LLM 额度并把
 *    检索到的内容发给模型，且只读 Token 看不见它 —— 这些代价必须写在 purpose 里，
 *    否则用户会当成和 ki_search 一样的纯本地读。
 */
export const MCP_TOOLS: McpToolGroup[] = [
  {
    label: '读',
    tone: 'read',
    items: [
      { name: 'ki_search', purpose: '语义检索（hybrid 混合 / fulltext 只查全文）' },
      { name: 'ki_recall', purpose: '开工前预取：给任务画像 + 范围，由模型读正文后返回该先读哪几篇（需模型；只读 Token 可用）' },
      { name: 'ki_group_list', purpose: 'Group 树与 Relations，支持 hot / full 等分区与向量兜底' },
      { name: 'ki_get_module_info', purpose: '读取本地 KB 原文（同 Group 批量 ≤10 条）' },
      { name: 'ki_scope_list', purpose: '按热度列出 scope（默认前 10，offset 翻页、limit=0 全量）及 KB / 向量状态、只读标记与 Wiki 回写可用性' },
      { name: 'ki_view_list', purpose: '列出知识视图（多个库的只读聚合，可当 scope 用）' },
      { name: 'ki_tag_list', purpose: '列出 scope 下用过的 tag 及文档数' },
      { name: 'ki_lifecycle_list', purpose: '列出文档分类（wiki / temp / event）、期限选项与 Group 有效默认分类' },
      { name: 'ki_event_list', purpose: '列出事件（编号 / 标题 / 类型 / 当前阶段 / 可见性），按未收口、已收口筛选' },
      { name: 'ki_event_type_list', purpose: '列出事件类型、阶段链（每阶段可见性）、收口动作与类型描述（选型时优先看它）' },
      {
        name: 'ki_event_get',
        purpose: '读单条事件完整详情：描述全文 / 阶段链与当前可见性 / 关联与参考文档（带 group 路径，可直接取正文）/ '
          + 'AI 分析结论与未确认点 / 已确认代码位置 / 阶段日志；找事件用 ki_event_list',
      },
      {
        name: 'ki_ask',
        purpose: '用户提问时优先用：让 ki 用配置的模型检索并合成答案（可用 context_id 追问）；'
          + '与 ki_recall 分工 —— 它管「要做的任务 / 该读哪几篇」，本工具管「用户的问题 / 要现成结论」；'
          + '消耗模型额度且内容外发上游模型，只读 Token 不可用',
      },
    ],
  },
  {
    label: '写',
    tone: 'write',
    items: [
      { name: 'ki_sync_relation', purpose: '写入 / 更新单条 Relation + 本地 KB（自动补建 Group）' },
      { name: 'ki_bulk_sync_relation', purpose: '批量写入（一次 embedding + 一次向量写入，单次 ≤50 条）' },
      { name: 'ki_edit_relation', purpose: '对大 Relation 多轮按行编辑，finish 后一次性更新索引' },
      { name: 'ki_store', purpose: '只写向量层单条文本（不写 KB，易产生孤儿向量）' },
      { name: 'ki_bulk_store', purpose: '只写向量层批量文本（同上）' },
      { name: 'ki_event_create', purpose: '创建事件，可同时挂关联文档与参考文档（type / stage 可传名称）；创建后等待本轮自动 AI 查找并在 find 返回参考文档与总结' },
      {
        name: 'ki_event_edit',
        purpose: '事件唯一编辑工具（一次只做一类）：改描述 / 改预期效果 / 上传结论 / 关联文档增删 / 参考文档增删 / 阶段流转',
      },
      { name: 'ki_event_delete', purpose: '删除已收口事件；必须指定关联文档去向（保留 / 进回收站）' },
    ],
  },
  {
    label: '组织与删除',
    tone: 'danger',
    items: [
      { name: 'ki_group_create', purpose: '创建 Group 节点（父级须已存在，scope 不存在时自动创建）' },
      { name: 'ki_group_delete_empty', purpose: '删除空 Group（非空请用 CLI ki group delete --yes）' },
      { name: 'ki_delete_relation', purpose: '删除单条 Relation（cache + KB + wiki + 向量四层）' },
    ],
  },
];

/** MCP 工具数量的口径（与 docs/mcp-tools.md 的「共 23 个」一致，单测锁） */
export const MCP_TOOL_COUNT = MCP_TOOLS.reduce((sum, group) => sum + group.items.length, 0);

/** 工具清单的边界说明：MCP 刻意不暴露的能力 + 只读 Token 的可见性差异 */
export const MCP_TOOLS_NOTE =
  'MCP 刻意不暴露 scope / doc 级联删除与 --force 类操作 —— 需要级联或强制操作时用 CLI（左侧「Scope 数据操作」）。'
  // 上面列的是**读写会话**的全量工具；只读 Token 的 tools/list 只有「读」组（含 ki_recall）
  // （写工具与 ki_ask 都不注册 —— ki_ask 对库只读但消耗模型额度，按写工具准入）。
  // 不说明会让拿只读 Token 接入的人以为"页面写了 19 个，我却只看到 9 个"是坏了。
  + '只读 Token 的会话里，写工具与 ki_ask 不会出现在 tools/list。';

/**
 * MCP 面板里指向「取件客户端」的那一句（2026-11-25 新增该目录项后补）。
 *
 * 为什么必须放在 MCP 页：用户撞上「图显示不出来」时正在这一页 —— 让他去左栏找第 5 项，
 * 不主动提示就等于没有入口。边界只有一句：MCP 报位置、字节由客户端取。
 */
export const MCP_CLIENT_HINT =
  '要的是图本身（不是它的位置）时：MCP 不返回图片内容，用左栏「取件客户端」把字节取到本地，输出绝对路径与 sha256。';

// ─── 目录（左栏） ────────────────────────────────────────────────────────

export type TopicGroup = 'access' | 'feature' | 'config';

export type ResourceTopicId =
  // 接入
  | 'mcp' | 'skill' | 'llm' | 'embedding' | 'client'
  // 功能（对数据做的操作）
  | 'import' | 'openApi' | 'datasource' | 'search' | 'backup' | 'export' | 'rebuild' | 'group' | 'deleteDoc' | 'scopeOps'
  // 配置（改配置 / 管凭据 / 诊断）
  | 'scope' | 'token' | 'doctor' | 'concurrency';

export interface ResourceTopic {
  id: ResourceTopicId;
  group: TopicGroup;
  /** 左栏文字 */
  label: string;
  /** 右栏标题 */
  title: string;
  /** 右栏 kicker（`01 · MCP`） */
  kicker: string;
  /** 一句话定位（功能项必有；接入项由各自卡片自述，可为空） */
  summary: string;
  /** `docs/cli.md` 的章节锚点（功能项必有） */
  docAnchor?: string;
  /**
   * 整条文档地址（优先于 `docAnchor` / `configAnchor`）。
   *
   * 给「文档不在 `cli.md` 里」的功能项用：`Open API` 的说明在 `docs/open-api.md`，
   * 硬塞进 `cli.md#anchor` 会链到不存在的章节。
   */
  docUrl?: string;
  /** `docs/configuration.md` 的章节锚点（配置类功能项才有） */
  configAnchor?: string;
  /** 常用参数说明（只列关键的几条，完整参数表在 docs） */
  params?: TopicParam[];
  /**
   * 配套 Skill：这东西已经有现成的客户端封装时填，页面在「常用示例」之后提示。
   *
   * `name` 必须是 `SKILL_ITEMS` 里真实存在的一项（测试有交叉断言），
   * 否则会指向一个装不上的技能。
   */
  companionSkill?: { name: string; note: string };
}

/** 一条参数说明 */
export interface TopicParam {
  /** 参数写法（`--source <dir>` / `<scope>`）；位置参数用尖括号 */
  flag: string;
  /** 含义 + 默认值 + 容易踩的点 */
  desc: string;
}

export const GROUP_LABEL: Record<TopicGroup, string> = {
  access: '接入',
  feature: '功能',
  config: '配置',
};

/** 左栏分组顺序（渲染与单测共用，避免两处硬编码） */
export const TOPIC_GROUPS: TopicGroup[] = ['access', 'feature', 'config'];

/**
 * 左栏目录（顺序即呈现顺序）。
 *
 * 「配置 / 检索」刻意不收：项目已经跑起来了（`ki config init` / `ki doctor` 用过），
 * 且本页自身就能检索 —— 见用户 2026-10-27 拍板。
 */
export const RESOURCE_TOPICS: ResourceTopic[] = [
  {
    id: 'mcp', group: 'access', label: 'MCP 接入', title: '接入 MCP', kicker: '01 · MCP',
    summary: '让 AI 工具通过 MCP 读写这个知识库：本机免鉴权 / 其他设备需 Token / stdio。',
  },
  {
    id: 'skill', group: 'access', label: 'Agent Skill', title: '安装 Agent Skill', kicker: '02 · SKILL',
    summary: '把 ki 的行为规则装进 AI 工具，让它知道什么时候查、怎么查。',
  },
  {
    id: 'llm', group: 'access', label: '对话模型', title: '配置对话模型', kicker: '03 · LLM',
    summary: '侧边栏「AI 对话」使用的模型；不配置不影响其它功能。',
  },
  {
    id: 'embedding', group: 'access', label: '向量模型', title: '配置向量模型', kicker: '04 · EMBED',
    summary: '导入 / 检索 / 写入的向量化都用它（embedding）；不配置会降级为纯全文检索。',
  },
  {
    // 2026-11-25 用户拍板：放在接入组末尾而不是紧跟「MCP 接入」——
    // 好处是不动既有四项的 kicker 编号（diff 最小）；可发现性由 MCP 面板里那句引导兜住。
    // 两者是同一件事的两半（MCP 报位置、客户端取字节），所以 docUrl 指向 docs/ki-client.md。
    id: 'client', group: 'access', label: '取件客户端', title: '取件客户端', kicker: '05 · CLIENT',
    summary: 'MCP 只告诉模型「图在哪」，图片与正文的字节由这个客户端取回本地；也能把文档与知识地图推到远端。',
    docUrl: kiClientDocUrl(),
  },
  // ── 功能：对数据做的操作 ──
  {
    id: 'search', group: 'feature', label: '检索', title: '语义 / 全文检索', kicker: '01 · SEARCH',
    summary: '页面检索够日常用；CLI 多了按 tag 过滤、阈值、只走全文这几项，写脚本与排查时更顺手。',
    docAnchor: 'search',
    params: [
      { flag: '<query>', desc: '查询文本（位置参数；--query / -q 保留兼容）' },
      { flag: '--limit <n>', desc: '整次检索返回的总条数上限，默认 10；引擎单次候选上限 1000' },
      { flag: '--tags t1,t2', desc: '只在这些 tag 内检索（OR 组合）；不传=搜全部 tag' },
      { flag: '--threshold <score>', desc: '融合得分阈值，过滤低分命中；默认 0 不过滤' },
      { flag: '--mode hybrid|fulltext', desc: 'fulltext 不调用 embedding，可与 --no-vector 导入的文档对上' },
      { flag: '--timeout <s>', desc: '查询 embedding 超时（秒，0.001–60）；不传用配置值' },
      { flag: '--original', desc: '额外返回 KB 文件级原文（默认只返回向量匹配片段）' },
    ],
  },
  {
    id: 'import', group: 'feature', label: '导入', title: '导入外部 Wiki', kicker: '02 · IMPORT',
    summary: '把外部 Markdown 目录导入指定 Group。幂等追加：重复执行即增量（内容未变跳过重算），同名不同来源默认覆盖。',
    docAnchor: 'import',
    params: [
      { flag: '<scope>', desc: '目标库，也可写作 -s；strict 模式必填' },
      { flag: '--source <dir>', desc: 'Markdown 目录或文件；--retry-incomplete 时可省略，沿用上次记录的源' },
      { flag: '--group <path>', desc: '落点 Group，不存在时自动建（含父路径）。缺省：按源目录的相对目录建组，根下的散文件落到「根」' },
      { flag: '--conflict-mode', desc: '同名策略，默认 incremental（内容未变跳过重算、同名不同来源覆盖）；另有 overwrite / skip / suffix' },
      { flag: '--tags t1,t2', desc: '给导入文件打标签。注意：不带 --tags 重导会清除该文件已有标签（导入是覆盖语义）' },
      { flag: '--chunk-size', desc: '切分块大小（字符），默认 1000' },
      { flag: '--chunk-overlap', desc: '相邻块重叠（字符），默认 150' },
      { flag: '--no-vector', desc: 'FTS-only：不调用 embedding，只进全文索引；hybrid 检索召不回它' },
    ],
  },
  {
    // 2026-11-09 用户定稿：放在「导入」之后 —— 两者都是「把外部内容弄进来」，
    // 区别只在通道：`ki import` 需要文件与 ki 同机，`/open/v1` 给的是跨机程序。
    // 文档在 `docs/open-api.md`（不属 CLI 命令），故用 docUrl 而不是 docAnchor。
    id: 'openApi', group: 'feature', label: 'Open API', title: '第三方上传接口', kicker: '03 · OPEN API',
    // summary 按纯文本渲染（见 FeatureSection），不要写反引号之类的标记
    summary: '给不在 ki 机器上的程序（AI Agent / CI / 采集器）用的上传通道：只认 Bearer Token，'
      + 'curl -F 传单文件、tar | curl 传整目录，对方不需要装 ki。',
    docUrl: openApiDocUrl(),
    params: [
      { flag: 'scope', desc: '目标库（写进 URL 查询串），默认 default；不在 Token 授权集合内返回 403' },
      { flag: 'group', desc: '落点目录；不能是绝对路径、不能含 ..、不能写保留名 __root__（要落根就留空）' },
      { flag: 'tags', desc: '逗号分隔的自定义标签，与 Web 导入页的标签同义' },
      { flag: 'vector', desc: '1 = 做向量化（默认）；0 = 只建全文索引，等价 ki import --no-vector' },
      { flag: 'conflictMode', desc: '同名策略，默认 incremental；另有 overwrite / skip / suffix' },
      { flag: 'chunkSize', desc: '切分长度 100–4000，超出即报 OPEN_API_INVALID_CHUNK' },
      { flag: 'chunkOverlap', desc: '切分重叠 0–500，且必须小于 chunkSize' },
    ],
    companionSkill: {
      name: 'ki-client',
      note: '这套调用已封装成 skill（`ki-client upload` / `upload-dir`：上传前自检、'
        + '按文件增量、自动分批，`--wait` 会轮询到导入终态）。不想手写 curl 时，说一句「' + KI_CLIENT_TRIGGER + '」让 AI 走它即可；'
        + '装客户端与配源的步骤见左栏「Agent Skill」。',
    },
  },
  {
    id: 'datasource', group: 'feature', label: '数据源', title: '数据源登记与同步', kicker: '04 · DATASOURCE',
    summary: '登记本地目录或 Git 源后按需同步。同步只「导入 + 计算待删候选」，永不自动删除 —— 删除必须另行确认。',
    docAnchor: 'datasource',
    params: [
      { flag: '--source <dir> / --git-url <url>', desc: '源类型：本地目录，或 Git 源（可配 --branch / --subdir）' },
      { flag: '--group <g>', desc: '落点 Group，不存在时自动建' },
      { flag: 'sync --dry-run', desc: '只算不写：预览将导入/将变化的文件' },
      { flag: 'sync --full', desc: '忽略增量基线，全量重扫' },
      { flag: 'prune [--group] --yes', desc: '删除「待删候选」；不带 --yes 只预览，每次 ≤500 篇' },
      { flag: 'remove [--yes] [--purge]', desc: '只取消登记；--purge 连托管 clone 一起删' },
    ],
  },
  {
    id: 'rebuild', group: 'feature', label: '向量重建', title: '向量重建', kicker: '05 · REBUILD',
    // summary 按纯文本渲染（见 FeatureSection），不要写 ** / 反引号：页面不会解析，只会原样显示
    summary: '换过 embedding 模型 / 维度，或索引损坏时重建。会全库重算，耗时与文档量成正比。',
    docAnchor: 'restore',
    params: [
      { flag: '--rebuild-vector', desc: '重建向量；可配 --group 只重建子树（幂等，不清其它向量）、--tags 给重建范围打标' },
      { flag: '--group <path>', desc: '局部重建：只重算该 Group 子树' },
      { flag: '--tags t1,t2', desc: '为重建范围内的文档附加标签（与已有标签合并去重）' },
    ],
  },
  {
    id: 'deleteDoc', group: 'feature', label: '删除文档', title: '删除文档', kicker: '06 · DELETE',
    summary: '按 Group + 文档名删一条知识文档：正文与元数据先移入回收站（可在回收站恢复），索引在恢复时重建；wiki 源文件仍是物理删除。',
    docAnchor: 'delete-relation',
    params: [
      { flag: '--group <g>', desc: '文档所在 Group（与 --relation 一起用，文档级删除）' },
      { flag: '--relation <r>', desc: '文档（Relation）名' },
      { flag: '--input items.json', desc: '批量删除：{"items":[{"group":"…","relation":"…"}]}，逐条返回结果' },
      { flag: '（无 --yes）', desc: 'delete-relation 不做二次确认，执行即删；删除范围含 wiki 源文件，不可撤销' },
    ],
  },
  {
    id: 'export', group: 'feature', label: '导出为 Wiki', title: '导出为 Wiki', kicker: '07 · EXPORT',
    summary: '把知识库反向导出成 Markdown Wiki，便于迁移或对外发布。',
    docAnchor: 'export',
    params: [
      { flag: '<scope>', desc: '要导出的库（必填）' },
      { flag: '--output <dir>', desc: '输出目录（必填）' },
      { flag: '--group <path>', desc: '只导某个 Group 子树；缺省全量，顶层目录名 = scope 名' },
      { flag: '--yes', desc: '输出目录已存在且非空时确认覆盖；缺省会拒绝' },
    ],
  },
  {
    id: 'backup', group: 'feature', label: '备份与还原', title: '备份与还原', kicker: '08 · BACKUP',
    summary: '备份 scope 目录快照；还原可指定快照文件，也可顺带重建向量。',
    docAnchor: 'backup',
    params: [
      { flag: '<scope>', desc: '要备份的库（必填）' },
      { flag: '--list', desc: '只列已有备份，不执行备份' },
      { flag: '--from-snapshot', desc: '从 tar.gz 快照覆盖还原（破坏性，需 --yes）' },
      { flag: '--timestamp <ts>', desc: '指定快照；缺省用最新一个' },
      { flag: '--rebuild-vector', desc: '还原后再重建向量（内容 + 关系 + 路径）' },
    ],
  },
  {
    id: 'group', group: 'feature', label: 'Group 操作', title: 'Group 操作', kicker: '09 · GROUP',
    summary: 'Group 是知识目录的层级路径（如「项目/API」）。创建可带父路径，删除不写 --yes 只预览。',
    docAnchor: 'group',
    params: [
      { flag: '<path>', desc: 'Group 路径，支持多级（如 项目/API）；create 要求父级已存在' },
      { flag: '--yes', desc: 'delete 时确认删除；不写则只预览将删内容并拒绝执行' },
      { flag: '--scope <s>', desc: '所属库；缺省 default（strict 模式必填）' },
    ],
  },
  {
    id: 'scopeOps', group: 'feature', label: 'Scope 数据操作', title: 'Scope 数据操作', kicker: '10 · SCOPE OPS',
    summary: '清空或删除某个 scope 实际存的数据（KB 目录 + 向量两层）。破坏性操作，都需 --yes 且不可撤销。',
    docAnchor: 'scope',
    params: [
      { flag: 'list [--json]', desc: '列出 scope 及 kb / vector / registered / readonly / wikiCount / topGroups 等字段' },
      { flag: 'readonly <name> [--off]', desc: '设为 / 解除只读：禁止逐条写入（Web/MCP/CLI），但 ki import 与数据源同步仍可更新' },
      { flag: 'clear <name> [--tags] --yes', desc: '清内容（KB + 向量），保留目录与配置；带 --tags 只清该 tag 的向量；只读库需额外 --force-readonly' },
      { flag: 'delete <name> --yes', desc: '连目录与配置条目一起删；default 不可删；不带 --yes 只预览；只读库需额外 --force-readonly' },
    ],
  },

  // ── 配置：诊断 / 改配置 / 管凭据 ──
  {
    // 放第一位：配置类问题的入口应该是「先诊断」，而不是先改配置
    id: 'doctor', group: 'config', label: '配置诊断', title: '配置诊断', kicker: '01 · DOCTOR',
    summary: '一条命令校验配置语法与字段、目录、API 密钥、向量维度 —— 「改了怎么没生效」的第一站。',
    docAnchor: 'doctor',
  },
  {
    id: 'scope', group: 'config', label: 'Wiki 回写', title: 'Wiki 回写', kicker: '02 · SCOPE',
    // 2026-10-30 用户定稿：标题直接叫「Wiki 回写」（此前是「注册 scope」，改名后又缩短）。
    // 页面里的 `02 · SCOPE` kicker 仍表明它属于配置组、与 scope 相关。
    // 摘要必须与标题同口径：Wiki 回写是这页的核心能力，不是"注册能换来的好处之一"。
    summary: '注册一个 scope = 给这个库定好三件事：KB 放哪、Wiki 回写写到哪、导入怎么清洗。',
    docAnchor: 'scope',
    configAnchor: 'scopes',
  },
  {
    id: 'token', group: 'config', label: 'MCP Token 管理', title: 'MCP Token 管理', kicker: '03 · TOKEN',
    summary: '跨机访问 MCP 时要 Token。每个 Token 限定授权 scope，可设为只读（只用来看，不显示写工具），也可立即失效。',
    docAnchor: 'mcp',
    params: [
      { flag: '--scope <s|all>', desc: '生成时必填：具体 scope / 逗号分隔多个 / all。也是 Token 的授权范围' },
      { flag: '--read-only', desc: '生成时加即为只读：远程 AI 连上后只看到读工具，构造调用写工具也会被拒' },
      { flag: 'update <id> --read-only', desc: '只切访问模式，不动授权范围（--read-write 切回读写）；两项也可一起改' },
      { flag: 'update <id> --scope', desc: '改授权范围（id 从 list 拿）；改错会直接放大或缩小该 Token 的权限' },
      { flag: 'delete <id>', desc: '立即失效；已连接的客户端下次请求即被拒' },
    ],
  },
  {
    id: 'concurrency', group: 'config', label: '并发与资源配置', title: '并发与资源配置', kicker: '04 · CONCURRENCY',
    summary: '导入/重建时的 embedding 并发、daemon 同时持有的 collection 句柄数、索引整理线程数。改错会拖慢或打满 CPU。',
    configAnchor: 'embedding',
  },
];

export const DEFAULT_TOPIC: ResourceTopicId = 'mcp';

/** 目录项分组（保持声明顺序，用于渲染两组） */
export function topicsByGroup(group: TopicGroup): ResourceTopic[] {
  return RESOURCE_TOPICS.filter((topic) => topic.group === group);
}

/** URL 段 → 目录项（未知段回退默认项，避免刷新后白屏） */
export function resolveTopic(id: string | undefined): ResourceTopic {
  return RESOURCE_TOPICS.find((topic) => topic.id === id)
    ?? RESOURCE_TOPICS.find((topic) => topic.id === DEFAULT_TOPIC)!;
}

// ─── 功能项的示例命令（scope 实填，不留占位符） ───────────────────────────

export interface TopicExample {
  /** 这条示例演示什么（右栏作为小标题，让用户知道该抄哪条） */
  label: string;
  command: string;
}

/** scope 缺省值：与 CLI 一致（未指定时落到 default） */
const FALLBACK_SCOPE = 'default';

function scopeOr(scope: string): string {
  const trimmed = scope.trim();
  return trimmed.length > 0 ? trimmed : FALLBACK_SCOPE;
}

/**
 * 功能项的常用示例。
 *
 * ⚠️ scope **实填**（用户 2026-10-27 要求）：复制即可执行，不留 `<scope>` 占位符。
 * 命令语法以 `ki --help` + `docs/cli.md` 为准，不得臆造参数。
 *
 * `origin` 只给 `openApi` 用：那个通道是 HTTP，示例要给完整的服务地址；
 * 地址由页面按 `window.location.origin` 实填（沿用「不硬编码 7423」约束），
 * 不传时留空（单测按纯字符串断言，不关心地址）。
 */
export function topicExamples(id: ResourceTopicId, scope: string, origin = ''): TopicExample[] {
  const s = scopeOr(scope);
  switch (id) {
    case 'import':
      return [
        { label: '导入整个目录', command: `ki import --scope ${s} --source ./wiki --group wiki` },
        { label: '强制覆盖同名文档（默认 incremental：内容没变就跳过重算）', command: `ki import --scope ${s} --source ./wiki --group wiki --conflict-mode overwrite` },
      ];
    case 'openApi':
      return [
        {
          label: '自检：确认 Token 与服务正常，顺带看这个库的上限',
          command: `curl -s -H "Authorization: Bearer $KI_TOKEN" "${origin}/open/v1/ping?scope=${s}"`,
        },
        {
          label: '上传一份文档（multipart，不用 base64）',
          command: `curl -s -H "Authorization: Bearer $KI_TOKEN" -F "files=@big.md" "${origin}/open/v1/import/upload?scope=${s}&group=wiki"`,
        },
        {
          label: '上传整个目录（打包根 = 知识库根，层级不会下沉）',
          command: `tar czf - -C ./docs . | curl -s -H "Authorization: Bearer $KI_TOKEN" -H 'Content-Type: application/gzip' --data-binary @- "${origin}/open/v1/import/upload?scope=${s}"`,
        },
        {
          label: '查导入进度（taskId 用上一步返回的值）',
          command: `curl -s -H "Authorization: Bearer $KI_TOKEN" "${origin}/open/v1/import/status?taskId=<taskId>"`,
        },
      ];
    case 'datasource':
      return [
        { label: '登记数据源', command: `ki datasource add --scope ${s} --source ./wiki --group wiki` },
        { label: '同步（导入 + 算待删候选，不删除）', command: `ki datasource sync --scope ${s}` },
        { label: '查看已登记的数据源', command: 'ki datasource list --json' },
      ];
    case 'backup':
      return [
        { label: '备份 scope 快照', command: `ki backup ${s}` },
        { label: '从快照还原', command: `ki restore ${s} --from-snapshot --yes` },
      ];
    case 'search':
      return [
        { label: '语义检索', command: `ki search --scope ${s} --query "用户登录流程"` },
        { label: '按 tag 过滤并限制条数', command: `ki search --scope ${s} --query "超时" --tags api --limit 20` },
        { label: '只走全文（不走向量，排查精确匹配时用）', command: `ki search --scope ${s} --query "ENOTDIR" --mode fulltext` },
      ];
    case 'deleteDoc':
      return [
        {
          label: '删一条文档（group / relation 换成实际路径）',
          command: `ki delete-relation --scope ${s} --group "项目/API" --relation "登录流程"`,
        },
        {
          label: '批量删（items.json：{"items":[{"group":"…","relation":"…"}]}）',
          command: `ki delete-relation --scope ${s} --input items.json`,
        },
        { label: '先看看有哪些文档', command: `ki doc list --scope ${s} --limit 10` },
      ];
    case 'scopeOps':
      return [
        { label: '查看 scope 存在于哪一层', command: 'ki scope list' },
        { label: '清空内容（保留目录与配置）', command: `ki scope clear ${s} --yes` },
        { label: '连目录与配置一起删（default 不可删）', command: `ki scope delete ${s} --yes` },
      ];
    case 'token':
      return [
        { label: '生成 Token（只授权这个 scope）', command: `ki mcp token generate --scope ${s}` },
        { label: '生成只读 Token（AI 看不到写工具）', command: `ki mcp token generate --scope ${s} --read-only` },
        { label: '列出所有 Token、授权范围与访问模式', command: 'ki mcp token list' },
        { label: '改授权 scope（id 从 list 拿）', command: `ki mcp token update <id> --scope ${s}` },
        { label: '切换只读 / 读写', command: 'ki mcp token update <id> --read-only' },
        { label: '立即失效', command: 'ki mcp token delete <id>' },
      ];
    case 'doctor':
      return [
        { label: '校验配置、目录、密钥与向量维度', command: 'ki doctor' },
      ];
    case 'scope':
      return [
        { label: '查看已注册 / 已存在的 scope', command: 'ki scope list' },
        // 两条补齐命令与「历史关系怎么办」里的说明共用 wikiBackfillCommand，
        // 防止两处各写一份导致参数写法漂移
        { label: '把 KB 中已有关系补齐到 wiki（缺省跳过已存在文件）', command: wikiBackfillCommand(s) },
        { label: '全量覆盖，刷新已存在文件的 exportedAt', command: wikiBackfillCommand(s, true) },
      ];
    case 'export':
      return [
        { label: '导出为 Markdown Wiki', command: `ki export ${s} --output ./wiki-output` },
      ];
    case 'rebuild':
      return [
        { label: '重建该 scope 的全部向量', command: `ki restore ${s} --rebuild-vector --yes` },
        { label: '仅整理 dense 索引（导入收尾会自动做）', command: `ki index-optimize -s ${s}` },
      ];
    case 'group':
      return [
        { label: '创建 Group（可带父路径）', command: `ki group create "API" --scope ${s}` },
        { label: '列出 Group', command: `ki group list --scope ${s}` },
        { label: '删除 Group（不写 --yes 只预览）', command: `ki group delete "API" --yes --scope ${s}` },
      ];
    default:
      return [];
  }
}

// ─── 取件客户端（ki-client）─────────────────────────────────────────────
//
// 权威源：`docs/ki-client.md`（用户手册）与 `ki-client/README.md`（子包自述）。
// 页面只给「装 → 配源 → 自检 → 取图」这条主链 + 命令表，参数细节一律外链 ——
// 不在这里维护第二份会漂移的完整手册。

/** 标题旁的能力徽标（与 Skill 页的 `NODE_REQUIREMENT` 同一位置） */
export const KI_CLIENT_NODE_REQUIREMENT = 'Node ≥ 18';

export interface KiClientCommand {
  /** 命令骨架（只到必填参数为止；长度 ≤34 字符，保证一行放得下） */
  command: string;
  /** 一句话作用 + 还需要哪些参数 */
  purpose: string;
}

/**
 * 为什么需要它。
 *
 * 必须写在最前面：不然用户会以为「MCP 已经能读了，再装个客户端是重复的」。
 * 边界只有一句 —— MCP 报位置、客户端取字节。
 */
export const KI_CLIENT_WHY =
  'MCP 能回答「这篇文档有哪些图、各自的 ref 是什么」，但图片内容多数 MCP 客户端显示不了（会被当成长文本截断）。'
  + '把字节拿下来是另一个程序的事：它落到本地并输出绝对路径与 sha256，再交给你的编辑器或读图能力。';

/** 安装：两条路径都写（只有二进制的人与有仓库源码的人各取一条） */
export const KI_CLIENT_INSTALL_COMMANDS: KiClientCommand[] = [
  {
    command: 'npm install -g https://github.com/HACK-WU/kisearch/releases/latest/download/ki-client.tgz',
    purpose: '从 Release 附件装（不需要仓库源码）',
  },
  {
    command: 'git clone git@github.com/HACK-WU/kisearch.git && cd kisearch/ki-client\nnpm install && npm run build && npm i -g .',
    purpose: '源码安装（必须进 ki-client 子目录）',
  },
];

export const KI_CLIENT_INSTALL_NOTES: string[] = [
  '源码安装必须在 ki-client 目录里执行 npm i -g .；在仓库根执行装的是主包 ki。',
  '只有预发布版时 latest 那条会 404，改成 .../releases/download/<主包tag>/ki-client.tgz。',
  '与主包各自独立升级：客户端版本用 ki-client --version 看，不必与主包 tag 相同。',
];

/** 三步上手的单步（标题 + 说明 + 可复制命令） */
export interface KiClientStep {
  title: string;
  detail: string;
  command: string;
}

/**
 * 三步上手。
 *
 * scope 按当前顶栏**实填**（本页既有约束）；源名固定 `prod`（与文档同名，用户只需改一处）；
 * group / ref / 输出目录留示例值 —— 那些是用户自己库里的东西，猜不到也不该猜。
 * 地址取 `window.location.origin`（沿用「不硬编码 7423」约束），传空时退回落环默认地址。
 */
export function kiClientQuickStart(scope: string, origin: string): KiClientStep[] {
  const s = scopeOr(scope);
  const base = origin.trim() ? origin.trim().replace(/\/+$/, '') : 'http://127.0.0.1:7423';
  return [
    {
      title: '配一个源',
      detail: '源 = 远端地址 + Token，类比 git remote。Token 走 stdin，不进 shell history、也不出现在 ps 里。',
      command: `echo "$KI_TOKEN" | ki-client remote add prod ${base} --token-stdin`,
    },
    {
      title: '自检',
      detail: '一次问清四件事：地址通不通、Token 有没有效、服务端契约版本、取件与上传能力是否开启。',
      command: 'ki-client ping --remote prod',
    },
    {
      title: '取一张图',
      detail: 'ref 从 ki_get_module_info 的 images[].ref 拿；落盘保留相对子路径，输出绝对路径 + sha256。',
      command: `ki-client asset get --remote prod --scope ${s} --group wiki --refs shots/demo.png --out ./tmp`,
    },
  ];
}

/** 命令分组：同一个动作域放一组（源管理 / 取回 / 上传与部署） */
export interface KiClientCommandGroup {
  label: string;
  items: KiClientCommand[];
}

/**
 * 命令一览。
 *
 * 只写**骨架**：`--refs` / `--out` / `--relation` 这类参数放右边文字里或交给文档。
 * 为什么（2026-11-25 用户反馈「命令一栏有点乱」）：整条命令塞进固定列会在 `--` 中间折行，
 * 7 条里 3 条折成两行、行高 20/36 交替，栅格不成行；而且与副标题「参数细节见文档」自相矛盾。
 * 骨架都控制在 34 字符内（单测锁死），这样一行放得下、也不需要在 `--` 中间断开。
 */
export const KI_CLIENT_COMMANDS: KiClientCommandGroup[] = [
  {
    label: '源管理',
    items: [
      {
        command: 'remote add <名字> <地址>',
        purpose: '新增 / 更新源；Token 用 --token-stdin 读，不进 shell history',
      },
      {
        command: 'remote list / show / remove',
        purpose: '查看、删除源；同名换地址会清空旧 Token（防把 A 环境凭据发给 B 环境）',
      },
      {
        command: 'ping',
        purpose: '连通性、鉴权、契约版本、取件与上传能力自检',
      },
    ],
  },
  {
    label: '取回',
    items: [
      {
        command: 'asset get --scope <库>',
        purpose: '取图落盘：另需 --group / --refs / --out；一次 1~3 张，默认不覆盖',
      },
      {
        command: 'doc get --scope <库>',
        purpose: '正文还原 .md + 附图：另需 --group / --relation / --out（--no-assets 只取正文）',
      },
    ],
  },
  {
    label: '上传与部署',
    items: [
      {
        command: 'upload --scope <库> <文件...>',
        purpose: '上传 Markdown（可带 --group / --tags / --wait 等导入完再返回）',
      },
      {
        command: 'upload-dir --scope <库> <目录>',
        purpose: '上传整个目录、保留相对路径；默认按文件增量，失败批不记状态',
      },
      {
        command: 'atlas upload|status --scope <库>',
        purpose: '知识地图装 / 核对（上传另需 --file <zip>）；同一个包重传自动跳过',
      },
      {
        command: 'status --task <id>',
        purpose: '查一次导入进度（upload --wait 会自己轮询到终态）',
      },
      {
        command: 'events --scope <库>',
        purpose: '查事件状态：另需 --event <#N>；或 --status / --q / --limit 列事件（挂产物前必查）',
      },
    ],
  },
];

/** 前提与行为：装之前就该知道的四条 */
export const KI_CLIENT_NOTES: string[] = [
  '远端必须开着 HTTP 服务；取件与上传是两个独立开关（mcp.http.downloadApi / uploadApi，默认都开）。关掉时对应端点直接 404 —— 那不是路径写错，是运维关了这一侧。',
  '配了多个源时每条命令都必须带 --remote：客户端刻意不设默认源，因为最常见的误操作是把测试库的东西传到生产库。',
  '配置文件 ~/.ki-client/config.yaml（目录 0700 / 文件 0600）里有明文 Token，不要提交到仓库；它也不读工作区里的配置。',
  '一次取图最多 3 张；知识地图包最大 20MB；单次上传批次受服务端请求体上限约束（客户端会自动分批）。',
];

// ─── Agent Skill：装的是什么、什么时候生效 ────────────────────────────────

export interface SkillItem {
  name: string;
  purpose: string;
  /** 生效方式：装完即生效 / 需手动触发 */
  activation: 'auto' | 'manual';
  activationLabel: string;
  /**
   * 说明行（装完到底会不会自己动）。支持两种轻标记，渲染见 `ResourcesPage.tsx` 的
   * `renderSkillNote`：`` `code` `` → 等宽高亮（触发话术 / 依赖名），`**bold**` → 关键否定。
   * 标记两侧不要留空格 —— 间距由 `.res-skill__trigger` 的 flex gap 提供。
   */
  note: string;
}

/**
 * 本仓库（`HACK-WU/kisearch`）`skills/` 下的全部 Skill —— 目前三个。
 *
 * 三者生效方式与前置条件都不同，页面必须逐项写清，否则用户装完会以为已经能用：
 * - `ki-search`：装完即生效，规则直接约束 AI 的检索行为；
 * - `agents-md-init`：**手动触发**（其 SKILL.md 明写），不说触发话术就不会生成 AGENTS.md；
 * - `ki-client`：**手动触发 + 另有安装前置**（Node ≥ 18、`npm i -g` 装子包、配好源或 `KI_URL` / `KI_TOKEN`），
 *   只装 skill 不装客户端，一遇到上传 / 取件需求就失败。
 *
 * 安装命令 `npx skills add HACK-WU/kisearch -a <agent>` 不带 `--skill` 过滤，
 * 装的本来就是仓库 `skills/` 下全部 Skill —— 新增条目只是补上页面展示，安装侧无需同步改。
 */
export const SKILL_ITEMS: SkillItem[] = [
  {
    name: 'ki-search',
    purpose: '代码知识库检索行为规则：先查项目记忆，再做定位级 / 理解级检索',
    activation: 'auto',
    activationLabel: '装完即生效',
    note: 'AI 遇到代码 / 架构 / 排查类问题时自动按规则先查 ki。',
  },
  {
    name: 'agents-md-init',
    purpose: '初始化 / 重建项目根目录的 AGENTS.md 结构与索引缓存',
    activation: 'manual',
    activationLabel: '需手动触发',
    note: `装完**不会自动生成**AGENTS.md：对 AI 说一句\`${AGENTS_MD_TRIGGER}\`（或「刷新索引缓存」）才会执行。`,
  },
  {
    name: 'ki-client',
    purpose: '跨机取回图片附件与文档正文、上传文档 / 整个目录、部署知识地图图集',
    activation: 'manual',
    activationLabel: '需手动触发',
    note: `装完**不会自动上传或取件**：对 AI 说一句\`${KI_CLIENT_TRIGGER}\`才会执行；需先用\`npm i -g\`装 ki-client 子包并配好源（或\`KI_URL\`/\`KI_TOKEN\`）。`,
  },
];

// ─── LLM 配置（只读诊断 + 可复制片段） ───────────────────────────────────

/** 环境变量名占位：引导用户用引用而非明文落盘（`${ENV_VAR}` 已被配置层解析） */
export const LLM_ENV_PLACEHOLDER = 'KI_LLM_API_KEY';

/**
 * 可复制的 `llm` 段片段（必填三项即可启用）。
 *
 * 用 `${KI_LLM_API_KEY}` 而不是 `sk-xxx`：配置层对 `apiKey` 支持 `${ENV_VAR}` 引用
 * （与 `embedding.apiKey` 同款解析），避免明文写进 config.yaml。
 */
export function buildLlmConfigSnippet(envName: string = LLM_ENV_PLACEHOLDER): string {
  return [
    'llm:',
    '  # 只支持 OpenAI 兼容协议：请求发往 ${baseURL}/chat/completions（SSE 流式）',
    '  baseURL: https://your-host/v1',
    '  model: your-model',
    `  apiKey: \${${envName}}          # 支持 \${ENV_VAR} 引用，避免明文落盘`,
    '',
    '  # 可选（不写即用默认值）',
    '  contextChars: 1000000        # 面板上下文占比的分母（字符），默认 1000K',
    '  requestTimeoutMs: 300000     # 单次请求总超时，默认 5 分钟',
    '  maxTokens: 4096              # 默认不下发；设了才有上限（设小有截断风险）',
    '  temperature: 0.7             # 默认不传，原样透传给上游',
    '  supportsTools: true          # 模型是否支持 function calling；false 走预检索降级',
  ].join('\n');
}

/** LLM 配置的协议前提（用户 2026-10-28 要求：baseURL 必须说明只支持 OpenAI 协议） */
export const LLM_PROTOCOL_NOTE =
  'baseURL 只支持 OpenAI 兼容协议：客户端请求 `${baseURL}/chat/completions`（SSE 流式），'
  + '不做任何厂商适配。非 OpenAI 协议的厂商需要自建兼容网关。';

/** LLM 字段口径提醒（写错最典型的三个） */
export const LLM_FIELD_NOTES: string[] = [
  'contextChars 是面板「已用多少」的分母（字符数），不截断内容 —— 模型真实窗口按 token 计，别拿它当上限。',
  'maxTokens 默认不下发：部分上游的 reasoning token 与 max_tokens 关系不确定，设小值有截断答案的风险。',
  'supportsTools 默认 true；上游确实不支持 function calling 时设 false，会走「预检索 + degraded 明示」降级，不是禁用检索。',
];

/** 只读诊断所需的 LLM 状态子集（来自 `GET /api/chat/config`） */
export interface LlmStatusView {
  enabled: boolean;
  model?: string | null;
  baseURLHost?: string | null;
  configPath?: string;
  reason?: string | null;
  ackRequired?: boolean;
}

export interface LlmStatusCopy {
  tone: 'ok' | 'warn';
  title: string;
  detail: string;
}

/** 把后端 `LlmStatus` 翻译成页面文案（未配置时直接透出后端的人话原因） */
export function describeLlmStatus(status: LlmStatusView | null | undefined): LlmStatusCopy {
  if (!status) {
    return { tone: 'warn', title: '状态未知', detail: '暂时读不到对话配置，请确认服务可用后重试。' };
  }
  if (!status.enabled) {
    return {
      tone: 'warn',
      title: '未配置',
      detail: status.reason ?? '未配置模型：请在配置文件的 llm 段填写 baseURL / model / apiKey',
    };
  }
  const model = status.model?.trim() || '已配置模型';
  const host = status.baseURLHost?.trim();
  return {
    tone: 'ok',
    title: host ? `${model} @ ${host}` : model,
    detail: status.ackRequired
      ? '模型已就绪，但尚未确认「知识库内容会发送给模型」—— 确认后才启用检索。'
      : '模型已就绪，对话与检索均可用。',
  };
}

/**
 * 改完配置是否需要重启：**不需要**。
 *
 * `loadConfig` 每次调用用 mtime/size 指纹校验源文件（`src/lib/config.ts:313-350`），
 * 改动后下一次请求即读到新值；这条信息此前没有任何界面告诉用户。
 */
export const LLM_RELOAD_HINT = '改完保存即可，无需重启服务 —— 下一次 AI 对话就会用新配置。';

// ─── 接入：向量模型（embedding，REQ-20261030-001） ───────────────────────────

/**
 * Embedding API Key 的获取地址。
 *
 * ★ 权威源：`README.md`「Embedding API 密钥获取」。同一地址还出现在
 *   `src/config.ts`（`config init` 模板与输出）、`docs/configuration.md`、
 *   `docs/cli.md`、`docs/build-kb.md` —— 改地址时必须同步本常量
 *   （`web/test/resource-embedding.test.mjs` 有一条读 README 的守卫断言）。
 * ★ 只对**默认 DashScope 兼容端点**成立：`embedding.baseURL` 可配任意 OpenAI 兼容端点，
 *   `provider` 只是错误文案里的显示名（`docs/configuration.md#embedding`）⇒ 必须带限定语。
 */
export const EMBEDDING_API_KEY_URL = 'https://platform.qianwenai.com/home/api-keys';

/** 链接文字（带 ↗ 由页面补，与既有 `configDocUrl` 的外链写法一致） */
export const EMBEDDING_API_KEY_URL_LABEL = '获取 DashScope 密钥';

export const EMBEDDING_API_KEY_URL_NOTE =
  '上面是「默认 DashScope 兼容端点」的获取地址；若你把 baseURL 换成了别家厂商，请向对应厂商索取密钥。';

/** `buildEmbeddingConfigSnippet` 的取值来源（不传则用内置默认，与 `ki config init` 模板一致） */
export interface EmbeddingSnippetValues {
  provider?: string;
  baseURL?: string;
  model?: string;
  dimension?: number;
  queryTimeoutMs?: number;
}

/**
 * 可复制的 `embedding` 段片段。
 *
 * ★ **必须用「当前生效值」而不是硬编码默认值**（本次评审修正）：维度的代价远大于对话模型 ——
 *   用户若照抄一段写死 `dimension: 1024` 的示例去覆盖自己 768 维的配置，
 *   **所有已建库的语义检索会立刻不可用**。所以片段给的是「复制即当前状态」。
 * ★ 用 `${DASHSCOPE_API_KEY}` 而不是明文：配置层对 `apiKey` 支持 `${ENV_VAR}` 引用
 *   （与 `llm.apiKey` 同款解析），避免把密钥明文写进 config.yaml。
 */
export function buildEmbeddingConfigSnippet(values: EmbeddingSnippetValues = {}): string {
  const provider = values.provider?.trim() || 'dashscope';
  const baseURL = values.baseURL?.trim() || 'https://maas.qianwenaiapi.com/compatible-mode/v1';
  const model = values.model?.trim() || 'qwen3.7-text-embedding-flash';
  const dimension = typeof values.dimension === 'number' && Number.isFinite(values.dimension)
    ? values.dimension
    : 1024;
  const timeoutMs = typeof values.queryTimeoutMs === 'number' && Number.isFinite(values.queryTimeoutMs)
    ? values.queryTimeoutMs
    : 3000;
  return [
    'embedding:',
    `  provider: ${provider}            # 仅错误文案里的显示名，实际厂商由 baseURL 决定`,
    `  baseURL: ${baseURL}`,
    `  model: ${model}`,
    `  dimension: ${dimension}                # 必须与已建库一致；改了要重建向量`,
    '  apiKey: ${DASHSCOPE_API_KEY}   # 支持 ${ENV_VAR} 引用，避免明文落盘',
    `  queryTimeoutMs: ${timeoutMs}           # 查询 embedding 超时（ms），范围 1-60000`,
  ].join('\n');
}

/** 字段口径提醒（写错代价最大的三个） */
export const EMBEDDING_FIELD_NOTES: string[] = [
  'dimension 必须与已建库的集合维度一致：改大改小都会让旧库的语义检索直接不可用。',
  'provider 只是错误文案里的显示名、不切换实现 —— 换厂商只改 baseURL（必须是 OpenAI 兼容的 /embeddings 端点）。',
  'apiKey 支持 ${ENV_VAR} 引用；引用的变量不存在时等同未配置，导入会直接报错（不做隐式回退）。',
];

/**
 * 「改模型 / 改维度」的后果预告。
 *
 * ★ Q1 = 纯只读、不做参数试算，所以这些代价必须写在页面上，
 *   否则用户会「改完才发现在建库全废」。第 2 条尤其重要 ——
 *   现有产品任何位置都没讲过「换模型不换维度 = 静默劣化」。
 */
export const EMBEDDING_CONSEQUENCE_NOTES: string[] = [
  '改维度 → 所有已建库的集合维度不再匹配，语义检索直接不可用，必须逐个执行 ki restore <scope> --rebuild-vector --yes 重建。',
  '只换模型、维度不变 → 系统不会报错（集合只记维度、不记模型名），但新旧向量不在同一语义空间，检索质量会静默劣化 —— 同样必须重建。',
  '改前先跑 ki doctor：它会真发一次 embedding 请求，报出上游实际返回的维度，能提前发现「声明 1024、实际 4096」这类错配。',
];

/** 改完是否需要重启（与 llm 同判据：`loadConfig` 按 mtime/size 指纹热加载） */
export const EMBEDDING_RELOAD_HINT = '改完保存即可，无需重启服务 —— 下一次导入 / 检索就会用新配置。';

/** 字段来源角标：`configured` 不显示（避免噪声），`builtin-default` 才提醒 */
export function embeddingSourceLabel(source: string | undefined): string {
  return source === 'builtin-default' ? '内置默认' : '';
}

/** 只读诊断所需的向量模型状态子集（来自 `GET /api/embedding/summary`） */
export interface EmbeddingStatusView {
  apiKeyConfigured?: boolean;
  model?: string;
  dimension?: number;
  warning?: string;
  /**
   * 顶栏同源的向量可用性（`lib/vectorAvailability.ts` 的 `VectorAvailability`）。
   * ★ 本页只读配置文件、**不验证** key 有效性与上游连通性，所以必须由它补这一半：
   *   否则会出现「页面绿色已配置 / 顶栏黄色向量不可用」同屏矛盾（评审质疑 #1）。
   *   缺省（undefined）= 未评估，按原样展示不做断言。
   */
  availability?: { status: string; reason?: string };
}

export interface EmbeddingStatusCopy {
  tone: 'ok' | 'warn';
  title: string;
  detail: string;
}

/**
 * 状态条文案。
 *
 * ★ 未配置时**必须说明「当前显示的是内置默认值」**：否则用户会把
 *   `qwen3.7-text-embedding-flash / 1024` 当成自己配好过的东西（既有缺陷 D-1 的根源）。
 * ★ 已配置时**不得只凭配置文件就说可用**：key 存在但 401 / 上游挂掉时，
 *   页面必须跟着顶栏的可用性一起降级。
 */
export function describeEmbeddingStatus(view: EmbeddingStatusView | null | undefined): EmbeddingStatusCopy {
  if (!view) {
    return { tone: 'warn', title: '状态未知', detail: '暂时读不到向量模型配置，请确认服务可用后重试。' };
  }
  if (!view.apiKeyConfigured) {
    return {
      tone: 'warn',
      title: '尚未配置 API Key',
      detail: '导入、检索、写入都会降级为纯全文。当前显示的是内置默认值，不是你的配置。',
    };
  }
  const model = view.model?.trim() || '已配置模型';
  const dim = typeof view.dimension === 'number' && Number.isFinite(view.dimension)
    ? ` · ${view.dimension} 维`
    : '';
  const title = `${model}${dim}`;
  const reason = view.availability?.reason ? `：${view.availability.reason}` : '';

  if (view.availability?.status === 'unavailable') {
    return {
      tone: 'warn',
      title,
      detail: `配置已就绪，但上游当前不可用${reason} —— 向量化会失败，检索降级为全文。`,
    };
  }
  if (view.availability?.status === 'unknown') {
    return {
      tone: 'warn',
      title,
      detail: `配置已就绪，但暂时无法确认上游是否可用${reason}；完整诊断见顶栏服务状态或 ki doctor。`,
    };
  }
  return {
    tone: 'ok',
    // 只说「已配置」，不说「可用」：本页没有发过任何 embedding 请求
    title,
    detail: view.warning
      ?? '已配置。上游连通性与密钥有效性看顶栏服务状态（或 ki doctor）；改模型或维度前先看下面「改动后果」。',
  };
}

export interface EmbeddingConsistencyInput {
  apiKeyConfigured?: boolean;
  state?: string;
  configured?: number;
  persisted?: number;
  /** 整个 query 失败（网络 / 越权 / 旧 daemon） */
  hasError?: boolean;
  /** 后端 `status.error`（探测失败的具体原因，脱敏后） */
  statusError?: string;
  scope: string;
}

/** 维度对比：集合实际维度 vs 当前配置维度（两个值都可判定时才提供） */
export interface EmbeddingConsistencyCompare {
  collection: number;
  configured: number;
  /** eq = 相等（且 state 为 compatible）；ne = 失配 */
  relation: 'eq' | 'ne';
}

export interface EmbeddingConsistencyCopy {
  tone: 'ok' | 'warn' | 'off';
  /**
   * 短结论词（页面主行）：一致 / 不一致 / 暂不校验 / 无法确认 / 尚未建向量索引 / 未确认。
   * 用户 2026-10-30 把结论从一个 11px 药丸改成一整块状态卡后，主行需要能独立成句的短词。
   */
  headline: string;
  /** 完整一句话结论（供 aria-label 与拿不到对比数据时降级展示） */
  text: string;
  /** 副行说明（可为空） */
  detail: string;
  /** 需要用户去 CLI 执行时的命令（仅失配时给） */
  command?: string;
  /** 渲染成「集合维度 1024 维 = 配置维度 1024 维」；缺任一维度时不给 */
  compare?: EmbeddingConsistencyCompare;
}

/**
 * 维度检查时刻（`res-dim__meta`）：`10-30 16:12 检查`。
 *
 * 为什么由前端格式化而不由后端给字符串：该时间是快照里的毫秒时间戳，本地时区才是用户眼里的
 * 「刚刚 / 昨天」；后端在别的时区格式化会错位。非法值一律返回空串（页面不渲染这一格）。
 */
export function formatDimensionCheckedAt(timestamp?: number): string {
  if (typeof timestamp !== 'number' || !Number.isFinite(timestamp)) return '';
  const date = new Date(timestamp);
  if (Number.isNaN(date.getTime())) return '';
  const pad = (value: number): string => String(value).padStart(2, '0');
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())} 检查`;
}

/**
 * 字符数 → 「1000K」紧凑刻度（资源页静态配置展示用，用户 2026-10-30）。
 *
 * ★ 为什么不复用 `contextUsage.formatK` / `formatKUnit`：那两个是**用量占比**口径，
 *   刻意保留 1~2 位小数（`1000.0K` / `0.48K`）——占比要能看出细微变化。
 *   本处是「配置文件里写了多少」的静态值，尾随 `.0` 只是噪声；且改那两处会波及
 *   对话面板的占比显示，属跨模块搭车变更，不值得。
 * 规则：< 1000 给原数，≥ 1000 除以 1000、最多 1 位小数、去掉尾随零。
 */
export function formatCharsK(value?: number): string {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return '—';
  if (value < 1000) return String(Math.round(value));
  return `${Number((value / 1000).toFixed(1))}K`;
}

/**
 * 毫秒 → 「300s」秒（资源页超时配置展示用，用户 2026-10-30）。
 *
 * 配置里以 ms 书写（`requestTimeoutMs` / `queryTimeoutMs`），但 `300000ms` 要多位数数零。
 * ★ 只改**展示**：配置示例片段（`buildLlmConfigSnippet` / `buildEmbeddingConfigSnippet`）
 *   里仍是 ms 原值 —— 那是「复制进 config.yaml 的内容」，换算成秒会让人照着写错。
 */
export function formatTimeoutSeconds(milliseconds?: number): string {
  if (typeof milliseconds !== 'number' || !Number.isFinite(milliseconds) || milliseconds < 0) return '—';
  return `${Number((milliseconds / 1000).toFixed(2))}s`;
}

/**
 * 当前 scope 的向量一致性文案。
 *
 * ★ 判定顺序不可换（每步都对应一条负向需求）：
 *   1. 未配 API Key → 不判（否则会出现「未配置但集合一致」的绿色错觉，缺陷 D-2）；
 *   2. 请求/探测失败 → 「无法确认」。**必须排在「无 persisted」之前**：探测失败时
 *      `persisted` 本来就没有，先判会把它说成「尚未建索引」，把故障伪装成正常；
 *   3. mismatch → 给可复制的 rebuild 命令；
 *   4. `persisted` 缺失但 `state === 'compatible'` → 后端**确实**这么返回（无集合分支），
 *      文案要写「尚未建向量索引」，**不能**因为 state 是 compatible 就显示「一致」；
 *   5. 其余 → 未确认（快照缺失 / 已过期）。
 *
 * 输出两套口径供页面分层渲染：`headline`（主行短词）+ `compare`（集合/配置维度对比），
 * `text` 保留完整句子作 aria-label 与无对比数据时的降级文本 —— 三者由同一分支产出，
 * 不允许页面自行拼装，否则又会出现「text 说一致、compare 却缺值」这类同屏矛盾。
 */
export function embeddingConsistencyView(input: EmbeddingConsistencyInput): EmbeddingConsistencyCopy {
  const configuredNum = typeof input.configured === 'number' && Number.isFinite(input.configured)
    ? input.configured
    : undefined;
  const configured = configuredNum !== undefined ? `配置 ${configuredNum} 维` : '配置维度未知';

  if (!input.apiKeyConfigured) {
    return {
      tone: 'off',
      headline: '暂不校验',
      text: '未配置 API Key，暂不校验',
      detail: '填入 API Key 后再回来看这一项。',
    };
  }
  if (input.hasError || input.statusError) {
    const reason = input.statusError ? `：${input.statusError}` : '';
    return {
      tone: 'off',
      headline: '无法确认',
      text: '无法确认',
      // 不再引导点「重新检查」：该按钮已移除（用户 2026-10-30），页内没有这个出口
      detail: `维度状态读取失败${reason}；刷新页面可重试，或执行 ki doctor 排查。`,
    };
  }
  if (input.state === 'mismatch' && input.persisted !== undefined) {
    const scope = input.scope || '<scope>';
    return {
      tone: 'warn',
      headline: '不一致',
      text: `集合 ${input.persisted} 维，与${configured}不一致`,
      // ★ 不能写「自动更新」：本页给的是 **CLI** 命令，CLI 重建不产生 Web 任务记录，
      //   AppShell 的任务完成失效钩子（只认 import / rebuild-vector / restore-snapshot 任务）
      //   不会触发。全站同口径见 SearchPage / ImportPage：「完成后刷新页面」。
      detail: '该知识库的语义检索不可用（全文检索仍可用）；重建完成后刷新本页查看结果。',
      command: `ki restore ${scope} --rebuild-vector --yes`,
      compare: configuredNum !== undefined
        ? { collection: input.persisted, configured: configuredNum, relation: 'ne' }
        : undefined,
    };
  }
  if (input.persisted === undefined) {
    if (input.state === 'compatible') {
      return {
        tone: 'off',
        headline: '尚未建向量索引',
        text: '该知识库尚未建向量索引',
        detail: '首次导入或重建后会写入集合维度，之后再回来看。',
      };
    }
    return {
      tone: 'off',
      headline: '未确认',
      text: '未确认',
      detail: '尚未取到集合维度（快照缺失或已过期）。',
    };
  }
  if (input.state === 'compatible') {
    return {
      tone: 'ok',
      headline: '一致',
      text: `集合 ${input.persisted} 维，与${configured}一致`,
      detail: '',
      compare: configuredNum !== undefined
        ? { collection: input.persisted, configured: configuredNum, relation: 'eq' }
        : undefined,
    };
  }
  return {
    tone: 'off',
    headline: '未确认',
    text: '未确认',
    detail: '维度状态与预期不符；刷新页面可重试。',
  };
}

// ─── Scope 与 Wiki 同步 ─────────────────────────────────────────────────

/** `ki_scope_list` 的 wikiSync 子集（旧版 daemon 不返回 ⇒ undefined） */
export interface WikiSyncLike {
  enabled: boolean;
  writableDir: string | null;
  writableFrom: 'source' | 'wiki-sync' | null;
  rejectReason?: string;
}

export interface WikiSyncCopy {
  tone: 'ok' | 'warn' | 'muted';
  label: string;
  /** 悬停说明（成功给目录，失败给原因） */
  title: string;
}

/**
 * 把 wikiSync 状态翻译成一句人话。
 *
 * 刻意把「开关」「配置」「实际落点」分开表达：
 *   · `enabled:true` 但目录不可用 → 必须说清「开了但写不进去」；
 *   · **没配 wikiSync 时不算"已配置"** —— 此时 `writableDir` 来自 group-index 的 source 块
 *     （导入源目录，Web 上传的多为一次性暂存目录），只是"若发生回写会落到哪"，
 *     不能写成 ✓ 让用户以为配对过（2026-10-28 用户反馈 default / kisearch 误显示 ✓）。
 */
export function describeWikiSync(ws: WikiSyncLike | null | undefined): WikiSyncCopy {
  if (!ws) {
    return { tone: 'muted', label: '—', title: '当前 daemon 未提供该信息（旧版本）' };
  }
  // ① 显式配置了 wikiSync.sourceDir —— 只有这一种才算「已配置 wiki 回写」
  if (ws.writableFrom === 'wiki-sync' && ws.writableDir) {
    return {
      tone: 'ok',
      label: `✓ ${ws.writableDir}`,
      title: '可回写（来源：wikiSync.sourceDir）',
    };
  }
  if (ws.writableDir) {
    if (ws.enabled) {
      // ② 开了 wikiSync，但实际落点来自 group-index 的 source 块（优先级 1，压过配置）
      return {
        tone: 'ok',
        label: `✓ ${ws.writableDir}`,
        title: '可回写（实际落点来自导入源目录，优先级高于 wikiSync.sourceDir）',
      };
    }
    // ③ 没配 wikiSync：source 块只是导入源，不等于"配置了回写"
    return {
      tone: 'muted',
      label: '未配置',
      title: `未配置 wikiSync（或已显式关闭）；若未关闭，回写会落到导入源目录：${ws.writableDir}`,
    };
  }
  if (ws.enabled) {
    return {
      tone: 'warn',
      label: '⚠ 已开启但无可用目录',
      title: ws.rejectReason
        ? `${ws.rejectReason}；配置 wikiSync.sourceDir 后可回写`
        : '未配置 wikiSync.sourceDir，也无法从 source 块推导目录',
    };
  }
  if (ws.rejectReason) {
    return { tone: 'muted', label: '未开启', title: ws.rejectReason };
  }
  return { tone: 'muted', label: '未开启', title: '未配置 wikiSync，且无导入源目录' };
}

/**
 * `config.yaml` 的 `scopes` 段：注册一个 scope + 打开 Wiki 回写。
 *
 * 字段与默认值以 `docs/configuration.md` 的 `scopes` / `scopes.<scope>.wikiSync` 两节为准。
 */
export function buildScopeConfigSnippet(scope: string = 'my-project'): string {
  const name = scope.trim() || 'my-project';
  return [
    'scopes:',
    `  ${name}:`,
    '    kbDir: /data/kb            # 可选：KB 基础目录（程序自动拼 kb/<scope>）',
    '    wikiSync:',
    '      enabled: true            # 开启 Wiki 回写；缺省视为开启，显式 false 才关闭',
    '      sourceDir: /data/wiki    # 回写目录：必须绝对路径（不配则不会回写）',
    '      autoBackfill: true       # 目标目录为空时自动补齐历史关系',
  ].join('\n');
}

/**
 * 注册 scope 的**次要**收益。
 *
 * ★ Wiki 回写不在这里（2026-10-30 用户定稿）：它是本页的核心能力，单独占一个
 *   带落点图的核心区，不与该列表里的其他三条并列 —— 并列等于把它降级成"配置项之一"。
 */
export interface ScopeBenefit {
  title: string;
  detail: string;
}

export const SCOPE_CONFIG_BENEFITS: ScopeBenefit[] = [
  {
    title: '白名单护栏',
    detail: 'scopeMode: strict 时只认 scopes 里的 key；未注册的 scope 传参会直接报错（fail-loud，而不是悄悄落到别的目录）。',
  },
  {
    title: '独立 KB 目录',
    detail: '配 kbDir 可把该 scope 的文档放到任意位置；不配则回退 dataDir/<scope>。',
  },
  {
    title: '按 scope 定制导入与清洗',
    detail: 'clean（清洗规则 / 外部 hooks）与 import（导入行为）都是 per-scope 配置，互不影响。',
  },
];

/** 配置口径提醒（写错的典型） */
export const SCOPE_CONFIG_NOTES: string[] = [
  'kbDir 是基础目录：程序自动拼 kb/<scope>，不要在里面带上 scope 名。',
  'Wiki 回写目录必须写在 wikiSync.sourceDir；顶层 scopes.<scope>.sourceDir 已废弃（旧值会被忽略，ki doctor 会提示迁移）。',
  'wikiSync.sourceDir 必须是绝对路径（可用 $HOME/wiki、~/wiki 前缀，它们会展开成绝对路径）；写 ./wiki 这类相对路径会被配置校验直接拒绝（CONFIG_FIELD_INVALID）。',
  'wikiSync.sourceDir 不能指向 KB 数据目录内部 —— 会被拒绝，只在日志里告警。',
  '导入过目录的 scope（CLI 与 Web 上传都会把当时源目录记进 group-index），回写优先落到那个源目录，wikiSync.sourceDir 只作兜底 —— 状态表「来源」列会标出「导入源（优先）」。',
  '改完保存即生效，不用重启服务（配置按文件 mtime 热加载）。',
];

// ─── Wiki 回写（本页核心区） ─────────────────────────────────────────────
//
// 事实来源（全部代码可查，不要凭印象改写）：
//   · 三处落点：KB local/group 索引 + 向量 collection + wiki Markdown（wiki-sync.ts）
//   · 会/不会：sync-relation.ts:349 / relation-edit-publish.ts:426（写入、编辑发布）
//             import.ts 的 args.wikiWriteback：CLI 导入、Web 上传（/api/import/run 与分步
//             finalize）、对外上传接口（/open/v1/import/upload）都传 true（2026-11-13 起）；
//             数据源同步与「重试未完成」不传
//             group-create.ts:126（建组建同名目录）/ delete-relation（删对应 .md）
//   · 文件格式：写回内容 = KB 正文原文，不生成 frontmatter（事件 #126）；
//             `ki export` 产物仍带 groupPath / relation / exportedAt（markdown-gen.ts:31-38）
//   · 历史补齐：wiki-sync.ts:398 backfillWiki（autoBackfill 只在"目录不存在或为空"时触发）

/** 落点图的一个节点 */
export interface WikiFlowNode {
  title: string;
  desc: string;
  state: string;
  /** 第三处落点：视觉上必须与另两处明显不同 */
  key?: boolean;
}

/** 落点图的源节点 */
export const WIKI_FLOW_SOURCE = {
  title: 'AI 编辑 / MCP 写入',
  code: 'ki_sync_relation',
} as const;

export const WIKI_FLOW_NODES: WikiFlowNode[] = [
  { title: 'KB 原文', desc: '检索拿到完整正文', state: '总是生效' },
  { title: '向量索引', desc: '语义检索命中', state: '总是生效' },
  { title: '你的 Wiki', desc: 'Markdown 文件落盘 · git 可管', state: '配 wikiSync 才生效（可关）', key: true },
];

/**
 * 落点图下方那句限定语。
 *
 * ★ 必须有：回写是**容错**而非事务（writeBackToWiki 失败只返回 {synced:false,reason}，
 *   不抛异常、不回滚 KB 与向量）。不写这句，用户会把"wiki 没写成功"当成"数据没存上"。
 */
export const WIKI_FLOW_NOTE =
  '三处是并列落点，不是事务：Wiki 回写失败只在日志里告警，KB 与向量照常成功。';

/** 会 / 不会回写的一行文案；`code` 渲染成句末的等宽 chip */
export interface WikiActionLine {
  text: string;
  code?: string;
}

export const WIKI_WRITE_ACTIONS: WikiActionLine[] = [
  // 三个 MCP 工具都要单列：AI「改一条 / 批量改 / 局部改」触发的是不同工具，
  // 合并成一行会让人以为只有 ki_sync_relation 会回写（ki_edit_relation 的 finish
  // 同样经 relation-edit-publish 回写 —— 见 edit-relation.ts 读 draft.wikiSynced）。
  { text: 'AI 写入或更新整条（MCP）', code: 'ki_sync_relation' },
  { text: 'AI 批量写入（MCP）', code: 'ki_bulk_sync_relation' },
  { text: 'AI 局部编辑后 finish（MCP）', code: 'ki_edit_relation' },
  { text: 'CLI 导入（只补缺，不覆盖已有文件）', code: 'ki import' },
  // 2026-11-13 起「上传即回写」：Web 上传页与对外上传接口导入后同样落 wiki 文件
  { text: 'Web 上传与对外上传接口导入（同一规则，只补缺）' },
  { text: '建组时在 wiki 下建同名目录', code: 'ki group create' },
  { text: '删文档时删对应 .md（来源不匹配则拒绝删）', code: 'ki delete-relation' },
];

/**
 * Web 在线编辑保存为什么不在这两张清单里 —— 必须单独说清。
 *
 * ★ 它走的是「直写这篇文档自己的源文件（sourcePath）」，**不走** wikiSync 的
 *   `<sourceDir>/<Group>/<Relation>.md` 规则：`document-editor.ts:249` 建草稿时
 *   显式 `skipWikiWriteback: true`，`relation-edit-publish.ts:426` 那道通用回写因此不执行，
 *   改由 `writeSourceAtomically(file, …)` 覆盖源文件；`!file` 时只返回一句 warning，
 *   **不产生任何 wiki 文件**。
 *
 * 把这条塞进「会回写」清单是最容易犯的错：用户会以为网页改一篇文章，wikiSync 目录里
 * 就会多/变一个 md —— 只有那篇文档本身就在 wiki 目录里时才成立。
 */
export const WIKI_EDIT_SAVE_NOTE =
  'Web 在线编辑保存改的是这篇文档自己的源文件，不按 wikiSync 的目录规则落盘；没有源文件的文档编辑后不会产生 wiki 文件。';

export const WIKI_NO_WRITE_ACTIONS: WikiActionLine[] = [
  { text: '数据源同步', code: 'ki datasource sync' },
  { text: '向量重建 / 索引整理' },
  { text: '反向也不成立：手工改 wiki 文件不会回灌 KB，要重新导入', code: 'ki import' },
];

/**
 * 写出来的文件长什么样。
 *
 * 事件 #126 起：写回内容 = KB 正文原文，**不生成也不改动 frontmatter**（此前会在正文前拼
 * groupPath/relation/exportedAt 三行，覆盖用户手写的头）。`ki export` 产物仍带该头部。
 */
export const WIKI_FILE_SAMPLE = [
  '# 灰度发布流程',
  '',
  'AI 写入的正文原样落在这里；文件内容与 KB 正文逐字一致，程序不追加任何头部。',
].join('\n');

/** 落点规则（与 wiki-sync.ts 的拼路径逻辑同形） */
export const WIKI_FILE_PATH_NOTE = '落点：<sourceDir>/<Group>/<Relation>.md';

/** 手动补齐命令（与「常用示例」共用，防止两处写法漂移） */
export function wikiBackfillCommand(scope: string, force = false): string {
  return `ki wiki-backfill ${scopeOr(scope)}${force ? ' --force' : ''}`;
}

/**
 * 「历史关系怎么办」的四条说明。
 *
 * 前两条讲自动补齐的**边界**（目录非空就不补）—— 这是"配了但历史文档没出现"的头号原因；
 * 后两条讲手动补齐的幂等语义（缺省跳过已存在、不覆盖用户文件）。
 */
export function wikiBackfillNotes(scope: string): WikiActionLine[] {
  return [
    { text: '目标目录不存在或为空时，写第一条前会自动全量补齐历史关系（wikiSync.autoBackfill，默认开）。' },
    { text: '目录里已经有文件则不会自动补齐 —— 这是「配了但历史文档没出现」最常见的原因。' },
    { text: '手动补齐（缺省跳过已存在文件、不覆盖手工维护的内容）：', code: wikiBackfillCommand(scope) },
    { text: '要以 KB 正文覆盖已存在文件，全量覆盖：', code: wikiBackfillCommand(scope, true) },
  ];
}

/** 回写状态表的一行 */
export interface WikiWritebackRow {
  tone: 'ok' | 'warn' | 'muted';
  /** 状态列文案 */
  state: string;
  /** 落点目录；不可用时给「—」而不是留空 */
  dir: string;
  /** 来源列文案：wikiSync / 导入源（优先） / — */
  source: string;
  /** 来源是否需要警示配色（导入源会压过配置，属"配了但落到别处"） */
  sourceWarn?: boolean;
  /** 悬停说明（复用 describeWikiSync 的口径） */
  title: string;
}

/**
 * 回写状态表的四列口径。
 *
 * ★ 必须与 {@link describeWikiSync} 同源：本函数直接取它的 `tone` / `title`，
 *   只额外产出「状态 / 目录 / 来源」三列。否则会出现总览页说"未配置"、
 *   资源页却说"已配置"的同屏矛盾（两页各写一套判定就是这么来的）。
 *
 * 四种状态（顺序即优先级，不可交换）：
 *   ① 没人给过信息（旧 daemon）→ —         ② 显式配了 wikiSync → ✔ + 来源 wikiSync
 *   ③ 有目录且开关开着（落点是导入源）→ ✔ + 来源 导入源（优先）
 *   ④ 开关开着但无可用目录 → ⚠           ⑤ 其余 → ○ 未配置
 */
export function describeWikiWriteback(ws: WikiSyncLike | null | undefined): WikiWritebackRow {
  const copy = describeWikiSync(ws);
  const base = { tone: copy.tone, title: copy.title };
  if (!ws) return { ...base, state: '—', dir: '—', source: '—' };
  if (ws.writableFrom === 'wiki-sync' && ws.writableDir) {
    return { ...base, state: '✔ 已配置', dir: ws.writableDir, source: 'wikiSync' };
  }
  if (ws.writableDir && ws.enabled) {
    return { ...base, state: '✔ 已配置', dir: ws.writableDir, source: '导入源（优先）', sourceWarn: true };
  }
  if (ws.enabled) {
    return { ...base, state: '⚠ 无可用目录', dir: '—', source: '—' };
  }
  return { ...base, state: '○ 未配置', dir: '—', source: '—' };
}

/**
 * 状态表下方那句限定语 —— 「✔」的准确含义。
 *
 * ★ 不能省：`resolveWikiRootDir` 只 statSync 判目录，**不探测写权限**
 *   （只读挂载、容器无权限时页面仍是 ✔，实际回写会失败）。不写这句等于让 ✓ 冒充保证。
 */
export const WIKI_WRITEBACK_CAVEAT =
  '✔ 只表示「回写目录已解析」，不保证目录还存在（导入源可能已被清理）；目录存在 ≠ 可写，只读挂载或权限不足时仍会失败，原因见日志。';

// ─── 并发与资源 ─────────────────────────────────────────────────────────

/**
 * 并发与资源相关的配置片段。
 *
 * 只给**最常需要调**的三个：embedding 并发 / collection 句柄上限 / 索引整理线程。
 * 其余（batchSize、缓冲字节、失败阈值等）见 `docs/configuration.md#embedding`，不在此罗列。
 */
export function buildConcurrencyConfigSnippet(): string {
  return [
    'embedding:',
    '  scheduler:',
    '    maxConcurrency: 25      # 单请求内并发批次数（默认 25）',
    '    batchSize: 16          # 每批文本条数（默认 16）',
    'vector:',
    '  maxOpenCollections: 8     # daemon 同时保留的 collection 句柄上限（默认 8）',
    '  optimize:',
    '    concurrency: 1          # 导入收尾整理索引的线程数（默认 1，避免打满 CPU）',
  ].join('\n');
}

/** 并发配置的口径提醒 */
export const CONCURRENCY_CONFIG_NOTES: string[] = [
  '往上调并发不一定更快：上游 embedding 服务常有 QPS 限制，打满后表现为超时与重试（比串行更慢）。',
  'optimize.concurrency 默认 1 是刻意保守（实测 1 ≈ 1.0 核）；调高会与导入抢 CPU。',
  '这些值只在「导入 / 重建 / 整理索引」时起作用，检索不受影响。改完保存即生效。',
];

// ─── 既有：MCP 端点与配置 ────────────────────────────────────────────────

/** `window.location.hostname` 是否为本机回环 */
export function isLoopbackHost(hostname: string): boolean {
  const host = hostname.trim().toLowerCase().replace(/^\[|\]$/g, '');
  return host === 'localhost' || host === '127.0.0.1' || host === '::1';
}

/** 默认选中哪个 tab：本机访问 → 本机；其他设备访问 → 远程 */
export function chooseDefaultMcpTab(hostname: string): McpTab {
  return isLoopbackHost(hostname) ? 'local' : 'remote';
}

/** 当前页面的 MCP 端点（端口/协议跟随当前页面） */
export function buildMcpEndpoint(origin: string): string {
  return `${origin.trim().replace(/\/+$/, '')}/mcp`;
}

/**
 * 其他设备使用的 MCP 端点。
 * 端口取自当前页面；主机保留占位符，由用户替换为其他设备可达的地址。
 */
export function buildRemoteMcpEndpoint(protocol: string, port: string): string {
  const proto = protocol.endsWith(':') ? protocol : `${protocol}:`;
  const suffix = port ? `:${port}` : '';
  return `${proto}//<服务器IP>${suffix}/mcp`;
}

/** 本机免鉴权配置（紧凑 JSON，保持设计稿行数） */
export function buildLocalMcpConfig(endpoint: string): string {
  return [
    '{',
    '  "mcpServers": {',
    `    "ki": { "url": ${JSON.stringify(endpoint)} }`,
    '  }',
    '}',
  ].join('\n');
}

/** 其他设备配置：必须带 Authorization */
export function buildRemoteMcpConfig(endpoint: string, tokenPlaceholder = '<你的Token>'): string {
  return [
    '{',
    '  "mcpServers": {',
    '    "ki": {',
    `      "url": ${JSON.stringify(endpoint)},`,
    `      "headers": { "Authorization": ${JSON.stringify(`Bearer ${tokenPlaceholder}`)} }`,
    '    }',
    '  }',
    '}',
  ].join('\n');
}

/**
 * stdio 配置：command 桥接到本机 daemon。
 *
 * ⚠️ **不带 `env`**（用户 2026-10-27 指出）：stdio 只是把请求桥给已在运行的 daemon，
 * 向量化与密钥都在 daemon 进程内完成；配置层也明确"不做隐式回退到 SILICONFLOW_API_KEY"
 * （`docs/cli.md`）。在这里塞 env 会让人误以为"必须填密钥"，反而误导。
 *
 * 唯一例外见 {@link STDIO_ENV_NOTE}：daemon 未运行、由 IDE 直接拉起引擎，且配置文件用
 * `${ENV_VAR}` 引用密钥（IDE 不继承 shell 环境）时才需要补 `env`。
 */
export function buildStdioMcpConfig(): string {
  return [
    '{',
    '  "mcpServers": {',
    '    "ki": {',
    '      "command": "ki",',
    '      "args": ["mcp"]',
    '    }',
    '  }',
    '}',
  ].join('\n');
}

/** stdio 不需要密钥的说明 + 唯一例外 */
export const STDIO_ENV_NOTE =
  'stdio 桥接到本机 daemon，Token 与 API Key 都在 daemon 侧，这里不用填。'
  + '只有「daemon 未运行、由 IDE 直接拉起引擎」且配置里用 ${ENV_VAR} 引用密钥时，'
  + '才需要给 IDE 补上对应环境变量（它不继承 shell 环境）。';

export function skillInstallCommand(agent: string): string {
  return `npx skills add HACK-WU/kisearch -a ${agent}`;
}
