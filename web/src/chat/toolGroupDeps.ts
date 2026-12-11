/**
 * 组开关的 skill 依赖收集（2026-12-11 · 事件 #143）。
 *
 * 为什么单独一个纯函数：组关必须「一并停用」依赖该组**任一**工具的 skill。
 * 逐行开关时代按单个工具名比较（`s.id 的依赖工具 === name`）是成立的；
 * 组关一次关四个工具，只传其中一个名字就必漏 —— 而这类漏判在 SSR 里测不出来
 * （它发生在事件回调里），只能把判据抽出来直接跑。
 *
 * @param skills        当前能力的 skill 列表（取 `id` 与 `enabled`）
 * @param requiredTools skill id → 必需工具名
 * @param names         本次被整组开关的工具名（组内全部）
 */
export function collectGroupDependents<T extends { id: string; enabled: boolean }>(
  skills: ReadonlyArray<T>,
  requiredTools: Readonly<Record<string, string>>,
  names: ReadonlyArray<string>,
): T[] {
  return skills.filter((s) => {
    const need = requiredTools[s.id];
    return s.enabled && need !== undefined && names.includes(need);
  });
}
