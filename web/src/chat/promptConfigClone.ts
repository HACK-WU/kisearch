/**
 * 对话配置草稿的**深拷贝**（从 `PromptConfigLayer` 抽出，2026-11-15）。
 *
 * 为什么要独立成文件：这是全项目最容易静默出错的一段代码 ——
 *   · `PUT /api/chat/prompt-config` 是**整份替换**，草稿漏一个字段就等于"保存时把它清空"；
 *   · 它是**白名单拷贝**（不是 `structuredClone`），因此每加一个可选字段都必须显式搬运。
 * 历史上已踩过 4 次（contextChars / toolResponseChars / searchHitsPerCall / reasoningEffort），
 * 每次症状都一样：「改了 skill 保存一下，另一项配置被静默清回默认」。
 *
 * 抽成纯函数的直接收益：可以用单测机械锁住白名单（`web/test/prompt-config-clone.test.mjs`），
 * 不必为了测一个拷贝函数去渲染整个配置层。
 */

import type { PromptConfig } from '@/api/chatContract';

/**
 * 白名单式深拷贝：只搬运**已知字段**，可选字段逐个显式展开。
 *
 * ⚠️ 新增 `PromptConfig` 可选字段时，**必须**在这里补一行，并同步补测试用例；
 *    漏了不会报错、不会崩，只会静默清空（这是它危险的地方）。
 */
export const clonePromptConfig = (c: PromptConfig): PromptConfig => ({
  version: c.version,
  prompt: { ...c.prompt },
  skills: c.skills.map((s) => ({ ...s })),
  tools: { ...c.tools },
  ...(c.contextChars !== undefined ? { contextChars: c.contextChars } : {}),
  ...(c.toolResponseChars !== undefined ? { toolResponseChars: c.toolResponseChars } : {}),
  ...(c.searchHitsPerCall !== undefined ? { searchHitsPerCall: c.searchHitsPerCall } : {}),
  ...(c.reasoningEffort !== undefined ? { reasoningEffort: c.reasoningEffort } : {}),
  // 能力级提示词（AI 分析 / AI 查找）：内容与时间戳都要搬，且要**深拷一层**
  // （浅拷对象会让改草稿时顺手改到基线，表现为"没保存也生效了"）
  ...(c.analysisPrompt !== undefined ? { analysisPrompt: { ...c.analysisPrompt } } : {}),
  ...(c.findPrompt !== undefined ? { findPrompt: { ...c.findPrompt } } : {}),
  ...(c.analysis !== undefined
    ? {
        analysis: {
          // 2026-12-14：`targetDirs` 降级为镜像（唯一权威在 `shared`），旧 daemon 仍可能只给这里
          ...(c.analysis.targetDirs !== undefined
            ? {
                targetDirs: { byScope: { ...c.analysis.targetDirs.byScope } },
              }
            : {}),
          prompt: { ...c.analysis.prompt },
          skills: c.analysis.skills.map((s) => ({ ...s })),
          tools: { ...c.analysis.tools },
          // 2026-11-18：maxRounds / maxFiles 预算取消，不再作为配置字段搬运
          ...(c.analysis.reasoningEffort !== undefined ? { reasoningEffort: c.analysis.reasoningEffort } : {}),
          /**
           * 2026-12-02（REQ-20261201-002）：知识库关联边表。
           *
           * ⚠️ 漏搬 = 「改别的配置一保存，关联全被清空」——
           *    这正是本文件头警告的第 5 次同类坑，必须逐项展开数组元素（浅拷会把
           *    草稿与基线指向同一批对象，编辑一条等于改了两份）。
           */
          ...(c.analysis.scopeLinks !== undefined
            ? { scopeLinks: c.analysis.scopeLinks.map((l) => ({ ...l })) }
            : {}),
        },
      }
    : {}),
  /**
   * **「AI 资源」共用域**（2026-12-14）：代码目录 + 关联知识库。
   *
   * ⚠️ 漏搬 = 「改别的配置一保存，代码目录 / 关联全被清空」—— 本文件头列的第 6 类同款坑。
   * 目录要深拷 `byScope`（浅拷会让草稿与基线共享同一对象），边表要逐条展开。
   * 旧 daemon 不下发 `shared` ⇒ 不搬（保持 `undefined`，读取回落 `analysis.*`）。
   */
  ...(c.shared !== undefined
    ? {
        shared: {
          targetDirs: { byScope: { ...c.shared.targetDirs.byScope } },
          ...(c.shared.targetDirSources !== undefined
            ? { targetDirSources: { ...c.shared.targetDirSources } }
            : {}),
          // 2026-12-17：模型列表（REQ-20261217-001）——漏搬 = 改别的配置保存时把模型配置清空
          ...(c.shared.models !== undefined
            ? { models: c.shared.models.map((m) => ({ ...m })) }
            : {}),
          ...(c.shared.activeModelId !== undefined ? { activeModelId: c.shared.activeModelId } : {}),
          ...(c.shared.resources !== undefined
            ? {
                resources: Object.fromEntries(
                  Object.entries(c.shared.resources).map(([scope, list]) => [scope, list.map((r) => ({ ...r }))]),
                ),
              }
            : {}),
          ...(c.shared.scopeLinks !== undefined
            ? { scopeLinks: c.shared.scopeLinks.map((l) => ({ ...l })) }
            : {}),
        },
      }
    : {}),
  /**
   * AI 查找域（REQ-20261116-005）：漏搬任何一项都会在「改别的配置保存」时被静默清空。
   * 2026-11-25（批 3）：`ranges`（检索范围白名单）已删除，不再搬运。
   */
  ...(c.find !== undefined
    ? {
        find: {
          prompt: { ...c.find.prompt },
          skills: c.find.skills.map((s) => ({ ...s })),
          tools: { ...c.find.tools },
          // 2026-11-18：maxRounds / maxCandidates / timeoutMs 预算取消，不再搬运
          ...(c.find.reasoningEffort !== undefined ? { reasoningEffort: c.find.reasoningEffort } : {}),
          // 2026-11-19：工具调用次数上限（漏搬 = 改别的配置一保存就被清空）
          ...(c.find.maxToolCalls !== undefined ? { maxToolCalls: c.find.maxToolCalls } : {}),
          // 2026-11-25：单次运行硬超时（同一份值作用于 AI 查找与 MCP 预取）
          ...(c.find.timeoutMs !== undefined ? { timeoutMs: c.find.timeoutMs } : {}),
          // 2026-12-10：新建事件后自动查找（漏搬 = 改别的配置一保存就被清空）
          ...(c.find.autoRun !== undefined ? { autoRun: c.find.autoRun } : {}),
          // 2026-12-24：MCP 创建事件后等待自动查找（漏搬 = 改别的配置一保存就被清空）
          ...(c.find.waitOnCreate !== undefined ? { waitOnCreate: c.find.waitOnCreate } : {}),
        },
      }
    : {}),
  /**
   * AI 沉淀域（REQ-20261208-001 · S-05）：漏搬任何一项，用户「改别的配置保存」时
   * 都会被整体替换语义清空（工具组 / 自动开关 / 删除确认）。
   */
  ...(c.sink !== undefined
    ? {
        sink: {
          prompt: { ...c.sink.prompt },
          tools: { ...c.sink.tools },
          autoRun: c.sink.autoRun,
          confirmDelete: c.sink.confirmDelete,
        },
      }
    : {}),
});
