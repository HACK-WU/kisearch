/**
 * config-lock.ts —— 配置文件写入的**进程内**串行化
 *
 * ═══ 为什么需要 ═══
 * `prompt-config.json`（AI 提示词 / skill / 工具开关）是**整份读写**：读 → 改 → 写回。
 * 两条链路都会写它：
 *   1. 设置页 `PUT /api/chat/prompt-config`（用户点保存）；
 *   2. AI 沉淀在自动建库时追加一条 `shared.scopeLinks`（关联库 + 描述；2026-12-14 起归「AI 资源」共用域）。
 * 两者并发时后写的一方会拿**旧快照**覆盖对方 —— 表现为「刚保存的提示词被回滚」
 * 或「关联库凭空消失」，且都只在特定时序下复现，事后完全查不出。
 *
 * `atomicWriteConfig` 只保证**文件不半截**（临时文件 + rename），不保证**逻辑不丢更新**，
 * 所以这一层必须单独有。
 *
 * ═══ 边界（不要误以为它更强） ═══
 * - 只覆盖**本进程内**的 async 任务。跨进程（daemon + CLI）仍是「原子写 + 后写胜」，
 *   靠 `atomicWriteConfig` 防损坏；要跨进程互斥得引入 oplock，本期不做（见设计 R1）。
 * - 不是可重入锁：`withConfigLock` 内部**不要**再调 `withConfigLock`（同 key 会自锁）。
 */

const TAILS = new Map<string, Promise<void>>();

/** 进程内互斥：同 key 的 `fn` 严格串行；前一个失败不影响后一个 */
export async function withConfigLock<T>(key: string, fn: () => T | Promise<T>): Promise<T> {
  const prev = TAILS.get(key) ?? Promise.resolve();
  // 排队链只关心「前一个结束」，不传播结果/异常
  const run = prev.then(() => fn());
  const tail = run.then(
    () => undefined,
    () => undefined,
  );
  TAILS.set(key, tail);
  try {
    return await run;
  } finally {
    // 队列已空则回收 key，避免长时间运行下按 configPath 无限增长
    if (TAILS.get(key) === tail) TAILS.delete(key);
  }
}

/** 取该配置的锁键：有 `_configPath` 用它，否则退化为固定键（单实例场景） */
export function configLockKey(configPath: string | undefined): string {
  return configPath && configPath.length > 0 ? configPath : '(no-config-file)';
}
