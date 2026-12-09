/**
 * AiProcessHead —— AI 执行过程的折叠头（分析 / 查找 / 追问 / 沉淀共用）
 *
 * 为什么抽：`.gov-ai-proc__head` 这段结构此前在 4 个文件里各写一份
 * （`AiAnalyzePanel` / `AiProcessPanel` / `AskBlock` / `SinkCard`），
 * 每份的差异（是否带 title、是否带「查看过程」入口、是否可禁用、徽标）
 * 全靠复制粘贴维护 —— 改一处漏三处是必然的。
 *
 * 只抽**折叠头**：折叠头以下的过程体四处本来就不该统一
 * （查找有自己的一套步骤文案、追问是流式步骤、分析要贴底跟随 + 实时思考），
 * 强行合并会把四种渲染口径搅在一起。步骤列表本身已由 `AnalysisStepsList` 共用。
 *
 * 受控组件：`open` / `onToggle` 由调用方持有 —— 各处的「运行中展开、终态自动折叠」
 * 时机不同，组件不替调用方决定。
 */
export interface AiProcessHeadProps {
  /** 展开态（调用方持有） */
  open: boolean;
  onToggle: () => void;
  /** true = 实心圆点（已收尾）；false = 转圈（运行中 / 出错仍转） */
  done: boolean;
  /** 左侧标题（各调用方自己的口径：轮次 / 步数 / 状态） */
  title: string;
  /** 右侧耗时 / 步数文案；不传等价于空串（保留占位，布局不跳） */
  time?: string;
  /** 「查看过程 / 收起」入口文案；不传则不渲染该入口（查找面板现状没有） */
  toggleText?: string;
  /** 「有新步骤」徽标；不传则不渲染 */
  badge?: string;
  /** 加载中不可点（查找面板用） */
  disabled?: boolean;
  /** 原生 title（「收起过程 / 展开过程」）；不传则不写该属性 */
  titleAttr?: string;
}

export function AiProcessHead({
  open,
  onToggle,
  done,
  title,
  time = '',
  toggleText,
  badge,
  disabled,
  titleAttr,
}: AiProcessHeadProps): JSX.Element {
  return (
    <button
      type="button"
      className="gov-ai-proc__head"
      aria-expanded={open}
      title={titleAttr}
      disabled={disabled}
      onClick={onToggle}
    >
      <span className="gov-ai-proc__spin" data-done={done ? '' : undefined} />
      <span className="gov-ai-proc__title">{title}</span>
      <span className="gov-ai-proc__time">{time}</span>
      {badge ? <span className="gov-ai-proc__badge">{badge}</span> : null}
      {toggleText ? <span className="gov-ai-proc__toggle">{toggleText}</span> : null}
      <span className="gov-ai-proc__chev" aria-hidden="true">▾</span>
    </button>
  );
}
