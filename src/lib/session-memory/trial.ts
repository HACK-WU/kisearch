import { assemble, infer, outputSchemas, type Step, type Model } from './prompts.js';
import { navigationOnly } from './worker.js';
import { clean } from './domain.js';

type TrialModel = (
  step: Step,
  input: Parameters<Model>[1],
  usage: (tokens: number) => void,
) => Promise<unknown>;

// No job, grant, thread or write path. Only the administrator's explicit sample is sent.
export async function trial(step: Step, values: unknown[], draft: string, model: TrialModel = infer) {
  const input = assemble(step, values, draft);
  const start = Date.now();
  let tokens: number | null = null;
  const stats = () => ({ tokens, elapsed: Date.now() - start });
  try {
    const raw = await model(step, input, (n) => {
      tokens = n;
    });
    const parsed = outputSchemas[step].safeParse(raw);
    if (!parsed.success)
      return {
        ...stats(),
        valid: false,
        effect: '格式不通过',
        errors: parsed.error.issues.map((e) => e.path.join('.') + ' · ' + e.code),
      };
    const out = parsed.data;
    const candidates = Array.isArray(values[2]) ? values[2] : [];
    const events = Array.isArray(values[3]) ? values[3] : [];
    const turns = Array.isArray(values[0]) ? values[0] : [];
    const errors: string[] = [];
    let effect: string;
    if ('change' in out) {
      const match = out.eventIds.length === 1 && events.some((e) => e?.number === out.eventIds[0]);
      if (out.eventIds.some((id) => !events.some((e) => e?.number === id)))
        errors.push('引用了候选之外的事件');
      effect =
        out.review || ['unchanged', 'uncertain'].includes(out.change)
          ? '跳过异步筛选'
          : match && !out.eventReview
            ? '建议关联事件并检索'
            : '检索，不自动关联';
    } else if ('selected' in out) {
      const ids = new Set([...out.selected, ...out.review]);
      if ([...ids].some((id) => !candidates.some((c) => c?.id === id))) errors.push('候选记忆编号不存在');
      if (out.selected.some((id) => out.review.includes(id))) errors.push('选中与待复核列表重叠');
      effect = '建议待投递 ' + new Set(out.selected.filter((id) => !out.review.includes(id))).size + ' 条';
    } else {
      const actions = out.items.map((item) => {
        const rows = item.turns.map((n) => turns.find((r) => r?.seq === n));
        if (rows.some((r) => !r)) errors.push('证据轮次不存在');
        if (item.action === 'replace' && (!item.targetId || !candidates.some((c) => c?.id === item.targetId)))
          errors.push('替代目标不存在');
        if (rows.every((r) => typeof r?.prompt === 'string' && navigationOnly(r.prompt)))
          return '跳过续接指令';
        return { propose: '建议新增', review: '待确认', replace: '建议替代' }[item.action];
      });
      effect = actions.join('、') || '无新增记忆';
    }
    const output = JSON.parse(JSON.stringify(out, (_, v) => (typeof v === 'string' ? clean(v) : v)));
    return {
      ...stats(),
      valid: !errors.length,
      errors,
      output,
      effect: errors.length ? '引用校验未通过' : effect,
    };
  } catch (err) {
    return {
      ...stats(),
      valid: false,
      effect: err instanceof SyntaxError ? '模型未返回合法 JSON' : '模型调用失败，请检查模型配置或超时',
    };
  }
}
