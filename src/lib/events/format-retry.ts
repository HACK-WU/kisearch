/**
 * format-retry.ts —— 结构化输出格式纠错指令（分析 / 沉淀共用）
 *
 * 背景：模型最后一段输出解释文字或半截 JSON 时，整次运行不应直接判失败。
 * 把「这是格式问题不是内容问题」+ 具体错误 + 原输出片段 + 最小合法结构回给模型，
 * 不带工具再请求一次；分析与沉淀共用同一套措辞，避免两处口径漂移。
 */

export interface FormatRetryInstructionInput {
  /** 第几次要求重发（从 1 开始） */
  attempt: number;
  /** 具体失败原因（JSON.parse 错误 / 字段校验错误）；不传则用通用描述 */
  error?: string;
  /** 上一条输出的截断片段；不传则不复述 */
  excerpt?: string;
  /** 协议在系统提示里的名字（如 `【系统输出与安全规范】` / `「输出协议」`） */
  protocolHint: string;
  /** 是否强调“不要为了通过校验改变 decision / 不要调用工具” */
  keepDecision?: boolean;
  /** 最小合法结构示例（该协议专属；不传则不给示例） */
  minimalExample?: { hint: string; json: string };
}

/** 生成格式纠错提示词；调用方只传协议差异，公共措辞集中在这里 */
export function buildFormatRetryInstruction(input: FormatRetryInstructionInput): string {
  const lines = [
    `你上一条回复不是合法 JSON，系统无法解析（第 ${input.attempt} 次要求重发；这是**格式问题**，不是结论问题）。`,
    '请**只输出一个 JSON 对象**：不要任何解释文字、不要前后缀、不要 ``` 代码围栏。',
    `字段与取值规则见系统提示里的${input.protocolHint}。`,
  ];
  if (input.error) lines.push(`具体原因：${input.error}`);
  if (input.excerpt) lines.push(`你刚才的输出（截断）：\n${input.excerpt}`);
  if (input.keepDecision) lines.push('不要为了通过校验改变 decision，也不要调用工具。');
  if (input.minimalExample) {
    lines.push(input.minimalExample.hint);
    lines.push(input.minimalExample.json);
  }
  return lines.join('\n');
}
