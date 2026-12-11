/**
 * diagramValidate.ts —— 「AI 修复」候选源码的前端校验（2026-12-11）
 *
 * 为什么在浏览器校验：三种图都是纯前端引擎（mermaid / PlantUML / ECharts），服务端没有渲染能力。
 * 只有这里判通过，才会把结果写回 KB —— 校验不过一律不落库（见设计：失败最多 3 轮）。
 *
 * 与渲染链路的区别：这里只做"能否解析/渲染出非空图"的判定，产物不注入页面。
 */

import { classifyPlantumlSvg, isSafePlantumlSvg, plantumlErrorDetail, renderPlantuml } from './plantuml';
import {
  echartsErrorDetail,
  echartsOptionError,
  isBlankEchartsSvg,
  isSafeEchartsSvg,
  renderEchartsSvg,
} from './echarts';
import { isBlankMermaidSvg } from '@/components/MarkdownPreview';

export type DiagramFixKind = 'mermaid' | 'plantuml' | 'echarts';

export interface DiagramValidationResult {
  ok: boolean;
  error?: string;
}

/** mermaid 只用最小面：initialize + render（render 才能判"只有外壳没有图元"） */
interface MermaidRenderApi {
  initialize(config: Record<string, unknown>): void;
  render(id: string, text: string): Promise<{ svg: string }>;
}

let mermaidPromise: Promise<MermaidRenderApi> | null = null;

function loadMermaid(): Promise<MermaidRenderApi> {
  mermaidPromise ??= import('mermaid').then((mod) => mod.default as unknown as MermaidRenderApi);
  // 加载失败不缓存：刷新/下次重试仍有机会
  mermaidPromise.catch(() => { mermaidPromise = null; });
  return mermaidPromise;
}

function detail(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  const firstLine = raw.split('\n').map((line) => line.trim()).find((line) => line.length > 0) ?? '未知错误';
  return firstLine.length > 160 ? `${firstLine.slice(0, 157)}…` : firstLine;
}

/**
 * 校验候选源码。
 *
 * - mermaid：`parse`（与渲染同一套语法器，strict 安全档不放松）
 * - PlantUML：真渲染 + `classifyPlantumlSvg` —— 引擎会把语法错误画成红字图并正常返回，
 *   不判就会把错误图当成功
 * - ECharts：先判 JSON，再渲染并排除"合法但无图元"的空白图
 */
export async function validateDiagramSource(
  kind: DiagramFixKind,
  source: string,
  options: { dark: boolean },
): Promise<DiagramValidationResult> {
  const trimmed = source.trim();
  if (!trimmed) return { ok: false, error: '源码为空' };

  try {
    if (kind === 'mermaid') {
      const api = await loadMermaid();
      // securityLevel 必须 strict：与渲染链路同一口径，不得因为"只是校验"而放松
      api.initialize({ startOnLoad: false, securityLevel: 'strict', theme: options.dark ? 'dark' : 'default' });
      const { svg } = await api.render(`ki-fix-${Math.random().toString(36).slice(2, 10)}`, trimmed);
      // 语法成立但没有节点的图（如只写 `graph TD`）会正常返回外壳 —— 不能算修好
      if (isBlankMermaidSvg(svg)) return { ok: false, error: '图表没有可渲染的节点（只写了声明）' };
      return { ok: true };
    }

    if (kind === 'echarts') {
      const jsonError = echartsOptionError(trimmed);
      if (jsonError) return { ok: false, error: jsonError };
      const svg = await renderEchartsSvg(trimmed, { dark: options.dark });
      if (!isSafeEchartsSvg(svg)) return { ok: false, error: '渲染产物含活动内容，已按安全策略拒绝' };
      if (isBlankEchartsSvg(svg)) return { ok: false, error: '渲染成功但没有可绘制内容（series 为空或类型不受支持）' };
      return { ok: true };
    }

    const svg = await renderPlantuml(trimmed, { dark: options.dark });
    if (!isSafePlantumlSvg(svg)) return { ok: false, error: '渲染产物含活动内容，已按安全策略拒绝' };
    const verdict = classifyPlantumlSvg(svg);
    if (verdict !== 'ok') {
      return {
        ok: false,
        error: verdict === 'syntax'
          ? 'PlantUML 语法错误（引擎只能画出错误图）'
          : verdict === 'empty'
            ? 'PlantUML 源码没有可渲染内容'
            : `PlantUML 输出不可用（${verdict}）`,
      };
    }
    return { ok: true };
  } catch (error) {
    const message = kind === 'echarts'
      ? echartsErrorDetail(error)
      : kind === 'plantuml' ? plantumlErrorDetail(error) : detail(error);
    return { ok: false, error: message };
  }
}
