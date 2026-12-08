/**
 * sink-registry.ts —— AI 沉淀库的系统登记（REQ-20261208-001 · S-02）
 *
 * 落点：`{dataDir}/.sink-scopes.json`，形如 `{ [eventScope]: SinkScopeRecord }`。
 *
 * ═══ 为什么需要登记（而不是靠命名约定） ═══
 * 1. **幂等**：同一事件库只建一个 `{原库}-wiki`，重复触发复用；
 * 2. **防劫持**：用户恰好有个同名库时不接管它（`SINK_SCOPE_NAME_CONFLICT`）；
 * 3. **人工可读 + 列表标记**：`description` 进 scopeLinks，`ScopeEntry.aiSink`
 *    让总览/下拉能标出「这是 AI 沉淀专用库」。
 *
 * ═══ 并发 ═══
 * 进程内用 `withConfigLock` 串行（与 settings 保存共用同一套锁语义）；
 * 跨进程仍是「原子写 + 后写胜」—— registry 丢失只会让下次重新登记，
 * 不会破坏 KB 数据，因此不引入跨进程锁。
 */

import fs from 'node:fs';
import path from 'node:path';

import { atomicWriteConfig, loadConfig, type KiConfig } from './config.js';
import { withConfigLock } from './config-lock.js';

export interface SinkScopeRecord {
  eventScope: string;
  sinkScope: string;
  view: string;
  wikiRoot: string;
  description: string;
  createdAt: number;
  updatedAt: number;
}

export type SinkRegistry = Record<string, SinkScopeRecord>;

export function getSinkRegistryPath(config: KiConfig): string {
  return path.join(config.dataDir, '.sink-scopes.json');
}

/** 读 registry：不存在 / 损坏一律空表（不抛 —— 列表与徽标不能因它整页失败） */
export function readSinkRegistry(config: KiConfig): SinkRegistry {
  const file = getSinkRegistryPath(config);
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf-8')) as unknown;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
    const out: SinkRegistry = {};
    for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
      if (!value || typeof value !== 'object') continue;
      const v = value as Record<string, unknown>;
      if (typeof v.sinkScope !== 'string' || !v.sinkScope) continue;
      out[key] = {
        eventScope: typeof v.eventScope === 'string' ? v.eventScope : key,
        sinkScope: v.sinkScope,
        view: typeof v.view === 'string' ? v.view : '',
        wikiRoot: typeof v.wikiRoot === 'string' ? v.wikiRoot : '',
        description: typeof v.description === 'string' ? v.description : '',
        createdAt: typeof v.createdAt === 'number' ? v.createdAt : 0,
        updatedAt: typeof v.updatedAt === 'number' ? v.updatedAt : 0,
      };
    }
    return out;
  } catch {
    return {};
  }
}

/** 反查：某个库是不是 sink 库（`ScopeEntry.aiSink` 用） */
export function findSinkRecordBySinkScope(config: KiConfig, sinkScope: string): SinkScopeRecord | null {
  for (const record of Object.values(readSinkRegistry(config))) {
    if (record.sinkScope === sinkScope) return record;
  }
  return null;
}

/**
 * 登记 / 更新一条记录（按 `eventScope` 去重）。
 * 锁内重读后合并：等锁期间别的进程可能刚登记了另一个事件库，整份覆盖会把它抹掉。
 */
export async function upsertSinkRecord(
  input: { eventScope: string; sinkScope: string; view: string; wikiRoot: string; description: string },
  opts?: { config?: KiConfig; now?: number },
): Promise<SinkScopeRecord> {
  const cfg = opts?.config ?? loadConfig();
  const now = opts?.now ?? Date.now();
  return withConfigLock(`sink-registry:${cfg.dataDir}`, async () => {
    const registry = readSinkRegistry(cfg);
    const prev = registry[input.eventScope];
    /*
     * 只有实质变化才落盘：`resolveSinkTarget` 每次调用都会 upsert，
     * 若无条件刷新 `updatedAt`，幂等调用会持续改文件（也让「没变化」无法被测试断言）。
     */
    if (
      prev
      && prev.sinkScope === input.sinkScope
      && prev.view === input.view
      && prev.wikiRoot === input.wikiRoot
      && prev.description === input.description
    ) {
      return prev;
    }
    const record: SinkScopeRecord = {
      eventScope: input.eventScope,
      sinkScope: input.sinkScope,
      view: input.view,
      wikiRoot: input.wikiRoot,
      description: input.description,
      createdAt: prev?.createdAt || now,
      updatedAt: now,
    };
    registry[input.eventScope] = record;
    const file = getSinkRegistryPath(cfg);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    atomicWriteConfig(file, JSON.stringify(registry, null, 2) + '\n');
    return record;
  });
}
