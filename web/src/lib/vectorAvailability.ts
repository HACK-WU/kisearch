/**
 * vectorAvailability.ts —— 向量能力可用性的**纯逻辑判据**（不依赖 React / react-query）。
 *
 * ★ 来源：windows 分支 4e9d624 `fix(web): degrade gracefully when vector service is unavailable` 的
 *   `useVectorAvailability`。2026-10-29 合并 66c3c19（windows ← master）按「以 master 为准」解决
 *   hooks.ts 冲突后该能力整体丢失，此处以「纯函数 + hook 薄封装」形式接回
 *   （台账 `.debug/windows-merge-readiness-20261029/`）。
 *
 * ★ 为什么拆成纯函数：判据有 5 个输入（health / scopeList 两路 query 各自的 data / error / pending）
 *   与 4 个输出态，写在 hook 里无法单测；master 既有约定是把判据独立成 `lib/*.ts`
 *   （见 `healthSummary.ts` 头注释），hooks.ts 只做 query 封装。
 *
 * ★ 判定顺序**不可调换**（逐条都有理由）：
 *   1. unavailable 先于 unknown —— 已确诊不可用（scope 枚举降级 / 向量探测项 fail）时不该被
 *      另一路请求失败盖成「未知」：前者动作是去修 embedding，后者动作是重试页面，给错指引更糟；
 *   2. 错误判定先于 available —— 拿到了 `ok:false` 的应答不能当可用；
 *   3. available 要求探测项**齐且全 pass** —— 缺项说明后端没跑完探测，保守按未知处理（宁可多禁一次）。
 */
import type { HealthResponse } from '@/api/httpApi';
import type { ScopeListResponse } from '@/api/mcpClient';
import {
  VECTOR_HEALTH_CHECK_NAMES,
  humanizeHealthError,
  isVectorHealthCheck,
  vectorOnlyFailureLabel,
  type HealthSummary,
} from './healthSummary';

export type VectorAvailabilityStatus = 'checking' | 'available' | 'unavailable' | 'unknown';

export interface VectorAvailability {
  status: VectorAvailabilityStatus;
  /** 面向用户的原因（后端 detail 自带修复指引，原样透出）；无需说明时为 undefined */
  reason?: string;
  /**
   * 服务在 **fetch 层**就连不上（不是"服务应答了但向量不可用"）。
   *
   * ★ 为什么单列一位（2026-12-11）：`unknown` 同时覆盖三种原因 —— 连接失败、服务 `ok:false`、
   *   后端未返回向量探测项。三者给用户的话不一样：连接失败要讲"服务没连上"（与所选 Scope 无关），
   *   旧 daemon 要讲"重启 ki mcp"。原先只靠 `reason` 文本让调用方猜，写入页把
   *   「连不上服务」渲染成「无法确认向量可用性」，被读成"这个新 Scope 不能向量化"。
   * ★ 纯增量字段：旧调用方忽略它即可，`status` / `reason` 语义未变。
   */
  serviceUnreachable?: boolean;
}

/** 一路 query 的最小投影：只取判据用得到的三个字段 */
export interface QuerySlice<T> {
  data?: T;
  error?: unknown;
  isPending: boolean;
}

export interface VectorAvailabilityInput {
  health: QuerySlice<HealthResponse>;
  scopeList: QuerySlice<ScopeListResponse>;
}

/**
 * 错误文案统一走 `humanizeHealthError`：`Failed to fetch` 这类浏览器黑话会被换成可行动人话
 * （与徽标 / 横幅同一口径，避免同一故障在两处说两种话）。
 */
function queryErrorMessage(error: unknown): string | undefined {
  if (error === undefined || error === null) return undefined;
  const raw = error instanceof Error ? error.message : typeof error === 'string' ? error : undefined;
  return humanizeHealthError(raw);
}

/**
 * 是否属于「请求根本没到服务」的失败。
 *
 * ★ 判据来自两类错误的真实形态：
 *   - `/api/*` 走 `httpApi.req()`，非 2xx 时抛 `Object.assign(new Error(...), { status })`；
 *     只有 fetch 直接 reject（服务未启动 / 网络断）才没有 `status`。
 *   - MCP 走 SDK，HTTP 层失败抛 `StreamableHTTPError`（带数值 `code`），fetch 失败原样抛 TypeError。
 *   ⇒ **同时没有 `status` 与 `code`** 才判不可达；有其一说明服务/协议已应答，不能归成"连不上"。
 */
function isFetchFailure(error: unknown): boolean {
  if (error === undefined || error === null) return false;
  const status = (error as { status?: unknown }).status;
  const code = (error as { code?: unknown }).code;
  return status === undefined && code === undefined;
}

/**
 * 三页面与顶栏徽标共用的可用性判据。
 *
 * `available` 是**唯一**放开向量读写的状态 —— 其余三态（checking / unavailable / unknown）一律按
 * 不可用处理（`checking` 期间短暂禁用，避免用户在探测完成前提交一次注定失败的写入）。
 */
export function resolveVectorAvailability(input: VectorAvailabilityInput): VectorAvailability {
  const { health, scopeList } = input;
  const items = health.data?.report?.items ?? [];
  const vectorItems = items.filter((item) => isVectorHealthCheck(item.name));
  // ★ 命名是 nonPass 而非 failed：自 2026-11-02 起 401/403 与维度不符在启动预检/
  //   /api/health 语境下是 **warn**（原来会导致 daemon 拒绝启动），而 warn 对用户
  //   同样是"向量不能用"，必须同等判定为 unavailable —— 只看 fail 会让这类用户
  //   看到"向量可用"却一用就失败。
  const nonPassVectorItem = vectorItems.find((item) => item.status !== 'pass');
  const unavailableByScope = scopeList.data?.vectorAvailable === false;

  if (unavailableByScope || nonPassVectorItem) {
    return {
      status: 'unavailable',
      reason: scopeList.data?.vectorReason ?? nonPassVectorItem?.detail ?? nonPassVectorItem?.message,
    };
  }

  if (health.error || scopeList.error || health.data?.ok === false || scopeList.data?.ok === false) {
    return {
      status: 'unknown',
      reason: queryErrorMessage(scopeList.error) ?? queryErrorMessage(health.error),
      // 只有"请求没到服务"才置位；服务应答了 ok:false / 500 属于另一类问题。
      ...(isFetchFailure(scopeList.error) || isFetchFailure(health.error) ? { serviceUnreachable: true } : {}),
    };
  }

  const allChecksPassed = vectorItems.length === VECTOR_HEALTH_CHECK_NAMES.size
    && vectorItems.every((item) => item.status === 'pass');
  if (allChecksPassed && scopeList.data?.vectorAvailable === true) {
    return { status: 'available' };
  }

  if (health.isPending || scopeList.isPending) return { status: 'checking' };

  /**
   * 报告里一条向量探测项都没有 —— 极可能是 **daemon 版本较旧**（前端 dist 已换、常驻
   * `ki mcp --http` 未重启）。此时给可行动原因，否则用户只看到「无法确认」不知从哪下手。
   */
  if (vectorItems.length === 0) {
    return {
      status: 'unknown',
      reason: '后端未返回向量探测项（daemon 版本可能较旧），请重启 ki mcp --http 后重试',
    };
  }

  return {
    status: 'unknown',
    reason: queryErrorMessage(scopeList.error) ?? queryErrorMessage(health.error),
  };
}

/**
 * 「已确诊向量不可用」——只有它才允许把界面**改写成降级叙事**（顶部横幅、行内「仅全文」徽标）。
 *
 * ★ 与 `status !== 'available'` 不是同一件事：`checking`（首屏两路 query 未回）与 `unknown`
 *   （探测失败 / daemon 版本旧）都不代表向量真的坏了。用「非 available」驱动这类**陈述性**标记，
 *   会让页面刷新瞬间先给所有向量源挂一遍「仅全文 / 同步会失败」，探测回来后又集体消失
 *   （2026-11-16 数据源页实测，用户报为 bug）。
 * ★ 禁用写入按钮仍用 `!available`（checking 期间宁可不放行，避免提交注定失败的任务）——
 *   那是**行为约束**，短暂禁用无副作用；而错的标记会让人怀疑自己的配置。
 */
export function isVectorConfirmedUnavailable(availability: VectorAvailability): boolean {
  return availability.status === 'unavailable';
}

/**
 * 就地说明文案（三个写入/检索页面的 hint 统一口径）。
 *
 * ★ 不用「未知」而用「无法确认」：用户能理解的话，且指向可行动作（重试 / 稍后）；
 *   `unavailable` 透出后端原因，因为它通常带 `ki restore …` 之类的修复指引。
 */
export function vectorAvailabilityHint(availability: VectorAvailability): string {
  const suffix = availability.reason ? `：${availability.reason}` : '';
  switch (availability.status) {
    case 'available':
      // 可用时没有提示可给（调用方也只在 `!vectorAvailable` 时渲染）；返回空串而非兜底文案，
      // 避免将来误用时在"一切正常"的界面上挂一句"无法确认向量可用性"。
      return '';
    case 'unavailable':
      return `向量服务不可用，已自动降级为全文检索${suffix}`;
    case 'checking':
      return '正在检查向量可用性，检查完成前暂按全文检索处理';
    default:
      /**
       * ★ 连接失败要说"服务没连上"，不能套"无法确认向量可用性"：后者挂在写入表单里会被读成
       *   「这个（新建的）Scope 不能向量化」，而真正原因是浏览器根本没连到 ki 服务
       *   （2026-12-11 用户报：新建 Scope 后仍提示无法确定向量可用性）。
       */
      if (availability.serviceUnreachable) {
        return '知识服务未连接（与所选 Scope 无关），暂时无法判断向量能力；请确认 ki mcp --http --web 正在运行，刷新页面可重试';
      }
      // ★ 给出动作：三页面没有独立的"重新检查"入口，而 `useHealth` 有 60s staleTime，
      //   不提示的话用户只能猜（典型场景：/api/health 探测超时 → unknown）。
      return `无法确认向量可用性，暂按全文检索处理${suffix}（刷新页面可重试）`;
  }
}

/**
 * 编辑文档「保存时向量化」开关的行内说明（2026-11-02）。
 *
 * ★ 与 `vectorAvailabilityHint` 分开：那句的主语是**检索**（"已自动降级为全文检索"），
 *   而本开关决定的是**这次保存写哪层索引**，照搬检索文案会让用户以为只是搜不到、
 *   不知道保存后文档被降级成了 FTS-only。
 * ★ **刻意不拼 `availability.reason`**（2026-11-02 用户定稿）：这句话现在跟在开关**右边同一行**，
 *   拼上后端原因（如「密钥无效（HTTP_401）：请更新 embedding.apiKey…后重启 ki mcp」）会拖成
 *   三行、把 footer 顶高，观感很差。完整原因在顶栏徽标点开后的健康明细里已有，不在两处重复；
 *   本行只负责一句话说清"这次保存写哪层索引"。
 * ★ 返回的是一句短语而非整段：调用方按行内元素渲染（`<span>`），不换行成段落。
 * ★ `indexMode` 只影响 `available` 分支：fts 文档上开关初始是**灭的**，写「默认关闭」会被
 *   读成"你把它关了"，故按当前状态陈述（2026-11-12 用户定稿）。其余三态一律讲降级后果，
 *   与文档自身索引模式无关，故不参与分支。
 */
export function editorVectorizeHint(availability: VectorAvailability, indexMode?: 'fts' | 'dense'): string {
  switch (availability.status) {
    case 'available':
      // 括号保留：它跟在标题「保存时向量化」后面，是补充说明而非独立句子。
      // 2026-11-12（B 口径）：默认值改为**跟随文档当前索引模式**（dense 开 / fts 关），
      // 故文案不再说「默认关闭」——那会让 fts-only 文档被隐式升级成 dense 时毫无提示。
      if (indexMode === 'fts') return '（当前为全文索引；保存保持现状）';
      return '（默认跟随文档索引；关闭时写 FTS）';
    case 'unavailable':
      return '向量服务不可用，本次只写全文索引（FTS）';
    case 'checking':
      return '正在检查向量可用性，本次只写全文索引（FTS）';
    default:
      // 连接失败时点明"服务没连上"，避免与"向量能力未知"混为一谈；仍保持行内单句长度。
      return availability.serviceUnreachable
        ? '知识服务未连接，本次只写全文索引（FTS）'
        : '无法确认向量可用性，本次只写全文索引（FTS）';
  }
}

/**
 * 顶栏服务徽标的向量降级文案：非 null 时替换 `summarizeHealth` 的 label，并把点色降为 warn。
 *
 * 覆盖两条来源（windows 4e9d624 的 onlyVectorFailures + scope 层降级）：
 *   1. doctor 报告的 fail 项**全是**向量探测项 → 「向量不可用 · {项名}」；
 *   2. 报告没有 fail，但 scope 枚举已降级（`vectorAvailable === false`，如向量库被导入进程持锁）
 *      → 「向量不可用」。
 *
 * ★ 不降级的情形：`checking` / `unreachable` / `slow` —— 服务本身是否活着比"向量能不能用"
 *   更需要用户注意，用向量文案盖掉会让用户漏掉真正的连不上问题（同 healthSummary 的核心区分）。
 */
export function vectorBadgeLabel(summary: HealthSummary, availability: VectorAvailability): string | null {
  if (summary.level === 'checking' || summary.level === 'unreachable' || summary.level === 'slow') return null;
  const vectorOnly = vectorOnlyFailureLabel(summary);
  if (vectorOnly !== null) return vectorOnly;
  const failCount = summary.issues.filter((i) => i.status === 'fail').length;
  if (failCount === 0 && availability.status === 'unavailable') return '向量不可用';
  return null;
}
